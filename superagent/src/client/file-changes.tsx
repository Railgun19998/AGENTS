/** Immutable file summaries stay beneath their owning chat reply or delivery closing reply. */
import { useEffect, useState } from 'react'
import { usePanel } from './provider.tsx'
import { Button, Icon, Modal } from './controls.tsx'
import type { FileChange, FileChangeSummary } from '../cluster/file-changes.ts'
import { resultUrl } from './task-delivery.tsx'

const kind = { added: '新增', modified: '修改', deleted: '删除', registered: '已登记成果' }
const fileUrl = (id: string, reply: string, path: string) => `/orchestrator/api/file-links/preview?scope_id=${encodeURIComponent(id)}&path=${encodeURIComponent(path)}&reply_id=${encodeURIComponent(reply)}`
const previewUrl = (id: string, reply: string, file: FileChange) => file.artifact ? resultUrl(file.artifact.task_id, file.artifact.id, 'preview') : fileUrl(id, reply, file.path)
function Counts({ added, removed }: { added: number; removed: number }) {
  return <span className="fc-file-change-counts"><span className="is-added">+{added}</span><span className="is-removed">-{removed}</span></span>
}
function FileName({ id, reply, file }: { id: string; reply: string; file: FileChange }) {
  return file.kind === 'deleted' && !file.artifact ? <span className="fc-file-change-path" title={file.path}>{file.path}</span>
    : <a className="dt-inline-link fc-file-change-path" href={previewUrl(id, reply, file)} title={file.path} target="_blank" rel="noopener noreferrer">{file.path}</a>
}
export function FileChangesCard({ id, replyId }: { id: string; replyId: string }) {
  const { call } = usePanel(), [summary, setSummary] = useState<FileChangeSummary>(), [loadError, setLoadError] = useState('')
  const [expanded, setExpanded] = useState(false), [open, setOpen] = useState(false)
  const [details, setDetails] = useState<FileChangeSummary>(), [busy, setBusy] = useState(false), [failure, setFailure] = useState('')
  useEffect(() => {
    let active = true
    setExpanded(false); setOpen(false); setDetails(undefined); setFailure(''); setSummary(undefined); setLoadError('')
    void call('GET file-changes', { query: { scope_id: id, reply_id: replyId } })
      .then(value => { if (active) setSummary(value) }, error => { if (active) setLoadError(error instanceof Error ? error.message : '文件汇总读取失败。') })
    return () => { active = false }
  }, [id, replyId])
  async function showChanges() {
    setOpen(true); setBusy(true); setFailure(''); setDetails(undefined)
    try { setDetails(await call('GET file-changes', { query: { scope_id: id, reply_id: replyId, details: '1' } })) }
    catch (error) { setFailure(error instanceof Error ? error.message : '文件差异读取失败。') }
    finally { setBusy(false) }
  }
  if (loadError) return <p className="fc-file-changes-note" role="status">{loadError}</p>
  if (summary?.scope_id !== id || summary.reply_id !== replyId || !summary.files.length && !summary.partial) return null
  const files = summary.files, visible = expanded ? files : files.slice(0, 3)
  const known = files.filter(file => file.added !== undefined && file.removed !== undefined)
  const totals = { added: known.reduce((sum, file) => sum + file.added!, 0), removed: known.reduce((sum, file) => sum + file.removed!, 0) }
  return <section className="fc-file-changes" aria-label="文件变更汇总">
    <header><span className="fc-file-changes-icon" aria-hidden="true"><Icon name="file" size={23} /></span>
      <div><strong>{files.length ? `已汇总 ${files.length} 个文件` : '文件变更统计受限'}</strong>
        {!!known.length && <Counts {...totals} />}</div>
      <Button variant="outline" disabled={!files.length} onClick={() => { void showChanges() }}>查看更改</Button>
    </header>
    {!!files.length && <ul aria-label="变更文件">{visible.map(file => <li key={file.path}><FileName id={id} reply={replyId} file={file} />
      {file.added !== undefined && file.removed !== undefined ? <Counts added={file.added} removed={file.removed} /> : <small>{kind[file.kind]} · {(file.bytes / 1024).toFixed(1)} KiB</small>}
    </li>)}</ul>}
    {files.length > 3 && <button type="button" className="fc-file-changes-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? '收起文件列表' : `再显示 ${files.length - 3} 个文件`}<span aria-hidden="true">{expanded ? '⌃' : '⌄'}</span></button>}
    {(summary.partial || known.length < files.length) && <small className="fc-file-changes-note">{summary.partial ? '部分文件未能完整统计。' : '增删行数仅统计可比较的文本文件。'}</small>}
    <Modal open={open} onClose={() => setOpen(false)} title="文件变更" closeLabel="关闭" className="fc-dialog fc-file-change-dialog"
      description="这条答复对应的文件汇总；差异记录固定保留，普通文件链接读取原工作目录中的当前版本，正式成果链接读取登记版本。">
      {busy && <p role="status">正在读取文件差异…</p>}{failure && <p role="alert">{failure}</p>}
      {(details?.scope_id === id && details.reply_id === replyId ? details.files : []).map(file => <section className="fc-file-change-detail" key={file.path}><header><FileName id={id} reply={replyId} file={file} /><small>{kind[file.kind]}</small>
        {file.added !== undefined && file.removed !== undefined && <Counts added={file.added} removed={file.removed} />}</header>
        {file.diff !== undefined ? <pre>{file.diff}</pre> : <p>此文件没有可展示的文本差异。</p>}
        {file.diff_truncated && <p>差异预览已缩短，增删行数按完整比较结果统计。</p>}
        {(file.kind !== 'deleted' || file.artifact) && <a className="dt-inline-link" href={file.artifact ? resultUrl(file.artifact.task_id, file.artifact.id, 'download') : fileUrl(id, replyId, file.path)} download={file.artifact?.name ?? file.path.split('/').at(-1)}>{file.artifact ? '下载登记版本' : '下载当前文件'}</a>}
      </section>)}
    </Modal>
  </section>
}
