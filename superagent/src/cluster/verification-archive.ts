import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Store } from '../app/store.ts'
import { currentEvidence, currentTicket } from './continuity.ts'
import type { TaskDelivery } from './delivery.ts'
import { ClusterError, privateWorkspaceAccess, type ExecutionEnvelope, type TaskGroup } from './model.ts'
import type { TaskDeliveryState, VerificationReceipt } from './delivery-model.ts'
import { canonical, fileObjectId } from './file-storage.ts'
import { projectFileScope } from './file-handoff.ts'
import { resourceClaims, resourcesFor } from './resource-coordinator.ts'
import { VERIFICATION_REPORTS_DIR } from './verification-directory.ts'
import { checkedDirectory, checkedWorkspaceFile, workspaceSha } from './workspace-files.ts'
import { pin } from './workspace-handles.ts'

type Archive = NonNullable<VerificationReceipt['archive']>
type Intent = {
  group: TaskGroup; scope: ExecutionEnvelope; rootId: string; ticketId: string; assignmentId: string
  validate: () => void; delivery: TaskDelivery; agentName: string
}
const unavailable = () => new ClusterError(409, 'verification_archive',
  '验收报告未能安全归档。请核对项目的 ' + VERIFICATION_REPORTS_DIR + ' 目录、同名文件和写入授权，已有报告不会被覆盖。')

function status(state: TaskDeliveryState, receipt: VerificationReceipt,
  conclusion: ReturnType<TaskDelivery['verificationConclusion']>): Archive['status'] {
  const rows = [...state.checks, ...state.scenarios ?? []].filter(row => row.assignment_id === receipt.assignment_id)
  const outcomes = [...rows, ...receipt.raw_report?.delivery?.workspace_checks ?? []].map(row => row.status)
  if (outcomes.includes('failed') || conclusion === 'failed') return 'failed'
  if (outcomes.length && outcomes.every(s => s === 'not_applicable')) return 'not_applicable'
  if (conclusion !== 'passed' || outcomes.includes('pending') || rows.some(r => r.review_reason) ||
      state.incidents?.some(i => i.assignment_id === receipt.assignment_id && i.kind === 'unresolved')) return 'pending'
  return 'passed'
}

/** Authorize each reference by the receipt and current ticket, never by a filename or mtime.
 * A review may be downstream of the worker being sent back for repairs. */
export function reportHandoffs(store: Store, group: TaskGroup, planHash: string, ticketId: string,
  assignmentId: string, includePrior: boolean) {
  const dependencies = new Map<string, { agent_id: string; verification_report: Archive }>()
  const history: { ticket_id: string; assignment_id: string; agent_id: string; step_id: string
    verification_report: Archive; report: { summary: string } }[] = []
  const ticket = store.tickets.get(ticketId)
  const step = ticket?.cluster?.supplement?.step ?? store.cluster.plans.get(group.plan_id!)?.steps.find(s => s.id === ticket?.cluster?.stepId)
  const prior = ticket?.assignments.slice(0, -1).reverse().find(a => a.report?.state === 'ready')?.id
  const receipts = store.cluster.deliveries.get(group.id)?.receipts ?? []
  const linked = new Set<string>()
  for (const r of receipts) {
    if (!r.archive || !r.raw_report || r.review_reason || r.report_state !== 'ready' ||
        r.assignment_id === assignmentId || !currentEvidence(group, planHash, r)) continue
    const source = store.tickets.get(r.ticket_id)
    if (!source?.cluster || source.cluster.taskGroupId !== group.id) continue
    const latest = source.assignments.at(-1)
    const direct = latest?.id === r.assignment_id && step?.depends_on.includes(source.cluster.stepId)
    const recheck = r.ticket_id === ticketId && r.assignment_id === prior
    const rework = r.inputs.some(i => i.ticket_id === ticketId && i.assignment_id === prior)
    if (!direct && !(includePrior && (recheck || rework)) &&
        !(r.supplement_for && linked.has(r.supplement_for.assignment_id))) continue
    if (direct && latest?.report?.summary !== r.raw_report.summary ||
        workspaceSha(r.raw_report.summary) !== r.archive.sha256 || Buffer.byteLength(r.raw_report.summary) !== r.archive.bytes ||
        r.archive.path !== VERIFICATION_REPORTS_DIR + '/' + group.id + '/round-' + r.archive.round + '.md') throw unavailable()
    linked.add(r.assignment_id)
    if (direct) dependencies.set(r.assignment_id, { agent_id: r.agent_id, verification_report: r.archive })
    else history.push({ ticket_id: r.ticket_id, assignment_id: r.assignment_id, step_id: source.cluster.stepId,
      agent_id: r.agent_id, verification_report: r.archive, report: { summary: r.raw_report.summary } })
  }
  return { dependencies, history }
}

/** Archive the recorded reply, never a worker-supplied file or target. The fresh file is
 * pinned until the receipt commits. A rollback can retire only this exact new object. */
export function commitWorkerReport(store: Store, intent: Intent | undefined, register: () => void) {
  if (!intent) return store.atomic(register)
  const { group, scope, rootId, ticketId, assignmentId } = intent
  if (!scope.verification_reports || scope.workspace_access !== 'direct' && !privateWorkspaceAccess(scope) ||
      !scope.tools.includes('native') || !group.project_id || !/^[a-z0-9_-]+$/i.test(group.id) ||
      group.id !== scope.task_group_id || group.envelope_id !== scope.id) throw unavailable()
  const root = canonical(scope.working_directory)
  const folder = VERIFICATION_REPORTS_DIR + '/' + group.id
  const coordinator = resourcesFor(store)
  const lease = coordinator.acquire({ key: 'archive:' + assignmentId, root, owner: group.owner,
    projectId: group.project_id, taskId: group.id, authorization: scope.hash, mode: 'host',
    claims: resourceClaims(root, [folder]), resources: [], reason: '保存本轮独立验收报告。' })
  const held: ReturnType<typeof pin>[] = []
  let fresh: ReturnType<typeof pin> | undefined
  let registered = false
  try {
    intent.validate()
    held.push(pin(root, checkedDirectory(root, rootId), false, true))
    store.atomic(() => {
      register()
      registered = true
      const state = store.cluster.deliveries.get(group.id)
      const receipt = state?.receipts?.find(r => r.ticket_id === ticketId && r.assignment_id === assignmentId)
      const source = store.tickets.get(ticketId)
      const live = store.cluster.groups.get(group.id)
      if (!state || !receipt?.raw_report || receipt.report_state !== 'ready' || receipt.review_reason ||
          !live || !currentTicket(group, scope.plan_hash, source) || source.cluster.planHash !== receipt.plan_hash ||
          source.assignments.at(-1)?.id !== assignmentId || !currentEvidence(group, scope.plan_hash, receipt)) throw unavailable()
      if (receipt.archive) return
      const round = 1 + Math.max(0, ...state.receipts!.map(r => r.archive?.round ?? 0))
      const path = folder + '/round-' + round + '.md'
      const data = Buffer.from(receipt.raw_report.summary)
      const conclusion = intent.delivery.verificationConclusion(live, receipt.supplement_for?.ticket_id ?? receipt.ticket_id)
      const archive: Archive = { path, round, agent_name: intent.agentName, bytes: data.length,
        sha256: workspaceSha(data), status: status(state, receipt, conclusion) }
      receipt.archive = archive
      store.cluster.deliveries.save(group.id, state)
      store.cluster.events.add({ task_group_id: group.id, at: new Date().toISOString(),
        version: store.cluster.groups.get(group.id)!.version, type: 'verification.report_archived',
        data: { ticket_id: ticketId, assignment_id: assignmentId, agent_id: receipt.agent_id, ...archive } })
      coordinator.assert(lease)
      let parent = root
      for (const part of [VERIFICATION_REPORTS_DIR, group.id]) {
        const dir = join(parent, part)
        if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 })
        if (!readdirSync(parent).includes(part)) throw unavailable()
        held.push(pin(dir, checkedDirectory(dir), false, true))
        parent = dir
      }
      if (projectFileScope(root, path) !== canonical(join(root, path))) throw unavailable()
      const staging = join(parent, '.' + randomUUID() + '.tmp')
      writeFileSync(staging, data, { flag: 'wx', flush: true, mode: 0o600 })
      fresh = pin(staging, fileObjectId(staging), true, false)
      if (!checkedWorkspaceFile(staging, data.length).data.equals(data)) throw unavailable()
      fresh.rename(join(root, path))
    })
  } catch (error) {
    if (fresh) try { fresh.remove() } catch { /* Never remove a replacement by name. */ }
    if (!registered || error instanceof ClusterError) throw error
    throw unavailable()
  } finally {
    fresh?.close()
    for (const guard of held.reverse()) guard.close()
    coordinator.finish(lease)
  }
}
