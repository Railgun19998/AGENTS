/** Optimistic messages belong to the scrollable transcript and retain their React key after acknowledgement. */
import { useRef, useState } from 'react'
import type { ChatMessage } from './chat-message.ts'

type Entry = { scope: string; message: ChatMessage }
export type MessageOutbox = ReturnType<typeof useMessageOutbox>

export function mergeOutgoingMessages(saved: ChatMessage[], outgoing: ChatMessage[]): ChatMessage[] {
  const local = new Map([...saved.filter(message => message.submission), ...outgoing].map(message => [message.key, message]))
  const aliases = new Map([...local.values()].flatMap(message => message.submission!.keys.map(key => [key, message] as const)))
  const matched = new Set<string>()
  const result = saved.filter(message => !message.submission).map(message => {
    const optimistic = aliases.get(message.key) ?? (message.sourceKey ? aliases.get(message.sourceKey) : undefined)
    if (!optimistic) return message
    matched.add(optimistic.key)
    // Keep the React key, but never revive a queued/sending status after the server cleared it.
    return { ...message, images: message.images ?? optimistic.images, key: optimistic.key, pending: false }
  })
  for (const message of local.values()) if (!matched.has(message.key)) result.push(message)
  return result.sort((a, b) => a.at.localeCompare(b.at) || a.order - b.order)
}

export function useMessageOutbox() {
  const [entries, setEntries] = useState<Entry[]>([]), current = useRef(entries)
  const update = (work: (entries: Entry[]) => Entry[]) => { current.current = work(current.current); setEntries(current.current) }
  return {
    entries,
    begin(scope: string, key: string, text: string, recipient: string, attachments: number, retry: () => void, recipientAgentId?: string, images?: ChatMessage['images']) {
      const old = current.current.find(entry => entry.message.key === 'outgoing:' + key)
      const message: ChatMessage = { key: 'outgoing:' + key, order: Number.MAX_SAFE_INTEGER, at: old?.message.at ?? new Date().toISOString(),
        author: '你', recipient, recipientAgentId, text, user: true, kind: '用户消息', source: '本次发送', status: '发送中', busy: true,
        submission: { keys: [], state: 'sending', attachments }, retry, images: images ?? old?.message.images }
      update(rows => [...rows.filter(entry => entry.message.key !== message.key), { scope, message }])
    },
    accept(key: string, scope: string, keys: string[], status = '已发送', active = false) {
      update(rows => rows.map(entry => entry.message.key !== 'outgoing:' + key ? entry : { scope, message: { ...entry.message,
        submission: { ...entry.message.submission!, keys, state: 'accepted' }, status, busy: active, retry: undefined } }))
    },
    fail(key: string, status = '发送未确认') {
      update(rows => rows.map(entry => entry.message.key !== 'outgoing:' + key ? entry : { ...entry, message: { ...entry.message,
        submission: { ...entry.message.submission!, state: 'failed' }, status, busy: false } }))
    },
    discard(key: string) { update(rows => rows.filter(entry => entry.message.key !== 'outgoing:' + key)) },
    merge(saved: ChatMessage[], scope: string) { return mergeOutgoingMessages(saved, entries.filter(entry => entry.scope === scope).map(entry => entry.message)) },
  }
}
