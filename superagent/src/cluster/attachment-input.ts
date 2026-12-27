/** Shared conversion for uploads and guarded project reads. No project paths or execution tools. */
import { createHash, randomUUID } from 'node:crypto'
import { extname } from 'node:path'
import { ClusterError } from './model.ts'
import { MAX_ATTACHMENT_BYTES, MAX_TEXT_BYTES, type ModelAttachment } from './attachment-model.ts'
import { officeText } from './office-input.ts'
import { pdfPages } from './pdf-input.ts'

export const imageTypes: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }
const officeTypes: Record<string, string> = { '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }
export const structuredInput = (name: string) => !!imageTypes[extname(name).toLowerCase()] || extname(name).toLowerCase() === '.pdf' || !!officeTypes[extname(name).toLowerCase()]

export function attachmentUtf8(data: Buffer): string {
  if (data.length > MAX_TEXT_BYTES) throw new ClusterError(400, 'attachment_text_size', '文本文件不能超过 256 KiB，请拆分后读取。')
  return decodeUtf8(data)
}

/** Project readers validate an independently bounded input. Uploads always use attachmentUtf8. */
export function decodeUtf8(data: Buffer, preserveBOM = false): string {
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: preserveBOM }).decode(data) }
  catch { throw new ClusterError(400, 'attachment_encoding', '文本文件需要 UTF-8 编码，请转换后读取。') }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new ClusterError(400, 'attachment_binary', '文件包含二进制内容，不能按文本读取。')
  return text
}

export async function prepareAttachment(name: string, data: Buffer, signal?: AbortSignal): Promise<ModelAttachment> {
  signal?.throwIfAborted()
  if (data.length > MAX_ATTACHMENT_BYTES) throw new ClusterError(400, 'attachment_size', '文件超过 8 MiB，请拆分后读取。')
  const extension = extname(name).toLowerCase(), kind = imageTypes[extension] ? 'image' : extension === '.pdf' ? 'pdf' : 'text'
  const pages = kind === 'pdf' ? await pdfPages(data, signal) : undefined
  let text: string | undefined
  if (kind === 'image') {
    const valid = extension === '.png' ? data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && data.length >= 24
      : ['.jpg', '.jpeg'].includes(extension) ? data[0] === 255 && data[1] === 216 && data[2] === 255
      : extension === '.gif' ? ['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString())
      : data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP'
    if (!valid) throw new ClusterError(400, 'attachment_image', '图片内容与格式不符，请使用有效的 PNG、JPEG、WebP 或 GIF。')
    try {
      const { loadImage } = await import('@napi-rs/canvas'), image = await loadImage(data)
      if (!image.width || !image.height || image.width * image.height > 40_000_000) throw new Error('dimensions')
    } catch { throw new ClusterError(400, 'attachment_image', '图片无法解码或超过 4000 万像素，请缩小图片或重新导出。') }
  } else if (extension === '.docx' || extension === '.xlsx' || extension === '.pptx') text = await officeText(data, extension)
  else if (kind === 'text') text = attachmentUtf8(data)
  signal?.throwIfAborted()
  return { id: randomUUID(), name, kind, media_type: imageTypes[extension] ?? officeTypes[extension] ?? (kind === 'pdf' ? 'application/pdf' : 'text/plain'),
    bytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), created_at: new Date().toISOString(),
    data: data.toString('base64'), ...text === undefined ? {} : { text }, ...pages ? { pages, page_count: pages.length } : {} }
}
