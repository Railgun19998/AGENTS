/** Shared approval contents and the task-scoped group chat approval inbox. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { VERIFICATION_REPORTS_DIR } from '../cluster/verification-directory.ts'
import { usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import { Button, Icon, Input, Modal, Select } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import { QuestionDialog, questionList } from './question-form.tsx'
import { OperationCard } from './operation-approval.tsx'
import { codexSpeedLabel } from './codex-speed.tsx'
import { roleName } from '../cluster/configuration-model.ts'
import { workerCapacity } from '../cluster/collaboration-limits.ts'
import { acceptanceText, independentVerification, MAX_PLAN_WORKERS, privateWorkspaceAccess, retiredWorkspaceAccess, taskStatus, taskTitle, writePaths, type ExecutionScope, type NativeRequest, type PlanRevision, type TaskGroupDetail } from '../cluster/model.ts'
import { artifactLabel, hasIndependentReview } from './task-delivery.tsx'
import { projectEnvironmentLabel } from './project-environment.tsx'
import { DIRECT_LOCATION, GIT_LOCATION, executionInputs, executionLocation, needsWorkspace, requiresWorktree, resourceScope } from '../cluster/resource-model.ts'
import { permissionLabel } from '../cluster/workflow-permissions.ts'
import { READ_APPROVAL_METHOD } from '../cluster/read-approval.ts'
import { GIT_APPROVAL_METHOD } from '../cluster/tool-names.ts'
import { useTaskLive } from './task-live.tsx'
import { RevisionReview } from './revision-review.tsx'
import { RevisionElapsed } from './plan-timers.tsx'
import { PlanSections, PlanText, type PlanSection } from './plan-step-details.tsx'

export function EnvelopeEditor({ detail, changed, onBusyChange }: { detail: TaskGroupDetail; changed: () => Promise<unknown>; onBusyChange?: (busy: boolean) => void }) {
  const scope = detail.envelope ?? detail.plan?.execution
  const [runtime, setRuntime] = useState<ExecutionScope['runtime']>(scope?.runtime ?? 'agent_profiles')
  const [directory, setDirectory] = useState(scope?.working_directory ?? '')
  const [tools, setTools] = useState(scope?.tools[0] ?? 'native')
  const [external, setExternal] = useState(detail.envelope?.external_data ?? '仅将当前任务资料与批准项目内容发送给所选模型；其他外传须另行确认')
  const network = detail.task.network_access !== false && detail.envelope?.network_access !== false
  const [workers, setWorkers] = useState(scope?.max_workers ?? 1)
  const [inputs, setInputs] = useState(scope?.workspace_inputs?.filter(path => path !== '.').join('\n') ?? '')
  const steps = detail.plan?.steps ?? []
  const readOnly = tools === 'native-read-only'
  const worktree = requiresWorktree(steps, workers, readOnly)
  const writes = steps.some(step => writePaths(step, readOnly).length)
  const extraInputs = worktree ? inputs.split(/\r?\n/).map(path => path.trim()).filter(Boolean) : []
  const rootInput = extraInputs.includes('.')
  const { call } = usePanel(), profiles = usePoll(() => call('GET runtime-profiles'), [])
  const projects = usePoll(() => call('GET projects'), []), project = projects.data?.find(item => item.id === detail.task.project_id)
  const action = useMutation(changed)
  useEffect(() => { onBusyChange?.(action.busy) }, [action.busy, onBusyChange])
  return <form className="fc-form" onSubmit={event => { event.preventDefault(); if (rootInput) return
    void action.mutate('PUT task-groups/:id/execution', { id: detail.task.id,
    body: { expected_version: detail.task.version, runtime, working_directory: directory, tools: [tools], network_access: network, external_data: external,
      ...(extraInputs.length > 0 && { workspace_inputs: extraInputs }), max_workers: workers } }) }}>
    <h3>准备执行范围</h3>
    <p>项目执行环境：{projectEnvironmentLabel(project?.environment)}</p>
    <Message>确认后，各工作项使用已保存的 Agent 配置和运行时原生工具。缺少入口或能力时会显示具体原因。</Message>
    <div className="fc-form-grid"><label>执行入口<Select value={runtime}
      options={[{ value: 'agent_profiles', label: '按各 Agent 的运行时配置' }, ...(profiles.data?.map(profile => ({ value: profile.id, label: profile.label })) ?? [])]}
      onChange={next => setRuntime(next as ExecutionScope['runtime'])} /></label>
      <label>计划批准上限<Input type="number" min={1} max={MAX_PLAN_WORKERS} required value={workers} onChange={event => setWorkers(Number(event.target.value))} /></label></div>
    <label>工作目录<Input required value={directory} placeholder="C:\Projects\your-project" onChange={event => setDirectory(event.target.value)} /></label>
    <label>允许的工具<Select value={tools}
      options={[{ value: 'native', label: '运行时原生工具' }, { value: 'native-read-only', label: '运行时原生工具 · 只读模式' }]}
      onChange={setTools} /></label>
    <p>执行位置 · {worktree ? GIT_LOCATION : writes ? DIRECT_LOCATION : '项目原目录，只读'}</p>
    {worktree && <label>工作区额外输入<textarea rows={3} value={inputs} aria-invalid={rootInput}
      placeholder="每行一个未跟踪文件或目录的项目相对路径" onChange={event => setInputs(event.target.value)} />
      <small>并发开发必须启用 Git Worktree。Git 自动检出已跟踪文件。空提交不会纳入已有文件，请补充本轮需要的未跟踪输入，不可填写项目根目录。</small></label>}
    <label>对外数据范围<textarea required rows={3} value={external} maxLength={2000} onChange={event => setExternal(event.target.value)} /></label>
    {action.error && <Message error>{action.error}</Message>}
    <div className="fc-actions"><Button variant="primary" type="submit" disabled={action.busy || !profiles.data || rootInput}>保存范围并审阅</Button></div>
  </form>
}
type ReviewData = Pick<TaskGroupDetail, 'plan' | 'envelope' | 'delivery' | 'previous_plan' | 'previous_envelope' | 'concurrency'> & {
  task?: Pick<TaskGroupDetail['task'], 'goal' | 'permission_mode'>
  active_work?: number
}

/** Live capacity is advisory. Approval always uses the pinned plan and execution hashes. */
function capacity(approved: number, slots: ReviewData['concurrency']) {
  if (!slots) return '暂时无法确认'
  const { remaining, exhausted } = workerCapacity(slots, approved)
  const names = { global: '全局并发名额', task: '任务并发名额', approved: '计划批准名额' }
  return exhausted.length ? '0 个（等待' + exhausted.map(key => names[key]).join('、') + '释放）'
    : `${remaining} 个（可新增名额，实际启动还需满足依赖和资源锁）`
}

export function Scope({ detail, showBindings = true }: { detail: ReviewData; showBindings?: boolean }) {
  const envelope = detail.envelope ?? detail.plan?.execution
  if (!envelope) return null
  const environment = envelope.environment
  return <><dl className="fc-scope">
    <div><dt>操作权限</dt><dd>{permissionLabel(envelope.permission_mode ?? detail.task?.permission_mode)}</dd></div>
    <div><dt>执行入口</dt><dd>{envelope.runtime === 'agent_profiles' ? '按各 Agent 配置' : envelope.runtime}</dd></div>
    <div><dt>工作目录</dt><dd>{envelope.working_directory}</dd></div>
    <div><dt>执行位置</dt><dd>{executionLocation(envelope, detail.plan?.steps) ?? (
      needsWorkspace(detail.plan?.steps ?? [], envelope.tools.includes('native-read-only')) ? '项目原目录（历史范围）' : '项目原目录，只读')}</dd></div>
    {envelope.workspace_mode === 'isolated' && <div><dt>工作区输入范围</dt><dd className="fc-preserve">{executionInputs(envelope)}</dd></div>}
    {privateWorkspaceAccess(envelope) && <div><dt>工作树权限</dt><dd>宿主管理 Git 和工作树，制作成员在各自的工作树中开发。原件仅写回独立验收通过且已授权的修改。</dd></div>}
    {envelope.verification_reports && <div><dt>验收报告</dt><dd>宿主在项目的 <code>{VERIFICATION_REPORTS_DIR}/</code> 下按任务和轮次保存验收原文。未通过的报告也会留档，其他成员只读。</dd></div>}
    <div><dt>执行环境</dt><dd>{projectEnvironmentLabel(environment)}</dd></div>
    {environment && environment.kind !== 'local' && <div><dt>环境程序</dt><dd>{environment.executable}</dd></div>}
    {environment?.kind === 'docker' && <div><dt>容器 ID</dt><dd>{environment.container_id}</dd></div>}
    <div><dt>工具权限</dt><dd>{envelope.tools.join('、') || '未授权工具'}</dd></div>
    {envelope.network_access === false && <div><dt>工具联网</dt><dd>不允许</dd></div>}
    <div><dt>对外数据</dt><dd>{envelope.external_data}</dd></div>
    <div><dt>计划批准上限</dt><dd>{envelope.max_workers} 个工作项</dd></div>
    {showBindings && detail.concurrency && <div><dt>当前可用并发</dt><dd>{capacity(envelope.max_workers, detail.concurrency)}</dd></div>}
    <div><dt>原生子 Agent</dt><dd>{detail.envelope?.bindings?.some(b => b.native_delegation?.enabled)
      ? '原审批允许 Codex 只读派发。AGENTS 已移除该工具。' : '本次批准未开放'}</dd></div>
  </dl>
    {!envelope.network_access && envelope.environment?.kind !== 'docker' && detail.envelope?.bindings?.some(binding => binding.configuration.agent.runtime === 'claude_cli') && <p>Claude 工具禁网：仅提供项目内文件工具；命令、网页、MCP 与插件未启用。模型通信仍可用。</p>}
    {showBindings && detail.envelope?.bindings?.map(binding => <p key={binding.step_id}>{binding.step_id}：{binding.configuration.agent.name} · {binding.configuration.agent.runtime} · {binding.configuration.agent.model || binding.configuration.runtime.model || '原生默认模型'} · 配置版本 {binding.configuration.agent.version}</p>)}</>
}

function writeRange(paths: string[]) {
  return paths.includes('.') ? '整个项目目录（.）' : paths.join('、') || '无项目写入'
}

function artifactNames(ids: string[], delivery: ReviewData['delivery']) {
  return ids.map(id => artifactLabel(delivery, id)).join('、')
}

export function StepArtifacts({ delivery, reused, references }: {
  delivery?: ReviewData['delivery']; reused?: string[]; references?: string[]
}) {
  return <>
    {!!reused?.length && <p className="fc-plan-modal-io">复用后重新验证 · {artifactNames(reused, delivery)}</p>}
    {!!references?.length && <p className="fc-plan-modal-io">本步仅供参考 · {artifactNames(references, delivery)}</p>}
  </>
}

function entries(title: string, values: string[]): PlanSection {
  return { title, count: values.length, content: <ol>{values.map((value, i) => <li key={i}>{value}</li>)}</ol> }
}

export function PlanOverview({ detail, viewer = false }: { detail: ReviewData; viewer?: boolean }) {
  const { plan, task } = detail
  if (!plan) return null
  const scope = detail.envelope ?? plan.execution
  const location = scope && executionLocation(scope, plan.steps)
  const writes = [...new Set(plan.steps.flatMap(step => writePaths(step, scope?.tools.includes('native-read-only'))))]
  const reused = new Set(plan.steps.flatMap(step => step.reuse_artifact_ids ?? []))
  const references = [...new Set(plan.steps.flatMap(step => step.reference_artifact_ids ?? []))].filter(id => !reused.has(id))
  const sections: PlanSection[] = []
  if (plan.deliverables?.length) sections.push(entries('交付物', plan.deliverables))
  if (plan.constraints?.length) sections.push(entries('业务约束', plan.constraints))
  if (plan.approach) sections.push({ title: '技术路线', content: <p className="fc-preserve">{plan.approach}</p> })
  const access = <dl className="fc-scope">
    {location && <div><dt>执行位置</dt><dd>{location}</dd></div>}
    {!viewer && scope?.workspace_mode === 'isolated' && <div><dt>工作区输入范围</dt><dd className="fc-preserve">{executionInputs(scope)}</dd></div>}
    <div><dt>写入范围</dt><dd>{writes.length > 1 && !writes.includes('.')
      ? <ul>{writes.map(path => <li key={path}><code>{path}</code></li>)}</ul> : writeRange(writes)}</dd></div>
    {!viewer && scope && <><div><dt>操作权限</dt><dd>{permissionLabel(scope.permission_mode ?? task?.permission_mode)} · {scope.tools.join('、') || '未授权工具'}</dd></div>
      {scope.network_access === false && <div><dt>工具联网</dt><dd>不允许</dd></div>}
      <div><dt>外部数据</dt><dd>{scope.external_data}</dd></div></>}
  </dl>
  if (viewer) sections.push({ title: scope ? '执行范围' : '写入范围', content: <>
    {scope && <strong>执行范围与 Agent 绑定</strong>}
    {access}<Scope detail={detail} />
  </> })
  return <section key={plan.hash} className="fc-plan-overview fc-plan-outline" aria-label="计划概览">
    <strong>业务目标</strong>
    <PlanText text={plan.goal ?? task?.goal ?? '历史计划未单独记录'} label="业务目标" />
    {!plan.deliverables?.length && <span className="fc-plan-modal-step-meta">交付物见各步骤验收标准</span>}
    {sections.length > 0 && <PlanSections sections={sections} />}
    {(!!reused.size || !!references.length) && <dl className="fc-scope">
      {!!reused.size && <div><dt>本轮复用成果</dt><dd>{artifactNames([...reused], detail.delivery)}</dd></div>}
      {!!references.length && <div><dt>历史参考资料</dt><dd>{artifactNames(references, detail.delivery)} · 不纳入本轮验收和交付</dd></div>}
    </dl>}
    {!viewer && access}
  </section>
}

/** Keep execution views bound to the active plan. Only review surfaces use this candidate. */
export function approvalDetail(detail: TaskGroupDetail): TaskGroupDetail {
  if (!detail.task.pending_revision || !detail.pending_plan) return detail
  return { ...detail, previous_plan: detail.plan, previous_envelope: detail.envelope,
    plan: detail.pending_plan, envelope: detail.pending_envelope, work_items: [] }
}

function reviewRevocation({ task, grant, delivery }: TaskGroupDetail) {
  // Normal delivery closes the prior grant. The proposed revision will receive its own.
  const manifest = delivery?.manifest
  if (task.stage === 'completed' && grant && manifest?.plan_hash === grant.plan_hash &&
    (manifest.completed_at || manifest.confirmed_at)) return undefined
  return grant?.revoked_at
}

export function reviewChanged(a: TaskGroupDetail, b: TaskGroupDetail) {
  const current = a.task.pending_revision, snapshot = b.task.pending_revision
  if (a.task.id !== b.task.id || a.plan?.hash !== b.plan?.hash || a.envelope?.hash !== b.envelope?.hash) return true
  if (!current || !snapshot) return !!current !== !!snapshot || a.task.version !== b.task.version
  return current.version !== snapshot.version || current.stage !== snapshot.stage || current.plan_id !== snapshot.plan_id ||
    a.previous_plan?.hash !== b.previous_plan?.hash || a.plan?.review_hash !== b.plan?.review_hash ||
    a.task.paused !== b.task.paused || reviewRevocation(a) !== reviewRevocation(b) || a.task.grant_id !== b.task.grant_id
}

export function PlanChanges({ detail, plan, children }: { detail: ReviewData; plan: PlanRevision; children?: ReactNode }) {
  const { previous_plan: prior, previous_envelope: previous, envelope } = detail
  if (!prior) return null
  return <>
    <RevisionReview key={prior.hash + ':' + plan.hash} plan={plan} prior={prior} envelope={envelope}
      previous={previous} permissionMode={detail.task?.permission_mode} scopeDetails={<Scope detail={detail} showBindings={false} />} />
    {children}
    <PriorPlan detail={detail} />
  </>
}

function PriorPlan({ detail }: { detail: ReviewData }) {
  const { previous_plan: prior, previous_envelope: previous, delivery } = detail
  if (!prior) return null
  return <details className="fc-plan-modal-extra fc-review-original"><summary>对照 v{prior.revision} 原文</summary>
    <PlanOverview detail={{ plan: prior, envelope: previous, delivery }} />
    <ReviewSteps plan={prior} envelope={previous} delivery={delivery} previous />
    <Scope detail={{ plan: prior, envelope: previous }} showBindings={false} />
  </details>
}

/** Only a click on this revision's explicit new-session action may acknowledge a restart. */
export function PlanApprovalButton({ plan, envelope, busy, disabled, execution, approve }: {
  plan?: PlanRevision; envelope?: ExecutionScope; busy: boolean; disabled: boolean; execution?: boolean; approve: (restart?: true) => void
}) {
  if (envelope && retiredWorkspaceAccess(envelope)) return null
  const fresh = !!plan?.restart_review?.length
  return <Button variant="primary" disabled={busy || disabled} onClick={() => approve(fresh ? true : undefined)}>
    {busy ? '正在提交…' : fresh ? '确认并新建会话执行' : execution ? '授权并开始执行' : '确认计划并开始执行'}
  </Button>
}

/** Only render the snapshots that the review action submits, never live agent defaults. */
export function PlanReview({ detail }: { detail: ReviewData }) {
  const { plan, envelope } = detail
  if (!plan || !envelope) return <Scope detail={detail} />
  const generated = plan.generated_by
  const revision = !!detail.previous_plan
  const steps = <ReviewSteps plan={plan} envelope={envelope} delivery={detail.delivery} />
  return <section className="fc-plan-modal-body fc-plan-review">
    {!!plan.restart_review?.length && <Message>
      {plan.restart_review.map(row => row.step_id).join('、')}
      {plan.restart_review.some(row => row.exit_hold)
        ? ' 的原进程已退出，资源占用已自动解除。返工在启动前受阻，旧退出回执仍缺失。请先核对已有文件和历史操作。确认后将再次核对退出证据，再用新授权和新会话执行。'
        : ' 的原进程已退出，后续尝试在文件交接时中断，未启动新回合。首次执行仍有操作结果待核实。确认后将为这些工作项签发新授权并新建会话，旧授权保持撤销。'}
      <details><summary>查看历史操作记录</summary>{plan.restart_review.map(row =>
        <p key={row.step_id}>{row.step_id} · 未结 {row.pending} · 结果未知 {row.unknown}</p>)}</details>
    </Message>}
    <div className={revision ? 'fc-review-version' : 'fc-plan-modal-hero'}>
      <div className="fc-plan-modal-hero-title"><strong>正式执行计划 v{plan.revision}</strong>
        {generated && <span>{generated.role === 'planner' ? '规划 Agent ' : '总控'}定稿 · {generated.runtime}</span>}</div>
      {!revision && <PlanOverview detail={detail} />}
      <span>计划批准上限 {envelope.max_workers} 个工作项 · 当前可用并发 {capacity(envelope.max_workers, detail.concurrency)}</span>
      <span>正式成员可在本任务内互相提问，受内部设置限制。答复仅供参考。</span>
      <strong>{plan.steps.some(independentVerification) ? '本轮已安排独立验收。' : '本轮未安排独立验收。'}</strong>
      {plan.steps.some(s => !s.input_files || independentVerification(s) && s.depends_on.length > 0) &&
        <span>每步交接去重后最多 100 项，含复用和参考。独立验收会追加直接上游的文字摘要，未指定的输入份数以执行时实际登记为准。超限需拆分步骤。</span>}
    </div>
    {!!detail.active_work && <Message>当前有 {detail.active_work} 个在途工作项。{plan.changes ? '未受影响的分支继续执行。替代操作须等待原操作确认退出。' : '批准后将停止旧版工作项，待旧写入停止后再启动新版。'}</Message>}
    {revision ? <PlanChanges detail={detail} plan={plan}>
      <details className="fc-plan-modal-extra fc-review-complete">
        <summary>完整计划 v{plan.revision} · {plan.steps.length} 个工作项与成员配置</summary>
        <PlanOverview detail={detail} />
        {steps}
      </details>
    </PlanChanges> : <>
      <details className="fc-plan-modal-extra"><summary>执行环境、权限与计划批准上限</summary><Scope detail={detail} showBindings={false} /></details>
      {steps}
    </>}
    <details className="fc-hash"><summary>计划与执行范围指纹</summary><code>{plan.hash}{'\n'}{envelope.hash}</code></details>
  </section>
}

function ReviewSteps({ plan, envelope, delivery, previous }: { plan: PlanRevision; envelope?: ReviewData['envelope']; delivery: ReviewData['delivery']; previous?: boolean }) {
  const execution = envelope ?? plan.execution
  const readOnly = execution?.tools.includes('native-read-only')
  const retired = execution && retiredWorkspaceAccess(execution)
  const worktree = !!execution && privateWorkspaceAccess(execution)
  const direct = execution?.workspace_access === 'direct'
  return <ol className="fc-plan-modal-steps" aria-label={previous ? '原计划步骤' : '正式计划步骤'}>
    {plan.steps.map((step, index) => {
      const binding = envelope?.bindings?.find(binding => binding.step_id === step.id)
      const config = binding?.configuration, delegation = binding?.native_delegation
      const runtime = config?.agent.runtime ?? execution?.runtime
      const archive = execution?.verification_reports && independentVerification(step)
      const scope = !retired && runtime && runtime !== 'agent_profiles' ? resourceScope(step, runtime, !!readOnly, worktree, direct) : undefined
      const planned = scope?.planned ?? writePaths(step, readOnly)
      const treeWide = worktree && planned.length > 0 && !independentVerification(step)
      return <li key={step.id}>
        <div className="fc-plan-modal-step-head"><strong>#{index + 1} {step.title}</strong></div>
        <p className="fc-plan-modal-step-meta">{step.phase && step.phase + ' · '}{step.id} · {roleName(step.role)} · {config ? `${config.agent.name}（${config.agent.id}）` : step.agent_id ?? '未保存成员快照'}
          {step.depends_on.length ? ` · 依赖 ${step.depends_on.join('、')}` : ' · 无前置依赖'}</p>
        {config && <p className="fc-plan-modal-step-meta">{config.agent.runtime} · {config.agent.model || config.runtime.model || '原生默认模型'} · 配置版本 {config.agent.version}
          {config.agent.reasoning_effort && ' · 推理强度 ' + config.agent.reasoning_effort}
          {config.agent.runtime === 'codex_app_server' && ' · 速度设置 ' + codexSpeedLabel(config.agent.service_tier)}
          {!!config.agent.skills?.length && ' · Skill ' + config.agent.skills.map(skill => skill.name).join('、')}</p>}
        {(!previous || delegation) && <p className="fc-plan-modal-io">原生子 Agent · {delegation?.enabled
          ? `原审批允许 1 层只读核查，最多并行 ${delegation.max_children} 个。AGENTS 已移除该工具。`
          : delegation?.reason ?? '本次批准未开放'}</p>}
        <p className="fc-plan-modal-io">输入文件 · {step.input_files?.map(file => file.path + '（来自 ' + file.from_step + '）').join('、') || '无上游文件'}</p>
        <p className="fc-plan-modal-io">输出文件 · {step.output_files?.join('、') || '无'}</p>
        <p className="fc-plan-modal-io">计划写入范围 · {writeRange(planned)}</p>
        {retired ? <p className="fc-plan-modal-io">历史授权已失效，无法继续执行。</p> : <>
          <p className="fc-plan-modal-io">实际占用范围 · {worktree && 'Git Worktree · '}{archive ? '验收临时目录' : treeWide ? '整个独立工作树' :
            direct && planned.length ? writeRange(['.']) : scope ? writeRange(scope.actual) : '待核对成员运行时'}</p>
          <p className="fc-plan-modal-io">{direct ? '原目录操作' : '原件写回范围'} · {archive ? '宿主仅在 ' + VERIFICATION_REPORTS_DIR + '/ 下按任务和轮次新增报告' :
            worktree && independentVerification(step) && planned.length ? '不自动写回验收工作树' :
              worktree ? writeRange(planned) : planned.length ? '直接按批准范围编辑' : '无项目写入'}</p>
        </>}
        {scope && !archive && <p className="fc-plan-modal-step-meta">{scope.reason}</p>}
        {!!step.exclusive_resources?.length && <p className="fc-plan-modal-io">独占资源 · {step.exclusive_resources.join('、')}</p>}
        <StepArtifacts delivery={delivery} reused={step.reuse_artifact_ids} references={step.reference_artifact_ids} />
        {!!step.references?.length && <details><summary>历史引用</summary>{step.references.map((ref, i) => <p key={i}>{ref.source_task_id} · #{ref.source_ids.join('、')} · {ref.text}</p>)}</details>}
        <p className="fc-plan-modal-acceptance fc-preserve"><span>验收标准 · </span>{acceptanceText(step)}</p>
      </li>
    })}
  </ol>
}


type RequestKind = 'plan' | 'execution' | 'prepare' | 'native'
interface ChatRequest { key: string; title: string; kind: RequestKind; request?: NativeRequest }
const isQuestion = (item: ChatRequest) => item.request?.method === 'item/tool/requestUserInput'
function pendingNativeRequests({ task, native_requests }: TaskGroupDetail) {
  if (task.stage === 'cancelling') return []
  const ended = !task.pending_revision && ['cancelled', 'completed', 'replied', 'self_checked'].includes(task.stage)
  return (native_requests ?? []).filter(request => request.state === 'pending' &&
    (!ended || request.source === 'orchestrator' && [READ_APPROVAL_METHOD, GIT_APPROVAL_METHOD, 'item/tool/requestUserInput'].includes(request.method)))
}

function pendingRequests(detail: TaskGroupDetail): ChatRequest[] {
  const { task, plan, envelope } = detail
  if (task.stage === 'cancelling') return []
  const requests: ChatRequest[] = []
  if (task.pending_revision && plan?.id === task.pending_revision.plan_id && (!task.pending_revision.envelope_id || envelope?.id === task.pending_revision.envelope_id)) {
    const pending = task.pending_revision
    requests.push({ key: `revision:${pending.stage}:${plan.hash}:${envelope?.hash}:${pending.version}`, kind: envelope ? pending.stage : 'prepare',
      title: !envelope ? '总控请求准备修订执行范围' : pending.stage === 'plan' ? '总控请求确认主计划修订与执行范围' : '总控请求确认修订执行范围' })
  } else if (!task.pending_revision && task.stage === 'awaiting_plan_approval' && plan)
    requests.push(envelope ? { key: `plan:${plan.hash}:${envelope.hash}:${task.version}`, kind: 'plan', title: '总控请求确认计划与执行范围' }
      : { key: `prepare:${plan.hash}:${task.version}`, kind: 'prepare', title: '总控请求准备执行范围' })
  if (!task.pending_revision && task.stage === 'preparing_execution')
    requests.push({ key: `prepare:${plan?.hash}:${task.version}`, kind: 'prepare', title: '总控请求准备执行范围' })
  if (!task.pending_revision && task.stage === 'awaiting_execution_approval' && envelope)
    requests.push({ key: `execution:${envelope.hash}:${task.version}`, kind: 'execution', title: '总控请求执行授权' })
  for (const request of pendingNativeRequests(detail))
    requests.push({ key: `native:${request.id}`, kind: 'native', request,
      title: request.method === READ_APPROVAL_METHOD ? '文件读取需要确认' : request.method === 'item/tool/requestUserInput'
        ? request.params.owner_required === true ? '执行员需要你本人确认' : '总控需要你的补充' : '总控请求操作权限' })
  return requests
}

/** Only a question from the very same request may follow a version bump while its wording is prepared. */
function sameQuestion(before: NativeRequest | undefined, after: NativeRequest | undefined) {
  return before?.method === 'item/tool/requestUserInput' && after?.method === before.method &&
    before.id === after.id && before.ticket_id === after.ticket_id && before.assignment_id === after.assignment_id &&
    before.source === after.source && before.created_at === after.created_at &&
    JSON.stringify(before.params.questions) === JSON.stringify(after.params.questions) &&
    (before.communication?.state !== 'ready' || JSON.stringify(before.communication) === JSON.stringify(after.communication))
}

/** Task details already have their own plan and operation controls. Both views share the question queue. */
export function ChatApprovals({ id, changed, taskDetail, suspended }: {
  id: string; changed?: () => Promise<unknown>; taskDetail?: boolean; suspended?: boolean
}) {
  const { data: live, error, reload, restoring } = useTaskLive(id)
  const active = restoring ? undefined : live
  const data = active && approvalDetail(active)
  const [review, setReview] = useState<{ item: ChatRequest; detail: TaskGroupDetail }>()
  const [childBusy, setChildBusy] = useState(false), seen = useRef(new Set<string>())
  const action = useMutation(async () => { await reload(); await changed?.() })
  const answer = useMutation(answered)
  const pending = data?.task.id === id ? pendingRequests(data) : []
  const requests = taskDetail ? pending.filter(isQuestion) : pending
  const current = requests.find(item => item.key === review?.item.key)
  const busy = action.busy || childBusy || answer.busy
  function open(item: ChatRequest) {
    if (!data || busy || suspended) return
    seen.current.add(item.key)
    answer.clearError()
    setReview({ item, detail: data })
  }
  useEffect(() => {
    if (review) {
      // Native calls expire on completion, cancellation or a reply from another client.
      if (review.item.kind === 'native' && !current && !busy) setReview(undefined)
      else if (!busy && data && current && (review.detail.task.version !== data.task.version ||
        review.item.request?.communication?.state !== current.request?.communication?.state) &&
        sameQuestion(review.item.request, current.request) &&
        !reviewChanged(data, { ...review.detail, task: { ...review.detail.task, version: data.task.version } })) {
        setReview({ item: current, detail: data })
      }
      return
    }
    const item = requests.find(item => !seen.current.has(item.key))
    if (item) open(item)
  }, [data, review, busy, suspended])
  const stale = !!review && (!current || !data || reviewChanged(data, review.detail) ||
    (isQuestion(review.item) ? !sameQuestion(review.item.request, current.request) :
      review.item.kind === 'native' && JSON.stringify(review.item.request) !== JSON.stringify(current.request)))
  async function decide(decision: 'approve' | 'reject', acknowledged_restart?: true) {
    if (!review || busy || stale || error) return
    const { detail, item } = review
    if (item.kind !== 'plan' && item.kind !== 'execution') return
    const result = await action.mutate('POST task-groups/:id/approvals', { id, body: { expected_version: detail.task.version,
      stage: item.kind, target_hash: item.kind === 'plan' ? detail.plan!.hash : detail.envelope!.hash, decision,
      acknowledged_restart,
      ...(item.kind === 'plan' && decision === 'approve' ? { execution_hash: detail.envelope!.hash } : {}) } })
    if (result) setReview(undefined)
  }
  async function answered() { await reload(); await changed?.(); setChildBusy(false); setReview(undefined) }
  function question(item: ChatRequest) {
    const selected = review?.item.key === item.key
    const request = (selected ? review.item : item).request!
    const task = (selected ? review.detail : data!).task
    const notice = request.communication, ready = notice?.state === 'ready'
    const original = notice?.state === 'failed' && !!request.relay_original_hash
    const questions = ready ? questionList(request.params.questions, notice.questions ?? []) : original ? questionList(request.params.questions) : []
    // Polling may bump the task version. Keep a draft only for the same invocation and form.
    const formKey = JSON.stringify([item.key, request.source, request.ticket_id, request.assignment_id, request.created_at, questions])
    return <QuestionDialog key={formKey} open={selected && !suspended} onOpen={() => open(item)} onClose={() => setReview(undefined)}
      title={item.title} context={taskTitle(task) + ' · 任务版本 ' + task.version + (request.source === 'orchestrator' ? '' : ' · 工作项 ' + request.ticket_id)}
      reason={ready ? notice.reply : original ? '总控转交失败，工作项仍在等待。可直接回答以下原题或取消回答。' : undefined}
      status={ready || original ? undefined : notice?.state === 'failed' ? '总控无法转交，原题无法核对。请取消回答以结束等待。' : '总控正在整理工作项的问题…'}
      retry={original && !request.relay_retry_key ? () => {
        void action.mutate('POST task-groups/:id/native-requests/:request/retry-relay', { id, request: request.id, body: { expected_version: task.version } })
      } : undefined}
      questions={questions}
      blocked={stale ? '任务版本或请求已变化，请关闭后重新审阅。' : error ? '刷新失败：' + error.message + '。恢复连接后才能确认。' : undefined}
      error={answer.error ?? action.error} busy={busy} submitLabel={original || request.params.owner_required === true ? '回复工作项' : '回复总控'} respond={(decision, answers) => {
        if (!selected || decision === 'approve' && !ready && !original || busy || stale || error) return
        void answer.mutate('POST task-groups/:id/native-requests/:request/respond', { id, request: request.id,
          body: { expected_version: task.version, decision, ...(answers ? { answers } : {}) } })
      }} />
  }
  let content: ReactNode
  if (review && !isQuestion(review.item)) {
    const { detail, item } = review
    if (item.kind === 'prepare') content = <EnvelopeEditor key={item.key} detail={detail} changed={answered} onBusyChange={setChildBusy} />
    else if (item.kind === 'plan' || item.kind === 'execution') content = <>
      <p>{detail.envelope && retiredWorkspaceAccess(detail.envelope) ? '此授权已失效，请退回修改后重新确认。' : item.kind === 'plan' ? '本次同时确认计划与以下执行范围、Agent 配置。确认后开始执行。' : '本次授权以下执行范围与 Agent 配置。确认后将启动原生工具执行。'}</p>
      <PlanReview detail={{ ...detail, concurrency: stale ? undefined : data?.concurrency }} />
    </>
  }
  return <>
    {!taskDetail && active && !active.pending_plan && <RevisionStatus detail={active} changed={reload} />}
    {taskDetail && active && pending.map(item => item.request && !isQuestion(item) &&
      <OperationCard key={item.key} request={item.request} detail={active} changed={reload}
        blocked={error ? '刷新失败，请恢复连接后再确认。' : undefined} />)}
    {!!requests.length && <div className="fc-chat-approvals" aria-label="群聊待确认请求">{requests.map(item => isQuestion(item) ? question(item) : <div className="fc-approval-bar" key={item.key}>
      <div className="fc-approval-bar-head">
        <strong className="fc-approval-bar-title"><Icon name="shield" size={16} /> {active?.pending_plan && item.kind === 'plan' ? `主计划 v${active.pending_plan.revision} 待确认` : item.title}</strong>
        {active?.task.pending_revision && item.kind !== 'native' && <Button variant="outline" size="sm" disabled={busy || !!error}
          onClick={() => { void action.mutate('POST task-groups/:id/revision-cancel', { id, body: { expected_version: active.task.version } }) }}>放弃本次修订</Button>}
        <Button variant="primary" size="sm" disabled={busy} onClick={() => open(item)}>{active?.pending_plan && item.kind === 'plan' ? '查看并确认' : '查看请求'}</Button>
      </div>
      {data && (item.kind === 'plan' || item.kind === 'execution') && <div className="fc-approval-bar-pills">
        <span className="fc-approval-pill is-primary">{data.plan ? `计划 v${data.plan.revision}` : `任务 v${data.task.version}`}</span>
        {data.plan && <span className="fc-approval-pill">{data.plan.steps.length} 个工作项</span>}
        {data.plan && <span className={'fc-approval-pill' + (hasIndependentReview(data) ? ' is-verified' : '')}>{hasIndependentReview(data) ? '已安排独立验收' : '未安排独立验收'}</span>}
        {data.envelope && <span className="fc-approval-pill">权限：{permissionLabel(data.envelope.permission_mode ?? data.task.permission_mode)}</span>}
      </div>}
    </div>)}{!review && action.error && <Message error>{action.error}</Message>}</div>}
    {review?.item.kind === 'native' && !isQuestion(review.item) &&
      <OperationCard key={review.item.key} request={review.item.request!} detail={review.detail} changed={answered} onBusyChange={setChildBusy}
        dialog={{ title: review.item.title, close: () => { if (!busy) setReview(undefined) } }}
        blocked={stale ? '任务版本或请求已变化，请关闭后重新审阅。' : error ? '刷新失败，请恢复连接后再确认。' : undefined} />}
    <Modal open={!!review && review.item.kind !== 'native'} title={review?.item.title ?? '权限请求'} closeLabel="稍后处理" className="fc-dialog"
      onClose={() => { if (!busy) setReview(undefined) }} footer={<>
        <Button variant="outline" disabled={busy} onClick={() => setReview(undefined)}>稍后处理</Button>
        {(review?.item.kind === 'plan' || review?.item.kind === 'execution') && <>
          <Button variant="outline" disabled={busy || stale || !!error} onClick={() => { void decide('reject') }}>{review.detail.task.pending_revision ? '拒绝本次修订' : '退回修改'}</Button>
          <PlanApprovalButton plan={review.detail.plan} envelope={review.detail.envelope} busy={busy} disabled={stale || !!error} execution={review.item.kind === 'execution'}
            approve={restart => { void decide('approve', restart) }} />
        </>}
      </>}>
      {review && <><p><strong>{taskTitle(review.detail.task)}</strong> · 任务版本 {review.detail.task.version}</p>
        {stale && <Message error>任务版本或请求已变化，请关闭后重新审阅。</Message>}
        {error && <Message error>刷新失败：{error.message}。恢复连接后才能确认。</Message>}
        <fieldset className="fc-approval-fields" disabled={stale || !!error}>{content}</fieldset>
        {action.error && <Message error>{action.error}</Message>}
      </>}
    </Modal>
  </>
}

export function RevisionStatus({ detail, changed }: { detail: TaskGroupDetail; changed: () => Promise<unknown> }) {
  const { task } = detail
  const action = useMutation(changed)
  const job = task.planning
  if (!task.pending_revision && !(job?.base_hash && job.base_hash === detail.plan?.hash && ['queued', 'running', 'failed'].includes(job.state))) return null
  const failed = !task.pending_revision && job?.state === 'failed'
  return <div className="fc-approval-bar fc-revision-status">
    <div className="fc-approval-bar-head"><strong>
      {task.pending_revision ? detail.pending_plan ? `主计划 v${detail.pending_plan.revision} 待确认` : '正在读取修订计划' : taskStatus(task)}
      {!task.pending_revision && job?.state === 'running' && job.started_at && <RevisionElapsed key={job.id} started={job.started_at} />}
    </strong>
      {failed ? <Button size="sm" variant="outline" disabled={action.busy} onClick={() => {
        void action.mutate('POST task-groups/:id/plan-requests', { id: task.id, body: {
          expected_version: task.version, feedback: job.feedback, attachment_ids: job.attachment_ids, intent: 'retry',
        } })
      }}>重新修订</Button> : <Button size="sm" variant="outline" disabled={action.busy} onClick={() => {
        void action.mutate('POST task-groups/:id/revision-cancel', { id: task.id, body: { expected_version: task.version } })
      }}>放弃本次修订</Button>}
    </div>
    {failed && <details open><summary>失败原因</summary><p>{job.error || '历史记录未保存具体原因。'}</p></details>}
    {action.error && <Message error>{action.error}</Message>}
  </div>
}
