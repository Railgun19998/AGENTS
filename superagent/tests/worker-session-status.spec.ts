/** Real SQLite, HTTP and process pool. Runtime receipts and live turns are synthetic. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clusterHost } from './fixtures/cluster.ts'
import { Store } from '../src/app/store.ts'
import { enableRuntimePool, runtimePool } from '../src/cluster/runtime-pool.ts'
import { beginPeerAnswer, peerAnswerTurn, peerResumeReceipt, workerSessionStatus, type WorkerSessionStatus } from '../src/cluster/worker-session-status.ts'
import { taskSteering } from '../src/cluster/steering.ts'
import type { Ticket } from '../src/core/model.ts'
import type { TaskGroup, TaskGroupDetail } from '../src/cluster/model.ts'

let host: ReturnType<typeof clusterHost>, task: TaskGroup
beforeEach(() => {
  host = clusterHost()
  enableRuntimePool(host.store, 900, 4)
  task = host.engine.createTaskGroup({ title: '独立开发', goal: '回合跟踪' }, { actor: 'local-owner', idempotency_key: 'owner' }).task
  const steps = ['android', 'web'].map(id => ({ id, title: id, role: 'executor', acceptance: '验证', depends_on: [] }))
  host.store.cluster.plans.add({ id: 'plan', hash: 'hash', task_group_id: task.id, revision: 1, created_at: task.created_at, steps })
  host.store.cluster.envelopes.add({ id: 'env', task_group_id: task.id, hash: 'e', plan_hash: 'hash', created_at: task.created_at,
    runtime: 'agent_profiles', working_directory: 'mock', tools: [], max_workers: 2, external_data: '',
    bindings: steps.map(({ id }) => ({ step_id: id, configuration: {
      agent: { id: 'worker', name: '同一执行员', role: 'executor', runtime: 'codex_app_server', model: '', version: 1,
        enabled: true, description: '', agent_md: '', skills: [], prompts: [] },
      runtime: { version: 1, model: '', path: '', api_key_env: '' } } })) })
  for (const { id } of steps) {
    host.store.tickets.save({ id, title: id, cluster: { taskGroupId: task.id, stepId: id, role: 'executor', planHash: 'hash' },
      assignments: [{ id: 'a-' + id, state: 'ended', createdAt: task.created_at,
        native: { runtime: 'codex_app_server', configuration_hash: '', state: 'completed', thread_id: 'c-' + id, turn_id: 'turn-' + id },
        report: { state: 'ready', summary: '原报告', at: task.created_at } }],
      ended: { at: task.created_at, outcome: 'completed', by: 'worker' } } as unknown as Ticket)
    task.ticket_ids.push(id)
  }
  task.plan_id = 'plan'; task.envelope_id = 'env'; task.stage = 'running'
  host.store.cluster.groups.save(task)
})
afterEach(async () => { await runtimePool(host.store)?.close(); host.close() })
const snapshot = async () => {
  const result = await host.request('GET', 'task-groups/' + task.id + '?view=live')
  expect(result.status).toBe(200)
  return result.body.worker_sessions as WorkerSessionStatus[]
}
const event = (type: string, data: Record<string, unknown>) => host.store.cluster.events.add({
  task_group_id: task.id, version: task.version, type, at: new Date().toISOString(), data })

it('does not report a released session until its process has exited', async () => {
  const pool = runtimePool(host.store)!, scope = task.id + ':worker:worker:android'
  const gate = Promise.withResolvers<void>()
  const lease = pool.acquire(scope, 'codex_app_server:fixture', 'c-android', () => ({
    healthy: () => true, close: () => gate.promise,
  }))
  await lease.release('c-android')
  expect((await snapshot())[0]).toMatchObject({ state: 'idle', resident: true })
  const exiting = pool.release(scope)
  try { expect((await snapshot())[0]).toMatchObject({ state: 'unknown', resident: false }) }
  finally { gate.resolve(); await exiting }
  expect((await snapshot())[0]).toMatchObject({ state: 'released', resident: false })
})

it('follows exact idle thread and attempt, handles overlapping answers and forgets residency after restart', async () => {
  const pool = runtimePool(host.store)!, scope = task.id + ':worker:worker:'
  const create = () => ({ close: vi.fn(async () => {}), healthy: () => true })
  await pool.acquire(scope + 'android', 'bound', undefined, create).release('c-android')
  await expect(pool.acquire(scope + 'web', 'bound', undefined, create).release('c-android')).rejects.toThrow('退出未确认')
  await pool.acquire(scope + 'web', 'bound', undefined, create).release('unrelated-web-thread')
  const before = host.store.tickets.get('android')
  expect((await snapshot()).map(row => row.state)).toEqual(['idle', 'released'])
  const finish = beginPeerAnswer(host.store, 'a-android', 'q-1')
  const alsoFinish = beginPeerAnswer(host.store, 'a-android', 'q-2')
  finish()
  expect((await snapshot()).map(row => row.state)).toEqual(['answering', 'released'])
  peerAnswerTurn(host.store, 'a-android', 'q-1', 'c-android', 'stale')
  expect((await snapshot())[0]!.turn_id).toBe('turn-android')
  peerAnswerTurn(host.store, 'a-android', 'q-2', 'c-android', 'answer-turn')
  expect((await snapshot())[0]!.turn_id).toBe('answer-turn')
  peerResumeReceipt(host.store, 'a-android', 'c-android', 'confirmed', 'answer-turn')
  event('collaboration.peer_reply', { assignment_id: 'a-android', ticket_id: 'android', text: '私有回复' })
  alsoFinish()
  expect((await snapshot())[0]).toMatchObject({ state: 'idle', turn_id: 'answer-turn', resume: 'confirmed', answers: 1 })
  expect(host.store.tickets.get('android')).toEqual(before)
  const detail: TaskGroupDetail = host.engine.taskGroup(task.id, 'local-owner')
  expect(detail.worker_sessions).toBeUndefined()
  expect(JSON.stringify(detail.work_items)).not.toContain('answer-turn')
  await pool.close()
  expect((await snapshot())[0]).toMatchObject({ state: 'released', resident: false, thread_id: 'c-android' })
  const reopened = new Store(host.store.path)
  try {
    const result = workerSessionStatus(reopened, detail)
    expect(result[0]).toMatchObject({ state: 'released', resident: false, turn_id: 'answer-turn', resume: 'confirmed' })
    expect(JSON.stringify(result)).not.toMatch(/私有回复|原报告/)
  } finally { reopened.close() }
})

it('requires the live target and matching receipt for a restored turn and shows the new thread only on confirmed switch', async () => {
  const ticket = host.store.tickets.get('android')!, attempt = ticket.assignments[0]!
  delete ticket.ended
  attempt.state = 'running'; attempt.resumeThreadId = 'c-android'; attempt.reworkFeedback = '修复'
  const native = attempt.native!
  delete native.turn_id
  native.state = 'starting'; native.resumption = 'requested'
  host.store.tickets.save(ticket)
  event('execution.rework', { ticket_ids: ['android'] })
  const owner = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>()
  const taskTurn = taskSteering(host.store).run(task.id,
    { agent_id: 'worker', ticket_id: ticket.id, assignment_id: attempt.id, label: '执行员', runtime: native.runtime },
    () => {}, { run: async (_role, _input, _schema, _signal, _config, _session, observe) => {
      await proceed.promise
      observe!({ thread_id: 'c-android', turn_id: 'new-turn', steer: vi.fn() })
      await owner.promise
      return { output: {}, thread_id: 'c-android', turn_id: 'new-turn' }
    } }, ['executor', '{}', {}, new AbortController().signal])
  try {
    expect((await snapshot())[0]).toMatchObject({ state: 'restoring', reworks: 1 })
    native.state = 'running'; native.resumption = 'confirmed'; native.turn_id = 'new-turn'
    host.store.tickets.save(ticket)
    proceed.resolve()
    await Promise.resolve()
    expect((await snapshot())[0]).toMatchObject({ state: 'running', resume: 'confirmed', turn_id: 'new-turn' })
    native.turn_id = 'unrelated'
    host.store.tickets.save(ticket)
    expect((await snapshot())[0]!.state).not.toBe('running')
  } finally { proceed.resolve(); owner.resolve(); await taskTurn }
  native.state = 'failed'; native.resumption = 'unconfirmed'
  host.store.tickets.save(ticket)
  host.store.set('native-recovery:' + attempt.id, { error_class: 'authentication' })
  expect((await snapshot())[0]).toMatchObject({ state: 'failed' })
  host.store.set('native-recovery:' + attempt.id, { error_class: 'missing' })
  expect((await snapshot())[0]).toMatchObject({ state: 'failed' })
  host.store.set('native-recovery:' + attempt.id, { session_unavailable: true })
  expect((await snapshot())[0]).toMatchObject({ state: 'unavailable' })
  delete attempt.resumeThreadId
  event('native.rework_session_unavailable', { assignment_id: attempt.id, ticket_id: ticket.id, thread_id: 'c-android' })
  event('native.session.started', { assignment_id: attempt.id, ticket_id: ticket.id, thread_id: 'replacement' })
  native.resumption = 'fresh'; native.state = 'running'; native.thread_id = 'replacement'; native.turn_id = 'replacement-turn'
  host.store.tickets.save(ticket)
  expect((await snapshot())[0]!.switched).toMatchObject({ from: 'c-android', to: 'replacement' })
  native.switched = { from: 'c-android', at: task.created_at }
  native.state = 'completed'
  host.store.tickets.save(ticket)
  expect((await snapshot())[0]).toMatchObject({ state: 'released', switched: { from: 'c-android', to: 'replacement', rework: true }, reworks: 1 })
  expect((await snapshot())[1]).toMatchObject({ reworks: 0, answers: 0 })
})

it('requires owner command receipts and rejects stale or out-of-range residency settings', async () => {
  const update = (body: unknown, key?: string) => host.request('PUT', 'runtime-residency', body, { 'idempotency-key': key })
  const settings = { expected_version: 0, idle_seconds: 86400, idle_limit: 64 }
  expect((await update(settings)).status).toBe(400)
  for (const invalid of [{ idle_seconds: -1 }, { idle_seconds: 86401 }, { idle_limit: 65 }, { idle_limit: 0.5 }, { owner: 'spoofed' }])
    expect((await update({ ...settings, ...invalid }, 'bad')).status).toBe(400)
  expect((await update(settings, 'first')).status).toBe(200)
  expect((await update(settings, 'second')).status).toBe(409)
  expect((await update({ ...settings, idle_limit: 0 }, 'first')).status).toBe(409)
})
