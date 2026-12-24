/** Offline only. Run from superagent with node --experimental-transform-types scripts/measure-meeting-planning.mjs. */
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const root = process.cwd(), before = resolve(process.argv[2] ?? '.cache/meeting-baseline-1223')
const endpoint = resolve('tests/fixtures/native-context-audit-server.mjs')
const evidence = mkdtempSync(join(resolve('.cache'), 'meeting-performance-'))
const directory = join(evidence, 'project')
mkdirSync(directory)
const actor = 'local-owner', identity = () => ({ actor, idempotency_key: randomUUID() })
const project_id = 'controlled-project', goal = '仅分析新增导出按钮的成本，保护原始数据，给出工作量与独立复核结论。'
const source = Array.from({ length: 2000 }, (_, i) => 'export const source_marker_' + i + ' = { value: 0, missing: null, operation: "export selected data without overwriting the original" }').join('\n')
writeFileSync(join(directory, 'sample.ts'), source)
const draft = version => 'draft_marker_' + version + ' 当前仅为草稿，会议期间只读。' +
  (version === 1 ? '按模块估算。' : '按模块估算。另由独立成员复核总工时及原始数据未覆盖。') +
  Array.from({ length: 200 }, (_, index) => 'Module ' + index + ': count UI, data filtering, CSV export and verification.').join('\n')
const protocolInput = '@总控 @规划 请讨论并互审两版草稿。' + goal
const measure = text => ({ utf8_bytes: Buffer.byteLength(text), utf16_length: text.length })
const sha = text => createHash('sha256').update(text).digest('hex')
const count = (text, marker) => text.split(marker).length - 1
const complete = async (read, done) => {
  for (let i = 0; i < 300; i++) {
    const state = read()
    if (done(state)) return state
    await delay(50)
  }
  throw new Error('Timed out waiting for controlled state')
}
const steps = ['analyst', 'verifier'].map((role, index) => ({ id: role, role, agent_id: role, title: index ? '独立复核' : '估算工作量',
  acceptance: index ? '核对范围与计算' : '按模块列明估算依据', depends_on: index ? ['analyst'] : [],
  references: [], input_files: [], output_files: [], write_paths: [], reuse_artifact_ids: [] }))
const plan = { title: '导出成本估算', steps, execution: { runtime: 'agent_profiles', working_directory: directory,
  tools: ['native-read-only'], max_workers: 1, network_access: true, external_data: '无' } }
const business = { goal, constraints: ['保护原始数据'], deliverables: ['工作量估计', '独立复核结论'], approach: '按模块估算并复核' }
const discussion = [
  { action: 'project_read', path: 'sample.ts', start_line: 1, lines: 60 },
  { action: 'project_read', path: 'sample.ts', start_line: 61, lines: 60 },
  { text: '初版请核对导出工作量。', next: 'peer', draft: draft(1) },
  { text: '第一版缺少独立复核，请明确范围。', next: 'peer', draft: '' },
  { text: '第一版列出测试工时。你建议另设独立成员复核哪些内容？', next: 'peer', draft: '' },
  { text: '测试工时和验收安排分别列出。独立复核总工时和原始数据保护。', next: 'peer', draft: '' },
  { text: '修订第二版，请核对。', next: 'peer', draft: draft(2) },
  { text: '第二版包含独立复核，可以定稿。', next: 'ready', draft: '' },
]
function actionSchemas(node, rows = []) {
  if (!node || typeof node !== 'object') return rows
  if (node.properties?.action?.const) rows.push(node)
  else for (const value of Object.values(node)) actionSchemas(value, rows)
  return rows
}
function trace(file, stage, role, submitted, response) {
  const wire = readFileSync(file, 'utf8'), messages = wire.trim().split('\n').map(line => JSON.parse(line))
  const turn = messages.filter(m => m.method === 'turn/start').map(m => m.params)
  assert.equal(turn.length, 1, 'unexpected adapter retry at ' + stage)
  const { input, outputSchema } = turn[0]
  const start = messages.find(m => ['thread/start', 'thread/resume'].includes(m.method))
  const system = start.params.developerInstructions ?? start.params.baseInstructions
  const text = input.map(item => item.text).join('')
  assert.equal(text, submitted)
  assert.equal(start.params.model, 'synthetic')
  const context = JSON.parse(text)
  const actions = actionSchemas(outputSchema)
  return { stage, role, continued: start.method === 'thread/resume', system: measure(system),
    model: start.params.model, effort: turn[0].effort ?? start.params.config?.model_reasoning_effort ?? null,
    response: measure(JSON.stringify(response)),
    input: measure(text), schema: measure(JSON.stringify(outputSchema)), wire: measure(wire),
    action_schemas: measure(actions.map(item => JSON.stringify(item)).join('')), action_names: actions.map(item => item.properties.action.const),
    markers: { v1: count(text, 'draft_marker_1'), v2: count(text, 'draft_marker_2'), source: count(text, 'source_marker_'),
      roster: count(text, '"available_agents":'), evidence: context.shared_evidence?.length ?? 0,
      goal_drafts: count(context.goal ?? '', 'draft_marker_'), memory_drafts: count(JSON.stringify(context.memory ?? {}), 'draft_marker_') },
    ...(context.available_agents ? { roster_hash: sha(JSON.stringify(context.available_agents)), agents: context.available_agents.length } : {}),
    input_tokens: null, output_tokens: null, cached_input_tokens: null, total_tokens: null }
}
async function run(version, route) {
  const legacy = version === 'before', base = legacy ? before : root
  const load = file => import(pathToFileURL(join(base, 'src', file + '.ts')).href)
  const [{ Store }, { Effects }, { HealthBoard }, { Engine }, { Orchestrator }, { ClusterSettings },
    { NativeDispatcher }, { CodexReasoner }] = await Promise.all(['app/store', 'app/effects', 'infra/health',
    'core/engine', 'cluster/orchestrator', 'cluster/configuration', 'executor/dispatcher', 'executor/adapters/codex-reasoner'].map(load))
  const output = join(evidence, version + '-' + route)
  mkdirSync(output)
  const secrets = join(output, 'empty.env')
  writeFileSync(secrets, '')
  const jobs = [], rows = []
  let meetingIndex = 0, chatIndex = 0
  const adapter = { supportsSteering: true, async run(role, input, schema, signal, config, session, observe) {
    const ctx = JSON.parse(input), purpose = config.prompt_purpose
    let stage = purpose, answer
    if (purpose === 'meeting') {
      stage = ['read-1', 'read-2', 'draft-1', 'review-1', 'check-1', 'check-2', 'draft-2', 'review-2'][meetingIndex]
      const review = !legacy && [undefined, undefined, undefined, 'disagree', 'question', 'none', 'resolved', 'agree'][meetingIndex]
      answer = discussion[meetingIndex++]
      if (review) answer = { ...answer, review }
    } else if (purpose === 'chat') {
      stage = chatIndex === 0 ? 'chat' : 'request-team'
      answer = chatIndex++ === 0 ? { title: '导出', reply: '先核对导出范围。' } : { action: 'request_team', reason: '独立估算和复核' }
    } else if (purpose === 'plan' || purpose === 'meeting_plan') {
      stage = 'formal-plan'
      answer = legacy ? plan : { ...plan, ...business }
    } else if (ctx.worker_authorization?.valid) {
      stage = role === 'verifier' ? 'verify' : 'execute'
      answer = { state: 'ready', summary: role === 'verifier' ? '核对模块及估算依据。' : '估算样例，开发 2 小时、测试 1 小时，共 3 小时。',
        delivery: { files: [], checks: role === 'verifier' ? ctx.delivery_candidates.map(file => ({
          artifact_id: file.id, sha256: file.sha256, status: 'passed', method: '复核文字估算', evidence: '2+1=3' })) : [] } }
    } else if (purpose === 'result') {
      stage = 'delivery'
      answer = { reply: '已登记估算及复核结论。', questions: [] }
    }
    assert.ok(answer, 'Unexpected call ' + purpose)
    assert.equal(config.agent.runtime, 'codex_app_server')
    assert.equal(config.runtime.path, process.execPath, 'Never launch a real CLI')
    const file = join(output, 'wire-' + jobs.length + '.jsonl')
    jobs.push(stage)
    const codex = new CodexReasoner({ binary: process.execPath, directory: output, timeout_ms: 10000,
      prefix: [endpoint, file, join(output, 'state.json'), Buffer.from(JSON.stringify(answer)).toString('base64')] })
    const response = await codex.run(role, input, schema, signal, config, session, observe)
    rows.push(trace(file, stage, role, input, response.output))
    return response
  } }
  const store = new Store(join(output, 'synthetic.sqlite')), effects = new Effects(store, new HealthBoard())
  const dispatcher = new NativeDispatcher(store, effects, { codex_app_server: adapter }, secrets)
  const unavailable = () => { throw Error('External operation forbidden in offline measurement') }
  const engine = new Engine({ repo: store, clusterExecution: dispatcher.policy, executor: dispatcher.port,
    policy: () => ({ version: 'test', paused: true, evalTimeoutMs: 1000, gate: () => ({ admissible: false, reason: 'local' }), revalidate: () => true, admitsInferred: () => false }),
    scope: { scope: () => ({ listened: false, reason: 'local' }) }, assessor: { request: unavailable },
    outbox: { send: unavailable, status: () => undefined, withdraw: unavailable } })
  dispatcher.attach(engine)
  const settings = new ClusterSettings(store, secrets)
  settings.saveRuntime('codex_app_server', { expected_version: 0, path: process.execPath, model: 'synthetic', api_key_env: '' }, identity())
  store.cluster.projects.add({ id: project_id, name: '测量样例', owner: actor, working_directory: directory, created_at: new Date().toISOString() })
  const orchestrator = new Orchestrator(store, engine, adapter, adapter, effects, secrets, dispatcher)
  const { meetings, conversations } = orchestrator
  effects.start()
  let clicked, approved, taskId, approvals = 0
  try {
    if (route === 'meeting') {
      const id = meetings.start({ project_id, text: protocolInput, budget: 6 }, identity()).id
      const settled = async () => {
        const m = await complete(() => meetings.get(id, actor), m => m.state !== 'discussing')
        assert.equal(m.state, 'ready', m.error || 'meeting did not reach ready')
        return m
      }
      let m = await settled()
      assert.equal(m.draft_history.length, 2)
      if (!legacy) {
        assert.deepEqual(m.reviews.map(r => [r.version, r.verdict]), [[1, 'disagree'], [2, 'agree']])
        meetings.update(id, { action: 'finalize', expected_version: m.version, speaker: 'orchestrator' }, identity())
        m = await settled()
        assert.ok(m.candidate, m.error)
        assert.equal(store.cluster.groups.list().length, 0)
      }
      const candidate = m.candidate
      clicked = jobs.length
      if (!legacy) approved = clicked
      approvals++
      taskId = meetings.update(id, { action: 'confirm', expected_version: m.version,
        ...candidate ? { candidate_id: candidate.id, target_hash: candidate.plan.hash, execution_hash: candidate.envelope.hash } : {} }, identity()).task_id
    } else {
      const id = conversations.start({ project_id, text: '讨论导出功能。' }, identity()).conversation.id
      await effects.idle()
      conversations.send(id, { text: goal }, identity())
      await effects.idle()
      taskId = conversations.get(id, actor).task_id
      assert.ok(taskId, 'ordinary route must create a task')
      assert.equal(meetings.list(project_id, actor).length, 0)
    }
    const task = () => engine.taskGroup(taskId, actor)
    if (legacy || route === 'ordinary') {
      orchestrator.wake()
      const detail = await complete(task, d => d.task.stage === 'awaiting_plan_approval' || d.task.planning?.state === 'failed')
      assert.equal(detail.task.stage, 'awaiting_plan_approval', detail.task.blocker)
      assert.equal(detail.grant, undefined)
      assert.equal(detail.work_items.length, 0)
      approved = jobs.length
      clicked ??= approved
      approvals++
      engine.approveTaskStage(taskId, { stage: 'plan', expected_version: detail.task.version, target_hash: detail.plan.hash,
        decision: 'approve', execution_hash: detail.envelope.hash }, identity())
    }
    await effects.idle()
    const final = task()
    assert.equal(final.task.stage, 'completed', final.task.blocker)
    assert.equal(final.approvals.length, 2)
    assert.equal(final.work_items.length, 2)
    assert.equal(final.delivery.manifest.check_ids.length, 1)
    assert.equal(rows.length, jobs.length)
    assert.equal(jobs.filter(stage => stage === 'formal-plan').length, 1)
    assert.equal(jobs.slice(approved).filter(stage => stage === 'formal-plan').length, 0)
    assert.ok(jobs.includes('delivery'))
    if (route === 'meeting') {
      assert.equal(rows.find(row => row.stage === 'read-2').markers.source, 60)
      assert.equal(rows.find(row => row.stage === 'draft-1').markers.source, 60)
      for (const [stage, v1, v2] of [['review-1', 1, 0], ['check-1', 1, 0], ['check-2', 0, 0], ['draft-2', 0, 0], ['review-2', 0, 1]]) {
        const { markers } = rows.find(row => row.stage === stage)
        assert.deepEqual([markers.v1, markers.v2, markers.source], [v1, v2, 0])
      }
      assert.equal(final.task.goal.includes('draft_marker_2'), legacy)
      for (const stage of ['execute', 'verify']) {
        const { markers } = rows.find(row => row.stage === stage)
        assert.equal(markers.v2 > 0, legacy)
        assert.equal(markers.goal_drafts > 0, legacy)
        assert.equal(markers.memory_drafts > 0, legacy)
      }
      if (!legacy) {
        assert.equal(final.task.goal, goal)
        for (const stage of ['read-1', 'review-1', 'formal-plan']) {
          const row = rows.find(r => r.stage === stage)
          assert.ok(row.agents > 1)
          assert.equal(row.roster_hash, rows[0].roster_hash)
        }
      }
    }
    return { version, route, approvals, audit_rows: final.approvals.length, calls: rows.length,
      formal_after_first_confirmation: jobs.slice(clicked).filter(s => s === 'formal-plan').length,
      formal_after_plan_approval: jobs.slice(approved).filter(s => s === 'formal-plan').length, rows }
  } catch (error) {
    console.error({ version, route, jobs, evidence })
    throw error
  } finally {
    await orchestrator.closeAndDrain()
    dispatcher.close()
    await effects.drain()
    store.close()
  }
}
// Each run has its own database, effects, synthetic account configuration and stdio thread state.
process.chdir(evidence)
const results = []
for (const route of ['ordinary', 'meeting']) for (const version of ['before', 'after']) results.push(await run(version, route))
for (const i of [0, 2]) {
  const contract = r => r.rows.map(({ stage, role, model, effort }) => ({ stage, role, model, effort }))
  assert.deepEqual(contract(results[i + 1]), contract(results[i]))
  const roster = r => r.rows.find(row => row.stage === 'formal-plan').roster_hash
  assert.equal(roster(results[i + 1]), roster(results[i]))
}
const report = { node: process.version, source: { ...measure(source), sha256: sha(source) }, drafts: [measure(draft(1)), measure(draft(2))], results }
writeFileSync(join(evidence, 'measurements.json'), JSON.stringify(report, null, 2))
console.log('Offline measurements saved in', evidence)
for (const r of results) console.log(r.route, r.version, r.calls, 'calls,', r.rows.reduce((sum, row) => sum + row.wire.utf8_bytes, 0), 'bytes')
