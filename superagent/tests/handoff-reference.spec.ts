import { afterEach, expect, it, vi } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TaskDelivery } from '../src/cluster/delivery.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { correctionProblem, isPlanCorrectionError } from '../src/cluster/plan-correction.ts'
import type { PlanStep, TaskGroupDetail } from '../src/cluster/model.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const hosts: ReturnType<typeof deliveryHost>[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const h of hosts.splice(0)) await h.close()
})

const paths = ['before.md', 'contracts.md', 'upgrade.md', 'isolation.md']
const producer: PlanStep = { id: 'red', role: 'executor', agent_id: 'executor', title: '复现', acceptance: '登记原始记录',
  depends_on: [], input_files: [], write_paths: paths, output_files: paths }
const preflight: PlanStep = { id: 'preflight', role: 'executor', agent_id: 'executor', title: '核对现场', acceptance: '核对四份原始记录',
  depends_on: ['red'], input_files: paths.map(path => ({ path, from_step: 'red' })), write_paths: [], output_files: [] }
const code = 'handoff_reference_conflict'
async function seed() {
  const calls: string[] = []
  const h = deliveryHost({ async run(_role, body, _schema, _signal, _config, session) {
    const id = JSON.parse(body).work_item.id
    calls.push(id)
    const files = id === producer.id ? paths.map(path => {
      writeFileSync(join(session!.directory, path), 'baseline')
      return { path, name: path }
    }) : []
    return { thread_id: id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '已核对', delivery: { files, checks: [] } } }
  } })
  hosts.push(h)
  const { task: { id, owner } } = h.prepare([producer])
  h.effects.start()
  await h.effects.idle()
  const done = decideDelivery(h, id)
  expect(done.task.stage).toBe('completed')
  const ids = paths.map(path => done.delivery!.artifacts.find(a => a.path === path)!.id)
  const step = { ...preflight, reference_artifact_ids: ids }
  const read = () => h.engine.taskGroup(id, owner)
  const save = (steps: PlanStep[]) => h.engine.saveTaskPlan(id, { expected_version: read().task.version, steps }, deliveryIdentity())
  const approve = (d: TaskGroupDetail) => h.engine.approveTaskStage(id, { expected_version: d.task.version, stage: 'plan',
    decision: 'approve', target_hash: d.pending_plan!.hash, execution_hash: d.pending_envelope!.hash }, deliveryIdentity())
  return { ...h, id, owner, done, calls, ids, step, read, save, approve }
}

it('rejects contradictory inherited inputs before staging a plan and reports each pair for the one correction', async () => {
  const h = await seed()
  let error: unknown
  try { h.save([h.step, { ...h.step, id: 'next' }]) } catch (e) { error = e }
  expect(error).toMatchObject({ code })
  expect(isPlanCorrectionError(error)).toBe(true)
  const fact = correctionProblem(error, [])
  for (const token of ['preflight', 'next', 'input_files', 'reference_artifact_ids', 'red', '0/0', '3/3']) expect(fact).toContain(token)
  expect(fact).not.toContain('before.md')
  expect(h.read().task).toEqual(h.done.task)
  expect(h.read().pending_plan).toBeUndefined()
  expect(h.calls).toEqual(['red'])
})

it('resolves the exact inherited versions before filtering references at handoff', async () => {
  const h = await seed()
  const delivery = new TaskDelivery(h.store, () => new Date().toISOString())
  expect(() => delivery.inputs(h.id, h.step)).toThrow(expect.objectContaining({ code, message: expect.stringContaining('before.md') }))
  expect(() => delivery.inputs(h.id, { ...h.step, input_files: [{ path: './BEFORE.md', from_step: 'red' }] }))
    .toThrow(expect.objectContaining({ code }))
  expect(() => delivery.inputs(h.id, { ...h.step, input_files: [{ path: 'before.md', from_step: 'other' }] }))
    .toThrow(expect.objectContaining({ code: 'handoff_not_ready' }))
  expect(delivery.inputs(h.id, preflight).map(a => a.id)).toEqual(h.ids)
})

it('does not confuse an older same-path reference with the latest version from the same producer', async () => {
  const h = await seed()
  const state = h.store.cluster.deliveries.get(h.id)!
  const first = state.artifacts.find(file => file.id === h.ids[0])!
  const newer = { ...first, id: crypto.randomUUID(), revision: first.revision + 1 }
  state.artifacts.push(newer)
  h.store.cluster.deliveries.save(h.id, state)
  const step = { ...preflight, reference_artifact_ids: [first.id] }
  const runtime = new TaskDelivery(h.store, () => new Date().toISOString())
  expect(runtime.inputs(h.id, step).map(file => file.id)).toEqual([newer.id, ...h.ids.slice(1)])
  expect(runtime.references(h.id, step).map(file => file.id)).toEqual([first.id])
  expect(h.save([step]).pending_plan?.steps.at(-1)?.reference_artifact_ids).toEqual([first.id])
})

it('permits a historical reference when the same logical producer is being replaced', async () => {
  const h = await seed()
  const staged = h.save([{ ...producer, acceptance: '按新标准重新登记四份记录' }, h.step])
  expect(staged.pending_plan?.inherited_tickets?.red).toBeUndefined()
  expect(staged.pending_plan?.steps.at(-1)?.reference_artifact_ids).toEqual(h.ids)
  expect(h.calls).toEqual(['red'])
})

it('rejects a contradictory meeting proposal before issuing a candidate or changing the task', async () => {
  const h = await seed()
  // The two-stage delivery fixture normally creates a legacy task without a meeting mode.
  const task = { ...h.done.task, mode: 'plan' as const }
  h.store.cluster.groups.save(task)
  const preview = (step: PlanStep) => h.engine.previewMeetingPlan({
    task_id: h.id, owner: h.owner, project_id: task.project_id!, task_version: task.version, title: '复核',
    source: { role: 'orchestrator', runtime: 'codex_app_server', thread_id: 'master', turn_id: 'proposal' },
    proposal: { steps: [step], goal: '检查数据', constraints: ['保留原稿'], deliverables: ['核查报告'], approach: '核对源文件' },
  })
  expect(() => preview(h.step)).toThrow(expect.objectContaining({ code }))
  expect(preview(preflight).plan.inherited_tickets?.red).toBe(h.done.task.ticket_ids[0])
  expect(h.read().task).toEqual(task)
})

it.each([false, true])('routes a rejected task revision through exactly one correction without approving it (fixed=%s)', async fixed => {
  const h = await seed()
  h.engine.requestTaskPlan(h.id, { expected_version: h.done.task.version, feedback: '补充预检步骤' }, deliveryIdentity())
  const corrections: string[] = []
  const master = { run: async (_role: string, input: string) => {
    const data = JSON.parse(input), correcting = data.purpose === 'plan_correction'
    if (correcting) corrections.push(data.validation_error)
    return { thread_id: 'master', turn_id: crypto.randomUUID(), output: {
      revision_request: { reason: '补充预检步骤' }, steps: [correcting && fixed ? preflight : h.step] } }
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  try {
    orchestrator.wake()
    await vi.waitFor(() => expect(['completed', 'failed']).toContain(h.read().task.planning?.state))
    const final = h.read()
    expect(corrections).toHaveLength(1)
    expect(corrections[0]).toContain(code)
    expect(final.task.planning?.state, final.task.planning?.error).toBe(fixed ? 'completed' : 'failed')
    expect(final.task.pending_revision?.stage).toBe(fixed ? 'plan' : undefined)
    if (fixed) expect(final.pending_plan?.steps.at(-1)?.input_files).toEqual(preflight.input_files)
    expect(final.plan).toEqual(h.done.plan)
    expect(final.work_items).toEqual(h.done.work_items)
    expect(h.calls).toEqual(['red'])
  } finally { orchestrator.close() }
})

it.each(['plan', 'execution'] as const)('refuses an older pending proposal at %s approval and rolls back', async stage => {
  const h = await seed()
  // Simulate a proposal already stored before the check was introduced.
  const old = vi.spyOn(TaskDelivery.prototype, 'checkRevisionInputs').mockImplementation(() => {})
  let draft = h.save([h.step])
  if (stage === 'execution') draft = h.engine.approveTaskStage(h.id, { expected_version: draft.task.version, stage: 'plan',
    decision: 'approve', target_hash: draft.pending_plan!.hash }, deliveryIdentity())
  old.mockRestore()
  expect(() => h.engine.approveTaskStage(h.id, { expected_version: draft.task.version, stage, decision: 'approve',
    target_hash: stage === 'plan' ? draft.pending_plan!.hash : draft.pending_envelope!.hash }, deliveryIdentity()))
    .toThrow(expect.objectContaining({ code }))
  const actual = h.read()
  expect(actual.task).toEqual(draft.task)
  expect(actual.approvals).toEqual(draft.approvals)
  expect(actual.grant).toEqual(h.done.grant)
  expect(h.calls).toEqual(['red'])
})

it('blocks a legacy approved plan before launch and rechecks its inputs on manual resume', async () => {
  const h = await seed()
  const old = vi.spyOn(TaskDelivery.prototype, 'checkRevisionInputs').mockImplementation(() => {})
  const staged = h.save([h.step])
  h.approve(staged)
  old.mockRestore()
  await h.effects.idle()
  const blocked = h.read()
  expect(blocked.plan).toEqual(staged.pending_plan)
  expect(blocked.task.blocked_items?.[0]).toMatchObject({ kind: 'preflight', step_id: 'preflight',
    diagnostic: { phase: 'handoff', code, message: expect.stringContaining('before.md'), resume_when: expect.stringContaining('重新确认') } })
  expect(h.engine.taskResumeEligibility(h.id, h.owner)).toMatchObject({ ok: false, code })
  expect(blocked.work_items.find(t => t.step_id === 'preflight')?.attempts).toBe(0)
  expect(h.calls).toEqual(['red'])
})

it('checks inheritance through two plan changes and hands off the original files without rerunning the producer', async () => {
  const h = await seed()
  h.approve(h.save([{ ...preflight, id: 'first' }]))
  await h.effects.idle()
  const second = decideDelivery(h, h.id)
  expect(second.task.stage, second.task.blocker).toBe('completed')
  expect(() => h.save([h.step])).toThrow(expect.objectContaining({ code }))
  h.approve(h.save([preflight]))
  await h.effects.idle()
  const third = h.read()
  expect(third.task.stage, third.task.blocker).toBe('verifying')
  expect(third.plan?.inherited_tickets?.red).toBe(h.done.task.ticket_ids[0])
  expect(h.calls).toEqual(['red', 'first', 'preflight'])
  const ticket = h.store.tickets.get(third.work_items.find(t => t.step_id === 'preflight')!.id)!
  expect(ticket.assignments[0]?.input_artifact_ids).toEqual(h.ids)
})
