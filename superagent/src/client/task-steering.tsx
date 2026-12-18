/** The master is the stable default; direct worker messages require an explicit, immutable recipient. */
import { MeetingNavigation, invitesPlanner } from './meetings.tsx'
import { useContext, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { usePanel } from './provider.tsx'
import { ApiError, usePoll } from './api.ts'
import { Button, Icon } from './controls.tsx'
import { Message, StopTaskButton } from './cluster-actions.tsx'
import type { SteeringInput, SteeringTarget } from '../cluster/steering.ts'
import type { RequestPlan, TaskMessage, TaskMessageInput } from '../cluster/model.ts'
import { useAttachmentDraft } from './attachments.tsx'
import { WorkflowPermissionBadge } from './workflow-permissions.tsx'
import { MessageStatus } from './chat-status.tsx'
import { steeringLabel } from './steering-status.ts'
import type { MessageOutbox } from './message-outbox.ts'
import { taskPollDelay, useTaskLive } from './task-live.tsx'

type Pending = { key: string } & ({ kind: 'plan'; body: RequestPlan } | { kind: 'master'; body: TaskMessageInput } | { kind: 'direct'; body: SteeringInput })
export function QueuedMessage({ id, message, targets, changed, conversation = false }: { id: string; message: Pick<TaskMessage, 'id' | 'text' | 'state' | 'attachment_ids' | 'error'> & { delivery_hint?: 'next_turn' }; targets: SteeringTarget[]; changed: () => Promise<unknown>; conversation?: boolean }) {
  const { call } = usePanel()
  const [target, setTarget] = useState<SteeringTarget>(), [busy, setBusy] = useState(false), [failure, setFailure] = useState('')
  const pending = useRef<{ key: string; target_id: string }>(), locked = useRef(false)
  const recipient = target ? targets.find(item => item.id === target.id) : targets.find(item => item.agent_id === 'orchestrator')
  const reason = recipient?.available ? '' : recipient?.reason || (target ? '该轮次已结束。' : '总控当前没有可引导的活动轮次。')
  async function act(kind: 'steer' | 'withdraw') {
    if (locked.current) return
    locked.current = true; setBusy(true); setFailure('')
    try {
      if (kind === 'steer') {
        if (!pending.current) {
          if (!recipient?.available) return
          pending.current = { key: crypto.randomUUID(), target_id: recipient.id }
        }
        const result = await call(conversation ? 'POST conversations/:id/messages/:messageId/steer' : 'POST task-groups/:id/messages/:messageId/steer', {
          id, messageId: message.id, body: { target_id: pending.current.target_id }, idempotency_key: pending.current.key,
        })
        pending.current = undefined
        if (result.steering?.state === 'rejected') setFailure(result.steering.message)
      } else {
        await call(conversation ? 'POST conversations/:id/messages/:messageId/withdraw' : 'POST task-groups/:id/messages/:messageId/withdraw', { id, messageId: message.id, body: {}, idempotency_key: crypto.randomUUID() })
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
        title={reason || (recipient?.delivery === 'next_turn' ? '当前原生轮次结束后，发送到同一会话' : recipient?.delivery === 'next_step' ? '由原执行循环在下一步骤接收' : '将这条消息发送给所选 Agent 的当前轮次')} onClick={() => { void act('steer') }}>{pending.current ? '查询回执' : busy || message.state === 'steering' ? '引导中…' : '引导'}</Button>
      <Button size="sm" icon={<Icon name="trash" />} aria-label="删除排队消息" title="删除排队消息" disabled={busy || !!pending.current || message.state !== 'queued'} onClick={() => { void act('withdraw') }} />
    </div></div>
    <label className="fc-queued-recipient"><Icon name="user" /><span className="fc-sr-only">引导接收方</span><select aria-label="引导接收方" value={target?.id ?? 'master'} disabled={busy || !!pending.current || message.state !== 'queued'} onChange={event => { setTarget(targets.find(item => item.id === event.target.value)); setFailure('') }}>
      <option value="master">总控</option>
      {target && !targets.some(item => item.id === target.id) && <option value={target.id} title={target.label + ' · 轮次已结束'}>{target.label.split(' · ')[0]}</option>}
      {targets.filter(item => item.agent_id !== 'orchestrator').map(item => <option key={item.id} value={item.id} disabled={!item.available} title={item.available ? item.label : item.label + ' · ' + item.reason}>{item.label.split(' · ')[0]}</option>)}
    </select>{!!message.attachment_ids?.length && <span>{message.attachment_ids.length} 个附件</span>}<MessageStatus text={message.state === 'steering' ? '正在发送引导' : '排队中'} active={message.state === 'steering'} className="" /></label>
    {(failure || message.error) && <Message error>{failure || message.error}</Message>}
  </li>
}
export function GuidanceComposer({ id, changed, outbox, beforeSend }: { id: string; changed?: () => Promise<unknown>; outbox: MessageOutbox; beforeSend?: () => void }) {
  const { call } = usePanel()
  const detail = useTaskLive(id)
  const { data, error, reload } = usePoll(() => call('GET task-groups/:id/steering', { id }), [id], () => taskPollDelay(detail.data))
  const queue = usePoll(() => call('GET task-groups/:id/messages', { id }), [id], () => taskPollDelay(detail.data))
  const [text, setText] = useState(''), [target, setTarget] = useState<SteeringTarget>()
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState(''), [status, setStatus] = useState('')
  const nav = useContext(MeetingNavigation)
  const meetingAttempt = useRef<{ signature: string; key: string }>()
  const pending = useRef<Pending>(), locked = useRef(false), input = useRef<HTMLTextAreaElement>(null)
  const retrySend = useRef<(send: Pending, retry: boolean) => void>()
  const attachments = useAttachmentDraft(busy || !!pending.current)
  const current = data?.targets.find(item => item.id === target?.id)
  const workers = data?.targets.filter(item => item.agent_id !== 'orchestrator') ?? []
  const task = detail.data?.task, processing = task?.stage === 'planning' && ['queued', 'running'].includes(task.planning?.state ?? '')
  const restarting = task?.stage === 'cancelled'
  const diagnostic = !restarting && (task?.planning?.state === 'failed' || task?.planning?.kind === 'diagnostic')
  const canRetry = task && !processing && diagnostic
  const continueChat = task?.mode === 'agent' && task.planning?.kind === 'chat' && task.stage === 'replied' && !diagnostic
  const available = task && task.stage !== 'cancelling' && (!target || !restarting && current?.available)
  useLayoutEffect(() => { if (!busy && !pending.current) input.current?.focus({ preventScroll: true }) }, [busy])
  retrySend.current = (send, retry) => { void submit({ preventDefault() {} } as FormEvent, retry, send) }
  async function submit(event: FormEvent, retry = false, resend?: Pending) {
    event.preventDefault()
    if (!locked.current && resend) pending.current = resend
    if (locked.current || attachments.blocked || !pending.current && (!available || !retry && !text.trim() && !attachments.hasFiles)) return
    if (!pending.current && !target && !retry && task?.project_id && task.mode === 'plan' && nav && invitesPlanner(text)) {
      locked.current = true; setBusy(true); setFailure('')
      try {
        const body = { project_id: task.project_id, conversation_id: id, text, attachment_ids: attachments.ids }
        const signature = JSON.stringify(body)
        if (meetingAttempt.current?.signature !== signature) meetingAttempt.current = { signature, key: crypto.randomUUID() }
        const room = await call('POST meetings', { body, idempotency_key: meetingAttempt.current.key })
        nav.room(task.project_id, room.id)
      } catch (error) { setFailure(error instanceof Error ? error.message : '未能发起讨论。') }
      finally { locked.current = false; setBusy(false) }
      return
    }
    if (!pending.current) {
      const attachment_ids = attachments.ids.length ? attachments.ids : undefined
      const key = crypto.randomUUID()
      pending.current = target ? { kind: 'direct', key, body: { target_id: target.id, text: text || '请结合附件继续当前任务。', attachment_ids } }
        : restarting && task?.mode === 'agent' || continueChat || retry && canRetry ? { kind: 'plan', key, body: { expected_version: task!.version, feedback: retry ? '' : text.trim() || '请阅读附件。',
          ...(retry ? { intent: 'retry' as const } : {}), attachment_ids } }
          : { kind: 'master', key, body: { text: text.trim() || '请阅读附件。', attachment_ids } }
    }
    const send = pending.current
    locked.current = true; setBusy(true); setFailure(''); setStatus('')
    const draft = text, sentText = send.kind === 'plan' ? send.body.feedback || '重试原任务' : send.body.text
    const clearDraft = !resend || text.trim() === sentText
    if (clearDraft) setText(''); beforeSend?.()
    outbox.begin(id, send.key, sentText, target?.label.split(' · ')[0] ?? '总控', send.body.attachment_ids?.length ?? 0,
      () => retrySend.current?.(send, retry))
    try {
      if (send.kind === 'direct') {
        const receipt = await call('POST task-groups/:id/steering', { id, body: send.body, idempotency_key: send.key })
        if (receipt.state === 'rejected') { pending.current = undefined; if (clearDraft) setText(draft); outbox.fail(send.key, receipt.message); setFailure(receipt.message); return }
        outbox.accept(send.key, id, ['steering:' + receipt.id], steeringLabel(receipt), ['queued', 'pending'].includes(receipt.state))
        setStatus(steeringLabel(receipt) + (receipt.state === 'unknown' ? '，未自动重发。' : '。'))
      } else if (send.kind === 'master') {
        const result = await call('POST task-groups/:id/messages', { id, body: send.body, idempotency_key: send.key })
        outbox.accept(send.key, id, ['message:' + result.id], result.state === 'queued' ? '总控已接收 · 排队中' : result.state === 'running' ? '总控正在处理' : '已发送', result.state === 'running')
      } else {
        const result = await call('POST task-groups/:id/plan-requests', { id, body: send.body, idempotency_key: send.key })
        outbox.accept(send.key, id, result.task.planning ? ['feedback:' + result.task.planning.id + ':0'] : [])
      }
      pending.current = undefined
      if (JSON.stringify(attachments.ids) === JSON.stringify(send.body.attachment_ids ?? [])) attachments.clear()
      void Promise.all([reload(), detail.reload(), queue.reload(), changed?.()]).catch(() => {})
    } catch (error) {
      if (error instanceof ApiError && error.status > 0 && error.status < 500) pending.current = undefined
      if (clearDraft) setText(draft); outbox.fail(send.key)
      setFailure(pending.current ? '未确认投递结果，请查询原消息；不会更换接收方或重复执行。' : error instanceof Error ? error.message : '发送失败。')
    } finally { locked.current = false; setBusy(false) }
  }
  return <div className="fc-command-input fc-task-composer">
    {!!queue.data?.items.length && <ol className="fc-message-queue" aria-label="待发送消息" aria-live="polite">{queue.data.items.map(message => <QueuedMessage key={message.id} id={id} message={message} targets={data?.targets ?? []}
      changed={async () => { await Promise.all([queue.reload(), reload(), detail.reload(), changed?.()]) }} />)}</ol>}
    {queue.error && <Message error>{queue.error.message}</Message>}
    <form className="fc-composer fc-chat-composer" aria-label="任务消息" onDragOver={attachments.onDragOver} onDrop={attachments.onDrop} onSubmit={event => { void submit(event) }}>
    <textarea ref={input} aria-label={target ? '给子 Agent 的消息' : '给总控的消息'} onPaste={attachments.onPaste} rows={2} maxLength={16000}
      value={text} disabled={busy || !!pending.current} onChange={event => setText(event.target.value)} placeholder={target ? '给' + target.label + '补充要求…' : '给总控发送消息…'} onKeyDown={event => {
        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); event.currentTarget.form?.requestSubmit() }
      }} />
    {attachments.picker}
    <div className="fc-composer-tools">{attachments.addButton}<label className="fc-recipient">发送给<select aria-label="消息接收方" value={target?.id ?? 'master'} disabled={busy || !!pending.current} onChange={event => {
      setTarget(workers.find(item => item.id === event.target.value)); setFailure(''); setStatus('')
    }}><option value="master">总控</option>
      {target && !workers.some(item => item.id === target.id) && <option value={target.id} title={target.label + ' · 轮次已结束'}>{target.label.split(' · ')[0]}</option>}
      {workers.map(item => <option key={item.id} value={item.id} disabled={!item.available} title={item.available ? item.label : item.label + ' · ' + item.reason}>{item.label.split(' · ')[0]}</option>)}
    </select></label><WorkflowPermissionBadge mode={task?.permission_mode} /><div className="fc-composer-actions">
      {!target && canRetry && <Button variant="outline" disabled={busy || !!pending.current || attachments.hasFiles} onClick={() => { void submit({ preventDefault() {} } as FormEvent, true) }}>重试原任务</Button>}
      <Button className="fc-composer-send" type="submit" variant="primary" title={target ? '发送给子 Agent' : '发送给总控'} icon={<Icon name="arrow-up" size={18} />}
        disabled={busy || attachments.blocked || !pending.current && (!available || !text.trim() && !attachments.hasFiles)}><span className="fc-sr-only">{busy ? '发送中…' : pending.current ? pending.current.kind === 'direct' ? '查询投递结果' : '重试发送' : '发送'}</span></Button>
      <StopTaskButton id={id} changed={async () => { await detail.reload(); await changed?.() }} compact />
    </div></div>
    {target && !current?.available && <p className="fc-composer-status" role="status">{current?.reason || '该工作轮次已结束，草稿已保留。'}<Button variant="ghost" disabled={!!pending.current} onClick={() => setTarget(undefined)}>联系总控</Button></p>}
    {status && <small className="fc-message-status" role="status">{status}</small>}
    {(error || detail.error || failure) && <Message error>{failure || error?.message || detail.error?.message}</Message>}
  </form></div>
}
