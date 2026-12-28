import { uptime } from 'node:os'
import koffi from 'koffi'
import type { Store } from '../app/store.ts'
import type { Ticket } from '../core/model.ts'
import { digest } from '../cluster/engine.ts'
import { isApiRuntime, type NativeRecovery } from '../cluster/model.ts'
import { assertDelegationSettled, unsettledAssignments } from '../cluster/native-delegation.ts'
import { childThreadKey, missingProcess, nativeOwnerKey, runtimePool } from '../cluster/runtime-pool.ts'

export interface ExitHold {
  ticket: string
  paths: string[]
  resources: string[]
  /** Fingerprint of the lease that refused acquisition before spawn. Never a PID inferred from a wrapper. */
  prior_owner?: string
  /** Minimum local evidence surviving a project purge. No prompts, raw tokens or session IDs. */
  detached?: { assignment: string; at: number; scope: string; attempts: string[]; owner_key?: string; instance?: string }
}
export const exitHoldKey = 'native-exit-hold:'

type ExitProbes = {
  active(id: string): boolean
  answering(group: string, runtime: string, thread: string): boolean
}
// Purge, scheduling and file recovery all use the dispatcher which owns this Store.
const probes = new WeakMap<Store, ExitProbes>()
export function registerExitProbes(store: Store, live: ExitProbes) { probes.set(store, live) }

// Do not use host startup time. A child can outlive the workbench, but not a Windows boot.
// Compare the kernel boot timestamp with elapsed system uptime. Ambiguous clocks fail closed.
let bootTime: number | undefined
function windowsBoot() {
  if (process.platform !== 'win32') return
  if (bootTime) return bootTime
  try {
    const info = Buffer.alloc(48)
    const query = koffi.load('ntdll.dll').func('int32_t __stdcall NtQuerySystemInformation(uint32_t, void *, uint32_t, void *)')
    if (query(3, info, info.length, null) !== 0) return // SystemTimeOfDayInformation
    const boot = Number(info.readBigInt64LE() / 10000n) - 11644473600000
    if (boot > 0 && Math.abs(Date.now() - uptime() * 1000 - boot) < 5000) return bootTime = boot
  } catch { /* Unsupported kernel or clock. Retain the hold. */ }
}

// A running worker rechecks authorization on every callback. Cache only the append-only
// history scan, never the lease, approval, child-run state, PID probe or final decision.
const checkedHistory = new WeakMap<Store, Map<string, string>>()
function matchingHistory(store: Store, group: string, ticket: string, attempt: string,
  prior?: { id: string; thread: string; turn: string; boot: number }) {
  const stamp = JSON.stringify([group, ticket, prior, store.cluster.events.lastSeq(group)])
  let cache = checkedHistory.get(store)
  if (cache?.get(attempt) === stamp) return true
  const events = store.db.prepare(`SELECT value ->> '$.type' kind, value ->> '$.at' at,
    value ->> '$.data.assignment_id' attempt, value ->> '$.data.thread_id' thread,
    value ->> '$.data.turn_id' turn, value ->> '$.data.ticket_id' ticket
    FROM cluster_event WHERE group_id=? AND value ->> '$.data.assignment_id' IN (?,?) AND value ->> '$.type' GLOB 'native.*'`)
    .all(group, attempt, prior?.id ?? null)
  const retry = events.filter(e => e.attempt === attempt)
  if (retry.length !== 1 || retry[0]!.kind !== 'native.recovery' || retry[0]!.ticket !== ticket) return false
  if (prior) {
    const original = events.filter(e => e.attempt === prior.id)
    if (!original.every(e => Date.parse(String(e.at)) < prior.boot - 60_000) ||
        !original.some(e => e.kind === 'native.session.turn' && e.ticket === ticket &&
          e.thread === prior.thread && e.turn === prior.turn)) return false
  }
  if (!cache) checkedHistory.set(store, cache = new Map())
  cache.set(attempt, stamp)
  return true
}

function priorGone(store: Store, key: string, expected?: string, instance?: string) {
  const owner = store.get<{ token: string; pid?: number; instance?: string }>(key)
  return !!owner?.token && owner.pid !== undefined &&
    (instance ? owner.instance === instance : expected === digest({ key, token: owner.token, pid: owner.pid })) &&
    missingProcess(owner.pid)
}

/** Called before deleting the proof rows, in the same transaction as the purge. */
export function detachProjectHolds(store: Store, tickets: Ticket[]) {
  for (const ticket of tickets) for (const assignment of ticket.assignments) {
    const key = exitHoldKey + assignment.id, hold = store.get<ExitHold>(key)
    if (!hold || hold.ticket !== ticket.id) continue
    const retired = retiredExitHold(store, hold, assignment.id, '', undefined, undefined, windowsBoot(),
      detached => store.set(key, { ...hold, detached }))
    if (retired) store.delete(key)
  }
}

/** Only retires the file/resource conflict for a different task. This never clears the old
 * lease, changes an operation receipt, grants a retry, or certifies the old files. */
export function retiredExitHold(store: Store, hold: ExitHold, assignmentId: string, targetGroup: string,
  active = probes.get(store)?.active, answering = probes.get(store)?.answering,
  boot = windowsBoot(), detach?: (evidence: NonNullable<ExitHold['detached']>) => void) {
  const ticket = store.tickets.get(hold.ticket), link = ticket?.cluster
  const detached = hold.detached
  if (!ticket && detached?.assignment === assignmentId) {
    try { assertDelegationSettled(store, detached.scope) } catch { return false }
    const children = unsettledAssignments(store)
    if (detached.attempts.some(id => active?.(id) || children.has(id) || store.get('native-peer-pending:' + id))) return false
    return !!boot && !hold.prior_owner && detached.at > 0 && detached.at < boot - 60_000 ||
      !!detached.owner_key && priorGone(store, detached.owner_key, hold.prior_owner, detached.instance)
  }
  if (!ticket || !link || link.taskGroupId === targetGroup || ticket.ended?.outcome !== 'stopped') return false
  const group = store.cluster.groups.get(link.taskGroupId)
  const attempt = ticket.assignments.at(-1), native = attempt?.native, execution = native?.execution
  if (!group || group.stage !== 'cancelled' || group.draining_assignments?.length ||
      !attempt || attempt.id !== assignmentId || !native?.exit_unknown || !execution ||
      native.state !== 'interrupted' || isApiRuntime(native.runtime)) return false
  const grant = store.cluster.grants.get(execution.grant_id)
  const envelope = store.cluster.envelopes.get(execution.envelope_id)
  if (!grant?.revoked_at || grant.task_group_id !== group.id || !envelope || envelope.task_group_id !== group.id ||
      grant.envelope_hash !== envelope.hash || grant.plan_hash !== envelope.plan_hash ||
      envelope.environment && !['local', 'conda'].includes(envelope.environment.kind)) return false
  const binding = envelope.bindings?.find(b => b.step_id === link.stepId)
  if (!binding || binding.configuration.agent.runtime !== native.runtime || link.supplement) return false
  const scope = group.id + ':worker:' + binding.configuration.agent.id + ':' + link.stepId
  try { assertDelegationSettled(store, scope) } catch { return false }
  const children = unsettledAssignments(store)
  const pool = runtimePool(store)
  if (!pool || ticket.assignments.some(a => {
    const thread = a.native?.thread_id ?? a.resumeThreadId
    return a.state !== 'ended' || active?.(a.id) || children.has(a.id) || a.native?.late_receipt ||
      a.native?.requests?.some(r => r.state === 'pending') || store.get('native-peer-pending:' + a.id) ||
      thread && (pool.hasNativeOwner(native.runtime, thread) || answering?.(group.id, native.runtime, thread) ||
        store.get(childThreadKey(native.runtime, thread)))
  })) return false

  const beforeBoot = (at?: string) => !!boot && !!at && Date.parse(at) < boot - 60_000
  if (hold.prior_owner === undefined && beforeBoot(ticket.ended.at) && beforeBoot(grant.revoked_at) &&
      beforeBoot(attempt.endedAt) && (!native.last_activity || beforeBoot(native.last_activity))) return true
  const preserve = (owner_key?: string, instance?: string) => detach?.({ assignment: assignmentId, at: Date.now(), scope,
    attempts: ticket.assignments.map(a => a.id), owner_key, instance })
  // The native process and the turn outcome are independent. Match the host-minted
  // instance, not just a thread which a later worker could have acquired.
  if (!hold.prior_owner && native.thread_id) {
    const key = nativeOwnerKey(native.runtime, native.thread_id)
    const start = store.cluster.events.processHistory?.(group.id)?.findLast(e =>
      e.type === 'native.session.started' && e.data.assignment_id === assignmentId)?.data
    if (start?.ticket_id === ticket.id && start.step_id === link.stepId && start.thread_id === native.thread_id &&
        typeof start.process_instance === 'string' && start.process_instance.length === 36) {
      preserve(key, start.process_instance)
      return priorGone(store, key, undefined, start.process_instance)
    }
  }
  if (!hold.prior_owner) preserve()

  // The hold belongs to a failed attempt to *acquire* the predecessor's thread. A real
  // resumed turn, a tool call or an incomplete link must never take this path.
  const source = ticket.assignments.at(-2), original = source?.native, thread = attempt.resumeThreadId
  if (!source || source.endedReason !== 'retried' || !thread || original?.thread_id !== thread ||
      original.runtime !== native.runtime || original.state !== 'interrupted' || original.exit_unknown ||
      original.execution?.envelope_id !== envelope.id || original.execution.grant_id !== grant.id ||
      !original.turn_id || native.resumption !== 'unconfirmed' || native.thread_id || native.turn_id ||
      native.session_action || native.requests?.length || native.diagnostic?.code !== 'runtime_failed') return false
  const recovery = store.get<NativeRecovery>('native-recovery:' + assignmentId), audit = recovery?.audit
  if (!audit || recovery.submission !== undefined || recovery.worker_report || recovery.error_class !== 'unknown' ||
      audit.readonly !== 0 || audit.local !== 0 || audit.unknown !== 0 || audit.pending !== 0 || audit.verified_files !== 0) return false
  const key = nativeOwnerKey(native.runtime, thread)
  const owner = store.get<{ token: string; pid?: number }>(key)
  if (!owner || typeof owner.token !== 'string' || !owner.token) return false
  if (hold.prior_owner !== undefined) {
    if (!matchingHistory(store, group.id, ticket.id, assignmentId)) return false
    preserve(key)
    return priorGone(store, key, hold.prior_owner)
  }

  // Legacy Windows Conda never stored the inner PID. Its surviving PID-less owner
  // rejects reserve() before create(). Require the original session, a system restart
  // between attempts, and no subsequent native activity on either attempt.
  if (owner.pid !== undefined || envelope.environment?.kind !== 'conda' || !boot ||
      !beforeBoot(original.last_activity) || !attempt.startedAt || !(Date.parse(attempt.startedAt) > boot + 60_000)) return false
  // reserve() inserts the owner before the first session receipt. The session is updated
  // in place. A new owner inserted for a failed post-boot spawn would follow that receipt.
  const prefix = 'cluster-runtime-session:' + scope + ':'
  const saved = store.db.prepare(`SELECT s.value ->> '$.assignment_id' attempt, s.value -> '$.completed' completed,
    o.rowid < s.rowid original FROM kv s JOIN kv o ON o.key=?
    WHERE s.key GLOB 'cluster-runtime-session:*' AND substr(s.key,1,length(?))=? AND s.value ->> '$.thread_id'=?`)
    .all(key, prefix, prefix, thread)
  if (saved.length !== 1 || saved[0]!.original !== 1 || saved[0]!.attempt !== source.id || saved[0]!.completed !== 'false') return false
  return matchingHistory(store, group.id, ticket.id, assignmentId, { id: source.id, thread, turn: original.turn_id, boot })
}
