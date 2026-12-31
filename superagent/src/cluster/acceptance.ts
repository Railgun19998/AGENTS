/** One evaluation for scheduling, final delivery, and both views. Never mutate reported facts. */
import type { Repositories } from '../core/ports.ts'
import type { Ticket } from '../core/model.ts'
import { currentEvidence, currentTicket } from './continuity.ts'
import { independentVerification, type TaskGroup, type PlanStep } from './model.ts'
import { normalizeFilePath } from './file-storage.ts'
import { digest } from './engine.ts'
import { reviewedHandoff, stillReviewed } from './receipt-review.ts'
import { verifiedRevision, workspaceObservations } from './delivery-model.ts'
import type { DeliveryArtifact, DeliveryCheck, EvidenceSource, ScenarioResult, StageConclusion, TaskDeliveryState, VerificationReceipt, VerificationIncident } from './delivery-model.ts'

/** A recorded partial result never completes a ticket. Recheck its real host receipt
 * before advising repair or letting a later completed reviewer retain a check. */
export function verifiedPartial(ticket: Ticket, receipt?: VerificationReceipt) {
  if (!receipt || receipt.review_reason || !receipt.report_state || receipt.report_state === 'ready'
    || receipt.ticket_id !== ticket.id || receipt.plan_hash !== ticket.cluster?.planHash) return false
  const attempt = ticket.assignments.find(a => a.id === receipt.assignment_id)
  return attempt?.report?.state === receipt.report_state && attempt.native?.state === 'failed' && !attempt.native.exit_unknown &&
    !!attempt.native.turn_id && !!attempt.native.thread_id && !attempt.native.requests?.some(r => r.state === 'pending')
}

/** Rebind only the required test target. Check and scenario IDs never migrate to replacement bytes. */
export function currentTarget(id: string, step: PlanStep, state: TaskDeliveryState, files: DeliveryArtifact[]) {
  if (step.reuse_artifact_ids?.includes(id) || files.some(f => f.id === id)) return id
  const old = state.artifacts.find(f => f.id === id)
  if (!old?.source_key) return id
  let target = old
  for (const version of state.artifacts) {
    if (version.replaces === target.id && (version.ticket_id === target.ticket_id ||
      state.previous_tickets?.[version.ticket_id] === target.ticket_id) ||
      version.path && version.path === target.path && version.revision > target.revision &&
      state[verifiedRevision]?.(version) === target.id) target = version
  }
  if (target !== old && files.some(file => file.id === target.id)) return target.id
  // Pre-link revisions still have a stable ticket, plan and logical output, never a path alone.
  return files.find(f => f.source_key === old.source_key && f.plan_hash === old.plan_hash &&
    f.ticket_id === old.ticket_id && f.revision > old.revision)?.id ?? id
}

type Handoff = NonNullable<VerificationReceipt['supplement_for']>

/** An omitted scenario can predate the handoff being supplemented. Earlier
 * attempts may supply counterexamples only, with their own terminal receipt. */
function earlierReview(ticket: Ticket | undefined, handoff: Handoff, receipt: VerificationReceipt) {
  if (!ticket || ticket.id !== handoff.ticket_id || ticket.ended?.outcome !== 'completed' ||
    ticket.assignments.at(-1)?.id !== handoff.assignment_id || receipt.ticket_id !== ticket.id ||
    receipt.plan_hash !== ticket.cluster?.planHash || receipt.review_reason || receipt.supplement_for) return false
  const attempt = ticket.assignments.find(a => a.id === receipt.assignment_id)
  if (attempt?.state !== 'ended') return false
  if (receipt.report_state !== 'ready') return verifiedPartial(ticket, receipt)
  return attempt.report?.state === 'ready' && attempt.native?.state === 'completed' && !attempt.native.exit_unknown &&
    !!attempt.native.turn_id && !!attempt.native.thread_id && !attempt.native.requests?.some(r => r.state === 'pending')
}

// A reviewed historical failure remains a counterexample. This exception
// applies only to negative findings and cannot make an old pass eligible.
function retainedFailure(state: TaskDeliveryState, receipt: VerificationReceipt) {
  const row = state.evidence_reviews?.findLast(r => r.receipt_id === receipt.id)
  return row && row.outcome !== 'blocked' && row.assignment_id === receipt.assignment_id &&
    row.ticket_id === receipt.ticket_id && row.receipt_digest === digest(receipt)
}
function recordedInputs(state: TaskDeliveryState, receipt: VerificationReceipt, item: EvidenceSource, ids: string[], strict: boolean) {
  return receipt.ticket_id === item.ticket_id && receipt.agent_id === item.agent_id &&
    receipt.plan_hash === item.plan_hash && (!item.review_reason || retainedFailure(state, receipt)) && ids.every(id =>
      receipt.inputs.some(i => i.artifact_id === id && (!strict || state.artifacts.some(a =>
        a.id === id && a.ticket_id === i.ticket_id && a.assignment_id === i.assignment_id &&
        a.plan_hash === i.plan_hash && a.revision === i.revision && a.sha256 === i.sha256))))
}

/** Preserve counterexamples, never prior passes, across a change of reviewer. Only
 * the same reviewed step and its actual frozen inputs are in scope for a new member. */
export function previousFailures(state: TaskDeliveryState, ticketId: string, step: PlanStep,
  files: DeliveryArtifact[], inputs: string[], predecessors: string[] = [],
  supplement?: Handoff, source?: Ticket) {
  const prior = new Set<string>(predecessors)
  // The supplement is a separate ticket. Its authority is the exact completed
  // handoff, including unresolved counterexamples inherited by that handoff.
  const origin = supplement?.ticket_id ?? ticketId
  if (supplement) prior.add(origin)
  let cursor = state.previous_tickets?.[origin]
  while (cursor && !prior.has(cursor) && cursor !== ticketId) {
    prior.add(cursor)
    cursor = state.previous_tickets?.[cursor]
  }
  // A defect found in a supplement stays a counterexample for the original
  // verifier, even after its replacement assignment retires the old receipt.
  for (const r of state.receipts ?? []) if (r.supplement_for &&
    r.ticket_id !== ticketId && (r.supplement_for.ticket_id === origin || prior.has(r.supplement_for.ticket_id))) prior.add(r.ticket_id)
  if (!prior.size) return { checks: [], scenarios: [] }
  const original = supplement && state.receipts?.find(r => r.ticket_id === origin && r.assignment_id === supplement.assignment_id)
  const receipts = new Map(state.receipts?.filter(r => prior.has(r.ticket_id) && (!r.review_reason || retainedFailure(state, r)) &&
    (!supplement || r.ticket_id !== origin || r.assignment_id === supplement.assignment_id ||
      r.agent_id === original?.agent_id && earlierReview(source, supplement, r)))
    .map(r => [r.assignment_id, r]))
  const covered = (item: EvidenceSource, ids: string[]) => {
    const receipt = receipts.get(item.assignment_id)
    return !!receipt && recordedInputs(state, receipt, item, ids, !!supplement) &&
      ids.every(id => inputs.includes(currentTarget(id, step, state, files)))
  }
  const complete = new Set(state.receipts?.filter(r => (receipts.has(r.assignment_id) || r.ticket_id === ticketId) &&
    !r.review_reason && r.report_state === 'ready').map(r => r.assignment_id))
  const resolved = new Set([...state.checks, ...state.scenarios ?? []].flatMap(row => row.status === 'passed' &&
    complete.has(row.assignment_id) && !row.review_reason ? row.resolves ?? [] : []))
  return {
    checks: state.checks.filter(c => c.status === 'failed' && !resolved.has(c.id) && covered(c, [c.artifact_id])),
    scenarios: (state.scenarios ?? []).filter(s => s.status === 'failed' && !resolved.has(s.id) &&
      step.acceptance_items?.some(item => item.id === s.item_id) && covered(s, s.artifact_ids)),
  }
}

/** A supplemental observation belongs to one original handoff, not every verifier in the task. */
export function supplementalIncident(source: Ticket | undefined, origin: Ticket, original: VerificationReceipt,
  receipt: VerificationReceipt | undefined, incident: VerificationIncident) {
  const link = source?.cluster?.supplement, attempt = source?.assignments.at(-1)
  if (!receipt || !link || source?.ended?.outcome !== 'completed' || attempt?.id !== incident.assignment_id ||
    attempt.report?.state !== 'ready' || attempt.native?.state !== 'completed' || attempt.native.exit_unknown ||
    attempt.native.requests?.some(r => r.state === 'pending') || receipt.report_state !== 'ready' || receipt.review_reason ||
    source.id !== incident.ticket_id || receipt.ticket_id !== source.id || receipt.assignment_id !== attempt.id || receipt.agent_id !== incident.agent_id ||
    receipt.plan_hash !== source.cluster?.planHash || receipt.plan_hash !== incident.plan_hash || link.binding.configuration.agent.id !== receipt.agent_id ||
    source.cluster.taskGroupId !== origin.cluster?.taskGroupId || origin.id !== original.ticket_id ||
    link.step.depends_on.length !== 1 || link.step.depends_on[0] !== origin.cluster.stepId) return false
  for (const handoff of [receipt.supplement_for, link.round])
    if (handoff && (handoff.ticket_id !== original.ticket_id || handoff.assignment_id !== original.assignment_id)) return false
  // Before round IDs existed only one original attempt, one declared dependency
  // and a matching frozen target set can disambiguate the handoff.
  if (!receipt.supplement_for && !link.round &&
    (origin.assignments.length !== 1 || origin.assignments[0]?.id !== original.assignment_id ||
      link.target_ids?.length !== original.inputs.length || original.inputs.some(i => !link.target_ids!.includes(i.artifact_id)))) return false
  const sameInputs = (inputs: VerificationReceipt['inputs']) => inputs.length === receipt.inputs.length &&
    inputs.every(i => receipt.inputs.some(other => i.artifact_id === other.artifact_id && digest(i) === digest(other)))
  return sameInputs(original.inputs) && (!link.round || sameInputs(link.round.inputs))
}

export function evaluateAcceptance(repo: Repositories, group: TaskGroup, state: TaskDeliveryState, files: DeliveryArtifact[]) {
  const plan = repo.cluster!.plans.get(group.plan_id!)!
  const envelope = group.envelope_id ? repo.cluster!.envelopes.get(group.envelope_id) : undefined
  const byId = new Map(files.map(file => [file.id, file]))
  const reviewers = new Map(group.ticket_ids.flatMap(id => {
    const ticket = repo.tickets.get(id), link = ticket?.cluster
    if (!link || !currentTicket(group, plan.hash, ticket)) return []
    const step = link.supplement?.step ?? plan.steps.find(s => s.id === link.stepId)
    if (!step || !independentVerification(step)) return []
    const agent = (link.supplement?.binding ?? envelope?.bindings?.find(b => b.step_id === step.id))?.configuration.agent
    return [[id, { step, ticket, agent, supplemental: !!link.supplement, round: link.supplement?.round }] as const]
  }))
  const byAssignment = new Map(state.receipts?.map(r => [r.assignment_id, r]))
  const confirmed = new Map<string, boolean>()
  const reviewed = (r: VerificationReceipt) => {
    const review = reviewedHandoff(state, group, r)
    if (!review) return
    if (!confirmed.has(review.id)) confirmed.set(review.id, stillReviewed(repo, group, review))
    return confirmed.get(review.id) ? review.id : undefined
  }
  const eligible = (record: EvidenceSource, previous = false, failure = false, handoffOnly = false): boolean => {
    const reviewer = reviewers.get(record.ticket_id)
    if (!reviewer || !handoffOnly && record.review_reason || record.plan_hash !== reviewer.ticket.cluster.planHash || reviewer.agent?.role !== 'verifier'
      || reviewer.agent.id !== record.agent_id) return false
    const attempts = reviewer.ticket.assignments
    const receipt = byAssignment.get(record.assignment_id)
    if (reviewer.round) {
      const round = reviewer.round, origin = reviewers.get(round.ticket_id)
      const original = byAssignment.get(round.assignment_id)
      if (!origin || origin.supplemental || origin.step.id !== round.step_id ||
        !original || original.ticket_id !== round.ticket_id ||
        (round.review_id ? reviewed(original) !== round.review_id || !eligible(original, false, false, true)
          : !eligible(original)) ||
        receipt?.supplement_for?.ticket_id !== round.ticket_id || receipt.supplement_for.assignment_id !== round.assignment_id ||
        receipt.inputs.length !== round.inputs.length || original.inputs.length !== round.inputs.length ||
        round.inputs.some(i => !receipt.inputs.some(r => r.artifact_id === i.artifact_id && r.revision === i.revision &&
          r.sha256 === i.sha256 && r.ticket_id === i.ticket_id && r.assignment_id === i.assignment_id && r.plan_hash === i.plan_hash)))
        return false
      // Recheck links on every read. A later handoff cannot stand in for
      // the actual failed attempt, even if both belonged to the same ticket.
      for (const id of record.resolves ?? []) {
        const old = state.checks.find(c => c.id === id) ?? state.scenarios?.find(s => s.id === id)
        if (!old || old.status !== 'failed') return false
        const failedReceipt = byAssignment.get(old.assignment_id)
        if (!failedReceipt || failedReceipt.review_reason && !retainedFailure(state, failedReceipt) || !recordedInputs(state, failedReceipt, old,
            'artifact_id' in old ? [old.artifact_id] : old.artifact_ids, true) ||
          old.ticket_id === round.ticket_id && old.assignment_id !== round.assignment_id &&
            (old.agent_id !== original.agent_id || !earlierReview(origin.ticket, round, failedReceipt))) return false
      }
    }
    if (receipt && (!handoffOnly && receipt.review_reason || receipt.ticket_id !== record.ticket_id ||
      receipt.agent_id !== record.agent_id || receipt.plan_hash !== record.plan_hash)) return false
    if (receipt?.report_state === 'ready') {
      const attempt = attempts.find(a => a.id === record.assignment_id)
      if (attempt?.report?.state !== 'ready' || attempt.native?.state !== 'completed' || attempt.native.exit_unknown ||
        !attempt.native.turn_id || !attempt.native.thread_id || attempt.native.requests?.some(r => r.state === 'pending')) return false
    }
    if (reviewer.ticket.ended?.outcome !== 'completed') return failure && !reviewer.ticket.ended
      && attempts.at(-1)?.id === record.assignment_id && verifiedPartial(reviewer.ticket, receipt)
    return attempts.at(-1)?.id === record.assignment_id || previous && attempts.some(a =>
      a.id === record.assignment_id && a.state === 'ended' && (a.report?.state === 'ready' || verifiedPartial(reviewer.ticket, receipt)))
  }
  const receipts = (state.receipts ?? []).filter(item => eligible(item))
  const workspace = workspaceObservations(receipts)
  const explained = new Set(workspace.flatMap(row => row.resolves))
  const workspaceFailures = workspace.filter(row => row.status === 'failed' && !explained.has(row.id))
  // A quarantined receipt supplies only the input binding, never a passing result.
  const retained = new Set(receipts.flatMap(item => item.retained_check_ids ?? []))
  const usable = (id: string, record: EvidenceSource) => {
    const file = byId.get(id)
    if (!file) return false
    const receipt = byAssignment.get(record.assignment_id)
    if (receipt && !receipt.inputs.some(input => input.artifact_id === id && input.assignment_id === file.assignment_id &&
      input.ticket_id === file.ticket_id && input.plan_hash === file.plan_hash && input.revision === file.revision &&
      input.sha256 === file.sha256)) return false
    return file.agent_id !== record.agent_id && file.ticket_id !== record.ticket_id &&
      file.file?.invalidated_at === undefined && !['dirty', 'missing', 'checking'].includes(file.file?.state ?? '')
  }
  const eligibleChecks = state.checks.filter(c => eligible(c, retained.has(c.id) || c.status === 'failed', c.status === 'failed') &&
    usable(c.artifact_id, c) && byId.get(c.artifact_id)?.sha256 === c.sha256)
  const resolved = new Set(eligibleChecks.flatMap(c => c.status === 'passed' ? c.resolves ?? [] : []))
  const valid = eligibleChecks.filter(c => !resolved.has(c.id))
  const supplemental = (record: EvidenceSource) => reviewers.get(record.ticket_id)?.supplemental
  const selected = files.flatMap(file => {
    const byReviewer = new Map<string, DeliveryCheck>()
    for (const item of valid) {
      if (item.artifact_id !== file.id || byReviewer.get(item.ticket_id)?.status === 'failed') continue
      const round = reviewers.get(item.ticket_id)?.round
      // A joint experiment also gets already-checked inputs. Extra observations
      // cannot replace their accepted checks. A fresh failure always blocks.
      if (round && item.status !== 'failed' && !round.missing_checks.includes(file.id)) continue
      byReviewer.set(item.ticket_id, item)
    }
    const rows = [...byReviewer.values()]
    return rows.filter(row => row.status === 'passed' || row.status === 'failed' ||
      !rows.some(other => {
        if (other.status !== 'passed' || !supplemental(other)) return false
        const round = reviewers.get(other.ticket_id)?.round
        return !round || round.ticket_id === row.ticket_id && round.missing_checks.includes(file.id)
      }))
  })
  const incidents = (state.incidents ?? []).filter(i => currentEvidence(group, plan.hash, i) && i.kind === 'unresolved'
    && !receipts.some(r => {
      const round = reviewers.get(r.ticket_id)?.round
      if (!round?.incident_ids.includes(i.id) || !r.incident_reviews?.some(review => review.incident_id === i.id)) return false
      if (!round.incident_review) return i.ticket_id === round.ticket_id
      const origin = reviewers.get(round.ticket_id), original = byAssignment.get(round.assignment_id)
      return !!origin && !!original && supplementalIncident(reviewers.get(i.ticket_id)?.ticket, origin.ticket, original,
        byAssignment.get(i.assignment_id), i) && round.inputs.every(input =>
        valid.some(c => c.assignment_id === r.assignment_id && c.artifact_id === input.artifact_id && c.status === 'passed'))
    }))
  // A joint scenario remains usable only if *every* participating check was explicitly
  // retained from that same experiment. One changed member requires a fresh joint test.
  const covers = (item: ScenarioResult) => item.status === 'passed' && item.artifact_ids.every(id =>
    valid.some(c => c.assignment_id === item.assignment_id && c.artifact_id === id && retained.has(c.id)))
  const eligibleScenarios = (state.scenarios ?? []).filter(item => eligible(item, item.status === 'failed' || covers(item), item.status === 'failed')
    && item.artifact_ids.every(id => usable(id, item)))
  const retested = new Set(eligibleScenarios.flatMap(s => s.status === 'passed' ? s.resolves ?? [] : []))
  const scenarios = eligibleScenarios.filter(s => !retested.has(s.id))
  const replaced = new Set(receipts.flatMap(r => {
    const round = reviewers.get(r.ticket_id)?.round
    if (!round?.review_id || round.incident_review || r.report_state !== 'ready') return []
    const items = reviewers.get(round.ticket_id)?.step.acceptance_items ?? []
    if (round.inputs.some(input => !valid.some(c => c.assignment_id === r.assignment_id && c.artifact_id === input.artifact_id &&
      (c.status === 'passed' || c.status === 'failed'))) ||
      items.some(item => !scenarios.some(s => s.assignment_id === r.assignment_id && s.item_id === item.id &&
        (s.status === 'passed' || s.status === 'failed')))) return []
    return [round.assignment_id]
  }))
  const stages: StageConclusion[] = [], failures: ScenarioResult[] = []
  for (const [ticket_id, { ticket, step, supplemental: extra }] of reviewers) {
    // Preserve the work item's interrupted state even when its defect is actionable.
    const partial = ticket.ended?.outcome !== 'completed'
    const receipt = byAssignment.get(ticket.assignments.at(-1)?.id ?? '')
    if (extra || partial && !receipt) continue
    const own = (record: EvidenceSource) => {
      if (record.ticket_id === ticket_id) return true
      const supplement = reviewers.get(record.ticket_id)
      return supplement?.supplemental && (!supplement.round || supplement.round.ticket_id === ticket_id &&
        supplement.round.assignment_id === receipt?.assignment_id)
    }
    // Bind to what was actually handed off. Other branches may have finished since then.
    const target = (id: string) => currentTarget(id, step, state, files)
    const inputIds = receipt?.inputs.map(item => target(item.artifact_id)) ??
      state.checks.filter(c => c.ticket_id === ticket_id && currentEvidence(group, plan.hash, c)).map(c => target(c.artifact_id))
    if (!receipt) {
      // Historical tickets have no frozen input receipt. Missing declared inputs must still block.
      for (const input of step.input_files ?? []) {
        const path = normalizeFilePath(input.path).toLowerCase()
        const file = files.find(f => currentEvidence(group, plan.hash, f) && f.path?.toLowerCase() === path &&
          repo.tickets.get(f.ticket_id)?.cluster?.stepId === input.from_step)
        inputIds.push(file?.id ?? input.from_step + '/' + path)
      }
      inputIds.push(...step.reuse_artifact_ids ?? [])
      for (const f of files) if (currentEvidence(group, plan.hash, f) && f.source_key === 'report:' + f.ticket_id &&
        step.depends_on.includes(repo.tickets.get(f.ticket_id)?.cluster?.stepId ?? '')) inputIds.push(f.id)
    }
    const checks = selected.filter(c => inputIds.includes(c.artifact_id) && own(c))
    const previous = previousFailures(state, ticket_id, step, files, inputIds, group.recovery_sources?.[ticket_id])
    // Once the producer replaces bytes the previous failure no longer targets a
    // candidate. Keep it as an unresolved counterexample until the actual retest.
    const superseded = (record: EvidenceSource, ids: string[]) =>
      record.ticket_id === ticket_id && !record.review_reason && ids.some(id => !byId.has(id)) &&
      ids.every(id => inputIds.includes(target(id))) && !byAssignment.get(record.assignment_id)?.review_reason
    const failedPaths = workspaceFailures.filter(row => own(row.receipt))
    const unresolved = [
      ...failedPaths,
      ...previous.checks.filter(c => !resolved.has(c.id)),
      ...previous.scenarios.filter(s => !retested.has(s.id)),
      ...state.checks.filter(c => c.status === 'failed' && !resolved.has(c.id) && superseded(c, [c.artifact_id])),
      ...(state.scenarios ?? []).filter(s => s.status === 'failed' && !retested.has(s.id) && superseded(s, s.artifact_ids)),
    ]
    const missing = inputIds.filter(id => !checks.some(c => c.artifact_id === id && c.status === 'passed'))
    const affected = new Set(missing.map(id => state.artifacts.find(f => f.id === id)?.name ?? id))
    let failed = unresolved.length > 0 || checks.some(c => c.status === 'failed')
    const pendingReview = receipt?.review_reason && !replaced.has(receipt.assignment_id) ? receipt.review_reason : undefined
    let blocked = partial || !!pendingReview || !inputIds.length || !!missing.length || checks.some(c => c.status !== 'passed')
    const gaps: StageConclusion['gaps'] = [], scenario_ids: string[] = []
    for (const row of failedPaths) {
      affected.add(row.path)
      gaps.push({ item_id: row.id, outcome: row.path, reason: '需独立复核并说明如何解决原失败，涉及 ' + row.path })
    }
    for (const item of step.acceptance_items ?? []) {
      const facts = scenarios.filter(s => s.item_id === item.id && own(s)
        && s.artifact_ids.length > 0 && s.artifact_ids.every(id => inputIds.includes(id)))
      const fact = facts.find(s => s.status === 'failed') ?? facts.at(-1)
      if (fact) scenario_ids.push(fact.id)
      const environment = !item.required_environment || item.required_environment === fact?.environment
        || item.required_environment === 'real' && fact?.environment === 'device'
      const unresolvedItem = unresolved.some(s => 'item_id' in s && s.item_id === item.id)
      if (fact?.status === 'passed' && environment && !unresolvedItem) continue
      const reason = fact?.status === 'failed' ? fact.actual : unresolvedItem ? '历史失败场景尚未取得有效复验依据' : !fact ? '缺少独立实测记录' : !environment
        ? item.required_environment === 'device' ? '仍需真机实测' : '仍需真实环境实测' : fact.actual
      gaps.push({ item_id: item.id, outcome: item.outcome, reason, ...fact?.status === 'failed' ? {} : item.defer })
      if (fact?.status === 'failed') { failed = true; failures.push(fact) }
      if (!item.defer) blocked = true
      affected.add(item.outcome)
    }
    for (const incident of incidents) if (incident.affected_ids?.some(id => inputIds.includes(target(id)))) {
      blocked = true
      affected.add(incident.path)
    }
    const conclusion = failed ? 'failed' : blocked ? 'blocked' : gaps.length ? 'conditional' : 'passed'
    const reason = unresolved.length ? '有历史失败记录尚无对应复验依据' :
      failed ? '独立实测发现问题' : pendingReview ?? (blocked ? '部分检查未通过或缺少当前版本证据' :
      gaps.length ? '存在计划中列明的后补场景' : '本次记录覆盖了所列检查')
    const next = '由总控结合报告和用户要求决定'
    stages.push({ step_id: step.id, title: step.title, ticket_id, conclusion, reason, next, gaps,
      ...(unresolved.length && { unresolved_failure_ids: unresolved.map(item => item.id) }),
      affected: [...affected], check_ids: checks.map(c => c.id), scenario_ids })
  }
  return { stages, selected, valid, incidents, failures, scenarios, replaced }
}
