/** Merge changed message revisions and appended tools without retransmitting old replies. */
import { useRef } from 'react'
import { usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import type { ConversationPage } from '../cluster/conversations.ts'

const equal = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)
export function useConversationPage(id: string) {
  const { call } = usePanel(), ref = useRef<{ id: string; data?: ConversationPage }>({ id })
  if (ref.current.id !== id) ref.current = { id }
  const feed = ref.current
  return usePoll(async () => {
    let update: ConversationPage
    do {
      const previous = feed.data
      update = await call('GET conversations/:id', { id, query: previous?.next_revision === undefined ? {} : {
        after_revision: previous.next_revision, after_tool: previous.next_tool } })
      const rows = new Map((update.incremental ? previous?.messages ?? [] : []).map(message => [message.id, message]))
      for (const message of update.messages) rows.set(message.id, equal(rows.get(message.id), message) ? rows.get(message.id)! : message)
      const messages = update.incremental && !update.messages.length ? previous!.messages : [...rows.values()].sort((a, b) => a.seq - b.seq)
      const events = update.incremental && !update.reset_tools
        ? !update.tools?.events.length ? previous?.tools?.events ?? [] : [...previous?.tools?.events ?? [], ...update.tools.events]
        : update.tools?.events ?? []
      const requests = equal(previous?.tools?.requests, update.tools?.requests) ? previous?.tools?.requests ?? [] : update.tools?.requests ?? []
      const tools = previous?.tools?.events === events && previous.tools.requests === requests ? previous.tools : { events, requests }
      const conversation = equal(previous?.conversation, update.conversation) ? previous!.conversation : update.conversation
      const guidance = equal(previous?.guidance, update.guidance) ? previous?.guidance : update.guidance
      const hasOlder = update.incremental ? previous?.has_older ?? false : update.has_older
      feed.data = previous && previous.messages === messages && previous.tools === tools && previous.conversation === conversation
        && previous.guidance === guidance && previous.has_older === hasOlder && previous.next_revision === update.next_revision
        && previous.next_tool === update.next_tool ? previous : { ...update, conversation, messages, tools, guidance, has_older: hasOlder }
    } while (update.has_more)
    return feed.data!
  }, [id], data => !data || data.messages.some(message => ['queued', 'running', 'steering'].includes(message.state)
    || ['pending', 'queued'].includes(message.steering?.state ?? ''))
    || data.tools?.requests.some(request => request.state === 'pending') ? 1000 : 15000)
}
