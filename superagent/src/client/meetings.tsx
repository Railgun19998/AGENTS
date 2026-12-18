import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react'
import type { Meeting, MeetingCommand } from '../cluster/meetings.ts'
import { usePanel } from './provider.tsx'
import { usePoll } from './api.ts'
import { Button, Icon, Modal } from './controls.tsx'
import { useMutation, Message } from './cluster-actions.tsx'
import { useAttachmentDraft } from './attachments.tsx'
import { AgentAvatar } from './agent-avatar.tsx'
import { MessageContent } from './message-content.tsx'
import { MessageStatus } from './chat-status.tsx'
import { PermissionSelect, usePermissionDraft } from './workflow-permissions.tsx'

export const MeetingNavigation = createContext<{
  room: (project: string, id?: string, source?: string) => void
  runtime: (project: string, conversation: string) => void
} | undefined>(undefined)
export const invitesPlanner = (text: string) => /^(?:@总控[\s，、,]*)?@规划/.test(text.trim())
const states: Record<Meeting['state'], string> = {
  discussing: '讨论中', paused: '已暂停', waiting: '等待回复', idle: '已回复', ready: '待确认', transferred: '已转执行', ended: '已结束',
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

export function MeetingLinks({ project, conversation, task }: { project: string; conversation: string; task?: string }) {
  const nav = useContext(MeetingNavigation), { call } = usePanel()
  const rooms = usePoll(() => call('GET projects/:id/meetings', { id: project }), [project], 30000)
  const linked = rooms.data?.filter(m => m.conversation_id === conversation || task && m.task_id === task)
  if (!nav || !linked?.length && !task) return null
  return <div className="fc-actions fc-room-links">
    {!!linked?.length && <select aria-label="查看会议记录" value="" onChange={e => nav.room(project, e.target.value)}>
      <option value="" disabled>查看会议记录</option>{linked.map(m => <option key={m.id} value={m.id}>{m.title} · {states[m.state]}</option>)}
    </select>}
    {task && <Button variant="ghost" size="sm" onClick={() => nav.room(project, undefined, conversation)}>重新讨论</Button>}
  </div>
}

export function MeetingsPage({ project, selected, source }: { project: string; selected?: string; source?: string }) {
  const nav = useContext(MeetingNavigation)!, { call } = usePanel()
  const rooms = usePoll(() => call('GET projects/:id/meetings', { id: project }), [project], 5000)
  const [open, setOpen] = useState(true)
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
        <Room key={selected ?? source ?? 'new'} project={project} id={selected} source={source} open={open} toggle={() => setOpen(!open)} reload={rooms.reload} />
      </div>
    </div>
  </div>
}

function Room({ project, id, source, open, toggle, reload }: { project: string; id?: string; source?: string; open: boolean; toggle: () => void; reload: () => Promise<unknown> }) {
  const nav = useContext(MeetingNavigation)!, { call } = usePanel()
  const page = usePoll(async () => id ? call('GET meetings/:id', { id }) : undefined, [id], id ? value => value?.state === 'discussing' ? 1300 : 12000 : null)
  const m = page.data, done = m?.state === 'ended' || m?.state === 'transferred', running = m?.state === 'discussing'
  const [text, setText] = useState(''), [budget, setBudget] = useState(6)
  const [review, setReview] = useState<Meeting & { task_version?: number }>(), [deleting, setDeleting] = useState(false)
  const action = useMutation(async () => { await Promise.all([page.reload(), reload()]) })
  const files = useAttachmentDraft(action.busy), permissions = usePermissionDraft()
  const scroll = useRef<HTMLDivElement>(null), follow = useRef(true)
  useLayoutEffect(() => { if (scroll.current && follow.current) scroll.current.scrollTop = scroll.current.scrollHeight }, [m?.version])
  const blocked = action.busy || !!id && !m || !id && permissions.blocked || files.blocked || !text.trim() && !files.hasFiles
  async function send() {
    if (blocked) return
    const input = { text: text.trim() || '请结合附件讨论。', attachment_ids: files.ids }
    if (!m) {
      const created = await action.mutate('POST meetings', { body: { ...input, project_id: project, conversation_id: source, budget, permission_mode: permissions.value } })
      if (created) nav.room(project, created.id)
    } else {
      follow.current = true
      const result = await action.mutate('POST meetings/:id', { id: m.id, body: { ...input, action: 'send', expected_version: m.version } })
      if (result) { setText(''); files.clear() }
    }
  }
  async function act(kind: Exclude<MeetingCommand['action'], 'send'>) {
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
      {m && !running && <div className="fc-actions">
        <Button variant="ghost" size="sm" className="fc-room-delete-btn" aria-label="删除会议" title="删除会议" disabled={action.busy} icon={<Icon name="trash" size={14} />} onClick={() => setDeleting(true)} />
      </div>}
    </header>
    <div className={'fc-room-scroll' + (!id ? ' is-empty' : '')} ref={scroll} onScroll={e => { const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64 }}>
      {!id && <section className="fc-room-empty">
        <span className="fc-command-mark" aria-hidden="true"><Icon name="team" size={26} /></span>
        <div className="fc-room-empty-body">
          <h2>一起讨论项目方案</h2>
          <p>总控与规划 Agent 各自独立判断并按需协作：默认由总控先回应，需要时再邀请规划 Agent，或输入 @总控 / @规划 / @总控 @规划 指定发言。</p>
          {source && <p className="fc-room-source-note">将带入原对话和任务进度。讨论期间，已有执行仍按原状态进行。</p>}
          <div className="fc-room-participants" aria-label="会议参与角色">
            <span className="fc-room-role-pill">总控 · 评估可行性</span>
            <span className="fc-room-role-pill">规划 Agent · 梳理需求与取舍</span>
          </div>
        </div>
      </section>}
      {!!m?.entries.length && <div className="fc-room-log">{m.entries.map((entry, i) => <article key={i} className={'fc-room-entry is-' + entry.author}>
        {entry.author !== 'user' && <AgentAvatar name={entry.name ?? ''} agentId={entry.author} className="fc-room-avatar" />}
        <div className="fc-room-entry-main">
          <header>
            <strong>{entry.author === 'user' ? '你' : entry.name}</strong>
            {entry.author === 'planner' && <span className="fc-room-role-tag">规划</span>}
            {entry.author === 'orchestrator' && <span className="fc-room-role-tag">总控</span>}
            <time dateTime={entry.at}>{new Date(entry.at).toLocaleTimeString('zh-CN', { hour12: false })}</time>
          </header>
          <div className="fc-room-bubble">
            <MessageContent text={entry.text} scopeId={m.task_id ?? m.conversation_id ?? m.id} />
          </div>
          {entry.files?.length ? <small className="fc-room-entry-files">附件 · {entry.files.join('、')}</small> : null}
          {entry.receipts?.length ? <details className="fc-room-receipts"><summary>调查记录（{entry.receipts.length}）</summary><ul>{entry.receipts.map((item, j) => <li key={j}><span>{item.kind}</span> · <code>{item.tool}</code></li>)}</ul></details> : null}
          {entry.draft && <details className="fc-room-draft"><summary>查看本轮草稿{entry.draft_version ? `（v${entry.draft_version}）` : ''}</summary><MessageContent text={entry.draft} scopeId={m.id} /></details>}
        </div>
      </article>)}</div>}
      {running && <div className="fc-room-status-row" role="status" aria-live="polite"><MessageStatus text={`${m?.speaker === 'planner' ? '规划 Agent' : '总控'} 正在发言`} active /></div>}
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
        {!done && <div className="fc-sender-shell">
          <form className="fc-composer fc-chat-composer" onSubmit={e => { e.preventDefault(); void send() }} onDragOver={files.onDragOver} onDrop={files.onDrop}>
            <textarea rows={2} aria-label="会议发言" disabled={action.busy} value={text} onChange={e => setText(e.target.value)} onPaste={files.onPaste}
              placeholder={running ? '插话引导讨论，或 @你想交流的对象' : '@你想交流的对象'} maxLength={16000}
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send() } }} />
            {files.picker}
            <div className="fc-composer-tools"><div className="fc-composer-actions">
              <Button type="submit" variant="primary" disabled={blocked} aria-label="发送会议消息" className="fc-composer-send" icon={<Icon name="arrow-up" size={18} />}><span className="fc-sr-only">发送</span></Button>
            </div></div>
          </form>
          <div className="fc-composer-context">
            {files.addButton}
            {!id && !source && <PermissionSelect value={permissions.value} onChange={permissions.onChange} disabled={action.busy || permissions.blocked} />}
            {!id && !source && <div className="fc-composer-context-end">
              <label className="fc-context-chip fc-room-budget">
                <span>每轮最多</span>
                <select aria-label="每轮发言上限" value={budget} disabled={action.busy} onChange={e => setBudget(Number(e.target.value))}>{[2, 4, 6, 8, 12].map(n => <option key={n} value={n}>{n}</option>)}</select>
                <span>次发言</span>
              </label>
            </div>}
          </div>
        </div>}
      </div>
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
