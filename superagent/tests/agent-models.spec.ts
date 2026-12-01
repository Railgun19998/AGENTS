import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { runtimeModels } from '../src/cluster/runtime-models.ts'
import { Store } from '../src/app/store.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { providerModels } from '../src/executor/adapters/provider-reasoner.ts'

vi.mock('../src/cluster/runtime-models.ts', () => ({ runtimeModels: vi.fn() }))
vi.mock('../src/executor/adapters/provider-reasoner.ts', async original => ({ ...await original<typeof import('../src/executor/adapters/provider-reasoner.ts')>(), providerModels: vi.fn() }))
let host: ReturnType<typeof clusterHost>
const headers = (key: string) => ({ 'idempotency-key': key })
const catalog = { models: [{ id: 'native-default', label: 'Native Default', reasoning_efforts: [{ id: 'low', label: 'Low' }], default_reasoning_effort: 'low' },
  { id: 'allowed', label: 'Allowed', reasoning_efforts: [{ id: 'high', label: 'High' }, { id: 'ultra', label: 'Extended' }], default_reasoning_effort: 'high' }], default_model: 'native-default' }
beforeEach(() => { host = clusterHost(); vi.mocked(runtimeModels).mockReset().mockResolvedValue(catalog); vi.mocked(providerModels).mockReset().mockResolvedValue(catalog) })
afterEach(() => { host.close(); vi.restoreAllMocks() })

it.each(['codex_app_server', 'antigravity_cli', 'claude_cli', 'dsh', 'provider_api', 'local_api'] as const)('keeps %s passive until manual refresh and restores its catalog after restart and expiry', async runtime => {
  const settings = new ClusterSettings(host.store)
  expect(await settings.runtimeCatalog(runtime, false, 'allowed')).toMatchObject({ status: 'unavailable' })
  expect(runtimeModels).not.toHaveBeenCalled(); expect(providerModels).not.toHaveBeenCalled()
  expect(await settings.runtimeCatalog(runtime, true, 'allowed')).toMatchObject({ status: 'available', models: catalog.models })
  const calls = () => vi.mocked(runtimeModels).mock.calls.length + vi.mocked(providerModels).mock.calls.length
  expect(calls()).toBe(1)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 24 * 60 * 60 * 1000)
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try {
    const restored = new ClusterSettings(reopened)
    expect(await restored.runtimeCatalog(runtime, false, 'allowed')).toMatchObject({ status: 'available', models: catalog.models })
    expect(calls()).toBe(1)
    await restored.runtimeCatalog(runtime, true, 'allowed')
    expect(calls()).toBe(2)
  } finally { reopened.close() }
})

it('serves passive HTTP reads and does not rediscover models for effort-only or unrelated Agent edits', async () => {
  expect((await host.request('GET', 'agent-profiles/orchestrator/models')).body.status).toBe('unavailable')
  expect(runtimeModels).not.toHaveBeenCalled()
  expect((await host.request('GET', 'agent-profiles/orchestrator/models?refresh=1')).body.status).toBe('available')
  expect((await host.request('PUT', 'agent-profiles/orchestrator/model', { expected_version: 0, model: '', reasoning_effort: 'low' }, headers('cached-low'))).status).toBe(200)
  expect(runtimeModels).toHaveBeenCalledTimes(1)
  const agent = new ClusterSettings(host.store).agents().find(agent => agent.id === 'orchestrator')!
  const { id, version, ...fields } = agent
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 24 * 60 * 60 * 1000)
  expect((await host.request('PUT', `agent-profiles/${id}`, { ...fields, name: 'renamed', expected_version: version }, headers('cached-name'))).status).toBe(200)
  expect(runtimeModels).toHaveBeenCalledTimes(1)
  expect((await host.request('PUT', `agent-profiles/${id}/model`, { model: 'allowed', expected_version: 2 }, headers('manual-switch'))).status).toBe(200)
  await host.request('GET', `agent-profiles/${id}/models`)
  expect(runtimeModels).toHaveBeenCalledTimes(1)
})
it('switches AGY models in chat using the catalog populated in Agents settings without starting another CLI', async () => {
  const settings = new ClusterSettings(host.store), agent = settings.agents().find(agent => agent.id === 'orchestrator')!
  const { id, version, ...fields } = agent
  expect((await host.request('PUT', `agent-profiles/${id}`, { ...fields, runtime: 'antigravity_cli', model: 'allowed', reasoning_effort: 'high', expected_version: version }, headers('settings-agy'))).status).toBe(200)
  expect(runtimeModels).toHaveBeenCalledTimes(1)
  expect((await host.request('PUT', `agent-profiles/${id}/model`, { model: 'native-default', reasoning_effort: 'low', expected_version: 1 }, headers('chat-agy'))).status).toBe(200)
  expect((await host.request('GET', `agent-profiles/${id}/models`)).body).toMatchObject({ current_model: 'native-default', status: 'available' })
  expect(runtimeModels).toHaveBeenCalledTimes(1)
})
it('resolves Agent, runtime and CLI defaults, and caches metadata without creating a task', async () => {
  const settings = new ClusterSettings(host.store)
  expect(await settings.agentModels('orchestrator')).toMatchObject({ status: 'unavailable' })
  expect(runtimeModels).not.toHaveBeenCalled()
  expect(await settings.agentModels('orchestrator', true)).toMatchObject({ current_model: 'native-default', default_model: 'native-default', status: 'available' })
  await settings.agentModels('orchestrator')
  expect(runtimeModels).toHaveBeenCalledTimes(1)
  settings.saveRuntime('codex_app_server', { expected_version: 0, path: '', model: 'allowed', api_key_env: '' }, { actor: 'local-owner', idempotency_key: 'runtime-model' })
  await settings.agentModels('orchestrator', true)
  expect(await settings.agentModels('orchestrator')).toMatchObject({ current_model: 'allowed', default_model: 'allowed' })
  const agent = settings.agents().find(agent => agent.id === 'orchestrator')!
  const { id, version, ...fields } = agent
  settings.saveAgent(id, { ...fields, model: 'native-default', expected_version: version }, { actor: 'local-owner', idempotency_key: 'agent-model' })
  expect(await settings.agentModels(id)).toMatchObject({ current_model: 'native-default', default_model: 'allowed' })
  expect(host.store.cluster.groups.list()).toEqual([])
})
it('keeps runtime catalogs independent and bypasses only the requested entry on an explicit refresh', async () => {
  const settings = new ClusterSettings(host.store)
  await settings.runtimeCatalog('codex_app_server', true)
  await settings.runtimeCatalog('claude_cli', true)
  await settings.runtimeCatalog('codex_app_server')
  await settings.runtimeCatalog('claude_cli')
  expect(runtimeModels).toHaveBeenCalledTimes(2)
  await settings.runtimeCatalog('codex_app_server', true)
  await settings.runtimeCatalog('claude_cli')
  expect(runtimeModels).toHaveBeenCalledTimes(3)
  settings.saveRuntime('codex_app_server', { expected_version: 0, path: '', model: 'allowed', api_key_env: '' }, { actor: 'local-owner', idempotency_key: 'cache-config' })
  await settings.runtimeCatalog('codex_app_server')
  expect(runtimeModels).toHaveBeenCalledTimes(3)
  await settings.runtimeCatalog('codex_app_server', true)
  expect(runtimeModels).toHaveBeenCalledTimes(4)
})
it('shares manual discovery and restores persistent catalogs without automatic refresh after 24 hours', async () => {
  const settings = new ClusterSettings(host.store)
  let now = Date.now(), finish!: (value: typeof catalog) => void
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  vi.mocked(runtimeModels).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const first = settings.runtimeCatalog('codex_app_server', true)
  await settings.runtimeCatalog('claude_cli', true)
  now += 31000
  const second = settings.runtimeCatalog('codex_app_server', true)
  expect(runtimeModels).toHaveBeenCalledTimes(2)
  finish(catalog)
  expect(await first).toEqual(await second)
  now += 24 * 60 * 60 * 1000 - 1
  await settings.runtimeCatalog('codex_app_server')
  expect(runtimeModels).toHaveBeenCalledTimes(2)
  now += 2
  const restored = new ClusterSettings(host.store)
  expect(await restored.runtimeCatalog('codex_app_server')).toMatchObject({ models: catalog.models })
  expect(runtimeModels).toHaveBeenCalledTimes(2)
  await restored.runtimeCatalog('codex_app_server', true)
  expect(runtimeModels).toHaveBeenCalledTimes(3)
})
it('retries only explicitly and shares even forced reads while discovery is pending', async () => {
  const settings = new ClusterSettings(host.store)
  vi.mocked(runtimeModels).mockRejectedValueOnce(new Error('offline'))
  expect(await settings.runtimeCatalog('codex_app_server', true)).toMatchObject({ status: 'unavailable' })
  await settings.runtimeCatalog('codex_app_server')
  expect(runtimeModels).toHaveBeenCalledTimes(1)
  let finish!: (value: typeof catalog) => void
  vi.mocked(runtimeModels).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const older = settings.runtimeCatalog('codex_app_server', true)
  const newer = { ...catalog, default_model: 'allowed' }
  vi.mocked(runtimeModels).mockResolvedValueOnce(newer)
  const shared = settings.runtimeCatalog('codex_app_server', true)
  finish(catalog); expect(await shared).toEqual(await older)
  expect(runtimeModels).toHaveBeenCalledTimes(2)
  expect(await settings.runtimeCatalog('codex_app_server', true)).toMatchObject({ default_model: 'allowed' })
  expect(await settings.runtimeCatalog('codex_app_server')).toMatchObject({ default_model: 'allowed' })
  expect(runtimeModels).toHaveBeenCalledTimes(3)
})
it('persists an allowed selection, passes it to the reasoner, and replays without overwriting later edits', async () => {
  const run = vi.fn(async () => ({ thread_id: 'model-thread', turn_id: 'turn', output: { title: '回复', reply: '已收到' } }))
  host.close(); host = clusterHost({ run })
  await host.request('GET', 'agent-profiles/orchestrator/models?refresh=1')
  const body = { model: 'allowed', reasoning_effort: 'ultra', expected_version: 0 }
  const saved = await host.request('PUT', 'agent-profiles/orchestrator/model', body, headers('choose'))
  expect(saved).toMatchObject({ status: 200, body: { model: 'allowed', reasoning_effort: 'ultra', version: 1 } })
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(new ClusterSettings(reopened).agents().find(agent => agent.id === 'orchestrator')!).toMatchObject({ model: 'allowed', reasoning_effort: 'ultra' }) } finally { reopened.close() }
  await host.request('POST', 'task-groups', { goal: '检查模型传递' }, headers('message'))
  await vi.waitFor(() => expect(run).toHaveBeenCalled())
  expect((run.mock.calls[0] as unknown as unknown[])[4]).toMatchObject({ agent: { model: 'allowed', reasoning_effort: 'ultra' } })
  await host.request('PUT', 'agent-profiles/orchestrator/model', { expected_version: 1, model: '' }, headers('default'))
  expect(await host.request('PUT', 'agent-profiles/orchestrator/model', body, headers('choose'))).toEqual(saved)
  expect((await host.request('GET', 'agent-profiles/orchestrator/models')).body).toMatchObject({ configured_model: '', current_model: 'native-default', configured_reasoning_effort: '', version: 2 })
})
it('validates model-specific effort in both save paths and preserves the original selection on rejection', async () => {
  await host.request('GET', 'agent-profiles/orchestrator/models?refresh=1')
  const body = { expected_version: 0, model: 'allowed', reasoning_effort: 'low' }
  expect((await host.request('PUT', 'agent-profiles/orchestrator/model', body, headers('invalid-effort'))).status).toBe(400)
  const agent = new ClusterSettings(host.store).agents().find(agent => agent.id === 'researcher')!
  const { id, version, ...fields } = agent
  const draft = { ...fields, expected_version: version, model: 'allowed', reasoning_effort: 'ultra' }
  expect((await host.request('PUT', `agent-profiles/${id}`, { ...draft, reasoning_effort: 'invented' }, headers('forged-effort'))).status).toBe(400)
  const saved = await host.request('PUT', `agent-profiles/${id}`, draft, headers('save-effort'))
  expect(saved).toMatchObject({ status: 200, body: { reasoning_effort: 'ultra', version: 1 } })
  vi.mocked(runtimeModels).mockRejectedValue(new Error('offline'))
  expect(await host.request('PUT', `agent-profiles/${id}`, draft, headers('save-effort'))).toEqual(saved)
  expect((await host.request('PUT', `agent-profiles/${id}`, { ...draft, expected_version: 1 }, headers('cached-effort'))).status).toBe(200)
  expect((await host.request('PUT', `agent-profiles/${id}`, { ...draft, model: 'native-default', expected_version: 2 }, headers('offline-model-switch'))).status).toBe(503)
  expect(new ClusterSettings(host.store).agents().find(agent => agent.id === id)).toMatchObject({ reasoning_effort: 'ultra', version: 2 })
})
it.each(['claude_cli', 'antigravity_cli', 'dsh'] as const)('queries and validates %s capabilities before saving effort', async runtime => {
  const settings = new ClusterSettings(host.store), agent = settings.agents().find(agent => agent.id === 'researcher')!
  const { id, version, ...fields } = agent
  expect((await host.request('PUT', `agent-profiles/${id}`, { ...fields, runtime, model: 'allowed', reasoning_effort: 'high', expected_version: version }, headers('runtime-effort'))))
    .toMatchObject({ status: 200, body: { runtime, model: 'allowed', reasoning_effort: 'high' } })
  expect((await host.request('PUT', `agent-profiles/${id}/model`, { model: 'allowed', reasoning_effort: 'low', expected_version: 1 }, headers('runtime-effort-invalid'))).status).toBe(400)
  const catalog = await host.request('GET', `runtime-profiles/${runtime}/models?model=allowed`)
  expect(catalog.body.models[1].reasoning_efforts.map((item: { id: string }) => item.id)).toEqual(['high', 'ultra'])
  if (runtime === 'antigravity_cli') expect(runtimeModels).toHaveBeenLastCalledWith(runtime, expect.any(Object), expect.any(Object), 'allowed')
})
it('rejects forged models, stale versions, failed catalogs and a removed account entitlement', async () => {
  await host.request('GET', 'agent-profiles/orchestrator/models?refresh=1')
  expect((await host.request('PUT', 'agent-profiles/orchestrator/model', { expected_version: 0, model: 'invented' }, headers('forged'))).status).toBe(400)
  expect((await host.request('PUT', 'agent-profiles/orchestrator/model', { expected_version: 99, model: 'allowed' }, headers('stale'))).status).toBe(409)
  await host.request('GET', 'agent-profiles/orchestrator/models')
  vi.mocked(runtimeModels).mockResolvedValue({ ...catalog, models: [catalog.models[0]!] })
  await host.request('GET', 'agent-profiles/orchestrator/models?refresh=1')
  expect((await host.request('PUT', 'agent-profiles/orchestrator/model', { expected_version: 0, model: 'allowed' }, headers('removed'))).status).toBe(400)
  vi.mocked(runtimeModels).mockRejectedValue(new Error('private raw diagnostics'))
  new ClusterSettings(host.store).saveRuntime('codex_app_server', { expected_version: 0, path: 'changed-entry', model: '', api_key_env: '' }, { actor: 'local-owner', idempotency_key: 'cold-entry' })
  const unavailable = await host.request('GET', 'agent-profiles/orchestrator/models')
  // Chat switching cannot discover a catalog; an uncached runtime requires Agents settings.
  expect((await host.request('PUT', 'agent-profiles/orchestrator/model', { expected_version: 0, model: 'allowed' }, headers('offline'))).status).toBe(503)
  expect(JSON.stringify(unavailable)).not.toContain('private raw diagnostics')
  expect(new ClusterSettings(host.store).agents()[0]!.version).toBe(0)
})
it('rejects concurrent runtime changes while reading the model catalog', async () => {
  const settings = new ClusterSettings(host.store)
  vi.mocked(runtimeModels).mockImplementation(async () => {
    settings.saveRuntime('codex_app_server', { expected_version: 0, path: '', model: 'native-default', api_key_env: '' }, { actor: 'local-owner', idempotency_key: 'concurrent' })
    return catalog
  })
  const agent = settings.agents()[0]!, { id, version, ...fields } = agent
  expect((await host.request('PUT', `agent-profiles/${id}`, { ...fields, expected_version: version, model: 'allowed', reasoning_effort: 'high' }, headers('race'))).status).toBe(409)
  expect(settings.agents()[0]!.model).toBe('')
})
it('serves a draft runtime catalog without saving an Agent or borrowing the persisted runtime', async () => {
  const response = await host.request('GET', 'runtime-profiles/dsh/models?refresh=1')
  expect(response).toMatchObject({ status: 200, body: { runtime: 'dsh', status: 'available', models: catalog.models } })
  expect(runtimeModels).toHaveBeenLastCalledWith('dsh', expect.any(Object), expect.any(Object))
  expect(new ClusterSettings(host.store).agents()[0]!.runtime).toBe('codex_app_server')
})
