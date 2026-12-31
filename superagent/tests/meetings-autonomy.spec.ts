import { textFileApi } from './fixtures/file-api.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import * as checks from '../src/cluster/meeting-check.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { fixtureDirectory, planFor, reviewPlan } from './fixtures/meeting-plan.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { PLANNER_DEFAULT_INSTRUCTIONS } from '../src/cluster/agent-defaults.ts'
import { MEETING_PROTOCOL_INSTRUCTIONS } from '../src/cluster/meetings.ts'
import { agentInstructions } from '../src/executor/adapters/agent-instructions.ts'
import { codexChatSchema } from '../src/executor/adapters/codex-chat-schema.ts'
import { extendHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
import { formattedRun, meetingOutputReminder, OutputFormat, OutputFormatError } from '../src/executor/adapters/output-format.ts'
import { PlanningProbeActionSchema } from '../src/cluster/planning-probe.ts'
import { PlanningWebActionSchema } from '../src/cluster/planning-web.ts'
import { HistoryQuerySchema } from '../src/cluster/history.ts'
import { tokenUsage } from '../src/cluster/token-usage.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { Store } from '../src/app/store.ts'
import { Engine } from '../src/core/engine.ts'
import { AgyProfileError } from '../src/executor/adapters/agy-tool-policy.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'

let host: ReturnType<typeof clusterHost> | undefined
const tempDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await host?.orchestrator.closeAndDrain()
  host?.close()
  host = undefined
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const owner = 'local-owner'
const project_id = 'fixture-project'
const post = (path: string, body: unknown, key: string = crypto.randomUUID()) =>
  host!.request('POST', path, body, { 'idempotency-key': key })
const reply = (output: unknown, thread_id = 'thread-default') => ({ thread_id, turn_id: crypto.randomUUID(), output })
const get = (id: string) => host!.orchestrator.meetings.get(id, owner)

async function waitState(id: string, state: string) {
  await vi.waitFor(() => expect(get(id).state).toBe(state))
  return get(id)
}

function makeProjectDir(files: Record<string, string>) {
  const base = resolve('.cache/test-meeting-autonomy')
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, 'proj-'))
  tempDirs.push(dir)
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, 'utf8')
  const project = host!.store.cluster.projects.get(project_id)!
  host!.store.cluster.projects.save({ ...project, working_directory: dir })
  return dir
}

describe('meeting autonomous speaking and termination', () => {
  it('resumes a failed speech once with sanitized evidence and no tools', async () => {
    const check = vi.spyOn(checks, 'runMeetingCheck').mockResolvedValue({ status: 'completed', exit_code: 0,
      stdout: { text: 'fixture-output password=superPrivateValue ' + 'x'.repeat(3000), truncated: false }, stderr: undefined })
    const resumed: any[] = []
    host = clusterHost({ run: async (role, input, schema, _signal, _config, session) => {
      const context = JSON.parse(input)
      if (context.recovered_results) {
        resumed.push({ role, context, schema, session })
        return reply({ text: '验证已完成', next: 'done', draft: '' })
      }
      if (context.inspection_results?.length) throw new Error('failed speech')
      return reply({ response: { action: 'meeting_test', command: 'node test.cjs', description: '验证入口' } })
    } })
    makeProjectDir({ 'test.cjs': '' })
    const { body } = await post('meetings', { project_id, text: '验证入口', permission_mode: 'full' })
    const m = await waitState(body.id, 'paused')
    expect(m.end_reason).toBe('turn_failed')
    expect(m.failed_summary).toContain('退出码 0')
    expect(JSON.stringify(m)).not.toContain('fixture-output')
    const path = 'meetings/' + m.id
    const request = { action: 'resume_answer', expected_version: m.version, token: m.recovery?.token }
    expect((await post(path, { ...request, token: crypto.randomUUID() })).status).toBe(409)
    expect((await post(path, request, 'resume')).status).toBe(200)
    expect((await post(path, request, 'resume')).status).toBe(200)
    expect((await post(path, request)).status).toBe(409)
    const done = await waitState(m.id, 'idle')
    expect(done).toMatchObject({ spoken: 1, end_reason: 'speaker_done' })
    expect(done.recovery).toBeUndefined()
    expect(JSON.stringify(done)).not.toContain('fixture-output')
    expect(check).toHaveBeenCalledTimes(1)
    expect(resumed).toHaveLength(1)
    expect(resumed[0].role).toBe('orchestrator')
    expect(resumed[0].session).toBeUndefined()
    expect(JSON.stringify(resumed[0].schema)).not.toMatch(/meeting_test|project_read|read_attachments/)
    expect(resumed[0].context.network_access).toBe(false)
    const result = JSON.parse(resumed[0].context.recovered_results[0])
    expect(result).toMatchObject({ exit_code: 0, stdout: { truncated: true } })
    expect(result.stdout.text).toContain('fixture-output')
    expect(result.stdout.text).not.toContain('superPrivateValue')
  })

  it('keeps cached meeting evidence during unrelated settings changes and repeated reads', async () => {
    const run: Reasoner['run'] = async (_role, input) => {
      const context = JSON.parse(input)
      if (context.recovered_results) return reply({ text: '仅续答', next: 'done', draft: '' })
      if (context.inspection_results?.length) throw new Error('failed speech')
      return reply({ response: { action: 'project_read', path: 'README.md', start_line: 1, lines: 10 } })
    }
    host = clusterHost({ run })
    textFileApi(host.store, { run })
    makeProjectDir({ 'README.md': 'private fixture' })
    const { body } = await post('meetings', { project_id, text: '检查', permission_mode: 'full' })
    const m = await waitState(body.id, 'paused')
    expect(m.recovery?.token).toBeTruthy()
    const settings = new ClusterSettings(host.store), config = settings.read()
    config.harness = { ...settings.harness(), lan_port: 4180 }
    host.store.set('cluster-configuration', config)
    for (let i = 0; i < 2; i++) expect(get(m.id).recovery?.token).toBe(m.recovery!.token)
    expect((await post('meetings/' + m.id, { action: 'resume_answer', expected_version: m.version, token: m.recovery?.token })).status).toBe(200)
    await waitState(body.id, 'idle')
  })

  it.each(['restart', 'expiry', 'configuration', 'permission'])('rejects cached project evidence after %s', async mode => {
    const run: Reasoner['run'] = async (_role, input) => {
      if (JSON.parse(input).inspection_results?.length) throw new Error('failed speech')
      return reply({ response: { action: 'project_read', path: 'README.md', start_line: 1, lines: 10 } })
    }
    host = clusterHost({ run })
    textFileApi(host.store, { run })
    makeProjectDir({ 'README.md': 'private fixture' })
    const { body } = await post('meetings', { project_id, text: '检查', permission_mode: 'full' })
    const m = await waitState(body.id, 'paused')
    expect(m.recovery?.token).toBeTruthy()
    if (mode === 'restart') host.orchestrator.meetings.recover()
    if (mode === 'expiry') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 610000)
    if (mode === 'configuration') host.store.cluster.projects.save({ ...host.store.cluster.projects.get(project_id)!, working_directory: undefined })
    if (mode === 'permission') {
      const key = 'meeting:' + m.id
      host.store.set(key, { ...host.store.get<object>(key), permission_mode: 'ask' })
    }
    expect(get(m.id).recovery?.reason).toContain(mode === 'expiry' ? '过期' : mode === 'restart' ? '重启' : '权限、配置')
    expect((await post('meetings/' + m.id, { action: 'resume_answer', expected_version: m.version, token: m.recovery?.token })).status).toBe(409)
  })

  it('shows only safe AGY startup status and explains a blocked profile', async () => {
    let release!: () => void
    const done = new Promise<void>(resolve => { release = resolve })
    host = clusterHost({ run: async (_role, _input, _schema, _signal, config) => {
      config?.on_progress?.({ kind: 'progress', text: 'AGY 正在启动会话，private-diagnostic' })
      await done
      throw new AgyProfileError('private-diagnostic', '只读配置异常')
    } })
    const { body } = await post('meetings', { project_id, text: '检查' })
    try {
      await vi.waitFor(() => expect(get(body.id).progress).toBe('正在启动 AGY 会话'))
      expect(JSON.stringify(get(body.id))).not.toContain('private-diagnostic')
    } finally { release() }
    const paused = await waitState(body.id, 'paused')
    expect(paused.error).toContain('只读配置异常')
    expect(paused.progress).toBeUndefined()
    expect(JSON.stringify(paused)).not.toContain('private-diagnostic')
  })

  it('surfaces specific redacted failure reasons in the meeting room without leaking internal errors', async () => {
    let mode: 'format' | 'runtime' | 'empty_draft' | 'opaque' = 'format'
    host = clusterHost({ run: async () => {
      if (mode === 'format') throw new OutputFormatError('输出不是合法 JSON。 本轮已达到 3 次提交上限，未重放已执行工具或原任务。', undefined)
      if (mode === 'runtime') throw new Error('AGY 调用失败：Authorization: Bearer sk-secret-token-123456')
      if (mode === 'empty_draft') return reply({ text: '已准备好', next: 'ready', draft: '' })
      throw new Error('internal-db-stack-trace')
    } })

    const r1 = await post('meetings', { project_id, text: '触发格式错误' })
    const m1 = await waitState(r1.body.id, 'paused')
    expect(m1.error).toContain('总控发言失败：原生结构化输出校验失败：输出不是合法 JSON。')

    mode = 'runtime'
    const r2 = await post('meetings', { project_id, text: '触发运行时错误' })
    const m2 = await waitState(r2.body.id, 'paused')
    expect(m2.error).toContain('总控发言失败：AGY 调用失败')
    expect(m2.error).not.toContain('sk-secret-token-123456')

    mode = 'empty_draft'
    const r3 = await post('meetings', { project_id, text: '@规划 触发空草稿' })
    const m3 = await waitState(r3.body.id, 'paused')
    expect(m3.error).toContain('规划发言失败：返回 ready 但未提供规划草稿。')

    mode = 'opaque'
    const r4 = await post('meetings', { project_id, text: '触发内部未知错误' })
    const m4 = await waitState(r4.body.id, 'paused')
    expect(m4.error).toBe('总控发言失败，请检查项目、模型和附件后继续。')
    expect(m4.error).not.toContain('internal-db-stack-trace')
  })

  it.each(['auto', 'full'] as const)('checks a loopback service in %s mode without a formal task', async mode => {
    let reviewed = 0, received: any
    host = clusterHost({ run: async (role, input, _schema, _signal, config) => {
      if (config?.prompt_purpose === 'permission_review') {
        reviewed++
        return reply({ risk: 'low', decision: 'approve', reason: '仅访问样例服务' })
      }
      const context = JSON.parse(input)
      if (!context.inspection_results?.length) return reply({ response: {
        action: 'meeting_test', description: '验证本地服务', command: 'node service.cjs',
      } }, role)
      received = context.inspection_results[0].result
      return reply({ text: '已验证服务', next: 'done', draft: '' }, role)
    } })
    makeProjectDir({ 'service.cjs': `
      const server = require('node:http').createServer((req, res) => res.end('service-ok'))
      server.listen(0, '127.0.0.1', async () => {
        try { console.log(await (await fetch('http://127.0.0.1:'+server.address().port)).text()) }
        finally { server.close() }
      })
    ` })
    const saved = await host.request('PUT', 'projects/' + project_id + '/permission', { expected_version: 0, permission_mode: mode },
      { 'idempotency-key': 'set-project-mode' })
    expect(saved.status).toBe(200)
    const { body } = await post('meetings', { project_id, text: '@规划 验证本地服务', permission_mode: 'ask' })
    if (mode === 'auto') {
      await vi.waitFor(() => expect(get(body.id).check?.state).toBe('pending'))
      const current = get(body.id)
      expect(current.check).toMatchObject({ command: 'node service.cjs' })
      expect((await post('meetings/' + body.id, { action: 'decide_test', expected_version: current.version, request_id: current.check!.id, decision: 'approve' })).status).toBe(200)
    }
    await vi.waitFor(() => expect(get(body.id).state).toBe('idle'), { timeout: 15000 })
    expect(received).toMatchObject({ exit_code: 0, status: 'completed', stdout: { text: expect.stringContaining('service-ok') } })
    expect(reviewed).toBe(0)
    expect(host.store.cluster.groups.list()).toHaveLength(0)
  }, 20000)

  it.each(['approve', 'reject', 'pause', 'expiry', 'changed'] as const)(
    'isolates the pending AGY read from command approvals and stale decisions (%s)', async decision => {
      const calls: string[] = []
      const lifetime = new AbortController()
      const runCommand = vi.spyOn(checks, 'runMeetingCheck').mockRejectedValue(new Error('unexpected command'))
      const fixture = resolve('tests/fixtures/agy-planning-read.mjs')
      // Meetings with a working directory select NativeCli independently of
      // clusterHost's default reasoner. Never resolve a configured/system CLI.
      vi.spyOn(AgyReasoner.prototype, 'run').mockRejectedValue(new Error('unexpected text invocation'))
      const invoke = vi.spyOn(NativeCli.prototype, 'run').mockImplementation(async (role, _input, _schema, _signal, config, session) => {
        expect(config?.runtime.path).toBe(fixture)
        expect(session?.read_only).toBe(true)
        try {
          calls.push(await session!.review_read!({ path: 'src/setup.ps1', first: 4, last: 8, byteOffset: 24 }, lifetime.signal))
        } catch { calls.push('expired') }
        return reply({ text: '已核对审批状态。', next: 'done', draft: '' }, role)
      })
      host = clusterHost()
      const config = new ClusterSettings(host.store).read()
      config.runtimes.antigravity_cli = { version: 1, path: fixture, api_key_env: '', model: 'fixture' }
      config.agents.find(agent => agent.id === 'orchestrator')!.runtime = 'antigravity_cli'
      host.store.set('cluster-configuration', config)
      const dir = makeProjectDir({})
      const { body } = await post('meetings', { project_id, text: '只读核对脚本', permission_mode: 'auto', network_access: false })
      const id = body.id, path = 'meetings/' + id
      await vi.waitFor(() => expect(get(id).check?.state).toBe('pending'), { timeout: 5000 })
      const { check, version } = get(id)
      expect(check).toMatchObject({ kind: 'read', path: 'src/setup.ps1', range: '第 4 至 8 行，字节偏移 24' })
      expect(Object.keys(check!).sort()).toEqual(['description', 'id', 'kind', 'path', 'range', 'state'])
      expect(JSON.stringify(check)).not.toContain(dir)
      expect(calls).toEqual([])
      const request = { action: 'decide_read', request_id: check!.id, expected_version: version,
        decision: decision === 'reject' ? 'reject' : 'approve' }
      expect((await post(path, { ...request, action: 'decide_test' })).status).toBe(409)
      expect((await post(path, { ...request, request_id: crypto.randomUUID() })).status).toBe(409)
      expect((await post(path, { ...request, expected_version: version + 1 })).status).toBe(409)
      expect(calls).toEqual([])
      if (decision === 'pause') await post(path, { action: 'pause', expected_version: version })
      else if (decision === 'expiry') lifetime.abort()
      else if (decision === 'changed') {
        config.agents.find(agent => agent.id === 'orchestrator')!.model = 'other-model'
        host.store.set('cluster-configuration', config)
        expect((await post(path, request)).status).toBe(409)
        lifetime.abort()
      } else expect((await post(path, request)).status).toBe(200)
      await vi.waitFor(() => expect(get(id).check).toBeUndefined())
      await vi.waitFor(() => expect(calls).toEqual([decision === 'approve' || decision === 'reject' ? decision : 'expired']))
      expect((await post(path, { ...request, expected_version: get(id).version })).status).toBe(409)
      expect(JSON.stringify(get(id).entries)).not.toContain('setup.ps1')
      expect(runCommand).not.toHaveBeenCalled()
      expect(invoke).toHaveBeenCalledOnce()
    })

  it('binds one command to its meeting and speaker, executes only after approval and returns real output', async () => {
    const results: any[] = []
    host = clusterHost({ run: async (role, input, schema, _signal, _config, session) => {
      const context = JSON.parse(input)
      results.push({ role, context, schema: JSON.stringify(schema), readonly: session?.read_only })
      if (!context.inspection_results?.length) return reply({ response: {
        action: 'meeting_test', description: '验证入口', command: 'node test.cjs',
      } }, role)
      return reply({ response: { text: '核对结果', next: 'done', draft: '' } }, role)
    } })
    makeProjectDir({ 'test.cjs': "console.log('fixture-result')" })
    const { body } = await post('meetings', { project_id, text: '@总控 @规划 测试入口', permission_mode: 'ask' })
    const id = body.id
    const pending = async (speaker: string) => {
      await vi.waitFor(() => {
        expect(get(id).speaker).toBe(speaker)
        expect(get(id).check?.state).toBe('pending')
      }, { timeout: 10000 })
      return { action: 'decide_test', expected_version: get(id).version, request_id: get(id).check!.id, decision: 'approve' }
    }
    const decision = await pending('orchestrator')
    expect(results).toHaveLength(1)
    expect(results[0].schema).toContain('meeting_test')
    expect(results[0].context.planning_web_capability).toBeTruthy()
    expect(results[0].readonly).toBe(true)
    const path = 'meetings/' + id
    expect((await post(path, { ...decision, request_id: crypto.randomUUID() })).status).toBe(409)
    expect((await post(path, { ...decision, action: 'decide_read' })).status).toBe(409)
    expect((await post(path, decision, 'decision')).status).toBe(200)
    expect((await post(path, decision, 'decision')).status).toBe(200)
    expect((await post(path, decision)).status).toBe(409)
    const second = await pending('planner')
    expect(results[1].context.inspection_results[0].result).toMatchObject({
      status: 'completed', exit_code: 0, stdout: { text: expect.stringContaining('fixture-result') },
    })
    expect((await post(path, { ...second, decision: 'reject' })).status).toBe(200)
    const meeting = await waitState(id, 'idle')
    expect(results[3].context.inspection_results[0].result.status).toBe('rejected')
    expect(meeting.entries[1]?.receipts?.[0]?.tool).toContain('退出码 0')
    expect(meeting.entries[2]?.receipts?.[0]?.tool).toContain('拒绝')
    expect(meeting.check).toBeUndefined()
    expect(JSON.stringify(meeting)).not.toContain('fixture-result')
    expect(host.store.cluster.groups.list()).toHaveLength(0)
  }, 30000)

  it.each(['docker', 'conda'] as const)('explains unsupported or missing %s environments before offering tools', kind => {
    host = clusterHost({ run: vi.fn() })
    const dir = makeProjectDir({})
    const project = host.store.cluster.projects.get(project_id)!
    const executable = join(dir, 'missing')
    const environment = kind === 'conda' ? { kind, executable, prefix: dir }
      : { kind, executable, container_id: 'fixture', directory: '/project', name: 'fixture' }
    host.store.cluster.projects.save({ ...project, environment })
    const snapshot = host.orchestrator.meetings.preview(project_id, owner)
    expect(snapshot.meeting_test.available).toBe(false)
    expect(snapshot.project_probe.reason.toLowerCase()).toContain(kind)
  })

  it('reports invalid roots in preview, meeting and model without granting native access', async () => {
    let context: any
    host = clusterHost({ run: async (_role, input) => {
      context = JSON.parse(input)
      return reply({ text: '目录不可用', next: 'done', draft: '' })
    } })
    const dir = makeProjectDir({})
    rmSync(dir, { recursive: true })
    const preview = await host.request('GET', 'projects/' + project_id + '/meetings?view=capabilities')
    expect(preview.body.project_probe.available).toBe(false)
    expect(preview.body.project_probe.reason).toBeTruthy()
    expect(JSON.stringify(preview.body)).not.toContain(dir)
    const { body } = await post('meetings', { project_id, text: '查看目录' })
    const room = await waitState(body.id, 'idle')
    expect(room.capabilities).toEqual(preview.body)
    expect(context.capabilities).toEqual(room.capabilities)
    expect(context.project_files_available).toBe(false)
    expect(context.meeting_test.available).toBe(false)
    expect(context.project_probe_capability).toBeUndefined()
  })

  it('keeps offline rooms offline and omits the shell capability', async () => {
    let request: any
    host = clusterHost({ run: async (_role, input, schema) => {
      request = { context: JSON.parse(input), schema: JSON.stringify(schema) }
      return reply({ text: '离线核查', next: 'done', draft: '' })
    } })
    makeProjectDir({})
    const { body } = await post('meetings', { project_id, text: '核查', network_access: false, permission_mode: 'full' })
    await waitState(body.id, 'idle')
    expect(get(body.id).capabilities).toEqual(request.context.capabilities)
    expect(request.context.capabilities.public_web.available).toBe(false)
    expect(request.context.capabilities.project_probe.available).toBe(true)
    expect(request.context.planning_web_capability).toBeUndefined()
    expect(request.context.meeting_test.available).toBe(false)
    expect(request.schema).not.toContain('meeting_test')
  })

  it('routes uncertain automatic reviews to the user and expires them on pause', async () => {
    const reviews: string[] = []
    host = clusterHost({ run: async (_role, input, _schema, _signal, config, session) => {
      if (config?.prompt_purpose === 'permission_review' && !session) {
        reviews.push(JSON.parse(input).params.command)
        return reply({ risk: 'high', decision: 'approve', reason: '需用户核对' })
      }
      return reply({ response: { action: 'meeting_test', command: 'node test.cjs', description: '检查' } })
    } })
    makeProjectDir({})
    const { body } = await post('meetings', { project_id, text: '测试', permission_mode: 'auto' })
    const id = body.id
    await vi.waitFor(() => expect(get(id).check?.state).toBe('pending'))
    expect(reviews).toEqual([])
    expect(get(id).check).toMatchObject({ command: 'node test.cjs' })
    const { version, check } = get(id)
    await post('meetings/' + id, { action: 'pause', expected_version: version })
    expect(get(id).check).toBeUndefined()
    expect((await post('meetings/' + id, { action: 'decide_test', request_id: check!.id, expected_version: get(id).version, decision: 'approve' })).status).toBe(409)
    expect(get(id).state).toBe('paused')
  })
  it('1) no @ + master returns ready => planner call count is 0', async () => {
    const calls: string[] = []
    const run = vi.fn<Reasoner['run']>(async (role, input) => {
      const ctx = JSON.parse(input)
      calls.push(role)
      expect(ctx.addressed).toBe('default')
      expect(ctx.peer_response_pending).toBe(false)
      return reply({ text: '方案已完整，请确认。', next: 'ready', draft: '完整实施规划 v1' })
    })
    host = clusterHost({ run })
    const { body } = await post('meetings', { project_id, text: '制定发布方案' })
    const m = await waitState(body.id, 'ready')
    expect(calls).toEqual(['orchestrator'])
    expect(calls.filter(c => c === 'planner')).toHaveLength(0)
    expect(m.draft).toBe('完整实施规划 v1')
    expect(m.draft_version).toBe(1)
    expect(m.draft_author).toBe('orchestrator')
    expect(m.draft_history).toHaveLength(1)
    expect(m.budget).toBe(10)
    expect(m.remaining).toBe(9)
  })

  it.each(['joint', 'consult'] as const)('calls the actual peer for %s even if the first speaker tries to close', async participation => {
    const calls: string[] = []
    host = clusterHost({ run: async (role, input, schema, _signal, config) => {
      calls.push(role)
      const ctx = JSON.parse(input)
      expect(ctx.peer_available).toBe(true)
      expect(config?.context_protocol).toContain('明确要求共同讨论选 joint')
      const wrapped = schema as any
      expect(wrapped.properties.response.anyOf[0].required).toEqual(['text', 'next', 'draft', 'review', 'participation'])
      return reply({ response: role === 'orchestrator'
        ? { text: '请规划独立核查依赖。', next: 'ready', draft: '草稿', review: 'none', participation }
        : { text: '依赖和回滚边界已经核实。', next: 'ready', draft: '', review: 'agree', participation } })
    } })
    const { body } = await post('meetings', { project_id, text: participation === 'joint' ? '请你们两位一起讨论部署路线' : '设计跨系统部署与回滚方案' })
    const m = await waitState(body.id, 'ready')
    expect(calls).toEqual(['orchestrator', 'planner'])
    expect(m.entries[1]).toMatchObject({ participation, next: 'peer' })
    expect(m.remaining).toBe(8)
  })

  it('requires the planner to confirm revised scope after a joint request without mentions, even on ready + resolved', async () => {
    const calls: string[] = []
    let approve!: () => void
    const confirmation = new Promise<void>(resolve => { approve = resolve })
    host = clusterHost({ run: async (role, input) => {
      calls.push(role)
      if (calls.length === 1) return reply({ text: '请核对试验数据保护方案。', next: 'ready', draft: '覆盖源数据', participation: 'joint', review: 'none' })
      if (calls.length === 2) return reply({ text: '应保留原始数据。', next: 'ready', draft: '', participation: 'auto', review: 'disagree' })
      if (calls.length === 3) return reply({ text: '已改为副本。', next: 'ready', draft: '只写副本', participation: 'auto', review: 'resolved' })
      expect(JSON.parse(input)).toMatchObject({ current_draft: '只写副本', current_draft_version: 2, unresolved: ['应保留原始数据。'] })
      await confirmation
      return reply({ text: '新版已保护原数据。', next: 'ready', draft: '', participation: 'auto', review: 'agree' })
    } })
    const { body } = await post('meetings', { project_id, text: '请总控和规划共同讨论试验数据处理方案，核查后再定稿。' })
    try {
      await vi.waitFor(() => expect(calls).toEqual(['orchestrator', 'planner', 'orchestrator', 'planner']))
      const active = get(body.id)
      expect(active).toMatchObject({ state: 'discussing', speaker: 'planner', draft_version: 2,
        pending_objections: [{ author: 'planner', version: 1, response_version: 2 }] })
      expect(active.entries.at(-1)?.next).toBe('peer')
      expect((await post('meetings/' + body.id, { action: 'finalize', expected_version: active.version })).status).toBe(409)
    } finally { approve() }
    const final = await waitState(body.id, 'ready')
    expect(final.unresolved).toBeUndefined()
    expect(final.reviews?.map(v => [v.version, v.author, v.verdict])).toEqual([[1, 'planner', 'disagree'], [2, 'planner', 'agree']])
    expect(final.remaining).toBe(6)
  })

  it('respects explicit solo intent and a genuine need for user input ahead of an invitation', async () => {
    const calls: string[] = []
    host = clusterHost({ run: async role => {
      calls.push(role)
      return reply(calls.length === 1
        ? { text: '总控独立答复。', next: 'peer', draft: '', participation: 'solo', review: 'none' }
        : { text: '请先决定预算。', next: 'user', draft: '', participation: 'joint', review: 'none' })
    } })
    const single = await post('meetings', { project_id, text: '只由总控回答，不要讨论。' })
    await waitState(single.body.id, 'idle')
    const decision = await post('meetings', { project_id, text: '请讨论预算方案' })
    await waitState(decision.body.id, 'waiting')
    expect(calls).toEqual(['orchestrator', 'orchestrator'])
  })

  it('accepts native permission denials without a model repair or additional invitation', async () => {
    const correct = vi.fn()
    const run = vi.fn<Reasoner['run']>(async (_role, _input, schema, signal, config) => {
      expect(meetingOutputReminder(schema)).toContain('draft、review、participation')
      return formattedRun(schema, signal, 2000, config, undefined, async () => ({
        ...reply({ text: '工具权限未获批准。', next: 'user', draft: '' }), native_output: false,
      }), correct)
    })
    host = clusterHost({ run })
    const { body } = await post('meetings', { project_id, text: '@总控 @规划 核查方案' })
    const room = await waitState(body.id, 'waiting')
    expect(room.entries.at(-1)?.text).toBe('工具权限未获批准。')
    expect(run).toHaveBeenCalledTimes(1)
    expect(correct).not.toHaveBeenCalled()
  })

  it('returns a material objection to its originator with no draft, without letting the respondent close it', async () => {
    const replies = [
      { text: '基于 A，核对风险。', next: 'peer', participation: 'joint', review: 'none' },
      { text: 'A 会覆盖原始数据。', next: 'done', review: 'disagree' },
      { text: '改为写入副本。', next: 'done', review: 'resolved' },
      { text: '已核对副本路径，不会修改原始数据。', next: 'done', review: 'agree' },
    ]
    const calls: string[] = []
    host = clusterHost({ run: async (role, input) => {
      calls.push(role)
      if (calls.length === 4) expect(JSON.parse(input).pending_objections).toEqual([
        { author: 'planner', version: null, entry_index: 2, response_index: 3, response_version: null, unresolved_index: 0 },
      ])
      return reply({ ...replies.shift(), draft: '' })
    } })
    const { body } = await post('meetings', { project_id, text: '@总控 请与规划一起讨论，无需草稿。' })
    const m = await waitState(body.id, 'idle')
    expect(calls).toEqual(['orchestrator', 'planner', 'orchestrator', 'planner'])
    expect(m.unresolved).toBeUndefined()
    expect(m.draft).toBeUndefined()
  })

  it('keeps objections open through budget, summary and self-revision until the originator reviews the version seen', async () => {
    const replies = [
      { text: 'v1', next: 'ready', draft: '草稿一' },
      { text: '写入范围过宽', next: 'ready', draft: '', review: 'disagree' },
      { text: '修复完成', next: 'ready', draft: '草稿二', review: 'resolved' },
      { text: '总结', next: 'ready', draft: '', review: 'resolved' },
      { text: '调整写入范围', next: 'ready', draft: '草稿三', review: 'agree' },
      { text: '已核对三版', next: 'ready', draft: '', review: 'resolved' },
      { text: '写入范围符合要求', next: 'ready', draft: '', review: 'agree' },
    ]
    const calls: string[] = []
    host = clusterHost({ run: async role => { calls.push(role); return reply(replies.shift()) } })
    const { body } = await post('meetings', { project_id, text: '@总控 @规划 审查写入范围', budget: 3 })
    const paused = await waitState(body.id, 'paused')
    expect(paused).toMatchObject({ remaining: 0, budget: 3, end_reason: 'budget_exhausted', unresolved: ['写入范围过宽'],
      pending_objections: [{ author: 'planner', version: 1, response_version: 2 }] })
    expect((await post('meetings/' + body.id, { action: 'finalize', expected_version: paused.version })).status).toBe(409)
    await post('meetings/' + body.id, { action: 'summarize', expected_version: paused.version })
    const summary = await waitState(body.id, 'paused')
    expect(summary.unresolved).toEqual(['写入范围过宽'])
    await post('meetings/' + body.id, { action: 'continue', expected_version: summary.version })
    const final = await waitState(body.id, 'ready')
    expect(calls).toEqual(['orchestrator', 'planner', 'orchestrator', 'orchestrator', 'planner', 'orchestrator', 'planner'])
    expect(final.pending_objections).toBeUndefined()
    expect(final.draft_version).toBe(3)
    expect(final.entries.at(-1)).toMatchObject({ review: 'agree', reviewed_version: 3 })
  })

  it('2) no @ + master returns user => planner call count is 0 and state is waiting', async () => {
    const calls: string[] = []
    const run = vi.fn<Reasoner['run']>(async role => {
      calls.push(role)
      return reply({ text: '请先明确目标部署环境是本机还是容器？', next: 'user', draft: '' })
    })
    host = clusterHost({ run })
    const { body } = await post('meetings', { project_id, text: '规划部署方案' })
    const m = await waitState(body.id, 'waiting')
    expect(calls).toEqual(['orchestrator'])
    expect(calls.filter(c => c === 'planner')).toHaveLength(0)
    expect(m.draft).toBeUndefined()
    expect(m.entries.at(-1)?.next).toBe('user')
  })

  it('3, 4, 12) no @ + master returns peer => planner is called; planner returns ready => no forced master review and exits early under budget', async () => {
    const calls: string[] = []
    const run = vi.fn<Reasoner['run']>(async role => {
      calls.push(role)
      if (role === 'orchestrator') return reply({ text: '请规划 Agent 评估两种架构方案的取舍。', next: 'peer', draft: '' })
      return reply({ text: '已核查约束，推荐方案 B，可直接提交确认。', next: 'ready', draft: '方案 B 完整规划' })
    })
    host = clusterHost({ run })
    const { body } = await post('meetings', { project_id, text: '讨论架构选型', budget: 6 })
    const m = await waitState(body.id, 'ready')
    expect(calls).toEqual(['orchestrator', 'planner'])
    expect(m.remaining).toBe(4)
    expect(m.draft).toBe('方案 B 完整规划')
    expect(m.draft_author).toBe('planner')
  })

  it('5) @总控 can complete with only orchestrator (planner calls = 0)', async () => {
    const calls: string[] = []
    const run = vi.fn<Reasoner['run']>(async (role, input) => {
      calls.push(role)
      expect(JSON.parse(input).addressed).toBe('orchestrator')
      return reply({ text: '总控直接给出答复。', next: 'done', draft: '' })
    })
    host = clusterHost({ run })
    const { body } = await post('meetings', { project_id, text: '@总控 只由你说明当前进度' })
    const m = await waitState(body.id, 'idle')
    expect(calls).toEqual(['orchestrator'])
    expect(m.draft).toBeUndefined()
  })

  it('6) @规划 can complete with only planner (orchestrator calls = 0)', async () => {
    const calls: string[] = []
    const run = vi.fn<Reasoner['run']>(async (role, input) => {
      calls.push(role)
      expect(JSON.parse(input).addressed).toBe('planner')
      return reply({ text: '规划 Agent 独立完成方案并提交。', next: 'ready', draft: '规划 Agent 方案 v1' })
    })
    host = clusterHost({ run })
    const { body } = await post('meetings', { project_id, text: '@规划 直接起草里程碑' })
    const m = await waitState(body.id, 'ready')
    expect(calls).toEqual(['planner'])
    expect(m.draft).toBe('规划 Agent 方案 v1')
  })

  it('7) @总控 @规划 gives both real turns and preserves both opinions; pauses immediately if first speaker returns user', async () => {
    const calls: string[] = []
    const run = vi.fn<Reasoner['run']>(async (role, input) => {
      const ctx = JSON.parse(input)
      calls.push(role)
      if ((ctx.goal ?? ctx.transcript[0].text).includes('缺信息')) {
        return reply({ text: '缺少关键预算约束，请用户先补充。', next: 'user', draft: '' })
      }
      if (role === 'orchestrator') return reply({ text: '总控意见：先保兼容性。', next: 'ready', draft: '兼容优先草稿' })
      return reply({ text: '规划意见：同意并补充灰度验收。', next: 'ready', draft: '兼容优先+灰度验收草稿' })
    })
    host = clusterHost({ run })

    // 7a: both respond independently
    const r1 = await post('meetings', { project_id, text: '@总控 @规划 分别给出升级方案意见' })
    const m1 = await waitState(r1.body.id, 'ready')
    expect(calls).toEqual(['orchestrator', 'planner'])
    expect(m1.entries.map(e => ({ author: e.author, text: e.text }))).toEqual([
      { author: 'user', text: '@总控 @规划 分别给出升级方案意见' },
      { author: 'orchestrator', text: '总控意见：先保兼容性。' },
      { author: 'planner', text: '规划意见：同意并补充灰度验收。' },
    ])
    expect(m1.draft_history?.map(v => ({ version: v.version, author: v.author }))).toEqual([
      { version: 1, author: 'orchestrator' },
      { version: 2, author: 'planner' },
    ])

    // 7b: first speaker needs user input -> pauses immediately without calling planner
    calls.length = 0
    const r2 = await post('meetings', { project_id, text: '@总控 @规划 缺信息场景' })
    const m2 = await waitState(r2.body.id, 'waiting')
    expect(calls).toEqual(['orchestrator'])
    expect(m2.both).toBe(false)
  })

  it('8) casual greeting finishes via next=done with no draft, no TaskGroup, and ignores spurious draft text', async () => {
    const calls: string[] = []
    const run = vi.fn<Reasoner['run']>(async role => {
      calls.push(role)
      return reply({ text: '你好！今天想讨论什么？', next: 'done', draft: '不应被采纳的草稿' })
    })
    host = clusterHost({ run })
    const { body } = await post('meetings', { project_id, text: '你好' })
    const m = await waitState(body.id, 'idle')
    expect(calls).toEqual(['orchestrator'])
    expect(m.draft).toBeUndefined()
    expect(m.draft_history).toBeUndefined()
    expect(m.entries.at(-1)?.draft).toBeUndefined()
    expect(m.entries.at(-1)?.next).toBe('done')
    expect(host.store.cluster.groups.list()).toHaveLength(0)
  })

  it('9) asking about existing plan preserves current draft; empty draft on ready reuses current draft; revision preserves history', async () => {
    let step = 0
    const calls: string[] = []
    const run = vi.fn<Reasoner['run']>(async role => {
      calls.push(role)
      step++
      if (step === 1) return reply({ text: '提交初版规划。', next: 'ready', draft: '正式规划 v1' })
      if (step === 2) return reply({ text: '第二步负责接口回归验证。', next: 'done', draft: '' })
      if (step === 3) return reply({ text: '确认原规划无需修改，可直接提交。', next: 'ready', draft: '' })
      return reply({ text: '根据新需求更新为 v2。', next: 'ready', draft: '正式规划 v2（含新约束）' })
    })
    host = clusterHost({ run })

    // Turn 1: create v1
    const { body } = await post('meetings', { project_id, text: '起草发布规划' })
    let m = await waitState(body.id, 'ready')
    expect(m.draft).toBe('正式规划 v1')
    expect(m.draft_version).toBe(1)

    // Turn 2: question about existing plan -> done, draft preserved!
    await post(`meetings/${m.id}`, { action: 'send', expected_version: m.version, text: '解释一下第二步做什么' })
    m = await waitState(m.id, 'idle')
    expect(m.draft).toBe('正式规划 v1')
    expect(m.draft_version).toBe(1)
    expect(m.draft_history).toHaveLength(1)

    // Turn 3: ready with empty draft reuses v1 without regenerating!
    await post(`meetings/${m.id}`, { action: 'send', expected_version: m.version, text: '那就按当前草稿准备确认吧' })
    m = await waitState(m.id, 'ready')
    expect(m.draft).toBe('正式规划 v1')
    expect(m.draft_version).toBe(1)
    expect(m.draft_history).toHaveLength(1)

    // Turn 4: planner revises to v2 -> both v1 and v2 preserved with authors!
    await post(`meetings/${m.id}`, { action: 'send', expected_version: m.version, text: '@规划 加上回滚预案' })
    m = await waitState(m.id, 'ready')
    expect(m.draft).toBe('正式规划 v2（含新约束）')
    expect(m.draft_version).toBe(2)
    expect(m.draft_author).toBe('planner')
    expect(m.draft_history?.map(r => ({ version: r.version, author: r.author, content: r.content }))).toEqual([
      { version: 1, author: 'orchestrator', content: '正式规划 v1' },
      { version: 2, author: 'planner', content: '正式规划 v2（含新约束）' },
    ])
    expect(calls).toEqual(['orchestrator', 'orchestrator', 'orchestrator', 'planner'])
  })

  it('10) master invite_planner allows planner to independently investigate and return conclusion without forcing master back in', async () => {
    const meetingCalls: string[] = []
    const run = vi.fn<Reasoner['run']>(async (role, input) => {
      const ctx = JSON.parse(input)
      if (ctx.purpose === 'chat') {
        return reply({ response: { action: 'invite_planner', topic: '独立核查延迟瓶颈', focus: '只读查看指标文件' } })
      }
      if (ctx.purpose === 'meeting') {
        meetingCalls.push(role)
        const inspected = ctx.inspection_results ?? []
        if (inspected.length === 0) {
          return reply({ response: { action: 'project_read', path: 'metrics.txt', start_line: 1, lines: 20 } })
        }
        expect(inspected[0].result.content).toContain('p99=35ms')
        return reply({ response: { text: '已独立核查 metrics.txt，p99=35ms 满足要求。', next: 'ready', draft: '核查结论：当前架构满足性能要求。' } })
      }
      throw new Error('unexpected call')
    })
    host = clusterHost({ run })
    textFileApi(host.store, { run }, ['planner'])
    makeProjectDir({ 'metrics.txt': 'p99=35ms\n' })

    const { body } = await post('conversations', { project_id, text: '帮我核查一下延迟够不够用', mode: 'chat' })
    const convId = body.conversation.id
    await vi.waitFor(() => expect(host!.orchestrator.conversations.page(convId, owner).messages[0]?.invited_meeting_id).toBeTruthy())
    const meetingId = host.orchestrator.conversations.page(convId, owner).messages[0]!.invited_meeting_id!

    const m = await waitState(meetingId, 'ready')
    // Only planner was called inside the meeting (probe round + final round); orchestrator was NOT called inside the meeting!
    expect(meetingCalls.every(r => r === 'planner')).toBe(true)
    expect(meetingCalls.includes('orchestrator')).toBe(false)
    expect(m.auto_returned).toBe(true)
    const note = host.orchestrator.conversations.page(convId, owner).messages.find(msg => msg.meeting_id === meetingId)
    expect(note?.text).toContain('已独立核查 metrics.txt，p99=35ms 满足要求。')
    expect(note?.text).not.toContain(m.draft!)
    expect(m.draft).toContain('核查结论：当前架构满足性能要求。')

    // Also verify planner returning next=done on invite_planner auto-returns text conclusion!
    const inv2 = host.orchestrator.meetings.inviteFromMaster({
      project_id, conversation_id: convId, topic: '快速确认接口兼容性',
    }, { actor: owner, idempotency_key: 'inv-done' })
    const doneCalls: string[] = []
    run.mockImplementation(async (role, input) => {
      const ctx = JSON.parse(input)
      if (ctx.purpose === 'meeting') {
        doneCalls.push(role)
        return reply({ response: { text: '接口完全向后兼容，无需调整。', next: 'done', draft: '' } })
      }
      throw new Error('unexpected')
    })
    const m2 = await waitState(inv2.meeting.id, 'idle')
    expect(doneCalls).toEqual(['planner'])
    expect(m2.auto_returned).toBe(true)
    expect(m2.draft).toBeUndefined()
    const note2 = host.orchestrator.conversations.page(convId, owner).messages.find(msg => msg.meeting_id === inv2.meeting.id)
    expect(note2?.text).toContain('接口完全向后兼容，无需调整。')
  })

  it('11, 15) late response after user interjection cannot overwrite new plan, and confirmed plan cannot be modified', async () => {
    let releaseOld!: () => void
    const run = vi.fn<Reasoner['run']>(async (_role, input) => {
      const ctx = JSON.parse(input)
      if (ctx.purpose === 'meeting_plan') return reply(planFor('核验方案 B'))
      if (ctx.transcript.length === 1) {
        await new Promise<void>(r => { releaseOld = r })
        return reply({ text: '迟到的旧回复', next: 'ready', draft: '迟到的旧草稿' })
      }
      return reply({ text: '按新要求生成方案 B', next: 'ready', draft: '有效新草稿 B' })
    })
    host = clusterHost({ run })

    const { body } = await post('meetings', { project_id, text: '初版需求' })
    await vi.waitFor(() => expect(releaseOld).toBeTypeOf('function'))
    const paused = await post(`meetings/${body.id}`, { action: 'pause', expected_version: body.version })
    expect(paused.status).toBe(200)
    await post(`meetings/${body.id}`, { action: 'send', expected_version: paused.body.version, text: '改成方案 B' })
    releaseOld()
    const m = await waitState(body.id, 'ready')

    const afterLate = get(m.id)
    expect(afterLate.draft).toBe('有效新草稿 B')
    expect(afterLate.entries.some(e => e.text === '迟到的旧回复')).toBe(false)
    expect(afterLate.draft_history?.some(d => d.content === '迟到的旧草稿')).toBe(false)

    host.store.cluster.projects.save({ ...host.store.cluster.projects.get(project_id)!, working_directory: fixtureDirectory })
    const review = await reviewPlan(host, afterLate)
    expect(host.store.cluster.groups.list()).toHaveLength(0)
    const confirmed = await post(`meetings/${afterLate.id}`, review)
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.state).toBe('transferred')
    expect(confirmed.body.confirmed_draft?.content).toBe('有效新草稿 B')
    expect(host!.store.cluster.groups.get(confirmed.body.task_id)?.stage).toBe('waiting_input')
    expect(host.store.cluster.groups.get(confirmed.body.task_id)?.grant_id).toBeTruthy()

    // Subsequent mutations rejected
    const mutateAfterConfirm = await post(`meetings/${afterLate.id}`, { action: 'send', expected_version: confirmed.body.version, text: '再改一下' })
    expect(mutateAfterConfirm.status).toBe(409)
  })

  it('13) stops cleanly on budget exhaustion and duplicate peer replies without infinite calls', async () => {
    let counter = 0
    const calls: string[] = []
    const run = vi.fn<Reasoner['run']>(async role => {
      calls.push(role)
      return reply({ text: `${role} 观点 #${++counter}`, next: 'peer', draft: '' })
    })
    host = clusterHost({ run })
    const { body } = await post('meetings', { project_id, text: '深度辩论', budget: 4 })
    expect(await waitState(body.id, 'paused')).toMatchObject({ spoken: 4, round_limit: 4, end_reason: 'budget_exhausted' })
    expect(MEETING_PROTOCOL_INSTRUCTIONS).toContain('实质异议')
    const m = await waitState(body.id, 'paused')
    expect(calls).toEqual(['orchestrator', 'planner', 'orchestrator', 'planner'])
    expect(m.remaining).toBe(0)

    // Duplicate response detection stops early
    const dupCalls: string[] = []
    run.mockImplementation(async role => {
      dupCalls.push(role)
      return reply({ text: role === 'orchestrator' ? '总控重复观点' : '规划观点', next: 'peer', draft: '' })
    })
    const r2 = await post('meetings', { project_id, text: '重复检测', budget: 6 })
    const m2 = await waitState(r2.body.id, 'paused')
    expect(dupCalls).toEqual(['orchestrator', 'planner', 'orchestrator'])
    expect(m2.error).toContain('重复发言')
  })

  it('14) summarize calls only orchestrator and never triggers planner', async () => {
    let phase = 'discuss'
    const calls: string[] = []
    const run = vi.fn<Reasoner['run']>(async role => {
      calls.push(role)
      if (phase === 'discuss') return reply({ text: '等待用户确认方向', next: 'user', draft: '阶段草稿' })
      // Even if orchestrator mistakenly returns peer during summarize, planner must NOT be called!
      return reply({ text: '总控汇总完成', next: 'ready', draft: '汇总后的最终规划' })
    })
    host = clusterHost({ run })
    const { body } = await post('meetings', { project_id, text: '@规划 先提初步问题' })
    const m1 = await waitState(body.id, 'waiting')
    expect(calls).toEqual(['planner'])

    calls.length = 0
    phase = 'summarize'
    await post(`meetings/${m1.id}`, { action: 'summarize', expected_version: m1.version })
    const m2 = await waitState(m1.id, 'ready')
    expect(calls).toEqual(['orchestrator'])
    expect(m2.summary).toBe(false)
    expect(m2.draft).toBe('汇总后的最终规划')

    // Even if model returns peer during summarize, host stops in paused without calling planner
    calls.length = 0
    run.mockImplementation(async role => {
      calls.push(role)
      return reply({ text: '试图踢回对方', next: 'peer', draft: '' })
    })
    await post(`meetings/${m2.id}`, { action: 'summarize', expected_version: m2.version })
    const m3 = await waitState(m2.id, 'paused')
    expect(calls).toEqual(['orchestrator'])
    expect(m3.remaining).toBe(0)
  })

  it('16) preserves independent readonly investigation, receipts, and accurate token accounting', async () => {
    const sessions: Record<string, { read_only?: boolean; no_subagents?: boolean; permission_mode?: string }> = {}
    const run = vi.fn<Reasoner['run']>(async (role, input, _schema, _signal, config, session) => {
      const ctx = JSON.parse(input)
      sessions[role] = { read_only: session?.read_only, no_subagents: session?.no_subagents, permission_mode: session?.permission_mode }
      config?.on_token_usage?.({
        id: `${role}-${Date.now()}-${Math.random()}`,
        kind: 'request',
        counts: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
      })
      if ((ctx.inspection_results ?? []).length === 0) {
        return reply({ response: { action: 'project_read', path: 'README.md', start_line: 1, lines: 10 } })
      }
      return reply({ response: { text: '已核查 README.md 并完成规划。', next: 'ready', draft: '核查后规划' } })
    })
    host = clusterHost({ run })
    textFileApi(host.store, { run })
    makeProjectDir({ 'README.md': '# Demo Project\n' })

    const { body } = await post('meetings', { project_id, text: '核查项目并给出规划' })
    const m = await waitState(body.id, 'ready')
    expect(Object.keys(sessions)).toEqual(['orchestrator'])
    expect(sessions.orchestrator).toEqual({ read_only: true, no_subagents: true, permission_mode: 'ask' })
    expect(m.entries.at(-1)?.receipts?.some(r => r.kind === 'probe' && r.tool === 'project_read')).toBe(true)
    const usage = tokenUsage(host.store)
    expect(usage.cumulative.total_tokens).toBe(300) // 2 model rounds (probe + final) for orchestrator only; 0 for planner
  })

  it('17) after service restart, ready/waiting/idle/ended/transferred meetings never auto-invoke models and discussing meetings pause safely', async () => {
    const base = resolve('.cache/test-meeting-restart')
    mkdirSync(base, { recursive: true })
    const dir = mkdtempSync(join(base, 'restart-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'state.sqlite')

    const makeEngine = (store: Store) => {
      const unavailable = () => { throw new Error('No runtime should execute in this fixture') }
      return new Engine({
        repo: store,
        policy: () => ({ version: 'local', paused: true, evalTimeoutMs: 1000,
          gate: () => ({ admissible: false, reason: 'local' }), revalidate: () => false, admitsInferred: () => false }),
        scope: { scope: () => ({ listened: false, reason: 'local' }) },
        assessor: { request: unavailable },
        executor: { start: unavailable, deliver: unavailable, stop: unavailable },
        outbox: { send: unavailable, status: () => undefined, withdraw: unavailable },
      })
    }

    const store1 = new Store(dbPath)
    let id1 = '', id2 = '', id3 = '', id4 = ''
    try {
      const engine1 = makeEngine(store1)
      let releaseDiscussing!: () => void
      const run1 = vi.fn<Reasoner['run']>(async (_role, input, _s, signal) => {
        const ctx = JSON.parse(input)
        const topic = ctx.goal ?? ctx.transcript[0].text
        if (topic === 'ready-room') return reply({ text: 'ok', next: 'ready', draft: '规划稿' })
        if (topic === 'waiting-room') return reply({ text: 'ask', next: 'user', draft: '' })
        if (topic === 'idle-room') return reply({ text: 'hi', next: 'done', draft: '' })
        await new Promise<void>(resolve => {
          releaseDiscussing = resolve
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        return reply({ text: 'never', next: 'done', draft: '' })
      })
      const orch1 = new Orchestrator(store1, engine1, { run: run1 })
      try {
        const project = { id: 'restart-project', name: 'Restart Test', owner, created_at: new Date().toISOString() }
        store1.cluster.projects.add(project)
        id1 = orch1.meetings.start({ project_id: project.id, text: 'ready-room' }, { actor: owner, idempotency_key: 'r1' }).id
        id2 = orch1.meetings.start({ project_id: project.id, text: 'waiting-room' }, { actor: owner, idempotency_key: 'r2' }).id
        id3 = orch1.meetings.start({ project_id: project.id, text: 'idle-room' }, { actor: owner, idempotency_key: 'r3' }).id
        await vi.waitFor(() => {
          expect(orch1.meetings.get(id1, owner).state).toBe('ready')
          expect(orch1.meetings.get(id2, owner).state).toBe('waiting')
          expect(orch1.meetings.get(id3, owner).state).toBe('idle')
        })
        id4 = orch1.meetings.start({ project_id: project.id, text: 'discussing-room' }, { actor: owner, idempotency_key: 'r4' }).id
        await vi.waitFor(() => expect(releaseDiscussing).toBeTypeOf('function'))
      } finally {
        await orch1.closeAndDrain()
      }
    } finally {
      store1.close()
    }

    // Simulate service restart with fresh Store + Orchestrator
    const store2 = new Store(dbPath)
    try {
      const engine2 = makeEngine(store2)
      const run2 = vi.fn<Reasoner['run']>(async () => reply({ text: 'should not run', next: 'done', draft: '' }))
      const orch2 = new Orchestrator(store2, engine2, { run: run2 })
      try {
        orch2.recover()
        await new Promise(r => setTimeout(r, 80))

        expect(run2).not.toHaveBeenCalled()
        expect(orch2.meetings.get(id1, owner).state).toBe('ready')
        expect(orch2.meetings.get(id2, owner).state).toBe('waiting')
        expect(orch2.meetings.get(id3, owner).state).toBe('idle')
        expect(orch2.meetings.get(id4, owner).state).toBe('paused')
        expect(orch2.meetings.get(id4, owner).error).toContain('服务重启')
      } finally {
        await orch2.closeAndDrain()
      }
    } finally {
      store2.close()
    }
  })

  it('protocol & prompt sync: preserves custom AGENTS.md/skills/prompts, upgrades legacy planner default, and validates schema across Codex/AGY/Claude/DSH/API', () => {
    host = clusterHost({ run: async () => reply({ text: 'ok', next: 'done', draft: '' }) })
    const settings = new ClusterSettings(host.store)

    // Default planner gets updated autonomous instructions
    const defaultPlanner = settings.read().agents.find(a => a.id === 'planner')!
    expect(defaultPlanner.agent_md).toBe(PLANNER_DEFAULT_INSTRUCTIONS)

    // Legacy exact planner default in DB upgrades on read without mutating custom text
    const raw = host.store.get<any>('cluster-configuration') ?? settings.read()
    host.store.set('cluster-configuration', {
      ...raw,
      agents: raw.agents.map((a: any) => a.id === 'planner'
        ? { ...a, agent_md: '你是规划 Agent。独立审视方案，指出风险和分歧，向用户或总控提问。维护完整规划草稿，不代替用户决策，不派发或执行任务。' }
        : a.id === 'orchestrator'
          ? { ...a, agent_md: '用户自定义总控正文，不可修改', skills: [{ id: 's1', name: '自定义Skill', content: '保留内容' }], prompts: [{ id: 'p1', name: '自定义Prompt', content: '保留提示' }] }
          : a),
    })
    const upgraded = settings.read()
    expect(upgraded.agents.find(a => a.id === 'planner')!.agent_md).toBe(PLANNER_DEFAULT_INSTRUCTIONS)
    const customMaster = upgraded.agents.find(a => a.id === 'orchestrator')!
    expect(customMaster.agent_md).toBe('用户自定义总控正文，不可修改')

    // Meeting instructions for both AGY orchestrator and Codex planner include autonomy rules AND preserve custom text
    const masterPrompt = agentInstructions('orchestrator', {
      ...settings.reasoning(customMaster),
      prompt_purpose: 'meeting',
    })
    expect(masterPrompt).toContain('用户自定义总控正文，不可修改')
    expect(masterPrompt).toContain('Skill: 自定义Skill\n保留内容')
    expect(masterPrompt).toContain('Prompt: 自定义Prompt\n保留提示')
    expect(masterPrompt).toContain('不存在强制轮流或审批复审关系')
    expect(masterPrompt).not.toContain('done') // The selected meeting protocol owns the routing fields.
    expect(MEETING_PROTOCOL_INSTRUCTIONS).toContain('done=')

    // Custom planner agent_md is never overwritten
    const { id: pid, version: pver, ...pfields } = upgraded.agents.find(a => a.id === 'planner')!
    settings.saveAgent(pid, { ...pfields, agent_md: '用户手写规划规则', expected_version: pver }, { actor: owner, idempotency_key: 'custom-planner' })
    expect(settings.read().agents.find(a => a.id === 'planner')!.agent_md).toBe('用户手写规划规则')

    // Schema compatibility check: meeting answer wrapped with inspection envelope + codexChatSchema + OutputFormat
    const meetingAnswerSchema = z.toJSONSchema(z.object({
      text: z.string().trim().min(1).max(16000),
      next: z.enum(['peer', 'user', 'ready', 'done']),
      draft: z.string().trim().max(15000),
    }).strict())
    const wrapped = extendHostEnvelope(meetingAnswerSchema, [
      ...PlanningProbeActionSchema.options.map(option => z.toJSONSchema(option)),
      z.toJSONSchema(PlanningWebActionSchema),
      ...HistoryQuerySchema.options.map(option => z.toJSONSchema(option)),
    ])
    // Root must specify type: "object" (required by AGY stream-json and Codex)
    expect(wrapped.schema.type).toBe('object')
    expect(wrapped.schema.required).toEqual(['response'])

    const codexStrict = codexChatSchema(wrapped.schema)
    expect(codexStrict.type).toBe('object')
    expect(codexStrict.properties.response.anyOf).toBeInstanceOf(Array)

    const format = new OutputFormat(wrapped.schema)
    for (const next of ['peer', 'user', 'ready', 'done'] as const) {
      // Bare output (e.g., direct AGY/Claude/API answer) normalizes into host envelope
      const bare = format.read({ text: '测试回复', next, draft: next === 'ready' ? '草稿' : '' })
      expect(wrapped.finish(bare)).toEqual({ text: '测试回复', next, draft: next === 'ready' ? '草稿' : '' })
      // Enveloped output (e.g., Codex/DSH/API) validates directly
      const enveloped = format.read({ response: { text: '测试回复', next, draft: '' } })
      expect(wrapped.finish(enveloped)).toEqual({ text: '测试回复', next, draft: '' })
    }
  })
})
