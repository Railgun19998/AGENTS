import { afterEach, expect, it, vi } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { taskSteering } from '../src/cluster/steering.ts'
import { MASTER_PLAN_INSTRUCTIONS, MASTER_CHAT_INSTRUCTIONS } from '../src/cluster/master-prompts.ts'
import { PlanSchema, RevisionOutputSchema } from '../src/cluster/schema.ts'
import { boundBase, mergeRevision } from '../src/cluster/plan-revision.ts'
import { workerExecution } from '../src/cluster/worker-continuation.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const step = (id: string): PlanStep => ({ id, role: 'executor', title: id, depends_on: [], acceptance: '检查独立模块', write_paths: [id + '.txt'] })
const hosts: ReturnType<typeof deliveryHost>[] = []
afterEach(async () => { for (const h of hosts.splice(0)) await h.close() })

it('schedules eight isolated attempts of one profile and targets guidance by the exact live branch', async () => {
  const seen: string[] = [], steered: string[] = [], gate = Promise.withResolvers<void>()
  const names = ['Android', 'Web', 'Backend', 'Storage', 'Docs', 'Pages', 'Styles', 'Images', 'Queue']
  const h = deliveryHost({ supportsSteering: true, async run(_, input, _schema, _signal, _config, session, observe) {
    const body = JSON.parse(input), name = body.work_item.id as string
    const thread_id = 't-' + name, turn_id = 'u-' + name
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    observe?.({ thread_id, turn_id, steer: async () => {
      steered.push(name)
      return { state: 'delivered', code: 'test', message: name }
    } })
    seen.push(name)
    await gate.promise
    const path = name + '.txt'
    writeFileSync(join(session!.directory, path), name)
    return { thread_id, turn_id, output: { state: 'ready', summary: name, delivery: { files: [{ name, path }] } } }
  } })
  hosts.push(h)
  const start = h.prepare(names.map(name => ({ ...step(name), output_files: [name + '.txt'] })), undefined, ['native'], 8)
  const id = start.task.id, registry = taskSteering(h.store)
  h.effects.start()
  try {
    await vi.waitFor(() => expect(seen).toHaveLength(8), { timeout: 5000 })
    expect(seen).not.toContain('Queue')
    const live = registry.view(id, 'local-owner').targets
    expect(new Set(live.map(t => t.agent_id)).size).toBe(1)
    for (const field of ['step_id', 'assignment_id', 'ticket_id', 'thread_id', 'turn_id'] as const)
      expect(new Set(live.map(t => t[field])).size).toBe(8)
    const web = live.find(t => t.step_id === 'Web')!
    expect(web).toMatchObject({ thread_id: 't-Web', turn_id: 'u-Web' })
    await registry.send(id, { target_id: web.id, text: '仅核对 Web' }, deliveryIdentity())
    expect(steered).toEqual(['Web'])
  } finally { gate.resolve() }
  await h.effects.idle()
  const end = h.engine.taskGroup(id, 'local-owner')
  expect(end.task.stage, end.task.blocker).toBe('verifying')
  expect(end.delivery?.artifacts).toHaveLength(9)
  for (const item of end.work_items) {
    const attempt = h.store.tickets.get(item.id)!.assignments.at(-1)!
    expect(attempt.native?.thread_id).toBe('t-' + item.step_id)
    expect(end.delivery!.artifacts.find(artifact => artifact.ticket_id === item.id))
      .toMatchObject({ assignment_id: attempt.id, path: item.step_id + '.txt' })
  }
}, 15000)

it('looks beyond a full page of conflicting writers and exclusive devices to start the independent branch', async () => {
  const seen: string[] = [], gate = Promise.withResolvers<void>()
  const h = deliveryHost({ async run(_, input) {
    const id = JSON.parse(input).work_item.id
    seen.push(id)
    await gate.promise
    return { thread_id: id, turn_id: id + '-1', output: { state: 'ready', summary: id } }
  } })
  hosts.push(h)
  const held = { ...step('holder'), write_paths: ['shared'], exclusive_resources: ['device:Phone', 'db:course', 'port:3524'] }
  const busy = Array.from({ length: 17 }, (_, index) => ({ ...step('wait' + index), write_paths: ['shared/' + index] }))
  const resource = ['device:phone', 'DB:course', 'port:3524'].map((key, i) => ({ ...step('lock' + i), exclusive_resources: [key] }))
  const start = h.prepare([held, ...busy, ...resource, step('free')], undefined, ['native'], 2)
  h.effects.start()
  try {
    await vi.waitFor(() => expect(seen.sort()).toEqual(['free', 'holder']), { timeout: 5000 })
    const waits = h.engine.taskGroup(start.task.id, 'local-owner').work_items.filter(i => i.file_wait)
    expect(waits).toHaveLength(20)
    expect(waits.filter(i => i.file_wait!.includes('独占资源'))).toHaveLength(3)
  } finally { gate.resolve() }
  await h.effects.idle()
  expect(seen).toHaveLength(22)
}, 20000)

it('rejects cross-branch native receipts without preventing unrelated workers from finishing', async () => {
  const online = Promise.withResolvers<void>()
  const h = deliveryHost({ async run(_, input, _schema, _signal, _config, session) {
    const id = JSON.parse(input).work_item.id
    if (id === 'Web') await online.promise
    const thread_id = id === 'Web' ? 'Android' : id
    session!.event('session.started', { thread_id })
    if (id === 'Android') online.resolve()
    return { thread_id, turn_id: 'turn-' + id, output: { state: 'ready', summary: id } }
  } })
  hosts.push(h)
  const start = h.prepare(['Android', 'Web', 'Backend'].map(step), undefined, ['native'], 3)
  h.effects.start()
  await h.effects.idle()
  const end = h.engine.taskGroup(start.task.id, 'local-owner')
  expect(end.work_items.filter(i => i.outcome === 'completed').map(i => i.step_id)).toEqual(['Android', 'Backend'])
  expect(end.work_items.find(i => i.step_id === 'Web')?.report).toContain('会话编号不匹配')
  expect(end.delivery?.manifest).toBeUndefined()
})

it('keeps the approved scope behind model deltas and treats changes of role as a different worker binding', () => {
  const h = deliveryHost({ run: async () => { throw new Error('must not run') } })
  hosts.push(h)
  const a = h.prepare([step('A')]), base = boundBase(a.plan!, a.envelope)
  const edit = { revision_request: { reason: '更新并发配置' }, execution: { max_workers: 4 }, steps: [] }
  expect(RevisionOutputSchema.parse(edit)).toEqual(edit)
  expect(mergeRevision(base, edit)).toMatchObject({ execution: { ...base.execution, max_workers: 4 },
    revision_request: { base_hash: a.plan!.hash, links: [] } })
  expect(() => mergeRevision(base, { ...edit, revision_request: { reason: '过期', base_hash: 'sha256:' + '0'.repeat(64) } })).toThrow('基准')
  const custom = { ...step('writing'), role: '排版员' }, document = { ...custom, role: 'document_builder' }
  expect(workerExecution(a.task, a.envelope!, custom).visibility).not.toBe(workerExecution(a.task, a.envelope!, document).visibility)
  expect(PlanSchema.safeParse({ expected_version: 1, steps: [document] }).success).toBe(true)
  for (const role of ['排版员', 'document_builder', 'analyst', 'executor', 'researcher', 'planner', 'verifier'])
    expect(PlanSchema.safeParse({ expected_version: 1, steps: [{ ...document, role, duty: 'document' }] }).success).toBe(false)
  expect(MASTER_PLAN_INSTRUCTIONS).not.toContain('duty')
  for (const key of ['port:0', 'port:65536', 'db:user:password', 'device:'])
    expect(PlanSchema.safeParse({ expected_version: 1, steps: [{ ...step('a'), exclusive_resources: [key] }] }).success).toBe(false)
  for (const term of ['同一成员多会话并行', '指定的串行', '真实前置条件', '接口约定', '数据库', '独立验收', 'max_workers'])
    expect(MASTER_PLAN_INSTRUCTIONS).toContain(term)
  expect(MASTER_CHAT_INSTRUCTIONS).not.toContain('max_workers')
})
