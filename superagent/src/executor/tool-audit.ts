/** Classify native tool receipts. Neither a model's summary nor a shell command string proves safety. */
import type { ExecutionEnvelope } from '../cluster/model.ts'
import type { FileChangeSummary } from '../cluster/file-changes.ts'
import { projectFileScope, projectHostPath } from '../cluster/file-handoff.ts'
import { fileObjectId, fingerprint, isWithin, locateFile } from '../cluster/file-storage.ts'
import { agyAttestation, mcpFrame } from './adapters/agy-tool-receipts.ts'

type Fields = Record<string, unknown>
interface Call { name: string; kind: 'readonly' | 'local' | 'unknown'; paths: Set<string>; ended: boolean; turn?: string; managed?: symbol }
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
  const approvedWrites = new Set<string>()
  let malformed = false, denied = false, approvals = 0, opaque = false
  let thread: unknown, turnId: unknown, acp = false
  function tool(prefix: string, id: unknown, raw: Fields, step: 'start' | 'progress' | 'end' | 'single' | 'summary', turn?: unknown) {
    if (typeof id !== 'string' || !id.trim() || calls.size > 4096) { malformed = true; return }
    const starts = step === 'start' || step === 'single', ends = step === 'end' || step === 'single'
    const key = prefix + id, prev = calls.get(key), name = raw.name ?? prev?.name
    if (typeof name !== 'string' || !name.trim() || (starts ? !!prev : !prev || prev.ended !== (step === 'summary') || prev.name !== name)
      || turn !== undefined && (typeof turn !== 'string' || !turn || prev?.turn && prev.turn !== turn)) {
      malformed = true; return
    }
    const call: Call = prev ?? { name, ended: false, paths: new Set(),
      kind: reads.has(name) ? 'readonly' : edits.has(name) ? 'local' : 'unknown' }
    if (typeof turn === 'string') call.turn = turn
    if (prefix === 'acp:' && (mcpFrame(raw) || call.managed)) {
      const identity = agyAttestation(raw, scope)
      const valid = identity && (starts || identity === call.managed) &&
        raw.thread_id === thread && raw.turn_id === turnId
      if (!valid) malformed = true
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
        if (kind === 'delete' || fields(kind).type === 'delete' || fields(kind).move_path || fields(kind).movePath) call.kind = 'unknown'
        if (typeof fields(change).path !== 'string') call.kind = 'unknown'
        paths.push(fields(change).path)
      }
      for (const path of paths) if (typeof path === 'string' && path) {
        if (step === 'summary' && !call.paths.has(path)) malformed = true
        call.paths.add(path)
      }
      if (ends && (!call.paths.size || raw.status !== 'completed') ||
        step === 'summary' && raw.status !== undefined && raw.status !== 'completed') call.kind = 'unknown'
    }
    call.ended = ends || step === 'summary'
    calls.set(key, call)
  }
  function event(type: string, data: Fields) {
    if (type === 'session.started') { thread = data.thread_id; turnId = undefined }
    if (type === 'session.turn') turnId = data.turn_id
    if (type === 'permission.requested') approvals++
    if (type === 'permission.rejected' || type === 'tool.approval') {
      if (--approvals < 0) malformed = true
      if (type === 'permission.rejected') denied = true
      else if (data.method === 'item/fileChange/requestApproval' && typeof data.itemId === 'string' && data.itemId) {
        const key = 'item:' + data.itemId
        if (approvedWrites.has(key) || calls.get(key)?.ended) malformed = true
        approvedWrites.add(key)
      } else opaque = true
      return
    }
    if (type === 'item/started' || type === 'item/completed') {
      const item = fields(data.item ?? data)
      if (!progress.has(String(item.type))) tool('item:', item.id, { ...item, name: item.type }, type === 'item/started' ? 'start' : 'end', data.turnId)
      return
    }
    // Codex may expose side effects in an output delta or in the final turn
    // even when a stream loses lifecycle frames. Neither can replace a pair.
    if (type === 'turn/completed') {
      const turn = fields(data.turn)
      if (turn.items === undefined) return
      if (!Array.isArray(turn.items)) { malformed = true; return }
      for (const item of turn.items.map(fields)) {
        if (progress.has(String(item.type))) continue
        if (typeof item.type !== 'string') { malformed = true; continue }
        tool('item:', item.id, { ...item, name: item.type }, 'summary', turn.id)
      }
      return
    }
    const stream = /^item\/([^/]+)\//.exec(type)?.[1]
    if (stream && !progress.has(stream)) {
      tool('item:', data.itemId, { name: stream }, 'progress', data.turnId)
      return
    }
    if (type !== 'native.tool' && type !== 'tool.call') return
    const isAcp = 'toolCallId' in data || 'sessionUpdate' in data
    const blocks = isAcp ? undefined : fields(data.message).content
    if (Array.isArray(blocks)) {
      if (!blocks.length) malformed = true
      for (const block of blocks.map(fields)) {
        if (block.type === 'tool_use' && data.type === 'assistant') tool('claude:', block.id, block, 'start')
        else if (block.type === 'tool_result' && data.type === 'user')
          tool('claude:', block.tool_use_id, { status: block.is_error ? 'failed' : 'completed' }, 'end')
        else malformed = true
      }
      return
    }
    const terminal = data.status === 'completed' || data.status === 'failed' || data.status === 'cancelled'
    if (isAcp) {
      acp = true
      const initial = data.sessionUpdate === 'tool_call'
      const active = data.status === 'started' || data.status === 'pending' || data.status === 'in_progress'
      if (!initial && data.sessionUpdate !== 'tool_call_update' || !terminal && !active && !(initial && data.status === undefined)) {
        malformed = true; return
      }
      // ACP may report a whole call in its initial frame. An update alone never establishes a call.
      const step = initial ? (terminal ? 'single' : 'start') : (terminal ? 'end' : 'progress')
      tool('acp:', data.toolCallId, data, step)
    } else {
      if (!terminal && data.status !== 'started') malformed = true
      tool('tool:', data.call_id ?? data.id, data, terminal ? 'end' : 'start')
    }
  }
  function finish(envelope: ExecutionEnvelope, own: string[], observed?: FileChangeSummary) {
    const rows = [...calls.values()]
    const audit = { readonly: 0, local: 0, unknown: 0, pending: Math.max(0, approvals), verified_files: 0 }
    for (const call of rows) { audit[call.kind]++; if (!call.ended) audit.pending++ }
    const complete = !malformed && !audit.pending
    const seen = !!(approvals || denied || approvedWrites.size || opaque || calls.size || malformed)
    const result: { complete: boolean; seen: boolean; denied: boolean; audit: typeof audit; proof?: RecoveryProof } =
      { complete, seen, denied, audit }
    if (!complete || opaque || audit.unknown || !observed || observed.partial || denied ||
      [...approvedWrites].some(key => calls.get(key)?.kind !== 'local'))
      return { ...result, unsafe: true }
    if (!audit.local) return { ...result, unsafe: observed.files.length > 0 }
    try {
      const root = envelope.working_directory, paths = new Map<string, string>()
      for (const call of rows) for (const raw of call.paths) {
        const path = projectHostPath(root, raw, envelope.environment), absolute = projectFileScope(root, path)
        if (!own.some(scope => isWithin(scope, absolute))) return { ...result, unsafe: true }
        paths.set(absolute, path)
      }
      if (!paths.size || paths.size > 256 || observed.files.some(file => file.kind === 'deleted' || !paths.has(projectFileScope(root, file.path))))
        return { ...result, unsafe: true }
      const proof = { envelope_id: envelope.id, files: [...paths.values()].map(path => pin(root, path)) }
      audit.verified_files = proof.files.length
      return { ...result, unsafe: false, proof }
    } catch { return { ...result, unsafe: true } }
  }
  return { event, finish, incompleteAcp: () => acp && (malformed ||
    [...calls].some(([key, call]) => key.startsWith('acp:') && !call.ended)) }
}
