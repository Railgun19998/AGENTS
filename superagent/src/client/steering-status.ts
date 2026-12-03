/** Transport delivery and visible replies are separate state machines. */
export function steeringLabel(receipt: { state: string; code?: string }) {
  if (receipt.state === 'queued') return ['native_prompt_sent', 'native_input_sent'].includes(receipt.code ?? '') ? '引导已发送，等待运行时确认' : '排队中'
  return ({ pending: '正在发送引导', delivered: '运行时已接收', rejected: '未送达', unknown: '接收结果未知' } as Record<string, string>)[receipt.state] ?? '排队中'
}
