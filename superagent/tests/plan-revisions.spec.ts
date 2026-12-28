import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { decideDelivery, deliveryHost, deliveryIdentity as auth, deliveryRuntime } from './fixtures/task-delivery.ts'
import { Store } from '../src/app/store.ts'
import { digest } from '../src/cluster/engine.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import type { PlanStep } from '../src/cluster/model.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
const step = (id: string, depends_on: string[] = []): PlanStep =>
  ({ id, title: id, role: 'executor', depends_on, acceptance: '核对产品', write_paths: [] })
function prepare() {
  const calls: string[] = []
  const h = deliveryHost({ run: async (_, input) => {
    const id = JSON.parse(input).work_item.id
    calls.push(id)
    return { thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(), output: { state: 'ready', summary: id + '完成' } }
  } })
  cleanups.push(() => h.close())
  const start = h.prepare([step('A'), step('B'), step('C', ['A'])], undefined, ['native'], 3)
  const id = start.task.id, read = () => h.engine.taskGroup(id, 'local-owner')
  const queued = h.engine.requestTaskPlan(id, { expected_version: start.task.version, feedback: '只修改 A' }, auth())
  return { ...h, start, calls, queued, read, id }
}

it('keeps all original tickets and the active grant when revision generation fails', () => {
  const h = prepare()
  expect(h.queued.task.ticket_ids).toEqual(h.start.task.ticket_ids)
  expect(h.queued.grant).toEqual(h.start.grant)
  const job = h.queued.task.planning!.id
  h.engine.beginTaskPlanning(h.id, job)
  h.engine.failTaskPlanning(h.id, job, '生成失败')
  expect(h.read().task).toMatchObject({ stage: 'running', plan_id: h.start.plan!.id, planning: { state: 'failed' } })
  expect(h.read().grant).toEqual(h.start.grant)
})

type Host = ReturnType<typeof prepare>
function propose(h: Host, changes: Partial<PlanStep>[] = [{ id: 'A', acceptance: '改用新标准' }], extra: object = {}) {
  const job = h.queued.task.planning!.id
  h.engine.beginTaskPlanning(h.id, job)
  h.engine.finishTaskPlanning(h.id, job, {
    revision_request: { base_hash: h.start.plan!.hash, reason: '明确调整范围', links: [] },
    steps: changes, ...extra,
  }, { role: 'orchestrator', runtime: 'codex_app_server', thread_id: 'master', turn_id: job })
  return h.read()
}
function decision(d: ReturnType<Host['read']>) {
  return { expected_version: d.task.version, stage: 'plan' as const, decision: 'approve' as const,
    target_hash: d.pending_plan!.hash, execution_hash: d.pending_envelope!.hash }
}

it('keeps a paused full revision inert until an explicit resume of its zero-attempt tickets', async () => {
  const h = prepare()
  h.engine.pauseTaskExecution(h.id, { expected_version: h.queued.task.version }, auth())
  const d = propose(h, h.start.plan!.steps.map(s => ({ id: s.id, acceptance: '全量调整后核对' + s.id })))
  const approved = h.engine.approveTaskStage(h.id, decision(d), auth())
  h.effects.start()
  await h.effects.idle()
  expect(h.calls).toEqual([])
  expect(approved.task.paused).toBe(true)
  expect(h.read().work_items.map(item => item.attempts)).toEqual([0, 0, 0])
  expect(h.read().resume_check).toEqual({ ok: true })
  const key = auth(), request = { expected_version: h.read().task.version }
  h.engine.resumeTaskExecution(h.id, request, key)
  h.engine.resumeTaskExecution(h.id, request, key)
  await h.effects.idle()
  expect(h.calls.sort()).toEqual(['A', 'B', 'C'])
})

it('reviews new bindings for every unstarted step and launches once across a scheduler restart', async () => {
  const h = prepare()
  const { version, id, ...fields } = h.settings.agents().find(a => a.role === 'executor')!
  h.settings.saveAgent(id, { ...fields, expected_version: version, model: 'new-model' }, auth())
  const d = propose(h)
  const reviewed = h.engine.approveTaskStage(h.id, decision(d), auth())
  const calls: string[] = []
  const runtime = deliveryRuntime(h.store, { run: async (_, input, _schema, _signal, config) => {
    calls.push(JSON.parse(input).work_item.id + '/' + config!.agent.model)
    return { thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(), output: { state: 'ready', summary: 'ok' } }
  } })
  try {
    runtime.effects.start()
    await runtime.effects.idle()
    await runtime.effects.idle()
    expect(calls.sort()).toEqual(['A/new-model', 'B/new-model', 'C/new-model'])
    expect(d.pending_plan!.changes!.changed).toEqual(['A', 'B', 'C'])
    expect(d.pending_plan!.changes!.reason).toContain('B')
    expect(h.store.cluster.grants.get(h.start.grant!.id)?.revoked_at).toBeTruthy()
    expect(reviewed.task.ticket_ids.every(id => !h.start.task.ticket_ids.includes(id))).toBe(true)
    expect(h.read().task.stage).toBe('verifying')
  } finally { runtime.dispatcher.close(); await runtime.effects.drain() }
})

it('records refusal of a current pending launch without resurrecting a revoked grant', async () => {
  const h = prepare()
  h.store.cluster.grants.revoke(h.start.grant!.id, new Date().toISOString())
  h.effects.start()
  await h.effects.idle()
  expect(h.calls).toEqual([])
  expect(h.read().task.blocked_items).toEqual(expect.arrayContaining(['A', 'B'].map(step_id =>
    expect.objectContaining({ step_id, kind: 'preflight', diagnostic: expect.objectContaining({ code: 'execution_not_authorized' }) }))))
  expect(h.engine.taskResumeEligibility(h.id, 'local-owner')).toMatchObject({ ok: false })
})

it('switches A atomically, keeps B and gates C on the new A, with no duplicate dispatch', async () => {
  const h = prepare(), old = h.start.task.ticket_ids
  const d = propose(h)
  expect(d.task.ticket_ids).toEqual(old)
  expect(d.pending_plan!.changes).toMatchObject({ changed: ['A'], preserved: ['B', 'C'], downstream: ['C'] })
  expect(d.pending_plan!.steps.map(s => s.id)).toEqual(['A', 'B', 'C'])
  const identity = auth(), request = decision(d)
  const current = h.engine.approveTaskStage(h.id, request, identity)
  expect(current.task.ticket_ids).toEqual(expect.arrayContaining(old.slice(1)))
  expect(current.task.ticket_ids).not.toContain(old[0])
  expect(current.approvals).toHaveLength(4)
  expect(h.engine.approveTaskStage(h.id, request, identity)).toEqual(current)
  expect(() => h.engine.approveTaskStage(h.id, request, auth())).toThrow()
  expect(() => h.engine.authorizeTicketExecution(h.store.tickets.get(old[0]!)!)).toThrow()
  expect(h.store.tickets.get(old[2]!)!.assignments).toHaveLength(0)
  h.effects.start()
  await h.effects.idle()
  expect(h.calls.sort()).toEqual(['A', 'B', 'C'])
  expect(h.read().task.stage).toBe('verifying')
  decideDelivery(h, h.id)
  expect(h.read().task.stage, h.read().task.blocker).toBe('completed')
  expect(h.read().work_items.every(item => item.attempts === 1)).toBe(true)
  expect(h.read().delivery!.manifest!.artifact_ids).toHaveLength(3)
})

it.each(['reject', 'cancel', 'plan-only'] as const)('keeps the original authorization on %s', mode => {
  const h = prepare(), d = propose(h)
  const { execution_hash: _, ...request } = decision(d)
  if (mode === 'cancel') h.engine.cancelRevision(h.id, { expected_version: d.task.version }, auth())
  else h.engine.approveTaskStage(h.id, { ...request, decision: mode === 'reject' ? 'reject' : 'approve' }, auth())
  expect(h.read().grant).toEqual(h.start.grant)
  expect(h.read().task.ticket_ids).toEqual(h.start.task.ticket_ids)
  expect(h.read().task.pending_revision?.stage).toBe(mode === 'plan-only' ? 'execution' : undefined)
  expect(() => h.engine.approveTaskStage(h.id, decision(d), auth())).toThrow()
})

it('blocks stale member/scope or paused confirmation and never unpauses on rejection', () => {
  const h = prepare(), d = propose(h)
  const { version, id, ...fields } = h.settings.agents().find(a => a.role === 'executor')!
  h.settings.saveAgent(id, { ...fields, expected_version: version, model: 'changed' }, auth())
  expect(() => h.engine.approveTaskStage(h.id, decision(d), auth())).toThrow('成员')
  h.engine.pauseTaskExecution(h.id, { expected_version: d.task.version }, auth())
  expect(() => h.engine.approveTaskStage(h.id, decision(d), auth())).toThrow('暂停')
  h.engine.cancelRevision(h.id, { expected_version: h.read().task.version }, auth())
  expect(h.read().task.paused).toBe(true)
  expect(h.read().approvals).toHaveLength(2)
})

it('keeps title-only changes and rejects stale, dangling and cyclic deltas', () => {
  const h = prepare(), d = propose(h, [{ id: 'A', title: '换显示名' }])
  expect(d.pending_plan!.changes?.changed).toEqual([])
  expect(d.pending_plan!.inherited_tickets?.A).toBe(h.start.task.ticket_ids[0])
  const invalid = prepare()
  expect(() => propose(invalid, [{ id: 'A', depends_on: ['C'] }])).toThrow('循环')
  expect(() => propose(prepare(), [{ id: 'A', depends_on: ['X'] }])).toThrow('依赖')
  expect(() => propose(prepare(), [], { revision_request: { base_hash: h.start.plan!.hash, reason: '跨任务', links: [] } })).toThrow('基准')
})

it.each([false, true])('retains every executed ticket for business-only wording changes (actions=%s)', async explicit => {
  const h = prepare()
  h.effects.start()
  await h.effects.idle()
  const d = propose(h, [], {
    goal: '调整交付目标', constraints: ['调整描述'], approach: '补充技术说明', deliverables: ['澄清交付范围'],
    revision_request: { base_hash: h.start.plan!.hash, reason: '只改文字', links: [], ...(explicit ? { actions: [] } : {}) },
  })
  expect(d.pending_plan!.changes).toMatchObject({ changed: [], downstream: [], preserved: ['A', 'B', 'C'] })
  const before = h.calls.slice()
  const applied = h.engine.approveTaskStage(h.id, decision(d), auth())
  await h.effects.idle()
  expect(applied.task.ticket_ids).toEqual(h.start.task.ticket_ids)
  expect(h.calls).toEqual(before)
})

it('does not present stopped work as preserved while silently scheduling replacement tickets', async () => {
  const h = prepare()
  h.engine.stopTaskGroup(h.id, { expected_version: h.read().task.version }, auth())
  h.effects.start()
  await h.effects.idle()
  const stopped = h.read()
  expect(stopped.task.stage).toBe('cancelled')
  const request = { base_hash: stopped.plan!.hash, links: [], reason: '重审停止后的工作' }
  expect(() => h.engine.saveTaskPlan(h.id, { expected_version: stopped.task.version, steps: [],
    revision_request: { ...request, actions: [] } }, auth())).toThrow('没有可沿用的执行结果')
  const proposal = h.engine.saveTaskPlan(h.id, { expected_version: stopped.task.version, steps: stopped.plan!.steps,
    revision_request: request }, auth())
  expect(proposal.pending_plan!.changes).toMatchObject({ changed: ['A', 'B', 'C'], preserved: [] })
  expect(proposal.task.ticket_ids).toEqual(stopped.task.ticket_ids)
  expect(h.calls).toEqual([])
})

// The dispatcher evidence reader is covered by handoff-history.spec. Simulate
// its two independent findings, keeping cancellation, approval and dispatch real.
async function cancelledEditors(session: 'new' | 'resume' | 'prefer_resume' = 'new', proofCount = 2) {
  const run = vi.fn<Reasoner['run']>(async (_, input, _schema, _signal, _config, session) => {
    const thread_id = 'new-' + JSON.parse(input).work_item.id, turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    return { thread_id, turn_id, output: { state: 'ready', summary: '已按新授权核对' } }
  })
  const h = deliveryHost({ run })
  cleanups.push(() => h.close())
  const ids = ['engine', 'weekly']
  const start = h.prepare(ids.map(id => step(id)), undefined, ['native'], 2), id = start.task.id
  const read = () => h.engine.taskGroup(id, start.task.owner)
  const proofs = new Map<string, { evidence: string; pending: number; unknown: number }>()
  for (const [index, key] of start.task.ticket_ids.entries()) {
    const ticket = h.store.tickets.get(key)!, first = ticket.assignments[0]!, at = first.createdAt
    const thread = 'old-' + ticket.cluster!.stepId
    const native = { runtime: 'codex_app_server' as const, configuration_hash: digest(start.envelope!.bindings![index]!.configuration) }
    const report = { state: 'blocked' as const, summary: '文件交接待核实', at }
    ticket.assignments = [
      { ...first, state: 'ended', startedAt: at, endedAt: at, endedReason: 'retried', report,
        native: { ...native, state: 'stopped', thread_id: thread, turn_id: 'first' } },
      { id: crypto.randomUUID(), state: 'running', createdAt: at, startedAt: at, report, resumeThreadId: thread,
        native: { ...native, state: 'interrupted', resumption: 'unconfirmed' } },
    ]
    h.store.tickets.save(ticket)
    if (index < proofCount) proofs.set(key, { evidence: digest(key), pending: 1 + index, unknown: 4 + index })
  }
  h.engine.stopTaskGroup(id, { expected_version: start.task.version }, auth())
  h.effects.start()
  await h.effects.idle()
  const stopped = read()
  expect(stopped.task.stage).toBe('cancelled')
  expect(stopped.grant?.revoked_at).toBeTruthy()
  expect(run).not.toHaveBeenCalled()
  const inspect: NonNullable<typeof h.dispatcher.policy.reviewCancelledHandoff> = (ticket, envelope) =>
    envelope.id === stopped.envelope!.id ? proofs.get(ticket.id) : undefined
  h.dispatcher.policy.reviewCancelledHandoff = inspect
  const proposal = h.engine.saveTaskPlan(id, { expected_version: stopped.task.version, steps: [],
    revision_request: { base_hash: stopped.plan!.hash, links: [], reason: '按新授权逐项核查',
      actions: ids.map(step_id => ({ step_id, action: 'modify' as const, session })) } }, auth())
  return { ...h, run, id, read, stopped, proposal, inspect, proofs }
}

it('binds cancelled handoffs to a separate owner acknowledgement across SQLite reopen and starts only fresh tickets', async () => {
  const h = await cancelledEditors(), { id, stopped, proposal } = h
  const tickets = stopped.task.ticket_ids.map(key => h.store.tickets.get(key)!)
  expect(proposal.pending_plan!.restart_review).toEqual(tickets.map(t => ({ step_id: t.cluster!.stepId, ...h.proofs.get(t.id) })))
  const request = decision(proposal)
  expect(() => h.engine.approveTaskStage(id, request, auth())).toThrow(expect.objectContaining({ code: 'restart_review_required' }))
  expect(h.read()).toMatchObject({ task: proposal.task, grant: stopped.grant, approvals: stopped.approvals })
  expect(h.run).not.toHaveBeenCalled()
  h.dispatcher.close()
  await h.effects.drain()
  const store = new Store(h.filename), next = deliveryRuntime(store, { run: h.run })
  try {
    next.dispatcher.policy.reviewCancelledHandoff = h.inspect
    next.dispatcher.recover()
    next.effects.start()
    await next.effects.idle()
    const reopened = next.engine.taskGroup(id, stopped.task.owner)
    expect(reopened.pending_plan).toEqual(proposal.pending_plan)
    expect(h.run).not.toHaveBeenCalled()
    const approved = { ...request, acknowledged_restart: true as const }, identity = auth()
    const active = next.engine.approveTaskStage(id, approved, identity)
    expect(next.engine.approveTaskStage(id, approved, identity)).toEqual(active)
    expect(active.approvals).toHaveLength(stopped.approvals.length + 2)
    expect(active.approvals.at(-1)).toMatchObject({ stage: 'execution', acknowledged_restart: true })
    expect(active.grant!.id).not.toBe(stopped.grant!.id)
    expect(active.grant!.revoked_at).toBeUndefined()
    await next.effects.idle()
    expect(h.run).toHaveBeenCalledTimes(tickets.length)
    for (const [, body, , , , session] of h.run.mock.calls) {
      const { work_item, worker_authorization } = JSON.parse(body)
      expect(session!.resumed_thread).toBeUndefined()
      expect(worker_authorization.grant_id).toBe(active.grant!.id)
      const key = active.work_items.find(item => item.step_id === work_item.id)!.id
      expect(worker_authorization.ticket_id).toBe(key)
      expect(stopped.task.ticket_ids).not.toContain(key)
      expect(store.tickets.get(key)!.assignments).toMatchObject([{ native: { state: 'completed', session_action: 'new' } }])
    }
    expect(store.cluster.grants.get(stopped.grant!.id)).toEqual(stopped.grant)
    for (const ticket of tickets) {
      expect(store.tickets.get(ticket.id)).toEqual(ticket)
      expect(() => next.engine.authorizeTicketExecution(ticket)).toThrow()
    }
  } finally { next.dispatcher.close(); await next.effects.drain(); store.close() }
})

it('requires the restart decision when authorizing execution even after separate plan approval', async () => {
  const h = await cancelledEditors()
  const { execution_hash, ...plan } = decision(h.proposal)
  const approved = h.engine.approveTaskStage(h.id, plan, auth())
  expect(approved.task.pending_revision?.stage).toBe('execution')
  expect(approved.grant).toEqual(h.stopped.grant)
  const execution = { expected_version: approved.task.version, stage: 'execution' as const, decision: 'approve' as const,
    target_hash: execution_hash }
  expect(() => h.engine.approveTaskStage(h.id, execution, auth())).toThrow(expect.objectContaining({ code: 'restart_review_required' }))
  const rejected = h.engine.approveTaskStage(h.id, { ...execution, decision: 'reject' }, auth())
  await h.effects.idle()
  expect(rejected.task.pending_revision).toBeUndefined()
  expect(rejected.task.stage).toBe('cancelled')
  expect(rejected.grant).toEqual(h.stopped.grant)
  expect(h.run).not.toHaveBeenCalled()
})

it.each(['changed', 'lost', 'partial', 'missing', 'resume', 'prefer_resume'] as const)(
  'rolls back the entire cancelled revision when one restart is unsafe (%s)', async mode => {
    const h = await cancelledEditors(mode === 'resume' || mode === 'prefer_resume' ? mode : 'new',
      mode === 'partial' ? 1 : mode === 'missing' ? 0 : 2)
    const { proposal, stopped } = h
    const key = stopped.task.ticket_ids[1]!
    if (mode === 'lost') h.proofs.delete(key)
    if (mode === 'changed') h.proofs.set(key, { ...h.proofs.get(key)!, evidence: digest('other receipt') })
    const request = decision(proposal)
    if (mode === 'resume' || mode === 'prefer_resume' || mode === 'missing') {
      expect(proposal.pending_plan!.restart_review).toBeUndefined()
      expect(() => h.engine.approveTaskStage(h.id, request, auth())).toThrow(expect.objectContaining({
        code: 'previous_running', message: expect.stringMatching(/engine.*weekly/),
      }))
    } else expect(proposal.pending_plan!.restart_review).toHaveLength(mode === 'partial' ? 1 : 2)
    expect(() => h.engine.approveTaskStage(h.id, { ...request, acknowledged_restart: true }, auth()))
      .toThrow(expect.objectContaining({ code: mode === 'partial' ? 'previous_running' : 'target_conflict' }))
    await h.effects.idle()
    expect(h.read()).toMatchObject({ task: proposal.task, approvals: stopped.approvals, grant: stopped.grant })
    expect(h.run).not.toHaveBeenCalled()
  })

it.each(['assignment', 'dependency', 'goal'])('uses one approval and a full version for a change of %s', mode => {
  const h = prepare()
  const d = mode === 'goal' ? propose(h, [], { goal: '新目标' }) : mode === 'assignment' ?
    propose(h, [{ id: 'A', agent_id: 'analyst', role: 'analyst' }]) : propose(h, [{ id: 'C', depends_on: ['B'] }])
  expect(d.pending_plan!.changes!.changed).toEqual(mode === 'goal' ? [] : [mode === 'assignment' ? 'A' : 'C'])
  const active = h.engine.approveTaskStage(h.id, decision(d), auth())
  expect(active.task.title).toBe(h.start.task.title)
  expect(active.plan).toMatchObject({ revision: 2, previous_plan_id: h.start.plan!.id })
  expect(active.approvals).toHaveLength(4)
  expect(active.task.ticket_ids).toHaveLength(3)
})

it('preserves the budget across splits and maps both new tickets back to their recovery source', () => {
  const h = prepare()
  const old = h.start.task.ticket_ids[0]!, hash = h.start.plan!.hash
  const group = h.read().task
  group.automation = { [hash]: { reworks: 2, recoveries: { [old]: 2 } } }
  h.store.cluster.groups.save(group)
  const d = propose(h, [step('D'), step('E'), { id: 'C', depends_on: ['D', 'E'] }], {
    revision_request: { base_hash: hash, reason: '拆分 A', links: [{ from: ['A'], to: ['D', 'E'] }] } })
  const active = h.engine.approveTaskStage(h.id, decision(d), auth())
  expect(active.plan!.steps.map(s => s.id)).toEqual(['B', 'C', 'D', 'E'])
  expect(active.task.automation![active.plan!.hash]).toEqual(group.automation[hash])
  for (const item of active.work_items.filter(t => ['D', 'E'].includes(t.step_id!)))
    expect(active.task.recovery_sources![item.id]).toContain(old)
})


it.each(['untouched', 'replaced', 'summary'])('reconciles a downstream consumer using the registered handoff (%s)', async mode => {
  const calls: string[] = []
  const h = deliveryHost({ async run(_, input, _schema, _signal, _config, session) {
    const id = session!.resumed_thread ?? JSON.parse(input).work_item.id
    const again = calls.includes(id)
    calls.push(id)
    session!.event('session.started', { thread_id: id })
    if (id === 'build' && (!again || mode === 'replaced')) writeFileSync(join(session!.directory, 'app.txt'), again ? 'new' : 'old')
    return { thread_id: id, turn_id: crypto.randomUUID(), output: { state: 'ready',
      summary: again && mode === 'summary' ? 'revised report' : 'same result',
      delivery: { files: id === 'build' ? [{ path: 'app.txt', name: 'app.txt' }] : [], checks: [] } } }
  } })
  cleanups.push(() => h.close())
  const d = h.prepare([{ ...step('build'), output_files: ['app.txt'], write_paths: ['app.txt'] },
    { ...step('use', ['build']), input_files: [{ path: 'app.txt', from_step: 'build' }], output_files: [] }])
  const read = () => h.engine.taskGroup(d.task.id, 'local-owner')
  h.effects.start()
  await h.effects.idle()
  decideDelivery(h, d.task.id)
  expect(read().task.stage, read().task.blocker).toBe('completed')
  const proposed = h.engine.saveTaskPlan(d.task.id, { expected_version: read().task.version,
    revision_request: { base_hash: d.plan!.hash, links: [], reason: 'new producer check' },
    steps: [{ id: 'build', acceptance: '核对并确认文件' }] }, auth())
  const active = h.engine.approveTaskStage(d.task.id, decision(proposed), auth())
  expect(active.task.ticket_ids).toContain(d.task.ticket_ids[1])
  await h.effects.idle()
  decideDelivery(h, d.task.id)
  expect(read().task.stage, read().task.blocker).toBe('completed')
  expect(calls).toEqual(['build', 'use', 'build'])
  expect(read().work_items.find(w => w.step_id === 'use')!.attempts).toBe(1)
  expect(read().events.find(e => e.type === 'revision.inputs_checked')?.data).toMatchObject({
    step_id: 'use', retained: true, status: mode === 'untouched' ? 'unchanged' : 'changed',
    previous_inputs: [expect.any(String)], inputs: [expect.any(String)],
  })
}, 15000)
