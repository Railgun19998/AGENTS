/** Stable visible messages and input closure are independent of native receipt and business-task state. */
import { createHash, randomUUID } from 'node:crypto'
import type { Store } from '../app/store.ts'
import type { ConversationMessage } from './conversations.ts'
import { VisibleMessageSchema, type VisibleMessageAction, type VisibleOutputContext } from '../executor/adapters/visible-output.ts'
import type { VisualBlock } from './visual-model.ts'
import { appendMemory } from './memory-store.ts'
import { nativeHistory, type NativeHistory } from './memory-model.ts'
import type { AgentRole, RuntimeId } from './model.ts'
import type { ProgressBroadcast } from './progress-broadcast.ts'

export interface AssistantAttribution {
  agent_name?: string; role?: AgentRole; ticket_id?: string; assignment_id?: string
  step_id?: string; step_index?: number; step_title?: string; attempt?: number
}
export interface AssistantMessage extends AssistantAttribution {
  id: string; scope: string; input_id: string; parent_input_id: string; run_id: string; seq: number; revision: number
  action_id: string; action_revision: number; text: string; state: 'streaming' | 'completed' | 'interrupted'
  kind: 'intermediate' | 'final'; completes_input: boolean; created_at: string; completed_at?: string
  thread_id?: string; native_message_id?: string; agent_id?: string; blocks?: VisualBlock[]
  native_history?: NativeHistory
}
export interface OutputInput {
  id: string; scope: string; parent_input_id: string; run_id: string; created_at: string; closed_at?: string
  state: 'waiting' | 'answered' | 'ended_without_answer' | 'cancelled' | 'unknown'
  receipt?: 'pending' | 'queued' | 'delivered' | 'rejected' | 'unknown'; receipt_at?: string
  message_ids: string[]; error?: string
}
const inputKey = (scope: string, id: string) => `output-input:${scope}:${id}`
const messageKey = (scope: string, id: string) => `assistant-message:${scope}:${id}`
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
/** A per-scope order for equal timestamps. This never moves the chat, tool or memory pagination cursors. */
export function nextTranscriptOrder(store: Store, scope: string) {
  const key = 'assistant-message-seq:' + scope, seq = (store.get<number>(key) ?? 0) + 1
  store.set(key, seq)
  return seq
}
export const getOutputInput = (store: Store, scope: string, id: string) => store.get<OutputInput>(inputKey(scope, id))
export function assistantMessages(store: Store, scope: string, input?: string): AssistantMessage[] {
  const ids = input && getOutputInput(store, scope, input)?.message_ids
  if (ids) return ids.map(id => store.get<AssistantMessage>(messageKey(scope, id)))
    .filter((message): message is AssistantMessage => !!message && message.scope === scope && message.input_id === input)
    .sort((a, b) => a.seq - b.seq)
  // Unfiltered history and old rows without an input index.
  return store.keys(`assistant-message:${scope}:`).map(key => store.get<AssistantMessage>(key)!)
    .filter(message => !input || message.input_id === input).sort((a, b) => a.seq - b.seq)
}
function saveMessage(store: Store, message: AssistantMessage) {
  store.set(messageKey(message.scope, message.id), message)
  const key = 'master-chat-message:' + message.scope + ':' + message.input_id
  const chat = store.get<ConversationMessage>(key)
  if (chat && message.kind === 'intermediate') {
    const revisionKey = 'master-chat-revision:' + message.scope
    const previous = store.get<number>(revisionKey) ?? 0, revision = previous + 1
    store.set(revisionKey, revision)
    store.set(key, { ...chat, revision, assistant_message_ids: [...new Set([...(chat.assistant_message_ids ?? []), message.id])] })
    const memoryIndex = 'master-chat-memory-index:' + message.scope
    if (store.get<number>(memoryIndex) === previous) store.set(memoryIndex, revision)
  }
  const meetingKey = 'meeting-queued:' + message.scope + ':' + message.input_id
  const meetingMessage = store.get<{ assistant_message_ids?: string[] }>(meetingKey)
  if (meetingMessage && message.kind === 'intermediate') {
    store.set(meetingKey, { ...meetingMessage, assistant_message_ids: [...new Set([...(meetingMessage.assistant_message_ids ?? []), message.id])] })
  }
  const task = store.cluster.groups.get(message.scope)
  if (task && message.kind === 'intermediate') store.cluster.events.add({ task_group_id: task.id, at: new Date().toISOString(), version: task.version,
    type: 'assistant.message', data: { ...message } })
  if (message.state === 'completed' && message.kind === 'intermediate') appendMemory(store.memory, { task_group_id: message.scope, scope: '@master',
    key: 'assistant-message:' + message.id, kind: 'agent.reply', actor: message.agent_id ?? 'orchestrator', trust: 'context',
    agent_id: message.agent_id, role: message.role ?? (!message.agent_id || message.agent_id === 'orchestrator' ? 'orchestrator' : undefined),
    ticket_id: message.ticket_id, assignment_id: message.assignment_id,
    content: message.text, at: message.completed_at ?? message.created_at, source_ids: [], thread_id: message.thread_id, native_history: message.native_history })
}
/** Native meeting speech is displayed with its turn. It neither answers an input nor creates a decision or memory entry. */
export function recordMeetingSpeech(store: Store, scope: string, turn: string, agent: { id: string; name: string; role: AgentRole },
  update: ProgressBroadcast) {
  const { message_id, thread_id, text } = update
  if (!message_id || update.state !== 'completed' ||
    !(update.kind === 'native_message' || update.kind === 'progress' && update.assistant_text)) return
  store.atomic(() => {
    const input = getOutputInput(store, scope, turn)
    if (!input || input.state !== 'waiting') return
    const id = digest(['meeting', scope, turn, thread_id, message_id])
    if (store.get(messageKey(scope, id))) return
    const at = new Date().toISOString()
    const row: AssistantMessage = { id, scope, input_id: turn, parent_input_id: turn, run_id: input.run_id,
      agent_id: agent.id, agent_name: agent.name, role: agent.role, thread_id: thread_id ?? undefined, native_message_id: message_id,
      seq: nextTranscriptOrder(store, scope), revision: 1, action_id: id, action_revision: 0, text,
      state: 'completed', kind: 'intermediate', completes_input: false, created_at: at, completed_at: at }
    store.set(messageKey(scope, id), row)
    store.set(inputKey(scope, turn), { ...input, message_ids: [...input.message_ids, id] })
  })
}
export function recordAssistantFinal(store: Store, scope: string, inputId: string, text: string, blocks?: VisualBlock[]) {
  return store.atomic(() => {
    const id = digest(['final', scope, inputId]), previous = store.get<AssistantMessage>(messageKey(scope, id))
    if (previous) return previous
    const seq = nextTranscriptOrder(store, scope)
    const now = new Date().toISOString(), input = getOutputInput(store, scope, inputId)
    // Streaming messages always register their input before publishing.
    if (input) for (const open of assistantMessages(store, scope, inputId)) if (open.state === 'streaming') { open.state = 'interrupted'; open.revision++; saveMessage(store, open) }
    const message: AssistantMessage = { id, scope, input_id: inputId, parent_input_id: inputId, run_id: input?.run_id ?? 'final', seq,
      revision: 1, action_id: 'final', action_revision: 0, text, blocks, state: 'completed', kind: 'final', completes_input: true, created_at: now, completed_at: now }
    saveMessage(store, message)
    store.set(inputKey(scope, inputId), { ...(input ?? { id: inputId, scope, parent_input_id: inputId, run_id: 'final', created_at: now, message_ids: [] }),
      state: 'answered', closed_at: now, message_ids: [...new Set([...(input?.message_ids ?? []), id])] })
    return message
  })
}
export function closeOutputInput(store: Store, scope: string, id: string, state: Exclude<OutputInput['state'], 'waiting'>, error?: string) {
  const input = getOutputInput(store, scope, id)
  if (!input || input.state === 'answered') return
  for (const message of assistantMessages(store, scope, id)) if (message.state === 'streaming') { message.state = 'interrupted'; message.revision++; saveMessage(store, message) }
  store.set(inputKey(scope, id), { ...input, state, error, closed_at: new Date().toISOString() })
}
export function updateOutputReceipt(store: Store, scope: string, id: string, state: NonNullable<OutputInput['receipt']>) {
  const input = getOutputInput(store, scope, id)
  if (input) store.set(inputKey(scope, id), { ...input, receipt: state, receipt_at: new Date().toISOString() })
}
export function createVisibleRun(store: Store, scope: string, root: string, agentId: string, signal: AbortSignal, validate: () => void,
  runtime?: RuntimeId, attribution?: AssistantAttribution) {
  const runId = randomUUID(), inputs = new Set<string>(), now = () => new Date().toISOString()
  let active = true
  const register = (id: string) => {
    if (!active) throw new Error('原输出轮次已结束。')
    inputs.add(id)
    const old = getOutputInput(store, scope, id)
    store.set(inputKey(scope, id), { ...(old ?? { id, scope, parent_input_id: root, created_at: now(), message_ids: [] }),
      run_id: runId, state: old?.state === 'answered' ? 'answered' : 'waiting', closed_at: undefined })
  }
  register(root)
  const context: VisibleOutputContext = { input_id: root, emit(raw: VisibleMessageAction, source) {
    const action = VisibleMessageSchema.parse(raw)
    if (!active || signal.aborted) throw new Error('原输出轮次已结束，未保存迟到消息。')
    validate()
    if (!inputs.has(action.reply_to_input_id)) throw new Error('中间答复未关联本轮已登记输入。')
    store.atomic(() => {
      const id = digest([scope, root, action.reply_to_input_id, action.id]), previous = store.get<AssistantMessage>(messageKey(scope, id)), revision = action.revision ?? 0
      if (previous) {
        if (previous.input_id !== action.reply_to_input_id) throw new Error('中间消息编号已用于另一条输入。')
        if (previous.action_revision > revision) return
        if (previous.action_revision === revision) {
          if (previous.text === action.text && previous.state === (action.state ?? 'completed') && previous.completes_input === action.completes_input) return
          throw new Error('同一中间消息版本包含冲突内容。')
        }
        if (previous.state !== 'streaming') throw new Error('已完成中间消息不能继续改写。')
      }
      const input = getOutputInput(store, scope, action.reply_to_input_id)
      if (!input || input.run_id !== runId || !['waiting', 'answered'].includes(input.state))
        throw new Error('原输出轮次已结束，未保存迟到消息。')
      if (!previous && input.state === 'answered') throw new Error('该输入已明确完结，不能新增未声明的答复。')
      const seq = previous?.seq ?? nextTranscriptOrder(store, scope)
      const state = action.state ?? 'completed'
      const message: AssistantMessage = { ...attribution, id, scope, input_id: action.reply_to_input_id, parent_input_id: root, run_id: runId, seq,
        revision: (previous?.revision ?? 0) + 1, action_id: action.id, action_revision: revision, text: action.text, state, kind: 'intermediate',
        completes_input: action.completes_input, created_at: previous?.created_at ?? now(), completed_at: state === 'completed' ? now() : undefined,
        thread_id: source?.thread_id ?? previous?.thread_id, native_message_id: source?.message_id ?? previous?.native_message_id, agent_id: agentId,
        native_history: runtime && source?.native_output !== false ? nativeHistory(runtime, 'output', source?.thread_id ?? previous?.thread_id) : undefined }
      saveMessage(store, message)
      store.set(inputKey(scope, action.reply_to_input_id), { ...input, message_ids: [...new Set([...input.message_ids, id])],
        ...state === 'completed' && action.completes_input ? { state: 'answered', closed_at: now() } : {} })
    })
  } }
  return { context, register, finish(reason: 'ended' | 'cancelled' | 'unknown', deferRoot = false) {
    active = false
    for (const id of inputs) {
      if (id === root && deferRoot && reason === 'ended') continue
      const input = getOutputInput(store, scope, id)
      if (!input || input.run_id !== runId || !['waiting', 'answered'].includes(input.state)) continue
      const messages = assistantMessages(store, scope, id)
      for (const message of messages) if (message.state === 'streaming') { message.state = 'interrupted'; message.revision++; saveMessage(store, message) }
      if (input.state === 'answered') continue
      store.set(inputKey(scope, id), { ...input, state: reason !== 'ended' ? reason : messages.some(message => message.state === 'completed') ? 'answered' : input.receipt === 'unknown' ? 'unknown' : 'ended_without_answer', closed_at: now() })
    }
  } }
}
export function recoverAssistantMessages(store: Store) {
  for (const key of store.keys('output-input:')) {
    const input = store.get<OutputInput>(key)!
    if (input.state === 'waiting') store.set(key, { ...input, state: 'unknown', closed_at: new Date().toISOString() })
    else if (input.state !== 'answered' || !(input.message_ids?.length > 1)) continue
    for (const message of assistantMessages(store, input.scope, input.id)) if (message.state === 'streaming') { message.state = 'interrupted'; message.revision++; saveMessage(store, message) }
  }
}
