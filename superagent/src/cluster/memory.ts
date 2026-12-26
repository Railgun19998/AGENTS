/** Host-owned memory lifecycle: original retention, scoped retrieval, master compaction and explicit cross-ticket handoffs. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Ticket } from '../core/model.ts'
import type { Store } from '../app/store.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import type { ReasoningConfiguration } from './configuration-model.ts'
import { digest } from './engine.ts'
import { ClusterError, type CommandIdentity, type TaskGroup } from './model.ts'
import { appendMemory } from './memory-store.ts'
import { contextPlan } from './formal-plan.ts'
import { currentTicket } from './continuity.ts'
import { currentItems, memorySubject, seedConversationMemory, type MemorySubject } from './memory-source.ts'
import { callMemory, memoryError, MemoryFailure } from './memory-call.ts'
import { callAuxiliaryMemory, memoryData, originalMemoryResult, type MemoryResult, type MemoryRoutes } from './memory-routing.ts'
import { MEMORY_OUTPUT_LIMIT, MEMORY_BATCH_CHARS, MEMORY_INSTRUCTIONS, MASTER_MEMORY_SCOPE, MemoryOutputSchema,
  type MemoryContext, type MemoryEntry, type MemoryJob, type MemorySummary, type MemoryView } from './memory-model.ts'

const version = z.number().int().positive()
export const CompactMemorySchema = z.object({ expected_version: version, ticket_id: z.string().min(1).optional() }).strict()
export const MemoryNoteSchema = CompactMemorySchema.extend({ text: z.string().trim().min(1).max(16000) })
export const HandoffSchema = z.object({ expected_version: version, source_ticket_id: z.string().min(1), target_ticket_id: z.string().min(1),
  source_ids: z.array(z.number().int().positive()).min(1).max(50) }).strict()
const ended = (group: { stage: string }) => ['cancelled', 'cancelling', 'completed'].includes(group.stage)

/** Uses the original Store and transaction boundary; model output only creates derived records, never a grant or approval. */
export class TaskMemory {
  constructor(private readonly store: Store, private readonly enqueue?: (jobId: string) => void,
    private readonly auxiliaryEnabled?: () => boolean) {}
  forTicket(ticketId: string): MemoryContext {
    const ticket = this.store.tickets.get(ticketId)
    if (!ticket?.cluster) throw new ClusterError(404, 'memory_scope', '此工作项没有集群记忆。')
    const group = this.group(ticket.cluster.taskGroupId)
    return this.context(group.id, group.owner, ticketId)
  }
  originalForTicket(ticketId: string, seq: number): MemoryEntry {
    const context = this.forTicket(ticketId)
    return this.entry(context.task_group_id, seq, this.group(context.task_group_id).owner, ticketId)
  }
  private group(id: string, actor?: string): TaskGroup {
    const group = this.store.cluster.groups.get(id)
    if (!group || group.deleted_at) throw new ClusterError(404, 'task_not_found', '任务不存在。')
    if (actor !== undefined && group.owner !== actor) throw new ClusterError(403, 'not_owner', '只有任务所有者可以读取或修改记忆。')
    return group
  }
  private subject(id: string): MemorySubject {
    const source = memorySubject(this.store, id)
    if (!source) throw new ClusterError(404, 'memory_scope', '记忆来源不存在或已删除。')
    return source
  }
  private ticket(group: TaskGroup, id: string, active = false, completedSource = false) {
    const ticket = this.store.tickets.get(id)
    if (!ticket?.cluster || ticket.cluster.taskGroupId !== group.id) throw new ClusterError(403, 'memory_scope', '工作项不属于此任务。')
    const endedAllowed = completedSource && ticket.ended?.by !== 'human' && ['completed', 'merged', 'closed'].includes(ticket.ended?.outcome ?? '')
    if (active && (ticket.ended && !endedAllowed || !currentTicket(group, this.store.cluster.plans.get(group.plan_id ?? '')?.hash ?? '', ticket)))
      throw new ClusterError(409, 'memory_stale', '工作项已结束或计划已变化，不能交接到旧工作项。')
    return ticket
  }
  private checkHandoff(job: MemoryJob) {
    const group = this.group(job.task_group_id)
    const source = this.ticket(group, job.source_ticket_id!, true, true), target = this.ticket(group, job.target_ticket_id!, true)
    const plan = this.store.cluster.plans.get(group.plan_id!)
    if (plan && plan.hash === job.plan_hash) return
    // Crossing an approved revision is safe only for the very same two retained
    // tickets. A new ticket with the same step ID never inherits private originals.
    if (!plan || !job.plan_hash || ![source, target].every(ticket => {
      const origin = group.continuity?.[ticket.id]
      const grant = origin && this.store.cluster.grants.get(origin.grant_id)
      return grant && !grant.revoked_at && grant.task_group_id === group.id && plan.inherited_tickets?.[ticket.cluster!.stepId] === ticket.id
    })) throw new MemoryFailure('任务计划已变化')
  }
  /** Imports only existing originals for old databases. Missing historical tool/session data is never fabricated. */
  seed(id: string): void {
    this.store.atomic(() => {
      if (this.store.cluster.groups.get(id)?.deleted_at) return
      if (this.store.cluster.conversations?.get(id)) {
        seedConversationMemory(this.store, id)
        if (!this.store.cluster.groups.get(id)) return
      }
      const group = this.group(id)
      const hadOriginals = !!this.store.memory.entries.last(id)
      // Old native reports already exist in Ticket assignments. Import their saved originals once; never infer a project.
      if (!this.store.get('cluster-report-backfill:' + id)) {
        for (const row of this.store.db.prepare("SELECT value FROM ticket WHERE json_extract(value,'$.cluster.taskGroupId')=?").all(id)) {
          const ticket = JSON.parse(String(row.value)) as Ticket
          if (group.memory_boundary !== undefined && !group.ticket_ids.includes(ticket.id)) continue
          for (const assignment of ticket.assignments) if (assignment.report) appendMemory(this.store.memory,
            { task_group_id: id, scope: ticket.id, key: 'historical-report:' + assignment.id, kind: 'worker.report', actor: 'runtime', role: ticket.cluster!.role,
              trust: 'context', content: JSON.stringify(assignment.report), at: assignment.report.at, source_ids: [], ticket_id: ticket.id, assignment_id: assignment.id })
        }
        this.store.set('cluster-report-backfill:' + id, true)
      }
      if (hadOriginals || group.memory_boundary !== undefined) return
      const record = (key: string, kind: string, content: string, at: string, trust: 'user' | 'context') => appendMemory(this.store.memory,
        { task_group_id: id, scope: '', key, kind, actor: trust === 'user' ? group.owner : 'host', trust, content, at, source_ids: [] })
      record('goal', 'user.goal', group.goal, group.created_at, 'user')
      let after = 0
      for (;;) {
        const events = this.store.cluster.events.list(after, id, 200)
        for (const event of events) {
          if (event.type === 'planning.queued' && typeof event.data.feedback === 'string' && event.data.feedback)
            record('historical-feedback:' + event.seq, 'user.feedback', event.data.feedback, event.at, 'user')
          after = event.seq
        }
        if (events.length < 200) break
      }
      const plans = this.store.db.prepare('SELECT value FROM cluster_plan WHERE group_id=? ORDER BY rowid').all(id)
      for (const row of plans) {
        const plan = JSON.parse(String(row.value))
        record('plan:' + plan.id, 'plan', JSON.stringify(plan), plan.created_at, 'context')
      }
    })
  }
  record(id: string, entry: Omit<MemoryEntry, 'seq' | 'task_group_id' | 'at' | 'hash' | 'source_ids'> & { source_ids?: number[] }): MemoryEntry[] {
    return this.store.atomic(() => {
      const group = this.group(id)
      if (entry.scope && entry.scope !== MASTER_MEMORY_SCOPE) this.ticket(group, entry.scope)
      return appendMemory(this.store.memory, { ...entry, task_group_id: id, at: new Date().toISOString(), source_ids: entry.source_ids ?? [] })
    })
  }
  /** Runtime adapters call this with the real current binding; stale attempts cannot publish into a replacement's memory. */
  recordWorker(ticketId: string, assignmentId: string, key: string, kind: string, content: string): MemoryEntry[] {
    return this.store.atomic(() => {
      const ticket = this.store.tickets.get(ticketId), binding = ticket?.cluster
      if (!binding) return []
      const group = this.group(binding.taskGroupId)
      this.ticket(group, ticketId, true)
      if (ended(group) || ticket!.assignments.at(-1)?.id !== assignmentId || ticket!.assignments.at(-1)?.state !== 'running')
        throw new ClusterError(409, 'memory_stale', '旧执行尝试不能写入当前记忆。')
      const entries = this.record(group.id, { scope: ticketId, key: 'worker:' + assignmentId + ':' + key, kind, actor: 'runtime', trust: 'context', content,
        ticket_id: ticketId, assignment_id: assignmentId, role: binding.role, plan_hash: binding.planHash })
      return entries
    })
  }
  private change<T>(id: string, input: { expected_version: number }, identity: CommandIdentity, operation: string, apply: (group: TaskGroup) => T): T {
    return this.store.atomic(() => {
      const group = this.group(id, identity.actor)
      if (!identity.idempotency_key || identity.idempotency_key.length > 200) throw new ClusterError(400, 'idempotency_key_required', '请提供有效的 Idempotency-Key。')
      const key = 'cluster-memory-command:' + JSON.stringify([identity.actor, identity.idempotency_key])
      const hash = digest({ id, operation, input }), receipt = this.store.get<{ hash: string; result: T }>(key)
      if (receipt) {
        if (receipt.hash !== hash) throw new ClusterError(409, 'idempotency_conflict', '此幂等键已用于其他记忆请求。')
        return receipt.result
      }
      if (group.version !== input.expected_version) throw new ClusterError(409, 'version_conflict', '任务版本已变化，请刷新。')
      if (ended(group) && !(group.stage === 'completed' && operation === 'compact')) throw new ClusterError(409, 'memory_closed', '任务已停止或结束，记忆保留只读。')
      this.seed(id)
      const result = apply(group)
      this.store.set(key, { hash, result })
      return result
    })
  }
  note(id: string, input: unknown, identity: CommandIdentity): MemoryEntry[] {
    const request = MemoryNoteSchema.parse(input)
    return this.change(id, request, identity, 'note', group => {
      if (request.ticket_id) this.ticket(group, request.ticket_id, true)
      return this.record(id, { scope: request.ticket_id ?? '', key: 'owner-note:' + digest(identity.idempotency_key), kind: 'user.note',
        actor: identity.actor, trust: 'user', content: request.text })
    })
  }
  compact(id: string, input: unknown, identity: CommandIdentity): MemoryJob | undefined {
    const request = CompactMemorySchema.parse(input)
    return this.change(id, request, identity, 'compact', group => {
      if (request.ticket_id) this.ticket(group, request.ticket_id, true)
      return this.queueCompact(id, request.ticket_id ?? MASTER_MEMORY_SCOPE, true)
    })
  }
  queueCompact(id: string, scope = MASTER_MEMORY_SCOPE, force = false, parentId?: string): MemoryJob | undefined {
    // Automatic recording never starts a model call. Idle maintenance owns automatic extraction.
    if (!force) return
    return this.store.atomic(() => {
      const group = this.subject(id)
      if (['cancelled', 'cancelling'].includes(group.stage)) return
      const active = this.store.memory.jobs.list(id).findLast(job => !job.archive && job.kind === 'compact' && job.scope === scope && ['queued', 'running'].includes(job.state))
      if (active) return active
      this.seed(id)
      const base = this.store.memory.summaries.latest(id, scope)
      const pending = this.store.memory.entries.pending(id, scope === MASTER_MEMORY_SCOPE ? undefined : scope, base ? this.segments(base) : [], 100)
      if (!pending.length) return
      const selected: MemoryEntry[] = []
      let chars = 0
      for (const entry of pending) {
        if (selected.length && chars + entry.content.length > MEMORY_BATCH_CHARS) break
        selected.push(entry); chars += entry.content.length
      }
      const input_hash = digest({ entries: selected, base })
      const previous = this.store.memory.jobs.list(id).findLast(job => job.kind === 'compact' && job.scope === scope && job.input_hash === input_hash)
      if (previous && (['queued', 'running', 'completed'].includes(previous.state) || !force && previous.state === 'failed')) return previous
      const job: MemoryJob = { id: randomUUID(), task_group_id: id, kind: 'compact', scope, state: 'queued', source_ids: selected.map(entry => entry.seq),
        trigger: parentId ? 'idle' : 'manual', ...(parentId ? { parent_job_id: parentId } : {}),
        ...base ? { base_id: base.id } : {}, input_hash, created_at: new Date().toISOString() }
      this.store.memory.jobs.save(job)
      this.enqueue?.(job.id)
      return job
    })
  }
  /** Already compacted tasks can be merged even when their extraction provider is unavailable. */
  needsExtraction(id: string): boolean {
    const base = this.store.memory.summaries.latest(id, MASTER_MEMORY_SCOPE)
    if (!base) return true
    try { return !!this.store.memory.entries.pending(id, undefined, this.segments(base), 1).length }
    catch (error) {
      // Let the guarded job report a broken segment instead of failing the maintenance timer.
      if (error instanceof MemoryFailure) return true
      throw error
    }
  }
  handoff(id: string, input: unknown, identity: CommandIdentity): MemoryJob {
    const request = HandoffSchema.parse(input)
    return this.change(id, request, identity, 'handoff', group => {
      const source = this.ticket(group, request.source_ticket_id, true, true), target = this.ticket(group, request.target_ticket_id, true)
      if (source.id === target.id) throw new ClusterError(400, 'memory_scope', '请选择不同的来源与接收工作项。')
      const plan = this.store.cluster.plans.get(group.plan_id!)!
      const reachable = (step: string, seen = new Set<string>()): boolean => {
        if (seen.has(step)) return false
        seen.add(step)
        return (plan.steps.find(item => item.id === step)?.depends_on ?? []).some(dependency => dependency === source.cluster!.stepId || reachable(dependency, seen))
      }
      if (!reachable(target.cluster!.stepId)) throw new ClusterError(403, 'memory_dependency', '接收工作项必须在当前计划中依赖来源工作项。')
      const entries = this.originals(group.id, [...new Set(request.source_ids)])
      if (entries.some(entry => entry.seq <= (group.memory_boundary ?? 0)))
        throw new ClusterError(409, 'memory_stale', '旧计划的记忆不能交接给新工作项，请选择生效版本的资料。')
      if (entries.some(entry => entry.scope !== source.id && entry.scope !== '')) throw new ClusterError(403, 'memory_scope', '交接引用包含其他工作项的私有记录。')
      if (entries.some(entry => entry.superseded_by)) throw new ClusterError(409, 'memory_stale', '交接引用包含已被替换的会议结论，请选择当前版本。')
      const job: MemoryJob = { id: randomUUID(), task_group_id: id, kind: 'handoff', scope: target.id, state: 'queued', source_ids: entries.map(entry => entry.seq),
        input_hash: digest({ entries, base: undefined }), source_ticket_id: source.id, target_ticket_id: target.id,
        plan_hash: plan.hash, created_at: new Date().toISOString() }
      if (entries.reduce((sum, entry) => sum + entry.content.length, 0) > MEMORY_BATCH_CHARS) throw new ClusterError(400, 'memory_too_large', '单次交接资料过多，请按主题分批选择原文。')
      this.store.memory.jobs.save(job)
      this.enqueue?.(job.id)
      return job
    })
  }
  private originals(id: string, ids: number[]): MemoryEntry[] {
    return ids.map(seq => {
      const entry = this.store.memory.entries.get(seq)
      if (!entry || entry.task_group_id !== id) throw new ClusterError(403, 'memory_scope', '原文引用不属于当前任务。')
      return entry
    })
  }
  view(id: string, actor: string, after = 0, scope?: string): MemoryView {
    const group = this.group(id, actor)
    if (scope) this.ticket(group, scope)
    this.seed(id)
    const entries = this.store.memory.entries.list(id, scope, after, 51)
    return { ...(this.auxiliaryEnabled?.() ? { auxiliary: true } : {}),
      entries: entries.slice(0, 50), next_seq: entries[Math.min(49, entries.length - 1)]?.seq ?? after, has_more: entries.length > 50,
      last_seq: this.store.memory.entries.last(id), summaries: this.store.memory.summaries.list(id, scope), jobs: this.store.memory.jobs.list(id).slice(-50).reverse() }
  }
  entry(id: string, seq: number, actor: string, ticketId?: string): MemoryEntry {
    const group = this.group(id, actor), entry = this.originals(id, [seq])[0]!
    if (ticketId) {
      this.ticket(group, ticketId)
      const references = this.store.memory.entries.list(id, ticketId, 0, 10000).filter(item => item.kind === 'handoff').flatMap(item => item.source_ids)
      const granted = new Set<number>()
      while (references.length) {
        const reference = references.pop()!
        if (granted.has(reference)) continue
        const source = this.store.memory.entries.get(reference)
        if (!source || source.task_group_id !== id) continue
        granted.add(reference)
        if (source.kind === 'handoff') references.push(...source.source_ids)
      }
      const shared = granted.has(seq)
      const hiddenSource = entry.source_ids.some(id => {
        const source = this.store.memory.entries.get(id)
        return !source || source.seq <= (group.memory_boundary ?? 0) || source.meeting_id || source.superseded_by || source.actor === 'meeting'
      })
      if (entry.seq <= (group.memory_boundary ?? 0) || entry.meeting_id || entry.superseded_by ||
        entry.actor === 'meeting' || hiddenSource || entry.scope && entry.scope !== ticketId && !shared)
        throw new ClusterError(403, 'memory_scope', '此工作项没有该原文的交接授权。')
    }
    return entry
  }
  private currentSummary(summary: MemorySummary) {
    const items = currentItems(this.store, summary.items)
    if (items === summary.items) return summary
    const covered = new Set(items.flatMap(item => item.source_ids))
    return { ...summary, items, source_ids: summary.source_ids.filter(id => covered.has(id)), hash: digest({ items }) }
  }
  segments(head: MemorySummary): MemorySummary[] {
    const segments = [head]
    let current = head
    while (current.previous_segment_id) {
      const prior = this.store.memory.summaries.get(current.previous_segment_id)
      if (!prior || prior.task_group_id !== head.task_group_id || prior.scope !== head.scope || prior.revision >= current.revision)
        throw new MemoryFailure('历史摘要分段缺失或版本无效')
      segments.push(prior); current = prior
    }
    return segments.reverse().map(segment => this.currentSummary(segment))
  }
  context(id: string, actor: string, ticketId?: string): MemoryContext {
    const group = this.group(id, actor)
    if (ticketId) this.ticket(group, ticketId)
    this.seed(id)
    const summaries: MemorySummary[] = [], pending: MemoryEntry[] = []
    const plan = contextPlan(this.store, group)
    // A closed meeting cannot retract old native prompts. Bind a new context to the adopted revision.
    const floor = group.memory_boundary ?? 0
    const visible = (entry: MemoryEntry) => entry.seq > floor && !entry.superseded_by &&
      !(ticketId && (entry.meeting_id || entry.actor === 'meeting' || entry.kind === 'conversation.context' ||
        plan?.generated_by && ['user.goal', 'plan'].includes(entry.kind)))
    const validSource = (seq: number) => {
      const entry = this.store.memory.entries.get(seq)
      return !!entry && visible(entry) && entry.task_group_id === id
    }
    for (const scope of ticketId ? ['', ticketId] : [MASTER_MEMORY_SCOPE]) {
      const summary = this.store.memory.summaries.latest(id, scope)
      const segments = summary ? this.segments(summary) : []
      for (const segment of segments) {
        if (!ticketId) { summaries.push(segment); continue }
        const items = segment.items.filter(item => item.source_ids.every(validSource))
        summaries.push(items.length === segment.items.length ? segment : { ...segment, items,
          source_ids: [...new Set(items.flatMap(item => item.source_ids))], hash: digest({ items }) })
      }
      const originals = this.store.memory.entries.pending(id, scope === MASTER_MEMORY_SCOPE ? undefined : scope, segments, Number.MAX_SAFE_INTEGER)
      pending.push(...originals.filter(entry => visible(entry) && (!entry.source_ids.length || entry.source_ids.every(validSource))))
    }
    // Native runtimes carry and compact their own transcript; never trim task history at a fixed character budget.
    const conclusionSeq = !ticketId && this.store.db.prepare("SELECT MAX(seq) AS seq FROM cluster_memory_entry WHERE group_id=? AND entry_key GLOB 'meeting:*' AND seq>?").get(id, floor)?.seq
    const recent = pending.sort((a, b) => a.seq - b.seq)
    const grant = group.grant_id && this.store.cluster.grants.get(group.grant_id)
    const activeScope = !ticketId || group.ticket_ids.includes(ticketId) && !this.store.tickets.get(ticketId)?.ended
    return { schema_version: 1, task_group_id: id, ...(conclusionSeq ? { conclusion_seq: Number(conclusionSeq) } : {}), ...ticketId ? { ticket_id: ticketId } : {}, trust: 'context',
      goal: plan?.goal ?? group.goal, ...(group.memory_boundary !== undefined ? { effective_plan: plan?.hash ?? 'replanning:' + floor } : {}),
      authoritative_state: { version: group.version, stage: group.stage, plan_hash: this.store.cluster.plans.get(group.plan_id ?? '')?.hash,
        execution_scope_approved: !!grant && !grant.revoked_at && !ended(group) && activeScope }, summaries, recent,
      omitted: pending.length - recent.length, complete: pending.length === recent.length, read: 'task-groups/' + id + '/memory' }
  }
  recover(): void {
    for (const job of this.store.memory.jobs.list()) if (job.state === 'running') {
      job.state = 'failed'; job.error = '上次记忆调用中断，结果未确认；原文保留，请明确重试。'; this.store.memory.jobs.save(job)
    }
  }
  cancel(id: string): void {
    for (const job of this.store.memory.jobs.list(id)) if (job.state === 'queued' || job.state === 'running') {
      job.state = 'cancelled'; this.store.memory.jobs.save(job)
    }
  }
  run(jobId: string, reasoner: Reasoner, configuration: ReasoningConfiguration, signal: AbortSignal, parentValid?: () => boolean): Promise<void> {
    return this.execute(jobId, { original: () => ({ reasoner, configuration }) }, signal, parentValid)
  }
  /** A separate tool-free call. A handoff always goes through the master, regardless of compaction routing. */
  async execute(jobId: string, models: MemoryRoutes, signal: AbortSignal, parentValid?: () => boolean): Promise<void> {
    let job = this.store.memory.jobs.get(jobId)
    if (!job || job.state !== 'queued' || signal.aborted) return
    if (job.parent_job_id && this.store.memory.jobs.get(job.parent_job_id)?.state !== 'running') {
      job.state = 'cancelled'; this.store.memory.jobs.save(job); return
    }
    const group = this.subject(job.task_group_id)
    const floor = this.store.cluster.groups.get(group.id)?.memory_boundary ?? 0
    if (job.source_ids.some(id => id <= floor)) {
      job.state = 'cancelled'; this.store.memory.jobs.save(job); return
    }
    if (ended(group) && !(group.stage === 'completed' && job.kind === 'compact')) { this.cancel(group.id); return }
    job.state = 'running'; this.store.memory.jobs.save(job)
    const entries = this.originals(group.id, job.source_ids), base = job.base_id ? this.store.memory.summaries.get(job.base_id) : undefined
    const generation = () => digest({ source: memorySubject(this.store, group.id), last: this.store.memory.entries.last(group.id),
      event: this.store.cluster.events.recent(group.id, 1)[0]?.seq })
    const started = generation()
    try {
      if (job.kind === 'handoff') this.checkHandoff(job)
      if (entries.some(entry => entry.superseded_by) || digest({ entries, base }) !== job.input_hash) throw new MemoryFailure('原文快照已变化')
      const compact = job.kind === 'compact'
      const auxiliary = compact ? models.task : undefined
      const original = auxiliary ? undefined : models.original()
      job.configuration_hash = digest(auxiliary?.route ?? original!.configuration); this.store.memory.jobs.save(job)
      const instructions = MEMORY_INSTRUCTIONS + `输出整个 JSON（含引用和标点）不得超过 ${MEMORY_OUTPUT_LIMIT} 个 UTF-16 代码单元，目标不超过 10000。合并重复事实，保留 previous_summary 及本批全部来源编号。此前已归档的分段由宿主独立保留，无需重写。`
        + (auxiliary ? '区分用户要求及偏好与模型建议、已完成与计划完成、实际验证与待验证、仍生效与已被替代的决策。保留失败原因、解决办法和重要参数。引用 originals 的 seq 编号。不得保存密钥。' : '')
      let previous = base && (JSON.stringify({ items: base.items }).length >= 12000 || base.items.length + entries.length > 100) ? undefined : base && this.currentSummary(base)
      const valid = () => this.store.memory.jobs.get(jobId)?.state === 'running' && (!parentValid || parentValid())
        && (!job!.parent_job_id || generation() === started)
        && (!compact || this.store.memory.summaries.latest(group.id, job!.scope)?.id === job!.base_id)
      let retries = 0
      const onRetry = () => {
        const current = this.store.memory.jobs.get(jobId)!
        current.retries = ++retries; this.store.memory.jobs.save(current)
      }
      const validate = (value: unknown) => {
        const output = MemoryOutputSchema.parse(value)
        const allowed = new Set([...job!.source_ids, ...previous?.items.flatMap(item => item.source_ids) ?? []])
        if (output.items.some(item => item.source_ids.some(id => !allowed.has(id))) || [...allowed].some(id => !output.items.some(item => item.source_ids.includes(id))))
          throw new MemoryFailure('引用缺失或包含未提供的原文编号')
        return output
      }
      const schema = z.toJSONSchema(MemoryOutputSchema)
      const invoke = async (short: boolean): Promise<MemoryResult> => {
        const agent_md = instructions + (short ? '上次输出超限。只整理本批，精简至 8000 以内，不能省略引用。' : '')
        if (auxiliary) {
          const originals = entries.map(({ seq, kind, trust, scope, conversation_state, content, at }) =>
            memoryData(auxiliary, { seq, kind, trust, scope, conversation_state, content, at }))
          const input = () => JSON.stringify({ purpose: 'memory_compaction', originals,
            previous_summary: previous ? memoryData(auxiliary, { items: previous.items }) : null })
          const fits = () => auxiliary.service.fits(auxiliary.route, { input: input(), instruction: agent_md, schema })
          // Start a new segment before shrinking the batch. Never split a source or advance past omitted entries.
          if (previous && !fits()) previous = undefined
          while (originals.length > 1 && !fits()) originals.length = Math.ceil(originals.length / 2)
          if (entries.length !== originals.length) {
            entries.length = originals.length
            const current = this.store.memory.jobs.get(jobId)!
            job!.source_ids = current.source_ids = entries.map(entry => entry.seq)
            job!.input_hash = current.input_hash = digest({ entries, base })
            this.store.memory.jobs.save(current)
          }
          return callAuxiliaryMemory(auxiliary, { input: input(), instruction: agent_md, schema, signal, valid, onRetry, validate,
            scope: digest([group.owner, group.project_id, group.id, job!.scope, job!.input_hash]) })
        }
        const { reasoner, configuration } = original!
        const input = JSON.stringify({ purpose: compact ? 'memory_compaction' : 'memory_handoff', goal: group.goal,
          target_ticket_id: job!.target_ticket_id, previous_summary: previous ?? null, originals: entries })
        const run = () => reasoner.run('orchestrator', input, schema, signal,
          { ...configuration, prompt_purpose: 'memory', mode: undefined, context_protocol: undefined,
            agent: { ...configuration.agent, agent_md, skills: [], prompts: [] } })
        return originalMemoryResult(configuration, await (compact ? callMemory(run, signal, valid, onRetry, retries) : run()))
      }
      let result: MemoryResult
      try {
        result = await invoke(false)
        const parsed = MemoryOutputSchema.safeParse(result.output)
        if (compact && !parsed.success && parsed.error.issues.some(issue => issue.code === 'too_big' || issue.message === '记忆摘要超过长度上限')) throw parsed.error
      } catch (error) {
        if (!compact || !(error instanceof z.ZodError) || !error.issues.some(issue => issue.code === 'too_big' || issue.message === '记忆摘要超过长度上限') || !valid()) throw error
        previous = undefined
        result = await invoke(true)
      }
      if (signal.aborted) return
      const receipt = this.store.memory.jobs.get(jobId)
      if (!receipt || receipt.state !== 'running') return
      if (job.parent_job_id && generation() !== started || (this.store.cluster.groups.get(group.id)?.memory_boundary ?? 0) !== floor) {
        receipt.state = 'cancelled'; this.store.memory.jobs.save(receipt); return
      }
      receipt.raw_output = result.output; receipt.configuration_hash = result.configuration_hash; this.store.memory.jobs.save(receipt)
      const output = validate(result.output)
      this.store.atomic(() => {
        job = this.store.memory.jobs.get(jobId)!
        const current = this.subject(group.id)
        if (job.state !== 'running' || ended(current) && !(current.stage === 'completed' && job.kind === 'compact')) return
        if (job.kind === 'handoff') {
          if (this.originals(group.id, job.source_ids).some(entry => entry.superseded_by)) throw new MemoryFailure('交接引用的会议结论已被替换')
          this.checkHandoff(job)
          const delivered = this.record(group.id, { scope: job.scope, key: 'handoff:' + job.id, kind: 'handoff', actor: 'orchestrator', role: 'orchestrator',
            trust: 'context', content: JSON.stringify({ ...output, source_ticket_id: job.source_ticket_id, plan_hash: job.plan_hash,
              generated_by: { runtime: result.runtime, thread_id: result.thread_id, turn_id: result.turn_id } }), source_ids: job.source_ids })
          job.entry_ids = delivered.map(entry => entry.seq)
        } else {
          const latest = this.store.memory.summaries.latest(group.id, job.scope)
          if (latest?.id !== job.base_id) throw new MemoryFailure('摘要版本已变化')
          const summary: MemorySummary = { id: randomUUID(), task_group_id: group.id, scope: job.scope, revision: (latest?.revision ?? 0) + 1,
            previous_segment_id: previous ? previous.previous_segment_id : base?.id,
            ...job.base_id ? { base_id: job.base_id } : {}, through_seq: Math.max(latest?.through_seq ?? 0, ...job.source_ids), source_ids: job.source_ids, input_hash: job.input_hash,
            hash: digest(output), created_at: new Date().toISOString(), ...output, runtime: result.runtime, ...(result.auxiliary && { auxiliary: true }),
            job_id: job.id, configuration_hash: job.configuration_hash!,
            model: result.model, thread_id: result.thread_id, turn_id: result.turn_id }
          this.store.memory.summaries.add(summary); job.summary_id = summary.id
        }
        job.state = 'completed'; this.store.memory.jobs.save(job)
      })
    } catch (error) {
      if (signal.aborted) return
      const current = this.store.memory.jobs.get(jobId)
      if (current?.state === 'running' && parentValid && !parentValid()) {
        current.state = 'cancelled'; this.store.memory.jobs.save(current); return
      }
      if (current?.state === 'running') {
        current.state = 'failed'; current.error = (job?.kind === 'handoff' ? '资料交接' : '任务摘要') + '失败，' + memoryError(error, current.raw_output) + '。原文和旧摘要已保留。'; this.store.memory.jobs.save(current)
      }
    }
  }
}
