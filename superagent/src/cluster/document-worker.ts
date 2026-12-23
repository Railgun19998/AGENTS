/** Owned worker: no model calls, conversions, OCR or dependency installation. */
import { documentRange, type DocumentQuery } from './document-range.ts'
import { finishWorker } from '../infra/worker-reply.ts'
process.once('message', async (message: { path: string; query: DocumentQuery }) => {
  let reply: object
  try { reply = { result: await documentRange(message.path, message.query) } }
  catch (error) {
    const text = error instanceof Error ? error.message : ''
    reply = { error: /^(budget_exhausted|file_too_large|unsupported|parse_failed):/.test(text) ? text : 'parse_failed: 文档损坏、加密或当前范围无法解析' }
  }
  finishWorker(reply)
})
