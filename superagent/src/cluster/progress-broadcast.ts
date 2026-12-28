/** Bounded display-only process updates. This module never writes memory, reports or notifications. */
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import type { ReasoningConfiguration } from './configuration-model.ts'
import { redactText } from './redaction.ts'

export interface ProgressUpdate {
  kind: 'progress' | 'thinking' | 'native_message'
  /** Complete unsolicited assistant text. Keep the progress budget separate from user replies. */
  assistant_text?: true
  text: string
  summary?: string
  state?: 'streaming' | 'completed'
  truncated?: boolean
  thread_id?: string | null
  message_id?: string | null
}
export interface ProgressBroadcast extends ProgressUpdate {
  /** Opaque display link assigned by the host, never accepted from a runtime. */
  translation_id?: string
  summary: string
  state: 'streaming' | 'completed'
  truncated: boolean
  thread_id: string | null
  message_id: string | null
}
export interface ProgressTranslation {
  submit(text: string, recorded: () => boolean): string | undefined
}
type ProgressOptions = Partial<ProgressLimits> & { secrets?: readonly (string | undefined)[]; translation?: ProgressTranslation }
export interface ProgressLimits {
  window_ms: number; message_chars: number; round_chars: number; round_messages: number; summary_chars: number; summary_lines: number
}
export const PROGRESS_LIMITS: Readonly<ProgressLimits> = {
  window_ms: 750, message_chars: 8000, round_chars: 48000, round_messages: 40, summary_chars: 360, summary_lines: 3,
}

/** Only allowlisted plain text is forwarded; encryptedContent and all other native fields are discarded. */
export function reportProgress(configuration: ReasoningConfiguration | undefined, update: ProgressUpdate): void {
  if (!configuration?.on_progress || !update.text) return
  try { configuration.on_progress({ kind: update.kind, text: update.text, summary: update.summary ?? '',
    ...(update.assistant_text && { assistant_text: true }),
    state: update.state ?? 'streaming', truncated: update.truncated ?? false,
    thread_id: update.thread_id ?? null, message_id: update.message_id ?? null }) } catch { /* Display failures cannot change execution. */ }
}

export function reportThoughtBoundary(configuration?: ReasoningConfiguration, model?: string) {
  try { configuration?.on_thought_boundary?.(model) } catch { /* An observer cannot interrupt a native turn. */ }
}

/** A completed assistant text segment belongs to the turn, never implicitly to the last user input. */
export function nativeMessageText(text: string): boolean {
  return typeof text === 'string' && !!text.trim()
    && !/(?:^|\n)\s*(?:\{|\[(?![^\]\n]+\]\()|```(?:json)?\s*[\[{])|<agents-message>|"(?:response|action|tool_calls)"\s*:/i.test(text)
}

export function reportAssistantText(configuration: ReasoningConfiguration | undefined, guided: boolean,
  text: string, thread_id: string, message_id?: string): 'native_message' | 'progress' | undefined {
  if (!text || (!configuration?.visible_output && !nativeMessageText(text))) return undefined
  // Codex already distinguishes user replies from ordinary commentary by phase.
  const runtime = configuration?.agent?.runtime
  const independent = !configuration?.visible_output &&
    (runtime === 'antigravity_cli' || runtime === 'claude_cli' || runtime === 'dsh')
  // While a user reply is pending, only an exact answer to an open peer question can be routed.
  const peer = configuration?.on_peer_text
  if (peer && text.trimStart().startsWith('@') && (guided
    ? independent && !/[?？]$/.test(text.trimEnd()) && peer(text, thread_id, message_id, true)
    : peer(text, thread_id, message_id))) return undefined
  const kind = guided && !configuration?.visible_output ? 'native_message' : 'progress'
  reportProgress(configuration, { kind, text, state: 'completed', thread_id, message_id,
    ...(kind === 'progress' && independent && { assistant_text: true }) })
  return kind
}

/** Keep an unfinished token/JSON span/PEM block until redaction can see the whole value. */
function stablePrefix(text: string): number {
  let end = text.search(/\S*$/), start = -1, depth = 0, quoted = false, escaped = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (quoted) { if (escaped) escaped = false; else if (char === '\\') escaped = true; else if (char === '"') quoted = false }
    else if (depth && char === '"') quoted = true
    else if (char === '{' || char === '[') { if (!depth) start = index; depth++ }
    else if (depth && (char === '}' || char === ']') && !--depth) start = -1
  }
  if (start >= 0) end = Math.min(end, start)
  const line = text.lastIndexOf('\n') + 1
  if (/encrypted_?content["']?\s*[:=：]/i.test(text.slice(line))) end = Math.min(end, line)
  const pem = text.lastIndexOf('-----BEGIN ')
  if (pem >= 0 && !/-----END [A-Z0-9 -]+-----/.test(text.slice(pem))) end = Math.min(end, pem)
  return end
}

/** Leave unfinished words and credential spans together until the next chunk or an explicit boundary. */
function thoughtPrefix(text: string): number {
  // Defer fenced paragraphs until a real boundary. Never break inside a fenced code sample.
  if (/^[ \t]*(?:```|~~~)/m.test(text)) return 0
  // A trailing dot may still be inside a split credential. Only consider real token boundaries.
  const safe = text.slice(0, stablePrefix(text))
  let boundary = 0
  for (const match of safe.matchAll(/(?:[.!?。！？]["')\]]*(?=\s|$)|\n\s*\n)/g))
    boundary = match.index + match[0].length
  return boundary
}

export function createProgressBroadcast(emit: (update: ProgressBroadcast) => unknown, options: ProgressOptions = {}) {
  const limits = { ...PROGRESS_LIMITS, ...options }
  const pending: ProgressUpdate[] = []
  let timer: ReturnType<typeof setTimeout> | undefined, count = 0, chars = 0, closed = false
  // A long tool loop can consume the process budget before the first follow-up arrives.
  let nativeCount = 0, nativeChars = 0
  const flush = (final = true) => {
    clearTimeout(timer); timer = undefined
    const retained: ProgressUpdate[] = []
    for (const update of pending) {
      const native = update.kind === 'native_message'
      const remaining = limits.round_chars - (native ? nativeChars : chars)
      if ((native ? nativeCount : count) >= limits.round_messages || remaining <= 0) continue
      const translation = update.kind === 'thinking' ? options.translation : undefined
      const end = !final && update.state !== 'completed'
        ? translation ? thoughtPrefix(update.text) : stablePrefix(update.text) : update.text.length
      if (end < update.text.length) retained.push({ ...update, text: update.text.slice(end) })
      // Redact the whole merged paragraph before either length limit. Never copy native objects.
      const safe = redactText(update.text.slice(0, end), { secrets: options.secrets, maxLength: Number.MAX_SAFE_INTEGER })
      const budget = Math.min(limits.message_chars, remaining)
      const segment = safe.slice(0, budget), text = segment.trim()
      if (!text) continue
      const summary = text.split('\n').slice(0, limits.summary_lines).join('\n').slice(0, limits.summary_chars)
      const value: ProgressBroadcast = { kind: update.kind, text, summary,
        ...(update.assistant_text && { assistant_text: true }),
        state: update.state === 'completed' ? 'completed' : 'streaming', truncated: !!update.truncated || safe.length > budget,
        thread_id: typeof update.thread_id === 'string' ? redactText(update.thread_id, { secrets: options.secrets, maxLength: 200 }) : null,
        message_id: typeof update.message_id === 'string' ? redactText(update.message_id, { secrets: options.secrets, maxLength: 200 }) : null }
      if (native) { nativeCount++; nativeChars += text.length }
      else { count++; chars += text.length }
      let recorded = false
      if (translation && !value.truncated) try {
        // Preserve leading indentation for Markdown code detection before trimming the displayed event.
        const id = translation.submit(segment, () => recorded)
        if (id) value.translation_id = id
      } catch { /* Keep the original event if the display service is unavailable. */ }
      try { recorded = emit(value) !== false } catch { /* Observability must not alter the result or acceptance state. */ }
    }
    pending.length = 0
    pending.push(...retained)
  }
  return {
    boundary(model?: string) {
      if (!closed && !model && options.translation && pending.at(-1)?.kind === 'thinking') flush()
    },
    push(update: ProgressUpdate) {
      // Keep individual native messages separate, even when several arrive within the debounce window.
      if ((update?.kind === 'native_message' || update?.kind === 'progress' && update.assistant_text === true)
        && update.state === 'completed' && typeof update.text === 'string') {
        if (closed || !nativeMessageText(update.text)) return
        flush()
        pending.push(update)
        flush()
        return
      }
      if (closed || count >= limits.round_messages || chars >= limits.round_chars || !update
        || !['progress', 'thinking'].includes(update.kind) || typeof update.text !== 'string' || !update.text) return
      const last = pending.at(-1)
      if (last?.kind === 'thinking' && options.translation && (update.kind !== 'thinking'
        || last.message_id && update.message_id && last.message_id !== update.message_id
        || last.thread_id && update.thread_id && last.thread_id !== update.thread_id)) {
        flush()
        if (count >= limits.round_messages || chars >= limits.round_chars) return
      }
      if (pending.at(-1) && pending.at(-1)!.kind !== update.kind) pending.at(-1)!.state = 'completed'
      const previous = pending.at(-1)?.kind === update.kind ? pending.at(-1) : undefined
      if (!previous && pending.length >= limits.round_messages - count) { pending.at(-1)!.truncated = true; return }
      // Keep a bounded raw paragraph so credentials split across chunks are redacted together.
      // On overflow redact the whole paragraph before keeping a bounded prefix.
      const separator = previous?.state === 'completed' && previous.text ? '\n\n' : ''
      const combined = (previous?.text ?? '') + separator + update.text
      const overflow = combined.length > limits.round_chars * 2
      const value: ProgressUpdate = { kind: update.kind, text: overflow
        ? redactText(combined, { secrets: options.secrets, maxLength: limits.message_chars }) : combined,
        state: update.state ?? 'streaming', truncated: !!previous?.truncated || !!update.truncated || overflow,
        thread_id: update.thread_id, message_id: update.message_id }
      if (previous) pending[pending.length - 1] = value
      else pending.push(value)
      if (value.kind === 'thinking' && value.state === 'completed' && options.translation) { flush(); return }
      timer ??= setTimeout(() => flush(false), limits.window_ms)
      timer.unref?.()
    },
    flush,
    close() { flush(); closed = true },
  }
}

/** One budget per logical invocation, including host action/tool continuation calls. */
export function progressReasoner(reasoner: Reasoner, emit: (update: ProgressBroadcast, configuration?: ReasoningConfiguration) => unknown,
  options: ProgressOptions = {}): Reasoner {
  let current: ReasoningConfiguration | undefined
  const broadcast = createProgressBroadcast(update => emit(update, current), options)
  return { supportsSteering: reasoner.supportsSteering, capabilities: reasoner.capabilities,
    async run(role, input, schema, signal, configuration, session, observe) {
      current = configuration
      let active = true
      try { return await reasoner.run(role, input, schema, signal, configuration && { ...configuration,
        ...(options.translation && { on_thought_boundary: broadcast.boundary }),
        on_progress: update => { if (active && !signal.aborted) broadcast.push(update) } }, session, observe) }
      finally { active = false; broadcast.flush(); current = undefined }
    } }
}
