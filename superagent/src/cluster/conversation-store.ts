/** Every ordinary-chat message update, including asynchronous steering receipts, advances its cursor. */
import type { Store } from '../app/store.ts'
import type { ConversationMessage } from './conversations.ts'
import { indexConversationMessage } from './memory-source.ts'
import { closeOutputInput, nextTranscriptOrder, recordAssistantFinal } from './assistant-messages.ts'

export function saveConversationMessage(store: Store, message: ConversationMessage): void {
  store.atomic(() => {
    const previousMessage = store.get<ConversationMessage>('master-chat-message:' + message.conversation_id + ':' + message.id)
    message.transcript_order = previousMessage?.transcript_order ?? nextTranscriptOrder(store, message.conversation_id)
    if (message.state === 'replied' && message.reply)
      message.reply_order = recordAssistantFinal(store, message.conversation_id, message.id, message.reply, message.blocks).seq
    else if (message.error) message.reply_order = previousMessage?.reply_order ?? nextTranscriptOrder(store, message.conversation_id)
    if (previousMessage?.assistant_message_ids) message.assistant_message_ids = [...new Set([...(message.assistant_message_ids ?? []), ...previousMessage.assistant_message_ids])]
    const key = 'master-chat-revision:' + message.conversation_id
    const previous = store.get<number>(key) ?? 0
    message.revision = previous + 1
    store.set(key, message.revision)
    store.set('master-chat-message:' + message.conversation_id + ':' + message.id, message)
    indexConversationMessage(store, message)
    // A receipt timeout is not an output terminal. The owning run closes this input on exit.
    if (['failed', 'cancelled', 'unknown'].includes(message.state) && !(message.state === 'unknown'
      && message.steering?.state === 'unknown' && message.steering.code !== 'host_restarted')) closeOutputInput(store, message.conversation_id, message.id,
      message.state === 'cancelled' ? 'cancelled' : message.state === 'unknown' ? 'unknown' : 'ended_without_answer', message.error)
    const index = 'master-chat-memory-index:' + message.conversation_id
    if (store.get<number>(index) === previous) store.set(index, message.revision)
  })
}
