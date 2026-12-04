/** Native tools receive originals by path; only this input's small images are inline. */
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import type { ModelAttachment } from './attachment-model.ts'
import { guardInputs } from './input-read-guard.ts'

const actions = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list_attachments'), offset: z.number().int().min(0) }).strict(),
  z.object({ action: z.literal('read_attachments'), attachment_ids: z.array(z.string().uuid()).min(1).max(100) }).strict(),
])
export function nativeFileReasoner(store: Store, scope: string, owner: string, turn: string, adapter: Reasoner): Reasoner {
  const delivered = new Set<string>(), selected = new Set<string>(), inlineImages = new Set<string>()
  return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities,
    async run(role, input, schema, signal, configuration, session, observe) {
      if (!session) throw new Error('文件路径工具需要当前会话。')
      const archive = store.cluster.attachments, files = configuration?.attachments ?? []
      files.forEach(file => selected.add(file.id))
      const inline: ModelAttachment[] = [], paths = new Map<string, string>(), failures: { id: string; error: string }[] = []
      const prepare = async (items: ModelAttachment[], visual: boolean) => {
        for (const file of items) {
          signal.throwIfAborted()
          if (file.file) {
            if (session.environment?.kind === 'docker') { failures.push({ id: file.id, error: '当前容器没有已验证的只读输入挂载，原件保留但尚未读取。' }); continue }
            paths.set(file.id, archive.nativePath(file.id, scope, owner))
          }
          if (visual && !file.file && file.kind !== 'image' && !delivered.has(file.id)) inline.push(file)
          if (visual && file.kind === 'image' && file.bytes <= 1024 * 1024 && inlineImages.size < 3
            && configuration?.agent.runtime !== 'dsh' && !delivered.has(file.id)) {
            try { inline.push(file.file ? await archive.extract(file.id, scope, owner, signal) : file); inlineImages.add(file.id) }
            catch (error) { if (signal.aborted) throw error; failures.push({ id: file.id, error: error instanceof Error ? error.message : '小图直传失败，原件保留。' }) }
          }
        }
      }
      await prepare(files, true)
      const wrapped = !!(schema.properties as Record<string, unknown> | undefined)?.response
      const original = wrapped ? (schema.properties as Record<string, unknown>).response : schema
      const transport = { type: 'object', additionalProperties: false, properties: {
        response: { anyOf: [original, ...actions.options.map(option => z.toJSONSchema(option))] } }, required: ['response'] }
      const results: unknown[] = [], supplemental: { text: string; files: ModelAttachment[] }[] = []
      for (let count = 0; count < 16; count++) {
        const index = [...selected].map(id => {
          const file = archive.selected([id], scope, owner)[0]!
          return { id, name: file.name, bytes: file.bytes, sha256: file.sha256, media_type: file.media_type,
            path: paths.get(id), state: file.file?.state, visual: inline.some(item => item.id === id) ? 'inline' : 'path_only' }
        })
        const instruction = '原件索引不是全文或识图结果。使用运行时自身工具按需读取路径；API 可用 file_inspect、read、read_bytes、search_file、document_read。list_attachments 分页，read_attachments 按 ID 获取本任务原件路径。大文档不默认提取全文；只有本轮最多3张、各不超过1MiB小图直传，后续文字不重发。DSH 无视觉直传，路径索引不能视为识图。'
        const context = { files: index, failures, results, instruction }
        let prompt: string
        try { prompt = JSON.stringify({ ...JSON.parse(input), native_file_context: context }) }
        catch { prompt = input + '\n原件索引：' + JSON.stringify(context) }
        const guarded = new AbortController(), protectedSignal = AbortSignal.any([signal, guarded.signal])
        const unlock = await guardInputs([...paths].map(([id, path]) => ({ path, ...archive.selected([id], scope, owner)[0]! })), signal, () => guarded.abort())
        let result
        try { result = await adapter.run(role, prompt, transport, protectedSignal,
          { ...configuration!, attachments: inline.filter(file => !delivered.has(file.id)), attachment_context: { turn, request: `${turn}:native:${count}`, archived: true } },
          { ...session, read_paths: [...new Set([...(session.read_paths ?? []), ...paths.values()])] }, live => observe?.(live && { ...live,
            steer: async (text, files) => {
              if (!files?.length) return live.steer(text)
              const safe = archive.selected(files.map(file => file.id), scope, owner)
              const receipt = await live.steer(text + '\n补充原件已保存，将在本轮安全边界按路径补入；当前不能声称已读取。')
              if (receipt.state !== 'rejected') supplemental.push({ text, files: safe })
              return receipt
            } })) } finally { await unlock() }
        inline.forEach(file => delivered.add(file.id))
        if (supplemental.length) {
          const pending = supplemental.splice(0)
          results.push({ previous_report: result.output, instruction: '已完成工作保留；只继续补充要求，不重跑已完成工具。', guidance: pending.map(item => item.text) })
          for (const item of pending) { item.files.forEach(file => selected.add(file.id)); await prepare(item.files, true) }
          continue
        }
        const value = result.output && typeof result.output === 'object' && 'response' in result.output ? result.output.response : result.output
        const query = actions.safeParse(value)
        if (!query.success) return { ...result, output: wrapped ? { response: value } : value }
        if (query.data.action === 'list_attachments') {
          const all = archive.list(scope, owner), offset = query.data.offset
          results.push({ action: query.data.action, files: all.slice(offset, offset + 40), next_offset: offset + 40 < all.length ? offset + 40 : null })
        } else {
          const items = archive.selected(query.data.attachment_ids, scope, owner)
          items.forEach(file => selected.add(file.id)); await prepare(items, false)
          results.push({ action: query.data.action, ids: items.map(file => file.id) })
        }
      }
      throw new Error('附件索引请求超过16次预算。')
    } }
}
