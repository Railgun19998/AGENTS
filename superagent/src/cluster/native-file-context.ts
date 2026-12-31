/** Native tools receive originals by path; only this input's small images are inline. */
import { prepareAttachment } from './attachment-input.ts'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import type { ModelAttachment } from './attachment-model.ts'
import type { TaskAttachments } from './attachments.ts'
import { ClusterError } from './model.ts'
import { attachmentTools, withTools } from './communication.ts'
import { exposedName, READ_ATTACHMENTS, LIST_ATTACHMENTS } from './tool-names.ts'
import { guardInputs, traceInput } from './input-read-guard.ts'
import { extendHostEnvelope } from '../executor/adapters/host-envelope.ts'
import { attachmentDeliveryKey, inlineDelivery, pendingAttachments, type AttachmentDelivery } from '../executor/adapters/native-session.ts'

const actions = z.discriminatedUnion('action', [
  z.object({ action: z.literal(LIST_ATTACHMENTS), offset: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal(READ_ATTACHMENTS), attachment_ids: z.array(z.string().uuid()).min(1).max(100) }).strict(),
])
const missingOriginal = (error: unknown) => error instanceof ClusterError
  ? error.code === 'not_found' : (error as NodeJS.ErrnoException)?.code === 'ENOENT'
const missingMessage = '附件原件已缺失，当前不可用，未读取。'
const outsideResume = '该原件不在本次续接的读取范围内，未读取。'

/** Resolve only after validating ownership. A missing file is not a failed integrity or lock check. */
export function workerOriginal(archive: TaskAttachments, scope: string, owner: string, id: string, allowed?: readonly string[]) {
  const source = archive.selected([id], scope, owner)[0]!
  if (allowed && !allowed.length) return { error: outsideResume }
  if (source.file?.state === 'missing') return { error: missingMessage }
  try {
    const path = archive.nativePath(id, scope, owner)
    return allowed && !allowed.includes(path) ? { error: outsideResume } : { path }
  } catch (error) {
    if (missingOriginal(error)) return { error: missingMessage }
    throw error
  }
}

export function nativeFileReasoner(store: Store, scope: string, owner: string, turn: string, adapter: Reasoner, visible?: ReadonlySet<string>): Reasoner {
  const delivered = new Map<string, AttachmentDelivery>(), selected = new Set<string>(), inlineImages = new Set<string>()
  const canRead = (id: string) => !visible || visible.has(id) || selected.has(id)
  return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities,
    async run(role, input, schema, signal, configuration, session, observe) {
      if (!session) throw new Error('文件路径工具需要当前会话。')
      const archive = store.cluster.attachments, files = configuration?.attachments ?? []
      const worker = !!configuration?.ticket_id
      const allowed = worker && session.resumed_thread !== undefined ? session.read_paths ?? [] : undefined
      files.forEach(file => selected.add(file.id))
      const inline: ModelAttachment[] = [], paths = new Map<string, string>(), failures: { id: string; error: string }[] = []
      const omit = (id: string, error: string) => {
        paths.delete(id)
        inlineImages.delete(id)
        selected.delete(id)
        failures.push({ id, error })
      }
      const resolveInput = (id: string) => {
        if (!worker) return archive.nativePath(id, scope, owner)
        const result = workerOriginal(archive, scope, owner, id, allowed)
        if (result.error) omit(id, result.error)
        return result.path
      }
      const prepare = async (items: ModelAttachment[], visual: boolean) => {
        for (const file of items) {
          signal.throwIfAborted()
          if (file.file) {
            if (session.environment?.kind === 'docker') { failures.push({ id: file.id, error: '当前容器没有已验证的只读输入挂载，原件保留但尚未读取。' }); continue }
            const path = resolveInput(file.id)
            if (!path) continue
            paths.set(file.id, path)
          }
          if (visual && !file.file && file.kind !== 'image' && pendingAttachments([file], delivered).length) inline.push(file)
          if (visual && file.kind === 'image' && !file.omit_images && file.bytes <= 1024 * 1024 && (inlineImages.has(file.id) || inlineImages.size < 3)
            && configuration?.agent.runtime !== 'dsh' && pendingAttachments([file], delivered).length) {
            try { inline.push(file.file && process.platform !== 'win32' ? await archive.extract(file.id, scope, owner, signal) : file); inlineImages.add(file.id) }
            catch (error) {
              signal.throwIfAborted()
              if (worker && file.file && missingOriginal(error)) { omit(file.id, missingMessage); continue }
              if (worker && error instanceof ClusterError) throw error
              failures.push({ id: file.id, error: error instanceof Error ? error.message : '小图直传失败，原件保留。' })
            }
          }
        }
      }
      await prepare(files, true)
      const envelope = extendHostEnvelope(schema, actions.options.map(option => z.toJSONSchema(option)))
      const transport = envelope.schema
      const results: unknown[] = [], supplemental: { text: string; files: ModelAttachment[]; delivered: boolean }[] = []
      const lock = () => guardInputs([...paths].map(([id, path]) => ({
          path, ...archive.selected([id], scope, owner)[0]!, inline: inlineImages.has(id),
        })), signal)
      for (let count = 0; count < 16; count++) {
        traceInput(turn, 'locking')
        const guard = await lock().catch(error => {
          signal.throwIfAborted()
          if (!worker || !missingOriginal(error)) throw error
          // A file can disappear between selection and locking. Drop only confirmed
          // missing IDs and reacquire the entire remaining set once, before dispatch.
          const size = paths.size
          for (const [id, path] of paths) {
            const current = resolveInput(id)
            if (current && current !== path) throw error
          }
          if (size === paths.size) throw error
          return lock()
        })
        traceInput(turn, 'locked')
        let result
        const requests = configuration?.output_mode === 'text' && !worker &&
          attachmentTools(actions.options, () => archive.list(scope, owner).filter(file => canRead(file.id)), 40)
        const currentSession = requests ? withTools(session, signal, requests.tools) : session
        const sendingFiles: ModelAttachment[] = []
        try {
          for (const file of pendingAttachments(inline, delivered)) {
            if (worker && file.file && !paths.has(file.id)) continue
            if (process.platform !== 'win32' || !file.file || file.kind !== 'image') { sendingFiles.push(file); continue }
            try {
              const data = guard.images.get(paths.get(file.id)!)
              if (!data) throw new Error('缺少已核验的图片。')
              const image = await prepareAttachment(file.name, data, signal)
              if (image.kind !== 'image' || image.sha256 !== file.sha256) throw new ClusterError(409, 'hash_mismatch', '图片校验失败。')
              sendingFiles.push({ ...file, data: image.data })
            }
            catch (error) {
              signal.throwIfAborted()
              if (worker && error instanceof ClusterError) throw error
              failures.push({ id: file.id, error: '小图直传失败，原件保留。' })
            }
          }
          signal.throwIfAborted()
          const index = [...selected].map(id => {
            const file = archive.selected([id], scope, owner)[0]!
            return { id, name: file.name, bytes: file.bytes, sha256: file.sha256, media_type: file.media_type,
              path: paths.get(id), state: file.file?.state, visual: sendingFiles.some(item => item.id === id) ? 'inline' : 'path_only' }
          })
          const [list, read] = requests ? requests.tools.map(t => exposedName(configuration!.agent.runtime, t))
            : actions.options.map(schema => schema.shape.action.value)
          const instruction = `原件索引不是全文或识图结果。使用本轮可用的文件工具按需读取路径。${list} 分页，${read} 按 ID 获取本任务原件路径。大文档不默认提取全文；只有本轮最多3张、各不超过1MiB小图直传，后续文字不重发。DSH 无视觉直传，路径索引不能视为识图。`
          const context = { files: index, failures, results, instruction }
          let prompt: string
          try { prompt = JSON.stringify({ ...JSON.parse(input), native_file_context: context }) }
          catch { prompt = input + '\n原件索引：' + JSON.stringify(context) }
          traceInput(turn, 'dispatch')
          result = await adapter.run(role, prompt, requests ? schema : transport, signal,
            { ...configuration!, attachments: sendingFiles, attachment_context: { turn, request: `${turn}:native:${count}`, archived: true } },
            { ...currentSession, read_paths: allowed ?? [...new Set([...(session.read_paths ?? []), ...paths.values()])] }, live => observe?.(live && { ...live,
              steer: async (text, files, context) => {
                const sendText = (message: string) => context ? live.steer(message, undefined, context) : live.steer(message)
                if (!files?.length) return sendText(text)
                const safe = archive.selected(files.map(file => file.id), scope, owner)
                const sending = sendText(text + '\n补充原件已保存，按本轮读取范围核验后再提供；当前不能声称已读取。')
                const item = { text, files: safe, delivered: false }; supplemental.push(item)
                const accept = (receipt: { state: string }) => { if (receipt.state === 'delivered' && !signal.aborted) item.delivered = true }
                const receipt = await sending
                accept(receipt)
                if (receipt.confirmation) void receipt.confirmation.then(accept, () => {})
                // Only text was forwarded here. Original paths/images arrive at a later guarded call.
                const confirmation = receipt.confirmation?.then(ack => ({ ...ack, delivered_attachments: [] }))
                const late_confirmation = receipt.late_confirmation?.then(ack => {
                  if (ack) { accept(ack); return { ...ack, delivered_attachments: [] } }
                })
                if (confirmation) void confirmation.catch(() => {})
                return { ...receipt, delivered_attachments: [], ...confirmation ? { confirmation } : {}, late_confirmation }
              } }))
        } finally { await guard.close() }
        signal.throwIfAborted()
        for (const item of inlineDelivery(sendingFiles)) delivered.set(attachmentDeliveryKey(item), item)
        const pending = supplemental.filter(item => item.delivered)
        for (const item of pending) supplemental.splice(supplemental.indexOf(item), 1)
        const value = requests ? requests.take(configuration!, result) : envelope.value(result.output)
        if (pending.length) {
          results.push({ previous_report: result.output, instruction: '已完成工作保留；只继续补充要求，不重跑已完成工具。', guidance: pending.map(item => item.text) })
          for (const item of pending) { item.files.forEach(file => selected.add(file.id)); await prepare(item.files, true) }
          if (!requests || !value) continue
        }
        const query = actions.safeParse(value)
        if (!query.success) return requests ? result : { ...result, output: envelope.finish(result.output) }
        if (query.data.action === 'list_attachments') {
          const all = archive.list(scope, owner).filter(file => canRead(file.id)), offset = query.data.offset
          const page = all.slice(offset, offset + 40)
          results.push({ action: query.data.action, files: allowed ? page.map(({ id, name, kind, bytes, sha256, media_type }) =>
            ({ id, name, kind, bytes, sha256, media_type })) : page, next_offset: offset + 40 < all.length ? offset + 40 : null })
        } else {
          if (!query.data.attachment_ids.every(canRead)) {
            results.push({ action: query.data.action, error: '附件不属于当前对话或任务的本轮读取范围。' })
            continue
          }
          const items = archive.selected(query.data.attachment_ids, scope, owner)
          items.forEach(file => selected.add(file.id)); await prepare(items, false)
          results.push({ action: query.data.action, ids: items.map(file => file.id).filter(id => selected.has(id)) })
        }
      }
      throw new Error('附件索引请求超过16次预算。')
    } }
}
