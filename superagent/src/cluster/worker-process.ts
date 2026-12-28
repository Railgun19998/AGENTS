import type { Store } from '../app/store.ts'
import type { Assignment, Ticket } from '../core/model.ts'
import type { Repositories } from '../core/ports.ts'
import { currentTicket } from './continuity.ts'
import { independentVerification, isApiRuntime, type ClusterEvent, type PlanRevision, type TaskGroup } from './model.ts'
import { runtimePool } from './runtime-pool.ts'
import { peerEvidence, peerOutcome } from './peer-evidence.ts'

const instanceId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)

/** A host-tracked process needs its own release. Adapters without a process lease
 * still have to match the recorded start and final turn of the returned report. */
export function reportedProcessSettled(store: Store, ticket: Ticket, attempt: Assignment, unsent?: Assignment) {
  const native = attempt.native, link = ticket.cluster
  if (!native || !link) return false
  const events = store.cluster.events.processHistory?.(link.taskGroupId) ?? []
  if (unsent && events.some(e => e.data.assignment_id === unsent.id && e.type.startsWith('native.'))) return false
  const own = events.filter(e => e.data.assignment_id === attempt.id && e.type.startsWith('native.session.'))
  if (own.some(e => e.data.ticket_id !== ticket.id || e.data.step_id !== link.stepId ||
      e.data.thread_id !== native.thread_id)) return false
  const start = own.findLast(e => e.type === 'native.session.started')
  const turn = own.findLast(e => e.type === 'native.session.turn')
  if (!start || !turn || start.seq >= turn.seq || turn.data.turn_id !== native.turn_id ||
      start.data.process_instance !== turn.data.process_instance) return false
  if (own.every(e => e.data.process_instance === undefined)) return !!unsent && !own.some(e => e.type === 'native.session.released')
  // One assignment may have used multiple processes. A later release cannot fill an earlier gap.
  const instances = new Map<string, number>()
  for (const e of own) {
    const instance = e.data.process_instance
    if (!instanceId(instance)) return false
    if (e.type !== 'native.session.released') instances.set(instance, e.seq)
    else if (!instances.has(instance)) return false
  }
  for (const [instance, last] of instances) {
    const exits = events.filter(e => e.type === 'native.session.released' && e.data.process_instance === instance)
    const exit = exits.length === 1 && exits[0]
    if (!exit || !own.includes(exit) || exit.seq <= last || exit.data.exit_confirmed !== true ||
        exit.data.runtime !== native.runtime) return false
  }
  return true
}

/** Resolve only the process owned by this work item. Never infer exit from an absent pool entry. */
export function processEvidence(store: Pick<Store, 'cluster'>, groupId: string, timeline: ClusterEvent[],
  tickets: Map<string, Ticket>, revision: (ticket: Ticket, assignment: unknown) => number | null) {
  const exits = new Map<string, ClusterEvent | null>()
  const questions = new Map<unknown, number>()
  const agentOf = (ticket: Ticket, assignment: unknown) => {
    const execution = ticket.assignments.find(a => a.id === assignment)?.native?.execution
    const envelope = execution && store.cluster.envelopes.get(execution.envelope_id)
    return (ticket.cluster?.supplement?.binding ?? envelope?.bindings?.find(b => b.step_id === ticket.cluster?.stepId))?.configuration.agent.id
  }
  for (const event of timeline) {
    const d = event.data
    if (event.type === 'collaboration.peer_question') questions.set(d.question_id, event.seq)
    if (event.type !== 'native.session.released' || !instanceId(d.process_instance)) continue
    const owner = tickets.get(String(d.ticket_id))
    if (!owner || !revision(owner, d.assignment_id)) continue
    const native = owner.assignments.find(a => a.id === d.assignment_id)?.native
    const valid = d.exit_confirmed === true && d.step_id === owner.cluster?.stepId && native && !native.exit_unknown &&
      native.runtime === d.runtime && native.thread_id === d.thread_id
    exits.set(d.process_instance, valid && !exits.has(d.process_instance) ? event : null)
  }
  return (ticket: Ticket, assignment: unknown, thread: unknown, instance: unknown, event: ClusterEvent) => {
    const native = ticket.assignments.find(a => a.id === assignment)?.native
    if (native && isApiRuntime(native.runtime)) return {}
    if (!native || native.exit_unknown || !thread || native.thread_id !== thread || !instanceId(instance))
      return { process_state: 'unknown' }
    const step = ticket.cluster!.stepId
    const exit = exits.get(instance)
    const agent = agentOf(ticket, assignment)
    const after = event.type === 'collaboration.peer_reply' ? questions.get(event.data.question_id) : event.seq
    if (exit && after && exit.seq > after && agent && agentOf(tickets.get(String(exit.data.ticket_id))!, exit.data.assignment_id) === agent &&
        exit.data.step_id === step && exit.data.thread_id === thread && exit.data.runtime === native.runtime)
      return { process_instance: instance, process_state: 'released', exit_confirmed: true, release_seq: exit.seq }
    const state = agent && !exits.has(instance) && runtimePool(store)?.instanceState(
      groupId + ':worker:' + agent + ':' + step, native.thread_id, instance)
    return { process_instance: instance, process_state: state || 'unknown' }
  }
}

/** A request is scoped to the reviewed plan and the verifier that actually ran under its grant.
 * Check each distinct process of the retained assignment. A later exit cannot fill an earlier gap. */
export function verificationProcesses(repo: Repositories, group: TaskGroup, plan: PlanRevision) {
  const targets = plan.steps.flatMap(step => (step.release_after_verification ?? []).map(id => ({ step, id })))
  if (!targets.length) return []
  const tickets = new Map(group.ticket_ids.flatMap(id => {
    const t = repo.tickets.get(id)
    return currentTicket(group, plan.hash, t) && !t.cluster.supplement ? [[t.cluster.stepId, t] as const] : []
  }))
  const events = repo.cluster?.events.processHistory?.(group.id) ?? []
  const proof = peerEvidence(events)
  const questions = new Map(events.filter(e => e.type === 'collaboration.peer_question').map(e => [e.data.question_id, e.seq]))
  const replies = new Map(events.filter(peerOutcome).map(e => [e.data.question_id, e]))
  type Release = { step_id: string; exit_confirmed: boolean; release_seq?: number; ticket_id?: string
    assignment_id?: string; thread_id?: string; process_instance?: string }
  return targets.flatMap<Release>(({ step, id }) => {
    const verifier = tickets.get(step.id), target = tickets.get(id)
    const check = verifier?.assignments.at(-1), attempt = target?.assignments.at(-1), native = attempt?.native
    const unknown = { step_id: id, exit_confirmed: false }
    if (!independentVerification(step) || !step.depends_on.includes(id) || !group.grant_id ||
        verifier?.ended?.outcome !== 'completed' || check?.native?.execution?.grant_id !== group.grant_id ||
        check.native.execution.plan_id !== plan.id || check.report?.state !== 'ready' ||
        !target || target.cluster.role === 'verifier' || target.ended?.outcome !== 'completed' ||
        !attempt || attempt.report?.state !== 'ready' || !native?.thread_id || native.state !== 'completed' ||
        native.exit_unknown || isApiRuntime(native.runtime) || repo.cluster?.peerPending?.(attempt.id) !== false) return unknown
    const owns = (e: ClusterEvent) => e.data.ticket_id === target.id && e.data.assignment_id === attempt.id
    const instances = new Map<string, number>()
    let started = false, incomplete = false
    for (const event of events) {
      if (!owns(event)) continue
      const d = event.data
      let lower = event.seq
      if (event.type === 'native.peer_audit') {
        // A non-resident child can exit before its audit is flushed, but never before its question.
        const reply = replies.get(d.question_id)
        const evidence = reply && proof(reply, attempt)
        if (evidence?.audit_seq !== event.seq || evidence.resumption === 'failed') { incomplete = true; continue }
        lower = questions.get(d.question_id)!
        // The pool also observes a cold process which fails before session.started.
        // Each acquisition needs its own exit proof, including earlier startup retries.
        const ids = d.process_instances
        if (Array.isArray(ids) && ids.every(instanceId)) {
          for (const instance of ids) instances.set(instance, Math.max(lower, instances.get(instance) ?? 0))
          if (d.submission === 'not_sent' && evidence.resumption === 'unknown' &&
              (d.process_instance === undefined || instanceId(d.process_instance) && ids.includes(d.process_instance)) &&
              (ids.length ? d.process_state === 'created' || d.process_state === 'resident' : d.process_state === 'none'))
            continue
        }
        if (evidence.resumption !== 'confirmed') { incomplete = true; continue }
      } else if (event.type === 'native.session.started') started = true
      else if (event.type !== 'native.session.turn') continue
      if (!instanceId(d.process_instance) || d.thread_id !== native.thread_id) { incomplete = true; continue }
      instances.set(d.process_instance, Math.max(lower, instances.get(d.process_instance) ?? 0))
    }
    const result: Release[] = !started || incomplete ? [unknown] : []
    for (const [instance, lower] of instances) {
      const exits = events.filter(e => e.type === 'native.session.released' && e.data.process_instance === instance)
      const exit = exits.length === 1 && exits[0]
      const confirmed = !!exit && owns(exit) && exit.data.step_id === id && exit.data.runtime === native.runtime &&
        exit.data.thread_id === native.thread_id && exit.data.exit_confirmed === true && exit.seq > lower
      result.push({ step_id: id, ticket_id: target.id, assignment_id: attempt.id, thread_id: native.thread_id,
        process_instance: instance, exit_confirmed: confirmed, release_seq: confirmed && exit ? exit.seq : undefined })
    }
    return result
  })
}

/** Called only at final review, outside transactions. Reading execution records never releases a worker. */
export async function releaseVerifiedWorkers(store: Store, group: TaskGroup, plan: PlanRevision, authorized: () => boolean) {
  const pool = runtimePool(store)
  if (!pool) return
  const envelope = store.cluster.envelopes.get(group.envelope_id!)
  for (const item of verificationProcesses(store, group, plan)) {
    if (!item.process_instance || !item.thread_id || item.exit_confirmed) continue
    const agent = envelope?.bindings?.find(b => b.step_id === item.step_id)?.configuration.agent.id
    if (!agent || store.get('native-peer-pending:' + item.assignment_id)) continue
    if (!authorized()) return
    const scope = group.id + ':worker:' + agent + ':' + item.step_id
    // The pool rechecks the instance synchronously. Only a persisted exit receipt counts as success.
    await pool.releaseResident(scope, item.thread_id, item.process_instance).catch(() => false)
  }
}
