import { uptime } from 'node:os'
import koffi from 'koffi'
import type { Store } from '../app/store.ts'
import type { Assignment, Ticket } from '../core/model.ts'
import { digest } from '../cluster/engine.ts'
import { isApiRuntime, type ExecutionEnvelope, type NativeRecovery } from '../cluster/model.ts'
import { reportedBlock, rounds } from '../cluster/branch-scheduling.ts'
import { executionPlan } from '../cluster/continuity.ts'
import { workerExecution } from '../cluster/worker-continuation.ts'
import { projectFileScope, writePaths } from '../cluster/file-handoff.ts'
import { assertDelegationSettled, unsettledAssignments } from '../cluster/native-delegation.ts'
import { childThreadKey, missingProcess, nativeOwnerKey, runtimePool } from '../cluster/runtime-pool.ts'
import { conflictingLease, retiredContainer } from './resource-evidence.ts'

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
export function windowsBoot() {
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

function idleAttempts(store: Store, ticket: Ticket, scope: string, runtime: string,
  active = probes.get(store)?.active, answering = probes.get(store)?.answering) {
  try { assertDelegationSettled(store, scope) } catch { return false }
  const children = unsettledAssignments(store), pool = runtimePool(store)
  return !!pool && !ticket.assignments.some(a => {
    const thread = a.native?.thread_id ?? a.resumeThreadId
    return active?.(a.id) || children.has(a.id) || a.native?.late_receipt ||
      a.native?.requests?.some(r => r.state === 'pending') || store.get('native-peer-pending:' + a.id) ||
      thread && (pool.hasNativeOwner(runtime, thread) || answering?.(ticket.cluster!.taskGroupId, runtime, thread) ||
        store.get(childThreadKey(runtime, thread)))
  })
}

/** Bind the resource claim to the operation that took it. Its original grant
 * identifies the operation, but cannot authorize another one. */
function heldWorker(store: Store, ticket: Ticket, envelope: ExecutionEnvelope,
  active = probes.get(store)?.active, answering = probes.get(store)?.answering) {
  const link = ticket.cluster, attempt = ticket.assignments.at(-1), native = attempt?.native
  if (!link || link.supplement || !attempt || !native?.exit_unknown || !native.execution ||
      native.state !== 'interrupted' || isApiRuntime(native.runtime) || !active || !answering) return
  const group = store.cluster.groups.get(link.taskGroupId)
  const plan = executionPlan(store.cluster, ticket, attempt)
  const step = plan?.steps.find(s => s.id === link.stepId)
  const binding = envelope.bindings?.find(b => b.step_id === link.stepId)
  const grant = store.cluster.grants.get(native.execution.grant_id)
  if (!group || group.draining_assignments?.length || !group.ticket_ids.includes(ticket.id) ||
      !plan || !step || !binding || binding.configuration.agent.runtime !== native.runtime ||
      digest(binding.configuration) !== native.configuration_hash || envelope.id !== native.execution.envelope_id ||
      envelope.task_group_id !== group.id || envelope.plan_hash !== plan.hash ||
      envelope.environment && !['local', 'conda'].includes(envelope.environment.kind) &&
        !retiredContainer(store, attempt.id, ticket.id, envelope.environment) ||
      !grant || grant.envelope_hash !== envelope.hash ||
      !store.cluster.approvals.list(group.id).some(a => a.id === grant.approval_id && a.actor === group.owner &&
        a.stage === 'execution' && a.decision === 'approve' && a.target_hash === envelope.hash)) return
  const hold = store.get<ExitHold>(exitHoldKey + attempt.id)
  if (!hold || hold.ticket !== ticket.id || hold.detached || !Array.isArray(hold.paths) || !Array.isArray(hold.resources) ||
      digest(hold.resources) !== digest(step.exclusive_resources ?? [])) return
  try {
    const paths = writePaths(step, envelope.tools.includes('native-read-only')).map(p => projectFileScope(envelope.working_directory, p))
    if (digest(hold.paths) !== digest(paths)) return
  } catch { return }
  const scope = group.id + ':worker:' + binding.configuration.agent.id + ':' + step.id
  if (!idleAttempts(store, ticket, scope, native.runtime, active, answering)) return
  return { group, plan, step, grant, scope, hold, attempt, native }
}

type HeldWorker = NonNullable<ReturnType<typeof heldWorker>>

/** Match the single host-issued instance, including any turn, to the retained lease.
 * A new process on the same thread cannot certify the old process's exit. */
function missingWorker(store: Store, ticket: Ticket, attempt: Assignment) {
  const link = ticket.cluster, native = attempt.native, thread = native?.thread_id
  if (!link || !native || !thread) return
  const key = nativeOwnerKey(native.runtime, thread)
  const owner = store.get<{ token: string; instance?: string; pid?: number }>(key)
  if (typeof owner?.instance !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(owner.instance) ||
      typeof owner.token !== 'string' || !owner.token.trim()) return
  if (!owner.pid || !missingProcess(owner.pid)) {
    const envelope = native.execution && store.cluster.envelopes.get(native.execution.envelope_id)
    if (!envelope || owner.pid !== undefined || !retiredContainer(store, attempt.id, ticket.id, envelope.environment, owner.instance)) return
  }
  const history = store.cluster.events.processHistory?.(link.taskGroupId)?.filter(e =>
    e.data.process_instance === owner.instance || e.data.assignment_id === attempt.id || e.data.thread_id === thread)
  const [start, turn] = history ?? []
  if (!history || history.length !== (native.turn_id ? 2 : 1) ||
      start?.type !== 'native.session.started' || start.data.session_action !== 'new' ||
      turn && (turn.type !== 'native.session.turn' || turn.data.turn_id !== native.turn_id) ||
      history.some(e => e.data.process_instance !== owner.instance || e.data.assignment_id !== attempt.id ||
        e.data.ticket_id !== ticket.id || e.data.step_id !== link.stepId || e.data.thread_id !== thread)) return
  return { key, history, fingerprint: digest({ key, token: owner.token, pid: owner.pid }) }
}

/** The host may have disappeared between session start and the first turn.
 * A single identified process can release its claims without a successful turn.
 * If a tool ran, require its terminal audit even though its result may be unknown. */
function interruptedWorkerGone(store: Store, ticket: Ticket, worker: HeldWorker) {
  const { group, attempt, native, hold } = worker
  if (hold.prior_owner !== undefined || ticket.assignments.length !== 1 || !attempt.startedAt ||
      attempt.resumeThreadId || attempt.deferred || native.session_action !== 'new' ||
      attempt.report?.state !== 'blocked' || attempt.state !== 'running') return false
  const history = missingWorker(store, ticket, attempt)?.history
  if (!history) return false
  const events = store.db.prepare(`SELECT value ->> '$.type' kind,
    CASE WHEN value ->> '$.type'='native.recovery' THEN value -> '$.data' END receipt
    FROM cluster_event WHERE group_id=? AND value ->> '$.data.assignment_id'=? AND
      value ->> '$.type' GLOB 'native.*' ORDER BY seq`).all(group.id, attempt.id)
  const record = store.get<NativeRecovery & { proof?: unknown }>('native-recovery:' + attempt.id)
  if (!record) return events.length === history.length && events.every((e, i) => e.kind === history[i]?.type)
  const { proof: _, ...receipt } = record
  const last = events.at(-1)
  return receipt.audit?.pending === 0 && !!last?.receipt && events.filter(e => e.kind === 'native.recovery').length === 1 &&
    (receipt.tool_records_complete || events.length === history.length + 1) &&
    digest(JSON.parse(String(last.receipt))) === digest({ ticket_id: ticket.id, assignment_id: attempt.id, ...receipt })
}

/** Only an executable revision needs a current grant, a rework round and fresh consent. */
export function reviewReworkExit(store: Store, ticket: Ticket, envelope: ExecutionEnvelope) {
  const worker = heldWorker(store, ticket, envelope)
  if (!worker || ticket.ended || conflictingLease(store, worker.attempt.id, ticket.id, windowsBoot())) return
  const { group, plan, step, grant, attempt, native } = worker
  if (group.deleted_at || group.stage !== 'waiting_input' || group.paused || grant.revoked_at ||
      group.grant_id !== grant.id || group.plan_id !== plan.id || group.envelope_id !== envelope.id ||
      !group.blocked_items?.some(b => b.kind === 'worker' && b.ticket_id === ticket.id &&
        b.step_id === step.id && b.assignment_id === attempt.id) ||
      !rounds(group).some(r => r.plan_hash === plan.hash && r.processed.includes(ticket.id)) ||
      digest(native.execution) !== digest(workerExecution(group, envelope, step))) return
  return reworkExitEvidence(store, ticket, worker)
}

/** A returned blocker followed by a failed acquisition of that exact worker.
 * No old tool, thread, file or delivery gains a success receipt. */
function reworkExitEvidence(store: Store, ticket: Ticket, { group, step, hold, scope }: HeldWorker) {
  const [source, retry] = ticket.assignments
  const first = source?.native, last = retry?.native
  if (ticket.assignments.length !== 2 || !source || !retry || store.get(exitHoldKey + source.id) ||
      source.id === retry.id || source.state !== 'ended' || source.endedReason !== 'retried' ||
      !first?.execution || first.session_action !== 'new' || source.resumeThreadId || isApiRuntime(first.runtime) ||
      !first.thread_id || !first.turn_id || retry.state !== (ticket.ended ? 'ended' : 'running') || retry.report?.state !== 'blocked' ||
      retry.reworkReportId !== source.id || !retry.reworkFeedback || retry.reworkSession === 'new' ||
      retry.resumeThreadId !== first.thread_id || retry.idleAt || retry.deliveredAt ||
      !last?.exit_unknown || last.state !== 'interrupted' || last.resumption !== 'unconfirmed' ||
      last.thread_id !== undefined || last.turn_id !== undefined || last.session_action || last.last_activity ||
      last.requests?.length || last.diagnostic?.phase !== 'runtime' || last.diagnostic.code !== 'runtime_failed' ||
      last.runtime !== first.runtime || last.configuration_hash !== first.configuration_hash ||
      !last.execution || digest(last.execution) !== digest(first.execution) ||
      ticket.assignments.some(a => !a.startedAt || a.deferred || a.freshAfter || a.replacedThread ||
        a.resumeReviewToken || a.resumeSourceId || a.native?.switched || a.workingVersions?.length)) return
  const record = store.get<NativeRecovery & { proof?: unknown }>('native-recovery:' + source.id)
  if (!record) return
  // Only the private recovery row carries the file proof. It cannot prove a
  // successful handoff, but any change to it invalidates a pending approval.
  const { proof, ...receipt } = record
  const refused = store.get<NativeRecovery>('native-recovery:' + retry.id)
  if (receipt.worker_report !== true || receipt.submission !== 'accepted' || !receipt.audit ||
      !Number.isSafeInteger(receipt.audit.unknown) || receipt.audit.unknown < 0 ||
      !reportedBlock(ticket, () => receipt, 0) || !refused ||
      digest(refused) !== digest({ error_class: 'unknown', tool_records_complete: false, side_effects: 'external_or_unknown',
        audit: { readonly: 0, local: 0, unknown: 0, pending: 0, verified_files: 0 } })) return

  // Only the old process can still own the thread. reserve() would have replaced
  // its instance before creating a second process. Older same-host failures lack
  // prior_owner; require the matching completed session and original lease too.
  const missing = missingWorker(store, ticket, source)
  if (!missing) return
  const { key, history, fingerprint } = missing
  if (hold.prior_owner !== undefined && hold.prior_owner !== fingerprint) return
  const prefix = 'cluster-runtime-session:' + scope + ':'
  const saved = store.db.prepare(`SELECT s.value ->> '$.assignment_id' attempt, s.value ->> '$.turn_id' turn,
    s.value -> '$.completed' completed, o.rowid < s.rowid original FROM kv s JOIN kv o ON o.key=?
    WHERE s.key GLOB 'cluster-runtime-session:*' AND substr(s.key,1,length(?))=? AND s.value ->> '$.thread_id'=?`)
    .all(key, prefix, prefix, first.thread_id)
  if (saved.length !== 1 || saved[0]!.attempt !== source.id || saved[0]!.turn !== first.turn_id ||
      saved[0]!.completed !== 'true' || saved[0]!.original !== 1) return
  const events = store.db.prepare(`SELECT seq, value ->> '$.type' kind, value ->> '$.data.assignment_id' attempt,
    value ->> '$.task_group_id' task, value ->> '$.data.ticket_id' ticket, value ->> '$.data.step_id' step,
    CASE WHEN value ->> '$.type'='native.recovery' THEN value -> '$.data' END receipt
    FROM cluster_event WHERE group_id=? AND value ->> '$.data.assignment_id' IN (?,?) AND
    (value ->> '$.type' GLOB 'native.*' OR value ->> '$.type'='collaboration.started') ORDER BY seq`)
    .all(group.id, source.id, retry.id)
  const original = events.filter(e => e.attempt === source.id), load = events.filter(e => e.attempt === retry.id)
  const matches = (event: typeof events[number] | undefined, id: string, value: NativeRecovery) =>
    event?.receipt && digest(JSON.parse(String(event.receipt))) === digest({ ticket_id: ticket.id, assignment_id: id, ...value })
  if (events.some(e => e.task !== group.id || e.ticket !== ticket.id || e.step !== null && e.step !== step.id) ||
      load.length !== 1 || !matches(load[0], retry.id, refused) || events.at(-1) !== load[0] ||
      original.filter(e => e.kind === 'native.recovery').length !== 1 || !matches(original.at(-1), source.id, receipt)) return
  return { pending: receipt.audit.pending, unknown: receipt.audit.unknown,
    evidence: digest([source, retry, hold, fingerprint, history, proof, original.at(-1), load[0]]) }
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

/** Only retires a file/resource conflict. This never clears the old
 * lease, changes an operation receipt, grants a retry, or certifies the old files. */
export function retiredExitHold(store: Store, hold: ExitHold, assignmentId: string, targetGroup: string,
  active = probes.get(store)?.active, answering = probes.get(store)?.answering,
  boot = windowsBoot(), detach?: (evidence: NonNullable<ExitHold['detached']>) => void) {
  if (conflictingLease(store, assignmentId, hold.ticket, boot)) return false
  const ticket = store.tickets.get(hold.ticket), link = ticket?.cluster
  const detached = hold.detached
  if (!ticket && detached?.assignment === assignmentId) {
    try { assertDelegationSettled(store, detached.scope) } catch { return false }
    const children = unsettledAssignments(store)
    if (detached.attempts.some(id => active?.(id) || children.has(id) || store.get('native-peer-pending:' + id))) return false
    return !!boot && !hold.prior_owner && detached.at > 0 && detached.at < boot - 60_000 ||
      !!detached.owner_key && priorGone(store, detached.owner_key, hold.prior_owner, detached.instance)
  }
  if (!ticket || !link) return false
  const group = store.cluster.groups.get(link.taskGroupId)
  const attempt = ticket.assignments.at(-1), native = attempt?.native, execution = native?.execution
  if (!group || !attempt || attempt.id !== assignmentId || !native?.exit_unknown || !execution ||
      native.state !== 'interrupted' || isApiRuntime(native.runtime)) return false
  const approved = group.reconciled_exits?.[assignmentId]
  // A resource query is read-only. The retained hold still protects the original
  // attempt and binds any later restart decision to the exact historical lease.
  if (!approved && group.stage === 'waiting_input' && !ticket.ended && !group.deleted_at) {
    const envelope = store.cluster.envelopes.get(execution.envelope_id)
    const worker = envelope && heldWorker(store, ticket, envelope, active, answering)
    if (!worker || digest(worker.hold) !== digest(hold)) return false
    return native.thread_id ? interruptedWorkerGone(store, ticket, worker) : !!reworkExitEvidence(store, ticket, worker)
  }
  if (ticket.ended?.outcome !== 'stopped') return false
  if (!approved && (link.taskGroupId === targetGroup || group.stage !== 'cancelled' || group.draining_assignments?.length)) return false
  const grant = store.cluster.grants.get(execution.grant_id)
  const envelope = store.cluster.envelopes.get(execution.envelope_id)
  if (!grant || !approved && !grant.revoked_at || grant.task_group_id !== group.id || !envelope || envelope.task_group_id !== group.id ||
      grant.envelope_hash !== envelope.hash || grant.plan_hash !== envelope.plan_hash ||
      envelope.environment && !['local', 'conda'].includes(envelope.environment.kind) &&
        !retiredContainer(store, assignmentId, ticket.id, envelope.environment)) return false
  const binding = envelope.bindings?.find(b => b.step_id === link.stepId)
  if (!binding || binding.configuration.agent.runtime !== native.runtime || link.supplement) return false
  const scope = group.id + ':worker:' + binding.configuration.agent.id + ':' + link.stepId
  if (ticket.assignments.some(a => a.state !== 'ended') || !idleAttempts(store, ticket, scope, native.runtime, active, answering)) return false
  if (approved) {
    // Other inherited tickets may still need the original grant. Only this stopped
    // ticket's hold was reviewed, and the reviewed plan must actually have been authorized.
    const plan = store.cluster.plans.get(approved.plan_id), replacement = store.cluster.grants.get(approved.grant_id)
    return !group.ticket_ids.includes(ticket.id) && !!plan && plan.task_group_id === group.id &&
      !!plan.restart_review?.some(r => r.exit_hold?.ticket_id === ticket.id && r.exit_hold.assignment_id === assignmentId) &&
      !!replacement && replacement.task_group_id === group.id && replacement.plan_hash === plan.hash &&
      store.cluster.approvals.list(group.id).some(a => a.id === replacement.approval_id && a.actor === group.owner &&
        a.stage === 'execution' && a.decision === 'approve' && a.acknowledged_restart && a.target_hash === replacement.envelope_hash)
  }

  const beforeBoot = (at?: string) => !!boot && !!at && Date.parse(at) < boot - 60_000
  if (hold.prior_owner === undefined && beforeBoot(ticket.ended.at) && beforeBoot(grant.revoked_at) &&
      beforeBoot(attempt.endedAt) && (!native.last_activity || beforeBoot(native.last_activity))) return true
  // Cancelling an already idle rework must not bring its resource claim back.
  if (attempt.reworkReportId) {
    const worker = heldWorker(store, ticket, envelope, active, answering)
    if (worker && digest(worker.hold) === digest(hold) && reworkExitEvidence(store, ticket, worker)) return true
  }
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
      return priorGone(store, key, undefined, start.process_instance) ||
        retiredContainer(store, assignmentId, ticket.id, envelope.environment, start.process_instance)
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
