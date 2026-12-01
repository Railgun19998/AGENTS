/** Shared attachment drafts and persisted previews for all conversation entry points. */
import { useEffect, useId, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import { usePanel } from './provider.tsx'
import { usePoll } from './api.ts'
import { Button, Icon, Modal } from './controls.tsx'
import { ChatToolRecords } from './chat-tools.tsx'
import type { ChatToolEvent } from '../cluster/chat-tools.ts'
import { ATTACHMENT_ACCEPT, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, type AttachmentRef, type ModelAttachment } from '../cluster/attachment-model.ts'
import type { TaskGroupDetail } from '../cluster/model.ts'
import type { VisualArtifact } from '../cluster/visual-model.ts'
import { artifactUrl } from './visuals.tsx'
import { currentDeliveryArtifacts, DeliveryResults } from './task-delivery.tsx'
interface Draft { key: string; file: File; ref?: AttachmentRef; preview?: string; error?: string; uploading: boolean }
const dataUrl = (file: File) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader(); reader.onerror = () => reject(new Error('无法读取文件，请重新选择。'))
  reader.onload = () => resolve(String(reader.result)); reader.readAsDataURL(file)
})
export function useAttachmentDraft(disabled = false) {
  const { call } = usePanel(), [items, setItems] = useState<Draft[]>([]), [error, setError] = useState('')
  const latest = useRef(items), lock = useRef(false)
  const fileInput = useRef<HTMLInputElement>(null)
  latest.current = items
  async function upload(item: Draft) {
    setItems(items => items.map(row => row.key === item.key ? { ...row, uploading: true, error: undefined } : row))
    try {
      const url = await dataUrl(item.file)
      const ref = await call('POST attachments', { body: { name: item.file.name, data: url.slice(url.indexOf(',') + 1) }, idempotency_key: item.key })
      setItems(items => items.map(row => row.key === item.key ? { ...row, ref, uploading: false,
        preview: ref.kind === 'image' ? url : undefined } : row))
    } catch (error) { setItems(items => items.map(row => row.key === item.key ? { ...row, uploading: false, error: error instanceof Error ? error.message : '附件上传失败。' } : row)) }
  }
  async function add(files: File[]) {
    if (disabled || lock.current || !files.length) return
    setError('')
    if (files.length + latest.current.length > MAX_ATTACHMENTS) { setError('每条消息最多选择 8 个附件。'); return }
    if (files.some(file => !file.size || file.size > MAX_ATTACHMENT_BYTES)) { setError('文件不能为空，每个文件不能超过 8 MiB。'); return }
    const drafts = files.map(file => ({ key: crypto.randomUUID(), file, uploading: true }))
    lock.current = true
    setItems(items => [...items, ...drafts])
    try { for (const item of drafts) await upload(item) } finally { lock.current = false }
  }
  async function remove(item: Draft) {
    if (disabled || item.uploading) return
    try {
      if (item.ref) await call('DELETE attachments/:id', { id: item.ref.id, idempotency_key: crypto.randomUUID() })
      setItems(items => items.filter(row => row.key !== item.key))
    } catch (error) { setError(error instanceof Error ? error.message : '移除失败。') }
  }
  const blocked = items.some(item => item.uploading || !item.ref)
  return {
    browse: () => fileInput.current?.click(),
    addButton: <><input ref={fileInput} type="file" hidden multiple accept={ATTACHMENT_ACCEPT} aria-label="选择附件" disabled={disabled} onChange={event => {
      const files = Array.from(event.target.files ?? []); event.target.value = ''; void add(files)
    }} /><Button className="fc-composer-add" aria-label="添加附件" title="添加图片或文件" disabled={disabled} icon={<Icon name="plus" size={20} />} onClick={() => fileInput.current?.click()} /></>,
    ids: items.flatMap(item => item.ref ? [item.ref.id] : []), blocked, hasFiles: items.length > 0,
    clear: () => { setItems([]); setError('') },
    onPaste: (event: ClipboardEvent) => {
      const files = Array.from(event.clipboardData?.files ?? [])
      if (files.length) { event.preventDefault(); void add(files) }
    },
    onDragOver: (event: DragEvent) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault() },
    onDrop: (event: DragEvent) => { if (event.dataTransfer.files.length) { event.preventDefault(); void add(Array.from(event.dataTransfer.files)) } },
    picker: items.length || error ? <div className="fc-attachment-picker">
      <ul className="fc-attachments" aria-label="待发送附件">{items.map(item => <li key={item.key}>
        {item.preview && <img src={item.preview} alt={item.file.name} />}
        <span><strong>{item.file.name}</strong><small>{item.uploading ? '上传 / 解析中…' : item.error ?? `已上传 · ${(item.file.size / 1024).toFixed(1)} KiB${item.ref?.page_count ? ` · ${item.ref.page_count} 页` : ''}`}</small></span>
        {item.error && <Button disabled={disabled || lock.current} onClick={() => { void upload(item) }}>重试</Button>}
        <Button aria-label={`移除 ${item.file.name}`} disabled={disabled || item.uploading} onClick={() => { void remove(item) }}>移除</Button>
      </li>)}</ul>
      {error && <p role="alert">{error}</p>}
    </div> : null,
  }
}
function SavedAttachment({ file }: { file: AttachmentRef }) {
  const { call } = usePanel(), [value, setValue] = useState<ModelAttachment>(), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  async function load() { setBusy(true); try { const result = await call('GET attachments/:id', { id: file.id }); setValue(result); return result }
    catch (error) { setError(error instanceof Error ? error.message : '无法读取附件。') } finally { setBusy(false) } }
  async function download() {
    const result = value ?? await load()
    if (!result) return
    const bytes = Uint8Array.from(atob(result.data), char => char.charCodeAt(0)), url = URL.createObjectURL(new Blob([bytes], { type: result.media_type }))
    const link = document.createElement('a'); link.href = url; link.download = result.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return <li><span><strong>{file.name}</strong><small>{(file.bytes / 1024).toFixed(1)} KiB{file.page_count ? ` · ${file.page_count} 页 · 视觉读取` : ''}</small></span>
    <Button disabled={busy} onClick={() => { if (value) setValue(undefined); else void load() }}>{value ? '收起' : busy ? '读取中…' : '预览'}</Button>
    <Button disabled={busy} onClick={() => { void download() }}>下载原文件</Button>
    {error && <p role="alert">{error}</p>}
    {value && <div className="fc-attachment-preview">{value.kind === 'image' ? <img src={`data:${value.media_type};base64,${value.data}`} alt={value.name} />
      : value.kind === 'pdf' ? value.pages?.map(page => <figure key={page.page}><figcaption>第 {page.page} 页</figcaption><img src={`data:image/png;base64,${page.data}`} alt={`${value.name} 第 ${page.page} 页`} /></figure>)
      : <pre>{value.text}</pre>}</div>}
  </li>
}
export function TaskAttachmentList({ id, conversation = false, toolbar = false, toolEvents = [], detail }: { id: string; conversation?: boolean; toolbar?: boolean; toolEvents?: ChatToolEvent[]; detail?: TaskGroupDetail }) {
  const { call } = usePanel(), { data, error } = usePoll(() => conversation ? call('GET conversations/:id/attachments', { id }) : call('GET task-groups/:id/attachments', { id }), [id, conversation])
  const outputs = usePoll(() => call('GET artifacts', { query: { scope_id: id } }), [id])
  const [preview, setPreview] = useState<Omit<VisualArtifact, 'data' | 'owner'>>()
  const results = currentDeliveryArtifacts(detail?.delivery)
  const historyCount = detail?.delivery?.artifacts.filter(item => !results.some(current => current.id === item.id)).length ?? 0
  const files = outputs.data?.filter(file => !detail?.delivery?.artifacts.some(result => result.sha256 === file.sha256 && result.name === file.name)) ?? []
  const [open, setOpen] = useState(false), root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), panelId = useId()
  useEffect(() => { setOpen(false); setPreview(undefined) }, [id, conversation])
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node) && !(event.target as Element).closest('[role="dialog"]')) setOpen(false) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape' && !document.querySelector('.dt-modal-root')) { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus() } }
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [open])
  if (!data?.length && !results.length && !historyCount && !files.length && !toolEvents.length && !error && !outputs.error && !detail?.delivery?.legacy_import_issues?.length) return null
  const title = (conversation ? '对话文件' : '任务文件') + (toolEvents.length ? '与工具记录' : '')
  const count = (data?.length ?? 0) + results.length + historyCount + files.length + toolEvents.length
  const content = <>{(error || outputs.error) && <p role="alert">{error?.message ?? outputs.error?.message}</p>}
    {!!data?.length && <section className="fc-file-group"><h4>输入文件（{data.length}）</h4><ul className="fc-attachments">{data.map(file => <SavedAttachment key={file.id} file={file} />)}</ul></section>}
    {(!!results.length || !!historyCount || !!files.length || !!detail?.delivery?.legacy_import_issues?.length) && <section className="fc-file-group"><h4>输出文件（{results.length + historyCount + files.length}）</h4>
      {!!files.length && <ul className="fc-attachments">{files.map(file => <li key={file.id}><span><strong>{file.name}</strong><small>{(file.bytes / 1024).toFixed(1)} KiB</small></span>
        {/^(?:text\/|image\/|application\/(?:pdf|json)$)/.test(file.media_type) && <Button onClick={() => setPreview(file)}>预览</Button>}
        <a href={artifactUrl(file.id, id, 'download')} download={file.name}>下载原文件</a></li>)}</ul>}
      {detail && <DeliveryResults detail={detail} compact />}
    </section>}
    <ChatToolRecords events={toolEvents} /></>
  const filePreview = <Modal open={!!preview} onClose={() => setPreview(undefined)} title={preview?.name ?? '文件预览'} closeLabel="关闭" className="fc-dialog">
    {preview && <iframe title={preview.name} src={artifactUrl(preview.id, id)} sandbox="allow-scripts" style={{ width: '100%', height: '65vh', border: 0 }} />}
  </Modal>
  if (!toolbar) return <details className="fc-task-attachments"><summary>{title}（{count}）</summary>{content}{filePreview}</details>
  return <div className="fc-task-files" ref={root}>
    <button ref={trigger} type="button" className="dt-btn dt-btn-ghost fc-attachment-trigger" aria-label={`${title}（${count}）`} title={`${title}（${count}）`} aria-haspopup="dialog" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}><Icon name="file" /><span>{error || outputs.error ? '!' : count}</span></button>
    {open && <div id={panelId} className="fc-attachment-menu" role="dialog" aria-label={title}><header><strong>{title}（{count}）</strong><Button aria-label="关闭附件列表" icon={<Icon name="close" />} onClick={() => { setOpen(false); trigger.current?.focus() }} /></header>
      {content}
    </div>}
    {filePreview}
  </div>
}
