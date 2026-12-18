/** Persistent conversations share the collaboration group chat; managed collaboration and meeting confirmation can create tasks. */
import { invitesPlanner, MeetingLinks, MeetingNavigation } from './meetings.tsx'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type Dispatch, type SetStateAction } from 'react'
import { usePanel } from './provider.tsx'
import { usePoll } from './api.ts'
import { Button, Icon } from './controls.tsx'
import { Message, useConversationDeletion, useMutation } from './cluster-actions.tsx'
import { assistantChatMessage, GroupChatMessages, TaskConversation, type ChatMessage } from './agents.tsx'
import { steeringLabel } from './steering-status.ts'
import STYLES from './fluent.css?raw'
import { ProjectMenu } from './task-projects.tsx'
import { ProjectEnvironmentControl } from './project-environment.tsx'
import { AgentModelPicker } from './agent-model-picker.tsx'
import { AttachmentProgress, useAttachmentDraft } from './attachments.tsx'
import { PermissionSelect, usePermissionDraft } from './workflow-permissions.tsx'
import { ChatToolInbox } from './chat-tools.tsx'
import type { ConversationMessage, ChatInput } from '../cluster/conversations.ts'
import type { Consultation } from '../cluster/consultations.ts'
import { QueuedMessage } from './task-steering.tsx'
import { conversationProgressMessages, useConversationPage } from './conversation-feed.ts'
import { qqDeliveryLabel } from '../cluster/qq-model.ts'
import { useMessageOutbox, type MessageOutbox } from './message-outbox.ts'
import type { AttachmentRef } from '../cluster/attachment-model.ts'
import type { AgentProfile } from '../cluster/configuration-model.ts'
import { HybridContextDrawer } from './context-drawer.tsx'

export function WorkspacePage({ projectId, conversationId, onSelect }: { projectId?: string; conversationId?: string; onSelect?: (id?: string) => void } = {}) {
  const outbox = useMessageOutbox()
  const [localSelected, setLocalSelected] = useState<string>()
  const selected = onSelect ? conversationId : localSelected
  const select = (id?: string) => { if (onSelect) onSelect(id); else setLocalSelected(id) }
  const { call } = usePanel(), recent = usePoll(() => call('GET conversations'), [!!onSelect], onSelect ? null : 15000)
  const items = recent.data?.items.filter(chat => !projectId || chat.project_id === projectId)
  const removal = useConversationDeletion(recent.reload, id => {
    if (selected === id) select(items?.find(item => item.id !== id && !item.project_id)?.id)
  })
  return <><style>{STYLES}</style><div className={'fc-workspace fc-command-workspace' + (selected || outbox.merge([], 'new').length ? ' has-task' : '')}>
    {selected ? <ConversationView key={selected} id={selected} outbox={outbox} /> : <>
      {outbox.merge([], 'new').length ? <section className="fc-conversation is-chat" aria-label="Agent 对话"><div className="fc-conversation-scroll"><GroupChatMessages id="new" messages={outbox.merge([], 'new')} /></div></section>
        : <div className="fc-command-hero">
          <span className="fc-command-mark" aria-hidden="true"><Icon name="session" size={26} /></span>
          <div className="fc-command-hero-body">
            <h2>我们聊些什么？</h2>
            <p>总控可以按需安排协作。开启「规划模式」，与总控和规划 Agent 在会议室讨论方案。</p>
          </div>
        </div>}
      <ChatComposer key={projectId ?? 'unassigned'} projectId={projectId} outbox={outbox} created={id => { select(id); void recent.reload() }} />
    </>}
    {!onSelect && <section className="fc-recent-commands"><h3>最近对话</h3>{recent.error && <Message error>{recent.error.message}</Message>}
      <ul>{items?.map(chat => <li key={chat.id}>
        <button type="button" aria-current={selected === chat.id ? 'page' : undefined} onClick={() => select(chat.id)}><Icon name="message" /><span>{chat.title}</span></button>
        {!chat.project_id && removal.button(chat)}
      </li>)}</ul>
      {removal.dialog}
    </section>}
  </div></>
}
function chatMessages(messages: ConversationMessage[], consultations: Consultation[] = [], projectId?: string): ChatMessage[] {
  const byMessage = new Map<string, Consultation[]>()
  for (const item of consultations) {
    const list = byMessage.get(item.message_id) ?? []
    list.push(item)
    byMessage.set(item.message_id, list)
  }
  return messages.flatMap(message => {
    const msgConsultations = byMessage.get(message.id) ?? []
    const hasReply = !!(message.reply || message.error)
    return [{ key: 'chat:' + message.id, sourceKey: 'chat:' + message.id, order: message.seq * 2, at: message.created_at, author: message.meeting_id ? '会议室' : '你', recipient: '总控',
      text: message.text, user: !message.meeting_id, kind: message.meeting_id ? '讨论结论' : message.qq ? '来自 QQ' : '用户消息', source: '对话原文 #' + message.seq, busy: message.state === 'running',
      pending: ['queued', 'steering', 'withdrawn'].includes(message.state),
      ...(!hasReply && msgConsultations.length ? { consultations: msgConsultations } : {}),
      status: message.state === 'steered' && message.steering ? steeringLabel(message.steering) : message.state === 'queued' ? '排队中' : message.state === 'steering' ? '正在发送引导'
        : message.state === 'withdrawn' ? '已删除排队消息' : message.state === 'running' ? (message.waiting_consultations ? '正在协同成员处理' : '总控正在回复') : message.state === 'cancelled' ? '已停止回复' : message.state === 'unknown' ? '接收结果未知' : undefined },
      ...(message.assistant_messages ?? []).map(assistantChatMessage),
      ...(hasReply ? [{ key: 'reply:' + message.id, sourceKey: 'reply:' + message.id, order: message.seq * 2 + 1, at: message.failed_at ?? message.replied_at ?? message.created_at,
        author: message.error ? '系统' : '总控', agentId: message.error ? undefined : 'orchestrator', text: message.reply ?? message.error!, blocks: message.blocks, scopeId: message.conversation_id, fileChangesRef: message.file_changes_ref, kind: message.error ? '回复失败' : '总控回复',
        ...(msgConsultations.length ? { consultations: msgConsultations } : {}),
        ...(message.invited_meeting_id && projectId ? { invitedMeeting: { projectId, id: message.invited_meeting_id, topic: message.invited_meeting_topic } } : {}),
        source: '对话原文 #' + message.seq, status: qqDeliveryLabel(message.qq?.delivery), failure: !!message.error }] : [])]
  })
}
function ConversationView({ id, outbox }: { id: string; outbox: MessageOutbox }) {
  const { call } = usePanel(), page = useConversationPage(id)
  const [drawerOpen, setDrawerOpen] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 1180)
  const [profiles, setProfiles] = useState<AgentProfile[]>()
  const [history, setHistory] = useState<ConversationMessage[]>([]), [before, setBefore] = useState<number>(), [hasOlder, setHasOlder] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false), [historyError, setHistoryError] = useState('')
  const [references, setReferences] = useState<AttachmentRef[]>([])
  const scroll = useRef<HTMLDivElement>(null), follow = useRef(true), anchor = useRef<{ top: number; height: number }>()
  const action = useMutation(page.reload), chat = page.data?.conversation
  useEffect(() => {
    if (!drawerOpen || profiles !== undefined || chat?.task_id || chat?.history_task_id) return
    let cancelled = false
    void call('GET agent-profiles').then(value => { if (!cancelled) setProfiles(value) }, () => {})
    return () => { cancelled = true }
  }, [call, drawerOpen, profiles, chat?.task_id, chat?.history_task_id])
  const rows = useMemo(() => [...new Map([...history, ...(page.data?.messages ?? [])].map(message => [message.id, message])).values()].sort((a, b) => a.seq - b.seq), [history, page.data?.messages])
  const messages = useMemo(() => outbox.merge([...chatMessages(rows, page.data?.consultations, chat?.project_id), ...conversationProgressMessages(page.data?.tools?.events ?? [], id,
    new Set(rows.filter(row => ['failed','cancelled','replied','unknown'].includes(row.state)).map(row => row.id)))], id), [rows, page.data?.consultations, chat?.project_id, page.data?.tools?.events, outbox.entries, id])
  useLayoutEffect(() => {
    if (!scroll.current) return
    if (anchor.current) { scroll.current.scrollTop = anchor.current.top + scroll.current.scrollHeight - anchor.current.height; anchor.current = undefined }
    else if (follow.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [page.data, history, outbox.entries])
  async function older(beforeMerge?: () => void) {
    if (loadingOlder || !rows.length) return
    follow.current = false
    setLoadingOlder(true); setHistoryError('')
    try {
      const result = await call('GET conversations/:id', { id, query: { before_seq: before ?? rows[0]!.seq } })
      beforeMerge?.()
      if (scroll.current) anchor.current = { top: scroll.current.scrollTop, height: scroll.current.scrollHeight }
      setHistory([...rows, ...result.messages]); setBefore(result.messages[0]?.seq); setHasOlder(result.has_older)
    } catch (error) { setHistoryError(error instanceof Error ? error.message : '历史读取失败。') }
    finally { setLoadingOlder(false) }
  }
  const olderAvailable = before === undefined ? page.data?.has_older : hasOlder
  const request = page.data?.tools?.requests.find(item => item.state === 'pending')
  const masterStatus = request ? request.method === 'item/tool/requestUserInput' ? '等待补充' : '等待审批'
    : rows.some(row => row.state === 'running' && row.waiting_consultations) ? '协同中'
    : rows.some(row => row.state === 'running') ? '思考中' : rows.some(row => ['queued', 'steering'].includes(row.state)) ? '排队中'
    : ({ failed: '回复失败', cancelled: '已停止', replied: '已回复', unknown: '状态未知' } as Record<string, string>)[rows.at(-1)?.state ?? ''] ?? '待命'
  const busy = rows.some(message => ['queued', 'running', 'steering'].includes(message.state))
    || !!page.data?.consultations?.some(item => item.state === 'queued' || item.state === 'running')
  return <>{!chat?.task_id && !chat?.history_task_id && <header className="fc-section-heading fc-conversation-heading"><h2>{chat?.title ?? '正在读取对话…'}</h2><div className="fc-actions"><Button variant="ghost" size="sm" className="fc-drawer-toggle" aria-label="概览面板" aria-expanded={drawerOpen} icon={<Icon name="team" size={14} />} onClick={() => setDrawerOpen(!drawerOpen)}>概览</Button></div></header>}
    {(page.error || action.error || historyError) && <Message error>{page.error?.message ?? (action.error || historyError)}</Message>}
    {!chat?.task_id && !chat?.history_task_id && <AttachmentProgress id={id} />}
    {olderAvailable && !chat?.task_id && !chat?.history_task_id && <Button variant="ghost" disabled={loadingOlder} onClick={() => { void older() }}>加载更早消息</Button>}
    {!chat && messages.length > 0 && <section className="fc-conversation is-chat" aria-label="Agent 对话"><div className="fc-conversation-scroll" ref={scroll}><GroupChatMessages id={id} messages={messages} active={busy} /></div></section>}
    {chat && <>
      {chat.project_id && <MeetingLinks project={chat.project_id} conversation={id} task={chat.task_id} />}
      {!chat.task_id && <ChatToolInbox id={id} tools={page.data?.tools} changed={page.reload} />}
      {chat.task_id || chat.history_task_id ? <TaskConversation key={chat.task_id ?? chat.history_task_id} id={(chat.task_id ?? chat.history_task_id)!} chatOnly compose={!!chat.task_id} approvals={!!chat.task_id} title={chat.title} intro={messages} toolEvents={page.data?.tools?.events}
        originalHistory={{ has_older: !!olderAvailable, loading: loadingOlder, load: older }} />
        : <div className="fc-chat-stage">
          <div className="fc-chat-stage-main">
            <section className="fc-conversation is-chat" aria-label="Agent 对话">
              <div className="fc-conversation-scroll" ref={scroll} onScroll={event => { const el = event.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64; if (el.scrollTop < 48 && !follow.current && olderAvailable) void older() }}>
                <GroupChatMessages id={id} messages={messages} active={busy} />
              </div>
            </section>
            <ChatComposer id={id} projectId={chat.project_id} latest={rows.at(-1)} busy={busy} outbox={outbox} references={references} setReferences={setReferences} beforeSend={() => { follow.current = true }} created={() => {}} changed={page.reload}
              queue={rows.some(message => ['queued', 'steering'].includes(message.state)) && <ol className="fc-message-queue" aria-label="待发送消息">{rows.filter(message => ['queued', 'steering'].includes(message.state)).map(message =>
                <QueuedMessage key={message.id} id={id} message={message} targets={page.data?.guidance?.targets ?? []} conversation changed={page.reload} />)}</ol>}
              stop={() => { void action.mutate('POST conversations/:id/stop', { id, body: {} }) }} />
          </div>
          <HybridContextDrawer open={drawerOpen} scopeId={id} scopeTitle={chat.title} profiles={profiles} participants={page.data?.participants} masterStatus={masterStatus} conversation toolEvents={page.data?.tools?.events}
            onReference={file => { if (!references.some(item => item.id === file.id)) setReferences([...references, file]) }} />
        </div>}
      {chat.history_task_id && !chat.task_id && <ChatComposer id={id} projectId={chat.project_id} latest={rows.at(-1)} busy={busy} outbox={outbox} references={references} setReferences={setReferences} beforeSend={() => { follow.current = true }} created={() => {}} changed={page.reload}
        queue={rows.some(message => ['queued', 'steering'].includes(message.state)) && <ol className="fc-message-queue" aria-label="待发送消息">{rows.filter(message => ['queued', 'steering'].includes(message.state)).map(message =>
          <QueuedMessage key={message.id} id={id} message={message} targets={page.data?.guidance?.targets ?? []} conversation changed={page.reload} />)}</ol>}
        stop={() => { void action.mutate('POST conversations/:id/stop', { id, body: {} }) }} />}
    </>}
  </>
}
type ChatSubmission = { key: string; input: ChatInput; draft: string; planning: boolean; project: string }
function ChatComposer({ id, projectId, latest, created, changed = async () => {}, busy = false, stop, queue, outbox, beforeSend, references = [], setReferences }: {
  id?: string; projectId?: string; created: (id: string) => void; changed?: () => Promise<unknown>; busy?: boolean; stop?: () => void; queue?: ReactNode
  latest?: ConversationMessage; outbox: MessageOutbox; beforeSend?: () => void
  references?: AttachmentRef[]; setReferences?: Dispatch<SetStateAction<AttachmentRef[]>>
}) {
  const { call } = usePanel(), projects = usePoll(() => call('GET projects'), [])
  const [project, setProject] = useState(projectId ?? ''), [text, setText] = useState(''), [planning, setPlanning] = useState(false), [modelBusy, setModelBusy] = useState(false)
  const nav = useContext(MeetingNavigation), meeting = planning || invitesPlanner(text)
  const [delivery, setDelivery] = useState<'auto' | 'queue'>('auto')
  const currentProject = projects.data?.find(item => item.id === project)
  const form = useRef<HTMLFormElement>(null), locked = useRef(false), retrySend = useRef<(send: ChatSubmission) => void>(), attempt = useRef<ChatSubmission>()
  const action = useMutation(async () => {}), attachments = useAttachmentDraft(action.busy), permissions = usePermissionDraft()
  retrySend.current = send => { void submit({ preventDefault() {} } as FormEvent, send) }
  async function submit(event: FormEvent, resend?: ChatSubmission) {
    event.preventDefault()
    if (locked.current || action.busy || !resend && (modelBusy || attachments.blocked || permissions.blocked || !text.trim() && !attachments.hasFiles && !references.length || meeting && (!project || busy))) return
    let send: ChatSubmission = resend ?? { key: crypto.randomUUID(), input: { text: text.trim() || '请阅读并分析附件。', permission_mode: permissions.value,
      ...(!planning ? { delivery } : {}),
      ...(references.length ? { reference_attachment_ids: references.map(file => file.id) } : {}),
      ...(attachments.ids.length ? { attachment_ids: attachments.ids } : {}) }, draft: text, planning: meeting, project }
    if (!resend && attempt.current && JSON.stringify({ ...send, key: '' }) === JSON.stringify({ ...attempt.current, key: '' })) send = attempt.current
    attempt.current = send
    const { input, key, draft } = send, clearDraft = !resend || text === draft
    if (send.planning) {
      const room = await action.mutate('POST meetings', { body: { text: input.text, project_id: send.project,
        conversation_id: id, permission_mode: input.permission_mode, attachment_ids: input.attachment_ids,
        reference_attachment_ids: input.reference_attachment_ids } }, undefined, key)
      if (room) { attempt.current = undefined; attachments.clear(); setReferences?.([]); setText(''); setPlanning(false); nav?.room(room.project_id, room.id) }
      return
    }
    locked.current = true; if (clearDraft) setText('')
    beforeSend?.()
    outbox.begin(id ?? 'new', key, input.text, '总控', input.attachment_ids?.length ?? 0, () => retrySend.current?.(send))
    const accepted = (result: { conversation: { id: string; task_id?: string }; messages: ConversationMessage[] }) => {
      const sent = result.messages.at(-1)
      outbox.accept(key, result.conversation.id, sent ? ['chat:' + sent.id] : [],
        sent?.state === 'running' ? '总控正在回复' : sent?.state === 'queued' ? '排队中' : '已发送', sent?.state === 'running')
    }
    const settled = (ok: boolean) => {
      locked.current = false
      if (ok) {
        if (attempt.current?.key === key) attempt.current = undefined
        if (JSON.stringify(attachments.ids) === JSON.stringify(input.attachment_ids ?? [])) attachments.clear()
        setReferences?.(current => current.filter(file => !input.reference_attachment_ids?.includes(file.id)))
        if (clearDraft) setPlanning(false)
        void changed().catch(() => {})
      } else { if (clearDraft) setText(draft); outbox.fail(key) }
    }
    if (!id && draft.trim() === '自检' && !input.attachment_ids?.length) {
      const result = await action.mutate('POST task-groups', { body: { goal: '自检', ...(send.project ? { project_id: send.project } : {}), mode: 'agent', permission_mode: input.permission_mode } }, value => outbox.accept(key, value.task.id, ['goal:0']), key)
      settled(!!result)
      if (result) created(result.task.id)
      return
    }
    const result = id ? await action.mutate('POST conversations/:id/messages', { id, body: input }, accepted, key)
      : await action.mutate('POST conversations', { body: { ...input, ...(send.project ? { project_id: send.project } : {}), mode: 'chat' } }, accepted, key)
    settled(!!result)
    if (result) created(result.conversation.id)
  }
  async function startTeam() {
    if (!id || !project || !latest?.team_requested) return
    const result = await action.mutate('POST conversations/:id/plan', { id, body: { text: latest.text, project_id: project,
      permission_mode: latest.permission_mode, reference_attachment_ids: [...new Set([...latest.attachment_ids, ...latest.reference_attachment_ids ?? []])] } })
    if (result) { void changed(); nav?.runtime(project, id) }
  }
  async function startInvitedMeeting() {
    if (!id || !project || !latest?.planner_requested) return
    const topic = latest.planner_requested.topic + (latest.planner_requested.focus ? '\n关注点：' + latest.planner_requested.focus : '')
    const room = await action.mutate('POST meetings', { body: { project_id: project, conversation_id: id, text: topic,
      permission_mode: latest.permission_mode, reference_attachment_ids: [...new Set([...latest.attachment_ids, ...latest.reference_attachment_ids ?? []])] } })
    if (room) { void changed(); nav?.room(room.project_id, room.id) }
  }
  return <div className="fc-command-input">{queue}
    {latest?.team_requested && !busy && <div className="fc-actions">
      <Button variant="outline" disabled={!project || action.busy} onClick={() => void startTeam()}>在所选项目发起协作</Button>
    </div>}
    {latest?.planner_requested && !busy && <div className="fc-actions">
      <Button variant="outline" disabled={!project || action.busy} onClick={() => void startInvitedMeeting()}>在所选项目发起讨论</Button>
    </div>}<div className="fc-sender-shell"><form ref={form} className="fc-composer fc-chat-composer" aria-label="群聊消息" onDragOver={attachments.onDragOver} onDrop={attachments.onDrop} onSubmit={event => { void submit(event) }}>
    <textarea aria-label="给总控的指令" rows={2} required={!attachments.hasFiles && !references.length} maxLength={16000} value={text} disabled={action.busy} onPaste={attachments.onPaste}
      onChange={event => setText(event.target.value)} placeholder={meeting ? '在会议室讨论项目目标和方案…' : '和总控聊聊，或 @规划 发起讨论…'} onKeyDown={event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form?.requestSubmit() }
      }} />
    {attachments.picker}
    {!!references.length && <ul className="fc-attachments" aria-label="本条引用附件">{references.map(file => <li key={file.id}><span>引用：{file.name}</span>
      <Button aria-label={`取消引用 ${file.name}`} disabled={action.busy} onClick={() => setReferences?.(references.filter(item => item.id !== file.id))}>移除</Button></li>)}</ul>}
    <div className="fc-composer-tools"><div className="fc-composer-actions"><AgentModelPicker disabled={action.busy} onBusyChange={setModelBusy} />
      {busy && stop && <Button className="fc-composer-pause" aria-label="停止回复" title="停止回复" disabled={action.busy} onClick={stop} icon={<Icon name="pause" size={16} />}><span className="fc-sr-only">停止回复</span></Button>}
      <Button className="fc-composer-send" type="submit" variant="primary" aria-label="发送指令" disabled={action.busy || modelBusy || attachments.blocked || permissions.blocked || meeting && (!project || busy) || !text.trim() && !attachments.hasFiles && !references.length} icon={<Icon name="arrow-up" size={18} />}><span className="fc-sr-only">发送</span></Button>
    </div></div>
  </form><div className="fc-composer-context">{attachments.addButton}
    <ProjectMenu value={project} onChange={value => { setProject(value); if (!value) setPlanning(false) }} disabled={!!id && !!projectId || action.busy} projects={projects.data} projectsError={projects.error} reloadProjects={projects.reload} />
    <PermissionSelect value={permissions.value} onChange={permissions.onChange} disabled={action.busy || permissions.blocked} />
    {busy && !meeting && <FollowupMenu value={delivery} onChange={setDelivery} disabled={action.busy} />}
    <div className="fc-composer-context-end">
      <ProjectEnvironmentControl project={currentProject} changed={projects.reload} disabled={action.busy} />
      <label className="fc-context-chip fc-mode-switch"><input type="checkbox" checked={planning} disabled={action.busy || busy} onChange={event => setPlanning(event.target.checked)} />规划模式</label>
    </div>
  </div></div>
  {meeting && busy && <p className="fc-composer-hint" role="status">请等待当前回复结束，再进入会议室。</p>}
  {meeting && !project && <p className="fc-composer-hint" role="status">请选择所属项目，再进入会议室。</p>}
  {action.error && <Message error>{action.error}</Message>}
  </div>
}

function FollowupMenu({ value, onChange, disabled }: { value: 'auto' | 'queue'; onChange: (value: 'auto' | 'queue') => void; disabled: boolean }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null)
  useEffect(() => { if (disabled) setOpen(false) }, [disabled])
  useLayoutEffect(() => {
    if (!open || !root.current || !menu.current) return
    const left = root.current.getBoundingClientRect().left, width = menu.current.getBoundingClientRect().width
    menu.current.style.left = `${Math.max(12 - left, Math.min(0, window.innerWidth - 12 - left - width))}px`
    menu.current.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus()
  }, [open])
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    const reposition = () => setOpen(false)
    document.addEventListener('pointerdown', outside); window.addEventListener('resize', reposition)
    return () => { document.removeEventListener('pointerdown', outside); window.removeEventListener('resize', reposition) }
  }, [open])
  function close() { setOpen(false); trigger.current?.focus() }
  return <div ref={root} className="fc-followup-context" onKeyDown={event => {
    if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); close() }
    if (event.key === 'Tab' && open) close()
    if (!disabled && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      if (!open) { setOpen(true); return }
      const items = [...menu.current!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      const index = items.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1)
      items[(next + items.length) % items.length]?.focus()
    }
  }}>
    <button ref={trigger} type="button" className="fc-context-chip fc-followup-control" title="跟进方式" aria-label="跟进消息处理方式" aria-haspopup="menu" aria-expanded={open}
      disabled={disabled} onClick={() => setOpen(!open)}><Icon name={value === 'auto' ? 'steer' : 'queue'} /><span>{value === 'auto' ? '自动引导' : '排队'}</span><Icon name="chevron-down" size={12} /></button>
    {open && <div ref={menu} className="fc-project-menu fc-followup-menu" role="menu" aria-label="选择跟进方式">{(['auto', 'queue'] as const).map(mode =>
      <button key={mode} type="button" role="menuitemradio" aria-checked={mode === value} tabIndex={-1} onClick={() => { onChange(mode); close() }}>
        <Icon name={mode === 'auto' ? 'steer' : 'queue'} /><span>{mode === 'auto' ? '自动引导' : '排队'}</span>{mode === value && <Icon name="check" />}
      </button>)}</div>}
  </div>
}
