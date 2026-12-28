/** Task memory review: originals, master summaries, scoped notes and cited cross-role handoffs. */
import { useState, type FormEvent } from 'react'
import { usePoll } from './api.ts'
import { usePagePoll } from './page-cache.ts'
import { usePanel } from './provider.tsx'
import { Button, Modal, Select } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import type { TaskGroupDetail } from '../cluster/model.ts'
import type { MemoryEntry } from '../cluster/memory-model.ts'

const CATEGORIES = { constraint: '要求与限制', decision: '决策与理由', completed: '完成与证据', failed_attempt: '失败尝试', pending: '待办与问题', reference: '资料引用' }
const STATES = { queued: '等待整理', running: '正在整理', completed: '已保存', failed: '未成功', cancelled: '已取消' }
export function MemoryPanel({ detail }: { detail: TaskGroupDetail }) {
  const { call } = usePanel(), [scope, setScope] = useState(''), [after, setAfter] = useState(0), [note, setNote] = useState('')
  const [original, setOriginal] = useState<MemoryEntry>(), [readError, setReadError] = useState('')
  const [source, setSource] = useState(''), [target, setTarget] = useState(''), [selected, setSelected] = useState<number[]>([])
  const { data, error, reload } = usePoll(() => call('GET task-groups/:id/memory', { id: detail.task.id,
    query: { after_seq: after, ...(scope ? { ticket_id: scope } : {}) } }), [detail.task.id, scope, after])
  const action = useMutation(reload)
  const closed = ['cancelled', 'cancelling', 'completed'].includes(detail.task.stage)
  const body = { expected_version: detail.task.version, ...(scope ? { ticket_id: scope } : {}) }
  async function read(seq: number) {
    setReadError('')
    try { setOriginal(await call('GET task-groups/:id/memory/entries/:seq', { id: detail.task.id, seq: String(seq) })) }
    catch (error) { setReadError(error instanceof Error ? error.message : String(error)) }
  }
  async function addNote(event: FormEvent) {
    event.preventDefault()
    if (await action.mutate('POST task-groups/:id/memory/notes', { id: detail.task.id, body: { ...body, text: note } })) setNote('')
  }
  const segments = new Set(data?.summaries.map(summary => summary.previous_segment_id).filter(Boolean))
  const latest = data?.summaries.filter((item, index, all) => segments.has(item.id) || all.findIndex(other => other.scope === item.scope) === index) ?? []
  const latestJob = data?.jobs.find(job => !job.parent_job_id && job.kind !== 'handoff')
  const compactLabel = data?.auxiliary ? '整理任务记忆' : '让总控整理记忆'
  return <section className="fc-card fc-memory" aria-label="任务记忆">
    <div className="fc-section-heading"><div><h3>任务记忆</h3><p>{data?.auxiliary ? '辅助模型' : '总控'}整理要点，原始资料保留，可随时回查。</p></div>
      <Button variant="outline" size="sm" disabled={['cancelled', 'cancelling'].includes(detail.task.stage) || closed && !!scope || action.busy || !data?.entries.length} onClick={() => {
        void action.mutate('POST task-groups/:id/memory/compact', { id: detail.task.id, body })
      }}>{compactLabel}</Button></div>
    <label>查看范围<Select ariaLabel="记忆范围" value={scope}
      options={[{ value: '', label: '整个任务' }, ...detail.work_items.map(item => ({ value: item.id, label: item.title }))]}
      onChange={next => { setScope(next); setAfter(0); setSelected([]) }} /></label>
    {error && <Message error>{error.message}</Message>}{action.error && <Message error>{action.error}</Message>}{readError && <Message error>{readError}</Message>}
    {!data && !error && <p>正在读取记忆…</p>}
    {latest.length ? latest.map(summary => <details className="fc-memory-summary" key={summary.id} open={summary.scope !== '@master'}><summary><strong>{summary.scope === '@master' ? '总控摘要' : summary.scope ? '工作项摘要' : '共享摘要'} · v{summary.revision}</strong></summary>
      <p className="fc-muted">由{summary.auxiliary ? '辅助模型' : '总控'}整理 · 原文截至 #{summary.through_seq} · {summary.items.length} 条要点</p>
      <ul>{summary.items.map((item, index) => <li key={index}><strong>{CATEGORIES[item.category]}</strong><p className="fc-preserve">{item.text}</p>
        <div className="fc-actions">{item.source_ids.map(seq => <Button key={seq} variant="ghost" size="sm" onClick={() => { void read(seq) }}>原文 #{seq}</Button>)}</div></li>)}</ul>
      <details><summary>摘要版本与来源</summary><p>运行时：{summary.runtime} · 模型：{summary.model || '原生默认模型'}</p>
        <code>{summary.hash}</code>{summary.thread_id && <p>原生会话：{summary.thread_id}</p>}
        <ul>{data?.summaries.filter(item => item.scope === summary.scope).map(item => <li key={item.id}>v{item.revision} · 截至 #{item.through_seq} · {item.created_at}</li>)}</ul></details>
    </details>) : data && <p>尚未生成摘要；当前使用已保存的原始资料。</p>}
    <p className="fc-field-note">任务停止活跃至少 6 小时后，后台筛选并抽取任务记忆，再按项目批量合并。执行中的上下文由原生运行时管理。</p>
    {latestJob?.state === 'failed' && <Message error>上次记忆整理未成功，原文和旧记忆已保留。展开记录查看原因，可点击“{compactLabel}”明确重试。</Message>}
    {!!data?.jobs.length && <details><summary>记忆整理与交接记录{data.jobs.some(job => !job.parent_job_id && ['queued', 'running'].includes(job.state)) ? ' · 正在更新' : ''}</summary>
      <ul>{data.jobs.filter(job => !job.parent_job_id).slice(0, 10).map(job => <li key={job.id}>{job.kind === 'project' ? '项目记忆批量合并' : job.archive ? '任务记忆后台抽取' : job.kind === 'compact' ? job.trigger === 'manual' ? '手动整理' : '记忆整理' : '角色资料交接'} · {STATES[job.state]} · {new Date(job.created_at).toLocaleString('zh-CN')}{job.error && <p role="alert">{job.error}</p>}</li>)}</ul></details>}
    {detail.task.project_id && <ProjectMemoryPanel id={detail.task.project_id} />}
    <details><summary>原始资料 · 已记录至 #{data?.last_seq ?? 0}</summary><ul className="fc-memory-originals">
      {data?.entries.map(entry => <li key={entry.seq}>
        <label><input type="checkbox" aria-label={'选择原文 ' + entry.seq} checked={selected.includes(entry.seq)} onChange={event => setSelected(event.target.checked ? [...selected, entry.seq] : selected.filter(id => id !== entry.seq))} />
          <span>#{entry.seq} · {entry.scope ? '工作项资料' : '任务共享资料'} · {entry.kind}</span></label>
        <p className="fc-preserve">{entry.content.slice(0, 180)}{entry.content.length > 180 ? '…' : ''}</p>
        <Button variant="ghost" size="sm" onClick={() => { void read(entry.seq) }}>查看原文 #{entry.seq}</Button></li>)}</ul>
      <div className="fc-actions">{!!after && <Button variant="outline" size="sm" onClick={() => { setAfter(0); setSelected([]) }}>返回首批原文</Button>}
        {data?.has_more && <Button variant="outline" size="sm" onClick={() => { setAfter(data.next_seq); setSelected([]) }}>下一批原文</Button>}</div></details>
    {!closed && <details><summary>补充资料</summary><form className="fc-form" onSubmit={event => { void addNote(event) }}>
      <p>保存到当前查看范围，供后续调用参考。修改计划请使用“反馈调整”。</p><label>记忆补充<textarea rows={3} maxLength={16000} value={note} onChange={event => setNote(event.target.value)} /></label>
      <Button variant="outline" type="submit" disabled={!note.trim() || action.busy}>保存记忆资料</Button></form></details>}
    {!closed && detail.work_items.length > 1 && <details><summary>角色资料交接</summary><div className="fc-form"><p>在原始资料中选择条目，再交给依赖该工作的接收方，由总控提取要点。</p>
      <label>来源工作项<Select ariaLabel="来源工作项" value={source}
        options={[{ value: '', label: '请选择' }, ...detail.work_items.map(item => ({ value: item.id, label: item.title }))]}
        onChange={setSource} /></label>
      <label>接收工作项<Select ariaLabel="接收工作项" value={target}
        options={[{ value: '', label: '请选择' }, ...detail.work_items.filter(item => item.id !== source).map(item => ({ value: item.id, label: item.title }))]}
        onChange={setTarget} /></label>
      <p>已选择 {selected.length} 条原文</p><Button variant="outline" disabled={action.busy || !source || !target || !selected.length} onClick={() => {
        void action.mutate('POST task-groups/:id/memory/handoffs', { id: detail.task.id,
          body: { expected_version: detail.task.version, source_ticket_id: source, target_ticket_id: target, source_ids: selected } })
      }}>交给总控整理并交接</Button></div></details>}
    <Modal open={!!original} onClose={() => setOriginal(undefined)} title={'原始记忆 #' + (original?.seq ?? '')} closeLabel="关闭原文" className="fc-dialog">
      {original && <><p>{original.kind} · {original.actor} · {original.at}</p><pre className="fc-memory-text">{original.content}</pre><code>{original.hash}</code></>}
    </Modal>
  </section>
}

export function ProjectMemoryPanel({ id, standalone = false }: { id: string; standalone?: boolean }) {
  const { call } = usePanel(), [content, setContent] = useState(''), [readError, setReadError] = useState('')
  const { data, error, reload } = usePagePoll('project-memory:' + id, () => call('GET projects/:id/memory', { id }), [id])
  const action = useMutation(reload)
  const size = (value: number) => `${(value / 1024).toFixed(1)} KiB`
  const revision = data?.revision ? ` · v${data.revision}` : ''
  const contentView = <>
    <p>任务收尾后等待空闲整理。项目普通聊天正文累计至少 5000 字符、停止交流至少 6 小时后，后台会筛选有价值的内容。自动整理会保留原始聊天。通过项目对话列表删除聊天时，会一并清除相关记忆。</p>
    {error && <Message error>{error.message}</Message>}{(readError || action.error) && <Message error>{readError || action.error}</Message>}
    {!data && !error && <p>正在读取项目记忆…</p>}
    {data && <><p>{data.revision ? `已保存 ${size(data.total_bytes)} / ${size(data.limits.total)}` : '尚未整理项目记忆。'} · 索引上限 {size(data.limits.summary)} · 手册上限 {size(data.limits.handbook)}</p>
      {data.export_error && <Message error>{data.export_error}</Message>}
      <ul>{data.files.map(file => <li key={file.path}><Button variant="ghost" size="sm" onClick={() => {
        setReadError('')
        void call('GET projects/:id/memory/file', { id, query: { path: file.path } }).then(result => setContent(result.content))
          .catch(error => setReadError(error instanceof Error ? error.message : String(error)))
      }}>{file.path}</Button> · {size(file.bytes)}</li>)}</ul>
      <p className="fc-muted">{data.directory}</p>
      {data.jobs.filter((job, index) => index < 3 || job.retryable).map(job => <div key={job.id}><p>项目记忆 · {STATES[job.state]} · {new Date(job.created_at).toLocaleString('zh-CN')}
        {!!job.completed_batches && ` · 已保存 ${job.completed_batches} 批摘要`}</p>
        {job.source_title && <p className="fc-muted">{job.source_title}{(job.task_ids?.length ?? 0) > 1 && ` 等 ${job.task_ids!.length} 个来源`}</p>}
        {job.error && <p>{job.error}{job.retry_note}</p>}
        {job.state === 'failed' && job.conversation_id && (job.retryable || !job.task_hashes) && <Button variant="outline" disabled={action.busy} onClick={() => {
          setReadError('')
          void call('GET conversations/:id', { id: job.conversation_id! }).then(page => action.mutate('POST conversations/:id/memory/retry', {
            id: job.conversation_id!, body: { expected_revision: page.next_revision ?? 0 } }))
            .catch(error => setReadError(error instanceof Error ? error.message : String(error)))
        }}>重试对话记忆</Button>}
        {job.retryable && !job.conversation_id && <Button variant="outline" disabled={action.busy} onClick={() => {
          setReadError('')
          void action.mutate('POST projects/:id/memory/retry', { id, body: { job_id: job.id, expected_revision: data.revision } })
        }}>重试项目记忆</Button>}</div>)}
    </>}
    <Modal open={!!content} onClose={() => setContent('')} title="项目记忆文件" closeLabel="关闭项目记忆" className="fc-dialog"><pre className="fc-memory-text">{content}</pre></Modal>
  </>
  return standalone ? <section className="fc-card fc-memory" aria-label="项目记忆"><h3>项目记忆{revision}</h3>{contentView}</section>
    : <details><summary>项目长期记忆{revision}</summary>{contentView}</details>
}
