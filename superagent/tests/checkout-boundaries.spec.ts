/** Use the normal dispatcher, task memory and effects with synthetic model replies and isolated SQLite files. */
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { TaskDelivery } from '../src/cluster/delivery.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const shutdown: (() => Promise<void>)[] = []
afterEach(async () => { for (const stop of shutdown.splice(0)) await stop() })

type Host = ReturnType<typeof deliveryHost>
const reply = (output: unknown, thread_id: string) => ({ output, thread_id, turn_id: crypto.randomUUID() })
const deliver = { control: 'deliver_with_issues', reply: '联合核对仍有一项失败，现交付原样报告。', questions: [] }
const targets = [{ step_id: 'a', instruction: '只修正第一项' }]

async function setup(decide?: (ctx: any, h: Host, id: string) => object) {
  const calls: string[] = [], decisions: any[] = []
  const h = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    const ctx = JSON.parse(input), step = ctx.work_item.id
    calls.push(step)
    const thread = session!.resumed_thread ?? step
    if (role === 'verifier') return reply({ state: 'ready', summary: '独立结论原文', delivery: { files: [],
      checks: ctx.delivery_candidates.map(({ id, sha256, path }: any) => ({ artifact_id: id, sha256,
        status: path === 'a.txt' ? 'failed' : 'passed', method: 'read', evidence: '只读核对' })) } }, thread)
    writeFileSync(join(session!.directory, step + '.txt'), step + (ctx.rework_feedback ? 2 : 1))
    return reply({ state: 'ready', summary: step, delivery: { files: [{ name: step, path: step + '.txt' }], checks: [] } }, thread)
  } })
  const master: Reasoner = { async run(_role, input) {
    const ctx = JSON.parse(input)
    decisions.push(ctx)
    return reply({ response: decide!(ctx, h, id) }, 'master')
  } }
  const controller = decide && new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  shutdown.push(async () => { controller?.close(); await h.close() })
  const pair = ['a', 'b']
  const id = h.prepare([
    ...pair.map(id => ({ id, title: id, acceptance: id, role: 'executor', depends_on: [],
      write_paths: [id + '.txt'], output_files: [id + '.txt'] })),
    { id: 'joint', title: '核对两项', acceptance: '独立核对', role: 'verifier', depends_on: pair, write_paths: [],
      input_files: pair.map(from_step => ({ from_step, path: from_step + '.txt' })) },
  ], undefined, ['native'], 2).task.id
  h.effects.start(); await h.effects.idle()
  return { ...h, id, controller, calls, decisions, read: () => h.engine.taskGroup(id, 'local-owner') }
}

it('allows an explicit raw report lookup in the pre-delivery turn and never runs it again after recovery', async () => {
  const h = await setup(ctx => ctx.execution_records ? deliver : { action: 'read_execution_records', kind: 'verification', detail: true })
  expect(h.decisions.map(c => c.source)).toEqual(['delivery.decision', 'delivery.decision'])
  expect(h.decisions[0].delivery.receipts[0].raw_report).toBeUndefined()
  const raw = h.decisions[1].execution_records[0].result.items[0].raw_report
  expect(raw.summary).toBe('独立结论原文')
  expect(raw.delivery.checks.map((c: any) => c.status).sort()).toEqual(['failed', 'passed'])
  expect(h.read().delivery!.receipts![0]!.raw_report).toEqual(raw)
  expect(h.read().task.stage).toBe('completed')
  h.controller!.recover()
  await h.effects.idle()
  expect(h.decisions).toHaveLength(2)
  expect(h.read().events.filter(e => e.type === 'delivery.completed')).toHaveLength(1)
})

it('refuses a partial selection after a different member of the jointly verified pair changes on disk during the decision', async () => {
  const h = await setup((_ctx, host, id) => {
    const file = host.store.cluster.deliveries.get(id)!.artifacts.find(f => f.path === 'a.txt')!
    writeFileSync(join(host.directory, 'b.txt'), 'external edit')
    return { ...deliver, artifact_ids: [file.id] }
  })
  expect(h.decisions).toHaveLength(1)
  expect(h.read().task.stage).toBe('verifying')
  expect(h.read().delivery!.manifest).toBeUndefined()
  expect(h.read().grant!.revoked_at).toBeUndefined()
})

it.each(['grant', 'configuration'])('refuses to authenticate a completed verifier attempt bound to a foreign %s', async field => {
  const h = await setup()
  const ticket = h.store.tickets.get(h.read().task.ticket_ids.at(-1)!)!
  expect(ticket.cluster!.stepId).toBe('joint')
  const native = ticket.assignments.at(-1)!.native!
  if (field === 'grant') native.execution!.grant_id = 'another-grant'
  else native.configuration_hash = 'another-configuration'
  h.store.tickets.save(ticket)
  expect(() => decideDelivery(h, h.id, 'deliver_with_issues')).toThrow('批准记录')
  expect(() => h.engine.reworkSteps(h.id, targets, deliveryIdentity())).toThrow('批准记录')
  expect(() => h.engine.dispatchVerification(h.id, { expected_version: h.read().task.version, step_id: 'joint' }, deliveryIdentity())).toThrow('批准记录')
  expect(h.calls).toHaveLength(3)
  expect(h.read().delivery!.manifest).toBeUndefined()
})

it('commits exactly one manifest on command replay and rejects different scopes under the same key', async () => {
  const h = await setup(), task = h.read().task, identity = deliveryIdentity()
  const basis = new TaskDelivery(h.store, () => '').decisionBasis(task)
  const decision = { action: 'deliver_with_issues' as const, explanation: deliver.reply, basis,
    at: new Date().toISOString(), thread_id: 'master', turn_id: 'one' }
  const run = (selection?: string[]) => h.engine.deliverTask(h.id, task.version, decision, selection, identity)
  const file = h.read().delivery!.artifacts[0]!.id
  for (const scope of [[], [file, file], [file, 'another-task-file']]) {
    expect(() => run(scope)).toThrow('交付范围')
    expect(h.read().delivery!.manifest).toBeUndefined()
  }
  const manifest = run().delivery!.manifest!
  expect(run().delivery!.manifest).toEqual(manifest)
  expect(() => run(manifest.artifact_ids.slice(0, 1))).toThrow()
  expect(h.read().events.filter(e => e.type === 'delivery.completed')).toHaveLength(1)
})

it('rejects a controller response that attempts to submit its own replacement verification report', async () => {
  const h = await setup(ctx => ({ ...deliver, raw_report: { summary: '篡改结论', delivery: { checks:
    ctx.current_artifacts.map((artifact_id: string) => ({ artifact_id, status: 'passed' })) } } }))
  expect(h.decisions).toHaveLength(1)
  const result = h.read()
  expect(result.task.stage).toBe('verifying')
  expect(result.delivery!.manifest).toBeUndefined()
  expect(result.delivery!.receipts![0]!.raw_report!.summary).toBe('独立结论原文')
  expect(result.delivery!.receipts![0]!.raw_report!.delivery!.checks.map(c => c.status).sort()).toEqual(['failed', 'passed'])
})

it('supplement and rework retries do not spend another allowance or launch another assignment', async () => {
  const h = await setup(), first = deliveryIdentity(), second = deliveryIdentity()
  const request = { expected_version: h.read().task.version, step_id: 'joint', instruction: '重查第一项' }
  const verify = () => h.engine.dispatchVerification(h.id, request, first)
  verify(); verify()
  await h.effects.idle()
  verify()
  expect(h.read().events.filter(e => e.type === 'verification.dispatched')).toHaveLength(1)
  expect(h.calls).toHaveLength(4)
  expect(() => h.engine.dispatchVerification(h.id, { ...request, expected_version: h.read().task.version }, deliveryIdentity())).toThrow()
  const before = h.read().delivery!
  const old = before.artifacts.find(f => f.path === 'b.txt')!
  const checks = before.checks.filter(c => c.artifact_id === old.id)
  expect(checks.map(c => c.status)).toEqual(['passed', 'passed'])
  const rework = () => h.engine.reworkSteps(h.id, [{ step_id: 'b', instruction: '调整第二项' }], second)
  rework(); rework()
  await h.effects.idle()
  rework()
  expect(h.read().events.filter(e => e.type === 'execution.rework')).toHaveLength(1)
  expect(h.read().task.automation![h.read().plan!.hash]!.reworks).toBe(1)
  expect(h.calls.slice(4)).toEqual(['b'])
  // Both positive checks belong to the old bytes. The controller may ship the new
  // bytes with a disclosure, without claiming that either old check passed them.
  const end = decideDelivery(h, h.id, 'deliver_with_issues').delivery!
  const replacement = end.artifacts.find(f => f.replaces === old.id)!
  expect(replacement.sha256).not.toBe(old.sha256)
  expect(end.manifest!.artifact_ids).toContain(replacement.id)
  expect(end.manifest!.artifact_ids).not.toContain(old.id)
  for (const check of checks) {
    expect(end.manifest!.check_ids).not.toContain(check.id)
    expect(end.checks).toContainEqual(check)
  }
})

it.each(['rework_steps', 'dispatch_verification'])('a revoked grant prevents %s even while the controller is returning', async control => {
  const h = await setup((_ctx, host, id) => {
    host.store.cluster.grants.revoke(host.store.cluster.groups.get(id)!.grant_id!, new Date().toISOString())
    return { reply: '核查第一项。', questions: [], control, ...(control === 'rework_steps' ? { targets } : { verification_step_id: 'joint' }) }
  })
  expect(h.decisions[0].available_controls).toContain(control)
  expect(h.read().events.filter(e => ['verification.dispatched', 'execution.rework'].includes(e.type))).toEqual([])
  expect(h.calls).toHaveLength(3)
})

it.each(['rework_steps', 'dispatch_verification'])('drops %s if the joint verifier loses its confirmed exit during the decision', async control => {
  const h = await setup((_ctx, host, id) => {
    if (_ctx.automation?.reworks || _ctx.work_items.length !== 3) return { control: null, reply: '停止后续派发。', questions: [] }
    const ticket = host.store.tickets.get(host.store.cluster.groups.get(id)!.ticket_ids.at(-1)!)!
    ticket.assignments.at(-1)!.native!.exit_unknown = true
    host.store.tickets.save(ticket)
    return { reply: '核查第一项。', questions: [], control, ...(control === 'rework_steps' ? { targets } : { verification_step_id: 'joint' }) }
  })
  expect(h.decisions[0].available_controls).toContain(control)
  expect(h.read().events.filter(e => ['verification.dispatched', 'execution.rework'].includes(e.type)).map(e => e.type)).toEqual([])
  expect(h.calls).toHaveLength(3)
})
