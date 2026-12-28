import { afterEach, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { Store } from '../src/app/store.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { progressTranslation, readTranslations } from '../src/cluster/translation.ts'
import { RUNTIME_IDS, type RuntimeId } from '../src/cluster/model.ts'
import { createProgressBroadcast, type ProgressBroadcast } from '../src/cluster/progress-broadcast.ts'
import { purgeTurnRecords } from '../src/cluster/store.ts'
import { agyNative } from '../src/executor/adapters/agy-native.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { auxiliaryUsage } from '../src/cluster/auxiliary-usage.ts'
import { identity, steeringHost } from './fixtures/steering.ts'
import { deliveryHost } from './fixtures/task-delivery.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { listenForFetch } from './fixtures/http-listener.ts'

const owner = 'local-owner'
const cleanup: (() => Promise<unknown> | void)[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})

interface RequestBody {
  model: string; messages: { role: string; content: string }[]
  tools?: unknown; tool_choice?: unknown; stream?: boolean
}
function configure(settings: ClusterSettings, model: string, enabled = true) {
  const { version, ...config } = settings.auxiliary()
  config.features.translation.enabled = enabled
  for (const feature of ['title', 'task_memory', 'project_memory'] as const) config.features[feature].enabled = false
  settings.saveAuxiliary({ ...config, expected_version: version, default_model: { runtime: 'local_api', model } }, identity())
}
function useAgy(settings: ClusterSettings, agents: string[]) {
  settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: '', api_key_env: '' }, identity())
  for (const agent of agents) {
    const { id, version, ...profile } = settings.agents().find(item => item.id === agent)!
    settings.saveAgent(id, { ...profile, expected_version: version, runtime: 'antigravity_cli', model: '' }, identity())
  }
}
async function simulated(store: Store, reply: (body: RequestBody) => Promise<string> = async () => '检查公开摘要。') {
  const requests: RequestBody[] = []
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw) as RequestBody
    requests.push(body)
    const content = await reply(body)
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      model: body.model, choices: [{ message: { role: 'assistant', content, reasoning_content: 'DO NOT RECURSE' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 31, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 11 } },
    }))
  })
  cleanup.push(() => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()) }))
  const port = await listenForFetch(server)
  const settings = new ClusterSettings(store)
  settings.saveRuntime('local_api', { expected_version: 0, path: 'http://127.0.0.1:' + port + '/v1',
    model: 'fixture-local', api_key_env: '' }, identity())
  configure(settings, 'fixture-local')
  return { requests, settings }
}
async function fixture(reply?: (body: RequestBody) => Promise<string>) {
  const host = steeringHost()
  cleanup.push(() => host.close())
  const { store } = host
  const { requests, settings } = await simulated(store, reply)
  const scope = host.engine.createTaskGroup({ title: '测试', goal: 'PRIVATE-TASK' }, identity()).task.id
  const begin = (runtime: RuntimeId = 'antigravity_cli', agent_id = 'executor', controller = new AbortController()) =>
    progressTranslation(store, settings, { owner, kind: 'task', agent_id, runtime, scope, signal: controller.signal, valid: () => true })
  return { host, store, settings, requests, scope, begin }
}

it('uses only the source runtime for every role, preserves legacy settings and snapshots the selected translator', async () => {
  const { settings, requests, store, begin } = await fixture()
  const { version, ...config } = settings.auxiliary()
  settings.saveAuxiliary({ ...config, expected_version: version, applicable_models: ['codex'] }, identity())
  for (const runtime of RUNTIME_IDS.filter(id => id !== 'antigravity_cli')) {
    expect(begin(runtime, 'orchestrator')).toBeUndefined()
    expect(begin(runtime)).toBeUndefined()
  }
  const first = begin('antigravity_cli', 'orchestrator')!
  configure(settings, 'new-translation')
  const second = begin()!
  configure(settings, 'new-translation', false)
  expect(begin()).toBeUndefined()
  expect(begin('antigravity_cli', 'orchestrator')).toBeUndefined()
  expect(settings.auxiliary().applicable_models).toEqual(['codex'])
  const ids = [first, second].map(target => target.submit('Translate this.', () => true)).join(',')
  await vi.waitFor(() => expect(Object.values(readTranslations(store, owner, ids))).toEqual(['检查公开摘要。', '检查公开摘要。']))
  expect(requests.map(request => request.model).sort()).toEqual(['fixture-local', 'new-translation'])
})

it.each([
  { agent: '', runtime: 'gemini-default' },
  { agent: 'claude-local', runtime: 'gemini-default' },
  { agent: '', runtime: '' },
])('routes only AGY public thoughts for agent=$agent, runtime=$runtime, with a tool boundary', async ({ agent, runtime }) => {
  const { store, settings, host, requests, begin } = await fixture()
  const output: ProgressBroadcast[] = []
  const progress = createProgressBroadcast(value => output.push(value), { translation: begin() })
  const profile = settings.agents().find(item => item.id === 'executor')!
  const config = { agent: { ...profile, model: agent, runtime: 'antigravity_cli' as const },
    runtime: { version: 0, path: process.execPath, model: runtime, api_key_env: '' },
    on_progress: progress.push, on_thought_boundary: progress.boundary }
  const result = await agyNative('private context', { type: 'object', properties: { state: { type: 'string' }, summary: { type: 'string' } } },
    new AbortController().signal, config, { directory: host.directory, read_only: false, network_access: true,
      event() {}, request: async () => ({ decision: 'decline' }) },
    { directory: host.directory, binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'agy', 'translation'], timeout_ms: 10000 })
  progress.close()
  expect(JSON.parse(String(result.output))).toEqual({ state: 'ready', summary: 'final reply' })
  const translated = output.filter(item => item.translation_id)
  expect(translated.map(item => item.text)).toEqual(['Checking the file password=[REDACTED]', 'I will inspect again.'])
  const ids = translated.map(row => row.translation_id).join(',')
  await vi.waitFor(() => expect(Object.values(readTranslations(store, owner, ids))).toEqual(['检查公开摘要。', '检查公开摘要。']))
  expect(requests).toHaveLength(2)
  expect(JSON.stringify(requests)).not.toMatch(/must-not-appear|private-|private context|final reply|DO NOT RECURSE/)
})

it('holds partial words across pauses, respects message changes and flushes the final thought without a completed marker', () => {
  vi.useFakeTimers()
  const submit = vi.fn(() => crypto.randomUUID()), events: ProgressBroadcast[] = []
  const stream = createProgressBroadcast(item => events.push(item), { window_ms: 100, secrets: ['fixture-secret'],
    translation: { submit } })
  stream.push({ kind: 'thinking', text: 'Start with fixture-sec', message_id: 'a' })
  vi.advanceTimersByTime(120)
  expect(submit).not.toHaveBeenCalled()
  for (const text of 'ret safely. Next') stream.push({ kind: 'thinking', text, message_id: 'a' })
  vi.advanceTimersByTime(120)
  expect(events.map(r => r.text)).toEqual(['Start with [REDACTED] safely.'])
  stream.push({ kind: 'thinking', text: ' task', message_id: 'a' })
  stream.push({ kind: 'thinking', text: 'Last part', message_id: 'b' })
  stream.close()
  vi.runAllTimers()
  expect(events.map(r => r.text)).toEqual(['Start with [REDACTED] safely.', 'Next task', 'Last part'])
  expect(submit).toHaveBeenCalledTimes(3)
})

it('never treats punctuation inside a split credential as a completed sentence', () => {
  vi.useFakeTimers()
  const submit = vi.fn((_text: string) => crypto.randomUUID()), events: ProgressBroadcast[] = []
  const stream = createProgressBroadcast(item => events.push(item), { window_ms: 100, secrets: ['fixture.secret-value'],
    translation: { submit } })
  stream.push({ kind: 'thinking', text: 'Read the key fixture.' })
  vi.advanceTimersByTime(120)
  expect(submit).not.toHaveBeenCalled()
  stream.push({ kind: 'thinking', text: 'secret-value now.' })
  stream.boundary()
  stream.close()
  expect(events.map(r => r.text)).toEqual(['Read the key [REDACTED] now.'])
  expect(submit.mock.calls.map(row => row[0])).toEqual(['Read the key [REDACTED] now.'])
})

it('keeps Chinese, native messages, code blocks, ordinary progress and truncated input out of the request', async () => {
  const { requests, store, begin } = await fixture()
  const refused = createProgressBroadcast(() => false, { translation: begin() })
  refused.push({ kind: 'thinking', text: 'A discarded event.' })
  refused.close()
  const events: ProgressBroadcast[] = []
  const stream = createProgressBroadcast(value => events.push(value), { translation: begin() })
  stream.push({ kind: 'thinking', text: '确认 AGENTS 的 README.md 和 API。', state: 'completed' })
  stream.push({ kind: 'progress', text: 'Regular progress.' })
  stream.push({ kind: 'native_message', text: 'Plain native.', state: 'completed' })
  stream.push({ kind: 'thinking', text: 'Incomplete input.', truncated: true, state: 'completed' })
  stream.push({ kind: 'thinking', text: '    const indented = true\n     console.log(indented)', state: 'completed' })
  stream.push({ kind: 'thinking', text: 'I will check the parser. 已完成。\n```ts\nconst blocked = true\n```' })
  stream.close()
  expect(events.filter(row => row.translation_id)).toHaveLength(1)
  const id = events.at(-1)!.translation_id!
  await vi.waitFor(() => expect(readTranslations(store, owner, id)[id]).toBe('检查公开摘要。\n```ts\nconst blocked = true\n```'))
  expect(requests).toHaveLength(1)
  const payload = JSON.stringify(requests)
  expect(payload).toContain('I will check the parser. 已完成。')
  expect(payload).not.toMatch(/Regular progress|Plain native|Incomplete input|const blocked|README.md|discarded event|indented/)
})

it('links out-of-order replies by summary ID even when the translator condenses repeated numbers', async () => {
  const first = '141 of 141 server checks passed.', second = 'Checking browser integrations.'
  let release!: () => void
  const gate = new Promise<void>(done => { release = done })
  const { store, requests, begin } = await fixture(async body => {
    if (body.messages[1]!.content === first) { await gate; return '服务端 141 项检查全部通过。' }
    return '正在检查浏览器集成。'
  })
  const translation = begin()!
  const a = translation.submit(first, () => true)!, b = translation.submit(second, () => true)!
  expect(a).not.toBe(b)
  const read = () => readTranslations(store, owner, [a, b].join(','))
  try {
    await vi.waitFor(() => expect(read()).toEqual({ [b]: '正在检查浏览器集成。' }))
  } finally { release() }
  await vi.waitFor(() => expect(read()).toEqual({ [a]: '服务端 141 项检查全部通过。', [b]: '正在检查浏览器集成。' }))
  expect(requests.map(body => body.messages[1]!.content).sort()).toEqual([first, second])
  for (const id of [a, b]) expect(JSON.stringify(requests)).not.toContain(id)
  expect(auxiliaryUsage(store)).toMatchObject([{ calls: 2, successes: 2, failures: 0 }])
})

it('stores a stable translation link for the exact owner, survives a store restart and coalesces duplicate requests', async () => {
  let release!: () => void
  const gate = new Promise<void>(done => { release = done })
  const { host, store, scope, requests, begin } = await fixture(async () => { await gate; return '同一译文。' })
  const snapshot = begin()!, send = () => snapshot.submit('Duplicate public summary.', () => true)!
  const ids = [send(), send()]
  expect(new Set(ids).size).toBe(2)
  await vi.waitFor(() => expect(requests).toHaveLength(1))
  expect(readTranslations(store, owner, ids.join(','))).toEqual({})
  expect(Object.values(readTranslations(store, 'foreign', ids.join(',')))).toEqual([null, null])
  release()
  const hit = () => Object.values(readTranslations(store, owner, ids.join(',')))
  await vi.waitFor(() => expect(hit()).toEqual(['同一译文。', '同一译文。']))
  ids.push(send())
  await vi.waitFor(() => expect(hit()).toEqual(['同一译文。', '同一译文。', '同一译文。']))
  expect(requests).toHaveLength(1)
  expect(auxiliaryUsage(store)).toMatchObject([{ calls: 1, successes: 1, input_tokens: 31, output_tokens: 7, cached_input_tokens: 11, cache_hits: 1 }])
  expect(await host.request('GET', 'progress-translations?ids=' + ids.join(','))).toMatchObject({ status: 200, body: readTranslations(store, owner, ids.join(',')) })
  const reopened = new Store(store.path)
  try {
    expect(Object.values(readTranslations(reopened, owner, ids.join(',')))).toEqual(hit())
    expect(requests).toHaveLength(1)
    purgeTurnRecords(reopened, scope)
    expect(reopened.keys('progress-translation:')).toEqual([])
    expect(reopened.keys('auxiliary-cache:')).toEqual([])
  } finally { reopened.close() }
})

it('submits 100 standalone requests for the same work without tool declarations or accumulated history', async () => {
  const { store, requests, begin } = await fixture(async body => '检查公开摘要 #' + body.messages[1]!.content.match(/\d{4}/)![0] + '。')
  const events: ProgressBroadcast[] = []
  // Exercise a single long work in a fixture with room for 100 events. Production visibility limits stay unchanged.
  const stream = createProgressBroadcast(event => events.push(event), { translation: begin(), round_messages: 100 })
  for (let i = 0; i < 100; i += 10) {
    for (let n = 0; n < 10; n++) stream.push({ kind: 'thinking', state: 'completed', text: 'Standalone thought #' + (1000 + i + n) + '.' })
    const ids = events.slice(i).map(event => event.translation_id)
    const expected = Array.from({ length: 10 }, (_, n) => '检查公开摘要 #' + (1000 + i + n) + '。')
    await vi.waitFor(() => expect(Object.values(readTranslations(store, owner, ids.join(',')))).toEqual(expected),
      { timeout: 5000, interval: 10 })
  }
  stream.close()
  expect(events).toHaveLength(100)
  expect(requests).toHaveLength(100)
  const prefix = requests[0]!.messages[0]!
  const inputs = new Set<string>()
  for (const body of requests) {
    expect(body.model).toBe('fixture-local')
    expect(body.tools).toBeUndefined()
    expect(body.messages.map(m => m.role)).toEqual(['system', 'user'])
    expect(body.messages[0]).toEqual(prefix)
    const raw = JSON.stringify(body)
    expect(raw).not.toMatch(/检查公开摘要|DO NOT RECURSE|PRIVATE-TASK|agent\.md|Skills|worker_authorization/i)
    const matches = raw.match(/Standalone thought #\d{4}/g)
    expect(matches).toHaveLength(1)
    inputs.add(matches![0]!)
  }
  expect(inputs.size).toBe(100)
  expect(new Set(requests.map(body => body.messages[1]!.content.length)).size).toBe(1)
}, 20000)

it('ignores late success for a deleted task or aborted work, with no cached result or renewed inference on read', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const { store, scope, begin, requests } = await fixture(async () => { await gate; return '迟到的译文。' })
  const abort = new AbortController()
  const first = begin('antigravity_cli', 'executor', abort)!.submit('First late result.', () => true)!
  const second = begin()!.submit('Second late result.', () => true)!
  await vi.waitFor(() => expect(requests).toHaveLength(2))
  abort.abort()
  store.cluster.groups.save({ ...store.cluster.groups.get(scope)!, deleted_at: new Date().toISOString() })
  release()
  await vi.waitFor(() => expect(auxiliaryUsage(store)[0]?.calls).toBe(2))
  for (const id of [first, second]) expect(readTranslations(store, owner, id)).toEqual({ [id]: null })
  expect(store.keys('progress-translation:')).toEqual([])
  expect(store.keys('auxiliary-cache:')).toEqual([])
  expect(requests).toHaveLength(2)
})

it('does not block two native workers or write translated text into formal events, input, memory, acceptance or notifications', async () => {
  const inputs: string[] = []
  const host = deliveryHost({ run: async (role, input, _schema, _signal, config, session) => {
    inputs.push(input)
    session!.event('session.started', { thread_id: role })
    config!.on_progress!({ kind: 'thinking', text: 'Independent worker thought.', state: 'completed' })
    return { thread_id: role, turn_id: 'turn', output: { state: 'ready', summary: 'Final work result' } }
  } })
  cleanup.push(() => host.close())
  let release!: () => void
  const gate = new Promise<void>(done => { release = done })
  const { requests, settings } = await simulated(host.store, async () => { await gate; return '隔离译文。' })
  useAgy(settings, ['executor', 'analyst'])
  const id = host.prepare(['executor', 'analyst'].map(role => ({
    id: role, role, title: role, acceptance: '完成', depends_on: [], write_paths: [],
  })), undefined, ['native'], 2).task.id
  host.effects.start()
  try {
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    await vi.waitFor(() => expect(host.engine.taskGroup(id, owner).work_items.map(item => item.outcome)).toEqual(['completed', 'completed']))
    const events = host.store.cluster.events.list(0, id, 1000).filter(e => e.type === 'collaboration.progress')
    expect(events.map(event => event.data.agent_id).sort()).toEqual(['analyst', 'executor'])
    const ids = events.map(event => event.data.translation_id).join(',')
    expect(readTranslations(host.store, owner, ids)).toEqual({})
    release()
    await vi.waitFor(() => expect(Object.values(readTranslations(host.store, owner, ids))).toEqual(['隔离译文。', '隔离译文。']))
    expect(JSON.stringify([inputs, host.store.memory.entries.list(id), host.engine.taskGroup(id, owner),
      host.store.cluster.events.list(0, id, 1000)])).not.toContain('隔离译文')
    expect(host.store.db.prepare("SELECT COUNT(*) n FROM effect WHERE kind LIKE 'qq%'").get()!.n).toBe(0)
  } finally { release() }
})

it.each([['orchestrator', 'analyst'], ['analyst'], ['orchestrator'], []].map(agents => ({ agents })))(
  'translates only AGY summaries in ordinary chats when AGY agents are $agents', async ({ agents }) => {
  let round = 0
  const masterInputs: string[] = []
  const run: Reasoner['run'] = async (role, input, _schema, _signal, config) => {
    config?.on_progress?.({ kind: 'thinking', text: 'Read public notes for ' + role })
    config?.on_thought_boundary?.()
    if (role === 'orchestrator') masterInputs.push(input)
    const output = role !== 'orchestrator' ? { state: 'completed', reply: '已核验' }
      : { response: ++round === 1 ? { action: 'consult_agents', mode: 'wait', requests: [{ agent_id: 'analyst', question: '请独立检查' }] }
        : { reply: '已经检查', title: '检查结果' } }
    return { output, thread_id: role, turn_id: crypto.randomUUID() }
  }
  vi.spyOn(NativeCli.prototype, 'run').mockImplementation(run)
  vi.spyOn(AgyReasoner.prototype, 'run').mockImplementation(run)
  const host = clusterHost({ run })
  cleanup.push(async () => { await host.orchestrator.closeAndDrain(); host.close() })
  const { settings, requests } = await simulated(host.store)
  settings.saveRuntime('codex_app_server', { expected_version: 0, path: process.execPath, model: 'gemini-test', api_key_env: '' }, identity())
  useAgy(settings, agents)
  const { body } = await host.request('POST', 'conversations', { project_id: 'fixture-project', text: '检查', mode: 'chat' },
    { 'idempotency-key': crypto.randomUUID() })
  const id = body.conversation.id
  const page = () => host.orchestrator.conversations.page(id, owner)
  await vi.waitFor(() => expect(page().messages[0]?.state).toBe('replied'))
  const events = page().tools!.events.filter(event => event.progress?.translation_id)
  const roles = ['orchestrator', 'analyst', 'orchestrator'].filter(id => agents.includes(id))
  expect(events.map(event => event.agent_id)).toEqual(roles)
  const ids = events.map(event => event.progress!.translation_id!).join(',')
  await vi.waitFor(() => expect(Object.values(readTranslations(host.store, owner, ids))).toEqual(roles.map(() => '检查公开摘要。')))
  expect(requests.map(body => body.messages[1]!.content).sort()).toEqual(agents.map(id => 'Read public notes for ' + id).sort())
  expect(masterInputs.join('')).not.toMatch(/检查公开摘要|Read public notes for/)
  expect(JSON.stringify(host.store.memory.entries.list(id))).not.toContain('检查公开摘要')
})

it('translates AGY planning and task discussion in place without delaying the plan or copying the transcript', async () => {
  const host = clusterHost()
  cleanup.push(async () => { await host.orchestrator.closeAndDrain(); host.close() })
  let release!: () => void
  const gate = new Promise<void>(ok => { release = ok })
  const { settings, requests } = await simulated(host.store, async () => { await gate; return '检查公开摘要。' })
  useAgy(settings, ['orchestrator'])
  vi.spyOn(AgyReasoner.prototype, 'run').mockImplementation(async (role, input, _schema, _signal, config) => {
    const discussion = JSON.parse(input).purpose === 'task_message'
    config!.on_progress!({ kind: 'thinking', text: discussion ? 'Review task.' : 'Inspect files password=private-value' })
    config!.on_thought_boundary!()
    config!.on_progress!({ kind: 'progress', text: 'Plain progress.' })
    const output = discussion ? { reply: '已核对', forward: null } : {
      title: '测试计划', steps: [{ id: 'analysis', role: 'analyst', title: '分析数据', acceptance: '核对来源', depends_on: [] }],
    }
    return { output, thread_id: role, turn_id: crypto.randomUUID() }
  })
  try {
    const { body } = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: 'PRIVATE-PLAN', mode: 'plan' },
      { 'idempotency-key': crypto.randomUUID() })
    const id = body.task.id
    await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('awaiting_plan_approval'))
    await host.request('POST', 'task-groups/' + id + '/messages', { text: 'PRIVATE-DISCUSSION' }, { 'idempotency-key': crypto.randomUUID() })
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    const events = host.store.cluster.events.list(0, id, 1000).filter(e => e.type === 'collaboration.progress' && e.data.translation_id)
    expect(events.map(e => e.data.agent_id)).toEqual(['orchestrator', 'orchestrator'])
    expect(events.map(e => e.data.text)).toEqual(['Inspect files password=[REDACTED]', 'Review task.'])
    expect(requests.map(b => b.messages[1]!.content).sort()).toEqual(events.map(e => e.data.text))
    expect(JSON.stringify(requests)).not.toMatch(/PRIVATE-|private-value|Plain progress/)
    const ids = events.map(event => event.data.translation_id).join(',')
    expect(readTranslations(host.store, owner, ids)).toEqual({})
    release()
    await vi.waitFor(() => expect(Object.values(readTranslations(host.store, owner, ids))).toEqual(['检查公开摘要。', '检查公开摘要。']))
    expect(JSON.stringify([host.store.memory.entries.list(id), host.engine.taskGroup(id, owner),
      host.store.cluster.events.list(0, id, 1000)])).not.toContain('检查公开摘要')
  } finally { release() }
})

it('retains the AGY summary link when planning fails before a thought boundary and never retries the task', async () => {
  const host = clusterHost()
  cleanup.push(async () => { await host.orchestrator.closeAndDrain(); host.close() })
  const { settings, requests } = await simulated(host.store)
  useAgy(settings, ['orchestrator'])
  const run = vi.spyOn(AgyReasoner.prototype, 'run').mockImplementation(async (_role, _input, _schema, _signal, config) => {
    config!.on_progress!({ kind: 'thinking', text: 'Check the public notes.' })
    throw new Error('AGY synthetic planning rejection')
  })
  const { body } = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: 'PRIVATE-GOAL', mode: 'plan' },
    { 'idempotency-key': crypto.randomUUID() })
  const id = body.task.id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.planning?.state).toBe('failed'))
  const events = host.store.cluster.events.list(0, id, 1000)
  const summary = events.find(e => e.type === 'collaboration.progress' && e.data.kind === 'thinking')!
  expect(summary.data).toMatchObject({ agent_id: 'orchestrator', text: 'Check the public notes.', translation_id: expect.any(String) })
  expect(events.find(e => e.type === 'planning.failed')!.seq).toBeGreaterThan(summary.seq)
  const link = String(summary.data.translation_id)
  await vi.waitFor(() => expect(readTranslations(host.store, owner, link)[link]).toBe('检查公开摘要。'))
  expect(requests.map(row => row.messages[1]!.content)).toEqual([summary.data.text])
  expect(run).toHaveBeenCalledTimes(1)
  expect(host.store.cluster.groups.get(id)?.planning?.state).toBe('failed')
})
