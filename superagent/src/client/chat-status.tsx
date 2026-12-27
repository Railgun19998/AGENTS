import type { ChatMessage } from './chat-message.ts'
import type { SteeringReceipt, SteeringTarget } from '../cluster/steering.ts'
import { steeringStatus } from './steering-status.ts'

/** Animate only statuses whose persisted state is still in progress. */
export function MessageStatus({ text, active = false, className = 'fc-message-status', tone, at }: {
  text: string; active?: boolean; className?: string; tone?: ChatMessage['statusTone']; at?: string
}) {
  return <small className={className + (active ? ' is-active' : '')} data-tone={tone}>{text}
    {active && <span className="fc-status-dots" aria-hidden="true"><i /><i /><i /></span>}
    {at && <> · <time dateTime={at}>{new Date(at).toLocaleString('zh-CN', { hour12: false })}</time></>}</small>
}

export function SteeringStatus({ receipt, targets, className }: {
  receipt: SteeringReceipt; targets?: SteeringTarget[]; className?: string
}) {
  const result = steeringStatus(receipt, !!targets?.some(target => target.available && target.id === receipt.target.id))
  return <MessageStatus text={result.status} active={result.busy} tone={result.statusTone} at={result.statusAt} className={className} />
}
