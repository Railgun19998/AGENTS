/** Explicit user-visible output actions. Never parse reasoning, tool arguments, or arbitrary plain text as messages. */
import { z } from 'zod'
import type { Reasoner } from './codex-reasoner.ts'
import type { ReasoningConfiguration } from '../../cluster/configuration-model.ts'

export const VisibleMessageSchema = z.object({ action: z.literal('emit_user_message'), id: z.string().min(1).max(120),
  reply_to_input_id: z.string().min(1).max(200), text: z.string().trim().min(1).max(16000), completes_input: z.boolean(),
  revision: z.number().int().min(0).max(1000000).optional(), state: z.enum(['streaming', 'completed']).optional() }).strict()
export type VisibleMessageAction = z.infer<typeof VisibleMessageSchema>
export interface VisibleOutputContext {
  input_id: string
  emit(message: VisibleMessageAction, source?: { thread_id?: string; message_id?: string }): void
}
export const VISIBLE_OUTPUT_PROTOCOL = '用户可见中间答复使用专用动作，不把思考、工具参数、附件摘要或最终JSON当正文。动作帧独立成段，正文引用的标签不是动作。可在文本通道输出完整帧：<agents-message>{"action":"emit_user_message","id":"本轮唯一消息编号","reply_to_input_id":"明确的input_id","text":"给用户的正文","completes_input":true}</agents-message>。同一答复更新保留id并递增revision；state可为streaming或completed。问候等独立短答完成该输入后继续原目标。最终仍单独返回指定JSON，不把已发送中间答复重复写进最终reply。不能推测输入归属；只引用宿主提供的input_id。'
const open = '<agents-message>', close = '</agents-message>'

/** Only top-level action blocks are executable. JSON strings and Markdown examples remain ordinary text. */
export class VisibleOutputParser {
  private pending = ''
  private plain = ''
  private lineStart = true
  private jsonDepth = 0
  private jsonString = false
  private escaped = false
  private fence = ''
  private inlineTicks = 0
  private frameStarted = false
  constructor(private readonly emit: VisibleOutputContext['emit'], private readonly source?: { thread_id?: string; message_id?: string }) {}
  push(text: string) {
    this.pending += text
    let cursor = 0, copied = 0
    const wait = () => { this.plain += this.pending.slice(copied, cursor); this.pending = this.pending.slice(cursor) }
    while (cursor < this.pending.length) {
      const char = this.pending[cursor]!
      if (!this.fence && !this.inlineTicks && !this.jsonDepth && this.lineStart && char === '<') {
        const rest = this.pending.slice(cursor)
        if (open.startsWith(rest)) { wait(); return }
        if (rest.startsWith(open)) {
          let start = cursor + open.length
          while (start < this.pending.length && /\s/.test(this.pending[start]!)) start++
          if (start === this.pending.length) { wait(); return }
          // A quoted bare tag is not a partially emitted action.
          if (this.pending[start] === '{') {
            this.frameStarted = true
            let end = start, depth = 0, quoted = false, escaped = false
            for (; end < this.pending.length; end++) {
              const token = this.pending[end]!
              if (quoted) { if (escaped) escaped = false; else if (token === '\\') escaped = true; else if (token === '"') quoted = false }
              else if (token === '"') quoted = true
              else if (token === '{' || token === '[') depth++
              else if ((token === '}' || token === ']') && --depth === 0) break
            }
            if (end === this.pending.length) { if (rest.length > 128000) throw new Error('中间消息帧超过限制。'); wait(); return }
            let closing = end + 1
            while (closing < this.pending.length && /\s/.test(this.pending[closing]!)) closing++
            const tail = this.pending.slice(closing)
            if (closing + close.length - cursor > 128000) throw new Error('中间消息帧超过限制。')
            if (tail.length < close.length && close.startsWith(tail)) { wait(); return }
            if (!tail.startsWith(close)) throw new Error('中间消息帧结束标记无效；未展示不完整内容。')
            const action = VisibleMessageSchema.parse(JSON.parse(this.pending.slice(start, end + 1)))
            this.emit(action, this.source)
            this.plain += this.pending.slice(copied, cursor); cursor = closing + close.length; copied = cursor
            this.frameStarted = false; this.lineStart = true; continue
          }
        }
      }
      if (!this.jsonDepth && (char === '`' || char === '~')) {
        let end = cursor + 1
        while (this.pending[end] === char) end++
        if (end === this.pending.length) { wait(); return }
        const length = end - cursor
        if (this.fence) { if (this.lineStart && char === this.fence[0] && length >= this.fence.length) this.fence = '' }
        else if (!this.inlineTicks && this.lineStart && length >= 3) this.fence = char.repeat(length)
        else if (char === '`') this.inlineTicks = this.inlineTicks === length ? 0 : this.inlineTicks || length
        this.lineStart = false; cursor = end; continue
      }
      if (!this.fence && !this.inlineTicks) {
        if (this.jsonString) { if (this.escaped) this.escaped = false; else if (char === '\\') this.escaped = true; else if (char === '"') this.jsonString = false }
        else if (char === '"' && this.jsonDepth) this.jsonString = true
        else if ((char === '{' || char === '[') && (this.jsonDepth || this.lineStart)) this.jsonDepth++
        else if (char === '}' || char === ']') this.jsonDepth = Math.max(0, this.jsonDepth - 1)
      }
      if (char === '\n' || char === '\r') this.lineStart = true
      else if (char !== ' ' && char !== '\t') this.lineStart = false
      cursor++
    }
    this.plain += this.pending.slice(copied); this.pending = ''
  }
  finish() {
    if (this.frameStarted) throw new Error('中间消息帧未完整结束；未展示不完整内容。')
    this.plain += this.pending; this.pending = ''; return this.plain
  }
}
export function outputParser(configuration?: ReasoningConfiguration, source?: { thread_id?: string; message_id?: string }) {
  return configuration?.visible_output ? new VisibleOutputParser(configuration.visible_output.emit, source) : undefined
}
export function visibleText(text: string, configuration?: ReasoningConfiguration, source?: { thread_id?: string; message_id?: string }) {
  const parser = outputParser(configuration, source)
  if (!parser) return text
  parser.push(text); return parser.finish()
}

/** Strict-schema runtimes can return an explicit action as a complete result and continue the same logical work. */
export function visibleReasoner(adapter: Reasoner): Reasoner {
  return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities, async run(role, input, schema, signal, config, session, observe) {
    if (!config?.visible_output) return adapter.run(role, input, schema, signal, config, session, observe)
    const wrapped = !!(schema.properties as Record<string, unknown> | undefined)?.response
    const base = wrapped ? (schema.properties as Record<string, Record<string, unknown>>).response! : schema
    const response = { anyOf: [base, z.toJSONSchema(VisibleMessageSchema)] }
    // Codex and AGY's text-correction CLI require an object root for action/report unions.
    const objectEnvelope = !wrapped && ['codex_app_server', 'antigravity_cli'].includes(config.agent.runtime)
    const transport = wrapped ? { ...schema, properties: { ...(schema.properties as object), response } }
      : objectEnvelope ? { type: 'object', additionalProperties: false, properties: { response }, required: ['response'] } : response
    const completed: { id: string; input_id: string }[] = []
    for (let round = 0; round < 64; round++) {
      signal.throwIfAborted()
      let prompt = input
      if (completed.length) {
        try { prompt = JSON.stringify({ ...JSON.parse(input), visible_message_results: completed, instruction_after_output: '上述消息已发送，继续尚未完成的原目标；不得重新执行已完成工具或重复发送相同答复。' }) }
        catch { prompt += '\n已发送消息：' + JSON.stringify(completed) + '\n继续原目标，不重跑已完成工具。' }
      }
      const result = await adapter.run(role, prompt, transport, signal, config, session, observe)
      const output = result.output && typeof result.output === 'object' && 'response' in result.output ? (result.output as { response: unknown }).response : result.output
      const action = VisibleMessageSchema.safeParse(output)
      if (!action.success) return objectEnvelope ? { ...result, output } : result
      config.visible_output.emit(action.data, { thread_id: result.thread_id })
      if (completed.some(item => item.id === action.data.id && item.input_id === action.data.reply_to_input_id)) throw new Error('运行时重复提交已完成的中间消息，已停止继续调用。')
      completed.push({ id: action.data.id, input_id: action.data.reply_to_input_id })
    }
    throw new Error('本轮中间消息动作达到资源保护上限，已保存现有答复。')
  } }
}
