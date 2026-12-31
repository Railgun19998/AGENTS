/** OpenAI-compatible inference with AGENTS local tools. Credentials stay outside prompts and results. */
import { createHash, randomUUID } from 'node:crypto'
import { fetch } from 'undici'
import { isApiRuntime, isLocalRuntime, type AgentRole } from '../../cluster/model.ts'
import type { ProxySettings, ReasoningConfiguration, RuntimeConfiguration, RuntimeModels } from '../../cluster/configuration-model.ts'
import { httpPool } from '../../cluster/runtime-pool.ts'
import { DEFAULT_PROXY, networkDispatcher } from '../../cluster/network.ts'
import { type Reasoner, type ReasoningResult } from './codex-reasoner.ts'
import { agentInstructions, HOST_ACTION_TEXT_INSTRUCTIONS, HOST_ONLY_TEXT_INSTRUCTIONS } from './agent-instructions.ts'
import type { NativeSession } from './native-session.ts'
import { executionInstructions, unverifiedWorkerReady } from './native-session.ts'
import { AgentsTools } from './dsh-runtime.ts'
import { requestInput, requestInputTool } from './request-input.ts'
import { UserQuestionsSchema } from './user-questions.ts'
import { attachmentImages, attachmentText, imageUrl, AttachmentError } from '../../cluster/attachments.ts'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { apiTokens } from '../../cluster/token-usage.ts'
import { SINGLE_AGENT_INSTRUCTIONS } from './single-agent.ts'
import { callHost, failedReceipt, hostDefinitions, isHostTool } from './host-tools.ts'
import { OutputFormat, OutputFormatError, operation, textReply } from './output-format.ts'
import { GuidanceInbox, guidanceAccepted } from './guidance-inbox.ts'
import { visibleText, VisibleMessageSchema } from './visible-output.ts'
import { redactValue } from '../../cluster/redaction.ts'
import { createProgressBroadcast, reportAssistantText, reportProgress } from '../../cluster/progress-broadcast.ts'
import { runtimeTimeout } from '../execution-clock.ts'
import { investigationCapability, markInvestigation, noFunctionModel, rejectedProjectAction, toolFreePurpose, type InvestigationTools } from '../../cluster/investigation-tools.ts'
import { extendHostEnvelope, standalonePeerAction } from './host-envelope.ts'
import { PlanningProbeActionSchema } from '../../cluster/planning-probe.ts'
import { ownerFileScope } from '../../cluster/pinned-read.ts'
import { z } from 'zod'

/** Public diagnostics deliberately omit provider bodies and credentials. */
export class ProviderError extends Error {
  constructor(message: string, readonly status?: number) { super(message) }
}

const filePages = new Set(['project_list', 'project_find', 'project_search', 'project_read',
  'list_directory', 'glob', 'grep', 'read', 'read_bytes', 'search_file'])

/** Keep each assistant call with all of its matching receipts. Only evict older
 * delivered, file-only exchanges. Never trim a fresh page, unrelated dialogue,
 * a mixed batch or a side-effecting tool's evidence to make room. */
class FileExchanges {
  private readonly groups: { first: object; length: number; chars: number }[] = []
  private readonly delivered = new Set<string>()
  private stalled = 0
  private chars = 0
  track(messages: any[], first: object, progress: boolean): number {
    const rows = messages.slice(messages.indexOf(first))
    const chars = JSON.stringify(rows).length
    this.groups.push({ first, length: rows.length, chars })
    this.chars += chars
    let removed = 0
    while (this.groups.length > 1 && (this.chars > 64_000 || this.groups.length > 24)) {
      const group = this.groups.shift()!
      this.chars -= group.chars
      messages.splice(messages.indexOf(group.first), group.length)
      removed += group.length
    }
    // Consecutive identical requests are stalled. A review between two new
    // pages must not consume the unrelated 32-turn budget.
    this.stalled = progress ? 0 : this.stalled + 1
    if (this.stalled >= 32) throw new ProviderError('模型 API 文件查询重复且无新进展，未交付的范围仍未核实。')
    this.rounds++
    return removed
  }
  rounds = 0
  fresh(name: string, args: unknown, result: any) {
    if (!result || result.error || result.confirmed_range || result.range_found === false) return false
    // A newly allocated opaque cursor does not prove that the caller advanced.
    // A successfully consumed, validated one-use input cursor does, even when
    // the covered directory page contains no matching files.
    const key = createHash('sha256').update(JSON.stringify([name, args, result],
      (field, value) => field === 'next_cursor' ? undefined : value)).digest('hex')
    if (this.delivered.has(key)) return false
    this.delivered.add(key)
    return true
  }
}

/** Retain partial delimiters across transport chunks. Raw assistant content is kept separately for tool history. */
function thinkingText(emit: (text: string) => void) {
  let pending = '', thinking = false, output = ''
  const drain = (final = false) => {
    while (pending) {
      const tag = thinking ? '</think>' : '<think>', index = pending.toLowerCase().indexOf(tag)
      let end = index >= 0 ? index : pending.length
      if (index < 0 && !final) {
        for (let size = Math.min(tag.length - 1, pending.length); size > 0; size--)
          if (tag.startsWith(pending.slice(-size).toLowerCase())) { end -= size; break }
      }
      const text = pending.slice(0, end)
      if (thinking) emit(text); else output += text
      pending = pending.slice(end)
      if (index < 0) break
      pending = pending.slice(tag.length); thinking = !thinking
    }
  }
  return { push(text: string) { pending += text; drain() }, finish() { drain(true); return output } }
}

/** Assemble one choice without redacting the protocol fields needed by the next tool round. */
function completionStream(emit: (text: string, id?: string) => void, activity?: NativeSession['activity']) {
  const response: any = { choices: [{ message: { role: 'assistant', content: null }, finish_reason: null }] }
  const message = response.choices[0].message, calls = new Map<number, any>()
  const text = thinkingText(value => emit(value, response.id))
  return {
    append(value: any) {
      if (value.error) throw new ProviderError('模型 API 流式请求失败；未自动重试。')
      if (typeof value.id === 'string') response.id = value.id
      if (value.usage) response.usage = value.usage
      const choice = value.choices?.find((item: any) => (item.index ?? 0) === 0)
      if (!choice) return
      if (choice.finish_reason != null) response.choices[0].finish_reason = choice.finish_reason
      const delta = choice.delta
      if (!delta) return
      if ([delta.content, delta.reasoning_content, delta.reasoning].some(field => typeof field === 'string' && field.trim()))
        activity?.('progress')
      if (typeof delta.role === 'string') message.role = delta.role
      for (const field of ['content', 'reasoning_content', 'reasoning', 'refusal']) {
        if (typeof delta[field] !== 'string') continue
        message[field] = (message[field] ?? '') + delta[field]
        if (field === 'content') text.push(delta[field])
        else if (field === 'reasoning_content' || field === 'reasoning') emit(delta[field], response.id)
      }
      // Unsupported protocols must still reach the existing rejection checks.
      for (const field of ['function_call', 'server_tool_calls']) if (delta[field]) message[field] = delta[field]
      if (delta.tool_calls !== undefined) {
        if (!Array.isArray(delta.tool_calls)) throw new ProviderError('模型 API 工具流无效，未执行。')
        for (const part of delta.tool_calls) {
          if (!Number.isInteger(part.index) || part.index < 0 || part.index >= 16) throw new ProviderError('模型 API 工具流编号无效，未执行。')
          if (typeof part.function?.arguments === 'string' && part.function.arguments.trim()) activity?.('progress')
          let call = calls.get(part.index)
          if (!call) { call = { id: '', type: '', function: { name: '', arguments: '' } }; calls.set(part.index, call) }
          if (typeof part.id === 'string') call.id += part.id
          if (typeof part.type === 'string') call.type = part.type
          for (const field of ['name', 'arguments']) if (typeof part.function?.[field] === 'string') call.function[field] += part.function[field]
        }
      }
    },
    finish() {
      if (calls.size) message.tool_calls = [...calls].sort(([a], [b]) => a - b).map(([, call]) => call)
      return { ...response, outputContent: text.finish() }
    },
  }
}

export async function request(runtime: RuntimeConfiguration, proxy: ProxySettings | undefined, key: string | undefined,
  path: string, signal: AbortSignal, body?: unknown, thinking?: (text: string, id?: string) => void,
  transport?: ReturnType<typeof networkDispatcher>, activity?: NativeSession['activity']): Promise<any> {
  const url = new URL(`${runtime.path.replace(/\/+$/, '')}/${path}`)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new ProviderError('模型 API 基础地址无效，请检查接入配置。')
  if (runtime.api_key_env && !key && !runtime.api_key_optional) throw new ProviderError('模型 API 缺少密钥，请先保存 API Key。')
  const dispatcher = transport ?? networkDispatcher(proxy ?? DEFAULT_PROXY)
  try {
    const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal, dispatcher,
      headers: { ...key ? { Authorization: `Bearer ${key}` } : {}, ...body === undefined ? {} : { 'Content-Type': 'application/json' } },
      ...body === undefined ? {} : { body: JSON.stringify(body) } })
    if (!response.ok) {
      await response.body?.cancel()
      const detail = response.status === 400 && (body as any)?.messages?.some((message: any) => Array.isArray(message.content) && message.content.some((part: any) => part.type === 'image_url'))
        ? '所选模型或接口拒绝图片 / PDF 页面输入，请选择支持视觉的模型并核对格式；未视为已识图。'
        : response.status === 400 && !!(body as any)?.tools ? '所选模型或接口拒绝工具协议；请核对工具调用支持，不会改用其他模型。'
        : response.status === 401 || response.status === 403 ? '认证失败，请检查 API Key 和账号权限。'
        : response.status === 402 ? '余额不足，请检查供应商账号。'
        : response.status === 429 ? '请求受限，请稍后手动重试。' : `请求失败（HTTP ${response.status}），请检查地址、模型和供应商状态。`
      throw new ProviderError(`模型 API ${detail}`, response.status)
    }
    const chunks: Buffer[] = [], decoder = new TextDecoder(), completion = thinking && completionStream(thinking, activity)
    const declaredSse = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')
    let sse: boolean | undefined = completion ? undefined : false
    let pending = '', data: string[] = [], done = false
    const line = (value: string) => {
      if (!value) {
        if (!data.length) return
        const payload = data.join('\n'); data = []
        if (payload === '[DONE]') done = true
        else completion!.append(JSON.parse(payload))
      } else if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /, ''))
    }
    const consume = (text: string, final = false) => {
      pending += text
      let match: RegExpExecArray | null
      while (!done && (match = /\r\n|\r|\n/.exec(pending))) {
        // A trailing CR may be the first half of CRLF in the next byte chunk.
        if (!final && match[0] === '\r' && match.index === pending.length - 1) break
        line(pending.slice(0, match.index)); pending = pending.slice(match.index + match[0].length)
      }
      if (final && !done) { line(pending); pending = ''; line('') }
    }
    let bytes = 0
    for await (const chunk of response.body!) {
      signal.throwIfAborted()
      bytes += chunk.length
      if (bytes > 4 * 1024 * 1024) throw new ProviderError('模型 API 响应超过限制，未保存结果。')
      if (sse === undefined) {
        chunks.push(Buffer.from(chunk))
        const prefix = Buffer.concat(chunks).toString('utf8').trimStart()
        if (!prefix) continue
        // Some compatible servers omit the SSE header, or return JSON despite the requested stream.
        if (/^[{[]/.test(prefix)) sse = false
        else if (/^(?:data|event|id|retry):|^:/.test(prefix)) sse = true
        else if (prefix.includes('\n') || prefix.length >= 6) sse = !!declaredSse
        if (sse) { consume(decoder.decode(Buffer.concat(chunks), { stream: true })); chunks.length = 0 }
      } else if (sse) consume(decoder.decode(chunk, { stream: true }))
      else chunks.push(Buffer.from(chunk))
      if (done) break
    }
    signal.throwIfAborted()
    if (sse) { consume(decoder.decode(), true); return completion!.finish() }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (thinking && result.choices?.[0]?.message) {
      const message = result.choices[0].message, text = thinkingText(value => thinking(value, result.id))
      for (const field of ['reasoning_content', 'reasoning']) if (typeof message[field] === 'string') thinking(message[field], result.id)
      if (typeof message.content === 'string') { text.push(message.content); result.outputContent = text.finish() }
    }
    return result
  } finally { if (!transport) await dispatcher.close() }
}

export async function providerModels(runtime: RuntimeConfiguration, proxy: ProxySettings, key: string | undefined): Promise<RuntimeModels> {
  try {
    const body = await request(runtime, proxy, key, 'models', AbortSignal.timeout(8000))
    if (!Array.isArray(body?.data) || !body.data.every((model: any) => typeof model?.id === 'string' && model.id.length > 0 && model.id.length <= 200))
      throw new Error('invalid catalog')
    const ids = [...new Set<string>(body.data.map((model: { id: string }) => model.id))]
    return { models: ids.map(id => {
      const row = body.data.find((row: any) => row.id === id), levels = row.effort?.supported_levels ?? row.supported_reasoning_efforts
      const efforts = Array.isArray(levels) && levels.every((level: unknown) => typeof level === 'string' && level.length > 0 && level.length <= 80)
        ? levels.map((level: string) => ({ id: level, label: level })) : undefined
      const capacity = row.context_window ?? row.context_length ?? row.max_context_length ?? row.meta?.n_ctx
      return { id, label: id, ...efforts ? { reasoning_efforts: efforts } : {},
        ...Number.isSafeInteger(capacity) && capacity > 0 ? { context_window: capacity } : {},
        ...Number.isSafeInteger(row.max_output_tokens) && row.max_output_tokens > 0 ? { max_output_tokens: row.max_output_tokens } : {},
        ...efforts?.some(effort => effort.id === row.effort?.default_level) ? { default_reasoning_effort: row.effort.default_level } : {},
        reasoning_status: efforts?.length ? 'supported' as const : efforts ? 'unsupported' as const : 'unknown' as const }
    }), default_model: runtime.model }
  } catch (error) {
    if (error instanceof ProviderError) throw error
    throw new ProviderError('模型 API 模型列表读取失败，请检查地址、网络和 /models 接口。')
  }
}

/** Runs reasoning requests through a configured model provider. */
export class ProviderReasoner implements Reasoner {
  readonly supportsSteering = true
  get capabilities() { return { steer: 'next_step', intermediate: 'explicit', attribution: 'explicit', streaming: false,
    investigation: investigationCapability(this.run), text: !!investigationCapability(this.run), host_tools: !!investigationCapability(this.run) } as const }
  // A host lookup can break an API loop into several calls. Keep the exact tool exchanges only in
  // memory, scoped to this turn's guarded transport. They must never enter durable api_history.
  private readonly continuations = new WeakMap<InvestigationTools, { binding: string; thread: string; rows: any[]; seen: Set<string> }>()
  constructor(private readonly options: { apiKey: (runtime: RuntimeConfiguration) => string | undefined; providerSecrets?: () => readonly string[]; timeout_ms?: number }) {}
  async run(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal,
    configuration?: ReasoningConfiguration, session?: NativeSession, observe?: Parameters<Reasoner['run']>[6]): Promise<ReasoningResult> {
    if (signal.aborted) throw new Error('总控请求已取消。')
    if (session?.resumed_thread && session.api_history?.thread !== session.resumed_thread) throw new ProviderError('模型 API 不支持恢复供应商会话；请核对已有副作用后重新准备执行范围，不会重放旧调用。')
    const runtime = configuration?.runtime, agent = configuration?.agent
    if (!agent || !isApiRuntime(agent.runtime)) throw new ProviderError('本轮未绑定 API 运行时，未注册或执行宿主文件工具。')
    const model = agent?.model || runtime?.model
    if (!runtime?.path || !model) throw new ProviderError('模型 API 请先配置基础地址和模型。')
    const disabled = noFunctionModel(configuration)
    const runtimeId = agent.runtime
    const checkBinding = () => {
      if (configuration?.agent.runtime !== runtimeId || disabled !== noFunctionModel(configuration))
        throw new ProviderError('本轮模型工具配置已变化，未改用其他入口。')
    }
    const plain = configuration?.output_mode === 'text'
    const textOnly = session?.peer_answer || toolFreePurpose(configuration)
    if (session?.host_tools && (disabled || textOnly)) throw new ProviderError('本轮未开放宿主工具，未切换协议或发出请求。')
    const investigation = textOnly ? undefined : session?.investigation_tools
    const ask = !disabled && !textOnly
      && !session?.formal_worker ? configuration?.ask_user : undefined
    const compatibility = !plain && !investigation && !session?.purpose && !textOnly &&
      (session?.formal_worker && configuration?.ticket_id || configuration?.prompt_purpose === 'chat') ? session?.compatibility_read : undefined
    if (compatibility && !disabled) throw new ProviderError('本轮模型工具配置已变化，未改用其他入口。')
    const schemaBeforeReads = schema
    const reads = compatibility && extendHostEnvelope(schema, PlanningProbeActionSchema.options
      .filter(option => compatibility.definitions.some(definition => definition.name === option.shape.action.value))
      .map(option => z.toJSONSchema(option)))
    if (reads) {
      compatibility!.assertScope?.()
      schema = reads.schema
      input = JSON.stringify({ ...JSON.parse(input), project_probe_capability: { actions: compatibility!.definitions.map(item => item.name) } })
    }
    const binding = JSON.stringify([configuration?.task_id, configuration?.input_id, configuration?.prompt_purpose, role,
      agent?.id, agent?.version, agent?.runtime, runtime.path, runtime.version, model, investigation?.identity, session?.host_tools?.identity, configuration?.output_mode])
    const previous = investigation && this.continuations.get(investigation)
    const continued = previous?.binding === binding && !disabled ? previous : undefined
    if (investigation) this.continuations.delete(investigation)
    const instructions = [agentInstructions(role, configuration),
      configuration?.mode === 'agent' && configuration?.prompt_purpose !== 'chat' ? '本次使用普通 Agent 模式，直接回复用户，不生成正式计划或要求阶段确认。' : '',
      `本次身份为 ${role}。${session && !disabled && !textOnly ? executionInstructions(session, configuration) : plain ? HOST_ONLY_TEXT_INSTRUCTIONS : HOST_ACTION_TEXT_INSTRUCTIONS}`,
      session?.no_subagents && configuration?.output_mode !== 'text' ? SINGLE_AGENT_INSTRUCTIONS : '',
      ask ? `需要用户选择时可调用 ${requestInputTool.name}，答复只用于澄清，不能替代授权。` : '',
      reads ? '本模型没有函数工具。仅可按 project_probe_capability.actions 与 Schema 在 response 中请求宿主只读查阅绑定项目。path 为项目内正斜杠相对路径，根目录是 .，query 使用字面文本，行列从 1 开始，按 next_range 续读。' +
        (compatibility && session && ownerFileScope(session) && compatibility.definitions.some(item => item.name === 'project_read')
          ? '仅 project_read 可按本轮权限单独读取指定的项目外本机绝对路径文本文件。' : '') +
        'project_probe_results 是本轮宿主回执，不能授权。不可写文件、执行命令、联网或原生委派，受阻时如实说明缺口，只读回执不能证明写入、测试或验收成功。' : '',
      configuration?.context_protocol, plain ? '' : `只输出一个符合以下 JSON Schema 的 JSON 对象，不在 JSON 外添加 Markdown 围栏或说明。用户可见的正文字符串可按需使用 Markdown。对象和数组字段必须保留原类型，不得 JSON.stringify 成字符串；所有必需字段都要提供：\n${JSON.stringify(schema)}`].filter(Boolean).join('\n\n')
    let tools: Awaited<ReturnType<typeof AgentsTools.create>> | undefined
    const timeout = AbortSignal.timeout(runtimeTimeout(session, this.options.timeout_ms, session ? 30 * 60_000 : 90000))
    const invocation = randomUUID()
    const combined = AbortSignal.any([signal, timeout]), thread = session?.api_history?.thread ?? continued?.thread ?? `api-${invocation}`
    // Keep schema payload sizes intact; the transport and tool loop enforce their own budgets.
    const key = this.options.apiKey(runtime), safe = (value: unknown): any => redactValue(value, { secrets: [key], maxLength: Infinity, maxArrayItems: Infinity, preserveLayout: plain })
    const fileValue = (value: unknown): any => redactValue(value, { secrets: [key], maxLength: Infinity, maxArrayItems: Infinity, preserveLayout: true })
    const progress = createProgressBroadcast(update => reportProgress(configuration, update), { secrets: [key] })
    const guidance = new GuidanceInbox()
    const proxy = agent && isLocalRuntime(agent.runtime) ? { ...DEFAULT_PROXY, mode: 'direct' as const } : configuration?.proxy
    const pool = httpPool(configuration)
    const create = () => networkDispatcher(proxy ?? DEFAULT_PROXY)
    const shared = pool?.enabled ? pool.transport([runtime.path, agent?.runtime, runtime.version, proxy, key], create) : undefined
    const transport = shared?.value ?? create()
    try {
      let format: OutputFormat
      try { format = new OutputFormat(schema) }
      catch { throw new ProviderError('模型 API 输出 Schema 无法校验，未发送请求。') }
      if (session) {
        if (!investigation && !disabled && !textOnly) tools = await AgentsTools.create(session, combined, fileValue,
          [...new Set([...(key ? [key] : []), ...this.options.providerSecrets?.() ?? []])])
        session.event('session.started', { thread_id: thread })
      }
      const receipts = continued ? undefined : investigation?.receipts?.()
      if (receipts?.length) {
        const previous = { previous_investigation: receipts }
        try { input = JSON.stringify({ ...JSON.parse(input), ...previous }) }
        catch { input += '\n' + JSON.stringify(previous) }
      }
      const images = attachmentImages(configuration?.attachments), text = attachmentText(input, configuration?.attachments)
      const baseDefinitions = disabled ? undefined : [...(investigation?.definitions ?? tools?.schemas() ?? [])]
        .filter(tool => !(session?.purpose === 'master_readonly' && !investigation && filePages.has(tool.name)))
      const messages: any[] = [{ role: 'system', content: instructions }, ...continued?.rows ?? session?.api_history?.messages ?? [], { role: 'user', content: images.length
        ? [{ type: 'text', text }, ...images.map(file => ({ type: 'image_url', image_url: { url: imageUrl(file) } }))] : text }]
      let imageChars = images.reduce((sum, file) => sum + imageUrl(file).length, 0)
      const seen = continued?.seen ?? new Set<string>()
      // In-memory host receipts belong to this request loop, never to durable worker dialogue.
      const transient = new Set<object>()
      let successfulTools = 0, corrections = 0, correcting = false, baseline: unknown
      observe?.({ thread_id: thread, turn_id: `${thread}:loop`, delivery: 'next_step',
        steer: async (text, attachments, context) => combined.aborted || correcting && context?.peer_question
          ? { state: 'rejected', code: 'turn_ended', message: '原执行回合已结束。' } : guidance.enqueue(text, attachments, context) })
      let submitted = messages.length - 1
      const pages = new FileExchanges()
      session?.activity?.('running')
      for (let round = 0; round - pages.rounds < (session || observe ? 32 : 3); round++) {
        checkBinding()
        if (!correcting) session?.assertWork?.()
        investigation?.assertScope?.()
        compatibility?.assertScope?.()
        combined.throwIfAborted()
        const supplemental = guidance.take()
        for (const item of supplemental) {
          const text = attachmentText(item.text, item.attachments), images = attachmentImages(item.attachments)
          imageChars += images.reduce((sum, file) => sum + imageUrl(file).length, 0)
          messages.push({ role: 'user', content: images.length ? [{ type: 'text', text }, ...images.map(file => ({ type: 'image_url', image_url: { url: imageUrl(file) } }))] : text })
        }
        if (JSON.stringify(messages).length > 2 * 1024 * 1024 + imageChars) throw new ProviderError('模型 API 工具上下文超过限制，未自动重试。')
        // Freeze exactly this request's tool set for validation of the entire returned batch.
        const definitions = baseDefinitions && [...baseDefinitions, ...hostDefinitions(session)]
        if (ask && definitions && !definitions.some(t => t.name === requestInputTool.name)) definitions.push(requestInputTool)
        const response = await request(runtime, proxy, key, 'chat/completions', combined, {
          model, messages, ...agent?.reasoning_effort ? { reasoning_effort: agent.reasoning_effort } : {},
          ...definitions?.length && !correcting ? { tools: definitions.map(tool => ({ type: 'function', function: tool })), tool_choice: 'auto' } : {},
          ...plain || session || ask && !correcting ? {} : { response_format: { type: 'json_object' } }, stream: true, stream_options: { include_usage: true }, max_tokens: 16384,
        }, (text, id) => progress.push({ kind: 'thinking', text, thread_id: thread, message_id: id }), transport,
        correcting ? undefined : session?.activity)
        progress.flush()
        configuration?.on_token_usage?.({ id: `${invocation}:${round}`, kind: 'request', counts: apiTokens(response?.usage),
          new_user_inputs: messages.slice(submitted).filter(row => row.role === 'user').length })
        submitted = messages.length
        combined.throwIfAborted()
        checkBinding()
        const choice = response?.choices?.[0], message = choice?.message
        if (!message || typeof response.id !== 'string' || !response.id || message.function_call || message.server_tool_calls?.length)
          throw new ProviderError('模型 API 未返回支持的完整结果或请求了未接入的工具协议；未自动重试。')
        if (round && (choice.finish_reason === 'tool_calls' || choice.finish_reason === 'stop')) investigation?.confirm?.(thread)
        if (round && choice.finish_reason === 'stop') compatibility?.confirm?.(invocation)
        const complete = choice.finish_reason === 'stop' && typeof message.content === 'string' && !message.tool_calls?.length
        for (const item of supplemental) {
          if (!item.peer_question || complete || choice.finish_reason === 'tool_calls' && Array.isArray(message.tool_calls) && message.tool_calls.length)
            item.confirm(guidanceAccepted)
        }
        const content = typeof response.outputContent === 'string' ? String(safe(response.outputContent)) : message.content
        const visibleContent = !correcting && typeof content === 'string'
          ? visibleText(content, configuration, { thread_id: thread, message_id: response.id }) : content
        session?.event('session.turn', { turn_id: response.id })
        if (complete && !correcting && !supplemental.some(item => !item.peer_question) &&
          typeof visibleContent === 'string' && visibleContent.trimStart().startsWith('@') &&
          configuration?.on_peer_text?.(String(safe(visibleContent)), thread, response.id)) {
          messages.push(message)
          await configuration.wait_for_peer?.()
          if (!guidance.waiting) messages.push({ role: 'user', content: '请继续本工作项，最终单独提交工作报告。' })
          continue
        }
        if (message.tool_calls?.length) {
          if (!definitions?.length || correcting || choice.finish_reason !== 'tool_calls' || !Array.isArray(message.tool_calls) || message.tool_calls.length > 16)
            throw new ProviderError('模型 API 未返回完整的文本结果，可能被截断、过滤或请求了工具；未自动重试。')
          // Validate the entire batch before any side effect; preserve the provider's exact assistant message,
          // including reasoning_content/reasoning and call IDs, in memory for the following request.
          const calls = message.tool_calls.map((call: any) => {
            if (call.type !== 'function' || typeof call.id !== 'string' || !call.id.trim() || call.id.length > 200 || seen.has(call.id))
              throw new ProviderError('模型 API 工具调用编号无效或重复，已阻止重复执行。')
            seen.add(call.id)
            const definition = definitions!.find(tool => tool.name === call.function?.name)
            if (!definition || typeof call.function?.arguments !== 'string') throw new ProviderError('模型 API 返回未知工具或无效参数，未执行。')
            let args: unknown
            try { args = JSON.parse(call.function.arguments) } catch { throw new ProviderError('模型 API 工具参数不是有效 JSON，未执行。') }
            if (validateJsonSchemaValue(definition.parameters, args).length ||
              (ask && definition.name === requestInputTool.name
                ? !UserQuestionsSchema.safeParse((args as { questions: unknown })?.questions).success
                : !isHostTool(session, definition.name) && investigation?.validate?.(definition.name, args) === false))
              throw new ProviderError('模型 API 工具参数未通过定义校验，未执行。')
            return { id: call.id, name: definition.name, args }
          })
          if (plain && typeof visibleContent === 'string' && visibleContent.trim())
            reportAssistantText(configuration, false, visibleContent, thread, response.id)
          messages.push(message)
          const fileOnly = calls.every((call: { name: string }) => filePages.has(call.name))
          let advanced = false
          const pageImages: { page: number; image: { media_type: string; data: string } }[] = []
          for (const call of calls) {
            session?.activity?.('progress')
            combined.throwIfAborted()
            session?.event('native.tool', safe({ call_id: call.id, name: call.name, status: 'started', ...investigation || isHostTool(session, call.name) ? {} : { arguments: call.args } }))
            let result
            try {
              checkBinding()
              session?.assertWork?.()
              result = ask && call.name === requestInputTool.name
                ? { value: await requestInput(ask, call.args, combined), isError: false }
                : isHostTool(session, call.name) ? await callHost(session!, call.name, call.args, call.id, thread).then(value => ({ value, isError: failedReceipt(value) }))
                : investigation ? await investigation.execute(call.name, call.args, thread).then(value => ({ value, isError: !!value.error }))
                : await tools!.execute(call.id, call.name, call.args)
            } catch (error) {
              session?.event('native.tool', safe({ call_id: call.id, name: call.name, status: combined.aborted ? 'cancelled' : 'failed' }))
              throw error
            }
            session?.activity?.('progress')
            const value = result as any
            if (!isHostTool(session, call.name) && call.name !== requestInputTool.name && !result.isError && !value.value?.timedOut && !value.value?.aborted && (!('exitCode' in (value.value ?? {})) || value.value.exitCode === 0)) successfulTools++
            let documentValue = value.value
            if (call.name === 'document_read' && Array.isArray(value.value?.pages)) documentValue = { ...value.value, pages: value.value.pages.map((page: any) => {
              const { image, ...text } = page
              if (image) pageImages.push({ page: page.page, image })
              return { ...text, ...image ? { visual: 'selected_page_image_follows' } : {} }
            }) }
            const payload = JSON.stringify((filePages.has(call.name) ? fileValue : safe)((filePages.has(call.name) || call.name === 'document_read') && !result.isError
              ? { isError: false, value: documentValue } : result))
            // File tools have their own page caps. Cutting escaped JSON here can destroy a
            // UTF-8 continuation or make a valid receipt impossible to parse.
            const content = filePages.has(call.name) || isHostTool(session, call.name) ? payload : payload.slice(0, 48000)
            if (fileOnly && !result.isError && pages.fresh(call.name, call.args, documentValue)) advanced = true
            session?.event('native.tool', safe({ call_id: call.id, name: call.name, status: combined.aborted ? 'cancelled' : result.isError || value.value?.timedOut || value.value?.aborted || value.value?.exitCode ? 'failed' : 'completed', ...investigation || isHostTool(session, call.name) ? {} : { result: content } }))
            combined.throwIfAborted()
            messages.push({ role: 'tool', tool_call_id: call.id, content })
          }
          if (fileOnly) submitted -= pages.track(messages, message, advanced)
          if (pageImages.length) {
            const blocks = pageImages.flatMap(({ page, image }) => [{ type: 'text', text: `document_read 选定PDF第${page}页，原始页码；仅本次范围。` },
              { type: 'image_url', image_url: { url: `data:${image.media_type};base64,${image.data}` } }])
            imageChars += JSON.stringify(blocks).length
            if (imageChars > 24 * 1024 * 1024 * 0.95) throw new ProviderError('budget_exhausted: 当前API视觉上下文超过载荷预算，请缩小选定范围。')
            messages.push({ role: 'user', content: blocks })
          }
          continue
        }
        if (choice.finish_reason !== 'stop' || typeof message.content !== 'string')
          throw new ProviderError('模型 API 未返回完整的文本结果，可能被截断或不支持工具调用；未自动重试。')
        if (guidance.waiting) {
          if (plain && typeof visibleContent === 'string') reportAssistantText(configuration, false, visibleContent, thread, response.id)
          messages.push(message); continue
        }
        let output: any, formatError: OutputFormatError | undefined
        try {
          output = plain ? textReply(visibleContent) : format.read(visibleContent)
          if (correcting && (output?.response?.action ?? output?.action) === 'list_task_members') throw new ProviderError('格式纠正不能发起成员查询。')
          if (correcting) format.preserve(baseline, output)
        }
        catch (error) { if (!(error instanceof OutputFormatError)) throw error; formatError = error }
        if (formatError && session?.peer_answer) throw new ProviderError('本次答疑没有取得有效答复。')
        if (formatError) {
          if (rejectedProjectAction(formatError.value))
            throw new ProviderError('未授权的项目动作或参数无效，未执行或重发。')
          if (plain || configuration?.prompt_purpose === 'permission_review' || operation(formatError.value) || !formatError.repairable && content.trim()) throw new ProviderError('模型 API 未返回有效正文、正式记录或合法操作，未执行或重发。')
          session?.activity?.('report')
          const detail = String(safe(formatError.detail)).slice(0, 2000)
          if (corrections++ >= 2) throw new ProviderError(`模型 API 结构化输出校验失败：${detail} 本轮已达到 3 次提交上限，未重放已执行工具或原任务。`)
          if (!correcting) baseline = formatError.value
          correcting = true
          // Correct only this text response in the existing context. No tools or task side effects are replayed.
          messages.push({ role: 'assistant', content: safe(content.slice(0, 32000)) },
            { role: 'user', content: safe(format.feedback(new OutputFormatError(formatError.detail, baseline))) })
          continue
        }
        if (!plain && reads && compatibility) {
          const candidate = reads.value(output) as { action?: string }
          if (candidate?.action && compatibility.definitions.some(definition => definition.name === candidate.action)) {
            const request = PlanningProbeActionSchema.safeParse(candidate)
            if (correcting || !request.success) throw new ProviderError('项目代查请求无效或来自格式修复，未执行。')
            const { action: name, ...args } = request.data
            combined.throwIfAborted()
            compatibility.assertScope?.()
            session!.activity?.('progress')
            const event = { call_id: invocation + ':' + round, name }
            session!.event('native.tool', { ...event, status: 'started' })
            let status = 'failed', result
            try {
              result = await compatibility.execute(name, args, invocation)
              combined.throwIfAborted()
              compatibility.assertScope?.()
              if (!result.error) { successfulTools++; status = 'completed' }
            } finally {
              session!.event('native.tool', { ...event, status: combined.aborted ? 'cancelled' : status })
            }
            const receipt = { role: 'user', content: JSON.stringify({ project_probe_results: [{ request: { action: name }, result: fileValue(result) }] }) }
            transient.add(message); transient.add(receipt)
            messages.push(message, receipt)
            if (filePages.has(name)) submitted -= pages.track(messages, message, pages.fresh(name, args, result))
            continue
          }
          output = reads.finish(output)
        }
        const visible = VisibleMessageSchema.safeParse(output?.response ?? output)
        if (!plain && !correcting && configuration?.visible_output && visible.success) {
          session?.activity?.('progress')
          configuration.visible_output.emit(safe(visible.data), { thread_id: thread, message_id: response.id })
          messages.push(message, { role: 'user', content: '该中间消息已发送。继续原目标；原目标已完成时直接提交已有最终结果，不重跑工具或重复发送相同消息。' })
          continue
        }
        const action = output?.response?.action ?? output?.action
        if (session?.formal_worker && action === 'list_task_members' && configuration?.list_task_members) {
          if (!standalonePeerAction(schemaBeforeReads, output))
            throw new ProviderError('成员查询须单独提交。')
          // Keep tool results in the current request loop, without persisting the roster
          // or counting a directory read as successful execution of a project tool.
          combined.throwIfAborted()
          const task_members = configuration.list_task_members(thread, response.id)
          const receipt = { role: 'user', content: JSON.stringify({ task_members }) }
          transient.add(message); transient.add(receipt)
          messages.push(message, receipt)
          session.activity?.('progress')
          continue
        }
        session?.activity?.('report')
        if (unverifiedWorkerReady(session, schemaBeforeReads, output, successfulTools > 0)) throw new ProviderError('模型 API 没有成功执行任何工具，不能将文字回复视为执行成功。')
        if (investigation && !disabled && configuration?.input_id && typeof action === 'string' && !correcting &&
          !messages.some(row => Array.isArray(row.content)) && JSON.stringify(messages).length <= 512_000) {
          this.continuations.set(investigation, { binding, thread, rows: [...messages.slice(1), { ...message, role: 'assistant' }], seen })
        }
        if (session?.api_history) {
          session.api_history.thread = thread
          // Retain only bounded, redacted public dialogue. No hidden reasoning, credentials, tool payloads or images.
          const rows = [...messages, message].flatMap(row => {
            if (transient.has(row) || !['user', 'assistant'].includes(row.role) || typeof row.content !== 'string' || row.tool_calls) return []
            const content = thinkingText(() => {})
            if (row.role === 'assistant') content.push(row.content)
            const text = row.role === 'assistant' ? content.finish() : row.content
            return text.trim() ? [{ role: row.role, content: String(safe(text)) }] : []
          })
          while (rows.length && JSON.stringify(rows).length > 128_000) rows.shift()
          session.api_history.messages = rows
        }
        return { output: safe(output), thread_id: thread, turn_id: response.id }
      }
      throw new ProviderError('模型 API 工具循环已达到非续读轮次限制，未交付的范围仍未核实；请核对已执行记录，未自动重放。')
    } catch (error) {
      if (error instanceof AttachmentError) throw error
      if (signal.aborted) throw new Error('总控请求已取消。')
      if (error instanceof ProviderError) throw error
      throw new ProviderError('模型 API 调用失败或未返回有效 JSON，请检查模型、网络或超时；未自动重试。')
    } finally {
      if (shared) shared.release()
      else await transport.close()
      progress.close(); observe?.(undefined); guidance.close(); await tools?.close()
    }
  }
}
markInvestigation(ProviderReasoner.prototype.run)
