/** Every ordinary-chat message update, including asynchronous steering receipts, advances its cursor. */
import type { Store } from '../app/store.ts'
import type { ConversationMessage } from './conversations.ts'
import { indexConversationMessage } from './memory-source.ts'

export function saveConversationMessage(store: Store, message: ConversationMessage): void {
  store.atomic(() => {
    const key = 'master-chat-revision:' + message.conversation_id
    const previous = store.get<number>(key) ?? 0
    message.revision = previous + 1
    store.set(key, message.revision)
    store.set('master-chat-message:' + message.conversation_id + ':' + message.id, message)
    indexConversationMessage(store, message)
    const index = 'master-chat-memory-index:' + message.conversation_id
    if (store.get<number>(index) === previous) store.set(index, message.revision)
  })
}
