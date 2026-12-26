/** Read native model metadata without starting a thread or making a model inference. */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import { runtimeEnvironment } from '../../cluster/network.ts'
import { runtimeEntry } from '../../cluster/runtime-entry.ts'
import type { ProxySettings, RuntimeModels } from '../../cluster/configuration-model.ts'
import { stopOwnedProcess } from './native-session.ts'

/** Shared read-only metadata connection; callers never start a model thread or turn. */
export async function codexMetadata<T>(path: string, proxy: ProxySettings | undefined,
  read: (rpc: (method: string, params: unknown) => Promise<any>) => Promise<T>,
  options: { prefix?: string[]; timeout_ms?: number; directory?: string } = {}): Promise<T> {
  const binary = runtimeEntry('codex_app_server', path).path
  if (!binary) throw new Error('找不到 Codex 入口。')
  // Match CodexReasoner's config resolution and suppress startup hooks/notifications.
  const child = spawn(binary, [...options.prefix ?? [], 'app-server', '--stdio', '-c', 'features.hooks=false', '-c', 'notify=[]'],
    { cwd: process.cwd(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: runtimeEnvironment(proxy) })
  const exited = new Promise<void>(yes => child.once('close', () => yes()))
  const lines = createInterface({ input: child.stdout })
  let sequence = 0, bytes = 0, failure: Error | undefined
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>()
  const fail = () => {
    failure = new Error('Codex 元数据读取失败，请检查入口、登录和网络后重试。')
    for (const item of pending.values()) item.reject(failure)
    pending.clear()
  }
  const send = (value: unknown) => child.stdin.write(`${JSON.stringify(value)}\n`, error => { if (error) fail() })
  const rpc = (method: string, params: unknown): Promise<any> => new Promise((yes, no) => {
    if (failure) { no(failure); return }
    const id = ++sequence
    pending.set(id, { resolve: yes, reject: no }); send({ id, method, params })
  })
  lines.on('line', line => {
    bytes += Buffer.byteLength(line)
    if (bytes > 2 * 1024 * 1024) { fail(); return }
    try {
      const message = JSON.parse(line)
      if (message.method && message.id !== undefined) {
        send({ id: message.id, error: { code: -32601, message: 'Metadata discovery does not accept requests' } }); fail(); return
      }
      const item = pending.get(message.id)
      if (!item) return
      pending.delete(message.id)
      if (message.error) item.reject(new Error('Codex 拒绝读取元数据。'))
      else item.resolve(message.result)
    } catch { fail() }
  })
  child.on('error', fail); child.on('exit', fail); child.stdin.on('error', fail); child.stderr.resume()
  const timeout = setTimeout(fail, options.timeout_ms ?? 15000)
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
