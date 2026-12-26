import { afterEach, expect, it } from 'vitest'
import { deliveryHost, deliveryIdentity as user } from './fixtures/task-delivery.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import type { PlanStep } from '../src/cluster/model.ts'

const clean: (() => Promise<void>)[] = []
afterEach(async () => { for (const f of clean.splice(0)) await f() })
const build: PlanStep = { id: 'build', title: '制作', acceptance: '制作记录', role: 'executor', depends_on: [], write_paths: [] }
const reply = (output: unknown, thread_id = 'master') => ({ output, thread_id, turn_id: crypto.randomUUID() })

it.each(['resume','new','prefer_resume'] as const)('keeps strict requests and sends approved upstream input on a fresh repair (%s)', async session => {
  const bodies: any[] = []
  const h = deliveryHost({ async run(_, input, _schema, _signal, _config, native) {
    const ctx = JSON.parse(input), key = ctx.work_item?.id ?? native!.resumed_thread
    native!.submission?.('starting')
    if (ctx.rework_feedback) {
      bodies.push(ctx)
      if (native!.resumed_thread) throw new NativeSessionUnavailable(native!.resumed_thread)
    }
    const id = ctx.rework_feedback ? 'new' : key
    native!.event('session.started', { thread_id: id })
    return reply({ state: 'ready', summary: key === 'build' ? 'approved-upstream-contract' : 'result' }, id)
  } })
  clean.push(() => h.close())
  const start = h.prepare([build, { ...build, id: 'target', depends_on: ['build'] }])
  h.effects.start(); await h.effects.idle()
  h.engine.reworkSteps(start.task.id, [{ step_id: 'target', instruction: 'recheck', session }], user())
  await h.effects.idle()
  const t = h.store.tickets.get(start.task.ticket_ids[1]!)!
  expect(bodies).toHaveLength(session === 'prefer_resume' ? 2 : 1)
  expect(t.assignments).toHaveLength(2)
  if (session === 'resume') {
    expect(t.assignments.at(-1)?.native?.resumption).toBe('unconfirmed')
    expect(t.ended).toBeUndefined()
    expect(bodies[0].dependencies).toBeUndefined()
  } else {
    expect(t.assignments.at(-1)?.native?.thread_id).toBe('new')
    expect(bodies.at(-1).dependencies[0].report.summary).toBe('approved-upstream-contract')
    expect(t.assignments.at(-1)?.input_reports?.[0]?.ticket_id).toBe(start.task.ticket_ids[0])
  }
})

function fixture(behavior: (ctx: any, index: number) => any, gate = false, delayed = false) {
  const calls: any[] = [], work: string[] = []
  const h = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    const ctx = JSON.parse(input), id = ctx.work_item?.id ?? session!.resumed_thread
    work.push(id)
    const thread = session!.resumed_thread ?? (work.indexOf(id) === work.length - 1 ? id : id + '-new')
    session!.event('session.started', { thread_id: thread })
    if (role !== 'verifier') return reply({ state: 'ready', summary: 'done ' + work.length }, thread)
    const f = ctx.delivery_candidates[0]
    const pass = !!ctx.rework_feedback
    return reply({ state: 'ready', summary: 'review', delivery: { files: [],
      checks: [{ artifact_id: f.id, sha256: f.sha256, status: 'passed', method: 'run', evidence: 'ok' }],
      scenarios: [{ item_id: 'test', artifact_ids: [f.id], status: pass ? 'passed' : 'failed',
        environment: 'real', cases: 1, input: '1', expected: '1', actual: pass ? '1' : '0',
        method: 'run', reproduce: 'run', untested: 'none', ...(pass && { resolution: '复验修正' }) }] } }, thread)
  } })
  const master: Reasoner = { async run(_, input) {
    const ctx = JSON.parse(input)
    calls.push(ctx)
    return reply({ response: { reply: 'result', ...(ctx.purpose === 'task_message' ? { forward: null } : { questions: [] }),
      ...await behavior(ctx, calls.length) } })
  } }
  let orchestrator: Orchestrator
  const attach = () => orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  if (!delayed) attach()
  clean.push(async () => { orchestrator?.close(); await h.close() })
  const start = h.prepare(!gate ? [build] : [build,
    { ...build, id: 'verify', role: 'verifier', depends_on: ['build'], acceptance_items: [{ id: 'test', outcome: 'test' }] },
    { ...build, id: 'docs', depends_on: ['verify'], requires_acceptance: ['test'] }])
  const id = start.task.id
  const read = () => h.engine.taskGroup(id, 'local-owner')
  const propose = () => h.engine.saveTaskPlan(id, { expected_version: read().task.version,
    steps: [{ ...build, title: '新版制作' }], revision_request: { base_hash: start.plan!.hash, reason: '修改标题', links: [] } }, user())
  const cancel = () => h.engine.cancelRevision(id, { expected_version: read().task.version }, user())
  return { ...h, calls, work, id, read, attach, propose, cancel, get master() { return orchestrator } }
}

it.each(['cancel','reject','failed','restart','cancelled while deciding'])('reconciles a missing decision once after %s', async kind => {
  const h = fixture((_, index) => {
    if (kind === 'cancelled while deciding' && index === 1) { h.propose(); h.cancel() }
    return { control: 'deliver' }
  }, false, kind === 'restart')
  if (kind === 'failed') {
    const queued = h.engine.requestTaskPlan(h.id, { expected_version: h.read().task.version, feedback: '改标题' }, user())
    h.engine.beginTaskPlanning(h.id, queued.task.planning!.id)
  } else if (kind !== 'cancelled while deciding') h.propose()
  h.effects.start()
  await h.effects.idle()
  if (kind !== 'cancelled while deciding') {
    expect(h.calls).toHaveLength(0)
    const current = h.read()
    expect(current.task.stage).toBe('verifying')
    if (kind === 'failed') h.engine.failTaskPlanning(h.id, current.task.planning!.id, '测试失败')
    else if (kind === 'reject') h.engine.approveTaskStage(h.id, { stage: 'plan', decision: 'reject',
      expected_version: current.task.version, target_hash: current.pending_plan!.hash }, user())
    else h.cancel()
    if (kind === 'restart') h.attach()
  }
  h.master.recover(); h.master.recover()
  await h.effects.idle()
  h.master.recover()
  await h.effects.idle()
  const d = h.read()
  expect(d.task.stage, d.task.blocker).toBe('completed')
  expect(h.work).toEqual(['build'])
  expect(h.calls).toHaveLength(kind === 'cancelled while deciding' ? 2 : 1)
  expect(d.events.filter(e => e.type === 'delivery.completed')).toHaveLength(1)
})

it('expires only the matching stale proposal after rollback and rechecks the completed base', async () => {
  const h = fixture(() => ({ control: 'deliver' }))
  const draft = h.engine.saveTaskPlan(h.id, { expected_version: h.read().task.version,
    steps: [{ ...build, acceptance: 'changed' }],
    revision_request: { base_hash: h.read().plan!.hash, reason: 'modify', links: [] } }, user())
  h.effects.start(); await h.effects.idle()
  const approve = (target_hash: string) => h.engine.approveTaskStage(h.id, { stage: 'plan',
    decision: 'approve', target_hash, expected_version: draft.task.version, execution_hash: draft.pending_envelope!.hash }, user())
  expect(() => approve(draft.plan!.hash)).toThrow()
  expect(h.read().task.pending_revision?.plan_id).toBe(draft.pending_plan!.id)
  expect(() => approve(draft.pending_plan!.hash)).toThrow('输入')
  h.master.recover()
  await h.effects.idle()
  expect(h.calls).toHaveLength(1)
  expect(h.read().task.stage).toBe('completed')
  expect(h.read().task.plan_id).toBe(draft.plan!.id)
  expect(h.read().approvals).toHaveLength(2)
  expect(h.read().events.some(e => e.type === 'revision.expired')).toBe(true)
})

it('respects a persisted controller wait across a discarded proposal and restart', async () => {
  const h = fixture(() => ({ control: null }))
  h.effects.start(); await h.effects.idle()
  h.propose(); h.cancel(); h.master.recover()
  await h.effects.idle()
  expect(h.calls).toHaveLength(1)
  expect(h.read().task.blocker).toContain('等待用户')
})

it.each(['new', 'resume', 'prefer_resume'])('offers the same targeted repair after the user answers, session=%s', async session => {
  const h = fixture(ctx => ctx.purpose === 'task_message' ? { control: 'rework_steps',
    targets: [{ step_id: 'build', instruction: 'fix', session }, { step_id: 'verify', instruction: 'recheck' }] }
    : { control: ctx.stage === 'verifying' ? 'deliver' : null }, true)
  h.effects.start(); await h.effects.idle()
  expect(h.read().task.stage).toBe('waiting_input')
  h.master.message(h.id, { text: '同意返工和复验' }, user())
  await h.effects.idle()
  for (const ctx of h.calls.slice(0, 2)) {
    expect(ctx.available_controls).toEqual(expect.arrayContaining(['rework_steps','dispatch_verification']))
    expect(ctx.rework_step_ids).toEqual(['build','verify'])
  }
  const d = h.read(), t = h.store.tickets.get(d.task.ticket_ids[0]!)!
  expect(h.work, JSON.stringify(d.events.slice(-3))).toEqual(['build','verify','build','verify','docs'])
  expect(t.assignments.at(-1)?.reworkSession).toBe(session)
  expect(t.assignments.at(-1)?.native?.thread_id).toBe(session === 'new' ? 'build-new' : 'build')
  expect(d.task.automation?.[d.plan!.hash]?.reworks).toBe(1)
  expect(d.task.stage).toBe('completed')
})
