/** The work item remains completed while its original member answers a question. */
import { useState } from 'react'
import type { ApiResponse } from '../app/api.ts'
import { independentVerification, isApiRuntime, resumptionLabel, RUNTIME_PROFILES, type ClusterEvent, type TaskGroupDetail } from '../cluster/model.ts'
import type { WorkerSessionStatus } from '../cluster/worker-session-status.ts'
import { Message, useMutation } from './cluster-actions.tsx'
import { Button, Icon } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { useTaskLive } from './task-live.tsx'

const states: Record<WorkerSessionStatus['state'], string> = {
  running: '🟢 执行中', idle: '🟢 空闲驻留', answering: '🟠 答疑中', released: '⚪ 进程已释放',
  restoring: '🔵 正在恢复', failed: '🟡 恢复失败，待核实', unavailable: '🔴 原会话不可用',
  pending: '⚪ 等待回合回执', api: '⚪ 无独立进程', unknown: '⚪ 状态待核实',
}
const results = { confirmed: resumptionLabel('confirmed'), failed: states.failed, unavailable: states.unavailable }
const time = (at: string) => new Date(at).toLocaleString('zh-CN', { hour12: false })

function startupLabel(action: unknown) {
  switch (action) {
    case 'new': return '新建会话'
    case 'continued': return '原会话继续执行'
    case 'restored': return '原会话已恢复'
    case 'switched': return '已切换新会话'
    default: return ''
  }
}

/** A legacy confirmation proves continuity but does not identify which process was used. */
export function sessionEventLabel({ type, data }: ClusterEvent) {
  if (type === 'native.rework_session_unavailable') return '原会话不可用'
  if (type === 'native.session.paused') {
    const cause = data.reason === 'incompatible' ? '原会话不符合当前授权' : data.reason === 'unavailable' ? '原会话不可用' : '未确认接续原会话'
    return cause + ' · 已暂停，等待处理'
  }
  if (type === 'native.session.started' || type === 'collaboration.started') {
    if (data.resumption === 'requested' || data.resumption === 'unconfirmed') return resumptionLabel(data.resumption)
    return startupLabel(data.session_action) || (data.resumption === 'fresh' || data.resumption === 'confirmed' ? resumptionLabel(data.resumption) : '')
  }
  return ''
}

type ItemReview = ApiResponse<'GET task-groups/:id/resume-review/:ticket'>
function ResumeItem({ id, ticket, assignment, version }: { id: string; ticket: string; assignment: string; version: number }) {
  const { call } = usePanel(), { reload } = useTaskLive(id), action = useMutation(reload)
  const [review, setReview] = useState<ItemReview>()
  const [error, setError] = useState(''), [loading, setLoading] = useState(false)
  const [confirmed, setConfirmed] = useState(false), [accepted, setAccepted] = useState(false)
  const stale = review && (review.expected_version !== version || review.assignment_id !== assignment || review.ticket_id !== ticket)
  const busy = loading || action.busy
  async function inspect() {
    setLoading(true); setReview(undefined); setConfirmed(false); setError(''); action.clearError()
    try { setReview(await call('GET task-groups/:id/resume-review/:ticket', { id, ticket })) }
    catch (failure) { setError(failure instanceof Error ? failure.message : '无法核对工作项。') }
    finally { setLoading(false) }
  }
  async function request() {
    if (!review || stale || !confirmed || accepted || busy) return
    await action.mutate('POST task-groups/:id/resume-item', { id, body: {
      expected_version: review.expected_version, ticket_id: ticket, assignment_id: assignment, token: review.token, confirmed: true,
    } }, () => setAccepted(true))
  }
  if (accepted) return <Message>已请求接续此项，原会话是否恢复以新回合回执为准。</Message>
  return <div className="fc-form" style={{ overflowWrap: 'anywhere' }}>
    <div className="fc-actions"><Button variant="outline" size="sm" disabled={busy} onClick={() => { void inspect() }}>
      {loading ? '正在核对…' : review ? '重新核对' : '核对并接续此项'}
    </Button></div>
    {(error || action.error) && <Message error>{error || action.error}</Message>}
    {stale ? <Message error>任务版本或执行尝试已变化，请刷新后重新核对。</Message> : review && <>
      <p>{review.legacy ? '历史回执' : '原执行记录'} · {review.source_id} · 未结操作 {review.pending} 项 · 结果未知 {review.unknown} 项</p>
      {review.files.length ? review.files.map(file => <div key={file.path}>
        <strong>{file.path}</strong>
        <div>原交接 SHA-256 <code>{file.original_sha256}</code></div>
        <div>工作文件 SHA-256 <code>{file.sha256}</code></div>
      </div>) : <p>未发现需要沿用的工作文件版本。</p>}
      <p>只请求接续此项的原会话。请先核对历史操作、文件内容和临时资源，禁止重发未确认操作。</p>
      <label className="fc-mode-switch"><input type="checkbox" checked={confirmed} disabled={busy} onChange={e => setConfirmed(e.target.checked)} /> 我已核对以上内容，可以接续原会话</label>
      <div className="fc-actions"><Button variant="primary" size="sm" disabled={busy || !confirmed} onClick={() => { void request() }}>仅接续此工作项</Button>
        <Button size="sm" disabled={busy} onClick={() => { setReview(undefined); action.clearError() }}>取消</Button></div>
    </>}
  </div>
}

export function WorkerSession({ detail, ticket, record, planStatus }: { detail: TaskGroupDetail; ticket: string; record?: boolean; planStatus?: string }) {
  const session = detail.worker_sessions?.find(row => row.ticket_id === ticket)
  const item = detail.work_items.find(row => row.id === ticket)
  if (!session || !item) return null
  const { state, thread_id, turn_id, switched, resume } = session
  const runtime = RUNTIME_PROFILES.find(p => p.id === item.runtime)?.label ?? item.runtime
  const api = item.runtime && isApiRuntime(item.runtime)
  const startup = switched ? '已切换新会话'
    : item.resumption === 'requested' || item.resumption === 'unconfirmed' ? resumptionLabel(item.resumption)
    : startupLabel(session.session_action) || (resume === 'confirmed' ? results.confirmed : '')
  const stats = ['执行 ' + item.attempts + ' 次', '返工 ' + (session.reworks === null ? '待核实' : session.reworks + ' 次'),
    '成员答疑 ' + session.answers + ' 次' + (session.peer_pending ? ' · 答疑结果待核实' : '')].join(' · ')
  const sameState = state === 'running' && planStatus === '执行中'
  const historical = item.exit_status && item.exit_status.assignment_id === session.assignment_id
  const { task } = detail
  const blocked = !record && !item.exit_status && task.stage === 'waiting_input' && !task.paused && !task.pending_revision &&
    !['queued', 'running'].includes(task.planning?.state ?? '') && !item.supplement && !item.reworking &&
    item.runtime && !api && item.runtime !== 'claude_cli' && !independentVerification(detail.plan?.steps.find(step => step.id === item.step_id)) &&
    !detail.native_requests?.some(r => r.ticket_id === ticket && r.state === 'pending') && !task.pending_inputs?.includes(ticket) &&
    task.blocked_items?.some(b => b.kind === 'worker' && b.ticket_id === ticket && b.assignment_id === session.assignment_id)
  return <><details className="fc-worker-session">
    {planStatus ? <summary>
      <Icon name="session" /><span>会话详情</span>
      <small>{[historical && '历史回执', !sameState && states[state], startup, runtime].filter(Boolean).join(' · ')}
        {(session.reworks !== 0 || session.answers > 0 || session.peer_pending) && <span>{stats}</span>}
      </small>
    </summary> : <summary>
      {record && <strong>{item.title}{item.outcome === 'completed' ? ' · 已完成' : item.reworking ? ' · 返工中' : ''}</strong>}
      <span>{historical && '历史回执 · '}会话状态 {states[state]}</span>
      {startup && <span>{startup}</span>}
      <small>{[item.agent_name, runtime, stats].filter(Boolean).join(' · ')}</small>
    </summary>}
    <dl>
      {planStatus && <>
        <dt>会话状态</dt><dd>{states[state]}</dd>
        {item.agent_name && <><dt>执行成员</dt><dd>{item.agent_name}</dd></>}
        {session.reworks === 0 && session.answers === 0 && <><dt>执行统计</dt><dd>{stats}</dd></>}
      </>}
      {historical && <><dt>当前核查</dt><dd>{item.exit_status!.reason}</dd></>}
      <dt>工单</dt><dd>{ticket}</dd>
      <dt>执行尝试</dt><dd>{session.assignment_id}</dd>
      <dt>{api ? '会话编号' : '原生会话 ID'}</dt><dd>{thread_id ?? '尚无回执'}</dd>
      <dt>{state === 'running' ? '当前回合 ID' : '最近回合 ID'}</dt><dd>{turn_id ?? '尚无回执'}</dd>
      <dt>最近活动</dt><dd>{time(session.last_activity)}</dd>
      <dt>空闲驻留</dt><dd>{api ? '不适用' : session.resident ? '是' : '否'}</dd>
      <dt>接续回执</dt><dd>{resume ? results[resume] : switched ? states.unavailable : '无恢复记录'}</dd>
      {session.peer_pending && <><dt>成员答疑</dt><dd>答疑结果待核实，暂不重发。请在执行记录中按本工单核对答疑、工具操作和文件变化。</dd></>}
      {switched && <>
        <dt>切换时间</dt><dd>{time(switched.at)}</dd>
        <dt>切换原因</dt><dd>原生会话无法恢复</dd>
        <dt>原会话 → 新会话</dt><dd>{switched.from} → {switched.to}</dd>
      </>}
    </dl>
  </details>
    {blocked && <ResumeItem key={session.assignment_id} id={task.id} ticket={ticket} assignment={session.assignment_id} version={task.version} />}
  </>
}
