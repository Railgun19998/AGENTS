import type { SteeringReceipt } from '../cluster/steering.ts'
import type { ChatMessage } from './chat-message.ts'

export const messageLabels = {
  sending: '发送中…', queued: '排队中', steering: '正在发送引导', withdrawn: '已撤回',
  unknown: '接收结果未知，未自动重发', retry: '重试发送', resume: '基于已有结果继续回答',
} as const

/** Transport delivery and visible replies are separate state machines. */
export function steeringLabel(receipt: { state: string; code?: string; late?: boolean; timed_out_at?: string }, running = false) {
  if (receipt.state === 'queued' && ['next_step_queued', 'next_turn_queued'].includes(receipt.code ?? '')) return messageLabels.queued
  if (receipt.state === 'pending' || receipt.state === 'queued') return '引导已提交，等待确认'
  if (receipt.state === 'delivered') return receipt.late ? '引导已确认接收' : '引导已接收'
  if (receipt.state === 'rejected') return '引导未被接收'
  return running && (receipt.timed_out_at || receipt.code === 'receipt_lost') ? '引导暂未确认，任务仍在执行' : messageLabels.unknown
}

export function steeringStatus(receipt: SteeringReceipt, running: boolean, fallbackAt?: string):
  Pick<ChatMessage, 'guidance' | 'statusTone' | 'statusAt' | 'busy'> & { status: string } {
  return { guidance: true, status: steeringLabel(receipt, running),
    statusTone: receipt.state === 'delivered' || receipt.state === 'rejected' ? receipt.state : 'waiting',
    statusAt: receipt.state === 'unknown' ? receipt.timed_out_at ?? receipt.updated_at ?? fallbackAt
      : receipt.late || receipt.state === 'rejected' ? receipt.updated_at ?? fallbackAt : undefined,
    busy: receipt.state === 'queued' || receipt.state === 'pending' }
}
