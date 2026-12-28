/** Read account metadata only. No inference, CLI login, token refresh or credential writes. */
import { readFileSync } from 'node:fs'
import { fetch } from 'undici'
import { codexMetadata } from '../executor/adapters/codex-models.ts'
import { networkDispatcher } from './network.ts'
import { agyMetadataReader } from './agy-metadata.ts'
import { claudeApiBilling, claudeCredentialFile, creditFailure, readWithRetry, usageHttpError, UsageReadError } from './usage-refresh.ts'
import type { ProxySettings } from './configuration-model.ts'
import type { ProviderUsage, UsageLimit } from './usage-model.ts'

type Reading = Pick<ProviderUsage, 'limits' | 'balances' | 'credits' | 'source'> & { detail?: string }
export interface UsageSource { type: 'codex' | 'claude' | 'deepseek' | 'agy'; path: string; key?: string }
const percent = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('invalid percentage')
  return Math.max(0, 100 - Math.min(100, value))
}
function timestamp(value: unknown): string | undefined {
  if (value === undefined || value === null) return
  const date = new Date(typeof value === 'number' ? value * 1000 : String(value))
  if (!Number.isFinite(date.getTime())) throw new Error('invalid reset')
  return date.toISOString()
}
const amount = (value: unknown): string => {
  if (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value) || value.length > 80) throw new Error('invalid amount')
  return value
}
export function codexUsage(value: any): Reading {
  const buckets: Record<string, any> = { ...value?.rateLimitsByLimitId }
  if (value?.rateLimits) buckets[value.rateLimits.limitId || 'codex'] ??= value.rateLimits
  const limits: UsageLimit[] = []
  let credits: ProviderUsage['credits']
  const plans = new Set<string>()
  for (const [id, bucket] of Object.entries(buckets)) {
    if (!bucket) continue
    if (typeof bucket.planType === 'string') plans.add(bucket.planType.slice(0, 60))
    const name = typeof bucket.limitName === 'string' ? bucket.limitName.slice(0, 160) : id === 'codex' ? 'Codex' : id.slice(0, 160)
    for (const key of ['primary', 'secondary']) {
      const window = bucket[key]
      if (!window) continue
      const mins = window.windowDurationMins
      const duration = mins === 10080 ? '每周限额' : typeof mins === 'number' && mins > 0 ? `${mins % 60 === 0 ? `${mins / 60} 小时` : `${mins} 分钟`}限额` : key === 'primary' ? '主要限额' : '次要限额'
      limits.push({ id: `${id}:${key}`, label: `${name} · ${duration}`, remaining_percent: percent(window.usedPercent), resets_at: timestamp(window.resetsAt) })
    }
    if (bucket.credits && (!credits || id === 'codex')) {
      credits = { unlimited: bucket.credits.unlimited === true, ...bucket.credits.balance != null ? { balance: amount(bucket.credits.balance) } : {} }
    }
  }
  if (!limits.length && !credits) throw new Error('no quota metadata')
  return { limits, balances: [], credits, source: `Codex 账号${plans.size ? ` · ${[...plans].join(' / ')}` : ''}` }
}
export function claudeUsage(value: any): Reading {
  const names: Record<string, string> = { five_hour: '5 小时限额', seven_day: '每周限额', seven_day_opus: 'Opus · 每周限额',
    seven_day_sonnet: 'Sonnet · 每周限额', seven_day_oauth_apps: 'OAuth 应用 · 每周限额', seven_day_cowork: 'Cowork · 每周限额' }
  const limits = Object.entries(value ?? {}).flatMap(([id, window]: [string, any]) => {
    if (!window || !id.startsWith('five_hour') && !id.startsWith('seven_day')) return []
    return [{ id, label: names[id] ?? id.replaceAll('_', ' ').slice(0, 160), remaining_percent: percent(window.utilization), resets_at: timestamp(window.resets_at) }]
  })
  if (!limits.length) throw new Error('no quota metadata')
  return { limits, balances: [], source: 'Claude Code 订阅账号' }
}
export function deepseekUsage(value: any): Reading {
  if (typeof value?.is_available !== 'boolean' || !Array.isArray(value.balance_infos) || !value.balance_infos.length) throw new Error('invalid balance')
  const balances = value.balance_infos.map((row: any) => {
    if (!['CNY', 'USD'].includes(row.currency)) throw new Error('invalid currency')
    return { currency: row.currency, total: amount(row.total_balance), granted: amount(row.granted_balance), topped_up: amount(row.topped_up_balance) }
  })
  return { limits: [], balances, source: 'DeepSeek API · 按量计费' }
}
export function agyUsage(value: any): Reading {
  if (!Array.isArray(value?.groups) || !value.groups.length) throw new Error('no AGY quota metadata')
  const limits: UsageLimit[] = [], ids = new Set<string>()
  for (const group of value.groups) {
    if (typeof group?.name !== 'string' || !group.name || group.name.length > 160 || !Array.isArray(group.buckets) || !group.buckets.length) throw new Error('invalid AGY group')
    for (const bucket of group.buckets) {
      if (typeof bucket?.id !== 'string' || !bucket.id || bucket.id.length > 160 || ids.has(bucket.id)
        || typeof bucket.remaining_fraction !== 'number' || !Number.isFinite(bucket.remaining_fraction) || bucket.remaining_fraction < 0 || bucket.remaining_fraction > 1) throw new Error('invalid AGY quota')
      ids.add(bucket.id)
      const name = bucket.window === 'weekly' ? '每周限额' : bucket.window === '5h' ? '5 小时限额'
        : typeof bucket.name === 'string' && bucket.name.length <= 160 ? bucket.name : undefined
      if (!name) throw new Error('invalid AGY quota window')
      // The CLI uses the Unix epoch for windows that have not started. It is not a real reset date.
      const resetsAt = timestamp(bucket.reset_time)
      limits.push({ id: bucket.id, label: `${group.name} · ${name}`, remaining_percent: bucket.remaining_fraction * 100,
        ...(resetsAt && Date.parse(resetsAt) > 0 ? { resets_at: resetsAt } : {}) })
    }
  }
  return { limits, balances: [], source: 'Antigravity CLI · 模型组共享订阅限额' }
}
export function agyCredits(value: any): NonNullable<Reading['credits']> {
  if (typeof value?.remaining_credits !== 'number' || !Number.isFinite(value.remaining_credits) || value.remaining_credits < 0) throw new Error('invalid AGY credits')
  return { unlimited: false, balance: String(value.remaining_credits) }
}
async function json(url: string, key: string, proxy: ProxySettings, headers: Record<string, string> = {}) {
  const dispatcher = networkDispatcher(proxy)
  try {
    const response = await fetch(url, { dispatcher, signal: AbortSignal.timeout(10000), redirect: 'error',
      headers: { Authorization: `Bearer ${key}`, ...headers } })
    if (!response.ok) { await response.body?.cancel(); throw usageHttpError(response.status) }
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of response.body!) {
      bytes += chunk.length
      if (bytes > 1024 * 1024) throw new Error('usage response too large')
      chunks.push(Buffer.from(chunk))
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } finally { await dispatcher.close() }
}
export async function runtimeUsage(source: UsageSource, proxy: ProxySettings): Promise<Reading> {
  if (source.type === 'codex') return codexUsage(await codexMetadata(source.path, proxy, rpc => rpc('account/rateLimits/read', {})))
  if (source.type === 'agy') {
    const read = await agyMetadataReader(source.path, proxy)
    const [reading, credits] = await Promise.all([
      readWithRetry('antigravity', () => read('usage')).then(agyUsage),
      readWithRetry('antigravity.credits', () => read('credits')).then(agyCredits).catch(creditFailure),
    ])
    if (typeof credits === 'string') reading.detail = credits
    else reading.credits = credits
    return reading
  }
  if (source.type === 'deepseek') {
    if (!source.key) throw new UsageReadError('credentials')
    // Only the configured official endpoint is eligible; never send the key to a guessed host.
    const base = new URL(source.path)
    if (base.origin !== 'https://api.deepseek.com' || !['', '/', '/v1', '/v1/'].includes(base.pathname) || base.username || base.password || base.search || base.hash)
      throw new Error('unsupported balance endpoint')
    return deepseekUsage(await json(`${base.origin}/user/balance`, source.key, proxy))
  }
  if (claudeApiBilling()) throw new UsageReadError('no_subscription')
  let token: unknown = process.env.CLAUDE_CODE_OAUTH_TOKEN
  if (!token) {
    try { token = JSON.parse(readFileSync(claudeCredentialFile(), 'utf8'))?.claudeAiOauth?.accessToken }
    catch (error) { throw new UsageReadError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'no_subscription' : 'credentials') }
  }
  if (typeof token !== 'string' || !token.trim()) throw new UsageReadError('no_subscription')
  return claudeUsage(await json('https://api.anthropic.com/api/oauth/usage', token, proxy, { 'anthropic-beta': 'oauth-2025-04-20' }))
}
