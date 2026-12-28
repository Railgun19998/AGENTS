/** Project only host dispatch receipts. Plans, preflight checks and pending assignments are not calls. */
import type { Store } from '../app/store.ts'
import type { Assignment, Ticket } from '../core/model.ts'
import type { TaskGroup, WorkerParticipation } from './model.ts'

/** A dispatch command can precede the runtime's session.started receipt. */
export function workItemState(task: TaskGroup, ticket: Ticket, attempt: Assignment): WorkerParticipation['state'] {
  const report = attempt.report?.state
  if (ticket.ended) return ['completed', 'merged', 'closed'].includes(ticket.ended.outcome) ? 'completed'
    : report === 'failed' ? 'failed' : 'stopped'
  if (!task.ticket_ids.includes(ticket.id) || task.stage === 'cancelled') return 'stopped'
  if (ticket.assignments.at(-1)?.id !== attempt.id) return 'queued'
  const request = attempt.native?.requests?.find(item => item.state === 'pending')
  if (request) return request.method === 'item/tool/requestUserInput' ? 'input' : 'approval'
  if (report === 'ready' || attempt.native?.state === 'completed') return 'completed'
  if (report === 'waiting') return 'input'
  if (task.paused) return 'paused'
  if (report === 'blocked' || attempt.native?.state === 'interrupted') return 'blocked'
  if (report === 'failed' || attempt.native?.state === 'failed') return 'failed'
  if (attempt.state === 'ended' || attempt.native?.state === 'stopped') return 'stopped'
  if (attempt.state === 'pending') return 'queued'
  return attempt.native?.state === 'running' ? 'running' : 'starting'
}

export function workerParticipation(store: Store, task: TaskGroup, checking?: string): WorkerParticipation[] {
  // The current plan can change. Retain already dispatched workers across replanning and pagination.
  const rows = store.db.prepare(`SELECT value ->> '$.data.ticket_id' ticket, value ->> '$.data.assignment_id' attempt,
    value ->> '$.data.agent_id' agent, value ->> '$.data.agent_name' name, value ->> '$.data.step_index' step
    FROM cluster_event WHERE group_id=? AND value ->> '$.type' IN ('collaboration.command','collaboration.started','collaboration.reply')
    AND (value ->> '$.type' <> 'collaboration.reply' OR NOT coalesce(value ->> '$.data.host_receipt', 0))
    ORDER BY seq`).all(task.id)
  const latest = new Map<string, typeof rows[number]>()
  for (const row of rows) if (row.agent && row.ticket && row.attempt) latest.set(String(row.ticket), row)
  const participants: WorkerParticipation[] = []
  for (const row of latest.values()) {
    const ticket = store.tickets.get(String(row.ticket))
    if (!ticket?.cluster || ticket.cluster.taskGroupId !== task.id) continue
    const attempt = ticket.assignments.find(item => item.id === row.attempt)
    if (!attempt) continue
    participants.push({ agent_id: String(row.agent), agent_name: String(row.name || row.agent), role: ticket.cluster.role,
      ticket_id: ticket.id, title: ticket.title, index: Number(row.step) || 0, runtime: attempt.native?.runtime,
      state: workItemState(task, ticket, attempt) })
  }
  for (const check of task.planning?.checks ?? []) {
    if (!check.agent_id || check.status === 'unchecked' && check.agent_id !== checking) continue
    participants.push({ agent_id: check.agent_id, agent_name: check.agent_name || check.agent_id,
      ticket_id: '', title: '可达性自检', index: 0, role: check.role, runtime: check.runtime,
      state: check.status === 'unchecked' ? 'checking' : check.status })
  }
  return participants
}
