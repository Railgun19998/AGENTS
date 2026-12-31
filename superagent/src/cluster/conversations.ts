/** Persistent master chats are independent of the task state machine. */
import { randomUUID } from 'node:crypto'
import { runtimePool } from './runtime-pool.ts'
import { purgeTurnRecords } from './store.ts'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { childRecords } from './child-records.ts'
import type { Effects } from '../app/effects.ts'
import type { EngineForCluster } from '../core/engine.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { family } from '../kv.ts'
import { digest } from './engine.ts'
import { ClusterError, isApiRuntime, type CommandIdentity, type RuntimeId, type WorkerParticipation } from './model.ts'
import { ClusterSettings } from './configuration.ts'
import { claimTitle, cancelTitle } from './auxiliary-title.ts'
import { progressTranslation } from './translation.ts'

import { AttachmentError, AttachmentIds } from './attachments.ts'
import { chatOutputSchema } from './schema.ts'
import { chatWindow, ReadChatHistory } from './chat-window.ts'
import { appendMemory } from './memory-store.ts'
import { MASTER_MEMORY_SCOPE, outputOrigin } from './memory-model.ts'
import { PermissionModeSchema, type PermissionMode } from './workflow-permissions.ts'
import { ProjectHistory, HistoryQuerySchema, CURRENT_MEMORY_PROTOCOL, currentReadSchema, currentIndexSchema } from './history.ts'
import type { ProjectMemory } from './project-memory.ts'
import { MAX_SKILL_ACTIONS, SkillActionSchema, SKILL_PROTOCOL } from './skills.ts'
import { skillCapability, skillTools } from './skill-tools.ts'
import { masterGit } from './master-git.ts'
import { CHAT_VISUAL_PROTOCOL, type VisualBlock } from './visual-model.ts'
import { prepareVisuals, purgeVisuals } from './visuals.ts'
import { AgyNativeImageCapture } from '../executor/adapters/agy-native-images.ts'
import { exposedName, INVITE_PLANNER, REQUEST_TEAM, REQUEST_WORKSPACE } from './tool-names.ts'
import { noFunctionModel } from './investigation-tools.ts'
import { ChatTools, WorkspaceRequest, type ChatToolAnswer, type ChatToolState } from './chat-tools.ts'
import { bindProjectCompatibility } from './investigation-routing.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { actionTool, CHAT_TEXT_PROTOCOL, speech, TEXT_OUTPUT, textAvailable, withTools, type Tool } from './communication.ts'
import { hostRules } from './host-rules.ts'
import { masterChatInstructions, HISTORY_PROTOCOL, RESULT_REPORTING_INSTRUCTIONS } from './master-prompts.ts'
import { hasProjectHistory, persistentReasoner } from './runtime-session.ts'
import { markHostEnvelope } from '../executor/adapters/host-envelope.ts'
import { stripLegacyTeamReason } from '../executor/adapters/output-format.ts'
import { attachmentReasoner } from './attachment-context.ts'
import { MessageSteeringCoordinator, checkReplay, shouldSteer, validateMessageKey, withdrawQueued } from './message-steering-coordinator.ts'
import { taskSteering, type SteeringReceipt, type SteeringTarget } from './steering.ts'
import { bindFileChanges, purgeFileChanges, type FileChangeSummary } from './file-changes.ts'
import { saveConversationMessage } from './conversation-store.ts'
import { closeOutputInput, getOutputInput } from './assistant-messages.ts'
import { ConsultAgentsActionSchema, WaitConsultationsActionSchema, CONSULTATION_PROTOCOL, MAX_PARALLEL_CONSULTATIONS, MAX_TOTAL_CONSULTATIONS, purgeConsultations, type Consultation, type Consultations } from './consultations.ts'
import type { Meetings } from './meetings.ts'
import { executionTeam } from './formal-plan.ts'

export interface Conversation {
  id: string; owner: string; title: string; project_id?: string; created_at: string; updated_at: string; next_seq: number
  task_id?: string; history_task_id?: string
  /** Only a goal promoted from an existing chat message has a duplicate in chat history. */
  task_source_message_id?: string
  custom_title?: boolean
  auxiliary_title?: 'waiting' | 'claimed'
  /** List-only guard covers message edits, plan promotion and linked task versions. */
  delete_token?: string
}
export interface ConversationMessage {
  team_requested?: boolean
  waiting_consultations?: boolean
  invited_meeting_id?: string
  invited_meeting_topic?: string
  planner_requested?: { topic: string; focus?: string }
  network_access?: boolean
  meeting_id?: string
  conclusion_version?: number
  superseded_by?: number
  reply_origin?: ReturnType<typeof outputOrigin>
  qq?: import('./qq-model.ts').QQSource
  title_mode?: 'auxiliary' | 'resume_master'
  assistant_message_ids?: string[]
  assistant_messages?: import('./assistant-messages.ts').AssistantMessage[]
  transcript_order?: number
  reply_order?: number
  id: string; seq: number; conversation_id: string; text: string; attachment_ids: string[]; created_at: string
  state: 'queued' | 'running' | 'replied' | 'failed' | 'cancelled' | 'steering' | 'steered' | 'withdrawn' | 'unknown'; reply?: string; replied_at?: string; error?: string; failed_at?: string
  steering?: SteeringReceipt; steering_key?: string; steering_target_id?: string
  blocks?: VisualBlock[]
  file_changes_ref?: string
  permission_mode?: PermissionMode
  revision?: number
  reference_attachment_ids?: string[]; delivery?: 'auto' | 'queue' | 'steer'; delivery_hint?: 'next_turn'; steered_into?: string
}
export interface ConversationPage { conversation: Conversation; messages: ConversationMessage[]; has_older: boolean; tools?: ChatToolState
  native_children?: import('./model.ts').ClusterEvent[]
  sent_message_id?: string
  guidance?: { targets: SteeringTarget[]; receipts: SteeringReceipt[] }
  consultations?: Consultation[]
  participants?: WorkerParticipation[]
  next_revision?: number; next_tool?: number; incremental?: boolean; has_more?: boolean; reset_tools?: boolean }
export interface ChatInput { text: string; attachment_ids?: string[]; reference_attachment_ids?: string[]; permission_mode?: PermissionMode; network_access?: boolean; delivery?: 'auto' | 'queue' | 'steer' }
export interface StartConversation extends ChatInput { project_id?: string; mode?: 'chat' | 'plan'; permission_mode?: z.infer<typeof PermissionModeSchema> }
export interface ConversationTaskInput extends ChatInput { project_id?: string; permission_mode?: z.infer<typeof PermissionModeSchema>; source_message_id?: string }
const TeamRequest = z.object({ action: z.literal(REQUEST_TEAM) }).strict()
const InvitePlannerActionSchema = z.object({
  action: z.literal(INVITE_PLANNER),
  topic: z.string().trim().min(1).max(16000),
  focus: z.string().trim().max(4000).optional(),
  attachment_ids: AttachmentIds.optional(),
  budget: z.number().int().min(2).max(12).optional(),
}).strict()
const INVITE_PLANNER_PROTOCOL = `使用 action=${InvitePlannerActionSchema.shape.action.value} 时填写 topic 和需要规划独立核查的具体 focus，按需提供 attachment_ids。用户指定发言上限时填写 budget，未指定则省略。宿主创建或复用关联会议，在原对话展示入口和停止按钮。结论仅供参考，正式计划和范围变更仍由用户确认。用户明确要求“自己完成”“不要讨论”时不得发起邀请。`
const chats = family<Conversation>('master-chat:')
const messages = family<ConversationMessage, [string, string]>('master-chat-message:')
interface ChatReceipt { id: string; sent_message_id?: string }
const commands = family<ChatReceipt & { hash: string }, [string, string]>('master-chat-command:')
const messageSchema = z.object({ text: z.string().trim().min(1).max(16000), attachment_ids: AttachmentIds.optional(), reference_attachment_ids: AttachmentIds.optional(),
  delivery: z.enum(['auto', 'queue', 'steer']).optional(), permission_mode: PermissionModeSchema.optional(), network_access: z.boolean().optional() }).strict()
const startSchema = messageSchema.extend({ project_id: z.string().min(1).optional(), mode: z.enum(['chat', 'plan']).optional(), permission_mode: PermissionModeSchema.optional() })
const taskSchema = messageSchema.extend({ project_id: z.string().min(1).optional(), permission_mode: PermissionModeSchema.optional(), source_message_id: z.string().min(1).optional() })

/** Project purge also owns its independent conversations; soft deletion retains them. */
export function purgeConversations(store: Store, projectId: string, owner: string): void {
  const owned = store.keys(chats).map(key => store.get(key)!).filter(chat => chat.project_id === projectId)
  if (owned.some(chat => chat.owner !== owner)) throw new ClusterError(403, 'project_scope', '项目包含其他所有者的对话。')
  purgeChatRecords(store, owned, owner, true)
}

function purgeChatRecords(store: Store, owned: Conversation[], owner: string, wholeProject: boolean) {
  const ids = new Set(owned.map(chat => chat.id))
  const messageKeys = owned.flatMap(chat => store.keys(messages.prefix + chat.id + ':'))
  if (messageKeys.some(key => ['queued', 'running', 'steering'].includes(store.get<ConversationMessage>(key)!.state)))
    throw new ClusterError(409, 'project_busy', '项目仍有正在处理的对话，请先停止回复。')
  if (owned.some(chat => store.keys('consultation:' + chat.id + ':').some(key => ['queued', 'running'].includes(store.get<Consultation>(key)!.state))))
    throw new ClusterError(409, 'project_busy', '项目仍有正在进行的临时协作，请先停止回复。')
  if (owned.some(chat => store.memory.jobs.list(chat.id).some(job => job.state === 'running')))
    throw new ClusterError(409, 'project_busy', '项目仍有正在整理的对话记忆，请稍后再彻底删除。')
  for (const chat of owned) {
    cancelTitle(store, chats(chat.id))
    purgeConsultations(store, chat.id)
    for (const job of store.memory.jobs.list(chat.id)) {
      store.db.prepare("DELETE FROM effect WHERE kind='memory' AND key=?").run(job.id)
      store.db.prepare('DELETE FROM cluster_memory_job WHERE id=?').run(job.id)
    }
    for (const table of ['cluster_memory_entry', 'cluster_memory_summary']) store.db.prepare(`DELETE FROM ${table} WHERE group_id=?`).run(chat.id)
    store.delete('cluster-memory-candidate:' + chat.id)
    store.delete('master-chat-memory-index:' + chat.id)
    purgeFileChanges(store, chat.id)
    store.afterCommit(() => runtimePool(store)?.invalidate(chat.id))
    store.delete('master-chat-tools:' + chat.id)
    store.delete('cluster-chat-rules:' + chat.id + ':master')
    purgeTurnRecords(store, chat.id)
    purgeVisuals(store, chat.id)
    store.afterCommit(store.cluster.attachments.purgeScope(chat.id, owner))
    for (const key of store.keys('master-chat-history:' + chat.id + ':')) store.delete(key)
    for (const key of store.keys('master-chat-guidance:' + chat.id + ':')) store.delete(key)
    store.delete(chats(chat.id))
  }
  for (const id of ids) store.delete('master-chat-revision:' + id)
  for (const key of messageKeys) { const message = store.get<ConversationMessage>(key)!; store.db.prepare("DELETE FROM effect WHERE kind='conversation_message' AND key=?").run(message.id); store.delete(key) }
  // Retain hash-only command receipts on single deletion so replaying a start cannot recreate the chat.
  if (!wholeProject) return
  for (const key of store.keys(commands)) if (ids.has(store.get(key)!.id)) store.delete(key)
  for (const key of store.keys('cluster-memory-command:')) {
    const result = store.get<{ result?: { task_group_id?: string } }>(key)?.result
    if (result?.task_group_id && ids.has(result.task_group_id)) store.delete(key)
  }
}

/** Persists conversation turns and coordinates their delivery. */
export class Conversations {
  readonly tools: ChatTools
  private consultations?: Consultations
  private meetings?: Meetings
  private readonly coordinator = new MessageSteeringCoordinator<ConversationMessage>()
  isSteering(id: string) { return this.coordinator.busy(id) }
  constructor(private readonly store: Store, private readonly effects: Effects, private readonly engine: EngineForCluster,
    private readonly defaultPermission?: () => PermissionMode | undefined, twoPhase?: (runtime: RuntimeId) => boolean) {
    this.tools = new ChatTools(store, twoPhase)
  }
  bind(deps: { consultations?: Consultations; meetings?: Meetings }) {
    this.consultations = deps.consultations ?? this.consultations
    this.meetings = deps.meetings ?? this.meetings
  }
  blockedByWaitingConsultation(conversationId: string, messageId: string): boolean {
    const waiting = this.store.db.prepare(`SELECT value ->> '$.id' AS id FROM kv WHERE key GLOB 'master-chat-message:*'
      AND value ->> '$.waiting_consultations'=1 AND value ->> '$.conversation_id'=? AND value ->> '$.state'='running' LIMIT 1`).get(conversationId)
    return !!waiting && (waiting.id !== messageId || !!this.consultations?.hasActive(conversationId, messageId))
  }
  assignProject(id: string, projectId: string, owner: string): Conversation {
    const chat = this.get(id, owner)
    if (chat.project_id && chat.project_id !== projectId) throw new ClusterError(403, 'project_scope', '不能切换已有对话的项目归属。')
    if (!chat.project_id) {
      // A pending turn was admitted without this project's directory and permissions.
      this.meetingSource(chat)
      chat.project_id = projectId
      chat.updated_at = new Date().toISOString()
      this.store.set(chats(chat.id), chat)
    }
    return chat
  }
  private saved(id: string) { return this.store.get(chats(id)) }
  private legacy(id: string): Conversation | undefined {
    const task = this.store.cluster.groups.get(id)
    if (!task || task.deleted_at) return
    const formal = task.mode === 'plan' || !!task.plan_id || !!task.ticket_ids.length || task.planning?.kind === 'self_check'
    return { id, owner: task.owner, title: task.title, project_id: task.project_id, created_at: task.created_at, updated_at: task.updated_at,
      next_seq: 0, ...(formal ? { task_id: task.id } : { history_task_id: task.id }) }
  }
  get(id: string, owner: string): Conversation {
    const chat = this.saved(id) ?? this.legacy(id)
    if (!chat || chat.owner !== owner || this.deletedTask(chat)) throw new ClusterError(404, 'conversation_not_found', '对话不存在或无权读取。')
    return chat
  }
  private deletedTask(chat: Conversation): boolean {
    const taskId = chat.task_id ?? chat.history_task_id ?? chat.id
    return !!this.store.cluster.groups.get(taskId)?.deleted_at
  }
  list(owner: string): Conversation[] {
    const saved = this.store.keys(chats).map(key => this.store.get(key)!).filter(chat => chat.owner === owner && !this.deletedTask(chat))
    const linked = new Set(saved.flatMap(chat => [chat.id, chat.task_id, chat.history_task_id].filter(Boolean)))
    return [...saved, ...this.store.cluster.groups.list().filter(task => task.owner === owner && !task.deleted_at && !linked.has(task.id)).map(task => this.legacy(task.id)!)].map(chat => {
      const task = chat.task_id && this.store.cluster.groups.get(chat.task_id)
      const item = task ? { ...chat, title: task.title, updated_at: task.updated_at > chat.updated_at ? task.updated_at : chat.updated_at } : chat
      return { ...item, delete_token: this.deleteToken(chat) }
    }).sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id))
  }
  private deleteToken(chat: Conversation) {
    return digest([chat.id, chat.project_id, chat.next_seq, this.store.get<number>('master-chat-revision:' + chat.id) ?? 0,
      this.consultations?.list(chat.id).map(item => [item.id, item.state, item.updated_at]) ?? [],
      ...[chat.task_id, chat.history_task_id].map(id => id && [id, this.store.cluster.groups.get(id)?.version, this.store.cluster.events.lastSeq(id)])])
  }
  remove(id: string, input: unknown, identity: CommandIdentity, memory: ProjectMemory, busy: (id: string) => boolean) {
    const request = z.object({ expected_token: z.string().min(1) }).strict().parse(input)
    const deleted = this.store.atomic(() => this.command(identity, { remove: id, request }, () => {
      const chat = this.get(id, identity.actor)
      if (this.deleteToken(chat) !== request.expected_token)
        throw new ClusterError(409, 'version_conflict', '对话已更新，请刷新后重新确认删除。')
      const ids = new Set([id, ...[chat.task_id, chat.history_task_id].filter((value): value is string => !!value)])
      if (this.store.keys(chats).some(key => {
        const other = this.store.get(key)!
        return other.id !== id && [other.id, other.task_id, other.history_task_id].some(link => link && ids.has(link))
      })) throw new ClusterError(409, 'conversation_link', '请从关联的项目对话删除。')
      for (const scope of ids) {
        const task = this.store.cluster.groups.get(scope)
        if ((!task && scope !== id) || task && (task.owner !== identity.actor || task.project_id !== chat.project_id))
          throw new ClusterError(403, 'project_scope', '关联任务不属于当前项目。')
        if (busy(scope) || this.isSteering(scope) || this.consultations?.hasActiveForConversation(scope) || this.rows(scope).some(row => ['queued', 'running', 'steering'].includes(row.state))
          || task && !['completed', 'cancelled', 'replied', 'self_checked'].includes(task.stage))
          throw new ClusterError(409, 'conversation_busy', '对话或关联任务仍在处理中，请先停止或等待结束。')
        if (task) this.engine.deleteTaskGroup(scope, { expected_version: task.version },
          { actor: identity.actor, idempotency_key: 'chat-delete:' + digest([scope, identity.idempotency_key]) })
      }
      memory.forgetSources(chat.project_id, identity.actor, ids)
      if (this.saved(id)) purgeChatRecords(this.store, [chat], identity.actor, false)
      for (const scope of ids) {
        this.store.afterCommit(() => runtimePool(this.store)?.invalidate(scope))
        for (const prefix of ['cluster-runtime-session:', 'cluster-runtime-generation:'])
          for (const key of this.store.keys(prefix + scope + ':')) this.store.delete(key)
      }
      return id
    }))
    return { deleted: deleted.id }
  }
  private rows(id: string): ConversationMessage[] {
    return this.store.keys(messages.prefix + id + ':').map(key => this.store.get<ConversationMessage>(key)!).sort((a, b) => a.seq - b.seq)
  }
  private saveMessage(message: ConversationMessage): void {
    saveConversationMessage(this.store, message)
  }
  page(id: string, owner: string, before = Number.MAX_SAFE_INTEGER, afterRevision?: number, afterTool?: number, targetsOnly = false): ConversationPage {
    if (!Number.isSafeInteger(before) || before < 1) throw new ClusterError(400, 'invalid_cursor', '对话分页位置无效。')
    if ([afterRevision, afterTool].some(value => value !== undefined && (!Number.isSafeInteger(value) || value < 0)))
      throw new ClusterError(400, 'invalid_cursor', '对话增量位置无效。')
    const conversation = this.get(id, owner), revision = this.store.get<number>('master-chat-revision:' + id) ?? 0
    const incremental = afterRevision !== undefined && afterRevision <= revision
    const prefix = (messages.prefix + id + ':').replace(/[\\%_]/g, match => '\\' + match) + '%'
    const rows = this.store.db.prepare(incremental
      ? "SELECT value FROM kv WHERE key LIKE ? ESCAPE '\\' AND COALESCE(value ->> '$.revision',0)>? ORDER BY value ->> '$.revision' LIMIT 51"
      : "SELECT value FROM kv WHERE key LIKE ? ESCAPE '\\' AND value ->> '$.seq'<? ORDER BY value ->> '$.seq' DESC LIMIT 51")
      .all(prefix, incremental ? afterRevision! : before).map(row => JSON.parse(String(row.value)) as ConversationMessage)
    const selected = rows.slice(0, 50), tools = this.tools.state(id)
    // When a saved revision is ahead of this store the client replaces the entire page, including tools.
    const resetTools = afterTool !== undefined && (afterTool > tools.events.length || afterRevision !== undefined && !incremental)
    // Older failures have no timestamp on the message. Project the matching closed input without rewriting history.
    for (const message of selected) if (message.state === 'failed' && !message.failed_at) {
      const input = getOutputInput(this.store, id, message.id)
      if (input?.state === 'ended_without_answer' && input.closed_at) message.failed_at = input.closed_at
    }
    const expanded = (incremental ? selected : selected.reverse()).map(message => ({ ...message,
      assistant_messages: (message.assistant_message_ids ?? []).map(id => this.store.get<import('./assistant-messages.ts').AssistantMessage>(`assistant-message:${message.conversation_id}:${id}`)).filter((value): value is import('./assistant-messages.ts').AssistantMessage => !!value) }))
    const consultations = this.saved(id) && !conversation.task_id ? this.consultations?.list(id) ?? [] : []
    const participants = this.saved(id) && !conversation.task_id ? this.consultations?.participants(id) ?? [] : []
    return { conversation, messages: expanded, has_older: !incremental && rows.length > 50,
      tools: { requests: tools.requests, events: tools.events.slice(resetTools ? 0 : afterTool ?? 0) },
      consultations, participants, native_children: childRecords(this.store, id),
      next_revision: incremental && rows.length > 50 ? selected.at(-1)!.revision : revision,
      next_tool: tools.events.length, incremental, has_more: incremental && rows.length > 50, ...(resetTools ? { reset_tools: true } : {}),
      ...this.saved(id) && !conversation.task_id ? { guidance: taskSteering(this.store).view(id, owner, targetsOnly) } : {} }
  }
  withdraw(id: string, messageId: string, actor: string): ConversationMessage {
    this.get(id, actor)
    const key = messages(id, messageId), message = this.store.get(key)
    if (!message) throw new ClusterError(404, 'message_missing', '消息不存在。')
    const withdrawn = withdrawQueued(message)
    if (withdrawn === message) return message
    this.store.atomic(() => { this.saveMessage(withdrawn); this.effects.cancel('conversation_message', messageId) })
    return withdrawn
  }
  async steer(id: string, messageId: string, input: unknown, identity: CommandIdentity): Promise<ConversationMessage> {
    this.get(id, identity.actor)
    const key = messages(id, messageId), message = this.store.get(key)
    if (!message) throw new ClusterError(404, 'message_missing', '消息不存在。')
    return this.coordinator.steer(id, message, input, identity, taskSteering(this.store), {
      beforeSend: () => {
        const current = this.rows(id).find(row => row.state === 'running')
        if (current && !this.canSteer(message, current))
          throw new ClusterError(409, 'steer_scope', '权限或联网范围不同，请保留排队，按此条消息的权限单独处理。')
      },
      read: () => this.store.get(key)!,
      save: result => this.store.atomic(() => {
        this.saveMessage(result)
        if (result.state === 'queued') this.effects.enqueue('conversation_message', messageId, { conversationId: id, messageId })
        else if (result.state !== 'steering' && result.steering?.state !== 'queued') this.effects.cancel('conversation_message', messageId)
      }),
      kick: () => this.effects.kick(),
    })
  }
  answerTool(id: string, request: string, input: ChatToolAnswer, identity: CommandIdentity): ConversationPage {
    this.get(id, identity.actor)
    this.store.atomic(() => this.command(identity, { tool: id, request, input }, () => {
      this.tools.answer(id, request, input, identity.actor); return id
    }))
    return this.page(id, identity.actor)
  }
  private command(identity: CommandIdentity, input: unknown, work: () => string | ChatReceipt): ChatReceipt {
    validateMessageKey(identity)
    const key = commands(identity.actor, identity.idempotency_key), hash = digest(input), previous = this.store.get(key)
    if (previous) {
      checkReplay(previous.hash, hash)
      return previous
    }
    const result = work(), receipt = typeof result === 'string' ? { id: result } : result
    this.store.set(key, { hash, ...receipt }); return receipt
  }
  start(input: StartConversation, identity: CommandIdentity): ConversationPage {
    const request = startSchema.parse(input)
    const receipt = this.store.atomic(() => this.command(identity, { start: request }, () => {
      if (request.project_id) {
        const project = this.store.cluster.projects.get(request.project_id)
        if (!project || project.deleted_at || project.owner !== identity.actor) throw new ClusterError(403, 'project_scope', '项目不存在、已删除或无权使用。')
      }
      const at = new Date().toISOString(), chat: Conversation = { id: randomUUID(), owner: identity.actor, title: request.text.slice(0, 80),
        project_id: request.project_id, created_at: at, updated_at: at, next_seq: 0 }
      this.store.set(chats(chat.id), chat)
      if (request.mode === 'plan') this.plan(chat.id, { text: request.text, attachment_ids: request.attachment_ids, permission_mode: request.permission_mode, network_access: request.network_access },
        { ...identity, idempotency_key: 'chat-start-plan:' + digest(identity.idempotency_key) })
      else return { id: chat.id, sent_message_id: this.add(chat, request) }
      return chat.id
    }))
    return { ...this.page(receipt.id, identity.actor), sent_message_id: receipt.sent_message_id }
  }
  /** Host command only: creating a chat does not enqueue a model request. */
  create(input: { title?: string; project_id?: string }, identity: CommandIdentity): ConversationPage {
    const request = z.object({ title: z.string().trim().min(1).max(80).optional(), project_id: z.string().min(1).optional() }).strict().parse(input)
    const { id } = this.store.atomic(() => this.command(identity, { create: request }, () => {
      if (request.project_id) {
        const project = this.store.cluster.projects.get(request.project_id)
        if (!project || project.deleted_at || project.owner !== identity.actor) throw new ClusterError(403, 'project_scope', '项目不存在、已删除或无权使用。')
      }
      const at = new Date().toISOString(), chat: Conversation = { id: randomUUID(), owner: identity.actor, title: request.title ?? '新对话',
        project_id: request.project_id, custom_title: !!request.title, created_at: at, updated_at: at, next_seq: 0 }
      this.store.set(chats(chat.id), chat)
      return chat.id
    }))
    return this.page(id, identity.actor)
  }
  rename(id: string, input: unknown, identity: CommandIdentity): Conversation {
    const request = z.object({ title: z.string().trim().min(1).max(80) }).strict().parse(input)
    this.store.atomic(() => this.command(identity, { rename: id, request }, () => {
      const chat = this.get(id, identity.actor)
      if (!this.saved(id) || chat.task_id || chat.history_task_id) throw new ClusterError(409, 'task_conversation', '仅支持重命名独立普通对话。')
      this.store.set(chats(id), { ...chat, custom_title: true, title: request.title })
      cancelTitle(this.store, chats(id))
      return id
    }))
    return this.get(id, identity.actor)
  }
  send(id: string, input: ChatInput, identity: CommandIdentity): ConversationPage {
    const request = messageSchema.parse(input)
    const receipt = this.store.atomic(() => this.command(identity, { send: id, request }, () => {
      const chat = this.get(id, identity.actor)
      if (chat.task_id) throw new ClusterError(409, 'task_conversation', '请通过当前任务的群聊发送消息。')
      return { id, sent_message_id: this.add(chat, request) }
    }))
    return { ...this.page(id, identity.actor), sent_message_id: receipt.sent_message_id }
  }
  private canSteer(message: ConversationMessage, running: ConversationMessage) {
    return (message.network_access ?? true) === (running.network_access ?? true)
      && (message.permission_mode ?? 'ask') === (running.permission_mode ?? 'ask')
  }
  private add(chat: Conversation, input: ChatInput) {
    this.store.cluster.attachments.selected(input.reference_attachment_ids ?? [], chat.id, chat.owner)
    this.store.cluster.attachments.bind(input.attachment_ids ?? [], chat.id, chat.owner)
    const message: ConversationMessage = { id: randomUUID(), seq: ++chat.next_seq, conversation_id: chat.id, text: input.text,
      attachment_ids: input.attachment_ids ?? [], created_at: new Date().toISOString(), state: 'queued' }
    message.reference_attachment_ids = input.reference_attachment_ids
    message.delivery = input.delivery ?? 'auto'
    const target = taskSteering(this.store).view(chat.id, chat.owner, true).targets.find(target => target.available && target.agent_id === 'orchestrator')
    if (target?.delivery === 'next_turn') message.delivery_hint = 'next_turn'
    const projectMode = chat.project_id ? this.store.cluster.projects.get(chat.project_id)?.permission_mode : undefined
    message.permission_mode = projectMode ?? input.permission_mode ?? this.defaultPermission?.() ?? 'ask'
    if (input.network_access !== undefined) message.network_access = input.network_access
    chat.updated_at = message.created_at
    try { claimTitle(this.store, chat, message) } catch { /* Auxiliary failures never block enqueue. */ }
    this.store.set(chats(chat.id), chat); this.saveMessage(message)
    this.effects.enqueue('conversation_message', message.id, { conversationId: chat.id, messageId: message.id })
    const rows = this.rows(chat.id), current = rows.find(row => row.state === 'running')
    const earlierQueued = rows.some(row => row.seq < message.seq && ['queued', 'steering'].includes(row.state))
    if (target && (!current || this.canSteer(message, current)) && shouldSteer(message.delivery, target, earlierQueued)) {
      message.steered_into = current?.id
      this.saveMessage(message)
      this.store.afterCommit(() => { void this.steer(chat.id, message.id, { target_id: target.id },
        { actor: chat.owner, idempotency_key: 'auto-steer:' + message.id }).catch(() => {}) })
    }
    return message.id
  }
  /** Starting a plan is the only chat action that creates a formal task. */
  plan(id: string, input: ConversationTaskInput, identity: CommandIdentity): ConversationPage {
    const request = taskSchema.parse(input)
    this.store.atomic(() => this.command(identity, { plan: id, request }, () => {
      const chat = this.get(id, identity.actor)
      if (request.source_message_id) {
        const source = this.latestInvitation(chat, request.source_message_id)
        if (!source.team_requested) throw new ClusterError(409, 'invitation_expired', '此协作请求已过期。')
        chat.task_source_message_id = source.id
        request.text = source.text
        request.network_access = request.network_access === false ? false : source.network_access
        // A projectless invitation cannot grant its draft permissions to the newly selected project.
        request.permission_mode = chat.project_id ? source.permission_mode : undefined
        request.reference_attachment_ids = [...new Set([...(source.reference_attachment_ids ?? []), ...source.attachment_ids])]
      }
      if (chat.task_id || this.rows(id).some(message => ['queued', 'running', 'steering'].includes(message.state)))
        throw new ClusterError(409, 'conversation_busy', '请等待当前回复结束，再开启计划。')
      if (request.project_id && chat.project_id && request.project_id !== chat.project_id) throw new ClusterError(403, 'project_scope', '不能切换已有对话的项目归属。')
      chat.project_id ??= request.project_id
      if (!chat.project_id) throw new ClusterError(400, 'project_required', '开启计划前请选择所属项目。')
      this.store.cluster.attachments.selected(request.reference_attachment_ids ?? [], chat.id, chat.owner)
      this.store.cluster.attachments.bind(request.attachment_ids ?? [], chat.id, chat.owner)
      request.network_access ??= this.latestNetwork(chat)
      const context = this.context(chat, undefined, undefined, request.source_message_id).filter(row => !('meeting_id' in row && row.meeting_id))
      const goalIndex = context.findIndex(row => 'message_id' in row && row.message_id === request.source_message_id)
      const source = goalIndex < 0 ? undefined : { message_id: request.source_message_id, index: goalIndex }
      const messages = context.map(row => {
        if (!('message_id' in row)) return row
        const { message_id, ...original } = row
        return original
      })
      const result = this.engine.submitTaskGoal({ goal: request.text, mode: 'plan', project_id: chat.project_id, permission_mode: request.permission_mode, network_access: request.network_access },
        { ...identity, idempotency_key: 'chat-plan:' + digest(identity.idempotency_key) }, this.defaultPermission?.())
      const taskId = result.task.id
      appendMemory(this.store.memory, { task_group_id: taskId, scope: MASTER_MEMORY_SCOPE, key: 'source-conversation', kind: 'conversation.context',
        actor: chat.owner, trust: 'context', content: JSON.stringify({ conversation_id: id, goal_source: source, messages }), at: new Date().toISOString(), source_ids: [] })
      const planningInputs: string[] = []
      if (chat.history_task_id) {
        for (const entry of this.store.memory.entries.list(chat.history_task_id, undefined, 0, Number.MAX_SAFE_INTEGER).filter(entry => !entry.scope && !entry.superseded_by && !entry.key.startsWith('chat-') && (entry.kind.startsWith('user.') || entry.kind === 'agent.reply')))
          appendMemory(this.store.memory, { ...entry, task_group_id: taskId, key: 'source-chat:' + entry.seq, source_ids: [] })
        // Legacy task records keep their original attachment bindings.
        for (const file of this.store.cluster.attachments.list(chat.id, chat.owner)) {
          const copyId = randomUUID()
          this.store.db.prepare(`INSERT INTO cluster_attachment (id,owner,group_id,value,data,text,pages,upload_key)
            SELECT ?,owner,?,json_set(value,'$.id',?),data,text,pages,NULL FROM cluster_attachment WHERE id=? AND owner=?`)
            .run(copyId, taskId, copyId, file.id, chat.owner)
          if ([...request.attachment_ids ?? [], ...request.reference_attachment_ids ?? []].includes(file.id)) planningInputs.push(copyId)
        }
      } else {
        this.store.db.prepare('UPDATE cluster_attachment SET group_id=? WHERE group_id=? AND owner=?').run(taskId, chat.id, chat.owner)
        planningInputs.push(...new Set([...request.reference_attachment_ids ?? [], ...request.attachment_ids ?? []]))
      }
      const task = this.store.cluster.groups.get(taskId)!
      task.planning!.attachment_ids = planningInputs; this.store.cluster.groups.save(task)
      chat.task_id = taskId; chat.updated_at = new Date().toISOString(); this.store.set(chats(id), chat)
      cancelTitle(this.store, chats(id))
      this.store.delete('cluster-memory-candidate:' + id)
      return id
    }))
    return this.page(id, identity.actor)
  }
  latestNetwork(chat: Conversation) {
    return this.rows(chat.id).findLast(row => !row.meeting_id && !['withdrawn', 'cancelled', 'unknown'].includes(row.state))?.network_access
  }
  latestInvitation(chat: Conversation, id: string) {
    const row = this.rows(chat.id).find(row => row.id === id && row.seq === chat.next_seq && row.state === 'replied')
    if (!row || chat.task_id) throw new ClusterError(409, 'invitation_expired', '原对话已变化，请重新核对邀请。')
    return row
  }
  meetingSource(chat: Conversation) {
    const rows = this.rows(chat.id)
    if (rows.some(row => ['queued', 'running', 'steering'].includes(row.state) ||
      row.state === 'unknown' && row.steering?.state !== 'unknown' || row.state === 'steered' && row.steering?.state === 'queued'))
      throw new ClusterError(409, 'conversation_busy', '原对话仍有未决消息，请先核对。')
    // A late display title is unrelated to the approved source, unlike a user edit.
    const source = chat.auxiliary_title && !chat.custom_title ? { ...chat, title: '' } : chat
    const excluded = rows.filter(row => row.state === 'unknown')
    const confirmed = new Set(rows.filter(row => row.state === 'replied' || row.steering?.state === 'delivered')
      .flatMap(row => [...row.attachment_ids ?? [], ...row.reference_attachment_ids ?? []]))
    return { revision: digest([source, rows.map(row => [row.id, row.revision, row.state, row.superseded_by, row.text,
      row.steering?.state, row.attachment_ids, row.reference_attachment_ids])]),
      excluded_inputs: excluded.map(row => row.seq), excluded_files: excluded.flatMap(row => row.attachment_ids ?? []).filter(id => !confirmed.has(id)),
      users: this.context(chat).filter(row => row.role === 'user').map(row => row.text) }
  }
  bindApprovedMeeting(chat: Conversation, taskId: string, userReferences: ReadonlySet<string>) {
    if (chat.task_id) throw new ClusterError(409, 'conversation_busy', '原对话已启动其他任务。')
    const excluded_files = this.meetingSource(chat).excluded_files.filter(id => !userReferences.has(id))
    if (chat.history_task_id) {
      for (const file of this.store.cluster.attachments.list(chat.id, chat.owner)) {
        if (excluded_files.includes(file.id)) continue
        const id = randomUUID()
        this.store.db.prepare(`INSERT INTO cluster_attachment (id,owner,group_id,value,data,text,pages,upload_key)
          SELECT ?,owner,?,json_set(value,'$.id',?),data,text,pages,NULL FROM cluster_attachment WHERE id=? AND owner=?`)
          .run(id, taskId, id, file.id, chat.owner)
      }
    } else this.store.db.prepare('UPDATE cluster_attachment SET group_id=? WHERE group_id=? AND owner=? AND id NOT IN (SELECT value FROM json_each(?))')
      .run(taskId, chat.id, chat.owner, JSON.stringify(excluded_files))
    this.store.set(chats(chat.id), { ...chat, task_id: taskId, updated_at: new Date().toISOString() })
    cancelTitle(this.store, chats(chat.id))
    this.store.delete('cluster-memory-candidate:' + chat.id)
  }
  meetingContext(chat: Conversation, excludeMeeting?: string) {
    return this.context(chat).filter(row => !('meeting_id' in row) || row.meeting_id !== excludeMeeting)
      .slice(-16).map(row => ({ role: row.role, text: row.text.slice(0, 3000),
        ...('meeting_id' in row && 'conclusion_version' in row ? { meeting_id: row.meeting_id, conclusion_version: row.conclusion_version } : {}) }))
  }
  addMeetingNote(chat: Conversation, meetingId: string, text: string, version: number) {
    for (const row of this.rows(chat.id)) {
      if (row.meeting_id === meetingId && !row.superseded_by)
        this.saveMessage({ ...row, superseded_by: version })
    }
    const at = new Date().toISOString()
    this.saveMessage({ id: randomUUID(), seq: ++chat.next_seq, conversation_id: chat.id, meeting_id: meetingId, conclusion_version: version, text,
      attachment_ids: [], state: 'replied', created_at: at, replied_at: at })
    chat.updated_at = at
    this.store.set(chats(chat.id), chat)
  }
  private context(chat: Conversation, before = Number.MAX_SAFE_INTEGER, receipts?: { runtime: RuntimeId; origins: (string | undefined)[] }, goalMessage?: string) {
    const legacy = chat.history_task_id ? this.store.memory.entries.list(chat.history_task_id, undefined, 0, Number.MAX_SAFE_INTEGER).filter(entry => !entry.scope && !entry.superseded_by && !entry.key.startsWith('chat-') && (entry.kind.startsWith('user.') || entry.kind === 'agent.reply'))
      .map(entry => ({ role: entry.kind.startsWith('user.') ? 'user' : 'assistant', text: entry.content })) : []
    if (receipts) receipts.origins.length = legacy.length
    return [...legacy, ...this.rows(chat.id).filter(message => !message.superseded_by && message.seq < before && !['withdrawn', 'unknown', 'steering'].includes(message.state)
      && (message.state !== 'steered' || message.steering?.state === 'delivered')).flatMap(message => {
      const reply = message.reply_origin, steer = message.steering
      const thread = receipts && message.state === 'replied' && reply?.native_history?.runtime === receipts.runtime ? reply.thread_id : undefined
      receipts?.origins.push(message.state === 'steered' && steer?.state === 'delivered' && steer.target.runtime === receipts.runtime
        && steer.text === message.text ? steer.target.thread_id : thread)
      const intermediate = (message.assistant_message_ids ?? []).flatMap(id => {
        const output = this.store.get<import('./assistant-messages.ts').AssistantMessage>(`assistant-message:${chat.id}:${id}`)
        if (output?.state !== 'completed') return []
        receipts?.origins.push(output.native_history?.runtime === receipts.runtime ? output.thread_id : undefined)
        return [{ role: 'assistant', text: output.text }]
      })
      const final = message.reply && !message.team_requested ? [{ role: 'assistant', text: message.reply,
        blocks: message.blocks?.map(block => block.inline && (block.type === 'html' || block.type === 'file')
          ? { type: block.type, artifact_id: block.artifact_id, error: block.error } : block) }]
        : message.state === 'failed' ? [{ role: 'system', status: 'failed', delivered_to_user: false, text: `该轮调用失败，最终答复未送达用户（原因：${message.error ?? '调用失败'}）。即使原生会话历史中存在该轮草稿或回复，用户也从未看到该内容。` }]
        : message.state === 'cancelled' ? [{ role: 'system', status: 'cancelled', delivered_to_user: false, text: '该轮调用已取消，最终答复未送达用户。' }]
        : []
      if (final.length) receipts?.origins.push(thread)
      return [
        { role: message.meeting_id ? 'assistant' : 'user', text: message.text, ...(message.id === goalMessage ? { message_id: goalMessage } : {}),
          ...(message.meeting_id ? { meeting_id: message.meeting_id, conclusion_version: message.conclusion_version ?? 1 } : {}) },
        ...intermediate, ...final,
      ]
    })]
  }
  private undeliveredTurns(chat: Conversation, before: number) {
    const prior = this.rows(chat.id).filter(message => message.seq < before)
    const lastReplied = prior.findLastIndex(message => message.state === 'replied')
    return prior.slice(lastReplied + 1)
      .filter(message => (message.state === 'failed' || message.state === 'cancelled') && !message.reply)
      .map(message => ({
        seq: message.seq,
        user_text: message.text,
        state: message.state,
        ...(message.error ? { error: message.error } : {}),
        delivered_to_user: false,
        note: message.state === 'failed'
          ? '该轮在宿主侧执行失败，最终答复未送达用户；即使原生会话历史中存在该轮输出，用户也从未看到，不能假定用户已收到该答复。'
          : '该轮在宿主侧已取消，最终答复未送达用户。',
      }))
  }
  recover() {
    this.consultations?.recover()
    this.tools.recover()
    for (const key of this.store.keys(messages)) {
      const message = this.store.get(key)!
      const recovered = this.coordinator.recover(message)
      if (recovered !== message) {
        this.saveMessage(recovered)
        if (recovered.state === 'queued') this.effects.enqueue('conversation_message', message.id, { conversationId: message.conversation_id, messageId: message.id })
        else this.effects.cancel('conversation_message', message.id)
      } else if (message.state === 'running') {
        delete message.waiting_consultations
        message.state = 'failed'; message.failed_at = new Date().toISOString(); message.error = '上次回复因服务退出而中断，原消息保留；可发送新消息继续。'
        this.saveMessage(message); this.effects.cancel('conversation_message', message.id)
      } else if (message.state === 'queued') this.effects.enqueue('conversation_message', message.id, { conversationId: message.conversation_id, messageId: message.id })
    }
  }
  stop(id: string, identity: CommandIdentity) {
    this.store.atomic(() => this.command(identity, { stop: id }, () => {
      this.get(id, identity.actor)
      for (const message of this.rows(id)) if (['queued', 'running', 'steering'].includes(message.state)
        || message.state === 'steered' && message.steering?.state === 'queued') {
        delete message.waiting_consultations
        message.state = 'cancelled'; this.saveMessage(message); this.effects.cancel('conversation_message', message.id)
      }
      return id
    }))
    this.consultations?.cancelConversation(id)
  }
  resourceReady(id: string, messageId: string, runtime: RuntimeId) {
    const chat = this.saved(id), key = messages(id, messageId), input = this.store.get(key)
    const valid = () => {
      const message = this.store.get(key)
      return !!message && (message.state === 'queued' || message.state === 'running' && message.waiting_consultations === true)
    }
    if (!chat || !input || !valid()) return true
    return this.tools.ready(id, messageId, chat.owner, chat.project_id, input.permission_mode ?? this.defaultPermission?.(),
      input.network_access ?? true, runtime, valid, input.state === 'queued' ? () => this.withdraw(id, messageId, chat.owner) : undefined)
  }
  async run(id: string, messageId: string, reasoner: (runtime: RuntimeId) => Reasoner, settings: ClusterSettings, signal: AbortSignal, projectMemory?: ProjectMemory) {
    const key = messages(id, messageId), message = this.store.get(key)
    const resuming = message?.state === 'running' && message.waiting_consultations === true
    if (!message || (message.state !== 'queued' && !resuming)) return
    message.state = 'running'
    delete message.waiting_consultations
    this.saveMessage(message)
    let finishFiles: (() => FileChangeSummary | undefined) | undefined
    let progress: ReturnType<ChatTools['progress']> | undefined
    let yielded = false
    try {
      const chat = this.get(id, this.saved(id)!.owner), current = settings.agents().find(agent => agent.id === 'orchestrator')!
      const master = settings.resolveAgentSkills(current)
      const reasoning = () => ({ ...settings.reasoning({ ...master, skill_ids: [] }), agent: master })
      const translation = progressTranslation(this.store, settings, {
        kind: 'conversation', owner: chat.owner, project_id: chat.project_id, scope: id,
        agent_id: master.id, runtime: master.runtime, signal, valid: () => {
          const current = this.store.get(key)
          return !!current && current.state !== 'cancelled'
        },
      })
      progress = this.tools.progress(id, message.id, master, signal, settings.providerSecrets(), translation)
      const origins: (string | undefined)[] = []
      const context = this.context(chat, message.seq, { runtime: master.runtime, origins })
      const undelivered = this.undeliveredTurns(chat, message.seq)
      const networkAccess = message.network_access ?? true
      const permission = message.permission_mode ?? this.defaultPermission?.()
      const openSession = (develop = false, inputPaths?: string[]) => this.tools.session(id, message.id, chat.owner, chat.project_id, permission, signal,
        { network_access: networkAccess, runtime: master.runtime, develop, inputPaths })
      let native = await openSession()
      finishFiles = native.finish_files
      bindProjectCompatibility(this.store, chat, native, reasoning(), signal, settings.providerSecrets())
      const window = isApiRuntime(master.runtime) ? chatWindow(context) : undefined
      const history = new ProjectHistory(this.store, projectMemory), historyResults: { request: unknown; result: unknown }[] = []
      const skillResults: { request: unknown; result: unknown }[] = []
      const consultationNotices: { error: string; message: string }[] = []
      const project = chat.project_id ? this.store.cluster.projects.get(chat.project_id) : undefined
      const projectEnabled = !!chat.project_id && !project?.deleted_at
      const enabled = hasProjectHistory(this.store, chat)
      const team = (!chat.project_id || projectEnabled) && !message.qq ? executionTeam(settings, false) : []
      const consultEnabled = !!this.consultations && team.length > 0
      const plannerAgent = settings.read().agents.find(agent => agent.id === 'planner')
      const plannerAvailable = !!this.meetings && !message.qq && !!plannerAgent?.enabled && (!chat.project_id || projectEnabled)
      const canDevelop = native.read_only && this.tools.canDevelop(chat.project_id, master.runtime, networkAccess) &&
        !(isApiRuntime(master.runtime) && noFunctionModel(reasoning()))
      let agyImages: AgyNativeImageCapture | undefined
      const chatOutput = chatOutputSchema(master.runtime)
      const delegated = message.title_mode === 'auxiliary'
      const replyOnly = chatOutput.omit({ title: true })
      const chatSchema = (working: boolean) => markHostEnvelope({ type: 'object', additionalProperties: false, properties: { response: { anyOf: [
        z.toJSONSchema(delegated ? replyOnly : chatOutput),
        ...(!working && canDevelop ? [z.toJSONSchema(WorkspaceRequest)] : []),
        ...(!working && git ? [z.toJSONSchema(git.schema)] : []),
        ...(!working && team.length ? [z.toJSONSchema(TeamRequest)] : []),
        ...(consultEnabled ? [z.toJSONSchema(ConsultAgentsActionSchema), z.toJSONSchema(WaitConsultationsActionSchema)] : []),
        ...(!working && plannerAvailable ? [z.toJSONSchema(InvitePlannerActionSchema)] : []),
        ...(window ? [z.toJSONSchema(ReadChatHistory)] : []),
        ...(enabled ? HistoryQuerySchema.options.map(option => z.toJSONSchema(option)) : [z.toJSONSchema(currentReadSchema(id)), z.toJSONSchema(currentIndexSchema(id))]),
        ...SkillActionSchema.options.map(option => z.toJSONSchema(option)),
      ] } }, required: ['response'] })
      const adapter = attachmentReasoner(this.store, id, chat.owner, message.id, persistentReasoner(this.store, id + ':master', reasoner(master.runtime)))
      const inputs = this.store.cluster.attachments.selected([...new Set([...(message.reference_attachment_ids ?? []), ...message.attachment_ids])], id, chat.owner)
      const plain = textAvailable(adapter, reasoning(), native, true)
      let intent: z.infer<typeof TeamRequest> | z.infer<typeof InvitePlannerActionSchema> | z.infer<typeof WorkspaceRequest> | undefined
      const valid = () => {
        const fresh = this.saved(id)
        if (signal.aborted || this.store.get(key)?.state !== 'running' || !fresh || fresh.owner !== chat.owner || fresh.task_id || fresh.project_id !== chat.project_id)
          throw new ClusterError(409, 'stale_chat', '对话已变化，未执行。')
      }
      const git = !message.qq ? masterGit(this.store, native, { ...chat, permission_mode: permission },
        message.id, master.runtime, signal, this.tools.bindGit(id, message.id, chat.owner, signal), () => {
          valid()
          if (native.direct_workspace || intent || this.saved(id)?.next_seq !== chat.next_seq)
            throw new ClusterError(409, 'stale_chat', '对话已进入下一阶段，Git 操作未继续。')
        }) : undefined
      const gitResults: Record<string, unknown>[] = []
      const handle = async (value: unknown, fromTool: boolean): Promise<Record<string, unknown> | undefined> => {
        valid()
        const consult = consultEnabled && ConsultAgentsActionSchema.safeParse(value)
        const wait = consultEnabled && WaitConsultationsActionSchema.safeParse(value)
        if (consult && consult.success || wait && wait.success) {
          if (consult && consult.success) {
            const outcome = this.consultations!.dispatch(chat, message, consult.data.requests, {
              settings, network_access: networkAccess, allowedAttachments: inputs.map(file => file.id), note: consult.data.note,
            })
            if (outcome.rejected) {
              consultationNotices.push(outcome.rejected)
              return { state: 'failed', ...outcome.rejected }
            }
            if (consult.data.mode === 'continue') return { state: 'accepted', consultations: outcome.dispatched.map(item => item.id) }
          } else if (wait && wait.success && wait.data.master_notes) this.consultations!.saveNotes(id, message.id, wait.data.master_notes)
          if (!fromTool && !native.direct_workspace) {
            this.store.atomic(() => {
              const fresh = this.store.get(key)
              if (fresh?.state === 'running' && this.consultations!.hasActive(id, message.id)) {
                fresh.waiting_consultations = true
                this.saveMessage(fresh)
                yielded = true
              }
            })
            return { state: 'accepted' }
          }
          this.effects.kick()
          while (this.consultations!.hasActive(id, message.id)) { await delay(100, undefined, { signal }); valid() }
          return { state: 'completed', consultations: this.consultations!.summaryForModel(id, message.id) }
        }
        const skill = SkillActionSchema.safeParse(value)
        if (skill.success) {
          if (skillResults.length >= MAX_SKILL_ACTIONS) throw new ClusterError(400, 'skill_action_limit', '总控 Skill 操作超过上限。')
          const { action, ...body } = skill.data
          let result: unknown
          try {
            const identity = { actor: chat.owner, idempotency_key: 'chat-skill:' + message.id + ':' + digest(skill.data) }
            result = action === 'install_skill' ? settings.installSkill(body, identity)
              : settings.uninstallSkill((body as { id: string }).id, { expected_version: body.expected_version }, identity)
          } catch (error) { result = { error: error instanceof Error ? error.message : 'Skill 操作失败。' } }
          const entry = { request: skill.data, result }
          this.store.set('master-chat-history:' + id + ':' + messageId + ':skill:' + skillResults.length, entry)
          skillResults.push(entry)
          return { result }
        }
        const archived = window && ReadChatHistory.safeParse(value)
        const request = HistoryQuerySchema.safeParse(value)
        if (!(archived && archived.success) && !request.success) return
        if (historyResults.length >= 8) throw new Error('总控历史查询超过上限，请缩小查询范围。')
        let entry: { request: unknown; result: unknown }
        if (window && archived?.success) entry = { request: archived.data, result: window.read(archived.data) }
        else if (request.success && (enabled || request.data.action !== 'search_history' && request.data.task_id === id)) {
          let result: unknown
          try { result = history.query(id, chat.owner, request.data) } catch { result = { error: 'history_scope', message: '读取被拒绝，请缩小范围。' } }
          entry = { request: request.data, result }
        } else return
        if (JSON.stringify([...historyResults, entry]).length > 48000) throw new Error('总控历史查询超出上下文容量。')
        if (!archived?.success) this.store.set('master-chat-history:' + id + ':' + messageId + ':' + historyResults.length, entry)
        historyResults.push(entry)
        return entry
      }
      const invoke = async (value: unknown) => (await handle(value, true)) ?? { state: 'failed', reason: '当前范围不可用。' }
      let nativeReply: string | undefined
      // Access to the chat archive does not authorize passing older originals to another participant.
      const invitationError = (request: z.infer<typeof InvitePlannerActionSchema>) =>
        request.attachment_ids?.some(id => !inputs.some(file => file.id === id)) ? '附件不属于本轮。请在本轮引用需要转交的原件。' : undefined
      const invite = (project_id: string, request: z.infer<typeof InvitePlannerActionSchema>) =>
        this.meetings!.inviteFromMaster({
          project_id, conversation_id: id, topic: request.topic, focus: request.focus,
          attachment_ids: request.attachment_ids ?? inputs.map(file => file.id), permission_mode: message.permission_mode,
          network_access: networkAccess, budget: request.budget,
        }, { actor: chat.owner, idempotency_key: 'invite-planner:' + message.id })
      const propose = (value: unknown) => {
        valid()
        const action = z.union([TeamRequest, InvitePlannerActionSchema, WorkspaceRequest]).parse(value)
        // Later messages already queued at admission keep their own turn. A change
        // during inspection must be reconciled before granting write access.
        const expected = action.action === REQUEST_WORKSPACE ? chat.next_seq : message.seq
        if (intent || this.saved(id)?.next_seq !== expected) return { state: 'failed', reason: '本轮已有申请或用户已补充要求。' }
        if (action.action === REQUEST_WORKSPACE) {
          if (!canDevelop || native.direct_workspace) return { state: 'failed', reason: '当前不能申请开发工作区。' }
          intent = action
          return { state: 'submitted', message: '本次调用仍只读。请结束本次调查，宿主将核对授权后在原项目目录中开始开发。' }
        }
        const reason = action.action === 'invite_planner' && invitationError(action)
        if (reason) return { state: 'failed', reason }
        if (action.action === 'invite_planner' && chat.project_id) {
          const projectId = chat.project_id
          // Save the link with the invitation, even if the caller disconnects before speaking.
          const invited = this.store.atomic(() => {
            const resolved = invite(projectId, action)
            this.saveMessage({ ...message, state: 'running', invited_meeting_id: resolved.meeting.id, invited_meeting_topic: action.topic })
            return resolved
          })
          message.invited_meeting_id = invited.meeting.id
          message.invited_meeting_topic = action.topic
          intent = action
          return { state: 'accepted', meeting_id: invited.meeting.id, meeting_state: invited.meeting.state, reused: invited.reused }
        }
        intent = action
        return { state: 'submitted', requires_project: !chat.project_id, message: '仅收到申请，回复后宿主核对项目并处理，尚未派工或完成讨论。' }
      }
      // Derive callable names from the registered tools. Claude exposes them in its MCP namespace.
      const toolName = (tool?: Tool) => tool && exposedName(master.runtime, tool)
      const wait = plain && consultEnabled ? actionTool(WaitConsultationsActionSchema, '等待本轮只读答复，不能代替独立验收。', invoke) : undefined
      const consult = wait && actionTool(ConsultAgentsActionSchema, `邀请只读成员。wait 等待结果，continue 后续用 ${toolName(wait)} 收集。`, invoke)
      const request = plain && team.length ? actionTool(TeamRequest, '申请正式规划，执行仍需用户确认。', propose) : undefined
      const workspace = plain && canDevelop ? actionTool(WorkspaceRequest, '仅本人受命修改、构建或测试时申请直接修改项目原目录。只读与团队协调无需申请。', propose) : undefined
      const discussion = plain && plannerAvailable ? actionTool(InvitePlannerActionSchema, '申请规划讨论，不授权执行。', propose) : undefined
      const archive = plain && window ? actionTool(ReadChatHistory, '按索引查询当前聊天原文。', invoke) : undefined
      const tools: Tool[] = plain ? [
        ...(enabled ? HistoryQuerySchema.options : [currentReadSchema(id), currentIndexSchema(id)])
          .map(item => actionTool(item, '读取授权历史记录，最多 8 次。', invoke)),
        ...archive ? [archive] : [],
        ...skillTools(master.runtime, settings, valid, invoke),
        ...[consult, wait].filter((item): item is Tool => !!item),
      ] : []
      const phase = (current: typeof native) => {
        // Keep this turn's generated images through the following direct editing phase.
        const capture = current.agy_chat_images ? (agyImages ??= new AgyNativeImageCapture()) : undefined
        const bound = capture ? { ...current, event: (type: string, data: Record<string, unknown>, thread?: string) => {
          current.event(type, data, thread)
          capture.event(type, data, thread)
        } } : current
        const available = current.direct_workspace ? tools : [...tools, ...[workspace, request, discussion, git?.tool].filter((item): item is Tool => !!item)]
        return { session: plain ? withTools(bound, signal, available) : bound, schema: plain ? TEXT_OUTPUT : chatSchema(!!current.direct_workspace) }
      }
      let { session, schema } = phase(native)
      let result
      for (let loop = 0; ; loop++) {
        if (loop >= 24) throw new Error('总控本轮动作交互次数达到上限，已停止循环。')
        const existingConsultations = this.consultations ? this.consultations.summaryForModel(id, message.id) : []
        const activeConsults = existingConsultations.filter(item => item.state === 'queued' || item.state === 'running').length
        const totalConsults = existingConsultations.filter(item => item.state !== 'cancelled').length
        const masterNotes = this.consultations?.readNotes(id, message.id)
        const capabilities = {
          consult_agents: consultEnabled ? {
            available: true, tool_name: toolName(consult), read_only: true, max_parallel: MAX_PARALLEL_CONSULTATIONS, max_total: MAX_TOTAL_CONSULTATIONS,
            active_count: activeConsults, remaining_calls: Math.max(0, MAX_TOTAL_CONSULTATIONS - totalConsults),
            project_files_available: !!project?.working_directory, network_access: networkAccess,
          } : { available: false },
          request_workspace: canDevelop && !native.direct_workspace ? { available: true, tool_name: toolName(workspace) ?? REQUEST_WORKSPACE } : { available: false },
          invite_planner: !native.direct_workspace && plannerAvailable ? { available: true, tool_name: toolName(discussion), project_bound: !!chat.project_id, requires_project: !chat.project_id } : { available: false },
          request_team: !native.direct_workspace && team.length ? { available: true, tool_name: toolName(request), project_bound: !!chat.project_id, requires_project: !chat.project_id, requires_user_approval: true } : { available: false },
        }
        result = await this.tools.execute(messageId, () => taskSteering(this.store).run(id, { agent_id: master.id, label: master.name + ' · 回复', runtime: master.runtime }, () => {
          if (signal.aborted || this.store.get(key)?.state !== 'running') throw new Error('原对话轮次已结束。')
        }, adapter, ['orchestrator', JSON.stringify({ purpose: 'chat', mode: 'chat', goal: message.text,
        conversation: window?.recent ?? context,
        ...(window ? { conversation_archive: { ...window.archive, instruction: window.instruction(toolName(archive)) } } : {}),
        ...(undelivered.length ? window
          ? { undelivered_turns: undelivered.slice(-3).map(({ user_text, ...row }) => ({ ...row, user_excerpt: user_text.slice(0, 256) })),
              undelivered_count: undelivered.length }
          : { undelivered_turns: undelivered } : {}),
        project: project?.name,
        project_memory: projectEnabled ? projectMemory?.context(chat) : undefined,
        ...!plain && { skill_capability: skillCapability(settings), skill_results: skillResults },
        ...!native.direct_workspace && git?.capability(plain),
        ...gitResults.length && { project_git_results: gitResults },
        ...(enabled ? { history_capability: { max_queries: 8 } } : {}), current_memory_capability: { task_id: id, max_queries: 8 }, history_results: historyResults,
        working_directory: native.environment?.kind === 'docker' ? native.environment.directory : native.directory,
        network_access: networkAccess,
        ...(native.read_only ? { read_only: true } : {}),
        ...(team.length || plannerAvailable || canDevelop ? { collaboration_capabilities: capabilities } : {}),
        ...(native.direct_workspace && { workspace: '已进入项目原目录。仅执行用户授权的操作，改动立即生效。' }),
        ...(existingConsultations.length || consultationNotices.length ? { consultation_results: [...existingConsultations, ...consultationNotices] } : {}),
        ...(masterNotes ? { master_parallel_notes: masterNotes } : {}),
        ...(team.length ? { available_agents: team, delegation: '按 available_agents 中的成员职责与专长选人。' } : {}),
        instruction: masterChatInstructions(capabilities), reporting_instruction: RESULT_REPORTING_INSTRUCTIONS,
        }), schema, signal, { ...reasoning(), output_mode: plain ? 'text' : 'legacy', on_progress: progress!.push, ...(translation && { on_thought_boundary: progress!.boundary }),
          input_id: message.id, output_finalized_by_host: true, mode: 'agent', prompt_purpose: 'chat',
          context_protocol: plain ? CHAT_TEXT_PROTOCOL : hostRules(['current', CURRENT_MEMORY_PROTOCOL], enabled && ['history', HISTORY_PROTOCOL],
            ['skills', SKILL_PROTOCOL], ['visual', CHAT_VISUAL_PROTOCOL], consultEnabled && ['consult', CONSULTATION_PROTOCOL],
            plannerAvailable && ['planner', INVITE_PLANNER_PROTOCOL]),
          chat_origins: origins, attachments: inputs }, session]))
        if (signal.aborted || this.store.get(key)?.state !== 'running') return
        if (!plain && result.output && typeof result.output === 'object' && 'response' in result.output) result = { ...result, output: result.output.response }
        const workspaceRequest = WorkspaceRequest.safeParse(plain ? intent : result.output)
        if (workspaceRequest.success) {
          valid()
          if (!canDevelop || native.direct_workspace || this.saved(id)?.next_seq !== chat.next_seq)
            throw new Error('本段对话的开发申请已失效或重复，未再次启动。')
          if (plain && typeof result.output === 'string' && result.output.trim())
            progress!.push({ kind: 'native_message', plain_text: true, text: result.output, state: 'completed', truncated: false,
              thread_id: result.thread_id, message_id: 'workspace:' + result.turn_id, summary: '' })
          await this.tools.endInspection(id, messageId, native)
          valid()
          if (this.saved(id)?.next_seq !== chat.next_seq) throw new Error('本段对话已收到新输入，未启动开发。')
          intent = undefined
          native = await openSession(true, workspaceRequest.data.workspace_inputs)
          finishFiles = native.finish_files
          if (!native.direct_workspace || this.saved(id)?.next_seq !== chat.next_seq)
            throw new Error('本段对话的项目或输入已变化，未启动开发。')
          bindProjectCompatibility(this.store, chat, native, reasoning(), signal, settings.providerSecrets())
          ;({ session, schema } = phase(native))
          continue
        }
        if (plain) {
          nativeReply = speech.parse(result.output)
          if (intent) result = { ...result, output: intent }
          break
        }
        if (!native.direct_workspace && git?.schema.safeParse(result.output).success) {
          gitResults.push(await git.invoke(result.output, { id: result.turn_id, thread: result.thread_id }))
          continue
        }
        if (!await handle(result.output, false)) break
        if (yielded) {
          try { this.tools.assertComplete(messageId) }
          catch (error) { yielded = false; throw error }
          return
        }
      }
      if (signal.aborted || this.store.get(key)?.state !== 'running') return
      const requestTeam = team.length > 0 && TeamRequest.safeParse(stripLegacyTeamReason(result.output)).success
      const invitePlanner = plannerAvailable && InvitePlannerActionSchema.safeParse(result.output)
      if (native.direct_workspace && (requestTeam || invitePlanner && invitePlanner.success))
        throw new Error('本段对话已进入本地开发，未在同一次操作中转为团队任务。')
      const output = nativeReply !== undefined ? { title: chat.title, reply: nativeReply, blocks: undefined }
        : requestTeam ? undefined : invitePlanner && invitePlanner.success
        ? { title: chat.title, reply: invitePlanner.data.topic, blocks: undefined }
        : !chatOutput.safeParse(result.output).success
          ? { ...replyOnly.parse(result.output), title: chat.title }
          : chatOutput.parse(result.output)
      this.tools.assertComplete(messageId)
      if (this.consultations?.hasActive(id, message.id)) {
        this.consultations.cancelMessage(id, message.id, '总控已完成本轮答复，未完成的临时协作已停止。')
      }
      this.store.atomic(() => {
        const files = finishFiles?.()
        if (files) message.file_changes_ref = bindFileChanges(this.store, id, chat.owner, 'chat:' + message.id, files)
        const visualScope = { id, owner: chat.owner, markdownResources: nativeReply !== undefined,
          ...native.environment?.kind === 'docker' ? {} : { directory: native.directory } }
        const prepared = !output ? undefined : agyImages
          ? agyImages.prepareBlocks(this.store, visualScope, output.blocks, output.reply)
          : { blocks: prepareVisuals(this.store, visualScope, output.blocks, output.reply), text: output.reply }
        message.blocks = prepared?.blocks
        message.reply_origin = outputOrigin(master.runtime, result)
        const current = this.get(id, chat.owner)
        // A later input takes precedence over the decision made for this turn.
        const currentTurnValid = current.next_seq === message.seq && !current.task_id
          && current.project_id === chat.project_id && (!current.project_id || !this.store.cluster.projects.get(current.project_id)?.deleted_at)
        let replyText = prepared?.text
        if (requestTeam) {
          if (!currentTurnValid) replyText = '对话或项目已变化，未发起协作。'
          else {
            message.team_requested = true
            if (!current.project_id && !plain) replyText = '请选择所属项目，再发起协作。'
          }
        } else if (invitePlanner && invitePlanner.success && !message.invited_meeting_id) {
          const reason = invitationError(invitePlanner.data)
          if (reason) throw new AttachmentError(reason)
          if (!currentTurnValid) {
            replyText = `已拟议讨论「${invitePlanner.data.topic}」，但对话或项目已变化，未发起会议。`
          } else if (!current.project_id) {
            message.planner_requested = { topic: invitePlanner.data.topic, focus: invitePlanner.data.focus }
            if (!plain) replyText = `建议与规划 Agent 讨论「${invitePlanner.data.topic}」。请先选择所属项目，再发起会议室讨论。`
          } else {
            const invited = invite(current.project_id, invitePlanner.data)
            message.invited_meeting_id = invited.meeting.id
            message.invited_meeting_topic = invitePlanner.data.topic
            const { title, state } = invited.meeting
            if (!invited.reused) {
              replyText = `已邀请规划 Agent 在会议室讨论「${title}」。你可以留在当前对话继续工作，或随时进入会议室旁观、插话与停止讨论。讨论结论会作为参考返回本对话，正式计划仍需你确认。`
            } else if (state === 'discussing') {
              replyText = `已关联正在进行的会议室讨论「${title}」。你可以在原对话继续交流，或随时进入会议室查看、插话与停止讨论。`
            } else if (state === 'paused' || state === 'waiting') {
              replyText = `已关联会议室「${title}」。请进入会议室${state === 'paused' ? '继续讨论' : '回复提问'}。`
            } else {
              replyText = `会议室「${title}」已有相同议题和关注点的讨论记录，可进入查看或补充要求。`
            }
          }
        }
        message.state = 'replied'; message.reply = replyText; message.replied_at = new Date().toISOString(); this.saveMessage(message)
        for (const row of this.rows(id)) {
          if (row.id === message.id || row.state !== 'steered') continue
          const outputInput = getOutputInput(this.store, id, row.id)
          const belongsToTurn = row.steered_into === message.id || row.steering?.parent_input_id === message.id || outputInput?.parent_input_id === message.id
          if (!belongsToTurn) continue
          const receiptState = row.steering?.state
          if (outputInput?.state === 'cancelled' || receiptState === 'queued' || receiptState === 'pending') continue
          if (outputInput?.state === 'unknown' || receiptState === 'unknown') {
            this.saveMessage({ ...row, state: 'unknown', error: row.steering?.message || '引导接收结果未知，无法确认是否已产生副作用，未自动重发。' })
            this.effects.cancel('conversation_message', row.id)
            continue
          }
          // Native steering can change the ongoing task without producing a separate answer.
          // Only an explicit rejection allows resending it as a new turn.
          const needsStandaloneReply = !row.qq && !row.steering?.target.plain_text && row.steering?.target.capabilities?.intermediate !== 'native'
          if (receiptState === 'rejected' || (needsStandaloneReply && outputInput?.state === 'ended_without_answer')) {
            this.saveMessage({ ...row, state: 'queued', steered_into: undefined, error: undefined })
            this.effects.enqueue('conversation_message', row.id, { conversationId: id, messageId: row.id })
          }
        }
        if (output && !delegated && (message.seq === 1 || message.title_mode === 'resume_master') && !current.custom_title) current.title = output.title
        current.updated_at = message.replied_at; this.store.set(chats(id), current)
        if (requestTeam && currentTurnValid && current.project_id) {
          // Link the same saved input used by the project picker. Task state owns progress, not a synthetic reply.
          this.plan(id, { text: message.text, source_message_id: message.id }, { actor: chat.owner, idempotency_key: 'team:' + message.id })
          closeOutputInput(this.store, id, message.id, 'answered')
        }
      })
    } catch (error) {
      if (signal.aborted || this.store.get(key)?.state !== 'running') return
      this.consultations?.cancelMessage(id, message.id, '原总控回复失败，未完成的临时协作已取消。')
      delete message.team_requested; delete message.waiting_consultations; delete message.planner_requested
      if (!this.store.get(key)?.invited_meeting_id) { delete message.invited_meeting_id; delete message.invited_meeting_topic }
      delete message.reply; delete message.replied_at; delete message.blocks; delete message.reply_origin
      message.state = 'failed'; message.failed_at = new Date().toISOString()
      message.error = error instanceof AttachmentError || error instanceof Error && /^(Codex|AGY|Claude|此 Claude|原生 AGY|原生结构化输出|原生调用超时|原生会话|模型 API|找不到 Codex|本段对话|所选运行时|总控本轮动作)/.test(error.message)
        ? error.message : '总控回复失败，请检查运行时、模型或网络配置。原消息已保存。'
      this.saveMessage(message)
    } finally {
      progress?.close()
      if (!yielded) {
        const files = finishFiles?.(), saved = this.store.get(key)
        if (files && saved && !saved.file_changes_ref && ['failed', 'cancelled'].includes(saved.state)) {
          const owner = this.saved(id)?.owner
          if (owner) {
            saved.file_changes_ref = bindFileChanges(this.store, id, owner, 'chat:' + messageId, files)
            this.saveMessage(saved)
          }
        }
      }
      this.tools.release(messageId)
    }
  }
}
