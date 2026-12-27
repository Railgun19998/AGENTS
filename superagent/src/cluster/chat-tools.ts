/** Native chat permissions are bound to one live message, without creating a formal task. */
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { ClusterError, type RuntimeId } from './model.ts'
import { permissionMode, type PermissionMode } from './workflow-permissions.ts'
import { verifyEnvironment } from './project-environment.ts'
import { sessionDiagnostic, type NativeSession } from '../executor/adapters/native-session.ts'
import { delegationTool } from '../executor/adapters/single-agent.ts'
import { UserQuestionsSchema, validAnswers } from '../executor/adapters/user-questions.ts'
import { observeFileChanges } from './file-changes.ts'
import { createProgressBroadcast, type ProgressBroadcast, type ProgressTranslation } from './progress-broadcast.ts'

export interface ChatToolRequest {
  id: string; message_id: string; method: string; params: Record<string, unknown>
  state: 'pending' | 'approved' | 'rejected' | 'cancelled'; created_at: string
}
export interface ChatToolEvent { type: string; tool?: string; at: string; message_id?: string; agent_id?: string; agent_name?: string; progress?: ProgressBroadcast; diagnostic?: Record<string, unknown> }
export interface ChatToolState { requests: ChatToolRequest[]; events: ChatToolEvent[] }
export const ChatToolAnswerSchema = z.object({ decision: z.enum(['approve', 'reject']),
  answers: z.record(z.string(), z.array(z.string())).optional() }).strict()
export type ChatToolAnswer = z.infer<typeof ChatToolAnswerSchema>
const prefix = 'master-chat-tools:'
/** Owns live native approvals for ordinary messages and invalidates them when that message ends. */
export class ChatTools {
  private readonly pending = new Map<string, { conversation: string; owner: string; resolve(value: unknown): void }>()
  constructor(private readonly store: Store) {}
  isLive(requestId: string): boolean { return this.pending.has(requestId) }
  liveConversations(owner: string) {
    return new Set([...this.pending.values()].filter(request => request.owner === owner).map(request => request.conversation))
  }
  release(messageId: string): void {
    for (const [id, pending] of this.pending) {
      const state = this.state(pending.conversation), request = state.requests.find(item => item.id === id)
      if (request?.message_id !== messageId) continue
      request.state = 'cancelled'; this.store.set(prefix + pending.conversation, state)
      this.pending.delete(id); pending.resolve({ decision: 'decline' })
    }
  }
  state(id: string): ChatToolState { return this.store.get<ChatToolState>(prefix + id) ?? { requests: [], events: [] } }
  /** Display-only events use the existing incremental chat cursor, never the message/memory ledger. */
  progress(id: string, messageId: string, agent: { id: string; name: string }, signal: AbortSignal, secrets: readonly (string | undefined)[] = [],
    translation?: ProgressTranslation) {
    return createProgressBroadcast(progress => {
      if (signal.aborted) return false
      const state = this.state(id)
      state.events.push({ type: 'conversation.progress', at: new Date().toISOString(), message_id: messageId,
        agent_id: agent.id, agent_name: agent.name, progress })
      this.store.set(prefix + id, state)
    }, { secrets, translation })
  }
  answer(id: string, requestId: string, input: ChatToolAnswer, owner: string): void {
    const body = ChatToolAnswerSchema.parse(input), state = this.state(id), request = state.requests.find(item => item.id === requestId)
    const pending = this.pending.get(requestId)
    if (!request || !pending || pending.conversation !== id || pending.owner !== owner || request.state !== 'pending')
      throw new ClusterError(409, 'chat_request_expired', '此工具请求已结束或不属于当前对话，未重复批准。')
    if (request.method === 'item/tool/requestUserInput' && body.decision === 'approve' &&
        !validAnswers(request.params.questions, body.answers ?? {}))
      throw new ClusterError(400, 'invalid_answers', '请完整回答当前对话的问题。')
    request.state = body.decision === 'approve' ? 'approved' : 'rejected'; this.store.set(prefix + id, state)
    this.store.afterCommit(() => {
      this.pending.delete(requestId)
      pending.resolve(request.method === 'item/tool/requestUserInput' ? { answers: body.decision === 'approve' ? body.answers ?? {} : {} }
        : { decision: body.decision === 'approve' ? 'accept' : 'decline' })
    })
  }
  recover(): void {
    for (const key of this.store.keys(prefix)) {
      const state = this.store.get<ChatToolState>(key)!
      for (const request of state.requests) if (request.state === 'pending') request.state = 'cancelled'
      this.store.set(key, state)
    }
  }
  async session(id: string, messageId: string, owner: string, projectId: string | undefined,
    mode: PermissionMode | undefined, signal: AbortSignal,
    review?: (method: string, params: Record<string, unknown>) => Promise<boolean>,
    options?: { network_access?: boolean; runtime?: RuntimeId }): Promise<NativeSession> {
    const project = projectId ? this.store.cluster.projects.get(projectId) : undefined
    if (projectId && (!project || project.deleted_at || project.owner !== owner)) throw new Error('本段对话的项目已不可用，未启动工具。')
    const selected = permissionMode(mode)
    const networkAccess = options?.network_access ?? true
    if (!networkAccess && selected === 'full')
      throw new ClusterError(409, 'network_scope', '本段对话禁止工具联网，与完全访问权限冲突，请先核对权限。')
    // Outside a network-isolated container the AGY command tool cannot enforce offline execution.
    const readOnly = !networkAccess && options?.runtime === 'antigravity_cli' && project?.environment?.kind !== 'docker'
    const directory = resolve(project?.working_directory ?? `.local-cluster/chat-workspaces/${id}`)
    mkdirSync(directory, { recursive: true })
    await verifyEnvironment(project?.environment ?? { kind: 'local' }, directory, readOnly, networkAccess, signal)
    const chat = this.store.get<import('./conversations.ts').Conversation>('master-chat:' + id)
    const task = chat ? undefined : this.store.cluster.groups.get(id)
    const assertWork = () => {
      signal.throwIfAborted()
      const latest = projectId ? this.store.cluster.projects.get(projectId) : undefined
      if (project && (!latest || latest.deleted_at || latest.owner !== owner || latest.working_directory !== project.working_directory ||
          JSON.stringify(latest.environment) !== JSON.stringify(project.environment))) throw new Error('聊天项目或工具目录已失效。')
      if (chat) {
        const current = this.store.get<typeof chat>('master-chat:' + id)
        const input = this.store.get<import('./conversations.ts').ConversationMessage>('master-chat-message:' + id + ':' + messageId)
        if (!current || current.task_id || current.owner !== owner || current.project_id !== projectId || input?.state !== 'running' ||
            (input.network_access ?? true) !== networkAccess || input.permission_mode && input.permission_mode !== selected)
          throw new Error('原聊天消息或授权已失效。')
      } else if (task) {
        const current = this.store.cluster.groups.get(id)
        if (!current || current.deleted_at || current.owner !== owner || current.project_id !== projectId ||
            current.planning?.id !== messageId || current.planning.state !== 'running' ||
            current.network_access !== task.network_access || current.permission_mode !== task.permission_mode)
          throw new Error('原任务会话或授权已失效。')
      }
    }
    const files = observeFileChanges(this.store, id, owner, { directory, environment: project?.environment })
    const request: NativeSession['request'] = async (method, params) => {
      if (signal.aborted) return Promise.reject(new Error('本段对话已停止。'))
      const tool = String(params.tool ?? params.tool_name ?? '')
      if (!networkAccess && (params.networkApprovalContext || params.kind === 'fetch'
        || /^(websearch|webfetch|searchweb|readurlcontent|readurl|fetchurl)$/i.test(tool.replace(/[-_ ]/g, '')))) return { decision: 'decline' }
      if (readOnly && method !== 'item/tool/requestUserInput' && !['read', 'search', 'think'].includes(String(params.kind))) return { decision: 'decline' }
      if (delegationTool(tool)) return { decision: 'decline' }
      if (!['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/tool/requestUserInput'].includes(method))
        return Promise.reject(new Error('本段对话尚未接入此原生交互协议，未自动批准。'))
      if (method === 'item/tool/requestUserInput') params = { questions: UserQuestionsSchema.parse(params.questions) }
      else if (selected === 'auto' && params.harnessTool && review) {
        try { if (await review(method, params)) { signal.throwIfAborted(); files.event('tool.approval', { method, ...params }); return { decision: 'accept' } } } catch { signal.throwIfAborted() }
      }
      const state = this.state(id), value: ChatToolRequest = { id: randomUUID(), message_id: messageId, method, params,
        state: 'pending', created_at: new Date().toISOString() }
      return new Promise((yes, no) => {
        const cleanup = () => signal.removeEventListener('abort', cancelled)
        const cancelled = () => {
          const current = this.state(id), item = current.requests.find(item => item.id === value.id)
          if (item?.state === 'pending') { item.state = 'cancelled'; this.store.set(prefix + id, current) }
          this.pending.delete(value.id); cleanup(); no(new Error('本段对话已停止，工具请求已撤销。'))
        }
        this.pending.set(value.id, { conversation: id, owner, resolve: answer => {
          cleanup()
          if ((answer as { decision?: string } | undefined)?.decision === 'accept') files.event('tool.approval', { method, ...params })
          yes(answer)
        } })
        state.requests.push(value); this.store.set(prefix + id, state)
        signal.addEventListener('abort', cancelled, { once: true }); if (signal.aborted) cancelled()
      })
    }
    return { directory, permission_mode: selected, no_subagents: true, read_only: readOnly, network_access: networkAccess, finish_files: files.finish, assertWork,
      ...options?.runtime === 'antigravity_cli' && project?.working_directory && (!project.environment || project.environment.kind === 'local')
        && process.env.CLUSTER_INVESTIGATION_TOOLS !== '0' ? { agy_search: true as const } : {},
      environment: project?.environment, request,
      event: (type, data) => {
        signal.throwIfAborted()
        if (type === 'session.diagnostic') {
          const state = this.state(id)
          state.events.push({ type, message_id: messageId, at: new Date().toISOString(), diagnostic: sessionDiagnostic(data) })
          this.store.set(prefix + id, state); return
        }
        files.event(type, data)
        const item = data.item as Record<string, unknown> | undefined
        const content = (data.message as { content?: { type?: string; name?: string }[] } | undefined)?.content
        const names = Array.isArray(content) ? content.filter(block => block.type === 'tool_use').map(block => block.name ?? '') : []
        const tool = String(data.title ?? data.tool ?? data.name ?? item?.type ?? data.kind ?? '')
        if ([tool, ...names].some(delegationTool) || type.toLowerCase().includes('collabagent')) throw new Error('普通对话禁止子 Agent，已停止调用。')
        if (type === 'item/started' && ['userMessage', 'agentMessage', 'reasoning', 'plan'].includes(String(item?.type))) return
        if (type === 'native.tool' && data.type && !names.length) return
        if (!['native.tool', 'tool.call', 'item/started'].includes(type)) return
        const state = this.state(id)
        for (const name of names.length ? names : [tool]) state.events.push({ type, ...(name ? { tool: name } : {}), at: new Date().toISOString() })
        this.store.set(prefix + id, state)
      } }
  }
}
