/** Real configured Codex execution on synthetic files in an isolated task store. */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { Engine } from '../src/core/engine.ts'
import { Store } from '../src/app/store.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { NativeDispatcher } from '../src/executor/dispatcher.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { TaskDelivery } from '../src/cluster/delivery.ts'

const reuse = process.argv[2]
const directory = reuse ? resolve(reuse) : resolve('.cache/task-delivery-live-' + Date.now())
assert.equal(dirname(directory), resolve('.cache')); assert(basename(directory).startsWith('task-delivery-live-'))
mkdirSync(directory, { recursive: true })
const source = new DatabaseSync(resolve('.local-cluster/data/orchestrator.sqlite'), { readOnly: true })
const saved = JSON.parse(String(source.prepare("SELECT value FROM kv WHERE key='cluster-configuration'").get().value)); source.close()
const runtime = saved.runtimes.codex_app_server, selected = saved.agents.find(agent => agent.runtime === 'codex_app_server' && agent.enabled)
assert(runtime && selected, 'An existing configured Codex model is required; do not guess one')
const store = new Store(resolve(directory, 'state.sqlite')), effects = new Effects(store, new HealthBoard())
store.set('cluster-configuration', { ...saved, agents: ['executor', 'verifier'].map(id => ({ ...selected, id, role: id, name: id, model: selected.model || runtime.model,
  description: '', agent_md: '', skills: [], skill_ids: [], prompts: [] })) })
if (!reuse) writeFileSync(resolve(directory, 'input.json'), JSON.stringify({ strengths: [0, 2, 3], untested: null }))
const dispatcher = new NativeDispatcher(store, effects, { codex_app_server: new CodexReasoner({ timeout_ms: 150000 }) })
const deny = () => { throw new Error('Unrequested source') }, engine = new Engine({ repo: store, executor: dispatcher.port, clusterExecution: dispatcher.policy,
  policy: () => ({ version: 'delivery-live', paused: true, evalTimeoutMs: 1000, gate: () => ({ admissible: false, reason: 'isolated' }), revalidate: () => true, admitsInferred: () => false }),
  scope: { scope: () => ({ listened: false, reason: 'isolated' }) }, assessor: { request: deny }, outbox: { send: deny, status: () => undefined, withdraw() {} } })
dispatcher.attach(engine)
const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
const evidence = { ...(reuse ? JSON.parse(readFileSync(resolve(directory, 'evidence.json'), 'utf8')) : {}), directory, checked_at: new Date().toISOString(), model: selected.model || runtime.model,
  scope: 'Real Codex producer and read-only independent verifier, synthetic files, isolated database, no ordinary project task changes' }
const tick = setInterval(() => effects.kick(), 500)
let taskId
try {
  if (reuse) taskId = store.cluster.groups.list()[0]?.id
  else {
  let detail = engine.createTaskGroup({ title: '成果交付真实验收', goal: '仅在批准的合成目录内处理 input.json，生成 result.json 并独立验收。不得联网、安装依赖、Git 或读取其他项目。使用 PowerShell 或 node 检查。' }, identity())
  taskId = detail.task.id
  detail = engine.saveTaskPlan(taskId, { expected_version: detail.task.version, steps: [
    { id: 'produce', role: 'executor', title: '读取 input.json，创建 result.json，值必须为 sum=5、zero=0、untested=null。仅交付 result.json，并用 delivery.files 登记相对路径。', acceptance: '真实文件保存正确数值和 null；执行命令断言。', depends_on: [] },
    { id: 'verify', role: 'verifier', title: '独立读取 input.json 和 result.json，运行命令核对 sum=5、zero=0、untested=null 和 SHA256。不写任何文件。按 delivery_candidates 返回每个确定版本的 delivery.checks。', acceptance: '独立命令检查通过；记录 artifact_id、sha256、passed、method 与实际 evidence。', depends_on: ['produce'] },
  ] }, identity())
  detail = engine.approveTaskStage(taskId, { expected_version: detail.task.version, stage: 'plan', target_hash: detail.plan.hash, decision: 'approve' }, identity())
  detail = engine.saveTaskEnvelope(taskId, { expected_version: detail.task.version, runtime: 'agent_profiles', working_directory: directory,
    tools: ['native'], network_access: false, external_data: '仅向已登录模型提供本隔离目录的合成数据', max_workers: 1 }, identity())
  engine.approveTaskStage(taskId, { expected_version: detail.task.version, stage: 'execution', target_hash: detail.envelope.hash, decision: 'approve' }, identity())
  effects.start(); await effects.idle('launch')
  }
  const checked = engine.taskGroup(taskId, 'local-owner')
  evidence.before_confirmation ??= checked
  assert(['awaiting_delivery_approval', 'completed'].includes(checked.task.stage), checked.task.blocker)
  assert.deepEqual(JSON.parse(readFileSync(resolve(directory, 'result.json'), 'utf8').replace(/^\uFEFF/, '')), { sum: 5, zero: 0, untested: null })
  assert(checked.delivery.artifacts.length && checked.delivery.checks.every(check => check.status === 'passed'))
  const prior = checked.task.stage === 'completed' ? checked.approvals.findLast(approval => approval.stage === 'delivery' && approval.decision === 'approve') : undefined
  const receipt = prior ? store.db.prepare("SELECT actor,key FROM cluster_command WHERE json_extract(result,'$.task.id')=? AND json_extract(result,'$.task.stage')='completed' LIMIT 1").get(taskId) : undefined
  const input = { expected_version: prior?.expected_version ?? checked.task.version, stage: 'delivery', target_hash: checked.delivery.manifest.hash, decision: 'approve' },
    key = receipt ? { actor: receipt.actor, idempotency_key: receipt.key } : { actor: 'local-owner', idempotency_key: 'delivery-live-confirm:' + taskId }
  const done = engine.approveTaskStage(taskId, input, key)
  assert.equal(done.task.stage, 'completed'); assert.deepEqual(JSON.parse(JSON.stringify(engine.approveTaskStage(taskId, input, key))), JSON.parse(JSON.stringify(done)))
  const artifact = done.delivery.artifacts[0], frozen = new TaskDelivery(store, () => '').file(taskId, artifact.id, 'local-owner')
  assert.deepEqual(JSON.parse(Buffer.from(frozen.data, 'base64').toString().replace(/^\uFEFF/, '')), { sum: 5, zero: 0, untested: null })
  const tools = done.events.filter(event => event.type === 'native.tool' || event.type.startsWith('native.item/'))
  assert(tools.length > 0)
  delete evidence.error
  evidence.passed = true; evidence.task_id = taskId; evidence.after_confirmation = done; evidence.tool_events = tools.length; evidence.reused_execution = !!reuse
  console.log(JSON.stringify({ passed: true, directory, task_id: taskId, final_stage: done.task.stage, artifacts: done.delivery.artifacts.length, checks: done.delivery.checks.length, tool_events: tools.length }))
} catch (error) {
  evidence.passed = false; evidence.error = String(error)
  if (taskId) evidence.final = engine.taskGroup(taskId, 'local-owner')
  console.log(JSON.stringify({ passed: false, directory, error: String(error), blocker: evidence.final?.task.blocker })); process.exitCode = 1
} finally {
  clearInterval(tick); dispatcher.close(); await effects.drain(); store.close()
  writeFileSync(resolve(directory, 'evidence.json'), JSON.stringify(evidence, null, 2))
  writeFileSync(resolve('.cache/task-delivery-live-evidence.json'), JSON.stringify(evidence, null, 2))
}
