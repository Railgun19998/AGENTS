import type { Ticket } from '../core/model.ts'
import type { TaskDelivery } from './delivery.ts'
import { independentVerification, isApiRuntime, type BlockedWorkItem, type NativeRecovery, type PlanRevision, type PlanStep, type TaskGroup } from './model.ts'

/** A request is not a receipt. Cross a failed load only
 * if the host can prove it never submitted anything to that very same thread. */
export function explicitResumeThread(ticket: Ticket, inspect: (id: string) => NativeRecovery | undefined, at = ticket.assignments.length - 1) {
  const latest = ticket.assignments[at]
  if (!latest?.native || isApiRuntime(latest.native.runtime)) return
  const runtime = latest.native, target = runtime.thread_id ?? latest.resumeThreadId
  if (!target?.trim()) return
  for (let index = at; index >= 0; index--) {
    const attempt = ticket.assignments[index]!, native = attempt.native
    if (!native || native.exit_unknown || native.runtime !== runtime.runtime || native.configuration_hash !== runtime.configuration_hash ||
      !['blocked', 'failed'].includes(attempt.report?.state ?? '') || native.requests?.some(r => r.state === 'pending')) return
    if (native.thread_id !== undefined) {
      if (native.thread_id === target && (attempt.resumeThreadId === undefined
        ? !native.resumption || native.resumption === 'fresh'
        : attempt.resumeThreadId === target && native.resumption === 'confirmed')) return target
      return
    }
    if (attempt.resumeThreadId !== target || native.resumption !== 'unconfirmed' || native.turn_id !== undefined ||
      native.late_receipt || native.session_action || native.requests?.length) return
    const proof = inspect(attempt.id), audit = proof?.audit
    if (proof?.submission !== 'not_sent' || !proof.tool_records_complete || proof.side_effects !== 'none' ||
      (native.diagnostic?.phase === 'handoff' && native.last_activity) ||
      !audit || audit.readonly !== 0 || audit.local !== 0 || audit.unknown !== 0 || audit.pending !== 0 || audit.verified_files !== 0) return
  }
}

/** A missing session is asserted by the runtime during a specific, unsent load.
 * A timeout, missing host record, or unrelated unconfirmed attempt is insufficient. */
function failedLoadThread(ticket: Ticket, inspect: (id: string) => NativeRecovery | undefined, at: number) {
  const source = ticket.assignments[at]
  if (!source?.resumeThreadId || source.freshAfter || source.native?.thread_id !== undefined ||
    source.native?.state !== 'interrupted' || inspect(source.id)?.session_unavailable !== true) return
  return explicitResumeThread(ticket, inspect, at)
}

export function freshResumeThread(ticket: Ticket, inspect: (id: string) => NativeRecovery | undefined, at = ticket.assignments.length - 1) {
  const thread = failedLoadThread(ticket, inspect, at)
  if (!thread || replayProof(ticket, inspect, at)?.thread !== thread) return
  // A newer verified edit can supersede a file receipt. It cannot establish
  // whether an earlier unverified command finished or caused an external change.
  for (let index = at - 1; index >= 0; index--) {
    const attempt = ticket.assignments[index]!
    if (attempt.report?.state === 'ready') break
    const proof = inspect(attempt.id), audit = proof?.audit
    if (!attempt.native || attempt.native.exit_unknown || attempt.native.requests?.some(request => request.state === 'pending') ||
        !proof?.tool_records_complete || !audit || audit.pending !== 0 || audit.unknown !== 0 ||
        proof.submission === 'starting' || proof.submission === 'sending' ||
        (proof.side_effects === 'local_verifiable' ? !(audit.local > 0 && audit.verified_files > 0)
          : proof.side_effects !== 'none' || audit.local !== 0)) return
  }
  return thread
}

/** A read-only continuation, like an unsent startup, does not supersede the
 * previous write proof. Recheck it without replacing the current retry audit. */
export function replayProof(ticket: Ticket, inspect: (id: string) => NativeRecovery | undefined, at = ticket.assignments.length - 1) {
  const latest = ticket.assignments[at], audit = latest && inspect(latest.id)
  // An owner's review covers one attempt on the same thread. It cannot
  // become proof for automated retries, rework or switching to a new thread.
  if (!latest?.native || !audit || latest.resumeReviewToken && ['blocked', 'failed'].includes(latest.report?.state ?? '')) return
  const thread = isApiRuntime(latest.native.runtime) ? undefined :
    audit.submission === 'not_sent' && latest.resumeThreadId ? latest.resumeThreadId : latest.native.thread_id
  // Unconfirmed automatic retries need the same verified source as explicit
  // recovery in addition to the complete replay audit below.
  if (latest.resumeThreadId && (!thread || thread !== explicitResumeThread(ticket, inspect, at))) return
  let sourceThread = thread
  for (let index = at; index >= 0; index--) {
    const attempt = ticket.assignments[index]!, native = attempt.native
    const proof = index === at ? audit : inspect(attempt.id)
    if (!native || native.exit_unknown || native.requests?.some(request => request.state === 'pending') ||
      !proof?.tool_records_complete || proof.audit?.pending || proof.audit?.unknown ||
      !['none', 'local_verifiable'].includes(proof.side_effects) ||
      proof.submission === 'sending' || proof.submission === 'starting') return
    if (proof.side_effects === 'local_verifiable' && (!sourceThread?.trim() || native.thread_id !== sourceThread ||
      isApiRuntime(native.runtime) || (attempt.resumeThreadId &&
        (native.thread_id !== attempt.resumeThreadId || native.resumption !== 'confirmed')))) return
    // A fresh read-only turn did not supersede the former thread's file receipts.
    // A later verified edit instead carries those receipts in its merged proof.
    if (attempt.freshAfter) {
      const previous = ticket.assignments[index - 1]
      if (previous?.id !== attempt.freshAfter || attempt.resumeThreadId || !sourceThread ||
        native.thread_id !== sourceThread || native.resumption !== 'fresh' ||
        native.configuration_hash !== previous.native?.configuration_hash || native.runtime !== previous.native.runtime) return
      const original = failedLoadThread(ticket, inspect, index - 1)
      if (!original || sourceThread === original) return
      if (proof.side_effects === 'local_verifiable') break
      sourceThread = original
      continue
    }
    if (proof.side_effects === 'local_verifiable' || !attempt.resumeThreadId || !index ||
      ticket.assignments[index - 1]?.report?.state === 'ready') break
    if (attempt.resumeThreadId !== sourceThread || proof.submission !== 'not_sent' &&
      (native.resumption !== 'confirmed' || native.thread_id !== sourceThread)) return
  }
  return { audit, thread }
}

export function stalled(ticket: Ticket) {
  return !ticket.ended && ['blocked', 'failed'].includes(ticket.assignments.at(-1)?.report?.state ?? '')
}

/** A worker returned a structured blocker. This ends its turn, not its ticket.
 * The report can receive a new instruction. It never authorizes retrying the
 * prior operation or claiming a delivery, even if the file observer is partial.
 * Older hosts also saved these reports as native.failed + worker_report. */
export function reportedBlock(ticket: Ticket, inspect: (id: string) => NativeRecovery | undefined,
  at = ticket.assignments.length - 1) {
  const a = ticket.assignments[at], native = a?.native
  if (!ticket.cluster || ticket.cluster.supplement || ticket.cluster.role === 'verifier' ||
    !a || a.deferred || a.resumeReviewToken || a.report?.state !== 'blocked' ||
    native?.state !== 'failed' || native.diagnostic?.phase !== 'report' || native.diagnostic.code !== 'worker_report' ||
    native.exit_unknown || native.late_receipt || native.requests?.some(r => r.state === 'pending') ||
    !native.thread_id?.trim() || !native.turn_id?.trim() ||
    (a.resumeThreadId && (native.thread_id !== a.resumeThreadId || native.resumption !== 'confirmed'))) return
  const receipt = inspect(a.id)
  if (!receipt?.tool_records_complete || !receipt.audit || receipt.audit.pending !== 0 ||
    (!receipt.worker_report && receipt.error_class !== 'unknown') || receipt.session_unavailable || receipt.binding_refusal ||
    (receipt.submission !== undefined && receipt.submission !== 'accepted')) return
  return { assignment: a.id, thread: isApiRuntime(native.runtime) ? undefined : native.thread_id }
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

function matches(plan: PlanRevision, ticket: Ticket, id: string) {
  return ticket.cluster?.taskGroupId === plan.task_group_id && ticket.cluster.stepId === id &&
    (ticket.cluster.planHash === plan.hash || plan.inherited_tickets?.[id] === ticket.id)
}

export function hold(plan: PlanRevision, ticket: Ticket, kind: BlockedWorkItem['kind'], reason: string,
  affected?: PlanStep): BlockedWorkItem {
  const step = ticket.cluster!.supplement?.step ?? plan.steps.find(s => s.id === ticket.cluster!.stepId)!
  const affected_steps = plan.steps.filter(s => affected
    ? s.id === affected.id || upstream(plan, s).has(affected.id) : upstream(plan, s).has(step.id)).map(s => s.id)
  const diagnostic = kind === 'worker' ? ticket.assignments.at(-1)?.native?.diagnostic : undefined
  return { kind, ...(diagnostic && { diagnostic }), ticket_id: ticket.id, assignment_id: ticket.assignments.at(-1)?.id, step_id: step.id, reason, affected_steps,
    paths: [...new Set([...(step.input_files ?? []).map(f => f.path), ...step.write_paths ?? step.output_files ?? []])],
    resume_when: diagnostic?.resume_when ?? (kind === 'acceptance' ? '所依赖的独立验收记录有效且满足已批准条件。'
      : kind === 'preflight' ? '修复执行环境并重新核对授权后恢复。' : '查清影响及已有操作，获准恢复并完成当前工作项。') }
}

/** Rebuilt at dispatch and at launch. A pending dependency never becomes authorization by itself. */
export function readiness(group: TaskGroup, plan: PlanRevision, tickets: Ticket[], delivery: TaskDelivery, target: Ticket, refresh = true) {
  const step = target.cluster!.supplement?.step ?? plan.steps.find(s => s.id === target.cluster!.stepId)!
  const holds: BlockedWorkItem[] = []
  // A watcher notification can be delayed or lost while waiting for an execution slot.
  const current = target.assignments.at(-1)
  if (refresh && !target.cluster?.supplement && (!current?.native || current.native.state === 'starting') &&
    (step.requires_acceptance?.length || step.depends_on.some(id => independentVerification(plan.steps.find(s => s.id === id)))))
    delivery.refresh(group.id)
  let pending = false
  for (const id of step.depends_on) {
    const source = tickets.find(t => matches(plan, t, id))
    if (source?.ended?.outcome !== 'completed' || group.pending_inputs?.includes(source.id)) { pending = true; continue }
    // depends_on orders execution. Only explicit requires_acceptance binds a named result.
  }
  if (!target.cluster?.supplement && step.requires_acceptance?.length) {
    // Attribute each requirement to its own reviewer. A shared successor may
    // depend on both an accepted stage and a stage that hasn't started yet.
    const unmatched = new Set(step.requires_acceptance)
    for (const review of plan.steps) {
      const required = review.acceptance_items?.map(i => i.id).filter(id => step.requires_acceptance!.includes(id))
      if (!required?.length) continue
      for (const id of required) unmatched.delete(id)
      const source = tickets.find(t => matches(plan, t, review.id))
      if (source?.ended?.outcome !== 'completed' || group.pending_inputs?.includes(source.id)) { pending = true; continue }
      if (holds.some(item => item.ticket_id === source.id)) continue
      const reason = delivery.requirementsBlocker(group, { ...step, requires_acceptance: required })
      if (reason) holds.push(hold(plan, source, 'acceptance', reason, step))
    }
    if (unmatched.size) pending = true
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
