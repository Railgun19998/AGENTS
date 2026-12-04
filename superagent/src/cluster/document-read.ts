/** File paths, never whole-document base64, cross this bounded worker boundary. */
import { fork } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { DocumentQuery } from './document-range.ts'
import { stopOwnedProcess } from '../executor/adapters/native-session.ts'
let active = 0
export async function readDocument(path: string, query: DocumentQuery, signal: AbortSignal): Promise<Record<string, any>> {
  signal.throwIfAborted()
  const before = await stat(path)
  if (!before.isFile()) throw new Error('unsupported: 只能读取普通文件')
  if (before.size > 64 * 1024 * 1024) throw new Error('file_too_large: 文档原件预算64MiB')
  if (active >= 2) throw new Error('budget_exhausted: 文档 worker 并发预算已满，请稍后重试')
  active++
  const source = import.meta.url.endsWith('.ts'), child = fork(fileURLToPath(new URL(source ? './document-worker.ts' : './document-worker.js', import.meta.url)), [], {
    execArgv: [...source ? ['--experimental-transform-types'] : [], '--max-old-space-size=512'], ...{ windowsHide: true }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  let timer: ReturnType<typeof setTimeout> | undefined
  const abort = () => { void stopOwnedProcess(child) }
  try {
    const result = await new Promise<Record<string, any>>((yes, no) => {
      let value: Record<string, any> | undefined, failure = ''
      timer = setTimeout(() => { failure = 'budget_exhausted: 文档处理超过30秒'; abort() }, 30000)
      signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort()
      child.on('message', (message: { result?: Record<string, any>; error?: string }) => { value = message.result; failure = message.error ?? '' })
      child.once('error', () => { failure = 'parse_failed: 文档 worker 无法启动' })
      child.once('close', code => code === 0 && value && !failure ? yes(value) : no(new Error(signal.aborted ? 'cancelled: 文档读取已取消' : failure || 'parse_failed: 文档 worker 未完成')))
      child.send({ path, query })
    })
    signal.throwIfAborted()
    const after = await stat(path)
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) throw new Error('changed_during_read: 文档读取期间变化')
    return result
  } finally { active--; clearTimeout(timer); signal.removeEventListener('abort', abort); await stopOwnedProcess(child) }
}
