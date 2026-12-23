export const messageLabels = {
  sending: '发送中…', queued: '排队中', steering: '正在发送引导', withdrawn: '已撤回',
  unknown: '接收结果未知，未自动重发', retry: '重试发送', resume: '基于已有结果继续回答',
} as const

/** Transport delivery and visible replies are separate state machines. */
export function steeringLabel(receipt: { state: string; code?: string }) {
  if (receipt.state === 'queued') return ['native_prompt_sent', 'native_input_sent'].includes(receipt.code ?? '') ? '引导已发送，等待运行时确认' : messageLabels.queued
  return ({ pending: messageLabels.steering, delivered: '运行时已接收', rejected: '未送达', unknown: messageLabels.unknown } as Record<string, string>)[receipt.state] ?? messageLabels.queued
}
