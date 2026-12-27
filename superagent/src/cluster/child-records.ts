/** For an already authorized conversation or meeting. Keep these receipts out of prompt history. */
import type { Store } from '../app/store.ts'
import type { ClusterEvent } from './model.ts'
export function childRecords(store: Store, scope: string): ClusterEvent[] | undefined {
  const rows = store.db.prepare(`SELECT seq,value FROM cluster_event WHERE group_id=? AND value ->> '$.type'='native.child'
    AND value ->> '$.task_group_id'=? AND value ->> '$.data.task_id'=? ORDER BY seq`).all(scope, scope, scope)
  if (!rows.length) return
  return rows.map(row => ({ ...JSON.parse(String(row.value)), seq: Number(row.seq) }))
}
