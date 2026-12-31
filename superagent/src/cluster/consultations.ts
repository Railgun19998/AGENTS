/** Durable, read-only temporary consultations owned by the host for ordinary master chats. */
import { randomUUID } from 'node:crypto'
import { speech, textAvailable, TEXT_OUTPUT, TEXT_PROTOCOL, tool, withTools } from './communication.ts'
import { z } from 'zod'
import { CONSULT_AGENTS, REQUEST_TEAM } from './tool-names.ts'
import type { Store } from '../app/store.ts'
import type { Effects } from '../app/effects.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { family } from '../kv.ts'
import { digest } from './engine.ts'
import { AttachmentIds } from './attachments.ts'
import { attachmentReasoner } from './attachment-context.ts'
import { persistentReasoner } from './runtime-session.ts'
import { ClusterSettings } from './configuration.ts'
import type { AgentRole, RuntimeId, WorkerParticipation } from './model.ts'
import { PlanningProbe } from './planning-probe.ts'
import { PlanningWeb } from './planning-web.ts'
import { CONSULTATION_READONLY_INSTRUCTIONS, inspectionReasoner, readonlyInvestigation } from './master-readonly.ts'
import type { ChatTools } from './chat-tools.ts'
import { progressTranslation } from './translation.ts'
import type { Conversation, ConversationMessage } from './conversations.ts'

export const MAX_PARALLEL_CONSULTATIONS = 2
export const MAX_TOTAL_CONSULTATIONS = 4

export type ConsultationState = 'queued' | 'running' | 'needs_clarification' | 'completed' | 'failed' | 'cancelled'
export interface ConsultationToolReceipt { kind: 'native' | 'probe' | 'web'; tool: string; at: string }
export interface Consultation {
  id: string
  conversation_id: string
  message_id: string
  message_seq: number
  owner: string
  project_id?: string
  agent_id: string
  agent_name: string
  role: AgentRole
  runtime: RuntimeId
  model?: string
  agent_version: number
  question: string
  context?: string
  expected_output?: string
  attachment_ids: string[]
  read_only: true
  network_access: boolean
  attempt: number
  round: number
  state: ConsultationState
  created_at: string
  started_at?: string
  finished_at?: string
  updated_at: string
  reply?: string
  evidence?: string[]
  read_scope?: string[]
  limitations?: string
  clarification?: string
  progress_note?: string
  tool_receipts?: ConsultationToolReceipt[]
  error?: string
  thread_id?: string
  turn_id?: string
  idempotency_key: string
  follow_up_of?: string
}

export const ConsultItemSchema = z.object({
  agent_id: z.string().trim().min(1).max(100),
  question: z.string().trim().min(1).max(8000),
  context: z.string().trim().max(4000).optional(),
  expected_output: z.string().trim().max(1000).optional(),
  attachment_ids: AttachmentIds.optional(),
  follow_up_of: z.string().trim().min(1).max(100).optional(),
}).strict()

export const ConsultAgentsActionSchema = z.object({
  action: z.literal(CONSULT_AGENTS),
  requests: z.array(ConsultItemSchema).min(1).max(MAX_PARALLEL_CONSULTATIONS),
  mode: z.enum(['continue', 'wait']).default('wait'),
  note: z.string().trim().max(1000).optional(),
}).strict()

export const WaitConsultationsActionSchema = z.object({
  action: z.literal('wait_consultations'),
  consultation_ids: z.array(z.string().trim().min(1).max(100)).max(MAX_TOTAL_CONSULTATIONS).optional(),
  master_notes: z.string().trim().max(16000).optional(),
}).strict()

export const ConsultationOutputSchema = z.object({
  state: z.enum(['completed', 'needs_clarification', 'blocked']),
  reply: z.string().trim().min(1).max(16000),
  evidence: z.array(z.string().trim().min(1).max(1000)).max(24).default([]),
  read_scope: z.array(z.string().trim().min(1).max(500)).max(24).default([]),
  limitations: z.string().trim().max(4000).optional(),
  clarification: z.string().trim().max(4000).optional(),
}).strict()

export const CONSULTATION_PROTOCOL = `临时协作协议，当你需要已启用的成员协助只读调查、文献检索、代码审阅、数据分析或交叉验证时，可返回 action=${ConsultAgentsActionSchema.shape.action.value}（requests 填写成员 agent_id、question、必要 context/expected_output/attachment_ids；针对同一成员追问或答复澄清时填写 follow_up_of）。不需要开启规划模式或创建正式计划。若你要在成员并行工作期间同步继续自己的分析，设置 mode="continue"，宿主会立即启动成员并把控制权交还给你，等你完成自己的工作后再返回 action=${WaitConsultationsActionSchema.shape.action.value}（可在 master_notes 保留你的阶段分析）收集结果并综合答复用户。若直接等待成员完成，设置 mode="wait"。临时成员仅具只读权限且不可另邀其他正式成员，每轮最多并行 2 名、累计最多 4 次。若需其他正式成员修改项目文件或承担正式交付，改用 action=${REQUEST_TEAM}。`

const records = family<Consultation, [string, string]>('consultation:')
const notes = family<string, [string, string]>('master-chat-consult-notes:')
const now = () => new Date().toISOString()

function participationState(state: ConsultationState): WorkerParticipation['state'] {
  switch (state) {
    case 'queued': return 'queued'
    case 'running': return 'running'
    case 'needs_clarification': return 'input'
    case 'completed': return 'completed'
    case 'failed': return 'failed'
    case 'cancelled': return 'stopped'
  }
}

export function purgeConsultations(store: Store, conversationId: string): void {
  for (const key of store.keys(records.prefix + conversationId + ':')) store.delete(key)
  for (const key of store.keys(notes.prefix + conversationId + ':')) store.delete(key)
  store.db.prepare("DELETE FROM effect WHERE kind='consultation' AND json_extract(value,'$.conversationId')=?").run(conversationId)
}

/** Coordinates scoped read-only requests to other agents. */
export class Consultations {
  constructor(private readonly store: Store, private readonly effects: Effects, private readonly tools: ChatTools,
    private readonly interrupt: (consultationId: string) => void) {}

  list(conversationId: string): Consultation[] {
    return this.store.keys(records.prefix + conversationId + ':')
      .map(key => this.store.get<Consultation>(key)!)
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
  }

  forMessage(conversationId: string, messageId: string): Consultation[] {
    return this.list(conversationId).filter(item => item.message_id === messageId)
  }

  get(conversationId: string, consultationId: string): Consultation | undefined {
    return this.store.get(records(conversationId, consultationId))
  }

  hasActive(conversationId: string, messageId: string): boolean {
    return this.forMessage(conversationId, messageId).some(item => item.state === 'queued' || item.state === 'running')
  }

  hasActiveForConversation(conversationId: string): boolean {
    return this.list(conversationId).some(item => item.state === 'queued' || item.state === 'running')
  }

  saveNotes(conversationId: string, messageId: string, text: string): void {
    const existing = this.store.get(notes(conversationId, messageId))
    const combined = [existing, text.trim()].filter(Boolean).join('\n\n').slice(-24000)
    if (combined) this.store.set(notes(conversationId, messageId), combined)
  }

  readNotes(conversationId: string, messageId: string): string | undefined {
    return this.store.get(notes(conversationId, messageId))
  }

  participants(conversationId: string): WorkerParticipation[] {
    return this.list(conversationId).map((item, idx) => ({
      agent_id: item.agent_id,
      agent_name: item.agent_name,
      role: item.role,
      ticket_id: item.id,
      index: idx + 1,
      title: item.question.slice(0, 60),
      runtime: item.runtime,
      state: participationState(item.state),
    }))
  }

  summaryForModel(conversationId: string, messageId: string) {
    return this.forMessage(conversationId, messageId).map(item => ({
      id: item.id,
      agent_id: item.agent_id,
      agent_name: item.agent_name,
      role: item.role,
      state: item.state,
      question: item.question,
      ...(item.follow_up_of ? { follow_up_of: item.follow_up_of } : {}),
      ...(item.progress_note ? { progress_note: item.progress_note } : {}),
      ...(item.reply ? { reply: item.reply } : {}),
      ...(item.evidence?.length ? { evidence: item.evidence } : {}),
      ...(item.read_scope?.length ? { read_scope: item.read_scope } : {}),
      ...(item.limitations ? { limitations: item.limitations } : {}),
      ...(item.clarification ? { clarification: item.clarification } : {}),
      ...(item.error ? { error: item.error } : {}),
    }))
  }

  dispatch(chat: Conversation, message: ConversationMessage, requests: z.infer<typeof ConsultItemSchema>[],
    options: { settings: ClusterSettings; network_access: boolean; allowedAttachments: readonly string[]; note?: string }): {
      dispatched: Consultation[]
      rejected?: { error: string; message: string }
    } {
    return this.store.atomic(() => {
      const existing = this.forMessage(chat.id, message.id)
      const activeCount = existing.filter(item => item.state === 'queued' || item.state === 'running').length
      const totalCount = existing.filter(item => item.state !== 'cancelled').length
      const round = existing.reduce((max, item) => Math.max(max, item.round), 0) + 1
      const eligible = options.settings.agents().filter(agent => agent.enabled && agent.id !== 'orchestrator' && agent.role !== 'orchestrator' && agent.id !== 'planner' && agent.role !== 'planner')
      const resolved: { item: z.infer<typeof ConsultItemSchema>; agent: typeof eligible[number]; attachments: string[]; key: string; duplicate?: Consultation }[] = []

      for (const item of requests) {
        const agent = eligible.find(candidate => candidate.id === item.agent_id)
        if (!agent) return { dispatched: [], rejected: { error: 'invalid_agent', message: `成员 ${item.agent_id} 不存在、未启用或不可用于临时协作。` } }
        if (item.follow_up_of) {
          const prior = existing.find(candidate => candidate.id === item.follow_up_of && candidate.agent_id === item.agent_id)
          if (!prior) return { dispatched: [], rejected: { error: 'invalid_follow_up', message: `追问目标 ${item.follow_up_of} 不属于当前轮次或成员不匹配。` } }
        }
        const attachmentIds = item.attachment_ids ?? [...options.allowedAttachments]
        if (attachmentIds.length) {
          if (attachmentIds.some(id => !options.allowedAttachments.includes(id)))
            return { dispatched: [], rejected: { error: 'invalid_attachment', message: '只能指定本轮已提供或明确引用的附件。' } }
          try { this.store.cluster.attachments.selected(attachmentIds, chat.id, chat.owner) }
          catch { return { dispatched: [], rejected: { error: 'invalid_attachment', message: '指定的附件不存在或不属于当前对话。' } } }
        }
        const key = digest([chat.id, message.id, item.agent_id, item.question, item.context ?? '', item.expected_output ?? '', attachmentIds, item.follow_up_of ?? ''])
        const duplicate = existing.find(candidate => candidate.idempotency_key === key && candidate.state !== 'cancelled')
        resolved.push({ item, agent, attachments: attachmentIds, key, duplicate })
      }

      const fresh = resolved.filter(entry => !entry.duplicate)
      // Also deduplicate identical items inside the same batch.
      const uniqueFresh: typeof fresh = []
      const seenKeys = new Set<string>()
      for (const entry of fresh) {
        if (seenKeys.has(entry.key)) continue
        seenKeys.add(entry.key)
        uniqueFresh.push(entry)
      }

      if (activeCount + uniqueFresh.length > MAX_PARALLEL_CONSULTATIONS) {
        return { dispatched: [], rejected: { error: 'parallel_budget_exceeded',
          message: `本轮同时并行临时协作最多 ${MAX_PARALLEL_CONSULTATIONS} 名成员（当前进行中 ${activeCount} 名）。请先等待当前成员完成再继续。` } }
      }
      if (totalCount + uniqueFresh.length > MAX_TOTAL_CONSULTATIONS) {
        return { dispatched: [], rejected: { error: 'total_budget_exceeded',
          message: `本轮累计临时协作已达上限（最多 ${MAX_TOTAL_CONSULTATIONS} 次，已发起 ${totalCount} 次）。请基于已有证据汇总回复，并说明未完成项。` } }
      }

      const dispatched: Consultation[] = resolved.flatMap(entry => entry.duplicate ? [entry.duplicate] : [])
      for (const entry of uniqueFresh) {
        const at = now()
        const record: Consultation = {
          id: randomUUID(),
          conversation_id: chat.id,
          message_id: message.id,
          message_seq: message.seq,
          owner: chat.owner,
          project_id: chat.project_id,
          agent_id: entry.agent.id,
          agent_name: entry.agent.name,
          role: entry.agent.role,
          runtime: entry.agent.runtime,
          model: entry.agent.model || options.settings.runtime(entry.agent.runtime).model || undefined,
          agent_version: entry.agent.version,
          question: entry.item.question,
          ...(entry.item.context ? { context: entry.item.context } : {}),
          ...(entry.item.expected_output ? { expected_output: entry.item.expected_output } : {}),
          attachment_ids: entry.attachments,
          read_only: true,
          network_access: options.network_access,
          attempt: 1,
          round,
          state: 'queued',
          created_at: at,
          updated_at: at,
          idempotency_key: entry.key,
          ...(entry.item.follow_up_of ? { follow_up_of: entry.item.follow_up_of } : {}),
        }
        this.store.set(records(chat.id, record.id), record)
        this.effects.enqueue('consultation', record.id, { conversationId: chat.id, messageId: message.id, consultationId: record.id })
        dispatched.push(record)
      }
      if (options.note) this.saveNotes(chat.id, message.id, options.note)
      return { dispatched }
    })
  }

  cancelMessage(conversationId: string, messageId: string, reason = '原对话轮次已停止，临时协作已取消。'): void {
    const active: string[] = []
    this.store.atomic(() => {
      for (const item of this.forMessage(conversationId, messageId)) {
        if (item.state !== 'queued' && item.state !== 'running') continue
        item.state = 'cancelled'; item.error = reason; item.finished_at = now(); item.updated_at = item.finished_at
        this.store.set(records(conversationId, item.id), item)
        this.effects.cancel('consultation', item.id)
        active.push(item.id)
      }
    })
    for (const id of active) this.interrupt(id)
  }

  cancelConversation(conversationId: string, reason = '用户已停止当前回复，临时协作已取消。'): void {
    const active: string[] = []
    this.store.atomic(() => {
      for (const item of this.list(conversationId)) {
        if (item.state !== 'queued' && item.state !== 'running') continue
        item.state = 'cancelled'; item.error = reason; item.finished_at = now(); item.updated_at = item.finished_at
        this.store.set(records(conversationId, item.id), item)
        this.effects.cancel('consultation', item.id)
        active.push(item.id)
      }
    })
    for (const id of active) this.interrupt(id)
  }

  recover(): void {
    for (const key of this.store.keys(records.prefix)) {
      const item = this.store.get<Consultation>(key)!
      if (item.state === 'running') {
        item.state = 'failed'
        item.error = '服务重启，临时协作已中断，结果未知，未自动重发。'
        item.finished_at = now(); item.updated_at = item.finished_at
        this.store.set(key, item)
        this.effects.cancel('consultation', item.id)
      } else if (item.state === 'queued') {
        item.state = 'cancelled'
        item.error = '服务重启，排队中的临时协作已取消，未自动重发。'
        item.finished_at = now(); item.updated_at = item.finished_at
        this.store.set(key, item)
        this.effects.cancel('consultation', item.id)
      }
    }
  }

  private wakeMasterIfReady(conversationId: string, messageId: string): void {
    if (this.hasActive(conversationId, messageId)) return
    const message = this.store.get<ConversationMessage>('master-chat-message:' + conversationId + ':' + messageId)
    if (!message || message.state !== 'running' || !message.waiting_consultations) return
    this.effects.enqueue('conversation_message', messageId, { conversationId, messageId })
  }

  async run(conversationId: string, messageId: string, consultationId: string, settings: ClusterSettings,
    reasoner: (runtime: RuntimeId, hasSession: boolean) => Reasoner, signal: AbortSignal): Promise<void> {
    const key = records(conversationId, consultationId)
    const initial = this.store.get(key)
    if (!initial || initial.state !== 'queued') return
    const parentMessage = this.store.get<ConversationMessage>('master-chat-message:' + conversationId + ':' + messageId)
    const parentChat = this.store.get<Conversation>('master-chat:' + conversationId)
    if (!parentMessage || parentMessage.state !== 'running' || !parentChat || parentChat.task_id) {
      this.store.atomic(() => {
        const fresh = this.store.get(key)
        if (!fresh || fresh.state !== 'queued') return
        fresh.state = 'cancelled'; fresh.error = '原对话轮次已结束，未启动本次协作。'; fresh.finished_at = now(); fresh.updated_at = fresh.finished_at
        this.store.set(key, fresh)
      })
      return
    }

    const agent = settings.read().agents.find(candidate => candidate.id === initial.agent_id)
    if (!agent || !agent.enabled || agent.id === 'orchestrator' || agent.id === 'planner' || agent.role === 'orchestrator' || agent.role === 'planner') {
      this.store.atomic(() => {
        const fresh = this.store.get(key)
        if (!fresh || fresh.state !== 'queued') return
        fresh.state = 'failed'; fresh.error = '该成员已被停用、删除或配置已变化，未执行本次协作。'; fresh.finished_at = now(); fresh.updated_at = fresh.finished_at
        this.store.set(key, fresh)
        this.wakeMasterIfReady(conversationId, messageId)
      })
      return
    }

    const startedAt = now()
    initial.state = 'running'
    initial.started_at = startedAt
    initial.updated_at = startedAt
    initial.agent_name = agent.name
    initial.runtime = agent.runtime
    initial.model = agent.model || settings.runtime(agent.runtime).model || undefined
    initial.agent_version = agent.version
    this.store.set(key, initial)

    const project = initial.project_id ? this.store.cluster.projects.get(initial.project_id) : undefined
    const directory = project?.working_directory
    const receipts: ConsultationToolReceipt[] = []
    const live = () => {
      if (signal.aborted) throw new Error('临时协作已取消。')
      const fresh = this.store.get(key)
      if (!fresh || fresh.state !== 'running' || fresh.network_access !== initial.network_access ||
        fresh.agent_id !== initial.agent_id || fresh.project_id !== initial.project_id ||
        digest(fresh.attachment_ids) !== digest(initial.attachment_ids)) throw new Error('临时协作状态已变更。')
      const msg = this.store.get<ConversationMessage>('master-chat-message:' + conversationId + ':' + messageId)
      const chat = this.store.get<Conversation>('master-chat:' + conversationId)
      if (!msg || msg.state !== 'running' || msg.permission_mode !== parentMessage.permission_mode || !chat || chat.task_id || chat.project_id !== initial.project_id)
        throw new Error('原对话状态或项目归属已变更。')
      if (initial.project_id) {
        const bound = this.store.cluster.projects.get(initial.project_id)
        if (!bound || bound.deleted_at || bound.owner !== initial.owner || bound.working_directory !== directory ||
          JSON.stringify(bound.environment) !== JSON.stringify(project?.environment))
          throw new Error('项目或工作目录已变更。')
      }
    }

    const secrets = settings.providerSecrets()
    const translation = progressTranslation(this.store, settings, {
      kind: 'consultation', owner: initial.owner, project_id: initial.project_id, scope: conversationId,
      agent_id: agent.id, runtime: agent.runtime, signal, valid: () => {
        const current = this.store.get(key)
        const parent = this.store.get<ConversationMessage>('master-chat-message:' + conversationId + ':' + messageId)
        return !!parent && parent.state !== 'cancelled' && current?.agent_id === agent.id && current.state !== 'cancelled'
      },
    })
    const progress = this.tools.progress(conversationId, messageId, agent, signal, secrets, translation)
    try {
      live()
      const allowed = new Set([...parentMessage.attachment_ids, ...parentMessage.reference_attachment_ids ?? []])
      if (initial.attachment_ids.some(id => !allowed.has(id))) throw new Error('附件不属于本轮读取范围。')
      // A new request can narrow its attachments even for the same member and message.
      const sessionScope = `${conversationId}:consult:${agent.id}:${initial.id}`
      const native = directory ? await readonlyInvestigation(this.store, { project_id: initial.project_id, owner: initial.owner,
        permission_mode: parentMessage.permission_mode }, signal, live,
        (type, data) => {
          if (type === 'native.tool' && data.status !== 'started' || type === 'item/started') {
            const item = data.item as Record<string, unknown> | undefined
            const name = String(data.name ?? data.title ?? data.tool ?? item?.type ?? '')
            if (name && !['userMessage', 'agentMessage', 'reasoning', 'plan'].includes(name)) {
              receipts.push({ kind: 'native', tool: name.slice(0, 120), at: now() })
            }
          }
        }, { network_access: initial.network_access, scope_id: sessionScope }) : undefined
      if (native) native.review_read = this.tools.bindRead(conversationId, messageId, initial.owner, signal, live)
      let probe: PlanningProbe | undefined
      if (directory) {
        try {
          probe = new PlanningProbe(directory, live, signal, secrets,
            file => { live(); return this.store.cluster.attachments.importProject(file, conversationId, initial.owner) }, parentMessage.permission_mode)
        } catch { live() }
      }
      const web = initial.network_access ? new PlanningWeb(live, signal, secrets) : undefined
      const baseAdapter = persistentReasoner(this.store, sessionScope, reasoner(agent.runtime, !!native))
      const withAttachments = attachmentReasoner(this.store, conversationId, initial.owner, initial.id, baseAdapter, probe, new Set(initial.attachment_ids))
      const adapter = inspectionReasoner(withAttachments, probe, web, undefined, {
        instruction: CONSULTATION_READONLY_INSTRUCTIONS,
        onAction: action => receipts.push({ kind: action.kind === 'web' ? 'web' : 'probe', tool: action.action, at: now() }),
      })
      const attachments = initial.attachment_ids.length
        ? this.store.cluster.attachments.selected(initial.attachment_ids, conversationId, initial.owner) : []
      const prior = initial.follow_up_of ? this.get(conversationId, initial.follow_up_of) : undefined
      const plain = textAvailable(adapter, settings.reasoning(agent), native, !!(native || web || attachments.length))
      const record = ConsultationOutputSchema.omit({ reply: true })
      let facts: z.infer<typeof record> = { state: 'completed', evidence: [], read_scope: [] }
      const session = plain && native ? withTools(native, signal, [
        tool('consultation_record', record, '按需记录已查来源、限制或向总控请求澄清。', value => {
          live()
          facts = value
          return { state: 'accepted' }
        }),
      ]) : native
      const payload = {
        purpose: 'consultation',
        consultation_id: initial.id,
        question: initial.question,
        ...(initial.context ? { context: initial.context } : {}),
        ...(initial.expected_output ? { expected_output: initial.expected_output } : {}),
        ...(prior ? { prior_consultation: { id: prior.id, question: prior.question, reply: prior.reply, clarification: prior.clarification } } : {}),
        project: project ? { name: project.name, files_available: !!probe } : { files_available: false },
        ...(native ? { working_directory: native.environment?.kind === 'docker' ? native.environment.directory : native.directory } : {}),
        read_only: true,
        network_access: initial.network_access,
        instruction: plain ? '直接回复总控。保留实际依据、受限范围和需要澄清的问题。' : '你正在协助总控完成一项临时只读调查或分析。仅基于本轮提供的文字、附件、授权项目只读内容及当前允许的公开检索作答，不要修改文件、执行业务命令、向其他正式成员派工或批准权限。如信息不足需要总控澄清，返回 state="needs_clarification" 并在 clarification 中写清具体问题；如当前范围或工具受限无法核实，返回 state="blocked" 或在 limitations 中如实说明。evidence 列出实际依据/来源，read_scope 列出实际查看过的文件或范围。',
      }
      const result = await adapter.run(agent.role, JSON.stringify(payload), plain ? TEXT_OUTPUT : z.toJSONSchema(ConsultationOutputSchema), signal, {
        ...settings.reasoning(agent),
        task_id: conversationId,
        input_id: messageId,
        prompt_purpose: 'consultation', output_mode: plain ? 'text' : 'legacy', context_protocol: plain ? TEXT_PROTOCOL : undefined,
        ...(translation && { on_thought_boundary: progress.boundary }),
        on_progress: update => {
          progress.push(update)
          if (update.kind === 'progress' && update.text.trim()) {
            const current = this.store.get(key)
            if (current?.state === 'running') {
              current.progress_note = update.text.trim().slice(0, 300)
              current.updated_at = now()
              this.store.set(key, current)
            }
          }
        },
        attachments,
      }, session)
      live()
      const output = plain ? { ...facts, reply: speech.parse(result.output) } : ConsultationOutputSchema.parse(result.output)
      this.store.atomic(() => {
        const fresh = this.store.get(key)
        if (!fresh || fresh.state !== 'running') return
        const msg = this.store.get<ConversationMessage>('master-chat-message:' + conversationId + ':' + messageId)
        if (!msg || msg.state !== 'running') return
        const doneAt = now()
        fresh.state = output.state === 'needs_clarification' ? 'needs_clarification' : 'completed'
        fresh.reply = output.reply
        fresh.evidence = output.evidence
        fresh.read_scope = output.read_scope
        fresh.limitations = output.limitations || (output.state === 'blocked' ? '本次调查受限于当前只读或网络权限范围。' : undefined)
        fresh.clarification = output.clarification
        fresh.tool_receipts = receipts.slice(-32)
        fresh.thread_id = result.thread_id
        fresh.turn_id = result.turn_id
        fresh.finished_at = doneAt
        fresh.updated_at = doneAt
        this.store.set(key, fresh)
        this.wakeMasterIfReady(conversationId, messageId)
      })
    } catch (error) {
      this.store.atomic(() => {
        const fresh = this.store.get(key)
        if (!fresh || fresh.state !== 'running') return
        const doneAt = now()
        fresh.state = signal.aborted ? 'cancelled' : 'failed'
        fresh.error = signal.aborted ? '临时协作已取消。'
          : error instanceof Error && /^(Codex|AGY|原生|DSH|模型 API|附件|项目|查看的|讨论查看)/.test(error.message)
            ? error.message : '成员调用失败，请检查该成员的运行时、模型或网络配置。'
        fresh.tool_receipts = receipts.slice(-32)
        fresh.finished_at = doneAt
        fresh.updated_at = doneAt
        this.store.set(key, fresh)
        this.wakeMasterIfReady(conversationId, messageId)
      })
    } finally {
      progress.close()
    }
  }
}
