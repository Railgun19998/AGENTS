/** Host-owned path versions, provenance and acceptance gates. Ready never proves acceptance. */
import { createHash, randomUUID } from 'node:crypto'
import { independentVerification } from './model.ts'
import { extname } from 'node:path'
import type { Repositories } from '../core/ports.ts'
import type { Ticket } from '../core/model.ts'
import { ClusterError, type TaskGroup } from './model.ts'
import { DeliveryOutputSchema, type DeliveryArtifact, type DeliveryFile, type TaskDeliveryState, type DeliveryOutput } from './delivery-model.ts'
import { currentTarget, evaluateAcceptance } from './acceptance.ts'
import { rounds } from './branch-scheduling.ts'
import type { VerificationWindow } from './verification-window.ts'
import { localFile } from './visuals.ts'
import type { VisualBlock } from './visual-model.ts'
import { fileError, fileIdentity, fileObjectId, fileRootId, fingerprint, locateFile, normalizeFilePath, workingFile, type FileState } from './file-storage.ts'
import { projectHostPath, projectRuntimePath, projectFileScope, pathsOverlap } from './file-handoff.ts'
import type { PlanStep } from './model.ts'
import { readHandoff, stableRead } from './stable-read.ts'
import { FileResponse, StreamFileResponse, fileHeaders } from '../app/file-response.ts'

const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const office: Record<string, string> = {
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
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
        ...state.artifacts.filter(item => item.plan_hash !== plan.hash && !reused.has(item.id)).map(item => item.id)])]
    }
    return state
  }
  private save(id: string, state: TaskDeliveryState) { this.repo.cluster!.deliveries.save(id, state) }
  invalidate(id: string, newRound = false, reused: string[] = []): void {
    const state = this.state(id)
    if (newRound) state.archived_artifact_ids = state.artifacts.filter(item => !reused.includes(item.id)).map(item => item.id)
    delete state.manifest; this.save(id, state)
  }
  /** Only latest versions are offered; old metadata/checks remain, without promising historical bytes. */
  candidates(id: string): DeliveryArtifact[] {
    const latest = new Map<string, DeliveryArtifact>()
    const state = this.state(id), archived = new Set(state.archived_artifact_ids)
    for (const artifact of state.artifacts) if (!archived.has(artifact.id)) latest.set(artifact.path?.toLowerCase() ?? artifact.source_key ?? `report:${artifact.ticket_id}`, artifact)
    return [...latest.values()]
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
      const current = fingerprint(this.path(group, file))
      return current.sha256 === file.sha256 && current.bytes === file.bytes && (!file.file.object_id || file.file.object_id === fileObjectId(this.path(group, file)))
    })
  }
  capture(ticket: Ticket, assignmentId: string, output: { summary: string; delivery?: unknown; blocks?: VisualBlock[]; verification?: VerificationWindow }, legacy = false): void {
    const cluster = ticket.cluster!, group = this.repo.cluster!.groups.get(cluster.taskGroupId)!
    const assignment = ticket.assignments.at(-1)!
    if (assignment.id !== assignmentId || (legacy ? ticket.ended?.outcome !== 'completed' : !!ticket.ended) || group.plan_id === undefined) throw new ClusterError(409, 'delivery_source_expired', '成果来源工作项已失效。')
    const envelope = this.repo.cluster!.envelopes.get(group.envelope_id!)!
    if (cluster.planHash !== this.repo.cluster!.plans.get(group.plan_id)?.hash || envelope?.plan_hash !== cluster.planHash
      || !group.ticket_ids.includes(ticket.id)) throw new ClusterError(409, 'delivery_source_expired', '计划或执行范围已变化。')
    const agent = cluster.supplement?.binding.configuration.agent ?? envelope.bindings?.find(item => item.step_id === cluster.stepId)?.configuration.agent
    if (!agent) throw new ClusterError(409, 'delivery_binding_missing', '缺少成果来源的 Agent 配置。')
    const state = this.state(group.id), structured = output.delivery === undefined ? undefined : DeliveryOutputSchema.parse(output.delivery)
    const step = cluster.supplement?.step ?? this.repo.cluster!.plans.get(group.plan_id)?.steps.find(step => step.id === cluster.stepId)
    if (step && independentVerification(step)) {
      if (agent.role !== 'verifier') throw new ClusterError(409, 'verification_role_required', '独立验收必须来自已绑定的验证成员。')
      if (structured?.files.length) throw new ClusterError(400, 'verifier_changed_artifacts', '验证角色应提交验收记录，不能同时制作交付成果。')
      if (state.receipts?.some(r => r.assignment_id === assignmentId)) return
      this.captureReview(group, ticket, step, agent.id, state, structured, output.verification)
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
      const sources = files.length || retained.length ? files : [{ path: '', name: ticket.title + '.txt' }]
      for (const source of sources) {
        // Replaying the same native result must not make new versions or replace verification evidence.
        const resource = 'artifact_id' in source && source.artifact_id ? this.repo.cluster!.deliveries.visual(source.artifact_id) : undefined
        if (resource && (resource.owner !== group.owner || resource.scope_id !== group.id)) throw new ClusterError(403, 'delivery_scope', '成果资源不属于当前任务。')
        if (resource?.file && resource.file.root_id !== fileRootId(envelope.working_directory!, 'project')) throw new ClusterError(403, 'delivery_scope', '成果资源不属于本次执行目录。')
        const location = source.path || resource?.file ? locateFile(envelope.working_directory!, projectHostPath(envelope.working_directory!, source.path || resource!.file!.relative_path, envelope.environment)) : undefined
        const object_id = location ? fileObjectId(location.path) : undefined
        const registered = location ? fingerprint(location.path) : undefined
        if (location && fileObjectId(location.path) !== object_id)
          throw new ClusterError(409, 'changed_during_read', '登记期间文件被替换。')
        const file = location ? { data: Buffer.alloc(0), mediaType: location.media_type, name: source.name, path: location.relative_path }
          : { data: resource ? Buffer.from(resource.data, 'base64') : Buffer.from(output.summary), mediaType: resource?.media_type ?? 'text/plain', name: source.name, path: '' }
        const sourceKey = file.path.toLowerCase() || (resource ? `inline:${source.name.toLowerCase()}` : `report:${ticket.id}`)
        if (retained.some(a => a.source_key === sourceKey)) continue
        if (state.artifacts.some(item => item.assignment_id === assignmentId && item.source_key === sourceKey)) continue
        const artifact: DeliveryArtifact = { id: randomUUID(), name: source.name, source_key: sourceKey, ...(file.path ? { path: file.path } : {}),
          revision: 1 + state.artifacts.filter(item => item.source_key === sourceKey).length,
          sha256: registered?.sha256 ?? sha(file.data), bytes: registered?.bytes ?? file.data.length, media_type: office[extname(source.path).toLowerCase()] ?? file.mediaType,
          ...(location ? { file: { root_id: fileRootId(envelope.working_directory!, 'project'), relative_path: location.relative_path, state: 'ready' as const, object_id, observed_identity: fileIdentity(location.path) } } : {}),
          ticket_id: ticket.id, assignment_id: assignmentId, agent_id: agent.id, plan_hash: cluster.planHash, created_at: this.now() }
        this.repo.cluster!.deliveries.addFile({ ...artifact, task_group_id: group.id, owner: group.owner, data: file.data.toString('base64') })
        state.artifacts.push(artifact)
      }
    }
    delete state.manifest; this.save(group.id, state)
  }
  private captureReview(group: TaskGroup, ticket: Ticket, step: PlanStep, agent: string, state: TaskDeliveryState,
    output?: DeliveryOutput, window?: VerificationWindow) {
    // The dispatcher constructs the window outside the model's strict output envelope.
    const inputs = window?.inputs ?? this.inputs(group.id, step)
    const current = new Set(this.candidates(group.id).map(file => file.id))
    const reasons = new Map(window?.review.map(r => [r.artifact_id, r.reason]))
    const source = () => ({ id: randomUUID(), ticket_id: ticket.id, assignment_id: ticket.assignments.at(-1)!.id,
      agent_id: agent, plan_hash: ticket.cluster!.planHash, created_at: this.now() })
    const scope = () => new ClusterError(409, 'verification_scope', '工作项验收引用没有当前计划的交接授权或版本不匹配。')
    const allowed = new Map(inputs.map(frozen => {
      const file = state.artifacts.find(f => f.id === frozen.id)
      if (!file || file.assignment_id !== frozen.assignment_id || file.plan_hash !== frozen.plan_hash || file.sha256 !== frozen.sha256
        || file.revision !== frozen.revision || file.ticket_id !== frozen.ticket_id
        || file.plan_hash !== ticket.cluster!.planHash && !step.reuse_artifact_ids?.includes(file.id) && !ticket.cluster!.supplement) throw scope()
      if ((file.agent_id === agent || file.ticket_id === ticket.id) &&
        (output?.checks.some(c => c.artifact_id === file.id) || output?.scenarios?.some(s => s.artifact_ids.includes(file.id))))
        throw new ClusterError(409, 'verification_not_independent', '成果制作成员不能验收自己的成果。')
      if (!current.has(file.id) || file.file?.invalidated_at !== undefined) reasons.set(file.id, '交接版本已变化，需复核当前登记成果')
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
      ticket.assignments.some(a => a.id === c.assignment_id && a.state === 'ended' && a.report?.state === 'ready'))
    const kept = new Set<string>()
    for (const id of output?.retained_check_ids ?? []) {
      const check = prior(id)
      if (!check || kept.has(id) || allowed.get(check.artifact_id)?.sha256 !== check.sha256
        || output?.checks.some(c => c.artifact_id === check.artifact_id)) throw scope()
      if (!reasons.has(check.artifact_id)) kept.add(id)
    }
    for (const check of output?.checks ?? []) {
      const file = allowed.get(check.artifact_id)
      if (!file) throw scope()
      if (file.sha256 !== check.sha256) throw new ClusterError(409, 'verification_version_conflict', '验收记录未对应交接成果版本。')
      if (check.review_of) {
        const old = prior(check.review_of.check_id), original = state.artifacts.find(f => f.id === old?.artifact_id)
        if (!old || !original || !original.source_key || original.source_key !== file.source_key || file.revision <= original.revision
          || old.sha256 !== original.sha256 || check.status !== 'passed' || original.ticket_id !== file.ticket_id
          || state.checks.some(c => c.plan_hash === old.plan_hash && c.artifact_id === original.id && c.status === 'failed')) throw scope()
      }
      state.checks.push({ ...check, ...source(), review_reason: reasons.get(file.id) })
    }
    for (const result of output?.scenarios ?? []) {
      if (!step.acceptance_items?.some(item => item.id === result.item_id) || result.artifact_ids.some(id => !allowed.has(id))) throw scope()
      if (ticket.cluster?.supplement) {
        // A supplement may see several branches, but each item still belongs to one original handoff.
        const origin = this.scenarioInputs(group, result.item_id)
        if (result.artifact_ids.some(id => !origin.includes(id))) throw scope()
      }
      const review_reason = result.artifact_ids.map(id => reasons.get(id)).find(Boolean)
      ;(state.scenarios ??= []).push({ ...result, ...source(), review_reason })
    }
    for (const review of output?.incident_reviews ?? []) {
      const incident = state.incidents?.find(i => i.id === review.incident_id)
      if (!incident || incident.plan_hash !== ticket.cluster!.planHash || incident.kind !== 'unresolved'
        || !ticket.cluster!.supplement || !output?.checks.length || output.checks.some(c => c.status !== 'passed' || reasons.has(c.artifact_id))
        || incident.affected_ids?.some(id => !output.checks.some(c => {
          const previous = state.artifacts.find(f => f.id === id), next = allowed.get(c.artifact_id)
          return id === c.artifact_id || !!previous?.source_key && next?.source_key === previous.source_key &&
            next.ticket_id === previous.ticket_id && next.plan_hash === previous.plan_hash && next.revision > previous.revision
        }))) throw scope()
    }
    for (const event of window?.incidents ?? []) (state.incidents ??= []).push({ ...event, ...source() })
    const versions = inputs.map(({ id, sha256, revision, plan_hash, ticket_id, assignment_id }) =>
      ({ artifact_id: id, sha256, revision, plan_hash, ticket_id, assignment_id }))
    ;(state.receipts ??= []).push({ ...source(), inputs: versions, retained_check_ids: [...kept],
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
  private assertUnchanged(group: TaskGroup, artifact: DeliveryArtifact): void {
    const envelope = this.repo.cluster!.envelopes.get(group.envelope_id!)!
    try {
      if (artifact.file) {
        const path = this.path(group, artifact), identity = fileObjectId(path), current = fingerprint(path)
        if (current.sha256 !== artifact.sha256 || current.bytes !== artifact.bytes || identity !== fileObjectId(path)
          || artifact.file.object_id && artifact.file.object_id !== identity) {
          this.mark(group.id, artifact.id, 'dirty', 'hash_mismatch', current.sha256)
          throw new ClusterError(409, 'hash_mismatch', `成果“${artifact.name}”已变化，请登记新版本并重新验收。`)
        }
        const previous = artifact.file
        this.mark(group.id, artifact.id, previous.invalidated_at !== undefined ? 'dirty' : previous.state === 'verified' ? 'verified' : 'ready',
          previous.invalidated_at !== undefined ? 'verification_invalidated' : undefined, current.sha256, fileIdentity(path))
        return
      }
      const current = localFile({ id: group.id, owner: group.owner, directory: envelope.working_directory }, artifact.path!)
      if (sha(current.data) !== artifact.sha256) throw new Error('changed')
    } catch (error) {
      const failure = fileError(error)
      if (artifact.file && failure.code === 'not_found') this.mark(group.id, artifact.id, 'missing', 'not_found')
      if (artifact.file) throw failure
      throw new ClusterError(409, 'delivery_file_changed', `成果“${artifact.name}”已变化或无法读取，请登记新版本并重新验收。`)
    }
  }
  private path(group: TaskGroup, artifact: DeliveryArtifact): string {
    const envelope = this.repo.cluster!.envelopes.get(group.envelope_id!)
    if (!envelope?.working_directory || artifact.file?.root_id !== fileRootId(envelope.working_directory, 'project'))
      throw new ClusterError(409, 'verified_read_unavailable', '当前环境或文件根无法保证稳定读取此登记版本。')
    return locateFile(envelope.working_directory, artifact.file.relative_path).path
  }
  private mark(taskId: string, id: string, status: FileState, error?: string, observed?: string, identity?: string): void {
    const state = this.state(taskId), artifact = state.artifacts.find(file => file.id === id)
    if (artifact?.file) {
      // A refresh or download cannot release another assignment's write reservation.
      if (artifact.file.error_code === 'editing' && error !== 'hash_mismatch' && status !== 'missing') return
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
      this.mark(taskId, artifact.id, 'checking')
      matched = true
    }
    return matched
  }
  /** Suspend acceptance under the write lock. Only this assignment can release untouched versions. */
  beginWrite(taskId: string, paths: string[], reworkingTicket?: string): () => void {
    const group = this.repo.cluster!.groups.get(taskId)!, envelope = this.repo.cluster!.envelopes.get(group.envelope_id!)!
    const scopes = paths.map(path => projectFileScope(envelope.working_directory, path))
    const held = this.candidates(taskId).filter(artifact => artifact.file && artifact.file.invalidated_at === undefined && artifact.file.error_code !== 'editing' &&
      scopes.some(scope => pathsOverlap(scope, projectFileScope(envelope.working_directory, artifact.file!.relative_path))))
    for (const artifact of held) this.mark(taskId, artifact.id, 'checking', 'editing')
    return () => {
      if (!held.length) return
      const state = this.state(taskId)
      for (const prior of held) {
        const current = state.artifacts.find(file => file.id === prior.id)
        if (current?.file?.error_code !== 'editing' || current.file.invalidated_at !== undefined || !prior.file) continue
        const reservation = current.file
        try {
          const path = this.path(group, prior), identity = fileIdentity(path)
          if (prior.file.object_id ? prior.file.object_id === fileObjectId(path) : identity === prior.file.observed_identity) {
            const actual = fingerprint(path)
            if (actual.bytes === prior.bytes && actual.sha256 === prior.sha256 && fileIdentity(path) === identity) {
              current.file = { ...prior.file, observed_identity: identity }
              continue
            }
          }
          reservation.state = 'dirty'
          reservation.error_code = 'verification_invalidated'
        } catch (error) {
          reservation.error_code = fileError(error).code
          reservation.state = reservation.error_code === 'not_found' ? 'missing' : 'dirty'
        }
        reservation.invalidated_at = this.now() || new Date().toISOString()
      }
      this.save(taskId, state)
    }
  }
  inputs(taskId: string, step: PlanStep): DeliveryArtifact[] {
    const group = this.repo.cluster!.groups.get(taskId)!, plan = this.repo.cluster!.plans.get(group.plan_id!)!, state = this.state(taskId)
    const sourceStep = (file: DeliveryArtifact) => this.repo.tickets.get(file.ticket_id)?.cluster?.stepId
    const upstream = new Set<string>()
    const visit = (id: string) => { for (const dependency of plan.steps.find(item => item.id === id)?.depends_on ?? []) if (!upstream.has(dependency)) { upstream.add(dependency); visit(dependency) } }
    visit(step.id)
    const requested = step.input_files, candidates = this.candidates(taskId)
    const files = requested ? requested.map(input => {
      const expected = normalizeFilePath(input.path).toLowerCase()
      const file = candidates.findLast(file => file.plan_hash === plan.hash && sourceStep(file) === input.from_step && file.path?.toLowerCase() === expected)
      if (!file) throw new ClusterError(409, 'handoff_not_ready', `上游尚未登记输入文件“${input.path}”。`)
      return file
    }) : candidates.filter(file => independentVerification(step) || upstream.has(sourceStep(file) ?? ''))
    // Structured plans always specify input_files. Summary snapshots have no path to put in it.
    if (requested && independentVerification(step)) files.push(...candidates.filter(file =>
      !file.path && file.source_key === 'report:' + file.ticket_id && file.plan_hash === plan.hash &&
      group.ticket_ids.includes(file.ticket_id) && step.depends_on.includes(sourceStep(file) ?? '')))
    const selected = [...new Map([...files, ...state.artifacts.filter(file => step.reuse_artifact_ids?.includes(file.id))].map(file => [file.id, file])).values()]
    if (selected.length > 100) throw new ClusterError(409, 'budget_exhausted', '交接文件过多，请在计划中明确本步骤需要的输入文件。')
    return selected
  }
  async handoff(taskId: string, step: PlanStep, signal?: AbortSignal, files = this.inputs(taskId, step)) {
    const group = this.repo.cluster!.groups.get(taskId)!, envelope = this.repo.cluster!.envelopes.get(group.envelope_id!)!
    const receipts = []
    for (const file of files) {
      const source = this.repo.tickets.get(file.ticket_id)
      if (!this.completedSource(source, file) || file.plan_hash !== source?.cluster?.planHash)
        throw new ClusterError(409, 'handoff_not_ready', '来源工作项未正常结束，残留文件不能作为交接输入。')
      let observed: Awaited<ReturnType<typeof readHandoff>> | undefined
      if (file.file) {
        try {
          observed = await readHandoff(this.path(group, file), file, signal)
          if (file.file.object_id && observed.object_id !== file.file.object_id)
            throw new ClusterError(409, 'hash_mismatch', '交接文件身份已变化，需重新登记。')
          this.mark(taskId, file.id, file.file.invalidated_at !== undefined ? 'dirty' : 'ready')
        }
        catch (error) {
          const failure = fileError(error)
          this.mark(taskId, file.id, failure.code === 'not_found' ? 'missing' : failure.code === 'hash_mismatch' ? 'dirty' : 'checking', failure.code)
          throw failure
        }
      } else if (file.path) this.assertUnchanged(group, file)
      receipts.push({ artifact_id: file.id, revision: file.revision, sha256: file.sha256, bytes: file.bytes, name: file.name,
        source_step: source!.cluster!.stepId, source_ticket_id: file.ticket_id, source_assignment_id: file.assignment_id,
        plan_hash: file.plan_hash, state: 'ready', identity: observed?.identity, object_id: observed?.object_id,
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
    const accepted = file.file?.invalidated_at === undefined && !['dirty', 'missing', 'checking'].includes(file.file?.state ?? '') && manifest?.verification !== 'not_requested' && manifest?.artifact_ids.includes(id)
      && manifest.plan_hash === this.repo.cluster!.plans.get(group.plan_id!)?.hash
      && manifest.check_ids.some(checkId => checks.some(check => check.id === checkId && check.artifact_id === id && check.sha256 === file.sha256 && check.status === 'passed'))
    if (requireAccepted && !accepted) throw new ClusterError(409, 'verification_required', '此版本没有当前有效的验收清单，不能作为已验收版本下载。')
    if (!file.file) return new FileResponse(Buffer.from(file.data, 'base64'), headers)
    try {
      const path = this.path(group, file)
      if (working) {
        const envelope = this.repo.cluster!.envelopes.get(group.envelope_id!)!, stream = workingFile(envelope.working_directory!, file.file.relative_path).stream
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
  needsVerification(group: TaskGroup) {
    const files = this.candidates(group.id), result = this.assess(group, files), checks = result.selected
    if (result.failures.length || !files.length) return false
    for (const file of files) {
      const source = this.repo.tickets.get(file.ticket_id)
      if (!this.completedSource(source, file) || file.file?.invalidated_at !== undefined || file.file?.error_code === 'editing'
        || checks.some(c => c.artifact_id === file.id && c.sha256 === file.sha256 && c.status === 'failed')) return false
      if (file.path) this.assertUnchanged(group, file)
    }
    return !!result.incidents.length || result.stages.some(s => s.conclusion !== 'passed') ||
      checks.some(c => c.status !== 'passed') || files.some(file => !checks.some(c => c.artifact_id === file.id))
  }
  private assess(group: TaskGroup, files = this.candidates(group.id), state = this.state(group.id)) {
    return evaluateAcceptance(this.repo, group, state, files)
  }
  private scenarioInputs(group: TaskGroup, itemId: string) {
    const plan = this.repo.cluster!.plans.get(group.plan_id!)!
    const step = plan.steps.find(step => step.acceptance_items?.some(i => i.id === itemId))
    if (!step) return []
    const ticket = group.ticket_ids.map(id => this.repo.tickets.get(id)).find(t => t?.cluster?.stepId === step.id)
    const state = this.state(group.id), files = this.candidates(group.id)
    const receipt = state.receipts?.find(r => r.plan_hash === plan.hash && r.ticket_id === ticket?.id
      && r.assignment_id === ticket?.assignments.at(-1)?.id)
    return receipt?.inputs.map(f => currentTarget(f.artifact_id, step, state, files)) ?? []
  }
  detail(group: TaskGroup) {
    const state = this.state(group.id)
    if (!group.plan_id || !group.ticket_ids.length || !this.repo.cluster!.plans.get(group.plan_id)) return state
    const { stages, incidents } = this.assess(group, this.candidates(group.id), state)
    return { ...state, stages, unresolved_incident_ids: incidents.map(i => i.id) }
  }
  evidenceFor(group: TaskGroup, step: PlanStep) {
    const state = this.state(group.id), plan = this.repo.cluster!.plans.get(group.plan_id!)!
    const reviewer = group.ticket_ids.find(id => this.repo.tickets.get(id)?.cluster?.stepId === step.id)
    const checks = state.checks.filter(c => c.plan_hash === plan.hash && c.ticket_id === reviewer).map(c => {
      const file = state.artifacts.find(f => f.id === c.artifact_id)
      return { ...c, path: file?.path, name: file?.name, revision: file?.revision, source_key: file?.source_key }
    })
    const scenarios = state.scenarios?.filter(c => c.plan_hash === plan.hash && c.ticket_id === reviewer)
    const incidents = this.assess(group).incidents.filter(i => i.ticket_id === reviewer || !!(reviewer && this.repo.tickets.get(reviewer)?.cluster?.supplement))
    const scenario_inputs = reviewer && this.repo.tickets.get(reviewer)?.cluster?.supplement && step.acceptance_items?.map(item =>
      ({ item_id: item.id, artifact_ids: this.scenarioInputs(group, item.id) }))
    return checks.length || scenarios?.length || incidents.length || scenario_inputs?.length ? { checks, scenarios, incidents, scenario_inputs } : undefined
  }
  supplementItems(group: TaskGroup) {
    const missing = new Set(this.assess(group).stages.flatMap(s => s.gaps.map(g => g.item_id)))
    return this.repo.cluster!.plans.get(group.plan_id!)!.steps.flatMap(s => s.acceptance_items ?? []).filter(item => missing.has(item.id))
  }
  failedScenarios(group: TaskGroup) {
    const files = this.candidates(group.id)
    return this.assess(group, files).failures.flatMap(f => files.filter(file => f.artifact_ids.includes(file.id)).map(file => ({
      file, check: { ticket_id: f.ticket_id, method: f.method, evidence: JSON.stringify({ item_id: f.item_id,
        input: f.input, expected: f.expected, actual: f.actual, reproduce: f.reproduce }) },
    })))
  }
  dependencyBlocker(group: TaskGroup, dependency: Ticket, step: PlanStep) {
    const stage = this.assess(group).stages.find(item => item.ticket_id === dependency.id)
    if (!stage || ['blocked', 'rework'].includes(stage.conclusion)) return stage?.reason ?? '尚无独立验收依据'
    return this.requirementsBlocker(group, step)
  }
  requirementsBlocker(group: TaskGroup, step: PlanStep) {
    if (!step.requires_acceptance?.length) return
    const result = this.assess(group)
    const passed = new Set(result.stages.flatMap(stage => ['passed', 'conditional'].includes(stage.conclusion)
      ? result.scenarios.filter(f => stage.scenario_ids.includes(f.id) && f.status === 'passed'
        && !stage.gaps.some(g => g.item_id === f.item_id)).map(f => f.item_id) : []))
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
  prepare(group: TaskGroup): string | undefined {
    const state = this.state(group.id), artifacts = this.candidates(group.id)
    const plan = this.repo.cluster!.plans.get(group.plan_id!)!
    const independent = plan.steps.some(independentVerification) || group.ticket_ids.some(id => this.repo.tickets.get(id)?.cluster?.supplement)
    if (!artifacts.length) return '尚未登记交付成果，请由总控安排成果整理。'
    if (artifacts.some(artifact => {
      const source = this.repo.tickets.get(artifact.ticket_id)
      return !this.completedSource(source, artifact)
    })) return '成果来源工作项尚未确认完成，请总控核查来源并重新整理成果。'
    const { stages, selected, incidents, failures } = this.assess(group, artifacts, state)
    if (selected.some(check => check.status === 'failed') || failures.length) return '独立验收尚未全部通过，已发现缺陷，请由总控安排返工后重新验收。'
    if (incidents.length) return '验收期间存在待核查事件，须查证原始数据与测试影响后再交付。' + incidents[0]!.reason
    if (artifacts.some(f => f.file?.invalidated_at !== undefined || f.file?.state === 'checking'))
      return '成果已变化或写入尚未完成，需核对版本后重新验收。'
    if (independent && artifacts.some(artifact => !selected.some(check => check.artifact_id === artifact.id))) return '成果已登记，仍有成果缺少独立验收记录；总控可在授权和次数允许时申请补验，否则请重新规划。'
    if (selected.some(check => check.status !== 'passed')) return '独立验收尚未全部通过，请查看问题并交给总控安排返工或补充验证。'
    if (stages.some(s => s.conclusion === 'blocked') || stages.length !== plan.steps.filter(independentVerification).length)
      return '阶段缺少必要的独立实测结果，请总控核实并安排补验。'
    for (const artifact of artifacts) if (artifact.path) this.assertUnchanged(group, artifact)
    const manifest = { id: randomUUID(), plan_hash: plan.hash, verification: independent ? 'passed' as const : 'not_requested' as const,
      ...(independent ? { scope: stages.some(s => s.conclusion === 'conditional') ? 'engineering_candidate' as const : 'full' as const,
        stages, scenario_ids: stages.flatMap(s => s.scenario_ids) } : {}),
      artifact_ids: artifacts.map(item => item.id), check_ids: selected.map(item => item.id), created_at: this.now() }
    state.manifest = { ...manifest, hash: 'sha256:' + sha(Buffer.from(JSON.stringify(manifest))) }
    delete state.rejection; this.save(group.id, state)
  }
  complete(group: TaskGroup): void {
    this.confirm(group, this.state(group.id).manifest!.hash, undefined, 'approve')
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
