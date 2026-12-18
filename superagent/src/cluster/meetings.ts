/** Project meetings have their own transcript. Only an explicit, versioned user command can hand off a draft. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import type { Effects } from '../app/effects.ts'
import type { EngineForCluster } from '../core/engine.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { family } from '../kv.ts'
import { digest } from './engine.ts'
import { ClusterError, type CommandIdentity, type RuntimeId } from './model.ts'
import type { ClusterSettings } from './configuration.ts'
import type { Conversations } from './conversations.ts'
import { AttachmentIds } from './attachments.ts'
import { attachmentReasoner } from './attachment-context.ts'
import { hasProjectHistory, persistentReasoner } from './runtime-session.ts'
import { inspectionReasoner, MEETING_READONLY_INSTRUCTIONS, readonlyInvestigation } from './master-readonly.ts'
import { PlanningProbe } from './planning-probe.ts'
import { PlanningWeb } from './planning-web.ts'
import { ProjectHistory } from './history.ts'
import type { ProjectMemory } from './project-memory.ts'
import { PermissionModeSchema } from './workflow-permissions.ts'
import { appendMemory } from './memory-store.ts'

const message = z.object({ text: z.string().trim().min(1).max(16000), attachment_ids: AttachmentIds.optional(),
  reference_attachment_ids: AttachmentIds.optional() }).strict()
const create = message.extend({ project_id: z.string().min(1), conversation_id: z.string().min(1).optional(),
  budget: z.number().int().min(2).max(12).optional(), permission_mode: PermissionModeSchema.optional(),
  network_access: z.boolean().optional() })
const version = z.number().int().positive()
const control = z.object({ expected_version: version, action: z.enum(['pause', 'continue', 'summarize', 'end', 'confirm', 'return', 'delete']),
  task_version: version.optional() }).strict()
const command = z.union([control, message.extend({ action: z.literal('send'), expected_version: version })])
export type StartMeeting = z.infer<typeof create>
export type MeetingCommand = z.infer<typeof command>
type Speaker = 'orchestrator' | 'planner'
export type MeetingNext = 'peer' | 'user' | 'ready' | 'done'
export type MeetingAddressed = 'default' | 'orchestrator' | 'planner' | 'both'
export interface MeetingReceipt { kind: 'native' | 'probe' | 'web' | 'history'; tool: string; at: string }
export interface MeetingDraftRevision {
  version: number
  content: string
  author: Speaker
  author_name: string
  at: string
  entry_index: number
}
export interface ConfirmedMeetingDraft {
  version: number
  content: string
  at: string
}
interface Entry {
  author: Speaker | 'user'; text: string; at: string; name?: string; files?: string[]
  next?: MeetingNext; draft?: string; draft_version?: number; receipts?: MeetingReceipt[]
}
export interface Meeting {
  id: string; owner: string; project_id: string; title: string; version: number; updated_at: string
  conversation_id?: string; task_id?: string; permission_mode?: StartMeeting['permission_mode']
  network_access?: boolean
  initiated_by?: 'user' | 'orchestrator'
  auto_return?: boolean
  auto_returned?: boolean
  addressed?: MeetingAddressed
  state: 'discussing' | 'paused' | 'waiting' | 'idle' | 'ready' | 'transferred' | 'ended'
  entries: Entry[]
  draft?: string
  draft_version?: number
  draft_author?: Speaker
  draft_history?: MeetingDraftRevision[]
  confirmed_draft?: ConfirmedMeetingDraft
  error?: string; attachment_ids: string[]
  budget: number; remaining: number; speaker: Speaker; both: boolean; summary: boolean
}
export type MeetingView = Meeting & { task_version?: number }
const rooms = family<Meeting>('meeting:')
const receipts = family<{ hash: string; id: string }, [string, string]>('meeting-command:', (...parts) => JSON.stringify(parts))
const answer = z.object({ text: z.string().trim().min(1).max(16000),
  next: z.enum(['peer', 'user', 'ready', 'done']), draft: z.string().trim().max(15000) }).strict()
export const MEETING_PROTOCOL_INSTRUCTIONS = '会议输出协议：只返回包含 text、next、draft 三个字段的 JSON 对象。' +
  'text 是你的公开发言（讨论意见、答复、分析、质疑、建议或提问），公开表述必须与 next 决策严格一致，不得模拟另一位 Agent 发言，也不得声称尚未发生的移交、审批或执行已经完成。' +
  'next 自主决定下一步：' +
  'peer=明确需要另一位 Agent 回应、核实、质疑或补充（在 text 中写明需要对方处理的问题；切勿为维持对话或消耗剩余预算而无意义邀请对方）；' +
  'user=需要用户提供信息、作出选择或明确需求（宿主将立即等待用户回复，不替用户作决定）；' +
  'ready=判断规划方案已成熟可直接提交用户审阅确认（总控与规划 Agent 均可直接返回 ready，无需另一方形式化复审；最终确认权属于用户）；' +
  'done=普通问候、询问项目现状、解释已有方案、单纯提供建议、回答技术问题或其他无需生成/修订正式规划、无需继续讨论的普通答复（宿主正常结束本轮并等待用户下一条消息，不生成或覆盖正式规划草稿）。' +
  'draft 仅用于提交新规划草稿或修订已有正式规划（包含目标、约束、关键决策、分歧、步骤、验收和交付，不写虚构授权）：' +
  'next="done"、普通问答、仅发表讨论意见、或已有 current_draft 已经完整且无需改动时，draft 必须留空 ""，不要为了回应对方而重复生成完整草稿。'
const now = () => new Date().toISOString()
const closed = (m: Meeting) => m.state === 'transferred' || m.state === 'ended'
const conflict = (reason: string): never => { throw new ClusterError(409, 'meeting_conflict', reason) }

function remove(store: Store, m: Meeting) {
  if (m.state === 'discussing') conflict('请先暂停讨论再删除。')
  store.delete(rooms(m.id))
  store.db.prepare("DELETE FROM effect WHERE kind='meeting' AND key=?").run(m.id)
  for (const prefix of ['attachment-run:', 'attachment-prelude:', 'cluster-runtime-session:', 'cluster-runtime-generation:'])
    for (const key of store.keys(prefix + m.id + ':')) store.delete(key)
  store.afterCommit(store.cluster.attachments.purgeScope(m.id, m.owner))
}
export function purgeMeetings(store: Store, project: string, owner: string) {
  for (const key of store.keys(rooms)) {
    const m = store.get(key)!
    if (m.project_id === project && m.owner === owner) remove(store, m)
  }
}
export class Meetings {
  constructor(private store: Store, private effects: Effects, private engine: EngineForCluster, private chats: Conversations,
    private interrupt: (id: string) => void) {}
  private project(id: string, owner: string) {
    const project = this.store.cluster.projects.get(id)
    if (!project || project.owner !== owner || project.deleted_at) throw new ClusterError(403, 'project_scope', '会议项目不可用。')
    return project
  }
  list(project: string, owner: string) {
    this.project(project, owner)
    // The project directory never needs transcript bodies or drafts.
    return this.store.db.prepare(`SELECT value ->> '$.id' id, value ->> '$.title' title, value ->> '$.state' state,
      value ->> '$.conversation_id' conversation_id, value ->> '$.task_id' task_id, value ->> '$.updated_at' updated_at
      FROM kv WHERE key GLOB 'meeting:*' AND value ->> '$.owner'=? AND value ->> '$.project_id'=? ORDER BY updated_at DESC`)
      .all(owner, project) as unknown as Pick<Meeting, 'id' | 'title' | 'state' | 'conversation_id' | 'task_id' | 'updated_at'>[]
  }
  get(id: string, owner: string): MeetingView {
    const m = this.store.get(rooms(id))
    if (!m || m.owner !== owner) throw new ClusterError(404, 'meeting_missing', '会议不存在或已删除。')
    this.project(m.project_id, owner)
    const task = m.task_id && this.store.cluster.groups.get(m.task_id)
    return task && task.owner === owner && task.project_id === m.project_id && !task.deleted_at ? { ...m, task_version: task.version } : m
  }
  discussingSource(scope: string) {
    return !!this.store.db.prepare(`SELECT 1 FROM kv WHERE key GLOB 'meeting:*' AND value ->> '$.state'='discussing'
      AND (value ->> '$.conversation_id'=? OR value ->> '$.task_id'=?) LIMIT 1`).get(scope, scope)
  }
  private save(m: Meeting) {
    m.version++; m.updated_at = now()
    this.store.set(rooms(m.id), m)
    if (m.state === 'discussing') this.effects.enqueue('meeting', m.id, { id: m.id, generation: m.version })
  }
  private mutate(identity: CommandIdentity, input: unknown, work: () => string) {
    return this.store.atomic(() => {
      if (!identity.actor || !identity.idempotency_key || identity.idempotency_key.length > 200) throw new ClusterError(400, 'idempotency_key_required', '请提供有效的请求编号。')
      const key = receipts(identity.actor, identity.idempotency_key), hash = digest(input), previous = this.store.get(key)
      if (previous) {
        if (hash !== previous.hash) conflict('请求编号已用于其他操作。')
        return previous.id
      }
      const id = work()
      this.store.set(key, { hash, id })
      return id
    })
  }
  start(input: unknown, identity: CommandIdentity) {
    const request = create.parse(input), owner = identity.actor
    const id = this.mutate(identity, { start: request }, () => {
      this.project(request.project_id, owner)
      const chat = request.conversation_id ? this.chats.assignProject(request.conversation_id, request.project_id, owner) : undefined
      if (chat?.project_id && chat.project_id !== request.project_id) conflict('不能跨项目发起讨论。')
      const detail = chat?.task_id ? this.engine.taskGroup(chat.task_id, owner) : undefined
      if (detail && detail.task.mode !== 'plan') conflict('当前任务不支持修订计划。')
      const networkAccess = (request.network_access ?? true) && detail?.envelope?.network_access !== false
      const m: Meeting = { id: randomUUID(), title: request.text.slice(0, 80), owner, project_id: request.project_id,
        state: 'discussing', version: 0, updated_at: now(), conversation_id: chat?.task_id ? this.chats.list(owner).find(c => c.task_id === chat.task_id)?.id ?? chat.id : chat?.id, task_id: chat?.task_id,
        budget: request.budget ?? 6, speaker: 'orchestrator', remaining: 0, both: false, summary: false,
        entries: [], attachment_ids: [], permission_mode: request.permission_mode, network_access: networkAccess, initiated_by: 'user' }
      this.send(m, request)
      this.save(m)
      return m.id
    })
    return this.get(id, owner)
  }
  private findActiveForSource(projectId: string, owner: string, conversationId?: string, taskId?: string, topic?: string): Meeting | undefined {
    const normalized = (topic ?? '').trim().slice(0, 80).toLowerCase()
    const rows = this.store.keys(rooms).map(key => this.store.get(key)!).filter(m =>
      m.owner === owner && m.project_id === projectId && !closed(m)
      && (taskId ? m.task_id === taskId : conversationId ? m.conversation_id === conversationId && !m.task_id : false))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    return rows.find(m => m.state === 'discussing') ?? rows.find(m => normalized && m.title.trim().toLowerCase() === normalized)
  }
  inviteFromMaster(input: {
    project_id: string; conversation_id?: string; task_id?: string; topic: string; focus?: string
    attachment_ids?: string[]; permission_mode?: StartMeeting['permission_mode']; network_access?: boolean; budget?: number
  }, identity: CommandIdentity): { meeting: MeetingView; reused: boolean } {
    const owner = identity.actor
    let reused = false
    const id = this.mutate(identity, { invite: input }, () => {
      this.project(input.project_id, owner)
      const chat = input.conversation_id ? this.chats.get(input.conversation_id, owner) : undefined
      if (chat?.project_id && chat.project_id !== input.project_id) conflict('不能跨项目发起讨论。')
      const taskId = input.task_id ?? chat?.task_id
      const detail = taskId ? this.engine.taskGroup(taskId, owner) : undefined
      if (detail && detail.task.mode !== 'plan') conflict('当前任务不支持修订计划。')
      const linkedConversation = taskId ? this.chats.list(owner).find(c => c.task_id === taskId)?.id ?? chat?.id : chat?.id
      const existing = this.findActiveForSource(input.project_id, owner, linkedConversation, taskId, input.topic)
      if (existing) { reused = true; return existing.id }
      const networkAccess = (input.network_access ?? true) && detail?.envelope?.network_access !== false
      const text = input.focus?.trim() ? `${input.topic.trim()}\n关注点：${input.focus.trim()}` : input.topic.trim()
      const scope = taskId ?? linkedConversation ?? randomUUID()
      const files = [...new Set(input.attachment_ids ?? [])]
      const refs = files.length ? this.store.cluster.attachments.selected(files, scope, owner) : []
      const m: Meeting = {
        id: randomUUID(), title: input.topic.trim().slice(0, 80), owner, project_id: input.project_id,
        state: 'discussing', version: 0, updated_at: now(), conversation_id: linkedConversation, task_id: taskId,
        permission_mode: input.permission_mode, network_access: networkAccess,
        initiated_by: 'orchestrator', auto_return: true, auto_returned: false, addressed: 'planner',
        budget: input.budget ?? 6, speaker: 'planner', remaining: input.budget ?? 6, both: false, summary: false,
        entries: [{ author: 'orchestrator', name: '总控', text, at: now(), ...(refs.length ? { files: refs.map(f => f.name) } : {}) }],
        attachment_ids: files,
      }
      this.save(m)
      return m.id
    })
    return { meeting: this.get(id, owner), reused }
  }
  private postConclusionNote(m: Meeting, chat?: ReturnType<Meetings['source']>, fallbackText?: string) {
    const body = m.draft || fallbackText
    if (m.auto_returned || !body) return
    const text = '会议「' + m.title + '」讨论结论（仅供参考）\n' + body
    if (m.task_id) {
      appendMemory(this.store.memory, { task_group_id: m.task_id, scope: '', key: 'meeting:' + m.id, kind: 'agent.reply',
        actor: 'meeting', trust: 'context', content: text, at: now(), source_ids: [] })
      m.auto_returned = true
    } else if (chat) {
      this.chats.addMeetingNote(chat, m.id, text)
      m.auto_returned = true
    }
  }
  private source(m: Meeting) {
    if (!m.conversation_id) return
    const chat = this.chats.get(m.conversation_id, m.owner)
    if (chat.project_id && chat.project_id !== m.project_id || chat.task_id !== m.task_id) conflict('原对话归属或任务已变化，请重新发起讨论。')
    return chat
  }
  private send(m: Meeting, input: z.infer<typeof message>) {
    this.source(m)
    const scope = m.task_id ?? m.conversation_id ?? m.id
    const files = [...input.reference_attachment_ids ?? [], ...input.attachment_ids ?? []]
    this.store.cluster.attachments.bind(input.attachment_ids ?? [], scope, m.owner)
    const refs = this.store.cluster.attachments.selected(files, scope, m.owner)
    m.attachment_ids = [...new Set([...m.attachment_ids, ...files])]
    m.entries.push({ author: 'user', text: input.text, at: now(), files: refs.map(f => f.name) })
    const planner = input.text.includes('@规划'), master = input.text.includes('@总控')
    m.addressed = planner && master ? 'both' : planner ? 'planner' : master ? 'orchestrator' : 'default'
    m.both = planner && master
    m.speaker = planner && !master ? 'planner' : 'orchestrator'
    m.remaining = m.budget
    m.summary = false; m.state = 'discussing'
  }
  update(id: string, input: unknown, identity: CommandIdentity) {
    const request = command.parse(input), owner = identity.actor
    this.mutate(identity, { id, request }, () => {
      const { task_version, ...m } = this.get(id, owner)
      if (m.version !== request.expected_version) conflict('会议已有新内容，请刷新后重试。')
      if (request.action === 'delete') { remove(this.store, m); return id }
      if (closed(m)) conflict('本次讨论已归档。')
      if (m.state === 'discussing') {
        if (!['send', 'pause', 'summarize', 'end'].includes(request.action)) conflict('请等待本轮讨论结束。')
        this.effects.cancel('meeting', id)
        this.store.afterCommit(() => this.interrupt(id))
      }
      delete m.error
      switch (request.action) {
        case 'send': this.send(m, request); break
        case 'pause': m.state = 'paused'; break
        case 'continue': case 'summarize':
          m.summary = request.action === 'summarize'
          if (m.summary) m.speaker = 'orchestrator'
          m.remaining = m.summary ? 1 : m.budget; m.both = false; m.state = 'discussing'; break
        case 'end': m.state = 'ended'; break
        case 'confirm': case 'return': {
          if (m.state !== 'ready' || !m.draft) return conflict('请先生成并审阅最新的规划或讨论结论。')
          const chat = this.source(m)
          const text = '会议「' + m.title + '」' + (request.action === 'confirm' ? '已确认规划' : '讨论结论（仅供参考）') + '\n' + m.draft
          const auth = { actor: owner, idempotency_key: 'meeting:' + id + ':' + m.version }
          if (request.action === 'return') {
            if (!chat && !m.task_id) return conflict('没有可返回的原对话。')
            this.postConclusionNote(m, chat)
            m.state = 'ended'
          } else {
            if (m.task_id) {
              if (!task_version || request.task_version !== task_version) return conflict('任务状态已变化，请重新核对后确认。')
              this.engine.requestTaskPlan(m.task_id, { expected_version: task_version, feedback: text, intent: 'retry', attachment_ids: m.attachment_ids }, auth)
            } else {
              if (!chat) {
                const target = this.chats.create({ title: m.title, project_id: m.project_id }, { ...auth, idempotency_key: 'anchor:' + id }).conversation
                m.conversation_id = target.id
                this.store.db.prepare('UPDATE cluster_attachment SET group_id=? WHERE group_id=? AND owner=?').run(target.id, id, owner)
              }
              m.task_id = this.chats.plan(m.conversation_id!, { project_id: m.project_id, text, permission_mode: m.permission_mode,
                reference_attachment_ids: m.attachment_ids }, auth).conversation.task_id
            }
            m.confirmed_draft = { version: m.draft_version ?? m.draft_history?.at(-1)?.version ?? 1, content: m.draft, at: now() }
            m.state = 'transferred'
          }
          break
        }
      }
      this.save(m)
      return id
    })
    return request.action === 'delete' ? null : this.get(id, owner)
  }
  recover() {
    for (const key of this.store.keys(rooms)) {
      const m = this.store.get(key)!
      if (m.state !== 'discussing') continue
      this.effects.cancel('meeting', m.id)
      m.state = 'paused'; m.error = '服务重启，讨论已暂停。请核对最后一条发言后继续。'; this.save(m)
    }
  }
  async run(id: string, generation: number, settings: ClusterSettings, reasoner: (runtime: RuntimeId, hasSession?: boolean) => Reasoner,
    signal: AbortSignal, projectMemory?: ProjectMemory) {
    const m = this.store.get(rooms(id))
    if (!m || m.version !== generation || m.state !== 'discussing') return
    const directory = this.store.cluster.projects.get(m.project_id)?.working_directory
    const live = () => {
      if (signal.aborted || this.store.get(rooms(id))?.version !== generation) throw new Error('stale meeting turn')
      if (this.project(m.project_id, m.owner).working_directory !== directory) conflict('会议期间项目目录已变化。')
    }
    try {
      live()
      const chat = this.source(m), task = m.task_id ? this.engine.taskGroup(m.task_id, m.owner) : undefined
      const agent = settings.read().agents.find(a => a.id === m.speaker)!
      if (!agent || !agent.enabled) throw new Error('speaker unavailable')
      const scope = m.task_id ?? m.conversation_id ?? id, turn = randomUUID()
      const networkAccess = (m.network_access ?? true) && task?.envelope?.network_access !== false
      const secrets = settings.providerSecrets()
      const turnReceipts: MeetingReceipt[] = []
      const native = directory
        ? await readonlyInvestigation(this.store, m, signal, live, (type, data) => {
          if (type === 'native.tool' || type === 'item/started') {
            const item = data.item as Record<string, unknown> | undefined
            const name = String(data.name ?? data.title ?? data.tool ?? item?.type ?? '')
            if (name && !['userMessage', 'agentMessage', 'reasoning', 'plan'].includes(name))
              turnReceipts.push({ kind: 'native', tool: name.slice(0, 120), at: now() })
          }
        }, { network_access: networkAccess, scope_id: `${m.id}:${m.speaker}` }) : undefined
      let probe: PlanningProbe | undefined
      if (directory) {
        try {
          probe = new PlanningProbe(directory, live, signal, secrets,
            file => { live(); return this.store.cluster.attachments.importProject(file, scope, m.owner) })
        } catch { live() }
      }
      const web = networkAccess ? new PlanningWeb(live, signal, secrets) : undefined
      const historyEnabled = hasProjectHistory(this.store, { id: scope, owner: m.owner, project_id: m.project_id })
      const memoryOpt = historyEnabled ? { history: new ProjectHistory(this.store, projectMemory), id: scope, owner: m.owner, search: true } : undefined
      const base = persistentReasoner(this.store, `${m.id}:${m.speaker}`, reasoner(agent.runtime, !!native))
      const withAttachments = attachmentReasoner(this.store, scope, m.owner, turn, base)
      const adapter = inspectionReasoner(withAttachments, probe, web, memoryOpt, {
        instruction: MEETING_READONLY_INSTRUCTIONS,
        onAction: action => turnReceipts.push({ kind: action.kind, tool: action.action, at: now() }),
      })
      const contextTail = m.summary
        ? '用户要求由总控总结：请立即停止辩论，汇总现有结论、规划草稿和未决问题，不再邀请规划 Agent。若有成熟规划可提交确认返回 ready（可沿用已有 current_draft 或更新 draft），若无需正式规划返回 done（draft 留空 ""）。'
        : m.addressed === 'both' && m.both
          ? '用户本次同时 @ 了总控与规划 Agent。除非你需要先向用户澄清关键信息（此时直接返回 user 优先暂停等待用户），否则请完整给出你的独立观点，随后宿主会安排对方发表意见。'
          : m.initiated_by === 'orchestrator' && m.speaker === 'planner' && m.entries.length === 1
            ? '本次会议由总控主动发起。请针对总控提出的议题独立调查并发表意见；若你已能直接给出结论或成熟规划，可直接返回 ready 或 done，无需为了固定轮次再次调用总控；仅在确实需要总控进一步回应或核查时返回 peer。'
            : m.remaining === 1
              ? '这是本轮预算内的最后一次发言：请直接给出总结、提交成熟规划（ready）、正常结束普通答复（done）或向用户提问（user）。'
              : ''
      const input = { purpose: 'meeting',
        working_directory: native?.environment?.kind === 'docker' ? native.environment.directory : native?.directory,
        project_files_available: !!directory, read_only: true, network_access: networkAccess,
        goal: m.entries[0]!.text, speaker: m.speaker, addressed: m.addressed ?? 'default',
        peer_response_pending: m.both, initiated_by: m.initiated_by ?? 'user',
        budget_limit: m.budget, remaining: m.remaining,
        project: this.project(m.project_id, m.owner).name, conversation: chat ? this.chats.meetingContext(chat) : undefined,
        task: task ? { goal: task.task.goal, stage: task.task.stage,
          current_plan: task.plan?.steps.map(({ title, acceptance }) => ({ title, acceptance })),
          execution_scope: task.envelope ? { working_directory: task.envelope.working_directory, tools: task.envelope.tools, network_access: task.envelope.network_access } : undefined,
          work: task.work_items.map(w => ({ title: w.title, outcome: w.outcome, report: w.report?.slice(0, 1500) })) } : undefined,
        transcript: m.entries.slice(-18).map(({ author, text, next }) => ({ author, text, ...(next ? { next } : {}) })),
        current_draft: m.draft,
        ...(m.draft_version ? { current_draft_version: m.draft_version } : {}),
        ...(m.draft_author ? { current_draft_author: m.draft_author } : {}),
        instruction: '首条 goal 和带 author 的记录都属于讨论材料，最新用户发言优先。你具有独立判断能力，可直接与用户交流，也可以在确有必要时邀请另一位 Agent 补充意见、核查或质疑；双方没有强制轮流或审批复审关系，最终规划由用户确认。发言预算（remaining）只是允许的最大上限，一轮可完成时直接完成，不要为了消耗预算继续讨论；若用户明确指定仅由你回答，应尊重该要求。你可以独立阅读授权项目源码、搜索文件、查看本轮附件与项目历史，并在 network_access=true 时检索公开资料，以真实证据判断；禁止修改文件、执行业务命令、派发任务或自行批准权限。资料仅供参考。' +
          (contextTail ? ' ' + contextTail : '') }
      const result = await adapter.run(agent.role, JSON.stringify(input), z.toJSONSchema(answer), signal, {
        ...settings.reasoning(agent), task_id: m.id, input_id: turn, prompt_purpose: 'meeting', mode: 'plan',
        context_protocol: MEETING_PROTOCOL_INSTRUCTIONS,
        attachments: this.store.cluster.attachments.selected(m.attachment_ids, scope, m.owner) }, native)
      live()
      this.source(m)
      const output = answer.parse(result.output)
      if (output.next === 'ready' && !output.draft && !m.draft) throw new Error('empty draft')
      const speaker = m.speaker
      const peer: Speaker = speaker === 'planner' ? 'orchestrator' : 'planner'
      const repeated = output.next === 'peer' && m.entries.slice(-2).some(entry => entry.author === speaker && entry.text.trim() === output.text.trim())
      const at = now(), entryIndex = m.entries.length
      const submittedDraft = output.next !== 'done' && output.draft ? output.draft : undefined
      let entryDraftVersion: number | undefined
      if (submittedDraft && !m.confirmed_draft) {
        if (m.draft && !m.draft_history?.length) {
          const legacyIndex = m.entries.findLastIndex(entry => entry.draft === m.draft)
          const legacyEntry = legacyIndex >= 0 ? m.entries[legacyIndex] : undefined
          const legacyAuthor: Speaker = legacyEntry?.author === 'planner' ? 'planner' : m.draft_author ?? 'orchestrator'
          m.draft_history = [{
            version: m.draft_version ?? 1,
            content: m.draft,
            author: legacyAuthor,
            author_name: legacyEntry?.name ?? (legacyAuthor === 'planner' ? '规划' : '总控'),
            at: legacyEntry?.at ?? m.updated_at,
            entry_index: legacyIndex,
          }]
          m.draft_version = m.draft_version ?? 1
          m.draft_author = legacyAuthor
        }
        if (submittedDraft !== m.draft) {
          const nextVersion = (m.draft_version ?? m.draft_history?.length ?? 0) + 1
          m.draft = submittedDraft
          m.draft_version = nextVersion
          m.draft_author = speaker
          m.draft_history = [...(m.draft_history ?? []), {
            version: nextVersion,
            content: submittedDraft,
            author: speaker,
            author_name: agent.name,
            at,
            entry_index: entryIndex,
          }]
        }
        entryDraftVersion = m.draft_version
      }
      m.entries.push({
        author: speaker, name: agent.name, text: output.text, next: output.next, at,
        ...(submittedDraft ? { draft: submittedDraft, ...(entryDraftVersion ? { draft_version: entryDraftVersion } : {}) } : {}),
        ...(turnReceipts.length ? { receipts: turnReceipts.slice(-32) } : {}),
      })
      const wasSummary = m.summary
      m.summary = false
      m.remaining = Math.max(0, m.remaining - 1)
      m.speaker = peer
      if (output.next === 'user') {
        m.both = false
        m.state = 'waiting'
      } else if (wasSummary) {
        m.both = false
        m.state = output.next === 'ready' ? 'ready' : output.next === 'done' ? 'idle' : 'paused'
      } else if (m.both) {
        m.both = false
        if (!m.remaining) m.state = output.next === 'ready' ? 'ready' : output.next === 'done' ? 'idle' : 'paused'
      } else if (output.next === 'ready') {
        m.state = 'ready'
      } else if (output.next === 'done') {
        m.state = 'idle'
      } else if (repeated) {
        m.state = 'paused'
        m.error = '同一成员重复发言，已暂停。可补充要求或请总控总结。'
      } else if (!m.remaining) {
        m.state = 'paused'
      }
      this.store.atomic(() => {
        const latest = this.store.get(rooms(id))
        if (signal.aborted || !latest || latest.version !== generation || latest.state !== 'discussing' || closed(latest))
          throw new Error('stale meeting turn')
        if ((m.state === 'ready' || m.state === 'idle') && m.auto_return && !m.auto_returned) {
          const freshChat = m.conversation_id ? (() => { try { return this.source(m) } catch { return undefined } })() : undefined
          this.postConclusionNote(m, freshChat, m.state === 'idle' ? output.text : undefined)
        }
        this.save(m)
      })
    } catch {
      this.store.atomic(() => {
        const latest = this.store.get(rooms(id))
        if (signal.aborted || !latest || latest.version !== generation || latest.state !== 'discussing' || closed(latest)) return
        latest.state = 'paused'
        latest.error = (latest.speaker === 'planner' ? '规划' : '总控') + '发言失败，请检查项目、模型和附件后继续。'
        this.save(latest)
      })
    }
  }
}
