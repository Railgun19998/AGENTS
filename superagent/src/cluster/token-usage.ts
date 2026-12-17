/** AGENTS-only usage accounting. No prompts, credentials, model calls or global CLI log scans. */
import { createHash, randomUUID } from 'node:crypto'
import type { Store } from '../app/store.ts'
import { family } from '../kv.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import type { ReasoningConfiguration } from './configuration-model.ts'
import { isLocalRuntime } from './model.ts'

export interface TokenCounts { input_tokens: number; output_tokens: number; total_tokens: number; cached_input_tokens?: number; reasoning_output_tokens?: number }
type Detail = 'cached_input_tokens' | 'reasoning_output_tokens'
type Coverage = Record<Detail, 'complete' | 'partial' | 'unknown'>
type DetailCoverage = Record<Detail, { known: boolean; unknown: boolean }>
interface CoverageReport { today: Coverage; cumulative: Coverage }
const details: Detail[] = ['cached_input_tokens', 'reasoning_output_tokens']
export interface TokenUsageUpdate {
  id: string; counts?: TokenCounts
  kind: 'request' | 'counter' | 'baseline' | 'missing'
  resumed?: boolean
}
export interface UsageFilter {
  agent_id?: string; runtime?: string; input_id?: string; thread_id?: string; turn_id?: string
}
interface UsageCall extends UsageFilter {
  provider: string; label: string; started_at: string
  days: Record<string, TokenCounts>; reported: boolean; incomplete: boolean
  coverage_days?: Record<string, DetailCoverage>
}
export interface ProviderTokens {
  id: string; label: string; today: TokenCounts; cumulative: TokenCounts
  unreported_calls: number
  breakdown_coverage?: CoverageReport
}
export interface TokenUsageReport {
  started_at?: string; date: string; timezone: 'Asia/Hong_Kong'
  today: TokenCounts; cumulative: TokenCounts; providers: ProviderTokens[]
  breakdown_coverage?: CoverageReport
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
export const apiTokens = (value: any) => counts(value?.prompt_tokens ?? value?.input_tokens, value?.completion_tokens ?? value?.output_tokens)
/** AGY's final total is authoritative; cache and thinking are breakdowns, not extra charges. */
export function agyTokens(value: any): TokenCounts | undefined {
  if (valid(value?.total_tokens) && valid(value?.output_tokens)) return counts(value.total_tokens - value.output_tokens, value.output_tokens)
  return apiTokens(value)
}
/** Claude and DSH report uncached input separately from cache reads/writes. */
export function disjointTokens(value: any, format: 'claude' | 'dsh'): TokenCounts | undefined {
  const input = format === 'claude' ? value?.input_tokens : value?.inputTokens
  const read = (format === 'claude' ? value?.cache_read_input_tokens : value?.cacheReadTokens) ?? 0
  const write = (format === 'claude' ? value?.cache_creation_input_tokens : value?.cacheWriteTokens) ?? 0
  if (!valid(input) || !valid(read) || !valid(write)) return
  return counts(input + read + write, format === 'claude' ? value?.output_tokens : value?.outputTokens)
}
/** Streaming snapshots and the final run aggregate replace one another, rather than being added twice. */
export function cliTokenReporter(configuration: ReasoningConfiguration | undefined, format: 'claude' | 'agy') {
  const snapshots = new Map<string, TokenCounts>()
  return (value: any, id?: string) => {
    if (!configuration?.on_token_usage) return
    const next = format === 'claude' ? disjointTokens(value, 'claude') : agyTokens(value)
    if (!id || !next) { configuration.on_token_usage({ id: 'cli-run', kind: 'request', counts: next }); return }
    const previous = snapshots.get(id)
    snapshots.set(id, counts(Math.max(next.input_tokens, previous?.input_tokens ?? 0), Math.max(next.output_tokens, previous?.output_tokens ?? 0))!)
    const total = zero()
    for (const usage of snapshots.values()) add(total, usage)
    configuration.on_token_usage({ id: 'cli-run', kind: 'request', counts: total })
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
      agent_id: configuration.agent.id, runtime: configuration.agent.runtime, input_id: configuration.input_id }
    const bind = (turn: { thread_id?: string; turn_id?: string }) => {
      if (turn.thread_id) row.thread_id = turn.thread_id
      if (turn.turn_id) row.turn_id = turn.turn_id
      store.set(key, row)
    }
    const requests = new Map<string, TokenCounts>()
    store.set(key, row)
    const report = (update: TokenUsageUpdate) => store.atomic(() => {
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
      row.reported = true
      add(row.days[date] ??= zero(), delta)
      store.set(key, row)
    })
    const result = await adapter.run(role, input, schema, signal, { ...configuration, on_token_usage: report }, session,
      observe && (turn => { if (turn) bind(turn); observe(turn) }))
    bind(result)
    return result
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
  const fields = (['agent_id', 'runtime', 'input_id', 'thread_id', 'turn_id'] as const).filter(field => filter[field] !== undefined)
  const where = fields.map(field => " AND json_extract(value, '$." + field + "') = ?").join('')
  for (const item of store.db.prepare("SELECT value FROM kv WHERE key GLOB 'cluster-token-call:*'" + where).iterate(...fields.map(field => filter[field]!))) {
    const call = JSON.parse(String(item.value)) as UsageCall
    if (!report.started_at || call.started_at < report.started_at) report.started_at = call.started_at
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
  return report
}
