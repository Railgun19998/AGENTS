/** Read-only revision inspector, also used inside the full work plan. */
import { useEffect, useState } from 'react'
import type { ClusterApi } from '../app/cluster-http.ts'
import { roleName } from '../cluster/configuration-model.ts'
import { acceptanceText, resumptionLabel, type TaskGroupDetail } from '../cluster/model.ts'
import { approvalDetail, PlanChanges, PlanOverview, PlanReview, Scope } from './task-approvals.tsx'
import { usePanel } from './provider.tsx'
import { Message } from './cluster-actions.tsx'
import { Icon } from './controls.tsx'

type Snapshot = ClusterApi['GET task-groups/:id/plans/:plan']['response']
type Version = ClusterApi['GET task-groups/:id/plans']['response']['items'][number]
const status = { passed: '通过', pending: '待验证', failed: '未通过', not_applicable: '不适用' }
const reports: Record<string, string> = { failed: '执行失败', blocked: '受阻', ready: '已提交', waiting: '等待输入',
  running: '执行中', ended: '已结束', pending: '排队中', completed: '已完成', stopped: '已停止', cancelled: '已取消' }
const time = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false })

function Attempts({ ticket }: { ticket: Snapshot['tickets'][number] }) {
  return <section className="fc-history-ticket">
    <p>步骤 {ticket.step_id}{ticket.supplement && '（补验）'} · 工单 {ticket.id} · {ticket.ticket_revision ? '创建于 v' + ticket.ticket_revision : '创建版本未知'}{ticket.inherited && '（本版沿用）'} · {ticket.outcome ? reports[ticket.outcome] ?? ticket.outcome : '未结束'}</p>
    {ticket.attempts.map((attempt, i) => <details key={attempt.id}>
      <summary>第 {i + 1} 次{attempt.rework ? '返工' : '执行'} · {reports[attempt.result ?? attempt.state] ?? attempt.result ?? attempt.state} · {time(attempt.created_at)}</summary>
      <p>尝试 {attempt.id}{attempt.ended_at && ' · 结束于 ' + time(attempt.ended_at)}</p>
      <p>{attempt.execution_revision ? '执行于 v' + attempt.execution_revision : '执行版本未知'}{attempt.plan_id && ' · 计划 ' + attempt.plan_id}</p>
      {attempt.resume_source && <p>续接来源尝试 {attempt.resume_source}</p>}
      {attempt.native?.switched && <p>新会话返工 · 原生会话无法恢复 · {time(attempt.native.switched.at)} · {attempt.native.switched.from} → {attempt.native.thread_id}</p>}
      {attempt.native && <p>{attempt.native.runtime} · {attempt.native.state} · {resumptionLabel(attempt.native.resumption) || '无续接回执'}
        {attempt.native.thread_id && ' · 会话 ' + attempt.native.thread_id}{attempt.native.turn_id && ' · 回合 ' + attempt.native.turn_id}</p>}
      {attempt.report && <p className="fc-preserve">{attempt.report}</p>}
      {attempt.inputs?.map(f => <p key={f.artifact_id}>验收输入 {f.artifact_id} · v{f.revision} · {f.sha256}</p>)}
      {attempt.artifacts?.map(f => <p key={f.id}>成果 {f.name} · v{f.revision} · {f.id} · {f.sha256}{f.replaces && ' · 替代 ' + f.replaces}</p>)}
      {attempt.checks?.map(c => <p key={c.id}>检查 {c.artifact_id} · {status[c.status]} · {c.evidence}{c.review_reason && ' · 待核实 ' + c.review_reason}{c.resolution && ' · 复验说明 ' + c.resolution}</p>)}
      {attempt.scenarios?.map(s => <p key={s.id}>场景 {s.item_id} · {status[s.status]} · 复现 {s.reproduce} · 预期 {s.expected} · 实际 {s.actual}
        {s.review_reason && ' · 待核实 ' + s.review_reason}{s.resolution && ' · 复验说明 ' + s.resolution}</p>)}
    </details>)}
  </section>
}

function TicketSnapshot({ title, rows }: { title: string; rows: NonNullable<Snapshot['plan']['baseline']> }) {
  return <details><summary>{title} · {rows.length} 项</summary>{rows.map(row =>
    <p key={row.ticket_id}>{row.step_id} · 工单 {row.ticket_id} · {row.attempts} 次尝试 · {row.outcome ? reports[row.outcome] ?? row.outcome : '未结束'}</p>)}</details>
}

function RevisionView({ id, selected, compare, ticket }: { id: string; selected: string; compare?: string; ticket?: string }) {
  const { call } = usePanel()
  const [data, setData] = useState<{ view: Snapshot; prior?: Snapshot }>()
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    const load = (plan: string) => call('GET task-groups/:id/plans/:plan', { id, plan })
    void Promise.all([load(selected), compare ? load(compare) : undefined]).then(([view, prior]) => {
      if (live) setData({ view, prior })
    }, e => { if (live) setError(String(e)) })
    return () => { live = false }
  }, [id, selected, compare, call])
  if (error) return <Message error>{error}</Message>
  if (!data) return <p role="status">正在读取版本…</p>
  const { view, prior } = data, { plan, tickets, approvals, envelope } = view
  if (ticket) {
    const work = tickets.find(w => w.id === ticket)
    return work ? <Attempts ticket={work} /> : <p>此版没有可核实的工单关联。</p>
  }
  return <div className="fc-plan-modal-body">
    <strong>只读计划 v{plan.revision} · {time(plan.created_at)}</strong>
    {prior && <PlanChanges plan={plan} detail={{ plan, envelope, previous_plan: prior.plan, previous_envelope: prior.envelope }} />}
    {plan.changes && prior?.plan.hash !== plan.changes.base_hash && <p>该版修订原因 · {plan.changes.reason}</p>}
    {prior && !plan.changes && <p>仅对比各版条目。旧版同编号的步骤不一定是同一项工作。</p>}
    <PlanOverview detail={{ plan, envelope }} />
    {envelope && <details><summary>当时的执行范围与成员</summary><Scope detail={{ plan, envelope }} /></details>}
    {approvals.map(a => <span key={a.id}>{a.stage === 'plan' ? '计划' : '执行范围'} · {a.decision === 'approve' ? '批准' : '拒绝'} · {time(a.at)}</span>)}
    {view.manifests.map(m => <details key={m.id}>
      <summary>该版交付清单 · {m.completed_at || m.confirmed_at ? '已交付' : '未完成交付'}</summary>
      <p>成果 {m.artifact_ids.join('、')} · 检查 {m.check_ids.join('、') || '未记录'}</p>
      <p>清单指纹 {m.hash}</p>
    </details>)}
    {plan.baseline ? <TicketSnapshot title="提出修订时的旧版工单" rows={plan.baseline} />
      : <p>未保存当时的进度快照。下列工单显示后续结果，不推断跨版完成关系。</p>}
    {view.activated && <TicketSnapshot title={'修订生效时的工单 · ' + time(view.activated.at)} rows={view.activated.tickets} />}
    {!!tickets.length && <strong>本版步骤与关联工单的最新结果</strong>}
    <ol className="fc-plan-modal-steps">{plan.steps.map(step => <li key={step.id}>
      <strong>{step.phase && step.phase + ' · '}{step.id} · {step.title}</strong>
      <span>{step.agent_id ?? roleName(step.role)} · 依赖 {step.depends_on.join('、') || '无'}</span>
      <p className="fc-preserve">{acceptanceText(step)}</p>
      {!!step.input_files?.length && <p>输入 {step.input_files.map(f => f.from_step + ' · ' + f.path).join('、')}</p>}
      {!!step.output_files?.length && <p>输出 {step.output_files.join('、')}</p>}
      {!!step.write_paths?.length && <p>写入 {step.write_paths.join('、')}</p>}
      {!!step.reuse_artifact_ids?.length && <p>复用后重新验证 {step.reuse_artifact_ids.join('、')}</p>}
      {!!step.reference_artifact_ids?.length && <p>仅供参考 {step.reference_artifact_ids.join('、')}</p>}
      {step.references?.map((r, i) => <p key={i}>历史引用 {r.source_task_id} · {r.text}</p>)}
      {tickets.filter(t => !t.supplement && t.step_id === step.id).map(t => <Attempts key={t.id} ticket={t} />)}
    </li>)}</ol>
    {tickets.filter(t => t.supplement || !plan.steps.some(s => s.id === t.step_id)).map(t => <Attempts key={t.id} ticket={t} />)}
    <code>{plan.hash}</code>
  </div>
}

function HistoryExplorer({ id, current }: { id: string; current: string }) {
  const { call } = usePanel()
  const [items, setItems] = useState<Version[]>(), [error, setError] = useState('')
  const [selected, setSelected] = useState(current), [compare, setCompare] = useState('')
  useEffect(() => {
    let live = true
    void call('GET task-groups/:id/plans', { id }).then(index => {
      if (live) setItems(index.items)
    }, e => { if (live) setError(String(e)) })
    return () => { live = false }
  }, [call, id])
  if (error) return <Message error>{error}</Message>
  if (!items) return <p role="status">正在读取版本目录…</p>
  if (!items.length) return <p>没有保存的正式版本。</p>
  const options = items.map(v => <option key={v.id} value={v.id}>v{v.revision} · {v.total} 步
    {v.cancelled ? ' · 已放弃' : v.expired ? ' · 确认已失效' : v.pending ? ' · 待审' : v.decision === 'reject' ? ' · 已拒绝' : v.current ? ' · 当前' : v.decision === 'approve' ? ' · 已批准计划' : ' · 历史记录'}</option>)
  return <>
    <div className="fc-history-controls">
      <label>查看版本<select value={selected} onChange={e => { setSelected(e.target.value); if (compare === e.target.value) setCompare('') }}>{options}</select></label>
      <label>对比基准<select value={compare} onChange={e => setCompare(e.target.value)}><option value="">不对比</option>{options.filter(o => o.key !== selected)}</select></label>
    </div>
    <RevisionView key={selected + ':' + compare} id={id} selected={selected} compare={compare} />
  </>
}

export function PlanHistory({ detail }: { detail: TaskGroupDetail }) {
  const [open, setOpen] = useState(false)
  const view = approvalDetail(detail)
  return <>
    {!!view.previous_plan && view.plan && <details className="fc-plan-modal-extra"><summary>查看本次变更 · v{view.plan.revision}{detail.pending_plan && ' · 待确认'}</summary>
      {detail.pending_plan && view.envelope ? <PlanReview detail={view} /> : <PlanChanges detail={view} plan={view.plan} />}
    </details>}
    <details className="fc-plan-modal-extra fc-plan-history" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>查看修订历史</summary>
      {open && detail.plan && <HistoryExplorer key={detail.task.id + detail.plan.id + detail.pending_plan?.id} id={detail.task.id} current={detail.plan.id} />}
    </details>
  </>
}

export function StepHistory({ detail, ticket }: { detail: TaskGroupDetail; ticket: string }) {
  const [open, setOpen] = useState(false)
  return <details className="fc-plan-modal-report" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><Icon name="history" />执行记录</summary>
    {open && detail.plan && <RevisionView key={detail.plan.id + ticket + detail.task.version} id={detail.task.id} selected={detail.plan.id} ticket={ticket} />}
  </details>
}
