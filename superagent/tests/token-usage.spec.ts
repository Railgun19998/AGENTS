import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Store } from '../src/app/store.ts'
import { apiTokens, codexTokens, agyTokens, cliTokenReporter, disjointTokens, meteredReasoner, tokenProvider, tokenUsage, type TokenUsageUpdate } from '../src/cluster/token-usage.ts'
import { formattedRun } from '../src/executor/adapters/output-format.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { CodexReasoner, type Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'
import { fetch } from 'undici'
import { clusterHost } from './fixtures/cluster.ts'
import { steeringHost } from './fixtures/steering.ts'

vi.mock('undici', async original => ({ ...await original<typeof import('undici')>(), fetch: vi.fn() }))
const cleanup: (() => void)[] = []
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) close() })
function database() {
  const directory = mkdtempSync(join(tmpdir(), 'agents-tokens-')), path = join(directory, 'state.sqlite'), store = new Store(path)
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }), () => store.close())
  return { store, path, directory }
}
const config = (runtime: ReasoningConfiguration['agent']['runtime'] = 'codex_app_server', path = ''): ReasoningConfiguration => ({
  runtime: { version: 0, path, model: 'chosen', api_key_env: '' }, proxy: { mode: 'direct', url: '', no_proxy: '' },
  agent: { id: 'test', version: 0, name: 'fixture', description: '', role: 'orchestrator', runtime, model: 'chosen', enabled: true, agent_md: '', skills: [], prompts: [] },
})
const counts = (input: number, output: number) => ({ input_tokens: input, output_tokens: output, total_tokens: input + output })
const update = (id: string, input: number, output: number, kind: TokenUsageUpdate['kind'] = 'request'): TokenUsageUpdate => ({ id, kind, counts: counts(input, output) })
const result = { thread_id: 'fixture', turn_id: 'turn', output: {} }
function adapter(updates: TokenUsageUpdate[], fail = false): Reasoner { return { run: async (_role, _input, _schema, _signal, configuration) => {
  for (const value of updates) configuration!.on_token_usage!(value)
  if (fail) throw new Error('after usage')
  return result
} } }
async function run(store: Store, updates: TokenUsageUpdate[], configuration = config(), fail = false) {
  return meteredReasoner(store, adapter(updates, fail)).run('orchestrator', 'private prompt', {}, new AbortController().signal, configuration)
}
it('normalizes cache and reasoning fields according to each runtime, preserving real zero and unknown', () => {
  expect(codexTokens({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 80, reasoningOutputTokens: 10 })).toEqual({ ...counts(100, 20), cached_input_tokens: 80, reasoning_output_tokens: 10 })
  expect(apiTokens({ prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 80, completion_tokens_details: { reasoning_tokens: 10 } })).toEqual({ ...counts(100, 20), cached_input_tokens: 80, reasoning_output_tokens: 10 })
  expect(disjointTokens({ input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 80, cache_creation_input_tokens: 10 }, 'claude')).toEqual({ ...counts(100, 20), cached_input_tokens: 80 })
  expect(disjointTokens({ input_tokens: 10, output_tokens: 20 }, 'claude')).toEqual(counts(10, 20))
  expect(disjointTokens({ inputTokens: 10, outputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 10, reasoningTokens: 5 }, 'dsh')).toEqual({ ...counts(100, 20), cached_input_tokens: 80, reasoning_output_tokens: 5 })
  expect(agyTokens({ input_tokens: 100, output_tokens: 20, total_tokens: 120, thinking_tokens: 15, cache_read_tokens: 80 })).toEqual({ ...counts(100, 20), cached_input_tokens: 80, reasoning_output_tokens: 15 })
  expect(agyTokens({ inputTokens: 20, outputTokens: 10, cachedReadTokens: 50, cachedWriteTokens: 0, thoughtTokens: 5, totalTokens: 80 })).toEqual({ ...counts(70, 10), cached_input_tokens: 50, reasoning_output_tokens: 5 })
  expect(agyTokens({ inputTokens: 20, outputTokens: 10, cachedReadTokens: 0, totalTokens: 30 })).toEqual({ ...counts(20, 10), cached_input_tokens: 0 })
  expect(apiTokens({ prompt_tokens: 0, completion_tokens: 0 })).toEqual(counts(0, 0))
  for (const value of [undefined, {}, { prompt_tokens: '20', completion_tokens: 1 }, { prompt_tokens: -1, completion_tokens: 3 }, { prompt_tokens: Infinity, completion_tokens: 1 }]) expect(apiTokens(value)).toBeUndefined()
})
it('attributes by actual connection, merges official DeepSeek API/DSH, and keeps custom hosts separate', async () => {
  const { store } = database()
  for (const runtime of ['dsh', 'provider_api'] as const) await run(store, [update('call', 100, 10)], config(runtime, 'https://api.deepseek.com/v1'))
  await run(store, [update('call', 20, 5)], config('provider_api', 'https://gateway.example/v1'))
  expect(tokenUsage(store).providers).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'deepseek', cumulative: counts(200, 20) }),
    expect.objectContaining({ id: 'api:gateway.example', label: 'gateway.example', cumulative: counts(20, 5) }),
  ]))
  expect(tokenProvider(config('claude_cli')).id).toBe('anthropic')
  expect(tokenProvider(config('antigravity_cli')).id).toBe('google')
  expect(tokenProvider(config('provider_api', 'https://api.openai.com/v1')).id).toBe('openai')
  expect(JSON.stringify(tokenUsage(store))).not.toContain('private prompt')
})
it('filters durable agent, runtime and turn dimensions without allocating legacy usage or duplicating counts', async () => {
  const { store, path } = database()
  const legacy = { provider: 'deepseek', label: 'DeepSeek', started_at: '2025-01-01', reported: true, incomplete: false, days: { '2025-01-01': counts(1, 2) } }
  store.set('cluster-token-call:legacy', legacy)
  for (const [id, runtime, tokens] of [['alpha','dsh',10], ['beta','dsh',20], ['alpha','provider_api',30]] as const) {
    const cfg = config(runtime, 'https://api.deepseek.com/v1')
    cfg.agent.id = id; cfg.input_id = 'input-' + tokens
    const worker = adapter([update('call', tokens, 0), update('call', tokens, 0)])
    await meteredReasoner(store, { run: async (...args) => ({ ...await worker.run(...args), turn_id: 'turn-' + tokens }) })
      .run('orchestrator', 'private prompt', {}, new AbortController().signal, cfg)
  }
  const reopened = new Store(path); cleanup.push(() => reopened.close())
  const totals = (filter: Parameters<typeof tokenUsage>[2]) => tokenUsage(reopened, new Date(), filter).cumulative
  expect(totals({})).toEqual(counts(61, 2))
  expect(totals({ agent_id: 'alpha' })).toEqual(counts(40, 0))
  expect(totals({ runtime: 'dsh' })).toEqual(counts(30, 0))
  expect(totals({ agent_id: 'alpha', runtime: 'dsh', thread_id: 'fixture', turn_id: 'turn-10', input_id: 'input-10' })).toEqual(counts(10, 0))
  expect(totals({ runtime: 'dsh', turn_id: 'turn-30' })).toEqual(counts(0, 0))
  expect(reopened.get('cluster-token-call:legacy')).toEqual(legacy)
  expect(reopened.keys('cluster-token-call:')).toHaveLength(4)
})
it('deduplicates cumulative notifications and preserves checkpoints and totals after reopening SQLite', async () => {
  const { store, path } = database()
  await run(store, [update('thread', 100, 10, 'counter'), update('thread', 100, 10, 'counter'), update('thread', 150, 20, 'counter')])
  const reopened = new Store(path); cleanup.push(() => reopened.close())
  await run(reopened, [{ ...update('thread', 180, 30, 'counter'), resumed: true }])
  expect(tokenUsage(reopened).cumulative).toEqual(counts(180, 30))
  await run(reopened, [update('thread', 170, 25, 'counter'), update('thread', 180, 30, 'counter')])
  expect(tokenUsage(reopened).cumulative.total_tokens).toBe(210)
})
it('excludes unowned resume history and uses explicit resume baselines without charging old tokens', async () => {
  const { store } = database()
  await run(store, [{ ...update('unknown-thread', 1000, 100, 'counter'), resumed: true }, { ...update('unknown-thread', 1050, 110, 'counter'), resumed: true }])
  await run(store, [update('known-thread', 5000, 1000, 'baseline'), { ...update('known-thread', 5100, 1010, 'counter'), resumed: true }])
  expect(tokenUsage(store).cumulative).toEqual(counts(150, 20))
  expect(tokenUsage(store).providers[0]!.unreported_calls).toBe(1)
})
it('counts reported usage before failure, marks missing usage, and distinguishes zero from missing', async () => {
  const { store } = database()
  await expect(run(store, [update('call', 100, 10)], config(), true)).rejects.toThrow('after usage')
  await run(store, [])
  await run(store, [update('zero', 0, 0)])
  await run(store, [update('first', 20, 5), { id: 'second', kind: 'missing' }])
  expect(tokenUsage(store).cumulative).toEqual(counts(120, 15))
  expect(tokenUsage(store).providers[0]!.unreported_calls).toBe(2)
})
it('groups each increment by Hong Kong calendar day across midnight', async () => {
  const { store } = database()
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-29T15:59:59Z'))
  await run(store, [update('one', 10, 2)])
  vi.setSystemTime(new Date('2026-11-29T16:00:00Z'))
  await run(store, [update('two', 20, 3)])
  expect(tokenUsage(store)).toMatchObject({ date: '2026-11-30', today: counts(20, 3), cumulative: counts(30, 5) })
})
it.each(['token-success', 'token-failure'])('collects real Codex stdio events for %s without counting cache twice or foreign threads', async scenario => {
  const { store, directory } = database()
  const native = new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/codex-server.mjs'), scenario], directory, timeout_ms: 5000 })
  const promise = meteredReasoner(store, native).run('researcher', 'ping', {}, new AbortController().signal, { ...config(), agent: { ...config().agent, model: '' } })
  if (scenario === 'token-failure') await expect(promise).rejects.toThrow('未成功结束')
  else await promise
  expect(tokenUsage(store).cumulative).toEqual({ ...counts(160, 20), cached_input_tokens: 80, reasoning_output_tokens: 10 })
})
it('counts Claude stream snapshots once and replaces them with the final run aggregate', async () => {
  const { store, directory } = database()
  const native = new NativeCli('claude_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'claude', 'token-usage'], timeout_ms: 5000 })
  await meteredReasoner(store, native).run('analyst', 'check', {}, new AbortController().signal, { ...config('claude_cli'), task_id: 'claude-task' },
    { directory, network_access: true, read_only: false, event: () => {}, request: async () => ({}) })
  const report = tokenUsage(store, new Date(), { task_id: 'claude-task', agent_id: 'test' })
  expect(report.cumulative).toEqual({ ...counts(160, 20), cached_input_tokens: 100 })
  expect(report.telemetry).toMatchObject({ last_context_tokens: 80, context_window: 200000 })
})
it('preserves breakdowns and single-step context across CLI snapshots, aggregate results, format repairs and thread switches', async () => {
  const { store } = database()
  const events: TokenUsageUpdate[] = []
  const reporter = cliTokenReporter({ ...config('antigravity_cli'), on_token_usage: u => events.push(u) }, 'agy')
  reporter({ total_tokens: 110, output_tokens: 10, cache_read_tokens: 60, thinking_tokens: 4 }, 'step:1')
  reporter({ total_tokens: 160, output_tokens: 20, cache_read_tokens: 110, thinking_tokens: 6 }, 'step:2')
  reporter({ total_tokens: 270, output_tokens: 30, cache_read_tokens: 170, thinking_tokens: 10 }, undefined, { aggregate: true })
  expect(events.at(-1)).toMatchObject({
    counts: { input_tokens: 240, output_tokens: 30, total_tokens: 270, cached_input_tokens: 170, reasoning_output_tokens: 10 },
    last_context_tokens: 140,
  })

  // Format repair charges tokens without overwriting the main session's context window or occupancy.
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-17T10:00:00Z'))
  const taskCfg = { ...config('antigravity_cli'), task_id: 'ctx-task' }
  const wrapped = meteredReasoner(store, {
    run: (_role, _input, schema, signal, cfg) => formattedRun(schema, signal, 5000, cfg, undefined,
      async () => {
        cfg?.on_token_usage?.({ id: 'main', kind: 'request', counts: { input_tokens: 50000, output_tokens: 500, total_tokens: 50500, cached_input_tokens: 40000 },
          context_window: 1000000, last_context_tokens: 48000 })
        return { output: 'not json', thread_id: 'th-1', turn_id: 't-1' }
      },
      async (_prompt, _sig, repairCfg) => {
        repairCfg?.on_token_usage?.({ id: 'repair', kind: 'request', counts: { input_tokens: 3000, output_tokens: 200, total_tokens: 3200, cached_input_tokens: 0 },
          context_window: 128000, last_context_tokens: 3000 })
        return { output: { ok: true }, thread_id: 'th-repair', turn_id: 't-repair' }
      }),
  })
  await wrapped.run('orchestrator', 'hi', { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }, new AbortController().signal, taskCfg)
  let report = tokenUsage(store, new Date(), { task_id: 'ctx-task', agent_id: 'test' })
  expect(report.cumulative).toMatchObject({ input_tokens: 53000, output_tokens: 700, cached_input_tokens: 40000 })
  expect(report.telemetry).toMatchObject({ context_window: 1000000, last_context_tokens: 48000 })

  // A new native thread with multi-step aggregate usage clears stale last_context_tokens while retaining same-model context_window.
  vi.setSystemTime(new Date('2026-12-17T10:01:00Z'))
  await meteredReasoner(store, {
    run: async (_r, _i, _s, _sig, cfg) => {
      cfg?.on_token_usage?.({ id: 'agg', kind: 'request', counts: { input_tokens: 900000, output_tokens: 1000, total_tokens: 901000, cached_input_tokens: 800000 }, aggregate: true })
      return { output: {}, thread_id: 'th-2', turn_id: 't-2' }
    },
  }).run('orchestrator', 'hi', {}, new AbortController().signal, taskCfg)
  report = tokenUsage(store, new Date(), { task_id: 'ctx-task', agent_id: 'test' })
  expect(report.telemetry?.context_window).toBe(1000000)
  expect(report.telemetry?.last_context_tokens).toBeUndefined()
})
it('records API response usage before rejecting invalid model output', async () => {
  const { store } = database()
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ id: 'response', usage: { prompt_tokens: 100, completion_tokens: 20 }, choices: [{ message: { content: 'bad JSON' } }] })) as never)
  const native = new ProviderReasoner({ apiKey: () => undefined })
  await expect(meteredReasoner(store, native).run('orchestrator', 'ping', {}, new AbortController().signal, config('provider_api', 'https://api.deepseek.com/v1'))).rejects.toThrow()
  expect(tokenUsage(store).providers[0]).toMatchObject({ id: 'deepseek', cumulative: counts(100, 20) })
})
it('serves only aggregate provider data through the existing HTTP authorization boundary', async () => {
  const host = clusterHost(); cleanup.push(() => host.close())
  await run(host.store, [update('one', 50, 10)])
  const response = await host.request('GET', 'token-usage')
  expect(response.status).toBe(200); expect(response.body.cumulative).toEqual(counts(50, 10))
  expect(JSON.stringify(response.body)).not.toContain('thread_id')
  expect((await host.request('GET', 'token-usage?agent_id=test&runtime=codex_app_server&turn_id=turn')).body.cumulative).toEqual(counts(50, 10))
  expect((await host.request('GET', 'token-usage?agent_id=other')).body.cumulative).toEqual(counts(0, 0))
  expect((await host.request('GET', 'token-usage', undefined, { 'x-orchestrator-request': undefined })).status).toBe(403)
})
it('meters actual master planning through the Orchestrator entry point', async () => {
  const host = clusterHost({ run: async (_role, _input, _schema, _signal, configuration) => {
    configuration!.on_token_usage!(update('master', 40, 10))
    return { ...result, output: { title: '统计验收', steps: [{ id: 'one', role: 'analyst', title: '检查', acceptance: '证据', depends_on: [] }] } }
  } })
  cleanup.push(() => host.close())
  const response = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '合成计划', mode: 'plan' }, { 'idempotency-key': 'tokens-master' })
  expect(response.status).toBe(200)
  await vi.waitFor(() => expect(host.store.cluster.groups.get(response.body.task.id)?.planning?.state).toBe('completed'))
  expect(tokenUsage(host.store).cumulative).toEqual(counts(40, 10))
})
it('meters approved native dispatch without changing its authorization or completion path', async () => {
  const host = steeringHost('unused', { run: async (_role, _input, _schema, _signal, configuration) => {
    configuration!.on_token_usage!(update('worker', 80, 20))
    return { ...result, output: { state: 'ready', summary: '合成工作项完成' } }
  } })
  try {
    host.start()
    await vi.waitFor(() => expect(tokenUsage(host.store).cumulative).toEqual(counts(80, 20)))
    await vi.waitFor(() => expect(host.store.db.prepare("SELECT COUNT(*) AS n FROM effect WHERE kind='execute'").get()!.n).toBe(0))
    expect(tokenUsage(host.store).providers[0]!.id).toBe('openai')
  } finally { await host.close() }
})
