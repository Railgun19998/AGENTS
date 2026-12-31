import { decideDelivery } from './fixtures/task-delivery.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Store } from '../src/app/store.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { Engine } from '../src/core/engine.ts'
import { workerParticipation } from '../src/cluster/participants.ts'
import { NativeDispatcher } from '../src/executor/dispatcher.ts'
import { NativeProviderFailure } from '../src/executor/adapters/native-session.ts'
import { CodexReasoner, type Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { ROLES, type AgentRole, type TaskGroupDetail } from '../src/cluster/model.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { READ_APPROVAL_METHOD } from '../src/cluster/read-approval.ts'
import { scopeReview } from '../src/cluster/operation-scope.ts'

const clean: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close() })
const identity = () => ({ actor: 'owner', idempotency_key: crypto.randomUUID() })
const success = () => ({ thread_id: 'permission-thread', turn_id: 'permission-turn', output: { state: 'ready', summary: '权限测试已结束' } })
it.each(['null', 'visual'])('transports Codex worker %s blocks through strict schemas and the master reply', async kind => {
  const adapter = new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), `worker-schema-${kind}`], timeout_ms: 5000 })
  const h = host(adapter)
  const master = { run: vi.fn<Reasoner['run']>(async (_role, input) => {
    const context = JSON.parse(input)
    expect(context.purpose).toBe('master_communication')
    const blocks = context.work_items[0].blocks
    if (kind === 'visual') {
      expect(blocks[0]).toMatchObject({ type: 'file', artifact_id: expect.any(String) })
      expect(blocks[1].series[0].values).toEqual([0, null])
    } else expect(blocks).toBeUndefined()
    return { thread_id: 'master', turn_id: 'reply', output: { control: 'deliver', reply: '成果已生成，等待验收。', questions: [], ...kind === 'visual' ? {
      blocks: [{ type: 'file', source: `artifact:${blocks[0].artifact_id}`, name: blocks[0].name }, blocks[1]],
    } : {} } }
  }) } satisfies Reasoner
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  const detail = h.approve(h.create(['executor'])); h.effects.start(); await h.effects.idle()
  const final = h.engine.taskGroup(detail.task.id, 'owner')
  expect(final.task.stage).toBe('completed'); expect(final.delivery!.manifest!.verification).toBe('not_requested')
  expect(final.task.reply).toBe('成果已生成，等待验收。')
  expect(final.work_items[0]!.outcome).toBe('completed'); expect(master.run).toHaveBeenCalledTimes(1)
  const report = h.store.tickets.get(final.work_items[0]!.id)!.assignments.at(-1)!.report!
  const reply = h.store.memory.entries.list(detail.task.id, '').find(entry => entry.kind === 'agent.reply' && entry.actor === 'orchestrator')!
  expect(reply.content).toBe(final.task.reply)
  if (kind === 'visual') {
    expect(report.blocks![0]).toMatchObject({ artifact_id: expect.any(String) })
    expect(reply.blocks![0]).toMatchObject({ source: `artifact:${report.blocks![0]!.artifact_id}` })
    expect(reply.blocks![1]).toEqual(report.blocks![1])
    expect(JSON.stringify(reply.blocks)).not.toContain('"error"')
  } else { expect(report.blocks).toBeUndefined(); expect(reply.blocks).toBeUndefined() }
})
it.each(ROLES)('preserves visual blocks and resource snapshots from the %s agent through dispatch, report and collaboration history', async role => {
  const adapter: Reasoner = { run: async (_role, _input, schema, _signal, config, session) => {
    expect(JSON.stringify(schema)).toContain('chart_type'); expect(config?.context_protocol).toContain('blocks')
    writeFileSync(join(session!.directory, 'result.txt'), 'verified artifact')
    return { ...success(), output: { state: 'ready', summary: '实际成果已检查', blocks: [
      { type: 'file', source: 'result.txt', name: '结果.txt' },
      { type: 'chart', title: '数据', chart_type: 'bar', labels: ['实测', '缺失'], series: [{ name: '值', values: [0, null] }] },
    ] } }
  } }
  const h = host(adapter), detail = h.approve(h.create([role])); h.effects.start(); await h.effects.idle()
  const final = h.engine.taskGroup(detail.task.id, 'owner'), report = h.store.tickets.get(final.work_items[0]!.id)!.assignments.at(-1)!.report!
  expect(report.blocks?.[0]).toMatchObject({ type: 'file', source: 'result.txt', artifact_id: expect.any(String) })
  expect(report.blocks?.[1]).toMatchObject({ series: [{ values: [0, null] }] })
  const event = h.store.cluster.events.list(0, detail.task.id, 1000).find(event => event.type === 'collaboration.reply')!
  expect(event.data.blocks).toEqual(report.blocks); expect(final.work_items[0]!.blocks).toEqual(report.blocks)
  expect(h.store.memory.entries.list(detail.task.id).find(entry => entry.kind === 'worker.report')?.content).toContain('artifact_id')
})
it('shows only dispatched agents and retains completed work across live reads and replanning', async () => {
  const finish = Promise.withResolvers<void>()
  let confirmStart: (() => void) | undefined
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    confirmStart = () => session!.event('session.started', { thread_id: success().thread_id })
    await finish.promise
    return success()
  } })
  const detail = h.approve(h.create(['executor']))
  const members = () => workerParticipation(h.store, h.store.cluster.groups.get(detail.task.id)!)
  expect(members()).toEqual([])
  h.effects.start()
  try {
    await vi.waitFor(() => expect(confirmStart).toBeTypeOf('function'))
    expect(members()).toMatchObject([{ state: 'starting' }])
    confirmStart!()
    expect(members()).toMatchObject([{ agent_id: detail.envelope!.bindings![0]!.configuration.agent.id, state: 'running' }])
  } finally { finish.resolve() }
  await h.effects.idle()
  expect(members()).toMatchObject([{ state: 'completed' }])
  expect(workerParticipation(h.store, { ...detail.task, ticket_ids: [] })).toMatchObject([{ state: 'completed' }])
})

function runtime(store: Store, adapter: Reasoner) {
  const effects = new Effects(store, new HealthBoard()), dispatcher = new NativeDispatcher(store, effects, { codex_app_server: adapter, claude_cli: adapter, antigravity_cli: adapter, provider_api: adapter })
  const deny = () => { throw new Error('not an authorized source') }
  const engine = new Engine({ repo: store, policy: () => ({ version: 'native', paused: true, evalTimeoutMs: 1000, gate: () => ({ admissible: false, reason: 'local' }), revalidate: () => true, admitsInferred: () => false }),
    scope: { scope: () => ({ listened: false, reason: 'local' }) }, assessor: { request: deny }, executor: dispatcher.port, clusterExecution: dispatcher.policy,
    outbox: { send: deny, status: () => undefined, withdraw: () => {} } })
  dispatcher.attach(engine)
  return { effects, dispatcher, engine }
}
function host(adapter: Reasoner) {
  const base = resolve('.cache/native-workspaces'); mkdirSync(base, { recursive: true })
  const directory = mkdtempSync(join(base, 'cluster-native-')), store = new Store(join(directory, 'state.sqlite'))
  const { effects, dispatcher, engine } = runtime(store, adapter)
  const settings = new ClusterSettings(store)
  settings.saveRuntime('codex_app_server', { expected_version: 0, path: process.execPath, model: 'snapshot-model', api_key_env: '' }, identity())
  clean.push(async () => { dispatcher.close(); await effects.drain(); store.close(); rmSync(directory, { recursive: true, force: true }) })
  const create = (roles: readonly AgentRole[] = ROLES, tools = 'native', agent_id?: string, permission_mode?: 'ask' | 'auto' | 'full', workspace = directory, project_id?: string, network_access = false) => {
    let detail = engine.createTaskGroup({ title: '原生工具', goal: '使用原生工具制作并检查文件', ...project_id ? { project_id } : {}, ...permission_mode ? { permission_mode } : {} }, identity())
    detail = engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: roles.map((role, index) => ({ id: `s${index}`, role, ...agent_id ? { agent_id } : {}, title: role, acceptance: '真实文件与结果', depends_on: index ? [`s${index - 1}`] : [] })) }, identity())
    detail = engine.approveTaskStage(detail.task.id, { expected_version: detail.task.version, stage: 'plan', target_hash: detail.plan!.hash, decision: 'approve' }, identity())
    detail = engine.saveTaskEnvelope(detail.task.id, { expected_version: detail.task.version, runtime: 'agent_profiles', working_directory: workspace,
      tools: [tools], external_data: '仅合成测试资料', max_workers: 1, network_access }, identity())
    return detail
  }
  const approve = (detail: TaskGroupDetail) => engine.approveTaskStage(detail.task.id, { expected_version: detail.task.version, stage: 'execution', target_hash: detail.envelope!.hash, decision: 'approve' }, identity())
  const restart = async () => {
    dispatcher.close(); await effects.drain()
    const next = runtime(store, adapter)
    clean.push(async () => { next.dispatcher.close(); await next.effects.drain() })
    next.dispatcher.recover(); next.effects.start(); await next.effects.idle()
    return next
  }
  return { directory, store, effects, dispatcher, engine, settings, create, approve, restart }
}
it('preflights runtime availability for formal plans before offering an approval, without launching a worker', () => {
  const run = vi.fn<Reasoner['run']>(async () => success())
  const h = host({ run })
  const prior = h.create(['executor'])
  const generated = { ...prior.plan!, generated_by: { role: 'planner' as const, runtime: 'codex_app_server' as const,
    thread_id: 'planning', turn_id: 'final' } }
  expect(h.dispatcher.policy.prepare(generated, prior.envelope!)).toHaveLength(1)
  h.settings.saveRuntime('codex_app_server', { expected_version: 1, path: join(h.directory, 'missing.exe'),
    model: 'snapshot-model', api_key_env: '' }, identity())
  expect(() => h.dispatcher.policy.prepare(generated, prior.envelope!)).toThrow('原生可执行文件')
  expect(h.store.tickets.list()).toHaveLength(0)
  expect(run).not.toHaveBeenCalled()
})
it.each(['default', 'additional'])('dispatches the %s local interface with its approved endpoint, model and tool permissions', async kind => {
  const run = vi.fn<Reasoner['run']>(async (_role, _input, _schema, _signal, config, session) => {
    expect(config!.runtime.path).toBe('http://127.0.0.1:11434/v1')
    expect(config!.runtime.model).toBe('local-snapshot')
    expect(config!.runtime.api_key_optional).toBe(true)
    expect(session).toMatchObject({ read_only: true, network_access: false })
    expect(session!.resumed_thread).toBeUndefined()
    return success()
  })
  const h = host({ run }), local = kind === 'additional' ? h.settings.createLocalRuntime({ label: '第二个本地接口', path: 'http://127.0.0.1:11434/v1', model: 'local-snapshot' }, identity()).id : 'local_api'
  if (local === 'local_api') h.settings.saveRuntime(local, { expected_version: 0, path: 'http://127.0.0.1:11434/v1', model: 'local-snapshot', api_key_env: '' }, identity())
  const { id, version, ...fields } = h.settings.agents().find(agent => agent.id === 'executor')!
  h.settings.saveAgent(id, { ...fields, runtime: local, model: 'chosen-local-model', expected_version: version }, identity())
  const prepared = h.create(['executor'], 'native-read-only')
  const stale = h.create(['executor'], 'native-read-only')
  const approved = h.approve(prepared)
  h.settings.saveRuntime(local, { expected_version: 1, path: 'http://127.0.0.1:1234/v1', model: 'later-model', api_key_env: '' }, identity())
  expect(() => h.approve(stale)).toThrow(/成员已变化/)
  h.effects.start(); await h.effects.idle()
  const final = h.engine.taskGroup(approved.task.id, 'owner')
  expect(run).toHaveBeenCalledTimes(1)
  expect(run.mock.calls[0]![4]!.agent.model).toBe('chosen-local-model')
  expect(final.work_items[0]).toMatchObject({ runtime: local, outcome: 'completed' })
})
function agyPreflightHost(master: Reasoner) {
  const worker = { run: vi.fn(async () => success()) }, h = host(worker)
  h.settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'controlled-agy', api_key_env: '' }, identity())
  const { id, version, ...agent } = h.settings.agents().find(agent => agent.id === 'analyst')!
  h.settings.saveAgent(id, { ...agent, runtime: 'antigravity_cli', expected_version: version }, identity())
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  return { ...h, worker, orchestrator }
}
it.each([
  { role: 'analyst', decision: 'approve' }, { role: 'analyst', decision: 'reject' },
  { role: 'verifier', decision: 'approve' }, { role: 'verifier', decision: 'reject' },
] as const)('routes AGY ACP $decision for $role through the existing workflow request and report', async ({ role, decision }) => {
  const timeoutMs = 5000
  const adapter = new NativeCli('antigravity_cli', { binary: process.execPath,
    prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'agy', 'approval'], timeout_ms: timeoutMs })
  const h = host(adapter)
  h.settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'controlled-agy', api_key_env: '' }, identity())
  const { id, version, ...agent } = h.settings.agents().find(agent => agent.id === role)!
  h.settings.saveAgent(id, { ...agent, runtime: 'antigravity_cli', expected_version: version }, identity())
  let detail = h.create([role], 'native', undefined, 'ask')
  detail = h.engine.saveTaskEnvelope(detail.task.id, { expected_version: detail.task.version, runtime: 'agent_profiles', working_directory: h.directory,
    tools: ['native'], external_data: '仅合成协议测试资料', max_workers: 1, network_access: true }, identity())
  detail = h.approve(detail); h.effects.start()
  await vi.waitFor(() => expect(h.dispatcher.liveRequestTasks().has(detail.task.id)).toBe(true), { timeout: timeoutMs })
  const waiting = h.engine.taskGroup(detail.task.id, 'owner')
  expect(waiting.native_requests).toHaveLength(1)
  const request = waiting.native_requests![0]!
  expect(workerParticipation(h.store, waiting.task)).toMatchObject([{ state: 'approval' }])
  expect(request.params.arguments).toMatchObject({ CommandLine: 'Write-Output fixture' })
  h.dispatcher.respond(detail.task.id, request.id, { expected_version: waiting.task.version, decision }, identity())
  await h.effects.idle()
  const completed = decision === 'approve' ? decideDelivery(h, detail.task.id) : h.engine.taskGroup(detail.task.id, 'owner')
  expect(completed.task.stage).toBe(decision === 'approve' ? 'completed' : 'waiting_input')
  if (decision === 'approve') expect(completed.delivery!.manifest!.verification).toBe('not_requested')
  expect(completed.grant!.scope.permission_mode).toBe('ask')
  expect(completed.work_items[0]!.outcome).toBe(decision === 'approve' ? 'completed' : undefined)
  expect(h.store.tickets.get(completed.work_items[0]!.id)!.assignments.at(-1)!.report!.state).toBe(decision === 'approve' ? 'ready' : 'blocked')
  expect(completed.work_items[0]!.report).not.toContain('结构化输出')
  if (decision === 'reject') expect(completed.events).toContainEqual(expect.objectContaining({ type: 'native.permission.rejected',
    data: expect.objectContaining({ reason: '宿主审批未批准本次操作。', arguments: { CommandLine: 'Write-Output fixture' } }) }))
})
it('sends AGY preflight failures to the master without launching a worker and deduplicates recovery', async () => {
  const master = { run: vi.fn<Reasoner['run']>(async (_role, input, _schema, _signal, _config, session) => {
    const context = JSON.parse(input)
    expect(session).toBeUndefined()
    expect(context).toMatchObject({ purpose: 'execution_preflight_failure', reason: expect.stringContaining('AGY 当前尚未支持'),
      work_items: [{ attempts: 0 }], execution_scope: { network_access: false } })
    expect(context.execution_scope.bindings[0]).toMatchObject({ agent_id: 'analyst', runtime: 'antigravity_cli' })
    expect(context.execution_scope.bindings[0].configuration).toBeUndefined()
    return { thread_id: 'master-preflight', turn_id: 'reply', output: { reply: '文档工作尚未启动：当前 AGY 不能执行本机禁网任务，可调整运行时后重新确认范围。' } }
  }) }
  const h = agyPreflightHost(master), detail = h.approve(h.create(['analyst']))
  expect(detail.work_items[0]?.attempts).toBe(0)
  expect(detail.events.at(-1)).toMatchObject({ type: 'execution.blocked', data: { reason: expect.stringContaining('AGY 当前尚未支持'), code: 'network_policy_unsupported' } })
  h.effects.start(); await h.effects.idle()
  const final = h.engine.taskGroup(detail.task.id, 'owner')
  expect(final.task.stage).toBe('waiting_input'); expect(final.grant).toEqual(detail.grant)
  expect(final.task.reply).toContain('尚未启动'); expect(final.task.blocker).toBe(detail.task.blocker)
  expect(h.store.memory.entries.list(detail.task.id).filter(entry => entry.kind === 'agent.reply')).toHaveLength(1)
  expect(h.worker.run).not.toHaveBeenCalled()
  h.orchestrator.recover(); await h.effects.idle()
  expect(master.run).toHaveBeenCalledTimes(1)
})
it('keeps the original refusal and a chat fallback when the master explanation fails, without retrying on recovery', async () => {
  const master = { run: vi.fn<Reasoner['run']>(async () => { throw new Error('private runtime failure') }) }
  const h = agyPreflightHost(master), detail = h.approve(h.create(['analyst']))
  h.effects.start(); await h.effects.idle()
  const final = h.engine.taskGroup(detail.task.id, 'owner')
  expect(final.task.blocker).toBe(detail.task.blocker)
  expect(final.events.at(-1)).toMatchObject({ type: 'orchestrator.notice_failed', data: { reason: expect.stringContaining('原始原因已保留') } })
  expect(JSON.stringify(final.events)).not.toContain('private runtime failure')
  h.orchestrator.recover(); await h.effects.idle()
  expect(master.run).toHaveBeenCalledTimes(1); expect(h.worker.run).not.toHaveBeenCalled()
})
it.each(['cancel', 'replan'] as const)('discards late preflight explanations after %s', async change => {
  let release!: () => void
  const master: Reasoner = { run: async () => {
    await new Promise<void>(resolve => { release = resolve })
    return { thread_id: 'master-preflight', turn_id: 'late', output: { reply: '迟到的旧错误说明' } }
  } }
  const h = agyPreflightHost(master), detail = h.approve(h.create(['analyst']))
  h.effects.start(); await vi.waitFor(() => expect(release).toBeDefined())
  if (change === 'cancel') h.engine.stopTaskGroup(detail.task.id, { expected_version: detail.task.version }, identity())
  else {
    try {
      const paused = h.engine.pauseTaskExecution(detail.task.id, { expected_version: detail.task.version }, identity())
      const revised = h.engine.saveTaskPlan(detail.task.id, { expected_version: paused.task.version,
        revision_request: { base_hash: detail.plan!.hash, reason: '替换受阻成员', links: [{ from: [detail.plan!.steps[0]!.id], to: ['replacement'] }] },
        steps: [{ id: 'replacement', role: 'executor', title: '新计划', acceptance: '新范围另行审阅', depends_on: [] }] }, identity())
      h.engine.approveTaskStage(detail.task.id, { expected_version: revised.task.version, stage: 'plan', decision: 'approve',
        target_hash: revised.pending_plan!.hash, execution_hash: revised.pending_envelope!.hash }, identity())
    } finally { release() }
  }
  release(); await h.effects.idle('communication')
  expect(h.store.memory.entries.list(detail.task.id).some(entry => entry.content.includes('迟到的旧错误说明'))).toBe(false)
  expect(h.store.cluster.grants.get(detail.grant!.id)?.revoked_at).toBeTruthy()
  expect(h.worker.run).not.toHaveBeenCalled()
})
it('returns the approved member identity for work records even after a profile is renamed', () => {
  const h = host({ run: async () => success() })
  const detail = h.approve(h.create(['analyst']))
  const { id, version, ...fields } = h.settings.agents().find(agent => agent.id === 'analyst')!
  h.settings.saveAgent(id, { ...fields, name: '后来改名', expected_version: version }, identity())
  expect(h.engine.taskGroup(detail.task.id, 'owner').work_items[0]).toMatchObject({ agent_id: id, agent_name: fields.name })
})

for (const tools of ['native-read-only', 'native'] as const) for (const network of [false, true])
it.each(['ask', 'auto', 'full'] as const)(`freezes %s permissions and the approved tool scope for every role (${tools}, network=${network})`, async mode => {
  const seen: string[] = []
  const h = host({ run: async (_role, input, _schema, _signal, _configuration, session) => {
    expect(session?.permission_mode).toBe(tools === 'native-read-only' && mode === 'full' ? 'ask' : mode)
    expect(session?.file_permission_mode).toBe(mode)
    expect(JSON.parse(input).approved_scope.permission_mode).toBe(mode)
    expect(session?.read_only).toBe(tools === 'native-read-only')
    expect(session?.network_access).toBe(network)
    seen.push(_role); return success()
  } })
  const detail = h.approve(h.create(['analyst', 'verifier'], tools, undefined, mode, h.directory, undefined, network))
  h.settings.saveHarness({ expected_version: 0, proxy: { mode: 'direct', url: '', no_proxy: '' }, lan_port: 4179, permission_mode: mode === 'full' ? 'ask' : 'full' }, identity())
  h.effects.start(); await h.effects.idle()
  expect(seen).toEqual(['analyst', 'verifier'])
  expect(h.engine.taskGroup(detail.task.id, 'owner').grant?.scope.permission_mode).toBe(mode)
  expect(h.engine.taskGroup(detail.task.id, 'owner').envelope?.tools).toEqual([tools])
  expect(h.engine.taskGroup(detail.task.id, 'owner').grant?.scope.network_access).toBe(network)
})

it('asks the owner about an external permission request and grants only that pending operation', async () => {
  let answer: unknown
  const h = host({ run: async (_role, _input, _schema, _signal, _configuration, session) => {
    answer = await session!.request('item/commandExecution/requestApproval', { command: 'controlled-operation', cwd: resolve('.'), additionalPermissions: { network: true } })
    return success()
  } })
  const detail = h.approve(h.create(['analyst'], 'native', undefined, 'ask')); h.effects.start()
  await vi.waitFor(() => expect(h.engine.taskGroup(detail.task.id, 'owner').native_requests).toHaveLength(1))
  const pending = h.engine.taskGroup(detail.task.id, 'owner')
  h.dispatcher.respond(detail.task.id, pending.native_requests![0]!.id, { expected_version: pending.task.version, decision: 'approve' }, identity())
  await h.effects.idle()
  expect(answer).toEqual({ decision: 'accept' })
  expect(h.engine.taskGroup(detail.task.id, 'owner').grant?.scope.network_access).toBe(false)
})

it.each(['analyst','researcher','executor','document_builder','verifier'] as const)('uses the common project policy for %s without a reviewer', async role => {
  const calls: string[] = []
  const h = host({ run: async (_role, _input, _schema, _signal, config, session) => {
    calls.push(config?.prompt_purpose ?? 'work')
    expect(session?.file_permission_mode).toBe('auto')
    expect(await session!.request('item/commandExecution/requestApproval', { tool: 'pwsh', arguments: { command: 'Get-Content -LiteralPath build/data.txt' }, cwd: session!.directory, harnessTool: true })).toEqual({ decision: 'accept' })
    return success()
  } })
  h.store.cluster.projects.add({ id: 'shared', name: 'shared', working_directory: h.directory, owner: 'owner', permission_mode: 'auto', created_at: '' })
  const detail = h.approve(h.create([role], 'native', undefined, 'ask', h.directory, 'shared')); h.effects.start(); await h.effects.idle()
  expect(detail.envelope!.permission_mode).toBe('auto')
  expect(calls).toHaveLength(1)
  expect(calls).not.toContain('permission_review')
  expect(h.engine.taskGroup(detail.task.id, 'owner').native_requests).toEqual([])
  expect(h.store.cluster.events.list(0, detail.task.id).some(event => event.type === 'permission.reviewed' && event.data.decision === 'approve')).toBe(true)
})

it.each(['outside', 'mixed', 'unknown', 'escape', 'reject', 'ask', 'escalation'] as const)('keeps a %s file scope as a manual request', async kind => {
  const command = kind === 'mixed' ? 'Copy-Item a.txt ../outside.txt' : kind === 'unknown' ? 'controlled high risk' : kind === 'escape' ? 'Get-Content a/../../b' : kind === 'escalation' ? 'Get-Content a.txt' : 'Get-Content ../b'
  let answer: unknown
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    answer = await session!.request('item/commandExecution/requestApproval', { tool: 'pwsh', arguments: { command }, harnessTool: true, escalation: kind === 'escalation' })
    return success()
  } })
  const detail = h.approve(h.create(['analyst'], 'native', undefined, 'auto')); h.effects.start()
  await vi.waitFor(() => expect(h.engine.taskGroup(detail.task.id, 'owner').native_requests).toHaveLength(1))
  expect(answer).toBeUndefined()
  const pending = h.engine.taskGroup(detail.task.id, 'owner')
  expect(pending.native_requests![0]!.params.review).toMatchObject({ decision: 'ask' })
  const event = h.store.cluster.events.list(0, detail.task.id).find(e => e.type === 'permission.reviewed')!
  expect(event.data.decision).toBe('ask')
  expect(event.data.recommendation).toBeUndefined()
  const decision = kind === 'reject' ? 'reject' : 'approve'
  h.dispatcher.respond(detail.task.id, pending.native_requests![0]!.id, { expected_version: pending.task.version, decision }, identity())
  await h.effects.idle(); expect(answer).toEqual({ decision: decision === 'approve' ? 'accept' : 'decline' })
})

it.each(['approve', 'reject'] as const)('routes worker agentMessage questions straight to the owner (%s) without a permission grant', async decision => {
  const received = vi.fn()
  const questions = [{ id: 'q1', question: '签名文件应放在哪个目录？', options: [{ label: '外部' }, { label: '暂不创建' }], allow_custom: false }]
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    received(await session!.request('item/tool/requestUserInput', { questions, owner_required: true, source: 'codex_agent_message', item_id: 'example' }))
    return success()
  } })
  const { task, grant } = h.approve(h.create(['executor'], 'native', undefined, 'auto'))
  h.effects.start()
  const detail = () => h.engine.taskGroup(task.id, 'owner')
  await vi.waitFor(() => expect(detail().native_requests?.[0]?.communication?.state).toBe('ready'))
  const current = detail(), request = current.native_requests![0]!
  expect(request.params).toMatchObject({ questions, owner_required: true })
  expect(request.communication?.questions).toEqual([{ id: 'q1', question: questions[0]!.question }])
  expect(h.effects.pending('communication', request.id)).toBe(false)
  expect(h.store.cluster.events.list(0, task.id).filter(event => event.type === 'collaboration.question')).toHaveLength(1)
  const answers = { q1: ['外部'] }
  expect(() => h.dispatcher.answerWorkerQuestions(task.id, request.id, current.task.version, answers, identity())).toThrow('总控只能代答')
  expect(received).not.toHaveBeenCalled()
  const input = { expected_version: current.task.version, decision, answers }
  h.dispatcher.respond(task.id, request.id, input, identity())
  await h.effects.idle()
  expect(received).toHaveBeenCalledExactlyOnceWith({ answers: decision === 'approve' ? { q1: { answers: ['外部'] } } : {} })
  expect(detail().grant?.scope).toEqual(grant?.scope)
  expect(detail().native_requests).toMatchObject([{ id: request.id, state: 'answered', answered_by: 'user' }])
  expect(h.store.cluster.events.list(0, task.id).some(event => event.type === 'permission.owner_decided')).toBe(false)
})

it.runIf(process.platform === 'win32')('binds parallel guarded AGY file reads to one owner decision each, never to a native RPC', async () => {
  const cancel = new AbortController(), results = vi.fn(), invalid = vi.fn()
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    await session!.request(READ_APPROVAL_METHOD, { kind: 'read', path: 'forged' }).catch(invalid)
    results(await Promise.allSettled(['cancel', 'allow', 'reject'].map((id, i) =>
      session!.review_read!({ path: id + '.ps1', first: i + 1 }, i ? new AbortController().signal : cancel.signal))))
    return success()
  } })
  h.settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'controlled-agy', api_key_env: '' }, identity())
  const { id, version, ...agent } = h.settings.agents().find(agent => agent.id === 'analyst')!
  h.settings.saveAgent(id, { ...agent, runtime: 'antigravity_cli', expected_version: version }, identity())
  h.store.cluster.projects.add({ id: 'guarded', name: '只读样例', owner: 'owner', created_at: '', working_directory: h.directory })
  const plan = h.create(['analyst'], 'native-read-only', undefined, 'auto', h.directory, 'guarded')
  const { task } = h.approve(h.engine.saveTaskEnvelope(plan.task.id, { expected_version: plan.task.version, runtime: 'agent_profiles',
    working_directory: h.directory, tools: ['native-read-only'], external_data: '仅合成协议测试资料', max_workers: 1, network_access: true }, identity()))
  h.effects.start()
  const detail = () => h.engine.taskGroup(task.id, 'owner')
  await vi.waitFor(() => expect(detail().native_requests, detail().task.blocker).toHaveLength(3))
  expect(invalid).toHaveBeenCalledOnce()
  const [old, allow, deny] = detail().native_requests!
  expect(allow).toMatchObject({ method: READ_APPROVAL_METHOD, params: { path: 'allow.ps1', kind: 'read' } })
  cancel.abort()
  expect(detail().native_requests?.map(r => r.state)).toEqual(['expired', 'pending', 'pending'])
  const answer = (id: string, decision: 'approve' | 'reject') => h.dispatcher.respond(task.id, id, { expected_version: detail().task.version, decision }, identity())
  expect(() => answer(old!.id, 'approve')).toThrow('失效')
  answer(allow!.id, 'approve')
  answer(deny!.id, 'reject')
  await h.effects.idle()
  const decisions = h.store.cluster.events.list(0, task.id).filter(e => e.type === 'permission.owner_decided')
  expect(decisions).toMatchObject([{ data: { decision_source: 'owner', request_id: allow!.id, decision: 'approve' } },
    { data: { decision_source: 'owner', request_id: deny!.id, decision: 'reject' } }])
  expect(JSON.stringify(decisions)).not.toContain('.ps1')
  expect(results).toHaveBeenCalledExactlyOnceWith([{ status: 'rejected', reason: expect.any(Error) },
    { status: 'fulfilled', value: 'approve' }, { status: 'fulfilled', value: 'reject' }])
})

it('does not accept a late permission after cancellation revoked the workflow grant', async () => {
  let accepted = false
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    await session!.request('item/commandExecution/requestApproval', { tool: 'pwsh', arguments: { command: 'controlled' }, harnessTool: true })
    accepted = true; return success()
  } })
  const detail = h.approve(h.create(['analyst'], 'native', undefined, 'auto')); h.effects.start()
  await vi.waitFor(() => expect(h.engine.taskGroup(detail.task.id, 'owner').native_requests).toHaveLength(1))
  const current = h.engine.taskGroup(detail.task.id, 'owner')
  h.engine.stopTaskGroup(detail.task.id, { expected_version: current.task.version }, identity())
  expect(() => h.dispatcher.respond(detail.task.id, current.native_requests![0]!.id, { expected_version: current.task.version, decision: 'approve' }, identity())).toThrow()
  await h.effects.idle()
  expect(accepted).toBe(false)
  expect(h.engine.taskGroup(detail.task.id, 'owner').task.stage).toBe('cancelled')
})
it('hands unknown tool scopes to the owner immediately, regardless of a supplied recommendation', () => {
  const review = scopeReview(resolve('.'), 'item/commandExecution/requestApproval', {
    tool: 'unknown', review: { risk: 'low', decision: 'approve' }, cwd: resolve('.'),
  })
  expect(review).toMatchObject({ risk: 'unknown', decision: 'ask' })
})
it('expires a detached agentMessage only, not the parallel live RPC', async () => {
  const cancel = new AbortController(), results = vi.fn()
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    const question = session!.request('item/tool/requestUserInput', { owner_required: true, source: 'codex_agent_message',
      questions: [{ id: 'q1', question: '请选择目录。' }] }, cancel.signal)
    const command = session!.request('item/commandExecution/requestApproval', { command: 'synthetic operation' })
    results(await Promise.allSettled([question, command]))
    return success()
  } })
  const { task } = h.approve(h.create(['executor'], 'native', undefined, 'auto')); h.effects.start()
  const detail = () => h.engine.taskGroup(task.id, 'owner')
  await vi.waitFor(() => expect(detail().native_requests).toHaveLength(2))
  cancel.abort()
  const [question, command] = detail().native_requests!
  expect(question!.state).toBe('expired')
  expect(command!.state).toBe('pending')
  expect(() => h.dispatcher.respond(task.id, question!.id, { expected_version: detail().task.version,
    decision: 'approve', answers: { q1: ['迟到回答'] } }, identity())).toThrow('失效')
  h.dispatcher.respond(task.id, command!.id, { expected_version: detail().task.version, decision: 'approve' }, identity())
  await h.effects.idle()
  expect(results).toHaveBeenCalledExactlyOnceWith([{ status: 'rejected', reason: expect.any(Error) },
    { status: 'fulfilled', value: { decision: 'accept' } }])
})

it('uses full access without another tool review while retaining the workflow record', async () => {
  const answers: unknown[] = []
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    answers.push(await session!.request('item/fileChange/requestApproval', { grantRoot: resolve('.'), additionalPermissions: { files: true } }))
    answers.push(await session!.request('item/permissions/requestApproval', { permissions: { network: { enabled: true } } }))
    return success()
  } })
  const detail = h.approve(h.create(['analyst'], 'native', undefined, 'full', h.directory, undefined, true)); h.effects.start(); await h.effects.idle()
  expect(answers).toEqual([{ decision: 'accept' }, { permissions: { network: { enabled: true } }, scope: 'turn' }])
  expect(h.store.cluster.events.list(0, detail.task.id).filter(e => e.type === 'permission.approved').map(e => e.data.method)).toEqual(['item/fileChange/requestApproval'])
  expect(h.engine.taskGroup(detail.task.id, 'owner').native_requests).toEqual([])
})
it('dispatches an approved offline Claude work item without expanding its network grant', async () => {
  const run = vi.fn<Reasoner['run']>(async (_role, _input, _schema, _signal, configuration, session) => {
    expect(configuration!.agent.runtime).toBe('claude_cli'); expect(session!.network_access).toBe(false)
    return { thread_id: 'offline-claude', turn_id: 'turn', output: { state: 'ready', summary: '本地文件验证完成' } }
  })
  const h = host({ run }), agent = h.settings.agents().find(agent => agent.role === 'verifier')!
  const { id, version, ...fields } = agent
  h.settings.saveAgent(id, { ...fields, runtime: 'claude_cli', expected_version: version }, identity())
  h.settings.saveRuntime('claude_cli', { expected_version: 0, path: process.execPath, model: 'haiku', api_key_env: '' }, identity())
  const detail = h.approve(h.create(['verifier'])); h.effects.start(); await h.effects.idle()
  expect(run).toHaveBeenCalledTimes(1)
  const completed = h.engine.taskGroup(detail.task.id, 'owner')
  expect(completed.task.stage).toBe('verifying')
  expect(completed.delivery!.artifacts).toHaveLength(1)
  expect(completed.envelope!.network_access).toBe(false)
})
it('executes the explicitly selected custom-role Agent and retains its approved instructions after profile deletion', async () => {
  const run = vi.fn<Reasoner['run']>(async (role, _input, _schema, _signal, config) => {
    expect(role).toBe('材料文献核查'); expect(config!.agent.name).toBe('第二位核查员'); expect(config!.agent.agent_md).toContain('材料文献核查'); expect(config!.agent.reasoning_effort).toBe('high')
    return { thread_id: 'chosen-agent', turn_id: 'turn', output: { state: 'ready', summary: '核查完成' } }
  })
  const h = host({ run }), base = h.settings.agents().find(agent => agent.role === 'researcher')!
  const { id: _id, version: _version, ...fields } = base
  h.settings.saveAgent(undefined, { ...fields, name: '第一位核查员', role: '材料文献核查', agent_md: '' }, identity())
  const chosen = h.settings.saveAgent(undefined, { ...fields, name: '第二位核查员', role: '材料文献核查', reasoning_effort: 'high', agent_md: '' }, identity())
  expect(() => h.create(['材料文献核查'])).toThrow('多个同角色')
  expect(() => h.create(['verifier'], 'native', chosen.id)).toThrow(/匹配|角色/)
  const detail = h.create(['材料文献核查'], 'native', chosen.id)
  expect(detail.envelope!.bindings![0]!.configuration.agent.id).toBe(chosen.id)
  const stale = h.create(['材料文献核查'], 'native', chosen.id)
  h.approve(detail)
  h.settings.deleteAgent(chosen.id, { expected_version: chosen.version }, identity())
  expect(() => h.approve(stale)).toThrow(/没有匹配/)
  h.effects.start(); await h.effects.idle()
  expect(run).toHaveBeenCalledTimes(1); expect(h.engine.taskGroup(detail.task.id, 'owner').task.stage).toBe('verifying')
  const exchanges = h.store.cluster.events.list(0, detail.task.id).filter(event => event.type.startsWith('collaboration.'))
  expect(exchanges.map(event => event.type)).toEqual(['collaboration.command', 'collaboration.reply'])
  expect(exchanges.every(event => event.data.agent_name === '第二位核查员' && event.data.agent_id === chosen.id)).toBe(true)
})
it('publishes a command before execution, then the worker question and reply with their original assignment', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const h = host({ run: async (_role, input, _schema, _signal, _config, session) => {
    const context = JSON.parse(input), events = h.store.cluster.events.list(0, detail.task.id)
    expect(events.find(event => event.type === 'collaboration.command')?.data.text).toContain(context.work_item.acceptance)
    await gate
    const answer = session!.request('item/tool/requestUserInput', { questions: [{ id: 'scope', question: '请总控确认制作范围' }] })
    // The question is visible in the group chat while the master still prepares the user-facing form.
    expect(h.store.cluster.events.list(0, detail.task.id).filter(event => event.type === 'collaboration.question')).toHaveLength(1)
    const pending = h.engine.taskGroup(detail.task.id, 'owner').native_requests![0]!
    h.dispatcher.respond(detail.task.id, pending.id, { expected_version: h.engine.taskGroup(detail.task.id, 'owner').task.version, decision: 'reject' }, identity())
    await answer
    return { thread_id: 'worker-thread', turn_id: 'worker-turn', output: { state: 'ready', summary: '已完成核对，Strength=0，null 保持未测试。Bearer private-test-token' } }
  } })
  const detail = h.create(['analyst'])
  expect(h.store.cluster.events.list(0, detail.task.id).some(event => event.type.startsWith('collaboration.'))).toBe(false)
  h.approve(detail); h.effects.start()
  await vi.waitFor(() => expect(h.store.cluster.events.list(0, detail.task.id).some(event => event.type === 'collaboration.command')).toBe(true))
  expect(h.store.cluster.events.list(0, detail.task.id).some(event => event.type === 'collaboration.reply')).toBe(false)
  release(); await h.effects.idle('launch')
  const exchanges = h.store.cluster.events.list(0, detail.task.id).filter(event => event.type.startsWith('collaboration.'))
  expect(exchanges.map(event => event.type)).toEqual(['collaboration.command', 'collaboration.question', 'collaboration.reply'])
  expect(new Set(exchanges.map(event => event.data.assignment_id)).size).toBe(1)
  expect(new Set(exchanges.map(event => event.data.ticket_id))).toEqual(new Set(h.engine.taskGroup(detail.task.id, 'owner').task.ticket_ids))
  expect(exchanges[1]!.data.text).toBe('请总控确认制作范围')
  expect(exchanges[2]!.data).toMatchObject({ state: 'ready', thread_id: 'worker-thread', turn_id: 'worker-turn' })
  expect(exchanges[2]!.data.text).toContain('Strength=0，null 保持未测试。Bearer [REDACTED]')
  expect(JSON.stringify(exchanges)).not.toContain('private-test-token')
})
it('gives all seven roles native tools, uses immutable profiles, runs the DAG and preserves real results', async () => {
  const calls: string[] = []
  const h = host({ run: async (role, input, schema, signal, config, session) => {
    expect(config!.runtime.model).toBe('snapshot-model')
    expect(session).toBeDefined(); expect(JSON.parse(input).dependencies).toHaveLength(calls.length ? 1 : 0)
    expect(session!.read_only).toBe(false)
    if (role !== 'verifier') writeFileSync(join(session!.directory, `${role}.txt`), role)
    calls.push(role); session!.event('session.started', { thread_id: `thread-${role}` })
    session!.event('item/completed', { item: { type: 'commandExecution', exitCode: 0, aggregatedOutput: 'Bearer secret-test-value' } })
    return { thread_id: `thread-${role}`, turn_id: 'turn', output: { state: 'ready', summary: `${role} 实际完成` } }
  } })
  const detail = h.create(); expect(calls).toEqual([])
  const stale = h.create()
  const approval = h.approve(detail); expect(approval.task.stage).toBe('running'); expect(calls).toEqual([])
  h.settings.saveRuntime('codex_app_server', { expected_version: 1, path: process.execPath, model: 'changed-after-review', api_key_env: '' }, identity())
  expect(() => h.approve(stale)).toThrow(/成员已变化/)
  h.effects.start(); await h.effects.idle('launch')
  expect(calls).toEqual([...ROLES])
  const final = h.engine.taskGroup(detail.task.id, 'owner')
  expect(final.task.stage).toBe('verifying')
  expect(final.work_items.every(item => item.attempts === 1 && item.outcome === 'completed')).toBe(true)
  expect(readFileSync(join(h.directory, 'analyst.txt'), 'utf8')).toBe('analyst')
  expect(readFileSync(join(h.directory, 'document_builder.txt'), 'utf8')).toBe('document_builder')
  expect(JSON.stringify(final.events)).not.toContain('secret-test-value')
  const exchanges = h.store.cluster.events.list(0, detail.task.id).filter(event => event.type.startsWith('collaboration.'))
  expect(exchanges.filter(event => event.type === 'collaboration.command')).toHaveLength(ROLES.length)
  expect(exchanges.filter(event => event.type === 'collaboration.reply')).toHaveLength(ROLES.length)
})

it('keeps the assigned worker identity on intermediate events and their master-scope originals', async () => {
  const h = host({ run: async (_role, _input, _schema, _signal, config) => {
    config!.visible_output!.emit({ action: 'emit_user_message', id: 'check', reply_to_input_id: config!.input_id!,
      text: '开始核对', completes_input: false })
    return success()
  } })
  const { id, version, ...fields } = h.settings.agents().find(agent => agent.id === 'analyst')!
  h.settings.saveAgent(id, { ...fields, expected_version: version, name: '量化分析员' }, identity())
  const detail = h.approve(h.create(['analyst']))
  h.effects.start(); await h.effects.idle()
  const events = h.store.cluster.events.list(0, detail.task.id)
  const { ticket_id, assignment_id } = events.find(event => event.type === 'collaboration.command')!.data
  const identityFields = { agent_id: id, role: 'analyst', ticket_id, assignment_id }
  expect(events.find(event => event.type === 'assistant.message')?.data).toMatchObject({
    ...identityFields, agent_name: '量化分析员', step_index: 1, step_title: 'analyst', attempt: 1, parent_input_id: assignment_id })
  expect(h.store.memory.entries.list(detail.task.id, '@master').find(entry => entry.content === '开始核对'))
    .toMatchObject({ ...identityFields, actor: id })
})

it('records one receipt on actual startup without putting display replies into model input, and records runtime failures', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const h = host({ run: async (_role, input, _schema, _signal, _config, session) => {
    expect(input).not.toContain('自定义答复'); expect(JSON.parse(input).work_item.acceptance).toBe('真实文件与结果')
    session!.event('session.started', { thread_id: 'started-thread' })
    session!.event('session.started', { thread_id: 'started-thread' })
    await gate
    throw new Error('原生受控故障')
  } })
  const { id, version, ...fields } = h.settings.agents().find(agent => agent.id === 'analyst')!
  h.settings.saveAgent(id, { ...fields, expected_version: version, chat_replies: { success: '自定义答复1', failure: '自定义答复2' } }, identity())
  const detail = h.approve(h.create(['analyst'])); h.effects.start()
  const exchanges = () => h.store.cluster.events.list(0, detail.task.id).filter(event => event.type.startsWith('collaboration.'))
  await vi.waitFor(() => expect(exchanges().map(event => event.type)).toEqual(['collaboration.command', 'collaboration.started']))
  expect(JSON.parse(String(exchanges()[1]!.data.text))).toMatchObject({ type: 'session.started', thread_id: 'started-thread' })
  release(); await h.effects.idle()
  expect(exchanges().map(event => event.type)).toEqual(['collaboration.command', 'collaboration.started', 'collaboration.reply'])
  expect(exchanges()[2]!.data).toMatchObject({ state: 'blocked', host_receipt: true, chat_replies: { success: '自定义答复1', failure: '自定义答复2' } })
  expect(exchanges()[2]!.data.text).toContain('原生受控故障')
  h.dispatcher.recover()
  expect(exchanges()).toHaveLength(3)
})
it('does not start after a rolled-back execution approval', async () => {
  const run = vi.fn(); const h = host({ run }); const detail = h.create(['executor'])
  expect(() => h.store.atomic(() => { h.approve(detail); throw new Error('rollback') })).toThrow('rollback')
  h.effects.start(); await h.effects.idle()
  expect(run).not.toHaveBeenCalled(); expect(h.effects.pending('launch')).toBe(false)
  expect(h.store.cluster.events.list(0, detail.task.id).some(event => event.type.startsWith('collaboration.'))).toBe(false)
  expect(h.engine.taskGroup(detail.task.id, 'owner').task.stage).toBe('awaiting_execution_approval')
})
it('honors an explicit read-only scope for the report-materials role', async () => {
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    expect(session!.read_only).toBe(true)
    return { thread_id: 'read-only', turn_id: 'turn', output: { state: 'blocked', summary: '制作演讲稿需要可写范围' } }
  } })
  const detail = h.approve(h.create(['document_builder'], 'native-read-only')); h.effects.start(); await h.effects.idle()
  expect(h.engine.taskGroup(detail.task.id, 'owner').task.stage).toBe('waiting_input')
})
it('accepts a relayed worker answer with an omitted optional field and rejects wrong IDs or invalid values', async () => {
  const questions = [{ id: 'verify', question: '复核范围？', options: [{ label: '服务端' }], allow_custom: false },
    { id: 'remarks', question: '补充说明', optional: true, supplement_for: 'verify', limits: { type: 'string', min: 2 } }]
  const received = vi.fn()
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    received(await session!.request('item/tool/requestUserInput', { questions }))
    return success()
  } })
  const master: Reasoner = { run: async (_role, input) => ({
    thread_id: 'master', turn_id: 'relay', output: { reply: '请确认范围。', questions: JSON.parse(input).questions?.length
      ? questions.map(({ id, question }) => ({ id, question })).reverse() : [] },
  }) }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  clean.push(() => orchestrator.close())
  const { task } = h.approve(h.create(['executor'])); h.effects.start()
  const detail = () => h.engine.taskGroup(task.id, 'owner')
  await vi.waitFor(() => expect(detail().native_requests?.[0]?.communication?.state).toBe('ready'))
  const current = detail(), request = current.native_requests![0]!
  const respond = (answers: Record<string, string[]>) => h.dispatcher.respond(task.id, request.id,
    { expected_version: current.task.version, decision: 'approve', answers }, identity())
  const valid = { verify: ['服务端'] }
  expect(() => respond({ ...valid, wrong: [] })).toThrow('完整回答')
  expect(() => respond({ ...valid, remarks: ['短'] })).toThrow('完整回答')
  expect(() => respond({ remarks: ['补充说明'] })).toThrow('完整回答')
  respond(valid)
  await h.effects.idle()
  expect(received).toHaveBeenCalledExactlyOnceWith({ answers: { verify: { answers: ['服务端'] }, remarks: { answers: [] } } })
})
it('has the master relay a worker question and explain results, with owner replies bound to the original request', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    const options = [...Array.from({ length: 63 }, (_, i) => ({ label: '听众' + i })), { label: '项目组' }]
    const answer = await session!.request('item/tool/requestUserInput', { questions: [{ id: 'audience', question: '内部原始问题', options, allow_custom: false }] })
    expect(answer).toEqual({ answers: { audience: { answers: ['项目组'] } } })
    writeFileSync(join(session!.directory, 'speech.md'), '面向项目组的演讲稿')
    return { thread_id: 'report-materials', turn_id: 'turn', output: { state: 'ready', summary: '内部结果 speech.md' } }
  } })
  const master = { run: vi.fn(async (role, input, _schema, _signal, _config, session) => {
    expect(role).toBe('orchestrator'); expect(session).toBeUndefined()
    const context = JSON.parse(input)
    expect(context.purpose).toBe('master_communication')
    if (context.questions?.length) {
      await gate
      return { thread_id: 'master-question', turn_id: 'q', output: { reply: '我需要确认汇报听众。', questions: [{ id: 'audience', question: '这次演讲面向哪些人？' }] } }
    }
    return { thread_id: 'master-question', turn_id: 'r', output: { control: 'deliver', reply: '演讲稿已生成于 speech.md，未独立验收。', questions: [] } }
  }) } satisfies Reasoner
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  const detail = h.approve(h.create(['document_builder'])); h.effects.start()
  await vi.waitFor(() => expect(master.run).toHaveBeenCalledTimes(1))
  const initial = h.engine.taskGroup(detail.task.id, 'owner'), pending = initial.native_requests![0]!
  expect(() => h.dispatcher.respond(detail.task.id, pending.id, { expected_version: initial.task.version, decision: 'approve', answers: { audience: ['冒充用户'] } }, identity())).toThrow('总控整理')
  release()
  await vi.waitFor(() => expect(h.engine.taskGroup(detail.task.id, 'owner').native_requests![0]!.communication?.state).toBe('ready'))
  const current = h.engine.taskGroup(detail.task.id, 'owner')
  expect(workerParticipation(h.store, current.task)).toMatchObject([{ state: 'input' }])
  expect(current.native_requests![0]!.communication!.questions).toEqual([{ id: 'audience', question: '这次演讲面向哪些人？' }])
  expect((current.native_requests![0]!.params.questions as { options: unknown[] }[])[0]!.options[63]).toEqual({ label: '项目组' })
  expect(() => h.dispatcher.respond(detail.task.id, pending.id, { expected_version: current.task.version, decision: 'approve', answers: {} }, identity())).toThrow('完整回答')
  const response = { expected_version: current.task.version, decision: 'approve', answers: { audience: ['项目组'] } }, command = identity()
  expect(() => h.dispatcher.respond(detail.task.id, pending.id, response, { ...command, actor: 'intruder' })).toThrow('所有者')
  h.dispatcher.respond(detail.task.id, pending.id, response, command)
  expect(h.dispatcher.respond(detail.task.id, pending.id, response, command)).toEqual({ answered: pending.id })
  await h.effects.idle()
  const final = h.engine.taskGroup(detail.task.id, 'owner')
  expect(final.task).toMatchObject({ stage: 'completed', reply: '演讲稿已生成于 speech.md，未独立验收。' })
  expect(readFileSync(join(h.directory, 'speech.md'), 'utf8')).toContain('项目组')
  expect(h.store.memory.entries.list(detail.task.id, '').filter(entry => entry.kind === 'agent.reply').every(entry => entry.role === 'orchestrator')).toBe(true)
  const ticketId = final.task.ticket_ids[0]!, assignmentId = h.store.tickets.get(ticketId)!.assignments.at(-1)!.id
  h.effects.enqueue('communication', assignmentId, { ticketId, assignmentId }); await h.effects.idle()
  expect(master.run).toHaveBeenCalledTimes(2)
})
it.each(['notice', 'typed'] as const)('relays only the original worker questions on master quota exhaustion (%s)', async kind => {
  const questions = [{ id: 'audience', question: '请明确听众范围。', options: [{ label: '项目组' }] },
    { id: 'title', question: '报告标题是什么？' }]
  const answer = vi.fn()
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    answer(await session!.request('item/tool/requestUserInput', { questions }))
    return success()
  } })
  const master: Reasoner = { run: async (_role, input) => {
    if (JSON.parse(input).questions?.length)
      throw kind === 'typed' ? new NativeProviderFailure('private-provider-payload', 'quota')
        : new Error('AGY 模型额度已用尽，本轮未完成。private-provider-payload', { cause: new Error('private-cause') })
    return { thread_id: 'master', turn_id: 'end', output: { control: 'deliver', reply: '已完成。', questions: [] } }
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  clean.push(() => orchestrator.close())
  const { task } = h.approve(h.create(['executor'])); h.effects.start()
  const detail = () => h.engine.taskGroup(task.id, 'owner')
  await vi.waitFor(() => expect(detail().native_requests?.[0]?.communication?.state).toBe('ready'))
  const current = detail(), request = current.native_requests![0]!
  expect(request.communication).toEqual({ state: 'ready', reply: expect.stringContaining('额度已用尽'),
    questions: questions.map(({ id, question }) => ({ id, question })) })
  expect(answer).not.toHaveBeenCalled()
  const events = h.store.cluster.events.list(0, task.id, 1000)
  expect(events.filter(e => e.type === 'orchestrator.notice_failed').map(e => e.data))
    .toEqual([expect.objectContaining({ request_id: request.id, reason: expect.stringContaining('额度已用尽') })])
  expect(events.some(e => e.type === 'worker.questions_answered')).toBe(false)
  expect(JSON.stringify([current, events, h.store.memory.entries.list(task.id)])).not.toMatch(/private-provider-payload|private-cause/)
  const respond = (answers: Record<string, string[]>) => h.dispatcher.respond(task.id, request.id,
    { expected_version: current.task.version, decision: 'approve', answers }, identity())
  expect(() => respond({ audience: ['项目组'], wrong: ['伪造'] })).toThrow('完整回答')
  expect(answer).not.toHaveBeenCalled()
  respond({ audience: ['项目组'], title: ['阶段汇报'] })
  await h.effects.idle()
  expect(answer).toHaveBeenCalledExactlyOnceWith({ answers: { audience: { answers: ['项目组'] }, title: { answers: ['阶段汇报'] } } })
  expect(detail().task.stage).toBe('completed')
})

it.each(['id', 'text', 'count', 'duplicate', 'blank', 'timeout'] as const)('rejects an invalid quota handoff (%s)', async kind => {
  const questions = [{ id: 'one', question: '听众？' }, { id: kind === 'duplicate' ? 'one' : 'two', question: kind === 'blank' ? ' ' : '标题？' }]
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    await session!.request('item/tool/requestUserInput', { questions })
    return success()
  } })
  const master: Reasoner = { run: async () => {
    const ticket = h.store.tickets.get(task.ticket_ids[0]!)!
    const persisted = ticket.assignments.at(-1)!.native!.requests![0]!.params.questions as typeof questions
    if (kind === 'id') persisted[0]!.id = 'other'
    if (kind === 'text') persisted[0]!.question = '替换后的问题？'
    if (kind === 'count') persisted.pop()
    h.store.tickets.save(ticket)
    throw new Error(kind === 'timeout' ? 'AGY 调用超时，无法判断是否额度不足。' : 'AGY 模型额度已用尽，本轮未完成。')
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  clean.push(() => orchestrator.close())
  const { task } = h.approve(h.create(['executor'])); h.effects.start()
  await vi.waitFor(() => expect(h.engine.taskGroup(task.id, 'owner').native_requests?.[0]?.communication).toEqual({ state: 'failed' }))
  expect(h.store.cluster.events.list(0, task.id).some(e => e.type === 'worker.questions_answered')).toBe(false)
})
it.each(['answer', 'retry', 'reject'] as const)('keeps the original live request actionable after a relay timeout (%s)', async action => {
  const questions = [{ id: 'scope', question: '范围？' }], received = vi.fn()
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    received(await session!.request('item/tool/requestUserInput', { questions }))
    return success()
  } })
  let calls = 0
  const master: Reasoner = { async run() {
    if (!calls++) throw new Error('timeout')
    return { thread_id: 'master', turn_id: 'turn', output: { reply: '补充', questions } }
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  clean.push(() => orchestrator.close())
  const { task } = h.approve(h.create(['executor'])); h.effects.start()
  const detail = () => h.engine.taskGroup(task.id, 'owner'), current = () => detail().native_requests![0]!
  await vi.waitFor(() => expect(current()?.communication?.state).toBe('failed'))
  const original = current()
  expect(original.relay_original_hash).toBeTruthy()
  expect(detail().task.blocker).toBeUndefined()
  if (action === 'retry') {
    const retry = identity(), version = detail().task.version
    for (let i = 0; i < 2; i++) h.dispatcher.retryRelay(task.id, original.id, { expected_version: version }, retry)
    await vi.waitFor(() => expect(current().communication?.state).toBe('ready'))
    expect(current().id).toBe(original.id)
    expect(calls).toBe(2)
  }
  const answer = { expected_version: detail().task.version, ...(action === 'reject' ? { decision: 'reject' } :
    { decision: 'approve', answers: { scope: ['当前项目'] } }) }
  const command = identity()
  for (let i = 0; i < 2; i++) h.dispatcher.respond(task.id, original.id, answer, command)
  await h.effects.idle()
  expect(received).toHaveBeenCalledExactlyOnceWith({ answers: action === 'reject' ? {} : { scope: { answers: ['当前项目'] } } })
})

it('keeps a worker question internal when the master changes its request identity', async () => {
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    await session!.request('item/tool/requestUserInput', { questions: [{ id: 'audience', question: '内部问题' }] })
    return { thread_id: 'worker', turn_id: 'turn', output: { state: 'ready', summary: 'result' } }
  } })
  const master: Reasoner = { run: async () => ({ thread_id: 'master', turn_id: 'turn',
    output: { reply: '无效转达', questions: [{ id: 'foreign', question: '错误问题' }] } }) }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  const detail = h.approve(h.create(['document_builder'])); h.effects.start()
  await vi.waitFor(() => expect(h.engine.taskGroup(detail.task.id, 'owner').native_requests![0]?.communication?.state).toBe('failed'))
  const current = h.engine.taskGroup(detail.task.id, 'owner'), request = current.native_requests![0]!
  expect(request.communication?.questions).toBeUndefined()
  expect(() => h.dispatcher.respond(detail.task.id, request.id, { expected_version: current.task.version, decision: 'approve', answers: { audience: ['项目组'] } }, identity())).toThrow('总控整理')
})
it('discards a late master reply when the task is cancelled', async () => {
  let release!: () => void
  // Keep the task cancellable while the master is preparing its reply.
  const h = host({ run: async (_role, _input, _schema, _signal, _config, session) => {
    await session!.request('item/tool/requestUserInput', { questions: [{ id: 'scope', question: '确认范围' }] })
    return { thread_id: 'worker', turn_id: 'turn', output: { state: 'ready', summary: '内部结果' } }
  } })
  const master: Reasoner = { run: async () => { await new Promise<void>(resolve => { release = resolve });
    return { thread_id: 'master', turn_id: 'turn', output: { reply: '迟到的总控说明', questions: [{ id: 'scope', question: '确认范围' }] } } } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  const detail = h.approve(h.create(['verifier'])); h.effects.start()
  await vi.waitFor(() => expect(release).toBeDefined())
  const current = h.engine.taskGroup(detail.task.id, 'owner')
  orchestrator.cancel(detail.task.id)
  h.engine.stopTaskGroup(detail.task.id, { expected_version: current.task.version }, identity())
  release(); await h.effects.idle()
  expect(h.engine.taskGroup(detail.task.id, 'owner').task.reply).toBeUndefined()
  expect(h.store.memory.entries.list(detail.task.id, '').some(entry => entry.content.includes('迟到的总控说明'))).toBe(false)
})
it('keeps a native approval pending, rejects other owners and makes the answered command idempotent', async () => {
  const h = host({ run: async (role, input, schema, signal, config, session) => {
    const reply = await session!.request('item/commandExecution/requestApproval', { threadId: 'native', command: 'echo test' })
    expect(reply).toEqual({ decision: 'accept' })
    return { thread_id: 'native', turn_id: 'turn', output: { state: 'ready', summary: 'verified' } }
  } })
  const detail = h.approve(h.create(['executor'])); h.effects.start()
  await vi.waitFor(() => expect(h.engine.taskGroup(detail.task.id, 'owner').native_requests).toHaveLength(1))
  const current = h.engine.taskGroup(detail.task.id, 'owner'), request = current.native_requests![0]!
  const response = { expected_version: current.task.version, decision: 'approve' as const }, command = identity()
  expect(() => h.dispatcher.respond(detail.task.id, request.id, response, { ...command, actor: 'intruder' })).toThrow('所有者')
  h.dispatcher.respond(detail.task.id, request.id, response, command)
  expect(h.dispatcher.respond(detail.task.id, request.id, response, command)).toEqual({ answered: request.id })
  await h.effects.idle()
  expect(() => h.dispatcher.respond(detail.task.id, request.id, { ...response, expected_version: h.engine.taskGroup(detail.task.id, 'owner').task.version }, identity())).toThrow('失效')
})
it('shows cancelling until the owned call has actually exited and ignores its late result', async () => {
  let release!: () => void
  const h = host({ run: async () => { await new Promise<void>(resolve => { release = resolve }); return { thread_id: 'late', turn_id: 'late', output: { state: 'ready', summary: 'late result' } } } })
  const detail = h.approve(h.create(['executor'])); h.effects.start()
  await vi.waitFor(() => expect(release).toBeDefined())
  const current = h.engine.taskGroup(detail.task.id, 'owner')
  expect(h.engine.stopTaskGroup(detail.task.id, { expected_version: current.task.version }, identity()).task.stage).toBe('cancelling')
  h.dispatcher.recover()
  expect(h.engine.taskGroup(detail.task.id, 'owner').task.stage).toBe('cancelling')
  release(); await h.effects.idle()
  const final = h.engine.taskGroup(detail.task.id, 'owner')
  expect(final.task.stage).toBe('cancelled'); expect(final.grant!.revoked_at).toBeTruthy()
  expect(JSON.stringify(final)).not.toContain('late result')
  expect(final.events.some(event => event.type === 'collaboration.reply')).toBe(false)
})
it('retains an unstarted assignment when its approved directory disappears in the launch queue', async () => {
  const run = vi.fn(async () => success()), h = host({ run })
  const directory = mkdtempSync(join(h.directory, 'workspace-'))
  const { task } = h.approve(h.create(['executor'], 'native-read-only', undefined, undefined, directory))
  const ticketId = task.ticket_ids[0]!, original = h.store.tickets.get(ticketId)!.assignments[0]!
  expect(h.effects.pending('launch', original.id)).toBe(true)
  rmdirSync(directory)
  h.effects.start(); await h.effects.idle()
  const blocked = h.engine.taskGroup(task.id, 'owner')
  expect(blocked.task).toMatchObject({ stage: 'waiting_input', blocker: expect.stringContaining('工作目录') })
  expect(blocked.events.at(-1)).toMatchObject({ type: 'execution.blocked', data: { code: 'workspace_missing', phase: 'preflight' } })
  expect(h.store.tickets.get(ticketId)!.assignments).toEqual([{ ...original, deferred: true }])
  expect(h.effects.pending('communication')).toBe(true)
  expect(() => h.engine.resumeTaskExecution(task.id, { expected_version: blocked.task.version }, identity())).toThrow('工作目录')
  mkdirSync(directory)
  const next = await h.restart()
  expect(run).not.toHaveBeenCalled()
  next.engine.resumeTaskExecution(task.id, { expected_version: blocked.task.version }, identity())
  await next.effects.idle()
  expect(run).toHaveBeenCalledOnce()
  expect(next.engine.taskGroup(task.id, 'owner').task.stage).toBe('verifying')
  expect(h.store.tickets.get(ticketId)!.assignments.map(a => a.id)).toEqual([original.id])
})
it('recovers a lost launch row only for an unstarted assignment with current authorization', async () => {
  const run = vi.fn(async () => success()), h = host({ run })
  const approved = h.approve(h.create(['executor'])), revoked = h.approve(h.create(['executor']))
  for (const { task } of [approved, revoked]) {
    const assignment = h.store.tickets.get(task.ticket_ids[0]!)!.assignments[0]!
    h.effects.cancel('launch', assignment.id)
  }
  h.store.cluster.grants.revoke(revoked.task.grant_id!, new Date().toISOString())
  const next = await h.restart()
  expect(next.engine.taskGroup(approved.task.id, 'owner').task.stage).toBe('verifying')
  expect(next.engine.taskGroup(revoked.task.id, 'owner').task.stage).toBe('waiting_input')
  expect(run).toHaveBeenCalledOnce()
})
it('keeps a post-start workspace refusal out of automatic launch recovery', async () => {
  const run = vi.fn<Reasoner['run']>(async (_role, _input, _schema, _signal, _config, session) => {
    session!.event('session.started', { thread_id: 'started-thread' })
    rmdirSync(session!.directory)
    return success()
  })
  const h = host({ run }), directory = mkdtempSync(join(h.directory, 'started-'))
  const { task } = h.approve(h.create(['executor'], 'native-read-only', undefined, undefined, directory))
  h.effects.start(); await h.effects.idle()
  const latest = h.store.tickets.get(task.ticket_ids[0]!)!.assignments.at(-1)!
  expect(latest.deferred).toBeUndefined()
  expect(latest.native).toMatchObject({ state: 'interrupted', thread_id: 'started-thread' })
  expect(latest.native?.error).toContain('工作目录')
  expect(latest.native?.error).not.toContain('未派发')
  mkdirSync(directory)
  const next = await h.restart()
  expect(next.engine.taskGroup(task.id, 'owner').task.stage).toBe('waiting_input')
  expect(run).toHaveBeenCalledOnce()
})
it('finishes a durable stop on restart without accepting a late result or replaying the worker', async () => {
  let release!: () => void
  const run = vi.fn(async () => { await new Promise<void>(resolve => { release = resolve }); return success() })
  const h = host({ run }), { task } = h.approve(h.create(['executor']))
  h.effects.start()
  await vi.waitFor(() => expect(release).toBeDefined())
  const current = h.engine.taskGroup(task.id, 'owner')
  h.engine.stopTaskGroup(task.id, { expected_version: current.task.version }, identity())
  h.dispatcher.close(); release()
  const next = await h.restart()
  next.dispatcher.recover(); await next.effects.idle()
  const final = next.engine.taskGroup(task.id, 'owner')
  expect(final.task.stage).toBe('cancelled')
  expect(final.grant!.revoked_at).toBeTruthy()
  expect(final.events.filter(e => e.type === 'task.cancelled')).toHaveLength(1)
  expect(final.events.some(e => e.type === 'collaboration.reply')).toBe(false)
  expect(h.store.tickets.get(task.ticket_ids[0]!)!.assignments[0]!.native?.state).toBe('stopped')
  expect(run).toHaveBeenCalledOnce()
  expect(next.engine.deleteTaskGroup(task.id, { expected_version: final.task.version }, identity())).toEqual({ deleted: task.id })
})
it('keeps an unconfirmed native exit visible after a crash during cancellation', async () => {
  const run = vi.fn(), h = host({ run }), { task } = h.approve(h.create(['executor']))
  h.dispatcher.close()
  const ticket = h.store.tickets.get(task.ticket_ids[0]!)!
  ticket.assignments[0]!.native = { runtime: 'codex_app_server', configuration_hash: 'test', state: 'running', thread_id: 'existing' }
  h.store.tickets.save(ticket)
  h.engine.stopTaskGroup(task.id, { expected_version: task.version }, identity())
  const next = await h.restart()
  expect(next.engine.taskGroup(task.id, 'owner').task).toMatchObject({ stage: 'cancelled', blocker: expect.stringContaining('核对') })
  expect(h.store.tickets.get(ticket.id)!.assignments[0]!.native).toMatchObject({ state: 'interrupted', thread_id: 'existing', error: expect.stringContaining('核对') })
  expect(run).not.toHaveBeenCalled()
})
it('does not replay a durable starting call after restart recovery', async () => {
  const run = vi.fn(); const h = host({ run }), detail = h.approve(h.create(['executor']))
  const ticket = h.store.tickets.get(detail.task.ticket_ids[0]!)!
  ticket.assignments[0]!.native = { runtime: 'codex_app_server', configuration_hash: 'test', state: 'starting', thread_id: 'existing' }
  h.store.tickets.save(ticket); h.dispatcher.recover(); h.effects.start(); await h.effects.idle()
  expect(run).not.toHaveBeenCalled()
  expect(h.engine.taskGroup(detail.task.id, 'owner').task.blocker).toContain('没有自动重发')
})
it('freezes selected project Skill text into the execution package before later uninstall', async () => {
  const run = vi.fn<Reasoner['run']>(async (role, _input, _schema, _signal, config) => {
    expect(config!.agent.skills.map(item => item.name)).toEqual(['data-check'])
    return { thread_id: role, turn_id: 'turn', output: { state: 'ready', summary: 'Verified selected Skill' } }
  })
  const h = host({ run })
  const skill = h.settings.installSkill({ expected_version: 0, name: 'data-check', description: 'Keep measurements', content: 'Keep zero and null distinct.' }, identity())
  const { id, version, ...agent } = h.settings.agents().find(agent => agent.id === 'executor')!
  h.settings.saveAgent(id, { ...agent, expected_version: version, skill_ids: [skill.id] }, identity())
  const detail = h.create(['executor'])
  expect(detail.envelope!.bindings![0]!.configuration.agent.skills[0]?.content).toBe('Keep zero and null distinct.')
  const stale = h.create(['executor'])
  h.approve(detail)
  h.settings.uninstallSkill(skill.id, { expected_version: 1 }, identity())
  expect(() => h.approve(stale)).toThrow(/成员已变化/)
  h.effects.start(); await h.effects.idle()
  expect(run).toHaveBeenCalledOnce()
})

it('resumes an existing native thread only after an explicit owner command, keeping the previous assignment', async () => {
  let calls = 0
  const h = host({ run: async (role, input, schema, signal, config, session) => {
    calls++
    if (calls === 1) {
      session!.event('session.started', { thread_id: 'recover-thread' })
      return { thread_id: 'recover-thread', turn_id: 'first', output: { state: 'blocked', summary: 'test interruption' } }
    }
    expect(session!.resumed_thread).toBe('recover-thread')
    expect(input).toContain('按本轮交接重新读取文件、核对摘要并重跑受影响的测试')
    expect(input).toContain('不要重复已完成的外部操作')
    return { thread_id: 'recover-thread', turn_id: 'second', output: { state: 'ready', summary: 'resumed and verified' } }
  } })
  const detail = h.approve(h.create(['executor'])); h.effects.start(); await h.effects.idle()
  expect(calls).toBe(1)
  const blocked = h.engine.taskGroup(detail.task.id, 'owner')
  expect(blocked.task.stage).toBe('waiting_input')
  h.engine.resumeTaskExecution(detail.task.id, { expected_version: blocked.task.version }, identity())
  await h.effects.idle()
  expect(calls).toBe(2)
  const final = h.engine.taskGroup(detail.task.id, 'owner')
  expect(final.work_items[0]!.attempts).toBe(2); expect(final.task.stage).toBe('verifying')
  expect(final.work_items[0]!.resumption).toBe('confirmed')
  expect(final.events.filter(e => e.type === 'collaboration.reply').at(-1)?.data.resumption).toBe('confirmed')
})
it.each(['lost-binding', 'no-receipt', 'foreign-start', 'foreign-turn', 'foreign-result-event', 'foreign-result', 'after-load', 'after-turn', 'success'])(
  'uses a verified native receipt after worker timeout and restart: %s', async scenario => {
    const run = vi.fn<Reasoner['run']>(async (_role, input, _schema, _signal, _config, session) => {
      if (run.mock.calls.length === 1) {
        session!.event('session.started', { thread_id: 'original' })
        throw new Error('stream timeout')
      }
      expect(session!.resumed_thread).toBe('original')
      expect(JSON.parse(input).require_resume).toBe(true)
      if (scenario === 'no-receipt') throw new Error('startup timeout')
      session!.event('session.started', { thread_id: scenario === 'foreign-start' ? 'wrong' : 'original' })
      if (scenario === 'foreign-turn') session!.event('session.turn', { thread_id: 'wrong', turn_id: 'turn' })
      if (scenario === 'foreign-result-event') session!.event('native.result', { thread_id: 'original' }, 'wrong')
      if (scenario === 'after-load') throw new Error('stream timeout after loading the original session')
      if (scenario === 'after-turn') {
        session!.event('session.turn', { thread_id: 'original', turn_id: 'next' })
        throw new Error('stream timeout after receiving the turn receipt')
      }
      return { thread_id: scenario === 'foreign-result' ? 'wrong' : 'original', turn_id: 'next',
        output: { state: 'ready', summary: 'resumed' } }
    })
    const h = host({ run }), { task } = h.approve(h.create(['executor']))
    h.effects.start(); await h.effects.idle()
    const keys = h.store.keys('cluster-runtime-session:' + task.id + ':worker:')
    expect(keys).toHaveLength(1)
    if (scenario === 'lost-binding') h.store.delete(keys[0]!)
    const next = await h.restart()
    const blocked = next.engine.taskGroup(task.id, 'owner')
    expect(blocked.task.stage).toBe('waiting_input')
    if (scenario === 'lost-binding') {
      expect(next.engine.taskResumeEligibility(task.id, 'owner')).toMatchObject({ ok: false, code: 'native_binding_changed' })
      expect(() => next.engine.resumeTaskExecution(task.id, { expected_version: blocked.task.version }, identity())).toThrow('原生会话绑定')
      const after = next.engine.taskGroup(task.id, 'owner')
      expect(after.task).toEqual(blocked.task)
      expect(after.last_seq).toBe(blocked.last_seq)
      expect(after.work_items[0]?.attempts).toBe(1)
      expect(run).toHaveBeenCalledOnce()
      return
    }
    expect(next.engine.taskResumeEligibility(task.id, 'owner')).toEqual({ ok: true })
    next.engine.resumeTaskExecution(task.id, { expected_version: blocked.task.version }, identity())
    await next.effects.idle()
    const final = next.engine.taskGroup(task.id, 'owner')
    expect(run).toHaveBeenCalledTimes(2)
    const actual = h.store.tickets.get(task.ticket_ids[0]!)!.assignments.at(-1)!
    const confirmed = ['success', 'after-turn'].includes(scenario)
    const expected = confirmed ? 'confirmed' : 'unconfirmed'
    expect(actual.resumeThreadId).toBe('original')
    expect(actual.native?.thread_id).toBe(confirmed || scenario === 'after-load' ? 'original' : undefined)
    expect(actual.native?.turn_id).toBe(confirmed ? 'next' : undefined)
    expect(final.work_items[0]?.resumption).toBe(expected)
    expect(final.task.stage).toBe(scenario === 'success' ? 'verifying' : 'waiting_input')
    const events = final.events.filter(e => e.data.assignment_id === actual.id)
    expect(events.find(e => e.type === 'collaboration.command')?.data.resumption).toBe('requested')
    expect(events.find(e => e.type === 'collaboration.reply')?.data.resumption).toBe(expected)
    if (confirmed || scenario === 'after-load') expect(events.find(e => e.type === 'native.session.started')?.data.resumption).toBe('requested')
    if (scenario === 'after-turn') expect(events.find(e => e.type === 'native.session.turn')?.data.resumption).toBe('confirmed')
    if (!confirmed) {
      expect(actual.report?.summary).toContain('未确认续接原会话')
      expect(next.dispatcher.recovery(actual.id)?.side_effects).toBe('external_or_unknown')
      expect(next.engine.taskResumeEligibility(task.id, 'owner')).toMatchObject({ ok: false, code: 'native_reference_missing' })
    }
  })
it('preserves a verified source through a rejected pre-submit load, but never infers it from a request or an empty tool count', async () => {
  const run = vi.fn<Reasoner['run']>(async (_role, _input, _schema, _signal, _config, session) => {
    if (run.mock.calls.length === 1) {
      session!.event('session.started', { thread_id: 'original' })
      throw new Error('stream timeout')
    }
    expect(session!.resumed_thread).toBe('original')
    return { thread_id: 'original', turn_id: 'second', output: { state: 'ready', summary: 'verified' } }
  })
  const h = host({ run }), { task } = h.approve(h.create(['executor'])), id = task.id
  h.effects.start(); await h.effects.idle()
  const key = h.store.keys('cluster-runtime-session:' + id + ':worker:')[0]!, saved = h.store.get(key)!
  const eligibility = () => h.engine.taskResumeEligibility(id, 'owner')
  const resume = () => h.engine.resumeTaskExecution(id, { expected_version: h.store.cluster.groups.get(id)!.version }, identity())
  const attempts = () => h.store.tickets.get(task.ticket_ids[0]!)!.assignments
  expect(eligibility()).toEqual({ ok: true })
  resume()
  h.store.delete(key) // binding changed after command acceptance but before the queued launch
  await h.effects.idle()
  const second = attempts().at(-1)!
  expect(attempts()).toHaveLength(2)
  expect(second.resumeThreadId).toBe('original')
  expect(second.native?.resumption).toBe('unconfirmed')
  expect(second.native?.thread_id).toBeUndefined()
  const audit = h.dispatcher.recovery(second.id)!
  expect(audit).toMatchObject({ submission: 'not_sent', side_effects: 'none', tool_records_complete: true, error_class: 'unknown' })
  expect(eligibility()).toMatchObject({ ok: false, code: 'native_binding_changed' })
  h.store.set(key, saved)
  const auditKey = 'native-recovery:' + second.id
  for (const unsafe of [{ submission: undefined, side_effects: 'external_or_unknown', tool_records_complete: false },
    { submission: 'sending' }, { side_effects: 'external_or_unknown' }, { tool_records_complete: false },
    { audit: {} }, { audit: { ...audit.audit, pending: 1 } }]) {
    h.store.set(auditKey, { ...audit, ...unsafe })
    expect(eligibility()).toMatchObject({ ok: false, code: 'native_reference_missing' })
    expect(resume).toThrow('缺少可核对')
  }
  expect(attempts()).toHaveLength(2)
  expect(run).toHaveBeenCalledOnce()
  h.store.set(auditKey, audit)
  const next = await h.restart()
  expect(next.engine.taskResumeEligibility(id, 'owner')).toEqual({ ok: true })
  next.engine.resumeTaskExecution(id, { expected_version: h.store.cluster.groups.get(id)!.version }, identity())
  await next.effects.idle()
  expect(attempts().at(-1)?.native).toMatchObject({ thread_id: 'original', resumption: 'confirmed' })
  expect(attempts()[1]?.native?.thread_id).toBeUndefined()
  expect(run).toHaveBeenCalledTimes(2)
})
it('records a stateless API retry as a fresh call even if the same host id is reported', async () => {
  let calls = 0
  const h = host({ run: async (_role, input, _schema, _signal, _config, session) => {
    expect(session!.resumed_thread).toBeUndefined()
    session!.event('session.started', { thread_id: 'local-id' })
    if (++calls === 1) throw new Error('timeout')
    expect(JSON.parse(input).require_resume).toBeUndefined()
    expect(input).toContain('未续接原会话')
    return { thread_id: 'local-id', turn_id: 'second', output: { state: 'ready', summary: 'checked' } }
  } })
  h.settings.saveRuntime('local_api', { expected_version: 0, path: 'http://127.0.0.1:11434/v1', model: 'local-snapshot', api_key_env: '' }, identity())
  const { id, version, ...fields } = h.settings.agents().find(agent => agent.id === 'executor')!
  h.settings.saveAgent(id, { ...fields, runtime: 'local_api', model: 'chosen-local-model', expected_version: version }, identity())
  const { task } = h.approve(h.create(['executor'], 'native-read-only'))
  h.effects.start(); await h.effects.idle()
  const blocked = h.engine.taskGroup(task.id, 'owner')
  h.engine.resumeTaskExecution(task.id, { expected_version: blocked.task.version }, identity())
  await h.effects.idle()
  const final = h.engine.taskGroup(task.id, 'owner')
  expect(final.work_items[0]).toMatchObject({ attempts: 2, resumption: 'fresh', outcome: 'completed' })
  expect(final.events.filter(e => e.type === 'collaboration.started').at(-1)?.data.resumption).toBe('fresh')
})
it.each(['agy', 'codex', 'unverified-effect', 'foreign', 'stale-file'] as const)(
  'replaces only an explicitly missing native session after a second owner request (%s)', async scenario => {
    const agy = scenario === 'agy' || scenario === 'foreign'
    const adapter = agy ? new NativeCli('antigravity_cli', { binary: process.execPath, timeout_ms: 6000,
      prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'agy', scenario === 'foreign' ? 'missing-other' : 'missing-load'] })
      : new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'missing-thread'], timeout_ms: 6000 })
    let originalStarted = false
    const run = vi.fn<Reasoner['run']>(async (...args) => {
      const session = args[5]!
      if (session.resumed_thread) return adapter.run(...args)
      const first = !originalStarted
      originalStarted = true
      const thread_id = first ? 'original' : 'replacement'
      session.event('session.started', { thread_id })
      session.submission?.('accepted')
      if (!first) return { thread_id, turn_id: 'new-turn', output: { state: 'ready', summary: '已按原要求核对完成' } }
      if (scenario === 'unverified-effect') {
        for (const status of ['started', 'completed']) session.event('native.tool', { call_id: 'cmd', name: 'run_command', status })
      } else {
        const item = { id: 'edit', type: 'fileChange', changes: [{ path: 'progress.txt', kind: { type: 'update' } }] }
        session.event('item/started', { item })
        writeFileSync(join(session.directory, 'progress.txt'), 'preserved')
        session.event('item/completed', { item: { ...item, status: 'completed' } })
      }
      throw new Error('stream interrupted')
    })
    const h = host({ run })
    if (agy) {
      h.settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'fixture', api_key_env: '' }, identity())
      const { id, version, ...agent } = h.settings.agents().find(agent => agent.id === 'executor')!
      h.settings.saveAgent(id, { ...agent, runtime: 'antigravity_cli', expected_version: version }, identity())
    }
    let plan = h.create(['executor'])
    if (agy) plan = h.engine.saveTaskEnvelope(plan.task.id, { expected_version: plan.task.version, runtime: 'agent_profiles', working_directory: h.directory,
      tools: ['native'], external_data: '仅合成协议测试资料', max_workers: 1, network_access: true }, identity())
    const { task } = h.approve(plan), ticket = task.ticket_ids[0]!
    const resume = () => h.engine.resumeTaskExecution(task.id, { expected_version: h.store.cluster.groups.get(task.id)!.version }, identity())
    const eligibility = () => h.engine.taskResumeEligibility(task.id, 'owner')
    h.effects.start(); await h.effects.idle()
    expect(eligibility()).toEqual({ ok: true })
    resume(); await h.effects.idle()
    expect(run).toHaveBeenCalledTimes(2)
    const failed = h.store.tickets.get(ticket)!.assignments.at(-1)!
    const audit = h.dispatcher.recovery(failed.id)
    if (scenario === 'foreign') {
      expect(audit?.session_unavailable).toBeUndefined()
      expect(eligibility().ok).toBe(false)
      return
    }
    expect(audit).toMatchObject({ session_unavailable: true, submission: 'not_sent', side_effects: 'none' })
    if (scenario === 'stale-file') writeFileSync(join(h.directory, 'progress.txt'), 'changed')
    if (scenario === 'unverified-effect' || scenario === 'stale-file') {
      expect(eligibility()).toMatchObject({ ok: false, code: 'unsafe_replay' })
      expect(resume).toThrow()
      expect(run).toHaveBeenCalledTimes(2)
      return
    }
    expect(eligibility()).toEqual({ ok: true, fresh_ticket_ids: [ticket] })
    resume(); await h.effects.idle()
    expect(run).toHaveBeenCalledTimes(3)
    expect(run.mock.calls[2]![5]?.resumed_thread).toBeUndefined()
    expect(JSON.parse(run.mock.calls[2]![1])).not.toHaveProperty('recovery_context')
    expect(JSON.parse(run.mock.calls[2]![1])).toMatchObject({
      worker_authorization: { ticket_id: ticket, grant_id: task.grant_id },
    })
    expect(h.engine.taskGroup(task.id, 'owner')).toMatchObject({
      task: { plan_id: task.plan_id, grant_id: task.grant_id, stage: 'verifying' },
      work_items: [{ id: ticket, attempts: 3, resumption: 'fresh' }],
    })
  })

it('rejects a different Codex thread before sending the resumed turn or starting any tools', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'native-resume-')); clean.push(() => rmSync(directory, { recursive: true, force: true }))
  const adapter = new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'approval'] })
  const event = vi.fn(), request = vi.fn(async () => ({}))
  await expect(adapter.run('executor', 'continue', {}, new AbortController().signal, undefined,
    { directory, resumed_thread: 'old', read_only: false, network_access: false, event, request })).rejects.toThrow('原生会话编号不匹配')
  expect(event.mock.calls.map(args => args[0])).not.toContain('session.started')
  expect(request).not.toHaveBeenCalled()
})

it('retains native file and command tools under an offline grant, records events and answers native approvals', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'native-codex-')); clean.push(() => rmSync(directory, { recursive: true, force: true }))
  const adapter = new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'approval'] })
  const events: string[] = [], request = vi.fn(async () => ({ decision: 'accept' }))
  const result = await adapter.run('executor', 'execute', {}, new AbortController().signal, undefined,
    { directory, read_only: false, network_access: false, event: type => { events.push(type) }, request })
  expect(result.output).toEqual({ state: 'ready', summary: '工具执行并检查完成' })
  expect(request).toHaveBeenCalledOnce(); expect(events).toContain('item/completed')
  expect(readFileSync(join(directory, 'native-result.txt'), 'utf8')).toBe('native tool output')
})
it('waits for the owned native process to exit when a running tool session is cancelled', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'native-stop-')); clean.push(() => rmSync(directory, { recursive: true, force: true }))
  const adapter = new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'hang'] })
  const abort = new AbortController()
  await expect(adapter.run('executor', 'execute', {}, abort.signal, undefined,
    { directory, read_only: false, network_access: false, event: type => { if (type === 'item/started') abort.abort() }, request: async () => ({}) })).rejects.toThrow('取消')
  // The adapter promise is settled only after child close; cleanup can remove the directory immediately.
  writeFileSync(join(directory, 'closed.txt'), 'closed')
})
it('does not count time waiting for a native approval as runtime silence', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'native-approval-idle-')); clean.push(() => rmSync(directory, { recursive: true, force: true }))
  const adapter = new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'approval'],
    timeout_ms: 5000, idle_timeout_ms: 200 })
  const result = await adapter.run('executor', 'execute', {}, new AbortController().signal, undefined,
    { directory, read_only: false, network_access: false, event: () => {}, request: async () => {
      await new Promise(resolve => setTimeout(resolve, 700)); return { decision: 'accept' }
    } })
  expect(result.output).toEqual({ state: 'ready', summary: '工具执行并检查完成' })
})
it('inherits configured native integrations when the approved writable scope allows network tools', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'native-online-')); clean.push(() => rmSync(directory, { recursive: true, force: true }))
  const adapter = new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'online'] })
  const result = await adapter.run('researcher', 'research', {}, new AbortController().signal, undefined,
    { directory, read_only: false, network_access: true, event: () => {}, request: async () => ({}) })
  expect(result.output).toMatchObject({ state: 'ready' })
})
it.each(['ask', 'auto', 'full'] as const)('passes %s permissions through the real Codex stdio thread and turn protocol', async mode => {
  const adapter = new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), `permission-${mode}`], timeout_ms: 5000 })
  const h = host(adapter), detail = h.approve(h.create(['analyst'], 'native', undefined, mode, h.directory, undefined, mode === 'full'))
  h.effects.start(); await h.effects.idle()
  expect(h.engine.taskGroup(detail.task.id, 'owner').task.stage).toBe('verifying')
  expect(readFileSync(join(h.directory, 'native-result.txt'), 'utf8')).toBe('native tool output')
})

it('refuses a Codex runtime that replaces the owner with its own automatic reviewer', async () => {
  const adapter = new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'permission-auto-unsupported'], timeout_ms: 5000 })
  const h = host(adapter), detail = h.approve(h.create(['analyst'], 'native', undefined, 'auto'))
  h.effects.start(); await h.effects.idle()
  expect(h.engine.taskGroup(detail.task.id, 'owner').task.stage).toBe('waiting_input')
  expect(h.engine.taskGroup(detail.task.id, 'owner').task.blocker).toContain('未确认由宿主处理审批')
})
