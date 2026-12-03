/** Owned PDF worker bounds parse time and releases canvas memory after each upload. */
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { PdfPage } from './attachment-model.ts'
import { ClusterError } from './model.ts'
import { stopOwnedProcess } from '../executor/adapters/native-session.ts'

export async function pdfPages(data: Buffer, signal?: AbortSignal): Promise<PdfPage[]> {
  signal?.throwIfAborted()
  const source = import.meta.url.endsWith('.ts')
  const child = fork(fileURLToPath(new URL(source ? './pdf-worker.ts' : './pdf-worker.js', import.meta.url)), [], {
    execArgv: [...source ? ['--experimental-transform-types'] : [], '--max-old-space-size=512'], ...{ windowsHide: true }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  let pages: PdfPage[] | undefined, error = '', timer: ReturnType<typeof setTimeout> | undefined
  const abort = () => { error ||= 'PDF 读取已取消。'; void stopOwnedProcess(child) }
  try {
    return await new Promise<PdfPage[]>((resolve, reject) => {
      const fail = (message: string) => { error ||= message; void stopOwnedProcess(child) }
      timer = setTimeout(() => fail('PDF 处理超过 60 秒，请拆分或简化文件后重试。'), 60000)
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      child.on('message', (message: { pages?: PdfPage[]; error?: string }) => { pages = message.pages; error ||= message.error ?? '' })
      child.once('error', () => fail('PDF 解析进程无法启动，请检查依赖。'))
      child.once('close', code => {
        if (code === 0 && pages?.length && !error) resolve(pages)
        else reject(new ClusterError(400, 'attachment_pdf', error || 'PDF 无法完整渲染，请检查文件是否损坏或加密。'))
      })
      child.send({ data: data.toString('base64') }, failure => { if (failure) fail('PDF 解析请求未送达。') })
    })
  } finally { signal?.removeEventListener('abort', abort); clearTimeout(timer); await stopOwnedProcess(child) }
}
