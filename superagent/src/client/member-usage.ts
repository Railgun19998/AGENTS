/** Member reports stay in the current panel, separate from the persisted global usage totals. */
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { TokenUsageReport } from '../cluster/token-usage.ts'
import type { Call } from './api.ts'

const lifetime = 15_000
const maxReports = 64
type Snapshot = { data?: TokenUsageReport; loading: boolean; error?: string; nextQuery: number }
const idle: Snapshot = { loading: false, nextQuery: 0 }
const panels = new WeakMap<Call, Map<string, ReturnType<typeof createReport>>>()

function createReport(call: Call, query: { task_id: string; agent_id: string; ticket_id?: string }) {
  let snapshot = idle
  const listeners = new Set<() => void>()
  const publish = (next: Snapshot) => {
    snapshot = next
    for (const listener of listeners) listener()
  }
  const refresh = async () => {
    if (snapshot.loading) return
    const request = { query, signal: AbortSignal.timeout(10_000) }
    const previous = snapshot.data
    publish({ data: previous, loading: true, nextQuery: 0 })
    try {
      const data = await call('GET token-usage', request)
      publish({ data, loading: false, nextQuery: Date.now() + lifetime })
    } catch (failure) {
      const error = request.signal.aborted ? '读取用量超时，请重试。' : failure instanceof Error ? failure.message : '用量读取失败。'
      publish({ data: previous, loading: false, error, nextQuery: Date.now() + lifetime })
    }
  }
  return {
    read: () => snapshot,
    canEvict: () => !snapshot.loading && !listeners.size,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    refresh,
  }
}

const readIdle = () => idle
const subscribeIdle = () => () => {}
export function useMemberUsage(call: Call, taskId?: string, agentId?: string, ticketId?: string) {
  const entry = useMemo(() => {
    if (!taskId || !agentId) return
    let reports = panels.get(call)
    if (!reports) { reports = new Map(); panels.set(call, reports) }
    const query = { task_id: taskId, agent_id: agentId, ticket_id: ticketId }
    const key = JSON.stringify(query)
    const report = reports.get(key) ?? createReport(call, query)
    reports.delete(key)
    reports.set(key, report)
    for (const [oldest, candidate] of reports) {
      if (reports.size <= maxReports) break
      if (candidate !== report && candidate.canEvict()) reports.delete(oldest)
    }
    return report
  }, [call, taskId, agentId, ticketId])
  const snapshot = useSyncExternalStore(entry?.subscribe ?? subscribeIdle, entry?.read ?? readIdle, readIdle)
  useEffect(() => {
    if (!entry || snapshot.loading) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      clearTimeout(timer)
      if (document.hidden || entry.read() !== snapshot) return
      const delay = snapshot.nextQuery - Date.now()
      if (delay > 0) timer = setTimeout(schedule, delay)
      else void entry.refresh()
    }
    schedule()
    document.addEventListener('visibilitychange', schedule)
    return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', schedule) }
  }, [entry, snapshot])
  return { ...snapshot, refresh: entry?.refresh }
}
