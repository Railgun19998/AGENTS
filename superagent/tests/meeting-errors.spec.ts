import { textFileApi } from './fixtures/file-api.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { clusterHost } from './fixtures/cluster.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'

let host: ReturnType<typeof clusterHost>
afterEach(async () => { await host.orchestrator.closeAndDrain(); host.close() })
const owner = 'local-owner', project_id = 'fixture-project'
const identity = () => ({ actor: owner, idempotency_key: crypto.randomUUID() })
const done = () => ({ thread_id: 'thread', turn_id: crypto.randomUUID(), output: { text: '复核完成', draft: '', next: 'done' } })
const get = (id: string) => host.orchestrator.meetings.get(id, owner)
const update = (id: string, action: string, extra = {}) => host.request('POST', 'meetings/' + id,
  { action, expected_version: get(id).version, ...extra }, { 'idempotency-key': crypto.randomUUID() })
const items = [{ ticket_id: 't1', assignment_id: 'a1', step_id: 's1', title: '教学引擎' }]
function review(run: Reasoner['run'], invalid: () => string | undefined) {
  host = clusterHost({ run })
  const { task } = host.engine.createTaskGroup({ project_id, title: 'P6', goal: '核查恢复条件' }, identity())
  host.store.cluster.groups.save({ ...task, mode: 'plan' })
  const rooms = host.orchestrator.meetings
  rooms.recoveryInvalidReason = invalid
  rooms.onAutoReturn = vi.fn()
  const { meeting } = rooms.inviteFromMaster({ project_id, task_id: task.id, topic: '受阻复核',
    isolated: true, recovery_items: items }, identity())
  return meeting.id
}

it('rechecks the scope before saving, rejects stale continue without launching, and permits a valid continuation', async () => {
  const reason = '原工作项已重新派工，请核对当前派工。'
  let invalid: string | undefined
  const run = vi.fn<Reasoner['run']>(async () => done()).mockImplementationOnce(async () => {
    invalid = reason
    return done()
  })
  const id = review(run, () => invalid)
  await vi.waitFor(() => expect(get(id).state).toBe('paused'))
  const paused = get(id)
  expect(paused).toMatchObject({ error_kind: 'review_invalid', error: expect.stringContaining(reason) })
  expect(paused.entries).toHaveLength(1)
  expect(JSON.parse(run.mock.calls[0]![1])).toMatchObject({ recovery_items: items, read_only: true })
  expect(host.orchestrator.meetings.onAutoReturn).not.toHaveBeenCalled()
  const refusal = await update(id, 'continue')
  expect(refusal).toMatchObject({ status: 409, body: { code: 'meeting_review_invalid', error: expect.stringContaining(reason) } })
  expect(get(id).version).toBe(paused.version)
  expect(run).toHaveBeenCalledTimes(1)
  invalid = undefined
  expect((await update(id, 'continue')).status).toBe(200)
  await vi.waitFor(() => expect(get(id).state).toBe('idle'))
  expect(get(id).error_kind).toBeUndefined()
  expect(host.orchestrator.meetings.onAutoReturn).toHaveBeenCalledTimes(1)
})

it('reports a failed conclusion transaction without leaking SQLite details or replaying the turn', async () => {
  const run = vi.fn<Reasoner['run']>(async () => done())
  const id = review(run, () => undefined)
  host.store.db.exec(`CREATE TEMP TRIGGER reject_note BEFORE INSERT ON cluster_memory_entry
    WHEN NEW.entry_key GLOB 'meeting:*' BEGIN SELECT RAISE(ABORT, 'private-database-detail'); END`)
  await vi.waitFor(() => expect(get(id).state).toBe('paused'))
  expect(get(id)).toMatchObject({ error_kind: 'storage', error: expect.stringContaining('数据库保存失败') })
  expect(JSON.stringify(get(id))).not.toContain('private-database-detail')
  expect(get(id).conclusion_version).toBeUndefined()
  expect(run).toHaveBeenCalledTimes(1)
  expect(host.orchestrator.meetings.onAutoReturn).not.toHaveBeenCalled()
})

it('persists only the pause if SQLite also rejected the first attempt to save that pause', async () => {
  const run = vi.fn<Reasoner['run']>(async () => done())
  host = clusterHost({ run })
  const { id } = host.orchestrator.meetings.start({ project_id, text: '保存测试' }, identity())
  const db = host.store.db
  db.exec(`CREATE TEMP TRIGGER reject_room BEFORE UPDATE ON kv
    WHEN NEW.key GLOB 'meeting:*' BEGIN SELECT RAISE(ABORT, 'private-database-detail'); END`)
  await vi.waitFor(() => expect(db.prepare("SELECT attempts FROM effect WHERE kind='meeting' AND key=?").get(id)?.attempts).toBe(1))
  const failure = db.prepare("SELECT error FROM effect WHERE kind='meeting' AND key=?").get(id)?.error
  expect(failure).not.toContain('private-database-detail')
  expect(failure).toContain('数据库保存失败')
  db.exec('DROP TRIGGER reject_room')
  db.prepare("UPDATE effect SET due=0 WHERE kind='meeting' AND key=?").run(id)
  host.orchestrator.wake()
  await vi.waitFor(() => expect(get(id).state).toBe('paused'))
  expect(get(id).error_kind).toBe('storage')
  expect(get(id).entries).toHaveLength(1)
  expect(run).toHaveBeenCalledTimes(1)
})

it('rechecks the invitation before accepting a cached answer and never repeats a probe', async () => {
  let invalid: string | undefined
  const run = vi.fn<Reasoner['run']>(async (_role, text) => {
    const ctx = JSON.parse(text)
    if (ctx.recovered_results) return done()
    if (ctx.inspection_results?.length) throw new Error('runtime failure')
    return { ...done(), output: { response: { action: 'project_read', path: 'fixture.txt', start_line: 1, lines: 3 } } }
  })
  const id = review(run, () => invalid)
  textFileApi(host.store, { run }, ['planner'])
  const directory = dirname(host.store.path)
  writeFileSync(join(directory, 'fixture.txt'), 'test')
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get(project_id)!, working_directory: directory })
  await vi.waitFor(() => expect(get(id).state).toBe('paused'))
  const token = get(id).recovery?.token
  expect(token).toBeTruthy()
  invalid = '原授权已撤销，请核对当前授权。'
  expect((await update(id, 'resume_answer', { token })).body.code).toBe('meeting_review_invalid')
  expect(run).toHaveBeenCalledTimes(2)
  invalid = undefined
  expect((await update(id, 'resume_answer', { token })).status).toBe(200)
  await vi.waitFor(() => expect(get(id).state).toBe('idle'))
  expect(run).toHaveBeenCalledTimes(3)
})

it('keeps runtime failures distinct from user interruption and host restart, and notifies each transition', async () => {
  const run = vi.fn<Reasoner['run']>(async () => { throw new Error('private-runtime-detail') })
  host = clusterHost({ run })
  const rooms = host.orchestrator.meetings
  const states: string[] = []
  rooms.onStateChange = m => states.push(m.state)
  const { id } = rooms.start({ project_id, text: '诊断' }, identity())
  await vi.waitFor(() => expect(get(id).state).toBe('paused'))
  expect(get(id).error_kind).toBe('runtime')
  expect(get(id).error).not.toContain('private-runtime-detail')
  const change = (action: string) => rooms.update(id, { action, expected_version: get(id).version }, identity())
  change('continue')
  change('pause')
  expect(get(id).end_reason).toBe('paused_by_user')
  expect(get(id).error_kind).toBeUndefined()
  change('continue')
  rooms.recover()
  expect(get(id)).toMatchObject({ state: 'paused', error_kind: 'service_restart', error: expect.stringContaining('重启') })
  change('delete')
  expect(states).toEqual(['discussing', 'paused', 'discussing', 'paused', 'discussing', 'paused', 'ended'])
  expect(run).toHaveBeenCalledTimes(1)
})
