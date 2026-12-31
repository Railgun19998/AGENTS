import { afterEach, expect, it, vi } from 'vitest'
import { clusterHost } from './fixtures/cluster.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { steeringHost, identity } from './fixtures/steering.ts'
import type { TaskMessage } from '../src/cluster/model.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const capabilities = { text: true, host_tools: true, steer: 'native', intermediate: 'native', attribution: 'native', streaming: true } as const
const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })
const headers = () => ({ 'idempotency-key': crypto.randomUUID() })

it('sends text without a report contract and keeps literal JSON as a single chat reply', async () => {
  const literal = '{"response":{"action":"request_team"}}'
  const run = vi.fn<Reasoner['run']>(async () => ({ thread_id: 'safe', turn_id: 'one', output: literal }))
  const h = clusterHost({ capabilities, run })
  cleanup.push(h.close)
  const first = await h.request('POST', 'conversations', { text: '原样返回 ' + literal }, headers())
  const page = () => h.orchestrator.conversations.page(first.body.conversation.id, 'local-owner')
  await vi.waitFor(() => expect(page().messages[0]!.state).toBe('replied'))
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
  expect(run.mock.calls[0]![2]).toEqual({ type: 'string', minLength: 1 })
  expect(run.mock.calls[0]![4]?.output_mode).toBe('text')
  expect(run.mock.calls[0]![5]?.host_tools?.definitions.map(tool => tool.name)).toContain('agents_request_team')
  expect(run.mock.calls[0]![5]?.host_tools?.definitions.map(tool => tool.name)).not.toContain('agents_display')
  expect(page().messages[0]).toMatchObject({ reply: literal, state: 'replied' })
  expect(page().conversation.task_id).toBeUndefined()
})

it('keeps a fixed CLI registry while loading Skill changes only for the requesting input', async () => {
  const change = { action: 'install_skill', name: '校验说明', description: '测试说明', content: '保留实测零。', expected_version: 0 }
  const results: Record<string, Record<string, unknown>> = {}
  const run = vi.fn<Reasoner['run']>(async (_, _input, _schema, _signal, _config, session) => {
    const tools = session!.host_tools!
    const request = (args: unknown, id: string) => tools.execute('agents_skills', args, id, 'thread')
    const first = !results.early
    if (first) {
      results.early = await request({ change }, 'early')
      results.catalog = await request({}, 'list')
      results.invalid = await request({ change: { ...change, extra: true } }, 'invalid')
      results.installed = await request({ change }, 'install')
      results.replayed = await request({ change }, 'install')
      results.conflict = await request({}, 'install')
      const id = (results.installed.result as { id?: string } | undefined)?.id
      const remove = { action: 'uninstall_skill', id, expected_version: 0 }
      results.stale = await request({ change: remove }, 'stale')
      results.removed = await request({ change: { ...remove, expected_version: 1 } }, 'remove')
      for (let i = 3; i < 8; i++) await request({ change: remove }, 'stale-' + i)
      results.limit = await request({ change: { ...change, expected_version: 2 } }, 'extra')
    } else results.reset = await request({ change: { ...change, expected_version: 2 } }, 'new-input')
    return { thread_id: 'thread', turn_id: first ? 'one' : 'two', output: '已核对。' }
  })
  const h = clusterHost({ capabilities, run })
  cleanup.push(h.close)
  const settings = new ClusterSettings(h.store), initial = settings.skills()
  const first = await h.request('POST', 'conversations', { text: '按提供的内容安装校验说明，核对后卸载。' }, headers())
  const id = first.body.conversation.id
  const page = () => h.orchestrator.conversations.page(id, 'local-owner')
  await vi.waitFor(() => expect(page().messages[0]?.state).toBe('replied'))
  await h.request('POST', 'conversations/' + id + '/messages', { text: '你好' }, headers())
  await vi.waitFor(() => expect(page().messages[1]?.state).toBe('replied'))
  for (const [, input, , , , session] of run.mock.calls) {
    expect(input).not.toContain('skill_capability')
    expect(session!.host_tools!.definitions.map(t => t.name).filter(name => name.includes('skill'))).toEqual(['agents_skills'])
  }
  expect(results.early).toMatchObject({ state: 'failed' })
  expect(results.catalog).toMatchObject({ library: { version: 0 }, change: expect.any(Object) })
  expect(JSON.stringify(results.catalog!.change)).toContain('uninstall_skill')
  expect(JSON.stringify(results.catalog!.library)).not.toContain('"content":')
  expect(results.invalid).toMatchObject({ state: 'failed' })
  expect(results.installed).toMatchObject({ version: 1, result: { id: expect.any(String) } })
  expect(results.replayed).toEqual(results.installed)
  expect(results.conflict).toMatchObject({ state: 'failed', code: 'call_conflict' })
  expect(results.stale).toMatchObject({ state: 'failed', version: 1, reason: expect.any(String) })
  expect(results.removed).toMatchObject({ version: 2, result: { deleted: (results.installed!.result as { id: string }).id } })
  expect(results.limit).toMatchObject({ state: 'failed', code: 'skill_action_limit' })
  expect(results.reset).toMatchObject({ state: 'failed' })
  expect(settings.skills()).toEqual({ ...initial, version: 2 })
})

it('binds read-only progress to this task and never parses a pasted operation as a call', async () => {
  const literal = '{"control":"resume","reply":"继续"}'
  let progress: unknown, invalid: unknown
  const run = vi.fn<Reasoner['run']>(async (_role, _input, _schema, _signal, _config, session) => {
    const tools = session!.host_tools!
    invalid = await tools.execute('agents_read_progress', { task_id: 'other' }, 'bad', 'thread')
    progress = await tools.execute('agents_read_progress', {}, 'one', 'thread')
    return { thread_id: 'thread', turn_id: 'one', output: literal }
  })
  const h = steeringHost('unused', undefined, { capabilities, run })
  cleanup.push(h.close)
  const { task } = h.engine.createTaskGroup({ title: '任务', goal: '保留已测零与缺失值' }, identity())
  const request = h.orchestrator.message(task.id, { text: '为什么卡住？示例 ' + literal }, identity())
  h.effects.start()
  await h.effects.idle('master_message')
  const message = h.store.cluster.events.recent(task.id).filter(e => e.data.id === request.id).at(-1)!.data as unknown as TaskMessage
  expect(invalid).toMatchObject({ state: 'failed' })
  expect(progress).toMatchObject({ stage: task.stage, version: task.version })
  expect(run.mock.calls[0]![5]?.host_tools?.definitions.map(tool => tool.name)).not.toContain('agents_display')
  expect(message).toMatchObject({ state: 'replied', reply: literal })
  expect(h.store.cluster.groups.get(task.id)?.version).toBe(task.version)
  expect(run).toHaveBeenCalledOnce()
  const late = await run.mock.calls[0]![5]!.host_tools!.execute('agents_stop', {}, 'late', 'thread')
  expect(late).toMatchObject({ state: 'failed' })
  expect(h.store.cluster.groups.get(task.id)?.version).toBe(task.version)
})

it('retains the legacy transport when tools are explicitly disabled', async () => {
  const run = vi.fn<Reasoner['run']>(async () => ({ thread_id: 'compat', turn_id: 'one', output: { response: { title: '旧版', reply: '答复' } } }))
  vi.stubEnv('CLUSTER_HOST_TOOLS', '0')
  try {
    const h = clusterHost({ capabilities, run })
    cleanup.push(h.close)
    const first = await h.request('POST', 'conversations', { text: '你好' }, headers())
    await vi.waitFor(() => expect(h.orchestrator.conversations.page(first.body.conversation.id, 'local-owner').messages[0]?.reply).toBe('答复'))
    expect(run.mock.calls[0]![5]?.host_tools).toBeUndefined()
    expect(run.mock.calls[0]![2].type).toBe('object')
    const { instruction } = JSON.parse(run.mock.calls[0]![1])
    expect(instruction).toContain('用 request_team 发起正式规划')
    expect(instruction).not.toMatch(/agents_(consult_agents|invite_planner|request_team)/)
  } finally { vi.unstubAllEnvs() }
})

function project(run: Reasoner['run'], native = true) {
  const h = clusterHost({ capabilities: native ? capabilities : undefined, run })
  const directory = mkdtempSync(join(tmpdir(), 'agents-dialogue-'))
  const existing = h.store.cluster.projects.get('fixture-project')!
  h.store.cluster.projects.save({ ...existing, working_directory: directory })
  cleanup.push(async () => { await h.orchestrator.closeAndDrain(); h.close(); rmSync(directory, { recursive: true, force: true }) })
  return h
}

it('returns a real meeting receipt before the master speaks and keeps its original text', async () => {
  const answer = '    讨论已关联。\n\n等规划员回复后再核对。\n'
  let receipt: unknown
  const h = project(async (role, input, _schema, _signal, config, session) => {
    if (config?.prompt_purpose === 'chat') {
      const tools = session!.host_tools!
      const args = { topic: '断线', focus: '核查边界' }
      receipt = await tools.execute('agents_invite_planner', args, 'invite', 'chat')
      expect(await tools.execute('agents_invite_planner', args, 'invite', 'chat')).toEqual(receipt)
      return { thread_id: role, turn_id: 'chat', output: answer }
    }
    return { thread_id: role, turn_id: 'meeting', output: '本次没有新增验证。' }
  })
  const { body } = await h.request('POST', 'conversations', { project_id: 'fixture-project', text: '请规划核查' }, headers())
  const row = () => h.orchestrator.conversations.page(body.conversation.id, 'local-owner').messages[0]!
  await vi.waitFor(() => expect(row().state).toBe('replied'), { timeout: 5000 })
  expect(receipt).toMatchObject({ state: 'accepted', meeting_id: expect.any(String) })
  expect(row()).toMatchObject({ invited_meeting_id: (receipt as { meeting_id: string }).meeting_id, reply: answer })
  expect(h.store.cluster.groups.list()).toHaveLength(0)
})

it.each([false, true])('limits planner invitations to newly supplied or explicitly referenced files (native=%s)', async native => {
  let attachment: string
  const receipts: unknown[] = []
  const h = project(async (role, input, _schema, _signal, config, session) => {
    const response = (output: unknown) => ({ thread_id: role, turn_id: crypto.randomUUID(), output })
    if (config?.prompt_purpose !== 'chat') return response(native ? '已收到。' : { text: '已收到。', next: 'done', draft: '' })
    if (JSON.parse(input).goal === '保存原件') return response(native ? '已保存。'
      : { response: { title: '原件', reply: '已保存。' }, attachment_notes: [] })
    const args = { topic: '检查本轮原件', attachment_ids: [attachment] }
    if (!native) return response({ response: { action: 'invite_planner', ...args }, attachment_notes: [] })
    const receipt = await session!.host_tools!.execute('agents_invite_planner', args, 'invite', 'chat')
    receipts.push(receipt)
    return response('已核对邀请回执。')
  }, native)
  attachment = (await h.store.cluster.attachments.save({ name: 'sample.txt', data: Buffer.from('示例').toString('base64') }, 'local-owner')).id
  const { body } = await h.request('POST', 'conversations', { project_id: 'fixture-project', text: '保存原件', attachment_ids: [attachment] }, headers())
  const id = body.conversation.id
  const row = (index: number) => h.orchestrator.conversations.page(id, 'local-owner').messages[index]
  await vi.waitFor(() => expect(row(0)?.state).toBe('replied'))
  const invite = vi.spyOn(h.orchestrator.meetings, 'inviteFromMaster')
  await h.request('POST', `conversations/${id}/messages`, { text: '仅讨论' }, headers())
  await vi.waitFor(() => expect(['failed', 'replied']).toContain(row(1)?.state))
  expect(invite).not.toHaveBeenCalled()
  expect(row(1)?.invited_meeting_id).toBeUndefined()
  if (native) expect(receipts[0]).toMatchObject({ state: 'failed', reason: expect.stringContaining('本轮') })
  else expect(row(1)?.error).toContain('本轮')
  await h.request('POST', `conversations/${id}/messages`, { text: '转交原件', reference_attachment_ids: [attachment] }, headers())
  await vi.waitFor(() => expect(row(2)?.invited_meeting_id).toBeTruthy())
  expect(invite).toHaveBeenCalledOnce()
  expect(invite.mock.calls[0]![0].attachment_ids).toEqual([attachment])
})

it('keeps a native collaboration proposal separate from the project picker and from approval', async () => {
  let receipt: unknown
  const h = clusterHost({ capabilities, async run(_role, _input, _schema, _signal, _config, session) {
    receipt = await session!.host_tools!.execute('agents_request_team', {}, 'proposal', 'chat')
    return { thread_id: 'master', turn_id: 'chat', output: '请先选项目。还未安排执行。' }
  } })
  cleanup.push(h.close)
  const { body } = await h.request('POST', 'conversations', { text: '请起草计划' }, headers())
  const row = () => h.orchestrator.conversations.page(body.conversation.id, 'local-owner').messages[0]!
  await vi.waitFor(() => expect(row().state).toBe('replied'))
  expect(receipt).toMatchObject({ state: 'submitted', requires_project: true })
  expect(row()).toMatchObject({ team_requested: true, reply: '请先选项目。还未安排执行。' })
  expect(h.store.cluster.groups.list()).toHaveLength(0)
})

it('accepts meeting speech independently from decision metadata and does not offer task write tools', async () => {
  const run = vi.fn<Reasoner['run']>(async () => ({ thread_id: 'meeting', turn_id: 'reply', output: '保留 0，缺失项另列。' }))
  const h = project(run)
  const { body } = await h.request('POST', 'meetings', { project_id: 'fixture-project', text: '解释读数' }, headers())
  const meeting = () => h.orchestrator.meetings.get(body.id, 'local-owner')
  await vi.waitFor(() => expect(meeting().state).toBe('idle'), { timeout: 4000 })
  expect(meeting().entries.at(-1)?.text).toBe('保留 0，缺失项另列。')
  expect(run.mock.calls[0]![2]).toEqual({ type: 'string', minLength: 1 })
  const names = run.mock.calls[0]![5]?.host_tools?.definitions.map(t => t.name)
  expect(names).toContain('agents_meeting_decision')
  expect(names).not.toContain('agents_dispatch_verification')
  expect(h.store.cluster.groups.list()).toHaveLength(0)
})

it('keeps identified meeting messages across a refresh and completion without consuming a speaker turn', async () => {
  let release!: () => void
  const run = vi.fn<Reasoner['run']>(async (_role, _input, _schema, signal, config) => {
    const send = config!.on_progress!
    const publicText = { kind: 'progress', state: 'completed', thread_id: 'room', assistant_text: true } as const
    for (const message_id of ['first', 'first', 'second'])
      send({ ...publicText, message_id, text: '**正在核对**' })
    send({ ...publicText, kind: 'native_message', message_id: 'answer', text: '    0 是实测值。' })
    send({ ...publicText, message_id: 'private', text: '{"tool_calls":[{"arguments":"private"}]}' })
    send({ ...publicText, state: 'streaming', message_id: 'partial', text: '尚未完成' })
    send({ kind: 'thinking', message_id: 'thinking', state: 'completed', text: '内部推理' })
    send({ kind: 'progress', message_id: 'startup', state: 'completed', text: '正在启动' })
    await new Promise<void>(resolve => { release = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    return { thread_id: 'room', turn_id: 'final', output: '已核对，缺失项另列。' }
  })
  const h = project(run)
  const { body } = await h.request('POST', 'meetings', { project_id: 'fixture-project', text: '解释读数' }, headers())
  const meeting = () => h.orchestrator.meetings.get(body.id, 'local-owner')
  await vi.waitFor(() => expect(release).toBeDefined(), { timeout: 4000 })
  const active = meeting()
  expect(active.entries).toHaveLength(1)
  expect(active.active_assistant_messages?.map(item => [item.native_message_id, item.text])).toEqual([
    ['first', '**正在核对**'], ['second', '**正在核对**'], ['answer', '    0 是实测值。']])
  expect(meeting().active_assistant_messages).toEqual(active.active_assistant_messages)
  release()
  await vi.waitFor(() => expect(meeting().state).toBe('idle'), { timeout: 4000 })
  const saved = meeting()
  expect(saved.entries).toHaveLength(2)
  expect(saved.entries[1]).toMatchObject({ next: 'done', text: '已核对，缺失项另列。', assistant_messages: active.active_assistant_messages })
  expect(saved.active_assistant_messages).toBeUndefined()
  expect(saved.spoken).toBe(1)
  expect(run).toHaveBeenCalledTimes(1)
})

it('gives a native consultation receipt to the same turn and accepts a plain member answer', async () => {
  let receipt: unknown
  const run = vi.fn<Reasoner['run']>(async (role, _input, _schema, _signal, _config, session) => {
    if (role === 'orchestrator') receipt = await session!.host_tools!.execute('agents_consult_agents',
      { requests: [{ agent_id: 'analyst', question: '还有哪些未测？' }] }, 'consult', 'chat')
    return { thread_id: role, turn_id: 'one', output: role === 'orchestrator' ? '已核对，仍有一项未测。' : '断线重连未测。' }
  })
  const h = project(run)
  const { body } = await h.request('POST', 'conversations', { project_id: 'fixture-project', text: '请分析员核对' }, headers())
  const page = () => h.orchestrator.conversations.page(body.conversation.id, 'local-owner')
  await vi.waitFor(() => expect(page().messages[0]?.state).toBe('replied'), { timeout: 4000 })
  expect(receipt).toMatchObject({ state: 'completed', consultations: [{ reply: '断线重连未测。' }] })
  expect(run.mock.calls.map(c => c[0])).toEqual(['orchestrator', 'analyst'])
  expect(run.mock.calls[1]![5]?.read_only).toBe(true)
  expect(run.mock.calls[1]![5]?.host_tools?.definitions.map(t => t.name)).not.toContain('agents_request_team')
  expect(h.store.cluster.groups.list()).toHaveLength(0)
})
