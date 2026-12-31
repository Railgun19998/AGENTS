/** Persistent conversations share the collaboration group chat; managed collaboration and meeting confirmation can create tasks. */
import { invitesPlanner, MeetingLinks, MeetingNavigation } from './meetings.tsx'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode, type Dispatch, type SetStateAction } from 'react'
import { usePanel } from './provider.tsx'
import { usePoll } from './api.ts'
import { usePagePoll, usePageScroll, usePageState } from './page-cache.ts'
import { Button, Icon, Input, Modal } from './controls.tsx'
import { Message, useConversationDeletion, useMutation } from './cluster-actions.tsx'
import { conclusionCards, assistantChatMessage, GroupChatMessages, orchestratorName, TaskConversation, type ChatMessage } from './agents.tsx'
import { messageLabels, steeringStatus } from './steering-status.ts'
import { inputWork } from './chat-message.ts'
import STYLES from './fluent.css?raw'
import { ProjectMenu } from './task-projects.tsx'
import { ProjectEnvironmentControl } from './project-environment.tsx'
import { PlanningSetupDialog } from './planning-setup.tsx'
import { AgentModelPicker } from './agent-model-picker.tsx'
import { useAttachmentDraft } from './attachments.tsx'
import { attachmentIds, AttachmentThumbnail, imageIndex, imageName, messageImages } from './attachment-images.tsx'
import { PermissionSelect, usePermissionDraft } from './workflow-permissions.tsx'
import { ChatToolInbox } from './chat-tools.tsx'
import { ResourceWait } from './resource-wait.tsx'
import type { ConversationMessage, ConversationPage, ChatInput } from '../cluster/conversations.ts'
import type { Consultation } from '../cluster/consultations.ts'
import { FollowupMenu, QueuedMessage } from './task-steering.tsx'
import { conversationProgressMessages, useConversationPage } from './conversation-feed.ts'
import { qqDeliveryLabel } from '../cluster/qq-model.ts'
import { useMessageOutbox, type MessageOutbox } from './message-outbox.ts'
import type { AttachmentRef } from '../cluster/attachment-model.ts'
import type { AgentProfile } from '../cluster/configuration-model.ts'
import { HybridContextDrawer } from './context-drawer.tsx'
import { useComposerDraft } from './composer-drafts.ts'

export function WorkspacePage({ projectId, conversationId, onSelect }: { projectId?: string; conversationId?: string; onSelect?: (id?: string, project?: string) => void } = {}) {
  const outbox = useMessageOutbox()
  const [localSelected, setLocalSelected] = useState<string>()
  const selected = onSelect ? conversationId : localSelected
  const select = (id?: string, project?: string) => { if (onSelect) onSelect(id, project); else setLocalSelected(id) }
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
      <ChatComposer key={projectId ?? 'unassigned'} projectId={projectId} outbox={outbox} created={(id, project) => { select(id, project); void recent.reload() }} />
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
function chatMessages(messages: ConversationMessage[], images: ReturnType<typeof imageIndex>, consultations: Consultation[] = [], projectId?: string, profiles?: AgentProfile[]): ChatMessage[] {
  const masterName = orchestratorName(profiles)
  const running = new Set(messages.filter(row => row.state === 'running').map(row => row.id))
  const byMessage = new Map<string, Consultation[]>()
  for (const item of consultations) {
    const list = byMessage.get(item.message_id) ?? []
    list.push(item)
    byMessage.set(item.message_id, list)
  }
  const cards = conclusionCards(messages.flatMap(message => message.meeting_id ? [{
    id: message.meeting_id, version: message.conclusion_version ?? 1, replaced: message.superseded_by,
    text: message.text, at: message.created_at, order: message.transcript_order ?? message.seq * 2, key: 'chat:' + message.id,
  }] : []))
  return messages.flatMap<ChatMessage>(message => {
    if (message.meeting_id) return cards.filter(card => card.key === 'chat:' + message.id)
    const msgConsultations = byMessage.get(message.id) ?? []
    const receipt = ['steered', 'unknown'].includes(message.state) ? message.steering : undefined
    const hasReply = !!(message.reply || message.error && !receipt)
    const status = receipt ? { ...steeringStatus(receipt, running.has(receipt.parent_input_id ?? message.steered_into ?? ''), message.failed_at),
      detail: receipt.state === 'unknown' || receipt.state === 'rejected' ? receipt.message || message.error : undefined }
      : { busy: message.state === 'running', status: message.state === 'queued' ? messageLabels.queued : message.state === 'steering' ? messageLabels.steering
        : message.state === 'withdrawn' ? messageLabels.withdrawn : message.state === 'running' ? (message.waiting_consultations ? '正在协同成员处理' : '总控正在回复') : message.state === 'cancelled' ? '已停止回复' : message.state === 'unknown' ? messageLabels.unknown : message.state === 'failed' ? '回复失败' : undefined }
    return [{ key: 'chat:' + message.id, sourceKey: 'chat:' + message.id, order: message.transcript_order ?? message.seq * 2, at: message.created_at, author: '你', recipient: masterName, recipientAgentId: 'orchestrator',
      text: message.text, user: true, kind: message.qq ? '来自 QQ' : '用户消息', source: '对话原文 #' + message.seq, ...status,
      images: messageImages(message, images),
      pending: ['queued', 'steering', 'withdrawn'].includes(message.state),
      ...(!hasReply && msgConsultations.length ? { consultations: msgConsultations } : {}) },
      ...(message.assistant_messages ?? []).map(item => assistantChatMessage({ ...item,
        agent_name: item.agent_name || profiles?.find(profile => profile.id === (item.agent_id ?? 'orchestrator'))?.name })),
      ...(hasReply ? [{ key: 'reply:' + message.id, sourceKey: 'reply:' + message.id, inputId: message.id, order: message.reply_order ?? message.seq * 2 + 1, at: message.failed_at ?? message.replied_at ?? message.created_at,
        author: message.error ? '系统' : masterName, agentId: message.error ? undefined : 'orchestrator', text: message.reply ?? message.error!, blocks: message.blocks, scopeId: message.conversation_id, fileChangesRef: message.file_changes_ref, kind: message.error ? '回复失败' : '总控回复',
        ...(msgConsultations.length ? { consultations: msgConsultations } : {}),
        ...(message.invited_meeting_id && projectId ? { invitedMeeting: { projectId, id: message.invited_meeting_id, topic: message.invited_meeting_topic } } : {}),
        source: '对话原文 #' + message.seq, status: qqDeliveryLabel(message.qq?.delivery), failure: !!message.error }] : [])]
  })
}
function ConversationView({ id, outbox }: { id: string; outbox: MessageOutbox }) {
  const { call } = usePanel(), page = useConversationPage(id)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const { data: profiles } = usePagePoll('profiles', () => call('GET agent-profiles'), [], 300000)
  const [olderPage, setHistory] = usePageState<{ history: ConversationMessage[]; before?: number; hasOlder: boolean; generation: number } | undefined>(
    'thread:' + id, 'history', undefined)
  const { history, before, hasOlder } = olderPage?.generation === page.data?.generation ? olderPage ?? {} : {}
  const [loadingOlder, setLoadingOlder] = useState(false), [historyError, setHistoryError] = useState('')
  const [references, setReferences] = useComposerDraft<AttachmentRef[]>('chat:' + id + ':references', [])
  const scroll = useRef<HTMLDivElement>(null), anchor = useRef<{ top: number; height: number }>()
  const action = useMutation(page.reload), chat = page.data?.conversation
  const follow = usePageScroll('thread:' + id, scroll, !!chat && !chat.task_id && !chat.history_task_id)
  const [title, setTitle] = useState<string>()
  const rename = useMutation(page.reload)
  const saveTitle = () => {
    if (title?.trim() && !rename.busy) void rename.mutate('PUT conversations/:id/title', { id, body: { title } }, () => setTitle(undefined))
  }
  const masterName = orchestratorName(profiles)
  const rows = useMemo(() => [...new Map([...(history ?? []), ...(page.data?.messages ?? [])].map(message => [message.id, message])).values()].sort((a, b) => a.seq - b.seq), [history, page.data?.messages])
  const [images, setImages] = useState(() => imageIndex())
  const fileKey = useMemo(() => [...new Set(rows.flatMap(attachmentIds))].join(','), [rows])
  useEffect(() => {
    if (!fileKey) return
    let active = true
    void call('GET conversations/:id/attachments', { id }).then(files => {
      if (active) setImages(imageIndex(files))
    }, () => { /* The conversation remains readable if file metadata is unavailable. */ })
    return () => { active = false }
  }, [call, id, fileKey])
  const messages = useMemo(() => {
    const pending = new Set(page.data?.tools?.requests.filter(item => item.state === 'pending').map(item => item.message_id))
    const work = new Map(rows.map(row => [row.id, inputWork(row.state, pending.has(row.id))]))
    const settled = new Set(rows.filter(row => ['failed','cancelled','replied','unknown'].includes(row.state)).map(row => row.id))
    return outbox.merge([...chatMessages(rows, images, page.data?.consultations, chat?.project_id, profiles),
      ...conversationProgressMessages(page.data?.tools?.events ?? [], id, settled, masterName, work)], id)
  }, [rows, images, page.data?.consultations, chat?.project_id, profiles, masterName, page.data?.tools, outbox.entries, id])
  useLayoutEffect(() => {
    if (!scroll.current) return
    if (anchor.current) { scroll.current.scrollTop = anchor.current.top + scroll.current.scrollHeight - anchor.current.height; anchor.current = undefined }
    else if (follow.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [page.data, history, outbox.entries, images])
  async function older(beforeMerge?: () => void) {
    if (loadingOlder || !rows.length || !page.data) return
    follow.current = false
    setLoadingOlder(true); setHistoryError('')
    try {
      const result = await call('GET conversations/:id', { id, query: { before_seq: before ?? rows[0]!.seq } })
      beforeMerge?.()
      if (scroll.current) anchor.current = { top: scroll.current.scrollTop, height: scroll.current.scrollHeight }
      setHistory({ history: [...(history ?? []), ...result.messages], before: result.messages[0]?.seq, hasOlder: result.has_older,
        generation: page.data.generation })
    } catch (error) { setHistoryError(error instanceof Error ? error.message : '历史读取失败。') }
    finally { setLoadingOlder(false) }
  }
  const olderAvailable = before === undefined ? page.data?.has_older : hasOlder
  const request = page.data?.tools?.requests.find(item => item.state === 'pending')
  const masterStatus = request ? request.method === 'item/tool/requestUserInput' ? '等待补充' : '等待审批'
    : rows.some(row => row.state === 'running' && row.waiting_consultations) ? '协同中'
    : rows.some(row => row.state === 'running') ? '思考中' : rows.some(row => ['queued', 'steering'].includes(row.state)) ? messageLabels.queued
    : ({ failed: '回复失败', cancelled: '已停止', replied: '已回复', unknown: '状态未知' } as Record<string, string>)[rows.at(-1)?.state ?? ''] ?? '待命'
  const busy = rows.some(message => ['queued', 'running', 'steering'].includes(message.state))
    || !!page.data?.consultations?.some(item => item.state === 'queued' || item.state === 'running')
  const meetingLinks = chat?.project_id ? <MeetingLinks project={chat.project_id} conversation={id} task={chat.task_id} /> : undefined
  return <>{!chat?.task_id && !chat?.history_task_id && <header className="fc-section-heading fc-conversation-heading"><h2>{chat?.title ?? '正在读取对话…'}</h2>
      <div className="fc-actions">
        {chat && <Button variant="ghost" size="sm" aria-label="重命名对话" title="重命名对话" icon={<Icon name="edit" size={14} />}
          onClick={() => { rename.clearError(); setTitle(chat.title) }} />}
        {meetingLinks}<Button variant="ghost" size="sm" className="fc-drawer-toggle" aria-label="概览面板" aria-expanded={drawerOpen} icon={<Icon name="team" size={14} />} onClick={() => setDrawerOpen(!drawerOpen)}>概览</Button>
      </div></header>}
    <Modal open={title !== undefined} title="重命名对话" className="fc-dialog" closeLabel="关闭" onClose={() => { if (!rename.busy) setTitle(undefined) }}
      footer={<><Button variant="outline" disabled={rename.busy} onClick={() => setTitle(undefined)}>取消</Button>
        <Button variant="primary" disabled={!title?.trim() || rename.busy} onClick={saveTitle}>保存</Button></>}>
      <Input autoFocus aria-label="对话标题" value={title ?? ''} maxLength={80} onChange={event => setTitle(event.currentTarget.value)}
        onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) saveTitle() }} />
      {rename.error && <Message error>{rename.error}</Message>}
    </Modal>
    {(page.error || action.error || historyError) && <Message error>{page.error?.message ?? (action.error || historyError)}</Message>}
    {olderAvailable && !chat?.task_id && !chat?.history_task_id && <Button variant="ghost" disabled={loadingOlder} onClick={() => { void older() }}>加载更早消息</Button>}
    {!chat && messages.length > 0 && <section className="fc-conversation is-chat" aria-label="Agent 对话"><div className="fc-conversation-scroll" ref={scroll}><GroupChatMessages id={id} messages={messages} active={busy} /></div></section>}
    {chat && <>
      {!chat.task_id && !page.restoring && <ChatToolInbox id={id} tools={page.data?.tools} error={page.error} changed={page.reload} />}
      {!chat.task_id && !page.restoring && (busy || rows.at(-1)?.state === 'unknown') && <ResourceWait key={id} id={id} />}
      {chat.task_id || chat.history_task_id ? <TaskConversation key={chat.task_id ?? chat.history_task_id} id={(chat.task_id ?? chat.history_task_id)!} chatOnly compose={!!chat.task_id} approvals={!!chat.task_id} title={chat.title} headerActions={meetingLinks} intro={messages} toolEvents={page.data?.tools?.events}
        goalSourceMessageId={chat.task_id ? chat.task_source_message_id : undefined}
        originalHistory={{ has_older: !!olderAvailable, loading: loadingOlder, load: older }} />
        : <div className="fc-chat-stage">
          <div className="fc-chat-stage-main">
            <section className="fc-conversation is-chat" aria-label="Agent 对话">
              <div className="fc-conversation-scroll" ref={scroll} onScroll={event => { const el = event.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64; if (el.scrollTop < 48 && !follow.current && olderAvailable) void older() }}>
                <GroupChatMessages id={id} messages={messages} active={busy} />
              </div>
            </section>
            <ChatComposer id={id} projectId={chat.project_id} latest={rows.at(-1)} busy={busy} outbox={outbox} masterName={masterName} references={references} setReferences={setReferences} beforeSend={() => { follow.current = true }} created={() => {}} changed={page.reload}
              queue={rows.some(message => ['queued', 'steering'].includes(message.state)) && <ol className="fc-message-queue" aria-label="待发送消息">{rows.filter(message => ['queued', 'steering'].includes(message.state)).map(message =>
                <QueuedMessage key={message.id} id={id} message={message} images={messageImages(message, images)} targets={page.data?.guidance?.targets ?? []} masterName={masterName} conversation changed={page.reload} />)}</ol>}
              stop={() => { void action.mutate('POST conversations/:id/stop', { id, body: {} }) }} />
          </div>
          <HybridContextDrawer open={drawerOpen} scopeId={id} scopeTitle={chat.title} profiles={profiles} participants={page.data?.participants} nativeChildren={page.data?.native_children} masterStatus={masterStatus} conversation toolEvents={page.data?.tools?.events}
            onReference={file => { if (!references.some(item => item.id === file.id)) setReferences([...references, file]) }} />
        </div>}
      {chat.history_task_id && !chat.task_id && <ChatComposer id={id} projectId={chat.project_id} latest={rows.at(-1)} busy={busy} outbox={outbox} masterName={masterName} references={references} setReferences={setReferences} beforeSend={() => { follow.current = true }} created={() => {}} changed={page.reload}
        queue={rows.some(message => ['queued', 'steering'].includes(message.state)) && <ol className="fc-message-queue" aria-label="待发送消息">{rows.filter(message => ['queued', 'steering'].includes(message.state)).map(message =>
          <QueuedMessage key={message.id} id={id} message={message} images={messageImages(message, images)} targets={page.data?.guidance?.targets ?? []} masterName={masterName} conversation changed={page.reload} />)}</ol>}
        stop={() => { void action.mutate('POST conversations/:id/stop', { id, body: {} }) }} />}
    </>}
  </>
}
type ChatSubmission = { key: string; input: ChatInput; draft: string; planning: boolean; project: string }
function ChatComposer({ id, projectId, latest, created, changed = async () => {}, busy = false, stop, queue, outbox, masterName = '总控', beforeSend, references = [], setReferences }: {
  id?: string; projectId?: string; created: (id: string, project?: string) => void; changed?: () => Promise<unknown>; busy?: boolean; stop?: () => void; queue?: ReactNode
  latest?: ConversationMessage; outbox: MessageOutbox; masterName?: string; beforeSend?: () => void
  references?: AttachmentRef[]; setReferences?: Dispatch<SetStateAction<AttachmentRef[]>>
}) {
  const { call } = usePanel(), projects = usePoll(() => call('GET projects'), [])
  const scope = id ? 'chat:' + id : 'new-chat:' + (projectId ?? '')
  const [draftProject, setProject] = useComposerDraft(scope + ':project', ''), [text, setText] = useComposerDraft(scope + ':text', '')
  const project = projectId ?? draftProject
  const [planning, setPlanning] = useComposerDraft(scope + ':planning', false), [modelBusy, setModelBusy] = useState(false)
  const [posting, setPosting] = useComposerDraft(scope + ':posting', false)
  const [attempt, setAttempt] = useComposerDraft<ChatSubmission | undefined>(scope + ':attempt', undefined)
  const mounted = useRef(false)
  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const nav = useContext(MeetingNavigation), meeting = planning || invitesPlanner(text)
  const [setupOpen, setSetupOpen] = useState(false)
  const [delivery, setDelivery] = useComposerDraft<'auto' | 'queue'>(scope + ':delivery', 'auto')
  const currentProject = projects.data?.find(item => item.id === project)
  const showProjectControls = !id || !!project || meeting || !!latest?.team_requested || !!latest?.planner_requested
  const form = useRef<HTMLFormElement>(null), locked = useRef(false), retrySend = useRef<(send: ChatSubmission) => void>()
  const mutation = useMutation(async () => {})
  const action = { ...mutation, busy: mutation.busy || posting }, attachments = useAttachmentDraft(action.busy, scope)
  const permissions = usePermissionDraft(project, projects)
  retrySend.current = send => { void submit({ preventDefault() {} } as FormEvent, send) }
  async function submit(event: FormEvent, resend?: ChatSubmission) {
    event.preventDefault()
    if (locked.current || action.busy || !resend && (modelBusy || attachments.blocked || permissions.blocked || !text.trim() && !attachments.hasFiles && !references.length || meeting && (!project || busy))) return
    let send: ChatSubmission = resend ?? { key: crypto.randomUUID(), input: { text: text.trim() || '请阅读并分析附件。', permission_mode: permissions.value,
      ...(!planning ? { delivery } : {}),
      ...(references.length ? { reference_attachment_ids: references.map(file => file.id) } : {}),
      ...(attachments.ids.length ? { attachment_ids: attachments.ids } : {}) }, draft: text, planning: meeting, project }
    if (!resend && attempt && JSON.stringify({ ...send, key: '' }) === JSON.stringify({ ...attempt, key: '' })) send = attempt
    setAttempt(send); setPosting(true)
    const { input, key, draft } = send, clearDraft = !resend || text === draft
    if (send.planning) {
      const room = await action.mutate('POST meetings', { body: { text: input.text, project_id: send.project,
        conversation_id: id, permission_mode: input.permission_mode, network_access: input.network_access, attachment_ids: input.attachment_ids,
        reference_attachment_ids: input.reference_attachment_ids } }, undefined, key)
      setPosting(false)
      if (room) {
        setAttempt(undefined); attachments.clear(); setReferences?.([]); setText(''); setPlanning(false); setProject('')
        if (mounted.current) nav?.room(room.project_id, room.id)
      }
      return
    }
    locked.current = true; if (clearDraft) setText('')
    beforeSend?.()
    outbox.begin(id ?? 'new', key, input.text, masterName, attachmentIds(input).length, () => retrySend.current?.(send), 'orchestrator',
      messageImages(input, imageIndex([...references, ...attachments.refs])))
    const accepted = (result: ConversationPage) => {
      // A replay may return a page ending in a later submission. Legacy receipts have no message ID.
      const sent = result.messages.find(message => message.id === result.sent_message_id)
      if (!sent) { outbox.discard(key); return }
      outbox.accept(key, result.conversation.id, ['chat:' + sent.id],
        sent?.state === 'running' ? '总控正在回复' : sent?.state === 'queued' ? messageLabels.queued : '已发送', sent?.state === 'running')
    }
    const settled = (ok: boolean) => {
      locked.current = false; setPosting(false)
      if (ok) {
        setAttempt(current => current?.key === key ? undefined : current)
        if (JSON.stringify(attachments.ids) === JSON.stringify(input.attachment_ids ?? [])) attachments.clear()
        setReferences?.(current => current.filter(file => !input.reference_attachment_ids?.includes(file.id)))
        if (clearDraft) { setPlanning(false); if (!id) setProject('') }
        void changed().catch(() => {})
      } else { if (clearDraft) setText(draft); outbox.fail(key) }
    }
    if (!id && draft.trim() === '自检' && !input.attachment_ids?.length) {
      const result = await action.mutate('POST task-groups', { body: { goal: '自检', ...(send.project ? { project_id: send.project } : {}), mode: 'agent', permission_mode: input.permission_mode } }, value => outbox.accept(key, value.task.id, ['goal:0']), key)
      settled(!!result)
      if (result && mounted.current) created(result.task.id, result.task.project_id)
      return
    }
    const result = id ? await action.mutate('POST conversations/:id/messages', { id, body: input }, accepted, key)
      : await action.mutate('POST conversations', { body: { ...input, ...(send.project ? { project_id: send.project } : {}), mode: 'chat' } }, accepted, key)
    settled(!!result)
    if (result && mounted.current) created(result.conversation.id, result.conversation.project_id)
  }
  async function startTeam() {
    if (!id || !project || !latest?.team_requested || permissions.blocked) return
    const result = await action.mutate('POST conversations/:id/plan', { id, body: { text: latest.text, project_id: project,
      source_message_id: latest.id, network_access: latest.network_access,
      permission_mode: permissions.value, reference_attachment_ids: [...new Set([...latest.attachment_ids, ...latest.reference_attachment_ids ?? []])] } })
    if (result) { void changed(); nav?.runtime(project, id) }
  }
  async function startInvitedMeeting() {
    if (!id || !project || !latest?.planner_requested || permissions.blocked) return
    const topic = latest.planner_requested.topic + (latest.planner_requested.focus ? '\n关注点：' + latest.planner_requested.focus : '')
    const room = await action.mutate('POST meetings', { body: { project_id: project, conversation_id: id, text: topic,
      invitation_message_id: latest.id, network_access: latest.network_access,
      permission_mode: permissions.value, reference_attachment_ids: [...new Set([...latest.attachment_ids, ...latest.reference_attachment_ids ?? []])] } })
    if (room) { void changed(); nav?.room(room.project_id, room.id) }
  }
  return <div className="fc-command-input">{queue}
    {latest?.team_requested && !busy && <div className="fc-actions">
      <Button variant="outline" disabled={!project || action.busy || permissions.blocked} onClick={() => void startTeam()}>在所选项目发起协作</Button>
    </div>}
    {latest?.planner_requested && !busy && <div className="fc-actions">
      <Button variant="outline" disabled={!project || action.busy || permissions.blocked} onClick={() => void startInvitedMeeting()}>在所选项目发起讨论</Button>
    </div>}<div className="fc-sender-shell"><form ref={form} className="fc-composer fc-chat-composer" aria-label="群聊消息" onDragOver={attachments.onDragOver} onDrop={attachments.onDrop} onSubmit={event => { void submit(event) }}>
    {attachments.picker}
    <textarea aria-label="给总控的指令" rows={2} required={!attachments.hasFiles && !references.length} maxLength={16000} value={text} disabled={action.busy} onPaste={attachments.onPaste}
      onChange={event => setText(event.target.value)} placeholder={meeting ? '在会议室讨论项目目标和方案…' : '和总控聊聊，或 @规划 发起讨论…'} onKeyDown={event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); event.currentTarget.form?.requestSubmit() }
      }} />
    {!!references.length && <ul className="fc-attachments" aria-label="本条引用附件">{references.map(file => <li key={file.id}>
      {imageName(file.name) && <AttachmentThumbnail id={file.id} name={file.name} />}<span>引用：{file.name}</span>
      <Button aria-label={`取消引用 ${file.name}`} disabled={action.busy} onClick={() => setReferences?.(references.filter(item => item.id !== file.id))}>移除</Button></li>)}</ul>}
  </form><div className="fc-composer-context">{attachments.addButton}
    {showProjectControls && <>
      {!projectId && <ProjectMenu value={project} onChange={value => { setProject(value); if (!value) setPlanning(false) }} disabled={action.busy} projects={projects.data} projectsError={projects.error} reloadProjects={projects.reload} />}
      <ProjectEnvironmentControl project={currentProject} changed={projects.reload} disabled={action.busy} />
    </>}
    <label className="fc-context-chip fc-mode-switch" title="规划模式"><input type="checkbox" checked={planning} aria-label="规划模式" aria-haspopup={project ? undefined : 'dialog'} disabled={action.busy || busy}
      onChange={event => {
        if (!event.target.checked) {
          setPlanning(false)
          if (id && !projectId && !latest?.team_requested && !latest?.planner_requested) setProject('')
        } else if (project) setPlanning(true)
        else setSetupOpen(true)
      }} /><span>规划</span></label>
    <PlanningSetupDialog open={setupOpen} onClose={() => setSetupOpen(false)} initialProject={project} projectLocked={!!projectId}
      projects={projects.data} projectsError={projects.error} reloadProjects={projects.reload}
      onConfirm={value => { setProject(value); setPlanning(true); setSetupOpen(false) }} />
    {busy && !meeting && <FollowupMenu compact value={delivery} onChange={setDelivery} disabled={action.busy} />}
    <div className="fc-composer-context-end">
      <PermissionSelect key={project} {...permissions} disabled={action.busy || permissions.blocked} />
      <AgentModelPicker disabled={action.busy} onBusyChange={setModelBusy} />
      {busy && stop && <Button className="fc-composer-pause" aria-label="停止回复" title="停止回复" disabled={action.busy} onClick={stop} icon={<Icon name="pause" size={16} />}><span className="fc-sr-only">停止回复</span></Button>}
      <Button className="fc-composer-send" variant="primary" aria-label={action.busy ? messageLabels.sending : '发送指令'} onClick={() => void submit({ preventDefault() {} } as FormEvent)} disabled={action.busy || modelBusy || attachments.blocked || permissions.blocked || meeting && (!project || busy) || !text.trim() && !attachments.hasFiles && !references.length} icon={<Icon name="arrow-up" size={18} />}><span className="fc-sr-only">{action.busy ? messageLabels.sending : '发送'}</span></Button>
    </div>
  </div></div>
  {meeting && busy && <p className="fc-composer-hint" role="status">请等待当前回复结束，再进入会议室。</p>}
  {meeting && !project && <p className="fc-composer-hint" role="status">请选择所属项目，再进入会议室。</p>}
  {permissions.error && <Message error>{permissions.error}</Message>}
  {action.error && <Message error>{action.error}</Message>}
  </div>
}
