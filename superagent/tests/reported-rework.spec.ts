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

type ReportHost = Awaited<ReturnType<typeof sample>>
function proposeEdit(h: ReportHost, session: 'new' | 'resume' | 'prefer_resume', change: Partial<PlanStep> = {}) {
  const { task, plan } = h.read()
  return h.engine.saveTaskPlan(h.id, { expected_version: task.version,
    revision_request: { base_hash: plan!.hash, reason: '修复回归夹具', links: [],
      actions: [{ step_id: 'integration', action: 'modify', session, reason: '保留原失败断言' }] },
    steps: [{ id: 'integration', ...change }] }, auth())
}

function confirmEdit(h: ReportHost, d: ReturnType<typeof proposeEdit>, identity = auth()) {
  return h.engine.approveTaskStage(h.id, { stage: 'plan', decision: 'approve', target_hash: d.pending_plan!.hash,
    expected_version: d.task.version, execution_hash: d.pending_envelope!.hash }, identity)
}

const wider = { write_paths: ['integration', 'fixture'] }
it.each([wider, { exclusive_resources: ['db:test'] }])('shows a fresh session before approval of a changed scope %j', async change => {
  const h = await sample()
  expect(() => proposeEdit(h, 'resume', change)).toThrow(/严格接续/)
  expect(h.read().pending_plan).toBeUndefined()
  const draft = proposeEdit(h, 'prefer_resume', change)
  const action = draft.pending_plan?.changes?.actions?.[0]
  expect(action).toMatchObject({ session: 'new', reason: expect.stringMatching(/保留原失败断言[\s\S]*新建会话/) })
  expect(h.calls.filter(c => c.id === 'integration')).toHaveLength(1)
  confirmEdit(h, draft)
  await h.effects.idle()
  expect(h.calls.filter(c => c.id === 'integration').map(c => c.prior)).toEqual([undefined, undefined])
  expect(h.calls.at(-1)?.id).toBe('after')
})

async function pausedRevision(mode: 'manual' | 'wrong-thread' = 'manual') {
  const h = await sample(mode)
  // Stage a legacy proposal without the new preview. Dispatch and all approval checks stay enabled.
  const preview = h.dispatcher.policy.previewContinuation
  delete h.dispatcher.policy.previewContinuation
  const old = proposeEdit(h, 'prefer_resume', wider)
  h.dispatcher.policy.previewContinuation = preview
  confirmEdit(h, old)
  await h.effects.idle()
  const current = h.read()
  const hold = current.task.blocked_items!.find(b => b.step_id === 'integration')!
  expect(hold).toMatchObject({ kind: 'preflight', diagnostic: { code: 'native_binding_changed' } })
  const paused = h.store.tickets.get(hold.ticket_id)!
  expect(paused.assignments[0]).toMatchObject({ state: 'pending', deferred: true })
  expect(paused.assignments[0]?.native).toBeUndefined()
  expect(h.source().assignments[0]).toMatchObject({ state: 'ended', native: { state: 'failed' }, report: { state: 'blocked' } })
  return { h, paused }
}

it('replaces a never-started revision after a reported block only once under a new grant', async () => {
  const { h, paused } = await pausedRevision()
  for (const session of ['resume', 'prefer_resume'] as const) {
    expect(() => proposeEdit(h, session)).toThrow(/新建会话/)
    expect(h.read().pending_plan).toBeUndefined()
  }
  const audit = h.dispatcher.recovery(h.original.id)
  expect(audit).toMatchObject({ submission: 'accepted', worker_report: true, side_effects: 'external_or_unknown' })
  const previous = h.source()
  const draft = proposeEdit(h, 'new'), identity = auth()
  const next = confirmEdit(h, draft, identity)
  confirmEdit(h, draft, identity)
  await h.effects.idle()
  expect(next.task.grant_id).not.toBe(draft.task.grant_id)
  expect(next.task.ticket_ids.filter(id => draft.task.ticket_ids.includes(id))).toHaveLength(3)
  expect(h.read().plan?.revision).toBe(3)
  expect(h.source()).toEqual(previous)
  expect(h.dispatcher.recovery(h.original.id)).toEqual(audit)
  expect(h.store.tickets.get(paused.id)?.assignments[0]?.native).toBeUndefined()
  expect(h.calls.map(c => c.id)).toEqual(['practice', 'unrelated', 'integration', 'integration', 'after'])
  expect(h.calls[3]?.prior).toBeUndefined()
  expect(h.calls[3]?.input.worker_authorization.grant_id).toBe(next.task.grant_id)
  expect(h.calls[3]?.input.instruction).toContain('禁止重放已完成或结果未确认的外部操作')
  expect(h.calls[3]?.input.prior_blocker).toBeUndefined()
})

it('does not treat a member change as an explicit restart of a paused revision', async () => {
  const { h } = await pausedRevision()
  const { id, version, ...profile } = h.settings.agents().find(a => a.id === 'executor')!
  const other = h.settings.saveAgent(undefined, { ...profile, name: '第二执行员' }, auth())
  expect(() => proposeEdit(h, 'prefer_resume', { agent_id: other.id })).toThrow(/新建会话/)
  expect(h.read().pending_plan).toBeUndefined()
  expect(h.calls.filter(c => c.id === 'integration')).toHaveLength(1)
})

it('requires the release of the exact recorded worker process before crossing an unsent revision', async () => {
  const { h, paused } = await pausedRevision()
  const d = proposeEdit(h, 'new'), instance = crypto.randomUUID()
  const events = h.store.cluster.events, history = events.processHistory!(h.id)
  for (const e of history) if (e.data.assignment_id === h.original.id &&
      ['native.session.started', 'native.session.turn'].includes(e.type)) e.data.process_instance = instance
  events.processHistory = () => history
  const refused = () => expect(() => confirmEdit(h, d)).toThrow(expect.objectContaining({ code: 'previous_running' }))
  refused()
  const release = { seq: events.lastSeq(h.id) + 1, task_group_id: h.id, version: d.task.version,
    at: new Date().toISOString(), type: 'native.session.released',
    data: { ticket_id: h.source().id, assignment_id: h.original.id, step_id: 'integration',
      thread_id: h.original.native!.thread_id, runtime: h.original.native!.runtime, exit_confirmed: true,
      process_instance: crypto.randomUUID() } }
  history.push(release)
  refused()
  release.data.process_instance = instance
  release.data.exit_confirmed = false
  refused()
  release.data.exit_confirmed = true
  history.push(release)
  refused()
  history.pop()
  const first = history.find(e => e.type === 'native.session.started' && e.data.assignment_id === h.original.id)!
  history.unshift({ ...first, seq: 0, data: { ...first.data, process_instance: crypto.randomUUID() } })
  refused()
  history.shift()
  history.push({ ...first, seq: release.seq + 1, data: { ...first.data, ticket_id: paused.id, assignment_id: paused.assignments[0]!.id } })
  refused()
  history.pop()
  confirmEdit(h, d)
  await h.effects.idle()
  expect(h.calls.at(-1)?.id).toBe('after')
})

it('rejects reuse of the first thread through a pending intermediate revision', async () => {
  const { h } = await pausedRevision('wrong-thread')
  confirmEdit(h, proposeEdit(h, 'new'))
  await h.effects.idle()
  expect(h.calls.some(c => c.id === 'after')).toBe(false)
  const id = h.read().work_items.find(t => t.step_id === 'integration')!.id
  expect(h.store.tickets.get(id)?.assignments[0]?.native?.state).toBe('interrupted')
})

it('rechecks the original receipt and unsent assignment at approval and rolls back every unsafe replacement', async () => {
  const { h, paused } = await pausedRevision()
  const d = proposeEdit(h, 'new'), before = h.source()
  const key = 'native-recovery:' + h.original.id
  const receipt = h.dispatcher.recovery(h.original.id)!
  const refused = () => {
    expect(() => confirmEdit(h, d)).toThrow(expect.objectContaining({ code: 'previous_running' }))
    expect(h.read().task.grant_id).toBe(d.task.grant_id)
    expect(h.read().approvals).toEqual(d.approvals)
  }
  for (const entry of ['native-exit-hold:' + h.original.id, 'native-peer-pending:' + h.original.id,
    'cluster-native-child-lease:test', 'native-recovery:' + paused.assignments[0]!.id]) {
    h.store.set(entry, { assignment_id: h.original.id })
    refused()
    h.store.delete(entry)
  }
  for (const changed of [{ ...receipt, submission: 'sending' }, { ...receipt, tool_records_complete: false },
    { ...receipt, worker_report: false }, { ...receipt, submission: undefined },
    { ...receipt, audit: { ...receipt.audit, pending: 1 } }]) {
    h.store.set(key, changed)
    refused()
  }
  h.store.delete(key)
  refused()
  h.store.set(key, receipt)
  const t = h.source()
  t.assignments[0]!.native!.exit_unknown = true
  h.store.tickets.save(t)
  refused()
  h.store.tickets.save(before)
  const sent = structuredClone(paused)
  sent.assignments[0]!.startedAt = new Date().toISOString()
  h.store.tickets.save(sent)
  refused()
  h.store.tickets.save(paused)
  expect(h.calls.filter(c => c.id === 'integration')).toHaveLength(1)
  confirmEdit(h, d)
  await h.effects.idle()
  expect(h.calls.at(-1)?.id).toBe('after')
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
