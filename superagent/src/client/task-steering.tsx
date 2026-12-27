/** The master is the stable default; direct worker messages require an explicit, immutable recipient. */
import { applyMeetingMention, findMeetingMention, invitesPlanner, MeetingNavigation } from './meeting-mentions.ts'
import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { usePanel } from './provider.tsx'
import { ApiError, usePoll } from './api.ts'
import { Button, Icon } from './controls.tsx'
import { AgentAvatar } from './agent-avatar.tsx'
import { Message, StopTaskButton } from './cluster-actions.tsx'
import type { SteeringInput, SteeringReceipt, SteeringTarget } from '../cluster/steering.ts'
import type { RequestPlan, TaskMessage, TaskMessageInput } from '../cluster/model.ts'
import { useAttachmentDraft } from './attachments.tsx'
import { attachmentIds, AttachmentImages, imageIndex, messageImages, type ImageFile } from './attachment-images.tsx'
import { WorkflowPermissionBadge } from './workflow-permissions.tsx'
import { MessageStatus, SteeringStatus } from './chat-status.tsx'
import { messageLabels, steeringLabel } from './steering-status.ts'
import type { MessageOutbox } from './message-outbox.ts'
import { taskPollDelay, useTaskLive } from './task-live.tsx'

type Pending = { key: string } & ({ kind: 'plan'; body: RequestPlan } | { kind: 'master'; body: TaskMessageInput & { delivery: 'auto' | 'queue' } } | { kind: 'direct'; body: SteeringInput })
type RecipientOption = {
  id: string; agentId: string; name: string; meta: string; title: string
  available: boolean; ended?: boolean; target?: SteeringTarget
}
function splitTargetLabel(label: string): { name: string; detail: string } {
  const index = label.indexOf(' · ')
  return index < 0 ? { name: label, detail: '' } : { name: label.slice(0, index), detail: label.slice(index + 3) }
}
function RecipientMenu({ value, workers, onChange, disabled, label, menuLabel, prefix, compact = false, masterName = '总控' }: {
  value?: SteeringTarget; workers: SteeringTarget[]; onChange: (next?: SteeringTarget) => void
  disabled: boolean; label: string; menuLabel: string; prefix?: string; compact?: boolean; masterName?: string
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null)
  const currentId = value?.id ?? 'master'
  const live = value ? workers.find(item => item.id === value.id) : undefined
  const ended = !!value && (!live || !live.available)
  const master: RecipientOption = { id: 'master', agentId: 'orchestrator', name: masterName, meta: '统筹协调与任务分配', title: `${masterName} · 统筹协调与任务分配`, available: true }
  const workerOptions: RecipientOption[] = []
  if (value && !live) {
    const { name } = splitTargetLabel(value.label)
    workerOptions.push({ id: value.id, agentId: value.agent_id, name, meta: '轮次已结束', title: value.label + ' · 轮次已结束', available: false, ended: true, target: value })
  }
  for (const item of workers) {
    const { name, detail } = splitTargetLabel(item.label)
    const meta = item.available ? (detail || '运行中 · 可直接引导') : ([detail, item.reason].filter(Boolean).join(' · ') || '当前不可引导')
    workerOptions.push({
      id: item.id, agentId: item.agent_id, name, meta,
      title: item.available ? item.label : item.label + ' · ' + item.reason,
      available: item.available, ended: !item.available, target: item,
    })
  }
  const activeOption = workerOptions.find(item => item.id === currentId) ?? master
  useEffect(() => { if (disabled) setOpen(false) }, [disabled])
  useLayoutEffect(() => {
    const anchor = trigger.current, panel = menu.current
    if (!open || !anchor || !panel) return
    const margin = 12, gap = 8
    const a = anchor.getBoundingClientRect(), b = panel.getBoundingClientRect()
    const above = a.top - gap - b.height >= margin
    panel.style.left = `${Math.max(margin, Math.min(a.left, window.innerWidth - margin - b.width))}px`
    panel.style.top = `${above ? a.top - gap - b.height : Math.min(a.bottom + gap, Math.max(margin, window.innerHeight - margin - b.height))}px`
    panel.dataset.placement = above ? 'top' : 'bottom'
    panel.style.visibility = 'visible'
    const selected = panel.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]:not(:disabled)')
    ;(selected ?? panel.querySelector<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)'))?.focus()
  }, [open, workerOptions.length])
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => {
      const node = event.target as Node | null
      if (!root.current?.contains(node) && !menu.current?.contains(node)) setOpen(false)
    }
    const onResize = () => setOpen(false)
    const onScroll = (event: Event) => {
      if (menu.current?.contains(event.target as Node)) return
      setOpen(false)
    }
    document.addEventListener('pointerdown', outside)
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('pointerdown', outside)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open])
  function close(restoreFocus = true) { setOpen(false); if (restoreFocus) trigger.current?.focus() }
  function handleKeyDown(event: ReactKeyboardEvent) {
    if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); close(); return }
    if (event.key === 'Tab' && open) { close(false); return }
    if (!disabled && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      if (!open) { setOpen(true); return }
      const items = [...(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)') ?? [])]
      if (!items.length) return
      const index = items.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : index < 0 ? (event.key === 'ArrowDown' ? 0 : items.length - 1) : index + (event.key === 'ArrowDown' ? 1 : -1)
      items[(next + items.length) % items.length]?.focus()
    }
  }
  function renderOption(option: RecipientOption) {
    const selected = option.id === currentId
    const itemDisabled = !option.available && !selected
    return <button key={option.id} type="button" role="menuitemradio" className="fc-recipient-option"
      aria-checked={selected} data-value={option.id} data-ended={option.ended || undefined}
      disabled={itemDisabled} tabIndex={-1} title={option.title}
      onClick={() => {
        if (option.id === 'master') onChange(undefined)
        else if (option.available && option.target) onChange(option.target)
        close()
      }}>
      <span className="fc-recipient-option-avatar-wrap">
        <AgentAvatar agentId={option.agentId} name={option.name} className="fc-recipient-option-avatar" />
        {option.id !== 'master' && <span className="fc-recipient-status-dot" data-state={option.available ? 'live' : 'ended'} aria-hidden="true" />}
      </span>
      <span className="fc-recipient-option-body">
        <span className="fc-recipient-option-name">{option.name}</span>
        <small className="fc-recipient-option-meta">{option.meta}</small>
      </span>
      <span className="fc-recipient-option-check" aria-hidden="true">{selected && <Icon name="check" size={14} />}</span>
    </button>
  }
  return <div ref={root} className={compact ? 'fc-recipient-context is-compact' : 'fc-recipient-context'} onKeyDown={handleKeyDown}>
    <button ref={trigger} type="button" className={compact ? 'fc-context-chip fc-recipient-trigger is-compact' : 'fc-context-chip fc-recipient-trigger'}
      aria-label={label} aria-haspopup="menu" aria-expanded={open} value={currentId}
      data-selected={!!value || undefined} data-ended={ended || undefined}
      title={prefix ? `${prefix}：${activeOption.title}` : activeOption.title}
      disabled={disabled} onClick={() => setOpen(current => !current)}>
      {prefix && <span className="fc-recipient-prefix">{prefix}</span>}
      <AgentAvatar agentId={activeOption.agentId} name={activeOption.name} className="fc-recipient-avatar" />
      <span className="fc-recipient-name">{activeOption.name}</span>
      <span className="fc-recipient-chevron" aria-hidden="true"><Icon name="chevron-down" size={12} /></span>
    </button>
    {open && createPortal(<div ref={menu} className="fc-popover fc-recipient-menu" role="menu" aria-label={menuLabel}
      style={{ visibility: 'hidden' }}>
      <div className="fc-recipient-menu-header">{menuLabel}</div>
      <div className="fc-recipient-menu-list">
        {renderOption(master)}
        {!!workerOptions.length && <div className="fc-recipient-menu-divider" role="separator" />}
        {workerOptions.map(renderOption)}
      </div>
    </div>, document.body)}
  </div>
}
export function FollowupMenu({ value, onChange, disabled, compact = false }: { value: 'auto' | 'queue'; onChange: (value: 'auto' | 'queue') => void; disabled: boolean; compact?: boolean }) {
  const label = value === 'auto' ? '自动引导' : '排队'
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
    <button ref={trigger} type="button" className="fc-context-chip fc-followup-control" title={compact ? label : '跟进方式'} aria-label="跟进消息处理方式" aria-haspopup="menu" aria-expanded={open}
      disabled={disabled} onClick={() => setOpen(!open)}><Icon name={value === 'auto' ? 'steer' : 'queue'} /><span>{compact && value === 'auto' ? '引导' : label}</span><Icon name="chevron-down" size={12} /></button>
    {open && <div ref={menu} className="fc-project-menu fc-followup-menu" role="menu" aria-label="选择跟进方式">{(['auto', 'queue'] as const).map(mode =>
      <button key={mode} type="button" role="menuitemradio" aria-checked={mode === value} tabIndex={-1} onClick={() => { onChange(mode); close() }}>
        <Icon name={mode === 'auto' ? 'steer' : 'queue'} /><span>{mode === 'auto' ? '自动引导' : '排队'}</span>{mode === value && <Icon name="check" />}
      </button>)}</div>}
  </div>
}
export function QueuedMessage({ id, message, images, targets, changed, conversation = false, meeting = false, masterName = '总控' }: {
  id: string
  images?: ImageFile[]
  message: Pick<TaskMessage, 'id' | 'text' | 'attachment_ids' | 'reference_attachment_ids' | 'error' | 'steering'> & { state: string; delivery_hint?: 'next_turn'; addressed?: 'default' | 'orchestrator' | 'planner' | 'both'
    recipient?: 'orchestrator' | 'planner'; new_topic?: boolean }
  targets: SteeringTarget[]; changed: () => Promise<unknown>; conversation?: boolean; meeting?: boolean; masterName?: string
}) {
  const { call } = usePanel()
  const fileCount = attachmentIds(message).length
  const [target, setTarget] = useState<SteeringTarget>(), [busy, setBusy] = useState(false), [failure, setFailure] = useState('')
  const pending = useRef<{ key: string; target_id: string }>(), locked = useRef(false)
  const meetingRecipient = meeting
    ? message.addressed === 'planner'
      ? targets.find(item => item.agent_id === 'planner')
      : message.addressed === 'orchestrator'
        ? targets.find(item => item.agent_id === 'orchestrator')
        : targets.find(item => item.available) ?? targets[0]
    : undefined
  const recipient = meeting
    ? meetingRecipient
    : target ? targets.find(item => item.id === target.id) : targets.find(item => item.agent_id === 'orchestrator')
  const reason = meeting && message.new_topic ? '新议题将在本轮之后单独处理。' : recipient?.available ? '' : recipient?.reason || (meeting
    ? (message.addressed === 'planner' ? '规划 Agent 当前没有可引导的活动轮次，将在本轮结束后发言。'
      : message.addressed === 'orchestrator' ? '总控当前没有可引导的活动轮次，将在本轮结束后发言。'
        : '当前发言者没有可引导的活动轮次。')
    : (target ? '该轮次已结束。' : '总控当前没有可引导的活动轮次。'))
  const queuedTarget = message.addressed === 'default' ? message.new_topic ? 'orchestrator' : message.recipient ?? recipient?.agent_id : message.addressed
  const meetingTargetLabel = queuedTarget === 'planner' ? '规划' : queuedTarget === 'both' ? '总控 + 规划' : '总控'
  async function act(kind: 'steer' | 'withdraw') {
    if (locked.current) return
    locked.current = true; setBusy(true); setFailure('')
    try {
      if (kind === 'steer') {
        if (!pending.current) {
          if (!recipient?.available) return
          pending.current = { key: crypto.randomUUID(), target_id: recipient.id }
        }
        const route = meeting ? 'POST meetings/:id/messages/:messageId/steer'
          : conversation ? 'POST conversations/:id/messages/:messageId/steer'
            : 'POST task-groups/:id/messages/:messageId/steer'
        const result = await call(route, {
          id, messageId: message.id, body: { target_id: pending.current.target_id }, idempotency_key: pending.current.key,
        })
        pending.current = undefined
        if (result.steering?.state === 'rejected') setFailure(result.steering.message)
      } else {
        const route = meeting ? 'POST meetings/:id/messages/:messageId/withdraw'
          : conversation ? 'POST conversations/:id/messages/:messageId/withdraw'
            : 'POST task-groups/:id/messages/:messageId/withdraw'
        await call(route, { id, messageId: message.id, body: {}, idempotency_key: crypto.randomUUID() })
      }
      await changed()
    } catch (error) {
      if (error instanceof ApiError && error.status > 0 && error.status < 500) pending.current = undefined
      setFailure(pending.current ? '未确认引导结果，可查询原回执；不会重复投递。' : error instanceof Error ? error.message : '队列操作失败。')
      await changed()
    } finally { locked.current = false; setBusy(false) }
  }
  return <li className="fc-queued-message" aria-label={'排队消息：' + message.text}>
    <div className="fc-queued-message-main"><Icon name="steer" /><p>{message.text}</p><div className="fc-queued-message-actions">
      <Button size="sm" icon={<Icon name="steer" />} disabled={busy || message.state === 'steering' || !pending.current && !!reason}
        title={reason || (recipient?.delivery === 'next_turn' ? '当前原生轮次结束后，发送到同一会话' : recipient?.delivery === 'next_step' ? '由原执行循环在下一步骤接收' : '将这条消息发送给所选 Agent 的当前轮次')} onClick={() => { void act('steer') }}>{pending.current ? '查询回执' : busy || message.state === 'steering' ? messageLabels.steering : '转为引导'}</Button>
      <Button size="sm" icon={<Icon name="trash" />} aria-label="撤回排队消息" title="撤回排队消息" disabled={busy || !!pending.current || message.state !== 'queued'} onClick={() => { void act('withdraw') }} />
    </div></div>
    <AttachmentImages images={images} />
    <div className="fc-queued-recipient">{meeting
      ? <span className="fc-room-queued-target">{message.new_topic && '新议题 · '}目标：{meetingTargetLabel}
        {!reason && message.addressed === 'default' && recipient?.agent_id !== queuedTarget && ' · 转为引导将发给' + (recipient?.agent_id === 'planner' ? '规划' : '总控')}</span>
      : <RecipientMenu compact label="引导接收方" menuLabel="引导目标" value={target} masterName={masterName}
        workers={targets.filter(item => item.agent_id !== 'orchestrator')} disabled={busy || !!pending.current || message.state !== 'queued'}
        onChange={next => { setTarget(next); setFailure('') }} />}{!!fileCount && <span>{fileCount} 个附件</span>}<MessageStatus text={message.state === 'steering' ? messageLabels.steering : messageLabels.queued} active={message.state === 'steering'} className="" /></div>
    {message.steering?.state === 'rejected' && <SteeringStatus receipt={message.steering} />}
    {(failure || message.error) && <Message error>{failure || message.error}</Message>}
  </li>
}
interface TaskMentionCandidate {
  id: string
  agentId: string
  handle: string
  name: string
  meta: string
  status: string
  available: boolean
  target?: SteeringTarget
  keywords: string[]
}

function buildTaskMentions(masterName: string, workers: SteeringTarget[]): TaskMentionCandidate[] {
  const master: TaskMentionCandidate = {
    id: 'master',
    agentId: 'orchestrator',
    handle: masterName,
    name: masterName,
    meta: masterName !== '总控' ? '总控 · 统筹协调与任务分配' : '统筹协调与任务分配',
    status: '默认',
    available: true,
    keywords: [masterName, '总控', 'orchestrator', 'master', 'zk'],
  }
  const nameCounts = new Map<string, number>()
  for (const item of workers) {
    const { name } = splitTargetLabel(item.label)
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1)
  }
  const workerItems: TaskMentionCandidate[] = workers.map(item => {
    const { name, detail } = splitTargetLabel(item.label)
    const handle = (nameCounts.get(name) ?? 0) > 1 && item.step_index ? `${name}#${item.step_index}` : name
    const meta = item.available ? (detail || '运行中 · 可直接引导') : ([detail, item.reason].filter(Boolean).join(' · ') || '当前不可引导')
    return {
      id: item.id,
      agentId: item.agent_id,
      handle,
      name,
      meta,
      status: item.available ? '运行中' : '已结束',
      available: item.available,
      target: item,
      keywords: [handle, name, detail, item.agent_id, item.step_title ?? ''].filter(Boolean),
    }
  })
  return [master, ...workerItems]
}

function escapeMentionToken(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function containsMention(text: string, token: string): boolean {
  return new RegExp(`(?:^|[^A-Za-z0-9_])${escapeMentionToken(token)}(?=$|[\\s，、,。！？!?:：])`).test(text)
}

function removeMention(text: string, token: string): string {
  return text.replace(new RegExp(`(^|[^A-Za-z0-9_])${escapeMentionToken(token)}[ \\t]?`), '$1').trimStart()
}

function stepEnabledMention(items: readonly TaskMentionCandidate[], current: number, delta: 1 | -1): number {
  const total = items.length
  if (!total) return -1
  for (let step = 1; step <= total; step++) {
    const next = (current + delta * step + total * 2) % total
    if (items[next]?.available) return next
  }
  return -1
}

export function GuidanceComposer({ id, changed, outbox, beforeSend, masterName = '总控' }: { id: string; changed?: () => Promise<unknown>; outbox: MessageOutbox; beforeSend?: () => void; masterName?: string }) {
  const { call } = usePanel()
  const detail = useTaskLive(id)
  const { data, error, reload } = usePoll(() => call('GET task-groups/:id/steering', { id }), [id], () => taskPollDelay(detail.data))
  const queue = usePoll(() => call('GET task-groups/:id/messages', { id }), [id], () => taskPollDelay(detail.data))
  const [text, setText] = useState(''), [pinned, setPinned] = useState<{ target: SteeringTarget; token: string }>()
  const [cursor, setCursor] = useState(0), [dismissedStart, setDismissedStart] = useState<number | null>(null), [mentionIndex, setMentionIndex] = useState(0)
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState(''), [status, setStatus] = useState<SteeringReceipt>()
  const nav = useContext(MeetingNavigation)
  const meetingAttempt = useRef<{ signature: string; key: string }>()
  const pending = useRef<Pending>(), locked = useRef(false)
  const composerRef = useRef<HTMLFormElement>(null), input = useRef<HTMLTextAreaElement>(null)
  const mentionListId = useId()
  const retrySend = useRef<(send: Pending, retry: boolean) => void>()
  const attachments = useAttachmentDraft(busy || !!pending.current)
  const queueImages = useMemo(() => imageIndex(detail.data?.attachments), [detail.data?.attachments])
  const workers = useMemo(() => data?.targets.filter(item => item.agent_id !== 'orchestrator') ?? [], [data?.targets])
  const allMentions = useMemo(() => buildTaskMentions(masterName, workers), [masterName, workers])
  const matchedWorker = useMemo(() => {
    if (pinned && (busy || !!pending.current || containsMention(text, pinned.token))) return pinned
    const found = allMentions.find(item => item.target && containsMention(text, `@${item.handle}`))
    return found?.target ? { target: found.target, token: `@${found.handle}` } : undefined
  }, [pinned, busy, text, allMentions])
  const [delivery, setDelivery] = useState<'auto' | 'queue'>('auto')
  const target = matchedWorker?.target
  const current = data?.targets.find(item => item.id === target?.id)
  const mention = useMemo(() => findMeetingMention(text, cursor), [text, cursor])
  const mentionCandidates = useMemo(() => {
    if (!mention) return []
    const needle = mention.query.trim().toLowerCase()
    return needle ? allMentions.filter(item => item.keywords.some(keyword => keyword.toLowerCase().includes(needle))) : allMentions
  }, [allMentions, mention])
  const mentionOpen = !busy && !pending.current && !!mention && dismissedStart !== mention.start && mentionCandidates.length > 0
  const activeMentionIndex = useMemo(() => {
    if (!mentionOpen) return -1
    if (mentionCandidates[mentionIndex]?.available) return mentionIndex
    return mentionCandidates.findIndex(item => item.available)
  }, [mentionOpen, mentionCandidates, mentionIndex])
  useEffect(() => { if (!busy && !pending.current && pinned && !containsMention(text, pinned.token)) setPinned(undefined) }, [busy, pinned, text])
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
  function selectMention(candidate: TaskMentionCandidate) {
    if (!mention || !candidate.available) return
    const applied = applyMeetingMention(text, mention, candidate.handle)
    let nextText = applied.text, nextCursor = applied.cursor
    if (!candidate.target && matchedWorker && containsMention(nextText, matchedWorker.token)) {
      const stripped = removeMention(nextText, matchedWorker.token)
      nextCursor = Math.max(0, nextCursor - (nextText.length - stripped.length))
      nextText = stripped
    }
    setText(nextText)
    setCursor(nextCursor)
    setDismissedStart(null)
    setMentionIndex(0)
    setFailure('')
    setStatus(undefined)
    setPinned(candidate.target ? { target: candidate.target, token: `@${candidate.handle}` } : undefined)
    requestAnimationFrame(() => {
      const el = input.current
      if (!el) return
      el.focus()
      el.setSelectionRange(nextCursor, nextCursor)
    })
  }
  function switchToMaster() {
    if (pending.current) return
    if (matchedWorker) {
      const nextText = removeMention(text, matchedWorker.token)
      setText(nextText)
      setCursor(nextText.length)
    }
    setPinned(undefined)
    setFailure('')
    setStatus(undefined)
    requestAnimationFrame(() => input.current?.focus())
  }
  const task = detail.data?.task, processing = task?.stage === 'planning' && ['queued', 'running'].includes(task.planning?.state ?? '')
  const restarting = task?.stage === 'cancelled'
  const diagnostic = !restarting && (task?.planning?.state === 'failed' || task?.planning?.kind === 'diagnostic')
  const canRetry = task && !processing && diagnostic && !task.planning?.base_hash
  const continueChat = task?.mode === 'agent' && task.planning?.kind === 'chat' && task.stage === 'replied' && !diagnostic
  const available = task && task.stage !== 'cancelling' && (!target || !restarting && current?.available)
  const effectiveText = matchedWorker
    ? removeMention(text, matchedWorker.token).trim()
    : removeMention(removeMention(text, `@${masterName}`), '@总控').trim()
  const hasContent = !!effectiveText || attachments.hasFiles
  useLayoutEffect(() => { if (!busy && !pending.current) input.current?.focus({ preventScroll: true }) }, [busy])
  retrySend.current = (send, retry) => { void submit({ preventDefault() {} } as FormEvent, retry, send) }
  async function submit(event: FormEvent, retry = false, resend?: Pending) {
    event.preventDefault()
    if (!locked.current && resend) pending.current = resend
    if (locked.current || attachments.blocked || !pending.current && (!available || !retry && !hasContent)) return
    if (!pending.current && !target && !retry && task?.project_id && task.mode === 'plan' && nav && invitesPlanner(text)) {
      locked.current = true; setBusy(true); setFailure('')
      try {
        const body = { project_id: task.project_id, conversation_id: id, text, attachment_ids: attachments.ids,
          permission_mode: task.permission_mode, network_access: task.network_access === false ? false : detail.data?.envelope?.network_access ?? task.network_access }
        const signature = JSON.stringify(body)
        if (meetingAttempt.current?.signature !== signature) meetingAttempt.current = { signature, key: crypto.randomUUID() }
        const room = await call('POST meetings', { body, idempotency_key: meetingAttempt.current.key })
        setText(''); setCursor(0); setDismissedStart(null); attachments.clear()
        nav.room(task.project_id, room.id)
      } catch (error) { setFailure(error instanceof Error ? error.message : '未能发起讨论。') }
      finally { locked.current = false; setBusy(false) }
      return
    }
    if (!pending.current) {
      const attachment_ids = attachments.ids.length ? attachments.ids : undefined
      const key = crypto.randomUUID()
      pending.current = matchedWorker && target ? { kind: 'direct', key, body: { target_id: target.id, text: effectiveText ? text.trim() : `${matchedWorker.token} 请结合附件继续当前任务。`, attachment_ids } }
        : restarting && task?.mode === 'agent' || continueChat || retry && canRetry ? { kind: 'plan', key, body: { expected_version: task!.version, feedback: retry ? '' : text.trim() || '请阅读附件。',
          ...(retry ? { intent: 'retry' as const } : {}), attachment_ids } }
          : { kind: 'master', key, body: { delivery, text: text.trim() || '请阅读附件。', attachment_ids } }
    }
    const send = pending.current
    locked.current = true; setBusy(true); setFailure(''); setStatus(undefined)
    const draft = text, sentText = send.kind === 'plan' ? send.body.feedback || '重试原任务' : send.body.text
    const clearDraft = !resend || text.trim() === sentText
    if (clearDraft) { setText(''); setCursor(0); setDismissedStart(null) }
    beforeSend?.()
    outbox.begin(id, send.key, sentText, target?.label.split(' · ')[0] ?? masterName, send.body.attachment_ids?.length ?? 0,
      () => retrySend.current?.(send, retry), target?.agent_id ?? 'orchestrator', messageImages(send.body, imageIndex(attachments.refs)))
    try {
      if (send.kind === 'direct') {
        const receipt = await call('POST task-groups/:id/steering', { id, body: send.body, idempotency_key: send.key })
        outbox.accept(send.key, id, ['steering:' + receipt.id], steeringLabel(receipt), ['queued', 'pending'].includes(receipt.state))
        setStatus(receipt)
        if (receipt.state === 'rejected') { pending.current = undefined; if (clearDraft) { setText(draft); setCursor(draft.length) } setFailure(receipt.message); return }
      } else if (send.kind === 'master') {
        const result = await call('POST task-groups/:id/messages', { id, body: send.body, idempotency_key: send.key })
        outbox.accept(send.key, id, ['message:' + result.id], result.state === 'queued' ? messageLabels.queued : result.state === 'running' ? '总控正在处理' : '已发送', result.state === 'running')
      } else {
        const result = await call('POST task-groups/:id/plan-requests', { id, body: send.body, idempotency_key: send.key })
        outbox.accept(send.key, id, result.task.planning ? ['feedback:' + result.task.planning.id + ':0'] : [])
      }
      pending.current = undefined
      if (clearDraft) setPinned(undefined)
      if (JSON.stringify(attachments.ids) === JSON.stringify(send.body.attachment_ids ?? [])) attachments.clear()
      void Promise.all([reload(), detail.reload(), queue.reload(), changed?.()]).catch(() => {})
    } catch (error) {
      if (error instanceof ApiError && error.status > 0 && error.status < 500) pending.current = undefined
      if (clearDraft) { setText(draft); setCursor(draft.length) }
      outbox.fail(send.key)
      setFailure(pending.current ? '未确认投递结果，请查询原消息；不会更换接收方或重复执行。' : error instanceof Error ? error.message : '发送失败。')
    } finally { locked.current = false; setBusy(false) }
  }
  return <div className="fc-command-input fc-task-composer">
    {!!queue.data?.items.length && <ol className="fc-message-queue" aria-label="待发送消息" aria-live="polite">{queue.data.items.map(message => <QueuedMessage key={message.id} id={id} message={message} images={messageImages(message, queueImages)} targets={data?.targets ?? []} masterName={masterName}
      changed={async () => { await Promise.all([queue.reload(), reload(), detail.reload(), changed?.()]) }} />)}</ol>}
    {queue.error && <Message error>{queue.error.message}</Message>}
    <form ref={composerRef} className="fc-composer fc-chat-composer" aria-label="任务消息" onDragOver={attachments.onDragOver} onDrop={attachments.onDrop} onSubmit={event => { void submit(event) }}>
    {mentionOpen && <div id={mentionListId} className="fc-mention-menu" role="listbox" aria-label="可 @ 的接收方">
      <div className="fc-mention-head">
        <span>选择接收方</span>
        <span>↑↓ 选择 · Enter 确认</span>
      </div>
      <div className="fc-mention-list">
        {mentionCandidates.map((item, idx) => {
          const active = idx === activeMentionIndex
          return <button key={item.id} id={`${mentionListId}-${item.id}`} type="button" role="option"
            aria-selected={active} data-value={item.id} data-active={active || undefined}
            className="fc-mention-item" disabled={!item.available}
            onMouseDown={event => event.preventDefault()}
            onMouseEnter={() => { if (item.available) setMentionIndex(idx) }}
            onClick={() => selectMention(item)}>
            <span className="fc-mention-avatar-wrap">
              <AgentAvatar agentId={item.agentId} name={item.name} className="fc-mention-avatar" />
              {item.id !== 'master' && <span className="fc-recipient-status-dot" data-state={item.available ? 'live' : 'ended'} aria-hidden="true" />}
            </span>
            <span className="fc-mention-body">
              <span className="fc-mention-line">
                <strong>@{item.handle}</strong>
                <span className="fc-mention-status">{item.status}</span>
              </span>
              <small>{item.meta}</small>
            </span>
          </button>
        })}
      </div>
    </div>}
    {attachments.picker}
    <textarea ref={input} aria-label={target ? '给子 Agent 的消息' : '给总控的消息'} onPaste={attachments.onPaste} rows={2} maxLength={16000}
      aria-controls={mentionOpen ? mentionListId : undefined}
      aria-activedescendant={mentionOpen && activeMentionIndex >= 0 && mentionCandidates[activeMentionIndex] ? `${mentionListId}-${mentionCandidates[activeMentionIndex]!.id}` : undefined}
      value={text} disabled={busy || !!pending.current}
      onChange={event => { setText(event.target.value); setCursor(event.target.selectionStart ?? event.target.value.length) }}
      onClick={event => setCursor(event.currentTarget.selectionStart ?? event.currentTarget.value.length)}
      onKeyUp={event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) setCursor(event.currentTarget.selectionStart ?? event.currentTarget.value.length) }}
      placeholder={target ? `给${splitTargetLabel(target.label).name}补充要求…` : `给${masterName}发送消息，或 @指定接收方…`} onKeyDown={event => {
        if (mentionOpen && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          if (event.key === 'ArrowDown') { event.preventDefault(); setMentionIndex(stepEnabledMention(mentionCandidates, activeMentionIndex, 1)); return }
          if (event.key === 'ArrowUp') { event.preventDefault(); setMentionIndex(stepEnabledMention(mentionCandidates, activeMentionIndex, -1)); return }
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setDismissedStart(mention!.start); return }
          if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
            event.preventDefault()
            const picked = activeMentionIndex >= 0 ? mentionCandidates[activeMentionIndex] : undefined
            if (picked?.available) selectMention(picked)
            return
          }
        }
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); event.currentTarget.form?.requestSubmit() }
      }} />
    <div className="fc-composer-tools">{attachments.addButton}<WorkflowPermissionBadge mode={task?.permission_mode} /><div className="fc-composer-actions">
      {!target && !continueChat && !(restarting && task?.mode === 'agent') && data?.targets.some(item => item.agent_id === 'orchestrator') &&
        <FollowupMenu value={delivery} onChange={setDelivery} disabled={busy || !!pending.current} />}
      {!target && canRetry && <Button variant="outline" disabled={busy || !!pending.current || attachments.hasFiles} onClick={() => { void submit({ preventDefault() {} } as FormEvent, true) }}>重试原任务</Button>}
      <Button className="fc-composer-send" type="submit" variant="primary" title={target ? '发送给子 Agent' : '发送给总控'} icon={<Icon name="arrow-up" size={18} />}
        disabled={busy || attachments.blocked || !pending.current && (!available || !hasContent)}><span className="fc-sr-only">{busy ? messageLabels.sending : pending.current ? pending.current.kind === 'direct' ? '查询投递结果' : messageLabels.retry : '发送'}</span></Button>
      <StopTaskButton id={id} changed={async () => { await detail.reload(); await changed?.() }} compact />
    </div></div>
    {target && !current?.available && <p className="fc-composer-status" role="status">{current?.reason || '该工作轮次已结束，草稿已保留。'}<Button variant="ghost" disabled={!!pending.current} onClick={switchToMaster}>联系{masterName}</Button></p>}
    {status && <div role="status"><SteeringStatus receipt={data?.receipts?.find(receipt => receipt.id === status.id) ?? status} targets={data?.targets} /></div>}
    {(error || detail.error || failure) && <Message error>{failure || error?.message || detail.error?.message}</Message>}
  </form></div>
}
