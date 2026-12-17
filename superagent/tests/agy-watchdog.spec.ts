import { afterEach, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { agyNative } from '../src/executor/adapters/agy-native.ts'
import { cleanupEnvironmentProcess, spawnEnvironment } from '../src/executor/adapters/environment-process.ts'
import type { LiveTurn } from '../src/executor/adapters/codex-reasoner.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'

vi.mock('../src/executor/adapters/environment-process.ts', () => ({ spawnEnvironment: vi.fn(), cleanupEnvironmentProcess: vi.fn() }))
vi.mock('../src/executor/adapters/agy-rule-cache.ts', () => ({
  acquireAgyRules: async () => ({ directory: process.cwd(), close: vi.fn() }),
}))
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })

async function fixture(stallFirst = false, request = vi.fn(), noClose = false) {
  vi.useFakeTimers()
  const progress = vi.fn(), event = vi.fn(), prompts: any[] = [], stop = vi.fn()
  const controller = new AbortController()
  let live!: LiveTurn, write!: (frame: object) => void, stderr!: PassThrough
  vi.mocked(spawnEnvironment).mockImplementation(() => {
    const stdout = new PassThrough(), stdin = new PassThrough()
    stderr = new PassThrough()
    const child = Object.assign(new EventEmitter(), { stdout, stdin, stderr, exitCode: null, pid: undefined })
    write = frame => { stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n') }
    stdin.on('data', data => {
      const { method, params, id } = JSON.parse(data.toString())
      if (!method) return
      if (stallFirst && !stop.mock.calls.length) return
      if (method === 'session/prompt') { prompts.push({ id, params }); return }
      write({ id, result: method === 'initialize' ? { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } }
        : { sessionId: 'original', modes: { availableModes: [{ id: 'default' }] } } })
    })
    vi.mocked(cleanupEnvironmentProcess).mockImplementationOnce(async target => { stop(); if (!noClose) target.emit('close') })
    return child as unknown as ReturnType<typeof spawnEnvironment>
  })
  const config = { agent: { id: 'analyst', runtime: 'antigravity_cli' }, runtime: {}, on_progress: progress } as unknown as ReasoningConfiguration
  const running = agyNative('synthetic task', {}, controller.signal, config, {
    directory: process.cwd(), read_only: false, network_access: false, event, request,
  }, { binary: 'synthetic', startup_timeout_ms: 50, idle_timeout_ms: 100, heartbeat_ms: 25, timeout_ms: 2000, steering_timeout_ms: 60 },
  turn => { if (turn) live = turn })
  const outcome = running.catch((error: Error) => error.message)
  await vi.advanceTimersByTimeAsync(stallFirst ? 51 : 1)
  const update = (text: string) => write({ method: 'session/update', params: { sessionId: 'original',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
  const finish = (index: number, sessionId = 'original') => write({ id: prompts[index].id, result: { sessionId, stopReason: 'end_turn' } })
  return { live, prompts, finish, write, update, progress, stderr, stop, event, outcome, controller }
}

it('expires silent generation despite local heartbeats, metadata and stderr, reaping without replay', async () => {
  const h = await fixture()
  await vi.advanceTimersByTimeAsync(70)
  h.update('')
  h.stderr.write('ECONNRESET password=synthetic-' + 'private'.repeat(2000))
  h.write({ method: 'session/update', params: { sessionId: 'original', update: { sessionUpdate: 'config_option_update' } } })
  await vi.advanceTimersByTimeAsync(31)
  expect(await h.outcome).toContain('生成空闲超时')
  expect(h.progress).toHaveBeenCalled()
  expect(h.event).toHaveBeenCalledWith('session.diagnostic', { category: 'stderr', hint: 'network', truncated: true, prompt_sent: true })
  expect(JSON.stringify([h.progress.mock.calls, h.event.mock.calls, await h.outcome])).not.toContain('private')
  expect(h.prompts).toHaveLength(1); expect(h.stop).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
it('retries only startup and lets long generation complete on real progress', async () => {
  const h = await fixture(true)
  for (const chunk of ['long', 'active', 'answer']) { await vi.advanceTimersByTimeAsync(80); h.update(chunk) }
  h.finish(0)
  expect(await h.outcome).toMatchObject({ output: 'longactiveanswer' })
  expect(h.prompts).toHaveLength(1); expect(h.stop).toHaveBeenCalledTimes(2)
})
it('never starts a replacement when the previous process did not confirm close', async () => {
  const h = await fixture(true, vi.fn(), true)
  await vi.advanceTimersByTimeAsync(5000)
  expect(await h.outcome).toContain('清理超时')
  expect(spawnEnvironment).toHaveBeenCalledOnce()
  expect(h.prompts).toEqual([])
})
it('keeps the absolute deadline even with continuous activity', async () => {
  const h = await fixture()
  for (let i = 0; i < 25; i++) { h.update('a'); await vi.advanceTimersByTimeAsync(80) }
  expect(await h.outcome).toContain('总时限'); expect(h.stop).toHaveBeenCalledOnce()
})
it('routes by original session and RPC ID while primary is pending, bounds missing receipts and rejects late steering', async () => {
  const h = await fixture()
  expect(h.event).toHaveBeenCalledWith('session.turn', { turn_id: h.live.turn_id })
  const a = await h.live.steer('first'), b = await h.live.steer('second'), c = await h.live.steer('third')
  expect([a.state,b.state,c.state]).toEqual(['queued','queued','queued'])
  expect(h.prompts.map(p => p.params.sessionId)).toEqual(Array(4).fill('original'))
  h.finish(2); h.finish(1, 'foreign')
  expect(await b.confirmation).toMatchObject({ state: 'delivered' })
  expect(await a.confirmation).toMatchObject({ state: 'unknown' })
  await vi.advanceTimersByTimeAsync(61)
  expect(await c.confirmation).toMatchObject({ state: 'unknown' })
  h.finish(3); h.update('ok'); h.finish(0)
  expect(await h.outcome).toMatchObject({ output: 'ok' })
  expect(await h.live.steer('late')).toMatchObject({ state: 'rejected' })
  expect(h.prompts).toHaveLength(4)
})
it('settles outstanding guidance on cancellation without waiting for primary', async () => {
  const h = await fixture(), ack = await h.live.steer('cancel')
  h.controller.abort()
  expect(await ack.confirmation).toMatchObject({ state: 'unknown' })
  expect(await h.outcome).toContain('取消')
  expect(h.stop).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0)
})
it('bounds a lost acknowledgement even after a valid primary reply and never resubmits it', async () => {
  const h = await fixture(), ack = await h.live.steer('follow up')
  h.update('done'); h.finish(0)
  await vi.advanceTimersByTimeAsync(61)
  expect(await ack.confirmation).toMatchObject({ state: 'unknown' })
  expect(await h.outcome).toMatchObject({ output: 'done' })
  expect(h.prompts).toHaveLength(2); expect(h.stop).toHaveBeenCalledOnce()
})
it('waits for genuine host approval, then restarts the idle deadline', async () => {
  let answer!: () => void
  const request = vi.fn(() => new Promise(resolve => { answer = () => resolve({ decision: 'accept' }) }))
  const h = await fixture(false, request)
  h.write({ id: 'approval', method: 'session/request_permission', params: { sessionId: 'original',
    toolCall: { toolCallId: 'test', kind: 'execute' }, options: [{ kind: 'allow_once', optionId: 'just-once' }] } })
  await vi.advanceTimersByTimeAsync(300)
  expect(request).toHaveBeenCalledOnce(); expect(h.stop).not.toHaveBeenCalled()
  answer()
  await vi.advanceTimersByTimeAsync(101)
  expect(await h.outcome).toContain('生成空闲超时')
  expect(h.stop).toHaveBeenCalledOnce()
})
