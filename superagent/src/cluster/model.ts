/** Cluster contracts shared by the Engine, SQLite repository, HTTP API and panel. */
export const ROLES = ['orchestrator', 'researcher', 'analyst', 'executor', 'document_builder', 'verifier'] as const
/** Formal task groups use their approved cap within this shared native launch capacity. */
export const MAX_PLAN_WORKERS = 8
export type BuiltinAgentRole = typeof ROLES[number]
export type AgentRole = string
export const RUNTIME_IDS = ['dsh', 'codex_app_server', 'antigravity_cli', 'claude_cli', 'provider_api', 'local_api'] as const
export type RuntimeId = typeof RUNTIME_IDS[number] | `local_api_${string}`
export const isLocalRuntime = (id: string): id is 'local_api' | `local_api_${string}` => id === 'local_api' || id.startsWith('local_api_')
export const isApiRuntime = (id: string): id is 'provider_api' | 'local_api' | `local_api_${string}` => id === 'provider_api' || isLocalRuntime(id)
export type ApprovalStage = 'plan' | 'execution' | 'delivery'
export type GroupStage = 'planning' | 'awaiting_plan_approval' | 'preparing_execution' | 'awaiting_execution_approval'
  | 'waiting_input' | 'running' | 'verifying' | 'awaiting_delivery_approval' | 'delivering' | 'completed' | 'cancelling' | 'cancelled' | 'self_checked' | 'replied'

export type ProjectEnvironment = { kind: 'local' } | { kind: 'conda'; executable: string; prefix: string }
  | { kind: 'docker'; executable: string; container_id: string; directory: string }
export interface EnvironmentCatalog {
  conda: { available: boolean; detail: string; environments: { label: string; value: ProjectEnvironment }[] }
  docker: { available: boolean; detail: string; containers: { label: string; value: ProjectEnvironment }[] }
}
export interface TaskProject {
  id: string; name: string; owner: string; created_at: string; version?: number; deleted_at?: string; working_directory?: string; environment?: ProjectEnvironment
  permission_mode?: import('./workflow-permissions.ts').PermissionMode
  permission_version?: number
}
export interface ProjectFolders { path: string; parent?: string; selectable: boolean; creatable: boolean; directories: { name: string; path: string }[] }
export interface HistoryReference { text: string; source_task_id: string; source_ids: number[] }

export function independentVerification(step?: PlanStep): boolean {
  return step?.role === 'verifier' && ((step.depends_on?.length ?? 0) > 0 || (step.reuse_artifact_ids?.length ?? 0) > 0)
}

export interface AcceptanceItem {
  id: string
  outcome: string
  required_environment?: 'real' | 'device'
  /** No deferral without explicitly reviewed conditions, owner and milestone. */
  defer?: { condition: string; owner: string; due_step: string }
}
export interface PlanStep {
  phase?: string
  id: string
  role: AgentRole
  /** Host-local shared database, port or device aliases, never connection strings. */
  exclusive_resources?: string[]
  agent_id?: string
  title: string
  acceptance: string
  acceptance_items?: AcceptanceItem[]
  /** Additional gates for capabilities needed by this particular dependent step. */
  requires_acceptance?: string[]
  /** One approved verification round only. IDs name direct dependencies, never processes. */
  release_after_verification?: string[]
  depends_on: string[]
  references?: HistoryReference[]
  /** Exact historical versions explicitly included in this plan; acceptance must be repeated. */
  reuse_artifact_ids?: string[]
  /** Frozen background material. Does not enroll a version for acceptance or delivery. */
  reference_artifact_ids?: string[]
  input_files?: { path: string; from_step: string }[]
  output_files?: string[]
  /** Project-relative files or directory prefixes; absent means unknown/exclusive. */
  write_paths?: string[]
}
/** Use the same approved terms in previews, revision comparisons and work item summaries. */
export function acceptanceText(step: Pick<PlanStep, 'acceptance' | 'acceptance_items' | 'requires_acceptance' | 'release_after_verification'>): string {
  const lines = [step.acceptance]
  for (const item of step.acceptance_items ?? []) {
    const environment = item.required_environment === 'device' ? ' · 真机' : item.required_environment === 'real' ? ' · 真实环境' : ''
    const defer = item.defer
    const timing = defer ? `可后补 · ${defer.condition} · 负责人 ${defer.owner} · 截至 ${defer.due_step}` : '必要'
    lines.push(`${item.id} · ${item.outcome}${environment}（${timing}）`)
  }
  if (step.requires_acceptance?.length) lines.push('启动前须实测通过 ' + step.requires_acceptance.join('、'))
  if (step.release_after_verification?.length)
    lines.push('宿主将在验收结束后释放空闲进程 · ' + step.release_after_verification.join('、') + '（仅本轮，保留会话历史）')
  return lines.join('\n')
}
export function writePaths(step: PlanStep, readOnly = false): string[] {
  return readOnly ? [] : step.write_paths ?? (independentVerification(step) ? [] : step.output_files ?? ['.'])
}
export interface PlanBusiness {
  goal?: string
  constraints?: string[]
  deliverables?: string[]
  approach?: string
}
export interface RevisionRequest {
  base_hash: string
  reason: string
  /** The controller selects logical steps, never internal execution identifiers. */
  actions?: {
    step_id: string
    action: 'keep' | 'modify' | 'reverify'
    session?: 'new' | 'resume' | 'prefer_resume'
    /** Legacy plan data only. New model requests identify a step solely by step_id. */
    source_step_id?: string
    reason?: string
  }[]
  /** Empty to cancels, multiple sources merge, multiple destinations split. */
  links: { from: string[]; to: string[] }[]
  remove_acceptance_ids?: string[]
}
export interface PlanRevision extends PlanBusiness {
  /** Owner feedback is valid only for this version of the integration conflict. */
  workspace_choice?: string
  workspace_feedback?: string
  workspace_paths?: string[]
  /** Unstarted at preview. Never supersede an operation that started while approval was pending. */
  rebound_steps?: string[]
  /** Host evidence for a separately authorized fresh operation, never a retry or a file receipt. */
  restart_review?: { step_id: string; pending: number; unknown: number; evidence: string
    exit_hold?: { ticket_id: string; assignment_id: string } }[]
  changes?: RevisionRequest & { changed: string[]; removed: string[]; downstream: string[]; preserved: string[] }
  inherited_tickets?: Record<string, string>
  /** Exact publication and retained versions approved for a fresh isolated review. */
  inherited_publication?: { id: string; basis: string }
  prior_tickets?: Record<string, string>
  baseline?: { ticket_id: string; step_id: string; attempts: number; outcome?: string }[]
  review_hash?: string
  id: string; task_group_id: string; revision: number; hash: string; created_at: string; steps: PlanStep[]
  generated_by?: { role: 'orchestrator' | 'planner'; runtime: RuntimeId; thread_id: string; turn_id: string; native_output?: false; meeting_id?: string; draft_version?: number }
  previous_plan_id?: string
  previous_envelope_id?: string
  execution?: ExecutionScope
}
export interface Reachability {
  role: Exclude<AgentRole, 'orchestrator'>; runtime: RuntimeId; status: 'reachable' | 'unreachable' | 'unchecked'
  agent_id?: string; agent_name?: string
  checked_at?: string; duration_ms?: number; detail: string; thread_id?: string; turn_id?: string
}
export interface PlanningJob {
  workspace_choice?: string
  workspace_paths?: string[]
  base_hash?: string
  /** Timestamp of the host's claim, independent of progress on the active plan. */
  started_at?: string
  id: string; kind: 'plan' | 'self_check' | 'chat' | 'diagnostic'; state: 'queued' | 'running' | 'failed' | 'completed' | 'cancelled'; feedback: string
  retry_kind?: 'plan' | 'self_check' | 'chat'
  attachment_ids?: string[]
  error?: string; diagnostic?: import('./planning-error.ts').PlanningDiagnostic; checks?: Reachability[]
}
export interface ExecutionScope {
  /** Isolation requires a native Git Worktree and a current project policy. */
  workspace_mode?: 'isolated'
  /** Additional Git inputs, including handoffs and write targets. A dot never requests a full project scan. */
  workspace_inputs?: string[]
  /** Host-issued. 'copy' is retained solely for displaying old approvals. */
  workspace_access?: 'direct' | 'copy' | 'worktree'
  /** Distinguishes Git-native checkout from a historical file-populated worktree. */
  workspace_git_native?: true
  workspace_policy?: string
  /** Host-only archival of independent verification replies. Never inferred for historical grants. */
  verification_reports?: true
  permission_mode?: import('./workflow-permissions.ts').PermissionMode
  runtime: RuntimeId | 'agent_profiles'
  working_directory: string
  tools: string[]
  external_data: string
  max_workers: number
  network_access?: boolean
  environment?: ProjectEnvironment
}
type WorkspaceAccess = Pick<ExecutionScope, 'workspace_access' | 'workspace_mode' | 'workspace_policy' | 'workspace_git_native'>
export function privateWorkspaceAccess(scope: WorkspaceAccess) {
  return scope.workspace_mode === 'isolated' && scope.workspace_access === 'worktree' &&
    scope.workspace_git_native === true && typeof scope.workspace_policy === 'string' && !!scope.workspace_policy.trim()
}
export function retiredWorkspaceAccess(scope: WorkspaceAccess) {
  return (scope.workspace_mode !== undefined || scope.workspace_access !== undefined && scope.workspace_access !== 'direct' ||
    scope.workspace_policy !== undefined || scope.workspace_git_native !== undefined) && !privateWorkspaceAccess(scope)
}
export function assertWorkspaceAccess(scope: WorkspaceAccess) {
  if (retiredWorkspaceAccess(scope))
    throw new ClusterError(409, 'workspace_git_scope', '旧版或不完整的隔离授权已失效，未派发。请重新审阅计划和执行范围。')
}
export function workspaceInputLabel(inputs?: string[]) {
  return !inputs ? '未限定，纳入整个项目的合规文件' : inputs.includes('.') ? '整个项目的合规文件（.）' : inputs.join('\n')
}
export interface ExecutionBinding {
  step_id: string; configuration: import('./configuration-model.ts').ReasoningConfiguration
  /** Absent in historical approvals. Never infer permission from the current runtime or role. */
  native_delegation?: import('./native-delegation.ts').DelegationPolicy
}
export interface ExecutionEnvelope extends ExecutionScope {
  id: string; task_group_id: string; plan_hash: string; hash: string; created_at: string
  bindings?: ExecutionBinding[]
}
export interface StageApproval {
  acknowledged_restart?: true
  id: string; task_group_id: string; stage: ApprovalStage; target_hash: string; decision: 'approve' | 'reject'
  actor: string; at: string; expected_version: number
}
export interface ExecutionGrant {
  id: string; task_group_id: string; approval_id: string; plan_hash: string; envelope_hash: string; scope: ExecutionScope
  native_delegation?: { step_id: string; policy: import('./native-delegation.ts').DelegationPolicy }[]
  created_at: string; revoked_at?: string
}
export interface ExecutionDiagnostic {
  phase: 'handoff' | 'runtime' | 'report' | 'registration' | 'scheduling'
  code: string
  message: string
  changed_paths: string[]
  observation_error?: string
  /** Uncommitted worker claims for diagnosis only. Never used by acceptance. */
  rejected_submission?: { artifact_ids: string[]; item_ids: string[]; summary: string }
  review: { artifact_id: string; reason: string }[]
  affected_ids: string[]
  partial: boolean
  resume_when: string
}
/** Latest local holds. Historical reasons stay in execution events after a branch resumes. */
export interface BlockedWorkItem {
  diagnostic?: ExecutionDiagnostic
  preflight_version?: number
  kind: 'worker' | 'acceptance' | 'preflight'
  ticket_id: string
  step_id: string
  assignment_id?: string
  reason: string
  affected_steps: string[]
  paths: string[]
  resume_when: string
}
export interface ReworkRound {
  plan_hash: string; feedback: string; processed: string[]; before: string[]; reviewers: string[]; invalidated: string[]
}
export interface TaskGroup {
  /** Completed or in-flight consumers awaiting comparison with the next actual handoff. */
  pending_inputs?: string[]
  pending_revision?: { plan_id: string; envelope_id?: string; stage: 'plan' | 'execution'; version: number }
  continuity?: Record<string, { step_id: string; plan_hash: string; grant_id: string; envelope_id: string }>
  recovery_sources?: Record<string, string[]>
  /** Explicit authorizations to replace interrupted work. Resource release writes nothing here. */
  reconciled_exits?: Record<string, { plan_id: string; grant_id: string }>
  /** Host-dispatched independent retests only. A retry or revision never advances this counter. */
  verification_retests?: Record<string, number>
  /** Signature of each approved verifier definition produced by an explicit split or merge. */
  regrouped_verification?: Record<string, string>
  blocked_items?: BlockedWorkItem[]
  network_access?: boolean
  draining_assignments?: string[]
  /** Absent on old global drains. A missing exit receipt survives restart. */
  draining_steps?: Record<string, string[]>
  dispatch_pending?: boolean
  memory_boundary?: number
  previous_envelope_id?: string
  automation?: Record<string, { reworks: number; recoveries: Record<string, number> }>
  /** One reservation per controller request. Before dispatch it holds a slot.
   * An empty loading list records a proven refusal and holds no budget. */
  pending_reworks?: { ticket_ids: string[]; reviewers: string[]; source_ticket_id?: string
    loading?: string[]
    sessions: { step_id: string; session?: 'new' | 'resume' | 'prefer_resume'; requested?: 'new' | 'resume' | 'prefer_resume' }[] }[]
  rework?: ReworkRound
  parallel_reworks?: ReworkRound[]
  permission_mode?: import('./workflow-permissions.ts').PermissionMode
  id: string; title: string; goal: string; owner: string; version: number; stage: GroupStage
  created_at: string; updated_at: string; trigger_id: string; plan_id?: string; envelope_id?: string; grant_id?: string
  ticket_ids: string[]; blocker?: string
  planning?: PlanningJob
  mode?: 'agent' | 'plan'
  paused?: boolean
  /** Absent on legacy tasks until their owner explicitly assigns a project. */
  project_id?: string
  reply?: string
  /** Removed from task and conversation lists; historical sources remain available. */
  deleted_at?: string
}
export interface ClusterEvent {
  seq: number; task_group_id: string; type: string; at: string; version: number; data: Record<string, unknown>
  /** Only the host operation that advanced the task version supplies this marker. */
  version_impact?: 'display' | 'schedule' | 'work_item' | 'execution'
}
export interface WorkerParticipation {
  agent_id: string; agent_name: string; role: AgentRole; ticket_id: string; index: number; title: string
  runtime?: RuntimeId; state: 'checking' | 'reachable' | 'unreachable' | 'starting' | 'running' | 'approval' | 'input' | 'blocked' | 'failed' | 'stopped' | 'completed' | 'paused' | 'queued' | 'unknown'
}
export type NativeResumption = 'requested' | 'confirmed' | 'unconfirmed' | 'fresh'
export function resumptionLabel(state: unknown): string {
  switch (state) {
    case 'requested': return '已请求续接原会话，等待回执'
    case 'confirmed': return '已确认续接原会话'
    case 'unconfirmed': return '未确认续接原会话'
    case 'fresh': return '新建会话'
    default: return ''
  }
}
/** A current observation. Historical process, operation and delivery receipts remain independent. */
export interface ExitStatus {
  assignment_id?: string
  code: 'native_exit_unknown' | 'exit_released' | 'exit_review_required'
  protected: boolean
  can_resume: false
  revision: boolean
  reason: string
  pending?: number
  unknown?: number
}
export interface IntegrationStatus {
  stale?: boolean
  state: 'building' | 'conflict' | 'frozen' | 'failed' | 'verified' | 'publishing' | 'review' | 'published'
  digest?: string
  basis: string
  conflicts: { path: string; reason: string; basis?: string }[]
  count: number
  can_decide: boolean
}
/** A whole-set instruction is valid only while every member is current.
 * An individual choice stays bound to its own compared objects. */
export function conflictPaths(status: IntegrationStatus | undefined, basis: string) {
  if (status?.state !== 'conflict') return
  if (status.basis === basis && !status.stale) return status.conflicts.map(c => c.path)
  const matches = status.conflicts.filter(c => c.basis === basis)
  if (matches.length) return matches.map(c => c.path)
}
export interface TaskGroupDetail {
  integration?: IntegrationStatus
  workspace_retention?: { id: string; reason: string; paths: string[]; count: number }[]
  resume_check?: { ok: true; fresh_ticket_ids?: string[]; review_ticket_ids?: string[] } | { ok: false; code: string; reason: string }
  concurrency?: import('./collaboration-limits.ts').ConcurrencySnapshot
  /** Union of Agent work intervals in this conversation, including any currently running interval. */
  work_time?: { elapsed_ms: number; active: boolean; partial?: true }
  worker_sessions?: import('./worker-session-status.ts').WorkerSessionStatus[]
  progress?: import('./plan-history.ts').PlanProgress
  pending_plan?: PlanRevision
  pending_envelope?: ExecutionEnvelope
  previous_plan?: PlanRevision
  previous_envelope?: ExecutionEnvelope
  participants?: WorkerParticipation[]
  delivery?: import('./delivery-model.ts').TaskDeliveryState
  attachments?: import('./attachment-model.ts').AttachmentRef[]
  task: TaskGroup; plan?: PlanRevision; envelope?: ExecutionEnvelope; grant?: ExecutionGrant; approvals: StageApproval[]
  events: ClusterEvent[]; last_seq: number
  work_items: { id: string; step_id?: string; supplement?: boolean; reworking?: boolean; title: string; role: AgentRole; agent_id?: string; agent_name?: string; attempts: number; execution_state?: WorkerParticipation['state']; outcome?: string; report?: string; file_wait?: string; blocks?: import('./visual-model.ts').VisualBlock[]; runtime?: RuntimeId; resumption?: NativeResumption; fresh_requested?: true; exit_status?: ExitStatus }[]
  native_requests?: NativeRequest[]
}
export interface NativeRecovery {
  /** Structured worker response with no runtime refusal. Text quoted in its summary is not a provider error. */
  worker_report?: true
  /** Correlated native load refusal before submitting the work, never inferred from worker output. */
  session_unavailable?: true
  /** Host binding refusal without a runtime invocation. No authority to downgrade a strict request. */
  binding_refusal?: 'missing' | 'incomplete' | 'authorization' | 'conflict' | 'mismatch'
  audit?: { readonly: number; local: number; unknown: number; pending: number; verified_files: number }
  submission?: 'starting' | 'sending' | 'accepted' | 'not_sent'
  tool_records_complete: boolean
  side_effects: 'none' | 'local_verifiable' | 'external_or_unknown'
  error_class: 'transient' | 'authentication' | 'quota' | 'permission' | 'missing' | 'unknown'
  /** The adapter already applied its bounded startup retry policy to this failure. */
  startup_retry_handled?: boolean
  retry_after_ms?: number
}
export interface NativeRequest {
  source?: 'orchestrator'
  answered_by?: 'user' | 'orchestrator'
  id: string; ticket_id: string; assignment_id: string; method: string; params: Record<string, unknown>;
  state: 'pending' | 'answered' | 'expired'; created_at: string
  response_key?: string; response_hash?: string
  communication?: { state: 'pending' | 'ready' | 'failed'; reply?: string; questions?: { id: string; question: string }[] }
  /** A failed relay may expose only its verified, unchanged worker form. */
  relay_original_hash?: string
  relay_retry_key?: string
}
export interface RuntimeProfile {
  id: RuntimeId; label: string; status: 'integrated' | 'unverified' | 'not_installed'; detail: string
  configuration?: import('./configuration-model.ts').RuntimeConfiguration
  entry?: { path: string; source: 'configuration' | 'environment' | 'installation' | 'path' | 'missing'; available: boolean }
}
/** Adapter integration is independent of installation and saved connection-check receipts. */
export const RUNTIME_PROFILES: RuntimeProfile[] = [
  { id: 'dsh', label: 'DeepSeek Harness', status: 'integrated', detail: '工作台接入项目内官方 DSH 宿主与原生工具循环；模型需明确配置，执行按批准快照派发。' },
  { id: 'codex_app_server', label: 'Codex App Server', status: 'integrated', detail: '已接入原生工具执行、权限回应、取消与显式会话恢复；完整运行时合同与文件交付仍待验收。' },
  { id: 'antigravity_cli', label: 'Google Antigravity · agy', status: 'integrated', detail: '文本检查与原生工具执行适配已实现；沿用 CLI 权限策略，真实安装、账号及业务能力待验收。' },
  { id: 'claude_cli', label: 'Claude Code CLI', status: 'integrated', detail: '已实现原生工具执行适配；沿用 CLI 权限策略，权限拒绝不计为成功，真实账号调用待验收。' },
  { id: 'provider_api', label: '模型 API', status: 'integrated', detail: '使用用户配置的兼容 API 和模型；支持文本流程与批准范围内的本地工具循环，不切换到 DSH 模型路径。' },
  { id: 'local_api', label: '本地模型', status: 'integrated', detail: '连接 Ollama、LM Studio 等 OpenAI 兼容服务；与模型 API 使用相同的工具调度和权限流程，可添加多个独立接口。' },
]

export interface CommandIdentity { actor: string; idempotency_key: string }
export interface Versioned { expected_version: number }
export interface CreateTask { title: string; goal: string; project_id?: string; permission_mode?: import('./workflow-permissions.ts').PermissionMode }
export interface SubmitGoal { goal: string; mode?: 'agent' | 'plan'; project_id?: string; attachment_ids?: string[]; permission_mode?: import('./workflow-permissions.ts').PermissionMode; network_access?: boolean }
export interface RequestPlan extends Versioned { feedback: string; attachment_ids?: string[]; intent?: 'diagnose' | 'retry'; workspace_choice?: string }
export interface TaskMessageInput { text: string; attachment_ids?: string[]; reference_attachment_ids?: string[] }
export interface TaskMessage {
  submission?: { runtime: RuntimeId; stage: 'startup_timeout' | 'other'; state: 'not_sent' | 'submitted' | 'unknown' }
  qq?: import('./qq-model.ts').QQSource
  id: string; task_id: string; actor: string; key: string; hash: string; text: string; created_at: string
  state: 'queued' | 'running' | 'replied' | 'failed' | 'unknown' | 'cancelled' | 'steering' | 'steered' | 'withdrawn'
  attachment_ids?: string[]; reply?: string; error?: string; blocks?: import('./visual-model.ts').VisualBlock[]
  reference_attachment_ids?: string[]
  forwarded?: import('./steering.ts').SteeringReceipt
  steering?: import('./steering.ts').SteeringReceipt
  steering_key?: string; steering_target_id?: string
  invited_meeting_id?: string
  invited_meeting_topic?: string
  /** A denied request is separate from a committed control, even if the chat reply succeeded. */
  control_rejection?: { action: 'resume' | 'deliver' | 'deliver_with_issues'; code: string; reason: string; version: number; host_receipt?: boolean }
  control?: { action: 'review_evidence' | 'deliver' | 'deliver_with_issues' | 'rework_steps' | 'dispatch_verification' | 'replan' | 'resume' | 'pause' | 'stop' | 'approve_plan' | 'approve_plan_and_execution' | 'approve_execution' | 'reject_plan' | 'reject_execution' | 'approve_delivery' | 'reject_delivery'; version: number; planning_id?: string; fresh_ticket_ids?: string[]; review_ticket_ids?: string[] }
}
/** New receipts take precedence. Only exact historical host notices have no structured status. */
export function canResendTaskMessage(message: Pick<TaskMessage, 'state' | 'submission' | 'error' | 'qq'>) {
  if (message.state !== 'failed' || message.qq) return false
  const receipt = message.submission
  if (receipt) return receipt.runtime === 'antigravity_cli' && receipt.stage === 'startup_timeout' && receipt.state === 'not_sent'
  return /^(?:总控模型调用失败。)?原生 AGY 启动超时，未发送(?:工作项目标|本轮内容)。(?:第 [12] 次，等待 [^。\r\n]+，共 \d+ms（[^。\r\n]+）。)?$/.test(message.error ?? '')
}
interface CompletePlan extends PlanBusiness { revision_request?: RevisionRequest; steps: PlanStep[]; execution?: ExecutionScope }
export type SavePlan = Versioned & (CompletePlan | (PlanBusiness & {
  revision_request: RevisionRequest
  steps: (Pick<PlanStep, 'id'> & Partial<PlanStep>)[]
  execution?: ExecutionScope
}))
export interface SaveEnvelope extends Versioned, ExecutionScope {}
export interface MeetingPlanInput {
  task_id: string
  task_version?: number
  project_id: string
  owner: string
  permission_mode?: TaskGroup['permission_mode']
  network_access?: boolean
  title: string
  proposal: CompletePlan & Required<PlanBusiness>
  source: NonNullable<PlanRevision['generated_by']>
}
export interface ApproveStage extends Versioned {
  stage: ApprovalStage; target_hash: string; decision: 'approve' | 'reject'; execution_hash?: string; acknowledged_restart?: true
}

/** Historical seed titles must not look like live progress after the call has ended. */
export const taskTitle = (task: TaskGroup): string => (task.title === '总控正在创建任务…' && !['queued', 'running'].includes(task.planning?.state ?? '')
  ? task.goal.slice(0, 160) : task.title).replace(/[（(](?:待用户确认[，,、\s]*)?(?:本轮不执行|待用户确认)[）)]\s*$/, '').trim()

/** Live state is shown separately from the task's descriptive title. */
export function taskStatus(task: TaskGroup): string {
  if (task.pending_revision) return '等待修订确认'
  if (task.planning?.base_hash) {
    if (task.planning.state === 'queued') return '正在准备修订计划'
    if (task.planning.state === 'running') return '正在修订计划'
    if (task.planning.state === 'failed') return '修订失败，原计划仍然有效'
  }
  if (task.stage === 'planning') {
    if (task.planning?.state === 'failed') return '总控调用失败'
    if (task.planning?.kind === 'diagnostic') return '故障说明 · 原任务待重试'
    return task.planning?.kind === 'self_check' ? '总控正在自检' : task.planning?.kind === 'chat' ? '总控正在回复' : '总控正在规划'
  }
  return ({ awaiting_plan_approval: '等待计划确认', preparing_execution: '待准备执行包', awaiting_execution_approval: '等待执行确认',
    waiting_input: '等待处理', running: '正在执行', verifying: '待总控决定', awaiting_delivery_approval: '正在整理成果', delivering: '正在交付',
    completed: '已完成', cancelling: '正在停止', cancelled: '已取消', self_checked: '自检已结束', replied: '已回复' })[task.stage]
}

/** All writes are called inside the SAME repository transaction as native Ticket mutations. */
export interface ClusterRepository {
  masterQuestions?(task: TaskGroup): NativeRequest[]
  peerPending?(assignmentId: string): boolean
  legacyTransfers?(id: string, owner: string): { text: string; users: string[] }[]
  /** Read-only access to existing ordinary conversations for scoped memory references. */
  conversations?: { get(id: string): import('./conversations.ts').Conversation | undefined }
  deliveries: import('./delivery-model.ts').DeliveryRepository
  attachments: import('./attachments.ts').TaskAttachments
  projects: { get(id: string): TaskProject | undefined; list(): TaskProject[]; add(project: TaskProject): void; save(project: TaskProject): void }
  groups: { get(id: string): TaskGroup | undefined; save(group: TaskGroup): void; list(): TaskGroup[] }
  plans: { get(id: string): PlanRevision | undefined; add(plan: PlanRevision): void; count(groupId: string): number }
  envelopes: { get(id: string): ExecutionEnvelope | undefined; add(envelope: ExecutionEnvelope): void }
  approvals: { add(approval: StageApproval): void; list(groupId: string): StageApproval[] }
  grants: { get(id: string): ExecutionGrant | undefined; add(grant: ExecutionGrant): void; revoke(id: string, at: string): void }
  events: { add(event: Omit<ClusterEvent, 'seq'>): void; list(afterSeq: number, groupId?: string, limit?: number): ClusterEvent[]
    processHistory?(groupId: string): ClusterEvent[]
    recent(groupId: string, limit?: number): ClusterEvent[]; lastSeq(groupId?: string): number }
  commands: { get(actor: string, key: string): { hash: string; result: TaskGroupDetail } | undefined
    add(actor: string, key: string, hash: string, result: TaskGroupDetail): void }
}

/** A structured management refusal with a stable code and HTTP status. */
export class ClusterError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 503, readonly code: string, message: string) { super(message) }
}
