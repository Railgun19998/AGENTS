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
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
})
function run(kind: 'master' | 'worker' | 'conda', scenario: string, timeout_ms = 15_000) {
  const base = resolve('.cache/agy-retry-tests')
  mkdirSync(base, { recursive: true })
  root = mkdtempSync(join(base, 'run-'))
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('HOME', root)
  const options = { binary: process.execPath, prefix: [resolve('tests/fixtures/agy-startup-server.mjs'), root, scenario], directory: root, timeout_ms }
  const controller = new AbortController(), event = vi.fn(), progress = vi.fn(), submission = vi.fn()
  const role = kind === 'master' ? 'orchestrator' : 'researcher'
  const config: ReasoningConfiguration = {
    runtime: { version: 1, model: 'synthetic', path: process.execPath, api_key_env: '' },
    agent: { id: role, role, name: role, version: 1, runtime: 'antigravity_cli', enabled: true, model: '', description: '', agent_md: '', skills: [], prompts: [] },
    prompt_purpose: kind === 'master' ? 'result' : undefined, on_progress: progress,
  }
  const session: NativeSession = { directory: root, read_only: false, network_access: false, permission_mode: 'auto',
    environment: kind === 'conda' ? { kind: 'conda', executable: process.execPath, prefix: root } : undefined,
    event, submission, request: vi.fn() }
  const adapter = kind === 'master' ? new AgyReasoner(options) : new NativeCli('antigravity_cli', options)
  const result = adapter.run(role, 'synthetic', { type: 'object' }, controller.signal, config, kind === 'master' ? undefined : session)
  const trace = (method: string) => readFileSync(join(root, 'trace'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(row => row.method === method)
  return { result, trace, event, progress, submission, controller }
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
    expect(h.trace('session/set_mode').map(row => row.mode)).toEqual(Array(2).fill(kind === 'master' ? 'plan' : 'auto'))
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
}, 20_000)

it('cancels during backoff without starting another process', async () => {
  const h = run('worker', 'persistent')
  const outcome = h.result.catch(error => error)
  await vi.waitFor(() => expect(h.progress).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('启动重试') })), { timeout: 4000 })
  h.controller.abort()
  expect((await outcome).message).toContain('取消')
  expect(h.trace('spawn')).toHaveLength(1)
  expect(h.trace('session/prompt')).toEqual([])
})

it('respects the overall deadline and does not start a retry without time to finish setup', async () => {
  const h = run('worker', 'persistent', 1400)
  await expect(h.result).rejects.toMatchObject({ kind: 'config_disconnect', message: expect.stringContaining('剩余时间不足') })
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
  expect(h.trace('spawn')).toHaveLength(1)
  expect(h.trace('session/prompt')).toHaveLength(1)
})

it('does not retry a rejected model even with a coincident configuration EOF', async () => {
  const h = run('worker', 'reject-model')
  await expect(h.result).rejects.toMatchObject({ kind: 'model_rejected' })
  expect(h.trace('spawn')).toHaveLength(1)
  expect(h.trace('session/prompt')).toEqual([])
})
