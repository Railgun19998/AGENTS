/** Index first, read selected originals in bounded batches, hand off text between native sessions. */
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import type { Reasoner, LiveTurn } from '../executor/adapters/codex-reasoner.ts'
import { getOutputInput } from './assistant-messages.ts'
import { nativeFileReasoner } from './native-file-context.ts'
import type { ModelAttachment } from './attachment-model.ts'
import { AttachmentIds, AttachmentError } from './attachments.ts'
import { attachmentBudget, attachmentRunKey, attachmentView, unreadAttachmentParts, planAttachmentBatches, recordBatchAttempt, saveAttachmentRun, type AttachmentRun } from './attachment-batches.ts'

const query = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list_attachments'), offset: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal('read_attachments'), attachment_ids: AttachmentIds.min(1), selections: z.array(z.object({ attachment_id: z.string().uuid(),
    pages: z.array(z.number().int().positive()).min(1).describe('跨文件精确比较时选取PDF原始页码').optional(),
    text_start: z.number().int().min(0).describe('原文从0开始的字符起点').optional(), text_end: z.number().int().positive().describe('原文字符终点，不含末尾字符').optional() }).strict()).optional() }).strict(),
  z.object({ action: z.literal('continue_attachments') }).strict(),
])
const notes = z.array(z.object({ attachment_id: z.string().uuid(), summary: z.string().trim().min(1).max(1000) }).strict())
const protocol = '附件原件保存与模型读取分开。历史只给索引和摘要，细节用 read_attachments 按 ID 读取；list_attachments 分页。新附件全部在 pending 清单，引用优先；只读取与用户目标有关的原件。需要全部资料时用 continue_attachments 逐批继续，直到无待处理项；只需部分资料可直接答复并说明未读范围。预算按编码后的载荷核算，默认24MiB（预留5%）、32张图片/页图、30万字符，明确的运行时限制可收紧。批间只交接原始目标、约束、读过的来源范围、简短结论与待办，前批原图/全文不重传。精确比较需重新读取相关原件，保留ID、哈希、页码/文本范围；摘要不能代替原文。attachment_notes只写本批实际读取部分的简短摘要；不另起总结请求。'

async function steerForBatch(store: Store, scope: string, owner: string, turn: string, input: string,
  budget: ReturnType<typeof attachmentBudget>, live: LiveTurn, text: string, files: ModelAttachment[] = []) {
  let run = store.get<AttachmentRun>(attachmentRunKey(scope, turn))
  if (!run) {
    let goal = input; try { goal = String(JSON.parse(input).goal ?? input) } catch { /* Plain role probes. */ }
    run = { id: turn, input_id: turn, scope, owner, saved: 0, budget, goal, state: 'active', batches: [], failures: [], updated_at: new Date().toISOString() }
  }
  const savedIds = new Set(run.batches.flatMap(batch => batch.files.map(file => file.id)))
  const fresh = files.filter(file => !savedIds.has(file.id)), planned = planAttachmentBatches(fresh, budget)
  run.saved += fresh.length; run.failures.push(...planned.failures)
  for (const batch of planned.batches) run.batches.push({ id: `${turn}:${run.batches.length + 1}`, files: batch.map(({ id, selection }) => ({ id, ...(selection ? { selection } : {}) })), state: 'pending', attempts: 0 })
  const marker = text.lastIndexOf('[AGENTS input_id='), metadata = marker >= 0 ? /\[AGENTS input_id=([^;]+);/.exec(text.slice(marker)) : undefined
  const id = (run.guidance?.length ?? 0) + 1
  run.guidance = [...(run.guidance ?? []), { id, input_id: metadata?.[1], text: marker >= 0 ? text.slice(0, marker).trimEnd() : text, state: 'pending', at: new Date().toISOString() }]
  saveAttachmentRun(store, run)
  const update = (state: NonNullable<AttachmentRun['guidance']>[number]['state']) => {
    const current = store.get<AttachmentRun>(attachmentRunKey(scope, turn))
    const entry = current?.guidance?.find(entry => entry.id === id)
    if (current && entry) { entry.state = state; saveAttachmentRun(store, current) }
  }
  try {
    const delivered = await live.steer(files.length ? `${text}\n附件已保存并进入安全边界读取队列，尚未读入；不能宣称完成附件问题。无需重发原件，后续由宿主分批传入：${JSON.stringify(files.map(({ id, name }) => ({ id, name })))}` : text)
    update(delivered.state)
    if (delivered.confirmation) void delivered.confirmation.then(ack => update(ack.state), () => update('unknown'))
    return delivered
  } catch (error) { update('unknown'); throw error }
}

export function attachmentReasoner(store: Store, scope: string, owner: string, turn: string, adapter: Reasoner): Reasoner {
  const native = nativeFileReasoner(store, scope, owner, turn, adapter)
  let currentFiles: ModelAttachment[] | undefined, currentRequest = `${turn}:input`
  const results: { request: unknown; result: unknown }[] = []
  return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities, async run(role, input, schema, signal, configuration, session, observe) {
    if (session && (configuration?.attachments?.some(file => file.file) || store.cluster.attachments.list(scope, owner).some(file => file.file)))
      return native.run(role, input, schema, signal, configuration, session, observe)
    const archive = store.cluster.attachments, all = archive.list(scope, owner)
    const submittedCount = configuration?.attachments?.length ?? 0
    const extractionFailures: AttachmentRun['failures'] = []
    const resolveFiles = async (files: ModelAttachment[]) => {
      const resolved: ModelAttachment[] = []
      for (const file of files) {
        if (!file.file || file.text !== undefined || file.pages !== undefined || file.data) { resolved.push(file); continue }
        try { resolved.push(await archive.extract(file.id, scope, owner, signal)) }
        catch (error) { if (signal.aborted) throw error; extractionFailures.push({ id: file.id, name: file.name, error: error instanceof Error ? error.message : '原件未读取。' }) }
      }
      return resolved
    }
    if (configuration?.attachments?.some(file => file.file)) configuration = { ...configuration, attachments: await resolveFiles(configuration.attachments) }
    const budget = attachmentBudget(configuration?.attachment_limits)
    if (!configuration?.attachments?.length && !all.length) {
      let result
      try { result = await adapter.run(role, input, schema, signal, { ...configuration!, attachment_context: { turn, request: `${turn}:input`, archived: false } }, session,
        live => observe?.(live && { ...live, steer: (text, files) => steerForBatch(store, scope, owner, turn, input, budget, live, text, files) })) }
      catch (error) {
        const pending = store.get<AttachmentRun>(attachmentRunKey(scope, turn))
        if (pending) { pending.state = signal.aborted ? 'cancelled' : 'paused'; saveAttachmentRun(store, pending) }
        throw error
      }
      const pending = store.get<AttachmentRun>(attachmentRunKey(scope, turn))
      if (pending?.batches.some(batch => batch.state === 'pending') && pending.state === 'active' && !pending.guidance?.some(entry => ['pending', 'queued', 'unknown'].includes(entry.state))) {
        const ids = [...new Set(pending.batches.filter(batch => batch.state === 'pending').flatMap(batch => batch.files.map(file => file.id)))]
        store.set(`attachment-prelude:${scope}:${turn}`, result.output)
        let next = input
        try { next = JSON.stringify({ ...JSON.parse(input), attachment_prelude: result.output, instruction_after_prelude: '前一阶段报告已保存；只继续已接收的补充要求和附件读取，不重跑已完成工具。批间在attachment_handoff交接已有结论、完成事项、约束与待办。' }) }
        catch { next += '\n前一阶段报告：' + JSON.stringify(result.output) }
        return attachmentReasoner(store, scope, owner, turn, adapter).run(role, next, schema, signal, { ...configuration!, attachments: archive.selected(ids, scope, owner) }, session, observe)
      }
      if (pending) { pending.state = pending.batches.some(batch => batch.state === 'pending') ? 'paused' : 'completed'; saveAttachmentRun(store, pending) }
      return result
    }
    let run = store.get<AttachmentRun>(attachmentRunKey(scope, turn))
    const sources = new Map<string, ModelAttachment>()
    const materialize = async (batch: AttachmentRun['batches'][number]) => {
      const files: ModelAttachment[] = []
      for (const ref of batch.files) {
        const file = sources.get(ref.id) ?? (await resolveFiles(archive.selected([ref.id], scope, owner)))[0]
        if (!file) throw new AttachmentError(extractionFailures.at(-1)?.error ?? '原件未读取。')
        sources.set(ref.id, file); files.push(attachmentView(file, ref.selection))
      }
      return files
    }
    const append = (files: ModelAttachment[]) => {
      const planned = planAttachmentBatches(files, budget)
      run!.failures.push(...planned.failures)
      for (const batch of planned.batches) {
        const refs = batch.map(({ id, selection }) => ({ id, ...(selection ? { selection } : {}) }))
        run!.batches.push({ id: `${turn}:${run!.batches.length + 1}`, files: refs, state: 'pending', attempts: 0 })
      }
    }
    if (!run) {
      run = { id: turn, input_id: turn, scope, owner, saved: submittedCount, budget,
        state: 'active', batches: [], failures: extractionFailures, updated_at: new Date().toISOString() }
      try { run.goal = String(JSON.parse(input).goal ?? '').slice(0, 16000) } catch { run.goal = input.slice(0, 16000) }
      for (const file of configuration?.attachments ?? []) sources.set(file.id, file)
      append(configuration?.attachments ?? []); saveAttachmentRun(store, run)
    }
    const originalWrapped = !!(schema.properties as Record<string, unknown> | undefined)?.response
    const originalResponse = originalWrapped ? (schema.properties as Record<string, Record<string, unknown>>).response! : schema
    const transport = { type: 'object', additionalProperties: false,
      properties: { response: { anyOf: [originalResponse, ...query.options.map(option => z.toJSONSchema(option))] }, attachment_notes: z.toJSONSchema(notes),
        attachment_handoff: { type: 'string', maxLength: 3000, description: '批间交接：已有结论、完成工作、约束和待办；保留零/null与来源，不携带原件全文。' } },
      required: ['response', 'attachment_notes'] }
    currentFiles ??= run.batches.length === 1 && run.batches[0]!.state === 'pending' ? await materialize(run.batches[0]!) : []
    let files = currentFiles, request = currentRequest, active = run.batches.find(batch => batch.state === 'pending' && files.length && JSON.stringify(batch.files) === JSON.stringify(files.map(({ id, selection }) => ({ id, ...(selection ? { selection } : {}) }))))
    let lastQuery = '', repeats = 0
    for (;;) {
      signal.throwIfAborted()
      run = store.get<AttachmentRun>(attachmentRunKey(scope, turn)) ?? run
      if (active) {
        active = run.batches.find(batch => batch.id === active!.id)!
        if (run.state === 'paused' || run.state === 'cancelled' || active.state !== 'pending') { files = []; active = undefined }
        else { active.state = 'running'; active.attempts++; active.started_at = new Date().toISOString(); request = active.id; saveAttachmentRun(store, run) }
      }
      const pending = run.batches.filter(batch => batch.state === 'pending').map(batch => ({ id: batch.id, files: batch.files }))
      const capability = { total: all.length, files: all.slice(-20).map(file => ({ ...file,
        ...file.observation ? { observation: { ...file.observation, summary: file.observation.summary.slice(0, 240) } } : {} })), next_offset: all.length > 20 ? 0 : null,
        new_total: configuration?.attachments?.length ?? 0,
        new_files: (configuration?.attachments ?? []).slice(0, 40).map(({ id, name, kind, page_count }) => ({ id, name, kind, page_count })),
        pending: pending.slice(0, 8), pending_count: pending.length,
        completed_count: run.batches.filter(batch => batch.state === 'completed').length,
        completed: run.batches.filter(batch => batch.state === 'completed').slice(-4).map(batch => ({ id: batch.id, files: batch.files, notes: batch.notes?.slice(0, 6).map(note => ({ ...note, summary: note.summary.slice(0, 160) })) })),
        failures: run.failures, state: run.state, budget }
      let prompt: string
      const guidance = run.guidance?.filter(entry => entry.state === 'delivered').map(entry => ({ ...entry,
        already_answered: !!entry.input_id && getOutputInput(store, scope, entry.input_id)?.state === 'answered' }))
      try {
        const base = JSON.parse(input)
        if (run.handoff) delete base.attachment_prelude
        prompt = JSON.stringify({ ...base, attachment_capability: capability, attachment_results: results.slice(-8), attachment_handoff: run.handoff,
          received_guidance_context: guidance, guidance_instruction: guidance?.length ? '已接收引导作为目标和约束交接；已答复的输入不重复回复，不重跑已完成工具。' : undefined })
      }
      catch { prompt = `${input}\n${JSON.stringify({ attachment_capability: capability, attachment_results: results.slice(-8), attachment_handoff: run.handoff })}` }
      let result
      try {
        result = await adapter.run(role, prompt, transport, signal, { ...configuration!, attachments: files,
          attachment_context: { turn, request, archived: all.length > 0, batch: request },
          context_protocol: [configuration?.context_protocol, protocol].filter(Boolean).join('\n') }, session, live => observe?.(live && {
            ...live, steer: (text, attachments) => steerForBatch(store, scope, owner, turn, input, budget, live, text, attachments),
          }))
        signal.throwIfAborted()
        const activeId = active?.id
        run = store.get<AttachmentRun>(attachmentRunKey(scope, turn)) ?? run
        active = activeId ? run.batches.find(batch => batch.id === activeId) : undefined
        if (run.state === 'active' && run.guidance?.some(entry => ['pending', 'queued', 'unknown'].includes(entry.state))) {
          run.state = 'paused'; run.result = '有引导尚未确认接收，后续附件批次已暂停；未重发引导或重跑已完成批次。'
        }
      } catch (error) {
        const activeId = active?.id
        run = store.get<AttachmentRun>(attachmentRunKey(scope, turn)) ?? run
        active = activeId ? run.batches.find(batch => batch.id === activeId) : undefined
        if (active) { active.state = 'unknown'; active.error = '本批调用已发出，但未确认读取结果；不会自动重跑。'; recordBatchAttempt(active) }
        run.state = signal.aborted ? 'cancelled' : 'paused'; saveAttachmentRun(store, run); throw error
      }
      let output = result.output
      try { if (output && typeof output === 'object' && 'attachment_notes' in output) {
        const value = output as { response: unknown; attachment_notes: unknown; attachment_handoff?: unknown }, loaded = new Set(files.map(file => file.id))
        if (typeof value.attachment_handoff === 'string') run.handoff = z.string().max(3000).parse(value.attachment_handoff)
        const observed = notes.parse(value.attachment_notes).filter(note => loaded.has(note.attachment_id))
        for (const note of observed) archive.observe(note.attachment_id, scope, owner, note.summary, turn,
          files.filter(file => file.id === note.attachment_id).flatMap(file => file.selection ? [file.selection] : []))
        if (active) active.notes = observed
        output = value.response
      } } catch {
        if (active) { active.state = 'failed'; active.error = '本批返回的摘要或交接不符合协议；原件和其他已完成批次保留。'; recordBatchAttempt(active) }
        run.state = 'paused'; saveAttachmentRun(store, run); throw new AttachmentError('附件批次摘要或交接无效，已暂停；可仅重试此批读取。')
      }
      if (active) { active.state = 'completed'; active.completed_at = new Date().toISOString(); recordBatchAttempt(active); saveAttachmentRun(store, run) }
      const action = query.safeParse(output)
      if (!action.success) {
        run.state = run.batches.some(batch => ['pending', 'unknown', 'failed'].includes(batch.state)) ? 'paused' : 'completed'
        saveAttachmentRun(store, run); currentFiles = files; currentRequest = request; return { ...result, output }
      }
      const key = JSON.stringify(action.data)
      repeats = key === lastQuery ? repeats + 1 : 0; lastQuery = key
      if (repeats >= 4 && (action.data.action !== 'continue_attachments' || !pending.length)) {
        run.state = 'paused'; saveAttachmentRun(store, run)
        throw new AttachmentError('附件查询连续重复且没有进展，已暂停；原件与进度保留。')
      }
      files = []; active = undefined
      let value: unknown
      try {
        if (action.data.action === 'list_attachments') value = { total: all.length, files: all.slice(action.data.offset, action.data.offset + 20),
          next_offset: action.data.offset + 20 < all.length ? action.data.offset + 20 : null }
        else {
          if (action.data.action === 'read_attachments') {
            const read = action.data, originals = await resolveFiles(archive.selected(read.attachment_ids, scope, owner)), selections = read.selections ?? []
            if (originals.length !== read.attachment_ids.length) throw new AttachmentError(extractionFailures.at(-1)?.error ?? '原件未读取。')
            for (const original of originals) sources.set(original.id, original)
            if (selections.some(selection => !read.attachment_ids.includes(selection.attachment_id))) throw new AttachmentError('读取范围包含未指定的附件ID。')
            const selected = originals.flatMap(file => {
              const ranges = selections.filter(selection => selection.attachment_id === file.id)
              return !ranges.length ? [file] : ranges.map(range => {
                if (range.pages) {
                  const pages = file.pages
                  if (!pages || range.text_start !== undefined || range.text_end !== undefined || range.pages.some(page => !pages.some(source => source.page === page))) throw new AttachmentError('附件页码范围无效。')
                  return attachmentView(file, { pages: [...new Set(range.pages)].sort((a, b) => a - b) })
                }
                if (file.kind !== 'text' || range.text_start === undefined || range.text_end === undefined || range.text_end <= range.text_start || range.text_end > (file.text?.length ?? 0)) throw new AttachmentError('附件文字范围无效，须指定原文中的起止字符位置。')
                return attachmentView(file, { text_start: range.text_start, text_end: range.text_end })
              })
            })
            const remaining: ModelAttachment[] = []
            for (const batch of run.batches.filter(batch => batch.state === 'pending')) remaining.push(...(await materialize(batch)).flatMap(file => unreadAttachmentParts(file, selected)))
            for (const batch of run.batches) if (batch.state === 'pending') { batch.state = 'skipped'; batch.error = '按明确读取范围重新组批；未读范围已保留在后续队列。' }
            const previousCount = run.batches.length
            append(selected)
            if (run.state !== 'paused' && run.state !== 'cancelled') active = run.batches.slice(previousCount).find(batch => batch.state === 'pending')
            append(remaining)
          }
          if (run.state !== 'paused' && run.state !== 'cancelled') active ??= run.batches.find(batch => batch.state === 'pending')
          if (active) files = await materialize(active)
          // The selected batch becomes running on the next loop; only subsequent batches remain.
          value = { loaded: files.map(({ id, name, selection }) => ({ id, name, selection })), remaining_batches: run.batches.filter(batch => batch.state === 'pending' && batch.id !== active?.id).length,
            state: run.state, failures: run.failures }
        }
      } catch (error) { value = { error: error instanceof Error ? error.message : '附件读取被拒绝。' } }
      saveAttachmentRun(store, run)
      results.push({ request: action.data, result: value })
    }
  } }
}
