/** QQ attachment inputs and immutable output snapshots reuse the existing owner-scoped store. */
import { lookup } from 'node:dns/promises'
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { Agent, fetch } from 'undici'
import type { Store } from '../app/store.ts'
import type { QQTarget } from './qq-model.ts'
import type { ModelAttachment } from './attachment-model.ts'
import { MAX_ATTACHMENT_BYTES } from './attachment-model.ts'
import { readArtifact, artifactContent } from './visuals.ts'
import { StreamFileResponse, type FileResponse } from '../app/file-response.ts'
import { basename } from 'node:path'

/** QQ's current Base64 transport remains bounded; this is separate from original storage limits. */
async function qqBytes(response: FileResponse | StreamFileResponse): Promise<string> {
  if (!(response instanceof StreamFileResponse)) return response.data.toString('base64')
  const chunks: Buffer[] = []; let bytes = 0
  try {
    for await (const chunk of response.stream) { bytes += chunk.length; if (bytes > MAX_ATTACHMENT_BYTES) throw new Error('当前 QQ 附件发送通道最多 8 MiB，请在网页下载原件。'); chunks.push(Buffer.from(chunk)) }
    return Buffer.concat(chunks).toString('base64')
  } finally { await response.close() }
}

export interface QQImageInput { url: string; content_type?: string; filename?: string }
export interface QQImageRef { kind?: 'image' | 'file'; artifact_id?: string; url?: string; attachment_id?: string; file_info?: string; expires_at?: number; name?: string; bytes?: number }
export type QQImageDownload = (url: string, officialOnly: boolean) => Promise<Buffer>
export function publicImageAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split('.').map(Number)
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || a === 169 && b === 254 || a === 172 && b >= 16 && b <= 31
      || a === 192 && (b === 168 || b === 0) || a === 100 && b >= 64 && b <= 127 || a === 198 && (b === 18 || b === 19))
  }
  const normalized = address.toLowerCase()
  return isIP(normalized) === 6 && normalized.startsWith('2') && !normalized.startsWith('2001:db8:')
}
export async function downloadQQImage(source: string, officialOnly = true): Promise<Buffer> {
  let dispatcher: Agent | undefined
  try {
    const url = new URL(source.startsWith('//') ? 'https:' + source : source)
    if (url.protocol !== 'https:' || url.username || url.password || url.port && url.port !== '443') throw new Error()
    if (officialOnly && !/(^|\.)(?:qq\.com|qq\.com\.cn|qpic\.cn|qlogo\.cn|gtimg\.cn|gtimg\.com)$/.test(url.hostname)) throw new Error()
    const addresses = await lookup(url.hostname, { all: true })
    if (!addresses.length || addresses.some(item => !publicImageAddress(item.address))) throw new Error()
    // Pin the checked DNS result for this TLS request; redirects never escape that check.
    dispatcher = new Agent({ connect: { lookup: (_host, options, callback) => {
      if ((options as { all?: boolean }).all) (callback as Function)(null, addresses)
      else callback(null, addresses[0]!.address, addresses[0]!.family)
    } } })
    const response = await fetch(url, { dispatcher, redirect: 'error', signal: AbortSignal.timeout(15000) })
    if (!response.ok || Number(response.headers.get('content-length') ?? 0) > MAX_ATTACHMENT_BYTES || !response.body) throw new Error()
    const chunks: Buffer[] = []; let bytes = 0
    for await (const part of response.body) {
      bytes += part.length
      if (bytes > MAX_ATTACHMENT_BYTES) throw new Error()
      chunks.push(Buffer.from(part))
    }
    return Buffer.concat(chunks)
  } catch { throw new Error('附件下载失败：需可访问的 HTTPS 文件，不能访问内网、跳转或超过 8 MiB 的资源。') }
  finally { await dispatcher?.close() }
}
function extension(data: Buffer): string {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return '.png'
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return '.jpg'
  if (['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString())) return '.gif'
  if (data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP') return '.webp'
  throw new Error('QQ 图片格式暂只支持 PNG、JPEG、WebP 和 GIF。')
}
/** Validates QQ attachments and prepares conversation-bound snapshots for delivery. */
export class QQAttachments {
  constructor(private readonly store: Store, private readonly owner: string, private readonly download: QQImageDownload = downloadQQImage) {}
  private previous(key: string): ModelAttachment | undefined {
    const row = this.store.db.prepare('SELECT id FROM cluster_attachment WHERE owner=? AND upload_key=?').get(this.owner, key)
    return row ? this.store.cluster.attachments.read(String(row.id), this.owner) : undefined
  }
  async receive(id: string, files: QQImageInput[], alive: () => boolean): Promise<string[]> {
    const ids: string[] = []
    const results: { index: number; name: string; id?: string; error?: string }[] = []
    for (const [index, file] of files.entries()) {
      if (!alive()) throw new Error('附件接收期间账号绑定或目标已失效。')
      try {
      const key = `qq-image-input:${id}:${index}`
      let image = this.previous(key)
      if (!image) {
        const data = await this.download(file.url, true)
        if (!alive()) throw new Error('附件接收期间账号绑定或目标已失效。')
        const isImage = file.content_type?.startsWith('image/')
        const names: Record<string, string> = { 'application/pdf': '.pdf', 'text/plain': '.txt', 'text/csv': '.csv',
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
          'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx' }
        const prefix = createHash('sha256').update(id).digest('hex').slice(0, 12)
        const name = isImage ? `QQ-${prefix}-${index + 1}${extension(data)}` : basename((file.filename ?? '').replaceAll('\\', '/')).replace(/[\x00-\x1f\x7f]/g, '_').slice(-200)
          || `QQ-file-${index + 1}${names[file.content_type ?? ''] ?? ''}`
        const ref = await this.store.cluster.attachments.receive(name, (async function* () { yield data })(), this.owner, key)
        image = this.store.cluster.attachments.read(ref.id, this.owner)
      }
      ids.push(image.id)
      results.push({ index, name: image.name, id: image.id })
      } catch (error) { results.push({ index, name: file.filename ?? `附件 ${index + 1}`, error: error instanceof Error ? error.message : '附件保存失败。' }) }
      this.store.set('qq-attachment-results:' + id, results)
    }
    return ids
  }
  async output(ref: QQImageRef, target: QQTarget, key: string): Promise<ModelAttachment> {
    if (ref.attachment_id) {
      const original = this.store.cluster.attachments.selected([ref.attachment_id], target.id, this.owner)[0]!
      if (original.bytes > MAX_ATTACHMENT_BYTES) throw new Error('当前 QQ 附件发送通道最多 8 MiB，请在网页下载原件。')
      return { ...original, data: await qqBytes(await this.store.cluster.attachments.content(original.id, this.owner)) }
    }
    const previous = this.previous(key)
    if (previous) {
      this.store.cluster.attachments.bind([previous.id], target.id, this.owner)
      return previous
    }
    const artifact = ref.artifact_id ? readArtifact(this.store, ref.artifact_id, target.id, this.owner) : undefined
    if (artifact && artifact.bytes > MAX_ATTACHMENT_BYTES) throw new Error('当前 QQ 附件发送通道最多 8 MiB，请在网页下载原件。')
    const data = artifact
      ? Buffer.from(artifact.file ? await qqBytes(await artifactContent(this.store, artifact.id, target.id, this.owner, false)) : artifact.data, 'base64')
      : ref.url ? await this.download(ref.url, false) : undefined
    if (!data || !data.length || data.length > MAX_ATTACHMENT_BYTES) throw new Error('本次答复的文件快照不存在、为空或超过 8 MiB。')
    if (ref.kind === 'file') {
      // A visual artifact already owns an immutable, scoped binary snapshot; return it without forcing an input parser.
      if (!ref.artifact_id) throw new Error('文件发送需要当前对话中已登记的成果。')
      return { ...artifact!, id: 'artifact:' + artifact!.id, kind: 'text', created_at: '', data: data.toString('base64'), text: undefined }
    }
    const ext = extension(data)
    if (artifact && artifact.media_type !== (ext === '.jpg' ? 'image/jpeg' : 'image/' + ext.slice(1))) throw new Error('QQ 图片内容与归档格式不一致。')
    const saved = await this.store.cluster.attachments.save({ name: 'QQ-result' + ext, data: data.toString('base64') }, this.owner, key)
    this.store.cluster.attachments.bind([saved.id], target.id, this.owner)
    return this.store.cluster.attachments.read(saved.id, this.owner)
  }
}
