import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { MEMORY_OUTPUT_LIMIT } from './memory-model.ts'

// Only host-defined messages may reach a receipt. Never persist provider diagnostics.
/** Signals a failed memory model call. */
export class MemoryFailure extends Error {}
function transient(error: unknown): '网络连接中断' | '响应超时' | undefined {
  for (let i = 0; i < 3 && error instanceof Error; i++, error = error.cause) {
    const message = error.message
    if (/钩子缺失|钩子内容|结构化答案提交失败|权限|认证|额度|unauthorized|forbidden|rate limit|quota|\b(401|403|429)\b/i.test(message)) return
    const diagnostic = message + ' ' + ('code' in error ? error.code : '')
    if (/网络连接异常|网络连接中断|bad record mac|connection reset|socket hang up|TLS handshake timeout|\b(?:EOF|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|ENOTFOUND|UND_ERR_SOCKET)\b/i.test(diagnostic)) return '网络连接中断'
    if (/超时|timed? ?out|ETIMEDOUT|UND_ERR_.*TIMEOUT/i.test(diagnostic)) return '响应超时'
  }
}

/** Retry only the tool-free model call. Recheck the owning job after each backoff. */
export async function callMemory<T>(invoke: () => Promise<T>, signal: AbortSignal, valid: () => boolean, retry: () => void, used = 0): Promise<T> {
  for (let attempt = used; ; attempt++) {
    signal.throwIfAborted()
    if (!valid()) throw new MemoryFailure('来源或版本已变化')
    if (attempt > used) retry()
    try { return await invoke() }
    catch (error) {
      const reason = transient(error)
      if (!reason) throw error
      if (attempt >= 2) throw new MemoryFailure(reason + '，已自动重试 2 次')
      await delay(attempt ? 3000 : 1000, undefined, { signal })
    }
  }
}

export function memoryError(error: unknown, output?: unknown): string {
  if (error instanceof MemoryFailure) return error.message
  if (error instanceof z.ZodError) {
    if (output !== undefined && error.issues.some(issue => issue.message === '记忆摘要超过长度上限'))
      return `摘要长度为 ${JSON.stringify(output).length}，超过 ${MEMORY_OUTPUT_LIMIT} 上限`
    return error.issues.some(issue => issue.code === 'too_big') ? '模型输出的条目数或字段长度超限' : '模型返回的结构不符合要求'
  }
  return '模型调用或处理失败，未取得可用结果'
}
