/** Host snapshots, provenance and acceptance gates. A worker's ready state never proves acceptance. */
import { createHash, randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import type { Repositories } from '../core/ports.ts'
import type { Ticket } from '../core/model.ts'
import { ClusterError, type TaskGroup } from './model.ts'
import { DeliveryOutputSchema, type DeliveryArtifact, type DeliveryFile, type TaskDeliveryState } from './delivery-model.ts'
import { localFile } from './visuals.ts'
import type { VisualBlock } from './visual-model.ts'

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
    return state
  }
  private save(id: string, state: TaskDeliveryState) { this.repo.cluster!.deliveries.save(id, state) }
  invalidate(id: string, newRound = false): void {
    const state = this.state(id)
    if (newRound) state.archived_artifact_ids = state.artifacts.map(item => item.id)
    delete state.manifest; this.save(id, state)
  }
  /** Only latest versions are offered to the verifier; all old bytes and checks remain auditable. */
  candidates(id: string): DeliveryArtifact[] {
    const latest = new Map<string, DeliveryArtifact>()
    const state = this.state(id), archived = new Set(state.archived_artifact_ids)
    for (const artifact of state.artifacts) if (!archived.has(artifact.id)) latest.set(artifact.path?.toLowerCase() ?? artifact.source_key ?? `report:${artifact.ticket_id}`, artifact)
    return [...latest.values()]
  }
  capture(ticket: Ticket, assignmentId: string, output: { summary: string; delivery?: unknown; blocks?: VisualBlock[] }, legacy = false): void {
    const cluster = ticket.cluster!, group = this.repo.cluster!.groups.get(cluster.taskGroupId)!
    const assignment = ticket.assignments.at(-1)!
    if (assignment.id !== assignmentId || (legacy ? ticket.ended?.outcome !== 'completed' : !!ticket.ended) || group.plan_id === undefined) throw new ClusterError(409, 'delivery_source_expired', '成果来源工作项已失效。')
    const envelope = this.repo.cluster!.envelopes.get(group.envelope_id!)!
    const agent = envelope.bindings?.find(item => item.step_id === cluster.stepId)?.configuration.agent
    if (!agent) throw new ClusterError(409, 'delivery_binding_missing', '缺少成果来源的 Agent 配置。')
    const state = this.state(group.id), structured = output.delivery === undefined ? undefined : DeliveryOutputSchema.parse(output.delivery)
    if (cluster.role === 'verifier') {
      if (structured?.files.length) throw new ClusterError(400, 'verifier_changed_artifacts', '验证角色应提交验收记录，不能同时制作交付成果。')
      const candidates = this.candidates(group.id)
      for (const check of structured?.checks ?? []) {
        const artifact = candidates.find(item => item.id === check.artifact_id)
        if (!artifact || check.sha256 !== artifact.sha256) throw new ClusterError(409, 'verification_version_conflict', '验收记录未对应当前成果版本。')
        if (artifact.agent_id === agent.id || artifact.ticket_id === ticket.id) throw new ClusterError(409, 'verification_not_independent', '成果制作成员不能验收自己的成果。')
        if (artifact.path && check.status === 'passed') this.assertUnchanged(group, artifact)
        state.checks.push({ ...check, id: randomUUID(), ticket_id: ticket.id, assignment_id: assignmentId, agent_id: agent.id,
          plan_hash: cluster.planHash, created_at: this.now() })
      }
    } else {
      if (state.artifacts.some(item => item.assignment_id === assignmentId)) return
      if (structured?.checks.length) throw new ClusterError(400, 'verification_role_required', '独立验收记录必须由计划中的验证角色提交。')
      const files: { path: string; name: string; artifact_id?: string }[] = structured?.files.length ? structured.files : (output.blocks ?? []).flatMap(block =>
        block.type === 'file' && !block.error && block.artifact_id ? [{ path: /^(?:artifact:|data:|https?:)/i.test(block.source) ? '' : block.source,
          name: block.name, artifact_id: block.artifact_id }] : [])
      if (files.length > 24) throw new ClusterError(400, 'delivery_limit', '单次成果最多 24 个文件。')
      let bytes = 0
      const sources = files.length ? files : [{ path: '', name: ticket.title + '.txt' }]
      for (const source of sources) {
        // Replaying the same native result must not make new versions or replace verification evidence.
        if (source.path && envelope.environment?.kind === 'docker') throw new ClusterError(409, 'delivery_file_unavailable', '容器成果请先通过已授权工具复制到项目目录，再登记本机文件。')
        const resource = 'artifact_id' in source && source.artifact_id ? this.repo.cluster!.deliveries.visual(source.artifact_id) : undefined
        if (resource && (resource.owner !== group.owner || resource.scope_id !== group.id)) throw new ClusterError(403, 'delivery_scope', '成果资源不属于当前任务。')
        const file = source.path ? localFile({ id: group.id, owner: group.owner, directory: envelope.working_directory }, source.path)
          : { data: resource ? Buffer.from(resource.data, 'base64') : Buffer.from(output.summary), mediaType: resource?.media_type ?? 'text/plain', name: source.name, path: '' }
        const sourceKey = file.path.toLowerCase() || (resource ? `inline:${source.name.toLowerCase()}` : `report:${ticket.id}`)
        if (state.artifacts.some(item => item.assignment_id === assignmentId && item.source_key === sourceKey)) continue
        bytes += file.data.length
        if (bytes > 24 * 1024 * 1024) throw new ClusterError(400, 'delivery_limit', '单次成果合计超过 24 MiB。')
        const artifact: DeliveryArtifact = { id: randomUUID(), name: source.name, source_key: sourceKey, ...(file.path ? { path: file.path } : {}),
          revision: 1 + state.artifacts.filter(item => item.source_key === sourceKey).length,
          sha256: sha(file.data), bytes: file.data.length, media_type: office[extname(source.path).toLowerCase()] ?? file.mediaType,
          ticket_id: ticket.id, assignment_id: assignmentId, agent_id: agent.id, plan_hash: cluster.planHash, created_at: this.now() }
        this.repo.cluster!.deliveries.addFile({ ...artifact, task_group_id: group.id, owner: group.owner, data: file.data.toString('base64') })
        state.artifacts.push(artifact)
      }
    }
    delete state.manifest; this.save(group.id, state)
  }
  importLegacy(group: TaskGroup): void {
    for (const id of group.ticket_ids) {
      const ticket = this.repo.tickets.get(id), assignment = ticket?.assignments.at(-1)
      if (ticket?.ended?.outcome === 'completed' && ticket.cluster?.role !== 'verifier' && assignment?.report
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
      const current = localFile({ id: group.id, owner: group.owner, directory: envelope.working_directory }, artifact.path!)
      if (sha(current.data) !== artifact.sha256) throw new Error('changed')
    } catch { throw new ClusterError(409, 'delivery_file_changed', `成果“${artifact.name}”已变化或无法读取，请登记新版本并重新验收。`) }
  }
  private validChecks(group: TaskGroup) {
    const plan = this.repo.cluster!.plans.get(group.plan_id!)!
    return this.state(group.id).checks.filter(check => check.plan_hash === plan.hash && group.ticket_ids.includes(check.ticket_id)
      && this.repo.tickets.get(check.ticket_id)?.ended?.outcome === 'completed'
      && this.repo.tickets.get(check.ticket_id)?.assignments.at(-1)?.id === check.assignment_id)
  }
  prepare(group: TaskGroup): string | undefined {
    const state = this.state(group.id), artifacts = this.candidates(group.id), checks = this.validChecks(group)
    const plan = this.repo.cluster!.plans.get(group.plan_id!)!
    const independent = plan.steps.some(step => step.role === 'verifier')
    if (!artifacts.length) return '尚未登记交付成果，请由总控安排成果整理。'
    if (artifacts.some(artifact => {
      const source = this.repo.tickets.get(artifact.ticket_id)
      return source?.ended?.outcome !== 'completed' || source.assignments.at(-1)?.id !== artifact.assignment_id
    })) return '成果来源工作项尚未确认完成，请总控核查来源并重新整理成果。'
    const selected = artifacts.flatMap(artifact => {
      const byReviewer = new Map<string, (typeof checks)[number]>()
      for (const check of checks) if (check.artifact_id === artifact.id && check.sha256 === artifact.sha256) byReviewer.set(check.ticket_id, check)
      return [...byReviewer.values()]
    })
    if (independent && artifacts.some(artifact => !selected.some(check => check.artifact_id === artifact.id))) return '成果已登记，仍有成果缺少独立验收记录；请交给总控补充验收。'
    if (selected.some(check => check.status !== 'passed')) return '独立验收尚未全部通过，请查看问题并交给总控安排返工或补充验证。'
    for (const artifact of artifacts) if (artifact.path) this.assertUnchanged(group, artifact)
    const manifest = { id: randomUUID(), plan_hash: plan.hash, verification: independent ? 'passed' as const : 'not_requested' as const,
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
    if (manifest.verification === 'not_requested' && this.repo.cluster!.plans.get(group.plan_id!)!.steps.some(step => step.role === 'verifier'))
      throw new ClusterError(409, 'delivery_not_ready', '已确认计划安排了独立验收，不能跳过。')
    const candidates = this.candidates(group.id)
    if (JSON.stringify(candidates.map(item => item.id)) !== JSON.stringify(manifest.artifact_ids)
      || manifest.check_ids.some(id => !this.validChecks(group).some(check => check.id === id && check.status === 'passed')))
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
    return file
  }
}
