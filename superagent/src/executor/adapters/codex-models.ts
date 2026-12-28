/** Read native model metadata without starting a thread or making a model inference. */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import { runtimeEnvironment } from '../../cluster/network.ts'
import { runtimeEntry } from '../../cluster/runtime-entry.ts'
import type { ProxySettings, RuntimeModels } from '../../cluster/configuration-model.ts'
import { stopOwnedProcess } from './native-session.ts'

const metadataErrors = {
  timeout: 'Codex 元数据查询超时。', network: 'Codex 元数据连接失败。', auth: 'Codex 登录或账号权限异常。',
  rate_limited: 'Codex 请求过于频繁。', upstream: 'Codex 服务暂时不可用。', rpc: 'Codex 拒绝读取元数据。',
  protocol: 'Codex 返回的元数据格式无效。', cli: 'Codex CLI 无法启动或提前退出。',
}
/** Maps metadata RPC failures to safe messages shared by catalog and quota readers. */
export class CodexMetadataError extends Error {
  constructor(readonly kind: keyof typeof metadataErrors, readonly httpStatus?: number) { super(metadataErrors[kind]) }
}

/** Only the matched quota RPC may supply hints. Never retain raw messages, URLs or stderr. */
function quotaError(error: any): CodexMetadataError {
  const info = error?.data?.codexErrorInfo
  const message = typeof error?.message === 'string' ? error.message.slice(0, 4096).replace(/https?:\/\/\S+/gi, '') : ''
  const status = [error?.data?.httpStatusCode, error?.data?.statusCode, info?.httpConnectionFailed?.httpStatusCode,
    Number(/\b(?:http(?: status(?: code)?)?|unexpected status(?: code)?|status code)[:= ]+([45]\d\d)\b/i.exec(message)?.[1])]
    .find(value => Number.isInteger(value) && value >= 400 && value <= 599)
  if (status) return new CodexMetadataError(status === 401 || status === 403 ? 'auth' : status === 429 ? 'rate_limited'
    : status === 408 ? 'timeout' : status >= 500 ? 'upstream' : 'rpc', status)
  if (info === 'unauthorized' || /\b(?:not (?:logged|signed) in|unauthorized|authentication required|invalid token|token expired)\b/i.test(message))
    return new CodexMetadataError('auth')
  if (info === 'rateLimitExceeded' || info === 'usageLimitExceeded' || /\b(?:too many requests|rate limit exceeded)\b/i.test(message))
    return new CodexMetadataError('rate_limited')
  if (/\b(?:timed out|timeout|ETIMEDOUT|deadline exceeded)\b/i.test(message)) return new CodexMetadataError('timeout')
  if (info?.httpConnectionFailed || /\b(?:ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|error sending request|connection (?:reset|refused)|dns error|failed to connect)\b/i.test(message))
    return new CodexMetadataError('network')
  return new CodexMetadataError('rpc')
}

/** Shared read-only metadata connection; callers never start a model thread or turn. */
export async function codexMetadata<T>(path: string, proxy: ProxySettings | undefined,
  read: (rpc: (method: string, params: unknown) => Promise<any>) => Promise<T>,
  options: { prefix?: string[]; timeout_ms?: number; directory?: string } = {}): Promise<T> {
  const binary = runtimeEntry('codex_app_server', path).path
  if (!binary) throw new CodexMetadataError('cli')
  // Match CodexReasoner's config resolution and suppress startup hooks/notifications.
  let child
  try {
    child = spawn(binary, [...options.prefix ?? [], 'app-server', '--stdio', '-c', 'features.hooks=false', '-c', 'notify=[]'],
      { cwd: process.cwd(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: runtimeEnvironment(proxy) })
  } catch { throw new CodexMetadataError('cli') }
  const exited = new Promise<void>(yes => child.once('close', () => yes()))
  const lines = createInterface({ input: child.stdout })
  let sequence = 0, bytes = 0, failure: Error | undefined
  const pending = new Map<number, { method: string; resolve: (value: any) => void; reject: (error: Error) => void }>()
  const fail = (kind: 'cli' | 'protocol' | 'timeout') => {
    failure ??= new CodexMetadataError(kind)
    for (const item of pending.values()) item.reject(failure)
    pending.clear()
  }
  const cliFailed = () => fail('cli')
  const send = (value: unknown) => child.stdin.write(`${JSON.stringify(value)}\n`, error => { if (error) cliFailed() })
  const rpc = (method: string, params: unknown): Promise<any> => new Promise((yes, no) => {
    if (failure) { no(failure); return }
    const id = ++sequence
    pending.set(id, { method, resolve: yes, reject: no }); send({ id, method, params })
  })
  lines.on('line', line => {
    bytes += Buffer.byteLength(line)
    if (bytes > 2 * 1024 * 1024) { fail('protocol'); return }
    try {
      const message = JSON.parse(line)
      if (message.method && message.id !== undefined) {
        send({ id: message.id, error: { code: -32601, message: 'Metadata discovery does not accept requests' } }); fail('protocol'); return
      }
      const item = pending.get(message.id)
      if (!item) return
      if (!message.error && !Object.hasOwn(message, 'result')) { fail('protocol'); return }
      if (message.error) item.reject(item.method === 'account/rateLimits/read' ? quotaError(message.error) : new CodexMetadataError('rpc'))
      else item.resolve(message.result)
      pending.delete(message.id)
    } catch { fail('protocol') }
  })
  child.on('error', cliFailed); child.on('exit', cliFailed); child.stdin.on('error', cliFailed); child.stderr.resume()
  const timeout = setTimeout(() => fail('timeout'), options.timeout_ms ?? 15000)
  try {
    await rpc('initialize', { clientInfo: { name: 'windows_cluster_planner', version: '0.2.0' }, capabilities: { experimentalApi: false } })
    send({ method: 'initialized', params: {} })
    return await read(rpc)
  } finally {
    clearTimeout(timeout); lines.close(); child.stdin.end()
    await stopOwnedProcess(child); await exited
  }
}

// The original catalog exposed "fast" in additionalSpeedTiers. A current
// serviceTiers list (including an empty one) supersedes that legacy field.
function speedOptions(model: { serviceTiers?: unknown; additionalSpeedTiers?: unknown; defaultServiceTier?: unknown }, enabled: boolean) {
  const tiers = model.serviceTiers, legacy = model.additionalSpeedTiers
  const fast = !enabled ? false : Array.isArray(tiers) ? tiers.some(tier => tier?.id === 'priority' || tier?.id === 'fast')
    : Array.isArray(legacy) ? legacy.includes('fast') || legacy.includes('priority') : undefined
  return { ...fast !== undefined ? { fast_mode: fast } : {},
    ...typeof model.defaultServiceTier === 'string' ? { default_service_tier: model.defaultServiceTier } : {} }
}

export async function codexModels(path: string, proxy?: ProxySettings,
  options: { prefix?: string[]; timeout_ms?: number; directory?: string } = {}): Promise<RuntimeModels> {
  const directory = resolve(options.directory ?? '.local-cluster/planning')
  return codexMetadata(path, proxy, async rpc => {
    const settings = await rpc('config/read', { includeLayers: false, cwd: directory })
    const models: RuntimeModels['models'] = []
    let cursor: string | null = null, recommended = ''
    const cursors = new Set<string>()
    do {
      const page = await rpc('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) })
      if (!Array.isArray(page?.data)) throw new Error('CLI 返回了无效模型列表。')
      for (const model of page.data) {
        if (model.hidden || typeof model.model !== 'string' || !model.model || model.model.length > 200) continue
        if (!models.some(item => item.id === model.model)) models.push({ id: model.model, label: typeof model.displayName === 'string' ? model.displayName : model.model,
          ...speedOptions(model, settings.config?.features?.fast_mode !== false),
          reasoning_efforts: Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts
            .filter((item: any) => typeof item.reasoningEffort === 'string' && item.reasoningEffort.length > 0)
            .map((item: any) => ({ id: item.reasoningEffort, label: typeof item.description === 'string' ? item.description : item.reasoningEffort })) : [],
          default_reasoning_effort: typeof model.defaultReasoningEffort === 'string' ? model.defaultReasoningEffort : '',
          reasoning_status: Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts.length ? 'supported' : 'unsupported' : 'unknown' })
        if (model.isDefault) recommended = model.model
      }
      cursor = page.nextCursor ?? null
      if (cursor !== null && (typeof cursor !== 'string' || cursors.has(cursor) || cursors.size >= 20)) throw new Error('CLI 返回了无效分页。')
      if (cursor) cursors.add(cursor)
    } while (cursor)
    return { models, default_model: settings.config?.model || recommended,
      ...typeof settings.config?.service_tier === 'string' ? { default_service_tier: settings.config.service_tier } : {},
      default_reasoning_effort: typeof settings.config?.model_reasoning_effort === 'string' ? settings.config.model_reasoning_effort : '' }
  }, options)
}
