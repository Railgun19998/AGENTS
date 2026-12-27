import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { assertDelegationSettled, delegationPolicy, unsettledAssignments } from '../src/cluster/native-delegation.ts'
import { childThreadKey, NativeExitUnconfirmed, RuntimePool } from '../src/cluster/runtime-pool.ts'
import { childRecords } from '../src/cluster/child-records.ts'
import { codexTools } from '../src/executor/adapters/codex-tools.ts'
import { executionInstructions, type NativeSession } from '../src/executor/adapters/native-session.ts'
import { deliveryHost, deliveryRuntime } from './fixtures/task-delivery.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const step = { id: 'work', role: 'executor', title: 'work', depends_on: [], acceptance: '核实回执', write_paths: [] }
const previous = { enabled: true, max_children: 2, version: 1, max_depth: 1, read_only: true } as const
// Simulate an old adapter that still claims support. It cannot reactivate the removed host tool.
const capabilities = { native_delegation: true, investigation: true, steer: 'native', attribution: 'native', intermediate: 'native', streaming: true } as const

it.each(['codex_app_server', 'dsh', 'antigravity_cli', 'claude_cli', 'provider_api', 'local_api', 'local_api_custom'] as const)(
  'does not infer child execution from tools on %s', runtime => {
    expect(delegationPolicy(runtime, true)).toMatchObject({ enabled: false, max_children: 0, reason: expect.any(String) })
  })

it.each(['current', 'legacy-enabled', 'no-snapshot'] as const)('does not dispatch a child for a %s work item', async mode => {
  vi.stubEnv('CLUSTER_NATIVE_DELEGATION', '1')
  vi.stubEnv('CLUSTER_NATIVE_CHILD_LIMIT', '64')
  const sessions: NativeSession[] = []
  const h = deliveryHost({ capabilities, async run(_role, _input, _schema, _signal, _config, session) {
    sessions.push(session!)
    const thread_id = 'worker', turn_id = 'worker-turn'
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    return { thread_id, turn_id, output: { state: 'ready', summary: '已单独核对证据' } }
  } })
  cleanups.push(() => h.close())
  if (mode !== 'current') {
    // Build the legacy snapshot before hashing and approving it. The dispatch path is unchanged.
    const prepare = h.dispatcher.policy.prepare
    h.dispatcher.policy.prepare = (...args) => prepare(...args).map(({ configuration, step_id }) => ({
      configuration, step_id, ...(mode === 'legacy-enabled' ? { native_delegation: previous } : {}),
    }))
  }
  const first = h.prepare([step], undefined, ['native-read-only'])
  const approved = first.envelope!.bindings![0]!.native_delegation
  if (mode === 'current') expect(approved).toMatchObject({ enabled: false, max_children: 0 })
  if (mode === 'legacy-enabled') expect(approved).toEqual(previous)
  expect(first.grant?.native_delegation).toEqual(approved ? [{ step_id: 'work', policy: approved }] : undefined)
  h.effects.start()
  await h.effects.idle()
  const detail = h.engine.taskGroup(first.task.id, 'local-owner')
  expect(detail.work_items, detail.task.blocker).toMatchObject([{ id: first.task.ticket_ids[0], attempts: 1, outcome: 'completed' }])
  expect(sessions).toHaveLength(1)
  const session = sessions[0]!
  expect(session).toMatchObject({ read_only: true, formal_worker: true })
  expect(session).not.toHaveProperty('native_delegation')
  expect(session).not.toHaveProperty('child_investigation_tools')
  expect(codexTools(session).dynamicTools).toEqual([])
  expect(executionInstructions(session)).not.toContain('delegate_agent')
  expect(detail.approvals).toEqual(first.approvals)
  expect(detail.events.filter(event => event.type === 'native.child')).toEqual([])
  expect(h.store.keys('cluster-native-child-lease:')).toEqual([])
  expect(h.store.keys('cluster-native-child:')).toEqual([])
  expect(h.store.tickets.get(first.task.ticket_ids[0]!)!.assignments[0]!.report?.summary).toBe('已单独核对证据')
})

it.each(['conversation', 'meeting', 'consultation'])('keeps historical %s receipts scoped and prevents child reuse', async name => {
  const store = new Store(':memory:')
  cleanups.push(async () => store.close())
  const data = { task_id: name, parent: 'parent', child: 'thread', status: 'completed', exit_confirmed: true,
    runtime: 'codex_app_server', usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } }
  store.cluster.events.add({ task_group_id: name, at: new Date().toISOString(), version: 0, type: 'native.child', data })
  store.set(childThreadKey(data.runtime, data.child), true)
  expect(childRecords(store, name)).toMatchObject([{ type: 'native.child', data }])
  expect(childRecords(store, 'other')).toBeUndefined()
  const pool = new RuntimePool(0, 0, store.db)
  const create = vi.fn(() => ({ healthy: () => true, close: async () => {} }))
  expect(() => pool.acquire('unrelated', 'codex_app_server:different', 'thread', create)).toThrow(NativeExitUnconfirmed)
  expect(create).not.toHaveBeenCalled()
  await pool.close()
  expect(store.tickets.list()).toEqual([])
  expect(store.keys('cluster-token-call:')).toEqual([])
})

it('keeps an unconfirmed prior exit scoped to its original attempt on restart', async () => {
  const run = vi.fn(async () => ({ thread_id: 'parent', turn_id: 'turn', output: { state: 'blocked', summary: '待核查' } }))
  const h = deliveryHost({ run })
  cleanups.push(() => h.close())
  const first = h.prepare([step])
  h.effects.start()
  await h.effects.idle()
  const id = first.task.ticket_ids[0]!, attempt = h.store.tickets.get(id)!.assignments[0]!
  expect(attempt.native).toBeDefined()
  const scope = first.task.id + ':worker:executor:work'
  const key = 'cluster-native-child-lease:pre-upgrade'
  const lease = { task_id: first.task.id, ticket_id: id, assignment_id: attempt.id, scope_id: scope, slots: 1, parent: 'parent' }
  h.store.set(key, lease)
  expect(() => assertDelegationSettled(h.store, scope)).toThrow(NativeExitUnconfirmed)
  expect(() => assertDelegationSettled(h.store, 'other')).not.toThrow()
  h.dispatcher.close()
  await h.effects.drain()
  const reopened = new Store(h.filename)
  run.mockClear()
  const next = deliveryRuntime(reopened, { run })
  try {
    next.dispatcher.recover()
    next.effects.start()
    await next.effects.idle()
    expect(unsettledAssignments(reopened)).toContain(attempt.id)
    expect(reopened.tickets.get(id)?.assignments[0]?.native?.exit_unknown).toBe(true)
    expect(reopened.get(key)).toEqual(lease)
    expect(run).not.toHaveBeenCalled()
  } finally { next.dispatcher.close(); await next.effects.drain(); reopened.close() }
})
