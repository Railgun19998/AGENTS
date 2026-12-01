/** Persistent conversations share the collaboration group chat; only plan mode creates tasks. */
import { useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { usePanel } from './provider.tsx'
import { usePoll } from './api.ts'
import { Button, Icon } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import { GroupChatMessages, TaskConversation, type ChatMessage } from './agents.tsx'
import STYLES from './fluent.css?raw'
import { ProjectMenu } from './task-projects.tsx'
import { AgentModelPicker } from './agent-model-picker.tsx'
import { TaskAttachmentList, useAttachmentDraft } from './attachments.tsx'
import { PermissionSelect, usePermissionDraft } from './workflow-permissions.tsx'
import { ChatToolInbox } from './chat-tools.tsx'
import type { ConversationMessage } from '../cluster/conversations.ts'
import { QueuedMessage } from './task-steering.tsx'
import { useConversationPage } from './conversation-feed.ts'

export function WorkspacePage({ projectId, conversationId, onSelect }: { projectId?: string; conversationId?: string; onSelect?: (id?: string) => void } = {}) {
  const [localSelected, setLocalSelected] = useState<string>()
  const selected = onSelect ? conversationId : localSelected
  const select = (id?: string) => { if (onSelect) onSelect(id); else setLocalSelected(id) }
  const { call } = usePanel(), recent = usePoll(() => call('GET conversations'), [!!onSelect], onSelect ? null : 15000)
  return <><style>{STYLES}</style><div className={'fc-workspace fc-command-workspace' + (selected ? ' has-task' : '')}>
    {selected ? <ConversationView key={selected} id={selected} /> : <>
      <div className="fc-command-hero"><h2>我们聊些什么？</h2></div>
      <ChatComposer key={projectId ?? 'unassigned'} projectId={projectId} created={id => { select(id); void recent.reload() }} />
    </>}
    {!onSelect && <section className="fc-recent-commands"><h3>最近对话</h3>{recent.error && <Message error>{recent.error.message}</Message>}
      <ul>{recent.data?.items.filter(chat => !projectId || chat.project_id === projectId).map(chat => <li key={chat.id}>
        <button type="button" aria-current={selected === chat.id ? 'page' : undefined} onClick={() => select(chat.id)}><Icon name="message" /><span>{chat.title}</span></button>
      </li>)}</ul>
    </section>}
  </div></>
}
function chatMessages(messages: ConversationMessage[]): ChatMessage[] {
  const delivery = { pending: '正在发送', queued: '等待下一步接收', delivered: '已送达运行时', rejected: '未送达', unknown: '接收结果未知' }
  return messages.flatMap(message => [{ key: 'chat:' + message.id, order: message.seq * 2, at: message.created_at, author: '你', recipient: '总控',
    text: message.text, user: true, kind: '用户消息', source: '对话原文 #' + message.seq, busy: message.state === 'running',
    pending: ['queued', 'steering', 'withdrawn'].includes(message.state),
    status: message.state === 'steered' && message.steering ? delivery[message.steering.state] : message.state === 'queued' ? '排队中' : message.state === 'steering' ? '正在引导'
      : message.state === 'withdrawn' ? '已删除排队消息' : message.state === 'running' ? '总控正在回复' : message.state === 'cancelled' ? '已停止回复' : message.state === 'unknown' ? '接收结果未知' : undefined },
    ...(message.reply || message.error ? [{ key: 'reply:' + message.id, order: message.seq * 2 + 1, at: message.replied_at ?? message.created_at,
      author: message.error ? '系统' : '总控', text: message.reply ?? message.error!, blocks: message.blocks, scopeId: message.conversation_id, fileChangesRef: message.file_changes_ref, kind: message.error ? '回复失败' : '总控回复',
      source: '对话原文 #' + message.seq, failure: !!message.error }] : [])])
}
function ConversationView({ id }: { id: string }) {
  const { call } = usePanel(), page = useConversationPage(id)
  const [history, setHistory] = useState<ConversationMessage[]>([]), [before, setBefore] = useState<number>(), [hasOlder, setHasOlder] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false), [historyError, setHistoryError] = useState('')
  const scroll = useRef<HTMLDivElement>(null), follow = useRef(true), anchor = useRef<{ top: number; height: number }>()
  const action = useMutation(page.reload), chat = page.data?.conversation
  const rows = useMemo(() => [...new Map([...history, ...(page.data?.messages ?? [])].map(message => [message.id, message])).values()].sort((a, b) => a.seq - b.seq), [history, page.data?.messages])
  const messages = useMemo(() => chatMessages(rows), [rows])
  useLayoutEffect(() => {
    if (!scroll.current) return
    if (anchor.current) { scroll.current.scrollTop = anchor.current.top + scroll.current.scrollHeight - anchor.current.height; anchor.current = undefined }
    else if (follow.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [page.data, history])
  async function older() {
    if (loadingOlder || !rows.length) return
    follow.current = false
    setLoadingOlder(true); setHistoryError('')
    try {
      const result = await call('GET conversations/:id', { id, query: { before_seq: before ?? rows[0]!.seq } })
      if (scroll.current) anchor.current = { top: scroll.current.scrollTop, height: scroll.current.scrollHeight }
      setHistory([...rows, ...result.messages]); setBefore(result.messages[0]?.seq); setHasOlder(result.has_older)
    } catch (error) { setHistoryError(error instanceof Error ? error.message : '历史读取失败。') }
    finally { setLoadingOlder(false) }
  }
  const olderAvailable = before === undefined ? page.data?.has_older : hasOlder
  const busy = rows.some(message => ['queued', 'running', 'steering'].includes(message.state))
  return <>{!chat?.task_id && !chat?.history_task_id && <header className="fc-section-heading fc-conversation-heading"><h2>{chat?.title ?? '正在读取对话…'}</h2><div className="fc-actions"><Button aria-label="刷新协作消息" title="刷新协作消息" icon={<Icon name="refresh" />} onClick={() => { void page.reload() }} /><TaskAttachmentList id={id} conversation toolbar toolEvents={page.data?.tools?.events} /></div></header>}
    {(page.error || action.error || historyError) && <Message error>{page.error?.message ?? (action.error || historyError)}</Message>}
    {olderAvailable && <Button variant="ghost" disabled={loadingOlder} onClick={() => { void older() }}>加载更早消息</Button>}
    {chat && <>
      {!chat.task_id && <ChatToolInbox id={id} tools={page.data?.tools} changed={page.reload} />}
      {chat.task_id || chat.history_task_id ? <TaskConversation key={chat.task_id ?? chat.history_task_id} id={(chat.task_id ?? chat.history_task_id)!} chatOnly compose={!!chat.task_id} approvals={!!chat.task_id} title={chat.title} intro={messages} toolEvents={page.data?.tools?.events} />
        : <section className="fc-conversation is-chat" aria-label="Agent 对话">
          <div className="fc-conversation-scroll" ref={scroll} onScroll={event => { const el = event.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64 }}>
            <GroupChatMessages id={id} messages={messages} />
          </div>
        </section>}
      {!chat.task_id && <ChatComposer id={id} projectId={chat.project_id} busy={busy} created={() => {}} changed={async () => { follow.current = true; await page.reload() }}
        queue={rows.some(message => ['queued', 'steering'].includes(message.state)) && <ol className="fc-message-queue" aria-label="待发送消息">{rows.filter(message => ['queued', 'steering'].includes(message.state)).map(message =>
          <QueuedMessage key={message.id} id={id} message={message} targets={page.data?.guidance?.targets ?? []} conversation changed={page.reload} />)}</ol>}
        stop={() => { void action.mutate('POST conversations/:id/stop', { id, body: {} }) }} />}
    </>}
  </>
}
function ChatComposer({ id, projectId, created, changed = async () => {}, busy = false, stop, queue }: {
  id?: string; projectId?: string; created: (id: string) => void; changed?: () => Promise<unknown>; busy?: boolean; stop?: () => void; queue?: ReactNode
}) {
  const [project, setProject] = useState(projectId ?? ''), [text, setText] = useState(''), [planning, setPlanning] = useState(false), [modelBusy, setModelBusy] = useState(false)
  const action = useMutation(changed), attachments = useAttachmentDraft(action.busy), permissions = usePermissionDraft()
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (action.busy || modelBusy || attachments.blocked || permissions.blocked || !text.trim() && !attachments.hasFiles || planning && (!project || busy)) return
    const input = { text: text.trim() || '请阅读并分析附件。', permission_mode: permissions.value, ...(attachments.ids.length ? { attachment_ids: attachments.ids } : {}) }
    if (!id && text.trim() === '自检' && !attachments.hasFiles) {
      const result = await action.mutate('POST task-groups', { body: { goal: '自检', ...(project ? { project_id: project } : {}), mode: 'agent', permission_mode: permissions.value } })
      if (result) { setText(''); created(result.task.id) }
      return
    }
    const result = id ? planning
      ? await action.mutate('POST conversations/:id/plan', { id, body: { ...input, ...(!projectId && project ? { project_id: project } : {}), permission_mode: permissions.value } })
      : await action.mutate('POST conversations/:id/messages', { id, body: input })
      : await action.mutate('POST conversations', { body: { ...input, ...(project ? { project_id: project } : {}), mode: planning ? 'plan' : 'chat', ...(planning ? { permission_mode: permissions.value } : {}) } })
    if (result) { attachments.clear(); setText(''); setPlanning(false); created(result.conversation.id) }
  }
  return <div className="fc-command-input">{queue}<form className="fc-composer fc-chat-composer" aria-label="群聊消息" onDragOver={attachments.onDragOver} onDrop={attachments.onDrop} onSubmit={event => { void submit(event) }}>
    <textarea aria-label="给总控的指令" rows={2} required={!attachments.hasFiles} maxLength={16000} value={text} disabled={action.busy} onPaste={attachments.onPaste}
      onChange={event => setText(event.target.value)} placeholder={planning ? '描述需要总控安排的任务…' : '和总控聊聊…'} onKeyDown={event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form?.requestSubmit() }
      }} />
    {attachments.picker}
    <div className="fc-composer-tools">{attachments.addButton}<div className="fc-composer-actions"><AgentModelPicker disabled={action.busy} onBusyChange={setModelBusy} />
      {busy && stop && <Button aria-label="停止回复" disabled={action.busy} onClick={stop}>停止回复</Button>}
      <Button className="fc-composer-send" type="submit" variant="primary" aria-label="发送指令" disabled={action.busy || modelBusy || attachments.blocked || permissions.blocked || planning && (!project || busy) || !text.trim() && !attachments.hasFiles} icon={<Icon name="arrow-up" size={18} />}><span className="fc-sr-only">发送</span></Button>
    </div></div>
  </form><div className="fc-composer-context"><ProjectMenu value={project} onChange={value => { setProject(value); if (!value) setPlanning(false) }} disabled={!!id && !!projectId || action.busy} />
    <Button className="fc-context-chip" disabled={action.busy} onClick={attachments.browse} icon={<Icon name="file" />}>文件</Button>
    <PermissionSelect value={permissions.value} onChange={permissions.onChange} disabled={action.busy || permissions.blocked} />
    <label className="fc-context-chip fc-mode-switch"><input type="checkbox" checked={planning} disabled={action.busy || busy} onChange={event => setPlanning(event.target.checked)} />计划模式</label>
  </div>
  {planning && !project && <p className="fc-composer-hint" role="status">选择所属项目后，由总控安排计划与执行设定。</p>}
  {action.error && <Message error>{action.error}</Message>}
  {!id && <div className="fc-command-suggestions"><Button variant="outline" onClick={() => { setText('自检'); setPlanning(false) }}>检查子 Agent 可达性</Button></div>}
  </div>
}
