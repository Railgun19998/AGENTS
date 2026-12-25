/** Only the host creates this clock, once per formal assignment. Keep it across
 * attachment paging, tool loops, model turns and tool-free format correction. */
import type { NativeSession } from './adapters/native-session.ts'

const minute = 60_000
export const executionLimits = {
  startup: 90_000, idle: 15 * minute, window: 30 * minute, maximum: 120 * minute, final: 3 * minute,
}
export type ExecutionActivity = 'running' | 'progress' | 'report'
/** Identifies the host deadline that expired, separately from provider and transport failures. */
export class ExecutionTimeout extends Error {
  constructor(readonly phase: 'startup' | 'idle' | 'total') {
    super('工作项' + { startup: '启动超时', idle: '长时间无有效进展，已空闲超时', total: '已到总时限' }[phase] + '，已停止等待，未自动重放。')
  }
}
/** The assignment signal owns the deadline. Inner adapters keep an emergency ceiling
 * beyond the report grace period, while explicit adapter limits always take precedence. */
export function runtimeTimeout(session: NativeSession | undefined, explicit: number | undefined, fallback: number) {
  return explicit ?? (session?.activity ? executionLimits.maximum + executionLimits.final + minute : fallback)
}

export function executionClock(runtime: string) {
  // Each AGY setup attempt still has its own 90s bound and the existing pre-send backoff.
  const startup = runtime === 'antigravity_cli' ? 7 * minute : executionLimits.startup
  const idle = executionLimits.idle
  const controller = new AbortController(), start = performance.now(), max = start + executionLimits.maximum
  const seen = new Set<string>()
  let timer: NodeJS.Timeout | undefined, closed = false, running = false, requests = 0
  let last = start, total = start + executionLimits.window, reportUntil = 0
  function arm() {
    if (closed) return
    clearTimeout(timer)
    const quiet = !running ? start + startup : requests ? Infinity : last + idle
    const limit = Math.max(total, reportUntil)
    const remaining = Math.min(quiet, limit) - performance.now()
    if (remaining <= 0) {
      closed = true
      controller.abort(new ExecutionTimeout(quiet >= limit ? 'total' : running ? 'idle' : 'startup'))
    } else timer = setTimeout(arm, Math.ceil(remaining))
  }
  const activity = (kind: ExecutionActivity, key?: string) => {
    if (closed || kind === 'running' && running && !reportUntil) return
    if (key) {
      if (seen.has(key)) return
      if (seen.size >= 4096) seen.delete(seen.values().next().value!)
      seen.add(key)
    }
    const now = performance.now()
    // A late event cannot restart a timed-out attempt, even if the timer callback was delayed.
    if (now >= Math.max(total, reportUntil) || !running && now >= start + startup || running && !requests && now >= last + idle) {
      arm()
      return
    }
    running = true
    last = now
    if (kind === 'report') {
      // Keep the tail of an actively streaming report. After the work deadline this
      // timestamp is frozen, even if the adapter keeps streaming or fixing the format.
      if (now < total) reportUntil = now + executionLimits.final
    } else {
      reportUntil = 0
      if (kind === 'progress' && now < total && now >= total - idle) total = Math.min(max, total + executionLimits.window)
    }
    arm()
  }
  function assertWork() {
    // Drop report grace before a new page, invocation or permission request.
    reportUntil = 0
    arm()
    controller.signal.throwIfAborted()
  }
  arm()
  return {
    signal: controller.signal, activity, assertWork,
    finish() { arm(); controller.signal.throwIfAborted() },
    async request<T>(action: () => Promise<T>) {
      assertWork()
      requests++
      arm()
      try { return await action() }
      finally {
        if (!--requests) last = performance.now()
        arm()
      }
    },
    close() { closed = true; clearTimeout(timer); seen.clear() },
  }
}
