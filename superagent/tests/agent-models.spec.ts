import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { runtimeModels } from '../src/cluster/runtime-models.ts'
import { Store } from '../src/app/store.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { providerModels } from '../src/executor/adapters/provider-reasoner.ts'

vi.mock('../src/cluster/runtime-models.ts', () => ({ runtimeModels: vi.fn() }))
vi.mock('../src/executor/adapters/provider-reasoner.ts', async original => ({ ...await original<typeof import('../src/executor/adapters/provider-reasoner.ts')>(), providerModels: vi.fn() }))
let host: ReturnType<typeof clusterHost>
const headers = (key: string) => ({ 'idempotency-key': key })
const catalog = { models: [{ id: 'native-default', label: 'Native Default', reasoning_efforts: [{ id: 'low', label: 'Low' }], default_reasoning_effort: 'low' },
  { id: 'allowed', label: 'Allowed', reasoning_efforts: [{ id: 'high', label: 'High' }, { id: 'ultra', label: 'Extended' }], default_reasoning_effort: 'high' }], default_model: 'native-default' }
const codexCatalog = { ...catalog, default_service_tier: 'priority',
  models: catalog.models.map(item => ({ ...item, fast_mode: item.id === 'allowed' })) }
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
  vi.mocked(runtimeModels).mockResolvedValue(codexCatalog)
  await host.request('GET', 'agent-profiles/orchestrator/models?refresh=1')
  const body = { model: 'allowed', reasoning_effort: 'ultra', service_tier: 'priority', expected_version: 0 }
  const saved = await host.request('PUT', 'agent-profiles/orchestrator/model', body, headers('choose'))
  expect(saved).toMatchObject({ status: 200, body: { model: 'allowed', reasoning_effort: 'ultra', service_tier: 'priority', version: 1 } })
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(new ClusterSettings(reopened).agents().find(agent => agent.id === 'orchestrator')!).toMatchObject({ model: 'allowed', reasoning_effort: 'ultra', service_tier: 'priority' }) } finally { reopened.close() }
  await host.request('POST', 'task-groups', { goal: '检查模型传递' }, headers('message'))
  await vi.waitFor(() => expect(run).toHaveBeenCalled())
  expect((run.mock.calls[0] as unknown as unknown[])[4]).toMatchObject({ agent: { model: 'allowed', reasoning_effort: 'ultra', service_tier: 'priority' } })
  await host.request('PUT', 'agent-profiles/orchestrator/model', { expected_version: 1, model: '' }, headers('default'))
  expect(await host.request('PUT', 'agent-profiles/orchestrator/model', body, headers('choose'))).toEqual(saved)
  expect((await host.request('GET', 'agent-profiles/orchestrator/models')).body).toMatchObject({ configured_model: '', current_model: 'native-default', configured_reasoning_effort: '', configured_service_tier: '', version: 2 })
})
it('keeps Codex speed independent of effort, other agents, and runtime connection checks', async () => {
  vi.mocked(runtimeModels).mockResolvedValue(codexCatalog)
  const settings = new ClusterSettings(host.store), path = 'agent-profiles/orchestrator'
  settings.saveRuntime('codex_app_server', { expected_version: 0, path: '', model: 'allowed', api_key_env: '' }, { actor: 'local-owner', idempotency_key: 'codex-default' })
  expect((await host.request('GET', path + '/models?refresh=1')).body).toMatchObject({
    configured_model: '', current_model: 'allowed', configured_service_tier: '', default_service_tier: 'priority',
  })
  const { id, version, ...fields } = settings.agents().find(agent => agent.id === 'orchestrator')!
  const profile = { ...fields, reasoning_effort: 'high' }
  expect(await host.request('PUT', path, { ...profile, service_tier: 'priority', expected_version: version }, headers('pick-fast')))
    .toMatchObject({ status: 200, body: { service_tier: 'priority', reasoning_effort: 'high', version: 1 } })
  expect(await host.request('PUT', path, { ...profile, name: 'renamed', expected_version: 1 }, headers('older-client')))
    .toMatchObject({ status: 200, body: { service_tier: 'priority', version: 2 } })
  expect(await host.request('PUT', path + '/model', { model: '', reasoning_effort: 'ultra', expected_version: 2 }, headers('effort-only')))
    .toMatchObject({ status: 200, body: { service_tier: 'priority', reasoning_effort: 'ultra', version: 3 } })
  expect((await settings.agentModels(id)).configured_service_tier).toBe('priority')
  expect((await settings.agentModels('researcher')).configured_service_tier).toBe('')
  const probe = vi.spyOn(CodexReasoner.prototype, 'run').mockResolvedValue({ thread_id: 'probe', turn_id: 'test', output: { role: 'researcher', reply: 'ready' } })
  await settings.checkRuntime('codex_app_server', { expected_version: 1 }, { actor: 'local-owner', idempotency_key: 'test-default' })
  expect(probe).toHaveBeenCalledOnce()
  expect(probe.mock.calls[0]![4]?.agent.service_tier).toBeUndefined()
  expect(runtimeModels).toHaveBeenCalledTimes(1)
})
it.each([false, undefined])('rejects Fast on both save paths when the effective model reports fast_mode=%s', async fast_mode => {
  vi.mocked(runtimeModels).mockResolvedValue({ ...codexCatalog, models: [{ ...codexCatalog.models[0]!, fast_mode }, codexCatalog.models[1]!] })
  const { id, version, ...fields } = new ClusterSettings(host.store).agents().find(agent => agent.id === 'researcher')!
  const path = `agent-profiles/${id}`, speed = { expected_version: version, service_tier: 'priority', model: '' }
  await host.request('GET', path + '/models?refresh=1')
  expect(await host.request('PUT', path, { ...fields, ...speed }, headers('unsupported-profile'))).toMatchObject({ status: 400, body: { code: 'fast_mode_unavailable' } })
  expect(await host.request('PUT', path + '/model', speed, headers('unsupported-picker'))).toMatchObject({ status: 400, body: { code: 'fast_mode_unavailable' } })
  expect((await host.request('PUT', path + '/model', { ...speed, service_tier: 'ultrafast' }, headers('forged-speed'))).status).toBe(400)
  expect((await host.request('GET', path + '/models')).body).toMatchObject({ version, configured_service_tier: '' })
  expect(runtimeModels).toHaveBeenCalledTimes(1)
})
it('checks the CLI default for new profiles and clears the override when a legacy editor changes models', async () => {
  vi.mocked(runtimeModels).mockResolvedValue({ ...codexCatalog, default_model: 'allowed' })
  const { id: _id, version: _version, ...fields } = new ClusterSettings(host.store).agents().find(agent => agent.id === 'researcher')!
  const created = await host.request('POST', 'agent-profiles', { ...fields, service_tier: 'priority' }, headers('new-fast'))
  expect(created).toMatchObject({ status: 200, body: { service_tier: 'priority', model: '', version: 1 } })
  const path = `agent-profiles/${created.body.id}`
  expect((await host.request('PUT', path, { ...fields, model: 'native-default', expected_version: 1 }, headers('switch-legacy'))).status).toBe(200)
  expect((await host.request('GET', path + '/models')).body).toMatchObject({ configured_service_tier: '', configured_model: 'native-default', version: 2 })
})
it('allows switching from Fast to standard or inherited without a catalog, without bypassing validation for new settings', async () => {
  vi.mocked(runtimeModels).mockResolvedValue(codexCatalog)
  const path = 'agent-profiles/orchestrator/model', model = 'allowed'
  await host.request('GET', 'agent-profiles/orchestrator/models?refresh=1')
  expect((await host.request('PUT', path, { model, reasoning_effort: 'high', service_tier: 'priority', expected_version: 0 }, headers('fast'))).status).toBe(200)
  new ClusterSettings(host.store).saveRuntime('codex_app_server', { expected_version: 0, path: 'uncached', model: '', api_key_env: '' }, { actor: 'local-owner', idempotency_key: 'uncached' })
  expect(await host.request('PUT', path, { model, service_tier: 'default', expected_version: 1 }, headers('standard')))
    .toMatchObject({ status: 200, body: { service_tier: 'default', reasoning_effort: 'high' } })
  expect(await host.request('PUT', path, { model, service_tier: '', expected_version: 2 }, headers('inherit')))
    .toMatchObject({ status: 200, body: { service_tier: '', reasoning_effort: 'high' } })
  for (const options of [{ model, service_tier: 'priority' }, { model: 'forged', service_tier: '' }, { model, reasoning_effort: 'forged', service_tier: 'default' }]) {
    expect((await host.request('PUT', path, { ...options, expected_version: 3 }, headers('uncached-' + options.service_tier))).status).toBe(503)
  }
  expect(runtimeModels).toHaveBeenCalledTimes(1)
})
it('drops speed when leaving Codex and rejects foreign overrides even if the other model lists Fast', async () => {
  vi.mocked(runtimeModels).mockResolvedValue(codexCatalog)
  const { id, version, ...fields } = new ClusterSettings(host.store).agents().find(agent => agent.id === 'researcher')!
  const path = `agent-profiles/${id}`
  expect((await host.request('PUT', path, { ...fields, model: 'allowed', service_tier: 'priority', expected_version: version }, headers('new-model-fast'))).status).toBe(200)
  const other = { ...fields, model: 'allowed', runtime: 'antigravity_cli', expected_version: 1 }
  expect((await host.request('PUT', path, { ...other, service_tier: 'priority' }, headers('cross-runtime'))).status).toBe(400)
  const switched = await host.request('PUT', path, other, headers('switch-runtime'))
  expect(switched.status).toBe(200)
  expect(switched.body).not.toHaveProperty('service_tier')
  await host.request('GET', path + '/models?refresh=1')
  expect((await host.request('PUT', path + '/model', { model: 'allowed', service_tier: 'default', expected_version: 2 }, headers('foreign-speed'))).status).toBe(400)
  expect((await host.request('GET', path + '/models')).body).not.toHaveProperty('configured_service_tier')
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
