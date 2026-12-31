/** Native tool loops follow the owner's frozen workflow permission mode. */
import { commandGrant, nativeWorkspace } from './native-workspace.ts'
import { executionGit, spawnWithGitGuard } from './worktree-runtime.ts'
import { spawnEnvironment } from './environment-process.ts'
import { useNativeRuntime } from '../../cluster/runtime-pool.ts'
import { ResidentCli } from './resident-cli.ts'
import { mkdirSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { channel } from 'node:diagnostics_channel'
import type { AgentRole } from '../../cluster/model.ts'
import type { ReasoningConfiguration } from '../../cluster/configuration-model.ts'
import { runtimeEnvironment } from '../../cluster/network.ts'
import { runtimeEntry } from '../../cluster/runtime-entry.ts'
import { networkOnly } from '../../cluster/operation-scope.ts'
import { type Reasoner, type ReasoningResult, type SteeringAck } from './codex-reasoner.ts'
import { agentInstructions, HOST_ACTION_TEXT_INSTRUCTIONS, HOST_ONLY_TEXT_INSTRUCTIONS } from './agent-instructions.ts'
import { executionInstructions, nativePermissionNotice, nativePrompt, NativeSessionMismatch, type NativeSession } from './native-session.ts'
import { attachmentImages, attachmentText } from '../../cluster/attachments.ts'
import { cliTokenReporter } from '../../cluster/token-usage.ts'
import { claudePlanningRead } from './claude-planning-read.ts'
import { claudeOfflineEnvironment, claudeOfflinePolicy } from './claude-offline.ts'
import { answerValues, UserQuestionsSchema } from './user-questions.ts'
import { CLAUDE_QUESTION } from '../../cluster/tool-names.ts'
import { agyNative } from './agy-native.ts'
import { SINGLE_AGENT_INSTRUCTIONS, CLAUDE_DELEGATION_TOOLS, delegationTool, workerDelegationTool } from './single-agent.ts'
import { GuidanceInbox, guidanceAccepted, type GuidanceInput } from './guidance-inbox.ts'
import { formattedRun, OutputFormat, OutputFormatError } from './output-format.ts'
import { runtimeTimeout } from '../execution-clock.ts'
import { visibleText } from './visible-output.ts'
import { AgyReasoner } from './agy-reasoner.ts'
import { commandPurpose, investigationCapability, markInvestigation } from '../../cluster/investigation-tools.ts'
import { claudeMcpName, investigationServer, openInvestigationMcp, type McpObserver } from './investigation-mcp.ts'
import { hostDefinitions, isHostTool } from './host-tools.ts'
import { nativeMessageText, reportAssistantText, reportProgress, reportThoughtBoundary, type ProgressUpdate } from '../../cluster/progress-broadcast.ts'

interface PendingClaudeInput { receipt?: GuidanceInput; timer?: NodeJS.Timeout; shownText?: string }
/** stream-json and MCP have independent id spaces. Bind exactly one open tool_use before executing. */
function claudeCalls(session: NativeSession, fail: (message: string) => void) {
  const calls = new Map<string, { name: string; args: unknown; stage: 'open' | 'sent' | 'returned' | 'done' }>()
  const reject = () => fail('Claude 宿主工具回执与当前请求不一致，未自动重试。')
  const waiting = new Set<() => void>()
  const open = (name: string, args: unknown) => [...calls].filter(([, item]) =>
    item.name === name && item.stage === 'open' && isDeepStrictEqual(item.args, args))
  const observer: McpObserver = {
    reject,
    async waitForStart(name, args) {
      if (open(name, args).length) return
      await new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); waiting.delete(check); resolve() }
        const check = () => { if (open(name, args).length) finish() }
        const timer = setTimeout(finish, 1500)
        waiting.add(check)
      })
    },
    begin(_thread, name, args) {
      if (!isHostTool(session, name)) return () => {}
      const matches = open(name, args)
      if (matches.length !== 1) throw new Error('找不到唯一的原生调用。')
      const [callId, call] = matches[0]!
      call.stage = 'sent'
      return Object.assign(() => { call.stage = 'returned' }, { callId })
    },
  }
  const prefix = claudeMcpName('')
  return { observer, complete: () => [...calls.values()].every(item => item.stage === 'done'),
    observe(event: any, thread: string) {
      if (event.isReplay || !Array.isArray(event.message?.content)) return
      for (const block of event.message.content) {
        if (event.type === 'assistant' && block.type === 'tool_use' && block.name?.startsWith(prefix + 'agents_')) {
          const name = block.name.slice(prefix.length)
          if (!thread || thread !== event.session_id || event.parent_tool_use_id != null || !isHostTool(session, name) ||
            !block.id || calls.has(block.id) || calls.size >= 128) return reject()
          calls.set(block.id, { name, args: block.input, stage: 'open' })
          for (const check of waiting) check()
        } else if (event.type === 'user' && block.type === 'tool_result') {
          const call = calls.get(block.tool_use_id)
          if (!call) continue
          if (event.session_id !== thread || call.stage !== 'returned') return reject()
          call.stage = 'done'
        }
      }
    } }
}
const claudeEvents = channel('agents.claude.lifecycle')
function plainClaudeReply(value: unknown): value is string {
  return typeof value === 'string' && nativeMessageText(value) && !/^\s*"/.test(value)
}
function claudeFailure(value: any) {
  const body = JSON.stringify([value.error, value.result, value.errors, value.message?.content])
  if (/not logged in|authentication|log in|login|invalid.*(?:token|key)|unauthorized|\b401\b/i.test(body)) return 'authentication'
  if (/quota|rate.limit|usage.limit|credit|billing|\b429\b/i.test(body)) return 'quota_or_rate'
  if (/forbidden|permission|\b403\b/i.test(body)) return 'permission'
  if (/network|connect|timeout|TLS|ECONN|\b50[234]\b/i.test(body)) return 'network'
  if (/model/i.test(body)) return 'model'
  return 'runtime'
}

export function claudeProgress(event: any): ProgressUpdate[] {
  if (event.type !== 'assistant' || !Array.isArray(event.message?.content)) return []
  const blocks = event.message.content
  const intermediate = blocks.some((block: any) => block.type === 'tool_use' && block.name !== 'StructuredOutput')
  return blocks.flatMap((block: any) => {
    const kind = block.type === 'thinking' ? 'thinking' : intermediate && block.type === 'text' ? 'progress' : undefined
    const text = kind === 'thinking' ? block.thinking : block.text
    return kind && typeof text === 'string' ? [{ kind, text, state: 'completed', thread_id: event.session_id, message_id: event.message.id }] : []
  })
}

/** Streams the official CLI's own tools and retains its permission decisions and session identity. */
export class NativeCli implements Reasoner {
  get capabilities() { return { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false, investigation: investigationCapability(this.run), text: !!investigationCapability(this.run), host_tools: !!investigationCapability(this.run) } as const }
  readonly supportsSteering = true
  constructor(private readonly runtime: 'claude_cli' | 'antigravity_cli',
    private readonly options: { directory?: string; binary?: string; prefix?: string[]; timeout_ms?: number; startup_timeout_ms?: number; idle_timeout_ms?: number; steering_timeout_ms?: number } = {}) {}
  async run(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal,
    configuration?: ReasoningConfiguration, session?: NativeSession, observe?: Parameters<Reasoner['run']>[6]): Promise<ReasoningResult> {
    return formattedRun(schema, signal, runtimeTimeout(session, this.options.timeout_ms, 30 * 60000), configuration, session,
      abort => this.runRaw(role, input, schema, abort, configuration, session, observe),
      (report, abort, config) => this.runtime === 'antigravity_cli'
        ? new AgyReasoner({ ...this.options, environment: session?.environment }).runRaw(role, report, schema, abort, config)
        : this.runRaw(role, report, schema, abort, config, undefined, undefined, session))
  }
  private async runRaw(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal,
    configuration?: ReasoningConfiguration, session?: NativeSession, observe?: Parameters<Reasoner['run']>[6], textContext?: Pick<NativeSession, 'directory' | 'environment'>): Promise<ReasoningResult> {
    if (signal.aborted) throw new Error('原生执行会话已取消。')
    const plain = configuration?.output_mode === 'text'
    const textOnly = !session
    if (!session) {
      if (this.runtime !== 'claude_cli') throw new Error('原生执行会话未授权。')
      const directory = resolve(textContext?.directory ?? this.options.directory ?? '.local-cluster/planning'); mkdirSync(directory, { recursive: true })
      session = { directory, resumed_thread: configuration?.text_session?.id, environment: textContext?.environment, no_subagents: true, read_only: true, network_access: false,
        event: (type, data) => { if (type === 'session.started' && typeof data.thread_id === 'string') configuration?.text_session?.started(data.thread_id) },
        request: async () => ({ decision: 'decline' }) }
    }
    if (session.resourceBoundary && session.resourcePaths?.length === 0) session = { ...session, read_only: true }
    const agy = this.runtime === 'antigravity_cli', model = configuration?.agent.model || configuration?.runtime.model
    const mode = session.permission_mode ?? 'ask', full = mode === 'full'
    const managed = session.investigation_tools, host = hostDefinitions(session)
    const answering = !agy && !!session.peer_answer
    const bounded = !!session.resourceBoundary && !agy && !managed && !answering
    const workspace = bounded && !session.read_only && session.network_access && commandGrant(session)
      ? await nativeWorkspace(session, signal, 'Claude') : undefined
    if (bounded && !workspace && (full && !session.isolated_workspace && !session.direct_workspace || session.environment?.kind === 'docker' ||
        !session.read_only && session.network_access && !(session.resource && session.assertWork && session.resourcePaths?.length)))
      throw new Error('Claude 原生命令需要可核验的授权工作区，本次未启动。')
    if (answering && (!session.resumed_thread || managed)) throw new Error('Claude 答疑缺少可核验的原会话，工具和用户提问未获准。')
    const canAsk = !agy && !answering && !configuration?.auxiliary_instruction
      && (!!configuration?.ask_user || !textOnly && session.purpose !== 'master_readonly')
    const offline = !managed && !textOnly && !answering && !agy && !workspace &&
      (bounded || !session.network_access || session.claude_read) && session.environment?.kind !== 'docker' ? claudeOfflinePolicy(session, canAsk) : undefined
    if (offline && host.length && !bounded) { offline.close(); throw new Error('Claude 禁网配置未开放 MCP，未改用其他通道。') }
    input = attachmentText(input, configuration?.attachments)
    const agent = configuration?.agent
    const instructions = textOnly && configuration?.auxiliary_instruction ? configuration.auxiliary_instruction : [textOnly ? plain ? HOST_ONLY_TEXT_INSTRUCTIONS : HOST_ACTION_TEXT_INSTRUCTIONS : executionInstructions(session, configuration),
      !agy && `本次身份：${role}`, agentInstructions(role, configuration), offline?.instructions,
      workspace?.instructions,
      canAsk ? `需要用户选择时可用 ${CLAUDE_QUESTION}。同伴答疑期间禁止提问。回答只用于澄清，不能替代授权。` : '',
      !textOnly && !(agy && session.formal_worker) && session.no_subagents && configuration?.output_mode !== 'text' ? SINGLE_AGENT_INSTRUCTIONS : '',
      !(agy && session.formal_worker) && configuration?.context_protocol].filter(Boolean).join('\n\n')
    if (agy) return agyNative(`本次身份：${role}\n${input}`, schema, signal, configuration, session, { ...this.options, instructions }, observe)
    const delivery = nativePrompt(configuration, session.resumed_thread, instructions, schema, { role, purpose: configuration?.prompt_purpose, textOnly })
    const reportUsage = cliTokenReporter(configuration, 'claude')
    if (session.purpose === 'master_readonly' && !managed) throw new Error('Claude 缺少本轮隔离工具配置。')
    if (managed?.command && (agent?.runtime !== 'claude_cli' || !commandPurpose(configuration)))
      throw new Error('Claude 只读命令未获本轮授权。')
    const reads = claudePlanningRead(session, signal)
    const mcp = await openInvestigationMcp(session, signal, !!workspace)
    const mcpTools = [...managed?.definitions ?? [], ...host].map(t => claudeMcpName(t.name))
    const builtins = [...reads?.tools ?? [], ...canAsk ? [CLAUDE_QUESTION] : []]
    const masterTools = [...mcpTools, ...builtins]
    const projectTools = ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash', 'PowerShell', 'WebSearch', 'WebFetch']
    const copyTools = workspace ? [...projectTools, ...builtins] : []
    const textMode = canAsk || reads ? 'default' : 'dontAsk'
    // Keep one interactive channel. Claude's own auto mode can deny a request
    // outright, before the host can check project scope or ask the owner.
    const nativeMode = textOnly || managed || answering ? textMode : offline ? offline.permission
      : session.read_only ? 'plan' : 'default'
    const hostReview = !managed && !offline && !textOnly && !answering
    const args = ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', ...plain ? [] : ['--json-schema', JSON.stringify(schema)],
        ...!managed && mcp ? ['--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: { [investigationServer]: mcp.http ?? mcp.config } }), '--allowedTools', ...mcpTools] : [],
        ...workspace ? ['--tools', copyTools.join(','), '--setting-sources=', '--settings',
          JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: false, permissions: { ask: projectTools } }), '--no-chrome', '--disable-slash-commands',
          ...mcp ? [] : ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']] : [],
        ...textOnly || managed || answering ? ['--tools', builtins.join(','), '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: mcp ? { [investigationServer]: mcp.config } : {} }),
          ...mcp ? ['--allowedTools', ...mcpTools] : [], '--setting-sources=',
          '--settings', JSON.stringify({ disableAllHooks: true, autoMemoryEnabled: false,
            ...reads ? { permissions: { ask: reads.tools } } : {} }), '--no-chrome', '--disable-slash-commands', '--permission-mode', textMode] : offline ? offline.args : ['--permission-mode', nativeMode,
          ...hostReview && !workspace ? ['--settings', JSON.stringify({ permissions: { ask: projectTools } })] : []],
        ...textOnly && configuration?.auxiliary_instruction ? ['--no-session-persistence', '--system-prompt'] : ['--append-system-prompt'],
        instructions, ...session.resumed_thread ? ['--resume', session.resumed_thread] : []]
    if (canAsk || reads || hostReview || offline) args.push('--permission-prompt-tool', 'stdio')
    for (const directory of new Set((session.read_paths ?? []).map(path => dirname(path)))) args.push('--add-dir', directory)
    if (session.no_subagents || session.formal_worker) args.push('--disallowedTools', ...CLAUDE_DELEGATION_TOOLS)
    const forbidden = (name: string) => session.formal_worker ? workerDelegationTool(name) : session.no_subagents && delegationTool(name)
    const prohibition = session.formal_worker ? '工作项禁止原生子 Agent 委派' : '普通对话禁止子 Agent'
    if (observe) args.push('--replay-user-messages')
    if (model) args.push('--model', model)
    if (agent?.reasoning_effort) args.push('--effort', agent.reasoning_effort)
    const binary = session.environment?.kind === 'docker' ? 'claude' : this.options.binary || runtimeEntry(this.runtime, configuration?.runtime.path).path
    const environment = runtimeEnvironment(configuration?.proxy)
    const env = workspace || offline || managed || answering ? claudeOfflineEnvironment(environment) : environment
    if (managed || mcp) env.ENABLE_TOOL_SEARCH = 'false'
    if (workspace || reads?.tools.includes('Bash')) {
      env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1'
      for (const key of Object.keys(env)) if (/^(BASH_ENV|ENV|PSModulePath)$/i.test(key)) delete env[key]
    }
    let transferred = false
    try {
      const lease = await useNativeRuntime(configuration, 'claude', [binary, this.options.prefix, instructions, offline?.source, !!observe, env, mcp?.config, managed?.identity, builtins, answering, plain, workspace?.identity, copyTools, nativeMode, hostReview, mode],
        signal, session.resumed_thread, () => {
        const argv = [...this.options.prefix ?? [], ...args]
        const child = workspace ? workspace.spawn(binary, argv, env) : spawnWithGitGuard(executionGit(session), env,
          guarded => spawnEnvironment(binary, argv, { cwd: session.directory, windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe'], env: guarded }, session.environment))
        const conn = new ResidentCli(child, offline, !session.environment || session.environment.kind === 'local')
        transferred = true
        return conn
      })
      const conn = lease.resource, { child, lines } = conn
      let finish!: (code: number | null) => void
      const closed = new Promise<number | null>(resolve => { finish = resolve })
      conn.listen(child, 'close', finish)
      let retain = false, requests = 0, policyConfirmed = lease.warm || !workspace && !managed && !session.permission_mode
      let failure: Error | undefined, bytes = 0, thread = '', initialized = lease.warm && !!offline, initSeen = false
      const primaryId = observe ? randomUUID() : undefined
      const guidance = new GuidanceInbox()
      // A replay confirms receipt only. An input can share a result with the original prompt or start a new turn.
      const pendingResults = new Map<string, PendingClaudeInput>()
      const pendingReplies = new Set<string>()
      let primary: ReasoningResult | undefined, unattributed: ReasoningResult | undefined, malformed: ReasoningResult | undefined
      let format: OutputFormat | undefined
      let inputClosed = false, guidanceCount = 0, denied = false, resultCount = 0, continuing = false
      const closeIfFinished = () => {
        if (inputClosed || failure || requests || continuing || signal.aborted || !primary && !unattributed && !malformed) return
        // A hook may drop an input, or an older CLI may omit result attribution. Only wait until
        // the original input deadlines, and never close while a post-result tool or reply is active.
        for (const pending of pendingResults.values()) if (pending.timer) return
        inputClosed = true
        observe?.(undefined)
        if (lease.managed && !guidanceCount && policyConfirmed) finish(0)
        else child.stdin.end()
      }
      const shownMessages = new Set<string>()
      const assistantTexts = new Set<string>()
      const showText = (text: string, messageId: string | undefined, reply: string | undefined, standalone: boolean) => {
        if (answering || configuration?.auxiliary_instruction || configuration?.prompt_purpose === 'format_correction') return
        if (messageId && shownMessages.has(messageId)) return
        if (configuration?.on_peer_text && text.trimStart().startsWith('@') && !standalone) return
        if (messageId) shownMessages.add(messageId)
        if (reportAssistantText(configuration, !!reply, text, thread, messageId) === 'native_message' && reply) {
          const pending = pendingResults.get(reply)
          if (pending) pending.shownText = text.trim()
          pendingReplies.delete(reply)
        }
      }
      let pendingText: { id?: string; body: string; reply?: string; standalone: boolean } | undefined
      const flushText = () => {
        if (pendingText) showText(pendingText.body, pendingText.id, pendingText.reply, pendingText.standalone)
        pendingText = undefined
      }
      const requestIds = new Set<string>()
      const approvals = new AbortController()
      const approvalSignal = AbortSignal.any([signal, approvals.signal])
      const fail = (message: string | Error) => { failure ??= typeof message === 'string' ? new Error(message) : message; finish(null) }
      const bound = host.length ? claudeCalls(session, fail) : undefined
      const onAbort = () => fail('原生调用已取消。')
      signal.addEventListener('abort', onAbort, { once: true }); if (signal.aborted) onAbort()
      const timeout = setTimeout(() => fail('原生调用超时，未自动重试。'), runtimeTimeout(session, this.options.timeout_ms, 30 * 60_000))
      conn.listen(child, 'error', () => fail('原生 CLI 无法启动，请检查路径与登录。'))
      conn.listen(child.stdin, 'error', () => fail('原生 CLI 输入连接断开。'))
      if (workspace) conn.listen(child.stderr, 'data', chunk => {
        if (String(chunk).includes('windows-acl-run:')) fail('Claude 授权工作区的 Windows 沙箱启动或清理失败，未重试。')
      })
      child.stderr.resume()
      conn.listen(lines, 'line', line => {
        if (failure) return
        bytes += Buffer.byteLength(line)
        if (bytes > 32 * 1024 * 1024) { fail('原生协议输出超过限制。'); return }
        try {
          const event = JSON.parse(line)
          if (claudeEvents.hasSubscribers && ['assistant', 'result', 'user', 'control_request', 'system'].includes(event.type))
            claudeEvents.publish({ at: new Date().toISOString(), event: event.type, primary: event.user_message_uuid === primaryId && !!primaryId,
              inputs: Array.isArray(event.user_message_uuids) ? event.user_message_uuids.length : undefined,
              failure: event.is_error || event.error ? claudeFailure(event) : undefined })
          if (bound && event.type === 'system' && event.subtype === 'init' &&
            (!mcp?.listed || !Array.isArray(event.tools) || !mcpTools.every(name => event.tools.includes(name)) ||
            event.mcp_servers?.length !== 1 || event.mcp_servers[0].name !== investigationServer || event.mcp_servers[0].status !== 'connected')) {
            fail('Claude 未确认本轮宿主工具配置。'); return
          }
          if (session.purpose === 'master_readonly' && event.type === 'system' && event.subtype === 'init'
            && (!Array.isArray(event.tools) || event.tools.some((tool: string) => ![...masterTools, 'StructuredOutput'].includes(tool))
              || reads && (!Array.isArray(event.mcp_servers) || !reads.tools.every(name => event.tools.includes(name)))
              || (mcp ? !mcp.listed || !masterTools.every(name => event.tools.includes(name)) || event.mcp_servers?.length !== 1
                || event.mcp_servers[0].name !== investigationServer || event.mcp_servers[0].status !== 'connected' : event.mcp_servers?.length))) {
            fail('Claude 未接受总控只读工具白名单。'); return
          }
          if (reads) {
            try { reads.observe(event, thread) }
            catch (error) { fail(error instanceof Error ? error : 'Claude 文件工具核验失败。'); return }
          }
          if (workspace && event.type === 'system' && event.subtype === 'init' &&
            (!Array.isArray(event.tools) || event.tools.some((name: string) => ![...copyTools, ...mcpTools, 'StructuredOutput'].includes(name))
              || !event.tools.includes('Read') || !event.tools.includes('Write') || !Array.isArray(event.mcp_servers)
              || !mcp && event.mcp_servers.length)) { fail('Claude 未确认授权工作区的原生工具范围。'); return }
          if (workspace && !policyConfirmed && ['assistant', 'result', 'control_request'].includes(event.type)) {
            fail('Claude 未确认授权工作区的工具配置。'); return
          }
          if (managed && !policyConfirmed && ['assistant', 'result', 'control_request'].includes(event.type)) {
            fail('Claude 未确认调查工具权限。'); return
          }
          if (session.purpose === 'master_readonly' && event.type === 'assistant' && event.message?.content?.some((block: any) =>
            block.type === 'tool_use' && ![...masterTools, 'StructuredOutput'].includes(block.name))) { fail('Claude 总控返回只读范围外工具，已停止。'); return }
          const allowedQuestion = (tool: unknown) => canAsk && !session.peer_answer && tool === CLAUDE_QUESTION
          if ((textOnly || answering) && event.type === 'system' && event.subtype === 'init' && (event.permissionMode !== textMode || !Array.isArray(event.tools)
            || event.tools.some((tool: string) => tool !== 'StructuredOutput' && !allowedQuestion(tool)) || event.mcp_servers?.length)) { fail('Claude 未接受无工具文本策略。'); return }
          if (answering || textOnly && configuration?.auxiliary_instruction) {
            if (event.type === 'system' && event.subtype === 'init') {
              if (initSeen || !Array.isArray(event.mcp_servers)) { fail('Claude 辅助文本策略回执无效。'); return }
              initSeen = true
            }
            if ((!initSeen && ['assistant', 'result'].includes(event.type)) || event.permission_denials?.length) {
              fail('Claude 未确认辅助文本调用的无工具策略。'); return
            }
          }
          if ((textOnly || answering) && (event.type === 'control_request' && !allowedQuestion(event.request?.tool_name)
            || event.type === 'assistant' && event.message?.content?.some((block: any) => block.type === 'tool_use' && block.name !== 'StructuredOutput' && !allowedQuestion(block.name)))) {
            fail('Claude 文本调用尝试使用业务工具，已阻止。'); return
          }
          if (event.type === 'assistant' && event.message?.content?.some((block: { type?: string; name?: string }) =>
            block.type === 'tool_use' && forbidden(block.name ?? ''))) { fail(prohibition + '，已停止调用。'); return }
          if (!offline && (workspace || managed || session.permission_mode) && event.type === 'system' && event.subtype === 'init') {
            if (event.permissionMode !== nativeMode) { fail('Claude 未接受所选工作流权限档位，未降级或扩大权限。'); return }
            policyConfirmed = true
            session.event('session.permissions', { mode, native_mode: nativeMode, ...hostReview && { reviewer: 'host' } })
          }
          if (offline && event.type === 'system' && event.subtype === 'init') {
            if (initSeen || event.permissionMode !== offline.permission || !Array.isArray(event.tools)
              || event.tools.some((tool: unknown) => typeof tool !== 'string' || ![...offline.tools, ...mcpTools, 'StructuredOutput'].includes(tool))
              || !event.tools.includes('Read') || !Array.isArray(event.mcp_servers) || !mcp && event.mcp_servers.length) {
              fail(session.network_access ? 'Claude 未接受文件工具限制，未执行工作项。' : 'Claude 未接受工具禁网策略，未执行工作项。'); return
            }
            policyConfirmed = initSeen = initialized = true
            session.event('session.tool_policy', { network_access: offline.tools.includes('WebSearch'), commands: false, tools: offline.tools, read_only: session.read_only })
          }
          if (offline && event.type === 'assistant' && (!initialized || event.message?.content?.some((block: { type?: string; name?: string }) =>
            block.type === 'tool_use' && ![...offline.tools, ...mcpTools, 'StructuredOutput'].includes(block.name ?? '')))) {
            fail(session.network_access ? 'Claude 返回了文件工具范围外的调用，已终止。' : 'Claude 返回了禁网范围外的工具调用，已终止。'); return
          }
          const sessionId = event.session_id
          if (sessionId !== undefined) {
            if (typeof sessionId !== 'string' || !sessionId.trim() || session.resumed_thread && sessionId !== session.resumed_thread ||
              thread && thread !== sessionId) { fail(new NativeSessionMismatch()); return }
            // --replay-user-messages can echo our own session_id before Claude
            // has loaded anything. Only a runtime-generated receipt can attest it.
            if (!thread && (event.type === 'system' && event.subtype === 'init' || event.type === 'assistant' ||
              event.type === 'result' && !event.is_error && event.subtype === 'success')) {
              lease.confirm(sessionId)
              if (bound && (event.type !== 'system' || event.subtype !== 'init')) { fail('Claude 缺少宿主工具初始化确认。'); return }
              mcp?.bind(sessionId, bound?.observer)
              thread = sessionId; session.event('session.started', { thread_id: thread })
              session.submission?.('accepted')
              session.activity?.('running')
              observe?.({ thread_id: thread, turn_id: `${thread}:${randomUUID()}`, delivery: 'native', steer: async (text, attachments, context) => {
                if (failure || signal.aborted || inputClosed) return { state: 'rejected', code: 'turn_ended', message: '原 Claude 输入轮次已结束。' }
                const delivery = guidance.enqueue(text, attachments, context)
                if (delivery.state !== 'queued') return delivery
                const item = guidance.take()[0]
                if (!item) return delivery.confirmation!
                const uuid = randomUUID(), images = attachmentImages(attachments)
                const pending: PendingClaudeInput = { receipt: item }
                pendingResults.set(uuid, pending); guidanceCount++
                // An assistant reply can precede the user replay. Only the replay or
                // a matching result may confirm receipt, never the reply itself.
                if (!item.peer_question) pendingReplies.add(uuid)
                let timedOut = false
                const confirmation = new Promise<SteeringAck>(resolve => {
                  void delivery.confirmation!.then(resolve)
                  pending.timer = setTimeout(() => {
                    pending.timer = undefined
                    if (pending.receipt) {
                      timedOut = true
                      resolve({ state: 'unknown', code: 'receipt_lost', timed_out_at: new Date().toISOString(),
                        message: 'Claude 引导确认超时，接收结果未知，没有自动重发。' })
                    }
                    closeIfFinished()
                  }, this.options.steering_timeout_ms ?? 90_000)
                })
                const late_confirmation = delivery.confirmation!.then(ack => timedOut && ack.state === 'delivered' ? ack : undefined)
                child.stdin.write(JSON.stringify({ type: 'user', uuid, session_id: thread, parent_tool_use_id: null, message: { role: 'user', content: images.length
                  ? [{ type: 'text', text: attachmentText(text, attachments) }, ...images.map(file => ({ type: 'image', source: { type: 'base64', media_type: file.media_type, data: file.data } }))]
                  : attachmentText(text, attachments) } }) + '\n')
                return { ...delivery, code: 'native_input_sent', message: '引导已写入原连接，等待运行时确认。', confirmation, late_confirmation }
              } })
            }
          }
          if (event.type === 'user' && event.session_id === thread && event.parent_tool_use_id == null
            && (event.message?.role === undefined || event.message.role === 'user')) {
            const pending = pendingResults.get(event.uuid)
            if (pending?.receipt) {
              pending.receipt.confirm(guidanceAccepted)
              pending.receipt = undefined
            }
          }
          if (resultCount && !inputClosed && (event.type === 'control_request'
            || event.type === 'assistant' && event.message?.content?.some((block: any) =>
              block.type === 'tool_use' || block.text?.trim() || block.thinking?.trim())
            || event.type === 'user' && Array.isArray(event.message?.content) && event.message.content.some((block: any) => block.type === 'tool_result'))) {
            continuing = true
          }
          if (['assistant', 'user', 'system'].includes(event.type)) {
            bound?.observe(event, thread)
            if (failure) return
            const progress = claudeProgress(event)
            if (event.type === 'assistant' && typeof event.message?.model === 'string' && event.message.model)
              reportThoughtBoundary(configuration, event.message.model)
            for (const update of progress) if (update.kind === 'thinking') reportProgress(configuration, update)
            // stream-json commits text in assistant messages. Ignore partial
            // stream_event deltas, child calls, diagnostics and tool arguments.
            if (event.type === 'assistant' && thread && event.session_id === thread && event.parent_tool_use_id == null
              && !event.error && !event.is_error && !event.isReplay && Array.isArray(event.message?.content)) {
              const source = { thread_id: thread, message_id: event.message.id ?? event.uuid }
              const blocks = event.message.content.filter((block: any) => block.type === 'text' && typeof block.text === 'string')
              const text = blocks.map((block: any) => visibleText(block.text, configuration, source)).join('')
              if (plain) {
                // The last assistant message can be echoed in result. Hold only that one message.
                if (pendingText && (!source.message_id || pendingText.id !== source.message_id)) flushText()
                if (text.trim()) pendingText = { id: source.message_id, body: text, reply: pendingReplies.values().next().value,
                  standalone: blocks.length === 1 && event.message.content.length === 1 && !!source.message_id }
                if (event.message.content.some((block: any) => block.type === 'tool_use')) flushText()
              } else if (plainClaudeReply(text)) {
                assistantTexts.add(text.trim())
                const standalone = blocks.length === 1 && event.message.content.length === 1 && !!source.message_id
                showText(text, source.message_id, pendingReplies.values().next().value, standalone)
              }
            }
            if (event.type === 'assistant' && event.message?.usage && event.message?.id) reportUsage(event.message.usage, event.message.id)
            // Process text has its own channel and must not enter native-tool memory/audit receipts.
            const content = Array.isArray(event.message?.content) ? event.message.content.filter((block: any) =>
              event.type === 'assistant' && block.type === 'tool_use' || event.type === 'user' && block.type === 'tool_result') : []
            if (thread && event.session_id === thread && session.activity) {
              if (event.type === 'assistant' && event.message?.id && event.message?.content?.some((block: any) =>
                typeof block.text === 'string' && block.text.trim() || typeof block.thinking === 'string' && block.thinking.trim()))
                session.activity('progress', 'message:' + event.message.id)
              for (const block of content) if (block.id || block.tool_use_id)
                session.activity(block.name === 'StructuredOutput' ? 'report' : 'progress', block.type + ':' + (block.id ?? block.tool_use_id))
            }
            if (content.length) session.event('native.tool', reads || session.investigation_tools || bound ? {
              type: event.type, message: { content: content.map(({ type, id, name, tool_use_id, is_error }: any) =>
                ({ type, id, name, tool_use_id, is_error })) },
            } : { ...event, message: { ...event.message, content } }, thread)
          }
          else if (event.type === 'result') {
            const value = event
            const modelEntries = value?.modelUsage && typeof value.modelUsage === 'object' ? Object.entries<any>(value.modelUsage) : []
            const matchedEntry = model ? modelEntries.find(([name]) => name === model) : undefined
            const ctxWindow = (matchedEntry?.[1] ?? modelEntries.find(([, info]) => typeof info?.contextWindow === 'number' && info.contextWindow > 0)?.[1])?.contextWindow
            reportUsage(value?.usage, undefined, {
              ...(typeof ctxWindow === 'number' && Number.isSafeInteger(ctxWindow) && ctxWindow > 0 ? { context_window: ctxWindow } : {}),
              aggregate: typeof value.num_turns === 'number' && value.num_turns > 1,
            })
            if (resultCount && !guidanceCount || offline && !initialized) { fail('原生 CLI 未成功结束。'); return }
            const ids: string[] = primaryId ? value.user_message_uuids ?? (value.user_message_uuid === undefined ? [] : [value.user_message_uuid]) : []
            if (!Array.isArray(ids) || (guidanceCount || ids.length) && value.session_id !== thread || new Set(ids).size !== ids.length ||
              primaryId && value.user_message_uuid !== undefined && !ids.includes(value.user_message_uuid) ||
              ids.some(id => id === primaryId ? !!primary : !pendingResults.has(id))) {
              fail('Claude 返回了不属于本轮输入的结果。'); return
            }
            const original = !guidanceCount || !!primaryId && ids.includes(primaryId)
            const attribution = original ? ids.length > 1 ? 'combined' : 'primary' : ids.length ? 'guidance' : 'unknown'
            if (value.is_error || value.subtype !== 'success') {
              if (thread) session.event('native.result', { thread_id: thread, sequence: ++resultCount, attribution,
                status: 'failed', pending_guidance: pendingResults.size })
              fail('原生 CLI 未成功结束。'); return
            }
            if (bound && !bound.complete()) { fail('Claude 宿主工具缺少对应的终态回执，未自动重试。'); return }
            const output = plain ? value.result ?? pendingText?.body : value.structured_output ?? value.result
            if (plain) {
              const final = original || !ids.length && !primary && !unattributed
              const echo = pendingText && pendingText.body === output
              if (echo && final) pendingText = undefined
              else flushText()
              if (!final && !echo && typeof output === 'string') showText(output, value.uuid, ids[0], false)
            }
            // Some versions repeat assistant text in result, others supply it
            // only there. Never deduplicate identical independent assistant IDs by text.
            if (!plain && plainClaudeReply(value.result) && !assistantTexts.has(value.result.trim())
              && !ids.some(id => pendingResults.get(id)?.shownText === value.result.trim())
              && !value.permission_denials?.length && value.session_id === thread && value.parent_tool_use_id == null)
              showText(value.result, value.uuid, ids.length ? ids.find(id => pendingReplies.has(id)) : pendingReplies.values().next().value, false)
            assistantTexts.clear()
            if ((plain || !plainClaudeReply(output)) && (original || !ids.length && !primary)) session.activity?.('report')
            for (const id of ids) if (id !== primaryId) {
              const pending = pendingResults.get(id)!
              clearTimeout(pending.timer)
              pending.receipt?.confirm(guidanceAccepted)
              pendingResults.delete(id)
              pendingReplies.delete(id)
            }
            denied ||= !!value.permission_denials?.length
            const candidate = { output,
              thread_id: thread, turn_id: `${thread}:${value.uuid ?? value.num_turns ?? 1}` }
            if (original) primary = candidate
            else if (!ids.length && !primary && !unattributed) {
              // A legacy stream can mix plain replies with the report. Preserve the first
              // schema-valid candidate and prefer an explicit primary binding if one arrives.
              try {
                if (!plain) (format ??= new OutputFormat(schema)).read(candidate.output)
                unattributed = candidate
              } catch (error) {
                if (!(error instanceof OutputFormatError)) throw error
                malformed ??= candidate
              }
            }
            continuing = requests > 0 || Number.isSafeInteger(value.queued_turn_count) && value.queued_turn_count > 0
            session.event('native.result', { thread_id: thread, usage: value.usage ?? null,
              sequence: ++resultCount, attribution, status: denied ? 'blocked' : 'success', pending_guidance: pendingResults.size })
            closeIfFinished()
          } else if (event.type === 'control_request') {
            if (managed && !reads?.tools.includes(event.request?.tool_name) && !allowedQuestion(event.request?.tool_name)) { fail('只读调查不能临时申请其他工具。'); return }
            if (inputClosed || session.resumed_thread && !thread || event.session_id && event.session_id !== thread) { fail('Claude 权限请求不属于当前轮次。'); return }
            if (event.request?.subtype !== 'can_use_tool' || typeof event.request_id !== 'string' || !event.request_id.trim() ||
                requestIds.has(event.request_id)) { fail('CLI 请求了未支持或重复的交互协议。'); return }
            requestIds.add(event.request_id)
            const request = event.request
            if (reads?.tools.includes(request.tool_name)) {
              if (!thread || !policyConfirmed || inputClosed) { fail('Claude 尚未确认只读会话。'); return }
              requests++
              void reads.decide(event.request_id, request).then(response => {
                if (failure || signal.aborted || inputClosed) return
                session.assertWork?.()
                child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id, response } }) + '\n')
              }).catch(error => fail(error instanceof Error ? error : 'Claude 文件工具未获授权。'))
                .finally(() => { requests--; closeIfFinished() })
              return
            }
            if (forbidden(request.tool_name ?? '')) {
              if (session.formal_worker) denied = true
              child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id,
                response: { behavior: 'deny', message: prohibition + '。' } } }) + '\n'); return
            }
            if (request.tool_name === CLAUDE_QUESTION) {
              if (!allowedQuestion(request.tool_name) || !thread || !Array.isArray(request.input?.questions)
                || offline && !initialized || !offline && !policyConfirmed) { fail('Claude 用户提问未获准或与已确认的会话不匹配。'); return }
              const questions = UserQuestionsSchema.parse(request.input.questions.map((question: any, index: number) => ({
                id: String(index), question: question.question, options: question.options, multi_select: question.multiSelect === true,
              })))
              if (new Set(questions.map(q => q.question)).size !== questions.length) { fail('Claude 用户问题重复，无法唯一匹配回答。'); return }
              requests++
              session.assertWork?.()
              const pending = configuration?.ask_user && !session.formal_worker ? configuration.ask_user(questions) : session.request('item/tool/requestUserInput', { questions })
              void pending.then(answer => {
                if (failure || signal.aborted || inputClosed) return
                const answers = questions.map(q => [q.question, answerValues(answer, q.id).join(', ')] as const)
                child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id,
                  response: answers.every(([, value]) => value.trim()) ? { behavior: 'allow', updatedInput: { ...request.input, answers: Object.fromEntries(answers) } }
                    : { behavior: 'deny', message: '本次问题未获得用户答复。' } } }) + '\n')
              }, () => fail('CLI 用户答复已失效，未继续调用。')).finally(() => { requests--; closeIfFinished() })
              return
            }
            if (offline && (!initialized || !offline.eligible(request.tool_name, request.input)) ||
                workspace && !copyTools.includes(request.tool_name)) {
              fail(session.network_access ? 'Claude 本轮不允许扩大工具范围。' : 'Claude 禁网策略不允许额外的操作审批。'); return
            }
            if (!thread || !policyConfirmed || typeof request.tool_name !== 'string' || !request.tool_name.trim() ||
                !request.input || typeof request.input !== 'object' || Array.isArray(request.input)) {
              fail('Claude 操作缺少有效的会话、工具或参数，未执行。'); return
            }
            session.assertWork?.()
            workspace?.validate()
            const tool = request.tool_name
            const kind = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool) ? 'edit'
              : tool === 'Read' ? 'read' : ['Glob', 'Grep'].includes(tool) ? 'search'
              : ['WebSearch', 'WebFetch'].includes(tool) ? 'fetch' : ['Bash', 'PowerShell'].includes(tool) ? 'execute' : 'other'
            const params = { tool, kind, arguments: request.input, reason: request.decision_reason, cwd: session.directory,
              native_request_id: event.request_id, harnessTool: true,
              ...offline && session.read_only && (kind === 'read' || kind === 'search') && { guarded_read: true },
              ...request.blocked_path != null && { blocked_path: request.blocked_path } }
            const method = kind === 'edit' ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval'
            if (offline && kind === 'fetch' && !networkOnly(method, params)) { fail('Claude 文件策略不允许附带额外操作的网络访问。'); return }
            requests++
            const pending = session.request(method, params, approvalSignal)
            void pending.then((answer: any) => {
              if (failure || signal.aborted || inputClosed) return
              session.assertWork?.()
              workspace?.validate()
              if (offline && answer?.decision === 'accept' && !offline.eligible(tool, request.input)) throw new Error('Claude 文件授权已失效。')
              if (answer?.decision !== 'accept' && answer?.decision !== 'decline') throw new Error('CLI 未取得本次操作的决定。')
              child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id,
                response: answer?.decision === 'accept' ? { behavior: 'allow', updatedInput: request.input } : { behavior: 'deny', message: '工作流权限请求未获批准。' } } }) + '\n')
            }).catch(() => fail('CLI 权限答复失败，未执行待批准操作。')).finally(() => { requests--; closeIfFinished() })
          }
        } catch { fail('原生 CLI 返回无效结构化输出。') }
      })
      try {
        const content = input
        const images = attachmentImages(configuration?.attachments)
        signal.throwIfAborted()
        session.assertWork?.()
        workspace?.validate()
        session.submission?.('sending')
        child.stdin.write(`${JSON.stringify({ type: 'user', uuid: primaryId, ...(session.resumed_thread ? { session_id: session.resumed_thread } : {}), message: { role: 'user', content: images.length
          ? [{ type: 'text', text: content }, ...images.map(file => ({ type: 'image', source: { type: 'base64', media_type: file.media_type, data: file.data } }))] : content } })}\n`)
        const code = await closed
        if (failure) throw failure
        const result = primary ?? unattributed ?? malformed
        if (workspace && !thread) throw new Error('Claude 未能在授权工作区中完成启动，请核对 Windows 沙箱及原生会话目录。')
        if (code !== 0 || !result || !thread || requests || continuing) throw new Error('原生 CLI 没有有效的成功回执。')
        if (!plain && !denied && plainClaudeReply(result.output))
          throw new Error('Claude 已输出中间消息，但原任务缺少最终结果，未自动重试。')
        delivery.confirm(thread)
        if (denied && managed && configuration?.prompt_purpose === 'plan')
          throw new Error('Claude 原生权限策略拒绝了项目操作，未读取被拒资料或重新发送请求。')
        if (denied) {
          const refused = 'Claude 原生权限策略拒绝了部分工具；被拒绝的操作未执行，请核对工具记录。'
          const output = nativePermissionNotice(schema, configuration?.prompt_purpose, session, refused)
          return { ...result, output, native_output: false }
        }
        retain = !mcp && !signal.aborted && !guidanceCount && policyConfirmed
        return result
      } finally {
        inputClosed = true
        for (const pending of pendingResults.values()) clearTimeout(pending.timer)
        approvals.abort()
        guidance.close(); clearTimeout(timeout); signal.removeEventListener('abort', onAbort); conn.detach()
        try { observe?.(undefined) } finally { await lease.release(retain ? thread : undefined) }
      }
    } finally { reads?.close(); mcp?.close(); if (!transferred) offline?.close() }
  }
}
markInvestigation(NativeCli.prototype.run)
