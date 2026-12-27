import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { deliveryHost, deliveryIdentity, deliveryRuntime } from './fixtures/task-delivery.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
const answer = (output: object, thread_id = 'master') => ({ output, thread_id, turn_id: crypto.randomUUID() })
const titles = ['教学引擎', 'Android', '课堂', '命题', '周教研']
const conclusion = '逐项核实文件和原生回执，再决定是否恢复。'
const question = '交接时是否排除了仅供参考的成果？'
const objection = '不能将尚未核实的历史参考直接用于本轮验收。'
const summary = '已核对登记记录，仍需查证实际交接。'
type Scenario = 'done' | 'timeout' | 'twice' | 'question' | 'disagree' | 'partial' | 'summary' | 'waiting' | 'unknown'

// Let the dispatcher persist five failures before attaching the master. Only the
// model calls are simulated. All notices, claims, meetings and replies use SQLite.
async function p6(coverage: number | 'legacy' | 'foreign' = 5, scenario: Scenario = 'done') {
  const workers: string[] = []
  const worker: Reasoner = { async run(_, input, _schema, _signal, _config, session) {
    const id = session!.resumed_thread ?? JSON.parse(input).work_item.id
    workers.push(id)
    session!.event('session.started', { thread_id: id })
    // These cases must actively withhold an otherwise available resume control.
    if (scenario === 'disagree' || scenario === 'partial') {
      session!.event('session.turn', { thread_id: id, turn_id: crypto.randomUUID() })
      session!.submission!('accepted')
      throw Object.assign(new Error('network timeout'), { retryAfter: '0' })
    }
    return answer({ state: 'blocked', summary: '需要复核的工作项 ' + id }, id)
  } }
  const h = deliveryHost(worker)
  const gate = Promise.withResolvers<void>()
  const chat = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  let controller: Orchestrator | undefined
  cleanups.push(async () => { controller?.close(); gate.resolve(); chat.resolve(); second.resolve(); await h.close() })
  const start = h.prepare(titles.map((title, i) => ({ title, id: 'p6-' + i, role: 'executor',
    acceptance: '核验接口和测试结果', depends_on: [], write_paths: [] })), undefined, ['native'], 3)
  const id = start.task.id, owner = start.task.owner
  h.store.cluster.groups.save({ ...start.task, mode: 'plan' })
  h.effects.start()
  await h.effects.idle()
  const task = () => h.store.cluster.groups.get(id)!
  const events = () => h.store.cluster.events.list(0, id, 1000)
  expect(task().blocked_items).toHaveLength(5)
  const notices = h.store.db.prepare("SELECT value FROM effect WHERE kind='communication' ORDER BY seq").all()
    .map(row => JSON.parse(String(row.value)) as { ticketId: string; assignmentId: string })
  expect(notices).toHaveLength(5)
  const covered = notices.slice(0, typeof coverage === 'number' ? coverage : 1).map(n => n.ticketId)
  if (coverage === 'foreign') covered.push('f'.repeat(32))
  const calls: { source_ticket_id: string; planner_conclusion?: string; blocked_items: { ticket_id: string }[]
    available_controls: string[]; planner_invite_available: boolean; planner_failure?: { meeting_id: string }
    planner_review?: { kind: string; unresolved: string[]; entries: { author: string; text: string }[] }
    review_items?: { ticket_id: string }[] }[] = []
  const plannerInputs: { recovery_items: { ticket_id: string }[]; blocked_items: { ticket_id: string }[] }[] = []
  const meetingPhases: string[] = []
  const twoTurns = ['question', 'disagree', 'partial', 'summary', 'waiting'].includes(scenario)
  const run: Reasoner['run'] = async (role, input, _schema, _signal, config, _session, observe) => {
    const ctx = JSON.parse(input)
    if (role === 'planner') {
      plannerInputs.push(ctx)
      if (scenario === 'unknown') {
        const thread = config?.text_session?.id ?? 'planner'
        observe?.({ thread_id: thread, turn_id: 'unknown-turn', delivery: 'native',
          steer: async () => ({ state: 'unknown', code: 'receipt_lost', message: '未收到确认。' }) })
        await gate.promise
        observe?.(undefined)
        return { thread_id: thread, turn_id: 'unknown-turn', output: { response: { text: conclusion, next: 'done', draft: '' } } }
      }
      await gate.promise
      if ((scenario === 'timeout' && plannerInputs.length === 1) || (scenario === 'twice' && plannerInputs.length <= 2))
        throw new Error('planner timeout')
      if (twoTurns) return answer({ response: {
        text: scenario === 'disagree' ? objection : question, next: scenario === 'waiting' ? 'user' : 'peer',
        draft: '', review: scenario === 'partial' ? 'none' : scenario === 'disagree' ? 'disagree' : 'question', participation: 'auto',
      } }, 'planner')
      return answer({ response: { text: conclusion, next: 'done', draft: '', review: 'none', participation: 'auto' } }, 'planner')
    }
    if (ctx.purpose === 'meeting') {
      meetingPhases.push(ctx.phase)
      if (ctx.phase === 'summary') return answer({ response: { text: summary, next: 'done', draft: '' } })
      if (scenario === 'summary') await second.promise
      return answer({ response: { text: conclusion, next: scenario === 'partial' ? 'peer' : 'done',
        draft: '', review: 'agree', participation: 'auto' } })
    }
    if (ctx.purpose === 'task_message') {
      await chat.promise
      return answer({ reply: '正在核对中。', forward: null })
    }
    if (!ctx.source_ticket_id) return answer({ reply: '已记录', questions: [] })
    calls.push(ctx)
    if (scenario === 'twice' && ctx.planner_failure && plannerInputs.length === 2) await second.promise
    if (calls.length === 1) return answer({ reply: '请规划核查', questions: [],
      invite_planner: { topic: '复核 P6 阻塞依据', ...(twoTurns && { budget: 2 }), ...(coverage !== 'legacy' && { covered_ticket_ids: covered }) } })
    return answer({ reply: ctx.planner_conclusion ?? '等待更多信息', questions: [] })
  }
  const master: Reasoner = scenario === 'unknown' ? { run, supportsSteering: true,
    capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false } } : { run }
  controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  const room = () => controller!.meetings.get(String(events().find(e => e.data.action === 'invite_planner')!.data.recovery_meeting_id), owner)
  await h.effects.idle('communication')
  if (coverage !== 'foreign') {
    expect(events().filter(e => e.type === 'orchestrator.notice_failed')).toEqual([])
    await vi.waitFor(() => expect(plannerInputs, room().error).toHaveLength(1))
  }
  return { ...h, id, owner, controller, notices, covered, worker, master, workers, task, events, calls, room,
    plannerInputs, meetingPhases, finish: () => gate.resolve(), replyToUser: () => chat.resolve(), finishSecond: () => second.resolve() }
}

it('rejects a premature summary without interrupting the first planner response', async () => {
  const h = await p6()
  const room = h.room()
  expect(room.entries.map(e => e.author)).toEqual(['orchestrator'])
  expect(() => h.controller.meetings.update(room.id, { action: 'summarize', expected_version: room.version }, deliveryIdentity())).toThrow(/规划/)
  expect(h.room()).toMatchObject({ state: 'discussing', version: room.version, speaker: 'planner' })
  h.finish()
  await h.effects.idle()
  expect(h.meetingPhases).toEqual([])
  expect(h.room().entries.map(e => e.author)).toEqual(['orchestrator', 'planner'])
  expect(h.room().recovery_review).toEqual({ kind: 'complete', state: 'decided' })
  expect(h.calls.map(c => c.planner_conclusion)).toEqual([undefined, conclusion])
  expect(h.plannerInputs).toHaveLength(1)
})

it('does not hand off after a user interjection with unknown delivery and never retries the interjection', async () => {
  const h = await p6(5, 'unknown')
  const room = h.room()
  expect(room.guidance?.targets.some(t => t.available)).toBe(true)
  h.controller.meetings.update(room.id, { action: 'send', expected_version: room.version, text: '先不要恢复执行。' }, deliveryIdentity())
  await vi.waitFor(() => expect(h.room().queued_messages?.[0]).toMatchObject({ state: 'unknown', steering: { state: 'unknown' } }))
  h.finish()
  await h.effects.idle()
  expect(h.room().entries.map(e => e.author)).toEqual(['orchestrator', 'planner'])
  expect(h.room().queued_messages?.[0]?.state).toBe('unknown')
  expect(h.room().return_result).toBeUndefined()
  expect(h.events().some(e => e.data.reviewed_assignments)).toBe(false)
  expect(h.calls.map(c => c.source_ticket_id).sort()).toEqual([...h.covered].sort())
  expect(h.calls.some(c => c.planner_conclusion || c.planner_failure)).toBe(false)
  expect(h.plannerInputs).toHaveLength(1)
})

it('reports each failed planner attempt once without reusing the previous failure receipt', async () => {
  const h = await p6(5, 'twice')
  h.finish()
  await h.effects.idle()
  const first = h.room(), version = h.task().version
  expect(first.recovery_review).toEqual({ kind: 'failure', state: 'decided' })
  expect(h.calls.filter(c => c.planner_failure)).toHaveLength(1)
  h.controller.meetings.update(first.id, { action: 'continue', expected_version: first.version }, deliveryIdentity())
  try {
    await vi.waitFor(() => expect(h.room().recovery_review).toEqual({ kind: 'failure', state: 'processing' }))
  } finally { h.finishSecond() }
  await h.effects.idle()
  const second = h.room()
  expect(second.version).toBeGreaterThan(first.version)
  expect(second.recovery_review).toEqual({ kind: 'failure', state: 'decided' })
  for (const failureVersion of [first.version, second.version]) {
    h.effects.enqueue('communication', 'review-failure:' + first.id, { ...h.notices[0]!,
      review: { meetingId: first.id, taskVersion: version, conclusion: 0, failureVersion } })
    await h.effects.idle()
  }
  expect(h.plannerInputs).toHaveLength(2)
  expect(h.calls.filter(c => c.planner_failure).map(c => c.source_ticket_id)).toEqual([h.covered[0], h.covered[0]])
  const reports = h.events().filter(e => e.type === 'orchestrator.review_failure_report' && e.data.review_failure_id === first.id)
  expect(reports.map(e => e.data.review_failure_version)).toEqual([first.version, second.version])
  expect(h.events().some(e => e.data.reviewed_assignments)).toBe(false)
  expect(h.calls.some(c => c.planner_conclusion)).toBe(false)
  expect(h.task().version).toBe(version)
  expect(h.workers).toHaveLength(5)
})

it('hands a two-turn question and agreement back to the task controller exactly once', async () => {
  const h = await p6(5, 'question')
  h.finish()
  await h.effects.idle()
  const room = h.room()
  const invite = h.store.memory.entries.find?.(h.id, 'communication-reply:' + h.notices[0]!.assignmentId + ':0')
  expect(invite).toMatchObject({ actor: 'orchestrator', kind: 'agent.reply',
    recovery_meeting_id: room.id, content: expect.stringContaining('已邀请规划') })
  expect(invite?.meeting_id).toBeUndefined()
  expect(room.entries.map(e => e.review)).toEqual([undefined, 'question', 'agree'])
  expect(room).toMatchObject({ remaining: 0, budget: 2, unresolved: [question], state: 'paused', end_reason: 'budget_exhausted' })
  expect(room.return_result, room.error).toEqual({ mode: 'auto', status: 'sent' })
  expect(room.recovery_review).toEqual({ kind: 'questions', state: 'decided' })
  expect(h.calls).toHaveLength(2)
  expect(h.calls[1]).toMatchObject({ source_ticket_id: h.covered[0], planner_conclusion: conclusion, planner_invite_available: false,
    planner_review: { kind: 'questions', unresolved: [question], evidence: expect.any(Array), entries: expect.arrayContaining([
      expect.objectContaining({ author: 'planner', text: question }), expect.objectContaining({ author: 'orchestrator', text: conclusion }),
    ]) } })
  expect(h.calls[1]?.review_items?.map(i => i.ticket_id).sort()).toEqual([...h.covered].sort())
  expect(h.events().filter(e => e.data.review_meeting_id === room.id)).toHaveLength(1)
  expect(h.effects.pending('communication')).toBe(false)
  // A later summary may update the meeting, but cannot reopen a settled review.
  h.controller.meetings.update(room.id, { action: 'summarize', expected_version: room.version }, deliveryIdentity())
  await h.effects.idle()
  expect(h.room().entries.at(-1)?.text, h.room().error).toBe(summary)
  expect(h.room().unresolved).toEqual([question])
  expect(h.room().recovery_review).toBeUndefined()
  h.controller.meetings.update(room.id, { action: 'summarize', expected_version: h.room().version }, deliveryIdentity())
  await h.effects.idle()
  expect(h.room().entries.slice(-2).map(e => e.text)).toEqual([summary, summary])
  expect(h.room().recovery_review).toBeUndefined()
  expect(h.calls).toHaveLength(2)
  expect(h.events().filter(e => e.data.review_meeting_id === room.id)).toHaveLength(1)
  expect(h.workers).toHaveLength(5)
})

it.each(['disagree', 'partial'] as const)('only offers read-only investigation on a %s handoff, even with replayable workers', async scenario => {
  const h = await p6(5, scenario)
  expect(h.calls[0]?.available_controls).toContain('resume_stalled')
  h.finish()
  await h.effects.idle()
  const room = h.room()
  expect(room).toMatchObject({ state: 'paused', end_reason: 'budget_exhausted', return_result: { mode: 'auto', status: 'sent' } })
  if (scenario === 'disagree') {
    expect(room.unresolved).toEqual([objection])
    expect(room.pending_objections).toMatchObject([{ author: 'planner', entry_index: 1, response_index: 2 }])
    expect(() => h.controller.meetings.update(room.id, { action: 'finalize', expected_version: room.version }, deliveryIdentity())).toThrow(/分歧/)
  }
  expect(h.calls).toHaveLength(2)
  expect(h.calls[1]).toMatchObject({ planner_conclusion: conclusion, planner_invite_available: false, available_controls: [],
    planner_review: scenario === 'disagree' ? { kind: 'objections', unresolved: [objection] } : { kind: 'partial' } })
  expect(h.events().some(e => e.type === 'execution.auto_resumed')).toBe(false)
  expect(h.workers).toHaveLength(5)
})

it.each(['pause', 'end'] as const)('drops an already queued review after the user chooses %s', async action => {
  const h = await p6(5, 'question')
  const msg = h.controller.message(h.id, { text: '请说明目前的状态' }, deliveryIdentity())
  await vi.waitFor(() => expect(h.effects.running('master_message', msg.id)).toBe(true))
  h.finish()
  await h.effects.idle('meeting')
  const room = h.room()
  expect(room.recovery_review).toEqual({ kind: 'questions', state: 'queued' })
  h.controller.meetings.update(room.id, { action, expected_version: room.version }, deliveryIdentity())
  h.replyToUser()
  await h.effects.idle()
  expect(h.room().end_reason).toBe(action === 'pause' ? 'paused_by_user' : 'ended_by_user')
  expect(h.calls.map(c => c.source_ticket_id).sort()).toEqual([...h.covered].sort())
  expect(h.calls.some(c => c.planner_conclusion || c.planner_failure)).toBe(false)
  expect(h.events().some(e => e.data.reviewed_assignments)).toBe(false)
  expect(h.effects.pending('communication')).toBe(false)
  expect(h.workers).toHaveLength(5)
})

it('hands back a requested summary with an open question and ignores the interrupted speaker', async () => {
  const h = await p6(5, 'summary')
  h.finish()
  await vi.waitFor(() => expect(h.meetingPhases).toEqual(['discussion']))
  const room = h.room()
  expect(room.unresolved).toEqual([question])
  h.controller.meetings.update(room.id, { action: 'summarize', expected_version: room.version }, deliveryIdentity())
  h.finishSecond()
  await h.effects.idle()
  expect(h.meetingPhases).toEqual(['discussion', 'summary'])
  expect(h.room()).toMatchObject({ state: 'paused', end_reason: 'budget_exhausted', unresolved: [question], conclusion_version: 1,
    return_result: { mode: 'auto', status: 'sent' } })
  expect(h.room().entries.slice(1).map(e => e.text)).toEqual([question, summary])
  expect(h.calls).toHaveLength(2)
  expect(h.calls[1]).toMatchObject({ planner_conclusion: summary, planner_review: { kind: 'questions', unresolved: [question] } })
  expect(h.workers).toHaveLength(5)
})

it.each([5, 3, 'legacy'] as const)('holds only the explicitly selected P6 notices and returns one opinion (%s)', async coverage => {
  const h = await p6(coverage)
  const uncovered = h.notices.slice(h.covered.length).map(n => n.ticketId)
  const waiting = h.store.db.prepare("SELECT value FROM effect WHERE kind='communication' ORDER BY seq").all()
  expect(waiting.map(r => JSON.parse(String(r.value)))).toEqual(h.notices.slice(1, h.covered.length))
  expect(h.calls[0]!.blocked_items.map(b => b.ticket_id).sort()).toEqual(h.notices.map(n => n.ticketId).sort())
  expect(h.calls.map(c => c.source_ticket_id)).toEqual([h.covered[0], ...uncovered])
  expect(h.plannerInputs[0]!.recovery_items.map(item => item.ticket_id).sort()).toEqual([...h.covered].sort())
  expect(h.plannerInputs[0]!.blocked_items.map(item => item.ticket_id).sort()).toEqual([...h.covered].sort())
  expect(h.room().state).toBe('discussing')
  const message = h.controller.message(h.id, { text: '当前进展如何？' }, deliveryIdentity())
  h.replyToUser()
  await h.effects.idle('master_message')
  expect(h.events().filter(e => e.data.id === message.id).at(-1)?.type).toBe('conversation.replied')
  expect(h.room().state).toBe('discussing')
  h.finish()
  await h.effects.idle()
  expect(h.room().return_result, h.room().error).toEqual({ mode: 'auto', status: 'sent' })
  expect(h.calls.map(c => c.planner_conclusion).filter(Boolean)).toEqual([conclusion])
  expect(h.calls.at(-1)?.planner_review?.kind).toBe('complete')
  expect(h.calls).toHaveLength(2 + uncovered.length)
  if (coverage !== 'legacy') expect(h.calls.at(-1)?.review_items?.map(item => item.ticket_id).sort()).toEqual([...h.covered].sort())
  expect(h.workers).toHaveLength(5)
  expect(h.task().blocked_items).toHaveLength(5)
  expect(h.effects.pending('communication')).toBe(false)
  // A stale copy of either kind of effect must never re-enter the model.
  for (const n of h.notices) h.effects.enqueue('communication', n.assignmentId, n)
  h.effects.enqueue('communication', 'review:' + h.room().id, { ...h.notices[0]!,
    review: { meetingId: h.room().id, taskVersion: h.task().version, conclusion: 1 } })
  await h.effects.idle()
  expect(h.calls).toHaveLength(2 + uncovered.length)
  expect(h.plannerInputs).toHaveLength(1)
})

it('serves a newly queued user message before a pending review without overlapping master calls', async () => {
  const h = await p6()
  const first = h.controller.message(h.id, { text: '当前进度如何？' }, deliveryIdentity())
  await vi.waitFor(() => expect(h.effects.running('master_message', first.id)).toBe(true))
  h.finish()
  await h.effects.idle('meeting')
  expect(h.effects.pending('communication', 'review:' + h.room().id)).toBe(true)
  const second = h.controller.message(h.id, { text: '请先说明阻塞原因。', delivery: 'queue' }, deliveryIdentity())
  expect(h.calls).toHaveLength(1)
  h.replyToUser()
  await h.effects.idle()
  const events = h.events()
  const replies = events.filter(e => e.type === 'conversation.replied')
  expect(replies.map(e => e.data.id)).toEqual([first.id, second.id])
  const handoff = events.find(e => e.data.review_meeting_id === h.room().id)
  expect(handoff?.seq).toBeGreaterThan(replies[1]!.seq)
  expect(h.calls).toHaveLength(2)
  expect(h.calls[1]?.planner_conclusion).toBe(conclusion)
})

it('rejects a foreign ticket atomically without suppressing pending notices', async () => {
  const h = await p6('foreign')
  expect(h.events().filter(e => e.type === 'orchestrator.notice_failed')).toHaveLength(1)
  expect(h.events().some(e => e.data.action === 'invite_planner')).toBe(false)
  expect(h.calls.map(c => c.source_ticket_id)).toEqual(h.notices.map(n => n.ticketId))
  expect(h.plannerInputs).toHaveLength(0)
  expect(h.workers).toHaveLength(5)
})

it.each([false, true])('revalidates an old paused invitation against all four unmarked result receipts (missing receipt=%s)', async missing => {
  const h = await p6('legacy', 'timeout')
  h.finish()
  await h.effects.idle()
  const room = h.room()
  expect(room.state).toBe('paused')
  // The former host persisted neither an item array nor impact markers.
  // Recreate those data shapes only in this throwaway database.
  h.store.db.prepare("UPDATE kv SET value=json_remove(value,'$.recovery_items') WHERE key=?").run('meeting:' + room.id)
  h.store.db.prepare(`UPDATE cluster_event SET value=json_remove(value,'$.data.covered_items','$.data.review_basis')
    WHERE group_id=? AND value ->> '$.data.recovery_meeting_id'=?`).run(h.id, room.id)
  const rows = h.store.db.prepare(`UPDATE cluster_event SET value=json_remove(value,'$.version_impact')
    WHERE group_id=? AND value ->> '$.type'='orchestrator.message' AND value ->> '$.version_impact'='display'`).run(h.id)
  expect(rows.changes).toBe(4)
  if (missing) h.store.db.prepare(`UPDATE cluster_memory_entry SET value=json_remove(value,'$.turn_id')
    WHERE group_id=? AND entry_key=?`).run(h.id, 'communication-reply:' + h.notices[2]!.assignmentId + ':0')
  const resume = () => h.controller.meetings.update(room.id, { action: 'continue', expected_version: room.version }, deliveryIdentity())
  if (missing) {
    expect(resume).toThrow(/版本/)
    expect(h.plannerInputs).toHaveLength(1)
    return
  }
  resume()
  await h.effects.idle()
  expect(h.room().return_result, h.room().error).toEqual({ mode: 'auto', status: 'sent' })
  expect(h.plannerInputs[1]!.recovery_items.map(item => item.ticket_id)).toEqual([h.covered[0]])
  expect(h.calls.filter(c => c.planner_conclusion)).toHaveLength(1)
  expect(h.workers).toHaveLength(5)
})

it.each(['timeout', 'end', 'pause', 'waiting'] as const)('releases all four pending notices exactly once after %s', async reason => {
  const h = await p6(5, reason === 'timeout' || reason === 'waiting' ? reason : 'done')
  expect(h.calls).toHaveLength(1)
  const room = h.room()
  if (reason === 'end' || reason === 'pause') h.controller.meetings.update(room.id, { action: reason, expected_version: room.version }, deliveryIdentity())
  h.finish()
  await h.effects.idle()
  expect(h.room().state).toBe(reason === 'end' ? 'ended' : reason === 'waiting' ? 'waiting' : 'paused')
  expect(h.calls.filter(c => !c.planner_failure).map(c => c.source_ticket_id).sort()).toEqual([...h.covered].sort())
  expect(h.calls.filter(c => c.planner_failure)).toHaveLength(reason === 'timeout' ? 1 : 0)
  expect(h.calls.some(c => c.planner_conclusion)).toBe(false)
  expect(h.effects.pending('communication')).toBe(false)
  expect(h.task().version).toBe(h.events().find(e => e.data.action === 'invite_planner')!.version + 4)
  expect(h.events().some(e => e.data.reviewed_assignments)).toBe(false)
  if (reason === 'timeout') {
    const failed = h.room()
    expect(failed).toMatchObject({ end_reason: 'turn_failed', error_kind: 'runtime',
      recovery_review: { kind: 'failure', state: 'decided' } })
    expect(failed.return_result).toBeUndefined()
    expect(h.calls.find(c => c.planner_failure)).toMatchObject({ source_ticket_id: h.covered[0], available_controls: [],
      planner_failure: { meeting_id: room.id, error_kind: 'runtime', speaker: 'planner' } })
    h.effects.enqueue('communication', 'review-failure:' + room.id, { ...h.notices[0]!,
      review: { meetingId: room.id, taskVersion: h.task().version, conclusion: 0, failureVersion: failed.version } })
    await h.effects.idle()
    expect(h.calls.filter(c => c.planner_failure)).toHaveLength(1)
    expect(h.events().filter(e => e.data.review_failure_id === room.id)).toMatchObject([{ type: 'orchestrator.review_failure_report' }])
    expect(h.plannerInputs).toHaveLength(1)
    h.controller.meetings.update(room.id, { action: 'continue', expected_version: h.room().version }, deliveryIdentity())
    await h.effects.idle()
    expect(h.room().return_result, h.room().error).toEqual({ mode: 'auto', status: 'sent' })
    expect(h.calls.map(c => c.planner_conclusion).filter(Boolean)).toEqual([conclusion])
    expect(h.calls.filter(c => c.planner_failure)).toHaveLength(1)
    expect(h.plannerInputs).toHaveLength(2)
  }
  expect(h.workers).toHaveLength(5)
})

it('shows a failed controller response separately from planner failure and still permits manual continuation', async () => {
  const h = await p6(5, 'timeout')
  const blocked = Promise.withResolvers<void>()
  const respond = h.master.run
  h.master.run = async (...args) => {
    if (JSON.parse(args[1]).planner_failure) {
      await blocked.promise
      throw new Error('controller unavailable')
    }
    return respond(...args)
  }
  h.finish()
  try {
    await vi.waitFor(() => expect(h.room().recovery_review).toEqual({ kind: 'failure', state: 'processing' }))
  } finally { blocked.resolve() }
  await h.effects.idle()
  const failed = h.room()
  expect(failed.recovery_review).toEqual({ kind: 'failure', state: 'failed' })
  expect(h.events().filter(e => e.data.review_failure_id === failed.id)).toMatchObject([{ type: 'orchestrator.notice_failed' }])
  expect(h.events().some(e => e.data.reviewed_assignments)).toBe(false)
  h.controller.meetings.update(failed.id, { action: 'continue', expected_version: failed.version }, deliveryIdentity())
  await h.effects.idle()
  expect(h.room().recovery_review).toEqual({ kind: 'complete', state: 'decided' })
  expect(h.calls.filter(c => c.planner_conclusion)).toHaveLength(1)
  expect(h.plannerInputs).toHaveLength(2)
  expect(h.workers).toHaveLength(5)
})

it.each(['planner', 'handoff', 'question'] as const)('reconciles P6 on SQLite reopen during %s without retrying the planner or the first notice', async phase => {
  const h = await p6(5, phase === 'question' ? 'question' : 'done')
  const room = h.room()
  if (phase !== 'planner') {
    // While the master is replying to a user, its single session must not also
    // run the just-returned review. This leaves a durable handoff for restart.
    const msg = h.controller.message(h.id, { text: '请说明目前的状态' }, deliveryIdentity())
    await vi.waitFor(() => expect(h.effects.running('master_message', msg.id)).toBe(true))
    h.finish()
    await h.effects.idle('meeting')
    expect(h.room().return_result).toEqual({ mode: 'auto', status: 'sent' })
    expect(h.effects.pending('communication', 'review:' + room.id)).toBe(true)
    expect(h.calls).toHaveLength(1)
    if (phase === 'question') {
      const pending = h.room()
      expect(pending).toMatchObject({ state: 'paused', unresolved: [question], recovery_review: { kind: 'questions', state: 'queued' } })
      expect(() => h.controller.meetings.update(room.id, { action: 'summarize', expected_version: pending.version }, deliveryIdentity())).toThrow(/总控/)
      expect(h.room().version).toBe(pending.version)
    }
  }
  // Copy only committed fixture state at the crash boundary.
  const filename = join(h.directory, 'crash.sqlite')
  h.store.db.prepare('VACUUM INTO ?').run(filename)
  h.controller.close()
  h.finish()
  h.replyToUser()
  await h.effects.drain()
  const store = new Store(filename), runtime = deliveryRuntime(store, h.worker)
  const next = new Orchestrator(store, runtime.engine, h.master, h.master, runtime.effects, undefined, runtime.dispatcher)
  try {
    runtime.dispatcher.recover()
    next.recover()
    runtime.effects.start()
    await runtime.effects.idle()
    next.recover()
    await runtime.effects.idle()
    if (phase === 'planner') {
      expect(next.meetings.get(room.id, h.owner)).toMatchObject({ state: 'paused', error: expect.stringMatching(/重启|退出/) })
      expect(h.calls.map(c => c.source_ticket_id).sort()).toEqual([...h.covered].sort())
    } else {
      expect(h.calls).toHaveLength(2)
      expect(h.calls[1]?.planner_conclusion).toBe(conclusion)
      if (phase === 'question') {
        expect(h.calls[1]?.planner_review).toMatchObject({ kind: 'questions', unresolved: [question] })
        for (const n of h.notices) runtime.effects.enqueue('communication', n.assignmentId, n)
        runtime.effects.enqueue('communication', 'review:' + room.id, { ...h.notices[0]!,
          review: { meetingId: room.id, taskVersion: store.cluster.groups.get(h.id)!.version, conclusion: 1 } })
        await runtime.effects.idle()
        expect(h.calls).toHaveLength(2)
        expect(store.cluster.events.list(0, h.id, 1000).filter(e => e.data.review_meeting_id === room.id)).toHaveLength(1)
      }
    }
    expect(h.plannerInputs).toHaveLength(1)
    expect(h.workers).toHaveLength(5)
    expect(runtime.effects.pending('communication')).toBe(false)
  } finally { next.close(); runtime.dispatcher.close(); await runtime.effects.drain(); store.close() }
})

it.each(['grant', 'plan', 'assignment', 'directory', 'environment', 'permission', 'evidence', 'version'] as const)('rejects stale P6 advice and refuses continuation after a change to %s', async change => {
  const h = await p6()
  const task = h.task(), { grants, groups, plans, projects } = h.store.cluster
  if (change === 'grant') grants.revoke(task.grant_id!, new Date().toISOString())
  if (change === 'plan') {
    const plan = { ...plans.get(task.plan_id!)!, id: crypto.randomUUID(), hash: 'replacement' }
    plans.add(plan)
    groups.save({ ...task, plan_id: plan.id })
  }
  if (change === 'assignment') {
    // Replace a non-origin assignment. Checking the inviting ticket alone would miss this.
    const step_id = h.store.tickets.get(h.covered[3]!)!.cluster!.stepId
    h.engine.reworkSteps(h.id, [{ step_id, instruction: '核对新的接口说明' }], deliveryIdentity())
    await h.effects.idle('launch')
  }
  if (change === 'directory') projects.save({ ...projects.get(task.project_id!)!, working_directory: join(h.directory, 'other') })
  if (change === 'environment') projects.save({ ...projects.get(task.project_id!)!, environment: { kind: 'conda', executable: process.execPath, prefix: h.directory } })
  if (change === 'permission') groups.save({ ...task, network_access: !task.network_access })
  if (change === 'evidence') {
    const ticket = h.store.tickets.get(h.covered[2]!)!
    ticket.assignments.at(-1)!.report!.summary = '收到新的执行回执'
    h.store.tickets.save(ticket)
  }
  if (change === 'version') {
    groups.save({ ...task, version: task.version + 1 })
    // Progress on its own is not evidence that the missing version was harmless.
    h.store.cluster.events.add({ task_group_id: h.id, at: new Date().toISOString(), version: task.version + 1,
      type: 'collaboration.progress', data: { text: '普通进度' } })
  }
  h.finish()
  await h.effects.idle()
  const room = h.room()
  expect(room).toMatchObject({ state: 'paused', error_kind: 'review_invalid' })
  const reason = { grant: /授权/, plan: /计划/, assignment: /派工|工作项/, directory: /目录|环境/, environment: /环境/,
    permission: /授权|执行范围/, evidence: /依据|回执/, version: /版本/ }[change]
  expect(room.error).toMatch(reason)
  expect(room.return_result).toBeUndefined()
  expect(room.entries.some(entry => entry.author === 'planner')).toBe(false)
  expect(() => h.controller.meetings.update(room.id, { action: 'continue', expected_version: room.version }, deliveryIdentity())).toThrow(reason)
  expect(h.calls.some(c => c.planner_conclusion)).toBe(false)
  expect(h.events().some(e => e.type === 'execution.auto_resumed')).toBe(false)
  expect(h.workers).toHaveLength(change === 'assignment' ? 6 : 5)
})
