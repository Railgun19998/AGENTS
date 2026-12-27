/** Native tool loops follow the owner's frozen workflow permission mode. */
import { spawnEnvironment } from './environment-process.ts'
import { useNativeRuntime } from '../../cluster/runtime-pool.ts'
import { ResidentCli } from './resident-cli.ts'
import { mkdirSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { AgentRole } from '../../cluster/model.ts'
import type { ReasoningConfiguration } from '../../cluster/configuration-model.ts'
import { runtimeEnvironment } from '../../cluster/network.ts'
import { runtimeEntry } from '../../cluster/runtime-entry.ts'
import { type Reasoner, type ReasoningResult } from './codex-reasoner.ts'
import { agentInstructions, HOST_ACTION_TEXT_INSTRUCTIONS } from './agent-instructions.ts'
import { executionInstructions, nativePrompt, NativeSessionMismatch, type NativeSession } from './native-session.ts'
import { attachmentImages, attachmentText } from '../../cluster/attachments.ts'
import { cliTokenReporter } from '../../cluster/token-usage.ts'
import { claudeOfflineEnvironment, claudeOfflinePolicy } from './claude-offline.ts'
import { agyNative } from './agy-native.ts'
import { SINGLE_AGENT_INSTRUCTIONS, CLAUDE_DELEGATION_TOOLS, delegationTool, workerDelegationTool } from './single-agent.ts'
import { GuidanceInbox, guidanceAccepted, type GuidanceInput } from './guidance-inbox.ts'
import { formattedRun } from './output-format.ts'
import { runtimeTimeout } from '../execution-clock.ts'
import { visibleText } from './visible-output.ts'
import { AgyReasoner } from './agy-reasoner.ts'
import { investigationCapability, markInvestigation } from '../../cluster/investigation-tools.ts'
import { investigationServer, openInvestigationMcp } from './investigation-mcp.ts'
import { reportAssistantText, reportProgress, reportThoughtBoundary, type ProgressUpdate } from '../../cluster/progress-broadcast.ts'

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
  readonly capabilities = { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false, investigation: investigationCapability(this.run) } as const
  readonly supportsSteering = true
  constructor(private readonly runtime: 'claude_cli' | 'antigravity_cli',
    private readonly options: { directory?: string; binary?: string; prefix?: string[]; timeout_ms?: number; startup_timeout_ms?: number; idle_timeout_ms?: number } = {}) {}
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
    const textOnly = !session
    if (!session) {
      if (this.runtime !== 'claude_cli') throw new Error('原生执行会话未授权。')
      const directory = resolve(textContext?.directory ?? this.options.directory ?? '.local-cluster/planning'); mkdirSync(directory, { recursive: true })
      session = { directory, resumed_thread: configuration?.text_session?.id, environment: textContext?.environment, no_subagents: true, read_only: true, network_access: false,
        event: (type, data) => { if (type === 'session.started' && typeof data.thread_id === 'string') configuration?.text_session?.started(data.thread_id) },
        request: async () => ({ decision: 'decline' }) }
    }
    const agy = this.runtime === 'antigravity_cli', model = configuration?.agent.model || configuration?.runtime.model
    const mode = session.permission_mode ?? 'ask', full = mode === 'full'
    const managed = session.investigation_tools
    const offline = !managed && !textOnly && !agy && !full && !session.network_access && session.environment?.kind !== 'docker' ? claudeOfflinePolicy(session) : undefined
    input = attachmentText(input, configuration?.attachments)
    const agent = configuration?.agent
    const instructions = textOnly && configuration?.auxiliary_instruction ? configuration.auxiliary_instruction : [textOnly ? HOST_ACTION_TEXT_INSTRUCTIONS : executionInstructions(session),
      `本次身份：${role}`, agentInstructions(role, configuration), offline?.instructions,
      !textOnly && session.no_subagents ? SINGLE_AGENT_INSTRUCTIONS : '', configuration?.context_protocol].filter(Boolean).join('\n\n')
    if (agy) return agyNative(`本次身份：${role}\n${input}`, schema, signal, configuration, session, { ...this.options, instructions }, observe)
    const delivery = nativePrompt(configuration, session.resumed_thread, instructions, schema, { role, purpose: configuration?.prompt_purpose, textOnly })
    const reportUsage = cliTokenReporter(configuration, 'claude')
    const mcp = await openInvestigationMcp(session, signal)
    const masterTools = managed ? managed.definitions.map(t => 'mcp__' + investigationServer + '__' + t.name)
      : session.network_access ? ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch'] : ['Read', 'Glob', 'Grep']
    const args = ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--json-schema', JSON.stringify(schema),
        ...textOnly || managed ? ['--tools', '', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: mcp ? { [investigationServer]: mcp.config } : {} }),
          ...mcp ? ['--allowedTools', ...masterTools] : [], '--setting-sources=',
          '--settings', '{"disableAllHooks":true,"autoMemoryEnabled":false}', '--no-chrome', '--disable-slash-commands', '--permission-mode', 'dontAsk'] : offline ? offline.args : ['--permission-mode', full ? 'bypassPermissions' : session.read_only ? 'plan' : mode === 'auto' ? 'auto' : 'default',
          ...full ? ['--dangerously-skip-permissions'] : session.permission_mode ? ['--permission-prompt-tool', 'stdio'] : []],
        ...textOnly && configuration?.auxiliary_instruction ? ['--no-session-persistence', '--system-prompt'] : ['--append-system-prompt'],
        instructions, ...session.resumed_thread ? ['--resume', session.resumed_thread] : []]
    if (session.purpose === 'master_readonly' && !offline && !managed) args.push('--tools', masterTools.join(','), '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--setting-sources=', '--settings', '{"disableAllHooks":true,"autoMemoryEnabled":false}', '--no-chrome', '--disable-slash-commands')
    for (const directory of new Set((session.read_paths ?? []).map(path => dirname(path)))) args.push('--add-dir', directory)
    if (session.no_subagents || session.formal_worker) args.push('--disallowedTools', ...CLAUDE_DELEGATION_TOOLS)
    const forbidden = (name: string) => session.formal_worker ? workerDelegationTool(name) : session.no_subagents && delegationTool(name)
    const prohibition = session.formal_worker ? '工作项禁止原生子 Agent 委派' : '普通对话禁止子 Agent'
    if (observe) args.push('--replay-user-messages')
    if (model) args.push('--model', model)
    if (agent?.reasoning_effort) args.push('--effort', agent.reasoning_effort)
    const binary = session.environment?.kind === 'docker' ? 'claude' : this.options.binary || runtimeEntry(this.runtime, configuration?.runtime.path).path
    const environment = runtimeEnvironment(configuration?.proxy)
    const env = offline || managed ? claudeOfflineEnvironment(environment) : environment
    if (managed) env.ENABLE_TOOL_SEARCH = 'false'
    let transferred = false
    try {
      const lease = await useNativeRuntime(configuration, 'claude', [binary, this.options.prefix, instructions, offline?.source, !!observe, env, mcp?.config],
        signal, session.resumed_thread, () => {
        const child = spawnEnvironment(binary, [...this.options.prefix ?? [], ...args],
          { cwd: session.directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env }, session.environment)
        const conn = new ResidentCli(child, offline, !session.environment || session.environment.kind === 'local')
        transferred = true
        return conn
      })
      const conn = lease.resource, { child, lines } = conn
      let finish!: (code: number | null) => void
      const closed = new Promise<number | null>(resolve => { finish = resolve })
      conn.listen(child, 'close', finish)
      let retain = false, requests = 0, policyConfirmed = lease.warm || !session.permission_mode
      let result: ReasoningResult | undefined, failure: Error | undefined, bytes = 0, thread = '', initialized = lease.warm && !!offline, initSeen = false
      const guidance = new GuidanceInbox(), guided = new Map<string, GuidanceInput>()
      let inputClosed = false, guidanceCount = 0, pendingGuidanceReplies = 0, workerDelegationDenied = false
      const shownMessages = new Set<string>()
      const fail = (message: string | Error) => { failure ??= typeof message === 'string' ? new Error(message) : message; finish(null) }
      const onAbort = () => fail('原生调用已取消。')
      signal.addEventListener('abort', onAbort, { once: true }); if (signal.aborted) onAbort()
      const timeout = setTimeout(() => fail('原生调用超时，未自动重试。'), runtimeTimeout(session, this.options.timeout_ms, 30 * 60_000))
      conn.listen(child, 'error', () => fail('原生 CLI 无法启动，请检查路径与登录。'))
      conn.listen(child.stdin, 'error', () => fail('原生 CLI 输入连接断开。'))
      child.stderr.resume()
      conn.listen(lines, 'line', line => {
        if (failure) return
        bytes += Buffer.byteLength(line)
        if (bytes > 32 * 1024 * 1024) { fail('原生协议输出超过限制。'); return }
        try {
          const event = JSON.parse(line)
          if (session.purpose === 'master_readonly' && event.type === 'system' && event.subtype === 'init'
            && (!Array.isArray(event.tools) || event.tools.some((tool: string) => ![...masterTools, 'StructuredOutput'].includes(tool))
              || (mcp ? !mcp.listed || !masterTools.every(name => event.tools.includes(name)) || event.mcp_servers?.length !== 1
                || event.mcp_servers[0].name !== investigationServer || event.mcp_servers[0].status !== 'connected' : event.mcp_servers?.length))) {
            fail('Claude 未接受总控只读工具白名单。'); return
          }
          if (managed && !policyConfirmed && ['assistant', 'result', 'control_request'].includes(event.type)) {
            fail('Claude 未确认调查工具权限。'); return
          }
          if (session.purpose === 'master_readonly' && event.type === 'assistant' && event.message?.content?.some((block: any) =>
            block.type === 'tool_use' && ![...masterTools, 'StructuredOutput'].includes(block.name))) { fail('Claude 总控返回只读范围外工具，已停止。'); return }
          if (textOnly && event.type === 'system' && event.subtype === 'init' && (event.permissionMode !== 'dontAsk' || !Array.isArray(event.tools)
            || event.tools.some((tool: string) => tool !== 'StructuredOutput') || event.mcp_servers?.length)) { fail('Claude 未接受无工具文本策略。'); return }
          if (textOnly && configuration?.auxiliary_instruction) {
            if (event.type === 'system' && event.subtype === 'init') {
              if (initSeen || !Array.isArray(event.mcp_servers)) { fail('Claude 辅助文本策略回执无效。'); return }
              initSeen = true
            }
            if ((!initSeen && ['assistant', 'result'].includes(event.type)) || event.permission_denials?.length) {
              fail('Claude 未确认辅助文本调用的无工具策略。'); return
            }
          }
          if (textOnly && (event.type === 'control_request' || event.type === 'assistant' && event.message?.content?.some((block: any) => block.type === 'tool_use' && block.name !== 'StructuredOutput'))) {
            fail('Claude 文本调用尝试使用业务工具，已阻止。'); return
          }
          if (event.type === 'assistant' && event.message?.content?.some((block: { type?: string; name?: string }) =>
            block.type === 'tool_use' && forbidden(block.name ?? ''))) { fail(prohibition + '，已停止调用。'); return }
          if (!offline && session.permission_mode && event.type === 'system' && event.subtype === 'init') {
            const expected = managed ? 'dontAsk' : full ? 'bypassPermissions' : session.read_only ? 'plan' : mode === 'auto' ? 'auto' : 'default'
            if (event.permissionMode !== expected) { fail('Claude 未接受所选工作流权限档位，未降级或扩大权限。'); return }
            policyConfirmed = true
            session.event('session.permissions', { mode, native_mode: expected })
          }
          if (offline && event.type === 'system' && event.subtype === 'init') {
            if (initSeen || event.permissionMode !== 'dontAsk' || !Array.isArray(event.tools)
              || event.tools.some((tool: unknown) => typeof tool !== 'string' || ![...offline.tools, 'StructuredOutput'].includes(tool))
              || !event.tools.includes('Read') || !Array.isArray(event.mcp_servers) || event.mcp_servers.length) {
              fail('Claude 未接受工具禁网策略，未执行工作项。'); return
            }
            initSeen = initialized = true
            session.event('session.tool_policy', { network_access: false, commands: false, tools: offline.tools, read_only: session.read_only })
          }
          if (offline && event.type === 'assistant' && (!initialized || event.message?.content?.some((block: { type?: string; name?: string }) =>
            block.type === 'tool_use' && ![...offline.tools, 'StructuredOutput'].includes(block.name ?? '')))) {
            fail('Claude 返回了禁网范围外的工具调用，已终止。'); return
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
              mcp?.bind(sessionId)
              thread = sessionId; session.event('session.started', { thread_id: thread })
              session.submission?.('accepted')
              session.activity?.('running')
              observe?.({ thread_id: thread, turn_id: `${thread}:${randomUUID()}`, delivery: 'native', steer: async (text, attachments, context) => {
                if (failure || signal.aborted || inputClosed) return { state: 'rejected', code: 'turn_ended', message: '原 Claude 输入轮次已结束。' }
                const delivery = guidance.enqueue(text, attachments)
                if (delivery.state !== 'queued') return delivery
                const item = guidance.take()[0]!, uuid = randomUUID(), images = attachmentImages(attachments)
                if (context?.peer_question) item.peer_question = true
                guided.set(uuid, item); guidanceCount++
                child.stdin.write(JSON.stringify({ type: 'user', uuid, session_id: thread, parent_tool_use_id: null, message: { role: 'user', content: images.length
                  ? [{ type: 'text', text: attachmentText(text, attachments) }, ...images.map(file => ({ type: 'image', source: { type: 'base64', media_type: file.media_type, data: file.data } }))]
                  : attachmentText(text, attachments) } }) + '\n')
                return { ...delivery, code: 'native_input_sent', message: '引导已写入原连接，等待运行时确认。' }
              } })
            }
          }
          if (event.type === 'user' && event.session_id === thread && guided.has(event.uuid)) {
            const item = guided.get(event.uuid)!
            item.confirm(guidanceAccepted); guided.delete(event.uuid)
            if (!item.peer_question) pendingGuidanceReplies++
          }
          if (['assistant', 'user', 'system'].includes(event.type)) {
            const progress = claudeProgress(event)
            if (event.type === 'assistant' && typeof event.message?.model === 'string' && event.message.model)
              reportThoughtBoundary(configuration, event.message.model)
            for (const update of progress) if (update.kind === 'thinking') reportProgress(configuration, update)
            if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
              const source = { thread_id: thread, message_id: event.message?.id }
              const blocks = event.message.content.filter((block: any) => block.type === 'text' && typeof block.text === 'string')
              const text = blocks.map((block: any) => visibleText(block.text, configuration, source)).join('')
              if (text && progress.some(update => update.kind === 'progress') && !shownMessages.has(source.message_id)) {
                if (source.message_id) shownMessages.add(source.message_id)
                if (reportAssistantText(configuration, pendingGuidanceReplies > 0, text, thread, source.message_id) === 'native_message')
                  pendingGuidanceReplies = Math.max(0, pendingGuidanceReplies - 1)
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
            if (content.length) session.event('native.tool', session.investigation_tools ? {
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
            if (result && !guidanceCount || offline && !initialized || value.is_error || value.subtype !== 'success') { fail('原生 CLI 未成功结束。'); return }
            session.activity?.('report')
            const output = value.structured_output ?? value.result
            const refused = 'Claude 原生权限策略拒绝了部分工具；被拒绝的操作未执行，请核对工具记录。'
            const denied = workerDelegationDenied || value.permission_denials?.length
            result = { output: denied
              ? configuration?.prompt_purpose === 'meeting' ? { text: refused, next: 'user', draft: '' }
                : configuration?.prompt_purpose === 'consultation' ? { state: 'blocked', reply: refused, evidence: [], read_scope: [], limitations: '存在未获批准的只读范围外工具请求，已阻止。' }
                : session.no_subagents ? { response: { title: '工具权限未获批准', reply: refused } } : { state: 'blocked', summary: refused } : output,
              thread_id: thread, turn_id: `${thread}:${value.uuid ?? value.num_turns ?? 1}`, ...(denied ? { native_output: false as const } : {}) }
            session.event('native.result', { thread_id: thread, usage: value.usage ?? null })
            if (!inputClosed) {
              inputClosed = true; observe?.(undefined)
              if (lease.managed && !guidanceCount && !requests && policyConfirmed) finish(0)
              else child.stdin.end()
            }
          } else if (event.type === 'control_request') {
            if (managed) { fail('只读调查不能临时申请其他工具。'); return }
            if (inputClosed || session.resumed_thread && !thread || event.session_id && event.session_id !== thread) { fail('Claude 权限请求不属于当前轮次。'); return }
            if (event.request?.subtype !== 'can_use_tool' || typeof event.request_id !== 'string') { fail('CLI 请求了未支持的交互协议。'); return }
            const request = event.request
            if (forbidden(request.tool_name ?? '')) {
              if (session.formal_worker) workerDelegationDenied = true
              child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id,
                response: { behavior: 'deny', message: prohibition + '。' } } }) + '\n'); return
            }
            if (session.no_subagents && request.tool_name === 'AskUserQuestion' && Array.isArray(request.input?.questions)) {
              const questions = request.input.questions.map((question: any, index: number) => ({ id: String(index), question: question.question,
                options: question.options, multi_select: question.multiSelect === true }))
              requests++
              void session.request('item/tool/requestUserInput', { questions }).then((answer: any) => {
                if (failure || signal.aborted || inputClosed) return
                const complete = questions.every((question: any) => answer?.answers?.[question.id]?.length)
                child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id,
                  response: complete ? { behavior: 'allow', updatedInput: { ...request.input,
                    answers: Object.fromEntries(questions.map((question: any) => [question.question, answer.answers[question.id].join(', ')])) } }
                    : { behavior: 'deny', message: '本次问题未获得用户答复。' } } }) + '\n')
              }, () => fail('CLI 用户答复已失效，未继续调用。')).finally(() => { requests-- })
              return
            }
            requests++
            void session.request('item/commandExecution/requestApproval', { tool: request.tool_name, arguments: request.input,
              reason: request.decision_reason, cwd: session.directory }).then((answer: any) => {
              if (failure || signal.aborted || inputClosed) return
              child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id,
                response: answer?.decision === 'accept' ? { behavior: 'allow', updatedInput: request.input } : { behavior: 'deny', message: '工作流权限请求未获批准。' } } }) + '\n')
            }, () => fail('CLI 权限答复失败，未执行待批准操作。')).finally(() => { requests-- })
          }
        } catch { fail('原生 CLI 返回无效结构化输出。') }
      })
      try {
        const content = input
        const images = attachmentImages(configuration?.attachments)
        signal.throwIfAborted()
        session.assertWork?.()
        session.submission?.('sending')
        child.stdin.write(`${JSON.stringify({ type: 'user', ...(session.resumed_thread ? { session_id: session.resumed_thread } : {}), message: { role: 'user', content: images.length
          ? [{ type: 'text', text: content }, ...images.map(file => ({ type: 'image', source: { type: 'base64', media_type: file.media_type, data: file.data } }))] : content } })}\n`)
        const code = await closed
        if (failure) throw failure
        if (code !== 0 || !result || !thread) throw new Error('原生 CLI 没有有效的成功回执。')
        delivery.confirm(thread)
        retain = !mcp && !signal.aborted && !requests && !guidanceCount && policyConfirmed && result.native_output !== false
        return result
      } finally {
        inputClosed = true
        guidance.close(); clearTimeout(timeout); signal.removeEventListener('abort', onAbort); conn.detach()
        try { observe?.(undefined) } finally { await lease.release(retain ? thread : undefined) }
      }
    } finally { mcp?.close(); if (!transferred) offline?.close() }
  }
}
markInvestigation(NativeCli.prototype.run)
