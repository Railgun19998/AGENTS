/** Isolated, real configured-master acceptance. No business assignments or normal workspace writes. */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { resolve } from 'node:path'
import { Engine } from '../src/core/engine.ts'
import { Store } from '../src/app/store.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { TaskProjects } from '../src/cluster/projects.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'

const directory = resolve('.cache/project-history-live-' + Date.now()); mkdirSync(directory, { recursive: true })
const store = new Store(resolve(directory, 'state.sqlite')), calls = []
const reasoner = new CodexReasoner({ directory: resolve(directory, 'sessions'), timeout_ms: 90000 })
const master = { run: async (...args) => {
  const input = JSON.parse(args[1]), start = Date.now()
  const response = await reasoner.run(...args)
  calls.push({ role: args[0], goal: input.goal, history_results: input.history_results?.length ?? 0,
    output: response.output, thread_id: response.thread_id, turn_id: response.turn_id, duration_ms: Date.now() - start })
  writeFileSync(resolve(directory, 'calls.json'), JSON.stringify(calls, null, 2))
  console.log('Model call:', calls.length, 'history turns:', input.history_results?.length ?? 0, 'output:', (response.output.response ?? response.output).action ?? 'final')
  return response
} }
const unavailable = () => { throw new Error('No business execution in acceptance') }
const engine = new Engine({ repo: store, policy: () => ({ version: 'history-acceptance', paused: true, evalTimeoutMs: 1000,
  gate: () => ({ admissible: false, reason: 'isolated' }), revalidate: () => false, admitsInferred: () => false }),
  scope: { scope: () => ({ listened: false, reason: 'isolated' }) }, assessor: { request: unavailable },
  executor: { start: unavailable, deliver: unavailable, stop: unavailable }, outbox: { send: unavailable, status: () => undefined, withdraw: unavailable } })
const orchestrator = new Orchestrator(store, engine, master)
const owner = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
let evidence = { directory, scope: 'Synthetic data; real Codex master and worker text calls; business assignments remain zero' }
try {
  // Inherit the selected master/runtime settings, but never change the normal database.
  const normalPath = resolve('.local-cluster/data/orchestrator.sqlite')
  try {
    const normal = new DatabaseSync(normalPath, { readOnly: true })
    try { const row = normal.prepare('SELECT value FROM kv WHERE key=?').get('cluster-configuration'); if (row) store.set('cluster-configuration', JSON.parse(String(row.value))) } finally { normal.close() }
  } catch { /* Defaults use the existing account and runtime executable. */ }
  const projects = new TaskProjects(store), a = projects.create({ name: '项目甲' }, owner()), b = projects.create({ name: '项目乙' }, owner())
  function prior(project, content) {
    const created = engine.createTaskGroup({ title: '数据检查', goal: '检查这批数据', project_id: project.id }, owner())
    const originals = orchestrator.memory.record(created.task.id, { scope: '', key: 'synthetic-report', kind: 'worker.report', actor: 'runtime', trust: 'context', content })
    store.cluster.groups.save({ ...created.task, stage: 'completed' })
    return { task_id: created.task.id, originals }
  }
  const oldA = prior(a, '人工合成验收记录：这批数据有 3 行数据缺少单位；在用这批数据写报告之前，这 3 行需要核对，不能自行推断单位。'),
    oldB = prior(b, '人工合成验收记录：项目乙的 12 行温度数据单位齐全，单位 K，无需补充。')
  const created = engine.submitTaskGoal({ project_id: a.id, goal: '用这批数据写报告', mode: 'plan' }, owner())
  orchestrator.wake()
  async function settled(id) {
    const deadline = Date.now() + 360000
    while (Date.now() < deadline) {
      const d = engine.taskGroup(id, 'local-owner')
      if (['completed', 'failed'].includes(d.task.planning?.state)) return d
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    throw new Error('Timed out waiting for master')
  }
  let detail = await settled(created.task.id)
  assert.equal(detail.task.planning.state, 'completed', JSON.stringify(detail.task.planning))
  const queries = store.memory.entries.list(created.task.id).filter(entry => entry.kind === 'history.query')
  assert(queries.some(entry => entry.content.includes('search_history')), 'Master must choose search')
  assert(queries.some(entry => entry.content.includes('read_history')), 'Master must choose original read')
  assert(!JSON.stringify(queries).includes(oldB.originals[0].content))
  const targetStep = detail.plan.steps.find(step => step.references?.some(ref => ref.source_task_id === oldA.task_id && ref.source_ids.includes(oldA.originals[0].seq)))
  assert(targetStep, 'Master must select source citations for a current executor')
  assert(/3|三/.test(JSON.stringify(targetStep.references)))
  detail = engine.approveTaskStage(detail.task.id, { expected_version: detail.task.version, stage: 'plan', target_hash: detail.plan.hash, decision: 'approve' }, owner())
  detail = engine.saveTaskEnvelope(detail.task.id, { expected_version: detail.task.version, runtime: 'codex_app_server', working_directory: directory,
    tools: [], external_data: '仅隔离人工合成文本', max_workers: 1 }, owner())
  detail = engine.approveTaskStage(detail.task.id, { expected_version: detail.task.version, stage: 'execution', target_hash: detail.envelope.hash, decision: 'approve' }, owner())
  const target = detail.work_items.find(item => store.tickets.get(item.id).cluster.stepId === targetStep.id), context = orchestrator.memory.forTicket(target.id)
  const config = new ClusterSettings(store), agent = config.agents().find(agent => agent.role === target.role && agent.enabled)
  const worker = await reasoner.run(target.role, JSON.stringify({ purpose: 'read_only_reference_acceptance', memory_context: context,
    question: '只根据当前记忆提取需要核对的缺单位行数，以及其来源任务和原文编号。没有则 rows=0。不执行工具或制作报告。' }),
    { type: 'object', additionalProperties: false, required: ['rows', 'source_task_id', 'source_ids'], properties: {
      rows: { type: 'integer' }, source_task_id: { type: 'string' }, source_ids: { type: 'array', items: { type: 'integer' } } } },
    new AbortController().signal, agent ? config.reasoning(agent) : undefined)
  assert.equal(worker.output.rows, 3); assert.equal(worker.output.source_task_id, oldA.task_id); assert(worker.output.source_ids.includes(oldA.originals[0].seq))
  for (const query of [{ action: 'inspect_history', task_id: oldB.task_id, after_seq: 0 },
    { action: 'read_history', task_id: oldA.task_id, source_ids: [oldB.originals[0].seq] }])
    assert.throws(() => orchestrator.history.query(created.task.id, 'local-owner', query), error => error.code === 'history_scope' && error.status === 403)
  const beforeCalls = calls.length, simple = engine.submitTaskGoal({ project_id: a.id, goal: '请只回复“你好”。' }, owner())
  orchestrator.wake(); const simpleResult = await settled(simple.task.id)
  assert.equal(simpleResult.task.planning.state, 'completed'); assert.equal(calls.length - beforeCalls, 1)
  assert.equal(store.memory.entries.list(simple.task.id).filter(entry => entry.kind === 'history.query').length, 0)
  assert.equal(store.memory.jobs.list().length, 0); assert(detail.work_items.every(item => item.attempts === 0))
  const reopened = new Store(resolve(directory, 'state.sqlite'))
  try {
    assert.equal(reopened.cluster.groups.get(created.task.id).project_id, a.id)
    assert.deepEqual(reopened.memory.entries.list(created.task.id), store.memory.entries.list(created.task.id))
  } finally { reopened.close() }
  evidence = { ...evidence, passed: true, project_a: a, project_b: b, old_a: oldA, old_b: oldB, current_task_id: created.task.id,
    plan: detail.plan, worker: { ...worker, role: target.role }, queries, no_history_task_id: simple.task.id,
    no_history_calls: 1, memory_model_jobs: 0, cross_project_denied: true, reopened_preserved: true, business_attempts: 0, calls }
  console.log('Verified real master search/read, worker receives 3 rows and citations, foreign IDs denied, simple task one call')
} catch (error) {
  evidence = { ...evidence, passed: false, error: error.message, calls }
  throw error
} finally {
  writeFileSync(resolve('.cache/project-history-live-evidence.json'), JSON.stringify(evidence, null, 2))
  orchestrator.close(); store.close()
}
