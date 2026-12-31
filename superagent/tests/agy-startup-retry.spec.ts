import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

// Skip only Conda activation. Exercise the actual Windows launcher, two PIDs, stdio and cleanup.
vi.mock('node:child_process', async original => {
  const cp = await original<typeof import('node:child_process')>()
  return { ...cp, spawn: (file: string, args: string[], options: import('node:child_process').SpawnOptions) =>
    cp.spawn(file, file === process.execPath && args[0] === 'run' ? args.slice(5) : args, options) }
})

let root: string
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})
function run(kind: 'master' | 'worker' | 'conda' | 'executor' | 'verifier', scenario: string, timeout_ms = 15_000) {
  const base = resolve('.cache/agy-retry-tests')
  mkdirSync(base, { recursive: true })
  root = mkdtempSync(join(base, 'run-'))
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('HOME', root)
  const options = { binary: process.execPath, prefix: [resolve('tests/fixtures/agy-startup-server.mjs'), root, scenario], directory: root, timeout_ms }
  const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const decisions = () => warnings.mock.calls.map(([line]) => String(line))
    .filter(line => line.startsWith('[agy.model-setup] ')).map(line => JSON.parse(line.slice(line.indexOf('{'))))
  const controller = new AbortController(), event = vi.fn(), progress = vi.fn(), submission = vi.fn()
  const role = kind === 'master' ? 'orchestrator' : kind === 'executor' || kind === 'verifier' ? kind : 'researcher'
  const resume = scenario === 'masked-eof' ? 'original' : undefined
  const config: ReasoningConfiguration = {
    runtime: { version: 1, model: 'synthetic', path: process.execPath, api_key_env: '' },
    agent: { id: role, role, name: role, version: 1, runtime: 'antigravity_cli', enabled: true, model: '', description: '', agent_md: '', skills: [], prompts: [] },
    prompt_purpose: kind === 'master' ? 'result' : undefined, on_progress: progress,
    text_session: kind === 'master' && resume ? { id: resume, key: 'existing', started: vi.fn() } : undefined,
  }
  const session: NativeSession = { directory: root, read_only: kind === 'verifier', network_access: false,
    permission_mode: kind === 'verifier' ? 'ask' : 'auto', resumed_thread: resume,
    ...(kind === 'executor' || kind === 'verifier' ? { no_subagents: true, formal_worker: true } : {}),
    environment: kind === 'conda' ? { kind: 'conda', executable: process.execPath, prefix: root } : undefined,
    event, submission, request: vi.fn() }
  const adapter = kind === 'master' ? new AgyReasoner(options) : new NativeCli('antigravity_cli', options)
  const result = adapter.run(role, 'synthetic', { type: 'object' }, controller.signal, config, kind === 'master' ? undefined : session)
  const trace = (method: string) => readFileSync(join(root, 'trace'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(row => row.method === method)
  return { result, trace, event, progress, submission, controller, decisions }
}

it.each(['worker', 'master', ...process.platform === 'win32' ? ['conda' as const] : []] as const)(
  'recovers a log-only disconnect for %s with a fresh guard and a single submission', async kind => {
    const h = run(kind, 'once')
    await expect(h.result).resolves.toMatchObject({ output: { ok: true }, thread_id: 'original' })
    const launches = h.trace('spawn')
    expect(launches).toHaveLength(2)
    expect(launches[0].leases).not.toEqual(launches[1].leases)
    for (const launch of launches) {
      expect(launch.leases).toHaveLength(1)
      expect(launch.sandbox).toBe(true)
      if (kind === 'master') expect(launch).toMatchObject({ agent: 'cluster-text', strict: 'strict', pinned: true })
    }
    expect(h.trace('session/new')).toHaveLength(1)
    expect(h.trace('session/load')).toEqual([{ method: 'session/load', session: 'original' }])
    expect(h.trace('session/set_mode').map(row => row.mode)).toEqual(Array(2).fill(kind === 'master' ? 'plan' : 'default'))
    expect(h.trace('session/prompt')).toHaveLength(1)
    if (kind !== 'master') expect(h.submission.mock.calls.flat()).toEqual(['starting', 'sending', 'accepted'])
    expect(JSON.stringify([h.progress.mock.calls, h.event.mock.calls])).not.toContain('private.invalid')
  }, 15_000)

it.each(['profile-fallback', 'profile-missing'])('stops before session/prompt for a successful ACP response with %s', async scenario => {
  const h = run('master', scenario)
  await expect(h.result).rejects.toThrow('本轮内容尚未发送')
  expect(h.trace('session/new')).toHaveLength(1)
  expect(h.trace('session/set_model')).toEqual([])
  expect(h.trace('session/prompt')).toEqual([])
  expect(h.trace('spawn')).toHaveLength(1)
})

it.each(['profile-ready', 'profile-delayed'])('accepts the creating handler’s positive agent script marker despite unrelated CLI warnings (%s)', async scenario => {
  const h = run('master', scenario)
  await expect(h.result).resolves.toMatchObject({ output: { ok: true }, thread_id: 'original' })
  expect(h.trace('session/prompt')).toHaveLength(1)
})

it('stops after three backed-off retries without ever submitting a prompt', async () => {
  const h = run('master', 'persistent')
  await expect(h.result).rejects.toMatchObject({ kind: 'config_disconnect', message: expect.stringContaining('已自动重试 3 次') })
  const launches = h.trace('spawn')
  expect(launches).toHaveLength(4)
  for (const [i, wait] of [500, 1000, 2000].entries()) expect(launches[i + 1].at - launches[i].at).toBeGreaterThanOrEqual(wait - 20)
  expect(h.trace('session/load')).toHaveLength(3)
  expect(h.trace('session/prompt')).toEqual([])
  expect(h.decisions().map(row => [row.retry_count, row.retry_delay_ms, row.no_retry_reason])).toEqual([
    [0, 500, null], [1, 1000, null], [2, 2000, null], [3, null, 'retry_limit'],
  ])
}, 20_000)

it('cancels during backoff without starting another process', async () => {
  const h = run('worker', 'persistent')
  const outcome = h.result.catch(error => error)
  await vi.waitFor(() => expect(h.progress).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('启动重试') })), { timeout: 4000 })
  h.controller.abort()
  expect((await outcome).message).toContain('取消')
  expect(h.decisions().at(-1)).toMatchObject({ no_retry_reason: 'cancelled', retry_count: 0 })
  expect(h.trace('spawn')).toHaveLength(1)
  expect(h.trace('session/prompt')).toEqual([])
})

it('records cancellation while the failed peer is flushing its native log', async () => {
  const h = run('worker', 'cancel-flush')
  const outcome = h.result.catch(error => error)
  await vi.waitFor(() => expect(h.trace('flush')).toHaveLength(1), { interval: 10, timeout: 3000 })
  h.controller.abort()
  expect((await outcome).message).toContain('取消')
  expect(h.decisions()).toMatchObject([{ no_retry_reason: 'cancelled', retry_delay_ms: null }])
  expect(h.trace('spawn')).toHaveLength(1)
  expect(h.trace('session/prompt')).toHaveLength(0)
})

it('respects the overall deadline and does not start a retry without time to finish setup', async () => {
  const h = run('worker', 'persistent', 1400)
  await expect(h.result).rejects.toMatchObject({ kind: 'config_disconnect', message: expect.stringContaining('剩余时间不足') })
  expect(h.decisions()).toMatchObject([{ no_retry_reason: 'deadline', retry_delay_ms: null }])
  expect(h.trace('spawn')).toHaveLength(1)
})

it('stops on a subsequent invalid model and preserves the real attempt count', async () => {
  const h = run('worker', 'then-invalid')
  await expect(h.result).rejects.toMatchObject({ kind: 'model_rejected', message: expect.stringContaining('已自动重试 1 次') })
  expect(h.trace('spawn')).toHaveLength(2)
  expect(h.trace('session/prompt')).toEqual([])
})

it('never replays a matching error received after session/prompt', async () => {
  const h = run('master', 'submitted')
  await expect(h.result).rejects.toThrow('-32602')
  expect(h.decisions()).toMatchObject([{ prompt_sent: true, log_match: 'not_checked', no_retry_reason: 'already_submitted' }])
  expect(h.trace('spawn')).toHaveLength(1)
  expect(h.trace('session/prompt')).toHaveLength(1)
})

it.each(['master', 'executor', 'verifier', ...process.platform === 'win32' ? ['conda' as const] : []] as const)(
  'recovers invalid model with same-request EOF on an existing %s session', async kind => {
    const h = run(kind, 'masked-eof')
    await expect(h.result).resolves.toMatchObject({ output: { ok: true }, thread_id: 'original' })
    expect(h.trace('spawn')).toHaveLength(2)
    expect(h.trace('session/new')).toHaveLength(0)
    expect(h.trace('session/load').map(row => row.session)).toEqual(['original', 'original'])
    expect(h.trace('session/set_model').map(row => row.model)).toEqual(['synthetic', 'synthetic'])
    expect(h.trace('session/set_mode').map(row => row.mode)).toEqual(Array(2).fill(kind === 'master' || kind === 'verifier' ? 'plan' : 'default'))
    expect(h.trace('session/prompt')).toEqual([{ method: 'session/prompt', session: 'original' }])
    expect(h.decisions()).toMatchObject([{ rpc_evidence: 'model_rejected', log_match: 'network', classification: 'network',
      prompt_sent: false, retry_count: 0, retry_delay_ms: 500, no_retry_reason: null }])
    expect(JSON.stringify([h.decisions(), h.progress.mock.calls, h.event.mock.calls])).not.toMatch(/private\.invalid|private-error-sentinel|server\.go/)
    if (kind !== 'master') expect(h.submission.mock.calls.flat()).toEqual(['starting', 'sending', 'accepted'])
  })

it('does not retry a genuine model rejection even with a prior configuration EOF', async () => {
  const h = run('worker', 'reject-model')
  await expect(h.result).rejects.toMatchObject({ kind: 'model_rejected' })
  expect(h.decisions()).toMatchObject([{ log_match: 'model_rejected', no_retry_reason: 'model_rejected' }])
  expect(h.trace('spawn')).toHaveLength(1)
  expect(h.trace('session/prompt')).toEqual([])
})

it.each([
  ['background', 'no_match', 'insufficient_evidence'],
  ['stderr-only', 'unavailable', 'insufficient_evidence'],
  ['missing-log', 'unavailable', 'insufficient_evidence'],
  ['log-prompt', 'prompt_seen', 'prompt_seen'],
  ['log-auth', 'authentication', 'authentication'],
  ['auth', 'network', 'authentication'],
  ['permission', 'network', 'permission'],
  ['quota', 'network', 'quota'],
  ['rate-limit', 'network', 'rate_limit'],
  ['missing-model', 'network', 'model_missing'],
  ['auth-detail', 'network', 'authentication'],
  ['denied-detail', 'network', 'permission'],
  ['quota-detail', 'network', 'quota'],
] as const)(
  'does not retry or submit with %s', async (scenario, log, stop) => {
    const h = run('worker', scenario)
    await expect(h.result).rejects.toThrow()
    expect(h.decisions()).toMatchObject([{ log_match: log, prompt_sent: log === 'prompt_seen', retry_count: 0,
      no_retry_reason: stop, retry_delay_ms: null }])
    expect(h.event).toHaveBeenCalledWith('session.diagnostic', expect.objectContaining({ log_match: log, no_retry_reason: stop }))
    expect(JSON.stringify([h.decisions(), h.event.mock.calls])).not.toMatch(/private\.invalid|private-error-sentinel/)
    expect(h.trace('spawn')).toHaveLength(1)
    expect(h.trace('session/prompt')).toHaveLength(0)
  })
