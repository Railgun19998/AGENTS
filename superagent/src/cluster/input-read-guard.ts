/** Windows original-input handles allow concurrent reads and refuse writes/deletes until the turn ends. */
import { verifiedHandle } from './stable-read.ts'
import { channel } from 'node:diagnostics_channel'
const timing = channel('agents.input.timing')
/** Opt-in, process-local timing. No content, attachment paths, or user identifiers. */
export function traceInput(input: string, stage: 'queued' | 'saved' | 'submitted' | 'running' | 'locking' | 'locked' | 'dispatch', message?: string) {
  if (timing.hasSubscribers) timing.publish({ input, stage, message, ms: performance.now() })
}
interface Input { path: string; sha256: string; bytes: number; inline?: boolean }
export async function guardInputs(files: Input[], signal: AbortSignal) {
  const images = new Map<string, Buffer>(), handles: Awaited<ReturnType<typeof verifiedHandle>>[] = []
  async function close() {
    images.clear()
    await Promise.all(handles.splice(0).map(h => h.close()))
  }
  signal.throwIfAborted()
  if (!files.length || process.platform !== 'win32') return { images, close }
  if (files.length > 128) throw new Error('budget_exhausted: 单次原件读取保护最多128个文件')
  const deadline = AbortSignal.timeout(120000), bounded = AbortSignal.any([signal, deadline])
  try {
    for (const file of files) {
      const handle = await verifiedHandle(file.path, file, bounded, file.inline && images.size < 3)
      handles.push(handle)
      if (handle.image) images.set(file.path, handle.image)
    }
    bounded.throwIfAborted()
    return { images, close }
  } catch (error) {
    await close()
    if (deadline.aborted) throw new Error('budget_exhausted: 原件保护准备超时')
    throw error
  }
}
