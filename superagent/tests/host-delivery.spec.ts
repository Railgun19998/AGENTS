/** Isolated host, real draft, approval, dispatch, file versions and controller commands. */
import { afterEach, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { TaskDelivery } from '../src/cluster/delivery.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { correctionProblem, isPlanCorrectionError } from '../src/cluster/plan-correction.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import type { DeliveryArtifact } from '../src/cluster/delivery-model.ts'

const hosts: ReturnType<typeof deliveryHost>[] = []
afterEach(async () => { for (const host of hosts.splice(0)) await host.close() })
const answer = (output: unknown) => ({ output, thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID() })
const producer: PlanStep = { id: 'a', title: '制作', role: 'executor', acceptance: '主文件', depends_on: [],
  write_paths: ['a.txt', 'b.txt'], output_files: ['a.txt'] }
const verifier: PlanStep = { id: 'check', title: '核对', role: 'verifier', acceptance: '核对', depends_on: ['a'], write_paths: [] }

async function setup(mode: 'required' | 'optional' | 'joint' | 'incident') {
  const h = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    if (role === 'verifier') {
      const files: DeliveryArtifact[] = JSON.parse(input).delivery_candidates
      if (mode === 'incident') writeFileSync(join(session!.directory, 'unknown.txt'), 'unknown')
      return answer({ state: 'ready', summary: '合成验证报告', delivery: { files: [],
        checks: files.map(f => ({ artifact_id: f.id, sha256: f.sha256, method: '实测', status: 'passed', evidence: '内容' })),
        scenarios: mode !== 'joint' ? [] : [{ item_id: 'both', artifact_ids: files.map(f => f.id), method: '联合实测',
          status: 'passed', environment: 'real', cases: 1, input: 'a,b', actual: 'ok', expected: 'ok', reproduce: 'read', untested: 'none' }] } })
    }
    const files = ['a.txt', 'b.txt'].map(path => {
      writeFileSync(join(session!.directory, path), path)
      return { path, name: path }
    })
    return answer({ state: 'ready', summary: '完成', delivery: { files, checks: [] } })
  } })
  hosts.push(h)
  const steps: PlanStep[] = [mode === 'required' ? { ...producer, output_files: ['a.txt', 'b.txt'] } : producer]
  if (mode === 'joint' || mode === 'incident') steps.push(mode === 'joint' ?
    { ...verifier, acceptance_items: [{ id: 'both', outcome: '联合核对' }] } : verifier)
  const id = h.prepare(steps).task.id
  h.effects.start()
  await h.effects.idle()
  const { task, delivery } = h.engine.taskGroup(id, 'local-owner')
  expect(task.stage, task.blocker).toBe('verifying')
  const check = new TaskDelivery(h.store, () => new Date().toISOString())
  const [a, b] = ['a.txt', 'b.txt'].map(path => delivery!.artifacts.find(f => f.path === path)!.id) as [string,string]
  const decide = (selection?: string[]) => h.engine.deliverTask(id, task.version, {
    action: 'deliver_with_issues', thread_id: 'master', turn_id: 'test', at: new Date().toISOString(),
    explanation: '仅选择符合范围的成果', basis: check.decisionBasis(task),
  }, selection, deliveryIdentity())
  return { ...h, id, task, check, decide, a, b }
}

it('23 offers a scoped decision to the master when a non-required candidate changes', async () => {
  const h = await setup('optional')
  writeFileSync(join(h.directory, 'b.txt'), 'changed')
  const seen: any[] = []
  const master = { async run(_role: string, input: string) {
    const ctx = JSON.parse(input)
    seen.push(ctx)
    return answer({ response: { reply: '交付合格文件，列明未选项', control: 'deliver', artifact_ids: [h.a], forward: null } })
  } }
  const controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  try {
    controller.message(h.id, { text: '请按合格的独立清单交付' }, deliveryIdentity())
    await h.effects.idle()
    const context = seen.find(c => c.purpose === 'task_message')
    expect(context.available_controls).toContain('deliver')
    expect(context.delivery_preflight.selection).toMatchObject({ required_ids: [h.a], selectable_ids: [h.a],
      excluded: [{ artifact_id: h.b, reason: expect.any(String) }] })
    const detail = h.engine.taskGroup(h.id, h.task.owner)
    expect(detail.delivery!.manifest?.artifact_ids, JSON.stringify(detail.events.slice(-2))).toEqual([h.a])
    expect(detail.delivery!.manifest?.host_notes?.join(' ')).toContain('b.txt')
    expect(detail.delivery!.manifest?.master_decision?.explanation).toBe('交付合格文件，列明未选项')
    expect(detail.events.findLast(e => e.type === 'conversation.replied')?.data.reply).toBe('交付合格文件，列明未选项')
  } finally { controller.close() }
})

it('23 permits a verified selection of extra outputs only when the decision names its exact scope', async () => {
  const { a, b, check, decide, directory, task } = await setup('optional')
  writeFileSync(join(directory, 'b.txt'), 'changed')
  expect(() => decide()).toThrow(/变化/)
  expect(() => decide([b])).toThrow(/变化/)
  expect(() => decide([a, a])).toThrow()
  expect(() => decide([a, 'unknown'])).toThrow()
  expect(check.deliveryOptions(task)).toMatchObject({
    required_ids: [a], selectable_ids: [a], excluded: [{ artifact_id: b, reason: expect.any(String) }],
  })
  const manifest = decide([a]).delivery!.manifest!
  expect(manifest.artifact_ids).toEqual([a])
  expect(manifest.host_notes?.join(' ')).toContain('b.txt')
  expect(manifest.master_decision?.explanation).toBe('仅选择符合范围的成果')
})

it.each(['required','joint'] as const)('23 never evades a %s obligation by shrinking scope', async mode => {
  const { a, decide } = await setup(mode)
  expect(() => decide([a])).toThrow(/必交|联合/)
})

it('23 keeps the unreviewed incident visible even when only the required file is selected', async () => {
  const { a, decide } = await setup('incident')
  const detail = decide([a])
  expect(detail.delivery?.manifest?.artifact_ids).toEqual([a])
  expect(detail.delivery?.manifest?.host_notes).toEqual(expect.arrayContaining([
    expect.stringContaining('文件变化待复核'), expect.stringContaining('b.txt')]))
  expect(detail.delivery?.unresolved_incident_ids).toHaveLength(1)
})

it('24 computes the combined limit before confirming a revision and repeats it on exact handoff versions', async () => {
  const h = deliveryHost({ async run() { return answer({ state: 'ready', summary: '原始报告' }) } })
  hosts.push(h)
  const id = h.prepare([{ ...producer, output_files: [], write_paths: [] }]).task.id
  h.effects.start()
  await h.effects.idle()
  const detail = h.engine.taskGroup(id, 'local-owner')
  const state = h.store.cluster.deliveries.get(id)!, report = state.artifacts[0]!
  // Historical inline snapshots have independent IDs. No filesystem access is needed to plan them.
  const ids = Array.from({ length: 101 }, (_, i) => {
    const file = { ...report, id: crypto.randomUUID(), source_key: 'inline:' + i }
    state.artifacts.push(file)
    return file.id
  })
  h.store.cluster.deliveries.save(id, state)
  const delivery = new TaskDelivery(h.store, () => '')
  const step = (count: number, auto: boolean): PlanStep => ({
    ...verifier, input_files: [], depends_on: auto ? ['a'] : [], reuse_artifact_ids: ids.slice(0, 60),
    reference_artifact_ids: ids.slice(60, count),
  })
  const propose = (review: PlanStep) => h.engine.saveTaskPlan(id, { expected_version: detail.task.version, steps: [review] }, deliveryIdentity())
  // Historical plans without input_files hand all current candidates to an independent verifier.
  const implicit = { ...step(99, false), input_files: undefined }
  expect(() => delivery.inputs(id, implicit)).toThrow(expect.objectContaining({ code: 'budget_exhausted' }))
  expect(() => propose(implicit)).toThrow(expect.objectContaining({ code: 'handoff_limit' }))
  for (const [count, auto] of [[101, false], [100, true]] as const) {
    let error: unknown
    try { propose(step(count, auto)) } catch (e) { error = e }
    expect(error).toMatchObject({ code: 'handoff_limit' })
    expect(isPlanCorrectionError(error)).toBe(true)
    for (const key of ['check', '60', '101', auto ? '40' : '41', '摘要', '拆分'])
      expect(correctionProblem(error, [])).toContain(key)
    expect(h.engine.taskGroup(id, 'local-owner').pending_plan).toBeUndefined()
    expect(() => delivery.inputs(id, step(count, auto))).toThrow(expect.objectContaining({ code: 'budget_exhausted' }))
  }
  const valid = [step(99, false), step(100, false), step(99, true),
    { ...step(100, true), reuse_artifact_ids: [report.id, ...ids.slice(1, 60)] }]
  for (const review of valid) {
    expect(delivery.inputs(id, review).length + review.reference_artifact_ids!.length).toBe(review === valid[0] ? 99 : 100)
    expect(() => h.store.atomic(() => {
      expect(propose(review).pending_plan!.steps.at(-1)!.id).toBe('check')
      throw new Error('rollback valid draft')
    })).toThrow('rollback valid draft')
  }
  expect(() => propose({ ...step(99, false), reference_artifact_ids: [ids[60]!, ids[60]!] })).toThrow('不能重复')
  expect(() => propose({ ...step(99, false), reference_artifact_ids: [ids[0]!] })).toThrow('同时列为')
})

it.each(['exact', 'legacy', 'pre-round', 'unlinked', 'stale', 'duplicate', 'foreign', 'no-tools', 'empty', 'batch', 'large'] as const)('09 reviews only the prior supplemental incidents (%s)', async mode => {
  const observations: string[][] = []
  const changes = mode === 'batch' ? 3 : mode === 'large' ? 170 : 1
  const h = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    if (role !== 'verifier') {
      writeFileSync(join(session!.directory, 'a.txt'), 'primary')
      return answer({ state: 'ready', summary: '完成', delivery: { files: [{ path: 'a.txt', name: 'a' }] } })
    }
    const { delivery_candidates, verification_evidence } = JSON.parse(input)
    const ids = (verification_evidence?.incidents ?? []).map((i: { id: string }) => i.id)
    observations.push(ids)
    if (observations.length === 2) for (let index = 0; index < changes; index++)
      writeFileSync(join(session!.directory, 'unattributed-' + index + '.txt'), 'investigate')
    if (observations.length > 2 && mode !== 'no-tools') {
      const item = { type: 'imageView', id: 'inspect' }
      session!.event('item/started', { item })
      session!.event('item/completed', { item: { ...item, status: 'completed' } })
    }
    const file = delivery_candidates[0], reports = observations.length > 2 && mode !== 'empty' ?
      (mode === 'foreign' ? ['unrelated'] : mode === 'duplicate' ? [...ids, ...ids] :
        mode === 'batch' && observations.length === 3 ? ids.slice(0, 1) : ids) : []
    return answer({ state: 'ready', summary: '独立核对', delivery: { files: [],
      checks: [{ artifact_id: file.id, sha256: file.sha256, status: 'passed', method: '实测', evidence: '核对原件' }],
      incident_reviews: reports.map((incident_id: string) => ({ incident_id, evidence: '核对新增文件内容', resolution: '确认未改写原件' })) } })
  } })
  hosts.push(h)
  const id = h.prepare([producer, verifier]).task.id
  h.effects.start()
  await h.effects.idle()
  const detail = () => h.engine.taskGroup(id, 'local-owner')
  h.engine.dispatchVerification(id, { expected_version: detail().task.version, step_id: 'check' }, deliveryIdentity())
  await h.effects.idle()
  const start = detail(), incident = start.delivery!.incidents![0]!
  const incidentIds = start.delivery!.incidents!.map(i => i.id)
  expect(incidentIds).toHaveLength(changes)
  expect(start.delivery!.unresolved_incident_ids).toEqual(incidentIds)
  const initial = h.engine.decisionOptions(id, 'local-owner').preflight
  expect(initial.deliver_with_issues.available).toBe(true)
  expect(initial.warnings?.join(' ')).toContain(changes + ' 条文件变化待复核')
  expect(h.engine.canVerify(id)).toBe(false)
  const identity = deliveryIdentity(), inspect = () => h.engine.reworkSteps(id,
    [{ step_id: 'check', instruction: '独立核对补验所留异常，禁止重放操作' }], identity)
  if (mode === 'legacy' || mode === 'pre-round' || mode === 'unlinked') {
    const source = h.store.tickets.get(incident.ticket_id)!
    delete source.cluster!.supplement!.round
    if (mode !== 'legacy') {
      const state = h.store.cluster.deliveries.get(id)!
      delete state.receipts!.find(r => r.assignment_id === incident.assignment_id)!.supplement_for
      h.store.cluster.deliveries.save(id, state)
    }
    if (mode === 'unlinked') source.cluster!.supplement!.step.depends_on = []
    h.store.tickets.save(source)
  }
  if (mode === 'stale' || mode === 'unlinked') {
    if (mode === 'stale') writeFileSync(join(h.directory, 'a.txt'), 'different')
    expect(() => inspect()).toThrow()
    expect(observations).toHaveLength(2)
    return
  }
  expect(h.engine.decisionOptions(id, 'local-owner').rework).toContain('check')
  inspect(); inspect()
  await h.effects.idle()
  const first = detail()
  expect(observations, first.task.blocker).toEqual([[], [], incidentIds])
  expect(first.task.automation?.[first.plan!.hash]?.reworks).toBe(1)
  if (mode === 'batch') {
    expect(first.delivery?.unresolved_incident_ids).toEqual(incidentIds.slice(1))
    expect(h.engine.decisionOptions(id, 'local-owner').preflight.warnings?.join(' ')).toContain((changes - 1) + ' 条文件变化待复核')
    h.engine.reworkSteps(id, [{ step_id: 'check', instruction: '核对剩余异常' }], deliveryIdentity())
    await h.effects.idle()
    expect(observations).toEqual([[], [], incidentIds, incidentIds.slice(1)])
    expect(detail().task.automation?.[first.plan!.hash]?.reworks).toBe(2)
  }
  const done = detail()
  expect(done.delivery?.incidents).toEqual(start.delivery?.incidents)
  expect(h.engine.canVerify(id)).toBe(false)
  if (mode === 'foreign' || mode === 'duplicate' || mode === 'no-tools' || mode === 'empty') {
    expect(done.delivery?.unresolved_incident_ids).toEqual([incident.id])
    if (mode === 'foreign' || mode === 'duplicate') {
      // Rejected reports leave an unfinished work item, not just a disputed finding.
      expect(() => decideDelivery(h, id, 'deliver_with_issues')).toThrow('工单尚未确认完成')
      expect(detail().delivery?.manifest).toBeUndefined()
      return
    }
    if (mode === 'empty') {
      expect(() => h.engine.reworkSteps(id, [{ step_id: 'check', instruction: '重复请求' }], deliveryIdentity())).toThrow()
      await h.effects.idle()
      expect(observations).toHaveLength(3)
    }
    const delivered = decideDelivery(h, id, 'deliver_with_issues')
    expect(delivered.delivery?.manifest?.host_notes?.join(' ')).toContain('文件变化待复核')
    expect(delivered.delivery?.unresolved_incident_ids).toEqual([incident.id])
    return
  }
  expect(done.delivery?.unresolved_incident_ids).toEqual([])
  expect(done.delivery?.stages?.[0]?.check_ids).toEqual(start.delivery?.stages?.[0]?.check_ids)
  expect(decideDelivery(h, id).task.stage).toBe('completed')
})
