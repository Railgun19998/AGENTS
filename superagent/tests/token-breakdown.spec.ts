import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { codexTokens, meteredReasoner, tokenUsage, type TokenUsageUpdate } from '../src/cluster/token-usage.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).reverse().forEach(close => close()))
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'worker-breakdown-')), store = new Store(join(dir, 'state.sqlite'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close())
  const settings = new ClusterSettings(store), configuration = { agent: { ...settings.agents()[0]!, runtime: 'codex_app_server' as const }, runtime: { version: 0, path: '', model: '', api_key_env: '' } }
  return { store, async run(updates: TokenUsageUpdate[]) {
    await meteredReasoner(store, { async run(_r, _i, _s, _a, config) {
      updates.forEach(update => config!.on_token_usage!(update)); return { output: {}, thread_id: 't', turn_id: 'u' }
    } }).run('analyst', '', {}, new AbortController().signal, configuration)
  } }
}
const sample = (id: string, input: number, output: number, cached?: number, reasoning?: number, kind: TokenUsageUpdate['kind'] = 'counter'): TokenUsageUpdate =>
  ({ id, kind, counts: { input_tokens: input, output_tokens: output, total_tokens: input + output,
    ...(cached !== undefined ? { cached_input_tokens: cached } : {}), ...(reasoning !== undefined ? { reasoning_output_tokens: reasoning } : {}) } })
it('collects actual Codex fields as included breakdowns and rejects impossible details without losing totals', () => {
  expect(codexTokens({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 80, reasoningOutputTokens: 10 })).toEqual({ input_tokens: 100, output_tokens: 20, total_tokens: 120, cached_input_tokens: 80, reasoning_output_tokens: 10 })
  expect(codexTokens({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 })).toEqual({ input_tokens: 0, output_tokens: 0, total_tokens: 0, cached_input_tokens: 0 })
  expect(codexTokens({ inputTokens: 10, outputTokens: 2, cachedInputTokens: 11, reasoningOutputTokens: -1 })).toEqual({ input_tokens: 10, output_tokens: 2, total_tokens: 12 })
})
it('persists independent breakdown deltas and duplicate snapshots without double counting totals', async () => {
  const h = fixture()
  await h.run([sample('t', 100, 20, 80, 10), sample('t', 100, 20, 80, 10), sample('t', 160, 30, 120, 15)])
  expect(tokenUsage(h.store).cumulative).toEqual({ input_tokens: 160, output_tokens: 30, total_tokens: 190, cached_input_tokens: 120, reasoning_output_tokens: 15 })
  expect(tokenUsage(h.store).breakdown_coverage?.cumulative).toEqual({ cached_input_tokens: 'complete', reasoning_output_tokens: 'complete' })
})
it('does not backfill unknown resumed detail baselines or old records with zero, then counts only new covered intervals', async () => {
  const h = fixture()
  await h.run([sample('legacy', 100, 10)])
  await h.run([{ ...sample('legacy', 150, 20, 100, 12), resumed: true }, { ...sample('legacy', 170, 25, 110, 14), resumed: true }])
  const report = tokenUsage(h.store)
  expect(report.cumulative).toMatchObject({ input_tokens: 170, output_tokens: 25, total_tokens: 195, cached_input_tokens: 10, reasoning_output_tokens: 2 })
  expect(report.breakdown_coverage?.cumulative).toEqual({ cached_input_tokens: 'partial', reasoning_output_tokens: 'partial' })
})
it('handles late fields, missing intervals, detail rollback and explicit reset without rewriting existing totals', async () => {
  const h = fixture()
  await h.run([sample('t', 100, 10), sample('t', 100, 10, 60, 5), sample('t', 120, 15, 70, 7), sample('t', 140, 20), sample('t', 160, 25, 90, 12), sample('t', 180, 30, 100, 14), sample('t', 170, 29, 1, 1)])
  expect(tokenUsage(h.store).cumulative).toMatchObject({ input_tokens: 180, output_tokens: 30, total_tokens: 210, cached_input_tokens: 20, reasoning_output_tokens: 4 })
  await h.run([sample('t', 0, 0, 0, 0, 'baseline'), sample('t', 10, 2, 0, 0)])
  expect(tokenUsage(h.store).cumulative).toMatchObject({ input_tokens: 190, output_tokens: 32, total_tokens: 222, cached_input_tokens: 20, reasoning_output_tokens: 4 })
})
