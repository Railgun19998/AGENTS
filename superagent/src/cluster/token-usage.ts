/** AGENTS-only usage accounting. No prompts, credentials, model calls or global CLI log scans. */
import { createHash, randomUUID } from 'node:crypto'
import type { Store } from '../app/store.ts'
import { family } from '../kv.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import type { ReasoningConfiguration } from './configuration-model.ts'
import { isLocalRuntime } from './model.ts'

export interface TokenCounts { input_tokens: number; output_tokens: number; total_tokens: number }
export interface TokenUsageUpdate {
  id: string; counts?: TokenCounts
  kind: 'request' | 'counter' | 'baseline' | 'missing'
  resumed?: boolean
}
interface UsageCall {
  provider: string; label: string; started_at: string
  days: Record<string, TokenCounts>; reported: boolean; incomplete: boolean
}
export interface ProviderTokens {
  id: string; label: string; today: TokenCounts; cumulative: TokenCounts
  unreported_calls: number
}
export interface TokenUsageReport {
  started_at?: string; date: string; timezone: 'Asia/Hong_Kong'
  today: TokenCounts; cumulative: TokenCounts; providers: ProviderTokens[]
}
const calls = family<UsageCall>('cluster-token-call:')
const counters = family<TokenCounts>('cluster-token-counter:')
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const zero = (): TokenCounts => ({ input_tokens: 0, output_tokens: 0, total_tokens: 0 })
const day = (at: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
const valid = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
function counts(input: unknown, output: unknown): TokenCounts | undefined {
  if (!valid(input) || !valid(output) || !Number.isSafeInteger(input + output)) return
  return { input_tokens: input, output_tokens: output, total_tokens: input + output }
}
const add = (target: TokenCounts, value: TokenCounts) => {
  target.input_tokens += value.input_tokens; target.output_tokens += value.output_tokens; target.total_tokens += value.total_tokens
}
/** Provider input includes cache; reasoning is already inside output. */
export const codexTokens = (value: any) => counts(value?.inputTokens, value?.outputTokens)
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
    const row: UsageCall = { provider: provider.id, label: provider.label, started_at: now, days: {}, reported: false, incomplete: false }
    const requests = new Map<string, TokenCounts>()
    store.set(key, row)
    const report = (update: TokenUsageUpdate) => store.atomic(() => {
      if (update.kind === 'missing' || !update.counts) { row.incomplete = true; store.set(key, row); return }
      const next = counts(update.counts.input_tokens, update.counts.output_tokens)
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
      row.reported = true
      add(row.days[date] ??= zero(), delta)
      store.set(key, row)
    })
    return adapter.run(role, input, schema, signal, { ...configuration, on_token_usage: report }, session, observe)
  } }
}

export function tokenUsage(store: Store, at = new Date()): TokenUsageReport {
  const date = day(at), report: TokenUsageReport = { date, timezone: 'Asia/Hong_Kong', today: zero(), cumulative: zero(), providers: [] }
  const providers = new Map<string, ProviderTokens>()
  for (const item of store.db.prepare("SELECT value FROM kv WHERE key GLOB 'cluster-token-call:*'").iterate()) {
    const call = JSON.parse(String(item.value)) as UsageCall
    if (!report.started_at || call.started_at < report.started_at) report.started_at = call.started_at
    let provider = providers.get(call.provider)
    if (!provider) { provider = { id: call.provider, label: call.label, today: zero(), cumulative: zero(), unreported_calls: 0 }; providers.set(call.provider, provider) }
    if (call.days[date]) add(provider.today, call.days[date]!)
    for (const value of Object.values(call.days)) add(provider.cumulative, value)
    if (!call.reported || call.incomplete) provider.unreported_calls++
  }
  report.providers = [...providers.values()].sort((a, b) => a.label.localeCompare(b.label))
  for (const provider of report.providers) { add(report.today, provider.today); add(report.cumulative, provider.cumulative) }
  return report
}
