import type { Store } from '../app/store.ts'
import type { Key } from '../kv.ts'
import type { Conversation, ConversationMessage } from './conversations.ts'
import type { Meeting } from './meetings.ts'
import { auxiliaryService, type AuxiliaryRoute } from './auxiliary.ts'
import { redactText } from './redaction.ts'

const live = new WeakMap<Store, Map<string, AbortController>>()
export function cancelTitle(store: Store, key: string) {
  store.afterCommit(() => live.get(store)?.get(key)?.abort())
}

const body = (text: string) => text.split('\n附件保存失败（其他成功附件继续处理）：', 1)[0]!.trim()
const titleInput = (store: Store, text: string) => redactText(text, { secrets: auxiliaryService(store).secrets(), maxLength: 2000 })

/** Claim the first meaningful input in the same transaction as enqueue. Reads and recovery never submit it. */
export function claimTitle(store: Store, chat: Conversation, message: ConversationMessage) {
  if (chat.task_id || chat.history_task_id) return
  const service = auxiliaryService(store)
  const config = service.configuration(), rule = config.features.title
  if (rule.enabled && (rule.source !== 'default' || config.default_model)) message.title_mode = 'auxiliary'
  if (chat.custom_title || chat.auxiliary_title === 'claimed' || (message.seq !== 1 && chat.auxiliary_title !== 'waiting')) return
  if (!message.title_mode && !chat.auxiliary_title) return
  const text = body(message.text)
  const placeholder = text === '〔用户发送了附件，请查看附件内容〕'
  const hasFiles = placeholder || message.attachment_ids.length || message.reference_attachment_ids?.length
  if (placeholder || !/[\p{L}\p{N}]/u.test(text) || (hasFiles && /^请(?:阅读并分析|分析|查看)(?:附件|图片)。?$/.test(text))) {
    chat.title = hasFiles ? '附件分析' : '新对话'
    chat.auxiliary_title = 'waiting'
    return
  }
  if (!message.title_mode) {
    delete chat.auxiliary_title
    message.title_mode = 'resume_master'
    return
  }
  const route = service.resolve('title', config)
  chat.auxiliary_title = 'claimed'
  const input = titleInput(store, text)
  chat.title = input.replace(/\s+/g, ' ').trim().slice(0, 80) || '新对话'
  if (!route || route.error) return
  const messageKey = 'master-chat-message:' + chat.id + ':' + message.id
  scheduleTitle(store, 'master-chat:' + chat.id, chat, route, input, current => {
    const source = store.get<ConversationMessage>(messageKey)
    return !!source && !['cancelled', 'withdrawn'].includes(source.state) &&
      !current.task_id && !current.history_task_id && !current.custom_title
  })
}

/** Only called for a newly created room. The invitation focus and meeting transcript stay out of the request. */
export function claimMeetingTitle(store: Store, key: Key<Meeting>, room: Meeting, topic: string) {
  const route = auxiliaryService(store).resolve('title')
  if (!route) return
  const text = body(topic)
  if (!/[\p{L}\p{N}]/u.test(text) || (room.attachment_ids.length && text === '请结合附件讨论。')) return
  const input = titleInput(store, text)
  room.title = input.slice(0, 80) || '新建讨论'
  if (route.error) return
  const { task_id, conversation_id } = room
  const first = room.entries[0]!
  scheduleTitle(store, key, room, route, input, current =>
    current.state !== 'ended' && current.state !== 'transferred' && !current.topic_start &&
    current.task_id === task_id && current.conversation_id === conversation_id &&
    current.entries[0]?.at === first.at && current.entries[0].text === first.text)
}

type TitleTarget = Pick<Conversation, 'id' | 'owner' | 'project_id' | 'title'>

function scheduleTitle<T extends TitleTarget>(store: Store, key: Key<T>, target: T, route: AuxiliaryRoute,
  input: string, valid: (current: T) => boolean) {
  const { id, owner, project_id, title: temporary } = target
  const check = () => {
    if (!store.db.isOpen) return
    const current = store.get(key)
    const project = project_id && store.cluster.projects.get(project_id)
    if (project_id && (!project || project.owner !== owner || project.deleted_at)) return
    if (current && current.id === id && current.owner === owner && current.project_id === project_id &&
      current.title === temporary && valid(current)) return current
  }
  store.afterCommit(() => {
    const controller = new AbortController()
    let requests = live.get(store)
    if (!requests) live.set(store, requests = new Map())
    requests.set(key, controller)
    void Promise.resolve().then(async () => {
      const title = await auxiliaryService(store).run(route, { input, signal: controller.signal, scope: JSON.stringify([owner, project_id, key]), valid: () => !!check() })
      const current = check()
      if (current && !controller.signal.aborted) store.set(key, { ...current, title })
    }).catch(() => { /* The persisted excerpt remains the title. */ }).finally(() => requests.delete(key))
  })
}
