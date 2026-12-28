import { afterEach, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deliveryHost, deliveryIdentity as auth } from './fixtures/task-delivery.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import { replayProof } from '../src/cluster/branch-scheduling.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })
const step = (id: string, depends_on: string[] = []): PlanStep => ({
  id, role: 'executor', title: id, depends_on, acceptance: '保留原断言，复测失败参数', write_paths: [id],
})
const pair = [{ step_id: 'practice', instruction: '修复发题逻辑' }, { step_id: 'integration', instruction: '用新版验证原失败案例' }]
async function sample(mode: 'auto' | 'manual' | 'disconnect' | 'pending' | 'partial' | 'missing' | 'submitted' | 'wrong-thread' | 'quoted' | 'denied' = 'manual') {
  const calls: { id: string; prior?: string; input: any }[] = []
  const notices: any[] = []
  const run: Reasoner['run'] = async (_, raw, _schema, _signal, _config, session) => {
    // A confirmed thread can receive a delta without the unchanged step.
    const input = JSON.parse(raw), id = input.work_item?.id ?? session!.resumed_thread!.replace(/-worker$/, '')
    const second = calls.some(c => c.id === id)
    calls.push({ id, prior: session!.resumed_thread, input })
    if (id === 'integration' && session!.resumed_thread && (mode === 'missing' || mode === 'submitted')) {
      session!.submission?.('starting')
      if (mode === 'submitted') session!.submission?.('sending')
      throw new NativeSessionUnavailable(session!.resumed_thread)
    }
    const turn_id = crypto.randomUUID()
    const thread_id = session!.resumed_thread ?? id + (second && mode !== 'wrong-thread' ? '-fresh' : '-worker')
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    session!.submission?.('accepted')
    if (mode === 'auto' && id === 'practice') {
      writeFileSync(join(session!.directory, 'practice'), second ? 'fixed' : 'initial')
      return { thread_id, turn_id, output: { state: 'ready', summary: second ? '已修改' : '初稿',
        delivery: { files: [{ path: 'practice', name: 'practice' }], checks: [] } } }
    }
    if (id === 'integration' && !second) {
      const count = mode === 'auto' ? 155 : 1
      for (let n = 0; n < count; n++) {
        const item = { type: 'commandExecution', id: 'check-'+n }
        const meta = { threadId: thread_id, turnId: turn_id }
        session!.event('item/started', { ...meta, item: { ...item, status: 'inProgress' } })
        if (mode !== 'pending') session!.event('item/completed', { ...meta, item: { ...item, status: n < 11 ? 'failed' : 'completed', exitCode: n < 11 ? 1 : 0 } })
      }
      if (mode === 'disconnect') throw new Error('network disconnected')
      if (mode === 'denied') session!.event('permission.rejected', { itemId: 'check-0' })
      const summary = mode === 'quoted' ? '登录权限模块用例失败，预期 1，实际 0' : '第 138 项不通过，预期 1，实际 0'
      return { thread_id, turn_id, output: { state: 'blocked', summary } }
    }
    return { thread_id, turn_id, output: { state: 'ready', summary: id + (second ? ' 已修改' : ' 初稿') } }
  }
  const h = deliveryHost({ run })
  const master: Reasoner = { run: async (_, raw) => {
    const ctx = JSON.parse(raw)
    const manage = ctx.purpose === 'master_communication' && ctx.stage === 'waiting_input'
    if (manage) notices.push(ctx)
    return { thread_id: 'master', turn_id: crypto.randomUUID(), output: { reply: '核实回归', questions: [],
      ...(manage && mode === 'auto' && ctx.available_controls.includes('rework_steps')
        ? { control: 'rework_steps', targets: pair } : {}) } }
  } }
  const controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  cleanup.push(async () => { controller.close(); await h.close() })
  const practice = step('practice'), integration = step('integration', ['practice'])
  if (mode === 'auto') {
    practice.output_files = ['practice']
    integration.input_files = [{ path: 'practice', from_step: 'practice' }]
  }
  const start = h.prepare([practice, step('unrelated'), integration, step('after', ['integration'])])
  const id = start.task.id, read = () => h.engine.taskGroup(id, start.task.owner)
  h.effects.start()
  await h.effects.idle()
  const source = () => h.store.tickets.get(start.task.ticket_ids[2]!)!
  const original = source().assignments[0]!
  if (mode === 'partial') {
    const ticket = source()
    ticket.assignments[0]!.native!.diagnostic!.partial = true
    h.store.tickets.save(ticket)
  }
  const options = () => h.engine.decisionOptions(id, start.task.owner)
  return { ...h, id, calls, notices, start, read, source, original, options }
}

it('routes a completed 155-command defect report to its producer, then rechecks the new handoff exactly once', async () => {
  const h = await sample('auto')
  const old = h.original
  expect(h.dispatcher.recovery(old.id)).toMatchObject({ side_effects: 'external_or_unknown', audit: { unknown: 155, pending: 0 } })
  expect(h.notices[0]?.available_controls).toContain('rework_steps')
  expect(h.notices[0]?.source_status).toBe('worker_report')
  expect(h.notices[0]?.recovery).toBeUndefined()
  expect(h.notices[0]?.available_controls).not.toContain('resume_stalled')
  expect(h.notices[0].steps.find((s: any) => s.step_id === 'practice').write_paths).toEqual(['practice'])
  expect(h.calls.map(c => c.id), h.read().task.blocker).toEqual(['practice', 'unrelated', 'integration', 'practice', 'integration', 'after'])
  const check = h.calls[4]!
  expect(check.prior).toBe('integration-worker')
  expect(check.input.dependencies[0].report.summary).toContain('已修改')
  expect(check.input.prior_blocker).toContain('预期 1')
  const current = h.source().assignments.at(-1)!
  const [originalFile] = h.calls[2]!.input.delivery_candidates
  const [updatedFile] = check.input.delivery_candidates
  expect(updatedFile.sha256).not.toBe(originalFile.sha256)
  expect(current.input_artifact_ids).toEqual([updatedFile.id])
  expect(current.input_reports?.[0]?.assignment_id).toBe(check.input.dependencies[0].assignment_id)
  expect(old.report?.state).toBe('blocked')
  expect(h.source().assignments.at(-1)?.report?.state).toBe('ready')
  expect(h.read().task.automation?.[h.start.plan!.hash]?.reworks).toBe(1)
  expect(replayProof(h.source(), key => h.dispatcher.recovery(key), 0)).toBeUndefined()
}, 15000)

it('keeps partial file observation out of the retry path and only dispatches the specified repairs once', async () => {
  const h = await sample('partial')
  expect(h.options().rework).toEqual(expect.arrayContaining(['practice', 'integration']))
  expect(h.engine.canAutoResumeStalled(h.id, [h.source().id], h.start.task.owner)).toBe(false)
  const identity = auth()
  h.engine.reworkSteps(h.id, pair, identity)
  h.engine.reworkSteps(h.id, pair, identity)
  await h.effects.idle()
  expect(h.calls.filter(c => c.id === 'integration'), h.read().task.blocker).toHaveLength(2)
  expect(h.calls.filter(c => c.id === 'unrelated')).toHaveLength(1)
})

it('does not mistake words in a defect report for a runtime refusal', async () => {
  const h = await sample('quoted')
  expect(h.options().rework).toContain('integration')
  expect(h.engine.canAutoResumeStalled(h.id, [h.source().id], h.start.task.owner)).toBe(false)
})

it.each(['pending', 'disconnect', 'denied'] as const)('keeps %s out of the business report path', async mode => {
  const h = await sample(mode)
  expect(h.options().rework).toEqual([])
  expect(() => h.engine.reworkSteps(h.id, pair, auth())).toThrow()
})

it('accepts prior host reports and rechecks the stored turn before dispatch', async () => {
  const h = await sample()
  const key = 'native-recovery:' + h.original.id
  const old = h.dispatcher.recovery(h.original.id)!
  delete old.worker_report
  h.store.set(key, old)
  expect(h.options().rework).toContain('integration')
  const t = h.source()
  t.assignments[0]!.native!.exit_unknown = true
  h.store.tickets.save(t)
  expect(() => h.engine.reworkSteps(h.id, pair, auth())).toThrow()
  expect(h.source().assignments).toHaveLength(1)
})

async function revise(h: Awaited<ReturnType<typeof sample>>, session: 'new' | 'prefer_resume' | 'resume') {
  const job = h.engine.requestTaskPlan(h.id, { expected_version: h.read().task.version, feedback: '修订集成' }, auth()).task.planning!.id
  h.engine.beginTaskPlanning(h.id, job)
  h.engine.finishTaskPlanning(h.id, job, { revision_request: { base_hash: h.start.plan!.hash, reason: '新版交接',
    actions: [{ step_id: 'integration', action: 'modify', session }], links: [] },
    steps: [{ id: 'integration', acceptance: '仅验证修复版' }] },
  { role: 'orchestrator', runtime: 'codex_app_server', thread_id: 'master', turn_id: job })
  const d = h.read()
  expect(d.pending_plan!.restart_review).toBeUndefined()
  const request = { stage: 'plan' as const, decision: 'approve' as const, target_hash: d.pending_plan!.hash,
    expected_version: d.task.version, execution_hash: d.pending_envelope!.hash }
  const current = h.engine.approveTaskStage(h.id, request, auth())
  await h.effects.idle()
  return h.store.tickets.get(current.task.ticket_ids.find(id => h.store.tickets.get(id)?.cluster?.stepId === 'integration')!)!
}

it.each(['new', 'prefer_resume', 'resume'] as const)('applies an ordinary approved revision after a returned block (%s)', async session => {
  const h = await sample('partial')
  const next = await revise(h, session)
  expect(next.assignments[0]?.native, h.read().task.blocker).toMatchObject({
    state: 'completed', thread_id: session === 'new' ? 'integration-fresh' : 'integration-worker',
    resumption: session === 'new' ? 'fresh' : 'confirmed',
  })
  expect(next.assignments[0]?.report?.state).toBe('ready')
  expect(h.calls.at(-1)?.id).toBe('after')
  expect(h.calls.filter(c => c.id === 'integration').map(c => c.prior)).toEqual([undefined, session === 'new' ? undefined : 'integration-worker'])
  expect(h.read().plan!.revision).toBe(2)
  expect(h.source().assignments[0]!.report?.state).toBe('blocked')
})

it('rejects the old thread when the approved revision requires a new one', async () => {
  const h = await sample('wrong-thread')
  const next = await revise(h, 'new')
  expect(next.assignments[0]?.native?.state).toBe('interrupted')
  expect(h.calls.some(c => c.id === 'after')).toBe(false)
})

it.each(['missing', 'strict', 'submitted', 'revision'] as const)('checks the new submission before replacing a missing session (%s)', async mode => {
  const h = await sample(mode === 'submitted' ? 'submitted' : 'missing')
  if (mode === 'revision') await revise(h, 'prefer_resume')
  else {
    h.engine.reworkSteps(h.id, [{ ...pair[1]!, session: mode === 'strict' ? 'resume' : 'prefer_resume' }], auth())
    await h.effects.idle()
  }
  const switched = mode === 'missing' || mode === 'revision'
  const launches = h.calls.filter(c => c.id === 'integration')
  expect(launches.map(c => c.prior), h.read().task.blocker).toEqual(
    switched ? [undefined, 'integration-worker', undefined] : [undefined, 'integration-worker'])
  expect(h.calls.some(c => c.id === 'after')).toBe(switched)
  expect(h.read().events.filter(e => e.type === 'native.rework_switched')).toHaveLength(switched ? 1 : 0)
})

it('allows a separately approved new session after a strict, unsent rework load', async () => {
  const h = await sample('missing')
  h.engine.reworkSteps(h.id, [{ ...pair[1]!, session: 'resume' }], auth())
  await h.effects.idle()
  expect(h.dispatcher.recovery(h.source().assignments.at(-1)!.id)?.submission).toBe('not_sent')
  const next = await revise(h, 'new')
  expect(next.assignments[0]?.report?.state, h.read().task.blocker).toBe('ready')
  expect(h.calls.at(-1)?.id).toBe('after')
})
