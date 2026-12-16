/** Deferred file originals must not block a completed turn or be claimed by a text-only receipt. */
import { expect, it, vi } from 'vitest'
import { nativeFileReasoner } from '../src/cluster/native-file-context.ts'
import type { Store } from '../src/app/store.ts'
import type { Reasoner, SteeringAck, SteeringDelivery } from '../src/executor/adapters/codex-reasoner.ts'
const file = { id: '00000000-0000-4000-8000-000000000001', name: 'source', kind: 'text' as const, sha256: 'hash', text: 'original',
  bytes: 8, media_type: 'text/plain', data: '', created_at: '' }
const configuration = { runtime: { version: 0, path: '', model: '', api_key_env: '' }, agent: { id: 'orchestrator', role: 'orchestrator' as const,
  name: '', description: '', runtime: 'codex_app_server' as const, model: '', version: 0, enabled: true, agent_md: '', skills: [], prompts: [] } }
it('finishes without waiting on a never-confirmed supplemental attachment and preserves receipt state', async () => {
  let confirm!: (value: SteeringAck) => void, receipt!: SteeringDelivery
  const confirmation = new Promise<SteeringAck>(resolve => { confirm = resolve }), steer = vi.fn(async () => ({ state: 'queued' as const, code: 'queued', message: '', confirmation }))
  const run: Reasoner['run'] = async (_r, _i, _s, _a, _c, _n, observe) => {
    observe?.({ thread_id: 'thread', turn_id: 'turn', steer })
    await Promise.resolve(); return { thread_id: 'thread', turn_id: 'turn', output: { response: { reply: 'complete' } } }
  }
  const store = { cluster: { attachments: { selected: () => [file], list: () => [] } } } as unknown as Store
  const running = nativeFileReasoner(store, 'scope', 'owner', 'turn', { run }).run('orchestrator', '{}', {}, new AbortController().signal, configuration,
    { directory: '.', read_only: true, network_access: false, event() {}, request: async () => ({}) }, live => {
      if (live) void live.steer('guidance', [file]).then(value => { receipt = value })
    })
  const ended = await Promise.race([running.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 100))])
  confirm({ state: 'unknown', code: 'lost', message: '' }); await running
  expect(ended).toBe(true)
  expect(receipt.state).toBe('queued')
  expect(steer.mock.calls[0]).toHaveLength(1)
})
