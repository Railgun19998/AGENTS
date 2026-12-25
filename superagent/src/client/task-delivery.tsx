/** The user reviews the same immutable results and evidence that the host will confirm. */
import { useState } from 'react'
import { independentVerification, type TaskGroupDetail } from '../cluster/model.ts'
import { Button, Modal } from './controls.tsx'
import { Message } from './cluster-actions.tsx'
import type { DeliveryArtifact, TaskDeliveryState } from '../cluster/delivery-model.ts'

export function resultUrl(taskId: string, artifactId: string, action: 'preview' | 'download' | 'working', revision?: number, accepted = false) {
  const query = new URLSearchParams()
  if (revision !== undefined) query.set('revision', String(revision))
  if (accepted) query.set('accepted', '1')
  return `/orchestrator/api/task-groups/${encodeURIComponent(taskId)}/results/${encodeURIComponent(artifactId)}/${action}${query.size ? '?' + query : ''}`
}
const status = { passed: '通过', failed: '未通过', pending: '未验证', not_applicable: '不适用' }
const stageLabels = { passed: '通过', conditional: '有条件通过', rework: '需返工', blocked: '受阻' }
const environments = { real: '真实环境', device: '真机', simulation: '模拟', emulator: '模拟器' }
/** A single host-owned summary in chat, task details, and the existing files drawer. */
export function AcceptanceSummary({ detail, compact }: { detail: TaskGroupDetail; compact?: boolean }) {
  const state = detail.delivery, holds = detail.task.blocked_items ?? []
  const stages = state?.stages?.length ? state.stages : state?.manifest?.stages ?? []
  const events = state?.incidents?.filter(i => i.plan_hash === detail.plan?.hash) ?? []
  const open = state?.unresolved_incident_ids ?? []
  if (!stages.length && !holds.length && !events.length) return null
  const stale = currentDeliveryArtifacts(state).some(f => f.file && ['dirty', 'missing', 'checking'].includes(f.file.state))
  const scope = stale && state?.manifest ? '历史交付 · 当前版本待复核' :
    state?.manifest?.scope === 'engineering_candidate' ? '工程候选版本 · 尚待补验' :
    state?.manifest?.scope === 'full' ? '完整验收版本' : state?.manifest ? '历史交付' : '尚未具备交付条件'
  const title = (id: string) => detail.plan?.steps.find(s => s.id === id)?.title ?? id
  return <details className="fc-card fc-acceptance" open={!compact || !!holds.length || !!open.length || stages.some(s => s.conclusion !== 'passed')}>
    <summary><strong>阶段验收 · {scope}</strong>{!!open.length && <span> · {open.length} 处待核查</span>}</summary>
    {stages.map(stage => <section key={stage.ticket_id}>
      <strong>{stage.title} · {stageLabels[stage.conclusion]}</strong>
      <p>{stage.reason}。{stage.conclusion === 'passed' && state?.manifest ? '已纳入交付清单' : stage.next}。</p>
      {!!stage.affected.length && <p>影响 {stage.affected.join('、')}</p>}
      {stage.gaps.map(g => <p key={g.item_id}>{g.owner ? '待补验' : '必要项未通过'} · {g.outcome} · {g.reason}
        {g.owner && <> · {g.owner} 负责，{g.condition}后补验，约定节点 {title(g.due_step!)}</>}</p>)}
    </section>)}
    {holds.map((h, i) => <section key={h.ticket_id + i}><strong>{title(h.step_id)} · 暂停</strong>
      <p>{h.reason}</p>{!!h.affected_steps.length && <p>影响 {h.affected_steps.map(title).join('、')}</p>}
      <p>恢复条件 {h.resume_when}</p></section>)}
    {!!events.length && <details><summary>验收期间的文件变化 · {events.length} 项</summary>
      {events.map(i => <p key={i.id}>{i.kind === 'parallel' ? '并行产出' : i.kind === 'runtime' ? '运行记录' :
        open.includes(i.id) ? '待核查' : '已复核'} · {i.path} · {i.reason}</p>)}</details>}
  </details>
}
export function currentDeliveryArtifacts(state?: TaskDeliveryState): DeliveryArtifact[] {
  if (!state) return []
  const latest = new Map<string, DeliveryArtifact>()
  for (const artifact of state.artifacts) if (!state.archived_artifact_ids?.includes(artifact.id)) latest.set(artifact.path?.toLowerCase() ?? artifact.source_key ?? `report:${artifact.ticket_id}`, artifact)
  return state.manifest ? state.artifacts.filter(item => state.manifest!.artifact_ids.includes(item.id)) : [...latest.values()]
}
/** Supplemental verification tickets follow the frozen plan's original work items. */
export function hasIndependentReview(detail: TaskGroupDetail) {
  const steps = detail.plan?.steps
  return !!steps && (steps.some(independentVerification) || detail.work_items.slice(steps.length).some(item => item.role === 'verifier'))
}
export function DeliveryResults({ detail, compact = false }: { detail: TaskGroupDetail; compact?: boolean }) {
  const [preview, setPreview] = useState<DeliveryArtifact>()
  const state = detail.delivery
  if (!state) return <p>尚未登记交付成果。</p>
  const artifacts = currentDeliveryArtifacts(state)
  const independent = state.manifest ? state.manifest.verification !== 'not_requested' : hasIndependentReview(detail)
  const finished = !!(state.manifest?.completed_at || state.manifest?.confirmed_at)
  const stale = artifacts.some(artifact => artifact.file && ['dirty', 'missing', 'checking'].includes(artifact.file.state))
  return <div className={'fc-delivery-results' + (compact ? ' is-compact' : '')}>
    <AcceptanceSummary detail={detail} />
    {state.scenarios?.filter(s => s.plan_hash === detail.plan?.hash).map(s => <details key={s.id} className="fc-card">
      <summary>{s.item_id} · {environments[s.environment]} · {status[s.status]} · {s.cases} 个用例
        {!state.stages?.some(stage => stage.scenario_ids.includes(s.id)) && '（未用于当前结论）'}</summary>
      <p>{s.agent_id} · {s.method}</p><p>输入 {s.input} · 预期 {s.expected} · 实际 {s.actual}</p>
      <p>复现 {s.reproduce} · 未测 {s.untested}</p>
      <p>{s.artifact_ids.map(id => state.artifacts.find(a => a.id === id)).map(f => f && f.name + ' v' + f.revision).join('、')}</p>
      {s.review_reason && <p>{s.review_reason}</p>}
    </details>)}
    {state.legacy_import_issues?.map(issue => <Message key={issue.ticket_id}>{issue.message}</Message>)}
    {!state.artifacts.length && <p>尚未登记交付成果。</p>}
    <p>{finished && stale ? '任务历史上已完成，当前文件已变更或移除，旧验收不适用于当前文件。' : state.manifest?.scope === 'engineering_candidate' ? '工程成果已有独立通过记录，待补验能力不在本次通过范围内。' : finished ? independent ? '以下成果已通过独立验收，任务已完成。' : '任务已完成 · 未独立验收。自检情况见工作报告。' : state.manifest ? independent ? '以下成果已通过独立验收，正在自动完成任务。' : '成果已保存，正在自动完成任务 · 未独立验收。' : !artifacts.length && state.artifacts.length ? '本轮尚未登记新成果，历史成果保留如下。' : independent ? '以下成果已保存，仍需独立验收通过。' : '以下成果已保存，本轮计划未安排独立验收。'}</p>
    {state.rejection && <Message>{state.rejection}</Message>}
    {artifacts.map(artifact => {
      const checks = state.checks.filter(check => check.artifact_id === artifact.id && (state.manifest
        ? state.manifest.check_ids.includes(check.id) : check.plan_hash === detail.plan?.hash))
      const latestChecks = new Map(checks.filter(check => !check.review_reason).map(check => [check.ticket_id, check]))
      const outcome = checks.find(check => !check.review_reason && check.status === 'failed')
        ?? [...latestChecks.values()].find(check => check.status === 'pending')
        ?? [...latestChecks.values()].find(check => check.status === 'not_applicable') ?? [...latestChecks.values()].at(-1)
      const canPreview = /^(?:text\/|image\/|application\/(?:pdf|json)$)/.test(artifact.media_type)
      const unavailable = !!artifact.file && (artifact.file.invalidated_at !== undefined || ['dirty', 'missing', 'checking'].includes(artifact.file.state))
      const accepted = !unavailable && !!state.manifest && state.manifest.verification !== 'not_requested' && state.manifest.artifact_ids.includes(artifact.id) && outcome?.status === 'passed'
      return <section className="fc-card" key={artifact.id}>
        <div className="fc-result-file"><span><strong>{artifact.name}</strong><small>版本 {artifact.revision} · {(artifact.bytes / 1024).toFixed(1)} KiB · {artifact.file?.state === 'dirty' ? '文件已变更，旧验收对当前文件失效' : artifact.file?.state === 'missing' ? '原路径文件已移除' : artifact.file?.state === 'checking' ? artifact.file.error_code === 'editing' ? '正在接续编辑，暂停提供验收版本' : '正在复核，暂不能作为验收版本' : outcome ? status[outcome.status] : independent ? '待独立验收' : '未独立验收'}{artifact.file?.error_code === 'file_locked' ? ' · 文件被其他程序占用，请关闭后重试' : artifact.file?.error_code === 'denied' ? ' · 当前权限不允许读取' : ''}</small></span>
        <div className="fc-actions">{canPreview && <Button variant="outline" size="sm" onClick={() => setPreview(artifact)}>预览</Button>}
          {unavailable ? <span className="fc-muted">登记版本暂不可用</span> : <a href={resultUrl(detail.task.id, artifact.id, 'download', artifact.revision, !!artifact.file && accepted)} download={artifact.name}>{artifact.file ? accepted ? '下载验收版本' : '下载登记版本（未验收）' : '下载此版本'}</a>}
          {artifact.file && <a href={resultUrl(detail.task.id, artifact.id, 'working')} download={artifact.name}>下载当前工作版（未验收）</a>}</div></div>
        {checks.map(item => <details key={item.id}><summary>验收记录 · {status[item.status]}{unavailable || item.review_reason ? '（历史记录，当前文件未沿用）' : ''}</summary>
          <p>验证成员 {item.agent_id} · 检查编号 {item.id}</p><p className="fc-preserve">方法 {item.method}</p><p className="fc-preserve">证据 {item.evidence}</p>
          {item.review_reason && <p>复核原因 {item.review_reason}</p>}
          {item.review_of && <p>引用检查 {item.review_of.check_id} · 版本差异 {item.review_of.difference} · 独立确认 {item.review_of.rationale}</p>}</details>)}
        <details className="fc-hash"><summary>查看成果版本与来源</summary><code>{artifact.sha256}</code><p>工作项：{artifact.ticket_id} · 执行尝试：{artifact.assignment_id}</p></details>
      </section>
    })}
    {state.artifacts.some(item => !artifacts.some(current => current.id === item.id)) && <details><summary>历史成果版本</summary>
      {state.artifacts.filter(item => !artifacts.some(current => current.id === item.id)).map(item => <p key={item.id}>{item.name} · 版本 {item.revision} · <a href={resultUrl(detail.task.id, item.id, 'download', item.revision)} download={item.name}>{item.file ? '核验并下载登记版本（无历史副本）' : '下载历史版本'}</a></p>)}
    </details>}
    {state.manifest && <details className="fc-hash"><summary>查看交付清单指纹</summary><code>{state.manifest.hash}</code></details>}
    <Modal open={!!preview} onClose={() => setPreview(undefined)} title={preview?.name ?? '成果预览'} closeLabel="关闭" className="fc-dialog">
      {preview && <iframe title={preview.name} src={resultUrl(detail.task.id, preview.id, 'preview', preview.revision, !!preview.file && !!state.manifest && state.manifest.verification !== 'not_requested' && state.manifest.artifact_ids.includes(preview.id))} sandbox="allow-scripts" style={{ width: '100%', height: '65vh', border: 0 }} />}
    </Modal>
  </div>
}
