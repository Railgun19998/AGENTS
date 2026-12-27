import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
const answer = (output: object, thread_id = 'master') => ({ output, thread_id, turn_id: crypto.randomUUID() })
const steps = ['source', 'one', 'two', 'outside'] as const
type Step = typeof steps[number]
type Review = {
  source_ticket_id: string
  remaining_recoveries: number
  available_controls: string[]
  review_items: { ticket_id: string; assignment_id: string; step_id: string; title: string; can_resume: boolean }[]
}

// Queue all worker notices before starting the controller. The last ticket is
// eligible for recovery in its own right but outside this specific invitation.
async function batch(selected: Step[] | undefined, mode: 'unsafe' | 'budget' | 'file' = 'unsafe', fault?: 'mismatch' | 'save',
  questionBudget?: number) {
  const resumed: string[] = []
  const worker: Reasoner = { async run(_, input, _schema, _signal, _config, session) {
    const id = session!.resumed_thread ?? JSON.parse(input).work_item.id
    session!.event('session.started', { thread_id: id })
    const turn_id = crypto.randomUUID()
    session!.event('session.turn', { thread_id: id, turn_id })
    session!.submission!('accepted')
    if (session!.resumed_thread) {
      resumed.push(id)
      return { thread_id: id, turn_id: fault === 'mismatch' ? crypto.randomUUID() : turn_id, output: { state: 'ready', summary: id + ' 已恢复' } }
    }
    if (mode === 'unsafe' && id === 'source') {
      session!.event('item/started', { item: { id: 'external', type: 'http_post' } })
    }
    if (mode === 'file' && id === 'one') {
      const item = { id: 'edit', type: 'fileChange', changes: [{ path: 'result.txt', kind: { type: 'update' } }] }
      session!.event('item/started', { item })
      writeFileSync(join(session!.directory, 'result.txt'), 'original')
      session!.event('item/completed', { item: { ...item, status: 'completed' } })
    }
    throw Object.assign(new Error('network timeout'), { retryAfter: '0' })
  } }
  const h = deliveryHost(worker)
  let controller: Orchestrator | undefined
  cleanups.push(async () => { controller?.close(); await h.close() })
  const start = h.prepare(steps.map(id => ({ id, role: 'executor', title: id, acceptance: '核查本项',
    depends_on: [], write_paths: mode === 'file' && id === 'one' ? ['result.txt'] : [] })))
  const id = start.task.id, hash = start.plan!.hash
  const ticketId = (step: Step) => start.task.ticket_ids[steps.indexOf(step)]!
  const ticket = (step: Step) => h.store.tickets.get(ticketId(step))!
  const task = () => h.store.cluster.groups.get(id)!
  const initial = mode === 'budget' ? { [ticketId('source')]: 2 } : {}
  h.store.cluster.groups.save({ ...start.task, mode: 'plan', automation: { [hash]: { recoveries: initial, reworks: 0 } } })
  h.effects.start()
  await h.effects.idle()
  expect(task().blocked_items).toHaveLength(4)
  const proof = () => h.dispatcher.recovery(ticket('one').assignments[0]!.id)
  if (mode === 'file') expect(proof()?.side_effects).toBe('local_verifiable')
  const reviews: Review[] = []
  if (fault === 'save') h.store.db.exec(`CREATE TEMP TRIGGER reject_decision BEFORE INSERT ON cluster_event
    WHEN NEW.value ->> '$.data.reviewed_assignments' IS NOT NULL BEGIN SELECT RAISE(ABORT, 'test rollback'); END`)
  let invited = false
  const master: Reasoner = { async run(role, input) {
    const ctx = JSON.parse(input)
    if (role === 'planner' && questionBudget) return answer({ response: {
      text: '首项外部操作有回执吗？', next: 'peer', draft: '', review: 'question', participation: 'auto',
    } }, 'planner')
    if (role === 'planner') return answer({ response: {
      text: '核实每项条件后再决定是否恢复', next: 'done', draft: '', review: 'none', participation: 'auto',
    } }, 'planner')
    if (ctx.purpose === 'meeting') return answer({ response: {
      text: '首项等待回执，另外两项独立核查。', next: 'done', draft: '', review: 'agree', participation: 'auto',
    } })
    if (!invited && ctx.source_ticket_id) {
      invited = true
      return answer({ reply: '请复核前三项', questions: [],
        invite_planner: { topic: '核查重试条件', budget: questionBudget, covered_ticket_ids: steps.slice(0, 3).reverse().map(ticketId) } })
    }
    if (!ctx.planner_conclusion) return answer({ reply: '等待核实', questions: [] })
    reviews.push(ctx)
    // The saved, previously verified native write changes *after* the host
    // presents the choices. A valid model selection cannot override this.
    if (mode === 'file') writeFileSync(join(h.directory, 'result.txt'), 'changed!')
    return answer({ reply: '申请恢复所选项', questions: [], control: 'resume_stalled', resume_ticket_ids: selected?.map(ticketId) })
  } }
  controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  await h.effects.idle()
  const events = h.store.cluster.events.list(0, id, 1000)
  const failures = events.filter(e => e.type === 'orchestrator.notice_failed')
  if (questionBudget) {
    const invitation = events.find(e => e.data.action === 'invite_planner')!
    const room = controller.meetings.get(String(invitation.data.recovery_meeting_id), start.task.owner)
    expect(room.entries).toHaveLength(3)
    expect(room.remaining).toBe(questionBudget - 2)
    expect(room.unresolved).toEqual(['首项外部操作有回执吗？'])
    expect(room.recovery_review).toEqual({ kind: 'questions', state: 'decided', action: 'resume_stalled' })
    expect(reviews[0]).toMatchObject({ planner_review: { kind: 'questions', unresolved: room.unresolved },
      available_controls: ['resume_stalled'] })
  }
  expect(reviews, JSON.stringify(failures)).toHaveLength(1)
  expect(reviews[0]!.source_ticket_id).toBe(ticketId('source'))
  expect(reviews[0]!.remaining_recoveries).toBe(mode === 'budget' ? 1 : 3)
  expect(reviews[0]!.available_controls).toContain('resume_stalled')
  expect(reviews[0]!.review_items).toEqual(expect.arrayContaining(steps.slice(0, 3).map(step => expect.objectContaining({
    step_id: step, title: step, ticket_id: ticketId(step), assignment_id: ticket(step).assignments[0]!.id,
    can_resume: step !== 'source' || mode === 'file',
  }))))
  expect(reviews[0]!.review_items).toHaveLength(3)
  return { ...h, id, ticketId, ticket, resumed, initial, proof, failures,
    attempts: steps.map(step => ticket(step).assignments.length), recoveries: task().automation![hash]!.recoveries,
    actions: events.filter(e => e.type === 'execution.auto_resumed') }
}

it.each([2, 10])('hands off unresolved facts but only resumes independently safe siblings (budget %i)', async budget => {
  const h = await batch(['two'], 'unsafe', undefined, budget)
  expect(h.resumed, JSON.stringify(h.failures)).toEqual(['two'])
  expect(h.attempts).toEqual([1, 1, 2, 1])
  expect(h.recoveries).toEqual({ [h.ticketId('two')]: 1 })
  expect(h.actions).toHaveLength(1)
}, 15000)

it('resumes just the selected siblings with confirmed threads while the unsafe source stays blocked', async () => {
  const h = await batch(['two', 'one'])
  expect(h.resumed.sort(), JSON.stringify(h.failures)).toEqual(['one', 'two'])
  expect(h.attempts).toEqual([1, 2, 2, 1])
  expect(h.recoveries).toEqual({ [h.ticketId('one')]: 1, [h.ticketId('two')]: 1 })
  expect(h.actions).toHaveLength(1)
  for (const step of ['one', 'two'] as const) expect(h.ticket(step).assignments[1]!.native?.resumption).toBe('confirmed')
}, 15000)

it('keeps a resumed worker unconfirmed when the final turn receipt does not match', async () => {
  const h = await batch(['two'], 'unsafe', 'mismatch')
  expect(h.resumed).toEqual(['two'])
  expect(h.ticket('two').assignments[1]).toMatchObject({ native: { resumption: 'unconfirmed' }, report: { state: 'blocked' } })
  expect(h.ticket('two').ended).toBeUndefined()
}, 15000)

it('rolls back queued launches, counters and notice settlement together when saving the decision fails', async () => {
  const h = await batch(['two', 'one'], 'unsafe', 'save')
  expect(h.resumed).toEqual([])
  expect(h.recoveries).toEqual({})
  expect(h.attempts).toEqual([1, 1, 1, 1])
  expect(h.actions).toEqual([])
  expect(h.failures).toHaveLength(1)
  for (const step of ['one', 'two'] as const)
    expect(h.store.memory.entries.find?.(h.id, 'communication-reply:' + h.ticket(step).assignments[0]!.id + ':0')).toBeDefined()
}, 15000)

it.each<[Step[] | undefined]>([[['one', 'outside']], [['one', 'source']], [['one', 'one']], [[]], [undefined]])(
  'rejects the entire selection for out-of-scope, unsafe, duplicate, empty or missing targets %j', async selected => {
    const h = await batch(selected)
    expect(h.actions).toEqual([])
    expect(h.attempts).toEqual([1, 1, 1, 1])
    expect(h.recoveries).toEqual({})
  }, 15000)

it('spends the last recovery on one chosen sibling without reopening the source or the other eligible ticket', async () => {
  const h = await batch(['two'], 'budget')
  expect(h.resumed, JSON.stringify(h.failures)).toEqual(['two'])
  expect(h.attempts).toEqual([1, 1, 2, 1])
  expect(h.recoveries).toEqual({ ...h.initial, [h.ticketId('two')]: 1 })
  expect(h.actions).toHaveLength(1)
  await expect(h.engine.autoResumeStalled(h.id, [h.ticketId('one')], '复核', deliveryIdentity()))
    .rejects.toMatchObject({ code: 'recovery_limit' })
}, 15000)

it('keeps the per-ticket cap and refuses a batch that would exceed the remaining plan budget', async () => {
  const h = await batch(['one', 'two'], 'budget')
  expect(h.attempts).toEqual([1, 1, 1, 1])
  expect(h.recoveries).toEqual(h.initial)
  expect(h.actions).toEqual([])
  await expect(h.engine.autoResumeStalled(h.id, [h.ticketId('source')], '复核', deliveryIdentity()))
    .rejects.toMatchObject({ code: 'recovery_limit' })
}, 15000)

it('rejects a reviewed batch when a previously proven file changes before the decision commits', async () => {
  const h = await batch(['one', 'two'], 'file')
  expect(h.proof()?.side_effects).toBe('external_or_unknown')
  expect(h.attempts).toEqual([1, 1, 1, 1])
  expect(h.actions).toEqual([])
  await expect(h.engine.autoResumeStalled(h.id, [h.ticketId('one')], '复核', deliveryIdentity()))
    .rejects.toMatchObject({ code: 'unsafe_replay' })
}, 15000)
