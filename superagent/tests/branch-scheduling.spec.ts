import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { join } from 'node:path'
import { renameSync, writeFileSync } from 'node:fs'
import { replayProof } from '../src/cluster/branch-scheduling.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { deliveryHost, deliveryIdentity, deliveryRuntime } from './fixtures/task-delivery.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })
const step = (id: string, depends_on: string[] = [], role = 'executor'): PlanStep =>
  ({ id, title: id, role, depends_on, acceptance: '功能正常', write_paths: [] })
const reply = (thread_id: string, output: object) => ({ thread_id, turn_id: crypto.randomUUID(), output })
const ready = (id: string) => reply(id, { state: 'ready', summary: id + ' 已完成' })
function setup(steps: PlanStep[], worker: Reasoner['run'], master?: Reasoner['run']) {
  const host = deliveryHost({ run: worker })
  const controller = master && new Orchestrator(host.store, host.engine, { run: master }, { run: master }, host.effects, undefined, host.dispatcher)
  cleanups.push(async () => { controller?.close(); await host.close() })
  const start = host.prepare(steps, undefined, ['native'], 3), id = start.task.id
  host.effects.start()
  return { ...host, id, start, detail: () => host.engine.taskGroup(id, 'local-owner'),
    ticket: (step: string) => host.store.tickets.get(start.task.ticket_ids[steps.findIndex(s => s.id === step)]!)! }
}

it('schedules a newly ready independent branch after two failures and reopens only the explicit target', async () => {
  const calls: string[] = []
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  const h = setup([step('P1'), step('P2'), step('P3'), step('P4', ['P3']), step('P5', ['P2'])],
    async (_, input, _schema, _signal, _config, session) => {
      const id = session!.resumed_thread ?? JSON.parse(input).work_item.id
      calls.push(id)
      session!.event('session.started', { thread_id: id })
      if (id === 'P3') await delayed
      if (id === 'P1' || id === 'P2' && !session!.resumed_thread)
        return reply(id, { state: 'blocked', summary: '需要核对 ' + id })
      return ready(id)
    })
  try {
    await vi.waitFor(() => expect(h.ticket('P2').assignments[0]?.report?.state).toBe('blocked'))
    expect(() => h.engine.reworkSteps(h.id, [{ step_id: 'P3', instruction: '不可重开' }], deliveryIdentity())).toThrow()
    h.engine.reworkSteps(h.id, [{ step_id: 'P2', instruction: '修复接口' }], deliveryIdentity())
  } finally { release() }
  await h.effects.idle()
  expect(calls.sort(), JSON.stringify(h.detail().task.blocked_items)).toEqual(['P1', 'P2', 'P2', 'P3', 'P4', 'P5'])
  expect(h.detail().task.blocked_items?.map(b => b.step_id)).toEqual(['P1'])
  expect(h.detail().task.automation?.[h.start.plan!.hash]?.reworks).toBe(1)
})

it('gates actual launch on independent results, grants only one supplement and resumes that branch', async () => {
  const calls: string[] = []
  const h = setup([step('build'), step('review', ['build'], 'verifier'), step('dependent', ['review']), step('free')],
    async (role, input) => {
      const ctx = JSON.parse(input), id = ctx.work_item.id
      calls.push(id)
      if (role !== 'verifier' || id === 'review') return ready(id)
      return reply(id, { state: 'ready', summary: '补验', delivery: { files: [], checks: ctx.delivery_candidates.map((a: any) => ({
        artifact_id: a.id, sha256: a.sha256, status: 'passed', method: '独立运行', evidence: '输入 1 输出 2',
      })) } })
    })
  await h.effects.idle()
  expect(calls).not.toContain('dependent')
  expect(calls).toContain('free')
  expect(h.ticket('dependent').assignments).toEqual([])
  expect(() => h.engine.authorizeTicketExecution(h.ticket('dependent'))).toThrow()
  const blocked = h.detail()
  expect(blocked.task.blocked_items).toContainEqual(expect.objectContaining({ kind: 'acceptance', step_id: 'review', affected_steps: ['dependent'] }))
  expect(h.engine.canVerify(h.id)).toBe(true)
  h.engine.dispatchVerification(h.id, { expected_version: blocked.task.version }, deliveryIdentity())
  await h.effects.idle()
  expect(calls.filter(id => id === 'dependent')).toHaveLength(1)
  expect(h.engine.canVerify(h.id)).toBe(false)
  expect(h.detail().task.stage).toBe('verifying') // dependent's new output still needs independent evidence
})

it('never starts a dependent verifier on a failed prerequisite, even after all three repair rounds', async () => {
  const calls: string[] = []
  const h = setup([step('build'), step('first', ['build'], 'verifier'), step('second', ['first'], 'verifier')],
    async (role, input, _schema, _signal, _config, session) => {
      const ctx = JSON.parse(input), id = session!.resumed_thread ?? ctx.work_item.id
      calls.push(id)
      if (role !== 'verifier') return ready(id)
      return reply(id, { state: 'ready', summary: '发现缺陷', delivery: { files: [], checks: ctx.delivery_candidates.map((a: any) => ({
        artifact_id: a.id, sha256: a.sha256, status: 'failed', method: '负数试算', evidence: '输入 -1，预期报错，实际返回 0',
      })) } })
    })
  await h.effects.idle()
  expect(calls).toEqual(Array(4).fill(['build', 'first']).flat())
  expect(h.detail().task.blocker).toContain('3 轮')
  expect(h.ticket('second').assignments).toEqual([])
  expect(h.detail().delivery?.checks.filter(c => c.status === 'failed')).toHaveLength(4)
  expect(h.detail().delivery?.manifest).toBeUndefined()
}, 15000)

it('rechecks a verifier receipt withdrawn between enqueue and actual launch', async () => {
  const calls: string[] = []
  const h = setup([step('build'), step('review', ['build'], 'verifier'), step('next', ['review'])],
    async (role, input) => {
      const ctx = JSON.parse(input), id = ctx.work_item.id
      calls.push(id)
      if (role !== 'verifier') return ready(id)
      return reply(id, { state: 'ready', summary: '检查完成', delivery: { files: [], checks: ctx.delivery_candidates.map((f: any) => ({
        artifact_id: f.id, sha256: f.sha256, status: 'passed', method: '实际运行', evidence: '输入 1，输出 2',
      })) } })
    })
  const launch = h.dispatcher.port.start
  vi.spyOn(h.dispatcher.port, 'start').mockImplementation((ticket, assignment) => {
    launch(ticket, assignment)
    if (ticket.cluster?.stepId !== 'next') return
    const state = h.store.cluster.deliveries.get(h.id)!
    state.checks[0]!.review_reason = '启动前发现输入版本变化'
    h.store.cluster.deliveries.save(h.id, state)
  })
  await h.effects.idle()
  expect(calls).toEqual(['build', 'review'])
  expect(h.ticket('next').assignments).toHaveLength(1)
  expect(h.ticket('next').assignments[0]).toMatchObject({ deferred: true })
  expect(h.detail().task.blocked_items?.[0]?.kind).toBe('acceptance')
})

it('can obtain a read-only planner opinion even when unsafe effects deny all replay, with a parallel completion', async () => {
  const controls: string[][] = []
  let finish!: () => void
  const delayed = new Promise<void>(resolve => { finish = resolve })
  const h = setup([step('review'), step('sibling')], async (_, input, _schema, _signal, _config, session) => {
    const id = JSON.parse(input).work_item.id
    session!.event('session.started', { thread_id: id })
    if (id === 'sibling') { await delayed; return ready(id) }
    session!.event('item/started', { item: { id: 'send-1', type: 'http_post' } })
    throw new Error('network timeout')
  }, async (role, input) => {
    const ctx = JSON.parse(input)
    if (role === 'planner') {
      finish()
      await vi.waitFor(() => expect(h.ticket('sibling').ended?.outcome).toBe('completed'))
      return reply('planner', { response: { text: '先确认原请求状态', next: 'done', draft: '', review: 'none', participation: 'auto' } })
    }
    if (!ctx.source_ticket_id) return reply('master', { reply: '等待核查', questions: [] })
    controls.push(ctx.available_controls)
    if (ctx.planner_invite_available) return reply('master', { reply: '邀请规划', questions: [], invite_planner: { topic: '请求状态' } })
    return reply('master', { reply: ctx.planner_conclusion, questions: [] })
  })
  h.store.cluster.groups.save({ ...h.start.task, mode: 'plan' })
  try {
    await vi.waitFor(() => expect(h.detail().task.reply).toBe('先确认原请求状态'), { timeout: 5000 })
  } finally { finish() }
  await h.effects.idle()
  expect(controls).toEqual([[], []])
  expect(h.ticket('review').assignments).toHaveLength(1)
  expect(h.detail().task.stage).toBe('waiting_input')
}, 12000)

it('reconsiders an expired control on a fresh sibling receipt and persists one recovery', async () => {
  const attempts: string[] = []
  let decisions = 0, finish!: () => void
  const delayed = new Promise<void>(resolve => { finish = resolve })
  const h = setup([step('slow'), step('network'), step('free', ['slow'])],
    async (_, input, _schema, _signal, _config, session) => {
      const id = session!.resumed_thread ?? JSON.parse(input).work_item.id
      attempts.push(id)
      session!.event('session.started', { thread_id: id })
      if (id === 'slow') await delayed
      if (id === 'network' && !session!.resumed_thread) throw Object.assign(new Error('network timeout'), { retryAfter: '0' })
      return ready(id)
    }, async (_, input) => {
      const ctx = JSON.parse(input)
      if (!ctx.source_ticket_id) return reply('master', { reply: '已完成', questions: [] })
      if (++decisions === 1) {
        finish()
        await vi.waitFor(() => expect(h.ticket('free').ended?.outcome).toBe('completed'))
      }
      return reply('master', { reply: '恢复连接', control: 'resume_stalled', reason: '核对连接回执', impact: '网络任务',
        resume_when: '操作可安全重试', questions: [] })
    })
  try { await h.effects.idle() } finally { finish() }
  expect(attempts.sort(), h.detail().task.blocker).toEqual(['free', 'network', 'network', 'slow'])
  expect(decisions).toBe(2)
  expect(h.detail().events.filter(e => e.type === 'orchestrator.reconsider')).toHaveLength(1)
  expect(h.detail().events.filter(e => e.type === 'execution.auto_resumed')).toHaveLength(1)
  expect(h.detail().events.find(e => e.data.action === 'resume_stalled')?.data).toMatchObject({
    reason: '核对连接回执', impact: '网络任务', resume_when: '操作可安全重试',
  })
}, 10000)

it('restores exactly the queued attempt across dispatcher and SQLite restart, preserving unrelated holds and budget', async () => {
  const calls: string[] = []
  const adapter: Reasoner = { async run(_, input, _schema, _signal, _config, session) {
    const id = session!.resumed_thread ?? JSON.parse(input).work_item.id
    calls.push(id)
    session!.event('session.started', { thread_id: id })
    if (id !== 'independent' && !session!.resumed_thread) throw Object.assign(new Error('network timeout'), { retryAfter: '0' })
    return ready(id)
  } }
  const h = setup([step('a'), step('b'), step('independent')], adapter.run)
  await h.effects.idle()
  h.dispatcher.close()
  await h.effects.drain()
  const a = h.ticket('a'), b = h.ticket('b')
  const identity = deliveryIdentity()
  await h.engine.autoResumeStalled(h.id, [a.id], '仅恢复 a', identity)
  const pending = h.ticket('a').assignments.at(-1)!
  expect(h.effects.pending('launch', pending.id)).toBe(true)
  const store = new Store(h.filename), next = deliveryRuntime(store, adapter)
  try {
    next.dispatcher.recover()
    next.effects.start()
    await next.effects.idle()
    next.dispatcher.recover()
    await next.engine.autoResumeStalled(h.id, [a.id], '仅恢复 a', identity)
    await next.effects.idle()
    const detail = next.engine.taskGroup(h.id, 'local-owner')
    expect(detail.task.automation![h.start.plan!.hash]!.recoveries).toEqual({ [a.id]: 1 })
    expect(detail.grant).toEqual(h.start.grant)
    expect(store.tickets.get(a.id)!.assignments.at(-1)?.id).toBe(pending.id)
    expect(store.tickets.get(b.id)!.assignments).toEqual(b.assignments)
    expect(calls.sort()).toEqual(['a', 'a', 'b', 'independent'])
    expect(detail.task.blocked_items?.map(i => i.ticket_id)).toEqual([b.id])
    expect(detail.task.stage).toBe('waiting_input')
  } finally { next.dispatcher.close(); await next.effects.drain(); store.close() }
}, 10000)

it.each(['stored', 'unknown', 'quota'] as const)('investigates the same unfamiliar symptom using read-only evidence (%s)', async kind => {
  const receipts: string[] = [], controls: string[][] = []
  const h = setup([step('sync')], async (_, _input, _schema, _signal, _config, session) => {
    session!.event('session.started', { thread_id: 'sync' })
    if (session!.resumed_thread) return ready('sync')
    if (kind === 'quota') throw new Error('quota exceeded')
    return reply('sync', { state: 'blocked', summary: '极光帧未合拢，请核查 trace.txt' })
  }, async (_, input) => {
    const ctx = JSON.parse(input)
    if (!ctx.source_ticket_id) return reply('master', { reply: '完成', questions: [] })
    if (!ctx.inspection_results?.length) {
      controls.push(ctx.available_controls)
      return reply('master', { response: { action: 'project_read', path: 'trace.txt', start_line: 1, lines: 2 } })
    }
    const fact = ctx.inspection_results.at(-1).result.content
    receipts.push(fact)
    return reply('master', { response: { reply: '回执 ' + fact, questions: [], ...(fact === 'stored' ? {
      control: 'rework_steps', targets: [{ step_id: 'sync', instruction: '校对已保存的状态，补齐报告。' }],
    } : {}) } })
  })
  writeFileSync(join(h.directory, 'trace.txt'), kind)
  await h.effects.idle()
  expect(receipts).toEqual([kind])
  expect(controls).toEqual(kind === 'quota' ? [[]] : [['rework_steps']])
  expect(h.ticket('sync').assignments).toHaveLength(kind === 'stored' ? 2 : 1)
}, 10000)

it('rechecks a prior local-write receipt after backoff and before a queued launch', async () => {
  let count = 0
  const h = setup([step('worker')], async (_, _input, _schema, _signal, _config, session) => {
    count++
    session!.event('session.started', { thread_id: 'worker' })
    throw Object.assign(new Error('network timeout'), { retryAfter: '0' })
  })
  await h.effects.idle()
  const ticket = h.ticket('worker'), old = ticket.assignments.at(-1)!, initial = h.dispatcher.recovery(old.id)!
  const recovery = vi.spyOn(h.dispatcher.policy, 'recovery').mockReturnValue({ ...initial, side_effects: 'local_verifiable' })
  const invalidate = () => { recovery.mockReturnValue({ ...initial, side_effects: 'external_or_unknown' }) }
  await expect(h.engine.autoResumeStalled(h.id, [ticket.id], '复核', deliveryIdentity(), invalidate))
    .rejects.toMatchObject({ code: 'unsafe_replay' })
  expect(h.ticket('worker').assignments).toHaveLength(1)
  recovery.mockReturnValue({ ...initial, side_effects: 'local_verifiable' })
  const item = structuredClone(ticket)
  item.assignments.at(-1)!.native!.requests = [{ id: 'pending', ticket_id: item.id, assignment_id: old.id,
    method: 'approval', params: {}, state: 'pending', created_at: new Date().toISOString() }]
  expect(replayProof(item, recovery.getMockImplementation()!)).toBeUndefined()
  const launch = h.dispatcher.port.start
  vi.spyOn(h.dispatcher.port, 'start').mockImplementation((ticket, assignment) => { launch(ticket, assignment); invalidate() })
  await h.engine.autoResumeStalled(h.id, [ticket.id], '复核', deliveryIdentity())
  await h.effects.idle()
  expect(count).toBe(1)
  expect(h.ticket('worker').assignments.at(-1)).toMatchObject({ deferred: true, resumeThreadId: 'worker' })
  expect(h.detail().task.blocker).toContain('恢复前')
})

it.each(['replaced', 'stable', 'rewritten', 'other-write'] as const)('carries previously verified paths through continued work (%s)', async mode => {
  let calls = 0
  const h = setup([{ ...step('job'), write_paths: ['result.txt', 'another.txt'] }], async (_, _input, _schema, _signal, _config, session) => {
    session!.event('session.started', { thread_id: 'job' })
    session!.submission!('accepted')
    if (++calls === 3) return ready('job')
    if (calls === 1 || mode === 'rewritten' || mode === 'other-write') {
      const path = mode === 'other-write' && calls === 2 ? 'another.txt' : 'result.txt'
      const item = { id: 'edit', type: 'fileChange', changes: [{ path, kind: { type: 'update' } }] }
      session!.event('item/started', { item })
      writeFileSync(join(session!.directory, path), String(calls))
      session!.event('item/completed', { item: { ...item, status: 'completed' } })
    }
    throw Object.assign(new Error('worker timeout'), { retryAfter: '0' })
  })
  await h.effects.idle()
  const resume = () => h.engine.autoResumeStalled(h.id, [h.ticket('job').id], '核对上次写入', deliveryIdentity())
  await resume()
  await h.effects.idle()
  const [first, second] = h.ticket('job').assignments
  expect(second!.native?.resumption).toBe('confirmed')
  expect(h.dispatcher.recovery(second!.id)).toMatchObject({ submission: 'accepted',
    side_effects: mode === 'rewritten' || mode === 'other-write' ? 'local_verifiable' : 'none' })
  if (mode === 'other-write') expect(h.dispatcher.recovery(second!.id)?.audit?.verified_files).toBe(2)
  if (mode === 'replaced' || mode === 'other-write') {
    const path = join(h.directory, 'result.txt')
    renameSync(path, join(h.directory, 'previous.txt'))
    writeFileSync(path, '1')
    expect(h.dispatcher.recovery(first!.id)?.side_effects).toBe('external_or_unknown')
    await expect(resume()).rejects.toMatchObject({ code: 'unsafe_replay' })
    expect(calls).toBe(2)
    expect(h.detail().task.automation![h.start.plan!.hash]!.recoveries).toEqual({ [h.ticket('job').id]: 1 })
  } else {
    await resume()
    await h.effects.idle()
    expect(calls).toBe(3)
    expect(h.detail().task.stage).toBe('completed')
  }
}, 10000)

it('can reorder only currently queued ready siblings, without bypassing dependencies or issuing a second launch', async () => {
  const starts: string[] = []
  let release!: () => void
  const delayed = new Promise<void>(resolve => { release = resolve })
  const h = setup([...['a', 'b', 'c', 'd', 'e', 'f'].map(id => step(id)), step('locked', ['a'])],
    async (_, input, _schema, _signal, _config, session) => {
      const id = JSON.parse(input).work_item.id
      starts.push(id)
      session!.event('session.started', { thread_id: id })
      if (id === 'a') return reply(id, { state: 'blocked', summary: '源数据不足' })
      if (['b', 'c', 'd'].includes(id)) await delayed
      return ready(id)
    }, async (_, input) => {
      const ctx = JSON.parse(input)
      if (!ctx.source_ticket_id) return reply('master', { reply: '已完成', questions: [] })
      expect(ctx.ready_step_ids).toContain('f')
      expect(ctx.ready_step_ids).not.toContain('locked')
      return reply('master', { reply: '优先整理现有数据', questions: [], control: 'prioritize_ready', ready_step_id: 'f' })
    })
  try {
    await vi.waitFor(() => expect(h.detail().events.some(e => e.data.action === 'prioritize_ready')).toBe(true), { timeout: 3000 })
  } finally { release() }
  await h.effects.idle()
  expect(starts.indexOf('f')).toBeLessThan(starts.indexOf('e'))
  expect(starts.sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
  expect(h.ticket('locked').assignments).toEqual([])
}, 10000)

it.each(['pause', 'revoke', 'invalid_target'] as const)('rejects a stale or out-of-scope master request (%s)', async mode => {
  const h = setup([step('source'), step('untouched')], async (_, input, _schema, _signal, _config, session) => {
    const id = JSON.parse(input).work_item.id
    session!.event('session.started', { thread_id: id })
    if (id === 'untouched') return ready(id)
    await vi.waitFor(() => expect(h.ticket('untouched').ended?.outcome).toBe('completed'))
    return reply(id, { state: 'blocked', summary: '核查已有记录' })
  }, async (_, input) => {
    const ctx = JSON.parse(input)
    if (!ctx.source_ticket_id) return reply('master', { reply: '结束', questions: [] })
    const current = h.detail()
    if (mode === 'pause') h.engine.pauseTaskExecution(h.id, { expected_version: current.task.version }, deliveryIdentity())
    if (mode === 'revoke') h.store.cluster.grants.revoke(current.grant!.id, new Date().toISOString())
    return reply('master', { reply: '申请返工', questions: [], control: 'rework_steps',
      targets: [{ step_id: mode === 'invalid_target' ? 'untouched' : 'source', instruction: '重新执行' }] })
  })
  await h.effects.idle()
  expect(h.detail().events.some(e => e.type === 'execution.rework')).toBe(false)
  expect(h.ticket('untouched').assignments).toHaveLength(1)
  expect(h.ticket('source').assignments).toHaveLength(1)
  if (mode === 'pause') expect(h.detail().task.paused).toBe(true)
  if (mode === 'revoke') expect(h.detail().grant?.revoked_at).toBeTruthy()
}, 10000)
