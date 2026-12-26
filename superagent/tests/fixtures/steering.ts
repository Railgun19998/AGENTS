import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Store } from '../../src/app/store.ts'
import { Effects } from '../../src/app/effects.ts'
import { HealthBoard } from '../../src/infra/health.ts'
import { Engine } from '../../src/core/engine.ts'
import { NativeDispatcher } from '../../src/executor/dispatcher.ts'
import { ClusterSettings } from '../../src/cluster/configuration.ts'
import { Orchestrator } from '../../src/cluster/orchestrator.ts'
import { CodexReasoner, type Reasoner } from '../../src/executor/adapters/codex-reasoner.ts'
import { clusterRoutes } from '../../src/app/cluster-http.ts'
import { managementHandler } from '../../src/app/http.ts'
import type { AgentRole } from '../../src/cluster/model.ts'

export const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
export function steeringHost(scenario = 'steer', worker?: Reasoner, master?: Reasoner) {
  const base = resolve('.cache/steering-workspaces'); mkdirSync(base, { recursive: true })
  const directory = mkdtempSync(join(base, 'test-')), store = new Store(join(directory, 'state.sqlite'))
  const effects = new Effects(store, new HealthBoard())
  const adapter = worker ?? new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), scenario], steer_timeout_ms: 150, timeout_ms: 15000 })
  const native = new NativeDispatcher(store, effects, { codex_app_server: adapter })
  const deny = () => { throw new Error('unavailable') }
  const engine = new Engine({ repo: store, policy: () => ({ version: 'steering', paused: true, evalTimeoutMs: 1000,
    gate: () => ({ admissible: false, reason: 'local' }), revalidate: () => false, admitsInferred: () => false }),
    scope: { scope: () => ({ listened: false, reason: 'local' }) }, assessor: { request: deny }, executor: native.port, clusterExecution: native.policy,
    outbox: { send: deny, status: () => undefined, withdraw: () => {} } })
  native.attach(engine)
  const settings = new ClusterSettings(store)
  settings.saveRuntime('codex_app_server', { expected_version: 0, path: process.execPath, model: '', api_key_env: '' }, identity())
  const orchestrator = new Orchestrator(store, engine, master ?? { run: async (_role, text) => ({ thread_id: 'master', turn_id: 'master-turn',
    output: JSON.parse(text).source === 'delivery.decision' ? { control: 'deliver', reply: '完成', questions: [] } : JSON.parse(text).purpose === 'task_message' ? { reply: '总控已阅读执行记录。', forward: null } : { title: '新指令', reply: '新任务回复' } }) }, undefined, effects)
  const handler = managementHandler(clusterRoutes(store, engine, orchestrator, undefined, native), 4178)
  function start(roles: AgentRole[] = ['executor'], parallel = false, projectId?: string) {
    let d = engine.createTaskGroup({ title: '长任务', goal: '继续原任务并检查文件', project_id: projectId }, identity())
    d = engine.saveTaskPlan(d.task.id, { expected_version: d.task.version, steps: roles.map((role, index) => ({ id: `s${index}`, role,
      title: `工作项 ${index + 1}`, acceptance: '原任务正常完成', depends_on: parallel || !index ? [] : [`s${index - 1}`],
      // Concurrent steering fixtures do not write files. An undeclared scope would lock the entire directory.
      ...(parallel ? { write_paths: [] } : {}) })) }, identity())
    d = engine.approveTaskStage(d.task.id, { expected_version: d.task.version, stage: 'plan', target_hash: d.plan!.hash, decision: 'approve' }, identity())
    d = engine.saveTaskEnvelope(d.task.id, { expected_version: d.task.version, runtime: 'agent_profiles', working_directory: directory,
      tools: ['native'], external_data: '合成测试数据', max_workers: parallel ? roles.length : 1, network_access: false }, identity())
    d = engine.approveTaskStage(d.task.id, { expected_version: d.task.version, stage: 'execution', target_hash: d.envelope!.hash, decision: 'approve' }, identity())
    effects.start(); return d
  }
  return { directory, store, engine, native, effects, orchestrator, start,
    async request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
      let status = 0, result = ''
      const req = { method, url: path.startsWith('/') ? path : `/orchestrator/api/${path}`,
        headers: { host: '127.0.0.1:4178', 'x-orchestrator-request': '1', ...headers },
        async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) } }
      await handler(req as unknown as IncomingMessage, { writeHead: (code: number) => { status = code }, end: (value: string) => { result = value } } as ServerResponse)
      return { status, body: JSON.parse(result) as any }
    },
    async close() { native.close(); orchestrator.close(); await effects.drain(); store.close(); rmSync(directory, { recursive: true, force: true }) },
  }
}
