import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import type { TaskGroup } from '../src/cluster/model.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import { meteredReasoner, tokenUsage } from '../src/cluster/token-usage.ts'
import { excludeWait, taskWorkTime } from '../src/cluster/work-time.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { deliveryHost } from './fixtures/task-delivery.ts'

let host: ReturnType<typeof clusterHost>, task: TaskGroup
const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
const tick = (ms: number) => vi.advanceTimersByTime(ms)
const snapshot = () => taskWorkTime(host.store, task)
const event = (type: string, data = {}) => host.store.cluster.events.add({
  task_group_id: task.id, type, at: new Date().toISOString(), version: task.version, data,
})
beforeEach(() => {
  host = clusterHost()
  vi.useFakeTimers({ toFake: ['Date', 'performance'] })
  task = host.engine.createTaskGroup({ title: '计时', goal: '测量实际工作用时' }, identity()).task
})
afterEach(() => { vi.useRealTimers(); host.close() })

function start(agent: string, id = task.id) {
  const done = Promise.withResolvers<void>(), controller = new AbortController()
  let session!: NativeSession
  const waits = new Map<string, ReturnType<typeof Promise.withResolvers<unknown>>>()
  const reasoner = meteredReasoner(host.store, { async run(_role, _input, _schema, _signal, _config, monitored) {
    session = monitored!
    await done.promise
    return { thread_id: agent, turn_id: '1', output: {} }
  } })
  const result = reasoner.run('orchestrator', '', {}, controller.signal, {
    task_id: id, runtime: { version: 0, path: '', model: 'test', api_key_env: '' },
    agent: { id: agent, version: 0, name: agent, description: '', role: 'orchestrator', runtime: 'codex_app_server',
      model: 'test', enabled: true, agent_md: '', skills: [], prompts: [] },
  }, { directory: '.', read_only: true, network_access: false, event() {}, request(method) {
    const deferred = Promise.withResolvers<unknown>()
    waits.set(method, deferred)
    return deferred.promise
  } })
  return {
    wait(method: string) {
      const answer = session.request(method, {})
      return () => { waits.get(method)!.resolve('ok'); return answer }
    },
    abort() { controller.abort() },
    async finish() { done.resolve(); await result },
  }
}

it('unions overlapping work, ignores gaps and other conversations, and keeps the original call durations', async () => {
  const other = start('A', 'elsewhere')
  tick(60000)
  expect(snapshot()).toEqual({ elapsed_ms: 0, active: false })
  const first = start('A')
  tick(2000)
  const second = start('B')
  tick(3000)
  const approve = first.wait('item/commandExecution/requestApproval')
  tick(2000)
  expect(snapshot()).toEqual({ elapsed_ms: 7000, active: true })
  await second.finish()
  tick(90000)
  expect(snapshot()).toEqual({ elapsed_ms: 7000, active: false })
  expect(await approve()).toBe('ok')
  tick(3500)
  await first.finish()
  await other.finish()
  tick(60000)
  expect(snapshot()).toEqual({ elapsed_ms: 10500, active: false })
  expect(tokenUsage(host.store, new Date(), { task_id: task.id, agent_id: 'A' }).telemetry?.metrics?.elapsed_ms).toBe(100500)
  const reopened = new Store(host.store.path)
  try { expect(taskWorkTime(reopened, task)).toEqual(snapshot()) } finally { reopened.close() }
  for (const suffix of ['', '?view=live']) {
    const response = await host.request('GET', 'task-groups/' + task.id + suffix)
    expect(response.body.work_time).toEqual({ elapsed_ms: 10500, active: false })
  }
})

it('excludes waits for peers, startup retry and retirement even when they fail', async () => {
  const reasoner = meteredReasoner(host.store, { async run(_role, _input, _schema, _signal, config) {
    tick(1000)
    await config!.wait_for_peer!()
    await expect(excludeWait(config, async () => {
      tick(5000)
      expect(snapshot()).toEqual({ elapsed_ms: 1000, active: false })
      throw new Error('retry')
    })).rejects.toThrow('retry')
    tick(2000)
    return { thread_id: 'T', turn_id: '1', output: {} }
  } })
  await reasoner.run('orchestrator', '', {}, new AbortController().signal, {
    task_id: task.id, runtime: { version: 0, path: '', model: 'test', api_key_env: '' },
    agent: { id: 'A', version: 0, name: 'A', description: '', role: 'orchestrator', runtime: 'codex_app_server',
      model: 'test', enabled: true, agent_md: '', skills: [], prompts: [] },
    wait_for_peer: async () => { tick(90000); expect(snapshot().active).toBe(false) },
  })
  expect(snapshot()).toEqual({ elapsed_ms: 3000, active: false })
})

it('freezes through nested requests and stops at abort even if native shutdown or an answer arrives late', async () => {
  const call = start('master')
  tick(1234)
  const approve = call.wait('item/fileChange/requestApproval')
  const answer = call.wait('item/tool/requestUserInput')
  tick(5000)
  const recovered = new Store(host.store.path)
  try { expect(taskWorkTime(recovered, task)).toEqual({ elapsed_ms: 1234, active: false, partial: true }) }
  finally { recovered.close() }
  await approve()
  tick(5000)
  expect(snapshot()).toEqual({ elapsed_ms: 1234, active: false })
  await answer()
  tick(2000)
  call.abort()
  tick(30000)
  expect(snapshot()).toEqual({ elapsed_ms: 3234, active: false })
  await call.finish()
  const late = start('other')
  const pending = late.wait('item/tool/requestUserInput')
  late.abort()
  await pending()
  tick(8000)
  await late.finish()
  expect(snapshot()).toEqual({ elapsed_ms: 3234, active: false })
})

it('subtracts whole-task pauses even with overlapping calls and keeps working siblings during partial blocks', async () => {
  task.stage = 'running'
  host.store.cluster.groups.save(task)
  const call = start('master')
  tick(3000)
  task = host.engine.pauseTaskExecution(task.id, { expected_version: task.version }, identity()).task
  tick(120000)
  const duringPause = start('B')
  tick(9000)
  expect(snapshot()).toEqual({ elapsed_ms: 3000, active: false })
  await duringPause.finish()
  delete task.paused
  event('execution.resuming')
  tick(4000)
  event('execution.blocked', { ticket_id: 'different' })
  tick(3000)
  expect(snapshot()).toEqual({ elapsed_ms: 10000, active: true })
  await call.finish()
  tick(30000)
  expect(snapshot()).toEqual({ elapsed_ms: 10000, active: false })
})

it('stops at a real dispatcher approval, resumes on its response and freezes when the worker reports a blocker', async () => {
  const worker = deliveryHost({ async run(_role, _input, _schema, _signal, _config, session) {
    tick(2000)
    await session!.request('item/commandExecution/requestApproval', { command: 'fixture' })
    tick(3000)
    return { thread_id: 'fixture', turn_id: 'one', output: { state: 'blocked', summary: '需补充测试材料' } }
  } })
  try {
    const { task } = worker.prepare([{ id: 'A', title: '执行', role: 'executor', acceptance: '执行测试', depends_on: [] }])
    const detail = () => worker.engine.taskGroup(task.id, task.owner)
    worker.effects.start()
    await vi.waitFor(() => expect(detail().native_requests).toHaveLength(1))
    const pending = detail()
    tick(60000)
    expect(taskWorkTime(worker.store, pending.task)).toEqual({ elapsed_ms: 2000, active: false })
    worker.dispatcher.respond(task.id, pending.native_requests![0]!.id, { expected_version: pending.task.version, decision: 'reject' }, identity())
    await worker.effects.idle()
    expect(detail().task.stage).toBe('waiting_input')
    tick(60000)
    expect(taskWorkTime(worker.store, detail().task)).toEqual({ elapsed_ms: 5000, active: false })
  } finally { await worker.close() }
})

it('includes the original owned chat and truncates legacy calls at known waits without restarting orphan calls', async () => {
  const store = host.store, started_at = new Date().toISOString()
  store.set('master-chat:source', { id: 'source', task_id: task.id, owner: task.owner })
  store.set('master-chat:other', { id: 'other', task_id: task.id, owner: 'other' })
  store.set('cluster-token-call:other', { task_id: 'other', started_at, metrics: { elapsed_ms: 99000 } })
  store.set('cluster-token-call:abandoned', { task_id: task.id, started_at })
  expect(snapshot()).toEqual({ elapsed_ms: 0, active: false, partial: true })
  store.set('cluster-token-call:chat', { task_id: 'source', started_at, input_id: 'msg', metrics: { elapsed_ms: 30000 } })
  tick(3000)
  store.set('master-chat-tools:source', { requests: [{ message_id: 'msg', created_at: new Date().toISOString() }] })
  tick(30000)
  store.set('cluster-token-call:worker', { task_id: task.id, started_at: new Date().toISOString(), ticket_id: 'T', metrics: { elapsed_ms: 40000 } })
  tick(2000)
  event('native.native.tool', { request_id: 'req', ticket_id: 'T' })
  tick(40000)
  expect(snapshot()).toEqual({ elapsed_ms: 5000, active: false, partial: true })
  const call = start('A')
  tick(2000)
  await call.finish()
  expect(snapshot()).toEqual({ elapsed_ms: 7000, active: false, partial: true })
})
