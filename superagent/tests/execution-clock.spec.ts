import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { executionClock, executionLimits, runtimeTimeout } from '../src/executor/execution-clock.ts'
import { formattedRun } from '../src/executor/adapters/output-format.ts'
import { deliveryHost } from './fixtures/task-delivery.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const minute = 60_000
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }) })
afterEach(() => { vi.useRealTimers() })
const sessionFor = (clock: ReturnType<typeof executionClock>): NativeSession => ({
  directory: process.cwd(), read_only: true, network_access: false, event() {}, request: async () => ({}), activity: clock.activity,
})

it.each(['codex_app_server', 'antigravity_cli', 'claude_cli', 'dsh', 'provider_api', 'local_api_model'])(
  'keeps %s running through 30 minutes on real activity and stops at the absolute limit', runtime => {
    const clock = executionClock(runtime), session = sessionFor(clock)
    expect(runtimeTimeout(session, undefined, 30 * minute)).toBeGreaterThan(executionLimits.maximum + executionLimits.final)
    expect(runtimeTimeout(session, 1234, 30 * minute)).toBe(1234)
    expect(runtimeTimeout(undefined, undefined, 1234)).toBe(1234)
    clock.activity('running')
    for (let elapsed = 4; elapsed < 120; elapsed += 4) {
      vi.advanceTimersByTime(4 * minute)
      expect(clock.signal.aborted).toBe(false)
      clock.activity('progress', 'tool-' + elapsed)
    }
    vi.advanceTimersByTime(4 * minute)
    expect(clock.signal.reason).toMatchObject({ phase: 'total' })
    clock.activity('progress')
    expect(vi.getTimerCount()).toBe(0)
  })

it.each(['antigravity_cli', 'codex_app_server'])('expires %s at exactly 15 idle minutes despite duplicate updates and setup acks', runtime => {
  const clock = executionClock(runtime)
  clock.activity('running')
  clock.activity('progress', 'call-1:started')
  for (let i = 0; i < 14; i++) {
    vi.advanceTimersByTime(minute)
    clock.activity('running')
    clock.activity('progress', 'call-1:started')
  }
  vi.advanceTimersByTime(minute - 1)
  expect(clock.signal.aborted).toBe(false)
  vi.advanceTimersByTime(1)
  expect(clock.signal.reason).toMatchObject({ phase: 'idle' })
})

it('suspends idle accounting while an approval is outstanding without granting more total time', async () => {
  const clock = executionClock('codex_app_server')
  clock.activity('running')
  await clock.request(async () => {
    vi.advanceTimersByTime(20 * minute)
    expect(clock.signal.aborted).toBe(false)
  })
  vi.advanceTimersByTime(10 * minute)
  expect(clock.signal.reason).toMatchObject({ phase: 'total' })
})

it('expires an in-process permission request on the deadline so a waiting tool can terminate', async () => {
  let pending: string[] = [], expired = false
  const host = deliveryHost({ async run(_role, _input, _schema, signal, _config, session) {
    session!.event('session.started', { thread_id: 'approval' })
    session!.activity!('running')
    const decision = session!.request('item/commandExecution/requestApproval', { command: 'test permission' })
    pending = [...host.dispatcher.liveRequestTasks()]
    vi.advanceTimersByTime(executionLimits.window)
    expired = signal.aborted && host.dispatcher.liveRequestTasks().size === 0
    // An unexpired request would otherwise wait forever on the broken path.
    if (!expired) { void decision.catch(() => {}); throw new Error('request was not cancelled') }
    await decision
    throw new Error('approval unexpectedly granted')
  } })
  try {
    const initial = host.prepare([{ id: 'a', role: 'executor', title: 'A', acceptance: 'finish', depends_on: [] }])
    host.effects.start()
    await host.effects.idle()
    expect(pending).toEqual([initial.task.id])
    expect(expired).toBe(true)
    const detail = host.engine.taskGroup(initial.task.id, 'local-owner')
    expect(detail.events.find(e => e.type === 'native.execution_timeout')?.data.phase).toBe('total')
    const attempt = host.store.tickets.get(detail.task.ticket_ids[0]!)!.assignments.at(-1)!
    expect(attempt.native?.requests?.[0]?.state).toBe('expired')
    expect(attempt.native?.state).toBe('interrupted')
  } finally { await host.close() }
})

function nearLimit() {
  const clock = executionClock('codex_app_server')
  clock.activity('running')
  for (let i = 0; i < 11; i++) { vi.advanceTimersByTime(10 * minute); clock.activity('progress') }
  vi.advanceTimersByTime(9 * minute)
  return clock
}

it('reserves time for tool-free final format correction without submitting the work again', async () => {
  const clock = nearLimit(), session = sessionFor(clock)
  const invoke = vi.fn(async () => ({ thread_id: 'first', turn_id: 'turn', output: { summary: 0 } }))
  const repair = vi.fn(async (_input: string, signal: AbortSignal) => {
    vi.advanceTimersByTime(2 * minute)
    signal.throwIfAborted()
    return { thread_id: 'format', turn_id: 'final', output: { summary: 'zero' } }
  })
  const answer = await formattedRun({ type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
    clock.signal, runtimeTimeout(session, undefined, minute), undefined, session, invoke, repair)
  expect(answer).toMatchObject({ thread_id: 'first', output: { summary: 'zero' }, native_output: false })
  expect(invoke).toHaveBeenCalledTimes(1)
  expect(repair).toHaveBeenCalledTimes(1)
  clock.activity('report')
  vi.advanceTimersByTime(minute)
  expect(clock.signal.reason).toMatchObject({ phase: 'total' })
})

it('never turns final report grace into authority for another operation', async () => {
  const clock = nearLimit(), action = vi.fn(async () => 'unexpected')
  clock.activity('report')
  vi.advanceTimersByTime(2 * minute)
  await expect(clock.request(action)).rejects.toMatchObject({ phase: 'total' })
  expect(action).not.toHaveBeenCalled()
})

it('protects a long final answer still streaming near the deadline without renewing grace past it', () => {
  const clock = executionClock('codex_app_server')
  clock.activity('running')
  vi.advanceTimersByTime(12 * minute)
  clock.activity('progress')
  vi.advanceTimersByTime(12 * minute)
  clock.activity('report')
  vi.advanceTimersByTime(5 * minute)
  clock.activity('report')
  vi.advanceTimersByTime(2 * minute)
  expect(clock.signal.aborted).toBe(false)
  clock.activity('report')
  vi.advanceTimersByTime(minute)
  expect(clock.signal.reason).toMatchObject({ phase: 'total' })
})

it.each(['startup', 'idle', 'total', 'active'])('accounts for %s in the real dispatcher and refuses a late ready receipt', async mode => {
  const run = vi.fn(async (_role, _input, _schema, signal: AbortSignal, _config, session: NativeSession | undefined) => {
    if (mode === 'startup') vi.advanceTimersByTime(executionLimits.startup)
    else {
      session!.event('session.started', { thread_id: 'test' })
      session!.activity!('running')
      if (mode === 'idle') for (let i = 0; i < 15; i++) {
        session!.event('session.diagnostic', { category: 'stderr', hint: 'other' })
        vi.advanceTimersByTime(minute)
      }
      else for (let i = 0; i < (mode === 'total' ? 12 : 4); i++) {
        vi.advanceTimersByTime(10 * minute)
        session!.activity!('progress')
      }
    }
    return { thread_id: 'test', turn_id: 't', output: { state: 'ready', summary: signal.aborted ? 'late' : 'finished' } }
  })
  const host = deliveryHost({ run })
  try {
    const initial = host.prepare([{ id: 'a', role: 'executor', title: 'A', acceptance: 'finish', depends_on: [] }])
    host.effects.start()
    await host.effects.idle()
    const detail = host.engine.taskGroup(initial.task.id, 'local-owner')
    expect(run).toHaveBeenCalledTimes(1)
    if (mode === 'active') {
      expect(detail.task.stage, detail.task.blocker).toBe('verifying')
      expect(detail.delivery!.artifacts).toHaveLength(1)
    } else {
      expect(detail.events.filter(e => e.type === 'native.execution_timeout').map(e => e.data.phase)).toEqual([mode])
      expect(detail.events.find(e => e.type === 'native.recovery')?.data.error_class).toBe(mode === 'idle' ? 'transient' : 'unknown')
      const attempt = host.store.tickets.get(detail.task.ticket_ids[0]!)!.assignments.at(-1)!
      expect(attempt.native?.state).toBe('interrupted')
      expect(host.dispatcher.policy.active?.(attempt.id)).toBe(false)
      expect(detail.delivery!.artifacts).toHaveLength(0)
      expect(detail.task.stage).toBe('waiting_input')
    }
  } finally { await host.close() }
})
