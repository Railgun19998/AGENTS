/** Read-only plan projections. Never call delivery.refresh(), schedule, or replay an old event here. */
import type { Store } from '../app/store.ts'
import type { Ticket } from '../core/model.ts'
import { ClusterError, type ExecutionEnvelope, type PlanRevision, type TaskGroup, type TaskGroupDetail } from './model.ts'
import { redactValue } from './redaction.ts'
import { currentEvidence, executionPlan } from './continuity.ts'

export interface PlanProgress {
  total: number
  done: number
  uncertain: boolean
  phase?: { title: string; total: number; done: number }
}

/** Project only the ticket fields needed in the task list. Do not deserialize every attempt and tool request. */
function progressItems(store: Store, task: TaskGroup, plan: PlanRevision) {
  if (!task.ticket_ids.length) return []
  return store.db.prepare(`SELECT id, value ->> '$.cluster.stepId' step, value ->> '$.cluster.planHash' hash,
    value -> '$.cluster.supplement' IS NOT NULL supplement, value ->> '$.ended.outcome' outcome,
    json_array_length(value,'$.assignments') attempts FROM ticket
    WHERE id IN (SELECT value FROM json_each(?)) AND value ->> '$.cluster.taskGroupId'=?`)
    .all(JSON.stringify(task.ticket_ids), task.id).flatMap(row => {
      const id = String(row.id)
      if (!currentEvidence(task, plan.hash, { ticket_id: id, plan_hash: String(row.hash) }) ||
        row.hash !== plan.hash && task.continuity?.[id]?.step_id !== row.step) return []
      return [{ id, step_id: String(row.step), supplement: !!row.supplement, outcome: row.outcome, attempts: Number(row.attempts) }]
    })
}

/** Only a ticket bound to the current step is work. Attempts, superseded tickets and supplements never add steps. */
export function planProgress(store: Store, task: TaskGroup, plan = task.plan_id ? store.cluster.plans.get(task.plan_id) : undefined,
  work?: TaskGroupDetail['work_items']): PlanProgress | undefined {
  if (!plan || plan.task_group_id !== task.id) return
  const items = work ?? progressItems(store, task, plan)
  const done = new Set<string>(), active = new Set<string>(), ids = new Set(plan.steps.map(s => s.id))
  let uncertain = items.length !== task.ticket_ids.length || plan.revision > 1 && !plan.changes
  for (const s of ids) {
    const matches = items.filter(w => !w.supplement && w.step_id === s)
    if (matches.length > 1) { uncertain = true; continue }
    const item = matches[0]
    if (!item) continue
    if (item.outcome === 'completed' && !task.pending_inputs?.includes(item.id)) done.add(s)
    else if (item.attempts) active.add(s)
  }
  const current = plan.steps.find(s => active.has(s.id)) ?? plan.steps.find(s => !done.has(s.id)) ?? plan.steps.at(-1)
  const phase = current?.phase ? plan.steps.filter(s => s.phase === current.phase) : current ? [current] : []
  return { total: ids.size, done: done.size, uncertain, ...(current ? { phase: { title: current.phase || current.title,
    total: phase.length, done: phase.filter(s => done.has(s.id)).length } } : {}) }
}

function ownedTask(store: Store, id: string, owner: string) {
  const task = store.cluster.groups.get(id)
  if (!task || task.deleted_at) throw new ClusterError(404, 'task_not_found', '任务不存在或已删除。')
  if (task.owner !== owner) throw new ClusterError(403, 'not_owner', '只有任务所有者可以查看。')
  return task
}

/** Keep expiry and a subsequent explicit dismissal distinct in the event history. */
export function revisionEndStates(store: Pick<Store, 'db'>, id: string) {
  return new Map(store.db.prepare(`SELECT value ->> '$.data.plan_id' plan_id, value ->> '$.type' kind FROM cluster_event
    WHERE group_id=? AND value ->> '$.task_group_id'=? AND value ->> '$.type' IN ('revision.cancelled','revision.expired')
    ORDER BY seq`).all(id, id).map(row => [row.plan_id, row.kind]))
}

export function planIndex(store: Store, id: string, owner: string) {
  const task = ownedTask(store, id, owner)
  const approvals = store.cluster.approvals.list(id).filter(a => a.stage === 'plan')
  const end = revisionEndStates(store, id)
  const items = store.db.prepare(`SELECT id, value ->> '$.revision' revision, value ->> '$.hash' hash,
    value ->> '$.created_at' created_at, value ->> '$.previous_plan_id' previous_plan_id,
    json_array_length(value,'$.steps') total FROM cluster_plan WHERE group_id=? AND value ->> '$.task_group_id'=?
    ORDER BY revision DESC, rowid DESC`).all(id, id).map(row => ({
      id: String(row.id), revision: Number(row.revision), created_at: String(row.created_at), total: Number(row.total),
      previous_plan_id: row.previous_plan_id ? String(row.previous_plan_id) : undefined,
      current: row.id === task.plan_id, pending: row.id === task.pending_revision?.plan_id,
      cancelled: end.get(row.id) === 'revision.cancelled', expired: end.get(row.id) === 'revision.expired',
      decision: approvals.findLast(a => a.target_hash === row.hash)?.decision,
    }))
  return { items }
}

/** Match the actual execution envelope, not an arbitrary preview with the same plan hash. */
function envelopeFor(store: Store, task: TaskGroup, plan: PlanRevision, approvals: TaskGroupDetail['approvals']) {
  const bound = task.plan_id === plan.id ? task.envelope_id :
    task.pending_revision?.plan_id === plan.id ? task.pending_revision.envelope_id : undefined
  const snapshots = store.db.prepare(`SELECT value FROM cluster_envelope
    WHERE value ->> '$.task_group_id'=? AND value ->> '$.plan_hash'=? ORDER BY rowid DESC`)
    .all(task.id, plan.hash).map(row => JSON.parse(String(row.value)) as ExecutionEnvelope)
  return snapshots.find(e => e.id === bound) ??
    snapshots.find(e => approvals.some(a => a.stage === 'execution' && a.target_hash === e.hash && a.decision === 'approve')) ??
    (snapshots.length === 1 ? snapshots[0] : undefined)
}

export function planSnapshot(store: Store, id: string, owner: string, planId: string) {
  const task = ownedTask(store, id, owner)
  const plan = store.cluster.plans.get(planId)
  if (!plan || plan.task_group_id !== id) throw new ClusterError(404, 'plan_not_found', '该任务没有此版计划。')
  const approvals = store.cluster.approvals.list(id), envelope = envelopeFor(store, task, plan, approvals)
  const decisions = approvals.filter(a => a.stage === 'plan' && a.target_hash === plan.hash ||
    a.stage === 'execution' && a.target_hash === envelope?.hash)
  const applied = task.plan_id === plan.id || decisions.some(a => a.stage === 'execution' && a.decision === 'approve')
  const inherited = applied ? plan.inherited_tickets ?? {} : {}
  const activation = applied && plan.baseline ? store.db.prepare(`SELECT value ->> '$.at' at, value -> '$.data.activated' tickets
    FROM cluster_event WHERE group_id=? AND value ->> '$.type'='revision.applied' AND value ->> '$.data.hash'=?
    AND json_type(value,'$.data.activated')='array' ORDER BY rowid DESC LIMIT 1`).get(id, plan.hash) : undefined
  const activated = activation && { at: String(activation.at),
    tickets: JSON.parse(String(activation.tickets)) as NonNullable<PlanRevision['baseline']> }
  const state = store.cluster.deliveries.get(id)
  const revisions = new Map(store.db.prepare("SELECT value ->> '$.hash' hash, value ->> '$.revision' revision FROM cluster_plan WHERE group_id=? AND value ->> '$.task_group_id'=?")
    .all(id, id).map(row => [String(row.hash), Number(row.revision)]))
  const tickets = store.db.prepare(`SELECT value FROM ticket WHERE value ->> '$.cluster.taskGroupId'=? AND
    (value ->> '$.cluster.planHash'=? OR id IN (SELECT value FROM json_each(?))) ORDER BY rowid`)
    .all(id, plan.hash, JSON.stringify(Object.values(inherited))).flatMap(row => {
      const ticket = JSON.parse(String(row.value)) as Ticket, link = ticket.cluster!
      if (link.planHash !== plan.hash && inherited[link.stepId] !== ticket.id) return []
      // Never expose tool arguments, raw native requests, prompts or credentials via history.
      const attempts = ticket.assignments.map(a => ({
        id: a.id, created_at: a.createdAt, ended_at: a.endedAt, state: a.state, report: a.report?.summary,
        result: a.report?.state, rework: !!a.reworkFeedback, resume_source: a.resumeSourceId,
        ...(() => {
          const actual = executionPlan(store.cluster, ticket, a)
          return { plan_id: actual?.id, execution_revision: actual?.revision ?? null }
        })(),
        native: a.native && { runtime: a.native.runtime,
          state: a.native.state, resumption: a.native.resumption, thread_id: a.native.thread_id, turn_id: a.native.turn_id,
          switched: a.native.switched && { from: a.native.switched.from, at: a.native.switched.at } },
        artifacts: state?.artifacts.filter(f => f.ticket_id === ticket.id && f.assignment_id === a.id)
          .map(({ id, name, revision, sha256, replaces }) => ({ id, name, revision, sha256, replaces })),
        checks: state?.checks.filter(c => c.ticket_id === ticket.id && c.assignment_id === a.id),
        scenarios: state?.scenarios?.filter(s => s.ticket_id === ticket.id && s.assignment_id === a.id),
        inputs: state?.receipts?.find(r => r.ticket_id === ticket.id && r.assignment_id === a.id)?.inputs,
      }))
      return [{ id: ticket.id, step_id: link.stepId, plan_hash: link.planHash, ticket_revision: revisions.get(link.planHash) ?? null,
        inherited: inherited[link.stepId] === ticket.id, supplement: !!link.supplement,
        outcome: ticket.ended?.outcome, attempts }]
    })
  const manifests = [...state?.previous_manifests ?? [], ...(state?.manifest ? [state.manifest] : [])]
    .filter(m => m.plan_hash === plan.hash)
  // Project only display fields. A frozen execution binding may contain private role text and runtime settings.
  const scope = envelope && { ...envelope, bindings: envelope.bindings?.map(({ step_id, native_delegation, configuration: { agent, runtime } }) => ({
    step_id, native_delegation, configuration: {
      agent: { id: agent.id, name: agent.name, role: agent.role, version: agent.version, runtime: agent.runtime,
        model: agent.model, enabled: agent.enabled, reasoning_effort: agent.reasoning_effort, service_tier: agent.service_tier,
        description: '', agent_md: '', prompts: [], skills: [], skill_ids: agent.skill_ids },
      runtime: { version: runtime.version, model: runtime.model, path: '', api_key_env: '' },
    },
  })) }
  const view = { plan, envelope: scope, approvals: decisions, tickets, manifests, activated }
  return redactValue(view, { maxArrayItems: Number.MAX_SAFE_INTEGER, maxLength: Number.MAX_SAFE_INTEGER,
    omitKeys: ['native_output'] }) as typeof view
}
