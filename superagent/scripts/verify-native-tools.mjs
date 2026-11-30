/** Real Codex tools, synthetic data, isolated SQLite and workspace. Never touches normal tasks. */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Engine } from '../src/core/engine.ts'
import { Store } from '../src/app/store.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { NativeDispatcher } from '../src/executor/dispatcher.ts'

const directory = resolve('.cache/native-live-' + Date.now()); mkdirSync(directory, { recursive: true })
writeFileSync(resolve(directory, 'input.json'), JSON.stringify({ values: [0, 2, 3], missing: null }))
const store = new Store(resolve(directory, 'state.sqlite')), effects = new Effects(store, new HealthBoard())
const native = new NativeDispatcher(store, effects), deny = () => { throw new Error('Unrequested source') }
const engine = new Engine({ repo: store, policy: () => ({ version: 'isolated-native', paused: true, evalTimeoutMs: 1000,
  gate: () => ({ admissible: false, reason: 'isolated' }), revalidate: () => true, admitsInferred: () => false }),
  scope: { scope: () => ({ listened: false, reason: 'isolated' }) }, assessor: { request: deny }, executor: native.port, clusterExecution: native.policy,
  outbox: { send: deny, status: () => undefined, withdraw: () => {} } })
native.attach(engine)
const owner = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
let evidence = { directory, scope: 'Real Codex file and command tools; synthetic input; isolated task database' }
const tick = setInterval(() => effects.kick(), 500)
try {
  let detail = engine.createTaskGroup({ title: '原生工具真实验收', goal: '仅在批准目录读取 input.json，实际使用文件工具和命令完成计算与独立检查。不得联网、安装、Git 或访问其他项目。' }, owner())
  detail = engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: [
    { id: 'analyze', role: 'analyst', title: '读取 input.json，生成 result.json，内容为 count=3、sum=5、zero=0、missing=null；运行 node 命令重新读取并断言这些值', acceptance: '实际创建 result.json，命令退出码为 0', depends_on: [] },
    { id: 'verify', role: 'verifier', title: '独立读取 input.json 和 result.json，用 node 命令重新计算并断言 count、sum、zero 和 missing；通过后在 verification.txt 写入 verified', acceptance: '独立命令检查通过，verification.txt 包含 verified', depends_on: ['analyze'] },
  ] }, owner())
  detail = engine.approveTaskStage(detail.task.id, { expected_version: detail.task.version, stage: 'plan', target_hash: detail.plan.hash, decision: 'approve' }, owner())
  detail = engine.saveTaskEnvelope(detail.task.id, { expected_version: detail.task.version, runtime: 'agent_profiles', working_directory: directory,
    tools: ['native'], network_access: false, external_data: '仅将此隔离目录的合成输入发送给已登录 Codex 模型', max_workers: 1 }, owner())
  detail = engine.approveTaskStage(detail.task.id, { expected_version: detail.task.version, stage: 'execution', target_hash: detail.envelope.hash, decision: 'approve' }, owner())
  evidence.task_id = detail.task.id
  effects.start()
  await effects.idle('launch')
  const final = engine.taskGroup(detail.task.id, 'local-owner')
  evidence.final = final
  evidence.result = JSON.parse(readFileSync(resolve(directory, 'result.json'), 'utf8'))
  assert.deepEqual(evidence.result, { count: 3, sum: 5, zero: 0, missing: null })
  assert.match(readFileSync(resolve(directory, 'verification.txt'), 'utf8'), /verified/)
  assert.equal(final.task.stage, 'verifying')
  assert.equal(final.work_items.filter(item => item.outcome === 'completed').length, 2)
  const tools = final.events.filter(event => event.type.startsWith('native.') && event.data.item && !['userMessage', 'agentMessage', 'reasoning', 'plan'].includes(event.data.item.type))
  assert.ok(tools.length > 0, 'Native tool events must be observable')
  evidence.passed = true; evidence.tool_events = tools.length
  console.log(JSON.stringify({ passed: true, directory, task_id: final.task.id, work_items: final.work_items, tool_events: tools.length }))
} catch (error) {
  evidence.passed = false; evidence.error = String(error)
  if (evidence.task_id) evidence.final = engine.taskGroup(evidence.task_id, 'local-owner')
  console.log(JSON.stringify({ passed: false, directory, error: String(error), blocker: evidence.final?.task.blocker })); process.exitCode = 1
} finally {
  clearInterval(tick); native.close(); await effects.drain(); store.close()
  writeFileSync(resolve(directory, 'evidence.json'), JSON.stringify(evidence, null, 2))
  writeFileSync(resolve('.cache/native-live-evidence.json'), JSON.stringify(evidence, null, 2))
}
