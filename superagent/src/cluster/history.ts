/** On-demand master history reads. Every lookup binds scope from the current task, never caller-supplied project IDs. */
import { z } from 'zod'
import { SEARCH_HISTORY, INSPECT_HISTORY, READ_HISTORY } from './tool-names.ts'
import type { Store } from '../app/store.ts'
import type { Repositories } from '../core/ports.ts'
import { ClusterError, type HistoryReference, type TaskGroup } from './model.ts'
import { appendMemory } from './memory-store.ts'
import { MASTER_MEMORY_SCOPE, type MemoryEntry } from './memory-model.ts'
import type { ProjectMemory, ProjectMemoryMatch } from './project-memory.ts'
import { memorySubject, type MemorySubject } from './memory-source.ts'

export const HistoryQuerySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal(SEARCH_HISTORY), query: z.string().trim().min(1).max(200), offset: z.number().int().min(0).max(10000) }).strict(),
  z.object({ action: z.literal(INSPECT_HISTORY), task_id: z.string().min(1).max(100), after_seq: z.number().int().nonnegative() }).strict(),
  z.object({ action: z.literal(READ_HISTORY), task_id: z.string().min(1).max(100), source_ids: z.array(z.number().int().positive()).min(1).max(6),
    offset: z.number().int().nonnegative().optional(), limit: z.number().int().min(1).max(12000).optional() }).strict(),
])
export type HistoryQuery = z.infer<typeof HistoryQuerySchema>
export const CURRENT_MEMORY_PROTOCOL = `工具投影的原文引用可用 ${READ_HISTORY}：task_id 必须等于当前任务/对话，source_ids 每次一个 seq，offset 从0开始，limit 最大12000；按 next_offset 续读，仅已保存片段可查，original_total_length=null 表示原始总长未知。工具索引 next_page 使用 ${INSPECT_HISTORY} 按 after_seq 分页，仅列当前总控可见工具片段。不允许读取其他任务或工作项私有记忆。`
export const currentReadSchema = (id: string) => HistoryQuerySchema.options[2].extend({ task_id: z.literal(id) })
export const currentIndexSchema = (id: string) => HistoryQuerySchema.options[1].extend({ task_id: z.literal(id) })
export interface HistoryCard { task_id: string; title: string; status: string; kind?: 'conversation'; reports: { seq: number; kind: string; preview: string }[] }
export type HistoryResult = { items: HistoryCard[]; next_offset: number | null; memory_matches?: ProjectMemoryMatch[] } | { task: Omit<HistoryCard, 'reports'>; records: { seq: number; kind: string; preview: string }[]; next_seq: number | null }
  | { entries: MemoryEntry[]; next_offset?: number | null; saved_length?: number; source_range?: { start: number; end: number }; original_total_length?: null }

export function historySource(repo: Pick<Repositories, 'cluster' | 'memory'>, current: Pick<TaskGroup, 'id' | 'owner' | 'project_id'>, sourceId: string): MemorySubject {
  const source = memorySubject(repo, sourceId)
  if (!current.project_id || !source || source.id === current.id || source.owner !== current.owner || source.project_id !== current.project_id)
    throw new ClusterError(403, 'history_scope', '只能查询当前任务所属项目的其他任务；未归属的旧任务需由用户指定项目。')
  return source
}
/** Selected current-task context or same-project history, rechecked at plan save and ticket creation. */
export function referenceEntries(repo: Pick<Repositories, 'cluster' | 'memory'>, current: Pick<TaskGroup, 'id' | 'owner' | 'project_id'>, reference: HistoryReference): MemoryEntry[] {
  if (reference.source_task_id !== current.id) historySource(repo, current, reference.source_task_id)
  return reference.source_ids.map(seq => {
    const entry = repo.memory?.entries.get(seq)
    if (!entry || entry.task_group_id !== reference.source_task_id || entry.superseded_by || entry.kind === 'history.query'
      || entry.seq <= (repo.cluster?.groups.get(entry.task_group_id)?.memory_boundary ?? 0))
      throw new ClusterError(403, 'history_scope', '原文编号不属于选定的同项目任务。')
    return entry
  })
}

/** Bounded master lookups with identical checks for searches, explicit task IDs and explicit original IDs. */
export class ProjectHistory {
  constructor(private readonly store: Store, private readonly memory?: ProjectMemory, private readonly meetingId?: string) {}
  query(currentId: string, actor: string, input: unknown): HistoryResult {
    const request = HistoryQuerySchema.parse(input)
    // A standalone room has no synthetic conversation or task. Resolve its own stored project.
    const room = currentId === this.meetingId ? this.store.get<import('./meetings.ts').Meeting>('meeting:' + currentId) : undefined
    const current = room?.state === 'discussing' ? { id: room.id, owner: room.owner, project_id: room.project_id,
      title: room.title, stage: room.state } : memorySubject(this.store, currentId)
    if (!current || current.owner !== actor) throw new ClusterError(403, 'history_scope', '无权查询此任务的历史。')
    if (request.action === 'inspect_history' && request.task_id === current.id) {
      const project = current.project_id ? this.store.cluster.projects.get(current.project_id) : undefined
      if (current.project_id && (!project || project.deleted_at || project.owner !== actor)) throw new ClusterError(403, 'history_scope', '当前项目已不可用。')
      const rows = this.store.db.prepare(`SELECT seq,value FROM cluster_memory_entry WHERE group_id=? AND seq>? AND scope IN ('','@master')
        AND value ->> '$.kind' IN ('planning.native_tool','discussion.native_tool') ORDER BY seq LIMIT 11`).all(current.id,
          Math.max(request.after_seq, this.store.cluster.groups.get(current.id)?.memory_boundary ?? 0))
      const records = rows.slice(0, 10).map(row => this.preview({ ...JSON.parse(String(row.value)), seq: Number(row.seq) }))
      return { task: this.card(current), records, next_seq: rows.length > 10 ? records.at(-1)!.seq : null }
    }
    if (request.action === 'read_history' && request.task_id === current.id) {
      const project = current.project_id ? this.store.cluster.projects.get(current.project_id) : undefined
      if (current.project_id && (!project || project.deleted_at || project.owner !== actor)) throw new ClusterError(403, 'history_scope', '当前项目已不可用。')
      if (request.source_ids.length !== 1) throw new ClusterError(400, 'history_budget', '当前任务原文每次按一个编号分页读取。')
      const entry = this.store.memory.entries.get(request.source_ids[0]!)
      if (!entry || entry.task_group_id !== current.id || entry.superseded_by || !['', MASTER_MEMORY_SCOPE].includes(entry.scope) || entry.kind === 'history.query'
        || entry.seq <= (this.store.cluster.groups.get(current.id)?.memory_boundary ?? 0))
        throw new ClusterError(403, 'history_scope', '原文编号不属于当前总控可见范围。')
      const start = request.offset ?? 0, end = Math.min(entry.content.length, start + (request.limit ?? 6000))
      if (start > entry.content.length) throw new ClusterError(400, 'history_budget', '续读位置超出已保存原文。')
      const result = { entries: [{ ...entry, content: entry.content.slice(start, end) }], saved_length: entry.content.length,
        source_range: { start, end }, next_offset: end < entry.content.length ? end : null, original_total_length: null }
      if (JSON.stringify(result).length > 24000) throw new ClusterError(400, 'history_budget', '本次读取过多，请缩小原文范围。')
      return result
    }
    if (!current.project_id) throw new ClusterError(403, 'history_scope', '请先由用户指定任务所属项目。')
    if (request.action === 'search_history') {
      // SQL filters project and owner BEFORE touching originals. Literal substring matching avoids wildcard injection.
      const rows = this.store.db.prepare(`SELECT g.id FROM (
        SELECT id,value FROM cluster_task_group WHERE json_extract(value,'$.deleted_at') IS NULL
        UNION ALL SELECT json_extract(value,'$.id'),value FROM kv WHERE key GLOB 'master-chat:*'
          AND json_extract(value,'$.task_id') IS NULL AND json_extract(value,'$.history_task_id') IS NULL
      ) g
        WHERE g.id<>? AND json_extract(g.value,'$.project_id')=? AND json_extract(g.value,'$.owner')=?
        AND (instr(lower(json_extract(g.value,'$.title') || ' ' || COALESCE(json_extract(g.value,'$.goal'),'')),lower(?))>0
          OR EXISTS (SELECT 1 FROM cluster_memory_entry e WHERE e.group_id=g.id AND json_extract(e.value,'$.kind')<>'history.query'
            AND instr(lower(json_extract(e.value,'$.content')),lower(?))>0)) ORDER BY json_extract(g.value,'$.updated_at') DESC,g.id DESC LIMIT 6 OFFSET ?`)
        .all(current.id, current.project_id, actor, request.query, request.query, request.offset)
      const items = rows.slice(0, 5).map(row => {
        const group = memorySubject(this.store, String(row.id))!
        return { ...this.card(group), reports: this.records(group.id, request.query, 0, 3).map(this.preview) }
      })
      const matches = request.offset === 0 ? this.memory?.search(current.project_id, actor, request.query) : undefined
      return { items, next_offset: rows.length > 5 ? request.offset + 5 : null,
        ...(matches?.length ? { memory_matches: matches } : {}) }
    }
    const source = historySource(this.store, current, request.task_id)
    if (request.action === 'inspect_history') {
      const records = this.records(source.id, '', request.after_seq, 11)
      return { task: this.card(source), records: records.slice(0, 10).map(this.preview), next_seq: records.length > 10 ? records[9]!.seq : null }
    }
    const entries = referenceEntries(this.store, current, { text: 'read', source_task_id: source.id, source_ids: request.source_ids })
    if (JSON.stringify(entries).length > 24000) throw new ClusterError(400, 'history_budget', '本次读取过多，请缩小原文范围。')
    return { entries }
  }
  audit(currentId: string, jobId: string, index: number, request: HistoryQuery, result: unknown, thread: { thread_id: string; turn_id: string }): void {
    this.store.atomic(() => {
      appendMemory(this.store.memory, { task_group_id: currentId, scope: MASTER_MEMORY_SCOPE, key: `history:${jobId}:${index}`, kind: 'history.query',
        actor: 'orchestrator', role: 'orchestrator', trust: 'context', at: new Date().toISOString(), content: JSON.stringify({ request, result }), source_ids: [], ...thread })
    })
  }
  private card(group: Pick<MemorySubject, 'id' | 'title' | 'stage' | 'conversation'>): Omit<HistoryCard, 'reports'> { return { task_id: group.id, title: group.title, status: group.stage,
    ...(group.conversation ? { kind: 'conversation' as const } : {}) } }
  private preview(entry: MemoryEntry) { return { seq: entry.seq, kind: entry.kind, preview: entry.content.slice(0, 500) } }
  private records(id: string, query: string, after: number, limit: number): MemoryEntry[] {
    return this.store.db.prepare(`SELECT seq,value FROM cluster_memory_entry WHERE group_id=? AND seq>? AND json_extract(value,'$.superseded_by') IS NULL AND json_extract(value,'$.kind')<>'history.query'
      ORDER BY CASE WHEN ?='' THEN 0
        WHEN json_extract(value,'$.kind') IN ('worker.report','agent.reply','user.note','handoff','history.reference')
          THEN CASE WHEN instr(lower(json_extract(value,'$.content')),lower(?))>0 THEN 0 ELSE 1 END
        WHEN instr(lower(json_extract(value,'$.content')),lower(?))>0 THEN 2 ELSE 3 END, seq LIMIT ?`)
      .all(id, Math.max(after, this.store.cluster.groups.get(id)?.memory_boundary ?? 0), query, query, query, limit)
      .map(row => ({ ...JSON.parse(String(row.value)), seq: Number(row.seq) }) as MemoryEntry)
  }
}
