/** Every ordinary-chat message update, including asynchronous steering receipts, advances its cursor. */
import type { Store } from '../app/store.ts'
import type { ConversationMessage } from './conversations.ts'

export function saveConversationMessage(store: Store, message: ConversationMessage): void {
  store.atomic(() => {
    const key = 'master-chat-revision:' + message.conversation_id
    message.revision = (store.get<number>(key) ?? 0) + 1
    store.set(key, message.revision)
    store.set('master-chat-message:' + message.conversation_id + ':' + message.id, message)
  })
}
