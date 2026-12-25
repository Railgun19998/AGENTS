import type { Ticket } from '../core/model.ts'
import type { TaskDelivery } from './delivery.ts'
import { independentVerification, isApiRuntime, type BlockedWorkItem, type NativeRecovery, type PlanRevision, type PlanStep, type TaskGroup } from './model.ts'

/** A read-only continuation, like an unsent startup, does not supersede the
 * previous write proof. Recheck it without replacing the current retry audit. */
export function replayProof(ticket: Ticket, inspect: (id: string) => NativeRecovery | undefined, at = ticket.assignments.length - 1) {
  const latest = ticket.assignments[at], audit = latest && inspect(latest.id)
  if (!latest?.native || !audit) return
  const thread = isApiRuntime(latest.native.runtime) ? undefined :
    audit.submission === 'not_sent' && latest.resumeThreadId ? latest.resumeThreadId : latest.native.thread_id
  for (let index = at; index >= 0; index--) {
    const attempt = ticket.assignments[index]!, native = attempt.native
    const proof = index === at ? audit : inspect(attempt.id)
    if (!native || native.requests?.some(request => request.state === 'pending') ||
      !proof?.tool_records_complete || proof.audit?.pending || proof.audit?.unknown ||
      !['none', 'local_verifiable'].includes(proof.side_effects) ||
      proof.submission === 'sending' || proof.submission === 'starting') return
    if (proof.side_effects === 'local_verifiable' && (!thread?.trim() || native.thread_id !== thread ||
      isApiRuntime(native.runtime) || (attempt.resumeThreadId &&
        (native.thread_id !== attempt.resumeThreadId || native.resumption !== 'confirmed')))) return
    if (proof.side_effects === 'local_verifiable' || !attempt.resumeThreadId || !index ||
      ticket.assignments[index - 1]?.report?.state === 'ready') break
    if (attempt.resumeThreadId !== thread || proof.submission !== 'not_sent' &&
      (native.resumption !== 'confirmed' || native.thread_id !== thread)) return
  }
  return { audit, thread }
}

export function stalled(ticket: Ticket) {
  return !ticket.ended && ['blocked', 'failed'].includes(ticket.assignments.at(-1)?.report?.state ?? '')
}

/** Use only the approved DAG, including transitive dependencies. Never infer ownership from a role or message. */
export function upstream(plan: PlanRevision, step: PlanStep) {
  const ids = new Set(step.depends_on)
  for (const id of ids) for (const parent of plan.steps.find(s => s.id === id)?.depends_on ?? []) ids.add(parent)
  return ids
}

export function rounds(group: TaskGroup) {
  return group.rework ? [group.rework, ...group.parallel_reworks ?? []] : []
}

export function repairTargets(plan: PlanRevision, tickets: Ticket[], source: Ticket) {
  const step = source.cluster!.supplement?.step ?? plan.steps.find(s => s.id === source.cluster!.stepId)!
  const scope = upstream(plan, step).add(step.id)
  return plan.steps.filter(item => {
    if (!scope.has(item.id) || independentVerification(item)) return false
    const ticket = tickets.find(t => t.cluster?.stepId === item.id && t.cluster.planHash === plan.hash)
    return ticket && (ticket.id === source.id && stalled(ticket) || ticket.ended?.outcome === 'completed')
  }).map(item => item.id)
}

export function hold(plan: PlanRevision, ticket: Ticket, kind: BlockedWorkItem['kind'], reason: string,
  affected?: PlanStep): BlockedWorkItem {
  const step = ticket.cluster!.supplement?.step ?? plan.steps.find(s => s.id === ticket.cluster!.stepId)!
  const affected_steps = plan.steps.filter(s => affected
    ? s.id === affected.id || upstream(plan, s).has(affected.id) : upstream(plan, s).has(step.id)).map(s => s.id)
  return { kind, ticket_id: ticket.id, assignment_id: ticket.assignments.at(-1)?.id, step_id: step.id, reason, affected_steps,
    paths: [...new Set([...(step.input_files ?? []).map(f => f.path), ...step.write_paths ?? step.output_files ?? []])],
    resume_when: kind === 'acceptance' ? '所依赖的独立验收记录有效且满足已批准条件。'
      : kind === 'preflight' ? '修复执行环境并重新核对授权后恢复。' : '查清影响及已有操作，获准恢复并完成当前工作项。' }
}

/** Rebuilt at dispatch and at launch. A pending dependency never becomes authorization by itself. */
export function readiness(group: TaskGroup, plan: PlanRevision, tickets: Ticket[], delivery: TaskDelivery, target: Ticket) {
  const step = target.cluster!.supplement?.step ?? plan.steps.find(s => s.id === target.cluster!.stepId)!
  const holds: BlockedWorkItem[] = []
  // A watcher notification can be delayed or lost while waiting for an execution slot.
  const current = target.assignments.at(-1)
  if (!target.cluster?.supplement && (!current?.native || current.native.state === 'starting') &&
    (step.requires_acceptance?.length || step.depends_on.some(id => independentVerification(plan.steps.find(s => s.id === id)))))
    delivery.refresh(group.id)
  let pending = false
  for (const id of step.depends_on) {
    const source = tickets.find(t => t.cluster?.stepId === id && t.cluster.planHash === plan.hash)
    if (source?.ended?.outcome !== 'completed') { pending = true; continue }
    if (target.cluster?.supplement || !independentVerification(plan.steps.find(s => s.id === id))) continue
    const reason = delivery.dependencyBlocker(group, source, step)
    if (reason) holds.push(hold(plan, source, 'acceptance', reason, step))
  }
  if (!target.cluster?.supplement && step.requires_acceptance?.length) {
    for (const review of plan.steps) {
      const required = review.acceptance_items?.map(i => i.id).filter(id => step.requires_acceptance!.includes(id))
      if (!required?.length) continue
      const source = tickets.find(t => t.cluster?.stepId === review.id && t.cluster.planHash === plan.hash)
      if (source?.ended?.outcome !== 'completed') { pending = true; continue }
      const reason = delivery.requirementsBlocker(group, { ...step, requires_acceptance: required })
      if (reason) holds.push(hold(plan, source, 'acceptance', reason, step))
    }
    if (delivery.requirementsBlocker(group, step)) pending = true
  }
  return { ready: !pending && !holds.length, holds }
}

export function mergeHolds(items: BlockedWorkItem[]) {
  const result = new Map<string, BlockedWorkItem>()
  for (const item of items) {
    const key = JSON.stringify([item.kind, item.ticket_id, item.reason])
    const previous = result.get(key)
    if (previous) previous.affected_steps = [...new Set([...previous.affected_steps, ...item.affected_steps])]
    else result.set(key, item)
  }
  return [...result.values()]
}
