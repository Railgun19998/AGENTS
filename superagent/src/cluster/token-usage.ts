/** AGENTS-only usage accounting. No prompts, credentials, model calls or global CLI log scans. */
import { createHash, randomUUID } from 'node:crypto'
import type { Store } from '../app/store.ts'
import { auxiliaryUsage } from './auxiliary-usage.ts'
import { family } from '../kv.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import type { ReasoningConfiguration } from './configuration-model.ts'
import { isLocalRuntime } from './model.ts'
import { excludeWait, trackWork, workClock, type WorkSpan } from './work-time.ts'

export interface TokenCounts { input_tokens: number; output_tokens: number; total_tokens: number; cached_input_tokens?: number; reasoning_output_tokens?: number }
type Detail = 'cached_input_tokens' | 'reasoning_output_tokens'
type Coverage = Record<Detail, 'complete' | 'partial' | 'unknown'>
type DetailCoverage = Record<Detail, { known: boolean; unknown: boolean }>
interface CoverageReport { today: Coverage; cumulative: Coverage }
const details: Detail[] = ['cached_input_tokens', 'reasoning_output_tokens']
export interface TokenUsageUpdate {
  /** Newly appended user messages in this request only, excluding replayed history. */
  new_user_inputs?: number
  /** Stable individual message identity when the token counter is a whole-CLI snapshot. */
  model_request_id?: string
  id: string; counts?: TokenCounts
  kind: 'request' | 'counter' | 'baseline' | 'missing'
  resumed?: boolean
  context_window?: number
  last_context_tokens?: number
  /** True when counts.input_tokens is a multi-step sum or throwaway call, not the session's active context occupancy. */
  aggregate?: boolean
}
export interface UsageFilter {
  task_id?: string; agent_id?: string; ticket_id?: string; runtime?: string; input_id?: string; thread_id?: string; turn_id?: string
}
interface UsageCall extends UsageFilter {
  work_spans?: WorkSpan[]
  metrics?: InvocationMetrics
  provider: string; label: string; started_at: string
  days: Record<string, TokenCounts>; reported: boolean; incomplete: boolean
  coverage_days?: Record<string, DetailCoverage>
  model?: string; reasoning_effort?: string; context_window?: number; last_context_tokens?: number
}
export interface InvocationMetrics {
  new_user_inputs: number | null; tool_calls: number | null; model_requests: number | null
  first_ms: number | null; elapsed_ms: number | null
}
export interface UsageTelemetry {
  metrics?: InvocationMetrics
  model?: string; runtime?: string; reasoning_effort?: string
  context_window?: number; last_context_tokens?: number
  calls: number; last_call_at?: string
}
export interface ProviderTokens {
  id: string; label: string; today: TokenCounts; cumulative: TokenCounts
  unreported_calls: number
  breakdown_coverage?: CoverageReport
}
export interface TokenUsageReport {
  auxiliary?: import('./auxiliary-model.ts').AuxiliaryUsage[]
  started_at?: string; date: string; timezone: 'Asia/Hong_Kong'
  today: TokenCounts; cumulative: TokenCounts; providers: ProviderTokens[]
  breakdown_coverage?: CoverageReport
  telemetry?: UsageTelemetry
  agents?: Record<string, UsageTelemetry>
}
const calls = family<UsageCall>('cluster-token-call:')
const counters = family<TokenCounts>('cluster-token-counter:')
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const zero = (): TokenCounts => ({ input_tokens: 0, output_tokens: 0, total_tokens: 0 })
const day = (at: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
const valid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
function counts(input: unknown, output: unknown, breakdown?: Partial<TokenCounts>): TokenCounts | undefined {
  if (!valid(input) || !valid(output) || !Number.isSafeInteger(input + output)) return
  const result: TokenCounts = { input_tokens: input, output_tokens: output, total_tokens: input + output }
  for (const field of details) if (valid(breakdown?.[field]) && breakdown[field]! <= (field === 'cached_input_tokens' ? input : output)) result[field] = breakdown[field]
  return result
}
const add = (target: TokenCounts, value: TokenCounts) => {
  target.input_tokens += value.input_tokens; target.output_tokens += value.output_tokens; target.total_tokens += value.total_tokens
  for (const field of details) if (value[field] !== undefined) target[field] = (target[field] ?? 0) + value[field]!
}
/** Provider input includes cache; reasoning is already inside output. */
export const codexTokens = (value: any) => counts(value?.inputTokens, value?.outputTokens, { cached_input_tokens: value?.cachedInputTokens, reasoning_output_tokens: value?.reasoningOutputTokens })
export const apiTokens = (value: any) => counts(value?.prompt_tokens ?? value?.input_tokens, value?.completion_tokens ?? value?.output_tokens, {
  cached_input_tokens: value?.prompt_tokens_details?.cached_tokens ?? value?.prompt_cache_hit_tokens ?? value?.input_tokens_details?.cached_tokens ?? value?.cached_input_tokens,
  reasoning_output_tokens: value?.completion_tokens_details?.reasoning_tokens ?? value?.output_tokens_details?.reasoning_tokens ?? value?.reasoning_tokens ?? value?.reasoning_output_tokens,
})
/** AGY's final total is authoritative; cache and thinking are breakdowns, not extra charges. */
export function agyTokens(value: any): TokenCounts | undefined {
  const total = value?.total_tokens ?? value?.totalTokens
  const output = value?.output_tokens ?? value?.outputTokens
  const breakdown: Partial<TokenCounts> = {
    cached_input_tokens: value?.cache_read_tokens ?? value?.cached_read_tokens ?? value?.cachedReadTokens ?? value?.cached_input_tokens,
    reasoning_output_tokens: value?.thinking_tokens ?? value?.thought_tokens ?? value?.thoughtTokens ?? value?.thinkingTokens ?? value?.reasoning_output_tokens,
  }
  if (valid(total) && valid(output)) return counts(total - output, output, breakdown)
  const fallback = apiTokens(value)
  return fallback ? counts(fallback.input_tokens, fallback.output_tokens, {
    cached_input_tokens: breakdown.cached_input_tokens ?? fallback.cached_input_tokens,
    reasoning_output_tokens: breakdown.reasoning_output_tokens ?? fallback.reasoning_output_tokens,
  }) : undefined
}
/** Claude and DSH report uncached input separately from cache reads/writes. */
export function disjointTokens(value: any, format: 'claude' | 'dsh'): TokenCounts | undefined {
  const input = format === 'claude' ? value?.input_tokens : value?.inputTokens
  const rawRead = format === 'claude' ? value?.cache_read_input_tokens : value?.cacheReadTokens
  const read = rawRead ?? 0
  const write = (format === 'claude' ? value?.cache_creation_input_tokens : value?.cacheWriteTokens) ?? 0
  if (!valid(input) || !valid(read) || !valid(write)) return
  const reasoning = format === 'dsh' ? value?.reasoningTokens : undefined
  return counts(input + read + write, format === 'claude' ? value?.output_tokens : value?.outputTokens, {
    ...(rawRead !== undefined ? { cached_input_tokens: rawRead } : {}),
    ...(reasoning !== undefined ? { reasoning_output_tokens: reasoning } : {}),
  })
}
/** Streaming snapshots and the final run aggregate replace one another, rather than being added twice. */
export function cliTokenReporter(configuration: ReasoningConfiguration | undefined, format: 'claude' | 'agy') {
  const snapshots = new Map<string, TokenCounts>()
  let lastStepContext: number | undefined
  let contextWindow: number | undefined
  return (value: any, id?: string, meta?: Pick<TokenUsageUpdate, 'context_window' | 'last_context_tokens' | 'aggregate'>) => {
    if (!configuration?.on_token_usage) return
    const reportedWindow = meta?.context_window ?? value?.context_window ?? value?.contextWindow
    if (valid(reportedWindow) && reportedWindow > 0) contextWindow = reportedWindow
    const next = format === 'claude' ? disjointTokens(value, 'claude') : agyTokens(value)
    if (!id || !next) {
      const lastContext = meta?.last_context_tokens ?? lastStepContext
      configuration.on_token_usage({
        id: 'cli-run', kind: 'request', counts: next,
        ...(contextWindow ? { context_window: contextWindow } : {}),
        ...(lastContext ? { last_context_tokens: lastContext } : meta?.aggregate ? { aggregate: true } : {}),
      })
      return
    }
    const previous = snapshots.get(id)
    const cached = next.cached_input_tokens !== undefined || previous?.cached_input_tokens !== undefined
      ? Math.max(next.cached_input_tokens ?? 0, previous?.cached_input_tokens ?? 0) : undefined
    const reasoning = next.reasoning_output_tokens !== undefined || previous?.reasoning_output_tokens !== undefined
      ? Math.max(next.reasoning_output_tokens ?? 0, previous?.reasoning_output_tokens ?? 0) : undefined
    const merged = counts(Math.max(next.input_tokens, previous?.input_tokens ?? 0), Math.max(next.output_tokens, previous?.output_tokens ?? 0), {
      ...(cached !== undefined ? { cached_input_tokens: cached } : {}),
      ...(reasoning !== undefined ? { reasoning_output_tokens: reasoning } : {}),
    })!
    snapshots.set(id, merged)
    if (merged.input_tokens > 0) lastStepContext = merged.input_tokens
    const total = zero()
    let allCached = true, allReasoning = true
    for (const usage of snapshots.values()) {
      total.input_tokens += usage.input_tokens; total.output_tokens += usage.output_tokens; total.total_tokens += usage.total_tokens
      if (usage.cached_input_tokens !== undefined) total.cached_input_tokens = (total.cached_input_tokens ?? 0) + usage.cached_input_tokens
      else if (usage.input_tokens > 0) allCached = false
      if (usage.reasoning_output_tokens !== undefined) total.reasoning_output_tokens = (total.reasoning_output_tokens ?? 0) + usage.reasoning_output_tokens
      else if (usage.output_tokens > 0) allReasoning = false
    }
    if (!allCached) delete total.cached_input_tokens
    if (!allReasoning) delete total.reasoning_output_tokens
    const lastContext = meta?.last_context_tokens ?? lastStepContext
    configuration.on_token_usage({
      id: 'cli-run', kind: 'request', counts: total, model_request_id: id,
      ...(contextWindow ? { context_window: contextWindow } : {}),
      ...(lastContext ? { last_context_tokens: lastContext } : {}),
    })
  }
}
export function tokenProvider(configuration: ReasoningConfiguration): { id: string; label: string } {
  const runtime = configuration.agent.runtime
  if (runtime === 'codex_app_server') return { id: 'openai', label: 'OpenAI' }
  if (runtime === 'claude_cli') return { id: 'anthropic', label: 'Anthropic' }
  if (runtime === 'antigravity_cli') return { id: 'google', label: 'Google' }
  if (runtime === 'dsh') return { id: 'deepseek', label: 'DeepSeek' }
  if (isLocalRuntime(runtime)) return { id: runtime, label: configuration.runtime.label || '本地模型' }
  let host = ''
  try { host = new URL(configuration.runtime.path).hostname.toLowerCase() } catch { /* Invalid endpoints never produce attributed tokens. */ }
  if (host === 'api.deepseek.com') return { id: 'deepseek', label: 'DeepSeek' }
  if (host === 'api.openai.com') return { id: 'openai', label: 'OpenAI' }
  if (host === 'api.anthropic.com') return { id: 'anthropic', label: 'Anthropic' }
  if (['generativelanguage.googleapis.com', 'aiplatform.googleapis.com'].includes(host)) return { id: 'google', label: 'Google' }
  return { id: `api:${host || 'unconfigured'}`, label: host || '自定义模型 API' }
}

/** One durable record per invocation and a cursor per cumulative native thread. Existing SQLite KV, no new database. */
export function meteredReasoner(store: Store, adapter: Reasoner): Reasoner {
  return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities, async run(role, input, schema, signal, configuration, session, observe) {
    if (!configuration || signal.aborted) return adapter.run(role, input, schema, signal, configuration, session, observe)
    const provider = tokenProvider(configuration), key = calls(randomUUID()), now = new Date().toISOString()
    const row: UsageCall = { provider: provider.id, label: provider.label, started_at: now, days: {}, reported: false, incomplete: false,
      task_id: configuration.task_id, agent_id: configuration.agent.id, ticket_id: configuration.ticket_id,
      runtime: configuration.agent.runtime, input_id: configuration.input_id,
      model: configuration.agent.model || configuration.runtime.model || undefined,
      reasoning_effort: configuration.agent.reasoning_effort || undefined }
    const bind = (turn: { thread_id?: string; turn_id?: string }) => {
      if (turn.thread_id) row.thread_id = turn.thread_id
      if (turn.turn_id) row.turn_id = turn.turn_id
      store.set(key, row)
    }
    const requests = new Map<string, TokenCounts>()
    const start = performance.now()
    const toolIds = new Set<string>(), modelIds = new Set<string>()
    let userInputs: number | undefined, first: number | undefined
    const invoked = (id: string) => { modelIds.add(id); first ??= Math.round(performance.now() - start) }
    if (row.task_id) row.work_spans = []
    store.set(key, row)
    const timed = { ...configuration, [workClock]: trackWork(store, key, row, signal) }
    const ask = configuration.ask_user
    if (ask) timed.ask_user = questions => excludeWait(timed, () => ask(questions))
    const peer = configuration.wait_for_peer
    if (peer) timed.wait_for_peer = () => excludeWait(timed, peer)
    const review = session?.review_read
    const monitored = session && { ...session,
      ...review && { review_read: ((scope, lifetime) => excludeWait(timed, () => review(scope, lifetime))) as typeof review },
      request(method: string, params: Record<string, unknown>, requestSignal?: AbortSignal) {
        // A notification is asynchronous. The worker can keep running other tools while its card is open.
        if (requestSignal && method === 'item/tool/requestUserInput' && params.source === 'codex_agent_message')
          return session.request(method, params, requestSignal)
        return excludeWait(timed, () => requestSignal ? session.request(method, params, requestSignal) : session.request(method, params))
      }, event(type: string, data: Record<string, any>, thread?: string) {
      session.event(type, data, thread)
      const track = (id: unknown) => { if (typeof id === 'string' && id) toolIds.add(id) }
      if (type === 'native.tool') {
        track(data.call_id ?? data.toolCallId)
        if (Array.isArray(data.message?.content)) for (const block of data.message.content)
          if (block.type === 'tool_use' && block.name !== 'StructuredOutput') track(block.id)
      }
      if (type === 'item/started' || type === 'item/completed' || type === 'turn/completed') {
        const items = type === 'turn/completed' ? data.turn?.items : [data.item]
        if (Array.isArray(items)) for (const item of items)
          if (['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageView', 'imageGeneration'].includes(item?.type))
            track(item.id)
      }
    } }
    const report = (update: TokenUsageUpdate) => store.atomic(() => {
      if (update.model_request_id) invoked(update.model_request_id)
      if (update.kind === 'request' && update.id && update.id !== 'cli-run' && configuration.agent.runtime !== 'antigravity_cli') {
        if (!modelIds.has(update.id) && valid(update.new_user_inputs)) userInputs = (userInputs ?? 0) + update.new_user_inputs
        invoked(update.id)
      }
      if (update.kind === 'missing' || !update.counts) { row.incomplete = true; store.set(key, row); return }
      const next = counts(update.counts.input_tokens, update.counts.output_tokens, update.counts)
      if (!next || typeof update.id !== 'string' || !update.id || update.id.length > 1000) { row.incomplete = true; store.set(key, row); return }
      const counter = counters(hash(`${provider.id}:${configuration.agent.runtime}:${update.id}`))
      const previous = update.kind === 'request' ? requests.get(update.id) : store.get(counter)
      if (update.kind === 'baseline') { store.set(counter, next); return }
      if (!previous && update.kind === 'counter' && update.resumed) {
        // A resumed thread with no known baseline can contain pre-feature or external usage. Never charge its full history.
        store.set(counter, next); row.incomplete = true; store.set(key, row); return
      }
      const base = previous ?? zero()
      if (next.input_tokens < base.input_tokens || next.output_tokens < base.output_tokens) {
        row.incomplete = true; store.set(key, row); return
      }
      if (update.kind === 'request') requests.set(update.id, next)
      else store.set(counter, next)
      const delta = counts(next.input_tokens - base.input_tokens, next.output_tokens - base.output_tokens)!
      if (update.kind === 'counter' && delta.total_tokens > 0) invoked(JSON.stringify([update.id, next.total_tokens]))
      const at = new Date(), date = day(at)
      const coverage = (row.coverage_days ??= {})[date] ??= { cached_input_tokens: { known: false, unknown: false }, reasoning_output_tokens: { known: false, unknown: false } }
      for (const field of details) {
        const total = field === 'cached_input_tokens' ? 'input_tokens' : 'output_tokens'
        // A newly appearing detail is only a baseline. Its old cumulative value is never attributed to this interval.
        const before = previous?.[field] ?? (!previous ? 0 : undefined), after = next[field]
        const difference = before !== undefined && after !== undefined ? after - before : undefined
        if (difference !== undefined && difference >= 0 && difference <= delta[total]) {
          delta[field] = difference; coverage[field].known = true
        } else {
          if (delta[total] > 0 || after !== undefined) coverage[field].unknown = true
        }
      }
      if (valid(update.context_window) && update.context_window > 0) row.context_window = update.context_window
      if (valid(update.last_context_tokens) && update.last_context_tokens > 0) row.last_context_tokens = update.last_context_tokens
      else if (update.kind === 'request' && !update.aggregate && next.input_tokens > 0) row.last_context_tokens = next.input_tokens
      row.reported = true
      add(row.days[date] ??= zero(), delta)
      store.set(key, row)
    })
    let complete = false
    try {
      const result = await adapter.run(role, input, schema, signal, { ...timed, on_token_usage: report,
        on_tool_receipt: (thread, call) => toolIds.add(JSON.stringify([thread, call])) }, monitored,
        observe && (turn => { if (turn) bind(turn); observe(turn) }))
      bind(result)
      complete = true
      return result
    } finally {
      timed[workClock]?.finish()
      row.metrics = { new_user_inputs: userInputs ?? (complete ? 1 : null),
        tool_calls: complete || toolIds.size ? toolIds.size : null,
        model_requests: modelIds.size || null, first_ms: first ?? null, elapsed_ms: Math.round(performance.now() - start) }
      store.set(key, row)
    }
  } }
}

export function tokenUsage(store: Store, at = new Date(), filter: UsageFilter = {}): TokenUsageReport {
  const date = day(at), report: TokenUsageReport = { date, timezone: 'Asia/Hong_Kong', today: zero(), cumulative: zero(), providers: [] }
  const providers = new Map<string, ProviderTokens>()
  const coverage = new Map<string, { today: DetailCoverage; cumulative: DetailCoverage }>()
  const emptyCoverage = (): DetailCoverage => ({ cached_input_tokens: { known: false, unknown: false }, reasoning_output_tokens: { known: false, unknown: false } })
  const combined = { today: emptyCoverage(), cumulative: emptyCoverage() }
  const merge = (target: DetailCoverage, next: DetailCoverage) => { for (const field of details) { target[field].known ||= next[field].known; target[field].unknown ||= next[field].unknown } }
  const view = (source: DetailCoverage): Coverage => Object.fromEntries(details.map(field => [field, !source[field].known ? 'unknown' : source[field].unknown ? 'partial' : 'complete'])) as Coverage
  // Closed column list, bound values. Missing historical dimensions match only unfiltered totals.
  const fields = (['task_id', 'agent_id', 'runtime', 'input_id', 'thread_id', 'turn_id'] as const).filter(field => filter[field] !== undefined)
  const clauses = fields.map(field => " AND json_extract(value, '$." + field + "') = ?")
  const params: string[] = fields.map(field => filter[field]!)
  if (filter.ticket_id !== undefined) {
    const legacyInputs = (store.tickets.get(filter.ticket_id)?.assignments ?? []).map(item => item.id).filter(Boolean)
    if (legacyInputs.length > 0) {
      clauses.push(" AND (json_extract(value, '$.ticket_id') = ? OR (json_extract(value, '$.ticket_id') IS NULL AND json_extract(value, '$.input_id') IN (" + legacyInputs.map(() => '?').join(',') + ')))')
      params.push(filter.ticket_id, ...legacyInputs)
    } else {
      clauses.push(" AND json_extract(value, '$.ticket_id') = ?")
      params.push(filter.ticket_id)
    }
  }
  const where = clauses.join('')
  const telemetry: UsageTelemetry = { calls: 0 }
  const agentTelemetry = new Map<string, UsageTelemetry>()
  const telemetryThread = new WeakMap<UsageTelemetry, string>()
  const recordTelemetry = (target: UsageTelemetry, call: UsageCall) => {
    const metrics = target.metrics ??= { new_user_inputs: 0, tool_calls: 0, model_requests: 0, first_ms: null, elapsed_ms: 0 }
    if (!target.calls) metrics.first_ms = call.metrics?.first_ms ?? null
    for (const field of ['new_user_inputs', 'tool_calls', 'model_requests', 'elapsed_ms'] as const) {
      const value = call.metrics?.[field], total = metrics[field]
      metrics[field] = valid(value) && valid(total) ? total + value : null
    }
    target.calls++
    if (!target.last_call_at || call.started_at >= target.last_call_at) {
      const switched = (call.runtime && target.runtime && call.runtime !== target.runtime)
        || (call.model && target.model && call.model !== target.model)
      const prevThread = telemetryThread.get(target)
      const threadChanged = Boolean(call.thread_id && prevThread && call.thread_id !== prevThread)
      if (switched) { delete target.context_window; delete target.last_context_tokens }
      else if (threadChanged) delete target.last_context_tokens
      target.last_call_at = call.started_at
      if (call.thread_id) telemetryThread.set(target, call.thread_id)
      if (call.model) target.model = call.model
      if (call.runtime) target.runtime = call.runtime
      if (call.reasoning_effort) target.reasoning_effort = call.reasoning_effort
      if (valid(call.context_window) && call.context_window > 0) target.context_window = call.context_window
      if (valid(call.last_context_tokens) && call.last_context_tokens > 0) target.last_context_tokens = call.last_context_tokens
    }
  }
  for (const item of store.db.prepare("SELECT value FROM kv WHERE key GLOB 'cluster-token-call:*'" + where + " ORDER BY json_extract(value, '$.started_at') ASC").iterate(...params)) {
    const call = JSON.parse(String(item.value)) as UsageCall
    if (!report.started_at || call.started_at < report.started_at) report.started_at = call.started_at
    recordTelemetry(telemetry, call)
    if (filter.task_id !== undefined && filter.agent_id === undefined && call.agent_id) {
      let agent = agentTelemetry.get(call.agent_id)
      if (!agent) { agent = { calls: 0 }; agentTelemetry.set(call.agent_id, agent) }
      recordTelemetry(agent, call)
    }
    let provider = providers.get(call.provider)
    if (!provider) { provider = { id: call.provider, label: call.label, today: zero(), cumulative: zero(), unreported_calls: 0 }; providers.set(call.provider, provider); coverage.set(call.provider, { today: emptyCoverage(), cumulative: emptyCoverage() }) }
    if (call.days[date]) add(provider.today, call.days[date]!)
    for (const value of Object.values(call.days)) add(provider.cumulative, value)
    for (const [recordDate, value] of Object.entries(call.days)) {
      const recorded = call.coverage_days?.[recordDate] ?? Object.fromEntries(details.map(field => [field, { known: value[field] !== undefined, unknown: value[field] === undefined }])) as DetailCoverage
      merge(coverage.get(call.provider)!.cumulative, recorded)
      if (recordDate === date) merge(coverage.get(call.provider)!.today, recorded)
    }
    if (!call.reported || call.incomplete) provider.unreported_calls++
  }
  report.providers = [...providers.values()].sort((a, b) => a.label.localeCompare(b.label))
  for (const provider of report.providers) {
    add(report.today, provider.today); add(report.cumulative, provider.cumulative)
    const detail = coverage.get(provider.id)!
    provider.breakdown_coverage = { today: view(detail.today), cumulative: view(detail.cumulative) }
    merge(combined.today, detail.today); merge(combined.cumulative, detail.cumulative)
  }
  report.breakdown_coverage = { today: view(combined.today), cumulative: view(combined.cumulative) }
  if (!fields.some(field => field !== 'runtime') && filter.ticket_id === undefined) {
    const auxiliary = auxiliaryUsage(store, filter.runtime)
    if (auxiliary.length) report.auxiliary = auxiliary
  }
  if (fields.length > 0 || filter.ticket_id !== undefined) report.telemetry = telemetry
  if (filter.task_id !== undefined && filter.agent_id === undefined) report.agents = Object.fromEntries(agentTelemetry)
  return report
}
