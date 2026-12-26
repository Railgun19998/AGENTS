import type { Store } from '../app/store.ts'
import type { AuxiliaryUsage } from './auxiliary-model.ts'
import { auxiliaryDigest } from './auxiliary-cache.ts'

type Dimension = Pick<AuxiliaryUsage, 'runtime' | 'model' | 'feature' | 'label'>
export type Measured = Partial<Pick<AuxiliaryUsage, 'input_tokens' | 'output_tokens' | 'cached_input_tokens'>>
const prefix = 'auxiliary-usage:'
const isCount = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
export function providerMeasurement(usage: any): Measured {
  const input = usage?.prompt_tokens ?? usage?.input_tokens
  const output = usage?.completion_tokens ?? usage?.output_tokens
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? usage?.input_tokens_details?.cached_tokens ?? usage?.cached_input_tokens
  return { input_tokens: isCount(input) ? input : null, output_tokens: isCount(output) ? output : null,
    cached_input_tokens: isCount(cached) && (!isCount(input) || cached <= input) ? cached : null }
}
export function recordAuxiliary(store: Store, { feature, runtime, label, model }: Dimension,
  call?: { success: boolean; duration_ms: number; counts: Measured }) {
  const key = prefix + auxiliaryDigest([feature, runtime, model])
  const row: AuxiliaryUsage = store.get<AuxiliaryUsage>(key) ?? {
    feature, runtime, label, model, calls: 0, successes: 0, failures: 0, duration_ms: 0,
    input_tokens: null, output_tokens: null, cached_input_tokens: null, cache_hits: 0, unreported_calls: 0, unreported_cache_calls: 0,
  }
  if (!call) row.cache_hits++
  else {
    row.calls++
    if (call.success) row.successes++
    else row.failures++
    row.duration_ms += call.duration_ms
    if (call.counts.input_tokens == null || call.counts.output_tokens == null) row.unreported_calls++
    if (row.unreported_cache_calls !== undefined && !isCount(call.counts.cached_input_tokens)) row.unreported_cache_calls++
    for (const field of ['input_tokens', 'output_tokens', 'cached_input_tokens'] as const) {
      const value = call.counts[field]
      if (isCount(value)) row[field] = (row[field] ?? 0) + value
    }
  }
  store.set(key, row)
}
export function auxiliaryUsage(store: Store, runtime?: string) {
  return store.keys(prefix).map(key => store.get<AuxiliaryUsage>(key)!).filter(row => !runtime || row.runtime === runtime)
}
