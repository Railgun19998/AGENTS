/** Synthetic native turns, real host, SQLite, grants, re-planning and file versions. */
import { afterEach, expect, it } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DeliveryArtifact } from '../src/cluster/delivery-model.ts'
import type { PlanStep, RevisionRequest } from '../src/cluster/model.ts'
import { Store } from '../src/app/store.ts'
import { decideDelivery, deliveryHost, deliveryIdentity as user, deliveryRuntime } from './fixtures/task-delivery.ts'

const hosts: ReturnType<typeof deliveryHost>[] = []
afterEach(async () => { for (const h of hosts.splice(0)) await h.close() })
const maker: PlanStep = { id: 'build', title: '开发', role: 'executor', depends_on: [], write_paths: [], acceptance: '交接' }
const review = (id: string, depends_on = ['build']): PlanStep =>
  ({ id, role: 'verifier', title: id, depends_on, write_paths: [], acceptance: '逐项验证', input_files: [] })
const ready = (thread_id: string, delivery?: object) => ({ thread_id, turn_id: crypto.randomUUID(),
  output: { state: 'ready', summary: thread_id + ' 完成', delivery } })
const passed = (file: DeliveryArtifact) => ({ artifact_id: file.id, sha256: file.sha256, status: 'passed', method: '独立复核', evidence: '核对通过' })

it('isolates P1, P2 and P5 over identical input. One omission consumes P2 but not P5, including across restart', async () => {
  const ids = ['P1', 'P2', 'P5']
  const h = deliveryHost({ async run(role, input) {
    const { work_item: step, delivery_candidates: files } = JSON.parse(input)
    if (role !== 'verifier') return ready(step.id)
    const checks = files.map((file: DeliveryArtifact) => ids.includes(step.id) || step.depends_on[0] === 'P2' ?
      { ...passed(file), status: 'pending' } : passed(file))
    return ready(step.id, { files: [], checks })
  } })
  hosts.push(h)
  const start = h.prepare([maker, ...ids.map(id => review(id))]), id = start.task.id
  const read = () => h.engine.taskGroup(id, 'local-owner')
  h.effects.start()
  await h.effects.idle()
  const expected = ['blocked', 'blocked', 'blocked']
  for (const [index, stage] of ids.entries()) {
    expect(h.engine.canVerify(id), read().task.blocker).toBe(true)
    if (!index) expect(() => h.engine.dispatchVerification(id, { expected_version: read().task.version }, user()))
      .toThrow(expect.objectContaining({ code: 'verification_ambiguous' }))
    const request = { expected_version: read().task.version, step_id: stage }
    const dispatch = h.engine.dispatchVerification(id, request, user())
    const extra = h.store.tickets.get(dispatch.task.ticket_ids.at(-1)!)!.cluster!.supplement!
    const origin = h.store.tickets.get(start.task.ticket_ids[index + 1]!)!
    expect(extra.round).toMatchObject({ ticket_id: origin.id, assignment_id: origin.assignments[0]!.id,
      step_id: stage, retest: 0, inputs: read().delivery!.receipts![index]!.inputs })
    expect(() => h.engine.dispatchVerification(id, request, user())).toThrow()
    await h.effects.idle()
    if (stage !== 'P2') expected[index] = 'passed'
    expect(read().delivery?.stages?.map(s => s.conclusion)).toEqual(expected)
    expect(read().delivery?.manifest).toBeUndefined()
  }
  expect(h.engine.canVerify(id)).toBe(false)
  const store = new Store(h.filename), runtime = deliveryRuntime(store, { async run() { throw new Error('unexpected') } })
  try {
    expect(runtime.engine.canVerify(id)).toBe(false)
    expect(runtime.engine.taskGroup(id, 'local-owner').delivery?.stages?.map(s => s.conclusion)).toEqual(expected)
  } finally { runtime.dispatcher.close(); await runtime.effects.drain(); store.close() }
  const original = read()
  const proposed = h.engine.saveTaskPlan(id, { expected_version: original.task.version,
    steps: [{ ...review('P2'), acceptance: '增加恶劣网络测试' }],
    revision_request: { base_hash: original.plan!.hash, reason: '仅调整 P2 条件', links: [] } }, user())
  h.engine.approveTaskStage(id, { expected_version: proposed.task.version, stage: 'plan', decision: 'approve',
    target_hash: proposed.pending_plan!.hash, execution_hash: proposed.pending_envelope!.hash }, user())
  await h.effects.idle()
  const retained = (stages: typeof original.delivery) => stages!.stages!.filter(s => s.step_id !== 'P2').map(s => s.check_ids)
  expect(retained(read().delivery)).toEqual(retained(original.delivery))
  expect(h.engine.canVerify(id)).toBe(true)
}, 20000)

it('preserves a spent round across a swap, split, merge and 1:1 rename, then accepts a new test standard exactly once', async () => {
  const sessions: string[] = []
  const h = deliveryHost({ async run(_, input, _schema, _signal, _config, session) {
    const thread = session!.resumed_thread ?? crypto.randomUUID()
    if (JSON.parse(input).work_item.id === 'first') sessions.push(thread)
    return ready(thread)
  } })
  hosts.push(h)
  const id = h.prepare([maker, review('first')]).task.id, read = () => h.engine.taskGroup(id, 'local-owner')
  h.effects.start()
  await h.effects.idle()
  h.engine.dispatchVerification(id, { expected_version: read().task.version }, user())
  await h.effects.idle()
  expect(h.engine.canVerify(id)).toBe(false)
  const revise = async (steps: PlanStep[], links: RevisionRequest['links'] = [], available = false) => {
    const d = h.engine.saveTaskPlan(id, { expected_version: read().task.version, steps,
      revision_request: { base_hash: read().plan!.hash, reason: '重排原验收要求', links } }, user())
    h.engine.approveTaskStage(id, { expected_version: d.task.version, stage: 'plan', decision: 'approve',
      target_hash: d.pending_plan!.hash, execution_hash: d.pending_envelope!.hash }, user())
    await h.effects.idle()
    expect(read().task.stage, read().task.blocker).toBe('verifying')
    expect(h.engine.canVerify(id)).toBe(available)
  }
  await revise([{ ...review('first'), title: '新名称' }])
  const { id: _id, version: _version, ...config } = h.settings.agents().find(a => a.id === 'verifier')!
  const replacement = h.settings.saveAgent(undefined, { ...config, name: '第二验收员' }, user())
  await revise([{ ...review('first'), agent_id: replacement.id }])
  expect(sessions).toHaveLength(2)
  expect(sessions[1]).not.toBe(sessions[0])
  const split = ['left', 'right'].map(id => ({ ...review(id), agent_id: replacement.id, acceptance: id + ' 模块逐项验证' }))
  await revise(split, [{ from: ['first'], to: ['left', 'right'] }])
  const merged = { ...review('joined'), agent_id: replacement.id, acceptance: '两个模块 逐项验证' }
  await revise([merged], [{ from: ['left', 'right'], to: ['joined'] }])
  await revise([{ ...merged, id: 'alias', title: '验收', acceptance: '两个模块   逐项验证' }],
    [{ from: ['joined'], to: ['alias'] }])
  await revise([{ ...merged, id: 'new-standard', acceptance: '证书过期后模拟访问，确认拒绝且写入审计记录' }],
    [{ from: ['alias'], to: ['new-standard'] }], true)
  h.engine.dispatchVerification(id, { expected_version: read().task.version }, user())
  await h.effects.idle()
  expect(h.engine.canVerify(id)).toBe(false)
  expect(h.store.cluster.events.list(0, id, 1000).filter(e => e.type === 'verification.dispatched')).toHaveLength(2)
}, 20000)

it.each(['ready', 'blocked', 'failed', 'unconfirmed'])('rechecks whether the master can request a targeted fix and independent retest after a %s supplement', async state => {
  const paths = ['app.txt', 'stable.txt'], calls: string[] = []
  const h = deliveryHost({ async run(role, input, _, _signal, _config, session) {
    const ctx = JSON.parse(input), id = session!.resumed_thread ?? ctx.work_item.id
    session!.event('session.started', { thread_id: id })
    // The supplement is a different work item on the same verifier thread.
    const count = calls.filter(x => x === ctx.work_item.id).length
    calls.push(ctx.work_item.id)
    if (role !== 'verifier') {
      const files = (count ? paths.slice(0, 1) : paths).map(path => {
        writeFileSync(join(session!.directory, path), count ? 'fixed' : path)
        return { path, name: path }
      })
      return ready(id, { files, checks: [] })
    }
    const files: DeliveryArtifact[] = ctx.delivery_candidates
    for (const file of files) {
      const tool = { name: 'read_file', call_id: crypto.randomUUID() }
      session!.event('native.tool', { ...tool, status: 'started' })
      expect(readFileSync(join(session!.directory, file.path!), 'utf8')).toBe(
        file.path === 'app.txt' && calls.filter(c => c === 'build').length > 1 ? 'fixed' : file.path)
      session!.event('native.tool', { ...tool, status: 'completed' })
    }
    if (ctx.work_item.id === 'P5') return ready(id, { files: [], checks: count ?
      [{ ...passed(files.find(f => f.path === 'app.txt')!), resolution: '原反例在修复版本独立通过' }] : [] })
    if (calls.filter(c => c === 'P5').length > 1) return ready(id, { files: [], checks: [passed(files.find(f => f.path === 'stable.txt')!)] })
    if (state === 'unconfirmed') session!.event('native.tool', { name: 'external', call_id: 'pending', status: 'started' })
    const report = ready(id, { files: [], checks: files.map(file => file.path === 'app.txt'
      ? { ...passed(file), status: 'failed', evidence: '首次补验发现故障' } : passed(file)) })
    if (files.length === 2) report.output.state = state === 'unconfirmed' ? 'blocked' : state
    return report
  } })
  hosts.push(h)
  const start = h.prepare([{ ...maker, output_files: paths, write_paths: paths }, { ...review('P5'),
    input_files: paths.map(path => ({ from_step: 'build', path })) }]), id = start.task.id
  const read = () => h.engine.taskGroup(id, 'local-owner')
  h.effects.start()
  await h.effects.idle()
  for (const retest of [0, 1]) {
    const before = read()
    expect(before.delivery?.manifest).toBeUndefined()
    expect(h.engine.canVerify(id), JSON.stringify({ stage: before.task.stage, reason: before.task.blocker, calls,
      stages: before.delivery?.stages, last: before.delivery?.receipts?.at(-1) })).toBe(true)
    const d = h.engine.dispatchVerification(id, { expected_version: before.task.version }, user())
    const extra = h.store.tickets.get(d.task.ticket_ids.at(-1)!)!.cluster!.supplement!
    expect(extra.round).toMatchObject({ ticket_id: start.task.ticket_ids[1], retest })
    expect(extra.target_ids).toHaveLength(2)
    await h.effects.idle()
    if (state === 'unconfirmed') {
      expect(calls).toHaveLength(3)
      expect(read().delivery!.manifest).toBeUndefined()
      expect(read().task.automation?.[start.plan!.hash]?.reworks ?? 0).toBe(0)
      expect(h.engine.canVerify(id)).toBe(false)
      expect(() => h.engine.reworkSteps(id, [{ step_id: 'build', instruction: '修复 app.txt' },
        { step_id: 'P5', instruction: '复验' }], user())).toThrow()
      expect(read().task.automation?.[start.plan!.hash]?.reworks ?? 0).toBe(0)
      return
    }
    if (retest === 0) {
      expect(calls).toHaveLength(3)
      expect(read().delivery?.checks.some(c => c.status === 'failed')).toBe(true)
      expect(h.engine.canVerify(id)).toBe(false)
      h.engine.reworkSteps(id, [{ step_id: 'build', instruction: '修复 app.txt' },
        { step_id: 'P5', instruction: '独立复验 app.txt' }], user())
      await h.effects.idle()
    }
  }
  expect(calls).toEqual(['build', 'P5', expect.any(String), 'build', 'P5', expect.any(String)])
  expect(calls[2]).not.toBe(calls[5])
  expect(read().task.stage, read().task.blocker).toBe('verifying')
  expect(decideDelivery(h, id).task.stage).toBe('completed')
  const prior = read().delivery?.receipts?.find(r => r.raw_report?.delivery?.checks.some(c => c.status === 'failed'))
  expect(prior?.report_state).toBe(state)
  expect(prior?.raw_report?.delivery?.checks[0]?.evidence).toBe('首次补验发现故障')
  expect(read().task.automation?.[start.plan!.hash]).toEqual({ reworks: 1, recoveries: {} })
  expect(h.engine.canVerify(id)).toBe(false)
}, 20000)

it('repairs Web and backend in one round with separate feedback, preserving Android and its session', async () => {
  const ids = ['android', 'web', 'backend'], calls: string[] = [], fixes: Record<string, string> = {}
  const h = deliveryHost({ async run(role, input, _, _signal, _config, session) {
    const ctx = JSON.parse(input), id = session!.resumed_thread ?? ctx.work_item.id, repeat = calls.includes(id)
    calls.push(id)
    if (role !== 'verifier') {
      if (repeat) fixes[id] = ctx.rework_feedback
      writeFileSync(join(session!.directory, id), id + String(repeat))
      return ready(id, { files: [{ path: id, name: id }], checks: [] })
    }
    const checks = ctx.delivery_candidates.map((file: DeliveryArtifact) =>
      repeat || file.path === 'android' ? passed(file) : { ...passed(file), status: 'failed', evidence: file.path + '-fault' })
    return ready(id, { files: [], checks })
  } })
  hosts.push(h)
  const start = h.prepare([...ids.map(id => ({ ...maker, id, write_paths: [id], output_files: [id] })),
    { ...review('joint', ids), input_files: ids.map(path => ({ from_step: path, path })) }], undefined, ['native'], 3)
  h.effects.start()
  await h.effects.idle()
  expect(calls).toHaveLength(4)
  expect(h.engine.taskGroup(start.task.id, 'local-owner').delivery!.checks.filter(c => c.status === 'failed')).toHaveLength(2)
  h.engine.reworkSteps(start.task.id, [{ step_id: 'web', instruction: '修复 web-fault' },
    { step_id: 'backend', instruction: '修复 backend-fault' }, { step_id: 'joint', instruction: '独立核验联合场景' }], user())
  await h.effects.idle()
  const done = decideDelivery(h, start.task.id)
  expect(done.task.stage, done.task.blocker).toBe('completed')
  expect(done.task.automation?.[start.plan!.hash]?.reworks).toBe(1)
  expect(calls.filter(id => id === 'android')).toHaveLength(1)
  expect(fixes.web).toContain('web-fault')
  expect(fixes.web).not.toContain('backend-fault')
  expect(fixes.backend).toContain('backend-fault')
  expect(fixes.backend).not.toContain('web-fault')
  const repaired = done.events.find(e => e.type === 'execution.rework')?.data.ticket_ids as string[]
  expect(new Set(repaired)).toEqual(new Set(start.task.ticket_ids.slice(1)))
}, 20000)
