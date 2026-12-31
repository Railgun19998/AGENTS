/** Codex App Server sessions, including scoped dynamic tools. */
import { spawnEnvironment } from './environment-process.ts'
import { executionGit, spawnWithGitGuard } from './worktree-runtime.ts'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { NativeExitUnconfirmed, useNativeRuntime } from '../../cluster/runtime-pool.ts'
import { canonical, fileObjectId } from '../../cluster/file-storage.ts'
import { projectFileScope } from '../../cluster/file-handoff.ts'
import { assertCommandWorkspace } from './resource-tools.ts'
import { bindDirectFiles, directFileInstructions, directFileTools, mixedFileInstructions } from './direct-files.ts'
import { commandTemp, confirmCodexTools } from './codex-direct.ts'
import { commandPurpose, investigationCapability, markInvestigation, type InvestigationCapability } from '../../cluster/investigation-tools.ts'
import { autoReviewMetadata, codexAudit, codexBuiltInDelegation, codexCalls, codexItems, codexTools, receiptId } from './codex-tools.ts'
import { messageQuestions, workerClarification } from './codex-worker-questions.ts'
import { ResidentCli } from './resident-cli.ts'
import { isAbsolute, relative, resolve } from 'node:path'
import type { AgentRole } from '../../cluster/model.ts'
import type { ReasoningConfiguration } from '../../cluster/configuration-model.ts'
import { runtimeEnvironment } from '../../cluster/network.ts'
import { runtimeEntry } from '../../cluster/runtime-entry.ts'
import { networkOnly, projectOperation } from '../../cluster/operation-scope.ts'
import { BeforePromptFailure, BeforePromptTimeout, EphemeralLeaseMiss, NativeSessionMismatch, NativeSessionUnavailable, missingNativeSession, executionInstructions, inlineDelivery, nativePrompt, type AttachmentDelivery, type NativeSession } from './native-session.ts'
import { agentInstructions, HOST_ACTION_TEXT_INSTRUCTIONS, HOST_ONLY_TEXT_INSTRUCTIONS } from './agent-instructions.ts'
import { attachmentImages, attachmentText, imageUrl, AttachmentError } from '../../cluster/attachments.ts'
import { codexTokens } from '../../cluster/token-usage.ts'
import { SINGLE_AGENT_INSTRUCTIONS } from './single-agent.ts'
import { isDeepStrictEqual } from 'node:util'
import { codexChatSchema } from './codex-chat-schema.ts'
import { answerValues, UserQuestionsSchema } from './user-questions.ts'
import { requestInput, requestInputTool } from './request-input.ts'
import { formattedRun } from './output-format.ts'
import { runtimeTimeout } from '../execution-clock.ts'
import { outputParser, visibleText, type VisibleOutputParser } from './visible-output.ts'
import { reportAssistantText, reportProgress, reportThoughtBoundary, type ProgressUpdate } from '../../cluster/progress-broadcast.ts'
export { ROLE_INSTRUCTIONS, COMMUNICATION_INSTRUCTIONS } from '../../cluster/agent-defaults.ts'

export interface ReasoningResult { output: unknown; thread_id: string; turn_id: string; native_output?: false }
/** The App Server can only grant permissions for the whole turn. Do not add
 * a filesystem root, hidden workspace metadata or a second command scope. */
function withinProject(root: string, params: Record<string, unknown>) {
  if (!projectOperation(root, 'item/permissions/requestApproval', params)) return false
  const files = (params.permissions as { fileSystem: { read?: string[]; write?: string[] } }).fileSystem
  try {
    return [...files.read ?? [], ...files.write ?? []].every(path =>
      projectFileScope(root, relative(root, path) || '.') === canonical(path))
  } catch { return false }
}
export interface SteeringAck {
  state: 'delivered' | 'rejected' | 'unknown'
  code: string
  message: string
  timed_out_at?: string
  delivered_attachments?: AttachmentDelivery[]
}
export interface SteeringDelivery extends Omit<SteeringAck, 'state'> {
  state: SteeringAck['state'] | 'queued'
  confirmation?: Promise<SteeringAck>
  /** After an unknown receipt, resolves with a matched native response or undefined on close. */
  late_confirmation?: Promise<SteeringAck | undefined>
}
export interface LiveTurn {
  thread_id: string; turn_id: string
  delivery?: 'native' | 'next_step' | 'next_turn'
  /** Host-only attachment bookkeeping. Never serialize this context into a native prompt. */
  steer(text: string, attachments?: import('../../cluster/attachment-model.ts').ModelAttachment[],
    context?: { input_id?: string; original: string; peer_question?: true; peer_check?: () => void }): Promise<SteeringDelivery>
}
export interface Reasoner {
  readonly supportsSteering?: boolean
  readonly capabilities?: { steer: 'native' | 'next_step' | 'next_turn' | 'unsupported' | 'unknown'; intermediate: 'native' | 'explicit' | 'unsupported' | 'unknown'; attribution: 'native' | 'explicit' | 'unknown'; streaming: boolean
    investigation?: InvestigationCapability; text?: boolean; host_tools?: boolean }
  run(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal, configuration?: ReasoningConfiguration, session?: NativeSession,
    observe?: (turn?: LiveTurn) => void): Promise<ReasoningResult>
}
/** Represents a rejected Codex protocol request. */
class RpcRejection extends Error {}
/** Detected before thread creation. Never transition a running thread to a different sandbox. */
class ConfiguredSandboxRequired extends Error {}

/** Read only public App Server reasoning text, never encrypted reasoning state. */
export function codexProgress(method: string, params: any, streamed?: ReadonlySet<'summary' | 'text'>): ProgressUpdate[] {
  const source = { thread_id: params.threadId, message_id: params.itemId ?? params.item?.id }
  if (['item/reasoning/summaryTextDelta', 'item/reasoning/textDelta'].includes(method) && typeof params.delta === 'string')
    return [{ ...source, kind: 'thinking', text: params.delta }]
  if (method !== 'item/completed') return []
  if (params.item?.type === 'reasoning') {
    const text = [!streamed?.has('summary') ? params.item.summary : undefined,
      ...streamed?.has('text') ? [] : [params.item.content, params.item.text]].flatMap(value => typeof value === 'string' ? [value]
      : Array.isArray(value) ? value.flatMap(block => typeof block === 'string' ? [block] : typeof block?.text === 'string' ? [block.text] : []) : []).join('\n')
    return text ? [{ ...source, kind: 'thinking', text, state: 'completed' }] : []
  }
  return params.item?.type === 'agentMessage' && params.item.phase && params.item.phase !== 'final_answer' && typeof params.item.text === 'string'
    ? [{ ...source, kind: 'progress', text: params.item.text, state: 'completed' }] : []
}

/** Only protocol error categories and numeric status codes enter task history; raw diagnostics can contain secrets. */
function errorReason(info: unknown, message?: unknown): string | undefined {
  const reasons: Record<string, string> = { contextWindowExceeded: '上下文长度超过模型限制', sessionBudgetExceeded: '会话预算已用尽',
    usageLimitExceeded: '账号使用额度已用尽', rateLimitExceeded: '请求频率超过限制', modelNotFound: '所选模型不存在或不可用',
    unauthorized: '账号认证失败，请检查登录状态', badRequest: '请求参数或输出格式被服务拒绝',
    serverOverloaded: '模型服务过载', flexUnavailable: '所选服务暂不可用', internalServerError: '模型服务内部错误',
    sandboxError: '运行时沙箱发生错误', httpConnectionFailed: '模型服务连接失败',
    responseStreamConnectionFailed: '模型输出流连接失败', responseStreamDisconnected: '模型输出流中断',
    responseTooManyFailedAttempts: '运行时连接重试次数已耗尽' }
  const key = typeof info === 'string' ? info : info && typeof info === 'object' ? Object.keys(info)[0] : undefined
  if (!key || !Object.hasOwn(reasons, key)) {
    // Some service rejections arrive as `other` with a JSON error body. Read only an allowlisted code, never expose its message.
    if (typeof message === 'string') try {
      const body = JSON.parse(message)
      if (body?.error?.code === 'invalid_json_schema')
        return `输出 JSON Schema 被服务拒绝${body.status === 400 ? '（HTTP 400）' : ''}`
    } catch { /* Unknown or unstructured diagnostics remain private. */ }
    return
  }
  const status = typeof info === 'object' && info ? (info as Record<string, { httpStatusCode?: unknown }>)[key]?.httpStatusCode : undefined
  return `${reasons[key]}${typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? `（HTTP ${status}）` : ''}`
}

/** Starts one owned stdio child per call, disables inherited tools, and always closes that child. */
export class CodexReasoner implements Reasoner {
  readonly supportsSteering = true
  get capabilities() { return { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false,
    investigation: investigationCapability(this.run), text: !!investigationCapability(this.run), host_tools: !!investigationCapability(this.run) } as const }
  constructor(private readonly options: { directory?: string; binary?: string; prefix?: string[]; timeout_ms?: number; steer_timeout_ms?: number;
    startup_timeout_ms?: number; idle_timeout_ms?: number } = {}) {}
  async run(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal, configuration?: ReasoningConfiguration, session?: NativeSession,
    observe?: (turn?: LiveTurn) => void): Promise<ReasoningResult> {
    const result = await formattedRun(schema, signal, runtimeTimeout(session, this.options.timeout_ms, 15 * 60000), configuration, session,
      async abort => {
        try { return await this.runRaw(role, input, schema, abort, configuration, session, observe) }
        catch (error) {
          if (!(error instanceof ConfiguredSandboxRequired)) throw error
          return this.runRaw(role, input, schema, abort, configuration, session, observe, undefined, true)
        }
      },
      (report, abort, config) => this.runRaw(role, report, schema, abort, config, undefined, undefined, session))
    return result
  }
  private async runRaw(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal, configuration?: ReasoningConfiguration, session?: NativeSession,
    observe?: (turn?: LiveTurn) => void, textContext?: Pick<NativeSession, 'directory' | 'environment'>,
    configuredSandbox = false): Promise<ReasoningResult> {
    if (signal.aborted) throw new Error('总控请求已取消。')
    input = attachmentText(input, configuration?.attachments)
    const images = attachmentImages(configuration?.attachments)
    const environment = session?.environment ?? textContext?.environment
    if (session) session = bindDirectFiles(session, signal, 'Codex')
    const bounded = session?.resourceBoundary === 'workspace'
    if (bounded && session?.permission_mode === 'full' && !((session.isolated_workspace || session.direct_workspace && session.assertWork) && session.resource && session.resourcePaths?.length))
      throw new Error('Codex 完全访问需要已授权的工作区和可写范围，未启动。')
    if (bounded && session?.formal_worker && !session.read_only && !session.resourcePaths)
      throw new Error('Codex 工作项缺少已批准的写入范围，未启动。')
    const paths = bounded && session && !session.read_only && !session.peer_answer ? session.resourcePaths ?? ['.'] : []
    if (bounded && session && !session.read_only && !paths.length) session = { ...session, read_only: true }
    const project = resolve(session?.directory ?? textContext?.directory ?? this.options.directory ?? '.local-cluster/planning')
    // workspaceWrite implicitly includes cwd. Put cwd inside the grant, never
    // use an unapproved project root with a narrower writableRoots list.
    const roots = (paths.includes('.') ? ['.'] : paths).map(path => {
      const host = resolve(project, path)
      if (projectFileScope(project, path) !== canonical(resolve(realpathSync(project), path)) ||
        !lstatSync(host, { throwIfNoEntry: false })?.isDirectory())
        throw new Error('Codex 原生可写范围必须是已存在的目录。单文件或待创建目录请使用受控文件工具，未扩大为项目根目录。')
      if (environment?.kind === 'docker' && path !== '.') throw new Error('容器内 Codex 无法核实缩小后的启动目录，未执行。')
      return { host, path, id: fileObjectId(host), runtime: environment?.kind === 'docker' ? environment.directory : host }
    })
    const validateRoots = () => {
      signal.throwIfAborted()
      session?.assertWork?.()
      for (const root of roots) if (fileObjectId(root.host) !== root.id ||
        projectFileScope(project, root.path) !== canonical(realpathSync(root.host))) throw new Error('Codex 已授权目录发生变化，未提交任务。')
    }
    for (const root of roots) await assertCommandWorkspace({ ...session!, directory: root.host }, validateRoots)
    const hostDirectory = roots[0]?.host ?? project
    const directory = environment?.kind === 'docker' ? environment.directory : hostDirectory
    const projectRoots = bounded ? roots.map(r => r.runtime) : [directory]
    const directFiles = !!session && directFileTools(session)
    const workerWrite = bounded && role !== 'verifier' && session?.formal_worker && session.direct_workspace && !session.peer_answer &&
      !session.purpose && !session.read_only && roots.length > 0
    const git = executionGit(session)
    if (bounded) validateRoots()
    else mkdirSync(hostDirectory, { recursive: true })
    const binary = environment?.kind === 'docker' ? 'codex' : runtimeEntry('codex_app_server', configuration?.runtime.path || this.options.binary).path
    if (!binary) throw new Error('找不到 Codex 可执行文件，请安装或设置 CLUSTER_CODEX_BINARY。')
    const agent = configuration?.agent
    const tier = agent?.runtime === 'codex_app_server' ? agent.service_tier : undefined
    // Standard must override even a global Fast default.
    const speed = tier ? { serviceTier: tier } : {}
    const inquiry = new AbortController()
    // Without isolation Codex's file-access path also exposes command execution.
    // A missing bundle must not select the business execution profile.
    const bundle = session?.investigation_tools
    if (session?.purpose === 'master_readonly' && !bundle)
      throw new Error('Codex 缺少本轮隔离工具配置，未开放命令或项目文件读取。')
    const askIsolated = bundle && session?.purpose === 'master_readonly' && !session.formal_worker && !session.peer_answer && !configuration?.auxiliary_instruction
      ? configuration?.ask_user : undefined
    // Isolated App Server sessions expose only explicitly registered dynamic tools.
    // Add one host question without modifying the read bundle or its child scope.
    const tools = codexTools(bundle && askIsolated ? { ...session!, investigation_tools: {
      ...bundle, definitions: [...bundle.definitions, requestInputTool],
      execute: (name, args, owner) => name === requestInputTool.name
        ? requestInput(askIsolated, args, AbortSignal.any([inquiry.signal, signal])) : bundle.execute(name, args, owner),
    } } : session), calls = codexCalls(tools)
    const isolated = !!tools.investigation
    if (tools.command && (agent?.runtime !== 'codex_app_server' || !commandPurpose(configuration) || directory !== session?.directory))
      throw new Error('Codex 只读命令未获本轮授权。')
    // A peer reply borrows its producer's process. Keep the process policy stable
    // and reject attempts to request a user decision in that particular turn.
    const ask = !isolated && !configuration?.auxiliary_instruction
      && (!!configuration?.ask_user || !!session && session.purpose !== 'master_readonly')
    // A marketplace refresh can start git before thread/start applies its tool policy.
    // Disable it at launch wherever integrations are already excluded.
    // Match the producer's original sandbox on thread/resume. The answer turn
    // always uses readOnly, network off, no approvals and no integrations.
    const transport = session?.peer_answer && !bounded && !isolated ? session.peer_transport ?? session : session
    // Native auto_review can issue a terminal denial before the host sees an RPC.
    // Route single operations to the host in all three modes. An interactive
    // thread must still attest to the same isolated roots and network grant.
    const reviewer = 'user'
    const auto = !isolated && transport?.permission_mode === 'auto'
    // An App Server command approval can leave workspaceWrite. A linked tree
    // must never extend its grant to the host's private or common Git directory.
    const review = bounded && !git && !isolated && session?.host_review === true && !!session.permission_mode &&
      !!session.direct_workspace && !!session.resource && session.purpose !== 'master_readonly' &&
      !!session.assertWork && !session.read_only && session.network_access && !session.peer_answer &&
      environment?.kind !== 'docker'
    const directApproval = review && !session?.formal_worker && session?.resourcePaths?.length === 1 && session.resourcePaths[0] === '.'
    const commandReview = review && workerWrite
    const policy = session && (!bounded || directApproval || commandReview) && !isolated && session.purpose !== 'master_readonly' ? 'on-request' : 'never'
    const noIntegrations = bounded || isolated || !transport || !transport.network_access || transport.read_only
    const requireWindows = tools.command || bounded && process.platform === 'win32' && environment?.kind !== 'docker'
    const identity = [binary, this.options.prefix, hostDirectory, tier || '', tools.investigation?.identity, session?.host_tools?.identity,
      tools.dynamicTools, transport?.no_subagents, session?.formal_worker, noIntegrations, !!ask, bounded, projectRoots, policy, reviewer, ...session?.direct_workspace ? ['direct'] : [],
      review ? session?.permission_mode : undefined, ...git ? [git.id] : []]
    const resumed = session?.resumed_thread ?? configuration?.text_session?.id
    if (isolated && !session?.read_only) throw new Error('隔离调查仅限原生只读线程。')
    const acquire = () => useNativeRuntime(configuration, 'codex', identity, signal, resumed, () => {
      const env = { ...runtimeEnvironment(configuration?.proxy) }
      if (isolated || !session) {
        env.GIT_ALLOW_PROTOCOL = ''
        env.GIT_TERMINAL_PROMPT = '0'
      }
      const child = spawnWithGitGuard(git, env, guarded => spawnEnvironment(binary, [...(this.options.prefix ?? []), 'app-server', '--stdio',
        ...requireWindows && !configuredSandbox ? ['-c', 'windows.sandbox=unelevated'] : [],
        '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false', '-c', 'features.multi_agent_v2_dynamic_tools=false',
        '-c', 'features.default_mode_request_user_input=' + !!ask,
        ...noIntegrations || session?.peer_answer ? ['-c', 'features.plugins=false', '-c', 'features.remote_plugin=false', '-c', 'features.apps=false'] : [],
        ...session && !isolated && !session.peer_answer && !bounded ? [] : ['-c', 'features.hooks=false', '-c', 'notify=[]']],
        { cwd: hostDirectory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: guarded }, environment))
      let temp: ReturnType<typeof commandTemp> | undefined
      const connection = new ResidentCli(child, { close: () => temp?.close() }, !environment || environment.kind === 'local')
      return Object.assign(connection, {
        started: undefined as any, answerOnly: !!session?.peer_answer, hasIntegrations: false,
        scratch: () => temp ??= commandTemp(),
      })
    })
    let lease = await acquire()
    // A turn sandbox cannot revoke MCP, plugins or hooks inherited by a process.
    // Keep ordinary residents, but reload this same thread if the process policy conflicts.
    if (lease.warm && (session?.peer_answer ? lease.resource.hasIntegrations : lease.resource.answerOnly)) {
      await lease.release()
      lease = await acquire()
    }
    if ((isolated || session?.host_tools && !(session.formal_worker && directFiles)) && resumed && !lease.warm) {
      // Input-scoped investigation and chat tools have no durable worker binding.
      try { await lease.release() } catch { throw new NativeExitUnconfirmed() }
      throw new EphemeralLeaseMiss(resumed)
    }
    const conn = lease.resource, { child, lines } = conn
    conn.isolatedTurnComplete = false
    let retain = false
    let threadId = '', turnId = '', terminal = false, bytes = 0
    let turnSubmitted = false
    const pendingUsage = new Map<string, any>()
    const messages = new Map<string, string>()
    const finalMessages = new Set<string>()
    const visible = new Map<string, VisibleOutputParser>()
    const reasoningStreamed = new Map<string, Set<'summary' | 'text'>>()
    const progressMessages = new Set<string>()
    const startedBeforeAck = new Set<string>()
    let pendingGuidanceReplies = 0
    const commentary = (item: any, text: string, current = false) => {
      if (progressMessages.has(item.id)) return
      progressMessages.add(item.id)
      const guided = pendingGuidanceReplies > 0 && item.phase === 'commentary' && !startedBeforeAck.has(item.id)
      startedBeforeAck.delete(item.id)
      const source = configuration?.on_peer_text && (!current || item.phase !== 'commentary' || !item.id)
        ? { ...configuration, on_peer_text: undefined } : configuration
      if (reportAssistantText(source, guided, text, threadId, item.id) === 'native_message')
        pendingGuidanceReplies = Math.max(0, pendingGuidanceReplies - 1)
    }
    const completedMessage = (item: any, text: string, current = false) => {
      if (progressMessages.has(item.id)) return
      if (configuration?.output_mode === 'text') {
        // Older servers omit phase. Keep only the latest candidate pending and
        // release each prior message exactly once, even when turn/completed echoes it.
        for (const [id, body] of messages) if (id !== item.id) {
          commentary({ id }, body)
          messages.delete(id)
        }
      }
      if (!item.phase || item.phase === 'final_answer') messages.set(item.id, text)
      else commentary(item, text, current)
    }
    const pending = new Map<number, { method: string; resolve: (value: any) => void; reject: (error: Error) => void }>()
    const commands = new Set<string>()
    let complete!: (value: unknown) => void, fail!: (error: Error) => void
    const finished = new Promise<unknown>((yes, no) => { complete = yes; fail = no })
    // A protocol failure may arrive before the setup RPCs finish.
    void finished.catch(() => {})
    const failure = (message: string | Error) => {
      if (terminal) return
      terminal = true
      const error = typeof message === 'string' ? new Error(message) : message
      for (const processId of commands)
        send({ id: ++conn.sequence, method: 'command/exec/terminate', params: { processId } })
      for (const item of pending.values()) item.reject(error)
      pending.clear(); fail(error)
    }
    const recordUsage = (params: any, baseline = false) => {
      const ctxWindow = typeof params.tokenUsage?.modelContextWindow === 'number' ? params.tokenUsage.modelContextWindow : undefined
      const lastCtx = typeof params.tokenUsage?.last?.totalTokens === 'number' ? params.tokenUsage.last.totalTokens
        : typeof params.tokenUsage?.last?.inputTokens === 'number' ? params.tokenUsage.last.inputTokens : undefined
      try { configuration?.on_token_usage?.({ id: params.threadId, kind: baseline ? 'baseline' : 'counter',
        counts: codexTokens(params.tokenUsage?.total), resumed: !!(session?.resumed_thread || configuration?.text_session?.id),
        ...(ctxWindow ? { context_window: ctxWindow } : {}), ...(lastCtx ? { last_context_tokens: lastCtx } : {}) }) }
      catch { failure('Token 用量无法保存，调用已停止。') }
    }
    const totalMs = runtimeTimeout(session, this.options.timeout_ms, 15 * 60000)
    const startupMs = this.options.startup_timeout_ms ?? 30000, idleMs = this.options.idle_timeout_ms ?? (session ? totalMs : 180000)
    let idleTimeout: ReturnType<typeof setTimeout> | undefined, nativeRequests = 0, lastError = ''
    const inputIds = new Set<string | number>()
    const withCause = (message: string) => `${message}${lastError ? ` 最近运行时错误：${lastError}。` : ''}`
    const touch = () => {
      clearTimeout(idleTimeout)
      if (turnId && !terminal && !nativeRequests) idleTimeout = setTimeout(() =>
        failure(withCause(`Codex 连续 ${Math.ceil(idleMs / 1000)} 秒未收到当前轮次响应，已停止等待；未自动重试。`)), idleMs)
    }
    const send = (value: unknown) => { child.stdin.write(`${JSON.stringify(value)}\n`, error => { if (error) failure('Codex 连接已断开。') }) }
    const rpc = (method: string, params: unknown, onResponse?: (result: any) => void): Promise<any> => new Promise((yes, no) => {
      if (terminal) { no(new Error('Codex 会话已结束。')); return }
      const id = ++conn.sequence
      // Process the acknowledgement before subsequent notifications in the same stdout chunk.
      pending.set(id, { method, resolve: value => { onResponse?.(value); yes(value) }, reject: no })
      send({ id, method, params })
    })
    // A non-blocking question can be followed by more tools and a real final
    // report. Keep reading the stream. Only steer the original, still-live turn.
    const questionItems = new Set<string>()
    // FileChangeRequestApproval can name just the item. Keep its paths, never
    // patch contents, and only for the active turn and lifetime of that item.
    const pendingEdits = new Map<string, unknown[]>()
    type PendingQuestion = { receiptTimer?: ReturnType<typeof setTimeout>; timedOut?: boolean }
    const openQuestions = new Map<string, PendingQuestion>()
    const questionSignal = AbortSignal.any([signal, inquiry.signal])
    // Keep answer receipts visible even when a long tool loop has exhausted its progress budget.
    const notice = (id: string, text: string) => reportProgress(configuration, {
      kind: 'native_message', state: 'completed', text: '【系统提示】' + text, thread_id: threadId, message_id: id,
    })
    const relayQuestions = (item: any, current: boolean) => {
      if (!ask || !session?.formal_worker || session.peer_answer || item.phase !== 'final_answer' ||
        !Array.isArray(item.questions) || !item.questions.length) return false
      const id = receiptId(item.id)
      if (id && questionItems.has(id)) return true
      if (id) questionItems.add(id)
      const questions = messageQuestions(item.questions)
      if (!id || !questions || !turnId || !current || terminal || signal.aborted) {
        notice(id ?? '', '工作项补充问题缺少有效内容或活动轮次，未转交，未更改权限。')
        return true
      }
      const expectedTurnId = turnId
      const entry: PendingQuestion = {}
      const settle = (text: string) => {
        clearTimeout(entry.receiptTimer)
        if (openQuestions.delete(id)) notice(id, text)
      }
      openQuestions.set(id, entry)
      nativeRequests++; clearTimeout(idleTimeout)
      void workerClarification(session, questionSignal, id, questions).then(text => {
        if (!text) { settle('工作项补充问题已取消，未发送答复。'); return }
        if (terminal || questionSignal.aborted || turnId !== expectedTurnId) {
          settle('原工作项轮次已结束，未发送补充答复。'); return
        }
        session.assertWork?.()
        entry.receiptTimer = setTimeout(() => {
          entry.timedOut = true
          notice(id, '补充答复尚未收到确认，接收情况未知，未自动重发。')
        }, this.options.steer_timeout_ms ?? 8000)
        // Observe the receipt synchronously, even when turn/completed is in this same chunk.
        void rpc('turn/steer', { threadId, expectedTurnId, input: [{ type: 'text', text, text_elements: [] }] }, result => {
          settle(result?.turnId === expectedTurnId && (result.threadId === undefined || result.threadId === threadId)
            ? '原工作项轮次已接收补充答复，操作权限未变更。' : '补充答复回执不匹配，接收情况未知，未自动重发。')
        }).catch(error => settle(error instanceof RpcRejection ? '原工作项轮次拒绝了补充答复，未自动重发。'
          : '补充答复接收情况未知，未自动重发。'))
      }).catch(() => settle('工作项补充提问失效或答复无效，未发送答复。'))
        .finally(() => { nativeRequests--; touch() })
      return true
    }
    conn.listen(lines, 'line', line => {
      bytes += Buffer.byteLength(line)
      if (bytes > 32 * 1024 * 1024) { failure('Codex 协议输出超过限制。'); return }
      let message: any
      try { message = JSON.parse(line) } catch { failure('Codex 返回了无效的协议数据。'); return }
      if (message.id !== undefined && message.method) {
        if (message.method === 'item/tool/call' || message.method === 'tool/call') {
          if (!session || !threadId || !turnId || terminal || signal.aborted || message.params?.threadId !== threadId ||
              message.params.turnId !== turnId) { failure('Codex 动态工具会话或轮次不匹配。'); return }
          try {
            const reply = calls.call(message.params, { parent: threadId, signal, session, exec: tools.command ? async params => {
              commands.add(params.processId)
              try { return await rpc('command/exec', params) }
              catch (error) {
                // A cancelled RPC does not attest process exit. Retire the owned
                // process tree before releasing the command's file reservations.
                if (terminal) await conn.close()
                throw error
              }
              finally { commands.delete(params.processId) }
            } : undefined })
            nativeRequests++; clearTimeout(idleTimeout)
            void reply.then(result => {
              if (!terminal && !signal.aborted) send({ id: message.id, result })
            }, () => failure('Codex 动态工具受阻，未自动重发。'))
              .finally(() => { nativeRequests--; touch() })
          } catch { failure('Codex 动态工具未授权或调用编号冲突。') }
          return
        }
        if (isolated) { failure('Codex 隔离调查请求额外工具或权限，已阻止。'); return }
        if (message.method === 'item/tool/requestUserInput') {
          const params = message.params
          const parsed = UserQuestionsSchema.safeParse(params?.questions)
          if (!ask || session?.peer_answer || !turnId || terminal || signal.aborted || params?.threadId !== threadId || params?.turnId !== turnId
            || !parsed.success || params.questions.some((q: any) => q.isSecret)
            || inputIds.has(message.id) || !(typeof message.id === 'string' || Number.isSafeInteger(message.id))) {
            failure('Codex 用户提问未获准、内容无效或与当前轮次不匹配。'); return
          }
          inputIds.add(message.id)
          if (receiptId(params.itemId)) questionItems.add(params.itemId)
          const questions = parsed.data.map(q => ({ ...q, options: q.options ?? undefined }))
          nativeRequests++; clearTimeout(idleTimeout)
          void Promise.resolve().then(() => {
            signal.throwIfAborted()
            if (terminal) throw new Error('原生轮次已结束。')
            session?.assertWork?.()
            return configuration?.ask_user && !session?.formal_worker ? configuration.ask_user(questions)
              : session!.request(message.method, { questions, native_request_id: String(message.id) })
          }).then(reply => {
            if (terminal || signal.aborted) return
            // App Server expects one object per answer. Ordinary chat returns flat arrays.
            const answers = Object.fromEntries(questions.flatMap(q => {
              const values = answerValues(reply, q.id)
              return values.length ? [[q.id, { answers: values }]] : []
            }))
            send({ id: message.id, result: { answers } })
          }).catch(() => failure('Codex 用户答复已失效，未继续调用。'))
            .finally(() => { nativeRequests--; touch() })
          return
        }
        const edit = message.method === 'item/fileChange/requestApproval'
        const command = message.method === 'item/commandExecution/requestApproval'
        const permission = message.method === 'item/permissions/requestApproval'
        const network = session?.network_access && !session.peer_answer && (permission || command && !!message.params?.networkApprovalContext)
          && networkOnly(message.method, message.params ?? {})
        // A text-only invocation has no live tool session. Its protocol error
        // belongs to the text-only handler below, not to a mismatched live RPC.
        const approval = !!session && (command || edit || permission)
        if (approval && session?.peer_answer) { failure('答疑轮次不允许额外操作审批。'); return }
        const guardedRoots = directApproval && permission && !network && withinProject(project, message.params ?? {})
        const oneShot = (directApproval && (command || edit) || commandReview && command) &&
          !message.params?.additionalPermissions && !message.params?.permissions && !message.params?.grantRoot
        if (bounded && !network && !guardedRoots && !oneShot) {
          send({ id: message.id, error: { code: -32601, message: 'This turn cannot extend the reserved workspace.' } })
          failure('Codex 请求扩大本轮资源或权限范围，宿主已按工作区限制阻止，未发起人工审批。'); return
        }
        if (approval && (!turnId || message.params?.turnId !== turnId || inputIds.has(message.id) ||
            review && !receiptId(message.params?.itemId) ||
            !(typeof message.id === 'string' && message.id.trim() || Number.isSafeInteger(message.id)))) {
          failure('Codex 操作审批与本轮不匹配或请求编号重复，未提交。'); return
        }
        if (session && (!lease.warm || !!turnId) && message.params?.threadId === threadId && (!turnId || !message.params.turnId || message.params.turnId === turnId) && !terminal) {
          if (approval) inputIds.add(message.id)
          nativeRequests++; clearTimeout(idleTimeout)
          const changes = edit ? pendingEdits.get(message.params.itemId) : undefined
          const params = { ...message.params, native_request_id: String(message.id),
            ...guardedRoots && { guarded_roots: true },
            ...changes && (message.params.changes == null ? { changes } : { observed_changes: changes }),
            ...approval && !network && !!session.permission_mode && { harnessTool: true, escalation: true, tool: edit ? 'codex_file_change' : command ? 'codex_command' : 'codex_permissions',
              kind: edit ? 'edit' : command ? 'execute' : 'permissions' } }
          void Promise.resolve().then(() => {
            if (terminal || signal.aborted) throw new Error('原生轮次已结束。')
            if (approval) validateRoots()
            return approval ? session.request(message.method, params, questionSignal) : session.request(message.method, params)
          }).then(result => {
            if (terminal || signal.aborted) return
            if (approval) {
              validateRoots()
              if (changes && pendingEdits.get(message.params.itemId) !== changes) throw new Error('文件变更已更新或结束。')
              const answer = result as { decision?: unknown; scope?: unknown; permissions?: unknown } | undefined
              if (permission) {
                if (answer?.scope !== 'turn' || !isDeepStrictEqual(answer.permissions, {}) &&
                    (!isDeepStrictEqual(answer.permissions, params.permissions) || guardedRoots && !withinProject(project, message.params)))
                  throw new Error('收到扩展授权范围的答复。')
                send({ id: message.id, result: { scope: 'turn', permissions: answer.permissions } })
              } else {
                if (answer?.decision !== 'accept' && answer?.decision !== 'decline') throw new Error('未收到本次操作的有效决定。')
                send({ id: message.id, result: { decision: answer.decision } })
              }
              return
            }
            if (result !== undefined) send({ id: message.id, result })
          }).catch(() => failure('原生请求已失效或无法处理。')).finally(() => { nativeRequests--; touch() })
          return
        }
        // Planning never approves tools, native permissions or requests to access external data.
        send({ id: message.id, error: { code: -32601, message: 'Text-only planning does not allow tool or permission requests' } })
        failure('规划会话尝试请求工具或额外权限，已阻止。'); return
      }
      if (message.id !== undefined) {
        const item = pending.get(message.id)
        if (!item) return
        pending.delete(message.id)
        if (item.method === 'thread/resume' && !turnSubmitted && session?.resumed_thread && message.error &&
          message.result === undefined && missingNativeSession(message.error, session.resumed_thread, 'thread')) {
          item.reject(new NativeSessionUnavailable(session.resumed_thread)); return
        }
        if (message.error && item.method === 'turn/steer' && ![-32600, -32601, -32602, -32001, 401, 403].includes(message.error.code))
          item.reject(new Error('Codex 引导的接收情况未知。'))
        else if (message.error) item.reject(new RpcRejection(`Codex 协议请求失败（${Number.isInteger(message.error.code) ? message.error.code : 'unknown'}）${errorReason(message.error.data?.codexErrorInfo, message.error.message) ? `：${errorReason(message.error.data?.codexErrorInfo, message.error.message)}` : ''}。`))
        else try { item.resolve(message.result) }
        catch (error) {
          // The request was already removed from pending. Reject it as well as the turn.
          const reason = error instanceof Error ? error : new Error('Codex 回执无法核实。')
          item.reject(reason)
          failure(reason)
        }
        return
      }
      const params = message.params
      if (message.method === 'thread/tokenUsage/updated' && params?.threadId === (threadId || session?.resumed_thread)) {
        if (!turnSubmitted) recordUsage(params, true)
        else if (turnId && params.turnId === turnId) recordUsage(params)
        else if (!turnId && typeof params.turnId === 'string') {
          // Notifications can arrive in the same stdout chunk as the turn/start response. Match them after its acknowledgement.
          if (pendingUsage.size < 64 || pendingUsage.has(params.turnId)) pendingUsage.set(params.turnId, params)
        }
      }
      if (params?.threadId !== threadId || !threadId) return
      // Never let a previous turn finish the new one before turn/start is acknowledged.
      if (lease.warm && !turnId && (params.turnId || params.turn?.id) && message.method !== 'error') return
      if (turnId && (params.turnId ?? params.turn?.id) && (params.turnId ?? params.turn?.id) !== turnId) return
      if (message.method === 'turn/completed' && !params.turn?.id) {
        failure('Codex 未提供有效的轮次结束回执。')
        return
      }
      if (session?.activity && turnId && (params.turnId ?? params.turn?.id) === turnId) {
        // Thread metadata, usage reports and server heartbeats are not work.
        if (['item/agentMessage/delta', 'item/reasoning/textDelta', 'item/reasoning/summaryTextDelta',
          'item/commandExecution/outputDelta', 'item/fileChange/outputDelta'].includes(message.method)
          && typeof params.delta === 'string' && params.delta.trim()) session.activity(finalMessages.has(params.itemId) ? 'report' : 'progress')
        if (message.method === 'item/started' && params.item?.type === 'agentMessage' && params.item.phase === 'final_answer'
          && typeof params.item.id === 'string')
          finalMessages.add(params.item.id)
        if (['item/started', 'item/completed'].includes(message.method) && typeof params.item?.id === 'string' &&
          !['userMessage', 'contextCompaction'].includes(params.item.type))
          session.activity(params.item.phase === 'final_answer' ? 'report' : 'progress', turnId + ':' + message.method + ':' + params.item.id)
        if (message.method === 'turn/completed' && params.turn.status === 'completed') session.activity('report')
      }
      touch()
      if (message.method === 'error') {
        lastError = errorReason(params.error?.codexErrorInfo, params.error?.message) ?? '运行时未提供可识别的错误类别'
        if (params.willRetry === false) { failure(`Codex 调用失败：${lastError}。`); return }
      }
      if (!session && configuration?.auxiliary_instruction) {
        const items = message.method === 'turn/completed' ? params.turn.items ?? [] : message.method === 'item/completed' ? [params.item] : []
        if (!Array.isArray(items) || items.some(item => !['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction'].includes(item?.type))) {
          failure('Codex 辅助文本调用包含未授权工具事件。'); return
        }
      }
      if (message.method === 'item/started' && params.item?.type !== 'reasoning') reportThoughtBoundary(configuration)
      // A late acknowledgement cannot reclassify commentary already in flight.
      if (!pendingGuidanceReplies) {
        const id = message.method === 'item/agentMessage/delta' ? params.itemId
          : message.method === 'item/started' && params.item?.type === 'agentMessage' ? params.item.id : undefined
        if (typeof id === 'string') startedBeforeAck.add(id)
      }
      const items = codexItems(message.method, params)
      if (directApproval && turnId && params.turnId === turnId) {
        const id = receiptId(params.item?.id ?? params.itemId)
        if (id && message.method === 'item/completed') pendingEdits.delete(id)
        if (id && (message.method === 'item/started' && params.item?.type === 'fileChange' ||
            message.method === 'item/fileChange/patchUpdated' && pendingEdits.has(id))) {
          const changes = message.method === 'item/started' ? params.item.changes : params.changes
          pendingEdits.set(id, Array.isArray(changes) ? changes.map(change => {
            // Do not infer a project-only edit if a new protocol field could
            // also name a destination. The host can still ask for a decision.
            if (!change || Object.keys(change).some(key => !['path', 'type', 'kind', 'diff', 'content', 'move_path', 'movePath'].includes(key)) ||
                change.kind && typeof change.kind === 'object' && Object.keys(change.kind).some(key => !['type', 'move_path', 'movePath'].includes(key)))
              return {}
            return { path: change.path, move_path: change.move_path, movePath: change.movePath,
              kind: { type: change.kind?.type, move_path: change.kind?.move_path, movePath: change.kind?.movePath } }
          }) : [])
        }
      }
      if (items.some(codexBuiltInDelegation)) {
        failure(session?.formal_worker ? '工作项禁止原生子 Agent 委派，已停止调用。'
          : 'Codex 返回了未经授权的子运行事件，已停止调用。'); return
      }
      if (session?.peer_answer && items.some(item => ['mcpToolCall', 'fileChange', 'webSearch', 'dynamicToolCall'].includes(item?.type))) {
        failure('答疑出现未授权的工具操作，已停止本轮。'); return
      }
      if (isolated && items.some(item => !['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction'].includes(item?.type)
        && !(item?.type === 'dynamicToolCall' && item.namespace == null && tools.names.has(item.tool)))) {
        failure('Codex 隔离调查出现未获授权的工具事件。'); return
      }
      if (message.method !== 'item/started' && items.some(item => item?.type === 'dynamicToolCall' && !calls.received(item))) {
        failure('Codex 动态工具回执与实际调用不匹配。'); return
      }
      if (message.method === 'turn/completed' && calls.pending) { failure('Codex 尚有未收取的工具回执，已阻止交付。'); return }
      if (session) try {
        session.event(message.method, codexAudit(message.method, params, project !== hostDirectory ? hostDirectory : undefined), threadId)
        // A terminal native review cannot be answered through the host. Never replay it
        // or describe its outcome as a decision from the owner.
        if (message.method === 'item/autoApprovalReview/completed' && turnId && params.turnId === turnId) {
          const { reviewId, review } = autoReviewMetadata(params)
          const status = review.status === 'denied' ? '未通过' : review.status === 'timedOut' ? '超时' :
            review.status === 'aborted' ? '已中止' : undefined
          if (status && reviewId) notice('review-' + reviewId, 'Codex 原生自动审查' + status + '。该结果来自运行时，未记录用户拒绝，未自动重发。')
        }
        if (tools.investigation && !calls.pending && items.some(item => item?.type === 'agentMessage') &&
          (message.method === 'item/completed' || message.method === 'turn/completed' && params.turn.status === 'completed'))
          tools.investigation.confirm?.(threadId)
      } catch { failure('原生事件保存失败，已停止调用。'); return }
      if (message.method === 'item/started' && !['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction'].includes(params.item?.type)) {
        if (!session) { failure('规划会话尝试使用未授权工具，已终止。'); return }
      }
      try {
        for (const update of codexProgress(message.method, params, reasoningStreamed.get(params.itemId ?? params.item?.id))) if (update.kind === 'thinking') {
          const channels = reasoningStreamed.get(update.message_id!) ?? new Set<'summary' | 'text'>()
          if (message.method === 'item/completed') { channels.add('summary'); channels.add('text') }
          else channels.add(message.method === 'item/reasoning/summaryTextDelta' ? 'summary' : 'text')
          reasoningStreamed.set(update.message_id!, channels)
          reportProgress(configuration, update)
        }
        if (message.method === 'item/agentMessage/delta' && typeof params.itemId === 'string' && typeof params.delta === 'string') {
          let parser = visible.get(params.itemId)
          if (!parser) { parser = outputParser(configuration, { thread_id: threadId, message_id: params.itemId }); if (parser) visible.set(params.itemId, parser) }
          parser?.push(params.delta)
        }
        if (message.method === 'item/completed' && params.item?.type === 'agentMessage') {
          if (relayQuestions(params.item, params.turnId === turnId)) return
          const text = visible.get(params.item.id)?.finish() ?? visibleText(params.item.text, configuration, { thread_id: threadId, message_id: params.item.id })
          completedMessage(params.item, text, !!turnId && params.turnId === turnId)
        }
      } catch { failure('Codex 中间输出协议无效或无法保存。'); return }
      if (message.method === 'turn/completed') {
        turnId = params.turn.id
        if (params.turn.status !== 'completed') { failure(`Codex 推理未成功结束：${errorReason(params.turn.error?.codexErrorInfo, params.turn.error?.message) ?? (lastError || '运行时未提供可识别的错误类别')}。`); return }
        try { for (const item of params.turn.items ?? []) {
          if (item.type === 'agentMessage') {
            if (relayQuestions(item, false)) continue
            if (item.phase && item.phase !== 'final_answer' && progressMessages.has(item.id)) continue
            const text = visible.get(item.id)?.finish() ?? visibleText(item.text, configuration, { thread_id: threadId, message_id: item.id })
            completedMessage(item, text)
          } else if (item.type === 'reasoning')
            for (const update of codexProgress('item/completed', { threadId, item }, reasoningStreamed.get(item.id))) reportProgress(configuration, update)
        } }
        catch { failure('Codex 最终消息无法保存。'); return }
        terminal = true; complete([...messages.values()].at(-1) ?? '')
      }
    })
    const onAbort = () => failure('总控请求已取消。')
    const timeout = setTimeout(() => failure(withCause(`Codex 调用超时：已达到 ${Math.ceil(totalMs / 1000)} 秒总时限；未自动重试。`)), totalMs)
    const startupTimeout = setTimeout(() => failure(turnSubmitted
      ? 'Codex 启动超时：已发送任务，未确认接收，请核对执行状态。'
      : new BeforePromptTimeout(`Codex 启动超时：${Math.ceil(startupMs / 1000)} 秒内未能启动模型轮次，尚未发送任务。`)), startupMs)
    signal.addEventListener('abort', onAbort, { once: true })
    conn.listen(child, 'error', () => failure('Codex 子进程无法启动，请检查可执行文件与运行权限。'))
    conn.listen(child, 'exit', () => { if (!terminal) failure('Codex 子进程提前退出。') })
    conn.listen(child.stdin, 'error', () => failure('Codex 输入连接已断开。'))
    child.stderr.resume() // Host configuration, account details and raw diagnostics never enter the UI or logs.
    try {
      signal.throwIfAborted()
      if (!configuredSandbox) session?.submission?.('starting')
      let codexHome: unknown
      if (!lease.warm) {
        const initialized = await rpc('initialize', { clientInfo: { name: 'windows_cluster_planner', version: '0.2.0' },
          capabilities: { experimentalApi: !!session?.permission_mode || isolated || !!ask } })
        codexHome = initialized?.codexHome
        send({ method: 'initialized', params: {} })
      }
      if (requireWindows) {
        // Windows command/exec accepts readOnly even if the OS sandbox is off.
        // Verify the process-local setting before any input, respecting stricter
        // settings from active user/managed layers without changing config.toml.
        const settings = await rpc('config/read', { includeLayers: true, cwd: directory })
        const mode = settings?.config?.windows?.sandbox
        const layers = settings?.layers
        if (!Array.isArray(layers) || !['elevated', 'unelevated'].includes(mode))
          throw new Error(bounded ? 'Codex 未确认 Windows 工作区沙箱，未发送任务。' : 'Codex 未确认 Windows 只读沙箱，未发送任务。')
        const stronger = layers.some(layer => !layer.disabledReason && layer.config?.windows?.sandbox === 'elevated')
        if (stronger && mode !== 'elevated') {
          if (!configuredSandbox && !lease.warm) throw new ConfiguredSandboxRequired()
          throw new Error(bounded ? 'Codex 工作区沙箱与当前安全配置不符，未发送任务。' : 'Codex 只读沙箱与当前安全配置不符，未发送任务。')
        }
        if (configuredSandbox && mode !== 'elevated' ||
          mode === 'unelevated' && !layers.some(layer => layer.name?.type === 'sessionFlags' && layer.config?.windows?.sandbox === mode))
          throw new Error(bounded ? 'Codex 未确认 Windows 工作区沙箱，未发送任务。' : 'Codex 未确认 Windows 只读沙箱，未发送任务。')
      }
      const settings = lease.warm || isolated ? {} : await rpc('config/read', { includeLayers: false, cwd: directory })
      const mcp = Object.fromEntries(Object.keys(settings.config?.mcp_servers ?? {}).map(name => [name, { enabled: false }]))
      const plugins = Object.fromEntries(Object.keys(settings.config?.plugins ?? {}).map(name => [name, { enabled: false }]))
      if (!lease.warm && session?.formal_worker && !session.peer_answer) {
        const config = settings.config ?? {}
        conn.hasIntegrations = !!(config.hooks || config.features?.hooks || config.notify?.length ||
          !noIntegrations && (Object.keys(mcp).length || Object.keys(plugins).length || config.features?.apps))
      }
      const instructions = [agentInstructions(role, configuration),
        (ask || askIsolated) && `需要用户选择时可调用 ${requestInputTool.name}。同伴答疑期间禁止提问。答复仅用于澄清，不能替代授权。`].filter(Boolean).join('\n')
      const model = agent?.model || configuration?.runtime.model
      const temp = workerWrite ? conn.scratch() : undefined
      temp?.check()
      const writableRoots = temp ? [...projectRoots, temp.path] : projectRoots
      // A cold resume otherwise merges old runtime roots, including a retired
      // process's temporary directory, with the new sandbox configuration.
      const workspace = bounded && roots.length ? { runtimeWorkspaceRoots: writableRoots } : {}
      // MCP/plugin servers run outside the command sandbox. An offline/read-only grant cannot authorize those integrations.
      const nativeConfig = session && (noIntegrations || session.peer_answer) ? {
        mcp_servers: mcp, plugins: { ...plugins, _default: { enabled: false } }, features: { apps: false },
        ...temp && { shell_environment_policy: { set: { TEMP: temp.path, TMP: temp.path, TMPDIR: temp.path } } },
        ...bounded ? { notify: [], features: { apps: false, hooks: false, plugins: false, remote_plugin: false, multi_agent: false },
          sandbox_workspace_write: { writable_roots: writableRoots, network_access: session.network_access, exclude_tmpdir_env_var: true, exclude_slash_tmp: true } } : {},
        ...!session.network_access || session.peer_answer ? { web_search: 'disabled' } : session.purpose === 'master_readonly' ? { web_search: 'live' } : {},
        ...session.purpose === 'master_readonly' || session.peer_answer ? { notify: [], features: { apps: false, hooks: false, apply_patch_freeform: false, multi_agent: false } } : {},
      } : undefined
      const sandbox = transport && !transport.read_only ? 'workspace-write' : 'read-only'
      const nativePolicy = sandbox === 'workspace-write' ? { type: 'workspaceWrite', writableRoots, networkAccess: session!.network_access,
        excludeTmpdirEnvVar: true, excludeSlashTmp: true } : { type: 'readOnly', networkAccess: !isolated && (session?.network_access ?? false) }
      // An omitted tier on resume restores the last turn's override, even after the
      // user switched back to "follow Codex". Restore config/read's tier, including
      // null (clear), on cold resume. Leave new threads and pre-tier CLIs alone.
      const threadSpeed = resumed && !tier && settings.config?.service_tier !== undefined
        ? { serviceTier: settings.config.service_tier } : speed
      const staticInstructions = !session && configuration?.auxiliary_instruction ? instructions : session
        ? [executionInstructions(session, configuration), `本次身份为 ${role}。`, instructions,
          directFiles && (session.read_only ? directFileInstructions : mixedFileInstructions),
          bounded && project !== hostDirectory ? '本轮原生工作目录已限定到 ' + JSON.stringify(directory) +
            '。交接、报告和授权路径仍相对 approved_scope.directory 解析。' : '',
          session.no_subagents && configuration?.output_mode !== 'text' ? SINGLE_AGENT_INSTRUCTIONS : '', configuration?.context_protocol].filter(Boolean).join('\n\n')
        : configuration?.output_mode === 'text' ? [HOST_ONLY_TEXT_INSTRUCTIONS, instructions, configuration.context_protocol].filter(Boolean).join('\n')
        : `${HOST_ACTION_TEXT_INSTRUCTIONS}\n${instructions}\n${configuration?.mode === 'agent' && configuration?.prompt_purpose !== 'chat' ? '本次使用普通 Agent 模式，直接回复用户，不生成正式计划或要求阶段确认。' : ''}\n本次身份为 ${role}。只输出指定 JSON。\n${configuration?.context_protocol ?? ''}`
      const delivery = nativePrompt(configuration, resumed, staticInstructions, schema, { role, purpose: configuration?.prompt_purpose, mode: configuration?.mode, sandbox, policy, reviewer })
      const disableDelegation = session?.no_subagents || session?.formal_worker || session?.peer_answer
      // Isolated mode rejects inherited config and a cold resume. It must positively attest the
      // restriction before receiving any input. No shell or ordinary project functions may enter this thread.
      const started = conn.started ?? await rpc(resumed ? 'thread/resume' : 'thread/start', isolated ? {
        cwd: directory, sandbox, approvalPolicy: policy, approvalsReviewer: reviewer, ephemeral: true, environments: [],
        ...(model ? { model } : {}), ...threadSpeed, isolatedDynamicTools: true, dynamicTools: tools.dynamicTools,
        baseInstructions: '仅使用本轮明确提供的受管工具，按本次职责和输出格式完成任务。', developerInstructions: staticInstructions,
      } : { cwd: directory, ...workspace, sandbox, approvalPolicy: policy, approvalsReviewer: reviewer, ephemeral: !session && !configuration?.text_session,
        ...resumed ? { threadId: resumed } : {},
        ...!resumed && tools.dynamicTools.length ? { dynamicTools: tools.dynamicTools } : {},
        ...(model ? { model } : {}), ...threadSpeed,
        ...session ? { developerInstructions: staticInstructions,
          ...(nativeConfig || disableDelegation) ? { config: { ...nativeConfig,
            ...disableDelegation ? { features: { ...nativeConfig?.features, multi_agent: false } } : {} } } : {} } : {
        baseInstructions: staticInstructions,
        config: { mcp_servers: mcp, plugins: { ...plugins, _default: { enabled: false } }, web_search: 'disabled', project_doc_max_bytes: 0,
          features: { shell_tool: false, apply_patch_freeform: false, multi_agent: false, apps: false, code_mode: false, hooks: false, view_image_tool: false },
          notify: [] } } })
      threadId = started.thread.id
      if (resumed && threadId !== resumed) throw new NativeSessionMismatch()
      confirmCodexTools(tools.dynamicTools, started.dynamicTools, resumed && !lease.warm && directFiles
        ? { home: codexHome, path: started.thread.path, thread: resumed } : undefined)
      if (isolated && (started.isolatedDynamicTools !== true || started.thread.ephemeral !== true ||
        started.sandbox?.networkAccess !== false))
        throw new Error('Codex 未确认动态工具隔离或只读限制，未发送任务。')
      lease.confirm(threadId)
      const confirmed = started.serviceTier === 'fast' ? 'priority' : started.serviceTier === null ? 'default' : started.serviceTier
      if (tier && confirmed !== tier)
        throw new Error(`Codex 未确认${tier === 'priority' ? '快速' : '标准'}模式，尚未发送任务。请检查 Codex 版本和模型支持，或选择跟随 Codex 默认。`)
      if (!session) configuration?.text_session?.started(threadId)
      if (started.approvalPolicy !== policy || started.sandbox?.type !== nativePolicy.type || (!session && started.sandbox.networkAccess !== false))
        throw new BeforePromptFailure('Codex 未接受只读规划策略或批准的执行策略，已阻止调用。', 'binding_rejected')
      const sameDirectory = (received: unknown, expected: string) => typeof received === 'string' &&
        (environment?.kind === 'docker' ? received === expected : isAbsolute(received) && canonical(received) === canonical(expected))
      // App Server initializes read-only threads offline, even with workspace-write
      // networking enabled. The per-turn readOnly policy below carries the actual grant.
      const networkConfirmed = started.sandbox?.networkAccess === session?.network_access ||
        sandbox === 'read-only' && session?.network_access === true && started.sandbox?.networkAccess === false
      const matchesRoots = (received: unknown) => Array.isArray(received) &&
        received.every(root => writableRoots.some(expected => sameDirectory(root, expected))) &&
        writableRoots.every(expected => [started.cwd, ...received].some(root => sameDirectory(root, expected)))
      if (bounded && (!sameDirectory(started.cwd, directory) || !networkConfirmed || sandbox === 'workspace-write' &&
        (started.sandbox.excludeTmpdirEnvVar !== true || started.sandbox.excludeSlashTmp !== true ||
          !matchesRoots(started.sandbox.writableRoots) || started.runtimeWorkspaceRoots != null && !matchesRoots(started.runtimeWorkspaceRoots))))
        throw new BeforePromptFailure('Codex 未确认本轮唯一可写目录集合及临时目录限制，未发送任务。', 'binding_rejected')
      if ((auto || review || transport?.permission_mode === 'full' || started.approvalsReviewer != null) && started.approvalsReviewer !== reviewer)
        throw new BeforePromptFailure('Codex 未确认由宿主处理审批，未提交本轮任务。', 'binding_rejected')
      conn.started = { dynamicTools: tools.dynamicTools, thread: { id: threadId, ephemeral: started.thread.ephemeral }, isolatedDynamicTools: started.isolatedDynamicTools,
        model: started.model, serviceTier: started.serviceTier, sandbox: started.sandbox, cwd: started.cwd, runtimeWorkspaceRoots: started.runtimeWorkspaceRoots,
        approvalPolicy: started.approvalPolicy, approvalsReviewer: started.approvalsReviewer }
      session?.event('session.permissions', { mode: session.permission_mode ?? 'ask', sandbox, reviewer })
      session?.event('session.started', { thread_id: threadId, ...(lease.warm ? { resident: true } : {}), ...directFiles && { codex_direct_files: true } })
      if (typeof started.model === 'string' && started.model) reportThoughtBoundary(configuration, started.model)
      if (images.length) {
        const catalog = await rpc('model/list', { limit: 100, includeHidden: false })
        const info = catalog.data?.find((item: any) => item.model === (model || started.model)) ?? (!model ? catalog.data?.find((item: any) => item.isDefault) : undefined)
        if (Array.isArray(info?.inputModalities) && !info.inputModalities.includes('image'))
          throw new AttachmentError('附件图片无法发送：所选 Codex 模型不支持图片输入，请选择视觉模型。')
      }
      signal.throwIfAborted()
      temp?.check()
      if (bounded) validateRoots()
      else session?.assertWork?.()
      turnSubmitted = true
      session?.submission?.('sending')
      await rpc('turn/start', { threadId, input: [{ type: 'text', text: input, text_elements: [] },
        ...images.map(file => ({ type: 'image', url: imageUrl(file) }))], ...configuration?.output_mode === 'text' ? {} : { outputSchema: codexChatSchema(schema) },
        // Resume the reviewed thread, then narrow this answer turn only.
        approvalPolicy: session?.peer_answer ? 'never' : policy, approvalsReviewer: reviewer, ...bounded ? { cwd: directory } : {}, ...workspace,
        sandboxPolicy: session?.peer_answer ? { type: 'readOnly', networkAccess: false } : nativePolicy, ...speed,
        ...(agent?.reasoning_effort ? { effort: agent.reasoning_effort } : {}) }, response => {
        // A single read can include the acknowledgement, tool items and completion.
        // Commit identity before the line listener consumes the following item.
        const id = response?.turn?.id
        if (typeof id !== 'string' || !id.trim() || turnId && turnId !== id) throw new NativeSessionMismatch()
        turnId = id
        session?.submission?.('accepted')
        session?.activity?.('running')
        session?.event('session.turn', { thread_id: threadId, turn_id: turnId })
      })
      if (pendingUsage.has(turnId)) recordUsage(pendingUsage.get(turnId))
      pendingUsage.clear()
      clearTimeout(startupTimeout); touch()
      if (!terminal && !signal.aborted) observe?.({ thread_id: threadId, turn_id: turnId, steer: async (text, attachments, context) => {
        if (terminal || signal.aborted) return { state: 'rejected', code: 'turn_ended', message: '目标轮次已结束或取消，未发送。' }
        context?.peer_check?.()
        const expectedTurnId = turnId
        const matches = (value: any) => value?.turnId === expectedTurnId && (value.threadId === undefined || value.threadId === threadId)
        const unknown: SteeringAck = { state: 'unknown', code: 'receipt_lost', message: '未收到运行时确认，接收结果未知；没有自动重发。' }
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const receipt = rpc('turn/steer', { threadId, expectedTurnId, input: [{ type: 'text', text: attachmentText(text, attachments), text_elements: [] },
            ...attachmentImages(attachments).map(file => ({ type: 'image', url: imageUrl(file) }))] }, response => {
            if (matches(response) && !context?.peer_question) pendingGuidanceReplies++
          }).then<SteeringAck, SteeringAck>(response => matches(response)
            ? { state: 'delivered', code: 'runtime_accepted', message: '已送达：运行时已接收；是否落实要求请查看后续执行结果。',
              ...(attachments?.length ? { delivered_attachments: inlineDelivery(attachments) } : {}) }
            : { state: 'unknown', code: 'receipt_mismatch', message: '运行时回执轮次不匹配，接收结果未知；没有自动重发。' },
          error => error instanceof RpcRejection
            ? { state: 'rejected', code: 'runtime_rejected', message: '运行时拒绝引导：目标轮次可能已经结束或发生变化，未自动重发。' } : unknown)
          // Keep the original RPC in this connection's pending map until it replies or the turn ends.
          const deadline = new Promise<SteeringDelivery>(resolve => {
            timer = setTimeout(() => resolve({ ...unknown, timed_out_at: new Date().toISOString(),
              late_confirmation: receipt.then(ack => ack.state === 'unknown' ? undefined : ack) }), this.options.steer_timeout_ms ?? 8000)
          })
          return await Promise.race([receipt, deadline])
        } catch {
          return unknown
        } finally { clearTimeout(timer) }
      } })
      const output = await finished
      delivery.confirm(threadId)
      conn.isolatedTurnComplete = isolated && !nativeRequests && !pending.size && !signal.aborted
      retain = !nativeRequests && !pending.size && !signal.aborted
      return { output, thread_id: threadId, turn_id: turnId }
    } finally {
      terminal = true
      for (const [id, entry] of openQuestions) {
        clearTimeout(entry.receiptTimer)
        if (!entry.timedOut) notice(id, entry.receiptTimer
          ? '工作项轮次结束前未收到补充答复回执，接收情况未知，未自动重发。' : '工作项轮次已结束，未发送补充答复。')
      }
      openQuestions.clear()
      inquiry.abort()
      clearTimeout(timeout); clearTimeout(startupTimeout); clearTimeout(idleTimeout); signal.removeEventListener('abort', onAbort)
      conn.detach()
      for (const item of pending.values()) item.reject(new Error('Codex 会话已关闭。'))
      pending.clear()
      try { observe?.(undefined) } finally {
        try { await calls.stop() } finally {
          await lease.release(retain ? threadId : undefined)
        }
      }
    }
  }
}
markInvestigation(CodexReasoner.prototype.run)
