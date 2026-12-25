/** Reuse native history within one task/work item. The current invocation still owns its permissions. */
import { bindRuntime, finishRuntime, runtimePool } from './runtime-pool.ts'
import type { Store } from '../app/store.ts'
import type { AgentProfile } from './configuration-model.ts'
import { randomUUID } from 'node:crypto'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { digest } from './engine.ts'
import { agyTools } from '../executor/adapters/agy-tool-policy.ts'
import { isApiRuntime, type RuntimeId } from './model.ts'
import type { MemoryEntry, MemorySummary } from './memory-model.ts'
import { attachmentDeliveryKey, inlineDelivery, NativeSessionMismatch, pendingAttachments, trackNativePrompt, trackNativeRuleScope, type AttachmentDelivery, type NativePromptDelivery, type NativePromptSummary } from '../executor/adapters/native-session.ts'
import { contextDeltaProtocol, prepareContextDelta, type ContextDelivery } from './native-context-delta.ts'
import { memorySubject } from './memory-source.ts'
import { projectToolAudit, TOOL_AUDIT_LIMIT } from './tool-audit-projection.ts'
import { projectRepeatedContext } from './prompt-references.ts'

interface ResultHistory { input_id: string; history_results?: string[]; skill_results?: string[]; project_probe_results?: string[]; planning_web_results?: string[] }

type Representation = 'raw' | 'tool_summary' | 'tool_index'
interface DeliveredEntry { fingerprint: string; representation: Representation; version: number }
interface MemoryDelivery {
  version: 1
  entries: Record<number, DeliveredEntry>
  summaries: Record<string, string>
}

function inTranscript(entry: MemoryEntry, runtime: RuntimeId, thread?: string) {
  if (!thread || entry.thread_id !== thread || entry.native_history?.runtime !== runtime) return false
  switch (entry.native_history.source) {
    case 'output': return ['model.output', 'conversation.reply', 'agent.reply'].includes(entry.kind) && !entry.blocks?.length && !entry.file_changes_ref
    case 'tool': return ['planning.native_tool', 'discussion.native_tool'].includes(entry.kind)
    case 'steering': return ['conversation.user', 'user.message'].includes(entry.kind)
    default: return false
  }
}

/** Work on a per-call copy. It becomes durable only with the successful thread receipt. */
function prepareMemory(store: Store, taskId: string, value: Record<string, unknown>, previous: MemoryDelivery | undefined, runtime: RuntimeId, thread?: string) {
  const current: MemoryDelivery = { version: 1, entries: { ...previous?.entries }, summaries: { ...previous?.summaries } }
  const covered = new Set<number>()
  let toolBudget = TOOL_AUDIT_LIMIT
  for (const name of ['memory', 'memory_context']) {
    const memory = value[name] as { recent?: (MemoryEntry & { representation?: Representation; representation_version?: number })[]
      summaries?: MemorySummary[]; continued_session?: boolean; tool_audit?: unknown } | undefined
    if (!Array.isArray(memory?.recent)) continue
    if (thread) memory.continued_session = true
    memory.recent = memory.recent.filter(entry => {
      if ((entry.representation ?? 'raw') === 'raw' && entry.task_group_id === taskId && inTranscript(entry, runtime, thread)) {
        const original = store.memory.entries.get(entry.seq)
        if (original && digest(original) === digest(entry)) return false
      }
      return true
    })
    if (memorySubject(store, taskId)) {
      const projected = projectToolAudit(memory.recent, taskId, entry => {
        const original = store.memory.entries.get(entry.seq)
        return entry.task_group_id === taskId && ['', '@master'].includes(entry.scope) && !!original && digest(original) === digest(entry)
      }, entry => previous?.entries[entry.seq]?.fingerprint === digest(entry), toolBudget)
      toolBudget -= projected.length
      memory.recent = projected.entries; memory.tool_audit = projected.audit
    }
    memory.recent = memory.recent.filter(entry => {
      if (!Number.isSafeInteger(entry?.seq) || entry.seq <= 0) return true
      const representation = entry.representation ?? 'raw', version = entry.representation_version ?? 1
      const fingerprint = digest(entry), prior = previous?.entries[entry.seq]
      if (prior?.fingerprint === fingerprint && prior.representation === representation && prior.version === version) return false
      current.entries[entry.seq] = { representation, version, fingerprint }
      return true
    })
    if (Array.isArray(memory.summaries)) memory.summaries = memory.summaries.filter(summary => {
      if (!summary?.id) return true
      const fingerprint = digest(summary)
      if (previous?.summaries[summary.id] === fingerprint) return false
      current.summaries[summary.id] = fingerprint
      for (const seq of summary.source_ids ?? []) covered.add(seq)
      return true
    })
  }
  for (const seq of covered) delete current.entries[seq]
  return current
}

/** Only offer history when another accessible source exists; never infer this from user wording. */
export function hasProjectHistory(store: Store, current: { id: string; owner: string; project_id?: string }): boolean {
  if (!current.project_id) return false
  const project = store.cluster.projects.get(current.project_id)
  if (!project || project.deleted_at || project.owner !== current.owner) return false
  return !!store.db.prepare(`SELECT 1 FROM (
    SELECT id,value FROM cluster_task_group WHERE json_extract(value,'$.deleted_at') IS NULL
    UNION ALL SELECT json_extract(value,'$.id'),value FROM kv WHERE key GLOB 'master-chat:*'
      AND json_extract(value,'$.task_id') IS NULL AND json_extract(value,'$.history_task_id') IS NULL
  ) g WHERE g.id<>? AND json_extract(g.value,'$.owner')=? AND json_extract(g.value,'$.project_id')=?
    AND (EXISTS (SELECT 1 FROM cluster_memory_entry e WHERE e.group_id=g.id AND json_extract(e.value,'$.kind')<>'history.query')
      OR EXISTS (SELECT 1 FROM kv m WHERE m.key GLOB 'master-chat-message:*' AND json_extract(m.value,'$.conversation_id')=g.id)) LIMIT 1`)
    .get(current.id, current.owner, current.project_id)
}

// A logical chat can span several native bindings. Never freeze permissions, runtime or host protocols.
type ChatRules = Pick<AgentProfile, 'agent_md' | 'skills' | 'skill_ids'>
export function pinChatRules(store: Store, scope: string, agent: ChatRules): ChatRules {
  const key = 'cluster-chat-rules:' + scope
  const saved = store.get<ChatRules>(key)
  if (saved) return { agent_md: saved.agent_md, skills: saved.skills, skill_ids: saved.skill_ids }
  const rules = { agent_md: agent.agent_md, skills: agent.skills, skill_ids: agent.skill_ids ?? [] }
  store.set(key, rules)
  return rules
}
export function persistentReasoner(store: Store, scope: string, reasoner: Reasoner): Reasoner {
  return { supportsSteering: reasoner.supportsSteering, capabilities: reasoner.capabilities, async run(role, input, schema, signal, configuration, session, observe) {
    const scopeTaskId = scope.split(':')[0]
    if (configuration && scopeTaskId && !configuration.task_id) configuration = { ...configuration, task_id: scopeTaskId }
    if (role === 'orchestrator' && configuration?.prompt_purpose === 'chat') {
      const agent = configuration.agent
      let rules = store.get<ChatRules>('cluster-chat-rules:' + scope)
      if (!rules) {
        // Pre-snapshot chats cannot recover historical custom text from prompt fingerprints.
        const existing = session?.resumed_thread || store.get('master-chat:' + scope.split(':')[0])
          || store.keys('cluster-runtime-session:' + scope + ':').length
        rules = pinChatRules(store, scope, existing ? { agent_md: '', skills: [], skill_ids: [] } : agent)
      }
      configuration = { ...configuration, agent: { ...agent, agent_md: rules.agent_md, skills: rules.skills, skill_ids: rules.skill_ids } }
    }
    if (!configuration) return reasoner.run(role, input, schema, signal, configuration, session, observe)
    const { chat_origins: origins, ...adapterConfig } = configuration
    configuration = adapterConfig
    let value: Record<string, unknown> | undefined
    try {
      const parsed = JSON.parse(input)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed
    } catch { /* Unstructured user text is never treated as a host instruction template. */ }
    if (isApiRuntime(configuration.agent.runtime)) {
      if (session?.resumed_thread !== undefined || configuration.ticket_id && value?.require_resume)
        throw new Error('模型 API 不支持续接原生会话，未执行替代调用。')
      runtimePool(store)?.invalidate(scope)
      const config = { ...configuration }
      bindRuntime(store, config, scope, 'http')
      if (value && projectRepeatedContext(value, configuration.input_id)) input = JSON.stringify(value)
      return reasoner.run(role, input, schema, signal, config, session, observe)
    }
    // AGY session/load can restore the old agent despite --agent. Never inherit a
    // pre-allowlist session or its context receipts. Other runtimes and workers keep their keys.
    const agyProfile = configuration.agent.runtime === 'antigravity_cli' && (!session || session.no_subagents)
      ? { version: 1, tools: session ? agyTools(session) : ['finish'] } : undefined
    // Reused native transcripts cannot retract notes and normally skip chat history.
    const conclusions = Array.isArray(value?.conversation)
      ? value.conversation.filter(row => row?.meeting_id).map(row => [row.meeting_id, row.conclusion_version])
      : []
    const memory = (value?.memory_context ?? value?.memory) as { conclusion_seq?: number; effective_plan?: string } | undefined
    const taskConclusion = memory?.conclusion_seq
    const effectivePlan = memory?.effective_plan
    const meeting = configuration.prompt_purpose === 'meeting' || configuration.prompt_purpose === 'meeting_plan'
    // Only the persistence key omits the attempt. The actual input retains its full authorization.
    const authorization = value?.worker_authorization as Record<string, unknown> | undefined
    const worker = authorization?.valid === true && authorization.ticket_id && authorization.task_id
      && authorization.plan_hash && authorization.envelope_hash && authorization.grant_id
    const attempt = worker && typeof authorization?.assignment_id === 'string' ? authorization.assignment_id : undefined
    const binding = digest({ role,
      ...(conclusions.length ? { conclusions } : {}), ...(taskConclusion ? { taskConclusion } : {}),
      ...(effectivePlan ? { effectivePlan } : {}),
      ...(meeting ? { meeting: configuration.prompt_purpose, profile: configuration.agent } : {}),
      runtime: configuration.agent.runtime, path: configuration.runtime.path, agent: configuration.agent.id,
      ...(agyProfile ? { agyProfile } : {}),
      model: configuration.agent.model || configuration.runtime.model, directory: session?.directory, environment: session?.environment,
      read_only: session?.read_only, network_access: session?.network_access, no_subagents: session?.no_subagents, permission_mode: session?.permission_mode,
      purpose: session?.purpose, read_paths: session?.read_paths, text: !session,
      worker_authorization: worker ? { ...authorization, assignment_id: undefined } : authorization })
    const key = 'cluster-runtime-session:' + scope + ':' + binding
    const generationKey = 'cluster-runtime-generation:' + scope, generation = randomUUID()
    let saved = store.get<{ thread_id: string; assignment_id?: string; memory_delivery?: MemoryDelivery; completed?: boolean; attachment_policy?: number;
      attachment_history?: boolean; input_turn?: string; input_batch?: string; attachment_requests?: string[]; result_history?: ResultHistory;
      chat_prefix?: { length: number; hash: string }; delivered_attachments?: AttachmentDelivery[];
      context_delivery?: ContextDelivery; context_scene?: string;
      prompt?: NativePromptSummary; static_context?: string; worker_context?: string; input_instructions?: Record<string, string> }>(key)
    // A late completion must never replace a newer binding or its successful delivery receipts.
    let expectedState = JSON.stringify(saved)
    const saveIfCurrent = (next: NonNullable<typeof saved>) => store.atomic(() => {
      if (store.get(generationKey) !== generation || JSON.stringify(store.get(key)) !== expectedState) return
      if (attempt) next.assignment_id = attempt
      store.set(key, next)
      expectedState = JSON.stringify(next)
      return true
    })
    const context = configuration.attachment_context
    // A new logical input must not keep billing archived images, PDF pages or document bodies.
    // Rotate only here, after the previous call has ended; live steering keeps its original turn.
    const retired = !!(context && saved && (saved.attachment_history && (saved.input_turn !== context.turn || !!context.batch && saved.input_batch !== context.batch)
      || context.archived && saved.attachment_policy !== 1))
    if (retired) saved = undefined
    const sameAttempt = attempt && saved?.assignment_id === attempt
    const requested = worker ? sameAttempt ? saved?.thread_id : session?.resumed_thread
      : session?.resumed_thread ?? saved?.thread_id
    const resumedThread = retired || (worker || effectivePlan || meeting) && saved?.thread_id !== requested ? undefined : requested
    // An explicit worker resume is tied to the original authorization and runtime.
    // Never replace it with a new thread or displace a currently active generation.
    if ((worker || configuration.ticket_id) && (value?.require_resume || session?.resumed_thread !== undefined) &&
      (!worker || !resumedThread?.trim() || resumedThread !== session?.resumed_thread))
      throw new Error('原生会话绑定已变化，未创建替代会话，请核对已有文件后再恢复。')
    store.set(generationKey, generation)
    const staticContext = digest({ role, purpose: configuration.prompt_purpose, mode: configuration.mode, agent: configuration.agent,
      protocol: configuration.context_protocol, schema, binding, visible: !!configuration.visible_output })
    const continued = saved?.completed && saved.thread_id === resumedThread
    const workerContext = value?.worker_authorization ? staticContext : undefined
    const restoreWorker = !!workerContext && saved?.worker_context !== workerContext
    const contextScene = digest({ role, purpose: configuration.prompt_purpose, mode: configuration.mode })
    const promptDelivery: NativePromptDelivery = { previous: continued ? saved?.prompt : undefined }
    const previousMemory = continued && !restoreWorker && saved?.memory_delivery?.version === 1 ? saved.memory_delivery : undefined
    let memoryDelivery = previousMemory
    let contextDelivery: ContextDelivery | undefined
    let chatPrefix: { length: number; hash: string } | undefined
    if (value) {
      memoryDelivery = prepareMemory(store, scope.split(':')[0]!, value, previousMemory, configuration.agent.runtime, continued ? resumedThread : undefined)
      if (!meeting && value.purpose === 'chat' && Array.isArray(value.conversation)) {
        const history = value.conversation, prior = continued && saved?.chat_prefix
        chatPrefix = { length: history.length, hash: digest(history) }
        // A binding can be dormant while another permission mode, model or API receives new turns.
        // Skip only the exact prefix already sent and rows confirmed by this native thread.
        if (prior && prior.length <= history.length && digest(history.slice(0, prior.length)) === prior.hash) {
          value.conversation = history.slice(prior.length).filter((_, i) => origins?.[prior.length + i] !== resumedThread)
        }
      }
      projectRepeatedContext(value, configuration.input_id)
      contextDelivery = prepareContextDelta(value, continued && !restoreWorker && saved?.context_scene === contextScene ? saved.context_delivery : undefined, configuration.input_id)
      input = JSON.stringify(value)
    }
    let started: string | undefined, attachmentHistory = !!(continued && saved?.attachment_history)
    const requests = new Set(continued && saved?.input_turn === context?.turn ? saved?.attachment_requests ?? [] : [])
    const request = context && digest([context.request, inlineDelivery(configuration.attachments)])
    const delivered = new Map((continued ? saved?.delivered_attachments ?? [] : []).map(item => [attachmentDeliveryKey(item), item]))
    const attachments = pendingAttachments(configuration.attachments, delivered)
    attachmentHistory ||= !!attachments?.length
    const remember = (thread_id: string) => {
      if (typeof thread_id !== 'string' || !thread_id.trim() || (started || resumedThread) && thread_id !== (started || resumedThread)) throw new NativeSessionMismatch()
      started = thread_id
      if (!signal.aborted && saved?.thread_id !== thread_id) saveIfCurrent({ thread_id })
    }
    const native = session ? { ...session, resumed_thread: resumedThread,
      event(type: string, data: Record<string, unknown>, sourceThread?: string) {
        if (attempt && store.get(generationKey) !== generation) return
        if (type === 'session.started') {
          if (signal.aborted) return
          if (typeof data.thread_id !== 'string' || sourceThread !== undefined && sourceThread !== data.thread_id) throw new NativeSessionMismatch()
          remember(data.thread_id)
        }
        const expected = started || resumedThread
        // Some transports report the turn and final result separately. A
        // conflicting receipt invalidates an earlier successful load.
        if (worker && expected && (type === 'session.turn' || type === 'native.result') &&
          (data.thread_id !== undefined && data.thread_id !== expected || sourceThread !== undefined && sourceThread !== expected))
          throw new NativeSessionMismatch()
        session.event(type, data, sourceThread && (!expected || expected === sourceThread) ? sourceThread : undefined)
      } } : undefined
    const base = { ...configuration, attachments, context_protocol: [configuration.context_protocol, contextDeltaProtocol(value)].filter(Boolean).join('\n') }
    const config = session ? base : { ...base,
      text_session: { id: resumedThread, key: digest([scope, binding]).slice(7), started: remember } }
    trackNativePrompt(config, promptDelivery)
    trackNativeRuleScope(config, scope, binding)
    let completedThread: string | undefined
    const receipts: { thread: string; items: AttachmentDelivery[] }[] = []
    const mergeReceipts = (thread: string) => {
      for (const receipt of receipts) if (receipt.thread === thread)
        for (const item of receipt.items) delivered.set(attachmentDeliveryKey(item), item)
    }
    if (!scope.endsWith(':attachment-reader') && !['format_correction', 'project_memory', 'self_check', 'memory', 'permission_review', 'attachment_read'].includes(config.prompt_purpose ?? ''))
      bindRuntime(store, config, scope, digest([binding, staticContext]), resumedThread)
    let reusable = false
    try {
      const result = await reasoner.run(role, input, schema, signal, config, native, turn => observe?.(turn && {
        ...turn, steer: async (text, files) => {
          if (files?.length) attachmentHistory = true
          const receipt = await (files?.length ? turn.steer(text, files) : turn.steer(text))
          const accept = (ack: import('../executor/adapters/codex-reasoner.ts').SteeringDelivery) => {
            if (ack.state !== 'delivered' || signal.aborted) return
            // Accept only representations of the exact files supplied to this live turn.
            const offered = new Set(inlineDelivery(files).map(attachmentDeliveryKey))
            const items = (ack.delivered_attachments ?? []).filter(item => offered.has(attachmentDeliveryKey(item)))
            receipts.push({ thread: turn.thread_id, items })
            if (completedThread === turn.thread_id) {
              mergeReceipts(completedThread)
              const current = store.get<NonNullable<typeof saved>>(key)
              if (current?.thread_id === completedThread && current.completed)
                saveIfCurrent({ ...current, delivered_attachments: [...delivered.values()] })
            }
          }
          if (receipt.state === 'delivered') accept(receipt)
          // Observe without awaiting or changing the original promise's rejection semantics.
          if (receipt.confirmation) void receipt.confirmation.then(accept, () => {}).catch(() => {})
          return receipt
        },
      }))
      if (signal.aborted && !worker) return result
      if (typeof result.thread_id !== 'string' || !result.thread_id.trim() || (started || resumedThread) && result.thread_id !== (started || resumedThread))
        throw new NativeSessionMismatch()
      if (signal.aborted) return result
      if (request && attachments?.length) requests.add(request)
      const files = (value?.native_file_context as { files?: { id: string; sha256: string; path?: string }[] } | undefined)?.files
      const pathRefs: AttachmentDelivery[] = Array.isArray(files) ? files.filter(file => file.path && file.id && file.sha256)
        .map(file => ({ id: file.id, sha256: file.sha256, representation: 'path_index' })) : []
      for (const item of [...inlineDelivery(attachments), ...pathRefs]) delivered.set(attachmentDeliveryKey(item), item)
      completedThread = result.thread_id
      mergeReceipts(completedThread)
      const committed = saveIfCurrent({ thread_id: result.thread_id, completed: true, chat_prefix: chatPrefix, memory_delivery: memoryDelivery, context_delivery: contextDelivery, context_scene: contextScene,
        delivered_attachments: [...delivered.values()],
        attachment_policy: 1, attachment_history: attachmentHistory, input_turn: context?.turn, input_batch: context?.batch, attachment_requests: [...requests],
        prompt: promptDelivery.delivered?.thread_id === result.thread_id ? promptDelivery.delivered : undefined,
        static_context: staticContext, worker_context: workerContext })
      reusable = !!committed && result.native_output !== false && !attachmentHistory && !pathRefs.length
      return result
    } finally { await finishRuntime(config, reusable && !signal.aborted) }
  } }
}
