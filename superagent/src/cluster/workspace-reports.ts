/** A report has immutable bytes and provenance, never a publishable project path. */
import type { Store } from '../app/store.ts'
import type { Repositories } from '../core/ports.ts'
import { currentEvidence, executionPlan } from './continuity.ts'
import type { DeliveryArtifact, TaskDeliveryState, VerificationReceipt } from './delivery-model.ts'
import { ClusterError, type ExecutionEnvelope, type PlanStep, type TaskGroup } from './model.ts'
import { checkedDirectory, workspaceSha } from './workspace-files.ts'
import { hashInputs, integrationHead } from './workspace-integration.ts'
import { loadWorkspace, type Workspace } from './workspace-store.ts'

export const reportArtifact = (file: DeliveryArtifact) =>
  !file.path && !file.file && file.source_key === 'report:' + file.ticket_id && file.media_type === 'text/plain'

export const staleReport = () => new ClusterError(409, 'verification_report_changed',
  '报告正文、来源、版本或只读输入已变化，请核对当前任务依据并重新安排验收。')

/** Never use a missing or superseded file handoff as permission to skip integration. */
export function reportsOnly(repo: Repositories, group: TaskGroup, files: DeliveryArtifact[]) {
  return !!files.length && files.every(reportArtifact) && integrationHead(repo, group.id)?.grantId !== group.grant_id
}

export function reportSource(repo: Repositories, group: TaskGroup, file: DeliveryArtifact) {
  const records = repo.cluster!, registered = records.deliveries.file(file.id)
  const ticket = repo.tickets.get(file.ticket_id), a = ticket?.assignments.at(-1), native = a?.native
  const plan = ticket && a && executionPlan(records, ticket, a)
  const step = plan?.steps.find(row => row.id === ticket?.cluster?.stepId)
  const bytes = registered && Buffer.from(registered.data, 'base64')
  if (!reportArtifact(file) || !registered || !bytes || registered.task_group_id !== group.id || registered.owner !== group.owner ||
      registered.id !== file.id || registered.source_key !== file.source_key || registered.revision !== file.revision ||
      registered.ticket_id !== file.ticket_id || registered.assignment_id !== file.assignment_id || registered.agent_id !== file.agent_id ||
      registered.plan_hash !== file.plan_hash || registered.sha256 !== file.sha256 || registered.bytes !== file.bytes ||
      !step || !plan || !ticket?.cluster || ticket.cluster.taskGroupId !== group.id || ticket.cluster.planHash !== file.plan_hash ||
      ticket.ended?.outcome !== 'completed' || a?.id !== file.assignment_id || a.state !== 'ended' || a.report?.state !== 'ready' ||
      !native?.execution || native.state !== 'completed' || native.exit_unknown || !native.turn_id || !native.thread_id ||
      native.requests?.some(r => r.state === 'pending') || bytes.length !== file.bytes ||
      workspaceSha(bytes) !== file.sha256 || !bytes.equals(Buffer.from(a.report.summary))) throw staleReport()
  const origin = records.envelopes.get(native.execution.envelope_id)
  const binding = origin?.bindings?.find(row => row.step_id === step.id)
  if (binding?.configuration.agent.id !== file.agent_id) throw staleReport()
  return { step, plan, native, text: bytes.toString('utf8') }
}

/** Bind the approved references and project identity, not unrelated project files.
 * A supplement must use the same source requirements and versions as its first review. */
export function reportBasis(repo: Repositories, group: TaskGroup, envelope: ExecutionEnvelope,
  step: PlanStep | undefined, files: DeliveryArtifact[], references: DeliveryArtifact[], tree?: Workspace) {
  if (!files.length || !files.every(reportArtifact)) throw staleReport()
  const root = envelope.working_directory
  const rootId = checkedDirectory(root, tree?.rootId)
  const reused = step ? step.reuse_artifact_ids : repo.cluster!.plans.get(group.plan_id!)?.steps.flatMap(s => s.reuse_artifact_ids ?? [])
  const reports = files.map(file => {
    const { native, plan, step: producer } = reportSource(repo, group, file)
    const current = currentEvidence(group, envelope.plan_hash, file)
    if (!current && !reused?.includes(file.id)) throw staleReport()
    if (current) {
      if (!native.workspace || native.workspace.projectRootId !== rootId) throw staleReport()
      const source = loadWorkspace(repo as Store, native.workspace.id)
      if (source.key !== file.assignment_id || source.taskId !== group.id || source.owner !== group.owner ||
          source.projectId !== group.project_id || source.rootId !== rootId ||
          !(source.state === 'delivered' || source.state === 'recycled' && group.continuity?.[file.ticket_id]?.plan_hash === file.plan_hash) ||
          !source.attempt?.settled || source.attempt.reportHash !== file.sha256 || source.attempt.ticketId !== file.ticket_id) throw staleReport()
    }
    return [file.id, file.ticket_id, file.assignment_id, file.agent_id, file.plan_hash, file.revision, file.sha256,
      file.bytes, producer, plan.goal, plan.constraints]
  })
  const refs = references.map(file => {
    if (reportArtifact(file)) reportSource(repo, group, file)
    return [file.id, file.ticket_id, file.assignment_id, file.revision, file.sha256, file.bytes, file.plan_hash]
  })
  return hashInputs([group.id, group.owner, group.project_id, group.goal, step, reports, refs, rootId])
}

export function reportReviewProof(receipt: VerificationReceipt, state: TaskDeliveryState, envelope: ExecutionEnvelope) {
  return hashInputs([receipt, state.checks.filter(c => c.assignment_id === receipt.assignment_id),
    state.scenarios?.filter(s => s.assignment_id === receipt.assignment_id) ?? [],
    envelope.environment ?? 'local', process.platform, process.arch])
}
