/** Local task workspace. All counts, approvals and status come from persistent host records. */
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { usePoll } from './api.ts'
import { usePagePoll, usePageState } from './page-cache.ts'
import { usePanel } from './provider.tsx'
import { Button, Icon, Input, Modal, Select } from './controls.tsx'
import { acceptanceText, resumptionLabel, taskStatus, taskTitle, type ApprovalStage, type TaskGroup, type TaskGroupDetail } from '../cluster/model.ts'
import { currentBlockers, firstLaunchRecheck } from '../cluster/preflight-resume.ts'
import { AcceptanceSummary, hasIndependentReview } from './task-delivery.tsx'
import { roleName } from '../cluster/configuration-model.ts'
import { Message, StopTaskButton, useMutation } from './cluster-actions.tsx'
import { AgentProfilesSection, RuntimeCard, AddLocalRuntime, type AgentProfileData } from './cluster-profiles.tsx'
import { ProjectSkillsSection } from './cluster-skills.tsx'
import { MemoryPanel, ProjectMemoryPanel } from './cluster-memory.tsx'
import { TaskMeetingNotice } from './meetings.tsx'
import { TaskConversation, GroupChatMessages } from './agents.tsx'
import { resolvePlanStepStatus } from './context-drawer.tsx'
import { useMessageOutbox } from './message-outbox.ts'
import STYLES from './fluent.css?raw'
import { ProjectPicker, TaskProject, HistoryReferences } from './task-projects.tsx'
import { approvalDetail, reviewChanged, RevisionStatus, EnvelopeEditor, Scope, ChatApprovals, PlanApprovalButton, PlanOverview, PlanReview, StepArtifacts } from './task-approvals.tsx'
import { PlanHistory } from './plan-history.tsx'
import { messageLabels } from './steering-status.ts'
import { GuidanceComposer } from './task-steering.tsx'
import { TaskAttachmentList, useAttachmentDraft } from './attachments.tsx'
import { PermissionSelect, usePermissionDraft } from './workflow-permissions.tsx'
import { TaskWorkRecords } from './work-records.tsx'
import { WorkerSession } from './worker-session.tsx'
import { TaskLiveProvider, useTaskLive } from './task-live.tsx'
import { ResourceWait, WorkspaceNotice } from './resource-wait.tsx'

export { ROLE_NAMES } from '../cluster/configuration-model.ts'
const date = (at: string) => new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(at))
const actionable = (task: TaskGroup) => !!task.pending_revision || !!task.planning?.base_hash && ['queued', 'running'].includes(task.planning.state)
  || !['completed', 'cancelled', 'self_checked', 'replied'].includes(task.stage)
const STAGE_NAMES: Record<ApprovalStage, string> = { plan: '计划确认', execution: '执行确认', delivery: '交付确认' }
function Status({ task }: { task: TaskGroup }) {
  const label = taskStatus(task)
  return <span className="fc-badge" data-state={task.stage}><span aria-hidden="true" />{label}</span>
}
function DeleteTaskButton({ task, changed }: { task: TaskGroup; changed: () => Promise<unknown> }) {
  const [removing, setRemoving] = useState<TaskGroup>()
  const action = useMutation(changed)
  if (actionable(task) || task.deleted_at) return null
  return <><Button variant="outline" size="sm" aria-label={`删除任务：${task.title}`} disabled={action.busy} onClick={() => setRemoving(task)}>删除</Button>
    <Modal open={!!removing} onClose={() => { if (!action.busy) setRemoving(undefined) }} title="删除任务" closeLabel="关闭" className="fc-dialog"
      footer={<><Button variant="outline" disabled={action.busy} onClick={() => setRemoving(undefined)}>保留任务</Button><Button variant="primary" disabled={action.busy} onClick={() => {
        if (removing) void action.mutate('DELETE task-groups/:id', { id: removing.id, body: { expected_version: removing.version } }).then(result => { if (result) setRemoving(undefined) })
      }}>{action.busy ? '正在删除…' : '确认删除'}</Button></>}>
      <p>删除“{removing?.title}”？删除后将从任务中心及关联对话列表移除，保留历史记录、项目记忆和已生成的文件。</p>
      {action.error && <Message error>{action.error}</Message>}
    </Modal></>
}
function NewTask({ close, changed, created, projectId }: { close: () => void; changed: () => Promise<unknown>; created: (id: string) => void; projectId?: string }) {
  const [goal, setGoal] = useState('')
  const [project, setProject] = useState(projectId ?? '')
  const [planning, setPlanning] = useState(false)
  const action = useMutation(changed)
  const attachments = useAttachmentDraft(action.busy)
  const selectedProject = projectId ?? (planning ? project : undefined)
  const permissions = usePermissionDraft(selectedProject)
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (permissions.blocked || attachments.blocked || planning && !selectedProject) return
    const result = await action.mutate('POST task-groups', { body: { goal: goal.trim() || '请阅读并分析附件。', ...(selectedProject ? { project_id: selectedProject } : {}),
      ...(attachments.ids.length ? { attachment_ids: attachments.ids } : {}), permission_mode: permissions.value, mode: planning ? 'plan' : 'agent' } })
    if (result) { attachments.clear(); close(); created(result.task.id) }
  }
  return <Modal open onClose={() => { if (!action.busy) close() }} title="新任务" closeLabel="关闭" className="fc-dialog"
    description="由总控与你交流。规划与任务讨论默认只读查看项目，可检索公开资料；修改与执行仍需确认。可由总控制定待确认的执行计划。输入“自检”可检查子 Agent 可达性。"
    footer={<><Button variant="outline" disabled={action.busy} onClick={close}>取消</Button><Button variant="primary" type="submit" form="fc-new-task" disabled={action.busy || permissions.blocked || attachments.blocked || !goal.trim() && !attachments.hasFiles}>{action.busy ? '正在提交…' : '提交给总控'}</Button></>}>
    <form id="fc-new-task" className="fc-form" onDragOver={attachments.onDragOver} onDrop={attachments.onDrop} onSubmit={event => { void submit(event) }}>
      {!projectId && planning && <ProjectPicker value={project} onChange={setProject} disabled={action.busy} />}
      {attachments.picker}
      <label>目标与验收要求<textarea autoFocus required={!attachments.hasFiles} onPaste={attachments.onPaste} maxLength={16000} rows={6} value={goal} onChange={event => setGoal(event.target.value)} placeholder="说明目标、成果和限制，或输入“自检”。" /></label>
      <label className="fc-mode-switch"><input type="checkbox" checked={planning} onChange={event => setPlanning(event.target.checked)} />生成执行计划</label>
      <PermissionSelect key={selectedProject} {...permissions} disabled={action.busy || permissions.blocked} />
      {permissions.error && <Message error>{permissions.error}</Message>}
      {action.error && <Message error>{action.error}</Message>}
    </form>
  </Modal>
}
function PlanRequest({ detail, changed }: { detail: TaskGroupDetail; changed: () => Promise<unknown> }) {
  const [feedback, setFeedback] = useState(() => {
    if (detail.resume_check?.ok !== false || detail.resume_check.code !== 'exit_review_required') return ''
    const holds = detail.task.blocked_items
    const eligible = detail.work_items.filter(i => i.exit_status?.revision)
    const step = eligible.length === 1 ? eligible[0]?.step_id :
      holds?.length === 1 && holds[0]?.kind === 'worker' && !detail.work_items.some(i => i.exit_status) ? holds[0].step_id : undefined
    if (!step) return ''
    return '请仅修订工作项 ' + step + '，保留原编号并明确选择新建会话（session=new）。保留其他工作项和已有成果，先核对文件和操作记录，只处理未完成部分，禁止重放结果未知的操作。'
  })
  const action = useMutation(changed)
  const pending = ['queued', 'running'].includes(detail.task.planning?.state ?? '')
  const selfCheck = detail.task.planning?.kind === 'self_check'
  const chat = detail.task.planning?.kind === 'chat'
  const diagnostic = detail.task.stage === 'planning' && (detail.task.planning?.state === 'failed' || detail.task.planning?.kind === 'diagnostic')
  const attachments = useAttachmentDraft(action.busy || pending)
  return <form className="fc-form" onDragOver={attachments.onDragOver} onDrop={attachments.onDrop} onSubmit={event => {
    event.preventDefault(); if (attachments.blocked) return
    void action.mutate('POST task-groups/:id/plan-requests', { id: detail.task.id,
      body: { expected_version: detail.task.version, feedback: feedback || (attachments.hasFiles ? '请继续阅读附件。' : ''),
        ...(diagnostic ? { intent: feedback.trim() || attachments.hasFiles ? 'diagnose' as const : 'retry' as const } : {}),
        ...(attachments.ids.length ? { attachment_ids: attachments.ids } : {}) } }).then(result => { if (result) attachments.clear() })
  }}>
    <h3>{pending ? '总控正在处理指令' : selfCheck ? '自检控制' : diagnostic ? '询问故障原因或重试' : chat ? '继续对话' : '向总控反馈'}</h3>
    <p>{pending ? '结果会自动更新，可在下方输入框引导当前任务或直接终止。' : selfCheck ? '重新自检会创建新的独立会话，逐项更新可达性结果。' : diagnostic ? '输入问题只让总控解释故障；留空后点击“重试原任务”才会重新处理目标。' : chat ? '总控直接回复，保留本次对话上下文。' : '描述需要调整的内容，由总控生成新版本，再由你确认。'}</p>
    {!pending && !selfCheck && <>{attachments.picker}<label>{chat ? '对话消息' : '调整意见'}<textarea onPaste={attachments.onPaste} rows={3} maxLength={16000} value={feedback} onChange={event => setFeedback(event.target.value)} placeholder={chat ? '继续向 Agent 提问…' : '例如：先研究资料，再制作报告，并增加独立验证。'} /></label></>}
    {action.error && <Message error>{action.error}</Message>}
    {!pending && <div className="fc-actions"><Button variant="primary" type="submit" disabled={action.busy || attachments.blocked || (chat && !diagnostic && !feedback.trim() && !attachments.hasFiles)}>{action.busy ? messageLabels.sending : diagnostic ? feedback.trim() || attachments.hasFiles ? '询问总控' : '重试原任务' : selfCheck ? '重新自检' : chat ? '发送消息' : '交给总控调整'}</Button></div>}
  </form>
}
export function TaskDetail({ id, back, showGuidance = true, chatApprovals = false }: { id: string; back: () => void; showGuidance?: boolean; chatApprovals?: boolean }) {
  return <TaskLiveProvider id={id}><TaskDetailContent id={id} back={back} showGuidance={showGuidance} chatApprovals={chatApprovals} /></TaskLiveProvider>
}
function TaskDetailContent({ id, back, showGuidance, chatApprovals }: { id: string; back: () => void; showGuidance: boolean; chatApprovals: boolean }) {
  const outbox = useMessageOutbox()
  const { call } = usePanel()
  const { data, error, reload, restoring } = useTaskLive(id)
  const agents = usePagePoll('profiles', () => call('GET agent-profiles'), [])
  const action = useMutation(reload), [confirm, setConfirm] = useState<ApprovalStage>(), [editing, setEditing] = useState(false)
  const review = useRef<TaskGroupDetail>()
  const opened = useRef<string>()
  useEffect(() => {
    const pending = data?.task.pending_revision
    if (restoring || chatApprovals || confirm || editing || error || !data || data.task.id !== id || !pending ||
        data.pending_plan?.id !== pending.plan_id || !data.pending_envelope || data.pending_envelope.id !== pending.envelope_id) return
    const key = pending.plan_id + ':' + pending.version
    if (opened.current === key) return
    opened.current = key
    review.current = approvalDetail(data)
    setConfirm(pending.stage)
  }, [restoring, chatApprovals, confirm, editing, error, data, id])
  if (!data) return <Message error={!!error}>{error?.message ?? '正在读取任务…'}
    {error && <Button variant="ghost" onClick={back}>返回任务列表</Button>}</Message>
  const { task, plan, envelope, approvals } = data
  const hasAttempts = data.work_items.some(item => item.attempts)
  const showResume = task.stage === 'waiting_input' && (hasAttempts || firstLaunchRecheck(data))
  const reviewExit = data.resume_check?.ok === false &&
    (data.resume_check.code === 'exit_review_required' || data.resume_check.code === 'exit_released')
  const exitHold = task.blocked_items?.some(item => item.kind === 'preflight' && item.diagnostic?.code === 'native_exit_unknown')
  const blockers = currentBlockers(data)
  const historical = blockers?.some((item, i) => item.refreshed && task.blocked_items![i]!.reason === task.blocker)
  const resumeReason = data.resume_check?.ok === false ? data.resume_check.reason : undefined
  const candidate = approvalDetail(data), reviewed = review.current ?? candidate
  const stale = reviewChanged(candidate, reviewed)
  const currentStage = restoring ? undefined : task.pending_revision?.stage ?? (task.stage === 'awaiting_plan_approval' ? 'plan' : task.stage === 'awaiting_execution_approval' ? 'execution' : undefined)
  const canRevise = !task.pending_revision && !['queued', 'running'].includes(task.planning?.state ?? '') &&
    ['awaiting_plan_approval', 'preparing_execution', 'awaiting_execution_approval', 'waiting_input', 'running', 'verifying', 'awaiting_delivery_approval', 'completed', 'cancelled'].includes(task.stage)
  const approved = (stage: ApprovalStage) => approvals.some(item => item.stage === stage && item.decision === 'approve'
    && item.target_hash === (stage === 'plan' ? candidate.plan?.hash : stage === 'execution' ? candidate.envelope?.hash : data.delivery?.manifest?.hash))
  async function decision(value: 'approve' | 'reject', acknowledged_restart?: true) {
    const selected = value === 'approve' ? review.current : candidate
    if (!selected || value === 'approve' && (stale || error)) return
    const stage = selected.task.pending_revision?.stage ?? (selected.task.stage === 'awaiting_plan_approval' ? 'plan' : selected.task.stage === 'awaiting_execution_approval' ? 'execution' : undefined)
    if (!stage) return
    const result = await action.mutate('POST task-groups/:id/approvals', { id, body: { expected_version: selected.task.version,
      stage, target_hash: (stage === 'plan' ? selected.plan!.hash : selected.envelope!.hash), decision: value,
      acknowledged_restart,
      ...(stage === 'plan' && value === 'approve' ? { execution_hash: selected.envelope!.hash } : {}) } })
    if (result) { setConfirm(undefined); setEditing(false) }
  }
  return <div className="fc-detail">
    <Button variant="ghost" icon={<Icon name="chevron-left" />} onClick={back}>返回任务列表</Button>
    <header className="fc-detail-heading"><div><p className="fc-eyebrow">任务详情 · 版本 {task.version}</p><h2>{taskTitle(task)}</h2></div><div className="fc-actions"><Status task={task} /><TaskAttachmentList id={id} toolbar detail={data} /></div></header>
    {!chatApprovals && task.project_id && <TaskMeetingNotice project={task.project_id} task={id} planAt={data.plan?.created_at} running={task.stage === 'running'} />}
    <TaskProject task={task} changed={reload} />
    {!chatApprovals && ['running', 'verifying', 'waiting_input', 'cancelling', 'planning'].includes(task.stage) && <ResourceWait key={'resource:' + id} id={id} />}
    {!chatApprovals && <WorkspaceNotice key={'workspace:' + id} detail={data} reload={reload} stale={!!error || restoring} />}
    {error && <Message error>刷新失败：{error.message}。以下为上次读取的数据。</Message>}
    {action.error && <Message error>{action.error}</Message>}
    {(!task.planning || task.planning.kind === 'plan') && <ol className="fc-stage-track" aria-label="计划与执行确认">{(['plan', 'execution'] as const).map((stage, index) => <li key={stage} data-complete={approved(stage)} aria-current={currentStage === stage ? 'step' : undefined}>
      <span className="fc-stage-number">{approved(stage) ? <Icon name="decision" /> : index + 1}</span><span>{STAGE_NAMES[stage]}<small>{approved(stage) ? '已确认当前版本' : currentStage === stage ? '等待你的确认' : '尚未放行'}</small></span>
    </li>)}</ol>}
    {task.planning?.kind !== 'chat' && <section className="fc-card"><h3>任务目标</h3><p className="fc-preserve">{task.goal}</p></section>}
    {!chatApprovals && <><RevisionStatus detail={data} changed={reload} /><AcceptanceSummary detail={data} /></>}
    {chatApprovals && <section className="fc-card"><TaskConversation key={id} id={id} chatOnly approvals /></section>}
    {task.planning?.kind !== 'chat' && <MemoryPanel key={`memory:${id}`} detail={data} />}
    {task.blocker && !historical && <Message>{task.stage === 'waiting_input' && hasAttempts && !exitHold && !task.blocker.startsWith('总控') ? '任务等待处理，请查看总控说明或提交反馈。' : task.blocker}</Message>}
    {task.planning?.kind === 'self_check' && <section className="fc-card"><h3>子 Agent 可达性自检</h3><p>按本次处理时的 Agent 配置逐项探测独立文本会话。可达只证明本次能响应；业务工具和执行能力仍需独立验收。</p><div className="fc-check-grid">
      {task.planning.checks?.map(check => <div key={check.agent_id ?? check.role} className="fc-check-row" data-status={check.status}><strong>{check.agent_name ?? roleName(check.role)}</strong><span>{check.status === 'reachable' ? '可达' : check.status === 'unreachable' ? '不可达' : '未检查'}</span><p>{check.detail}</p>{check.duration_ms !== undefined && <small>{check.duration_ms} ms · {check.checked_at && date(check.checked_at)}</small>}</div>)}
      {!task.planning.checks?.length && <p>等待总控读取子 Agent 配置…</p>}</div></section>}
    {(task.stage === 'planning' || editing || task.stage === 'self_checked' || task.stage === 'replied') && <section className="fc-card"><PlanRequest key={`${id}:${task.planning?.id ?? 'new'}`} detail={data} changed={async () => { await reload(); setEditing(false) }} /></section>}
    {task.planning?.kind === 'chat' && <details className="fc-card"><summary>任务记忆</summary><MemoryPanel key={id} detail={data} /></details>}
    {plan && task.planning?.kind !== 'self_check' && <details className="fc-card fc-task-plan">
      <summary>正式执行计划 <span className="fc-muted">v{plan.revision}</span></summary>
      <PlanOverview detail={data} />
      <p>{hasIndependentReview(data) ? '本轮已安排独立验收。' : '本轮未安排独立验收。'}</p>
      <div className="fc-section-heading"><p>{plan.generated_by ? (plan.generated_by.role === 'planner' ? '规划 Agent' : '总控') + '定稿' : '历史人工计划，可反馈调整。'}</p>{canRevise && <Button variant="outline" size="sm" disabled={action.busy} onClick={() => setEditing(!editing)}>{editing ? '收起调整意见' : '重规划'}</Button>}</div>
      <PlanHistory detail={data} />
      <ol className="fc-plan">{plan.steps.map(step => <li key={step.id}><div className="fc-role-icon"><Icon name={step.role === 'verifier' ? 'shield' : step.role === 'document_builder' || step.role === 'reporter' ? 'message' : 'session'} /></div><div><strong>{step.title}</strong><p>{roleName(step.role)}{step.agent_id ? ` · ${envelope?.bindings?.find(binding => binding.step_id === step.id)?.configuration.agent.name ?? agents.data?.find(agent => agent.id === step.agent_id)?.name ?? '已移除的成员'}` : ''} · {step.id}{step.depends_on.length ? ` · 依赖 ${step.depends_on.join('、')}` : ' · 无前置依赖'}</p>
        <StepArtifacts delivery={data.delivery} reused={step.reuse_artifact_ids} references={step.reference_artifact_ids} />
        <p className="fc-preserve">验收：{acceptanceText(step)}</p></div></li>)}</ol>
      <HistoryReferences taskId={id} steps={plan.steps} />
      {plan.execution && !envelope && <><h4>总控建议的执行设定</h4><Scope detail={data} /></>}
      <details className="fc-hash"><summary>查看计划版本指纹</summary><code>{plan.hash}</code></details>
    </details>}
    {!chatApprovals && (task.stage === 'preparing_execution' || currentStage && !candidate.envelope) && !editing && <section className="fc-card"><EnvelopeEditor detail={candidate} changed={reload} /></section>}
    {envelope && task.stage !== 'planning' && <section className="fc-card"><h3>执行范围</h3><Scope detail={data} />
      <details className="fc-hash"><summary>查看执行包指纹</summary><code>{envelope.hash}</code></details></section>}
    {!chatApprovals && <ChatApprovals key={id} id={id} taskDetail suspended={!!confirm} />}
    {showResume && reviewExit && <section className="fc-card">
      {resumeReason && !data.work_items.some(item => item.exit_status?.reason === resumeReason) && <p>{resumeReason}</p>}
      {canRevise && !editing && <Button variant="outline" disabled={action.busy} onClick={() => setEditing(true)}>调整受阻工作项</Button>}
    </section>}
    {showResume && !reviewExit && !data.work_items.some(item => item.exit_status) && <section className="fc-card">
      {data.resume_check?.ok === false && <p>上次核对未通过。{data.resume_check.reason}</p>}
      {exitHold && <p>上次派工时无法确认旧任务是否已退出。点击下方按钮会重新核对占用、授权和文件交接，通过后继续原计划。</p>}
      {hasAttempts && <p>恢复沿用原计划和已确认的范围。要求接续原会话的工作项无法恢复时将暂停。仅在允许切换、确认原会话无法加载且已有操作通过安全核查时，才会申请新会话。已撤销的授权不能恢复。</p>}
      <Button variant="outline" disabled={action.busy} onClick={() => { void action.mutate('POST task-groups/:id/resume', { id, body: { expected_version: task.version } }) }}>核对并恢复工作项</Button>
      {action.error && <Message error>{action.error}</Message>}
    </section>}
    {!!data.work_items.length && <section className="fc-card"><h3>工作项执行</h3>{data.work_items.map(item => {
      const requested = item.fresh_requested && !item.resumption
      const state = resolvePlanStepStatus(data, data.participants?.find(p => p.ticket_id === item.id), item).status
      return <div key={item.id}><strong>{item.title} · {roleName(item.role)}</strong>
        <WorkerSession detail={data} ticket={item.id} />
        <p>{(item.runtime || !requested) && (item.runtime ?? '尚未启动') + ' · '}执行尝试 {item.attempts} · {state}{item.resumption && ' · ' + resumptionLabel(item.resumption)}</p>
        {item.file_wait && <p role="status">{item.file_wait}</p>}{item.report && <details><summary>查看内部执行报告</summary><p style={{ whiteSpace: 'pre-wrap' }}>{item.report}</p></details>}</div>
    })}</section>}
    {!chatApprovals && currentStage && candidate.envelope && !editing && <section className="fc-approval-bar"><div><strong>{task.pending_revision ? '主计划修订 v' + candidate.plan?.revision : currentStage === 'plan' ? '计划与执行确认' : STAGE_NAMES[currentStage]} · 任务版本 {task.version}</strong><p>审阅计划、执行范围和 Agent 配置后，一次确认开始执行。范围变更需要重新确认。</p></div>
      <div className="fc-actions"><Button variant="outline" disabled={action.busy} onClick={() => { void decision('reject') }}>{task.pending_revision ? '拒绝本次修订' : '退回修改'}</Button><Button variant="primary" disabled={action.busy || !!error} onClick={() => { review.current = candidate; setConfirm(currentStage) }}>审阅并确认</Button></div></section>}
    <TaskWorkRecords key={`records:${id}`} detail={data} agents={agents.data} />
    {actionable(task) && <div className="fc-task-footer"><span className="fc-muted">工作项 {data.work_items.length} 个 · 执行尝试 {data.work_items.reduce((sum, item) => sum + item.attempts, 0)} 个</span><StopTaskButton id={id} changed={reload} /></div>}
    {!actionable(task) && <div className="fc-task-footer"><DeleteTaskButton task={task} changed={async () => { back() }} /></div>}
    <Modal open={!!confirm} onClose={() => { if (!action.busy) setConfirm(undefined) }} title={`确认${confirm ? STAGE_NAMES[confirm] : ''}`} closeLabel="关闭" className="fc-dialog"
      footer={<><Button variant="outline" disabled={action.busy} onClick={() => setConfirm(undefined)}>返回</Button>
        <PlanApprovalButton plan={reviewed.plan} envelope={reviewed.envelope} busy={action.busy} disabled={!!error || stale} execution={confirm === 'execution'}
          approve={restart => { void decision('approve', restart) }} /></>}>
      <p><strong>{reviewed.task.title}</strong> · 版本 {reviewed.task.version}</p>
      {confirm && stale && <Message error>任务版本已变化，请返回后重新审阅。当前弹窗保留了你打开时的版本。</Message>}
      {confirm && <PlanReview detail={{ ...reviewed, concurrency: stale ? undefined : data.concurrency }} />}
      {action.error && <Message error>{action.error}</Message>}
    </Modal>
    {showGuidance && <>{outbox.entries.length > 0 && <section className="fc-conversation is-chat"><div className="fc-conversation-scroll"><GroupChatMessages id={id} messages={outbox.merge([], id)} /></div></section>}<GuidanceComposer key={id} id={id} outbox={outbox} /></>}
  </div>
}
export function ClusterPage({ initialId, inbox = false, compose, projectId, canCreate = true }: { initialId?: string; inbox?: boolean; compose?: () => void; projectId?: string | null; canCreate?: boolean }) {
  const { call } = usePanel()
  const key = 'tasks:' + JSON.stringify({ projectId, inbox, canCreate, initialId })
  const [id, setId] = usePageState(key, 'selection', initialId)
  const [creating, setCreating] = useState(false)
  const [query, setQuery] = usePageState(key, 'query', ''), [filter, setFilter] = usePageState(key, 'filter', 'all')
  const { data, error, reload } = usePagePoll(key, () => call('GET task-groups', { query: { project_id: projectId ?? undefined, ...(projectId === null ? { unassigned: '1' as const } : {}) } }), [projectId])
  const tasks = data?.items ?? [], pending = tasks.filter(actionable)
  const shown = (inbox ? pending : tasks).filter(task => (filter === 'all' || (filter === 'cancelled' ? task.stage === 'cancelled' : actionable(task)))
    && `${task.title} ${task.goal}`.toLowerCase().includes(query.toLowerCase()))
  if (id) return <><style>{STYLES}</style><div className="fc-workspace"><TaskDetail key={id} id={id} back={() => { setId(undefined); void reload() }} /></div></>
  return <><style>{STYLES}</style><div className="fc-workspace">
    <header className="fc-page-heading"><div><p className="fc-eyebrow">WINDOWS AGENT CLUSTER</p><h2>{inbox ? '待处理事项' : '任务中心'}</h2><p>{inbox ? '从这里查看需要你确认、调整或处理的工作。' : canCreate ? '向总控描述目标，由总控创建任务、分工和计划。' : '查看已删除项目中保留的任务和记忆。'}</p></div>{canCreate && <Button variant="primary" icon={<Icon name="plus" />} onClick={() => compose ? compose() : setCreating(true)}>新任务</Button>}</header>
    {inbox && <div className="fc-overview-stats"><div><span>待处理</span><strong>{data ? pending.length : '—'}</strong></div><div><span>等待阶段确认</span><strong>{data ? tasks.filter(task => task.stage.startsWith('awaiting_')).length : '—'}</strong></div><div><span>等待接入</span><strong>{data ? tasks.filter(task => task.stage === 'waiting_input').length : '—'}</strong></div></div>}
    <div className="fc-section-heading"><h3>{inbox ? '需要你的操作' : '全部任务'}<span className="fc-count">{shown.length}</span></h3><div className="fc-list-tools"><Input type="search" aria-label="搜索任务" placeholder="搜索任务" icon={<Icon name="search" />} value={query} onChange={event => setQuery(event.target.value)} />{!inbox && <Select ariaLabel="任务状态" value={filter} options={[{ value: 'all', label: '全部状态' }, { value: 'active', label: '进行中' }, { value: 'cancelled', label: '已取消' }]} onChange={setFilter} />}</div></div>
    {error && <Message error>{error.message}<Button variant="outline" size="sm" onClick={() => { void reload() }}>重新连接</Button></Message>}
    {!data && !error && <Message>正在读取任务…</Message>}
    {!!shown.length && <ul className="fc-task-list">{shown.map(task => <li key={task.id} className="fc-task-row fc-task-item"><button type="button" className="fc-task-open" onClick={() => setId(task.id)}><span className="fc-task-symbol"><Icon name={task.stage === 'waiting_input' ? 'blocked' : 'review'} size={22} /></span><span className="fc-task-content"><strong>{taskTitle(task)}</strong><span>{task.blocker ?? task.blocked_items?.[0]?.reason ?? task.goal}</span>
      <small>{date(task.updated_at)} · 版本 {task.version} · {task.progress ? <>{task.progress.uncertain ? '整体进度待核对 · 本轮' : '总体'} {task.progress.done} / {task.progress.total}
        {task.progress.phase && <> · 当前阶段 {task.progress.phase.title} {task.progress.phase.done} / {task.progress.phase.total}</>}</> : <>工作项 {task.ticket_ids.length} 个</>}</small>
    </span><span className="fc-task-status"><Status task={task} /><span className="fc-task-link">{task.stage === 'planning' ? '查看总控进度' : task.pending_revision || task.stage.startsWith('awaiting_') ? '审阅确认' : '查看任务'} <Icon name="chevron-right" size={14} /></span></span></button>{canCreate && <DeleteTaskButton task={task} changed={reload} />}</li>)}</ul>}
    {data && !shown.length && <section className="fc-empty"><span className="fc-empty-icon"><Icon name={tasks.length ? 'inbox' : 'plus'} size={28} /></span><h3>{query ? '没有匹配的任务' : tasks.length ? '当前没有待处理任务' : canCreate ? '开始你的第一个协作任务' : '此项目没有任务记录'}</h3><p>{query ? '尝试更换关键词或状态筛选。' : tasks.length ? '新的确认和问题会出现在这里。' : canCreate ? '描述目标，由总控安排团队和计划，在每个阶段明确确认。' : '项目已从工作空间移除。'}</p>{!tasks.length && canCreate && <Button variant="primary" icon={<Icon name="plus" />} onClick={() => compose ? compose() : setCreating(true)}>新任务</Button>}</section>}
    {!inbox && projectId && <ProjectMemoryPanel key={projectId} id={projectId} standalone />}
    {creating && <NewTask close={() => setCreating(false)} changed={reload} created={setId} projectId={projectId ?? undefined} />}
  </div></>
}
export function RuntimeProfilesPage({ asAgents = false, profiles }: { asAgents?: boolean; profiles?: AgentProfileData } = {}) {
  const { call } = usePanel(), { data, error, reload } = usePagePoll('runtime-profiles', () => call('GET runtime-profiles'), [])
  const [section, setSection] = useState<'agents' | 'skills'>('agents')
  return <><style>{STYLES}</style><div className="fc-workspace"><header className="fc-page-heading"><div><p className="fc-eyebrow">{asAgents ? 'AGENTS' : 'RUNTIMES'}</p><h2>{asAgents ? 'Agents' : '运行时'}</h2><p>查看实际接入路径、配置模型并检查连接。</p></div></header>{error && <Message error>{error.message}</Message>}
    {asAgents && <div className="fc-actions fc-agents-sections" aria-label="Agents 设置项"><Button variant={section === 'agents' ? 'primary' : 'outline'} aria-pressed={section === 'agents'} onClick={() => setSection('agents')}>Agent 配置</Button><Button variant={section === 'skills' ? 'primary' : 'outline'} aria-pressed={section === 'skills'} onClick={() => setSection('skills')}>Skill</Button></div>}
    {asAgents && (section === 'skills' ? <ProjectSkillsSection /> : <AgentProfilesSection profiles={profiles} />)}
    {(!asAgents || section === 'agents') && <>{!data && !error && <Message>正在读取能力记录…</Message>}<AddLocalRuntime changed={reload} /><div className="fc-runtime-grid">{data?.map(profile => <RuntimeCard key={profile.id} profile={profile} changed={reload} />)}</div></>}</div></>
}

/** Keep local approvals ahead of the upstream health and history sections on the default home. */
export function ClusterInbox() {
  const { call, navigate } = usePanel(), { data, error } = usePoll(() => call('GET task-groups'), [])
  const pending = data?.items.filter(actionable) ?? []
  return <><style>{STYLES}</style><section className="fc-workspace" aria-label="本地任务待处理">
    <div className="fc-section-heading"><h3>本地任务待处理 <span className="fc-count">{data ? pending.length : '—'}</span></h3><Button variant="outline" onClick={() => navigate({ page: 'cluster' })}>进入任务中心</Button></div>
    {error ? <Message error>{error.message}</Message> : !data ? <Message>正在读取任务…</Message> : !pending.length ? <p>暂无本地任务需要处理。</p> :
      <ul className="fc-task-list">{pending.slice(0, 6).map(task => <li key={task.id}><button type="button" className="fc-task-row" onClick={() => navigate({ page: 'cluster', id: task.id })}><span className="fc-task-content"><strong>{task.title}</strong><span>{task.blocker ?? taskStatus(task)}</span></span><Status task={task} /><Icon name="chevron-right" /></button></li>)}</ul>}
  </section></>
}
