/** Native continuation payloads, with real SQLite and no model calls. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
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

it.each(['antigravity_cli', 'codex_app_server', 'claude_cli', 'dsh'] as const)('sends only new history and Skill results to a resumed %s turn', async runtime => {
  const h = fixture(), configuration = config(runtime)
  const first = await h.invoke({ history_results: [a], skill_results: [skill], project_probe_results: [probe], planning_web_results: [web] }, configuration)
  expect(h.input()).toEqual({ history_results: [a], skill_results: [skill], project_probe_results: [probe], planning_web_results: [web] })
  const second = await h.invoke({ history_results: [a, b], skill_results: [skill], project_probe_results: [probe], planning_web_results: [web] }, configuration)
  expect(second.thread_id).toBe(first.thread_id)
  expect(h.input()).toEqual({ history_results: [b], skill_results: [], project_probe_results: [], planning_web_results: [] })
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
  expect(h.input()).toEqual(value)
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
