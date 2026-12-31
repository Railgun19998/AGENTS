/** ACP keeps AGY permission requests interactive; headless stream-json soft-denies them. */
import { channel } from 'node:diagnostics_channel'
import { setTimeout as delay } from 'node:timers/promises'
import { executionLimits, ExecutionTimeout, runtimeTimeout } from '../execution-clock.ts'
import { useNativeRuntime } from '../../cluster/runtime-pool.ts'
import { ResidentCli } from './resident-cli.ts'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { runtimeEnvironment } from '../../cluster/network.ts'
import { runtimeEntry } from '../../cluster/runtime-entry.ts'
import { agyTokens } from '../../cluster/token-usage.ts'
import type { ReasoningConfiguration } from '../../cluster/configuration-model.ts'
import type { ReasoningResult, SteeringAck } from './codex-reasoner.ts'
import { nativeWorkspace } from './native-workspace.ts'
import { bindDirectFiles, directFileInstructions, directFileTools } from './direct-files.ts'
import { condaRuntimeIdentity, spawnEnvironment } from './environment-process.ts'
import { BeforePromptFailure, BeforePromptTimeout, NativeProviderFailure, NativeSessionMismatch, NativeSessionUnavailable, missingNativeSession, NATIVE_SAFETY_INSTRUCTIONS, inlineDelivery, nativePermissionNotice, nativePrompt, nativeRuleIdentity, type NativeSession } from './native-session.ts'
import { accessDenied, agyModelDecision, agyModelFailure, agyModelLogEvidence, agyProfileEvidence, agyProfileFallback, agyStartupModelEvidence,
  agyStartupProfile, authenticationFailed, isAgyConfigDisconnect, quotaExceeded, rateLimited, type AgyModelFailure } from './agy-startup-log.ts'
import { acquireAgyRules, type RuleLease } from './agy-rule-cache.ts'
import { AgyProfileError, agyBackgroundInstructions, agyCanAsk, agyFormCapability, agyProfile, agyScopedProfile, agyTools } from './agy-tool-policy.ts'
import { AGY_QUESTION, AGY_READ, REQUEST_WORKSPACE } from '../../cluster/tool-names.ts'
import { agyForm } from './agy-elicitation.ts'
import { projectFileOperation } from '../../cluster/investigation-tools.ts'
import { investigationServer, openInvestigationMcp } from './investigation-mcp.ts'
import { AgyProtocolLimit, agyMcpReceipts, agyToolFields, mcpFrame } from './agy-tool-receipts.ts'
import { AgyReadChanged, agyReadSlice } from './agy-read-evidence.ts'
import { agyPlanningReads, canAskForAgyRead } from './agy-planning-read.ts'
import { ProbeDenied, planningReadFailure, readReasons } from '../../cluster/planning-read-error.ts'
import { attachmentImages, attachmentText, AttachmentError } from '../../cluster/attachments.ts'
import { delegationTool, workerDelegationTool } from './single-agent.ts'
import { outputParser } from './visible-output.ts'
import { observeReportValidation, OutputFormat } from './output-format.ts'
import { nativeMessageText, reportAssistantText, reportProgress, reportThoughtBoundary } from '../../cluster/progress-broadcast.ts'
import { excludeWait } from '../../cluster/work-time.ts'
/** Represents a rejected AGY protocol request. */
class AgyRpcRejection extends NativeProviderFailure {}

// ACP can return a provider warning as a successful end_turn. Inspect only the
// reply itself or its report envelope, never quoted evidence or tool payloads.
function quotaBody(output: unknown): string | undefined {
  let value = output
  if (typeof value === 'string' && /^\s*[{"]/.test(value)) {
    try { value = JSON.parse(value) } catch { return }
  }
  if (value && typeof value === 'object' && 'response' in value) value = value.response
  if (value && typeof value === 'object') {
    const report = value as Record<string, unknown>
    value = report.reply ?? report.summary ?? report.text
  }
  if (typeof value !== 'string') return
  const text = value.trim()
  if (/^(?:⚠\uFE0F?\s*)?(?:(?:HTTP )?429[\s:]+)?(?:(?:Individual|Team|Organization|Model|Daily|Weekly) )?quota (?:reached|exceeded|exhausted)(?:[.!:]|$)/i.test(text)
    || /^⚠\uFE0F?\s*(?:You(?:'ve| have) (?:reached|exceeded|exhausted) (?:the |your )?(?:model |usage )?(?:limit|quota)\b|(?:当前模型|模型|账号)?(?:额度|配额)(?:已用尽|不足|耗尽|已达上限))/.test(text)) return text
}
export function agyQuotaNotice(output: unknown): boolean { return quotaBody(output) !== undefined }
export function agyQuotaMessage(output: unknown): string {
  const text = quotaBody(output)
  const match = text && /\bResets in (?:(\d{1,4})h)?(?:(\d{1,2})m)?(?:(\d{1,2})s)?(?=[.\s]|$)/i.exec(text)
  const remaining = match && Number(match[2] ?? 0) < 60 && Number(match[3] ?? 0) < 60
    ? match.slice(1).map((n, i) => n ? Number(n) + ['小时', '分', '秒'][i]! : '').join('') : ''
  return 'AGY 模型额度已用尽，本轮未完成。' + (remaining ? '服务商提示将在' + remaining + '后重置。' : '')
}
const rateLimitMessage = 'AGY 请求频率受限，本轮未完成。'
const startupEvents = channel('agents.agy.startup')
const lifecycleEvents = channel('agents.agy.lifecycle')
/** Only pre-prompt setup checks can issue this. CLI output cannot authorize replay. */
class RetryableStartup extends Error {
  constructor(message: string, readonly thread: string, readonly timeout = false) { super(message) }
}
/** Classify only after the failed transport has closed and its buffered log has been flushed. */
class ModelSetupRejection extends Error {
  pipeEvidence?: ReturnType<typeof agyModelLogEvidence>
  constructor(readonly thread: string, readonly rpc: AgyModelFailure,
    readonly source?: { pid: number; startedAt: number }, quotaMessage?: string) { super(quotaMessage) }
}
const configBackoffMs = [500, 1000, 2000] as const

// Some controller sessions only forward session.started. Keep a redacted
// decision in the host log even there, without changing the event allowlist.
function modelDiagnostic(attempt: number, rpc: AgyModelFailure, log: ReturnType<typeof agyModelLogEvidence> | 'not_checked',
  classification: AgyModelFailure, stop: AgyModelFailure | 'cancelled' | 'prompt_seen' | 'already_submitted'
    | 'insufficient_evidence' | 'retry_limit' | 'deadline' | undefined) {
  const data = { rpc_evidence: rpc, log_match: log, classification,
    prompt_sent: log === 'prompt_seen' || stop === 'already_submitted', retry_count: attempt - 1,
    retry_delay_ms: stop ? null : configBackoffMs[attempt - 1], no_retry_reason: stop ?? null }
  console.warn('[agy.model-setup] ' + JSON.stringify({ at: new Date().toISOString(), ...data }))
  return data
}

/** Single-agent sessions use explicit tools. Formal workers retain their native policy. */
async function pinnedAgent(instructions: string, session: NativeSession, base: string | undefined, signal: AbortSignal, configuration?: ReasoningConfiguration) {
  if (agyScopedProfile(session)) {
    const tools = agyTools(session, configuration)
    const cwd = session.environment?.kind === 'docker' ? session.environment.directory : session.directory
    const prefix = session.purpose === 'master_readonly' ? 'cluster-read-' : session.formal_worker ? 'cluster-worker-' : 'cluster-chat-'
    // Keep the agent name stable for session/load. The immutable lease still hashes the whole body.
    const name = prefix + createHash('sha256').update(JSON.stringify([cwd, tools, nativeRuleIdentity(configuration, session)])).digest('hex').slice(0, 24)
    const access = directFileTools(session) ? '\n' + directFileInstructions
      : session.investigation_tools ? '' : !session.read_only ? '\n文件工具使用绝对路径。工作目录为 ' + JSON.stringify(cwd) + '。'
      : '\n当前没有已验证的列目录、文件名及跨文件正文检索工具。' + (session.agy_read
          ? '使用 ' + AGY_READ + ' 按需核对项目根目录 ' + JSON.stringify(cwd) + ' 下的已知绝对路径。'
          : '本轮无法读取普通项目文本。') + '列明未取得的资料和对结论的影响。'
    const provenance = tools.includes(AGY_READ)
      ? '\n原生 ' + AGY_READ + ' 失败时，user denied permission 也可能来自宿主规则。只有宿主明确记录本人拒绝才能归因于用户。未确认时仅说明读取未获准，不得声称用户点击了拒绝、收到了弹窗或授权了其他操作。' : ''
    const collaboration = session.host_tools?.definitions.length
      ? '\n宿主协作动作是 MCP 工具。使用 call_mcp_tool，ServerName 填 ' + investigationServer +
        '，ToolName 原样填写本轮工具名，Arguments 传对象，无参数传 {}。不要使用 list_resources 查找工具。可用工具为 ' +
        session.host_tools.definitions.map(tool => tool.name === 'agents_' + REQUEST_WORKSPACE
          ? tool.name + '（直接修改项目原目录，Arguments 可用空对象，说明写在正文中）' : tool.name).join('、') + '。' : ''
    const content = agyProfile(name, tools, instructions + access + provenance + collaboration,
      session.investigation_tools?.definitions.length || session.host_tools?.definitions.length ? [investigationServer] : [])
    const lease = await acquireAgyRules(base, nativeRuleIdentity(configuration, session), { [`.agents/agents/${name}.md`]: content }, signal, session)
    return { ...lease, profile: name }
  }
  const content = `---\nname: cluster-native\ndescription: Host-scoped native session\nmainAgent: true\nsubagent: false\n---\n${instructions}\n`
  return acquireAgyRules(base, nativeRuleIdentity(configuration, session), { '.agents/agents/cluster-native.md': content }, signal, session)
}

/** ACP may omit message IDs while a steered prompt produces another final report. */
function guidedOutput(text: string, schema: Record<string, unknown>, accepted: number): unknown {
  if (!accepted) return text
  const format = new OutputFormat(schema), reports: unknown[] = []
  let start = 0, depth = 0, quoted = false, escaped = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!
    if (!depth) {
      if (/\s/.test(char)) continue
      if (char !== '{') return text
      start = index
    }
    if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false }
    else if (char === '"') quoted = true
    else if (char === '{' || char === '[') depth++
    else if ((char === '}' || char === ']') && --depth === 0) {
      // Never salvage an earlier answer from invalid trailing output or skip an invalid report.
      try { reports.push(format.read(text.slice(start, index + 1))) } catch { return text }
      if (reports.length > accepted + 1) return text
    }
  }
  return !depth && reports.length > 1 ? reports.at(-1) : text
}

/** Some ACP versions return a single assistant message for a reply and the
 * following report. Only consider a complete, separate JSON document at the
 * native end. Never extract examples, actions, a partial object or a JSON field. */
function workerMessage(text: string, schema: Record<string, unknown>) {
  const start = text.indexOf('{')
  if (start < 0) return
  const prefix = text.slice(0, start), reply = prefix.trim(), report = text.slice(start).trimEnd()
  if (reply && (!/\n[ \t]*$/.test(prefix) || !nativeMessageText(reply) || /[`~{}]|^["@>]|[：:]$/u.test(reply))) return
  try {
    const raw = JSON.parse(report)
    const body = raw.response ?? raw
    if (!['ready', 'blocked', 'failed'].includes(body.state) || typeof body.summary !== 'string'
      || 'action' in raw || 'action' in body || 'control' in body || 'message' in body) return
    new OutputFormat(schema).read(report)
    return { reply, report }
  } catch { return }
}

// The host envelope also accepts actions (history, snapshots, ...). A plan
// completed after a refusal must not dispatch any such follow-up operation.
function finalPlan(text: string, schema: Record<string, unknown>) {
  try {
    const output = new OutputFormat(schema).read(text)
    if (!output || typeof output !== 'object' || 'action' in output) return
    const body = 'response' in output ? output.response : output
    if (body && typeof body === 'object' && !('action' in body) && 'steps' in body && Array.isArray(body.steps)) return output
  } catch { /* An invalid reply cannot replace the original refusal or enter format repair. */ }
}

/** The original turn may already include a read-only conclusion. Inspect one
 * complete JSON document, never a repair or an executable envelope branch. */
function readOnlyConclusion(text: string, schema: Record<string, unknown>): string | undefined {
  try {
    const raw = JSON.parse(text)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    if ('response' in raw && Object.keys(raw).some(k => k !== 'response' &&
        !(k === 'attachment_notes' && Array.isArray(raw[k]) && !raw[k].length))) return
    const body = 'response' in raw ? raw.response : raw
    if (!body || typeof body.reply !== 'string' || !body.reply.trim() || !Array.isArray(body.questions) ||
        body.questions.length || Object.keys(body).some(k => k !== 'reply' && k !== 'questions' &&
          !(k === 'control' && body.control === null))) return
    new OutputFormat(schema).read(raw)
    return body.reply.trim()
  } catch { return }
}

export async function agyNative(input: string, schema: Record<string, unknown>, signal: AbortSignal,
  configuration: ReasoningConfiguration | undefined, session: NativeSession,
  options: { binary?: string; prefix?: string[]; timeout_ms?: number; startup_timeout_ms?: number; idle_timeout_ms?: number;
    heartbeat_ms?: number; steering_timeout_ms?: number;
    tool_free?: { acquire(): Promise<RuleLease>; prefix(directory: string): string[] };
    instructions?: string; directory?: string; on_guard_violation?: () => void }, observe?: Parameters<import('./codex-reasoner.ts').Reasoner['run']>[6]): Promise<ReasoningResult> {
  if (session.resourceBoundary && session.resourcePaths?.length === 0) session = { ...session, read_only: true }
  session = bindDirectFiles(session, signal, 'AGY')
  if (session.resourceBoundary && session.read_only && session.permission_mode === 'full')
    throw new Error('AGY 只读轮次不能跳过权限检查，未启动。')
  const workspace = session.resourceBoundary && !session.read_only
    ? await nativeWorkspace(session, signal, 'AGY') : undefined
  const deadline = performance.now() + runtimeTimeout(session, options.timeout_ms, 30 * 60000)
  session.submission?.('starting')
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted()
    try {
      return await attemptNative(input, schema, signal, configuration, session, { ...options, workspace }, observe, deadline, attempt)
    } catch (error) {
      if (error instanceof ModelSetupRejection) {
        const source = error.source
        const log = source ? agyStartupModelEvidence(source.pid, source.startedAt) : error.pipeEvidence ?? 'unavailable'
        const cause = agyModelDecision(error.rpc, log)
        const wait = configBackoffMs[attempt - 1]
        const stop = signal.aborted ? 'cancelled' : log === 'prompt_seen' ? 'prompt_seen'
          : cause === 'unknown' ? 'insufficient_evidence' : cause !== 'network' ? cause
          : wait === undefined ? 'retry_limit' : deadline - performance.now() < wait + 1000 ? 'deadline' : undefined
        const details = modelDiagnostic(attempt, error.rpc, log, cause, stop)
        signal.throwIfAborted()
        const mode = session.permission_mode ?? 'ask'
        try {
          session.event('session.diagnostic', { category: cause === 'network' ? 'startup_incomplete'
            : cause === 'authentication' ? 'authentication_required' : 'protocol_error',
            requested_mode: mode, os_sandbox: 'requested_unverified', ...details })
        } catch { throw new Error('原生 AGY 事件保存失败，已停止调用。') }
        const history = attempt === 1 ? '未自动重试。' : `已自动重试 ${attempt - 1} 次。`
        if (log === 'prompt_seen') throw new AgyRpcRejection('AGY 原生日志已有提交记录，无法确认发送状态，已停止重试。', 'unknown')
        if (cause === 'authentication') throw new AgyRpcRejection('原生 AGY 需要登录验证，未发送本轮内容。' + history, cause)
        if (cause === 'permission') throw new AgyRpcRejection('原生 AGY 访问被拒绝，未发送本轮内容。' + history, cause)
        if (cause === 'quota') throw new AgyRpcRejection((error.message || agyQuotaMessage('')) + history, cause)
        if (cause === 'rate_limit') throw new AgyRpcRejection(rateLimitMessage + history, 'unknown')
        if (cause === 'unknown') throw new BeforePromptFailure('AGY 设置模型失败（-32602），未发送本轮内容。证据不足，无法确认原因。' + history, 'model_rejected')
        if (cause !== 'network') throw new BeforePromptFailure('原生 AGY 协议请求失败（-32602），设置模型时被拒绝，未发送本轮内容。请检查模型。' + history, 'model_rejected')
        const message = 'AGY 获取模型配置时连接中断（-32602），未发送本轮内容。'
        if (wait === undefined || stop)
          throw new BeforePromptFailure(message + history + (wait === undefined ? '' : '剩余时间不足。') + '请检查网络或代理。', 'config_disconnect')
        reportProgress(configuration, { kind: 'progress', state: 'completed',
          text: message + `${wait / 1000} 秒后进行第 ${attempt}/${configBackoffMs.length} 次启动重试。` })
        try { await excludeWait(configuration, () => delay(wait, undefined, { signal })) }
        catch (cause) {
          if (signal.aborted) modelDiagnostic(attempt, error.rpc, log, 'network', 'cancelled')
          throw cause
        }
        session = { ...session, resumed_thread: error.thread }
        continue
      }
      // Keep the established timeout/incomplete-mode policy separate from model disconnects.
      if (!(error instanceof RetryableStartup) || attempt !== 1 || signal.aborted || options.tool_free
        || deadline - performance.now() < 1000) {
        if (error instanceof RetryableStartup && error.timeout) throw new BeforePromptTimeout(error.message, attempt > 1)
        throw error
      }
      if (error.thread) session = { ...session, resumed_thread: error.thread }
      reportProgress(configuration, { kind: 'progress', state: 'completed',
        text: error.message + ' 已关闭上次进程，准备重试一次。' })
    }
  }
}
type GuardedOptions = Parameters<typeof agyNative>[5] & { workspace?: Awaited<ReturnType<typeof nativeWorkspace>> }
async function attemptNative(input: string, schema: Record<string, unknown>, signal: AbortSignal,
  configuration: ReasoningConfiguration | undefined, session: NativeSession, options: GuardedOptions,
  observe: Parameters<typeof agyNative>[6], deadline: number, attempt: number): Promise<ReasoningResult> {
  const mode = session.peer_answer ? 'ask' : session.permission_mode ?? 'ask', full = mode === 'full'
  const nativeMode = session.read_only || session.peer_answer ? 'plan' : 'default'
  const binary = session.environment?.kind === 'docker' ? 'agy' : options.binary || runtimeEntry('antigravity_cli', configuration?.runtime.path).path
  const investigation = session.purpose === 'master_readonly'
  if (investigation && (!session.read_only || !session.no_subagents || full || options.tool_free))
    throw new AgyProfileError('AGY 只读调查权限配置冲突。', '只读调查权限配置冲突')
  const baseInstructions = options.tool_free || options.instructions?.startsWith(NATIVE_SAFETY_INSTRUCTIONS)
    ? options.instructions ?? NATIVE_SAFETY_INSTRUCTIONS : [NATIVE_SAFETY_INSTRUCTIONS, options.instructions].filter(Boolean).join('\n\n')
  const background = options.tool_free ? '' : [agyBackgroundInstructions(session, configuration),
    options.workspace && options.workspace.instructions + '未开放工作区外的图片生成功能。'].filter(Boolean).join('\n')
  // A peer continuation shares the producer's ACP rules, but not its reporting duties.
  if (session.formal_worker && background) input = background + '\n\n' + input
  const instructions = options.tool_free ? baseInstructions : [baseInstructions,
    agyFormCapability(session, configuration) && `若需用户决定，可用 ${AGY_QUESTION}。成员答疑期间禁止向用户提问。禁止索取凭据，回答不能替代审批或扩大授权。`,
    !session.formal_worker && background].filter(Boolean).join('\n')
  let transferred = false
  let pinned: (RuleLease & { profile?: string }) | undefined
  if (session.investigation_tools?.definitions.some(t => projectFileOperation(t.name)) ||
      session.agy_read && (investigation || session.investigation_tools) ||
      session.investigation_tools?.nativeRead && !investigation)
    throw new AgyProfileError('AGY 存在已失效的项目工具配置，未发送本轮内容。', '读取权限冲突')
  const mcp = await openInvestigationMcp(session, signal, !!options.workspace)
  try {
    // The producer's sandboxed profile identifies its resident ACP connection.
    // Only the restricted session below controls prompt mode, approvals and tools.
    const profile = session.peer_answer && session.peer_transport ? { ...session, ...session.peer_transport } : session
    pinned = options.tool_free ? await options.tool_free.acquire() : await pinnedAgent(instructions, profile, options.directory, signal, configuration)
    signal.throwIfAborted()
    const remaining = Math.floor(deadline - performance.now())
    if (remaining <= 0) throw new Error('原生 AGY 准备会话时已达总时限，未发送本轮内容。')
    return await runPinned(input, schema, signal, configuration, session, { ...options, timeout_ms: remaining }, observe,
      instructions, pinned, mode, full, nativeMode, binary, attempt, () => { transferred = true }, mcp)
  } finally { mcp?.close(); if (!transferred) await pinned?.close() }
}
/** The outer lease guard covers setup failures before a native process has been created. */
async function runPinned(input: string, schema: Record<string, unknown>, signal: AbortSignal, configuration: ReasoningConfiguration | undefined,
  session: NativeSession, options: GuardedOptions, observe: Parameters<typeof agyNative>[6], instructions: string,
  pinned: RuleLease & { profile?: string }, mode: string, full: boolean, nativeMode: string, binary: string, attempt: number, transfer: () => void,
  mcp?: Awaited<ReturnType<typeof openInvestigationMcp>>) {
  const investigation = session.purpose === 'master_readonly'
  const plain = configuration?.output_mode === 'text'
  const canAsk = agyCanAsk(options.tool_free ? undefined : session, configuration)
  const forms = agyFormCapability(options.tool_free ? undefined : session, configuration)
  const workerProtocol = session.formal_worker ? configuration?.context_protocol : undefined
  const delivery = nativePrompt(configuration, session.resumed_thread, instructions, schema, {
    workerProtocol, peer: session.peer_answer, output_mode: configuration?.output_mode,
    purpose: configuration?.prompt_purpose, mode: configuration?.mode, visible: !!configuration?.visible_output,
    permission: mode, read_only: session.read_only, network: session.network_access, no_subagents: session.no_subagents, purpose_scope: session.purpose,
  })
  const reads = agyPlanningReads(session, signal)
  // A runtime may use a path or a tool description as its correlation ID.
  const publicReadId = (id: unknown) => typeof id !== 'string' ? undefined
    : /^(?:read-\d+|[0-9a-f]{8}-[0-9a-f-]{27})$/i.test(id) ? id
    : 'read-' + createHash('sha256').update(id).digest('hex').slice(0, 24)
  if (reads && (!canAskForAgyRead(session) || options.tool_free || !pinned.profile ||
      (session.agy_read || session.investigation_tools?.nativeRead) && process.env.CLUSTER_INVESTIGATION_TOOLS === '0'))
    throw new AgyProfileError('AGY 规划读取范围已变化，未发送本轮内容。', '读取权限冲突')
  const isolate = !!reads || !options.tool_free && session.read_only && session.environment?.kind !== 'docker'
  const cwd = isolate ? pinned.directory : session.directory
  const inputDirs = isolate ? [] : [...new Set((session.read_paths ?? []).map(path => dirname(path)))].flatMap(path => ['--add-dir', path])
  const started = performance.now()
  const selectedProfile = options.tool_free ? 'cluster-text' : pinned.profile
  const agent = selectedProfile ?? (full ? 'cluster-native' : undefined)
  // A Docker/Conda wrapper PID cannot identify the CLI's own log file. Bind
  // startup evidence to this child's pipe instead. No proof means no prompt.
  const pipeLog = !!agent && (!!options.workspace || session.environment?.kind === 'docker' ||
    session.environment?.kind === 'conda' && process.platform !== 'win32')
  // Peer continuations always use the narrower plan profile.
  const restrictAnswer = session.peer_answer && session.permission_mode === 'full'
  const profile = session.peer_transport ?? session
  const transportMode = session.peer_answer && !profile.read_only && !restrictAnswer ? 'default' : nativeMode
  // ACP's auto reviewer and skip-permissions would both bypass the project policy.
  const hostReview = () => nativeMode === 'default' && (mode === 'auto' || mode === 'full')
  const reportPermissions = () => record('session.permissions', { mode, native_mode: nativeMode,
    ...hostReview() && { reviewer: 'host' } })
  const prefix = options.tool_free?.prefix(pinned.directory) ?? [...options.prefix ?? [], ...restrictAnswer ? ['--settings', JSON.stringify({
    toolPermission: 'strict', permissions: { deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)'] },
  })] : reads ? ['--settings', JSON.stringify({
    toolPermission: 'strict', trustedWorkspaces: [pinned.directory],
    permissions: { ask: ['read_file(*)'], deny: ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)'] },
  })] : []]
  const startedAt = Date.now()
  const lease = await useNativeRuntime(configuration, 'agy-acp',
    [binary, prefix, pinned.key, pinned.directory, agent, inputDirs, transportMode, instructions, mcp?.config, forms, options.workspace?.identity], signal, session.resumed_thread, () => {
      const argv = [...prefix, 'acp', '--add-dir', pinned.directory, ...agent ? ['--agent', agent] : [],
        ...pipeLog && !options.workspace ? ['--log-file', '/dev/stderr'] : [],
        ...inputDirs, '--sandbox']
      const env = runtimeEnvironment(configuration?.proxy)
      const child = options.workspace ? options.workspace.spawn(binary, argv, env) :
        spawnEnvironment(binary, argv, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env }, session.environment)
      const transport = Object.assign(new ResidentCli(child, pinned, !session.environment || session.environment.kind === 'local'), { init: undefined as any,
        activeMode: '', availableModes: new Set<string>(),
        contextWindow: undefined as number | undefined, progressModel: undefined as string | undefined })
      transfer()
      return transport
  })
  const conn = lease.resource, { child, lines } = conn
  // Never read host logs using a wrapper's PID.
  const logSource = () => options.workspace || session.environment?.kind === 'docker' ? undefined
    : session.environment?.kind === 'conda' ? condaRuntimeIdentity(child)
    : child.pid ? { pid: child.pid, startedAt } : undefined
  let retain = false
  let bytes = 0, thread = session.resumed_thread ?? '', turnId = '', prompting = false, terminal = false, answer = '', messageId = ''
  const investigationKinds = new Set(session.network_access ? ['read', 'think', 'search'] : ['read', 'think'])
  const imageAllowed = !options.tool_free && agyTools(session, configuration).includes('generate_image')
  const forbiddenDelegation = (tool: Record<string, any>) =>
    [tool.name ?? tool.title ?? tool.kind, tool.name === 'call_mcp_tool' ? tool.rawInput?.ToolName : undefined]
      .some(name => session.formal_worker && workerDelegationTool(name) || session.no_subagents && delegationTool(String(name ?? '')))
  const controlled = (tool: Record<string, any>) => !!session.investigation_tools && !(reads && tool.name === 'read_file') || mcpFrame(tool) ||
    session.read_only && (tool.name === 'read_file' && !reads || /^(?:list_dir|find_by_name|grep_search)$/.test(tool.name ?? ''))
  const policyFailure = () => {
    options.on_guard_violation?.()
    if (prompting) return new Error('AGY 返回了超出当前授权范围的工具调用，已停止处理，未自动重试。')
    return new AgyProfileError('AGY 未加载指定的 Agent，已停止调用，本轮内容尚未发送。', '运行时未加载指定的 Agent')
  }
  const outputSource: { thread_id?: string; message_id?: string } = {}
  let visible = outputParser(configuration, outputSource)
  let failure: Error | undefined, denied = false, denialSummary = '', denialReason = '', configOptions: any[] = []
  let unsafeToFinish = false, finishingPlan = false, answerBeforeReceipts = false
  let contextWindow: number | undefined, lastContextTokens: number | undefined
  const pending = new Map<number, { method: string; resolve(value: any): void; reject(error: Error): void }>()
  let acceptingGuidance = false, primaryPromptId = -1, primaryEnded = false, guidanceCount = 0, acceptedGuidance = 0, pendingGuidanceReplies = 0
  const generationOpen = () => prompting && !terminal && (!primaryEnded || pending.size > 0)
  // The provider may batch several frames in one stdout write. A late frame
  // after end_turn must not complete a missing receipt or earn a new grant.
  const toolsSealed = () => finishingPlan || denied && primaryEnded && !pending.size
  // A receipt deadline is never an RPC deadline. Only this turn owns these waiters.
  let waitingAcks = 0, wake: (() => void) | undefined
  let lastProgressAt: string | undefined, latestIsAnswer = false, reportEnded = false
  const invocation = randomUUID()
  let closeReason = 'startup_failure', validation = 'not_checked'
  const lifecycle = (event: string, rpc_id?: number) => {
    // No CLI-supplied strings (including session IDs) or tool payloads in these diagnostics.
    const data = { at: new Date().toISOString(), invocation, event, rpc_id, pending_requests: pending.size,
      waiting_receipts: waitingAcks, last_progress_at: lastProgressAt ?? null, validation,
      reason: event === 'release' || event === 'interrupted' ? closeReason : undefined }
    if (lifecycleEvents.hasSubscribers) lifecycleEvents.publish(data)
    console.info('[agy.lifecycle] ' + JSON.stringify(data))
  }
  // A plan or revision is a proposal for host validation and user approval.
  // A worker/verifier result can advance work, so it must cover the latest steer.
  const planning = configuration?.prompt_purpose === 'plan' && configuration.mode === 'plan'
    && !configuration.visible_output && !configuration.auxiliary_instruction && !session.formal_worker && !session.peer_answer
  let guidedSegment = false, segmentGuidance = 0, hadNativeMessage = false, priorResult: string | undefined
  let primaryBoundary: 'result' | 'reply' | undefined
  const completedMessages = new Set<string>()
  const publishSegment = (text: string) => {
    if (messageId && completedMessages.has(messageId)) return
    if (messageId) completedMessages.add(messageId)
    const kind = reportAssistantText(configuration, guidedSegment, text, thread, messageId)
    if (kind && !configuration?.visible_output) hadNativeMessage = true
    if (kind === 'native_message') pendingGuidanceReplies = Math.max(0, pendingGuidanceReplies - 1)
  }
  const toolProgress = new Map<string, { status?: string; content?: string; output?: string }>()
  const permissions = new Set<string | number>(), tools = new Map<string, Record<string, any>>()
  // ACP permits a session-only form and does not require tool_call before elicitation/create.
  // A fresh correlation ID is bound here, never inherited from a replay or a business tool.
  const askCalls = new Map<string, 'started' | 'elicited' | 'asked' | 'ended'>()
  const unavailable = new Set<string>()
  let asking = false, pendingCall: string | undefined
  const idleMs = runtimeTimeout(session, options.idle_timeout_ms, executionLimits.idle)
  let idle: NodeJS.Timeout | undefined, heartbeat: NodeJS.Timeout | undefined, lastActivity = started, approvals = 0
  // Keep only a bounded prefix in memory. Only fixed categories can cross the diagnostic boundary.
  let stderr = '', stderrTruncated = false, configFailure = false, tail = ''
  let startupEvidence = ''
  child.stderr.setEncoding('utf8')
  conn.listen(child.stderr, 'data', (chunk: string) => {
    if (pipeLog && !prompting && startupEvidence.length <= 256 * 1024)
      startupEvidence += chunk.slice(0, 256 * 1024 + 1 - startupEvidence.length)
    stderrTruncated ||= stderr.length + chunk.length > 4096
    stderr += chunk.slice(0, 4096 - stderr.length)
    const window = tail + chunk
    if (!prompting && isAgyConfigDisconnect(window)) configFailure = true
    tail = window.slice(-256)
    if (agent && agyProfileFallback(window, agent)) fail(policyFailure())
  })
  const configDisconnected = () => configFailure
  const diagnostic = () => quotaExceeded.test(stderr) ? 'quota'
    : authenticationFailed.test(stderr) ? 'authentication'
    : accessDenied.test(stderr) ? 'permission'
    : rateLimited.test(stderr) ? 'rate_limit'
    : configDisconnected() || /ECONN|ENOTFOUND|ETIMEDOUT|network|proxy|bad record mac|TLS handshake timeout|connection reset|网络连接(?:异常|中断|断开)/i.test(stderr) ? 'network'
    : /auth|login/i.test(stderr) ? 'authentication' : 'other'
  const upstreamNetworkError = (text: string) => {
    const trimmed = text.trim()
    return /^(?:⚠\s*)?(?:There was a network issue connecting to the server|Network error|Failed to connect to the server|Connection (?:reset|refused|timed out)|TLS handshake timeout)\b/i.test(trimmed)
      || /^⚠\uFE0F?\s*[^\r\n]*(?:network issue|connecting to the server|connection reset|TLS handshake timeout|bad record mac|ECONNRESET|ETIMEDOUT|EOF)\b/i.test(trimmed)
      || /^⚠\uFE0F?\s*(?:网络连接(?:异常|中断|断开)|连接服务器时出现网络问题)/.test(trimmed)
  }
  const throttled = (text: string) => /^\s*(?:⚠\uFE0F?\s*)?(?:Rate limit exceeded|Too many requests|请求频率过高|请求过于频繁)(?:[.!:。！：]|$)/i.test(text)
  // A terminal JSON fence after prose can be a quoted report. During formal
  // work keep the entire candidate for validation, even across a steering ack.
  const plainReply = (text: string) => !configuration?.visible_output && nativeMessageText(text, plain)
    && (plain || !(/^[ \t]*(?:`{3,}|~{3,})(?:[ \t]*json)?\s*[\[{]/im.test(text) && /\n[ \t]*(?:`{3,}|~{3,})\s*$/.test(text)))
    && !/^\s*"/.test(text) && !agyQuotaNotice(text) && !throttled(text) && !upstreamNetworkError(text)
  const workerOutput = (text: string) => session.formal_worker && !session.peer_answer && !configuration?.visible_output
    ? workerMessage(text, schema) : undefined
  const planOutput = (text: string) => planning && text.trimStart().startsWith('{') && finalPlan(text, schema)
  const splitReport = (text: string) => {
    const separate = reportEnded && workerOutput(text)
    return separate && separate.reply && plainReply(separate.reply) ? separate : undefined
  }
  const finishMessage = (text: string) => {
    // Only a complete message can become a candidate. Keep the original envelope
    // intact for normal validation, including attachment notes and revision fields.
    if (planOutput(text)) {
      priorResult = text
      publishSegment('')
      return
    }
    const parts = workerOutput(text)
    if (parts && (!parts.reply || plainReply(parts.reply))) {
      // A steer may have arrived after this message began, before its ID changed.
      priorResult = segmentGuidance === guidanceCount ? parts.report : undefined
      publishSegment(parts.reply)
    } else {
      if (!plainReply(text)) priorResult = undefined
      publishSegment(text)
    }
  }
  const fail = (message: string | Error, reason = prompting ? 'protocol_error' : 'startup_failure') => {
    if (terminal) return
    closeReason = reason
    terminal = true; failure = typeof message === 'string' ? new Error(message) : message
    if (prompting) lifecycle('interrupted')
    if (!prompting) mcp?.close() // Wake any outstanding tools/list wait.
    for (const request of pending.values()) request.reject(failure)
    pending.clear()
    wake?.()
  }
  const send = (message: unknown) => {
    if (!terminal && !signal.aborted) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message as object }) + '\n',
      error => { if (error) fail('原生 AGY 输入连接断开。') })
  }
  // AGY 1.6.4 may abort all outstanding reads on receiving reject_once.
  // Record the refusal immediately. Hold only its negative RPC response until
  // the already registered siblings finish, with one deadline for the batch.
  const deferredRejects = new Map<string, { id: string | number; optionId: string }>()
  let rejectionTimer: NodeJS.Timeout | undefined
  let rejectionWindowClosed = false
  const flushRejects = () => {
    clearTimeout(rejectionTimer)
    rejectionWindowClosed = true
    for (const { id, optionId } of deferredRejects.values())
      send({ id, result: { outcome: { outcome: 'selected', optionId } } })
    deferredRejects.clear()
  }
  // A negative reply may cancel the entire ACP batch. Count only native
  // execution time toward this short grace period, never the owner's wait.
  const scheduleRejects = () => {
    if (deferredRejects.size && !reads?.reviewing())
      rejectionTimer ??= setTimeout(flushRejects, Math.min(600, idleMs / 3))
  }
  const requestRpc = (method: string, params: unknown, resolve: (value: any) => void, reject: (error: Error) => void) => {
    if (terminal) { reject(failure ?? new Error('原生 AGY 会话已结束。')); return }
    const id = ++conn.sequence
    pending.set(id, { method, resolve, reject })
    if (method === 'session/prompt' && id !== primaryPromptId) lifecycle('steering_submitted', id)
    try { send({ id, method, params }) } catch { fail('原生 AGY 输入连接断开。') }
  }
  const rpc = (method: string, params: unknown) => new Promise<any>((resolve, reject) => requestRpc(method, params, resolve, reject))
  const activity = () => {
    if (!(acceptingGuidance || finishingPlan) || terminal || approvals) return
    lastActivity = performance.now()
    clearTimeout(idle)
    idle = setTimeout(() => fail('原生 AGY 生成空闲超时，' + idleMs + 'ms 未收到本轮有效进展，未自动重试。', 'idle_timeout'), idleMs)
  }
  const progress = (answerChunk = false, delayedToolEnd = false) => {
    lastProgressAt = new Date().toISOString()
    if (!delayedToolEnd) { latestIsAnswer = answerChunk; reportEnded = false }
    activity()
    session.activity?.('progress')
  }
  const observeTool = (update: Record<string, any>) => {
    const id = update.toolCallId
    if (typeof id !== 'string' || !id.trim()) return
    const previous = toolProgress.get(id)
    const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_key, item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)).digest('hex')
    const hasOutput = (value: unknown) => value != null && (typeof value === 'string' ? !!value.trim()
      : typeof value !== 'object' || Object.keys(value).length > 0)
    const current = {
      status: ['pending', 'in_progress', 'completed', 'failed', 'cancelled'].includes(update.status) ? update.status : previous?.status,
      content: Array.isArray(update.content) && update.content.some(hasOutput) ? digest(update.content) : previous?.content,
      output: hasOutput(update.rawOutput) ? digest(update.rawOutput) : previous?.output,
    }
    if (!previous && update.sessionUpdate !== 'tool_call' && !current.status && !current.content && !current.output) return
    if (previous && previous.status === current.status && previous.content === current.content && previous.output === current.output) return
    toolProgress.set(id, current)
    // A delayed terminal snapshot of an earlier tool does not erase a newer report.
    progress(false, !!previous && ['completed', 'failed', 'cancelled'].includes(current.status ?? ''))
    if (latestIsAnswer && primaryEnded && !waitingAcks) wake?.()
  }
  const record = (type: string, data: Record<string, unknown>) => {
    try {
      if (type === 'native.tool') session.event(type, data, thread)
      else session.event(type, data)
    } catch { fail('原生 AGY 事件保存失败，已停止调用。') }
  }
  // Both an ordinary tool and a standalone ACP question can follow a text preamble with no messageId.
  const beginTool = () => {
    reportThoughtBoundary(configuration)
    primaryBoundary = undefined
    latestIsAnswer = false
    try {
      finishMessage(visible?.finish() ?? answer)
      priorResult = undefined
      visible = outputParser(configuration, outputSource)
    } catch { fail('AGY 中间输出尚未完整结束。'); return false }
    answer = ''; messageId = ''
    return true
  }
  const rejectReceipt = (tool?: Record<string, any>, invalidRead = false, error?: unknown) => {
    if (terminal) return
    // A refused or orphaned call must never look like an empty, safe turn.
    record('native.tool', { thread_id: thread, turn_id: turnId, name: !tool || mcpFrame(tool) ? 'call_mcp_tool' : 'unverified', kind: 'execute',
      toolCallId: invalidRead ? publicReadId(tool?.toolCallId) : typeof tool?.toolCallId === 'string' ? tool.toolCallId : undefined,
      sessionUpdate: tool?.sessionUpdate, status: 'failed', result_type: 'unverified',
      ...(invalidRead && { read_reason: error instanceof ProbeDenied ? error.reason : 'unknown' }) })
    if (error instanceof AgyProtocolLimit || error instanceof AgyReadChanged) {
      fail(error)
      return
    }
    if (invalidRead) {
      options.on_guard_violation?.()
      const denied = error instanceof ProbeDenied ? error : new ProbeDenied('unknown')
      const invalid = new Error('AGY 原生读取请求或回执未通过校验。' + readReasons[denied.reason] + '已停止处理，未自动重试。')
      planningReadFailure.set(invalid, denied)
      fail(invalid)
    } else fail(policyFailure())
  }
  const receipts = mcp && agyMcpReceipts(session, signal, rejectReceipt)
  conn.listen(lines, 'line', line => {
    if (terminal) return
    bytes += Buffer.byteLength(line)
    if (bytes > 32 * 1024 * 1024) { fail('原生 AGY 协议输出超过限制。'); return }
    let message: any
    try { message = JSON.parse(line) } catch { fail('原生 AGY 返回无效协议数据。'); return }
    if (!message || message.jsonrpc !== '2.0') { fail('原生 AGY 返回无效协议数据。'); return }
    if (message.id !== undefined && message.method) {
      if (toolsSealed() || denied && reads && message.method !== 'session/request_permission') {
        send({ id: message.id, error: { code: -32601, message: 'No tools or questions during finalization' } })
        fail(policyFailure()); return
      }
      if (message.method === 'elicitation/create' && canAsk) {
        const { id, params } = message
        if (!thread || params?.sessionId !== thread) { fail(new NativeSessionMismatch()); return }
        if (!generationOpen() || !acceptingGuidance || asking || signal.aborted || permissions.has(id)
          || !(typeof id === 'string' && id.trim() || Number.isSafeInteger(id))) {
          fail('原生 AGY 提问已过期或重复。'); return
        }
        permissions.add(id)
        const call = params.toolCallId
        if (call != null && (typeof call !== 'string' || !call.trim() || tools.has(call) || unavailable.has(call)
          || askCalls.has(call) && askCalls.get(call) !== 'started')) {
          fail('AGY 提问未关联本轮 ask_question。'); return
        }
        let form
        try { form = agyForm(params) }
        catch {
          // Unsupported modes and schemas must not become permission requests or an implicit acceptance.
          send({ id, error: { code: -32602, message: 'Unsupported elicitation form' } }); return
        }
        if (!beginTool()) return
        if (call != null) askCalls.set(call, askCalls.has(call) ? 'asked' : 'elicited')
        pendingCall = call ?? undefined
        asking = true; approvals++; clearTimeout(idle)
        const { questions, respond } = form
        void Promise.resolve().then(() => {
          if (!generationOpen() || signal.aborted) return
          session.assertWork?.()
          return configuration?.ask_user && !session.formal_worker
            ? configuration.ask_user(questions)
            : session.request('item/tool/requestUserInput', { questions, native_request_id: String(id) })
        }).then(value => {
          if (!generationOpen() || signal.aborted) return
          session.assertWork?.()
          send({ id, result: respond(value) })
        }).catch(() => fail('AGY 提问已失效或回答与原问题不匹配，未返回答案。'))
          .finally(() => { asking = false; pendingCall = undefined; approvals--; activity() })
        return
      }
      if (message.method !== 'session/request_permission') {
        send({ id: message.id, error: { code: -32601, message: 'Unsupported client request' } })
        fail('原生 AGY 请求了未接入的客户端能力，未自动批准。'); return
      }
      if (options.tool_free) {
        options.on_guard_violation?.()
        send({ id: message.id, result: { outcome: { outcome: 'cancelled' } } })
        fail('AGY 无工具推理请求了业务工具，已终止。'); return
      }
      const params = message.params
      if (!thread || params?.sessionId !== thread) { fail(new NativeSessionMismatch()); return }
      if (!prompting || !params.toolCall?.toolCallId || !Array.isArray(params.options)) { fail('原生 AGY 权限请求无效。'); return }
      if (permissions.has(message.id)) {
        if (reads) rejectReceipt(params.toolCall, true)
        return
      }
      permissions.add(message.id)
      const tool = { ...tools.get(params.toolCall.toolCallId), ...params.toolCall }
      unavailable.add(tool.toolCallId)
      if (tool.name === 'ask_question' || askCalls.has(tool.toolCallId)) {
        send({ id: message.id, result: { outcome: { outcome: 'cancelled' } } })
        fail('AGY 不能通过权限审批请求用户回答。'); return
      }
      const singleOption = (kind: string) => {
        const option = params.options.find((item: any) => item?.kind === kind)
        return typeof option?.optionId === 'string' && option.optionId.trim() &&
          params.options.filter((item: any) => item?.optionId === option.optionId).length === 1 ? option : undefined
      }
      const once = singleOption('allow_once'), reject = singleOption('reject_once')
      const respond = (accepted: boolean, reason = '宿主审批未批准本次操作。') => {
        if (terminal || signal.aborted) return
        denied ||= !accepted
        if (!accepted) {
          if (receipts && mcpFrame(tool)) {
            try { receipts.refuse(tool) }
            catch (error) { rejectReceipt(tool, false, error); return }
          }
          // Never use a report started before the refusal, or interpret a
          // missing one-shot rejection option as an acknowledged denial.
          unsafeToFinish ||= !reject || !!answer.trim()
          denialReason ||= reason
          if (reads && (tool.name === 'read_file' || reads.owns(tool.toolCallId))) {
            const category = reads.denial(tool.toolCallId)?.kind ?? 'unknown'
            denialSummary ||= reason
            record(category === 'cancelled' ? 'permission.cancelled' : 'permission.rejected', { tool_call_id: publicReadId(tool.toolCallId), tool: 'read_file',
              read_reason: category, decision_source: category === 'user_rejected' ? 'owner' : category === 'review_unavailable' ? 'unconfirmed' : 'host',
              status: category === 'cancelled' ? 'cancelled' : 'rejected' })
          } else {
            unsafeToFinish = true
            const privateInput = controlled(tool) || tool.name === 'read_file'
            const details = privateInput ? {} : { arguments: tool.rawInput ?? {}, locations: tool.locations ?? [] }
            const toolName = privateInput ? tool.name : tool.name ?? tool.title ?? tool.kind
            const operation = JSON.stringify({ tool: toolName, ...details },
              (key, value) => /authorization|api.?key|password|secret|access.?token/i.test(key) ? '[redacted]' : value)
            denialSummary = `原因：${reason}\n操作：${operation.slice(0, 4000)}`
            record('permission.rejected', { native_request_id: String(message.id), tool_call_id: tool.toolCallId,
              tool: toolName, kind: tool.kind, ...details, reason })
          }
        }
        if (!accepted && reject && !unsafeToFinish && !rejectionWindowClosed && reads?.pendingSiblings() &&
            reads.denial(tool.toolCallId)) {
          deferredRejects.set(tool.toolCallId, { id: message.id, optionId: reject.optionId })
          scheduleRejects()
          return
        }
        if (deferredRejects.size && (unsafeToFinish || !reads?.pendingSiblings())) flushRejects()
        else scheduleRejects()
        const option = accepted ? once : reject
        send({ id: message.id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } })
      }
      const reading = reads && (tool.name === 'read_file' || reads.owns(tool.toolCallId))
      const noOnce = '运行时未提供单次允许选项或选项编号冲突，不能替换为永久授权；未发起人工审批。'
      if (!once && !reading) { respond(false, noOnce); return }
      if (forbiddenDelegation(tool)) {
        options.on_guard_violation?.()
        respond(false, '当前会话禁止子 Agent 委派；未发起人工审批。'); return
      }
      if (session.peer_answer) { respond(false, '答疑不接受操作审批。'); return }
      if (reading) {
        try {
          // Keep the refusal terminal for actions. Only independent reads
          // already registered before an isolated file denial can still apply.
          const stop = denied && (unsafeToFinish || !reads.independent(tool.toolCallId))
          const accepted = reads.permit(tool, stop ? 'cancelled' : once ? 'once' : 'unavailable',
            once && reject ? () => generationOpen() && !toolsSealed() && !failure &&
              (!denied || !unsafeToFinish && reads.independent(tool.toolCallId)) : undefined)
          const settle = (ok: boolean) => respond(ok, once ? readReasons[reads.denial(tool.toolCallId)?.kind ?? 'unknown'] : noOnce)
          if (typeof accepted === 'boolean') settle(accepted)
          else {
            approvals++
            clearTimeout(idle)
            clearTimeout(rejectionTimer)
            rejectionTimer = undefined
            void accepted.then(ok => {
              if (terminal || signal.aborted || failure) return
              if (ok) {
                reads.assertScope()
                record('permission.approved', { tool_call_id: publicReadId(tool.toolCallId), tool: 'read_file', decision_source: 'owner' })
              }
              if (!failure) settle(ok)
            }).catch(() => fail('原生读取审批已失效，本次读取未放行。')).finally(() => { approvals--; activity() })
          }
        } catch (error) { respond(false, '本次原生读取与申请不一致。'); rejectReceipt(tool, true, error) }
        return
      }
      if (denied && reads) { respond(false, '本轮读取已受限，未授予新的工具权限。'); return }
      if (controlled(tool)) {
        respond(!!mcp?.listed && !!receipts?.permits(tool), '本次只读调查仅允许登记的受管工具。'); return
      }
      if (investigation && !investigationKinds.has(tool.kind)) {
        respond(false, '本次只读调查未开放此工具，未发起人工审批。'); return
      }
      const image = tool.name === 'generate_image'
      if (image && !imageAllowed) { respond(false, '当前会话未开放图片生成。'); return }
      if (session.read_only && !full && !image && !['read', 'search', 'think', ...session.network_access &&
        (session.purpose === 'master_readonly' || tool.name === 'search_web' && !session.peer_answer) ? ['fetch'] : []].includes(tool.kind)) {
        respond(false, '已批准的执行范围为原生工具只读，此工具需要执行或修改能力；未发起人工审批。'); return
      }
      // A scoped ACP permission may repeat only the display title. Keep the name
      // from its tool_call so every permission mode can classify pure web access.
      const nativeName = agyScopedProfile(session) || session.formal_worker || hostReview() ? tool.name : params.toolCall.name
      approvals++; clearTimeout(idle)
      void Promise.resolve().then(() => session.request(tool.kind === 'edit' ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval',
        { ...hostReview() && { harnessTool: true }, tool: nativeName ?? tool.title ?? tool.kind, kind: tool.kind, arguments: tool.rawInput ?? tool.args ?? {}, locations: tool.locations ?? [],
          cwd: session.directory, native_request_id: String(message.id) })).then((value: any) => respond(value?.decision === 'accept'),
        () => fail('原生 AGY 权限答复已失效，未执行待批准操作。')).finally(() => { approvals--; activity() })
      return
    }
    if (message.id !== undefined) {
      const request = pending.get(message.id)
      if (!request) return
      if (request.method === 'session/prompt' && pending.size === 1 && asking) { fail('原生 AGY 在用户回答前提前结束，未接收结果。'); return }
      if (request.method === 'session/prompt' && (pending.size === 1 && approvals || deferredRejects.size)) { fail('原生 AGY 在权限审批答复前提前结束，未接收结果。', 'approval_incomplete'); return }
      if (request.method === 'session/prompt' && !message.error && message.result?.stopReason === 'end_turn'
        && (message.result.sessionId === undefined || message.result.sessionId === thread)) {
        reportEnded = latestIsAnswer
        // The primary end can precede a further generation. A steering RPC
        // alone may arrive between two text deltas and cannot split them.
        if (message.id === primaryPromptId && pending.size > 1 && !denied) {
          if (plain && answer) primaryBoundary = 'result'
          else if (plainReply(answer)) {
            try { publishSegment(answer) }
            catch { fail('AGY 中间输出无法保存，已停止调用。'); return }
            answer = ''; messageId = ''; latestIsAnswer = false; reportEnded = false
            primaryBoundary = 'reply'
          } else if (!messageId && (planOutput(answer) || workerOutput(answer))) {
            // Without IDs defer the split until a new message actually starts.
            // A lone receipt must leave the original report intact.
            primaryBoundary = 'result'
          }
        }
      }
      pending.delete(message.id)
      if (message.id === primaryPromptId) {
        primaryEnded = true
        if (!message.error && message.result?.stopReason === 'end_turn')
          lifecycle(finishingPlan ? 'plan_finalization_end' : 'primary_end_turn', message.id)
      }
      if (primaryEnded && !pending.size) acceptingGuidance = false
      if (message.error) {
        const reason = typeof message.error.message === 'string' ? message.error.message : ''
        if (request.method === 'session/prompt' && message.id !== primaryPromptId) {
          // A gateway error or an internal failure may follow actual execution. Only
          // explicit input refusals can restore a queue claim.
          const refused = [-32600, -32601, -32602, 401, 403].includes(message.error.code)
            || message.error.code === -32603 && /^rejected$/i.test(reason.trim())
          request.reject(refused && !upstreamNetworkError(reason) && !isAgyConfigDisconnect(reason)
            ? new AgyRpcRejection('AGY 拒绝了本次引导。', 'unknown') : new Error('AGY 引导接收情况未知。'))
          return
        }
        if (message.error.code === -32602) {
          const rpc = agyModelFailure(reason, message.error.data)
          if (!prompting && request.method === 'session/set_model' && stage === request.method) {
            // Capture the inner PID while a Conda runner can still attest to it.
            // Even "invalid model" can be the result of a failed catalog lookup.
            request.reject(new ModelSetupRejection(thread, rpc, logSource(), rpc === 'quota' ? agyQuotaMessage(reason) : undefined))
            return
          }
          if (prompting) modelDiagnostic(attempt, rpc, 'not_checked', 'unknown', 'already_submitted')
        }
        const authentication = message.error.code === 401 || authenticationFailed.test(reason)
        const denied = message.error.code === 403 || accessDenied.test(reason)
        if (quotaExceeded.test(reason)) { request.reject(new AgyRpcRejection(agyQuotaMessage(reason), 'quota')); return }
        if (!authentication && !denied && !prompting && request.method === 'session/load' && session.resumed_thread &&
          message.result === undefined && missingNativeSession(message.error, session.resumed_thread, 'session')) {
          request.reject(new NativeSessionUnavailable(session.resumed_thread)); return
        }
        const category = authentication ? 'authentication' : denied ? 'permission' : 'unknown'
        if (category === 'unknown' && request.method === 'session/prompt' &&
            (message.error.data?.code === 'context_length_exceeded' || /^(?:context[_ ]length[_ ]exceeded|maximum context length exceeded|context window exceeded)\b/i.test(reason))) {
          request.reject(new AgyRpcRejection('AGY 报告模型上下文长度超限，本轮未完成，未自动重试。', 'unknown'))
          return
        }
        if (category === 'unknown' && [429, 502, 503, 504].includes(message.error.code)) {
          const notice = message.error.code === 429 ? rateLimitMessage : `AGY 上游服务暂时不可用（${message.error.code}），本轮未完成。`
          request.reject(new AgyRpcRejection(notice, 'transient'))
          return
        }
        if (full) { request.reject(new AgyRpcRejection(`原生 AGY 协议请求失败（${Number.isInteger(message.error.code) ? message.error.code : 'unknown'}）。`, category)); return }
        record('session.diagnostic', { category: authentication ? 'authentication_required' : 'protocol_error',
          requested_mode: mode, os_sandbox: 'requested_unverified', prompt_sent: prompting })
        request.reject(new AgyRpcRejection(authentication ? '原生 AGY 需要登录验证：可能未登录，或代理/网络异常导致静默刷新令牌失败；尚未证明沙箱或工具不可用；未自动降级或重试。'
          : `原生 AGY 协议请求失败（${Number.isInteger(message.error.code) ? message.error.code : 'unknown'}）；原因未知，未自动降级或重试。`, category))
      }
      else request.resolve(message.result)
      return
    }
    if (message.method !== 'session/update') return
    // Slash commands describe UI shortcuts, not the agent's tool permissions.
    if (!thread) return // New-session metadata may precede its acknowledgement.
    if (message.params?.sessionId !== thread) { fail(new NativeSessionMismatch()); return }
    const update = message.params.update
    if (toolsSealed() && ['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) {
      fail(policyFailure()); return
    }
    if (update?.sessionUpdate === 'config_option_update') {
      configOptions = update.configOptions ?? []
      if (prompting && configOptions.some(item => item.id === 'mode' && item.currentValue !== nativeMode)) {
        options.on_guard_violation?.()
        fail('原生 AGY 改变了已批准的权限模式，已停止调用。'); return
      }
    }
    if (update?.sessionUpdate === 'usage_update') {
      if (typeof update.size === 'number' && Number.isSafeInteger(update.size) && update.size > 0) contextWindow = update.size
      if (typeof update.used === 'number' && Number.isSafeInteger(update.used) && update.used > 0) lastContextTokens = update.used
      return
    }
    if (!prompting) {
      if (session.resumed_thread && (projectFileOperation(update?.rawInput?.ToolName) ||
          typeof update?.name === 'string' && /^(?:mcp.*_)?project_(?:list|find|search|read)$/.test(update.name))) {
        fail(new AgyProfileError('AGY 恢复记录包含已失效的项目工具，未发送本轮内容。', '旧工具配置'))
        return
      }
      if (typeof update?.toolCallId === 'string') unavailable.add(update.toolCallId)
      return // Loading a session replays history; it is not this turn's answer.
    }
    if (update?.sessionUpdate === 'agent_message_chunk' &&
      (!generationOpen() || completedMessages.has(update.messageId))) return
    if (['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(update?.sessionUpdate)) session.submission?.('accepted')
    if (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate) &&
      (update.name === 'ask_question' || askCalls.has(update.toolCallId))) {
      // An interaction cannot attest to file or tool work. Never persist raw questions or answers as tool output.
      const id = update.toolCallId, previous = askCalls.get(id)
      const ended = ['completed', 'failed', 'cancelled'].includes(update.status)
      if (!canAsk || !generationOpen() || typeof id !== 'string' || !id.trim() || tools.has(id) || unavailable.has(id)
        || previous === 'ended' || ended && pendingCall === id
        || update.sessionUpdate === 'tool_call' && (previous && previous !== 'elicited' || update.name !== 'ask_question')
        || update.name !== undefined && update.name !== 'ask_question' || update.kind && update.kind !== 'other'
        || mcpFrame(update) || update.locations?.length) {
        fail(policyFailure()); return
      }
      askCalls.set(id, ended ? 'ended' : previous === 'elicited' ? 'asked' : previous ?? 'started')
      observeTool(update)
      return
    }
    if ((options.tool_free || session.peer_answer) && ['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) {
      options.on_guard_violation?.()
      fail('AGY 无工具推理返回了业务工具调用，已终止。'); return
    }
    if (update?.sessionUpdate === 'current_mode_update' && update.currentModeId !== nativeMode) {
      options.on_guard_violation?.()
      fail('原生 AGY 改变了已批准的权限模式，已停止调用。'); return
    }
    if (['agent_thought_chunk', 'agent_message_chunk'].includes(update?.sessionUpdate) && update.content?.type === 'text') {
      if (typeof update.content.text !== 'string') { fail('原生 AGY 文本块无效。'); return }
      if (update.content.text.trim()) progress(update.sessionUpdate === 'agent_message_chunk')
    }
    if (update?.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text') {
      reportProgress(configuration, { kind: 'thinking', text: update.content.text, thread_id: thread, message_id: update.messageId })
    } else if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      if (reads && !reads.complete() && update.content.text.trim()) answerBeforeReceipts = true
      reportThoughtBoundary(configuration)
      try {
        if (primaryBoundary === 'result' || update.messageId && messageId && update.messageId !== messageId) {
          const text = visible?.finish() ?? answer
          finishMessage(text)
          visible = outputParser(configuration, outputSource); answer = ''
        }
        primaryBoundary = undefined
        if (!answer) {
          guidedSegment = pendingGuidanceReplies > 0
          segmentGuidance = guidanceCount
        }
        outputSource.thread_id = thread; outputSource.message_id = update.messageId
        configuration?.on_runtime_text?.({ type: 'delta', thread_id: thread, message_id: update.messageId, text: update.content.text })
        visible?.push(update.content.text)
      } catch { fail('AGY 中间输出协议无效或无法保存，已停止调用。'); return }
      messageId = update.messageId ?? messageId
      answer += update.content.text
    } else if (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) {
      const startingTool = !tools.has(update.toolCallId) && (update.sessionUpdate === 'tool_call'
        || (typeof update.toolCallId === 'string' && update.toolCallId !== '' && !!update.status
          && !['completed', 'failed', 'cancelled'].includes(String(update.status))))
      if (reads && (startingTool && unavailable.has(update.toolCallId) ||
          update.sessionUpdate === 'tool_call_update' && !tools.has(update.toolCallId))) {
        rejectReceipt(update, true)
        return
      }
      if (startingTool && !beginTool()) return
      observeTool(update)
      const previous = tools.get(update.toolCallId)
      const merged = { ...previous, ...update }
      const managed = controlled(merged) || previous && controlled(previous)
      if (forbiddenDelegation(merged) || merged.name === 'generate_image' && !imageAllowed ||
          !managed && investigation && merged.kind && !investigationKinds.has(merged.kind)) {
        rejectReceipt(merged); return
      }
      let data: Record<string, unknown>
      if (reads && (merged.name === 'read_file' || reads.owns(merged.toolCallId))) {
        if (previous && previous.name !== merged.name) { rejectReceipt(merged, true); return }
        if (deferredRejects.has(merged.toolCallId) && ['completed', 'failed', 'cancelled'].includes(merged.status)) {
          rejectReceipt(merged, true); return
        }
        try {
          const verified = reads.frame({ ...merged, rawOutput: update.rawOutput })
          data = agyToolFields(merged, thread, turnId)
          data.toolCallId = publicReadId(merged.toolCallId)
          const denial = reads.denial(merged.toolCallId)
          if (denial) data.read_reason = denial.kind
          else if (merged.status === 'failed' || merged.status === 'cancelled')
            data.read_reason = merged.status === 'cancelled' ? 'cancelled' : 'unknown'
          if (verified && agyReadSlice(update.rawOutput)) data.result_type = 'partial'
          if (verified === false) {
            data.result_type = 'unverified'
            reportProgress(configuration, { kind: 'progress', state: 'completed', thread_id: thread,
              text: 'AGY 返回的文本与请求范围无法完整核对，可能被运行时截断。该范围未计为已读。' })
          }
        } catch (error) { rejectReceipt(merged, true, error); return }
      } else if (managed) {
        if (!mcp?.listed || !receipts || previous && previous.name !== merged.name) { rejectReceipt(merged); return }
        // Only this frame can supply the terminal result. Never inherit one
        // from a previous progress notification with the same call id.
        try { data = receipts.frame({ ...merged, rawOutput: update.rawOutput }) }
        catch (error) { rejectReceipt(merged, false, error); return }
      } else {
        const fields = agyToolFields(merged, thread, turnId)
        // Keep edit paths and image capture metadata available to the host.
        // File bodies and MCP parameters never enter the public event stream.
        data = merged.name === 'read_file' ? fields : { ...merged, ...fields }
      }
      if (typeof update.toolCallId === 'string' && update.toolCallId) {
        const { content: _content, rawOutput: _output, ...metadata } = merged
        tools.set(update.toolCallId, managed || merged.name === 'read_file' ? metadata : merged)
      }
      record('native.tool', data)
      if (deferredRejects.size && !reads?.pendingSiblings()) flushRejects()
    }
  })
  const onAbort = () => fail('原生调用已取消。', signal.reason instanceof ExecutionTimeout ? signal.reason.phase + '_timeout'
    : signal.reason?.name === 'TimeoutError' ? 'total_timeout' : 'cancelled')
  signal.addEventListener('abort', onAbort, { once: true })
  const total = options.timeout_ms ?? 30 * 60000
  const limit = Math.min(total, options.startup_timeout_ms ?? 90000, 90000)
  const stages: string[] = []
  let stage = 'initialize', since = started
  const setupRpc = async (method: string, params: unknown) => {
    stage = method
    if (stages.length) since = performance.now()
    let ok = false
    try {
      const result = await rpc(method, params)
      ok = true
      return result
    } finally {
      const ms = Math.round(performance.now() - since)
      stages.push(method + ' ' + ms + 'ms')
      if (startupEvents.hasSubscribers) startupEvents.publish({ attempt, stage: method, ms, ok })
    }
  }
  const slow = setTimeout(() => {
    if (!terminal && !prompting) reportProgress(configuration, { kind: 'progress', state: 'completed',
      text: 'AGY 正在启动会话（' + stage + '），尚未发送本轮内容。' })
  }, 10000)
  const startup = setTimeout(() => {
    if (terminal || prompting) return
    const history = [...stages, stage + ' ' + Math.round(performance.now() - since) + 'ms']
    const message = '原生 AGY 启动超时，未发送本轮内容。第 ' + attempt + ' 次，等待 ' + stage
      + '，共 ' + Math.round(performance.now() - started) + 'ms（' + history.join('，') + '）。'
    fail(session.submission ? new BeforePromptTimeout(message, attempt > 1) : new RetryableStartup(message, thread, true))
  }, limit)
  const timeout = setTimeout(() => fail('原生 AGY 调用超时，已达总时限，未自动重试。', 'total_timeout'), total)
  conn.listen(child, 'error', () => fail('原生 AGY 无法启动，请检查路径与登录。'))
  conn.listen(child, 'close', () => { if (!terminal) fail(options.workspace && !prompting
    ? 'AGY 未能在授权工作区中完成启动，请核对 Windows 沙箱及原生会话目录。未向模型发送本轮内容。'
    : '原生 AGY 子进程提前退出，未自动重试。', 'process_exit') })
  conn.listen(child.stdin, 'error', () => fail('原生 AGY 输入连接断开。'))
  if (signal.aborted) onAbort()
  try {
    const init = conn.init ?? await setupRpc('initialize', { protocolVersion: 1,
      clientCapabilities: forms ? { elicitation: { form: {} } } : {}, clientInfo: { name: 'agents-native', version: '1' } })
    if (init?.protocolVersion !== 1) throw new Error('原生 AGY 不支持所需 ACP 协议，未发送工作项目标。')
    const images = attachmentImages(configuration?.attachments)
    if (images.length && init.agentCapabilities?.promptCapabilities?.image !== true)
      throw new AttachmentError('AGY 当前 ACP 接口未声明支持图片，未发送图片或将其视为已识图。')
    if (!lease.warm && session.resumed_thread && init.agentCapabilities?.loadSession === false)
      throw new NativeSessionUnavailable(session.resumed_thread)
    if (!lease.warm && session.resumed_thread && !init.agentCapabilities?.loadSession) throw new Error('原生 AGY 不支持恢复原会话，未创建替代会话。')
    const append = !agent
    if (append && init.agentCapabilities?._meta?.antigravity?.systemPrompt?.append !== true)
      throw new Error('原生 AGY 未声明 systemPrompt.append，无法确认宿主规则，未发送工作项目标。')
    if (lease.warm) {
      contextWindow = conn.contextWindow
      if (conn.activeMode !== nativeMode) {
        if (!conn.availableModes.has(nativeMode)) throw new Error('原生 AGY 未提供所需的权限模式，未发送本轮内容。')
        await setupRpc('session/set_mode', { sessionId: thread, modeId: nativeMode })
        if (failure) throw failure
        conn.activeMode = nativeMode
      }
      record('session.started', { thread_id: thread, resident: true })
      reportPermissions()
    } else {
      if (mcp?.http && init.agentCapabilities?.mcpCapabilities?.http !== true)
        throw new Error('AGY 未声明授权工作区需要的本机 MCP 连接能力，本轮内容尚未发送。')
      const transport = mcp?.http ? { ...mcp.http, headers: Object.entries(mcp.http.headers).map(([name, value]) => ({ name, value })) }
        : { ...mcp?.config, env: [] }
      const setup = await setupRpc(session.resumed_thread ? 'session/load' : 'session/new', { cwd: session.environment?.kind === 'docker'
        ? session.environment.directory : cwd, mcpServers: mcp ? [{ name: investigationServer, ...transport }] : [],
        ...append ? { _meta: { antigravity: { systemPrompt: { append: instructions } } } } : {},
        ...session.resumed_thread ? { sessionId: session.resumed_thread } : {} })
      // The targeted ACP session/load result may omit sessionId. An explicit
      // conflicting or empty id never confirms a load, even after replay events.
      if (failure) throw failure
      if (session.resumed_thread && (!setup || typeof setup !== 'object' || Array.isArray(setup) ||
        setup.sessionId !== undefined && setup.sessionId !== thread)) throw new NativeSessionMismatch()
      const nextThread = session.resumed_thread ?? setup?.sessionId
      if (typeof nextThread !== 'string' || !nextThread.trim()) throw new Error('原生 AGY 未返回有效会话编号。')
      // Never publish the ID of a silently downgraded session. AGY can acknowledge
      // session/new and list all requested MCP tools even after dropping --agent.
      if (agent) {
        const nativeAcp = !!options.workspace || init.agentInfo?.name === 'Antigravity ACP Server' || /(?:^|[\\/])agy(?:\.exe)?$/i.test(binary)
        const inspect = () => {
          if (pipeLog) return agyProfileEvidence(startupEvidence, agent, session.resumed_thread)
          const source = logSource()
          return source ? agyStartupProfile(source.pid, source.startedAt, agent, session.resumed_thread) : 'unknown'
        }
        let profile = inspect()
        // A pipe response can be read before the file writer flushes. Never retry
        // the RPC or send another frame before validating this exact handler.
        for (const ms of [25, 75, 150]) {
          if (!nativeAcp || profile !== 'unknown' || performance.now() - started + ms >= limit) break
          await delay(ms, undefined, { signal })
          if (failure) throw failure
          profile = inspect()
        }
        if (profile === 'fallback') throw policyFailure()
        if (nativeAcp && profile !== 'confirmed') {
          options.on_guard_violation?.()
          throw new AgyProfileError('无法核实 AGY 专用 Agent 的加载记录，已停止调用，本轮内容尚未发送。', '未确认专用 Agent 加载记录')
        }
      }
      startupEvidence = ''
      thread = nextThread
      lease.confirm(thread)
      mcp?.bind(thread, receipts?.observer)
      record('session.started', { thread_id: thread })
      if (failure) throw failure
      configOptions = setup?.configOptions ?? configOptions
      const modes = setup?.modes?.availableModes
      const models = setup?.models?.availableModels
      const hasCatalog = Array.isArray(models) && models.length > 0 || Array.isArray(configOptions)
        && configOptions.some(item => item?.id === 'model' && Array.isArray(item.options) && item.options.length > 0)
      if (!Array.isArray(modes) || !modes.some(item => item?.id === nativeMode)) {
        if (full) throw new Error('原生 AGY 未提供所选工作流权限模式，未降级或扩大权限。')
        // A partial ACP startup can still provide a session and a reduced mode list without a model catalog.
        const incomplete = !Array.isArray(modes) || !modes.length || !hasCatalog || configDisconnected()
        record('session.diagnostic', { category: incomplete ? 'startup_incomplete' : 'mode_unavailable',
          requested_mode: mode, native_mode: nativeMode, os_sandbox: 'requested_unverified', prompt_sent: false })
        if (failure) throw failure
        if (incomplete) throw new RetryableStartup(`原生 AGY 启动配置不完整（第 ${attempt} 次），无法确认权限模式 ${nativeMode}，未发送本轮内容。请检查网络、代理或登录状态。`, thread)
        throw new Error(`原生 AGY 本次会话未提供所选工作流权限模式 ${nativeMode}，未发送本轮内容，未降级或扩大权限。`)
      }
      await setupRpc('session/set_mode', { sessionId: thread, modeId: nativeMode })
      conn.availableModes = new Set(modes.map(item => item?.id))
      conn.activeMode = nativeMode
      reportPermissions()
      const model = configuration?.agent.model || configuration?.runtime.model
      if (model) await setupRpc('session/set_model', { sessionId: thread, modelId: model })
      const activeModel = model || setup?.models?.currentModelId
      const observed = activeModel || (Array.isArray(configOptions) && configOptions.find(item => item?.id === 'model')?.currentValue)
      conn.progressModel = typeof observed === 'string' ? observed : undefined
      const matchedModel = Array.isArray(setup?.models?.availableModels)
        ? setup.models.availableModels.find((item: any) => item?.modelId === activeModel || item?.id === activeModel) : undefined
      const modelWindow = matchedModel?.contextWindow ?? matchedModel?.context_window ?? matchedModel?.maxInputTokens
      if (!contextWindow && typeof modelWindow === 'number' && Number.isSafeInteger(modelWindow) && modelWindow > 0) contextWindow = modelWindow
      const effort = configuration?.agent.reasoning_effort
      if (effort) {
        if (!configOptions.some(item => item.id === 'thought_level')) throw new Error('原生 AGY 未提供所选思考强度能力。')
        const changed = await setupRpc('session/set_config_option', { sessionId: thread, configId: 'thought_level', value: effort })
        if (!changed?.configOptions?.some((item: any) => item.id === 'thought_level' && item.currentValue === effort)) throw new Error('原生 AGY 未确认所选思考强度。')
      }
      conn.init = { protocolVersion: init.protocolVersion, agentCapabilities: { promptCapabilities: { image: init.agentCapabilities?.promptCapabilities?.image },
        _meta: { antigravity: { systemPrompt: { append: init.agentCapabilities?._meta?.antigravity?.systemPrompt?.append } } } } }
    }
    if (failure) throw failure
    // Some ACP backends finish MCP discovery after session/new or session/load.
    // Let the mode/model RPCs overlap discovery. Never extend either startup deadline.
    if (mcp && !mcp.listed) {
      stage = 'agents_read/tools/list'
      since = performance.now()
      const remaining = Math.min(5000, Math.floor(limit - (since - started)) - 1)
      let timer: NodeJS.Timeout | undefined
      try {
        if (remaining > 0) await Promise.race([mcp.ready, new Promise<void>(done => { timer = setTimeout(done, remaining) })])
      } finally { clearTimeout(timer) }
      if (failure) throw failure
      signal.throwIfAborted()
      if (!mcp.listed) throw new AgyProfileError('AGY 未确认加载本次调查工具，本轮内容尚未发送。', '未确认本轮调查工具')
    }
    if (conn.progressModel) reportThoughtBoundary(configuration, conn.progressModel)
    options.workspace?.validate()
    clearTimeout(startup); clearTimeout(slow); prompting = true
    turnId = `${thread}:${invocation}`
    closeReason = 'invalid_primary'
    receipts?.start(thread, turnId)
    const prompt: any[] = [{ type: 'text', text:
      [session.resumed_thread && !delivery.continued && !options.tool_free ? instructions : '',
        !delivery.continued && workerProtocol, options.tool_free ? '' : delivery.schemaText, input].filter(Boolean).join('\n\n') },
      ...images.map(file => ({ type: 'image', mimeType: file.media_type, data: file.data }))]
    // AGY ACP accepts session/prompt during a running turn as steering, not a second turn.
    // https://antigravity.google/docs/ide/extensions/acp/#work-with-the-agent
    primaryPromptId = conn.sequence + 1; acceptingGuidance = true
    signal.throwIfAborted()
    session.assertWork?.()
    session.investigation_tools?.assertScope?.()
    session.submission?.('sending')
    session.activity?.('running')
    const running = rpc('session/prompt', { sessionId: thread, prompt })
    // The dispatcher gates follow-up inputs on session.turn. Publish before waiting for the primary response.
    void running.catch(() => {}) // An observer can throw before we reach await running below.
    record('session.turn', { turn_id: turnId })
    if (failure) throw failure
    activity()
    heartbeat = setInterval(() => {
      if (!terminal && (acceptingGuidance || finishingPlan) && !approvals && performance.now() - lastActivity >= (options.heartbeat_ms ?? 30000))
        reportProgress(configuration, { kind: 'progress', state: 'completed', thread_id: thread,
        text: 'AGY 正在等待本轮输出，距上次有效进展 ' + Math.floor((performance.now() - lastActivity) / 1000) + ' 秒。' })
    }, options.heartbeat_ms ?? 30000)
    observe?.({ thread_id: thread, turn_id: turnId, delivery: 'native', steer: async (text, attachments, context) => {
      if (!acceptingGuidance || terminal || signal.aborted) return { state: 'rejected', code: 'turn_ended', message: '原 AGY 轮次已结束，未发送。' }
      if (attachmentImages(attachments).length && init.agentCapabilities?.promptCapabilities?.image !== true)
        return { state: 'rejected', code: 'image_unsupported', message: 'AGY 当前会话不支持图片补充输入，未发送。' }
      if (guidanceCount >= 32) return { state: 'rejected', code: 'guidance_full', message: '当前轮次的引导已达上限，请等待结束。' }
      const prompt = [
        { type: 'text', text: attachmentText(text, attachments) },
        ...attachmentImages(attachments).map(file => ({ type: 'image', mimeType: file.media_type, data: file.data })),
      ]
      context?.peer_check?.()
      if (!planning) priorResult = undefined
      guidanceCount++
      if (!context?.peer_question) pendingGuidanceReplies++
      const id = conn.sequence + 1
      const receipt = Promise.withResolvers<SteeringAck>(), late = Promise.withResolvers<SteeringAck | undefined>()
      waitingAcks++
      let expired = false
      const timer = setTimeout(() => {
        expired = true
        waitingAcks--
        receipt.resolve({ state: 'unknown', code: 'receipt_lost', timed_out_at: new Date().toISOString(),
          message: 'AGY 引导暂未确认，接收结果未知；未自动重发。' })
        lifecycle('steering_timeout', id)
        wake?.()
      }, options.steering_timeout_ms ?? 90_000)
      // Account for each response synchronously in wire order, including when
      // several frames share one readline buffer and a report check is awake.
      const settle = (ack: SteeringAck) => {
        clearTimeout(timer)
        if (!expired) { waitingAcks--; receipt.resolve(ack) }
        late.resolve(expired && ack.state !== 'unknown' ? ack : undefined)
        if (!terminal || ack.state !== 'unknown') lifecycle('steering_' + (expired ? 'late_' : '') + ack.state, id)
        wake?.()
      }
      requestRpc('session/prompt', { sessionId: thread, prompt }, result => {
        if (result?.stopReason !== 'end_turn' || result.sessionId !== undefined && result.sessionId !== thread)
          return settle({ state: 'unknown', code: 'receipt_mismatch', message: 'AGY 未返回有效引导回执，结果未知；未自动重发。' })
        // Frame order alone cannot prove refusal or authorize a second submission.
        acceptedGuidance++
        settle({ state: 'delivered', code: 'runtime_accepted', message: 'AGY 原活动轮次已接收引导；是否落实请查看后续结果。',
          ...(attachments?.length ? { delivered_attachments: inlineDelivery(attachments) } : {}) })
      }, error => {
        if (error instanceof AgyRpcRejection && !context?.peer_question) pendingGuidanceReplies = Math.max(0, pendingGuidanceReplies - 1)
        settle(error instanceof AgyRpcRejection
          ? { state: 'rejected', code: 'runtime_rejected', message: 'AGY 拒绝了本次引导，未自动重发。' }
          : { state: 'unknown', code: 'receipt_lost', message: 'AGY 引导回执丢失，结果未知；未自动重发。' })
      })
      return { state: 'queued', code: 'native_prompt_sent', message: '引导已提交原 ACP 连接，等待运行时确认。',
        confirmation: receipt.promise, late_confirmation: late.promise }
    } })
    const checkEnd = (result: any) => {
      if (failure) throw failure
      if (result?.sessionId !== undefined && result.sessionId !== thread) throw new NativeSessionMismatch()
      if (result?.stopReason === 'max_tokens') throw new Error('原生 AGY 已达输出 Token 上限，未取得完整答复，未自动重试。')
      if (result?.stopReason === 'max_turn_requests') throw new Error('原生 AGY 已达本轮请求上限，未取得完整答复，未自动重试。')
      if (result?.stopReason !== 'end_turn') throw new Error('原生 AGY 本轮未成功结束，未自动重试。')
    }
    let result = await running
    checkEnd(result)
    closeReason = 'incomplete_generation'
    // A missing receipt can be abandoned only for an independently valid, current
    // report. Never finish the streaming parser or run format correction to probe it.
    const validReport = (value: unknown) => {
      if (plain) return typeof value === 'string' && !!value.trim()
      try { new OutputFormat(schema).read(value); return true } catch { return false }
    }
    while (!failure && pending.size) {
      if (!waitingAcks && !approvals && latestIsAnswer && reportEnded
        && (!receipts || receipts.complete()) && (!reads || reads.complete())
        && ![...toolProgress.values()].some(t => t.status === 'in_progress' || t.status === 'pending')
        && (validReport(plain ? answer : guidedOutput(visible?.preview() ?? answer, schema, acceptedGuidance)) || splitReport(answer))) break
      await new Promise<void>(resolve => { wake = resolve })
      wake = undefined
    }
    acceptingGuidance = false
    if (failure) throw failure
    signal.throwIfAborted()
    if (receipts && !receipts.complete()) throw new Error('AGY 受管工具缺少终态回执，已停止处理，未自动重试。')
    if (reads && !reads.complete()) throw new Error('AGY 原生读取缺少终态回执，已停止处理，未自动重试。')
    const usage = (id: string, multiStep: boolean) => {
      const size = result?.usage?.contextWindow ?? result?.usage?.context_window ?? contextWindow
      const ctxWindow = typeof size === 'number' && Number.isSafeInteger(size) && size > 0 ? size : undefined
      try { configuration?.on_token_usage?.({
        id, kind: 'request', counts: agyTokens(result?.usage),
        ...(ctxWindow ? { context_window: ctxWindow } : {}),
        ...(lastContextTokens ? { last_context_tokens: lastContextTokens } : multiStep ? { aggregate: true } : {}),
      }) }
      catch { throw new Error('原生 AGY Token 用量无法保存，调用已停止。') }
    }
    usage(turnId, tools.size > 0 || askCalls.size > 0 || acceptedGuidance > 0)
    closeReason = 'invalid_final'
    let output: unknown
    const refusedReads = reads?.summary()
    if (denied && reads && refusedReads?.canFinishPlan && !unsafeToFinish && !answerBeforeReceipts &&
        investigation && configuration?.prompt_purpose === 'plan' &&
        !guidanceCount && !pending.size && !approvals && !asking && !askCalls.size) {
      reads.assertScope()
      // AGY can end the entire batch with no answer after reject_once. Only
      // this specific case warrants one follow-up on the same live thread.
      if (!answer.trim() && !hadNativeMessage) {
        finishingPlan = true
        mcp?.close()
        primaryPromptId = conn.sequence + 1
        primaryEnded = false
        lastContextTokens = undefined
        lifecycle('plan_finalization', primaryPromptId)
        reportProgress(configuration, { kind: 'progress', state: 'completed', thread_id: thread,
          text: refusedReads.text + '总控将只用已核实的资料完成规划，不会重试被拒绝的读取。' })
        reads.assertScope()
        activity()
        result = await rpc('session/prompt', { sessionId: thread, prompt: [{ type: 'text',
          text: refusedReads.text + '只根据本会话已有的已核实资料完成规划，明确未读取的范围及影响。' +
            '禁止调用工具、提问、重试或提交动作。只按原 JSON Schema 提交最终计划或修订，资料不足则说明缺口，不得编造。' }] })
        checkEnd(result)
        usage(turnId + ':plan-final', false)
      }
      reads.assertScope()
      if (latestIsAnswer && reportEnded) output = finalPlan(visible?.finish() ?? answer, schema)
      if (output) reportProgress(configuration, { kind: 'progress', state: 'completed', thread_id: thread,
        text: '部分文件未读取。' + refusedReads.text + '已取得规划结果，接下来核对计划。' })
    }
    clearTimeout(idle); clearInterval(heartbeat)
    session.activity?.('report')
    const blocked = denied && !output
    if (!blocked && !output) {
      let finalText = visible?.finish() ?? answer
      // A final primary reply may already have been displayed while awaiting
      // its steering receipt. A receipt alone must never manufacture a result.
      const retained = !pending.size && acceptedGuidance === guidanceCount ? priorResult : undefined
      if (!finalText && primaryBoundary === 'reply' && retained) finalText = retained
      if (!finalText.trim()) {
        validation = 'missing'
        const hint = diagnostic()
        if (hint === 'quota') throw new NativeProviderFailure(agyQuotaMessage(stderr), 'quota')
        if (hint === 'rate_limit') throw new NativeProviderFailure(rateLimitMessage, 'transient')
        if (hint === 'network') throw new NativeProviderFailure('AGY 网络连接异常，本轮返回空响应；请检查网络或代理连接。', 'transient')
        if (hint === 'authentication') throw new NativeProviderFailure('AGY 认证或登录状态异常，本轮返回空响应；请检查登录状态。', 'authentication')
        if (hint === 'permission') throw new NativeProviderFailure('AGY 访问被拒绝，本轮未完成。', 'permission')
        throw new Error(hadNativeMessage ? 'AGY 已输出中间消息，但原任务缺少最终结果；未自动重试。'
          : 'AGY 本轮返回空响应，未产出有效答复；未自动重试。')
      }
      const separate = splitReport(finalText)
      if (separate) {
        publishSegment(separate.reply)
        finalText = separate.report
      }
      if (agyQuotaNotice(finalText)) throw new NativeProviderFailure(agyQuotaMessage(finalText), 'quota')
      const throttle = throttled(finalText)
      if (throttle || upstreamNetworkError(finalText)) {
        if (quotaExceeded.test(finalText)) throw new NativeProviderFailure(agyQuotaMessage(finalText), 'quota')
        if (authenticationFailed.test(finalText)) throw new NativeProviderFailure('AGY 认证失败，本轮未完成。', 'authentication')
        if (accessDenied.test(finalText)) throw new NativeProviderFailure('AGY 访问被拒绝，本轮未完成。', 'permission')
        throw new NativeProviderFailure(throttle ? rateLimitMessage : 'AGY 网络连接中断（上游返回网络错误），本轮未完成；请检查网络或代理连接。', 'transient')
      }
      // Plain steering replies cannot prove task completion. Never ask a format repair to invent the report.
      if (!plain && (guidedSegment || hadNativeMessage || session.formal_worker || schema.type === 'object') && plainReply(finalText)) {
        publishSegment(finalText)
        if (!retained || !reportEnded) {
          validation = 'intermediate_only'
          throw new Error('AGY 已输出中间消息，但原任务缺少最终结果，未取得正式的最终报告，未自动重试。')
        }
        finalText = retained
        if (agyQuotaNotice(finalText)) throw new NativeProviderFailure(agyQuotaMessage(finalText), 'quota')
      }
      output = plain ? finalText : guidedOutput(finalText, schema, acceptedGuidance)
    }
    validation = blocked ? 'permission_denied' : validReport(output) ? 'schema_valid' : 'schema_invalid'
    lifecycle('final_candidate')
    record('native.result', { thread_id: thread, usage: result.usage ?? null })
    if (failure) throw failure
    terminal = true
    delivery.confirm(thread)
    conn.contextWindow = contextWindow
    retain = (!session.peer_transport || lease.warm) && !mcp && !reads && !denied && !approvals &&
      !pending.size && guidanceCount === acceptedGuidance && !signal.aborted
    closeReason = blocked ? 'permission_denied' : denied ? 'plan_with_skipped_read' : pending.size ? 'final_without_receipt'
      : retain && lease.managed ? 'awaiting_host_validation' : 'generation_ended'
    // A refusal without a validated plan cannot enter format repair.
    // Keep the usage and denial receipts above, never raw input.
    if (blocked && investigation && configuration?.prompt_purpose === 'plan') {
      const failure = new NativeProviderFailure('AGY 原生工具权限请求未获批准。' + denialReason +
        (refusedReads?.text ?? '') + '被拒绝的操作未执行，已停止本轮规划。', 'permission')
      if (refusedReads) planningReadFailure.set(failure, refusedReads.first)
      throw failure
    }
    if (blocked) {
      if (refusedReads) denialSummary = denialReason + refusedReads.text
      const summary = `AGY 原生工具权限请求未获批准。被拒绝的操作未执行，也未自动重试。\n${denialSummary}\n请核对工具记录。`
      output = nativePermissionNotice(schema, configuration?.prompt_purpose, session, summary)
      if (session.on_read_gap && investigation && configuration?.prompt_purpose === 'result' && refusedReads?.isolated &&
          !unsafeToFinish && !guidanceCount && !pending.size && !approvals && !asking && !askCalls.size) {
        reads!.assertScope()
        const analysis = refusedReads.canAnalyze && latestIsAnswer && reportEnded && !answerBeforeReceipts && !hadNativeMessage
          ? readOnlyConclusion(answer, schema) : undefined
        session.on_read_gap(refusedReads.scope, analysis)
      }
    }
    const report = { output, thread_id: thread, turn_id: turnId, ...(blocked ? { native_output: false as const } : {}) }
    observeReportValidation(report, status => {
      const data = { event: 'report_validation', at: new Date().toISOString(), invocation, validation: status }
      if (lifecycleEvents.hasSubscribers) lifecycleEvents.publish(data)
      console.info('[agy.lifecycle] ' + JSON.stringify(data))
    })
    return report
  } catch (error) {
    if (stderr) record('session.diagnostic', { category: 'stderr', hint: diagnostic(), truncated: stderrTruncated, prompt_sent: prompting })
    if (error instanceof ModelSetupRejection && (error.source || pipeLog) && !signal.aborted && !failure) {
      // Give ACP a bounded opportunity to flush its own log before normal owned-process cleanup.
      terminal = true
      child.stdin.end()
      try { await Promise.race([conn.closed, delay(300, undefined, { ref: false, signal })]) }
      catch (cancelled) { if (!signal.aborted) throw cancelled } // Let the outer decision log the cancellation.
      if (pipeLog) error.pipeEvidence = agyModelLogEvidence(startupEvidence)
    }
    if (error instanceof ModelSetupRejection && failure) throw failure
    throw error
  } finally {
    clearTimeout(rejectionTimer)
    deferredRejects.clear()
    acceptingGuidance = false; clearTimeout(idle); clearInterval(heartbeat)
    lifecycle('release')
    for (const request of pending.values()) request.reject(new Error('原生 AGY 会话已结束。'))
    pending.clear()
    terminal = true; clearTimeout(timeout); clearTimeout(startup); clearTimeout(slow); signal.removeEventListener('abort', onAbort)
    mcp?.close()
    conn.detach()
    try { observe?.(undefined) } finally {
      try { await lease.release(retain ? thread : undefined) } finally { reads?.close() }
    }
  }
}
