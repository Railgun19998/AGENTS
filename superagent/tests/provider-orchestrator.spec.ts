import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { listenForFetch } from './fixtures/http-listener.ts'
import { dirname, join } from 'node:path'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { clusterHost } from './fixtures/cluster.ts'

let host: ReturnType<typeof clusterHost>, server: Server, settings: ClusterSettings
let requests: { path: string; body: any; key: string | undefined }[], respond: (body: any) => unknown, status: number
const cli = vi.fn(async (role: string) => ({ thread_id: `cli-${role}`, turn_id: 'cli-turn', output: { role, reply: 'ready' } }))
const identity = (key: string) => ({ actor: 'local-owner', idempotency_key: key })
const headers = (key: string) => ({ 'idempotency-key': key })
const plan = { title: 'API 生成的计划', steps: [{ id: 'analysis', role: 'analyst', agent_id: 'analyst', title: '分析数据', acceptance: '核对计算', depends_on: [], references: [], reuse_artifact_ids: [], input_files: [], output_files: [], write_paths: [] }] }
beforeEach(async () => {
  cli.mockClear(); host = clusterHost({ run: cli }); settings = new ClusterSettings(host.store); requests = []; status = 200
  respond = () => ({ response: { title: 'API 回复', reply: '使用用户选择的模型' } })
  server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/gateway/v1/models') { res.end(JSON.stringify({ data: [{ id: 'advertised-model' }, { id: 'new-model' }] })); return }
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    requests.push({ path: req.url!, body, key: req.headers.authorization })
    res.writeHead(status)
    res.end(JSON.stringify(status === 200 ? { id: `completion-${requests.length}`, choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(respond(body)) } }] } : { error: 'isolated-secret' }))
  })
  const port = await listenForFetch(server)
  settings.saveHarness({ expected_version: 0, lan_port: 4179, proxy: { mode: 'direct', url: '', no_proxy: '' } }, identity('proxy'))
  settings.saveRuntime('provider_api', { expected_version: 0, path: `http://127.0.0.1:${port}/gateway/v1`,
    model: 'runtime-default', api_key_env: 'PROVIDER_FIXTURE_KEY', api_key: 'isolated-secret' }, identity('api'))
})
afterEach(async () => { host.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); vi.unstubAllEnvs() })
function select(id: string, model: string) {
  const agent = settings.agents().find(agent => agent.id === id)!
  const { id: _id, version, ...fields } = agent
  return settings.saveAgent(id, { ...fields, runtime: 'provider_api', model, expected_version: version }, identity(`select-${id}-${version}`))
}
async function submit(goal: string, mode: 'agent' | 'plan' = 'agent') {
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal, mode }, headers(`goal-${goal}`))
  expect(created.status).toBe(200)
  await vi.waitFor(() => expect(['completed', 'failed']).toContain(host.store.cluster.groups.get(created.body.task.id)?.planning?.state), { timeout: 10000 })
  return host.engine.taskGroup(created.body.task.id, 'local-owner')
}
it('starts all seven Agents on Codex and preserves a user-selected runtime and model', () => {
  expect(settings.agents().every(agent => agent.runtime === 'codex_app_server' && agent.model === '')).toBe(true)
  select('orchestrator', 'my-private-model')
  expect(new ClusterSettings(host.store).agents()[0]).toMatchObject({ runtime: 'provider_api', model: 'my-private-model' })
})
it('routes ordinary conversation to the exact chosen API model, without CLI fallback or credential persistence', async () => {
  select('orchestrator', 'private-model-not-in-catalog')
  const detail = await submit('你好')
  expect(detail.task).toMatchObject({ stage: 'replied', planning: { state: 'completed' } })
  expect(requests[0]).toMatchObject({ path: '/gateway/v1/chat/completions', key: 'Bearer isolated-secret', body: { model: 'private-model-not-in-catalog' } })
  expect(cli).not.toHaveBeenCalled(); expect(detail.plan).toBeUndefined(); expect(detail.approvals).toEqual([])
  const persisted = [host.store.db.prepare('SELECT * FROM kv').all(), detail, host.store.memory.entries.list(detail.task.id)]
  expect(JSON.stringify(persisted)).not.toContain('isolated-secret')
})
it('uses the runtime default for a blank model and produces a real plan awaiting user approval', async () => {
  select('orchestrator', ''); respond = () => ({ response: plan })
  const detail = await submit('分析数据', 'plan')
  expect(detail.task.stage, JSON.stringify(detail.task.planning)).toBe('awaiting_plan_approval'); expect(detail.task.title).toBe(plan.title)
  expect(detail.plan?.generated_by).toMatchObject({ runtime: 'provider_api', turn_id: 'completion-1' })
  expect(requests[0]!.body.model).toBe('runtime-default'); expect(cli).not.toHaveBeenCalled()
  expect(detail.approvals).toEqual([]); expect(detail.grant).toBeUndefined(); expect(detail.work_items).toEqual([])
})
it('keeps JSON examples as text without correction or task control in API chat', async () => {
  select('orchestrator', 'text-model')
  const example = { response: { action: 'request_team' } }
  respond = () => example
  const detail = await submit('展示 JSON 示例')
  expect(detail.task).toMatchObject({ stage: 'replied', reply: JSON.stringify(example) })
  expect(requests).toHaveLength(1)
  expect(requests[0]!.body.response_format).toBeUndefined()
  expect(detail.work_items).toEqual([])
  expect(detail.approvals).toEqual([])
  expect(cli).not.toHaveBeenCalled()
})
it.each(['agent', 'plan'] as const)('corrects malformed %s output within one task job before accepting it', async mode => {
  if (mode === 'agent') vi.stubEnv('CLUSTER_HOST_TOOLS', '0')
  select('orchestrator', 'correction-model')
  respond = () => requests.length === 1 ? { response: 'wrong field type' }
    : { response: mode === 'plan' ? plan : { title: '纠正后的回复', reply: '已通过字段校验' } }
  const detail = await submit('纠正字段类型', mode)
  const planningRequests = requests.filter(request => !JSON.parse(request.body.messages[1].content).purpose)
  expect(planningRequests, JSON.stringify(detail.task.planning)).toHaveLength(2)
  expect(detail.task.planning?.state).toBe('completed')
  expect(detail.task.stage).toBe(mode === 'plan' ? 'awaiting_plan_approval' : 'replied')
  expect(requests.every(request => request.body.model === 'correction-model')).toBe(true)
  expect(!!planningRequests[0]!.body.tools).toBe(true)
  expect(planningRequests[1]!.body.tools).toBeUndefined()
  expect(planningRequests[1]!.body.messages.at(-1).content).toContain('校验')
  expect(detail.events.filter(event => event.type === 'planning.started')).toHaveLength(1)
  expect(detail.approvals).toEqual([]); expect(detail.grant).toBeUndefined(); expect(detail.work_items).toEqual([])
  expect(cli).not.toHaveBeenCalled()
})
it('self-checks mixed runtimes with each Agent model and a separate API request for each selected Agent', async () => {
  select('orchestrator', 'master-model'); select('researcher', 'research-model'); select('analyst', '')
  respond = body => {
    const role = /本次身份为 (\w+)/.exec(body.messages[0].content)![1]
    return role === 'orchestrator' ? { title: '可达性自检', reply: '准备检查' } : { role, reply: 'ready' }
  }
  const detail = await submit('自检')
  const { state, error, diagnostic } = detail.task.planning!
  expect(detail.task.stage, JSON.stringify({ state, error, diagnostic })).toBe('self_checked')
  expect(detail.task.planning?.checks?.every(check => check.status === 'reachable')).toBe(true)
  expect(requests.map(request => request.body.model)).toEqual(['master-model', 'research-model', 'runtime-default'])
  expect(cli.mock.calls.map(call => call[0])).toEqual(['executor', 'document_builder', 'verifier'])
  expect(new Set(detail.task.planning?.checks?.map(check => check.thread_id)).size).toBe(5)
})
it('uses an added local endpoint for the master and worker self-check without a cloud key or CLI fallback', async () => {
  const local = settings.createLocalRuntime({ label: '本地推理', path: settings.runtime('provider_api').path, model: 'local-default' }, identity('local-endpoint'))
  for (const id of ['orchestrator', 'researcher']) {
    const { version, id: _id, ...fields } = settings.agents().find(agent => agent.id === id)!
    settings.saveAgent(id, { ...fields, runtime: local.id, model: id === 'orchestrator' ? 'local-master' : '', expected_version: version }, identity(`local-${id}`))
  }
  respond = body => {
    const role = /本次身份为 (\w+)/.exec(body.messages[0].content)![1]
    return role === 'orchestrator' ? { title: '本地模型自检', reply: '准备检查' } : { role, reply: 'ready' }
  }
  const detail = await submit('自检')
  expect(detail.task.stage).toBe('self_checked')
  expect(requests.map(request => request.body.model)).toEqual(['local-master', 'local-default'])
  expect(requests.every(request => request.key === undefined)).toBe(true)
  expect(detail.task.planning?.checks?.find(check => check.agent_id === 'researcher')).toMatchObject({ runtime: local.id, status: 'reachable' })
  expect(cli.mock.calls.map(call => call[0])).not.toContain('researcher')
})
it('surfaces an API failure without calling a different runtime, saving a plan or granting tools', async () => {
  select('orchestrator', 'unavailable-model'); status = 401
  const detail = await submit('失败检查', 'plan')
  expect(detail.task.planning).toMatchObject({ state: 'failed' }); expect(detail.task.planning?.error).toContain('认证失败')
  expect(detail.plan).toBeUndefined(); expect(detail.approvals).toEqual([]); expect(detail.grant).toBeUndefined()
  expect(cli).not.toHaveBeenCalled(); expect(requests).toHaveLength(1); expect(JSON.stringify(detail)).not.toContain('isolated-secret')
})
it('lists provider models dynamically and accepts user model IDs absent from the catalog', async () => {
  const selected = select('orchestrator', '')
  expect((await host.request('GET', 'agent-profiles/orchestrator/models?refresh=1')).body.models.map((row: any) => row.id)).toEqual(['advertised-model', 'new-model'])
  const saved = await host.request('PUT', 'agent-profiles/orchestrator/model', { expected_version: selected.version, model: 'custom-routing-alias' }, headers('custom-model'))
  expect(saved).toMatchObject({ status: 200, body: { model: 'custom-routing-alias', runtime: 'provider_api' } })
  await submit('使用自定义模型'); expect(requests[0]!.body.model).toBe('custom-routing-alias')
})
it('checks actual inference without requiring the chosen model to appear in /models', async () => {
  respond = () => ({ role: 'researcher', reply: 'ready' })
  const checked = await host.request('POST', 'runtime-profiles/provider_api/check', { expected_version: 1 }, headers('check'))
  expect(checked.body.last_check).toMatchObject({ status: 'reachable' }); expect(checked.body.last_check.detail).toContain('有效文本回执')
  expect(requests[0]!.body.model).toBe('runtime-default')
  respond = () => ({ role: 'executor', reply: 'ready' })
  expect((await host.request('POST', 'runtime-profiles/provider_api/check', { expected_version: 1 }, headers('invalid-identity'))).body.last_check.status).toBe('failed')
})
it('labels legacy catalog-only checks accurately until actual inference is checked again', () => {
  host.store.db.prepare("UPDATE kv SET value=json_set(value, '$.runtimes.provider_api.last_check', json(?)) WHERE key='cluster-configuration'").run(JSON.stringify({
    status: 'reachable', detail: 'API 已接通，模型列表与所选模型检查通过；推理和业务工具适配尚未接入。', checked_at: '2026-11-27T10:22:17Z', duration_ms: 194,
  }))
  // Exercise the same read path as saved profiles, without rewriting historical evidence.
  const runtime = settings.runtime('provider_api')
  expect(runtime.last_check?.status).toBe('available'); expect(runtime.last_check?.detail).toContain('历史检查')
})
it('uses the same explicit project secret path for connection checks and orchestration', async () => {
  const secretFile = join(dirname(String(host.store.db.prepare('PRAGMA database_list').get()!.file)), 'project.env')
  settings = new ClusterSettings(host.store, secretFile)
  const runtime = settings.runtime('provider_api')
  settings.saveRuntime('provider_api', { path: runtime.path, model: runtime.model, api_key_env: runtime.api_key_env, expected_version: runtime.version, api_key: 'project-specific-secret' }, identity('root-secret'))
  select('orchestrator', 'project-model'); host.orchestrator.close()
  const worker = new Orchestrator(host.store, host.engine, { run: cli }, undefined, undefined, secretFile)
  try {
    const created = host.engine.submitTaskGoal({ project_id: 'fixture-project', goal: '项目密钥', mode: 'agent' }, identity('project-key-goal'))
    worker.wake()
    await vi.waitFor(() => expect(host.store.cluster.groups.get(created.task.id)?.planning?.state).toBe('completed'))
    expect(requests[0]!.key).toBe('Bearer project-specific-secret')
    expect(cli).not.toHaveBeenCalled()
  } finally { worker.close() }
})
