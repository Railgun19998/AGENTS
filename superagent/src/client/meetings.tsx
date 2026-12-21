import { createContext, Fragment, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Meeting, MeetingCommand, MeetingView } from '../cluster/meetings.ts'
import type { AssistantMessage } from '../cluster/assistant-messages.ts'
import type { AgentProfile } from '../cluster/configuration-model.ts'
import { usePanel } from './provider.tsx'
import { usePoll } from './api.ts'
import { Button, Icon, Modal, Select } from './controls.tsx'
import { useMutation, Message } from './cluster-actions.tsx'
import { useAttachmentDraft } from './attachments.tsx'
import { AgentAvatar } from './agent-avatar.tsx'
import { MessageContent } from './message-content.tsx'
import { MessageStatus } from './chat-status.tsx'
import { PermissionSelect, usePermissionDraft } from './workflow-permissions.tsx'
import { MemberListDrawer, type DrawerMember } from './context-drawer.tsx'
import { FollowupMenu, QueuedMessage } from './task-steering.tsx'
import { steeringLabel } from './steering-status.ts'

export const MeetingNavigation = createContext<{
  room: (project: string, id?: string, source?: string) => void
  runtime: (project: string, conversation: string) => void
} | undefined>(undefined)
export const invitesPlanner = (text: string) => /^(?:@总控[\s，、,]*)?@规划/.test(text.trim())
const states: Record<Meeting['state'], string> = {
  discussing: '讨论中', paused: '已暂停', waiting: '等待回复', idle: '已回复', ready: '待确认', transferred: '已转执行', ended: '已结束',
}
const MEETING_SPEAKERS = [
  { id: 'orchestrator', name: '总控', role: 'orchestrator', description: '评估可行性', aliases: ['orchestrator', 'master', 'zk'] },
  { id: 'planner', name: '规划', role: 'planner', description: '梳理需求与取舍', aliases: ['planner', '规划 agent', 'gh'] },
] as const

export interface MeetingMentionMatch {
  start: number
  end: number
  query: string
}

export interface MeetingMentionCandidate {
  id: 'orchestrator' | 'planner'
  handle: string
  name: string
  roleLabel: string
  description: string
  status: string
  keywords: string[]
}

export function findMeetingMention(text: string, cursor: number): MeetingMentionMatch | null {
  const end = Math.max(0, Math.min(cursor, text.length))
  const before = text.slice(0, end)
  const start = before.lastIndexOf('@')
  if (start < 0) return null
  if (start > 0 && /[A-Za-z0-9_]/.test(before[start - 1]!)) return null
  const query = before.slice(start + 1)
  if (/\s/.test(query)) return null
  return { start, end, query }
}

export function filterMeetingMentions(members: DrawerMember[], query: string): MeetingMentionCandidate[] {
  const needle = query.trim().toLowerCase()
  const all: MeetingMentionCandidate[] = MEETING_SPEAKERS.map(spec => {
    const member = members.find(item => item.id === spec.id)
    const name = member?.name.trim() || spec.name
    return {
      id: spec.id,
      handle: name,
      name,
      roleLabel: spec.name,
      description: spec.description,
      status: member?.status ?? '待命',
      keywords: [name, spec.name, ...spec.aliases],
    }
  })
  return needle ? all.filter(item => item.keywords.some(keyword => keyword.toLowerCase().includes(needle))) : all
}

export function applyMeetingMention(text: string, match: MeetingMentionMatch, handle: string): { text: string; cursor: number } {
  const before = text.slice(0, match.start)
  const after = text.slice(match.end)
  const mention = `@${handle}`
  const suffix = after.startsWith(' ') ? '' : ' '
  return {
    text: before + mention + suffix + after,
    cursor: before.length + mention.length + 1,
  }
}

function meetingMemberStatus(id: 'orchestrator' | 'planner', m?: MeetingView): string {
  if (!m) return '待命'
  if (m.state === 'discussing') {
    if (m.speaker === id) {
      if (m.check?.state === 'pending') return '等待审批'
      if (m.check?.state === 'running') return '执行中'
      if (m.check?.state === 'review') return '思考中'
      return '发言中'
    }
    return m.both ? '排队中' : '待命'
  }
  const spoke = m.entries.some(entry => entry.author === id)
  if (m.state === 'waiting') {
    const lastAgent = [...m.entries].reverse().find(entry => entry.author !== 'user')?.author
    return lastAgent === id ? '等待回复' : '待命'
  }
  if (m.state === 'paused') {
    if (m.speaker === id && m.error?.includes('失败')) return '发言失败'
    return m.speaker === id || spoke ? '已暂停' : '待命'
  }
  if (m.state === 'ready') return m.draft_author === id ? '待确认' : spoke ? '已回复' : '待命'
  if (m.state === 'idle') return spoke ? '已回复' : '待命'
  if (m.state === 'transferred') return spoke ? '已转执行' : '待命'
  return spoke ? '已结束' : '待命'
}

export function buildMeetingMembers(profiles: AgentProfile[] | undefined, meeting?: MeetingView): DrawerMember[] {
  return MEETING_SPEAKERS.map(spec => {
    const profile = profiles?.find(item => item.id === spec.id)
    return {
      id: spec.id,
      name: profile?.name ?? spec.name,
      role: profile?.role ?? spec.role,
      runtime: profile?.runtime ?? '',
      model: profile?.model,
      reasoning_effort: profile?.reasoning_effort,
      version: profile?.version,
      enabled: profile?.enabled ?? true,
      workItems: [],
      status: meetingMemberStatus(spec.id, meeting),
    }
  })
}

export function InvitedMeetingCard({ project, meetingId, topic }: { project: string; meetingId: string; topic?: string }) {
  const nav = useContext(MeetingNavigation), { call } = usePanel()
  const room = usePoll(() => call('GET meetings/:id', { id: meetingId }), [meetingId], value => !value || value.state === 'discussing' ? 2000 : 15000)
  const stop = useMutation(room.reload)
  const m = room.data
  const state = m?.state
  return <div className="fc-invited-meeting-card" data-meeting-id={meetingId} data-meeting-state={state ?? 'loading'}>
    <div className="fc-invited-meeting-meta">
      <Icon name="team" size={14} />
      <strong>{m?.title ?? topic ?? '会议室讨论'}</strong>
      {state && <span className="fc-badge fc-room-state" data-room-state={state}>{states[state]}</span>}
    </div>
    <div className="fc-actions">
      {nav && <Button variant="outline" size="sm" onClick={() => nav.room(project, meetingId)}>进入会议室</Button>}
      {m && state === 'discussing' && <Button variant="ghost" size="sm" disabled={stop.busy}
        onClick={() => { void stop.mutate('POST meetings/:id', { id: m.id, body: { action: 'end', expected_version: m.version } }) }}>停止讨论</Button>}
    </div>
    {stop.error && <Message error>{stop.error}</Message>}
  </div>
}

function formatMeetingTime(value?: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()
  return sameDay
    ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    : date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

export function MeetingLinks({ project, conversation, task }: { project: string; conversation: string; task?: string }) {
  const nav = useContext(MeetingNavigation), { call } = usePanel()
  const rooms = usePoll(() => call('GET projects/:id/meetings', { id: project }), [project], 30000)
  const [open, setOpen] = useState(false)
  const picker = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null)
  const linked = useMemo(() => (rooms.data ?? [])
    .filter(m => m.conversation_id === conversation || task && m.task_id === task)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at)), [rooms.data, conversation, task])
  useEffect(() => { if (!linked.length) setOpen(false) }, [linked.length])
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!picker.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  if (!nav || !linked.length && !task) return null
  const close = (restoreFocus = false) => { setOpen(false); if (restoreFocus) trigger.current?.focus() }
  return <div className="fc-room-links">
    {!!linked.length && <div ref={picker} className="fc-room-records" onKeyDown={event => {
      if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); close(true) }
      if (event.key === 'Tab' && open) close()
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault()
        if (!open) { setOpen(true); return }
        const items = [...picker.current!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
        if (!items.length) return
        const index = items.indexOf(document.activeElement as HTMLButtonElement)
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
          : index < 0 ? (event.key === 'ArrowDown' ? 0 : items.length - 1) : index + (event.key === 'ArrowDown' ? 1 : -1)
        items[(next + items.length) % items.length]?.focus()
      }
    }}>
      <button ref={trigger} type="button" className="fc-room-records-trigger"
        aria-label="查看会议记录" aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen(value => !value)}>
        <Icon name="message" size={14} />
        <span>会议记录</span>
        <span className="fc-room-records-count" aria-hidden="true">{linked.length}</span>
        <span className="fc-room-records-chevron" aria-hidden="true"><Icon name="chevron-down" size={13} /></span>
      </button>
      {open && <div className="fc-room-records-menu" role="menu" aria-label="会议记录列表">
        <div className="fc-room-records-menu-head">
          <span>关联会议记录</span>
          <span>共 {linked.length} 条</span>
        </div>
        <div className="fc-room-records-list">{linked.map(m => <button key={m.id} type="button" role="menuitem"
          className="fc-room-records-item" title={m.title}
          onClick={() => { close(); nav.room(project, m.id) }}>
          <span className="fc-room-records-item-icon" aria-hidden="true"><Icon name="team" size={14} /></span>
          <span className="fc-room-records-item-body">
            <span className="fc-room-records-item-title">{m.title}</span>
            <span className="fc-room-records-item-meta">
              <span className="fc-badge fc-room-state fc-room-records-state" data-room-state={m.state}>{states[m.state]}</span>
              {m.updated_at && <time dateTime={m.updated_at}>{formatMeetingTime(m.updated_at)}</time>}
            </span>
          </span>
          <span className="fc-room-records-item-arrow" aria-hidden="true"><Icon name="chevron-right" size={14} /></span>
        </button>)}</div>
      </div>}
    </div>}
    {task && <Button variant="ghost" size="sm" className="fc-room-rediscuss-btn" icon={<Icon name="refresh" size={14} />}
      onClick={() => nav.room(project, undefined, conversation)}>重新讨论</Button>}
  </div>
}

export function MeetingsPage({ project, selected, source }: { project: string; selected?: string; source?: string }) {
  const nav = useContext(MeetingNavigation)!, { call } = usePanel()
  const rooms = usePoll(() => call('GET projects/:id/meetings', { id: project }), [project], 5000)
  const profiles = usePoll(() => call('GET agent-profiles'), [])
  const [open, setOpen] = useState(true)
  const [membersOpen, setMembersOpen] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 1180)
  return <div className="fc-workspace fc-collaboration-workspace">
    <div className={'fc-agents-layout fc-rooms' + (!open ? ' is-directory-collapsed' : '')}>
      <aside className="fc-card fc-chat-sidebar" id="fc-meeting-sidebar" hidden={!open}><h3>会议室</h3>
        <Button variant="outline" icon={<Icon name="plus" />} onClick={() => nav.room(project)}>新建讨论</Button>
        {rooms.error && <Message error>{rooms.error.message}</Message>}
        {rooms.data && !rooms.data.length && <p>发起讨论后，会议记录会保存在这里。</p>}
        <ul>{rooms.data?.map(m => <li key={m.id}><button type="button" aria-pressed={selected === m.id} onClick={() => nav.room(project, m.id)}>
          <Icon name="message" /><span>{m.title}<small>{states[m.state]}</small></span>
        </button></li>)}</ul>
      </aside>
      <div className="fc-card fc-chat-main">
        <Room key={selected ?? source ?? 'new'} project={project} id={selected} source={source} open={open} toggle={() => setOpen(!open)}
          membersOpen={membersOpen} toggleMembers={() => setMembersOpen(!membersOpen)} profiles={profiles.data} reload={rooms.reload} />
      </div>
    </div>
  </div>
}

function IntermediateReplies({ items, scopeId }: { items?: AssistantMessage[]; scopeId: string }) {
  if (!items?.length) return null
  return <>{items.map(msg => {
    const authorId = msg.agent_id === 'planner' ? 'planner' : 'orchestrator'
    const name = msg.agent_name || (authorId === 'planner' ? '规划' : '总控')
    return <article key={'assistant:' + msg.id} className={`fc-room-entry is-${authorId} is-intermediate`}>
      <AgentAvatar name={name} agentId={authorId} className="fc-room-avatar" />
      <div className="fc-room-entry-main">
        <header>
          <strong>{name}</strong>
          <span className="fc-room-role-tag">{authorId === 'planner' ? '规划' : '总控'}</span>
          <span className="fc-room-intermediate-tag">中间答复</span>
          <time dateTime={msg.created_at}>{new Date(msg.created_at).toLocaleTimeString('zh-CN', { hour12: false })}</time>
        </header>
        <div className="fc-room-bubble">
          <MessageContent text={msg.text} scopeId={scopeId} />
        </div>
        {msg.state === 'streaming' && <small className="fc-room-entry-status">正在回复…</small>}
        {msg.state === 'interrupted' && <small className="fc-room-entry-status">答复生成已中断，已产生正文保留</small>}
      </div>
    </article>
  })}</>
}

function Room({ project, id, source, open, toggle, membersOpen, toggleMembers, profiles, reload }: {
  project: string; id?: string; source?: string; open: boolean; toggle: () => void
  membersOpen: boolean; toggleMembers: () => void; profiles?: AgentProfile[]; reload: () => Promise<unknown>
}) {
  const nav = useContext(MeetingNavigation)!, { call } = usePanel()
  const page = usePoll(async () => id ? call('GET meetings/:id', { id }) : undefined, [id], id ? value => value?.state === 'discussing' ? 1300 : 12000 : null)
  const m = page.data, done = m?.state === 'ended' || m?.state === 'transferred', running = m?.state === 'discussing'
  const members = useMemo(() => buildMeetingMembers(profiles, m), [profiles, m])
  const masterName = members.find(item => item.id === 'orchestrator')?.name.trim() || '总控'
  const plannerName = members.find(item => item.id === 'planner')?.name.trim() || '规划'
  const [text, setText] = useState(''), [budget, setBudget] = useState(6), [delivery, setDelivery] = useState<'auto' | 'queue'>('auto')
  const [cursor, setCursor] = useState(0), [dismissedStart, setDismissedStart] = useState<number | null>(null), [mentionIndex, setMentionIndex] = useState(0)
  const [review, setReview] = useState<Meeting & { task_version?: number }>(), [deleting, setDeleting] = useState(false)
  const action = useMutation(async () => { await Promise.all([page.reload(), reload()]) })
  const files = useAttachmentDraft(action.busy), permissions = usePermissionDraft()
  const scroll = useRef<HTMLDivElement>(null), follow = useRef(true)
  const composerRef = useRef<HTMLDivElement>(null), inputRef = useRef<HTMLTextAreaElement>(null)
  const mentionListId = useId()
  const mention = useMemo(() => findMeetingMention(text, cursor), [text, cursor])
  const mentionCandidates = useMemo(() => mention ? filterMeetingMentions(members, mention.query) : [], [members, mention])
  const mentionOpen = !action.busy && !!mention && dismissedStart !== mention.start && mentionCandidates.length > 0
  const activeMentionIndex = mentionOpen ? Math.min(mentionIndex, mentionCandidates.length - 1) : 0
  useEffect(() => { if (!mention) setDismissedStart(null) }, [mention])
  useEffect(() => { setMentionIndex(0) }, [mention?.start, mention?.query])
  useEffect(() => {
    if (!mentionOpen || !mention) return
    const outside = (event: PointerEvent) => {
      if (!composerRef.current?.contains(event.target as Node)) setDismissedStart(mention.start)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [mentionOpen, mention])
  function selectMention(candidate: MeetingMentionCandidate) {
    if (!mention) return
    const next = applyMeetingMention(text, mention, candidate.handle)
    setText(next.text)
    setCursor(next.cursor)
    setDismissedStart(null)
    setMentionIndex(0)
    requestAnimationFrame(() => {
      const el = inputRef.current
      if (!el) return
      el.focus()
      el.setSelectionRange(next.cursor, next.cursor)
    })
  }
  const pendingQueue = useMemo(() => (m?.queued_messages ?? []).filter(item => ['queued', 'steering'].includes(item.state)), [m?.queued_messages])
  const steeredMessages = useMemo(() => (m?.queued_messages ?? []).filter(item => ['steered', 'unknown'].includes(item.state)), [m?.queued_messages])
  const activeAssistant = m?.active_assistant_messages ?? []
  const scopeId = m ? (m.task_id ?? m.conversation_id ?? m.id) : (source ?? project)
  useLayoutEffect(() => { if (scroll.current && follow.current) scroll.current.scrollTop = scroll.current.scrollHeight }, [m?.version, m?.check?.id, m?.check?.state, m?.queued_messages?.length, activeAssistant.length])
  const blocked = action.busy || !!id && !m || !id && permissions.blocked || files.blocked || !text.trim() && !files.hasFiles
  async function send() {
    if (blocked) return
    const input = { text: text.trim() || '请结合附件讨论。', attachment_ids: files.ids }
    if (!m) {
      const created = await action.mutate('POST meetings', { body: { ...input, project_id: project, conversation_id: source, budget, permission_mode: permissions.value } })
      if (created) nav.room(project, created.id)
    } else {
      follow.current = true
      const result = await action.mutate('POST meetings/:id', { id: m.id, body: { ...input, action: 'send', expected_version: m.version, ...(running ? { delivery } : {}) } })
      if (result) { setText(''); setCursor(0); setDismissedStart(null); files.clear() }
    }
  }
  async function decideTest(decision: 'approve' | 'reject') {
    if (!m?.check || m.check.state !== 'pending' || action.busy) return
    await action.mutate('POST meetings/:id', { id: m.id, body: { action: 'decide_test',
      expected_version: m.version, request_id: m.check.id, decision } })
  }
  async function act(kind: Exclude<MeetingCommand['action'], 'send' | 'decide_test'>) {
    const snapshot = kind === 'confirm' ? review : m
    if (!snapshot) return
    const result = await action.mutate('POST meetings/:id', { id: snapshot.id, body: { action: kind, expected_version: snapshot.version, task_version: snapshot.task_version } })
    setReview(undefined); setDeleting(false)
    if (result === null) nav.room(project)
    if (result?.conversation_id && (kind === 'confirm' || kind === 'return')) nav.runtime(project, result.conversation_id)
  }
  return <>
    <header className="fc-section-heading fc-room-heading">
      <div className="fc-room-heading-lead">
        <Button variant="ghost" size="sm" className="fc-room-history-btn" aria-label="切换会议列表" title={open ? '收起会议列表' : '展开会议列表'} aria-expanded={open} aria-controls="fc-meeting-sidebar" icon={<Icon name="history" size={14} />} onClick={toggle}>会议列表</Button>
        <h2 className="fc-chat-title">{m?.title ?? (id ? '读取会议…' : source ? '重新讨论当前任务' : '新建讨论')}</h2>
        {m && <span className="fc-badge fc-room-state" data-room-state={m.state}>{states[m.state]}</span>}
      </div>
      <div className="fc-actions">
        {m && !running && <Button variant="ghost" size="sm" className="fc-room-delete-btn" aria-label="删除会议" title="删除会议" disabled={action.busy} icon={<Icon name="trash" size={14} />} onClick={() => setDeleting(true)} />}
        <Button variant="ghost" size="sm" className="fc-drawer-toggle" aria-label="成员列表" aria-expanded={membersOpen} icon={<Icon name="team" size={14} />} onClick={toggleMembers}>成员</Button>
      </div>
    </header>
    <div className="fc-chat-stage">
      <div className="fc-chat-stage-main">
        <div className={'fc-room-scroll' + (!id ? ' is-empty' : '')} ref={scroll} onScroll={e => { const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64 }}>
      {!id && <section className="fc-room-empty">
        <span className="fc-command-mark" aria-hidden="true"><Icon name="team" size={26} /></span>
        <div className="fc-room-empty-body">
          <h2>一起讨论项目方案</h2>
          <p>总控与规划 Agent 各自独立判断并按需协作：默认由总控先回应，需要时再邀请规划 Agent，或输入 @{masterName} / @{plannerName} / @{masterName} @{plannerName} 指定发言。</p>
          <p>可检索公开资料，也可按审批设置在沙箱中验证项目功能。</p>
          {source && <p className="fc-room-source-note">将带入原对话和任务进度。讨论期间，已有执行仍按原状态进行。</p>}
          <div className="fc-room-participants" aria-label="会议参与角色">
            <span className="fc-room-role-pill">总控 · 评估可行性</span>
            <span className="fc-room-role-pill">规划 Agent · 梳理需求与取舍</span>
          </div>
        </div>
      </section>}
      {!!(m?.entries.length || steeredMessages.length || activeAssistant.length) && <div className="fc-room-log">{m?.entries.map((entry, i) => <Fragment key={entry.id ?? i}><article className={'fc-room-entry is-' + entry.author}>
        {entry.author !== 'user' && <AgentAvatar name={entry.name ?? ''} agentId={entry.author} className="fc-room-avatar" />}
        <div className="fc-room-entry-main">
          <header>
            <strong>{entry.author === 'user' ? '你' : entry.name}</strong>
            {entry.author === 'planner' && <span className="fc-room-role-tag">规划</span>}
            {entry.author === 'orchestrator' && <span className="fc-room-role-tag">总控</span>}
            <time dateTime={entry.at}>{new Date(entry.at).toLocaleTimeString('zh-CN', { hour12: false })}</time>
          </header>
          <div className="fc-room-bubble">
            <MessageContent text={entry.text} scopeId={scopeId} />
          </div>
          {entry.files?.length ? <small className="fc-room-entry-files">附件 · {entry.files.join('、')}</small> : null}
          {entry.steering && <small className="fc-room-entry-status">{steeringLabel(entry.steering)}</small>}
          {entry.receipts?.length ? <details className="fc-room-receipts"><summary>调查记录（{entry.receipts.length}）</summary><ul>{entry.receipts.map((item, j) => <li key={j}><span>{item.kind}</span> · <code>{item.tool}</code></li>)}</ul></details> : null}
          {entry.draft && <details className="fc-room-draft"><summary>查看本轮草稿{entry.draft_version ? `（v${entry.draft_version}）` : ''}</summary><MessageContent text={entry.draft} scopeId={m.id} /></details>}
        </div>
      </article><IntermediateReplies items={entry.assistant_messages} scopeId={scopeId} /></Fragment>)}
      {steeredMessages.map(item => <Fragment key={'steered:' + item.id}><article className="fc-room-entry is-user">
        <div className="fc-room-entry-main">
          <header>
            <strong>你</strong>
            <time dateTime={item.created_at}>{new Date(item.created_at).toLocaleTimeString('zh-CN', { hour12: false })}</time>
          </header>
          <div className="fc-room-bubble">
            <MessageContent text={item.text} scopeId={scopeId} />
          </div>
          {item.files?.length ? <small className="fc-room-entry-files">附件 · {item.files.join('、')}</small> : null}
          <small className={'fc-room-entry-status' + (item.state === 'unknown' ? ' is-warning' : '')}>{item.state === 'unknown' ? (item.error || '接收结果未知') : item.steering ? steeringLabel(item.steering) : '正在发送引导'}</small>
        </div>
      </article><IntermediateReplies items={item.assistant_messages} scopeId={scopeId} /></Fragment>)}
      <IntermediateReplies items={activeAssistant} scopeId={scopeId} />
      </div>}
      {running && m?.check && <section className="fc-room-notice fc-room-check" aria-label="会议测试" aria-live="polite">
        <strong>{m.speaker === 'planner' ? '规划 Agent' : '总控'} · {{ review: '正在审查测试命令', pending: '请求运行测试', running: '正在运行测试' }[m.check.state]}</strong>
        <p>{m.check.description}</p>
        <small>{m.check.shell} · {m.check.directory}</small>
        <pre dir="ltr">{m.check.command}</pre>
        <p>项目只读，临时目录可写。命令可联网，最长运行 120 秒。</p>
        {m.check.state === 'pending' && <div className="fc-actions">
          <Button variant="primary" size="sm" disabled={action.busy} onClick={() => void decideTest('approve')}>批准本次测试</Button>
          <Button variant="outline" size="sm" disabled={action.busy} onClick={() => void decideTest('reject')}>拒绝测试</Button>
        </div>}
      </section>}
      {running && !m?.check && <div className="fc-room-status-row" role="status" aria-live="polite"><MessageStatus text={`${m?.speaker === 'planner' ? '规划 Agent' : '总控'} ${m?.progress ?? '正在发言'}`} active /></div>}
      {m?.state === 'waiting' && <p className="fc-room-notice" role="status">正在等待你的回复或决定，请直接在下方输入。</p>}
      {m?.state === 'paused' && !m.remaining && <p className="fc-room-notice">已达到本轮发言上限，可继续讨论或请总控总结。</p>}
      {m?.error && <div className="fc-room-notice"><Message error>{m.error}</Message></div>}
    </div>
    {(page.error || action.error) && <div className="fc-room-error"><Message error>{page.error?.message ?? action.error}</Message></div>}
    <div className="fc-room-bottom">
      <div className="fc-room-bottom-inner">
        {m && <div className="fc-actions fc-room-controls">
          {m.draft && <Button variant="primary" size="sm" onClick={() => setReview(m)}>{m.state === 'ready' ? '查看并确认规划' : '查看规划'}</Button>}
          {!done && <>
            <Button variant="outline" size="sm" disabled={action.busy} onClick={() => void act(running ? 'pause' : 'continue')}>{running ? '暂停讨论' : '继续讨论'}</Button>
            <Button variant="outline" size="sm" disabled={action.busy} onClick={() => void act('summarize')}>请总控总结</Button>
            {m.state === 'ready' && m.conversation_id && <Button variant="outline" size="sm" disabled={action.busy} onClick={() => void act('return')}>仅返回结论</Button>}
            <Button variant="ghost" size="sm" disabled={action.busy} onClick={() => void act('end')}>结束讨论</Button>
          </>}
          {done && m.conversation_id && <Button variant="primary" size="sm" onClick={() => nav.runtime(project, m.conversation_id!)}>{m.state === 'transferred' ? '查看执行' : '返回原对话'}</Button>}
        </div>}
        {!done && m && !!pendingQueue.length && <ol className="fc-message-queue" aria-label="待发送消息" aria-live="polite">{pendingQueue.map(item =>
          <QueuedMessage key={item.id} id={m.id} message={item} targets={m.guidance?.targets ?? []} meeting changed={async () => { await Promise.all([page.reload(), reload()]) }} />)}</ol>}
        {!done && <div ref={composerRef} className="fc-sender-shell">
          {mentionOpen && <div id={mentionListId} className="fc-mention-menu fc-room-mention-menu" role="listbox" aria-label="可 @ 的会议成员">
            <div className="fc-mention-head">
              <span>提及成员</span>
              <span>↑↓ 选择 · Enter 确认</span>
            </div>
            <div className="fc-mention-list">
              {mentionCandidates.map((item, idx) => {
                const active = idx === activeMentionIndex
                const subtitle = item.handle !== item.roleLabel ? `${item.roleLabel} · ${item.description}` : item.description
                return <button key={item.id} id={`${mentionListId}-${item.id}`} type="button" role="option"
                  aria-selected={active} className="fc-mention-item" data-active={active || undefined}
                  onMouseDown={e => e.preventDefault()}
                  onMouseEnter={() => setMentionIndex(idx)}
                  onClick={() => selectMention(item)}>
                  <AgentAvatar agentId={item.id} name={item.name} className="fc-mention-avatar" />
                  <span className="fc-mention-body">
                    <span className="fc-mention-line">
                      <strong>@{item.handle}</strong>
                      <span className="fc-mention-status">{item.status}</span>
                    </span>
                    <small>{subtitle}</small>
                  </span>
                </button>
              })}
            </div>
          </div>}
          <form className="fc-composer fc-chat-composer" onSubmit={e => { e.preventDefault(); void send() }} onDragOver={files.onDragOver} onDrop={files.onDrop}>
            <textarea ref={inputRef} rows={2} aria-label="会议发言" disabled={action.busy} value={text}
              aria-controls={mentionOpen ? mentionListId : undefined}
              aria-activedescendant={mentionOpen && mentionCandidates[activeMentionIndex] ? `${mentionListId}-${mentionCandidates[activeMentionIndex]!.id}` : undefined}
              onChange={e => { setText(e.target.value); setCursor(e.target.selectionStart ?? e.target.value.length) }}
              onClick={e => setCursor(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
              onKeyUp={e => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) setCursor(e.currentTarget.selectionStart ?? e.currentTarget.value.length) }}
              onPaste={files.onPaste}
              placeholder={running ? '插话引导讨论，或 @你想交流的对象' : '@你想交流的对象'} maxLength={16000}
              onKeyDown={e => {
                if (mentionOpen && !e.nativeEvent.isComposing) {
                  if (e.key === 'ArrowDown') { e.preventDefault(); setMentionIndex(i => (i + 1) % mentionCandidates.length); return }
                  if (e.key === 'ArrowUp') { e.preventDefault(); setMentionIndex(i => (i - 1 + mentionCandidates.length) % mentionCandidates.length); return }
                  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setDismissedStart(mention!.start); return }
                  if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
                    e.preventDefault()
                    const picked = mentionCandidates[activeMentionIndex]
                    if (picked) selectMention(picked)
                    return
                  }
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send() }
              }} />
            {files.picker}
          </form>
          <div className="fc-composer-context">
            {files.addButton}
            {running && <FollowupMenu value={delivery} onChange={setDelivery} disabled={action.busy} />}
            {!id && !source && <PermissionSelect value={permissions.value} onChange={permissions.onChange} disabled={action.busy || permissions.blocked} />}
            <div className="fc-composer-context-end">
              {!id && !source && <label className="fc-context-chip fc-room-budget">
                <span>每轮最多</span>
                <Select variant="inline" ariaLabel="每轮发言上限" value={String(budget)} disabled={action.busy}
                  options={[2, 4, 6, 8, 12].map(n => ({ value: String(n), label: String(n) }))}
                  onChange={next => setBudget(Number(next))} />
                <span>次发言</span>
              </label>}
              <Button variant="primary" disabled={blocked} aria-label="发送会议消息" className="fc-composer-send" onClick={() => void send()} icon={<Icon name="arrow-up" size={18} />}><span className="fc-sr-only">发送</span></Button>
            </div>
          </div>
        </div>}
      </div>
    </div>
      </div>
      <MemberListDrawer open={membersOpen} scopeId={m?.id ?? id} scopeTitle={m?.title ?? (source ? '重新讨论当前任务' : '新建讨论')} members={members} scopeLabel="会议" />
    </div>
    <Modal open={!!review} closeLabel="关闭" title={review?.draft_version ? `项目规划（v${review.draft_version}）` : '项目规划'} className="fc-dialog fc-room-review-dialog" onClose={() => setReview(undefined)}
      footer={review && <>
        <Button variant="outline" disabled={action.busy} onClick={() => setReview(undefined)}>关闭</Button>
        {review.state === 'ready' && <Button variant="primary" disabled={action.busy || review.version !== m?.version || review.task_version !== m?.task_version} onClick={() => void act('confirm')}>确认规划并转入运行时</Button>}
      </>}>
      {review && <>
        {review.draft_author && <p className="fc-room-review-note">当前有效版本：v{review.draft_version ?? 1} · 提交方：{review.draft_author === 'planner' ? '规划 Agent' : '总控'}</p>}
        <MessageContent text={review.draft!} scopeId={review.id} />
        {review.draft_history && review.draft_history.length > 1 && <details className="fc-room-draft">
          <summary>历史草稿版本（共 {review.draft_history.length} 版）</summary>
          {review.draft_history.slice().reverse().map(rev => <div key={rev.version} className="fc-room-draft-version">
            <p className="fc-room-review-note">v{rev.version} · {rev.author_name} · {new Date(rev.at).toLocaleTimeString('zh-CN', { hour12: false })}</p>
            <MessageContent text={rev.content} scopeId={review.id} />
          </div>)}
        </details>}
        {review.state === 'ready' && <p className="fc-room-review-note">{review.task_id ? '确认后将停止原工作项，在原任务中重新生成执行计划。' : '确认后将交由总控制定执行计划。'}执行计划和范围仍需审批。</p>}
      </>}
    </Modal>
    <Modal open={deleting} closeLabel="关闭" title="删除会议" className="fc-dialog" onClose={() => { if (!action.busy) setDeleting(false) }}
      description="永久删除这场讨论和草稿，已移交的任务及原对话保留。"
      footer={<><Button variant="outline" disabled={action.busy} onClick={() => setDeleting(false)}>取消</Button>
        <Button variant="primary" disabled={action.busy} onClick={() => void act('delete')}>{action.busy ? '正在删除…' : '确认删除'}</Button></>}>
      {action.error && <Message error>{action.error}</Message>}
    </Modal>
  </>
}
