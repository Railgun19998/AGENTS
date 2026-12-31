import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Meeting, MeetingCommand, MeetingQueuedMessage, MeetingReceipt, MeetingView } from '../cluster/meetings.ts'
import type { AssistantMessage } from '../cluster/assistant-messages.ts'
import type { AgentProfile } from '../cluster/configuration-model.ts'
import { usePanel } from './provider.tsx'
import { NativeChildren } from './native-children.tsx'
import { ApiError, usePoll } from './api.ts'
import { usePagePoll, usePageScroll, usePageSlot } from './page-cache.ts'
import type { ChatMessage } from './chat-message.ts'
import { Button, Icon, Modal, Select, StateDot, type IconName } from './controls.tsx'
import { useMutation, Message } from './cluster-actions.tsx'
import { useAttachmentDraft } from './attachments.tsx'
import { attachmentIds, AttachmentImages, imageName } from './attachment-images.tsx'
import { AgentAvatar } from './agent-avatar.tsx'
import { MessageContent } from './message-content.tsx'
import { MessageStatus, SteeringStatus } from './chat-status.tsx'
import { PermissionSelect, usePermissionDraft } from './workflow-permissions.tsx'
import { MemberListDrawer, type DrawerMember } from './context-drawer.tsx'
import { FollowupMenu, QueuedMessage } from './task-steering.tsx'
import { PlanReview } from './task-approvals.tsx'
import { messageLabels } from './steering-status.ts'
import { MeetingNavigation, invitesPlanner, findMeetingMention, applyMeetingMention } from './meeting-mentions.ts'
export * from './meeting-mentions.ts'

const states: Record<Meeting['state'], string> = {
  discussing: '讨论中', paused: '已暂停', waiting: '等待回复', idle: '已回复', ready: '可定稿', transferred: '已转执行', ended: '已结束',
}
const reasons: Record<NonNullable<Meeting['end_reason']>, string> = {
  speaker_done: '发言方已收口', ready_for_review: '草稿可定稿', waiting_user: '等待用户回复',
  budget_exhausted: '已达到发言上限', paused_by_user: '用户暂停', turn_failed: '发言失败',
  repeated: '重复发言已暂停', ended_by_user: '用户结束',
}
const failureLabels: Record<NonNullable<Meeting['error_kind']>, string> = {
  review_invalid: '复核条件失效', storage: '数据库保存失败', runtime: '运行时调用失败',
  service_restart: '服务重启中断', validation: '会议校验失败',
}

/** Both surfaces pin the first reviewed revision. Polls can invalidate it but never swap in a newer plan. */
function MeetingReview({ project, id, candidateId, close, changed, current, error }: {
  project: string; id: string; candidateId: string; close: () => void; changed: () => Promise<unknown>; current?: MeetingView; error?: Error
}) {
  const nav = useContext(MeetingNavigation), { call } = usePanel()
  const page = usePoll(() => call('GET meetings/:id', { id }), [id], current ? null : 4000)
  const live = current ?? page.data, failure = error ?? page.error
  const [snapshot, setSnapshot] = useState(current)
  useEffect(() => {
    if (!snapshot && live?.candidate?.id === candidateId) setSnapshot(live)
  }, [snapshot, live, candidateId])
  const action = useMutation(changed), candidate = snapshot?.candidate
  const [excluded, setExcluded] = useState(false)
  const excludedInputs = candidate?.excluded_inputs ?? []
  const replaced = live && (live.candidate?.id !== candidateId || snapshot && live.version !== snapshot.version)
  // A revision is pinned to its reviewed inputs. The host rechecks those and the source hash at confirmation.
  const stale = replaced || live?.candidate?.stale || !!live?.unresolved?.length || snapshot && (!candidate?.plan.changes && live?.task_version !== snapshot.task_version ||
    live?.candidate?.plan.hash !== candidate?.plan.hash || live?.candidate?.envelope.hash !== candidate?.envelope.hash)
  const disabled = !candidate || !live || !!failure || action.busy || !!replaced
  async function decide(start: boolean) {
    if (!snapshot || !candidate || disabled || start && stale) return
    const result = await action.mutate('POST meetings/:id', { id, body: start
      ? { action: 'confirm', expected_version: snapshot.version, task_version: candidate.plan.changes ? candidate.task_version : snapshot.task_version,
          ...(excludedInputs.length && excluded ? { acknowledge_excluded: true as const } : {}),
          candidate_id: candidate.id, target_hash: candidate.plan.hash, execution_hash: candidate.envelope.hash }
      : { action: 'back', expected_version: snapshot.version } })
    if (!result) { void (current ? changed() : page.reload()); return }
    close()
    if (start && result.conversation_id) nav?.runtime(project, result.conversation_id)
    if (!start && !current) nav?.room(project, id)
  }
  return <Modal open closeLabel="关闭" title={candidate?.title ?? '审阅正式执行计划'} className="fc-dialog fc-room-review-dialog"
    onClose={() => { if (!action.busy) close() }} footer={<>
      <Button variant="outline" disabled={action.busy} onClick={close}>稍后处理</Button>
      {candidate && <>
        <Button variant="outline" disabled={disabled} onClick={() => void decide(false)}>返回讨论</Button>
        <Button variant="primary" disabled={disabled || !!stale || !!excludedInputs.length && !excluded} onClick={() => void decide(true)}>确认计划并开始执行</Button>
      </>}
    </>}>
    {failure && <Message error>刷新失败，恢复连接后才能确认。{failure.message}</Message>}
    {stale && <Message error>{live?.state === 'transferred' ? '这份计划已处理，请查看执行进度。' : '计划、任务或执行范围已变化，请返回会议室重新核对。'}</Message>}
    {action.error && <Message error>{action.error}</Message>}
    {!!excludedInputs.length && <label><input type="checkbox" checked={excluded} onChange={e => setExcluded(e.target.checked)} />
      确认排除原对话第 {excludedInputs.join('、')} 条引导。接收结果未知，未重发。若这些内容仍有用，请返回讨论重新表述。</label>}
    {candidate ? <PlanReview detail={{ ...candidate, concurrency: stale ? undefined : live?.candidate?.concurrency }} /> : !stale && !failure && <p>正在核对正式计划…</p>}
  </Modal>
}

function LinkedReview({ project, id, candidateId, changed }: {
  project: string; id: string; candidateId: string; changed: () => Promise<unknown>
}) {
  const [review, setReview] = useState<{ id: string; candidateId: string }>()
  return <>
    <Button variant="primary" size="sm" onClick={() => setReview({ id, candidateId })}>审阅正式计划</Button>
    {review && <MeetingReview project={project} {...review} close={() => setReview(undefined)} changed={changed} />}
  </>
}

function useMeetingList(project: string, interval: number) {
  const { call } = usePanel()
  return usePagePoll('meeting-list:' + project, async () => {
    const list = await call('GET projects/:id/meetings', { id: project })
    if (!Array.isArray(list)) throw new Error('会议列表格式异常')
    return list
  }, [project], interval)
}

function InvestigationRow({ icon, title, member, meta, children }: {
  icon: IconName; title: string; member?: string; meta: ReactNode; children?: () => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const label = <><Icon name={icon} size={15} /><span>{title}</span><span className="fc-investigation-meta">{meta}</span></>
  if (!children) return <div className="fc-investigation-row">{label}</div>
  return <div className="fc-investigation">
    <button type="button" className="fc-investigation-row" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
      {member && <span className="fc-sr-only">{member}的</span>}{label}<Icon name="chevron-down" size={13} />
    </button>
    <div id={id} hidden={!open} className="fc-investigation-content">{open && children()}</div>
  </div>
}

export function MeetingCapabilities({ value, member, preview }: { value?: MeetingView['capabilities']; member?: string; preview?: boolean }) {
  const title = preview ? '调查能力预览' : '调查能力'
  if (!value?.project_probe || !value.public_web || !value.meeting_test) {
    return <InvestigationRow icon="shield" title={title} meta="待确认" />
  }
  const items = [['项目探查', value.project_probe], ['公开资料联网', value.public_web], ['沙箱测试', value.meeting_test]] as const
  const count = items.filter(([, item]) => item.available).length
  return <InvestigationRow icon="shield" title={title} member={member}
    meta={<><StateDot state={count === items.length ? 'done' : 'warning'} />{count}/{items.length} 可用</>}>
    {() => <dl>{items.map(([label, item]) => <div key={label}>
      <dt>{label}<span className="fc-investigation-meta"><StateDot state={item.available ? 'done' : 'warning'} />{item.available ? '可用' : '不可用'}</span></dt>
      <dd>{item.reason}</dd>
    </div>)}</dl>}
  </InvestigationRow>
}

const receiptKinds: Record<MeetingReceipt['kind'], string> = {
  native: '原生工具', probe: '项目探查', web: '联网检索', history: '历史查询', test: '沙箱测试',
}

function MeetingReceipts({ member, entries }: { member: DrawerMember; entries: Meeting['entries'] }) {
  const turns = entries.flatMap(entry => entry.author === member.id && entry.receipts?.length
    ? [{ id: entry.id, at: entry.at, version: entry.draft_version, receipts: entry.receipts }] : [])
  if (!turns.length) return null
  const count = turns.reduce((sum, entry) => sum + entry.receipts.length, 0)
  return <InvestigationRow icon="history" title="调查记录" member={member.name} meta={count}>
    {() => <ol>{turns.map((entry, i) => <li key={entry.id ?? i}>
      <div className="fc-investigation-heading">
        <time dateTime={entry.at}>{formatMeetingTime(entry.at, true)}</time>
        {entry.version && <span>草稿 v{entry.version}</span>}
      </div>
      {entry.receipts.map((item, j) => <div key={j} className="fc-investigation-tool">
        <span>{receiptKinds[item.kind]}</span><code>{item.tool}</code>
      </div>)}
    </li>)}</ol>}
  </InvestigationRow>
}

function DraftReviews({ meeting, version }: { meeting: Meeting; version: number }) {
  const reviews = meeting.reviews?.filter(item => item.version === version)
  const verdict = { agree: '认可', disagree: '有分歧', question: '待核查' }
  return <div className="fc-room-reviews" aria-label={`草稿 v${version} 互审意见`}>
    <strong>草稿 v{version} 互审意见</strong>
    {reviews?.length ? reviews.map((item, i) => <div key={i} className="fc-room-review">
      <span>{item.author === 'planner' ? '规划 Agent' : '总控'} · {verdict[item.verdict]}</span>
      <MessageContent text={item.text} scopeId={meeting.id} />
    </div>) : <p>此版本暂无互审意见。</p>}
  </div>
}

export function MeetingFailure({ meeting, busy, resume }: { meeting: MeetingView; busy: boolean; resume: (token: string) => void }) {
  const token = meeting.recovery?.token
  return <section className="fc-room-notice">
    <p>测试与调查记录 · {meeting.failed_summary ?? '没有可用的结果摘要'}</p>
    <Message error>{meeting.error_kind === 'runtime' && '运行时调用失败 · '}{meeting.error}</Message>
    <Button size="sm" disabled={busy || !token} onClick={() => token && resume(token)}>{messageLabels.resume}</Button>
    <small>{token ? '仅使用暂存结果，不重跑测试。' : meeting.recovery?.reason ?? '历史输出不可恢复。'}</small>
  </section>
}

export function TaskMeetingNotice({ project, task, planAt, running }: { project: string; task: string; planAt?: string; running: boolean }) {
  const nav = useContext(MeetingNavigation)
  const rooms = useMeetingList(project, 12000)
  const linked = rooms.data?.filter(m => m.task_id === task && m.state !== 'transferred' && (!planAt || m.updated_at > planAt))
  // Room draft numbers and runtime plan revisions have independent sequences.
  const pending = linked?.find(m => m.candidate_id)
  const draft = linked?.find(m => m.state === 'ready' && m.draft_version && m.draft_at && (!planAt || m.draft_at > planAt))
  const room = pending ?? draft ?? linked?.[0]
  if (!room) return null
  return <div className="fc-room-notice" role="status">
    {pending || draft ? <strong>{pending ? `正式执行计划 v${pending.candidate_revision} 待审批` : `会议草稿 v${draft?.draft_version} 可定稿`} · {running && planAt ? '当前任务仍按旧计划运行' : '尚未变更任务计划'}</strong> : '关联会议有讨论更新'}
    {pending?.candidate_id && <LinkedReview project={project} id={pending.id} candidateId={pending.candidate_id} changed={rooms.reload} />}
    {nav && <Button size="sm" variant="ghost" onClick={() => nav.room(project, room.id)}>查看讨论</Button>}
  </div>
}

const MEETING_SPEAKERS = [
  { id: 'orchestrator', name: '总控', role: 'orchestrator', description: '评估可行性', aliases: ['orchestrator', 'master', 'zk'] },
  { id: 'planner', name: '规划', role: 'planner', description: '梳理需求与取舍', aliases: ['planner', '规划 agent', 'gh'] },
] as const

export interface MeetingMentionCandidate {
  id: 'orchestrator' | 'planner'
  handle: string
  name: string
  roleLabel: string
  description: string
  status: string
  keywords: string[]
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

function meetingMemberStatus(id: 'orchestrator' | 'planner', m?: MeetingView): string {
  if (!m) return '待命'
  if (m.state === 'discussing') {
    if (m.speaker === id) {
      if (m.check?.state === 'pending') return '等待审批'
      if (m.check?.state === 'running') return '执行中'
      if (m.check?.state === 'review') return '思考中'
      return '发言中'
    }
    return m.both ? messageLabels.queued : '待命'
  }
  const spoke = m.entries.some(entry => entry.author === id)
  if (m.state === 'waiting') {
    const lastAgent = m.question_owner ?? m.entries.findLast(entry => entry.author !== 'user')?.author
    return lastAgent === id ? '等待回复' : '待命'
  }
  if (m.state === 'paused') {
    if (m.speaker === id && m.error_kind) return failureLabels[m.error_kind]
    if (m.speaker === id && m.error?.includes('失败')) return '发言失败'
    return m.speaker === id || spoke ? '已暂停' : '待命'
  }
  if (m.state === 'ready') return m.candidate?.plan.generated_by?.role === id ? '已定稿' : m.draft_author === id ? '已提交草稿' : spoke ? '已回复' : '待命'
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
      service_tier: profile?.service_tier,
      version: profile?.version,
      enabled: profile?.enabled ?? true,
      workItems: [],
      status: meetingMemberStatus(spec.id, meeting),
    }
  })
}

type Review = NonNullable<MeetingView['recovery_review']>
const reviewKinds: Record<Review['kind'], string> = {
  complete: '规划复核完成', questions: '有问题待确认', objections: '仍有异议', partial: '仅有阶段性结论', failure: '规划复核失败',
}
const reviewActions: Record<string, string> = {
  resume_stalled: '总控已安排恢复，启动情况以工作项回执为准', rework_steps: '总控已安排返工', dispatch_verification: '总控已安排补验',
  prioritize_ready: '总控已调整执行顺序', answer_worker_questions: '总控已答复工作项提问',
}
function reviewStatus(review: Review) {
  switch (review.state) {
    case 'queued': return '等待总控处理'
    case 'processing': return '总控正在处理复核结果'
    case 'failed': return '总控处理失败，请核对任务状态'
    case 'invalid': return '本次复核已失效，请核对任务状态'
    case 'decided': return review.action ? reviewActions[review.action] ?? '总控已处理' : '总控已回复'
  }
}
function reviewPending(review?: Review) {
  return review?.state === 'queued' || review?.state === 'processing'
}
type Outcome = Pick<MeetingView, 'recovery_review' | 'return_result' | 'conclusion_version'>
function MeetingOutcome({ meeting, compact }: { meeting: Outcome; compact?: boolean }) {
  const { recovery_review: review, return_result: receipt, conclusion_version: version } = meeting
  if (!review && !receipt) return null
  return <div className={compact ? 'fc-invited-meeting-outcome' : 'fc-room-notice'} role="status" data-review-state={review?.state}>
    {receipt && <span>{receipt.mode === 'auto' ? '自动回传' : '手动回传'}
      {receipt.status === 'failed' ? '失败，' + (receipt.reason || '请核对原对话') : receipt.status === 'unchanged' ? '无新增变更' : '成功，结论 v' + version}</span>}
    {review && <MessageStatus text={reviewKinds[review.kind] + ' · ' + reviewStatus(review)} active={review.state === 'processing'} />}
  </div>
}

type Invitation = { meeting?: Pick<Meeting, 'id' | 'state' | 'title' | 'version' | 'error_kind' | 'end_reason'> & Outcome & { revision?: number } | null; error?: string; reload: () => Promise<void> }
const Invitations = createContext<ReadonlyMap<string, Invitation>>(new Map())

// Multiple replies can invite the user to the same meeting. Keep one poll per distinct room.
function InvitationPoll({ id, save }: { id: string; save: (id: string, value: Invitation) => void }) {
  const { call } = usePanel()
  const { data, reload, error } = usePoll(async () => {
    try {
      const { title, state, version, candidate, return_result, conclusion_version, recovery_review, error_kind, end_reason } = await call('GET meetings/:id', { id })
      return { id, title, state, version, revision: candidate?.plan.revision, return_result, conclusion_version, recovery_review, error_kind, end_reason }
    } catch (error) {
      if (error instanceof ApiError && error.missing) return null
      throw error
    }
  }, [id], value => !value || value.state === 'discussing' || reviewPending(value.recovery_review) ? 2000 : 15000)
  useEffect(() => { if (data !== undefined || error) save(id, { meeting: data, error: error?.message, reload }) }, [id, data, error, reload, save])
  return null
}

export function InvitedMeetings({ messages, children }: { messages: ChatMessage[]; children: ReactNode }) {
  const [rooms, setRooms] = useState(() => new Map<string, Invitation>())
  const save = useCallback((id: string, value: Invitation) => setRooms(previous => new Map(previous).set(id, value)), [])
  const ids = useMemo(() => [...new Set(messages.flatMap(message => message.invitedMeeting ? [message.invitedMeeting.id] : []))], [messages])
  return <Invitations.Provider value={rooms}>
    {ids.map(id => {
      const meeting = rooms.get(id)?.meeting
      // A failure report can settle while the user can still resume the meeting.
      if (meeting === null || meeting?.state === 'ended' || meeting?.state === 'transferred'
        || meeting?.recovery_review && meeting.recovery_review.kind !== 'failure' && !reviewPending(meeting.recovery_review)) return null
      return <InvitationPoll key={id} id={id} save={save} />
    })}
    {children}
  </Invitations.Provider>
}

export function InvitedMeetingCard({ project, meetingId, topic }: { project: string; meetingId: string; topic?: string }) {
  const nav = useContext(MeetingNavigation), room = useContext(Invitations).get(meetingId)
  const stop = useMutation(async () => room?.reload())
  const m = room?.meeting
  const state = m?.state
  return <div className="fc-invited-meeting-card" data-meeting-id={meetingId} data-meeting-state={m === null ? 'deleted' : state ?? 'loading'}>
    <div className="fc-invited-meeting-meta">
      <Icon name="team" size={14} />
      <strong>{m?.title ?? topic ?? '会议室讨论'}</strong>
      {m === null && <span className="fc-badge">会议已删除</span>}
      {state && !room?.error && <span className="fc-badge fc-room-state" data-room-state={state}>{m?.revision ? `正式计划 v${m.revision} 待审批`
        : m?.error_kind ? failureLabels[m.error_kind] : state === 'paused' && m?.end_reason ? reasons[m.end_reason]
        : m?.recovery_review && (state === 'ready' || state === 'idle') ? '讨论完成' : states[state]}</span>}
    </div>
    <div className="fc-actions">
      {nav && m !== null && <Button variant="outline" size="sm" onClick={() => nav.room(project, meetingId)}>进入会议室</Button>}
      {m && !room?.error && state === 'discussing' && <Button variant="ghost" size="sm" disabled={stop.busy}
        onClick={() => { void stop.mutate('POST meetings/:id', { id: m.id, body: { action: 'end', expected_version: m.version } }) }}>停止讨论</Button>}
    </div>
    {room?.error ? <Message error>会议状态刷新失败，{room.error}</Message> : m && <MeetingOutcome meeting={m} compact />}
    {stop.error && <Message error>{stop.error}</Message>}
  </div>
}

function formatMeetingTime(value?: string, seconds = false): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date()
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()
  const time: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', second: seconds ? '2-digit' : undefined, hour12: false }
  return sameDay ? date.toLocaleTimeString('zh-CN', time) : date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', ...time })
}

export function MeetingLinks({ project, conversation, task }: { project: string; conversation: string; task?: string }) {
  const nav = useContext(MeetingNavigation)
  const rooms = useMeetingList(project, 30000)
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
  const pending = !task && linked.find(m => m.candidate_id)
  const close = (restoreFocus = false) => { setOpen(false); if (restoreFocus) trigger.current?.focus() }
  return <div className="fc-room-links">
    {pending && pending.candidate_id && <LinkedReview project={project} id={pending.id} candidateId={pending.candidate_id} changed={rooms.reload} />}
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
              <span className="fc-badge fc-room-state fc-room-records-state" data-room-state={m.state}>{m.candidate_id ? `正式计划 v${m.candidate_revision} 待审批` : states[m.state]}</span>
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
  const rooms = useMeetingList(project, 5000)
  const last = usePageSlot<string>('meeting-list:' + project, 'selection')
  useLayoutEffect(() => { last.data = selected }, [last, selected])
  const profiles = usePagePoll('profiles', () => call('GET agent-profiles'), [])
  const [open, setOpen] = useState(false)
  const [membersOpen, setMembersOpen] = useState(false)
  return <div className="fc-workspace fc-collaboration-workspace">
    <div className={'fc-agents-layout fc-rooms' + (!open ? ' is-directory-collapsed' : '')}>
      <aside className="fc-card fc-chat-sidebar" id="fc-meeting-sidebar" hidden={!open}><h3>会议室</h3>
        <Button variant="outline" icon={<Icon name="plus" />} onClick={() => nav.room(project)}>新建讨论</Button>
        {rooms.error && <Message error>{rooms.error.message}</Message>}
        {rooms.data && !rooms.data.length && <p>发起讨论后，会议记录会保存在这里。</p>}
        <ul>{rooms.data?.map(m => <li key={m.id}><button type="button" aria-pressed={selected === m.id} onClick={() => nav.room(project, m.id)}>
          <Icon name="message" /><span>{m.title}<small>{m.candidate_id ? `正式计划 v${m.candidate_revision} 待审批` : states[m.state]}</small></span>
        </button></li>)}</ul>
      </aside>
      <div className="fc-card fc-chat-main">
        <Room key={selected ?? source ?? 'new'} project={project} id={selected} source={source} open={open} toggle={() => setOpen(!open)}
          membersOpen={membersOpen} toggleMembers={() => setMembersOpen(!membersOpen)} profiles={profiles.data} reload={rooms.reload} />
      </div>
    </div>
  </div>
}

/** Final entries own the saved intermediate rows. Their place in the transcript is the original emission time. */
function meetingTranscript(meeting: MeetingView) {
  type Row = { at: string } & ({ entry: Meeting['entries'][number]; index: number } | { item: MeetingQueuedMessage } | { msg: AssistantMessage })
  const rows: Row[] = [], replies = new Map<string, { at: string; msg: AssistantMessage }>()
  function add(messages?: AssistantMessage[]) {
    for (const msg of messages ?? []) {
      const previous = replies.get(msg.id)
      if (!previous) {
        const row = { at: msg.created_at, msg }
        replies.set(msg.id, row); rows.push(row)
      } else if (msg.revision > previous.msg.revision) previous.msg = msg
    }
  }
  meeting.entries.forEach((entry, index) => {
    if (entry.author !== 'user') add(entry.assistant_messages)
    rows.push({ at: entry.at, entry, index })
    if (entry.author === 'user') add(entry.assistant_messages)
  })
  for (const item of meeting.queued_messages ?? []) if (item.state === 'steered' || item.state === 'unknown') {
    rows.push({ at: item.created_at, item })
    add(item.assistant_messages)
  }
  add(meeting.active_assistant_messages)
  return rows.sort((a, b) => a.at.localeCompare(b.at))
}

function IntermediateReply({ msg, scopeId }: { msg: AssistantMessage; scopeId: string }) {
  const authorId = msg.agent_id === 'planner' ? 'planner' : 'orchestrator'
  const name = msg.agent_name || (authorId === 'planner' ? '规划' : '总控')
  return <article className={`fc-room-entry is-${authorId} is-intermediate`}>
    <AgentAvatar name={name} agentId={authorId} className="fc-room-avatar" />
    <div className="fc-room-entry-main">
      <header>
        <strong>{name}</strong>
        <span className="fc-room-role-tag">{authorId === 'planner' ? '规划' : '总控'}</span>
        <span className="fc-room-intermediate-tag">中间答复</span>
        <time dateTime={msg.created_at}>{new Date(msg.created_at).toLocaleTimeString('zh-CN', { hour12: false })}</time>
      </header>
      <div className="fc-room-bubble">
        <MessageContent text={msg.text} blocks={msg.blocks} scopeId={scopeId} />
      </div>
      {msg.state === 'streaming' && <small className="fc-room-entry-status">正在回复…</small>}
      {msg.state === 'interrupted' && <small className="fc-room-entry-status">答复生成已中断，已产生正文保留</small>}
    </div>
  </article>
}

function meetingFiles(names: string[] = [], ids: string[] = []) {
  const matched = names.length === ids.length
  const images = names.flatMap((name, i) => matched && imageName(name) ? [{ name, id: ids[i]! }] : [])
  const others = names.filter(name => !matched || !imageName(name))
  return { images, others }
}
function MeetingFiles({ names, ids }: { names?: string[]; ids?: string[] }) {
  const { images, others } = meetingFiles(names, ids)
  return <><AttachmentImages images={images} />
    {!!others.length && <small className="fc-room-entry-files">附件 · {others.join('、')}</small>}</>
}
function entryAttachmentIds(m: Meeting) {
  // Older rooms recorded IDs only in first-use order. Repeated references can make
  // later offsets ambiguous, but the first attachment batch is always ordered.
  const ids = m.attachment_ids ?? []
  const unique = m.entries.reduce((n, entry) => n + (entry.files?.length ?? 0), 0) === ids.length
  let offset = 0
  return m.entries.map(entry => {
    const start = offset
    offset += entry.files?.length ?? 0
    return entry.attachment_ids ?? (unique || start === 0 ? ids.slice(start, offset) : undefined)
  })
}

function Room({ project, id, source, open, toggle, membersOpen, toggleMembers, profiles, reload }: {
  project: string; id?: string; source?: string; open: boolean; toggle: () => void
  membersOpen: boolean; toggleMembers: () => void; profiles?: AgentProfile[]; reload: () => Promise<unknown>
}) {
  const nav = useContext(MeetingNavigation)!, { call } = usePanel()
  const cacheKey = 'room:' + project + ':' + (id ?? 'new')
  const page = usePagePoll(cacheKey, async () => id ? call('GET meetings/:id', { id }) : undefined, [id], id ? value => value?.state === 'discussing' || reviewPending(value?.recovery_review) ? 1300 : 12000 : null)
  const preview = usePoll(async () => {
    const value = await call('GET projects/:id/meetings', { id: project, query: { view: 'capabilities', conversation_id: source } })
    return { project, source, value: Array.isArray(value) ? undefined : value }
  }, [project, source, id], id ? null : 12000)
  const m = page.data, done = m?.state === 'ended' || m?.state === 'transferred', running = m?.state === 'discussing'
  const reviewingConclusion = !!m?.conclusion_version && reviewPending(m.recovery_review)
  const awaitingPlanner = !!m?.isolated && !m.conclusion_version && !m.entries.some(entry => entry.author === 'planner')
  const taskStatus = m?.linked_task?.stage === 'running' && !m.linked_task.attempts ? '等待执行' : m?.linked_task?.status
  const members = useMemo(() => buildMeetingMembers(profiles, m), [profiles, m])
  const room = m?.id === id && m?.project_id === project ? m : undefined
  const evidence = room?.evidence ?? []
  // The preview is for the orchestrator only. Older rooms report only the current speaker's capabilities.
  const capabilities: Record<string, MeetingView['capabilities']> = !id
    ? { orchestrator: !preview.error && preview.data?.project === project && preview.data.source === source ? preview.data.value : undefined }
    : room && !page.error ? room.member_capabilities ?? { [room.speaker]: room.capabilities } : {}
  const masterName = members.find(item => item.id === 'orchestrator')?.name.trim() || '总控'
  const plannerName = members.find(item => item.id === 'planner')?.name.trim() || '规划'
  const [text, setText] = useState(''), [budget, setBudget] = useState(10), [delivery, setDelivery] = useState<'auto' | 'queue'>('auto')
  const [cursor, setCursor] = useState(0), [dismissedStart, setDismissedStart] = useState<number | null>(null), [mentionIndex, setMentionIndex] = useState(0)
  const [review, setReview] = useState<Meeting>(), [deleting, setDeleting] = useState(false)
  const [candidateId, setCandidateId] = useState<string>()
  const [newTopic, setNewTopic] = useState(false)
  const speakerName = (author: Meeting['speaker']) => author === 'planner' ? plannerName : masterName
  const refresh = async () => { await Promise.all([page.reload(), reload()]) }
  const action = useMutation(refresh)
  const files = useAttachmentDraft(action.busy), permissions = usePermissionDraft(id ? undefined : project)
  const scroll = useRef<HTMLDivElement>(null), follow = usePageScroll(cacheKey, scroll, !!m)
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
  const entryFiles = useMemo(() => m ? entryAttachmentIds(m) : [], [m])
  const transcript = useMemo(() => m ? meetingTranscript(m) : [], [m])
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
      const result = await action.mutate('POST meetings/:id', { id: m.id, body: { ...input, action: 'send', expected_version: m.version,
        ...(newTopic ? { new_topic: true } : {}), ...(running ? { delivery: newTopic ? 'queue' : delivery } : {}) } })
      if (result) { setText(''); setCursor(0); setDismissedStart(null); setNewTopic(false); files.clear() }
    }
  }
  async function decideCheck(decision: 'approve' | 'reject') {
    if (!m?.check || m.check.state !== 'pending' || action.busy) return
    await action.mutate('POST meetings/:id', { id: m.id, body: { action: m.check.kind === 'read' ? 'decide_read' : 'decide_test',
      expected_version: m.version, request_id: m.check.id, decision } })
  }
  async function act(kind: Exclude<MeetingCommand['action'], 'send' | 'decide_test' | 'decide_read' | 'resume_answer' | 'confirm' | 'back'>) {
    if (!m) return
    const result = await action.mutate('POST meetings/:id', { id: m.id, body: { action: kind, expected_version: m.version,
      ...(kind === 'finalize' || kind === 'summarize' ? { speaker: 'orchestrator' } : {}) } })
    if (result !== undefined) setDeleting(false)
    if (result === null) nav.room(project)
  }
  return <>
    <header className="fc-section-heading fc-room-heading">
      <div className="fc-room-heading-lead">
        <Button variant="ghost" size="sm" className="fc-room-history-btn" aria-label="切换会议列表" title={open ? '收起会议列表' : '展开会议列表'} aria-expanded={open} aria-controls="fc-meeting-sidebar" icon={<Icon name="history" size={14} />} onClick={toggle}><span className="fc-room-history-label">会议列表</span></Button>
        <h2 className="fc-chat-title">{m?.title ?? (id ? '读取会议…' : source ? '重新讨论当前任务' : '新建讨论')}</h2>
        {m && <span className="fc-badge fc-room-state" data-room-state={m.state}>{m.finalizing ? '定稿中' : m.candidate ? m.candidate.stale ? '需重新核对' : '待审批' : states[m.state]}</span>}
      </div>
      <div className="fc-actions">
        {m?.linked_task && <>
          <small>{taskStatus} · {m.linked_task.revision ? '执行计划 v' + m.linked_task.revision : '暂无执行计划'}</small>
          <Button size="sm" variant="ghost" disabled={!m.conversation_id} onClick={() => nav.runtime(project, m.conversation_id!)}>返回原任务</Button>
        </>}
        {m?.conversation_id && !m.linked_task && !done && <Button size="sm" variant="ghost" onClick={() => nav.runtime(project, m.conversation_id!)}>返回原对话</Button>}
        {m && !running && <Button variant="ghost" size="sm" className="fc-room-delete-btn" aria-label="删除会议" title="删除会议" disabled={action.busy || reviewingConclusion} icon={<Icon name="trash" size={14} />} onClick={() => setDeleting(true)} />}
        <Button variant="ghost" size="sm" className="fc-drawer-toggle" aria-label="成员列表" aria-expanded={membersOpen} icon={<Icon name={membersOpen ? 'close' : 'team'} size={14} />} onClick={toggleMembers}>{membersOpen ? '收起' : '成员'}</Button>
      </div>
    </header>
    <div className="fc-chat-stage">
      <div className="fc-chat-stage-main">
        <div className={'fc-room-scroll' + (!id ? ' is-empty' : '')} ref={scroll} onScroll={e => { const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64 }}>
      {!id && <section className="fc-room-empty">
        <span className="fc-command-mark" aria-hidden="true"><Icon name="team" size={26} /></span>
        <div className="fc-room-empty-body">
          <h2>一起讨论项目方案</h2>
          <p>新议题默认由总控先回应。输入 @{masterName} / @{plannerName} 指定主谈人，也可用 @{masterName} @{plannerName} 邀请双方讨论。</p>
          {source && <p className="fc-room-source-note">将带入原对话和任务进度。讨论期间，已有执行仍按原状态进行。</p>}
          <div className="fc-room-participants" aria-label="会议参与角色">
            <span className="fc-room-role-pill">总控 · 评估可行性</span>
            <span className="fc-room-role-pill">规划 Agent · 梳理需求与取舍</span>
          </div>
        </div>
      </section>}
      {m && !!transcript.length && <div className="fc-room-log">{transcript.map(row => {
        if ('msg' in row) return <IntermediateReply key={'assistant:' + row.msg.id} msg={row.msg} scopeId={scopeId} />
        if ('entry' in row) {
          const { entry, index: i } = row
          return <article key={entry.id ?? i} className={'fc-room-entry is-' + entry.author}>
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
              {!!entry.files?.length && <MeetingFiles names={entry.files} ids={entryFiles[i]} />}
              {entry.steering && <SteeringStatus receipt={entry.steering} className="fc-room-entry-status" />}
              {entry.draft && <details className="fc-room-draft"><summary><Icon name="file" size={15} />查看本轮草稿{entry.draft_version ? `（v${entry.draft_version}）` : ''}<Icon name="chevron-down" size={13} /></summary><MessageContent text={entry.draft} scopeId={m.id} />
                {entry.draft_version && <DraftReviews meeting={m} version={entry.draft_version} />}
              </details>}
            </div>
          </article>
        }
        const { item } = row
        return <article key={item.id} className="fc-room-entry is-user">
          <div className="fc-room-entry-main">
            <header>
              <strong>你</strong>
              <time dateTime={item.created_at}>{new Date(item.created_at).toLocaleTimeString('zh-CN', { hour12: false })}</time>
            </header>
            <div className="fc-room-bubble">
              <MessageContent text={item.text} scopeId={scopeId} />
            </div>
            {!!item.files?.length && <MeetingFiles names={item.files} ids={attachmentIds(item)} />}
            {item.steering ? <SteeringStatus receipt={item.steering} targets={m?.guidance?.targets} className="fc-room-entry-status" />
              : <small className={'fc-room-entry-status' + (item.state === 'unknown' ? ' is-warning' : '')}>{item.state === 'unknown' ? (item.error || messageLabels.unknown) : messageLabels.steering}</small>}
          </div>
        </article>
      })}
      </div>}
      {!!m?.recovery_items?.length && <div className="fc-room-notice" role="status">
        <strong>本次复核范围{m.state === 'discussing' && !m.conclusion_version && ' · 等待会议结论'}</strong>
        <ul>{m.recovery_items.map(item => <li key={item.ticket_id}>{item.title}</li>)}</ul>
        <small>{!m.recovery_review && !m.conclusion_version && ['paused', 'waiting', 'ended'].includes(m.state) && '待处理的阻塞通知不再等待本次会议。'}会议结论仅供总控参考，恢复前仍须逐项核验。</small>
      </div>}
      {!!m?.unresolved?.length && <div className="fc-room-notice fc-room-unresolved" role="status">
        <strong>待决事项{m.draft_version ? ` · 草稿 v${m.draft_version}` : ''}</strong>
        <ul>{m.unresolved.map((item, i) => <li key={i}>{item}</li>)}</ul>
      </div>}
      {running && m?.check && <section className="fc-room-notice fc-room-check" aria-label={m.check.kind === 'read' ? '单次文件读取' : '会议测试'} aria-live="polite">
        <strong>{m.speaker === 'planner' ? '规划 Agent' : '总控'} · {m.check.kind === 'read' ? '请求单次读取项目文件'
          : { review: '正在审查测试命令', pending: '请求运行测试', running: '正在运行测试' }[m.check.state]}</strong>
        {m.check.kind === 'read' ? <>
          <pre dir="ltr">{m.check.path}</pre>
          <small>{m.check.range}</small>
          <p>{m.check.description}</p>
        </> : <>
          <p>{m.check.description}</p>
          <small>{m.check.shell} · {m.check.directory}</small>
          <pre dir="ltr">{m.check.command}</pre>
          <p>项目只读，临时目录可写。命令可联网，最长运行 120 秒。</p>
        </>}
        {m.check.state === 'pending' && <div className="fc-actions">
          <Button variant="primary" size="sm" disabled={action.busy} onClick={() => void decideCheck('approve')}>{m.check.kind === 'read' ? '批准本次读取' : '批准本次测试'}</Button>
          <Button variant="outline" size="sm" disabled={action.busy} onClick={() => void decideCheck('reject')}>{m.check.kind === 'read' ? '拒绝读取' : '拒绝测试'}</Button>
        </div>}
      </section>}
      {running && !m?.check && <div className="fc-room-status-row" role="status" aria-live="polite"><MessageStatus text={`${m?.speaker === 'planner' ? plannerName : masterName} ${m?.progress ?? (m?.finalizing ? '正在制定正式执行计划' : '正在发言')}`} active /></div>}
      {m?.state === 'waiting' && <p className="fc-room-notice" role="status">{m.question_owner && speakerName(m.question_owner) + ' '}正在等待你的回复或决定，请直接在下方输入。</p>}
      {awaitingPlanner && !done && <p className="fc-room-notice" role="status">{plannerName}发言后才能总结会议或返回结论。</p>}
      {m?.state === 'paused' && !m.remaining && !awaitingPlanner && <p className="fc-room-notice">已达到本轮发言上限，{reviewingConclusion ? '请等总控处理完成后再继续讨论。' : '可继续讨论或请总控总结会议。'}</p>}
      {m?.candidate && <div className="fc-room-notice" role="status">
        <strong>正式执行计划 v{m.candidate.plan.revision} · {m.candidate.title}</strong>
        <p>{m.candidate.stale ? '此版本已失效，请返回讨论并重新定稿。' : '尚未授权。确认后将按此版本与范围执行。'}</p>
      </div>}
      {m?.state === 'transferred' && m.linked_task && <div className="fc-room-notice" role="status">
        <strong>计划 v{m.linked_task.revision} · {taskStatus}</strong>
        <p>{m.linked_task.authorized ? '已授权' : '当前无生效授权'}
          {m.linked_task.dispatched !== undefined && ` · 已创建 ${m.linked_task.dispatched} 个工单`}
          {' · '}{m.linked_task.attempts ? `累计 ${m.linked_task.attempts} 次执行尝试` : '暂无执行尝试'}</p>
        {m.linked_task.blocker && <p>受阻原因 · {m.linked_task.blocker}</p>}
      </div>}
      {m && !page.error && <MeetingOutcome meeting={m} />}
      {m?.error && m.state === 'paused' && (m.end_reason === 'turn_failed' || !m.end_reason) && <MeetingFailure meeting={m} busy={action.busy}
        resume={token => void action.mutate('POST meetings/:id', { id: m.id, body: { action: 'resume_answer', expected_version: m.version, token } })} />}
      {m?.error && (m.state !== 'paused' || m.end_reason && m.end_reason !== 'turn_failed') && <div className="fc-room-notice"><Message error>{m.error}</Message></div>}
    </div>
    {(page.error || action.error) && <div className="fc-room-error"><Message error>{page.error?.message ?? action.error}</Message></div>}
    <div className="fc-room-bottom">
      <div className="fc-room-bottom-inner">
        {m && <div className="fc-actions fc-room-controls">
          <small>已发言 {m.spoken ?? Math.max(0, m.budget - m.remaining)}/{m.round_limit ?? m.budget} · {m.candidate ? '已定稿' : m.error_kind ? failureLabels[m.error_kind] : m.end_reason ? reasons[m.end_reason] : states[m.state]}</small>
          {m.draft && <Button variant="outline" size="sm" onClick={() => setReview(m)}>查看草稿</Button>}
          {m.candidate && !done && <Button variant="primary" size="sm" disabled={action.busy} onClick={() => setCandidateId(m.candidate!.id)}>审阅正式计划</Button>}
          {!done && <>
            {!m.candidate && !m.finalizing && <>
              {m.state === 'ready' && m.draft && !m.unresolved?.length && <Button variant="primary" size="sm" disabled={action.busy || reviewingConclusion || !!page.error} onClick={() => void act('finalize')}>生成正式计划</Button>}
              <Button variant="outline" size="sm" disabled={action.busy || reviewingConclusion || awaitingPlanner} onClick={() => void act('summarize')}>总结会议</Button>
            </>}
            <Button variant="outline" size="sm" disabled={action.busy || reviewingConclusion && !running} onClick={() => void act(running ? 'pause' : 'continue')}>{running ? '暂停讨论' : '继续讨论'}</Button>
            {(m.state === 'ready' || m.state === 'idle' && m.entries.at(-1)?.next === 'done') && (m.conversation_id || m.task_id) && <Button variant="outline" size="sm" disabled={action.busy || reviewingConclusion || awaitingPlanner} onClick={() => void act('return')}>仅返回结论</Button>}
            <Button variant="ghost" size="sm" disabled={action.busy} onClick={() => void act('end')}>结束讨论</Button>
          </>}
          {done && m.conversation_id && <Button variant="primary" size="sm" onClick={() => nav.runtime(project, m.conversation_id!)}>{m.state === 'transferred' ? '查看执行' : '返回原对话'}</Button>}
        </div>}
        {!done && m && !!pendingQueue.length && <ol className="fc-message-queue" aria-label="待发送消息" aria-live="polite">{pendingQueue.map(item =>
          <QueuedMessage key={item.id} id={m.id} message={item.invited_by ? { ...item, text: '总控邀请规划 Agent：' + item.text } : item}
            images={meetingFiles(item.files, attachmentIds(item)).images}
            targets={item.invited_by ? [] : m.guidance?.targets ?? []} meeting changed={async () => { await Promise.all([page.reload(), reload()]) }} />)}</ol>}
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
            {files.picker}
            <textarea ref={inputRef} rows={2} aria-label="会议发言" disabled={action.busy} value={text}
              aria-controls={mentionOpen ? mentionListId : undefined}
              aria-activedescendant={mentionOpen && mentionCandidates[activeMentionIndex] ? `${mentionListId}-${mentionCandidates[activeMentionIndex]!.id}` : undefined}
              onChange={e => { setText(e.target.value); setCursor(e.target.selectionStart ?? e.target.value.length) }}
              onClick={e => setCursor(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
              onKeyUp={e => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) setCursor(e.currentTarget.selectionStart ?? e.currentTarget.value.length) }}
              onPaste={files.onPaste}
              placeholder={newTopic ? '输入新议题，默认由总控先回应' : running ? '插话引导讨论，或 @你想交流的对象' : m?.question_owner ? `回复${speakerName(m.question_owner)}，或 @ 切换成员` : '@你想交流的对象'} maxLength={16000}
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
          </form>
          <div className="fc-composer-context">
            {files.addButton}
            {m && <Button size="sm" variant={newTopic ? 'outline' : 'ghost'} aria-pressed={newTopic} disabled={action.busy}
              onClick={() => { setNewTopic(!newTopic); inputRef.current?.focus() }}>{newTopic ? '取消新议题' : '另起议题'}</Button>}
            {newTopic && running && <small>将在本轮结束后单独讨论</small>}
            {running && !newTopic && <FollowupMenu value={delivery} onChange={setDelivery} disabled={action.busy} />}
            {!id && !source && <PermissionSelect key={project} {...permissions} disabled={action.busy || permissions.blocked} />}
            <div className="fc-composer-context-end">
              {!id && !source && <label className="fc-context-chip fc-room-budget">
                <span>每轮最多</span>
                <Select variant="inline" ariaLabel="每轮发言上限" value={String(budget)} disabled={action.busy}
                  options={[2, 4, 6, 8, 10, 12].map(n => ({ value: String(n), label: String(n) }))}
                  onChange={next => setBudget(Number(next))} />
                <span>次发言</span>
              </label>}
              <Button variant="primary" disabled={blocked} aria-label={action.busy ? messageLabels.sending : '发送会议消息'} className="fc-composer-send" onClick={() => void send()} icon={<Icon name="arrow-up" size={18} />}><span className="fc-sr-only">{action.busy ? messageLabels.sending : '发送'}</span></Button>
            </div>
          </div>
          {!id && permissions.error && <Message error>{permissions.error}</Message>}
        </div>}
      </div>
    </div>
      </div>
      <MemberListDrawer open={membersOpen} scopeId={room?.id ?? id} scopeTitle={room?.title ?? (source ? '重新讨论当前任务' : '新建讨论')} members={members} scopeLabel="会议"
        renderMemberExtra={member => <>
          <MeetingCapabilities member={member.name} value={capabilities[member.id]} preview={!id && member.id === 'orchestrator'} />
          {room && <MeetingReceipts member={member} entries={room.entries} />}
        </>}>
        <NativeChildren events={room?.native_children} />
        {evidence.length > 0 && <InvestigationRow icon="review" title="共享调查证据" meta={evidence.length}>
          {() => <ol>{evidence.map(item => <li key={item.id}>
            <div className="fc-investigation-heading"><strong>{speakerName(item.author)}</strong>
              <time dateTime={item.at}>{formatMeetingTime(item.at)}</time></div>
            <code>{item.source}</code>
            <p className="fc-preserve">{item.summary}</p>
          </li>)}</ol>}
        </InvestigationRow>}
      </MemberListDrawer>
    </div>
    {m && candidateId && <MeetingReview id={m.id} project={project} candidateId={candidateId} current={m} error={page.error} changed={refresh} close={() => setCandidateId(undefined)} />}
    <Modal open={!!review} closeLabel="关闭" title={review?.draft_version ? `会议草稿 v${review.draft_version}` : '会议草稿'} className="fc-dialog fc-room-review-dialog" onClose={() => setReview(undefined)}
      footer={<Button variant="outline" onClick={() => setReview(undefined)}>关闭</Button>}>
      {review && <>
        <p className="fc-room-review-note">草稿仅供讨论和互审。只有正式执行计划可以审批。{review.draft_author && '提交方 · ' + (review.draft_author === 'planner' ? plannerName : masterName)}</p>
        <MessageContent text={review.draft!} scopeId={review.id} />
        <DraftReviews meeting={review} version={review.draft_version ?? 1} />
        {review.draft_history && review.draft_history.length > 1 && <details className="fc-room-draft">
          <summary>历史草稿版本（共 {review.draft_history.length} 版）</summary>
          {review.draft_history.slice().reverse().map(rev => <div key={rev.version} className="fc-room-draft-version">
            <p className="fc-room-review-note">v{rev.version} · {rev.author_name} · {new Date(rev.at).toLocaleTimeString('zh-CN', { hour12: false })}</p>
            <MessageContent text={rev.content} scopeId={review.id} />
            <DraftReviews meeting={review} version={rev.version} />
          </div>)}
        </details>}
      </>}
    </Modal>
    <Modal open={deleting} closeLabel="关闭" title="删除会议" className="fc-dialog" onClose={() => { if (!action.busy) setDeleting(false) }}
      description="永久删除这场讨论和草稿，已移交的任务及原对话保留。"
      footer={<><Button variant="outline" disabled={action.busy} onClick={() => setDeleting(false)}>取消</Button>
        <Button variant="primary" disabled={action.busy || reviewingConclusion} onClick={() => void act('delete')}>{action.busy ? '正在删除…' : '确认删除'}</Button></>}>
      {action.error && <Message error>{action.error}</Message>}
    </Modal>
  </>
}
