/** A display-only projection. A host restart clears live markers, never the saved native receipts. */
import type { Store } from '../app/store.ts'
import { isApiRuntime, type NativeRecovery, type TaskGroupDetail } from './model.ts'
import { runtimePool } from './runtime-pool.ts'
import type { SteeringTarget } from './steering.ts'

type ResumeResult = 'confirmed' | 'failed' | 'unavailable'
interface PeerReceipt { thread: string; result: ResumeResult; at: string; turn?: string }
type Answer = { at: string; thread?: string; turn?: string }
const answering = new WeakMap<Store, Map<string, Map<string, Answer>>>()

export function beginPeerAnswer(store: Store, assignment: string, question: string) {
  let active = answering.get(store)
  if (!active) answering.set(store, active = new Map())
  let questions = active.get(assignment)
  if (!questions) active.set(assignment, questions = new Map())
  questions.set(question, { at: new Date().toISOString() })
  return () => {
    questions.delete(question)
    if (!questions.size && active.get(assignment) === questions) active.delete(assignment)
  }
}

export function peerAnswerTurn(store: Store, assignment: string, question: string, thread: string, turn: string) {
  const current = answering.get(store)?.get(assignment)?.get(question)
  if (current && thread && turn) Object.assign(current, { thread, turn, at: new Date().toISOString() })
}

export function peerResumeReceipt(store: Store, assignment: string, thread: string, result: ResumeResult, turn?: string) {
  store.set<PeerReceipt>('native-peer-receipt:' + assignment, { thread, result, at: new Date().toISOString(), turn })
}

export interface WorkerSessionStatus {
  ticket_id: string
  assignment_id: string
  thread_id?: string
  turn_id?: string
  state: 'running' | 'idle' | 'answering' | 'released' | 'restoring' | 'failed' | 'unavailable' | 'pending' | 'api' | 'unknown'
  resident: boolean
  last_activity: string
  resume?: ResumeResult
  session_action?: 'new' | 'continued' | 'restored' | 'switched'
  switched?: { from: string; to: string; at: string; rework: boolean }
  reworks: number | null
  answers: number
  peer_pending?: boolean
}

/** Called only by the owner-checked HTTP detail route, never by model input construction. */
export function workerSessionStatus(store: Store, detail: TaskGroupDetail,
  targets: SteeringTarget[] = []): WorkerSessionStatus[] {
  if (!detail.work_items.length) return []
  const id = detail.task.id
  const counts = new Map<string, number>(), repairs = new Map<string, number>()
  const activity = new Map<string, string>(), starts = new Map<string, string>()
  const unavailable = new Map<string, string>()
  // Use the partial event index. No reports, peer text, credentials or tool payloads enter this projection.
  const rows = store.db.prepare(`SELECT value ->> '$.type' type, value ->> '$.at' at,
    value ->> '$.data.ticket_id' ticket, value ->> '$.data.assignment_id' attempt,
    value ->> '$.data.ticket_ids' tickets, value ->> '$.data.thread_id' thread FROM cluster_event WHERE group_id=?
    AND value ->> '$.type' IN ('execution.rework','collaboration.peer_reply','native.session.started','native.session.turn','native.rework_session_unavailable','collaboration.progress')
    ORDER BY seq`).all(id)
  let legacy = false
  for (const row of rows) {
    if (row.type === 'execution.rework') {
      if (!row.tickets) legacy = true
      else for (const ticket of JSON.parse(String(row.tickets))) repairs.set(ticket, (repairs.get(ticket) ?? 0) + 1)
      continue
    }
    if (!row.attempt || !row.ticket) continue
    if (row.type === 'collaboration.peer_reply') counts.set(String(row.ticket), (counts.get(String(row.ticket)) ?? 0) + 1)
    if (row.type === 'native.rework_session_unavailable' && row.thread) unavailable.set(String(row.attempt), String(row.thread))
    if (row.type === 'native.session.started') starts.set(String(row.attempt), String(row.at))
    activity.set(String(row.attempt), String(row.at))
  }
  return detail.work_items.flatMap<WorkerSessionStatus>(item => {
    const ticket = store.tickets.get(item.id)
    if (!ticket?.cluster || ticket.cluster.taskGroupId !== id || ticket.cluster.stepId !== item.step_id) return []
    const attempt = ticket.assignments.at(-1), native = attempt?.native
    if (!attempt || !native) return []
    const thread = native.thread_id ?? attempt.resumeThreadId
    const target = targets.find(t => t.ticket_id === ticket.id && t.assignment_id === attempt.id &&
      t.agent_id === item.agent_id && t.runtime === native.runtime)
    const running = !!target && (native.state === 'running' || native.state === 'starting')
    const api = isApiRuntime(native.runtime)
    const live = running && target?.available && target.thread_id === native.thread_id && !!target.turn_id &&
      (target.turn_id === native.turn_id || (api || native.runtime === 'dsh') && target.turn_id === native.thread_id + ':loop'
        || native.runtime === 'claude_cli' && target.turn_id.startsWith(native.thread_id + ':'))
    const resident = !!(!api && thread && item.agent_id &&
      runtimePool(store)?.resident(`${id}:worker:${item.agent_id}:${item.step_id}`, thread))
    const audit = attempt.resumeThreadId && store.get<NativeRecovery>('native-recovery:' + attempt.id)
    const receipt = store.get<PeerReceipt>('native-peer-receipt:' + attempt.id)
    const peer = receipt && receipt.thread === thread ? receipt : undefined
    const old = unavailable.get(attempt.id)
    const resume = peer?.result ?? (audit && audit.session_unavailable || old && !native.thread_id ? 'unavailable'
      : native.resumption === 'confirmed' && attempt.resumeThreadId === native.thread_id && native.turn_id ? 'confirmed'
      : native.resumption === 'unconfirmed' || !running && native.resumption === 'requested' && native.state !== 'starting' ? 'failed' : undefined)
    const previous = attempt.freshAfter && ticket.assignments.find(a => a.id === attempt.freshAfter)
    const from = old ?? (previous && store.get<NativeRecovery>('native-recovery:' + previous.id)?.session_unavailable
      ? previous.resumeThreadId : undefined)
    const switched = native.switched ?? (from && starts.has(attempt.id) && native.turn_id
      ? { from, at: starts.get(attempt.id)! } : undefined)
    const questions = answering.get(store)?.get(attempt.id)
    const answer = questions && [...questions.values()].find(q => q.thread === thread && q.turn)
    const state: WorkerSessionStatus['state'] = questions?.size ? 'answering'
      : live && native.state === 'running' ? 'running'
      : running && native.resumption === 'requested' ? 'restoring'
      : running || native.state === 'starting' && attempt.state === 'running' ? 'pending'
      : resume === 'failed' || resume === 'unavailable' ? resume
      : native.exit_unknown || !api && thread && runtimePool(store)?.exitPending(native.runtime, thread) ? 'unknown'
      : resident ? 'idle' : api ? 'api' : thread ? 'released' : 'unknown'
    const times = [attempt.createdAt, attempt.startedAt, attempt.endedAt, attempt.report?.at,
      activity.get(attempt.id), native.last_activity, peer?.at, switched?.at, answer?.at].filter((t): t is string => !!t)
    return [{ ticket_id: ticket.id, assignment_id: attempt.id, thread_id: thread, turn_id: answer?.turn ?? peer?.turn ?? native.turn_id,
      state, resident, last_activity: times.sort().at(-1)!, resume, session_action: native.session_action, answers: counts.get(ticket.id) ?? 0,
      ...!questions?.size && store.cluster.peerPending?.(attempt.id) && { peer_pending: true },
      reworks: legacy && ticket.assignments.some(a => a.reworkFeedback) ? null : repairs.get(ticket.id) ?? 0,
      switched: switched && native.thread_id && native.thread_id !== switched.from
        ? { ...switched, to: native.thread_id, rework: !!attempt.reworkFeedback } : undefined }]
  })
}
