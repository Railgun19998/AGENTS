/** The user reviews the same immutable results and evidence that the host will confirm. */
import { useState } from 'react'
import { independentVerification, type TaskGroupDetail } from '../cluster/model.ts'
import { currentEvidence } from '../cluster/continuity.ts'
import { currentBlockers } from '../cluster/preflight-resume.ts'
import { Button, Modal } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import { useTaskLive } from './task-live.tsx'
import { manifestArtifactIds, type DeliveryArtifact, type MasterDecision, type TaskDeliveryState } from '../cluster/delivery-model.ts'

export function resultUrl(taskId: string, artifactId: string, action: 'preview' | 'download' | 'working', revision?: number, accepted = false) {
  const query = new URLSearchParams()
  if (revision !== undefined) query.set('revision', String(revision))
  if (accepted) query.set('accepted', '1')
  return `/orchestrator/api/task-groups/${encodeURIComponent(taskId)}/results/${encodeURIComponent(artifactId)}/${action}${query.size ? '?' + query : ''}`
}
const status = { passed: '通过', failed: '未通过', pending: '未验证', not_applicable: '不适用' }
const checkStatus = { ...status, passed: '检查通过', failed: '检查未通过' }
export const stageLabels = { passed: '通过', failed: '未通过', conditional: '有条件通过', rework: '需返工', blocked: '受阻' }
const decisionLabel = (decision: MasterDecision) => decision.action === 'deliver_with_issues' ? '带已知问题交付' : '正式交付'
const unavailableFile = ({ file }: DeliveryArtifact) => !!file && (file.invalidated_at !== undefined || ['dirty', 'missing', 'checking'].includes(file.state))
const environments = { real: '真实环境', device: '真机', simulation: '模拟', emulator: '模拟器' }
const phases = { handoff: '文件交接', runtime: '执行', report: '报告处理', registration: '成果与验收登记', scheduling: '调度' }
export function artifactLabel(state: TaskDeliveryState | undefined, id: string) {
  const artifact = state?.artifacts.find(a => a.id === id)
  return artifact ? `${artifact.name}（版本 ${artifact.revision}）` : id
}
const reviewLabels = { blocked: '复核受阻', historical: '已归档', supplement: '仅可独立补验' }

/** Review only the displayed version. The host keeps the original receipts and decides what still needs verification. */
function EvidenceReview({ detail }: { detail: TaskGroupDetail }) {
  const { task, delivery, grant } = detail
  const { reload } = useTaskLive(task.id)
  const action = useMutation(reload)
  const [result, setResult] = useState<{ version: number; text: string }>()
  const pending = !!(delivery?.progress?.pending_receipts || delivery?.progress?.pending_incidents)
  const available = pending && grant && grant.id === task.grant_id && !grant.revoked_at && !task.paused &&
    !task.pending_revision && !task.draining_assignments?.length && !['queued', 'running'].includes(task.planning?.state ?? '')
  function review() {
    setResult(undefined)
    void action.mutate('POST task-groups/:id/evidence-review', { id: task.id, body: { expected_version: task.version } }, next => {
      const added = next.delivery?.evidence_reviews?.filter(row => !delivery?.evidence_reviews?.some(old => old.id === row.id)) ?? []
      const resolved = delivery?.unresolved_incident_ids?.filter(id => next.delivery?.unresolved_incident_ids?.includes(id) === false) ?? []
      const text = added.length || resolved.length
        ? '新增 ' + added.length + ' 条回执复核记录，核实 ' + resolved.length + ' 条文件变化。'
        : '未发现新的复核依据。'
      setResult({ version: next.task.version, text })
    })
  }
  return <>
    {available && <>
      <p>核对工具记录、文件归属和执行终态。保留原始报告，不会自动补验、交付或取消任务。</p>
      <Button size="sm" variant="outline" disabled={action.busy} onClick={review}>{action.busy ? '正在复核…' : '复核验收证据'}</Button>
    </>}
    {result && task.version <= result.version && <Message>证据复核完成。{result.text}</Message>}
    {action.error && <Message error>{action.error}</Message>}
  </>
}

/** Shared host-owned summary for the task overview, task details and file results. */
export function AcceptanceSummary({ detail, defaultOpen = true }: { detail: TaskGroupDetail; defaultOpen?: boolean }) {
  const state = detail.delivery, holds = detail.task.blocked_items ?? []
  const currentHolds = currentBlockers(detail)
  const stages = state?.stages?.length ? state.stages : state?.manifest?.stages ?? []
  const events = state?.incidents?.filter(i => currentEvidence(detail.task, detail.plan?.hash ?? '', i)) ?? []
  const open = state?.unresolved_incident_ids ?? []
  const progress = state?.progress, reviews = state?.evidence_reviews ?? []
  if (!stages.length && !holds.length && !events.length && !reviews.length && !progress?.total && !progress?.pending_receipts) return null
  const stale = currentDeliveryArtifacts(state).some(unavailableFile)
  const passed = stages.filter(stage => stage.conclusion === 'passed').length
  const scope = state?.pending_decision ? '交付等待文件核查' : stale && state?.manifest ? '历史交付 · 当前版本待复核' :
    state?.manifest?.master_decision ? '总控决定' + decisionLabel(state.manifest.master_decision) :
    state?.manifest?.scope === 'engineering_candidate' ? '工程候选版本 · 尚待补验' :
    state?.manifest?.scope === 'full' ? '完整验收版本' : state?.manifest ? '历史交付' :
    detail.task.stage === 'verifying' ? progress?.pending_current || open.length ? '交付暂未完成' : '待总控决定' : '尚未交付'
  const title = (id: string) => detail.plan?.steps.find(s => s.id === id)?.title ?? id
  return <details className="fc-card fc-acceptance" open={defaultOpen}>
    <summary><strong>阶段验收 · {scope}</strong>
      {!stale && state?.manifest?.master_decision && passed < stages.length && <span> · {passed}/{stages.length} 个阶段通过</span>}
      {!!open.length && <span> · {open.length} 处待核查</span>}
      {!!progress?.pending_receipts && <span> · {progress.pending_receipts} 份回执待复核</span>}</summary>
    {state?.pending_decision && <p role="status">{state.pending_decision.reason}</p>}
    {progress && <div aria-label="验收与交付进度">
      {!!progress.total && <p>工作项完成 {progress.completed}/{progress.total}</p>}
      {!!progress.required && <>
        <p>验证员报告通过 {progress.reported}/{progress.required} 个场景</p>
        <p>宿主已采信 {progress.accepted}/{progress.required} 个场景的通过记录</p>
        {progress.reported > progress.accepted && <p>未采信的通过记录不计入当前结论，不能据此判定功能测试失败。</p>}
      </>}
      {!!progress.blocked_stages && <p>受阻验收阶段 {progress.blocked_stages}/{stages.length}</p>}
      {!!(progress.pending_receipts || progress.pending_incidents) && <p>
        待复核回执 {progress.pending_receipts} 份（当前 {progress.pending_current} 份，历史 {progress.pending_receipts - progress.pending_current} 份）
        · 待核查文件变化 {progress.pending_incidents} 条</p>}
      <p><strong>{progress.delivered ? stale ? '历史版本已正式交付，当前文件需重新核查'
        : state?.manifest?.master_decision?.action === 'deliver_with_issues' ? '已带已知问题交付' : '正式交付已完成'
        : '正式交付未完成'}</strong></p>
      {!state?.manifest && ['verifying', 'waiting_input'].includes(detail.task.stage) &&
        <EvidenceReview key={detail.task.id} detail={detail} />}
    </div>}
    {!!reviews.length && <details><summary>验收回执复核记录 · {reviews.length} 条</summary>
      {reviews.map(row => {
        const historical = row.plan_id !== detail.task.plan_id || !detail.task.ticket_ids.includes(row.ticket_id) || row.outcome === 'historical' ||
          reviews.findLast(item => item.receipt_id === row.receipt_id) !== row
        return <section key={row.id}>
          <strong>{historical ? '历史记录' : '当前计划'} · {reviewLabels[row.outcome]}</strong>
          <p>{row.reason}</p>
          <p>已核对命令 {row.commands} 次 · 文件操作 {row.file_changes} 次</p>
          <small>{new Date(row.at).toLocaleString('zh-CN', { hour12: false })} · 工单 {row.ticket_id} · 尝试 {row.assignment_id}</small>
          <details><summary>复核依据</summary>
            <p>原始回执 {row.receipt_id} · 摘要 <code>{row.receipt_digest}</code></p>
            <p>事件摘要 <code>{row.event_digest}</code></p>
          </details>
        </section>
      })}</details>}
    {stages.map(stage => <section key={stage.ticket_id}>
      <strong>{stage.title} · {stageLabels[stage.conclusion]}</strong>
      <p>{stage.reason}{!state?.manifest?.master_decision && stage.next && ' · ' + stage.next}</p>
      {!!stage.affected.length && <p>影响 {stage.affected.join('、')}</p>}
      {stage.gaps.map(g => <p key={g.item_id}>{g.owner ? '待补验' : '验收记录'} · {g.outcome} · {g.reason}
        {g.owner && <> · {g.owner} 负责，{g.condition}后补验，约定节点 {title(g.due_step!)}</>}</p>)}
    </section>)}
    {holds.map((h, i) => <section key={h.ticket_id + i}><strong>{title(h.step_id)} · 暂停</strong>
      {currentHolds?.[i]?.refreshed && <p>{currentHolds[i]!.reason}</p>}
      <p>{currentHolds?.[i]?.refreshed && '原始阻塞记录 · '}{h.reason}</p>
      {h.diagnostic && <>
        <p>{phases[h.diagnostic.phase]} · 错误代码 <code>{h.diagnostic.code}</code></p>
        {h.diagnostic.message && !h.reason.includes(h.diagnostic.message) && <p>{h.diagnostic.message}</p>}
        {h.diagnostic.partial && <p>文件变化记录不完整，影响范围仍需核查。</p>}
        {!!h.diagnostic.affected_ids?.length && <p>涉及成果 {h.diagnostic.affected_ids.map(id => artifactLabel(state, id)).join('、')}</p>}
        {!!h.diagnostic.review?.length && <details><summary>待复核版本 · {h.diagnostic.review.length} 项</summary>
          {h.diagnostic.review.map(item => <p key={item.artifact_id}>{artifactLabel(state, item.artifact_id)} · {item.reason}</p>)}</details>}
      </>}
      {!!h.diagnostic?.changed_paths?.length && <details>
        <summary>实际变化路径 · {h.diagnostic.changed_paths.length} 项</summary>
        {h.diagnostic.changed_paths.map(path => <p key={path}>{path}</p>)}
      </details>}
      {!!h.paths?.length && <details><summary>计划声明路径 · {h.paths.length} 项</summary>
        {h.paths.map(path => <p key={path}>{path}</p>)}</details>}
      {!!h.affected_steps.length && <p>影响 {h.affected_steps.map(title).join('、')}</p>}
      <p>{currentHolds?.[i]?.refreshed ? '当时的恢复条件' : '恢复条件'} {h.resume_when}</p></section>)}
    {!!events.length && <details><summary>验收期间的文件变化 · {events.length} 项</summary>
      {events.map(i => <p key={i.id}>{i.kind === 'parallel' ? '并行产出' : i.kind === 'runtime' ? '运行记录' :
        open.includes(i.id) ? '待核查' : '已复核'} · {i.path} · {i.reason}
        {i.original && <> · 原始记录 {i.original.reason}</>}</p>)}</details>}
  </details>
}
export function currentDeliveryArtifacts(state?: TaskDeliveryState): DeliveryArtifact[] {
  if (!state) return []
  const latest = new Map<string, DeliveryArtifact>()
  for (const artifact of state.artifacts) if (!state.archived_artifact_ids?.includes(artifact.id)) latest.set(artifact.path?.toLowerCase() ?? artifact.source_key ?? `report:${artifact.ticket_id}`, artifact)
  if (!state.manifest) return [...latest.values()]
  const included = new Set(manifestArtifactIds(state.manifest))
  return state.artifacts.filter(item => included.has(item.id))
}
/** Supplemental verification tickets follow the frozen plan's original work items. */
export function hasIndependentReview(detail: TaskGroupDetail) {
  const steps = detail.plan?.steps
  return !!steps && (steps.some(independentVerification) || detail.work_items.some((item, i) =>
    (item.supplement ?? i >= steps.length) && item.role === 'verifier'))
}
export function DeliveryResults({ detail, compact = false, showAcceptance = true }: { detail: TaskGroupDetail; compact?: boolean; showAcceptance?: boolean }) {
  const [preview, setPreview] = useState<DeliveryArtifact>()
  const state = detail.delivery
  if (!state) return <p>尚未登记交付成果。</p>
  const artifacts = currentDeliveryArtifacts(state)
  const selected = new Set(state.manifest?.check_ids ?? state.stages?.flatMap(stage => stage.check_ids))
  const scenarios = new Set(state.manifest?.scenario_ids ?? state.stages?.flatMap(stage => stage.scenario_ids))
  const current = (record: { ticket_id: string; plan_hash: string }) => currentEvidence(detail.task, detail.plan?.hash ?? '', record)
  const visibleScenarios = state.scenarios?.filter(s => current(s) || scenarios.has(s.id)) ?? []
  const outcomes = new Map(detail.plan?.steps.flatMap(step => step.acceptance_items?.map(item => [item.id, item.outcome] as const) ?? []))
  const partial = state.receipts?.filter(r => current(r) && r.report_state && r.report_state !== 'ready') ?? []
  const decision = state.manifest?.master_decision
  const hostNotes = state.manifest?.host_notes
  const independent = state.manifest ? state.manifest.verification !== 'not_requested' : hasIndependentReview(detail)
  const finished = !!(state.manifest?.completed_at || state.manifest?.confirmed_at)
  const stale = artifacts.some(unavailableFile)
  const reported = state.manifest?.verification === 'reported'
  const message = finished && stale ? '任务历史上已完成，当前文件已变更或移除，旧验收不适用于当前文件。'
    : finished && decision?.action === 'deliver_with_issues' ? '已带已知问题交付。具体限制见总控交付决定和验收记录。'
    : state.manifest?.scope === 'engineering_candidate' ? '工程成果已有独立通过记录，待补验能力不在本次通过范围内。'
    : finished && reported ? '任务已完成，独立验收结果见各项记录。'
    : finished ? independent ? '以下成果已通过独立验收，任务已完成。' : '任务已完成 · 未独立验收。自检情况见工作报告。'
    : state.progress?.pending_current || state.progress?.pending_incidents ? '成果已保存，验收证据待核查，正式交付未完成。'
    : detail.task.stage === 'verifying' ? '成果已保存，等待总控决定。'
    : !artifacts.length && state.artifacts.length ? '本轮尚未登记新成果，历史成果保留如下。'
    : independent ? '本轮已安排独立验收，尚未交付。' : '本轮计划未安排独立验收。'
  const acceptedVersion = (artifact: DeliveryArtifact) => !!artifact.file && !unavailableFile(artifact)
    && !reported && independent && state.manifest?.artifact_ids.includes(artifact.id)
    && state.checks.some(c => selected.has(c.id) && c.artifact_id === artifact.id && c.sha256 === artifact.sha256 && c.status === 'passed' && !c.review_reason)
    && !state.checks.some(c => selected.has(c.id) && c.artifact_id === artifact.id && c.status !== 'passed' && !c.review_reason)
  return <div className={'fc-delivery-results' + (compact ? ' is-compact' : '')}>
    {decision && <section className="fc-card" aria-label="总控交付决定">
      <strong>总控决定 · {decisionLabel(decision)}</strong>
      <p className="fc-preserve">{decision.explanation}</p>
      <small>{new Date(decision.at).toLocaleString('zh-CN', { hour12: false })} · 交付清单 {artifacts.length} 项</small>
    </section>}
    {!!hostNotes?.length && <details key={state.manifest?.id} className="fc-card" aria-label="宿主交付记录">
      <summary>交付记录 · 宿主核对</summary>
      {hostNotes.map((note, index) => <p key={index} className="fc-preserve">{note}</p>)}
    </details>}
    {showAcceptance && <AcceptanceSummary detail={detail} />}
    {state.receipts?.map(r => r.raw_report && <details key={r.id} className="fc-card">
      <summary>原始验收报告 · {r.agent_id}{!current(r) || r.inputs.some(input =>
        !artifacts.some(a => a.id === input.artifact_id && a.sha256 === input.sha256 && a.revision === input.revision && !unavailableFile(a))) ? ' · 历史记录' : ''}
        {r.review_reason && ' · 原始结论未采信'}</summary>
      <p>工单 {r.ticket_id} · 尝试 {r.assignment_id}</p>
      {r.archive && <p>第 {r.archive.round} 轮报告 · {r.archive.agent_name && <>{r.archive.agent_name} · </>}
        {r.archive.status === 'pending' ? '待核实' : status[r.archive.status]} · <code>{r.archive.path}</code></p>}
      {r.review_reason && <p>原始复核原因 {r.review_reason}</p>}
      <p className="fc-preserve">{r.raw_report.summary}</p>
      {r.inputs.map(input => <p key={input.artifact_id}>{artifactLabel(state, input.artifact_id)} · {input.sha256}</p>)}
      {r.raw_report.delivery && <details><summary>查看原始检查及证据</summary>
        <pre className="fc-preserve">{JSON.stringify(r.raw_report.delivery, null, 2)}</pre></details>}
    </details>)}
    {partial.map(r => <details key={r.id} className="fc-card">
      <summary>验收工单{r.report_state === 'blocked' ? '受阻' : '执行失败'} · {r.agent_id} · {r.review_reason ? '待核实' : '保留已取得的检查'}</summary>
      <p>尝试 {r.assignment_id}{r.review_reason && ' · ' + r.review_reason}</p>
      {state.checks.filter(c => c.assignment_id === r.assignment_id).map(c => <p key={c.id}>
        {artifactLabel(state, c.artifact_id)} · {status[c.status]} · {c.review_reason || (selected.has(c.id) ? '用于当前结论' : '未用于当前结论')} · {c.evidence}</p>)}
    </details>)}
    {!!visibleScenarios.length && <section className="fc-result-scenarios">
      <h5>场景验证（{visibleScenarios.length}）</h5>
      {visibleScenarios.map(s => <details key={s.id}>
        <summary>
          <strong>{(current(s) && outcomes.get(s.item_id)) || s.method || s.item_id}</strong>
          <span>验证员报告 · {environments[s.environment]} · {s.cases} 个用例 · {status[s.status]}</span>
          <span>{!scenarios.has(s.id) || s.review_reason ? '未用于当前结论' :
            s.artifact_ids.some(id => artifacts.some(a => a.id === id && unavailableFile(a))) ? '历史结论' : '用于当前结论'}</span>
        </summary>
        <p>场景编号 {s.item_id}</p>
        <p>{s.agent_id} · {s.method}</p>
        <p>输入 {s.input}</p><p>预期 {s.expected}</p><p>实际 {s.actual}</p>
        <p>复现 {s.reproduce}</p><p>未测 {s.untested}</p>
        <p>{s.artifact_ids.map(id => state.artifacts.find(a => a.id === id)).map(f => f && f.name + ' v' + f.revision).join('、')}</p>
        {s.review_reason && <p>{s.review_reason}</p>}
        {s.responsible_artifact_id && <p>责任成果 · {artifactLabel(state, s.responsible_artifact_id)}</p>}
        {s.resolution && <p>复验说明 · {s.resolution}</p>}
        {!!s.resolves?.length && <p>关联原反例 · {s.resolves.join('、')}</p>}
        <p>场景记录 {s.id} · 尝试 {s.assignment_id}</p>
      </details>)}
    </section>}
    {state.legacy_import_issues?.map(issue => <Message key={issue.ticket_id}>{issue.message}</Message>)}
    {!state.artifacts.length && <p>尚未登记交付成果。</p>}
    <p>{message}</p>
    {state.rejection && <Message>{state.rejection}</Message>}
    {artifacts.map(artifact => {
      const checks = state.checks.filter(check => check.artifact_id === artifact.id && (selected.has(check.id) || current(check)))
      const latestChecks = new Map(checks.filter(check => selected.has(check.id) && !check.review_reason).map(check => [check.ticket_id, check]))
      const outcome = checks.find(check => selected.has(check.id) && !check.review_reason && check.status === 'failed')
        ?? [...latestChecks.values()].find(check => check.status === 'pending')
        ?? [...latestChecks.values()].find(check => check.status === 'not_applicable') ?? [...latestChecks.values()].at(-1)
      const canPreview = /^(?:text\/|image\/|application\/(?:pdf|json)$)/.test(artifact.media_type)
      const unavailable = unavailableFile(artifact)
      const accepted = acceptedVersion(artifact)
      const checkLabel = outcome ? checkStatus[outcome.status] : independent ? reported ? '无对应检查结论' : '待独立验收' : '未独立验收'
      const file = artifact.file
      const fileLabel = file?.state === 'dirty' ? '文件已变更，旧验收对当前文件失效'
        : file?.state === 'missing' ? '原路径文件已移除'
        : file?.state === 'checking' ? file.error_code === 'editing' ? '正在接续编辑，暂停提供验收版本' : '正在复核，暂不能作为验收版本'
        : checkLabel
      return <section className="fc-card fc-result-card" key={artifact.id}>
        <div className="fc-result-file">
          <span>
            <strong>{artifact.name}</strong>
            <small>版本 {artifact.revision} · {(artifact.bytes / 1024).toFixed(1)} KiB · {fileLabel}
              {file?.error_code === 'file_locked' ? ' · 文件被其他程序占用，请关闭后重试' : file?.error_code === 'denied' ? ' · 当前权限不允许读取' : ''}</small>
          </span>
          <div className="fc-actions">
            {canPreview && <Button variant="outline" size="sm" onClick={() => setPreview(artifact)}>预览</Button>}
            {unavailable ? <span className="fc-muted">登记版本暂不可用</span>
              : <a href={resultUrl(detail.task.id, artifact.id, 'download', artifact.revision, !!file && accepted)} download={artifact.name}>
                {!file ? '下载此版本' : accepted ? '下载验收版本' : reported ? '下载交付版本' : <>下载登记版本<span>（未验收）</span></>}
              </a>}
            {file && <a href={resultUrl(detail.task.id, artifact.id, 'working')} download={artifact.name}>下载当前工作版<span>（未验收）</span></a>}
          </div>
        </div>
        {checks.map(item => <details key={item.id}><summary>验收记录 · {status[item.status]}{unavailable ? '（历史记录，当前文件未沿用）'
          : item.review_reason ? '（原始结论未采信）' : selected.has(item.id) ? '' : '（未用于当前结论）'}</summary>
          <p>验证成员 {item.agent_id} · 检查编号 {item.id}</p><p className="fc-preserve">方法 {item.method}</p><p className="fc-preserve">证据 {item.evidence}</p>
          {item.review_reason && <p>复核原因 {item.review_reason}</p>}
          {item.resolution && <p>复验说明 · {item.resolution}</p>}
          {!!item.resolves?.length && <p>关联原反例 · {item.resolves.join('、')}</p>}
          {item.review_of && <p>引用检查 {item.review_of.check_id} · 版本差异 {item.review_of.difference} · 独立确认 {item.review_of.rationale}</p>}</details>)}
        <details className="fc-hash"><summary>查看成果版本与来源</summary><code>{artifact.sha256}</code><p>工作项：{artifact.ticket_id} · 执行尝试：{artifact.assignment_id}</p>
          {artifact.replaces && <p>替代版本 · {artifactLabel(state, artifact.replaces)} · {artifact.replaces}</p>}
        </details>
      </section>
    })}
    {state.artifacts.some(item => !artifacts.some(current => current.id === item.id)) && <details><summary>历史成果版本</summary>
      {state.artifacts.filter(item => !artifacts.some(current => current.id === item.id)).map(item => <p key={item.id}>{item.name} · 版本 {item.revision} · <a href={resultUrl(detail.task.id, item.id, 'download', item.revision)} download={item.name}>{item.file ? '核验并下载登记版本（无历史副本）' : '下载历史版本'}</a></p>)}
    </details>}
    {state.manifest && <details className="fc-hash"><summary>查看交付清单指纹</summary><code>{state.manifest.hash}</code></details>}
    <Modal open={!!preview} onClose={() => setPreview(undefined)} title={preview?.name ?? '成果预览'} closeLabel="关闭" className="fc-dialog">
      {preview && <iframe title={preview.name} src={resultUrl(detail.task.id, preview.id, 'preview', preview.revision, acceptedVersion(preview))} sandbox="allow-scripts" style={{ width: '100%', height: '65vh', border: 0 }} />}
    </Modal>
  </div>
}
