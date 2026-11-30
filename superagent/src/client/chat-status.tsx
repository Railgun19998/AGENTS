/** Animate only statuses whose persisted state is still in progress. */
export function MessageStatus({ text, active = false, className = 'fc-message-status' }: { text: string; active?: boolean; className?: string }) {
  return <small className={className + (active ? ' is-active' : '')}>{text}{active && <span className="fc-status-dots" aria-hidden="true"><i /><i /><i /></span>}</small>
}
