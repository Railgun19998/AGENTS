import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createFixtureWorktree } from './fixtures/workspace-git.ts'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { clusterHost } from './fixtures/cluster.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { routeInvestigation } from '../src/cluster/investigation-routing.ts'
import * as meetingChecks from '../src/cluster/meeting-check.ts'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import { scopeReview } from '../src/cluster/operation-scope.ts'
import type { ReviewRead } from '../src/cluster/read-approval.ts'
import { agyNative } from '../src/executor/adapters/agy-native.ts'
import { DshInProcess } from '../src/executor/adapters/dsh-reasoner.ts'
import * as dshRuntime from '../src/executor/adapters/dsh-runtime.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const project_id = 'fixture-project', actor = 'local-owner'
const identity = () => ({ actor, idempotency_key: crypto.randomUUID() })
const headers = () => ({ 'idempotency-key': crypto.randomUUID() })
let host: ReturnType<typeof clusterHost> | undefined, base: string | undefined
function folder() {
  const cache = resolve('.cache')
  mkdirSync(cache, { recursive: true })
  return base = mkdtempSync(join(cache, 'permission-binding-'))
}
function fixture(permission_mode: 'ask' | 'auto' | 'full', reasoner?: Parameters<typeof clusterHost>[0]) {
  const h = host = clusterHost(reasoner)
  const directory = folder(), root = join(directory, 'project')
  mkdirSync(root)
  h.store.cluster.projects.save({ ...h.store.cluster.projects.get(project_id)!, working_directory: root, permission_mode })
  return { h, root, directory }
}
afterEach(() => {
  vi.restoreAllMocks()
  host?.close()
  host = undefined
  if (base) rmSync(base, { recursive: true, force: true })
  base = undefined
})

it('reuses a verified DSH worker transcript for a tool-free peer answer in an isolated workspace', async () => {
  const seen: GenerateOptions[] = []
  class Offline extends LlmAdapter {
    providerInfo(id: string) { return { id, name: 'Synthetic' } }
    async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      seen.push(options)
      const text = JSON.stringify({ state: 'blocked', answer: seen.length === 1 ? 'original-marker' : 'peer-marker' })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const mount = dshRuntime.mountDsh
  vi.spyOn(dshRuntime, 'mountDsh').mockImplementation(async (ctx, entries, session) => {
    await mount(ctx, entries.filter(([name]) => name !== 'dsh-llm-deepseek-api-key'), session)
    if (entries.some(([name]) => name === 'dsh-llm-deepseek-api-key')) ctx.llm.registerAdapter(['deepseek-official'], new Offline())
  })
  const directory = folder()
  const adapter = new DshInProcess({ apiKey: () => undefined, sessionsDirectory: join(directory, 'sessions'), timeout_ms: 8000 })
  const config: ReasoningConfiguration = {
    runtime: { version: 0, path: '', model: 'synthetic', api_key_env: '' }, proxy: { mode: 'direct', url: '', no_proxy: '' },
    agent: { id: 'role-agent', version: 0, name: 'executor', role: 'executor', description: 'role', runtime: 'dsh',
      model: 'synthetic', agent_md: 'synthetic', enabled: true, skills: [], prompts: [] },
  }
  const event = vi.fn<NativeSession['event']>(), request = vi.fn<NativeSession['request']>()
  const work: NativeSession = { directory: createFixtureWorktree(directory), read_only: false, network_access: true, permission_mode: 'auto', file_permission_mode: 'auto',
    resource: vi.fn(), assertWork: vi.fn(), resourceBoundary: 'workspace', resourcePaths: ['.'], isolated_workspace: true,
    formal_worker: true, request, event }
  const run = (session: NativeSession) => adapter.run('executor', 'synthetic', {}, new AbortController().signal, config, session)
  const first = await run(work)
  expect(seen[0]?.tools?.map(tool => tool.name)).toContain('write')
  const started = event.mock.calls.find(([name]) => name === 'session.started')?.[1]
  expect(started).toMatchObject({ thread_id: first.thread_id, dsh_preset: expect.stringMatching(/^agents-read-v1-[a-f0-9]{64}$/) })
  const peer: NativeSession = { ...work, peer_answer: true, resourcePaths: [], resumed_thread: first.thread_id,
    dsh_preset: String(started!.dsh_preset), read_only: true, no_subagents: true, network_access: false,
    permission_mode: 'ask', file_permission_mode: 'ask' }
  for (const changed of [{ dsh_preset: 'agents-read-v1-' + '0'.repeat(64) }, { network_access: true }, { resourcePaths: ['.'] }]) {
    await expect(run({ ...peer, ...changed })).rejects.toThrow('DSH 调用未确认成功')
    expect(seen).toHaveLength(1)
  }
  const reply = await run(peer)
  expect(reply).toMatchObject({ thread_id: first.thread_id, output: { answer: 'peer-marker' } })
  expect(seen).toHaveLength(2)
  expect(seen[1]?.tools ?? []).toEqual([])
  expect(JSON.stringify(seen[1]?.messages)).toContain('original-marker')
  expect(request).not.toHaveBeenCalled()
}, 15000)

// A synthetic ACP peer only emits protocol messages. It never performs a network request.
const webPeer = `
import { createInterface } from 'node:readline'
const sessionId = 'synthetic'
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n')
const update = update => send({ method: 'session/update', params: { sessionId, update } })
let prompt
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, result } = JSON.parse(line)
  if (method === 'initialize')
    send({ id, result: { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } } })
  if (method === 'session/new') {
    update({ sessionUpdate: 'available_commands_update', availableCommands: ['plan', 'learn', 'usage'].map(name => ({ name })) })
    send({ id, result: { sessionId, modes: { currentModeId: 'default', availableModes: ['default', 'auto', 'plan'].map(id => ({ id, name: id })) },
      models: { availableModels: [{ modelId: 'synthetic' }] }, configOptions: [] } })
  }
  if (method === 'session/set_mode' || method === 'session/set_model') send({ id, result: {} })
  if (method === 'session/prompt') {
    prompt = id
    const toolCall = { name: 'search_web', toolCallId: 'web-1', kind: 'fetch', title: 'Search for example topic',
      status: 'pending', rawInput: { Query: 'example' } }
    update({ sessionUpdate: 'tool_call', ...toolCall })
    send({ id: 'permission', method: 'session/request_permission', params: { sessionId, toolCall,
      options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] } })
  }
  if (id === 'permission') {
    if (result?.outcome?.optionId !== 'yes') process.exit(2)
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'web-1', status: 'completed' })
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"state":"ready"}' } })
    send({ id: prompt, result: { stopReason: 'end_turn' } })
  }
})`

it.each(['ask', 'auto', 'full'] as const)('recognizes a pure AGY search by tool name in writable %s chat', async mode => {
  const directory = folder(), peer = join(directory, 'web-peer.mjs')
  writeFileSync(peer, webPeer)
  const observed = vi.fn()
  const result = await agyNative('synthetic', {}, new AbortController().signal, undefined, {
    directory, read_only: false, network_access: true, no_subagents: true, permission_mode: mode,
    event: vi.fn(), request: async (method, params) => {
      const review = scopeReview(directory, method, params, mode, true)
      observed(params.tool, review.scope, review.decision)
      return { decision: 'accept' }
    },
  }, { binary: process.execPath, directory, prefix: [peer], timeout_ms: 8000 })
  expect(result.output).toContain('ready')
  expect(observed).toHaveBeenCalledExactlyOnceWith('search_web', 'network', 'approve')
}, 10000)

it('does not transfer a queued unassigned full message into a newly selected ask project through a meeting', () => {
  const { h } = fixture('ask')
  const { conversations, meetings } = h.orchestrator
  // Keep both commands in the same tick, before the queued reply can begin.
  const page = conversations.start({ text: '稍后回复这条消息', permission_mode: 'full' }, identity())
  const conversation_id = page.conversation.id
  expect(page.messages[0]).toMatchObject({ state: 'queued', permission_mode: 'full' })
  const start = () => meetings.start({ conversation_id, project_id, text: '讨论新项目' }, identity())
  expect(start).toThrow(expect.objectContaining({ status: 409, code: 'conversation_busy' }))
  expect(conversations.get(conversation_id, actor).project_id).toBeUndefined()
  expect(meetings.list(project_id, actor)).toEqual([])
  conversations.stop(conversation_id, identity())
  expect(start()).toMatchObject({ project_id, permission_mode: 'ask', conversation_id })
  expect(conversations.page(conversation_id, actor).messages[0]).toMatchObject({ state: 'cancelled', permission_mode: 'full' })
})

it.each(['awaiting_plan_approval', 'preparing_execution'] as const)(
  'applies the newly assigned project policy to a legacy %s task without an execution scope', async stage => {
    const { h, root } = fixture('ask')
    const task = h.engine.createTaskGroup({ title: '旧任务', goal: '读取本地文档', permission_mode: 'full' }, identity()).task
    const saved = h.engine.saveTaskPlan(task.id, { expected_version: task.version, steps: [
      { id: 'one', role: 'executor', title: '查阅文件', acceptance: '提供核对结果', depends_on: [] },
    ] }, identity())
    const approvePlan = (version: number) => h.engine.approveTaskStage(task.id, {
      expected_version: version, stage: 'plan', target_hash: saved.plan!.hash, decision: 'approve',
    }, identity())
    const before = stage === 'preparing_execution' ? approvePlan(saved.task.version) : saved
    expect(before.task.stage).toBe(stage)
    expect(before.envelope).toBeUndefined()
    const assigned = await h.request('PUT', 'task-groups/' + task.id + '/project',
      { expected_version: before.task.version, project_id }, headers())
    expect(assigned).toMatchObject({ status: 200, body: { task: { project_id, permission_mode: 'ask', stage } } })
    expect(assigned.body.approvals).toEqual(before.approvals)
    const current = stage === 'awaiting_plan_approval' ? approvePlan(assigned.body.task.version).task : assigned.body.task
    const proposed = h.engine.saveTaskEnvelope(task.id, { expected_version: current.version, working_directory: root,
      runtime: 'agent_profiles', tools: ['native-read-only'], network_access: false, max_workers: 1, external_data: '合成数据' }, identity())
    expect(proposed.envelope).toMatchObject({ permission_mode: 'ask', tools: ['native-read-only'], network_access: false })
    expect(proposed.grant).toBeUndefined()
  })

it.runIf(process.platform === 'win32').each(['global', 'project'] as const)(
  'keeps a project meeting read attached to the same speaker when the %s permission for new work changes', async source => {
    const observed = vi.fn()
    const { h } = fixture('auto', { async run(_role, _text, _schema, signal, config, session) {
      if (config?.prompt_purpose === 'meeting') {
        const choice = await session!.review_read!({ path: 'outside.txt', first: 1, reason: 'external' }, signal)
        observed(session!.file_permission_mode, choice)
      }
      return { thread_id: 'fixture', turn_id: 'fixture', output: { response: { text: '已核对。', next: 'done', draft: '' } } }
    } })
    const created = await h.request('POST', 'meetings', { project_id, text: '核对外部文件', permission_mode: 'ask' }, headers())
    expect(created).toMatchObject({ status: 200, body: { permission_mode: 'auto' } })
    const room = () => h.orchestrator.meetings.get(created.body.id, actor)
    await vi.waitFor(() => expect(room().check).toMatchObject({ state: 'pending', kind: 'read' }), { timeout: 5000 })
    const current = room()
    const { version, proxy, lan_port } = (await h.request('GET', 'harness-settings')).body
    const changed = source === 'global'
      ? await h.request('PUT', 'harness-settings', { expected_version: version, proxy, lan_port, permission_mode: 'full' }, headers())
      : await h.request('PUT', 'projects/' + project_id + '/permission', { expected_version: 0, permission_mode: 'full' }, headers())
    expect(changed.status).toBe(200)
    expect(observed).not.toHaveBeenCalled()
    const answer = await h.request('POST', 'meetings/' + current.id, { action: 'decide_read', request_id: current.check!.id,
      expected_version: current.version, decision: 'approve' }, headers())
    expect(answer.status).toBe(200)
    await vi.waitFor(() => expect(observed).toHaveBeenCalledExactlyOnceWith('auto', 'approve'))
    expect(room().permission_mode).toBe('auto')
  })

it.runIf(process.platform === 'win32')('expires a meeting command when the current speaker changes models before approval', async () => {
  const command = vi.spyOn(meetingChecks, 'runMeetingCheck').mockResolvedValue({ status: 'completed', exit_code: 0 })
  const { h } = fixture('ask', { async run(_role, input, _schema, _signal, config) {
    const initial = config?.prompt_purpose === 'meeting' && !JSON.parse(input).inspection_results?.length
    return { thread_id: 'fixture', turn_id: 'fixture', output: { response: initial
      ? { action: 'meeting_test', command: 'node --version', description: '查看版本' }
      : { text: '已核对。', next: 'done', draft: '' } } }
  } })
  const created = await h.request('POST', 'meetings', { project_id, text: '核对版本' }, headers())
  expect(created.status).toBe(200)
  const room = () => h.orchestrator.meetings.get(created.body.id, actor)
  await vi.waitFor(() => expect(room().check).toMatchObject({ state: 'pending', command: 'node --version' }), { timeout: 5000 })
  const current = room()
  const settings = new ClusterSettings(h.store)
  const { id, version, ...profile } = settings.agents().find(agent => agent.id === current.speaker)!
  settings.saveAgent(id, { ...profile, expected_version: version, model: 'different-model' }, identity())
  const answer = await h.request('POST', 'meetings/' + current.id, { action: 'decide_test', request_id: current.check!.id,
    expected_version: current.version, decision: 'approve' }, headers())
  expect(answer.status).toBe(409)
  await vi.waitFor(() => expect(room().check).toBeUndefined(), { timeout: 5000 })
  expect(command).not.toHaveBeenCalled()
}, 12000)

it.runIf(process.platform === 'win32').each(['read', 'test'] as const)(
  'queues parallel meeting read and test decisions independently when %s starts first', async first => {
    const startSecond = Promise.withResolvers<void>(), observed = vi.fn()
    const { h } = fixture('ask', {
      capabilities: { text: true, host_tools: true, investigation: true, steer: 'unsupported', intermediate: 'unsupported',
        attribution: 'unknown', streaming: false },
      async run(_role, _input, _schema, signal, config, session) {
        if (config?.prompt_purpose === 'meeting') {
          const read = () => session!.review_read!({ path: 'outside.txt', first: 1, reason: 'external' }, signal)
          const test = () => session!.host_tools!.execute('agents_meeting_test',
            { command: 'node --version', description: '查看版本' }, 'check-version', 'fixture')
          const results = await Promise.all([first === 'read' ? read() : startSecond.promise.then(read),
            first === 'test' ? test() : startSecond.promise.then(test)])
          observed(...results)
        }
        return { thread_id: 'fixture', turn_id: 'fixture', output: '已核对。' }
      },
    })
    const created = await h.request('POST', 'meetings', { project_id, text: '核对外部文件和版本' }, headers())
    expect(created.status).toBe(200)
    const room = () => h.orchestrator.meetings.get(created.body.id, actor)
    const match = {
      read: { kind: 'read', state: 'pending', path: 'outside.txt' },
      test: { state: 'pending', command: 'node --version' },
    }
    const decide = (kind: 'read' | 'test', request_id: string) => h.request('POST', 'meetings/' + created.body.id, {
      action: 'decide_' + kind, expected_version: room().version, request_id, decision: kind === 'read' ? 'approve' : 'reject',
    }, headers())
    await vi.waitFor(() => expect(room().check).toMatchObject(match[first]), { timeout: 5000 })
    const original = room().check!.id
    startSecond.resolve()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(room().check).toMatchObject({ ...match[first], id: original })
    expect((await decide(first, original)).status).toBe(200)
    const second = first === 'read' ? 'test' : 'read'
    await vi.waitFor(() => expect(room().check).toMatchObject(match[second]))
    const next = room().check!.id
    expect(next).not.toBe(original)
    expect((await decide(first, original)).status).toBe(409)
    expect(room().check?.id).toBe(next)
    expect((await decide(second, next)).status).toBe(200)
    await vi.waitFor(() => expect(observed).toHaveBeenCalledExactlyOnceWith('approve', expect.objectContaining({
      state: 'completed', receipt: { request: { action: 'meeting_test' }, result: expect.objectContaining({ status: 'rejected' }) },
    })))
    expect(room().check).toBeUndefined()
  }, 10000)

it.runIf(process.platform === 'win32')('isolates parallel API reads and asks again for a repeated external read', async () => {
  const { h, root, directory } = fixture('auto')
  const settings = new ClusterSettings(h.store)
  const agent = settings.agents().find(agent => agent.id === 'orchestrator')!
  const config = { ...settings.reasoning(agent), agent: { ...agent, runtime: 'provider_api' as const, model: 'parallel-check' },
    prompt_purpose: 'plan' as const }
  const controller = new AbortController()
  const first = join(directory, 'first.txt'), second = join(directory, 'second.txt')
  writeFileSync(first, 'first marker')
  writeFileSync(second, 'second marker')
  writeFileSync(join(root, 'local.txt'), 'project marker')
  const decision = Promise.withResolvers<'approve' | 'reject'>()
  const review = vi.fn<ReviewRead>().mockReturnValueOnce(decision.promise).mockResolvedValueOnce('approve').mockResolvedValueOnce('reject')
  const session: NativeSession = { purpose: 'master_readonly', directory: root, read_only: true, no_subagents: true,
    permission_mode: 'ask', file_permission_mode: 'auto', network_access: false, review_read: review,
    assertWork: () => controller.signal.throwIfAborted(), request: vi.fn(), event: vi.fn() }
  const probe = new PlanningProbe(root, session.assertWork!, controller.signal, [], undefined, 'auto')
  const tools = routeInvestigation(true, config, session, probe).session!.investigation_tools!
  const read = (path: string) => tools.execute('project_read', { path, start_line: 1, lines: 1 })
  try {
    const batch = Promise.all([read(first), read(second)])
    expect(await read('local.txt')).toMatchObject({ content: 'project marker' })
    expect(review.mock.calls.map(([scope]) => scope.path)).toEqual([first])
    decision.resolve('reject')
    const [denied, allowed] = await batch
    expect(denied).toMatchObject({ error: 'project_probe_denied', reason: 'user_rejected' })
    expect(allowed).toMatchObject({ content: 'second marker', name: 'second.txt', external: true })
    const repeated = await read(second)
    expect(repeated).toMatchObject({ error: 'project_probe_denied', reason: 'user_rejected' })
    expect(review.mock.calls.map(([scope]) => scope.path)).toEqual([first, second, second])
    expect(JSON.stringify([denied, repeated, tools.receipts?.()])).not.toMatch(/first marker|second marker/)
  } finally {
    controller.abort()
    decision.resolve('reject')
  }
})
