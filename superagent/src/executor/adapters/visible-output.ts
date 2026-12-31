/** Explicit user-visible output actions. Never parse reasoning, tool arguments, or arbitrary plain text as messages. */
import { z } from 'zod'
import type { Reasoner } from './codex-reasoner.ts'
import type { ReasoningConfiguration } from '../../cluster/configuration-model.ts'
import { extendHostEnvelope } from './host-envelope.ts'

export const VisibleMessageSchema = z.object({ action: z.literal('emit_user_message'), id: z.string().min(1).max(120),
  reply_to_input_id: z.string().min(1).max(200), text: z.string().min(1).max(16000).refine(text => !!text.trim()), completes_input: z.boolean(),
  revision: z.number().int().min(0).max(1000000).optional(), state: z.enum(['streaming', 'completed']).optional() }).strict()
export type VisibleMessageAction = z.infer<typeof VisibleMessageSchema>
export interface VisibleOutputContext {
  input_id: string
  emit(message: VisibleMessageAction, source?: { thread_id?: string; message_id?: string; native_output?: false }): void
}
export const VISIBLE_OUTPUT_PROTOCOL = `用户可见中间答复使用 ${VisibleMessageSchema.shape.action.value} 动作；不把思考、工具参数、附件摘要或最终 JSON 当正文。文本通道的完整动作按 Schema 填写并独立成段：<agents-message>{"action":"${VisibleMessageSchema.shape.action.value}","id":"本轮唯一消息编号","reply_to_input_id":"宿主提供的input_id","text":"给用户的正文","completes_input":true}</agents-message>。正文引用的标签不是动作。同一答复更新保留 id 并递增 revision。独立短答完成该输入后继续原目标，最终单独返回指定 JSON，不在 reply 重复已发送答复。禁止猜测输入归属。`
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
  /** Inspect a possible final report while more frames can still arrive. */
  preview() { return this.frameStarted ? '' : this.plain + this.pending }
  finish() {
    if (this.frameStarted) throw new Error('中间消息帧未完整结束；未展示不完整内容。')
    this.plain += this.pending; this.pending = ''; return this.plain
  }
}
export function outputParser(configuration?: ReasoningConfiguration, source?: { thread_id?: string; message_id?: string }) {
  return configuration?.output_mode !== 'text' && configuration?.visible_output ? new VisibleOutputParser(configuration.visible_output.emit, source) : undefined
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
    // A text example may contain even a complete legacy action. Keep the channel inert across nested wrappers.
    if (config.output_mode === 'text') return adapter.run(role, input, schema, signal, { ...config, visible_output: undefined }, session, observe)
    const envelope = extendHostEnvelope(schema, [z.toJSONSchema(VisibleMessageSchema)])
    const transport = envelope.schema
    const published: { id: string; input_id: string; state?: VisibleMessageAction['state']; revision?: number }[] = []
    for (let round = 0; round < 64; round++) {
      signal.throwIfAborted()
      let prompt = input
      if (published.length) {
        try { prompt = JSON.stringify({ ...JSON.parse(input), visible_message_results: published, instruction_after_output: '上述消息已发送，继续尚未完成的原目标；不得重新执行已完成工具或重复发送相同答复。' }) }
        catch { prompt += '\n已发送消息：' + JSON.stringify(published) + '\n继续原目标，不重跑已完成工具。' }
      }
      const result = await adapter.run(role, prompt, transport, signal, config, session, observe)
      const output = envelope.value(result.output)
      const action = VisibleMessageSchema.safeParse(output)
      if (!action.success) return { ...result, output: envelope.finish(result.output) }
      const { id, reply_to_input_id: input_id, state, revision } = action.data
      const prior = published.find(item => item.id === id && item.input_id === input_id)
      if (prior && (prior.state !== 'streaming' || (revision ?? 0) <= (prior.revision ?? 0)))
        throw new Error('运行时重复提交已发送的中间消息，已停止继续调用。')
      config.visible_output.emit(action.data, { thread_id: result.thread_id, native_output: result.native_output })
      if (prior) Object.assign(prior, { revision, state })
      else published.push({ id, input_id, state, revision })
    }
    throw new Error('本轮中间消息动作达到资源保护上限，已保存现有答复。')
  } }
}
