/** ACP keeps AGY permission requests interactive; headless stream-json soft-denies them. */
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { runtimeEnvironment } from '../../cluster/network.ts'
import { runtimeEntry } from '../../cluster/runtime-entry.ts'
import { agyTokens } from '../../cluster/token-usage.ts'
import type { ReasoningConfiguration } from '../../cluster/configuration-model.ts'
import type { ReasoningResult } from './codex-reasoner.ts'
import { spawnEnvironment } from './environment-process.ts'
import { stopOwnedProcess, type NativeSession } from './native-session.ts'
import { attachmentImages, AttachmentError } from '../../cluster/attachments.ts'
import { agyChatGuard, delegationTool } from './single-agent.ts'

export async function agyNative(input: string, schema: Record<string, unknown>, signal: AbortSignal,
  configuration: ReasoningConfiguration | undefined, session: NativeSession,
  options: { binary?: string; prefix?: string[]; timeout_ms?: number }): Promise<ReasoningResult> {
  const mode = session.permission_mode ?? 'ask', full = mode === 'full'
  const nativeMode = session.read_only && !full ? 'plan' : mode === 'ask' ? 'default' : 'auto'
  const binary = session.environment?.kind === 'docker' ? 'agy' : options.binary || runtimeEntry('antigravity_cli', configuration?.runtime.path).path
  const guard = session.no_subagents ? await agyChatGuard(session, binary, options.prefix ?? [], configuration, signal) : undefined
  const child = spawnEnvironment(binary, [...options.prefix ?? [], 'acp', ...guard ? ['--add-dir', guard] : [], ...full ? ['--dangerously-skip-permissions'] : ['--sandbox']],
    { cwd: session.directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: runtimeEnvironment(configuration?.proxy) }, session.environment)
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  const lines = createInterface({ input: child.stdout })
  let sequence = 0, bytes = 0, thread = session.resumed_thread ?? '', prompting = false, terminal = false, answer = '', messageId = ''
  let failure: Error | undefined, denied = false, configOptions: any[] = []
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>()
  const permissions = new Set<string | number>(), tools = new Map<string, Record<string, any>>()
  const fail = (message: string) => {
    if (terminal) return
    terminal = true; failure = new Error(message)
    for (const request of pending.values()) request.reject(failure)
    pending.clear()
  }
  const send = (message: unknown) => {
    if (!terminal && !signal.aborted) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message as object }) + '\n',
      error => { if (error) fail('原生 AGY 输入连接断开。') })
  }
  const rpc = (method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => {
    if (terminal) { reject(failure ?? new Error('原生 AGY 会话已结束。')); return }
    const id = ++sequence
    pending.set(id, { resolve, reject }); send({ id, method, params })
  })
  const record = (type: string, data: Record<string, unknown>) => {
    try { session.event(type, data) } catch { fail('原生 AGY 事件保存失败，已停止调用。') }
  }
  lines.on('line', line => {
    if (terminal) return
    bytes += Buffer.byteLength(line)
    if (bytes > 32 * 1024 * 1024) { fail('原生 AGY 协议输出超过限制。'); return }
    let message: any
    try { message = JSON.parse(line) } catch { fail('原生 AGY 返回无效协议数据。'); return }
    if (!message || message.jsonrpc !== '2.0') { fail('原生 AGY 返回无效协议数据。'); return }
    if (message.id !== undefined && message.method) {
      if (message.method !== 'session/request_permission') {
        send({ id: message.id, error: { code: -32601, message: 'Unsupported client request' } })
        fail('原生 AGY 请求了未接入的客户端能力，未自动批准。'); return
      }
      const params = message.params
      if (!thread || params?.sessionId !== thread) { fail('原生会话编号不匹配。'); return }
      if (!prompting || !params.toolCall?.toolCallId || !Array.isArray(params.options)) { fail('原生 AGY 权限请求无效。'); return }
      if (permissions.has(message.id)) return
      permissions.add(message.id)
      const tool = { ...tools.get(params.toolCall.toolCallId), ...params.toolCall }
      const once = params.options.find((option: any) => option.kind === 'allow_once' && typeof option.optionId === 'string')
      const reject = params.options.find((option: any) => option.kind === 'reject_once' && typeof option.optionId === 'string')
      const respond = (accepted: boolean) => {
        if (terminal || signal.aborted) return
        denied ||= !accepted
        const option = accepted ? once : reject
        send({ id: message.id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } })
      }
      if (!once || session.no_subagents && delegationTool(String(tool.name ?? tool.title ?? ''))
        || session.read_only && !full && !['read', 'search', 'think'].includes(tool.kind)) { respond(false); return }
      void Promise.resolve().then(() => session.request(tool.kind === 'edit' ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval',
        { tool: tool.title ?? tool.kind, arguments: tool.rawInput ?? {}, locations: tool.locations ?? [],
          cwd: session.directory, native_request_id: String(message.id) })).then((value: any) => respond(value?.decision === 'accept'),
        () => fail('原生 AGY 权限答复已失效，未执行待批准操作。'))
      return
    }
    if (message.id !== undefined) {
      const request = pending.get(message.id)
      if (!request) return
      pending.delete(message.id)
      if (message.error) request.reject(new Error(`原生 AGY 协议请求失败（${Number.isInteger(message.error.code) ? message.error.code : 'unknown'}）。`))
      else request.resolve(message.result)
      return
    }
    if (message.method !== 'session/update') return
    if (!thread) return // New-session metadata may precede its acknowledgement.
    if (message.params?.sessionId !== thread) { fail('原生会话编号不匹配。'); return }
    const update = message.params.update
    if (update?.sessionUpdate === 'config_option_update') {
      configOptions = update.configOptions ?? []
      if (prompting && configOptions.some(item => item.id === 'mode' && item.currentValue !== nativeMode)) {
        fail('原生 AGY 改变了已批准的权限模式，已停止调用。'); return
      }
    }
    if (!prompting) return // Loading a session replays history; it is not this turn's answer.
    if (update?.sessionUpdate === 'current_mode_update' && update.currentModeId !== nativeMode) {
      fail('原生 AGY 改变了已批准的权限模式，已停止调用。'); return
    }
    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      if (update.messageId && messageId && update.messageId !== messageId) answer = ''
      messageId = update.messageId ?? messageId
      answer += update.content.text
    } else if (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) {
      tools.set(update.toolCallId, { ...tools.get(update.toolCallId), ...update })
      answer = ''; messageId = ''
      record('native.tool', update)
    }
  })
  const onAbort = () => fail('原生调用已取消。')
  signal.addEventListener('abort', onAbort, { once: true })
  const timeout = setTimeout(() => fail('原生 AGY 调用超时，未自动重试。'), options.timeout_ms ?? 30 * 60000)
  const startup = setTimeout(() => fail('原生 AGY 启动超时，未发送工作项目标。'), Math.min(options.timeout_ms ?? 30000, 30000))
  child.on('error', () => fail('原生 AGY 无法启动，请检查路径与登录。'))
  child.on('close', () => { if (!terminal) fail('原生 AGY 子进程提前退出，未自动重试。') })
  child.stdin.on('error', () => fail('原生 AGY 输入连接断开。'))
  child.stderr.resume() // Never copy credentials or raw host diagnostics into task history.
  if (signal.aborted) onAbort()
  try {
    const init = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agents-native', version: '1' } })
    if (init?.protocolVersion !== 1) throw new Error('原生 AGY 不支持所需 ACP 协议，未发送工作项目标。')
    const images = attachmentImages(configuration?.attachments)
    if (images.length && init.agentCapabilities?.promptCapabilities?.image !== true)
      throw new AttachmentError('AGY 当前 ACP 接口未声明支持图片，未发送图片或将其视为已识图。')
    if (session.resumed_thread && !init.agentCapabilities?.loadSession) throw new Error('原生 AGY 不支持恢复原会话，未创建替代会话。')
    const setup = await rpc(session.resumed_thread ? 'session/load' : 'session/new', { cwd: session.environment?.kind === 'docker'
      ? session.environment.directory : session.directory, mcpServers: [], ...session.resumed_thread ? { sessionId: session.resumed_thread } : {} })
    if (session.resumed_thread && setup?.sessionId && setup.sessionId !== thread) throw new Error('原生会话编号不匹配。')
    if (!session.resumed_thread) thread = setup?.sessionId
    if (typeof thread !== 'string' || !thread) throw new Error('原生 AGY 未返回有效会话编号。')
    record('session.started', { thread_id: thread })
    if (failure) throw failure
    configOptions = setup?.configOptions ?? configOptions
    if (!setup?.modes?.availableModes?.some((item: any) => item.id === nativeMode)) throw new Error('原生 AGY 未提供所选工作流权限模式，未降级或扩大权限。')
    await rpc('session/set_mode', { sessionId: thread, modeId: nativeMode })
    record('session.permissions', { mode, native_mode: nativeMode })
    const model = configuration?.agent.model || configuration?.runtime.model
    if (model) await rpc('session/set_model', { sessionId: thread, modelId: model })
    const effort = configuration?.agent.reasoning_effort
    if (effort) {
      if (!configOptions.some(item => item.id === 'thought_level')) throw new Error('原生 AGY 未提供所选思考强度能力。')
      const changed = await rpc('session/set_config_option', { sessionId: thread, configId: 'thought_level', value: effort })
      if (!changed?.configOptions?.some((item: any) => item.id === 'thought_level' && item.currentValue === effort)) throw new Error('原生 AGY 未确认所选思考强度。')
    }
    if (failure) throw failure
    clearTimeout(startup); prompting = true
    const turnId = `${thread}:${randomUUID()}`
    const result = await rpc('session/prompt', { sessionId: thread, prompt: [{ type: 'text', text:
      `${input}\n\n最终只返回符合以下 JSON Schema 的 JSON 对象，不要 Markdown 围栏或额外文字。权限被拒绝时如实报告：\n${JSON.stringify(schema)}` },
      ...images.map(file => ({ type: 'image', mimeType: file.media_type, data: file.data }))] })
    try { configuration?.on_token_usage?.({ id: turnId, kind: 'request', counts: agyTokens({
      total_tokens: result?.usage?.totalTokens, output_tokens: result?.usage?.outputTokens }) }) }
    catch { throw new Error('原生 AGY Token 用量无法保存，调用已停止。') }
    if (failure) throw failure
    if (result?.stopReason !== 'end_turn') throw new Error('原生 AGY 本轮未成功结束，未自动重试。')
    let output: unknown
    if (denied) {
      const summary = 'AGY 原生工具权限请求未获批准；被拒绝的操作未执行。请核对工具请求与记录；未自动重放。'
      output = session.no_subagents ? { response: { title: '工具权限未获批准', reply: summary } } : { state: 'blocked', summary }
    }
    else try { output = JSON.parse(answer) } catch { throw new Error('原生 AGY 最终报告未返回有效 JSON；未自动重放已执行工具。') }
    record('native.result', { thread_id: thread, usage: result.usage ?? null })
    if (failure) throw failure
    terminal = true
    return { output, thread_id: thread, turn_id: turnId }
  } finally {
    terminal = true; clearTimeout(timeout); clearTimeout(startup); signal.removeEventListener('abort', onAbort)
    lines.close(); await stopOwnedProcess(child); await closed
  }
}
