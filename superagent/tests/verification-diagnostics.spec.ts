import { afterEach, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { rmdirSync, writeFileSync } from 'node:fs'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { TaskDelivery } from '../src/cluster/delivery.ts'
import { ClusterError, type PlanStep } from '../src/cluster/model.ts'
import { correctionProblem } from '../src/cluster/plan-correction.ts'
import { checkPlanReviewers } from '../src/cluster/verification-scope.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'

const hosts: ReturnType<typeof deliveryHost>[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const h of hosts.splice(0)) await h.close()
})
const build = { id: 'build', role: 'executor', title: '打包', acceptance: '交接脚本', depends_on: [],
  output_files: ['start', 'stop', 'config', 'notes'] }
const verify = { id: 'review', role: 'verifier', agent_id: 'verifier', title: '终验', acceptance: '独立测试', depends_on: ['build'],
  input_files: build.output_files.map(path => ({ path, from_step: build.id })), write_paths: [] }
const changes = ['design.html', 'one.svg', 'two.svg', 'three.svg', 'four.svg']
const reply = (id: string, delivery: unknown) => ({ thread_id: id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '实测报告', delivery } })
async function seed(action?: (ctx: any, root: string) => void) {
  const h = deliveryHost({ run: async (_, input, _schema, _signal, _config, session) => {
    const ctx = JSON.parse(input), id = ctx.work_item.id, root = session!.directory
    if (ctx.work_item.role === 'verifier' && ctx.work_item.depends_on.length) {
      action?.(ctx, root)
      return reply(id, { files: [], checks: ctx.delivery_candidates.map((f: any) => ({ artifact_id: f.id, sha256: f.sha256,
        status: 'passed', method: '独立启动测试', evidence: '预期与实际一致' })) })
    }
    const paths = id === 'old' ? ['first.txt', 'second.txt'] : id === 'report' ? ['history.md'] : build.output_files
    return reply(id, { files: paths.map(path => { writeFileSync(join(root, path), id); return { path, name: path } }), checks: [] })
  } })
  hosts.push(h)
  const first = h.prepare([{ ...build, id: 'old', output_files: ['first.txt', 'second.txt'] },
    { ...verify, id: 'report', depends_on: [], input_files: [], write_paths: ['history.md'], output_files: ['history.md'] }])
  h.effects.start()
  await h.effects.idle()
  const id = first.task.id, done = decideDelivery(h, id)
  expect(done.task.stage, done.task.blocker).toBe('completed')
  const revised = h.engine.requestTaskPlan(id, { expected_version: done.task.version, feedback: '使用历史资料' }, deliveryIdentity())
  revised.task.planning!.state = 'completed'
  h.store.cluster.groups.save(revised.task)
  const ids = done.delivery!.artifacts.map(f => f.id)
  const own = done.delivery!.artifacts.find(f => f.agent_id === 'verifier')!.id
  const actual = ids.filter(i => i !== own)
  return { ...h, id, ids, own, actual, revised, run: (step: PlanStep) => h.prepare([build, step], revised),
    detail: () => h.engine.taskGroup(id, 'local-owner') }
}

it('identifies both steps in a self-review without forwarding the host remedy or private member data', () => {
  const member = 'worker_private'
  let failure: unknown
  try {
    checkPlanReviewers([{ ...build, role: 'verifier', agent_id: member }, { ...verify, agent_id: member }], [])
  } catch (error) { failure = error }
  expect(failure).toMatchObject({ code: 'verification_not_independent', message: expect.stringContaining('成果制作成员不能验收自己的成果') })
  const problem = correctionProblem(failure, [])
  for (const expected of ['review', 'agent_id', member, '上游步骤', 'build']) expect(problem).toContain(expected)
  expect(problem).not.toMatch(/另选|改列|历史版本|reference_artifact_ids/)
  expect(correctionProblem(failure, [member])).not.toContain(member)
})

it('rejects a mixed historical self-review before approval, then hands off four inputs, two repeat targets and one reference', async () => {
  let received: any
  const h = await seed(ctx => { received = ctx })
  expect(() => h.run({ ...verify, reuse_artifact_ids: h.ids })).toThrow('成果制作成员不能验收自己的成果')
  expect(() => h.run({ ...verify, reference_artifact_ids: [h.own], reuse_artifact_ids: h.ids })).toThrow('同时列为')
  expect(() => h.run({ ...verify, input_files: [], reference_artifact_ids: [h.own] })).toThrow('没有实际验收对象')
  expect(() => h.prepare([{ ...build, reuse_artifact_ids: [h.own] }, { ...verify, reference_artifact_ids: [h.own] }], h.revised))
    .toThrow('本轮复用成果')
  expect(() => h.run({ ...verify, reference_artifact_ids: ['not-in-task'] })).toThrow('复用成果')
  expect(h.detail().task.version).toBe(h.revised.task.version)
  h.run({ ...verify, reference_artifact_ids: [h.own], reuse_artifact_ids: h.actual })
  await h.effects.idle()
  const final = decideDelivery(h, h.id)
  expect(final.task.stage, final.task.blocker).toBe('completed')
  expect(received.delivery_candidates).toHaveLength(6)
  expect(received.reference_artifacts.map((a: any) => a.id)).toEqual([h.own])
  expect(received.file_handoff).toContainEqual(expect.objectContaining({ artifact_id: h.own, purpose: 'reference', revision: 1 }))
  expect(final.delivery!.receipts![0]!.inputs).toHaveLength(6)
  expect(final.delivery!.manifest!.artifact_ids).not.toContain(h.own)
  expect(final.delivery!.checks).toHaveLength(6)
  expect(final.delivery!.artifacts).toHaveLength(7)
})

it('rejects a claimed reference as a check, including the direct host registration path', async () => {
  const h = await seed(ctx => ctx.delivery_candidates.push(...ctx.reference_artifacts))
  h.run({ ...verify, reference_artifact_ids: [h.own], reuse_artifact_ids: h.actual })
  await h.effects.idle()
  const final = h.detail()
  expect(final.task.stage).toBe('waiting_input')
  expect(final.delivery!.checks).toHaveLength(0)
  expect(final.task.blocked_items?.[0]?.diagnostic).toMatchObject({ phase: 'report', code: 'verification_scope' })
  const t = h.store.tickets.get(final.work_items.find(i => i.role === 'verifier')!.id)!
  const file = final.delivery!.artifacts.find(f => f.id === h.own)!
  const delivery = new TaskDelivery(h.store, () => new Date().toISOString())
  expect(() => delivery.capture(t, t.assignments.at(-1)!.id, { summary: 'forged',
    verification: { inputs: [file], review: [], incidents: [] } })).toThrow('历史参考资料')
})

it('repairs a rejected draft once without approving the changed scope or replaying any work', async () => {
  const h = await seed()
  const proposal = (corrected: boolean) => ({
    revision_request: { base_hash: h.revised.plan!.hash, reason: '旧版仅用作参考及复验', links: [{ from: ['old', 'report'], to: [] }] },
    title: '复核', execution: { runtime: 'agent_profiles', working_directory: h.directory, tools: ['native'],
      network_access: false, max_workers: 1, external_data: '隔离' },
    steps: [build, { ...verify, reuse_artifact_ids: corrected ? h.actual : h.ids,
      reference_artifact_ids: corrected ? [h.own] : [] }],
  })
  const corrections: any[] = []
  const master = { run: async (_role: string, input: string) => {
    const data = JSON.parse(input), correcting = data.purpose === 'plan_correction'
    if (correcting) corrections.push(data)
    return { thread_id: 'master', turn_id: crypto.randomUUID(), output: proposal(correcting) }
  } }
  h.revised.task.planning!.state = 'queued'
  h.store.cluster.groups.save(h.revised.task)
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  try {
    orchestrator.wake()
    await vi.waitFor(() => expect(['completed', 'failed']).toContain(h.detail().task.planning?.state))
    const final = h.detail()
    expect(final.task.pending_revision?.stage, final.task.planning?.error).toBe('plan')
    expect(corrections).toHaveLength(1)
    for (const expected of ['review', 'verifier', '历史版本', h.own])
      expect(corrections[0].validation_error).toContain(expected)
    expect(corrections[0].validation_error + corrections[0].instruction).not.toMatch(/另选|另列|改列|改由|reference_artifact_ids/)
    expect(corrections[0].artifact_sources).toContainEqual(expect.objectContaining({ id: h.own, agent_id: 'verifier' }))
    expect(final.pending_plan?.steps[1]?.reference_artifact_ids).toEqual([h.own])
    expect(final.work_items).toEqual(h.revised.work_items)
    expect(final.grant?.revoked_at).toBeTruthy()
  } finally { orchestrator.close() }
})

it.each(['fixed', 'rejected', 'duplicate'])('ordinary revision preserves the active grant and only corrects eligible verifier errors (%s)', async mode => {
  const worker = vi.fn<Reasoner['run']>(async () => { throw new Error('unexpected execution') })
  const h = deliveryHost({ run: worker })
  hosts.push(h)
  const start = h.prepare([{ ...build, id: 'setup', output_files: [] }, build, verify])
  const id = start.task.id, read = () => h.engine.taskGroup(id, 'local-owner')
  h.engine.requestTaskPlan(id, { expected_version: start.task.version, feedback: '独立验收时记录检查结果到 checks.md' }, deliveryIdentity())
  // The edit is at index 0, but it inherits its role and dependencies from steps[2].
  const edit = { id: verify.id, output_files: ['checks.md'], write_paths: ['checks.md'] }
  const run = vi.fn<Reasoner['run']>(async (_role, input) => ({
    thread_id: 'master', turn_id: crypto.randomUUID(), output: {
      revision_request: { reason: '保留独立验收报告' },
      steps: mode === 'duplicate' ? [edit, edit]
        : [mode === 'fixed' && JSON.parse(input).purpose === 'plan_correction' ? { ...edit, output_files: [] } : edit],
    },
  }))
  const orchestrator = new Orchestrator(h.store, h.engine, { run }, { run }, h.effects, undefined, h.dispatcher)
  try {
    orchestrator.wake()
    await vi.waitFor(() => expect(['completed', 'failed']).toContain(read().task.planning?.state))
    const final = read()
    expect(final.plan).toEqual(start.plan)
    expect(final.grant).toEqual(start.grant)
    expect(final.work_items).toEqual(start.work_items)
    expect(final.approvals).toEqual(start.approvals)
    expect(worker).not.toHaveBeenCalled()
    if (mode === 'duplicate') {
      expect(run).toHaveBeenCalledTimes(1)
      expect(final.task.planning).toMatchObject({ state: 'failed', diagnostic: { code: 'revision_conflict' } })
      expect(final.task.planning?.error).toContain('第 1、2 步')
      expect(final.pending_plan).toBeUndefined()
      return
    }
    expect(run, final.task.planning?.error).toHaveBeenCalledTimes(2)
    const correction = JSON.parse(run.mock.calls[1]![1])
    expect(correction).toMatchObject({ purpose: 'plan_correction', rejected_plan: { steps: [edit] }, revision_instruction: expect.any(String) })
    expect(run.mock.calls[1]![5]).toBeUndefined()
    expect(correction.previous_plan.map((step: PlanStep) => step.id)).toEqual(['setup', 'build', 'review'])
    if (mode === 'fixed') {
      expect(final.task.pending_revision?.stage, final.task.planning?.error).toBe('plan')
      expect(final.pending_plan?.changes).toMatchObject({ base_hash: start.plan!.hash, changed: ['review'] })
      expect(final.pending_plan?.steps[2]).toMatchObject({ ...verify, output_files: [], write_paths: ['checks.md'] })
    } else {
      expect(final.task.planning?.state).toBe('failed')
      expect(final.pending_plan).toBeUndefined()
    }
    for (const expected of ['review', 'output_files[0]', 'write_paths[0]'])
      expect(correction.validation_error).toContain(expected)
    expect(correction.validation_error).not.toContain('setup')
    expect(correction.validation_error + correction.instruction).not.toMatch(/制作步骤|请修正独立验收步骤|若属正式交付|改由独立成员/)
  } finally { orchestrator.close() }
})

it('supplements only the missing file and preserves prior checks and the single supplement budget', async () => {
  const calls: string[][] = []
  const h = await seed(ctx => {
    calls.push(ctx.delivery_candidates.map((c: any) => c.path))
    ctx.delivery_candidates = ctx.delivery_candidates.filter((f: any) => calls.length === 1 ? f.path !== 'notes' : f.path === 'notes')
  })
  h.run({ ...verify, reference_artifact_ids: [h.own], reuse_artifact_ids: h.actual })
  await h.effects.idle()
  const before = h.detail()
  expect(before.task.stage).toBe('verifying')
  expect(before.delivery!.checks).toHaveLength(5)
  h.engine.dispatchVerification(h.id, { expected_version: before.task.version, step_id: 'review', instruction: '只复核 notes' }, deliveryIdentity())
  await h.effects.idle()
  const after = decideDelivery(h, h.id)
  expect(after.task.stage, after.task.blocker).toBe('completed')
  expect(calls).toHaveLength(2)
  expect(new Set(calls[1])).toEqual(new Set(calls[0])) // the full approved handoff remains available
  expect(after.delivery!.manifest!.check_ids).toHaveLength(6)
  expect(after.delivery!.manifest!.check_ids).toEqual(expect.arrayContaining(before.delivery!.checks.map(c => c.id)))
  expect(h.engine.canVerify(h.id)).toBe(false)
})

it('rejects a legacy self-review at dispatch even when the approved plan predates the check', async () => {
  const h = await seed()
  const dispatch = vi.spyOn(h.effects, 'kick').mockImplementation(() => {})
  const snapshot = h.run({ ...verify, reuse_artifact_ids: h.actual })
  const legacy = snapshot.plan!
  legacy.steps[1]!.reuse_artifact_ids = h.ids
  h.store.db.prepare('UPDATE cluster_plan SET value=? WHERE id=?').run(JSON.stringify(legacy), legacy.id)
  let explanations = 0
  const master = { run: async (_role: string, input: string) => {
    const context = JSON.parse(input)
    if (context.purpose === 'execution_preflight_failure') {
      // A peer completion updates scheduling while an explanation is being written.
      if (!explanations++) h.engine.dispatchTaskGroup(h.id)
    }
    return { thread_id: 'master', turn_id: crypto.randomUUID(), output: { reply: '核对冲突 ' + explanations } }
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  try {
    dispatch.mockRestore()
    h.effects.kick()
    await h.effects.idle()
  } finally { orchestrator.close() }
  const blocked = h.detail()
  expect(explanations).toBe(2)
  expect(blocked.task.reply).toBe('核对冲突 2')
  expect(blocked.task.blocked_items?.[0]).toMatchObject({ kind: 'preflight', diagnostic: { code: 'verification_not_independent' } })
  expect(blocked.work_items[1]?.attempts).toBe(0)
  expect(h.engine.taskResumeEligibility(h.id, 'local-owner')).toMatchObject({ ok: false, code: 'verification_not_independent' })
  expect(blocked.plan?.steps[1]?.reuse_artifact_ids).toEqual(h.ids)
  expect(blocked.delivery!.checks).toHaveLength(0)
})

it('audits a changed reference without turning it into a check or a version target', async () => {
  const h = await seed((_ctx, root) => writeFileSync(join(root, 'history.md'), 'changed'))
  h.run({ ...verify, reference_artifact_ids: [h.own], reuse_artifact_ids: h.actual })
  await h.effects.idle()
  const final = h.detail()
  expect(final.task.stage).toBe('verifying')
  expect(final.delivery?.incidents).toContainEqual(expect.objectContaining({ path: 'history.md', kind: 'unresolved' }))
  expect(final.delivery?.checks).toHaveLength(6)
  expect(final.delivery?.checks.some(c => c.artifact_id === h.own || c.review_reason)).toBe(false)
  expect(final.delivery?.receipts?.[0]?.inputs.some(i => i.artifact_id === h.own)).toBe(false)
  expect(final.delivery?.manifest).toBeUndefined()
})

it('does not implicitly hand off a different step’s historical deliverable to a legacy reviewer', async () => {
  let received: string[] = []
  const h = await seed(ctx => { received = ctx.delivery_candidates.map((f: any) => f.id) })
  h.prepare([{ ...build, reuse_artifact_ids: h.actual }, { ...verify, input_files: undefined }], h.revised)
  await h.effects.idle()
  expect(received).toHaveLength(4)
  expect(received.some(id => h.ids.includes(id))).toBe(false)
  expect(h.detail().delivery!.checks).toHaveLength(4)
  expect(h.detail().task.stage).toBe('verifying')
  const delivery = new TaskDelivery(h.store, () => new Date().toISOString())
  expect(delivery.supplementTargets(h.detail().task).map(f => f.id)).toEqual(received)
})

it('retains the redacted exception, actual observations and impact after registration rolls back, including master input', async () => {
  const h = await seed((ctx, root) => {
    for (const path of changes) writeFileSync(join(root, path), 'external')
    rmdirSync(join(root, ctx.verify_scratch_dir))
  })
  const calls: any[] = []
  const master = { run: async (_role: string, input: string) => {
    calls.push(JSON.parse(input))
    return { thread_id: 'master', turn_id: 'reply', output: { reply: '登记失败，先核实影响', questions: [] } }
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  try {
    const original = h.engine.recordTaskOutput.bind(h.engine)
    vi.spyOn(h.engine, 'recordTaskOutput').mockImplementation((...args) => {
      original(...args)
      if (args[2].verification) throw new ClusterError(409, 'verification_scope', '登记版本不符，password=private-value')
    })
    h.prepare([build, { ...verify, reference_artifact_ids: [h.own], reuse_artifact_ids: h.actual },
      { id: 'publish', title: '汇总', role: 'executor', acceptance: '实际通过后汇总', depends_on: [verify.id] }], h.revised)
    await h.effects.idle()
    const final = h.detail()
    expect(final.task.blocker).toContain('登记版本不符')
    expect(final.task.blocker).toContain('5 处变化')
    expect(final.task.blocker).not.toContain('private-value')
    const blocked = final.task.blocked_items![0]!
    expect(blocked.affected_steps).toEqual(['publish'])
    expect(blocked.diagnostic).toMatchObject({ phase: 'registration', code: 'verification_scope', affected_ids: [], review: [], partial: false })
    expect(blocked.diagnostic!.changed_paths.sort()).toEqual([...changes].sort())
    expect(blocked.diagnostic!.rejected_submission?.artifact_ids).toHaveLength(6)
    expect(blocked.resume_when).toContain('登记未提交')
    expect(final.delivery!.incidents).toHaveLength(5)
    expect(final.delivery!.checks).toHaveLength(0)
    expect(final.delivery!.receipts).toBeUndefined()
    const context = calls.find(row => row.purpose === 'master_communication')
    expect(context?.blocked_items[0].diagnostic.code).toBe('verification_scope')
    expect(context?.available_controls).not.toContain('resume_stalled')
    expect(context?.recovery.side_effects).toBe('external_or_unknown')
    expect(JSON.stringify([context, final.events])).not.toContain('private-value')
    expect(final.events.some(e => e.type === 'execution.diagnostic' && e.data.code === 'verification_scope')).toBe(true)
  } finally { orchestrator.close() }
})
