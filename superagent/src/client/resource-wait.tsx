/** Only show waits and pending reviews for the open task or conversation. */
import { useEffect, useState } from 'react'
import type { ResourceRow } from '../cluster/resource-model.ts'
import { conflictPaths, privateWorkspaceAccess, type IntegrationStatus, type TaskGroupDetail } from '../cluster/model.ts'
import { usePoll } from './api.ts'
import { Message, useMutation } from './cluster-actions.tsx'
import { Button, Icon, Modal } from './controls.tsx'
import { usePanel } from './provider.tsx'

const states = { active: '占用中', waiting: '等待中', review: '退出待复核', released: '已释放' }

function duration(since: number, now: number) {
  const seconds = Math.max(0, Math.floor((now - since) / 1000))
  return seconds < 60 ? seconds + ' 秒' : seconds < 3600 ? Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒'
    : Math.floor(seconds / 3600) + ' 小时 ' + Math.floor(seconds / 60) % 60 + ' 分'
}

function useResources(scopeId: string) {
  const { call } = usePanel()
  const { data, error, reload } = usePoll(async () => {
    const rows = await call('GET resource-occupancy', { query: { scope_id: scopeId } })
    if (!Array.isArray(rows)) throw new Error('资源占用数据不可用。')
    return rows
  }, [call, scopeId], rows => rows?.some(row => row.state !== 'released') ? 1500 : 4000)
  const waiting = !error && !!data?.some(row => row.state === 'waiting')
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!waiting) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [waiting])
  // Do not present a stale snapshot (especially an expired permission) as a live action.
  return { rows: error ? undefined : data, now, error, reload }
}

function ResourceAction({ row, reload }: { row: ResourceRow; reload: () => Promise<void> }) {
  const action = useMutation(reload), { notify } = usePanel()
  const cancel = row.state === 'waiting' && row.can_cancel
  if (!cancel && !row.can_review) return null
  const run = async () => {
    const result = await action.mutate(cancel ? 'POST resource-occupancy/:id/cancel' : 'POST resource-occupancy/:id/review', { id: row.id, body: {} })
    if (result) notify(cancel ? '已撤回这次等待。' : '已重新核查退出证据。任务授权保持不变。')
    else await reload()
  }
  return <>
    <Button size="sm" variant="outline" disabled={action.busy} onClick={() => { void run() }}
      icon={<Icon name={cancel ? 'close' : 'refresh'} size={14} />}>{cancel ? '取消我的等待' : '重新核查'}</Button>
    {action.error && <Message error>{action.error}</Message>}
  </>
}

/** Mounted with a scope key so a fast conversation switch cannot render the prior wait. */
export function ResourceWait({ id }: { id: string }) {
  const { rows, now, reload, error } = useResources(id)
  const pending = rows?.filter(row => row.state === 'waiting' || row.state === 'review')
  if (error) return <Message error>资源状态暂时无法核实。<Button size="sm" onClick={() => { void reload() }}>刷新占用</Button></Message>
  if (!pending?.length) return null
  return <div className="fc-resource-wait" aria-label="资源等待">
    {pending.map(row => <div className="fc-actions" key={row.id}>
      <Icon name="clock" /><strong>{row.agent && row.agent + ' · '}{states[row.state]}</strong>
      <span>{row.resources.map(r => r.name === '.' ? '整个项目目录' : r.name).join('、')}</span>
      <span>{row.reason}</span>
      {row.state === 'review' && row.last_check && <span>{row.last_check}</span>}
      {row.state === 'waiting' && row.blocker_labels?.length ? <span>正在等待 {row.blocker_labels.join('、')}</span> : null}
      {row.next_check && <span>{row.next_check}</span>}
      {row.state === 'waiting' && <span>已等待 {duration(row.since, now)}</span>}
      <ResourceAction row={row} reload={reload} />
    </div>)}
  </div>
}

const stages: Record<IntegrationStatus['state'], string> = {
  building: '正在集成各工作项，自动合并可以兼容的修改。原件尚未写回。',
  conflict: '修改存在冲突，原件保持不变。',
  frozen: '候选版本已冻结，等待核对独立验收结果。',
  failed: '集成检查未通过，请核对失败依据与返工安排。',
  verified: '候选版本已验证，待核对授权和写回条件。',
  publishing: '正在写回获准的修改。请等待文件复核。',
  review: '写回中断，请逐项核对原件和回执。',
  published: '已核对写回结果，正式交付以交付记录为准。',
}

/** Conflict feedback goes through the ordinary plan revision and approval path.
 * Pin the selection on open. Polling can invalidate it, never silently retarget it. */
export function WorkspaceNotice({ detail, reload, stale }: {
  detail: TaskGroupDetail; reload: () => Promise<unknown>; stale: boolean
}) {
  const { integration, task } = detail
  const [review, setReview] = useState<{ version: number; candidate: IntegrationStatus }>()
  const [feedback, setFeedback] = useState('')
  const action = useMutation(reload)
  const exits = detail.work_items.filter(item => item.exit_status)
  const preparing = detail.envelope && privateWorkspaceAccess(detail.envelope) && !integration && task.stage === 'running' && !task.paused
  const checking = integration?.state === 'frozen' &&
    detail.work_items.some(item => item.role === 'verifier' && item.execution_state === 'running')
  const revising = !!task.pending_revision || ['queued', 'running'].includes(task.planning?.state ?? '')
  const current = !!integration?.can_decide && !stale && !revising
  const changed = !current || !review || !conflictPaths(integration, review.candidate.basis)
  const close = () => { if (!action.busy) { setReview(undefined); setFeedback(''); action.clearError() } }
  if (!integration && !preparing && !exits.length && !review && !detail.workspace_retention?.length) return null
  const submit = async () => {
    if (!review || !feedback.trim() || changed || action.busy) return
    const result = await action.mutate('POST task-groups/:id/plan-requests', { id: task.id, body: {
      expected_version: task.version, workspace_choice: review.candidate.basis, feedback: feedback.trim(),
    } })
    if (result) close()
    else await reload()
  }
  return <div className="fc-workspace-notice" aria-label="工作区进度">
    {preparing && <div className="fc-actions">
      <strong>Git Worktree 独立工作树</strong>
      <span>{detail.work_items.some(item => item.execution_state === 'running') ? '成员正在独立工作树中执行。' : '正在准备工作区或等待派工。'}原件尚未写回。</span>
    </div>}
    {integration && <div className="fc-actions">
      <strong>成果集成</strong><span>{checking ? '正在对冻结的集成版本独立复验，原件尚未写回。' : stages[integration.state]}</span>
      {integration.state === 'conflict' && <>
        <span>{integration.count} 处 · {integration.conflicts[0]?.path} {integration.conflicts[0]?.reason}</span>
        {integration.stale && <span>部分原件或工作区已变化，涉及的取舍需重新集成后核对。</span>}
        {current && !integration.stale && <Button size="sm" variant="outline" onClick={() => setReview({ version: task.version, candidate: integration })}>核对冲突</Button>}
        {current && integration.count > 1 && integration.conflicts.map((item, index, all) => {
          const basis = item.basis
          if (!basis || all.findIndex(c => c.basis === basis) !== index) return null
          const conflicts = all.filter(c => c.basis === basis)
          if (conflicts.length === integration.count) return null
          return <Button key={basis} size="sm" variant="outline" onClick={() => setReview({ version: task.version,
            candidate: { ...integration, basis, conflicts, count: conflicts.length } })}>单独核对 {item.path}</Button>
        })}
        {revising && <span>正在处理修订，原件尚未写回。</span>}
      </>}
      {integration.digest && <code title={integration.digest}>版本 {integration.digest.replace(/^sha256:/, '').slice(0, 12)}</code>}
    </div>}
    {detail.workspace_retention?.map(copy => <div className="fc-actions" key={copy.id}>
      <strong>已保留工作区</strong><code title={copy.id}>{copy.id.slice(0, 8)}</code>
      <span>{copy.reason}</span>
      {copy.count > 0 && <span style={{ overflowWrap: 'anywhere' }}>{copy.count} 处 · {copy.paths.join('、')}{copy.count > copy.paths.length && '…'}</span>}
    </div>)}
    {exits.map(item => <div className="fc-actions" key={item.id}>
      <strong>{item.title}</strong><span>{item.exit_status!.reason}</span>
      {item.exit_status!.pending !== undefined && <span>未结 {item.exit_status!.pending} · 结果未知 {item.exit_status!.unknown}</span>}
    </div>)}
    {review && <Modal open onClose={close} title="核对集成冲突" closeLabel="关闭" className="fc-dialog"
      footer={<><Button disabled={action.busy} onClick={close}>返回</Button>
        <Button variant="primary" disabled={changed || action.busy || !feedback.trim()} onClick={() => { void submit() }}>交给总控修订</Button></>}>
      <p>任务版本 {review.version} · 冲突依据 {review.candidate.basis.slice(0, 12)}</p>
      <ul>{review.candidate.conflicts.map((item, i) => <li key={i} style={{ overflowWrap: 'anywhere' }}>
        <code>{item.path}</code> · {item.reason}</li>)}</ul>
      {review.candidate.count > review.candidate.conflicts.length && <p>共 {review.candidate.count} 处，仅显示前 {review.candidate.conflicts.length} 处。</p>}
      <p>可保留现有行为、分开处理两种需求，或指定新的验收条件。请说明期望与影响范围。提交后由总控提出修订，待你审阅确认。</p>
      <div className="fc-form"><label>冲突处理意见<textarea rows={4} value={feedback} maxLength={16000} disabled={changed || action.busy}
        onChange={event => setFeedback(event.target.value)} /></label></div>
      {changed && <Message error>候选、任务版本或授权已变化。请返回后核对最新内容。</Message>}
      {action.error && <Message error>{action.error}</Message>}
    </Modal>}
  </div>
}

