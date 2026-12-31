/** Evidence belongs to the exact input version supplied to this verification attempt. */
import { watch, type FSWatcher } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { Store } from '../app/store.ts'
import type { DeliveryArtifact, DeliveryOutput, VerificationIncident, VerificationReceipt } from './delivery-model.ts'
import type { TaskDelivery } from './delivery.ts'
import type { FileChangeSummary } from './file-changes.ts'
import { pathsOverlap, projectFileScope } from './file-handoff.ts'
import { canonical, fileIdentity, fileObjectId, fingerprint, locateFile } from './file-storage.ts'
import { reportVersion } from './verifier-report-review.ts'
export { reconcileVerifierReports, saveVerifierReportReviews, writtenReports } from './verifier-report-review.ts'

export interface VerificationWindow {
  report_basis?: string
  /** Filled by NativeDispatcher after it receives the actual adapter result. */
  report_state?: 'ready' | 'blocked' | 'failed'
  review_reason?: string
  review_cause?: VerificationReceipt['review_cause']
  inputs: DeliveryArtifact[]
  review: { artifact_id: string; reason: string }[]
  incidents: Pick<VerificationIncident, 'path' | 'kind' | 'reason' | 'affected_ids' | 'peer' | 'observation'>[]
}
export interface Writer { group: string; ticket: string; assignment: string; own: string[] }
type Receipt = { artifact_id: string; object_id?: string; identity?: string }

/** Watch just the parents of handed-off paths, including ignored/generated input files.
 * A rename or a witnessed discrepancy cannot be undone by restoring the original bytes. */
export function monitorInputs(root: string, inputs: DeliveryArtifact[], receipts: Receipt[]) {
  const observed = new Map<string, string>(), watches: FSWatcher[] = []
  const changes = new Map<string, number>()
  const identities = new Map(receipts.map(row => [row.artifact_id, row]))
  const parents = new Map<string, Map<string, DeliveryArtifact>>()
  const mark = (file: DeliveryArtifact, reason: string) => {
    if (!observed.has(file.id)) observed.set(file.id, reason)
  }
  function inspect(file: DeliveryArtifact) {
    if (observed.has(file.id)) return
    try {
      const path = locateFile(root, file.path!).path, before = fileObjectId(path)
      const expected = identities.get(file.id)?.object_id
      if (expected && before !== expected) return mark(file, '交接后文件身份已变化')
      const current = fingerprint(path)
      if (current.sha256 !== file.sha256 || current.bytes !== file.bytes || fileObjectId(path) !== before)
        mark(file, '验收期间输入内容或身份已变化')
    } catch { mark(file, '验收期间输入缺失、读取不完整或路径不安全') }
  }
  for (const file of inputs) if (file.path) {
    const path = canonical(resolve(root, file.path)), parent = dirname(path)
    if (!parents.has(parent)) parents.set(parent, new Map())
    parents.get(parent)!.set(path, file)
  }
  for (const [parent, files] of parents) {
    const incomplete = () => { for (const file of files.values()) mark(file, '无法确认验收期间的文件身份与内容') }
    try {
      const watcher = watch(parent, { persistent: false }, (kind, name) => {
        if (!name) return incomplete()
        const file = files.get(canonical(resolve(parent, name)))
        if (!file) return
        if (kind === 'rename') mark(file, '验收期间观测到文件替换，首尾摘要相同也须复核')
        else {
          const count = (changes.get(file.id) ?? 0) + 1
          changes.set(file.id, count)
          if (count > 1) mark(file, '验收期间观测到多次变动，无法仅凭首尾摘要确认测试版本')
          else inspect(file)
        }
      })
      watcher.on('error', incomplete)
      watches.push(watcher)
    } catch { incomplete() }
  }
  const close = () => { for (const watcher of watches.splice(0)) watcher.close() }
  const identityChanged = (file: DeliveryArtifact) => {
    const identity = identities.get(file.id)?.identity
    if (!identity || !file.path) return false
    try { return identity !== fileIdentity(locateFile(root, file.path).path) }
    catch { return true }
  }
  return { close, changed: () => inputs.some(identityChanged), finish(summary?: FileChangeSummary) {
    close()
    const hints = new Set(summary?.verification?.hints.map(path => canonical(resolve(root, path))))
    for (const file of inputs) if (file.path) {
      const path = canonical(resolve(root, file.path))
      if (!summary || summary.verification?.unreadable.some(value => pathsOverlap(path, canonical(resolve(root, value)))))
        mark(file, '交接输入所在范围观察不完整')
      if (hints.has(path)) mark(file, '验证者的写入工具涉及被测成果，需核实操作和测试版本')
      if (identityChanged(file) && !changes.has(file.id)) mark(file, '输入属性已变化但缺少过程记录，无法排除中途替换')
      inspect(file)
    }
    return [...observed].map(([artifact_id, reason]) => ({ artifact_id, reason }))
  } }
}

/** Cross-check declaration, completed attempt and current registered bytes. Temporal overlap
 * by itself is never attribution, nor does it confer authority on another verifier. */
function peerReceipt(store: Store, delivery: TaskDelivery, peers: Writer[], root: string, path: string) {
  try {
    const target = projectFileScope(root, path)
    for (const peer of peers) {
      if (!peer.own.some(scope => pathsOverlap(scope, target))) continue
      const ticket = store.tickets.get(peer.ticket)
      if (ticket?.cluster?.taskGroupId !== peer.group || ticket.assignments.at(-1)?.id !== peer.assignment) continue
      const file = delivery.candidates(peer.group).find(file => file.assignment_id === peer.assignment && file.ticket_id === peer.ticket &&
        file.plan_hash === ticket.cluster?.planHash && file.path && projectFileScope(root, file.path) === target)
      if (!file || file.file?.invalidated_at || !delivery.completedSource(ticket, file)) continue
      const objectId = fileObjectId(target), current = fingerprint(target)
      if (current.sha256 !== file.sha256 || current.bytes !== file.bytes || objectId !== fileObjectId(target) ||
          file.file?.object_id && file.file.object_id !== objectId) continue
      return { ticket_id: peer.ticket, assignment_id: peer.assignment, artifact_id: file.id,
        plan_hash: file.plan_hash, revision: file.revision, sha256: file.sha256 }
    }
  } catch { /* An ambiguous path cannot establish ownership. */ }
}

export function classifyChanges(store: Store, delivery: TaskDelivery, root: string, window: VerificationWindow, own: string[],
  peers: Writer[], summary?: FileChangeSummary, runtime?: DeliveryOutput['runtime_changes'], scratchFailure?: string) {
  const key = (path: string) => canonical(resolve(root, path))
  const inputs = new Map(window.inputs.filter(file => file.path).map(file => [key(file.path!), file.id]))
  const hints = new Set(summary?.verification?.hints.map(key))
  const { incidents } = window
  if (scratchFailure) incidents.push({ path: scratchFailure, kind: 'unresolved', reason: '验收临时目录身份异常，未自动回滚或删除' })
  if (!summary || summary.partial) {
    const missing = summary?.verification?.unreadable ?? []
    for (const path of missing.length ? missing : ['.'])
      incidents.push({ path, kind: 'unresolved', reason: '工作区观察不完整，请核对未观察范围' })
  }
  const changed = new Set<string>()
  for (const change of summary?.files ?? []) {
    const path = change.path, target = key(path)
    changed.add(target)
    const affected = inputs.get(target)
    if (affected && !window.review.some(row => row.artifact_id === affected)) continue // confirmed metadata-only touch
    if (!affected && own.some(scope => pathsOverlap(scope, target))) continue
    const peer = !hints.has(target) && peerReceipt(store, delivery, peers, root, path)
    if (peer) {
      incidents.push({ path, kind: 'parallel', reason: '并行写入声明、已完成尝试和登记内容一致', peer, affected_ids: affected ? [affected] : [] })
      continue
    }
    const activity = runtime?.find(item => item.paths.includes(path))
    const owners = peers.filter(writer => writer.own.includes(target))
    if (activity && !owners.length && change.kind === 'added' && !affected && !hints.has(target)) {
      incidents.push({ path, kind: 'runtime', reason: [activity.ownership, activity.activity, activity.stopped, activity.evidence].join(' · ') })
      continue
    }
    const reason = affected ? '被测成果已变化，待核查影响和来源'
      : change.kind === 'added' ? '未确认来源的新增文件' : '既有数据被改写或删除，需核查原始数据和测试可信度'
    // A verifier's report is never a candidate deliverable. Pin this observer's
    // bytes now, then wait for both attempts and the actual write to finish.
    let observation: VerificationIncident['observation'] = null
    if (!affected && change.kind === 'added' && !hints.has(target) && !summary?.partial) {
      const writer = owners.length === 1 && owners[0]
      if (writer && writer.group === summary?.scope_id) try {
        const { bytes, sha256, object_id } = reportVersion(root, path)
        if (bytes === change.bytes) observation = { ticket_id: writer.ticket, assignment_id: writer.assignment, bytes, sha256, object_id }
      } catch { /* Missing or ambiguous identity stays unresolved. */ }
    }
    incidents.push({ path, kind: 'unresolved', reason, affected_ids: affected ? [affected] : [], observation })
  }
  for (const item of window.review) {
    const path = window.inputs.find(file => file.id === item.artifact_id)?.path
    if (path && !changed.has(key(path)))
      incidents.push({ path, kind: 'unresolved', reason: item.reason, affected_ids: [item.artifact_id] })
  }
}
