import type { Store } from '../app/store.ts'
import type { Conversation, ConversationMessage } from './conversations.ts'
import { auxiliaryService } from './auxiliary.ts'
import { redactValue } from './redaction.ts'

const live = new WeakMap<Store, Map<string, AbortController>>()
export function cancelTitle(store: Store, id: string) {
  store.afterCommit(() => live.get(store)?.get(id)?.abort())
}

/** Claim the first meaningful input in the same transaction as enqueue. Reads and recovery never submit it. */
export function claimTitle(store: Store, chat: Conversation, message: ConversationMessage) {
  if (chat.task_id || chat.history_task_id) return
  const service = auxiliaryService(store)
  const config = service.configuration(), rule = config.features.title
  if (rule.enabled && (rule.source !== 'default' || config.default_model)) message.title_mode = 'auxiliary'
  if (chat.custom_title || chat.auxiliary_title === 'claimed' || (message.seq !== 1 && chat.auxiliary_title !== 'waiting')) return
  if (!message.title_mode && !chat.auxiliary_title) return
  const text = message.text.split('\n附件保存失败（其他成功附件继续处理）：', 1)[0]!.trim()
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
  const input = String(redactValue(text, { secrets: service.secrets(), maxLength: 2000 }))
  const temporary = chat.title = input.replace(/\s+/g, ' ').trim().slice(0, 80) || '新对话'
  if (!route || route.error) return
  const { id, owner, project_id } = chat
  const check = () => {
    if (!store.db.isOpen) return
    const current = store.get<Conversation>('master-chat:' + id)
    const source = store.get<ConversationMessage>('master-chat-message:' + id + ':' + message.id)
    const project = project_id && store.cluster.projects.get(project_id)
    if (project_id && (!project || project.owner !== owner || project.deleted_at)) return
    if (current && source && !['cancelled', 'withdrawn'].includes(source.state) && current.owner === owner && !current.task_id &&
      !current.history_task_id && current.project_id === project_id && current.title === temporary && !current.custom_title) return current
  }
  store.afterCommit(() => {
    const controller = new AbortController()
    let requests = live.get(store)
    if (!requests) live.set(store, requests = new Map())
    requests.set(id, controller)
    void Promise.resolve().then(async () => {
      const title = await service.run(route, { input, signal: controller.signal, scope: JSON.stringify([owner, project_id, id]), valid: () => !!check() })
      const current = check()
      if (current && !controller.signal.aborted) store.set('master-chat:' + id, { ...current, title })
    }).catch(() => { /* The persisted excerpt remains the title. */ }).finally(() => requests.delete(id))
  })
}
