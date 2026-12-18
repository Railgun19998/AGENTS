/** Shared approval contents and the task-scoped group chat approval inbox. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import { Button, Icon, Input, Modal } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import { roleName } from '../cluster/configuration-model.ts'
import { taskTitle, type ExecutionScope, type NativeRequest, type TaskGroupDetail } from '../cluster/model.ts'
import { projectEnvironmentLabel } from './project-environment.tsx'
import { permissionLabel } from '../cluster/workflow-permissions.ts'
import { useTaskLive } from './task-live.tsx'

export function EnvelopeEditor({ detail, changed, onBusyChange }: { detail: TaskGroupDetail; changed: () => Promise<unknown>; onBusyChange?: (busy: boolean) => void }) {
  const scope = detail.envelope ?? detail.plan?.execution
  const [runtime, setRuntime] = useState<ExecutionScope['runtime']>(scope?.runtime ?? 'agent_profiles')
  const [directory, setDirectory] = useState(scope?.working_directory ?? '')
  const [tools, setTools] = useState(scope?.tools[0] ?? 'native')
  const [external, setExternal] = useState(detail.envelope?.external_data ?? '仅将当前任务资料与批准项目内容发送给所选模型；其他外传须另行确认')
  const [network, setNetwork] = useState(scope?.network_access ?? true)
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
    <div className="fc-form-grid"><label>执行入口<select value={runtime} onChange={event => setRuntime(event.target.value as ExecutionScope['runtime'])}><option value="agent_profiles">按各 Agent 的运行时配置</option>{profiles.data?.map(profile => <option key={profile.id} value={profile.id}>{profile.label}</option>)}</select></label>
      <label>后台并发上限<Input type="number" min={1} max={8} required value={workers} onChange={event => setWorkers(Number(event.target.value))} /></label></div>
    <label>工作目录<Input required value={directory} placeholder="C:\Projects\your-project" onChange={event => setDirectory(event.target.value)} /></label>
    <label>允许的工具<select value={tools} onChange={event => setTools(event.target.value)}><option value="native">运行时原生工具（含已配置的 MCP 与插件）</option><option value="native-read-only">运行时原生工具 · 只读模式</option></select></label>
    <label><input type="checkbox" checked={network} onChange={event => setNetwork(event.target.checked)} />允许工具联网并使用已配置的 MCP / 插件</label>
    <small>禁网工具按运行时限制。Claude 在本机 / Conda 下支持项目内文件读取、搜索及按授权编辑，命令和联网集成不启用；Codex 保留原生沙箱内的文件与命令工具。</small>
    <label>对外数据范围<textarea required rows={3} value={external} maxLength={2000} onChange={event => setExternal(event.target.value)} /></label>
    {action.error && <Message error>{action.error}</Message>}
    <div className="fc-actions"><Button variant="primary" type="submit" disabled={action.busy || !profiles.data}>保存范围并审阅</Button></div>
  </form>
}
export function Scope({ detail }: { detail: TaskGroupDetail }) {
  const source = detail.envelope ?? detail.plan?.execution
  if (!source) return null
  const envelope = detail.task.permission_mode === 'full' ? { ...source, tools: ['native'], network_access: true } : source
  return <><dl className="fc-scope"><div><dt>操作权限</dt><dd>{permissionLabel(detail.task.permission_mode)}</dd></div><div><dt>执行入口</dt><dd>{envelope.runtime === 'agent_profiles' ? '按各 Agent 配置' : envelope.runtime}</dd></div><div><dt>工作目录</dt><dd>{envelope.working_directory}</dd></div><div><dt>执行环境</dt><dd>{projectEnvironmentLabel(envelope.environment)}</dd></div><div><dt>工具权限</dt><dd>{envelope.tools.join('、') || '未授权工具'}</dd></div><div><dt>工具网络</dt><dd>{envelope.network_access ? '允许' : '未授权额外网络访问'}</dd></div><div><dt>对外数据</dt><dd>{envelope.external_data}</dd></div><div><dt>后台并发上限</dt><dd>{envelope.max_workers}</dd></div></dl>
    {!envelope.network_access && envelope.environment?.kind !== 'docker' && detail.envelope?.bindings?.some(binding => binding.configuration.agent.runtime === 'claude_cli') && <p>Claude 工具禁网：仅提供项目内文件工具；命令、网页、MCP 与插件未启用。模型通信仍可用。</p>}
    {detail.envelope?.bindings?.map(binding => <p key={binding.step_id}>{binding.step_id}：{binding.configuration.agent.name} · {binding.configuration.agent.runtime} · {binding.configuration.agent.model || binding.configuration.runtime.model || '原生默认模型'} · 配置版本 {binding.configuration.agent.version}</p>)}</>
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
  if (['cancelling', 'cancelled', 'completed', 'replied', 'self_checked'].includes(task.stage)) return []
  const requests: ChatRequest[] = []
  if (task.stage === 'awaiting_plan_approval' && plan)
    requests.push(envelope ? { key: `plan:${plan.hash}:${envelope.hash}:${task.version}`, kind: 'plan', title: '总控请求确认计划与执行范围' }
      : { key: `prepare:${plan.hash}:${task.version}`, kind: 'prepare', title: '总控请求准备执行范围' })
  if (task.stage === 'preparing_execution')
    requests.push({ key: `prepare:${plan?.hash}:${task.version}`, kind: 'prepare', title: '总控请求准备执行范围' })
  if (task.stage === 'awaiting_execution_approval' && envelope)
    requests.push({ key: `execution:${envelope.hash}:${task.version}`, kind: 'execution', title: '总控请求执行授权' })
  for (const request of detail.native_requests ?? []) if (request.state === 'pending')
    requests.push({ key: `native:${request.id}`, kind: 'native', request,
      title: request.method === 'item/tool/requestUserInput' ? '总控需要你的补充' : '总控请求操作权限' })
  return requests
}

/** Only the selected conversation opens requests; a reviewed version is never silently replaced. */
export function ChatApprovals({ id, changed }: { id: string; changed: () => Promise<unknown> }) {
  const { data, error, reload } = useTaskLive(id)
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
  const stale = !!review && (!current || data?.task.version !== review.detail.task.version)
  async function decide(decision: 'approve' | 'reject') {
    if (!review || busy || stale || error) return
    const { detail, item } = review
    if (item.kind !== 'plan' && item.kind !== 'execution') return
    const result = await action.mutate('POST task-groups/:id/approvals', { id, body: { expected_version: detail.task.version,
      stage: item.kind, target_hash: item.kind === 'plan' ? detail.plan!.hash : detail.envelope!.hash, decision,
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
      <p>{detail.plan?.steps.some(step => step.role === 'verifier') ? '本轮已安排独立验收。' : '本轮未安排独立验收。'}</p>
      {detail.plan?.steps.some(step => step.reuse_artifact_ids?.length) && <p>本轮复用成果：{[...new Set(detail.plan.steps.flatMap(step => step.reuse_artifact_ids ?? []))].map(id => {
        const artifact = detail.delivery?.artifacts.find(item => item.id === id)
        return artifact ? `${artifact.name}（版本 ${artifact.revision}）` : '成果版本不可用'
      }).join('、')}</p>}
      <ol className="fc-plan">{detail.plan?.steps.map(step => <li key={step.id}><div><strong>{step.title}</strong><p>{roleName(step.role)} · {step.id}{step.depends_on.length ? ` · 依赖 ${step.depends_on.join('、')}` : ''}</p><p className="fc-preserve">验收：{step.acceptance}</p></div></li>)}</ol>
      <Scope detail={detail} /><code className="fc-hash">{item.kind === 'plan' ? `${detail.plan?.hash}\n${detail.envelope?.hash}` : detail.envelope?.hash}</code>
    </>
  }
  return <>
    {!!requests.length && <div className="fc-chat-approvals" aria-label="群聊待确认请求">{requests.map(item => <div className="fc-approval-bar" key={item.key}>
      <div className="fc-approval-bar-head">
        <strong className="fc-approval-bar-title"><Icon name="shield" size={16} /> {item.title}</strong>
        <Button variant="primary" size="sm" disabled={busy} onClick={() => { if (data) { seen.current.add(item.key); setReview({ item, detail: data }) } }}>查看请求</Button>
      </div>
      {data && (item.kind === 'plan' || item.kind === 'execution') && <div className="fc-approval-bar-pills">
        <span className="fc-approval-pill is-primary">版本 v{data.task.version}</span>
        {data.plan && <span className="fc-approval-pill">{data.plan.steps.length} 个工作项</span>}
        {data.plan && <span className={'fc-approval-pill' + (data.plan.steps.some(step => step.role === 'verifier') ? ' is-verified' : '')}>{data.plan.steps.some(step => step.role === 'verifier') ? '已安排独立验收' : '未安排独立验收'}</span>}
        {data.envelope && <span className="fc-approval-pill">权限：{permissionLabel(data.task.permission_mode)}</span>}
      </div>}
    </div>)}</div>}
    <Modal open={!!review} title={review?.item.title ?? '权限请求'} closeLabel="稍后处理" className="fc-dialog"
      onClose={() => { if (!busy) setReview(undefined) }} footer={<>
        <Button variant="outline" disabled={busy} onClick={() => setReview(undefined)}>稍后处理</Button>
        {(review?.item.kind === 'plan' || review?.item.kind === 'execution') && <>
          <Button variant="outline" disabled={busy || stale || !!error} onClick={() => { void decide('reject') }}>退回修改</Button>
          <Button variant="primary" disabled={busy || stale || !!error} onClick={() => { void decide('approve') }}>{action.busy ? '正在提交…' : review.item.kind === 'plan' ? '确认计划并开始执行' : '授权并开始执行'}</Button>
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
