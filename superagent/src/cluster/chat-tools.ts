/** Native chat permissions are bound to one live message, without creating a formal task. */
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { NativeExitUnconfirmed, runtimePool } from './runtime-pool.ts'
import { withResourceExecution, resourceResidual } from '../executor/resource-exit.ts'
import { resourcesFor, resourceClaims, type ResourceRequest, type ResourceLease } from './resource-coordinator.ts'
import { ResourceChannel, suspendDeliveries } from './resource-session.ts'
import { fileObjectId } from './file-storage.ts'
import { projectFileScope } from './file-handoff.ts'
import { ClusterError, isApiRuntime, type RuntimeId } from './model.ts'
import { permissionMode, type PermissionMode } from './workflow-permissions.ts'
import { nativeApproval, scopeReview } from './operation-scope.ts'
import { READ_APPROVAL_METHOD, readApprovalParams, type ReadApprovalScope } from './read-approval.ts'
import { verifyEnvironment } from './project-environment.ts'
import { sessionDiagnostic, type NativeSession } from '../executor/adapters/native-session.ts'
import { delegationTool } from '../executor/adapters/single-agent.ts'
import { UserQuestionsSchema, checkedAnswers } from '../executor/adapters/user-questions.ts'
import { observeFileChanges } from './file-changes.ts'
import { createProgressBroadcast, type ProgressBroadcast, type ProgressTranslation } from './progress-broadcast.ts'
import { nextTranscriptOrder } from './assistant-messages.ts'
import { GIT_APPROVAL_METHOD, REQUEST_WORKSPACE } from './tool-names.ts'

import { workspaceInputs } from './schema.ts'
import { normalizeWorkspaceInputs } from './workspace-inputs.ts'

/** The model may narrow the current project, never select another project or permission. */
export const WorkspaceRequest = z.object({ action: z.literal(REQUEST_WORKSPACE),
  workspace_inputs: workspaceInputs.describe('可省略。兼容旧请求，填写时仅允许写入所列项目相对路径。') }).strict()

export interface ChatToolRequest {
  id: string; message_id: string; method: string; params: Record<string, unknown>
  state: 'pending' | 'approved' | 'rejected' | 'cancelled'; created_at: string
}
export interface ChatToolEvent { type: string; tool?: string; at: string; transcript_order?: number; message_id?: string; agent_id?: string; agent_name?: string; progress?: ProgressBroadcast; diagnostic?: Record<string, unknown> }
export interface ChatToolState { requests: ChatToolRequest[]; events: ChatToolEvent[] }
export const ChatToolAnswerSchema = z.object({ decision: z.enum(['approve', 'reject']),
  answers: z.record(z.string(), z.array(z.string())).optional() }).strict()
export type ChatToolAnswer = z.infer<typeof ChatToolAnswerSchema>
const prefix = 'master-chat-tools:'
/** Owns live native approvals for ordinary messages and invalidates them when that message ends. */
export class ChatTools {
  private readonly pending = new Map<string, { conversation: string; owner: string; resolve(value: unknown): void; check?(): void }>()
  private readonly turns = new Map<string, { lease?: ResourceLease; channel: ResourceChannel; finish?: () => void; unknown?: boolean; direct?: () => void }>()
  private readonly invalidated = new Set<string>()
  constructor(private readonly store: Store, private readonly twoPhase: (runtime: RuntimeId) => boolean = () => true) {}
  /** Chat starts with no project write grant. The second phase must use a different
   * invocation, after the read-only turn and its tool channel have been closed. */
  canDevelop(projectId: string | undefined, runtime: RuntimeId, network: boolean) {
    const project = projectId && this.store.cluster.projects.get(projectId)
    if (runtime === 'antigravity_cli' && (!network || process.platform !== 'win32') ||
        runtime === 'claude_cli' && network && process.platform !== 'win32') return false
    return !!(project && project.working_directory && !project.deleted_at &&
      project.environment?.kind !== 'docker' && this.twoPhase(runtime))
  }
  async endInspection(id: string, messageId: string, session: NativeSession) {
    if (!session.read_only || session.isolated_workspace || session.direct_workspace || !session.assertWork)
      throw new Error('本段对话缺少有效的只读会话，未启动开发。')
    await runtimePool(this.store)?.release(id + ':master')
    session.assertWork()
    this.release(messageId)
  }
  private intent(id: string, messageId: string, owner: string, projectId: string | undefined,
    mode: PermissionMode | undefined, network: boolean, runtime?: RuntimeId, develop = false): ResourceRequest {
    const project = projectId ? this.store.cluster.projects.get(projectId) : undefined
    if (projectId && (!project || project.deleted_at || project.owner !== owner)) throw new Error('本段对话的项目已失效。')
    const directory = resolve(project?.working_directory ?? `.local-cluster/chat-workspaces/${id}`)
    // A first message may need to create the workspace. Protect the missing
    // subtree through its closest real parent before the first mkdir.
    let existing = directory
    while (!lstatSync(existing, { throwIfNoEntry: false })) {
      if (dirname(existing) === existing) throw new Error('本段对话的工作目录无法访问。')
      existing = dirname(existing)
    }
    if (lstatSync(existing).isSymbolicLink()) throw new Error('本段对话不能通过链接创建工作区。')
    const root = projectFileScope(existing, '.')
    const missing = relative(existing, directory)
    const controlled = runtime && (isApiRuntime(runtime) || runtime === 'dsh')
    const readOnly = !runtime || !develop && this.twoPhase(runtime)
    if (missing && project?.working_directory && runtime && this.twoPhase(runtime))
      throw new Error('本段对话绑定的项目目录已不存在，未重新创建。')
    if (develop && (!runtime || !this.canDevelop(projectId, runtime, network) || missing))
      throw new Error('本段对话无法直接在当前项目中执行开发。')
    const task = this.store.cluster.groups.get(id)
    return { key: 'chat:' + messageId, owner, projectId, messageId, agent: 'orchestrator', root,
      ...task ? { taskId: id } : { conversationId: id },
      authorization: JSON.stringify([project?.version, project?.environment, permissionMode(mode), network, runtime]),
      environment: project?.environment?.kind ?? 'local', mode: missing ? 'host' : develop ? 'native' : controlled ? runtime === 'dsh' ? 'worker' : 'host' : 'native',
      claims: develop ? resourceClaims(root, ['.']) : readOnly && !!runtime && !!project?.working_directory && !missing ? resourceClaims(root, [], ['.'])
        : resourceClaims(root, missing && runtime ? [missing] : readOnly || controlled ? [] : ['.']), resources: [],
      reason: readOnly ? '项目只读，不预留写入范围。' : '原生会话按实际项目工作区独占。' }
  }
  /** Pending Effects survive a restart. Pin their original grant and physical
   * workspace too, so recovery cannot silently transfer a wait to a new root. */
  private checkWait(request: ResourceRequest, remember = false) {
    const key = 'resource-chat-binding:' + request.messageId
    const prior = this.store.get<string>(key)
    if (!remember && !prior) return
    const fingerprint = createHash('sha256').update(JSON.stringify([request, fileObjectId(request.root)])).digest('hex')
    if (prior && prior !== fingerprint) throw new Error('聊天等待期间工作区或授权已变化，请重新核对。')
    if (!prior) this.store.set(key, fingerprint)
  }
  ready(id: string, messageId: string, owner: string, projectId: string | undefined,
    mode: PermissionMode | undefined, network: boolean, runtime: RuntimeId, valid: () => boolean, cancel?: () => void) {
    try {
      const request = this.intent(id, messageId, owner, projectId, mode, network, runtime)
      this.checkWait(request)
      const ready = resourcesFor(this.store).ready(request, valid, cancel)
      if (!ready) this.checkWait(request, true)
      return ready
    } catch {
      // Consume a stale application as a visible refusal. Never turn it into a new grant.
      this.invalidated.add(messageId)
      resourcesFor(this.store).forget('chat:' + messageId)
      return true
    }
  }
  async execute<T>(messageId: string, body: () => Promise<T>) {
    const turn = this.turns.get(messageId)
    if (!turn?.lease) return body()
    try {
      const lease = resourcesFor(this.store).assert(turn.lease)
      const result = await withResourceExecution(this.store, lease.id, async () => {
        try { return await body() }
        finally {
          if (turn.direct) await runtimePool(this.store)?.release((lease.conversationId ?? lease.taskId) + ':master')
        }
      })
      if (resourceResidual(this.store, lease.id)) throw new NativeExitUnconfirmed()
      return result
    } catch (error) {
      if (error instanceof NativeExitUnconfirmed) turn.unknown = true
      throw error
    }
  }
  assertComplete(messageId: string) {
    const turn = this.turns.get(messageId)
    if (!turn?.direct || !turn.lease) return
    turn.direct()
    resourcesFor(this.store).assert(turn.lease)
    if (turn.channel.close() || turn.unknown || resourceResidual(this.store, turn.lease.id)) throw new NativeExitUnconfirmed()
  }
  isLive(requestId: string): boolean { return this.pending.has(requestId) }
  liveConversations(owner: string) {
    return new Set([...this.pending.values()].filter(request => request.owner === owner).map(request => request.conversation))
  }
  release(messageId: string): void {
    const turn = this.turns.get(messageId)
    this.turns.delete(messageId)
    if (turn) {
      const uncertain = turn.channel.close() || turn.unknown
      if (turn.lease) {
        try { if (!uncertain && !resourceResidual(this.store, turn.lease.id)) turn.finish?.() }
        finally { resourcesFor(this.store).finish(turn.lease, uncertain) }
      }
    }
    for (const [id, pending] of this.pending) {
      const state = this.state(pending.conversation), request = state.requests.find(item => item.id === id)
      if (request?.message_id !== messageId) continue
      request.state = 'cancelled'; this.store.set(prefix + pending.conversation, state)
      // Only answer() can attest that the owner chose to decline.
      this.pending.delete(id); pending.resolve(undefined)
    }
  }
  state(id: string): ChatToolState { return this.store.get<ChatToolState>(prefix + id) ?? { requests: [], events: [] } }
  /** Display-only events use the existing incremental chat cursor, never the message/memory ledger. */
  progress(id: string, messageId: string, agent: { id: string; name: string }, signal: AbortSignal, secrets: readonly (string | undefined)[] = [],
    translation?: ProgressTranslation) {
    return createProgressBroadcast(progress => {
      if (signal.aborted) return false
      const state = this.state(id)
      state.events.push({ type: 'conversation.progress', at: new Date().toISOString(), message_id: messageId, transcript_order: nextTranscriptOrder(this.store, id),
        agent_id: agent.id, agent_name: agent.name, progress })
      this.store.set(prefix + id, state)
    }, { secrets, translation })
  }
  answer(id: string, requestId: string, input: ChatToolAnswer, owner: string): void {
    const body = ChatToolAnswerSchema.parse(input), state = this.state(id), request = state.requests.find(item => item.id === requestId)
    const pending = this.pending.get(requestId)
    if (!request || !pending || pending.conversation !== id || pending.owner !== owner || request.state !== 'pending')
      throw new ClusterError(409, 'chat_request_expired', '此工具请求已结束或不属于当前对话，未重复批准。')
    pending.check?.()
    const answers = request.method === 'item/tool/requestUserInput' && body.decision === 'approve'
      ? checkedAnswers(request.params.questions, body.answers ?? {}) : {}
    if (!answers)
      throw new ClusterError(400, 'invalid_answers', '请完整回答当前对话的问题。')
    request.state = body.decision === 'approve' ? 'approved' : 'rejected'; this.store.set(prefix + id, state)
    this.store.afterCommit(() => {
      this.pending.delete(requestId)
      pending.resolve(request.method === 'item/tool/requestUserInput' ? { answers }
        : nativeApproval(request.method, request.params, body.decision === 'approve'))
    })
  }
  recover(): void {
    for (const key of this.store.keys(prefix)) {
      const state = this.store.get<ChatToolState>(key)!
      for (const request of state.requests) if (request.state === 'pending') request.state = 'cancelled'
      this.store.set(key, state)
    }
  }
  private askOwner(id: string, messageId: string, owner: string, method: string, params: Record<string, unknown>, live: AbortSignal,
    validate?: () => void) {
    live.throwIfAborted()
    const state = this.state(id), value: ChatToolRequest = { id: randomUUID(), message_id: messageId, method, params,
      state: 'pending', created_at: new Date().toISOString() }
    return new Promise((yes, no) => {
      const cleanup = () => live.removeEventListener('abort', cancelled)
      const expire = (reason: unknown) => {
        const current = this.state(id), item = current.requests.find(item => item.id === value.id)
        if (item?.state === 'pending') { item.state = 'cancelled'; this.store.set(prefix + id, current) }
        this.pending.delete(value.id); cleanup(); no(reason)
      }
      const cancelled = () => expire(new Error('本段对话已停止，工具请求已撤销。'))
      const check = validate && (() => {
        try { validate() } catch (error) {
          // answerTool rolls back the rejected command and its receipt before persisting expiry.
          queueMicrotask(() => { if (this.pending.has(value.id)) expire(error) })
          throw new ClusterError(409, 'chat_request_expired', '本次 Git 审批已失效。')
        }
      })
      this.pending.set(value.id, { conversation: id, owner, check, resolve: answer => {
        cleanup()
        yes(answer)
      } })
      state.requests.push(value); this.store.set(prefix + id, state)
      live.addEventListener('abort', cancelled, { once: true }); if (live.aborted) cancelled()
    })
  }
  bindGit(id: string, messageId: string, owner: string, signal: AbortSignal): import('./master-git.ts').ReviewGit {
    return async (params, validate) => {
      const answer = await this.askOwner(id, messageId, owner, GIT_APPROVAL_METHOD, params, signal, validate) as { decision?: string } | undefined
      signal.throwIfAborted()
      if (answer?.decision === 'accept') return 'approve'
      if (answer?.decision === 'decline') return 'reject'
      throw new Error('本次 Git 审批已失效。')
    }
  }
  bindRead(id: string, messageId: string, owner: string, signal: AbortSignal, validate: () => void): NonNullable<NativeSession['review_read']> {
    return async (scope: ReadApprovalScope, call) => {
      const live = AbortSignal.any([signal, call])
      live.throwIfAborted(); validate()
      const reply = await this.askOwner(id, messageId, owner, READ_APPROVAL_METHOD, readApprovalParams(scope), live) as { decision?: string } | undefined
      live.throwIfAborted(); validate()
      if (reply?.decision === 'accept') return 'approve'
      if (reply?.decision === 'decline') return 'reject'
      throw new Error('本次读取审批已失效。')
    }
  }
  async session(id: string, messageId: string, owner: string, projectId: string | undefined,
    mode: PermissionMode | undefined, signal: AbortSignal,
    options?: { network_access?: boolean; runtime?: RuntimeId; develop?: boolean; inputPaths?: string[] }): Promise<NativeSession> {
    const project = projectId ? this.store.cluster.projects.get(projectId) : undefined
    if (projectId && (!project || project.deleted_at || project.owner !== owner)) throw new Error('本段对话的项目已不可用，未启动工具。')
    const selected = permissionMode(mode)
    const networkAccess = options?.network_access ?? true
    const readOnly = !options?.runtime || !options.develop && this.twoPhase(options.runtime)
    if (this.invalidated.delete(messageId) || this.turns.has(messageId)) throw new Error('本段对话的资源范围或授权已变化，请重新核对。')
    let base = this.intent(id, messageId, owner, projectId, mode, networkAccess, options?.runtime, options?.develop)
    const projectIdentity = project?.working_directory && options?.runtime && this.twoPhase(options.runtime)
      ? fileObjectId(base.root) : undefined
    const directory = resolve(project?.working_directory ?? `.local-cluster/chat-workspaces/${id}`)
    const chat = this.store.get<import('./conversations.ts').Conversation>('master-chat:' + id)
    const task = chat ? undefined : this.store.cluster.groups.get(id)
    const assertWork = () => {
      signal.throwIfAborted()
      if (projectIdentity && fileObjectId(directory) !== projectIdentity)
        throw new Error('本段对话绑定的项目目录已被替换，未继续执行。')
      const latest = projectId ? this.store.cluster.projects.get(projectId) : undefined
      if (project && (!latest || latest.deleted_at || latest.owner !== owner || latest.version !== project.version || latest.working_directory !== project.working_directory ||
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
    // The notification bridge may attach a question without an executing
    // runtime. Recording a decision never gives it a channel for actual writes.
    const coordinator = resourcesFor(this.store)
    if (options?.runtime) { assertWork(); if (!options.develop) this.checkWait(base) }
    if (base.mode === 'host' && base.claims.some(c => c.write)) {
      const bootstrap = coordinator.acquire(base, () => { assertWork(); return true })
      try {
        assertWork()
        coordinator.assert(bootstrap)
        mkdirSync(directory, { recursive: true })
        base = this.intent(id, messageId, owner, projectId, mode, networkAccess, options?.runtime)
        if (base.root !== bootstrap.claims[0]?.path) throw new Error('本段对话工作区创建期间路径发生变化。')
      } finally { coordinator.finish(bootstrap) }
    }
    const valid = () => { assertWork(); return true }
    if (readOnly && base.claims.some(c => c.stable)) {
      // Observe queued writers and revalidate the original application, then drop the
      // admission lock. Coordination and model latency must never hold a project lease.
      const admission = coordinator.acquire(base, valid)
      coordinator.finish(admission)
      base = { ...base, claims: [] }
    }
    const granted = readOnly ? [] : options?.develop && options.inputPaths ? normalizeWorkspaceInputs(options.inputPaths) : ['.']
    if (options?.develop) {
      if (!chat && !task) throw new Error('本段对话缺少有效输入，未准备工作区。')
      for (const path of granted) projectFileScope(base.root, path)
      base.authorization = JSON.stringify([base.authorization, granted])
    }
    // The owner of a direct turn holds one project-wide lease through tool shutdown
    // and file-change capture. The channel can only narrow that lease.
    const lease = options?.develop && !coordinator.ready(base, valid) ? await coordinator.wait(base, signal, assertWork)
      : base.claims.length ? coordinator.acquire(base, valid) : undefined
    const channel = new ResourceChannel(this.store, base, signal, () => {
      if (!options?.runtime || !chat && !task) throw new Error('缺少正在运行的对话，不允许执行工具。')
      assertWork()
    }, lease, () => granted, options?.develop)
    this.turns.set(messageId, { lease, channel, direct: options?.develop ? assertWork : undefined })
    try {
      if (lease) this.turns.get(messageId)!.finish = suspendDeliveries(this.store, lease)
      if (options?.runtime) {
        await verifyEnvironment(project?.environment ?? { kind: 'local' }, directory, readOnly, networkAccess, signal)
        assertWork()
      }
    } catch (error) { this.release(messageId); throw error }
    const files = readOnly ? { event() {}, finish: () => undefined }
      : observeFileChanges(this.store, id, owner, { directory, environment: project?.environment, ...options?.develop && { direct_workspace: true, resourcePaths: granted } })
    const assertTurn = () => {
      if (signal.aborted) throw new Error('本段对话已停止。')
      if (this.turns.get(messageId)?.channel !== channel) throw new Error('本段对话的工具会话已结束。')
      if (lease) coordinator.assert(lease)
      if (options?.runtime) assertWork()
    }
    // AGY's session media is outside the authorized project directory.
    const agyImages = !!chat && options?.runtime === 'antigravity_cli' && networkAccess && !options.develop && project?.environment?.kind !== 'docker'
    const request: NativeSession['request'] = async (method, params, requestSignal) => {
      const lifetime = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal
      lifetime.throwIfAborted()
      signal.throwIfAborted()
      const tool = String(params.tool ?? params.tool_name ?? '')
      const image = options?.runtime === 'antigravity_cli' && tool === 'generate_image'
      if (image && !agyImages) return { decision: 'decline' }
      const permissions = method === 'item/permissions/requestApproval'
      const policy = method === 'item/tool/requestUserInput' ? undefined : scopeReview(
        project?.working_directory && project.environment?.kind !== 'docker' ? directory : undefined,
        method, params, selected, networkAccess)
      if (permissions && (!networkAccess && (params.permissions as { network?: unknown } | undefined)?.network ||
          readOnly && policy?.scope !== 'network')) return { permissions: {}, scope: 'turn' }
      if (!networkAccess && (params.networkApprovalContext || params.kind === 'fetch'
        || /^(websearch|webfetch|searchweb|readurlcontent|readurl|fetchurl)$/i.test(tool.replace(/[-_ ]/g, '')))) return { decision: 'decline' }
      const webSearch = policy?.scope === 'network'
      if (options?.runtime && readOnly && method !== 'item/tool/requestUserInput' && !webSearch && !image &&
          !['read', 'search', 'think'].includes(String(params.kind))) return { decision: 'decline' }
      if (delegationTool(tool)) return { decision: 'decline' }
      assertTurn()
      if (webSearch) return nativeApproval(method, params, true)
      if (!permissions && !['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/tool/requestUserInput'].includes(method))
        return Promise.reject(new Error('本段对话尚未接入此原生交互协议，未自动批准。'))
      if (method === 'item/tool/requestUserInput') params = { questions: UserQuestionsSchema.parse(params.questions) }
      else if (policy?.decision === 'approve') {
        files.event('tool.approval', { method, ...params })
        return nativeApproval(method, params, true)
      } else if (selected === 'auto') params = { ...params, review: policy }
      const response = await this.askOwner(id, messageId, owner, method, params, lifetime)
      if (response === undefined) return
      lifetime.throwIfAborted()
      assertTurn()
      if ((response as { decision?: string } | undefined)?.decision === 'accept') files.event('tool.approval', { method, ...params })
      return response
    }
    const session: NativeSession = { directory, ...options?.develop ? { resourcePaths: [...granted], direct_workspace: true, host_review: true } : readOnly ? { resourcePaths: [] } : {},
      ...agyImages && { agy_chat_images: true as const },
      resource: channel.handle, resourceBoundary: 'workspace', permission_mode: readOnly && selected === 'full' ? 'ask' : selected,
      file_permission_mode: selected, no_subagents: true, read_only: readOnly, network_access: networkAccess, finish_files: files.finish,
      assertWork: assertTurn,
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
    // Only a live host-bound project read can create this card. Native RPCs are
    // still checked against the restricted method list in request() above.
    if (readOnly && project?.working_directory && options?.runtime) session.review_read = this.bindRead(id, messageId, owner, signal, () => {
      assertTurn()
      if (options.runtime === 'antigravity_cli' && !session.agy_read) throw new Error('本次读取审批已失效。')
    })
    return session
  }
}
