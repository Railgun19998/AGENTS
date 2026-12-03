import { createCanvas, loadImage } from '@napi-rs/canvas'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { clusterHost } from './fixtures/cluster.ts'
import { Store } from '../src/app/store.ts'
import { managementHandler } from '../src/app/http.ts'
import { clusterRoutes } from '../src/app/cluster-http.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { AgentAvatars, avatarKey } from '../src/cluster/avatars.ts'
import { MAX_AVATAR_BYTES } from '../src/cluster/avatar-model.ts'

let host: ReturnType<typeof clusterHost>
beforeEach(() => { host = clusterHost() })
afterEach(() => host.close())
const headers = (key: string = crypto.randomUUID()) => ({ 'idempotency-key': key })
function image(format: 'image/png' | 'image/jpeg' | 'image/webp' = 'image/png', color = 'red') {
  const canvas = createCanvas(320, 320), context = canvas.getContext('2d')
  context.fillStyle = color; context.fillRect(0, 0, 320, 320)
  return canvas.toBuffer(format as 'image/png').toString('base64')
}
const service = () => new AgentAvatars(host.store, new ClusterSettings(host.store))
const upload = (id = 'researcher', data = image(), expected_revision: string | null = null, key?: string, name = '头像.png') =>
  host.request('PUT', `agent-profiles/${id}/avatar`, { name, data, expected_revision }, headers(key))

it('stores a real rounded square PNG and persists it across reopen without changing Agent configuration or execution snapshots', async () => {
  const settings = new ClusterSettings(host.store), before = settings.read()
  host.store.set('approved-avatar-test', { agent: before.agents[0], permissions: ['read'] })
  const snapshot = host.store.get('approved-avatar-test')
  const saved = await upload()
  expect(saved.status).toBe(200); expect(saved.body.revision).toMatch(/^[a-f0-9]{64}$/)
  const preview = service().preview('researcher'), decoded = await loadImage(preview.data)
  expect([decoded.width, decoded.height]).toEqual([256, 256])
  const canvas = createCanvas(256, 256), context = canvas.getContext('2d'); context.drawImage(decoded, 0, 0)
  expect(context.getImageData(0, 0, 1, 1).data[3]).toBe(0)
  expect([...context.getImageData(128, 128, 1, 1).data]).toEqual([255, 0, 0, 255])
  expect(settings.read()).toEqual(before); expect(host.store.get('approved-avatar-test')).toEqual(snapshot)
  expect((await host.request('GET', 'agent-profiles')).body).toEqual(before.agents)
  const reopened = new Store(host.store.path)
  try { expect(new AgentAvatars(reopened, new ClusterSettings(reopened)).preview('researcher').data).toEqual(preview.data) }
  finally { reopened.close() }
  expect((await host.request('GET', 'agent-avatars')).body).toEqual({ researcher: saved.body })
})

it.each([['image/jpeg', '头像.jpg'], ['image/webp', '头像.webp']] as const)('decodes %s and always serves a PNG', async (format, name) => {
  expect((await upload('researcher', image(format), null, undefined, name)).status).toBe(200)
  const preview = service().preview('researcher')
  expect(preview.headers['content-type']).toBe('image/png')
  expect(preview.data.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
})

it('deduplicates retries, detects stale revisions and restores the default independently', async () => {
  const data = image(), first = await upload('researcher', data, null, 'first')
  expect(await upload('researcher', data, null, 'first')).toEqual(first)
  expect((await upload('researcher', image('image/png', 'blue'), null, 'first')).status).toBe(409)
  expect((await upload('researcher', data)).status).toBe(409)
  const reset = { expected_revision: first.body.revision }
  expect((await host.request('DELETE', 'agent-profiles/researcher/avatar', reset, headers('reset'))).status).toBe(200)
  expect((await host.request('DELETE', 'agent-profiles/researcher/avatar', reset, headers('reset'))).status).toBe(200)
  expect((await host.request('GET', 'agent-avatars')).body).toEqual({})
  expect(() => service().preview('researcher')).toThrow('默认头像')
  expect(new ClusterSettings(host.store).agents().find(agent => agent.id === 'researcher')!.version).toBe(0)
})

it('rejects malformed, mismatched, unsupported, oversized and excessive-dimension uploads without replacing the saved image', async () => {
  const saved = await upload(), revision = saved.body.revision
  for (const [name, data] of [['bad.png', '!!!!'], ['empty.png', ''], ['fake.jpg', image()], ['bad.png', Buffer.from('broken image').toString('base64')],
    ['vector.svg', Buffer.from('<svg/>').toString('base64')], ['large.png', Buffer.alloc(MAX_AVATAR_BYTES + 1).toString('base64')],
    ['huge.png', createCanvas(4001, 4000).toBuffer('image/png').toString('base64')]]) {
    expect((await upload('researcher', data!, revision, undefined, name)).status).toBe(400)
  }
  expect(service().list()).toEqual({ researcher: saved.body })
  expect((await upload('missing')).status).toBe(404)
})

it('removes a deleted member thumbnail and never resolves it to another member', async () => {
  await upload()
  expect((await host.request('DELETE', 'agent-profiles/researcher', { expected_version: 0 }, headers())).status).toBe(200)
  expect(host.store.get(avatarKey('researcher'))).toBeUndefined()
  expect(service().list()).toEqual({})
  expect(() => service().preview('researcher')).toThrow('已被删除')
  expect((await upload('researcher')).status).toBe(404)
})

it('serves the thumbnail to same-origin img requests while rejecting cross-site reads and mutations without the management boundary', async () => {
  await upload()
  const handler = managementHandler(clusterRoutes(host.store, host.engine, host.orchestrator), 4178)
  async function request(headers: Record<string, string>, method = 'GET', suffix = '/preview') {
    let status = 0, data: string | Buffer = ''
    await handler({ method, url: '/orchestrator/api/agent-profiles/researcher/avatar' + suffix, headers: { host: '127.0.0.1:4178', ...headers } } as IncomingMessage,
      { writeHead: (code: number) => { status = code }, end: (value: string | Buffer) => { data = value } } as unknown as ServerResponse)
    return { status, data }
  }
  expect((await request({})).status).toBe(403)
  expect((await request({ 'sec-fetch-site': 'cross-site' })).status).toBe(403)
  expect((await request({ 'sec-fetch-site': 'same-origin', host: 'attacker.test' })).status).toBe(403)
  expect((await request({ 'sec-fetch-site': 'same-origin' }, 'DELETE', '')).status).toBe(403)
  const response = await request({ 'sec-fetch-site': 'same-origin' })
  expect(response.status).toBe(200); expect(response.data).toEqual(service().preview('researcher').data)
})
