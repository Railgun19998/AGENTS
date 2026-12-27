/** A recovery meeting borrows pending notices. It never owns an execution grant. */
import type { Store } from '../app/store.ts'
import type { EffectPayloads, Effects } from '../app/effects.ts'
import { pendingMeetingInput, recoveryReviewKind, type Meeting, type MeetingView } from './meetings.ts'
import { redactText } from './redaction.ts'
import type { ClusterEvent, NativeRecovery, TaskGroup } from './model.ts'
import { ClusterError } from './model.ts'
import { currentTicket } from './continuity.ts'
import { executionBoundary } from './plan-revision.ts'
import { stalled, upstream } from './branch-scheduling.ts'
import { digest } from './engine.ts'

type Notice = EffectPayloads['communication']
type ResultNotice = Extract<Notice, { ticketId: string }>
type Item = NonNullable<Meeting['recovery_items']>[number]
type Review = { group: TaskGroup; items: Item[] } | { reason: string }
type ReviewNotice = NonNullable<ResultNotice['review']>

function noticeKey(room: Meeting, failure: boolean) {
  return (failure ? 'review-failure:' : 'review:') + room.id
}

// Use only public statements and evidence locators. Drafts, raw tool responses
// and native events do not belong in the controller's execution context.
export function reviewContext(room: Meeting, secrets: string[]) {
  const kind = recoveryReviewKind(room)
  if (kind === 'failure') return { planner_failure: { meeting_id: room.id, speaker: room.speaker,
    error_kind: room.error_kind, message: redactText(room.error ?? '会议发言未完成。', { secrets, maxLength: 640 }) } }
  const excerpt = (text: string) => redactText(text, { secrets, maxLength: 1600 })
  const entries = room.entries.slice(Math.max(1, room.entries.length - 12))
  return { planner_conclusion: redactText(room.entries.at(-1)!.text, { secrets, maxLength: 16000 }),
    planner_review: { kind, meeting_id: room.id, end_reason: room.end_reason,
      entries: entries.map(({ author, text, review }) => ({ author, text: excerpt(text), review })),
      unresolved: (room.unresolved ?? []).slice(-12).map(excerpt),
      evidence: room.evidence ?? [] } }
}

function ordinary(p: Notice): p is ResultNotice {
  return 'ticketId' in p && !p.requestId && !p.review && !p.decisionVersion
}

/** Bind a recovery discussion to the blocked attempts and recheck its scope before resumption. */
export class RecoveryReviews {
  constructor(private readonly store: Store, private readonly effects: Effects,
    private readonly audit: (assignment: string) => NativeRecovery | undefined) {}

  // A budget stop with a queued opinion still owns the covered notices. A
  // runtime fault only notifies the controller and releases the original rows.
  private holding(ticketId: string, assignmentId: string, except?: string) {
    return !!this.store.db.prepare(`SELECT 1 FROM effect e JOIN kv m ON m.key='meeting:' ||
      CASE e.kind WHEN 'meeting' THEN e.key ELSE e.value ->> '$.review.meetingId' END
      JOIN json_each(m.value, '$.recovery_items') i
      WHERE e.kind IN ('meeting','communication') AND m.value ->> '$.isolated'=1 AND m.key<>?
        AND ((e.kind='meeting' AND m.value ->> '$.state'='discussing' AND m.value ->> '$.conclusion_version' IS NULL)
          OR (e.kind='communication' AND e.value ->> '$.review.failureVersion' IS NULL
            AND (m.value ->> '$.state' IN ('ready','idle') OR (m.value ->> '$.state'='paused'
              AND m.value ->> '$.end_reason' IN ('budget_exhausted','repeated')))))
        AND i.value ->> '$.ticket_id'=? AND i.value ->> '$.assignment_id'=? LIMIT 1`)
      .get('meeting:' + (except ?? ''), ticketId, assignmentId)
  }

  deferred(payload: Notice) {
    return ordinary(payload) && this.holding(payload.ticketId, payload.assignmentId)
  }

  /** Called inside the transaction saving either the first note or a failed turn. */
  enqueue(room: Meeting) {
    const kind = recoveryReviewKind(room)
    if (!kind || (kind !== 'failure' && room.conclusion_version !== 1) || pendingMeetingInput(this.store, room.id)) return
    const source = this.check(room)
    if ('reason' in source) {
      if (kind === 'failure') return
      throw new ClusterError(409, 'meeting_review_invalid', '会议复核条件失效。' + source.reason)
    }
    const first = source.items[0]!
    this.effects.enqueue('communication', noticeKey(room, kind === 'failure'), {
      ticketId: first.ticket_id, assignmentId: first.assignment_id,
      review: { meetingId: room.id, taskVersion: source.group.version, conclusion: room.conclusion_version ?? 0,
        ...(kind === 'failure' && { failureVersion: room.version }) },
    })
  }

  /** Independently revalidate before reading the opinion and before committing any action. */
  opinion(group: TaskGroup, ticket: string, assignment: string, review: ReviewNotice) {
    const room = this.store.get<Meeting>('meeting:' + review.meetingId)
    if (!room || room.task_id !== group.id || room.owner !== group.owner || room.project_id !== group.project_id) return
    const kind = recoveryReviewKind(room)
    if (!kind || pendingMeetingInput(this.store, room.id)) return
    if (kind === 'failure') {
      if (review.failureVersion !== room.version || review.conclusion !== 0) return
    } else if (review.failureVersion !== undefined || review.conclusion !== 1 || room.conclusion_version !== 1 ||
      room.return_result?.mode !== 'auto' || room.return_result.status !== 'sent' ||
      room.returned_entry_index !== room.entries.length - 1) return
    const source = this.check(room)
    if ('reason' in source || source.items[0]?.ticket_id !== ticket || source.items[0].assignment_id !== assignment) return
    return { room, kind, items: source.items }
  }

  status(room: Meeting): MeetingView['recovery_review'] {
    const kind = recoveryReviewKind(room)
    if (!room.task_id || !kind || (kind !== 'failure' &&
      (room.conclusion_version !== 1 || room.returned_entry_index !== room.entries.length - 1))) return
    const failure = kind === 'failure'
    const result = this.store.db.prepare(`SELECT value ->> '$.type' type, value ->> '$.data.action' action
      FROM cluster_event WHERE group_id=? AND value ->> '$.type' IN ('orchestrator.message','orchestrator.review_failure_report','orchestrator.notice_failed')
      AND value ->> ?=? AND (? IS NULL OR value ->> '$.data.review_failure_version'=?)
      ORDER BY seq DESC LIMIT 1`).get(room.task_id,
      failure ? '$.data.review_failure_id' : '$.data.review_meeting_id', room.id,
      failure ? room.version : null, failure ? room.version : null)
    if (result) return { kind, state: result.type === 'orchestrator.notice_failed' ? 'failed' : 'decided',
      ...(typeof result.action === 'string' && { action: result.action }) }
    const key = noticeKey(room, failure)
    return { kind, state: this.effects.running('communication', key) ? 'processing'
      : this.effects.pending('communication', key) ? 'queued' : 'invalid' }
  }

  resolved(groupId: string) {
    const rows = this.store.db.prepare(`SELECT a.value FROM cluster_event c, json_each(c.value, '$.data.reviewed_assignments') a
      WHERE c.group_id=? AND c.value ->> '$.type'='orchestrator.message'`).all(groupId)
    return new Set(rows.map(row => String(row.value)))
  }

  private notices(group: TaskGroup) {
    return this.store.db.prepare(`SELECT key,value FROM effect WHERE kind='communication' AND value ->> '$.ticketId'
      IN (SELECT id FROM ticket WHERE value ->> '$.cluster.taskGroupId'=?) ORDER BY seq`).all(group.id).flatMap(row => {
      const payload = JSON.parse(String(row.value)) as Notice
      return ordinary(payload) ? [{ key: String(row.key), ...payload }] : []
    })
  }

  candidates(group: TaskGroup, source: string) {
    if (group.pending_revision || ['queued', 'running'].includes(group.planning?.state ?? '')) return []
    const plan = this.store.cluster.plans.get(group.plan_id!)!
    const pending = this.notices(group), resolved = this.resolved(group.id)
    return (group.blocked_items ?? []).flatMap(b => {
      if (b.kind !== 'worker' || !b.assignment_id || this.holding(b.ticket_id, b.assignment_id) || resolved.has(b.assignment_id) ||
        (source !== b.ticket_id && !pending.some(p => p.ticketId === b.ticket_id && p.assignmentId === b.assignment_id))) return []
      const ticket = this.store.tickets.get(b.ticket_id)
      if (!currentTicket(group, plan.hash, ticket) || !stalled(ticket) || ticket.assignments.at(-1)?.id !== b.assignment_id) return []
      return [{ ticket_id: b.ticket_id, assignment_id: b.assignment_id, step_id: b.step_id,
        title: plan.steps.find(step => step.id === b.step_id)?.title ?? ticket.title }]
    })
  }

  select(group: TaskGroup, source: string, offered: Item[], ids: string[] = [source]) {
    const candidates = this.candidates(group, source)
    if (!ids.includes(source) || new Set(ids).size !== ids.length || !ids.every(id => candidates.some(item =>
      item.ticket_id === id && offered.some(old => old.ticket_id === id && old.assignment_id === item.assignment_id))))
      throw new ClusterError(409, 'invalid_review_scope', '复核范围须包含当前工作项，且仅可选择本轮待处理的受阻工作项。')
    const items = [source, ...ids.filter(id => id !== source)].map(id => candidates.find(item => item.ticket_id === id)!)
    return { items, basis: this.snapshot(group, items).basis }
  }

  // Only the reviewed attempts, their inputs and dependent evidence belong in this
  // snapshot. A task-wide decisionBasis also includes replies and every other branch.
  private snapshot(group: TaskGroup, items: Item[]) {
    const records = this.store.cluster
    const plan = records.plans.get(group.plan_id!)!
    const delivery = records.deliveries.get(group.id)
    const steps = new Set(items.map(item => item.step_id))
    const inputs = new Set<string>()
    const tickets = new Set(items.map(item => item.ticket_id))
    for (const item of items) {
      const ticket = this.store.tickets.get(item.ticket_id)!
      const step = ticket.cluster?.supplement?.step ?? plan.steps.find(s => s.id === item.step_id)
      if (step) for (const id of upstream(plan, step)) steps.add(id)
      const attempt = ticket.assignments.at(-1)!
      for (const id of attempt.input_artifact_ids ?? []) inputs.add(id)
      for (const report of attempt.input_reports ?? []) tickets.add(report.ticket_id)
    }
    const attempts = group.ticket_ids.flatMap(id => {
      const ticket = this.store.tickets.get(id)
      if (!ticket?.cluster || !tickets.has(id) && !steps.has(ticket.cluster.stepId)) return []
      tickets.add(id)
      const a = ticket.assignments.at(-1)
      const native = a?.native && { ...a.native, last_activity: undefined,
        requests: a.native.requests?.map(({ communication, ...request }) => request) }
      return [[id, ticket.cluster, ticket.ended, a && { ...a, idleAt: undefined, native }, a && this.audit(a.id),
        group.continuity?.[id], group.pending_inputs?.includes(id) ?? false]]
    })
    const relevant = (row: { ticket_id: string }) => tickets.has(row.ticket_id)
    const artifacts = delivery?.artifacts.filter(f => relevant(f) || inputs.has(f.id)) ?? []
    for (const f of artifacts) inputs.add(f.id)
    const basis = {
      authority: digest([plan, records.grants.get(group.grant_id!), records.envelopes.get(group.envelope_id!),
        group.mode, group.permission_mode, group.network_access]),
      evidence: digest([items, attempts, group.blocked_items?.filter(relevant), artifacts,
        delivery?.archived_artifact_ids?.filter(id => inputs.has(id)) ?? [], delivery?.checks.filter(c => relevant(c) || inputs.has(c.artifact_id)) ?? [],
        delivery?.scenarios?.filter(relevant) ?? [], delivery?.receipts?.filter(relevant) ?? [],
        delivery?.incidents?.filter(i => relevant(i) || !i.affected_ids?.length || i.affected_ids.some(id => inputs.has(id))) ?? []]),
    }
    return { basis, steps, tickets }
  }

  // Older hosts incremented the version on an ordinary result reply without
  // marking it. Accept only a matching host receipt, never model prose or an
  // arbitrary same-version progress entry.
  private legacyReply(task: TaskGroup, e: ClusterEvent) {
    const d = e.data
    if (e.type !== 'orchestrator.message' || d.action != null || d.request_id || d.source ||
      d.grant_id !== task.grant_id || d.plan_hash !== this.store.cluster.plans.get(task.plan_id!)?.hash ||
      typeof d.ticket_id !== 'string' || !task.ticket_ids.includes(d.ticket_id) || typeof d.assignment_id !== 'string' ||
      !d.thread_id || !d.turn_id || this.store.tickets.get(d.ticket_id)?.assignments.at(-1)?.id !== d.assignment_id) return false
    const receipt = this.store.memory.entries.find?.(task.id, 'communication-reply:' + d.assignment_id + ':0')
    return receipt?.actor === 'orchestrator' && receipt.kind === 'agent.reply' &&
      receipt.thread_id === d.thread_id && receipt.turn_id === d.turn_id
  }

  check(room: Meeting): Review {
    const records = this.store.cluster
    const task = room.task_id && records.groups.get(room.task_id)
    if (!room.isolated || !task || task.deleted_at || task.project_id !== room.project_id || task.owner !== room.owner)
      return { reason: '关联任务或项目已变化，请重新核对任务来源。' }
    const row = this.store.db.prepare(`SELECT seq,value FROM cluster_event WHERE group_id=?
      AND value ->> '$.type' IN ('orchestrator.message','orchestrator.review_rechecked')
      AND value ->> '$.data.recovery_meeting_id'=? ORDER BY seq DESC LIMIT 1`).get(task.id, room.id)
    if (!row) return { reason: '缺少原始邀请记录，请由总控重新确认复核范围。' }
    const { version, data, type } = JSON.parse(String(row.value))
    if (task.paused) return { reason: '任务已暂停，请先核对任务状态和执行授权。' }
    const plan = task.plan_id && records.plans.get(task.plan_id)
    if (!plan || plan.task_group_id !== task.id || task.plan_id !== data.plan_id || plan.hash !== data.plan_hash ||
      task.pending_revision || ['running', 'queued'].includes(task.planning?.state ?? ''))
      return { reason: '正式计划或修订状态已变化，请重新核对计划版本和工作项范围。' }
    const grant = task.grant_id && records.grants.get(task.grant_id)
    const envelope = task.envelope_id && records.envelopes.get(task.envelope_id)
    if (!grant || grant.revoked_at || grant.task_group_id !== task.id || grant.id !== data.grant_id || grant.plan_hash !== plan.hash ||
      !envelope || envelope.task_group_id !== task.id || envelope.plan_hash !== plan.hash || grant.envelope_hash !== envelope.hash ||
      digest(executionBoundary(envelope)) !== digest(executionBoundary(grant.scope)) ||
      !records.approvals.list(task.id).some(a => a.id === grant.approval_id && a.actor === task.owner &&
        a.stage === 'execution' && a.decision === 'approve' && a.target_hash === envelope.hash))
      return { reason: '执行授权已撤销或发生变化，请重新核对授权和执行范围。' }
    const project = records.projects.get(room.project_id)
    if (!project || project.deleted_at || project.owner !== task.owner || project.working_directory !== grant.scope.working_directory ||
      digest(project.environment ?? { kind: 'local' }) !== digest(grant.scope.environment ?? { kind: 'local' }))
      return { reason: '项目目录或运行环境已变化，请核对原授权绑定的目录和环境。' }
    const legacy = !data.review_basis && !data.covered_items && !room.recovery_items
    if (typeof data.ticket_id !== 'string' || typeof data.assignment_id !== 'string' ||
      (type === 'orchestrator.message' && data.action !== 'invite_planner') ||
      (!legacy && (!data.review_basis || !room.recovery_items || digest(data.covered_items ?? []) !== digest(room.recovery_items))))
      return { reason: '邀请范围和原记录不一致，请重新核对复核对象。' }
    const stepId = this.store.tickets.get(data.ticket_id)?.cluster?.stepId
    const items: Item[] = room.recovery_items ?? [{ ticket_id: data.ticket_id, assignment_id: data.assignment_id,
      step_id: stepId ?? '', title: plan.steps.find(s => s.id === stepId)?.title ?? room.title }]
    if (!items[0] || items[0].ticket_id !== data.ticket_id || items[0].assignment_id !== data.assignment_id)
      return { reason: '复核来源工作项不匹配，请核对邀请范围。' }
    const resolved = this.resolved(task.id)
    for (const item of items) {
      const ticket = this.store.tickets.get(item.ticket_id)
      if (!currentTicket(task, plan.hash, ticket) || !stalled(ticket) || ticket.cluster.stepId !== item.step_id ||
        ticket.assignments.at(-1)?.id !== item.assignment_id || !task.blocked_items?.some(b => b.kind === 'worker' &&
          b.ticket_id === ticket.id && b.assignment_id === item.assignment_id))
        return { reason: '原工作项「' + item.title + '」已重新派工或阻塞状态已变化，请核对最新一轮回执。' }
      if (this.holding(item.ticket_id, item.assignment_id, room.id) || resolved.has(item.assignment_id))
        return { reason: '工作项已交由其他会议复核或已处理，请核对最新结论。' }
    }
    if (!['waiting_input', 'verifying'].includes(task.stage))
      return { reason: '任务阶段已变化，请重新核对当前阻塞状态。' }
    const { basis, steps, tickets } = this.snapshot(task, items)
    if (data.review_basis && basis.authority !== data.review_basis.authority)
      return { reason: '计划、授权或执行范围发生变化，请按最新授权重新核对。' }
    if (data.review_basis && basis.evidence !== data.review_basis.evidence)
      return { reason: '复核依据已变化，请重新核对工作项报告、输入文件、操作回执及副作用。' }
    const changes = this.store.db.prepare(`SELECT value FROM cluster_event WHERE group_id=? AND seq>?
      AND (value ->> '$.version_impact' IS NOT NULL OR (? AND value ->> '$.type'='orchestrator.message'
        AND value ->> '$.data.action' IS NULL AND value ->> '$.version'>?)) ORDER BY seq`).all(task.id, row.seq!, Number(legacy), version)
    let expected = version
    for (const change of changes) {
      const e: ClusterEvent = JSON.parse(String(change.value))
      if (e.version !== ++expected) return { reason: unknownVersion }
      if (legacy && !e.version_impact) {
        if (this.legacyReply(task, e)) continue
        return { reason: '任务版本 ' + e.version + ' 的旧总控回执不完整，请核对当次派工和原始汇报。' }
      }
      if (e.version_impact === 'display') continue
      if (e.version_impact === 'schedule' && e.type === 'execution.scheduled' &&
        Array.isArray(e.data.ready) && !e.data.ready.some(id => steps.has(id))) continue
      const ids = e.data.ticketIds ?? [e.data.ticket_id]
      if (e.version_impact === 'work_item' && Array.isArray(ids) && ids.length &&
        ids.every(id => task.ticket_ids.includes(id) && !tickets.has(id))) continue
      return { reason: '执行状态或相关工作项发生变化，请重新核对第 ' + e.version + ' 版的派工、依赖和审批记录。' }
    }
    return expected === task.version ? { group: task, items } : { reason: unknownVersion }
  }

  // A successful manual continuation upgrades only the original attempt. Pin
  // its freshly verified basis in the same transaction as the next meeting turn.
  bindLegacy(room: Meeting) {
    if (!room.isolated || room.state !== 'discussing' || room.recovery_items || room.conclusion_version || room.version <= 1) return
    const source = this.check(room)
    if ('reason' in source) throw new ClusterError(409, 'meeting_review_invalid', source.reason)
    const { group, items } = source
    room.recovery_items = items
    this.store.cluster.events.add({ type: 'orchestrator.review_rechecked', task_group_id: group.id, version: group.version,
      at: new Date().toISOString(), data: { recovery_meeting_id: room.id, ticket_id: items[0]!.ticket_id,
        assignment_id: items[0]!.assignment_id, plan_id: group.plan_id, grant_id: group.grant_id,
        plan_hash: this.store.cluster.plans.get(group.plan_id!)!.hash, covered_items: items, review_basis: this.snapshot(group, items).basis } })
  }

  /** Called in the transaction writing the one master reply. Keep original
   * reports and the invitation audit. Remove only their exact outbox entries. */
  settle(group: TaskGroup, items: Item[]) {
    for (const p of this.notices(group)) if (items.some(i => i.ticket_id === p.ticketId && i.assignment_id === p.assignmentId))
      this.effects.cancel('communication', p.key)
  }
}

const unknownVersion = '任务版本变化缺少可核实的事件，请重新核对计划、派工和执行授权。'
