/** Native history is a source of context only. Rebind it through a host-owned step/attempt relation. */
import type { Repositories } from '../core/ports.ts'
import { normalizeFilePath } from './file-storage.ts'
import { recordedInputs, receivedVersion, revisionParent } from './delivery.ts'
import type { Store } from '../app/store.ts'
import type { Assignment, Ticket } from '../core/model.ts'
import { currentEvidence, currentTicket, sameWorkItem, ticketPlan } from './continuity.ts'
import { reportedBlock } from './branch-scheduling.ts'
import { digest } from './engine.ts'
import { independentVerification, isApiRuntime, writePaths, type ExecutionEnvelope, type PlanRevision, type PlanStep, type TaskGroup } from './model.ts'
import { executionBoundary, sameWorkerScope } from './plan-revision.ts'
import { verificationRound } from './verification-round.ts'
import { hashInputs, integrationHead } from './workspace-integration.ts'
import { reportReviewProof } from './workspace-reports.ts'
import { loadWorkspace } from './workspace-store.ts'

type Execution = NonNullable<NonNullable<Assignment['native']>['execution']>

export function workerExecution(group: TaskGroup, envelope: ExecutionEnvelope, step: PlanStep): Execution {
  const { owner, project_id, memory_boundary } = group
  const { working_directory, environment, tools, permission_mode, network_access, external_data } = envelope
  const native_delegation = envelope.bindings?.find(b => b.step_id === step.id)?.native_delegation
  const { id, role, depends_on, references, reuse_artifact_ids, reference_artifact_ids, input_files, output_files } = step
  return { plan_id: group.plan_id!, envelope_id: envelope.id, grant_id: group.grant_id!,
    effective_plan: memory_boundary === undefined ? undefined : envelope.plan_hash,
    visibility: digest({ ...(envelope.workspace_mode && { workspace_mode: envelope.workspace_mode }),
      ...(envelope.workspace_inputs && { workspace_inputs: envelope.workspace_inputs }),
      ...(envelope.workspace_policy && { workspace_policy: envelope.workspace_policy }),
      ...(envelope.workspace_git_native && { workspace_git_native: true }),
      ...(envelope.verification_reports && { verification_reports: true }),
      ...(envelope.workspace_access && { workspace_access: envelope.workspace_access }), owner, project_id, memory_boundary, working_directory, environment, tools, permission_mode, network_access, external_data, native_delegation,
      id, role, exclusive_resources: step.exclusive_resources, depends_on, references, reuse_artifact_ids,
      reference_artifact_ids, input_files, output_files, write_paths: writePaths(step) }) }
}

/** A retained transcript cannot forget withdrawn sources. A planned edit is
 * provisional until the host can prove the exact handoff at dispatch. */
function historyIssue(store: Repositories, group: TaskGroup, before: PlanStep, step: PlanStep, source: Ticket, attempt: Assignment,
  plan: PlanRevision, preview = false) {
  if (before.role !== step.role || independentVerification(before) !== independentVerification(step))
    return '角色或独立验收身份已变化。'
  if (!sameWorkerScope(before, step)) return '写入范围或独占资源已变化。'
  if (!before.depends_on.every(id => step.depends_on.includes(id)) ||
      before.input_files === undefined && step.input_files !== undefined && before.depends_on.length ||
      before.references?.some(old => !step.references?.some(next => old.source_task_id === next.source_task_id &&
        old.source_ids.every(id => next.source_ids.includes(id))))) return '原依赖或历史资料访问权限已撤销。'
  const state = store.cluster!.deliveries.get(group.id)
  const files = state?.artifacts ?? []
  const producer = (id: string) => store.tickets.get(id)?.cluster?.stepId
  const ancestors = (ids: string[]) => {
    const allowed = new Set(ids)
    for (const id of allowed) {
      const file = files.find(f => f.id === id)
      if (file?.replaces) {
        const prior = files.find(f => f.id === file.replaces)
        if (prior && prior.revision < file.revision && (prior.ticket_id === file.ticket_id ||
            state?.previous_tickets?.[file.ticket_id] === prior.ticket_id)) allowed.add(prior.id)
      }
      if (!file?.file) continue
      const parent = revisionParent(store, group, files, file)
      if (parent) allowed.add(parent.id)
    }
    return allowed
  }
  const oldIds = [...before.reuse_artifact_ids ?? [], ...before.reference_artifact_ids ?? []]
  if (oldIds.length) {
    const allowed = ancestors([...step.reuse_artifact_ids ?? [], ...step.reference_artifact_ids ?? []])
    if (oldIds.some(id => !allowed.has(id))) return '原成果或参考版本已不在授权范围内。'
  }
  const key = (path: string) => normalizeFilePath(path).toLowerCase()
  let deferred = false, snapshot: ReturnType<typeof recordedInputs>
  for (const input of before.input_files ?? []) {
    const next = step.input_files?.find(i => key(i.path) === key(input.path))
    if (!next) return '原输入文件已撤销：' + input.path
    if (next.from_step === input.from_step) continue
    snapshot ??= recordedInputs(store, group, files, attempt)
    const old = snapshot?.filter(f => f.path?.toLowerCase() === key(input.path) && producer(f.ticket_id) === input.from_step)
    if (old?.length !== 1 || !receivedVersion(store, group, source, attempt, old[0]!, input.from_step))
      return '原输入快照或实际交接记录不完整：' + input.path
    const editor = plan.steps.find(s => s.id === next.from_step)
    if (preview && editor && !plan.inherited_tickets?.[editor.id] && !independentVerification(editor) &&
        editor.input_files?.some(i => key(i.path) === key(input.path) && i.from_step === input.from_step) &&
        editor.output_files?.some(path => key(path) === key(input.path))) {
      deferred = true
      continue
    }
    const latest = files.findLast(f => f.path?.toLowerCase() === key(input.path) && !state?.archived_artifact_ids?.includes(f.id))
    if (!latest || !currentEvidence(group, preview ? plan.changes!.base_hash : plan.hash, latest) ||
        producer(latest.ticket_id) !== next.from_step || !latest.file || latest.file.invalidated_at !== undefined || !['ready', 'verified'].includes(latest.file.state) ||
        !ancestors([latest.id]).has(old[0]!.id)) return '无法确认原文件到新来源的交接和修订关系：' + input.path
  }
  if (deferred) return '待上游登记修订版本，执行前须核实原文件交接和新版摘要。'
}

/** The preview and the actual dispatch check the same historical claims.
 * A retired grant identifies a past call and never authorizes a new one. */
function inspectHistory(store: Store, group: TaskGroup, plan: PlanRevision, envelope: ExecutionEnvelope, step: PlanStep,
  source: Ticket, attempt: Assignment, preview: boolean, question?: string) {
  const native = attempt.native, previous = native?.execution
  const pending = store.get<{ thread: string; question_id: string }>('native-peer-pending:' + attempt.id)
  const ownAnswer = question && pending?.question_id === question && pending.thread === native?.thread_id
  if (native?.exit_unknown || !ownAnswer && (pending || native?.requests?.some(r => r.state === 'pending')))
    return '原工作项或成员答疑的操作终态待核实。'
  if (!previous || !native || isApiRuntime(native.runtime) || !native.thread_id?.trim() || !native.turn_id?.trim() ||
      !['completed', 'failed'].includes(native.state)) return '原工作项缺少完整的原生会话和轮次回执。'
  if (source.cluster?.taskGroupId !== group.id || source.cluster.role !== step.role ||
      source.cluster.stepId !== step.id || source.cluster.supplement) return '原会话不属于同一工作项或角色。'
  const oldPlan = store.cluster.plans.get(previous.plan_id), oldScope = store.cluster.envelopes.get(previous.envelope_id)
  const oldGrant = store.cluster.grants.get(previous.grant_id)
  const oldStep = oldPlan?.steps.find(item => item.id === step.id)
  if (!oldPlan || !oldScope || !oldGrant || !oldStep || oldPlan.task_group_id !== group.id || oldScope.task_group_id !== group.id ||
      oldGrant.task_group_id !== group.id || oldScope.plan_hash !== oldPlan.hash || oldGrant.plan_hash !== oldPlan.hash ||
      oldGrant.envelope_hash !== oldScope.hash || oldPlan.revision >= plan.revision ||
      oldPlan.hash !== source.cluster.planHash && oldPlan.inherited_tickets?.[step.id] !== source.id ||
      digest(executionBoundary(oldGrant.scope)) !== digest(executionBoundary(oldScope)) ||
      !store.cluster.approvals.list(group.id).some(a => a.id === oldGrant.approval_id && a.task_group_id === group.id &&
        a.actor === group.owner && a.decision === 'approve' && a.stage === 'execution' && a.target_hash === oldGrant.envelope_hash))
    return '无法核实原计划、执行范围或审批记录。'
  const project = group.project_id && store.cluster.projects.get(group.project_id)
  if (group.project_id && (!project || project.deleted_at || project.owner !== group.owner ||
      project.working_directory && project.working_directory !== envelope.working_directory ||
      digest(project.environment ?? { kind: 'local' }) !== digest(envelope.environment ?? { kind: 'local' })))
    return '项目归属、工作目录或执行环境已变化。'
  const binding = envelope.bindings?.find(item => item.step_id === step.id), config = binding?.configuration
  const oldBinding = oldScope.bindings?.find(item => item.step_id === step.id)
  if (!config || !oldBinding || digest(config) !== native.configuration_hash || digest(oldBinding.configuration) !== native.configuration_hash ||
      config.agent.role !== step.role || config.agent.runtime !== native.runtime || step.agent_id && step.agent_id !== config.agent.id)
    return '责任成员或运行配置已变化。'
  if (previous.visibility !== workerExecution(group, oldScope, oldStep).visibility ||
      digest(oldBinding.native_delegation ?? null) !== digest(binding.native_delegation ?? null) ||
      digest(executionBoundary(oldScope)) !== digest(executionBoundary(envelope)))
    return '执行授权、委派策略或历史可见范围已变化。'
  return historyIssue(store, group, oldStep, step, source, attempt, plan, preview) ??
    { oldPlan, oldScope, oldGrant, previous, config, native }
}

export function continuationIssue(store: Store, group: TaskGroup, plan: PlanRevision, envelope: ExecutionEnvelope,
  step: PlanStep, source: Ticket, preview = false) {
  const attempt = source.assignments.at(-1)
  if (!attempt) return '原工作项尚无会话。'
  const checked = inspectHistory(store, group, plan, envelope, step, source, attempt, preview)
  if (typeof checked === 'string') return checked
  if (preview && !source.ended && reportedBlock(source, id => store.get('native-recovery:' + id))) return
  if (source.ended?.outcome !== 'completed' || attempt.state !== 'ended' || attempt.native?.state !== 'completed' ||
      attempt.report?.state !== 'ready') return '原工作项尚未确认完成。'
}

/** Only dispatch has a current execution grant. Never use the preview as its substitute. */
function compatible(store: Store, group: TaskGroup, plan: PlanRevision, envelope: ExecutionEnvelope, step: PlanStep,
  source: Ticket, attempt: Assignment, question?: string) {
  const grant = group.grant_id && store.cluster.grants.get(group.grant_id)
  if (!grant || grant.revoked_at || grant.task_group_id !== group.id || grant.plan_hash !== plan.hash || grant.envelope_hash !== envelope.hash ||
      envelope.task_group_id !== group.id || envelope.plan_hash !== plan.hash || plan.task_group_id !== group.id ||
      digest(executionBoundary(grant.scope)) !== digest(executionBoundary(envelope)) ||
      !store.cluster.approvals.list(group.id).some(a => a.id === grant.approval_id && a.task_group_id === group.id &&
        a.actor === group.owner && a.decision === 'approve' && a.stage === 'execution' && a.target_hash === grant.envelope_hash)) return
  const checked = inspectHistory(store, group, plan, envelope, step, source, attempt, false, question)
  if (typeof checked !== 'string') return checked
}

/** A delivered attempt is immutable. A new approval can authorize a question
 * about this retained ticket, never another dispatch under its retired grant. */
export function retainedPeerBinding(store: Store, group: TaskGroup, plan: PlanRevision, envelope: ExecutionEnvelope,
  step: PlanStep, ticket: Ticket, attempt: Assignment, question?: string) {
  const link = group.continuity?.[ticket.id]
  if (!link || link.grant_id !== group.grant_id || link.envelope_id !== envelope.id ||
    group.paused || group.pending_inputs?.includes(ticket.id) || !currentTicket(group, plan.hash, ticket) ||
    ticket.cluster.stepId !== step.id || ticket.ended?.outcome !== 'completed' || ticket.assignments.at(-1)?.id !== attempt.id ||
    attempt.state !== 'ended' || attempt.report?.state !== 'ready' || attempt.native?.state !== 'completed') return
  const binding = compatible(store, group, plan, envelope, step, ticket, attempt, question)
  if (!binding?.oldGrant.revoked_at || binding.previous.visibility !== workerExecution(group, envelope, step).visibility) return
  const history = new Map<string, string>()
  const origin = ticketPlan(plan, ticket, id => {
    const prior = store.cluster.plans.get(id)
    if (prior && prior.revision >= binding.oldPlan.revision) history.set(prior.hash, prior.id)
    return prior
  })
  if (!origin || history.get(binding.oldPlan.hash) !== binding.oldPlan.id ||
    !store.cluster.deliveries.get(group.id)?.previous_manifests?.some(m => (m.completed_at || m.confirmed_at) && history.has(m.plan_hash))) return
  return binding
}

/** Only a ticket still open when its replacement was proposed can supply a returned block. */
export function replacedReport(store: Store, origin: PlanRevision, ticket: Ticket) {
  return ticket.ended?.outcome === 'stopped' &&
    origin.baseline?.some(row => row.step_id === ticket.cluster?.stepId && row.ticket_id === ticket.id &&
      !row.outcome && row.attempts === ticket.assignments.length) &&
    reportedBlock(ticket, key => store.get('native-recovery:' + key))
}

/** The adjacent revision and any intervening inherited tickets must authenticate the same logical step. */
export function priorWorker(store: Store, group: TaskGroup, plan: PlanRevision, envelope: ExecutionEnvelope, step: PlanStep, origin: PlanRevision) {
  const id = origin.prior_tickets?.[step.id]
  const action = origin.changes?.actions?.find(row => row.step_id === step.id)
  if (!id || group.ticket_ids.includes(id) || action?.session === 'new') return
  const ticket = store.tickets.get(id), attempt = ticket?.assignments.at(-1)
  if (!ticket || !sameWorkItem(origin, step.id, ticket, key => store.cluster.plans.get(key)) ||
    !attempt || attempt.state !== 'ended') return
  // The preview disclosed a new private tree. No implicit thread transfer
  // across grants for a completed isolated step without a session request.
  if (!action && (attempt.native?.workspace || envelope.workspace_mode) && ticket.ended?.outcome === 'completed') return
  const returned = replacedReport(store, origin, ticket)
  if (!returned && (ticket.ended?.outcome !== 'completed' || attempt.report?.state !== 'ready' ||
    attempt.native?.state !== 'completed')) return
  const binding = compatible(store, group, plan, envelope, step, ticket, attempt)
  if (binding) return { ticket, attempt, binding }
}

/** A supplement owns a new ticket. Its only possible source is the completed
 * verifier on the exact handoff that the controller selected. No path, thread
 * or permission is inferred from the new step's title or the worker's report. */
export function verificationResumeSource(store: Store, group: TaskGroup, ticket: Ticket): Assignment | undefined {
  const supplement = ticket.cluster?.supplement, round = supplement?.round
  if (!supplement || !round || round.incident_review || round.review_id || ticket.ended ||
      group.deleted_at || group.pending_revision || !group.plan_id || !group.envelope_id || !group.grant_id ||
      !['verifying', 'running', 'waiting_input'].includes(group.stage)) return
  const plan = store.cluster.plans.get(group.plan_id), envelope = store.cluster.envelopes.get(group.envelope_id)
  const grant = store.cluster.grants.get(group.grant_id), project = group.project_id && store.cluster.projects.get(group.project_id)
  if (!plan || !envelope || !grant || grant.revoked_at || grant.task_group_id !== group.id ||
      plan.task_group_id !== group.id || envelope.task_group_id !== group.id || envelope.plan_hash !== plan.hash ||
      grant.envelope_hash !== envelope.hash || grant.plan_hash !== plan.hash ||
      digest(executionBoundary(grant.scope)) !== digest(executionBoundary(envelope)) ||
      !store.cluster.approvals.list(group.id).some(row => row.id === grant.approval_id && row.task_group_id === group.id &&
        row.actor === group.owner && row.stage === 'execution' && row.decision === 'approve' && row.target_hash === envelope.hash) ||
      group.project_id && (!project || project.deleted_at || project.owner !== group.owner ||
        project.working_directory && project.working_directory !== envelope.working_directory ||
        digest(project.environment ?? { kind: 'local' }) !== digest(envelope.environment ?? { kind: 'local' }))) return
  const source = store.tickets.get(round.ticket_id), step = plan.steps.find(item => item.id === round.step_id)
  if (!step || !independentVerification(step) || writePaths(step).length ||
      !currentTicket(group, plan.hash, source) || source.cluster.supplement ||
      source.cluster.stepId !== step.id || source.cluster.planHash !== plan.hash || source.cluster.role !== 'verifier' ||
      source.ended?.outcome !== 'completed' || group.pending_inputs?.includes(source.id) ||
      !currentTicket(group, plan.hash, ticket) || ticket.cluster.planHash !== plan.hash || ticket.cluster.role !== 'verifier' ||
      ticket.cluster.stepId !== supplement.step.id || supplement.step.id === step.id || !independentVerification(supplement.step) ||
      supplement.step.depends_on.length !== 1 || supplement.step.depends_on[0] !== step.id || writePaths(supplement.step).length ||
      digest(supplement.step.acceptance_items ?? []) !== digest(step.acceptance_items ?? [])) return
  const attempt = source.assignments.at(-1), native = attempt?.native, first = ticket.assignments[0]
  if (!attempt || attempt.id !== round.assignment_id || attempt.state !== 'ended' || attempt.report?.state !== 'ready' ||
      !native || native.state !== 'completed' || !native.session_action || !native.thread_id?.trim() || !native.turn_id?.trim() ||
      isApiRuntime(native.runtime) || native.runtime === 'claude_cli' || native.exit_unknown || native.late_receipt ||
      native.requests?.some(r => r.state === 'pending') || !native.execution ||
      digest(native.execution) !== digest(workerExecution(group, envelope, step)) ||
      store.get('native-exit-hold:' + attempt.id) || store.get('native-peer-pending:' + attempt.id) ||
      first?.resumeSourceId && first.resumeSourceId !== attempt.id || first?.resumeThreadId && first.resumeThreadId !== native.thread_id ||
      first?.freshAfter || first?.replacedThread || first?.reworkSession === 'new') return
  const peer = store.get<{ thread: string; result: string; turn?: string }>('native-peer-receipt:' + attempt.id)
  if (peer && (peer.thread !== native.thread_id || peer.result !== 'confirmed' || !peer.turn)) return
  const binding = envelope.bindings?.find(row => row.step_id === step.id), agent = binding?.configuration.agent
  if (!binding || !agent?.enabled || agent.role !== 'verifier' || agent.runtime !== native.runtime ||
      step.agent_id && step.agent_id !== agent.id || supplement.step.agent_id !== agent.id ||
      digest(binding.configuration) !== native.configuration_hash ||
      digest(supplement.binding) !== digest({ ...binding, step_id: supplement.step.id }) ||
      digest(binding.native_delegation ?? null) !== digest(grant.native_delegation?.find(row => row.step_id === step.id)?.policy ?? null)) return
  const state = store.cluster.deliveries.get(group.id)
  const receipts = state?.receipts?.filter(row => row.assignment_id === attempt.id), receipt = receipts?.[0]
  if (!state || !receipt || receipts?.length !== 1 || receipt.ticket_id !== source.id || receipt.agent_id !== agent.id ||
      receipt.plan_hash !== plan.hash || receipt.review_reason || receipt.report_state !== 'ready' || receipt.supplement_for ||
      !receipt.inputs.length || receipt.inputs.some(input => !state.artifacts.some(file =>
        file.id === input.artifact_id && file.sha256 === input.sha256 && file.revision === input.revision &&
        file.plan_hash === input.plan_hash && file.assignment_id === input.assignment_id && file.ticket_id === input.ticket_id &&
        file.agent_id !== agent.id && file.file?.invalidated_at === undefined))) return
  const ids = receipt.inputs.map(input => input.artifact_id)
  const { workspace, ...scope } = round
  if (digest(attempt.input_artifact_ids ?? []) !== digest(ids) || digest([...(supplement.target_ids ?? [])].sort()) !== digest([...ids].sort()) ||
      digest(scope) !== digest(verificationRound(group, step, receipt, ids, round.incident_ids))) return
  if (envelope.workspace_mode === 'isolated') {
    const head = integrationHead(store, group.id)
    if (!workspace && receipt.report_basis && native.workspace && head?.grantId !== grant.id) {
      const work = loadWorkspace(store, native.workspace.id)
      if (work.key !== attempt.id || !work.attempt?.settled || work.state !== 'delivered' ||
          work.attempt.reviewProof !== reportReviewProof(receipt, state, envelope) ||
          digest(step.reference_artifact_ids ?? []) !== digest(supplement.step.reference_artifact_ids ?? []) ||
          !recordedInputs(store, group, state.artifacts, attempt)) return
      return attempt
    }
    const proof = head?.proofs.find(row => row.assignment === attempt.id && row.reviewer === agent.id)
    if (!native.workspace || !workspace || !head || !proof || head.id !== workspace.id || head.digest !== workspace.digest ||
        head.grantId !== grant.id || head.planHash !== plan.hash || head.authorization !== envelope.hash ||
        workspace.published !== (head.state === 'published') || proof.digest !== head.digest ||
        proof.environment !== hashInputs([envelope.environment ?? 'local', process.platform, process.arch]) ||
        proof.evidence !== hashInputs([receipt, state.checks.filter(c => c.assignment_id === attempt.id),
          state.scenarios?.filter(s => s.assignment_id === attempt.id) ?? []])) return
  } else if (workspace || native.workspace || !native.verificationRootId) return
  return attempt
}

/** Turn IDs on a task's native thread are exclusions, never credentials. The
 * original accept decisions also identify retired supplements after a retest. */
export function workerTurnIds(store: Store, taskId: string, ticketId: string, thread: string, currentAttempt?: string) {
  const turns = new Set<string>()
  const attempts = store.db.prepare(`SELECT a.value ->> '$.id' id, a.value ->> '$.native.runtime' runtime,
      a.value ->> '$.native.turn_id' turn, a.value ->> '$.native.late_receipt.thread_id' lateThread,
      a.value ->> '$.native.late_receipt.turn_id' late
    FROM ticket t, json_each(t.value, '$.assignments') a
    WHERE t.id IN (SELECT value ->> '$.ticketId' FROM decision WHERE thread=? UNION SELECT ?)
      AND t.value ->> '$.cluster.taskGroupId'=? AND a.value ->> '$.native.thread_id'=?
      AND a.value ->> '$.id' IS NOT ?`).all('local:' + taskId, ticketId, taskId, thread, currentAttempt ?? null)
  for (const row of attempts) {
    if (row.turn) turns.add(String(row.turn))
    if (row.lateThread === thread && row.late) turns.add(String(row.late))
  }
  for (const runtime of new Set(attempts.map(row => row.runtime))) {
    for (const turn of store.get<string[]>('native-peer-turns:' + JSON.stringify([taskId, runtime, thread])) ?? [])
      turns.add(turn)
  }
  // A paged report can have several native turns, only the last is on the assignment.
  // Match the partial cluster_event_sessions index. DSH reports a turn without
  // a thread field, so only accept those exclusions from known assignments.
  for (const row of store.db.prepare(`SELECT value ->> '$.data.turn_id' turn FROM cluster_event WHERE group_id=?
      AND value ->> '$.type' IN ('execution.rework','collaboration.peer_reply','native.session.started','native.session.turn','native.rework_session_unavailable','collaboration.progress')
      AND value ->> '$.type'='native.session.turn' AND value ->> '$.data.assignment_id' IS NOT ?
      AND (value ->> '$.data.thread_id'=? OR value ->> '$.data.thread_id' IS NULL AND
        value ->> '$.data.assignment_id' IN (SELECT value FROM json_each(?)))`)
    .all(taskId, currentAttempt ?? null, thread, JSON.stringify(attempts.map(row => row.id))))
    if (row.turn) turns.add(String(row.turn))
  return turns
}

/** Authenticate a prior binding for explicit continuation without changing either receipt. */
export function previousWorkerBinding(store: Store, scope: string, role: string, agentId: string, thread: string,
  auth: Record<string, unknown>, answering = false) {
  if (typeof auth.task_id !== 'string' || typeof auth.ticket_id !== 'string') return
  const group = store.cluster.groups.get(auth.task_id), ticket = store.tickets.get(auth.ticket_id)
  if (!group || group.deleted_at || !group.plan_id || !group.envelope_id || group.grant_id !== auth.grant_id ||
    !['running', 'waiting_input'].includes(group.stage)) return
  const plan = store.cluster.plans.get(group.plan_id), envelope = store.cluster.envelopes.get(group.envelope_id)
  if (!envelope || !plan || envelope.hash !== auth.envelope_hash || plan.hash !== auth.plan_hash ||
    !currentTicket(group, plan.hash, ticket)) return
  const latest = ticket.assignments.at(-1)
  if (ticket.cluster.supplement) {
    const { round, binding } = ticket.cluster.supplement
    if (answering || !round || role !== 'verifier' || binding.configuration.agent.id !== agentId ||
        scope !== `${group.id}:worker:${agentId}:${ticket.cluster.stepId}` ||
        ticket.assignments.length !== 1 || !latest || latest.resumeSourceId !== round.assignment_id ||
        latest.resumeThreadId !== thread || latest.id !== auth.assignment_id || group.paused) return
    const source = verificationResumeSource(store, group, ticket)
    if (!source?.native || source.native.thread_id !== thread) return
    const peer = store.get<{ turn?: string }>('native-peer-receipt:' + source.id)
    return { attempt: source.id, scope: `${group.id}:worker:${agentId}:${round.step_id}`,
      verificationTurn: peer?.turn ?? source.native.turn_id, completed: true, effectivePlan: source.native.execution?.effective_plan,
      authorization: { valid: true, task_id: group.id, ticket_id: round.ticket_id, plan_hash: plan.hash,
        envelope_hash: envelope.hash, grant_id: group.grant_id } }
  }
  const step = plan.steps.find(item => item.id === ticket.cluster.stepId)
  if (!step || role !== step.role || scope !== `${group.id}:worker:${agentId}:${step.id}`) return
  if (answering) {
    if (!latest || latest.id !== auth.assignment_id || latest.native?.thread_id !== thread) return
    const binding = retainedPeerBinding(store, group, plan, envelope, step, ticket, latest)
    if (!binding || binding.config.agent.id !== agentId) return
    return { attempt: latest.id, scope, completed: true, effectivePlan: binding.previous.effective_plan, authorization: {
      valid: true, task_id: group.id, ticket_id: ticket.id, plan_hash: binding.oldPlan.hash,
      envelope_hash: binding.oldScope.hash, grant_id: binding.oldGrant.id } }
  }
  if (ticket.ended) return
  if (!latest || auth.assignment_id && (latest.id !== auth.assignment_id || latest.resumeThreadId !== thread || group.paused)) return
  // Preflight is run before enqueueing an attempt as well as on deferred attempts.
  const pending = latest.state === 'pending' || latest.id === auth.assignment_id
  const attempts = pending ? ticket.assignments.slice(0, -1) : ticket.assignments
  let source = ticket as Ticket
  let attempt = pending && latest.resumeSourceId ? attempts.find(row => row.id === latest.resumeSourceId) : attempts.at(-1)
  if (!attempt && !attempts.length) {
    const origin = ticketPlan(plan, ticket, id => store.cluster.plans.get(id))
    const prior = origin && priorWorker(store, group, plan, envelope, step, origin)
    if (!prior || latest.resumeSourceId !== prior.attempt.id) return
    source = prior.ticket
    attempt = prior.attempt
  }
  if (!attempt || attempt.native?.thread_id !== thread) return
  const binding = compatible(store, group, plan, envelope, step, source, attempt)
  if (!binding || binding.config.agent.id !== agentId) return
  if (source.id === ticket.id) {
    const link = group.continuity?.[ticket.id]
    const origin = link && store.cluster.grants.get(link.grant_id)
    if (!origin || origin.revoked_at || origin.task_group_id !== group.id || plan.inherited_tickets?.[step.id] !== ticket.id) return
  }
  return { attempt: attempt.id, scope,
    completed: source.id !== ticket.id || binding.native.state === 'completed', effectivePlan: binding.previous.effective_plan, authorization: {
    valid: true, task_id: group.id, ticket_id: source.id, plan_hash: binding.oldPlan.hash,
    envelope_hash: binding.oldScope.hash, grant_id: binding.oldGrant.id } }
}
