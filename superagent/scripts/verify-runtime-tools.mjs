/** Actual model + Engine/Assignment/Effects acceptance, isolated workspace and database. No production writes. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { Engine } from '../src/core/engine.ts'
import { Store } from '../src/app/store.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { NativeDispatcher } from '../src/executor/dispatcher.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'

const base = 'http://127.0.0.1:4178'
const publicProfiles = await (await fetch(`${base}/orchestrator/api/runtime-profiles`, { headers: { 'x-orchestrator-request': '1' } })).json()
assert(Array.isArray(publicProfiles))
const runtimes = process.argv.slice(2).filter(id => ['provider_api', 'dsh', 'codex_app_server'].includes(id))
assert(runtimes.length, 'Pass explicit runtime IDs; no automatic fallback')
const root = resolve(`.cache/runtime-live-${Date.now()}`); mkdirSync(root, { recursive: true })
const evidence = { dateHongKong: '2026-11-28', root, paths: {} }
for (const runtime of runtimes) {
  const state = join(root, runtime), directory = join(state, 'workspace'); mkdirSync(directory, { recursive: true })
  const store = new Store(join(state, 'state.sqlite')), effects = new Effects(store, new HealthBoard())
  const native = new NativeDispatcher(store, effects, undefined, resolve('.env.local'))
  const deny = () => { throw new Error('No sources or outbound messages authorized') }
  const engine = new Engine({ repo: store, policy: () => ({ version: 'isolated-runtime-acceptance', paused: true, evalTimeoutMs: 1000,
    gate: () => ({ admissible: false, reason: 'isolated' }), revalidate: () => true, admitsInferred: () => false }),
    scope: { scope: () => ({ listened: false, reason: 'isolated' }) }, assessor: { request: deny },
    executor: native.port, clusterExecution: native.policy, outbox: { send: deny, status: () => undefined, withdraw: () => {} } })
  native.attach(engine)
  const settings = new ClusterSettings(store, resolve('.env.local')), identity = () => ({ actor: 'live-owner', idempotency_key: randomUUID() })
  const result = evidence.paths[runtime] = { directory }
  let task
  const timer = setInterval(() => effects.kick(), 250)
  try {
    const saved = publicProfiles.find(profile => profile.id === runtime).configuration
    // DSH is an explicit isolated test configuration, using the model ID supplied by the operator.
    const model = runtime === 'dsh' ? process.env.VERIFY_DSH_MODEL || saved.model : saved.model
    assert(runtime === 'codex_app_server' || model, 'Set a model explicitly, including VERIFY_DSH_MODEL for an unconfigured DSH default')
    settings.saveRuntime(runtime, { expected_version: 0, path: saved.path, model, api_key_env: saved.api_key_env }, identity())
    const agent = settings.agents().find(agent => agent.id === 'executor'), { id, version, ...fields } = agent
    settings.saveAgent(id, { ...fields, expected_version: version, runtime, model, agent_md: '只处理隔离验收目录，按步骤实际调用工具并返回证据。' }, identity())
    result.model = model
    task = engine.createTaskGroup({ title: `${runtime} 真实工具验收`, goal: '仅在批准目录顺序执行创建、修改、命令检查与文件读取。不联网操作、不安装、不使用 Git、不访问其他项目。' }, identity())
    task = engine.saveTaskPlan(task.task.id, { expected_version: task.task.version, steps: [{ id: 'closed-loop', role: 'executor', agent_id: id,
      title: runtime === 'codex_app_server'
        ? '使用当前原生工具分别执行四步：创建 sample.txt 内容 alpha；修改为 beta；运行命令读取并断言 beta，输出 verified-beta；最后再次读取 sample.txt（可用原生命令 Get-Content 读回）。必须实际检查，不要求不存在的专用读取工具。'
        : '先创建 sample.txt 内容 alpha；再使用文件编辑工具把 alpha 改为 beta；然后用命令读取并断言 beta，输出 verified-beta；最后用文件读取工具读取 sample.txt。必须四步分别实际调用工具。',
      acceptance: '真实 sample.txt 内容 beta，命令退出码 0 并输出 verified-beta，工具记录有创建、编辑、命令和读取。最终返回 state、summary JSON。', depends_on: [] }] }, identity())
    task = engine.approveTaskStage(task.task.id, { expected_version: task.task.version, stage: 'plan', target_hash: task.plan.hash, decision: 'approve' }, identity())
    task = engine.saveTaskEnvelope(task.task.id, { expected_version: task.task.version, runtime: 'agent_profiles', working_directory: directory,
      tools: ['native'], network_access: runtime !== 'codex_app_server', external_data: '仅向显式选择的模型发送此隔离目录的合成文本；命令范围允许网络，但本次不执行联网命令。', max_workers: 1 }, identity())
    // Mutate the live profile after the snapshot: execution must still use the approved model and instructions.
    const current = settings.agents().find(item => item.id === id), { id: _id, version: currentVersion, ...currentFields } = current
    settings.saveAgent(id, { ...currentFields, expected_version: currentVersion, model: 'changed-after-snapshot-must-not-be-used' }, identity())
    task = engine.approveTaskStage(task.task.id, { expected_version: task.task.version, stage: 'execution', target_hash: task.envelope.hash, decision: 'approve' }, identity())
    effects.start(); await effects.idle('launch')
    const final = engine.taskGroup(task.task.id, 'live-owner'); result.final = final
    result.actual = readFileSync(join(directory, 'sample.txt'), 'utf8')
    assert.equal(result.actual.trim(), 'beta'); assert.equal(final.task.stage, 'verifying')
    const events = final.events.filter(event => event.type === 'native.native.tool')
    if (runtime !== 'codex_app_server') {
      for (const name of ['write', 'edit', 'pwsh', 'read']) assert(events.some(event => event.data.name === name && event.data.status === 'completed'), `Missing completed ${name}`)
      const command = events.find(event => event.data.name === 'pwsh' && event.data.status === 'completed')
      const receipt = JSON.parse(command.data.result)
      assert.equal(receipt.value.exitCode, 0); assert.match(receipt.value.stdout.text, /verified-beta/)
      assert.equal(receipt.value.sandbox.mode, 'workspace-write')
    } else assert(final.events.some(event => event.data.item?.type === 'commandExecution' && event.data.item.exitCode === 0))
    result.passed = true
  } catch (error) { result.passed = false; result.error = error.message; if (task) result.final = engine.taskGroup(task.task.id, 'live-owner'); process.exitCode = 1 }
  finally { clearInterval(timer); native.close(); await effects.drain(); store.close() }
  writeFileSync(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2))
  console.log(JSON.stringify({ runtime, passed: result.passed, model: result.model, directory, error: result.error, blocker: result.final?.task.blocker }))
}
writeFileSync('.cache/runtime-live-evidence.json', JSON.stringify(evidence, null, 2))
