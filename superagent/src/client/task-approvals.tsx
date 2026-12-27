/** Shared approval contents and the task-scoped group chat approval inbox. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import { Button, Icon, Input, Modal, Select } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import { codexSpeedLabel } from './codex-speed.tsx'
import { roleName } from '../cluster/configuration-model.ts'
import { acceptanceText, independentVerification, MAX_PLAN_WORKERS, taskStatus, taskTitle, writePaths, type ExecutionScope, type NativeRequest, type PlanRevision, type TaskGroupDetail } from '../cluster/model.ts'
import { artifactLabel, hasIndependentReview } from './task-delivery.tsx'
import { projectEnvironmentLabel } from './project-environment.tsx'
import { permissionLabel } from '../cluster/workflow-permissions.ts'
import { useTaskLive } from './task-live.tsx'

export function EnvelopeEditor({ detail, changed, onBusyChange }: { detail: TaskGroupDetail; changed: () => Promise<unknown>; onBusyChange?: (busy: boolean) => void }) {
  const scope = detail.envelope ?? detail.plan?.execution
  const [runtime, setRuntime] = useState<ExecutionScope['runtime']>(scope?.runtime ?? 'agent_profiles')
  const [directory, setDirectory] = useState(scope?.working_directory ?? '')
  const [tools, setTools] = useState(scope?.tools[0] ?? 'native')
  const [external, setExternal] = useState(detail.envelope?.external_data ?? '仅将当前任务资料与批准项目内容发送给所选模型；其他外传须另行确认')
  const [network, setNetwork] = useState(detail.task.network_access === false ? false : scope?.network_access ?? true)
  const [workers, setWorkers] = useState(scope?.max_workers ?? 1)
  const { call } = usePanel(), profiles = usePoll(() => call('GET runtime-profiles'), [])
  const projects = usePoll(() => call('GET projects'), []), project = projects.data?.find(item => item.id === detail.task.project_id)
  const action = useMutation(changed)
  useEffect(() => { onBusyChange?.(action.busy) }, [action.busy, onBusyChange])
  return <form className="fc-form" onSubmit={event => { event.preventDefault(); void action.mutate('PUT task-groups/:id/execution', { id: detail.task.id,
    body: { expected_version: detail.task.version, runtime, working_directory: directory, tools: [tools], network_access: network, external_data: external, max_workers: workers } }) }}>
    <h3>准备执行范围</h3>
    <p>项目执行环境：{projectEnvironmentLabel(project?.environment)}</p>
    <Message>确认后，各工作项使用已保存的 Agent 配置和运行时原生工具。缺少入口或能力时会显示具体原因。</Message>
    <div className="fc-form-grid"><label>执行入口<Select value={runtime}
      options={[{ value: 'agent_profiles', label: '按各 Agent 的运行时配置' }, ...(profiles.data?.map(profile => ({ value: profile.id, label: profile.label })) ?? [])]}
      onChange={next => setRuntime(next as ExecutionScope['runtime'])} /></label>
      <label>后台并发上限<Input type="number" min={1} max={MAX_PLAN_WORKERS} required value={workers} onChange={event => setWorkers(Number(event.target.value))} /></label></div>
    <label>工作目录<Input required value={directory} placeholder="C:\Projects\your-project" onChange={event => setDirectory(event.target.value)} /></label>
    <label>允许的工具<Select value={tools}
      options={[{ value: 'native', label: '运行时原生工具（含已配置的 MCP 与插件）' }, { value: 'native-read-only', label: '运行时原生工具 · 只读模式' }]}
      onChange={setTools} /></label>
    <label><input type="checkbox" checked={network} disabled={detail.task.network_access === false} onChange={event => setNetwork(event.target.checked)} />允许工具联网并使用已配置的 MCP / 插件</label>
    <small>禁网工具按运行时限制。Claude 在本机 / Conda 下支持项目内文件读取、搜索及按授权编辑，命令和联网集成不启用；Codex 保留原生沙箱内的文件与命令工具。</small>
    <label>对外数据范围<textarea required rows={3} value={external} maxLength={2000} onChange={event => setExternal(event.target.value)} /></label>
    {action.error && <Message error>{action.error}</Message>}
    <div className="fc-actions"><Button variant="primary" type="submit" disabled={action.busy || !profiles.data}>保存范围并审阅</Button></div>
  </form>
}
type ReviewData = Pick<TaskGroupDetail, 'plan' | 'envelope' | 'delivery' | 'previous_plan' | 'previous_envelope'> & {
  task?: Pick<TaskGroupDetail['task'], 'goal' | 'permission_mode'>
  active_work?: number
}
export function Scope({ detail, showBindings = true }: { detail: ReviewData; showBindings?: boolean }) {
  const envelope = detail.envelope ?? detail.plan?.execution
  if (!envelope) return null
  const environment = envelope.environment
  return <><dl className="fc-scope">
    <div><dt>操作权限</dt><dd>{permissionLabel(envelope.permission_mode ?? detail.task?.permission_mode)}</dd></div>
    <div><dt>执行入口</dt><dd>{envelope.runtime === 'agent_profiles' ? '按各 Agent 配置' : envelope.runtime}</dd></div>
    <div><dt>工作目录</dt><dd>{envelope.working_directory}</dd></div>
    <div><dt>执行环境</dt><dd>{projectEnvironmentLabel(environment)}</dd></div>
    {environment && environment.kind !== 'local' && <div><dt>环境程序</dt><dd>{environment.executable}</dd></div>}
    {environment?.kind === 'docker' && <div><dt>容器 ID</dt><dd>{environment.container_id}</dd></div>}
    <div><dt>工具权限</dt><dd>{envelope.tools.join('、') || '未授权工具'}</dd></div>
    <div><dt>工具网络</dt><dd>{envelope.network_access ? '允许' : '未授权额外网络访问'}</dd></div>
    <div><dt>对外数据</dt><dd>{envelope.external_data}</dd></div>
    <div><dt>后台并发上限</dt><dd>{envelope.max_workers}</dd></div>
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

export function PlanOverview({ detail }: { detail: ReviewData }) {
  const { plan, task } = detail
  if (!plan) return null
  const scope = detail.envelope ?? plan.execution
  const writes = [...new Set(plan.steps.flatMap(step => writePaths(step, scope?.tools.includes('native-read-only'))))]
  const reused = new Set(plan.steps.flatMap(step => step.reuse_artifact_ids ?? []))
  const references = [...new Set(plan.steps.flatMap(step => step.reference_artifact_ids ?? []))].filter(id => !reused.has(id))
  return <dl className="fc-scope fc-plan-overview">
    <div><dt>业务目标</dt><dd>{plan.goal ?? task?.goal ?? '历史计划未单独记录'}</dd></div>
    <div><dt>交付物</dt><dd>{plan.deliverables?.join('、') || '见各步骤验收标准'}</dd></div>
    {!!reused.size && <div><dt>本轮复用成果</dt><dd>{artifactNames([...reused], detail.delivery)}</dd></div>}
    {!!references.length && <div><dt>历史参考资料</dt><dd>{artifactNames(references, detail.delivery)} · 不纳入本轮验收和交付</dd></div>}
    {!!plan.constraints?.length && <div><dt>业务约束</dt><dd>{plan.constraints.join('\n')}</dd></div>}
    <div><dt>写入范围</dt><dd>{writeRange(writes)}</dd></div>
    {scope && <><div><dt>操作权限</dt><dd>{permissionLabel(scope.permission_mode ?? task?.permission_mode)} · {scope.tools.join('、') || '未授权工具'}</dd></div>
      <div><dt>工具联网</dt><dd>{scope.network_access ? '允许' : '不允许'}</dd></div>
      <div><dt>外部数据</dt><dd>{scope.external_data}</dd></div></>}
    {plan.approach && <div><dt>技术路线</dt><dd>{plan.approach}</dd></div>}
  </dl>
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

const valueText = (value: unknown): string => value == null ? '未设定' : typeof value === 'boolean' ? value ? '允许' : '不允许'
  : Array.isArray(value) ? value.map(valueText).join('、') || '无' : typeof value === 'object' ? JSON.stringify(value) : String(value)

function RevisionItems({ plan, prior }: { plan: PlanRevision; prior: PlanRevision }) {
  const change = plan.changes!
  const previous = new Map(prior.steps.map(step => [step.id, step]))
  const changed = new Set(change.changed)
  const revised = plan.steps.filter(step => changed.has(step.id) && previous.has(step.id))
  const groups = [
    ['保留', change.preserved],
    ['修改', revised.filter(step => !independentVerification(step)).map(step => step.id)],
    ['新增', plan.steps.filter(step => !previous.has(step.id)).map(step => step.id)],
    ['取消', change.removed],
    ['复验', revised.filter(independentVerification).map(step => step.id)],
  ] as const
  const actions = { keep: '保留', modify: '修改', reverify: '复验' }
  const sessions = { new: '新建会话', resume: '必须接续原会话', prefer_resume: '优先接续，安全核查通过后允许新建' }
  return <>
    <dl className="fc-scope" aria-label="修订工作项">{groups.map(([label, ids]) =>
      <div key={label}><dt>{label}</dt><dd>{ids?.join('、') || '无'}</dd></div>)}</dl>
    {change.actions?.map(item => <p key={item.step_id}>
      {actions[item.action]} {item.step_id}
      {item.source_step_id && item.source_step_id !== item.step_id
        ? ' · 旧版跨项接续指令已停用，请重新修订'
        : item.session && ' · ' + sessions[item.session]}{item.reason && ' · ' + item.reason}
    </p>)}
    {plan.steps.some(step => !previous.has(step.id)) && <p>每个新增工作项均新建独立会话。</p>}
    {!!change.downstream.length && <p>关联下游 · {change.downstream.join('、')}</p>}
  </>
}

export function PlanChanges({ detail, plan }: { detail: ReviewData; plan: PlanRevision }) {
  const { previous_plan: prior, previous_envelope: previous, envelope } = detail
  if (!prior) return null
  const diff = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b)
  const changed = [], lines: string[] = []
  const add = (name: string, old: unknown, next: unknown) => lines.push(name + ' · ' + valueText(old) + ' → ' + valueText(next))
  for (const [key, name] of [['goal', '业务目标'], ['deliverables', '交付物'], ['approach', '技术路线'], ['constraints', '业务约束']] as const)
    if (diff(prior[key], plan[key])) { changed.push(name); add(name, prior[key], plan[key]) }
  const before = previous ?? prior.execution, after = envelope ?? plan.execution
  for (const [key, name] of [['working_directory', '工作目录'], ['environment', '执行环境'], ['runtime', '执行入口'], ['permission_mode', '操作权限'],
    ['tools', '工具权限'], ['network_access', '联网'], ['external_data', '对外数据'], ['max_workers', '并发上限']] as const)
    if (diff(before?.[key], after?.[key])) { changed.push(name); add(name, before?.[key], after?.[key]) }
  for (const step of plan.steps) {
    const initial = previous?.bindings?.find(item => item.step_id === step.id)?.configuration
    const next = envelope?.bindings?.find(item => item.step_id === step.id)?.configuration
    const old = prior.steps.find(item => item.id === step.id)
    if (!old) changed.push('新增 ' + step.id)
    else if (diff(step, old)) {
      const fields = []
      for (const [key, name] of [['title', '步骤'], ['phase', '阶段'], ['role', '角色'], ['agent_id', '成员'], ['depends_on', '依赖'], ['acceptance', '验收'],
        ['duty', '工作职责'], ['exclusive_resources', '独占资源'], ['acceptance_items', '验收场景'], ['requires_acceptance', '启动条件'],
        ['release_after_verification', '验收后释放'],
        ['input_files', '输入'], ['output_files', '输出'], ['write_paths', '写入'], ['reuse_artifact_ids', '复用'], ['reference_artifact_ids', '参考资料'], ['references', '历史引用']] as const) {
        // A legacy plan can name only a role. Compare the member that was actually authorized.
        const a = key === 'agent_id' ? old.agent_id ?? initial?.agent.id : old[key]
        const b = key === 'agent_id' ? step.agent_id ?? next?.agent.id : step[key]
        if (key === 'reference_artifact_ids' || key === 'reuse_artifact_ids' || key === 'release_after_verification' ? diff(a ?? [], b ?? []) : diff(a, b)) {
          fields.push(name)
          add(step.id + ' ' + name, a, b)
        }
      }
      if (fields.length) changed.push(`调整 ${step.id}（${fields.join('、')}）`)
    }
    if (old && diff(initial, next)) {
      changed.push(step.id + ' 成员配置')
      const label = (config?: typeof initial) => config && [config.agent.name, config.agent.id, config.agent.runtime,
        config.agent.model || config.runtime.model, '配置 v' + config.agent.version].filter(Boolean).join(' · ')
      add(step.id + ' 成员配置', label(initial), label(next))
    }
  }
  for (const step of prior.steps) if (!plan.steps.some(item => step.id === item.id)) changed.push('移除 ' + step.id)
  const change = plan.changes?.base_hash === prior.hash ? plan.changes : undefined
  return <div className="fc-plan-modal-wait fc-revision-changes">
    {change && <>
      <p><strong>修订原因</strong> · {change.reason}</p>
      <RevisionItems plan={plan} prior={prior} />
      {!!change.remove_acceptance_ids?.length && <p>移除验收条件 · {change.remove_acceptance_ids.join('、')}</p>}
      {change.links.map((link, i) => <p key={i}>{!link.to.length ? '取消' : link.from.length > 1 ? '合并' : link.to.length > 1 ? '拆分' : '替换'}
        {' · ' + link.from.join('、')}{!!link.to.length && ' → ' + link.to.join('、')}</p>)}
    </>}
    <strong>与 v{prior.revision} 相比</strong> · {changed.join('、') || '目标、步骤和执行范围一致'}
    {lines.map((line, index) => <p key={index}>{line}</p>)}
    <details><summary>对照 v{prior.revision} 原文</summary>
      <PlanOverview detail={{ plan: prior, envelope: previous, delivery: detail.delivery }} />
      {prior.steps.map(step => <div key={step.id}>
        <p className="fc-preserve">{step.id} · {step.title} · {step.agent_id ?? roleName(step.role)} · {acceptanceText(step)}</p>
        {!!step.depends_on.length && <p>依赖 · {step.depends_on.join('、')}</p>}
        {!!step.input_files?.length && <p>输入 · {step.input_files.map(file => file.path + '（' + file.from_step + '）').join('、')}</p>}
        {!!step.output_files?.length && <p>输出 · {step.output_files.join('、')}</p>}
        <p>写入 · {writeRange(writePaths(step, before?.tools.includes('native-read-only')))}</p>
        <StepArtifacts delivery={detail.delivery} reused={step.reuse_artifact_ids} references={step.reference_artifact_ids} />
      </div>)}
      <Scope detail={{ plan: prior, envelope: previous }} />
    </details>
  </div>
}

/** Only a click on this revision's explicit new-session action may acknowledge a restart. */
export function PlanApprovalButton({ plan, busy, disabled, execution, approve }: {
  plan?: PlanRevision; busy: boolean; disabled: boolean; execution?: boolean; approve: (restart?: true) => void
}) {
  const fresh = !!plan?.restart_review?.length
  return <Button variant="primary" disabled={busy || disabled} onClick={() => approve(fresh ? true : undefined)}>
    {busy ? '正在提交…' : fresh ? '确认并新建会话执行' : execution ? '授权并开始执行' : '确认计划并开始执行'}
  </Button>
}

/** Only render the snapshots that the review action submits, never live agent defaults. */
export function PlanReview({ detail }: { detail: ReviewData }) {
  const { plan, envelope } = detail
  if (!plan || !envelope) return <Scope detail={detail} />
  const readOnly = envelope.tools.includes('native-read-only')
  const generated = plan.generated_by
  return <section className="fc-plan-modal-body fc-plan-review">
    {!!plan.restart_review?.length && <Message>
      {plan.restart_review.map(row => row.step_id).join('、')} 的原进程已退出，后续尝试在文件交接时中断，未启动新回合。首次执行仍有操作结果待核实。确认后将为这些工作项签发新授权并新建会话，旧授权保持撤销。
      <details><summary>查看历史操作记录</summary>{plan.restart_review.map(row =>
        <p key={row.step_id}>{row.step_id} · 未结 {row.pending} · 结果未知 {row.unknown}</p>)}</details>
    </Message>}
    <div className="fc-plan-modal-hero">
      <div className="fc-plan-modal-hero-title"><strong>正式执行计划 v{plan.revision}</strong>
        {generated && <span>{generated.role === 'planner' ? '规划 Agent ' : '总控'}定稿 · {generated.runtime}</span>}</div>
      <PlanOverview detail={detail} />
      <strong>{plan.steps.some(independentVerification) ? '本轮已安排独立验收。' : '本轮未安排独立验收。'}</strong>
    </div>
    {!!detail.active_work && <Message>当前有 {detail.active_work} 个在途工作项。{plan.changes ? '未受影响的分支继续执行。替代操作须等待原操作确认退出。' : '批准后将停止旧版工作项，待旧写入停止后再启动新版。'}</Message>}
    <PlanChanges detail={detail} plan={plan} />
    <details className="fc-plan-modal-extra"><summary>执行环境、权限与并发上限（{envelope.max_workers}）</summary><Scope detail={detail} showBindings={false} /></details>
    <ol className="fc-plan-modal-steps" aria-label="正式计划步骤">{plan.steps.map((step, index) => {
      const binding = envelope.bindings?.find(binding => binding.step_id === step.id)
      const config = binding?.configuration, delegation = binding?.native_delegation
      return <li key={step.id}>
        <div className="fc-plan-modal-step-head"><strong>#{index + 1} {step.title}</strong></div>
        <p className="fc-plan-modal-step-meta">{step.phase && step.phase + ' · '}{step.id} · {roleName(step.role)}{step.duty === 'document' && ' · 文档制作'} · {config ? `${config.agent.name}（${config.agent.id}）` : step.agent_id ?? '未保存成员快照'}
          {step.depends_on.length ? ` · 依赖 ${step.depends_on.join('、')}` : ' · 无前置依赖'}</p>
        {config && <p className="fc-plan-modal-step-meta">{config.agent.runtime} · {config.agent.model || config.runtime.model || '原生默认模型'} · 配置版本 {config.agent.version}
          {config.agent.reasoning_effort && ' · 推理强度 ' + config.agent.reasoning_effort}
          {config.agent.runtime === 'codex_app_server' && ' · 速度设置 ' + codexSpeedLabel(config.agent.service_tier)}
          {!!config.agent.skills?.length && ' · Skill ' + config.agent.skills.map(skill => skill.name).join('、')}</p>}
        <p className="fc-plan-modal-io">原生子 Agent · {delegation?.enabled
          ? `原审批允许 1 层只读核查，最多并行 ${delegation.max_children} 个。AGENTS 已移除该工具。`
          : delegation?.reason ?? '本次批准未开放'}</p>
        <p className="fc-plan-modal-io">输入文件 · {step.input_files?.map(file => file.path + '（来自 ' + file.from_step + '）').join('、') || '无上游文件'}</p>
        <p className="fc-plan-modal-io">输出文件 · {step.output_files?.join('、') || '无'}</p>
        <p className="fc-plan-modal-io">写入范围 · {writeRange(writePaths(step, readOnly))}</p>
        {!!step.exclusive_resources?.length && <p className="fc-plan-modal-io">独占资源 · {step.exclusive_resources.join('、')}</p>}
        <StepArtifacts delivery={detail.delivery} reused={step.reuse_artifact_ids} references={step.reference_artifact_ids} />
        {!!step.references?.length && <details><summary>历史引用</summary>{step.references.map((ref, i) => <p key={i}>{ref.source_task_id} · #{ref.source_ids.join('、')} · {ref.text}</p>)}</details>}
        <p className="fc-plan-modal-acceptance fc-preserve"><span>验收标准 · </span>{acceptanceText(step)}</p>
      </li>
    })}</ol>
    <details className="fc-hash"><summary>计划与执行范围指纹</summary><code>{plan.hash}{'\n'}{envelope.hash}</code></details>
  </section>
}
export function NativeRequestCard({ request, detail, changed, onBusyChange }: { request: NativeRequest; detail: TaskGroupDetail; changed: () => Promise<unknown>; onBusyChange?: (busy: boolean) => void }) {
  const action = useMutation(changed), [answers, setAnswers] = useState<Record<string, string>>({})
  useEffect(() => { onBusyChange?.(action.busy) }, [action.busy, onBusyChange])
  const userInput = request.method === 'item/tool/requestUserInput'
  const originals = (request.params.questions ?? []) as { id: string; options?: { label: string }[] }[]
  const questions = request.communication?.questions ?? []
  const respond = (decision: 'approve' | 'reject') => action.mutate('POST task-groups/:id/native-requests/:request/respond', { id: detail.task.id, request: request.id,
    body: { expected_version: detail.task.version, decision, ...questions.length ? { answers: Object.fromEntries(questions.map(question => [question.id, [answers[question.id] ?? '']])) } : {} } })
  return <section className="fc-card"><h3>{userInput ? '总控需要你的补充' : '操作权限确认'}</h3>
    {userInput ? <p>{request.communication?.reply ?? (request.communication?.state === 'failed' ? '总控暂时无法整理问题，请通过反馈调整继续。' : '总控正在整理工作项的问题…')}</p>
      : <><p>{request.method}</p><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(request.params, null, 2)}</pre></>}
    {questions.map(question => <label key={question.id}>{question.question}<Input value={answers[question.id] ?? ''} onChange={event => setAnswers({ ...answers, [question.id]: event.target.value })} placeholder={originals.find(item => item.id === question.id)?.options?.map(option => option.label).join(' / ')} /></label>)}
    {(!userInput || request.communication?.state === 'ready') && <div className="fc-actions"><Button variant="outline" disabled={action.busy} onClick={() => { void respond('reject') }}>{userInput ? '取消回答' : '拒绝'}</Button><Button variant="primary" disabled={action.busy || questions.some(question => !answers[question.id]?.trim())} onClick={() => { void respond('approve') }}>{userInput ? '回复总控' : '允许本次操作'}</Button></div>}
    {action.error && <Message error>{action.error}</Message>}</section>
}


type RequestKind = 'plan' | 'execution' | 'prepare' | 'native'
interface ChatRequest { key: string; title: string; kind: RequestKind; request?: NativeRequest }
function pendingRequests(detail: TaskGroupDetail): ChatRequest[] {
  const { task, plan, envelope } = detail
  if (task.stage === 'cancelling' || !task.pending_revision && ['cancelled', 'completed', 'replied', 'self_checked'].includes(task.stage)) return []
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
  for (const request of detail.native_requests ?? []) if (request.state === 'pending')
    requests.push({ key: `native:${request.id}`, kind: 'native', request,
      title: request.method === 'item/tool/requestUserInput' ? '总控需要你的补充' : '总控请求操作权限' })
  return requests
}

/** Only the selected conversation opens requests; a reviewed version is never silently replaced. */
export function ChatApprovals({ id, changed }: { id: string; changed: () => Promise<unknown> }) {
  const { data: active, error, reload } = useTaskLive(id)
  const data = active && approvalDetail(active)
  const [review, setReview] = useState<{ item: ChatRequest; detail: TaskGroupDetail }>()
  const [childBusy, setChildBusy] = useState(false), seen = useRef(new Set<string>())
  const action = useMutation(async () => { await reload(); await changed() })
  const requests = data?.task.id === id ? pendingRequests(data) : []
  const current = requests.find(item => item.key === review?.item.key)
  useEffect(() => {
    if (review) {
      // Native calls expire on completion, cancellation or a reply from another client.
      if (review.item.kind === 'native' && !current && !childBusy) setReview(undefined)
      return
    }
    const item = requests.find(item => !seen.current.has(item.key))
    if (item && data) { seen.current.add(item.key); setReview({ item, detail: data }) }
  }, [data, review, childBusy])
  const busy = action.busy || childBusy
  const stale = !!review && (!current || !data || reviewChanged(data, review.detail))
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
  async function answered() { await reload(); await changed(); setChildBusy(false); setReview(undefined) }
  let content: ReactNode
  if (review) {
    const { detail, item } = review
    if (item.kind === 'native') content = <NativeRequestCard key={item.key} request={current?.request ?? item.request!} detail={detail} changed={answered} onBusyChange={setChildBusy} />
    else if (item.kind === 'prepare') content = <EnvelopeEditor key={item.key} detail={detail} changed={answered} onBusyChange={setChildBusy} />
    else if (item.kind === 'plan' || item.kind === 'execution') content = <>
      <p>{item.kind === 'plan' ? '本次同时确认计划与以下执行范围、Agent 配置。确认后开始执行。' : '本次授权以下执行范围与 Agent 配置。确认后将启动原生工具执行。'}</p>
      <PlanReview detail={detail} />
    </>
  }
  return <>
    {active && !active.pending_plan && <RevisionStatus detail={active} changed={reload} />}
    {!!requests.length && <div className="fc-chat-approvals" aria-label="群聊待确认请求">{requests.map(item => <div className="fc-approval-bar" key={item.key}>
      <div className="fc-approval-bar-head">
        <strong className="fc-approval-bar-title"><Icon name="shield" size={16} /> {active?.pending_plan && item.kind === 'plan' ? `主计划 v${active.pending_plan.revision} 待确认` : item.title}</strong>
        {active?.task.pending_revision && item.kind !== 'native' && <Button variant="outline" size="sm" disabled={busy || !!error}
          onClick={() => { void action.mutate('POST task-groups/:id/revision-cancel', { id, body: { expected_version: active.task.version } }) }}>放弃本次修订</Button>}
        <Button variant="primary" size="sm" disabled={busy} onClick={() => { if (data) { seen.current.add(item.key); setReview({ item, detail: data }) } }}>{active?.pending_plan && item.kind === 'plan' ? '查看并确认' : '查看请求'}</Button>
      </div>
      {data && (item.kind === 'plan' || item.kind === 'execution') && <div className="fc-approval-bar-pills">
        <span className="fc-approval-pill is-primary">{data.plan ? `计划 v${data.plan.revision}` : `任务 v${data.task.version}`}</span>
        {data.plan && <span className="fc-approval-pill">{data.plan.steps.length} 个工作项</span>}
        {data.plan && <span className={'fc-approval-pill' + (hasIndependentReview(data) ? ' is-verified' : '')}>{hasIndependentReview(data) ? '已安排独立验收' : '未安排独立验收'}</span>}
        {data.envelope && <span className="fc-approval-pill">权限：{permissionLabel(data.envelope.permission_mode ?? data.task.permission_mode)}</span>}
      </div>}
    </div>)}{!review && action.error && <Message error>{action.error}</Message>}</div>}
    <Modal open={!!review} title={review?.item.title ?? '权限请求'} closeLabel="稍后处理" className="fc-dialog"
      onClose={() => { if (!busy) setReview(undefined) }} footer={<>
        <Button variant="outline" disabled={busy} onClick={() => setReview(undefined)}>稍后处理</Button>
        {(review?.item.kind === 'plan' || review?.item.kind === 'execution') && <>
          <Button variant="outline" disabled={busy || stale || !!error} onClick={() => { void decide('reject') }}>{review.detail.task.pending_revision ? '拒绝本次修订' : '退回修改'}</Button>
          <PlanApprovalButton plan={review.detail.plan} busy={busy} disabled={stale || !!error} execution={review.item.kind === 'execution'}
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

function RevisionElapsed({ started }: { started: string }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const duration = now - Date.parse(started)
  return Number.isFinite(duration) ? <>，已用时 {Math.max(0, Math.floor(duration / 1000))} 秒</> : null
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
