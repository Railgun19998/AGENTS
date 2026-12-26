/** The DSH parent/worker boundary retains one child, immutable live identity and explicit receipt stages. */
import { expect, it, vi } from 'vitest'
import type { LiveTurn } from '../src/executor/adapters/codex-reasoner.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
const state = vi.hoisted(() => ({ child: undefined as any, sent: [] as any[] }))
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>(), { EventEmitter } = await import('node:events')
  return { ...actual, fork: vi.fn(() => {
    const child = Object.assign(new EventEmitter(), { connected: true, exitCode: null as number | null, stdout: { resume() {} }, stderr: { resume() {} },
      send(message: any, callback?: (error: Error | null) => void) {
        state.sent.push(message); callback?.(null)
        if (message.type === 'run') queueMicrotask(() => child.emit('message', { type: 'turn', turn: { thread_id: 'worker-thread', turn_id: 'worker-loop', delivery: 'next_step' } }))
        if (message.type === 'steer') queueMicrotask(() => child.emit('message', { type: 'steer-result', id: message.id,
          result: { state: 'queued', code: 'next_step_queued', message: 'waiting' } }))
      } })
    state.child = child; state.sent = []; return child
  }) }
})
import { bindRuntime, enableRuntimePool, finishRuntime } from '../src/cluster/runtime-pool.ts'
import { DshReasoner } from '../src/executor/adapters/dsh-reasoner.ts'
import { extendHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
it('binds DSH tool evidence to the matching worker IPC result and sends the host schema marker', async () => {
  const adapter = new DshReasoner({ apiKey: () => 'fixture', timeout_ms: 3000 })
  const session: NativeSession = { scope_id: 'dispatch', worker_tools: { scope_id: 'dispatch' }, directory: '.',
    read_only: true, network_access: false, event() {}, request: async () => ({}) }
  const schema = extendHostEnvelope({ type: 'object' }, []).schema
  const run = async (matching: boolean) => {
    const running = adapter.run('analyst', '{}', schema, new AbortController().signal, config, session)
    await Promise.resolve() // Wait for the asynchronous native lease.
    const child = state.child, request = state.sent[0]!
    expect(request.hostEnvelope).toBe(true)
    expect(request.input).toBe('{}')
    child.emit('message', { type: 'result', runId: matching ? request.runId : 'stale', completedTool: true,
      result: { thread_id: 'worker-thread', turn_id: 'worker-loop', output: { response: { action: 'read_worker_originals' } } } })
    child.exitCode = 0; child.connected = false; child.emit('close', 0)
    await running
  }
  await run(false)
  expect(session.worker_tools?.succeeded).toBeUndefined()
  await run(true)
  expect(session.worker_tools?.succeeded).toBe(true)
})
it('retains a worker but rejects stale IPC, steering and previous-turn callbacks', async () => {
  const owner = {}, pool = enableRuntimePool(owner)
  const adapter = new DshReasoner({ apiKey: () => 'fixture', timeout_ms: 2000 })
  const run = async (id?: string) => {
    const usage = vi.fn(), settings = { ...config, on_token_usage: usage, text_session: { id, key: 'binding', started: vi.fn() } }
    bindRuntime(owner, settings, 'scope', 'binding', id)
    let live: LiveTurn | undefined
    const active = adapter.run('analyst', 'question', {}, new AbortController().signal, settings, undefined, current => { if (current) live = current })
    await Promise.resolve()
    const child = state.child, request = state.sent.at(-1)
    child.emit('message', { type: 'turn', runId: request.runId, turn: { thread_id: 'thread', turn_id: 'first' } })
    child.emit('message', { type: 'usage', runId: 'stale', usage: {} })
    child.emit('message', { type: 'usage', runId: request.runId, usage: {} })
    child.emit('message', { type: 'result', runId: request.runId, result: { thread_id: 'thread', turn_id: 'one', output: {} } })
    await active
    await finishRuntime(settings, true)
    expect(usage).toHaveBeenCalledOnce()
    expect(child.listenerCount('message')).toBe(0)
    expect((await live!.steer('after')).state).toBe('rejected')
    return { child, request }
  }
  const a = await run(), b = await run('thread')
  expect(a.child).toBe(b.child)
  expect(a.request.runId).not.toEqual(b.request.runId)
  expect(b.request.keep).toBe(true)
  b.child.exitCode = 0
  b.child.emit('close', 0)
  await pool.close()
})

it('forwards explicit native thread provenance across worker IPC', async () => {
  const event = vi.fn(), adapter = new DshReasoner({ apiKey: () => 'fixture', timeout_ms: 3000 })
  const running = adapter.run('analyst', '{}', {}, new AbortController().signal, config,
    { directory: '.', read_only: true, network_access: false, event, request: async () => ({}) })
  await vi.waitFor(() => expect(state.sent.some(message => message.type === 'run')).toBe(true))
  state.child.emit('message', { type: 'event', event: 'native.tool', data: { call_id: 'native' }, thread_id: 'worker-thread' })
  expect(event).toHaveBeenCalledWith('native.tool', { call_id: 'native' }, 'worker-thread')
  state.child.emit('message', { type: 'result', result: { thread_id: 'worker-thread', turn_id: 'worker-loop', output: {} } })
  state.child.exitCode = 0; state.child.connected = false; state.child.emit('close', 0)
  await running
})
const config: ReasoningConfiguration = { runtime: { version: 0, path: '', model: 'fixture', api_key_env: '' },
  agent: { id: 'analyst', role: 'analyst', name: '分析', description: '', runtime: 'dsh', model: '', enabled: true, version: 0, agent_md: '', skills: [], prompts: [] } }
async function start() {
  let ready!: (turn: LiveTurn) => void
  const active = new Promise<LiveTurn>(resolve => { ready = resolve })
  const adapter = new DshReasoner({ apiKey: () => 'fixture', timeout_ms: 3000 })
  const running = adapter.run('analyst', 'original', {}, new AbortController().signal, config, undefined, turn => { if (turn) ready(turn) })
  return { running, turn: await active }
}
it('transports queued guidance and native confirmation to the original worker without a second run', async () => {
  const { running, turn } = await start(), delivery = await turn.steer('supplement-marker')
  expect(delivery.state).toBe('queued')
  const request = state.sent.find(message => message.type === 'steer')
  expect(request).toMatchObject({ turn: { thread_id: 'worker-thread', turn_id: 'worker-loop' }, text: 'supplement-marker' })
  state.child.emit('message', { type: 'steer-confirmation', id: request.id, result: { state: 'delivered', code: 'native_claimed', message: 'accepted' } })
  await expect(delivery.confirmation).resolves.toMatchObject({ state: 'delivered' })
  state.child.emit('message', { type: 'result', result: { thread_id: 'worker-thread', turn_id: 'worker-loop', output: { reply: 'done' } } })
  state.child.exitCode = 0; state.child.connected = false; state.child.emit('close', 0)
  await running
  expect(state.sent.filter(message => message.type === 'run')).toHaveLength(1)
  expect((await turn.steer('stale')).state).toBe('rejected')
})
it('keeps an unconfirmed worker delivery unknown after its connection ends', async () => {
  const { running, turn } = await start(), failed = expect(running).rejects.toThrow('中断')
  const delivery = await turn.steer('no acknowledgement')
  state.child.exitCode = 1; state.child.connected = false; state.child.emit('close', 1)
  await failed
  await expect(delivery.confirmation).resolves.toMatchObject({ state: 'unknown' })
})
it('transports complete visible actions over dedicated IPC without serializing callbacks or exposing tool events', async () => {
  const emit = vi.fn(), adapter = new DshReasoner({ apiKey: () => 'fixture', timeout_ms: 3000 })
  const running = adapter.run('analyst', 'original', {}, new AbortController().signal, { ...config, visible_output: { input_id: 'root', emit } })
  await vi.waitFor(() => expect(state.sent.some(message => message.type === 'run')).toBe(true))
  const request = state.sent.find(message => message.type === 'run')
  expect(request.configuration.visible_output).toEqual({ input_id: 'root' })
  state.child.emit('message', { type: 'event', event: 'native.tool', data: { text: 'internal-only' } })
  state.child.emit('message', { type: 'visible-message', action: { action: 'emit_user_message', id: 'hello', reply_to_input_id: 'root', text: '你好。', completes_input: false }, source: { thread_id: 'worker-thread', message_id: 'message-1' } })
  expect(emit).toHaveBeenCalledTimes(1)
  state.child.emit('message', { type: 'result', result: { thread_id: 'worker-thread', turn_id: 'worker-loop', output: { reply: 'done' } } })
  state.child.exitCode = 0; state.child.connected = false; state.child.emit('close', 0)
  expect((await running).output).toEqual({ reply: 'done' })
})
