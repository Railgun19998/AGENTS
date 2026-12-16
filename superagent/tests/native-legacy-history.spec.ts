/** Read-time joins must survive reopen without changing the saved originals. */
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { appendMemory } from '../src/cluster/memory-store.ts'
const close: (() => void)[] = []
afterEach(() => close.splice(0).reverse().forEach(fn => fn()))
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-context-')), path = join(dir, 'test.sqlite'), store = new Store(path)
  close.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close())
  const add = (key: string, kind: string, content: string, scope = '@master', extra = {}) => appendMemory(store.memory, {
    task_group_id: 'task', key, kind, scope, actor: kind.includes('native_tool') ? 'host' : 'orchestrator', at: '',
    trust: 'context', source_ids: [], content, thread_id: 'native', turn_id: 'turn', ...extra })
  const event = (type: string, data: Record<string, unknown>) => store.cluster.events.add({ task_group_id: 'task', version: 1, at: '', type, data })
  const target = (runtime = 'claude_cli') => event('turn.steering_target', { target: { id: 'target', agent_id: 'orchestrator', runtime,
    thread_id: 'native', turn_id: 'turn' } })
  return { store, path, add, event, target }
}
it('joins legacy empty-scope communication output and completed assistant messages only with matching saved evidence', () => {
  const h = fixture(); h.target()
  h.add('communication-reply:notice', 'agent.reply', 'answer', '')
  h.event('orchestrator.message', { thread_id: 'native', turn_id: 'turn' })
  h.add('communication-output:notice', 'model.output', JSON.stringify({ reply: 'answer', questions: [] }))
  h.store.set('assistant-message:task:message', { id: 'message', scope: 'task', kind: 'intermediate', state: 'completed', text: 'intermediate',
    thread_id: 'native', native_history: { runtime: 'claude_cli', source: 'output' } })
  h.add('assistant-message:message', 'agent.reply', 'intermediate')
  h.add('assistant-message:forged', 'agent.reply', 'no evidence')
  const raw = h.store.db.prepare('SELECT value FROM cluster_memory_entry ORDER BY seq').all()
  const entries = h.store.memory.entries.list('task')
  expect(entries[0]?.native_history).toEqual({ runtime: 'claude_cli', source: 'output' })
  expect(entries[2]?.native_history).toEqual({ runtime: 'claude_cli', source: 'output' })
  expect(entries[3]?.native_history).toBeUndefined()
  const reopened = new Store(h.path)
  try { expect(reopened.memory.entries.list('task')).toEqual(entries) } finally { reopened.close() }
  expect(h.store.db.prepare('SELECT value FROM cluster_memory_entry ORDER BY seq').all()).toEqual(raw)
})
it('joins delivered guidance by exact message and target, retaining queued, conflicting and forged text', () => {
  const h = fixture(); h.target()
  const receipt = { id: 'receipt', task_id: 'task', input_id: 'message', text: 'guidance', state: 'delivered',
    key: 'queue-steer:message:key', target: { id: 'target', agent_id: 'orchestrator', runtime: 'claude_cli', thread_id: 'native', turn_id: 'turn' } }
  h.event('steering.delivered', receipt)
  h.event('conversation.steered', { id: 'message', text: 'guidance', steering_target_id: 'target', steering: receipt })
  const [entry] = h.add('conversation-user:message', 'conversation.user', 'guidance')
  expect(h.store.memory.entries.get(entry!.seq)?.native_history).toEqual({ runtime: 'claude_cli', source: 'steering' })
  const [forged] = h.add('conversation-user:forged', 'conversation.user', 'guidance')
  expect(h.store.memory.entries.get(forged!.seq)?.native_history).toBeUndefined()
  h.event('steering.unknown', { ...receipt, state: 'unknown' })
  expect(h.store.memory.entries.get(entry!.seq)?.native_history).toBeUndefined()
})
it('reassembles continuous legacy tool chunks but never inherits provenance from a missing prefix or host status event', () => {
  const h = fixture(); h.target()
  const content = JSON.stringify({ type: 'native.tool', data: { type: 'user', session_id: 'native',
    message: { content: [{ type: 'tool_result', content: '0 MPa; 1.2300; null; '.repeat(1800) }] } } })
  const chunks = h.add('planning-native:job:event', 'planning.native_tool', content)
  expect(chunks.length).toBeGreaterThan(2)
  expect(h.store.memory.entries.list('task').every(entry => entry.native_history?.source === 'tool')).toBe(true)
  const raw = h.store.db.prepare('SELECT value FROM cluster_memory_entry ORDER BY seq').all()
  const reopened = new Store(h.path)
  try { expect(reopened.memory.entries.list('task').every(entry => entry.native_history?.source === 'tool')).toBe(true) } finally { reopened.close() }
  expect(h.store.db.prepare('SELECT value FROM cluster_memory_entry ORDER BY seq').all()).toEqual(raw)
  h.store.db.prepare('DELETE FROM cluster_memory_entry WHERE seq=?').run(chunks[0]!.seq)
  expect(h.store.memory.entries.get(chunks[1]!.seq)?.native_history).toBeUndefined()
  const [host] = h.add('planning-native:job:permissions', 'planning.native_tool', JSON.stringify({ type: 'session.permissions', data: { session_id: 'native' } }))
  expect(host?.native_history).toBeUndefined()
})
it('invalidates a positive legacy join when later conflicting runtime evidence arrives', () => {
  const h = fixture(); h.target()
  const [entry] = h.add('planning-output:job', 'model.output', '{}')
  expect(h.store.memory.entries.get(entry!.seq)?.native_history?.runtime).toBe('claude_cli')
  h.target('codex_app_server')
  expect(h.store.memory.entries.get(entry!.seq)?.native_history).toBeUndefined()
})
