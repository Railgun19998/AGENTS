/** Right-side Ant Design X Hybrid Context Drawer (Members / Files / Memory), Task Work Plan viewer, and per-task Member Telemetry modal. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { usePanel } from './provider.tsx'
import { NativeChildren } from './native-children.tsx'
import { usePoll } from './api.ts'
import { useMemberUsage } from './member-usage.ts'
import { Button, Icon, Modal } from './controls.tsx'
import { AgentAvatar } from './agent-avatar.tsx'
import { codexSpeedLabel } from './codex-speed.tsx'
import { AcceptanceSummary, currentDeliveryArtifacts, DeliveryResults, hasIndependentReview, stageLabels } from './task-delivery.tsx'
import { ChatToolRecords } from './chat-tools.tsx'
import { AttachmentProgress } from './attachments.tsx'
import { artifactUrl } from './visuals.tsx'
import { Scope, PlanOverview, StepArtifacts } from './task-approvals.tsx'
import { PlanHistory, StepHistory } from './plan-history.tsx'
import { StepAcceptance, StepFiles, type StepFileProps } from './plan-step-details.tsx'
import { WorkerSession } from './worker-session.tsx'
import { HistoryReferences } from './task-projects.tsx'
import { roleName, type AgentProfile } from '../cluster/configuration-model.ts'
import { acceptanceText, resumptionLabel, RUNTIME_PROFILES, taskStatus, taskTitle, writePaths, type HistoryReference, type TaskGroupDetail, type WorkerParticipation } from '../cluster/model.ts'
import type { UsageTelemetry } from '../cluster/token-usage.ts'
import type { AttachmentRef } from '../cluster/attachment-model.ts'
import type { ChatToolEvent } from '../cluster/chat-tools.ts'
import type { VisualArtifact } from '../cluster/visual-model.ts'

const RUNTIME_LABELS: Record<string, string> = Object.fromEntries(RUNTIME_PROFILES.map(item => [item.id, item.label]))
const EFFORT_LABELS: Record<string, string> = { none: '不启用', off: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: '极高' }
const memberRoleLabel = (role: string) => role === 'planner' ? '规划' : roleName(role)

const fmt = (value: number) => value.toLocaleString('zh-CN')
const fmtCompact = (value: number) => value >= 1_000_000 ? `${(value / 1_000_000).toFixed(2)}M` : value >= 10_000 ? `${(value / 1_000).toFixed(1)}K` : fmt(value)

const workerStates = { checking: '自检中', unreachable: '不可达', reachable: '可达', approval: '等待审批', input: '等待补充', running: '执行中', queued: '排队中', paused: '已暂停',
  blocked: '受阻', failed: '执行失败', stopped: '已停止', unknown: '状态未知', completed: '已完成' } as const
const priorities = Object.keys(workerStates) as WorkerParticipation['state'][]
function masterState(task?: TaskGroupDetail['task']) {
  if (!task) return '待命'
  if (task.pending_revision || task.planning?.base_hash && ['queued', 'running', 'failed'].includes(task.planning.state)) return taskStatus(task)
  if (task.paused) return '已暂停'
  if (task.planning?.kind === 'self_check' && task.planning.state === 'running') return '自检中'
  if (task.stage === 'planning') return task.planning?.state === 'failed' ? '调用失败'
    : task.planning?.state === 'queued' ? '排队中' : task.planning?.state === 'running' ? '思考中' : '待命'
  return ({ awaiting_plan_approval: '等待审批', preparing_execution: '准备中', awaiting_execution_approval: '等待审批',
    running: '协调中', waiting_input: '等待处理', verifying: '待总控决定', awaiting_delivery_approval: '等待验收',
    delivering: '交付中', completed: '已完成', cancelling: '停止中', cancelled: '已停止', self_checked: '自检结束', replied: '已回复' })[task.stage]
}
export interface DrawerMember {
  status: string
  id: string
  name: string
  role: string
  runtime: string
  model?: string
  reasoning_effort?: string
  service_tier?: AgentProfile['service_tier']
  version?: number
  enabled: boolean
  workItems: { ticketId: string; index: number; title: string; outcome?: string }[]
}

export function buildDrawerMembers(profiles: AgentProfile[] | undefined, detail?: TaskGroupDetail, extraParticipants?: WorkerParticipation[]): DrawerMember[] {
  const master = profiles?.find(profile => profile.id === 'orchestrator')
  const members: DrawerMember[] = [{ id: 'orchestrator', name: master?.name ?? '总控', role: 'orchestrator',
    runtime: master?.runtime ?? '', model: master?.model, reasoning_effort: master?.reasoning_effort, service_tier: master?.service_tier,
    enabled: master?.enabled ?? true, version: master?.version, workItems: [], status: masterState(detail?.task) }]
  const groups = new Map<string, WorkerParticipation[]>()
  for (const row of detail?.participants ?? extraParticipants ?? []) {
    if (row.agent_id === 'orchestrator') continue
    const items = groups.get(row.agent_id) ?? []
    items.push(row)
    groups.set(row.agent_id, items)
  }
  for (const [id, items] of groups) {
    const current = priorities.map(state => items.find(item => item.state === state)).find(Boolean)!
    const profile = profiles?.find(profile => profile.id === id)
    const binding = detail?.envelope?.bindings?.find(item => item.configuration.agent.id === id)?.configuration
    const agent = binding?.agent ?? profile
    members.push({ id, name: current.agent_name, role: current.role, status: workerStates[current.state],
      runtime: current.runtime ?? agent?.runtime ?? '', model: agent?.model || binding?.runtime.model,
      reasoning_effort: agent?.reasoning_effort, service_tier: agent?.service_tier, version: agent?.version, enabled: profile?.enabled ?? true,
      workItems: items.filter(item => item.ticket_id).map(item => ({ ticketId: item.ticket_id, index: item.index, title: item.title, outcome: workerStates[item.state] })) })
  }
  return members
}

export type PlanStepTone = 'active' | 'done' | 'waiting' | 'error' | 'idle'
export interface DrawerPlanStep extends StepFileProps {
  id: string
  index: number
  title: string
  role: string
  assignee?: string
  acceptance: string
  dependsOn: string[]
  dependsOnLabels: string[]
  reuseArtifactIds?: string[]
  referenceArtifactIds?: string[]
  references?: HistoryReference[]
  status: string
  tone: PlanStepTone
  attempts: number
  resumption?: string
  fileWait?: string
  report?: string
  supplement?: boolean
  ticket?: string
  phase?: string
}

function workerStateTone(state: WorkerParticipation['state']): PlanStepTone {
  if (state === 'completed') return 'done'
  if (state === 'running' || state === 'checking') return 'active'
  if (state === 'approval' || state === 'input' || state === 'blocked' || state === 'queued' || state === 'paused') return 'waiting'
  if (state === 'failed' || state === 'unreachable') return 'error'
  return 'idle'
}

export function resolvePlanStepStatus(detail: TaskGroupDetail, participant?: WorkerParticipation, workItem?: TaskGroupDetail['work_items'][number]): { status: string; tone: PlanStepTone } {
  if (workItem && detail.task.pending_inputs?.includes(workItem.id)) return { status: '待核对新输入', tone: 'waiting' }
  const requested = workItem?.fresh_requested && !workItem.resumption
  if (workItem?.reworking && !detail.task.paused && !workItem.outcome && !['cancelling', 'cancelled'].includes(detail.task.stage)
    && (!participant || ['queued', 'running', 'completed'].includes(participant.state)))
    return { status: '返工中', tone: 'active' }
  if (participant && !(requested && ['queued', 'running', 'unknown'].includes(participant.state)))
    return { status: workerStates[participant.state], tone: workerStateTone(participant.state) }
  if (workItem?.outcome) {
    if (['completed', 'merged', 'closed'].includes(workItem.outcome)) return { status: '已完成', tone: 'done' }
    if (workItem.outcome === 'failed') return { status: '执行失败', tone: 'error' }
    if (['cancelled', 'stopped'].includes(workItem.outcome)) return { status: '已停止', tone: 'idle' }
    return { status: workItem.outcome, tone: 'idle' }
  }
  if (requested) {
    if (['cancelling', 'cancelled'].includes(detail.task.stage)) return { status: '已停止', tone: 'idle' }
    if (workItem.report) return { status: '新会话启动未确认', tone: 'waiting' }
    if (detail.task.paused) return { status: '已暂停', tone: 'waiting' }
    return { status: '已申请新会话，尚无启动回执', tone: 'waiting' }
  }
  if (workItem?.file_wait) return { status: '排队中', tone: 'waiting' }
  if (workItem && workItem.attempts > 0) return detail.task.paused ? { status: '已暂停', tone: 'waiting' } : { status: '执行中', tone: 'active' }
  if (['awaiting_plan_approval', 'preparing_execution', 'awaiting_execution_approval'].includes(detail.task.stage)) return { status: '待确认', tone: 'waiting' }
  if (['cancelling', 'cancelled'].includes(detail.task.stage)) return { status: '已停止', tone: 'idle' }
  return { status: '待执行', tone: 'idle' }
}

export function buildDrawerPlanSteps(detail?: TaskGroupDetail, profiles?: AgentProfile[]): DrawerPlanStep[] {
  const plan = detail?.plan
  if (!detail || !plan) return []
  const idToIndex = new Map(plan.steps.map((step, i) => [step.id, i + 1]))
  const indexed = detail.work_items.some(item => item.step_id !== undefined)
  const readOnly = (detail.envelope ?? plan.execution)?.tools.includes('native-read-only')
  const steps: DrawerPlanStep[] = plan.steps.map((step, i) => {
    const stepIndex = i + 1
    // Legacy live responses are ordered by the host. Never align historical versions by position.
    const matches = detail.work_items.filter(item => !item.supplement && item.step_id === step.id)
    const workItem = indexed ? matches.length === 1 ? matches[0] : undefined : detail.work_items[i]
    const participant = workItem ? detail.participants?.find(item => item.ticket_id === workItem.id) : undefined
    const binding = detail.envelope?.bindings?.find(item => item.step_id === step.id)?.configuration.agent
    const assignee = binding?.name ?? participant?.agent_name ?? workItem?.agent_name
      ?? (step.agent_id ? profiles?.find(profile => profile.id === step.agent_id)?.name : undefined)
    const { status, tone } = resolvePlanStepStatus(detail, participant, workItem)
    return {
      id: step.id,
      phase: step.phase,
      ticket: workItem?.id,
      index: stepIndex,
      title: step.title,
      role: step.role,
      assignee,
      acceptance: acceptanceText(step),
      dependsOn: step.depends_on,
      dependsOnLabels: step.depends_on.map(depId => idToIndex.has(depId) ? `#${idToIndex.get(depId)}` : depId),
      inputFiles: step.input_files,
      outputFiles: step.output_files,
      writePaths: writePaths(step, readOnly),
      reuseArtifactIds: step.reuse_artifact_ids,
      referenceArtifactIds: step.reference_artifact_ids,
      references: step.references,
      status,
      tone,
      attempts: workItem?.attempts ?? 0,
      resumption: resumptionLabel(workItem?.resumption),
      fileWait: workItem?.file_wait,
      report: workItem?.report,
    }
  })
  for (const workItem of indexed ? detail.work_items.filter(item => item.supplement) : detail.work_items.slice(plan.steps.length)) {
    const stepIndex = steps.length + 1
    const participant = detail.participants?.find(item => item.ticket_id === workItem.id)
    const { status, tone } = resolvePlanStepStatus(detail, participant, workItem)
    steps.push({
      id: `supplement:${workItem.id}`,
      ticket: workItem.id,
      index: stepIndex,
      title: workItem.title,
      role: workItem.role,
      assignee: participant?.agent_name ?? workItem.agent_name,
      acceptance: '按原授权独立补验，核对本次指定的成果版本和待验事项。',
      dependsOn: [],
      dependsOnLabels: [],
      status,
      tone,
      attempts: workItem.attempts,
      resumption: resumptionLabel(workItem.resumption),
      fileWait: workItem.file_wait,
      report: workItem.report,
      supplement: true,
    })
  }
  return steps
}

/** Use the live task snapshot. A stale tab or a disconnected host must never keep charging time. */
function ConversationTimer({ time }: { time: TaskGroupDetail['work_time'] }) {
  const seconds = Math.floor((time?.elapsed_ms ?? 0) / 1000)
  const known = time && Number.isFinite(seconds) && seconds >= 0 && (!time.partial || time.elapsed_ms > 0 || time.active)
  const value = known ? [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(part => String(part).padStart(2, '0')).join(':') : '—'
  const hint = !known ? '工作用时记录不完整' : '工作用时仅累计有 Agent 工作的时段，并行只计一次。暂停、受阻和等待时不计时。'
    + (time.partial ? '部分历史记录不完整，仅显示可确认的用时。' : '')
  return <span className="fc-approval-pill fc-plan-timer" role="timer" aria-label={`工作用时 ${value}`} title={hint}>
    <Icon name="clock" size={14} />{value}
  </span>
}

function TaskPlanModal({ open, detail, scopeTitle, steps, focusStepId, onClose }: {
  open: boolean
  detail?: TaskGroupDetail
  scopeTitle?: string
  steps: DrawerPlanStep[]
  focusStepId?: string
  onClose: () => void
}) {
  const listRef = useRef<HTMLOListElement>(null)
  const plan = detail?.plan
  useEffect(() => {
    if (!open || !focusStepId) return
    const items = listRef.current?.querySelectorAll<HTMLElement>('[data-plan-step]')
    const target = items ? [...items].find(item => item.dataset.planStep === focusStepId) : undefined
    target?.scrollIntoView?.({ block: 'nearest' })
  }, [open, focusStepId])

  if (!detail || !plan) return null
  const completedCount = detail.progress?.done ?? steps.filter(step => !step.supplement && step.tone === 'done').length
  const phase = detail.progress?.phase
  const hasVerifier = hasIndependentReview(detail)
  const createdText = plan.created_at ? new Date(plan.created_at).toLocaleString('zh-CN', { hour12: false }) : ''

  return <Modal
    open={open}
    onClose={onClose}
    title={`任务工作计划 · v${plan.revision}`}
    closeLabel="关闭任务工作计划"
    className="fc-dialog fc-task-plan-dialog"
    footer={<Button variant="primary" onClick={onClose}>关闭</Button>}
  >
    <div className="fc-plan-modal-body">
      <div className="fc-plan-modal-hero">
        <div className="fc-plan-modal-hero-title">
          <strong>{scopeTitle || taskTitle(detail.task)}</strong>
          <span className="fc-badge">{taskStatus(detail.task)}</span>
        </div>
        <div className="fc-approval-bar-pills">
          <span className="fc-approval-pill is-primary">计划 v{plan.revision}</span>
          <span className="fc-approval-pill">{detail.progress?.uncertain ? '整体进度待核对 · 本轮' : '进度'} {completedCount} / {plan.steps.length}</span>
          <ConversationTimer time={detail.work_time} />
          <span className={'fc-approval-pill' + (hasVerifier ? ' is-verified' : '')}>{hasVerifier ? '已安排独立验收' : '未安排独立验收'}</span>
          {createdText && <span className="fc-approval-pill">生成于 {createdText}</span>}
        </div>
        {phase && <strong>当前阶段 · {phase.title} · {phase.done} / {phase.total}</strong>}
        <span className="fc-plan-modal-step-meta">工作完成与验收通过分别统计。{detail.delivery?.manifest?.master_decision?.action === 'deliver_with_issues' ? '总控已带已知问题交付。' : detail.delivery?.manifest?.completed_at ? '已完成交付。' : '尚未交付。'}</span>
        <PlanOverview detail={detail} />
      </div>
      <PlanHistory detail={detail} />
      <ol ref={listRef} className="fc-plan-modal-steps" aria-label="工作计划步骤">
        {steps.map(step => <li
          key={plan.id + ':' + step.id}
          data-plan-step={step.id}
          data-work-color={(step.index - 1) % 6}
          data-focused={focusStepId === step.id || undefined}
        >
          <details open={step.tone !== 'done' || focusStepId === step.id || plan.changes?.changed.includes(step.id) || detail.pending_plan?.changes?.changed.includes(step.id)}>
          <summary className="fc-plan-modal-step-head">
            <span className="fc-drawer-plan-index"><i aria-hidden="true" />#{step.index}</span>
            <span className="fc-step-title">{step.phase && <small>{step.phase}</small>}<strong>{step.title}</strong></span>
            <span className="fc-drawer-plan-status" data-tone={step.tone}>{step.status}</span>
          </summary>
          <p className="fc-plan-modal-step-meta fc-step-meta">
            <span>{step.assignee && <><strong>{step.assignee}</strong> · </>}{roleName(step.role)}</span>
            <span>{step.dependsOnLabels.length > 0 ? `依赖 ${step.dependsOnLabels.join('、')}` : '无前置依赖'}</span>
            {(step.attempts > 0 || step.resumption) && <span>{[step.attempts > 0 && `第 ${step.attempts} 次执行`, step.resumption].filter(Boolean).join(' · ')}</span>}
            {step.supplement && <span>补验，不计入总体步骤数</span>}
            {plan.changes && !step.supplement && <span>{plan.changes.changed.includes(step.id) ? '本版调整' :
              plan.changes.preserved.includes(step.id) ? '保留' : '关联下游'}</span>}
            {!step.supplement && <code title="步骤 ID">ID {step.id}</code>}
          </p>
          {detail.delivery?.stages?.filter(s => s.ticket_id === step.ticket).map(s => <p key={s.ticket_id} className="fc-plan-modal-io">
            验收结论 · {stageLabels[s.conclusion]} · {s.reason}{!detail.delivery?.manifest?.master_decision && s.next && ' · ' + s.next}</p>)}
          {detail.task.blocked_items?.filter(h => h.ticket_id === step.ticket).map(h => <p key={h.kind} className="fc-plan-modal-wait">{h.reason} · {h.resume_when}</p>)}
          {detail.delivery?.artifacts.filter(a => a.ticket_id === step.ticket).map(a => <p key={a.id} className="fc-plan-modal-io">
            {a.name} · v{a.revision} · {currentDeliveryArtifacts(detail.delivery).some(f => f.id === a.id) ? '当前成果' : '历史成果'} · {a.id}</p>)}
          <StepAcceptance text={step.acceptance} />
          <StepArtifacts delivery={detail.delivery} reused={step.reuseArtifactIds} references={step.referenceArtifactIds} />
          {step.fileWait && <p className="fc-plan-modal-wait" role="status">文件排队：{step.fileWait}</p>}
          <StepFiles inputFiles={step.inputFiles} outputFiles={step.outputFiles} writePaths={step.writePaths} />
          {step.ticket && <WorkerSession detail={detail} ticket={step.ticket} planStatus={step.status} />}
          {step.report && <details className="fc-plan-modal-report">
            <summary><Icon name="file" />内部执行报告</summary>
            <p className="fc-preserve">{step.report}</p>
          </details>}
          {step.ticket && step.attempts > 0 && <StepHistory detail={detail} ticket={step.ticket} />}
          </details>
        </li>)}
      </ol>

      <HistoryReferences taskId={detail.task.id} steps={plan.steps} />

      {(detail.envelope || plan.execution) && <details className="fc-plan-modal-extra">
        <summary>执行范围与 Agent 绑定</summary>
        <div className="fc-plan-modal-scope"><Scope detail={detail} /></div>
      </details>}

      <details className="fc-hash">
        <summary>查看计划版本指纹</summary>
        <code>{plan.hash}</code>
      </details>
    </div>
  </Modal>
}

function DrawerTaskPlan({ detail, steps, onOpenPlan }: {
  detail: TaskGroupDetail
  steps: DrawerPlanStep[]
  onOpenPlan: (stepId?: string) => void
}) {
  const plan = detail.plan
  const planningActive = detail.task.planning?.kind === 'plan' && ['queued', 'running'].includes(detail.task.planning.state)
  const total = detail.progress?.total ?? plan?.steps.length ?? 0
  const completedCount = detail.progress?.done ?? steps.filter(step => !step.supplement && step.tone === 'done').length
  const progress = total ? Math.round((completedCount / total) * 100) : 0
  const phase = detail.progress?.phase
  const hasVerifier = hasIndependentReview(detail)

  return <section className="fc-drawer-plan" aria-label="任务工作计划">
    <div className="fc-drawer-plan-head">
      <div className="fc-drawer-plan-title">
        <strong>工作计划</strong>
        {plan && <span className="fc-drawer-plan-ver">v{plan.revision}</span>}
      </div>
      {plan && <button type="button" className="fc-drawer-plan-open" onClick={() => onOpenPlan()}>查看完整计划</button>}
    </div>
    {plan ? <>
      {phase && <span className="fc-plan-modal-step-meta">当前阶段 · {phase.title} · {phase.done} / {phase.total}</span>}
      {detail.progress?.uncertain && <span className="fc-plan-modal-step-meta">整体进度待核对</span>}
      {detail.pending_plan && <span className="fc-plan-modal-step-meta">修订 v{detail.pending_plan.revision} 待确认</span>}
      <div className="fc-drawer-plan-summary">
        <span>{detail.progress?.uncertain && '本轮 '}{completedCount} / {total} 已完成</span>
        {hasVerifier && <span className="fc-drawer-plan-tag">独立验收</span>}
      </div>
      <div className="fc-drawer-plan-bar" role="progressbar" aria-label={detail.progress?.uncertain ? '本轮工作完成进度' : '工作计划完成进度'} aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
        <span style={{ width: `${progress}%` }} />
      </div>
      <ol className="fc-drawer-plan-list">
        {steps.map(step => <li key={step.id} data-work-color={(step.index - 1) % 6}>
          <button
            type="button"
            className="fc-drawer-plan-item"
            aria-label={`查看工作计划步骤 #${step.index}：${step.title}`}
            onClick={() => onOpenPlan(step.id)}
          >
            <span className="fc-drawer-plan-item-head">
              <span className="fc-drawer-plan-index"><i aria-hidden="true" />#{step.index}</span>
              <strong title={step.title}>{step.title}</strong>
              <span className="fc-drawer-plan-status" data-tone={step.tone}>{step.status}</span>
            </span>
            <span className="fc-drawer-plan-meta">
              {step.assignee ? `${step.assignee} · ${roleName(step.role)}` : roleName(step.role)}
              {step.dependsOnLabels.length > 0 && ` · 依赖 ${step.dependsOnLabels.join('、')}`}
            </span>
          </button>
        </li>)}
      </ol>
    </> : <p className="fc-drawer-hint" role={planningActive ? 'status' : undefined}>
      {planningActive ? '总控正在制定任务工作计划…' : '当前任务暂未生成工作计划。'}
    </p>}
  </section>
}

interface MemberTelemetryProps {
  scopeId?: string
  scopeTitle?: string
  scopeLabel?: string
  onClose: () => void
}

export function MemberTelemetryModal({ member, open, ...props }: MemberTelemetryProps & { member?: DrawerMember; open: boolean }) {
  if (!open || !member) return null
  return <MemberTelemetry key={JSON.stringify([props.scopeId, member.id])} member={member} {...props} />
}

function MemberTelemetry({ member, scopeId, scopeTitle, scopeLabel = '任务', onClose }: MemberTelemetryProps & { member: DrawerMember }) {
  const { call } = usePanel()
  const [selectedTicketId, setSelectedTicketId] = useState<string>()
  const activeWorkItem = member.workItems.length > 1 ? member.workItems.find(item => item.ticketId === selectedTicketId) : undefined
  const { data: report, loading, error, refresh } = useMemberUsage(call, scopeId, member.id, activeWorkItem?.ticketId)
  const counts = report?.cumulative
  const coverage = report?.breakdown_coverage?.cumulative
  const telemetry = report?.telemetry
  const unreported = report?.providers.reduce((sum, item) => sum + item.unreported_calls, 0) ?? 0
  const providerLabels = report?.providers.map(item => item.label).filter(Boolean) ?? []

  // Cache hit rate computation (never fabricated when runtime does not report cached_input_tokens)
  const cachedTokens = counts?.cached_input_tokens
  const inputTokens = counts?.input_tokens ?? 0
  const cachePartial = coverage?.cached_input_tokens === 'partial' || (cachedTokens !== undefined && unreported > 0)
  const cacheKnown = !cachePartial && coverage?.cached_input_tokens === 'complete'
    && cachedTokens !== undefined && inputTokens > 0 && cachedTokens <= inputTokens
  const cacheRate = cacheKnown ? (cachedTokens / inputTokens) * 100 : undefined

  // Context window telemetry
  const contextWindow = telemetry?.context_window
  const lastContext = telemetry?.last_context_tokens
  const contextPercent = contextWindow && lastContext ? Math.min(100, Math.max(0, (lastContext / contextWindow) * 100)) : undefined

  const resolvedRuntime = telemetry?.runtime || member.runtime
  const runtimeLabel = RUNTIME_LABELS[resolvedRuntime] || (resolvedRuntime.startsWith('local_') ? '本地模型接口' : resolvedRuntime || '未配置')
  const resolvedModel = telemetry?.model || member.model || '运行时默认模型'
  const resolvedEffort = telemetry?.reasoning_effort || member.reasoning_effort

  return <Modal
    open
    onClose={onClose}
    title={`${member.name} · 本次${scopeLabel}用量与模型`}
    closeLabel="关闭成员详情"
    className="fc-dialog fc-member-telemetry-dialog"
    footer={<>
      <Button variant="outline" disabled={loading || !refresh} icon={<Icon name="refresh" size={14} />} onClick={refresh}>{loading ? '刷新中…' : '刷新统计'}</Button>
      <Button variant="primary" onClick={onClose}>关闭</Button>
    </>}
  >
    <div className="fc-telemetry-body">
      <div className="fc-telemetry-hero">
        <AgentAvatar agentId={member.id} name={member.name} />
        <div className="fc-telemetry-hero-meta">
          <div className="fc-telemetry-hero-title">
            <strong>{member.name}</strong>
            <span className="fc-badge">{memberRoleLabel(member.role)}</span>
            {!member.enabled && <span className="fc-badge">已停用</span>}
          </div>
          <small>{scopeTitle ? `当前范围：${scopeTitle}` : scopeId ? `任务/对话 ID：${scopeId}` : '发送首条消息后开始统计'}</small>
          {member.workItems.length > 1 ? <div className="fc-telemetry-tags" role="group" aria-label="按计划工作项切换用量">
            <button
              type="button"
              className={'fc-approval-pill fc-telemetry-filter' + (!activeWorkItem ? ' is-primary' : '')}
              aria-pressed={!activeWorkItem}
              onClick={() => setSelectedTicketId(undefined)}
            >
              全部计划（{member.workItems.length}）
            </button>
            {member.workItems.map(item => {
              const selectedItem = activeWorkItem?.ticketId === item.ticketId
              return <button
                key={item.ticketId}
                type="button"
                className={'fc-approval-pill fc-telemetry-filter' + (selectedItem ? ' is-primary' : '')}
                aria-pressed={selectedItem}
                onClick={() => setSelectedTicketId(item.ticketId)}
              >
                #{item.index} {item.title} · {item.outcome}
              </button>
            })}
          </div> : member.workItems.length === 1 && <div className="fc-telemetry-tags">
            {member.workItems.map(item => <span key={item.ticketId} className="fc-approval-pill is-primary">#{item.index} {item.title} · {item.outcome}</span>)}
          </div>}
        </div>
      </div>

      {error && <p className="fc-info fc-error" role="alert">{error}{report && ' 当前显示上次统计结果。'}</p>}
      {loading && !report && <p className="fc-field-note" role="status">正在读取{activeWorkItem ? `#${activeWorkItem.index}` : `本次${scopeLabel}`}用量…</p>}

      {/* 1. Token 消耗量 */}
      <section className="fc-telemetry-section" aria-label={activeWorkItem ? `#${activeWorkItem.index} Token 消耗` : `本次${scopeLabel} Token 消耗`}>
        <header>
          <h4>{activeWorkItem ? `#${activeWorkItem.index} Token 消耗` : `本次${scopeLabel} Token 消耗`}</h4>
          <span className="fc-muted">{!scopeId ? '待开始' : telemetry ? `共 ${telemetry.calls} 次调用` : '等待统计'}</span>
        </header>
        <div className="fc-telemetry-grid">
          <div className="fc-telemetry-metric">
            <span>总消耗</span>
            <strong>{counts ? fmt(counts.total_tokens) : '—'}</strong>
            <small>{counts && counts.total_tokens >= 10_000 ? fmtCompact(counts.total_tokens) : '输入 + 输出'}</small>
          </div>
          <div className="fc-telemetry-metric">
            <span>输入 Token</span>
            <strong>{counts ? fmt(counts.input_tokens) : '—'}</strong>
            <small>{cachedTokens !== undefined && coverage?.cached_input_tokens === 'complete' && cachedTokens <= inputTokens ? `未缓存 ${fmt(inputTokens - cachedTokens)}` : '含缓存输入'}</small>
          </div>
          <div className="fc-telemetry-metric">
            <span>输出 Token</span>
            <strong>{counts ? fmt(counts.output_tokens) : '—'}</strong>
            <small>{counts?.reasoning_output_tokens !== undefined ? `含推理 ${fmt(counts.reasoning_output_tokens)}` : '含正文与推理'}</small>
          </div>
        </div>
        {telemetry?.metrics && <p className="fc-field-note">新增用户输入 {telemetry.metrics.new_user_inputs ?? '未知'} · 工具调用 {telemetry.metrics.tool_calls ?? '未知'} · 模型请求 {telemetry.metrics.model_requests ?? '未知'}
          <br />首轮回执 {telemetry.metrics.first_ms === null ? '未知' : telemetry.metrics.first_ms + ' ms'} · 累计调用耗时 {telemetry.metrics.elapsed_ms === null ? '未知' : telemetry.metrics.elapsed_ms + ' ms'}</p>}
        {unreported > 0 && <p className="fc-field-note">有 {unreported} 次调用未完整返回 Token 用量。总数包含已上报的部分，缺失的用量未估算。</p>}
      </section>

      {/* 2. 缓存命中率 & 3. 上下文窗口 */}
      <div className="fc-telemetry-split">
        <section className="fc-telemetry-section" aria-label="缓存命中率">
          <header>
            <h4>缓存命中率</h4>
            {cachePartial && <span className="fc-badge">部分覆盖</span>}
          </header>
          <div className="fc-telemetry-big">
            <strong>{cacheRate !== undefined ? `${cacheRate.toFixed(1)}%` : cachePartial ? '无法计算' : telemetry?.calls === 0 ? '暂无调用' : '运行时未上报'}</strong>
            {cacheKnown && <small>命中 {fmt(cachedTokens!)} / {fmt(inputTokens)} 输入 Token</small>}
            {cachePartial && cachedTokens !== undefined && <small>已上报缓存输入 {fmt(cachedTokens)} Token</small>}
            {!cacheKnown && !cachePartial && telemetry && telemetry.calls > 0 && <small>当前模型或运行时未返回缓存分项</small>}
          </div>
          <div className="fc-telemetry-bar" role="progressbar" aria-label="缓存命中率" aria-valuenow={cacheRate !== undefined ? Math.round(cacheRate) : undefined} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ width: `${cacheRate ?? 0}%` }} />
          </div>
        </section>

        <section className="fc-telemetry-section" aria-label="上下文窗口">
          <header>
            <h4>上下文窗口</h4>
            {contextPercent !== undefined && <span className="fc-badge">{contextPercent.toFixed(1)}%</span>}
          </header>
          <div className="fc-telemetry-big">
            <strong>
              {contextWindow ? `${lastContext ? fmtCompact(lastContext) + ' / ' : ''}${fmtCompact(contextWindow)}`
                : lastContext ? `${fmtCompact(lastContext)}（当前占用）`
                : telemetry?.calls === 0 ? '暂无调用' : '运行时未上报'}
            </strong>
            <small>
              {contextWindow ? `窗口上限 ${fmt(contextWindow)} Token${lastContext ? ` · 当前会话占用 ${fmt(lastContext)}` : ''}`
                : lastContext ? `当前会话上下文 ${fmt(lastContext)} Token · 窗口上限未上报`
                : '当前运行时未返回上下文窗口占用与上限'}
              {!activeWorkItem && member.workItems.length > 1 ? ' · 切换上方计划可分开查看' : ''}
            </small>
          </div>
          <div className="fc-telemetry-bar is-context" role="progressbar" aria-label="上下文窗口占用" aria-valuenow={contextPercent !== undefined ? Math.round(contextPercent) : 0} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ width: `${contextPercent ?? 0}%` }} />
          </div>
        </section>
      </div>

      {/* 4. 模型信息 */}
      <section className="fc-telemetry-section" aria-label="模型信息">
        <header>
          <h4>模型信息</h4>
          {member.version !== undefined && <span className="fc-muted">配置版本 v{member.version}</span>}
        </header>
        <dl className="fc-telemetry-dl">
          <div><dt>运行入口</dt><dd>{runtimeLabel}</dd></div>
          <div><dt>模型 ID</dt><dd className="fc-telemetry-mono">{resolvedModel}</dd></div>
          <div><dt>思考强度</dt><dd>{resolvedEffort ? `${EFFORT_LABELS[resolvedEffort] ?? resolvedEffort}（${resolvedEffort}）` : '跟随默认'}</dd></div>
          {resolvedRuntime === 'codex_app_server' && member.runtime === resolvedRuntime && <div><dt>速度设置</dt><dd>{codexSpeedLabel(member.service_tier)}</dd></div>}
          <div><dt>提供商</dt><dd>{providerLabels.length ? providerLabels.join('、') : '待调用后上报'}</dd></div>
        </dl>
      </section>

      <p className="fc-telemetry-footnote">{!scopeId
        ? `尚未创建${scopeLabel}记录，发送首条消息后将统计本次${scopeLabel}内该成员的用量。`
        : activeWorkItem
          ? `仅统计「#${activeWorkItem.index} ${activeWorkItem.title}」内该成员已由提供方上报的用量；不含其他计划及历史任务。`
          : `仅统计本次${scopeLabel}内该成员已由提供方上报的用量；不含历史任务及其他会话。`}</p>
    </div>
  </Modal>
}

function ContextWindowRing({ telemetry }: { telemetry?: UsageTelemetry }) {
  const windowSize = telemetry?.context_window
  const lastTokens = telemetry?.last_context_tokens
  const percent = windowSize && lastTokens !== undefined ? Math.min(100, Math.max(0, (lastTokens / windowSize) * 100)) : undefined
  const radius = 14
  const circumference = 2 * Math.PI * radius
  const dashOffset = percent !== undefined ? circumference * (1 - percent / 100) : circumference
  const tone = percent === undefined ? 'idle' : percent >= 85 ? 'danger' : percent >= 60 ? 'warning' : 'normal'
  const label = percent !== undefined ? `${Math.round(percent)}%` : lastTokens ? fmtCompact(lastTokens) : '—'
  const title = percent !== undefined
    ? `上下文窗口：${fmtCompact(lastTokens!)} / ${fmtCompact(windowSize!)}（${percent.toFixed(1)}%）`
    : lastTokens ? `当前会话上下文：${fmt(lastTokens)} Token（窗口上限未上报）`
    : telemetry && telemetry.calls > 0 ? '上下文窗口：运行时未上报' : '上下文窗口：暂无调用记录'
  return <span className="fc-member-context-ring" data-tone={tone} title={title} role="img" aria-label={title}>
    <svg width={34} height={34} viewBox="0 0 36 36" aria-hidden="true">
      <circle className="fc-context-ring-track" cx={18} cy={18} r={radius} fill="none" strokeWidth={3.2} />
      {percent !== undefined && <circle className="fc-context-ring-arc" cx={18} cy={18} r={radius} fill="none" strokeWidth={3.2}
        strokeDasharray={circumference} strokeDashoffset={dashOffset} strokeLinecap="round" transform="rotate(-90 18 18)" />}
    </svg>
    <span className="fc-context-ring-value">{label}</span>
  </span>
}

function DrawerMemberList({ members, usage, onSelect, renderMemberExtra }: {
  members: DrawerMember[]
  usage?: Record<string, UsageTelemetry>
  onSelect: (member: DrawerMember) => void
  renderMemberExtra?: (member: DrawerMember) => ReactNode
}) {
  return <ul className="fc-drawer-member-list">
    {members.map(member => {
      const subtitle = `${memberRoleLabel(member.role)} · ${member.model || RUNTIME_LABELS[member.runtime] || '默认模型'}`
      return <li key={member.id}>
        <button type="button" className="fc-drawer-member-btn" aria-label={`查看成员用量：${member.name}`} onClick={() => onSelect(member)}>
          <span className="fc-member-avatar">
            <AgentAvatar agentId={member.id} name={member.name} />
            <span className="fc-member-dot" data-status={member.status} />
          </span>
          <span className="fc-drawer-member-info">
            <span className="fc-member-line"><strong title={member.name}>{member.name}</strong><span role="status">{member.status}</span></span>
            <small title={subtitle}>{subtitle}</small>
            {member.workItems.length > 0 && <span className="fc-drawer-member-steps">
              {member.workItems.map(item => `#${item.index}`).join(' ')}
            </span>}
          </span>
          <ContextWindowRing telemetry={usage?.[member.id]} />
        </button>
        {renderMemberExtra?.(member)}
      </li>
    })}
  </ul>
}

export function MemberListDrawer({ open, scopeId, scopeTitle, members, scopeLabel = '会议', renderMemberExtra, children }: {
  open: boolean
  scopeId?: string
  scopeTitle?: string
  members: DrawerMember[]
  scopeLabel?: string
  renderMemberExtra?: (member: DrawerMember) => ReactNode
  children?: ReactNode
}) {
  const { call } = usePanel()
  const [selected, setSelected] = useState<DrawerMember>()
  const memberUsage = usePoll(
    async () => scopeId ? call('GET token-usage', { query: { task_id: scopeId } }) : undefined,
    [scopeId, open],
    open && scopeId ? 5000 : null,
  )
  useEffect(() => { setSelected(undefined) }, [scopeId])
  if (!open) return null
  return <>
    <aside className="fc-context-drawer" aria-label={`${scopeLabel}成员列表`}>
      <div className="fc-drawer-header">
        <strong>成员 ({members.length})</strong>
      </div>
      <div className="fc-drawer-body" aria-label="团队成员列表">
        <p className="fc-drawer-hint">点击成员查看用量与模型</p>
        <DrawerMemberList members={members} usage={scopeId ? memberUsage.data?.agents : undefined} onSelect={setSelected} renderMemberExtra={renderMemberExtra} />
        {children}
      </div>
    </aside>
    <MemberTelemetryModal
      member={members.find(item => item.id === selected?.id)}
      scopeId={scopeId}
      scopeTitle={scopeTitle}
      scopeLabel={scopeLabel}
      open={!!selected}
      onClose={() => setSelected(undefined)}
    />
  </>
}

export function HybridContextDrawer({ open, scopeId, scopeTitle, profiles, detail, participants, nativeChildren, masterStatus, conversation = false, toolEvents = [], onReference, tabRequest }: {
  nativeChildren?: import('../cluster/model.ts').ClusterEvent[]
  open: boolean
  scopeId: string
  scopeTitle?: string
  profiles?: AgentProfile[]
  detail?: TaskGroupDetail
  participants?: WorkerParticipation[]
  masterStatus?: string
  conversation?: boolean
  toolEvents?: ChatToolEvent[]
  onReference?: (file: AttachmentRef) => void
  tabRequest?: { tab: 'members' | 'files' | 'memory'; seq: number }
}) {
  const { call } = usePanel()
  const [tab, setTab] = useState<'members' | 'files' | 'memory'>('members')
  const [selected, setSelected] = useState<DrawerMember>()
  const [planModal, setPlanModal] = useState<{ open: boolean; focusStepId?: string }>({ open: false })
  const [previewInputId, setPreviewInputId] = useState<string>()
  const [previewOutput, setPreviewOutput] = useState<Omit<VisualArtifact, 'data' | 'owner'>>()
  const members = useMemo(() => {
    const list = buildDrawerMembers(profiles, detail, participants)
    if (masterStatus) list[0]!.status = masterStatus
    return list
  }, [profiles, detail, participants, masterStatus])
  const planSteps = useMemo(() => buildDrawerPlanSteps(detail, profiles), [detail, profiles])
  const showTaskPlan = !conversation && !!detail && detail.task.planning?.kind !== 'self_check' && (!!detail.plan || detail.task.planning?.kind !== 'chat')
  const memberUsage = usePoll(() => call('GET token-usage', { query: { task_id: scopeId } }), [scopeId, open, tab], open && tab === 'members' ? 5000 : null)
  const inputs = usePoll(() => conversation ? call('GET conversations/:id/attachments', { id: scopeId }) : call('GET task-groups/:id/attachments', { id: scopeId }), [scopeId, conversation, open], open ? 5000 : null)
  const outputs = usePoll(() => call('GET artifacts', { query: { scope_id: scopeId } }), [scopeId, open], open ? 5000 : null)
  const attachmentRuns = usePoll(
    () => call('GET attachment-runs/:id', { id: scopeId }),
    [scopeId, open],
    !open ? null : rows => rows?.some(run => run.state === 'active') ? 1000 : 15000,
  )
  const artifacts = currentDeliveryArtifacts(detail?.delivery)
  const historyCount = detail?.delivery?.artifacts.filter(item => !artifacts.some(current => current.id === item.id)).length ?? 0
  const outputFiles = outputs.data?.filter(file => !detail?.delivery?.artifacts.some(result => result.sha256 === file.sha256 && result.name === file.name)) ?? []
  const visibleRuns = attachmentRuns.data?.filter(run => run.saved || run.batches.length || run.failures.length) ?? []
  const hasActiveRun = visibleRuns.some(run => run.state === 'active')
  const hasRunIssue = visibleRuns.some(run => run.failures.length > 0 || run.batches.some(batch => ['unknown', 'failed'].includes(batch.state)))

  useEffect(() => { setSelected(undefined); setPlanModal({ open: false }); setPreviewInputId(undefined); setPreviewOutput(undefined) }, [scopeId])
  useEffect(() => { if (tabRequest?.seq) setTab(tabRequest.tab) }, [tabRequest?.seq, tabRequest?.tab])

  if (!open) return null
  const filesCount = (inputs.data?.length ?? 0) + artifacts.length + historyCount + outputFiles.length + toolEvents.length
  const filesTabCount = filesCount || visibleRuns.length
  const filesLoading = inputs.data === undefined && !inputs.error && outputs.data === undefined && !outputs.error

  return <>
    <aside className="fc-context-drawer" aria-label="协作上下文面板">
      <div className="fc-drawer-tabs" role="tablist" aria-label="协作面板标签">
        <button type="button" role="tab" aria-selected={tab === 'members'} onClick={() => setTab('members')}>成员 ({members.length})</button>
        <button type="button" role="tab" aria-selected={tab === 'files'} onClick={() => setTab('files')}>成果 ({filesTabCount}){(hasActiveRun || hasRunIssue) && <span className="fc-drawer-tab-dot" data-state={hasActiveRun ? 'active' : 'issue'} aria-hidden="true" />}</button>
        <button type="button" role="tab" aria-selected={tab === 'memory'} onClick={() => setTab('memory')}>记忆</button>
      </div>

      {tab === 'members' && <div className="fc-drawer-body" role="tabpanel" aria-label="团队成员列表">
        <DrawerMemberList members={members} usage={memberUsage.data?.agents} onSelect={setSelected} />
        <NativeChildren events={nativeChildren ?? detail?.events} />
        {showTaskPlan && detail && <DrawerTaskPlan detail={detail} steps={planSteps} onOpenPlan={focusStepId => setPlanModal({ open: true, focusStepId })} />}
      </div>}

      {tab === 'files' && <div className="fc-drawer-body" role="tabpanel" aria-label="成果与工具记录">
        {detail && <AcceptanceSummary detail={detail} defaultOpen={false} />}
        {(inputs.error || outputs.error) && <p role="alert">{inputs.error?.message ?? outputs.error?.message}</p>}
        {filesLoading && <p className="fc-drawer-hint" role="status">正在读取文件列表…</p>}
        {!!inputs.data?.length && <section className="fc-file-group">
          <h4>输入文件（{inputs.data.length}）</h4>
          <ul className="fc-attachments">
            {inputs.data.map(file => {
              const url = `/orchestrator/api/attachments/${encodeURIComponent(file.id)}`
              const previewable = /^(?:text\/|image\/|application\/(?:pdf|json)$)/.test(file.media_type)
              const expanded = previewInputId === file.id
              return <li key={file.id}>
                <span><strong>{file.name}</strong><small>{(file.bytes / 1024).toFixed(1)} KiB{file.page_count ? ` · ${file.page_count} 页 · 视觉读取` : ''}</small></span>
                {previewable && <Button size="sm" variant="outline" onClick={() => setPreviewInputId(expanded ? undefined : file.id)}>{expanded ? '收起' : '预览'}</Button>}
                <a href={url + '/content'} download={file.name}>下载</a>
                {onReference && <Button size="sm" variant="outline" onClick={() => onReference(file)}>引用</Button>}
                {expanded && <div className="fc-attachment-preview"><iframe title={file.name} src={url + '/preview'} sandbox="allow-scripts" style={{ width: '100%', height: '42vh', border: 0 }} /></div>}
              </li>
            })}
          </ul>
        </section>}
        {(!!artifacts.length || !!historyCount || !!outputFiles.length || !!detail?.delivery?.legacy_import_issues?.length || !!detail?.delivery?.receipts?.length || !!detail?.delivery?.manifest?.master_decision) && <section className="fc-file-group">
          <h4>输出文件（{artifacts.length + historyCount + outputFiles.length}）</h4>
          {!!outputFiles.length && <ul className="fc-attachments">
            {outputFiles.map(file => <li key={file.id}>
              <span><strong>{file.name}</strong><small>{(file.bytes / 1024).toFixed(1)} KiB</small></span>
              {/^(?:text\/|image\/|application\/(?:pdf|json)$)/.test(file.media_type) && <Button size="sm" variant="outline" onClick={() => setPreviewOutput(file)}>预览</Button>}
              <a href={artifactUrl(file.id, scopeId, 'download')} download={file.name}>下载</a>
            </li>)}
          </ul>}
          {detail && <DeliveryResults detail={detail} compact showAcceptance={false} />}
        </section>}
        {!!toolEvents.length && <ChatToolRecords events={toolEvents} />}
        <AttachmentProgress id={scopeId} runs={attachmentRuns.data} onReload={attachmentRuns.reload} />
        {!filesLoading && !inputs.data?.length && !artifacts.length && !historyCount && !outputFiles.length && !toolEvents.length && !visibleRuns.length && <p className="fc-drawer-hint">当前对话暂无附件、输出文件或工具调用记录。</p>}
      </div>}

      {tab === 'memory' && <div className="fc-drawer-body" role="tabpanel" aria-label="任务与记忆概览">
        <div className="fc-drawer-summary-card">
          <strong>当前范围</strong>
          <p>{scopeTitle || '当前对话'}</p>
          {detail && <>
            <small>任务版本：v{detail.task.version} · 工作项：{detail.work_items.length} 个</small>
            <small>{hasIndependentReview(detail) ? '已安排独立验收 (verifier)' : '未安排独立验收'}</small>
          </>}
        </div>
        <div className="fc-drawer-summary-card">
          <strong>项目长期记忆规则</strong>
          <p>普通聊天累计满 5000 字符且静默 6 小时后自动提炼为项目长期记忆；短对话原文持续保留并支持按需检索。</p>
        </div>
      </div>}
    </aside>
    <Modal open={!!previewOutput} onClose={() => setPreviewOutput(undefined)} title={previewOutput?.name ?? '文件预览'} closeLabel="关闭" className="fc-dialog">
      {previewOutput && <iframe title={previewOutput.name} src={artifactUrl(previewOutput.id, scopeId)} sandbox="allow-scripts" style={{ width: '100%', height: '65vh', border: 0 }} />}
    </Modal>
    <MemberTelemetryModal
      member={members.find(item => item.id === selected?.id)}
      scopeId={scopeId}
      scopeTitle={scopeTitle}
      open={!!selected}
      onClose={() => setSelected(undefined)}
    />
    <TaskPlanModal
      open={planModal.open}
      detail={detail}
      scopeTitle={scopeTitle}
      steps={planSteps}
      focusStepId={planModal.focusStepId}
      onClose={() => setPlanModal({ open: false })}
    />
  </>
}
