import { afterEach, expect, it, vi } from 'vitest'
import { writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { reconcileVerifierReports, saveVerifierReportReviews } from '../src/cluster/verification-window.ts'
import { fingerprint } from '../src/cluster/file-storage.ts'
import type { ClusterEvent, PlanStep } from '../src/cluster/model.ts'
import type { DeliveryArtifact } from '../src/cluster/delivery-model.ts'

const active: ReturnType<typeof deliveryHost>[] = []
afterEach(async () => { for (const h of active.splice(0)) await h.close() })
const path = 'peer-report.md', content = '合成验收报告\n'
const steps: PlanStep[] = [
  { id: 'make', title: '制作', role: 'executor', acceptance: '生成测试文件', output_files: ['input.txt'], write_paths: ['input.txt'], depends_on: [] },
  ...['writer', 'observer'].map(id => ({ id, title: id, role: 'verifier' as const, depends_on: ['make'],
    input_files: [{ path: 'input.txt', from_step: 'make' }], write_paths: id === 'writer' ? [path] : [], acceptance: '检查输入' })),
]

async function parallel(mode: 'writer-first' | 'observer-first' | 'unknown' | 'replaced' | 'legacy' | 'command' | 'wrong-hash' | 'wrong-target' | 'failed') {
  let waiting = false, written = false
  const host = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    const ctx = JSON.parse(input), root = session!.directory, report = join(root, path)
    const thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID()
    const response = (delivery: unknown) => ({ thread_id, turn_id, output: { state: 'ready', summary: '模拟报告', delivery } })
    if (role !== 'verifier') {
      writeFileSync(join(root, 'input.txt'), 'A')
      return response({ files: [{ path: 'input.txt', name: 'input' }], checks: [] })
    }
    const checks = ctx.delivery_candidates.map((f: DeliveryArtifact) =>
      ({ artifact_id: f.id, sha256: f.sha256, status: 'passed', method: '读取', evidence: 'A' }))
    if (ctx.work_item.acceptance === '续写说明') {
      const before = fingerprint(report)
      const item = { type: 'commandExecution', id: 'append', status: 'inProgress', cwd: root, startedAtMs: Date.now(),
        command: 'f=Path("' + path + '")\nassert sha256(f.read_bytes()).hexdigest() == "' + before.sha256 + '"\nf.open("ab").write(note)' }
      session!.event('item/started', { threadId: thread_id, turnId: turn_id, item })
      await delay(10)
      writeFileSync(report, '新版本\n', { flag: 'a' })
      const after = fingerprint(report)
      session!.event('item/completed', { threadId: thread_id, turnId: turn_id, item: { ...item, status: 'completed',
        exitCode: 0, completedAtMs: Date.now(), aggregatedOutput: [before.bytes, after.bytes, after.sha256].join(' ') } })
      return response({ checks, files: [] })
    }
    const firstDone = () => !!host.store.cluster.deliveries.get(id)?.receipts?.length
    if (ctx.work_item.id === 'writer') {
      await vi.waitFor(() => expect(waiting).toBe(true), { timeout: 2500 })
      const command = ['command', 'wrong-hash', 'wrong-target', 'failed'].includes(mode)
      const destination = mode === 'wrong-target' ? 'other.md' : path
      const item = { id: 'write-1', startedAtMs: Date.now(), status: 'inProgress',
        ...(command ? { type: 'commandExecution', command: 'Set-Content -Encoding UTF8 ' + destination + ' value; Get-FileHash ' + path, cwd: root }
          : { type: 'fileChange', changes: [{ kind: { type: 'add' }, path: report, diff: content }] }) }
      if (mode !== 'unknown') session!.event('item/started', { threadId: thread_id, turnId: turn_id, item })
      await delay(10)
      writeFileSync(report, content)
      const output = mode === 'wrong-hash' ? 'a'.repeat(64) : fingerprint(report).sha256
      if (mode !== 'unknown') session!.event('item/completed', { threadId: thread_id, turnId: turn_id,
        item: { ...item, status: mode === 'failed' ? 'failed' : 'completed', completedAtMs: Date.now(),
          ...(command ? { exitCode: mode === 'failed' ? 1 : 0, aggregatedOutput: output } : {}) } })
      written = true
      if (mode === 'observer-first' || mode === 'replaced') {
        await vi.waitFor(() => expect(firstDone()).toBe(true), { timeout: 2500 })
        if (mode === 'replaced') {
          renameSync(report, report + '.old')
          writeFileSync(report, content)
        }
      }
    } else {
      waiting = true
      await vi.waitFor(() => expect(written).toBe(true), { timeout: 2500 })
      if (mode !== 'observer-first' && mode !== 'replaced') await vi.waitFor(() => expect(firstDone()).toBe(true), { timeout: 2500 })
    }
    return response({ checks, files: [] })
  } })
  active.push(host)
  const id = host.prepare(steps, undefined, ['native'], 2).task.id
  host.effects.start()
  await host.effects.idle()
  const group = host.store.cluster.groups.get(id)!, state = host.store.cluster.deliveries.get(id)!
  expect(state.receipts, group.blocker).toHaveLength(2)
  return { host, id, group, state }
}

it.each(['writer-first', 'observer-first', 'command'] as const)('reconciles an authorized report after both attempts end (%s)', async mode => {
  const { host, id, group, state } = await parallel(mode)
  const observer = state.receipts!.find(r => host.store.tickets.get(r.ticket_id)?.cluster?.stepId === 'observer')!
  const writer = state.receipts!.find(r => r !== observer)!
  expect(state.incidents).toMatchObject([{ ticket_id: observer.ticket_id, path, kind: 'parallel',
    original: { kind: 'unresolved', reason: '未确认来源的新增文件' },
    peer: { ticket_id: writer.ticket_id, assignment_id: writer.assignment_id, receipt_id: writer.id,
      object_id: expect.any(String), sha256: fingerprint(join(host.directory, path)).sha256,
      writes: [{ item_id: 'write-1' }] } }])
  expect(state.artifacts.map(a => a.path)).toEqual(['input.txt'])
  const events = host.store.cluster.events.recent(id)
  expect(events.filter(e => e.type === 'verification.changes')[0]?.data.incidents).toMatchObject([{ kind: 'unresolved' }])
  expect(events.filter(e => e.type === 'verification.parallel_reviewed')).toHaveLength(1)
  expect(JSON.stringify(events.filter(e => e.type === 'verification.parallel_reviewed'))).not.toContain(content.trim())
  expect(saveVerifierReportReviews(host.store, group, new Date().toISOString())).toEqual([])
  expect(decideDelivery(host, id).task.stage).toEqual('completed')
})

it.each(['unknown', 'replaced', 'wrong-hash', 'wrong-target', 'failed'] as const)('does not clear an unproven report (%s)', async mode => {
  const { host, id, group, state } = await parallel(mode)
  expect(state.incidents?.find(i => i.path === path)?.kind).toBe('unresolved')
  expect(saveVerifierReportReviews(host.store, group, new Date().toISOString())).toEqual([])
  const delivered = decideDelivery(host, id).delivery!
  expect(delivered.manifest?.host_notes?.join(' ')).toContain('文件变化待复核')
  expect(delivered.unresolved_incident_ids).toContain(state.incidents!.find(i => i.path === path)!.id)
  expect(delivered.incidents).toEqual(state.incidents)
})

it('checks report identity again before either delivery and never silently refreshes a replaced file', async () => {
  const { host, id, group, state } = await parallel('writer-first')
  const options = () => host.engine.decisionOptions(id, 'local-owner').preflight
  expect(options().deliver.available).toBe(true)
  renameSync(join(host.directory, path), join(host.directory, 'before.md'))
  writeFileSync(join(host.directory, path), content)
  expect(options()).toMatchObject({ deliver: { available: false }, deliver_with_issues: { available: false } })
  const view = host.engine.taskGroup(id, 'local-owner').delivery!
  expect(view.unresolved_incident_ids).toEqual([state.incidents![0]!.id])
  expect(view.progress?.pending_incidents).toBe(1)
  expect(view.incidents![0]!.kind).toBe('unresolved')
  expect(saveVerifierReportReviews(host.store, group, new Date().toISOString())).toEqual([])
  expect(host.store.cluster.deliveries.get(id)?.incidents).toEqual(state.incidents)
  expect(() => decideDelivery(host, id, 'deliver_with_issues')).toThrow('并行验收报告')
})

async function history(revise = false) {
  const { host, id, group: original } = await parallel('legacy')
  if (revise) {
    const initial = host.engine.taskGroup(id, 'local-owner')
    const draft = host.engine.saveTaskPlan(id, { expected_version: original.version, steps: [{ ...steps[1]!, acceptance: '续写说明' }],
      revision_request: { base_hash: initial.plan!.hash, reason: '更新报告', links: [] } }, deliveryIdentity())
    host.engine.approveTaskStage(id, { stage: 'plan', expected_version: draft.task.version, decision: 'approve',
      target_hash: draft.pending_plan!.hash, execution_hash: draft.pending_envelope!.hash }, deliveryIdentity())
    await host.effects.idle()
  }
  const group = host.store.cluster.groups.get(id)!, state = host.store.cluster.deliveries.get(id)!
  const incident = state.incidents![0]!
  if (revise) {
    expect(incident.peer?.writes, group.blocker).toHaveLength(2)
    expect(host.engine.taskGroup(id, 'local-owner').delivery?.progress?.pending_incidents).toBe(0)
  }
  incident.kind = 'unresolved'
  incident.reason = '未确认来源的新增文件'
  delete incident.original
  delete incident.peer
  delete incident.observation
  const observer = incident.ticket_id
  const events = host.store.cluster.events.recent(id).filter(e => e.type !== 'verification.report_written')
  const change = events.find(e => e.type === 'verification.changes')!
  delete (change.data.incidents as { observation?: unknown }[])[0]!.observation
  const replay = (data: ClusterEvent[]) => {
    const read = vi.spyOn(host.store.cluster.events, 'list').mockReturnValue(data)
    try { return reconcileVerifierReports(host.store, group, state).incidents![0]! }
    finally { read.mockRestore() }
  }
  return { host, group, state, incident, observer, events, replay }
}

it('requires an authorized successor and both content proofs for an appended report', async () => {
  const { events, replay, group, state } = await history(true)
  expect(state.receipts, group.blocker).toHaveLength(3)
  const current = replay(events)
  expect(current.kind).toBe('parallel')
  expect(current.peer?.writes?.map(w => w.bytes)).toEqual([Buffer.byteLength(content), Buffer.byteLength(content + '新版本\n')])
  const changed = events.map(e => {
    const item = e.data.item as { id?: string; command: string } | undefined
    if (item?.id !== 'append') return e
    return { ...e, data: { ...e.data, item: { ...item, command: item.command.replace(/[a-f0-9]{64}/, '0'.repeat(64)) } } }
  })
  expect(replay(changed).kind).toBe('unresolved')
  const lostPrefix = events.map(e => {
    const item = e.data.item as { id?: string; aggregatedOutput?: string } | undefined
    if (item?.id !== 'append' || !item.aggregatedOutput) return e
    return { ...e, data: { ...e.data, item: { ...item, aggregatedOutput: item.aggregatedOutput.replace(/^\d+/, '1') } } }
  })
  expect(replay(lostPrefix).kind).toBe('unresolved')
})

it('requires the original observation, authorization, time window, identity and paired write on legacy review', async () => {
  const { host, group, state, incident, observer, events, replay } = await history()
  expect(replay(events).kind).toBe('parallel')
  expect(incident.kind).toBe('unresolved')
  expect(replay(events.filter(e => e.type !== 'file.write_acquired')).kind).toBe('unresolved')
  expect(replay(events.filter(e => e.type !== 'native.item/completed')).kind).toBe('unresolved')
  const ended = events.find(e => e.type === 'native.item/completed')!
  expect(replay([...events, ended]).kind).toBe('unresolved')
  expect(replay([...events, { ...ended, data: { ...ended.data, ticket_id: observer } }]).kind).toBe('unresolved')
  expect(replay(events.map(e => e === ended ? { ...e, data: { ...e.data, ticket_id: observer } } : e)).kind).toBe('unresolved')
  expect(replay(events.map(e => e === ended ? { ...e, at: new Date(0).toISOString() } : e)).kind).toBe('unresolved')
  const plan = host.store.cluster.plans.get(group.plan_id!)!
  const getPlan = vi.spyOn(host.store.cluster.plans, 'get').mockReturnValue({ ...plan, steps: plan.steps.map(s => ({ ...s, write_paths: [] })) })
  expect(replay(events).kind).toBe('unresolved')
  getPlan.mockRestore()
  incident.affected_ids = [state.artifacts[0]!.id]
  expect(replay(events).kind).toBe('unresolved')
  incident.affected_ids = []
  await delay(10)
  renameSync(join(host.directory, path), join(host.directory, 'previous.md'))
  writeFileSync(join(host.directory, path), content)
  expect(replay(events).kind).toBe('unresolved')
})
