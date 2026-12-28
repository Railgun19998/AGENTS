/** Browser-persisted usage snapshots; reopening a view must not discard readings or cooldowns. */
import type { ProviderUsage } from '../cluster/usage-model.ts'
import type { TokenUsageReport } from '../cluster/token-usage.ts'
import { AUXILIARY_FEATURES } from '../cluster/auxiliary-model.ts'

interface Snapshot<T> { data?: T; failed: boolean; nextQuery: number }
function usageCache<T>(name: string, valid: (value: unknown) => boolean, interval: number) {
  const key = `agents.${name}.v1`
  let memory: Snapshot<T> | undefined, pending: Promise<Snapshot<T>> | undefined
  const read = (): Snapshot<T> | undefined => {
    let stored: string | null
    try { stored = localStorage.getItem(key) } catch { return memory /* Storage may be disabled. */ }
    try {
      const value = JSON.parse(stored ?? 'null')
      if (value && typeof value.failed === 'boolean' && Number.isFinite(value.nextQuery) && value.nextQuery >= 0
        && (value.data === undefined ? value.failed : valid(value.data))) return value
    } catch { /* Ignore malformed or incompatible snapshots. */ }
  }
  const load = (query: () => Promise<T>, fresh = false): Promise<Snapshot<T>> => {
    if (pending) return pending
    const previous = read()
    if (!fresh && previous && Date.now() < previous.nextQuery) return Promise.resolve(previous)
    pending = Promise.resolve().then(query).then(data => ({ data, failed: false, nextQuery: Date.now() + interval }),
      () => ({ data: previous?.data, failed: true, nextQuery: Date.now() + interval })).then(snapshot => {
      memory = snapshot
      try { localStorage.setItem(key, JSON.stringify(snapshot)) } catch { /* Retain the in-memory snapshot. */ }
      return snapshot
    }).finally(() => { pending = undefined })
    return pending
  }
  return { read, load }
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object'
const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string')
const optionalString = (value: unknown) => value === undefined || typeof value === 'string'
const numeric = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
const timestamp = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value))
function providers(value: unknown): boolean {
  return Array.isArray(value) && value.every(row => object(row)
    && ['id', 'label', 'source', 'detail', 'checked_at'].every(key => typeof row[key] === 'string')
    && (row.configured === undefined || typeof row.configured === 'boolean')
    && strings(row.runtimes) && strings(row.models) && ['quota', 'balance'].includes(String(row.kind))
    && typeof row.status === 'string' && ['available', 'stale', 'unconfigured', 'unavailable', 'unsupported'].includes(row.status)
    && (row.status === 'stale' ? timestamp(row.checked_at) && timestamp(row.failed_at)
      : row.failed_at === undefined || timestamp(row.failed_at))
    && Array.isArray(row.limits) && row.limits.every(limit => object(limit) && typeof limit.id === 'string'
      && typeof limit.label === 'string' && numeric(limit.remaining_percent) && optionalString(limit.resets_at))
    && Array.isArray(row.balances) && row.balances.every(balance => object(balance)
      && ['currency', 'total', 'topped_up', 'granted'].every(key => typeof balance[key] === 'string'))
    && (row.credits === undefined || object(row.credits) && typeof row.credits.unlimited === 'boolean' && optionalString(row.credits.balance)))
}
const counts = (value: unknown) => object(value) && numeric(value.total_tokens)
function tokens(value: unknown): boolean {
  return object(value) && typeof value.date === 'string' && value.timezone === 'Asia/Hong_Kong' && optionalString(value.started_at)
    && (value.auxiliary === undefined || Array.isArray(value.auxiliary) && value.auxiliary.every(row => object(row)
      && AUXILIARY_FEATURES.some(feature => feature === row.feature)
      && ['runtime', 'model', 'label'].every(key => typeof row[key] === 'string')
      && (row.unreported_cache_calls === undefined || numeric(row.unreported_cache_calls))
      && ['calls', 'successes', 'failures', 'duration_ms', 'cache_hits', 'unreported_calls'].every(key => numeric(row[key]))
      && ['input_tokens', 'output_tokens', 'cached_input_tokens'].every(key => row[key] === null || numeric(row[key]))))
    && counts(value.today) && counts(value.cumulative) && Array.isArray(value.providers)
    && value.providers.every(row => object(row) && typeof row.id === 'string' && typeof row.label === 'string'
      && numeric(row.unreported_calls) && counts(row.today) && counts(row.cumulative))
}
export const providerUsageCache = usageCache<ProviderUsage[]>('provider-usage', providers, 300000)
export const tokenUsageCache = usageCache<TokenUsageReport>('token-usage', tokens, 15000)
