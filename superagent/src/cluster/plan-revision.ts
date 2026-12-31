/** The caller supplies an owned, immutable base. Only explicit links retire a logical step. */
import { isDeepStrictEqual } from 'node:util'
import type { Ticket } from '../core/model.ts'
import type { TaskDeliveryState } from './delivery-model.ts'
import type { MemoryContext } from './memory-model.ts'
import { ClusterError, independentVerification, writePaths, type ExecutionEnvelope, type ExecutionScope, type NativeRecovery, type PlanRevision, type PlanStep, type RevisionRequest, type TaskGroup } from './model.ts'
import { reportedBlock } from './branch-scheduling.ts'
import { ExecutionProposalSchema, PlanSchema, RevisionInputSchema } from './schema.ts'
import { parsePlanInput, planError } from './plan-correction.ts'
import { normalizeWorkspaceInputs } from './workspace-inputs.ts'

function conflict(message: string): never { throw new ClusterError(409, 'revision_conflict', message) }
// Only defects in a submitted delta qualify for the meeting's existing correction.
// Baseline, grant or running-work conflicts must stop without replaying an obsolete request.
function deltaConflict(description: string, field: string, message: string, stepId?: string): never {
  throw planError(new ClusterError(409, 'revision_conflict', description), { scope: 'delta', field, message, stepId })
}

/** All attempts, integration and acceptance use one set of project inputs. A file
 * handed off by ID may have no corresponding output_files in the current plan. */
export function planWorkspaceInputs(steps: PlanStep[], declared: string[], artifacts: TaskDeliveryState['artifacts'], readOnly = false, nativeGit = false) {
  const ids = new Set(steps.flatMap(step => [...step.reuse_artifact_ids ?? [], ...step.reference_artifact_ids ?? []]))
  const targets = steps.flatMap(step => [...writePaths(step, readOnly), ...step.output_files ?? [],
    ...step.input_files?.map(input => input.path) ?? []])
  const historical = artifacts.flatMap(file => ids.has(file.id) && file.file ? [file.file.relative_path] : [])
  const paths = [...declared, ...targets, ...historical].filter(path => !nativeGit || path !== '.')
  return normalizeWorkspaceInputs(paths.length || !nativeGit ? paths : ['.'])
}

/** Role-only legacy definitions use their actual approved binding, never the current first member of a role. */
export function boundBase(base: PlanRevision, envelope?: ExecutionEnvelope, hasProjectDirectory = true,
  artifacts: TaskDeliveryState['artifacts'] = []): PlanRevision {
  // A user can edit a proposed scope before approval. Never revive superseded tool or network choices.
  let execution = base.execution
  if (envelope) {
    if (envelope.task_group_id !== base.task_group_id || envelope.plan_hash !== base.hash)
      conflict('执行范围与修订基准不匹配。')
    // A projectless, two-stage plan retains its separate envelope. Never turn it into a directory proposal.
    if (base.execution || hasProjectDirectory) {
      const { runtime, working_directory, tools, network_access, external_data, max_workers } = envelope
      // Re-derive automatic targets after removals. Keep a separately edited, approved scope authoritative.
      const declared = base.execution?.workspace_inputs
      const inputs = declared && isDeepStrictEqual(planWorkspaceInputs(base.steps, declared, artifacts, tools.includes('native-read-only'), envelope.workspace_git_native), envelope.workspace_inputs)
        ? declared : envelope.workspace_inputs
      const approved = ExecutionProposalSchema.safeParse({ ...(envelope.workspace_mode && { workspace_mode: envelope.workspace_mode }),
        ...(inputs && { workspace_inputs: inputs }), runtime, working_directory, tools, network_access: network_access ?? false, external_data, max_workers })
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
  return { ...(scope.workspace_mode && { workspace_mode: scope.workspace_mode }), ...(scope.workspace_inputs && { workspace_inputs: scope.workspace_inputs }),
    runtime, tools, network_access: network_access ?? false, external_data, max_workers, permission_mode }
}

/** The approved plan is supplied separately. Keep user constraints, feedback and evidence in scope.
 * Historical plan originals stay available through the normal current-memory reader. */
export function revisionMemory(memory: MemoryContext) {
  const recent = memory.recent.filter(entry => !(entry.trust === 'context' &&
    (entry.kind === 'plan' && entry.key.startsWith('plan:') ||
      entry.kind === 'model.output' && entry.key.startsWith('planning-output:'))))
  return { ...memory, recent, ...(recent.length === memory.recent.length ? {} : { plan_entries_on_demand: memory.recent.length - recent.length }) }
}

export function revisionDelivery(state?: TaskDeliveryState): Omit<TaskDeliveryState, 'receipts' | 'previous_manifests' | 'previous_tickets'> | undefined {
  if (!state) return
  // Receipts and historical manifests are host audit records. Keep versions, failures and current release gates.
  const { receipts, previous_manifests, previous_tickets, ...current } = state
  return current
}

export function mergeRevision(base: PlanRevision, input: unknown) {
  const { revision_request, steps: edits, blocks, title, execution, ...business } = parsePlanInput(RevisionInputSchema, input, 'delta')
  const request: RevisionRequest = { ...revision_request, base_hash: revision_request.base_hash ?? base.hash, links: revision_request.links ?? [] }
  if (request.base_hash !== base.hash) conflict('修订基准已变化，请重新核对主计划。')
  const old = new Map(base.steps.map(s => [s.id, s]))
  const removed = new Set<string>(), targets = new Set<string>()
  const updates = new Map<string, (typeof edits)[number]>()
  for (const [index, step] of edits.entries()) {
    if (updates.has(step.id)) {
      const first = edits.findIndex(edit => edit.id === step.id)
      deltaConflict(`修订差量第 ${first + 1}、${index + 1} 步的编号重复。`, `steps[${index}].id`, `与 steps[${first}].id 重复，步骤编号须唯一。`)
    }
    updates.set(step.id, step)
  }
  for (const [index, link] of request.links.entries()) {
    for (const [at, id] of link.from.entries()) {
      if (!old.has(id) || removed.has(id) || updates.has(id))
        deltaConflict('取消或替换来源不存在、重复或同时被修改：' + id, `revision_request.links[${index}].from[${at}]`,
          !old.has(id) ? '来源步骤不在基准计划中。' : removed.has(id) ? '来源步骤已声明移除。' : '来源步骤同时被移除和修改。', id)
      removed.add(id)
    }
    for (const [at, id] of link.to.entries()) {
      if (old.has(id) || !updates.has(id) || targets.has(id))
        deltaConflict('替换目标须使用唯一的新步骤编号并提供定义：' + id, `revision_request.links[${index}].to[${at}]`,
          old.has(id) ? '替换目标已存在于基准计划。' : !updates.has(id) ? '替换目标没有步骤定义。' : '替换目标重复。', id)
      targets.add(id)
    }
  }
  // A release instruction belongs to its approved verification run. Never copy it into the next grant.
  const steps = [...base.steps.filter(s => !removed.has(s.id)).map(({ release_after_verification, ...s }) => {
    const edit = updates.get(s.id)
    return { ...s, ...(edit?.role && edit.role !== s.role ? { agent_id: undefined } : {}), ...edit }
  }),
    ...edits.filter(s => !old.has(s.id))]
  const scope = execution ? { ...base.execution, ...execution } : base.execution
  if (scope && typeof scope.network_access !== 'boolean') conflict('执行设定缺少已核实的联网范围。')
  const result = parsePlanInput(PlanSchema, { expected_version: 1, goal: base.goal, constraints: base.constraints,
    approach: base.approach, deliverables: base.deliverables, execution: scope, ...business, steps }, 'plan')
  const assigned = new Set<string>()
  for (const step of result.steps) {
    if (step.release_after_verification?.length && old.has(step.id) &&
        !request.actions?.some(a => a.step_id === step.id && a.action === 'reverify'))
      deltaConflict('验收后释放空闲进程须明确复验该工作项：' + step.id, 'revision_request.actions',
        '既有验收步骤声明了 release_after_verification，但没有对应的复验动作。', step.id)
  }
  for (const [index, { step_id, action, source_step_id, session }] of (request.actions ?? []).entries()) {
    const step = result.steps.find(s => s.id === step_id), before = old.get(step_id)
    const field = `revision_request.actions[${index}]`
    if (!step || assigned.has(step_id)) deltaConflict('修订动作的步骤不存在或重复：' + step_id, field + '.step_id',
      !step ? '目标步骤不在合并后的计划中。' : '同一步骤声明了多个修订动作。', step_id)
    assigned.add(step_id)
    if (action === 'keep') {
      if (!before || source_step_id || session) deltaConflict('仅能保留原工作项，不能同时要求会话操作：' + step_id,
        field, !before ? '基准计划中不存在要保留的工作项。' : '保留工作项与会话操作互斥。', step_id)
      continue
    }
    if (action === 'reverify' && !independentVerification(step)) deltaConflict('复验须指定独立验证工作项：' + step_id,
      field + '.action', '复验动作的目标不是独立验证工作项。', step_id)
    // Legacy clients may echo the same ID. A link only retires work, never transfers a transcript.
    if (source_step_id && (source_step_id !== step_id || !before))
      deltaConflict('接续来源只能是同一逻辑工作项：' + step_id, field + '.source_step_id', '接续来源与原工作项不一致。', step_id)
    if (!before && session && session !== 'new') deltaConflict('新增、拆分、合并或替换的工作项只能新建会话：' + step_id,
      field + '.session', '新工作项不存在可接续的原会话。', step_id)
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
export interface RevisionPreflight {
  previewContinuation?(group: TaskGroup, plan: PlanRevision, envelope: ExecutionEnvelope, step: PlanStep, source: Ticket): string | undefined
  recovery?(id: string): NativeRecovery | undefined
}

export function sameWorkerScope(before: PlanStep, step: PlanStep) {
  return isDeepStrictEqual([...writePaths(before)].sort(), [...writePaths(step)].sort()) &&
    isDeepStrictEqual([...(before.exclusive_resources ?? [])].sort(), [...(step.exclusive_resources ?? [])].sort())
}

/** Display host findings in the existing approval diff. A possible future
 * handoff is never permission to dispatch or to alter old evidence. */
export function previewContinuations(group: TaskGroup, base: PlanRevision, plan: PlanRevision, envelope: ExecutionEnvelope, tickets: Ticket[],
  request: RevisionRequest, policy?: RevisionPreflight) {
  if (!policy?.previewContinuation || !plan.changes) return
  const actions = plan.changes.actions ?? []
  for (const step of plan.steps) {
    const id = plan.prior_tickets?.[step.id]
    const index = actions.findIndex(a => a.step_id === step.id)
    const action = actions[index]
    if (!id) continue
    const source = tickets.find(t => t.id === id)
    if (!source) continue
    const attempt = source.assignments.at(-1)
    // Reassignment can normalize a preference to "new". Check the submitted action first.
    if (!attempt?.native && group.blocked_items?.some(b => b.kind === 'preflight' && b.ticket_id === id &&
        b.diagnostic?.code === 'native_binding_changed') &&
        !request.actions?.some(a => a.step_id === step.id && a.session === 'new' && a.action !== 'keep'))
      deltaConflict('原工作项在接续前已暂停，请明确选择新建会话：' + step.id,
        'revision_request.actions', '请为暂停的工作项明确指定 session=new。', step.id)
    if (action?.session === 'new' || !action?.session && !attempt?.native) continue
    // A revision receives a new grant. Its private tree can never be the
    // previous authorized generation, even for the same logical step.
    if (attempt?.native && (attempt.native.workspace || envelope.workspace_mode)) {
      const note = '宿主接续预检（' + step.id + '）修订将使用新授权，不能跨目录续写历史版本。'
      if (action?.session === 'resume')
        deltaConflict(note, 'revision_request.actions[' + index + '].session', '请核对已交内容并明确选择新建会话。', step.id)
      if (!action && source.ended?.outcome === 'completed' && attempt.native.state === 'completed') {
        plan.changes.reason += '\n' + note + '批准后将新建会话。'
        continue
      }
      if (action && (source.ended?.outcome === 'completed' && attempt.native.state === 'completed' ||
          !source.ended && reportedBlock(source, key => policy.recovery?.(key)))) {
        actions[index] = { ...action, session: 'new', reason: [action.reason, note + '批准后将新建会话。'].filter(Boolean).join('\n') }
        continue
      }
    }
    const before = base.steps.find(s => s.id === step.id)
    if (before && attempt?.native && action && !sameWorkerScope(before, step)) {
      if (action.session === 'resume')
        deltaConflict('写入范围或独占资源已变化，不能严格接续原会话：' + step.id,
          'revision_request.actions[' + index + '].session', '请保留原范围或明确选择新建会话。', step.id)
      // Only a completed result or a returned report may propose a fresh session.
      // Never turn a failed load or a cancelled operation into an explicit restart.
      if (action.session === 'prefer_resume' && (source.ended?.outcome === 'completed' && attempt.native.state === 'completed' ||
          !source.ended && reportedBlock(source, key => policy.recovery?.(key)))) {
        const note = '宿主接续预检（' + step.id + '）写入范围或独占资源已变化，批准后将新建会话。'
        actions[index] = { ...action, session: 'new', reason: [action.reason, note].filter(Boolean).join('\n') }
        continue
      }
    }
    const reason = policy.previewContinuation(group, plan, envelope, step, source)
    if (!reason) continue
    const note = '宿主接续预检（' + step.id + '）' + reason
    if (action) action.reason = [action.reason, note].filter(Boolean).join('\n')
    else plan.changes.reason += '\n' + note
  }
}

export const executionBoundary = (e: ExecutionScope) => [e.working_directory, e.tools, e.permission_mode, e.environment,
  e.network_access, e.external_data, ...e.workspace_mode ? [e.workspace_mode] : [], ...e.workspace_access ? [e.workspace_access] : [],
  ...e.workspace_policy ? [e.workspace_policy] : [], ...e.workspace_git_native ? ['git-native'] : [], ...e.verification_reports ? [e.verification_reports] : [],
  ...e.workspace_inputs ? [e.workspace_inputs] : []]
const binding = (e: ExecutionEnvelope, id: string) => e.bindings?.find(b => b.step_id === id)?.configuration
/** Keep diagnostic probes in settings, outside new executable snapshots. */
export function executableBinding(entry: NonNullable<ExecutionEnvelope['bindings']>[number]) {
  if (!entry.configuration.runtime.last_check) return entry
  const { last_check, ...runtime } = entry.configuration.runtime
  return { ...entry, configuration: { ...entry.configuration, runtime } }
}
export function sameStepBinding(before: ExecutionEnvelope, after: ExecutionEnvelope, id: string) {
  const entry = (scope: ExecutionEnvelope) => {
    const row = scope.bindings?.find(b => b.step_id === id)
    return row && JSON.parse(JSON.stringify(executableBinding(row)))
  }
  return isDeepStrictEqual(entry(before), entry(after))
}

export function unstarted(ticket: Ticket) {
  return !ticket.ended && ticket.assignments.every(a => a.state === 'pending' && !a.native && !a.startedAt &&
    !a.deliveredAt && !a.idleAt && !a.endedAt && !a.report && !a.resumeThreadId && !a.freshAfter && !a.reworkFeedback)
}

/** Dependents include recorded handoffs even when later plans no longer mention those paths. */
export function revisionImpact(base: PlanRevision, next: PlanRevision, request: RevisionRequest, tickets: Ticket[],
  state: TaskDeliveryState, oldScope: ExecutionEnvelope, newScope: ExecutionEnvelope) {
  const changed = new Set<string>(), removed = request.links.flatMap(link => link.from)
  const rebound: string[] = []
  const prior = new Map(tickets.filter(t => !t.cluster?.supplement).map(t => [t.cluster!.stepId, t]))
  const actions = new Map(request.actions?.map(action => [action.step_id, action]))
  for (const step of next.steps) {
    const old = base.steps.find(s => s.id === step.id), action = actions.get(step.id)
    // Older controllers expressed a local change only by upserting that step.
    // Never infer intent from plan text, current runtime versions or historical bindings.
    const reassigned = old && (binding(oldScope, step.id)?.agent.id ?? old.agent_id) !==
      (binding(newScope, step.id)?.agent.id ?? step.agent_id)
    const edited = old && (!isDeepStrictEqual(semantics(old), semantics(step)) || reassigned)
    if (reassigned && action?.session === 'resume') deltaConflict('更换责任成员时不能要求严格接续原会话：' + step.id,
      'revision_request.actions', '成员变更与严格接续原会话冲突。', step.id)
    if (reassigned && action && action.action !== 'keep') actions.set(step.id, { ...action, session: 'new' })
    const previous = prior.get(step.id)
    const stopped = previous?.ended && previous.ended.outcome !== 'completed'
    // Older plans could resubmit a stopped task for approval. Never display those restarts as retained work.
    if (old && (!previous || stopped) && request.actions && (!action || action.action === 'keep'))
      deltaConflict('原工作项没有可沿用的执行结果，请明确选择修改、复验或取消：' + step.id,
        'revision_request.actions', '声明保留的工作项没有可沿用的执行结果。', step.id)
    if (!old || !previous || stopped || (request.actions ? action && action.action !== 'keep' : edited)) {
      changed.add(step.id)
      continue
    }
    if (edited) deltaConflict('保留的工作项定义发生变化，请明确指定修改或复验：' + step.id,
      'revision_request.actions', '声明保留的工作项定义或成员发生变化。', step.id)
    const ticket = previous
    if (ticket.ended) continue
    if (!sameStepBinding(oldScope, newScope, step.id)) {
      if (!unstarted(ticket) || base.prior_tickets?.[step.id])
        conflict('原工作项有历史操作或接续来源，成员绑定已变化，请明确修订并核实会话：' + step.id)
      changed.add(step.id)
      rebound.push(step.id)
      actions.delete(step.id)
    } else if (ticket.assignments.some(a => a.native && ['running', 'starting'].includes(a.native.state)) &&
      !isDeepStrictEqual(executionBoundary(oldScope), executionBoundary(newScope)))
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
    ...(rebound.length && { rebound_steps: rebound }),
    changes: { ...request, ...(request.actions && { actions: [...actions.values()] }), changed: [...changed], downstream, preserved, removed,
      reason: rebound.length ? request.reason + '\n以下未启动工作项的执行绑定已变化，确认后按新绑定派工：' + rebound.join('、') : request.reason },
    inherited_tickets: Object.fromEntries(inherit) as Record<string, string>,
    prior_tickets: Object.fromEntries(priorTickets) as Record<string, string>,
    baseline: [...prior].map(([step_id, t]) => ({ step_id, ticket_id: t.id, attempts: t.assignments.length, outcome: t.ended?.outcome })),
  }
}
