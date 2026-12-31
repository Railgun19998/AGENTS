/** Classify native tool receipts. Neither a model's summary nor a shell command string proves safety. */
import type { ExecutionEnvelope } from '../cluster/model.ts'
import type { FileChangeSummary } from '../cluster/file-changes.ts'
import { projectFileScope, projectHostPath } from '../cluster/file-handoff.ts'
import { fileObjectId, fingerprint, isWithin, locateFile } from '../cluster/file-storage.ts'
import { agyAttestation, mcpFrame } from './adapters/agy-tool-receipts.ts'
import { autoReviewMetadata, isAutoReview, receiptId } from './adapters/codex-tools.ts'

type Fields = Record<string, unknown>
interface Call {
  name: string; kind: 'readonly' | 'local' | 'unknown'; paths: Set<string>; ended: boolean
  deletes?: Set<string>
  thread?: string; turn?: string; status?: string; managed?: symbol
}
interface Review {
  thread: string; turn: string; target: string | null; action: string; started?: number; ended: boolean
}
export interface ToolAuditIssue { event: string; code: string; item_id?: string; review_id?: string; turn_id?: string }
function issue(event: string, code: string, item?: unknown, review?: unknown, turn?: unknown): ToolAuditIssue {
  return { event: receiptId(event) ?? 'unknown', code, item_id: receiptId(item), review_id: receiptId(review), turn_id: receiptId(turn) }
}
const managedReads = new Set(['project_list', 'project_find', 'project_search', 'project_read'])
const reads = new Set(['read_file', 'list_dir', 'grep_search', 'find_by_name', 'view_file', 'view_file_outline', 'view_code_item',
  'read', 'list_directory', 'search_files', 'glob', 'grep', 'read_bytes', 'search_file', 'file_inspect', 'document_read',
  'Read', 'Glob', 'Grep', 'NotebookRead', 'imageView', 'update_steps', 'update_plan', 'TodoWrite'])
const edits = new Set(['fileChange', 'write_file', 'edit_file', 'write_to_file', 'write', 'edit', 'Write', 'Edit', 'MultiEdit'])
const progress = new Set(['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction'])
const fields = (value: unknown): Fields => value && typeof value === 'object' ? value as Fields : {}

function pin(root: string, path: string) {
  const file = locateFile(root, path), object_id = fileObjectId(file.path), hash = fingerprint(file.path)
  if (fileObjectId(file.path) !== object_id) throw new Error('文件在副作用核查期间发生替换。')
  return { path: file.relative_path, object_id, ...hash }
}
export interface RecoveryProof { envelope_id: string; files: ReturnType<typeof pin>[] }
export function unchangedProof(proof: RecoveryProof, scope?: ExecutionEnvelope) {
  if (!scope || !proof.files.length || proof.envelope_id !== scope.id) return false
  try {
    return proof.files.every(prior => {
      const current = pin(scope.working_directory, prior.path)
      return current.object_id === prior.object_id && current.bytes === prior.bytes && current.sha256 === prior.sha256
    })
  } catch { return false }
}

export function observeTools(scope?: string) {
  const calls = new Map<string, Call>()
  const reviews = new Map<string, Review>(), failures: ToolAuditIssue[] = []
  const approvedWrites = new Set<string>()
  let currentEvent = '', denied = false, approvals = 0, opaque = false
  let thread: unknown, turnId: unknown, acp = false
  function problem(code: string, item?: unknown, review?: unknown, turn: unknown = turnId) {
    if (failures.length < 64) failures.push(issue(currentEvent, code, item, review, turn))
  }
  function autoReview(data: Fields, start: boolean) {
    const { threadId, turnId: turn, reviewId: id, targetItemId: target, action: { type }, review: { status },
      startedAtMs, completedAtMs } = autoReviewMetadata(data)
    if (status === 'denied') denied = true
    const reject = (code: string) => problem(code, target, id, turn)
    if (!threadId || !turn || !id || type === 'unknown' || target === undefined ||
      (target === null) !== (type === 'networkAccess')) return reject('review_invalid')
    if (thread !== undefined && thread !== threadId || turnId !== undefined && turnId !== turn)
      return reject('review_session_mismatch')
    const prior = reviews.get(id)
    if (start) {
      if (prior) return reject('review_duplicate_start')
      if (reviews.size >= 4096 || status !== 'inProgress') return reject('review_invalid_start')
      reviews.set(id, { thread: threadId, turn, target, action: type, started: startedAtMs, ended: false })
      return
    }
    if (!prior) return reject('review_missing_start')
    if (prior.ended) return reject('review_duplicate_end')
    if (prior.thread !== threadId || prior.turn !== turn || prior.target !== target || prior.action !== type ||
      prior.started !== startedAtMs || startedAtMs !== undefined && completedAtMs !== undefined && completedAtMs < startedAtMs)
      return reject('review_mismatch')
    prior.ended = true
    if (status !== 'approved') return reject(status === 'denied' ? 'review_denied' : status === 'timedOut' ? 'review_timeout'
      : status === 'aborted' ? 'review_aborted' : 'review_invalid_end')
    // A completed network permission is not evidence that an interrupted operation is safe to replay.
    if (type === 'networkAccess' || type === 'requestPermissions') opaque = true
  }
  function tool(prefix: string, id: unknown, raw: Fields, step: 'start' | 'progress' | 'end' | 'single' | 'summary',
    turn?: unknown, session?: unknown) {
    if (typeof id !== 'string' || !id.trim()) return problem('tool_missing_id', id, undefined, turn)
    if (calls.size > 4096) return problem('tool_limit', id)
    const starts = step === 'start' || step === 'single', ends = step === 'end' || step === 'single'
    const key = prefix + id, prev = calls.get(key), name = raw.name ?? prev?.name
    if (starts && prev) return problem('tool_duplicate_start', id, undefined, turn)
    if (!starts && !prev) return problem('tool_missing_start', id, undefined, turn)
    if (prev && prev.ended !== (step === 'summary')) return problem(prev.ended ? 'tool_duplicate_end' : 'tool_missing_end', id, undefined, turn)
    if (typeof name !== 'string' || !name.trim() || prev && prev.name !== name ||
      turn !== undefined && (typeof turn !== 'string' || !turn || prev?.turn && prev.turn !== turn) ||
      session !== undefined && (typeof session !== 'string' || !session || prev?.thread && prev.thread !== session))
      return problem('tool_mismatch', id, undefined, turn)
    const call: Call = prev ?? { name, ended: false, paths: new Set(),
      kind: reads.has(name) ? 'readonly' : edits.has(name) ? 'local' : 'unknown' }
    if (typeof turn === 'string') call.turn = turn
    if (typeof session === 'string') call.thread = session
    if (prefix === 'item:' && (ends || step === 'summary')) {
      if (ends && typeof raw.status === 'string') call.status = raw.status
      if (step === 'summary' && raw.status !== undefined && call.status !== undefined && raw.status !== call.status)
        problem('tool_status_mismatch', id, undefined, turn)
      if (raw.status === 'declined') { denied = true; problem('tool_declined', id, undefined, turn) }
      if (['inProgress', 'cancelled', 'canceled', 'aborted', 'timedOut'].includes(String(raw.status)))
        problem('tool_unconfirmed_end', id, undefined, turn)
    }
    if (prefix === 'acp:' && (mcpFrame(raw) || call.managed)) {
      const identity = agyAttestation(raw, scope)
      const valid = identity && (starts || identity === call.managed) &&
        raw.thread_id === thread && raw.turn_id === turnId
      if (!valid) problem('tool_identity_mismatch', id)
      // The host only attests an end after the actual private relay response
      // matches this ACP call. An execute frame or a tool name alone is opaque.
      call.managed = identity
      call.kind = valid && ends && managedReads.has(name) ? 'readonly' : 'unknown'
      call.ended = ends
      calls.set(key, call)
      return
    }
    if (raw.kind !== undefined && (call.kind === 'readonly' && (typeof raw.kind !== 'string' || !['read', 'search', 'think'].includes(raw.kind))
      || call.kind === 'local' && raw.kind !== 'edit')) call.kind = 'unknown'
    if (call.kind === 'local') {
      const args = fields(raw.rawInput ?? raw.arguments ?? raw.input)
      const paths = [args.file_path, args.path, args.TargetFile, args.AbsolutePath, args.destination, args.target_path]
      for (const list of [raw.changes, raw.locations]) if (Array.isArray(list)) for (const change of list) {
        const kind = fields(change).kind
        const path = fields(change).path
        if (typeof path !== 'string' || !path || fields(kind).move_path || fields(kind).movePath) call.kind = 'unknown'
        else if (kind === 'delete' || fields(kind).type === 'delete') (call.deletes ??= new Set()).add(path)
        paths.push(path)
      }
      for (const path of paths) if (typeof path === 'string' && path) {
        if (step === 'summary' && !call.paths.has(path)) problem('tool_path_mismatch', id, undefined, turn)
        call.paths.add(path)
      }
      if (ends && (!call.paths.size || raw.status !== 'completed') ||
        step === 'summary' && raw.status !== undefined && raw.status !== 'completed') call.kind = 'unknown'
    }
    call.ended = ends || step === 'summary'
    calls.set(key, call)
  }
  function event(type: string, data: Fields) {
    currentEvent = type
    if (type === 'session.started') { thread = data.thread_id; turnId = undefined }
    if (type === 'session.turn') turnId = data.turn_id
    if (isAutoReview(type)) return autoReview(data, type === 'item/autoApprovalReview/started')
    if (type === 'permission.requested') approvals++
    if (type === 'permission.rejected' || type === 'tool.approval') {
      if (--approvals < 0) problem('approval_missing_start', data.itemId)
      if (type === 'permission.rejected') { denied = true; problem('approval_denied', data.itemId) }
      else if (data.method === 'item/fileChange/requestApproval' && typeof data.itemId === 'string' && data.itemId) {
        const key = 'item:' + data.itemId
        if (approvedWrites.has(key) || calls.get(key)?.ended) problem('approval_duplicate', data.itemId)
        approvedWrites.add(key)
      } else opaque = true
      return
    }
    if (type === 'item/started' || type === 'item/completed') {
      const item = fields(data.item ?? data)
      if (!progress.has(String(item.type))) tool('item:', item.id, { ...item, name: item.type },
        type === 'item/started' ? 'start' : 'end', data.turnId ?? turnId, data.threadId ?? thread)
      return
    }
    // Codex may expose side effects in an output delta or in the final turn
    // even when a stream loses lifecycle frames. Neither can replace a pair.
    if (type === 'turn/completed') {
      const turn = fields(data.turn)
      if (turn.items === undefined) return
      if (!Array.isArray(turn.items)) return problem('tool_invalid_summary')
      for (const item of turn.items.map(fields)) {
        if (progress.has(String(item.type))) continue
        if (typeof item.type !== 'string') { problem('tool_invalid_summary', item.id); continue }
        tool('item:', item.id, { ...item, name: item.type }, 'summary', turn.id, data.threadId ?? thread)
      }
      return
    }
    const stream = /^item\/([^/]+)\//.exec(type)?.[1]
    if (stream && !progress.has(stream)) {
      tool('item:', data.itemId, { name: stream }, 'progress', data.turnId ?? turnId, data.threadId ?? thread)
      return
    }
    if (type !== 'native.tool' && type !== 'tool.call') return
    const isAcp = 'toolCallId' in data || 'sessionUpdate' in data
    const blocks = isAcp ? undefined : fields(data.message).content
    if (Array.isArray(blocks)) {
      if (!blocks.length) problem('tool_empty')
      for (const block of blocks.map(fields)) {
        if (block.type === 'tool_use' && data.type === 'assistant') tool('claude:', block.id, block, 'start')
        else if (block.type === 'tool_result' && data.type === 'user')
          tool('claude:', block.tool_use_id, { status: block.is_error ? 'failed' : 'completed' }, 'end')
        else problem('tool_invalid_block', block.id)
      }
      return
    }
    const terminal = data.status === 'completed' || data.status === 'failed' || data.status === 'cancelled'
    if (isAcp) {
      acp = true
      if (data.result_type === 'unverified') problem('tool_identity_mismatch', data.toolCallId)
      const initial = data.sessionUpdate === 'tool_call'
      const active = data.status === 'started' || data.status === 'pending' || data.status === 'in_progress'
      if (!initial && data.sessionUpdate !== 'tool_call_update' || !terminal && !active && !(initial && data.status === undefined)) {
        return problem('tool_invalid_status', data.toolCallId)
      }
      // ACP may report a whole call in its initial frame. An update alone never establishes a call.
      const step = initial ? (terminal ? 'single' : 'start') : (terminal ? 'end' : 'progress')
      tool('acp:', data.toolCallId, data, step)
    } else {
      if (!terminal && data.status !== 'started') problem('tool_invalid_status', data.call_id ?? data.id)
      tool('tool:', data.call_id ?? data.id, data, terminal ? 'end' : 'start')
    }
  }
  function summary(privatePause = false) {
    const audit = { readonly: 0, local: 0, unknown: 0, pending: Math.max(0, approvals), verified_files: 0 }
    const issues = [...failures]
    if (approvals > 0) issues.push(issue('permission.requested', 'approval_missing_end', undefined, undefined, turnId))
    // Guardian can precede the tool start. Several execve/stdin reviews may share one command.
    for (const [id, review] of reviews) {
      const { target, action, turn } = review
      if (!review.ended) {
        audit.pending++
        issues.push(issue('item/autoApprovalReview/started', 'review_missing_end', target, id, turn))
      } else if (target) {
        const call = calls.get('item:' + target)
        const expected = action === 'applyPatch' ? 'fileChange' : action === 'mcpToolCall' ? 'mcpToolCall'
          : action === 'requestPermissions' ? undefined : 'commandExecution'
        const code = !call ? 'review_missing_target'
          : call.turn !== turn || call.thread !== review.thread || expected && expected !== call.name ? 'review_target_mismatch'
          : !call.ended || !['completed', 'failed', 'declined'].includes(call.status ?? '') ? 'review_target_unconfirmed' : undefined
        if (code) issues.push(issue('item/autoApprovalReview/completed', code, target, id, turn))
      }
    }
    for (const [key, call] of calls) {
      audit[call.deletes && !privatePause ? 'unknown' : call.kind]++
      if (call.ended) continue
      audit.pending++
      issues.push(issue(key.startsWith('item:') ? 'item/started' : 'native.tool', 'tool_missing_end', key.slice(key.indexOf(':') + 1), undefined, call.turn))
    }
    const complete = !issues.length && !audit.pending
    const seen = !!(approvals || denied || approvedWrites.size || opaque || calls.size || reviews.size || issues.length)
    return { complete, seen, denied, audit, issues: issues.slice(0, 64) }
  }
  function completedEdits() {
    if (denied || !summary().complete) return []
    return [...calls].flatMap(([key, call]) => call.kind === 'local' && !call.deletes && call.ended
      ? [{ item_id: key.slice(key.indexOf(':') + 1), paths: [...call.paths] }] : [])
  }
  function finish(envelope: ExecutionEnvelope, own: string[], observed?: FileChangeSummary, pausedDeletions?: Set<string>) {
    const result: ReturnType<typeof summary> & { proof?: RecoveryProof; removed?: Set<string> } = summary(!!pausedDeletions)
    const { complete, audit } = result
    if (!complete || opaque || audit.unknown || !observed || observed.partial || denied ||
      [...approvedWrites].some(key => calls.get(key)?.kind !== 'local'))
      return { ...result, unsafe: true }
    if (!audit.local) return { ...result, unsafe: observed.files.length > 0 }
    try {
      const root = envelope.working_directory, paths = new Map<string, string>(), removed = new Set<string>()
      for (const call of calls.values()) for (const raw of call.paths) {
        const path = projectHostPath(root, raw, envelope.environment), absolute = projectFileScope(root, path)
        if (!own.some(scope => isWithin(scope, absolute))) return { ...result, unsafe: true }
        // Only a separately verified pause checkpoint can prove absence.
        if (call.deletes?.has(raw)) {
          if (!pausedDeletions?.has(path)) return { ...result, unsafe: true }
          removed.add(path)
        }
        paths.set(absolute, path)
      }
      if (!paths.size || paths.size > 256 || observed.files.some(file => file.kind === 'deleted' && !removed.has(file.path) ||
          !paths.has(projectFileScope(root, file.path))))
        return { ...result, unsafe: true }
      const proof = { envelope_id: envelope.id, files: [...paths.values()].filter(path => !removed.has(path)).map(path => pin(root, path)) }
      audit.verified_files = proof.files.length + removed.size
      return { ...result, unsafe: false, proof, removed }
    } catch { return { ...result, unsafe: true } }
  }
  return { event, finish, completedEdits, settled: () => !denied && summary().complete, incompleteAcp: () => acp && (!!failures.length ||
    [...calls].some(([key, call]) => key.startsWith('acp:') && !call.ended)) }
}
