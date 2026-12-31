import { expect, it } from 'vitest'
import { readExecutionRecords } from '../src/cluster/execution-records.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { identity, steeringHost } from './fixtures/steering.ts'

const request = (kind: string | string[], options: object = {}) => ({ action: 'read_execution_records', kind, ...options })

it('exposes real SQLite attempts, receipts, versioned checks and original peer text only on demand to an approved independent verifier', async () => {
  let round = 0, groupId = '', received: unknown[] = []
  const host = deliveryHost({ async run(role, input, schema, _signal, config, session) {
    const value = JSON.parse(input)
    if (role !== 'verifier') {
      expect(JSON.stringify(schema) + input + config?.context_protocol).not.toMatch(/read_execution_records|execution_records/)
      session!.event('session.started', { thread_id: 'shipping-thread' })
      session!.event('session.turn', { thread_id: 'shipping-thread', turn_id: 'shipping-turn' })
      return { thread_id: 'shipping-thread', turn_id: 'shipping-turn', output: { state: 'ready', summary: 'shipping self-check' } }
    }
    expect(JSON.stringify(schema)).toContain('read_execution_records')
    const action = config?.context_protocol?.match(/按需用 (\w+)。查询本任务执行记录/)?.[1]
    expect(action).toBe('read_execution_records')
    expect(session?.host_tools).toBeUndefined()
    const answer = (response: unknown) => ({ thread_id: 'independent', turn_id: 'turn-' + round, output: { response } })
    if (!round++) {
      expect(value.execution_records).toBeUndefined()
      const group = host.store.cluster.groups.get(groupId)!, [producer, verifier] = group.ticket_ids
      for (const [kind, from, to, text] of [['question', verifier, producer, '运费依据？'], ['reply', producer, verifier, '折后金额。password=private-secret']]) {
        host.store.cluster.events.add({ task_group_id: group.id, type: 'collaboration.peer_' + kind, at: group.updated_at, version: group.version,
          data: { question_id: 'Q', ticket_id: from, recipient_ticket_id: to, text, reasoning: 'never expose', prompts: ['private-role'] } })
      }
      return answer({ action, kind: ['attempts', 'sessions', 'peers'], step_id: 'build', detail: true })
    }
    received = value.execution_records
    const artifact = value.delivery_candidates[0]
    return answer({ state: 'ready', summary: 'independent observation', delivery: { files: [], checks: [
      { artifact_id: artifact.id, sha256: artifact.sha256, status: 'pending', method: 'query records', evidence: 'cannot confirm' },
    ] } })
  } })
  try {
    groupId = host.prepare().task.id
    host.effects.start(); await host.effects.idle()
    const read = (kind: string, options?: object) => readExecutionRecords(host.store, groupId, 'local-owner', request(kind, options))
    expect(round, host.store.cluster.groups.get(groupId)?.blocker).toBe(2)
    expect(received).toMatchObject([
      { result: { items: [{ step_id: 'build', native_started_at: expect.any(String), ended_at: expect.any(String), thread_id: 'shipping-thread' }] } },
      { result: { items: [{ type: 'native.session.started' }, { type: 'native.session.turn', turn_id: 'shipping-turn' }] } },
      { result: { items: [{ question_id: 'Q', text: '运费依据？' }, { question_id: 'Q', text: '折后金额。password=[REDACTED]' }] } },
    ])
    expect(JSON.stringify(received)).not.toMatch(/never expose|private-role|private-secret/)
    const events = host.store.cluster.events.recent(groupId).filter(e => e.type === 'execution.records_read')
    expect(events.map(e => e.data)).toMatchObject(['attempts', 'sessions', 'peers'].map((kind, i) =>
      ({ agent_id: 'verifier', kind, count: i ? 2 : 1, ticket_id: expect.any(String), assignment_id: expect.any(String) })))
    expect(JSON.stringify(events)).not.toMatch(/private-secret|运费依据|折后金额|read_execution_records/)
    const before = host.store.db.prepare('SELECT total_changes() changes').get()
    expect(JSON.stringify(read('peers'))).not.toContain('运费依据')
    const artifact = read('artifacts').items[0] as { artifact_id: string; sha256: string }
    expect(read('verification', { detail: true }).items).toMatchObject([{ step_id: 'verify',
      inputs: [{ artifact_id: artifact.artifact_id, sha256: artifact.sha256 }],
      raw_report: { summary: 'independent observation', delivery: { checks: [{ status: 'pending', evidence: 'cannot confirm' }] } } }])
    expect(read('inputs', { step_id: 'verify' }).items).toMatchObject([{ verification_inputs: [{ artifact_id: artifact.artifact_id }] }])
    expect(read('inputs', { artifact_id: artifact.artifact_id }).items).toMatchObject([{ step_id: 'verify' }])
    expect(read('verification', { artifact_id: 'unknown' }).items).toEqual([])
    expect(read('verification', { artifact_id: artifact.artifact_id }).items).toMatchObject([{ checks: [{ status: 'pending' }] }])
    expect(read('plans').items).toMatchObject([{ revision: 1, current: true, approvals: [{ stage: 'plan' }, { stage: 'execution' }] }])
    expect(() => read('sessions', { task_id: 'another' })).toThrow()
    expect(() => read('peers', { sql: 'SELECT 1' })).toThrow()
    expect(() => readExecutionRecords(host.store, groupId, 'other-owner', request('attempts'))).toThrow('权限')
    expect(host.store.db.prepare('SELECT total_changes() changes').get()).toEqual(before)
  } finally { await host.close() }
})

it('shows the old and new file, their consumers, and an unknown comparison without replaying the downstream ticket', async () => {
  const host = deliveryHost({ async run() { throw Error('never run') } })
  try {
    const { task, plan } = host.prepare(), { store } = host
    const [producer, consumer] = task.ticket_ids
    const ticket = store.tickets.get(consumer!)!
    ticket.assignments = [{ id: 'dependent', state: 'ended', createdAt: task.created_at, input_artifact_ids: ['shipping-1'] }]
    store.tickets.save(ticket)
    const file = { name: 'shipping.py', path: 'shipping.py', plan_hash: plan!.hash, agent_id: 'writer', ticket_id: producer!,
      bytes: 10, created_at: task.created_at, media_type: 'text/plain' }
    store.cluster.deliveries.save(task.id, { checks: [], archived_artifact_ids: ['shipping-1'], artifacts: [
      { ...file, id: 'shipping-1', revision: 1, assignment_id: 'one', sha256: 'a'.repeat(64) },
      { ...file, id: 'shipping-2', revision: 2, assignment_id: 'two', sha256: 'b'.repeat(64), replaces: 'shipping-1' },
    ] })
    store.cluster.events.add({ type: 'revision.inputs_checked', task_group_id: task.id, version: task.version, at: task.created_at,
      data: { ticket_id: consumer, assignment_id: 'dependent', previous_inputs: ['shipping-1'], inputs: ['shipping-2'],
        retained: true, status: 'unknown', reason: 'file version not confirmed' } })
    const read = (kind: string) => readExecutionRecords(store, task.id, task.owner, request(kind, { artifact_id: 'shipping-1' })).items
    expect(read('artifacts')).toMatchObject([{ artifact_id: 'shipping-1', archived: true }, { artifact_id: 'shipping-2', replaces: 'shipping-1' }])
    expect(read('inputs')).toMatchObject([{ status: 'unknown', inputs: ['shipping-2'], retained: true }, { input_artifact_ids: ['shipping-1'] }])
    expect(store.tickets.get(consumer!)!.assignments).toHaveLength(1)
  } finally { await host.close() }
})

it('rechecks the grant after a verifier asks and before exposing query results', async () => {
  let groupId = '', calls = 0
  const host = deliveryHost({ async run(role) {
    if (role !== 'verifier') return { thread_id: 'producer', turn_id: 'one', output: { state: 'ready', summary: 'product' } }
    calls++
    const group = host.store.cluster.groups.get(groupId)!
    host.store.cluster.grants.revoke(group.grant_id!, new Date().toISOString())
    return { thread_id: 'verifier', turn_id: 'ask', output: { response: request('verification') } }
  } })
  try {
    groupId = host.prepare().task.id
    host.effects.start(); await host.effects.idle()
    expect(calls).toBe(1)
    expect(host.store.cluster.deliveries.get(groupId)?.checks ?? []).toEqual([])
  } finally { await host.close() }
})

it('restricts historical plan details to the approved chain for independent verification', async () => {
  const host = deliveryHost({ async run() { throw Error('never run') } })
  try {
    const { task } = host.engine.createTaskGroup({ title: '验收', goal: '仅核查已批准工作', project_id: 'delivery-project' }, deliveryIdentity())
    const draft = host.engine.saveTaskPlan(task.id, { expected_version: task.version, steps: [
      { id: 'withdrawn', role: 'executor', title: '撤回的草案', acceptance: '草案', depends_on: [] },
    ] }, deliveryIdentity())
    const rejected = host.engine.approveTaskStage(task.id, { expected_version: draft.task.version, stage: 'plan',
      decision: 'reject', target_hash: draft.plan!.hash }, deliveryIdentity())
    const approved = host.prepare(undefined, rejected)
    const read = (verifier: boolean) => readExecutionRecords(host.store, task.id, task.owner, request('plans', { detail: true }), [], verifier)
    expect(JSON.stringify(read(false))).toContain('撤回的草案')
    expect(read(true).items).toMatchObject([{ hash: approved.plan!.hash, current: true }])
    expect(JSON.stringify(read(true))).not.toContain('撤回的草案')
  } finally { await host.close() }
})

it('lets the master read through its existing discussion response envelope without approving or dispatching a plan', async () => {
  let seen: unknown[] = []
  const host = steeringHost('unused', undefined, { async run(_role, input, schema) {
    const data = JSON.parse(input)
    expect(JSON.stringify(schema)).toContain('read_execution_records')
    seen = data.execution_records ?? []
    const response = seen.length ? { reply: '查阅完毕。', forward: null } : request('plans')
    return { thread_id: 'discussion', turn_id: String(seen.length), output: { response } }
  } })
  try {
    const { task } = host.engine.createTaskGroup({ title: '购物', goal: '管理工作项' }, identity())
    host.engine.saveTaskPlan(task.id, { expected_version: task.version, steps: [
      { id: 'shipping', role: 'executor', title: '运费', acceptance: '实测', depends_on: [] }] }, identity())
    host.effects.start()
    host.orchestrator.message(task.id, { text: '查看计划记录' }, identity())
    await host.effects.idle('master_message')
    expect(seen).toMatchObject([{ result: { items: [{ revision: 1, approvals: [] }] } }])
    expect(host.store.cluster.events.recent(task.id).filter(e => e.type === 'execution.records_read').map(e => e.data))
      .toEqual([{ agent_id: 'orchestrator', kind: 'plans', count: 1 }])
    expect(host.store.cluster.groups.get(task.id)).toMatchObject({ stage: 'awaiting_plan_approval', ticket_ids: [] })
  } finally { await host.close() }
})

it('counts each category against the shared eight-query budget and never returns or logs an over-limit ninth read', async () => {
  let rounds = 0
  const host = deliveryHost({ async run(role, input) {
    if (role !== 'verifier') return { thread_id: 'writer', turn_id: 'one', output: { state: 'ready', summary: 'product' } }
    const data = JSON.parse(input)
    expect(data.execution_records?.length ?? 0).toBe(rounds * 4)
    const kind = [['attempts', 'sessions', 'plans', 'verification'], ['artifacts', 'inputs', 'peers', 'rework'], ['sessions']][rounds++]!
    return { thread_id: 'verifier', turn_id: String(rounds), output: { response: request(kind) } }
  } })
  try {
    const id = host.prepare().task.id
    host.effects.start(); await host.effects.idle()
    expect(rounds).toBe(3)
    expect(host.store.cluster.events.recent(id).filter(e => e.type === 'execution.records_read')).toHaveLength(8)
    expect(host.store.cluster.deliveries.get(id)?.receipts ?? []).toEqual([])
  } finally { await host.close() }
})

it('paginates redacted records, ignores another task and old meeting context, and keeps missing inputs unknown', async () => {
  const host = deliveryHost({ async run() { throw Error('never run') } })
  try {
    const { task, plan } = host.prepare(), { store } = host
    const id = task.ticket_ids[0]!, ticket = store.tickets.get(id)!
    const feedback = 'a'.repeat(4200) + 'password=private-value ' + '测'.repeat(5000) + ' last'
    ticket.assignments = [{ id: 'older', state: 'ended', createdAt: task.created_at, reworkFeedback: feedback },
      { id: 'newer', state: 'pending', createdAt: task.created_at, reworkFeedback: 'next' }]
    store.tickets.save(ticket)
    store.tickets.save({ ...ticket, id: 'other', cluster: { ...ticket.cluster!, taskGroupId: 'another-group' } })
    const read = (kind: string, options?: object) => readExecutionRecords(store, task.id, task.owner, request(kind, options))
    const page = read('rework', { detail: true })
    expect(page.next).toMatchObject({ offset: 0, text_offset: expect.any(Number) })
    let text = '', next: typeof page.next = { offset: 0 }
    while (next && next.offset === 0) {
      const slice = read('rework', { detail: true, ...next })
      text += (slice.items[0] as { json_fragment: string }).json_fragment
      next = slice.next
    }
    expect(JSON.parse(text).instruction).toBe(feedback.replace('private-value', '[REDACTED]'))
    expect(read('rework', { detail: true, ...next })).toMatchObject({ items: [{ instruction: 'next' }], next: null })
    expect(read('inputs', { step_id: 'build' }).items).toMatchObject([{ files: null }, { files: null }])
    store.cluster.plans.add({ ...plan!, id: 'new', revision: 2, previous_plan_id: plan!.id, hash: 'new-hash' })
    store.cluster.groups.save({ ...task, plan_id: 'new', memory_boundary: 2000, ticket_ids: [] })
    expect(read('rework').items).toEqual([])
    store.cluster.groups.save({ ...task, deleted_at: task.updated_at })
    expect(() => read('plans')).toThrow('权限')
  } finally { await host.close() }
})
