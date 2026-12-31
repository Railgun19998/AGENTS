import { expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../src/app/store.ts'
import { operation } from '../src/cluster/operation-ledger.ts'

it('reserves before dispatch, survives reconnect, and shares a receipt with the legacy channel', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'comm-ledger-')), path = join(directory, 'isolated.sqlite')
  let store = new Store(path)
  try {
    const request = { scope: 'task', actor: 'owner', input: 'message', action: 'dispatch_verification',
      args: { step_id: 'verify', instruction: '核对零值和缺失' }, call_id: 'native' }
    const pending = Promise.withResolvers<{ state: 'accepted'; ticket_id: string }>()
    const run = vi.fn(() => pending.promise)
    const first = operation(store, request, run)
    const fallback = { ...request, call_id: 'legacy' }
    expect(await operation(store, fallback, run)).toMatchObject({ state: 'unknown', call_id: 'native' })
    pending.resolve({ state: 'accepted', ticket_id: 'new' })
    await first
    store.close()
    store = new Store(path)
    expect(await operation(store, fallback, run)).toMatchObject({ state: 'accepted', ticket_id: 'new', call_id: 'native' })
    await expect(operation(store, { ...fallback, action: 'pause' }, run)).rejects.toThrow(/冲突|不同/)
    expect(run).toHaveBeenCalledOnce()
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

it('does not retry a send with an indeterminate outcome', async () => {
  const store = new Store(':memory:')
  try {
    const run = vi.fn(async () => { throw new Error('transport closed') })
    const request = { scope: 'task', actor: 'owner', input: 'one', action: 'forward', args: {}, call_id: 'native' }
    await expect(operation(store, request, run)).rejects.toThrow('transport closed')
    expect(await operation(store, { ...request, call_id: 'legacy' }, run)).toMatchObject({ state: 'unknown' })
    expect(run).toHaveBeenCalledOnce()
  } finally { store.close() }
})
