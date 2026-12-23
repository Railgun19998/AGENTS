import { expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listenLocal } from '../src/app/local-listener.ts'
import { Store } from '../src/app/store.ts'

it('fails before touching state when the port is busy, and keeps the directory locked through drain', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agents-listener-'))
  const data = join(root, 'data'), untouched = join(root, 'other')
  const { server, lease } = await listenLocal(0, data)
  const db = new Store(join(data, 'orchestrator.sqlite'))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing port')
    db.set('master-chat-message:c:m', { state: 'running' })
    db.set('meeting:test', { state: 'discussing' })
    await expect(listenLocal(address.port, untouched)).rejects.toMatchObject({ code: 'EADDRINUSE' })
    expect(existsSync(untouched)).toBe(false)
    await expect(listenLocal(0, data)).rejects.toThrow('无法独占')
    await new Promise<void>(done => server.close(() => done()))
    await expect(listenLocal(0, data)).rejects.toThrow('无法独占')
    expect(db.get('master-chat-message:c:m')).toMatchObject({ state: 'running' })
    expect(db.get('meeting:test')).toMatchObject({ state: 'discussing' })
  } finally {
    if (server.listening) server.close()
    db.close()
    lease.close()
  }
  const next = await listenLocal(0, data)
  next.server.close()
  next.lease.close()
  rmSync(root, { recursive: true, force: true })
})
