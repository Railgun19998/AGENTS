import { expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const adapter = (scenario: string) => new NativeCli('antigravity_cli', { binary: process.execPath,
  prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'agy', scenario], timeout_ms: 5000 })
const session = (extra: Partial<NativeSession> = {}): NativeSession => ({ directory: resolve('.'), permission_mode: 'ask',
  read_only: false, network_access: true, event: () => {}, request: async () => ({ decision: 'accept' }), ...extra })
const run = (scenario: string, scope = session(), signal = new AbortController().signal) =>
  adapter(scenario).run('analyst', 'Inspect the synthetic fixture.', {}, signal, undefined, scope)

it('waits for host approval and grants only the requested operation over the same ACP connection', async () => {
  let answer!: (value: unknown) => void
  const request = vi.fn<NativeSession['request']>(() => new Promise(resolve => { answer = resolve }))
  let finished = false
  const result = run('approval', session({ request })).then(value => { finished = true; return value })
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  expect(finished).toBe(false)
  expect(request.mock.calls[0]).toMatchObject(['item/commandExecution/requestApproval', { tool: 'Inspect fixture', arguments: { CommandLine: 'Write-Output fixture' } }])
  answer({ decision: 'accept' })
  await expect(result).resolves.toMatchObject({ thread_id: 'native-cli', output: { state: 'ready', summary: 'approved command completed' } })
})
it('reports a permission denial as blocked even when the native final answer is plain text', async () => {
  const event = vi.fn(), result = await run('denied', session({ event, request: async () => ({ decision: 'decline' }) }))
  expect(result.output).toMatchObject({ state: 'blocked', summary: expect.stringContaining('宿主审批未批准本次操作') })
  expect(result.output).toMatchObject({ summary: expect.stringContaining('Write-Output fixture') })
  expect(event).toHaveBeenCalledWith('permission.rejected', expect.objectContaining({ native_request_id: 'permission-1', reason: '宿主审批未批准本次操作。' }))
})
it('never substitutes a persistent grant when allow_once is unavailable', async () => {
  const request = vi.fn()
  await expect(run('missing-once', session({ request }))).resolves.toMatchObject({ output: { state: 'blocked' } })
  expect(request).not.toHaveBeenCalled()
  const result = await run('missing-once')
  expect(result.output).toMatchObject({ summary: expect.stringContaining('未提供单次允许选项') })
})
it('redacts sensitive parameter fields in the denial summary', async () => {
  const result = await run('denied-sensitive', session({ request: async () => ({ decision: 'decline' }) }))
  expect(JSON.stringify(result.output)).not.toContain('synthetic-sensitive-value')
  expect(JSON.stringify(result.output)).toContain('[redacted]')
})
it('cancels a pending approval without accepting its late answer', async () => {
  const controller = new AbortController()
  let answer!: (value: unknown) => void
  const request = vi.fn<NativeSession['request']>(() => new Promise(resolve => { answer = resolve }))
  const result = run('cancel', session({ request }), controller.signal)
  const rejected = expect(result).rejects.toThrow('取消')
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  controller.abort(); answer({ decision: 'accept' })
  await rejected
})
it('discards resumed history and returns only this turn', async () => {
  await expect(run('resume', session({ resumed_thread: 'old-session' }))).resolves.toMatchObject({ thread_id: 'old-session', output: { summary: 'native CLI verified' } })
})
it('rejects a permission request belonging to another session', async () => {
  const request = vi.fn()
  await expect(run('foreign-permission', session({ request }))).rejects.toThrow('编号不匹配')
  expect(request).not.toHaveBeenCalled()
})
it('does not approve execution tools in a read-only session', async () => {
  const request = vi.fn(), event = vi.fn()
  await expect(run('read-only', session({ request, event, read_only: true }))).resolves.toMatchObject({ output: { state: 'blocked', summary: expect.stringContaining('未发起人工审批') } })
  expect(request).not.toHaveBeenCalled()
  expect(event).toHaveBeenCalledWith('permission.rejected', expect.objectContaining({ kind: 'execute', reason: expect.stringContaining('执行范围为原生工具只读') }))
})
it.each([['malformed', '协议数据'], ['invalid-answer', '最终报告'], ['rpc-error', '协议请求失败（-32603）']] as const)(
  'distinguishes %s from permission denial', async (scenario, message) => {
    await expect(run(scenario)).rejects.toThrow(message)
  })
it('does not label event persistence failures as invalid model JSON', async () => {
  await expect(run('success', session({ event: () => { throw new Error('private storage detail') } }))).rejects.toThrow('事件保存失败')
})
it('stops a native permission-mode change instead of silently expanding an ask grant', async () => {
  await expect(run('mode-drift')).rejects.toThrow('改变了已批准的权限模式')
})
it('counts this prompt usage including cache, without adding thinking tokens or resumed history twice', async () => {
  const usage = vi.fn()
  await adapter('resume').run('analyst', 'synthetic check', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' },
    agent: { id: 'analyst', version: 0, name: '分析', description: '', role: 'analyst', runtime: 'antigravity_cli',
      model: '', enabled: true, agent_md: '', skills: [], prompts: [] }, on_token_usage: usage,
  }, session({ resumed_thread: 'old-session' }))
  expect(usage).toHaveBeenCalledTimes(1)
  expect(usage).toHaveBeenCalledWith({ id: expect.stringContaining('old-session:'), kind: 'request',
    counts: { input_tokens: 70, output_tokens: 10, total_tokens: 80 } })
})
