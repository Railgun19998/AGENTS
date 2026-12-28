import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { agyBannerAccount, agyCommandData, agyMetadataCommand, agyAccountBanner } from '../src/cluster/agy-metadata.ts'
const { terminal } = vi.hoisted(() => ({ terminal: vi.fn() }))
vi.mock('node-pty', () => ({ spawn: terminal }))
const directories: string[] = [], proxy = { mode: 'manual' as const, url: 'http://127.0.0.1:7890', no_proxy: 'localhost' }
const options = (scenario: string) => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-metadata-')); directories.push(directory)
  return { prefix: [resolve('tests/fixtures/agy-metadata-server.mjs'), scenario], directory, timeout_ms: 3000 }
}
beforeEach(() => terminal.mockReset())
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })
it('queries a native metadata command with the saved proxy and explicitly enabled slash handling', async () => {
  expect(await agyMetadataCommand(process.execPath, 'credits', proxy, options('proxy'))).toEqual({ remaining_credits: 0 })
})
it.each(['old', 'model', 'foreign', 'broken', 'logged-out'])('rejects %s metadata instead of falling back to an inference answer', async scenario => {
  await expect(agyMetadataCommand(process.execPath, 'usage', proxy, options(scenario))).rejects.toThrow()
})
it.each(['network', 'timeout', 'rate_limited'])('classifies a native %s without passing private diagnostics to the host', async reason => {
  const failure = await agyMetadataCommand(process.execPath, 'usage', proxy, options(reason)).catch(error => error)
  expect(failure).toMatchObject({ status: 'unavailable', reason })
  expect(String(failure) + JSON.stringify(failure)).not.toContain('fixture-private')
})
it('requires an empty conversation, zero model turns and zero tokens on every accepted envelope', () => {
  const envelope = { status: 'SUCCESS', conversation_id: '', num_turns: 0, usage: { total_tokens: 0 }, command: { name: 'usage', data: { groups: [] } } }
  expect(agyCommandData(envelope, 'usage')).toEqual({ groups: [] })
  for (const change of [{ status: 'ERROR' }, { conversation_id: 'other' }, { num_turns: 1 }, { usage: { total_tokens: 1 } }, { command: { name: 'credits' } }])
    expect(() => agyCommandData({ ...envelope, ...change }, 'usage')).toThrow()
})
it('recognizes split CLI banner updates without treating model effort as a subscription plan', () => {
  expect(agyBannerAccount('other@example.com (Google AI Pro)')).toEqual({})
  expect(agyBannerAccount('\x1b[32mAntigravity CLI 1.5.20\x1b[0m\r\nuser@example.com\nGemini Model (High)')).toEqual({ email: 'user@example.com' })
  expect(agyBannerAccount('Antigravity CLI 1.5.20\nuser@example.com\nModel (High)\x1b[3;48H (Google AI Pro)')).toEqual({ email: 'user@example.com', plan: 'Google AI Pro' })
})
it('reads only its own hidden terminal, answers capability queries, and closes it without sending a prompt', async () => {
  const writes: string[] = [], kill = vi.fn(), dispose = vi.fn()
  terminal.mockReturnValue({ kill, write: (value: string) => writes.push(value),
    onData: (read: (value: string) => void) => { queueMicrotask(() => {
      read('\x1b[6n\x1b[c'); read('Antigravity CLI 1.5.20\nuser@example.com\n (Google AI Pro)')
    }); return { dispose } }, onExit: () => ({ dispose }) })
  expect(await agyAccountBanner('configured-agy.exe', proxy, options('success'))).toEqual({ email: 'user@example.com', plan: 'Google AI Pro' })
  expect(writes).toEqual(['\x1b[1;1R', '\x1b[?1;2c']); expect(kill).toHaveBeenCalledOnce(); expect(dispose).toHaveBeenCalledTimes(2)
  expect(terminal).toHaveBeenCalledWith('configured-agy.exe', expect.not.arrayContaining(['--print']), expect.objectContaining({ env: expect.objectContaining({ HTTPS_PROXY: proxy.url }) }))
  const args = terminal.mock.calls[0]![1] as string[], settings = JSON.parse(args.at(-1)!)
  expect(settings).toMatchObject({ title: { enabled: false }, statusLine: { enabled: false }, notifications: false, toolPermission: 'strict' })
})
it('closes an owned terminal on timeout even when the CLI never supplies account information', async () => {
  const kill = vi.fn()
  terminal.mockReturnValue({ kill, onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }) })
  expect(await agyAccountBanner('configured-agy.exe', proxy, { ...options('success'), timeout_ms: 10 })).toEqual({})
  expect(kill).toHaveBeenCalledOnce()
})
