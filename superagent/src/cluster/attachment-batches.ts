/** Saved originals have no count limit. This planner budgets the encoded model payload. */
import { ATTACHMENT_BATCH_BUDGET, type ModelAttachment } from './attachment-model.ts'
import type { Store } from '../app/store.ts'
import { ClusterError } from './model.ts'
export type AttachmentBudget = typeof ATTACHMENT_BATCH_BUDGET
export interface AttachmentBatch {
  id: string; files: { id: string; selection?: ModelAttachment['selection'] }[]
  state: 'pending' | 'running' | 'completed' | 'unknown' | 'failed' | 'skipped'; error?: string
  attempts: number; started_at?: string; completed_at?: string; notes?: { attachment_id: string; summary: string }[]
  attempt_history?: { attempt: number; state: AttachmentBatch['state']; started_at?: string; ended_at: string; error?: string }[]
}
export interface AttachmentRun {
  id: string; scope: string; owner: string; input_id: string; saved: number; budget: AttachmentBudget
  state: 'active' | 'paused' | 'completed' | 'cancelled'; batches: AttachmentBatch[]
  failures: { id: string; name: string; error: string }[]; updated_at: string
  revision?: number
  goal?: string; result?: string; handoff?: string
  /** Newly bound originals remain outside this turn until a matching steering receipt confirms delivery. */
  withheld_attachment_ids?: string[]
  guidance?: { id: number; input_id?: string; text: string; state: 'pending' | 'queued' | 'delivered' | 'rejected' | 'unknown'; at: string }[]
}
export const attachmentRunKey = (scope: string, input: string) => `attachment-run:${scope}:${input}`
/** A view retains provenance and ranges, fetching only the chosen source when consumed. */
export function attachmentView(file: ModelAttachment, selection = file.selection): ModelAttachment {
  const view: ModelAttachment = { id: file.id, name: file.name, media_type: file.media_type, bytes: file.bytes, sha256: file.sha256,
    kind: file.kind, created_at: file.created_at, page_count: file.page_count, observation: file.observation, data: '', ...(selection ? { selection } : {}) }
  Object.defineProperties(view, {
    data: { enumerable: true, get: () => file.kind === 'image' ? file.data : '' },
    text: { enumerable: true, get: () => selection?.text_start !== undefined ? file.text?.slice(selection.text_start - (file.selection?.text_start ?? 0), selection.text_end === undefined ? undefined : selection.text_end - (file.selection?.text_start ?? 0)) : file.text },
    pages: { enumerable: true, get: () => selection?.pages ? file.pages?.filter(page => selection.pages!.includes(page.page)) : file.pages },
  })
  return view
}
/** Replanning removes already-selected ranges from pending work instead of silently dropping or rereading the rest. */
export function unreadAttachmentParts(file: ModelAttachment, selected: ModelAttachment[]): ModelAttachment[] {
  const reads = selected.filter(read => read.id === file.id)
  if (!reads.length) return [file]
  if (reads.some(read => !read.selection)) return []
  const pages = file.pages
  if (pages) {
    const readPages = new Set(reads.flatMap(read => read.selection?.pages ?? [])), remaining = pages.map(page => page.page).filter(page => !readPages.has(page))
    return remaining.length ? [attachmentView(file, { pages: remaining })] : []
  }
  const start = file.selection?.text_start ?? 0, end = start + (file.text?.length ?? 0)
  let spans = [{ start, end }]
  for (const read of reads) {
    const from = read.selection!.text_start!, to = read.selection!.text_end!
    spans = spans.flatMap(span => to <= span.start || from >= span.end ? [span] : [
      ...(from > span.start ? [{ start: span.start, end: from }] : []), ...(to < span.end ? [{ start: to, end: span.end }] : []),
    ])
  }
  return spans.map(span => attachmentView(file, { text_start: span.start, text_end: span.end }))
}
export function attachmentCost(files: ModelAttachment[]) {
  const texts: { id: string; name: string; sha256: string; selection?: ModelAttachment['selection']; text?: string }[] = [], images: string[] = []
  for (const file of files) {
    if (file.kind === 'image') { images.push(`data:${file.media_type};base64,${file.data}`); continue }
    const pages = file.pages
    texts.push({ id: file.id, name: file.name, sha256: file.sha256, selection: file.selection,
      text: pages ? pages.map(page => `[第 ${page.page} 页]\n${page.text}`).join('\n\n') : file.text })
    images.push(...(pages ?? []).map(page => `data:image/png;base64,${page.data}`))
  }
  return { bytes: Buffer.byteLength(JSON.stringify({ texts, images })), images: images.length,
    chars: texts.reduce((sum, file) => sum + (file.text?.length ?? 0), 0) }
}
export function attachmentBudget(limits: Partial<AttachmentBudget> = {}): AttachmentBudget {
  return Object.fromEntries(Object.entries(ATTACHMENT_BATCH_BUDGET).map(([key, value]) => {
    const limit = limits[key as keyof AttachmentBudget]
    if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) throw new Error('附件批次预算无效。')
    return [key, Math.min(value, limit ?? value)]
  })) as AttachmentBudget
}
export function fitsAttachments(files: ModelAttachment[], budget: AttachmentBudget) {
  const cost = attachmentCost(files)
  return cost.bytes <= Math.floor(budget.bytes * .95) && cost.images <= budget.images && cost.chars <= budget.chars
}
export function planAttachmentBatches(files: ModelAttachment[], budget = attachmentBudget()) {
  const batches: ModelAttachment[][] = [], failures: AttachmentRun['failures'] = []
  let current: ModelAttachment[] = []
  const push = (file: ModelAttachment) => {
    if (!fitsAttachments([file], budget)) { failures.push({ id: file.id, name: file.name, error: '单个读取片段超过当前运行时预算；原件仍保存，请缩小范围或更换运行时。' }); return }
    if (current.length && !fitsAttachments([...current, file], budget)) { batches.push(current); current = [] }
    current.push(file)
  }
  for (const file of files) {
    if (fitsAttachments([file], budget)) { push(file); continue }
    if (file.pages?.length) {
      const numbers = file.pages.map(page => page.page)
      for (const page of numbers) push(attachmentView(file, { pages: [page] }))
    } else if (file.text) {
      // Binary search an exact source range; never silently truncate a document.
      let start = 0
      while (start < file.text.length) {
        let low = start, high = Math.min(file.text.length, start + budget.chars)
        while (low < high) {
          const end = Math.ceil((low + high) / 2)
          if (fitsAttachments([attachmentView(file, { text_start: (file.selection?.text_start ?? 0) + start, text_end: (file.selection?.text_start ?? 0) + end })], budget)) low = end
          else high = end - 1
        }
        if (low === start) { push(attachmentView(file, { text_start: (file.selection?.text_start ?? 0) + start, text_end: (file.selection?.text_start ?? 0) + file.text.length })); break }
        push(attachmentView(file, { text_start: (file.selection?.text_start ?? 0) + start, text_end: (file.selection?.text_start ?? 0) + low })); start = low
      }
    } else push(file)
  }
  if (current.length) batches.push(current)
  return { batches, failures }
}
export function saveAttachmentRun(store: Store, run: AttachmentRun) {
  run.revision = (run.revision ?? 0) + 1
  run.updated_at = new Date().toISOString(); store.set(attachmentRunKey(run.scope, run.input_id), run)
}
export function recordBatchAttempt(batch: AttachmentBatch) {
  if (!batch.attempts || batch.attempt_history?.some(attempt => attempt.attempt === batch.attempts)) return
  batch.attempt_history = [...(batch.attempt_history ?? []), { attempt: batch.attempts, state: batch.state,
    started_at: batch.started_at, ended_at: new Date().toISOString(), error: batch.error }]
}
export function listAttachmentRuns(store: Store, scope: string, owner: string): AttachmentRun[] {
  const runs = store.keys(`attachment-run:${scope}:`).map(key => store.get<AttachmentRun>(key)!).filter(run => run.owner === owner && (run.saved || run.batches.length || run.failures.length))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
  const pending = runs.filter(run => run.batches.some(batch => ['pending', 'running', 'unknown', 'failed'].includes(batch.state)))
  return [...pending, ...runs.filter(run => !pending.includes(run)).slice(0, 10)]
}
export function controlAttachmentRun(store: Store, scope: string, input: string, owner: string, action: 'pause' | 'resume' | 'skip' | 'retry', batchId?: string) {
  const run = store.get<AttachmentRun>(attachmentRunKey(scope, input))
  if (!run || run.owner !== owner) throw new ClusterError(404, 'attachment_run_missing', '附件处理记录不存在。')
  if (['resume', 'retry'].includes(action) && run.batches.some(batch => batch.state === 'running')) throw new ClusterError(409, 'attachment_batch_running', '当前批次正在处理，请在批次结束后操作。')
  if (action === 'retry') {
    const batch = run.batches.find(batch => batch.id === batchId)
    if (!batch || !['unknown', 'failed'].includes(batch.state)) throw new ClusterError(409, 'attachment_retry_invalid', '只能重试失败或结果未知的读取批次。')
    recordBatchAttempt(batch)
    batch.state = 'pending'; batch.error = undefined
  } else if (action === 'skip') {
    for (const batch of run.batches) if (batch.state === 'pending' && (!batchId || batch.id === batchId)) batch.state = 'skipped'
  }
  if (action === 'resume' || action === 'retry') delete run.result
  const remaining = run.batches.some(batch => batch.state === 'pending' || batch.state === 'running')
  if (action === 'pause') { run.state = 'paused'; run.result = '附件读取已暂停，可手动继续剩余批次。' }
  else if (remaining) {
    if (action !== 'skip') run.state = 'active'
  } else run.state = run.batches.some(batch => ['unknown', 'failed'].includes(batch.state)) ? 'paused' : 'completed'
  saveAttachmentRun(store, run); return run
}

export function recoverAttachmentRuns(store: Store) {
  for (const key of store.keys('attachment-run:')) {
    const run = store.get<AttachmentRun>(key)!
    let changed = false
    for (const batch of run.batches) if (batch.state === 'running') {
      batch.state = 'unknown'; batch.error = '宿主退出，读取结果未知；未自动重跑。'; run.state = 'paused'
      recordBatchAttempt(batch)
      changed = true
    }
    if (run.state === 'active' && run.batches.some(batch => batch.state === 'pending')) {
      // A crash can interrupt the index-only model turn before a single batch was claimed.
      run.state = 'paused'
      run.result = '宿主重启，附件读取已中断。已完成批次保留，可继续只读处理剩余批次。'
      changed = true
    }
    if (changed) saveAttachmentRun(store, run)
  }
}
