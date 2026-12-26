/** The work item remains completed while its original member answers a question. */
import { isApiRuntime, resumptionLabel, RUNTIME_PROFILES, type ClusterEvent, type TaskGroupDetail } from '../cluster/model.ts'
import type { WorkerSessionStatus } from '../cluster/worker-session-status.ts'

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
  if (type === 'native.session.started' || type === 'collaboration.started') return startupLabel(data.session_action) ||
    (data.resumption === 'fresh' || data.resumption === 'confirmed' ? resumptionLabel(data.resumption) : '')
  return ''
}

export function WorkerSession({ detail, ticket, record }: { detail: TaskGroupDetail; ticket: string; record?: boolean }) {
  const session = detail.worker_sessions?.find(row => row.ticket_id === ticket)
  const item = detail.work_items.find(row => row.id === ticket)
  if (!session || !item) return null
  const { state, thread_id, turn_id, switched, resume } = session
  const runtime = RUNTIME_PROFILES.find(p => p.id === item.runtime)?.label ?? item.runtime
  const api = item.runtime && isApiRuntime(item.runtime)
  const startup = switched ? '已切换新会话' : startupLabel(session.session_action) || (resume === 'confirmed' ? results.confirmed : '')
  return <details className="fc-worker-session">
    <summary>
      {record && <strong>{item.title}{item.outcome === 'completed' ? ' · 已完成' : item.reworking ? ' · 返工中' : ''}</strong>}
      <span>会话状态 {states[state]}</span>
      {startup && <span>{startup}</span>}
      <small>{[item.agent_name, runtime, '执行 ' + item.attempts + ' 次', '返工 ' + (session.reworks === null ? '待核实' : session.reworks + ' 次'),
        '成员答疑 ' + session.answers + ' 次'].filter(Boolean).join(' · ')}</small>
    </summary>
    <dl>
      <dt>工单</dt><dd>{ticket}</dd>
      <dt>执行尝试</dt><dd>{session.assignment_id}</dd>
      <dt>{api ? '会话编号' : '原生会话 ID'}</dt><dd>{thread_id ?? '尚无回执'}</dd>
      <dt>{state === 'running' ? '当前回合 ID' : '最近回合 ID'}</dt><dd>{turn_id ?? '尚无回执'}</dd>
      <dt>最近活动</dt><dd>{time(session.last_activity)}</dd>
      <dt>空闲驻留</dt><dd>{api ? '不适用' : session.resident ? '是' : '否'}</dd>
      <dt>接续回执</dt><dd>{resume ? results[resume] : switched ? states.unavailable : '无恢复记录'}</dd>
      {switched && <>
        <dt>切换时间</dt><dd>{time(switched.at)}</dd>
        <dt>切换原因</dt><dd>原生会话无法恢复</dd>
        <dt>原会话 → 新会话</dt><dd>{switched.from} → {switched.to}</dd>
      </>}
    </dl>
  </details>
}
