/** Merge changed message revisions and appended tools without retransmitting old replies. */
import { useEffect, useRef, useState } from 'react'
import { usePoll } from './api.ts'
import { usePageSlot } from './page-cache.ts'
import { usePanel } from './provider.tsx'
import type { ConversationPage } from '../cluster/conversations.ts'
import type { ChatToolEvent } from '../cluster/chat-tools.ts'
import type { ChatMessage, WorkState } from './chat-message.ts'

/** Tool cursors identify distinct broadcasts, even when their text/message ID is identical. */
export function startupNotice(text: string): boolean {
  return /^AGY (正在检查启动与工具策略|正在启动会话|预检遇到网络错误)|^原生 AGY 启动超时，未发送.*准备重试一次/.test(text)
}
export function conversationProgressMessages(events: ChatToolEvent[], scopeId: string, settled = new Set<string>(), masterName = '总控',
  work?: ReadonlyMap<string, WorkState | undefined>): ChatMessage[] {
  return events.flatMap((event, index) => event.type === 'conversation.progress' && event.progress
    && !(event.message_id && settled.has(event.message_id) && startupNotice(event.progress.text)) ? [{
    key: `progress:${scopeId}:${index}`, order: event.transcript_order ?? index, at: event.at, author: event.agent_name?.trim() || masterName,
    agentId: event.agent_id ?? 'orchestrator', text: event.progress.text, progress: event.progress,
    inputId: event.message_id, workState: event.message_id ? work?.get(event.message_id) : undefined,
    kind: event.progress.kind === 'native_message' ? '原生消息' : event.progress.kind === 'thinking' ? '思考摘要' : '过程同步', scopeId,
    source: '对话过程播报 · 输入 ' + (event.message_id ?? ''),
  }] : [])
}

export function progressPreview(text: string, summary?: string): string {
  const preview = (summary?.trim() || text).split('\n').slice(0, 3).join('\n').slice(0, 360)
  return preview.length < text.length ? preview + '…' : preview
}

/** A display lookup is independent of event/message cursors. No links on older events means no polling. */
export function useProgressTranslations(scope: string, messages: ChatMessage[]) {
  const { call } = usePanel()
  type Results = Record<string, string | null>
  const saved = usePageSlot<Results>('thread:' + scope, 'translations')
  const [snapshot, setSnapshot] = useState<{ saved: typeof saved; values: Results }>(() => ({ saved, values: saved.data ?? {} }))
  const values = snapshot.saved === saved ? snapshot.values : saved.data ?? {}
  if (snapshot.saved !== saved) setSnapshot({ saved, values })
  const pending = messages.flatMap(({ progress }) =>
    progress?.kind === 'thinking' && progress.translation_id && !Object.hasOwn(values, progress.translation_id)
      ? [progress.translation_id] : []).join(',')
  useEffect(() => {
    if (!pending) return
    let disposed = false, errors = 0, timer: ReturnType<typeof setTimeout>
    const ids = pending.split(',')
    const refresh = async () => {
      const next: Results = {}
      try {
        for (let i = 0; i < ids.length; i += 50) {
          const batch = ids.slice(i, i + 50)
          const rows = await call('GET progress-translations', { query: { ids: batch.join(',') } })
          if (disposed) return
          for (const id of batch) if (Object.hasOwn(rows, id)) next[id] = rows[id]!
        }
        errors = 0
      } catch {
        if (disposed) return
        if (++errors >= 3) for (const id of ids) next[id] ??= null
      }
      if (Object.keys(next).length) {
        // A transport error only affects this visit. Cache successful lookups by the host-assigned ID.
        const stored = { ...saved.data }
        for (const [id, value] of Object.entries(next)) if (typeof value === 'string') stored[id] = value
        saved.data = stored
        setSnapshot(previous => ({ saved, values: { ...previous.values, ...next } }))
      } else timer = setTimeout(refresh, document.hidden ? 5000 : 600)
    }
    void refresh()
    return () => { disposed = true; clearTimeout(timer) }
  }, [saved, call, pending])
  return values
}

const equal = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)
type SavedPage = ConversationPage & { generation: number }
export function useConversationPage(id: string) {
  const { call } = usePanel(), saved = usePageSlot<SavedPage>('thread:' + id, 'conversation')
  const lastPending = useRef<string | undefined>(undefined)
  return usePoll(async () => {
    // Publish the new cursor together with its merged page only while this subscription is active.
    let data = saved.data
    let update: ConversationPage
    do {
      const previous: SavedPage | undefined = data
      // Receipt changes arrive with their message revision. Only live targets are needed separately.
      update = await call('GET conversations/:id', { id, query: { guidance: 'targets',
        ...(previous?.next_revision === undefined ? {} : { after_revision: previous.next_revision, after_tool: previous.next_tool }) } })
      if (previous && update.incremental && !update.reset_tools &&
        (update.next_revision !== undefined && update.next_revision < (previous.next_revision ?? 0)
          || update.next_tool !== undefined && update.next_tool < (previous.next_tool ?? 0))) return previous
      const rows = new Map((update.incremental ? previous?.messages ?? [] : []).map(message => [message.id, message]))
      for (const message of update.messages) {
        const old = rows.get(message.id)
        if (old && message.revision !== undefined && (old.revision ?? 0) > message.revision) continue
        if (!equal(old, message)) rows.set(message.id, message)
      }
      const messages = update.incremental && !update.messages.length ? previous!.messages : [...rows.values()].sort((a, b) => a.seq - b.seq)
      // The cursor is a count. Reconnects can replay a suffix of the previous page before the new rows.
      const incoming = update.tools?.events ?? []
      const overlap = previous?.next_tool === undefined || update.next_tool === undefined ? 0
        : Math.max(0, previous.next_tool + incoming.length - update.next_tool)
      const events = update.incremental && !update.reset_tools
        ? overlap >= incoming.length ? previous?.tools?.events ?? [] : [...previous?.tools?.events ?? [], ...incoming.slice(overlap)]
        : incoming
      const requests = equal(previous?.tools?.requests, update.tools?.requests) ? previous?.tools?.requests ?? [] : update.tools?.requests ?? []
      const tools = previous?.tools?.events === events && previous.tools.requests === requests ? previous.tools : { events, requests }
      const conversation = equal(previous?.conversation, update.conversation) ? previous!.conversation : update.conversation
      const guidance = equal(previous?.guidance, update.guidance) ? previous?.guidance : update.guidance
      const consultations = equal(previous?.consultations, update.consultations) ? previous?.consultations : update.consultations
      const participants = equal(previous?.participants, update.participants) ? previous?.participants : update.participants
      const hasOlder = update.incremental ? previous?.has_older ?? false : update.has_older
      const reset = previous?.next_revision !== undefined && !update.incremental
      const generation = (previous?.generation ?? 0) + (reset ? 1 : 0)
      data = previous && previous.messages === messages && previous.tools === tools && previous.conversation === conversation
        && previous.guidance === guidance && previous.consultations === consultations && previous.participants === participants
        && equal(previous.native_children, update.native_children)
        && previous.has_older === hasOlder && previous.next_revision === update.next_revision
        && previous.next_tool === update.next_tool ? previous : { ...update, generation, conversation, messages, tools, guidance, consultations, participants, has_older: hasOlder }
    } while (update.has_more)
    return data
  }, [id], data => {
    const pending = data?.messages.findLast(message => ['queued', 'running', 'steering'].includes(message.state)
      || ['pending', 'queued'].includes(message.steering?.state ?? ''))
    // The POST often returns just before a short reply commits. Fetch its delta once promptly.
    const first = pending && lastPending.current !== pending.id
    lastPending.current = pending?.id
    if (first) return 250
    return !data || pending || data.consultations?.some(item => item.state === 'queued' || item.state === 'running')
      || data.tools?.requests.some(request => request.state === 'pending') ? 1000 : 15000
  }, saved)
}
