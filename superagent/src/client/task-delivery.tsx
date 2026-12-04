/** The user reviews the same immutable results and evidence that the host will confirm. */
import { useState } from 'react'
import type { TaskGroupDetail } from '../cluster/model.ts'
import { Button, Modal } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import type { DeliveryArtifact, TaskDeliveryState } from '../cluster/delivery-model.ts'

export function resultUrl(taskId: string, artifactId: string, action: 'preview' | 'download' | 'working', revision?: number, accepted = false) {
  const query = new URLSearchParams()
  if (revision !== undefined) query.set('revision', String(revision))
  if (accepted) query.set('accepted', '1')
  return `/orchestrator/api/task-groups/${encodeURIComponent(taskId)}/results/${encodeURIComponent(artifactId)}/${action}${query.size ? '?' + query : ''}`
}
const status = { passed: '通过', failed: '未通过', pending: '未验证', not_applicable: '不适用' }
export function currentDeliveryArtifacts(state?: TaskDeliveryState): DeliveryArtifact[] {
  if (!state) return []
  const latest = new Map<string, DeliveryArtifact>()
  for (const artifact of state.artifacts) if (!state.archived_artifact_ids?.includes(artifact.id)) latest.set(artifact.path?.toLowerCase() ?? artifact.source_key ?? `report:${artifact.ticket_id}`, artifact)
  return state.manifest ? state.artifacts.filter(item => state.manifest!.artifact_ids.includes(item.id)) : [...latest.values()]
}
export function DeliveryResults({ detail, compact = false }: { detail: TaskGroupDetail; compact?: boolean }) {
  const [preview, setPreview] = useState<DeliveryArtifact>()
  const state = detail.delivery
  if (!state) return <p>尚未登记交付成果。</p>
  const artifacts = currentDeliveryArtifacts(state)
  const independent = state.manifest ? state.manifest.verification !== 'not_requested' : detail.plan?.steps.some(step => step.role === 'verifier')
  const finished = !!(state.manifest?.completed_at || state.manifest?.confirmed_at)
  const stale = artifacts.some(artifact => artifact.file && ['dirty', 'missing', 'checking'].includes(artifact.file.state))
  return <div className={'fc-delivery-results' + (compact ? ' is-compact' : '')}>
    {state.legacy_import_issues?.map(issue => <Message key={issue.ticket_id}>{issue.message}</Message>)}
    {!state.artifacts.length && <p>尚未登记交付成果。</p>}
    <p>{finished && stale ? '任务历史上已完成；当前文件已变更或移除，旧验收不适用于当前文件。' : finished ? independent ? '以下成果已通过独立验收，任务已完成。' : '任务已完成 · 未独立验收。自检情况见工作报告。' : state.manifest ? independent ? '以下成果已通过独立验收，正在自动完成任务。' : '成果已保存，正在自动完成任务 · 未独立验收。' : !artifacts.length && state.artifacts.length ? '本轮尚未登记新成果，历史成果保留如下。' : independent ? '以下成果已保存，仍需独立验收通过。' : '以下成果已保存，本轮计划未安排独立验收。'}</p>
    {state.rejection && <Message>{state.rejection}</Message>}
    {artifacts.map(artifact => {
      const checks = state.checks.filter(check => check.artifact_id === artifact.id && (state.manifest
        ? state.manifest.check_ids.includes(check.id) : check.plan_hash === detail.plan?.hash))
      const latestChecks = new Map(checks.map(check => [check.ticket_id, check]))
      const outcome = [...latestChecks.values()].find(check => check.status === 'failed')
        ?? [...latestChecks.values()].find(check => check.status === 'pending')
        ?? [...latestChecks.values()].find(check => check.status === 'not_applicable') ?? checks.at(-1)
      const canPreview = /^(?:text\/|image\/|application\/(?:pdf|json)$)/.test(artifact.media_type)
      const unavailable = !!artifact.file && (artifact.file.invalidated_at !== undefined || ['dirty', 'missing', 'checking'].includes(artifact.file.state))
      const accepted = !unavailable && !!state.manifest && state.manifest.verification !== 'not_requested' && state.manifest.artifact_ids.includes(artifact.id) && outcome?.status === 'passed'
      return <section className="fc-card" key={artifact.id}>
        <div className="fc-result-file"><span><strong>{artifact.name}</strong><small>版本 {artifact.revision} · {(artifact.bytes / 1024).toFixed(1)} KiB · {artifact.file?.state === 'dirty' ? '文件已变更，旧验收对当前文件失效' : artifact.file?.state === 'missing' ? '原路径文件已移除' : artifact.file?.state === 'checking' ? artifact.file.error_code === 'editing' ? '正在接续编辑，旧验收已失效' : '正在复核，暂不能作为验收版本' : outcome ? status[outcome.status] : independent ? '待独立验收' : '未独立验收'}{artifact.file?.error_code === 'file_locked' ? ' · 文件被其他程序占用，请关闭后重试' : artifact.file?.error_code === 'denied' ? ' · 当前权限不允许读取' : ''}</small></span>
        <div className="fc-actions">{canPreview && <Button variant="outline" size="sm" onClick={() => setPreview(artifact)}>预览</Button>}
          {unavailable ? <span className="fc-muted">登记版本暂不可用</span> : <a href={resultUrl(detail.task.id, artifact.id, 'download', artifact.revision, !!artifact.file && accepted)} download={artifact.name}>{artifact.file ? accepted ? '下载验收版本' : '下载登记版本（未验收）' : '下载此版本'}</a>}
          {artifact.file && <a href={resultUrl(detail.task.id, artifact.id, 'working')} download={artifact.name}>下载当前工作版（未验收）</a>}</div></div>
        {checks.map(item => <details key={item.id}><summary>验收记录 · {status[item.status]}{unavailable ? '（历史记录，当前文件未沿用）' : ''}</summary><p>验证成员：{item.agent_id}</p><p className="fc-preserve">方法：{item.method}</p><p className="fc-preserve">证据：{item.evidence}</p></details>)}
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
export function TaskDeliveryPanel({ detail, changed, showResults = true }: { detail: TaskGroupDetail; changed: () => Promise<unknown>; showResults?: boolean }) {
  const [feedback, setFeedback] = useState('')
  const action = useMutation(changed), stage = detail.task.stage
  if (!['verifying', 'awaiting_delivery_approval', 'completed'].includes(stage)) return null
  if (!showResults && stage !== 'verifying') return null
  return <section className="fc-card" aria-label={showResults ? '成果与交付' : '验收与交付'}><h3>{showResults ? '成果与交付' : '验收与交付'}</h3>
    {showResults ? <DeliveryResults detail={detail} /> : <p>成果文件与验收记录已收纳到右上角的文件列表。</p>}
    {stage === 'verifying' && detail.task.blocker && <Message>{detail.task.blocker}</Message>}
    {stage === 'verifying' && <form className="fc-form" onSubmit={event => {
      event.preventDefault()
      void action.mutate('POST task-groups/:id/plan-requests', { id: detail.task.id, body: { expected_version: detail.task.version,
        feedback: `请复用已完成工作和已有成果；根据独立验收记录仅安排必要返工、成果整理及独立复验。不要重复运行已完成且无需修改的步骤。${feedback ? '\n用户反馈：' + feedback : ''}` } })
    }}><label>修改或验收要求<textarea rows={3} maxLength={12000} value={feedback} onChange={event => setFeedback(event.target.value)} placeholder="说明需要修改的内容；留空则由总控补充缺少的验收。" /></label>
      <Button variant="outline" type="submit" disabled={action.busy}>交给总控安排返工或补充验收</Button></form>}
    {action.error && <Message error>{action.error}</Message>}
  </section>
}
