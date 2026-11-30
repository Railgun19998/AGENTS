/** Native tool loops follow the owner's frozen workflow permission mode. */
import { spawnEnvironment } from './environment-process.ts'
import { createInterface } from 'node:readline'
import type { AgentRole } from '../../cluster/model.ts'
import type { ReasoningConfiguration } from '../../cluster/configuration-model.ts'
import { runtimeEnvironment } from '../../cluster/network.ts'
import { runtimeEntry } from '../../cluster/runtime-entry.ts'
import { type Reasoner, type ReasoningResult } from './codex-reasoner.ts'
import { COMMUNICATION_INSTRUCTIONS, roleInstructions } from '../../cluster/agent-defaults.ts'
import { EXECUTION_INSTRUCTIONS, stopOwnedProcess, type NativeSession } from './native-session.ts'
import { attachmentImages, attachmentText } from '../../cluster/attachments.ts'
import { cliTokenReporter } from '../../cluster/token-usage.ts'
import { claudeOfflineEnvironment, claudeOfflinePolicy } from './claude-offline.ts'
import { agyNative } from './agy-native.ts'
import { SINGLE_AGENT_INSTRUCTIONS, CLAUDE_DELEGATION_TOOLS, delegationTool } from './single-agent.ts'

/** Streams the official CLI's own tools and retains its permission decisions and session identity. */
export class NativeCli implements Reasoner {
  constructor(private readonly runtime: 'claude_cli' | 'antigravity_cli',
    private readonly options: { binary?: string; prefix?: string[]; timeout_ms?: number } = {}) {}
  async run(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal,
    configuration?: ReasoningConfiguration, session?: NativeSession): Promise<ReasoningResult> {
    if (!session || signal.aborted) throw new Error('原生执行会话未授权或已取消。')
    const agy = this.runtime === 'antigravity_cli', model = configuration?.agent.model || configuration?.runtime.model
    const mode = session.permission_mode ?? 'ask', full = mode === 'full'
    const offline = !agy && !full && !session.network_access && session.environment?.kind !== 'docker' ? claudeOfflinePolicy(session) : undefined
    input = attachmentText(input, configuration?.attachments)
    const agent = configuration?.agent
    const instructions = [EXECUTION_INSTRUCTIONS, `本次身份：${role}`, agent?.agent_md,
      ...agent?.skills.map(item => `Skill: ${item.name}\n${item.content}`) ?? [], ...agent?.prompts.map(item => `Prompt: ${item.name}\n${item.content}`) ?? [],
      roleInstructions(role, agent?.description), COMMUNICATION_INSTRUCTIONS, offline?.instructions,
      session.no_subagents ? SINGLE_AGENT_INSTRUCTIONS : '', configuration?.context_protocol].filter(Boolean).join('\n\n')
    if (agy) return agyNative(`${instructions}\n\n${input}`, schema, signal, configuration, session, this.options)
    const reportUsage = cliTokenReporter(configuration, 'claude')
    const args = ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--json-schema', JSON.stringify(schema),
        ...offline ? offline.args : ['--permission-mode', full ? 'bypassPermissions' : session.read_only ? 'plan' : mode === 'auto' ? 'auto' : 'default',
          ...full ? ['--dangerously-skip-permissions'] : session.permission_mode ? ['--permission-prompt-tool', 'stdio'] : []],
        '--append-system-prompt', instructions, ...session.resumed_thread ? ['--resume', session.resumed_thread] : []]
    if (session.no_subagents) args.push('--disallowedTools', ...CLAUDE_DELEGATION_TOOLS)
    if (model) args.push('--model', model)
    if (agent?.reasoning_effort) args.push('--effort', agent.reasoning_effort)
    const binary = session.environment?.kind === 'docker' ? 'claude' : this.options.binary || runtimeEntry(this.runtime, configuration?.runtime.path).path
    const environment = runtimeEnvironment(configuration?.proxy)
    const child = spawnEnvironment(binary, [...this.options.prefix ?? [], ...args],
      { cwd: session.directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: offline ? claudeOfflineEnvironment(environment) : environment }, session.environment)
    const closed = new Promise<number | null>(resolve => child.once('close', resolve))
    const lines = createInterface({ input: child.stdout })
    let result: ReasoningResult | undefined, failure: Error | undefined, bytes = 0, thread = '', initialized = false, stopping: Promise<void> | undefined
    const fail = (message: string) => { failure ??= new Error(message); stopping ??= stopOwnedProcess(child) }
    const onAbort = () => fail('原生调用已取消。')
    signal.addEventListener('abort', onAbort, { once: true }); if (signal.aborted) onAbort()
    const timeout = setTimeout(() => fail('原生调用超时，未自动重试。'), this.options.timeout_ms ?? 30 * 60_000)
    child.once('error', () => { failure = new Error('原生 CLI 无法启动，请检查路径与登录。') })
    child.stdin.on('error', () => fail('原生 CLI 输入连接断开。'))
    child.stderr.resume()
    lines.on('line', line => {
      if (failure) return
      bytes += Buffer.byteLength(line)
      if (bytes > 32 * 1024 * 1024) { fail('原生协议输出超过限制。'); return }
      try {
        const event = JSON.parse(line)
        if (session.no_subagents && event.type === 'assistant' && event.message?.content?.some((block: { type?: string; name?: string }) =>
          block.type === 'tool_use' && delegationTool(block.name ?? ''))) { fail('普通对话禁止子 Agent，已停止调用。'); return }
        if (!offline && session.permission_mode && event.type === 'system' && event.subtype === 'init') {
          const expected = full ? 'bypassPermissions' : session.read_only ? 'plan' : mode === 'auto' ? 'auto' : 'default'
          if (event.permissionMode !== expected) { fail('Claude 未接受所选工作流权限档位，未降级或扩大权限。'); return }
          session.event('session.permissions', { mode, native_mode: expected })
        }
        if (offline && event.type === 'system' && event.subtype === 'init') {
          if (initialized || event.permissionMode !== 'dontAsk' || !Array.isArray(event.tools)
            || event.tools.some((tool: unknown) => typeof tool !== 'string' || ![...offline.tools, 'StructuredOutput'].includes(tool))
            || !event.tools.includes('Read') || !Array.isArray(event.mcp_servers) || event.mcp_servers.length) {
            fail('Claude 未接受工具禁网策略，未执行工作项。'); return
          }
          initialized = true
          session.event('session.tool_policy', { network_access: false, commands: false, tools: offline.tools, read_only: session.read_only })
        }
        if (offline && event.type === 'assistant' && (!initialized || event.message?.content?.some((block: { type?: string; name?: string }) =>
          block.type === 'tool_use' && ![...offline.tools, 'StructuredOutput'].includes(block.name ?? '')))) {
          fail('Claude 返回了禁网范围外的工具调用，已终止。'); return
        }
        const sessionId = event.session_id
        if (sessionId) {
          if (thread && thread !== sessionId) { fail('原生会话编号不匹配。'); return }
          if (!thread) { thread = sessionId; session.event('session.started', { thread_id: thread }) }
        }
        if (['assistant', 'user', 'system'].includes(event.type)) {
          if (event.type === 'assistant' && event.message?.usage && event.message?.id) reportUsage(event.message.usage, event.message.id)
          session.event('native.tool', event)
        }
        else if (event.type === 'result') {
          const value = event
          reportUsage(value?.usage)
          if (result || offline && !initialized || value.is_error || value.subtype !== 'success') { fail('原生 CLI 未成功结束。'); return }
          const output = value.structured_output ?? JSON.parse(value.result)
          const refused = 'Claude 原生权限策略拒绝了部分工具；被拒绝的操作未执行，请核对工具记录。'
          result = { output: value.permission_denials?.length ? session.no_subagents
            ? { response: { title: '工具权限未获批准', reply: refused } } : { state: 'blocked', summary: refused } : output,
            thread_id: thread, turn_id: `${thread}:${value.uuid ?? value.num_turns ?? 1}` }
          session.event('native.result', { thread_id: thread, usage: value.usage ?? null })
          child.stdin.end()
        } else if (event.type === 'control_request') {
          if (event.request?.subtype !== 'can_use_tool' || typeof event.request_id !== 'string') { fail('CLI 请求了未支持的交互协议。'); return }
          const request = event.request
          if (session.no_subagents && delegationTool(request.tool_name ?? '')) {
            child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id,
              response: { behavior: 'deny', message: '普通对话禁止子 Agent。' } } }) + '\n'); return
          }
          if (session.no_subagents && request.tool_name === 'AskUserQuestion' && Array.isArray(request.input?.questions)) {
            const questions = request.input.questions.map((question: any, index: number) => ({ id: String(index), question: question.question,
              options: question.options, multi_select: question.multiSelect === true }))
            void session.request('item/tool/requestUserInput', { questions }).then((answer: any) => {
              if (failure || signal.aborted) return
              const complete = questions.every((question: any) => answer?.answers?.[question.id]?.length)
              child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id,
                response: complete ? { behavior: 'allow', updatedInput: { ...request.input,
                  answers: Object.fromEntries(questions.map((question: any) => [question.question, answer.answers[question.id].join(', ')])) } }
                  : { behavior: 'deny', message: '本次问题未获得用户答复。' } } }) + '\n')
            }, () => fail('CLI 用户答复已失效，未继续调用。'))
            return
          }
          void session.request('item/commandExecution/requestApproval', { tool: request.tool_name, arguments: request.input,
            reason: request.decision_reason, cwd: session.directory }).then((answer: any) => {
            if (failure || signal.aborted) return
            child.stdin.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: event.request_id,
              response: answer?.decision === 'accept' ? { behavior: 'allow', updatedInput: request.input } : { behavior: 'deny', message: '工作流权限请求未获批准。' } } }) + '\n')
          }, () => fail('CLI 权限答复失败，未执行待批准操作。'))
        }
      } catch { fail('原生 CLI 返回无效结构化输出。') }
    })
    const content = input
    const images = attachmentImages(configuration?.attachments)
    child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: images.length
      ? [{ type: 'text', text: content }, ...images.map(file => ({ type: 'image', source: { type: 'base64', media_type: file.media_type, data: file.data } }))] : content } })}\n`)
    try {
      const code = await closed
      if (failure) throw failure
      if (code !== 0 || !result || !thread) throw new Error('原生 CLI 没有有效的成功回执。')
      return result
    } finally { clearTimeout(timeout); signal.removeEventListener('abort', onAbort); lines.close(); await (stopping ?? stopOwnedProcess(child)); offline?.close() }
  }
}
