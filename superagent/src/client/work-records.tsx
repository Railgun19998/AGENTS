/** Group real task events by member identity, keeping shared workflow events separate. */
import { useRef, useState, type ReactNode } from 'react'
import { roleName, type AgentProfile } from '../cluster/configuration-model.ts'
import type { ClusterEvent, TaskGroupDetail } from '../cluster/model.ts'
import { usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import { NativeChildren } from './native-children.tsx'
import { Button, Select } from './controls.tsx'
import { sessionEventLabel, WorkerSession } from './worker-session.tsx'
import { steeringLabel } from './steering-status.ts'

const EVENT_NAMES: Record<string, string> = { 'task.created': '已创建任务', 'task.project_assigned': '已关联项目',
  'file.write_waiting': '写入或独占资源冲突，已排队', 'file.write_acquired': '已取得文件使用责任', 'file.undeclared_observed': '观察到声明范围外的文件变化（未阻断）',
  'delivery.recorded': '已登记成果或验收证据', 'delivery.completed': '已完成交付', 'delivery.rejected': '用户已退回交付',
  'native.child': '原生子运行回执', 'native.session.started': '会话启动回执', 'native.session.turn': '会话回合回执', 'native.revision_session': '修订会话关联',
  'native.rework_switched': '会话切换回执', 'native.recovery': '运行时恢复记录',
  'plan.revised': '已保存计划版本', 'execution.prepared': '已保存执行范围', 'execution.scheduled': '已安排执行',
  'revision.proposed': '主计划修订待确认', 'revision.cancelled': '已放弃本次修订', 'revision.rejected': '已拒绝本次修订',
  'revision.expired': '修订确认已失效，保留原计划',
  'revision.applied': '主计划修订已生效', 'execution.rework': '已安排返工',
  'execution.blocked': '执行等待处理', 'execution.finished': '工作项执行已结束', 'execution.resuming': '正在恢复执行',
  'execution.resume_rejected': '恢复请求被拒绝',
  'execution.item_resume_requested': '已请求接续单个工作项的原会话',
  'turn.steering_target': '已登记引导接收方',
  'approval.approved': '已确认阶段', 'approval.rejected': '已退回修改', 'task.cancelled': '已取消任务并撤销授权',
  'task.cancelling': '正在停止任务', 'planning.queued': '已交给总控', 'planning.started': '总控已开始处理',
  'planning.failed': '总控调用未成功', 'agent.replied': '总控已回复', 'orchestrator.message': '总控已转达工作项说明',
  'self_check.queued': '已提交自检指令', 'self_check.result': '已记录子 Agent 可达性', 'self_check.finished': '已结束全部可达性检查',
  'collaboration.command': '已接收总控任务指令', 'collaboration.started': '已开始执行工作项', 'collaboration.question': '已向总控提问', 'collaboration.reply': '已向总控提交结果',
  'collaboration.peer_question': '向成员提问', 'collaboration.peer_reply': '答复成员', 'collaboration.peer_unavailable': '成员答疑未完成',
  'conversation.queued': '总控已接收留言', 'conversation.running': '总控正在处理留言', 'conversation.replied': '总控已回复留言',
  'conversation.failed': '留言处理失败', 'conversation.unknown': '留言处理结果未知', 'conversation.cancelled': '已停止处理留言' }
const STAGES: Record<string, string> = { plan: '计划确认', execution: '执行确认', delivery: '交付确认' }
const date = (at: string) => new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(at))
const text = (value: unknown) => typeof value === 'string' && value ? value : undefined
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {}
interface Member { key: string; name: string; role?: string; id?: string }

function records(detail: TaskGroupDetail, agents: AgentProfile[]) {
  const known = new Map<string, Member>(), tickets = new Map<string, Member>()
  for (const agent of agents) known.set(agent.id, { key: 'agent:' + agent.id, id: agent.id, name: agent.name, role: agent.role })
  for (const binding of detail.envelope?.bindings ?? []) {
    const agent = binding.configuration.agent
    known.set(agent.id, { key: 'agent:' + agent.id, id: agent.id, name: agent.name, role: agent.role })
  }
  function member(data: Record<string, unknown>): Member | undefined {
    const id = text(data.agent_id)
    if (!id) return
    const saved = known.get(id)
    return { key: 'agent:' + id, id, name: text(data.agent_name) ?? saved?.name ?? text(data.label) ?? id,
      role: text(data.role) ?? saved?.role }
  }
  for (const item of detail.work_items) {
    // Older hosts omit member fields. A role is usable only if the approved
    // snapshot binds it to exactly one distinct member, never from live profiles.
    const candidates = new Map((detail.envelope?.bindings ?? []).filter(binding => binding.configuration.agent.role === item.role)
      .map(binding => [binding.configuration.agent.id, binding.configuration.agent]))
    const owner = member(item) ?? (candidates.size === 1 ? known.get([...candidates.keys()][0]!) : undefined)
    if (owner) tickets.set(item.id, owner)
  }
  // A target/command can identify earlier tool events even when no profile remains.
  for (const event of detail.events) {
    const target = record(event.data.target), source = text(target.agent_id) ? target : event.data
    const owner = member(source), ticket = text(source.ticket_id)
    if (owner) {
      known.set(owner.id!, owner)
      if (ticket) tickets.set(ticket, owner)
    }
  }
  const master = known.get('orchestrator') ?? { key: 'agent:orchestrator', name: '总控', id: 'orchestrator', role: 'orchestrator' }
  const workflow: Member = { key: 'workflow', name: '任务流程' }
  return [...detail.events].sort((a, b) => a.at.localeCompare(b.at) || a.seq - b.seq).map(event => {
    const target = record(event.data.target)
    const owner = record(event.data.control_rejection).host_receipt || event.type === 'collaboration.peer_unavailable' ? workflow
      : /^(planning\.|conversation\.|orchestrator\.)/.test(event.type)
      || ['plan.revised', 'agent.replied', 'self_check.queued', 'self_check.finished'].includes(event.type) ? master
      : member(target) ?? member(event.data) ?? tickets.get(text(event.data.ticket_id) ?? '')
        ?? (event.type === 'self_check.result' && text(event.data.role)
          ? { key: 'role:' + event.data.role, name: roleName(String(event.data.role)) + '（历史角色记录）' }
          : text(event.data.ticket_id) || event.type.startsWith('native.')
            ? { key: 'unknown', name: '未关联 Agent' } : workflow)
    return { event, owner }
  })
}

function EventRow({ event, owner }: { event: ClusterEvent; owner?: Member }) {
  const stage = text(event.data.stage)
  const title = record(event.data.control_rejection).host_receipt ? '宿主已返回操作回执'
    : event.type.startsWith('steering.') ? steeringLabel({ state: event.type.slice('steering.'.length), code: text(event.data.code), late: event.data.late === true })
    : event.type === 'execution.resuming' && event.data.dispatch === false ? '已解除暂停，等待逐项核对'
    : event.type === 'delivery.completed' && event.data.master_decision ? event.data.master_decision === 'deliver_with_issues' ? '总控决定带已知问题交付' : '总控决定正式交付'
    : event.type === 'collaboration.started' ? EVENT_NAMES[event.type] : sessionEventLabel(event) || EVENT_NAMES[event.type]
  return <li data-event-seq={event.seq}><span aria-hidden="true" /><div>
    <strong>{title ?? event.type}{stage ? ` · ${STAGES[stage] ?? stage}` : ''}</strong>
    <p>{owner && `${owner.name} · `}{date(event.at)} · 任务版本 {event.version} · #{event.seq}</p>
    {(event.type.startsWith('revision.') || event.type === 'plan.revised') && typeof event.data.revision === 'number' &&
      <p>计划 v{event.data.revision}{Array.isArray(event.data.inherited) && ' · 沿用 ' + event.data.inherited.length + ' 张工单'}</p>}
    {event.type === 'execution.rework' && <p>第 {String(event.data.round)} 轮
      {Array.isArray(event.data.steps) && ' · 责任步骤 ' + event.data.steps.join('、')}
      {Array.isArray(event.data.artifact_ids) && !!event.data.artifact_ids.length && ' · 涉及成果 ' + event.data.artifact_ids.join('、')}</p>}
    {['file.write_waiting', 'file.undeclared_observed', 'execution.resume_rejected', 'planning.failed'].includes(event.type) && <p>{text(event.data.reason)}</p>}
    {['collaboration.peer_question', 'collaboration.peer_reply'].includes(event.type) && <p className="fc-preserve">
      <bdi className="fc-peer-mention">@{text(event.data.recipient_name) ?? text(event.data.recipient_agent_id)}</bdi> {text(event.data.text)}</p>}
    {event.type === 'collaboration.peer_unavailable' && <p className="fc-preserve">{text(event.data.text)}</p>}
    {event.type === 'collaboration.peer_return_failed' && <p>{text(event.data.reason)}</p>}
    {typeof event.data.queue_ms === 'number' && typeof event.data.answer_ms === 'number' &&
      <p>排队 {(event.data.queue_ms / 1000).toFixed(1)} 秒 · 答疑 {(event.data.answer_ms / 1000).toFixed(1)} 秒</p>}
    {(event.type.startsWith('native.') || event.type.startsWith('steering.')) && <details>
      <summary>{event.type.startsWith('steering.') ? '查看引导原文、接收方和结果' : '查看原生执行记录'}</summary>
      <pre className="fc-preserve">{JSON.stringify(event.data, null, 2)}</pre>
    </details>}
  </div></li>
}

/** Drain the existing event pages, then poll forward without dropping earlier members. */
export function TaskWorkRecords({ detail, agents }: { detail: TaskGroupDetail; agents?: AgentProfile[] }) {
  const { call } = usePanel(), id = detail.task.id
  const create = () => ({ id, events: new Map<number, ClusterEvent>(), after: 0 })
  const ref = useRef(create())
  if (ref.current.id !== id) ref.current = create()
  const feed = ref.current
  for (const event of detail.events) feed.events.set(event.seq, event)
  const history = usePoll(async () => {
    // Bound this refresh to the known task snapshot so a busy runtime cannot
    // keep the initial pagination loop alive indefinitely.
    const through = detail.last_seq
    let more: boolean
    do {
      const page = await call('GET task-groups/:id/activity', { id,
        query: { after_event: feed.after, after_entry: Number.MAX_SAFE_INTEGER } })
      for (const event of page.events) feed.events.set(event.seq, event)
      if (page.has_more && page.next_event <= feed.after) throw new Error('工作记录分页未前进，请重试。')
      feed.after = page.next_event
      more = page.has_more && feed.after < through
    } while (more)
    return { id, events: [...feed.events.values()] }
  }, [id])
  const loading = history.data?.id !== id
  const notice = history.error ? <p role="alert">完整工作记录加载失败，当前显示可能不全：{history.error.message}
    <Button variant="ghost" size="sm" onClick={() => { void history.reload() }}>重试加载工作记录</Button></p>
    : <p role="status">{loading ? '正在加载完整工作记录…' : `已加载 ${feed.events.size} 条工作记录`}</p>
  return <WorkRecords detail={{ ...detail, events: [...feed.events.values()] }} agents={agents} notice={notice} />
}

export function WorkRecords({ detail, agents = [], notice }: { detail: TaskGroupDetail; agents?: AgentProfile[]; notice?: ReactNode }) {
  const [view, setView] = useState('agent')
  const rows = records(detail, agents)
  const groups = new Map<string, { owner: Member; events: ClusterEvent[] }>()
  for (const { event, owner } of rows) {
    let group = groups.get(owner.key)
    if (!group) { group = { owner, events: [] }; groups.set(owner.key, group) }
    group.events.push(event)
  }
  return <section className="fc-card fc-work-records" aria-label="工作记录">
    <div className="fc-section-heading"><h3>工作记录</h3><label className="fc-record-view">查看方式
      <Select ariaLabel="工作记录展示方式" value={view}
        options={[{ value: 'agent', label: '按 Agent 分类' }, { value: 'time', label: '按时间查看' }]}
        onChange={setView} />
    </label></div>
    {notice}
    <NativeChildren events={detail.events} />
    {detail.worker_sessions?.map(session => <WorkerSession key={session.ticket_id} detail={detail} ticket={session.ticket_id} record />)}
    {!rows.length ? <p>暂无工作记录。</p> : view === 'time'
      ? <ol className="fc-timeline">{rows.map(({ event, owner }) => <EventRow key={event.seq} event={event} owner={owner} />)}</ol>
      : <div className="fc-record-groups">{[...groups.values()].map(({ owner, events }) => <details className="fc-record-group" key={owner.key}>
        <summary><strong>{owner.name}</strong><span className="fc-muted">{events.length} 条记录</span>
          {owner.id && <small>{owner.role && `${roleName(owner.role)} · `}{owner.id}</small>}</summary>
        <ol className="fc-timeline">{events.map(event => <EventRow key={event.seq} event={event} />)}</ol>
      </details>)}</div>}
  </section>
}
