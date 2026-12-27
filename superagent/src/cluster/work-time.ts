import type { Store } from '../app/store.ts'
import type { ReasoningConfiguration } from './configuration-model.ts'
import type { TaskGroup, TaskGroupDetail } from './model.ts'

export type WorkSpan = [start: number, end: number]

// Only this host can vouch for an open call. Never restart a clock from an unfinished database row.
type LiveWork = { since?: number; spans: WorkSpan[] }
const live = new WeakMap<Store, Map<string, LiveWork>>()

// Like the runtime lease, this observer stays in the host and is never serialized to a child process.
export const workClock = Symbol('invocation work clock')
type TimedConfiguration = ReasoningConfiguration & { [workClock]?: ReturnType<typeof trackWork> }
export function excludeWait<T>(config: TimedConfiguration | undefined, operation: () => Promise<T>) {
  const clock = config?.[workClock]
  return clock ? clock.wait(operation) : operation()
}

export function trackWork(store: Store, key: string, row: { started_at: string; work_spans?: WorkSpan[] }, signal: AbortSignal) {
  const spans = row.work_spans
  if (!spans) return
  let calls = live.get(store)
  if (!calls) live.set(store, calls = new Map())
  const current: LiveWork = { since: Date.parse(row.started_at), spans }
  calls.set(key, current)
  let pending = 0
  const close = () => {
    if (current.since === undefined) return
    const end = Date.now()
    if (end > current.since) spans.push([current.since, end])
    delete current.since
  }
  // Aborting a native turn can leave the adapter draining for a while.
  signal.addEventListener('abort', close, { once: true })
  return {
    async wait<T>(operation: () => Promise<T>) {
      pending++
      try {
        if (pending === 1 && current.since !== undefined) {
          close()
          // Keep completed work if the host exits while an approval is still pending.
          store.set(key, row)
        }
        return await operation()
      } finally {
        if (--pending === 0 && !signal.aborted && calls.has(key)) current.since = Date.now()
      }
    },
    finish() {
      signal.removeEventListener('abort', close)
      close()
      calls.delete(key)
    },
  }
}

/** Count wall time with at least one working Agent, once across agents, retries and plan revisions. */
export function taskWorkTime(store: Store, task: TaskGroup): NonNullable<TaskGroupDetail['work_time']> {
  const now = Date.now()
  const points: { at: number; delta: number; paused?: boolean }[] = []
  const span = (start: number, end: number) => {
    if (end > start) points.push({ at: start, delta: 1 }, { at: end, delta: -1 })
  }
  // A blocked branch does not suspend its siblings. Only an explicit task pause covers every call.
  const requests = new Map<string, number[]>()
  const recordRequest = (key: string, at: number) => {
    const times = requests.get(key) ?? []
    times.push(at)
    requests.set(key, times)
  }
  for (const event of store.db.prepare(`SELECT value ->> '$.at' AS at, value ->> '$.type' AS type,
      value ->> '$.data.ticket_id' AS ticket, value ->> '$.data.assignment_id' AS assignment
      FROM cluster_event WHERE group_id=? AND (
      value ->> '$.type' IN ('execution.paused','execution.resuming','task.cancelled','task.cancelling','plan.revised')
      OR (value ->> '$.type'='native.native.tool' AND value ->> '$.data.request_id' IS NOT NULL)) ORDER BY seq`).all(task.id)) {
    const at = Date.parse(String(event.at))
    if (!Number.isFinite(at)) continue
    if (event.type === 'native.native.tool') {
      if (event.ticket) recordRequest(String(event.ticket), at)
      if (event.assignment) recordRequest(String(event.assignment), at)
    } else points.push({ at, delta: 0, paused: event.type === 'execution.paused' })
  }
  if (task.paused) points.push({ at: Date.parse(task.updated_at), delta: 0, paused: true })

  // An ordinary conversation can be promoted to a task with a new ID.
  const scopes = new Set([task.id])
  const chat = store.db.prepare(`SELECT value ->> '$.id' AS id FROM kv WHERE key GLOB 'master-chat:*'
    AND value ->> '$.task_id'=? AND value ->> '$.owner'=? AND key='master-chat:' || (value ->> '$.id')`).get(task.id, task.owner)
  if (typeof chat?.id === 'string') scopes.add(chat.id)
  let active = false, partial = false
  const calls = store.db.prepare(`SELECT key, json_extract(value,'$.started_at') AS started,
    value ->> '$.work_spans' AS spans, value ->> '$.metrics.elapsed_ms' AS duration,
    value ->> '$.ticket_id' AS ticket, value ->> '$.input_id' AS input FROM kv
    WHERE key GLOB 'cluster-token-call:*' AND json_extract(value,'$.task_id')=?`)
  for (const id of scopes) {
    const rows = calls.all(id)
    if (rows.some(row => row.spans === null && row.input)) {
      for (const request of store.db.prepare(`SELECT r.value ->> '$.message_id' AS input, r.value ->> '$.created_at' AS at
        FROM kv k, json_each(k.value,'$.requests') r WHERE k.key=?`).all('master-chat-tools:' + id))
        recordRequest(String(request.input), Date.parse(String(request.at)))
    }
    for (const row of rows) {
      const current = live.get(store)?.get(String(row.key))
      if (current?.since !== undefined) {
        span(current.since, now)
        active = true
      }
      if (!current && row.duration === null) partial = true
      const recorded = current?.spans ?? (typeof row.spans === 'string' ? JSON.parse(row.spans) as WorkSpan[] : undefined)
      if (recorded) {
        for (const [start, end] of recorded) span(start, end)
        continue
      }
      // Legacy calls have total duration but no approval response time. Stop at the first known wait.
      const start = Date.parse(String(row.started))
      if (!Number.isFinite(start) || typeof row.duration !== 'number' || row.duration < 0) { partial = true; continue }
      let end = start + row.duration
      for (const at of requests.get(String(row.ticket ?? row.input)) ?? []) {
        if (at >= start && at < end) { end = at; partial = true }
      }
      span(start, end)
    }
  }
  let elapsed_ms = 0, working = 0, paused = false, last = 0
  for (const point of points.sort((a, b) => a.at - b.at)) {
    if (working > 0 && !paused) elapsed_ms += point.at - last
    working += point.delta
    paused = point.paused ?? paused
    last = point.at
  }
  return { elapsed_ms, active: active && !task.paused, ...(partial ? { partial: true } : {}) }
}
