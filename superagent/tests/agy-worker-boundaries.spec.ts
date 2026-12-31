import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { agyNative } from '../src/executor/adapters/agy-native.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { BeforePromptTimeout, NativeSessionUnavailable, type NativeSession } from '../src/executor/adapters/native-session.ts'
const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).reverse().forEach(close => close()))
function fixture(scenario: string, request: NativeSession['request'], controller = new AbortController(), permission_mode: NativeSession['permission_mode'] = 'ask', resumed_thread?: string) {
  const directory = mkdtempSync(join(tmpdir(), 'agy-permission-')), audit = join(directory, 'events.jsonl'), events = vi.fn()
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const native = new NativeCli('antigravity_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/agy-permission-audit-server.mjs'), scenario, audit], timeout_ms: 5000 })
  const result = native.run('analyst', 'synthetic metadata and permission fixture', {}, controller.signal, undefined,
    { directory, permission_mode, resumed_thread, network_access: false, read_only: false, event: events, request })
  const trace = () => existsSync(audit) ? readFileSync(audit, 'utf8').trim().split('\n').map(line => JSON.parse(line).event) : []
  return { result, trace, events }
}
function boot(scenario: string, controller = new AbortController(), timeout_ms = 7000) {
  const directory = mkdtempSync(join(tmpdir(), 'agy-boot-')), audit = join(directory, 'events.jsonl')
  cleanup.push(() => rmSync(directory, { recursive: true, force: true, maxRetries: 4 }))
  const result = agyNative('本次身份：analyst\nsynthetic', {}, controller.signal, undefined, {
    directory, permission_mode: 'ask', network_access: false, read_only: false, event: vi.fn(), request: vi.fn(),
  }, { binary: process.execPath, directory, prefix: [resolve('tests/fixtures/agy-permission-audit-server.mjs'), scenario, audit],
    timeout_ms, startup_timeout_ms: 750, instructions: '本次身份：analyst，JSON Schema' })
  const trace = () => existsSync(audit) ? readFileSync(audit, 'utf8').trim().split('\n').map(line => JSON.parse(line).event) : []
  return { result, trace }
}
it('reaps a stalled initialization and sends exactly one prompt on the second attempt', async () => {
  const h = boot('boot-once')
  await h.result
  expect(h.trace().filter(x => x === 'initialize')).toHaveLength(2)
  expect(h.trace().filter(x => x === 'session/prompt')).toHaveLength(1)
})
it('reports the exact setup RPC and loads the same session after a mode stall', async () => {
  const h = boot('boot-mode')
  await expect(h.result).rejects.toBeInstanceOf(BeforePromptTimeout)
  await expect(h.result).rejects.toThrow(/第 2 次，等待 session\/set_mode.*initialize.*session\/load/)
  expect(h.trace()).toEqual(['initialize','session/new','session/set_mode','initialize','session/load','session/set_mode'])
})
it('never replays a timed out prompt', async () => {
  const h = boot('boot-sent', undefined, 1600)
  await expect(h.result).rejects.toThrow('原生 AGY 调用超时')
  expect(h.trace()).toEqual(['initialize','session/new','session/set_mode','session/prompt'])
})
it('never replays a submitted prompt after abrupt disconnect', async () => {
  const h = boot('boot-disconnect')
  await expect(h.result).rejects.toThrow('提前退出')
  expect(h.trace()).toEqual(['initialize','session/new','session/set_mode','session/prompt'])
})
it('stops immediately when a pending initialization is cancelled', async () => {
  const control = new AbortController(), h = boot('boot-stuck', control)
  await vi.waitFor(() => expect(h.trace()).toEqual(['initialize']))
  control.abort()
  await expect(h.result).rejects.toThrow('取消')
  expect(h.trace()).toEqual(['initialize'])
})
it('requires declared append capability before sending a native goal', async () => {
  const h = fixture('missing-append', async () => ({ decision: 'decline' }))
  await expect(h.result).rejects.toThrow('systemPrompt.append')
  expect(h.trace()).toEqual([])
})
it('proves host approval precedes the single synthetic operation', async () => {
  let answer!: (value: unknown) => void
  const request = vi.fn<NativeSession['request']>(() => new Promise(resolve => { answer = resolve }))
  const h = fixture('approval', request)
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  expect(h.trace()).toEqual(['prompt', 'permission-request'])
  answer({ decision: 'accept' }); await h.result
  expect(h.trace()).toEqual(['prompt', 'permission-request', 'allow-once', 'synthetic-operation'])
})
it.each(['denied', 'cancel', 'foreign-permission', 'missing-once', 'expired'])('leaves no synthetic operation after %s', async scenario => {
  const controller = new AbortController()
  let answer!: (value: unknown) => void
  const request = vi.fn<NativeSession['request']>(() => scenario === 'expired' ? Promise.reject(new Error('grant revoked')) : scenario === 'cancel'
    ? new Promise(resolve => { answer = resolve }) : Promise.resolve({ decision: 'decline' }))
  const h = fixture(scenario === 'expired' ? 'approval' : scenario, request, controller)
  const outcome = h.result.catch(error => error)
  if (scenario === 'cancel') { await vi.waitFor(() => expect(request).toHaveBeenCalledOnce()); controller.abort(); answer({ decision: 'accept' }) }
  await outcome
  expect(h.trace()).not.toContain('synthetic-operation')
  expect(h.trace()).not.toContain('allow-once')
  if (['foreign-permission', 'missing-once'].includes(scenario)) expect(request).not.toHaveBeenCalled()
})
it('classifies the observed auth failure without alleging a sandbox cause or sending a goal', async () => {
  const h = fixture('auth-required', async () => ({ decision: 'accept' }), undefined, 'auto')
  await expect(h.result).rejects.toThrow('需要登录验证')
  await expect(h.result).rejects.toThrow('未登录，或代理/网络异常导致静默刷新令牌失败')
  expect(h.trace()).toEqual([])
  expect(h.events).toHaveBeenCalledWith('session.diagnostic', expect.objectContaining({ category: 'authentication_required', requested_mode: 'auto', prompt_sent: false }))
})
it('reloads the original session after incomplete startup and submits once under auto', async () => {
  const h = fixture('partial-once', vi.fn(), undefined, 'auto')
  await expect(h.result).resolves.toMatchObject({ thread_id: 'native-cli' })
  expect(h.trace()).toEqual(['prompt'])
  expect(h.events).toHaveBeenCalledWith('session.diagnostic', expect.objectContaining({ category: 'startup_incomplete', prompt_sent: false }))
  expect(h.events).toHaveBeenCalledWith('session.permissions', { mode: 'auto', native_mode: 'default', reviewer: 'host' })
})
it.each(['partial-always', 'empty-modes'])('stops after two incomplete setups without sending a prompt (%s)', async scenario => {
  const h = fixture(scenario, vi.fn(), undefined, 'auto', 'native-cli')
  await expect(h.result).rejects.toThrow(/启动配置不完整.*第 2 次.*未发送/)
  expect(h.events.mock.calls.filter(([type]) => type === 'session.started')).toHaveLength(2)
  expect(h.trace()).toEqual([])
})
it('fails closed on a missing interactive mode and unsupported client capabilities', async () => {
  const missing = fixture('missing-default', async () => ({ decision: 'accept' }), undefined, 'auto')
  await expect(missing.result).rejects.toThrow('权限模式 default')
  expect(missing.events.mock.calls.filter(([type]) => type === 'session.started')).toHaveLength(1)
  expect(missing.events).toHaveBeenCalledWith('session.diagnostic', expect.objectContaining({ category: 'mode_unavailable' }))
  expect(missing.trace()).toEqual([])
  const unsupported = fixture('unsupported-client', async () => ({ decision: 'accept' }))
  await expect(unsupported.result).rejects.toThrow('未接入的客户端能力')
  expect(unsupported.trace()).not.toContain('synthetic-operation')
})
it.each(['missing-load', 'missing-other', 'missing-conflict', 'load-disabled'] as const)('correlates an AGY missing session to the specific load request (%s)', async scenario => {
  const h = fixture(scenario, async () => ({}), undefined, 'auto', 'worker-42')
  const error = await h.result.catch(error => error)
  expect(error).toBeInstanceOf(Error)
  expect(error instanceof NativeSessionUnavailable).toBe(scenario === 'missing-load' || scenario === 'load-disabled')
  if (error instanceof NativeSessionUnavailable) expect(error.thread).toBe('worker-42')
  expect(h.trace()).toEqual([])
  expect(h.events.mock.calls.some(([type]) => type === 'session.started')).toBe(false)
})
it('keeps authentication failures on session/load before prompts and never exposes native error data', async () => {
  const h = fixture('auth-required', async () => ({ decision: 'accept' }), undefined, 'auto', 'new-synthetic-session')
  await expect(h.result).rejects.toThrow('代理/网络异常导致静默刷新令牌失败')
  expect(h.trace()).toEqual([])
  expect(JSON.stringify(h.events.mock.calls)).not.toContain('private-refresh-token-sentinel')
})
it('preserves the original full-mode auth error and launch flags', async () => {
  const h = fixture('auth-required-full', async () => ({ decision: 'accept' }), undefined, 'full')
  await expect(h.result).rejects.toThrow('原生 AGY 协议请求失败（-32000）。')
  expect(h.events.mock.calls.some(([type]) => type === 'session.diagnostic')).toBe(false)
  expect(h.trace()).toEqual([])
})
