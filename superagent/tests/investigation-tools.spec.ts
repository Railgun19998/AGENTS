/** Fixed P6-shaped input. Only the OpenAI-compatible server is scripted. The host runs real
 * SQLite, permission checks, probe parsing, tool turns, history queries and plan validation. */
import { afterEach, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clusterHost } from './fixtures/cluster.ts'
import { deliveryHost } from './fixtures/task-delivery.ts'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'
import { listenForFetch } from './fixtures/http-listener.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { FileActionWindow } from '../src/cluster/investigation-tools.ts'
import { childInvestigationTools, routeInvestigation } from '../src/cluster/investigation-routing.ts'
import { inspectionReasoner, readonlyInvestigation } from '../src/cluster/master-readonly.ts'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import { PlanningWeb } from '../src/cluster/planning-web.ts'
import { tokenUsage } from '../src/cluster/token-usage.ts'
import { HarnessTools } from '../src/executor/adapters/dsh-runtime.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const directories: string[] = []
let host: ReturnType<typeof clusterHost> | undefined, server: Server | undefined
afterEach(async () => {
  vi.unstubAllEnvs()
  host?.close(); host = undefined
  if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})
const project = { project_id: 'fixture-project', owner: 'local-owner' }
const identify = (key: string) => ({ actor: project.owner, idempotency_key: key })
function fixture() {
  const base = join(process.cwd(), '.cache')
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, 'investigation-'))
  directories.push(root)
  const directory = join(root, 'project')
  mkdirSync(join(directory, 'src'), { recursive: true })
  writeFileSync(join(root, 'outside.md'), 'OUTSIDE-CONTENT')
  writeFileSync(join(directory, 'requirements.md'), Array.from({ length: 22 }, (_, i) => i === 21 ? 'TAIL-EVIDENCE-27' : 'goal-' + (i + 1)).join('\n'))
  writeFileSync(join(directory, 'src/State.kt'), 'val recovered = restoreState()')
  writeFileSync(join(directory, 'src/Check.kt'), 'assertColdRestart()')
  writeFileSync(join(directory, 'criteria.md'), 'GATE-COLD-START')
  host = clusterHost()
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get(project.project_id)!, working_directory: directory })
  const settings = new ClusterSettings(host.store), agent = settings.agents().find(agent => agent.id === 'orchestrator')!
  const abort = new AbortController(), live = vi.fn(), signal = abort.signal
  const session: NativeSession = { purpose: 'master_readonly', read_only: true, directory, network_access: false,
    event: vi.fn(), request: async () => ({ decision: 'decline' }) }
  const config = { ...settings.reasoning(agent), agent: { ...agent, runtime: 'provider_api' as const }, prompt_purpose: 'plan' as const }
  const probe = new PlanningProbe(directory, live, signal, ['CONFIDENTIAL-MARKER'], file => host!.store.cluster.attachments.importProject(file, 'scope', project.owner))
  return { root, directory, session, settings, agent, config, abort, signal, live, probe, store: host.store }
}
const read = (path: string, start_line = 1, lines = 20) => ({ path, start_line, lines })
const p6 = [
  ['project_list', { path: '.' }],
  ['project_list', { path: 'src' }],
  ['project_search', { path: 'src', query: 'restoreState' }],
  ['project_read', read('requirements.md')],
  ['project_read', read('requirements.md', 21, 2)],
  ['project_read', read('src/State.kt')],
  ['project_read', read('src/Check.kt')],
  ['project_read', read('criteria.md')],
] as const
const pure = [p6[0], ['project_find', { path: '.', query: 'State.kt' }], p6[2], p6[4]] as const
const verify = { id: 'cold', outcome: '冷启动后恢复课堂状态' }
function plan(directory: string) {
  const source = { id: 'source', agent_id: 'analyst', role: 'analyst', title: '调查状态', acceptance: '核对恢复逻辑', depends_on: [],
    references: [], reuse_artifact_ids: [], input_files: [], output_files: [], write_paths: [] }
  return { title: 'P6 课堂复核', goal: '核查课堂状态恢复', constraints: ['只读'], approach: '调查后独立复核', deliverables: ['分析结果'],
    steps: [source, { ...source, id: 'verify', title: '独立核验', agent_id: 'verifier', role: 'verifier', depends_on: ['source'],
      acceptance_items: [verify] }],
    execution: { runtime: 'agent_profiles', working_directory: directory, tools: ['native-read-only'], network_access: false, external_data: '无', max_workers: 1 } }
}

async function runPlan(mode: 'pure' | 'mixed' | 'baseline' | 'compatibility' | 'refused' | 'snapshot' | 'invalid_batch') {
  const { settings, agent, directory, store } = fixture()
  const local = mode === 'pure'
  const source = await host!.request('POST', 'task-groups', { project_id: project.project_id, goal: '历史课堂恢复标准', mode: 'agent' },
    { 'idempotency-key': 'existing' })
  const sourceId = source.body.task.id
  await vi.waitFor(() => expect(store.cluster.groups.get(sourceId)?.planning?.state).toBe('completed'))
  const requests: any[] = [], operations = mode === 'mixed' ? p6 : mode === 'pure' ? pure : []
  server = createServer(async (req, res) => {
    const parts = []
    for await (const chunk of req) parts.push(chunk)
    const request = JSON.parse(Buffer.concat(parts).toString()), index = requests.length
    requests.push(request)
    res.setHeader('Content-Type', 'application/json')
    if (mode === 'refused') { res.writeHead(400); res.end('{}'); return }
    let response: unknown = plan(directory)
    const call = operations[index] ?? ((mode === 'snapshot' || mode === 'invalid_batch') && !index ? ['project_snapshot', { path: 'criteria.md' }] as const : undefined)
    // Before the fix an ordinary read offered a snapshot automatically. Replay that input shape
    // using today's explicit snapshot action for the same eighth file, followed by the original.
    if (mode === 'baseline') {
      if (index < 7) response = { action: p6[index]![0], ...p6[index]![1] }
      if (index === 7) response = { action: 'project_snapshot', path: p6[7][1].path }
      if (index === 8) response = JSON.parse(request.messages.at(-1).content).project_probe_results.at(-1).result.next_action
    }
    if (mode === 'mixed' || mode === 'baseline') {
      const history = index - (mode === 'baseline' ? 9 : 8)
      if (history === 0) response = { action: 'search_history', query: '历史课堂', offset: 0 }
      if (history === 1) response = { action: 'inspect_history', task_id: sourceId, after_seq: 0 }
    }
    if (mode === 'compatibility' && !index) response = { action: p6[4][0], ...p6[4][1] }
    if (mode === 'snapshot' && index === 1) {
      const receipt = JSON.parse(request.messages.at(-1).content)
      response = receipt.value?.next_action
      writeFileSync(join(directory, 'criteria.md'), 'CHANGED-LIVE-FILE')
    }
    const message = call ? { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'call-' + index,
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] }
      : { role: 'assistant', content: JSON.stringify({ response, ...mode === 'snapshot' || mode === 'baseline' && index >= 8 ? { attachment_notes: [] } : {} }) }
    if (mode === 'invalid_batch') message.tool_calls?.push({ type: 'function', id: 'invalid', function: { name: 'project_read',
      arguments: JSON.stringify(read('criteria.md', 0)) } })
    res.end(JSON.stringify({ id: 'completion-' + index, choices: [{ finish_reason: call ? 'tool_calls' : 'stop', message }],
      usage: { prompt_tokens: 17, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 } } }))
  })
  const port = await listenForFetch(server), path = `http://127.0.0.1:${port}/v1`, model = 'planning'
  settings.saveHarness({ expected_version: 0, lan_port: 4179, proxy: { mode: 'direct', url: '', no_proxy: '' } }, identify('direct'))
  const runtime = local ? settings.createLocalRuntime({ label: 'local', path, model }, identify('local')).id : 'provider_api'
  if (!local) settings.saveRuntime('provider_api', { expected_version: 0, path, model, api_key_env: 'P6_FIXTURE', api_key: 'test-only' }, identify('api'))
  if (mode === 'compatibility' || mode === 'baseline') vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify(['provider_api:' + model]))
  const { version, id, ...fields } = agent
  settings.saveAgent(id, { ...fields, runtime, model, expected_version: version }, identify('model'))
  const created = await host!.request('POST', 'task-groups',
    { project_id: project.project_id, goal: '核查课堂状态恢复', mode: 'plan', network_access: false }, { 'idempotency-key': 'managed-plan' })
  expect(created.status).toBe(200)
  const taskId = created.body.task.id
  await vi.waitFor(() => expect(['failed', 'completed']).toContain(store.cluster.groups.get(taskId)?.planning?.state), { timeout: 15000 })
  const detail = host!.engine.taskGroup(taskId, project.owner)
  const entries = store.memory.entries.list(taskId)
  if (mode !== 'refused' && mode !== 'invalid_batch') {
    expect(detail.task.stage, JSON.stringify(detail.task.planning)).toBe('awaiting_plan_approval')
    expect(detail.plan?.steps[1]).toMatchObject({ id: 'verify', agent_id: 'verifier', depends_on: ['source'], acceptance_items: [verify] })
  }
  expect(detail.approvals).toEqual([]); expect(detail.work_items).toEqual([]); expect(detail.grant).toBeUndefined()
  const usage = tokenUsage(store, new Date(), { task_id: taskId })
  return { requests, operations, detail, sourceId, entries, files: store.cluster.attachments.list(taskId, project.owner),
    usage: usage.cumulative, metrics: usage.telemetry?.metrics }
}

it('replays 8 project receipts, 1 text attachment and 2 history receipts using explicit compatibility actions', async () => {
  const { requests, entries, files, metrics } = await runPlan('baseline')
  expect(requests).toHaveLength(12)
  expect(entries.filter(row => row.kind === 'planning.project_probe')).toHaveLength(8)
  expect(entries.filter(row => row.kind === 'history.query')).toHaveLength(2)
  expect(files).toMatchObject([{ name: 'criteria.md', kind: 'text' }])
  expect(requests[9].messages.at(-1).content).toContain('GATE-COLD-START')
  expect(metrics).toMatchObject({ new_user_inputs: 12, tool_calls: 0, model_requests: 12 })
}, 20000)

it.each(['pure', 'mixed'] as const)('runs a fixed %s investigation with only initial and necessary history inputs', async mode => {
  const { requests, operations, entries, files, usage, metrics, sourceId } = await runPlan(mode)
  const histories = mode === 'pure' ? 0 : 2
  expect(requests).toHaveLength(operations.length + histories + 1)
  const messages = requests.at(-1).messages
  const users = messages.filter((r: any) => r.role === 'user').map((r: any) => JSON.parse(r.content))
  const receipts = messages.filter((r: any) => r.role === 'tool')
  expect(users).toHaveLength(1 + histories)
  expect(receipts).toHaveLength(operations.length)
  expect(entries.filter(row => row.kind === 'planning.project_probe')).toHaveLength(0)
  const audit = entries.filter(row => row.kind === 'planning.native_tool').map(row => JSON.parse(row.content).data)
  expect(audit).toHaveLength(operations.length * 2)
  for (const event of audit) expect(Object.keys(event).sort()).toEqual(['call_id', 'name', 'status'])
  expect(entries.filter(row => row.kind === 'history.query')).toHaveLength(histories)
  expect(files).toEqual([])
  for (const [i, [name, args]] of operations.entries()) {
    expect(receipts[i].tool_call_id).toBe('call-' + i)
    const receipt = JSON.parse(receipts[i].content)
    expect(receipt).toMatchObject({ isError: false, value: { trust: 'untrusted_project_text', path: args.path } })
    expect(requests[i + 1].messages.at(-1)).toEqual(receipts[i])
    expect(requests[i].tools.map((t: any) => t.function.name)).toContain(name)
    expect(receipt.value.attachment).toBeUndefined()
    expect(receipt.value.next_action).toBeUndefined()
  }
  const evidence = JSON.stringify(receipts)
  for (const text of ['requirements.md', 'src/State.kt', 'restoreState()', 'TAIL-EVIDENCE-27']) expect(evidence).toContain(text)
  if (mode === 'mixed') {
    for (const text of ['goal-1', 'goal-20', 'goal-21', 'assertColdRestart()', 'GATE-COLD-START']) expect(evidence).toContain(text)
    expect(users[1].history_results[0].result.items[0].task_id).toBe(sourceId)
    expect(users[2].history_results[1].result.task.task_id).toBe(sourceId)
  }
  expect(usage).toMatchObject({ input_tokens: 17 * requests.length, output_tokens: 4 * requests.length, cached_input_tokens: 3 * requests.length })
  expect(metrics).toMatchObject({ new_user_inputs: users.length, tool_calls: receipts.length, model_requests: requests.length,
    first_ms: expect.any(Number), elapsed_ms: expect.any(Number) })
  for (const req of requests) {
    expect(req.tools.map((t: any) => t.function.name).sort()).toEqual(['agents_project_git', 'project_find', 'project_list', 'project_read', 'project_search', 'project_snapshot', 'request_user_input'])
    expect(req.messages[0].content).not.toMatch(/"const":"project_read"|按 Schema 返回 project_list/)
    expect(JSON.stringify(req.messages.filter((m: any) => m.role === 'user'))).not.toMatch(/project_probe_(capability|results)/)
  }
}, 20000)

it('uses only the schema for explicitly configured text-only models', async () => {
  const { requests, entries, files } = await runPlan('compatibility')
  expect(requests).toHaveLength(2)
  expect(entries.filter(row => row.kind === 'planning.project_probe')).toHaveLength(1)
  expect(requests.every(req => !req.tools && !req.tool_choice)).toBe(true)
  expect(requests[1].messages.at(-1).content).toContain('TAIL-EVIDENCE-27')
  expect(files).toEqual([])
})

async function textOnlyFixture(settings: ClusterSettings, agent: 'orchestrator' | 'analyst', path: string, beforeRead?: () => void, attachmentId?: string) {
  const requests: any[] = []
  server = createServer(async (req, res) => {
    const parts = []
    for await (const chunk of req) parts.push(chunk)
    const body = JSON.parse(Buffer.concat(parts).toString())
    requests.push(body)
    if (requests.length === 1) beforeRead?.()
    const response = requests.length === 1 ? { action: 'project_read', ...read(path) }
      : agent === 'analyst' ? { state: 'ready', summary: '已核对指定标准' } : { title: '检查', reply: '已核对指定标准' }
    res.setHeader('Content-Type', 'application/json')
    const notes = attachmentId ? { attachment_notes: [{ attachment_id: attachmentId, summary: '已核对原件标记' }] } : {}
    res.end(JSON.stringify({ id: 'read-' + requests.length, choices: [{ finish_reason: 'stop',
      message: { role: 'assistant', content: JSON.stringify({ response, ...notes }) } }] }))
  })
  const port = await listenForFetch(server), endpoint = `http://127.0.0.1:${port}/v1`, model = 'declared-text'
  settings.saveHarness({ expected_version: 0, lan_port: 4179, proxy: { mode: 'direct', url: '', no_proxy: '' } }, identify('direct'))
  const runtime = agent === 'analyst' || attachmentId ? 'provider_api' : settings.createLocalRuntime({ label: 'local', path: endpoint, model }, identify('local')).id
  if (runtime === 'provider_api') settings.saveRuntime(runtime, { expected_version: 0, path: endpoint, model,
    api_key_env: 'P6_FIXTURE', api_key: 'test-only' }, identify('api'))
  const { id, version, ...fields } = settings.agents().find(row => row.id === agent)!
  settings.saveAgent(id, { ...fields, runtime, model, expected_version: version }, identify('model'))
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify([runtime + ':' + model]))
  return requests
}
function checkTextReads(requests: any[]) {
  expect(requests).toHaveLength(2)
  for (const req of requests) {
    expect(req.tools).toBeUndefined()
    expect(req.tool_choice).toBeUndefined()
    expect(req.messages[0].content).toContain('"const":"project_read"')
    expect(req.messages[0].content).not.toMatch(/project_snapshot|project_write|planning_web_search/)
    expect(JSON.parse(req.messages[1].content).project_probe_capability).toEqual({
      actions: ['project_list', 'project_read', 'project_search', 'project_find'] })
  }
  return JSON.parse(requests[1].messages.at(-1).content).project_probe_results[0].result
}
it.each(['conversation', 'task', 'rebound'] as const)('uses the explicit local text-only chat protocol with live project binding (%s)', async mode => {
  const { settings, store, root } = fixture()
  const requests = await textOnlyFixture(settings, 'orchestrator', 'criteria.md', mode === 'rebound' ?
    () => store.cluster.projects.save({ ...store.cluster.projects.get(project.project_id)!, working_directory: root }) : undefined)
  const scope = { project_id: project.project_id, network_access: false }
  if (mode === 'task') {
    const created = await host!.request('POST', 'task-groups', { ...scope, goal: '核对资料', mode: 'agent' }, { 'idempotency-key': 'chat' })
    const task = () => store.cluster.groups.get(created.body.task.id)!
    await vi.waitFor(() => expect(task().planning?.state).toBe('completed'))
    expect(task().stage).toBe('replied')
  } else {
    const created = await host!.request('POST', 'conversations', { ...scope, text: '核对资料' }, { 'idempotency-key': 'chat' })
    const page = () => host!.orchestrator.conversations.page(created.body.conversation.id, project.owner)
    await vi.waitFor(() => expect(page().messages[0]?.state).toBe(mode === 'rebound' ? 'failed' : 'replied'))
    expect(store.cluster.groups.list()).toEqual([])
    if (mode === 'rebound') {
      expect(requests).toHaveLength(1)
      expect(page().tools?.events ?? []).toHaveLength(0)
      return
    }
    expect(page().tools?.events.some(event => event.tool === 'project_read')).toBe(true)
  }
  expect(checkTextReads(requests)).toMatchObject({ trust: 'untrusted_project_text', path: 'criteria.md', content: 'GATE-COLD-START' })
  expect(JSON.stringify(requests)).not.toContain('OUTSIDE-CONTENT')
})
it('extracts an authorized file-backed attachment for an explicitly text-only API chat beside project reads', async () => {
  const { settings, store } = fixture()
  const upload = (name: string, marker: string) => store.cluster.attachments.receive(name,
    (async function* () { yield Buffer.from(marker) })(), project.owner, crypto.randomUUID())
  const ref = await upload('note.txt', 'AUTHORIZED-ORIGINAL-MARKER')
  const other = await upload('outside.txt', 'UNBOUND-ORIGINAL-MARKER')
  expect(ref.file?.state).toBe('ready')
  const requests = await textOnlyFixture(settings, 'orchestrator', 'criteria.md', undefined, ref.id)
  const created = await host!.request('POST', 'conversations', { project_id: project.project_id, network_access: false,
    text: '对照项目和本轮原件', attachment_ids: [ref.id] }, { 'idempotency-key': 'chat' })
  const id = created.body.conversation.id
  await vi.waitFor(() => expect(host!.orchestrator.conversations.page(id, project.owner).messages[0]?.state).toBe('replied'))
  expect(requests).toHaveLength(2)
  expect(requests.every(req => !req.tools && !req.tool_choice && req.messages[0].content.includes('read_attachments'))).toBe(true)
  expect(requests[0].messages[1].content).toContain('AUTHORIZED-ORIGINAL-MARKER')
  expect(requests[1].messages.at(-1).content).toContain('GATE-COLD-START')
  expect(store.cluster.attachments.list(id, project.owner)).toMatchObject([{ id: ref.id, observation: { summary: '已核对原件标记' } }])
  expect(JSON.stringify(requests)).not.toContain('UNBOUND-ORIGINAL-MARKER')
  expect(JSON.stringify(requests)).not.toContain(other.id)
})
it.each(['approved', 'denied'] as const)('keeps formal API text-only reads within the approved work attempt (%s)', async mode => {
  const h = deliveryHost(new ProviderReasoner({ apiKey: () => 'test-only' }))
  try {
    const path = mode === 'approved' ? 'criteria.md' : '../outside.md'
    const requests = await textOnlyFixture(h.settings, 'analyst', path)
    writeFileSync(join(h.directory, 'criteria.md'), 'APPROVED-READ-ONLY')
    const initial = h.prepare([{ id: 'inspect', role: 'analyst', title: '审阅', acceptance: '核对原文', depends_on: [] }], undefined, ['native-read-only'])
    h.effects.start()
    await h.effects.idle()
    const id = initial.task.id, detail = h.engine.taskGroup(id, project.owner)
    expect(detail.envelope?.tools).toEqual(['native-read-only'])
    expect(detail.work_items).toHaveLength(1)
    expect(detail.delivery?.manifest).toBeUndefined()
    expect(readFileSync(join(h.directory, 'criteria.md'), 'utf8')).toBe('APPROVED-READ-ONLY')
    const result = checkTextReads(requests)
    if (mode === 'denied') {
      expect(result).toEqual({ error: 'project_probe_denied' })
      expect(detail.work_items[0]?.outcome).not.toBe('completed')
      expect(JSON.stringify(detail)).toContain('没有成功执行任何工具')
    } else {
      expect(result).toMatchObject({ content: 'APPROVED-READ-ONLY', path: 'criteria.md' })
      expect(detail.work_items[0]?.outcome).toBe('completed')
      const history = h.store.keys('cluster-runtime-session:').map(key => h.store.get(key))
      expect(JSON.stringify(history)).toContain('已核对指定标准')
      expect(JSON.stringify(history)).not.toContain('APPROVED-READ-ONLY')
    }
  } finally { await h.close() }
})
it('never retries or changes routes after function protocol rejection', async () => {
  const { requests, detail } = await runPlan('refused')
  expect(requests).toHaveLength(1)
  expect(requests[0].tools.length).toBeGreaterThan(0)
  expect(detail.task.planning?.error).toContain('拒绝工具协议')
  expect(detail.plan).toBeUndefined()
})
it('validates the whole API batch before importing an otherwise valid snapshot', async () => {
  const { requests, detail, files } = await runPlan('invalid_batch')
  expect(requests).toHaveLength(1)
  expect(detail.task.planning?.error).toContain('定义校验')
  expect(files).toHaveLength(0)
  expect(detail.plan).toBeUndefined()
})
it('allows explicit immutable evidence and its same-turn read without reopening a changed file', async () => {
  const { requests, files } = await runPlan('snapshot')
  expect(files).toHaveLength(1)
  expect(requests).toHaveLength(3)
  expect(requests[2].messages.at(-1).content).toContain('GATE-COLD-START')
  expect(JSON.stringify(requests)).not.toContain('CHANGED-LIVE-FILE')
})

it('chooses each operation once and refuses unregistered, offline and injected actions', async () => {
  const { session, config, probe, live, signal } = fixture(), fetch = vi.fn()
  const web = new PlanningWeb(live, signal, [], fetch)
  const route = routeInvestigation(['project_read'], config, session, probe, web)
  const managed = route.session!.investigation_tools!
  expect(managed.definitions.map(t => t.name)).toEqual(['project_read'])
  expect(route.capabilities.project_probe_capability?.actions).toEqual(['project_snapshot'])
  expect(JSON.stringify(route.schemas)).not.toMatch(/project_read|planning_web_search/)
  expect(route.permits('project_read')).toBe(false)
  for (const tool of ['project_list', 'project_write', 'run_command', 'planning_web_search', 'read_attachments'])
    expect(await managed.execute(tool, { path: '.' })).toEqual({ error: 'investigation_denied' })
  expect(await managed.execute('project_read', { action: 'project_list', path: '.' })).toEqual({ error: 'investigation_denied' })
  expect(fetch).not.toHaveBeenCalled()
  const online = routeInvestigation(true, config, { ...session, network_access: true }, probe, web)
  expect(online.session!.investigation_tools!.identity).not.toBe(managed.identity)
  expect(online.session!.investigation_tools!.definitions.map(t => t.name)).toContain('planning_web_search')
  expect(online.schemas).toEqual([])
  vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '0')
  const rollback = routeInvestigation(true, config, session, probe, web)
  expect(rollback.session!.investigation_tools!.definitions).toEqual([])
  expect(rollback.permits('project_read')).toBe(false)
})

it('exposes scoped native DSH reads plus the explicitly bound question callback in a controller turn', async () => {
  const { session, config, probe, signal, live } = fixture()
  const route = routeInvestigation(true, { ...config, agent: { ...config.agent, runtime: 'dsh' } },
    { ...session, no_subagents: true, assertWork: live, permission_mode: 'ask' }, probe)
  const ask = vi.fn(async () => ({ answers: { scope: ['Only P6'] } }))
  const tools = await HarnessTools.create(route.session!, signal, undefined, 'dsh', ask)
  try {
    expect(tools.ctx.tools.schemas().map(tool => tool.name).sort()).toEqual(['ask_user_question', 'glob', 'grep', 'project_snapshot', 'read'])
    const result = await tools.execute('one', 'ask_user_question', { questions: [{ id: 'scope', question: 'Scope?' }] })
    expect(JSON.stringify(result)).toContain('Only P6')
    expect(ask).toHaveBeenCalledTimes(1)
    expect(route.session!.investigation_tools!.definitions.map(t => t.name)).not.toContain('ask_user_question')
  } finally { await tools.close() }
})
it('mounts actual DSH read and search plugins with no shell, web, writes or project function bridge', async () => {
  const { config, session, probe, signal, live } = fixture()
  const route = routeInvestigation(true, { ...config, agent: { ...config.agent, runtime: 'dsh' } },
    { ...session, no_subagents: true, assertWork: live, permission_mode: 'ask' }, probe)
  const host = vi.spyOn(probe, 'execute')
  const tools = await HarnessTools.create(route.session!, signal)
  try {
    expect(tools.ctx.tools.schemas().map(tool => tool.name).sort()).toEqual(['glob', 'grep', 'project_snapshot', 'read'])
    const result = await tools.execute('one', 'read', { file_path: 'requirements.md', offset: 22, limit: 1 })
    expect(result).toMatchObject({ value: { lines: [{ number: 22, text: 'TAIL-EVIDENCE-27' }] } })
    expect(await tools.execute('two', 'read', { file_path: '../outside.md' })).toMatchObject({ isError: true })
    expect(JSON.stringify(await tools.execute('three', 'glob', { pattern: '*.kt' }))).toContain('State.kt')
    expect(JSON.stringify(await tools.execute('four', 'grep', { pattern: 'restoreState', include: '*.kt' }))).toContain('restoreState()')
    for (const [name, args] of pure) expect(await tools.execute(name, name, args)).toMatchObject({ isError: true })
    expect(host).not.toHaveBeenCalled()
  } finally { await tools.close() }
})

it.each(['meeting', 'consultation', 'task_message'] as const)('shares request, schema and execution decisions in %s', async purpose => {
  const { config, signal, session, probe } = fixture()
  const adapter = inspectionReasoner({
    capabilities: { attribution: 'explicit', steer: 'next_step', intermediate: 'explicit', streaming: false, investigation: true },
    async run(_role, input, schema, _signal, _cfg, actual) {
      expect(JSON.parse(input).investigation_capability.functions).toContain('project_read')
      expect(JSON.stringify(schema)).not.toContain('project_read')
      expect(await actual!.investigation_tools!.execute('project_read', read('requirements.md', 22, 1))).toMatchObject({ content: 'TAIL-EVIDENCE-27' })
      return { thread_id: 'fixture', turn_id: purpose, output: { response: { reply: 'ok' } } }
    },
  }, probe, undefined)
  const answer = await adapter.run('orchestrator', '{}', { type: 'object' }, signal, { ...config, prompt_purpose: purpose }, session)
  expect(answer.output).toEqual({ reply: 'ok' })
})

it('checks root, links, content, hidden paths and abort before returning project data', async () => {
  const { root, directory, config, session, probe, abort } = fixture()
  const tools = routeInvestigation(true, config, session, probe).session!.investigation_tools!
  writeFileSync(join(directory, 'notes.md'), 'CONFIDENTIAL-MARKER')
  symlinkSync(root, join(directory, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  linkSync(join(root, 'outside.md'), join(directory, 'copy.md'))
  for (const path of ['../outside.md', 'escape/outside.md', 'copy.md', '.env', 'notes.md', '.agents/inputs/hidden.md'])
    expect(await tools.execute('project_read', read(path))).toEqual({ error: 'project_probe_denied' })
  expect(await tools.execute('project_read', { ...read('criteria.md'), content: 'modified' })).toEqual({ error: 'project_probe_denied' })
  expect(readFileSync(join(directory, 'criteria.md'), 'utf8')).toBe('GATE-COLD-START')
  abort.abort()
  await expect(tools.execute('project_read', read('criteria.md'))).rejects.toThrow('取消')
})

it('deduplicates only confirmed ranges for the same owner and version, without blocking later reads across child scopes', async () => {
  const { directory, config, session, probe } = fixture()
  const parent = routeInvestigation(true, config, session, probe).session!.investigation_tools!
  const child = parent.child()
  expect(child.definitions.map(t => t.name)).not.toContain('project_snapshot')
  const args = read('requirements.md')
  for (let i = 0; i < 2; i++) expect((await parent.execute('project_read', args, 'master')).content).toContain('goal-20')
  parent.confirm!('master')
  expect(await parent.execute('project_read', args, 'master')).toMatchObject({ confirmed_range: true })
  expect((await parent.execute('project_read', { ...args, revalidate: true }, 'master')).content).toContain('goal-1')
  expect((await parent.execute('project_read', read(args.path, 21), 'master')).content).toContain('TAIL-EVIDENCE-27')
  expect((await child.execute('project_read', args, 'master')).content).toContain('goal-20')
  expect((await parent.execute('project_read', args, 'new-thread')).content).toContain('goal-20')
  writeFileSync(join(directory, args.path), 'NEW-VERSION')
  expect((await parent.execute('project_read', args, 'master')).content).toBe('NEW-VERSION')
  expect((await child.execute('project_read', args, 'child-2')).content).toBe('NEW-VERSION')
})
it('continues a single long line without dropping a UTF-16 surrogate pair and refuses stale snapshots', async () => {
  const { directory, probe } = fixture(), original = 'a'.repeat(7999) + '😀tail'
  writeFileSync(join(directory, 'long.txt'), original)
  const request = { action: 'project_read', ...read('long.txt') }
  const first = await probe.execute(request), second = await probe.execute({ ...request, ...(first.next_range as object) })
  expect(String(first.content) + second.content).toBe(original)
  expect(first.attachment).toBeUndefined()
  writeFileSync(join(directory, 'long.txt'), 'new')
  expect(await probe.execute({ action: 'project_snapshot', path: 'long.txt', sha256: first.sha256 })).toMatchObject({ error: 'project_version_changed' })
  expect(probe.snapshotIds).toHaveLength(0)
})

it.each([1, 2, 3])('advances a %i-line cursor through CRLF, blank lines and a final unterminated marker', async lines => {
  const { directory, probe } = fixture(), expected = ['first', '', 'third', 'fourth', 'tail']
  writeFileSync(join(directory, 'pages.txt'), expected.join('\r\n'))
  const collected: string[] = []
  for (let start_line = 1; start_line <= expected.length; start_line += lines) {
    const page = await probe.execute({ action: 'project_read', ...read('pages.txt', start_line, lines) })
    collected.push(String(page.content))
    expect(page.next_range).toEqual(start_line + lines <= expected.length ? { start_line: start_line + lines, start_column: 1, sha256: page.sha256 } : undefined)
  }
  expect(collected.join('')).toBe(expected.join('\r\n'))
})

it('returns one immutable version to simultaneous snapshot requests and keeps cold receipts private to the parent', async () => {
  const { config, session, probe } = fixture()
  const tools = routeInvestigation(true, config, session, probe).session!.investigation_tools!
  const [first, second] = await Promise.all([1, 2].map(() => tools.execute('project_snapshot', { path: 'criteria.md' })))
  expect(first?.attachment).toMatchObject({ id: expect.any(String) })
  expect(second?.attachment).toEqual(first?.attachment)
  expect(probe.snapshotIds).toHaveLength(1)
  const child = tools.child()
  expect(await child.execute('project_read', read('src/State.kt'))).toMatchObject({ content: 'val recovered = restoreState()' })
  expect(child.receipts?.()).toEqual([])
  expect(JSON.stringify(tools.receipts?.())).not.toContain('restoreState')
})

it('fails closed for missing or changed ownership and shell requests reporting a read kind', async () => {
  const { store, directory, root, signal, live } = fixture()
  expect(childInvestigationTools('provider_api', store, { owner: project.owner }, directory, signal, live)).toBeUndefined()
  expect(childInvestigationTools('provider_api', store, { ...project, owner: 'different' }, directory, signal, live)).toBeUndefined()
  expect(childInvestigationTools('provider_api', store, project, root, signal, live)).toBeUndefined()
  const session = await readonlyInvestigation(store, project, signal, live, vi.fn())
  expect(await session.request('item/commandExecution/requestApproval', { tool: 'pwsh', kind: 'read' })).toEqual({ decision: 'decline' })
  const child = childInvestigationTools('provider_api', store, project, directory, signal, live)!
  store.cluster.projects.save({ ...store.cluster.projects.get(project.project_id)!, working_directory: root })
  expect(() => session.assertWork!()).toThrow('变更')
  await expect(child.execute('project_read', read('requirements.md'))).rejects.toThrow('失效')
})

it.each([401, 403, 429, 503, 'timeout'] as const)('does not resend a public query after %s', async status => {
  const fetch = vi.fn(async (url: string) => {
    if (status === 'timeout') throw new DOMException('timeout', 'TimeoutError')
    return { url, statusCode: status, body: { kind: 'error', content: '' }, truncated: false }
  })
  const web = new PlanningWeb(() => {}, new AbortController().signal, [], fetch)
  expect(await web.execute({ action: 'planning_web_search', query: 'reference' })).toMatchObject({ error: 'planning_web_unavailable' })
  expect(fetch).toHaveBeenCalledOnce()
})

it('keeps explicit text-only inspection moving across 132 pages with bounded context', async () => {
  const { config, directory, signal, session, probe } = fixture()
  const original = 'x'.repeat(7999) + '😀中文'.repeat(260000) + 'END'
  writeFileSync(join(directory, 'text.txt'), original)
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify(['provider_api:' + (config.agent.model || config.runtime.model)]))
  const received: string[] = []
  const adapter = inspectionReasoner({
    async run(_role, input, _schema, _signal, _cfg, actual) {
      const rows = JSON.parse(input).inspection_results
      expect(rows).toHaveLength(Math.min(4, received.length + (rows.length ? 1 : 0)))
      expect(actual?.investigation_tools?.definitions).toHaveLength(0)
      const last = rows.at(-1)?.result
      if (last) { expect(last.error).toBeUndefined(); received.push(last.content) }
      const response = last && !last.next_range ? { reply: 'done' }
        : { action: 'project_read', ...read('text.txt'), ...last?.next_range }
      return { thread_id: 'text-only', turn_id: String(received.length), output: { response } }
    },
  }, probe, undefined)
  const answer = await adapter.run('orchestrator', '{}', { type: 'object' }, signal, { ...config, prompt_purpose: 'meeting' }, session)
  expect(answer.output).toEqual({ reply: 'done' })
  expect(received).toHaveLength(132)
  expect(received.join('') === original).toBe(true)
})

it('does not confuse newly issued cursors with progress while allowing empty continuation pages', () => {
  const window = new FileActionWindow(), rows: unknown[] = []
  const action = 'project_search'
  for (let i = 0; i < 10; i++) window.record(rows, { action }, { matches: [], next_cursor: String(i) }, { action, cursor: String(i - 1) })
  expect(rows).toHaveLength(4)
  expect(() => { for (let i = 0; i < 5; i++) window.record(rows, { action }, { matches: [], next_cursor: String(i) }) }).toThrow('无新进展')
})

it.each(['diagnostic', 'preflight_failure', 'self_check', 'meeting_plan', 'memory', 'project_memory', 'permission_review', 'format_correction'] as const)
  ('removes stale investigation callbacks from a tool-free %s', prompt_purpose => {
    const { config, session, probe } = fixture()
    const previous = routeInvestigation(true, config, session, probe)
    const next = routeInvestigation(true, { ...config, prompt_purpose }, previous.session, probe)
    expect(next.session?.investigation_tools).toBeUndefined()
    expect(next.capabilities.project_files_available).toBe(false)
    expect(next.schemas).toEqual([])
    expect(next.permits('project_read')).toBe(false)
  })

it('keeps a consultation with a missing reader consistent in both capability fields', async () => {
  const { config, session, probe, signal } = fixture()
  const adapter = inspectionReasoner({ async run(_role, input) {
    expect(JSON.parse(input)).toMatchObject({ project: { files_available: false }, project_files_available: false })
    return { thread_id: 'fixture', turn_id: 'cold', output: { response: { reply: 'missing' } } }
  } }, probe, undefined)
  await adapter.run('researcher', JSON.stringify({ purpose: 'consultation', project: { files_available: true } }),
    { type: 'object' }, signal, { ...config, prompt_purpose: 'consultation' }, session)
})
