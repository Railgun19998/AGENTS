/** Saved tool originals remain immutable while native payloads have a separately bounded audit area. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { appendMemory } from '../src/cluster/memory-store.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import { ProjectHistory } from '../src/cluster/history.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).reverse().forEach(fn => fn()))
const config: ReasoningConfiguration = { input_id: 'input', runtime: { version: 0, path: '', model: '', api_key_env: '' },
  agent: { id: 'orchestrator', role: 'orchestrator', name: '', description: '', version: 0, runtime: 'codex_app_server', model: '', enabled: true, agent_md: '', skills: [], prompts: [] } }
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'audit-projection-')), store = new Store(join(directory, 'state.sqlite'))
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }), () => store.close())
  store.cluster.groups.save({ id: 'task', owner: 'owner', title: 'task', goal: 'task', version: 1, stage: 'planning', trigger_id: 'trigger',
    ticket_ids: [], created_at: '', updated_at: '' })
  const run = vi.fn<Reasoner['run']>(async (_r, _i, _s, _a, conf) => {
    conf?.text_session?.started('thread'); return { thread_id: 'thread', turn_id: 'turn', output: {} }
  })
  const add = (kind: string, content: string) => appendMemory(store.memory, { task_group_id: 'task', scope: '@master', key: crypto.randomUUID(),
    kind, actor: 'host', trust: 'context', content, at: '', source_ids: [] })
  return { store, run, add, invoke: (input: unknown, conf = config) => persistentReasoner(store, 'task:master', { run }).run('orchestrator', JSON.stringify(input), {}, new AbortController().signal, conf) }
}
it('bounds summaries plus indexes, keeps lexical numbers/errors and reads exact saved fragments', async () => {
  const h = fixture(), content = JSON.stringify({ type: 'native.tool', data: { call_id: 'call', name: 'read', status: 'failed', exit_code: 0,
    value: null, result: '1.2300 MPa; measured=0; untested=null; ERROR: fixture-only\n' + 'large-output '.repeat(3000) } })
  for (let i = 0; i < 80; i++) h.add('discussion.native_tool', content)
  const user = h.add('user.note', 'user requirement '.repeat(2000))
  const recent = h.store.memory.entries.list('task', undefined, 0, 1000), raw = h.store.db.prepare('SELECT value FROM cluster_memory_entry ORDER BY seq').all()
  await h.invoke({ memory_context: { recent, summaries: [] } })
  const memory = JSON.parse(h.run.mock.calls.at(-1)![1]).memory_context
  const tools = memory.recent.filter((entry: any) => entry.kind === 'discussion.native_tool')
  expect(JSON.stringify({ entries: tools, audit: memory.tool_audit }).length).toBeLessThanOrEqual(18000)
  expect(tools.every((entry: any) => JSON.stringify(entry).length <= 3200)).toBe(true)
  expect(memory.tool_audit.omitted_records).toBeGreaterThan(0)
  expect(JSON.stringify(tools)).toContain('1.2300 MPa')
  expect(JSON.stringify(tools)).toContain('ERROR: fixture-only')
  expect(JSON.stringify(tools)).toContain('null')
  const projected = tools[0], summary = JSON.parse(projected.content)
  expect(summary).toMatchObject({ saved_length: recent[0]!.content.length, original_total_length: null })
  expect(summary.omitted_length).toBe(summary.saved_length - summary.fragments.reduce((n: number, part: any) => n + part.text.length, 0))
  expect(projected.representation).toBe('tool_summary')
  const read: any = new ProjectHistory(h.store).query('task', 'owner', summary.original_read)
  expect(read.entries[0].content).toBe(recent[0]!.content.slice(0, 6000))
  expect(memory.recent.filter((entry: any) => entry.kind === 'user.note')).toEqual(user)
  expect(h.store.db.prepare('SELECT value FROM cluster_memory_entry ORDER BY seq').all()).toEqual(raw)
  const index: any = new ProjectHistory(h.store).query('task', 'owner', memory.tool_audit.next_page)
  expect(index.records.length).toBeLessThanOrEqual(10)
  expect(index.records.length).toBeGreaterThan(0)
})
it.each(['provider_api', 'local_api'] as const)('keeps the complete %s tool audit and context unchanged', async runtime => {
  const h = fixture(), recent = h.add('planning.native_tool', 'measured=0;null;'.repeat(2000)), input = { memory_context: { recent } }
  await h.invoke(input, { ...config, agent: { ...config.agent, runtime } })
  expect(h.run.mock.calls.at(-1)![1]).toBe(JSON.stringify(input))
})
