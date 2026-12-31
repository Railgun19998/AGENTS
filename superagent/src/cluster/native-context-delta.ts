/** Invocation-local projections; only fingerprints are persisted after a successful same-thread call. */
import { digest } from './engine.ts'
const COMMON = 'native_context_delta v1：省略字段沿用同线程已确认值，先清除 cleared_fields 的 JSON Pointer，再应用本次字段。removed_file_ids 删除文件索引。results 按各路径 offset 替换/追加数组，length 为完整长度，truncate_to 删除旧尾部，空增量不是撤销。reset_results 开始新的 input_id 结果账本。权限、当前输入和允许控制始终以本轮宿主提供值为准。'
const MEETING = 'transcript 按 index 续接，空数组表示无新增发言。resync 重置窗口，omitted_before 为更早条目，truncated_range 为超长省略区间。shared_evidence 按 id 更新，removed_evidence_ids 撤回旧证据。'
const WORKER = 'dependencies、verification_history、delivery_candidates 与 reference_artifacts 每轮为完整身份/版本索引，report_continued、report_text_continued 或 report_projection_continued 仅沿用同一身份的已确认正文。worker_bodies.removed 撤回旧正文，不能按数组位置复用。'
export const NATIVE_CONTEXT_DELTA_PROTOCOL = COMMON + MEETING + WORKER
/** Only host-selected data projections need their delivery instructions. This never changes tool policy. */
export function contextDeltaProtocol(value?: Record<string, unknown>) {
  if (value?.purpose === 'meeting') return COMMON + MEETING
  if (value?.worker_authorization || value?.dependencies || value?.verification_history || value?.delivery_candidates) return COMMON + WORKER
  if (['task_message', 'master_communication', 'execution_preflight_failure'].includes(String(value?.purpose)))
    return COMMON + 'work_items 默认为完整列表，若有增量说明，按 id 更新并移除 removed，顺序以 order 为准。report_continued 沿用同一工作项同次尝试的报告和内容块，report_from 按工作项 id 引用已提供的报告和内容块。'
  return COMMON
}
export interface ContextDelivery {
  version: 1; fields: Record<string, string>; files: Record<string, string>
  input_id?: string; results: Record<string, string[]>; worker_bodies?: Record<string, string>; worker_collections?: string[]
  transcript?: { last_index: number; last_hash: string }
  evidence?: Record<string, string>
  work_items?: Record<string, string>
  work_reports?: Record<string, string>
}
const TRANSCRIPT_INITIAL_WINDOW = 18
const TRANSCRIPT_MAX_DELTA_ITEMS = 64
const TRANSCRIPT_MAX_DELTA_CHARS = 120_000
const instructions = ['instruction', 'reporting_instruction', 'title_instruction', 'delivery_instruction', 'execution_instruction',
  'history_reference_instruction', 'stopped_task_instruction', 'control_instructions', 'revision_instruction']
const blocks = ['work_items', 'work_item', 'plan_projection', 'delivery', 'project_memory', 'current_plan', 'execution_scope', 'skill_capability',
  'project', 'project_probe_capability', 'planning_web_capability', 'working_directory', 'current_draft', 'draft_review', 'task', 'conversation',
  'investigation_capability', 'current_memory_capability', 'history_capability', 'collaboration_capabilities', 'delegation', 'attachment_capability',
  'available_agents', 'previous_plan', 'previous_goal', 'previous_constraints', 'previous_deliverables', 'previous_approach', 'previous_execution']
const results = ['history_results', 'skill_results', 'project_probe_results', 'planning_web_results', 'inspection_results', 'worker_original_results', 'native_file_context/results', 'consultation_results']
const get = (value: Record<string, any>, path: string) => path.split('/').reduce((object, key) => object?.[key], value)
function set(value: Record<string, any>, path: string, item: unknown) {
  const names = path.split('/'), key = names.pop()!, parent = names.reduce((object, name) => object[name] ??= {}, value)
  if (item === undefined) delete parent[key]; else parent[key] = item
}
const empty = (value: unknown) => value === null || value === '' || Array.isArray(value) && value.length === 0
  || !!value && typeof value === 'object' && Object.keys(value).length === 0
const validTranscript = (list: unknown[]): list is ({ index: number; text?: unknown } & Record<string, any>)[] =>
  list.every((row, i) => !!row && typeof row === 'object' && Number.isSafeInteger((row as any).index) && (row as any).index >= 0
    && (i === 0 || (row as any).index > (list[i - 1] as any).index))
export function prepareContextDelta(value: Record<string, any>, previous: ContextDelivery | undefined, input_id?: string): ContextDelivery {
  const current: ContextDelivery = { version: 1, fields: {}, files: {}, input_id, results: {} }
  const delta: Record<string, any> = { version: 1 }, cleared: string[] = []
  const paths = [...blocks, ...instructions.filter(name => typeof value[name] === 'string'), 'native_file_context/instruction']
  if (value.purpose === 'task_message' || value.purpose === 'meeting' || value.mode === 'plan') paths.push('goal')
  if (value.worker_authorization?.valid) paths.push('goal', 'constraints', 'file_handoff')
  if (value.master_parallel_notes !== undefined) paths.push('master_parallel_notes')
  const work = value.work_items
  if (Array.isArray(work) && work.every(row => typeof row?.id === 'string' && row.id)
      && new Set(work.map(row => row.id)).size === work.length) {
    current.work_items = Object.fromEntries(work.map(row => [row.id, digest(row)]))
    current.work_reports = Object.fromEntries(work.filter(row => Number.isSafeInteger(row.attempts) && row.attempts > 0 && typeof row.report === 'string')
      .map(row => [row.id, digest([row.attempts, row.report, row.blocks])]))
  }
  for (const path of new Set([...paths, ...Object.keys(previous?.fields ?? {})])) {
    const item = get(value, path), pointer = '/' + path
    if (item === undefined) { if (previous?.fields[path]) cleared.push(pointer); continue }
    const hash = path === 'current_draft' || path === 'draft_review' ? digest([value.current_draft_version, item])
      : path === 'file_handoff' ? digest([input_id, value.worker_authorization?.assignment_id, item])
      : path === 'master_parallel_notes' ? digest([input_id, item])
      : path === 'conversation' && value.purpose === 'chat' && !empty(item) ? digest([input_id, item]) : digest(item)
    current.fields[path] = hash
    if (previous?.fields[path] === hash && (path !== 'file_handoff' || input_id && value.worker_authorization?.assignment_id)) set(value, path, undefined)
    else if (previous?.fields[path] && empty(item)) cleared.push(pointer)
  }
  if (current.work_items && previous?.work_items && value.work_items?.length) {
    const hashes = current.work_items
    const updated = work.filter((row: { id: string }) => previous.work_items![row.id] !== hashes[row.id])
    for (const row of updated) {
      if (!Object.hasOwn(current.work_reports!, row.id) || previous.work_reports?.[row.id] !== current.work_reports![row.id]) continue
      delete row.report
      delete row.blocks
      row.report_continued = true
    }
    if (updated.length < work.length) {
      value.work_items = updated
      delta.work_items = { order: work.map((row: { id: string }) => row.id),
        removed: Object.keys(previous.work_items).filter(id => !Object.hasOwn(hashes, id)) }
    }
  }
  current.worker_bodies = {}
  current.worker_collections = []
  for (const collection of ['dependencies', 'verification_history', 'delivery_candidates', 'reference_artifacts']) {
    const list = value[collection]
    if (!Array.isArray(list)) { if (previous?.worker_collections?.includes(collection)) cleared.push('/' + collection); continue }
    current.worker_collections.push(collection)
    const ticketReport = collection === 'dependencies' || collection === 'verification_history'
    for (const row of list) {
      const field = ticketReport ? 'report' : row?.report_text !== undefined ? 'report_text' : 'report_projection'
      const identity = ticketReport ? row?.ticket_id && row.assignment_id && `${row.ticket_id}@${row.assignment_id}`
        : row?.id && row.revision !== undefined && row.sha256 && `${row.id}@${row.revision}:${row.sha256}`
      if (!identity || row[field] === undefined) continue
      const key = `${collection}/${identity}`, hash = digest(row[field])
      current.worker_bodies[key] = hash
      if (previous?.worker_bodies?.[key] === hash) { delete row[field]; row[field + '_continued'] = true }
    }
  }
  const removedBodies = Object.keys(previous?.worker_bodies ?? {}).filter(key => !(key in current.worker_bodies!))
  if (removedBodies.length) delta.worker_bodies = { removed: removedBodies }
  const index = value.native_file_context?.files
  if (Array.isArray(index)) value.native_file_context.files = index.filter((file: { id?: string }) => {
    if (!file?.id) return true
    const hash = digest(file); current.files[file.id] = hash
    return previous?.files[file.id] !== hash
  })
  const removed = Object.keys(previous?.files ?? {}).filter(id => !(id in current.files))
  if (removed.length) delta.removed_file_ids = removed
  const priorResults = previous?.input_id === input_id ? previous?.results : undefined
  if (previous && previous.input_id !== input_id) { delta.reset_results = true; delta.input_id = input_id }
  for (const path of results) {
    const list = get(value, path), before = priorResults?.[path]
    if (!Array.isArray(list)) { if (before) cleared.push('/' + path); continue }
    const hashes = list.map(digest); current.results[path] = hashes
    if (!before) continue
    let offset = 0
    while (offset < hashes.length && hashes[offset] === before[offset]) offset++
    set(value, path, list.slice(offset))
    delta.results ??= {}
    delta.results['/' + path] = { offset, length: hashes.length, ...(hashes.length < before.length ? { truncate_to: hashes.length } : {}) }
  }
  if (value.purpose === 'meeting') {
    const evidence = value.shared_evidence
    if (Array.isArray(evidence) && evidence.every(row => typeof row?.id === 'string' && !!row.id)
      && new Set(evidence.map(row => row.id)).size === evidence.length) {
      const hashes = current.evidence = Object.fromEntries(evidence.map(row => [row.id, digest(row)]))
      value.shared_evidence = evidence.filter(row => previous?.evidence?.[row.id] !== hashes[row.id])
    }
    const removed = Object.keys(previous?.evidence ?? {}).filter(id => !current.evidence || !Object.hasOwn(current.evidence, id))
    if (removed.length) delta.removed_evidence_ids = removed
  }
  if (value.purpose === 'meeting' && Array.isArray(value.transcript)) {
    const list = value.transcript
    const priorTranscript = previous?.transcript
    if (list.length === 0) {
      if (priorTranscript) cleared.push('/transcript')
    } else if (!validTranscript(list)) {
      const startPos = Math.max(0, list.length - TRANSCRIPT_INITIAL_WINDOW)
      const sent = list.slice(startPos)
      value.transcript = sent
      const resync = !!priorTranscript
      if (startPos > 0 || resync) delta.transcript = {
        ...(resync ? { resync: true } : {}),
        ...(startPos > 0 ? { omitted_before: { count: startPos, start_index: 0, end_index: startPos - 1 } } : {}),
      }
    } else {
      const boundaryEntry = priorTranscript && Number.isSafeInteger(priorTranscript.last_index) && priorTranscript.last_index >= 0
        && typeof priorTranscript.last_hash === 'string'
        ? list.find(row => row.index === priorTranscript.last_index)
        : undefined
      const boundaryValid = !!boundaryEntry && digest(boundaryEntry) === priorTranscript!.last_hash
      if (!boundaryValid) {
        const startPos = Math.max(0, list.length - TRANSCRIPT_INITIAL_WINDOW)
        const sent = list.slice(startPos)
        value.transcript = sent
        const last = sent.at(-1)!
        current.transcript = { last_index: last.index, last_hash: digest(last) }
        const resync = !!priorTranscript
        if (startPos > 0 || resync) delta.transcript = {
          ...(resync ? { resync: true } : {}),
          ...(startPos > 0 ? { omitted_before: { count: startPos, start_index: list[0]!.index, end_index: list[startPos - 1]!.index }, first_index: sent[0]!.index } : {}),
          last_index: last.index,
        }
      } else {
        const added = list.filter(row => row.index > priorTranscript!.last_index)
        if (added.length === 0) {
          value.transcript = []
          current.transcript = { last_index: priorTranscript!.last_index, last_hash: priorTranscript!.last_hash }
          delta.transcript = { continued: true, previous_last_index: priorTranscript!.last_index, last_index: priorTranscript!.last_index, count: 0 }
        } else {
          let sent = added.length > TRANSCRIPT_MAX_DELTA_ITEMS ? added.slice(-TRANSCRIPT_MAX_DELTA_ITEMS) : added
          let totalChars = 0, keepFrom = sent.length
          for (let i = sent.length - 1; i >= 0; i--) {
            const size = JSON.stringify(sent[i]).length
            if (keepFrom < sent.length && totalChars + size > TRANSCRIPT_MAX_DELTA_CHARS) break
            totalChars += size
            keepFrom = i
          }
          if (keepFrom > 0) sent = sent.slice(keepFrom)
          const truncated = sent.length < added.length
          const firstSent = sent[0]!, lastSent = sent.at(-1)!
          value.transcript = sent
          current.transcript = { last_index: lastSent.index, last_hash: digest(lastSent) }
          delta.transcript = {
            continued: true,
            previous_last_index: priorTranscript!.last_index,
            first_index: firstSent.index,
            last_index: lastSent.index,
            count: sent.length,
            ...(truncated ? { truncated_range: [added[0]!.index, added[added.length - sent.length - 1]!.index] } : {}),
          }
        }
      }
      if (typeof value.goal === 'string' && value.transcript.some((row: { index?: number; text?: unknown }) => row.index === 0 && row.text === value.goal)) {
        delete value.goal
      }
    }
  }
  if (cleared.length) delta.cleared_fields = [...new Set(cleared)]
  if (Object.keys(delta).length > 1) value.native_context_delta = delta
  return current
}
