/** OpenAI-compatible inference with AGENTS local tools. Credentials stay outside prompts and results. */
import { randomUUID } from 'node:crypto'
import { fetch } from 'undici'
import { isLocalRuntime, type AgentRole } from '../../cluster/model.ts'
import type { ProxySettings, ReasoningConfiguration, RuntimeConfiguration, RuntimeModels } from '../../cluster/configuration-model.ts'
import { DEFAULT_PROXY, networkDispatcher } from '../../cluster/network.ts'
import { type Reasoner, type ReasoningResult } from './codex-reasoner.ts'
import { agentInstructions, HOST_ACTION_TEXT_INSTRUCTIONS } from './agent-instructions.ts'
import type { NativeSession } from './native-session.ts'
import { EXECUTION_INSTRUCTIONS } from './native-session.ts'
import { AgentsTools } from './dsh-runtime.ts'
import { attachmentImages, attachmentText, imageUrl, AttachmentError } from '../../cluster/attachments.ts'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { apiTokens } from '../../cluster/token-usage.ts'
import { SINGLE_AGENT_INSTRUCTIONS } from './single-agent.ts'
import { OutputFormat, OutputFormatError } from './output-format.ts'
import { GuidanceInbox, guidanceAccepted } from './guidance-inbox.ts'
import { visibleText, VisibleMessageSchema } from './visible-output.ts'

/** Public diagnostics deliberately omit provider bodies and credentials. */
class ProviderError extends Error {}

async function request(runtime: RuntimeConfiguration, proxy: ProxySettings | undefined, key: string | undefined,
  path: string, signal: AbortSignal, body?: unknown): Promise<any> {
  const url = new URL(`${runtime.path.replace(/\/+$/, '')}/${path}`)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new ProviderError('模型 API 基础地址无效，请检查接入配置。')
  if (runtime.api_key_env && !key && !runtime.api_key_optional) throw new ProviderError('模型 API 缺少密钥，请先保存 API Key。')
  const dispatcher = networkDispatcher(proxy ?? DEFAULT_PROXY)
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
      throw new ProviderError(`模型 API ${detail}`)
    }
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of response.body!) {
      bytes += chunk.length
      if (bytes > 4 * 1024 * 1024) throw new ProviderError('模型 API 响应超过限制，未保存结果。')
      chunks.push(Buffer.from(chunk))
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } finally { await dispatcher.close() }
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
      return { id, label: id, ...efforts ? { reasoning_efforts: efforts } : {},
        ...efforts?.some(effort => effort.id === row.effort?.default_level) ? { default_reasoning_effort: row.effort.default_level } : {},
        reasoning_status: efforts?.length ? 'supported' as const : efforts ? 'unsupported' as const : 'unknown' as const }
    }), default_model: runtime.model }
  } catch (error) {
    if (error instanceof ProviderError) throw error
    throw new ProviderError('模型 API 模型列表读取失败，请检查地址、网络和 /models 接口。')
  }
}

export class ProviderReasoner implements Reasoner {
  readonly supportsSteering = true
  readonly capabilities = { steer: 'next_step', intermediate: 'explicit', attribution: 'explicit', streaming: false } as const
  constructor(private readonly options: { apiKey: (runtime: RuntimeConfiguration) => string | undefined; timeout_ms?: number }) {}
  async run(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal,
    configuration?: ReasoningConfiguration, session?: NativeSession, observe?: Parameters<Reasoner['run']>[6]): Promise<ReasoningResult> {
    if (signal.aborted) throw new Error('总控请求已取消。')
    if (session?.resumed_thread) throw new ProviderError('模型 API 不支持恢复供应商会话；请核对已有副作用后重新准备执行范围，不会重放旧调用。')
    const runtime = configuration?.runtime, agent = configuration?.agent
    const model = agent?.model || runtime?.model
    if (!runtime?.path || !model) throw new ProviderError('模型 API 请先配置基础地址和模型。')
    const instructions = [agentInstructions(role, configuration),
      configuration?.mode === 'agent' ? '本次使用普通 Agent 模式，直接回复用户，不生成正式计划或要求阶段确认。' : '',
      `本次身份为 ${role}。${session ? EXECUTION_INSTRUCTIONS : HOST_ACTION_TEXT_INSTRUCTIONS}`,
      session?.no_subagents ? SINGLE_AGENT_INSTRUCTIONS : '',
      configuration?.context_protocol, `只输出符合以下 JSON Schema 的 JSON 对象，不要输出 Markdown。对象和数组字段必须保留原类型，不得 JSON.stringify 成字符串；所有必需字段都要提供：\n${JSON.stringify(schema)}`].filter(Boolean).join('\n\n')
    let tools: Awaited<ReturnType<typeof AgentsTools.create>> | undefined
    const timeout = AbortSignal.timeout(this.options.timeout_ms ?? (session ? 30 * 60_000 : 90000))
    const combined = AbortSignal.any([signal, timeout]), thread = `api-${randomUUID()}`
    const key = this.options.apiKey(runtime), safe = (value: unknown) => {
      const text = JSON.stringify(value)
      return key ? JSON.parse(text.replaceAll(key, '[redacted]')) : value
    }
    const guidance = new GuidanceInbox()
    try {
      let format: OutputFormat
      try { format = new OutputFormat(schema) }
      catch { throw new ProviderError('模型 API 输出 Schema 无法校验，未发送请求。') }
      if (session) { tools = await AgentsTools.create(session, combined, safe); session.event('session.started', { thread_id: thread }) }
      const images = attachmentImages(configuration?.attachments), text = attachmentText(input, configuration?.attachments)
      const definitions = tools?.schemas(), messages: any[] = [{ role: 'system', content: instructions }, { role: 'user', content: images.length
        ? [{ type: 'text', text }, ...images.map(file => ({ type: 'image_url', image_url: { url: imageUrl(file) } }))] : text }]
      let imageChars = images.reduce((sum, file) => sum + imageUrl(file).length, 0)
      const seen = new Set<string>()
      observe?.({ thread_id: thread, turn_id: `${thread}:loop`, delivery: 'next_step',
        steer: async (text, attachments) => combined.aborted ? { state: 'rejected', code: 'turn_ended', message: '原调用已取消。' } : guidance.enqueue(text, attachments) })
      let successfulTools = 0, corrections = 0, correcting = false, baseline: unknown
      for (let round = 0; round < (session || observe ? 32 : 3); round++) {
        combined.throwIfAborted()
        const supplemental = guidance.take()
        for (const item of supplemental) {
          const text = attachmentText(item.text, item.attachments), images = attachmentImages(item.attachments)
          imageChars += images.reduce((sum, file) => sum + imageUrl(file).length, 0)
          messages.push({ role: 'user', content: images.length ? [{ type: 'text', text }, ...images.map(file => ({ type: 'image_url', image_url: { url: imageUrl(file) } }))] : text })
        }
        if (JSON.stringify(messages).length > 2 * 1024 * 1024 + imageChars) throw new ProviderError('模型 API 工具上下文超过限制，未自动重试。')
        const proxy = agent && isLocalRuntime(agent.runtime) ? { ...DEFAULT_PROXY, mode: 'direct' as const } : configuration?.proxy
        const response = await request(runtime, proxy, key, 'chat/completions', combined, {
          model, messages, ...agent?.reasoning_effort ? { reasoning_effort: agent.reasoning_effort } : {},
          ...definitions && !correcting ? { tools: definitions.map(tool => ({ type: 'function', function: tool })), tool_choice: 'auto' } : {},
          ...session ? {} : { response_format: { type: 'json_object' } }, stream: false, max_tokens: 16384,
        })
        configuration?.on_token_usage?.({ id: `${thread}:${round}`, kind: 'request', counts: apiTokens(response?.usage) })
        combined.throwIfAborted()
        const choice = response?.choices?.[0], message = choice?.message
        if (!message || typeof response.id !== 'string' || !response.id || message.function_call || message.server_tool_calls?.length)
          throw new ProviderError('模型 API 未返回支持的完整结果或请求了未接入的工具协议；未自动重试。')
        for (const item of supplemental) item.confirm(guidanceAccepted)
        const visibleContent = !correcting && typeof message.content === 'string'
          ? visibleText(String(safe(message.content)), configuration, { thread_id: thread, message_id: response.id }) : message.content
        session?.event('session.turn', { turn_id: response.id })
        if (message.tool_calls?.length) {
          if (!tools || correcting || choice.finish_reason !== 'tool_calls' || !Array.isArray(message.tool_calls) || message.tool_calls.length > 16)
            throw new ProviderError('模型 API 未返回完整的文本结果，可能被截断、过滤或请求了工具；未自动重试。')
          // Validate the entire batch before any side effect; preserve the provider's exact assistant message,
          // including reasoning_content/reasoning and call IDs, in memory for the following request.
          const calls = message.tool_calls.map((call: any) => {
            if (call.type !== 'function' || typeof call.id !== 'string' || !call.id || call.id.length > 200 || seen.has(call.id))
              throw new ProviderError('模型 API 工具调用编号无效或重复，已阻止重复执行。')
            seen.add(call.id)
            const definition = definitions!.find(tool => tool.name === call.function?.name)
            if (!definition || typeof call.function?.arguments !== 'string') throw new ProviderError('模型 API 返回未知工具或无效参数，未执行。')
            let args: unknown
            try { args = JSON.parse(call.function.arguments) } catch { throw new ProviderError('模型 API 工具参数不是有效 JSON，未执行。') }
            if (validateJsonSchemaValue(definition.parameters, args).length) throw new ProviderError('模型 API 工具参数未通过定义校验，未执行。')
            return { id: call.id, name: definition.name, args }
          })
          messages.push(message)
          const pageImages: { page: number; image: { media_type: string; data: string } }[] = []
          for (const call of calls) {
            combined.throwIfAborted()
            session!.event('native.tool', safe({ call_id: call.id, name: call.name, status: 'started', arguments: call.args }))
            const result = await tools.execute(call.id, call.name, call.args)
            const value = result as any
            if (!result.isError && !value.value?.timedOut && !value.value?.aborted && (!('exitCode' in (value.value ?? {})) || value.value.exitCode === 0)) successfulTools++
            let documentValue = value.value
            if (call.name === 'document_read' && Array.isArray(value.value?.pages)) documentValue = { ...value.value, pages: value.value.pages.map((page: any) => {
              const { image, ...text } = page
              if (image) pageImages.push({ page: page.page, image })
              return { ...text, ...image ? { visual: 'selected_page_image_follows' } : {} }
            }) }
            const content = JSON.stringify(safe(call.name === 'document_read' && !result.isError ? { isError: false, value: documentValue } : result)).slice(0, 48000)
            session!.event('native.tool', safe({ call_id: call.id, name: call.name, status: combined.aborted ? 'cancelled' : result.isError || value.value?.timedOut || value.value?.aborted || value.value?.exitCode ? 'failed' : 'completed', result: content }))
            combined.throwIfAborted()
            messages.push({ role: 'tool', tool_call_id: call.id, content })
          }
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
        if (guidance.waiting) { messages.push(message); continue }
        let output: any, formatError: OutputFormatError | undefined
        try { output = format.read(visibleContent); if (correcting) format.preserve(baseline, output) }
        catch (error) { if (!(error instanceof OutputFormatError)) throw error; formatError = error }
        if (formatError) {
          const detail = String(safe(formatError.detail)).slice(0, 2000)
          if (corrections++ >= 2) throw new ProviderError(`模型 API 结构化输出校验失败：${detail} 本轮已达到 3 次提交上限，未重放已执行工具或原任务。`)
          if (!correcting) baseline = formatError.value
          correcting = true
          // Correct only this text response in the existing context. No tools or task side effects are replayed.
          messages.push({ role: 'assistant', content: safe(message.content.slice(0, 32000)) },
            { role: 'user', content: safe(format.feedback(new OutputFormatError(formatError.detail, baseline))) })
          continue
        }
        const visible = VisibleMessageSchema.safeParse(output?.response ?? output)
        if (!correcting && configuration?.visible_output && visible.success) {
          configuration.visible_output.emit(visible.data, { thread_id: thread, message_id: response.id })
          messages.push(message, { role: 'user', content: '该中间消息已发送。继续原目标；原目标已完成时直接提交已有最终结果，不重跑工具或重复发送相同消息。' })
          continue
        }
        if (session && output.state === 'ready' && !successfulTools) throw new ProviderError('模型 API 没有成功执行任何工具，不能将文字回复视为执行成功。')
        return { output: safe(output), thread_id: thread, turn_id: response.id }
      }
      throw new ProviderError('模型 API 工具循环已达到 32 轮限制；请核对已执行记录，未自动重放。')
    } catch (error) {
      if (error instanceof AttachmentError) throw error
      if (signal.aborted) throw new Error('总控请求已取消。')
      if (error instanceof ProviderError) throw error
      throw new ProviderError('模型 API 调用失败或未返回有效 JSON，请检查模型、网络或超时；未自动重试。')
    } finally { observe?.(undefined); guidance.close(); await tools?.close() }
  }
}
