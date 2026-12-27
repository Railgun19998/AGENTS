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

// Let the dispatcher persist five failures before attaching the master. Only the
// model calls are simulated. All notices, claims, meetings and replies use SQLite.
async function p6(coverage: number | 'legacy' | 'foreign' = 5, failFirstTurn = false) {
  const workers: string[] = []
  const worker: Reasoner = { async run(_, input, _schema, _signal, _config, session) {
    const id = session!.resumed_thread ?? JSON.parse(input).work_item.id
    workers.push(id)
    session!.event('session.started', { thread_id: id })
    return answer({ state: 'blocked', summary: '需要复核的工作项 ' + id }, id)
  } }
  const h = deliveryHost(worker)
  const gate = Promise.withResolvers<void>()
  const chat = Promise.withResolvers<void>()
  let controller: Orchestrator | undefined
  cleanups.push(async () => { controller?.close(); gate.resolve(); chat.resolve(); await h.close() })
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
    review_items?: { ticket_id: string }[] }[] = []
  const plannerInputs: { recovery_items: { ticket_id: string }[]; blocked_items: { ticket_id: string }[] }[] = []
  const master: Reasoner = { async run(role, input) {
    const ctx = JSON.parse(input)
    if (role === 'planner') {
      plannerInputs.push(ctx)
      await gate.promise
      if (failFirstTurn && plannerInputs.length === 1) throw new Error('planner timeout')
      return answer({ response: { text: conclusion, next: 'done', draft: '', review: 'none', participation: 'auto' } }, 'planner')
    }
    if (ctx.purpose === 'task_message') {
      await chat.promise
      return answer({ reply: '正在核对中。', forward: null })
    }
    if (!ctx.source_ticket_id) return answer({ reply: '已记录', questions: [] })
    calls.push(ctx)
    if (calls.length === 1) return answer({ reply: '请规划核查', questions: [],
      invite_planner: { topic: '复核 P6 阻塞依据', ...(coverage !== 'legacy' && { covered_ticket_ids: covered }) } })
    return answer({ reply: ctx.planner_conclusion ?? '等待更多信息', questions: [] })
  } }
  controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  const room = () => controller!.meetings.get(String(events().find(e => e.data.action === 'invite_planner')!.data.recovery_meeting_id), owner)
  await h.effects.idle('communication')
  if (coverage !== 'foreign') {
    expect(events().filter(e => e.type === 'orchestrator.notice_failed')).toEqual([])
    await vi.waitFor(() => expect(plannerInputs, room().error).toHaveLength(1))
  }
  return { ...h, id, owner, controller, notices, covered, worker, master, workers, task, events, calls, room,
    plannerInputs, finish: () => gate.resolve(), replyToUser: () => chat.resolve() }
}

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
  const h = await p6('legacy', true)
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

it.each(['timeout', 'end'] as const)('releases all four pending notices exactly once after %s', async reason => {
  const h = await p6(5, reason === 'timeout')
  expect(h.calls).toHaveLength(1)
  const room = h.room()
  if (reason === 'end') h.controller.meetings.update(room.id, { action: 'end', expected_version: room.version }, deliveryIdentity())
  h.finish()
  await h.effects.idle()
  expect(h.room().state).toBe(reason === 'end' ? 'ended' : 'paused')
  expect(h.calls.map(c => c.source_ticket_id).sort()).toEqual([...h.covered].sort())
  expect(h.calls.some(c => c.planner_conclusion)).toBe(false)
  expect(h.effects.pending('communication')).toBe(false)
  if (reason === 'timeout') {
    h.controller.meetings.update(room.id, { action: 'continue', expected_version: h.room().version }, deliveryIdentity())
    await h.effects.idle()
    expect(h.room().return_result, h.room().error).toEqual({ mode: 'auto', status: 'sent' })
    expect(h.calls.map(c => c.planner_conclusion).filter(Boolean)).toEqual([conclusion])
    expect(h.plannerInputs).toHaveLength(2)
  }
  expect(h.workers).toHaveLength(5)
})

it.each(['planner', 'handoff'] as const)('reconciles P6 on SQLite reopen during %s without retrying the planner or the first notice', async phase => {
  const h = await p6()
  const room = h.room()
  if (phase === 'handoff') {
    // While the master is replying to a user, its single session must not also
    // run the just-returned review. This leaves a durable handoff for restart.
    const msg = h.controller.message(h.id, { text: '请说明目前的状态' }, deliveryIdentity())
    await vi.waitFor(() => expect(h.effects.running('master_message', msg.id)).toBe(true))
    h.finish()
    await h.effects.idle('meeting')
    expect(h.room().return_result).toEqual({ mode: 'auto', status: 'sent' })
    expect(h.effects.pending('communication', 'review:' + room.id)).toBe(true)
    expect(h.calls).toHaveLength(1)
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
