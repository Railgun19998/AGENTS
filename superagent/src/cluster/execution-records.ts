/** The caller binds the task and acting member. A request cannot select a database, project or other task. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import type { Ticket } from '../core/model.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { actionTool, withTools } from './communication.ts'
import { extendHostEnvelope } from '../executor/adapters/host-envelope.ts'
import { currentTicket, executionPlan } from './continuity.ts'
import { revisionEndStates } from './plan-history.ts'
import { ClusterError, independentVerification, type ClusterEvent, type PlanRevision, type TaskGroup } from './model.ts'
import { redactValue } from './redaction.ts'
import { peerEvidence } from './peer-evidence.ts'
import { processEvidence } from './worker-process.ts'

const kind = z.enum(['attempts', 'sessions', 'peers', 'artifacts', 'inputs', 'rework', 'verification', 'plans'])
const criteria = z.object({
  action: z.literal('read_execution_records'),
  kind,
  step_id: z.string().min(1).max(100).optional(),
  ticket_id: z.string().min(1).max(100).optional(),
  revision: z.number().int().positive().optional(),
  artifact_id: z.string().min(1).max(100).optional(),
  detail: z.boolean().optional(),
  offset: z.number().int().nonnegative().optional(),
  text_offset: z.number().int().nonnegative().optional(),
}).strict()
const query = criteria.refine(q => !q.artifact_id || ['artifacts', 'inputs', 'verification'].includes(q.kind))
// Batch only the first page. Each kind has its own cursor and spends one of the same eight reads.
const action = criteria.extend({ kind: z.union([kind, z.array(kind).min(1).max(4)]) })
  .refine(q => !Array.isArray(q.kind) || !q.offset && !q.text_offset && new Set(q.kind).size === q.kind.length)
const readLimit = 8
const budgetError = { error: 'records_budget', message: '本轮查询超过预算，请根据现有证据说明无法确认的事项。' }
type Query = z.infer<typeof query>
type RecordStore = Pick<Store, 'db' | 'cluster'>
type Worker = { ticketId: string; assignmentId: string }
const description = '查询本任务执行记录。kind 可一次列至多4类，如 ["attempts","peers"]，本轮共8类次。按 step_id、ticket_id、revision 筛选，artifacts、inputs、verification 可按 artifact_id 追溯。detail=true 展开原文，按各自 next 单类续读。' +
  'peers 按问答发生版查，sessions 按实际执行版查，继承工单可只给 ticket_id。逐问以 peers 的 resumption=confirmed、原线程和新 turn_id 核实接续，original 单独不足。continued 为常驻复用，restored 为重新加载，证明退出后恢复还需旧实例退出记录。' +
  '同一 process_instance 共用退出回执，resident 表示空闲驻留待释放，active 仍在使用，只有 exit_confirmed=true 证明已退出。unknown 或缺证保留未验证，失败如实报告。'
const protocol = `按需用 ${action.shape.action.value}。${description}`
const denied = () => new ClusterError(403, 'execution_records_scope', '本次执行记录的查询权限已失效。')

function scope(store: RecordStore, id: string, owner: string) {
  const group = store.cluster.groups.get(id)
  if (!group || group.id !== id || group.deleted_at || group.owner !== owner) throw denied()
  const project = group.project_id && store.cluster.projects.get(group.project_id)
  if (group.project_id && (!project || project.deleted_at || project.owner !== owner)) throw denied()
  return group
}

// A new meeting can establish a memory boundary inside an existing task. Only its own revision chain survives.
function plansFor(store: RecordStore, group: TaskGroup, verifier: boolean) {
  const plans = store.db.prepare("SELECT value FROM cluster_plan WHERE group_id=? AND value ->> '$.task_group_id'=? ORDER BY rowid")
    .all(group.id, group.id).map(row => JSON.parse(String(row.value)) as PlanRevision)
  if (!verifier && group.memory_boundary === undefined) return plans
  const allowed = new Set<string>()
  const approved = verifier && new Set(store.cluster.approvals.list(group.id).filter(a =>
    a.actor === group.owner && a.stage === 'plan' && a.decision === 'approve').map(a => a.target_hash))
  let plan = plans.find(p => p.id === group.plan_id)
  while (plan && !allowed.has(plan.id) && (!approved || approved.has(plan.hash))) {
    allowed.add(plan.id)
    const previous = plan.previous_plan_id, base = plan.changes?.base_hash
    plan = plans.find(p => p.id === previous && (group.memory_boundary === undefined || p.hash === base))
  }
  return plans.filter(p => allowed.has(p.id))
}

const eventKinds = {
  sessions: ['native.session.started', 'native.session.turn', 'native.session.paused', 'native.session.released', 'native.revision_session', 'native.rework_session_unavailable', 'native.rework_switched', 'native.recovery'],
  peers: ['collaboration.peer_question', 'collaboration.peer_reply', 'collaboration.peer_unavailable'],
  inputs: ['revision.inputs_checked'],
  rework: ['execution.rework'],
}
function events(store: RecordStore, id: string, kinds: string[]) {
  return store.db.prepare(`SELECT seq,value FROM cluster_event WHERE group_id=? AND value ->> '$.task_group_id'=?
    AND value ->> '$.type' IN (SELECT value FROM json_each(?)) ORDER BY seq`)
    .all(id, id, JSON.stringify(kinds)).map(row => ({ ...JSON.parse(String(row.value)), seq: Number(row.seq) } as ClusterEvent))
}

/** Only surface exceptions on the current attempt. Concrete files, reports and the
 * full timeline stay behind the regular scoped inputs query. */
export function retainedInputChanges(store: Store, group: TaskGroup) {
  if (!group.continuity) return
  const seen = new Set<string>()
  const changes = events(store, group.id, eventKinds.inputs).reverse().flatMap(({ data }) => {
    const id = String(data.ticket_id)
    if (seen.has(id) || !group.ticket_ids.includes(id) || group.pending_inputs?.includes(id)) return []
    const ticket = store.tickets.get(id), latest = ticket?.assignments.at(-1)
    if (ticket?.cluster?.taskGroupId !== group.id || ticket.ended?.outcome !== 'completed' || latest?.id !== data.assignment_id) return []
    seen.add(id)
    if (data.status === 'unchanged') return []
    return [{ step_id: ticket.cluster.stepId, status: data.status === 'changed' ? 'changed' : 'unknown',
      execution_revision: executionPlan(store.cluster, ticket, latest)?.revision ?? null }]
  })
  return changes.length ? changes : undefined
}

function planRecords(store: RecordStore, group: TaskGroup, plans: PlanRevision[], request: Query) {
  const approvals = store.cluster.approvals.list(group.id)
  const end = revisionEndStates(store, group.id)
  const applied = events(store, group.id, ['revision.applied'])
  const envelopes = store.db.prepare("SELECT value ->> '$.plan_hash' plan, value ->> '$.hash' hash FROM cluster_envelope WHERE value ->> '$.task_group_id'=?").all(group.id)
  const origins = store.db.prepare("SELECT id, value ->> '$.cluster.stepId' step, value ->> '$.cluster.planHash' hash FROM ticket WHERE value ->> '$.cluster.taskGroupId'=? ORDER BY rowid")
    .all(group.id).filter(row => (!request.step_id || request.step_id === row.step) && (!request.ticket_id || request.ticket_id === row.id))
  return plans.filter(p => (!request.step_id || p.steps.some(s => s.id === request.step_id)) &&
    (!request.ticket_id || origins.some(t => t.hash === p.hash || p.inherited_tickets?.[String(t.step)] === t.id))).map(p => ({
    revision: p.revision, plan_id: p.id, hash: p.hash, previous_plan_id: p.previous_plan_id, created_at: p.created_at,
    current: group.plan_id === p.id, pending: group.pending_revision?.plan_id === p.id,
    expired: end.get(p.id) === 'revision.expired', cancelled: end.get(p.id) === 'revision.cancelled',
    approvals: approvals.filter(a => a.stage === 'plan' && a.target_hash === p.hash ||
      a.stage === 'execution' && envelopes.some(e => e.plan === p.hash && e.hash === a.target_hash))
      .map(({ id, stage, decision, at, target_hash }) => ({ id, stage, decision, at, target_hash })),
    applied_at: applied.find(e => e.data.hash === p.hash)?.at,
    ...request.detail && { goal: p.goal, changes: p.changes, prior_tickets: p.prior_tickets, inherited_tickets: p.inherited_tickets,
      created_tickets: origins.filter(t => t.hash === p.hash).map(t => ({ step_id: t.step, ticket_id: t.id })),
      steps: p.steps.filter(s => !request.step_id || s.id === request.step_id).map(({ id, role, title, acceptance, depends_on, release_after_verification }) =>
        ({ id, role, title, acceptance, depends_on, release_after_verification })) },
  }))
}

/** Never return native requests, prompts, reasoning/progress, other members' memory, file bodies or runtime settings. */
function records(store: RecordStore, group: TaskGroup, request: Query, verifier: boolean) {
  const { kind, detail, step_id, revision, artifact_id } = request
  const plans = plansFor(store, group, verifier)
  if (kind === 'plans') return planRecords(store, group, plans.filter(p => !revision || p.revision === revision), request)
  const byHash = new Map(plans.map(p => [p.hash, p]))
  const tickets = new Map(store.db.prepare(`SELECT value FROM ticket WHERE value ->> '$.cluster.taskGroupId'=?
    AND value ->> '$.cluster.planHash' IN (SELECT value FROM json_each(?)) ORDER BY rowid`)
    .all(group.id, JSON.stringify([...byHash.keys()])).map(row => {
      const ticket = JSON.parse(String(row.value)) as Ticket
      return [ticket.id, ticket] as const
    }))
  const byId = new Map(plans.map(p => [p.id, p])), active = byId.get(group.plan_id ?? '')
  const revisions = new Map<string, number | null>()
  const attemptRevision = (ticket: Ticket | undefined, id: unknown) => {
    if (!ticket || typeof id !== 'string') return null
    const key = ticket.id + ':' + id
    if (!revisions.has(key)) revisions.set(key,
      executionPlan(store.cluster, ticket, ticket.assignments.find(a => a.id === id), key => byId.get(key))?.revision ?? null)
    return revisions.get(key)!
  }
  const identity = (ticket: Ticket, assignment?: unknown) => {
    const step = ticket.cluster!.stepId, actual = attemptRevision(ticket, assignment)
    return { ticket_id: ticket.id, step_id: step, ticket_revision: byHash.get(ticket.cluster!.planHash)!.revision,
      inherited_revision: active?.inherited_tickets?.[step] === ticket.id ? active.revision : null,
      revision: actual, execution_revision: actual }
  }
  const matches = (ticket: Ticket) => (!step_id || ticket.cluster!.stepId === step_id) && (!request.ticket_id || ticket.id === request.ticket_id)
  const inVersion = (actual: number | null) => !revision || actual === revision
  const output: object[] = []
  if (kind === 'sessions' || kind === 'peers' || kind === 'inputs' || kind === 'rework') {
    // Legacy preflight pauses can share one assignment with a later successful launch.
    // Establish the then-active plan from committed execution approvals in event order.
    const scopes = new Map(store.db.prepare("SELECT value ->> '$.hash' hash, value ->> '$.plan_hash' plan FROM cluster_envelope WHERE value ->> '$.task_group_id'=?")
      .all(group.id).map(row => [String(row.hash), byHash.get(String(row.plan))]))
    let effective: PlanRevision | undefined
    const kinds = [...eventKinds[kind], 'approval.approved']
    if (kind === 'peers') kinds.push('native.peer_audit', 'native.session.turn', 'native.session.released')
    const timeline = events(store, group.id, kinds)
    const peer = kind === 'peers' ? peerEvidence(timeline) : undefined
    const processStatus = kind === 'peers' || kind === 'sessions'
      ? processEvidence(store, group.id, timeline, tickets, attemptRevision) : undefined
    for (const event of timeline) {
      const { seq, type, at, data: d } = event
      if (type === 'approval.approved') {
        if (d.stage === 'execution') effective = scopes.get(String(d.hash))
        continue
      }
      if (!eventKinds[kind].includes(type)) continue
      const eventPlan = typeof d.plan_id === 'string' ? byId.get(d.plan_id) : effective
      const eventRevision = eventPlan?.revision ?? null
      if (kind === 'rework') {
        const target = Array.isArray(d.ticket_ids) && d.ticket_ids.map(id => tickets.get(id)).filter((t): t is Ticket => !!t)
        if (target && target.some(matches) && inVersion(eventRevision)) output.push({ seq, type, at, revision: eventRevision,
          round: d.round, automatic: d.automatic, sessions: d.sessions, targets: target.map(t => ({ ...identity(t), revision: eventRevision })) })
        continue
      }
      const ticket = tickets.get(String(d.ticket_id)), recipient = tickets.get(String(d.recipient_ticket_id))
      if (!ticket || !matches(ticket) && !(kind === 'peers' && recipient && matches(recipient))) continue
      const item = identity(ticket, d.assignment_id)
      const preflight = type === 'native.session.paused' && (d.plan_id !== undefined || d.source_ticket_id !== undefined)
      const actual = kind !== 'sessions' || preflight ? eventRevision : item.execution_revision
      if (!inVersion(actual)) continue
      const base = { seq, type, at, ...item, revision: actual, execution_revision: preflight ? null : item.execution_revision, assignment_id: d.assignment_id }
      if (kind === 'peers' && recipient) {
        const other = identity(recipient, d.recipient_assignment_id)
        const answering = type === 'collaboration.peer_unavailable' ? recipient : ticket
        const attempt = answering.assignments.find(a => a.id === (answering === ticket ? d.assignment_id : d.recipient_assignment_id))
        const evidence = attempt && eventPlan && item.execution_revision && other.execution_revision ? peer?.(event, attempt) : undefined
        output.push({ ...base, agent_id: d.agent_id, recipient: other,
          recipient_agent_id: d.recipient_agent_id, recipient_assignment_id: d.recipient_assignment_id, question_id: d.question_id,
          mode: d.mode, ...evidence,
          ...evidence?.resumption && attempt && processStatus?.(answering, attempt.id, evidence.thread_id, evidence.process_instance, event),
          ...detail && { text: d.text, agent_name: d.agent_name, recipient_name: d.recipient_name } })
      }
      if (kind === 'sessions') output.push({ ...base, thread_id: d.thread_id, turn_id: d.turn_id, resumption: d.resumption,
        ...((type === 'native.session.started' || type === 'native.session.turn') && item.execution_revision &&
          processStatus?.(ticket, d.assignment_id, d.thread_id, d.process_instance, event)),
        ...(type === 'native.session.released' && { runtime: d.runtime, process_instance: d.process_instance, exit_confirmed: d.exit_confirmed }),
        ...(type === 'native.rework_switched' && { from: d.from, to: d.to }),
        source_ticket_id: d.source_ticket_id, source_assignment_id: d.source_assignment_id, session_action: d.session_action,
        ...detail && { reason: d.reason, message: d.message, error_class: d.error_class, submission: d.submission,
          side_effects: d.side_effects, session_unavailable: d.session_unavailable } })
      if (kind === 'inputs' && (!artifact_id || [d.previous_inputs, d.inputs].some(ids => Array.isArray(ids) && ids.includes(artifact_id))))
        output.push({ ...base, status: d.status ?? 'unknown', reason: d.reason, previous_inputs: d.previous_inputs ?? null,
          inputs: d.inputs ?? null, retained: d.retained })
    }
    if (kind === 'sessions' || kind === 'peers') return output
  }
  const state = ['inputs', 'artifacts', 'verification'].includes(kind) ? store.cluster.deliveries.get(group.id) : undefined
  if (kind === 'artifacts') {
    for (const f of state?.artifacts ?? []) {
      const ticket = tickets.get(f.ticket_id)
      if (ticket && matches(ticket) && inVersion(attemptRevision(ticket, f.assignment_id)) && (!artifact_id || f.id === artifact_id || f.replaces === artifact_id))
        output.push({ ...identity(ticket, f.assignment_id), assignment_id: f.assignment_id, agent_id: f.agent_id,
        artifact_id: f.id, path: f.path, name: f.name, file_revision: f.revision, sha256: f.sha256, replaces: f.replaces,
        created_at: f.created_at, archived: !!state?.archived_artifact_ids?.includes(f.id), file_state: f.file?.state,
        observed_sha256: f.file?.observed_sha256, invalidated_at: f.file?.invalidated_at })
    }
    return output
  }
  const audits = new Map(kind === 'verification' && detail
    ? events(store, group.id, ['native.tool_audit']).map(({ data }) => [data.assignment_id, data]) : [])
  const starts = new Map(kind === 'attempts' ? events(store, group.id, ['native.session.started']).reverse().map(e => [e.data.assignment_id, e]) : [])
  // A long handoff is stored as several ordered memory entries. Retaining only its
  // final fragment loses all source versions; missing/interleaved pieces are unknown.
  const handoffs = new Map<string, string | null>()
  if (kind === 'inputs') for (const row of store.db.prepare(`SELECT value ->> '$.assignment_id' attempt,
    value ->> '$.ticket_id' ticket, entry_key, value ->> '$.content' content FROM cluster_memory_entry WHERE group_id=?
    AND seq>? AND value ->> '$.kind'='file.handoff' AND value ->> '$.superseded_by' IS NULL ORDER BY seq`)
    .all(group.id, group.memory_boundary ?? 0)) {
    const key = row.ticket + ':' + row.attempt
    const prior = handoffs.get(key)
    handoffs.set(key, prior !== null && row.entry_key === 'worker:' + row.attempt + ':file-handoff:' + (prior?.length ?? 0)
      ? (prior ?? '') + row.content : null)
  }
  for (const ticket of tickets.values()) {
    if (!matches(ticket)) continue
    if (kind === 'attempts' && !ticket.assignments.length && !revision)
      output.push({ ...identity(ticket), assignment_id: null, outcome: ticket.ended?.outcome })
    for (const attempt of ticket.assignments) {
      const item = identity(ticket, attempt.id)
      if (!inVersion(item.revision)) continue
      const base = { ...item, assignment_id: attempt.id }
      const n = attempt.native
      if (kind === 'attempts') {
        const start = starts.get(attempt.id)
        const binding = item.revision && n?.execution ? store.cluster.envelopes.get(n.execution.envelope_id) : undefined
        const member = ticket.cluster!.supplement?.binding ?? (binding?.task_group_id === group.id
          ? binding.bindings?.find(b => b.step_id === item.step_id) : undefined)
        output.push({ ...base, role: ticket.cluster!.role, agent_id: member?.configuration.agent.id ?? null,
          started_at: attempt.startedAt ?? null, native_started_at: start?.at ?? null, ended_at: attempt.endedAt ?? null,
          state: attempt.state, outcome: ticket.ended?.outcome, runtime: n?.runtime, thread_id: n?.thread_id,
          resumption: n?.resumption, session_action: n?.session_action, ...detail && { turn_id: n?.turn_id, native_state: n?.state, exit_unknown: n?.exit_unknown,
            requested_thread: attempt.resumeThreadId, source_assignment: attempt.resumeSourceId, switched: n?.switched,
            report_state: attempt.report?.state, created_at: attempt.createdAt, report_at: attempt.report?.at,
            plan_id: item.revision ? n?.execution?.plan_id : null, grant_id: item.revision ? n?.execution?.grant_id : null } })
      }
      if (kind === 'rework' && attempt.reworkFeedback) output.push({ ...base, created_at: attempt.createdAt,
        state: attempt.state, ...detail && { instruction: attempt.reworkFeedback } })
      const receipt = state?.receipts?.find(r => r.ticket_id === ticket.id && r.assignment_id === attempt.id)
      const checked = receipt?.inputs.map(f => ({ ...f, execution_revision: attemptRevision(tickets.get(f.ticket_id), f.assignment_id) }))
      if (kind === 'inputs') {
        const handoff = handoffs.get(ticket.id + ':' + attempt.id)
        let files: { artifact_id: unknown }[] | null = null
        if (handoff) try {
          files = JSON.parse(handoff).inputs.map((f: Record<string, unknown>) => ({
            artifact_id: f.artifact_id, revision: f.revision, sha256: f.sha256, path: f.relative_path,
            source_ticket_id: f.source_ticket_id, source_assignment_id: f.source_assignment_id,
            source_revision: attemptRevision(tickets.get(String(f.source_ticket_id)), f.source_assignment_id) }))
        } catch { /* A missing or incomplete legacy handoff is unknown, never an empty proof. */ }
        if (artifact_id && !attempt.input_artifact_ids?.includes(artifact_id) && !files?.some(f => f.artifact_id === artifact_id)
          && !receipt?.inputs.some(f => f.artifact_id === artifact_id)) continue
        const dependencies = attempt.input_reports?.map(ref => {
          const t = tickets.get(ref.ticket_id), source = t?.assignments.find(a => a.id === ref.assignment_id)
          if (!t || !source?.report) return null
          return { ...ref, step_id: t.cluster!.stepId, execution_revision: attemptRevision(t, source.id),
            ...detail && { report_state: source.report.state, report_at: source.report.at } }
        }) ?? null
        output.push({ ...base, files, dependencies, input_artifact_ids: attempt.input_artifact_ids, verification_inputs: checked, snapshot: attempt.input_snapshot })
      }
      if (kind === 'verification' && ticket.cluster!.role === 'verifier') {
        const checks = state?.checks.filter(c => c.ticket_id === ticket.id && c.assignment_id === attempt.id) ?? []
        const scenarios = state?.scenarios?.filter(s => s.ticket_id === ticket.id && s.assignment_id === attempt.id) ?? []
        if (artifact_id && !receipt?.inputs.some(f => f.artifact_id === artifact_id) && !checks.some(c => c.artifact_id === artifact_id)
          && !scenarios.some(s => s.artifact_ids.includes(artifact_id))) continue
        const audit = audits.get(attempt.id)
        const tool_audit = audit?.ticket_id === ticket.id ? {
          complete: audit.complete, denied: audit.denied, issues: audit.issues, audit: audit.audit,
          thread_id: audit.thread_id, turn_id: audit.turn_id, artifact_ids: audit.artifact_ids,
          item_ids: audit.item_ids, resume_when: audit.resume_when,
        } : undefined
        output.push({ ...base, receipt_id: receipt?.id ?? null, report_state: receipt?.report_state ?? attempt.report?.state,
          checks: detail && !receipt?.raw_report ? checks : checks.map(({ id, artifact_id, status }) => ({ id, artifact_id, status })),
          scenarios: detail && !receipt?.raw_report ? scenarios : scenarios.map(({ id, item_id, status }) => ({ id, item_id, status })),
          ...detail && { inputs: checked ?? null, summary: receipt?.raw_report ? undefined : attempt.report?.summary,
            tool_audit, reviews: state?.evidence_reviews?.filter(r => r.receipt_id === receipt?.id),
            raw_report: receipt?.raw_report ?? null, supplement_for: receipt?.supplement_for, review_reason: receipt?.review_reason } })
      }
    }
  }
  return output
}

/** Redact before slicing. Long original receipts can be read page by page without silently truncating the evidence. */
export function readExecutionRecords(store: RecordStore, groupId: string, owner: string, input: unknown, secrets: readonly string[] = [], verifier = false) {
  const request = query.parse(input), group = scope(store, groupId, owner)
  const rows = records(store, group, request, verifier), items: unknown[] = []
  const limit = request.detail ? 7600 : 4600
  let offset = request.offset ?? 0, start = request.text_offset ?? 0, size = 0
  while (offset < rows.length && items.length < 12) {
    const item = redactValue(rows[offset], { secrets, maxLength: Number.MAX_SAFE_INTEGER, maxArrayItems: Number.MAX_SAFE_INTEGER,
      omitKeys: ['reasoning', 'reasoning_content', 'thinking', 'analysis', 'chain_of_thought', 'native_output', 'prompts', 'agent_md'] })
    const body = JSON.stringify(item)
    if (items.length && size + body.length > limit) break
    if (start || body.length > limit) {
      if (start >= body.length) throw new ClusterError(400, 'execution_records_offset', '原文位置超出范围。')
      const end = Math.min(start + Math.floor(limit / 2), body.length)
      items.push({ json_fragment: body.slice(start, end), text_offset: start, sha256: createHash('sha256').update(body).digest('hex') })
      if (end < body.length) { start = end; break }
      start = 0; offset++; break
    }
    items.push(item); size += body.length; offset++
  }
  return { items, next: offset < rows.length ? { offset, ...start && { text_offset: start } } : null }
}

/** One wrapper per invocation. Existing history, attachment and peer actions share its response envelope. */
export function executionRecordsReasoner(store: Store, groupId: string, owner: string, live: () => void, adapter: Reasoner,
  secrets: readonly string[] = [], worker?: Worker): Reasoner {
  const results: unknown[] = []
  const initial = scope(store, groupId, owner)
  return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities,
    async run(role, input, schema, signal, config, session, observe) {
      const envelope = extendHostEnvelope(schema, [z.toJSONSchema(action)])
      const check = () => {
        signal.throwIfAborted(); live(); session?.assertWork?.()
        const group = scope(store, groupId, owner)
        if (group.project_id !== initial.project_id || group.memory_boundary !== initial.memory_boundary) throw denied()
        if (!worker) {
          if (role !== 'orchestrator' || config?.agent.id !== 'orchestrator') throw denied()
          return
        }
        const ticket = store.tickets.get(worker.ticketId), plan = group.plan_id && store.cluster.plans.get(group.plan_id)
        const grant = group.grant_id && store.cluster.grants.get(group.grant_id)
        const envelope = group.envelope_id && store.cluster.envelopes.get(group.envelope_id)
        const binding = ticket?.cluster?.supplement?.binding ?? (envelope && envelope.bindings?.find(b => b.step_id === ticket?.cluster?.stepId))
        if (role !== 'verifier' || config?.agent.role !== role || !binding || binding.configuration.agent.id !== config.agent.id ||
          !plan || !grant || !envelope || envelope.task_group_id !== groupId || envelope.plan_hash !== plan.hash ||
          grant.revoked_at || grant.plan_hash !== plan.hash || grant.envelope_hash !== envelope.hash || group.paused ||
          grant.task_group_id !== groupId || !currentTicket(group, plan.hash, ticket) || ticket.ended ||
          ticket.assignments.at(-1)?.id !== worker.assignmentId || ticket.assignments.at(-1)?.state !== 'running' || ticket.assignments.at(-1)?.deferred ||
          !independentVerification(ticket.cluster.supplement?.step ?? plan.steps.find(s => s.id === ticket.cluster.stepId))) throw denied()
      }
      const read = (output: unknown) => {
        check()
        const start = results.length
        const value = action.parse(output)
        const requests = [value.kind].flat().map(kind => query.parse({ ...value, kind }))
        if (requests.length + results.length > readLimit) throw new Error('本轮执行记录查询达到上限。')
        for (const request of requests) {
          const page = readExecutionRecords(store, groupId, owner, request, secrets, !!worker)
          const entry = { request: redactValue(request, { secrets }), result: page }
          // Reserve room for an explicit budget error even when the next page is too large.
          const reserve = (readLimit - results.length - 1) * (JSON.stringify(budgetError).length + 1)
          if (JSON.stringify([...results, entry]).length + reserve > 32000) {
            results.push(budgetError)
            continue
          }
          results.push(entry)
          store.cluster.events.add({ type: 'execution.records_read', task_group_id: groupId,
            version: scope(store, groupId, owner).version, at: new Date().toISOString(),
            data: { agent_id: config!.agent.id, ...worker && { ticket_id: worker.ticketId, assignment_id: worker.assignmentId },
              kind: request.kind, count: page.items.length } })
        }
        return { results: results.slice(start) }
      }
      if (config?.output_mode === 'text' && !worker) {
        check()
        if (!session) return adapter.run(role, input, schema, signal, config, session, observe)
        return adapter.run(role, input, schema, signal, config, withTools(session, signal,
          [actionTool(action, description, read)]), observe)
      }
      for (;;) {
        check()
        const result = await adapter.run(role, results.length ? JSON.stringify({ ...JSON.parse(input), execution_records: results }) : input,
          envelope.schema, signal, { ...config!, context_protocol: [config?.context_protocol, protocol].filter(Boolean).join('\n') }, session, observe)
        const output = envelope.value(result.output)
        if (!output || typeof output !== 'object' || !('action' in output) || output.action !== 'read_execution_records')
          return { ...result, output: envelope.finish(result.output) }
        read(output)
      }
    } }
}
