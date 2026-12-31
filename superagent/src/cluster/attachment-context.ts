/** Index first, read selected originals in bounded batches, hand off text between native sessions. */
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import type { Reasoner, LiveTurn } from '../executor/adapters/codex-reasoner.ts'
import { getOutputInput } from './assistant-messages.ts'
import { isApiRuntime } from './model.ts'
import { noFunctionModel } from './investigation-tools.ts'
import { attachmentTools, tool, withTools } from './communication.ts'
import { exposedName, READ_ATTACHMENTS, LIST_ATTACHMENTS } from './tool-names.ts'
import { nativeFileReasoner, workerOriginal } from './native-file-context.ts'
import { extendHostEnvelope } from '../executor/adapters/host-envelope.ts'
import type { ModelAttachment } from './attachment-model.ts'
import type { PlanningProbe } from './planning-probe.ts'
import { AttachmentIds, AttachmentError } from './attachments.ts'
import { attachmentBudget, attachmentRunKey, attachmentView, unreadAttachmentParts, planAttachmentBatches, recordBatchAttempt, saveAttachmentRun, type AttachmentRun } from './attachment-batches.ts'

const query = z.discriminatedUnion('action', [
  z.object({ action: z.literal(LIST_ATTACHMENTS), offset: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal(READ_ATTACHMENTS), attachment_ids: AttachmentIds.min(1), selections: z.array(z.object({ attachment_id: z.string().uuid(),
    pages: z.array(z.number().int().positive()).min(1).describe('跨文件精确比较时选取PDF原始页码').optional(),
    text_start: z.number().int().min(0).describe('原文从0开始的字符起点').optional(), text_end: z.number().int().positive().describe('原文字符终点，不含末尾字符').optional() }).strict()).optional() }).strict(),
  z.object({ action: z.literal('continue_attachments') }).strict(),
])
const notes = z.array(z.object({ attachment_id: z.string().uuid(), summary: z.string().trim().min(1).max(1000) }).strict())
const observations = z.object({ attachment_notes: notes, attachment_handoff: z.string().max(3000).optional() }).strict()
const protocol = ([list, read, next]: string[], note?: string) => `附件原件保存与模型读取分开。历史只给索引和摘要，细节用 ${read} 按 ID 读取；${list} 分页。新附件全部在 pending 清单，引用优先；只读取与用户目标有关的原件。需要全部资料时用 ${next} 逐批继续，直到无待处理项；只需部分资料可直接答复并说明未读范围。预算按编码后的载荷核算，默认24MiB（预留5%）、32张图片/页图、30万字符，明确的运行时限制可收紧。批间只交接原始目标、约束、读过的来源范围、简短结论与待办，前批原图/全文不重传。精确比较需重新读取相关原件，保留ID、哈希、页码/文本范围；摘要不能代替原文。${note ? `${note} 只写本批实际读取部分的简短摘要，不另起总结请求。` : ''}`

function unconfirmedGuidance(run: AttachmentRun) {
  return run.guidance?.some(entry => ['pending', 'queued', 'unknown'].includes(entry.state))
}

function finishBatches(run: AttachmentRun) {
  if (run.state === 'cancelled') return
  const withheld = run.withheld_attachment_ids?.length && unconfirmedGuidance(run)
  run.state = run.batches.some(batch => ['pending', 'unknown', 'failed'].includes(batch.state)) || withheld ? 'paused' : 'completed'
  if (withheld) run.result = '引导接收结果未知，相关附件未读取。手动继续只处理已确认批次，不重发引导。'
}

function checkPause(store: Store, run: AttachmentRun) {
  if (run.state === 'cancelled') throw new AttachmentError('附件处理已取消。')
  if (run.state !== 'paused') return
  run.result ??= '附件读取已暂停，可手动继续剩余批次。'
  saveAttachmentRun(store, run)
  throw new AttachmentError(run.result)
}

function appendBatches(run: AttachmentRun, files: ModelAttachment[], budget: AttachmentRun['budget']) {
  const planned = planAttachmentBatches(files, budget)
  run.failures.push(...planned.failures)
  for (const batch of planned.batches) {
    const refs = batch.map(({ id, selection }) => ({ id, ...(selection ? { selection } : {}) }))
    run.batches.push({ id: `${run.id}:${run.batches.length + 1}`, files: refs, state: 'pending', attempts: 0 })
  }
}

async function steerForBatch(store: Store, scope: string, owner: string, turn: string, input: string, visible: Set<string>,
  budget: ReturnType<typeof attachmentBudget>, live: LiveTurn, resumePaths: readonly string[] | undefined,
  text: string, files: ModelAttachment[] = [], context?: Parameters<LiveTurn['steer']>[2]) {
  if (context?.peer_question) return live.steer(text, undefined, context)
  let run = store.get<AttachmentRun>(attachmentRunKey(scope, turn))
  if (!run) {
    let goal = input; try { goal = String(JSON.parse(input).goal ?? input) } catch { /* Plain role probes. */ }
    run = { id: turn, input_id: turn, scope, owner, saved: 0, budget, goal, state: 'active', batches: [], failures: [], updated_at: new Date().toISOString() }
  }
  const withheld = new Set(run.withheld_attachment_ids)
  for (const file of files) if (!visible.has(file.id)) withheld.add(file.id)
  if (withheld.size) run.withheld_attachment_ids = [...withheld]
  // A path-backed original can arrive after a legacy or empty archive selected this
  // wrapper. Do not let later batch extraction bypass the original native read scope.
  const denied: { id: string; error: string }[] = []
  if (resumePaths) files = files.filter(file => {
    if (!file.file) return true
    const { error } = workerOriginal(store.cluster.attachments, scope, owner, file.id, resumePaths)
    if (!error) return true
    denied.push({ id: file.id, error })
    return false
  })
  const id = (run.guidance?.length ?? 0) + 1
  run.guidance = [...(run.guidance ?? []), { id, input_id: context?.input_id, text: context?.original ?? text, state: 'pending', at: new Date().toISOString() }]
  saveAttachmentRun(store, run)
  const update = (state: NonNullable<AttachmentRun['guidance']>[number]['state']) => {
    const current = store.get<AttachmentRun>(attachmentRunKey(scope, turn))
    const entry = current?.guidance?.find(entry => entry.id === id)
    if (!current || !entry || entry.input_id !== context?.input_id || !['pending', 'queued', 'unknown'].includes(entry.state)) return
    entry.state = state
    if (state === 'delivered' && files.length && current.state !== 'cancelled') {
      // Concurrent guidance may reference the same original. Claim it only after acceptance.
      const existing = new Set(current.batches.flatMap(batch => batch.files.map(file => file.id)))
      const fresh = files.filter(file => !existing.has(file.id))
      appendBatches(current, fresh, budget)
      current.saved += fresh.length
      for (const file of files) visible.add(file.id)
      current.withheld_attachment_ids = current.withheld_attachment_ids?.filter(id => !visible.has(id))
      if (!current.withheld_attachment_ids?.length) delete current.withheld_attachment_ids
      // A confirmation arriving after the original turn ended cannot start a new model call.
      if (current.state === 'completed' && fresh.length) current.state = 'paused'
    }
    saveAttachmentRun(store, current)
  }
  try {
    if (denied.length) text += '\n本轮未读取以下附件：' + JSON.stringify(denied)
    const message = files.length ? `${text}\n附件已保存并进入安全边界读取队列，尚未读入；不能宣称完成附件问题。无需重发原件，后续由宿主分批传入：${JSON.stringify(files.map(({ id, name }) => ({ id, name })))}` : text
    const delivered = await (context ? live.steer(message, undefined, context) : live.steer(message))
    update(delivered.state)
    if (delivered.confirmation) void delivered.confirmation.then(ack => update(ack.state), () => update('unknown'))
    if (delivered.late_confirmation) void delivered.late_confirmation.then(ack => { if (ack) update(ack.state) }).catch(() => {})
    return delivered
  } catch (error) { update('unknown'); throw error }
}

export function attachmentReasoner(store: Store, scope: string, owner: string, turn: string, adapter: Reasoner, probe?: PlanningProbe,
  allowedIds?: ReadonlySet<string>): Reasoner {
  const visible = new Set<string>()
  const native = nativeFileReasoner(store, scope, owner, turn, adapter, visible)
  let initialized = false
  let currentFiles: ModelAttachment[] | undefined, currentRequest = `${turn}:input`
  const results: { request: unknown; result: unknown }[] = []
  return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities, async run(role, input, schema, signal, configuration, session, observe) {
    const archive = store.cluster.attachments, originals = archive.list(scope, owner)
    if (!initialized) {
      // A recursive handoff or manual resume sees already-bound files from later messages.
      const withheld = new Set(store.get<AttachmentRun>(attachmentRunKey(scope, turn))?.withheld_attachment_ids)
      for (const file of originals) if (!withheld.has(file.id) && (!allowedIds || allowedIds.has(file.id))) visible.add(file.id)
      initialized = true
    }
    for (const id of probe?.snapshotIds ?? []) visible.add(id)
    if (allowedIds && configuration?.attachments?.some(file => !visible.has(file.id)))
      throw new AttachmentError('附件不属于本轮读取范围。')
    const all = originals.filter(file => visible.has(file.id))
    // Managed investigations cannot use arbitrary file paths. Preserve the authorized extraction/page protocol.
    const pathsAvailable = !session?.investigation_tools && !(configuration && isApiRuntime(configuration.agent.runtime) && noFunctionModel(configuration))
    if (session && pathsAvailable && (configuration?.attachments?.some(file => file.file) || all.some(file => file.file)))
      return native.run(role, input, schema, signal, configuration, session, observe)
    const resumePaths = configuration?.ticket_id && session?.resumed_thread !== undefined ? session.read_paths ?? [] : undefined
    const submittedCount = configuration?.attachments?.length ?? 0
    const extractionFailures: AttachmentRun['failures'] = []
    const resolveFiles = async (files: ModelAttachment[]) => {
      const resolved: ModelAttachment[] = []
      for (const file of files) {
        if (resumePaths && file.file) {
          signal.throwIfAborted()
          const { error } = workerOriginal(archive, scope, owner, file.id, resumePaths)
          if (error) { extractionFailures.push({ id: file.id, name: file.name, error }); continue }
        }
        if (!file.file || file.text !== undefined || file.pages !== undefined || file.data) { resolved.push(file); continue }
        try { resolved.push(await archive.extract(file.id, scope, owner, signal)) }
        catch (error) { if (signal.aborted) throw error; extractionFailures.push({ id: file.id, name: file.name, error: error instanceof Error ? error.message : '原件未读取。' }) }
      }
      return resolved
    }
    if (configuration?.attachments?.some(file => file.file)) configuration = { ...configuration, attachments: await resolveFiles(configuration.attachments) }
    const budget = attachmentBudget(configuration?.attachment_limits)
    const dynamic = probe && (session?.investigation_tools?.definitions.some(tool => ['project_snapshot', 'project_read'].includes(tool.name))
      || configuration?.output_mode === 'text' && probe.capability.actions.includes('project_snapshot'))
    if (!configuration?.attachments?.length && !all.length && !dynamic) {
      let result
      try { result = await adapter.run(role, input, schema, signal, { ...configuration!, attachment_context: { turn, request: `${turn}:input`, archived: false } }, session,
        live => observe?.(live && { ...live, steer: (...args) => steerForBatch(store, scope, owner, turn, input, visible, budget, live, resumePaths, ...args) })) }
      catch (error) {
        const pending = store.get<AttachmentRun>(attachmentRunKey(scope, turn))
        if (pending) { pending.state = signal.aborted ? 'cancelled' : 'paused'; saveAttachmentRun(store, pending) }
        throw error
      }
      const pending = store.get<AttachmentRun>(attachmentRunKey(scope, turn))
      if (pending?.batches.some(batch => batch.state === 'pending') && pending.state === 'active' && !unconfirmedGuidance(pending)) {
        const ids = [...new Set(pending.batches.filter(batch => batch.state === 'pending').flatMap(batch => batch.files.map(file => file.id)))]
        store.set(`attachment-prelude:${scope}:${turn}`, result.output)
        let next = input
        try { next = JSON.stringify({ ...JSON.parse(input), attachment_prelude: result.output, instruction_after_prelude: '前一阶段报告已保存；只继续已接收的补充要求和附件读取，不重跑已完成工具。批间在attachment_handoff交接已有结论、完成事项、约束与待办。' }) }
        catch { next += '\n前一阶段报告：' + JSON.stringify(result.output) }
        return attachmentReasoner(store, scope, owner, turn, adapter, probe, allowedIds && visible).run(role, next, schema, signal, { ...configuration!, attachments: archive.selected(ids, scope, owner) }, session, observe)
      }
      if (pending) { finishBatches(pending); saveAttachmentRun(store, pending) }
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
    if (!run) {
      run = { id: turn, input_id: turn, scope, owner, saved: submittedCount, budget,
        state: 'active', batches: [], failures: extractionFailures, updated_at: new Date().toISOString() }
      try { run.goal = String(JSON.parse(input).goal ?? '').slice(0, 16000) } catch { run.goal = input.slice(0, 16000) }
      for (const file of configuration?.attachments ?? []) sources.set(file.id, file)
      appendBatches(run, configuration?.attachments ?? [], budget); saveAttachmentRun(store, run)
    }
    const envelope = extendHostEnvelope(schema, query.options.map(option => z.toJSONSchema(option)), { attachment_notes: z.toJSONSchema(notes),
      attachment_handoff: { type: 'string', maxLength: 3000, description: '批间交接：已有结论、完成工作、约束和待办；保留零/null与来源，不携带原件全文。' } }, dynamic && !all.length ? [] : ['attachment_notes'])
    const transport = envelope.schema
    const plain = configuration?.output_mode === 'text' && !!session
    const refreshSnapshots = () => {
      if (dynamic && probe) for (const id of probe.snapshotIds) if (!visible.has(id)) {
        const file = archive.list(scope, owner).find(item => item.id === id)
        if (file) { visible.add(id); all.push(file) }
      }
      return all
    }
    currentFiles ??= run.batches.length === 1 && run.batches[0]!.state === 'pending' ? await materialize(run.batches[0]!) : []
    let files = currentFiles, request = currentRequest, active = run.batches.find(batch => batch.state === 'pending' && files.length && JSON.stringify(batch.files) === JSON.stringify(files.map(({ id, selection }) => ({ id, ...(selection ? { selection } : {}) }))))
    const manual = configuration?.prompt_purpose === 'attachment_read'
    const queries = new Map<string, number>()
    for (;;) {
      signal.throwIfAborted()
      run = store.get<AttachmentRun>(attachmentRunKey(scope, turn)) ?? run
      checkPause(store, run)
      if (active) {
        active = run.batches.find(batch => batch.id === active!.id)!
        if (active.state !== 'pending') { files = []; active = undefined }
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
      const guidance = run.guidance?.filter(entry => entry.state === 'delivered').map(({ input_id, ...entry }) => ({
        ...entry, ...(configuration?.visible_output ? { input_id } : {}), already_answered: !!input_id && getOutputInput(store, scope, input_id)?.state === 'answered' }))
      try {
        const base = JSON.parse(input)
        if (run.handoff) delete base.attachment_prelude
        prompt = JSON.stringify({ ...base, attachment_capability: capability, attachment_results: results.slice(-8), attachment_handoff: run.handoff,
          received_guidance_context: guidance, guidance_instruction: guidance?.length ? '已接收引导作为目标和约束交接；已答复的输入不重复回复，不重跑已完成工具。' : undefined })
      }
      catch { prompt = `${input}\n${JSON.stringify({ attachment_capability: capability, attachment_results: results.slice(-8), attachment_handoff: run.handoff })}` }
      let result, submittedNotes: z.infer<typeof observations> | undefined
      const requests = plain && attachmentTools(query.options, refreshSnapshots, 20)
      const noteField = observations.keyof().enum.attachment_notes
      const note = requests && files.length ? tool(noteField, observations, '仅为本批已阅读的原件记下摘要和批间交接。', data => {
          if (data.attachment_notes.some(note => !files.some(file => file.id === note.attachment_id)))
            return { state: 'failed', reason: '摘要须对应本批原件。' }
          submittedNotes = data
          return { state: 'accepted' }
        }) : undefined
      const currentSession = requests && session ? withTools(session, signal, note ? [...requests.tools, note] : requests.tools) : session
      const names = requests ? requests.tools.map(t => exposedName(configuration!.agent.runtime, t))
        : query.options.map(schema => schema.shape.action.value)
      const noteName = note ? exposedName(configuration!.agent.runtime, note) : !plain ? noteField : undefined
      if (probe && requests) probe.useAttachmentReader(names[1]!)
      try {
        // A blocked-item inspection with only an archive index has no new
        // attachment to summarize. A later read_attachments restores the full
        // contract on its first real batch. Never manufacture an observation.
        const indexOnly = session?.on_read_gap && configuration?.prompt_purpose === 'result' &&
          !submittedCount && !run.batches.length && !run.failures.length && !active && !files.length
        const requestSchema = indexOnly ? { ...transport, required: transport.required.filter((k: string) => k !== 'attachment_notes') } : transport
        result = await adapter.run(role, prompt, plain ? schema : requestSchema, signal, { ...configuration!, attachments: files,
          attachment_context: { turn, request, archived: all.length > 0, batch: request },
          context_protocol: [configuration?.context_protocol, protocol(names, noteName)].filter(Boolean).join('\n') }, currentSession, live => observe?.(live && {
            ...live, steer: (...args) => steerForBatch(store, scope, owner, turn, input, visible, budget, live, resumePaths, ...args),
          }))
        signal.throwIfAborted()
        // Only snapshots created by this bound probe during the call become visible.
        refreshSnapshots()
        const activeId = active?.id
        run = store.get<AttachmentRun>(attachmentRunKey(scope, turn)) ?? run
        active = activeId ? run.batches.find(batch => batch.id === activeId) : undefined
        if (!manual && run.state === 'active' && unconfirmedGuidance(run)) {
          run.state = 'paused'; run.result = '有引导尚未确认接收，后续附件批次已暂停。手动继续只处理已确认批次，不重发引导。'
        }
      } catch (error) {
        const activeId = active?.id
        run = store.get<AttachmentRun>(attachmentRunKey(scope, turn)) ?? run
        active = activeId ? run.batches.find(batch => batch.id === activeId) : undefined
        if (active) { active.state = 'unknown'; active.error = '本批调用已发出，但未确认读取结果；不会自动重跑。'; recordBatchAttempt(active) }
        run.state = signal.aborted ? 'cancelled' : 'paused'; saveAttachmentRun(store, run); throw error
      }
      // Batch metadata is a sibling of response in the host envelope. Only actions live inside response.
      const output = plain ? submittedNotes : result.output
      try { if (output && typeof output === 'object' && 'attachment_notes' in output) {
        const value = output as { attachment_notes: unknown; attachment_handoff?: unknown }, loaded = new Set(files.map(file => file.id))
        if (typeof value.attachment_handoff === 'string') run.handoff = z.string().max(3000).parse(value.attachment_handoff)
        const observed = notes.parse(value.attachment_notes).filter(note => loaded.has(note.attachment_id))
        for (const note of observed) archive.observe(note.attachment_id, scope, owner, note.summary, turn,
          files.filter(file => file.id === note.attachment_id).flatMap(file => file.selection ? [file.selection] : []))
        if (active) active.notes = observed
      } } catch {
        if (active) { active.state = 'failed'; active.error = '本批返回的摘要或交接不符合协议；原件和其他已完成批次保留。'; recordBatchAttempt(active) }
        run.state = 'paused'; saveAttachmentRun(store, run); throw new AttachmentError('附件批次摘要或交接无效，已暂停；可仅重试此批读取。')
      }
      if (active) { active.state = 'completed'; active.completed_at = new Date().toISOString(); recordBatchAttempt(active); saveAttachmentRun(store, run) }
      const action = query.safeParse(requests ? requests.take(configuration!, result) : envelope.value(output))
      if (!action.success) {
        finishBatches(run)
        saveAttachmentRun(store, run); currentFiles = files; currentRequest = request; return plain ? result : { ...result, output: envelope.finish(result.output) }
      }
      checkPause(store, run)
      files = []; active = undefined
      let value: unknown
      let progress = ''
      try {
        if (action.data.action === 'list_attachments') {
          const page = all.slice(action.data.offset, action.data.offset + 20)
          if (page.length) progress = JSON.stringify(page.map(file => file.id))
          value = { total: all.length, files: page, next_offset: action.data.offset + 20 < all.length ? action.data.offset + 20 : null }
        } else {
          if (action.data.action === 'read_attachments') {
            if (manual) throw new AttachmentError('手动继续限于原有待处理范围，请使用 continue_attachments。')
            if (action.data.attachment_ids.some(id => !visible.has(id))) throw new AttachmentError('附件不属于当前对话或任务的本轮读取范围。')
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
            appendBatches(run, selected, budget)
            active = run.batches.slice(previousCount).find(batch => batch.state === 'pending')
            appendBatches(run, remaining, budget)
          }
          active ??= run.batches.find(batch => batch.state === 'pending')
          if (active) {
            files = await materialize(active)
            progress = JSON.stringify(active.files)
          }
          // The selected batch becomes running on the next loop; only subsequent batches remain.
          value = { loaded: files.map(({ id, name, selection }) => ({ id, name, selection })), remaining_batches: run.batches.filter(batch => batch.state === 'pending' && batch.id !== active?.id).length,
            state: run.state, failures: run.failures }
        }
      } catch (error) {
        active = undefined
        value = { error: error instanceof Error ? error.message : '附件读取被拒绝。' }
      }
      // File extraction can yield to a user pause or skip. Do not overwrite that decision.
      const current = store.get<AttachmentRun>(attachmentRunKey(scope, turn))
      if (current) {
        checkPause(store, current)
        if (current.revision !== run.revision) { run = current; files = []; active = undefined; continue }
      }
      // Count actual pages and ranges. Changing an invalid ID or an empty offset is still no progress.
      if (progress) queries.delete('')
      const repeats = queries.get(progress) ?? 0
      if (repeats >= 4) {
        run.state = 'paused'
        run.result = '附件查询重复且没有进展，已暂停；原件与进度保留。'
        saveAttachmentRun(store, run)
        throw new AttachmentError(run.result)
      }
      queries.set(progress, repeats + 1)
      saveAttachmentRun(store, run)
      results.push({ request: action.data, result: value })
    }
  } }
}
