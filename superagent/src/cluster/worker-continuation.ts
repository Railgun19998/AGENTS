/** Native history is a source of context only. Rebind it through a host-owned step/attempt relation. */
import type { Store } from '../app/store.ts'
import type { Assignment, Ticket } from '../core/model.ts'
import { currentTicket, sameWorkItem, ticketPlan } from './continuity.ts'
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
      id, role, duty: step.duty, exclusive_resources: step.exclusive_resources, depends_on, references, reuse_artifact_ids,
      reference_artifact_ids, input_files, output_files, write_paths: writePaths(step) }) }
}

/** A native transcript cannot forget withdrawn inputs. Compare the approved
 * source identities, not their business wording or a new artifact's bytes. */
function coversHistory(store: Store, group: TaskGroup, before: PlanStep, step: PlanStep) {
  if (before.role !== step.role || before.duty !== step.duty ||
      independentVerification(before) !== independentVerification(step) ||
      digest([...writePaths(before)].sort()) !== digest([...writePaths(step)].sort()) ||
      digest([...(before.exclusive_resources ?? [])].sort()) !== digest([...(step.exclusive_resources ?? [])].sort()) ||
      !before.depends_on.every(id => step.depends_on.includes(id)) ||
      before.input_files?.some(f => !step.input_files?.some(next => f.path === next.path && f.from_step === next.from_step)) ||
      before.input_files === undefined && step.input_files !== undefined && before.depends_on.length ||
      before.references?.some(old => !step.references?.some(next => old.source_task_id === next.source_task_id &&
        old.source_ids.every(id => next.source_ids.includes(id))))) return false
  const oldIds = [...before.reuse_artifact_ids ?? [], ...before.reference_artifact_ids ?? []]
  if (!oldIds.length) return true
  const allowed = new Set([...step.reuse_artifact_ids ?? [], ...step.reference_artifact_ids ?? []])
  const files = store.cluster.deliveries.get(group.id)?.artifacts ?? []
  // Only the host-recorded version chain of an explicitly authorized source may carry its history.
  for (const id of allowed) {
    const file = files.find(f => f.id === id)
    if (file?.replaces) allowed.add(file.replaces)
  }
  return oldIds.every(id => allowed.has(id))
}

/** Verify both persisted snapshots without copying any privileges from the older one. */
function compatible(store: Store, group: TaskGroup, plan: PlanRevision, envelope: ExecutionEnvelope, step: PlanStep,
  source: Ticket, attempt: Assignment, question?: string) {
  const native = attempt.native, previous = native?.execution
  const pending = store.get<{ thread: string; question_id: string }>('native-peer-pending:' + attempt.id)
  const ownAnswer = question && pending?.question_id === question && pending.thread === native?.thread_id
  if (!previous || !native || native.exit_unknown || isApiRuntime(native.runtime) || !native.thread_id?.trim() || !native.turn_id?.trim() ||
    !['completed', 'failed'].includes(native.state) || !ownAnswer && (pending || native.requests?.some(request => request.state === 'pending')) ||
    source.cluster?.taskGroupId !== group.id || source.cluster.role !== step.role || source.cluster.supplement) return
  const oldPlan = store.cluster.plans.get(previous.plan_id), oldScope = store.cluster.envelopes.get(previous.envelope_id)
  const oldGrant = store.cluster.grants.get(previous.grant_id), grant = group.grant_id && store.cluster.grants.get(group.grant_id)
  const config = envelope.bindings?.find(item => item.step_id === step.id)?.configuration
  const sourceId = source.cluster.stepId
  const oldConfig = oldScope?.bindings?.find(item => item.step_id === sourceId)?.configuration
  const oldStep = oldPlan?.steps.find(item => item.id === sourceId)
  const project = group.project_id && store.cluster.projects.get(group.project_id)
  const approvals = store.cluster.approvals.list(group.id)
  if (!grant || grant.revoked_at || grant.task_group_id !== group.id || grant.plan_hash !== plan.hash || grant.envelope_hash !== envelope.hash ||
    envelope.task_group_id !== group.id || envelope.plan_hash !== plan.hash || plan.task_group_id !== group.id ||
    !oldPlan || !oldScope || !oldGrant || oldPlan.task_group_id !== group.id || oldScope.task_group_id !== group.id ||
    oldGrant.task_group_id !== group.id || oldScope.plan_hash !== oldPlan.hash || oldGrant.plan_hash !== oldPlan.hash ||
    oldGrant.envelope_hash !== oldScope.hash || oldPlan.revision >= plan.revision ||
    group.project_id && (!project || project.deleted_at || project.owner !== group.owner ||
      project.working_directory && project.working_directory !== envelope.working_directory ||
      digest(project.environment ?? { kind: 'local' }) !== digest(envelope.environment ?? { kind: 'local' })) ||
    ![oldGrant, grant].every(g => approvals.some(a => a.id === g.approval_id && a.task_group_id === group.id &&
      a.actor === group.owner && a.decision === 'approve' && a.stage === 'execution' && a.target_hash === g.envelope_hash)) ||
    digest(executionBoundary(grant.scope)) !== digest(executionBoundary(envelope)) ||
    digest(executionBoundary(oldGrant.scope)) !== digest(executionBoundary(oldScope)) ||
    !oldStep || oldPlan.hash !== source.cluster.planHash && oldPlan.inherited_tickets?.[sourceId] !== source.id ||
    previous.visibility !== workerExecution(group, oldScope, oldStep).visibility ||
    digest(oldScope.bindings?.find(b => b.step_id === sourceId)?.native_delegation ?? null) !==
      digest(envelope.bindings?.find(b => b.step_id === step.id)?.native_delegation ?? null) ||
    digest(executionBoundary(oldScope)) !== digest(executionBoundary(envelope)) ||
    !coversHistory(store, group, oldStep, step) ||
    !config || !oldConfig || digest(config) !== native.configuration_hash || digest(oldConfig) !== native.configuration_hash ||
    config.agent.role !== step.role || config.agent.runtime !== native.runtime || step.agent_id && step.agent_id !== config.agent.id) return
  return { oldPlan, oldScope, oldGrant, previous, config, native }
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
    ticket.ended?.outcome !== 'completed' || !attempt || attempt.state !== 'ended' ||
    attempt.report?.state !== 'ready' || attempt.native?.state !== 'completed') return
  const binding = compatible(store, group, plan, envelope, step, ticket, attempt)
  if (binding) return { ticket, attempt, binding }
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
    completed: binding.native.state === 'completed', effectivePlan: binding.previous.effective_plan, authorization: {
    valid: true, task_id: group.id, ticket_id: source.id, plan_hash: binding.oldPlan.hash,
    envelope_hash: binding.oldScope.hash, grant_id: binding.oldGrant.id } }
}
