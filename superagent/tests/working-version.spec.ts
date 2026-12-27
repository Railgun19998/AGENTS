import { afterEach, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const close: (() => Promise<void>)[] = []
afterEach(async () => { for (const fn of close.splice(0)) await fn() })
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const path = 'regression.txt'
const files = [{ name: path, path }]
async function blocked(options: { repeat?: boolean; unreported?: boolean; pending?: boolean; pause?: boolean; reuseTurn?: boolean
  implicitWrite?: boolean; nativeEdit?: boolean; foreignTurn?: boolean; changedAfterReceipt?: boolean; wrongThread?: boolean; transient?: boolean } = {}) {
  const calls: any[] = []
  let pause = () => {}
  const oldTurn = crypto.randomUUID()
  const h = deliveryHost({ async run(_, input, _schema, _signal, _config, session) {
    const context = JSON.parse(input)
    const first = context.work_item.id === 'baseline'
    const thread_id = first ? 'upstream' : 'worker'
    const turn_id = !first && options.reuseTurn ? oldTurn : crypto.randomUUID()
    session!.submission!('starting')
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id: options.wrongThread && session!.resumed_thread ? 'other' : thread_id, turn_id })
    session!.submission!('accepted')
    if (first) writeFileSync(join(session!.directory, path), 'original')
    else {
      calls.push({ ...context, thread: session!.resumed_thread })
      if (calls.length === 1 || options.repeat && calls.length === 2) {
        const item = { id: 'edit', type: 'fileChange', changes: [{ path, kind: { type: 'update' } }] }
        const origin = { threadId: thread_id, turnId: options.foreignTurn ? 'other' : turn_id }
        const tool = { id: 'write', name: 'edit_file', input: { path } }
        if (options.nativeEdit) session!.event('native.tool', { ...tool, status: 'started' })
        else if (!options.unreported) session!.event('item/started', { ...origin, item })
        writeFileSync(join(session!.directory, path), 'edit' + calls.length)
        if (options.nativeEdit) session!.event('native.tool', { ...tool, status: 'completed' })
        else if (!options.unreported) session!.event('item/completed', { ...origin, item: { ...item, status: 'completed' } })
        if (options.changedAfterReceipt) writeFileSync(join(session!.directory, path), 'foreign')
        if (options.pending) session!.event('native.tool', { name: 'shell', id: 'other', status: 'started' })
        if (options.pause) pause()
        if (options.transient) throw Object.assign(new Error('worker timeout'), { retryAfter: '0' })
        throw new Error('stopped after editing')
      }
    }
    return { thread_id, turn_id, output: { state: 'ready', summary: '登记测试', delivery: { files, checks: [] } } }
  } })
  close.push(() => h.close())
  const start = h.prepare([
    { id: 'baseline', role: 'executor', title: '原稿', acceptance: '复现', depends_on: [], input_files: [], output_files: [path], write_paths: [path] },
    { id: 'edit', role: 'executor', title: '编辑', acceptance: '补测', depends_on: ['baseline'],
      input_files: [{ path, from_step: 'baseline' }], output_files: [path], ...(options.implicitWrite ? {} : { write_paths: [path] }) },
  ])
  const id = start.task.id
  pause = () => { h.engine.pauseTaskExecution(id, { expected_version: h.store.cluster.groups.get(id)!.version }, deliveryIdentity()) }
  h.effects.start()
  await h.effects.idle()
  const group = () => h.store.cluster.groups.get(id)!
  const ticket = () => h.store.tickets.get(group().ticket_ids[1]!)!
  const resume = () => h.engine.resumeTaskExecution(id, { expected_version: group().version }, deliveryIdentity())
  expect(calls).toHaveLength(1)
  expect(group().stage).toBe('waiting_input')
  return { ...h, id, group, ticket, resume, calls }
}

it.each(['codex', 'implied-output', 'native-tool'])('pins the editor version across two interruptions and preserves upstream evidence (%s)', async mode => {
  const h = await blocked({ repeat: true, implicitWrite: mode === 'implied-output', nativeEdit: mode === 'native-tool' })
  for (const edit of ['edit1', 'edit2']) {
    h.resume()
    await h.effects.idle()
    expect(h.calls.at(-1)).toMatchObject({ thread: 'worker', file_handoff: [{
      sha256: hash(edit), state: 'working', original_sha256: hash('original'),
    }] })
  }
  const state = h.store.cluster.deliveries.get(h.id)!
  expect(h.calls).toHaveLength(3)
  expect(state.artifacts).toMatchObject([
    { sha256: hash('original'), revision: 1, file: { state: 'dirty' } },
    { sha256: hash('edit2'), revision: 2, ticket_id: h.ticket().id },
  ])
  expect(state.checks).toEqual([])
})

it.each(['unreported', 'external', 'queued', 'wrong-turn', 'post-edit'] as const)('does not accept a changed input without matching receipts (%s)', async mode => {
  const h = await blocked({ unreported: mode === 'unreported', foreignTurn: mode === 'wrong-turn', changedAfterReceipt: mode === 'post-edit' })
  const file = join(h.directory, path)
  if (mode === 'external') writeFileSync(file, 'foreign')
  if (mode === 'external') {
    expect(h.resume).toThrow()
    expect(h.ticket().assignments).toHaveLength(1)
  } else h.resume()
  if (mode === 'queued') writeFileSync(file, 'foreign')
  await h.effects.idle()
  expect(h.calls).toHaveLength(1)
  expect(h.group().stage).toBe('waiting_input')
  expect(readFileSync(file, 'utf8')).toBe(mode === 'unreported' || mode === 'wrong-turn' ? 'edit1' : 'foreign')
})

it('retains verified local edits on an already eligible transient recovery without treating it as rework', async () => {
  const h = await blocked({ transient: true, repeat: true })
  await h.engine.autoResumeStalled(h.id, [h.ticket().id], '恢复已核对的本地修改', deliveryIdentity())
  await h.effects.idle()
  expect(h.calls).toHaveLength(2)
  expect(h.calls[1]).toMatchObject({ thread: 'worker', file_handoff: [{ state: 'working', sha256: hash('edit1') }] })
  const review = h.engine.reviewTaskResume(h.id, h.ticket().id, 'local-owner')
  expect(review.files).toMatchObject([{ path, sha256: hash('edit2') }])
  expect(h.engine.taskGroup(h.id, 'local-owner').work_items[1]?.reworking).toBe(false)
})

it('keeps a completed edit through a real host pause and only resumes the same worker', async () => {
  const h = await blocked({ pause: true })
  expect(h.group().paused).toBe(true)
  h.resume()
  await h.effects.idle()
  expect(h.calls).toHaveLength(2)
  expect(h.calls[1]).toMatchObject({ thread: 'worker', file_handoff: [{ state: 'working', sha256: hash('edit1') }] })
  expect(h.ticket().ended?.outcome).toBe('completed')
})

it.each(['review', 'stale', 'after-queue'] as const)('requires a scoped review when the interrupted editor also had unknown operations (%s)', async mode => {
  const h = await blocked({ pending: true })
  const original = h.ticket().assignments[0]!
  const audit = h.dispatcher.recovery(original.id)
  expect(audit?.audit?.pending).toBe(1)
  expect(h.engine.canAutoResumeStalled(h.id, [h.ticket().id], 'local-owner')).toBe(false)
  expect(h.engine.taskResumeEligibility(h.id, 'local-owner')).toMatchObject({ ok: false, code: 'working_version_conflict' })
  expect(h.resume).toThrow()
  expect(h.ticket().assignments).toHaveLength(1)
  expect(h.calls).toHaveLength(1)
  const r = h.engine.reviewTaskResume(h.id, h.ticket().id, 'local-owner')
  expect(r).toMatchObject({ source_id: original.id, pending: 1, files: [{ path, sha256: hash('edit1') }] })
  const accept = () => h.engine.resumeTaskItem(h.id, { expected_version: r.expected_version, ticket_id: r.ticket_id,
    assignment_id: r.assignment_id, token: r.token, confirmed: true }, deliveryIdentity())
  const edit = () => writeFileSync(join(h.directory, path), 'different')
  if (mode === 'stale') {
    edit()
    expect(accept).toThrow()
  } else {
    accept()
    if (mode === 'after-queue') edit()
  }
  await h.effects.idle()
  expect(h.calls).toHaveLength(mode === 'review' ? 2 : 1)
  if (mode === 'after-queue') expect(h.dispatcher.recovery(h.ticket().assignments.at(-1)!.id)?.submission).toBe('not_sent')
  expect(h.dispatcher.recovery(original.id)).toEqual(audit)
  if (mode === 'review') {
    expect(h.ticket().ended?.outcome).toBe('completed')
    expect(h.calls[1].thread).toBe('worker')
  } else expect(h.group().stage).toBe('waiting_input')
})

it.each(['old-turn', 'wrong-thread'])('rejects an unrelated turn receipt on resume (%s)', async mode => {
  const h = await blocked({ reuseTurn: mode === 'old-turn', wrongThread: mode === 'wrong-thread' })
  h.resume()
  await h.effects.idle()
  expect(h.group().stage).toBe('waiting_input')
  expect(h.ticket().assignments.at(-1)?.native?.resumption).toBe('unconfirmed')
  expect(h.store.cluster.deliveries.get(h.id)?.artifacts).toHaveLength(1)
})
