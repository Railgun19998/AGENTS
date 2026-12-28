import type { Ticket } from '../core/model.ts'
import type { ClusterEvent } from './model.ts'

interface PeerEvidence {
  resumption?: 'confirmed' | 'failed' | 'unknown'
  audit_seq?: number
  thread_id?: string
  turn_id?: string
  original_turn_id?: string
  session_action?: 'continued' | 'restored' | 'unknown'
  process_instance?: string
}

const nativeRuntimes = new Set(['codex_app_server', 'antigravity_cli', 'claude_cli', 'dsh'])
const id = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
const instance = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const participants = ['ticket_id', 'assignment_id', 'agent_id', 'step_id']

/** Delivery back to the asker is independent from the answering worker's outcome. */
export const peerOutcome = (event: ClusterEvent) => event.type === 'collaboration.peer_reply' ||
  event.type === 'collaboration.peer_unavailable' && event.data.phase !== 'return'

function matchesRoute(q: ClusterEvent['data'], r: ClusterEvent['data'], unavailable: boolean) {
  // A successful reply reverses the route. An unavailable notice is sent on the questioner's behalf.
  if (!id(q.plan_id) || q.plan_id !== r.plan_id || q.ticket_id === q.recipient_ticket_id ||
    q.assignment_id === q.recipient_assignment_id) return false
  return participants.every(key => {
    const target = 'recipient_' + key
    return id(q[key]) && id(q[target]) && q[key] === r[unavailable ? key : target] &&
      q[target] === r[unavailable ? target : key]
  })
}

/** Index before pagination or revision filtering. Each question has its own turn, even when the
 * same completed assignment answers several questions under a later approved plan. */
export function peerEvidence(events: ClusterEvent[]) {
  const exchanges = new Map<string, ClusterEvent[]>(), turns = new Map<string, number>()
  const exchangeKey = (e: ClusterEvent) => JSON.stringify([e.task_group_id, e.data.question_id])
  // Some adapters omit the thread on formal turn events. Match those by assignment as well.
  const turnKeys = ({ task_group_id, data }: ClusterEvent) => ['thread_id', 'assignment_id']
    .filter(field => id(data[field])).map(field => JSON.stringify([task_group_id, field, data[field], data.turn_id]))
  for (const event of events) {
    if (event.type === 'native.peer_audit' || event.type === 'native.session.turn') {
      if (id(event.data.turn_id)) for (const key of turnKeys(event)) turns.set(key, (turns.get(key) ?? 0) + 1)
      if (event.type === 'native.session.turn') continue
    }
    if (!id(event.data.question_id) || event.type !== 'native.peer_audit' &&
        event.type !== 'collaboration.peer_question' && !peerOutcome(event)) continue
    const key = exchangeKey(event)
    const rows = exchanges.get(key)
    if (rows) rows.push(event)
    else exchanges.set(key, [event])
  }
  return (reply: ClusterEvent, attempt: Ticket['assignments'][number]): PeerEvidence => {
    const unavailable = reply.type === 'collaboration.peer_unavailable'
    if (reply.data.mode === 'active' || !unavailable && (reply.type !== 'collaboration.peer_reply' || reply.data.mode !== 'original')) return {}
    const unknown = { resumption: 'unknown', session_action: 'unknown' } as const
    const native = attempt?.native
    if (!native) return unknown
    if (!nativeRuntimes.has(native.runtime)) return {}
    const rows = exchanges.get(exchangeKey(reply))
    if (rows?.length !== 3) return unknown
    const question = rows.find(e => e.type === 'collaboration.peer_question')
    const audit = rows.find(e => e.type === 'native.peer_audit')
    const answer = rows.find(e => e.type === reply.type && e.seq === reply.seq)
    if (!question || !audit || !answer || !(question.seq < audit.seq && audit.seq < answer.seq)) return unknown

    const q = question.data, a = audit.data, r = answer.data
    if (!matchesRoute(q, r, unavailable) || r.mode !== reply.data.mode ||
      q.recipient_assignment_id !== attempt.id || a.ticket_id !== q.recipient_ticket_id || a.assignment_id !== attempt.id ||
      a.plan_id !== undefined && a.plan_id !== q.plan_id ||
      a.step_id !== undefined && a.step_id !== q.recipient_step_id ||
      a.agent_id !== undefined && a.agent_id !== q.recipient_agent_id) return unknown
    // The reply identifies the original assignment. Its turn_id is NOT the answer turn.
    if (attempt.state !== 'ended' || native.state !== 'completed' || !id(native.thread_id) || !id(native.turn_id) ||
      a.original_turn_id !== undefined && a.original_turn_id !== native.turn_id ||
      !unavailable && (r.thread_id !== native.thread_id || r.turn_id !== native.turn_id) || !id(a.thread_id)) return unknown
    // A mismatch may abort before a turn ever starts. No answer or process data is then attributable.
    if (a.resumption === 'failed' || a.thread_id !== native.thread_id)
      return { resumption: 'failed', session_action: 'unknown', audit_seq: audit.seq }
    // A validated attempt with no submitted turn is evidence for process accounting
    // only. It cannot prove that an answer was received or the session resumed.
    if (unavailable && a.submission === 'not_sent' && a.turn_id === undefined && a.complete === true &&
        a.unresolved === false && a.partial === false && a.observed_changes === 0 &&
        a.original_turn_id === native.turn_id && a.plan_id === q.plan_id)
      return { ...unknown, audit_seq: audit.seq }
    // "partial" concerns file observation, not whether the native turn was confirmed.
    if (unavailable || a.complete !== true || a.unresolved !== false || !id(a.turn_id) ||
      a.resumption !== undefined && a.resumption !== 'confirmed' || a.turn_id === native.turn_id ||
      turnKeys(audit).some(key => turns.get(key) !== 1)) return unknown
    // Older audits prove the thread and fresh turn, but not how the thread was loaded.
    const processId = id(a.process_instance) && instance.test(a.process_instance) ? a.process_instance : undefined
    return { resumption: 'confirmed', audit_seq: audit.seq, thread_id: native.thread_id,
      turn_id: a.turn_id, original_turn_id: native.turn_id,
      session_action: processId && (a.session_action === 'continued' || a.session_action === 'restored') ? a.session_action : 'unknown',
      ...processId && { process_instance: processId } }
  }
}
