/** Live handles never survive a host restart. Receipts live in the task's existing activity log. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import type { Reasoner, LiveTurn } from '../executor/adapters/codex-reasoner.ts'
import { ClusterError, type CommandIdentity, type RuntimeId } from './model.ts'
import { digest } from './engine.ts'
import { AttachmentIds } from './attachments.ts'
import type { Conversation, ConversationMessage } from './conversations.ts'
import { appendMemory } from './memory-store.ts'
import { MASTER_MEMORY_SCOPE, nativeHistory } from './memory-model.ts'
import { saveConversationMessage } from './conversation-store.ts'
import { createVisibleRun, updateOutputReceipt } from './assistant-messages.ts'
import { visibleReasoner, VISIBLE_OUTPUT_PROTOCOL } from '../executor/adapters/visible-output.ts'
import { NATIVE_INTERMEDIATE_INSTRUCTIONS } from '../executor/adapters/native-session.ts'

export interface SteeringTarget {
  id: string; agent_id: string; label: string; runtime: RuntimeId; ticket_id?: string; assignment_id?: string
  step_index?: number; step_title?: string; attempt?: number
  thread_id?: string; turn_id?: string; available: boolean; reason: string
  delivery?: LiveTurn['delivery']
  capabilities?: Reasoner['capabilities']
}
export interface SteeringInput { target_id: string; text: string; attachment_ids?: string[] }
export interface SteeringReceipt {
  id: string; task_id: string; actor: string; key: string; hash: string; text: string; target: SteeringTarget
  state: 'pending' | 'queued' | 'delivered' | 'rejected' | 'unknown'; code: string; message: string
  attachment_ids?: string[]
  delivered_attachments?: import('../executor/adapters/native-session.ts').AttachmentDelivery[]
  input_id?: string; parent_input_id?: string
}
const INPUT = z.object({ target_id: z.string().min(1).max(200), text: z.string().min(1).max(16000).refine(text => !!text.trim()), attachment_ids: AttachmentIds.optional() }).strict()
const registries = new WeakMap<Store, TaskSteering>()
export function taskSteering(store: Store): TaskSteering {
  let registry = registries.get(store)
  if (!registry) { registry = new TaskSteering(store); registries.set(store, registry) }
  return registry
}
export class TaskSteering {
  private readonly host = randomUUID()
  private readonly active = new Map<string, { taskId: string; target: SteeringTarget; validate(): void; turn?: LiveTurn; output: ReturnType<typeof createVisibleRun> }>()
  private readonly sending = new Map<string, Promise<SteeringReceipt>>()
  private readonly confirming = new Map<string, Promise<SteeringReceipt>>()
  confirmed(receipt: SteeringReceipt): Promise<SteeringReceipt> { return this.confirming.get(receipt.id) ?? Promise.resolve(this.recover(receipt)) }
  constructor(private readonly store: Store) {}
  private owned(id: string, actor: string) {
    const task = this.store.cluster.groups.get(id)
      ?? this.store.get<Conversation>('master-chat:' + id)
      ?? this.store.get<{ owner: string; task_id?: string; conversation_id?: string }>('meeting:' + id)
    if (!task) throw new ClusterError(404, 'task_missing', '任务不存在。')
    if (task.owner !== actor) throw new ClusterError(403, 'not_owner', '只有任务所有者可以发送引导。')
    return task
  }
  private attachmentScope(id: string): string {
    const meeting = this.store.get<{ task_id?: string; conversation_id?: string }>('meeting:' + id)
    return meeting ? (meeting.task_id ?? meeting.conversation_id ?? id) : id
  }
  async run(taskId: string, recipient: Omit<SteeringTarget, 'id' | 'available' | 'reason'>, validate: () => void,
    adapter: Reasoner, args: Parameters<Reasoner['run']>): ReturnType<Reasoner['run']> {
    const target: SteeringTarget = { ...recipient, id: `${this.host}:${randomUUID()}`, capabilities: adapter.capabilities, available: false,
      reason: adapter.supportsSteering ? '活动轮次正在启动。' : '此运行时尚未验证运行中引导能力。' }
    const root = args[4]?.input_id ?? recipient.assignment_id ?? randomUUID()
    const { ticket_id, assignment_id, step_index, step_title, attempt } = recipient
    const agent = args[4]?.agent
    const output = createVisibleRun(this.store, taskId, root, recipient.agent_id, args[3], validate, recipient.runtime, {
      role: args[0], agent_name: agent?.id === recipient.agent_id ? agent.name : undefined,
      ticket_id, assignment_id, step_index, step_title, attempt,
    })
    const entry = { taskId, target, validate, output, turn: undefined as LiveTurn | undefined }
    this.active.set(target.id, entry)
    const remember = () => {
      const task = this.store.cluster.groups.get(taskId)
      if (task) this.store.cluster.events.add({ task_group_id: taskId, at: new Date().toISOString(),
        version: task.version, type: 'turn.steering_target', data: { target: { ...target } } })
    }
    remember()
    let failed = false, published = false
    try {
      // Native event streams own the turn. Never extend their output schema or prompt with a second message protocol.
      const native = target.capabilities?.intermediate === 'native'
      let input = args[1]
      const configuration = args[4] && { ...args[4], input_id: root, visible_output: native ? undefined : output.context }
      if (native) {
        if (args[5] && configuration) configuration.context_protocol = [configuration.context_protocol, NATIVE_INTERMEDIATE_INSTRUCTIONS].filter(Boolean).join('\n')
      } else {
        try { input = JSON.stringify({ ...JSON.parse(input), input_id: root }) } catch { input += '\ninput_id: ' + root }
        if (configuration) configuration.context_protocol = [configuration.context_protocol, VISIBLE_OUTPUT_PROTOCOL].filter(Boolean).join('\n')
      }
      return await (native ? adapter : visibleReasoner(adapter)).run(args[0], input, args[2], args[3], configuration, args[5], turn => {
        // An adapter may start another turn for an attachment batch. Never retarget an old UI handle.
        if (turn && published && (!entry.turn || entry.turn.thread_id !== turn.thread_id || entry.turn.turn_id !== turn.turn_id)) {
          this.active.delete(target.id)
          target.id = `${this.host}:${randomUUID()}`
          this.active.set(target.id, entry)
        }
        if (turn) published = true
        entry.turn = turn
        Object.assign(target, { available: !!turn, reason: turn ? '' : '该轮次已结束。', thread_id: turn?.thread_id, turn_id: turn?.turn_id, delivery: turn?.delivery ?? 'native',
          ...turn && adapter.capabilities ? { capabilities: { ...adapter.capabilities, steer: turn.delivery ?? 'native' } } : {} })
        if (turn) remember()
      })
    } catch (error) { failed = true; throw error }
    finally { output.finish(args[3].aborted ? 'cancelled' : failed ? 'unknown' : 'ended', args[4]?.output_finalized_by_host); this.active.delete(target.id) }
  }
  view(taskId: string, actor: string): { targets: SteeringTarget[]; receipts: SteeringReceipt[] } {
    this.owned(taskId, actor)
    const targets = [...this.active.values()].filter(entry => entry.taskId === taskId).map(entry => {
      try { entry.validate(); return { ...entry.target } }
      catch (error) { return { ...entry.target, available: false, reason: error instanceof Error ? error.message : '授权已失效。' } }
    })
    const receipts = new Map<string, SteeringReceipt>()
    for (const event of this.store.cluster.events.recent(taskId, 200)) if (event.type.startsWith('steering.')) {
      const receipt = event.data as unknown as SteeringReceipt
      receipts.set(receipt.id, receipt)
    }
    for (const key of this.store.keys('master-chat-guidance:' + taskId + ':')) {
      const receipt = this.store.get<SteeringReceipt>(key)!
      receipts.set(receipt.id, receipt)
    }
    for (const key of this.store.keys('meeting-guidance:' + taskId + ':')) {
      const receipt = this.store.get<SteeringReceipt>(key)!
      receipts.set(receipt.id, receipt)
    }
    return { targets, receipts: [...receipts.values()].map(receipt => this.recover(receipt)) }
  }
  private record(receipt: SteeringReceipt): SteeringReceipt {
    return this.store.atomic(() => {
      if (receipt.input_id) updateOutputReceipt(this.store, receipt.task_id, receipt.input_id, receipt.state)
      const task = this.store.cluster.groups.get(receipt.task_id)
      if (task) this.store.cluster.events.add({ task_group_id: receipt.task_id, at: new Date().toISOString(),
        version: task.version, type: `steering.${receipt.state}`, data: { ...receipt } })
      else if (this.store.get('master-chat:' + receipt.task_id)) this.store.set('master-chat-guidance:' + receipt.task_id + ':' + receipt.id, receipt)
      else if (this.store.get('meeting:' + receipt.task_id)) this.store.set('meeting-guidance:' + receipt.task_id + ':' + receipt.id, receipt)
      else return receipt
      if (receipt.key.startsWith('queue-steer:')) {
        const messageId = receipt.key.slice('queue-steer:'.length).split(':')[0]!
        const key = 'master-chat-message:' + receipt.task_id + ':' + messageId
        const chatMessage = this.store.get<ConversationMessage>(key)
        if (chatMessage?.state === 'steered' && chatMessage.steering?.id === receipt.id) saveConversationMessage(this.store, { ...chatMessage, steering: receipt })
        const meetingQueuedKey = 'meeting-queued:' + receipt.task_id + ':' + messageId
        const meetingMessage = this.store.get<{ state: string; steering?: SteeringReceipt }>(meetingQueuedKey)
        if (meetingMessage?.state === 'steered' && meetingMessage.steering?.id === receipt.id) this.store.set(meetingQueuedKey, { ...meetingMessage, steering: receipt })
        const row = this.store.db.prepare(`SELECT value FROM cluster_event WHERE group_id=? AND json_extract(value,'$.type') LIKE 'conversation.%'
          AND json_extract(value,'$.data.id')=? ORDER BY seq DESC LIMIT 1`).get(receipt.task_id, messageId)
        const message = row ? JSON.parse(String(row.value)).data : undefined
        if (receipt.state === 'delivered' && message?.steering_key && message.text === receipt.text && message.steering_target_id === receipt.target.id
          && receipt.key === 'queue-steer:' + messageId + ':' + digest(message.steering_key)) {
          appendMemory(this.store.memory, { task_group_id: receipt.task_id, scope: MASTER_MEMORY_SCOPE, key: 'conversation-user:' + messageId,
            kind: 'conversation.user', actor: receipt.actor, trust: 'user', content: receipt.text, thread_id: receipt.target.thread_id,
            turn_id: receipt.target.turn_id, native_history: nativeHistory(receipt.target.runtime, 'steering', receipt.target.thread_id),
            at: new Date().toISOString(), source_ids: [] })
        }
        if (message?.state === 'steered' && message.steering?.id === receipt.id) {
          this.store.cluster.events.add({ task_group_id: receipt.task_id, at: new Date().toISOString(), version: task!.version,
            type: 'conversation.steered', data: { ...message, steering: receipt } })
        }
      }
      if (task && receipt.key.startsWith('conversation-forward:')) {
        const messageId = receipt.key.slice('conversation-forward:'.length)
        const row = this.store.db.prepare(`SELECT value FROM cluster_event WHERE group_id=? AND json_extract(value,'$.type') LIKE 'conversation.%'
          AND json_extract(value,'$.data.id')=? ORDER BY seq DESC LIMIT 1`).get(receipt.task_id, messageId)
        const message = row ? JSON.parse(String(row.value)).data : undefined
        if (message?.forwarded?.id === receipt.id) this.store.cluster.events.add({ task_group_id: task.id, at: new Date().toISOString(),
          version: task.version, type: 'conversation.' + message.state, data: { ...message, forwarded: receipt } })
      }
      return receipt
    })
  }
  private recover(receipt: SteeringReceipt): SteeringReceipt {
    if (!['pending', 'queued'].includes(receipt.state) || this.sending.has(receipt.id) || this.confirming.has(receipt.id)) return receipt
    return this.record({ ...receipt, state: 'unknown', code: 'host_restarted', message: '宿主重启或发送过程已中断，接收结果未知；没有自动重发。' })
  }
  async send(taskId: string, input: unknown, identity: CommandIdentity): Promise<SteeringReceipt> {
    const task = this.owned(taskId, identity.actor), body = INPUT.parse(input)
    if (!identity.idempotency_key || identity.idempotency_key.length > 200) throw new ClusterError(400, 'idempotency_key_required', '请提供有效幂等键。')
    const hash = digest({ taskId, ...body })
    const row = this.store.db.prepare(`SELECT value FROM cluster_event WHERE group_id=? AND json_extract(value,'$.data.key')=?
      AND json_extract(value,'$.data.actor')=? AND json_extract(value,'$.type') LIKE 'steering.%' ORDER BY seq DESC LIMIT 1`)
      .get(taskId, identity.idempotency_key, identity.actor)
    const saved = row ? JSON.parse(String(row.value)).data as SteeringReceipt
      : [...this.store.keys('master-chat-guidance:' + taskId + ':'), ...this.store.keys('meeting-guidance:' + taskId + ':')]
        .map(key => this.store.get<SteeringReceipt>(key)!).find(receipt => receipt.key === identity.idempotency_key && receipt.actor === identity.actor)
    if (saved) {
      const receipt = saved
      if (receipt.hash !== hash) throw new ClusterError(409, 'idempotency_conflict', '此幂等键已用于另一条引导。')
      return this.sending.get(receipt.id) ?? this.recover(receipt)
    }
    const entry = this.active.get(body.target_id)
    const previous = !entry && this.store.db.prepare(`SELECT value FROM cluster_event WHERE group_id=?
      AND json_extract(value,'$.data.target.id')=? ORDER BY seq DESC LIMIT 1`).get(taskId, body.target_id)
    const previousTarget = previous ? JSON.parse(String(previous.value)).data.target as SteeringTarget : undefined
    const receipt: SteeringReceipt = { id: randomUUID(), task_id: taskId, actor: identity.actor, key: identity.idempotency_key, hash,
      text: body.text, target: entry?.taskId === taskId ? { ...entry.target } : previousTarget ?? { id: body.target_id, agent_id: '', label: '原接收方',
        runtime: 'codex_app_server', available: false, reason: '原轮次不可用' }, state: 'pending', code: 'sending', message: '正在发送引导。' }
    let refusal: { code: string; message: string } | undefined
    const cancelling = 'stage' in task && task.stage === 'cancelling'
    const cancelled = 'stage' in task && task.stage === 'cancelled'
    if (cancelling) refusal = { code: 'task_cancelled', message: '任务已取消或正在取消，未发送。' }
    else if (!entry || entry.taskId !== taskId) refusal = cancelled
      ? { code: 'task_cancelled', message: '任务已取消，原轮次已失效，未发送。' }
      : body.target_id.startsWith(this.host + ':')
        ? { code: 'turn_ended', message: '目标轮次已结束，未转交给其他轮次。' }
        : { code: 'host_restarted', message: '原活动连接已失效或宿主已重启，未发送。' }
    else {
      try { entry.validate() } catch (error) {
        refusal = cancelled
          ? { code: 'task_cancelled', message: error instanceof Error ? error.message : '任务已取消，原轮次已失效，未发送。' }
          : { code: 'authorization_revoked', message: error instanceof Error ? error.message : '执行授权已撤销。' }
      }
      if (!refusal && cancelled && entry.target.agent_id !== 'orchestrator')
        refusal = { code: 'task_cancelled', message: '任务已取消，未向非总控轮次发送引导。' }
      if (!refusal && !entry.turn) refusal = { code: 'steering_unavailable', message: entry.target.reason }
    }
    if (refusal) return this.record({ ...receipt, ...refusal, state: 'rejected' })
    this.store.atomic(() => this.store.cluster.attachments.bind(body.attachment_ids ?? [], this.attachmentScope(taskId), identity.actor))
    receipt.input_id = identity.idempotency_key.startsWith('queue-steer:') ? identity.idempotency_key.slice('queue-steer:'.length).split(':')[0]! : receipt.id
    receipt.parent_input_id = entry!.output.context.input_id
    entry!.output.register(receipt.input_id)
    if (body.attachment_ids?.length) receipt.attachment_ids = body.attachment_ids
    // Persist before writing to stdin. Never put steering into the retrying Effects queue.
    this.record(receipt)
    const promise = this.deliver(receipt, entry!.turn!)
    this.sending.set(receipt.id, promise)
    try { return await promise } finally { this.sending.delete(receipt.id) }
  }
  private async deliver(receipt: SteeringReceipt, turn: LiveTurn): Promise<SteeringReceipt> {
    let result: Awaited<ReturnType<LiveTurn['steer']>>
    const native = receipt.target.capabilities?.intermediate === 'native'
    const text = !native && receipt.input_id ? `${receipt.text}\n[AGENTS input_id=${receipt.input_id}; parent_input_id=${receipt.parent_input_id}]\n独立短答请用emit_user_message明确关联本条input_id；答完本条后继续未完成的原任务。` : receipt.text
    try {
      const files = receipt.attachment_ids?.length ? this.store.cluster.attachments.selected(receipt.attachment_ids, this.attachmentScope(receipt.task_id), receipt.actor) : undefined
      result = await turn.steer(text, files, { input_id: receipt.input_id, original: receipt.text })
    }
    catch { result = { state: 'unknown', code: 'receipt_lost', message: '未收到运行时确认，结果未知；没有自动重发。' } }
    const { confirmation, ...status } = result
    const saved = this.record({ ...receipt, ...status })
    if (confirmation) {
      const waiting = confirmation.then(result => this.record({ ...saved, ...result }), () => this.record({ ...saved,
        state: 'unknown', code: 'receipt_lost', message: '补充输入的接收结果未知；没有自动重发。' })).finally(() => this.confirming.delete(receipt.id))
      this.confirming.set(receipt.id, waiting)
    }
    return saved
  }
}
