/** Current master reads do not widen cross-task discovery or worker-private visibility. */
import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { ProjectHistory } from '../src/cluster/history.ts'
import { appendMemory } from '../src/cluster/memory-store.ts'
const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).reverse().forEach(fn => fn()))
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'current-memory-')), store = new Store(join(dir, 'state.sqlite'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close())
  for (const id of ['current', 'foreign']) store.cluster.groups.save({ id, owner: 'owner', title: id, goal: id, stage: 'planning', version: 1,
    trigger_id: id, ticket_ids: [], created_at: '', updated_at: '' })
  const add = (task_group_id: string, scope: string, content: string) => appendMemory(store.memory, { task_group_id, scope, content, key: crypto.randomUUID(),
    kind: 'discussion.native_tool', actor: 'host', trust: 'context', at: '', source_ids: [] })[0]!
  return { store, add, history: new ProjectHistory(store) }
}
it('reads exact saved current-task text in bounded pages, retaining hashes and exact Unicode offsets', () => {
  const h = fixture(), entry = h.add('current', '@master', '原文🙂0 MPa;1.2300;null\n'.repeat(500))
  let offset = 0, text = ''
  do {
    const result: any = h.history.query('current', 'owner', { action: 'read_history', task_id: 'current', source_ids: [entry.seq], offset, limit: 1000 })
    expect(result.entries[0].hash).toBe(entry.hash)
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(24000)
    text += result.entries[0].content; offset = result.next_offset
  } while (offset !== null)
  expect(text).toBe(entry.content)
})
it('rejects other owners, private scopes, forged seq, cross-task refs and deletion without broadening discovery', () => {
  const h = fixture(), privateEntry = h.add('current', 'worker-private', 'private'), foreign = h.add('foreign', '', 'foreign'), own = h.add('current', '', 'own')
  const query = (seq: number, owner = 'owner') => h.history.query('current', owner, { action: 'read_history', task_id: 'current', source_ids: [seq] })
  for (const seq of [privateEntry.seq, foreign.seq, 99999]) expect(() => query(seq)).toThrow()
  expect(() => query(own.seq, 'other-owner')).toThrow()
  const index: any = h.history.query('current', 'owner', { action: 'inspect_history', task_id: 'current', after_seq: 0 })
  expect(index.records.map((entry: any) => entry.seq)).toEqual([own.seq])
  h.store.cluster.groups.save({ ...h.store.cluster.groups.get('current')!, deleted_at: 'deleted' })
  expect(() => query(own.seq)).toThrow()
})
