import { expect, it, vi } from 'vitest'
import { copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { readExecutionRecords, retainedInputChanges } from '../src/cluster/execution-records.ts'
import { TaskMemory } from '../src/cluster/memory.ts'
import { planIndex, planSnapshot } from '../src/cluster/plan-history.ts'
import type { PlanStep, TaskGroupDetail } from '../src/cluster/model.ts'
import { deliveryHost, deliveryRuntime, deliveryIdentity as user } from './fixtures/task-delivery.ts'

const step = (id: string, depends_on: string[] = []): PlanStep =>
  ({ id, title: id, role: 'executor', depends_on, acceptance: '实测', write_paths: [] })
const confirm = (d: TaskGroupDetail) => ({ expected_version: d.task.version, decision: 'approve' as const,
  stage: 'plan' as const, target_hash: d.pending_plan!.hash, execution_hash: d.pending_envelope!.hash })

it.each(['consumer-first', 'producer-first', 'together', 'verifier', 'revoked', 'second-revision', 'inherited-at-launch', 'report-page'])(
  'records the frozen handoff once across a revision (%s)', async order => {
  const oldB = Promise.withResolvers<void>(), newA = Promise.withResolvers<void>(), calls: string[] = []
  const original = '原接口'.repeat(1400)
  let readBack: string | undefined
  const h = deliveryHost({ async run(role, body, _schema, _signal, _config, session) {
    const { work_item, delivery_candidates, dependencies, worker_original_results } = JSON.parse(body)
    if (order === 'report-page' && worker_original_results?.length) {
      readBack = JSON.parse(worker_original_results[0].result.text).summary
      return { thread_id: 'B1', turn_id: 'B1-turn', output: { response: { state: 'ready', summary: 'B1' } } }
    }
    const id = work_item.id, label = id + (calls.includes(id + '1') ? '2' : '1')
    calls.push(label)
    session!.event('session.started', { thread_id: label })
    session!.event('session.turn', { thread_id: label, turn_id: label + '-turn' })
    if (id === 'B') await oldB.promise
    if (label === 'A2') await newA.promise
    if (order === 'report-page' && id === 'B') {
      const { ref, sha256 } = dependencies[0].report.original
      return { thread_id: label, turn_id: label + '-turn', output: { response: {
        action: 'read_worker_original', ref, sha256, offset: 0, length: 6000 } } }
    }
    const file = delivery_candidates?.[0]
    return { thread_id: label, turn_id: label + '-turn', output: { state: 'ready', summary: order === 'report-page' && label === 'A1' ? original : label,
      ...(role === 'verifier' && { delivery: { files: [], checks: [{ artifact_id: file.id, sha256: file.sha256,
        status: 'passed', method: 'read old version', evidence: 'inspected the v1 input' }] } }) } }
  } })
  try {
    const B = step('B', ['A'])
    if (order === 'verifier') B.role = 'verifier'
    const start = h.prepare([step('A'), B, step('C', ['B'])], undefined, ['native'], 3)
    const [a, b] = start.task.ticket_ids, id = start.task.id, view = () => h.engine.taskGroup(id, 'local-owner')
    const completed = (key: string) => view().work_items.find(t => t.step_id === key)?.outcome === 'completed'
    if (order === 'inherited-at-launch') {
      const edit = h.engine.saveTaskPlan(id, { expected_version: start.task.version, steps: [],
        revision_request: { base_hash: start.plan!.hash, reason: '沿用排队工单', actions: [], links: [] } }, user())
      h.engine.approveTaskStage(id, confirm(edit), user())
    }
    const launch = view(), initial = launch.plan!.revision
    h.effects.start()
    await vi.waitFor(() => expect(calls).toEqual(['A1', 'B1']), { timeout: 3000 })
    const change = h.engine.saveTaskPlan(id, { expected_version: view().task.version,
      steps: [{ id: 'A', acceptance: '实测新版' }], revision_request: { base_hash: launch.plan!.hash, reason: '修改 A', links: [],
        actions: [{ step_id: 'A', action: 'modify', session: 'new' }] } }, user())
    const applied = h.engine.approveTaskStage(id, confirm(change), user())
    await vi.waitFor(() => expect(calls).toContain('A2'), { timeout: 3000 })
    if (order === 'revoked') h.store.cluster.grants.revoke(start.grant!.id, new Date().toISOString())
    if (order === 'second-revision') {
      const more = h.engine.saveTaskPlan(id, { expected_version: view().task.version,
        steps: [], revision_request: { base_hash: applied.plan!.hash, reason: '补充说明', actions: [], links: [] } }, user())
      h.engine.approveTaskStage(id, confirm(more), user())
    }
    if (order === 'consumer-first') {
      oldB.resolve()
      await vi.waitFor(() => expect(completed('B')).toBe(true), { timeout: 3000 })
      expect(calls).not.toContain('C1')
      expect(view().task.pending_inputs).toContain(b)
    }
    newA.resolve()
    if (order !== 'together') await vi.waitFor(() => expect(completed('A')).toBe(true), { timeout: 3000 })
    oldB.resolve()
    await h.effects.idle()
    if (order === 'revoked') {
      expect(completed('B')).toBe(false)
      expect(calls).not.toContain('C1')
      return
    }
    const final = view(), before = final.delivery!.artifacts.find(f => f.ticket_id === a)!
    const after = final.delivery!.artifacts.find(f => f.replaces === before.id)!
    expect(completed('B'), final.task.blocker).toBe(true)
    if (order === 'report-page') expect(readBack).toBe(original)
    expect(calls).toEqual(['A1', 'B1', 'A2', 'C1'])
    expect(final.events.filter(e => e.type === 'revision.inputs_checked').map(e => e.data)).toMatchObject([
      { ticket_id: b, previous_inputs: [before.id], inputs: [after.id], retained: true, status: 'changed' },
    ])
    expect(h.store.tickets.get(b!)!.assignments).toHaveLength(1)
    if (order === 'verifier') {
      expect(final.delivery!.receipts).toMatchObject([{ ticket_id: b, inputs: [{ artifact_id: before.id }] }])
      expect(final.delivery!.checks).toMatchObject([{ status: 'passed', artifact_id: before.id, review_reason: expect.any(String) }])
    }
    const read = (kind: string, revision: number) => readExecutionRecords(h.store, id, 'local-owner',
      { action: 'read_execution_records', kind, revision, detail: true }).items
    const revision = final.plan!.revision
    expect(retainedInputChanges(h.store, final.task)).toEqual([{ step_id: 'B', status: 'changed', execution_revision: initial }])
    expect(read('attempts', initial)).toMatchObject([{ step_id: 'A' }, { step_id: 'B', revision: initial }])
    expect(read('attempts', revision)).toContainEqual(expect.objectContaining({ step_id: 'C', revision, ticket_revision: 1 }))
    expect(read('inputs', revision)).toContainEqual(expect.objectContaining({ step_id: 'B', status: 'changed', execution_revision: initial }))
    expect(read('inputs', initial)).toContainEqual(expect.objectContaining({ step_id: 'B',
      files: [expect.objectContaining({ source_revision: initial, source_ticket_id: a })], dependencies: [
      expect.objectContaining({ step_id: 'A', ticket_id: a, execution_revision: initial })] }))
  } finally { oldB.resolve(); newA.resolve(); await h.close() }
}, 15000)

it('separates a paused v2 launch from the v3 native resume, artifacts, inputs and independent review on inherited tickets', async () => {
  const h = deliveryHost({ async run(role, body, _schema, _signal, _config, session) {
    const { work_item: item, delivery_candidates: files } = JSON.parse(body)
    const thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    const file = files?.[0]
    return { thread_id, turn_id, output: { state: 'ready', summary: item.acceptance, ...(role === 'verifier' && {
      delivery: { files: [], checks: [{ artifact_id: file.id, sha256: file.sha256, status: 'passed', method: 'retest', evidence: 'verified shipping rules' }] },
    }) } }
  } })
  try {
    const first = h.prepare([step('shipping')]), id = first.task.id
    h.effects.start()
    await h.effects.idle()
    const view = () => h.engine.taskGroup(id, 'local-owner')
    const original = h.store.tickets.get(first.task.ticket_ids[0]!)!.assignments[0]!
    const proposal = h.engine.saveTaskPlan(id, { expected_version: view().task.version, steps: [
      { id: 'shipping', acceptance: '修改运费' }, { ...step('review', ['shipping']), role: 'verifier' },
    ], revision_request: { base_hash: first.plan!.hash, reason: '运费修改及复测', links: [], actions: [
      { step_id: 'shipping', action: 'modify', session: 'resume' }] } }, user())
    h.store.set('native-peer-pending:' + original.id, true)
    const second = h.engine.approveTaskStage(id, confirm(proposal), user())
    await h.effects.idle()
    expect(view().task.stage).toBe('waiting_input')
    const ticket = second.task.ticket_ids[0]!, review = second.task.ticket_ids[1]!
    const paused = h.store.tickets.get(ticket)!.assignments[0]!
    expect(paused.native).toBeUndefined()
    h.store.delete('native-peer-pending:' + original.id)
    const edit = h.engine.saveTaskPlan(id, { expected_version: view().task.version, goal: '仅调整交付说明', steps: [],
      revision_request: { base_hash: second.plan!.hash, reason: '继续原安排', links: [], actions: [] } }, user())
    const third = h.engine.approveTaskStage(id, confirm(edit), user())
    expect(third.task.ticket_ids).toEqual(second.task.ticket_ids)
    if (view().task.stage === 'waiting_input') h.engine.resumeTaskExecution(id, { expected_version: view().task.version }, user())
    await h.effects.idle()
    const final = view()
    expect(final.task.stage, final.task.blocker).toBe('verifying')
    const check = h.store.tickets.get(review)!.assignments[0]!
    for (const [source, target, assignment, recipient, type] of [[ticket, review, paused.id, check.id, 'question'],
      [review, ticket, check.id, paused.id, 'reply']] as const) {
      h.store.cluster.events.add({ type: 'collaboration.peer_' + type, task_group_id: id, version: final.task.version, at: final.task.updated_at,
        data: { ticket_id: source, recipient_ticket_id: target, assignment_id: assignment, recipient_assignment_id: recipient, question_id: 'Q' } })
    }
    h.store.cluster.events.add({ type: 'execution.rework', task_group_id: id, version: final.task.version, at: final.task.updated_at,
      data: { ticket_ids: [ticket], automatic: false, round: 1 } })
    const read = (kind: string, revision?: number, ticket_id = ticket) => readExecutionRecords(h.store, id, 'local-owner',
      { action: 'read_execution_records', kind, revision, detail: true, ticket_id }, [], true).items
    expect(read('plans', 2)).toMatchObject([{ created_tickets: [{ step_id: 'shipping', ticket_id: ticket }] }])
    expect(read('plans', 3)).toMatchObject([{ created_tickets: [], inherited_tickets: { shipping: ticket } }])
    expect(read('sessions', 2)).toMatchObject([{ revision: 2, execution_revision: null, type: 'native.session.paused', assignment_id: paused.id }])
    expect(read('sessions', 3)).toContainEqual(expect.objectContaining({ type: 'native.session.turn', resumption: 'confirmed',
      revision: 3, ticket_revision: 2, assignment_id: paused.id, thread_id: original.native!.thread_id }))
    expect(read('sessions')).toHaveLength(read('sessions', 3).length + 1)
    for (const kind of ['attempts', 'artifacts', 'inputs', 'rework', 'peers']) {
      expect(read(kind, 2)).toEqual([])
      expect(read(kind, 3)).toContainEqual(expect.objectContaining({ revision: 3 }))
    }
    expect(read('verification', 3, review)).toMatchObject([{ revision: 3, ticket_revision: 2, inputs: [
      { ticket_id: ticket, execution_revision: 3, assignment_id: paused.id },
    ] }])
    expect(planSnapshot(h.store, id, 'local-owner', third.plan!.id).tickets[0]).toMatchObject({
      ticket_revision: 2, inherited: true, attempts: [{ execution_revision: 3 }],
    })
    const missing = h.store.tickets.get(ticket)!
    delete missing.assignments[0]!.native!.execution
    h.store.tickets.save(missing)
    expect(read('attempts')).toMatchObject([{ ticket_revision: 2, revision: null }])
    expect(read('artifacts', 2)).toEqual([])
    expect(read('sessions', 3)).toEqual([])
  } finally { await h.close() }
}, 15000)

it('reopens the pending comparison in a new host, preserves multiple levels and leaves an unproven handoff unknown', async () => {
  const calls: string[] = []
  const h = deliveryHost({ async run(_, body) {
    const { work_item } = JSON.parse(body)
    calls.push(work_item.id)
    return { thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(), output: { state: 'ready', summary: work_item.acceptance } }
  } })
  try {
    const first = h.prepare([step('A'), step('B', ['A']), step('C', ['B'])]), id = first.task.id
    h.effects.start()
    await h.effects.idle()
    expect(calls).toEqual(['A', 'B', 'C'])
    const path = join(h.directory, 'reopened.sqlite')
    h.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    copyFileSync(h.filename, path)
    const snapshot = new Store(path)
    const staged = deliveryRuntime(snapshot, { async run() { throw Error('must not dispatch yet') } })
    try {
      const consumer = snapshot.tickets.get(first.task.ticket_ids[2]!)!
      delete consumer.assignments[0]!.input_artifact_ids
      delete consumer.assignments[0]!.input_snapshot
      delete consumer.assignments[0]!.input_reports
      snapshot.tickets.save(consumer)
      const change = staged.engine.saveTaskPlan(id, { expected_version: snapshot.cluster.groups.get(id)!.version,
        steps: [{ id: 'A', acceptance: '实测新版' }], revision_request: { base_hash: first.plan!.hash, reason: '修改 A', links: [],
          actions: [{ step_id: 'A', action: 'modify', session: 'new' }] } }, user())
      staged.engine.approveTaskStage(id, confirm(change), user())
      expect(snapshot.cluster.groups.get(id)!.pending_inputs).toEqual(first.task.ticket_ids.slice(1))
    } finally { staged.dispatcher.close(); await staged.effects.drain(); snapshot.close() }
    const store = new Store(path)
    const reboot = deliveryRuntime(store, { async run(_, body) {
      const { work_item } = JSON.parse(body)
      calls.push(work_item.id)
      return { thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(), output: { state: 'ready', summary: work_item.acceptance } }
    } })
    try {
      reboot.effects.start()
      await reboot.effects.idle()
      reboot.engine.dispatchTaskGroup(id)
      const final = reboot.engine.taskGroup(id, 'local-owner')
      expect(calls).toEqual(['A', 'B', 'C', 'A'])
      expect(final.task.stage).toBe('verifying')
      expect(final.task.pending_inputs).toBeUndefined()
      expect(final.events.filter(e => e.type === 'revision.inputs_checked')).toHaveLength(2)
      expect(retainedInputChanges(store, final.task)?.sort((a,b) => a.step_id.localeCompare(b.step_id))).toEqual([
        { step_id: 'B', status: 'changed', execution_revision: 1 },
        { step_id: 'C', status: 'unknown', execution_revision: 1 },
      ])
    } finally { reboot.dispatcher.close(); await reboot.effects.drain(); store.close() }
  } finally { await h.close() }
}, 15000)

it('reassembles only complete, ordered fragments of a long handoff and never discloses private path fields', async () => {
  const h = deliveryHost({ async run() { throw Error('not invoked') } })
  try {
    const { task } = h.prepare([step('A')])
    const ticket = h.store.tickets.get(task.ticket_ids[0]!)!, attempt = ticket.assignments[0]!
    attempt.state = 'running'
    h.store.tickets.save(ticket)
    const rows = new TaskMemory(h.store).recordWorker(ticket.id, attempt.id, 'file-handoff', 'file.handoff', JSON.stringify({
      inputs: [{ artifact_id: 'file', source_ticket_id: 'old', host_path: 'sensitive'.repeat(3000), sha256: '1'.repeat(64) }],
    }))
    expect(rows.length).toBeGreaterThan(2)
    const read = () => readExecutionRecords(h.store, task.id, task.owner, { action: 'read_execution_records', kind: 'inputs' }).items
    expect(read()).toMatchObject([{ files: [{ artifact_id: 'file', source_revision: null }] }])
    expect(JSON.stringify(read())).not.toContain('sensitive')
    h.store.cluster.groups.save({ ...task, memory_boundary: rows[0]!.seq })
    expect(read()).toMatchObject([{ files: null }])
  } finally { await h.close() }
})

it.each(['implicit', 'explicit'])('protects only the inputs an in-flight verifier is using during repair (%s)', async kind => {
  const trigger = Promise.withResolvers<void>(), verifier = Promise.withResolvers<void>(), later = Promise.withResolvers<void>()
  const calls: string[] = []
  const h = deliveryHost({ async run(role, body, _schema, _signal, _config, session) {
    const { work_item, delivery_candidates } = JSON.parse(body), id = work_item.id
    const thread_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    calls.push(id)
    if (id === 'trigger') await trigger.promise
    if (id === 'later') await later.promise
    if (role === 'verifier') await verifier.promise
    return { thread_id, turn_id: crypto.randomUUID(), output: { state: id === 'blocked' ? 'blocked' : 'ready', summary: id,
      ...(role === 'verifier' && { delivery: { files: [], checks: delivery_candidates.map((f: { id: string; sha256: string }) => ({
        artifact_id: f.id, sha256: f.sha256, method: 'read', status: 'passed', evidence: 'checked handed-off report' })) } }) } }
  } })
  try {
    const first = h.prepare([step('A'), step('trigger'), step('blocked'), { ...step('B', ['trigger']), role: 'verifier',
      ...(kind === 'explicit' && { input_files: [] }) }, step('later', ['trigger'])], undefined, ['native'], 3)
    const id = first.task.id, read = () => h.engine.taskGroup(id, 'local-owner')
    const completed = (key: string) => read().work_items.find(t => t.step_id === key)?.outcome === 'completed'
    h.effects.start()
    await vi.waitFor(() => expect(completed('A') && read().task.stage === 'waiting_input').toBe(true), { timeout: 4000 })
    trigger.resolve()
    await vi.waitFor(() => expect(calls).toContain('B'), { timeout: 4000 })
    later.resolve()
    await vi.waitFor(() => expect(completed('later')).toBe(true), { timeout: 4000 })
    const artifact = read().delivery!.artifacts.find(f => f.ticket_id === first.task.ticket_ids[0])!
    const frozen = h.store.tickets.get(first.task.ticket_ids[3]!)!.assignments.at(-1)!.input_artifact_ids!
    expect(frozen.includes(artifact.id)).toBe(kind === 'implicit')
    const allowed = h.engine.decisionOptions(id, first.task.owner).rework
    const repair = (step_id: string) => h.engine.reworkSteps(id, [{ step_id, instruction: '修复', session: 'new' }], user())
    if (kind === 'implicit') {
      expect.soft(allowed).not.toContain('A')
      expect(() => repair('A')).toThrow('下游工作项')
    } else expect(allowed).toContain('A')
    const free = kind === 'implicit' ? 'later' : 'A'
    expect(allowed).toContain(free)
    repair(free)
    await vi.waitFor(() => expect(calls.filter(s => s === free)).toHaveLength(2), { timeout: 4000 })
    verifier.resolve()
    await h.effects.idle()
    expect(completed('B')).toBe(true)
    expect(h.engine.decisionOptions(id, first.task.owner).rework).toContain('A')
  } finally { trigger.resolve(); later.resolve(); verifier.resolve(); await h.close() }
}, 20000)

it('holds a comparison for an in-flight verifier that actually received a file outside its direct dependencies', async () => {
  const next = Promise.withResolvers<void>(), verifier = Promise.withResolvers<void>(), trigger = Promise.withResolvers<void>()
  const calls: string[] = []
  const h = deliveryHost({ async run(role, body) {
    const { work_item: work, delivery_candidates: files } = JSON.parse(body)
    const id = work.id
    calls.push(id)
    if (id === 'trigger') await trigger.promise
    if (id === 'A' && calls.filter(c => c === id).length > 1) await next.promise
    if (role === 'verifier') await verifier.promise
    return { thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(), output: { state: 'ready', summary: work.acceptance,
      ...(role === 'verifier' && { delivery: { files: [], checks: files.map((f: { id: string; sha256: string }) => ({
        artifact_id: f.id, sha256: f.sha256, method: 'read', status: 'passed', evidence: 'read the original report' })) } }) } }
  } })
  try {
    const first = h.prepare([step('A'), step('trigger'), { ...step('B', ['trigger']), role: 'verifier' }], undefined, ['native'], 3)
    const id = first.task.id, view = () => h.engine.taskGroup(id, 'local-owner')
    const completed = (key: string) => view().work_items.find(t => t.step_id === key)?.outcome === 'completed'
    h.effects.start()
    await vi.waitFor(() => expect(completed('A')).toBe(true), { timeout: 4000 })
    trigger.resolve()
    await vi.waitFor(() => expect(calls).toContain('B'), { timeout: 4000 })
    const change = h.engine.saveTaskPlan(id, { expected_version: view().task.version, steps: [{ id: 'A', acceptance: '修订' }],
      revision_request: { base_hash: first.plan!.hash, reason: '修改 A', links: [], actions: [
        { step_id: 'A', action: 'modify', session: 'new' }] } }, user())
    expect(change.pending_plan!.changes?.downstream).toContain('B')
    h.engine.approveTaskStage(id, confirm(change), user())
    verifier.resolve()
    await vi.waitFor(() => expect(completed('B')).toBe(true), { timeout: 4000 })
    expect(view().task.pending_inputs).toContain(first.task.ticket_ids[2])
    next.resolve()
    await h.effects.idle()
    expect(view().task.pending_inputs).toBeUndefined()
    expect(retainedInputChanges(h.store, view().task)).toEqual([{ step_id: 'B', status: 'changed', execution_revision: 1 }])
  } finally { next.resolve(); verifier.resolve(); trigger.resolve(); await h.close() }
}, 20000)

it('distinguishes an expired approval from an owner dismissal in plan history and the controller query', async () => {
  const h = deliveryHost({ async run() { return { thread_id: 'A', turn_id: 'one', output: { state: 'ready', summary: 'result' } } } })
  try {
    const first = h.prepare([step('A')]), id = first.task.id
    const draft = h.engine.saveTaskPlan(id, { expected_version: first.task.version, steps: [{ id: 'A', acceptance: '改动' }],
      revision_request: { base_hash: first.plan!.hash, reason: '过期验证', links: [] } }, user())
    h.effects.start()
    await h.effects.idle()
    expect(() => h.engine.approveTaskStage(id, confirm(draft), user())).toThrow('输入')
    const index = () => planIndex(h.store, id, first.task.owner).items.find(t => t.id === draft.pending_plan!.id)
    const read = () => readExecutionRecords(h.store, id, first.task.owner, { action: 'read_execution_records', kind: 'plans', revision: 2 }).items
    expect(index()).toMatchObject({ expired: true, cancelled: false })
    expect(read()).toMatchObject([{ expired: true, cancelled: false }])
    h.engine.cancelRevision(id, { expected_version: h.store.cluster.groups.get(id)!.version }, user())
    expect(index()).toMatchObject({ expired: false, cancelled: true })
    expect(read()).toMatchObject([{ expired: false, cancelled: true }])
  } finally { await h.close() }
})
