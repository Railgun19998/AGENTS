import { afterEach, expect, it, vi } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TaskDelivery } from '../src/cluster/delivery.ts'
import { HandoffFileError } from '../src/cluster/file-handoff.ts'
import { ClusterError } from '../src/cluster/model.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of cleanups.splice(0)) await close()
})

async function interrupted(atAdapter = false) {
  const path = 'fixture.txt'
  const paths = ['companion.txt', path]
  const threads: Array<string | undefined> = []
  const h = deliveryHost({ async run(_role, input, _schema, _signal, _config, session) {
    const producer = JSON.parse(input).work_item.id === 'source'
    const thread_id = producer ? 'source' : 'reader'
    if (!producer) {
      threads.push(session!.resumed_thread)
      if (atAdapter && threads.length > 1)
        throw new HandoffFileError(new ClusterError(409, 'hash_mismatch', '相同错误码来自适配器'), 'other.txt', 'other-id')
    }
    session!.event('session.started', { thread_id })
    const turn_id = crypto.randomUUID()
    session!.event('session.turn', { thread_id, turn_id })
    session!.submission!('accepted')
    if (producer) for (const target of paths) writeFileSync(join(session!.directory, target), 'original')
    else if (threads.length === 1) throw new Error('first turn interrupted')
    return { thread_id, turn_id, output: { state: 'ready', summary: '完成核对',
      delivery: { files: producer ? paths.map(path => ({ path, name: path })) : [], checks: [] } } }
  } })
  cleanups.push(() => h.close())
  const { task } = h.prepare([
    { id: 'source', role: 'executor', title: '准备', acceptance: '登记原稿', depends_on: [], input_files: [], write_paths: paths, output_files: paths },
    { id: 'reader', role: 'executor', title: '读取', acceptance: '只读检查', depends_on: ['source'], input_files: paths.map(path => ({ path, from_step: 'source' })), write_paths: [] },
  ])
  const id = task.id, ticketId = task.ticket_ids[1]!
  const ticket = () => h.store.tickets.get(ticketId)!
  const eligibility = () => h.engine.taskResumeEligibility(id, task.owner)
  const resume = async () => {
    h.engine.resumeTaskExecution(id, { expected_version: h.store.cluster.groups.get(id)!.version }, deliveryIdentity())
    await h.effects.idle()
    return ticket().assignments.at(-1)!
  }
  h.effects.start()
  await h.effects.idle()
  expect(threads).toEqual([undefined])
  expect(eligibility()).toEqual({ ok: true })
  return { ...h, id, ticketId, ticket, threads, eligibility, resume, file: join(h.directory, path) }
}

it('preserves the original failure while omitting an unsafe file locator', () => {
  const original = new ClusterError(409, 'hash_mismatch', '交接文件已变化')
  const failure = new HandoffFileError(original, join(process.cwd(), 'private.txt'), 'input')
  expect(failure).toMatchObject({ status: 409, code: 'hash_mismatch', message: original.message, artifact_id: 'input' })
  expect(failure.relative_path).toBeUndefined()
  expect(JSON.stringify(failure)).not.toContain('private.txt')
})

it('retains the original thread across a real file handoff mismatch without generating a native receipt or retry', async () => {
  const h = await interrupted()
  const source = h.ticket().assignments[0]!
  const original = h.dispatcher.recovery(source.id)
  writeFileSync(h.file, 'foreign')
  const failed = await h.resume()
  expect(failed.native).toMatchObject({ resumption: 'unconfirmed', diagnostic: { phase: 'handoff', code: 'hash_mismatch' } })
  const artifact = h.store.cluster.deliveries.get(h.id)!.artifacts.find(file => file.path === 'fixture.txt')!
  const diagnostic = failed.native!.diagnostic!
  expect(diagnostic.changed_paths).toEqual(['fixture.txt'])
  expect(diagnostic.affected_ids).toEqual([artifact.id])
  expect(JSON.stringify(diagnostic)).not.toContain(JSON.stringify(h.directory).slice(1, -1))
  expect(JSON.stringify(diagnostic)).not.toContain('companion.txt')
  expect(failed.native?.thread_id).toBeUndefined()
  expect(failed.native?.turn_id).toBeUndefined()
  expect(h.threads).toEqual([undefined])
  expect(h.dispatcher.recovery(failed.id)).toMatchObject({ submission: 'not_sent', side_effects: 'none',
    tool_records_complete: true, error_class: 'unknown', audit: { readonly: 0, local: 0, unknown: 0, pending: 0, verified_files: 0 } })
  expect(h.dispatcher.recovery(source.id)).toEqual(original)
  expect(h.engine.canAutoResumeStalled(h.id, [h.ticketId], 'local-owner')).toBe(false)
  expect(h.eligibility()).toEqual({ ok: true })
  writeFileSync(h.file, 'original')
  expect((await h.resume()).native).toMatchObject({ resumption: 'confirmed', thread_id: 'reader' })
  expect(h.threads).toEqual([undefined, 'reader'])
})

it.each(['not_found', 'file_locked', 'changed_during_read', 'working_version_conflict'])(
  'allows only a manual retry after %s and withdraws eligibility on a late receipt', async code => {
    const h = await interrupted()
    vi.spyOn(TaskDelivery.prototype, 'handoff').mockRejectedValueOnce(new ClusterError(code === 'not_found' ? 404 : 409, code, '输入读取失败'))
    const failed = await h.resume()
    expect(h.dispatcher.recovery(failed.id)).toMatchObject({ submission: 'not_sent', side_effects: 'none', tool_records_complete: true })
    expect(h.dispatcher.recovery(failed.id)?.session_unavailable).toBeUndefined()
    expect(h.engine.canAutoResumeStalled(h.id, [h.ticketId], 'local-owner')).toBe(false)
    expect(h.eligibility()).toEqual({ ok: true })
    const ticket = h.ticket()
    ticket.assignments.at(-1)!.native!.late_receipt = { thread_id: 'reader', turn_id: 'late', at: new Date().toISOString() }
    h.store.tickets.save(ticket)
    expect(h.eligibility()).toMatchObject({ ok: false, code: 'native_reference_missing' })
    expect(h.threads).toEqual([undefined])
  })

it.each(['adapter', 'untagged', 'permission', 'late_receipt', 'activity'] as const)(
  'does not infer an unsent handoff from an empty audit or a matching error message (%s)', async mode => {
    const h = await interrupted(mode === 'adapter')
    if (mode !== 'adapter') vi.spyOn(TaskDelivery.prototype, 'handoff').mockImplementationOnce(async () => {
      const current = h.ticket(), native = current.assignments.at(-1)!.native!
      if (mode === 'late_receipt') native.late_receipt = { thread_id: 'reader', turn_id: 'late', at: new Date().toISOString() }
      if (mode === 'activity') native.last_activity = new Date().toISOString()
      h.store.tickets.save(current)
      if (mode === 'permission') throw new ClusterError(403, 'denied', '未授权')
      if (mode === 'untagged') throw Object.assign(new Error('磁盘文件已变更'), { code: 'hash_mismatch' })
      throw new ClusterError(409, 'hash_mismatch', '磁盘文件已变更')
    })
    const failed = await h.resume()
    expect(failed.native?.diagnostic?.phase).toBe(mode === 'adapter' ? 'runtime' : 'handoff')
    expect(failed.native?.diagnostic?.changed_paths).toEqual([])
    expect(failed.native?.diagnostic?.affected_ids).toEqual([])
    const audit = h.dispatcher.recovery(failed.id)
    expect(audit?.submission).not.toBe('not_sent')
    expect(audit?.side_effects).toBe('external_or_unknown')
    expect(h.eligibility()).toMatchObject({ ok: false, code: 'native_reference_missing' })
  })
