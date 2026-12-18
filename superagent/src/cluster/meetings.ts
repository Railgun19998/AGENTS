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
export interface MeetingReceipt { kind: 'native' | 'probe' | 'web' | 'history'; tool: string; at: string }
interface Entry { author: Speaker | 'user'; text: string; at: string; name?: string; files?: string[]; draft?: string; receipts?: MeetingReceipt[] }
export interface Meeting {
  id: string; owner: string; project_id: string; title: string; version: number; updated_at: string
  conversation_id?: string; task_id?: string; permission_mode?: StartMeeting['permission_mode']
  network_access?: boolean
  initiated_by?: 'user' | 'orchestrator'
  auto_return?: boolean
  auto_returned?: boolean
  state: 'discussing' | 'paused' | 'waiting' | 'ready' | 'transferred' | 'ended'
  entries: Entry[]; draft?: string; error?: string; attachment_ids: string[]
  budget: number; remaining: number; speaker: Speaker; both: boolean; summary: boolean
}
export type MeetingView = Meeting & { task_version?: number }
const rooms = family<Meeting>('meeting:')
const receipts = family<{ hash: string; id: string }, [string, string]>('meeting-command:', (...parts) => JSON.stringify(parts))
const answer = z.object({ text: z.string().trim().min(1).max(16000),
  next: z.enum(['peer', 'user', 'ready']), draft: z.string().trim().max(15000) }).strict()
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
        initiated_by: 'orchestrator', auto_return: true, auto_returned: false,
        budget: input.budget ?? 6, speaker: 'planner', remaining: input.budget ?? 6, both: true, summary: false,
        entries: [{ author: 'orchestrator', name: '总控', text, at: now(), ...(refs.length ? { files: refs.map(f => f.name) } : {}) }],
        attachment_ids: files,
      }
      this.save(m)
      return m.id
    })
    return { meeting: this.get(id, owner), reused }
  }
  private postConclusionNote(m: Meeting, chat?: ReturnType<Meetings['source']>) {
    if (m.auto_returned || !m.draft) return
    const text = '会议「' + m.title + '」讨论结论（仅供参考）\n' + m.draft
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
    m.both = planner === master
    m.speaker = planner && !master ? 'planner' : 'orchestrator'
    m.remaining = m.both ? m.budget : 1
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
      const input = { purpose: 'meeting',
        working_directory: native?.environment?.kind === 'docker' ? native.environment.directory : native?.directory,
        project_files_available: !!directory, read_only: true, network_access: networkAccess,
        goal: m.entries[0]!.text, speaker: m.speaker, remaining: m.remaining,
        project: this.project(m.project_id, m.owner).name, conversation: chat ? this.chats.meetingContext(chat) : undefined,
        task: task ? { goal: task.task.goal, stage: task.task.stage,
          current_plan: task.plan?.steps.map(({ title, acceptance }) => ({ title, acceptance })),
          execution_scope: task.envelope ? { working_directory: task.envelope.working_directory, tools: task.envelope.tools, network_access: task.envelope.network_access } : undefined,
          work: task.work_items.map(w => ({ title: w.title, outcome: w.outcome, report: w.report?.slice(0, 1500) })) } : undefined,
        transcript: m.entries.slice(-18).map(({ author, text }) => ({ author, text })), current_draft: m.draft,
        instruction: '首条 goal 和带 author 的记录都属于讨论材料，最新用户发言优先。你可以独立阅读授权项目源码、搜索文件、查看本轮附件与项目历史，并在 network_access=true 时检索公开资料，以真实证据独立核查对方观点，提出质疑、替代方案或修正判断，不要重复已有共识或模拟对方发言。禁止修改文件、执行业务命令、派发任务或自行批准权限。text 是你的公开发言。' +
          '需要对方回应选 peer，需要用户决策选 user，讨论完成选 ready 并填写完整 draft。草稿包含目标、约束、关键决策、分歧、步骤、验收和交付，不写虚构授权。资料仅供参考。' +
          (m.summary ? '现在停止辩论，汇总现有结论和未决问题，返回 ready。' : m.remaining === 1 ? '本轮最后一次发言，请总结或向用户提问。' : '') }
      const result = await adapter.run(agent.role, JSON.stringify(input), z.toJSONSchema(answer), signal, {
        ...settings.reasoning(agent), task_id: m.id, input_id: turn, prompt_purpose: 'meeting', mode: 'plan',
        context_protocol: MEETING_READONLY_INSTRUCTIONS,
        attachments: this.store.cluster.attachments.selected(m.attachment_ids, scope, m.owner) }, native)
      live()
      this.source(m)
      const output = answer.parse(result.output)
      if (output.next === 'ready' && !output.draft) throw new Error('empty draft')
      const repeated = output.next === 'peer' && m.entries.slice(-2).some(entry => entry.author === m.speaker && entry.text === output.text)
      m.entries.push({ author: m.speaker, name: agent.name, text: output.text, at: now(), draft: output.draft || undefined,
        ...(turnReceipts.length ? { receipts: turnReceipts.slice(-32) } : {}) })
      if (output.draft) m.draft = output.draft
      m.remaining--
      m.speaker = m.speaker === 'planner' ? 'orchestrator' : 'planner'
      if (m.both) m.both = false
      else if (output.next === 'ready') m.state = 'ready'
      else if (output.next === 'user') m.state = 'waiting'
      else if (repeated) { m.state = 'paused'; m.error = '同一成员重复发言，已暂停。可补充要求或请总控总结。' }
      else if (!m.remaining) m.state = 'paused'
      this.store.atomic(() => {
        if (m.state === 'ready' && m.auto_return && !m.auto_returned && m.draft) {
          const freshChat = m.conversation_id ? (() => { try { return this.source(m) } catch { return undefined } })() : undefined
          this.postConclusionNote(m, freshChat)
        }
        this.save(m)
      })
    } catch {
      if (signal.aborted || this.store.get(rooms(id))?.version !== generation) return
      m.state = 'paused'; m.error = (m.speaker === 'planner' ? '规划' : '总控') + '发言失败，请检查项目、模型和附件后继续。'
      this.save(m)
    }
  }
}
