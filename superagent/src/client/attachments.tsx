/** Shared attachment drafts and persisted previews for all conversation entry points. */
import { useEffect, useId, useRef, useState, type ClipboardEvent, type DragEvent } from 'react'
import { usePanel } from './provider.tsx'
import { ApiError, usePoll } from './api.ts'
import { useComposerDraft } from './composer-drafts.ts'
import { DraftThumbnail, imageName } from './attachment-images.tsx'
import { Button, Icon, Modal, StateDot } from './controls.tsx'
import { ChatToolRecords } from './chat-tools.tsx'
import type { ChatToolEvent } from '../cluster/chat-tools.ts'
import type { AttachmentRef } from '../cluster/attachment-model.ts'
import type { AttachmentRun } from '../cluster/attachment-batches.ts'
import type { TaskGroupDetail } from '../cluster/model.ts'
import type { VisualArtifact } from '../cluster/visual-model.ts'
import { artifactUrl } from './visuals.tsx'
import { currentDeliveryArtifacts, DeliveryResults } from './task-delivery.tsx'
interface Draft { key: string; file: File; ref?: AttachmentRef; error?: string; uploading: boolean; controller?: AbortController }
export function useAttachmentDraft(disabled = false, scope?: string) {
  const { call } = usePanel(), [items, setItems] = useComposerDraft<Draft[]>(scope && scope + ':files', []), [error, setError] = useState('')
  const lock = useRef(false)
  const queue = useRef<Draft[]>([])
  const active = useRef<AbortController>()
  useEffect(() => () => {
    active.current?.abort()
    queue.current = []
    if (scope) setItems(rows => rows.map(row => row.uploading ? { ...row, uploading: false, error: '上传已中断，请重试。' } : row))
  }, [scope, setItems])
  const fileInput = useRef<HTMLInputElement>(null)
  async function upload(item: Draft) {
    const controller = new AbortController()
    active.current = controller
    setItems(items => items.map(row => row.key === item.key ? { ...row, uploading: true, error: undefined, controller } : row))
    try {
      const ref = await call('POST attachments/content', { query: { name: item.file.name }, body: item.file, idempotency_key: item.key, signal: controller.signal })
      setItems(items => items.map(row => row.key === item.key ? { ...row, ref, uploading: false } : row))
    } catch (error) { setItems(items => items.map(row => row.key === item.key && row.controller === controller ? { ...row, uploading: false, error: error instanceof Error ? error.message : '附件上传失败。' } : row)) }
  }
  async function enqueue(drafts: Draft[]) {
    queue.current.push(...drafts)
    if (lock.current) return
    lock.current = true
    try { while (queue.current.length) await upload(queue.current.shift()!) } finally { lock.current = false }
  }
  function add(files: File[]) {
    if (disabled || !files.length) return
    setError('')
    const drafts = files.map(file => ({ key: crypto.randomUUID(), file, uploading: !!file.size,
      ...!file.size ? { error: '保存失败：文件不能为空。' } : {} }))
    setItems(items => [...items, ...drafts])
    void enqueue(drafts.filter(item => item.uploading))
  }
  async function remove(item: Draft) {
    if (disabled) return
    if (item.uploading) {
      queue.current = queue.current.filter(row => row.key !== item.key)
      item.controller?.abort()
    }
    try {
      if (item.ref) await call('DELETE attachments/:id', { id: item.ref.id, idempotency_key: crypto.randomUUID() })
      setItems(items => items.filter(row => row.key !== item.key))
    } catch (error) {
      if (error instanceof ApiError && error.missing) setItems(items => items.filter(row => row.key !== item.key))
      else setError(error instanceof Error ? error.message : '移除失败。')
    }
  }
  const uploading = items.some(item => item.uploading)
  const blocked = uploading || items.some(item => !item.ref)
  const refs = items.flatMap(item => item.ref ?? [])
  return {
    browse: () => fileInput.current?.click(),
    addButton: <><input ref={fileInput} type="file" hidden multiple aria-label="选择附件" disabled={disabled} onChange={event => {
      const files = Array.from(event.target.files ?? []); event.target.value = ''; void add(files)
    }} /><Button className="fc-composer-add" aria-label="添加附件" title="添加图片或文件" disabled={disabled} icon={<Icon name="plus" size={20} />} onClick={() => fileInput.current?.click()} /></>,
    refs, ids: refs.map(file => file.id), blocked, hasFiles: items.length > 0,
    clear: () => { setItems([]); setError('') },
    onPaste: (event: ClipboardEvent) => {
      const files = Array.from(event.clipboardData?.files ?? [])
      if (files.length) { event.preventDefault(); void add(files) }
    },
    onDragOver: (event: DragEvent) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault() },
    onDrop: (event: DragEvent) => { if (event.dataTransfer.files.length) { event.preventDefault(); void add(Array.from(event.dataTransfer.files)) } },
    picker: items.length || error ? <div className="fc-attachment-picker">
      <ul className="fc-attachments" aria-label="待发送附件">{items.map(item => {
        const image = imageName(item.file.name) && !item.error
        const action = item.uploading ? '取消上传' : '移除'
        const label = `${action} ${item.file.name}`
        return <li key={item.key} className={image ? 'fc-draft-image' : undefined}>
          <DraftThumbnail file={item.file} saved={item.ref} />
          {image ? <>
            {item.uploading && <div className="fc-draft-uploading" role="status">
              <StateDot state="ongoing" /><span className="fc-sr-only">{item.file.name} 上传中…</span>
            </div>}
            <button type="button" className="fc-draft-remove" aria-label={label} title={label} disabled={disabled}
              onClick={() => void remove(item)}><Icon name="close" size={12} /></button>
          </> : <>
            <span><strong>{item.file.name}</strong><small>{item.uploading ? '上传中…' : item.error ?? `原件已保存 · ${(item.file.size / 1024).toFixed(1)} KiB`}</small></span>
            {item.error && <Button disabled={disabled || uploading} onClick={() => void enqueue([item])}>重试</Button>}
            <Button aria-label={label} disabled={disabled} onClick={() => void remove(item)}>{action}</Button>
          </>}
        </li>
      })}</ul>
      {error && <p role="alert">{error}</p>}
    </div> : null,
  }
}
function SavedAttachment({ file, onReference }: { file: AttachmentRef; onReference?: (file: AttachmentRef) => void }) {
  const [preview, setPreview] = useState(false)
  const url = `/orchestrator/api/attachments/${encodeURIComponent(file.id)}`
  const state = file.file?.state === 'dirty' ? ' · 原件已变更' : file.file?.state === 'missing' ? ' · 原路径文件已移除' : ''
  const previewable = /^(?:text\/|image\/|application\/(?:pdf|json)$)/.test(file.media_type)
  return <li><span><strong>{file.name}</strong><small>{(file.bytes / 1024).toFixed(1)} KiB{file.page_count ? ` · ${file.page_count} 页 · 视觉读取` : ''}</small></span>
    <small>{state}{file.file?.error_code === 'file_locked' ? ' · 文件被其他程序占用，请关闭后重试' : ''}</small>
    {previewable && <Button onClick={() => setPreview(!preview)}>{preview ? '收起' : '预览'}</Button>}
    <a href={url + '/content'} download={file.name}>下载原文件</a>
    {onReference && <Button onClick={() => onReference(file)}>引用附件</Button>}
    {preview && <div className="fc-attachment-preview"><iframe title={file.name} src={url + '/preview'} sandbox="allow-scripts" style={{ width: '100%', height: '50vh', border: 0 }} /></div>}
  </li>
}
export function AttachmentProgress({ id, runs: providedRuns, onReload }: { id: string; runs?: AttachmentRun[]; onReload?: () => Promise<unknown> }) {
  const { call } = usePanel(), [error, setError] = useState('')
  const polled = usePoll(
    () => call('GET attachment-runs/:id', { id }),
    [id, providedRuns !== undefined],
    providedRuns !== undefined ? null : rows => rows?.some(run => run.state === 'active') ? 1000 : 15000,
  )
  const data = providedRuns ?? polled.data
  const reload = onReload ?? polled.reload
  async function control(input: string, action: 'pause' | 'resume' | 'skip' | 'retry', batch_id?: string) {
    setError('')
    try { await call('POST attachment-runs/:id/:input/control', { id, input, body: { action, batch_id }, idempotency_key: crypto.randomUUID() }); await reload() }
    catch (error) { setError(error instanceof Error ? error.message : '操作失败。') }
  }
  const visible = data?.filter(run => run.saved || run.batches.length || run.failures.length) ?? []
  if (!visible.length) return null
  const live = visible.find(run => run.state === 'active'), current = live?.batches.filter(batch => batch.state !== 'skipped')
  const position = current?.findIndex(batch => batch.state === 'running') ?? -1
  const stateLabels = { active: '处理中', paused: '已暂停', completed: '已完成', cancelled: '已取消' } as const
  return <details className="fc-attachment-progress" open={live ? true : undefined}><summary>{live ? `附件已保存 ${live.saved} 个 · ${position >= 0 ? `正在处理第 ${position + 1}/${current!.length} 批` : '等待安排读取'}` : `附件处理记录（${visible.length}）`}</summary>
    <div className="fc-attachment-runs">{visible.map(run => {
      const planned = run.batches.filter(batch => batch.state !== 'skipped')
      const active = planned.findIndex(batch => batch.state === 'running'), done = planned.filter(batch => batch.state === 'completed').length
      const pending = run.batches.filter(batch => batch.state === 'pending').length
      const hasActions = run.state === 'active' || pending > 0
      const issues = run.batches.filter(batch => ['unknown', 'failed'].includes(batch.state))
      return <section className="fc-attachment-run" key={run.id}>
        <header className="fc-attachment-run-head">
          <p role="status">已保存 {run.saved} 个 · 已处理 {done}/{planned.length} 批{active >= 0 ? ` · 正在处理第 ${active + 1} 批` : pending ? ` · ${pending} 批待处理` : ''}</p>
          <span className="fc-badge" data-state={run.state === 'active' ? 'running' : run.state === 'completed' ? 'completed' : run.state === 'paused' ? 'awaiting_pause' : undefined}>{stateLabels[run.state]}</span>
        </header>
        {hasActions && <div className="fc-actions">
          {run.state === 'active' && <Button size="sm" variant="outline" onClick={() => { void control(run.input_id, 'pause') }}>暂停后续批次</Button>}
          {pending > 0 && run.state !== 'active' && <Button size="sm" variant="outline" onClick={() => { void control(run.input_id, 'resume') }}>继续只读处理</Button>}
          {pending > 0 && <Button size="sm" variant="outline" onClick={() => { void control(run.input_id, 'skip') }}>跳过剩余批次</Button>}
        </div>}
        {issues.map(batch => <div className="fc-attachment-run-issue" key={batch.id}>
          <p>第 {run.batches.indexOf(batch) + 1} 批：{batch.error ?? '读取失败'}</p>
          <Button size="sm" variant="outline" onClick={() => { void control(run.input_id, 'retry', batch.id) }}>仅重试此批读取</Button>
        </div>)}
        {run.failures.map((file, index) => <p className="fc-attachment-run-failure" key={file.id + ':' + index}>{file.name}：{file.error}</p>)}
        {run.result && <p className="fc-attachment-run-result">{run.result}</p>}
      </section>
    })}</div>{error && <p className="fc-attachment-run-failure" role="alert">{error}</p>}</details>
}
export function TaskAttachmentList({ id, conversation = false, toolbar = false, toolEvents = [], detail, onReference, openRequest }: { id: string; openRequest?: number; conversation?: boolean; toolbar?: boolean; toolEvents?: ChatToolEvent[]; detail?: TaskGroupDetail; onReference?: (file: AttachmentRef) => void }) {
  const { call } = usePanel(), { data, error } = usePoll(() => conversation ? call('GET conversations/:id/attachments', { id }) : call('GET task-groups/:id/attachments', { id }), [id, conversation])
  const outputs = usePoll(() => call('GET artifacts', { query: { scope_id: id } }), [id])
  const [preview, setPreview] = useState<Omit<VisualArtifact, 'data' | 'owner'>>()
  const results = currentDeliveryArtifacts(detail?.delivery)
  const historyCount = detail?.delivery?.artifacts.filter(item => !results.some(current => current.id === item.id)).length ?? 0
  const files = outputs.data?.filter(file => !detail?.delivery?.artifacts.some(result => result.sha256 === file.sha256 && result.name === file.name)) ?? []
  const [open, setOpen] = useState(false), root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null), panelId = useId()
  useEffect(() => { setOpen(false); setPreview(undefined) }, [id, conversation])
  useEffect(() => { if (openRequest) { setOpen(true); trigger.current?.focus() } }, [openRequest])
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
    {!!data?.length && <section className="fc-file-group"><h4>输入文件（{data.length}）</h4><ul className="fc-attachments">{data.map(file => <SavedAttachment key={file.id} file={file} onReference={onReference} />)}</ul></section>}
    {(!!results.length || !!historyCount || !!files.length || !!detail?.delivery?.legacy_import_issues?.length) && <section className="fc-file-group"><h4>输出文件（{results.length + historyCount + files.length}）</h4>
      {!!files.length && <ul className="fc-attachments">{files.map(file => <li key={file.id}><span><strong>{file.name}</strong><small>{(file.bytes / 1024).toFixed(1)} KiB</small></span>
        {/^(?:text\/|image\/|application\/(?:pdf|json)$)/.test(file.media_type) && <Button onClick={() => setPreview(file)}>预览</Button>}
        <a href={artifactUrl(file.id, id, 'download')} download={file.name}>下载原文件</a></li>)}</ul>}
      {detail && <DeliveryResults detail={detail} compact />}
    </section>}
    <ChatToolRecords events={toolEvents} />
    <AttachmentProgress id={id} /></>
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
