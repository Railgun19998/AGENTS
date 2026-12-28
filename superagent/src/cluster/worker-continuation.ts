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
import { executionBoundary } from './plan-revision.ts'

type Execution = NonNullable<NonNullable<Assignment['native']>['execution']>

export function workerExecution(group: TaskGroup, envelope: ExecutionEnvelope, step: PlanStep): Execution {
  const { owner, project_id, memory_boundary } = group
  const { working_directory, environment, tools, permission_mode, network_access, external_data } = envelope
  const native_delegation = envelope.bindings?.find(b => b.step_id === step.id)?.native_delegation
  const { id, role, depends_on, references, reuse_artifact_ids, reference_artifact_ids, input_files, output_files } = step
  return { plan_id: group.plan_id!, envelope_id: envelope.id, grant_id: group.grant_id!,
    effective_plan: memory_boundary === undefined ? undefined : envelope.plan_hash,
    visibility: digest({ owner, project_id, memory_boundary, working_directory, environment, tools, permission_mode, network_access, external_data, native_delegation,
      id, role, exclusive_resources: step.exclusive_resources, depends_on, references, reuse_artifact_ids,
      reference_artifact_ids, input_files, output_files, write_paths: writePaths(step) }) }
}

/** A retained transcript cannot forget withdrawn sources. A planned edit is
 * provisional until the host can prove the exact handoff at dispatch. */
function historyIssue(store: Repositories, group: TaskGroup, before: PlanStep, step: PlanStep, source: Ticket, attempt: Assignment,
  plan: PlanRevision, preview = false) {
  if (before.role !== step.role || independentVerification(before) !== independentVerification(step))
    return '角色或独立验收身份已变化。'
  if (digest([...writePaths(before)].sort()) !== digest([...writePaths(step)].sort()) ||
      digest([...(before.exclusive_resources ?? [])].sort()) !== digest([...(step.exclusive_resources ?? [])].sort()))
    return '写入范围或独占资源已变化。'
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

/** The adjacent revision and any intervening inherited tickets must authenticate the same logical step. */
export function priorWorker(store: Store, group: TaskGroup, plan: PlanRevision, envelope: ExecutionEnvelope, step: PlanStep, origin: PlanRevision) {
  const id = origin.prior_tickets?.[step.id]
  const action = origin.changes?.actions?.find(row => row.step_id === step.id)
  if (!id || group.ticket_ids.includes(id) || action?.session === 'new') return
  const ticket = store.tickets.get(id), attempt = ticket?.assignments.at(-1)
  if (!ticket || !sameWorkItem(origin, step.id, ticket, key => store.cluster.plans.get(key)) ||
    !attempt || attempt.state !== 'ended') return
  // The revision stops the old open ticket. A ticket already stopped when the
  // revision was proposed (e.g. cancellation) is never a continuation source.
  const returned = ticket.ended?.outcome === 'stopped' &&
    origin.baseline?.some(row => row.step_id === step.id && row.ticket_id === id &&
      !row.outcome && row.attempts === ticket.assignments.length) &&
    reportedBlock(ticket, key => store.get('native-recovery:' + key))
  if (!returned && (ticket.ended?.outcome !== 'completed' || attempt.report?.state !== 'ready' ||
    attempt.native?.state !== 'completed')) return
  const binding = compatible(store, group, plan, envelope, step, ticket, attempt)
  if (binding) return { ticket, attempt, binding }
}

/** Walk only the same logical work item. Old turns are exclusions, never credentials. */
export function workerTurnIds(store: Store, taskId: string, ticketId: string, thread: string, currentAttempt?: string) {
  const turns = new Set<string>(), visited = new Set<string>()
  const links = store.cluster.deliveries.get(taskId)?.previous_tickets
  let ticket = store.tickets.get(ticketId)
  const step = ticket?.cluster?.stepId
  while (step && ticket?.cluster?.taskGroupId === taskId && ticket.cluster.stepId === step && !visited.has(ticket.id)) {
    visited.add(ticket.id)
    for (const { id, native } of ticket.assignments)
      if (id !== currentAttempt && native?.thread_id === thread && native.turn_id) turns.add(native.turn_id)
    const previous: string | undefined = links?.[ticket.id]
    ticket = previous ? store.tickets.get(previous) : undefined
  }
  return turns
}

/** Called only on explicit resume when the current binding has no history. No database writes. */
export function previousWorkerBinding(store: Store, scope: string, role: string, agentId: string, thread: string,
  auth: Record<string, unknown>, answering = false) {
  if (typeof auth.task_id !== 'string' || typeof auth.ticket_id !== 'string') return
  const group = store.cluster.groups.get(auth.task_id), ticket = store.tickets.get(auth.ticket_id)
  if (!group || group.deleted_at || !group.plan_id || !group.envelope_id || group.grant_id !== auth.grant_id ||
    !['running', 'waiting_input'].includes(group.stage)) return
  const plan = store.cluster.plans.get(group.plan_id), envelope = store.cluster.envelopes.get(group.envelope_id)
  if (!envelope || !plan || envelope.hash !== auth.envelope_hash || plan.hash !== auth.plan_hash ||
    !currentTicket(group, plan.hash, ticket) || ticket.cluster.supplement) return
  const step = plan.steps.find(item => item.id === ticket.cluster.stepId)
  if (!step || role !== step.role || scope !== `${group.id}:worker:${agentId}:${step.id}`) return
  const latest = ticket.assignments.at(-1)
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
