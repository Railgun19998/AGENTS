/** ACP keeps AGY permission requests interactive; headless stream-json soft-denies them. */
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { runtimeEnvironment } from '../../cluster/network.ts'
import { runtimeEntry } from '../../cluster/runtime-entry.ts'
import { agyTokens } from '../../cluster/token-usage.ts'
import type { ReasoningConfiguration } from '../../cluster/configuration-model.ts'
import type { ReasoningResult, SteeringAck } from './codex-reasoner.ts'
import { spawnEnvironment } from './environment-process.ts'
import { stopOwnedProcess, type NativeSession } from './native-session.ts'
import { attachmentImages, attachmentText, AttachmentError } from '../../cluster/attachments.ts'
import { agyChatGuard, delegationTool } from './single-agent.ts'
import { outputParser } from './visible-output.ts'
import { OutputFormat } from './output-format.ts'
class AgyRpcRejection extends Error {}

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

export async function agyNative(input: string, schema: Record<string, unknown>, signal: AbortSignal,
  configuration: ReasoningConfiguration | undefined, session: NativeSession,
  options: { binary?: string; prefix?: string[]; timeout_ms?: number; tool_free?: boolean }, observe?: Parameters<import('./codex-reasoner.ts').Reasoner['run']>[6]): Promise<ReasoningResult> {
  const mode = session.permission_mode ?? 'ask', full = mode === 'full'
  const nativeMode = session.read_only && !full ? 'plan' : mode === 'ask' ? 'default' : 'auto'
  const binary = session.environment?.kind === 'docker' ? 'agy' : options.binary || runtimeEntry('antigravity_cli', configuration?.runtime.path).path
  const guard = session.no_subagents && !options.tool_free ? await agyChatGuard(session, binary, options.prefix ?? [], configuration, signal) : undefined
  const inputDirs = [...new Set((session.read_paths ?? []).map(path => dirname(path)))].flatMap(path => ['--add-dir', path])
  const child = spawnEnvironment(binary, [...options.prefix ?? [], 'acp', ...guard ? ['--add-dir', guard] : [], ...inputDirs, ...full ? ['--dangerously-skip-permissions'] : ['--sandbox']],
    { cwd: session.directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: runtimeEnvironment(configuration?.proxy) }, session.environment)
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  const lines = createInterface({ input: child.stdout })
  let sequence = 0, bytes = 0, thread = session.resumed_thread ?? '', prompting = false, terminal = false, answer = '', messageId = ''
  const outputSource: { thread_id?: string; message_id?: string } = {}
  let visible = outputParser(configuration, outputSource)
  let failure: Error | undefined, denied = false, denialSummary = '', configOptions: any[] = []
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>()
  let acceptingGuidance = false, primaryPromptId = -1, guidanceCount = 0, acceptedGuidance = 0
  const guiding = new Set<Promise<SteeringAck>>()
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
      if (options.tool_free) {
        send({ id: message.id, result: { outcome: { outcome: 'cancelled' } } })
        fail('AGY 无工具推理请求了业务工具，已终止。'); return
      }
      const params = message.params
      if (!thread || params?.sessionId !== thread) { fail('原生会话编号不匹配。'); return }
      if (!prompting || !params.toolCall?.toolCallId || !Array.isArray(params.options)) { fail('原生 AGY 权限请求无效。'); return }
      if (permissions.has(message.id)) return
      permissions.add(message.id)
      const tool = { ...tools.get(params.toolCall.toolCallId), ...params.toolCall }
      const once = params.options.find((option: any) => option.kind === 'allow_once' && typeof option.optionId === 'string')
      const reject = params.options.find((option: any) => option.kind === 'reject_once' && typeof option.optionId === 'string')
      const respond = (accepted: boolean, reason = '宿主审批未批准本次操作。') => {
        if (terminal || signal.aborted) return
        denied ||= !accepted
        if (!accepted) {
          const operation = JSON.stringify({ tool: tool.name ?? tool.title ?? tool.kind, arguments: tool.rawInput ?? {}, locations: tool.locations ?? [] },
            (key, value) => /authorization|api.?key|password|secret|access.?token/i.test(key) ? '[redacted]' : value)
          denialSummary = `原因：${reason}\n操作：${operation.slice(0, 4000)}`
          record('permission.rejected', { native_request_id: String(message.id), tool_call_id: tool.toolCallId,
            tool: tool.name ?? tool.title ?? tool.kind, kind: tool.kind, arguments: tool.rawInput ?? {}, locations: tool.locations ?? [], reason })
        }
        const option = accepted ? once : reject
        send({ id: message.id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } })
      }
      if (!once) { respond(false, '运行时未提供单次允许选项，不能替换为永久授权；未发起人工审批。'); return }
      if (session.no_subagents && delegationTool(String(tool.name ?? tool.title ?? ''))) {
        respond(false, '当前会话禁止子 Agent 委派；未发起人工审批。'); return
      }
      if (session.read_only && !full && !['read', 'search', 'think', ...session.purpose === 'master_readonly' ? ['fetch'] : []].includes(tool.kind)) {
        respond(false, '已批准的执行范围为原生工具只读，此工具需要执行或修改能力；未发起人工审批。'); return
      }
      void Promise.resolve().then(() => session.request(tool.kind === 'edit' ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval',
        { tool: tool.title ?? tool.kind, kind: tool.kind, arguments: tool.rawInput ?? {}, locations: tool.locations ?? [],
          cwd: session.directory, native_request_id: String(message.id) })).then((value: any) => respond(value?.decision === 'accept'),
        () => fail('原生 AGY 权限答复已失效，未执行待批准操作。'))
      return
    }
    if (message.id !== undefined) {
      const request = pending.get(message.id)
      if (!request) return
      pending.delete(message.id)
      if (message.id === primaryPromptId) acceptingGuidance = false
      if (message.error) request.reject(new AgyRpcRejection(`原生 AGY 协议请求失败（${Number.isInteger(message.error.code) ? message.error.code : 'unknown'}）。`))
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
    if (options.tool_free && ['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) {
      fail('AGY 无工具推理返回了业务工具调用，已终止。'); return
    }
    if (update?.sessionUpdate === 'current_mode_update' && update.currentModeId !== nativeMode) {
      fail('原生 AGY 改变了已批准的权限模式，已停止调用。'); return
    }
    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      try {
        if (update.messageId && messageId && update.messageId !== messageId) { visible?.finish(); visible = outputParser(configuration, outputSource); answer = '' }
        outputSource.thread_id = thread; outputSource.message_id = update.messageId
        configuration?.on_runtime_text?.({ type: 'delta', thread_id: thread, message_id: update.messageId, text: update.content.text })
        visible?.push(update.content.text)
      } catch { fail('AGY 中间输出协议无效或无法保存，已停止调用。'); return }
      messageId = update.messageId ?? messageId
      answer += update.content.text
    } else if (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) {
      try { visible?.finish(); visible = outputParser(configuration, outputSource) } catch { fail('AGY 中间输出尚未完整结束。'); return }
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
    const prompt: any[] = [{ type: 'text', text:
      `${input}\n\n${configuration?.visible_output ? '中间答复使用已约定的独立emit_user_message动作帧；不要把动作帧拼入最终JSON。' : ''}最终只返回符合以下 JSON Schema 的 JSON 对象，不要 Markdown 围栏或额外文字。权限被拒绝时如实报告：\n${JSON.stringify(schema)}` },
      ...images.map(file => ({ type: 'image', mimeType: file.media_type, data: file.data }))]
    // AGY ACP accepts session/prompt during a running turn as steering, not a second turn.
    // https://antigravity.google/docs/ide/extensions/acp/#work-with-the-agent
    primaryPromptId = sequence + 1; acceptingGuidance = true
    const running = rpc('session/prompt', { sessionId: thread, prompt })
    observe?.({ thread_id: thread, turn_id: turnId, delivery: 'native', steer: async (text, attachments) => {
      if (!acceptingGuidance || terminal || signal.aborted) return { state: 'rejected', code: 'turn_ended', message: '原 AGY 轮次已结束，未发送。' }
      if (attachmentImages(attachments).length && init.agentCapabilities?.promptCapabilities?.image !== true)
        return { state: 'rejected', code: 'image_unsupported', message: 'AGY 当前会话不支持图片补充输入，未发送。' }
      if (++guidanceCount > 32) return { state: 'rejected', code: 'guidance_full', message: '当前轮次的引导已达上限，请等待结束。' }
      const confirmation: Promise<SteeringAck> = rpc('session/prompt', { sessionId: thread, prompt: [
        { type: 'text', text: attachmentText(text, attachments) },
        ...attachmentImages(attachments).map(file => ({ type: 'image', mimeType: file.media_type, data: file.data })),
      ] }).then(result => {
        if (result?.stopReason !== 'end_turn') return { state: 'unknown' as const, code: 'receipt_mismatch', message: 'AGY 未返回有效引导回执，结果未知；未自动重发。' }
        acceptedGuidance++
        return { state: 'delivered' as const, code: 'runtime_accepted', message: 'AGY 原活动轮次已接收引导；是否落实请查看后续结果。' }
      },
      error => error instanceof AgyRpcRejection
        ? { state: 'rejected' as const, code: 'runtime_rejected', message: 'AGY 拒绝了本次引导，未自动重发。' }
        : { state: 'unknown' as const, code: 'receipt_lost', message: 'AGY 引导回执丢失，结果未知；未自动重发。' })
      guiding.add(confirmation); void confirmation.finally(() => guiding.delete(confirmation))
      return { state: 'queued', code: 'native_prompt_sent', message: '引导已写入原 ACP 连接，等待运行时确认。', confirmation }
    } })
    const result = await running
    acceptingGuidance = false
    if (failure) throw failure
    if (result?.stopReason !== 'end_turn') throw new Error('原生 AGY 本轮未成功结束，未自动重试。')
    await Promise.all([...guiding])
    try { configuration?.on_token_usage?.({ id: turnId, kind: 'request', counts: agyTokens({
      total_tokens: result?.usage?.totalTokens, output_tokens: result?.usage?.outputTokens }) }) }
    catch { throw new Error('原生 AGY Token 用量无法保存，调用已停止。') }
    let output: unknown
    if (denied) {
      const summary = `AGY 原生工具权限请求未获批准；被拒绝的操作未执行。\n${denialSummary}\n请核对工具请求与记录；未自动重放。`
      output = session.no_subagents ? { response: { title: '工具权限未获批准', reply: summary } } : { state: 'blocked', summary }
    }
    else output = guidedOutput(visible?.finish() ?? answer, schema, acceptedGuidance)
    record('native.result', { thread_id: thread, usage: result.usage ?? null })
    if (failure) throw failure
    terminal = true
    return { output, thread_id: thread, turn_id: turnId }
  } finally {
    observe?.(undefined); acceptingGuidance = false
    terminal = true; clearTimeout(timeout); clearTimeout(startup); signal.removeEventListener('abort', onAbort)
    lines.close(); await stopOwnedProcess(child); await closed
  }
}
