/** A working version may be read by its interrupted editor only. It is never a registered result. */
import { lstatSync } from 'node:fs'
import type { Store } from '../app/store.ts'
import type { Assignment, Ticket } from '../core/model.ts'
import { explicitResumeThread } from './branch-scheduling.ts'
import type { DeliveryArtifact } from './delivery-model.ts'
import { digest } from './engine.ts'
import { editableInputs, projectFileScope, projectHostPath } from './file-handoff.ts'
import { fileError, fileIdentity, fileObjectId, fingerprint, locateFile } from './file-storage.ts'
import { legacyHandoff } from './handoff-history.ts'
import { ClusterError, type ExecutionEnvelope, type NativeRecovery, type PlanStep } from './model.ts'

export interface WorkingVersion {
  artifact_id: string; path: string; original_sha256: string; source_id: string
  sha256: string; bytes: number; object_id: string; identity: string
}
export interface ResumeReview {
  thread: string; source_id: string; token: string; legacy: boolean
  files: { path: string; original_sha256: string; sha256: string }[]
  pending: number; unknown: number
}
const conflict = (reason: string): never => { throw new ClusterError(409, 'working_version_conflict', reason) }

function pin(envelope: ExecutionEnvelope, file: DeliveryArtifact, source_id: string): WorkingVersion {
  try {
    const { path } = locateFile(envelope.working_directory, file.path!)
    const identity = fileIdentity(path), object_id = fileObjectId(path)
    const hash = fingerprint(path)
    if (identity !== fileIdentity(path) || fileObjectId(path) !== object_id) conflict('工作文件核对期间发生变化，请重新检查。')
    return { artifact_id: file.id, path: file.path!, original_sha256: file.sha256, source_id, identity, object_id, ...hash }
  } catch (error) { throw fileError(error) }
}

/** Capture exact bytes at the completed edit, while this attempt still owns the path.
 * A directory grant, a filesystem watcher or a file left by a shell is insufficient. */
export function workingEdits(step: PlanStep, envelope: ExecutionEnvelope, inputs: DeliveryArtifact[], assignmentId: string,
  inherited: ReadonlyMap<string, WorkingVersion>) {
  const allowed = editableInputs(step, envelope, inputs)
  const versions = new Map<string, WorkingVersion>()
  const started = new Map<string, Set<string>>()
  const root = envelope.working_directory
  const paths = new Map(allowed.map(file => [projectFileScope(root, file.path!), file]))
  const touched = new Set<string>()
  let thread: unknown, turn: unknown
  return {
    event(type: string, data: Record<string, unknown>) {
      if (type === 'session.started') { thread = data.thread_id; turn = undefined }
      if (type === 'session.turn') turn = data.turn_id
      if (!allowed.length || type !== 'item/started' && type !== 'item/completed') return
      const item = data.item as { type?: string; id?: string; status?: string; changes?: { path: string; kind?: { type?: string; move_path?: string; movePath?: string } }[] } | undefined
      if (item?.type !== 'fileChange' || !item.id || !Array.isArray(item.changes)) return
      const edits = new Set<string>()
      for (const change of item.changes) {
        try {
          const rel = projectHostPath(root, change.path, envelope.environment)
          const file = paths.get(projectFileScope(root, rel))
          if (!file) continue
          touched.add(file.id)
          versions.delete(file.id)
          if (change.kind?.type !== 'update' || change.kind.movePath || change.kind.move_path ||
            data.threadId !== undefined && data.threadId !== thread || data.turnId !== undefined && data.turnId !== turn) continue
          edits.add(file.id)
          if (type === 'item/completed' && item.status === 'completed' && started.get(item.id)?.has(file.id))
            versions.set(file.id, pin(envelope, file, assignmentId))
        } catch { /* an unreadable edit cannot become a checkpoint */ }
      }
      if (type === 'item/started') started.set(item.id, edits)
      else started.delete(item.id)
    },
    finish(verified: { path: string; sha256: string; object_id: string }[] = []) {
      const result: WorkingVersion[] = []
      for (const file of allowed) {
        try {
          const current = pin(envelope, file, assignmentId)
          if (current.sha256 === file.sha256) continue
          const paired = touched.has(file.id)
          const prior = paired ? versions.get(file.id) : inherited.get(file.id)
          if (prior && digest({ ...prior, source_id: assignmentId }) === digest(current) ||
            !paired && verified.some(v => v.object_id === current.object_id && v.sha256 === current.sha256 &&
              paths.get(projectFileScope(root, v.path))?.id === file.id))
            result.push(current)
        } catch { /* the original handoff will block a missing or ambiguous file */ }
      }
      return result
    },
  }
}

/** Old hosts have no editor checkpoint. Allow a comparison only in the explicit
 * review path. Require an edit receipt, matching original file identity and a
 * pre-stop observation. A later panel refresh alone cannot supply the proof. */
function legacyVersions(store: Store, ticket: Ticket, source: Assignment, envelope: ExecutionEnvelope, allowed: DeliveryArtifact[],
  history: NonNullable<ReturnType<typeof legacyHandoff>>) {
  const begin = Date.parse(source.startedAt ?? ''), cutoff = Date.parse(history.stopped)
  if (!Number.isFinite(begin) || !Number.isFinite(cutoff) || !allowed.length) return conflict('缺少中断时的文件依据。')
  // Project only edit metadata. Do not read commands, diffs or tool output into the review.
  const events = store.db.prepare(`SELECT e.value ->> '$.type' AS type, e.value ->> '$.at' AS at,
    e.value ->> '$.data.assignment_id' AS editor, e.value ->> '$.data.item.id' AS item,
    e.value ->> '$.data.item.status' AS status, c.value ->> '$.path' AS path, c.value ->> '$.kind.type' AS kind,
    coalesce(c.value ->> '$.kind.move_path', c.value ->> '$.kind.movePath') AS moved
    FROM cluster_event e, json_each(e.value,'$.data.item.changes') c WHERE e.group_id=? AND e.seq>? AND
      e.value ->> '$.type' IN ('native.item/started','native.item/completed') AND
      e.value ->> '$.data.item.type'='fileChange' ORDER BY e.seq`).all(ticket.cluster!.taskGroupId, history.lock)
  const paths = new Map(allowed.map(file => [projectFileScope(envelope.working_directory, file.path!), file.id]))
  const pending = new Map<string, string>(), edited = new Set<string>()
  for (const event of events) {
    const path = (value: string) => projectFileScope(envelope.working_directory,
      projectHostPath(envelope.working_directory, value, envelope.environment))
    const id = paths.get(path(String(event.path)))
    if (event.moved && paths.has(path(String(event.moved)))) return conflict('工作文件曾被移动，无法核对旧版本。')
    if (!id) continue
    const at = Date.parse(String(event.at))
    if (event.editor !== source.id || typeof event.item !== 'string' || !event.item.trim() ||
      event.kind !== 'update' || event.moved || !Number.isFinite(at) || at < begin || at > cutoff)
      return conflict('旧工作文件存在归属或时间不明的修改。')
    if (event.type === 'native.item/started' && !pending.has(id) && event.status === 'inProgress') pending.set(id, event.item)
    else if (event.type === 'native.item/completed' && pending.get(id) === event.item && event.status === 'completed') {
      pending.delete(id)
      edited.add(id)
    } else return conflict('旧工作文件缺少配对的编辑回执。')
  }
  const versions: WorkingVersion[] = []
  for (const file of allowed) {
    const current = pin(envelope, file, source.id)
    if (current.sha256 === file.sha256 && current.object_id === file.file!.object_id && !pending.has(file.id)) continue
    const stat = lstatSync(locateFile(envelope.working_directory, current.path).path)
    const changed = Date.parse(file.file!.invalidated_at ?? '')
    if (!edited.has(file.id) || pending.has(file.id) ||
      file.file!.object_id !== current.object_id || current.sha256 !== file.file!.observed_sha256 ||
      current.sha256 === file.sha256 || !Number.isFinite(changed) || changed < begin ||
      changed > cutoff || stat.mtimeMs < begin || Math.max(stat.ctimeMs, stat.mtimeMs) > cutoff)
      return conflict('旧工作版本缺少可核对的编辑和退出记录，已阻止接续。')
    versions.push(current)
  }
  if (!versions.length) return conflict('没有可核对的旧工作版本。')
  return versions
}

/** A temporary read failure after owner review can be checked again. The original
 * pair still needs its complete legacy evidence and every later load must have
 * the new host's positive proof that it never reached the adapter. */
function reviewedHistory(store: Store, ticket: Ticket, envelope: ExecutionEnvelope, inspect: (id: string) => NativeRecovery | undefined) {
  const [source, load, ...tail] = ticket.assignments
  if (!tail.length) return legacyHandoff(store, ticket, envelope)
  if (!source?.native?.execution || !load || load.state !== 'ended' || load.endedReason !== 'retried') return
  const execution = digest(source.native.execution)
  if (tail.some(attempt => {
    const native = attempt.native
    return !attempt.resumeReviewToken || !attempt.startedAt || attempt.reworkFeedback || attempt.reworkSession ||
      attempt.resumeSourceId || attempt.replacedThread || attempt.freshAfter || attempt.input_snapshot || attempt.input_artifact_ids ||
      attempt.workingVersions || attempt.deliveredAt || native?.state !== 'interrupted' || native.switched ||
      native.thread_id !== undefined || !native.execution || digest(native.execution) !== execution ||
      native.diagnostic?.phase !== 'handoff' || native.diagnostic.partial !== false || inspect(attempt.id)?.session_unavailable
  })) return
  const history = legacyHandoff(store, { ...ticket, assignments: [source, load] }, envelope)
  if (!history || explicitResumeThread({ ...ticket, assignments: [source, ...tail] }, inspect) !== history.thread) return
  return { ...history, evidence: digest([history.evidence, tail.map(a => [a.id, a.resumeReviewToken, a.native, inspect(a.id)])]) }
}

/** Return only evidence tied to this exact earlier attempt. Never use this to
 * qualify a new thread, a different ticket, a verifier, or an automatic retry. */
export function reviewContinuation(store: Store, ticket: Ticket, envelope: ExecutionEnvelope, step: PlanStep,
  inputs: DeliveryArtifact[], inspect: (id: string) => NativeRecovery | undefined, manual: boolean) {
  const last = ticket.assignments.at(-1)
  const normal = explicitResumeThread(ticket, inspect)
  const legacy = !normal && manual ? reviewedHistory(store, ticket, envelope, inspect) : undefined
  const thread = normal ?? legacy?.thread
  const source = thread && ticket.assignments.findLast(a => a.native?.thread_id === thread)
  if (!source || !last || !thread || !source.native || source.native.exit_unknown || source.native.late_receipt ||
    legacy && legacy.source_id !== source.id || source.native.execution?.envelope_id !== envelope.id ||
    source.native.execution?.grant_id !== store.cluster.groups.get(envelope.task_group_id)?.grant_id ||
    ticket.assignments.slice(ticket.assignments.indexOf(source)).some(a => store.get('native-peer-pending:' + a.id)) ||
    inspect(last.id)?.session_unavailable) return conflict('无法核对原会话、授权或旧操作终态。')
  const audit = inspect(source.id)
  if (!audit?.audit) return conflict('缺少原操作审计，无法核对工作版本。')
  const allowed = editableInputs(step, envelope, inputs)
  const versions = legacy ? legacyVersions(store, ticket, source, envelope, allowed, legacy) : source.workingVersions ?? []
  const working = new Map<string, WorkingVersion>()
  if (versions.length && (!source.input_snapshot || !source.input_artifact_ids?.length ||
    digest(source.input_artifact_ids) !== digest(inputs.map(f => f.id))))
    return conflict('上游输入版本已经变化，请重新核对。')
  for (const v of versions) {
    const file = allowed.find(f => f.id === v.artifact_id)
    if (!file || v.source_id !== source.id || digest(pin(envelope, file, source.id)) !== digest(v))
      return conflict('工作文件与中断时的记录不符，未沿用当前版本。')
    working.set(file.id, v)
  }
  if (manual) {
    for (const file of inputs) if (file.file && !working.has(file.id)) {
      const now = pin(envelope, file, source.id)
      if (file.sha256 !== now.sha256 || file.file.object_id && now.object_id !== file.file.object_id)
        return conflict('输入文件已变化，缺少当前工作项的编辑回执。')
    }
  } else if (versions.length && (!audit.tool_records_complete || audit.side_effects === 'external_or_unknown' ||
    audit.audit.pending || audit.audit.unknown))
    return conflict('有操作结果待核实，请逐项核对工作文件和历史操作后接续。')
  const token = digest({ task: envelope.task_group_id, envelope: envelope.hash, ticket: ticket.id, last: last.id, source: source.id,
    execution: source.native.execution, thread, turn: source.native.turn_id, audit, history: legacy?.evidence,
    inputs: inputs.map(f => [f.id, f.sha256, f.file?.object_id]), versions })
  const review: ResumeReview = { thread, token, source_id: source.id, legacy: !!legacy,
    files: versions.map(({ path, original_sha256, sha256 }) => ({ path, original_sha256, sha256 })),
    pending: audit.audit.pending, unknown: audit.audit.unknown }
  return { review, working }
}
