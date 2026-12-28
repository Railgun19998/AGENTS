/** Per-call supplemental input; only confirmed consumption becomes delivered, and nothing is replayed. */
import type { ModelAttachment } from '../../cluster/attachment-model.ts'
import type { LiveTurn, SteeringAck, SteeringDelivery } from './codex-reasoner.ts'
import { inlineDelivery } from './native-session.ts'

export interface GuidanceInput {
  text: string; attachments?: ModelAttachment[]
  /** Internal member questions never use the user-facing intermediate reply channel. */
  peer_question?: true
  peer_check?: () => void
  confirm(result: SteeringAck): void
}
/** Tracks accepted, claimed and confirmed input for one original live call. */
export class GuidanceInbox {
  constructor(private readonly delivery: 'next_step' | 'next_turn' = 'next_step') {}
  private pending: GuidanceInput[] = []
  private readonly claimed = new Set<GuidanceInput>()
  private closed = false
  get waiting() { return this.pending.length > 0 }
  enqueue(text: string, attachments?: ModelAttachment[], context?: Parameters<LiveTurn['steer']>[2]): SteeringDelivery {
    context?.peer_check?.()
    if (this.closed) return { state: 'rejected', code: 'turn_ended', message: '原活动调用已结束，未发送。' }
    if (this.pending.length + this.claimed.size >= 32) return { state: 'rejected', code: 'guidance_full', message: '当前调用的补充消息已达上限，请等待处理。' }
    const confirmation = new Promise<SteeringAck>(resolve => {
      const input: GuidanceInput = { text, attachments, peer_question: context?.peer_question, peer_check: context?.peer_check, confirm: result => {
        this.claimed.delete(input)
        if (result.state === 'delivered' && context?.peer_check) {
          try { context.peer_check() } catch { resolve(expiredPeer); return }
        }
        resolve(result.state === 'delivered' && attachments?.length ? { ...result, delivered_attachments: inlineDelivery(attachments) } : result)
      } }
      this.pending.push(input)
    })
    return { state: 'queued', code: this.delivery + '_queued', message: this.delivery === 'next_turn'
      ? '补充消息已排入原会话，等待当前原生轮次结束后接收。' : '补充消息已排入原调用，等待下一步骤接收。', confirmation }
  }
  take(): GuidanceInput[] {
    const inputs = this.pending; this.pending = []
    return inputs.filter(input => {
      try { input.peer_check?.() } catch { input.confirm(expiredPeer); return false }
      this.claimed.add(input)
      return true
    })
  }
  close(): void {
    this.closed = true
    for (const input of this.pending) input.confirm({ state: 'rejected', code: 'turn_ended', message: '原调用已结束或取消，补充消息尚未发送。' })
    this.pending = []
    for (const input of [...this.claimed]) input.confirm({ state: 'unknown', code: 'receipt_lost', message: '未收到原运行时确认，接收结果未知；没有自动重发。' })
  }
}
const expiredPeer: SteeringAck = { state: 'rejected', code: 'peer_expired', message: '成员问答已失效，未确认送达。' }
export const guidanceAccepted: SteeringAck = { state: 'delivered', code: 'runtime_accepted', message: '原运行时已接收补充消息，是否落实请查看后续结果。' }
