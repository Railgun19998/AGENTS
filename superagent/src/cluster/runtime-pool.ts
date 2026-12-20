/** Local host only. A native process belongs to one logical scope and one confirmed thread. */
import { freemem, totalmem } from 'node:os'
import { createHash } from 'node:crypto'
import type { ReasoningConfiguration } from './configuration-model.ts'

interface HttpTransport { close(): Promise<void> }
export interface Resident {
  healthy(): boolean
  close(): Promise<void>
  onIdle?(retire: () => void): () => void
}

type Entry = {
  scope: string; identity: string; thread: string; resource: Resident
  timer?: NodeJS.Timeout; detach?: () => void; retired?: boolean
}
const pools = new WeakMap<object, RuntimePool>()
export function runtimePool(owner: object) { return pools.get(owner) }
export function enableRuntimePool(owner: object, ttl = Number(process.env.CLUSTER_RUNTIME_IDLE_SECONDS ?? 900),
  limit = Number(process.env.CLUSTER_RUNTIME_IDLE_LIMIT ?? 4)) {
  if (pools.has(owner)) throw new Error('Runtime pool already initialized')
  if (!Number.isSafeInteger(ttl) || ttl < 0 || ttl > 86400 || !Number.isSafeInteger(limit) || limit < 0 || limit > 64)
    throw new Error('CLUSTER_RUNTIME_IDLE_SECONDS must be 0..86400 and CLUSTER_RUNTIME_IDLE_LIMIT must be 0..64')
  const pool = new RuntimePool(ttl * 1000, limit)
  pools.set(owner, pool)
  return pool
}
function runtimeFingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
const context = Symbol('host runtime lease')
type HostConfiguration = ReasoningConfiguration & { [context]?: {
  pool: RuntimePool; scope: string; binding: string; thread?: string; finish?: (success: boolean) => Promise<void>
} }
export function bindRuntime(owner: object, config: HostConfiguration, scope: string, binding: string, thread?: string) {
  const pool = pools.get(owner)
  if (!pool) return
  config[context] = { pool, scope, binding, thread }
}
export function httpPool(config?: HostConfiguration) { return config?.[context]?.pool }
export async function finishRuntime(config: HostConfiguration, success: boolean) {
  const host = config[context]
  if (host) {
    const finish = host.finish
    host.finish = undefined
    await finish?.(success)
  }
}
export function useRuntime<T extends Resident>(config: HostConfiguration | undefined, kind: string, identity: unknown, create: () => T) {
  const host = config?.[context]
  if (!host || !host.pool.enabled || config?.prompt_purpose === 'format_correction') {
    const resource = create()
    return { resource, warm: false, managed: false, release: async (_thread?: string) => resource.close() }
  }
  const key = runtimeFingerprint([kind, host.binding, config?.proxy, config?.runtime.version, config?.agent.reasoning_effort, identity])
  const lease = host.pool.acquire(host.scope, key, host.thread, create)
  return { resource: lease.resource, warm: lease.warm, managed: true, async release(thread?: string) {
    if (!thread) return lease.release()
    // Wait for output validation and the host's generation-checked durable session commit.
    let unexpected = false
    const detach = lease.resource.onIdle?.(() => { unexpected = true })
    host.finish = success => {
      detach?.()
      return lease.release(success && !unexpected ? thread : undefined)
    }
  } }
}

export class RuntimePool {
  private readonly idle = new Map<string, Entry>()
  private readonly active = new Map<string, Entry>()
  private readonly closing = new Set<Promise<void>>()
  private stopped = false
  private pressureTimer?: NodeJS.Timeout
  private watchPressure() {
    if (this.pressureTimer) return
    this.pressureTimer = setInterval(() => {
      if (freemem() < Math.min(1024 ** 3, totalmem() * 0.05)) {
        const oldest = this.idle.values().next().value
        if (oldest) void this.dispose(oldest)
      }
    }, 15000).unref()
  }
  private readonly transports = new Map<string, { value: HttpTransport; users: number; timer?: NodeJS.Timeout }>()
  private closeTransport(key: string) {
    const entry = this.transports.get(key)
    if (!entry) return
    this.transports.delete(key)
    clearTimeout(entry.timer)
    // Detach immediately, but let the active tool loop finish using this dispatcher.
    if (!entry.users) this.drainTransport(entry.value)
  }
  private drainTransport(value: HttpTransport) {
    const closing = value.close()
    this.closing.add(closing)
    void closing.then(() => this.closing.delete(closing), () => this.closing.delete(closing))
  }
  transport<T extends HttpTransport>(identity: unknown, create: () => T) {
    const key = runtimeFingerprint(identity)
    let entry = this.transports.get(key)
    if (!entry) { entry = { value: create(), users: 0 }; this.transports.set(key, entry) }
    clearTimeout(entry.timer)
    entry.users++
    return { value: entry.value as T, release: () => {
      if (--entry.users) return
      if (this.transports.get(key) !== entry) { this.drainTransport(entry.value); return }
      this.transports.delete(key)
      this.transports.set(key, entry)
      entry.timer = setTimeout(() => this.closeTransport(key), this.ttl).unref()
      const idle = [...this.transports].filter(([, item]) => !item.users)
      for (const [oldest] of idle.slice(0, Math.max(0, idle.length - this.limit))) this.closeTransport(oldest)
    } }
  }
  constructor(private readonly ttl: number, private readonly limit: number) {}
  get enabled() { return !this.stopped && this.ttl > 0 && this.limit > 0 }
  private hits = 0
  private starts = 0
  get usage() { return { reused: this.hits, started: this.starts } }
  get counts() { return { active: this.active.size, idle: this.idle.size } }
  private detach(entry: Entry) {
    clearTimeout(entry.timer)
    entry.detach?.()
    entry.detach = undefined
    if (this.idle.get(entry.scope) === entry) this.idle.delete(entry.scope)
    if (!this.idle.size) { clearInterval(this.pressureTimer); this.pressureTimer = undefined }
  }
  private dispose(entry: Entry) {
    this.detach(entry)
    const closing = entry.resource.close()
    this.closing.add(closing)
    void closing.then(() => this.closing.delete(closing), () => {
      this.closing.delete(closing)
      console.warn('Runtime cleanup failed. Check owned child processes.')
    })
    return closing
  }
  invalidate(prefix?: string) {
    if (!prefix) for (const key of this.transports.keys()) this.closeTransport(key)
    const matches = (entry: Entry) => !prefix || entry.scope === prefix || entry.scope.startsWith(prefix + ':')
    for (const entry of this.active.values()) if (matches(entry)) entry.retired = true
    for (const entry of this.idle.values()) if (matches(entry)) void this.dispose(entry)
  }
  async close() {
    this.stopped = true
    this.invalidate()
    await Promise.allSettled(this.closing)
  }
  acquire<T extends Resident>(scope: string, identity: string, thread: string | undefined, create: () => T) {
    if (!this.enabled || this.active.has(scope)) throw new Error('当前运行时会话已关闭或仍有活动轮次，未重复提交。')
    const prior = this.idle.get(scope)
    if (prior) this.detach(prior)
    const warm = !!(prior && thread && prior.thread === thread && prior.identity === identity && prior.resource.healthy())
    if (prior && !warm) void this.dispose(prior)
    const entry: Entry = warm ? prior! : { scope, identity, thread: '', resource: create() }
    this.active.set(scope, entry)
    if (warm) this.hits++
    else this.starts++
    let released = false
    return { resource: entry.resource as T, warm, release: async (confirmed?: string) => {
      if (released) return
      released = true
      this.active.delete(scope)
      if (!confirmed || (thread && thread !== confirmed) || entry.retired || !this.enabled || !entry.resource.healthy())
        return this.dispose(entry)
      entry.thread = confirmed
      const retire = () => { if (this.idle.get(scope) === entry) void this.dispose(entry) }
      this.idle.set(scope, entry)
      this.watchPressure()
      entry.timer = setTimeout(retire, this.ttl).unref()
      entry.detach = entry.resource.onIdle?.(retire)
      while (this.idle.size > this.limit) void this.dispose(this.idle.values().next().value!)
    } }
  }
}
