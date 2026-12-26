import type { Assignment, Ticket } from '../core/model.ts'
import type { ClusterRepository, PlanRevision, TaskGroup } from './model.ts'

/** Immutable provenance. Only an explicit association made at switch can cross a plan boundary. */
export function currentTicket(group: TaskGroup, planHash: string, ticket?: Ticket): ticket is Ticket & { cluster: NonNullable<Ticket['cluster']> } {
  const link = ticket?.cluster
  if (!ticket || !link || group.id !== link.taskGroupId || !group.ticket_ids.includes(ticket.id)) return false
  const source = group.continuity?.[ticket.id]
  return link.planHash === planHash || !!source && source.plan_hash === link.planHash && link.stepId === source.step_id
}

export function currentEvidence(group: TaskGroup, planHash: string, record: { ticket_id: string; plan_hash: string }): boolean {
  return !!planHash && group.ticket_ids.includes(record.ticket_id) && (record.plan_hash === planHash ||
    group.continuity?.[record.ticket_id]?.plan_hash === record.plan_hash)
}

/** Historical attribution only. A revoked grant can identify a past call, never authorize another one.
 * The ticket's creation hash alone cannot tell us when a deferred assignment actually ran. */
export function executionPlan(records: ClusterRepository, ticket: Ticket, attempt?: Assignment,
  get: (id: string) => PlanRevision | undefined = records.plans.get) {
  const snapshot = attempt?.native?.execution
  if (!snapshot?.plan_id) return
  const plan = get(snapshot.plan_id)
  if (!plan || !ticketPlan(plan, ticket, get)) return
  const grant = snapshot.grant_id && records.grants.get(snapshot.grant_id)
  const scope = snapshot.envelope_id && records.envelopes.get(snapshot.envelope_id)
  if (snapshot.grant_id && (!grant || grant.task_group_id !== plan.task_group_id || grant.plan_hash !== plan.hash) ||
      snapshot.envelope_id && (!scope || scope.task_group_id !== plan.task_group_id || scope.plan_hash !== plan.hash) ||
      grant && scope && grant.envelope_hash !== scope.hash) return
  return plan
}

/** A later display-only revision must not silently drop an earlier strict resume or its source. */
export function ticketPlan(plan: PlanRevision, ticket: Ticket, get: (id: string) => PlanRevision | undefined) {
  const source = ticket.cluster
  if (!source || source.taskGroupId !== plan.task_group_id) return
  while (source.planHash !== plan.hash) {
    if (plan.inherited_tickets?.[source.stepId] !== ticket.id || !plan.previous_plan_id) return
    const previous = get(plan.previous_plan_id)
    // A legacy direct handoff may predate changes.base_hash. The original ticket still pins that hash.
    if (!previous || previous.task_group_id !== source.taskGroupId || previous.hash !== (plan.changes?.base_hash ?? source.planHash) ||
        previous.revision >= plan.revision) return
    plan = previous
  }
  return plan
}

/** A new ticket can only refer to the ticket active for this exact step at the preceding switch. */
export function sameWorkItem(plan: PlanRevision, step: string, source: Ticket, get: (id: string) => PlanRevision | undefined) {
  const change = plan.changes, previous = plan.previous_plan_id && get(plan.previous_plan_id)
  const action = change?.actions?.find(row => row.step_id === step)
  if (!change || !previous || previous.task_group_id !== plan.task_group_id || previous.revision >= plan.revision ||
      change.base_hash !== previous.hash || plan.prior_tickets?.[step] !== source.id || !change.changed.includes(step) ||
      !previous.steps.some(s => s.id === step) || change.links.some(link => link.to.includes(step) || link.from.includes(step)) ||
      action?.source_step_id && action.source_step_id !== step || source.cluster?.stepId !== step || source.cluster.supplement ||
      plan.baseline && !plan.baseline.some(row => row.step_id === step && row.ticket_id === source.id)) return false
  return !!ticketPlan(previous, source, get)
}
