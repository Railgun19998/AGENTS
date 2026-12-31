/** Stage commands run only through Engine, inside the native Store transaction. */
import { z } from 'zod'
import { boundBase, executableBinding, executionBoundary, mergeRevision, planWorkspaceInputs, previewContinuations, revisionImpact, sameStepBinding, unstarted, type RevisionPreflight } from './plan-revision.ts'
import { planError } from './plan-correction.ts'
import { pathsOverlap, projectFileScope } from './file-handoff.ts'
import { collaborationDispatchers } from './collaboration-settings.ts'
import { assertWorkspaceAccess, conflictPaths, writePaths } from './model.ts'
import { needsWorkspace, requiresWorktree } from './resource-model.ts'
import { workItemState } from './participants.ts'
import { currentTicket, sameWorkItem, ticketPlan } from './continuity.ts'
import { createHash, randomUUID } from 'node:crypto'
import { win32 } from 'node:path'
import type { Repositories } from '../core/ports.ts'
import type { Ticket } from '../core/model.ts'
import type { EngineOptions } from '../core/part.ts'
import { appendMemory } from './memory-store.ts'
import { MASTER_MEMORY_SCOPE, outputOrigin } from './memory-model.ts'
import { localTrigger } from '../sources/local.ts'
import { ApprovalSchema, AssignProjectSchema, chatOutputSchema, CreateTaskSchema, EnvelopeSchema, GeneratedPlanSchema, GoalSchema, PlanSchema, RequestPlanSchema, VersionSchema } from './schema.ts'
import { referenceEntries } from './history.ts'
import { permissionMode, type PermissionMode } from './workflow-permissions.ts'
import { checkPlanReviewers } from './verification-scope.ts'
import { verifiedPartial } from './acceptance.ts'
import { reviewReceipts } from './receipt-review.ts'
import { saveVerifierReportReviews } from './verification-window.ts'
import type { DeliveryPreflight } from './delivery-model.ts'
import { TaskDelivery } from './delivery.ts'
import { retestNumber, verificationStandard } from './verification-round.ts'
import { explicitResumeThread, freshResumeThread, hold, mergeHolds, readiness, replayProof, reportedBlock, rounds, stalled, upstream } from './branch-scheduling.ts'
import { fileRootId, fingerprint, locateFile } from './file-storage.ts'
import { isVerificationReportPath, VERIFICATION_REPORTS_DIR } from './verification-directory.ts'
import { acceptanceText, independentVerification, isApiRuntime, type BlockedWorkItem, type PlanStep } from './model.ts'
export const MAX_AUTO_REWORK = 3
/** Identifies the exact proposal invalidated by a server-side approval recheck. */
export class ExpiredRevision extends ClusterError {
  constructor(readonly planId: string, message: string) { super(409, 'target_conflict', message) }
}
type ReworkSession = Ticket['assignments'][number]['reworkSession']
export type ReworkTarget = { step_id: string; instruction: string; session?: ReworkSession | null }
type Reopen = (id: string, feedback: string, thread?: string, defer?: boolean, sourceAssignmentId?: string, session?: ReworkSession, reworkReportId?: string) => void
import { ClusterError, type ApproveStage, type ClusterRepository, type CommandIdentity, type CreateTask, type ExecutionEnvelope,
  type PlanRevision, type SaveEnvelope, type SavePlan, type TaskGroup, type TaskGroupDetail, type Versioned, type SubmitGoal, type RequestPlan, type Reachability } from './model.ts'

/** Stable across object-key order, including requests replayed by a different control client. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]))
  return value
}
export const digest = (value: unknown): string => `sha256:${createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')}`
function matchesApproval(saved: ExecutionEnvelope, live: ExecutionEnvelope) {
  const { id, hash, created_at, ...approved } = saved
  // Authenticate legacy bytes before dropping probe metadata. Never rewrite historical grants.
  return digest(approved) === hash && digest({ ...approved, bindings: approved.bindings?.map(executableBinding) }) === live.hash
}
/** Only normalize parsed, validated proposals. A legacy report path must still pass
 * the input, output, read-only and independent-review checks before it is discarded. */
function prepareHostReports(steps: PlanStep[]) {
  for (const step of steps) {
    if (independentVerification(step)) {
      step.write_paths = []
      step.output_files = []
      continue
    }
    for (const field of ['write_paths', 'output_files'] as const) {
      const index = step[field]?.findIndex(isVerificationReportPath)
      if (index === undefined || index < 0) continue
      const message = VERIFICATION_REPORTS_DIR + '/ 由宿主专用于独立验收报告，请为制作步骤选择其他路径。'
      throw planError(new ClusterError(409, 'verification_scope', message), { stepId: step.id, field: field + '[' + index + ']', message })
    }
  }
}
function delegationGrant(envelope: ExecutionEnvelope) {
  const native_delegation = envelope.bindings?.flatMap(binding =>
    binding.native_delegation ? [{ step_id: binding.step_id, policy: binding.native_delegation }] : [])
  return native_delegation?.length ? { native_delegation } : {}
}
/** A new producer attempt alone cannot invalidate an ordinary consumer of a demonstrably untouched file. */
export function workerInputHash(files: import('./delivery-model.ts').DeliveryArtifact[],
  dependencies: { step_id: string; report?: Ticket['assignments'][number]['report'] }[]) {
  return digest({
    files: files.map(f => [f.path, f.agent_id, f.sha256, f.bytes, f.file?.root_id, f.file?.object_id, f.file?.observed_identity]),
    reports: dependencies.map(({ step_id, report }) => [step_id, report?.state, report?.summary, report?.blocks])
      .sort(([a], [b]) => String(a).localeCompare(String(b))),
  })
}
const DISPATCH_PENDING = '执行范围已确认；本地任务业务运行时与分派器尚未验收，当前未派发业务工作项或工具。'
const ResumeItem = VersionSchema.extend({
  ticket_id: z.string().min(1), assignment_id: z.string().min(1), token: z.string().min(1), confirmed: z.literal(true),
})

/** Engine-owned local stage commands; the caller supplies the native repository transaction. */
export class ClusterCommands {
  constructor(private readonly repo: Repositories, private readonly now: () => string, private readonly stopTicket: (id: string) => unknown,
    private readonly execution?: EngineOptions['clusterExecution'] & RevisionPreflight, private readonly launchTicket?: (id: string) => void,
    private readonly retryTicket?: (id: string) => Ticket, private readonly pauseTicket?: (id: string) => void,
    private readonly settled?: (id: string) => void, private readonly reopen?: Reopen,
    private readonly retireSupplement?: (id: string) => void) {}
  private get records(): ClusterRepository {
    if (!this.repo.cluster) throw new ClusterError(503, 'cluster_unavailable', '当前存储未启用本地任务扩展。')
    return this.repo.cluster
  }
  private get delivery() { return new TaskDelivery(this.repo, this.now) }
  detail(id: string, actor: string, includeEvents = true): TaskGroupDetail {
    const task = this.require(id, actor), r = this.records
    this.delivery.refresh(id)
    const plan = task.plan_id ? r.plans.get(task.plan_id) : undefined
    let recent = includeEvents ? r.events.recent(id) : undefined
    const integration = this.execution?.integrationStatus?.(task)
    const retained = this.execution?.retentionStatus?.(task)
    const resume = this.execution && task.stage === 'waiting_input' && task.mode !== 'agent' && task.ticket_ids.length
      ? this.resumeEligibility(id, actor) : undefined
    return { task, concurrency: collaborationDispatchers.get(this.repo)?.capacity(id),
      ...(integration && { integration }),
      ...(retained && { workspace_retention: retained }),
      ...(resume && { resume_check: resume }),
      ...(task.pending_revision ? { pending_plan: r.plans.get(task.pending_revision.plan_id),
        pending_envelope: task.pending_revision.envelope_id ? r.envelopes.get(task.pending_revision.envelope_id) : undefined } : {}),
      ...(plan ? { plan } : {}),
      ...(plan?.previous_plan_id ? { previous_plan: r.plans.get(plan.previous_plan_id) } : {}),
      ...(plan?.previous_envelope_id ? { previous_envelope: r.envelopes.get(plan.previous_envelope_id) } : {}),
      attachments: r.attachments.list(id, actor), delivery: this.delivery.detail(task),
      ...(task.envelope_id ? { envelope: r.envelopes.get(task.envelope_id) } : {}),
      ...(task.grant_id ? { grant: r.grants.get(task.grant_id) } : {}), approvals: r.approvals.list(id),
      events: recent ?? [], last_seq: r.events.lastSeq(includeEvents ? undefined : id),
      native_requests: [...r.masterQuestions?.(task) ?? [], ...task.ticket_ids.flatMap(ticketId => {
        const ticket = this.repo.tickets.get(ticketId)
        return plan && !currentTicket(task, plan.hash, ticket) ? [] : ticket?.assignments.flatMap(attempt => attempt.native?.requests ?? []) ?? []
      })],
      work_items: task.ticket_ids.flatMap(ticketId => {
        const ticket = this.repo.tickets.get(ticketId)
        if (!ticket?.cluster || plan && !currentTicket(task, plan.hash, ticket)) return []
        const { stepId, supplement, role } = ticket.cluster
        const attempt = ticket.assignments.at(-1)
        const state = attempt && !ticket.ended ? workItemState(task, ticket, attempt) : undefined
        // The bounded event window supplies optional context only, never the execution state.
        const lock = state === 'queued' ? (recent ??= r.events.recent(id)).findLast(event =>
          event.data.assignment_id === attempt?.id && ['file.write_waiting', 'file.write_acquired'].includes(event.type)) : undefined
        const agent = supplement?.binding.configuration.agent || task.envelope_id && r.envelopes.get(task.envelope_id)?.bindings?.find(binding => binding.step_id === stepId)?.configuration.agent
        let exit: import('./model.ts').ExitStatus | undefined
        if (task.stage === 'waiting_input' && task.envelope_id && !ticket.ended &&
            (attempt?.native?.exit_unknown || task.blocked_items?.some(b => b.ticket_id === ticket.id &&
              b.kind === 'preflight' && b.diagnostic?.code === 'native_exit_unknown'))) {
          const scope = r.envelopes.get(task.envelope_id)
          try { exit = scope && this.execution?.exitStatus?.(ticket, scope) }
          catch { exit = { code: 'native_exit_unknown', protected: true, can_resume: false, revision: false,
            reason: '无法核对旧进程或原工作目录，请先检查当前执行条件。' } }
          if (exit?.revision && (resume?.ok !== false || resume.code !== 'exit_review_required'))
            exit = { ...exit, code: 'exit_released', revision: false, reason: '旧进程已退出。请先核对其他阻塞条件与当前授权。' }
        }
        return [{ id: ticket.id, step_id: stepId, supplement: !!supplement,
          ...(exit && { exit_status: { ...exit, assignment_id: attempt?.id } }),
          ...(state ? { execution_state: state } : {}),
          ...(lock?.type === 'file.write_waiting' ? { file_wait: String(lock.data.reason) } : {}),
          reworking: !ticket.ended && !!attempt?.reworkFeedback && !attempt.workingVersions?.length,
          title: plan?.steps.find(s => s.id === stepId)?.title ?? ticket.title, role, attempts: ticket.assignments.length,
          resumption: attempt?.native?.resumption,
          ...(attempt?.freshAfter ? { fresh_requested: true as const } : {}),
          ...(agent ? { agent_id: agent.id, agent_name: agent.name } : {}),
          report: attempt?.report?.summary, blocks: attempt?.report?.blocks, runtime: attempt?.native?.runtime,
          ...(ticket.ended ? { outcome: ticket.ended.outcome } : {}) }]
      }) }
  }
  private require(id: string, actor: string): TaskGroup {
    const group = this.records.groups.get(id)
    if (!group || group.deleted_at) throw new ClusterError(404, 'task_not_found', '任务不存在或已删除。')
    if (group.owner !== actor) throw new ClusterError(403, 'not_owner', '只有任务所有者可以进行此操作。')
    return group
  }
  private command(identity: CommandIdentity, operation: string, input: unknown, work: () => string): TaskGroupDetail {
    const { actor, idempotency_key: key } = identity
    if (!actor || !key || key.length > 200) throw new ClusterError(400, 'idempotency_key_required', '变更请求必须携带有效的 Idempotency-Key。')
    const hash = digest({ operation, input }), previous = this.records.commands.get(actor, key)
    if (previous) {
      if (previous.hash !== hash) throw new ClusterError(409, 'idempotency_conflict', '此幂等键已用于其他请求。')
      return previous.result
    }
    const result = this.detail(work(), actor)
    this.records.commands.add(actor, key, hash, result)
    return result
  }
  private check(group: TaskGroup, version: number, stages: TaskGroup['stage'][]): void {
    if (group.version !== version) throw new ClusterError(409, 'version_conflict', '任务版本已变化，请刷新后检查最新内容。')
    if (!stages.includes(group.stage)) throw new ClusterError(409, 'stage_conflict', '当前阶段不允许此操作。')
  }
  private event(group: TaskGroup, type: string, data: Record<string, unknown> = {},
    impact: 'execution' | 'work_item' | 'schedule' = 'execution'): void {
    group.updated_at = this.now()
    const advanced = this.records.groups.get(group.id)?.version !== group.version
    this.records.groups.save(group)
    this.records.events.add({ task_group_id: group.id, at: group.updated_at, version: group.version, type, data,
      ...(advanced && { version_impact: impact }) })
    if (type === 'delivery.completed' || type === 'task.cancelled') this.execution?.releaseWorkspaces?.(group.id)
    if (!group.deleted_at && ['verifying', 'awaiting_delivery_approval', 'completed', 'replied', 'self_checked'].includes(group.stage)) this.settled?.(group.id)
  }
  create(input: CreateTask, identity: CommandIdentity, reserved?: string): TaskGroupDetail {
    const request = CreateTaskSchema.parse(input)
    return this.command(identity, 'create', request, () => {
      if (request.project_id) this.requireProject(request.project_id, identity.actor)
      const shared = request.project_id && this.records.projects.get(request.project_id)?.permission_mode
      const id = reserved ?? randomUUID(), at = this.now(), triggerId = `local:${id}`
      const group: TaskGroup = { id, ...request, ...shared && { permission_mode: shared },
        owner: identity.actor, version: 1, stage: 'planning', created_at: at, updated_at: at,
        trigger_id: triggerId, ticket_ids: [] }
      const trigger = localTrigger(triggerId, id, identity.actor, request.goal, at)
      // No Eval, model, filesystem read, or external effect is authorized by merely submitting a goal.
      this.repo.triggers.save(trigger)
      if (!reserved) appendMemory(this.repo.memory, { task_group_id: id, scope: '', key: 'goal', kind: 'user.goal', actor: identity.actor,
        trust: 'user', content: request.goal, at, source_ids: [] })
      this.repo.threads.save({ key: `local:${id}`, ref: trigger.threads[0]!, createdAt: at, lastAt: at,
        subscriptions: [], correlated: [], pending: [], meta: { label: request.title } })
      this.event(group, 'task.created')
      return id
    })
  }
  submitGoal(input: SubmitGoal, identity: CommandIdentity, defaultPermission?: PermissionMode): TaskGroupDetail {
    const request = GoalSchema.parse(input)
    return this.command(identity, 'goal', request, () => {
      const result = this.create({ title: request.goal.slice(0, 160), goal: request.goal, project_id: request.project_id,
        ...request.permission_mode || defaultPermission ? { permission_mode: request.permission_mode ?? defaultPermission } : {} }, { ...identity, idempotency_key: `goal-seed:${digest(identity.idempotency_key)}` })
      const group = this.require(result.task.id, identity.actor)
      this.records.attachments.bind(request.attachment_ids ?? [], group.id, identity.actor)
      if (request.attachment_ids?.length) this.event(group, 'attachments.added', { ids: request.attachment_ids, source: 'goal' })
      const selfCheck = /^(?:请|总控[，,：:]?|请总控[，,：:]?)?\s*(?:自检|检查(?:每个|所有|各个)?子\s*agent(?:的)?可达性)[。！!\s]*$/i.test(request.goal)
      group.mode = request.mode ?? 'agent'
      if (request.network_access !== undefined) group.network_access = request.network_access
      group.planning = { id: randomUUID(), kind: selfCheck ? 'self_check' : request.mode === 'plan' ? 'plan' : 'chat', state: 'queued', feedback: '', attachment_ids: request.attachment_ids ?? [] }
      this.event(group, selfCheck ? 'self_check.queued' : 'planning.queued')
      return group.id
    })
  }
  private requireProject(id: string, actor: string): void {
    const project = this.records.projects.get(id)
    if (!project || project.owner !== actor || project.deleted_at) throw new ClusterError(403, 'project_scope', '项目不存在、已删除或无权使用。')
  }
  assignProject(id: string, input: unknown, identity: CommandIdentity): TaskGroupDetail {
    const request = AssignProjectSchema.parse(input)
    return this.command(identity, `assign-project:${id}`, request, () => {
      const group = this.require(id, identity.actor)
      if (group.version !== request.expected_version) throw new ClusterError(409, 'version_conflict', '任务版本已变化，请刷新。')
      if (group.project_id) throw new ClusterError(409, 'project_assigned', '此任务已有明确项目归属。')
      if (['running', 'queued'].includes(group.planning?.state ?? '')) throw new ClusterError(409, 'planner_busy', '请等待总控结束当前处理后指定项目。')
      this.requireProject(request.project_id, identity.actor)
      group.project_id = request.project_id; group.version++
      const shared = this.records.projects.get(request.project_id)?.permission_mode
      if (shared && !group.envelope_id && !group.grant_id) group.permission_mode = shared
      this.event(group, 'task.project_assigned', { project_id: request.project_id })
      return id
    })
  }
  requestPlan(id: string, input: RequestPlan, identity: CommandIdentity): TaskGroupDetail {
    const request = RequestPlanSchema.parse(input)
    return this.command(identity, `request-plan:${id}`, request, () => {
      const group = this.require(id, identity.actor)
      if (group.draining_assignments?.length) throw new ClusterError(409, 'previous_running', '旧版调用尚未确认退出，请先核实。')
      this.check(group, request.expected_version, ['planning', 'awaiting_plan_approval', 'preparing_execution', 'awaiting_execution_approval', 'waiting_input', 'running', 'verifying', 'awaiting_delivery_approval', 'self_checked', 'replied', 'cancelled', 'completed'])
      const restarting = group.stage === 'cancelled' || group.stage === 'completed'
      let workspace_paths: string[] | undefined
      if (request.workspace_choice) {
        const candidate = this.execution?.integrationStatus?.(group)
        workspace_paths = conflictPaths(candidate, request.workspace_choice)
        if (!candidate?.can_decide || !workspace_paths)
          throw new ClusterError(409, 'integration_changed', '集成版本或授权已变化，请重新核对冲突后再提交处理意见。')
      }
      if (restarting && !request.feedback.trim() && !request.attachment_ids?.length)
        throw new ClusterError(400, 'message_required', '请发送新消息以重新唤起此任务。')
      if (group.pending_revision || group.planning?.state === 'queued' || group.planning?.state === 'running') throw new ClusterError(409, 'planner_busy', '总控正在处理此任务，请等待结果。')
      if (request.intent === 'diagnose' && (group.stage !== 'planning' || group.planning?.state !== 'failed' && group.planning?.kind !== 'diagnostic'))
        throw new ClusterError(409, 'diagnostic_unavailable', '当前没有可解释的总控调用故障。')
      this.rememberPlanningFailure(group)
      if (group.memory_boundary === undefined && group.mode === 'plan') {
        const legacy = this.records.legacyTransfers?.(id, group.owner) ?? []
        const original = legacy.find(entry => entry.text === group.goal)
        if (original || legacy.some(entry => entry.text === group.planning?.feedback)) {
          const decisions = legacy.flatMap(entry => entry.users)
          if (original && !decisions.length && !request.feedback.trim())
            throw new ClusterError(409, 'legacy_plan', '旧会议没有可确认的原始需求，请先补充业务目标与约束。')
          const goal = [...new Set([...(original ? [] : [group.goal]), ...decisions])].join('\n') || request.feedback
          if (goal.length > 16000) throw new ClusterError(409, 'legacy_plan', '旧会议需重新核对多条业务约束，请在会议室重新定稿。')
          group.goal = goal
          group.memory_boundary = this.repo.memory?.entries.last(group.id) ?? 0
        }
      }
      const retryKind = restarting ? group.mode === 'agent' ? 'chat' : 'plan'
        : group.planning?.retry_kind ?? (group.planning?.kind === 'diagnostic' ? group.mode === 'plan' ? 'plan' : 'chat' : group.planning?.kind ?? 'plan')
      const diagnostic = !restarting && request.intent !== 'retry' && (request.intent === 'diagnose' || group.planning?.kind === 'diagnostic')
      this.records.attachments.bind(request.attachment_ids ?? [], id, identity.actor)
      if (group.ticket_ids.length) appendMemory(this.repo.memory, { task_group_id: id, scope: MASTER_MEMORY_SCOPE,
        key: 'execution-before-plan:' + group.version, kind: 'execution.snapshot', actor: 'host', trust: 'context',
        content: JSON.stringify({ plan_id: group.plan_id, work_items: this.detail(id, identity.actor).work_items }), at: this.now(), source_ids: [] })
      if (['verifying', 'awaiting_delivery_approval'].includes(group.stage)) this.delivery.importLegacy(group)
      const base = group.plan_id && group.grant_id && this.records.plans.get(group.plan_id)
      group.version++
      if (!base) {
        group.stage = 'planning'
        group.previous_envelope_id = group.envelope_id ?? group.previous_envelope_id
        delete group.envelope_id; delete group.reply
        if (!diagnostic) delete group.blocker
      }
      group.planning = { id: randomUUID(), kind: diagnostic ? 'diagnostic' : base ? 'plan' : retryKind,
        ...(request.workspace_choice && { workspace_choice: request.workspace_choice, workspace_paths }),
        ...(base ? { base_hash: base.hash } : {}), state: 'queued', feedback: request.feedback,
        attachment_ids: request.attachment_ids ?? [],
        ...(diagnostic ? { retry_kind: retryKind } : {}) }
      if (request.attachment_ids?.length) this.event(group, 'attachments.added', { ids: request.attachment_ids, job_id: group.planning.id })
      if (request.feedback) appendMemory(this.repo.memory, { task_group_id: id, scope: '', key: 'feedback:' + group.planning.id,
        kind: 'user.feedback', actor: identity.actor, trust: 'user', content: request.feedback, at: this.now(), source_ids: [] })
      this.event(group, 'planning.queued', { feedback: request.feedback })
      return id
    })
  }
  /** Cancel only an unstarted task-chat job, leaving approval history intact. */
  withdrawPlanningWait(id: string, jobId: string) {
    const group = this.records.groups.get(id)
    if (!group || group.stage !== 'planning' || group.planning?.id !== jobId ||
      group.planning.kind !== 'chat' || group.planning.state !== 'queued')
      throw new ClusterError(409, 'resource_stale', '本次资源等待已结束。')
    group.planning.state = 'cancelled'
    group.blocker = '已撤回本次资源等待，未启动对话。'
    group.version++
    this.event(group, 'planning.cancelled', { job_id: jobId, reason: group.blocker })
  }
  /** Atomically claim a durable job before any provider request. */
  beginPlanning(id: string, jobId: string): TaskGroup | undefined {
    const group = this.records.groups.get(id)
    if (!group || group.stage !== 'planning' && !group.planning?.base_hash || group.planning?.id !== jobId || group.planning.state !== 'queued') return
    group.planning.state = 'running'; group.planning.started_at = this.now(); group.version++
    if (group.planning.workspace_choice && !conflictPaths(this.execution?.integrationStatus?.(group), group.planning.workspace_choice)) {
      group.planning.state = 'failed'
      group.planning.error = '集成版本已变化。请核对最新冲突后再提交意见。'
      this.event(group, 'planning.failed', { job_id: jobId, reason: group.planning.error })
      return
    }
    this.event(group, 'planning.started')
    return group
  }
  finishPlanning(id: string, jobId: string, output: unknown, source: NonNullable<PlanRevision['generated_by']>, blocks?: import('./visual-model.ts').VisualBlock[]): void {
    const group = this.records.groups.get(id)
    if (!group || group.stage !== 'planning' && !group.planning?.base_hash || group.planning?.id !== jobId || group.planning.state !== 'running') return
    if (group.planning.kind !== 'plan') {
      const result = chatOutputSchema(source.runtime, group.planning.kind).parse(output)
      if (group.planning.kind !== 'diagnostic') group.title = result.title
      group.reply = result.reply; group.planning.state = 'completed'; group.version++
      group.stage = group.planning.kind === 'diagnostic' ? 'planning' : group.planning.kind === 'self_check' ? 'self_checked' : 'replied'
      if (group.planning.kind !== 'diagnostic') delete group.blocker
      appendMemory(this.repo.memory, { task_group_id: id, scope: '', key: 'reply:' + jobId, kind: 'agent.reply', actor: 'orchestrator',
        role: 'orchestrator', trust: 'context', content: result.reply, blocks: blocks ?? result.blocks, at: this.now(), source_ids: [], ...outputOrigin(source.runtime, source) })
      this.event(group, group.stage === 'self_checked' ? 'self_check.finished' : 'agent.replied', { thread_id: source.thread_id, turn_id: source.turn_id })
      return
    }
    const base = group.planning.base_hash && this.records.plans.get(group.plan_id!)
    if (group.planning.base_hash && (!base || base.hash !== group.planning.base_hash))
      throw new ClusterError(409, 'revision_conflict', '本轮规划的基准已变化，未保存过期修订。')
    const result = base ? this.mergeProposal(group, base, output) : GeneratedPlanSchema.parse(output)
    if (!group.planning.base_hash) group.title = result.title ?? group.title
    group.planning.state = 'completed'
    this.records.groups.save(group)
    const { title: _title, blocks: _blocks, ...proposal } = result
    this.savePlan(id, { expected_version: group.version, ...proposal }, { actor: group.owner, idempotency_key: `planner-result:${jobId}` }, source)
    if (blocks?.length) appendMemory(this.repo.memory, { task_group_id: id, scope: '', key: 'plan-visual:' + jobId, kind: 'agent.reply', actor: 'orchestrator',
      role: 'orchestrator', trust: 'context', content: '工作计划：' + (result.title ?? group.title), blocks, at: this.now(), source_ids: [], thread_id: source.thread_id, turn_id: source.turn_id })
  }
  planningFailure(id: string, jobId: string, message: string, diagnostic?: import('./planning-error.ts').PlanningDiagnostic): void {
    const group = this.records.groups.get(id)
    if (!group || group.stage !== 'planning' && !group.planning?.base_hash || group.planning?.id !== jobId || group.planning.state !== 'running') return
    group.planning.state = 'failed'; group.planning.error = message; group.version++
    if (!group.planning.base_hash) group.blocker = message
    if (diagnostic) group.planning.diagnostic = diagnostic
    if (group.title === '总控正在创建任务…') group.title = group.goal.slice(0, 160)
    this.event(group, 'planning.failed', { job_id: jobId, reason: diagnostic?.read_reason ? diagnostic.message : message,
      ...(group.planning.base_hash ? { revision: true } : {}), ...(diagnostic ? { diagnostic } : {}) })
    this.rememberPlanningFailure(group)
  }
  private rememberPlanningFailure(group: TaskGroup): void {
    if (group.planning?.state !== 'failed' || !group.planning.error) return
    appendMemory(this.repo.memory, { task_group_id: group.id, scope: '', key: 'planning-failure:' + group.planning.id,
      kind: 'planning.failure', actor: 'host', trust: 'context', at: group.updated_at, source_ids: [],
      content: `总控调用失败：${group.planning.error}\n这是宿主记录的调用故障，不能据此认定任务已完成或授权执行。${group.planning.diagnostic ? '\n脱敏诊断：' + JSON.stringify(group.planning.diagnostic) : ''}` })
  }
  recordCheck(id: string, jobId: string, check: Reachability): void {
    const group = this.records.groups.get(id)
    if (!group || group.stage !== 'planning' && !group.planning?.base_hash || group.planning?.id !== jobId || group.planning.state !== 'running') return
    group.planning.checks = [...(group.planning.checks ?? []).filter(item => (item.agent_id ?? item.role) !== (check.agent_id ?? check.role)), check]
    this.event(group, 'self_check.result', { ...check, job_id: jobId })
  }
  /** Resolve the actual execution location before hashing either proposal. Never change a stored grant. */
  private workspacePolicy<T extends { tools: string[]; max_workers: number; workspace_mode?: 'isolated'; workspace_inputs?: string[] }>(steps: PlanStep[], scope: T): T {
    if (this.execution?.workspacePolicy !== 'host') return scope
    const resolved = { ...scope }
    if (requiresWorktree(steps, scope.max_workers, scope.tools.includes('native-read-only'))) {
      resolved.workspace_mode = 'isolated'
    } else {
      delete resolved.workspace_mode
      delete resolved.workspace_inputs
    }
    return resolved
  }
  private preparePlan(group: TaskGroup, request: ReturnType<typeof PlanSchema.parse>, source?: PlanRevision['generated_by']) {
    const id = group.id
    const directory = group.project_id ? this.records.projects.get(group.project_id)?.working_directory : undefined
    if (request.execution && (!directory || win32.resolve(request.execution.working_directory).toLowerCase() !== win32.resolve(directory).toLowerCase()))
      throw planError(new ClusterError(400, 'project_directory_mismatch', '总控执行设定必须使用已选择的项目文件夹。'),
        { field: 'execution.working_directory', message: directory ? '执行目录与项目目录不一致。' : '当前项目没有绑定执行目录。' })
    for (const step of request.steps) for (const reference of step.references ?? []) {
      if (referenceEntries(this.repo, group, reference).some(entry => entry.meeting_id || entry.actor === 'meeting'))
        throw planError(new ClusterError(409, 'meeting_reference', '会议结论仅供讨论参考，不能作为执行工单的历史原文。'),
          { stepId: step.id, field: 'references', message: '历史原文引用包含会议结论。' })
    }
    const reused = [...new Set(request.steps.flatMap(step => step.reuse_artifact_ids ?? []))]
    const artifacts = this.delivery.state(id).artifacts
    const references = request.steps.flatMap(step => step.reference_artifact_ids ?? [])
    // Locate the declaration in the submitted plan without echoing untrusted artifact IDs or file paths.
    const artifactError = (artifactId: string, description: string, message: string) => {
      const field = reused.includes(artifactId) ? 'reuse_artifact_ids' : 'reference_artifact_ids'
      const step = request.steps.find(s => s[field]?.includes(artifactId))!
      return planError(new ClusterError(409, 'delivery_reuse_invalid', description),
        { stepId: step.id, field: `${field}[${step[field]!.indexOf(artifactId)}]`, message })
    }
    for (const artifactId of new Set([...reused, ...references])) {
      const artifact = artifacts.find(item => item.id === artifactId), source = artifact && this.repo.tickets.get(artifact.ticket_id)
      if (!artifact || source?.cluster?.taskGroupId !== id || source.ended?.outcome !== 'completed'
        || !this.delivery.completedSource(source, artifact) || source.cluster.planHash !== artifact.plan_hash)
        throw artifactError(artifactId, '复用成果不存在、不属于当前任务或来源工作项未正常完成，请重新选择确定版本。',
          artifact ? '历史成果的来源不符合当前任务的完成与版本条件。' : '当前任务没有所声明的历史成果。')
      if (artifact.file && directory) {
        const file = artifact.file
        const current = file.root_id === fileRootId(directory, 'project') && !file.invalidated_at
          && fingerprint(locateFile(directory, file.relative_path).path)
        if (!current || current.sha256 !== artifact.sha256 || current.bytes !== artifact.bytes)
          throw artifactError(artifactId, '复用文件已变更或失效，请重新核实成果。', '历史文件已失效或与登记版本不一致。')
      }
    }
    checkPlanReviewers(request.steps, artifacts)
    if (this.execution?.workspacePolicy === 'host') prepareHostReports(request.steps)
    const revision = this.records.plans.count(id) + 1
    const { expected_version: _, ...data } = request
    if (data.execution) data.execution = this.workspacePolicy(request.steps, data.execution)
    const plan: PlanRevision = { id: randomUUID(), task_group_id: id, revision, created_at: this.now(),
      hash: digest({ task_group_id: id, revision, goal: group.goal, ...data }), ...data,
      previous_plan_id: group.plan_id, previous_envelope_id: group.envelope_id ?? group.previous_envelope_id,
      ...(source ? { generated_by: source } : {}) }
    if (!group.grant_id) this.delivery.checkPlanHandoffs(plan)
    return { plan, reused }
  }
  private prepareEnvelope(group: TaskGroup, plan: PlanRevision, request: ReturnType<typeof EnvelopeSchema.parse>, reviewed?: ExecutionEnvelope) {
    const id = group.id
    const { expected_version: _, ...requestedScope } = request
    const project = group.project_id ? this.records.projects.get(group.project_id) : undefined
    const mode = permissionMode(group.permission_mode)
    if (group.project_id) this.requireProject(group.project_id, group.owner)
    if (plan.execution && !project?.working_directory ||
      project?.working_directory && win32.resolve(project.working_directory).toLowerCase() !== win32.resolve(requestedScope.working_directory).toLowerCase())
      throw planError(new ClusterError(409, 'project_directory_mismatch', '执行范围与当前项目目录不一致，请重新核对。'),
        { field: 'execution.working_directory', message: '执行范围与当前项目目录不一致。' })
    if (group.network_access === false && requestedScope.network_access)
      throw planError(new ClusterError(409, 'network_scope', '本任务禁止工具联网，请保持禁网或向用户澄清。'),
        { field: 'execution.network_access', message: '任务禁止工具联网，计划声明 network_access=true。' })
    const resolved = this.workspacePolicy(plan.steps, { ...requestedScope, ...group.permission_mode ? { permission_mode: mode } : {},
      ...(project?.environment ? { environment: project.environment } : {}) })
    const managed = this.execution?.workspacePolicy === 'host' &&
      needsWorkspace(plan.steps, resolved.tools.includes('native-read-only'))
    if (reviewed) assertWorkspaceAccess(reviewed)
    const isolated = resolved.workspace_mode === 'isolated'
    const declared = isolated ? resolved.workspace_inputs ?? plan.execution?.workspace_inputs ?? [] :
      this.execution?.workspacePolicy === 'host' ? undefined : resolved.workspace_inputs ?? plan.execution?.workspace_inputs
    if (declared) {
      // Explicit read-only isolation also prepares a private tree, but never gains writable access.
      if (!resolved.workspace_mode) throw planError(new ClusterError(409, 'workspace_scope', '只有在独立工作区中执行时才能限定项目输入。'),
        { field: 'execution.workspace_inputs', message: '原目录只读任务请省略工作区输入。' })
      const artifacts = this.delivery.state(id).artifacts
      try { resolved.workspace_inputs = planWorkspaceInputs(plan.steps, declared, artifacts, resolved.tools.includes('native-read-only'), isolated) }
      catch (error) {
        if (!(error instanceof ClusterError)) throw error
        throw planError(new ClusterError(409, 'workspace_scope', '工作区输入、交接文件或写入目标含不可用的项目路径。'),
          { field: 'execution.workspace_inputs', message: '请核对全计划的项目相对路径及写入范围。' })
      }
    }
    const policy = isolated && group.project_id
      ? this.execution?.worktreePolicy?.(group.project_id, group.owner) : undefined
    if (isolated && !policy)
      throw planError(new ClusterError(409, 'workspace_git_required', '并发协作必须使用 Git Worktree。请总控通过本轮项目 Git 工具核对并启用 Worktree。'),
        { field: 'execution.workspace_inputs', message: '请先启用项目 Git Worktree，再提交并发计划。' })
    const scope = { ...resolved, ...(policy
      ? { workspace_access: 'worktree' as const, workspace_policy: policy, workspace_git_native: true as const }
      : managed && { workspace_access: 'direct' as const }),
      ...(managed && (!reviewed || reviewed.verification_reports) && plan.steps.some(independentVerification) &&
        { verification_reports: true as const }) }
    const needsPublication = plan.steps.some(step => step.write_paths?.length || step.output_files?.length ||
      writePaths(step, scope.tools.includes('native-read-only')).length)
    if ((managed || scope.workspace_mode) && (!project?.working_directory || project.environment?.kind === 'docker' ||
        needsPublication && !plan.steps.some(independentVerification)))
      throw planError(new ClusterError(409, 'workspace_scope', '开发任务需要绑定本机项目，文件写入还需独立验收。'),
        { field: 'execution.workspace_mode', message: '无法核对工作区边界或缺少文件独立验收。' })
    if (scope.environment?.kind !== undefined && scope.environment.kind !== 'local' && project?.working_directory !== scope.working_directory)
      throw planError(new ClusterError(400, 'project_directory_mismatch', '使用项目环境时，执行目录必须与项目文件夹一致。'),
        { field: 'execution.working_directory', message: '执行目录与项目环境绑定的目录不一致。' })
    if (scope.tools.includes('native-read-only')) {
      const writer = plan.steps.find(step => step.write_paths?.length || step.output_files?.length)
      if (writer) throw planError(new ClusterError(409, 'tool_scope', '只读范围与写入或文件交付要求冲突。'),
        { stepId: writer.id, field: writer.write_paths?.length ? 'write_paths' : 'output_files',
          message: 'execution.tools 为只读，当前步骤声明了写入或文件交付。' })
    }
    // Meeting previews have a validated project but no persisted task yet. Use the exact same scope at approval.
    const bindings = this.execution?.prepare(plan, scope, group).map(executableBinding)
    for (const target of plan.steps.flatMap(step => step.release_after_verification ?? [])) {
      const runtime = bindings?.find(b => b.step_id === target)?.configuration.agent.runtime
      if (!runtime || isApiRuntime(runtime))
        throw planError(new ClusterError(409, 'release_target_unavailable', '该工作项没有可独立释放的原生进程，请核对验收要求：' + target),
          { stepId: target, message: '指定的释放目标没有可独立释放的原生进程。' })
    }
    if (bindings) checkPlanReviewers(plan.steps, this.delivery.state(id).artifacts, bindings)
    const envelope: ExecutionEnvelope = { id: randomUUID(), task_group_id: id, plan_hash: plan.hash, created_at: this.now(),
      hash: digest({ task_group_id: id, plan_hash: plan.hash, ...scope, ...bindings ? { bindings } : {} }), ...scope, ...bindings ? { bindings } : {} }
    return envelope
  }
  private persistPlan(group: TaskGroup, plan: PlanRevision, reused: string[]) {
    const id = group.id
    this.records.plans.add(plan)
    this.rememberPlan(plan)
    if (group.grant_id) this.records.grants.revoke(group.grant_id, this.now())
    for (const ticketId of group.ticket_ids) this.stopTicket(ticketId)
    this.delivery.invalidate(id, true, reused)
    delete group.previous_envelope_id
    delete group.rework
    delete group.parallel_reworks
    delete group.pending_reworks
    delete group.blocked_items
    group.ticket_ids = []; group.plan_id = plan.id; group.version++; group.stage = 'awaiting_plan_approval'
    delete group.envelope_id; delete group.grant_id; delete group.blocker
    this.event(group, 'plan.revised', { revision: plan.revision, hash: plan.hash })
  }
  private rememberPlan(plan: PlanRevision) {
    const id = plan.task_group_id, source = plan.generated_by
    appendMemory(this.repo.memory, { task_group_id: id, scope: '', key: 'plan:' + plan.id, kind: 'plan', actor: source?.role ?? 'orchestrator',
      role: source?.role ?? 'orchestrator', trust: 'context', content: JSON.stringify({ ...plan, steps: plan.steps.map(({ references, ...step }) => step) }), at: plan.created_at, source_ids: [],
      ...source ? { thread_id: source.thread_id, turn_id: source.turn_id } : {} })
  }
  private persistEnvelope(group: TaskGroup, envelope: ExecutionEnvelope) {
    this.records.envelopes.add(envelope)
    group.envelope_id = envelope.id; group.version++
    if (group.stage !== 'awaiting_plan_approval') group.stage = 'awaiting_execution_approval'
    this.event(group, 'execution.prepared', { hash: envelope.hash })
  }
  private mergeProposal(group: TaskGroup, base: PlanRevision, proposal: unknown) {
    // A legacy complete response may only upsert. It cannot implicitly retire omitted steps.
    const request = group.planning?.base_hash === base.hash ? group.planning : undefined
    const directory = group.project_id && this.records.projects.get(group.project_id)?.working_directory
    const bound = boundBase(base, this.records.envelopes.get(group.envelope_id!), !!directory, this.delivery.state(group.id).artifacts)
    return mergeRevision(bound, { revision_request: { base_hash: request?.base_hash ?? base.hash,
      reason: request?.feedback || '更新主计划', links: [] }, ...(proposal as object) })
  }

  private reviewHash(group: TaskGroup, plan: PlanRevision) {
    const changes = plan.changes!
    const affected = new Set([...changes.changed, ...changes.downstream, ...changes.removed])
    const inputs = new Set(plan.steps.filter(s => affected.has(s.id)).flatMap(step =>
      [...step.depends_on, ...step.input_files?.map(f => f.from_step) ?? []]))
    const relevant = new Set(group.ticket_ids.filter(id => {
      const step = this.repo.tickets.get(id)?.cluster?.stepId
      return step && (affected.has(step) || inputs.has(step))
    }))
    const state = this.delivery.state(group.id)
    const origin = this.records.grants.get(group.grant_id!)
    const closed = group.stage === 'completed' && state.manifest?.plan_hash === origin?.plan_hash &&
      (state.manifest?.completed_at || state.manifest?.confirmed_at)
    return digest({ group: group.id, owner: group.owner, project: group.project_id, plan: group.plan_id,
      envelope: group.envelope_id, grant: group.grant_id, revoked: closed ? undefined : origin?.revoked_at, paused: group.paused,
      permission: group.permission_mode, network: group.network_access, boundary: group.memory_boundary,
      inputs: state.artifacts.filter(f => relevant.has(f.ticket_id)).map(f => [f.id, f.sha256, f.revision, f.file?.invalidated_at]),
      checks: [...state.checks, ...state.scenarios ?? []].filter(c => relevant.has(c.ticket_id)).map(c => [c.id, c.status, c.review_reason]),
      attempts: [...relevant].map(id => [id, this.repo.tickets.get(id)?.assignments.at(-1)?.id]) })
  }

  /** A fresh ticket after an interrupted handoff needs its own owner decision. Only the
   * host can supply these receipts. Bind them to the reviewed plan, then
   * recompute them inside the transaction that would issue the new grant. */
  private restartReview(group: TaskGroup, plan: PlanRevision, envelope: ExecutionEnvelope, tickets: Ticket[]) {
    const reviews: NonNullable<PlanRevision['restart_review']> = []
    for (const ticket of tickets) {
      const step = ticket.cluster?.stepId
      const last = ticket.assignments.at(-1)
      if (!step || last?.native?.state !== 'interrupted') continue
      const fresh = plan.changes?.actions?.some(a => a.step_id === step && a.action !== 'keep' && a.session === 'new') &&
        sameWorkItem(plan, step, ticket, key => this.records.plans.get(key))
      if (group.stage === 'cancelled' && fresh && ticket.ended?.outcome === 'stopped' && ticket.ended.by === 'human') {
        const proof = this.execution?.reviewCancelledHandoff?.(ticket, envelope)
        if (proof) reviews.push({ step_id: step, ...proof })
      }
      if (group.stage !== 'waiting_input' || !last.native.exit_unknown || !stalled(ticket)) continue
      // A one-for-one replacement has no prior_tickets link and can only start fresh.
      // Removing, splitting or merging the blocked operation cannot retire its hold.
      const replacement = plan.changes?.links.find(l => l.from.length === 1 && l.from[0] === step && l.to.length === 1)
      const target = fresh ? step : replacement?.to[0]
      if (!target || !plan.changes?.changed.includes(target)) continue
      const proof = this.execution?.reviewReworkExit?.(ticket, envelope)
      if (proof) reviews.push({ step_id: target, ...proof, exit_hold: { ticket_id: ticket.id, assignment_id: last.id } })
    }
    return reviews
  }

  private prepareRevision(group: TaskGroup, proposal: unknown, source?: PlanRevision['generated_by']) {
    const base = this.records.plans.get(group.plan_id!)!
    const old = this.records.envelopes.get(group.envelope_id!)!
    if (!old || !base || base.task_group_id !== group.id || old.task_group_id !== group.id || old.plan_hash !== base.hash)
      throw new ClusterError(409, 'target_conflict', '原计划与执行范围对应关系不明，不能自动切换。')
    const { title: _, blocks: __, revision_request, ...data } = this.mergeProposal(group, base, proposal)
    const { plan, reused } = this.preparePlan(group, PlanSchema.parse({ expected_version: group.version, ...data }), source)
    const { runtime, working_directory, tools, external_data, max_workers, network_access, workspace_mode, workspace_inputs } = old
    const scope = EnvelopeSchema.parse({ expected_version: group.version, ...data.execution ??
      { runtime, working_directory, tools, external_data, max_workers, network_access, workspace_mode, workspace_inputs } })
    const preview = this.prepareEnvelope(group, plan, scope)
    const tickets = group.ticket_ids.map(id => this.repo.tickets.get(id)!)
    let ancestor: PlanRevision | undefined = base
    const newIds = new Set(plan.steps.filter(s => !base.steps.some(b => b.id === s.id)).map(s => s.id))
    while (newIds.size && ancestor?.changes) {
      const reusedId = ancestor.changes.removed.find(id => newIds.has(id))
      if (reusedId) throw planError(new ClusterError(409, 'revision_conflict', '不能重复使用已退役的步骤编号：' + reusedId),
        { scope: 'delta', stepId: reusedId, field: 'id', message: '修订中的步骤编号已退役。' })
      ancestor = ancestor.previous_plan_id ? this.records.plans.get(ancestor.previous_plan_id) : undefined
    }
    if (tickets.some(t => !currentTicket(group, base.hash, t))) throw new ClusterError(409, 'target_conflict', '原工单归属不明。')
    const impact = revisionImpact(base, plan, revision_request, tickets, this.delivery.state(group.id), old, preview)
    Object.assign(plan, impact)
    if (group.planning?.workspace_choice && group.planning.base_hash === base.hash &&
        ['running', 'completed'].includes(group.planning.state)) {
      if (!conflictPaths(this.execution?.integrationStatus?.(group), group.planning.workspace_choice))
        throw new ClusterError(409, 'integration_changed', '集成版本已变化，请重新核对冲突后再安排修订。')
      plan.workspace_choice = group.planning.workspace_choice
      plan.workspace_feedback = group.planning.feedback
      plan.workspace_paths = group.planning.workspace_paths
    }
    this.delivery.checkRevisionInputs(group, plan, reused)
    const publication = this.delivery.inheritedPublication(group, plan, preview)
    if (publication) plan.inherited_publication = publication
    previewContinuations(group, base, plan, preview, tickets, revision_request, this.execution)
    // Reassignment alone can normalize a session choice to "new". It cannot
    // substitute for an explicit decision to replace interrupted work.
    const reviews = this.restartReview(group, plan, old, tickets).filter(item =>
      item.exit_hold && revision_request.links.some(link => link.to.includes(item.step_id)) ||
      revision_request.actions?.some(action => action.step_id === item.step_id && action.session === 'new'))
    if (reviews.length) plan.restart_review = reviews
    plan.review_hash = this.reviewHash(group, plan)
    plan.hash = this.revisionDigest(plan)
    const envelope = this.prepareEnvelope(group, plan, scope)
    return { group, plan, envelope, reused }
  }

  private revisionDigest(plan: PlanRevision) {
    // Random preview IDs, timestamp and the observed progress of other branches are outside the reviewed content.
    const { id, hash, created_at, baseline, ...reviewed } = plan
    return digest(reviewed)
  }

  private stageRevision(group: TaskGroup, plan: PlanRevision, envelope: ExecutionEnvelope) {
    this.records.plans.add(plan)
    this.records.envelopes.add(envelope)
    group.pending_revision = { plan_id: plan.id, envelope_id: envelope.id, stage: 'plan', version: ++group.version }
    this.event(group, 'revision.proposed', { revision: plan.revision, hash: plan.hash, base_hash: plan.changes!.base_hash })
  }

  cancelRevision(id: string, input: Versioned, identity: CommandIdentity) {
    const request = VersionSchema.parse(input)
    return this.command(identity, 'cancel-revision:' + id, request, () => {
      const group = this.require(id, identity.actor)
      // An owner may still dismiss the expired draft from the refreshed view.
      // This only annotates history. It does not invalidate a new closing call.
      if (!group.pending_revision && group.stage === 'verifying' && group.version === request.expected_version) {
        const last = this.records.events.recent(id).find(e => e.version === group.version && e.type.startsWith('revision.'))
        if (last?.type === 'revision.expired') {
          this.event(group, 'revision.cancelled', { plan_id: last.data.plan_id, expired: true })
          return id
        }
      }
      if (group.version !== request.expected_version || !group.pending_revision &&
        !(group.planning?.base_hash && ['queued', 'running'].includes(group.planning.state)))
        throw new ClusterError(409, 'revision_expired', '修订已变化或已结束。')
      const plan_id = group.pending_revision?.plan_id
      delete group.pending_revision
      if (group.planning?.base_hash) group.planning.state = 'cancelled'
      group.version++
      this.event(group, 'revision.cancelled', { plan_id })
      return id
    })
  }

  /** Called after rolling back a matching approval whose reviewed inputs changed.
   * An old browser request or a rejected hash must never discard a newer draft. */
  expireRevision(id: string, planId: string, actor: string) {
    const group = this.require(id, actor)
    if (group.stage !== 'verifying' || group.paused || group.pending_revision?.plan_id !== planId ||
        !group.ticket_ids.every(key => this.repo.tickets.get(key)?.ended?.outcome === 'completed')) return
    delete group.pending_revision
    group.version++
    this.event(group, 'revision.expired', { plan_id: planId })
  }

  private decideRevision(group: TaskGroup, request: ApproveStage, identity: CommandIdentity) {
    const pending = group.pending_revision!, id = group.id
    const plan = this.records.plans.get(pending.plan_id)!, envelope = this.records.envelopes.get(pending.envelope_id!)!
    if (!plan || plan.task_group_id !== id || !envelope || envelope.task_group_id !== id || envelope.plan_hash !== plan.hash ||
      pending.stage !== request.stage || request.expected_version < pending.version || request.expected_version > group.version ||
      request.target_hash !== (pending.stage === 'plan' ? plan.hash : envelope.hash) ||
      request.execution_hash && request.execution_hash !== envelope.hash)
      throw new ClusterError(409, 'target_conflict', '修订确认对象已变化，请重新核对。')
    const approval = { id: randomUUID(), task_group_id: id, ...request, actor: identity.actor, at: this.now() }
    this.records.approvals.add(approval)
    group.version++
    if (request.decision === 'reject') {
      delete group.pending_revision
      this.event(group, 'revision.rejected', { stage: request.stage, hash: request.target_hash })
      return
    }
    if (plan.workspace_choice && !conflictPaths(this.execution?.integrationStatus?.(group), plan.workspace_choice))
      throw new ExpiredRevision(plan.id, '冲突依据已变化，请根据最新集成结果重新核对并修订。')
    this.delivery.refresh(id)
    const base = this.records.plans.get(group.plan_id!)!, original = this.records.grants.get(group.grant_id!)
    if (!base || plan.hash !== this.revisionDigest(plan) || base.id !== plan.previous_plan_id || base.hash !== plan.changes?.base_hash || plan.review_hash !== this.reviewHash(group, plan)
      || !original || original.task_group_id !== id || original.plan_hash !== base.hash
      || original.envelope_hash !== this.records.envelopes.get(group.envelope_id!)?.hash
      || original.revoked_at && !['completed', 'cancelled'].includes(group.stage))
      throw new ExpiredRevision(plan.id, '基准计划、受影响的输入、暂停状态或原授权已变化，请重新审阅。')
    const { runtime, working_directory, tools, external_data, max_workers, network_access, workspace_mode, workspace_inputs } = envelope
    const live = this.prepareEnvelope(group, plan, EnvelopeSchema.parse({ expected_version: group.version,
      runtime, working_directory, tools, external_data, max_workers, network_access, workspace_mode, workspace_inputs }), envelope)
    if (!matchesApproval(envelope, live)) throw new ExpiredRevision(plan.id, '执行范围、环境或成员已变化，请重新审阅。')
    const { reused } = this.preparePlan(group, PlanSchema.parse({ expected_version: group.version, steps: plan.steps, execution: plan.execution }))
    this.delivery.checkRevisionInputs(group, plan, reused)
    if (this.delivery.inheritedPublication(group, plan, envelope)?.basis !== plan.inherited_publication?.basis)
      throw new ExpiredRevision(plan.id, '沿用的文件或集成版本已变化，请重新核对修订。')
    // Previously staged split/merge proposals may still carry a cross-step resume request.
    for (const [step, id] of Object.entries(plan.prior_tickets ?? {})) {
      const source = this.repo.tickets.get(id)
      if (!source || !currentTicket(group, base.hash, source) || !sameWorkItem(plan, step, source, key => this.records.plans.get(key)))
        throw new ClusterError(409, 'revision_conflict', '修订中的接续来源与原工作项不符，请重新修订：' + step)
    }
    if (request.stage === 'plan') {
      pending.stage = 'execution'
      pending.version = group.version
      this.event(group, 'approval.approved', { stage: 'plan', hash: plan.hash })
      if (request.execution_hash) this.decideRevision(group, { stage: 'execution', decision: 'approve',
        target_hash: envelope.hash, expected_version: group.version, acknowledged_restart: request.acknowledged_restart }, identity)
      return
    }
    const inherited = new Set(Object.values(plan.inherited_tickets!))
    const oldIds = group.ticket_ids, prior = group.continuity ?? {}
    const next: NonNullable<TaskGroup['continuity']> = {}
    const draining: Record<string, string[]> = {}
    const previousScope = this.records.envelopes.get(group.envelope_id!)!
    const reviewed = new Set<string>()
    const exits = new Map<string, string>()
    if (plan.restart_review?.length) {
      if (!request.acknowledged_restart)
        throw new ClusterError(409, 'restart_review_required', '请在工作台核对工作项的历史操作，选择“确认并新建会话执行”。')
      const live = this.restartReview(group, plan, previousScope, oldIds.map(id => this.repo.tickets.get(id)!))
      if (digest(live) !== digest(plan.restart_review))
        throw new ExpiredRevision(plan.id, '旧操作的退出或交接记录已变化。请重新核实并提交修订。')
      for (const item of live) {
        if (item.exit_hold) exits.set(item.exit_hold.ticket_id, item.exit_hold.assignment_id)
        else reviewed.add(plan.prior_tickets![item.step_id]!)
      }
    }
    const unconfirmed: string[] = []
    for (const id of oldIds) {
      const ticket = this.repo.tickets.get(id)!
      if (!currentTicket(group, base.hash, ticket)) throw new ClusterError(409, 'target_conflict', '原工单身份已变化。')
      if (plan.rebound_steps?.includes(ticket.cluster.stepId) && !unstarted(ticket))
        throw new ExpiredRevision(plan.id, '待换绑工作项已开始执行，请核对最新结果：' + ticket.cluster.stepId)
      if (inherited.has(id)) {
        const link = prior[id] ?? { plan_hash: ticket.cluster.planHash, step_id: ticket.cluster.stepId,
          grant_id: group.grant_id!, envelope_id: group.envelope_id! }
        if (plan.inherited_tickets![link.step_id] !== id || link.step_id !== ticket.cluster.stepId ||
          (!original.revoked_at && this.records.grants.get(link.grant_id)?.revoked_at))
          throw new ClusterError(409, 'target_conflict', '沿用工单的授权已变化。')
        const attempt = ticket.assignments.at(-1)
        if (!ticket.ended && (!sameStepBinding(previousScope, envelope, link.step_id) ||
            attempt?.native && ['running', 'starting'].includes(attempt.native.state) &&
            digest(executionBoundary(previousScope)) !== digest(executionBoundary(envelope))))
          throw new ExpiredRevision(plan.id, '沿用工作项授权或成员已变化，请重新核实：' + link.step_id)
        // A queued ticket may have been created in v1 but actually started in v2. Retain
        // the grant used to start that operation across v3, not a stale v1 grant.
        const started = attempt?.native?.execution
        next[id] = started && started.grant_id === group.grant_id && started.envelope_id === previousScope.id
          ? { ...link, grant_id: started.grant_id, envelope_id: started.envelope_id } : link
        continue
      }
      const last = ticket.assignments.at(-1)
      if (last && this.execution?.active?.(last.id) && !last.native?.exit_unknown) {
        // The stop is posted after commit. Keep an explicit wait for this operation and all conflicting readers/writers.
        const old = ticket.cluster.supplement?.step ?? base.steps.find(s => s.id === ticket.cluster.stepId)!
        const writes = writePaths(old, previousScope.tools.includes('native-read-only')).map(path => projectFileScope(previousScope.working_directory, path))
        const destinations = plan.changes!.links.find(l => l.from.includes(old.id))?.to ?? [old.id]
        draining[last.id] = plan.steps.filter(step => destinations.includes(step.id) ||
          step.exclusive_resources?.some(key => old.exclusive_resources?.includes(key)) ||
          [...writePaths(step, envelope.tools.includes('native-read-only')), ...step.input_files?.map(f => f.path) ?? []]
            .some(path => writes.some(old => pathsOverlap(old, projectFileScope(envelope.working_directory, path))))).map(s => s.id)
        continue
      }
      // Only a newly approved operation can supersede a failed strict load. Do not edit the failed attempt.
      const fresh = plan.prior_tickets?.[ticket.cluster.stepId] === ticket.id &&
        plan.changes!.actions?.some(a => a.step_id === ticket.cluster.stepId && a.session === 'new' && a.action !== 'keep') === true
      const unsent = last?.native?.state === 'interrupted' && fresh && this.execution?.canReplaceUnsent?.(ticket, fresh)
      if (last && (
        !last.native && ticket.assignments.length === 1 && !ticket.cluster.supplement &&
          group.blocked_items?.some(b => b.kind === 'preflight' && b.ticket_id === id) &&
          this.execution?.canReplaceUnsent?.(ticket, fresh) !== true ||
        ['starting', 'running'].includes(last.native?.state ?? '') || last.native?.state === 'interrupted' && !unsent && !reviewed.has(id) && exits.get(id) !== last.id ||
        last.state === 'running' && !stalled(ticket) || last.native?.exit_unknown && exits.get(id) !== last.id ||
        last.native?.state === 'failed' && !(stalled(ticket) && this.returnedReport(ticket)) &&
          !replayProof(ticket, key => this.execution?.recovery?.(key))))
        unconfirmed.push(ticket.cluster.stepId)
    }
    if (unconfirmed.length) throw new ClusterError(409, 'previous_running',
      '尚未确认安全退出或缺少安全替换依据。请核对以下工作项的退出、提交和文件交接记录：' + unconfirmed.join('、') +
      (group.stage === 'cancelled' ? '。原任务已取消，需在新修订中明确选择新建会话并重新核验。' : '。'))
    if (Object.keys(draining).length) {
      group.draining_steps = draining
      group.draining_assignments = Object.keys(draining)
    }
    if (Object.keys(next).length !== inherited.size) throw new ClusterError(409, 'target_conflict', '沿用工单已变化。')
    for (const id of oldIds) if (!inherited.has(id) && !this.repo.tickets.get(id)?.ended) this.stopTicket(id)
    const { id: envelopeId, plan_hash, task_group_id, hash, created_at, bindings, ...scope } = envelope
    const grant = { id: randomUUID(), task_group_id, approval_id: approval.id, plan_hash, envelope_hash: hash, scope,
      ...delegationGrant(envelope), created_at: this.now() }
    this.records.grants.add(grant)
    for (const assignment of exits.values())
      (group.reconciled_exits ??= {})[assignment] = { plan_id: plan.id, grant_id: grant.id }
    // A completed/cancelled plan's grants stay revoked. Only this new approval can authorize future work.
    if (original.revoked_at) for (const link of Object.values(next)) Object.assign(link, { grant_id: grant.id, envelope_id: envelopeId })
    this.revokeAll(group, new Set(Object.values(next).map(link => link.grant_id)))
    const budget = this.budget(group)
    group.automation![plan.hash] = structuredClone(budget)
    group.continuity = next
    group.plan_id = plan.id; group.envelope_id = envelopeId; group.grant_id = grant.id
    group.ticket_ids = [...inherited]
    const waiting = group.ticket_ids.filter(id => {
      const t = this.repo.tickets.get(id)!
      const attempt = t.assignments.at(-1)
      return (t.ended?.outcome === 'completed' || !t.ended && attempt?.state === 'running' &&
        ['starting', 'running'].includes(attempt.native?.state ?? '')) &&
        (group.pending_inputs?.includes(id) || plan.changes!.downstream.includes(t.cluster!.stepId))
    })
    if (waiting.length) group.pending_inputs = waiting
    else delete group.pending_inputs
    group.blocked_items = group.blocked_items?.filter(item => inherited.has(item.ticket_id))
    const ongoing = rounds(group).filter(r => r.processed.some(id => inherited.has(id))).map(r => ({ ...r,
      plan_hash: plan.hash, processed: r.processed.filter(id => inherited.has(id)), reviewers: r.reviewers.filter(id => inherited.has(id)) }))
    group.rework = ongoing.shift(); group.parallel_reworks = ongoing
    if (group.pending_reworks) {
      group.pending_reworks = group.pending_reworks.map(r => ({ ...r, ticket_ids: r.ticket_ids.filter(id => inherited.has(id)),
        reviewers: r.reviewers.filter(id => inherited.has(id)) })).filter(r => r.ticket_ids.length)
      if (!group.pending_reworks.length) delete group.pending_reworks
    }
    delete group.pending_revision
    if (!group.paused) delete group.blocker
    group.stage = 'waiting_input'
    if (plan.goal) group.goal = plan.goal
    this.createTickets(group)
    const sources = group.recovery_sources ?? {}
    for (const ticketId of group.ticket_ids) {
      const step = this.repo.tickets.get(ticketId)!.cluster!.stepId
      const link = plan.changes!.links.find(link => link.to.includes(step))
      const from = link?.from ?? [step]
      const priorIds = oldIds.filter(id => id !== ticketId && from.includes(this.repo.tickets.get(id)!.cluster!.stepId))
      if (priorIds.length) sources[ticketId] = [...new Set(priorIds.flatMap(id => [id, ...sources[id] ?? []]))]
      if (link && (link.from.length > 1 || link.to.length > 1)) {
        const definition = plan.steps.find(s => s.id === step)
        if (definition && independentVerification(definition))
          (group.regrouped_verification ??= {})[ticketId] = verificationStandard(definition)
      }
    }
    group.recovery_sources = sources
    this.rememberPlan(plan)
    this.delivery.revise(group, reused)
    this.event(group, 'approval.approved', { stage: 'execution', hash: envelope.hash })
    this.event(group, 'revision.applied', { revision: plan.revision, hash: plan.hash, inherited: [...inherited],
      activated: group.ticket_ids.map(ticket_id => {
        const ticket = this.repo.tickets.get(ticket_id)!
        return { ticket_id, step_id: ticket.cluster!.stepId, attempts: ticket.assignments.length, outcome: ticket.ended?.outcome }
      }) })
    if (this.execution && !group.paused && !group.dispatch_pending) this.dispatch(id)
  }

  private revokeAll(group: TaskGroup, retain = new Set<string>()) {
    for (const id of new Set([group.grant_id, ...Object.values(group.continuity ?? {}).map(link => link.grant_id)]))
      if (id && !retain.has(id)) this.records.grants.revoke(id, this.now())
  }

  /** Pure preflight. In particular no task, delivery invalidation, attachment move or ticket stop. */
  previewMeetingPlan(input: import('./model.ts').MeetingPlanInput) {
    const { task_id: id, task_version, owner, project_id, proposal, source } = input
    this.requireProject(project_id, owner)
    const current = this.records.groups.get(id)
    if (current ? current.deleted_at || current.project_id !== project_id || current.owner !== owner || current.version !== task_version
      || current.mode !== 'plan' || ['cancelling', 'delivering'].includes(current.stage) || current.draining_assignments?.length
      || ['running', 'queued'].includes(current.planning?.state ?? '') : task_version !== undefined)
      throw new ClusterError(409, 'version_conflict', '任务归属、状态或版本已变更，请重新核对。')
    const group: TaskGroup = { ...(current ?? { id, owner, project_id, version: 1, stage: 'planning', ticket_ids: [],
      created_at: this.now(), updated_at: this.now(), trigger_id: 'local:' + id }), title: input.title, goal: proposal.goal,
      permission_mode: current?.permission_mode ?? this.records.projects.get(project_id)?.permission_mode ?? input.permission_mode ?? 'ask',
      network_access: current?.network_access === false ? false : input.network_access }
    if (current?.grant_id) {
      if (current.pending_revision) throw new ClusterError(409, 'revision_pending', '请先处理当前待审修订。')
      return this.prepareRevision(current, proposal, source)
    }
    const request = PlanSchema.parse({ ...proposal, expected_version: group.version })
    const { plan, reused } = this.preparePlan(group, request, source)
    if (!request.execution) throw planError(new ClusterError(400, 'execution_required', '会议计划缺少执行范围。'),
      { field: 'execution', message: '会议计划缺少执行范围。' })
    const envelope = this.prepareEnvelope(group, plan, { ...request.execution, expected_version: group.version })
    return { plan, envelope, group, reused }
  }
  adoptMeetingPlan(input: import('./model.ts').MeetingPlanInput, reviewed: { plan: PlanRevision; envelope: ExecutionEnvelope }, identity: CommandIdentity) {
    const { group, plan, envelope, reused } = this.previewMeetingPlan(input)
    if (identity.actor !== group.owner || reviewed.plan.hash !== plan.hash || reviewed.envelope.hash !== envelope.hash)
      throw new ClusterError(409, 'target_conflict', '计划、执行范围或成员已变化，请重新定稿。')
    const id = group.id
    if (plan.changes) {
      group.dispatch_pending = true
      this.stageRevision(group, { ...plan, id: reviewed.plan.id, created_at: reviewed.plan.created_at },
        { ...envelope, id: reviewed.envelope.id, created_at: reviewed.envelope.created_at })
      return this.approve(id, { stage: 'plan', decision: 'approve', expected_version: group.version,
        target_hash: plan.hash, execution_hash: envelope.hash }, identity)
    }
    if (input.task_version === undefined) {
      this.create({ title: group.title, goal: group.goal, permission_mode: group.permission_mode, project_id: group.project_id },
        { actor: group.owner, idempotency_key: 'meeting-seed:' + plan.id }, id)
    } else {
      if (['verifying', 'awaiting_delivery_approval'].includes(group.stage)) this.delivery.importLegacy(group)
      const active = group.ticket_ids.flatMap(ticket => this.repo.tickets.get(ticket)?.assignments
        .filter(a => this.execution?.active?.(a.id)).map(a => a.id) ?? [])
      if (active.length) group.draining_assignments = active
    }
    group.mode = 'plan'
    group.memory_boundary = this.repo.memory?.entries.last(id) ?? 0
    group.dispatch_pending = true
    delete group.paused
    delete group.reply
    delete group.planning
    this.persistPlan(group, { ...plan, id: reviewed.plan.id, created_at: reviewed.plan.created_at }, reused)
    this.persistEnvelope(group, { ...envelope, id: reviewed.envelope.id, created_at: reviewed.envelope.created_at })
    return this.approve(id, { stage: 'plan', decision: 'approve', expected_version: group.version,
      target_hash: plan.hash, execution_hash: envelope.hash }, identity)
  }
  savePlan(id: string, input: SavePlan, identity: CommandIdentity, source?: PlanRevision['generated_by']): TaskGroupDetail {
    return this.command(identity, `plan:${id}`, input, () => {
      const group = this.require(id, identity.actor)
      if (group.grant_id) {
        if (group.draining_assignments?.length) throw new ClusterError(409, 'previous_running', '旧版调用尚未确认退出，请先核实。')
        if (group.pending_revision) throw new ClusterError(409, 'revision_pending', '请先确认或放弃待审修订。')
        this.check(group, input.expected_version, ['waiting_input', 'verifying', 'running', 'awaiting_delivery_approval', 'completed', 'cancelled'])
        const { expected_version: _, ...proposal } = input
        this.delivery.refresh(id)
        const candidate = this.prepareRevision(group, proposal, source)
        if (group.planning?.base_hash) group.planning.state = 'completed'
        this.stageRevision(group, candidate.plan, candidate.envelope)
        return id
      }
      const request = PlanSchema.parse(input)
      if (group.draining_assignments?.length) throw new ClusterError(409, 'previous_running', '旧版调用尚未确认退出，请先核实。')
      if (group.planning && group.planning.kind !== 'plan') throw new ClusterError(409, 'plan_mode_required', '只有已进入正式规划流程的任务才能保存执行计划。')
      this.check(group, request.expected_version, ['planning', 'awaiting_plan_approval', 'preparing_execution', 'awaiting_execution_approval', 'waiting_input'])
      const { plan, reused } = this.preparePlan(group, request, source)
      const envelope = request.execution && this.prepareEnvelope(group, plan, { ...request.execution, expected_version: group.version })
      this.persistPlan(group, plan, reused)
      if (envelope) this.persistEnvelope(group, envelope)
      return id
    })
  }
  saveEnvelope(id: string, input: SaveEnvelope, identity: CommandIdentity): TaskGroupDetail {
    const request = EnvelopeSchema.parse(input)
    return this.command(identity, `envelope:${id}`, request, () => {
      const group = this.require(id, identity.actor)
      if (group.pending_revision) {
        const pending = group.pending_revision, plan = this.records.plans.get(pending.plan_id)!
        const reviewed = this.records.envelopes.get(pending.envelope_id!)!
        const next = this.prepareEnvelope(group, plan, request, reviewed)
        if (group.version !== request.expected_version || next.hash !== reviewed.hash)
          throw new ClusterError(409, 'target_conflict', '变更执行范围会影响沿用的工作项，请在本次修订中明确提出并重新核对。')
        return id
      }
      this.check(group, request.expected_version, ['awaiting_plan_approval', 'preparing_execution', 'awaiting_execution_approval'])
      const plan = this.records.plans.get(group.plan_id!)!
      this.persistEnvelope(group, this.prepareEnvelope(group, plan, request))
      return id
    })
  }
  approve(id: string, input: ApproveStage, identity: CommandIdentity): TaskGroupDetail {
    const request = ApprovalSchema.parse(input)
    return this.command(identity, `approval:${id}`, request, () => {
      const group = this.require(id, identity.actor)
      if (request.acknowledged_restart && (request.decision !== 'approve' || request.stage === 'delivery' ||
        !group.pending_revision || !this.records.plans.get(group.pending_revision.plan_id)?.restart_review?.length))
        throw new ClusterError(409, 'target_conflict', '当前确认对象与已核对的停止记录不符，请重新审阅。')
      if (group.pending_revision && request.stage !== 'delivery') {
        this.decideRevision(group, request, identity)
        return id
      }
      const stages = { plan: 'awaiting_plan_approval', execution: 'awaiting_execution_approval', delivery: 'awaiting_delivery_approval' } as const
      this.check(group, request.expected_version, [stages[request.stage]])
      if (request.stage === 'delivery') {
        this.delivery.confirm(group, request.target_hash, identity.actor, request.decision)
        this.records.approvals.add({ id: randomUUID(), task_group_id: id, ...request, actor: identity.actor, at: this.now() })
        group.version++; delete group.blocker
        group.stage = request.decision === 'approve' ? 'completed' : 'verifying'
        if (request.decision === 'reject') group.blocker = '交付已退回，请向总控说明修改要求，安排返工及重新验收。'
        if (request.decision === 'approve') this.revokeAll(group)
        this.event(group, `delivery.${request.decision === 'approve' ? 'completed' : 'rejected'}`, { hash: request.target_hash, actor: identity.actor })
        return id
      }
      const target = request.stage === 'plan' ? this.records.plans.get(group.plan_id!) : this.records.envelopes.get(group.envelope_id!)
      if (request.decision === 'approve' && group.memory_boundary === undefined && group.mode === 'plan'
        && this.records.legacyTransfers?.(id, group.owner).some(entry => entry.text === group.goal || entry.text === group.planning?.feedback))
        throw new ClusterError(409, 'legacy_plan', '旧会议草稿不能直接授权，请按原始需求重新定稿。')
      if (!target || target.hash !== request.target_hash) throw new ClusterError(409, 'target_conflict', '确认对象已失效，请检查最新版本。')
      const prepared = group.envelope_id && this.records.envelopes.get(group.envelope_id)
      if (request.execution_hash && (!prepared || prepared.hash !== request.execution_hash || prepared.plan_hash !== target.hash))
        throw new ClusterError(409, 'target_conflict', '执行范围已变化，请重新审阅计划与执行范围。')
      // A legacy plan-only decision never authorizes an envelope left over from a prior revision.
      if (prepared && request.decision === 'approve' && (request.stage === 'execution' || !request.execution_hash && prepared.plan_hash === target.hash)) {
        const plan = this.records.plans.get(group.plan_id!)!
        if (plan.hash !== prepared.plan_hash) throw new ClusterError(409, 'target_conflict', '执行范围属于旧计划，请重新设置。')
        if (plan.steps.some(step => step.reuse_artifact_ids?.length || step.reference_artifact_ids?.length))
          this.preparePlan(group, PlanSchema.parse({ expected_version: group.version, steps: plan.steps }))
        const { runtime, working_directory, tools, external_data, max_workers, network_access, workspace_mode, workspace_inputs } = prepared
        const live = this.prepareEnvelope(group, plan, EnvelopeSchema.parse({ expected_version: group.version,
          runtime, working_directory, tools, external_data, max_workers, network_access, workspace_mode, workspace_inputs }), prepared)
        if (!matchesApproval(prepared, live)) throw new ClusterError(409, 'target_conflict', '执行范围、环境或成员已变化，请重新审阅。')
      }
      const approval = { id: randomUUID(), task_group_id: id, ...request, actor: identity.actor, at: this.now() }
      this.records.approvals.add(approval)
      group.version++
      if (request.decision === 'reject') {
        group.stage = 'planning'; delete group.envelope_id; delete group.blocker
      } else if (request.stage === 'plan') group.stage = prepared ? 'awaiting_execution_approval' : 'preparing_execution'
      else {
        const envelope = target as ExecutionEnvelope
        const grant = { id: randomUUID(), task_group_id: id, approval_id: approval.id, plan_hash: envelope.plan_hash,
          envelope_hash: envelope.hash, ...delegationGrant(envelope), scope: { runtime: envelope.runtime, working_directory: envelope.working_directory,
            ...envelope.permission_mode ? { permission_mode: envelope.permission_mode } : {},
            tools: envelope.tools, external_data: envelope.external_data, max_workers: envelope.max_workers,
            ...(envelope.workspace_mode ? { workspace_mode: envelope.workspace_mode } : {}),
            ...(envelope.workspace_inputs && { workspace_inputs: envelope.workspace_inputs }),
            ...(envelope.workspace_access ? { workspace_access: envelope.workspace_access } : {}),
            ...(envelope.workspace_git_native && { workspace_git_native: true as const }),
            ...(envelope.workspace_policy && { workspace_policy: envelope.workspace_policy }),
            ...(envelope.verification_reports && { verification_reports: true as const }),
            ...envelope.environment ? { environment: envelope.environment } : {},
            ...envelope.network_access !== undefined ? { network_access: envelope.network_access } : {} }, created_at: this.now() }
        this.records.grants.add(grant); group.grant_id = grant.id
        // An approved scope is authority, not evidence that a provider is connected or a session is running.
        group.stage = 'waiting_input'; group.blocker = DISPATCH_PENDING
        if (group.dispatch_pending && this.execution) group.blocker = group.draining_assignments?.length ? '等待旧版原生调用确认退出。' : '已授权，等待调度。'
        this.createTickets(group)
      }
      this.event(group, `approval.${request.decision === 'approve' ? 'approved' : 'rejected'}`, { stage: request.stage, hash: target.hash })
      if (request.stage === 'plan' && request.decision === 'approve' && !prepared && (target as PlanRevision).execution)
        this.saveEnvelope(id, { ...(target as PlanRevision).execution!, expected_version: group.version },
          { actor: identity.actor, idempotency_key: `plan-execution:${approval.id}` })
      if (request.execution_hash) this.approve(id, { expected_version: group.version, stage: 'execution',
        target_hash: request.execution_hash, decision: 'approve' }, { actor: identity.actor, idempotency_key: `combined-execution:${approval.id}` })
      if (request.stage === 'execution' && request.decision === 'approve' && this.execution && !group.dispatch_pending) this.dispatch(group.id)
      return id
    })
  }
  private supplements(group: TaskGroup, { plan, envelope, verify }: ReturnType<ClusterCommands['currentAuthority']>,
    request?: { step_id?: string; instruction?: string }, incidentReview = false, preflight?: DeliveryPreflight) {
    if (!this.execution || group.mode === 'agent' || !(group.stage === 'verifying' || group.stage === 'waiting_input' &&
      group.blocked_items?.some(item => item.kind === 'acceptance'))) return []
    if ((group.stage === 'waiting_input' || group.ticket_ids.some(id => this.repo.tickets.get(id)?.ended?.outcome !== 'completed'))
      && !this.delivery.hasAcceptanceHold(group)) return []
    const proposals = this.delivery.supplementProposals(group, undefined, incidentReview, error => {
      if (request) throw error
      if (preflight) preflight.verification_unavailable = error.message
    })
    if (request && !request.step_id && proposals.length > 1)
      throw new ClusterError(409, 'verification_ambiguous', '有多个验收工作项，请指定补验步骤。')
    const candidates: NonNullable<NonNullable<Ticket['cluster']>['supplement']>[] = []
    const instruction = request?.instruction
    for (const { round, targets, items } of proposals) {
      if (request?.step_id && request.step_id !== round.step_id) continue
      const origin = plan.steps.find(s => s.id === round.step_id)!
      const step: PlanStep = { id: randomUUID(), role: 'verifier', title: incidentReview ? '独立复核补验异常' : '独立补验',
        acceptance: incidentReview
          ? '仅用工具独立复核 verification_evidence.incidents 所列异常和本轮各输入版本，逐项提交 incident_reviews 及 checks。禁止重放原操作。\n' + instruction
          : origin.acceptance + '\n补验要求：' + (instruction ?? '核查本轮未确认的证据并如实报告。'),
        depends_on: [origin.id], acceptance_items: items, write_paths: [],
        ...(origin.reference_artifact_ids?.length && { reference_artifact_ids: [...origin.reference_artifact_ids] }) }
      const bound = envelope.bindings?.find(b => b.step_id === origin.id)
      if (!bound && envelope.bindings?.length) continue
      try {
        const verifier = this.repo.tickets.get(round.ticket_id)
        verify(verifier)
        // Historical inputs are authenticated by the frozen handoff and version checks.
        for (const id of new Set(targets.map(f => f.ticket_id))) if (group.ticket_ids.includes(id))
          verify(this.repo.tickets.get(id))
        const binding = bound ? { ...bound, step_id: step.id } : this.execution.prepare({ ...plan, steps: [step] }, envelope)[0]
        if (!binding || binding.configuration.agent.role !== 'verifier' || targets.some(a => a.agent_id === binding.configuration.agent.id)) continue
        this.execution.validate(verifier!, envelope, { round })
        step.agent_id = binding.configuration.agent.id
        candidates.push({ step, binding, target_ids: targets.map(f => f.id), round })
      } catch (error) {
        // An unavailable verifier cannot spend its allowance or hide other valid decisions.
        if (request || !(error instanceof ClusterError)) throw error
        if (preflight) preflight.verification_unavailable = error.message
      }
    }
    return candidates
  }
  reviewEvidence(id: string, input: Versioned, identity: CommandIdentity): TaskGroupDetail {
    const request = VersionSchema.parse(input)
    return this.command(identity, 'review-evidence:' + id, request, () => {
      const group = this.require(id, identity.actor)
      this.check(group, request.expected_version, ['verifying', 'waiting_input'])
      this.currentAuthority(group)
      const at = this.now()
      const parallel = saveVerifierReportReviews(this.repo, group, at)
      const state = this.delivery.state(id)
      const reviews = reviewReceipts(this.repo, group, state, at)
      if (!reviews.length && !parallel.length) return id
      if (state.manifest) throw new ClusterError(409, 'stale_delivery', '已有交付记录，不能变更本轮复核依据。')
      this.records.deliveries.save(id, state)
      group.version++
      this.event(group, 'verification.evidence_reviewed', { actor: identity.actor,
        reviews: reviews.map(r => ({ id: r.id, receipt_id: r.receipt_id, assignment_id: r.assignment_id,
          ticket_id: r.ticket_id, outcome: r.outcome, event_digest: r.event_digest })),
        parallel_ids: parallel.map(i => i.id) })
      return id
    })
  }
  canVerify(id: string): boolean {
    try {
      const group = this.records.groups.get(id)!
      return this.supplements(group, this.currentAuthority(group, 'branch')).length > 0
    } catch { return false }
  }
  verify(id: string, input: Versioned & { step_id?: string; instruction?: string }, identity: CommandIdentity): TaskGroupDetail {
    const request = VersionSchema.extend({ step_id: z.string().trim().min(1).max(200).optional(),
      instruction: z.string().trim().min(1).max(4000).optional() }).parse(input)
    return this.command(identity, 'verify:' + id, request, () => {
      const group = this.require(id, identity.actor)
      this.check(group, request.expected_version, ['verifying', 'waiting_input'])
      const [supplement] = this.supplements(group, this.currentAuthority(group, 'branch'), request)
      if (!supplement) throw new ClusterError(409, 'verification_unavailable', '当前无法补验，请核查授权、成果、缺陷和补验次数。')
      this.dispatchSupplement(group, supplement)
      return id
    })
  }
  private dispatchSupplement(group: TaskGroup, supplement: NonNullable<NonNullable<Ticket['cluster']>['supplement']>, rework = false) {
    this.createTickets(group, supplement)
    if (rework) {
      const id = group.ticket_ids.at(-1)!
      ;(group.pending_reworks ??= []).push({ ticket_ids: [id], reviewers: [id], sessions: [{ step_id: supplement.step.id, session: 'new' }] })
    }
    group.stage = 'running'; group.version++; delete group.blocker
    this.event(group, 'verification.dispatched', { step_id: supplement.step.id, ticket_id: group.ticket_ids.at(-1),
      origin_ticket_id: supplement.round?.ticket_id, origin_assignment_id: supplement.round?.assignment_id,
      ...(rework && { rework_reserved: true, incident_ids: supplement.round?.incident_ids }),
      retest: supplement.round?.retest, target_ids: supplement.target_ids })
    this.dispatch(group.id)
  }
  private createTickets(group: TaskGroup, supplement?: NonNullable<Ticket['cluster']>['supplement']): void {
    const plan = this.records.plans.get(group.plan_id!)!
    const thread = this.repo.threads.get(`local:${group.id}`)!
    for (const step of supplement ? [supplement.step] : plan.steps) {
      if (!supplement && Object.hasOwn(plan.inherited_tickets ?? {}, step.id)) continue
      const id = randomUUID(), decisionId = randomUUID(), at = this.now()
      const mandate: Ticket['mandate'] = { strength: 'explicit', policyVersion: `local:${plan.hash}`,
        basis: { via: 'addressed', addressed: 'direct', source: 'local', sender: group.owner },
        actor: { source: 'local', id: group.owner }, scope: [plan.goal ?? group.goal, ...plan.constraints ?? [], step.title, '验收：' + acceptanceText(step)].join('\n') }
      const ticket: Ticket = { id, title: step.title, decisionId, mandate, channels: [], assignments: [], inputs: [], undelivered: [],
        createdAt: at, updatedAt: at, origin: { triggerId: group.trigger_id, triggerIds: [group.trigger_id] },
        cluster: { taskGroupId: group.id, stepId: step.id, role: step.role, planHash: plan.hash, supplement } }
      this.repo.tickets.save(ticket)
      for (const [index, reference] of (step.references ?? []).entries()) {
        const sources = referenceEntries(this.repo, group, reference)
        appendMemory(this.repo.memory, { task_group_id: group.id, scope: id, key: `history-reference:${plan.id}:${step.id}:${index}`,
          kind: 'history.reference', actor: 'orchestrator', role: 'orchestrator', trust: 'context', at, ticket_id: id, plan_hash: plan.hash,
          content: JSON.stringify({ ...reference, sources: sources.map(entry => ({ task_id: entry.task_group_id, seq: entry.seq, hash: entry.hash })) }), source_ids: [] })
      }
      this.repo.decisions.save({ id: decisionId, evalId: `local:${group.id}`, threadKey: thread.key, triggerIds: [group.trigger_id],
        policyVersion: mandate.policyVersion, at, kind: 'accept', reason: [], strength: 'explicit', ticketId: id, mandate })
      thread.subscriptions.push(id); group.ticket_ids.push(id)
    }
    this.repo.threads.save(thread)
  }
  stop(id: string, input: Versioned, identity: CommandIdentity): TaskGroupDetail {
    const request = VersionSchema.parse(input)
    return this.command(identity, `stop:${id}`, request, () => {
      const group = this.require(id, identity.actor)
      this.check(group, request.expected_version, ['planning', 'awaiting_plan_approval', 'preparing_execution', 'awaiting_execution_approval', 'waiting_input', 'replied', 'running', 'verifying', 'awaiting_delivery_approval'])
      this.revokeAll(group)
      delete group.pending_inputs
      delete group.pending_revision
      const hadWork = group.ticket_ids.some(ticketId => this.repo.tickets.get(ticketId)?.assignments.some(assignment => assignment.state !== 'ended'))
      for (const ticketId of group.ticket_ids) this.stopTicket(ticketId)
      group.stage = this.execution && hadWork ? 'cancelling' : 'cancelled'
      delete group.blocked_items
      if (group.planning && ['queued', 'running'].includes(group.planning.state)) group.planning.state = 'cancelled'
      group.version++; delete group.blocker
      delete group.paused
      this.event(group, group.stage === 'cancelled' ? 'task.cancelled' : 'task.cancelling')
      return id
    })
  }
  /** Hide a settled task without destroying project history, citations or files. */
  remove(id: string, input: Versioned, identity: CommandIdentity): { deleted: string } {
    const request = VersionSchema.parse(input), { actor, idempotency_key: key } = identity
    if (!actor || !key || key.length > 200) throw new ClusterError(400, 'idempotency_key_required', '变更请求必须携带有效的 Idempotency-Key。')
    const hash = digest({ operation: `delete:${id}`, input: request }), previous = this.records.commands.get(actor, key)
    if (previous) {
      if (previous.hash !== hash) throw new ClusterError(409, 'idempotency_conflict', '此幂等键已用于其他请求。')
      return { deleted: previous.result.task.id }
    }
    const group = this.require(id, actor)
    this.check(group, request.expected_version, ['cancelled', 'completed', 'self_checked', 'replied'])
    if (['queued', 'running'].includes(group.planning?.state ?? '') || this.repo.tickets.list().some(ticket =>
      ticket.cluster?.taskGroupId === id && ticket.assignments.some(assignment => assignment.state !== 'ended')))
      throw new ClusterError(409, 'task_busy', '任务仍在处理中，请先停止任务，等待停止完成后再删除。')
    const result = this.detail(id, actor)
    group.deleted_at = this.now(); group.version++
    this.event(group, 'task.deleted')
    this.records.commands.add(actor, key, hash, { ...result, task: group, events: this.records.events.recent(id), last_seq: this.records.events.lastSeq() })
    return { deleted: id }
  }
  private draining(group: TaskGroup, ticket: Ticket) {
    return !!group.draining_assignments?.some(id => !group.draining_steps ||
      group.draining_steps[id]?.includes(ticket.cluster!.stepId) !== false)
  }
  /** A deferred assignment also needs the current execution grant and pinned configuration. */
  authorizeAssignment(ticket: Ticket) {
    const local = this.repo.triggers.get(ticket.origin.triggerId)?.source === 'local'
    if (!local && !ticket.cluster) return
    const group = ticket.cluster && this.records.groups.get(ticket.cluster.taskGroupId)
    if (group && this.draining(group, ticket)) throw new ClusterError(409, 'previous_execution_pending', '旧版执行进程尚未确认退出。')
    const grant = group?.grant_id && this.records.grants.get(group.grant_id)
    if (!group || !group.ticket_ids.includes(ticket.id) || !grant || grant.revoked_at || grant.task_group_id !== group.id || group.stage === 'cancelled'
      || group.stage === 'cancelling' || !currentTicket(group, grant.plan_hash, ticket)) {
      throw new ClusterError(409, 'execution_not_authorized', '工作项没有有效的阶段确认与执行授权。')
    }
    const envelope = group.envelope_id && this.records.envelopes.get(group.envelope_id)
    const plan = group.plan_id && this.records.plans.get(group.plan_id)
    if (!plan || plan.task_group_id !== group.id || plan.hash !== grant.plan_hash
      || !envelope || envelope.task_group_id !== group.id || envelope.hash !== grant.envelope_hash || envelope.plan_hash !== grant.plan_hash
      || ticket.mandate.strength !== 'explicit' || ticket.mandate.policyVersion !== `local:${ticket.cluster.planHash}`
      || !['waiting_input', 'running'].includes(group.stage)) throw new ClusterError(409, 'execution_not_authorized', '执行范围或工作项授权已经失效。')
    if (!this.execution) throw new ClusterError(409, 'runtime_unverified', DISPATCH_PENDING)
    const project = group.project_id ? this.records.projects.get(group.project_id) : undefined
    if (group.deleted_at || group.project_id && (!project || project.deleted_at || project.owner !== group.owner ||
        project.working_directory && win32.resolve(project.working_directory).toLowerCase() !== win32.resolve(envelope.working_directory).toLowerCase() ||
        digest(project.environment ?? { kind: 'local' }) !== digest(envelope.environment ?? { kind: 'local' })) ||
        digest(executionBoundary(grant.scope)) !== digest(executionBoundary(envelope)) ||
        !this.records.approvals.list(group.id).some(a => a.id === grant.approval_id && a.actor === group.owner &&
          a.stage === 'execution' && a.decision === 'approve' && a.target_hash === envelope.hash))
      throw new ClusterError(409, 'execution_not_authorized', '项目目录、执行环境或批准范围已变化，未执行。')
    assertWorkspaceAccess(envelope)
    const inherited = group.continuity?.[ticket.id]
    if (inherited) {
      const origin = this.records.grants.get(inherited.grant_id)
      const prior = this.records.envelopes.get(inherited.envelope_id)
      if (plan.inherited_tickets?.[ticket.cluster.stepId] !== ticket.id || !origin || origin.revoked_at || !prior ||
        origin.task_group_id !== group.id || origin.envelope_hash !== prior.hash || prior.task_group_id !== group.id ||
        prior.plan_hash !== origin.plan_hash || !sameStepBinding(prior, envelope, inherited.step_id))
        throw new ClusterError(409, 'execution_not_authorized', '沿用工单的原授权或成员绑定已失效。')
    }
    this.execution.validate(ticket, envelope)
    return { group, plan, envelope }
  }

  assertExecution(ticket: Ticket): void {
    const scope = this.authorizeAssignment(ticket)
    if (!scope) return
    const { group, plan } = scope
    if (group.paused) throw new ClusterError(409, 'execution_paused', '任务已暂停。')
    const latest = this.repo.tickets.get(ticket.id)
    if (ticket.ended || !latest || latest.ended || latest.assignments.at(-1)?.deferred ||
      latest.assignments.at(-1)?.id !== ticket.assignments.at(-1)?.id)
      throw new ClusterError(409, 'execution_not_authorized', '工作项执行尝试已失效。')
    const current = latest.assignments.at(-1), previous = latest.assignments.at(-2)
    if (current?.freshAfter && (!current.native || current.native.state === 'starting')) {
      this.validateFreshSource(group, latest, current.freshAfter, true)
    } else if (current?.reworkReportId && (!current.native || current.native.state === 'starting')) {
      const source = this.returnedReport(latest, latest.assignments.length - 2)
      if (!source || current.reworkReportId !== source.assignment || !current.reworkFeedback ||
        !rounds(group).some(r => r.plan_hash === plan.hash && r.processed.includes(latest.id)) ||
        (current.resumeThreadId ?? current.replacedThread) !== source.thread ||
        (current.replacedThread && (current.resumeThreadId || current.reworkSession === 'resume')) ||
        (current.reworkSession === 'new' && current.resumeThreadId))
        throw new ClusterError(409, 'rework_unavailable', '原阻塞报告、返工指令或会话已变化，未启动本轮工作。')
    } else if (current?.reworkFeedback && (!current.native || current.native.state === 'starting') &&
      ['blocked', 'failed'].includes(previous?.report?.state ?? '')) {
      const proof = replayProof(latest, id => this.execution?.recovery?.(id), latest.assignments.length - 2)
      if (!proof || (current.resumeThreadId ?? current.replacedThread) !== proof.thread ||
          current.replacedThread && (!rounds(group).some(r => r.processed.includes(latest.id)) ||
            current.resumeThreadId || proof.audit.side_effects === 'external_or_unknown'))
        throw new ClusterError(409, 'unsafe_replay', '恢复前的文件或会话依据已变化，请核对后再决定。')
    }
    const step = ticket.cluster!.supplement?.step ?? plan.steps.find(s => s.id === ticket.cluster!.stepId)
    if (!step) throw new ClusterError(409, 'execution_not_authorized', '计划中没有该工作项。')
    // Readiness gates new launches. A retained live attempt already passed its own gate.
    // Check its original grant and visibility as well as the current grant above.
    const started = current?.native?.execution
    if (started && started.plan_id !== plan.id && current?.state === 'running' &&
        ['starting', 'running'].includes(current.native!.state)) {
      const link = group.continuity?.[ticket.id]
      const original = this.records.envelopes.get(started.envelope_id)
      const source = this.records.plans.get(started.plan_id)
      const originalConfig = (ticket.cluster?.supplement?.binding ?? original?.bindings?.find(b => b.step_id === step.id))?.configuration
      if (!link || started.grant_id !== link.grant_id || started.envelope_id !== link.envelope_id ||
          !original || !source || original.plan_hash !== source.hash || !ticketPlan(source, latest, id => this.records.plans.get(id)) ||
          !originalConfig || current.native!.configuration_hash !== digest(originalConfig) ||
          digest(executionBoundary(original)) !== digest(executionBoundary(scope.envelope)))
        throw new ClusterError(409, 'execution_not_authorized', '在途工作项的原始执行授权或计划关联已失效。')
      if (group.pending_inputs?.includes(ticket.id)) return
    }
    if (step.depends_on.length || step.requires_acceptance?.length) {
      const gate = readiness(group, plan, group.ticket_ids.map(id => this.repo.tickets.get(id)!), this.delivery, ticket)
      if (!gate.ready) throw new ClusterError(409, 'dependency_pending', gate.holds[0]?.reason ?? '上游工作项尚未完成。')
    }
    if (!current?.native) this.checkHandoff(group, plan, ticket, step, scope.envelope)
  }

  private checkHandoff(group: TaskGroup, plan: PlanRevision, ticket: Ticket, step: PlanStep, envelope: ExecutionEnvelope) {
    if (independentVerification(step)) this.delivery.reviewInputs(group, ticket, step, envelope)
    else this.delivery.checkStepReferences(group, plan, step)
  }

  private budget(group: TaskGroup) {
    const hash = this.records.plans.get(group.plan_id!)!.hash
    return (group.automation ??= {})[hash] ??= { reworks: 0, recoveries: {} }
  }

  private reservedReworks(group: TaskGroup) {
    return group.pending_reworks?.filter(r => r.loading?.length !== 0).length ?? 0
  }

  private returnedReport(ticket: Ticket, at = ticket.assignments.length - 1) {
    return reportedBlock(ticket, id => this.execution?.recovery?.(id), at)
  }

  private recovery(ticket: Ticket) {
    const proof = replayProof(ticket, id => this.execution?.recovery?.(id))
    if (!proof || proof.audit.session_unavailable)
      throw new ClusterError(409, 'unsafe_replay', '工具记录不完整或操作结果不确定，请用户核对后决定。')
    return proof.audit
  }

  private queue(ticket: Ticket, feedback: string, defer = true, sourceAssignmentId?: string, session?: ReworkSession,
    report?: ReturnType<typeof reportedBlock>) {
    const attempt = sourceAssignmentId && !stalled(ticket) ? ticket.assignments.find(a => a.id === sourceAssignmentId) : ticket.assignments.at(-1)
    const native = attempt?.native
    const thread = report ? report.thread : stalled(ticket) ? replayProof(ticket, id => this.execution?.recovery?.(id))?.thread
      : native && !isApiRuntime(native.runtime) ? native.thread_id : undefined
    if (session === 'resume' && (!thread || native?.runtime === 'claude_cli'))
      throw new ClusterError(409, 'strict_resume', '无法核验原生会话，未启动严格接续返工。')
    this.reopen!(ticket.id, '先核对磁盘、已有状态和历史，跳过已完成操作。仅按原授权和写入范围执行。\n' + feedback,
      thread, defer, stalled(ticket) ? undefined : sourceAssignmentId, session, report?.assignment)
  }

  private currentAuthority(group: TaskGroup, target?: Ticket | 'branch' | 'resume') {
    const grant = this.records.grants.get(group.grant_id ?? ''), plan = this.records.plans.get(group.plan_id ?? '')
    const envelope = this.records.envelopes.get(group.envelope_id ?? '')
    const project = group.project_id ? this.records.projects.get(group.project_id) : undefined
    const approvals = this.records.approvals.list(group.id)
    if (!this.execution || !plan || !grant || !envelope || group.paused && target !== 'resume' || !target && group.draining_assignments?.length ||
      group.pending_revision || ['running', 'queued'].includes(group.planning?.state ?? '') ||
      grant.revoked_at || grant.task_group_id !== group.id || envelope.task_group_id !== group.id || plan.task_group_id !== group.id ||
      grant.plan_hash !== plan.hash || grant.envelope_hash !== envelope.hash || envelope.plan_hash !== plan.hash ||
      digest(executionBoundary(grant.scope)) !== digest(executionBoundary(envelope)) ||
      !approvals.some(a => a.id === grant.approval_id && a.stage === 'execution' &&
        a.decision === 'approve' && a.actor === group.owner && a.target_hash === envelope.hash) ||
      group.project_id && (!project || project.deleted_at || project.owner !== group.owner ||
        project.working_directory && project.working_directory !== envelope.working_directory ||
        digest(project.environment ?? { kind: 'local' }) !== digest(envelope.environment ?? { kind: 'local' })))
      throw new ClusterError(409, 'execution_not_authorized', '任务、计划、项目或授权已变化，未执行总控决定。')
    assertWorkspaceAccess(envelope)
    const verify = (ticket?: Ticket) => {
      if (!currentTicket(group, plan.hash, ticket) || this.draining(group, ticket))
        throw new ClusterError(409, 'execution_not_authorized', '工单不属于当前批准计划或旧操作尚未退出。')
      const id = ticket.id, native = ticket.assignments.at(-1)?.native
      if (!native) return
      const snapshot = native.execution
      // A retained attempt may have run under an older, now retired grant.
      // Authenticate its original approval without reviving that authority.
      let origin: PlanRevision | undefined = plan
      while (snapshot && origin && origin.id !== snapshot.plan_id) {
        const previous: PlanRevision | undefined = origin.previous_plan_id && origin.inherited_tickets?.[ticket.cluster.stepId] === id
          ? this.records.plans.get(origin.previous_plan_id) : undefined
        if (!previous || previous.task_group_id !== group.id || previous.revision >= origin.revision ||
          previous.hash !== (origin.changes?.base_hash ?? ticket.cluster.planHash)) { origin = undefined; break }
        origin = previous
      }
      const scope = snapshot ? this.records.envelopes.get(snapshot.envelope_id) : envelope
      const authorization = snapshot ? this.records.grants.get(snapshot.grant_id) : grant
      const config = (ticket.cluster.supplement?.binding ?? scope?.bindings?.find(b => b.step_id === ticket.cluster.stepId))?.configuration
      if (!origin || !scope || !authorization || scope.task_group_id !== group.id || authorization.task_group_id !== group.id ||
        authorization.plan_hash !== origin.hash || scope.plan_hash !== origin.hash || authorization.envelope_hash !== scope.hash ||
        origin.id === plan.id && (authorization.id !== grant.id || scope.id !== envelope.id) ||
        digest(executionBoundary(authorization.scope)) !== digest(executionBoundary(scope)) ||
        !approvals.some(a => a.id === authorization.approval_id && a.actor === group.owner && a.stage === 'execution' &&
          a.decision === 'approve' && a.target_hash === scope.hash) ||
        !config || digest(config) !== native.configuration_hash || native.runtime !== config.agent.runtime ||
        native.exit_unknown || native.requests?.some(r => r.state === 'pending'))
        throw new ClusterError(409, 'execution_not_authorized', '工单 ' + ticket.cluster.stepId + ' 的执行回执、授权、成员配置或操作终态不符合批准记录。')
    }
    if (!target) for (const id of group.ticket_ids) verify(this.repo.tickets.get(id))
    else if (typeof target === 'object') verify(target)
    return { plan, envelope, verify }
  }

  deliver(id: string, version: number, decision: import('./delivery-model.ts').MasterDecision,
    selection: string[] | undefined, identity: CommandIdentity) {
    return this.command(identity, 'master-delivery:' + id, { version, decision, selection }, () => {
      const group = this.require(id, identity.actor)
      this.check(group, version, ['verifying'])
      const { envelope } = this.currentAuthority(group)
      if (!['deliver', 'deliver_with_issues'].includes(decision.action) || !decision.explanation?.trim() ||
        !decision.thread_id || !decision.turn_id || group.pending_inputs?.length)
        throw new ClusterError(409, 'invalid_control', '缺少有效总控决定或执行记录。')
      for (const key of group.ticket_ids) this.execution!.validate(this.repo.tickets.get(key)!, envelope, 'delivery')
      const reason = this.delivery.prepare(group, decision, selection)
      if (reason) throw new ClusterError(409, 'delivery_not_ready', reason)
      const manifest = this.delivery.state(id).manifest!
      group.stage = 'completed'; group.version++; delete group.blocker; delete group.blocked_items
      this.revokeAll(group)
      appendMemory(this.repo.memory, { task_group_id: id, scope: '', key: 'delivery-status:' + manifest.hash,
        kind: 'delivery.status', actor: 'host', trust: 'context', at: this.now(), source_ids: [],
        content: JSON.stringify({ stage: group.stage, verification: manifest.verification, manifest }) })
      this.event(group, 'delivery.completed', { hash: manifest.hash, verification: manifest.verification,
        scope: manifest.scope, master_decision: decision.action, basis: decision.basis })
      return id
    })
  }

  private reworkChecks(group: TaskGroup, plan: PlanRevision, envelope: ExecutionEnvelope, tickets: Ticket[], verify: (ticket: Ticket) => void) {
    const id = group.id, files = this.delivery.candidates(id)
    const safeBlocked = (ticket: Ticket) => {
      const report = this.returnedReport(ticket)
      if (report) return report
      const a = ticket.assignments.at(-1)
      const receipt = this.delivery.state(id).receipts?.find(r => r.assignment_id === a?.id)
      const partial = ticket.cluster?.role === 'verifier' && verifiedPartial(ticket, receipt)
      if (!a || a.deferred || a.report?.state !== 'blocked' && !partial || a.native?.state !== 'failed' ||
        a.native.late_receipt || a.native.diagnostic?.code === 'worker_report' && ticket.cluster?.role !== 'verifier' ||
        this.recovery(ticket).error_class !== 'unknown')
        throw new ClusterError(409, 'rework_unavailable', '运行中或运行时故障不能通过返工重放。')
    }
    const blocked = tickets.filter(stalled)
    // A dependency interrupted by a transport failure needs recovery, not a new producer run.
    const affected = new Set<string>()
    const repairable = !blocked.length || blocked.some(t => {
      try { safeBlocked(t); return true } catch { return false }
    }) || this.delivery.hasAcceptanceHold(group) || blocked.every(t => {
      const proof = replayProof(t, id => this.execution?.recovery?.(id))
      if (!proof || proof.audit.side_effects !== 'none' ||
        !proof.thread && !isApiRuntime(t.assignments.at(-1)!.native!.runtime)) return false
      const source = t.cluster!.supplement?.step ?? plan.steps.find(s => s.id === t.cluster!.stepId)!
      for (const parent of upstream(plan, source)) affected.add(parent)
      return true
    })
    const inUse = new Set<string>(), handoffs = new Set<string>()
    for (const consumer of tickets) {
      const attempt = consumer.assignments.at(-1)
      if (!attempt || consumer.ended || stalled(consumer) || attempt.deferred) continue
      const supplement = consumer.cluster!.supplement
      const step = supplement?.step ?? plan.steps.find(s => s.id === consumer.cluster!.stepId)!
      for (const dep of upstream(plan, step)) inUse.add(dep)
      // Older reviewers can receive candidates outside depends_on. Use the frozen set
      // once recorded, so later results on independent branches remain repairable.
      const inputs = attempt.input_artifact_ids ?? supplement?.target_ids ??
        (attempt.native && independentVerification(step) && !step.input_files
          ? this.delivery.inputs(id, step).map(f => f.id) : step.reuse_artifact_ids ?? [])
      for (const input of inputs) handoffs.add(input)
    }
    const inspect = (stepId: string) => {
      const step = plan.steps.find(s => s.id === stepId)
      const ticket = tickets.find(t => t.cluster?.stepId === stepId)
      if (!step || !currentTicket(group, plan.hash, ticket) || ticket.cluster.supplement ||
        !ticket.assignments.length || ticket.assignments.at(-1)?.deferred ||
        !(ticket.ended?.outcome === 'completed' || stalled(ticket)))
        throw new ClusterError(409, 'invalid_rework_target', '仅能指挥当前计划内已执行的工作项。')
      verify(ticket)
      // Verify the operation being reopened, its actual inputs and overlapping reservations.
      const parents = upstream(plan, step)
      const inputs = new Set(ticket.assignments.at(-1)!.input_artifact_ids)
      const writes = (s: PlanStep) => writePaths(s, envelope.tools.includes('native-read-only')).map(p => projectFileScope(envelope.working_directory, p))
      const paths = writes(step)
      for (const other of tickets) {
        if (other.id === ticket.id) continue
        const related = other.cluster!.supplement?.step ?? plan.steps.find(s => s.id === other.cluster!.stepId)!
        const native = other.assignments.at(-1)?.native
        const unresolved = native?.exit_unknown || native?.requests?.some(r => r.state === 'pending')
        if (parents.has(related.id) || upstream(plan, related).has(step.id) ||
            files.some(f => f.ticket_id === other.id && inputs.has(f.id) ||
              f.ticket_id === ticket.id && other.assignments.at(-1)?.input_artifact_ids?.includes(f.id)) ||
            unresolved && (related.exclusive_resources?.some(key => step.exclusive_resources?.includes(key)) ||
              writes(related).some(p => paths.some(q => pathsOverlap(p, q))))) verify(other)
      }
      this.execution!.validate(ticket, envelope, 'rework')
      const report = stalled(ticket) ? safeBlocked(ticket) : undefined
      if (!stalled(ticket)) {
        const a = ticket.assignments.at(-1)!
        if (!repairable || affected.has(step.id) || a.native?.state !== 'completed' || !a.native.thread_id || !a.native.turn_id || a.native.exit_unknown ||
          a.native.requests?.some(r => r.state === 'pending') || a.report?.state !== 'ready' ||
          files.some(file => file.ticket_id === ticket.id && !this.delivery.canRepair(group, ticket, file)))
          throw new ClusterError(409, 'rework_unavailable', '需核实成果版本、写入权限和操作终态。')
      }
      if (inUse.has(step.id) || files.some(f => f.ticket_id === ticket.id && handoffs.has(f.id)))
        throw new ClusterError(409, 'rework_unavailable', '下游工作项仍在使用原输入。')
      return { ticket, step, review: independentVerification(step), report }
    }
    return { inspect, safeBlocked, files }
  }

  /** Eligibility is a projection of the command guards, independent of which
   * message woke the controller. Commands repeat all checks in their transaction. */
  decisionOptions(id: string, actor: string, finalOnly = false) {
    const denied = (reason: string): DeliveryPreflight => ({
      deliver: { available: false, reason }, deliver_with_issues: { available: false, reason },
    })
    const unavailable = { final: false, rework: [] as string[], verification: [] as string[],
      preflight: denied('当前阶段或工单终态不满足交付条件。') }
    try {
      const group = this.require(id, actor)
      if (group.mode === 'agent' || !['verifying', 'waiting_input'].includes(group.stage)) return unavailable
      const authority = this.currentAuthority(group, 'branch')
      const { plan, envelope, verify } = authority
      const tickets = group.ticket_ids.map(key => this.repo.tickets.get(key)!)
      const final = group.stage === 'verifying' && !group.pending_inputs?.length && tickets.length > 0 &&
        tickets.every(t => {
          const a = t.assignments.at(-1)
          return t.ended?.outcome === 'completed' && a?.report?.state === 'ready' &&
            a.native?.state === 'completed' && !!a.native.thread_id && !!a.native.turn_id
        })
      if (final) for (const ticket of tickets) verify(ticket)
      if (finalOnly) return { ...unavailable, final }
      if (this.delivery.candidates(id).some(file => file.file?.state === 'checking')) this.delivery.refresh(id)
      let preflight = unavailable.preflight
      if (final) {
        try {
          for (const ticket of tickets) this.execution!.validate(ticket, envelope, 'delivery')
          const result = this.delivery.inspectDelivery(group, undefined, 'offer')
          if (typeof result === 'string') preflight = denied(result)
          else preflight = { deliver: { available: true }, deliver_with_issues: { available: true },
            ...(result.warnings.length && { warnings: result.warnings }),
            ...(result.selection && { selection: result.selection }),
            ...(result.joint_scope && { joint_scope: result.joint_scope }) }
        } catch (error) {
          preflight = denied(error instanceof ClusterError ? error.message : '交付文件或执行回执无法核实。')
        }
      }
      const verification = this.supplements(group, authority, undefined, false, preflight).map(p => p.round!.step_id)
      const { inspect } = this.reworkChecks(group, plan, envelope, tickets, verify)
      const allowed = !this.reopen || (group.automation?.[plan.hash]?.reworks ?? 0) + this.reservedReworks(group) >= MAX_AUTO_REWORK ? [] :
        plan.steps.flatMap(s => {
          try { return [inspect(s.id)] } catch { return [] }
        })
      const incidentReviews = allowed.length && allowed.every(s => s.review)
        ? new Set(this.supplements(group, authority, undefined, true).map(p => p.round!.step_id)) : undefined
      const rework = allowed.filter(s => !incidentReviews || incidentReviews.has(s.step.id)).map(s => s.step.id)
      return { final, verification, rework, preflight }
    } catch (error) {
      return error instanceof ClusterError ? { ...unavailable, preflight: denied(error.message) } : unavailable
    }
  }

  /** Loading the original thread is not submission. Keep the reservation durable
   * until a real send, a response or an ambiguous exit. Parallel members of
   * the same round share it and can release only their own confirmed refusal. */
  recordReworkDispatch(ticketId: string, assignmentId: string, state: 'loading' | 'not_sent' | 'submitted' | 'unknown' | 'interrupted') {
    const ticket = this.repo.tickets.get(ticketId)
    const group = ticket?.cluster && this.records.groups.get(ticket.cluster.taskGroupId)
    const request = group?.pending_reworks?.find(r => r.ticket_ids.includes(ticketId))
    if (!group || !request || ticket?.assignments.at(-1)?.id !== assignmentId) return
    const budget = this.budget(group)
    if (state === 'loading') {
      if (request.loading?.includes(assignmentId)) return
      if (request.loading?.length === 0 && budget.reworks + this.reservedReworks(group) >= MAX_AUTO_REWORK)
        throw new ClusterError(409, 'rework_limit', '没有可用的返工次数，未发送。请核对其他返工的执行记录。')
      ;(request.loading ??= []).push(assignmentId)
      this.records.groups.save(group)
      return
    }
    const entered = request.loading?.includes(assignmentId)
    if (state === 'interrupted') {
      // The host persists "starting" before checking inputs. Only a durable
      // adapter entry can make an interrupted send ambiguous.
      const native = ticket.assignments.at(-1)!.native
      if (entered) state = 'unknown'
      else if (!request.loading && native?.state === 'starting' && !native.thread_id && !native.turn_id &&
          !native.late_receipt && !native.exit_unknown && !native.requests?.length && !native.last_activity) state = 'not_sent'
      else return
    }
    if (!entered && (state !== 'not_sent' || request.loading)) return
    if (state === 'not_sent') {
      request.loading = (request.loading ?? []).filter(id => id !== assignmentId)
      this.event(group, 'execution.rework_not_sent', { ticket_id: ticketId, assignment_id: assignmentId, phase: entered ? 'adapter' : 'handoff' })
      return
    }
    group.pending_reworks = group.pending_reworks!.filter(r => r !== request)
    if (!group.pending_reworks.length) delete group.pending_reworks
    const { loading: _, ...record } = request
    this.event(group, ticket.cluster?.supplement ? 'verification.incident_review_started' : 'execution.rework',
      { ...record, submission: state, plan_id: group.plan_id, steps: request.ticket_ids.map(id => this.repo.tickets.get(id)?.cluster?.stepId),
        automatic: false, round: ++budget.reworks, assignment_id: assignmentId, phase: 'adapter' })
  }

  reworkSteps(id: string, targets: ReworkTarget[], identity: CommandIdentity, sourceTicketId?: string) {
    return this.command(identity, 'rework:' + id, sourceTicketId ? { targets, sourceTicketId } : targets, () => {
      const group = this.require(id, identity.actor)
      this.check(group, group.version, ['verifying', 'waiting_input'])
      const authority = this.currentAuthority(group, 'branch'), budget = this.budget(group)
      const { plan, envelope, verify } = authority
      if (budget.reworks >= MAX_AUTO_REWORK) throw new ClusterError(409, 'rework_limit', '已返工 3 轮，请用户决定后续处理。')
      if (budget.reworks + this.reservedReworks(group) >= MAX_AUTO_REWORK)
        throw new ClusterError(409, 'rework_pending', '已有返工正在等待执行或核对发送结果，未重复派发。')
      const tickets = group.ticket_ids.map(key => this.repo.tickets.get(key)!)
      const source = tickets.find(t => t.id === sourceTicketId)
      if (!this.reopen || !targets.length || sourceTicketId && !source || new Set(targets.map(t => t.step_id)).size !== targets.length)
        throw new ClusterError(409, 'rework_unavailable', '当前没有可安全返工的工作项。')
      const { inspect, safeBlocked, files } = this.reworkChecks(group, plan, envelope, tickets, verify)
      const chosen = targets.map(target => {
        if (typeof target.instruction !== 'string' || !target.instruction.trim() || target.instruction.length > 4000 ||
          target.session != null && !['new', 'resume', 'prefer_resume'].includes(target.session) ||
          Object.keys(target).some(key => !['step_id', 'instruction', 'session'].includes(key)))
          throw new ClusterError(409, 'invalid_rework_target', '返工指令或会话策略无效。')
        const inspected = inspect(target.step_id)
        const { ticket, report } = inspected
        let session = target.session ?? (envelope.workspace_mode ? 'new' : undefined)
        if (session === 'resume' || session === 'prefer_resume') {
          const native = ticket.assignments.at(-1)!.native!
          const thread = report?.thread ?? native.thread_id
          if (!thread || isApiRuntime(native.runtime) || native.runtime === 'claude_cli' || !this.execution?.validateResume) {
            if (session === 'resume') throw new ClusterError(409, 'strict_resume', '无法核验原生会话，未启动严格接续返工。')
            session = 'new'
          } else if (session === 'prefer_resume' && envelope.workspace_mode && ticket.ended?.outcome === 'completed') {
            // The submitted source is immutable. Only a preference authorizes
            // this fallback, and the recorded choice names the new session.
            session = 'new'
          } else this.execution.validateResume(ticket, envelope, thread)
        }
        return { ...inspected, instruction: target.instruction, session, requested: target.session ?? undefined }
      })
      if (chosen.every(t => t.review)) {
        const [target] = chosen
        const review = chosen.length === 1 && target!.session !== 'resume' &&
          this.supplements(group, authority, { step_id: target!.step.id, instruction: target!.instruction }, true)[0]
        if (!review) throw new ClusterError(409, 'invalid_rework_target', '单独复验请使用补验操作。异常复核须单独指定原验证步骤并使用新会话。')
        // An incident review spends a rework round. Never reopen the original
        // assignment or grant a second supplemental allowance.
        this.dispatchSupplement(group, review, true)
        return id
      }
      const active = rounds(group).filter(r => !r.processed.some(key => chosen.some(c => c.ticket.id === key)))
      group.rework = { plan_hash: plan.hash, feedback: targets.map(t => t.step_id + '：' + t.instruction).join('\n'),
        before: files.map(f => f.id), invalidated: files.filter(f => f.file?.invalidated_at).map(f => f.id),
        processed: chosen.map(t => t.ticket.id), reviewers: chosen.filter(t => t.review).map(t => t.ticket.id) }
      if (active.length) group.parallel_reworks = active
      else delete group.parallel_reworks
      group.stage = 'running'; group.version++; delete group.blocker
      for (const { ticket, review } of chosen) if (review) {
        (group.verification_retests ??= {})[ticket.id] = retestNumber(group, ticket.id) + 1
        // A supplement is bound to one handoff. Only the controller's explicit retest can retire it.
        for (const extra of tickets) {
          const origin = extra.cluster?.supplement?.round
          if (!this.retireSupplement || origin?.ticket_id !== ticket.id ||
            origin.assignment_id !== ticket.assignments.at(-1)?.id || !stalled(extra)) continue
          const receipt = this.delivery.state(id).receipts?.find(r => r.assignment_id === extra.assignments.at(-1)?.id)
          if (!verifiedPartial(extra, receipt) || receipt?.supplement_for?.assignment_id !== origin.assignment_id ||
            receipt.supplement_for.ticket_id !== ticket.id) throw new ClusterError(409, 'unsafe_replay', '补验操作终态尚未确认。')
          safeBlocked(extra)
          this.retireSupplement(extra.id)
          group.ticket_ids = group.ticket_ids.filter(key => key !== extra.id)
        }
      }
      const reservation = { sessions: chosen.map(({ step, session, requested }) => ({ step_id: step.id, session, requested })),
        ticket_ids: group.rework.processed, source_ticket_id: sourceTicketId, reviewers: group.rework.reviewers }
      ;(group.pending_reworks ??= []).push(reservation)
      this.event(group, 'execution.rework_requested', { ...reservation, automatic: false, plan_id: group.plan_id })
      this.delivery.invalidate(id)
      for (const { ticket, instruction, session, report } of chosen)
        this.queue(ticket, instruction, true, undefined, session, report)
      this.dispatch(id)
      return id
    })
  }

  private inspectAutoResume(id: string, ticketIds: string[], actor: string) {
    const group = this.require(id, actor)
    this.check(group, group.version, ['waiting_input', 'verifying'])
    if (group.paused || !ticketIds.length || new Set(ticketIds).size !== ticketIds.length || !this.reopen)
      throw new ClusterError(409, 'resume_unavailable', '任务已暂停或恢复目标无效。')
    const grant = group.grant_id && this.records.grants.get(group.grant_id)
    if (!grant || grant.revoked_at || grant.task_group_id !== group.id ||
      this.records.plans.get(group.plan_id!)?.hash !== grant.plan_hash ||
      this.records.envelopes.get(group.envelope_id!)?.hash !== grant.envelope_hash)
      throw new ClusterError(409, 'execution_not_authorized', '当前执行授权已失效，不能恢复。')
    const counts = group.automation?.[grant.plan_hash]?.recoveries ?? {}
    const tickets = ticketIds.map(key => {
      const ticket = group.ticket_ids.includes(key) && this.repo.tickets.get(key)
      if (!ticket || !currentTicket(group, grant.plan_hash, ticket) || !stalled(ticket) ||
        !ticket.assignments.at(-1)?.native || ticket.assignments.at(-1)?.native?.state === 'starting')
        throw new ClusterError(409, 'not_stalled', '目标工作项未受阻。')
      const gate = readiness(group, this.records.plans.get(group.plan_id!)!,
        group.ticket_ids.map(id => this.repo.tickets.get(id)!), this.delivery, ticket)
      if (!gate.ready) throw new ClusterError(409, 'dependency_pending', '依赖未恢复，暂不能恢复此工作项。')
      const proof = replayProof(ticket, id => this.execution?.recovery?.(id))
      if (!proof) throw new ClusterError(409, 'unsafe_replay', '工具记录不完整或操作结果不确定，请用户核对后决定。')
      const { audit, thread } = proof
      if (audit.session_unavailable) throw new ClusterError(409, 'resume_unavailable', '原生会话已不可用，建立新会话须由用户明确恢复。')
      if (audit.error_class !== 'transient') throw new ClusterError(409, 'not_transient', '非瞬时故障，请用户核查。')
      if (audit.startup_retry_handled) throw new ClusterError(409, 'recovery_limit', '启动阶段已处理自动重试，请用户核查后手动恢复。')
      const count = [key, ...group.recovery_sources?.[key] ?? []].reduce((n, id) => n + (counts[id] ?? 0), 0)
      if (count >= 2 || Object.values(counts).reduce((a, b) => a + b, 0) + ticketIds.length > 3)
        throw new ClusterError(409, 'recovery_limit', '自主恢复已达上限，请用户核查。')
      if (thread) this.execution?.validateResume?.(ticket, this.records.envelopes.get(group.envelope_id!)!, thread)
      return { ticket, delay: audit.retry_after_ms ?? (count ? 15000 : 5000) }
    })
    return { group, tickets }
  }
  canAutoResumeStalled(id: string, ticketIds: string[], actor: string) {
    try { this.inspectAutoResume(id, ticketIds, actor); return true }
    catch { return false }
  }
  async autoResumeStalled(id: string, ticketIds: string[], reason: string, identity: CommandIdentity,
    checkLive?: () => void, recordDecision?: () => void) {
    const inspect = () => this.inspectAutoResume(id, ticketIds, identity.actor)
    const previous = this.records.commands.get(identity.actor, identity.idempotency_key)
    const operation = 'auto-resume:' + id, input = { ticketIds, reason }
    if (previous) return this.command(identity, operation, input, () => id)
    const snapshot = inspect()
    const delay = Math.max(...snapshot.tickets.map(t => t.delay))
    const until = Date.now() + delay
    const guard = () => {
      // Meeting and controller state may change without a task version change.
      checkLive?.()
      const now = this.require(id, identity.actor)
      if (now.version !== snapshot.group.version || now.paused || now.grant_id !== snapshot.group.grant_id
        || this.records.grants.get(now.grant_id!)?.revoked_at
        || snapshot.tickets.some(({ ticket }) => this.repo.tickets.get(ticket.id)?.assignments.at(-1)?.id !== ticket.assignments.at(-1)?.id))
        throw new ClusterError(409, 'recovery_interrupted', '任务已变化，取消自动恢复。')
    }
    while (Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, Math.min(250, until - Date.now())))
      guard()
    }
    return this.repo.atomic(() => this.command(identity, operation, input, () => {
      guard()
      const { group, tickets } = inspect(), counts = this.budget(group).recoveries
      group.stage = 'running'; delete group.blocker; group.version++
      for (const { ticket } of tickets) counts[ticket.id] = (counts[ticket.id] ?? 0) + 1
      this.event(group, 'execution.auto_resumed', { ticketIds, reason, delay }, 'work_item')
      for (const { ticket } of tickets) this.queue(ticket, [ticket.assignments.at(-1)?.reworkFeedback ??
        rounds(group).find(r => r.processed.includes(ticket.id))?.feedback,
        '瞬时故障恢复：' + reason].filter(Boolean).join('\n'), false, undefined,
        ticket.assignments.at(-1)?.reworkSession === 'resume' ? 'resume' : undefined)
      this.dispatch(id)
      // A crash must not commit worker launches without the decision that
      // retires the corresponding result notices.
      recordDecision?.()
      return id
    }))
  }

  private blockPreflight(group: TaskGroup, error: unknown, ticket: Ticket) {
    const request = group.pending_reworks?.find(r => r.ticket_ids.includes(ticket.id))
    if (request && !request.loading) request.loading = []
    group.stage = 'waiting_input'; group.blocker = error instanceof ClusterError ? error.message : '原生运行时预检失败，请检查已确认配置。'
    const plan = this.records.plans.get(group.plan_id!)!
    const item = hold(plan, ticket, 'preflight', group.blocker)
    item.preflight_version = group.version + 1
    if (error instanceof ClusterError) {
      if (error.code === 'verification_empty') item.resume_when = '补全验收对象并重新确认计划，不得把参考资料作为验收证据。'
      if (error.code === 'workspace_limit') item.resume_when = '按提示核对超限的输入文件、项目忽略规则或磁盘和工作区容量，再恢复执行。'
      if (error.code === 'workspace_git_scope') item.resume_when = '核对项目 Git 托管、工作树登记和锁。托管授权变化后请重新确认执行范围。'
      if (error.code === 'execution_not_authorized') item.resume_when = '原授权或绑定已失效，请核对成员和执行范围并重新审批。'
      if (error.code === 'native_binding_changed') item.resume_when = '核对原操作和文件交接记录，无法接续时请修订该工作项，明确选择新建会话并重新确认。'
      if (error.code === 'native_exit_unknown') item.resume_when = '核对旧任务的会话和文件后，选择“核对并恢复工作项”。宿主会重新检查占用、授权与文件交接。'
      if (error.code === 'verification_not_independent')
        item.resume_when = '保留已批准对象，调整冲突的验证成员或更正历史参考范围须重新确认计划，不能原样重发。'
      if (error.code === 'handoff_reference_conflict')
        item.resume_when = '核对同一成果的必需输入和历史参考声明，保留交付与验收要求，修订计划并重新确认。'
      item.diagnostic = { phase: 'handoff', code: error.code, message: group.blocker, changed_paths: [],
        affected_ids: [], review: [], partial: false, resume_when: item.resume_when }
    }
    group.blocked_items = mergeHolds([...(group.blocked_items ?? []), item])
    group.version++; this.event(group, 'execution.blocked', { reason: group.blocker, code: error instanceof ClusterError ? error.code : 'preflight_failed',
      plan_id: group.plan_id, grant_id: group.grant_id, ticket_id: ticket.id, phase: 'preflight' }, 'work_item')
    this.execution?.blocked?.(group)
  }

  /** Return a lost or refused launch to dependency scheduling. Never reopen an attempt with evidence of execution. */
  deferLaunch(ticketId: string, assignmentId: string, failure?: { error: unknown }): void {
    const ticket = this.repo.tickets.get(ticketId), assignment = ticket?.assignments.at(-1)
    if (!ticket?.cluster || ticket.ended || assignment?.id !== assignmentId || assignment.state !== 'pending'
      || assignment.native || assignment.startedAt || assignment.deliveredAt || assignment.idleAt || assignment.endedAt
      || assignment.report || assignment.deferred) return
    const group = this.records.groups.get(ticket.cluster.taskGroupId)
    if (!group || !group.ticket_ids.includes(ticketId) || group.paused || !['running', 'waiting_input'].includes(group.stage)) return
    assignment.deferred = true
    this.repo.tickets.save(ticket)
    if (failure?.error instanceof ClusterError && failure.error.code === 'dependency_pending') this.dispatch(group.id)
    else if (failure) this.blockPreflight(group, failure.error, ticket)
  }

  /** Record version changes without rewriting a completed consumer or deciding whether to repeat its work. */
  private reconcileInputs(group: TaskGroup, plan: PlanRevision, tickets: Ticket[]) {
    if (!group.pending_inputs?.length) return
    this.delivery.refresh(group.id)
    const state = this.delivery.state(group.id)
    for (const id of group.pending_inputs) {
      const ticket = tickets.find(t => t.id === id)!
      if (ticket.ended?.outcome !== 'completed') continue
      const step = ticket.cluster?.supplement?.step ?? plan.steps.find(s => s.id === ticket.cluster!.stepId)!
      if (step.depends_on.some(dep => {
        const source = tickets.find(t => t.cluster!.stepId === dep)
        return source?.ended?.outcome !== 'completed' || group.pending_inputs?.includes(source.id)
      })) continue
      const latest = ticket.assignments.at(-1)
      const receipt = state.receipts?.find(r => r.ticket_id === id && r.assignment_id === latest?.id)
      const previous = latest?.input_artifact_ids ?? receipt?.inputs.map(i => i.artifact_id)
      // A verifier may have inspected additional candidates outside its explicit dependencies.
      // Wait for their approved replacements too, without introducing a cycle into the plan.
      if (previous?.length && independentVerification(step)) {
        const producers = new Set(state.artifacts.filter(f => previous.includes(f.id)).map(f => f.ticket_id))
        if (tickets.some(t => !t.ended && group.recovery_sources?.[t.id]?.some(source => producers.has(source)) &&
          !upstream(plan, t.cluster!.supplement?.step ?? plan.steps.find(s => s.id === t.cluster!.stepId)!).has(step.id))) continue
      }
      const dependencies = latest?.reworkFeedback && latest.input_reports?.length === 0 ? [] :
        tickets.filter(t => step.depends_on.includes(t.cluster!.stepId)).map(t => ({
        step_id: t.cluster!.stepId, report: t.assignments.at(-1)?.report,
      }))
      let files: import('./delivery-model.ts').DeliveryArtifact[] = []
      let status = 'unknown', reason: string | undefined
      try {
        files = this.delivery.inputs(group.id, step)
        if (files.some(f => f.file && (!['ready', 'verified'].includes(f.file.state) || f.file.invalidated_at)))
          reason = '交接文件版本待核实。'
        else if (latest?.input_snapshot) status = workerInputHash(files, dependencies) === latest.input_snapshot ? 'unchanged' : 'changed'
        else if (previous && digest(previous) !== digest(files.map(f => f.id))) status = 'changed'
        else if (previous && !dependencies.length) status = 'unchanged'
        else reason = '缺少原始交接回执。'
      }
      catch (error) {
        reason = error instanceof ClusterError ? error.code : '无法确认历史输入。'
      }
      group.pending_inputs = group.pending_inputs.filter(key => key !== id)
      if (!group.pending_inputs.length) delete group.pending_inputs
      this.event(group, 'revision.inputs_checked', { ticket_id: id, step_id: step.id, assignment_id: latest?.id, plan_id: plan.id,
        retained: true, status, reason, previous_inputs: previous, inputs: files.map(f => f.id) })
      return true
    }
  }

  dispatch(id: string): void {
    const group = this.records.groups.get(id)
    if (!group || group.paused || !this.execution || !['running', 'waiting_input', 'awaiting_delivery_approval'].includes(group.stage)) return
    if (group.draining_assignments?.length && !group.draining_steps) return
    delete group.dispatch_pending
    const tickets = group.ticket_ids.map(ticketId => this.repo.tickets.get(ticketId)!)
    const plan = this.records.plans.get(group.plan_id!)!
    const done = !group.pending_inputs?.length && tickets.every(ticket => ticket.ended?.outcome === 'completed')
    const grant = group.grant_id && this.records.grants.get(group.grant_id)
    const legacyDelivery = done && group.stage === 'awaiting_delivery_approval'
    if (!legacyDelivery && (!grant || grant.revoked_at || grant.task_group_id !== group.id ||
      plan.hash !== grant.plan_hash || this.records.envelopes.get(group.envelope_id!)?.hash !== grant.envelope_hash)) {
      if (tickets.length) this.blockPreflight(group, new ClusterError(409, 'execution_not_authorized',
        '执行授权失效，不能派工、返工或登记交付。'), tickets.find(t => !t.ended) ?? tickets[0]!)
      return
    }
    if (!legacyDelivery && this.reconcileInputs(group, plan, tickets)) return this.dispatch(id)
    const active = rounds(group).filter(r => tickets.some(t => r.processed.includes(t.id) && !t.ended))
    group.rework = active.shift()
    if (active.length) group.parallel_reworks = active
    else delete group.parallel_reworks
    if (done && group.draining_assignments?.length) {
      group.stage = 'waiting_input'; group.blocker = '等待旧版原生调用确认退出。'
      this.records.groups.save(group)
      return
    }
    if (done) {
      if (legacyDelivery) return // preserve an existing user approval request
      delete group.blocked_items
      group.stage = 'verifying'; group.version++
      group.blocker = '工作项已结束，等待总控核对报告并决定下一步。'
      this.event(group, 'execution.finished')
      return
    }
    const holds: BlockedWorkItem[] = (group.blocked_items ?? []).filter(b => b.kind === 'preflight')
    for (const ticket of tickets) if (group.pending_inputs?.includes(ticket.id))
      holds.push(...readiness(group, plan, tickets, this.delivery, ticket, false).holds)
    const ready: Ticket[] = []
    const refusals: { ticket: Ticket; error: unknown }[] = []
    for (const ticket of tickets) {
      if (ticket.ended || holds.some(b => b.kind === 'preflight' && b.ticket_id === ticket.id)) continue
      if (this.draining(group, ticket)) {
        holds.push(hold(plan, ticket, 'worker', '旧版操作退出尚未核实，相关分支等待。'))
        continue
      }
      if (stalled(ticket)) {
        holds.push(hold(plan, ticket, 'worker', ticket.assignments.at(-1)!.report!.summary))
        continue
      }
      if (ticket.assignments.length && !ticket.assignments.at(-1)?.deferred) continue
      const gate = readiness(group, plan, tickets, this.delivery, ticket)
      holds.push(...gate.holds)
      if (!gate.ready) continue
      try {
        const scope = this.authorizeAssignment(ticket)!
        const step = ticket.cluster!.supplement?.step ?? plan.steps.find(s => s.id === ticket.cluster!.stepId)!
        this.checkHandoff(group, plan, ticket, step, scope.envelope)
        ready.push(ticket)
      }
      catch (error) { refusals.push({ ticket, error }) }
    }
    const blockers = mergeHolds(holds)
    if (blockers.length) {
      group.blocked_items = blockers
      group.stage = tickets.every(t => t.ended || t.cluster?.supplement && stalled(t)) ? 'verifying' : 'waiting_input'
      group.blocker = blockers[0]!.reason
    } else {
      group.stage = 'running'; delete group.blocker; delete group.blocked_items
    }
    group.version++
    this.event(group, 'execution.scheduled', { ready: ready.map(t => t.cluster!.stepId), blocked_items: blockers }, 'schedule')
    for (const { ticket, error } of refusals) this.blockPreflight(group, error, ticket)
    for (const ticket of ready) this.launchTicket?.(ticket.id)
  }
  /** Called only by the native dispatcher while this exact assignment is authorized. */
  recordOutput(ticketId: string, assignmentId: string, output: { summary: string; delivery?: unknown; blocks?: import('./visual-model.ts').VisualBlock[]; verification?: import('./verification-window.ts').VerificationWindow }): void {
    const ticket = this.repo.tickets.get(ticketId)
    if (!ticket?.cluster || ticket.assignments.at(-1)?.id !== assignmentId || ticket.assignments.at(-1)?.deferred || ticket.ended) throw new ClusterError(409, 'delivery_source_expired', '成果来源工作项已失效。')
    this.assertExecution(ticket)
    this.delivery.capture(ticket, assignmentId, output)
    const group = this.records.groups.get(ticket.cluster.taskGroupId)!
    this.event(group, 'delivery.recorded', { ticket_id: ticketId, assignment_id: assignmentId })
  }
  cancelled(id: string): void {
    const group = this.records.groups.get(id)
    if (group?.stage !== 'cancelling') return
    const tickets: Ticket[] = []
    for (const ticketId of group.ticket_ids) {
      const ticket = this.repo.tickets.get(ticketId)
      if (!ticket?.ended || ticket.assignments.some(a => a.state !== 'ended')) return
      tickets.push(ticket)
    }
    const interrupted: string[] = []
    for (const ticket of tickets) {
      const before = interrupted.length
      for (const assignment of ticket.assignments) {
        const native = assignment.native
        if (!native || !['starting', 'running'].includes(native.state)) continue
        native.state = 'interrupted'
        if (native.resumption === 'requested') native.resumption = 'unconfirmed'
        native.error = '停止期间未能确认原生会话退出，请核对原生会话和文件。未自动重发。'
        interrupted.push(assignment.id)
      }
      if (interrupted.length !== before) this.repo.tickets.save(ticket)
    }
    if (interrupted.length) group.blocker = '任务已停止，部分原生会话退出结果未知，请核对会话和文件。'
    group.stage = 'cancelled'; group.version++
    this.event(group, 'task.cancelled', interrupted.length ? { interrupted, reason: group.blocker } : {})
  }
  private validateFreshSource(group: TaskGroup, ticket: Ticket, sourceId: string, queued: boolean) {
    const source = ticketPlan(this.records.plans.get(group.plan_id!)!, ticket, id => this.records.plans.get(id))
    if (!source || ticket.assignments.find(a => a.id === sourceId)?.reworkSession === 'resume' ||
      source.changes?.actions?.some(a => a.step_id === ticket.cluster?.stepId && a.session === 'resume'))
      throw new ClusterError(409, 'strict_resume', '该工作项要求接续原会话，请核查原会话或先修订并重新确认。')
    const execution = this.execution, current = ticket.assignments.at(-1)!
    const at = ticket.assignments.length - (queued ? 2 : 1)
    const thread = freshResumeThread(ticket, id => execution?.recovery?.(id), at)
    if (!thread || !execution?.validateResume || ticket.assignments[at]?.id !== sourceId ||
        queued && (current.resumeThreadId || current.freshAfter !== sourceId))
      throw new ClusterError(409, 'unsafe_replay', '原会话已不可用，无法确认上次操作和文件状态，未启动新会话。请核对后重新规划。')
    // session.started writes the new binding before it reports the new thread to the dispatcher.
    if (!queued || !current.native)
      execution.validateResume(ticket, this.records.envelopes.get(group.envelope_id!)!, thread, sourceId)
  }
  /** Pausing hides owner review controls. If a held editor requires them,
   * unpause only the controls, without scheduling any work in this command. */
  private pausedReview(group: TaskGroup, tickets: Ticket[]) {
    if (!group.paused || !this.execution?.reviewResume || !group.plan_id) return
    const plan = this.records.plans.get(group.plan_id)
    if (!plan) return
    const holds = [...group.blocked_items ?? []], ids: string[] = []
    const view = { ...group, paused: false, blocked_items: holds }
    for (const ticket of tickets.filter(stalled)) {
      const attempt = ticket.assignments.at(-1)!
      if (!ticket.cluster || ticket.cluster.supplement || !plan.steps.some(s => s.id === ticket.cluster!.stepId)) continue
      if (!holds.some(h => h.ticket_id === ticket.id && h.assignment_id === attempt.id))
        holds.push(hold(plan, ticket, 'worker', attempt.report!.summary))
      if (!attempt.resumeReviewToken && attempt.native?.diagnostic?.phase !== 'handoff' &&
        !ticket.assignments.some(a => a.workingVersions?.length)) continue
      try {
        const { review } = this.inspectItem(view, ticket.id)
        const source = this.execution.recovery?.(review.source_id)
        if (attempt.resumeReviewToken || review.legacy || review.files.length && (review.pending || review.unknown ||
          !source?.tool_records_complete || source.side_effects === 'external_or_unknown')) ids.push(ticket.id)
      } catch (error) {
        if (!(error instanceof ClusterError)) throw error
        // No exception to the original group checks without a verified review.
      }
    }
    if (ids.length) return { ids, holds }
  }
  /** No state changes or dispatch. All affected tickets must pass together. */
  private inspectResume(group: TaskGroup) {
    const execution = this.execution
    if (!execution) throw new ClusterError(409, 'runtime_unverified', DISPATCH_PENDING)
    if (!group.ticket_ids.length || !group.grant_id || !group.plan_id || !group.envelope_id)
      throw new ClusterError(409, 'execution_not_authorized', '没有已获批准的待恢复工作项。')
    if (group.pending_revision || ['queued', 'running'].includes(group.planning?.state ?? ''))
      throw new ClusterError(409, 'resume_unavailable', '当前计划仍在修订，请先处理修订再核对原工作项。')
    const tickets = group.ticket_ids.map(ticketId => this.repo.tickets.get(ticketId)!)
    this.currentAuthority(group, 'resume')
    const fresh: string[] = []
    const review = this.pausedReview(group, tickets)
    if (review) return { blocked: [], fresh, review }
    for (const ticket of tickets) if (!ticket.ended) {
      const scope = this.authorizeAssignment(ticket)!
      const step = ticket.cluster?.supplement?.step ?? scope.plan.steps.find(s => s.id === ticket.cluster?.stepId)
      // Recheck the blocked step only. Future dependents may have no registered inputs yet.
      if (step && (stalled(ticket) ||
        group.blocked_items?.some(b => b.kind === 'preflight' && b.ticket_id === ticket.id)))
        this.checkHandoff(group, scope.plan, ticket, step, scope.envelope)
      const pending = ticket.assignments.at(-1)
      if (pending?.freshAfter && !pending.native && pending.state === 'pending') {
        this.validateFreshSource(group, ticket, pending.freshAfter, true)
        fresh.push(ticket.id)
      } else if (pending?.resumeThreadId && pending.deferred && !pending.native && pending.state === 'pending') {
        // The unstarted assignment has no native receipt. Validate the same
        // predecessor and target as at the original recovery request.
        const prior = { ...ticket, assignments: ticket.assignments.slice(0, -1) }
        const source = prior.assignments.at(-1)
        const review = pending.resumeReviewToken && execution.reviewResume?.(prior, scope.envelope)
        if (pending.resumeReviewToken && (!review || review.token !== pending.resumeReviewToken || !execution.validateResume))
          throw new ClusterError(409, 'resume_review_changed', '暂停前核对的操作或文件已变化，请重新核对。')
        const thread = review ? review.thread : source?.report?.state === 'ready' ? source.native?.thread_id
          : explicitResumeThread(prior, id => execution.recovery?.(id))
        if (thread !== pending.resumeThreadId || !source || execution.recovery?.(source.id)?.session_unavailable)
          throw new ClusterError(409, 'native_reference_missing', '暂停前的续接依据已变化，请核对已有操作。')
        execution.validateResume?.(prior, this.records.envelopes.get(group.envelope_id!)!, thread)
      }
    }
    // A previous item confirmation never authorizes a group-wide retry.
    const blocked = tickets.filter(stalled).map(ticket => {
      const attempt = ticket.assignments.at(-1)!, native = attempt.native
      if (attempt.resumeReviewToken)
        throw new ClusterError(409, 'resume_review_required', '此项接续后再次受阻，请单独重新核对操作和文件。')
      if (execution.recovery?.(attempt.id)?.session_unavailable) {
        this.validateFreshSource(group, ticket, attempt.id, false)
        fresh.push(ticket.id)
        return { ticket, freshAfter: attempt.id }
      }
      if ((group.paused && !native && !attempt.freshAfter && !attempt.resumeThreadId) ||
        (native?.thread_id?.trim() && isApiRuntime(native.runtime)))
        return { ticket, thread: undefined }
      const thread = explicitResumeThread(ticket, id => execution.recovery?.(id))
      if (!thread && attempt.resumeThreadId && native?.diagnostic?.phase === 'handoff' && native.diagnostic.code === 'hash_mismatch')
        throw new ClusterError(409, 'native_reference_missing', '文件交接中断，无法整组恢复。请在计划详情选择受阻工作项，核对原会话、工作文件与历史操作。')
      if (!thread) throw new ClusterError(409, 'native_reference_missing', '缺少可核对的原生会话编号；请检查已有操作后交给总控重新规划。')
      const envelope = this.records.envelopes.get(group.envelope_id!)!
      // Decline a known working-file conflict before the group request creates any attempts.
      if (ticket.assignments.findLast(a => a.native?.thread_id === thread)?.workingVersions?.length &&
        execution.reviewResume?.(ticket, envelope, false).thread !== thread)
        throw new ClusterError(409, 'resume_review_required', '请在计划中单独核对工作文件和历史操作。')
      execution.validateResume?.(ticket, envelope, thread)
      return { ticket, thread }
    })
    return { blocked, fresh, review: undefined }
  }
  resumeEligibility(id: string, actor: string): NonNullable<TaskGroupDetail['resume_check']> {
    try {
      const group = this.require(id, actor)
      this.check(group, group.version, ['waiting_input'])
      const { fresh, review } = this.inspectResume(group)
      if (review) return { ok: true, review_ticket_ids: review.ids }
      return fresh.length ? { ok: true, fresh_ticket_ids: fresh } : { ok: true }
    } catch (error) {
      return error instanceof ClusterError ? { ok: false, code: error.code, reason: error.message }
        : { ok: false, code: 'preflight_failed', reason: '无法核对原生会话和执行条件，请检查已有操作后再恢复。' }
    }
  }
  /** Read-only review scoped to a single blocked editor. Never grants a fresh thread or dispatches its siblings. */
  private inspectItem(group: TaskGroup, ticketId: string) {
    const execution = this.execution
    if (!execution?.reviewResume || !execution.validateResume || !this.retryTicket || group.paused ||
      group.pending_revision || ['queued', 'running'].includes(group.planning?.state ?? '') || !group.ticket_ids.includes(ticketId))
      throw new ClusterError(409, 'resume_unavailable', '任务处于暂停或修订状态，或当前工作项不可单独接续。')
    const ticket = this.repo.tickets.get(ticketId)
    const attempt = ticket?.assignments.at(-1)
    const native = attempt?.native
    if (!ticket?.cluster || ticket.cluster.taskGroupId !== group.id || !stalled(ticket) || ticket.cluster.supplement ||
      !attempt || !native || isApiRuntime(native.runtime) || native.runtime === 'claude_cli' ||
      !['failed', 'interrupted', 'stopped'].includes(native.state) || attempt.reworkFeedback && !attempt.workingVersions?.length ||
      rounds(group).some(r => r.processed.includes(ticketId)) || group.pending_inputs?.includes(ticketId) ||
      !group.blocked_items?.some(b => b.kind === 'worker' && b.ticket_id === ticketId && b.step_id === ticket.cluster!.stepId && b.assignment_id === attempt.id) ||
      group.blocked_items.some(b => b.kind !== 'worker' && (b.ticket_id === ticketId || b.affected_steps.includes(ticket.cluster!.stepId))) ||
      ticket.assignments.some(a => execution.active?.(a.id) || a.native?.exit_unknown || a.native?.requests?.some(r => r.state === 'pending')))
      throw new ClusterError(409, 'not_stalled', '请核对当前受阻工作项、原进程和待处理请求。')
    this.currentAuthority(group, ticket)
    const { plan, envelope } = this.authorizeAssignment(ticket)!
    const step = plan.steps.find(s => s.id === ticket.cluster!.stepId)
    if (!step || independentVerification(step) ||
      !readiness(group, plan, group.ticket_ids.map(key => this.repo.tickets.get(key)!), this.delivery, ticket, false).ready)
      throw new ClusterError(409, 'dependency_pending', '该工作项需要先核对上游依赖或独立验收条件。')
    const { thread, ...review } = execution.reviewResume(ticket, envelope)
    execution.validateResume(ticket, envelope, thread)
    return { thread, review: { ...review, expected_version: group.version, ticket_id: ticket.id, assignment_id: attempt.id } }
  }
  reviewItem(id: string, ticketId: string, actor: string) {
    const group = this.require(id, actor)
    this.check(group, group.version, ['waiting_input'])
    return this.inspectItem(group, ticketId).review
  }
  resumeItem(id: string, input: z.infer<typeof ResumeItem>, identity: CommandIdentity): TaskGroupDetail {
    const request = ResumeItem.parse(input)
    return this.command(identity, 'resume-item:' + id, request, () => {
      const group = this.require(id, identity.actor)
      this.check(group, request.expected_version, ['waiting_input'])
      const { thread, review } = this.inspectItem(group, request.ticket_id)
      if (request.assignment_id !== review.assignment_id || request.token !== review.token)
        throw new ClusterError(409, 'resume_review_changed', '工作项、文件或操作记录已变化，请重新核对。')
      const retried = this.retryTicket!(review.ticket_id)
      const pending = retried.assignments.at(-1)!
      pending.resumeThreadId = thread
      pending.resumeReviewToken = review.token
      this.repo.tickets.save(retried)
      // retryTicket already queued precisely this attempt. A global dispatch here could start unrelated work.
      const held = group.blocked_items!.filter(b => b.ticket_id !== review.ticket_id || b.assignment_id !== review.assignment_id || b.kind !== 'worker')
      if (held.length) { group.blocked_items = held; group.blocker = held[0]!.reason }
      else { delete group.blocked_items; delete group.blocker; group.stage = 'running' }
      group.version++
      this.event(group, 'execution.item_resume_requested', { ticket_id: review.ticket_id, assignment_id: pending.id,
        previous_assignment_id: review.assignment_id, source_assignment_id: review.source_id, actor: identity.actor,
        legacy: review.legacy, files: review.files, pending: review.pending, unknown: review.unknown }, 'work_item')
      return id
    })
  }
  resume(id: string, input: Versioned, identity: CommandIdentity): TaskGroupDetail {
    const request = VersionSchema.parse(input)
    return this.command(identity, `resume:${id}`, request, () => {
      const group = this.require(id, identity.actor)
      this.check(group, request.expected_version, ['waiting_input'])
      const { blocked, fresh, review } = this.inspectResume(group)
      delete group.paused
      if (review) {
        group.blocked_items = review.holds
        group.blocker = '已解除暂停，未派发工作。请在计划详情中逐项核对文件与历史操作，再接续原会话。'
        group.version++
        this.event(group, 'execution.resuming', { review_ticket_ids: review.ids, dispatch: false })
        return id
      }
      delete group.blocked_items
      group.stage = 'running'; group.version++; delete group.blocker
      this.event(group, 'execution.resuming', fresh.length ? { fresh_ticket_ids: fresh } : {})
      for (const { ticket, thread, freshAfter } of blocked) {
        const retried = this.retryTicket!(ticket.id)
        const repair = rounds(group).find(r => r.processed.includes(ticket.id))
        if (repair) retried.assignments.at(-1)!.reworkFeedback = ticket.assignments.at(-1)?.reworkFeedback ?? repair.feedback
        if (repair && ticket.assignments.at(-1)?.reworkSession === 'resume') retried.assignments.at(-1)!.reworkSession = 'resume'
        if (thread) retried.assignments.at(-1)!.resumeThreadId = thread
        if (freshAfter) retried.assignments.at(-1)!.freshAfter = freshAfter
        this.repo.tickets.save(retried)
      }
      this.dispatch(id)
      return id
    })
  }
  pause(id: string, input: Versioned, identity: CommandIdentity): TaskGroupDetail {
    const request = VersionSchema.parse(input)
    return this.command(identity, `pause:${id}`, request, () => {
      const group = this.require(id, identity.actor)
      this.check(group, request.expected_version, ['running', 'waiting_input'])
      group.paused = true; group.stage = 'waiting_input'; group.version++
      group.blocker = '任务已按用户要求暂停，保留原计划与授权；可在群聊要求恢复或调整。'
      this.event(group, 'execution.paused')
      for (const ticketId of group.ticket_ids) this.pauseTicket?.(ticketId)
      return id
    })
  }
}
