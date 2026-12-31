import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { RevisionOutputSchema } from '../src/cluster/schema.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { digest } from '../src/cluster/engine.ts'
import { NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import { enableRuntimePool } from '../src/cluster/runtime-pool.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import type { PlanStep, RevisionRequest, TaskGroupDetail } from '../src/cluster/model.ts'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const close: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of close.splice(0)) await cleanup() })

it('rejects worker delegation before full-mode approval without inspecting command text', async () => {
  const responses: unknown[] = []
  const h = deliveryHost({ run: async (_role, _input, _schema, _signal, _config, session) => {
    session!.event('session.started', { thread_id: 'worker' })
    responses.push(await session!.request('item/commandExecution/requestApproval', { tool: 'spawn_agent' }))
    responses.push(await session!.request('item/permissions/requestApproval', { tool_name: 'Agent', permissions: { network: { enabled: true } } }))
    responses.push(await session!.request('item/commandExecution/requestApproval', { tool: 'run_command', command: 'rg spawn_agent' }))
    return { thread_id: 'worker', turn_id: 'first', output: { state: 'blocked', summary: '本轮禁止委派。' } }
  } })
  close.push(() => h.close())
  const seed = h.engine.createTaskGroup({ title: '委派限制', goal: '核对工作项权限', permission_mode: 'full', project_id: 'delivery-project' }, deliveryIdentity())
  h.prepare([{ id: 'work', title: '执行', role: 'executor', depends_on: [], acceptance: '核对权限', write_paths: [] }], seed)
  h.effects.start()
  await h.effects.idle()
  expect(responses).toEqual([{ decision: 'decline' }, { permissions: {}, scope: 'turn' }, { decision: 'accept' }])
})

/** Isolate the executor's contract from plan composition, using two immutable snapshots in a real Store. */
async function setup() {
  const run = vi.fn<Reasoner['run']>(async (_, _input, _schema, _signal, _config, session) => {
    const thread_id = 'same-worker', turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    return { thread_id, turn_id, output: session!.resumed_thread
      ? { state: 'ready', summary: '已修复' } : { state: 'blocked', summary: '接口缺陷' } }
  })
  const h = deliveryHost({ run })
  close.push(() => h.close())
  const start = h.prepare([{ id: 'A', title: '执行', role: 'executor', depends_on: [], acceptance: '测试', write_paths: [] }])
  h.effects.start()
  await h.effects.idle()
  const { cluster } = h.store, task = cluster.groups.get(start.task.id)!, id = task.ticket_ids[0]!
  const previous = h.store.tickets.get(id)!
  const plan = { ...start.plan!, id: crypto.randomUUID(), revision: 2, hash: digest(['new-plan', task.id]),
    previous_plan_id: start.plan!.id, previous_envelope_id: start.envelope!.id, inherited_tickets: { A: id } }
  const envelope = { ...start.envelope!, id: crypto.randomUUID(), plan_hash: plan.hash, hash: digest(['new-envelope', task.id]) }
  const approval = { ...start.approvals.at(-1)!, id: crypto.randomUUID(), target_hash: envelope.hash, expected_version: task.version }
  const grant = { ...start.grant!, id: crypto.randomUUID(), plan_hash: plan.hash, envelope_hash: envelope.hash, approval_id: approval.id }
  cluster.plans.add(plan)
  cluster.envelopes.add(envelope)
  cluster.approvals.add(approval)
  cluster.grants.add(grant)
  Object.assign(task, { plan_id: plan.id, envelope_id: envelope.id, grant_id: grant.id, version: task.version + 1,
    continuity: { [id]: { step_id: 'A', plan_hash: start.plan!.hash, envelope_id: start.envelope!.id, grant_id: start.grant!.id } } })
  cluster.groups.save(task)
  return { ...h, run, task, previous, grant, envelope, start, plan }
}

it('resumes a retained ticket from an explicit previous receipt under the active grant, preserving history', async () => {
  const h = await setup()
  expect(() => h.dispatcher.policy.validateResume!(h.previous, h.envelope, 'same-worker')).not.toThrow()
  const prior = h.previous.assignments[0]!
  h.engine.resumeTaskExecution(h.task.id, { expected_version: h.task.version }, deliveryIdentity())
  await h.effects.idle()
  expect(h.run).toHaveBeenCalledTimes(2)
  const second = h.run.mock.calls[1]!
  expect(second[5]?.resumed_thread).toBe('same-worker')
  for (const call of h.run.mock.calls) {
    expect(call[5]?.formal_worker).toBe(true)
    expect(call[5]?.no_subagents).toBeUndefined()
  }
  expect(JSON.parse(second[1])).toMatchObject({ worker_authorization: { grant_id: h.grant.id, envelope_hash: h.envelope.hash,
    plan_hash: h.plan.hash, ticket_id: h.previous.id }, work_item: { id: 'A' }, file_writes: [], require_resume: true })
  const attempts = h.store.tickets.get(h.previous.id)!.assignments
  expect(attempts[0]).toMatchObject({ native: prior.native, report: prior.report })
  expect(attempts[1]?.native).toMatchObject({ thread_id: 'same-worker', resumption: 'confirmed', state: 'completed' })
  expect(h.store.keys('cluster-runtime-session:' + h.task.id + ':worker:')).toHaveLength(2)
})

it.each(['revoked', 'original revoked', 'missing', 'wrong receipt', 'wrong task', 'wrong agent', 'memory boundary', 'exit unknown'])(
  'never substitutes a session on a rejected revision binding (%s)', async kind => {
    const h = await setup(), { cluster } = h.store
    if (kind === 'revoked' || kind === 'original revoked')
      cluster.grants.revoke(kind === 'revoked' ? h.grant.id : h.start.grant!.id, new Date().toISOString())
    if (kind === 'missing' || kind === 'wrong receipt') {
      const key = h.store.keys('cluster-runtime-session:' + h.task.id + ':worker:')[0]!
      if (kind === 'missing') h.store.delete(key)
      else h.store.set(key, { ...h.store.get<object>(key), assignment_id: 'another-attempt' })
    }
    if (kind === 'wrong task') {
      h.previous.cluster!.taskGroupId = 'not-this-task'
      h.store.tickets.save(h.previous)
    }
    if (kind === 'wrong agent') h.envelope.bindings![0]!.configuration.agent.id = 'another-agent'
    if (kind === 'memory boundary') cluster.groups.save({ ...h.task, memory_boundary: 10 })
    if (kind === 'exit unknown') {
      h.previous.assignments[0]!.native!.exit_unknown = true
      h.store.tickets.save(h.previous)
    }
    expect(() => h.dispatcher.policy.validateResume!(h.previous, h.envelope, 'same-worker')).toThrow()
    expect(h.run).toHaveBeenCalledOnce()
  })

it('requires a native turn receipt before treating an interrupted load as a successful continuation', async () => {
  const h = await setup()
  h.run.mockImplementationOnce(async (_role, _input, _schema, _signal, _config, session) => {
    session!.event('session.started', { thread_id: 'same-worker' })
    throw new Error('network timeout')
  })
  h.engine.resumeTaskExecution(h.task.id, { expected_version: h.task.version }, deliveryIdentity())
  await h.effects.idle()
  expect(h.store.tickets.get(h.previous.id)!.assignments.at(-1)?.native).toMatchObject({ state: 'interrupted', resumption: 'unconfirmed' })
  expect(h.engine.canAutoResumeStalled(h.task.id, [h.previous.id], 'local-owner')).toBe(false)
  expect(h.run).toHaveBeenCalledTimes(2)
})

it('preserves a late native response with the withdrawn attempt without committing a new result', async () => {
  let release!: () => void
  const run = vi.fn<Reasoner['run']>(async (_role, _input, _schema, _signal, _config, session) => {
    session!.event('session.started', { thread_id: 'prior' })
    await new Promise<void>(resolve => { release = resolve })
    return { thread_id: 'prior', turn_id: 'late', output: { state: 'ready', summary: '原尝试晚到' } }
  })
  const h = deliveryHost({ run })
  close.push(() => h.close())
  const { task } = h.prepare([{ id: 'A', title: '执行', role: 'executor', depends_on: [], acceptance: '测试', write_paths: [] }])
  h.effects.start()
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  const current = h.store.cluster.groups.get(task.id)!
  h.engine.pauseTaskExecution(task.id, { expected_version: current.version }, deliveryIdentity())
  release()
  await h.effects.idle()
  const original = h.store.tickets.get(task.ticket_ids[0]!)!.assignments[0]!
  expect(original.native?.late_receipt).toMatchObject({ thread_id: 'prior', turn_id: 'late', state: 'ready', summary: '原尝试晚到' })
  expect(original.report?.state).toBe('blocked')
  expect(h.store.cluster.groups.get(task.id)?.paused).toBe(true)
  expect(h.store.cluster.deliveries.get(task.id)?.artifacts ?? []).toEqual([])
})

it.each(['compatible', 'new write scope', 'missing binding'])('honors a real same-step revision on a new ticket (%s)', async kind => {
  const run = vi.fn<Reasoner['run']>(async (_, _input, _schema, _signal, _config, session) => {
    const thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    return { thread_id, turn_id, output: { state: 'ready', summary: '旧版确认完成' } }
  })
  const h = deliveryHost({ run })
  close.push(() => h.close())
  const step = { id: 'A', title: '执行', role: 'executor', depends_on: [], acceptance: '算例一', write_paths: [] }
  const start = h.prepare([step]), id = start.task.id
  h.effects.start()
  await h.effects.idle()
  decideDelivery(h, id)
  const first = h.store.tickets.get(start.task.ticket_ids[0]!)!, task = h.store.cluster.groups.get(id)!
  expect(task.stage).toBe('completed')
  const pending = h.engine.saveTaskPlan(id, { expected_version: task.version,
    revision_request: { base_hash: start.plan!.hash, reason: '补充回归条件', links: [] },
    steps: [{ ...step, acceptance: '算例一及算例二', write_paths: kind === 'new write scope' ? ['reports'] : [] }] }, deliveryIdentity())
  if (kind === 'missing binding') h.store.delete(h.store.keys('cluster-runtime-session:' + id + ':worker:')[0]!)
  const updated = h.engine.approveTaskStage(id, { stage: 'plan', expected_version: pending.task.version, decision: 'approve',
    target_hash: pending.pending_plan!.hash, execution_hash: pending.pending_envelope!.hash }, deliveryIdentity())
  await h.effects.idle()
  const revised = h.store.tickets.get(updated.task.ticket_ids[0]!)!, latest = revised.assignments[0]!
  expect(revised.id).not.toBe(first.id)
  expect(h.store.tickets.get(first.id)).toEqual(first)
  expect(h.store.cluster.grants.get(start.grant!.id)?.revoked_at).toBeTruthy()
  if (kind === 'missing binding') {
    expect(run).toHaveBeenCalledOnce()
    expect(latest.native).toMatchObject({ state: 'interrupted', resumption: 'unconfirmed' })
    return
  }
  expect(run, latest.report?.summary).toHaveBeenCalledTimes(2)
  const second = run.mock.calls[1]!
  expect(JSON.parse(second[1])).toMatchObject({ worker_authorization: { grant_id: updated.grant!.id, ticket_id: revised.id },
    work_item: { acceptance: '算例一及算例二' }, file_writes: kind === 'new write scope' ? ['reports'] : [] })
  if (kind === 'compatible') {
    expect(second[5]?.resumed_thread).toBe(first.assignments[0]!.native!.thread_id)
    expect(latest.resumeSourceId).toBe(first.assignments[0]!.id)
    expect(latest.native?.resumption).toBe('confirmed')
  } else {
    expect(second[5]?.resumed_thread).toBeUndefined()
    expect(latest.native?.resumption).toBe('fresh')
  }
})

const moduleStep = (id: string): PlanStep => ({
  id, title: '同名工作项', role: 'executor', depends_on: [], acceptance: '核对初版', write_paths: [],
})
function acceptRevision(h: ReturnType<typeof deliveryHost>, pending: TaskGroupDetail) {
  return h.engine.approveTaskStage(pending.task.id, { stage: 'plan', expected_version: pending.task.version,
    decision: 'approve', target_hash: pending.pending_plan!.hash,
    execution_hash: pending.pending_envelope!.hash }, deliveryIdentity())
}

it.each(['expand', 'withdraw', 'pending', 'late pending'] as const)(
  'previews and rechecks the exact worker access across a revision (%s)', async mode => {
    const received: { thread: string; paths: string[] }[] = []
    const h = deliveryHost({ async run(_role, body, _schema, _signal, _config, session) {
      const packet = JSON.parse(body), step = packet.work_item.id
      const thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID()
      session!.event('session.started', { thread_id })
      session!.event('session.turn', { thread_id, turn_id })
      if (step === 'consumer') {
        received.push({ thread: thread_id, paths: packet.file_handoff.map((f: { relative_path: string }) => f.relative_path) })
        return { thread_id, turn_id, output: { state: 'ready', summary: '已核对输入' } }
      }
      const path = step + '.txt'
      writeFileSync(join(session!.directory, path), step)
      return { thread_id, turn_id, output: { state: 'ready', summary: step, delivery: { files: [{ path, name: path }] } } }
    } })
    close.push(() => h.close())
    const file = (from_step: string) => ({ from_step, path: from_step + '.txt' })
    const sources = ['alpha', 'beta'].map(id => ({ ...moduleStep(id), write_paths: [file(id).path], output_files: [file(id).path] }))
    const consumer = { ...moduleStep('consumer'), depends_on: ['alpha'], input_files: [file('alpha')] }
    const start = h.prepare([...sources, consumer]), id = start.task.id
    h.effects.start()
    await h.effects.idle()
    const before = h.engine.taskGroup(id, 'local-owner')
    expect(received[0]?.paths, before.task.blocker).toEqual(['alpha.txt'])
    const source = h.store.tickets.get(start.task.ticket_ids[2]!)!.assignments.at(-1)!
    const pending = () => h.store.set('native-peer-pending:' + source.id, { thread: source.native!.thread_id, question_id: 'pending' })
    if (mode === 'pending') pending()
    const proposal = h.engine.saveTaskPlan(id, { expected_version: before.task.version,
      revision_request: { base_hash: before.plan!.hash, links: [], reason: '核实输入范围',
        actions: [{ step_id: consumer.id, action: 'modify', session: 'resume', reason: '检查新增输入' }] },
      steps: [{ id: consumer.id, depends_on: ['alpha', 'beta'], acceptance: '检查最新版',
        input_files: mode === 'withdraw' ? [file('beta')] : [file('alpha'), file('beta')] }] }, deliveryIdentity())
    const reason = proposal.pending_plan!.changes!.actions![0]!.reason
    if (mode === 'withdraw') expect(reason).toContain('原输入文件已撤销')
    else if (mode === 'pending') expect(reason).toContain('操作终态待核实')
    else expect(reason).toBe('检查新增输入')
    if (mode === 'late pending') pending()
    acceptRevision(h, proposal)
    await h.effects.idle()
    const end = h.engine.taskGroup(id, 'local-owner')
    if (mode === 'expand') {
      expect(received[1], end.task.blocker).toEqual({ thread: received[0]!.thread, paths: ['alpha.txt', 'beta.txt'] })
    } else {
      expect(received).toHaveLength(1)
      expect(end.task.stage).toBe('waiting_input')
      expect(end.task.blocker).toContain(mode === 'withdraw' ? '原输入文件已撤销' : '操作终态待核实')
    }
  })

it.each(['new', 'resume', 'prefer_resume', 'binding', 'incomplete receipt', 'mismatch', 'revoked input', 'prefer with new scope',
  'timeout', 'permission', 'authentication', 'quota', 'after submission'])(
  'executes only the approved session operation before an incremental shipping change (%s)', async mode => {
    const sent: string[] = [], requests: (string | undefined)[] = []
    const h = deliveryHost({ run: async (_, body, _schema, _signal, _config, session) => {
      const original = session!.resumed_thread
      requests.push(original)
      session!.submission?.('starting')
      if (original) {
        if (mode === 'mismatch') session!.event('session.started', { thread_id: 'wrong' })
        if (mode === 'after submission') {
          session!.submission?.('sending')
          throw new NativeSessionUnavailable(original)
        }
        if (mode === 'resume' || mode === 'prefer_resume') throw new NativeSessionUnavailable(original)
        throw new Error(mode)
      }
      const thread_id = sent.length ? 'fresh' : 'original', turn_id = crypto.randomUUID()
      session!.event('session.started', { thread_id })
      session!.submission?.('sending')
      sent.push(JSON.parse(body).work_item.acceptance)
      session!.submission?.('accepted')
      session!.event('session.turn', { thread_id, turn_id })
      return { thread_id, turn_id, output: { state: 'ready', summary: '已核实运费' } }
    } })
    close.push(() => h.close())
    const step = moduleStep('shipping')
    const id = h.prepare([step]).task.id
    h.effects.start()
    await h.effects.idle()
    const first = decideDelivery(h, id)
    if (mode === 'binding') h.store.delete(h.store.keys('cluster-runtime-session:' + id + ':worker:')[0]!)
    if (mode === 'incomplete receipt') {
      const key = h.store.keys('cluster-runtime-session:' + id + ':worker:')[0]!
      h.store.set(key, { ...h.store.get<object>(key), completed: false })
    }
    const propose = () => h.engine.saveTaskPlan(id, { expected_version: first.task.version,
      revision_request: { base_hash: first.plan!.hash, reason: '运费调整', links: [], actions: [
        { step_id: step.id, action: 'modify', ...(mode === 'new' ? { source_step_id: step.id } : {}),
          session: mode === 'new' ? 'new' :
          ['resume', 'revoked input', 'binding', 'incomplete receipt'].includes(mode) ? 'resume' : 'prefer_resume' }] },
      steps: [{ id: step.id, acceptance: '更新运费',
        ...(['revoked input', 'prefer with new scope'].includes(mode) ? { write_paths: ['new.txt'] } : {}) }] }, deliveryIdentity())
    if (mode === 'revoked input') {
      expect(propose).toThrow(/写入范围.*严格接续/)
      expect(h.engine.taskGroup(id, 'local-owner').pending_plan).toBeUndefined()
      expect(requests).toEqual([undefined])
      return
    }
    const pending = propose()
    const preflight = pending.pending_plan!.changes!.actions![0]!.reason
    if (mode === 'binding') expect(preflight).toContain('没有匹配的记录')
    if (mode === 'incomplete receipt') expect(preflight).toContain('完成回执不完整')
    if (mode === 'prefer with new scope') {
      expect(preflight).toContain('写入范围')
      expect(pending.pending_plan!.changes!.actions![0]!.session).toBe('new')
      expect(requests).toEqual([undefined])
    }
    if (mode === 'resume' || mode === 'prefer_resume') expect(preflight).toBeUndefined()
    const approved = acceptRevision(h, pending)
    if (mode === 'resume') {
      // Preserve an unstarted strict assignment while a later wording change takes effect.
      const edited = h.engine.saveTaskPlan(id, { expected_version: approved.task.version, goal: '只调整交付表述', steps: [],
        revision_request: { base_hash: approved.plan!.hash, reason: '不修改执行安排', links: [], actions: [] } }, deliveryIdentity())
      const retained = acceptRevision(h, edited)
      expect(retained.task.ticket_ids).toEqual(approved.task.ticket_ids)
    }
    await h.effects.idle()
    const item = h.store.tickets.get(approved.task.ticket_ids[0]!)!, native = item.assignments[0]?.native
    const detail = h.engine.taskGroup(id, 'local-owner')
    if (mode === 'new' || mode === 'prefer_resume' || mode === 'prefer with new scope') {
      expect(sent, detail.task.blocker).toEqual(['核对初版', '更新运费'])
      expect(requests).toEqual(mode === 'prefer_resume' ? [undefined, 'original', undefined] : [undefined, undefined])
      expect(native).toMatchObject({ thread_id: 'fresh', resumption: 'fresh', session_action: mode === 'prefer_resume' ? 'switched' : 'new' })
      if (mode === 'prefer_resume') {
        expect(native?.switched?.from).toBe('original')
        expect(detail.events.filter(e => e.type === 'native.rework_session_unavailable')).toHaveLength(1)
      }
    } else {
      expect(sent).toEqual(['核对初版'])
      expect(requests).toEqual(['binding', 'incomplete receipt'].includes(mode) ? [undefined] : [undefined, 'original'])
      expect(detail.task.stage).toBe('waiting_input')
      expect(detail.delivery?.manifest).toBeUndefined()
      if (['resume', 'binding', 'incomplete receipt'].includes(mode)) {
        expect(detail.events.find(e => e.type === 'native.session.paused')?.data.reason)
          .toBe(mode === 'resume' ? 'unavailable' : 'incompatible')
        const failure = item.assignments[0]!
        const before = h.dispatcher.recovery(failure.id)
        expect(before).toMatchObject({ submission: 'not_sent', tool_records_complete: true, side_effects: 'none' })
        expect(() => h.engine.resumeTaskExecution(id, { expected_version: detail.task.version }, deliveryIdentity())).toThrow()
        const replacement = h.engine.saveTaskPlan(id, { expected_version: detail.task.version, steps: [],
          revision_request: { base_hash: detail.plan!.hash, reason: '仅在确认新计划后允许新建会话', links: [],
            actions: [{ step_id: 'shipping', action: 'modify', session: 'new' }] } }, deliveryIdentity())
        expect(sent).toHaveLength(1)
        acceptRevision(h, replacement)
        await h.effects.idle()
        expect(sent).toEqual(['核对初版', '更新运费'])
        const previous = h.store.tickets.get(item.id)?.assignments[0]
        expect(previous?.native).toEqual(failure.native)
        expect(previous?.native?.resumption).toBe('unconfirmed')
        expect(h.dispatcher.recovery(failure.id)).toEqual(before)
      } else if (['after submission', 'mismatch', 'timeout', 'permission', 'authentication', 'quota'].includes(mode)) {
        const replacement = h.engine.saveTaskPlan(id, { expected_version: detail.task.version, steps: [],
          revision_request: { base_hash: detail.plan!.hash, reason: '结果不明时禁止绕过恢复核查', links: [],
            actions: [{ step_id: 'shipping', action: 'modify', session: 'new' }] } }, deliveryIdentity())
        expect(() => acceptRevision(h, replacement)).toThrow('尚未确认安全退出')
        expect(sent).toEqual(['核对初版'])
      }
    }
  })

it('creates distinct sessions for every split, merge and replacement even with the same title and member', async () => {
  expect(JSON.stringify(z.toJSONSchema(RevisionOutputSchema))).not.toContain('source_step_id')
  const calls: [string, string][] = []
  const h = deliveryHost({ async run(_, body, _schema, _signal, _config, session) {
    const step = JSON.parse(body).work_item.id
    const thread_id = session!.resumed_thread ?? 'thread-' + step, turn_id = crypto.randomUUID()
    calls.push([step, thread_id])
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    return { thread_id, turn_id, output: { state: 'ready', summary: step } }
  } })
  close.push(() => h.close())
  const id = h.prepare([moduleStep('T001'), moduleStep('T002')]).task.id
  h.effects.start()
  await h.effects.idle()
  const revise = (detail: TaskGroupDetail, from: string[], to: string[], actions: RevisionRequest['actions']) =>
    h.engine.saveTaskPlan(id, { expected_version: detail.task.version, steps: to.map(moduleStep),
      revision_request: { base_hash: detail.plan!.hash, reason: '拆合', links: [{ from, to }], actions } }, deliveryIdentity())
  const original = decideDelivery(h, id)
  const primary = { step_id: 'T004', action: 'modify', source_step_id: 'T001', session: 'resume' } as const
  const split = (second: string) => revise(original, ['T001'], ['T003', 'T004'], [
    primary, { ...primary, step_id: 'T003', source_step_id: second }])
  expect(() => split('T001')).toThrow('接续来源')
  expect(() => split('T002')).toThrow('接续来源')
  expect(() => revise(original, ['T001'], ['T003', 'T004'], [primary])).toThrow('接续来源')
  expect(() => revise(original, ['T001'], ['T003'], [{ step_id: 'T003', action: 'modify', session: 'resume' }])).toThrow()
  const draft = revise(original, ['T001'], ['T003', 'T004'], [])
  expect(draft.pending_plan?.prior_tickets).toEqual({})
  acceptRevision(h, draft)
  await h.effects.idle()
  const second = decideDelivery(h, id)
  expect(() => revise(second, ['T003', 'T004'], ['T005'], [{ ...primary, step_id: 'T005', source_step_id: 'T004' }])).toThrow()
  acceptRevision(h, revise(second, ['T003', 'T004'], ['T005'], []))
  await h.effects.idle()
  const third = decideDelivery(h, id)
  expect(() => revise(third, ['T005'], ['T001'], [])).toThrow('退役')
  acceptRevision(h, revise(third, ['T005'], ['T006'], []))
  await h.effects.idle()
  expect(calls).toEqual([['T001', 'thread-T001'], ['T002', 'thread-T002'], ['T003', 'thread-T003'],
    ['T004', 'thread-T004'], ['T005', 'thread-T005'], ['T006', 'thread-T006']])
  expect(decideDelivery(h, id).plan?.revision).toBe(4)
  expect(h.store.tickets.get(original.task.ticket_ids[0]!)?.assignments[0]?.native?.thread_id).toBe('thread-T001')
})

it('checks the original operation again when replacing a host-only refusal without a native marker', async () => {
  const sent: string[] = []
  const h = deliveryHost({ async run(_, _body, _schema, _signal, _config, session) {
    const thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    sent.push(thread_id)
    session!.event('session.turn', { thread_id, turn_id })
    return { thread_id, turn_id, output: { state: 'ready', summary: '已核实运费' } }
  } })
  close.push(() => h.close())
  const { task } = h.prepare([moduleStep('shipping')])
  h.effects.start()
  await h.effects.idle()
  const initial = decideDelivery(h, task.id)
  const original = h.store.tickets.get(initial.task.ticket_ids[0]!)!.assignments[0]!
  const guard = 'native-peer-pending:' + original.id
  const revise = (d: TaskGroupDetail, session: 'resume' | 'new') => h.engine.saveTaskPlan(task.id, {
    expected_version: d.task.version, steps: [],
    revision_request: { base_hash: d.plan!.hash, reason: '补充运费示例', links: [], actions: [
      { step_id: 'shipping', action: 'modify', session }] },
  }, deliveryIdentity())
  h.store.set(guard, true)
  acceptRevision(h, revise(initial, 'resume'))
  await h.effects.idle()
  const blocked = h.engine.taskGroup(task.id, 'local-owner')
  expect(blocked.task.stage).toBe('waiting_input')
  expect(h.store.tickets.get(blocked.task.ticket_ids[0]!)?.assignments[0]?.native).toBeUndefined()
  const next = revise(blocked, 'new')
  expect(() => acceptRevision(h, next)).toThrow('尚未确认安全退出')
  expect(sent).toHaveLength(1)
  h.store.delete(guard)
  acceptRevision(h, next)
  await h.effects.idle()
  expect(new Set(sent).size).toBe(2)
  expect(h.engine.taskGroup(task.id, 'local-owner').task.stage).toBe('verifying')
})

it.each(['new item', 'reassigned', 'changed configuration', 'provider collision'])(
  'isolates the approved worker and permits only explicit historical references (%s)', async mode => {
    const submitted: { agent: string; thread: string; reference?: string }[] = []
    const h = deliveryHost({ async run(_, body, _schema, _signal, config, session) {
      const thread_id = session!.resumed_thread ?? (submitted.length && mode !== 'provider collision' ? 'second' : 'first')
      const turn_id = crypto.randomUUID()
      session!.event('session.started', { thread_id })
      session!.submission?.('sending')
      submitted.push({ agent: config!.agent.id, thread: thread_id, reference: JSON.parse(body).reference_artifacts?.[0]?.report_text })
      session!.submission?.('accepted')
      session!.event('session.turn', { thread_id, turn_id })
      return { thread_id, turn_id, output: { state: 'ready', summary: '旧接口约定' } }
    } })
    close.push(() => h.close())
    const { task } = h.prepare([moduleStep('first')])
    h.effects.start()
    await h.effects.idle()
    const done = decideDelivery(h, task.id)
    const { id, version, ...fields } = h.settings.agents().find(a => a.id === 'executor')!
    const worker = mode === 'reassigned' ? h.settings.saveAgent(undefined, { ...fields, name: '新负责人' }, deliveryIdentity()).id : id
    if (mode === 'changed configuration') h.settings.saveAgent(id, { ...fields, expected_version: version, model: 'other-model' }, deliveryIdentity())
    const added = mode === 'new item' || mode === 'provider collision'
    const revise = (session?: 'resume' | 'prefer_resume') => h.engine.saveTaskPlan(task.id, {
      expected_version: done.task.version, steps: [{ ...moduleStep(added ? 'second' : 'first'), agent_id: worker,
        reference_artifact_ids: [done.delivery!.artifacts[0]!.id] }],
      revision_request: { base_hash: done.plan!.hash, reason: '仅通过授权报告取得历史接口资料',
        links: added ? [{ from: ['first'], to: ['second'] }] : [],
        actions: added ? [] : [{ step_id: 'first', action: 'modify', session }] },
    }, deliveryIdentity())
    if (mode === 'reassigned') expect(() => revise('resume')).toThrow('更换责任成员')
    const draft = revise(mode === 'reassigned' ? 'prefer_resume' : undefined)
    if (mode === 'reassigned') expect(draft.pending_plan?.changes?.actions?.[0]?.session).toBe('new')
    acceptRevision(h, draft)
    await h.effects.idle()
    const detail = h.engine.taskGroup(task.id, 'local-owner')
    if (mode === 'changed configuration' || mode === 'provider collision') {
      expect(submitted).toHaveLength(1)
      expect(detail.task.stage).toBe('waiting_input')
    } else {
      expect(submitted, detail.task.blocker).toHaveLength(2)
      expect(submitted[1]).toMatchObject({ agent: worker, thread: 'second', reference: expect.stringContaining('旧接口约定') })
      expect(detail.task.stage).toBe('verifying')
    }
  })

/** Both real adapter protocols run through local pipes against synthetic peers. No credentials or accounts. */
const shoppingPeer = String.raw`
const rl=require('node:readline'), send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\n')
let thread='session-'+process.pid, runs=0, currentMode
const reply=text=>{
  const out={state:'ready',summary:JSON.stringify({pid:process.pid,runs:++runs,currentMode})}
  if(text.includes('"peer_question":'))return {answer:out.summary}
  if(text.includes('"id":"shipping"')){
    require('node:fs').writeFileSync('shipping.py', '# '+out.summary)
    out.delivery={files:[{name:'Shipping',path:'shipping.py'}]}
  }
  return out
}
rl.createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params}=JSON.parse(line)
 if(method==='initialize')return send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,_meta:{antigravity:{systemPrompt:{append:true}}}}}})
 if(method==='initialized')return
 if(method==='session/new'||method==='session/load'){
   thread=params.sessionId||thread
   return send({id,result:{sessionId:thread,modes:{availableModes:[{id:'default'},{id:'auto'},{id:'plan'}]}}})
 }
 if(method==='session/set_mode'){currentMode=params.modeId;return send({id,result:{}})}
 if(method==='session/prompt'){
   const input=params.prompt[0].text, out=reply(input)
   const text=out.answer&&input.includes('仅答疑，不生成工作项报告。')&&!input.includes('JSON Schema')?out.answer:JSON.stringify(out)
   send({method:'session/update',params:{sessionId:thread,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}})
   return send({id,result:{sessionId:thread,stopReason:'end_turn'}})
 }
 if(method==='thread/start'||method==='thread/resume'){
   thread=params.threadId||thread
   return send({id,result:{thread:{id:thread},sandbox:{type:'workspaceWrite'},approvalPolicy:'on-request'}})
 }
 if(method==='turn/start'){
   const out=reply(params.input[0].text), turn={id:'turn-'+process.pid+'-'+runs,status:'completed',items:[{type:'agentMessage',id:'a',text:JSON.stringify(out)}]}
   send({id,result:{turn:{id:turn.id}}})
   return send({method:'turn/completed',params:{threadId:thread,turn}})
 }
 send({id,result:{}})
})
`

it.each([false, true])('keeps the AGY producer process through a peer answer and a strictly approved revision without granting reads to the answer (text=%s)', async text => {
  let native: NativeCli
  const turns: { grant: string; instructions: boolean; tools: boolean; rules: string }[] = []
  const h = deliveryHost({ supportsSteering: true, capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false, text },
    async run(...args) {
      const [role, input, schema, , config] = args, data = JSON.parse(input)
      if (role === 'document_builder') return { thread_id: 'docs', turn_id: crypto.randomUUID(), output: { response:
        data.peer_note ? { state: 'ready', summary: '已收到答复' } : { message: '@shipping 依据是什么？' } } }
      if (data.peer_question) expect(args[5]).toMatchObject({ peer_answer: true, read_only: true,
        permission_mode: 'ask', network_access: false, no_subagents: true, resourcePaths: [] })
      turns.push({ grant: data.worker_authorization.grant_id, instructions: String(data.instruction).includes('read_worker_original'),
        tools: JSON.stringify(schema).includes('read_worker_original'), rules: config!.context_protocol ?? '' })
      return native.run(...args)
    } })
  const pool = enableRuntimePool(h.store, 900, 4)
  close.push(async () => { await pool.close(); await h.close() })
  const file = join(h.directory, 'shopping-peer.cjs')
  writeFileSync(file, shoppingPeer)
  native = new NativeCli('antigravity_cli', { prefix: [file], binary: process.execPath, directory: h.directory, timeout_ms: 6000 })
  h.settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'controlled', api_key_env: '' }, deliveryIdentity())
  for (const { id, version, ...profile } of h.settings.agents()) if (['executor', 'document_builder'].includes(id))
    h.settings.saveAgent(id, { ...profile, runtime: 'antigravity_cli', expected_version: version }, deliveryIdentity())
  const { task } = h.prepare([
    { ...moduleStep('shipping'), output_files: ['shipping.py'], write_paths: ['shipping.py'] },
    { ...moduleStep('docs'), role: 'document_builder', depends_on: ['shipping'] },
  ])
  h.effects.start(); await h.effects.idle()
  const read = () => h.engine.taskGroup(task.id, 'local-owner')
  const first = read()
  expect(first.task.stage, first.task.blocker).toBe('verifying')
  const peer = first.events.find(e => e.type === 'collaboration.peer_reply')
  expect(peer?.data).toMatchObject({ mode: 'original', step_id: 'shipping' })
  const attempt = () => h.store.tickets.get(read().work_items.find(t => t.step_id === 'shipping')!.id)!.assignments.at(-1)!
  const source = attempt(), { pid } = JSON.parse(source.report!.summary)
  expect(JSON.parse(String(peer!.data.text))).toMatchObject({ pid, runs: 2, currentMode: 'plan' })
  const done = decideDelivery(h, task.id)
  const pending = h.engine.saveTaskPlan(task.id, { expected_version: done.task.version, goal: '调整运费',
    steps: [{ id: 'shipping', acceptance: '新运费' }], revision_request: { base_hash: done.plan!.hash,
      reason: '严格接续', links: [], actions: [{ step_id: 'shipping', action: 'modify', session: 'resume' }] } }, deliveryIdentity())
  acceptRevision(h, pending)
  await h.effects.idle()
  expect(read().task.stage, read().task.blocker).toBe('verifying')
  expect(attempt().native).toMatchObject({ thread_id: source.native!.thread_id, resumption: 'confirmed', session_action: 'continued' })
  expect(JSON.parse(attempt().report!.summary)).toMatchObject({ pid, runs: 3, currentMode: 'default' })
  expect(pool.usage).toEqual({ started: 1, reused: 2 })
  expect(turns.map(t => t.tools)).toEqual([true, false, true])
  expect(turns.map(t => t.instructions)).toEqual([true, false, true])
  expect(turns[2]!.rules).toBe(turns[0]!.rules)
  if (text) expect(turns[1]!.rules).toContain('仅答疑，不生成工作项报告。')
  else expect(new Set(turns.map(t => t.rules)).size).toBe(1)
  expect(turns[2]!.grant).not.toBe(turns[0]!.grant)
}, 30000)

it.each(['codex_app_server', 'antigravity_cli'] as const)(
  'uses one resident process, then a new process with the old shipping session after eviction via %s', async runtime => {
    let adapter: Reasoner
    const h = deliveryHost({ run: (...args) => adapter.run(...args) })
    const pool = enableRuntimePool(h.store, 900, 4)
    close.push(async () => { await pool.close(); await h.close() })
    const file = join(h.directory, 'shopping-peer.cjs')
    writeFileSync(file, shoppingPeer)
    const options = { prefix: [file], binary: process.execPath, directory: h.directory, timeout_ms: 6000 }
    adapter = runtime === 'codex_app_server' ? new CodexReasoner(options) : new AgyReasoner(options)
    if (runtime === 'antigravity_cli') {
      h.settings.saveRuntime(runtime, { expected_version: 0, path: process.execPath, model: 'controlled', api_key_env: '' }, deliveryIdentity())
      const { version, id, ...profile } = h.settings.agents().find(a => a.id === 'executor')!
      h.settings.saveAgent(id, { ...profile, runtime, expected_version: version }, deliveryIdentity())
    }
    const original = h.prepare([moduleStep('discount'), { ...moduleStep('shipping'), output_files: ['shipping.py'],
      write_paths: ['shipping.py'] }], undefined, ['native'], 2)
    const id = original.task.id
    h.effects.start()
    await h.effects.idle()
    const delivered = () => {
      const detail = h.engine.taskGroup(id, 'local-owner')
      expect(detail.task.stage, detail.task.blocker).toBe('verifying')
      return decideDelivery(h, id)
    }
    const first = delivered()
    const receipt = (detail: TaskGroupDetail, step = 'shipping') => {
      const item = detail.work_items.find(t => t.step_id === step)!
      const attempt = h.store.tickets.get(item.id)!.assignments[0]!
      return { ...JSON.parse(attempt.report!.summary), ...attempt.native }
    }
    const initial = receipt(first)
    expect(initial.thread_id).not.toBe(receipt(first, 'discount').thread_id)
    const revise = async (detail: TaskGroupDetail) => {
      const artifact = detail.delivery!.artifacts.find(a => a.ticket_id === detail.work_items.find(t => t.step_id === 'shipping')?.id)!
      const pending = h.engine.saveTaskPlan(id, { expected_version: detail.task.version, goal: '运费版本 ' + detail.plan!.revision,
        constraints: ['调整运费'], approach: '保留折扣', deliverables: ['购物结算器'],
        steps: [{ id: 'shipping', title: '修改运费规则', acceptance: '核对新版运费',
          reference_artifact_ids: [artifact.id] }],
        revision_request: { base_hash: detail.plan!.hash, reason: '继续原工作项', links: [], actions: [
          { step_id: 'shipping', action: 'modify', session: 'resume' }] } }, deliveryIdentity())
      expect(pending.pending_plan?.changes).toMatchObject({ preserved: ['discount'], changed: ['shipping'] })
      acceptRevision(h, pending)
      await h.effects.idle()
      return delivered()
    }
    const second = await revise(first)
    expect(receipt(second)).toMatchObject({ pid: initial.pid, runs: 2, thread_id: initial.thread_id,
      resumption: 'confirmed', session_action: 'continued' })
    pool.invalidate(id)
    const third = await revise(second)
    expect(receipt(third)).toMatchObject({ runs: 1, thread_id: initial.thread_id, resumption: 'confirmed', session_action: 'restored' })
    expect(receipt(third).pid).not.toBe(initial.pid)
    const files = third.delivery!.artifacts.filter(f => f.path === 'shipping.py')
    expect(files.map(f => f.revision)).toEqual([1, 2, 3])
    expect(files[2]?.replaces).toBe(files[1]!.id)
    expect(files[1]?.replaces).toBe(files[0]!.id)
    expect(new Set(files.map(f => f.sha256)).size).toBe(3)
    expect(third.work_items.find(w => w.step_id === 'discount')).toMatchObject({ id: original.task.ticket_ids[0], attempts: 1 })
    expect(pool.usage).toEqual({ started: 3, reused: 1 })
  }, 30000)
