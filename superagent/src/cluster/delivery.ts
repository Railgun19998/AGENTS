/** Host-owned path versions, provenance and acceptance gates. Ready never proves acceptance. */
import { createHash, randomUUID } from 'node:crypto'
import { isVerificationReportPath } from './verification-directory.ts'
import { artifactEnvelope, integrationHead, publicationCurrent, verificationWorkspace } from './workspace-integration.ts'
import { sameWorkspaceInputs } from './workspace-inputs.ts'
import { reportArtifact, reportBasis, reportSource, reportsOnly, staleReport } from './workspace-reports.ts'
import { checkReviewTargets, emptyReview, rejectReference } from './verification-scope.ts'
import { independentVerification, writePaths, type ExecutionEnvelope } from './model.ts'
import { extname } from 'node:path'
import type { Repositories } from '../core/ports.ts'
import type { Assignment, Ticket } from '../core/model.ts'
import { ClusterError, type TaskGroup } from './model.ts'
import { verifiedRevision, DeliveryOutputSchema, type DeliveryArtifact, type DeliveryFile, type TaskDeliveryState, type DeliveryOutput, type DeliveryOptions } from './delivery-model.ts'
import { reviewedHandoff, stillReviewed } from './receipt-review.ts'
import { currentTarget, evaluateAcceptance, previousFailures, supplementalIncident, verifiedPartial } from './acceptance.ts'
import { matchesProposal, spent, verificationRound, type SupplementProposal } from './verification-round.ts'
import { executionBoundary } from './plan-revision.ts'
import { digest, workerInputHash } from './engine.ts'
import { executionPlan, currentEvidence, currentTicket, ticketPlan } from './continuity.ts'
import { readiness, rounds, stalled } from './branch-scheduling.ts'
import type { VerificationWindow } from './verification-window.ts'
import { invalidReportProofs } from './verifier-report-review.ts'
import { verificationProcesses } from './worker-process.ts'
import { localFile } from './visuals.ts'
import type { VisualBlock } from './visual-model.ts'
import { canonical, fileError, fileIdentity, fileObjectId, fileRootId, fingerprint, isWithin, locateFile, normalizeFilePath, workingFile, type FileState } from './file-storage.ts'
import { editableInputs, HandoffFileError, projectHostPath, projectRuntimePath, projectFileScope, pathsOverlap } from './file-handoff.ts'
import type { PlanRevision, PlanStep } from './model.ts'
import { planError } from './plan-correction.ts'
import { readHandoff, stableRead } from './stable-read.ts'
import { FileResponse, StreamFileResponse, fileHeaders } from '../app/file-response.ts'

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const office: Record<string, string> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

/** Handoffs offer one version per path. A historical reference must never hide a newer version. */
function latestVersions(artifacts: DeliveryArtifact[], include: (file: DeliveryArtifact) => boolean) {
  const latest = new Map<string, DeliveryArtifact>()
  for (const file of artifacts) if (include(file))
    latest.set(file.path?.toLowerCase() ?? file.source_key ?? 'report:' + file.ticket_id, file)
  return latest
}

const handoffLimit = 100
function checkHandoffBudget(step: PlanStep, inputs: string[], reports: string[], planning: boolean) {
  const combined = new Set(step.reuse_artifact_ids), reused = combined.size
  for (const id of step.reference_artifact_ids ?? []) combined.add(id)
  const references = combined.size - reused
  for (const id of inputs) combined.add(id)
  const files = combined.size - reused - references
  for (const id of reports) combined.add(id)
  if (combined.size <= handoffLimit) return
  const message = `交接共 ${combined.size} 项，超过 ${handoffLimit} 项。输入 ${files}、复用 ${reused}、参考 ${references}、自动追加摘要 ${combined.size - files - reused - references}。请拆分步骤并保留必验范围。`
  const error = new ClusterError(409, planning ? 'handoff_limit' : 'budget_exhausted', `步骤 ${step.id} ${message}`)
  throw planning ? planError(error, { stepId: step.id, field: 'input_files', message }) : error
}

function checkInputReferences(steps: PlanStep[], latest: Map<string, DeliveryArtifact>,
  matches: (file: DeliveryArtifact, from: string) => boolean) {
  const conflicts: string[] = []
  const label = (id: string) => /^[a-zA-Z0-9_-]{1,64}$/.test(id) ? id : '（标识已省略）'
  let first: { step: string; source: string; path: string } | undefined
  for (const step of steps) {
    if (!step.reference_artifact_ids?.length || !step.input_files?.length) continue
    const pairs: string[] = []
    for (const [index, input] of step.input_files.entries()) {
      const path = normalizeFilePath(input.path)
      const file = latest.get(path.toLowerCase())
      if (!file?.path) continue
      const ref = step.reference_artifact_ids.indexOf(file.id)
      if (ref < 0 || !matches(file, input.from_step)) continue
      first ??= { step: label(step.id), source: label(input.from_step), path }
      pairs.push(index + '/' + ref)
    }
    if (pairs.length) conflicts.push(label(step.id) + ' [' + pairs.join(', ') + ']')
  }
  if (!first) return
  // Give the correction call indexed conflicts across steps without forwarding project paths or file contents.
  throw planError(new ClusterError(409, 'handoff_reference_conflict',
    `步骤 ${first.step} 要求从 ${first.source} 接收“${first.path}”，但同一版本也被列为仅供参考，无法交接。请核对输入和参考范围后重新确认计划。`),
    { stepId: first.step, field: 'input_files', message: `必需输入与仅供参考指向同一成果版本，首项来源 ${first.source}。各步骤的 input_files/reference_artifact_ids 下标对为 ${conflicts.join('，')}` })
}

/** Verify the original input IDs and reports, including their order and content.
 * No file is read from its current (possibly overwritten) path for this snapshot. */
export function recordedInputs(repo: Repositories, group: TaskGroup, files: DeliveryArtifact[], attempt: Assignment) {
  const ids = attempt.input_artifact_ids
  if (!ids?.length || !attempt.input_snapshot || new Set(ids).size !== ids.length) return
  const byId = new Map(files.map(file => [file.id, file]))
  const inputs = ids.flatMap(id => byId.get(id) ?? [])
  const reports = (attempt.input_reports ?? []).flatMap(row => {
    const t = repo.tickets.get(row.ticket_id), report = t?.assignments.find(a => a.id === row.assignment_id)?.report
    return t?.cluster?.taskGroupId === group.id && report ? [{ step_id: t.cluster.stepId, report }] : []
  })
  if (inputs.length === ids.length && reports.length === (attempt.input_reports?.length ?? 0) &&
      workerInputHash(inputs, reports) === attempt.input_snapshot) return inputs
}

export function receivedVersion(repo: Repositories, group: TaskGroup, ticket: Ticket, attempt: Assignment, file: DeliveryArtifact, producer: string) {
  // Original runtime journal entries can be split across several chunks.
  let text = ''
  for (;;) {
    const entry = repo.memory?.entries.find?.(group.id, 'worker:' + attempt.id + ':file-handoff:' + text.length)
    if (!entry) break
    if (entry.actor !== 'runtime' || entry.kind !== 'file.handoff' || entry.task_group_id !== group.id ||
        entry.ticket_id !== ticket.id || entry.plan_hash !== ticket.cluster?.planHash || entry.assignment_id !== attempt.id ||
        !entry.content || entry.hash !== 'sha256:' + sha(Buffer.from(entry.content))) return false
    text += entry.content
  }
  try {
    const rows = JSON.parse(text).inputs.filter((r: { artifact_id: string }) => r.artifact_id === file.id)
    const r = rows[0]
    return rows.length === 1 && r.state === 'ready' && r.purpose !== 'reference' && r.source_step === producer && r.source_ticket_id === file.ticket_id &&
      r.source_assignment_id === file.assignment_id && r.plan_hash === file.plan_hash && r.revision === file.revision &&
      r.sha256 === file.sha256 && r.bytes === file.bytes && r.relative_path === file.path && r.root_id === file.file?.root_id
  } catch { return false }
}

/** Also used for pre-link databases. Recheck the proof even when revised_from is present. */
export function revisionParent(repo: Repositories, group: TaskGroup, files: DeliveryArtifact[], output: DeliveryArtifact, registering = false) {
  const records = repo.cluster!, ticket = repo.tickets.get(output.ticket_id)
  const attempt = ticket?.assignments.find(a => a.id === output.assignment_id)
  const execution = attempt?.native?.execution
  if (!ticket?.cluster || ticket.cluster.taskGroupId !== group.id || ticket.cluster.supplement ||
      ticket.cluster.planHash !== output.plan_hash || !execution || !attempt?.input_artifact_ids?.length ||
      !output.file || output.file.relative_path !== output.path || !output.path || output.revision < 2) return
  if (!registering && (ticket.ended?.outcome !== 'completed' || attempt.state !== 'ended' || attempt.report?.state !== 'ready' ||
      attempt.native?.state !== 'completed' || attempt.native.exit_unknown || attempt.native.requests?.some(r => r.state === 'pending'))) return
  const plan = executionPlan(records, ticket, attempt), scope = records.envelopes.get(execution.envelope_id)
  const step = plan?.steps.find(s => s.id === ticket.cluster!.stepId)
  const grant = records.grants.get(execution.grant_id)
  const member = scope?.bindings?.find(b => b.step_id === step?.id)?.configuration
  if (!plan || !step || !scope || !grant || !member || member.agent.id !== output.agent_id ||
      digest(member) !== attempt.native?.configuration_hash || digest(executionBoundary(scope)) !== digest(executionBoundary(grant.scope)) ||
      !records.approvals.list(group.id).some(a => a.id === grant.approval_id && a.task_group_id === group.id && a.actor === group.owner &&
        a.stage === 'execution' && a.decision === 'approve' && a.target_hash === scope.hash)) return
  const inputs = recordedInputs(repo, group, files, attempt)
  if (!inputs) return
  const matches = inputs.filter(f => f.path === output.path && f.file?.root_id === output.file!.root_id)
  const file = matches[0]
  if (matches.length !== 1 || !file || file.revision >= output.revision || output.revised_from && output.revised_from !== file.id) return
  const source = repo.tickets.get(file.ticket_id), producer = source?.cluster?.stepId
  if (!producer || producer === step.id || source.cluster?.taskGroupId !== group.id || source.cluster.planHash !== file.plan_hash ||
      !ticketPlan(plan, source, id => records.plans.get(id)) ||
      source.ended?.outcome !== 'completed' || !source.assignments.some(a => a.id === file.assignment_id && a.report?.state === 'ready') ||
      !step.input_files?.some(i => normalizeFilePath(i.path).toLowerCase() === file.path!.toLowerCase() && i.from_step === producer)) return
  try {
    if (editableInputs(step, scope, [file]).length && receivedVersion(repo, group, ticket, attempt, file, producer)) return file
  } catch {
    // An unavailable directory or unsafe alias cannot establish a historical relation.
    return
  }
}

/** Registers immutable result versions and validates independently sourced acceptance before delivery. */
export class TaskDelivery {
  constructor(private readonly repo: Repositories, private readonly now: () => string) {}
  state(id: string): TaskDeliveryState {
    const state = this.repo.cluster!.deliveries.get(id) ?? { artifacts: [], checks: [] }
    // Older completed rounds predate the archive marker. Their approvals still identify the frozen history.
    const previous = this.repo.cluster!.approvals.list(id).filter(item => item.stage === 'delivery' && item.decision === 'approve').at(-1)
    if (!state.archived_artifact_ids && previous && !state.manifest?.confirmed_at)
      state.archived_artifact_ids = state.artifacts.filter(item => item.created_at <= previous.at).map(item => item.id)
    // Reconcile pre-fix tasks on read as well: an abandoned plan need not have completed to be history.
    const group = this.repo.cluster!.groups.get(id), plan = group?.plan_id && this.repo.cluster!.plans.get(group.plan_id)
    if (plan) {
      const reused = new Set(plan.steps.flatMap(step => step.reuse_artifact_ids ?? []))
      state.archived_artifact_ids = [...new Set([...state.archived_artifact_ids ?? [],
        ...state.artifacts.filter(item => !currentEvidence(group, plan.hash, item) && !reused.has(item.id)).map(item => item.id)])]
    }
    return state
  }
  private save(id: string, state: TaskDeliveryState) { this.repo.cluster!.deliveries.save(id, state) }
  /** Part of the version switch transaction. Never relabel an old check or move an old ticket. */
  revise(group: TaskGroup, reused: string[]) {
    const state = this.repo.cluster!.deliveries.get(group.id)
    if (!state) return
    const plan = this.repo.cluster!.plans.get(group.plan_id!)!
    for (const id of group.ticket_ids) {
      const current = this.repo.tickets.get(id)
      if (!currentTicket(group, plan.hash, current) || current.cluster.supplement) continue
      const previousId = plan.prior_tickets?.[current.cluster.stepId]
      const prior = previousId && this.repo.tickets.get(previousId)
      if (prior && prior.id !== id && prior.cluster?.taskGroupId === group.id && prior.cluster.stepId === current.cluster.stepId) {
        // A superseded, never-started revision produced no report. Keep the
        // plan's immediate predecessor, but link delivery to the last real report.
        const earlierId = plan.inherited_publication && state.previous_tickets?.[prior.id]
        const earlier = earlierId && this.repo.tickets.get(earlierId)
        const skipped = earlier && earlier.cluster?.taskGroupId === group.id && earlier.cluster.stepId === prior.cluster.stepId &&
          prior.assignments.every(a => !a.native && !a.startedAt && !a.deliveredAt && !a.report) &&
          state.artifacts.some(f => f.ticket_id === earlier.id && reportArtifact(f))
        const previous = state.previous_tickets ??= {}
        previous[id] = skipped ? earlier.id : prior.id
      }
    }
    state.archived_artifact_ids = state.artifacts.filter(file =>
      !currentEvidence(group, plan.hash, file) && !reused.includes(file.id)).map(file => file.id)
    if (state.manifest) (state.previous_manifests ??= []).push(state.manifest)
    delete state.manifest
    delete state.rejection
    this.save(group.id, state)
  }
  invalidate(id: string, newRound = false, reused: string[] = []): void {
    const state = this.state(id)
    if (newRound) state.archived_artifact_ids = state.artifacts.filter(item => !reused.includes(item.id)).map(item => item.id)
    delete state.manifest; this.save(id, state)
  }
  private latest(id: string) {
    const state = this.state(id), archived = new Set(state.archived_artifact_ids)
    return latestVersions(state.artifacts, file => !archived.has(file.id))
  }
  /** Only latest versions are offered; old metadata/checks remain, without promising historical bytes. */
  candidates(id: string): DeliveryArtifact[] {
    return [...this.latest(id).values()]
  }
  /** Project real inherited IDs first. A declaration for a future output cannot alias an old version. */
  checkPlanHandoffs(plan: PlanRevision, inherited: DeliveryArtifact[] = []) {
    const byId = new Map(plan.steps.map(s => [s.id, s]))
    for (const step of plan.steps) {
      const retained = plan.inherited_tickets?.[step.id]
      if (retained && this.repo.tickets.get(retained)?.ended?.outcome === 'completed') continue
      const inputs: string[] = [], reports: string[] = []
      const sourceFiles = (source: string) => inherited.filter(f => f.ticket_id === plan.inherited_tickets?.[source])
      const add = (source: string, path: string) => {
        const key = normalizeFilePath(path).toLowerCase()
        inputs.push(sourceFiles(source).find(f => f.path?.toLowerCase() === key)?.id ?? 'path:' + key)
      }
      for (const input of step.input_files ?? []) add(input.from_step, input.path)
      const upstream = new Set(step.depends_on)
      if (!step.input_files) {
        for (const id of upstream) for (const ancestor of byId.get(id)?.depends_on ?? []) upstream.add(ancestor)
        // Older independent steps receive every *existing* candidate, even outside their dependencies.
        for (const file of inherited) if (independentVerification(step) ||
          upstream.has(this.repo.tickets.get(file.ticket_id)?.cluster?.stepId ?? ''))
          (file.source_key === 'report:' + file.ticket_id ? reports : inputs).push(file.id)
      }
      for (const id of upstream) {
        const source = byId.get(id)
        if (!source || independentVerification(source)) continue
        const existing = sourceFiles(id)
        if (!step.input_files) for (const path of source.output_files ?? []) add(id, path)
        if (!step.input_files || independentVerification(step)) {
          const summary = existing.find(f => f.source_key === 'report:' + f.ticket_id)
          if (summary) reports.push(summary.id)
          else if (!existing.length && source.output_files?.length === 0) reports.push('summary:' + id)
        }
      }
      checkHandoffBudget(step, inputs, reports, true)
    }
  }
  /** Project the archive boundary in revise(). A replaced producer may publish a new file at the same path. */
  checkRevisionInputs(group: TaskGroup, plan: PlanRevision, reused: string[]) {
    const inherited = new Set(Object.values(plan.inherited_tickets ?? {})), reusedIds = new Set(reused)
    const retained = (file: DeliveryArtifact) => inherited.has(file.ticket_id) && currentEvidence(group, plan.changes!.base_hash, file)
    const latest = latestVersions(this.state(group.id).artifacts, file => retained(file) || reusedIds.has(file.id))
    this.checkPlanHandoffs(plan, [...latest.values()].filter(retained))
    checkInputReferences(plan.steps, latest, (file, from) => retained(file) && plan.inherited_tickets?.[from] === file.ticket_id &&
      this.repo.tickets.get(file.ticket_id)?.cluster?.stepId === from)
  }
  /** Preview, approval and verifier launch must agree on the exact published inputs.
   * A completed plan's grant is provenance only, never permission to run again. */
  inheritedPublication(group: TaskGroup, plan: PlanRevision, envelope: ExecutionEnvelope) {
    if (envelope.workspace_mode !== 'isolated' || !plan.changes) return
    const retained = new Set(Object.values(plan.inherited_tickets ?? {}))
    const files = this.candidates(group.id).filter(f => f.path && retained.has(f.ticket_id))
    if (!files.length) return
    const head = integrationHead(this.repo, group.id)
    // Pending writers and conflicts still follow their own integration path.
    if (head?.state !== 'published') return
    if (!sameWorkspaceInputs(head.inputPaths, envelope.workspace_inputs))
      throw new ClusterError(409, 'workspace_changed', '工作区输入范围已变化。沿用已写回的文件时请保留原输入范围，或将受影响的制作和验收步骤一起修订。')
    if (!plan.steps.some(s => independentVerification(s) && !plan.inherited_tickets?.[s.id])) return
    const invalid = () => new ClusterError(409, 'workspace_changed',
      '沿用的文件、来源或项目依赖已变化，请核对原件并决定是否重新制作。')
    if (head.taskId !== group.id || head.owner !== group.owner || head.projectId !== group.project_id ||
        head.root !== canonical(envelope.working_directory) ||
        !publicationCurrent(this.repo, head)) throw invalid()
    const versions = files.map(file => {
      const ticket = this.repo.tickets.get(file.ticket_id)
      const entry = file.file, path = entry?.relative_path
      if (!ticket?.cluster || plan.inherited_tickets?.[ticket.cluster.stepId] !== ticket.id ||
          !ticketPlan(plan, ticket, key => this.repo.cluster!.plans.get(key)) || !this.completedSource(ticket, file) ||
          ticket.cluster.planHash !== file.plan_hash || !entry || !path || entry.invalidated_at !== undefined ||
          entry.root_id !== fileRootId(head.root, 'project') || head.mapping?.[path]?.actual !== entry.object_id ||
          head.manifest[path]?.sha256 !== file.sha256 || head.manifest[path]?.bytes !== file.bytes) throw invalid()
      this.assertUnchanged(group, file, false)
      return [file.id, file.ticket_id, file.assignment_id, file.revision, path, entry.object_id, file.sha256]
    })
    const basis = digest([head.id, head.digest, head.grantId, head.rootId, versions])
    // Another approved revision may supersede the plan before its first review.
    // It can carry forward only the exact publication and versions it approved.
    if (head.planHash !== plan.changes.base_hash) {
      const base = plan.previous_plan_id && this.repo.cluster!.plans.get(plan.previous_plan_id)
      if (!base || base.task_group_id !== group.id || base.hash !== plan.changes.base_hash ||
          base.inherited_publication?.id !== head.id || base.inherited_publication.basis !== basis) throw invalid()
    }
    return { id: head.id, basis }
  }
  /** Older approved plans may predate the revision check. Keep their declarations immutable. */
  checkStepReferences(group: TaskGroup, plan: PlanRevision, step: PlanStep, latest?: Map<string, DeliveryArtifact>) {
    if (!step.reference_artifact_ids?.length || !step.input_files?.length) return
    checkInputReferences([step], latest ?? this.latest(group.id), (file, from) => currentEvidence(group, plan.hash, file) &&
      this.repo.tickets.get(file.ticket_id)?.cluster?.stepId === from)
  }
  completedSource(ticket: Ticket | undefined, file: DeliveryArtifact) {
    if (!ticket || ticket.ended?.outcome !== 'completed') return false
    const current = ticket.assignments.at(-1)
    return current?.id === file.assignment_id || !!(current?.reworkFeedback && file.file && ticket.cluster?.planHash === file.plan_hash
      && ticket.assignments.some(a => a.id === file.assignment_id && a.state === 'ended' && a.report?.state === 'ready'))
  }
  unchangedOutputs(ticket: Ticket) {
    const group = this.repo.cluster!.groups.get(ticket.cluster!.taskGroupId)!
    if (!ticket.assignments.at(-1)?.reworkFeedback) return []
    return this.candidates(group.id).filter(file => {
      if (!file.file || file.file.invalidated_at !== undefined || rounds(group).some(r => r.processed.includes(ticket.id) && r.invalidated.includes(file.id)) || file.ticket_id !== ticket.id || file.plan_hash !== ticket.cluster!.planHash
        || !ticket.assignments.some(a => a.id === file.assignment_id && a.state === 'ended' && a.report?.state === 'ready')) return false
      const location = artifactEnvelope(this.repo, group)
      if (location.workspace_mode && file.file.root_id !== fileRootId(location.working_directory, 'project')) return false
      const current = fingerprint(this.path(group, file))
      return current.sha256 === file.sha256 && current.bytes === file.bytes && (!file.file.object_id || file.file.object_id === fileObjectId(this.path(group, file)))
    })
  }
  capture(ticket: Ticket, assignmentId: string, output: { summary: string; delivery?: unknown; blocks?: VisualBlock[]; verification?: VerificationWindow }, legacy = false): void {
    const cluster = ticket.cluster!, group = this.repo.cluster!.groups.get(cluster.taskGroupId)!
    const assignment = ticket.assignments.at(-1)!
    if (assignment.id !== assignmentId || (legacy ? ticket.ended?.outcome !== 'completed' : !!ticket.ended) || group.plan_id === undefined) throw new ClusterError(409, 'delivery_source_expired', '成果来源工作项已失效。')
    const envelope = artifactEnvelope(this.repo, group)
    if (!envelope || envelope.plan_hash !== this.repo.cluster!.plans.get(group.plan_id)?.hash
      || !currentTicket(group, envelope.plan_hash, ticket)) throw new ClusterError(409, 'delivery_source_expired', '计划或执行范围已变化。')
    const agent = cluster.supplement?.binding.configuration.agent ?? envelope.bindings?.find(item => item.step_id === cluster.stepId)?.configuration.agent
    if (!agent) throw new ClusterError(409, 'delivery_binding_missing', '缺少成果来源的 Agent 配置。')
    const state = this.state(group.id), structured = output.delivery === undefined ? undefined : DeliveryOutputSchema.parse(output.delivery)
    const step = cluster.supplement?.step ?? this.repo.cluster!.plans.get(group.plan_id)?.steps.find(step => step.id === cluster.stepId)
    if (structured?.workspace_checks) {
      const c = envelope.workspace_mode === 'isolated' && verificationWorkspace(this.repo, group, this.repo.cluster!.envelopes.get(group.envelope_id!)!)
      if (!step || !independentVerification(step) || !c || cluster.supplement && c.id !== cluster.supplement.round?.workspace?.id ||
          new Set(structured.workspace_checks.map(check => check.path)).size !== structured.workspace_checks.length ||
          structured.workspace_checks.some(check => check.digest !== c.digest || !c.paths.includes(check.path) ||
            check.state !== (c.manifest[check.path]?.kind ?? 'absent')))
        throw new ClusterError(409, 'verification_scope', '目录或删除核验必须属于本次独立验收的冻结版本。')
    }
    if (step && independentVerification(step)) {
      if (agent.role !== 'verifier') throw new ClusterError(409, 'verification_role_required', '独立验收必须来自已绑定的验证成员。')
      if (structured?.files.length) throw new ClusterError(400, 'verifier_changed_artifacts', '验证角色应提交验收记录，不能同时制作交付成果。')
      if (state.receipts?.some(r => r.assignment_id === assignmentId)) return
      this.captureReview(group, ticket, step, agent.id, state, output.summary, structured, output.verification)
    } else {
      if (state.artifacts.some(item => item.assignment_id === assignmentId)) return
      if (structured && (structured.checks.length || structured.scenarios?.length || structured.incident_reviews?.length
        || structured.retained_check_ids?.length || structured.runtime_changes?.length))
        throw new ClusterError(400, 'verification_role_required', '独立验收记录必须由计划中的验证角色提交。')
      const files: { path: string; name: string; artifact_id?: string }[] = structured?.files.length ? structured.files : (output.blocks ?? []).flatMap(block =>
        block.type === 'file' && !block.error && block.artifact_id ? [{ path: /^(?:artifact:|data:|https?:)/i.test(block.source) ? '' : block.source,
          name: block.name, artifact_id: block.artifact_id }] : [])
      if (files.length > 24) throw new ClusterError(400, 'delivery_limit', '单次成果最多 24 个文件。')
      const retained = this.unchangedOutputs(ticket)
      const previousId = state.previous_tickets?.[ticket.id]
      const previous = previousId ? this.repo.tickets.get(previousId) : undefined
      const sources = files.length || retained.length ? files : [{ path: '', name: ticket.title + '.txt' }]
      for (const source of sources) {
        // Replaying the same native result must not make new versions or replace verification evidence.
        const resource = 'artifact_id' in source && source.artifact_id ? this.repo.cluster!.deliveries.visual(source.artifact_id) : undefined
        if (resource && (resource.owner !== group.owner || resource.scope_id !== group.id)) throw new ClusterError(403, 'delivery_scope', '成果资源不属于当前任务。')
        if (resource?.file && resource.file.root_id !== fileRootId(envelope.working_directory!, 'project')) throw new ClusterError(403, 'delivery_scope', '成果资源不属于本次执行目录。')
        const location = source.path || resource?.file ? locateFile(envelope.working_directory!, projectHostPath(envelope.working_directory!, source.path || resource!.file!.relative_path, envelope.environment)) : undefined
        if (location && isVerificationReportPath(location.relative_path))
          throw new ClusterError(409, 'verification_scope', '验收报告不能登记为制作成果。')
        const object_id = location ? fileObjectId(location.path) : undefined
        const registered = location ? fingerprint(location.path) : undefined
        if (location && fileObjectId(location.path) !== object_id)
          throw new ClusterError(409, 'changed_during_read', '登记期间文件被替换。')
        const file = location ? { data: Buffer.alloc(0), mediaType: location.media_type, name: source.name, path: location.relative_path }
          : { data: resource ? Buffer.from(resource.data, 'base64') : Buffer.from(output.summary), mediaType: resource?.media_type ?? 'text/plain', name: source.name, path: '' }
        const sourceKey = file.path.toLowerCase() || (resource ? `inline:${source.name.toLowerCase()}` : `report:${ticket.id}`)
        if (retained.some(a => a.source_key === sourceKey)) continue
        if (state.artifacts.some(item => item.assignment_id === assignmentId && item.source_key === sourceKey)) continue
        const prior = state.artifacts.findLast(item => {
          const owner = item.ticket_id === ticket.id ? ticket : item.ticket_id === previous?.id ? previous : undefined
          return owner && item.plan_hash === owner.cluster?.planHash &&
            (item.source_key === sourceKey || sourceKey === 'report:' + ticket.id && item.source_key === 'report:' + owner.id) &&
            owner.assignments.some(a => a.id === item.assignment_id && a.report?.state === 'ready')
        })
        const artifact: DeliveryArtifact = { id: randomUUID(), name: source.name, source_key: sourceKey, ...(file.path ? { path: file.path } : {}),
          ...(prior && { replaces: prior.id }),
          revision: 1 + Math.max(prior?.revision ?? 0, state.artifacts.filter(item => item.source_key === sourceKey).length),
          sha256: registered?.sha256 ?? sha(file.data), bytes: registered?.bytes ?? file.data.length, media_type: office[extname(source.path).toLowerCase()] ?? file.mediaType,
          ...(location ? { file: { root_id: fileRootId(envelope.working_directory!, 'project'), relative_path: location.relative_path, state: 'ready' as const, object_id, observed_identity: fileIdentity(location.path) } } : {}),
          ticket_id: ticket.id, assignment_id: assignmentId, agent_id: agent.id, plan_hash: cluster.planHash, created_at: this.now() }
        if (artifact.file && step?.input_files?.length) {
          const parent = revisionParent(this.repo, group, state.artifacts, artifact, true)
          if (parent) artifact.revised_from = parent.id
        }
        this.repo.cluster!.deliveries.addFile({ ...artifact, task_group_id: group.id, owner: group.owner, data: file.data.toString('base64') })
        state.artifacts.push(artifact)
      }
    }
    delete state.manifest; this.save(group.id, state)
  }
  /** Preserve host observations independently of the worker's registration transaction.
   * This never creates a receipt, scenario, verdict or other evidence of success. */
  recordIncidents(ticketId: string, assignmentId: string, window: VerificationWindow) {
    if (!window.incidents.length) return
    const ticket = this.repo.tickets.get(ticketId), link = ticket?.cluster
    if (!ticket || !link || ticket.ended || ticket.assignments.at(-1)?.id !== assignmentId) return
    const group = this.repo.cluster!.groups.get(link.taskGroupId)
    if (!group) return
    const grant = group.grant_id && this.repo.cluster!.grants.get(group.grant_id)
    if (!grant || grant.revoked_at || grant.task_group_id !== group.id || !currentTicket(group, grant.plan_hash, ticket)
      || this.repo.cluster!.plans.get(group.plan_id!)?.hash !== grant.plan_hash) return
    const envelope = artifactEnvelope(this.repo, group)
    const agent = (link.supplement?.binding ?? envelope?.bindings?.find(b => b.step_id === link.stepId))?.configuration.agent
    if (!agent || agent.role !== 'verifier' || envelope?.plan_hash !== grant.plan_hash || envelope.hash !== grant.envelope_hash) return
    const state = this.state(group.id)
    if (state.incidents?.some(i => i.assignment_id === assignmentId)) return
    for (const event of window.incidents) (state.incidents ??= []).push({ ...event, id: randomUUID(),
      ticket_id: ticketId, assignment_id: assignmentId, agent_id: agent.id, plan_hash: link.planHash, created_at: this.now() })
    delete state.manifest
    this.save(group.id, state)
  }
  private captureReview(group: TaskGroup, ticket: Ticket, step: PlanStep, agent: string, state: TaskDeliveryState,
    summary: string, output?: DeliveryOutput, window?: VerificationWindow) {
    // The dispatcher constructs the window outside the model's strict output envelope.
    const inputs = window?.inputs ?? this.reviewInputs(group, ticket, step, this.repo.cluster!.envelopes.get(group.envelope_id!)!)
    const plan = this.repo.cluster!.plans.get(group.plan_id!)!
    const candidates = this.candidates(group.id), review = this.reviewState(group, state)
    const current = new Set(candidates.map(file => file.id))
    const supplement = ticket.cluster!.supplement, targets = supplement?.target_ids
    if (supplement?.round && !this.supplementProposals(group, ticket.id).some(p => matchesProposal(supplement, p)))
      throw new ClusterError(409, 'verification_scope', '原验收轮次或实际交接版本已变化。')
    if (targets && (inputs.length !== targets.length || targets.some(id => !inputs.some(file =>
      file.id === currentTarget(id, step, review, inputs))))) throw new ClusterError(409, 'verification_scope', '补验对象与指定范围不一致。')
    const reasons = new Map(window?.review.map(r => [r.artifact_id, r.reason]))
    const partial = window?.report_state === 'blocked' || window?.report_state === 'failed'
    const repairing = !partial && !window?.review_reason && !!ticket.assignments.at(-1)?.reworkFeedback
    const source = () => ({ id: randomUUID(), ticket_id: ticket.id, assignment_id: ticket.assignments.at(-1)!.id,
      agent_id: agent, plan_hash: ticket.cluster!.planHash, created_at: this.now() })
    const scope = () => new ClusterError(409, 'verification_scope', '工作项验收引用没有当前计划的交接授权或版本不匹配。')
    if (supplement?.round?.incident_review && output?.checks.some(c => c.review_of || c.resolution)) throw scope()
    for (const check of output?.checks ?? []) rejectReference(step, check.artifact_id)
    for (const fact of output?.scenarios ?? []) for (const id of fact.artifact_ids) rejectReference(step, id)
    // A retained, authorized verifier may finish after an upstream replacement. Only
    // preserve its exact host handoff; do not credit a result against replacement bytes.
    const attempt = ticket.assignments.at(-1)!
    const historical = window && group.pending_inputs?.includes(ticket.id) && attempt.native?.execution &&
      attempt.native.execution.plan_id !== plan.id ? attempt.input_artifact_ids : undefined
    const allowed = new Map(inputs.map(frozen => {
      rejectReference(step, frozen.id)
      const file = state.artifacts.find(f => f.id === frozen.id)
      if (!file || file.assignment_id !== frozen.assignment_id || file.plan_hash !== frozen.plan_hash || file.sha256 !== frozen.sha256
        || file.revision !== frozen.revision || file.ticket_id !== frozen.ticket_id
        || !currentEvidence(group, plan.hash, file) && !step.reuse_artifact_ids?.includes(file.id) && !ticket.cluster!.supplement &&
          !historical?.includes(file.id)) throw scope()
      checkReviewTargets(step, agent, ticket.id, [file])
      if (!current.has(file.id) || file.file?.invalidated_at !== undefined ||
          historical?.includes(file.id) && !currentEvidence(group, plan.hash, file) && !step.reuse_artifact_ids?.includes(file.id))
        reasons.set(file.id, '交接版本已变化，需复核当前登记成果')
      else if (file.path) {
        try { this.assertUnchanged(group, file) }
        catch (error) { reasons.set(file.id, fileError(error).message) }
      }
      return [file.id, file]
    }))
    // Preserve new dirty/missing markers even when a different input passed in the same receipt.
    state.artifacts = this.state(group.id).artifacts
    const prior = (id: string) => state.checks.find(c => c.id === id && c.ticket_id === ticket.id &&
      c.plan_hash === ticket.cluster!.planHash && c.status === 'passed' && !c.review_reason &&
      ticket.assignments.some(a => a.id === c.assignment_id && a.state === 'ended' && (a.report?.state === 'ready' ||
        repairing && verifiedPartial(ticket, state.receipts?.find(r => r.assignment_id === a.id)))))
    const kept = new Set<string>()
    const previous = previousFailures(review, ticket.id, step, candidates, [...allowed.keys()],
      group.recovery_sources?.[supplement?.round?.ticket_id ?? ticket.id], supplement?.round,
      supplement?.round && this.repo.tickets.get(supplement.round.ticket_id))
    for (const id of output?.retained_check_ids ?? []) {
      const check = prior(id)
      if (!check || kept.has(id) || allowed.get(check.artifact_id)?.sha256 !== check.sha256
        || output?.checks.some(c => c.artifact_id === check.artifact_id)) throw scope()
      if (!reasons.has(check.artifact_id)) kept.add(id)
    }
    for (const check of output?.checks ?? []) {
      const file = allowed.get(check.artifact_id)
      if (!file) throw scope()
      if (file.sha256 !== check.sha256) {
        if (!partial) throw new ClusterError(409, 'verification_version_conflict', '验收记录未对应交接成果版本。')
        reasons.set(file.id, '验收记录未对应交接成果版本。')
      }
      if (check.review_of) {
        const old = prior(check.review_of.check_id), original = state.artifacts.find(f => f.id === old?.artifact_id)
        if (!old || !original || !original.source_key || original.source_key !== file.source_key || file.revision <= original.revision
          || old.sha256 !== original.sha256 || check.status !== 'passed' || original.ticket_id !== file.ticket_id
          || state.checks.some(c => c.plan_hash === old.plan_hash && c.artifact_id === original.id && c.status === 'failed')) throw scope()
      }
      let review_reason = window?.review_reason ?? reasons.get(file.id)
      const resolves = repairing && !review_reason && check.status === 'passed' && !check.review_of
        ? state.checks.filter(old => old.ticket_id === ticket.id && old.status === 'failed' && !old.review_reason
          && (check.resolution || old.artifact_id !== file.id)
          && currentTarget(old.artifact_id, step, review, candidates) === file.id).map(c => c.id) : []
      if (!review_reason && !partial && check.status === 'passed') {
        const old = previous.checks.filter(c => currentTarget(c.artifact_id, step, review, candidates) === file.id)
        if (old.length && (!check.resolution || check.review_of)) review_reason = '原失败检查需独立复验并说明解决依据。'
        else resolves.push(...old.map(c => c.id))
      }
      state.checks.push({ ...check, ...source(), review_reason, ...(resolves.length && { resolves }) })
    }
    for (const result of output?.scenarios ?? []) {
      if (!step.acceptance_items?.some(item => item.id === result.item_id) || result.artifact_ids.some(id => !allowed.has(id))) throw scope()
      if (ticket.cluster?.supplement) {
        // A supplement may see several branches, but each item still belongs to one original handoff.
        const origin = this.scenarioInputs(group, result.item_id)
        if (result.artifact_ids.some(id => !origin.includes(id))) throw scope()
      }
      let review_reason = window?.review_reason ?? result.artifact_ids.map(id => reasons.get(id)).find(Boolean)
      const required = step.acceptance_items!.find(item => item.id === result.item_id)!.required_environment
      const covered = !required || result.environment === required || required === 'real' && result.environment === 'device'
      const counterexamples = (state.scenarios ?? []).filter(old => old.ticket_id === ticket.id &&
        old.item_id === result.item_id && old.status === 'failed' && !old.review_reason)
      const resolves = repairing && !review_reason && result.status === 'passed' && covered
        ? counterexamples.filter(old => (result.resolution || old.artifact_ids.some(id => !current.has(id)) &&
          old.input === result.input && old.expected === result.expected && old.actual !== result.actual) &&
          old.artifact_ids.every(id => result.artifact_ids.includes(currentTarget(id, step, review, candidates)))).map(s => s.id) : []
      if (!review_reason && result.status === 'passed' && resolves.length !== counterexamples.length)
        review_reason = '原反例、联合输入或修复依据尚未核实，不能覆盖历史失败。'
      if (!review_reason && !partial && result.status === 'passed') {
        const old = previous.scenarios.filter(s => s.item_id === result.item_id)
        if (old.length && (!result.resolution || !covered ||
          supplement?.round && result.artifact_ids.some(id => previous.checks.some(c =>
            currentTarget(c.artifact_id, step, review, candidates) === id &&
            !state.checks.some(next => next.assignment_id === ticket.assignments.at(-1)!.id &&
              !next.review_reason && next.resolves?.includes(c.id)))) ||
          old.some(s => s.artifact_ids.some(id => !result.artifact_ids.includes(currentTarget(id, step, review, candidates))))))
          review_reason = '旧版失败场景需完整复验原联合输入，说明如何解决原问题。'
        else resolves.push(...old.map(s => s.id))
      }
      ;(state.scenarios ??= []).push({ ...result, ...source(), review_reason, ...(resolves.length && { resolves }) })
    }
    const reviews = output?.incident_reviews ?? []
    if (new Set(reviews.map(row => row.incident_id)).size !== reviews.length) throw scope()
    for (const review of reviews) {
      const incident = state.incidents?.find(i => i.id === review.incident_id)
      if (!incident || !currentEvidence(group, plan.hash, incident) || incident.kind !== 'unresolved'
        || !supplement?.round?.incident_ids.includes(incident.id)
        || !output?.checks.length || output.checks.some(c => c.status !== 'passed' || reasons.has(c.artifact_id))
        || supplement.round.incident_review && output.checks.length !== allowed.size
        || incident.affected_ids?.some(id => !output.checks.some(c => {
          const previous = state.artifacts.find(f => f.id === id), next = allowed.get(c.artifact_id)
          return id === c.artifact_id || !!previous?.source_key && next?.source_key === previous.source_key &&
            next.ticket_id === previous.ticket_id && next.plan_hash === previous.plan_hash && next.revision > previous.revision
        }))) throw scope()
    }
    if (!state.incidents?.some(i => i.assignment_id === ticket.assignments.at(-1)!.id))
      for (const event of window?.incidents ?? []) (state.incidents ??= []).push({ ...event, ...source() })
    const versions = inputs.map(({ id, sha256, revision, plan_hash, ticket_id, assignment_id }) =>
      ({ artifact_id: id, sha256, revision, plan_hash, ticket_id, assignment_id }))
    ;(state.receipts ??= []).push({ ...source(), inputs: versions, retained_check_ids: [...kept],
      ...(window?.report_basis && { report_basis: window.report_basis }),
      raw_report: { summary, delivery: structuredClone(output) },
      ...(supplement?.round && { supplement_for: { ticket_id: supplement.round.ticket_id, assignment_id: supplement.round.assignment_id } }),
      report_state: window?.report_state, review_reason: window?.review_reason, review_cause: window?.review_cause,
      runtime_changes: output?.runtime_changes, incident_reviews: output?.incident_reviews })
  }
  importLegacy(group: TaskGroup): void {
    for (const id of group.ticket_ids) {
      const ticket = this.repo.tickets.get(id), assignment = ticket?.assignments.at(-1)
      if (ticket?.ended?.outcome === 'completed' && !ticket.cluster?.supplement && !independentVerification(this.repo.cluster!.plans.get(group.plan_id!)?.steps.find(step => step.id === ticket.cluster?.stepId)) && assignment?.report
        && !this.state(group.id).artifacts.some(item => item.assignment_id === assignment.id)) {
        try { this.repo.atomic(() => this.capture(ticket, assignment.id, { summary: assignment.report!.summary, blocks: assignment.report!.blocks }, true)) }
        catch {
          const state = this.state(group.id)
          state.legacy_import_issues = [...(state.legacy_import_issues ?? []).filter(item => item.ticket_id !== ticket.id),
            { ticket_id: ticket.id, message: `历史工作项“${ticket.title}”的成果无法完整导入，请根据保留的原报告整理实际文件并重新验收。` }]
          this.save(group.id, state)
        }
      }
    }
  }
  private assertUnchanged(group: TaskGroup, artifact: DeliveryArtifact, update = true): void {
    const envelope = artifactEnvelope(this.repo, group)
    try {
      if (artifact.file) {
        const path = this.path(group, artifact), identity = fileObjectId(path), current = fingerprint(path)
        if (current.sha256 !== artifact.sha256 || current.bytes !== artifact.bytes || identity !== fileObjectId(path)
          || artifact.file.object_id && artifact.file.object_id !== identity) {
          if (update) this.mark(group.id, artifact.id, 'dirty', 'hash_mismatch', current.sha256)
          throw new ClusterError(409, 'hash_mismatch', `成果“${artifact.name}”已变化，请登记新版本并重新验收。`)
        }
        const previous = artifact.file
        if (update) this.mark(group.id, artifact.id, previous.invalidated_at !== undefined ? 'dirty' : previous.state === 'verified' ? 'verified' : 'ready',
          previous.invalidated_at !== undefined ? 'verification_invalidated' : undefined, current.sha256, fileIdentity(path))
        return
      }
      const current = localFile({ id: group.id, owner: group.owner, directory: envelope.working_directory }, artifact.path!)
      if (sha(current.data) !== artifact.sha256) throw new Error('changed')
    } catch (error) {
      const failure = fileError(error)
      if (update && artifact.file && failure.code === 'not_found') this.mark(group.id, artifact.id, 'missing', 'not_found')
      if (artifact.file) throw failure
      throw new ClusterError(409, 'delivery_file_changed', `成果“${artifact.name}”已变化或无法读取，请登记新版本并重新验收。`)
    }
  }
  private path(group: TaskGroup, artifact: DeliveryArtifact): string {
    const envelope = artifactEnvelope(this.repo, group)
    if (!envelope?.working_directory || artifact.file?.root_id !== fileRootId(envelope.working_directory, 'project'))
      throw new ClusterError(409, 'verified_read_unavailable', '当前环境或文件根无法保证稳定读取此登记版本。')
    return locateFile(envelope.working_directory, artifact.file.relative_path).path
  }
  private mark(taskId: string, id: string, status: FileState, error?: string, observed?: string, identity?: string): void {
    const state = this.state(taskId), artifact = state.artifacts.find(file => file.id === id)
    if (artifact?.file) {
      // A refresh or download cannot release another assignment's write reservation.
      if (artifact.file.error_code === 'editing' && error !== 'hash_mismatch' && status !== 'missing') return
      if (artifact.file.error_code === 'editing') this.repo.cluster!.deliveries.edits?.delete(id)
      artifact.file = { ...artifact.file, state: status, error_code: error,
        ...(observed ? { observed_sha256: observed } : {}), ...(identity ? { observed_identity: identity } : {}),
        ...(['dirty', 'missing'].includes(status) ? { invalidated_at: artifact.file.invalidated_at ?? (this.now() || new Date().toISOString()) } : {}) }
      this.save(taskId, state)
    }
  }
  /** Watchers are hints; panel refresh also checks identity and boundaries always rehash. */
  refresh(taskId: string, changed?: string[]): void {
    const group = this.repo.cluster!.groups.get(taskId)
    if (!group?.envelope_id) return
    for (const artifact of this.candidates(taskId).filter(file => file.file)) {
      try {
        const path = this.path(group, artifact)
        if (changed && !changed.some(value => pathsOverlap(projectFileScope(this.repo.cluster!.envelopes.get(group.envelope_id!)!.working_directory, value), path))) continue
        if (artifact.file!.error_code === 'editing') {
          const editors = this.repo.cluster!.deliveries.edits, writer = editors?.get(artifact.id)
          if (writer && writer.task_id === taskId && writer.revision === artifact.revision && writer.sha256 === artifact.sha256 &&
              writer.prior.root_id === artifact.file!.root_id && writer.prior.relative_path === artifact.file!.relative_path &&
              writer.prior.object_id && writer.prior.object_id === artifact.file!.object_id && editors!.settled(path, writer)) {
            this.finishWrites(group, [{ ...artifact, file: writer.prior }], writer.resource_id ?? writer.assignment_id)
            continue
          }
        }
        if (!changed && artifact.file!.observed_identity === fileIdentity(path) && artifact.file!.state !== 'checking') continue
        this.assertUnchanged(group, artifact)
      } catch (error) {
        const failure = fileError(error)
        this.mark(taskId, artifact.id, failure.code === 'not_found' ? 'missing' : failure.code === 'hash_mismatch' ? 'dirty' : 'checking', failure.code)
      }
    }
  }
  checking(taskId: string, changed: string[]): boolean {
    const group = this.repo.cluster!.groups.get(taskId), envelope = group?.envelope_id && this.repo.cluster!.envelopes.get(group.envelope_id)
    if (!envelope) return false
    let matched = false
    for (const artifact of this.candidates(taskId)) if (artifact.file && changed.some(path => pathsOverlap(projectFileScope(envelope.working_directory, path), projectFileScope(envelope.working_directory, artifact.file!.relative_path)))) {
      // Once invalidated, a version cannot be revived by a watcher. A newer
      // registration may supersede this candidate before the debounce fires.
      if (artifact.file.invalidated_at === undefined) this.mark(taskId, artifact.id, 'checking')
      matched = true
    }
    return matched
  }
  /** Suspend acceptance under the write lock. Only this assignment can release untouched versions. */
  beginWrite(taskId: string, paths: string[], writer?: import('./delivery-model.ts').WriteOwner): () => void {
    const group = this.repo.cluster!.groups.get(taskId)!, envelope = artifactEnvelope(this.repo, group)
    if (envelope.workspace_mode && envelope.working_directory !== this.repo.cluster!.envelopes.get(group.envelope_id!)!.working_directory)
      return () => {} // the lease touches the original, not the frozen candidate
    const scopes = paths.map(path => projectFileScope(envelope.working_directory, path))
    const held = this.repo.atomic(() => this.candidates(taskId).filter(artifact => {
      const prior = artifact.file
      if (!prior || prior.invalidated_at !== undefined || prior.error_code === 'editing') return false
      const path = projectFileScope(envelope.working_directory, prior.relative_path)
      const scope = scopes.find(value => pathsOverlap(value, path))
      if (!scope) return false
      if (writer) this.repo.cluster!.deliveries.edits?.save(artifact.id, { ...writer, task_id: taskId, scope,
        revision: artifact.revision, sha256: artifact.sha256, prior })
      this.mark(taskId, artifact.id, 'checking', 'editing')
      return true
    }))
    return () => this.finishWrites(group, held, writer?.resource_id ?? writer?.assignment_id)
  }
  private finishWrites(group: TaskGroup, held: DeliveryArtifact[], assignment?: string) {
    if (!held.length) return
    const taskId = group.id, editors = this.repo.cluster!.deliveries.edits
    this.repo.atomic(() => {
      const state = this.state(taskId)
      for (const prior of held) {
        const current = state.artifacts.find(file => file.id === prior.id)
        if (current?.file?.error_code !== 'editing' || current.file.invalidated_at !== undefined || !prior.file) continue
        const owner = editors?.get(prior.id)
        if (editors && (owner?.resource_id ?? owner?.assignment_id) !== assignment) continue
        const reservation = current.file
        try {
          const path = this.path(group, prior), identity = fileIdentity(path)
          if (prior.file.object_id ? prior.file.object_id === fileObjectId(path) : identity === prior.file.observed_identity) {
            const actual = fingerprint(path)
            if (actual.bytes === prior.bytes && actual.sha256 === prior.sha256 && fileIdentity(path) === identity) {
              current.file = { ...prior.file, observed_identity: identity }
              editors?.delete(prior.id)
              continue
            }
          }
          reservation.state = 'dirty'
          reservation.error_code = 'verification_invalidated'
        } catch (error) {
          reservation.error_code = fileError(error).code
          if (reservation.error_code !== 'not_found') {
            // Sharing errors are not evidence of a changed version. Keep the owner for a new probe.
            reservation.error_code = 'editing'
            continue
          }
          reservation.state = 'missing'
        }
        editors?.delete(prior.id)
        reservation.invalidated_at = this.now() || new Date().toISOString()
      }
      this.save(taskId, state)
    })
  }
  references(taskId: string, step: PlanStep): DeliveryArtifact[] {
    return this.historical(taskId, step.reference_artifact_ids)
  }
  private historical(taskId: string, ids?: string[]) {
    if (!ids?.length) return []
    const state = this.state(taskId)
    return ids.map(id => {
      const file = state.artifacts.find(f => f.id === id)
      if (!file || file.file?.invalidated_at !== undefined)
        throw new ClusterError(409, 'delivery_reuse_invalid', '指定历史版本缺失或已失效，请重新核对。')
      return file
    })
  }
  reviewInputs(group: TaskGroup, ticket: Ticket, step: PlanStep, envelope: ExecutionEnvelope) {
    const supplement = ticket.cluster!.supplement
    const agent = (supplement?.binding ?? envelope.bindings?.find(b => b.step_id === step.id))?.configuration.agent
    if (agent?.role !== 'verifier' || step.agent_id && step.agent_id !== agent.id)
      throw new ClusterError(409, 'verification_role_required', '独立验收必须来自计划绑定的验证成员。')
    let files: DeliveryArtifact[]
    if (supplement) {
      const proposal = this.supplementProposals(group, ticket.id).find(p => matchesProposal(supplement, p))
      if (!proposal)
        throw new ClusterError(409, 'verification_duplicate', '原验收尚未完成、已覆盖该项或已有补验，请核对现有计划和回执。')
      files = proposal.targets
    } else files = this.inputs(group.id, step)
    if (!files.length) throw emptyReview(step)
    checkReviewTargets(step, agent.id, ticket.id, files)
    return files
  }
  inputs(taskId: string, step: PlanStep): DeliveryArtifact[] {
    const group = this.repo.cluster!.groups.get(taskId)!, plan = this.repo.cluster!.plans.get(group.plan_id!)!
    const sourceStep = (file: DeliveryArtifact) => this.repo.tickets.get(file.ticket_id)?.cluster?.stepId
    const upstream = new Set<string>()
    const visit = (id: string) => { for (const dependency of plan.steps.find(item => item.id === id)?.depends_on ?? []) if (!upstream.has(dependency)) { upstream.add(dependency); visit(dependency) } }
    visit(step.id)
    const latest = this.latest(taskId)
    this.checkStepReferences(group, plan, step, latest)
    const requested = step.input_files, candidates = [...latest.values()].filter(f => !step.reference_artifact_ids?.includes(f.id))
    const files = requested ? requested.flatMap(input => {
      const expected = normalizeFilePath(input.path).toLowerCase()
      const file = candidates.findLast(file => currentEvidence(group, plan.hash, file) && sourceStep(file) === input.from_step && file.path?.toLowerCase() === expected)
      if (!file) throw new ClusterError(409, 'handoff_not_ready', `上游尚未登记输入文件“${input.path}”。`)
      return file
    }) : candidates.filter(file => currentEvidence(group, plan.hash, file) &&
      (independentVerification(step) || upstream.has(sourceStep(file) ?? '')))
    // Structured plans always specify input_files. Summary snapshots have no path to put in it.
    const reports = requested && independentVerification(step) ? candidates.filter(file =>
      !file.path && file.source_key === 'report:' + file.ticket_id && currentEvidence(group, plan.hash, file) &&
      group.ticket_ids.includes(file.ticket_id) && step.depends_on.includes(sourceStep(file) ?? '')) : []
    checkHandoffBudget(step, files.map(f => f.id), reports.map(f => f.id), false)
    return [...new Map([...files, ...reports, ...this.historical(taskId, step.reuse_artifact_ids)].map(file => [file.id, file])).values()]
  }
  async handoff(taskId: string, step: PlanStep, signal?: AbortSignal, files = this.inputs(taskId, step),
    working: ReadonlyMap<string, import('./working-version.ts').WorkingVersion> = new Map()) {
    const group = this.repo.cluster!.groups.get(taskId)!, envelope = artifactEnvelope(this.repo, group)
    if (files.length > handoffLimit) throw new ClusterError(409, 'budget_exhausted', '交接文件过多，请拆分工作项。')
    const editable = working.size ? editableInputs(step, envelope, files) : []
    if ([...working.keys()].some(id => !editable.some(file => file.id === id)))
      throw new ClusterError(409, 'working_version_conflict', '工作版本超出获批的输入或写入范围。')
    const receipts = []
    for (const file of files) {
      const source = this.repo.tickets.get(file.ticket_id)
      if (!this.completedSource(source, file) || file.plan_hash !== source?.cluster?.planHash || source.cluster.taskGroupId !== taskId)
        throw new ClusterError(409, 'handoff_not_ready', '来源工作项未正常结束，残留文件不能作为交接输入。')
      const edit = working.get(file.id)
      if (edit && (edit.artifact_id !== file.id || edit.original_sha256 !== file.sha256 || edit.path !== file.path))
        throw new ClusterError(409, 'working_version_conflict', '工作版本与原始输入不匹配，已暂停交接。')
      let observed: Awaited<ReturnType<typeof readHandoff>> | undefined
      if (file.file) {
        try {
          observed = await readHandoff(this.path(group, file), edit ?? file, signal)
          if (edit && (observed.object_id !== edit.object_id || observed.identity !== edit.identity))
            throw new ClusterError(409, 'working_version_conflict', '工作版本已被再次修改，请重新核对。')
          if (!edit && file.file.object_id && observed.object_id !== file.file.object_id)
            throw new ClusterError(409, 'hash_mismatch', '交接文件身份已变化，需重新登记。')
          if (edit) this.mark(taskId, file.id, 'dirty', 'hash_mismatch', edit.sha256)
          else this.mark(taskId, file.id, file.file.invalidated_at !== undefined ? 'dirty' : 'ready')
        }
        catch (error) {
          const failure = fileError(error)
          this.mark(taskId, file.id, failure.code === 'not_found' ? 'missing' : failure.code === 'hash_mismatch' ? 'dirty' : 'checking', failure.code)
          if (failure.code === 'hash_mismatch') throw new HandoffFileError(failure, file.file.relative_path, file.id)
          throw failure
        }
      } else if (file.path) this.assertUnchanged(group, file)
      else if (envelope.workspace_mode && reportArtifact(file)) reportSource(this.repo, group, file)
      receipts.push({ artifact_id: file.id, revision: file.revision, sha256: edit?.sha256 ?? file.sha256, bytes: edit?.bytes ?? file.bytes, name: file.name,
        source_step: source!.cluster!.stepId, source_ticket_id: file.ticket_id, source_assignment_id: file.assignment_id,
        plan_hash: file.plan_hash, state: edit ? 'working' : 'ready', identity: observed?.identity, object_id: observed?.object_id,
        ...(edit ? { original_sha256: file.sha256, original_bytes: file.bytes, editor_assignment_id: edit.source_id } : {}),
        ...(file.file ? { root_id: file.file.root_id, relative_path: file.file.relative_path, path: projectRuntimePath(envelope.working_directory, file.file.relative_path, envelope.environment),
          host_path: projectRuntimePath(envelope.working_directory, file.file.relative_path), command_path: projectRuntimePath(envelope.working_directory, file.file.relative_path, envelope.environment) } : {}) })
    }
    return receipts
  }
  /** Version download never falls back to current work bytes, including for previews. */
  async content(taskId: string, id: string, actor: string, preview = false, working = false, revision?: number, signal?: AbortSignal, requireAccepted = false): Promise<FileResponse | StreamFileResponse> {
    const file = this.file(taskId, id, actor), group = this.repo.cluster!.groups.get(taskId)!
    if (revision !== undefined && revision !== file.revision) throw new ClusterError(409, 'revision_conflict', '请求的文件版本与登记版本不一致。')
    const headers = fileHeaders(file.name, file.media_type, file.bytes, preview)
    if (working && requireAccepted) throw new ClusterError(400, 'file_mode_conflict', '当前工作版不能同时作为已验收版本请求。')
    const state = this.state(taskId), manifest = state.manifest, checks = this.validChecks(group)
    if (requireAccepted && file.file?.state === 'missing') throw new ClusterError(404, 'not_found', '原路径文件已移除。')
    if (requireAccepted && file.file?.state === 'dirty' && file.file.error_code === 'hash_mismatch') throw new ClusterError(409, 'hash_mismatch', '磁盘文件已变更，当前内容未沿用旧验收。')
    const accepted = !checks.some(c => c.artifact_id === id && c.status === 'failed') &&
      file.file?.invalidated_at === undefined && !['dirty', 'missing', 'checking'].includes(file.file?.state ?? '') && manifest?.verification !== 'not_requested' && manifest?.verification !== 'reported' && manifest?.artifact_ids.includes(id)
      && manifest.plan_hash === this.repo.cluster!.plans.get(group.plan_id!)?.hash
      && manifest.check_ids.some(checkId => checks.some(check => check.id === checkId && check.artifact_id === id && check.sha256 === file.sha256 && check.status === 'passed'))
    if (requireAccepted && !accepted) throw new ClusterError(409, 'verification_required', '此版本没有当前有效的验收清单，不能作为已验收版本下载。')
    if (!file.file) return new FileResponse(Buffer.from(file.data, 'base64'), headers)
    try {
      const path = this.path(group, file)
      if (working) {
        const envelope = artifactEnvelope(this.repo, group), stream = workingFile(envelope.working_directory!, file.file.relative_path).stream
        delete headers['content-length']; headers['x-agents-file-version'] = 'working-unverified'
        return new StreamFileResponse(stream, headers, () => { stream.destroy() })
      }
      // Registered but unaccepted versions may be downloaded under an explicit registered/unverified label.
      const source = await stableRead(path, file, signal)
      if (accepted && manifest) {
        try {
          const fresh = this.state(taskId)
          if (fresh.manifest?.hash !== manifest.hash || fresh.artifacts.find(a => a.id === id)?.file?.state === 'checking'
            || !this.validChecks(group).some(c => c.artifact_id === id && manifest.check_ids.includes(c.id) && c.status === 'passed')
            || file.file.object_id && file.file.object_id !== fileObjectId(path))
            throw new ClusterError(409, 'verification_required', '文件状态已变化，请复核验收版本。')
        } catch (error) { await source.close(); throw error }
      }
      try { this.mark(taskId, id, file.file.invalidated_at !== undefined ? 'dirty' : accepted ? 'verified' : 'ready') } catch (error) { await source.close(); throw error }
      headers['x-agents-file-version'] = accepted ? 'verified' : 'registered-unverified'
      return new StreamFileResponse(source.stream, headers, source.close)
    } catch (error) {
      const failure = fileError(error)
      this.mark(taskId, id, failure.code === 'hash_mismatch' ? 'dirty' : failure.code === 'not_found' ? 'missing' : file.file.state, failure.code)
      throw failure
    }
  }
  /** Re-evaluate a recorded hold without refreshing files or mutating the queue. */
  hasAcceptanceHold(group: TaskGroup, sourceId?: string) {
    const recorded = group.blocked_items?.filter(b => b.kind === 'acceptance' && (!sourceId || b.ticket_id === sourceId))
    if (!recorded?.length) return false
    const plan = this.repo.cluster!.plans.get(group.plan_id!)!
    const tickets = group.ticket_ids.map(id => this.repo.tickets.get(id)!)
    return tickets.some(t => !t.ended && !t.cluster?.supplement && !stalled(t) &&
      readiness(group, plan, tickets, this, t, false).holds.some(hold => recorded.some(b => b.ticket_id === hold.ticket_id)))
  }
  needsResult(group: TaskGroup, ticketId: string) {
    if (group.stage === 'verifying' || group.stage === 'awaiting_delivery_approval') return true
    if (group.stage !== 'waiting_input') return false
    const source = this.repo.tickets.get(ticketId)?.cluster
    if (!source) return false
    // If the supplement itself leaves the original dependency blocked, explain
    // the remaining gap once. The original successful receipt is now obsolete.
    if (source.supplement) {
      const round = source.supplement.round
      if (!round) return this.hasAcceptanceHold(group)
      return this.repo.tickets.get(round.ticket_id)?.assignments.at(-1)?.id === round.assignment_id &&
        this.hasAcceptanceHold(group, round.ticket_id)
    }
    if (!this.hasAcceptanceHold(group, ticketId)) return false
    return !group.ticket_ids.some(id => {
      const t = this.repo.tickets.get(id)
      const supplement = t?.cluster?.supplement
      return supplement?.round ? supplement.round.ticket_id === ticketId &&
        supplement.round.assignment_id === this.repo.tickets.get(ticketId)?.assignments.at(-1)?.id :
        supplement?.step.depends_on.includes(source.stepId)
    })
  }
  supplementTargets(group: TaskGroup): DeliveryArtifact[] {
    return this.supplementProposals(group)[0]?.targets ?? []
  }
  /** One optional supplemental run per verified handoff. A failed or passing
   * finding is data, never authority to spend the allowance. */
  supplementProposals(group: TaskGroup, launching?: string, incidentReview = false,
    unavailable?: (reason: ClusterError) => void): SupplementProposal[] {
    if (launching) incidentReview = !!this.repo.tickets.get(launching)?.cluster?.supplement?.round?.incident_review
    const envelope = this.repo.cluster!.envelopes.get(group.envelope_id!)
    let workspace: import('./delivery-model.ts').VerificationRound['workspace']
    const files = this.candidates(group.id)
    const reports = envelope?.workspace_mode === 'isolated' && reportsOnly(this.repo, group, files)
    if (envelope?.workspace_mode === 'isolated' && !reports) {
      try {
        const c = verificationWorkspace(this.repo, group, envelope)
        workspace = { id: c.id, digest: c.digest, published: c.state === 'published' }
      } catch (error) {
        const failure = error instanceof ClusterError ? error : new ClusterError(409, 'workspace_changed', '无法核对补验目标，请检查原项目和验收工作区。')
        if (launching) throw failure
        unavailable?.(failure)
        return []
      }
    }
    const state = this.reviewState(group, this.state(group.id)), plan = this.repo.cluster!.plans.get(group.plan_id!)!
    const result = this.assess(group, files, state)
    const tickets = group.ticket_ids.map(id => this.repo.tickets.get(id)!)
    const history = this.repo.decisions.byThread('local:' + group.id).flatMap(d => {
      const link = d.ticketId && d.ticketId !== launching ? this.repo.tickets.get(d.ticketId)?.cluster : undefined
      return link?.taskGroupId === group.id && link.supplement ? [link.supplement] : []
    })
    const reviews = result.stages.flatMap(stage => {
      const ticket = tickets.find(t => t.id === stage.ticket_id)!
      const step = plan.steps.find(s => s.id === stage.step_id)!
      const receipt = state.receipts?.find(r => r.ticket_id === ticket.id && r.assignment_id === ticket.assignments.at(-1)?.id &&
        currentEvidence(group, plan.hash, r))
      const native = ticket.assignments.at(-1)?.native
      if (ticket.ended?.outcome !== 'completed' || group.pending_inputs?.includes(ticket.id) ||
        !native || native.state !== 'completed' || native.exit_unknown || native.requests?.some(r => r.state === 'pending') ||
        !receipt?.inputs.length || receipt.review_reason && !reviewedHandoff(state, group, receipt)) return []
      return [{ stage, step, receipt, ticket }]
    })
    const proposals: SupplementProposal[] = []
    for (const review of reviews) {
      const { stage, step, receipt, ticket } = review
      const inputIds = receipt.inputs.map(i => currentTarget(i.artifact_id, step, state, files))
      if (group.stage === 'waiting_input' && !launching && !this.hasAcceptanceHold(group, stage.ticket_id)) continue
      const handoff = receipt.inputs.map((i, index) => {
        const file = files.find(f => f.id === inputIds[index])
        return file && { artifact_id: file.id, revision: file.revision, sha256: file.sha256,
          plan_hash: file.plan_hash, ticket_id: file.ticket_id, assignment_id: file.assignment_id }
      })
      if (handoff.some(i => !i)) continue
      const incidents = result.incidents.filter(i => incidentReview ?
        supplementalIncident(tickets.find(t => t.id === i.ticket_id), ticket, receipt,
          state.receipts?.find(r => r.assignment_id === i.assignment_id), i) : i.ticket_id === stage.ticket_id)
      const items = incidentReview ? [] : step.acceptance_items ?? []
      const needed = new Set(inputIds)
      if (!needed.size || incidents.some(i => i.affected_ids?.some(id => !needed.has(id)))) continue
      const round = verificationRound(group, step, { ...receipt, inputs: handoff.filter(i => !!i) }, inputIds, incidents.map(i => i.id))
      if (workspace) round.workspace = workspace
      const reviewed = reviewedHandoff(state, group, receipt)
      if (reviewed) {
        if (!stillReviewed(this.repo, group, reviewed)) continue
        round.review_id = reviewed.id
      }
      if (incidentReview) {
        // A partially substantiated review may continue with only the unresolved IDs.
        // If every ID from a prior pass is still open, there is no progress to repeat.
        if (!incidents.length || digest(round.inputs) !== digest(receipt.inputs) ||
          history.some(s => s.round?.incident_review && s.round.ticket_id === receipt.ticket_id &&
            s.round.incident_ids.every(id => round.incident_ids.includes(id)))) continue
        round.incident_review = true
        round.missing_checks = []
      } else if (spent(group, state, round, history)) continue
      const targets = files.filter(f => needed.has(f.id))
      if (targets.length !== needed.size || targets.some(f =>
        !this.completedSource(this.repo.tickets.get(f.ticket_id), f) || f.file?.invalidated_at !== undefined ||
        f.file && !['ready', 'verified'].includes(f.file.state))) continue
      try {
        for (const f of targets) if (f.path) this.assertUnchanged(group, f, false)
        else if (envelope?.workspace_mode && reportArtifact(f)) reportSource(this.repo, group, f)
        if (reports && (digest(receipt.inputs) !== digest(round.inputs) ||
            !this.currentReportReview(group, envelope, step, receipt, files))) throw staleReport()
      } catch (error) {
        if (reports) {
          if (launching) throw error
          unavailable?.(error instanceof ClusterError ? error : staleReport())
        }
        continue
      }
      proposals.push({ round, targets, items })
    }
    return proposals
  }
  /** Only the target follows the verified edit. All receipts keep their original IDs and bytes. */
  private reviewState(group: TaskGroup, state: TaskDeliveryState): TaskDeliveryState {
    if (state[verifiedRevision]) return state
    const parents = new Map<string, string | undefined>()
    return { ...state, [verifiedRevision]: file => {
      if (!parents.has(file.id)) parents.set(file.id, revisionParent(this.repo, group, state.artifacts, file)?.id)
      return parents.get(file.id)
    } }
  }
  private assess(group: TaskGroup, files = this.candidates(group.id), state = this.state(group.id)) {
    return evaluateAcceptance(this.repo, group, this.reviewState(group, state), files)
  }
  /** Freeze the same requirement and environment checks used for scheduling, at this submission. */
  verificationConclusion(group: TaskGroup, ticketId: string) {
    return this.assess(group).stages.find(s => s.ticket_id === ticketId)?.conclusion
  }
  private scenarioInputs(group: TaskGroup, itemId: string) {
    const plan = this.repo.cluster!.plans.get(group.plan_id!)!
    const step = plan.steps.find(step => step.acceptance_items?.some(i => i.id === itemId))
    if (!step) return []
    const ticket = group.ticket_ids.map(id => this.repo.tickets.get(id)).find(t => t?.cluster?.stepId === step.id)
    const state = this.reviewState(group, this.state(group.id)), files = this.candidates(group.id)
    const receipt = state.receipts?.find(r => currentEvidence(group, plan.hash, r) && r.ticket_id === ticket?.id
      && r.assignment_id === ticket?.assignments.at(-1)?.id)
    return receipt?.inputs.map(f => currentTarget(f.artifact_id, step, state, files)) ?? []
  }
  detail(group: TaskGroup) {
    const state = this.state(group.id)
    if (!group.plan_id || !group.ticket_ids.length || !this.repo.cluster!.plans.get(group.plan_id)) return state
    const { stages, incidents, replaced } = this.assess(group, this.candidates(group.id), state)
    const staleReports = invalidReportProofs(this.repo, group, state)
    const plan = this.repo.cluster!.plans.get(group.plan_id)!
    const tickets = group.ticket_ids.map(id => this.repo.tickets.get(id)!)
    const originals = tickets.filter(t => t && !t.cluster?.supplement)
    const active = new Set(tickets.map(t => t?.assignments.at(-1)?.id))
    const pending = state.receipts?.filter(r => r.review_reason && !replaced.has(r.assignment_id) &&
      !state.evidence_reviews?.some(row => row.plan_id === plan.id && row.receipt_id === r.id && row.outcome === 'historical')) ?? []
    const required = plan.steps.flatMap(step => step.acceptance_items ?? [])
    const accepted = new Set(stages.flatMap(stage => stage.scenario_ids.filter(id => {
      const s = state.scenarios?.find(s => s.id === id)
      return s?.status === 'passed' && !stage.gaps.some(g => g.item_id === s.item_id)
    })))
    const reported = new Map(state.scenarios?.filter(s => active.has(s.assignment_id) && currentEvidence(group, plan.hash, s))
      .map(s => [s.item_id, s.status]))
    const progress = { completed: originals.filter(t => t.ended?.outcome === 'completed').length, total: plan.steps.length,
      required: required.length, reported: required.filter(item => reported.get(item.id) === 'passed').length,
      accepted: accepted.size, pending_receipts: pending.length, pending_current: pending.filter(r => active.has(r.assignment_id)).length,
      pending_incidents: incidents.length + staleReports.size, blocked_stages: stages.filter(s => s.conclusion === 'blocked').length,
      delivered: group.stage === 'completed' && !!(state.manifest?.completed_at || state.manifest?.confirmed_at) }
    return { ...state, stages, progress, unresolved_incident_ids: [...incidents.map(i => i.id), ...staleReports],
      ...(staleReports.size ? { incidents: state.incidents?.map(i => staleReports.has(i.id)
        ? { ...i, kind: 'unresolved' as const, reason: '并行验收报告的文件身份或摘要已变化，须核查后续写入。' } : i) } : {}) }
  }
  evidenceFor(group: TaskGroup, step: PlanStep, inputs?: DeliveryArtifact[]) {
    const state = this.state(group.id), plan = this.repo.cluster!.plans.get(group.plan_id!)!
    const reviewer = group.ticket_ids.find(id => this.repo.tickets.get(id)?.cluster?.stepId === step.id)
    const checks = state.checks.filter(c => currentEvidence(group, plan.hash, c) && c.ticket_id === reviewer).map(c => {
      const file = state.artifacts.find(f => f.id === c.artifact_id)
      return { ...c, path: file?.path, name: file?.name, revision: file?.revision, source_key: file?.source_key }
    })
    const scenarios = state.scenarios?.filter(c => currentEvidence(group, plan.hash, c) && c.ticket_id === reviewer)
    const supplement = reviewer ? this.repo.tickets.get(reviewer)?.cluster?.supplement : undefined
    const result = this.assess(group)
    const incidents = result.incidents.filter(i => i.ticket_id === reviewer ||
      supplement && (!supplement.round || supplement.round.incident_ids.includes(i.id)))
    const missing_checks = supplement?.round?.missing_checks
    const quarantined = supplement?.round?.review_id && state.receipts?.find(r => r.assignment_id === supplement.round!.assignment_id)
    const evidence_review = quarantined && {
      reason: reviewedHandoff(state, group, quarantined)?.reason,
      receipt_id: quarantined.id, inputs: quarantined.inputs,
      checks: quarantined.raw_report?.delivery?.checks, scenarios: quarantined.raw_report?.delivery?.scenarios,
      instruction: '原报告仅作线索。先核实同版本的原始实测证据、变更及失败反例，再对缺口独立补验。不得照抄原结论、重放未知命令或重复有效工程测试。逐项说明复核依据和限制。',
    }
    const gaps = supplement?.round && result.stages.find(s => s.ticket_id === supplement.round!.ticket_id)?.gaps
    const scenario_inputs = supplement && step.acceptance_items?.map(item =>
      ({ item_id: item.id, artifact_ids: this.scenarioInputs(group, item.id) }))
    const history = reviewer && inputs && previousFailures(this.reviewState(group, state), reviewer, step, this.candidates(group.id),
      inputs.map(f => f.id), group.recovery_sources?.[supplement?.round?.ticket_id ?? reviewer], supplement?.round,
      supplement?.round && this.repo.tickets.get(supplement.round.ticket_id))
    const prior_failures = history && (history.checks.length || history.scenarios.length) ? history : undefined
    return checks.length || scenarios?.length || incidents.length || scenario_inputs?.length || prior_failures || missing_checks?.length
      ? { checks, scenarios, incidents, scenario_inputs, prior_failures, missing_checks, gaps, evidence_review } : undefined
  }
  requirementsBlocker(group: TaskGroup, step: PlanStep) {
    if (!step.requires_acceptance?.length) return
    const result = this.assess(group)
    const passed = new Set(result.stages.flatMap(stage => result.scenarios.filter(f => stage.scenario_ids.includes(f.id) && f.status === 'passed'
        && !stage.gaps.some(g => g.item_id === f.item_id)).map(f => f.item_id)))
    const missing = step.requires_acceptance.filter(item => !passed.has(item))
    if (missing.length) return '等待必要能力实测通过 ' + missing.join('、')
  }
  private validChecks(group: TaskGroup) {
    if (!group.plan_id || !this.repo.cluster!.plans.get(group.plan_id)) return []
    return this.assess(group).valid
  }
  selectedChecks(group: TaskGroup, artifacts: DeliveryArtifact[]) {
    return this.assess(group, artifacts).selected
  }
  canRepair(group: TaskGroup, source: Ticket, file: DeliveryArtifact) {
    const plan = this.repo.cluster!.plans.get(group.plan_id!)!
    const envelope = artifactEnvelope(this.repo, group)
    const step = plan.steps.find(s => s.id === source.cluster?.stepId)
    if (!step || !envelope || !currentTicket(group, plan.hash, source) || !this.completedSource(source, file) ||
      source.cluster.planHash !== file.plan_hash || source.cluster.supplement ||
      !source.assignments.some(a => a.id === file.assignment_id && a.native?.state === 'completed' && a.report?.state === 'ready'
        && !a.native.exit_unknown && !!a.native.turn_id && !!a.native.thread_id && !a.native.requests?.some(r => r.state === 'pending')) ||
      this.assess(group).incidents.some(i => !i.affected_ids?.length || i.affected_ids.includes(file.id))) return false
    if (!file.path) return true
    const root = envelope.working_directory
    try {
      const target = projectFileScope(root, file.path)
      this.assertUnchanged(group, file)
      return writePaths(step, envelope.tools.includes('native-read-only')).some(path =>
        isWithin(projectFileScope(root, path), target))
    } catch { return false }
  }
  /** Persist a submitted decision before yielding to file verification. Only
   * the original caller may commit it. A rejected or interrupted turn is never replayed. */
  async withFileReview<T>(group: TaskGroup, decision: import('./delivery-model.ts').MasterDecision,
    selection: string[] | undefined, signal: AbortSignal, commit: () => T): Promise<T> {
    const state = this.state(group.id)
    if (state.pending_decision) throw new ClusterError(409, 'decision_pending', '已有交付决定在等待文件核查，未重复提交。')
    if (!this.candidates(group.id).some(f => f.file?.state === 'checking' && !f.file.error_code)) return commit()
    const reason = '已收到总控交付决定，正在核对文件身份、内容和授权，尚未正式交付。'
    this.repo.atomic(() => {
      state.pending_decision = { version: group.version, decision, selection, reason }
      this.save(group.id, state)
      this.repo.cluster!.events.add({ task_group_id: group.id, version: group.version, at: this.now(),
        type: 'delivery.waiting_for_files', data: { basis: decision.basis, turn_id: decision.turn_id, reason } })
    })
    try {
      // Rehash on demand. Do not wait for the watcher's debounce, which may
      // be reset indefinitely by unrelated notifications.
      await new Promise<void>(done => setImmediate(done))
      if (signal.aborted) throw new ClusterError(409, 'stale_delivery', '文件核查期间任务中断，未执行交付。')
      this.refresh(group.id)
      const pending = this.state(group.id).pending_decision
      if (pending?.decision.turn_id !== decision.turn_id || pending.decision.basis !== decision.basis)
        throw new ClusterError(409, 'stale_delivery', '等待核查的交付请求已变化。')
      return commit()
    } finally {
      this.clearPendingDecision(group, decision.turn_id)
    }
  }
  clearPendingDecision(group: TaskGroup, turn: string) {
    const state = this.repo.cluster!.deliveries.get(group.id)
    if (state?.pending_decision?.decision.turn_id !== turn) return
    this.repo.atomic(() => {
      delete state.pending_decision
      this.save(group.id, state)
      this.repo.cluster!.events.add({ task_group_id: group.id, version: group.version, at: this.now(),
        type: 'delivery.wait_cancelled', data: { turn_id: turn, reason: '文件核查后的交付未提交，请核对执行记录和当前版本。' } })
    })
  }
  /** Bind a decision to this exact set of attempts, evidence and registered files.
   * Runtime callbacks can change receipts independently of task.version. */
  decisionBasis(group: TaskGroup): string {
    const { artifacts, receipts, checks, scenarios, incidents, evidence_reviews, archived_artifact_ids } = this.state(group.id)
    // Joint evidence may cover files outside the final selection. Snapshot every
    // candidate without changing the registry or pretending missing files exist.
    const disk = this.candidates(group.id).filter(f => f.path).map(file => {
      try {
        if (file.file) {
          const path = this.path(group, file)
          return [file.id, fileObjectId(path), fileIdentity(path), fingerprint(path)]
        }
        const root = this.repo.cluster!.envelopes.get(group.envelope_id!)!.working_directory
        return [file.id, sha(localFile({ id: group.id, owner: group.owner, directory: root }, file.path!).data)]
      } catch (error) { return [file.id, fileError(error).code] }
    })
    // Watch hints and the last observation are not evidence. Editing, failures
    // and permanent invalidation still participate, as do the actual disk bytes.
    const registered = artifacts.map(({ file, ...artifact }) => {
      if (!file || file.invalidated_at || file.error_code || !['verified', 'ready', 'checking'].includes(file.state))
        return { ...artifact, file }
      return { ...artifact, file: [file.root_id, file.relative_path, file.object_id] }
    })
    const integration = this.repo.cluster!.envelopes.get(group.envelope_id!)?.workspace_mode && integrationHead(this.repo, group.id)
    // Published dependencies may determine the verdict even if they are not
    // deliverables. Detect an intervening write that restored the same bytes.
    const dependencies = integration && integration.state === 'published' && Object.entries(integration.manifest)
      .filter(([, entry]) => entry.kind === 'file').map(([name]) => {
        try { return [name, fileIdentity(locateFile(integration.root, name).path)] }
        catch (error) { return [name, fileError(error).code] }
      })
    return 'sha256:' + sha(Buffer.from(JSON.stringify([
      ...integration ? [[integration.id, integration.digest, integration.state, integration.mapping, integration.directoryDigest, integration.proofs, dependencies]] : [],
      group.id, group.owner, group.project_id, group.version, group.plan_id, group.envelope_id, group.grant_id,
      this.repo.cluster!.plans.get(group.plan_id!), this.repo.cluster!.grants.get(group.grant_id!),
      this.repo.cluster!.envelopes.get(group.envelope_id!), group.continuity,
      group.ticket_ids.map(id => {
        const ticket = this.repo.tickets.get(id)
        return [id, ticket?.ended, ticket?.cluster, ticket?.assignments.at(-1)]
      }), registered, archived_artifact_ids, receipts, checks, scenarios, incidents, evidence_reviews, disk,
    ])))
  }

  /** File eligibility is independent of group-wide evidence and authority, checked by inspectDelivery. */
  deliveryOptions(group: TaskGroup, files = this.candidates(group.id), state = this.state(group.id)): DeliveryOptions {
    const plan = this.repo.cluster!.plans.get(group.plan_id!)!
    const paths = new Set(plan.steps.flatMap(s => s.output_files ?? []).map(p => normalizeFilePath(p).toLowerCase()))
    const required = new Set(plan.steps.flatMap(s => s.reuse_artifact_ids ?? []))
    // A business description has no reliable mapping to a subset of files.
    // Keep every declared deliverable and all participants in joint experiments.
    for (const scenario of state.scenarios ?? []) {
      if (!currentEvidence(group, plan.hash, scenario) || scenario.artifact_ids.length < 2) continue
      for (const id of scenario.artifact_ids) required.add(id)
    }
    const options: DeliveryOptions = { required_ids: [], selectable_ids: [], excluded: [] }
    for (const file of files) {
      if (plan.deliverables?.length || required.has(file.id) || file.path && paths.has(file.path.toLowerCase()))
        options.required_ids.push(file.id)
      const source = this.repo.tickets.get(file.ticket_id)
      let reason: string | undefined
      try {
        if (source?.cluster?.taskGroupId !== group.id || !this.completedSource(source, file) ||
          file.file?.invalidated_at !== undefined || file.file && !['ready', 'verified'].includes(file.file.state))
          reason = '交付文件版本或来源已变化，请重新登记。'
        else if (file.path) this.assertUnchanged(group, file, false)
        else if (sha(Buffer.from(this.file(group.id, file.id, group.owner).data, 'base64')) !== file.sha256)
          reason = '交付内容已变化。'
      } catch (error) { reason = fileError(error).message }
      if (reason) options.excluded.push({ artifact_id: file.id, reason })
      else options.selectable_ids.push(file.id)
    }
    return options
  }

  prepare(group: TaskGroup, decision?: import('./delivery-model.ts').MasterDecision, selection?: string[]): string | undefined {
    const pending = this.state(group.id).pending_decision
    if (pending && (pending.version !== group.version || JSON.stringify([pending.decision, pending.selection]) !== JSON.stringify([decision, selection])))
      return '正在核查另一份交付决定，未覆盖待执行请求。'
    if (this.candidates(group.id).some(f => f.file?.state === 'checking')) this.refresh(group.id)
    if (this.repo.cluster!.envelopes.get(group.envelope_id!)?.workspace_mode &&
        !reportsOnly(this.repo, group, this.candidates(group.id))) {
      const current = integrationHead(this.repo, group.id)
      if (!current || current.grantId !== group.grant_id || !publicationCurrent(this.repo, current))
        return '集成版本、写回文件或依赖已变化，或尚未完成写回核对。请核实当前版本后重新决定。'
    }
    if (!decision || decision.basis !== this.decisionBasis(group)) return '缺少当前版本的总控交付决定或决定依据已变化。'
    const inspected = this.inspectDelivery(group, selection)
    if (typeof inspected === 'string') return inspected
    const { plan, receipts, stages, artifacts, selected, primary, omitted, warnings } = inspected
    const notes = [...warnings]
    if (omitted.length) notes.push('本次未选成果\n' + omitted.join('\n'))
    const ids = artifacts.map(item => item.id)
    if (primary) notes.push('联合验收范围整组交付，已包含全部 ' + ids.length + ' 份成果。')
    const manifest = { id: randomUUID(), plan_hash: plan.hash, master_decision: decision, receipt_ids: receipts,
      ...(notes.length && { host_notes: notes }),
      verification: inspected.reported ? 'reported' as const : 'not_requested' as const, scope: 'declared' as const,
      stages, scenario_ids: stages.flatMap(stage => stage.scenario_ids), artifact_ids: primary ? [primary] : ids,
      ...(primary && { linked_artifact_ids: ids.filter(id => id !== primary) }),
      check_ids: selected.filter(c => artifacts.some(f => f.id === c.artifact_id)).map(item => item.id),
      created_at: decision.at, completed_at: decision.at }
    const fresh = this.state(group.id)
    fresh.manifest = { ...manifest, hash: 'sha256:' + sha(Buffer.from(JSON.stringify(manifest))) }
    delete fresh.pending_decision
    delete fresh.rejection
    this.save(group.id, fresh)
  }
  private currentReportReview(group: TaskGroup, envelope: ExecutionEnvelope, step: PlanStep,
    receipt: import('./delivery-model.ts').VerificationReceipt, files: DeliveryArtifact[]) {
    const inputs = receipt.inputs.map(input => {
      const file = files.find(file => file.id === input.artifact_id)
      if (!file || file.assignment_id !== input.assignment_id || file.ticket_id !== input.ticket_id ||
          file.plan_hash !== input.plan_hash || file.revision !== input.revision || file.sha256 !== input.sha256) throw staleReport()
      return file
    })
    const references = this.references(group.id, step)
    for (const ref of references) if (ref.path) this.assertUnchanged(group, ref, false)
    return !!receipt.report_basis && receipt.report_basis === reportBasis(this.repo, group, envelope, step, inputs, references)
  }

  /** Shared by both decision prompts and the final transaction. No decision or manifest is created here. */
  inspectDelivery(group: TaskGroup, selection?: string[], mode?: 'offer') {
    const plan = this.repo.cluster!.plans.get(group.plan_id!)!, envelope = this.repo.cluster!.envelopes.get(group.envelope_id!)!
    const state = this.state(group.id), files = this.candidates(group.id)
    const reports = envelope.workspace_mode === 'isolated' && reportsOnly(this.repo, group, files)
    if (mode === 'offer' && envelope.workspace_mode === 'isolated' && !reports) {
      const current = integrationHead(this.repo, group.id)
      if (!current || current.grantId !== group.grant_id || !publicationCurrent(this.repo, current))
        return '集成版本尚未通过独立验收与写回核对。'
    }
    if (envelope.workspace_mode === 'isolated') {
      try {
        if (reports) reportBasis(this.repo, group, envelope, undefined, files, [])
        else for (const file of files) if (reportArtifact(file)) reportSource(this.repo, group, file)
      } catch { return staleReport().message }
    }
    const key = selection?.length === 1 ? selection[0] : undefined
    const primary = key && files.find(f => key === 'joint:' + f.id)?.id
    let artifacts = selection && !primary ? files.filter(f => selection!.includes(f.id)) : files
    if (!artifacts.length || selection && !primary && artifacts.length !== selection.length) return '交付范围为空、重复或包含过期成果。'
    const receipts: string[] = []
    const tickets = group.ticket_ids.map(id => this.repo.tickets.get(id))
    if (plan.steps.some(s => !tickets.some(t => t?.cluster?.stepId === s.id && !t.cluster.supplement)))
      return '当前计划缺少工作项执行记录。'
    for (const ticket of tickets) {
      if (!currentTicket(group, plan.hash, ticket) || ticket.ended?.outcome !== 'completed') return '当前工单尚未确认完成。'
      const { stepId, supplement, planHash } = ticket.cluster
      const step = supplement?.step ?? plan.steps.find(s => s.id === stepId)
      const a = ticket.assignments.at(-1)
      if (!step || !a || a.report?.state !== 'ready' || a.native?.state !== 'completed' ||
        a.native.exit_unknown || a.native.requests?.some(r => r.state === 'pending') || this.repo.cluster?.peerPending?.(a.id) ||
        !a.native.turn_id || !a.native.thread_id)
        return '缺少已确认的执行终态或存在未决操作。'
      if (!independentVerification(step)) continue
      const agent = (supplement?.binding ?? envelope.bindings?.find(b => b.step_id === stepId))?.configuration.agent
      const receipt = state.receipts?.find(r => r.ticket_id === ticket.id && r.assignment_id === a.id)
      if (agent?.role !== 'verifier' || receipt?.agent_id !== agent.id || receipt.plan_hash !== planHash ||
        (receipt.report_state && receipt.report_state !== 'ready') || !receipt.inputs.length ||
        receipt.inputs.some(input => !state.artifacts.some(f => f.id === input.artifact_id &&
          f.sha256 === input.sha256 && f.agent_id !== agent.id && f.revision === input.revision &&
          f.ticket_id === input.ticket_id && f.assignment_id === input.assignment_id && f.plan_hash === input.plan_hash)))
        return '已安排的独立验收缺少真实报告、执行记录或交接版本。'
      if (reports) {
        const original = supplement ? plan.steps.find(row => row.id === supplement.round?.step_id) : step
        try {
          if (!original || !this.currentReportReview(group, envelope, original, receipt, files)) return staleReport().message
        } catch { return staleReport().message }
      }
      receipts.push(receipt.id)
    }
    const { stages, selected, incidents, replaced, scenarios } = this.assess(group, files, state)
    const pending = state.receipts?.filter(r => receipts.includes(r.id) && r.review_reason && !replaced.has(r.assignment_id)) ?? []
    if (invalidReportProofs(this.repo, group, state).size) return '并行验收报告已变化或无法读取，须核查后续写入。'
    const options = this.deliveryOptions(group, files, state)
    const excluded = new Map(options.excluded.map(row => [row.artifact_id, row.reason]))
    // An offer can list eligible files. A real commit never implicitly shrinks a selection.
    if (mode === 'offer' && options.selectable_ids.length && options.excluded.length) {
      selection = options.selectable_ids
      artifacts = files.filter(f => !excluded.has(f.id))
    }
    const invalid = artifacts.find(file => excluded.has(file.id))
    if (invalid) return excluded.get(invalid.id)!
    if (files.some(file => options.required_ids.includes(file.id) && !artifacts.includes(file)))
      return '交付范围缺少计划必交项或联合验收的成果，不能缩小范围。'
    // A joint key explicitly selects every file. A bare file ID never selects its siblings.
    const joint_scope = !excluded.size && files.length > 1 && scenarios.some(s => files.every(f => s.artifact_ids.includes(f.id)))
      ? { artifact_ids: files.map(f => f.id), keys: files.map(f => 'joint:' + f.id) } : undefined
    if (primary && !joint_scope) return '联合验收范围已变化，请重新选择成果。'
    const omitted = files.filter(file => !artifacts.includes(file)).map(file =>
      file.name + ' · ' + (excluded.get(file.id) ?? '总控未选入本次清单'))
    // A completed turn can have unsettled evidence. Keep that evidence out of
    // accepted IDs and disclose it independently of the master's chosen action.
    const warnings: string[] = []
    if (incidents.length) warnings.push(`${incidents.length} 条文件变化待复核，${incidents[0]!.reason}。`)
    if (pending.length) warnings.push(`${pending.length} 份当前验收回执待复核，未计入采信记录。`)
    if (verificationProcesses(this.repo, group, plan).some(r => !r.exit_confirmed))
      warnings.push('计划要求核实的工作进程尚缺退出回执。')
    for (const stage of stages) {
      if (stage.conclusion === 'passed') continue
      const gaps = stage.gaps.map(g => g.item_id + '（' + g.reason.slice(0, 120) + '）')
      warnings.push(stage.title + ' · ' + (gaps.length ? gaps.join('、') : stage.reason))
    }
    const quarantined = new Set(state.receipts?.filter(r => r.review_reason).map(r => r.id))
    return { plan, artifacts, stages, selected, primary, joint_scope, reported: receipts.length > 0,
      receipts: receipts.filter(id => !quarantined.has(id)), warnings, omitted,
      selection: mode === 'offer' && omitted.length ? options : undefined }
  }
  /** Retains validation of legacy reviewed manifests without inventing a user approval for automatic completion. */
  confirm(group: TaskGroup, targetHash: string, actor: string | undefined, decision: 'approve' | 'reject'): void {
    const state = this.state(group.id), manifest = state.manifest
    if (!manifest || manifest.hash !== targetHash || manifest.plan_hash !== this.repo.cluster!.plans.get(group.plan_id!)?.hash)
      throw new ClusterError(409, 'delivery_not_ready', '交付清单不存在或已变化，请重新审阅。')
    if (manifest.verification === 'not_requested' && (this.repo.cluster!.plans.get(group.plan_id!)!.steps.some(independentVerification) || group.ticket_ids.some(id => this.repo.tickets.get(id)?.cluster?.supplement)))
      throw new ClusterError(409, 'delivery_not_ready', '已确认计划安排了独立验收，不能跳过。')
    const candidates = this.candidates(group.id)
    const result = this.assess(group, candidates, state)
    if (JSON.stringify(candidates.map(item => item.id)) !== JSON.stringify(manifest.artifact_ids)
      || result.incidents.length || result.failures.length || result.selected.some(c => c.status !== 'passed')
      || candidates.some(f => f.file?.invalidated_at !== undefined || f.file?.state === 'checking')
      || manifest.check_ids.some(id => !result.selected.some(check => check.id === id && check.status === 'passed'))
      || manifest.verification !== 'not_requested' && candidates.some(f => !result.selected.some(c => c.artifact_id === f.id && manifest.check_ids.includes(c.id)))
      || result.stages.some(s => ['blocked', 'rework'].includes(s.conclusion) || s.conclusion === 'conditional' && manifest.scope !== 'engineering_candidate')
      || JSON.stringify(manifest.scenario_ids ?? []) !== JSON.stringify(result.stages.flatMap(s => s.scenario_ids)))
      throw new ClusterError(409, 'delivery_not_ready', '成果版本或验收证据已变化，请重新验收。')
    if (decision === 'approve') {
      for (const artifact of candidates) if (artifact.path) this.assertUnchanged(group, artifact)
      if (actor) { manifest.confirmed_at = this.now(); manifest.confirmed_by = actor }
      else manifest.completed_at = this.now()
    } else { delete state.manifest; state.rejection = '用户退回交付，请总控结合反馈安排返工及重新验收。' }
    this.save(group.id, state)
  }
  file(taskId: string, id: string, actor: string): DeliveryFile {
    const group = this.repo.cluster!.groups.get(taskId), file = this.repo.cluster!.deliveries.file(id)
    if (!group || group.owner !== actor || !file || file.owner !== actor || file.task_group_id !== taskId)
      throw new ClusterError(404, 'delivery_file_missing', '成果不存在或不属于当前任务。')
    return { ...file, ...(file.file ? { file: this.state(taskId).artifacts.find(artifact => artifact.id === id)?.file ?? file.file } : {}) }
  }
}
