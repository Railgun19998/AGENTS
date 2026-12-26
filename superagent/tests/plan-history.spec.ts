import { afterEach, beforeEach, expect, it } from 'vitest'
import type { PlanRevision, TaskGroup } from '../src/cluster/model.ts'
import type { Ticket } from '../src/core/model.ts'
import { clusterHost } from './fixtures/cluster.ts'

let host: ReturnType<typeof clusterHost>, task: TaskGroup
beforeEach(() => {
  host = clusterHost()
  task = host.engine.createTaskGroup({ title: '教学系统', goal: '七版历史核对' },
    { actor: 'local-owner', idempotency_key: crypto.randomUUID() }).task
})
afterEach(() => host.close())

function seed(revision: number, options: Partial<PlanRevision> = {}) {
  const plan: PlanRevision = { id: 'plan-' + revision, task_group_id: task.id, revision, hash: 'h' + revision,
    previous_plan_id: revision > 1 ? 'plan-' + (revision - 1) : undefined, created_at: new Date().toISOString(),
    steps: [{ id: 'same', role: 'executor', title: '同名工作', acceptance: '验收 ' + revision, depends_on: [] }], ...options }
  host.store.cluster.plans.add(plan)
  task.plan_id = plan.id
  task.ticket_ids = []
  task.stage = 'running'
  host.store.cluster.groups.save(task)
  return plan
}
function ticket(plan: PlanRevision, id: string, completed = false, supplement = false) {
  host.store.tickets.save({ id, title: '同名工作', cluster: { taskGroupId: task.id, stepId: 'same',
    role: 'executor', planHash: plan.hash, ...(supplement ? { supplement: {} } : {}) }, assignments: [{
      id: 'try-' + id, state: completed ? 'ended' : 'running', createdAt: plan.created_at,
      report: { state: 'ready', summary: '记录 password=sensitive', at: plan.created_at },
      native: { runtime: 'codex_app_server', state: 'completed', requests: [{ params: { private: 'never send' } }] },
    }], ...(completed ? { ended: { at: plan.created_at, outcome: 'completed', by: 'worker' } } : {}) } as unknown as Ticket)
  task.ticket_ids.push(id)
  host.store.cluster.groups.save(task)
}
const read = (path = '') => host.request('GET', 'task-groups/' + task.id + '/plans' + path)

it('reads seven legacy revisions on demand without mutating history or counting prior same-id, same-title or supplemental work', async () => {
  for (let v = 1; v <= 7; v++) ticket(seed(v), 'work-' + v, v !== 7)
  ticket(host.store.cluster.plans.get(task.plan_id!)!, 'extra', true, true)
  host.store.cluster.envelopes.add({ id: 'old-scope', task_group_id: task.id, plan_hash: 'h1', hash: 'scope-hash',
    created_at: task.created_at, runtime: 'agent_profiles', tools: [], max_workers: 1, working_directory: 'project', external_data: 'offline',
    bindings: [{ step_id: 'same', configuration: {
      agent: { id: 'executor', name: '执行', role: 'executor', enabled: true, description: 'never send', version: 3,
        runtime: 'codex_app_server', model: '', agent_md: 'never send', skills: [], prompts: [] },
      runtime: { version: 1, model: 'old-model', path: 'never send', api_key_env: '' },
    } }] })
  const before = host.store.db.prepare('SELECT total_changes() AS writes').get()
  const list = await read()
  expect(list.status).toBe(200)
  expect(list.body.items.map((p: PlanRevision) => p.revision)).toEqual([7, 6, 5, 4, 3, 2, 1])
  expect(JSON.stringify(list.body)).not.toMatch(/steps|password|验收 1|never send/)
  for (let v = 1; v <= 7; v++) {
    const view = await read('/plan-' + v)
    expect(view.body.plan.steps[0].acceptance).toBe('验收 ' + v)
    if (v === 1) expect(view.body.envelope.bindings[0].configuration.agent).toMatchObject({ name: '执行', version: 3 })
    expect(view.body.tickets[0]).toMatchObject({ id: 'work-' + v, step_id: 'same', attempts: [{ id: 'try-work-' + v }] })
    expect(JSON.stringify(view.body)).not.toMatch(/sensitive|never send/)
  }
  const listing = await host.request('GET', 'task-groups')
  expect(listing.body.items[0].progress).toMatchObject({ total: 1, done: 0, uncertain: true })
  expect(host.store.db.prepare('SELECT total_changes() AS writes').get()).toEqual(before)
  expect(host.store.cluster.groups.get(task.id)).toEqual(task)
})

it('refuses other tasks, other owners, and deleted tasks', async () => {
  seed(1)
  host.store.cluster.plans.add({ ...host.store.cluster.plans.get(task.plan_id!)!, task_group_id: 'other', id: 'other' })
  expect((await read('/other')).status).toBe(404)
  host.store.cluster.groups.save({ ...task, owner: 'another-owner' })
  expect((await read()).status).toBe(403)
  expect((await read('/plan-1')).status).toBe(403)
  host.store.cluster.groups.save({ ...task, deleted_at: new Date().toISOString() })
  expect((await read()).status).toBe(404)
})

it('keeps a frozen baseline and follows only the explicit inherited ticket to its later outcome', async () => {
  const first = seed(1)
  ticket(first, 'kept', true)
  ticket(first, 'unrelated', true)
  seed(2, { steps: [{ ...first.steps[0]!, phase: '联调验收', title: '修订显示名' }], inherited_tickets: { same: 'kept' },
    changes: { base_hash: first.hash, reason: '修改显示名', links: [], changed: [], removed: [], downstream: [], preserved: ['same'] },
    baseline: [{ step_id: 'same', ticket_id: 'kept', attempts: 1 }] })
  task.continuity = { kept: { plan_hash: first.hash, grant_id: 'g', envelope_id: 'e', step_id: 'same' } }
  task.ticket_ids = ['kept']
  host.store.cluster.groups.save(task)
  const at = new Date().toISOString(), activated = [{ step_id: 'same', ticket_id: 'kept', attempts: 1 }]
  const event = { task_group_id: task.id, type: 'revision.applied', at, version: task.version }
  host.store.cluster.events.add({ ...event, data: { hash: 'h2', activated } })
  host.store.cluster.events.add({ ...event, data: { hash: 'other-version', activated: [] } })
  const view = (await read('/plan-2')).body
  expect(view.tickets).toHaveLength(1)
  expect(view.tickets[0]).toMatchObject({ id: 'kept', outcome: 'completed' })
  expect(view.plan.baseline[0].outcome).toBeUndefined()
  expect(view.activated).toEqual({ at, tickets: activated })
  expect((await read('/plan-1')).body.activated).toBeUndefined()
  expect((await host.request('GET', 'task-groups')).body.items[0].progress).toMatchObject({ uncertain: false, done: 1, total: 1,
    phase: { title: '联调验收', done: 1, total: 1 } })
})
