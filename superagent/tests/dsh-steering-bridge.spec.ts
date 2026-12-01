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
import { DshReasoner } from '../src/executor/adapters/dsh-reasoner.ts'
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
