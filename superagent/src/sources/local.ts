/** A local owner's request is stored as a native Trigger; its text never becomes an approval. */
import type { Trigger } from '../core/model.ts'
export function localTrigger(id: string, groupId: string, owner: string, goal: string, at: string): Trigger {
  return { id, source: 'local', threads: [{ source: 'local', id: groupId }], actor: { source: 'local', id: owner }, human: true,
    addressed: 'direct', at, text: goal, meta: { task_group_id: groupId } }
}
