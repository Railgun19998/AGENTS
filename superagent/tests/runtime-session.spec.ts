/** Native continuation payloads, with real SQLite and no model calls. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { appendMemory } from '../src/cluster/memory-store.ts'
import { assertWorkerResumeBinding, persistentReasoner, WorkerResumeBindingError } from '../src/cluster/runtime-session.ts'
import { attachmentReasoner } from '../src/cluster/attachment-context.ts'
import { digest } from '../src/cluster/engine.ts'
import { agentInstructions } from '../src/executor/adapters/agent-instructions.ts'
import { PLANNER_DEFAULT_INSTRUCTIONS } from '../src/cluster/agent-defaults.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import type { Reasoner, LiveTurn, SteeringAck } from '../src/executor/adapters/codex-reasoner.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })
const config = (runtime: ReasoningConfiguration['agent']['runtime'] = 'antigravity_cli'): ReasoningConfiguration => ({
  input_id: 'planning-one', runtime: { version: 0, path: '', model: 'chosen', api_key_env: '' },
  agent: { id: 'master', version: 0, name: 'master', description: '', role: 'orchestrator', runtime, model: 'chosen', enabled: true, agent_md: '', skills: [], prompts: [] },
})
const a = { request: { action: 'search_history', query: 'source' }, result: { text: 'original A '.repeat(300) } }
const b = { request: { action: 'read_history', source_ids: [1] }, result: { text: 'original B, measured=0, untested=null' } }
const skill = { request: { action: 'install_skill' }, result: { version: 1 } }
const probe = { request: { action: 'project_read' }, result: { path: 'README.md', content: 'measured=0, untested=null' } }
const web = { request: { action: 'planning_web_search' }, result: { sources: [{ url: 'https://example.com/doc', title: 'public source' }] } }
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'agents-session-')), path = join(directory, 'state.sqlite')
  const store = new Store(path)
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }), () => store.close())
  const raw = vi.fn<Reasoner['run']>(async (_role, _input, _schema, _signal, configuration, session) => {
    const id = session?.resumed_thread ?? configuration?.text_session?.id ?? crypto.randomUUID()
    session?.event('session.started', { thread_id: id }); configuration?.text_session?.started(id)
    return { thread_id: id, turn_id: crypto.randomUUID(), output: {} }
  })
  const invoke = (value: unknown, configuration = config(), session?: NativeSession, signal = new AbortController().signal) =>
    persistentReasoner(store, 'task:master', { run: raw }).run('orchestrator', JSON.stringify(value), {}, signal, configuration, session)
  const input = () => JSON.parse(raw.mock.calls.at(-1)![1])
  return { store, path, raw, invoke, input }
}
it.each(['codex_app_server', 'antigravity_cli', 'claude_cli', 'dsh'] as const)(
  'refreshes %s chat rules, mode and bound host tools while preserving incremental history for matching calls', async runtime => {
    const h = fixture(), cfg: ReasoningConfiguration = { ...config(runtime), prompt_purpose: 'chat', output_mode: 'text' }
    const session: NativeSession = { directory: tmpdir(), read_only: false, network_access: true, no_subagents: true,
      event() {}, request: async () => ({ decision: 'decline' }) }
    const value = { purpose: 'chat', conversation: [{ role: 'user', text: '0 / null' }], instruction: 'test' }
    let id = (await h.invoke(value, cfg, session)).thread_id
    expect((await h.invoke(value, cfg, session)).thread_id).toBe(id)
    expect(h.input().instruction).toBeUndefined()
    if (runtime === 'codex_app_server') {
      cfg.agent.version++
      cfg.agent.service_tier = 'priority'
      expect((await h.invoke(value, cfg, session)).thread_id).toBe(id)
      expect(h.raw.mock.calls.at(-1)![4]!.agent.service_tier).toBe('priority')
    }
    for (const change of [
      () => { cfg.agent.agent_md = '替换规则' },
      () => { cfg.agent.skills = [{ id: 's', name: 'same', content: '重复原文' }] },
      () => { cfg.agent.prompts = [{ id: 'p', name: 'same', content: '重复原文' }] },
      () => { cfg.output_mode = 'legacy' },
      () => { session.host_tools = { identity: 'progress-v1', definitions: [], async execute() { throw Error('unexpected call') } } },
      () => { session.host_tools = { ...session.host_tools!, identity: 'progress-v2' } },
      () => { session.network_access = false },
    ]) {
      change()
      const next = (await h.invoke(value, cfg, session)).thread_id
      expect(next).not.toBe(id)
      expect(h.input()).toMatchObject(value)
      expect(h.raw.mock.calls.at(-1)![4]!.agent).toEqual(cfg.agent)
      expect((await h.invoke(value, cfg, session)).thread_id).toBe(next)
      expect(h.input().instruction).toBeUndefined()
      id = next
    }
  })

it.each(['meeting', 'chat'] as const)('starts a fresh AGY profile once for legacy %s without losing host history', async purpose => {
  const h = fixture(), cfg = { ...config(), prompt_purpose: purpose }
  const session: NativeSession = { directory: tmpdir(), read_only: purpose === 'meeting', network_access: true,
    no_subagents: true, permission_mode: 'ask', ...(purpose === 'meeting' ? { purpose: 'master_readonly' as const } : {}),
    event() {}, request: async () => ({ decision: 'decline' }) }
  const previous = digest({ role: 'orchestrator', runtime: cfg.agent.runtime, path: '', agent: cfg.agent.id,
    model: 'chosen', directory: session.directory, environment: undefined, read_only: session.read_only, network_access: true,
    no_subagents: true, permission_mode: 'ask', purpose: session.purpose, read_paths: undefined, text: false, worker_authorization: undefined })
  const key = 'cluster-runtime-session:task:master:' + previous
  h.store.set(key, { thread_id: 'old-default', completed: true })
  const value = { purpose, conversation: [{ role: 'user', text: 'retained context' }] }
  const first = await h.invoke(value, cfg, session)
  expect(h.raw.mock.calls[0]![5]?.resumed_thread).toBeUndefined()
  expect(h.input().conversation).toEqual(value.conversation)
  expect(h.store.get(key)).toEqual({ thread_id: 'old-default', completed: true })
  const second = await h.invoke(value, cfg, session)
  expect(h.raw.mock.calls[1]![5]?.resumed_thread).toBe(first.thread_id)
  expect(second.thread_id).toBe(first.thread_id)
  if (purpose === 'meeting') expect(h.input().conversation).toBeUndefined()
  else expect(h.input().conversation).toEqual([])
})

it('resends full history and tool scope on a cold Codex dynamic-tool turn without consuming the old lease', async () => {
  const h = fixture(), cfg: ReasoningConfiguration = { ...config('codex_app_server'), prompt_purpose: 'chat', output_mode: 'text' }
  const session: NativeSession = { directory: tmpdir(), read_only: false, network_access: true, no_subagents: true,
    event() {}, request: async () => ({ decision: 'decline' }),
    host_tools: { identity: 'progress', definitions: [], async execute() { throw Error('unexpected call') } } }
  const input = { purpose: 'chat', instruction: 'scope', conversation: [{ role: 'user', text: '零值' }] }
  const adapter = persistentReasoner(h.store, 'task:master', { run: h.raw,
    capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false, host_tools: true } })
  const run = () => adapter.run('orchestrator', JSON.stringify(input), {}, new AbortController().signal, cfg, session)
  const first = await run(), second = await run()
  expect(second.thread_id).not.toBe(first.thread_id)
  expect(h.raw.mock.calls[1]![5]?.resumed_thread).toBeUndefined()
  expect(h.input()).toMatchObject(input)
})

const source = { id: 'source', name: 'source.txt', kind: 'text' as const, media_type: 'text/plain', bytes: 1,
  sha256: 'source-hash', created_at: '', data: 'eA==', text: 'x' }
const sourceReceipt = { id: source.id, sha256: source.sha256, representation: 'source_text' as const }
it('restores worker context when authorization or static configuration changes and keeps every current scope', async () => {
  const h = fixture(), value = { work_item: { id: 's', acceptance: '0/null' }, worker_authorization: { plan_hash: 'p', grant_id: 'g' },
    approved_scope: { permission_mode: 'ask' }, file_writes: ['one.txt'] }
  await h.invoke(value); await h.invoke(value)
  expect(h.input().work_item).toBeUndefined(); expect(h.input().approved_scope).toEqual(value.approved_scope)
  await h.invoke({ ...value, worker_authorization: { plan_hash: 'p2', grant_id: 'g2' }, file_writes: [] })
  expect(h.input().work_item).toEqual(value.work_item); expect(h.input().file_writes).toEqual([])
  await h.invoke(value, { ...config(), agent: { ...config().agent, version: 2, agent_md: 'new safety rule' } })
  expect(h.input().work_item).toEqual(value.work_item)
  await h.invoke({ ...value, worker_authorization: { ...value.worker_authorization, assignment_id: 'retry-attempt' } })
  expect(h.input().work_item).toEqual(value.work_item)
})
async function guided(h: ReturnType<typeof fixture>, ack: ReturnType<LiveTurn['steer']>, signal = new AbortController().signal) {
  let receipt: Awaited<ReturnType<LiveTurn['steer']>> | undefined
  h.raw.mockImplementationOnce(async (_r, _i, _s, _a, configuration, _n, observe) => {
    const id = configuration?.text_session?.id ?? 'guided-thread'
    configuration!.text_session!.started(id)
    observe?.({ thread_id: id, turn_id: 'guided-turn', steer: () => ack })
    await Promise.resolve()
    return { thread_id: id, turn_id: 'guided-turn', output: {} }
  })
  await persistentReasoner(h.store, 'task:master', { run: h.raw }).run('orchestrator', '{}', {}, signal, config(), undefined,
    turn => { if (turn) void turn.steer('guidance', [source]).then(value => { receipt = value }) })
  return receipt
}
it('consumes immediate attachment receipts across request IDs and resends changed hashes or selections', async () => {
  const h = fixture()
  await guided(h, Promise.resolve({ state: 'delivered', code: 'ok', message: '', delivered_attachments: [sourceReceipt] }))
  const ctx = { turn: 'one', request: 'different', archived: false }
  // Guidance remains on the original logical turn; the next host request is not a new attachment batch.
  await h.invoke({}, { ...config(), attachments: [source] })
  expect(h.raw.mock.calls.at(-1)![4]?.attachments).toEqual([])
  await h.invoke({}, { ...config(), attachments: [{ ...source, sha256: 'changed' }], attachment_context: ctx })
  expect(h.raw.mock.calls.at(-1)![4]?.attachments).toHaveLength(1)
  await h.invoke({}, { ...config(), attachments: [{ ...source, selection: { text_start: 0, text_end: 1 } }], attachment_context: ctx })
  expect(h.raw.mock.calls.at(-1)![4]?.attachments).toHaveLength(1)
})
it('commits late confirmation once without waiting for it and rejects stale generations', async () => {
  const h = fixture()
  let confirm!: (ack: SteeringAck) => void
  const confirmation = new Promise<SteeringAck>(resolve => { confirm = resolve })
  const receipt = await guided(h, Promise.resolve({ state: 'queued', code: 'queued', message: '', confirmation }))
  expect(receipt?.confirmation).toBe(confirmation)
  confirm({ state: 'delivered', code: 'ok', message: '', delivered_attachments: [sourceReceipt, sourceReceipt] })
  await confirmation; await Promise.resolve()
  const key = h.store.keys('cluster-runtime-session:')[0]!
  expect(h.store.get<any>(key).delivered_attachments).toEqual([sourceReceipt])
  let stale!: (ack: SteeringAck) => void
  const late = new Promise<SteeringAck>(resolve => { stale = resolve })
  await guided(h, Promise.resolve({ state: 'queued', code: 'queued', message: '', confirmation: late }))
  await h.invoke({})
  const before = h.store.get(key)
  stale({ state: 'delivered', code: 'ok', message: '', delivered_attachments: [{ ...sourceReceipt, sha256: 'stale' }] })
  await late; await Promise.resolve()
  expect(h.store.get(key)).toEqual(before)
})
it.each(['unknown', 'rejected'] as const)('does not consume %s attachment receipts or confuse text with images', async state => {
  const h = fixture()
  await guided(h, Promise.resolve({ state, code: state, message: '', delivered_attachments: [sourceReceipt] }))
  await h.invoke({}, { ...config(), attachments: [source] })
  expect(h.raw.mock.calls.at(-1)![4]?.attachments).toHaveLength(1)
  await h.invoke({}, { ...config(), attachments: [{ ...source, kind: 'image', media_type: 'image/png' }] })
  expect(h.raw.mock.calls.at(-1)![4]?.attachments).toHaveLength(1)
})
it('does not attribute events lacking explicit invocation provenance to the most recently started thread', async () => {
  const h = fixture(), event = vi.fn(), session: NativeSession = { directory: 'fixture', read_only: true, network_access: false,
    event, request: async () => ({}) }
  h.raw.mockImplementationOnce(async (_r, _i, _s, _a, _c, native) => {
    native!.event('native.tool', { call_id: 'early' }, 'one')
    native!.event('session.started', { thread_id: 'one' })
    native!.event('native.tool', { call_id: 'missing' })
    native!.event('native.tool', { call_id: 'wrong' }, 'two')
    native!.event('native.tool', { call_id: 'actual' }, 'one')
    return { thread_id: 'one', turn_id: 'turn', output: {} }
  })
  await h.invoke({}, config(), session)
  expect(event.mock.calls.filter(call => call[0] === 'native.tool').map(call => call[2])).toEqual(['one', undefined, undefined, 'one'])
})

it('acknowledges the actual snapshot and replays a missed lower seq, including after reopening', async () => {
  const h = fixture()
  const entry = (key: string) => appendMemory(h.store.memory, { task_group_id: 'task', scope: '', key,
    kind: 'planning.project_probe', content: key, at: '', actor: 'host', trust: 'context', source_ids: [] })[0]!
  const missed = entry('missed'), sent = entry('sent')
  const first = await h.invoke({ memory_context: { recent: [sent], summaries: [] } })
  const later = entry('external')
  const reopened = new Store(h.path)
  try {
    await persistentReasoner(reopened, 'task:master', { run: h.raw }).run('orchestrator',
      JSON.stringify({ memory_context: { recent: [missed, sent, later], summaries: [] } }), {}, new AbortController().signal, config())
    expect(h.input().memory_context.recent).toEqual([missed, later])
    expect(h.raw.mock.calls.at(-1)![4]?.text_session?.id).toBe(first.thread_id)
  } finally { reopened.close() }
})

it('keeps a changed representation, new summary and unconfirmed rows on a continued thread', async () => {
  const h = fixture(), raw = { seq: 20, content: 'a' }, summary = { id: 's1', source_ids: [20], items: [] }
  await h.invoke({ memory: { recent: [raw], summaries: [] } })
  await h.invoke({ memory: { recent: [{ ...raw, content: 'b' }], summaries: [summary] } })
  expect(h.input().memory).toMatchObject({ recent: [{ ...raw, content: 'b' }], summaries: [summary] })
  await h.invoke({ memory: { recent: [], summaries: [summary] } })
  expect(h.input().memory.summaries).toEqual([])
})

it('does not upgrade a legacy through_seq to confirmed delivery', async () => {
  const h = fixture(), { thread_id } = await h.invoke({})
  h.store.set(h.store.keys('cluster-runtime-session:')[0]!, { thread_id, through_seq: 900, completed: true })
  const recent = [{ seq: 1, content: 'original' }]
  await h.invoke({ memory: { recent, summaries: [] } })
  expect(h.input().memory.recent).toEqual(recent)
})

it('sends external events recorded during invocation and suppresses only originals owned by its exact native thread', async () => {
  const h = fixture(), runtime = config().agent.runtime
  const add = (kind: string, thread_id: string, source?: 'output' | 'tool' | 'steering') => appendMemory(h.store.memory, {
    task_group_id: 'task', scope: '@master', key: crypto.randomUUID(), kind, content: kind, actor: 'host', trust: 'context', at: '', source_ids: [],
    thread_id, native_history: source ? { runtime, source } : undefined,
  })[0]!
  h.raw.mockImplementationOnce(async (_r, _i, _s, _a, configuration) => {
    configuration!.text_session!.started('one')
    add('discussion.native_tool', 'one', 'tool'); add('conversation.reply', 'one', 'output')
    add('agent.reply', 'one', 'output'); add('conversation.user', 'one', 'steering')
    add('planning.web_search', 'one'); add('planning.project_probe', 'one'); add('skill.result', 'one')
    add('plan', 'one'); add('user.note', ''); add('discussion.native_tool', 'two', 'tool')
    return { thread_id: 'one', turn_id: 'turn', output: {} }
  })
  await h.invoke({ memory: { recent: [] } })
  const recent = h.store.memory.entries.list('task')
  await h.invoke({ memory: { recent } })
  expect(h.input().memory.recent).toEqual(recent.slice(4))
  await h.invoke({ memory: { recent } })
  expect(h.input().memory.recent).toEqual([])
  for (const runtime of ['provider_api', 'local_api'] as const) {
    await h.invoke({ memory: { recent } }, config(runtime))
    expect(h.input().memory.recent).toEqual(recent)
  }
})

it('commits memory fingerprints by representation and keeps receipts unchanged on failure, cancellation and wrong thread', async () => {
  const h = fixture(), packet = (representation: string, version = 1) => ({ memory_context: { recent: [
    { seq: 1, content: 'body-marker', representation, representation_version: version }], summaries: [] } })
  await h.invoke(packet('raw'))
  const key = h.store.keys('cluster-runtime-session:')[0]!, state = () => h.store.get<any>(key)
  for (const representation of ['tool_summary', 'tool_index']) {
    await h.invoke(packet(representation))
    expect(h.input().memory_context.recent).toHaveLength(1)
    expect(state().memory_delivery.entries['1']).toMatchObject({ representation, version: 1 })
    await h.invoke(packet(representation))
    expect(h.input().memory_context.recent).toEqual([])
  }
  const before = state()
  h.raw.mockRejectedValueOnce(new Error('lost'))
  await expect(h.invoke(packet('tool_index', 2))).rejects.toThrow('lost')
  expect(state()).toEqual(before)
  h.raw.mockResolvedValueOnce({ thread_id: 'wrong', turn_id: 'x', output: {} })
  await expect(h.invoke(packet('tool_index', 2))).rejects.toThrow()
  const abort = new AbortController()
  h.raw.mockImplementationOnce(async () => { abort.abort(); return { thread_id: before.thread_id, turn_id: 'x', output: {} } })
  await h.invoke(packet('tool_index', 2), config(), undefined, abort.signal)
  expect(state()).toEqual(before)
  await h.invoke(packet('tool_index', 2))
  expect(h.input().memory_context.recent).toHaveLength(1)
  expect(JSON.stringify(state())).not.toContain('body-marker')
})

it('stores only identity at session start and sends the full snapshot after an interrupted first invocation', async () => {
  const h = fixture(), recent = [{ seq: 23, content: 'original' }]
  h.raw.mockImplementationOnce(async (_r, _i, _s, _a, configuration) => {
    configuration!.text_session!.started('first')
    expect(h.store.get(h.store.keys('cluster-runtime-session:')[0]!)).toEqual({ thread_id: 'first' })
    throw new Error('lost')
  })
  await expect(h.invoke({ memory: { recent } })).rejects.toThrow('lost')
  await h.invoke({ memory: { recent } })
  expect(h.input().memory.recent).toEqual(recent)
})

it('does not replace a newer thread when an earlier invocation finishes late', async () => {
  const h = fixture(), session: NativeSession = { directory: 'fixture', read_only: true, network_access: false,
    event() {}, request: async () => ({}) }
  let release!: () => void
  h.raw.mockImplementationOnce(async (_r, _i, _s, _a, _c, native) => {
    native!.event('session.started', { thread_id: 'earlier' })
    await new Promise<void>(resolve => { release = resolve })
    return { thread_id: 'earlier', turn_id: 'slow', output: {} }
  })
  const earlier = h.invoke({ memory: { recent: [{ seq: 1 }] } }, config(), session)
  const newer = { memory: { recent: [{ seq: 2 }] } }
  await h.invoke(newer, config(), { ...session, resumed_thread: 'newer' })
  release(); await earlier
  await h.invoke(newer, config(), session)
  expect(h.raw.mock.calls.at(-1)![5]?.resumed_thread).toBe('newer')
  expect(h.input().memory.recent).toEqual([])
})

it('records successful path-index, source-text and image delivery separately', async () => {
  const h = fixture(), ctx = { turn: 'one', request: 'one', archived: false }
  const textFile = { id: 'document', sha256: 'h1', text: 'marker', data: '', created_at: '', bytes: 6,
    name: 'document', kind: 'text' as const, media_type: 'text/plain' }
  const image = { ...textFile, id: 'picture', name: 'picture', kind: 'image' as const, media_type: 'image/png', sha256: 'h2', data: 'aW1n' }
  const value = { native_file_context: { files: [{ id: 'original', sha256: 'h3', path: 'fixture-path' }] } }
  await h.invoke(value, { ...config(), attachment_context: ctx, attachments: [textFile, image] })
  const state = h.store.get<any>(h.store.keys('cluster-runtime-session:')[0]!)
  expect(state.delivered_attachments).toEqual([{ id: 'document', sha256: 'h1', representation: 'source_text' },
    { id: 'picture', sha256: 'h2', representation: 'image' }, { id: 'original', sha256: 'h3', representation: 'path_index' }])
  expect(JSON.stringify(state)).not.toContain('fixture-path')
})

it('recognizes verified legacy output after reopening and retains unlinked 16k tool data verbatim', async () => {
  const h = fixture(), { thread_id, turn_id } = await h.invoke({})
  const add = (kind: string, key: string, content: string) => appendMemory(h.store.memory, { task_group_id: 'task', scope: '@master', key, kind,
    actor: kind === 'model.output' ? 'orchestrator' : 'host', thread_id, turn_id, content, at: '', trust: 'context', source_ids: [] })
  add('model.output', 'planning-output:job1', 'original answer')
  add('planning.native_tool', 'planning-native:job1:event', 'x'.repeat(16000))
  const stored = () => h.store.db.prepare('SELECT seq,value FROM cluster_memory_entry ORDER BY seq').all()
  const original = stored()
  h.store.db.prepare('INSERT INTO cluster_plan VALUES (?,?,?)').run('p', 'task', JSON.stringify({ generated_by: { runtime: config().agent.runtime, thread_id, turn_id } }))
  const reopened = new Store(h.path)
  try {
    const recent = reopened.memory.entries.list('task')
    expect(recent[0]).toMatchObject({ native_history: { runtime: config().agent.runtime, source: 'output' } })
    await persistentReasoner(reopened, 'task:master', { run: h.raw }).run('orchestrator', JSON.stringify({ memory: { recent } }), {}, new AbortController().signal, config())
    expect(h.input().memory.recent.map((entry: { content: string }) => entry.content).join('')).toBe('x'.repeat(16000))
    expect(stored()).toEqual(original)
  } finally { reopened.close() }
})

it.each(['antigravity_cli', 'codex_app_server', 'claude_cli', 'dsh'] as const)('sends only new history and Skill results to a resumed %s turn', async runtime => {
  const h = fixture(), configuration = config(runtime)
  const first = await h.invoke({ history_results: [a], skill_results: [skill], project_probe_results: [probe], planning_web_results: [web] }, configuration)
  expect(h.input()).toEqual({ history_results: [a], skill_results: [skill], project_probe_results: [probe], planning_web_results: [web] })
  const second = await h.invoke({ history_results: [a, b], skill_results: [skill], project_probe_results: [probe], planning_web_results: [web] }, configuration)
  expect(second.thread_id).toBe(first.thread_id)
  expect(h.input()).toEqual({ history_results: [b], skill_results: [], project_probe_results: [], planning_web_results: [], native_context_delta: {
    version: 1, results: { '/history_results': { offset: 1, length: 2 }, '/skill_results': { offset: 1, length: 1 },
      '/project_probe_results': { offset: 1, length: 1 }, '/planning_web_results': { offset: 1, length: 1 } } } })
  expect(h.raw.mock.calls.at(-1)![4]?.agent).toEqual(configuration.agent)
  expect(h.raw.mock.calls.at(-1)![1]).not.toContain('original A')
  await h.invoke({ history_results: [a, b, b] }, configuration)
  // A newly appended repeated query still gets its own response.
  expect(h.input().history_results).toEqual([b])
})

it.each(['provider_api', 'local_api'] as const)('preserves complete %s inputs without native session bookkeeping', async runtime => {
  const h = fixture(), configuration = config(runtime), value = { history_results: [a, b], skill_results: [skill], project_probe_results: [probe], planning_web_results: [web] }
  await h.invoke({ history_results: [a] }, configuration)
  await h.invoke(value, configuration)
  expect(h.input()).toEqual(value)
  expect(h.raw.mock.calls.at(-1)![4]?.text_session).toBeUndefined()
  expect(h.store.keys('cluster-runtime-session:')).toEqual([])
})

it('resends complete results for a new logical input or a changed model', async () => {
  const h = fixture(), value = { history_results: [a, b] }
  await h.invoke(value)
  await h.invoke(value, { ...config(), input_id: 'planning-two' })
  expect(h.input()).toEqual({ ...value, native_context_delta: { version: 1, input_id: 'planning-two', reset_results: true } })
  await h.invoke(value, { ...config(), agent: { ...config().agent, model: 'different' } })
  expect(h.input()).toEqual(value)
  expect(h.raw.mock.calls.at(-1)![4]?.text_session?.id).toBeUndefined()
})

it('resends a changed result and its following results rather than trusting an old array offset', async () => {
  const h = fixture(), changed = { ...a, result: { text: 'corrected source A' } }
  await h.invoke({ history_results: [a, b] })
  await h.invoke({ history_results: [changed, b] })
  expect(h.input().history_results).toEqual([changed, b])
})

it('does not mark results delivered when a continuation fails or is cancelled', async () => {
  const h = fixture()
  await h.invoke({ history_results: [a] })
  h.raw.mockRejectedValueOnce(new Error('connection lost'))
  await expect(h.invoke({ history_results: [a, b] })).rejects.toThrow('connection lost')
  const abort = new AbortController()
  h.raw.mockImplementationOnce(async () => { abort.abort(); return { thread_id: 'unknown', turn_id: 'cancelled', output: {} } })
  await h.invoke({ history_results: [a, b] }, config(), undefined, abort.signal)
  await h.invoke({ history_results: [a, b] })
  expect(h.input().history_results).toEqual([b])
})

it('does not trim results when an explicit native thread differs from the saved thread', async () => {
  const h = fixture(), value = { history_results: [a] }
  await h.invoke(value)
  const session: NativeSession = { directory: 'C:\\fixture', read_only: true, network_access: false, event() {}, request: async () => ({}), resumed_thread: 'explicit' }
  await h.invoke(value, config(), session)
  expect(h.input()).toEqual(value)
  await h.invoke({ history_results: [a, b] }, config(), session)
  expect(h.input().history_results).toEqual([b])
  await h.invoke(value, config(), { ...session, resumed_thread: 'other' })
  expect(h.input()).toEqual(value)
})

it('provides full results again after an attachment batch rotates the native session', async () => {
  const h = fixture(), value = { history_results: [a, b] }
  const configuration = { ...config(), attachment_context: { turn: 'planning-one', request: 'batch-one', batch: 'batch-one', archived: true },
    attachments: [{ id: 'source', name: 'source.txt', kind: 'text' as const, media_type: 'text/plain', bytes: 1, sha256: 'hash', created_at: '', data: 'eA==', text: 'x' }] }
  await h.invoke(value, configuration)
  await h.invoke(value, { ...configuration, attachments: [], attachment_context: { ...configuration.attachment_context, request: 'batch-two', batch: 'batch-two' } })
  expect(h.input()).toEqual(value)
  expect(h.raw.mock.calls.at(-1)![4]?.text_session?.id).toBeUndefined()
})

it('persists only result fingerprints and restores delivery progress after reopening SQLite', async () => {
  const h = fixture(), value = { history_results: [a] }
  await h.invoke(value)
  const state = JSON.stringify(h.store.keys('cluster-runtime-session:').map(key => h.store.get(key)))
  expect(state).not.toContain('original A')
  const reopened = new Store(h.path)
  try {
    await persistentReasoner(reopened, 'task:master', { run: h.raw }).run('orchestrator', JSON.stringify({ history_results: [a, b] }), {}, new AbortController().signal, config())
    expect(h.input().history_results).toEqual([b])
  } finally { reopened.close() }
})

it('deltas independent large fields and explicitly clears deleted, empty and revoked context after successful delivery only', async () => {
  const h = fixture(), value = { purpose: 'task_message', goal: 'original task', message: 'current request', input_id: 'one',
    instruction: 'fixed one', reporting_instruction: 'fixed two', work_items: [{ id: 'work', result: 'large'.repeat(1000) }],
    execution_scope: { tools: ['read'] }, current_plan: { steps: [1] }, project_memory: { content: 'project'.repeat(1000) },
    planning_web_capability: { enabled: true }, available_controls: ['pause'], stage: 'running' }
  await h.invoke(value)
  await h.invoke({ ...value, message: 'next request', input_id: 'two', instruction: 'changed one' })
  const input = h.input()
  expect(input).toMatchObject({ message: 'next request', input_id: 'two', instruction: 'changed one', available_controls: ['pause'], stage: 'running' })
  for (const name of ['goal', 'reporting_instruction', 'work_items', 'execution_scope', 'current_plan', 'project_memory', 'planning_web_capability']) expect(input).not.toHaveProperty(name)
  const next = { message: 'revoked', work_items: [], execution_scope: null, project_memory: '' }
  h.raw.mockRejectedValueOnce(new Error('retry'))
  await expect(h.invoke(next)).rejects.toThrow('retry')
  await h.invoke(next)
  expect(h.input().native_context_delta.cleared_fields).toEqual(expect.arrayContaining(['/current_plan', '/planning_web_capability', '/execution_scope', '/project_memory', '/work_items']))
  expect(h.input()).toMatchObject(next)
})
it('deltas inspection and per-file results with explicit replacement offsets, shortening and removal', async () => {
  const h = fixture(), original = { inspection_results: [a, b], native_file_context: { instruction: 'file rules',
    files: [{ id: 'one', sha256: 'h1' }, { id: 'two', sha256: 'h2' }], results: [a, b], failures: [] } }
  await h.invoke(original)
  await h.invoke({ ...original, inspection_results: [a, b, b], native_file_context: { ...original.native_file_context,
    files: [{ id: 'one', sha256: 'changed' }], results: [a] } })
  expect(h.input().inspection_results).toEqual([b])
  expect(h.input().native_file_context.results).toEqual([])
  expect(h.input().native_file_context.files).toEqual([{ id: 'one', sha256: 'changed' }])
  expect(h.input().native_context_delta).toMatchObject({ removed_file_ids: ['two'], results: {
    '/inspection_results': { offset: 2, length: 3 }, '/native_file_context/results': { offset: 1, length: 1, truncate_to: 1 } } })
  await h.invoke({})
  expect(h.input().native_context_delta.cleared_fields).toEqual(expect.arrayContaining(['/inspection_results', '/native_file_context/results']))
  await h.invoke(original, { ...config(), input_id: 'new-input' })
  expect(h.input().inspection_results).toEqual([a, b])
  expect(h.input().native_file_context.results).toEqual([a, b])
})

it('rotates the master thread when a returned conclusion changes and reuses it otherwise', async () => {
  const h = fixture()
  const chat = (version: number) => ({ purpose: 'chat', conversation: [
    { role: 'assistant', meeting_id: 'room', conclusion_version: version, text: 'note-' + version },
  ] })
  const first = await h.invoke(chat(1))
  expect((await h.invoke(chat(1))).thread_id).toBe(first.thread_id)
  expect((await h.invoke(chat(2))).thread_id).not.toBe(first.thread_id)
  expect(h.input().conversation).toEqual(chat(2).conversation)
})

it.each(['codex_app_server', 'antigravity_cli', 'claude_cli', 'dsh'] as const)('keeps %s evidence receipts per speaker, restores failed sends and invalidates changed profiles', async runtime => {
  const h = fixture(), cfg = { ...config(runtime), prompt_purpose: 'meeting' as const }
  const one = { id: 'one', path: 'src/export.ts', status: 'read' }
  const two = { id: 'two', status: 'running', exit_code: null }
  const current = { purpose: 'meeting', phase: 'discussion', shared_evidence: [one, two],
    current_draft_version: 1, current_draft: 'same text', draft_review: { decision: 'unresolved' },
    available_agents: [{ id: 'executor', model: 'first' }], network_access: false }
  const first = await h.invoke(current, cfg)
  expect(h.input()).toEqual(current)
  expect(h.raw.mock.calls.at(-1)![4]?.context_protocol).not.toContain('worker_bodies')
  const next = { ...current, phase: 'review', shared_evidence: [{ ...two, status: 'passed', exit_code: 0 }] }
  h.raw.mockRejectedValueOnce(new Error('not delivered'))
  await expect(h.invoke(next, cfg)).rejects.toThrow('not delivered')
  expect((await h.invoke(next, cfg)).thread_id).toBe(first.thread_id)
  expect(h.input()).toEqual({ purpose: 'meeting', phase: 'review', shared_evidence: next.shared_evidence, current_draft_version: 1,
    network_access: false, native_context_delta: { version: 1, removed_evidence_ids: ['one'] } })
  const updated = { ...next, current_draft_version: 2, available_agents: [{ id: 'executor', model: 'changed' }] }
  await h.invoke(updated, cfg)
  expect(h.input()).toMatchObject({ shared_evidence: [], current_draft: current.current_draft, draft_review: current.draft_review,
    available_agents: updated.available_agents })
  expect((await h.invoke(updated, { ...cfg, agent: { ...cfg.agent, agent_md: 'new instructions' } })).thread_id).not.toBe(first.thread_id)
  expect(h.input()).toEqual(updated)
  const planner = { ...cfg, agent: { ...cfg.agent, id: 'planner', role: 'planner' } }
  await persistentReasoner(h.store, 'task:planner', { run: h.raw }).run('planner', JSON.stringify(current), {}, new AbortController().signal, planner)
  expect(h.input()).toEqual(current)
  const saved = h.store.keys('cluster-runtime-session:').map(key => h.store.get(key))
  expect(JSON.stringify(saved)).not.toContain(one.path)
})

it.each(['codex_app_server', 'antigravity_cli', 'claude_cli', 'dsh'] as const)(
  'preserves a %s worker start across timeout but never falls back on a stale resume request', async runtime => {
    const h = fixture(), cfg = config(runtime)
    const native: NativeSession = { directory: tmpdir(), read_only: true, network_access: false, event() {}, request: async () => ({}) }
    const first = { work_item: { id: 'A' }, worker_authorization: { valid: true, task_id: 'task', ticket_id: 'A',
      assignment_id: 'first', grant_id: 'grant', plan_hash: 'plan', envelope_hash: 'scope' } }
    h.raw.mockImplementationOnce(async (_r, _i, _s, _a, _config, session) => {
      session!.event('session.started', { thread_id: 'saved' })
      throw new Error('stream timeout')
    })
    await expect(h.invoke(first, cfg, native)).rejects.toThrow('stream timeout')
    const next = { ...first, worker_authorization: { ...first.worker_authorization, assignment_id: 'second' } }
    const resume = { ...native, resumed_thread: 'saved' }
    await expect(h.invoke(next, cfg, { ...resume, resumed_thread: 'other' })).rejects.toThrow('原生会话绑定')
    await expect(h.invoke(next, cfg, { ...resume, network_access: true })).rejects.toThrow('原生会话绑定')
    await expect(h.invoke({ ...next, worker_authorization: { ...next.worker_authorization, grant_id: 'other' } }, cfg, resume)).rejects.toThrow('原生会话绑定')
    expect(h.raw).toHaveBeenCalledTimes(1)
    expect((await h.invoke(next, cfg, resume)).thread_id).toBe('saved')
    expect(h.input()).toMatchObject(next)
    expect(h.input().memory?.continued_session).toBeUndefined()
  })

const workerGrant = { valid: true, task_id: 'task', ticket_id: 'A', grant_id: 'grant', plan_hash: 'plan', envelope_hash: 'scope' }
function workerInput(assignment_id: string) {
  return { worker_authorization: { ...workerGrant, assignment_id }, memory: { effective_plan: 'plan' }, require_resume: assignment_id !== 'first' }
}
const workerSession: NativeSession = { directory: tmpdir(), read_only: false, network_access: true, event() {}, request: async () => ({}) }

it('remembers direct worker tool registration across interruption but never stores an executor or extends the grant', async () => {
  const h = fixture(), cfg = { ...config('codex_app_server'), ticket_id: 'A' }
  const session = { ...workerSession, formal_worker: true as const, direct_workspace: true as const }
  h.raw.mockImplementationOnce(async (_role, _input, _schema, _signal, _config, native) => {
    native!.event('session.started', { thread_id: 'original', codex_direct_files: true })
    throw new Error('interrupted')
  })
  await expect(h.invoke(workerInput('first'), cfg, session)).rejects.toThrow('interrupted')
  expect(workerState(h)).toMatchObject({ thread_id: 'original', completed: false, codex_direct_files: true })
  await h.invoke(workerInput('retry'), cfg, { ...session, resumed_thread: 'original', resourcePaths: ['current'] })
  const current = h.raw.mock.calls.at(-1)![5]!
  expect(current.continue_direct_files).toBe(true)
  expect(current.resourcePaths).toEqual(['current'])
  expect(current.host_tools).toBeUndefined()
  expect(workerState(h)).toMatchObject({ completed: true, codex_direct_files: true })
})

it('does not confirm continuation on a conflicting native turn receipt even when the thread matches', async () => {
  const h = fixture(), cfg = { ...config('codex_app_server'), ticket_id: 'A' }
  const first = await h.invoke(workerInput('first'), cfg, workerSession)
  h.raw.mockImplementationOnce(async (_role, _text, _schema, _signal, _config, session) => {
    session!.event('session.started', { thread_id: first.thread_id })
    session!.event('session.turn', { thread_id: first.thread_id, turn_id: 'new-turn' })
    return { thread_id: first.thread_id, turn_id: 'old-turn', output: {} }
  })
  await expect(h.invoke(workerInput('retry'), cfg, { ...workerSession, resumed_thread: first.thread_id }))
    .rejects.toThrow('原生会话编号不匹配')
  expect(workerState(h).completed).toBe(false)
})

it('resumes a worker when a screenshot sent to the master switches the attachment wrapper but grants no paths', async () => {
  const h = fixture(), cfg = { ...config(), ticket_id: 'A', attachments: [] }
  const scope = 'task:worker:master:verify'
  const archive = vi.spyOn(h.store.cluster.attachments, 'list').mockReturnValue([source])
  const dispatch = (attempt: string, resumed_thread?: string) =>
    attachmentReasoner(h.store, 'task', 'owner', attempt, persistentReasoner(h.store, scope, { run: h.raw }))
      .run('verifier', JSON.stringify(workerInput(attempt)), {}, new AbortController().signal, cfg, { ...workerSession, resumed_thread })
  const first = await dispatch('first')
  expect(h.raw.mock.calls[0]![5]?.read_paths).toBeUndefined()
  archive.mockReturnValue([source, { ...source, id: 'screenshot', kind: 'image', name: 'master.png',
    file: { root_id: 'input', relative_path: 'master.png', state: 'ready' } }])
  const generation = h.store.get('cluster-runtime-generation:' + scope)
  assertWorkerResumeBinding(h.store, scope, 'verifier', { ...cfg, attachment_context: { turn: 'retry', request: 'retry', archived: true } },
    { ...workerSession, resumed_thread: first.thread_id }, workerGrant, 'plan')
  expect(h.store.get('cluster-runtime-generation:' + scope)).toBe(generation)
  expect((await dispatch('retry', first.thread_id)).thread_id).toBe(first.thread_id)
  expect(h.raw.mock.calls[1]![5]).toMatchObject({ read_paths: [], resumed_thread: first.thread_id })
  expect(h.input().native_file_context.files).toEqual([])
  expect(h.input().worker_authorization.assignment_id).toBe('retry')
  expect(h.store.keys('cluster-runtime-session:' + scope)).toHaveLength(1)
})

it('honors a legacy empty-path key in place and fails closed on conflicting or changed worker bindings', async () => {
  const h = fixture(), cfg = { ...config(), ticket_id: 'A', attachment_context: { turn: 'retry', request: 'retry', archived: true } }
  const prefix = 'cluster-runtime-session:task:master:'
  const fields = { role: 'orchestrator', runtime: cfg.agent.runtime, path: '', agent: cfg.agent.id, model: 'chosen',
    directory: workerSession.directory, read_only: false, network_access: true, text: false, worker_authorization: workerGrant, effectivePlan: 'plan' }
  const legacy = prefix + digest({ ...fields, read_paths: [] }), canonical = prefix + digest(fields)
  const original = { thread_id: 'saved', assignment_id: 'first', attachment_policy: 1, input_turn: 'first' }
  const resume = { ...workerSession, formal_worker: true as const, resumed_thread: 'saved' }
  const preflight = (native = resume) => assertWorkerResumeBinding(h.store, 'task:master', 'orchestrator', cfg, native, workerGrant, 'plan')
  const next = workerInput('retry')
  h.store.set(legacy, original)
  preflight()
  expect((await h.invoke(next, cfg, resume)).thread_id).toBe('saved')
  expect(h.store.keys(prefix)).toEqual([legacy])
  expect(h.store.get(legacy)).toMatchObject({ thread_id: 'saved', assignment_id: 'retry' })
  const generation = h.store.get('cluster-runtime-generation:task:master')
  const changed = { ...resume, read_paths: ['new-input'] }
  expect(() => preflight(changed)).toThrow(WorkerResumeBindingError)
  await expect(h.invoke(next, cfg, changed)).rejects.toMatchObject({ reason: 'missing' })
  h.store.set(canonical, { ...original, thread_id: 'different' })
  expect(() => preflight()).toThrow(WorkerResumeBindingError)
  await expect(h.invoke(next, cfg, resume)).rejects.toMatchObject({ reason: 'conflict' })
  await expect(h.invoke(next, cfg, { ...resume, read_paths: [], resumed_thread: 'different' })).rejects.toMatchObject({ reason: 'conflict' })
  expect(h.raw).toHaveBeenCalledTimes(1)
  expect(h.store.get('cluster-runtime-generation:task:master')).toBe(generation)
})

it.each([['codex_app_server', 'auto', false], ['dsh', 'full', true], ['dsh', 'ask', false]] as const)(
  'resumes a pre-split %s worker with %s in place and detects duplicate receipts', async (runtime, mode, read_only) => {
    const h = fixture(), cfg = { ...config(runtime), ticket_id: 'A' }
    const permission_mode = read_only ? 'ask' : mode
    const before = { ...workerSession, formal_worker: true as const, permission_mode, read_only }
    const first = await h.invoke(workerInput('first'), cfg, before)
    const resume = { ...before, file_permission_mode: mode, resumed_thread: first.thread_id }
    const prefix = 'cluster-runtime-session:task:master:'
    const [key] = h.store.keys(prefix)
    assertWorkerResumeBinding(h.store, 'task:master', 'orchestrator', cfg, resume, workerGrant, 'plan')
    expect((await h.invoke(workerInput('retry'), cfg, resume)).thread_id).toBe(first.thread_id)
    expect(h.store.keys(prefix)).toEqual([key])
    expect(h.store.get(key!)).toMatchObject({ assignment_id: 'retry', completed: true })
    expect(() => assertWorkerResumeBinding(h.store, 'task:master', 'orchestrator', cfg, resume,
      { ...workerGrant, envelope_hash: 'different' }, 'plan')).toThrow(WorkerResumeBindingError)
    const current = prefix + digest({ role: 'orchestrator', runtime, path: '', agent: cfg.agent.id, model: 'chosen',
      directory: before.directory, read_only, network_access: true, permission_mode, file_permission_mode: mode,
      text: false, worker_authorization: workerGrant, effectivePlan: 'plan' })
    h.store.set(current, { thread_id: 'another', assignment_id: 'retry' })
    await expect(h.invoke(workerInput('again'), cfg, resume)).rejects.toMatchObject({ reason: 'conflict' })
    expect(h.raw).toHaveBeenCalledTimes(2)
  })

const workerConfig = (turn: string) => ({ ...config(), ticket_id: 'A', attachment_context: { turn, request: turn, archived: true } })
function workerState(h: ReturnType<typeof fixture>) {
  return h.store.get<any>(h.store.keys('cluster-runtime-session:task:master:')[0]!)
}

it.each(['current', 'legacy'] as const)('resumes a %s worker interrupted with archived files but no attachment delivery', async format => {
  const h = fixture(), cfg = workerConfig('retry'), resume = { ...workerSession, resumed_thread: 'original' }
  h.raw.mockImplementationOnce(async (_r, _i, _s, _a, _config, session) => {
    session!.event('session.started', { thread_id: 'original' })
    expect(workerState(h)).toMatchObject({ thread_id: 'original', assignment_id: 'first', completed: false,
      attachment_policy: 1, attachment_history: false, input_turn: 'first', delivered_attachments: [] })
    throw new Error('empty response')
  })
  await expect(h.invoke(workerInput('first'), workerConfig('first'), workerSession)).rejects.toThrow('empty response')
  const key = h.store.keys('cluster-runtime-session:')[0]!
  if (format === 'legacy') h.store.set(key, { thread_id: 'original', assignment_id: 'first' })
  const before = workerState(h)
  assertWorkerResumeBinding(h.store, 'task:master', 'orchestrator', cfg, resume, workerGrant, 'plan')
  expect(workerState(h)).toEqual(before)
  await expect(h.invoke(workerInput('retry'), cfg, { ...resume, resumed_thread: 'other' })).rejects.toThrow(WorkerResumeBindingError)
  const next = { ...workerInput('retry'), work_item: { id: 'A', acceptance: 'full context' } }
  expect((await h.invoke(next, cfg, resume)).thread_id).toBe('original')
  expect(h.input()).toMatchObject(next)
  expect(h.raw.mock.calls[1]![4]?.attachments).toEqual([])
  expect(workerState(h)).toMatchObject({ thread_id: 'original', assignment_id: 'retry', completed: true, delivered_attachments: [] })
})

it('refreshes worker context without replaying delivered or uncertain originals or claiming a failed delivery', async () => {
  const h = fixture(), first = { ...workerInput('first'), work_item: { id: 'A', acceptance: 'verify' } }
  const initial = await h.invoke(first, { ...workerConfig('first'), attachments: [source] }, workerSession)
  const resume = { ...workerSession, resumed_thread: initial.thread_id }, second = { ...source, id: 'next', sha256: 'second' }
  const cfg = { ...workerConfig('retry'), attachments: [source, second] }
  const next = { ...workerInput('retry'), work_item: first.work_item }
  assertWorkerResumeBinding(h.store, 'task:master', 'orchestrator', cfg, resume, workerGrant, 'plan')
  h.raw.mockImplementationOnce(async (_r, _i, _s, _a, config, session) => {
    expect(config?.attachments).toEqual([second])
    expect(workerState(h)).toMatchObject({ completed: false, delivered_attachments: [sourceReceipt],
      unconfirmed_attachments: [{ id: 'next', representation: 'source_text' }] })
    session!.event('session.started', { thread_id: initial.thread_id })
    throw new Error('lost')
  })
  await expect(h.invoke(next, cfg, resume)).rejects.toThrow('lost')
  expect(h.input().work_item).toEqual(first.work_item)
  expect((await h.invoke(workerInput('third'), { ...workerConfig('third'), attachments: [source, second] }, resume)).thread_id).toBe(initial.thread_id)
  expect(h.raw.mock.calls[2]![4]?.attachments).toEqual([])
  expect(workerState(h)).toMatchObject({ completed: true, delivered_attachments: [sourceReceipt],
    unconfirmed_attachments: [{ id: 'next', sha256: 'second', representation: 'source_text' }] })
  expect(JSON.stringify(workerState(h))).not.toContain(source.data)
  const changed = { ...second, sha256: 'new-content' }
  await h.invoke(workerInput('fourth'), { ...workerConfig('fourth'), attachments: [changed] }, resume)
  expect(h.raw.mock.calls[3]![4]?.attachments).toEqual([changed])
})

it.each(['confirmed', 'lost', 'rejected', 'stale'] as const)('keeps %s worker steering receipts separate from an interrupted primary response', async mode => {
  const h = fixture()
  let acknowledge!: (ack: SteeringAck) => void, steering!: Promise<unknown>
  const confirmation = new Promise<SteeringAck>(resolve => { acknowledge = resolve })
  h.raw.mockImplementationOnce(async (_r, _i, _s, _a, _c, native, observe) => {
    native!.event('session.started', { thread_id: 'worker' })
    observe?.({ thread_id: 'worker', turn_id: 'turn', steer: async () => {
      expect(workerState(h)).toMatchObject({ unconfirmed_attachments: [sourceReceipt], delivered_attachments: [], completed: false })
      return { state: 'queued', code: 'queued', message: '', confirmation }
    } })
    await steering
    throw new Error('interrupted')
  })
  await expect(persistentReasoner(h.store, 'task:master', { run: h.raw })
    .run('orchestrator', JSON.stringify(workerInput('first')), {}, new AbortController().signal, workerConfig('first'), workerSession,
      live => { if (live) steering = live.steer('guidance', [source]) })).rejects.toThrow('interrupted')
  expect(workerState(h)).toMatchObject({ unconfirmed_attachments: [sourceReceipt], delivered_attachments: [], completed: false })
  if (mode === 'stale') await h.invoke(workerInput('retry'), workerConfig('retry'), { ...workerSession, resumed_thread: 'worker' })
  acknowledge({ state: mode === 'lost' ? 'unknown' : mode === 'rejected' ? 'rejected' : 'delivered', code: 'done', message: '',
    delivered_attachments: [sourceReceipt, { ...sourceReceipt, id: 'unoffered' }] })
  await confirmation; await Promise.resolve()
  expect(workerState(h).delivered_attachments).toEqual(mode === 'confirmed' ? [sourceReceipt] : [])
  expect(workerState(h).unconfirmed_attachments).toEqual(mode === 'confirmed' || mode === 'rejected' ? undefined : [sourceReceipt])
  expect(workerState(h).completed).toBe(mode === 'stale')
})

it('keeps a worker path index scoped to the same read grant and never persists the original path in receipts', async () => {
  const h = fixture(), path = join(tmpdir(), 'private-original.txt')
  const value = { ...workerInput('first'), native_file_context: { files: [{ id: 'document', sha256: 'hash', path }] } }
  const first = await h.invoke(value, workerConfig('first'), { ...workerSession, read_paths: [path] })
  const resume = { ...workerSession, resumed_thread: first.thread_id }
  expect(workerState(h).delivered_attachments).toEqual([{ id: 'document', sha256: 'hash', representation: 'path_index' }])
  expect(JSON.stringify(workerState(h))).not.toContain('private-original')
  await expect(h.invoke(workerInput('retry'), workerConfig('retry'), resume)).rejects.toThrow(WorkerResumeBindingError)
  await expect(h.invoke(workerInput('retry'), workerConfig('retry'), { ...resume, read_paths: [path + '.changed'] })).rejects.toThrow(WorkerResumeBindingError)
  const next = await h.invoke(workerInput('retry'), workerConfig('retry'), { ...resume, read_paths: [path] })
  expect(next.thread_id).toBe(first.thread_id)
  expect(h.raw).toHaveBeenCalledTimes(2)
})

it.each(['start', 'event', 'result'] as const)('rejects an old worker ID at %s when a fresh session was requested', async stage => {
  const h = fixture(), first = await h.invoke(workerInput('first'), { ...workerConfig('first'), attachments: [source] }, workerSession)
  const saved = workerState(h)
  const fresh = { ...workerSession, fresh_from_thread: first.thread_id }
  const next = { ...workerInput('fresh'), require_resume: false }
  h.raw.mockImplementationOnce(async (_r, _i, _s, _a, cfg, session) => {
    expect(session!.resumed_thread).toBeUndefined()
    expect(cfg?.attachments).toEqual([])
    if (stage !== 'result') session!.event(stage === 'start' ? 'session.started' : 'native.result', { thread_id: first.thread_id })
    return { thread_id: stage === 'result' ? first.thread_id : 'new', turn_id: 'turn', output: {} }
  })
  await expect(h.invoke(next, workerConfig('fresh'), fresh)).rejects.toThrow('原生会话编号不匹配')
  expect(workerState(h)).toEqual(saved)
  const replacement = await h.invoke(next, workerConfig('fresh'), fresh)
  expect(replacement.thread_id).not.toBe(first.thread_id)
  expect(workerState(h).delivered_attachments).toEqual([])
  expect((await h.invoke(next, workerConfig('fresh'), fresh)).thread_id).toBe(replacement.thread_id)
})

it('rotates a contaminated native task thread for a new effective plan and refuses an explicit stale thread', async () => {
  const h = fixture(), native: NativeSession = { directory: tmpdir(), read_only: true, network_access: false, event() {}, request: async () => ({}) }
  const value = { purpose: 'task_message', goal: 'implement export', memory_context: { recent: [] } }
  const prior = await h.invoke(value, config(), native)
  const approved = { ...value, memory_context: { recent: [], effective_plan: 'new-plan' } }
  const first = await h.invoke(approved, config(), { ...native, resumed_thread: prior.thread_id })
  expect(first.thread_id).not.toBe(prior.thread_id)
  expect(h.input().goal).toEqual(approved.goal)
  expect((await h.invoke(approved, config(), native)).thread_id).toBe(first.thread_id)
  const changed = await h.invoke({ ...approved, memory_context: { recent: [], effective_plan: 'different' } }, config(), native)
  expect(changed.thread_id).not.toBe(first.thread_id)
  expect(h.raw.mock.calls.at(-1)![4]?.context_protocol).not.toContain('transcript')
})

it('keeps meeting finalization separate from discussion and preserves custom author rules', () => {
  for (const role of ['planner', 'orchestrator']) {
    const cfg = { ...config(), prompt_purpose: 'meeting_plan' as const, agent: { ...config().agent, role,
      agent_md: role === 'planner' ? PLANNER_DEFAULT_INSTRUCTIONS : 'custom rules' } }
    const rules = agentInstructions(role, cfg)
    expect(rules).toContain('正式计划')
    expect(rules).not.toMatch(/meeting_test|peer|done|ready|request_team/)
    const custom = agentInstructions(role, { ...cfg, agent: { ...cfg.agent, agent_md: 'custom agent text' } })
    expect(custom).toContain('custom agent text')
  }
})
