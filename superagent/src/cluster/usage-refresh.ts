/** Only fixed categories and HTTP status codes may leave a failed metadata read. */
import { statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CodexMetadataError } from '../executor/adapters/codex-models.ts'
import { AgyMetadataError } from './agy-metadata.ts'
import type { ProviderUsage } from './usage-model.ts'

export const claudeCredentialFile = () => join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), '.credentials.json')
export const claudeApiBilling = () => !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_BASE_URL
  || process.env.CLAUDE_CODE_USE_BEDROCK === '1' || process.env.CLAUDE_CODE_USE_VERTEX === '1')
/** Local cache identity only. Do not open credentials for cache validation. */
export function claudeCredentialRevision() {
  if (claudeApiBilling()) return 'api'
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return createHash('sha256').update(process.env.CLAUDE_CODE_OAUTH_TOKEN).digest('hex')
  const file = claudeCredentialFile()
  try { return { file, modified: statSync(file).mtimeMs } }
  catch { return { file, modified: null } }
}

type Reason = CodexMetadataError['kind'] | 'no_subscription' | 'credentials' | 'unsupported' | 'http' | 'unknown'
/** Carries the provider failure category and optional status without account data. */
export class UsageReadError extends Error {
  constructor(readonly kind: Reason, readonly httpStatus?: number) { super(kind) }
}
const explanations: Record<Reason, string> = {
  timeout: '查询超时。', network: '连接中断或网络暂时不可用。', upstream: '提供商服务暂时异常。',
  auth: '认证失败或账号无权读取，请检查登录状态和权限。', rate_limited: '查询受到限流，请稍后再试。',
  cli: '无法运行命令行工具，请检查安装和入口。', rpc: '命令行工具拒绝了查询。',
  protocol: '返回的数据格式无法识别。', http: '提供商拒绝了查询。',
  no_subscription: '工作台未检测到 Claude 订阅登录。API 计费账号不提供订阅限额。',
  credentials: '无法读取账号凭据，请检查本机登录配置。', unsupported: '当前命令行工具版本不支持额度查询。',
  unknown: '查询失败，未能确定原因。',
}
function classify(error: unknown): { kind: Reason; httpStatus?: number } {
  if (error instanceof CodexMetadataError || error instanceof UsageReadError) return error
  if (error instanceof AgyMetadataError) return { kind: error.status === 'logged_out' ? 'auth'
    : error.status === 'unsupported' ? 'unsupported' : error.reason ?? 'unknown' }
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code ?? (error.cause as NodeJS.ErrnoException | undefined)?.code
    if (error.name === 'TimeoutError' || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code ?? ''))
      return { kind: 'timeout' }
    if (['EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_SOCKET'].includes(code ?? ''))
      return { kind: 'network' }
    if (code === 'ENOENT' || code === 'EACCES') return { kind: 'cli' }
    if (error instanceof SyntaxError || /^(invalid |no (?:AGY )?quota metadata|usage response too large|AGY 未返回原生元数据)/.test(error.message))
      return { kind: 'protocol' }
  }
  return { kind: 'unknown' }
}
export function usageHttpError(status: number) {
  return new UsageReadError(status === 401 || status === 403 ? 'auth' : status === 429 ? 'rate_limited'
    : status === 408 ? 'timeout' : status >= 500 ? 'upstream' : 'http', status)
}
function diagnostic(provider: string, error: unknown, action: 'retry' | 'failed') {
  const { kind, httpStatus } = classify(error)
  if (kind !== 'no_subscription')
    console.warn('[provider-usage]', { at: new Date().toISOString(), provider, action, kind, httpStatus })
}
/** Only retry the affected read, inside its existing shared in-flight promise. */
export async function readWithRetry<T>(provider: string, read: () => Promise<T>): Promise<T> {
  try { return await read() }
  catch (error) {
    const { kind, httpStatus } = classify(error)
    if (kind !== 'timeout' && kind !== 'network' && !(kind === 'upstream' && [500, 502, 503, 504].includes(httpStatus ?? 0))) throw error
    diagnostic(provider, error, 'retry')
    await new Promise(resolve => setTimeout(resolve, 1000))
    return read()
  }
}
export function creditFailure(error: unknown) {
  diagnostic('antigravity.credits', error, 'failed')
  return '模型组限额已读取，AI Credits 暂时无法查询。' + explanations[classify(error).kind]
}
export function failedUsage(row: ProviderUsage, error: unknown, previous?: ProviderUsage): ProviderUsage {
  diagnostic(row.id, error, 'failed')
  const { kind, httpStatus } = classify(error), now = new Date().toISOString()
  const cause = explanations[kind] + (httpStatus ? `（HTTP ${httpStatus}）` : '')
  if (kind === 'no_subscription') return { ...row, status: 'unconfigured', checked_at: now, detail: cause }
  const detail = `${row.label} ${cause}`
  if (previous && !['auth', 'credentials', 'unsupported', 'cli'].includes(kind))
    return { ...previous, status: 'stale', failed_at: now, detail }
  return { ...row, status: 'unavailable', checked_at: now, detail }
}
