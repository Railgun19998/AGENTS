/** Reuse native history within one task/work item. The current invocation still owns its permissions. */
import { bindRuntime, finishRuntime, observeWorkerExit, runtimePool } from './runtime-pool.ts'
import type { Store } from '../app/store.ts'
import type { ReasoningConfiguration } from './configuration-model.ts'
import { randomUUID } from 'node:crypto'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { digest } from './engine.ts'
import { agyCanAsk, agyScopedProfile, agyTools } from '../executor/adapters/agy-tool-policy.ts'
import { isApiRuntime, type RuntimeId } from './model.ts'
import type { MemoryEntry, MemorySummary } from './memory-model.ts'
import { attachmentDeliveryKey, EphemeralLeaseMiss, inlineDelivery, NativeSessionUnavailable, NativeSessionMismatch, pendingAttachments, trackNativePrompt, trackNativeRuleScope, type AttachmentDelivery, type NativePromptDelivery, type NativePromptSummary, type NativeSession } from '../executor/adapters/native-session.ts'
import { contextDeltaProtocol, prepareContextDelta, type ContextDelivery } from './native-context-delta.ts'
import { memorySubject } from './memory-source.ts'
import { projectToolAudit, TOOL_AUDIT_LIMIT } from './tool-audit-projection.ts'
import { projectRepeatedContext } from './prompt-references.ts'
import { previousWorkerBinding, workerTurnIds } from './worker-continuation.ts'
import { assertDelegationSettled } from './native-delegation.ts'
import { HOST_RULE_VERSION, hostRules } from './host-rules.ts'
import { exposedName } from './tool-names.ts'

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

type BindingSession = Pick<NativeSession, 'directory' | 'environment' | 'read_only' | 'network_access' | 'no_subagents' | 'permission_mode' | 'file_permission_mode' | 'purpose' | 'read_paths' | 'resumed_thread' | 'effective_plan' | 'peer_answer' | 'formal_worker' | 'investigation_policy' | 'investigation_tools' | 'compatibility_read' | 'agy_read' | 'agy_chat_images' | 'claude_read' | 'dsh_files' | 'delegation_policy' | 'host_tools' | 'readonly_commands' | 'isolated_workspace' | 'direct_workspace' | 'resourcePaths'> & {
  preview_read_policy?: 'agy' | 'dsh' | 'claude'
  preview_isolated_workspace?: boolean
}
type SavedSession = { thread_id: string; turn_id?: string; assignment_id?: string; memory_delivery?: MemoryDelivery; completed?: boolean; attachment_policy?: number;
  attachment_history?: boolean; input_turn?: string; input_batch?: string; attachment_requests?: string[]; result_history?: ResultHistory;
  chat_prefix?: { length: number; hash: string }; delivered_attachments?: AttachmentDelivery[]; unconfirmed_attachments?: AttachmentDelivery[];
  context_delivery?: ContextDelivery; context_scene?: string;
  prompt?: NativePromptSummary; static_context?: string; worker_context?: string; input_instructions?: Record<string, string>
  /** Transport identity only. Never used for authorization or prompt deduplication. */
  transport_binding?: string; dsh_preset?: string; codex_direct_files?: true }

const bindingFailures = {
  authorization: '授权信息不完整或运行时不支持续接',
  conflict: '存在冲突的历史记录',
  incomplete: '原会话的完成回执不完整',
  missing: '当前执行范围没有匹配的记录',
  mismatch: '原会话编号不匹配',
}

/** A failed host binding check before a worker session can be resumed. */
export class WorkerResumeBindingError extends Error {
  constructor(readonly reason: keyof typeof bindingFailures) {
    super(`原生会话绑定校验失败，${bindingFailures[reason]}。未创建替代会话，请核对已有文件后再恢复。`)
  }
}

/** Side-effect-free. Preflight and dispatch must agree on every authorization and history boundary. */
function resolveSessionBinding(store: Store, scope: string, role: Parameters<Reasoner['run']>[0], configuration: ReasoningConfiguration,
  session: BindingSession | undefined, value: Record<string, unknown> | undefined, dynamicHostTools = false) {
  // AGY session/load can restore the old agent despite --agent. Never inherit a
  // pre-allowlist session or its context receipts. Other runtimes and workers keep their keys.
  const guardedRead = session?.agy_read ? 'agy' : session?.dsh_files ? 'dsh' : session?.claude_read ? 'claude' : session?.preview_read_policy
  // Only reconstruct the profile key. A preview cannot confer an executable workspace grant.
  const profileSession = session?.preview_isolated_workspace ? { ...session, isolated_workspace: true } : session
  const agyProfile = configuration.agent.runtime === 'antigravity_cli' && (!profileSession || agyScopedProfile(profileSession))
    // session/load retains the old AGY Agent even if --agent selects a new profile.
    ? { version: 4,
      tools: profileSession ? agyTools(profileSession, configuration, guardedRead === 'agy') : agyCanAsk(undefined, configuration) ? ['finish', 'ask_question'] : ['finish'] } : undefined
  // Reused native transcripts cannot retract notes and normally skip chat history.
  const conclusions = Array.isArray(value?.conversation)
    ? value.conversation.filter(row => row?.meeting_id).map(row => [row.meeting_id, row.conclusion_version])
    : []
  const memory = (value?.memory_context ?? value?.memory) as { conclusion_seq?: number; effective_plan?: string } | undefined
  const taskConclusion = memory?.conclusion_seq
  const effectivePlan = memory?.effective_plan ?? session?.effective_plan
  const meeting = configuration.prompt_purpose === 'meeting' || configuration.prompt_purpose === 'meeting_plan'
  // Only the persistence key omits the attempt. The actual input retains its full authorization.
  const authorization = value?.worker_authorization as Record<string, unknown> | undefined
  const worker = !!(authorization?.valid === true && authorization.ticket_id && authorization.task_id
    && authorization.plan_hash && authorization.envelope_hash && authorization.grant_id)
  const attempt = worker && typeof authorization?.assignment_id === 'string' ? authorization.assignment_id : undefined
  const explicit = (worker || configuration.ticket_id) && (value?.require_resume || session?.resumed_thread !== undefined)
  const retainedAnswer = session?.peer_answer && configuration.ticket_id &&
    store.tickets.get(configuration.ticket_id)?.assignments.at(-1)?.native?.execution?.grant_id !== authorization?.grant_id
  // Worker CLI adapters treat missing and empty read_paths as no extra access. Adding a file
  // to the task archive changes the attachment wrapper even when this worker selected none.
  const emptyPaths = worker && session && (session.read_paths === undefined || session.read_paths.length === 0)
  // Changing speed or effort replaces the resident process, but the same model
  // can resume its thread. Only bind the profile fields that define the Agent.
  const { name, description, agent_md, skills, prompts, skill_ids } = configuration.agent
  const fields = { role,
    ...(conclusions.length ? { conclusions } : {}), ...(taskConclusion ? { taskConclusion } : {}),
    ...(effectivePlan ? { effectivePlan } : {}),
    ...(meeting ? { meeting: configuration.prompt_purpose } : {}),
    // Immutable native profiles cannot retract a Skill, persona or obsolete tool contract.
    // Approved workers keep the authorization key for strict continuations and refresh
    // their prompt on the original thread (staticContext below).
    ...(!worker ? { rules: HOST_RULE_VERSION, profile: { name, description, agent_md, skills, prompts, skill_ids }, output: configuration.output_mode,
      readonly_commands: session?.readonly_commands, host_tools: session?.host_tools?.identity } : {}),
    runtime: configuration.agent.runtime, path: configuration.runtime.path, agent: configuration.agent.id,
    ...(agyProfile ? { agyProfile } : configuration.ask_user ? { interactive: true } : {}),
    ...(guardedRead ? { guardedRead } : {}),
    ...(!worker && session?.isolated_workspace && { isolated_workspace: true }),
    ...(!worker && session?.direct_workspace && { direct_workspace: true, direct_turn: configuration.input_id, resourcePaths: session.resourcePaths }),
    ...(session?.compatibility_read ? { compatibility: session.compatibility_read.identity } : {}),
    ...(session?.investigation_tools ? { investigation: session.investigation_tools.identity } : {}),
    ...(session?.investigation_policy ? { investigation_policy: session.investigation_policy } : {}),
    // Preserve the approved binding of existing workers without recreating executable child tools.
    ...(session?.delegation_policy ? { delegation: session.delegation_policy } : {}),
    model: configuration.agent.model || configuration.runtime.model, directory: session?.directory, environment: session?.environment,
    read_only: session?.read_only, network_access: session?.network_access, no_subagents: session?.no_subagents, permission_mode: session?.permission_mode,
    file_permission_mode: session?.file_permission_mode,
    purpose: session?.purpose, read_paths: emptyPaths ? undefined : session?.read_paths, text: !session,
    worker_authorization: worker ? { ...authorization, assignment_id: undefined } : authorization }
  const prefix = 'cluster-runtime-session:' + scope + ':'
  // Old workers already bound the permission in the immutable envelope hash.
  // The CLI used 'ask' for a read-only full grant even before the split.
  const legacyMode = worker && !!session?.file_permission_mode && (
    session.file_permission_mode === session.permission_mode ||
    session.read_only && session.permission_mode === 'ask' && session.file_permission_mode === 'full')
  function lookup(key: string, identity: Record<string, unknown>) {
    const candidates = [identity]
    if (legacyMode) candidates.push({ ...identity, file_permission_mode: undefined })
    if (emptyPaths) candidates.push(...candidates.map(row => ({ ...row, read_paths: [] })))
    let match: { binding: string; saved: SavedSession } | undefined
    for (const candidate of candidates) {
      const binding = digest(candidate), saved = store.get<SavedSession>(key + binding)
      if (!saved) continue
      if (match && explicit) throw new WorkerResumeBindingError('conflict')
      match ??= { binding, saved }
    }
    return match
  }
  // Keep the original key. Never splice receipts from different generations.
  const current = lookup(prefix, fields)
  const binding = current?.binding ?? digest(fields)
  let saved = current?.saved
  const expectedState = JSON.stringify(saved)
  // The first supplement has its own ticket and persistence key. Even when
  // paging the new report, never let that key stand in for its verified source.
  const ticket = attempt && explicit && !session?.peer_answer && configuration.ticket_id
    ? store.tickets.get(configuration.ticket_id) : undefined
  const round = ticket?.cluster?.supplement?.round
  const supplement = ticket && round && ticket.assignments.length === 1 && ticket.assignments[0]?.resumeSourceId === round.assignment_id
  if (supplement && (configuration.ticket_id !== authorization?.ticket_id ||
      configuration.task_id && configuration.task_id !== authorization?.task_id ||
      !session?.resumed_thread || saved && saved.assignment_id !== attempt))
    throw new WorkerResumeBindingError('conflict')
  // A new grant gets its own key. An earlier receipt may seed an explicit continuation,
  // but it never suppresses the current work item, failure evidence or scope.
  let rebound = false
  if (worker && explicit && (!saved || retainedAnswer || supplement) && session?.resumed_thread && authorization &&
      configuration.ticket_id === authorization.ticket_id && (!configuration.task_id || configuration.task_id === authorization.task_id)) {
    const old = previousWorkerBinding(store, scope, role, configuration.agent.id, session.resumed_thread, authorization, session.peer_answer)
    if ((retainedAnswer || supplement) && !old) throw new WorkerResumeBindingError('authorization')
    if (old) {
      const priorFields = { ...fields, effectivePlan: old.effectivePlan, worker_authorization: old.authorization }
      const priorPrefix = 'cluster-runtime-session:' + old.scope + ':'
      const original = lookup(priorPrefix, priorFields)?.saved
      if (!original) throw new WorkerResumeBindingError('missing')
      if (original.assignment_id !== old.attempt) throw new WorkerResumeBindingError('conflict')
      if (original.thread_id !== session.resumed_thread) throw new WorkerResumeBindingError('mismatch')
      if (supplement && (!original.turn_id || original.turn_id !== old.verificationTurn))
        throw new WorkerResumeBindingError('mismatch')
      if (old.completed && !original.completed || (retainedAnswer || supplement) && original.unconfirmed_attachments?.length)
        throw new WorkerResumeBindingError('incomplete')
      // Every question still depends on the original completed receipt.
      // The current key holds only updates made under the new grant.
      if (!saved) { saved = original; rebound = true }
    }
  }
  const context = configuration.attachment_context
  // Ordinary turns rotate away from old attachments. An explicit worker continuation
  // must instead revalidate the exact thread and discard untrusted context optimizations.
  const rotate = !!(context && saved && (saved.attachment_history && (saved.input_turn !== context.turn || !!context.batch && saved.input_batch !== context.batch)
    || context.archived && saved.attachment_policy !== 1))
  // Input-scoped investigation/chat tools retire with their process. Direct
  // worker file tools are rebound later, after validating the current grant.
  const ephemeral = configuration.agent.runtime === 'codex_app_server' && (!!session?.investigation_tools || dynamicHostTools)
  const warm = ephemeral && saved?.completed && (!session?.investigation_tools || configuration.input_id && saved.input_turn === configuration.input_id)
    && runtimePool(store)?.resident(scope, saved.thread_id)
  const retired = ephemeral && !warm || rotate && !(worker && explicit)
  if (retired) saved = undefined
  const sameAttempt = attempt && saved?.assignment_id === attempt
  const requested = worker ? sameAttempt ? saved?.thread_id : session?.resumed_thread
    : session?.resumed_thread ?? saved?.thread_id
  const resumedThread = retired || (worker || effectivePlan || meeting) && saved?.thread_id !== requested ? undefined : requested
  if (explicit) {
    if (!worker) throw new WorkerResumeBindingError('authorization')
    if (!saved) throw new WorkerResumeBindingError('missing')
    if (!resumedThread?.trim() || resumedThread !== session?.resumed_thread) throw new WorkerResumeBindingError('mismatch')
  }
  const refresh = worker && (rebound || rotate || saved?.attachment_policy !== 1 || !!saved.unconfirmed_attachments?.length)
  return { binding, key: prefix + binding, saved, expectedState, worker, attempt, resumedThread, meeting, refresh }
}

const peerRestrictions = { read_only: true, network_access: false, no_subagents: true,
  permission_mode: 'ask' as const, file_permission_mode: 'ask' as const, delegation_policy: undefined }

function apiHistoryKey(scope: string, auth: Record<string, unknown>, role: string, agent: ReasoningConfiguration['agent']) {
  return 'cluster-runtime-session:' + scope + ':api:' + digest([auth, role, agent.id, agent.runtime])
}

/** Check the first dispatch of a new attempt without advancing the active generation. */
export function assertWorkerResumeBinding(store: Store, scope: string, role: Parameters<Reasoner['run']>[0], configuration: ReasoningConfiguration,
  session: BindingSession, authorization: Record<string, unknown>, effectivePlan?: string, forkSource?: string,
  originalAttempt?: string | { interrupted: string }): void {
  if (typeof authorization.ticket_id !== 'string' || !authorization.ticket_id ||
    configuration.ticket_id && configuration.ticket_id !== authorization.ticket_id) throw new WorkerResumeBindingError('authorization')
  if (isApiRuntime(configuration.agent.runtime)) {
    if (!session.peer_answer || !originalAttempt || originalAttempt !== authorization.assignment_id || !authorization.valid)
      throw new WorkerResumeBindingError('authorization')
    const saved = store.get<NonNullable<NativeSession['api_history']>>(apiHistoryKey(scope, authorization, role, configuration.agent))
    if (!saved?.messages.length || !saved.thread || saved.thread !== session.resumed_thread)
      throw new WorkerResumeBindingError('missing')
    return
  }
  const binding = resolveSessionBinding(store, scope, role, { ...configuration, ticket_id: authorization.ticket_id,
    attachment_context: configuration.attachment_context ?? { turn: 'resume', request: 'resume', archived: false } }, session,
    { worker_authorization: authorization, memory: { effective_plan: effectivePlan }, require_resume: true })
  if (originalAttempt) {
    const completed = typeof originalAttempt === 'string'
    if (binding.saved?.assignment_id !== (completed ? originalAttempt : originalAttempt.interrupted))
      throw new WorkerResumeBindingError('conflict')
    if (completed && !binding.saved.completed || session.peer_answer && binding.saved.unconfirmed_attachments?.length)
      throw new WorkerResumeBindingError('incomplete')
  }
  if (forkSource && (!binding.saved?.completed || binding.saved.assignment_id !== forkSource ||
    binding.saved.attachment_history || binding.saved.unconfirmed_attachments?.length))
    throw new WorkerResumeBindingError('mismatch')
}

// Transport payloads cannot assert a process identity or that a previous process was reused.
function hostSessionEvent(type: string, data: Record<string, unknown>, config?: ReasoningConfiguration, thread?: string) {
  if (type !== 'session.started' && type !== 'session.turn') return data
  const { process_instance: _instance, resident: _resident, session_action: _action, exit_confirmed: _exit, ...event } = data
  const lease = config && thread && (event.thread_id === undefined || event.thread_id === thread)
    ? observeWorkerExit(config, thread) : undefined
  return lease ? { ...event, thread_id: thread, ...lease } : event
}

// Keep only the verified IDs, never a live session, prompt, account or child process handle.
function workerRelease(store: Store, scope: string, taskId: string, ticketId: string, assignmentId: string,
  thread: string, runtime: RuntimeId, agentId: string) {
  return (instance: string) => {
    const group = store.cluster.groups.get(taskId), ticket = store.tickets.get(ticketId)
    const native = ticket?.assignments.find(item => item.id === assignmentId)?.native
    if (!group || group.deleted_at || ticket?.cluster?.taskGroupId !== group.id ||
        scope !== group.id + ':worker:' + agentId + ':' + ticket.cluster.stepId ||
        !native || native.runtime !== runtime || native.thread_id !== thread || native.exit_unknown) return
    store.cluster.events.add({ task_group_id: group.id, at: new Date().toISOString(), version: group.version,
      type: 'native.session.released', data: { ticket_id: ticketId, assignment_id: assignmentId, step_id: ticket.cluster.stepId,
        thread_id: thread, runtime, process_instance: instance, exit_confirmed: true } })
  }
}

export function persistentReasoner(store: Store, scope: string, reasoner: Reasoner,
  peerProcess?: (lease: { process_instance: string; resident: boolean }) => void): Reasoner {
  const bound: Reasoner = { supportsSteering: reasoner.supportsSteering, capabilities: reasoner.capabilities, async run(role, input, schema, signal, configuration, session, observe) {
    const scopeTaskId = scope.split(':')[0]
    if (configuration && scopeTaskId && !configuration.task_id) configuration = { ...configuration, task_id: scopeTaskId }
    if (store.db && session) assertDelegationSettled(store, scope)
    if ((session?.formal_worker || session?.peer_answer) && (!configuration || isApiRuntime(configuration.agent.runtime))) {
      const target = session
      session = { ...target, event(type, data, source) { target.event(type, hostSessionEvent(type, data), source) } }
    }
    if (!configuration) return reasoner.run(role, input, schema, signal, configuration, session, observe)
    const { chat_origins: origins, ...adapterConfig } = configuration
    configuration = adapterConfig
    let value: Record<string, unknown> | undefined
    try {
      const parsed = JSON.parse(input)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed
    } catch { /* Unstructured user text is never treated as a host instruction template. */ }
    // Build this per turn, after the history, investigation, records and file wrappers
    // have added their actual registrations. Never re-use an earlier tool list.
    if (value && session) {
      const registered = [...session.host_tools?.definitions ?? [], ...session.investigation_tools?.definitions ?? []]
      if (registered.length) {
        const runtime = configuration.agent.runtime
        value.available_tools = registered.map(tool => exposedName(runtime, tool))
        input = JSON.stringify(value)
      }
    }
    if (isApiRuntime(configuration.agent.runtime)) {
      const config = { ...configuration }
      runtimePool(store)?.invalidate(scope)
      bindRuntime(store, config, scope, 'http')
      if (value && projectRepeatedContext(value, configuration.input_id)) input = JSON.stringify(value)
      const auth = value?.worker_authorization as Record<string, unknown> | undefined
      if (session && auth?.valid === true && auth.assignment_id && configuration.ticket_id === auth.ticket_id &&
        auth.task_id === configuration.task_id && auth.grant_id && auth.envelope_hash && auth.plan_hash) {
        const key = apiHistoryKey(scope, auth, role, configuration.agent)
        const previous = store.get<NonNullable<NativeSession['api_history']>>(key)
        if (session.peer_answer) {
          if (!previous?.thread || !previous.messages.length) throw new NativeSessionUnavailable(session.resumed_thread ?? '')
          if (session.resumed_thread !== previous.thread) throw new NativeSessionMismatch()
        } else if (session.resumed_thread || value?.require_resume) throw new WorkerResumeBindingError('authorization')
        const api_history = previous ?? { messages: [] }
        const result = await reasoner.run(role, input, schema, signal, config, { ...session, ...session.peer_answer && peerRestrictions, api_history }, observe)
        if (api_history.thread && api_history.thread !== result.thread_id) throw new NativeSessionMismatch()
        if (!signal.aborted && api_history.messages.length && result.turn_id?.trim()) store.set(key, api_history)
        return result
      }
      if (session?.resumed_thread !== undefined || configuration.ticket_id && value?.require_resume)
        throw new Error('模型 API 不支持续接原生会话，未执行替代调用。')
      return reasoner.run(role, input, schema, signal, config, session, observe)
    }
    if (session?.peer_answer && value?.memory) {
      const auth = value.worker_authorization as Record<string, unknown> | undefined
      if (typeof auth?.plan_hash === 'string') value.memory = { effective_plan: auth.plan_hash }
    }
    const resolved = resolveSessionBinding(store, scope, role, configuration, session, value,
      !!(reasoner.capabilities?.host_tools && session?.host_tools))
    const { binding, key, saved, worker, attempt, resumedThread, meeting } = resolved
    // A result can be the first turn event. Reject replay before committing a
    // completion checkpoint, including a turn from an older approved revision.
    const pastTurns = worker && resumedThread && configuration.task_id && configuration.ticket_id
      ? workerTurnIds(store, configuration.task_id, configuration.ticket_id, resumedThread, attempt) : new Set<string>()
    // Paging a report inside one assignment may share its logical turn.
    if (worker && resumedThread && saved?.turn_id && (saved.assignment_id !== attempt || session?.peer_answer))
      pastTurns.add(saved.turn_id)
    const answering = session?.peer_answer
    if (answering && (!worker || !attempt || !resumedThread || !saved?.completed || saved.assignment_id !== attempt ||
      saved.unconfirmed_attachments?.length)) throw new WorkerResumeBindingError('mismatch')
    const excludedThread = session?.fresh_from_thread
    if (excludedThread && resumedThread === excludedThread) throw new NativeSessionMismatch()
    const context = configuration.attachment_context
    const generationKey = 'cluster-runtime-generation:' + scope, generation = randomUUID()
    // A late completion must never replace a newer binding or its successful delivery receipts.
    let expectedState = resolved.expectedState
    const saveIfCurrent = (next: NonNullable<typeof saved>, bindAttempt = true) => store.atomic(() => {
      if (store.get(generationKey) !== generation || JSON.stringify(store.get(key)) !== expectedState) return
      if (attempt && bindAttempt) next.assignment_id = attempt
      store.set(key, next)
      expectedState = JSON.stringify(next)
      return true
    })
    store.set(generationKey, generation)
    // A successful rebind may take the old resident process, but still uses a new authorization
    // key and a complete prompt. The pool also checks its native thread, runtime and static rules.
    const transportBinding = worker && resumedThread && saved?.transport_binding || binding
    const staticContext = digest({ role, purpose: configuration.prompt_purpose, mode: configuration.mode, agent: configuration.agent,
      rules: HOST_RULE_VERSION, output: configuration.output_mode, host_tools: session?.host_tools?.identity,
      protocol: configuration.context_protocol, schema, binding: transportBinding, visible: !!configuration.visible_output })
    const continued = !resolved.refresh && saved?.completed && saved.thread_id === resumedThread
    const workerContext = value?.worker_authorization ? staticContext : undefined
    const restoreWorker = !!workerContext && saved?.worker_context !== workerContext
    const contextScene = digest({ role, purpose: configuration.prompt_purpose, mode: configuration.mode })
    const promptDelivery: NativePromptDelivery = { previous: continued && !restoreWorker ? saved?.prompt : undefined }
    const previousMemory = continued && !restoreWorker && saved?.memory_delivery?.version === 1 ? saved.memory_delivery : undefined
    let memoryDelivery = previousMemory
    let contextDelivery: ContextDelivery | undefined
    let chatPrefix: { length: number; hash: string } | undefined
    if (value) {
      const investigations = session?.investigation_tools?.receipts?.()
      if (!continued && investigations?.length) value.previous_investigation = investigations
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
    // Receipts belong to a particular thread, independently of whether we can still
    // omit the previous context. A missing policy cannot prove delivery.
    const previous = (worker ? !!resumedThread && saved?.thread_id === resumedThread : continued) ? saved : undefined
    const trusted = !worker || previous?.attachment_policy === 1
    let started: string | undefined, completedThread: string | undefined, attachmentHistory = !!previous?.attachment_history
    let expectedTurn: string | undefined
    // DSH emits per-step sequence numbers, whereas these two adapters emit the final native turn ID.
    const singleTurn = ['codex_app_server', 'antigravity_cli'].includes(configuration.agent.runtime)
    const requests = new Set(continued && saved?.input_turn === context?.turn ? saved?.attachment_requests ?? [] : [])
    const request = context && digest([context.request, inlineDelivery(configuration.attachments)])
    const priorReceipts = previous?.delivered_attachments ?? []
    const delivered = new Map((trusted ? priorReceipts : []).map(item => [attachmentDeliveryKey(item), item]))
    const unconfirmed = new Map([...(worker ? previous?.unconfirmed_attachments ?? [] : []), ...(!trusted ? priorReceipts : [])]
      .map(item => [attachmentDeliveryKey(item), item] as const))
    // Never replay uncertain bytes automatically. New live guidance is sent explicitly
    // and may confirm the same representation without inferring a previous delivery.
    const attachments = pendingAttachments(configuration.attachments, unconfirmed.size ? new Map([...delivered, ...unconfirmed]) : delivered)
    const files = (value?.native_file_context as { files?: { id: string; sha256: string; path?: string }[] } | undefined)?.files
    const pathRefs: AttachmentDelivery[] = Array.isArray(files) ? files.filter(file => file.path && file.id && file.sha256 && (!worker || session?.read_paths?.includes(file.path)))
      .map(file => ({ id: file.id, sha256: file.sha256, representation: 'path_index' })) : []
    const offered = [...inlineDelivery(attachments), ...pathRefs]
    const stage = (items: AttachmentDelivery[]) => {
      for (const item of items) {
        const id = attachmentDeliveryKey(item)
        if (!delivered.has(id)) unconfirmed.set(id, item)
      }
    }
    const confirm = (items: AttachmentDelivery[]) => {
      for (const item of items) {
        const id = attachmentDeliveryKey(item)
        unconfirmed.delete(id)
        delivered.set(id, item)
      }
    }
    if (worker) stage(offered)
    attachmentHistory ||= !!attachments.length || worker && !!(unconfirmed.size || delivered.size)
    const attachmentSnapshot = () => ({
      attachment_policy: 1, attachment_history: attachmentHistory, input_turn: context?.turn ?? (session?.investigation_tools ? configuration?.input_id : undefined), input_batch: context?.batch,
      delivered_attachments: [...delivered.values()], unconfirmed_attachments: unconfirmed.size ? [...unconfirmed.values()] : undefined,
    })
    // Write the conservative state before submission. If a transport throws, aborts
    // or the host exits, no completion or successful input delivery is fabricated.
    let dshPreset = worker && resumedThread && configuration.agent.runtime === 'dsh' ? saved?.dsh_preset : undefined
    let directFiles = worker && resumedThread && configuration.agent.runtime === 'codex_app_server' ? saved?.codex_direct_files : undefined
    const checkpoint = (thread_id: string) => saveIfCurrent({ thread_id, assignment_id: saved?.assignment_id, completed: false, dsh_preset: dshPreset,
      codex_direct_files: directFiles, ...attachmentSnapshot() }, !!started)
    const remember = (thread_id: string) => {
      if (typeof thread_id !== 'string' || !thread_id.trim() || thread_id === excludedThread ||
        (started || resumedThread) && thread_id !== (started || resumedThread)) throw new NativeSessionMismatch()
      if (worker && (started || completedThread)) return
      started = thread_id
      if (signal.aborted) return
      if (worker && !answering) checkpoint(thread_id)
      else if (saved?.thread_id !== thread_id) saveIfCurrent({ thread_id })
    }
    const trackProcess = (thread: string) => {
      if (!worker || !attempt || !config.task_id || !config.ticket_id) return
      const auth = value?.worker_authorization as Record<string, unknown>
      if (auth.task_id !== config.task_id || auth.ticket_id !== config.ticket_id) return
      const lease = observeWorkerExit(config, thread, workerRelease(store, scope, config.task_id, config.ticket_id,
        attempt, thread, config.agent.runtime, config.agent.id))
      if (lease && answering) peerProcess?.(lease)
    }
    const native = session ? { ...session, resumed_thread: resumedThread,
      ...(!answering && directFiles && { continue_direct_files: true as const }),
      // Match the original worker profile first. The answer turn cannot
      // inherit its write, delegation, network or full-access capabilities.
      ...(answering && peerRestrictions),
      ...(answering && configuration.agent.runtime === 'dsh' && { dsh_preset: dshPreset }),
      ...(answering && session.formal_worker && resumedThread && !session.resourceBoundary && session.permission_mode !== 'full' &&
        (configuration.agent.runtime === 'codex_app_server' || configuration.agent.runtime === 'antigravity_cli' &&
          !session.read_only && runtimePool(store)?.resident(scope, resumedThread)) &&
        { peer_transport: { permission_mode: session.permission_mode, network_access: session.network_access,
          read_only: session.read_only, no_subagents: session.no_subagents } }),
      event(type: string, data: Record<string, unknown>, sourceThread?: string) {
        if (attempt && store.get(generationKey) !== generation) return
        if (type === 'session.started') {
          if (signal.aborted) return
          if (typeof data.thread_id !== 'string' || sourceThread !== undefined && sourceThread !== data.thread_id) throw new NativeSessionMismatch()
          if (worker && !answering && configuration.agent.runtime === 'codex_app_server' && data.codex_direct_files === true)
            directFiles = true
          if (worker && !answering && configuration.agent.runtime === 'dsh' && data.dsh_preset !== undefined) {
            if (typeof data.dsh_preset !== 'string' || !/^agents-read-v1-[a-f0-9]{64}$/.test(data.dsh_preset) ||
                dshPreset && dshPreset !== data.dsh_preset) throw new NativeSessionMismatch()
            dshPreset = data.dsh_preset
          }
          remember(data.thread_id)
        }
        const expected = started || resumedThread
        // Some transports report the turn and final result separately. A
        // conflicting receipt invalidates an earlier successful load.
        if (worker && (type === 'session.turn' || type === 'native.result')) {
          if (excludedThread && (data.thread_id === excludedThread || sourceThread === excludedThread)) throw new NativeSessionMismatch()
          if (expected && (data.thread_id !== undefined && data.thread_id !== expected || sourceThread !== undefined && sourceThread !== expected))
            throw new NativeSessionMismatch()
          if (typeof data.turn_id === 'string' && pastTurns.has(data.turn_id)) throw new NativeSessionMismatch()
          if (singleTurn && data.turn_id !== undefined) {
            if (typeof data.turn_id !== 'string' || !data.turn_id.trim() || expectedTurn && data.turn_id !== expectedTurn)
              throw new NativeSessionMismatch()
            expectedTurn = data.turn_id
          }
        }
        session.event(type, hostSessionEvent(type, data, config, sourceThread && sourceThread !== started ? undefined : started),
          sourceThread && (!expected || expected === sourceThread) ? sourceThread : undefined)
        if (type === 'session.started' && started && !answering) trackProcess(started)
      } } : undefined
    const base = { ...configuration, attachments, context_protocol: hostRules(
      ['invocation', configuration.context_protocol], ['context.delta', contextDeltaProtocol(value)]) }
    const config = session ? base : { ...base,
      text_session: { id: resumedThread, key: digest([scope, binding]).slice(7), started: remember } }
    trackNativePrompt(config, promptDelivery)
    trackNativeRuleScope(config, scope, transportBinding)
    const receipts: { thread: string; items: AttachmentDelivery[] }[] = []
    const mergeReceipts = (thread: string) => {
      for (const receipt of receipts) if (receipt.thread === thread) confirm(receipt.items)
    }
    const retain = !scope.endsWith(':attachment-reader') &&
      !['format_correction', 'project_memory', 'self_check', 'memory', 'permission_review', 'attachment_read'].includes(config.prompt_purpose ?? '')
    bindRuntime(store, config, scope, digest([transportBinding, answering && saved?.static_context || staticContext,
      ...(session?.delegation_policy ? [null] : [])]), resumedThread,
    // An answer always resumes an authenticated thread. Account for its lease even if
    // loading the session fails before the adapter can report session.started.
    retain, answering && resumedThread ? () => trackProcess(resumedThread) : undefined)
    let reusable = false
    try {
      if (worker && resumedThread && offered.length && !signal.aborted && !checkpoint(resumedThread)) throw new NativeSessionMismatch()
      const result = await reasoner.run(role, input, schema, signal, config, native, turn => observe?.(turn && {
        ...turn, steer: async (text, files, context) => {
          const proposed = inlineDelivery(files)
          const newOffers = proposed.filter(item => !unconfirmed.has(attachmentDeliveryKey(item)))
          if (files?.length) attachmentHistory = true
          if (worker && proposed.length) {
            if (signal.aborted || !started || turn.thread_id !== started || completedThread) throw new NativeSessionMismatch()
            stage(proposed)
            if (!checkpoint(started)) throw new NativeSessionMismatch()
          }
          const receipt = await (context?.peer_question ? turn.steer(text, files, context) : files?.length ? turn.steer(text, files) : turn.steer(text))
          const accept = (ack: import('../executor/adapters/codex-reasoner.ts').SteeringDelivery) => {
            if (signal.aborted) return
            // Accept only representations of the exact files supplied to this live turn.
            if (ack.state === 'delivered') {
              const confirmed = new Set((ack.delivered_attachments ?? []).map(attachmentDeliveryKey))
              const items = proposed.filter(item => confirmed.has(attachmentDeliveryKey(item)))
              if (!items.length) return
              receipts.push({ thread: turn.thread_id, items })
            } else if (worker && ack.state === 'rejected' && newOffers.length) {
              // A refusal rules out only this send, never an earlier uncertain one.
              for (const item of newOffers) {
                const id = attachmentDeliveryKey(item)
                if (unconfirmed.get(id) === item) unconfirmed.delete(id)
              }
            } else return
            if (completedThread === turn.thread_id) {
              mergeReceipts(completedThread)
              const current = store.get<NonNullable<typeof saved>>(key)
              if (current?.thread_id === completedThread && current.completed)
                saveIfCurrent({ ...current, ...attachmentSnapshot() })
            } else if (worker && started === turn.thread_id) {
              mergeReceipts(started)
              checkpoint(started)
            }
          }
          accept(receipt)
          // Observe without awaiting or changing the original promise's rejection semantics.
          if (receipt.confirmation) void receipt.confirmation.then(accept, () => {}).catch(() => {})
          if (receipt.late_confirmation) void receipt.late_confirmation.then(ack => { if (ack) accept(ack) }).catch(() => {})
          return receipt
        },
      }))
      if (signal.aborted && !worker) return result
      if (typeof result.thread_id !== 'string' || !result.thread_id.trim() || result.thread_id === excludedThread ||
        (started || resumedThread) && result.thread_id !== (started || resumedThread) || worker && resumedThread && (!result.turn_id?.trim() || pastTurns.has(result.turn_id)) ||
        expectedTurn && result.turn_id !== expectedTurn)
        throw new NativeSessionMismatch()
      if (signal.aborted) return result
      if (session?.investigation_tools && result.native_output === false) {
        // A host-composed denial or repair is not evidence for a subsequent context delta.
        saveIfCurrent({ thread_id: result.thread_id, completed: false, codex_direct_files: directFiles, ...attachmentSnapshot() })
        return result
      }
      session?.investigation_tools?.confirm?.(result.thread_id)
      if (request && attachments?.length) requests.add(request)
      confirm(offered)
      completedThread = result.thread_id
      mergeReceipts(completedThread)
      if (session?.peer_answer && saved) {
        session.assertWork?.()
        // Keep formal delivery and attachment receipts. The next turn must restore the formal schema.
        reusable = !!saveIfCurrent({ ...saved, turn_id: result.turn_id, prompt: promptDelivery.delivered }) &&
          result.native_output !== false && !attachmentHistory
        return result
      }
      const committed = saveIfCurrent({ thread_id: result.thread_id, completed: true, chat_prefix: chatPrefix, memory_delivery: memoryDelivery, context_delivery: contextDelivery, context_scene: contextScene,
        ...attachmentSnapshot(), attachment_requests: [...requests],
        prompt: promptDelivery.delivered?.thread_id === result.thread_id ? promptDelivery.delivered : undefined,
        ...(worker ? { transport_binding: transportBinding, turn_id: result.turn_id, dsh_preset: dshPreset, codex_direct_files: directFiles } : {}), static_context: staticContext, worker_context: workerContext })
      reusable = !!committed && result.native_output !== false && !attachmentHistory && !pathRefs.length
      return result
    } finally {
      await finishRuntime(config, reusable && !signal.aborted)
    }
  } }
  return { ...bound, run(...args) {
    const [, , , signal, config, session] = args
    const pool = runtimePool(store)
    if (!pool || !config || isApiRuntime(config.agent.runtime)) return bound.run(...args)
    return pool.turn(scope, config.input_id ?? session?.scope_id, signal, async () => {
      session?.assertWork?.()
      try { return await bound.run(...args) }
      catch (error) {
        // A lease can disappear between the idle check and acquisition. Only a positive
        // pre-submission miss on this ephemeral thread permits rebuilding the full input.
        if (!(error instanceof EphemeralLeaseMiss) || config.agent.runtime !== 'codex_app_server' ||
            (!session?.investigation_tools && !session?.host_tools) || session.formal_worker || session.peer_answer || session.resumed_thread ||
            pool.resident(scope, error.thread)) throw error
        signal.throwIfAborted()
        session.assertWork?.()
        return bound.run(...args)
      }
    })
  } }
}
