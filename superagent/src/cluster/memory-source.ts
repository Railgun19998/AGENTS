/** Read-only memory subjects; ordinary conversations never become synthetic TaskGroups. */
import type { Repositories } from '../core/ports.ts'
import type { Store } from '../app/store.ts'
import type { TaskGroup } from './model.ts'
import type { ConversationMessage } from './conversations.ts'
import { appendMemory } from './memory-store.ts'
import { nativeHistory } from './memory-model.ts'

export type MemorySubject = Pick<TaskGroup, 'id' | 'owner' | 'project_id' | 'title' | 'goal' | 'created_at' | 'updated_at' | 'version'
  | 'plan_id' | 'planning' | 'ticket_ids'> & { stage: string; conversation?: boolean }

export function memorySubject(repo: Pick<Repositories, 'cluster'>, id: string): MemorySubject | undefined {
  const group = repo.cluster?.groups.get(id)
  if (group) return group.deleted_at ? undefined : group
  const chat = repo.cluster?.conversations?.get(id)
  if (!chat || chat.task_id && repo.cluster?.groups.get(chat.task_id)?.deleted_at) return
  return { id: chat.id, owner: chat.owner, project_id: chat.project_id, title: chat.title, goal: chat.title,
    created_at: chat.created_at, updated_at: chat.updated_at, version: chat.next_seq, ticket_ids: [], conversation: true,
    stage: chat.task_id || chat.history_task_id ? 'linked_conversation' : 'conversation' }
}

/** Index only saved, settled originals. Drafts, withdrawn messages and unconfirmed steering are not evidence. */
export function indexConversationMessage(store: Store, message: ConversationMessage): void {
  if (!['replied', 'failed', 'cancelled'].includes(message.state) && !(message.state === 'steered' && message.steering?.state === 'delivered')) return
  const chat = store.cluster.conversations?.get(message.conversation_id)
  if (!chat) return
  const source = { task_group_id: chat.id, scope: '', source_ids: [] as number[], conversation_state: message.state }
  if (message.meeting_id) {
    appendMemory(store.memory, { ...source, meeting_id: message.meeting_id, conclusion_version: message.conclusion_version ?? 1,
      superseded_by: message.superseded_by, key: 'meeting:' + message.meeting_id + ((message.conclusion_version ?? 1) > 1 ? ':v' + message.conclusion_version : ''), kind: 'agent.reply', actor: 'meeting',
      trust: 'context', content: message.text, at: message.created_at })
    return
  }
  const target = message.state === 'steered' && message.steering?.state === 'delivered' && message.steering.text === message.text
    ? message.steering.target : undefined
  appendMemory(store.memory, { ...source, key: 'chat-user:' + message.id, kind: 'user.message', actor: chat.owner,
    trust: 'user', content: message.text, at: message.created_at, thread_id: target?.thread_id, turn_id: target?.turn_id,
    native_history: target && nativeHistory(target.runtime, 'steering', target.thread_id) })
  if (message.reply && !message.team_requested) appendMemory(store.memory, { ...source, key: 'chat-reply:' + message.id, kind: 'agent.reply', actor: 'orchestrator',
    role: 'orchestrator', trust: 'context', content: message.reply, at: message.replied_at ?? message.created_at,
    blocks: message.blocks, file_changes_ref: message.file_changes_ref, ...message.reply_origin })
}

/** Upgrade saved originals without model calls; stable source keys preserve references and make reruns harmless. */
export function seedConversationMemory(store: Store, id: string): void {
  const revision = store.get<number>('master-chat-revision:' + id) ?? 0
  if (store.get<number>('master-chat-memory-index:' + id) === revision) return
  const prefix = ('master-chat-message:' + id + ':').replace(/[\\%_]/g, match => '\\' + match) + '%'
  for (const row of store.db.prepare("SELECT value FROM kv WHERE key LIKE ? ESCAPE '\\' ORDER BY value ->> '$.seq'").all(prefix))
    indexConversationMessage(store, JSON.parse(String(row.value)) as ConversationMessage)
  store.set('master-chat-memory-index:' + id, revision)
}

/** Keep audit originals intact. Exclude derived items citing a replaced conclusion. */
export function currentItems<T extends { source_ids: number[] }>(store: Store, items: T[]): T[] {
  if (!items.length) return items
  const replaced = new Set(store.db.prepare(`SELECT e.seq FROM cluster_memory_entry e
    LEFT JOIN cluster_task_group g ON g.id=e.group_id
    WHERE e.seq IN (SELECT value FROM json_each(?)) AND (json_extract(e.value,'$.superseded_by') IS NOT NULL
      OR e.seq <= json_extract(g.value,'$.memory_boundary'))`)
    .all(JSON.stringify(items.flatMap(item => item.source_ids))).map(row => Number(row.seq)))
  return replaced.size ? items.filter(item => !item.source_ids.some(id => replaced.has(id))) : items
}
