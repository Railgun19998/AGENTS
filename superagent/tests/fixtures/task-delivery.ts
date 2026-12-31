/** Real Engine/SQLite fixture; native model calls remain controlled by the test. */
import { mkdirSync, mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store } from '../../src/app/store.ts'
import { Effects } from '../../src/app/effects.ts'
import { HealthBoard } from '../../src/infra/health.ts'
import { NativeDispatcher } from '../../src/executor/dispatcher.ts'
import type { Reasoner } from '../../src/executor/adapters/codex-reasoner.ts'
import { TaskDelivery } from '../../src/cluster/delivery.ts'
import { Engine } from '../../src/core/engine.ts'
import { ClusterSettings } from '../../src/cluster/configuration.ts'
import { digest } from '../../src/cluster/engine.ts'
import type { PlanStep, TaskGroupDetail } from '../../src/cluster/model.ts'
import { initializeFixtureGit } from './workspace-git.ts'

export const deliveryIdentity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })

/** Exercise an already approved Worktree attempt in isolation, before effects start. */
export function gitFixtureApproval(h: ReturnType<typeof deliveryHost>, approved: TaskGroupDetail,
  max_workers = approved.envelope!.max_workers, files: string[] = []): TaskGroupDetail {
  const workspace_policy = initializeFixtureGit(h.store, h.directory, approved.task.project_id!, approved.task.owner, files)
  const { id, hash, created_at, ...original } = approved.envelope!
  const git = { workspace_mode: 'isolated', workspace_access: 'worktree', workspace_git_native: true,
    workspace_policy, max_workers } as const
  const scope = { ...original, ...git }
  const envelope = { ...scope, created_at, id: crypto.randomUUID(), hash: digest(scope) }
  const approval = { ...approved.approvals.at(-1)!, id: crypto.randomUUID(), target_hash: envelope.hash }
  const grant = { ...approved.grant!, id: crypto.randomUUID(), envelope_hash: envelope.hash, approval_id: approval.id,
    scope: { ...approved.grant!.scope, ...git } }
  const { cluster } = h.store
  cluster.envelopes.add(envelope)
  cluster.approvals.add(approval)
  cluster.grants.add(grant)
  cluster.groups.save({ ...approved.task, envelope_id: envelope.id, grant_id: grant.id })
  return h.engine.taskGroup(approved.task.id, approved.task.owner)
}

/** Explicit simulated controller command. No worker, verdict or approval is synthesized by the engine. */
export function decideDelivery(h: { store: Store; engine: Engine }, id: string, action: 'deliver' | 'deliver_with_issues' = 'deliver') {
  const actor = h.store.cluster.groups.get(id)!.owner
  const group = h.engine.taskGroup(id, actor).task
  const basis = new TaskDelivery(h.store, () => new Date().toISOString()).decisionBasis(group)
  return h.engine.deliverTask(id, group.version, { action, basis, at: new Date().toISOString(),
    explanation: '测试总控核对成果并说明原始验收结果', thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID() },
  undefined, { ...deliveryIdentity(), actor })
}
export function deliveryRuntime(store: Store, adapter: Reasoner) {
  const effects = new Effects(store, new HealthBoard()), dispatcher = new NativeDispatcher(store, effects,
    { codex_app_server: adapter, claude_cli: adapter, antigravity_cli: adapter, provider_api: adapter, dsh: adapter })
  const deny = () => { throw new Error('Not authorized in this test') }
  const engine = new Engine({ repo: store, clusterExecution: dispatcher.policy, executor: dispatcher.port,
    policy: () => ({ version: 'test', paused: true, evalTimeoutMs: 1000, gate: () => ({ admissible: false, reason: 'local' }), revalidate: () => true, admitsInferred: () => false }),
    scope: { scope: () => ({ listened: false, reason: 'local' }) }, assessor: { request: deny }, outbox: { send: deny, status: () => undefined, withdraw: () => {} } })
  dispatcher.attach(engine)
  return { effects, dispatcher, engine }
}

export function deliveryHost(adapter: Reasoner, live?: { path: string; model: string }, isolated = false,
  base = resolve('.cache/delivery-workspaces')) {
  mkdirSync(base, { recursive: true })
  const home = mkdtempSync(join(base, 'acceptance-')), filename = join(home, 'orchestrator.sqlite')
  let store = new Store(filename)
  const directory = isolated ? join(home,'project') : home
  if (isolated) mkdirSync(directory)
  let { effects, dispatcher, engine } = deliveryRuntime(store, adapter)
  let settings = new ClusterSettings(store)
  settings.saveRuntime('codex_app_server', { expected_version: 0, path: live?.path ?? process.execPath, model: live?.model ?? 'controlled', api_key_env: '' }, deliveryIdentity())
  store.cluster.projects.add({ id: 'delivery-project', name: '交付测试', owner: 'local-owner', created_at: new Date().toISOString(), working_directory: directory })
  function prepare(steps: PlanStep[] = [
    { id: 'build', role: 'executor', title: '制作成果', acceptance: '生成实际文件', depends_on: [] },
    { id: 'verify', role: 'verifier', title: '独立验收', acceptance: '核对文件及需求', depends_on: ['build'] },
  ], existing?: TaskGroupDetail, tools = ['native'], maxWorkers = 1, workspace_inputs?: string[]) {
    if (isolated && dispatcher.policy.workspacePolicy === 'external')
      initializeFixtureGit(store, directory, 'delivery-project', 'local-owner')
    let detail = existing ?? engine.createTaskGroup({ title: '完整交付', goal: '制作并独立核查成果，由总控决定交付', project_id: 'delivery-project', ...(live ? { permission_mode: 'auto' as const } : {}) }, deliveryIdentity())
    if (existing?.plan && existing.task.grant_id) {
      // These historical reuse tests intentionally retire every omitted producer and start a new deliverable.
      const removed = existing.plan.steps.filter(s => !steps.some(next => next.id === s.id)).map(s => s.id)
      detail = engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps,
        goal: '按新交付要求独立执行本轮计划', revision_request: { base_hash: existing.plan.hash, reason: existing.task.planning!.feedback,
          links: removed.length ? [{ from: removed, to: [] }] : [] },
        execution: { runtime: 'agent_profiles', working_directory: directory, tools, network_access: !live,
          ...(isolated && { workspace_mode: 'isolated' as const }),
          ...(workspace_inputs && { workspace_inputs }),
          external_data: '仅合成验收内容', max_workers: maxWorkers } }, deliveryIdentity())
      return engine.approveTaskStage(detail.task.id, { expected_version: detail.task.version, stage: 'plan', decision: 'approve',
        target_hash: detail.pending_plan!.hash, execution_hash: detail.pending_envelope!.hash }, deliveryIdentity())
    }
    detail = engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps }, deliveryIdentity())
    detail = engine.approveTaskStage(detail.task.id, { expected_version: detail.task.version, stage: 'plan', target_hash: detail.plan!.hash, decision: 'approve' }, deliveryIdentity())
    detail = engine.saveTaskEnvelope(detail.task.id, { expected_version: detail.task.version, runtime: 'agent_profiles', working_directory: directory,
      ...(isolated && {workspace_mode:'isolated'}), ...(workspace_inputs && { workspace_inputs }),
      tools, network_access: !live, external_data: '仅合成验收内容', max_workers: maxWorkers }, deliveryIdentity())
    return engine.approveTaskStage(detail.task.id, { expected_version: detail.task.version, stage: 'execution', target_hash: detail.envelope!.hash, decision: 'approve' }, deliveryIdentity())
  }
  return { get store() { return store }, get engine() { return engine }, get dispatcher() { return dispatcher },
    get effects() { return effects }, get settings() { return settings }, directory, filename, prepare,
    async reopen() {
      dispatcher.close()
      await effects.drain()
      store.close()
      store = new Store(filename)
      settings = new ClusterSettings(store)
      ;({ effects, dispatcher, engine } = deliveryRuntime(store, adapter))
    },
    async close(preserveWorkspace = false) {
      dispatcher.close()
      await effects.drain()
      store.close()
      if (!preserveWorkspace) await rm(home, { recursive: true, force: true, maxRetries: 8 })
    } }
}
