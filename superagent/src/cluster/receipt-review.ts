/** Independent replay of the host journal. A legacy gap can authorize a new
 * observation of the same handoff, never a pass or a retry of a native call. */
import { randomUUID } from 'node:crypto'
import type { Repositories } from '../core/ports.ts'
import type { ClusterEvent, TaskGroup } from './model.ts'
import type { EvidenceReview, TaskDeliveryState, VerificationReceipt } from './delivery-model.ts'
import { currentEvidence, executionPlan } from './continuity.ts'
import { executionBoundary } from './plan-revision.ts'
import { digest } from './engine.ts'
import { recordedInputs } from './delivery.ts'
import { observeTools } from '../executor/tool-audit.ts'
import { isAutoReview } from '../executor/adapters/codex-tools.ts'

const relevant = (e: ClusterEvent) => e.type.startsWith('native.') || e.type === 'verification.changes' || e.type === 'delivery.recorded'

/** Original event rows are append-only. A late result invalidates the earlier review. */
export function stillReviewed(repo: Repositories, group: TaskGroup, review: EvidenceReview) {
  let cursor = review.through_seq
  for (;;) {
    const events = repo.cluster!.events.list(cursor, group.id, 128)
    if (events.some(e => relevant(e) && e.data.assignment_id === review.assignment_id)) return false
    if (events.length < 128) return true
    cursor = events.at(-1)!.seq
  }
}

export function reviewedHandoff(state: TaskDeliveryState, group: TaskGroup, r: VerificationReceipt) {
  const review = state.evidence_reviews?.findLast(row => row.receipt_id === r.id)
  return review?.outcome === 'supplement' && review.ticket_id === r.ticket_id &&
    review.assignment_id === r.assignment_id && review.plan_id === group.plan_id &&
    r.review_reason && review.receipt_digest === digest(r) ? review : undefined
}

export function reviewReceipts(repo: Repositories, group: TaskGroup, state: TaskDeliveryState, at: string) {
  const records = repo.cluster!, plan = records.plans.get(group.plan_id!)!
  const pending = (state.receipts ?? []).filter(r => r.review_reason)
  const journal = new Map(pending.map(r => [r.assignment_id, [] as ClusterEvent[]]))
  let cursor = 0
  while (journal.size) {
    const page = records.events.list(cursor, group.id, 256)
    if (!page.length) break
    for (const e of page) if (e.task_group_id === group.id && typeof e.data.assignment_id === 'string' &&
      relevant(e))
      journal.get(e.data.assignment_id)?.push(e)
    cursor = page.at(-1)!.seq
  }
  const reviews: EvidenceReview[] = []
  for (const r of pending) {
    const events = journal.get(r.assignment_id)!
    const review: EvidenceReview = { id: randomUUID(), at, ticket_id: r.ticket_id, assignment_id: r.assignment_id,
      receipt_id: r.id, receipt_digest: digest(r), plan_id: plan.id, through_seq: cursor, event_digest: digest(events),
      outcome: 'blocked', commands: 0, file_changes: 0, reason: '执行、授权或交接记录不完整，保留待复核。' }
    const t = repo.tickets.get(r.ticket_id), a = t?.assignments.find(a => a.id === r.assignment_id)
    const native = a?.native, execution = native?.execution
    const origin = t && a && executionPlan(records, t, a)
    const scope = execution && records.envelopes.get(execution.envelope_id)
    const grant = execution && records.grants.get(execution.grant_id)
    const config = scope?.bindings?.find(b => b.step_id === t?.cluster?.stepId)?.configuration
    const frozen = a && recordedInputs(repo, group, state.artifacts, a)
    const current = currentEvidence(group, plan.hash, r)
    function replay() {
      const audits = events.filter(e => e.type === 'native.tool_audit')
      const audit = audits[0]?.data
      if (r.review_cause === 'denied' || audits.some(e => e.data.denied)) {
        review.reason = '原审批已拒绝，保留原报告，不得重放。'
        return
      }
      // Before structured audits, the strict lifetime and tool journal below is the only proof.
      // A later approval receipt can close a matching gap, never a timeout, denial or tool gap.
      if (r.review_cause && (r.review_cause !== 'approval_unconfirmed' || !audit) ||
          audit && (audits.length !== 1 || audit.thread_id !== native?.thread_id || audit.turn_id !== native?.turn_id ||
            audit.denied !== false || !Array.isArray(audit.issues) || !audit.issues.length ||
            audit.issues.some(i => i?.code !== 'review_missing_end' || !i.review_id ||
              !events.some(e => e.type === 'native.item/autoApprovalReview/completed' &&
                e.data.reviewId === i.review_id && e.data.turnId === i.turn_id && e.data.targetItemId === i.item_id)))) {
        review.reason = '需核查本轮审计异常与操作影响，禁止重放未决操作。'
        return
      }
      if (!t?.cluster || t.cluster.taskGroupId !== group.id || t.cluster.planHash !== r.plan_hash || t.cluster.supplement ||
        t.ended?.outcome !== 'completed' || t.assignments.at(-1)?.id !== r.assignment_id || !a || a.state !== 'ended' ||
        !origin || !scope || !grant || grant.envelope_hash !== scope.hash || !config || config.agent.role !== 'verifier' ||
        !a.startedAt || !a.endedAt || grant.created_at > a.startedAt || a.startedAt > r.created_at || r.created_at > a.endedAt ||
        grant.revoked_at && grant.revoked_at <= a.endedAt || digest(executionBoundary(grant.scope)) !== digest(executionBoundary(scope)) ||
        config.agent.id !== r.agent_id || digest(config) !== native?.configuration_hash ||
        !records.approvals.list(group.id).some(p => p.id === grant.approval_id && p.actor === group.owner &&
          p.at <= a.startedAt! && p.stage === 'execution' && p.decision === 'approve' && p.target_hash === scope.hash) ||
        r.report_state !== 'ready' || !r.raw_report?.delivery || a.report?.state !== 'ready' || a.report.summary !== r.raw_report.summary ||
        native.state !== 'completed' || native.exit_unknown || !native.turn_id || !native.thread_id ||
        native.requests?.length || !frozen?.length || r.inputs.length !== frozen.length ||
        frozen.some((f, i) => f.agent_id === r.agent_id || f.id !== r.inputs[i]?.artifact_id ||
          f.sha256 !== r.inputs[i]?.sha256 || f.revision !== r.inputs[i]?.revision || f.plan_hash !== r.inputs[i]?.plan_hash ||
          f.ticket_id !== r.inputs[i]?.ticket_id || f.assignment_id !== r.inputs[i]?.assignment_id)) return
      review.reason = '工具、审批或进程终态缺失或异常，禁止自动重放。'
      if (events.some(e => e.data.ticket_id !== t.id) || events.filter(e => e.type === 'delivery.recorded').length !== 1) return
      const turns = events.filter(e => e.type === 'native.session.turn')
      const starts = events.filter(e => e.type === 'native.session.started')
      const perms = events.filter(e => e.type === 'native.session.permissions')
      const exits = events.filter(e => e.type === 'native.session.released')
      if (native.runtime !== 'codex_app_server' || turns.at(-1)?.data.turn_id !== native.turn_id ||
        new Set(turns.map(e => e.data.turn_id)).size !== turns.length ||
        [starts, perms, exits].some(rows => rows.length !== turns.length)) return
      for (const [i, turn] of turns.entries()) {
        const start = starts[i]!, permission = perms[i]!, exit = exits[i]!
        if (permission.data.mode !== 'auto' || permission.data.reviewer !== 'auto_review' ||
          !(permission.seq < start.seq && start.seq < turn.seq && turn.seq < exit.seq && exit.data.exit_confirmed === true) ||
          i && exits[i - 1]!.seq >= permission.seq || !turn.data.turn_id || !turn.data.process_instance ||
          [start, turn, exit].some(e => e.data.thread_id !== native.thread_id ||
            e.data.process_instance !== turn.data.process_instance || e.at < a.startedAt! || e.at > a.endedAt!)) return
      }
      const tools = observeTools()
      let turn: unknown
      for (const e of events) {
        if (e.type === 'native.tool_audit') continue
        const method = e.type.slice('native.'.length)
        if (isAutoReview(method)) {
          if (e.data.threadId !== native.thread_id || !turns.some(t => t.data.turn_id === e.data.turnId)) return
          tools.event(method, e.data)
          continue
        }
        if (e.type === 'verification.changes') {
          if (e.data.partial !== false || !Array.isArray(e.data.review) || e.data.review.length) {
            review.reason = '观察不完整或被测文件有变化，须先核查输入与影响。'
            return
          }
          continue
        }
        if (e.type === 'native.session.turn') turn = e.data.turn_id
        if (e.type === 'native.session.released') turn = undefined
        if (e.type.startsWith('native.') && !['native.session.permissions', 'native.session.started', 'native.session.turn',
          'native.session.released', 'native.session.paused', 'native.revision_session', 'native.item/started', 'native.item/completed'].includes(e.type)) {
          review.reason = '存在单独审计或审批异常，须先核查其终态与影响。'
          return
        }
        if (e.type.startsWith('native.item/')) {
          // Codex can announce the user's message just before session.turn.
          const type = (e.data.item as { type?: string } | undefined)?.type
          if (type && ['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction'].includes(type)) continue
          if (!turn || e.data.threadId !== native.thread_id || e.data.turnId !== turn) return
          tools.event(e.type.slice('native.'.length), e.data)
          if (e.type !== 'native.item/completed') continue
          const item = e.data.item as Record<string, unknown> | undefined
          if (item?.type === 'commandExecution') {
            if (!['completed', 'failed'].includes(String(item.status)) || !Number.isInteger(item.exitCode) ||
              (item.status === 'completed') !== (item.exitCode === 0)) return
            review.commands++
          } else if (item?.type === 'fileChange') {
            if (item.status !== 'completed') return
            review.file_changes++
          } else return
        }
      }
      const result = tools.finish(scope, [])
      if (!result.complete || result.denied || !result.seen || !(review.commands + review.file_changes)) return
      if (!current) {
        review.outcome = 'historical'
        review.reason = '旧版交接已归档，保留失败与实测记录，不转移通过结论。'
        return
      }
      if (state.incidents?.some(i => i.assignment_id === r.assignment_id && i.kind === 'unresolved')) {
        review.reason = '文件变化来源或影响仍未核实，不能采信该回执。'
        return
      }
      review.outcome = 'supplement'
      review.reason = (audit ? '自动审批与对应工具终态已重新核对。' : '工具起止与执行终态已核对。旧版未保存自动审批裁定。') +
        '原结论不采信，仅允许独立补核对应交接与场景。'
    }
    replay()
    const old = state.evidence_reviews?.findLast(row => row.receipt_id === r.id)
    if (old?.event_digest === review.event_digest && old.plan_id === review.plan_id &&
      old.receipt_digest === review.receipt_digest && old.outcome === review.outcome && old.reason === review.reason) continue
    reviews.push(review)
    ;(state.evidence_reviews ??= []).push(review)
  }
  return reviews
}
