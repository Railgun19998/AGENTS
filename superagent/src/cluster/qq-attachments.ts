/** QQ attachment inputs and immutable output snapshots reuse the existing owner-scoped store. */
import { lookup } from 'node:dns/promises'
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { Agent, fetch } from 'undici'
import type { Store } from '../app/store.ts'
import type { QQTarget } from './qq-model.ts'
import type { ModelAttachment } from './attachment-model.ts'
import { MAX_ATTACHMENT_BYTES } from './attachment-model.ts'
import { readArtifact } from './visuals.ts'
import { basename, extname } from 'node:path'
import { ATTACHMENT_ACCEPT } from './attachment-model.ts'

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
        if (!ATTACHMENT_ACCEPT.split(',').includes(extname(name).toLowerCase())) throw new Error('附件格式暂不支持自动解析。支持 PDF、DOCX、XLSX、PPTX、图片、文本、代码及 CSV；旧版 DOC/XLS/PPT 请先转换。')
        const ref = await this.store.cluster.attachments.save({ name, data: data.toString('base64') }, this.owner, key)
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
    if (ref.attachment_id) return this.store.cluster.attachments.read(ref.attachment_id, this.owner)
    const previous = this.previous(key)
    if (previous) return previous
    const data = ref.artifact_id
      ? Buffer.from(readArtifact(this.store, ref.artifact_id, target.id, this.owner).data, 'base64')
      : ref.url ? await this.download(ref.url, false) : undefined
    if (!data || !data.length || data.length > MAX_ATTACHMENT_BYTES) throw new Error('本次答复的文件快照不存在、为空或超过 8 MiB。')
    if (ref.kind === 'file') {
      // A visual artifact already owns an immutable, scoped binary snapshot; return it without forcing an input parser.
      if (!ref.artifact_id) throw new Error('文件发送需要当前对话中已登记的成果。')
      const artifact = readArtifact(this.store, ref.artifact_id, target.id, this.owner)
      return { ...artifact, id: 'artifact:' + artifact.id, kind: 'text', created_at: '', data: artifact.data, text: undefined }
    }
    const saved = await this.store.cluster.attachments.save({ name: 'QQ-result' + extension(data), data: data.toString('base64') }, this.owner, key)
    return this.store.cluster.attachments.read(saved.id, this.owner)
  }
}
