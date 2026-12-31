/** Local native execution: existing Engine/Assignment/Effects remain the authority. */
import { randomUUID } from 'node:crypto'
import { observeTools, unchangedProof, type RecoveryProof } from './tool-audit.ts'
import { autoReviewMetadata, isAutoReview, receiptId } from './adapters/codex-tools.ts'
import { workerDelegationTool } from './adapters/single-agent.ts'
import { acceptanceText, assertWorkspaceAccess, independentVerification, privateWorkspaceAccess, type ExecutionDiagnostic, type NativeRecovery, type PlanStep, type TaskGroup } from '../cluster/model.ts'
import { executionPolicy } from '../cluster/workspace-git.ts'
import { assertWorktreeGrant } from '../cluster/workspace-store.ts'
import { scratchArea } from './verify-scratch.ts'
import { commitWorkerReport, reportHandoffs } from '../cluster/verification-archive.ts'
import { VERIFICATION_REPORTS_DIR } from '../cluster/verification-directory.ts'
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { childThreadKey, finishRuntime, NativeExitUnconfirmed, runtimePool } from '../cluster/runtime-pool.ts'
import { delegationPolicy, unsettledAssignments } from '../cluster/native-delegation.ts'
import { dirname, isAbsolute, join, relative, resolve, posix } from 'node:path'
import { z } from 'zod'
import type { Engine, EngineOptions } from '../core/engine.ts'
import type { Ticket } from '../core/model.ts'
import type { Store } from '../app/store.ts'
import { Effects, Later } from '../app/effects.ts'
import { ClusterSettings } from '../cluster/configuration.ts'
import { collaborationDispatchers } from '../cluster/collaboration-settings.ts'
import { availableWorkers } from '../cluster/collaboration-limits.ts'
import { ClusterError, isApiRuntime, isLocalRuntime, type CommandIdentity, type ExecutionEnvelope, type NativeRequest, type RuntimeId } from '../cluster/model.ts'
import { planError } from '../cluster/plan-correction.ts'
import { digest, workerInputHash } from '../cluster/engine.ts'
import { reportBasis, reportSource, staleReport } from '../cluster/workspace-reports.ts'
import { projectDirectory } from '../cluster/paths.ts'
import { runtimeEntry } from '../cluster/runtime-entry.ts'
import { TaskMemory } from '../cluster/memory.ts'
import { assertWorkerResumeBinding, persistentReasoner, WorkerResumeBindingError } from '../cluster/runtime-session.ts'
import { workerContextReasoner, workerReportInstructions } from '../cluster/worker-context.ts'
import { canGuardAgyRead } from './adapters/agy-planning-read.ts'
import { bindProjectCompatibility } from '../cluster/investigation-routing.ts'
import { noFunctionModel } from '../cluster/investigation-tools.ts'
import { WorkerPeers, type PeerMember } from '../cluster/worker-peers.ts'
import { answerFromWorker } from '../cluster/peer-answer.ts'
import { replayProof, reportedBlock } from '../cluster/branch-scheduling.ts'
import type { RevisionPreflight } from '../cluster/plan-revision.ts'
import { continuationIssue, priorWorker, replacedReport, verificationResumeSource, workerExecution } from '../cluster/worker-continuation.ts'
import { reportedProcessSettled } from '../cluster/worker-process.ts'
import { cancelledHandoff } from '../cluster/handoff-history.ts'
import { executionPlan, sameWorkItem, ticketPlan } from '../cluster/continuity.ts'
import { attachmentReasoner } from '../cluster/attachment-context.ts'
import { CodexReasoner, type Reasoner } from './adapters/codex-reasoner.ts'
import { BeforePromptFailure, BeforePromptTimeout, NativeProviderFailure, NativeSessionMismatch, NativeSessionUnavailable, sessionDiagnostic, type NativeSession } from './adapters/native-session.ts'
import { NativeCli } from './adapters/cli-native.ts'
import { taskSteering } from '../cluster/steering.ts'
import { DshExecutor } from './dsh.ts'
import { ProviderReasoner } from './adapters/provider-reasoner.ts'
import { verifyEnvironment } from '../cluster/project-environment.ts'
import { meteredReasoner } from '../cluster/token-usage.ts'
import { VISUAL_PROTOCOL, type VisualBlock } from '../cluster/visual-model.ts'
import { prepareVisuals } from '../cluster/visuals.ts'
import { AgyNativeImageCapture } from './adapters/agy-native-images.ts'
import { TaskDelivery } from '../cluster/delivery.ts'
import { reviewContinuation, workingEdits, type WorkingVersion } from '../cluster/working-version.ts'
import { WorkerOutput as OUTPUT, workerSchema, parseWorkerResult } from '../cluster/worker-output.ts'
import type { DeliveryOutput, WriteReservation } from '../cluster/delivery-model.ts'
import { classifyChanges, monitorInputs, saveVerifierReportReviews, writtenReports, type VerificationWindow, type Writer } from '../cluster/verification-window.ts'
import { hostRules } from '../cluster/host-rules.ts'
import { executionClock, ExecutionTimeout } from './execution-clock.ts'
import { exitHoldKey, registerExitProbes, retiredExitHold, reviewReworkExit, type ExitHold } from './exit-holds.ts'
import { exitStatus, integrationStatus, retentionStatus } from '../cluster/workspace-status.ts'
import { observeFileChanges, observeDeliveryFiles } from '../cluster/file-changes.ts'
import { resourceClaims, resourcesFor, type ResourceLease, type ResourceRequest } from '../cluster/resource-coordinator.ts'
import { ResourceChannel } from '../cluster/resource-session.ts'
import { needsWorkspace, resourceScope } from '../cluster/resource-model.ts'
import { resourceResidual, withResourceExecution } from './resource-exit.ts'
import { HandoffFileError, projectFileScope, projectHostPath, writePaths, pathsOverlap, storedPath, type FileClaim } from '../cluster/file-handoff.ts'
import { canonical, fingerprint, isWithin } from '../cluster/file-storage.ts'
import { attemptHandoff, borrowVerification, checkAttempt, finishAttempt, prepareAttempt, sealAttempt, type IsolatedAttempt } from './workspace-execution.ts'
import { assertWorkspaceDraft, transitionWorkspace, loadWorkspace, referenceWorkspace, releaseTaskWorkspaces, reviewDirectory, workspaceDraft, type WorkspaceDraft } from '../cluster/workspace-store.ts'
import { checkedDirectory } from '../cluster/workspace-files.ts'
import { answerWorkspace, continueAttempt, interruptedAttempt, pausedDraft } from './workspace-continuation.ts'
import { redactValue } from '../cluster/redaction.ts'
import { checkedAnswers, UserQuestionsSchema } from './adapters/user-questions.ts'
import { nativeApproval, scopeReview } from '../cluster/operation-scope.ts'
import { READ_APPROVAL_METHOD, readApprovalParams, type ReadApprovalScope } from '../cluster/read-approval.ts'
import { progressReasoner, type ProgressBroadcast } from '../cluster/progress-broadcast.ts'
import { progressTranslation } from '../cluster/translation.ts'

const RESPONSE = z.object({ expected_version: z.number().int().positive(), decision: z.enum(['approve', 'reject']),
  answers: z.record(z.string(), z.array(z.string().max(4000))).optional() }).strict()
export function workerBinding(store: Store, group: TaskGroup, ticket: Ticket, step: PlanStep, agentId: string, envelope: ExecutionEnvelope, builtin = false) {
  const ticketId = ticket.id
  // A supplemental verifier can inherit only the original verifier's reviewed policy.
  const source = ticket.cluster?.supplement?.round?.step_id ?? step.id
  const binding = envelope.bindings?.find(b => b.step_id === source && b.configuration.agent.id === agentId)
  const grant = group.grant_id ? store.cluster.grants.get(group.grant_id) : undefined
  const policy = grant?.native_delegation?.find(row => row.step_id === source)?.policy
  const approved = grant && !grant.revoked_at && grant.task_group_id === group.id &&
    grant.envelope_hash === envelope.hash && grant.plan_hash === envelope.plan_hash &&
    binding?.native_delegation && policy && digest(binding.native_delegation) === digest(policy)
  return {
    scope: `${group.id}:worker:${agentId}:${step.id}`,
    authorization: { task_id: group.id, ticket_id: ticketId, plan_hash: envelope.plan_hash, envelope_hash: envelope.hash,
      grant_id: group.grant_id, valid: true },
    session: workerSession(group, step, envelope, approved ? binding : undefined, builtin),
  }
}

// A preview can reconstruct the historical key, but only workerBinding above can authorize dispatch.
function workerSession(group: TaskGroup, step: PlanStep, envelope: ExecutionEnvelope,
  binding?: import('../cluster/model.ts').ExecutionBinding, builtin = false) {
  const read_only = envelope.tools.includes('native-read-only') ||
    ((builtin || !!envelope.workspace_mode || envelope.workspace_access === 'direct') && !needsWorkspace([step], false))
  const scope = { directory: envelope.working_directory, environment: envelope.environment, read_only, formal_worker: true as const,
    delegation_policy: binding?.native_delegation, file_permission_mode: envelope.permission_mode,
    network_access: envelope.network_access ?? false,
    permission_mode: read_only && envelope.permission_mode === 'full' ? 'ask' as const : envelope.permission_mode }
  // A preflight reconstructs only the profile identity. It owns no approval callback or file handle.
  const runtime = binding?.configuration.agent.runtime
  const worktree = privateWorkspaceAccess(envelope)
  const projectRead = group.project_id && scope.environment?.kind !== 'docker' &&
    (worktree || envelope.workspace_access === 'direct' || !envelope.workspace_mode && scope.permission_mode !== 'full')
  const preview_read_policy = !projectRead ? undefined : runtime === 'dsh' ? 'dsh' as const
    : runtime === 'claude_cli' && read_only && !worktree && process.platform === 'win32' && process.env.CLUSTER_INVESTIGATION_TOOLS !== '0' ? 'claude' as const
    : runtime === 'antigravity_cli' && process.env.CLUSTER_INVESTIGATION_TOOLS !== '0' && canGuardAgyRead(scope) ? 'agy' as const : undefined
  const preview_isolated_workspace = runtime === 'antigravity_cli' && worktree ? true : undefined
  return { ...scope, preview_read_policy, preview_isolated_workspace,
    ...(envelope.workspace_access === 'direct' && { direct_workspace: true as const }) }
}

// A failed binding check can only attest to non-submission before the very first adapter call.
function workerAdapter(adapter: Reasoner, isolated: boolean, entered: () => void,
  receipt: (result: Awaited<ReturnType<Reasoner['run']>>) => void): Reasoner {
  return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities, async run(...args) {
    entered()
    try {
      const result = await adapter.run(...args)
      receipt(result)
      return result
    }
    finally {
      if (isolated && args[4]) await finishRuntime(args[4], false)
    }
  } }
}

export function nativeFailure(error: unknown, workerReport = false): Pick<NativeRecovery, 'error_class' | 'retry_after_ms'> {
  if (error instanceof NativeSessionUnavailable) return { error_class: 'missing' }
  if (error instanceof WorkerResumeBindingError) return { error_class: 'unknown' }
  if (error instanceof ExecutionTimeout) return { error_class: error.phase === 'idle' ? 'transient' : 'unknown' }
  // The localized set_model rejection also contains "拒绝". It cannot establish a permission denial.
  if (error instanceof BeforePromptFailure) return { error_class: error.kind === 'config_disconnect' ? 'transient' : 'unknown' }
  if (error instanceof BeforePromptTimeout) return { error_class: 'transient' }
  if (error instanceof NativeProviderFailure) return { error_class: error.errorClass }
  const detail = error as { message?: string; status?: number; code?: string; retryAfter?: string; headers?: Headers | Record<string, string> } | null
  const text = [detail?.status, detail?.code, detail?.message ?? error].join(' ')
  if (/\b401\b|unauthorized|authentication|invalid.api.key|login|认证|登录|密钥无效/i.test(text)) return { error_class: 'authentication' }
  if (/quota|billing|insufficient.credit|usage[_ -]?limit[_ -]?exceeded|额度|余额|配额/i.test(text)) return { error_class: 'quota' }
  if (/\b403\b|denied|forbidden|permission|sandbox|EACCES|EPERM|权限|沙箱|拒绝/i.test(text)) return { error_class: 'permission' }
  if (/ENOENT|not.found|model_missing|找不到|未安装|模型不存在|缺少模型/i.test(text)) return { error_class: 'missing' }
  // Reports can quote files and external messages. Only the adapter can attest to
  // a transient transport failure, a retry delay or a pre-prompt configuration error.
  if (workerReport || /-32602\b/.test(text)) return { error_class: 'unknown' }
  if (!/\b(429|50[234])\b|rate[ _-]?limit|too many requests|overload|timeout|timed out|network|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|connection (reset|lost)|请求受限|请求频率(?:过高|受限|超过限制)|请求过于频繁|速率受限|限流|超时|网络(?:连接)?(?:断开|中断|异常|错误)|断网|连接重置|过载/i.test(text))
    return { error_class: 'unknown' }
  const headers = detail?.headers
  const hint = detail?.retryAfter ?? (headers instanceof Headers ? headers.get('retry-after') : headers?.['retry-after'] ?? headers?.['Retry-After'])
    ?? /retry-after\s*[:=]\s*([^\r\n]+)/i.exec(text)?.[1]
  if (hint == null) return { error_class: 'transient' }
  const ms = /^\d+(\.\d+)?/.test(String(hint)) ? parseFloat(String(hint)) * 1000 : Date.parse(String(hint)) - Date.now()
  return Number.isSafeInteger(Math.ceil(ms)) ? { error_class: 'transient', retry_after_ms: Math.max(0, Math.ceil(ms)) } : { error_class: 'unknown' }
}

function toolAudit(scope: string, requestedThread?: string) {
  const tools = observeTools(scope)
  let submission: NativeRecovery['submission']
  let started = false, submissionAttempted = false, adapterCalls = 0
  let receivedEvent = false
  return {
    entered() { adapterCalls++ },
    untouched: () => !adapterCalls && !receivedEvent && !submission && !submissionAttempted,
    submission(stage: Parameters<NonNullable<NativeSession['submission']>>[0]) {
      submission = stage
      submissionAttempted ||= stage !== 'starting'
    },
    event(type: string, data: Record<string, unknown>) {
      receivedEvent = true
      if (type === 'session.started') started = true
      tools.event(type, data)
    },
    result(error: unknown, workerReport: boolean, facts: ReturnType<typeof tools.finish>): NativeRecovery {
      const unavailable = error instanceof NativeSessionUnavailable && !!requestedThread && error.thread === requestedThread &&
        adapterCalls === 1 && !started && !workerReport && submission === 'starting'
      const before = error instanceof BeforePromptTimeout || error instanceof BeforePromptFailure || unavailable
      const preflight = error instanceof WorkerResumeBindingError && !adapterCalls && !started && !submission
      const retryHandled = error instanceof BeforePromptTimeout ? error.startupRetryHandled
        : error instanceof BeforePromptFailure && error.kind === 'config_disconnect'
      const tool_records_complete = !(error instanceof NativeSessionMismatch) && facts.complete && (before || preflight
        ? (preflight || submission === 'starting') && !submissionAttempted && !facts.seen && !facts.unsafe
        : started && (!submission || submission === 'accepted'))
      return { ...nativeFailure(error, workerReport), ...(facts.denied ? { error_class: 'permission' as const } : {}),
        ...(workerReport && tool_records_complete && !facts.denied && { worker_report: true as const }),
        ...(unavailable && tool_records_complete && !facts.denied ? { session_unavailable: true as const } : {}),
        ...(preflight && tool_records_complete && !facts.denied ? { binding_refusal: error.reason } : {}),
        tool_records_complete, audit: facts.audit, ...(retryHandled ? { startup_retry_handled: true } : {}),
        submission: (before || preflight) && tool_records_complete ? 'not_sent' : submission,
        side_effects: !tool_records_complete || facts.unsafe ? 'external_or_unknown' : facts.proof ? 'local_verifiable' : 'none' }
    },
    finish: tools.finish, settled: tools.settled, incompleteAcp: tools.incompleteAcp, completedEdits: tools.completedEdits,
  }
}

/** Maps approved local work items to provider sessions through the original durable effect queue. */
export class NativeDispatcher {
  private readonly activeScratchDirs = new Set<string>()
  private readonly scratchParents = new Map<string, string>()
  private readonly concurrentWrites = new Map<string, { writer: Writer; peers: Writer[]; root: string; owner: string }>()
  readonly policy: Omit<NonNullable<EngineOptions['clusterExecution']>, 'validateResume'> & RevisionPreflight & {
    recovery(id: string): NativeRecovery | undefined
    validateResume(ticket: Ticket, envelope: ExecutionEnvelope, thread: string, freshAfter?: string): IsolatedAttempt | undefined
  }
  readonly port: EngineOptions['executor']
  private engine!: Engine
  private readonly settings: ClusterSettings
  private readonly peers: WorkerPeers
  private readonly adapters: Partial<Record<string, Reasoner>>
  private readonly active = new Map<string, { taskId: string; abort: AbortController; thread?: string; reservedThread?: string; resources?: string[] }>()
  // The launch effect stays alive to acknowledge its result, but an admitted host
  // publication never retains a worker slot. Shutdown must also cancel a parked write.
  private readonly publishing = new Map<string, AbortController>()
  private readonly requests = new Map<string, { taskId: string; resolve(value: unknown): void; reject(error: Error): void }>()
  private closed = false
  private get writes() { return resourcesFor(this.store).files }
  private readonly builtin: boolean
  private readonly unsubscribe: () => void
  private readonly scratchNames = new Map<string, string>()
  private readonly fileWaits = new Set<string>()
  private readonly refusals = new Map<string, unknown>()
  private readonly fileReview: ReturnType<typeof observeDeliveryFiles>
  /** Native sessions keep private logs; ordinary task records omit reasoning and credentials. */
  private visible(value: unknown, maxArrayItems = 50) {
    return redactValue(value, { secrets: this.settings.providerSecrets(), maxLength: 12000, maxArrayItems, omitKeys: ['reasoning'] })
  }
  private requireWorkspace(envelope: import('../cluster/model.ts').ExecutionScope, step: PlanStep) {
    assertWorkspaceAccess(envelope)
    if (!this.builtin || !needsWorkspace([step], envelope.tools.includes('native-read-only'))) return
    if (envelope.workspace_access !== 'direct' && envelope.workspace_mode !== 'isolated' || envelope.environment?.kind === 'docker')
      throw planError(new ClusterError(409, 'workspace_scope', '此工单缺少有效的本机工作区授权。请重新审阅计划和执行范围，原项目未启动写入。'),
        { stepId: step.id, field: 'execution.workspace_mode', message: '请核对本机项目工作区。' })
  }
  private validateRuntime(config: import('../cluster/configuration-model.ts').ReasoningConfiguration,
    envelope: import('../cluster/model.ts').ExecutionScope, step: PlanStep) {
    this.requireWorkspace(envelope, step)
    const stepId = step.id
    if (!this.adapter(config.agent.runtime)) throw new ClusterError(409, 'native_runtime_unsupported',
      config.agent.runtime === 'provider_api' ? '模型 API 没有 CLI 原生工具；请为该角色选择已接入的原生运行时。' : '当前宿主尚未接入该原生运行时，未派发；请检查 Agent 的运行时配置。')
    if (isApiRuntime(config.agent.runtime) && (!config.runtime.path || !(config.agent.model || config.runtime.model)))
      throw new ClusterError(409, 'model_required', '模型 API 请先配置地址和模型，未派发。')
    if (this.builtin && isApiRuntime(config.agent.runtime) && needsWorkspace([step], envelope.tools.includes('native-read-only')) &&
        noFunctionModel(config))
      throw planError(new ClusterError(409, 'agent_unavailable', '此模型未启用函数工具，无法写入项目文件或验收临时目录。请为该步骤选择支持文件写入的成员。'),
        { stepId, field: 'agent_id', message: '指定成员的模型仅能进行只读调查，写入步骤需要支持函数工具的模型或原生运行时。' })
    if (!isApiRuntime(config.agent.runtime) && !(envelope.environment?.kind === 'docker' && config.agent.runtime !== 'dsh') && (!config.runtime.path || !isAbsolute(config.runtime.path) || !runtimeEntry(config.agent.runtime, config.runtime.path).available))
      throw new ClusterError(409, 'runtime_missing', `找不到 ${config.agent.runtime} 的原生可执行文件，请重新准备执行范围以固定实际入口。`)
    if (config.agent.runtime === 'antigravity_cli' && !envelope.network_access && envelope.environment?.kind !== 'docker' &&
        (!this.builtin || needsWorkspace([step], envelope.tools.includes('native-read-only'))))
      throw planError(new ClusterError(409, 'network_policy_unsupported', 'AGY 当前尚未支持本机 / Conda 的工具禁网执行，请选择支持此范围的运行时或环境。'),
        { stepId, field: 'execution.network_access', message: '任务执行范围禁止工具联网，AGY 在本机或 Conda 中不支持该限制。' })
    this.validateWorkspace(envelope, stepId)
    if (!this.builtin || !independentVerification(step)) return
    const reports = writePaths(step, envelope.tools.includes('native-read-only'))
    if (envelope.verification_reports && reports.length)
      throw new ClusterError(409, 'verification_scope', '验收报告由宿主归档，不能附加写入路径。')
    if (config.agent.runtime === 'antigravity_cli' && reports.length)
      throw planError(new ClusterError(409, 'verification_scope', 'AGY 验收时只能写入独立的验收临时目录。需要同时保存报告文件时，请选择支持多路径限制的验收成员。'),
        { stepId, field: 'write_paths', message: '无法同时授权 AGY 写入验收临时目录和报告路径。请保留验收要求并核对成员。' })
    // A developer runs in the execution root. Verification binds each report directory separately.
    if (config.agent.runtime === 'codex_app_server') for (const [index, path] of reports.entries()) {
      const root = envelope.working_directory
      if (path === '.' || projectFileScope(root, path) !== canonical(resolve(realpathSync(root), path)) ||
          !lstatSync(resolve(root, path), { throwIfNoEntry: false })?.isDirectory())
        throw planError(new ClusterError(409, 'verification_scope', 'Codex 的验收报告写入范围必须是项目中已有的独立目录。单个文件或待创建目录请交给支持受限文件写入的验收成员。'),
          { stepId, field: 'write_paths[' + index + ']', message: 'Codex 验收报告需要已存在的独立目录。请保留验收要求，勿扩大写入范围。' })
    }
  }
  private validateWorkspace(envelope: import('../cluster/model.ts').ExecutionScope, stepId?: string) {
    let directory: string
    try { directory = realpathSync(envelope.working_directory); if (!statSync(directory).isDirectory()) throw new Error() }
    catch { throw new ClusterError(409, 'workspace_missing', '批准的工作目录不存在或不可访问，未派发。') }
    if (!projectDirectory(directory) || resolve(directory).toLowerCase() !== resolve(envelope.working_directory).toLowerCase())
      throw new ClusterError(409, 'workspace_boundary', '工作目录解析后发生变化或落在个人目录根，请使用真实项目路径重新确认。')
    if (envelope.tools.length !== 1 || !['native', 'native-read-only'].includes(envelope.tools[0]!))
      throw planError(new ClusterError(409, 'tool_scope', '此执行包未授权原生工具。'),
        { stepId, field: 'execution.tools', message: '执行范围必须且只能包含一种原生工具模式。' })
  }
  private adapter(runtime: RuntimeId) { return this.adapters[runtime] ?? (isLocalRuntime(runtime) ? this.adapters.provider_api : undefined) }
  private peerBinding(member: PeerMember) {
    const { group, envelope, config, step, ticket, attempt } = member
    assertWorkspaceAccess(envelope)
    const native = attempt.native!, original = native.execution!
    const profile = this.settings.agents().find(a => a.id === config.agent.id)
    if (!profile?.enabled || profile.role !== step.role || profile.runtime !== native.runtime)
      throw new ClusterError(409, 'native_binding_changed', '原成员已停用或角色、运行时已变更。')
    const thread = JSON.stringify([native.runtime, native.thread_id])
    if ([...this.active.values()].some(a => a.thread === thread || a.reservedThread === thread) ||
        native.exit_unknown || native.requests?.some(r => r.state === 'pending') ||
        this.store.get(exitHoldKey + attempt.id) || runtimePool(this.store)?.exitPending(native.runtime, native.thread_id!))
      throw new ClusterError(409, 'native_binding_changed', '原工作项或操作尚未确认退出。')
    const work = envelope.workspace_mode ? answerWorkspace(this.store, group, envelope, attempt) : undefined
    if (work && work.attempt?.ticketId !== ticket.id)
      throw new ClusterError(409, 'native_binding_changed', '原成员的工作区与工单不匹配。')
    const actual = work ? { ...envelope, working_directory: work.directory } : envelope
    const binding = workerBinding(this.store, group, ticket, step, config.agent.id, actual, this.builtin)
    if (!member.rebound && original.grant_id !== group.grant_id) {
      // member() checks the retained link on each event. Use its hashes to find the saved session.
      const prior = this.store.cluster.envelopes.get(original.envelope_id)
      if (!prior || prior.task_group_id !== group.id) throw new Error('原会话执行包已失效。')
      Object.assign(binding.authorization, { grant_id: original.grant_id, envelope_hash: prior.hash, plan_hash: prior.plan_hash })
    }
    assertWorkerResumeBinding(this.store, binding.scope, step.role, config,
      { ...binding.session, resumed_thread: native.thread_id, peer_answer: true },
      { ...binding.authorization, assignment_id: attempt.id }, original.effective_plan && binding.authorization.plan_hash, undefined, attempt.id)
    return { binding, work, actual }
  }
  constructor(private readonly store: Store, private readonly effects: Effects,
    adapters?: Partial<Record<string, Reasoner>>, secretsFile?: string) {
    this.settings = new ClusterSettings(store, secretsFile)
    this.builtin = !adapters
    this.unsubscribe = resourcesFor(store).subscribe(() => { if (!this.closed) this.effects.kick() })
    registerExitProbes(store, { active: id => this.active.has(id),
      answering: (group, runtime, thread) => this.peers.busy(group, runtime, thread) })
    store.cluster.deliveries.edits = {
      get: id => store.get<WriteReservation>('cluster-file-edit:' + id),
      save: (id, edit) => store.set('cluster-file-edit:' + id, edit),
      delete: id => store.delete('cluster-file-edit:' + id),
      settled: (path, edit) => this.writerSettled(path, edit),
    }
    this.fileReview = observeDeliveryFiles(store)
    this.adapters = adapters ?? { codex_app_server: new CodexReasoner(),
      antigravity_cli: new NativeCli('antigravity_cli'), claude_cli: new NativeCli('claude_cli'),
      provider_api: new ProviderReasoner({ apiKey: runtime => this.settings.providerKey(runtime), providerSecrets: () => this.settings.providerSecrets() }),
      dsh: DshExecutor.approved({ apiKey: runtime => this.settings.providerKey(runtime),
        sessionsDirectory: join(dirname(String(store.db.prepare('PRAGMA database_list').get()!.file)), 'dsh-sessions') }) }
    this.adapters = Object.fromEntries(Object.entries(this.adapters).map(([id, adapter]) => [id, adapter && meteredReasoner(store, adapter)]))
    this.peers = new WorkerPeers(store, {
      authorize: ticket => this.engine.authorizePeerQuestion(ticket),
      clean: value => this.visible(value, Infinity),
      enabled: () => new Set(this.settings.agents().filter(agent => agent.enabled && agent.id !== 'orchestrator').map(agent => agent.id)),
      answerIssue: member => {
        try { this.peerBinding(member) }
        catch (error) {
          return error instanceof WorkerResumeBindingError || error instanceof ClusterError ? error.message :
            '原工作区、线程或权限无法核实，未发送。'
        }
      },
      answer: async (member, id, prompt, signal, validate) => {
        const { group, envelope, config, attempt } = member
        const adapter = this.adapter(config.agent.runtime)
        if (!adapter || this.closed) throw new Error('答疑运行时不可用。')
        const { binding, work, actual } = this.peerBinding(member)
        const check = (full = false) => {
          if (this.closed) throw new Error('服务已关闭。')
          validate()
          if (work) answerWorkspace(store, group, envelope, attempt, full)
        }
        if (work) referenceWorkspace(store, work.id, 'peer:' + id, true)
        try {
          const { preview_isolated_workspace, ...peerSession } = binding.session
          return await answerFromWorker(store, { ...member, envelope: actual }, id, prompt, signal, check, adapter,
            { ...binding, session: { ...peerSession, ...((work || this.builtin) && { resourceBoundary: 'workspace' as const }), resourcePaths: [],
              ...(work && privateWorkspaceAccess(envelope) && { isolated_workspace: true }),
              resource: async () => { throw new Error('答疑期间禁止写入。') } } }, this.activeScratchDirs)
        } finally {
          if (work && store.db.isOpen) referenceWorkspace(store, work.id, 'peer:' + id, false)
        }
      },
    })
    this.policy = {
      workspacePolicy: this.builtin ? 'host' : 'external',
      worktreePolicy: (id, owner) => {
        const policy = executionPolicy(store, id)
        return policy && policy.owner === owner ? policy.authorization : undefined
      },
      active: assignmentId => this.active.has(assignmentId),
      exitStatus: (ticket, envelope) => exitStatus(store, ticket, envelope),
      integrationStatus: group => integrationStatus(store, group),
      retentionStatus: group => retentionStatus(store, group),
      releaseWorkspaces: id => store.afterCommit(() => releaseTaskWorkspaces(store, id)),
      canReplaceUnsent: (ticket, fresh) => this.canReplaceUnsent(ticket, fresh),
      reviewReworkExit: (ticket, envelope) => reviewReworkExit(store, ticket, envelope),
      reviewCancelledHandoff: (ticket, envelope) => ticket.assignments.some(a =>
        this.active.has(a.id) || store.get(exitHoldKey + a.id)) ? undefined : cancelledHandoff(store, ticket, envelope),
      reviewResume: (ticket, envelope, manual = true) => this.reviewEditor(ticket, envelope, manual).review,
      recovery: id => this.recovery(id),
      previewContinuation: (group, plan, envelope, step, source) => {
        const attempt = source.assignments.at(-1), native = attempt?.native, original = native?.execution
        const issue = continuationIssue(store, group, plan, envelope, step, source, true)
        if (!attempt || !native?.thread_id || !original) return issue
        if (this.active.has(attempt.id) || store.get(exitHoldKey + attempt.id)) return '原执行尚未确认退出。'
        if (isApiRuntime(native.runtime) || native.runtime === 'claude_cli') return '当前运行时不支持核实原生会话接续。'
        const scope = store.cluster.envelopes.get(original.envelope_id)
        const member = scope?.bindings?.find(b => b.step_id === step.id)
        if (!scope || !member) return '原执行包或成员绑定缺失。'
        try {
          const config = member.configuration
          assertWorkerResumeBinding(store, group.id + ':worker:' + config.agent.id + ':' + step.id, step.role,
            config, { ...workerSession(group, step, scope, member, this.builtin), resumed_thread: native.thread_id },
            { task_id: group.id, ticket_id: source.id, plan_hash: scope.plan_hash, envelope_hash: scope.hash,
              grant_id: original.grant_id, valid: true }, original.effective_plan, undefined, attempt.id)
        } catch (error) {
          if (error instanceof WorkerResumeBindingError) return error.message
          throw error
        }
        return issue
      },
      validateResume: (ticket, envelope, thread, freshAfter) => {
        const group = ticket.cluster && store.cluster.groups.get(ticket.cluster.taskGroupId)
        if (!group || group.deleted_at || !group.ticket_ids.includes(ticket.id) || group.envelope_id !== envelope.id ||
          !group.plan_id || !group.grant_id || store.cluster.grants.get(group.grant_id)?.revoked_at)
          throw new ClusterError(409, 'native_binding_changed', '原生会话的任务或授权已失效，未申请恢复。')
        const configuration = this.binding(ticket, envelope)
        const step = ticket.cluster!.supplement?.step ?? store.cluster.plans.get(group.plan_id!)!.steps.find(s => s.id === ticket.cluster!.stepId)
        const last = ticket.assignments.at(-1)
        const source = freshAfter && last?.freshAfter === freshAfter ? ticket.assignments.at(-2) : last
        const member = this.settings.agents().find(a => a.id === configuration.agent.id)
        const status = source && store.get<{ thread: string; result: string }>('native-peer-receipt:' + source.id)
        if (!member?.enabled || member.role !== step?.role || member.runtime !== configuration.agent.runtime ||
            !freshAfter && status?.thread === thread && status.result === 'unavailable')
          throw new ClusterError(409, 'native_binding_changed', '原成员、角色、运行时或线程已不可用，未申请恢复。')
        if (!step || !source?.native || source.native.exit_unknown || (freshAfter && (source.id !== freshAfter || source.resumeThreadId !== thread)) ||
          source.native.configuration_hash !== digest(configuration) || source.native.runtime !== configuration.agent.runtime ||
          source.native.requests?.some(r => r.state === 'pending') || store.get('native-peer-pending:' + source.id))
          throw new ClusterError(409, 'native_binding_changed', '原生会话的工作项或配置已变化，未申请恢复。')
        this.requireWorkspace(envelope, step)
        if (freshAfter) this.recoveryFiles(ticket, envelope)
        const idle = () => !this.active.has(source.id) && !store.get(exitHoldKey + source.id) &&
          !runtimePool(store)?.exitPending(source.native!.runtime, thread)
        const round = ticket.cluster!.supplement?.round
        const first = ticket.assignments[0]
        let isolation: IsolatedAttempt | undefined
        if (round && first?.resumeSourceId === round.assignment_id && first.resumeThreadId === thread) {
          // A paused supplemental turn still holds no write authority over the sealed verifier tree.
          const original = verificationResumeSource(store, group, ticket)
          if (!idle() || !original || original.native?.thread_id !== thread || source.native.thread_id !== thread ||
              source.native.execution?.grant_id !== group.grant_id || source.native.execution?.envelope_id !== envelope.id ||
              source.native.execution?.plan_id !== group.plan_id || !this.verifierIdle(group.id, original.id, source.native.runtime, thread))
            throw new ClusterError(409, 'native_binding_changed', '原验收会话或补验授权已变化，未恢复。')
          if (envelope.workspace_mode) {
            isolation = borrowVerification(store, group, envelope, step, source.id, configuration.agent.id, idle, round.workspace, original)
            if (source.native.workspace?.id !== isolation.work.id || interruptedAttempt(store, source, isolation.work))
              throw new ClusterError(409, 'native_binding_changed', '补验工作树或原操作未核实，未恢复。')
          }
        } else if (envelope.workspace_mode) {
          isolation = continueAttempt(store, group, envelope, source, step, configuration.agent.id, idle, round?.workspace)
        }
        const actual = isolation ? { ...envelope, working_directory: isolation.work.directory } : envelope
        const binding = workerBinding(store, group, ticket, step, configuration.agent.id, actual, this.builtin)
        const archived = store.cluster.attachments.list(group.id, group.owner).length > 0
        try {
          assertWorkerResumeBinding(store, binding.scope, ticket.cluster!.role,
            { ...configuration, attachment_context: { turn: 'resume', request: 'resume', archived } },
            { ...binding.session, resumed_thread: thread }, binding.authorization, group.memory_boundary !== undefined ? envelope.plan_hash : undefined,
            undefined, isolation ? { interrupted: source.id } : source.report?.state === 'ready' ? source.id : undefined)
          return isolation
        } catch (error) {
          if (error instanceof WorkerResumeBindingError) throw new ClusterError(409, 'native_binding_changed', error.message)
          throw error
        }
      },
      blocked: group => effects.enqueue('communication', `preflight:${group.id}:${group.version}`, {
        taskId: group.id, version: group.version, planId: group.plan_id!, grantId: group.grant_id!, reason: group.blocker! }),
      prepare: (plan, scope, task) => {
        assertWorkspaceAccess(scope)
        if (scope.tools.length !== 1 || !['native', 'native-read-only'].includes(scope.tools[0]!))
          throw planError(new ClusterError(400, 'native_tools_required', '请选择运行时原生工具，或原生工具只读模式。'),
            { field: 'execution.tools', message: '执行范围必须且只能包含一种原生工具模式。' })
        const agents = this.settings.agents()
        const group = task ?? store.cluster.groups.get(plan.task_group_id)
        const project = group?.project_id ? store.cluster.projects.get(group.project_id) : undefined
        const eligible = !!project?.working_directory && !project.deleted_at && project.owner === group?.owner &&
          canonical(project.working_directory) === canonical(scope.working_directory)
        return plan.steps.map(step => {
          const candidates = agents.filter(agent => agent.enabled && agent.role === step.role && (!step.agent_id || agent.id === step.agent_id)
            && (scope.runtime === 'agent_profiles' || agent.runtime === scope.runtime))
          if (candidates.length > 1) throw planError(new ClusterError(409, 'agent_ambiguous', `步骤“${step.title}”有多个同角色 Agent，请让总控重新规划并指定具体成员。`),
            { stepId: step.id, field: 'agent_id', message: `当前角色和运行时范围匹配 ${candidates.length} 名已启用成员，必须唯一。` })
          const agent = candidates[0]
          if (!agent) throw planError(new ClusterError(409, 'agent_unavailable', `没有匹配步骤“${step.title}”的已启用 Agent；请检查角色与运行时配置。`),
            { stepId: step.id, field: 'agent_id', message: '成员、角色和运行时范围匹配的已启用成员为 0 人。' })
          if (plan.generated_by) {
            if (agent.id === 'planner' || agent.id === 'orchestrator' &&
                (step.agent_id !== agent.id || !step.write_paths?.length || scope.workspace_mode !== 'isolated' && scope.workspace_access !== 'direct' || !eligible))
              throw planError(new ClusterError(409, 'agent_unavailable', '规划员不参与执行，总控仅可承担已授权的明确开发工单。'),
                { stepId: step.id, field: 'agent_id', message: '请核对成员、独立工作区与写入范围。' })
            for (const path of [...step.input_files?.map(file => file.path) ?? [], ...step.output_files ?? [], ...step.write_paths ?? []])
              projectFileScope(scope.working_directory, path)
          }
          const runtime = this.settings.runtime(agent.runtime)
          // Resolve PATH now so later changes cannot silently select a different executable.
          const entry = scope.environment?.kind === 'docker' && !isApiRuntime(agent.runtime) && agent.runtime !== 'dsh'
            ? { path: ({ codex_app_server: 'codex', antigravity_cli: 'agy', claude_cli: 'claude' } as Record<string, string>)[agent.runtime]! }
            : runtimeEntry(agent.runtime, runtime.path)
          const configuration = { agent: this.settings.resolveAgentSkills(agent), runtime: { ...runtime, path: entry.path }, proxy: this.settings.harness().proxy }
          if (plan.generated_by || this.builtin) this.validateRuntime(configuration, scope, step)
          return { step_id: step.id, configuration, native_delegation: delegationPolicy(agent.runtime, eligible) }
        })
      },
      validate: (ticket, envelope, phase) => {
        if (ticket.cluster && this.store.cluster.groups.get(ticket.cluster.taskGroupId)?.paused
          && [...this.active.values()].some(item => item.taskId === ticket.cluster!.taskGroupId))
          throw new ClusterError(409, 'pause_in_progress', '正在停止原生调用，请等待退出后恢复。')
        const config = this.binding(ticket, envelope)
        if ((!phase || typeof phase === 'object') && ticket.cluster?.role === 'verifier' && (ticket.ended || ticket.cluster.supplement)) {
          const member = this.settings.agents().find(a => a.id === config.agent.id)
          if (!member?.enabled || member.role !== 'verifier' || member.runtime !== config.agent.runtime)
            throw new ClusterError(409, 'native_binding_changed', '原验收员已停用或身份发生变化，未派发补验。')
          const round = typeof phase === 'object' ? phase.round : ticket.cluster.supplement?.round
          const original = (round ? this.store.tickets.get(round.ticket_id) : ticket)?.assignments.at(-1)
          const previous = original?.native
          if (original && previous?.thread_id && (store.get('native-peer-pending:' + original.id) || store.get(exitHoldKey + original.id) ||
              this.peers.busy(envelope.task_group_id, previous.runtime, previous.thread_id) ||
              runtimePool(store)?.exitPending(previous.runtime, previous.thread_id)))
            throw new ClusterError(409, 'native_binding_changed', '原验收会话仍有未核实的操作，未派发补验。')
          if (previous?.verificationRootId) {
            try { checkedDirectory(envelope.working_directory, previous.verificationRootId) }
            catch { throw new ClusterError(409, 'native_binding_changed', '首验项目目录已被替换或无法核实，未派发补验。') }
          }
          if (envelope.workspace_mode && round && !round.incident_review && !round.review_id &&
              original && previous?.workspace && previous.session_action && previous.execution &&
              !isApiRuntime(previous.runtime) && previous.runtime !== 'claude_cli') {
            const step = store.cluster.plans.get(previous.execution.plan_id)?.steps.find(s => s.id === round.step_id)
            if (step && !writePaths(step).length) {
              try { reviewDirectory(store, previous.workspace.id, envelope.task_group_id, original.id) }
              catch { throw new ClusterError(409, 'native_binding_changed', '原验收工作树已丢失、被替换或尚未封存，未派发补验。') }
            }
          }
        }
        if (phase === 'rework') {
          const previous = ticket.assignments.at(-1)!
          if (store.get('native-peer-pending:' + previous.id) || store.get(exitHoldKey + previous.id) ||
              this.peers.busy(envelope.task_group_id, config.agent.runtime, previous.native?.thread_id))
            throw new ClusterError(409, 'rework_unavailable', '原工作项的进程或答疑尚未确认结束，未派发返工。')
        }
        if (phase === 'delivery') this.validateWorkspace(envelope)
        else {
          const planId = store.cluster.groups.get(envelope.task_group_id)?.plan_id
          const step = ticket.cluster?.supplement?.step ?? (planId ? store.cluster.plans.get(planId)?.steps.find(s => s.id === ticket.cluster?.stepId) : undefined)
          if (!step) throw new ClusterError(409, 'native_binding_changed', '执行计划缺少对应工单，无法核对执行范围。')
          this.validateRuntime(config, envelope, step)
        }
        this.checkExitHolds(ticket, envelope)
      },
    }
    this.port = {
      start: (ticket, assignment) => effects.enqueue('launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id }),
      deliver: (ticket, assignment) => store.afterCommit(() => {
        void this.deliver(ticket.id, assignment.id).catch(() => { if (!this.closed) this.engine.deliveryFailed(ticket.id, assignment.id, '追加输入未确认送达，请查看当前任务引导记录；没有自动重发。') })
      }),
      stop: (ticket, assignment) => store.afterCommit(() => {
        this.publishing.get(assignment.id)?.abort()
        if (assignment.native?.state !== 'completed') this.active.get(assignment.id)?.abort.abort()
        this.expire(ticket.id, assignment.id)
        this.finishCancellation(ticket.cluster?.taskGroupId)
      }),
    }
    collaborationDispatchers.set(store, {
      capacity: id => this.capacity(id),
      refresh: () => { this.effects.kick(); this.peers.refresh() },
    })
    effects.handle('launch', payload => this.launch(payload.ticketId, payload.assignmentId), {
      limit: () => this.closed ? 0 : this.settings.collaboration().global_workers + this.publishing.size,
      quiet: true, ready: payload => this.fileReady(payload.ticketId, payload.assignmentId) })
  }
  private capacity(taskId?: string) {
    const { global_workers, task_workers } = this.settings.collaboration()
    const task_running = [...this.active.values()].filter(item => item.taskId === taskId).length
    return { global_remaining: Math.max(0, global_workers - this.active.size), task_workers, task_running }
  }
  attach(engine: Engine): void { this.engine = engine }
  private reservation(ticket: Ticket, group: TaskGroup, step: PlanStep, envelope: ExecutionEnvelope): ResourceRequest {
    const id = ticket.assignments.at(-1)!.id, { agent } = this.binding(ticket, envelope)
    const readOnly = envelope.tools.includes('native-read-only')
    this.requireWorkspace(envelope, step)
    const scope = resourceScope(step, agent.runtime, readOnly, privateWorkspaceAccess(envelope), envelope.workspace_access === 'direct')
    // Custom in-process execution ports own their declared capabilities. The local host
    // always constructs the built-in adapters, which require a verified native boundary.
    const writes = [...(this.builtin || envelope.workspace_access === 'direct' ? scope.actual : scope.planned)]
    const stable = independentVerification(step)
      ? new TaskDelivery(this.store, () => new Date().toISOString()).reviewInputs(group, ticket, step, envelope)
        .flatMap(file => file.file ? [file.file.relative_path] : [])
      : []
    if (independentVerification(step) && !readOnly) {
      if (!this.scratchNames.has(id)) this.scratchNames.set(id, id.replace(/[^a-z0-9_-]/gi, '_') + '-' + randomUUID())
      writes.push('.agents-verify/' + this.scratchNames.get(id))
    }
    const root = projectFileScope(envelope.working_directory, '.')
    return { key: id, owner: group.owner, projectId: group.project_id, taskId: group.id, ticketId: ticket.id,
      assignmentId: id, agent: agent.id, authorization: digest([group.plan_id, group.grant_id, envelope.hash, step]),
      claims: envelope.workspace_mode ? resourceClaims(root, [], ['.']) : resourceClaims(root, writes, stable), root, resources: step.exclusive_resources ?? [],
      mode: isApiRuntime(agent.runtime) ? 'host' : agent.runtime === 'dsh' ? 'worker' : 'native',
      environment: envelope.environment?.kind ?? 'local', reason: scope.reason }
  }
  private fileClaims(step: PlanStep, envelope: ExecutionEnvelope): FileClaim[] {
    return writePaths(step, envelope.tools.includes('native-read-only')).map(path => ({ path: projectFileScope(envelope.working_directory, path), write: true }))
  }
  /** Re-probe each file after a lost callback. A completed worker and an unchanged file are separate proofs. */
  private writerSettled(path: string, edit: WriteReservation) {
    if (!pathsOverlap(path, edit.scope) || resourcesFor(this.store).protects(path)) return false
    if (edit.resource_id !== undefined) {
      const lease = this.store.get<ResourceLease>('resource-lease:' + edit.resource_id)
      return lease?.state === 'released' && lease.id === edit.resource_id &&
        lease.claims.some(c => c.write && pathsOverlap(path, c.path))
    }
    if (this.active.has(edit.assignment_id) || this.store.cluster.peerPending?.(edit.assignment_id) ||
        unsettledAssignments(this.store).has(edit.assignment_id)) return false
    let retired = false
    for (const key of this.store.keys(exitHoldKey)) {
      const hold = this.store.get<ExitHold>(key)!, id = key.slice(exitHoldKey.length)
      if (id !== edit.assignment_id && !hold.paths.some(scope => pathsOverlap(path, scope))) continue
      if (!retiredExitHold(this.store, hold, id, '')) return false
      if (hold.ticket !== edit.ticket_id || !hold.paths.includes(edit.scope)) continue
      if (id === edit.assignment_id) retired = true
      else {
        // A sharing error may have left the first writer's reservation in place.
        // The failed acquisition proves exit for that exact predecessor as well.
        const attempts: Ticket['assignments'] | undefined = this.store.tickets.get(hold.ticket)?.assignments
        const retry: Ticket['assignments'][number] | undefined = attempts?.at(-1)
        if (attempts?.length === 2 && retry?.id === id && retry.reworkReportId === edit.assignment_id &&
            attempts[0]?.id === edit.assignment_id && retry.resumeThreadId === attempts[0].native?.thread_id) retired = true
      }
    }
    if (retired) return true
    const ticket = this.store.tickets.get(edit.ticket_id)
    const writer = ticket?.assignments.find(a => a.id === edit.assignment_id), n = writer?.native
    if (!ticket?.cluster || !n || n.exit_unknown || n.requests?.some(r => r.state === 'pending') ||
        n.thread_id && (this.peers.busy(ticket.cluster.taskGroupId, n.runtime, n.thread_id) ||
          runtimePool(this.store)?.exitPending(n.runtime, n.thread_id))) return false
    if (writer?.state === 'ended' && n.thread_id && n.turn_id && ['completed', 'failed'].includes(n.state)) return true
    return !!writer && reportedProcessSettled(this.store, ticket, writer)
  }
  /** Unknown exits are never released by dropping the in-memory file coordinator during restart. */
  private retainExit(ticket: Ticket, assignment: string, step: PlanStep, envelope: ExecutionEnvelope, prior_owner?: string) {
    const key = exitHoldKey + assignment
    if (this.store.get(key)) return
    let paths: string[]
    try { paths = this.fileClaims(step, envelope).map(c => c.path) }
    catch { paths = [canonical(envelope.working_directory)] }
    this.store.set<ExitHold>(key, { ticket: ticket.id, paths, resources: step.exclusive_resources ?? [], prior_owner })
  }
  private checkExitHolds(ticket: Ticket, envelope: ExecutionEnvelope) {
    const current = exitStatus(this.store, ticket, envelope)
    if (current) throw new ClusterError(409, current.code, current.reason)
  }
  private fileReady(ticketId: string, assignmentId: string): boolean {
    const ticket = this.current(ticketId, assignmentId)
    if (!ticket?.cluster || this.closed) { resourcesFor(this.store).forget(assignmentId); return true }
    const task = this.store.cluster.groups.get(ticket.cluster.taskGroupId)!, envelope = this.store.cluster.envelopes.get(task.envelope_id!)!
    const latest = ticket.assignments.at(-1)!, source = ticket.assignments.find(a => a.id === latest.resumeSourceId) ?? ticket.assignments.at(-2)
    if (source?.native && this.peers.busy(task.id, source.native.runtime, latest.resumeThreadId)) return false
    if (!availableWorkers(this.capacity(task.id), envelope.max_workers)) return false
    try {
      const step = ticket.cluster.supplement?.step ?? this.store.cluster.plans.get(task.plan_id!)!.steps.find(s => s.id === ticket.cluster!.stepId)!
      const reservation = this.reservation(ticket, task, step, envelope)
      const resource = step.exclusive_resources?.find(key => [...this.active.values()].some(item => item.resources?.includes(key)))
      // Panel reads must never refresh deliveries or authorize execution. Full
      // authorization is repeated by current() before the effect runs.
      const eligible = () => {
        const live = this.store.tickets.get(ticketId), attempt = live?.assignments.at(-1)
        const group = this.store.cluster.groups.get(task.id)
        return !this.closed && !!live && !live.ended && attempt?.id === assignmentId && !attempt.deferred &&
          !!group && !group.deleted_at && !group.paused && group.plan_id === task.plan_id && group.grant_id === task.grant_id &&
          this.effects.pending('launch', assignmentId)
      }
      if (resourcesFor(this.store).ready(reservation, eligible, () => this.store.atomic(() => {
        if (!eligible() || this.active.has(assignmentId)) throw new ClusterError(409, 'resource_stale', '等待已结束。')
        this.engine.deferTaskLaunch(ticketId, assignmentId, { error: new ClusterError(409, 'resource_cancelled', '已撤回本次资源等待，未启动。') })
        this.effects.cancel('launch', assignmentId)
        this.fileWaits.delete(assignmentId)
        this.scratchNames.delete(assignmentId)
      }))) return true
      if (!this.fileWaits.has(assignmentId)) {
        this.fileWaits.add(assignmentId)
        const group = this.store.cluster.groups.get(ticket.cluster.taskGroupId)!
        this.store.cluster.events.add({ task_group_id: group.id, at: new Date().toISOString(), version: group.version, type: 'file.write_waiting',
          data: { ticket_id: ticketId, assignment_id: assignmentId, code: resource ? 'resource_conflict' : 'write_conflict',
            reason: resource ? `独占资源 ${resource} 正在使用，已排队。` : '文件或目录与正在执行的工作项重叠，已排队；未声明写入范围的步骤保守串行。' } })
      }
      return false
    } catch (error) {
      this.refusals.set(assignmentId, error)
      return true // The same effect will record the preflight refusal, without a new execution attempt.
    }
  }
  private async deliver(ticketId: string, assignmentId: string): Promise<void> {
    const ticket = this.current(ticketId, assignmentId)
    if (!ticket?.cluster) return
    // Initial inputs are already part of launch's context. Only steer subsequent inputs into an existing live turn.
    if (!ticket.assignments.at(-1)?.native?.turn_id) return
    const group = this.store.cluster.groups.get(ticket.cluster.taskGroupId)!, steering = taskSteering(this.store)
    const target = steering.view(group.id, group.owner).targets.find(item => item.assignment_id === assignmentId)
    // Start in input order. One slow receipt must not block a later input from reaching this same turn.
    await Promise.all(ticket.undelivered.map(async id => {
      const input = ticket.inputs.find(item => item.id === id)
      if (!input || !('text' in input)) return
      let result = await steering.send(group.id, { target_id: target?.id ?? 'unavailable', text: input.text },
        { actor: group.owner, idempotency_key: `native-input:${assignmentId}:${id}` })
      if (result.state === 'queued') result = await steering.confirmed(result)
      if (!this.current(ticketId, assignmentId)?.undelivered.includes(id)) return
      if (result.state === 'delivered') this.engine.inputsDelivered(ticketId, assignmentId, [id])
      else {
        this.engine.deliveryFailed(ticketId, assignmentId, result.message)
        if (result.state === 'unknown') void steering.lateConfirmation(result).then(late => {
          if (late?.state === 'delivered' && this.current(ticketId, assignmentId)?.undelivered.includes(id))
            this.engine.inputsDelivered(ticketId, assignmentId, [id])
        }).catch(() => { /* No live assignment left to acknowledge. */ })
      }
    }))
  }
  private binding(ticket: Ticket, envelope: ExecutionEnvelope) {
    const binding = ticket.cluster?.supplement?.binding ?? envelope.bindings?.find(binding => binding.step_id === ticket.cluster?.stepId)
    if (!binding || binding.configuration.agent.role !== ticket.cluster?.role) throw new ClusterError(409, 'binding_missing', '执行包缺少已确认的 Agent 配置快照，请重新准备执行范围。')
    return binding.configuration
  }
  private current(ticketId: string, assignmentId: string, onRefusal?: (error: unknown) => void): Ticket | undefined {
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket || ticket.ended || ticket.assignments.at(-1)?.id !== assignmentId || ticket.assignments.at(-1)?.deferred) return
    if (ticket.cluster && this.store.cluster.groups.get(ticket.cluster.taskGroupId)?.paused) return
    try { this.engine.authorizeTicketExecution(ticket); return ticket }
    catch (error) {
      // deferLaunch owns the current-attempt check. Even a revoked grant needs a visible reason.
      onRefusal?.(error)
      return
    }
  }
  private stepContext(ticket: Ticket, assignmentId: string) {
    const group = this.store.cluster.groups.get(ticket.cluster!.taskGroupId)!
    const plan = this.store.cluster.plans.get(group.plan_id!)!
    if (ticket.cluster?.supplement) return { step_id: ticket.cluster.stepId, step_index: plan.steps.length + 1, step_title: ticket.title, attempt: ticket.assignments.findIndex(a => a.id === assignmentId) + 1 }
    const index = plan.steps.findIndex(step => step.id === ticket.cluster!.stepId)
    return { step_id: ticket.cluster!.stepId, step_index: index + 1, step_title: plan.steps[index]!.title,
      attempt: ticket.assignments.findIndex(assignment => assignment.id === assignmentId) + 1 }
  }
  private progress(ticketId: string, assignmentId: string, progress: ProgressBroadcast): false | void {
    const ticket = this.current(ticketId, assignmentId)
    if (!ticket?.cluster || this.closed) return false
    const group = this.store.cluster.groups.get(ticket.cluster.taskGroupId)!
    const configuration = this.binding(ticket, this.store.cluster.envelopes.get(group.envelope_id!)!)
    this.store.cluster.events.add({ task_group_id: group.id, at: new Date().toISOString(), version: group.version,
      type: 'collaboration.progress', data: { ...progress, ...this.stepContext(ticket, assignmentId),
        ticket_id: ticketId, assignment_id: assignmentId, agent_id: configuration.agent.id,
        agent_name: configuration.agent.name, role: ticket.cluster.role } })
  }
  private collaboration(ticketId: string, assignmentId: string, type: 'command' | 'started' | 'reply' | 'question', text: string, state?: string, hostReceipt = false, blocks?: VisualBlock[]): void {
    const ticket = this.current(ticketId, assignmentId)
    if (!ticket?.cluster) return
    const group = this.store.cluster.groups.get(ticket.cluster.taskGroupId)!
    const configuration = this.binding(ticket, this.store.cluster.envelopes.get(group.envelope_id!)!)
    const native = ticket.assignments.at(-1)?.native
    this.store.cluster.events.add({ task_group_id: group.id, at: new Date().toISOString(), version: group.version,
      type: `collaboration.${type}`, data: { ticket_id: ticketId, assignment_id: assignmentId,
        ...this.stepContext(ticket, assignmentId),
        agent_id: configuration.agent.id, agent_name: configuration.agent.name, role: ticket.cluster.role,
        text: this.visible(text), state, ...(blocks ? { blocks } : {}), chat_replies: configuration.agent.chat_replies, ...(type === 'started' || hostReceipt ? { host_receipt: true } : {}),
        ...(type === 'started' && native?.session_action ? { session_action: native.session_action } : {}),
        thread_id: native?.thread_id, turn_id: native?.turn_id, resumption: native?.resumption } })
  }
  private event(ticketId: string, assignmentId: string, type: string, data: Record<string, unknown>): void {
    this.store.atomic(() => {
      // Late approval decisions are evidence only. Never wake or mutate a finished attempt.
      if (type === 'item/autoApprovalReview/completed' && !this.current(ticketId, assignmentId)) {
        const ticket = this.store.tickets.get(ticketId), group = ticket?.cluster && this.store.cluster.groups.get(ticket.cluster.taskGroupId)
        const attempt = ticket?.assignments.find(a => a.id === assignmentId)
        if (ticket?.cluster?.role === 'verifier' && group && !group.deleted_at && attempt?.native?.runtime === 'codex_app_server')
          this.store.cluster.events.add({ task_group_id: group.id, version: group.version, at: new Date().toISOString(),
            type: 'native.' + type, data: { ...this.visible(autoReviewMetadata(data)) as Record<string, unknown>,
              ticket_id: ticketId, assignment_id: assignmentId, step_id: ticket.cluster.stepId } })
        return
      }
      // Terminal tool receipts remain auditable after cancellation revoked the grant.
      const receipt = type === 'native.tool' && ['completed', 'failed', 'cancelled'].includes(String(data.status))
      const ticket = receipt ? this.store.tickets.get(ticketId) : this.current(ticketId, assignmentId), assignment = ticket?.assignments.find(item => item.id === assignmentId)
      if (!ticket?.cluster || !assignment?.native) return
      const started = type === 'session.started' && !assignment.native.thread_id
      assignment.native.last_activity = new Date().toISOString()
      if (type === 'session.started') {
        if (typeof data.thread_id !== 'string' || !data.thread_id.trim() ||
          assignment.resumeThreadId && assignment.resumeThreadId !== data.thread_id) throw new NativeSessionMismatch()
        if (assignment.replacedThread) {
          if (assignment.replacedThread === data.thread_id) throw new NativeSessionMismatch()
          assignment.native.switched ??= { from: assignment.replacedThread, at: new Date().toISOString() }
        }
        assignment.native.thread_id = data.thread_id
        if (!isApiRuntime(assignment.native.runtime)) {
          if (started) {
            assignment.native.session_action = assignment.replacedThread || assignment.freshAfter ? 'switched'
              : !assignment.resumeThreadId ? 'new' : data.resident === true ? 'continued' : 'restored'
            data = { ...data, session_action: assignment.native.session_action }
          } else if (data.process_instance && typeof data.resident === 'boolean') {
            data = { ...data, session_action: data.resident ? 'continued' : 'restored' }
          }
        }
        assignment.native.state = 'running'
        if (!assignment.resumeThreadId && ticket.assignments.length > 1) assignment.native.resumption = 'fresh'
      }
      if (type === 'session.turn' && typeof data.turn_id === 'string' && data.turn_id.trim()) {
        assignment.native.turn_id = data.turn_id
        if (assignment.resumeThreadId && assignment.native.thread_id === assignment.resumeThreadId)
          assignment.native.resumption = 'confirmed'
      }
      if (type === 'serverRequest/resolved') for (const request of assignment.native.requests ?? []) {
        if (request.state === 'pending' && request.params.native_request_id === String(data.requestId)) {
          request.state = 'expired'; this.requests.get(request.id)?.resolve(undefined); this.requests.delete(request.id)
        }
      }
      this.store.tickets.save(ticket)
      // A host receipt follows actual runtime startup; it is not a model-generated acknowledgement.
      if (started)
        this.collaboration(ticketId, assignmentId, 'started', JSON.stringify({ type, ...data }, null, 2))
      if (isAutoReview(type) || ['item/started', 'item/completed', 'session.started', 'session.turn', 'session.permissions', 'session.diagnostic', 'native.tool', 'native.result', 'permission.rejected'].includes(type)) {
        const group = this.store.cluster.groups.get(ticket.cluster.taskGroupId)!
        // Preserve full edit hints for the in-memory file monitor only. ACP
        // payloads can include file bodies, command output and model arguments.
        const publicData = type === 'native.tool' && assignment.native.runtime === 'antigravity_cli' && 'sessionUpdate' in data
          ? Object.fromEntries(['toolCallId', 'name', 'server', 'sessionUpdate', 'kind', 'status', 'result_type', 'thread_id', 'turn_id']
            .filter(key => typeof data[key] === 'string').map(key => [key, data[key]]))
          : type === 'session.diagnostic' ? sessionDiagnostic(data) : isAutoReview(type) ? autoReviewMetadata(data) : data
        const safe = this.visible(publicData) as Record<string, unknown>
        // Full reasoning and host/account configuration are deliberately not copied to the public task record.
        if ((data.item as { type?: string } | undefined)?.type === 'reasoning') return
        this.store.cluster.events.add({ task_group_id: group.id, at: new Date().toISOString(), version: group.version, type: `native.${type}`,
          data: { ...safe, ticket_id: ticketId, assignment_id: assignmentId, step_id: ticket.cluster.stepId,
            ...(['session.started', 'session.turn'].includes(type) ? { resumption: assignment.native.resumption } : {}) } })
      }
    })
  }
  private async request(ticketId: string, assignmentId: string, method: string, params: Record<string, unknown>, execution: AbortSignal, activeDirectory: string): Promise<unknown> {
    const current = () => this.current(ticketId, assignmentId)
    execution.throwIfAborted()
    if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/tool/requestUserInput', 'item/permissions/requestApproval'].includes(method))
      throw new Error('此原生请求类型尚未接入，未自动批准。')
    const ticket = current()
    if (!ticket) throw new Error('执行授权已失效。')
    // A legacy native approval request cannot claim a child lease. Only the scoped adapter path can reserve one.
    if (method !== 'item/tool/requestUserInput' && [params.tool, params.tool_name].some(workerDelegationTool))
      return method === 'item/permissions/requestApproval' ? { permissions: {}, scope: 'turn' } : { decision: 'decline' }
    const group = this.store.cluster.groups.get(ticket.cluster!.taskGroupId)!, envelope = this.store.cluster.envelopes.get(group.envelope_id!)!
    const mode = envelope.permission_mode
    const review = method === 'item/tool/requestUserInput' ? undefined : scopeReview(
      envelope.environment?.kind === 'docker' ? undefined : activeDirectory, method, params, mode ?? 'ask', envelope.network_access === true)
    if (review?.scope === 'network') return nativeApproval(method, params, true)
    const guardedRead = method === 'item/commandExecution/requestApproval' && params.guarded_read === true &&
      params.harnessTool === true && typeof params.native_request_id === 'string' && !params.escalation &&
      !params.permissions && !params.additionalPermissions && !params.command && !params.grantRoot &&
      (params.kind === 'read' && params.tool === 'Read' || params.kind === 'search' && ['Glob', 'Grep'].includes(String(params.tool))) &&
      this.binding(ticket, envelope).agent.runtime === 'claude_cli'
    if (envelope.tools.includes('native-read-only') && independentVerification(ticket.cluster?.supplement?.step ?? this.store.cluster.plans.get(group.plan_id!)?.steps.find(step => step.id === ticket.cluster?.stepId)) && method !== 'item/tool/requestUserInput' && !guardedRead)
      return method === 'item/permissions/requestApproval' ? { permissions: {}, scope: 'turn' } : { decision: 'decline' }
    // Accepting an App Server command can leave the sandbox. A project-wide
    // auto decision cannot establish that the command respects a step's narrower
    // paths. Only the owner may authorize this particular command, never a root.
    if (params.escalation === true && params.tool === 'codex_command' && this.binding(ticket, envelope).agent.runtime === 'codex_app_server') {
      const step = this.store.cluster.plans.get(group.plan_id!)?.steps.find(s => s.id === ticket.cluster?.stepId)
      const active = ticket.assignments.at(-1)?.native
      const eligible = mode && envelope.workspace_access === 'direct' && envelope.network_access &&
        envelope.environment?.kind !== 'docker' && step && step.role !== 'verifier' && !ticket.cluster?.supplement &&
        writePaths(step, envelope.tools.includes('native-read-only')).length && method === 'item/commandExecution/requestApproval' &&
        active?.thread_id && active.thread_id === params.threadId && active.turn_id && active.turn_id === params.turnId &&
        params.harnessTool === true && params.kind === 'execute' &&
        typeof params.native_request_id === 'string' && typeof params.itemId === 'string' && params.itemId.trim() &&
        (params.availableDecisions == null || Array.isArray(params.availableDecisions) && params.availableDecisions.includes('accept')) &&
        typeof params.cwd === 'string' && isAbsolute(params.cwd) && this.visible(params.cwd) === params.cwd &&
        typeof params.command === 'string' && params.command.trim() && this.visible(params.command) === params.command &&
        !params.additionalPermissions && !params.permissions && !params.grantRoot
      if (!eligible) return nativeApproval(method, params, false)
      const decision = { decision: 'ask', scope: 'unknown', risk: 'unknown',
        reason: '这条命令请求在当前沙箱外运行，可能访问工单写入范围以外的文件。请核对命令和工作目录，本次决定仅适用于这一条命令。' }
      if (mode === 'auto') this.store.cluster.events.add({ task_group_id: group.id, at: new Date().toISOString(), version: group.version,
        type: 'permission.reviewed', data: { ticket_id: ticketId, assignment_id: assignmentId, mode, method, action_hash: digest(params), ...decision } })
      return this.askOwner(ticketId, assignmentId, method, { ...params, review: decision }, execution)
    }
    // A workflow's approval mode never grants a second filesystem root or relaxes an offline policy.
    if (this.builtin && method !== 'item/tool/requestUserInput') {
      if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' }
      if (params.additionalPermissions || !envelope.network_access && (params.networkApprovalContext || params.kind === 'fetch'))
        return { decision: 'decline' }
      const step = ticket.cluster?.supplement?.step ?? this.store.cluster.plans.get(group.plan_id!)?.steps.find(s => s.id === ticket.cluster?.stepId)
      const writable = step && needsWorkspace([step], envelope.tools.includes('native-read-only'))
      if (!step || !writable && !['read', 'search', 'think'].includes(String(params.kind))) return { decision: 'decline' }
      if (params.escalation === true) {
        const runtime = this.binding(ticket, envelope).agent.runtime
        const shell = method === 'item/commandExecution/requestApproval' && (runtime === 'dsh' || isApiRuntime(runtime)) &&
          ['pwsh', 'bash', 'run_command'].includes(String(params.tool))
        // DSH commands still run under the same ACL after a one-shot approval.
        // A Codex escalation can leave the sandbox and must not write Git metadata.
        if (!writable || !privateWorkspaceAccess(envelope) ||
            !envelope.network_access || envelope.environment?.kind === 'docker' || params.harnessTool !== true ||
            !shell) return { decision: 'decline' }
      }
    }
    // Legacy grants retain their original boundary; a new policy cannot retroactively expand them.
    if (!mode && method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' }
    if (!mode && params.additionalPermissions) return { decision: 'decline' }
    if (!mode && params.networkApprovalContext && !envelope.network_access) return { decision: 'decline' }
    for (const value of [params.cwd, params.grantRoot]) if (!mode && typeof value === 'string') {
      const container = envelope.environment?.kind === 'docker' ? envelope.environment : undefined
      const path = container ? posix.relative(container.directory, value) : relative(envelope.working_directory, value)
      if (path.startsWith('..') || (container ? posix.isAbsolute(path) : isAbsolute(path))) return { decision: 'decline' }
    }
    if (review?.decision === 'approve' && mode === 'full') {
      this.store.cluster.events.add({ task_group_id: group.id, at: new Date().toISOString(), version: group.version,
        type: 'permission.approved', data: { mode, ticket_id: ticketId, assignment_id: assignmentId, method, action_hash: digest(params) } })
      return nativeApproval(method, params, true)
    }
    if (review && mode === 'auto') {
      execution.throwIfAborted()
      if (!current()) throw new Error('权限审查期间执行授权已失效。')
      this.store.cluster.events.add({ task_group_id: group.id, at: new Date().toISOString(), version: group.version, type: 'permission.reviewed',
        data: { ticket_id: ticketId, assignment_id: assignmentId, mode, method, action_hash: digest(params),
          ...review, reason: this.visible(review.reason) } })
      if (review.decision === 'approve') return nativeApproval(method, params, true)
      params = { ...params, review }
    }
    return this.askOwner(ticketId, assignmentId, method, params, execution)
  }
  /** The guarded AGY read callback enters here directly. It is never available as a native RPC. */
  private async askOwner(ticketId: string, assignmentId: string, method: string, params: Record<string, unknown>, execution: AbortSignal) {
    execution.throwIfAborted()
    const ticket = this.current(ticketId, assignmentId)
    if (!ticket) throw new Error('执行授权已失效。')
    const visible = this.visible(params, method === 'item/tool/requestUserInput' ? 64 : 50) as Record<string, unknown>
    const ownerQuestions = method === 'item/tool/requestUserInput' && params.owner_required === true
      ? UserQuestionsSchema.parse(visible.questions) : undefined
    const request: NativeRequest = { id: randomUUID(), ticket_id: ticketId, assignment_id: assignmentId, method,
      params: visible,
      state: 'pending', created_at: new Date().toISOString(),
      ...ownerQuestions ? { communication: { state: 'ready' as const, reply: '请直接回答执行员的问题。回答不会改变操作权限。',
        questions: ownerQuestions.map(({ id, question }) => ({ id, question })) } }
        : method === 'item/tool/requestUserInput' ? { communication: { state: 'pending' as const } } : {} }
    const response = Promise.withResolvers<unknown>()
    this.store.atomic(() => {
      const fresh = this.current(ticketId, assignmentId)
      if (!fresh) throw new Error('执行授权已失效。')
      fresh.assignments.at(-1)!.native!.requests = [...fresh.assignments.at(-1)!.native!.requests ?? [], request]
      this.store.tickets.save(fresh)
      this.event(ticketId, assignmentId, 'native.tool', { request_id: request.id, method })
      if (request.communication) {
        const questions = Array.isArray(request.params.questions) ? request.params.questions : []
        const text = questions.flatMap(item => item && typeof item === 'object' && typeof item.question === 'string' ? [item.question] : []).join('\n\n')
        if (text) this.collaboration(ticketId, assignmentId, 'question', text)
      }
      if (request.communication?.state === 'pending') this.effects.enqueue('communication', request.id, { ticketId, assignmentId, requestId: request.id })
    })
    this.requests.set(request.id, { taskId: ticket.cluster!.taskGroupId, resolve: response.resolve, reject: response.reject })
    // API tools await this promise directly. Waiting for adapter shutdown to expire
    // approvals would leave the tool and the assignment waiting on each other.
    const expire = () => this.expire(ticketId, assignmentId, request.id)
    execution.addEventListener('abort', expire, { once: true })
    try {
      if (execution.aborted) expire()
      return await response.promise
    } finally { execution.removeEventListener('abort', expire) }
  }
  isRequestLive(requestId: string): boolean { return this.requests.has(requestId) }
  retryRelay(taskId: string, requestId: string, input: unknown, identity: CommandIdentity) {
    const request = z.object({ expected_version: z.number().int().positive() }).strict().parse(input)
    return this.store.atomic(() => {
      const group = this.engine.taskGroup(taskId, identity.actor, false).task
      if (!identity.idempotency_key) throw new ClusterError(400, 'idempotency_key_required', '请提供幂等键。')
      for (const ticketId of group.ticket_ids) {
        const ticket = this.store.tickets.get(ticketId)!, assignment = ticket.assignments.at(-1)
        const item = assignment?.native?.requests?.find(r => r.id === requestId)
        if (!item || !assignment) continue
        if (item.relay_retry_key === identity.idempotency_key) return { queued: requestId }
        if (request.expected_version !== group.version) throw new ClusterError(409, 'version_conflict', '任务版本已变化，请刷新。')
        if (item.method !== 'item/tool/requestUserInput' || item.state !== 'pending' || item.communication?.state !== 'failed' ||
            item.ticket_id !== ticketId || item.assignment_id !== assignment.id || item.relay_retry_key ||
            item.relay_original_hash !== digest(item.params.questions) || !this.isRequestLive(item.id) || !this.current(ticketId, assignment.id)) break
        item.relay_retry_key = identity.idempotency_key
        delete item.relay_original_hash
        item.communication = { state: 'pending' }
        this.store.tickets.save(ticket)
        this.effects.enqueue('communication', item.id, { ticketId, assignmentId: assignment.id, requestId, reconsider: 1 })
        return { queued: requestId }
      }
      throw new ClusterError(409, 'request_expired', '原提问已失效、已重试或无法核对。')
    })
  }
  liveRequestTasks() { return new Set([...this.requests.values()].map(request => request.taskId)) }
  respond(taskId: string, requestId: string, input: unknown, identity: CommandIdentity): { answered: string } {
    return this.respondAs(taskId, requestId, input, identity, false)
  }
  answerWorkerQuestions(taskId: string, requestId: string, expected_version: number, answers: Record<string, string[]>, identity: CommandIdentity) {
    return this.respondAs(taskId, requestId, { expected_version, decision: 'approve', answers }, identity, true)
  }
  private respondAs(taskId: string, requestId: string, input: unknown, identity: CommandIdentity, internal: boolean): { answered: string } {
    const request = RESPONSE.parse(input)
    return this.store.atomic(() => {
      const group = this.engine.taskGroup(taskId, identity.actor).task
      if (!identity.idempotency_key) throw new ClusterError(400, 'idempotency_key_required', '请提供幂等键。')
      for (const ticketId of group.ticket_ids) {
        const ticket = this.store.tickets.get(ticketId)!, assignment = ticket.assignments.at(-1)
        const pending = assignment?.native?.requests?.find(item => item.id === requestId)
        if (!pending) continue
        const hash = digest(internal ? { actor: 'orchestrator', request } : request)
        if (pending.response_key === identity.idempotency_key && pending.response_hash === hash) return { answered: requestId }
        if (group.version !== request.expected_version) throw new ClusterError(409, 'version_conflict', '任务版本已变化，请刷新。')
        if (!this.current(ticket.id, assignment!.id) || pending.state !== 'pending' || !this.requests.has(requestId))
          throw new ClusterError(409, 'request_expired', '原生请求已结束或失效，不能再次回应。')
        if (internal && (pending.method !== 'item/tool/requestUserInput' || pending.params.owner_required === true || pending.communication?.state !== 'pending' || pending.relay_retry_key ||
          pending.assignment_id !== assignment!.id || pending.ticket_id !== ticketId))
          throw new ClusterError(409, 'request_expired', '总控只能代答尚未转交用户的技术提问。')
        const original = pending.communication?.state === 'failed' && !!pending.relay_original_hash &&
          pending.relay_original_hash === digest(pending.params.questions)
        if (!internal && pending.method === 'item/tool/requestUserInput' && request.decision === 'approve' && pending.communication?.state !== 'ready' && !original)
          throw new ClusterError(409, 'master_review_required', '问题尚未由总控整理，请等待总控处理。')
        if (pending.method === 'item/tool/requestUserInput' && request.decision === 'approve') {
          const questions = internal || original ? z.array(z.object({ id: z.string().min(1), question: z.string().min(1) })).min(1).parse(pending.params.questions) : pending.communication!.questions!
          const ids = questions.map(item => item.id), answers = checkedAnswers(pending.params.questions, request.answers ?? {})
          if (internal && (new Set(ids).size !== ids.length || questions.some(q =>
            !/命令|路径|文件|目录|字段|接口|规范|测试|command|path|file|field|interface|convention|test/i.test(q.question) ||
            /授权|允许|批准|确认|凭据|密码|密钥|业务|风险|发布|删除|扩权|登录|偏好|需求|approve|permission|credential|password|confirm|publish|delete|secret|token/i.test(q.question))))
            throw new ClusterError(409, 'user_required', '该批问题需要交由用户决定。')
          if (!answers || new Set(ids).size !== ids.length || Object.keys(answers).length !== ids.length ||
            ids.some(id => !Object.hasOwn(answers, id) || (internal && !answers[id]?.length)))
            throw new ClusterError(400, 'invalid_answers', '请完整回答总控转达的问题。')
          request.answers = answers
        }
        pending.answered_by = internal ? 'orchestrator' : 'user'
        pending.state = 'answered'; pending.response_key = identity.idempotency_key; pending.response_hash = hash; this.store.tickets.save(ticket)
        if (internal) {
          this.store.cluster.events.add({ task_group_id: taskId, at: new Date().toISOString(), version: group.version,
            type: 'worker.questions_answered', data: { actor: 'orchestrator', ticket_id: ticketId, assignment_id: assignment!.id, request_id: requestId } })
          new TaskMemory(this.store).record(taskId, { scope: ticketId, key: 'native-answer:' + requestId, kind: 'worker.answer',
            actor: 'orchestrator', trust: 'context', content: JSON.stringify(this.visible(request.answers)) })
        } else if (pending.method === 'item/tool/requestUserInput') new TaskMemory(this.store).record(taskId, { scope: '',
          key: 'native-answer:' + requestId, kind: 'user.answer', actor: identity.actor, trust: 'user',
          content: request.decision === 'approve' ? JSON.stringify(request.answers ?? {}) :
            pending.params.owner_required === true ? '用户取消回答执行员的问题。' : '用户取消回答总控转达的问题。' })
        if (!internal && pending.method !== 'item/tool/requestUserInput')
          this.store.cluster.events.add({ task_group_id: taskId, at: new Date().toISOString(), version: group.version,
            type: 'permission.owner_decided', data: { ticket_id: ticketId, assignment_id: assignment!.id, request_id: requestId,
              method: pending.method, decision_source: 'owner', decision: request.decision } })
        const reply = pending.method === 'item/tool/requestUserInput'
          ? { answers: Object.fromEntries(Object.entries(request.decision === 'approve' ? request.answers ?? {} : {}).map(([id, answers]) => [id, { answers }])) }
          : nativeApproval(pending.method, pending.params, request.decision === 'approve')
        const waiting = this.requests.get(requestId)!
        this.store.afterCommit(() => { this.requests.delete(requestId); waiting.resolve(reply) })
        return { answered: requestId }
      }
      throw new ClusterError(404, 'request_missing', '原生请求不存在。')
    })
  }
  private expire(ticketId: string, assignmentId: string, requestId?: string): void {
    this.store.atomic(() => {
      const ticket = this.store.tickets.get(ticketId), assignment = ticket?.assignments.find(item => item.id === assignmentId)
      if (!ticket || !assignment?.native) return
      for (const request of assignment.native.requests ?? []) if (request.state === 'pending' && (!requestId || request.id === requestId)) {
        request.state = 'expired'; this.requests.get(request.id)?.reject(new Error('原生请求已失效。')); this.requests.delete(request.id)
      }
      this.store.tickets.save(ticket)
    })
  }
  private reviewEditor(ticket: Ticket, envelope: ExecutionEnvelope, manual: boolean) {
    const group = this.store.cluster.groups.get(envelope.task_group_id)
    const plan = group?.plan_id && this.store.cluster.plans.get(group.plan_id)
    const step = plan && plan.steps.find(s => s.id === ticket.cluster?.stepId)
    if (!group || !step || ticket.cluster?.taskGroupId !== group.id || !group.ticket_ids.includes(ticket.id) ||
      group.envelope_id !== envelope.id || ticket.ended || ticket.cluster.supplement || independentVerification(step) ||
      ticket.assignments.some(a => this.active.has(a.id) || a.native?.exit_unknown || a.native?.requests?.some(r => r.state === 'pending')))
      throw new ClusterError(409, 'working_version_conflict', '工作项或历史进程状态不允许接续。')
    const inputs = new TaskDelivery(this.store, () => '').inputs(group.id, step)
    return reviewContinuation(this.store, ticket, envelope, step, inputs, id => this.recovery(id), manual)
  }
  recovery(assignmentId: string): NativeRecovery | undefined {
    const row = this.store.get<NativeRecovery & { proof?: RecoveryProof; workspaceId?: string; pause?: ReturnType<typeof pausedDraft> }>('native-recovery:' + assignmentId)
    if (!row) return
    const { proof, workspaceId, pause, ...audit } = row
    const evidence = pause ?? proof
    let scope = evidence && this.store.cluster.envelopes.get(evidence.envelope_id)
    if (scope?.workspace_mode === 'isolated' && audit.side_effects === 'local_verifiable') {
      try {
        const w = loadWorkspace(this.store, workspaceId!)
        const group = this.store.cluster.groups.get(scope.task_group_id)
        if (!group || group.owner !== w.owner || group.project_id !== w.projectId || w.authorization !== scope.hash ||
            w.key !== assignmentId || !['stopped', 'conflict', 'frozen'].includes(w.state)) throw Error('unconfirmed')
        checkAttempt({ work: w, actor: '', verifier: false })
        if (pause) {
          if (w.state !== 'stopped' || pause.source !== assignmentId || w.sealed) throw Error('unconfirmed')
          assertWorkspaceDraft(w, pause.draft)
        }
        scope = { ...scope, working_directory: w.directory }
      } catch { scope = undefined }
    }
    if (audit.side_effects === 'local_verifiable' &&
        (pause ? scope?.workspace_mode !== 'isolated' : !proof || !unchangedProof(proof, scope)))
      audit.side_effects = 'external_or_unknown'
    return audit
  }
  /** Separate permission to start a new operation from eligibility to retry an interrupted one. */
  private canReplaceUnsent(ticket: Ticket, fresh: boolean): boolean {
    const last = ticket.assignments.at(-1), native = last?.native
    if (!ticket.cluster || ticket.ended || !last || this.active.has(last.id)) return false
    const group = this.store.cluster.groups.get(ticket.cluster.taskGroupId)
    const plan = group?.plan_id ? this.store.cluster.plans.get(group.plan_id) : undefined
    const envelope = group?.envelope_id ? this.store.cluster.envelopes.get(group.envelope_id) : undefined
    const step = plan?.steps.find(s => s.id === ticket.cluster!.stepId)
    if (!group || !plan || !step || !envelope || group.deleted_at || ticket.cluster.supplement) return false
    const origin = ticketPlan(plan, ticket, key => this.store.cluster.plans.get(key))
    if (!origin) return false
    // The host can pause before writing a native marker. A later revision must not hide an unresolved source operation.
    if (!native) {
      if (ticket.assignments.length !== 1 || last.state !== 'pending' || !last.deferred || last.startedAt ||
          last.deliveredAt || last.idleAt || last.endedAt || last.report || last.input_snapshot || last.input_artifact_ids ||
          last.input_reports || last.resumeThreadId || last.resumeSourceId || last.freshAfter || last.replacedThread ||
          this.store.get('native-recovery:' + last.id) || this.store.get(exitHoldKey + last.id) ||
          this.store.get('native-peer-pending:' + last.id)) return false
      const id = origin.prior_tickets?.[step.id]
      if (!id) return true
      const prior = this.store.tickets.get(id), source = prior?.assignments.at(-1)
      if (!prior || !sameWorkItem(origin, step.id, prior, key => this.store.cluster.plans.get(key))) return false
      if (!source) return true
      const original = source.native
      if (source.state !== 'ended' || !original || original.exit_unknown || original.late_receipt ||
          original.requests?.some(r => r.state === 'pending') || this.active.has(source.id) ||
          this.store.get(exitHoldKey + source.id) || this.store.get('native-peer-pending:' + source.id)) return false
      if (original.state === 'completed') return true
      // An unsent revision can sit between a returned business failure and a new owner-approved
      // operation. The old report is evidence of a finished turn, never a retry or delivery receipt.
      if (!fresh || !group.blocked_items?.some(b => b.kind === 'preflight' && b.ticket_id === ticket.id &&
          b.assignment_id === last.id && b.step_id === step.id && b.diagnostic?.code === 'native_binding_changed') ||
          !replacedReport(this.store, origin, prior) || !executionPlan(this.store.cluster, prior, source) || !original.thread_id ||
          runtimePool(this.store)?.exitPending(original.runtime, original.thread_id)) return false
      const receipt = this.store.get<NativeRecovery>('native-recovery:' + source.id)
      const children = unsettledAssignments(this.store)
      return receipt?.worker_report === true && receipt.submission === 'accepted' &&
        !children.has(source.id) && !children.has(last.id) && reportedProcessSettled(this.store, prior, source, last)
    }
    if (!last.resumeThreadId || native.state !== 'interrupted' ||
        native.resumption !== 'unconfirmed' || native.thread_id || native.turn_id || native.late_receipt ||
        native.exit_unknown || native.requests?.length) return false
    const load = this.recovery(last.id), tools = load?.audit
    if (load?.submission !== 'not_sent' || !load.tool_records_complete || load.side_effects !== 'none' ||
        !tools || tools.readonly !== 0 || tools.local !== 0 || tools.pending !== 0 || tools.unknown !== 0 || tools.verified_files !== 0 ||
        !load.session_unavailable && (load.error_class !== 'unknown' ||
          load.binding_refusal && !['missing', 'incomplete'].includes(load.binding_refusal))) return false
    // Older host preflights have no binding_refusal field. Require the same correlated attempt and safe original report.
    const prior = ticket.assignments.length === 1 && priorWorker(this.store, group, plan, envelope, step, origin)
    const source = prior ? prior.attempt : ticket.assignments.at(-2)
    const returned = source && (prior || last.reworkReportId === source.id) &&
      reportedBlock(prior ? prior.ticket : ticket, id => this.recovery(id), prior ? undefined : ticket.assignments.length - 2)
    return !!source && (last.resumeSourceId ? last.resumeSourceId === source.id : !!last.reworkFeedback) &&
      source.state === 'ended' && !!source.native &&
      (source.report?.state === 'ready' && source.native.state === 'completed' || !!returned && returned.assignment === source.id) &&
      source.native.thread_id === last.resumeThreadId && !!source.native.turn_id?.trim() &&
      source.native.configuration_hash === native.configuration_hash && source.native.runtime === native.runtime &&
      !source.native.exit_unknown && !source.native.requests?.some(r => r.state === 'pending') &&
      !this.active.has(source.id) && !this.store.get('native-peer-pending:' + source.id)
  }
  private recoveryFiles(ticket: Ticket, envelope: ExecutionEnvelope) {
    for (let i = ticket.assignments.length - 2; i >= 0; i--) {
      const previous = ticket.assignments[i]!
      if (previous.report?.state === 'ready') break
      const prior = this.store.get<NativeRecovery & { proof?: RecoveryProof }>('native-recovery:' + previous.id)
      if (prior?.side_effects === 'local_verifiable') {
        if (!prior.proof || !unchangedProof(prior.proof, envelope))
          throw new ClusterError(409, 'unsafe_replay', '原会话的文件核验依据已变化。')
        return prior.proof.files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }))
      }
      if (!previous.resumeThreadId && !previous.freshAfter) break
    }
    return []
  }
  private verifierIdle(taskId: string, id: string, runtime: RuntimeId, thread: string) {
    return !this.active.has(id) && !this.publishing.has(id) && !this.store.get(exitHoldKey + id) &&
      !this.store.get('native-peer-pending:' + id) && !runtimePool(this.store)?.exitPending(runtime, thread) &&
      !this.peers.busy(taskId, runtime, thread)
  }
  /** Validate before a receipt reaches native history or an interactive steering handle. */
  private branchAdapter(adapter: Reasoner, runtime: RuntimeId, ticketId: string, assignmentId: string, verifierTicket?: string): Reasoner {
    const claim = (thread: unknown, resumed = false) => {
      if (!thread || typeof thread !== 'string' || !thread.trim() || this.store.get(childThreadKey(runtime, thread))) throw new NativeSessionMismatch()
      const active = this.active.get(assignmentId), key = JSON.stringify([runtime, thread])
      if (!active || active.thread === key) return
      if ([...this.active.values()].some(other => other !== active && (other.thread === key || other.reservedThread === key)))
        throw new NativeSessionMismatch()
      // A provider may return a stale ID even for a fresh request. Include retired tickets, before turn/start.
      const current = this.store.tickets.get(ticketId)
      const allowed = resumed ? current?.cluster?.stepId : undefined
      const collisions = this.store.db.prepare(`SELECT DISTINCT t.id FROM ticket t, json_each(t.value, '$.assignments') a
        WHERE t.value ->> '$.cluster.taskGroupId'=? AND t.id<>?
        AND t.value ->> '$.cluster.stepId' IS NOT ? AND t.id IS NOT ?
        AND a.value ->> '$.native.runtime'=? AND a.value ->> '$.native.thread_id'=?`)
        .all(active.taskId, ticketId, allowed ?? null, resumed ? verifierTicket ?? null : null, runtime, thread)
      // A later rework can return to the same verifier after a supplemental turn.
      // Any cross-ticket exception must trace back through host-recorded revisions of this verifier.
      const history = new Map<string, Ticket>()
      if (resumed && collisions.length) {
        let origin = verifierTicket ? this.store.tickets.get(verifierTicket) : current
        const step = origin?.cluster?.stepId
        const links = this.store.cluster.deliveries.get(active.taskId)?.previous_tickets
        while (origin?.cluster?.role === 'verifier' && !origin.cluster.supplement && origin.cluster.taskGroupId === active.taskId &&
            origin.cluster.stepId === step && !history.has(origin.id)) {
          history.set(origin.id, origin)
          const previous: string | undefined = links?.[origin.id]
          origin = previous ? this.store.tickets.get(previous) : undefined
        }
      }
      for (const row of collisions) {
        const other = this.store.tickets.get(String(row.id)), round = other?.cluster?.supplement?.round
        if (other?.ended && history.has(other.id)) continue
        const origin = round && history.get(round.ticket_id)
        const first = other?.assignments[0]
        if (!origin || !round || !other?.ended || round.step_id !== origin.cluster?.stepId ||
            first?.resumeSourceId !== round.assignment_id || first.resumeThreadId !== thread ||
            !origin.assignments.some(a => a.id === round.assignment_id && a.native?.runtime === runtime && a.native.thread_id === thread) ||
            other.assignments.some(a => a.native?.exit_unknown || a.native?.requests?.some(r => r.state === 'pending') ||
              this.active.has(a.id) || this.store.get(exitHoldKey + a.id) || this.store.get('native-peer-pending:' + a.id)))
          throw new NativeSessionMismatch()
      }
      active.thread = key
    }
    return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities, async run(...args) {
      const session = args[5], observe = args[6]
      let expected = session?.resumed_thread, turn: string | undefined
      const bind = (thread: unknown) => {
        if (expected && expected !== thread) throw new NativeSessionMismatch()
        claim(thread)
        expected = thread as string
      }
      if (expected) claim(expected, true)
      if (session) args[5] = { ...session, event(type, data, source) {
        if (!args[3].aborted) {
          if (type === 'session.started') bind(data.thread_id)
          if (type === 'session.turn' && typeof data.turn_id === 'string') turn = data.turn_id
        }
        session.event(type, data, source)
      } }
      if (observe) args[6] = live => {
        if (live && !args[3].aborted) {
          bind(live.thread_id)
          if (!live.turn_id?.trim() || turn && (runtime === 'codex_app_server' || runtime === 'antigravity_cli') &&
              turn !== live.turn_id) throw new NativeSessionMismatch()
        }
        observe(live)
      }
      const result = await adapter.run(...args)
      if (!args[3].aborted) bind(result.thread_id)
      return result
    } }
  }
  private async launch(ticketId: string, assignmentId: string): Promise<void> {
    if (this.closed) throw new Later()
    const defer = (error: unknown) => {
      this.fileWaits.delete(assignmentId)
      this.scratchNames.delete(assignmentId)
      resourcesFor(this.store).forget(assignmentId)
      this.engine.deferTaskLaunch(ticketId, assignmentId, { error })
    }
    if (this.refusals.has(assignmentId)) {
      const error = this.refusals.get(assignmentId)
      this.refusals.delete(assignmentId)
      return defer(error)
    }
    const ticket = this.current(ticketId, assignmentId, defer), assignment = ticket?.assignments.at(-1)
    if (!ticket?.cluster || !assignment || assignment.state !== 'pending') return
    const group = this.store.cluster.groups.get(ticket.cluster.taskGroupId)!, approved = this.store.cluster.envelopes.get(group.envelope_id!)!
    let envelope = approved
    let isolation: IsolatedAttempt | undefined
    if (!availableWorkers(this.capacity(group.id), envelope.max_workers)) throw new Later()
    // A persisted starting/running marker means the previous request may have had side effects. Never replay it.
    if (assignment.native) { this.block(ticketId, assignmentId, '上次原生调用结果待核对，没有自动重发；请明确恢复。'); return }
    const plan = this.store.cluster.plans.get(group.plan_id!)!, step = ticket.cluster.supplement?.step ?? plan.steps.find(step => step.id === ticket.cluster!.stepId)!
    const origin = ticketPlan(plan, ticket, id => this.store.cluster.plans.get(id))
    if (!origin) return defer(new ClusterError(409, 'native_binding_changed', '无法确认原工单的会话指令，请核对修订来源。'))
    const predecessor = ticket.assignments.length === 1 && !assignment.resumeThreadId && !assignment.freshAfter &&
      !ticket.cluster.supplement && origin.prior_tickets?.[step.id]
    const action = origin.changes?.actions?.find(item => item.step_id === step.id)
    const strict = (assignment.reworkSession ?? action?.session) === 'resume'
    const sourceTicket = predecessor ? this.store.tickets.get(predecessor) : undefined
    const sourceAttempt = sourceTicket?.assignments.at(-1)
    const reviewed = origin.restart_review?.find(r => r.step_id === step.id)?.exit_hold
    const held = reviewed && this.store.get<ExitHold>(exitHoldKey + reviewed.assignment_id)
    const retired = reviewed && held?.ticket === reviewed.ticket_id &&
      group.reconciled_exits?.[reviewed.assignment_id]?.plan_id === origin.id &&
      retiredExitHold(this.store, held, reviewed.assignment_id, group.id)
    const excluded = reviewed && this.store.tickets.get(reviewed.ticket_id)?.assignments.at(-1)?.resumeThreadId
    const prior = predecessor && priorWorker(this.store, group, plan, envelope, step, origin)
    if (prior) {
      assignment.resumeSourceId = prior.attempt.id
      assignment.resumeThreadId = prior.binding.native.thread_id
    }
    const earlier = ticket.assignments.slice(0, -1)
    if (sourceAttempt) earlier.push(sourceAttempt)
    const unsafeHistory = reviewed && (!retired || !excluded) ||
      sourceAttempt?.native?.exit_unknown && (action?.session !== 'new' || reviewed?.assignment_id !== sourceAttempt.id) ||
      sourceAttempt?.native?.requests?.some(r => r.state === 'pending') ||
      earlier.some(a => this.store.get('native-peer-pending:' + a.id))
    const config = this.binding(ticket, envelope)
    const unsupported = config.agent.runtime === 'claude_cli'
    const round = ticket.cluster.supplement?.round
    const newReview = !!round && !earlier.length && !assignment.resumeThreadId && !assignment.freshAfter
    const resumedReview = !!round && !!assignment.resumeThreadId && earlier[0]?.resumeSourceId === round.assignment_id
    const verifier = newReview || resumedReview ? verificationResumeSource(this.store, group, ticket) : undefined
    if (resumedReview && (!verifier || verifier.native?.thread_id !== assignment.resumeThreadId))
      return defer(new ClusterError(409, 'native_binding_changed', '原验收线程与补验所用的会话不一致，未恢复。'))
    if (verifier?.native?.thread_id) {
      const thread = verifier.native.thread_id
      if (this.peers.busy(group.id, config.agent.runtime, thread) || this.publishing.has(verifier.id)) throw new Later()
      if (!this.verifierIdle(group.id, verifier.id, config.agent.runtime, thread))
        return defer(new ClusterError(409, 'native_binding_changed', '原验收会话仍有未核实的操作，未发送。'))
      if (newReview) {
        assignment.resumeSourceId = verifier.id
        assignment.resumeThreadId = thread
      }
    }
    const previous = sourceAttempt?.native?.execution
    const oldMember = previous && this.store.cluster.envelopes.get(previous.envelope_id)?.bindings
      ?.find(row => row.step_id === step.id)?.configuration.agent.id
    // No implicit downgrade when the same member's runtime, model or configuration has changed.
    const incompatible = sourceAttempt?.native && action?.session !== 'new' && oldMember === config.agent.id &&
      sourceAttempt.native.configuration_hash !== digest(config)
    if (unsafeHistory || incompatible || strict && (!assignment.resumeThreadId || unsupported) ||
        predecessor && action?.session === 'prefer_resume' && !prior && sourceAttempt?.native) {
      const reason = unsafeHistory ? '原工作项或成员答疑的操作终态待核实。'
        : unsupported ? '当前运行时不支持发送前确认原生会话。'
        : !sourceAttempt?.native?.thread_id || !sourceAttempt.native.turn_id ? '原工作项缺少可核对的原生会话或轮次回执。'
        : (sourceTicket && continuationIssue(this.store, group, plan, envelope, step, sourceTicket)) ?? '原会话不符合当前授权，请核对成员配置、工作目录、文件权限和历史可见范围。'
      const message = reason + '已暂停，未创建替代会话。'
      this.store.cluster.events.add({ task_group_id: group.id, at: new Date().toISOString(), version: group.version,
        type: 'native.session.paused', data: { ticket_id: ticketId, assignment_id: assignmentId, step_id: step.id,
          source_ticket_id: predecessor || undefined, plan_id: plan.id, grant_id: group.grant_id, reason: 'incompatible', message } })
      defer(new ClusterError(409, 'native_binding_changed', message))
      return
    }
    if (assignment.resumeThreadId && this.peers.busy(group.id, this.binding(ticket, envelope).agent.runtime, assignment.resumeThreadId))
      throw new Later()
    const stillAuthorized = () => this.current(ticketId, assignmentId, error => {
      const reason = error instanceof ClusterError && error.code === 'workspace_missing' ? '无法访问已批准的工作目录' : '执行条件检查未通过'
      this.block(ticketId, assignmentId, `工作项启动后${reason}，请核对原生会话和文件。没有自动重发。`)
    })
    const resources = resourcesFor(this.store)
    let lease: ResourceLease
    const resumedWorktree = approved.workspace_mode && assignment.resumeThreadId && earlier.at(-1)
    try {
      const request = this.reservation(ticket, group, step, approved)
      const valid = () => !!this.current(ticketId, assignmentId)
      if (approved.workspace_mode) {
        if (!resources.ready(request, valid)) throw new Later()
        resources.forget(assignmentId)
        if (newReview && verifier) {
          isolation = borrowVerification(this.store, group, approved, step, assignmentId, config.agent.id, valid, round?.workspace, verifier)
        } else if (assignment.resumeThreadId) {
          if (!resumedWorktree || predecessor || resumedWorktree.native?.thread_id !== assignment.resumeThreadId)
            throw new ClusterError(409, 'native_binding_changed', '原生会话与工作区代次不匹配，未跨目录续接。')
          isolation = this.policy.validateResume({ ...ticket, assignments: earlier }, approved, assignment.resumeThreadId)
          if (!isolation) throw new ClusterError(409, 'native_binding_changed', '缺少已核实的隔离工作区。')
        } else isolation = prepareAttempt(this.store, group, approved, step, assignmentId, config.agent.id, valid,
          ticket.cluster?.supplement?.round?.workspace)
        envelope = { ...approved, working_directory: isolation.work.directory }
        const root = projectFileScope(envelope.working_directory, '.')
        const claims = isolation.verifier ? resourceClaims(root, [...isolation.work.writes,
          ...this.scratchNames.has(assignmentId) ? ['.agents-verify/' + this.scratchNames.get(assignmentId)] : []], ['.'])
          : resourceClaims(root, isolation.work.writes.length ? ['.'] : [], ['.'])
        lease = resources.acquire({ ...request, root, claims, reason: '在独立 Git Worktree 中执行，尚未写回原项目。' }, valid)
      } else lease = resources.acquire(request, valid)
    } catch (error) {
      if (error instanceof ClusterError && error.code === 'write_conflict') throw new Later()
      resources.forget(assignmentId)
      return defer(error)
    }
    let channel: ResourceChannel | undefined
    const abort = new AbortController()
    this.active.set(assignmentId, { taskId: group.id, abort, resources: step.exclusive_resources,
      reservedThread: verifier && JSON.stringify([config.agent.runtime, assignment.resumeThreadId]) })
    let paused: WorkspaceDraft | undefined, pauseUnverified = false
    if (isolation && !isolation.verifier && isolation.work.writes.length) abort.signal.addEventListener('abort', () => {
      if (this.closed || !this.store.cluster.groups.get(group.id)?.paused) return
      try { paused = workspaceDraft(isolation!.work) } catch { pauseUnverified = true }
    }, { once: true })
    let files: ReturnType<typeof observeFileChanges> | undefined
    let scratch: ReturnType<typeof scratchArea> | undefined
    const scope_id = group.id + ':' + assignmentId
    let audit = toolAudit(scope_id, assignment.resumeThreadId)
    let reserved = group.pending_reworks?.some(r => r.ticket_ids.includes(ticketId)), loading = false
    const settleRework = (outcome: 'submitted' | 'unknown' | 'not_sent') => {
      if (!reserved || !loading) return
      this.engine.recordReworkDispatch(ticketId, assignmentId, outcome)
      reserved = false
    }
    const peers: Writer[] = []
    const priorLoad = assignment.freshAfter ? ticket.assignments.at(-2) : undefined
    let freshFrom = priorLoad?.resumeThreadId ?? assignment.replacedThread
    let verification: VerificationWindow | undefined, monitor: ReturnType<typeof monitorInputs> | undefined
    let clock: ReturnType<typeof executionClock> | undefined
    const scratchKey = 'verify-scratch:' + assignmentId
    const record = (type: string, data: Record<string, unknown>) => this.store.cluster.events.add({
      task_group_id: group.id, at: new Date().toISOString(), version: this.store.cluster.groups.get(group.id)?.version ?? group.version,
      type, data: { ticket_id: ticketId, assignment_id: assignmentId, ...data },
    })
    let check: (output?: DeliveryOutput) => string = () => ''
    let violation = '', exitUnknown = false, started = false
    let priorOwner: string | undefined
    let phase: ExecutionDiagnostic['phase'] = 'handoff'
    let handoffFailure: unknown
    let edits: ReturnType<typeof workingEdits> | undefined
    let submission: ExecutionDiagnostic['rejected_submission']
    let observationError: string | undefined
    const diagnostic = (error: unknown, resume_when: string, report = false): ExecutionDiagnostic => {
      const observed = files?.finish()
      const incidents = verification?.incidents ?? [], review = verification?.review ?? []
      const mismatch = phase === 'handoff' && error === handoffFailure && error instanceof HandoffFileError ? error : undefined
      const code = report ? 'worker_report' : error instanceof ClusterError ? error.code : error instanceof z.ZodError ? 'invalid_output'
        : error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : phase + '_failed'
      // Never serialize raw provider objects, validation payloads, stack traces or tool arguments.
      const message = error instanceof z.ZodError ? error.issues.slice(0, 12).map(i => i.path.join('.') + ' ' + i.message).join('；')
        : error instanceof Error ? error.message : typeof error === 'string' ? error : '异常未提供可读原因'
      return redactValue({ phase, code, message, resume_when, observation_error: observationError,
        changed_paths: [...new Set([...(observed?.files ?? []).map(f => f.path), ...incidents.map(i => i.path),
          ...(mismatch?.relative_path ? [mismatch.relative_path] : [])])],
        review, affected_ids: [...new Set([...review.map(r => r.artifact_id), ...incidents.flatMap(i => i.affected_ids ?? []),
          ...(mismatch ? [mismatch.artifact_id] : [])])],
        partial: !!observationError || (observed?.partial ?? phase !== 'handoff'), rejected_submission: submission,
      }, { secrets: this.settings.providerSecrets(), maxLength: 12000, maxArrayItems: Infinity, omitKeys: ['reasoning'] }) as ExecutionDiagnostic
    }
    const writes: (() => void)[] = []
    const finishWrites = () => {
      for (const finish of writes.splice(0)) finish()
    }
    let auditSaved = false
    const recordAudit = (facts: ReturnType<typeof audit.finish>, source: { thread_id?: string; turn_id?: string }, code?: string) => {
      if (auditSaved) return
      const { complete, denied, unsafe, issues } = facts
      const failed = code || !complete || denied
      const resume_when = failed ? '先核实本轮会话、工具与审批终态及文件影响。仅补验缺证项，未确认的操作不得重放。' : undefined
      // Allow only host-bound IDs, counts and issue codes. No tool arguments, output, rationale or paths.
      record('native.tool_audit', this.visible({
        step_id: step.id, thread_id: receiptId(source.thread_id), turn_id: receiptId(source.turn_id),
        complete: !failed, denied, unsafe, audit: facts.audit, resume_when,
        issues: code ? [...issues, { event: 'verification.report', code, turn_id: receiptId(source.turn_id) }] : issues,
        artifact_ids: verification?.inputs.map(file => file.id) ?? [],
        item_ids: step.acceptance_items?.map(item => item.id) ?? [],
      }, Infinity) as Record<string, unknown>)
      auditSaved = true
    }
    const saveRecovery = (error: unknown, workerReport = false) => {
      const observed = files?.finish()
      const deletions = paused?.removed.length ? new Set(paused.removed.map(file => file.path)) : undefined
      const facts = audit.finish(envelope, this.concurrentWrites.get(assignmentId)?.writer.own ?? [], observed, deletions)
      const recovery = audit.result(error, workerReport, facts)
      // The writer claim precedes input verification. Neither the observation window
      // nor the adapter has started at this particular read failure. A missing window
      // anywhere else (including after a restart) must keep its unknown audit.
      let unsentHandoff = false
      if (error === handoffFailure && error instanceof ClusterError &&
        ['hash_mismatch', 'not_found', 'file_locked', 'changed_during_read', 'working_version_conflict'].includes(error.code) &&
        phase === 'handoff' && !workerReport && !files && !writes.length && !scratch && !clock &&
        !violation && !observationError && !exitUnknown && !this.closed && !abort.signal.aborted &&
        audit.untouched() && facts.complete && !facts.seen && !facts.denied && !facts.proof) {
        const active = this.active.get(assignmentId), current = this.store.tickets.get(ticketId)?.assignments.at(-1)
        const native = current?.native
        if (active?.abort === abort && !active.thread && current?.id === assignmentId && current.state === 'running' &&
          current.resumeThreadId === assignment.resumeThreadId && !current.input_snapshot && !current.deliveredAt && !current.report &&
          native?.state === 'starting' && !native.thread_id && !native.turn_id && !native.last_activity &&
          !native.exit_unknown && !native.late_receipt && !native.requests?.length && !native.session_action &&
          !this.store.get('native-recovery:' + assignmentId)) {
          unsentHandoff = true
          recovery.submission = 'not_sent'
          recovery.tool_records_complete = true
          recovery.side_effects = 'none'
        }
      }
      if (assignment.resumeThreadId && !workerReport && recovery.submission !== 'not_sent' &&
        this.store.tickets.get(ticketId)?.assignments.find(item => item.id === assignmentId)?.native?.resumption !== 'confirmed')
        recovery.side_effects = 'external_or_unknown'
      // Registration and contract errors are not transport interruptions, even if a path contains "timeout".
      if (recovery.error_class === 'transient' && (phase === 'registration' || phase === 'report' || phase === 'scheduling' || error instanceof ClusterError || error instanceof z.ZodError))
        recovery.error_class = 'unknown'
      if ((!observed && !unsentHandoff) || observed?.partial || violation || observationError ||
        exitUnknown || scratch && scratch.status() !== 'present') recovery.side_effects = 'external_or_unknown'
      // Only this attempt's proof may establish a new checkpoint, before merging prior receipts.
      const versions = !exitUnknown && edits?.finish(facts.proof?.files)
      // A second interrupted edit can supersede the same path, never an unrelated earlier write.
      let sourceThread = assignment.resumeThreadId ?? freshFrom
      if (!isolation?.draft && recovery.side_effects === 'local_verifiable' && facts.proof && sourceThread) {
        for (let i = ticket.assignments.length - 2; i >= 0; i--) {
          const previous = ticket.assignments[i]!
          if (previous.report?.state === 'ready') break
          const prior = this.store.get<NativeRecovery & { proof?: RecoveryProof }>('native-recovery:' + previous.id)
          if (prior?.side_effects === 'none' && previous.resumeThreadId === sourceThread) continue
          if (prior?.side_effects === 'none' && previous.freshAfter && previous.native?.thread_id === sourceThread) {
            const load = ticket.assignments[i - 1]
            if (load?.id !== previous.freshAfter || !load.resumeThreadId) { recovery.side_effects = 'external_or_unknown'; break }
            sourceThread = load.resumeThreadId
            continue
          }
          if (prior?.side_effects !== 'local_verifiable') break
          if (previous.native?.thread_id !== sourceThread || prior.proof?.envelope_id !== envelope.id) {
            recovery.side_effects = 'external_or_unknown'
            break
          }
          const key = (path: string) => canonical(resolve(envelope.working_directory, path))
          const updated = new Set(facts.proof.files.map(file => key(file.path)))
          facts.proof.files.push(...prior.proof.files.filter(file => !updated.has(key(file.path))))
          facts.audit.verified_files = facts.proof.files.length
          if (facts.proof.files.length > 256 || !unchangedProof(facts.proof, envelope)) recovery.side_effects = 'external_or_unknown'
          break
        }
      }
      const stopped = paused && this.store.tickets.get(ticketId)?.assignments.at(-1)
      const pause = paused && isolation && stopped?.id === assignmentId && !workerReport && !exitUnknown &&
        !violation && !observationError && !this.closed && phase === 'runtime' &&
        pausedDraft(isolation.work, paused, stopped, recovery, facts, observed, isolation.draft)
      if (pause) {
        recovery.side_effects = 'local_verifiable'
        recovery.audit!.verified_files = pause.draft.count
      } else if (pauseUnverified || paused?.count) {
        recovery.side_effects = 'external_or_unknown'
      } else if (versions && versions.length) {
        const saved = this.store.tickets.get(ticketId)
        const target = saved?.assignments.at(-1)
        if (saved && target?.id === assignmentId && target.native?.thread_id) {
          target.workingVersions = versions
          this.store.tickets.save(saved)
        }
      }
      this.store.atomic(() => {
        this.store.set('native-recovery:' + assignmentId, { ...recovery, proof: pause ? undefined : facts.proof, workspaceId: isolation?.work.id,
          ...(pause && { pause }) })
        record('native.recovery', { ...recovery })
        if (reserved && !loading && audit.untouched()) {
          // The host rejected the handoff without ever entering the adapter.
          this.engine.recordReworkDispatch(ticketId, assignmentId, 'not_sent')
        } else if (reserved && loading) {
          // A stale grant, partial audit or an ambiguous send cannot release a round.
          const current = this.current(ticketId, assignmentId)?.assignments.at(-1)?.native
          // AGY can load a thread before the model setup rejects the prompt.
          // A typed pre-prompt refusal and a complete audit still prove no send.
          const setup = current?.state === 'running' && !!current.thread_id &&
            (error instanceof BeforePromptFailure || error instanceof BeforePromptTimeout)
          const unsent = recovery.submission === 'not_sent' && recovery.tool_records_complete &&
            recovery.side_effects === 'none' && !facts.denied && !facts.seen && !exitUnknown &&
            current && (current.state === 'starting' && !current.thread_id || setup) && !current.turn_id && !current.late_receipt &&
            !current.requests?.length && !current.exit_unknown
          settleRework(unsent ? 'not_sent' : 'unknown')
        }
      })
      if (!workerReport && facts.issues.length) {
        const source = this.store.tickets.get(ticketId)?.assignments.find(row => row.id === assignmentId)?.native
        recordAudit(facts, source ?? {})
      }
      return recovery
    }
    try {
      const configuration = this.binding(ticket, envelope)
      if (isolation && !resumedWorktree && !isolation.borrowed) transitionWorkspace(this.store, isolation.work.id, 'running')
      const adapter = this.branchAdapter(this.adapter(configuration.agent.runtime)!, configuration.agent.runtime, ticketId, assignmentId,
        verifier ? round?.ticket_id : undefined)
      const translation = progressTranslation(this.store, this.settings, {
        kind: 'task', owner: group.owner, project_id: group.project_id, scope: group.id,
        agent_id: configuration.agent.id, runtime: configuration.agent.runtime,
        signal: abort.signal, valid: () => {
          const current = this.store.tickets.get(ticketId)
          const source = current?.assignments.find(item => item.id === assignmentId)
          return !this.closed && current?.cluster?.taskGroupId === group.id && !!source
            && current.ended?.outcome !== 'stopped' && source.native?.state !== 'stopped'
        },
      })
      this.store.atomic(() => {
        if (isolation?.borrowed && verifier) {
          isolation = borrowVerification(this.store, group, approved, step, assignmentId, config.agent.id,
            () => !!this.current(ticketId, assignmentId), round?.workspace, verifier)
          for (const id of isolation.candidate ? [isolation.work.id, isolation.candidate.targetId] : [isolation.work.id])
            referenceWorkspace(this.store, id, 'verification:' + assignmentId, true)
        } else if (isolation && resumedWorktree) {
          const actual = continueAttempt(this.store, group, approved, resumedWorktree, step, config.agent.id, () => !!this.current(ticketId, assignmentId),
            ticket.cluster?.supplement?.round?.workspace, assignmentId)
          if (actual.work.id !== isolation.work.id) throw new ClusterError(409, 'native_binding_changed', '隔离工作区已变化。')
          isolation.work = actual.work
        }
        assignment.native = { runtime: configuration.agent.runtime, configuration_hash: digest(configuration), state: 'starting',
          execution: workerExecution(group, approved, step),
          ...(!isolation && independentVerification(step) && { verificationRootId: checkedDirectory(approved.working_directory) }),
          ...(isolation && { workspace: { id: isolation.work.id, projectRootId: checkedDirectory(approved.working_directory) } }),
          resumption: assignment.resumeThreadId ? 'requested' : predecessor ? 'fresh' : undefined }
        this.store.tickets.save(ticket); this.engine.assignmentStarted(ticketId, assignmentId)
        this.peers.start(assignmentId)
        if (round && newReview) record('native.verification_session', {
          source_ticket_id: round.ticket_id, source_assignment_id: round.assignment_id, resumption: verifier ? 'requested' : 'fresh',
          reason: verifier ? '按本次补验指令续接原验收会话，重新核对交接并独立记录本轮证据。'
            : '本轮需独立复核或原会话缺少可复用凭据，按补验授权新建会话。' })
        if (predecessor) record('native.revision_session', { source_ticket_id: predecessor,
          source_assignment_id: assignment.resumeSourceId, resumption: assignment.native.resumption,
          reason: action?.session === 'new' ? '按已批准的修订新建会话。' : prior ? '已核实原执行、人员、可见范围和策略，按当前授权请求续接。' :
            '原执行回执不完整或人员、职责、可见范围、策略已变化，仅按新批准的工作项执行。' })
      })
      started = true
      const claims = lease.claims
      const own = claims.filter(c => c.write).map(c => c.path)
      const binding = workerBinding(this.store, group, ticket, step, configuration.agent.id, envelope, this.builtin)
      const verifying = independentVerification(step), readOnly = binding.session.read_only
      const root = canonical(envelope.working_directory), writer = { group: group.id, ticket: ticketId, assignment: assignmentId, own }
      for (const other of this.concurrentWrites.values()) {
        if (other.root !== root || other.owner !== group.owner) continue
        // Keep immutable references to peers after they finish. Declarations are only a hint.
        if (other.writer.own.length) peers.push(other.writer)
        if (own.length) other.peers.push(writer)
      }
      this.concurrentWrites.set(assignmentId, { writer, peers, root, owner: group.owner })
      this.fileWaits.delete(assignmentId)
      this.store.cluster.events.add({ task_group_id: group.id, at: new Date().toISOString(), version: group.version, type: 'file.write_acquired', data: { ticket_id: ticketId, assignment_id: assignmentId } })
      const permissionMode = binding.session.permission_mode
      // Capture one version before the first await. A revision may replace an upstream ticket
      // while the environment and file hashes are being checked.
      const delivery = new TaskDelivery(this.store, () => new Date().toISOString())
      const inputs = verifying ? delivery.reviewInputs(group, ticket, step, envelope) : delivery.inputs(group.id, step)
      const references = delivery.references(group.id, step)
      const originalReview = round ? plan.steps.find(row => row.id === round.step_id) : step
      const textReview = isolation?.verifier && !isolation.candidate
      const basis = textReview && reportBasis(this.store, group, approved, originalReview, inputs, references, isolation!.work)
      const checkReports = () => {
        if (!basis) return
        const current = this.store.cluster.groups.get(group.id)
        const currentInputs = current && delivery.reviewInputs(current, ticket, step, approved)
        if (!current || !currentInputs || reportBasis(this.store, current, approved, originalReview, currentInputs,
            delivery.references(group.id, step)) !== basis) throw staleReport()
      }
      // A transient recovery may also carry feedback. Only a planned rework receives the related reviews.
      const repairing = !verifying && !!assignment.reworkFeedback &&
        [group.rework, ...group.parallel_reworks ?? []].some(round => round?.processed.includes(ticketId))
      const reports = approved.verification_reports
        ? reportHandoffs(this.store, group, plan.hash, ticketId, assignmentId, repairing || verifying) : undefined
      const dependencies = group.ticket_ids.flatMap(id => {
        const dependency = this.store.tickets.get(id)!
        const source = dependency.assignments.at(-1)
        const archive = source && reports?.dependencies.get(source.id)
        return step.depends_on.includes(dependency.cluster!.stepId) ? [{ step: dependency.title, step_id: dependency.cluster!.stepId,
          ticket_id: dependency.id, assignment_id: source?.id, report: source?.report,
          ...archive }] : []
      })
      await verifyEnvironment(envelope.environment, envelope.working_directory, readOnly, envelope.network_access ?? false, abort.signal)
      abort.signal.throwIfAborted()
      // A resumed integration turn still needs the producers' new reports.
      const returned = assignment.reworkReportId ? earlier.find(a => a.id === assignment.reworkReportId)?.report : undefined
      const includeHandoff = !repairing || !assignment.resumeThreadId || !!returned
      const draft = isolation?.draft
      if (draft && (!resumedWorktree || resumedWorktree.input_snapshot !== workerInputHash(inputs, includeHandoff ? dependencies : [])))
        throw new ClusterError(409, 'working_version_conflict', '暂停前的上游交接已变化，未继续原工作项。')
      // Rebuild the review from the persisted predecessor, never from submitted hashes.
      // The writer lock is already held. Check again at the actual adapter boundary.
      const checkEditor = () => {
        const current = this.store.tickets.get(ticketId)!
        const queued = current.assignments.at(-1)!
        const prior = { ...current, assignments: current.assignments.slice(0, -1) }
        const source = prior.assignments.findLast(a => a.native?.thread_id === assignment.resumeThreadId)
        if (!assignment.resumeReviewToken && (!assignment.resumeThreadId || !source?.workingVersions?.length ||
          repairing || verifying)) return new Map<string, WorkingVersion>()
        if (queued.id !== assignmentId || !assignment.resumeThreadId || queued.resumeThreadId !== assignment.resumeThreadId ||
          queued.resumeReviewToken !== assignment.resumeReviewToken || queued.freshAfter || queued.replacedThread)
          throw new ClusterError(409, 'working_version_conflict', '接续目标发生变化。')
        const { review, working } = this.reviewEditor(prior, envelope, !!assignment.resumeReviewToken)
        if (review.thread !== assignment.resumeThreadId || assignment.resumeReviewToken && review.token !== assignment.resumeReviewToken)
          throw new ClusterError(409, 'working_version_conflict', '工作版本或接续依据已变化，请重新核对。')
        this.policy.validateResume!(prior, envelope, review.thread)
        return working
      }
      let working: Map<string, WorkingVersion>
      try { working = checkEditor() }
      catch (error) {
        if (error instanceof ClusterError && error.code === 'working_version_conflict') handoffFailure = error
        throw error
      }
      let editorChecked = false
      const priorTurns = new Set(assignment.resumeThreadId
        ? earlier.filter(a => a.native?.thread_id === assignment.resumeThreadId)
          .flatMap(a => a.native?.turn_id ? [a.native.turn_id] : []) : [])
      if (verifier?.native?.turn_id) priorTurns.add(verifier.native.turn_id)
      const handoff = (await delivery.handoff(group.id, step, abort.signal, [...inputs, ...references], working)
        .catch(error => { handoffFailure = error; throw error })).flatMap(file => {
        const edit = draft?.files.find(item => item.path === file.relative_path)
        const removed = draft?.removed.find(item => item.path === file.relative_path)
        if ((edit || removed) && (file.sha256 !== (edit ?? removed)!.original_sha256 || step.reference_artifact_ids?.includes(file.artifact_id)))
          throw new ClusterError(409, 'working_version_conflict', '暂停时的工作文件未对应当前交接版本。')
        if (removed) return []
        return { ...file,
        ...(edit && { original_sha256: file.sha256, original_bytes: file.bytes, sha256: edit.sha256, bytes: edit.bytes,
          editor_assignment_id: resumedWorktree && resumedWorktree.id, state: 'working' }),
        ...(references.length ? { purpose: step.reference_artifact_ids!.includes(file.artifact_id) ? 'reference' : 'input' } : {}),
        ...(isApiRuntime(configuration.agent.runtime) || configuration.agent.runtime === 'dsh' ? { path: file.host_path } : {}),
        ...(isolation && file.relative_path ? attemptHandoff(isolation.work, file.relative_path, edit?.sha256 ?? file.sha256) : {}) }
      })
      abort.signal.throwIfAborted()
      if (!stillAuthorized()) return
      const writing = writePaths(step, readOnly)
      if (verifying && approved.verification_reports && writing.length)
        throw new ClusterError(409, 'verification_scope', '验收报告由宿主归档，未授权额外目录。')
      if (!verifying && !readOnly && !repairing && !ticket.cluster.supplement)
        edits = workingEdits(step, envelope, inputs, assignmentId, working)
      if (independentVerification(step) && writing.some(path => [...delivery.candidates(group.id), ...references].some(file => file.path && pathsOverlap(projectFileScope(envelope.working_directory, path), projectFileScope(envelope.working_directory, file.path)))))
        throw new ClusterError(409, 'verifier_changed_artifacts', '验证步骤的写入声明与被验收成果重叠，请仅声明独立报告路径。')
      if (!isolation && writing.length) for (const target of this.store.cluster.groups.list()) {
        const scope = target.envelope_id && this.store.cluster.envelopes.get(target.envelope_id)
        if (!scope) continue
        const targetRoot = storedPath(scope.working_directory)
        const affected = writing.map(path => projectFileScope(envelope.working_directory, path))
          .filter(path => pathsOverlap(targetRoot, path))
          .map(path => isWithin(path, targetRoot) ? '.' : relative(targetRoot, path))
        if (affected.length) writes.push(delivery.beginWrite(target.id, affected, { ticket_id: ticketId, assignment_id: assignmentId }))
      }
      const snapshotInputs = (attempt: typeof assignment, includeReports: boolean) => {
        const reports = includeReports ? dependencies : []
        attempt.input_snapshot = workerInputHash(inputs, reports)
        attempt.input_artifact_ids = inputs.map(file => file.id)
        attempt.input_reports = reports.flatMap(({ ticket_id, assignment_id, report }) =>
          assignment_id && report ? [{ ticket_id, assignment_id }] : [])
      }
      this.store.atomic(() => {
        new TaskMemory(this.store).recordWorker(ticketId, assignmentId, 'file-handoff', 'file.handoff', JSON.stringify({ inputs: handoff, write_paths: writing }))
        const current = this.store.tickets.get(ticketId)!
        const last = current.assignments.at(-1)!
        if (last.id !== assignmentId || current.ended) return
        snapshotInputs(last, includeHandoff)
        this.store.tickets.save(current)
      })
      const memory = repairing ? undefined : new TaskMemory(this.store).context(group.id, group.owner, ticket.id)
      if (memory && !memory.complete) throw new Error('工作项记忆需要先整理，未使用截断上下文执行。')
      const directory = envelope.environment?.kind === 'docker' && !isApiRuntime(configuration.agent.runtime) && configuration.agent.runtime !== 'dsh' ? envelope.environment.directory : envelope.working_directory
      const evidence = verifying ? delivery.evidenceFor(group, step, inputs) : undefined
      const recheck = !!(evidence?.prior_failures || evidence?.checks.some(c => c.status === 'failed') ||
        evidence?.scenarios?.some(c => c.status === 'failed') || verifying && assignment.reworkFeedback)
      const supplement = !!ticket.cluster.supplement
      const instruction = workerReportInstructions(step, recheck, supplement)
      const describe = (artifacts: typeof inputs) => artifacts.map(artifact => ({ ...artifact,
        ...(!artifact.path && /^(?:text\/|application\/json$)/.test(artifact.media_type)
          ? { report_text: Buffer.from(delivery.file(group.id, artifact.id, group.owner).data, 'base64').toString('utf8') }
          : !artifact.path ? { snapshot_source: `已冻结的内联文件“${artifact.name}”，原始编码在制作步骤的 dependencies.report.blocks 中；无能力检查时标记 pending。` } : {}) }))
      if (verifying && !readOnly) {
        scratch = scratchArea(envelope.working_directory, assignmentId, this.scratchParents, this.scratchNames.get(assignmentId), (prior, next) => {
          resources.replaceScratch(lease, prior, next)
          const index = own.indexOf(projectFileScope(envelope.working_directory, prior))
          if (index >= 0) own[index] = projectFileScope(envelope.working_directory, next)
        })
        this.activeScratchDirs.add(scratch.path)
        this.store.set(scratchKey, { taskId: group.id, ticketId, assignmentId, path: scratch.relative, createdParent: scratch.createdParent })
      }
      // Only an actual continuation may rely on its prior prompt. A new thread
      // needs the approved reports and references even when the ticket is unchanged.
      const frozen = isolation?.verifier ? isolation.candidate : undefined
      const extraChecks = frozen?.paths.filter(p => frozen.manifest[p]?.kind !== 'file')
        .map(path => ({ path, state: frozen.manifest[path]?.kind ?? 'absent' }))
      const reviewRound = ticket.cluster.supplement?.round
      const priorFailures = frozen && reviewRound && delivery.state(group.id).receipts?.find(r =>
        r.assignment_id === reviewRound.assignment_id && r.ticket_id === reviewRound.ticket_id &&
        r.report_state === 'ready' && !r.review_reason)?.raw_report?.delivery?.workspace_checks
        ?.filter(row => row.digest === frozen.digest && row.status === 'failed')
      const handoffContext = () => ({
        ...(basis && { report_review: { basis, task: group.goal, acceptance: originalReview?.acceptance,
          sources: inputs.map(file => {
            const origin = reportSource(this.store, group, file)
            return { artifact_id: file.id, step_id: origin.step.id, title: origin.step.title, acceptance: origin.step.acceptance,
              goal: origin.plan.goal, constraints: origin.plan.constraints }
          }) } }),
        dependencies, delivery_candidates: describe(inputs).filter(file => !working.has(file.id) &&
          !draft?.files.some(item => item.path === file.path) && !draft?.removed.some(item => item.path === file.path)),
        ...(frozen && extraChecks?.length ? { workspace_review: { digest: frozen.digest, targets: extraChecks,
          ...(priorFailures?.length && { prior_failures: priorFailures }) } } : {}),
        ...(references.length ? { reference_artifacts: describe(references) } : {}),
      })
      const turnInstructions = (resume: boolean, replaced = false) => hostRules(
        resume && ['resume', '宿主请求续接原会话，以运行时回执为准。若涉及文件和测试，按本轮交接重新读取文件、核对摘要并重跑受影响的测试。'],
        !!verifier && ['supplement', '本轮为独立补验。按最新补验要求重新实测交接版本，原报告仅供对照。使用本轮临时区，保留原失败及反例，逐项说明新结论的依据。'],
        !resume && (replaced || ticket.assignments.length > 1) && ['fresh', '本次为新调用，未续接原会话，先核对已有文件与历史。'],
        ['record', instruction],
        !!basis && ['report-review', '逐项阅读 delivery_candidates 的 report_text，按 report_review 的原始要求、来源、版本和授权参考资料独立核验。以本次交接的 id 和 sha256 记录 checks，说明实际方法、依据和未核实项。文字报告没有项目文件路径，无需创建文件。'],
        !!extraChecks?.length && ['workspace-review', '逐项检查 workspace_review.targets 的删除或目录状态，在 delivery.workspace_checks 返回 digest、path、state、status、method、evidence。删除必须实测路径不存在。不得用文件验收代替删除检查。'],
        !!priorFailures?.length && ['workspace-recheck', '独立复核 workspace_review.prior_failures。对本次复验通过的原失败项，逐项填写 resolution 说明解决依据。'],
        references.length > 0 && ['reference', 'reference_artifacts 为只读历史参考，不在本步验收或交付，不得用于 checks、scenarios 或沿用通过结论。'],
        !!scratch && ['scratch', '在项目相对路径 verify_scratch_dir 内独立编写、修改并运行正常、边界和反例测试，确认实际用例数大于零，记录输入、预期、实际与复现方法。仅此临时区允许测试写入，由宿主在进程退出后清理 verify_scratch_dir，验证者不得删除、移动或替换临时区本身及其父目录，不提交临时文件，不启动后台进程。'],
        !!(reviewed && ticket.assignments.length === 1 || predecessor && action?.session === 'new') && ['revision', '本次修订新建会话，先核对授权范围内的已有文件和交接记录，保留已完成的修改。'],
        !!returned && ['blocker', '按总控本轮指令和最新交接继续。prior_blocker 为上次报告，保留失败依据及原断言。'],
        working.size > 0 && ['working', 'state=working 是本工作项中断时的工作版本，original_sha256 保留上游登记摘要。保留已有修改和原始断言，完成后作为新版本提交，须重新验收。'],
        !!draft && ['paused', 'paused_files 是暂停时同一独立工作树中的未交付修改。先逐项读取并核对文件、摘要与目录状态，删除项确认路径不存在。保留已有工作，只继续未完成的部分。勿重放已执行的操作，完成后提交新结果供独立验收。'],
        !!assignment.resumeReviewToken && ['review', '已按项核对接续。先查原线程的操作终态、已有产物和临时资源。'],
        ['replay', resume ? '不要重复已完成的外部操作。结果未确认时禁止重放，证据不足时报告阻塞。'
          : '禁止重放已完成或结果未确认的外部操作，证据不足时报告阻塞。'],
        ['files', '文件交接以 file_handoff 的路径、revision 和摘要为准。文件工具使用 path，容器命令使用 command_path。只写 file_writes 范围，发现其他改动应报告并补登记。'],
        approved.workspace_access === 'direct' && ['original', '当前在项目原目录执行，改动立即生效。只能在 file_writes 中写入，取消不会自动回滚。'],
        approved.workspace_git_native && ['git', '当前是独立 Git Worktree，包含已跟踪文件及 approved_scope.workspace_inputs 中明确列出的额外输入。不得切换到原目录或修改 Git 管理信息，仅可交付 file_writes 内的改动。'],
        approved.verification_reports && ['archive', VERIFICATION_REPORTS_DIR + '/ 是项目独立验收报告专用目录，由宿主归档。' +
          '仅按 dependencies 中的 verification_report 和关联的 verification_history 核对轮次。报告正文随工单只读交接，不扫描归档目录、不自行创建或改写报告文件。'],
        verifying && ['report', approved.verification_reports
          ? '在 summary 提交本轮验收报告正文，按实际情况填写检查结果。宿主保存原文并分配轮次，无需指定文件名。'
          : '独立报告仅在计划批准的 write_paths 路径生成，在 summary 中说明，未授权写入时直接回报。'])
      const affectedByChoice = plan.workspace_choice && plan.workspace_feedback &&
        (plan.changes?.changed.includes(step.id) || plan.changes?.downstream.includes(step.id))
      const input = JSON.stringify({ goal: repairing ? step.title : plan.goal ?? group.goal, constraints: plan.constraints,
        work_item: affectedByChoice ? { ...step, workspace_feedback: plan.workspace_feedback, workspace_paths: plan.workspace_paths } : step, verify_scratch_dir: scratch?.relative,
        plan_projection: repairing ? undefined : { id: plan.id, revision: plan.revision, hash: plan.hash,
          steps: [...(ticket.cluster.supplement ? [step] : []), ...plan.steps].filter(item => item.id === step.id || step.depends_on.includes(item.id)) },
        memory, ...(includeHandoff ? handoffContext() : {}),
        ...(reports && { verification_report_dir: VERIFICATION_REPORTS_DIR }),
        ...(reports?.history.length && { verification_history: reports.history }),
        ...(draft && { paused_files: [
          ...draft.files.map(({ path, sha256, original_sha256, bytes }) => ({ path, sha256, original_sha256, bytes, kind: 'file',
            state: original_sha256 ? 'modified' : 'added' })),
          ...draft.directories.map(path => ({ path, kind: 'directory', state: 'added' })),
          ...draft.removed.map(entry => ({ ...entry, state: 'deleted' })),
        ] }),
        ...(returned && { prior_blocker: returned.summary }),
        verification_evidence: evidence,
        rework_feedback: assignment.reworkFeedback,
        require_resume: assignment.resumeThreadId ? true : undefined,
        worker_authorization: { ...binding.authorization, assignment_id: assignmentId },
        approved_scope: { directory, tools: envelope.tools, workspace_inputs: approved.workspace_inputs,
        permission_mode: envelope.permission_mode ?? 'ask',
        ...(envelope.environment?.kind === 'docker' ? { command_directory: envelope.environment.directory } : {}),
        environment: envelope.environment ?? { kind: 'local' },
        network_access: envelope.network_access ?? false, external_data: envelope.external_data },
        file_handoff: handoff, file_writes: scratch ? [...writing, scratch.relative] : writing,
        instruction: turnInstructions(!!assignment.resumeThreadId) })
      const worktreeAccess = !!isolation && privateWorkspaceAccess(approved)
      const agyImages = !worktreeAccess && !readOnly && configuration.agent.runtime === 'antigravity_cli' && (envelope.network_access ?? false)
        ? new AgyNativeImageCapture() : undefined
      const budget = clock = executionClock(configuration.agent.runtime)
      const execution = AbortSignal.any([abort.signal, budget.signal])
      const checkProjectGrant = () => {
        if (isolation) {
          checkAttempt(isolation, true)
          assertWorktreeGrant(this.store, isolation.work, true)
        }
        const current = this.store.cluster.groups.get(group.id), attempt = this.current(ticketId, assignmentId)
        const project = group.project_id ? this.store.cluster.projects.get(group.project_id) : undefined
        // The engine validates retained, still-running assignments against both approved scopes.
        const retained = current?.continuity?.[ticketId]
        const sameGrant = current?.grant_id === group.grant_id && current?.envelope_id === group.envelope_id
        if (this.closed || execution.aborted || !attempt || current?.deleted_at || current?.owner !== group.owner ||
          current.project_id !== group.project_id || !sameGrant && (retained?.grant_id !== group.grant_id || retained?.envelope_id !== group.envelope_id) ||
          group.project_id && (!project || project.deleted_at || project.owner !== group.owner ||
            !project.working_directory || canonical(project.working_directory) !== canonical(approved.working_directory) ||
            digest(project.environment ?? { kind: 'local' }) !== digest(envelope.environment ?? { kind: 'local' })))
          throw new Error('工作项项目读取授权已失效。')
      }
      const { preview_read_policy, preview_isolated_workspace, ...approvedSession } = binding.session
      // The approved step and sealed manifest govern publication from the Worktree.
      const granted = worktreeAccess && !verifying && writing.length
        ? ['.'] : scratch ? [...writing, scratch.relative] : writing
      channel = new ResourceChannel(this.store, lease, execution, checkProjectGrant, lease, () => granted, approved.workspace_access === 'direct')
      const requireProject = !!isolation || approved.workspace_access === 'direct' || this.builtin || isApiRuntime(configuration.agent.runtime)
      let firstSend = true
      const session: NativeSession = { scope_id, ...approvedSession, resource: channel.handle,
        ...(worktreeAccess && { isolated_workspace: true }),
        ...(permissionMode && (worktreeAccess || approved.workspace_access === 'direct' && !verifying &&
          step.role !== 'verifier' && !ticket.cluster.supplement && writing.length && configuration.agent.runtime === 'codex_app_server') &&
          { host_review: true as const }),
        ...((this.builtin || isolation || approved.workspace_access === 'direct') && { resourceBoundary: 'workspace' as const, resourcePaths: granted,
          ...(!granted.length && { read_only: true }) }),
        activity: budget.activity, assertWork() {
          budget.assertWork()
          if (requireProject) {
            resources.assert(lease)
            checkProjectGrant()
          }
        },
        ...(isApiRuntime(configuration.agent.runtime) || configuration.agent.runtime === 'dsh' ? { worker_tools: { scope_id } } : {}),
        submission: stage => {
          if (firstSend && draft && stage === 'sending') assertWorkspaceDraft(isolation!.work, draft)
          if (firstSend && stage === 'sending') checkReports()
          if (stage === 'accepted') firstSend = false
          audit.submission(stage)
          if (stage === 'accepted') settleRework('submitted')
        },
        effective_plan: group.memory_boundary === undefined ? undefined : envelope.plan_hash,
        resumed_thread: assignment.resumeThreadId,
        fresh_from_thread: freshFrom ?? excluded ?? (action?.session === 'new' ? sourceAttempt?.native?.thread_id ?? sourceAttempt?.resumeThreadId : undefined),
        event: (type, data, thread) => {
          if (assignment.resumeThreadId && type === 'session.turn' && (data.thread_id !== undefined && data.thread_id !== assignment.resumeThreadId ||
            typeof data.turn_id !== 'string' || !data.turn_id.trim() || priorTurns.has(data.turn_id)))
            throw new NativeSessionMismatch()
          audit.event(type, data); files?.event(type, data); this.event(ticketId, assignmentId, type, data)
          edits?.event(type, data)
          agyImages?.event(type, data, thread)
        },
        request: async (method, params, requestSignal) => {
          const live = requestSignal ? AbortSignal.any([execution, requestSignal]) : execution
          if (method !== 'item/tool/requestUserInput') audit.event('permission.requested', { method })
          const answer = await budget.request(() => this.request(ticketId, assignmentId, method, params, live, approvedSession.directory))
          live.throwIfAborted()
          if (method !== 'item/tool/requestUserInput') {
            const response = answer as { decision?: string; permissions?: Record<string, unknown>; scope?: string } | undefined
            const approved = method === 'item/permissions/requestApproval'
              ? response?.scope === 'turn' && Object.keys(response.permissions ?? {}).length > 0
              : response?.decision === 'accept'
            audit.event(approved ? 'tool.approval' : 'permission.rejected', { method, itemId: params.itemId })
          }
          if ((answer as { decision?: string } | undefined)?.decision === 'accept') files?.event('tool.approval', { method, ...params })
          return answer
        } }
      // The file checker, not the worker, supplies the scope of this one-shot read.
      // A cancelled ACP call must expire only its own card, not a parallel question.
      if (session.read_only && group.project_id) session.review_read = async (scope: ReadApprovalScope, signal) => {
        const live = AbortSignal.any([execution, signal])
        live.throwIfAborted()
        session.assertWork!()
        const reply = await budget.request(() => this.askOwner(ticketId, assignmentId, READ_APPROVAL_METHOD,
          readApprovalParams(scope), live)) as { decision?: string } | undefined
        live.throwIfAborted()
        session.assertWork!()
        if (reply?.decision === 'accept') return 'approve'
        if (reply?.decision === 'decline') return 'reject'
        throw new Error('本次读取审批已失效。')
      }
      // Every provider receives the same live decision channel, including models
      // that bind their compatibility tools immediately during registration.
      bindProjectCompatibility(this.store, group, session, configuration,
        execution, this.settings.providerSecrets(), checkProjectGrant)
      const observedPaths = [...step.output_files ?? [], ...[...inputs, ...references].flatMap(input =>
        input.file ? [input.file.relative_path] : [])]
      const observe = () => observeFileChanges(this.store, group.id, group.owner, { ...session, observedPaths },
        this.activeScratchDirs, verifying)
      files = observe()
      if (verifying) {
        monitor = monitorInputs(envelope.working_directory, [...references, ...inputs], handoff)
        resources.handedOff(lease)
        check = output => {
          check = () => violation
          const observed = files!.finish()
          const findings = monitor!.finish(observed)
          verification = { inputs, ...(basis && { report_basis: basis }),
            review: findings.filter(row => !step.reference_artifact_ids?.includes(row.artifact_id)), incidents: [] }
          const status = scratch?.status()
          if (status === 'absent') record('verification.scratch_absent', { path: scratch!.relative })
          classifyChanges(this.store, delivery, envelope.working_directory, verification, own, peers, observed,
            output?.runtime_changes, status === 'unsafe' ? scratch!.relative : undefined)
          const { incidents, review } = verification
          // A reference can be overwritten even in an ignored directory. Keep that incident
          // separate from version conflicts on the actual acceptance targets.
          for (const ref of references) {
            const finding = findings.find(row => row.artifact_id === ref.id)
            if (!finding || !ref.path || incidents.some(i => i.path === ref.path && i.kind === 'unresolved')) continue
            incidents.push({ path: ref.path, kind: 'unresolved', reason: '历史参考资料须核查原件与影响。' + finding.reason })
          }
          if (!incidents.length && !review.length) return ''
          for (const incident of incidents) {
            incident.reason = String(this.visible(incident.reason))
            incident.path = String(this.visible(incident.path))
          }
          record('verification.changes', { incidents, review, partial: !observed || observed.partial })
          const paths = incidents.filter(row => row.kind === 'unresolved').map(row => row.path)
          if (paths.length) record('verification.scope_violation', { paths, reason: '来源或影响待核查，未自动回滚：' + paths.join('、') })
          if (review.length) record('verification.version_conflict', { review, reason: '仅复核受影响版本和依赖它们的场景。' })
          this.store.atomic(() => delivery.recordIncidents(ticketId, assignmentId, verification!))
          this.store.atomic(() => delivery.refresh(group.id))
          return paths.length || review.length ? `有 ${review.length} 项成果待复核，${paths.length} 处变化待核查，未自动回滚。` : ''
        }
      }
      this.store.atomic(() => this.collaboration(ticketId, assignmentId, 'command',
        [`任务：${step.title}`, `验收：${acceptanceText(step)}`, ...(dependencies.length ? [`依赖：${dependencies.map(item => item.step).join('、')}`] : []), instruction].join('\n\n')))
      const context = this.stepContext(ticket, assignmentId)
      phase = 'runtime'
      const invoke = (body: string, clean = false) => withResourceExecution(this.store, lease.id, () => taskSteering(this.store).run(group.id, { agent_id: configuration.agent.id,
        label: `${configuration.agent.name} · #${context.step_index} ${context.step_title}${context.attempt > 1 ? ` · 第 ${context.attempt} 次` : ''}`,
        runtime: configuration.agent.runtime, ticket_id: ticketId, assignment_id: assignmentId, ...context }, () => {
        if (this.closed || execution.aborted) throw new Error('活动连接已关闭或取消。')
        const fresh = this.store.tickets.get(ticketId)
        if (!fresh || fresh.ended || fresh.assignments.at(-1)?.id !== assignmentId) throw new Error('工作项或执行尝试已结束。')
        this.engine.authorizeTicketExecution(fresh)
        resources.assert(lease)
        if (requireProject) checkProjectGrant()
       }, progressReasoner(attachmentReasoner(this.store, group.id, group.owner, assignmentId,
         workerContextReasoner(this.store, ticketId, assignmentId, () => {
           if (this.closed || execution.aborted || !this.current(ticketId, assignmentId)) throw new Error('工作项原文读取授权已失效。')
           this.engine.authorizeTicketExecution(this.store.tickets.get(ticketId)!)
         }, this.peers.wrap(ticketId, assignmentId, persistentReasoner(this.store, binding.scope, workerAdapter(adapter, verifying, () => {
           if (execution.aborted || !this.current(ticketId, assignmentId)) throw new Error('工作项执行授权已失效。')
           if (firstSend) checkReports()
           if (draft && !editorChecked) {
             assertWorkspaceDraft(isolation!.work, draft)
             editorChecked = true
           }
           if (assignment.freshAfter && freshFrom && !this.store.tickets.get(ticketId)?.assignments.at(-1)?.native?.thread_id) {
             const fresh = this.current(ticketId, assignmentId)
             if (!fresh) throw new Error('工作项恢复授权已失效。')
             this.policy.validateResume!(fresh, envelope, freshFrom, assignment.freshAfter)
           }
           if ((assignment.resumeReviewToken || working.size) && !editorChecked) {
             if (digest([...checkEditor()]) !== digest([...working]))
               throw new ClusterError(409, 'working_version_conflict', '工作版本在交接后发生变化。')
             editorChecked = true
           }
           if (reserved && !loading) {
             this.engine.recordReworkDispatch(ticketId, assignmentId, 'loading')
             loading = true
           }
           audit.entered()
         }, result => {
           settleRework('submitted')
           if (!execution.aborted && !this.closed && this.current(ticketId, assignmentId)) return
           // Store a late reply only with the attempt which submitted it. It cannot complete a ticket,
           // create evidence or advance the current runtime binding.
           this.store.atomic(() => {
             const stale = this.store.tickets.get(ticketId), original = stale?.assignments.find(a => a.id === assignmentId)
             if (!stale || !original?.native || original.native.late_receipt) return
             const output = OUTPUT.safeParse(result.output)
             original.native.late_receipt = { at: new Date().toISOString(), thread_id: String(this.visible(result.thread_id)),
               turn_id: String(this.visible(result.turn_id)), ...(output.success ? { state: output.data.state, summary: String(this.visible(output.data.summary)) } : {}) }
             this.store.tickets.save(stale)
             record('native.late_result', { state: original.native.late_receipt.state, reason: '原尝试的迟到回执，未登记为当前执行结果。' })
           })
           throw new Error('原执行已关闭，迟到回执仅保留在原尝试。')
         }))), inputs, references, verifying ? { groupId: group.id, owner: group.owner, secrets: this.settings.providerSecrets() } : undefined),
         undefined, clean ? new Set<string>() : undefined),
         progress => this.progress(ticketId, assignmentId, progress), { secrets: this.settings.providerSecrets(), translation }), [ticket.cluster!.role, body, workerSchema(step, recheck, supplement, !!extraChecks?.length), execution,
        { ...configuration, task_id: group.id, ticket_id: ticketId, context_protocol: [configuration.context_protocol, VISUAL_PROTOCOL].filter(Boolean).join('\n'), attachments: [] }, session]))
      let result: Awaited<ReturnType<typeof invoke>>
      try {
        result = await invoke(input)
      } catch (error) {
        const original = assignment.resumeThreadId
        const allowSwitch = !draft && !assignment.resumeReviewToken && !working.size &&
          (repairing || assignment.reworkSession === 'prefer_resume' || prior && action?.session === 'prefer_resume')
        if (!(error instanceof NativeSessionUnavailable) || strict || !allowSwitch || !original || error.thread !== original ||
            execution.aborted || this.closed) throw error
        // Only a single, provably unsent load can be replaced. Do not re-run ambiguous work.
        const current = this.current(ticketId, assignmentId), last = current?.assignments.at(-1)
        const verified = prior && priorWorker(this.store, group, plan, envelope, step, origin)
        const before = verified ? verified.attempt : current?.assignments.at(-2)
        const source = verified ? verified.attempt : last?.resumeSourceId ? current?.assignments.find(a => a.id === last.resumeSourceId) : before
        if (!current || !source?.native || !last?.native || !before || last.native.state !== 'starting' ||
            last.native.thread_id || last.native.turn_id || last.native.requests?.length || last.resumeThreadId !== original ||
            last.native.configuration_hash !== source.native.configuration_hash || source.native.exit_unknown ||
            this.store.get('native-peer-pending:' + source.id) ||
            source.native.requests?.some(r => r.state === 'pending') || this.peers.busy(group.id, source.native.runtime, original) ||
            (verified ? source.id !== last.resumeSourceId : source.native.execution?.visibility !== last.native.execution?.visibility) ||
            last.native.execution?.visibility !== workerExecution(group, envelope, step).visibility ||
            this.store.cluster.groups.get(group.id)?.grant_id !== group.grant_id) throw error
        if (source.report?.state === 'ready') {
          if (source.native.state !== 'completed' || source.native.thread_id !== original || !source.native.turn_id ||
              before.report?.state !== 'ready' || before.native?.exit_unknown || before.native?.state !== 'completed') throw error
        } else if (verified || last.reworkReportId === source.id) {
          const returned = reportedBlock(verified ? verified.ticket : current, id => this.recovery(id),
            verified ? undefined : current.assignments.length - 2)
          if (returned?.assignment !== source.id || returned.thread !== original) throw error
        } else {
          const proof = replayProof(current, id => this.recovery(id), current.assignments.length - 2)
          if (proof?.thread !== original || proof.audit.side_effects === 'external_or_unknown') throw error
        }
        const observed = files.finish()
        const load = audit.result(error, false, audit.finish(envelope, own, observed))
        if (!load.session_unavailable || load.submission !== 'not_sent' || load.side_effects !== 'none' ||
            !observed || observed.partial || observed.files.length) throw error
        // The same assignment owns both the failed load and the new turn. No retry/budget mutation.
        this.store.atomic(() => {
          this.engine.authorizeTicketExecution(current)
          record('native.rework_session_unavailable', { thread_id: original, source_assignment_id: source.id, ...load })
          last.replacedThread = original
          if (repairing) snapshotInputs(last, true)
          delete last.resumeThreadId
          delete last.native!.resumption
          this.store.tickets.save(current)
        })
        delete assignment.resumeThreadId
        freshFrom = original
        assignment.replacedThread = original
        session.resumed_thread = undefined
        session.fresh_from_thread = original
        audit = toolAudit(scope_id)
        files = observe()
        const clean = JSON.parse(input)
        if (repairing) Object.assign(clean, handoffContext())
        delete clean.require_resume
        clean.instruction = turnInstructions(false, true)
        this.peers.close(assignmentId)
        result = await invoke(JSON.stringify(clean), true)
        if (result.thread_id === original || !result.turn_id?.trim()) throw new NativeSessionMismatch()
      }
      budget.finish()
      budget.close()
      // An adapter may return its first authoritative receipt with the result.
      // Never infer a resume from a submitted argument or from worker output.
      if (assignment.resumeThreadId && (assignment.resumeThreadId !== result.thread_id || !result.turn_id?.trim() || priorTurns.has(result.turn_id)))
        throw new NativeSessionMismatch()
      // Flush pending rename notifications from the last tool call, including an immediate restore.
      if (monitor?.changed()) await delay(30)
      phase = 'report'
      const output = parseWorkerResult(result.output, step)
      if (output.state === 'ready' && audit.incompleteAcp())
        throw new ClusterError(409, 'unverified_tool_receipt', '原生工具调用身份或终态未核实，未登记交付。')
      if (channel.close() || resourceResidual(this.store, lease.id)) throw new NativeExitUnconfirmed()
      const changes = files.finish()
      violation = check(output.delivery)
      finishWrites()
      if (abort.signal.aborted || this.closed || !stillAuthorized()) return
      let reportDiagnostic: ExecutionDiagnostic | undefined
      const interruption = output.state !== 'ready' ? saveRecovery(output.summary, true) : undefined
      if (verification) {
        verification.report_state = output.state
        const receipts = audit.finish(envelope, own, changes)
        const code = !result.thread_id?.trim() || !result.turn_id?.trim() ? 'session_missing'
          : (verifier && inputs.some(file => file.path) || round?.review_id || round?.incident_review) &&
              !receipts.audit.readonly && !receipts.audit.local && !receipts.audit.unknown
            ? 'independent_observation_missing'
          : interruption && (!interruption.tool_records_complete || interruption.error_class !== 'unknown'
            || interruption.side_effects === 'external_or_unknown') ? 'interruption_unverified' : undefined
        recordAudit(receipts, result, code)
        if (code || !receipts.complete || receipts.denied) {
          verification.review_cause = receipts.denied ? 'denied' : code ??
            (receipts.issues.some(row => row.code.startsWith('review_')) ? 'approval_unconfirmed' : 'tool_unconfirmed')
          const reason = { denied: '授权已被拒绝', session_missing: '会话或轮次编号缺失',
            independent_observation_missing: '独立补验缺少新的工具实测记录', interruption_unverified: '中断操作及其影响尚未核实',
            approval_unconfirmed: '自动审批与工具调用的对应关系或终态尚未核实',
            tool_unconfirmed: '操作终态或副作用尚未核实' }[verification.review_cause]
          verification.review_reason = reason + '，已保留原始检查，待独立复核，不自动重试。'
        }
      }
      if (output.state !== 'ready') {
        reportDiagnostic = diagnostic(output.summary, output.state === 'blocked' && !verification && interruption?.worker_report
          ? '总控可按报告安排授权范围内的返工和复验，执行员按新指令处理。'
          : '先核实报告、相关路径和已有操作，仅按当前授权和恢复资格处置。', true)
        record('execution.diagnostic', { ...reportDiagnostic })
      }
      let undeclared: NonNullable<typeof changes>['files'] = []
      if (output.state === 'ready') {
        const submitted = output.delivery?.files.map(file => projectFileScope(envelope.working_directory, projectHostPath(envelope.working_directory, file.path, envelope.environment))) ?? []
        const retained = delivery.unchangedOutputs(ticket).map(file => projectFileScope(envelope.working_directory, file.path!))
        const missing = (step.output_files ?? []).filter(path => ![...submitted, ...retained].includes(projectFileScope(envelope.working_directory, path)))
        if (step.write_paths !== undefined && submitted.some(file => !writing.some(path => pathsOverlap(projectFileScope(envelope.working_directory, path), file))))
          throw new ClusterError(409, 'handoff_incomplete', '提交文件超出声明写入范围，请补登记后再交接。')
        const otherOutput = (path: string) => delivery.candidates(group.id).some(file => {
          if (file.assignment_id === assignmentId || !file.path || projectFileScope(envelope.working_directory, file.path) !== projectFileScope(envelope.working_directory, path)) return false
          try { return fingerprint(projectFileScope(envelope.working_directory, path)).sha256 === file.sha256 } catch { return false }
        })
        if (!verifying) undeclared = (changes?.files ?? []).filter(file => !otherOutput(file.path) && !writing.some(path => pathsOverlap(projectFileScope(envelope.working_directory, path), projectFileScope(envelope.working_directory, file.path))))
        if (missing.length) throw new ClusterError(409, 'handoff_incomplete', `文件交接需要补登记：未提交声明的输出 ${missing.join('、')}。`)
      }
      if (isolation && output.state === 'ready') {
        checkProjectGrant()
        checkReports()
        if (channel.close() || resourceResidual(this.store, lease.id))
          throw new ClusterError(409, 'workspace_writers', '工作区仍有未确认的写入者，已停止集成。')
        try {
          const reportOnly = !verifying && !step.output_files?.length && !output.delivery?.files.length &&
            !output.blocks?.some(block => block.type === 'file') && !delivery.unchangedOutputs(ticket).length
          const next = sealAttempt(this.store, group, approved, isolation, () => !!stillAuthorized(),
            { ticketId, settled: audit.settled() }, reportOnly)
          if (next) record('workspace.frozen', { id: next.id, digest: next.digest, paths: next.paths })
        } catch (error) {
          // The worker returned and its writers stopped. A host merge refusal is neither a
          // transport interruption nor a worker-declared block. Preserve both observations.
          if (verification || !(error instanceof ClusterError) || error.code !== 'workspace_conflict') throw error
          saveRecovery(error)
          reportDiagnostic = diagnostic(error, '按当前需求在获准的工作区修复并复验。缺少取舍依据时请用户确认。')
          record('execution.diagnostic', { ...reportDiagnostic })
          record('workspace.conflict', { assignment_id: assignmentId, worker_state: output.state })
          output.state = 'blocked'
          output.summary += '\n' + error.message
          delete output.delivery
        }
      }
      const archive = approved.verification_reports && (isolation?.verifier || verifying && approved.workspace_access === 'direct') && verification &&
        !verification.review_reason && output.state === 'ready' && !readOnly
        ? { group, scope: approved, ticketId, assignmentId, validate: checkProjectGrant, delivery, agentName: configuration.agent.name,
          rootId: isolation?.candidate?.rootId ?? isolation?.work.rootId ?? lease.rootIdentity } : undefined
      commitWorkerReport(this.store, archive, () => {
        const display = envelope.environment?.kind === 'docker' ? output.blocks?.map(block =>
          (block.type === 'file' || block.type === 'image') && !/^(?:data:|artifact:|https?:)/i.test(block.source)
            ? { ...block, source: projectHostPath(envelope.working_directory, block.source, envelope.environment) } : block) : output.blocks
        const visualScope = { id: group.id, owner: group.owner, directory: envelope.working_directory }
        const prepared = agyImages
          ? agyImages.prepareBlocks(this.store, visualScope, display, output.summary)
          : { blocks: prepareVisuals(this.store, visualScope, display, output.summary), text: output.summary }
        const blocks = prepared.blocks
        const summary = violation ? prepared.text + '\n' + violation : prepared.text
        const fresh = this.current(ticketId, assignmentId)!
        // Only the event preview is bounded to 12,000. Preserve the complete redacted report for verification and handoff.
        const savedSummary = String(redactValue(summary, { secrets: this.settings.providerSecrets(), maxLength: Infinity,
          maxArrayItems: Infinity, omitKeys: ['reasoning'] }))
        if (output.state === 'ready' || verifying && output.delivery) {
          // Scrub free-form evidence without rewriting the IDs, path references or hashes used for authorization.
          if (verifying && output.delivery) {
            const evidence = output.delivery, secrets = this.settings.providerSecrets()
            for (const activity of evidence.runtime_changes ?? [])
              activity.paths = activity.paths.map(path => String(redactValue(path, { secrets })))
            const fields = new Set(['method', 'evidence', 'input', 'expected', 'actual', 'reproduce', 'untested',
              'difference', 'rationale', 'activity', 'ownership', 'stopped', 'resolution'])
            const rows = [...evidence.checks, ...evidence.workspace_checks ?? [], ...evidence.checks.flatMap(c => c.review_of ? [c.review_of] : []),
              ...evidence.scenarios ?? [], ...evidence.runtime_changes ?? [], ...evidence.incident_reviews ?? []]
            for (const row of rows) {
              const entries = Object.entries(row).filter(([key]) => fields.has(key))
              const cleaned = redactValue(entries.map(([, value]) => value), { secrets, maxLength: Infinity, omitKeys: ['reasoning'] }) as string[]
              Object.assign(row, Object.fromEntries(entries.map(([key], i) => [key, cleaned[i]])))
            }
          }
          phase = 'registration'
          submission = { summary: prepared.text, artifact_ids: output.delivery?.checks.map(c => c.artifact_id) ?? [],
            item_ids: output.delivery?.scenarios?.map(s => s.item_id) ?? [] }
          this.engine.recordTaskOutput(ticketId, assignmentId, { summary: savedSummary, delivery: output.delivery, blocks, verification })
        }
        if (reportDiagnostic) fresh.assignments.at(-1)!.native!.diagnostic = reportDiagnostic
        Object.assign(fresh.assignments.at(-1)!.native!, { state: output.state === 'ready' ? 'completed' : 'failed', thread_id: result.thread_id, turn_id: result.turn_id,
          resumption: assignment.resumeThreadId ? 'confirmed' : ticket.assignments.length > 1 || predecessor ? 'fresh' : undefined })
        if (freshFrom && (repairing || prior) && freshFrom !== result.thread_id) {
          const switched = fresh.assignments.at(-1)!.native!.switched ?? { from: freshFrom, at: new Date().toISOString() }
          fresh.assignments.at(-1)!.native!.switched = switched
          record('native.rework_switched', { ...switched, to: result.thread_id, turn_id: result.turn_id })
        }
        this.store.tickets.save(fresh)
        this.collaboration(ticketId, assignmentId, 'reply', summary, output.state, false, blocks)
        if (verification && output.state === 'ready' && !verification.review_reason) {
          for (const write of writtenReports(envelope, own, audit.completedEdits(), changes))
            record('verification.report_written', { ...write, path: String(this.visible(write.path)) })
        }
        this.engine.turnEnded(ticketId, assignmentId)
        this.engine.report(ticketId, { state: output.state, summary: savedSummary, ...(blocks ? { blocks } : {}) })
        if (output.state !== 'ready') this.blockGroup(group.id, ticketId, assignmentId, summary)
        if (output.state === 'ready' && undeclared.length > 0) {
          const latest = this.store.cluster.groups.get(group.id)!
          const paths = undeclared.map(file => file.path)
          this.store.cluster.events.add({ task_group_id: latest.id, at: new Date().toISOString(), version: latest.version,
            type: 'file.undeclared_observed', data: { ticket_id: ticketId, assignment_id: assignmentId, paths,
              reason: '观察到工作区存在声明范围外的文件变化（可能来自并行运行的外部工具或其他修复），未阻断当前交接：' + paths.join('、') } })
        }
      })
      phase = 'scheduling'
      submission = undefined
      // Whichever verifier finishes last can now reconcile the pair. An
      // unavailable observation must not roll back a completed worker report.
      if (verification && output.state === 'ready' && !verification.review_reason) {
        try {
          this.store.atomic(() => saveVerifierReportReviews(this.store, this.store.cluster.groups.get(group.id)!, new Date().toISOString(), true))
        } catch { record('verification.parallel_review_failed', { code: 'report_evidence_unavailable' }) }
      }
      this.fileReview.sync()
      if (output.state === 'ready') this.engine.dispatchTaskGroup(group.id)
      const scheduled = this.store.cluster.groups.get(group.id)
      if (output.state !== 'ready' || scheduled && scheduled.stage !== 'verifying' && delivery.needsResult(scheduled, ticketId))
        this.effects.enqueue('communication', assignmentId, { ticketId, assignmentId })
    } catch (error) {
      if (!started) { defer(error); return }
      exitUnknown = error instanceof NativeExitUnconfirmed
      if (error instanceof NativeExitUnconfirmed && error.priorOwner) priorOwner = digest(error.priorOwner)
      if (clock?.signal.aborted) {
        const timeout = clock.signal.reason as ExecutionTimeout
        record('native.execution_timeout', { phase: timeout.phase })
        if (!exitUnknown && !(error instanceof NativeSessionMismatch)) error = timeout
      }
      if (phase === 'runtime' && error instanceof ClusterError && error.code.startsWith('verification_')) phase = 'report'
      try { violation ||= check() }
      catch (secondary) { observationError = String(this.visible(secondary instanceof Error ? secondary.message : '文件变化核对失败')) }
      const recovery = saveRecovery(error)
      const unconfirmed = assignment.resumeThreadId &&
        this.store.tickets.get(ticketId)?.assignments.find(a => a.id === assignmentId)?.native?.resumption !== 'confirmed'
      const action = strict && unconfirmed ? '严格接续未完成，已暂停。不得切换会话，请核对原生回执或修订计划。'
        : recovery.session_unavailable ? '尚未创建新会话。只有核对历史操作和文件通过后，才能手动申请在原计划内另开会话。'
        : submission ? '本次登记未提交。核对交接范围、成员、版本及副作用，保留有效证据，仅补齐缺口。未决操作不得重放。'
        : recovery.submission === 'not_sent' && recovery.side_effects === 'none' ? '已确认未发送。核对启动条件后按恢复资格处理。'
        : '先核对原生会话、文件和副作用，仅按当前恢复资格继续，未确认的操作不得重发。'
      const failure = diagnostic(error, action)
      if (unconfirmed && (strict || error instanceof WorkerResumeBindingError || recovery.session_unavailable))
        record('native.session.paused', { step_id: step.id, reason: recovery.session_unavailable ? 'unavailable' :
          error instanceof WorkerResumeBindingError ? 'incompatible' : 'unconfirmed', message: failure.message })
      record('execution.diagnostic', { ...failure })
      if (!abort.signal.aborted && !this.closed && stillAuthorized()) {
        const message = [failure.message, violation, failure.observation_error, action].filter(Boolean).join('\n')
        this.block(ticketId, assignmentId, message, error instanceof NativeSessionMismatch, failure)
      }
    } finally {
      const pending = channel?.close()
      if (pending || resourceResidual(this.store, lease.id)) exitUnknown = true
      // On an unknown exit keep acceptance suspended. An ordinary failure still releases untouched files.
      this.peers.close(assignmentId)
      clock?.close()
      monitor?.close()
      if (!exitUnknown) finishWrites()
      if (scratch) {
        try {
          if (exitUnknown) throw new Error('无法确认退出')
          await scratch.cleanup()
          this.activeScratchDirs.delete(scratch.path)
          this.store.delete(scratchKey)
        } catch {
          // Keep the durable ownership record, but never hide a replacement or residual tree from future scans.
          this.activeScratchDirs.delete(scratch.path)
          record('verification.scratch_retained', { path: scratch.relative, reason: '无法确认进程退出或临时目录安全清理，请人工核对，未自动再次删除。' })
        }
      }
      this.concurrentWrites.delete(assignmentId)
      this.scratchNames.delete(assignmentId)
      this.active.delete(assignmentId); this.fileWaits.delete(assignmentId); this.effects.kick(); this.expire(ticketId, assignmentId)
      if (abort.signal.aborted || exitUnknown) this.store.atomic(() => {
        const fresh = this.store.tickets.get(ticketId), previous = fresh?.assignments.find(item => item.id === assignmentId)
        const native = previous?.native
        if (exitUnknown) {
          this.retainExit(ticket, assignmentId, step, envelope, priorOwner)
          if (fresh && native) { native.exit_unknown = true; this.store.tickets.save(fresh) }
          return
        }
        // Reopening a reported defect releases the old execution handle. Its terminal
        // worker report and the corresponding native acknowledgement remain immutable.
        if (native?.state === 'failed' && previous?.endedReason === 'retried' && previous.report && native.turn_id) return
        if (fresh && native && (!this.closed || fresh.ended?.outcome === 'stopped')) {
          if (native.resumption === 'requested') native.resumption = 'unconfirmed'
          native.state = 'stopped'; this.store.tickets.save(fresh)
        }
      })
      const released = resources.finish(lease, exitUnknown)
      if (isolation) {
        try {
          if (!released) {
            if (!isolation.borrowed) transitionWorkspace(this.store, isolation.work.id, 'uncertain')
          } else if (!isolation.borrowed && loadWorkspace(this.store, isolation.work.id).state === 'running') {
            transitionWorkspace(this.store, isolation.work.id, 'stopped', {
              attempt: { ticketId, settled: audit.settled() && !observationError && !violation },
            })
          }
          else if (!this.closed && this.store.tickets.get(ticketId)?.ended?.outcome === 'completed') {
            this.publishing.set(assignmentId, abort)
            this.effects.kick()
            try { await finishAttempt(this.store, group, approved, isolation, abort.signal) }
            finally { this.publishing.delete(assignmentId) }
          }
        } catch (error) {
          record('workspace.review_required', { reason: error instanceof ClusterError ? error.code : 'publication_unconfirmed' })
        } finally {
          const loan = isolation.borrowed
          if (started && loan && released && !this.store.get(scratchKey)) this.store.atomic(() => {
            for (const id of loan.targetReleased || !loan.candidate ? [loan.work.id] : [loan.work.id, loan.candidate.targetId])
              referenceWorkspace(this.store, id, 'verification:' + assignmentId, false)
          })
        }
      }
      // Absence from the in-process map is not proof of exit. Only the old adapter can acknowledge it.
      this.store.atomic(() => {
        const current = this.store.cluster.groups.get(group.id)
        if (!current?.draining_assignments?.includes(assignmentId)) return
        if (exitUnknown) current.blocker = '旧版进程退出结果未知，请核对原生会话和文件。新版未自动派发。'
        else {
          const scoped = !!current.draining_steps
          if (scoped) delete current.draining_steps![assignmentId]
          current.draining_assignments = current.draining_assignments.filter(id => id !== assignmentId)
          if (!current.draining_assignments.length) {
            delete current.draining_assignments
            delete current.draining_steps
          }
          if ((scoped || current.dispatch_pending) && !this.closed) this.store.afterCommit(() => this.engine.dispatchTaskGroup(group.id))
        }
        this.store.cluster.groups.save(current)
      })
      this.finishCancellation(group.id)
    }
  }
  private blockGroup(taskId: string, ticketId: string, assignmentId: string, message: string): void {
    const group = this.store.cluster.groups.get(taskId)!
    group.stage = 'waiting_input'; group.blocker = String(this.visible(message)); group.version++; this.store.cluster.groups.save(group)
    this.store.cluster.events.add({ task_group_id: taskId, version: group.version, at: new Date().toISOString(),
      type: 'execution.worker_blocked', version_impact: 'work_item', data: { ticket_id: ticketId, assignment_id: assignmentId } })
    this.engine.dispatchTaskGroup(taskId)
  }
  private block(ticketId: string, assignmentId: string, message: string, mismatch = false, diagnostic?: ExecutionDiagnostic): void {
    this.store.atomic(() => {
      const ticket = this.store.tickets.get(ticketId), assignment = ticket?.assignments.find(item => item.id === assignmentId)
      if (!ticket?.cluster || ticket.assignments.at(-1)?.id !== assignmentId || !assignment?.native || ticket.ended) return
      const interrupted = assignment.native.state === 'interrupted'
      if (mismatch) {
        delete assignment.native.thread_id
        delete assignment.native.turn_id
      }
      if (assignment.resumeThreadId && (mismatch || assignment.native.resumption !== 'confirmed')) {
        assignment.native.resumption = 'unconfirmed'
        message = '未确认续接原会话。' + message
      }
      if (diagnostic) assignment.native.diagnostic = diagnostic
      assignment.native.state = 'interrupted'; assignment.native.error = message; assignment.report = { state: 'blocked', summary: message, at: new Date().toISOString() }
      this.store.tickets.save(ticket)
      if (!interrupted) this.collaboration(ticketId, assignmentId, 'reply', message, 'blocked', true)
      this.blockGroup(ticket.cluster.taskGroupId, ticketId, assignmentId, message)
      this.effects.enqueue('communication', assignmentId, { ticketId, assignmentId })
    })
  }
  private finishCancellation(taskId?: string): void {
    if (!this.closed && taskId && ![...this.active.values()].some(item => item.taskId === taskId)) this.engine.taskGroupCancelled(taskId)
  }
  recover(): void {
    const pendingChildren = unsettledAssignments(this.store)
    for (const key of this.store.keys('verify-scratch:')) {
      const item = this.store.get<{ taskId: string; path: string; assignmentId: string }>(key)!
      const group = this.store.cluster.groups.get(item.taskId)
      if (group && !this.active.has(item.assignmentId)) this.store.cluster.events.add({ task_group_id: item.taskId,
        at: new Date().toISOString(), version: group.version, type: 'verification.scratch_retained',
        data: { assignment_id: item.assignmentId, path: item.path, reason: '上次验证临时区可能残留，请人工核对，未自动删除。' } })
    }
    for (const ticket of this.store.tickets.list()) for (const assignment of ticket.assignments) {
      if (this.active.has(assignment.id)) continue
      const native = assignment.native, thread = native?.thread_id ?? assignment.resumeThreadId
      const orphan = native && thread && ['starting', 'running'].includes(native.state) &&
        runtimePool(this.store)?.exitPending(native.runtime, thread)
      if (assignment.native && (pendingChildren.has(assignment.id) || orphan)) {
        assignment.native.exit_unknown = true
        this.store.tickets.save(ticket)
      }
      const executed = assignment.native?.execution
      if (assignment.native?.exit_unknown && executed) {
        const envelope = this.store.cluster.envelopes.get(executed.envelope_id)
        const step = ticket.cluster?.supplement?.step ?? this.store.cluster.plans.get(executed.plan_id)?.steps.find(s => s.id === ticket.cluster?.stepId)
        if (envelope && step) this.retainExit(ticket, assignment.id, step, envelope)
      }
      // Earlier hosts could consume the effect on preflight failure. Restore only never-started work to dependency scheduling.
      if (ticket.cluster && !ticket.ended && assignment.state === 'pending' && !assignment.deferred && !assignment.native && !this.effects.pending('launch', assignment.id))
        this.engine.deferTaskLaunch(ticket.id, assignment.id)
      if (assignment.native && ticket.assignments.at(-1)?.id === assignment.id && !ticket.ended && ['starting', 'running'].includes(assignment.native.state)) {
        this.engine.recordReworkDispatch(ticket.id, assignment.id, 'interrupted')
        this.block(ticket.id, assignment.id, '主机退出中断了原生会话，结果待核对；没有自动重发。')
      }
      this.expire(ticket.id, assignment.id)
    }
    const edits = new Set(this.store.keys('cluster-file-edit:').map(key => this.store.get<WriteReservation>(key)?.task_id))
    for (const group of this.store.cluster.groups.list()) {
      if (edits.has(group.id)) new TaskDelivery(this.store, () => new Date().toISOString()).refresh(group.id)
      if (group.stage === 'running' || group.dispatch_pending && !group.draining_assignments?.length
        || group.stage === 'waiting_input' && !group.paused && group.blocked_items?.some(b => b.kind !== 'preflight'))
        this.engine.dispatchTaskGroup(group.id)
      else if (group.stage === 'cancelling') this.finishCancellation(group.id)
    }
  }
  close(): void {
    this.closed = true
    this.unsubscribe()
    this.fileReview.close()
    for (const pending of this.publishing.values()) pending.abort()
    for (const item of this.active.values()) item.abort.abort()
    for (const request of this.requests.values()) request.reject(new Error('原生请求已随宿主关闭。'))
    this.requests.clear()
  }
}
