import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { CodexReasoner, type Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { resolve } from 'node:path'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const close: (() => Promise<void>)[] = []
afterEach(async () => { for (const stop of close.splice(0)) await stop() })
const reply = (output: unknown, thread_id = 'master') => ({ output, thread_id, turn_id: crypto.randomUUID() })
const step = { id: 'build', title: '构建', role: 'executor' as const, acceptance: '测试命令 pnpm test，路径 src/main.ts，接口字段 count', depends_on: [] }
function setup(worker: Reasoner, action: (controls: string[]) => object, steps: import('../src/cluster/model.ts').PlanStep[] = [step]) {
  const h = deliveryHost(worker), calls: string[][] = []
  const master: Reasoner = { run: async (_, input) => {
    const ctx = JSON.parse(input)
    if (ctx.stage === 'completed' || ctx.purpose !== 'master_communication') return reply({ reply: '完成', questions: [] })
    calls.push(ctx.available_controls)
    return reply({ reply: '请核对', questions: [], ...action(ctx.available_controls) })
  } }
  const controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  close.push(async () => { controller.close(); await h.close() })
  const start = h.prepare(steps), id = start.task.id
  h.effects.start()
  return { ...h, id, calls, start, detail: () => h.engine.taskGroup(id, 'local-owner'),
    attempt: () => h.store.tickets.get(start.task.ticket_ids[0]!)!.assignments.at(-1)! }
}
const resume = (controls: string[]) => controls.includes('resume_stalled') ? { control: 'resume_stalled' } : {}

it.each(['startup-hang', 'no-turn-ack'])('only retries confirmed pre-submit timeout: %s', async scenario => {
  const before = scenario === 'startup-hang'
  const adapter = new CodexReasoner({ prefix: [resolve('tests/fixtures/' + (before ? 'codex-server.mjs' : 'native-codex-server.mjs')), scenario],
    timeout_ms: 10000, startup_timeout_ms: 1200 })
  const times: number[] = []
  const h = setup({ async run(...args) {
    times.push(Date.now())
    if (times.length === 1) return adapter.run(...args)
    return reply({ state: 'ready', summary: '恢复成功' }, 'worker')
  } }, resume)
  await h.effects.idle()
  const first = h.store.tickets.get(h.start.task.ticket_ids[0]!)!.assignments[0]!
  expect(h.dispatcher.recovery(first.id)).toMatchObject({ error_class: 'transient', tool_records_complete: before, submission: before ? 'not_sent' : 'sending',
    side_effects: before ? 'none' : 'external_or_unknown' })
  expect(times).toHaveLength(before ? 2 : 1)
  if (before) expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(6200)
  else expect(h.calls).toEqual([[]])
}, 20000)

it.each(['fake timeout', 'cleanup failed', 'approval pending'])('never replays an unproven startup: %s', async kind => {
  const h = setup({ async run(_, input, schema, signal, config, session) {
    session!.submission!('starting')
    session!.event('session.started', { thread_id: 'worker' })
    if (kind === 'approval pending') {
      session!.submission!('sending')
      session!.submission!('accepted')
      void session!.request('item/commandExecution/requestApproval', { command: 'echo test' }).catch(() => {})
    }
    throw new Error(kind === 'cleanup failed' ? '原生进程清理超时，无法确认退出' : 'Codex 启动超时，尚未发送任务。')
  } }, resume)
  await h.effects.idle()
  expect(h.dispatcher.recovery(h.attempt().id)).toMatchObject({ side_effects: 'external_or_unknown' })
  expect(h.calls).toEqual([[]])
}, 10000)

it('charges controller-directed upstream repairs to the same plan and stops after three rounds', async () => {
  const turns: string[] = []
  const h = setup({ run: async (_, input, schema, signal, config, session) => {
    const id = session!.resumed_thread ?? JSON.parse(input).work_item.id
    session!.event('session.started', { thread_id: id })
    turns.push(id)
    return reply(id === 'build' ? { state: 'ready', summary: '接口' } : { state: 'blocked', summary: '上游 build 字段不匹配' }, id)
  } }, controls => controls.includes('rework_steps') ? {
    control: 'rework_steps', targets: [{ step_id: 'build', instruction: '修复字段' }],
  } : {}, [step, { ...step, id: 'consumer', role: 'analyst', depends_on: ['build'] }])
  await h.effects.idle()
  expect(h.calls, h.detail().task.blocker).toEqual([['rework_steps'], ['rework_steps'], ['rework_steps'], []])
  expect(turns).toEqual(Array(4).fill(['build', 'consumer']).flat())
  expect(h.detail().task.automation![h.start.plan!.hash]!.reworks).toBe(3)
  expect(() => h.engine.reworkSteps(h.id, [{ step_id: 'consumer', instruction: '改派' }], deliveryIdentity())).toThrow('已返工 3 轮')
}, 15000)

it('wakes without a user, backs off on disconnect and timeout, honors Retry-After and persists both limits', async () => {
  const times: number[] = []
  const h = setup({ run: async (_, input, schema, signal, config, session) => {
    const thread = session!.resumed_thread ?? JSON.parse(input).work_item.id
    session!.event('session.started', { thread_id: thread })
    times.push(Date.now())
    if (times.length === 1) throw new Error('ECONNRESET')
    if (times.length === 2) throw new Error('stream timeout')
    if (thread === 'next') throw Object.assign(new Error('429'), { headers: { 'Retry-After': '1' } })
    return reply({ state: 'ready', summary: '恢复成功' }, thread)
  } }, resume, [step, { ...step, id: 'next', depends_on: ['build'] }])
  await h.effects.idle()
  expect(times, h.detail().task.blocker).toHaveLength(5)
  for (const [i, delay] of [5000, 15000, 0, 1000].entries()) expect(times[i + 1]! - times[i]!).toBeGreaterThanOrEqual(delay)
  expect(times[4]! - times[3]!).toBeLessThan(5000)
  const [first, second] = h.start.task.ticket_ids
  expect(h.calls).toEqual([['resume_stalled'], ['resume_stalled'], ['resume_stalled'], []])
  const reopened = new Store(h.filename)
  try {
    expect(reopened.cluster.groups.get(h.id)!.automation![h.start.plan!.hash]).toEqual({
      reworks: 0, recoveries: { [first!]: 2, [second!]: 1 } })
  } finally { reopened.close() }
  await expect(h.engine.autoResumeStalled(h.id, [second!], 'retry', deliveryIdentity())).rejects.toMatchObject({ code: 'recovery_limit' })
}, 45000)

it.each(['external', 'missing record', '401', 'quota', 'sandbox denied', 'model_missing', 'ENOENT', 'step limit'])('stops and reports %s without duplicate communication', async kind => {
  const h = setup({ run: async (_, input, schema, signal, config, session) => {
    session!.event('session.started', { thread_id: 'worker' })
    if (kind === 'external' || kind === 'missing record') {
      const item = { id: 'op', type: kind === 'external' ? 'http_post' : 'read_file' }
      session!.event('item/started', { item })
      if (kind === 'external') session!.event('item/completed', { item })
    }
    throw new Error(kind + ' network timeout Retry-After: 0')
  } }, resume)
  await h.effects.idle()
  const ticketId = h.start.task.ticket_ids[0]!, assignmentId = h.attempt().id
  h.effects.enqueue('communication', 'duplicate', { ticketId, assignmentId })
  await h.effects.idle()
  expect(h.calls).toEqual(kind === 'step limit' ? [['resume_stalled'], ['resume_stalled'], []] : [[]])
  expect(h.detail().task).toMatchObject({ stage: 'waiting_input', reply: '请核对' })
  const unsafe = kind === 'external' || kind === 'missing record'
  if (unsafe) expect(h.dispatcher.recovery(assignmentId)).toMatchObject({ side_effects: 'external_or_unknown', tool_records_complete: kind === 'external' })
  await expect(h.engine.autoResumeStalled(h.id, [ticketId], 'retry', deliveryIdentity())).rejects.toMatchObject({
    code: unsafe ? 'unsafe_replay' : kind === 'step limit' ? 'recovery_limit' : 'not_transient' })
}, 10000)

it.each(['technical', '业务选择是什么？', '是否允许扩权访问目录？', 'mixed'])('routes the entire batch: %s', async kind => {
  const facts = ['测试命令是什么？', '文件路径在哪里？', '接口字段是什么？']
  const questions = (kind === 'technical' ? facts : kind === 'mixed' ? [...facts, '是否批准发布？'] : [kind])
    .map((question, i) => ({ question, id: String(i) }))
  const answers = ['pnpm test', 'src/main.ts', 'count'].map((answer, i) => ({ id: String(i), answer }))
  let result: unknown
  const h = setup({ run: async (_, input, schema, signal, config, session) => {
    result = await session!.request('item/tool/requestUserInput', { questions })
    return reply({ state: 'ready', summary: 'done' }, 'worker')
  } }, controls => controls.includes('answer_worker_questions') ? { control: 'answer_worker_questions', answers } : { questions })
  const request = () => h.attempt()?.native?.requests?.[0]
  await vi.waitFor(() => expect(request()?.answered_by ?? request()?.communication?.state).toBe(kind === 'technical' ? 'orchestrator' : 'ready'), { timeout: 5000 })
  const pending = request()!
  h.effects.enqueue('communication', 'duplicate', { ticketId: pending.ticket_id, assignmentId: pending.assignment_id, requestId: pending.id })
  if (kind === 'technical') {
    await h.effects.idle()
    expect(result).toEqual({ answers: Object.fromEntries(answers.map(a => [a.id, { answers: [a.answer] }])) })
    expect(h.detail().events.find(e => e.type === 'worker.questions_answered')?.data.actor).toBe('orchestrator')
    expect(h.detail().task.stage).toBe('completed')
  } else {
    expect(pending.communication?.questions).toEqual(questions)
    expect(result).toBeUndefined()
    h.dispatcher.respond(h.id, pending.id, { decision: 'reject', expected_version: h.detail().task.version }, deliveryIdentity())
    await h.effects.idle()
  }
  expect(h.calls).toEqual(kind === 'technical' ? [['answer_worker_questions']] : [[]])
}, 10000)
