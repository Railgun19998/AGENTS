/** The caller supplies an owned, immutable base. Only explicit links retire a logical step. */
import { isDeepStrictEqual } from 'node:util'
import type { Ticket } from '../core/model.ts'
import type { TaskDeliveryState } from './delivery-model.ts'
import type { MemoryContext } from './memory-model.ts'
import { ClusterError, independentVerification, type ExecutionEnvelope, type ExecutionScope, type PlanRevision, type PlanStep, type RevisionRequest } from './model.ts'
import { ExecutionProposalSchema, PlanSchema, RevisionInputSchema } from './schema.ts'

function conflict(message: string): never { throw new ClusterError(409, 'revision_conflict', message) }

/** Role-only legacy definitions use their actual approved binding, never the current first member of a role. */
export function boundBase(base: PlanRevision, envelope?: ExecutionEnvelope, hasProjectDirectory = true): PlanRevision {
  // A user can edit a proposed scope before approval. Never revive superseded tool or network choices.
  let execution = base.execution
  if (envelope) {
    if (envelope.task_group_id !== base.task_group_id || envelope.plan_hash !== base.hash)
      conflict('执行范围与修订基准不匹配。')
    // A projectless, two-stage plan retains its separate envelope. Never turn it into a directory proposal.
    if (base.execution || hasProjectDirectory) {
      const { runtime, working_directory, tools, network_access, external_data, max_workers } = envelope
      const approved = ExecutionProposalSchema.safeParse({ runtime, working_directory, tools, network_access: network_access ?? false, external_data, max_workers })
      execution = approved.success ? approved.data : undefined
    }
  }
  return { ...base, execution, steps: base.steps.map(s => {
    const agent = envelope?.bindings?.find(b => b.step_id === s.id)?.configuration.agent
    return !s.agent_id && agent && agent.role === s.role ? { ...s, agent_id: agent.id } : s
  }) }
}

/** Keep effective permissions visible without repeating directory, bindings, credentials or history. */
export function revisionScope(scope?: PlanRevision['execution']) {
  if (!scope) return
  const { runtime, tools, network_access, external_data, max_workers, permission_mode } = scope
  return { runtime, tools, network_access: network_access ?? false, external_data, max_workers, permission_mode }
}

/** The approved plan is supplied separately. Keep user constraints, feedback and evidence in scope.
 * Historical plan originals stay available through the normal current-memory reader. */
export function revisionMemory(memory: MemoryContext) {
  const recent = memory.recent.filter(entry => !(entry.trust === 'context' &&
    (entry.kind === 'plan' && entry.key.startsWith('plan:') ||
      entry.kind === 'model.output' && entry.key.startsWith('planning-output:'))))
  return { ...memory, recent, ...(recent.length === memory.recent.length ? {} : { plan_entries_on_demand: memory.recent.length - recent.length }) }
}

export function revisionDelivery(state?: TaskDeliveryState) {
  if (!state) return
  // Receipts and historical manifests are host audit records. Keep versions, failures and current release gates.
  const { receipts, previous_manifests, previous_tickets, ...current } = state
  return current
}

export function mergeRevision(base: PlanRevision, input: unknown) {
  const { revision_request, steps: edits, blocks, title, execution, ...business } = RevisionInputSchema.parse(input)
  const request: RevisionRequest = { ...revision_request, base_hash: revision_request.base_hash ?? base.hash, links: revision_request.links ?? [] }
  if (request.base_hash !== base.hash) conflict('修订基准已变化，请重新核对主计划。')
  const old = new Map(base.steps.map(s => [s.id, s]))
  const removed = new Set<string>(), targets = new Set<string>()
  const updates = new Map(edits.map(step => [step.id, step]))
  if (updates.size !== edits.length) conflict('修订中存在重复的步骤编号。')
  for (const link of request.links) {
    for (const id of link.from) {
      if (!old.has(id) || removed.has(id) || updates.has(id)) conflict('取消或替换来源不存在、重复或同时被修改：' + id)
      removed.add(id)
    }
    for (const id of link.to) {
      if (old.has(id) || !updates.has(id) || targets.has(id)) conflict('替换目标须使用唯一的新步骤编号并提供定义：' + id)
      targets.add(id)
    }
  }
  // A release instruction belongs to its approved verification run. Never copy it into the next grant.
  const steps = [...base.steps.filter(s => !removed.has(s.id)).map(({ release_after_verification, ...s }) => {
    const edit = updates.get(s.id)
    return { ...s, ...(edit?.role && edit.role !== s.role ? { agent_id: undefined, duty: undefined } : {}), ...edit }
  }),
    ...edits.filter(s => !old.has(s.id))]
  const scope = execution ? { ...base.execution, ...execution } : base.execution
  if (scope && typeof scope.network_access !== 'boolean') conflict('执行设定缺少已核实的联网范围。')
  const result = PlanSchema.parse({ expected_version: 1, goal: base.goal, constraints: base.constraints,
    approach: base.approach, deliverables: base.deliverables, execution: scope, ...business, steps })
  const assigned = new Set<string>()
  for (const step of result.steps) {
    if (step.release_after_verification?.length && old.has(step.id) &&
        !request.actions?.some(a => a.step_id === step.id && a.action === 'reverify'))
      conflict('验收后释放空闲进程须明确复验该工作项：' + step.id)
  }
  for (const { step_id, action, source_step_id, session } of request.actions ?? []) {
    const step = result.steps.find(s => s.id === step_id), before = old.get(step_id)
    if (!step || assigned.has(step_id)) conflict('修订动作的步骤不存在或重复：' + step_id)
    assigned.add(step_id)
    if (action === 'keep') {
      if (!before || source_step_id || session) conflict('仅能保留原工作项，不能同时要求会话操作：' + step_id)
      continue
    }
    if (action === 'reverify' && !independentVerification(step)) conflict('复验须指定独立验证工作项：' + step_id)
    // Legacy clients may echo the same ID. A link only retires work, never transfers a transcript.
    if (source_step_id && (source_step_id !== step_id || !before))
      conflict('接续来源只能是同一逻辑工作项：' + step_id)
    if (!before && session && session !== 'new') conflict('新增、拆分、合并或替换的工作项只能新建会话：' + step_id)
  }
  const required = (steps: PlanStep[]) => new Set(steps.flatMap(s => s.acceptance_items?.filter(i => !i.defer).map(i => i.id) ?? []))
  const before = required(base.steps), after = required(result.steps)
  for (const id of before) if (!after.has(id) && !request.remove_acceptance_ids?.includes(id))
    conflict('遗漏必要验收场景，须明确列出并交由用户决定：' + id)
  for (const id of request.remove_acceptance_ids ?? []) if (!before.has(id) || after.has(id))
    conflict('声明删除的必要验收场景与实际修改不符：' + id)
  const { expected_version: _, ...plan } = result
  return { ...plan, title, blocks, revision_request: request }
}

// Expiry of an old release request is not a reason to rerun the verifier.
const semantics = ({ title, phase, agent_id, release_after_verification, ...step }: PlanStep) => JSON.parse(JSON.stringify(step))
export const executionBoundary = (e: ExecutionScope) => [e.working_directory, e.tools, e.permission_mode, e.environment, e.network_access, e.external_data]
const binding = (e: ExecutionEnvelope, id: string) => e.bindings?.find(b => b.step_id === id)?.configuration

/** Dependents include recorded handoffs even when later plans no longer mention those paths. */
export function revisionImpact(base: PlanRevision, next: PlanRevision, request: RevisionRequest, tickets: Ticket[],
  state: TaskDeliveryState, oldScope: ExecutionEnvelope, newScope: ExecutionEnvelope) {
  const changed = new Set<string>(), removed = request.links.flatMap(link => link.from)
  const prior = new Map(tickets.filter(t => !t.cluster?.supplement).map(t => [t.cluster!.stepId, t]))
  const actions = new Map(request.actions?.map(action => [action.step_id, action]))
  for (const step of next.steps) {
    const old = base.steps.find(s => s.id === step.id), action = actions.get(step.id)
    // Older controllers expressed a local change only by upserting that step.
    // Never infer intent from plan text, current runtime versions or historical bindings.
    const reassigned = old && (binding(oldScope, step.id)?.agent.id ?? old.agent_id) !==
      (binding(newScope, step.id)?.agent.id ?? step.agent_id)
    const edited = old && (!isDeepStrictEqual(semantics(old), semantics(step)) || reassigned)
    if (reassigned && action?.session === 'resume') conflict('更换责任成员时不能要求严格接续原会话：' + step.id)
    if (reassigned && action && action.action !== 'keep') actions.set(step.id, { ...action, session: 'new' })
    const previous = prior.get(step.id)
    const stopped = previous?.ended && previous.ended.outcome !== 'completed'
    // Older plans could resubmit a stopped task for approval. Never display those restarts as retained work.
    if (old && (!previous || stopped) && request.actions && (!action || action.action === 'keep'))
      conflict('原工作项没有可沿用的执行结果，请明确选择修改、复验或取消：' + step.id)
    if (!old || !previous || stopped || (request.actions ? action && action.action !== 'keep' : edited)) {
      changed.add(step.id)
      continue
    }
    if (edited) conflict('保留的工作项定义发生变化，请明确指定修改或复验：' + step.id)
    const ticket = previous
    if (!ticket.ended && ticket.assignments.some(a => a.native && ['running', 'starting'].includes(a.native.state)) &&
      (!isDeepStrictEqual(executionBoundary(oldScope), executionBoundary(newScope)) ||
       !isDeepStrictEqual(binding(oldScope, step.id), binding(newScope, step.id))))
      conflict('运行中的工作项授权或成员已变化，请先暂停并核实：' + step.id)
  }
  const affected = new Set([...changed, ...removed])
  const byTicket = new Map(tickets.map(t => [t.id, t.cluster!.stepId]))
  const related = new Map<string, Set<string>>()
  // A live verifier has a host handoff already, but no final verification receipt yet.
  const producer = new Map(state.artifacts.map(file => [file.id, byTicket.get(file.ticket_id)]))
  for (const ticket of tickets) {
    const ids = ticket.assignments.at(-1)?.input_artifact_ids
    if (ids?.length) related.set(ticket.cluster!.stepId, new Set(ids.flatMap(id => producer.get(id) ?? [])))
  }
  for (const receipt of state.receipts ?? []) {
    const review = byTicket.get(receipt.ticket_id)
    if (!review) continue
    const inputs = related.get(review) ?? new Set<string>()
    for (const file of receipt.inputs) {
      const producer = byTicket.get(file.ticket_id)
      if (producer) inputs.add(producer)
    }
    related.set(review, inputs)
  }
  for (const id of affected) for (const step of next.steps) {
    if (step.depends_on.includes(id) || step.input_files?.some(i => i.from_step === id) || related.get(step.id)?.has(id))
      affected.add(step.id)
  }
  const downstream = next.steps.filter(s => affected.has(s.id) && !changed.has(s.id)).map(s => s.id)
  const preserved = next.steps.filter(s => !changed.has(s.id)).map(s => s.id)
  // downstream records a potential change to an input. Only controller-selected actions create new work.
  const inherit = next.steps.flatMap(s => {
    const t = prior.get(s.id)
    return t && !changed.has(s.id) && (!t.ended || t.ended.outcome === 'completed') ? [[s.id, t.id]] : []
  })
  for (const t of tickets) {
    const supplement = t.cluster?.supplement
    if (!supplement || t.ended?.outcome !== 'completed') continue
    if (supplement.round) {
      // A different verifier may share the same files. Only this exact
      // original receipt and the actual supplemental inputs control reuse.
      const round = supplement.round, source = prior.get(round.step_id)
      const inputs = related.get(supplement.step.id)
      if (source?.id === round.ticket_id && source.assignments.at(-1)?.id === round.assignment_id &&
        inherit.some(([, id]) => id === source.id) && ![...inputs ?? []].some(id => affected.has(id)))
        inherit.push([supplement.step.id, t.id])
      continue
    }
    const inputs = related.get(supplement.step.id)
    const items = new Set(supplement.step.acceptance_items?.map(item => item.id))
    if (!inputs?.size || [...inputs].some(id => affected.has(id)) || base.steps.some(s => affected.has(s.id) &&
      (s.acceptance_items?.some(i => items.has(i.id)) || s.depends_on.some(id => inputs.has(id))))) continue
    inherit.push([supplement.step.id, t.id])
  }
  const priorTickets = next.steps.flatMap(s => {
    const t = prior.get(s.id)
    return t && !inherit.some(([, id]) => id === t.id) ? [[s.id, t.id]] : []
  })
  return {
    changes: { ...request, ...(request.actions && { actions: [...actions.values()] }), changed: [...changed], downstream, preserved, removed },
    inherited_tickets: Object.fromEntries(inherit) as Record<string, string>,
    prior_tickets: Object.fromEntries(priorTickets) as Record<string, string>,
    baseline: [...prior].map(([step_id, t]) => ({ step_id, ticket_id: t.id, attempts: t.assignments.length, outcome: t.ended?.outcome })),
  }
}
