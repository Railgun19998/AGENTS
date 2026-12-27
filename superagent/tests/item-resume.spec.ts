import type { IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { clusterRoutes } from '../src/app/cluster-http.ts'
import { Effects } from '../src/app/effects.ts'
import { managementHandler } from '../src/app/http.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { captureResponse } from './fixtures/http-response.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const close: (() => Promise<void>)[] = []
afterEach(async () => { for (const fn of close.splice(0)) await fn() })

async function blocked(repeat = false) {
  const calls: { step: string; thread?: string }[] = []
  const h = deliveryHost({ async run(_, input, _schema, _signal, _config, session) {
    const step = JSON.parse(input).work_item.id
    const thread_id = 'thread-' + step, turn_id = crypto.randomUUID()
    calls.push({ step, thread: session!.resumed_thread })
    session!.submission!('starting')
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    session!.submission!('accepted')
    if (!session!.resumed_thread) {
      if (step === 'a' && !repeat) session!.event('native.tool', { name: 'shell', id: 'unresolved', status: 'started' })
      throw new Error('controlled stop')
    }
    if (repeat && step === 'a' && calls.filter(c => c.step === 'a').length === 2)
      throw Object.assign(new Error('network timeout'), { retryAfter: '0' })
    return { thread_id, turn_id, output: { state: 'ready', summary: '完成接续' } }
  } })
  close.push(() => h.close())
  const start = h.prepare([
    { id: 'a', role: 'executor', title: '甲', acceptance: '检查甲', depends_on: [], write_paths: [] },
    { id: 'b', role: 'executor', title: '乙', acceptance: '检查乙', depends_on: [], write_paths: [] },
    { id: 'c', role: 'executor', title: '汇总', acceptance: '汇总两项', depends_on: ['a', 'b'], write_paths: [] },
  ], undefined, ['native'], 2)
  const { id, owner, ticket_ids: [a, b, c] } = start.task
  const group = () => h.store.cluster.groups.get(id)!
  const ticket = (key = a!) => h.store.tickets.get(key)!
  h.effects.start()
  await h.effects.idle()
  expect(calls.map(c => c.step).sort()).toEqual(['a', 'b'])
  expect(group().stage).toBe('waiting_input')
  const review = () => h.engine.reviewTaskResume(id, a!, owner)
  const request = () => {
    const { expected_version, assignment_id, ticket_id, token } = review()
    return { expected_version, assignment_id, ticket_id, token, confirmed: true as const }
  }
  return { ...h, id, a: a!, b: b!, c: c!, group, ticket, review, request, calls }
}

it('reviews only the requested assignment and queues its original thread once while siblings stay held', async () => {
  const h = await blocked()
  const inspect = vi.spyOn(h.dispatcher.policy, 'reviewResume')
  const before = h.group(), sibling = h.ticket(h.b), downstream = h.ticket(h.c)
  const review = h.review(), assignment = h.ticket().assignments.at(-1)!
  expect(review).toMatchObject({ expected_version: before.version, ticket_id: h.a, assignment_id: assignment.id,
    source_id: assignment.id, files: [], legacy: false, pending: 1 })
  expect(review).not.toHaveProperty('thread')
  expect(h.group()).toEqual(before)
  expect(inspect.mock.calls.map(([ticket]) => ticket.id)).toEqual([h.a])
  expect(h.calls).toHaveLength(2)
  const identity = deliveryIdentity(), body = h.request()
  const result = h.engine.resumeTaskItem(h.id, body, identity)
  expect(h.engine.resumeTaskItem(h.id, body, identity)).toEqual(result)
  expect(h.ticket().assignments.at(-1)).toMatchObject({ resumeThreadId: 'thread-a', resumeReviewToken: body.token })
  expect(result.task.blocked_items?.map(b => b.ticket_id)).toEqual([h.b])
  await h.effects.idle()
  expect(h.calls).toHaveLength(3)
  expect(h.calls.at(-1)).toEqual({ step: 'a', thread: 'thread-a' })
  expect(h.ticket().assignments).toHaveLength(2)
  expect(h.ticket().assignments[0]).toEqual({ ...assignment, state: 'ended', endedReason: 'retried', endedAt: expect.any(String) })
  expect(h.ticket().assignments[1]?.native?.resumption).toBe('confirmed')
  expect(h.ticket(h.b)).toEqual(sibling)
  expect(h.ticket(h.c)).toEqual(downstream)
  expect(h.group().stage).toBe('waiting_input')
})

it('binds the HTTP approval to the reviewed ticket, version and operation record', async () => {
  const h = await blocked()
  const deny = { run: async () => { throw new Error('unexpected controller call') } }
  // Do not consume the fixture's parked communication effects during the owner review.
  const master = new Orchestrator(h.store, h.engine, deny, deny, new Effects(h.store, new HealthBoard()))
  const handler = managementHandler(clusterRoutes(h.store, h.engine, master), 4178)
  async function request(path: string, data?: object, key?: string) {
    const capture = captureResponse()
    const req = Object.assign(Readable.from(data ? [Buffer.from(JSON.stringify(data))] : []), {
      method: data ? 'POST' : 'GET', url: '/orchestrator/api/task-groups/' + h.id + '/' + path,
      headers: { host: '127.0.0.1:4178', 'x-orchestrator-request': '1', 'content-type': 'application/json', 'idempotency-key': key },
    })
    await handler(req as unknown as IncomingMessage, capture.response)
    const { status, content } = capture.result()
    return { status, body: JSON.parse(content.toString()) }
  }
  try {
    const body = h.request(), key = crypto.randomUUID()
    expect(await request('resume-review/' + h.a)).toEqual({ status: 200, body: h.review() })
    expect((await request('resume-item', body)).status).toBe(400)
    expect((await request('resume-item', { ...body, confirmed: false }, key)).status).toBe(400)
    expect(await request('resume-item', body, key)).toMatchObject({ status: 200, body: { task: { id: h.id } } })
    expect((await request('resume-item', body, key)).status).toBe(200)
    await h.effects.idle()
    expect(h.calls).toHaveLength(3)
  } finally { master.close() }
})

it.each(['submitted', 'queued', 'paused', 'unchanged'] as const)('rechecks prior receipts across a delayed launch (%s)', async mode => {
  const h = await blocked(), body = h.request(), key = 'native-recovery:' + body.assignment_id
  const changeAudit = () => {
    const record = h.dispatcher.recovery(body.assignment_id)!
    h.store.set(key, { ...record, audit: { ...record.audit, unknown: 2 } })
  }
  if (mode === 'submitted') {
    changeAudit()
    expect(() => h.engine.resumeTaskItem(h.id, body, deliveryIdentity())).toThrow(/重新核对/)
    expect(h.ticket().assignments).toHaveLength(1)
    return
  }
  const queued = h.engine.resumeTaskItem(h.id, body, deliveryIdentity())
  if (mode === 'queued') changeAudit()
  else h.engine.pauseTaskExecution(h.id, { expected_version: queued.task.version }, deliveryIdentity())
  await h.effects.idle()
  expect(h.calls).toHaveLength(2)
  if (mode === 'queued') return
  expect(h.ticket().assignments.at(-1)).toMatchObject({ deferred: true, resumeReviewToken: body.token })
  if (mode === 'paused') changeAudit()
  expect(h.engine.taskResumeEligibility(h.id, 'local-owner')).toMatchObject(mode === 'unchanged'
    ? { ok: true } : { ok: false, code: 'resume_review_changed' })
})

it('rejects a valid pre-cancellation review, even if a caller submits the current group version', async () => {
  const h = await blocked(), body = h.request()
  h.engine.stopTaskGroup(h.id, { expected_version: body.expected_version }, deliveryIdentity())
  await h.effects.idle()
  const stopped = h.group()
  expect(stopped.stage).toBe('cancelled')
  expect(h.review).toThrow()
  for (const expected_version of [body.expected_version, stopped.version])
    expect(() => h.engine.resumeTaskItem(h.id, { ...body, expected_version }, deliveryIdentity())).toThrow()
  await h.effects.idle()
  expect(h.calls).toHaveLength(2)
  expect(h.ticket().assignments).toHaveLength(1)
  expect(h.group()).toEqual(stopped)
})

it('rejects unconfirmed, foreign or stale requests without creating an attempt', async () => {
  const h = await blocked(), body = h.request()
  expect(() => h.engine.reviewTaskResume(h.id, h.a, 'another-owner')).toThrow()
  expect(() => h.engine.reviewTaskResume(h.id, h.c, 'local-owner')).toThrow()
  for (const change of [{ confirmed: false }, { token: 'other' }, { ticket_id: h.b }, { assignment_id: 'old' },
    { expected_version: body.expected_version - 1 }, { fresh: true }])
    expect(() => h.engine.resumeTaskItem(h.id, { ...body, ...change } as typeof body, deliveryIdentity())).toThrow()
  expect(h.ticket().assignments).toHaveLength(1)
  expect(h.calls).toHaveLength(2)
})

it('requires another explicit review after a failed reviewed turn, including across a group pause', async () => {
  const h = await blocked(true), request = h.request()
  h.engine.resumeTaskItem(h.id, request, deliveryIdentity())
  await h.effects.idle()
  expect(h.dispatcher.recovery(h.ticket().assignments.at(-1)!.id)?.error_class).toBe('transient')
  expect(h.engine.canAutoResumeStalled(h.id, [h.a], 'local-owner')).toBe(false)
  expect(() => h.engine.retryTicket(h.a)).toThrow(/核对工作版本/)
  expect(h.engine.taskResumeEligibility(h.id, 'local-owner')).toMatchObject({ ok: false, code: 'resume_review_required' })
  h.engine.pauseTaskExecution(h.id, { expected_version: h.group().version }, deliveryIdentity())
  expect(h.engine.taskResumeEligibility(h.id, 'local-owner')).toEqual({ ok: true, review_ticket_ids: [h.a] })
  h.engine.resumeTaskExecution(h.id, { expected_version: h.group().version }, deliveryIdentity())
  await h.effects.idle()
  expect(h.calls).toHaveLength(3)
  expect(h.group().paused).toBeUndefined()
  expect(h.ticket().assignments).toHaveLength(2)
  const next = h.request()
  expect(next.token).not.toBe(request.token)
  h.engine.resumeTaskItem(h.id, next, deliveryIdentity())
  await h.effects.idle()
  expect(h.ticket().ended?.outcome).toBe('completed')
  expect(h.calls.filter(c => c.step === 'a').map(c => c.thread)).toEqual([undefined, 'thread-a', 'thread-a'])
})

it.each(['legacy', 'pending'] as const)('only lifts a group pause for a verified %s handoff and keeps all holds', async mode => {
  const h = await blocked(), ticket = h.ticket(), attempt = ticket.assignments.at(-1)!
  const review = h.dispatcher.policy.reviewResume!(ticket, h.store.cluster.envelopes.get(h.group().envelope_id!)!)
  attempt.resumeThreadId = review.thread
  attempt.native!.diagnostic = { phase: 'handoff', code: 'hash_mismatch', message: '旧版本交接',
    changed_paths: [], affected_ids: [], review: [], partial: false, resume_when: '核对' }
  h.store.tickets.save(ticket)
  // The historical evidence reader has its own fixtures. Here we isolate
  // the engine result when that reader has qualified a manual review.
  vi.spyOn(h.dispatcher.policy, 'reviewResume').mockReturnValue({ ...review, legacy: mode === 'legacy',
    files: [{ path: 'test.kt', sha256: 'working', original_sha256: 'source' }] })
  expect(() => h.engine.retryTicket(h.a)).toThrow(/核对工作版本/)
  const before = h.group()
  h.engine.pauseTaskExecution(h.id, { expected_version: before.version }, deliveryIdentity())
  expect(h.review).toThrow()
  const result = h.engine.resumeTaskExecution(h.id, { expected_version: h.group().version }, deliveryIdentity())
  await h.effects.idle()
  expect(result.task.blocked_items).toEqual(before.blocked_items)
  expect(result.task.paused).toBeUndefined()
  expect(result.task.stage).toBe('waiting_input')
  expect(result.events.at(-1)?.data).toMatchObject({ review_ticket_ids: [h.a], dispatch: false })
  expect(h.calls).toHaveLength(2)
  expect(h.review().ticket_id).toBe(h.a)
})

it.each(['held', 'changed'])('reports an unpause accurately and never converts it into dispatch while the controller replies (%s)', async mode => {
  const h = await blocked(true)
  h.engine.resumeTaskItem(h.id, h.request(), deliveryIdentity())
  await h.effects.idle()
  h.engine.pauseTaskExecution(h.id, { expected_version: h.group().version }, deliveryIdentity())
  const messages: any[] = []
  const adapter = { async run(_role: string, input: string) {
    const body = JSON.parse(input)
    messages.push(body)
    if (body.purpose === 'task_message' && mode === 'changed')
      vi.spyOn(h.engine, 'taskResumeEligibility').mockReturnValue({ ok: true })
    const output = body.purpose === 'task_message' ? { reply: '仅解除暂停', control: 'resume', forward: null }
      : body.purpose === 'resume_rejected' ? { reply: '需重新核对' } : { reply: '收到', questions: [] }
    return { output, thread_id: 'controller', turn_id: crypto.randomUUID() }
  } }
  h.store.cluster.groups.save({ ...h.group(), mode: 'plan' })
  const controller = new Orchestrator(h.store, h.engine, adapter, adapter, h.effects, undefined, h.dispatcher)
  try {
    const message = controller.message(h.id, { text: '解除暂停' }, deliveryIdentity())
    await h.effects.idle()
    expect(messages.find(m => m.purpose === 'task_message')?.resume_review?.ticket_ids).toEqual([h.a])
    const receipt = h.store.cluster.events.list(0, h.id, 1000).filter(e => e.data.id === message.id).at(-1)
    if (mode === 'held') expect(receipt?.data.control).toMatchObject({ action: 'resume', review_ticket_ids: [h.a] })
    else expect(receipt?.data.control_rejection).toMatchObject({ code: 'resume_mode_changed' })
    expect(h.calls).toHaveLength(3)
    expect(!!h.group().paused).toBe(mode === 'changed')
  } finally { controller.close() }
})

it.each(['approval', 'unknown-exit', 'paused', 'revoked', 'pending-input', 'upstream', 'project'] as const)('checks current eligibility at submission (%s)', async mode => {
  const h = await blocked(), body = h.request(), group = h.group(), ticket = h.ticket(), a = ticket.assignments[0]!
  if (mode === 'revoked') h.store.cluster.grants.revoke(group.grant_id!, new Date().toISOString())
  else if (mode === 'paused') h.store.cluster.groups.save({ ...group, paused: true })
  else if (mode === 'pending-input') h.store.cluster.groups.save({ ...group, pending_inputs: [ticket.id] })
  else if (mode === 'upstream') h.store.cluster.groups.save({ ...group, blocked_items: [...group.blocked_items!,
    { ...group.blocked_items!.find(b => b.ticket_id === h.b)!, kind: 'preflight', affected_steps: ['a'] }] })
  else if (mode === 'project') h.store.cluster.projects.save({ ...h.store.cluster.projects.get(group.project_id!)!, working_directory: h.directory + '-moved' })
  else {
    if (mode === 'unknown-exit') a.native!.exit_unknown = true
    else a.native!.requests = [{ id: 'pending', ticket_id: ticket.id, assignment_id: a.id, state: 'pending',
      method: 'approval', params: {}, created_at: new Date().toISOString() }]
    h.store.tickets.save(ticket)
  }
  expect(h.review).toThrow()
  expect(() => h.engine.resumeTaskItem(h.id, body, deliveryIdentity())).toThrow()
  expect(h.ticket().assignments).toHaveLength(1)
  expect(h.calls).toHaveLength(2)
})
