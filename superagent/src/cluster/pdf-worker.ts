/** PDF.js renders every page, including scans with no text layer. No URL or external document is loaded. */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import type { PdfPage } from './attachment-model.ts'
import { finishWorker } from '../infra/worker-reply.ts'
const require = createRequire(import.meta.url), assets = dirname(require.resolve('pdfjs-dist/package.json'))
process.once('message', async (message: { data: string }) => {
  const loading = getDocument({ data: new Uint8Array(Buffer.from(message.data, 'base64')),
    useSystemFonts: true, cMapUrl: join(assets, 'cmaps') + '/', cMapPacked: true,
    standardFontDataUrl: join(assets, 'standard_fonts') + '/', wasmUrl: join(assets, 'wasm') + '/', stopAtErrors: true })
  let result: { pages: PdfPage[] } | { error: string }
  try {
    const pdf = await loading.promise
    if (!pdf.numPages || pdf.numPages > 20) throw new Error('PDF 每次支持 1–20 页，请按页拆分后上传；未跳过任何页。')
    const pages: PdfPage[] = []
    let bytes = 0, chars = 0
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number), original = page.getViewport({ scale: 1 })
      const scale = Math.min(2, 2400 / Math.max(original.width, original.height)), viewport = page.getViewport({ scale })
      if (!(viewport.width > 0 && viewport.height > 0)) throw new Error(`PDF 第 ${number} 页尺寸无效。`)
      const factory = pdf.canvasFactory as { create(w: number, h: number): { canvas: any; context: any }; destroy(canvas: unknown): void }
      const canvas = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height))
      try {
        await page.render({ canvasContext: canvas.context, canvas: canvas.canvas, viewport, background: 'rgb(255,255,255)' }).promise
        const image: Buffer = canvas.canvas.toBuffer('image/png'), content = await page.getTextContent()
        const text = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('')
        bytes += image.length; chars += text.length
        if (bytes > 24 * 1024 * 1024 || chars > 300000) throw new Error('PDF 渲染图像或文字超过处理上限，请拆分文件；未截断页面。')
        pages.push({ page: number, text, data: image.toString('base64'), width: canvas.canvas.width, height: canvas.canvas.height })
      } finally { factory.destroy(canvas); page.cleanup() }
    }
    result = { pages }
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    result = { error: /password/i.test(message) ? 'PDF 已加密，请解密后上传。'
      : /^(PDF |PDF 每次)/.test(message) ? message : 'PDF 无法完整解析或渲染，请检查文件是否损坏；未保存不完整页面。' }
  } finally { await loading.destroy() }
  finishWorker(result)
})
