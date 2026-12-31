import { expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { hasUnresolvedResources } from '../src/app/resource-schema.ts'
import { Engine } from '../src/core/engine.ts'
import type { ExecutionGrant } from '../src/cluster/model.ts'

it('fences direct and Git-native authorizations across restart and partial cleanup', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'grant-v4-')), 'db')
  let s = new Store(path)
  for (const mode of ['direct','worktree'] as const) {
    s.cluster.grants.add({ id: mode, task_group_id: 'g', approval_id: 'a', plan_hash: 'p', envelope_hash: 'e',
      created_at: new Date().toISOString(), scope: { runtime: 'agent_profiles', working_directory: tmpdir(),
        workspace_access: mode, tools: ['native'], external_data: '无', max_workers: 2,
        ...mode === 'worktree' && { workspace_mode: 'isolated', workspace_git_native: true } } })
    expect(s.get('schema')).toBe(160004)
    s.close()
    s = new Store(path)
    expect(s.get('schema')).toBe(160004)
    s.cluster.grants.revoke(mode, 'cancel')
    expect(s.get('schema')).toBe(16)
  }
  s.set('workspace:git', { state: 'recycling', native: { commit: 'held' } })
  expect(s.get('schema')).toBe(160004)
  s.set('workspace-integration:native', { state: 'review', nativeGit: true })
  s.set('workspace:git', { state: 'recycled' })
  expect(s.get('schema')).toBe(160004)
  s.set('workspace-integration:native', { state: 'published', nativeGit: true })
  expect(s.get('schema')).toBe(16)
  s.close()
})

it('prevents an older host from widening a scoped grant or reclaiming a shared base', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'wi-scope-')), 'db')
  let s = new Store(file)
  s.cluster.grants.add({ id: 'scoped', task_group_id: 'g', approval_id: 'a', plan_hash: 'p', envelope_hash: 'e',
    created_at: new Date().toISOString(), scope: { runtime: 'agent_profiles', working_directory: tmpdir(),
      workspace_mode: 'isolated', workspace_inputs: ['src'], tools: [], external_data: '无', max_workers: 1 } })
  expect(s.get('schema')).toBe(160003)
  s.close()
  s = new Store(file)
  expect(s.get('schema')).toBe(160003)
  s.set('workspace:worker', { state: 'running', sharedBase: { generation: 'one' } })
  s.cluster.grants.revoke('scoped', 'cancel')
  expect(s.get('schema')).toBe(160003)
  s.set('workspace-integration:test', { state: 'publishing', inputPaths: ['src'] })
  s.set('workspace:worker', { state: 'recycled' })
  expect(s.get('schema')).toBe(160003)
  s.set('workspace:legacy', { state: 'stopped' })
  s.set('workspace-integration:test', { state: 'published', inputPaths: ['src'] })
  expect(s.get('schema')).toBe(160002)
  s.set('workspace:legacy', { state: 'recycled' })
  expect(s.get('schema')).toBe(16)
  s.close()
})

it('W38 replaces legacy triggers transactionally and never drops the stronger fence', () => {
  const filename = join(mkdtempSync(join(tmpdir(), 'wi-migration-')), 'db')
  let s = new Store(filename)
  s.db.exec("DROP TRIGGER resource_lease_insert_v1; CREATE TRIGGER resource_lease_insert_v1 AFTER INSERT ON kv BEGIN SELECT 1; END")
  s.set('approval:test', 'approved')
  s.close()
  s = new Store(filename)
  const schema = () => s.get<number>('schema')
  expect(() => s.atomic(() => {
    s.set('workspace:test', { state: 'preparing' })
    expect(schema()).toBe(160002)
    throw Error('interruption')
  })).toThrow('interruption')
  expect(schema()).toBe(16)
  s.set('resource-lease:test', {state:'active'})
  expect(schema()).toBe(160001)
  s.set('workspace:test', {state:'running'})
  s.set('workspace-integration:test', {state:'publishing'})
  s.set('resource-lease:test', {state:'released'})
  expect(schema()).toBe(160002)
  expect(hasUnresolvedResources(s.db)).toBe(true)
  expect(() => s.delete('workspace:test')).toThrow()
  expect(() => s.db.exec("UPDATE kv SET key='other' WHERE key='workspace:test'")).toThrow()
  s.set('message:test', 'after')
  s.set('receipt:test', 'unknown')
  for (let i=0; i<2; i++) {
    s.close()
    s = new Store(filename)
    expect(schema()).toBe(160002)
  }
  s.set('workspace:test', {state:'delivered'})
  expect(schema()).toBe(160002)
  s.set('workspace-integration:test', {state:'published'})
  expect(schema()).toBe(16)
  expect(s.get('receipt:test')).toBe('unknown')
  expect(s.get('message:test')).toBe('after')
  expect(s.get('approval:test')).toBe('approved')
  expect(s.db.prepare('pragma integrity_check').get()?.integrity_check).toBe('ok')
  s.close()
})

it('W38 protects the approved envelope before a worker exists, then retires it on owner cancellation', () => {
  const directory = mkdtempSync(join(process.cwd(), 'wi-grant-'))
  const filename = join(directory, 'state.sqlite')
  let s = new Store(filename)
  const identity = (idempotency_key: string) => ({ actor: 'owner', idempotency_key })
  const denied = (): never => { throw Error('No external action in the fence fixture') }
  const engine = () => new Engine({ repo: s, policy: denied, scope: { scope: denied },
    clusterExecution: { workspacePolicy: 'external', worktreePolicy: () => 'fixture-git', prepare: () => [], validate: denied },
    assessor: { request: denied }, executor: { start: denied, deliver: denied, stop: denied },
    outbox: { send: denied, status: denied, withdraw: denied } })
  const e = engine()
  s.cluster.projects.add({ id: 'scope', owner: 'owner', name: '测试', working_directory: directory, created_at: new Date().toISOString() })
  const { task } = e.createTaskGroup({ title: '审批', goal: '审批与撤销的持久化', project_id: 'scope' }, identity('create'))
  const plan = e.saveTaskPlan(task.id, { expected_version: task.version, steps: [
    { id: 'write', title: '修改', acceptance: '生成记录', role: 'executor', depends_on: [] },
    { id: 'verify', title: '复验', acceptance: '核实记录', role: 'verifier', depends_on: ['write'] },
  ] }, identity('plan'))
  const ready = e.saveTaskEnvelope(task.id, { expected_version: plan.task.version, runtime: 'agent_profiles',
    working_directory: directory, tools: ['native'], external_data: '无', network_access: false, max_workers: 1,
    workspace_mode: 'isolated' }, identity('scope'))
  const input = { expected_version: ready.task.version, stage: 'plan' as const, decision: 'approve' as const,
    target_hash: ready.plan!.hash, execution_hash: ready.envelope!.hash }
  expect(s.keys('workspace-grant:')).toEqual([])
  expect(s.get('schema')).toBe(16)
  expect(() => e.approveTaskStage(task.id, input, { actor: 'other', idempotency_key: 'denied' })).toThrow()
  expect(s.get('schema')).toBe(16)
  const approved = e.approveTaskStage(task.id, input, identity('both'))
  const key = 'workspace-grant:' + approved.grant!.id
  expect(e.approveTaskStage(task.id, input, identity('both'))).toEqual(approved)
  expect(approved.grant!.scope.workspace_mode).toBe('isolated')
  expect(approved.task.stage).toBe('waiting_input')
  expect(s.tickets.list().every(ticket => ticket.assignments.length === 0)).toBe(true)
  for (let i = 0; i < 2; i++) {
    expect(s.keys('workspace:')).toEqual([])
    expect(s.keys('workspace-grant:')).toEqual([key])
    expect(s.get(key)).toEqual({ state: 'approved', native: 1 })
    expect(s.get('schema')).toBe(160004)
    expect(hasUnresolvedResources(s.db)).toBe(true)
    expect(() => s.delete(key)).toThrow()
    s.close()
    s = new Store(filename)
  }
  const stopped = engine().stopTaskGroup(task.id, { expected_version: approved.task.version }, identity('cancel'))
  expect(stopped.task.stage).toBe('cancelled')
  expect(stopped.grant!.revoked_at).toBeTruthy()
  expect(s.get(key)).toEqual({ state: 'retired' })
  expect(s.get('schema')).toBe(16)
  s.close()
  s = new Store(filename)
  expect(hasUnresolvedResources(s.db)).toBe(false)
  expect(s.cluster.approvals.list(task.id)).toEqual(approved.approvals)
  expect(s.get(key)).toEqual({ state: 'retired' })
  expect(s.db.prepare('pragma integrity_check').get()?.integrity_check).toBe('ok')
  s.close()
})

it('W38 rolls back grant creation and retirement together and preserves other active fences', () => {
  const s = new Store(join(mkdtempSync(join(tmpdir(), 'wi-grants-')), 'db'))
  const grant: ExecutionGrant = { id: 'one', task_group_id: 'g', approval_id: 'a', plan_hash: 'p', envelope_hash: 'e',
    created_at: new Date().toISOString(), scope: { runtime: 'agent_profiles', working_directory: tmpdir(),
      workspace_mode: 'isolated', tools: [], external_data: '无', max_workers: 1 } }
  const grants = s.cluster.grants
  const { workspace_mode: _, ...scope } = grant.scope
  grants.add({ ...grant, id: 'legacy', scope })
  expect(s.keys('workspace-grant:')).toEqual([])
  expect(() => s.atomic(() => {
    grants.add(grant)
    expect(s.get('schema')).toBe(160002)
    throw Error('before commit')
  })).toThrow('before commit')
  expect(grants.get('one')).toBeUndefined()
  expect(s.keys('workspace-grant:')).toEqual([])
  expect(s.get('schema')).toBe(16)
  grants.add(grant)
  grants.add({ ...grant, id: 'two' })
  s.set('resource-lease:test', { state: 'active' })
  grants.revoke('one', 'first')
  grants.revoke('one', 'duplicate')
  expect(grants.get('one')!.revoked_at).toBe('first')
  expect(s.get('workspace-grant:one')).toEqual({ state: 'retired' })
  expect(s.get('schema')).toBe(160002)
  expect(() => s.atomic(() => {
    grants.revoke('two', 'failed')
    expect(s.get('schema')).toBe(160001)
    throw Error('rollback revoke')
  })).toThrow('rollback revoke')
  expect(grants.get('two')!.revoked_at).toBeUndefined()
  expect(s.get('workspace-grant:two')).toEqual({ state: 'approved' })
  expect(s.get('schema')).toBe(160002)
  grants.revoke('two', 'last')
  expect(s.get('schema')).toBe(160001)
  s.set('resource-lease:test', { state: 'released' })
  expect(s.get('schema')).toBe(16)
  expect(hasUnresolvedResources(s.db)).toBe(false)
  expect(s.db.prepare('pragma integrity_check').get()?.integrity_check).toBe('ok')
  s.close()
})

it('W38 backfills pre-trigger approvals and retires only the deleted grant when purging an archived project', () => {
  const filename = join(mkdtempSync(join(tmpdir(), 'wi-legacy-grants-')), 'db')
  let s = new Store(filename)
  s.db.exec('DROP TRIGGER workspace_grant_INSERT_v2; DROP TRIGGER workspace_grant_UPDATE_v2')
  const grant: ExecutionGrant = { id: 'isolated', task_group_id: 'g', approval_id: 'a', plan_hash: 'p', envelope_hash: 'e',
    created_at: new Date().toISOString(), scope: { runtime: 'agent_profiles', working_directory: tmpdir(),
      workspace_mode: 'isolated', tools: [], external_data: '无', max_workers: 1 } }
  s.cluster.grants.add(grant)
  s.cluster.grants.add({ ...grant, id: 'cancelled', revoked_at: 'before migration' })
  expect(s.get('schema')).toBe(16)
  expect(s.keys('workspace-grant:')).toEqual([])
  for (let i = 0; i < 2; i++) {
    s.close()
    s = new Store(filename)
    expect(s.get('workspace-grant:isolated')).toEqual({ state: 'approved' })
    expect(s.get<{ state: string }>('workspace-grant:cancelled')?.state).not.toBe('approved')
    expect(s.get('schema')).toBe(160002)
    expect(s.cluster.grants.get('isolated')).toEqual(grant)
  }
  s.set('workspace:source', { state: 'stopped' })
  s.set('workspace-write:target', { state: 'pending' })
  s.set('resource-lease:owner', { state: 'active' })
  const purge = () => s.db.prepare("DELETE FROM cluster_grant WHERE json_extract(value,'$.task_group_id')=?").run('g')
  expect(() => s.atomic(() => {
    purge()
    expect(s.get('workspace-grant:isolated')).toEqual({ state: 'retired' })
    throw Error('purge aborted')
  })).toThrow('purge aborted')
  expect(s.get('workspace-grant:isolated')).toEqual({ state: 'approved' })
  purge()
  expect(s.get('workspace-grant:isolated')).toEqual({ state: 'retired' })
  expect(s.get('schema')).toBe(160002)
  s.close()
  s = new Store(filename)
  expect(s.cluster.grants.get('isolated')).toBeUndefined()
  expect(s.get('workspace-grant:isolated')).toEqual({ state: 'retired' })
  s.set('workspace:source', { state: 'delivered' })
  expect(s.get('schema')).toBe(160002)
  s.set('workspace-write:target', { state: 'complete' })
  expect(s.get('schema')).toBe(160001)
  s.set('resource-lease:owner', { state: 'released' })
  expect(s.get('schema')).toBe(16)
  expect(s.db.prepare('pragma integrity_check').get()?.integrity_check).toBe('ok')
  s.close()
})
