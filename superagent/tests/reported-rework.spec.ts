import { afterEach, expect, it, vi } from 'vitest'
import { lstatSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { TaskDelivery } from '../src/cluster/delivery.ts'
import { projectFileScope } from '../src/cluster/file-handoff.ts'
import { fileObjectId, fingerprint } from '../src/cluster/file-storage.ts'
import { join } from 'node:path'
import { deliveryHost, deliveryIdentity as auth } from './fixtures/task-delivery.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import { replayProof } from '../src/cluster/branch-scheduling.ts'
import { processEvidence } from '../src/cluster/worker-process.ts'
import { digest } from '../src/cluster/engine.ts'
import { enableRuntimePool, nativeOwnerKey, useNativeRuntime } from '../src/cluster/runtime-pool.ts'
import { exitHoldKey, retiredExitHold, reviewReworkExit, type ExitHold } from '../src/executor/exit-holds.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })
const step = (id: string, depends_on: string[] = []): PlanStep => ({
  id, role: 'executor', title: id, depends_on, acceptance: '保留原断言，复测失败参数', write_paths: [id],
})
const pair = [{ step_id: 'practice', instruction: '修复发题逻辑' }, { step_id: 'integration', instruction: '用新版验证原失败案例' }]
async function sample(mode: 'auto' | 'manual' | 'disconnect' | 'pending' | 'partial' | 'missing' | 'submitted' | 'wrong-thread' | 'quoted' | 'denied' | 'exit' = 'manual') {
  const calls: { id: string; prior?: string; freshFrom?: string; input: any }[] = []
  const notices: any[] = []
  const run: Reasoner['run'] = async (_, raw, _schema, signal, config, session) => {
    // A confirmed thread can receive a delta without the unchanged step.
    const input = JSON.parse(raw), id = input.work_item?.id ?? session!.resumed_thread!.replace(/-worker$/, '')
    const second = calls.some(c => c.id === id)
    const lease = mode === 'exit' && id === 'integration' ? await useNativeRuntime(config, 'codex', 'mock', signal,
      session!.resumed_thread, () => ({ recoveryPid: second ? 56473 : 56472, healthy: () => true, async close() {
        if (!second) throw new Error('shutdown unconfirmed')
      } })) : undefined
    calls.push({ id, prior: session!.resumed_thread, freshFrom: session!.fresh_from_thread, input })
    if (id === 'integration' && session!.resumed_thread && (mode === 'missing' || mode === 'submitted')) {
      session!.submission?.('starting')
      if (mode === 'submitted') session!.submission?.('sending')
      throw new NativeSessionUnavailable(session!.resumed_thread)
    }
    const turn_id = crypto.randomUUID()
    const thread_id = session!.resumed_thread ?? id + (second && mode !== 'wrong-thread' ? '-fresh' : '-worker')
    lease?.confirm(thread_id)
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    session!.submission?.('accepted')
    if (lease) await lease.release(thread_id)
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
  const pool = mode === 'exit' ? enableRuntimePool(h.store, 900, 4) : undefined
  const master: Reasoner = { run: async (_, raw) => {
    const ctx = JSON.parse(raw)
    const manage = ctx.purpose === 'master_communication' && ctx.stage === 'waiting_input'
    if (manage || ctx.purpose === 'task_message') notices.push(ctx)
    return { thread_id: 'master', turn_id: crypto.randomUUID(), output: { reply: '核实回归', questions: [],
      ...(manage && mode === 'auto' && ctx.available_controls.includes('rework_steps')
        ? { control: 'rework_steps', targets: pair } : {}) } }
  } }
  const controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  cleanup.push(async () => { controller.close(); await pool?.close(); await h.close() })
  const practice = step('practice'), integration = step('integration', ['practice'])
  if (mode === 'exit') integration.exclusive_resources = ['device:fixture']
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
  return { ...h, id, calls, notices, start, read, source, original, options, pool, controller }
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
it.each(['request', 'claim', 'revoked', 'approval', 'accepted'] as const)('W46: binds conflict feedback to the reviewed candidate through %s', async stage => {
  const h = await sample()
  const { task, plan } = h.read()
  const scope = { owner: task.owner, projectId: task.project_id, authorization: h.read().envelope!.hash }
  const path = 'integration/config.ts'
  const item = (id: string) => {
    const directory = id ? join(h.directory, id) : h.directory, file = join(directory, path)
    mkdirSync(join(directory, 'integration'), { recursive: true })
    writeFileSync(file, id || 'local')
    if (id) h.store.set('workspace:' + id, { ...scope, id, state: 'conflict', root: h.directory,
      rootId: fileObjectId(h.directory), directory, directoryId: fileObjectId(directory) })
    return { kind: 'file', objectId: fileObjectId(file), mode: lstatSync(file).mode & 0o777, ...fingerprint(file) }
  }
  const observed = { original: item(''), proposed: item('proposed'), target: item('target') }
  const row = { ...scope, id: crypto.randomUUID(), targetId: 'target', taskId: h.id, planHash: plan!.hash, grantId: task.grant_id,
    state: 'conflict', createdAt: 100, conflicts: [{ path, source: 'proposed', observed, reason: 'overlap' }], private: 'private-file' }
  const key = 'workspace-integration:' + row.id
  h.store.set(key, row)
  h.store.set(key + '-foreign', { ...row, id: 'foreign', taskId: 'other', createdAt: 101, state: 'verified' })
  expect(h.read().integration).toBeUndefined()
  h.store.set('workspace-latest:' + h.id, row.id)
  h.store.set(key, { ...row, owner: 'other' })
  expect(h.read().integration).toBeUndefined()
  h.store.set(key, { ...row, conflicts: [...row.conflicts, { path: '../private-root', reason: 'private-error' }] })
  const invalid = h.read().integration!
  expect(invalid).toMatchObject({ state: 'conflict', can_decide: false, stale: true, count: 2, conflicts: [
    { path: 'integration/config.ts', reason: '同一位置有不同修改' }, { path: '受保护路径', reason: '需要重新核对' }] })
  expect(JSON.stringify(invalid)).not.toContain('private')
  h.store.set(key, row)
  const current = h.read().integration!
  expect(current).toMatchObject({ state: 'conflict', can_decide: true, count: 1,
    conflicts: [{ path: 'integration/config.ts', reason: '同一位置有不同修改' }] })
  expect(JSON.stringify(current)).not.toContain('private')
  const send = (id = auth()) => h.engine.requestTaskPlan(h.id, { expected_version: task.version, workspace_choice: current.basis,
    feedback: '上传保留 5 秒，查询使用 10 秒。' }, id)
  expect(() => send({ ...auth(), actor: 'other' })).toThrow()
  const change = () => h.store.set(key, { ...row, conflicts: [{ ...row.conflicts[0], reason: 'binary' }] })
  if (stage === 'request') {
    change()
    expect(() => send()).toThrow(expect.objectContaining({ code: 'integration_changed' }))
    expect(h.read().task).toEqual(task)
    return
  }
  const identity = auth(), request = send(identity)
  expect(send(identity).task.planning?.id).toBe(request.task.planning?.id)
  expect(request.task.planning).toMatchObject({ workspace_choice: current.basis, feedback: '上传保留 5 秒，查询使用 10 秒。' })
  if (stage === 'claim') change()
  if (stage === 'revoked') h.store.cluster.grants.revoke(task.grant_id!, new Date().toISOString())
  const job = h.engine.beginTaskPlanning(h.id, request.task.planning!.id)
  if (stage === 'claim' || stage === 'revoked') {
    expect(job).toBeUndefined()
    expect(h.read().task.planning?.state).toBe('failed')
    expect(h.calls.filter(c => c.id === 'integration')).toHaveLength(1)
    return
  }
  h.engine.finishTaskPlanning(h.id, job!.planning!.id, {
    revision_request: { reason: '按明确的冲突处理意见修订', actions: [{ step_id: 'integration', action: 'modify', session: 'new' }] },
    steps: [{ id: 'integration', acceptance: '上传保留 5 秒，查询使用 10 秒。' }],
  }, { role: 'orchestrator', runtime: 'codex_app_server', thread_id: 'fixture', turn_id: 'revision' })
  const draft = h.read()
  expect(draft.pending_plan?.workspace_choice).toBe(current.basis)
  expect(draft.pending_plan?.hash).not.toBe(plan!.hash)
  if (stage === 'approval') {
    change()
    expect(() => confirmEdit(h, draft)).toThrow()
    expect(h.read().task.plan_id).toBe(task.plan_id)
    expect(h.calls.filter(c => c.id === 'integration')).toHaveLength(1)
  } else {
    const result = confirmEdit(h, draft)
    expect(result.task.plan_id).toBe(draft.pending_plan!.id)
    expect(result.plan?.steps.find(s => s.id === 'integration')?.acceptance).toContain('上传保留 5 秒')
    expect(result.integration).toBeUndefined()
  }
})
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

async function failedReworkLease() {
  const h = await sample('exit')
  const original = h.original.native!, thread = original.thread_id!
  const scope = h.id + ':worker:executor:integration'
  const ownerKey = nativeOwnerKey(original.runtime, thread)
  const owner = h.store.get<{ instance: string; token: string; pid: number }>(ownerKey)!
  expect(owner).toMatchObject({ instance: expect.any(String), pid: 56472 })
  expect(h.dispatcher.recovery(h.original.id)).toMatchObject({ submission: 'accepted', worker_report: true,
    tool_records_complete: true, audit: { pending: 0, unknown: 1 }, side_effects: 'external_or_unknown' })
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try { await expect(h.pool!.release(scope)).rejects.toThrow('退出未确认') }
  finally { warn.mockRestore() }
  h.engine.reworkSteps(h.id, [{ ...pair[1]!, session: 'prefer_resume' }], auth())
  await h.effects.idle()
  const ticket = h.source(), retry = ticket.assignments[1]!
  expect(retry).toMatchObject({ resumeThreadId: thread, reworkReportId: h.original.id,
    native: { state: 'interrupted', exit_unknown: true, resumption: 'unconfirmed' } })
  expect(retry.native?.thread_id).toBeUndefined()
  expect(retry.native?.turn_id).toBeUndefined()
  expect(h.dispatcher.recovery(retry.id)?.submission).toBeUndefined()
  const holdKey = exitHoldKey + retry.id
  const hold = h.store.get<ExitHold>(holdKey)!
  expect(hold.ticket).toBe(ticket.id)
  expect(hold.prior_owner).toBe(digest({ key: ownerKey, token: owner.token, pid: owner.pid }))
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  cleanup.unshift(async () => { probe.mockRestore() })
  expect(reviewReworkExit(h.store, ticket, h.start.envelope!)).toMatchObject({ pending: 0, unknown: 1 })
  return { h, ticket, retry, owner, ownerKey, holdKey, hold, probe }
}

function confirmRestart(h: ReportHost, d: ReturnType<typeof proposeEdit>, identity = auth()) {
  return h.engine.approveTaskStage(h.id, { stage: 'plan', decision: 'approve', target_hash: d.pending_plan!.hash,
    expected_version: d.task.version, execution_hash: d.pending_envelope!.hash, acknowledged_restart: true }, identity)
}

it('W36: separates an unknown historical exit and unconfirmed continuation from current access and revision eligibility', async () => {
  const { h, ticket, retry, probe, holdKey, hold } = await failedReworkLease()
  const initial = h.read().task
  const historical = () => {
    const current = h.source().assignments.at(-1)!
    const evidence = processEvidence(h.store, h.id, h.read().events, new Map([[ticket.id, ticket]]), () => 1)
    return { ...evidence(ticket, retry.id, retry.resumeThreadId, undefined, h.read().events.at(-1)!),
      attempt: current.state, native: current.native?.state, resumption: current.native?.resumption }
  }
  const expected = { process_state: 'unknown', attempt: 'running', native: 'interrupted', resumption: 'unconfirmed' }
  const inspect = () => h.read().work_items.find(item => item.id === ticket.id)!.exit_status
  const ask = async (code: string) => {
    h.controller.message(h.id, { text: '这项工作现在还占用文件吗？只说明状态。' }, auth())
    await h.effects.idle()
    const message = h.notices.at(-1)
    expect(message.purpose).toBe('task_message')
    expect(message.resume_unavailable.code).toBe(code)
    expect(message.current_blockers.find((b: any) => b.ticket_id === ticket.id).code).toBe(code)
    expect(message.available_controls).not.toContain('resume')
    expect(message.rework_step_ids ?? []).not.toContain('integration')
  }
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'EPERM' }) })
  expect(historical()).toEqual(expected)
  expect(inspect()).toMatchObject({ code: 'native_exit_unknown', protected: true, can_resume: false, revision: false })
  await ask('native_exit_unknown')
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  expect(inspect()).toMatchObject({ code: 'exit_review_required', protected: false, can_resume: false,
    revision: true, pending: 0, unknown: 1, reason: expect.stringContaining('session=new') })
  await ask('exit_review_required')
  expect(historical()).toEqual(expected)
  expect(h.read().task.blocked_items).toEqual(initial.blocked_items)
  expect(h.read().task.blocker).toBe(initial.blocker)
  expect(h.store.get(holdKey)).toEqual(hold)
  expect(h.source()).toEqual(ticket)
  expect(h.calls.map(c => c.id)).toEqual(['practice', 'unrelated', 'integration'])
  h.engine.pauseTaskExecution(h.id, { expected_version: h.read().task.version }, auth())
  expect(inspect()).toMatchObject({ code: 'exit_released', protected: false, revision: false })
  expect(inspect()?.reason).not.toContain('session=new')
}, 15000)

it('W36: an unresolved overlapping holder outranks a released exit and does not erase another blocked item', async () => {
  const { h, ticket, hold } = await failedReworkLease()
  const group = h.read().task
  group.blocked_items!.push({ ...group.blocked_items![0]!, ticket_id: group.ticket_ids[0]!, step_id: 'practice',
    kind: 'preflight', reason: '独立检查仍有缺口', resume_when: '补齐证据' })
  h.store.cluster.groups.save(group)
  h.store.set(exitHoldKey + 'external', { ...hold, ticket: 'orphan' })
  const d = h.read()
  expect(d.resume_check).toMatchObject({ ok: false, code: 'native_exit_unknown' })
  expect(d.work_items.find(i => i.id === ticket.id)?.exit_status).toMatchObject({ protected: true, revision: false })
  expect(d.task.blocked_items!.at(-1)?.reason).toBe('独立检查仍有缺口')
  expect(h.store.get(exitHoldKey + 'external')).toBeTruthy()
})

it.each(['legacy path', 'fingerprinted resource'])('releases only the physical conflict for a separately authorized task (%s)', async mode => {
  const { h, retry, ownerKey, holdKey, hold } = await failedReworkLease()
  if (mode === 'legacy path') {
    delete hold.prior_owner
    h.store.set(holdKey, hold)
  }
  const snapshot = () => ({
    group: h.store.cluster.groups.get(h.id), approvals: h.store.cluster.approvals.list(h.id),
    tickets: h.start.task.ticket_ids.map(id => h.store.tickets.get(id)),
    events: h.store.cluster.events.recent(h.id), effects: h.store.db.prepare('SELECT * FROM effect ORDER BY seq').all(),
    receipts: [ownerKey, holdKey, 'native-recovery:' + h.original.id, 'native-recovery:' + retry.id].map(key => h.store.get(key)),
  })
  const before = snapshot()
  expect(before.group?.stage).toBe('waiting_input')
  const claim = mode === 'legacy path' ? { write_paths: ['integration/file'] } : { exclusive_resources: ['device:fixture'] }
  const other = h.prepare([{ ...step('other'), ...claim }])
  expect(other.task.blocked_items ?? []).toEqual([])
  await h.effects.idle()
  expect(h.calls.map(c => c.id)).toEqual(['practice', 'unrelated', 'integration', 'other'])
  expect(h.calls.at(-1)?.input.worker_authorization.grant_id).toBe(other.task.grant_id)
  expect(h.store.tickets.get(other.task.ticket_ids[0]!)?.ended?.outcome).toBe('completed')
  expect(h.read().resume_check).toMatchObject({ ok: false, code: 'exit_review_required' })
  expect(() => h.engine.resumeTaskExecution(h.id, { expected_version: before.group!.version }, auth()))
    .toThrow(expect.objectContaining({ code: 'exit_review_required' }))
  expect(snapshot()).toEqual(before)
  const draft = proposeEdit(h, 'new')
  expect(() => confirmEdit(h, draft)).toThrow(expect.objectContaining({ code: 'restart_review_required' }))
  confirmRestart(h, draft)
  await h.effects.idle()
  expect(h.calls.slice(4).map(c => c.id)).toEqual(['integration', 'after'])
  expect(h.calls[4]?.prior).toBeUndefined()
  expect(h.calls[4]?.freshFrom).toBe(retry.resumeThreadId)
})

it('allows other authorized work without clearing a user pause on the original task', async () => {
  const { h, holdKey, hold } = await failedReworkLease()
  const paused = h.engine.pauseTaskExecution(h.id, { expected_version: h.read().task.version }, auth())
  await h.effects.idle()
  expect(paused.task.paused).toBe(true)
  const previous = h.source()
  const other = h.prepare([{ ...step('separate'), exclusive_resources: ['device:fixture'] }])
  await h.effects.idle()
  expect(h.store.tickets.get(other.task.ticket_ids[0]!)?.ended?.outcome).toBe('completed')
  expect(h.calls.map(c => c.id)).toEqual(['practice', 'unrelated', 'integration', 'separate'])
  expect(h.read().task).toEqual(paused.task)
  expect(h.read().resume_check?.ok).toBe(false)
  expect(h.source()).toEqual(previous)
  expect(h.store.get(holdKey)).toEqual(hold)
})

it('keeps claims available before approval across recovery, draft rejection and cancellation', async () => {
  const { h, retry, hold, holdKey } = await failedReworkLease()
  delete hold.prior_owner
  h.store.set(holdKey, hold)
  const check = () => {
    expect(retiredExitHold(h.store, hold, retry.id, 'other')).toBe(true)
    expect(h.store.cluster.groups.get(h.id)?.reconciled_exits).toBeUndefined()
    expect(h.store.get(holdKey)).toEqual(hold)
    expect(h.effects.pending('launch')).toBe(false)
    expect(h.calls.map(c => c.id)).toEqual(['practice', 'unrelated', 'integration'])
  }
  h.dispatcher.recover()
  await h.effects.idle()
  expect(h.read().task.stage).toBe('waiting_input')
  check()
  const d = proposeEdit(h, 'new')
  expect(d.pending_plan?.restart_review).toHaveLength(1)
  check()
  h.engine.approveTaskStage(h.id, { stage: 'plan', decision: 'reject', target_hash: d.pending_plan!.hash,
    expected_version: d.task.version }, auth())
  check()
  h.engine.stopTaskGroup(h.id, { expected_version: h.read().task.version }, auth())
  await h.effects.idle()
  expect(h.read().task.stage).toBe('cancelled')
  check()
})

it('rechecks a blocked task against live ownership, pending work and conflicting evidence before allowing its own launch', async () => {
  const { h, probe, retry, ownerKey, owner } = await failedReworkLease()
  probe.mockImplementation(() => true)
  const { task } = h.prepare([{ ...step('separate'), write_paths: ['integration/file'] }])
  await h.effects.idle()
  expect(task.blocked_items?.[0]?.diagnostic?.code).toBe('native_exit_unknown')
  const eligible = () => h.engine.taskResumeEligibility(task.id, task.owner)
  const resume = () => h.engine.resumeTaskExecution(task.id, { expected_version: task.version }, auth())
  const refused = () => {
    expect(eligible()).toMatchObject({ ok: false, code: 'native_exit_unknown' })
    expect(() => resume()).toThrow(expect.objectContaining({ code: 'native_exit_unknown' }))
    expect(h.store.tickets.get(task.ticket_ids[0]!)?.assignments).toHaveLength(0)
    expect(h.effects.pending('launch')).toBe(false)
  }
  refused()
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'EPERM' }) })
  refused()
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  expect(eligible().ok).toBe(true)
  h.store.set(ownerKey, { ...owner, instance: crypto.randomUUID() })
  refused()
  h.store.set(ownerKey, owner)
  for (const key of ['native-peer-pending:' + retry.id, 'cluster-native-child-lease:test']) {
    h.store.set(key, { assignment_id: h.original.id, question_id: 'q' })
    refused()
    h.store.delete(key)
  }
  const key = 'native-recovery:' + retry.id, receipt = h.dispatcher.recovery(retry.id)!
  h.store.set(key, { ...receipt, submission: 'accepted' })
  refused()
  h.store.set(key, receipt)
  expect(eligible().ok).toBe(true)
  expect(h.calls.map(c => c.id)).toEqual(['practice', 'unrelated', 'integration'])
  expect(resume().task.grant_id).toBe(task.grant_id)
  await h.effects.idle()
  expect(h.calls.map(c => c.id)).toEqual(['practice', 'unrelated', 'integration', 'separate'])
  expect(h.source().assignments).toHaveLength(2)
})

it.each(['source', 'retry'] as const)('rechecks each abandoned %s write reservation before any new execution approval', async writer => {
  const { h, ticket, retry, holdKey, hold, ownerKey, owner, probe } = await failedReworkLease()
  const original = h.store.cluster.groups.get(h.id)!, approvals = h.store.cluster.approvals.list(h.id)
  const delivery = new TaskDelivery(h.store, () => new Date().toISOString())
  // Register actual file objects in a second task sharing the same workspace.
  const files = ['intact', 'changed', 'replaced', 'contended'].map(name => ({ name, path: 'integration/' + name + '.txt' }))
  const path = (name: string) => join(h.directory, 'integration', name + '.txt')
  mkdirSync(join(h.directory, 'integration'))
  for (const file of files) writeFileSync(path(file.name), 'original')
  const record = h.engine.recordTaskOutput.bind(h.engine)
  const capture = vi.spyOn(h.engine, 'recordTaskOutput').mockImplementationOnce((id, assignment, output) =>
    record(id, assignment, { ...output, delivery: { files, checks: [] } }))
  const { task } = h.prepare([{ ...step('archive'), write_paths: ['integration'] }])
  await h.effects.idle()
  expect(capture).toHaveBeenCalledTimes(1)
  capture.mockRestore()
  const read = (name: string) => delivery.state(task.id).artifacts.find(f => f.name === name)!
  const key = (name: string) => 'cluster-file-edit:' + read(name).id
  const prior = read('intact').file!
  expect(prior.object_id).toBeTruthy()
  const edit = { ticket_id: ticket.id, assignment_id: writer === 'source' ? h.original.id : retry.id }
  // No completion callback. Recovery must use the persisted reservation and the original lease.
  delivery.beginWrite(task.id, ['integration'], edit)
  probe.mockImplementation(() => true)
  delivery.refresh(task.id)
  for (const file of files) {
    expect(read(file.name).file?.error_code).toBe('editing')
    expect(h.store.get(key(file.name))).toMatchObject(edit)
  }
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  writeFileSync(path('changed'), 'modified')
  renameSync(path('replaced'), join(h.directory, 'original-object.txt'))
  writeFileSync(path('replaced'), 'original')
  const locks = h.dispatcher['writes']
  locks.acquire('another-writer', [{ path: projectFileScope(h.directory, 'integration/contended.txt'), write: true }])
  try {
    delivery.refresh(task.id)
    expect(read('intact').file).toEqual(prior)
    for (const name of ['changed', 'replaced'])
      expect(read(name).file).toMatchObject({ state: 'dirty', error_code: 'verification_invalidated', invalidated_at: expect.any(String) })
    for (const name of ['intact', 'changed', 'replaced']) expect(h.store.get(key(name))).toBeUndefined()
    expect(read('contended').file?.error_code).toBe('editing')
    expect(h.store.get(key('contended'))).toMatchObject(edit)
  } finally { locks.release('another-writer') }
  delivery.refresh(task.id)
  expect(read('contended').file?.state).toBe(prior.state)
  expect(h.store.get(key('contended'))).toBeUndefined()
  expect(h.store.cluster.groups.get(h.id)).toEqual(original)
  expect(h.store.cluster.approvals.list(h.id)).toEqual(approvals)
  expect(h.store.get(holdKey)).toEqual(hold)
  expect(h.store.get(ownerKey)).toEqual(owner)
  expect(h.source()).toEqual(ticket)
  expect(h.calls.map(call => call.id)).toEqual(['practice', 'unrelated', 'integration', 'archive'])
})

it('allows only a reviewed fresh revision when rework failed to acquire a now-dead report process', async () => {
  const { h, ticket, retry, owner, ownerKey, holdKey, hold, probe } = await failedReworkLease()
  // Older hosts did not save prior_owner when the failed close was in their own pool.
  delete hold.prior_owner
  h.store.set(holdKey, hold)
  const first = h.dispatcher.recovery(h.original.id), second = h.dispatcher.recovery(retry.id)
  expect(h.read().resume_check).toMatchObject({ ok: false, code: 'exit_review_required',
    reason: expect.stringContaining('新建会话') })
  expect(h.options().rework).not.toContain('integration')
  const d = proposeEdit(h, 'new')
  expect(d.pending_plan?.restart_review).toEqual([{ step_id: 'integration', pending: 0, unknown: 1,
    evidence: expect.any(String), exit_hold: { ticket_id: ticket.id, assignment_id: retry.id } }])
  expect(probe).toHaveBeenCalledWith(owner.pid, 0)
  expect(() => confirmEdit(h, d)).toThrow(expect.objectContaining({ code: 'restart_review_required' }))
  expect(h.read().task.grant_id).toEqual(d.task.grant_id)
  const identity = auth()
  const approved = confirmRestart(h, d, identity)
  confirmRestart(h, d, identity)
  await h.effects.idle()
  expect(approved.task.grant_id).not.toBe(d.task.grant_id)
  expect(approved.task.ticket_ids.filter(id => d.task.ticket_ids.includes(id))).toHaveLength(3)
  expect(h.calls.map(c => c.id), h.read().task.blocker).toEqual(['practice', 'unrelated', 'integration', 'integration', 'after'])
  expect(h.calls[3]?.prior).toBeUndefined()
  expect(h.calls[3]?.freshFrom).toBe(retry.resumeThreadId)
  expect(h.calls[3]?.input.worker_authorization.grant_id).toEqual(approved.task.grant_id)
  expect(h.calls[3]?.input.instruction).toContain('禁止重放已完成或结果未确认的外部操作')
  const replacement = approved.work_items.find(item => item.step_id === 'integration')!
  expect(h.store.tickets.get(replacement.id)!.assignments[0]!.native?.thread_id).toBe('integration-fresh')
  expect(h.source().assignments[0]).toEqual(ticket.assignments[0])
  expect(h.source().assignments[1]!.native?.exit_unknown).toBe(true)
  expect(h.dispatcher.recovery(h.original.id)).toEqual(first)
  expect(h.dispatcher.recovery(retry.id)).toEqual(second)
  expect(h.store.get(ownerKey)).toEqual(owner)
  expect(h.store.get(holdKey)).toEqual(hold)
  expect(h.store.cluster.events.processHistory!(h.id).some(e => e.type === 'native.session.released' &&
    e.data.process_instance === owner.instance)).toBe(false)
})

it('binds a one-for-one closeout to the reviewed exit without replaying an old assignment', async () => {
  const { h, ticket, retry } = await failedReworkLease()
  const { task, plan } = h.read()
  const draft = h.engine.saveTaskPlan(h.id, { expected_version: task.version,
    revision_request: { base_hash: plan!.hash, reason: '改为单独复核并收尾', links: [{ from: ['integration'], to: ['closeout'] }] },
    steps: [{ ...step('closeout', ['practice']), write_paths: ['integration'] }, { id: 'after', depends_on: ['closeout'] }] }, auth())
  expect(draft.pending_plan?.restart_review).toMatchObject([{ step_id: 'closeout',
    exit_hold: { ticket_id: ticket.id, assignment_id: retry.id } }])
  expect(() => confirmEdit(h, draft)).toThrow(expect.objectContaining({ code: 'restart_review_required' }))
  const next = confirmRestart(h, draft)
  await h.effects.idle()
  expect(h.calls.map(c => c.id), h.read().task.blocker).toEqual(['practice', 'unrelated', 'integration', 'closeout', 'after'])
  expect(h.calls[3]?.prior).toBeUndefined()
  expect(h.calls[3]?.freshFrom).toBe(retry.resumeThreadId)
  expect(h.calls[3]?.input.instruction).toContain('禁止重放已完成或结果未确认的外部操作')
  expect(next.task.recovery_sources?.[next.work_items.find(item => item.step_id === 'closeout')!.id]).toContain(ticket.id)
})

it('never turns a preferred resume into permission to replace an unresolved process', async () => {
  const { h } = await failedReworkLease()
  const d = proposeEdit(h, 'prefer_resume')
  expect(d.pending_plan?.restart_review).toBeUndefined()
  expect(() => confirmEdit(h, d)).toThrow(expect.objectContaining({ code: 'previous_running' }))
  expect(h.calls.filter(c => c.id === 'integration')).toHaveLength(1)
})

it('recovers the one approved launch before dispatch without reactivating a retired hold', async () => {
  const { h, retry, holdKey, hold } = await failedReworkLease()
  const approved = confirmRestart(h, proposeEdit(h, 'new'))
  const replacement = approved.work_items.find(item => item.step_id === 'integration')!
  const current = () => h.store.tickets.get(replacement.id)!.assignments
  const pending = current()[0]!
  expect(pending.state).toBe('pending')
  expect(pending.native).toBeUndefined()
  const launches = () => h.store.db.prepare("SELECT key, generation FROM effect WHERE kind='launch'").all()
  const queue = launches()
  expect(queue).toMatchObject([{ key: pending.id }])
  // The posted effect runs on the next microtask. Recover twice before yielding.
  h.dispatcher.recover()
  h.dispatcher.recover()
  expect(launches()).toEqual(queue)
  expect(h.store.get(holdKey)).toEqual(hold)
  expect(retiredExitHold(h.store, hold, retry.id, h.id)).toBe(true)
  await h.effects.idle()
  expect(h.calls.map(c => c.id), h.read().task.blocker).toEqual(['practice', 'unrelated', 'integration', 'integration', 'after'])
  expect(current()).toMatchObject([{ id: pending.id, native: { thread_id: 'integration-fresh', state: 'completed' } }])
  expect(launches()).toEqual([])
})

it('rechecks the exact owner, original report, failed acquisition and live work at approval', async () => {
  const { h, ticket, retry, owner, ownerKey, holdKey, hold, probe } = await failedReworkLease()
  probe.mockImplementation(() => true)
  expect(h.read().resume_check).toMatchObject({ ok: false, code: 'native_exit_unknown' })
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  const d = proposeEdit(h, 'new')
  expect(d.pending_plan?.restart_review).toHaveLength(1)
  const refused = (reason: string) => {
    expect(() => confirmRestart(h, d), reason).toThrow(expect.objectContaining({ code: 'target_conflict' }))
    const current = h.read()
    expect(current.task.grant_id).toBe(d.task.grant_id)
    expect(current.approvals).toEqual(d.approvals)
    expect(h.calls.filter(c => c.id === 'integration')).toHaveLength(1)
  }
  probe.mockImplementation(() => true)
  refused('live or reused PID')
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'EPERM' }) })
  refused('inaccessible PID')
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  const originalKey = 'native-recovery:' + h.original.id, retryKey = 'native-recovery:' + retry.id
  const first = h.dispatcher.recovery(h.original.id)!, second = h.dispatcher.recovery(retry.id)!
  const [session] = h.store.keys('cluster-runtime-session:' + h.id + ':worker:executor:integration:')
  expect(session).toBeDefined()
  const cases: [string, string, unknown][] = [
    ['wrong instance', ownerKey, { ...owner, instance: crypto.randomUUID() }],
    ['unknown PID', ownerKey, { ...owner, pid: undefined }],
    ['missing owner', ownerKey, undefined],
    ['invalid lease fingerprint', holdKey, { ...hold, prior_owner: 'invalid' }],
    ['changed file claims', holdKey, { ...hold, paths: [] }],
    ['changed resource claims', holdKey, { ...hold, resources: ['other'] }],
    ['missing hold', holdKey, undefined],
    ['missing original receipt', originalKey, undefined],
    ['pending tool', originalKey, { ...first, audit: { ...first.audit, pending: 1 } }],
    ['incomplete tool audit', originalKey, { ...first, tool_records_complete: false }],
    ['unconfirmed report', originalKey, { ...first, submission: 'sending' }],
    ['retry submitted', retryKey, { ...second, submission: 'accepted' }],
    ['retry tool used', retryKey, { ...second, audit: { ...second.audit, local: 1 } }],
    ['unsettled child', 'cluster-native-child-lease:test', { assignment_id: h.original.id }],
    ['pending peer', 'native-peer-pending:' + retry.id, { question_id: 'q' }],
    ['missing session', session!, undefined],
  ]
  // Restore row order as well as values between contradictory histories.
  const mutate = (reason: string, change: () => void) => {
    h.store.db.exec('SAVEPOINT altered_evidence')
    try { change(); refused(reason) }
    finally { h.store.db.exec('ROLLBACK TO altered_evidence; RELEASE altered_evidence') }
  }
  for (const [reason, key, value] of cases)
    mutate(reason, () => value === undefined ? h.store.delete(key) : h.store.set(key, value))
  mutate('contradictory start event', () => h.store.cluster.events.add({ type: 'native.session.started',
    task_group_id: h.id, version: d.task.version, at: new Date().toISOString(), data: { ticket_id: ticket.id,
      assignment_id: retry.id, step_id: 'integration', thread_id: retry.resumeThreadId, process_instance: crypto.randomUUID() } }))
  mutate('missing original start', () => h.store.db.prepare(`DELETE FROM cluster_event
    WHERE value ->> '$.type'='native.session.started' AND value ->> '$.data.assignment_id'=?`).run(h.original.id))
  mutate('mismatched original turn', () => h.store.db.prepare(`UPDATE cluster_event SET value=json_set(value, '$.data.turn_id', 'other')
    WHERE value ->> '$.type'='native.session.turn' AND value ->> '$.data.assignment_id'=?`).run(h.original.id))
  confirmRestart(h, d)
  await h.effects.idle()
  expect(h.calls.at(-1)?.id).toBe('after')
})
