/** Invocation-local projections; only fingerprints are persisted after a successful same-thread call. */
import { digest } from './engine.ts'
export const NATIVE_CONTEXT_DELTA_PROTOCOL = 'native_context_delta v1：省略字段沿用同线程已确认值；先清除 cleared_fields 的 JSON Pointer，再应用本次字段。removed_file_ids 删除文件索引。results 按各路径 offset 替换/追加本次数组，length 为完整结果长度，truncate_to 删除旧尾部；空增量不是撤销。reset_results 开始新的 input_id 结果账本。dependencies 与 delivery_candidates 每轮为完整身份/版本索引，report_continued、report_text_continued 或 report_projection_continued 仅沿用同一身份的已确认正文；worker_bodies.removed 撤回旧正文，不能按数组位置复用。权限、当前输入和允许控制始终以本轮宿主提供值为准。'
export interface ContextDelivery {
  version: 1; fields: Record<string, string>; files: Record<string, string>
  input_id?: string; results: Record<string, string[]>; worker_bodies?: Record<string, string>; worker_collections?: string[]
}
const instructions = ['instruction', 'reporting_instruction', 'title_instruction', 'delivery_instruction', 'execution_instruction',
  'history_reference_instruction', 'stopped_task_instruction', 'control_instructions']
const blocks = ['work_items', 'work_item', 'plan_projection', 'delivery', 'project_memory', 'current_plan', 'execution_scope', 'skill_capability',
  'project_probe_capability', 'planning_web_capability', 'working_directory']
const results = ['history_results', 'skill_results', 'project_probe_results', 'planning_web_results', 'inspection_results', 'worker_original_results', 'native_file_context/results']
const get = (value: Record<string, any>, path: string) => path.split('/').reduce((object, key) => object?.[key], value)
function set(value: Record<string, any>, path: string, item: unknown) {
  const names = path.split('/'), key = names.pop()!, parent = names.reduce((object, name) => object[name] ??= {}, value)
  if (item === undefined) delete parent[key]; else parent[key] = item
}
const empty = (value: unknown) => value === null || value === '' || Array.isArray(value) && value.length === 0
  || !!value && typeof value === 'object' && Object.keys(value).length === 0
export function prepareContextDelta(value: Record<string, any>, previous: ContextDelivery | undefined, input_id?: string): ContextDelivery {
  const current: ContextDelivery = { version: 1, fields: {}, files: {}, input_id, results: {} }
  const delta: Record<string, any> = { version: 1 }, cleared: string[] = []
  const paths = [...blocks, ...instructions.filter(name => typeof value[name] === 'string'), 'native_file_context/instruction']
  if (value.purpose === 'task_message' || value.mode === 'plan') paths.push('goal')
  for (const path of new Set([...paths, ...Object.keys(previous?.fields ?? {})])) {
    const item = get(value, path), pointer = '/' + path
    if (item === undefined) { if (previous?.fields[path]) cleared.push(pointer); continue }
    const hash = digest(item); current.fields[path] = hash
    if (previous?.fields[path] === hash) set(value, path, undefined)
    else if (previous?.fields[path] && empty(item)) cleared.push(pointer)
  }
  current.worker_bodies = {}
  current.worker_collections = []
  for (const collection of ['dependencies', 'delivery_candidates']) {
    const list = value[collection]
    if (!Array.isArray(list)) { if (previous?.worker_collections?.includes(collection)) cleared.push('/' + collection); continue }
    current.worker_collections.push(collection)
    for (const row of list) {
      const field = collection === 'dependencies' ? 'report' : row?.report_text !== undefined ? 'report_text' : 'report_projection'
      const identity = collection === 'dependencies' ? row?.ticket_id && row.assignment_id && `${row.ticket_id}@${row.assignment_id}`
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
  if (cleared.length) delta.cleared_fields = [...new Set(cleared)]
  if (Object.keys(delta).length > 1) value.native_context_delta = delta
  return current
}
