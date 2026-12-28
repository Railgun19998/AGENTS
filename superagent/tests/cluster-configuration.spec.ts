import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { listenForFetch } from './fixtures/http-listener.ts'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseEnv } from 'node:util'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { defaultAgentMd, LEGACY_DESCRIPTIONS, LEGACY_INSTRUCTIONS } from '../src/cluster/agent-defaults.ts'
import { agentInstructions } from '../src/executor/adapters/agent-instructions.ts'
import { ROLE_DESCRIPTIONS } from '../src/cluster/configuration-model.ts'
import { Store } from '../src/app/store.ts'
import { clusterHost } from './fixtures/cluster.ts'

let host: ReturnType<typeof clusterHost>
const headers = (key: string) => ({ 'idempotency-key': key })
beforeEach(() => { host = clusterHost() })
afterEach(() => { host.close(); vi.unstubAllGlobals(); vi.unstubAllEnvs() })
const runtime = { expected_version: 0, path: 'C:\\Tools\\codex.exe', model: 'configured-model', api_key_env: '' }
const fields = { name: '材料研究', description: '核对文献来源', role: 'researcher', runtime: 'codex_app_server', model: 'child-model', enabled: true,
  agent_md: '保留证据', skills: [{ id: 'source', name: '来源核对', content: '引用原始来源' }], prompts: [{ id: 'report', name: '回答规则', content: '使用中文' }] }
it('reads runtime, harness and shared skills without rebuilding every agent or caching stale settings', () => {
  const settings = new ClusterSettings(host.store)
  const agent = settings.agents()[0]!
  const all = vi.spyOn(settings, 'read')
  const before = settings.reasoning(agent)
  settings.skills()
  settings.providerSecrets()
  expect(all).not.toHaveBeenCalled()
  settings.saveRuntime('codex_app_server', runtime, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  expect(settings.reasoning(agent).runtime.model).toBe(runtime.model)
  expect(before.runtime.model).not.toBe(runtime.model)
})
it('reads a compact master default without rewriting persisted profiles or worker configuration', async () => {
  const stored = new ClusterSettings(host.store).read(), master = stored.agents.find(agent => agent.id === 'orchestrator')!
  Object.assign(master, { runtime: 'antigravity_cli', model: 'native-test-model',
    agent_md: readFileSync(new URL('./fixtures/legacy-master-agent.md', import.meta.url), 'utf8').trimEnd() })
  host.store.set('cluster-configuration', stored)
  const before = structuredClone(host.store.get('cluster-configuration'))
  const read = (await host.request('GET', 'agent-profiles')).body
  expect(read.find((agent: { id: string }) => agent.id === master.id).agent_md).toBe(defaultAgentMd(master))
  expect(read.filter((agent: { id: string }) => agent.id !== master.id)).toEqual(stored.agents.filter(agent => agent.id !== master.id))
  expect(host.store.get('cluster-configuration')).toEqual(before)
})
it('reports installed adapters as integrated without fabricating a connection probe or writing configuration', async () => {
  const before = host.store.get('cluster-configuration')
  const profiles = (await host.request('GET', 'runtime-profiles')).body
  for (const id of ['dsh', 'provider_api']) {
    const profile = profiles.find((row: { id: string }) => row.id === id)
    expect(profile).toMatchObject({ status: 'integrated', entry: { available: true } })
    expect(profile.configuration.last_check).toBeUndefined()
  }
  expect(host.store.get('cluster-configuration')).toEqual(before)
  await host.request('PUT', 'runtime-profiles/codex_app_server', { expected_version: 0,
    path: join(dirname(process.execPath), 'agents-missing-runtime-fixture.exe'), model: '', api_key_env: '' }, headers('missing-entry'))
  expect((await host.request('GET', 'runtime-profiles')).body.find((row: { id: string }) => row.id === 'codex_app_server'))
    .toMatchObject({ status: 'not_installed', entry: { available: false } })
})
it('persists independent chat replies across reopen, retains them on legacy edits and rejects invalid replies', async () => {
  const chat_replies = { success: '资料核查完成', failure: '需要总控处理' }
  const saved = await host.request('PUT', 'agent-profiles/researcher', { ...fields, expected_version: 0, chat_replies }, headers('save-replies'))
  expect(saved.status).toBe(200); expect(saved.body.chat_replies).toEqual(chat_replies)
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(new ClusterSettings(reopened).agents().find(agent => agent.id === 'researcher')!.chat_replies).toEqual(chat_replies) } finally { reopened.close() }
  const legacy = await host.request('PUT', 'agent-profiles/researcher', { ...fields, expected_version: 1 }, headers('legacy-edit'))
  expect(legacy.body.chat_replies).toEqual(chat_replies)
  expect((await host.request('GET', 'agent-profiles')).body.find((agent: { id: string }) => agent.id === 'analyst').chat_replies).toBeUndefined()
  for (const success of ['', '   ', 'x'.repeat(501)])
    expect((await host.request('PUT', 'agent-profiles/researcher', { ...fields, expected_version: 2, chat_replies: { ...chat_replies, success } }, headers(crypto.randomUUID()))).status).toBe(400)
})
it('persists the master dispatch mask across reopen and legacy edits without changing instructions', async () => {
  const profile = new ClusterSettings(host.store).agents().find(agent => agent.id === 'orchestrator')!
  const { id, version, ...master } = profile
  const saved = await host.request('PUT', `agent-profiles/${id}`, { ...master, expected_version: version, chat_dispatch: '请各位按分工开始。' }, headers('dispatch-mask'))
  expect(saved.status).toBe(200); expect(saved.body).toMatchObject({ chat_dispatch: '请各位按分工开始。', agent_md: master.agent_md, model: master.model })
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(new ClusterSettings(reopened).agents().find(agent => agent.id === id)!.chat_dispatch).toBe('请各位按分工开始。') } finally { reopened.close() }
  const legacy = await host.request('PUT', `agent-profiles/${id}`, { ...master, expected_version: version + 1 }, headers('dispatch-legacy'))
  expect(legacy.body.chat_dispatch).toBe('请各位按分工开始。')
  for (const chat_dispatch of ['', '   ', 'x'.repeat(501)])
    expect((await host.request('PUT', `agent-profiles/${id}`, { ...master, expected_version: version + 2, chat_dispatch }, headers(crypto.randomUUID()))).status).toBe(400)
})
it('upgrades stored reporter defaults while preserving custom instructions, model, attachments and profile version', async () => {
  const stored = new ClusterSettings(host.store).read()
  stored.agents.push({ ...fields, runtime: 'codex_app_server', id: 'reporter', version: 1, role: 'reporter', name: '汇报',
    description: '根据真实记录汇报进展', agent_md: '你是汇报 agent，仅根据可追溯记录解释进度、成果与阻塞。' })
  host.store.set('cluster-configuration', stored)
  const upgraded = new ClusterSettings(host.store).agents().find(agent => agent.id === 'reporter')!
  expect(upgraded).toMatchObject({ name: '汇报', description: ROLE_DESCRIPTIONS.reporter, version: 1, model: fields.model, skills: fields.skills, prompts: fields.prompts })
  expect(upgraded.agent_md).toBe(defaultAgentMd(upgraded))
  expect(host.store.get('cluster-configuration')).toEqual(stored)
  await host.request('PUT', 'agent-profiles/reporter', { ...fields, expected_version: 1, role: 'reporter', name: '讲演材料',
    description: '面向课题组', agent_md: '每页保留来源' }, headers('custom-reporter'))
  expect(new ClusterSettings(host.store).agents().find(agent => agent.id === 'reporter')).toMatchObject({ name: '讲演材料', description: '面向课题组', agent_md: '每页保留来源', version: 2 })
})

it('persists a custom role and generates missing agent.md independent of runtime and model across reopen', async () => {
  const created = await host.request('POST', 'agent-profiles', { ...fields, role: '材料文献核查', runtime: 'provider_api', model: '', agent_md: '' }, headers('custom-role'))
  expect(created.status).toBe(200)
  expect(created.body).toMatchObject({ role: '材料文献核查', model: '' })
  expect(created.body.agent_md).toContain('材料文献核查')
  expect(created.body.agent_md).not.toMatch(/核对文献来源|deepseek-flash|AGENTS 本地/)
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(new ClusterSettings(reopened).agents().find(agent => agent.id === created.body.id)).toEqual(created.body) } finally { reopened.close() }
  const edited = await host.request('PUT', `agent-profiles/${created.body.id}`, { ...fields, expected_version: 1, role: '材料文献核查', runtime: 'provider_api', model: 'other-model', agent_md: '手写规则' }, headers('manual-md'))
  expect(edited.body.agent_md).toBe('手写规则')
})
it.each(['', '  ', 'bad\nrole', 'x'.repeat(121)])('rejects invalid custom role %j', async role => {
  expect((await host.request('POST', 'agent-profiles', { ...fields, role }, headers('invalid-role'))).status).toBe(400)
})
it('upgrades exact shipped descriptions and instructions without changing custom text or versions', async () => {
  await host.request('PUT', 'agent-profiles/analyst', { ...fields, expected_version: 0, role: 'analyst', description: '分析数据与计算结果', agent_md: '你是分析 agent，负责数据计算与分析，保留零值与缺失值。' }, headers('old-analyst'))
  const settings = new ClusterSettings(host.store), analyst = settings.agents().find(agent => agent.id === 'analyst')!
  expect(analyst.description).toBe(ROLE_DESCRIPTIONS.analyst); expect(analyst.agent_md).toBe(defaultAgentMd(analyst)); expect(analyst.version).toBe(1)
  await host.request('PUT', 'agent-profiles/analyst', { ...fields, expected_version: 1, role: 'analyst', description: '仅核查我的数据', agent_md: '手写内容' }, headers('custom-analyst'))
  expect(settings.agents().find(agent => agent.id === 'analyst')).toMatchObject({ description: '仅核查我的数据', agent_md: '手写内容', version: 2 })
})

it('defaults an unconfigured model API to DeepSeek and preserves saved overrides across reopen', async () => {
  const initial = (await host.request('GET', 'runtime-profiles')).body.find((profile: { id: string }) => profile.id === 'provider_api')
  expect(initial.configuration).toEqual({ version: 0, path: 'https://api.deepseek.com', model: 'deepseek-flash', api_key_env: 'DEEPSEEK_API_KEY', api_key_saved: false })
  expect(initial.entry).toMatchObject({ path: 'https://api.deepseek.com', available: true })
  expect(initial.configuration.last_check).toBeUndefined()
  const saved = await host.request('PUT', 'runtime-profiles/provider_api', { expected_version: 0,
    path: 'https://custom.example/v1', model: '', api_key_env: '' }, headers('custom-provider'))
  expect(saved.status).toBe(200)
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(new ClusterSettings(reopened).runtime('provider_api')).toEqual(saved.body) } finally { reopened.close() }
})

it('saves project API keys without exposing them, preserves other dotenv entries, and keeps retries or stale edits from replacing newer keys', async () => {
  const envFile = join(dirname(String(host.store.db.prepare('PRAGMA database_list').get()!.file)), '.env.local')
  writeFileSync(envFile, '# keep this comment\nOTHER_SETTING="keep me"\nDEEPSEEK_API_KEY=old\nDEEPSEEK_API_KEY=duplicate\n')
  const input = { expected_version: 0, path: 'https://api.deepseek.com', model: 'deepseek-flash', api_key_env: 'DEEPSEEK_API_KEY', api_key: 'sk-fixture-project-secret' }
  const saved = await host.request('PUT', 'runtime-profiles/provider_api', input, headers('project-key'))
  expect(saved).toMatchObject({ status: 200, body: { version: 1, api_key_saved: true } })
  expect(parseEnv(readFileSync(envFile, 'utf8'))).toEqual({ OTHER_SETTING: 'keep me', DEEPSEEK_API_KEY: input.api_key })
  expect(readFileSync(envFile, 'utf8')).toContain('# keep this comment')
  const profiles = await host.request('GET', 'runtime-profiles')
  expect(JSON.stringify([saved, profiles, host.store.db.prepare('SELECT * FROM kv').all()])).not.toContain(input.api_key)
  expect(saved.body.api_key).toBeUndefined()
  const changed = await host.request('PUT', 'runtime-profiles/provider_api', { ...input, expected_version: 1, api_key: 'sk-fixture-replacement' }, headers('replace-key'))
  expect(changed.status).toBe(200)
  expect(await host.request('PUT', 'runtime-profiles/provider_api', input, headers('project-key'))).toEqual(saved)
  expect((await host.request('PUT', 'runtime-profiles/provider_api', input, headers('stale-key'))).status).toBe(409)
  const retained = await host.request('PUT', 'runtime-profiles/provider_api', { ...input, expected_version: 2, api_key: '' }, headers('keep-key'))
  expect(retained).toMatchObject({ status: 200, body: { version: 3, api_key_saved: true } })
  expect(parseEnv(readFileSync(envFile, 'utf8')).DEEPSEEK_API_KEY).toBe('sk-fixture-replacement')
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(new ClusterSettings(reopened).runtime('provider_api')).toEqual(retained.body) } finally { reopened.close() }
})

it('restores the dotenv file when a settings transaction fails and leaves settings unchanged on a file write failure', async () => {
  const directory = dirname(String(host.store.db.prepare('PRAGMA database_list').get()!.file)), envFile = join(directory, '.env.local')
  const previous = 'DEEPSEEK_API_KEY=sk-existing-fixture\n'
  writeFileSync(envFile, previous)
  const input = { expected_version: 0, path: 'https://api.deepseek.com', model: 'deepseek-flash', api_key_env: 'DEEPSEEK_API_KEY', api_key: 'sk-new-fixture' }
  const set = vi.spyOn(host.store, 'set').mockImplementation(() => { throw new Error('fixture transaction failed') })
  try { expect((await host.request('PUT', 'runtime-profiles/provider_api', input, headers('failed-key'))).status).toBe(500) } finally { set.mockRestore() }
  expect(readFileSync(envFile, 'utf8')).toBe(previous)
  expect(new ClusterSettings(host.store).runtime('provider_api').version).toBe(0)
  const unavailable = new ClusterSettings(host.store, join(directory, 'missing-directory', '.env.local'))
  expect(() => unavailable.saveRuntime('provider_api', input, { actor: 'local-owner', idempotency_key: 'file-failure' })).toThrow('无法保存项目的 .env.local')
  expect(unavailable.runtime('provider_api').version).toBe(0)
})

it('reads a saved project key after reopening and uses it for a real local API check without environment setup', async () => {
  await host.request('PUT', 'harness-settings', { expected_version: 0, lan_port: 4179,
    proxy: { mode: 'direct', url: '', no_proxy: '' } }, headers('local-key-direct'))
  vi.stubEnv('DEEPSEEK_API_KEY', 'environment-must-not-override-project-key')
  let authorization = '', requested = ''
  const server = createServer((req, res) => { authorization = req.headers.authorization ?? ''; requested = req.url ?? ''
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: 'project-check', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ role: 'researcher', reply: 'ready' }) } }] })) })
  const port = await listenForFetch(server)
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try {
    const saved = await host.request('PUT', 'runtime-profiles/provider_api', { expected_version: 0, path: `http://127.0.0.1:${port}/v1`,
      model: 'deepseek-flash', api_key_env: '', api_key: 'sk-project-check-fixture' }, headers('save-local-key'))
    expect(saved).toMatchObject({ status: 200, body: { api_key_saved: true, api_key_env: 'DEEPSEEK_API_KEY' } })
    const checked = await new ClusterSettings(reopened).checkRuntime('provider_api', { expected_version: 1 }, { actor: 'local-owner', idempotency_key: 'reopened-check' })
    expect(checked.last_check?.status).toBe('reachable')
    expect(authorization).toBe('Bearer sk-project-check-fixture')
    expect(requested).toBe('/v1/chat/completions')
    expect(JSON.stringify(checked)).not.toContain('sk-project-check-fixture')
  } finally { reopened.close(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

it('persists runtime changes across reopen, clears old checks, and rejects stale or reused keys', async () => {
  const changed = await host.request('PUT', 'runtime-profiles/codex_app_server', runtime, headers('runtime-save'))
  expect(changed).toMatchObject({ status: 200, body: { path: runtime.path, model: runtime.model, version: 1 } })
  expect(await host.request('PUT', 'runtime-profiles/codex_app_server', runtime, headers('runtime-save'))).toEqual(changed)
  expect((await host.request('PUT', 'runtime-profiles/codex_app_server', { ...runtime, model: 'other' }, headers('runtime-save'))).status).toBe(409)
  expect((await host.request('PUT', 'runtime-profiles/codex_app_server', runtime, headers('stale'))).status).toBe(409)
  const path = String(host.store.db.prepare('PRAGMA database_list').get()!.file), reopened = new Store(path)
  try { expect(new ClusterSettings(reopened).runtime('codex_app_server')).toEqual(changed.body) } finally { reopened.close() }
  const failed = await host.request('POST', 'runtime-profiles/codex_app_server/check', { expected_version: 1 }, headers('probe-failed'))
  expect(failed.body.last_check.status).toBe('failed')
  const saved = await host.request('PUT', 'runtime-profiles/codex_app_server', { ...runtime, expected_version: 1 }, headers('clear-check'))
  expect(saved.body.last_check).toBeUndefined()
})
it('creates, edits and deletes independent agents without resurrecting defaults or losing historical checks', async () => {
  const initial = await host.request('GET', 'agent-profiles'); expect(initial.body).toHaveLength(7)
  const created = await host.request('POST', 'agent-profiles', fields, headers('create-agent'))
  expect(created.status).toBe(200)
  expect(await host.request('POST', 'agent-profiles', fields, headers('create-agent'))).toEqual(created)
  const edited = await host.request('PUT', `agent-profiles/${created.body.id}`, { ...fields, expected_version: 1, model: 'changed' }, headers('edit-agent'))
  expect(edited.body).toMatchObject({ version: 2, model: 'changed', skills: fields.skills, prompts: fields.prompts })
  expect((await host.request('DELETE', 'agent-profiles/orchestrator', { expected_version: 0 }, headers('delete-master'))).status).toBe(400)
  const check = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '自检' }, headers('self-check'))
  await vi.waitFor(() => expect(host.store.cluster.groups.get(check.body.task.id)?.stage).toBe('self_checked'))
  expect(host.store.cluster.groups.get(check.body.task.id)?.planning?.checks).toHaveLength(6)
  expect((await host.request('DELETE', 'agent-profiles/researcher', { expected_version: 0 }, headers('delete-default'))).status).toBe(200)
  expect((await host.request('DELETE', `agent-profiles/${created.body.id}`, { expected_version: 1 }, headers('delete-stale'))).status).toBe(409)
  const deleted = await host.request('DELETE', `agent-profiles/${created.body.id}`, { expected_version: 2 }, headers('delete-custom'))
  expect(deleted.status).toBe(200)
  expect(await host.request('DELETE', `agent-profiles/${created.body.id}`, { expected_version: 2 }, headers('delete-custom'))).toEqual(deleted)
  expect((await host.request('GET', 'agent-profiles')).body).toHaveLength(6)
  expect(host.store.cluster.groups.get(check.body.task.id)?.planning?.checks).toHaveLength(6)
})
it('passes persisted model, instructions, skills and prompts into actual planning calls and skips disabled children', async () => {
  host.close()
  const run = vi.fn(async (role: string) => ({ thread_id: role, turn_id: 'turn', output: role === 'orchestrator'
    ? { title: '可达性自检', reply: '准备检查' } : { role, reply: 'ready' } }))
  host = clusterHost({ run })
  await host.request('PUT', 'agent-profiles/researcher', { ...fields, expected_version: 0 }, headers('configure'))
  await host.request('PUT', 'agent-profiles/executor', { ...fields, role: 'executor', enabled: false, expected_version: 0 }, headers('disable'))
  const task = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '自检' }, headers('configured-check'))
  await vi.waitFor(() => expect(host.store.cluster.groups.get(task.body.task.id)?.stage).toBe('self_checked'))
  expect(run.mock.calls.some(call => call[0] === 'executor')).toBe(false)
  const calls = run.mock.calls as unknown as unknown[][]
  expect(calls.find(call => call[0] === 'researcher')?.[4]).toMatchObject({ agent: { model: 'child-model', agent_md: '保留证据', skills: fields.skills, prompts: fields.prompts } })
  expect(host.store.cluster.groups.get(task.body.task.id)?.planning?.checks?.find(check => check.role === 'executor')).toMatchObject({ status: 'unchecked', detail: '已停用，不调用' })
})
it('checks a real compatible API with an environment key without returning secrets, and invalidates a check after editing', async () => {
  vi.stubEnv('CLUSTER_TEST_API_KEY', 'private-test-value')
  // This fixture serves loopback only; an inherited desktop proxy must not route its request elsewhere.
  await host.request('PUT', 'harness-settings', { expected_version: 0, lan_port: 4179,
    proxy: { mode: 'direct', url: '', no_proxy: '' } }, headers('api-test-direct'))
  let authorization = ''
  const server = createServer((req, res) => { authorization = req.headers.authorization ?? ''; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ id: 'environment-check', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ role: 'researcher', reply: 'ready' }) } }] })) })
  const port = await listenForFetch(server)
  try {
    await host.request('PUT', 'runtime-profiles/provider_api', { expected_version: 0, path: `http://127.0.0.1:${port}/v1`, model: 'model-a', api_key_env: 'CLUSTER_TEST_API_KEY' }, headers('api-save'))
    const result = await host.request('POST', 'runtime-profiles/provider_api/check', { expected_version: 1 }, headers('api-check'))
    expect(result.body.last_check.status).toBe('reachable'); expect(authorization).toBe('Bearer private-test-value')
    expect(JSON.stringify(result)).not.toContain('private-test-value')
    expect((await host.request('GET', 'runtime-profiles')).body.find((item: { id: string }) => item.id === 'provider_api').status).toBe('integrated')
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
})
it('enforces version and origin boundaries for profile mutations and rejects forged or SDK entries', async () => {
  expect((await host.request('PUT', 'runtime-profiles/codex_app_server', runtime)).status).toBe(400)
  expect((await host.request('POST', 'agent-profiles', { ...fields, owner: 'forged' }, headers('forged'))).status).toBe(400)
  expect((await host.request('POST', 'agent-profiles', fields, { ...headers('origin'), origin: 'https://foreign.example' })).status).toBe(403)
  expect((await host.request('PUT', 'runtime-profiles/antigravity_sdk', runtime, headers('sdk'))).status).toBe(400)
  expect((await host.request('POST', 'agent-profiles', { ...fields, role: 'orchestrator' }, headers('master'))).status).toBe(400)
})
it('persists workflow permission defaults and snapshots explicit overrides without changing old tasks or retry receipts', async () => {
  const current = (await host.request('GET', 'harness-settings')).body
  expect((await host.request('PUT', 'harness-settings', { expected_version: current.version, proxy: current.proxy, lan_port: current.lan_port, permission_mode: 'auto' }, headers('permissions-auto'))).status).toBe(200)
  const body = { goal: '只测试权限配置，不执行工具' }
  const created = await host.request('POST', 'task-groups', body, headers('permissions-create'))
  expect(created.body.task.permission_mode).toBe('auto')
  const changed = (await host.request('GET', 'harness-settings')).body
  await host.request('PUT', 'harness-settings', { expected_version: changed.version, proxy: changed.proxy, lan_port: changed.lan_port, permission_mode: 'full' }, headers('permissions-full'))
  expect((await host.request('POST', 'task-groups', body, headers('permissions-create'))).body.task.permission_mode).toBe('auto')
  expect((await host.request('POST', 'task-groups', { ...body, permission_mode: 'ask' }, headers('permissions-override'))).body.task.permission_mode).toBe('ask')
  expect((await host.request('POST', 'task-groups', { ...body, permission_mode: 'ignore-all-rules' }, headers('permissions-invalid'))).status).toBe(400)
})

it('seeds exactly the five approved worker cards and professional templates', () => {
  const profiles = new ClusterSettings(host.store).read().agents
  expect(profiles.map(x => x.id)).toEqual(['orchestrator', 'planner', 'researcher', 'analyst', 'executor', 'document_builder', 'verifier'])
  expect(profiles.slice(2).map(x => [x.role, x.name, x.description, x.agent_md])).toEqual([
    ["researcher","调研","负责检索资料、查阅项目源码/文档与核对来源，输出带出处的事实、现状与信息缺口；不负责修改代码或拍板方案。","你是调研角色，负责查明事实、核对原始来源并识别信息缺口。\n优先查阅原始代码、官方文档、原始文献与一手记录，标明出处、适用条件与时效。\n严格区分已核实事实、推断结论、各方分歧与待查缺口，不编造引用或未查证内容。"],
    ["analyst","分析","负责数据分析、根因排查、方案对比与风险评估，输出有依据的结论与取舍建议；不负责直接实施工程改动。","你是分析角色，负责分析问题、排查根因、比较方案与定量/定性评估。\n区分已知事实、推导结论与待验证假设，检查关键前提与反例，说明影响结论的主要不确定性与适用边界。\n涉及数据或计算时核对口径、单位与缺失值，给出可复核的依据；比较方案时使用一致标准并给出明确建议及理由。\n证据不足时明确指出需要补充的信息，不将推测表述为事实。"],
    ["executor","执行","负责交付可运行的工程改动，执行构建、自测和直接相关回归，复现并修复缺陷，说明版本、启动方法和限制。","你是执行角色，负责将已批准的目标落实为可运行、可维护的工程实现或技术操作。\n先核对现状、依赖与影响范围，保留原始数据与无关改动。只读协作仅提供技术判断和改动建议。\n针对改动执行构建、类型检查、单元与接口自测及直接相关回归。发现问题先修复复测，按批准要求和风险选择安装及全量回归。\n记录改动、版本、启动方法、实际检查结果和未测限制。返工时沿用上下文并核对 rework_feedback，复现后在原写入范围修复。跨职责根因返回 blocked，说明证据和涉及步骤。"],
    ["document_builder","内容制作","负责面向目标受众制作可编辑文档、报告、PPT、讲稿与配套说明材料；基于已核实素材编排结构与排版，不编造缺失数据。","你是内容制作角色，负责根据目标受众、场景和篇幅组织信息，制作结构清晰、可直接使用的文档、报告、PPT、讲解词或说明材料。\n基于已核实的事实与素材写作，保留关键数据与来源出处；对缺失或待确认内容明确标注，不自行补造。\n注重信息层次、图表表达、排版规范与可读性；生成实际文件时检查版式、分页与内容一致性。"],
    ["verifier","验证","负责独立操作界面或接口，核查功能、数据一致性和跨模块行为，复现缺陷并复验修复，说明通过、失败和未测范围。","你是独立验证角色，负责从原始需求和验收标准设计用例，独立操作真实界面或接口，主动寻找反例。自测报告仅供参考，关键结论须有自己的证据。\n核对测试对象、版本和环境，覆盖正常、边界、异常、数据一致性、相关旧功能和跨模块行为。缺陷复验应重放原输入并核对结果。\n只在获准的 verify_scratch_dir 内编写和运行测试，保持只读授权，不修改被验收成果或原始数据。\n记录输入、预期、实际结果、用例数和复现步骤，区分模拟与真实、模拟器与真机。逐项说明通过、失败、未验证或不适用及其依据。"]
  ])
})

it.each(['executor', 'verifier'])('A9 upgrades shipped %s defaults without changing frozen bindings, edits, or SQLite', role => {
  const settings = new ClusterSettings(host.store), stored = settings.read()
  const original = stored.agents.find(agent => agent.id === role)!
  Object.assign(original, { description: LEGACY_DESCRIPTIONS[role]!.at(-1), agent_md: LEGACY_INSTRUCTIONS[role]!.at(-1),
    model: 'reviewed-model', prompts: fields.prompts, skills: fields.skills, skill_ids: ['source'], version: 12 })
  const edited = { ...original, id: 'edited', description: original.description + ' ', agent_md: original.agent_md + '\n' }
  stored.agents.push(edited)
  host.store.set('cluster-configuration', stored)
  expect(settings.agents().find(agent => agent.id === role)).toEqual({ ...original,
    description: ROLE_DESCRIPTIONS[role], agent_md: defaultAgentMd(original) })
  expect(settings.agents().find(agent => agent.id === 'edited')).toEqual(edited)
  const frozen = { ticket_id: 'ticket', agent: original, runtime: { ...runtime, version: 1 } }
  const instructions = agentInstructions(role, frozen)
  expect(instructions.startsWith(original.agent_md + '\n\n')).toBe(true)
  expect(instructions).toContain('Prompt: 回答规则\n使用中文')
  expect(instructions).toContain('Skill: 来源核对\n引用原始来源')
  expect(instructions).not.toContain(original.description)
  expect(host.store.get('cluster-configuration')).toEqual(stored)
})

it('upgrades only exact legacy worker templates without mutating SQLite', () => {
  const settings = new ClusterSettings(host.store), stored = settings.read()
  const legacy = [
    "# 材料研究 Agent",
    "## 职责",
    "你是实现 agent，负责在批准范围内实现代码与执行操作。先检查现状与依赖，按任务目标进行必要改动，保留无关文件与用户数据。运行与改动相关的检查，提交实际变更、验证证据、产物路径及未完成事项。",
    "核对文献来源",
    "## 接入与模型",
    "接入：Codex App Server\n模型：child-model",
    "通过 Codex App Server 工作。正式执行时仅使用宿主批准的原生工具、目录和网络范围；遵守只读范围与权限回执。",
    "以实际模型返回和已提供工具为准，不根据模型名称声称具备联网、文件访问或其他未提供的能力。",
    "## 工作与交付",
    "先核对输入、约束与验收标准；保留原始数据与来源，不编造缺失内容。提交实际完成内容、检查证据、产物路径和未完成事项；未运行的检查标为未验证。",
    "用户交流统一由总控负责。子 Agent 将结果、阻塞与需要澄清的问题交回总控，由总控整理后向用户说明和提问；子 Agent 不直接回复用户或发送对外消息。"
  ].join('\n\n')
  const original = { ...fields, runtime: 'codex_app_server' as const, id: 'old', version: 19, role: 'executor', agent_md: legacy }
  const manual = { ...original, id: 'manual', description: '核对文献来源  ', agent_md: legacy + '\r\n 手写规则  ' }
  stored.agents.push(original, manual)
  host.store.set('cluster-configuration', stored)
  expect(settings.agents().find(x => x.id === original.id)).toEqual({ ...original, agent_md: defaultAgentMd(original) })
  expect(settings.agents().find(x => x.id === manual.id)).toEqual(manual)
  expect(host.store.get('cluster-configuration')).toEqual(stored)
})
