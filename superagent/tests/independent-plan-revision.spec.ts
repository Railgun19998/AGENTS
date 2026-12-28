/** Independent acceptance. No live service, real account, private task or personal folder is used. */
import { afterEach, expect, it, vi } from 'vitest'
import { NativeExitUnconfirmed } from '../src/cluster/runtime-pool.ts'
import { copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/app/store.ts'
import type { PlanStep, TaskGroupDetail } from '../src/cluster/model.ts'
import { planIndex, planSnapshot, planProgress } from '../src/cluster/plan-history.ts'
import { decideDelivery, deliveryHost, deliveryIdentity as user, deliveryRuntime } from './fixtures/task-delivery.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
function fixture(run: Reasoner['run']) {
  const h = deliveryHost({ run })
  cleanup.push(() => h.close())
  return h
}
const step = (id: string, depends_on: string[] = []): PlanStep => ({
  id, depends_on, acceptance: 'independent test', title: 'same-title', role: 'executor', write_paths: [],
})
const ready = (id: string, delivery?: object) => ({ thread_id: 'test-' + id, turn_id: crypto.randomUUID(),
  output: { state: 'ready', summary: id + ' completed', ...(delivery ? { delivery } : {}) } })
const confirm = (d: TaskGroupDetail) => ({
  stage: 'plan' as const, expected_version: d.task.version, target_hash: d.pending_plan!.hash,
  decision: 'approve' as const, execution_hash: d.pending_envelope!.hash,
})
function latch() {
  let release!: () => void
  const stop = new Promise<void>(resolve => { release = resolve })
  return { release, stop }
}

it.each(['before', 'after'])('credits live B once when B returns %s the A switch, then gates C on the correct A', async timing => {
  const seed = latch(), sibling = latch(), starts: string[] = []
  const h = fixture(async (_, input) => {
    const { work_item: item } = JSON.parse(input)
    starts.push(item.id + '-' + item.acceptance)
    if (item.id === 'seed') await seed.stop
    if (item.id === 'B') await sibling.stop
    return ready(item.id)
  })
  const A = step('A', ['seed']), start = h.prepare([step('seed'), A, step('B'), step('C', ['A'])], undefined, ['native'], 3)
  const id = start.task.id, read = () => h.engine.taskGroup(id, 'local-owner')
  const ticketOf = (d: TaskGroupDetail, key: string) => d.work_items.find(t => t.step_id === key)!
  h.effects.start()
  try {
    await vi.waitFor(() => expect(starts).toHaveLength(2), { timeout: 3000 })
    const view = read()
    const d = h.engine.saveTaskPlan(id, { expected_version: view.task.version,
      steps: [{ ...A, acceptance: 'v2 only' }], revision_request: {
        base_hash: start.plan!.hash, reason: 'only A changes', links: [] } }, user())
    expect(d.pending_plan!.changes).toMatchObject({ changed: ['A'], downstream: ['C'], preserved: ['seed', 'B', 'C'] })
    if (timing === 'before') {
      sibling.release()
      await vi.waitFor(() => expect(ticketOf(read(), 'B').outcome).toBe('completed'), { timeout: 3000 })
    }
    const approval = user(), approved = h.engine.approveTaskStage(id, confirm(d), approval)
    expect(ticketOf(approved, 'A').id).not.toBe(ticketOf(start, 'A').id)
    expect(ticketOf(approved, 'B').id).toBe(ticketOf(start, 'B').id)
    sibling.release()
    await vi.waitFor(() => expect(ticketOf(read(), 'B').outcome).toBe('completed'), { timeout: 3000 })
    expect(starts).toHaveLength(2)
    expect(h.engine.approveTaskStage(id, confirm(d), approval).task.plan_id).toBe(approved.task.plan_id)
  } finally {
    sibling.release()
    seed.release()
    await h.effects.idle()
  }
  expect(starts.slice(2)).toEqual(['A-v2 only', 'C-independent test'])
  decideDelivery(h, id)
  const final = read()
  expect(final.task.stage, final.task.blocker).toBe('completed')
  expect(final.delivery!.artifacts.filter(a => a.ticket_id === ticketOf(start, 'B').id)).toHaveLength(1)
  expect(planProgress(h.store, final.task)).toMatchObject({ done: 4, total: 4, uncertain: false })
  expect(planIndex(h.store, id, 'local-owner').items.map(i => i.revision)).toEqual([2, 1])
  const past = planSnapshot(h.store, id, 'local-owner', start.plan!.id)
  expect(past.tickets.find(t => t.step_id === 'A')!.attempts).toHaveLength(0)
  expect(past.plan.steps.find(s => s.id === 'A')!.acceptance).toBe('independent test')
}, 15000)

it('keeps a completed supplemental result through a display-only revision without spending a second supplement', async () => {
  const calls: string[] = []
  const h = fixture(async (_, input) => {
    const { work_item: item, delivery_candidates: inputs } = JSON.parse(input)
    calls.push(item.id)
    if (item.id === 'maker' || item.id === 'review') return ready(item.id)
    return ready(item.id, { files: [], checks: inputs.map((f: { id: string; sha256: string }) => ({
      artifact_id: f.id, sha256: f.sha256, method: 'read frozen report', status: 'passed', evidence: 'source verified',
    })) })
  })
  const maker = step('maker')
  const id = h.prepare([maker, { ...step('review', ['maker']), role: 'verifier' }]).task.id
  const read = () => h.engine.taskGroup(id, 'local-owner')
  h.effects.start()
  await h.effects.idle()
  expect(h.engine.canVerify(id), read().task.blocker).toBe(true)
  h.engine.dispatchVerification(id, { expected_version: read().task.version }, user())
  await h.effects.idle()
  decideDelivery(h, id)
  const verified = read()
  expect(verified.task.stage, verified.task.blocker).toBe('completed')
  const d = h.engine.saveTaskPlan(id, { expected_version: verified.task.version,
    steps: [{ ...maker, title: 'visible name only' }], revision_request: {
      base_hash: verified.plan!.hash, reason: 'rename maker', links: [] } }, user())
  expect(d.pending_plan!.changes!.changed).toEqual([])
  h.engine.approveTaskStage(id, confirm(d), user())
  await h.effects.idle()
  decideDelivery(h, id)
  const end = read()
  expect(calls).toHaveLength(3)
  expect(h.engine.canVerify(id)).toBe(false)
  expect(end.task.stage, end.task.blocker).toBe('completed')
  expect(end.delivery!.manifest!.check_ids).toEqual(verified.delivery!.manifest!.check_ids)
  expect(planProgress(h.store, end.task)).toMatchObject({ total: 2, done: 2 })
})

it('prevents a retired step ID from becoming a fresh recovery budget in the same task', () => {
  const h = fixture(async () => ready('unused'))
  const start = h.prepare([step('x'), step('y')])
  const group = h.store.cluster.groups.get(start.task.id)!
  group.automation = { [start.plan!.hash]: { reworks: 2, recoveries: { [start.task.ticket_ids[0]!]: 2 } } }
  h.store.cluster.groups.save(group)
  const d = h.engine.saveTaskPlan(group.id, { expected_version: group.version, steps: [],
    revision_request: { base_hash: start.plan!.hash, reason: 'drop x', links: [{ from: ['x'], to: [] }] } }, user())
  const active = h.engine.approveTaskStage(group.id, confirm(d), user())
  expect(() => h.engine.saveTaskPlan(group.id, { expected_version: active.task.version, steps: [step('x')],
    revision_request: { base_hash: active.plan!.hash, reason: 'try same ID again', links: [] } }, user())).toThrow()
})

it('upgrades a synthetic v15 task, restarts during separate approval, preserves history and rejects old/revoked actions', async () => {
  const h = fixture(async () => ready('not used'))
  const start = h.prepare([step('a'), step('b')])
  const id = start.task.id
  h.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const path = join(h.directory, 'v15-synthetic.sqlite')
  copyFileSync(h.filename, path)
  const db = new DatabaseSync(path)
  db.prepare("UPDATE kv SET value=? WHERE key='schema'").run('15')
  db.close()
  const rollback = join(h.directory, 'before-open.sqlite')
  copyFileSync(path, rollback)
  const store = new Store(path)
  const first = deliveryRuntime(store, { run: async () => ready('not used') })
  const d = first.engine.saveTaskPlan(id, { expected_version: start.task.version,
    steps: [{ ...step('a'), acceptance: 'changed' }], revision_request: {
      base_hash: start.plan!.hash, reason: 'a only', links: [] } }, user())
  const { execution_hash, ...planApproval } = confirm(d)
  const approved = first.engine.approveTaskStage(id, planApproval, user())
  expect(approved.task.ticket_ids).toEqual(start.task.ticket_ids)
  first.dispatcher.close()
  await first.effects.drain()
  store.close()
  const disk = new Store(path)
  const reboot = deliveryRuntime(disk, { run: async () => ready('unused') })
  try {
    expect(disk.get('schema')).toBe(16)
    expect(disk.cluster.plans.get(start.plan!.id)).toEqual(start.plan)
    expect(disk.cluster.approvals.list(id).slice(0, 2)).toEqual(start.approvals)
    expect(disk.cluster.groups.get(id)?.pending_revision?.stage).toBe('execution')
    expect(() => reboot.engine.approveTaskStage(id, planApproval, user())).toThrow()
    expect(() => reboot.engine.approveTaskStage(id, { stage: 'execution', decision: 'approve',
      target_hash: start.envelope!.hash, expected_version: approved.task.version }, user())).toThrow()
    disk.cluster.grants.revoke(start.grant!.id, new Date().toISOString())
    expect(() => reboot.engine.approveTaskStage(id, { stage: 'execution', decision: 'approve',
      target_hash: execution_hash, expected_version: approved.task.version }, user())).toThrow()
    expect(disk.cluster.approvals.list(id)).toHaveLength(3)
    expect(disk.cluster.groups.get(id)?.ticket_ids).toEqual(start.task.ticket_ids)
  } finally {
    reboot.dispatcher.close()
    await reboot.effects.drain()
    disk.close()
  }
  const original = new DatabaseSync(rollback, { readOnly: true })
  try {
    expect(original.prepare("SELECT value FROM kv WHERE key='schema'").get()?.value).toBe('15')
    expect(JSON.parse(String(original.prepare("SELECT value FROM cluster_task_group WHERE id=?").get(id)?.value))).toEqual(start.task)
    expect(original.prepare('SELECT count(*) n FROM cluster_plan WHERE group_id=?').get(id)?.n).toBe(1)
  } finally { original.close() }
})

it('propagates both parents through merge and switch, denies an old assignment, and revokes both live grants on stop', () => {
  const h = fixture(async () => ready('unused'))
  const start = h.prepare([step('a'), step('b'), step('free')])
  const id = start.task.id, [a, b, free] = start.task.ticket_ids
  const old = h.store.tickets.get(a!)!
  const d = h.engine.saveTaskPlan(id, { expected_version: start.task.version, steps: [step('joined')],
    revision_request: { base_hash: start.plan!.hash, links: [{ from: ['a', 'b'], to: ['joined'] }], reason: 'consolidate a and b' } }, user())
  const switched = h.engine.approveTaskStage(id, confirm(d), user())
  const joined = switched.work_items.find(t => t.step_id === 'joined')!
  expect(switched.task.recovery_sources?.[joined.id]).toEqual([a, b])
  expect(switched.task.ticket_ids).toContain(free)
  expect(() => h.engine.authorizeTicketExecution(old)).toThrow()
  expect(() => h.engine.authorizeTicketExecution(h.store.tickets.get(free!)!)).not.toThrow()
  h.engine.stopTaskGroup(id, { expected_version: switched.task.version }, user())
  for (const grant of [start.grant!.id, switched.grant!.id]) expect(h.store.cluster.grants.get(grant)?.revoked_at).toBeTruthy()
  for (const ticket of [free!, joined.id]) expect(() => h.engine.authorizeTicketExecution(h.store.tickets.get(ticket)!)).toThrow()
})

it.each(['late reply', 'unknown exit'])('isolates a retiring writer and overlapping paths after approval (%s)', async route => {
  const hold = latch(), calls: string[] = []
  let oldSignal!: AbortSignal
  const h = fixture(async (_, input, _schema, signal, _config, session) => {
    const item = JSON.parse(input).work_item
    if (item.id === 'active' && item.acceptance === 'independent test') {
      calls.push('old')
      oldSignal = signal
      session!.event('session.started', { thread_id: 'original-writer' })
      await hold.stop
      if (route === 'unknown exit') throw new NativeExitUnconfirmed()
      return { thread_id: 'original-writer', turn_id: 'late', output: { state: 'ready', summary: 'obsolete result' } }
    }
    calls.push(item.id)
    return ready(item.id)
  })
  const writer = { ...step('active'), write_paths: ['audit'] }
  const start = h.prepare([writer, step('later', ['active'])], undefined, ['native'], 3)
  const id = start.task.id, read = () => h.engine.taskGroup(id, 'local-owner')
  const old = () => h.store.tickets.get(start.task.ticket_ids[0]!)!
  const assertWaiting = () => {
    const current = read()
    expect(current.task.draining_assignments).toEqual([old().assignments[0]!.id])
    for (const step of ['active', 'sibling', 'later']) {
      const ticket = current.work_items.find(t => t.step_id === step)!
      expect(ticket.attempts).toBe(0)
      if (step !== 'later') expect(() => h.engine.authorizeTicketExecution(h.store.tickets.get(ticket.id)!)).toThrow(/退出/)
    }
    expect(calls).toEqual(['old', 'free'])
    expect(current.delivery?.manifest).toBeUndefined()
  }
  h.effects.start()
  try {
    await vi.waitFor(() => expect(calls).toEqual(['old']), { timeout: 3000 })
    const proposal = h.engine.saveTaskPlan(id, { expected_version: read().task.version,
      steps: [{ ...writer, acceptance: 'revised', write_paths: ['fresh'] },
        { ...step('sibling'), write_paths: ['audit/report.md'] }, step('free')],
      revision_request: { base_hash: start.plan!.hash, links: [], reason: 'shift the old writer to a new path' } }, user())
    expect(oldSignal.aborted).toBe(false)
    expect(read().task.ticket_ids).toEqual(start.task.ticket_ids)
    const approval = user()
    h.engine.approveTaskStage(id, confirm(proposal), approval)
    expect(oldSignal.aborted).toBe(true)
    expect(read().plan!.hash).toBe(proposal.pending_plan!.hash)
    expect(read().task.ticket_ids).not.toContain(old().id)
    const inherited = start.task.ticket_ids[1]!
    expect(read().task.continuity).toEqual({ [inherited]: expect.objectContaining({ step_id: 'later', grant_id: start.grant!.id }) })
    expect(() => h.engine.authorizeTicketExecution(old())).toThrow()
    h.engine.approveTaskStage(id, confirm(proposal), approval)
    h.engine.dispatchTaskGroup(id)
    await vi.waitFor(() => expect(read().work_items.find(t => t.step_id === 'free')?.outcome).toBe('completed'), { timeout: 3000 })
    assertWaiting()
  } finally {
    hold.release()
    await h.effects.idle()
  }
  const original = old().assignments[0]!
  expect(old().ended?.outcome).toBe('stopped')
  expect(read().delivery?.artifacts.some(a => a.ticket_id === old().id) ?? false).toBe(false)
  if (route === 'unknown exit') {
    expect(original.native?.exit_unknown).toBe(true)
    h.dispatcher.recover()
    h.engine.taskGroupCancelled(id)
    h.engine.dispatchTaskGroup(id)
    await h.effects.idle()
    assertWaiting()
    expect(read().task.stage).toBe('waiting_input')
    return
  }
  expect(original.native?.late_receipt).toMatchObject({ thread_id: 'original-writer', turn_id: 'late',
    state: 'ready', summary: 'obsolete result' })
  expect(original.report?.state).not.toBe('ready')
  decideDelivery(h, id)
  const end = read()
  expect(end.task.draining_assignments).toBeUndefined()
  expect(end.task.stage, end.task.blocker).toBe('completed')
  expect(calls.slice(2).sort()).toEqual(['active', 'later', 'sibling'])
  expect(calls.indexOf('active')).toBeLessThan(calls.indexOf('later'))
  expect(end.work_items.every(t => t.attempts === 1 && t.outcome === 'completed')).toBe(true)
  const replacement = end.work_items.find(t => t.step_id === 'active')!
  const attempt = h.store.tickets.get(replacement.id)!.assignments[0]!
  expect(attempt.native?.late_receipt).toBeUndefined()
  expect(attempt.report?.summary).toBe('active completed')
  expect(end.delivery!.artifacts.filter(a => a.ticket_id === replacement.id)).toHaveLength(1)
  expect(end.delivery!.manifest).toBeDefined()
}, 15000)

it('rejects an obsolete approval when the affected step finishes before confirmation, then allows cancellation', async () => {
  const hold = latch(), starts: string[] = []
  const h = fixture(async (_, input) => {
    const id = JSON.parse(input).work_item.id
    starts.push(id)
    if (id === 'active') await hold.stop
    return ready(id)
  })
  const start = h.prepare([step('active')])
  const id = start.task.id, read = () => h.engine.taskGroup(id, 'local-owner')
  h.effects.start()
  let d: TaskGroupDetail
  try {
    await vi.waitFor(() => expect(starts).toEqual(['active']), { timeout: 3000 })
    d = h.engine.saveTaskPlan(id, { expected_version: read().task.version, steps: [{ ...step('active'), acceptance: 'new version' }],
      revision_request: { base_hash: start.plan!.hash, links: [], reason: 'only change the active step' } }, user())
    expect(read().approvals).toHaveLength(2)
    expect(read().task.ticket_ids).toEqual(start.task.ticket_ids)
  } finally {
    hold.release()
    await h.effects.idle()
  }
  expect(read().work_items.find(t => t.step_id === 'active')?.outcome).toBe('completed')
  expect(() => h.engine.approveTaskStage(id, confirm(d), user())).toThrow(/受影响的输入/)
  expect(read().approvals).toHaveLength(2)
  expect(read().task.ticket_ids).toEqual(start.task.ticket_ids)
  expect(read().plan!.hash).toBe(start.plan!.hash)
  expect(starts).toEqual(['active'])
  const cancelled = h.engine.cancelRevision(id, { expected_version: read().task.version }, user())
  expect(cancelled.task.pending_revision).toBeUndefined()
  expect(cancelled.task.stage).toBe('verifying')
  expect(decideDelivery(h, id).task.stage).toBe('completed')
  expect(planIndex(h.store, id, 'local-owner').items.find(p => p.id === d.pending_plan!.id)?.cancelled).toBe(true)
}, 15000)

it('executes two real repair rounds, revises one standard, then allows one repair before the global limit', async () => {
  const calls: string[] = []
  let reviews = 0
  const h = fixture(async (role, input, _schema, _signal, _configuration, session) => {
    const { work_item: item, delivery_candidates: inputs } = JSON.parse(input)
    const id = session!.resumed_thread?.replace('test-', '') ?? item.id
    calls.push(id)
    const result = role !== 'verifier' ? ready(id) : ready(id, {
      files: [], checks: inputs.map((f: { id: string; sha256: string }) => {
        const pass = ++reviews === 3
        return { artifact_id: f.id, sha256: f.sha256, method: 'independent retest', status: pass ? 'passed' : 'failed',
          evidence: pass ? 'resolved' : 'repeatable defect', ...(pass && { resolution: 'reran both previous failing cases after correction' }) }
      }),
    })
    session!.event('session.started', { thread_id: result.thread_id })
    session!.event('session.turn', { turn_id: result.turn_id, thread_id: result.thread_id })
    return result
  })
  const review = { ...step('test', ['maker']), role: 'verifier' }
  const start = h.prepare([step('maker'), review]), id = start.task.id
  const read = () => h.engine.taskGroup(id, 'local-owner')
  h.effects.start()
  await h.effects.idle()
  const repair = () => h.engine.reworkSteps(id, [{ step_id: 'maker', instruction: '修复已核实的缺陷' },
    { step_id: 'test', instruction: '复验之前失败的场景' }], user())
  for (let round = 1; round <= 2; round++) {
    expect(read().task.stage).toBe('verifying')
    expect(reviews).toBe(round)
    repair()
    await h.effects.idle()
  }
  decideDelivery(h, id)
  const before = read()
  expect(before.task.stage, before.task.blocker).toBe('completed')
  expect(before.task.automation?.[before.plan!.hash]?.reworks).toBe(2)
  const candidate = h.engine.saveTaskPlan(id, { expected_version: before.task.version,
    steps: [{ ...review, acceptance: 'now verify one additional regression' }],
    revision_request: { base_hash: before.plan!.hash, reason: 'new test requirement', links: [] } }, user())
  h.engine.approveTaskStage(id, confirm(candidate), user())
  await h.effects.idle()
  expect(read().task.automation?.[read().plan!.hash]?.reworks).toBe(2)
  repair()
  await h.effects.idle()
  const active = read()
  expect(active.task.stage, active.task.blocker).toBe('verifying')
  expect(active.task.automation?.[active.plan!.hash]?.reworks).toBe(3)
  expect(active.delivery?.manifest).toBeUndefined()
  expect(calls.filter(s => s === 'maker')).toHaveLength(4)
  expect(active.events.filter(e => e.type === 'execution.rework').map(e => e.data.round)).toEqual([1, 2, 3])
  expect(() => h.engine.reworkSteps(id, [{ step_id: 'maker', instruction: 'one more' }], user())).toThrow('3 轮')
  // A distinct supplement allowance must never increase the rework budget.
  expect(h.engine.canVerify(id)).toBe(true)
  expect(active.events.filter(e => e.type === 'execution.rework').every(e => !e.data.automatic)).toBe(true)
}, 15000)

it('does not stale a reviewed A change when unrelated B happens to complete the old release', async () => {
  const waitB = latch()
  const h = fixture(async (_, input, _schema, _signal, _config, session) => {
    const { work_item: item } = JSON.parse(input)
    const id = item?.id ?? session!.resumed_thread?.replace('test-', '')
    if (id === 'B') await waitB.stop
    return ready(id)
  })
  const start = h.prepare([step('A'), step('B')], undefined, ['native'], 2)
  const id = start.task.id, read = () => h.engine.taskGroup(id, 'local-owner')
  h.effects.start()
  let proposed: TaskGroupDetail
  try {
    await vi.waitFor(() => expect(read().work_items.find(t => t.step_id === 'A')?.outcome).toBe('completed'), { timeout: 3000 })
    const before = read()
    proposed = h.engine.saveTaskPlan(id, { expected_version: before.task.version,
      steps: [{ ...step('A'), acceptance: 'different verification target' }],
      revision_request: { base_hash: before.plan!.hash, reason: 'A only', links: [] } }, user())
    expect(proposed.pending_plan!.changes!.preserved).toEqual(['B'])
  } finally {
    waitB.release()
    await h.effects.idle()
  }
  const before = read()
  expect(before.work_items.find(t => t.step_id === 'B')?.outcome).toBe('completed')
  const active = h.engine.approveTaskStage(id, confirm(proposed), user())
  expect(active.plan!.revision).toBe(2)
  expect(active.grant!.id).not.toBe(start.grant!.id)
  expect(active.work_items.find(t => t.step_id === 'B')?.id).toBe(start.task.ticket_ids[1])
  await h.effects.idle()
  expect(read().work_items.find(t => t.step_id === 'B')?.attempts).toBe(1)
}, 15000)

it.each([false, true])('requires an explanation when a different verifier revisits the same failed P5 scenario (resolution=%s)', async explained => {
  let reviews = 0
  const requests: (string | undefined)[] = []
  const h = fixture(async (role, input, _schema, _signal, config, session) => {
    const { work_item: w, delivery_candidates: files } = JSON.parse(input)
    if (role !== 'verifier') return ready(w.id)
    requests.push(session?.resumed_thread)
    const first = ++reviews === 1
    const inputs: { id: string; sha256: string }[] = files
    const response = ready(config!.agent.id + '-' + w.id, {
      files: [], checks: inputs.map(f => ({ artifact_id: f.id, sha256: f.sha256,
        status: 'passed', method: 'inspect the frozen report', evidence: 'verified checksum' })),
      scenarios: [{ item_id: 'ui8s', artifact_ids: inputs.map(f => f.id), status: first ? 'failed' : 'passed',
        environment: 'simulation', method: 'timed smoke test', cases: 3, input: '12(6+x)', expected: '12x+72 in 8s',
        actual: first ? '8.2s, 8.3s, 8.1s' : '7.1s, 7.5s, 7.3s',
        reproduce: 'measure UI after submitting input', untested: 'real device',
        ...(!first && explained && { resolution: 'Rechecked the UI operation order, repeated original cases under unchanged 8s threshold' }) }],
    })
    session!.event('session.started', { thread_id: response.thread_id })
    session!.event('session.turn', { thread_id: response.thread_id, turn_id: response.turn_id })
    return response
  })
  const review: PlanStep = { ...step('review', ['service', 'android']), role: 'verifier',
    acceptance_items: [{ id: 'ui8s', outcome: 'P5 user interface responds within 8 seconds' }] }
  const id = h.prepare([step('service'), step('android'), review]).task.id
  const read = () => h.engine.taskGroup(id, 'local-owner')
  h.effects.start()
  await h.effects.idle()
  const before = read()
  expect(before.task.stage).toBe('verifying')
  expect(before.delivery!.scenarios?.[0]?.status).toBe('failed')
  expect(before.delivery!.manifest).toBeUndefined()
  const { id: _, version: __, ...fields } = h.settings.agents().find(a => a.role === 'verifier')!
  const newReviewer = h.settings.saveAgent(undefined, { ...fields, name: 'independent P5 reviewer' }, user())
  const pending = h.engine.saveTaskPlan(id, { expected_version: before.task.version,
    steps: [{ ...review, agent_id: newReviewer.id }],
    revision_request: { base_hash: before.plan!.hash, links: [], reason: 'different verifier, same P5 requirement' } }, user())
  h.engine.approveTaskStage(id, confirm(pending), user())
  await h.effects.idle()
  if (explained) decideDelivery(h, id)
  const final = read()
  expect(reviews).toBe(2)
  expect(requests).toEqual([undefined, undefined])
  const verificationThread = (detail: TaskGroupDetail) => h.store.tickets.get(detail.work_items.find(w => w.step_id === 'review')!.id)!
    .assignments.at(-1)?.native?.thread_id
  expect(verificationThread(final)).toBe('test-' + newReviewer.id + '-review')
  expect(verificationThread(final)).not.toBe(verificationThread(before))
  expect(final.delivery!.artifacts).toEqual(before.delivery!.artifacts)
  if (explained) {
    expect(final.task.stage, final.task.blocker).toBe('completed')
    expect(final.delivery!.scenarios?.at(-1)?.resolves).toContain(before.delivery!.scenarios![0]!.id)
  } else {
    expect(final.delivery!.manifest).toBeUndefined()
    expect(final.task.stage).not.toBe('completed')
    expect(h.engine.canVerify(id)).toBe(true)
    expect(final.delivery!.scenarios?.[0]?.status).toBe('failed')
  }
})
