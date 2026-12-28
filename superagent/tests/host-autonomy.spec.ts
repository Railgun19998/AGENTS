import { afterEach, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { digest } from '../src/cluster/engine.ts'
import { deliveryHost, deliveryIdentity as auth, decideDelivery } from './fixtures/task-delivery.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import type { ClusterConfiguration } from '../src/cluster/configuration-model.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { findActiveWork } from '../src/cluster/app-update.ts'
import { Store } from '../src/app/store.ts'
import { deliveryRuntime } from './fixtures/task-delivery.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
const step = (id: string, depends_on: string[] = []): PlanStep =>
  ({ id, role: 'executor', title: id, depends_on, write_paths: [], acceptance: '核实结果' })
const host = (failure?: string) => {
  const calls: string[] = []
  const h = deliveryHost({ run: async (_, input, _schema, _signal, _config, session) => {
    const thread_id = session!.resumed_thread ?? JSON.parse(input).work_item.id
    calls.push(thread_id)
    session!.event('session.started', { thread_id })
    if (thread_id === failure) throw new Error('controlled worker failure')
    return { thread_id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: thread_id + ' 已完成' } }
  } })
  cleanups.push(() => h.close())
  const path = join(h.directory, 'mock.exe')
  h.settings.saveRuntime('codex_app_server', { expected_version: 1, path, model: 'controlled', api_key_env: '' }, auth())
  return { ...h, path, calls }
}

it('offers the same first-launch recovery to the panel and a new master message when the executable returns', async () => {
  const h = host()
  const { task } = h.prepare([step('A')])
  const detail = () => h.engine.taskGroup(task.id, task.owner)
  expect(task.blocked_items?.[0]?.diagnostic?.code).toBe('runtime_missing')
  expect(detail().resume_check).toMatchObject({ ok: false, code: 'runtime_missing' })
  writeFileSync(h.path, 'mock')
  expect(detail().resume_check).toEqual({ ok: true })
  expect(detail().work_items[0]!.attempts).toBe(0)
  const master = { run: vi.fn(async (_role: string, input: string) => {
    const body = JSON.parse(input)
    return { thread_id: 'master', turn_id: crypto.randomUUID(), output: body.purpose === 'task_message'
      ? { reply: '申请恢复', control: 'resume', forward: null } : { reply: '收到', questions: [] } }
  }) }
  const controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  try {
    const key = auth()
    const resume = () => controller.message(task.id, { text: '恢复当前工作项' }, key)
    expect(resume().id).toBe(resume().id)
    h.effects.start()
    await h.effects.idle()
    const context = master.run.mock.calls.map(c => JSON.parse(c[1])).find(c => c.purpose === 'task_message')
    expect(context.available_controls).toContain('resume')
    expect(h.calls).toEqual(['A'])
  } finally { controller.close() }
})

it.each(['independent', 'dependency', 'device', 'file'] as const)('scopes rework while another worker awaits approval (%s)', async mode => {
  const h = host()
  writeFileSync(h.path, 'mock')
  const spec = { ...(mode === 'device' && { exclusive_resources: ['device:shared'] }), ...(mode === 'file' && { write_paths: ['src'] }) }
  const { task } = h.prepare([{ ...step('B'), ...spec }, { ...step('A', mode === 'dependency' ? ['B'] : []), ...spec }, step('C')])
  h.effects.start()
  await h.effects.idle()
  const b = h.store.tickets.get(task.ticket_ids[0]!)!, attempt = b.assignments[0]!
  const request = { id: 'permission', ticket_id: b.id, assignment_id: attempt.id, method: 'approval',
    params: {}, state: 'pending' as const, created_at: new Date().toISOString() }
  attempt.native!.requests = [request]
  h.store.tickets.save(b)
  const g = h.store.cluster.groups.get(task.id)!
  g.stage = 'waiting_input'
  g.blocked_items = [{ kind: 'preflight', step_id: 'C', ticket_id: task.ticket_ids[2]!, reason: '预检受阻', affected_steps: [], paths: [], resume_when: '重检' }]
  h.store.cluster.groups.save(g)
  const options = h.engine.decisionOptions(task.id, task.owner)
  const rework = () => h.engine.reworkSteps(task.id, [{ step_id: 'A', instruction: '修正 A' }], auth())
  if (mode === 'independent') {
    expect(options.rework).toContain('A')
    rework()
    await h.effects.idle()
    expect(h.calls.filter(id => id === 'A')).toHaveLength(2)
  } else {
    expect(options.rework).not.toContain('A')
    expect(rework).toThrow(/B/)
  }
  expect(h.store.tickets.get(b.id)!.assignments[0]!.native!.requests).toEqual([request])
})

it('keeps completed independent work repairable after a sibling fails without taking any action', async () => {
  const h = host('C')
  writeFileSync(h.path, 'mock')
  const { task } = h.prepare([step('A'), step('B'), step('C')])
  h.effects.start()
  await h.effects.idle()
  const options = h.engine.decisionOptions(task.id, task.owner)
  expect(options.rework).toContain('A')
  h.engine.reworkSteps(task.id, [{ step_id: 'A', instruction: '修正 A' }], auth())
  await h.effects.idle()
  expect(h.calls).toEqual(['A', 'B', 'C', 'A'])
})

it('does not offer or spend a supplement until the approved verifier can start', async () => {
  const h = host()
  writeFileSync(h.path, 'mock')
  const { task } = h.prepare()
  h.effects.start()
  await h.effects.idle()
  const version = h.store.cluster.groups.get(task.id)!.version
  const supplement = () => h.engine.dispatchVerification(task.id, { expected_version: version, step_id: 'verify' }, auth())
  unlinkSync(h.path)
  const options = h.engine.decisionOptions(task.id, task.owner)
  expect(options.preflight.deliver_with_issues.available).toBe(true)
  expect(options.verification).toEqual([])
  expect(h.engine.canVerify(task.id)).toBe(false)
  expect(supplement).toThrow(expect.objectContaining({ code: 'runtime_missing' }))
  expect(h.store.cluster.groups.get(task.id)!.ticket_ids).toEqual(task.ticket_ids)
  writeFileSync(h.path, 'mock')
  expect(h.engine.canVerify(task.id)).toBe(true)
  expect(h.engine.decisionOptions(task.id, task.owner).verification).toEqual(['verify'])
  supplement()
  await h.effects.idle()
  expect(h.calls).toHaveLength(3)
})

it('restores a missing directory but refuses a different project boundary before first launch', async () => {
  const h = host()
  writeFileSync(h.path, 'mock')
  const directory = join(h.directory, 'workspace')
  const project = { ...h.store.cluster.projects.get('delivery-project')!, working_directory: directory }
  h.store.cluster.projects.save(project)
  const { task: { id, owner } } = h.engine.createTaskGroup({ title: '重新核对目录', goal: '按原范围执行', project_id: project.id }, auth())
  let d = h.engine.saveTaskPlan(id, { expected_version: 1, steps: [step('A')] }, auth())
  d = h.engine.saveTaskEnvelope(id, { expected_version: d.task.version, runtime: 'agent_profiles',
    working_directory: directory, tools: ['native'], network_access: true, external_data: '模拟', max_workers: 1 }, auth())
  const approved = h.engine.approveTaskStage(id, { expected_version: d.task.version, stage: 'plan',
    target_hash: d.plan!.hash, execution_hash: d.envelope!.hash, decision: 'approve' }, auth())
  const detail = () => h.engine.taskGroup(id, owner)
  const resume = () => h.engine.resumeTaskExecution(id, { expected_version: approved.task.version }, auth())
  expect(detail().resume_check).toMatchObject({ ok: false, code: 'workspace_missing' })
  mkdirSync(directory)
  expect(detail().resume_check).toEqual({ ok: true })
  h.store.cluster.projects.save({ ...project, working_directory: h.directory })
  expect(detail().resume_check).toMatchObject({ ok: false, code: 'execution_not_authorized' })
  expect(resume).toThrow(expect.objectContaining({ code: 'execution_not_authorized' }))
  expect(h.calls).toEqual([])
  h.store.cluster.projects.save(project)
  resume()
  h.effects.start()
  await h.effects.idle()
  expect(h.calls).toEqual(['A'])
})

it.each(['probe', 'model', 'legacy', 'tampered'])('authenticates the saved snapshot and ignores only connection diagnostics (%s)', mode => {
  const h = host()
  writeFileSync(h.path, 'mock')
  const { task: { id } } = h.engine.createTaskGroup({ title: '审批', goal: '执行', project_id: 'delivery-project' }, auth())
  let d = h.engine.saveTaskPlan(id, { expected_version: 1, steps: [step('A')] }, auth())
  d = h.engine.saveTaskEnvelope(id, { expected_version: d.task.version, runtime: 'agent_profiles',
    working_directory: h.directory, tools: ['native'], network_access: true, external_data: '模拟', max_workers: 1 }, auth())
  const config = h.store.get<ClusterConfiguration>('cluster-configuration')!
  const runtime = config.runtimes.codex_app_server!
  runtime.last_check = { status: 'reachable', detail: 'ok', checked_at: new Date().toISOString(), duration_ms: 10 }
  if (mode === 'legacy' || mode === 'tampered') {
    const envelope = d.envelope!
    envelope.bindings![0]!.configuration.runtime.last_check = { ...runtime.last_check, duration_ms: 37 }
    const { id: envelopeId, hash, created_at, ...snapshot } = envelope
    if (mode === 'legacy') envelope.hash = digest(snapshot)
    h.store.db.prepare('UPDATE cluster_envelope SET value=? WHERE id=?').run(JSON.stringify(envelope), envelopeId)
  }
  if (mode === 'model') runtime.model = 'other'
  h.store.set('cluster-configuration', config)
  const approve = () => h.engine.approveTaskStage(id, { expected_version: d.task.version, stage: 'plan',
    target_hash: d.plan!.hash, execution_hash: d.envelope!.hash, decision: 'approve' }, auth())
  if (mode === 'model' || mode === 'tampered') expect(approve).toThrow(expect.objectContaining({ code: 'target_conflict' }))
  else expect(approve().task.stage).toBe('running')
})

it.each(['deliver', 'deliver_with_issues'] as const)('checks saved evidence after the pinned launcher disappears (%s)', async action => {
  const h = host()
  writeFileSync(h.path, 'mock')
  const { task } = h.prepare([step('A')])
  h.effects.start()
  await h.effects.idle()
  unlinkSync(h.path)
  const options = h.engine.decisionOptions(task.id, task.owner)
  expect(options.rework).toHaveLength(0)
  expect(() => h.engine.reworkSteps(task.id, [{ step_id: 'A', instruction: '检查' }], auth())).toThrow(/原生可执行文件/)
  expect(options.preflight[action]).toEqual({ available: true })
  expect(decideDelivery(h, task.id, action).task.stage).toBe('completed')
  expect(h.calls).toEqual(['A'])
})

it.each(['preparing_execution','deferred'] as const)('permits idle maintenance and preserves %s without relaunch', async mode => {
  const h = host()
  let id: string
  if (mode === 'preparing_execution') {
    id = h.engine.createTaskGroup({ title: '等待范围', goal: '制作成果' }, auth()).task.id
    const d = h.engine.saveTaskPlan(id, { expected_version: 1, steps: [step('A')] }, auth())
    h.engine.approveTaskStage(id, { expected_version: d.task.version, decision: 'approve', stage: 'plan', target_hash: d.plan!.hash }, auth())
  } else {
    writeFileSync(h.path, 'mock')
    const { task } = h.prepare([step('A')])
    id = task.id
    expect(findActiveWork(h.store)).toBeTruthy()
    unlinkSync(h.path)
    h.effects.start()
    await h.effects.idle()
    expect(h.store.tickets.get(task.ticket_ids[0]!)!.assignments[0]).toMatchObject({ state: 'pending', deferred: true })
  }
  const queue = h.store.db.prepare('SELECT * FROM effect ORDER BY seq').all()
  if (mode === 'deferred') expect(queue).toMatchObject([{ kind: 'communication' }])
  const before = h.store.cluster.groups.get(id)!
  expect(before.stage).toBe(mode === 'deferred' ? 'waiting_input' : mode)
  expect(findActiveWork(h.store)).toBeNull()
  await h.close(true)
  cleanups.shift()
  const store = new Store(h.filename)
  const run = vi.fn(async () => { throw new Error('unexpected launch') })
  const next = deliveryRuntime(store, { run })
  try {
    next.dispatcher.recover()
    next.effects.start()
    await next.effects.idle()
    expect(store.cluster.groups.get(id)).toEqual(before)
    expect(store.db.prepare('SELECT * FROM effect ORDER BY seq').all()).toEqual(queue)
    expect(run).not.toHaveBeenCalled()
    expect(findActiveWork(store)).toBeNull()
  } finally {
    next.dispatcher.close()
    await next.effects.drain()
    store.close()
    const { rmSync } = await import('node:fs')
    rmSync(h.directory, { recursive: true, force: true })
  }
})
