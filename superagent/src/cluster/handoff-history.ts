/** Narrow compatibility for a Codex editor paused during its first turn.
 * This is evidence for owner review only. It never amends either recovery
 * record, authorizes replay or proves the original tools had no effects. */
import type { Store } from '../app/store.ts'
import type { Ticket } from '../core/model.ts'
import { digest } from './engine.ts'
import type { ClusterEvent, ExecutionEnvelope, NativeRecovery } from './model.ts'
import { unsettledAssignments } from './native-delegation.ts'

export function legacyHandoff(store: Store, ticket: Ticket, envelope: ExecutionEnvelope) {
  return inspectHandoff(store, ticket, envelope, 'resume')?.history
}

/** Evidence for reviewing a fresh, separately authorized replacement only.
 * Never return a thread, a file checkpoint or permission to retry the old work. */
export function cancelledHandoff(store: Store, ticket: Ticket, envelope: ExecutionEnvelope) {
  return inspectHandoff(store, ticket, envelope, 'cancelled')?.cancellation
}

function inspectHandoff(store: Store, ticket: Ticket, envelope: ExecutionEnvelope, mode: 'resume' | 'cancelled') {
  const [source, load] = ticket.assignments
  const first = source?.native, second = load?.native
  if (ticket.assignments.length !== 2 || !source || !load || !first || !second ||
    !ticket.cluster || ticket.cluster.supplement || source.id === load.id ||
    source.state !== 'ended' || source.endedReason !== 'retried' || !source.input_snapshot || !source.input_artifact_ids?.length ||
    source.resumeThreadId || first.runtime !== 'codex_app_server' || first.session_action !== 'new' ||
    first.state !== 'stopped' || first.resumption || !first.thread_id?.trim() || !first.turn_id?.trim() ||
    load.resumeThreadId !== first.thread_id || second.state !== 'interrupted' || second.resumption !== 'unconfirmed' ||
    second.runtime !== first.runtime || !first.configuration_hash || first.configuration_hash !== second.configuration_hash ||
    second.diagnostic?.phase !== 'handoff' || second.diagnostic.code !== 'hash_mismatch' || second.diagnostic.partial !== false ||
    second.thread_id !== undefined || second.turn_id !== undefined || second.last_activity || second.session_action ||
    second.requests?.length || load.input_snapshot || load.input_artifact_ids || load.input_reports || load.idleAt || load.deliveredAt ||
    ticket.assignments.some(a => !a.startedAt || a.report?.state !== 'blocked' || a.resumeSourceId || a.resumeReviewToken ||
      a.workingVersions || a.freshAfter || a.replacedThread || a.reworkFeedback || a.reworkSession || a.native?.switched ||
      a.native?.exit_unknown || a.native?.late_receipt || a.native?.requests?.some(r => r.state === 'pending') ||
      store.get('native-peer-pending:' + a.id))) return
  if (mode === 'cancelled') {
    if (ticket.ended?.by !== 'human' || ticket.ended.outcome !== 'stopped' || load.state !== 'ended' ||
      load.endedReason !== undefined || !load.endedAt || load.endedAt !== ticket.ended.at) return
  } else if (ticket.ended || load.state !== 'running' && !(load.state === 'ended' && load.endedReason === 'retried')) return
  const group = store.cluster.groups.get(ticket.cluster.taskGroupId)
  const grant = group?.grant_id && store.cluster.grants.get(group.grant_id)
  const execution = first.execution
  const binding = envelope.bindings?.find(b => b.step_id === ticket.cluster!.stepId)
  if (!group || group.deleted_at || !group.ticket_ids.includes(ticket.id) || !execution || !execution.visibility ||
    !second.execution || digest(execution) !== digest(second.execution) || execution.plan_id !== group.plan_id ||
    execution.grant_id !== group.grant_id || group.envelope_id !== envelope.id || execution.envelope_id !== envelope.id ||
    envelope.task_group_id !== group.id || envelope.plan_hash !== ticket.cluster.planHash ||
    !binding || digest(binding.configuration) !== first.configuration_hash ||
    !grant || (mode === 'cancelled' ? !grant.revoked_at : grant.revoked_at) ||
    grant.task_group_id !== group.id || grant.envelope_hash !== envelope.hash ||
    grant.plan_hash !== envelope.plan_hash || store.cluster.plans.get(execution.plan_id)?.hash !== envelope.plan_hash) return
  if (mode === 'cancelled' && (group.stage !== 'cancelled' || group.paused || group.draining_assignments?.length ||
    group.id !== ticket.cluster.taskGroupId || grant.id !== group.grant_id ||
    !store.cluster.approvals.list(group.id).some(a => a.id === grant.approval_id && a.actor === group.owner &&
      a.task_group_id === group.id && a.stage === 'execution' && a.decision === 'approve' && a.target_hash === envelope.hash))) return
  const original = store.get<NativeRecovery>('native-recovery:' + source.id)
  const failed = store.get<NativeRecovery>('native-recovery:' + load.id)
  const empty = { readonly: 0, local: 0, unknown: 0, pending: 0, verified_files: 0 }
  if (original?.submission !== 'accepted' || !original.audit?.local || !failed) return
  // A positive host receipt is only for the second, pre-adapter handoff.
  // Neither the old empty audit nor this receipt resolves the first turn.
  const unsent = mode === 'cancelled' && failed.submission === 'not_sent'
  const expected = unsent
    ? { error_class: 'unknown', submission: 'not_sent', tool_records_complete: true, side_effects: 'none', audit: empty }
    : { error_class: 'unknown', tool_records_complete: false, side_effects: 'external_or_unknown', audit: empty }
  if (digest(failed) !== digest(expected)) return
  const policy = binding.native_delegation
  if (policy && (!unsent || policy.enabled !== false || policy.max_children !== 0)) return
  if (mode === 'cancelled') {
    const granted = grant.native_delegation?.find(b => b.step_id === binding.step_id)?.policy
    if (digest(granted ?? null) !== digest(policy ?? null)) return
    const children = unsettledAssignments(store)
    if (children.has(source.id) || children.has(load.id)) return
  }

  // Ignore unrelated progress broadcasts, never late runtime events. Select
  // pause/resume by sequence, not by the task's current display version.
  const events = store.db.prepare(`SELECT seq,
    json_remove(value,'$.data.item.command','$.data.item.aggregatedOutput','$.data.item.changes',
      '$.data.item.commandActions','$.data.text','$.data.chat_replies') AS value
    FROM cluster_event WHERE group_id=? AND
    (value ->> '$.type' IN ('execution.paused','execution.resuming') OR
     (? AND value ->> '$.type' IN ('task.cancelling','task.cancelled')) OR
     (value ->> '$.data.assignment_id' IN (?,?) AND
      value ->> '$.type' NOT LIKE 'orchestrator.%' AND
      NOT (value ->> '$.type'='collaboration.progress' AND value ->> '$.data.role' IS 'orchestrator')))
    ORDER BY seq`).all(group.id, Number(mode === 'cancelled'), source.id, load.id)
    .map(row => ({ ...JSON.parse(String(row.value)), seq: Number(row.seq) } as ClusterEvent))
  const prior = events.filter(e => e.data.assignment_id === source.id)
  const current = events.filter(e => e.data.assignment_id === load.id)
  if ([...prior, ...current].some(e => e.task_group_id !== group.id || e.data.ticket_id !== ticket.id ||
    e.data.step_id !== undefined && e.data.step_id !== ticket.cluster!.stepId)) return
  const chain = prior.filter(e => !['collaboration.progress', 'native.item/started', 'native.item/completed'].includes(e.type))
  if (chain.map(e => e.type).join() !== ['file.write_acquired', 'collaboration.command', 'native.session.permissions',
    'collaboration.started', 'native.session.started', 'native.session.turn', 'native.session.released',
    'native.recovery', 'execution.diagnostic'].join() ||
    current.map(e => e.type).join() !== ['file.write_acquired', 'native.recovery', 'execution.diagnostic', 'collaboration.reply'].join()) return
  const start = chain[4]!, turn = chain[5]!, release = chain[6]!, stop = chain[7]!
  const lock = current[0]!, diagnosis = current[2]!, reply = current[3]!.data
  const transitions = events.filter(e => e.seq > turn.seq && e.seq < lock.seq &&
    (e.type === 'execution.paused' || e.type === 'execution.resuming'))
  const [pause, resume] = transitions
  if (transitions.length !== 2 || pause?.type !== 'execution.paused' || resume?.type !== 'execution.resuming' ||
    pause.seq >= release.seq || resume.seq <= chain[8]!.seq ||
    (pause.version_impact || resume.version_impact) &&
      !(unsent && pause.version_impact === 'execution' && resume.version_impact === 'execution') ||
    chain[3]!.data.host_receipt !== true || chain[3]!.data.attempt !== 1 || chain[3]!.data.thread_id !== first.thread_id ||
    chain[3]!.data.agent_id !== binding.configuration.agent.id || reply.agent_id !== binding.configuration.agent.id ||
    typeof start.data.process_instance !== 'string' || !start.data.process_instance.trim() ||
    [start, turn, release].some(e => e.data.thread_id !== first.thread_id || e.data.process_instance !== start.data.process_instance) ||
    start.data.session_action !== 'new' || turn.data.turn_id !== first.turn_id ||
    release.data.exit_confirmed !== true || release.data.runtime !== first.runtime ||
    prior.some(e => e.type.startsWith('native.item/') && (e.seq <= turn.seq || e.seq >= release.seq ||
      e.data.threadId !== first.thread_id || e.data.turnId !== first.turn_id)) ||
    chain[8]!.data.phase !== 'runtime' || chain[8]!.data.code !== 'runtime_failed' ||
    reply.host_receipt !== true || reply.attempt !== 2 || reply.state !== 'blocked' || reply.resumption !== 'unconfirmed' ||
    reply.thread_id !== undefined || reply.turn_id !== undefined) return
  const matches = (e: ClusterEvent, assignment_id: string, expected: object) =>
    digest(e.data) === digest({ ticket_id: ticket.id, assignment_id, ...expected })
  if (!matches(stop, source.id, original) || !matches(current[1]!, load.id, failed) ||
    !matches(diagnosis, load.id, second.diagnostic)) return
  const history = { thread: first.thread_id, source_id: source.id, lock: chain[0]!.seq, stopped: stop.at,
    evidence: digest([execution, first.configuration_hash,
      source.input_snapshot, source.input_artifact_ids, chain, transitions, current]) }
  if (mode === 'resume') return { history }

  // Stopping a task can itself mark a running process interrupted. Require
  // both the earlier pre-adapter failure and a later clean cancellation.
  if (pause.task_group_id !== group.id || resume.task_group_id !== group.id || resume.data.dispatch === false) return
  const [stopping, stopped, extra] = events.filter(e => e.seq > current[3]!.seq &&
    ['task.cancelling', 'task.cancelled', 'execution.paused', 'execution.resuming'].includes(e.type))
  if (extra || stopping?.type !== 'task.cancelling' || stopped?.type !== 'task.cancelled' ||
    stopping.task_group_id !== group.id || stopped.task_group_id !== group.id ||
    stopping.version + 1 !== stopped.version || stopped.version > group.version ||
    stopped.data.interrupted !== undefined || !grant.revoked_at || !load.endedAt) return
  const times = [current[3]!.at, grant.revoked_at, load.endedAt, stopping.at, stopped.at].map(Date.parse)
  if (times.some((time, i) => !Number.isFinite(time) || i > 0 && time < times[i - 1]!)) return
  const { pending, unknown, local } = original.audit
  if (![pending, unknown, local].every(n => Number.isSafeInteger(n) && n >= 0)) return
  return { cancellation: { pending, unknown, evidence: digest([history.evidence, group.owner, envelope.hash,
    grant.approval_id, grant.revoked_at, ticket.ended, stopping, stopped]) } }
}
