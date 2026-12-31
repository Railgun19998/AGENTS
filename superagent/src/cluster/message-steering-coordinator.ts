import { z } from 'zod'
import { ClusterError, type CommandIdentity } from './model.ts'
import { digest } from './engine.ts'
import type { SteeringReceipt, SteeringTarget, TaskSteering } from './steering.ts'

export type DeliveryMode = 'auto' | 'queue' | 'steer'

export function shouldSteer(mode: DeliveryMode | undefined, target: SteeringTarget, earlierQueued: boolean) {
  return target.available && mode !== 'queue' && (mode === 'steer' || target.delivery !== 'next_turn' && !earlierQueued)
}

export function validateMessageKey(identity: CommandIdentity) {
  if (!identity.actor || !identity.idempotency_key?.trim() || identity.idempotency_key.length > 200)
    throw new ClusterError(400, 'idempotency_key_required', '请提供有效的请求编号。')
}

export function checkReplay(saved: string, hash: string) {
  if (saved !== hash) throw new ClusterError(409, 'idempotency_conflict', '此请求编号已用于其他消息或操作。')
}

interface Message {
  id: string; text: string; state: string; error?: string; failed_at?: string
  attachment_ids?: string[]; reference_attachment_ids?: string[]
  steering_key?: string; steering_target_id?: string; steering?: SteeringReceipt; steered_into?: string
}

export function withdrawQueued<M extends Message>(message: M): M {
  if (message.state === 'withdrawn') return message
  if (message.state !== 'queued') throw new ClusterError(409, 'message_claimed', '消息已开始处理，无法撤回。')
  return { ...message, state: 'withdrawn' }
}

const unknown = '引导接收结果未知，未自动重发。'
const targetInput = z.object({ target_id: z.string().min(1).max(200) }).strict()

function outcome<M extends Message>(message: M, receipt?: SteeringReceipt): M {
  const state = receipt?.state === 'rejected' && !receipt.late ? 'queued'
    : receipt?.state === 'delivered' || receipt?.state === 'queued' ? 'steered' : 'unknown'
  return { ...message, state, steering: receipt,
    steered_into: state === 'queued' ? undefined : message.steered_into,
    failed_at: state === 'unknown' ? receipt?.updated_at ?? new Date().toISOString() : undefined,
    error: state === 'unknown' ? receipt?.state === 'rejected' ? receipt.message : unknown : state === 'queued' ? receipt?.message : undefined }
}

interface Queue<M> {
  read(): M
  save(message: M): void
  kick(): void
  beforeSend?(): void
}

/**
 * Claims one durable queue row before contacting a live turn. Each domain saves
 * the row and its effect atomically. Only explicit refusal restores the queue.
 * Confirmation is tracked separately so a slow runtime never blocks HTTP.
 */
export class MessageSteeringCoordinator<M extends Message> {
  private readonly sending = new Map<string, { id: string; promise: Promise<M> }>()
  private readonly confirming = new Map<string, string>()

  busy(id: string) {
    return this.inflight(id).length > 0 || [...this.confirming.values()].includes(id)
  }

  inflight(id: string) {
    return [...this.sending.values()].filter(entry => entry.id === id).map(entry => entry.promise)
  }

  recover(message: M, lookup?: () => SteeringReceipt | undefined): M {
    if (this.sending.has(message.id) || this.confirming.has(message.id)) return message
    if (message.state !== 'steering' && !(message.state === 'steered' && message.steering && ['pending', 'queued', 'rejected', 'unknown'].includes(message.steering.state))) return message
    const receipt = lookup?.() ?? message.steering
    if (receipt && ['pending', 'queued'].includes(receipt.state))
      return outcome(message, { ...receipt, state: 'unknown', code: 'host_restarted', updated_at: new Date().toISOString(), message: unknown })
    return outcome(message, receipt)
  }

  async steer(id: string, message: M, input: unknown, identity: CommandIdentity, registry: TaskSteering, queue: Queue<M>): Promise<M> {
    const body = targetInput.parse(input)
    validateMessageKey(identity)
    const key = identity.idempotency_key
    if (message.steering_key === key) {
      checkReplay(message.steering_target_id ?? '', body.target_id)
      return this.sending.get(message.id)?.promise ?? message
    }
    if (message.state !== 'queued') throw new ClusterError(409, 'message_claimed', '消息已开始处理，无法转为引导。')
    queue.beforeSend?.()

    const apply = (receipt?: SteeringReceipt, confirmingId?: string) => {
      const fresh = queue.read()
      if (fresh.steering_key !== key || (confirmingId
        ? fresh.state !== 'steered' || fresh.steering?.id !== confirmingId
        : fresh.state !== 'steering')) return fresh
      const result = outcome(fresh, receipt)
      queue.save(result)
      if (receipt?.state === 'unknown' && !receipt.late && receipt.code !== 'host_restarted') {
        void registry.lateConfirmation(receipt).then(late => {
          if (!late) return
          const row = queue.read()
          if (row.state !== 'unknown' || row.steering?.id !== late.id || row.steering_key !== key
            || row.steering_target_id !== late.target.id || row.steering.code === 'host_restarted') return
          queue.save(outcome(row, late))
        }).catch(() => { /* The original queue row may have been removed. Never re-enqueue. */ })
      }
      return result
    }
    const deliver = async () => {
      const attachment_ids = [...new Set([...(message.reference_attachment_ids ?? []), ...(message.attachment_ids ?? [])])]
      let receipt: SteeringReceipt
      try {
        receipt = await registry.send(id, { ...body, text: message.text, ...(attachment_ids.length ? { attachment_ids } : {}) },
          { actor: identity.actor, idempotency_key: 'queue-steer:' + message.id + ':' + digest(key) })
        // A fast confirmation can already have replaced the initial receipt.
        if (receipt.state === 'queued') receipt = registry.view(id, identity.actor).receipts.find(item => item.id === receipt.id) ?? receipt
      } catch { return apply() }
      const result = apply(receipt)
      if (receipt.state === 'queued' && result.state === 'steered') {
        this.confirming.set(message.id, id)
        void registry.confirmed(receipt).then(final => apply(final, receipt.id), () => apply(undefined, receipt.id))
          .finally(() => { this.confirming.delete(message.id); queue.kick() })
      }
      return result
    }
    // Publish the in-flight promotion before a queue observer or the live adapter can re-enter recovery.
    const promotion = Promise.withResolvers<M>()
    this.sending.set(message.id, { id, promise: promotion.promise })
    try {
      queue.save({ ...message, state: 'steering', steering_key: key, steering_target_id: body.target_id, steering: undefined, error: undefined })
      promotion.resolve(deliver())
    } catch (error) { promotion.reject(error) }
    try { return await promotion.promise } finally { this.sending.delete(message.id); queue.kick() }
  }
}
