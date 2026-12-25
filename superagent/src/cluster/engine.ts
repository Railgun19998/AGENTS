/** Stage commands run only through Engine, inside the native Store transaction. */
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
import { TaskDelivery } from './delivery.ts'
import { hold, mergeHolds, readiness, repairTargets, replayProof, rounds, stalled, upstream } from './branch-scheduling.ts'
import { fileRootId, fingerprint, locateFile } from './file-storage.ts'
import { acceptanceText, independentVerification, isApiRuntime, type BlockedWorkItem, type PlanStep, type NativeRecovery } from './model.ts'
export const MAX_AUTO_REWORK = 3
export type ReworkTarget = { step_id: string; instruction: string }
type Reopen = (id: string, feedback: string, thread?: string, defer?: boolean) => void
import { ClusterError, type ApproveStage, type ClusterRepository, type CommandIdentity, type CreateTask, type ExecutionEnvelope,
  type PlanRevision, type SaveEnvelope, type SavePlan, type TaskGroup, type TaskGroupDetail, type Versioned, type SubmitGoal, type RequestPlan, type Reachability } from './model.ts'

/** Stable across object-key order, including requests replayed by a different control client. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]))
  return value
}
export const digest = (value: unknown): string => `sha256:${createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')}`
const DISPATCH_PENDING = '执行范围已确认；本地任务业务运行时与分派器尚未验收，当前未派发业务工作项或工具。'

/** Engine-owned local stage commands; the caller supplies the native repository transaction. */
export class ClusterCommands {
  constructor(private readonly repo: Repositories, private readonly now: () => string, private readonly stopTicket: (id: string) => unknown,
    private readonly execution?: EngineOptions['clusterExecution'] & { recovery?(id: string): NativeRecovery | undefined }, private readonly launchTicket?: (id: string) => void,
    private readonly retryTicket?: (id: string) => Ticket, private readonly pauseTicket?: (id: string) => void,
    private readonly settled?: (id: string) => void, private readonly reopen?: Reopen) {}
  private get records(): ClusterRepository {
    if (!this.repo.cluster) throw new ClusterError(503, 'cluster_unavailable', '当前存储未启用本地任务扩展。')
    return this.repo.cluster
  }
  private get delivery() { return new TaskDelivery(this.repo, this.now) }
  detail(id: string, actor: string, includeEvents = true): TaskGroupDetail {
    const task = this.require(id, actor), r = this.records
    this.delivery.refresh(id)
    const plan = task.plan_id ? r.plans.get(task.plan_id) : undefined
    return { task, ...(plan ? { plan } : {}),
      ...(plan?.previous_plan_id ? { previous_plan: r.plans.get(plan.previous_plan_id) } : {}),
      ...(plan?.previous_envelope_id ? { previous_envelope: r.envelopes.get(plan.previous_envelope_id) } : {}),
      attachments: r.attachments.list(id, actor), delivery: this.delivery.detail(task),
      ...(task.envelope_id ? { envelope: r.envelopes.get(task.envelope_id) } : {}),
      ...(task.grant_id ? { grant: r.grants.get(task.grant_id) } : {}), approvals: r.approvals.list(id),
      events: includeEvents ? r.events.recent(id) : [], last_seq: r.events.lastSeq(includeEvents ? undefined : id),
      native_requests: task.ticket_ids.flatMap(ticketId => this.repo.tickets.get(ticketId)?.assignments.flatMap(attempt => attempt.native?.requests ?? []) ?? []),
      work_items: task.ticket_ids.flatMap(ticketId => {
        const ticket = this.repo.tickets.get(ticketId)
        const agent = ticket?.cluster?.supplement?.binding.configuration.agent || task.envelope_id && r.envelopes.get(task.envelope_id)?.bindings?.find(binding => binding.step_id === ticket?.cluster?.stepId)?.configuration.agent
        return ticket?.cluster ? [{ id: ticket.id, title: ticket.title, role: ticket.cluster.role, attempts: ticket.assignments.length,
          resumption: ticket.assignments.at(-1)?.native?.resumption,
          ...(agent ? { agent_id: agent.id, agent_name: agent.name } : {}),
          report: ticket.assignments.at(-1)?.report?.summary, blocks: ticket.assignments.at(-1)?.report?.blocks, runtime: ticket.assignments.at(-1)?.native?.runtime,
          ...(() => {
            const event = r.events.recent(id).find(event => ['file.write_waiting', 'file.write_acquired'].includes(event.type) && event.data.assignment_id === ticket.assignments.at(-1)?.id)
            return event?.type === 'file.write_waiting' && !ticket.ended ? { file_wait: String(event.data.reason) } : {}
          })(),
          ...(ticket.ended ? { outcome: ticket.ended.outcome } : {}) }] : []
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
  private event(group: TaskGroup, type: string, data: Record<string, unknown> = {}): void {
    group.updated_at = this.now()
    this.records.groups.save(group)
    this.records.events.add({ task_group_id: group.id, at: group.updated_at, version: group.version, type, data })
    if (!group.deleted_at && ['verifying', 'awaiting_delivery_approval', 'completed', 'replied', 'self_checked'].includes(group.stage)) this.settled?.(group.id)
  }
  create(input: CreateTask, identity: CommandIdentity, reserved?: string): TaskGroupDetail {
    const request = CreateTaskSchema.parse(input)
    return this.command(identity, 'create', request, () => {
      if (request.project_id) this.requireProject(request.project_id, identity.actor)
      const id = reserved ?? randomUUID(), at = this.now(), triggerId = `local:${id}`
      const group: TaskGroup = { id, ...request, owner: identity.actor, version: 1, stage: 'planning', created_at: at, updated_at: at,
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
      if (restarting && !request.feedback.trim() && !request.attachment_ids?.length)
        throw new ClusterError(400, 'message_required', '请发送新消息以重新唤起此任务。')
      if (group.planning?.state === 'queued' || group.planning?.state === 'running') throw new ClusterError(409, 'planner_busy', '总控正在处理此任务，请等待结果。')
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
      this.delivery.invalidate(id, true)
      if (group.grant_id) this.records.grants.revoke(group.grant_id, this.now())
      for (const ticketId of group.ticket_ids) this.stopTicket(ticketId)
      delete group.rework
      delete group.parallel_reworks
      delete group.blocked_items
      group.ticket_ids = []; group.version++; group.stage = 'planning'
      delete group.paused
      group.previous_envelope_id = group.envelope_id ?? group.previous_envelope_id
      delete group.grant_id; delete group.envelope_id; delete group.reply
      if (!diagnostic) delete group.blocker
      group.planning = { id: randomUUID(), kind: diagnostic ? 'diagnostic' : retryKind, state: 'queued', feedback: request.feedback,
        attachment_ids: request.attachment_ids ?? [],
        ...(diagnostic ? { retry_kind: retryKind } : {}) }
      if (request.attachment_ids?.length) this.event(group, 'attachments.added', { ids: request.attachment_ids, job_id: group.planning.id })
      if (request.feedback) appendMemory(this.repo.memory, { task_group_id: id, scope: '', key: 'feedback:' + group.planning.id,
        kind: 'user.feedback', actor: identity.actor, trust: 'user', content: request.feedback, at: this.now(), source_ids: [] })
      this.event(group, 'planning.queued', { feedback: request.feedback })
      return id
    })
  }
  /** Internal worker entry: atomically claims a durable job before any provider request. */
  beginPlanning(id: string, jobId: string): TaskGroup | undefined {
    const group = this.records.groups.get(id)
    if (group?.stage !== 'planning' || group.planning?.id !== jobId || group.planning.state !== 'queued') return
    group.planning.state = 'running'; group.version++
    this.event(group, 'planning.started')
    return group
  }
  finishPlanning(id: string, jobId: string, output: unknown, source: NonNullable<PlanRevision['generated_by']>, blocks?: import('./visual-model.ts').VisualBlock[]): void {
    const group = this.records.groups.get(id)
    if (group?.stage !== 'planning' || group.planning?.id !== jobId || group.planning.state !== 'running') return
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
    const result = GeneratedPlanSchema.parse(output)
    group.title = result.title
    group.planning.state = 'completed'
    this.records.groups.save(group)
    const { title: _title, blocks: _blocks, ...proposal } = result
    this.savePlan(id, { expected_version: group.version, ...proposal }, { actor: group.owner, idempotency_key: `planner-result:${jobId}` }, source)
    if (blocks?.length) appendMemory(this.repo.memory, { task_group_id: id, scope: '', key: 'plan-visual:' + jobId, kind: 'agent.reply', actor: 'orchestrator',
      role: 'orchestrator', trust: 'context', content: '工作计划：' + result.title, blocks, at: this.now(), source_ids: [], thread_id: source.thread_id, turn_id: source.turn_id })
  }
  planningFailure(id: string, jobId: string, message: string, diagnostic?: import('./planning-error.ts').PlanningDiagnostic): void {
    const group = this.records.groups.get(id)
    if (group?.stage !== 'planning' || group.planning?.id !== jobId || group.planning.state !== 'running') return
    group.planning.state = 'failed'; group.planning.error = message; group.blocker = message; group.version++
    if (diagnostic) group.planning.diagnostic = diagnostic
    if (group.title === '总控正在创建任务…') group.title = group.goal.slice(0, 160)
    this.event(group, 'planning.failed', { job_id: jobId, reason: message, ...(diagnostic ? { diagnostic } : {}) })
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
    if (group?.stage !== 'planning' || group.planning?.id !== jobId || group.planning.state !== 'running') return
    group.planning.checks = [...(group.planning.checks ?? []).filter(item => (item.agent_id ?? item.role) !== (check.agent_id ?? check.role)), check]
    this.event(group, 'self_check.result', { ...check, job_id: jobId })
  }
  private preparePlan(group: TaskGroup, request: ReturnType<typeof PlanSchema.parse>, source?: PlanRevision['generated_by']) {
    const id = group.id
    const directory = group.project_id ? this.records.projects.get(group.project_id)?.working_directory : undefined
    if (request.execution && (!directory || win32.resolve(request.execution.working_directory).toLowerCase() !== win32.resolve(directory).toLowerCase()))
      throw new ClusterError(400, 'project_directory_mismatch', '总控执行设定必须使用已选择的项目文件夹。')
    for (const step of request.steps) for (const reference of step.references ?? []) {
      if (referenceEntries(this.repo, group, reference).some(entry => entry.meeting_id || entry.actor === 'meeting'))
        throw new ClusterError(409, 'meeting_reference', '会议结论仅供讨论参考，不能作为执行工单的历史原文。')
    }
    const reused = [...new Set(request.steps.flatMap(step => step.reuse_artifact_ids ?? []))]
    const artifacts = this.delivery.state(id).artifacts
    for (const artifactId of reused) {
      const artifact = artifacts.find(item => item.id === artifactId), source = artifact && this.repo.tickets.get(artifact.ticket_id)
      if (!artifact || source?.cluster?.taskGroupId !== id || source.ended?.outcome !== 'completed'
        || !this.delivery.completedSource(source, artifact) || source.cluster.planHash !== artifact.plan_hash)
        throw new ClusterError(409, 'delivery_reuse_invalid', '复用成果不存在、不属于当前任务或来源工作项未正常完成，请重新选择确定版本。')
      if (artifact.file && directory) {
        const file = artifact.file
        const current = file.root_id === fileRootId(directory, 'project') && !file.invalidated_at
          && fingerprint(locateFile(directory, file.relative_path).path)
        if (!current || current.sha256 !== artifact.sha256 || current.bytes !== artifact.bytes)
          throw new ClusterError(409, 'delivery_reuse_invalid', '复用文件已变更或失效，请重新核实成果。')
      }
    }
    const revision = this.records.plans.count(id) + 1
    const { expected_version: _, ...data } = request
    const plan: PlanRevision = { id: randomUUID(), task_group_id: id, revision, created_at: this.now(),
      hash: digest({ task_group_id: id, revision, goal: group.goal, ...data }), ...data,
      previous_plan_id: group.plan_id, previous_envelope_id: group.envelope_id ?? group.previous_envelope_id,
      ...(source ? { generated_by: source } : {}) }
    return { plan, reused }
  }
  private prepareEnvelope(group: TaskGroup, plan: PlanRevision, request: ReturnType<typeof EnvelopeSchema.parse>) {
    const id = group.id
    const { expected_version: _, ...requestedScope } = request
    const project = group.project_id ? this.records.projects.get(group.project_id) : undefined
    const mode = permissionMode(group.permission_mode)
    if (group.project_id) this.requireProject(group.project_id, group.owner)
    if (plan.execution && !project?.working_directory ||
      project?.working_directory && win32.resolve(project.working_directory).toLowerCase() !== win32.resolve(requestedScope.working_directory).toLowerCase())
      throw new ClusterError(409, 'project_directory_mismatch', '执行范围与当前项目目录不一致，请重新核对。')
    if (group.network_access === false && (requestedScope.network_access || mode === 'full'))
      throw new ClusterError(409, 'network_scope', '本任务禁止工具联网，请保持禁网或向用户澄清。')
    if (plan.generated_by && mode === 'full' && (!requestedScope.network_access || requestedScope.tools.includes('native-read-only')))
      throw new ClusterError(409, 'permission_scope', '完全访问与计划要求的禁止联网或只读权限不一致，请核实权限。')
    const scope = { ...requestedScope, ...group.permission_mode ? { permission_mode: mode } : {},
      ...(mode === 'full' ? { tools: ['native'], network_access: true } : {}), ...(project?.environment ? { environment: project.environment } : {}) }
    if (scope.environment?.kind !== undefined && scope.environment.kind !== 'local' && project?.working_directory !== scope.working_directory)
      throw new ClusterError(400, 'project_directory_mismatch', '使用项目环境时，执行目录必须与项目文件夹一致。')
    if (scope.tools.includes('native-read-only') && plan.steps.some(step => step.write_paths?.length || step.output_files?.length))
      throw new ClusterError(409, 'tool_scope', '只读范围与写入或文件交付要求冲突。')
    const bindings = this.execution?.prepare(plan, scope)
    const envelope: ExecutionEnvelope = { id: randomUUID(), task_group_id: id, plan_hash: plan.hash, created_at: this.now(),
      hash: digest({ task_group_id: id, plan_hash: plan.hash, ...scope, ...bindings ? { bindings } : {} }), ...scope, ...bindings ? { bindings } : {} }
    return envelope
  }
  private persistPlan(group: TaskGroup, plan: PlanRevision, reused: string[]) {
    const id = group.id, source = plan.generated_by
    this.records.plans.add(plan)
    appendMemory(this.repo.memory, { task_group_id: id, scope: '', key: 'plan:' + plan.id, kind: 'plan', actor: source?.role ?? 'orchestrator',
      role: source?.role ?? 'orchestrator', trust: 'context', content: JSON.stringify({ ...plan, steps: plan.steps.map(({ references, ...step }) => step) }), at: plan.created_at, source_ids: [],
      ...source ? { thread_id: source.thread_id, turn_id: source.turn_id } : {} })
    if (group.grant_id) this.records.grants.revoke(group.grant_id, this.now())
    for (const ticketId of group.ticket_ids) this.stopTicket(ticketId)
    this.delivery.invalidate(id, true, reused)
    delete group.previous_envelope_id
    delete group.rework
    delete group.parallel_reworks
    delete group.blocked_items
    group.ticket_ids = []; group.plan_id = plan.id; group.version++; group.stage = 'awaiting_plan_approval'
    delete group.envelope_id; delete group.grant_id; delete group.blocker
    this.event(group, 'plan.revised', { revision: plan.revision, hash: plan.hash })
  }
  private persistEnvelope(group: TaskGroup, envelope: ExecutionEnvelope) {
    this.records.envelopes.add(envelope)
    group.envelope_id = envelope.id; group.version++
    if (group.stage !== 'awaiting_plan_approval') group.stage = 'awaiting_execution_approval'
    this.event(group, 'execution.prepared', { hash: envelope.hash })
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
      permission_mode: current?.permission_mode ?? input.permission_mode ?? 'ask',
      network_access: current?.network_access === false ? false : input.network_access }
    const request = PlanSchema.parse({ ...proposal, expected_version: group.version })
    const { plan, reused } = this.preparePlan(group, request, source)
    if (!request.execution) throw new ClusterError(400, 'execution_required', '会议计划缺少执行范围。')
    const envelope = this.prepareEnvelope(group, plan, { ...request.execution, expected_version: group.version })
    return { plan, envelope, group, reused }
  }
  adoptMeetingPlan(input: import('./model.ts').MeetingPlanInput, reviewed: { plan: PlanRevision; envelope: ExecutionEnvelope }, identity: CommandIdentity) {
    const { group, plan, envelope, reused } = this.previewMeetingPlan(input)
    if (identity.actor !== group.owner || reviewed.plan.hash !== plan.hash || reviewed.envelope.hash !== envelope.hash)
      throw new ClusterError(409, 'target_conflict', '计划、执行范围或成员已变化，请重新定稿。')
    const id = group.id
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
    const request = PlanSchema.parse(input)
    return this.command(identity, `plan:${id}`, request, () => {
      const group = this.require(id, identity.actor)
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
      const stages = { plan: 'awaiting_plan_approval', execution: 'awaiting_execution_approval', delivery: 'awaiting_delivery_approval' } as const
      this.check(group, request.expected_version, [stages[request.stage]])
      if (request.stage === 'delivery') {
        this.delivery.confirm(group, request.target_hash, identity.actor, request.decision)
        this.records.approvals.add({ id: randomUUID(), task_group_id: id, ...request, actor: identity.actor, at: this.now() })
        group.version++; delete group.blocker
        group.stage = request.decision === 'approve' ? 'completed' : 'verifying'
        if (request.decision === 'reject') group.blocker = '交付已退回，请向总控说明修改要求，安排返工及重新验收。'
        if (request.decision === 'approve' && group.grant_id) this.records.grants.revoke(group.grant_id, this.now())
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
        if (plan.steps.some(step => step.reuse_artifact_ids?.length))
          this.preparePlan(group, PlanSchema.parse({ expected_version: group.version, steps: plan.steps }))
        const { runtime, working_directory, tools, external_data, max_workers, network_access } = prepared
        const live = this.prepareEnvelope(group, plan, EnvelopeSchema.parse({ expected_version: group.version,
          runtime, working_directory, tools, external_data, max_workers, network_access }))
        if (live.hash !== prepared.hash) throw new ClusterError(409, 'target_conflict', '执行范围、环境或成员已变化，请重新审阅。')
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
          envelope_hash: envelope.hash, scope: { runtime: envelope.runtime, working_directory: envelope.working_directory,
            ...envelope.permission_mode ? { permission_mode: envelope.permission_mode } : {},
            tools: envelope.tools, external_data: envelope.external_data, max_workers: envelope.max_workers,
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
  private supplement(group: TaskGroup): NonNullable<Ticket['cluster']>['supplement'] {
    if (!this.execution || !(group.stage === 'verifying' || group.stage === 'waiting_input' &&
      group.blocked_items?.some(item => item.kind === 'acceptance')) || group.paused || group.mode === 'agent'
      || !group.plan_id || !group.envelope_id || !group.grant_id) return
    const plan = this.records.plans.get(group.plan_id), envelope = this.records.envelopes.get(group.envelope_id)
    const grant = this.records.grants.get(group.grant_id)
    if (!plan || !envelope || !grant || grant.revoked_at || grant.task_group_id !== group.id || envelope.task_group_id !== group.id
      || grant.plan_hash !== plan.hash || envelope.hash !== grant.envelope_hash || envelope.plan_hash !== plan.hash
      || this.repo.tickets.list().some(t => t.cluster?.taskGroupId === group.id && t.cluster.planHash === plan.hash && t.cluster.supplement)
      || !this.delivery.needsVerification(group)) return
    const completed = new Set(group.ticket_ids.flatMap(id => {
      const ticket = this.repo.tickets.get(id)
      return ticket?.cluster?.planHash === plan.hash && ticket.ended?.outcome === 'completed' ? [ticket.cluster.stepId] : []
    }))
    const step: PlanStep = { id: randomUUID(), role: 'verifier', title: '独立补验',
      acceptance: '核对当前候选成果的确定版本，逐项提交 checks。仅在宿主分配的 verify_scratch_dir 内独立编写运行测试，无临时区时保持只读。记录输入、预期、实际与复现方法。',
      depends_on: plan.steps.filter(s => completed.has(s.id)).map(s => s.id),
      acceptance_items: this.delivery.supplementItems(group), write_paths: [] }
    if (!independentVerification(step)) return
    const reviewers = envelope.bindings?.filter(b => b.configuration.agent.role === 'verifier') ?? []
    if (new Set(reviewers.map(b => b.configuration.agent.id)).size > 1) return
    const binding = reviewers.length ? { ...reviewers[0]!, step_id: step.id } : this.execution.prepare({ ...plan, steps: [step] }, grant.scope)[0]
    if (!binding || binding.configuration.agent.role !== 'verifier' || this.delivery.candidates(group.id).some(a => a.agent_id === binding.configuration.agent.id)) return
    step.agent_id = binding.configuration.agent.id
    return { step, binding }
  }
  canVerify(id: string): boolean {
    try { return !!this.supplement(this.records.groups.get(id)!) } catch { return false }
  }
  verify(id: string, input: Versioned, identity: CommandIdentity): TaskGroupDetail {
    const request = VersionSchema.parse(input)
    return this.command(identity, 'verify:' + id, request, () => {
      const group = this.require(id, identity.actor)
      this.check(group, request.expected_version, ['verifying', 'waiting_input'])
      const supplement = this.supplement(group)
      if (!supplement) throw new ClusterError(409, 'verification_unavailable', '当前无法补验，请核查授权、成果、缺陷和补验次数。')
      this.createTickets(group, supplement)
      group.stage = 'running'; group.version++; delete group.blocker
      this.event(group, 'verification.dispatched', { step_id: supplement.step.id })
      this.dispatch(id)
      return id
    })
  }
  private createTickets(group: TaskGroup, supplement?: NonNullable<Ticket['cluster']>['supplement']): void {
    const plan = this.records.plans.get(group.plan_id!)!
    const thread = this.repo.threads.get(`local:${group.id}`)!
    for (const step of supplement ? [supplement.step] : plan.steps) {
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
      if (group.grant_id) this.records.grants.revoke(group.grant_id, this.now())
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
  /** A deferred assignment also needs the current execution grant and pinned configuration. */
  authorizeAssignment(ticket: Ticket) {
    const local = this.repo.triggers.get(ticket.origin.triggerId)?.source === 'local'
    if (!local && !ticket.cluster) return
    const group = ticket.cluster && this.records.groups.get(ticket.cluster.taskGroupId)
    if (group?.draining_assignments?.length) throw new ClusterError(409, 'previous_execution_pending', '旧版执行进程尚未确认退出。')
    const grant = group?.grant_id && this.records.grants.get(group.grant_id)
    if (!group || !group.ticket_ids.includes(ticket.id) || !grant || grant.revoked_at || grant.task_group_id !== group.id || group.stage === 'cancelled'
      || group.stage === 'cancelling' || ticket.cluster?.planHash !== grant.plan_hash) {
      throw new ClusterError(409, 'execution_not_authorized', '工作项没有有效的阶段确认与执行授权。')
    }
    const envelope = group.envelope_id && this.records.envelopes.get(group.envelope_id)
    const plan = group.plan_id && this.records.plans.get(group.plan_id)
    if (!plan || plan.task_group_id !== group.id || plan.hash !== grant.plan_hash
      || !envelope || envelope.task_group_id !== group.id || envelope.hash !== grant.envelope_hash || envelope.plan_hash !== grant.plan_hash
      || ticket.mandate.strength !== 'explicit' || ticket.mandate.policyVersion !== `local:${grant.plan_hash}`
      || !['waiting_input', 'running'].includes(group.stage)) throw new ClusterError(409, 'execution_not_authorized', '执行范围或工作项授权已经失效。')
    if (!this.execution) throw new ClusterError(409, 'runtime_unverified', DISPATCH_PENDING)
    this.execution.validate(ticket, envelope)
    return { group, plan }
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
    if (current?.reworkFeedback && (!current.native || current.native.state === 'starting') &&
      ['blocked', 'failed'].includes(previous?.report?.state ?? '')) {
      const proof = replayProof(latest, id => this.execution?.recovery?.(id), latest.assignments.length - 2)
      if (!proof || current.resumeThreadId !== proof.thread)
        throw new ClusterError(409, 'unsafe_replay', '恢复前的文件或会话依据已变化，请核对后再决定。')
    }
    const step = ticket.cluster!.supplement?.step ?? plan.steps.find(s => s.id === ticket.cluster!.stepId)
    if (!step) throw new ClusterError(409, 'execution_not_authorized', '计划中没有该工作项。')
    if (!step.depends_on.length && !step.requires_acceptance?.length) return
    const gate = readiness(group, plan, group.ticket_ids.map(id => this.repo.tickets.get(id)!), this.delivery, ticket)
    if (!gate.ready) throw new ClusterError(409, 'dependency_pending', gate.holds[0]?.reason ?? '上游工作项尚未完成。')
  }

  private budget(group: TaskGroup) {
    const hash = this.records.plans.get(group.plan_id!)!.hash
    return (group.automation ??= {})[hash] ??= { reworks: 0, recoveries: {} }
  }

  private recovery(ticket: Ticket) {
    const proof = replayProof(ticket, id => this.execution?.recovery?.(id))
    if (!proof)
      throw new ClusterError(409, 'unsafe_replay', '工具记录不完整或操作结果不确定，请用户核对后决定。')
    return proof.audit
  }

  private queue(ticket: Ticket, feedback: string, defer = true) {
    const attempt = ticket.assignments.at(-1), native = attempt?.native
    const thread = stalled(ticket) ? replayProof(ticket, id => this.execution?.recovery?.(id))?.thread
      : native && !isApiRuntime(native.runtime) ? native.thread_id : undefined
    this.reopen!(ticket.id, '先核对磁盘、已有状态和历史，跳过已完成操作。仅按原授权和写入范围执行。\n' + feedback, thread, defer)
  }

  private failures(group: TaskGroup) {
    const files = this.delivery.candidates(group.id)
    const checks = this.delivery.selectedChecks(group, files).filter(c => c.status === 'failed').map(check => ({
      check, file: files.find(file => file.id === check.artifact_id)!,
    }))
    return [...new Map([...checks, ...this.delivery.failedScenarios(group)].map(item => [
      JSON.stringify([item.file.id, item.check.ticket_id, item.check.method, item.check.evidence]), item,
    ])).values()]
  }

  reworkSteps(id: string, targets: ReworkTarget[], identity: CommandIdentity, sourceTicketId?: string) {
    return this.command(identity, 'rework:' + id, sourceTicketId ? { targets, sourceTicketId } : targets, () => {
      const group = this.require(id, identity.actor)
      this.check(group, group.version, ['verifying', 'waiting_input'])
      this.startRework(group, targets, false, sourceTicketId)
      return id
    })
  }

  private startRework(group: TaskGroup, targets: ReworkTarget[], automatic: boolean, sourceTicketId?: string) {
    const plan = this.records.plans.get(group.plan_id!)!, budget = this.budget(group)
    if (budget.reworks >= MAX_AUTO_REWORK) throw new ClusterError(409, 'rework_limit', '已返工 3 轮，请用户决定后续处理。')
    const tickets = group.ticket_ids.map(id => this.repo.tickets.get(id)!)
    const source = sourceTicketId && tickets.find(t => t.id === sourceTicketId)
    const requested = new Set(targets.map(t => t.step_id))
    const blocked = tickets.filter(t => stalled(t) && (sourceTicketId ? t.id === sourceTicketId : requested.has(t.cluster!.stepId)))
    const failures = this.failures(group).filter(({ file }) =>
      tickets.some(t => file.ticket_id === t.id && requested.has(t.cluster!.stepId)))
    if (group.paused || !this.reopen || !targets.length || (!failures.length && !blocked.length)
      || (sourceTicketId && !source)
      || new Set(targets.map(t => t.step_id)).size !== targets.length)
      throw new ClusterError(409, 'rework_unavailable', '当前没有可安全返工的工作项。')
    for (const ticket of blocked) {
      const a = ticket.assignments.at(-1)!
      if (a.deferred || a.report?.state !== 'blocked' || a.native?.state !== 'failed' || this.recovery(ticket).error_class !== 'unknown')
        throw new ClusterError(409, 'rework_unavailable', '运行中或运行时故障不能通过返工重放。')
    }
    const allowed = new Set(blocked.flatMap(ticket => repairTargets(plan, tickets, ticket)))
    if (!blocked.length) for (const { file } of failures) allowed.add(this.repo.tickets.get(file.ticket_id)!.cluster!.stepId)
    const selected = targets.map(target => {
      const step = plan.steps.find(s => s.id === target.step_id)
      const ticket = tickets.find(t => t.cluster?.stepId === target.step_id)
      if (!step || !allowed.has(step.id) || independentVerification(step) || !ticket?.assignments.length || ticket.cluster?.supplement
        || !(ticket.ended?.outcome === 'completed' || blocked.includes(ticket))
        || ticket.cluster?.planHash !== plan.hash || ticket.assignments.at(-1)?.deferred
        || typeof target.instruction !== 'string' || !target.instruction.trim()
        || Object.keys(target).some(key => !['step_id', 'instruction'].includes(key)))
        throw new ClusterError(409, 'invalid_rework_target', '仅能指挥当前计划内已执行的制作步骤。')
      return ticket
    })
    const reopening = new Set([...selected, ...blocked])
    const active = rounds(group)
    const prior = active.find(r => [...reopening].some(t => r.processed.includes(t.id)))
    const feedback = [prior?.feedback ?? '修复及复测均须覆盖以下缺陷，记录关键输入、预期结果、实际结果与复现方法。',
      ...blocked.map(t => t.assignments.at(-1)?.report?.summary ?? ''),
      ...failures.map(({ file, check }) => JSON.stringify({ file: file.path ?? file.name, method: check.method, evidence: check.evidence,
        summary: this.repo.tickets.get(check.ticket_id)?.assignments.at(-1)?.report?.summary })),
      ...targets.map(t => t.step_id + '：' + t.instruction)].join('\n')
    group.stage = 'running'
    delete group.blocker
    const candidates = this.delivery.candidates(group.id)
    const round = { plan_hash: plan.hash, feedback, before: prior?.before ?? candidates.map(f => f.id),
      invalidated: prior?.invalidated ?? candidates.filter(f => f.file?.invalidated_at).map(f => f.id),
      processed: [...reopening].map(t => t.id),
      reviewers: [...new Set([...(prior?.reviewers ?? []), ...failures.map(f => f.check.ticket_id)])] }
    group.rework = round
    group.parallel_reworks = active.filter(r => r !== prior)
    if (!group.parallel_reworks.length) delete group.parallel_reworks
    budget.reworks++
    group.version++
    this.event(group, 'execution.rework', { automatic, round: budget.reworks, steps: targets.map(t => t.step_id),
      source_ticket_id: sourceTicketId, reviewers: round.reviewers, artifact_ids: failures.map(f => f.file.id) })
    this.delivery.invalidate(group.id)
    for (const ticket of reopening) {
      if (!ticket.assignments.at(-1)?.deferred) this.queue(ticket, feedback)
    }
    this.dispatch(group.id)
  }

  // Compare each completed frontier with its pre-repair versions before invalidating descendants.
  private advanceRework(group: TaskGroup, tickets: Ticket[]): boolean {
    const active = rounds(group)
    const round = active.find(r => !tickets.some(t => r.processed.includes(t.id) && !t.ended))
    if (!round) return false
    const plan = this.records.plans.get(group.plan_id!)!
    const state = this.delivery.state(group.id)
    const before = state.artifacts.filter(f => round.before.includes(f.id))
    const current = this.delivery.candidates(group.id)
    const changed = current.filter(f => round.processed.includes(f.ticket_id) && !before.some(b => b.source_key === f.source_key && b.sha256 === f.sha256))
    const affected = tickets.filter(t => {
      if (!t.ended || active.some(r => r.processed.includes(t.id))) return false
      const step = t.cluster!.supplement?.step ?? plan.steps.find(s => s.id === t.cluster!.stepId)!
      if (independentVerification(step) && (round.reviewers.includes(t.id) || state.checks.some(c =>
        c.assignment_id === t.assignments.at(-1)?.id && before.some(b => round.processed.includes(b.ticket_id) && b.id === c.artifact_id && !current.some(f => f.id === b.id))))) return true
      return changed.some(file => {
        const source = tickets.find(other => other.id === file.ticket_id)?.cluster?.stepId
        if (!source) return false
        const inputs = step.input_files?.filter(i => i.from_step === source)
        return inputs?.length ? inputs.some(i => win32.normalize(i.path).toLowerCase() === win32.normalize(file.path ?? '').toLowerCase())
          : step.depends_on.includes(source)
      })
    })
    if (!affected.length) {
      const remaining = active.filter(r => r !== round)
      group.rework = remaining.shift()
      if (!group.rework) delete group.rework
      if (remaining.length) group.parallel_reworks = remaining
      else delete group.parallel_reworks
      return !!group.rework && this.advanceRework(group, tickets)
    }
    // Re-verify an upstream stage before a downstream producer that requires
    // both that stage and the changed file. Otherwise it would wait on itself.
    const pending = new Set(affected.map(t => t.cluster!.stepId))
    const frontier = affected.filter(ticket => {
      const step = ticket.cluster!.supplement?.step ?? plan.steps.find(s => s.id === ticket.cluster!.stepId)!
      return ![...upstream(plan, step)].some(id => pending.has(id))
    })
    const producers = frontier.filter(t => !t.cluster?.supplement && !independentVerification(plan.steps.find(s => s.id === t.cluster?.stepId)))
    for (const ticket of producers.length ? producers : frontier) {
      this.queue(ticket, round.feedback)
      round.processed.push(ticket.id)
    }
    this.records.groups.save(group)
    this.dispatch(group.id)
    return true
  }

  async autoResumeStalled(id: string, ticketIds: string[], reason: string, identity: CommandIdentity, checkLive?: () => void) {
    const inspect = () => {
      const group = this.require(id, identity.actor)
      this.check(group, group.version, ['waiting_input', 'verifying'])
      if (group.paused || !ticketIds.length || new Set(ticketIds).size !== ticketIds.length || !this.reopen)
        throw new ClusterError(409, 'resume_unavailable', '任务已暂停或恢复目标无效。')
      const grant = group.grant_id && this.records.grants.get(group.grant_id)
      if (!grant || grant.revoked_at || grant.task_group_id !== group.id ||
        this.records.plans.get(group.plan_id!)?.hash !== grant.plan_hash ||
        this.records.envelopes.get(group.envelope_id!)?.hash !== grant.envelope_hash)
        throw new ClusterError(409, 'execution_not_authorized', '当前执行授权已失效，不能恢复。')
      const counts = this.budget(group).recoveries
      const tickets = ticketIds.map(key => {
        const ticket = group.ticket_ids.includes(key) && this.repo.tickets.get(key)
        if (!ticket || ticket.cluster?.planHash !== grant.plan_hash || !stalled(ticket))
          throw new ClusterError(409, 'not_stalled', '目标工作项未受阻。')
        const gate = readiness(group, this.records.plans.get(group.plan_id!)!,
          group.ticket_ids.map(id => this.repo.tickets.get(id)!), this.delivery, ticket)
        if (!gate.ready) throw new ClusterError(409, 'dependency_pending', '依赖未恢复，暂不能恢复此工作项。')
        const audit = this.recovery(ticket)
        if (audit.error_class !== 'transient') throw new ClusterError(409, 'not_transient', '非瞬时故障，请用户核查。')
        if (audit.startup_retry_handled) throw new ClusterError(409, 'recovery_limit', '启动阶段已处理自动重试，请用户核查后手动恢复。')
        const count = counts[key] ?? 0
        if (count >= 2 || Object.values(counts).reduce((a, b) => a + b, 0) + ticketIds.length > 3)
          throw new ClusterError(409, 'recovery_limit', '自主恢复已达上限，请用户核查。')
        return { ticket, delay: audit.retry_after_ms ?? (count ? 15000 : 5000) }
      })
      return { group, counts, tickets }
    }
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
      const { group, counts, tickets } = inspect()
      group.stage = 'running'; delete group.blocker; group.version++
      for (const { ticket } of tickets) counts[ticket.id] = (counts[ticket.id] ?? 0) + 1
      this.event(group, 'execution.auto_resumed', { ticketIds, reason, delay })
      for (const { ticket } of tickets) this.queue(ticket, [rounds(group).find(r => r.processed.includes(ticket.id))?.feedback,
        '瞬时故障恢复：' + reason].filter(Boolean).join('\n'), false)
      this.dispatch(id)
      return id
    }))
  }

  private blockPreflight(group: TaskGroup, error: unknown, ticket: Ticket) {
    group.stage = 'waiting_input'; group.blocker = error instanceof ClusterError ? error.message : '原生运行时预检失败，请检查已确认配置。'
    const plan = this.records.plans.get(group.plan_id!)!
    group.blocked_items = mergeHolds([...(group.blocked_items ?? []), hold(plan, ticket, 'preflight', group.blocker)])
    group.version++; this.event(group, 'execution.blocked', { reason: group.blocker, code: error instanceof ClusterError ? error.code : 'preflight_failed',
      plan_id: group.plan_id, grant_id: group.grant_id, ticket_id: ticket.id, phase: 'preflight' })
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

  /** Dispatch dependencies only after their native work items have ended successfully. */
  dispatch(id: string): void {
    const group = this.records.groups.get(id)
    if (!group || group.paused || !this.execution || !['running', 'waiting_input', 'awaiting_delivery_approval'].includes(group.stage)) return
    if (group.draining_assignments?.length) return
    delete group.dispatch_pending
    const tickets = group.ticket_ids.map(ticketId => this.repo.tickets.get(ticketId)!)
    const plan = this.records.plans.get(group.plan_id!)!
    const done = tickets.every(ticket => ticket.ended?.outcome === 'completed')
    const grant = group.grant_id && this.records.grants.get(group.grant_id)
    const legacyDelivery = done && group.stage === 'awaiting_delivery_approval'
    if (!legacyDelivery && (!grant || grant.revoked_at || grant.task_group_id !== group.id ||
      plan.hash !== grant.plan_hash || this.records.envelopes.get(group.envelope_id!)?.hash !== grant.envelope_hash)) {
      if (tickets.length) this.blockPreflight(group, new ClusterError(409, 'execution_not_authorized',
        '执行授权失效，不能派工、返工或自动交付。'), tickets.find(t => !t.ended) ?? tickets[0]!)
      return
    }
    const failures = this.failures(group)
    if (!legacyDelivery && group.rework && this.advanceRework(group, tickets)) return
    // A failed verifier may itself gate a downstream ticket. Waiting for every ticket
    // before repairing that verifier's input would deadlock the plan.
    if (!legacyDelivery && failures.length && this.budget(group).reworks < MAX_AUTO_REWORK) {
      const active = rounds(group)
      const safe = failures.filter(({ file, check }) => {
        const source = tickets.find(t => t.id === file.ticket_id)
        if (!source?.cluster || source.cluster.supplement || source.cluster.planHash !== file.plan_hash
          || !this.delivery.completedSource(source, file)) return false
        if (active.some(r => r.processed.includes(source.id) || r.reviewers.includes(check.ticket_id))) return false
        if (tickets.some(t => !t.ended && !stalled(t) && t.assignments.length && !t.assignments.at(-1)?.deferred &&
          upstream(plan, t.cluster!.supplement?.step ?? plan.steps.find(s => s.id === t.cluster!.stepId)!).has(source.cluster!.stepId))) return false
        const owners = plan.steps.filter(s => file.path && s.output_files?.some(p => win32.normalize(p).toLowerCase() === win32.normalize(file.path!).toLowerCase()))
        return !owners.length || owners.length === 1 && owners[0]!.id === source.cluster.stepId
      })
      if (safe.length) {
        const steps = new Set(safe.map(f => this.repo.tickets.get(f.file.ticket_id)!.cluster!.stepId))
        this.startRework(group, [...steps].map(step_id => ({ step_id, instruction: '修复本步骤的验收缺陷。' })), true)
        return
      }
    }
    if (done) {
      delete group.blocked_items
      group.stage = 'verifying'; group.version++
      try {
        group.blocker = failures.length && this.budget(group).reworks >= MAX_AUTO_REWORK
          ? '已返工 3 轮，独立验收仍未通过，请用户决定后续处理。' : this.delivery.prepare(group)
        if (!group.blocker) this.delivery.complete(group)
      }
      catch (error) { group.blocker = error instanceof Error ? error.message : '成果登记或验收未完成。' }
      if (!group.blocker) {
        group.stage = 'completed'; delete group.blocker
        if (group.grant_id) this.records.grants.revoke(group.grant_id, this.now())
        const manifest = this.delivery.state(id).manifest!
        appendMemory(this.repo.memory, { task_group_id: id, scope: '', key: 'delivery-status:' + manifest.hash,
          kind: 'delivery.status', actor: 'host', trust: 'context', at: this.now(), source_ids: [],
          content: JSON.stringify({ stage: 'completed', verification: manifest.verification ?? 'passed', manifest }) })
        this.event(group, 'delivery.completed', { hash: manifest.hash, verification: manifest.verification ?? 'passed', scope: manifest.scope, automatic: true })
      }
      this.event(group, 'execution.finished'); return
    }
    const holds: BlockedWorkItem[] = (group.blocked_items ?? []).filter(b => b.kind === 'preflight')
    const ready: Ticket[] = []
    const refusals: { ticket: Ticket; error: unknown }[] = []
    for (const ticket of tickets) {
      if (ticket.ended || holds.some(b => b.kind === 'preflight' && b.ticket_id === ticket.id)) continue
      if (stalled(ticket)) {
        holds.push(hold(plan, ticket, 'worker', ticket.assignments.at(-1)!.report!.summary))
        continue
      }
      if (ticket.assignments.length && !ticket.assignments.at(-1)?.deferred) continue
      const gate = readiness(group, plan, tickets, this.delivery, ticket)
      holds.push(...gate.holds)
      if (!gate.ready) continue
      try { this.authorizeAssignment(ticket); ready.push(ticket) }
      catch (error) { refusals.push({ ticket, error }) }
    }
    const blockers = mergeHolds(holds)
    if (blockers.length) {
      group.blocked_items = blockers
      group.stage = tickets.every(t => t.ended || t.cluster?.supplement && stalled(t)) ? 'verifying' : 'waiting_input'
      group.blocker = failures.length && this.budget(group).reworks >= MAX_AUTO_REWORK
        ? '已返工 3 轮，独立验收仍未通过，请用户决定后续处理。' : blockers[0]!.reason
    } else {
      group.stage = 'running'; delete group.blocker; delete group.blocked_items
    }
    group.version++
    this.event(group, 'execution.scheduled', { ready: ready.map(t => t.cluster!.stepId), blocked_items: blockers })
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
  resume(id: string, input: Versioned, identity: CommandIdentity): TaskGroupDetail {
    const request = VersionSchema.parse(input)
    return this.command(identity, `resume:${id}`, request, () => {
      const group = this.require(id, identity.actor)
      this.check(group, request.expected_version, ['waiting_input'])
      if (!this.execution) throw new ClusterError(409, 'runtime_unverified', DISPATCH_PENDING)
      const tickets = group.ticket_ids.map(ticketId => this.repo.tickets.get(ticketId)!)
      for (const ticket of tickets.filter(ticket => !ticket.ended)) this.authorizeAssignment(ticket)
      const blocked = tickets.filter(stalled)
      for (const ticket of blocked) if (!ticket.assignments.at(-1)?.native?.thread_id && !(group.paused && !ticket.assignments.at(-1)?.native))
        throw new ClusterError(409, 'native_reference_missing', '缺少可核对的原生会话编号；请检查已有操作后交给总控重新规划。')
      delete group.paused
      delete group.blocked_items
      group.stage = 'running'; group.version++; delete group.blocker; this.event(group, 'execution.resuming')
      for (const ticket of blocked) {
        const thread = ticket.assignments.at(-1)!.native?.thread_id
        const retried = this.retryTicket!(ticket.id)
        const repair = rounds(group).find(r => r.processed.includes(ticket.id))
        if (repair) retried.assignments.at(-1)!.reworkFeedback = repair.feedback
        if (thread && !isApiRuntime(ticket.assignments.at(-1)!.native!.runtime)) retried.assignments.at(-1)!.resumeThreadId = thread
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
