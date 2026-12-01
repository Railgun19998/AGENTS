import { afterEach, beforeEach, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { Store } from '../src/app/store.ts'
import { tokenProvider } from '../src/cluster/token-usage.ts'
import { clusterHost } from './fixtures/cluster.ts'

let host: ReturnType<typeof clusterHost>, server: Server, base: string
let requests: { path: string; authorization?: string; body?: any }[]
const headers = () => ({ 'idempotency-key': crypto.randomUUID() })
beforeEach(async () => {
  host = clusterHost(); requests = []
  server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    requests.push({ path: req.url!, authorization: req.headers.authorization,
      body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(req.method === 'GET' ? { data: [{ id: req.url!.startsWith('/second') ? 'second-model' : 'first-model' }] }
      : { id: `local-completion-${requests.length}`, choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ role: 'researcher', reply: 'ready' }) } }] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
afterEach(async () => {
  host.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
})
const create = (label: string, prefix: string) => host.request('POST', 'runtime-profiles', { label, path: `${base}/${prefix}/v1`, model: `${prefix}-model` }, headers())

it('adds independent named local interfaces with durable idempotency, validation and persistence', async () => {
  const body = { label: '第二个本地接口', path: `${base}/second/v1`, model: 'second-model' }, command = headers()
  const first = await create('第一个本地接口', 'first'), second = await host.request('POST', 'runtime-profiles', body, command)
  expect(first.status).toBe(200); expect(second.status).toBe(200)
  expect(second.body.id).not.toBe(first.body.id)
  expect((await host.request('POST', 'runtime-profiles', body, command)).body).toEqual(second.body)
  expect((await host.request('POST', 'runtime-profiles', { ...body, label: 'different' }, command)).status).toBe(409)
  expect((await host.request('POST', 'runtime-profiles', { ...body, path: 'file:///tmp/model' }, headers())).status).toBe(400)
  expect((await host.request('POST', 'runtime-profiles', { ...body, path: 'http://user:secret@127.0.0.1/v1' }, headers())).status).toBe(400)
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try {
    const settings = new ClusterSettings(reopened), profiles = settings.profiles()
    expect(profiles.find(profile => profile.id === second.body.id)).toMatchObject({ label: body.label, configuration: { path: body.path } })
    const agent = settings.agents()[0]!, { id, version, ...fields } = agent
    expect((await host.request('PUT', `agent-profiles/${id}`, { ...fields, runtime: second.body.id, expected_version: version }, headers())).status).toBe(200)
    const selected = new ClusterSettings(host.store).reasoning(new ClusterSettings(host.store).agents()[0]!)
    expect(selected.runtime.path).toBe(body.path)
    expect(tokenProvider(selected)).toEqual({ id: second.body.id, label: body.label })
    expect((await host.request('PUT', `agent-profiles/${id}`, { ...fields, runtime: 'local_api_00000000-0000-4000-8000-000000000000', expected_version: 1 }, headers())).status).toBe(404)
  } finally { reopened.close() }
  expect(requests).toEqual([])
})

it('keeps local authentication optional and isolates saved keys, catalogs and direct connections for each endpoint', async () => {
  const first = (await create('本地一', 'first')).body, second = (await create('本地二', 'second')).body
  const settings = new ClusterSettings(host.store)
  settings.saveRuntime('provider_api', { expected_version: 0, path: `${base}/cloud/v1`, model: 'cloud-model', api_key_env: 'DEEPSEEK_API_KEY', api_key: 'cloud-only-secret' }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  // A broken global proxy must never redirect local inference or catalog discovery.
  settings.saveHarness({ expected_version: 0, lan_port: 4179, proxy: { mode: 'manual', url: 'http://127.0.0.1:1', no_proxy: '' } }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  const local = settings.runtime(first.id)
  expect(settings.providerKey(local)).toBeUndefined()
  expect((await host.request('GET', `runtime-profiles/${first.id}/models`)).body.status).toBe('unavailable')
  expect(requests).toHaveLength(0)
  expect((await host.request('GET', `runtime-profiles/${first.id}/models?refresh=1`)).body.models[0].id).toBe('first-model')
  const saved = await host.request('PUT', `runtime-profiles/${second.id}`, { expected_version: 1, path: second.configuration.path, model: 'second-model', label: '重命名接口', api_key_env: 'DEEPSEEK_API_KEY', api_key: 'local-only-secret' }, headers())
  expect(saved.status).toBe(200); expect(saved.body.api_key_saved).toBe(true)
  expect(saved.body.api_key_env).not.toBe('DEEPSEEK_API_KEY')
  expect(JSON.stringify(saved.body)).not.toContain('local-only-secret')
  expect(settings.providerKey(settings.runtime('provider_api'))).toBe('cloud-only-secret')
  expect((await host.request('GET', `runtime-profiles/${second.id}/models?refresh=1`)).body.models[0].id).toBe('second-model')
  expect((await host.request('GET', `runtime-profiles/${first.id}/models`)).body.models[0].id).toBe('first-model')
  expect(requests.map(request => request.authorization)).toEqual([undefined, 'Bearer local-only-secret'])
  const checked = await host.request('POST', `runtime-profiles/${first.id}/check`, { expected_version: 1 }, headers())
  expect(checked.body.last_check.status).toBe('reachable')
  expect(requests.at(-1)).toMatchObject({ path: '/first/v1/chat/completions', authorization: undefined, body: { model: 'first-model' } })
  expect(requests.at(-1)!.body.tools).toBeUndefined()
  const file = join(dirname(String(host.store.db.prepare('PRAGMA database_list').get()!.file)), '.env.local')
  expect(readFileSync(file, 'utf8')).toContain('local-only-secret')
  const updated = await host.request('PUT', `runtime-profiles/${second.id}`, { expected_version: 2, path: second.configuration.path, model: 'updated', api_key_env: '', api_key: '' }, headers())
  expect(updated.body).toMatchObject({ label: '重命名接口', api_key_saved: true })
  expect(settings.providerSecrets()).toEqual(expect.arrayContaining(['local-only-secret', 'cloud-only-secret']))
})
