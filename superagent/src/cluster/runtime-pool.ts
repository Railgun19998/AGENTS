/** Local host only. A native process belongs to one logical scope and one confirmed thread. */
import { freemem, totalmem } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { ChildProcess } from 'node:child_process'
import { DEFAULT_RESIDENCY, type ReasoningConfiguration, type RuntimeResidency } from './configuration-model.ts'
import type { Store } from '../app/store.ts'
import { record } from '../kv.ts'
import { excludeWait } from './work-time.ts'
import { admitActor, prepareActor, recordActor, resourceExecution, settleActor } from '../executor/resource-actors.ts'

interface HttpTransport { close(): Promise<void> }
export interface Resident {
  readonly child?: { pid?: number }
  /** Undefined for a launcher whose absence cannot establish the underlying runtime's exit. */
  readonly recoveryPid?: number
  /** The inner process can only be identified after a wrapped CLI has started. */
  wrappedRecoveryPid?(): number | undefined
  healthy(): boolean
  close(): Promise<void>
  onIdle?(retire: () => void): () => void
}

type Entry = {
  scope: string; identity: string; thread: string; resource: Resident
  readonly instance: string
  timer?: NodeJS.Timeout; detach?: () => void; retired?: boolean; idleSince?: number
  operation?: ReturnType<typeof Promise.withResolvers<void>>
  ownership?: { key: string; token: string; pid?: number }
  closing?: Promise<void>
  releasedWorker?: (instance: string) => void
}
type TransportEntry = { value: HttpTransport; users: number; timer?: NodeJS.Timeout; idleSince?: number }
export const residencyKey = record<RuntimeResidency>('cluster-runtime-residency')
// Keep second precision for installations using the original environment variables.
export function runtimeResidency(owner: Partial<Pick<Store, 'get'>>): RuntimeResidency {
  const saved = owner.get?.(residencyKey)
  if (saved) return saved
  const { CLUSTER_RUNTIME_IDLE_SECONDS: seconds, CLUSTER_RUNTIME_IDLE_LIMIT: limit } = process.env
  return { version: 0, source: seconds !== undefined || limit !== undefined ? 'environment' : 'default',
    idle_seconds: Number(seconds ?? DEFAULT_RESIDENCY.idle_seconds), idle_limit: Number(limit ?? DEFAULT_RESIDENCY.idle_limit) }
}
const pools = new WeakMap<object, RuntimePool>()
// Embedded hosts need the same ownership checks even when they never enable idle residency.
const nonresident = new WeakMap<object, RuntimePool>()
export function runtimePool(owner: object) { return pools.get(owner) }
/** DSH may obtain its first file lease inside an already running, pooled IPC turn. */
export function attachResourceWorker(store: Store, id: string, pid: number) {
  const pool = pools.get(store) ?? nonresident.get(store)
  if (!pool?.recordWorker(store, id, pid)) throw new Error('未确认 DSH 工具进程归属，未执行。')
}
function validatePolicy(ttl: number, limit: number) {
  if (!Number.isSafeInteger(ttl) || ttl < 0 || ttl > 86400 || !Number.isSafeInteger(limit) || limit < 0 || limit > 64)
    throw new Error('CLUSTER_RUNTIME_IDLE_SECONDS must be 0..86400 and CLUSTER_RUNTIME_IDLE_LIMIT must be 0..64')
}
export function enableRuntimePool(owner: Partial<Pick<Store, 'get' | 'db'>>, ttl?: number, limit?: number) {
  if (pools.has(owner)) throw new Error('Runtime pool already initialized')
  const settings = runtimeResidency(owner)
  ttl ??= settings.idle_seconds
  limit ??= settings.idle_limit
  validatePolicy(ttl, limit)
  const pool = new RuntimePool(ttl * 1000, limit, owner.db)
  pools.set(owner, pool)
  return pool
}
function runtimeFingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
/** Ephemeral child threads can never be resumed as parents, even after the native process exits. */
export function childThreadKey(runtime: string, thread: string) {
  return 'cluster-native-child:' + runtimeFingerprint([runtime, thread])
}
export function nativeOwnerKey(runtime: string, thread: string) {
  return 'cluster-native-owner:' + runtimeFingerprint([runtime, thread])
}
const context = Symbol('host runtime lease')
type HostConfiguration = ReasoningConfiguration & { [context]?: {
  pool: RuntimePool; scope: string; binding: string; thread?: string; retain: boolean; finish?: (success: boolean) => Promise<void>
  observeExit?: (thread: string, record?: (instance: string) => void) => { process_instance: string; resident: boolean } | undefined
  acquired?: () => void
} }
export function bindRuntime(owner: object, config: HostConfiguration, scope: string, binding: string, thread?: string, retain = true,
  acquired?: () => void) {
  let pool = pools.get(owner)
  if (!pool) {
    if (binding === 'http') return
    pool = nonresident.get(owner)
    if (!pool) {
      pool = new RuntimePool(0, 0, (owner as Partial<Store>).db)
      nonresident.set(owner, pool)
    }
  }
  config[context] = { pool, scope, binding, thread, retain, acquired }
}
export function httpPool(config?: HostConfiguration) { return config?.[context]?.pool }
/** Read the confirmed lease identity. Only a successful startup replaces the exit attribution. */
export function observeWorkerExit(config: HostConfiguration, thread: string, record?: (instance: string) => void) {
  return config[context]?.observeExit?.(thread, record)
}
export async function finishRuntime(config: HostConfiguration, success: boolean) {
  const host = config[context]
  if (host) {
    const finish = host.finish
    host.finish = undefined
    await finish?.(success)
  }
}
function leaseIdentity(config: HostConfiguration | undefined, binding: string, kind: string, identity: unknown) {
  // AGY stream and ACP are different transports for the same native provider.
  const runtime = config?.agent.runtime ?? kind
  return runtime + ':' + runtimeFingerprint([kind, binding, config?.proxy, config?.runtime.version, config?.agent.reasoning_effort, identity])
}

interface PriorOwner { key: string; token: string; pid: number }
/** A native lease cannot be reclaimed without proof of process termination. */
export class NativeExitUnconfirmed extends Error {
  declare readonly priorOwner?: PriorOwner
  constructor(priorOwner?: PriorOwner, message = '原生进程退出未确认，已暂停该会话的后续操作，请核对执行回执。') {
    super(message)
    if (priorOwner) Object.defineProperty(this, 'priorOwner', { value: priorOwner })
  }
}
function unknownExit(): never { throw new NativeExitUnconfirmed() }
/** Signal 0 is only a liveness probe. PID reuse and access denial are inconclusive. */
export function missingProcess(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
  try { process.kill(pid, 0); return false }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
}
const recoveryPid = (resource: Resident) => 'recoveryPid' in resource ? resource.recoveryPid : resource.child?.pid

async function waitFor(operation: Promise<void>, signal: AbortSignal) {
  signal.throwIfAborted()
  const stop = Promise.withResolvers<never>()
  const abort = () => stop.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try { await Promise.race([operation, stop.promise]) }
  finally { signal.removeEventListener('abort', abort) }
  signal.throwIfAborted()
}

/** Check and claim in the same synchronous turn. Recheck after every wait, including prior shutdown. */
export async function useNativeRuntime<T extends Resident>(config: HostConfiguration | undefined, kind: string, identity: unknown,
  signal: AbortSignal, thread: string | undefined, create: () => T) {
  const host = config?.[context]
  signal.throwIfAborted()
  if (!host || config?.prompt_purpose === 'format_correction') {
    if (thread && config?.prompt_purpose === 'format_correction') throw new Error('格式纠正不能恢复工作会话。')
    const instance = randomUUID(), execution = resourceExecution()
    prepareActor(instance, execution)
    const resource = create()
    try { recordActor({ resource, instance }, execution); admitActor(instance, execution) }
    catch (error) { await resource.close(); throw error }
    return { resource, warm: false, managed: false, confirm: (_thread: string) => {}, release: async (_thread?: string) => {
      await resource.close()
      await settleActor(instance).catch(unknownExit)
    } }
  }
  // An AGY setup retry can already have a session ID before a durable receipt exists.
  if (host.thread && thread !== host.thread) throw new Error('原生运行时请求的会话与宿主绑定不匹配。')
  host.thread = thread
  const key = leaseIdentity(config, host.binding, kind, identity)
  for (;;) {
    const waiting = host.pool.retiring(host.scope, thread, key)
    if (!waiting) break
    await excludeWait(config, () => waitFor(waiting, signal))
  }
  const lease = host.pool.acquire(host.scope, key, host.thread, create)
  host.observeExit = lease.observeExit
  host.acquired?.()
  const writer = resourceExecution()
  // Keep a writable container execution associated with a single lease; its launcher
  // alone cannot attest that the project bind is idle after the turn.
  const environment = writer?.store.get<{ environment?: string }>('resource-lease:' + writer.id)?.environment
  const managed = host.retain && host.pool.enabled && (!environment || environment === 'local')
  return { resource: lease.resource, warm: lease.warm, managed, confirm: lease.confirm, async release(thread?: string) {
    if (!thread || !managed) return lease.release()
    // Wait for output validation and the host's generation-checked durable session commit.
    let unexpected = false
    const detach = lease.resource.onIdle?.(() => { unexpected = true })
    host.finish = success => {
      detach?.()
      return lease.release(success && !unexpected ? thread : undefined)
    }
  } }
}

/** Leases and retires reusable native runtime transports. */
export class RuntimePool {
  private readonly idle = new Map<string, Entry>()
  private readonly active = new Map<string, Entry>()
  private readonly closing = new Set<Promise<void>>()
  // Ownership survives detachment from LRU, invalidation, and disabling residency.
  // A failed shutdown retains only lease identity and uncertainty, never process diagnostics.
  private readonly owners = new Map<string, Entry | { scope: string; uncertain: true; token: string; instance: string; pid?: number }>()
  private readonly turns = new Map<string, { completion: Promise<void>; input?: string }>()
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
  private readonly transports = new Map<string, TransportEntry>()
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
      entry.idleSince = Date.now()
      this.armTransport(key, entry)
      const idle = [...this.transports].filter(([, item]) => !item.users)
      for (const [oldest] of idle.slice(0, Math.max(0, idle.length - this.limit))) this.closeTransport(oldest)
    } }
  }
  constructor(private ttl: number, private limit: number, private readonly db?: Store['db']) {}
  /** Resolve bindings only after the preceding turn committed. A waiter must not overwrite its generation. */
  async turn<T>(scope: string, input: string | undefined, signal: AbortSignal, run: () => Promise<T>) {
    signal.throwIfAborted()
    for (;;) {
      const prior = this.turns.get(scope)
      if (!prior) break
      await waitFor(prior.completion, signal)
      if (input && prior.input === input) throw new Error('该执行回合已在处理中，未重复提交。')
    }
    if (this.stopped) throw new Error('当前运行时会话已关闭，未重复提交。')
    const done = Promise.withResolvers<void>()
    this.turns.set(scope, { input, completion: done.promise })
    try { return await run() }
    finally { this.turns.delete(scope); done.resolve() }
  }
  /** A policy edit changes idle deadlines measured from release, never a running lease. */
  configure({ idle_seconds, idle_limit }: Pick<RuntimeResidency, 'idle_seconds' | 'idle_limit'>) {
    validatePolicy(idle_seconds, idle_limit)
    this.ttl = idle_seconds * 1000
    this.limit = idle_limit
    for (const entry of this.idle.values()) this.armResident(entry)
    while (this.idle.size > this.limit) void this.dispose(this.idle.values().next().value!)
    for (const [key, entry] of this.transports) if (!entry.users) this.armTransport(key, entry)
    const idle = [...this.transports].filter(([, entry]) => !entry.users)
    for (const [key] of idle.slice(0, Math.max(0, idle.length - this.limit))) this.closeTransport(key)
  }
  private armTransport(key: string, entry: TransportEntry) {
    clearTimeout(entry.timer)
    const delay = this.ttl - (Date.now() - entry.idleSince!)
    if (!this.enabled || delay <= 0) return this.closeTransport(key)
    entry.timer = setTimeout(() => this.closeTransport(key), delay).unref()
  }
  private armResident(entry: Entry) {
    clearTimeout(entry.timer)
    const delay = this.ttl - (Date.now() - entry.idleSince!)
    if (!this.enabled || delay <= 0) return void this.dispose(entry)
    entry.timer = setTimeout(() => {
      if (this.idle.get(entry.scope) === entry) void this.dispose(entry)
    }, delay).unref()
  }
  resident(scope: string, thread: string) {
    const entry = this.idle.get(scope)
    return !!(entry && entry.thread === thread && entry.resource.healthy() && this.enabled)
  }
  instanceState(scope: string, thread: string, instance: string): 'resident' | 'active' | 'unknown' {
    const entry = this.active.get(scope) ?? this.idle.get(scope)
    if (!entry?.ownership || entry.thread !== thread || entry.instance !== instance) return 'unknown'
    if (entry.operation || this.turns.has(scope)) return 'active'
    return this.enabled && entry.resource.healthy() ? 'resident' : 'unknown'
  }
  get enabled() { return !this.stopped && this.ttl > 0 && this.limit > 0 }
  private hits = 0
  private starts = 0
  get usage() { return { reused: this.hits, started: this.starts } }
  get counts() { return { active: this.active.size, idle: this.idle.size } }
  recordWorker(store: Store, id: string, pid: number) {
    for (const entry of this.active.values()) {
      const child = entry.resource.child
      if (!entry.identity.startsWith('dsh:') || !(child instanceof ChildProcess) ||
        child.pid !== pid || !child.connected || child.exitCode !== null || child.signalCode !== null) continue
      recordActor(entry, { store, id })
      return true
    }
    return false
  }
  private detach(entry: Entry) {
    clearTimeout(entry.timer)
    entry.detach?.()
    entry.detach = undefined
    if (this.idle.get(entry.scope) === entry) this.idle.delete(entry.scope)
    if (!this.idle.size) { clearInterval(this.pressureTimer); this.pressureTimer = undefined }
  }
  private ownerKey(identity: string, thread: string) {
    const provider = identity.includes(':') ? identity.split(':', 1)[0]! : 'native'
    return nativeOwnerKey(provider, thread)
  }
  /** A failed close cannot identify a different lease now occupying the same thread. */
  private uncertainOwner(key: string): PriorOwner | undefined {
    const owner = this.owners.get(key)
    if (!owner || !('uncertain' in owner)) return
    const { token, instance, pid } = owner
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return
    try {
      const row = this.db?.prepare('SELECT value FROM kv WHERE key=?').get(key)
      const saved = row && JSON.parse(String(row.value))
      if (saved?.token === token && saved.instance === instance && saved.pid === pid) return { key, token, pid }
    } catch { /* Keep an unreadable owner blocked without attributing the refusal. */ }
  }
  hasNativeOwner(runtime: string, thread: string): boolean {
    const key = this.ownerKey(runtime + ':', thread), owner = this.owners.get(key)
    if (!owner || !('uncertain' in owner)) return !!owner
    // This liveness probe can release a resource conflict, never the thread itself.
    // reserve() and exitPending() continue to consult the original ownership record.
    const prior = this.uncertainOwner(key)
    return !prior || !missingProcess(prior.pid)
  }
  exitPending(runtime: string, thread: string) {
    const key = this.ownerKey(runtime + ':', thread)
    const owner = this.owners.get(key)
    if (owner) return 'uncertain' in owner || !!owner.closing
    return !!this.db?.prepare('SELECT 1 FROM kv WHERE key=?').get(key)
  }
  /** A crash may leave a child alive after the host's lease is gone. Only a confirmed missing
   * PID permits reclaiming that row. A reused PID, lack of permission or missing PID fails closed. */
  private reserve(identity: string, thread: string, instance: string, started?: { pid?: number }) {
    const key = this.ownerKey(identity, thread), token = randomUUID()
    const pid = started?.pid
    // confirm() can also discover a conflict after spawn, even without a recorded PID.
    if (this.owners.has(key)) throw new NativeExitUnconfirmed(started ? undefined : this.uncertainOwner(key))
    if (this.db) {
      const runtime = identity.includes(':') ? identity.split(':', 1)[0]! : 'native'
      if (this.db.prepare('SELECT 1 FROM kv WHERE key=?').get(childThreadKey(runtime, thread))) unknownExit()
      const previous = this.db.prepare('SELECT value FROM kv WHERE key=?').get(key)
      if (previous) {
        const prior = JSON.parse(String(previous.value)), priorPid = prior?.pid
        if (!Number.isSafeInteger(priorPid) || priorPid <= 0 || priorPid > 0x7fffffff) unknownExit()
        if (!missingProcess(priorPid)) {
          if (!started && typeof prior.token === 'string' && prior.token.trim())
            throw new NativeExitUnconfirmed({ key, token: prior.token, pid: priorPid })
          unknownExit()
        }
        this.db.prepare('DELETE FROM kv WHERE key=? AND value=?').run(key, String(previous.value))
      }
      const result = this.db.prepare('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING')
        .run(key, JSON.stringify({ token, instance, pid }))
      if (!result.changes) unknownExit()
    }
    return { key, token, pid }
  }
  private unreserve({ key, token }: NonNullable<Entry['ownership']>) {
    this.db?.prepare("DELETE FROM kv WHERE key=? AND value ->> '$.token'=?").run(key, token)
    this.owners.delete(key)
  }
  private dispose(entry: Entry) {
    if (entry.closing) return entry.closing
    this.detach(entry)
    const ownership = entry.ownership
    const closing = entry.closing = (async () => {
      try {
        await entry.resource.close()
        await settleActor(entry.instance)
        if (ownership) this.unreserve(ownership)
      } catch { unknownExit() }
      const child = entry.resource.child
      if (entry.releasedWorker && child instanceof ChildProcess && child.pid &&
          (child.exitCode != null || child.signalCode != null)) {
        // Release and cleanup already succeeded. Never turn an audit failure into a stuck lock.
        try { entry.releasedWorker(entry.instance) }
        catch { console.warn('Could not record the confirmed native worker exit.') }
      }
    })()
    this.closing.add(closing)
    void closing.then(() => this.closing.delete(closing), () => {
      this.closing.delete(closing)
      if (ownership) this.owners.set(ownership.key, { scope: entry.scope, uncertain: true,
        token: ownership.token, instance: entry.instance, pid: ownership.pid })
      console.warn('Runtime cleanup failed. Check owned child processes.')
    })
    return closing
  }
  retiring(scope: string, thread: string | undefined, identity: string) {
    if (this.stopped) throw new Error('当前运行时会话已关闭，未重复提交。')
    const busy = this.active.get(scope)
    if (busy) return busy.operation!.promise
    if (!thread) return
    const key = this.ownerKey(identity, thread), owner = this.owners.get(key)
    if (!owner) return
    const refused = (): never => { throw new NativeExitUnconfirmed(this.uncertainOwner(key)) }
    if ('uncertain' in owner) return refused()
    if (owner.operation) return owner.operation.promise
    if (owner.closing) return owner.closing.catch(refused)
    if (owner.scope !== scope || owner.identity !== identity || !this.enabled || !owner.resource.healthy())
      return this.dispose(owner).catch(refused)
  }
  /** Check and detach synchronously so a stale request cannot close a replacement or a busy lease. */
  async releaseResident(scope: string, thread: string, instance: string): Promise<boolean> {
    const entry = this.idle.get(scope)
    if (!entry || this.instanceState(scope, thread, instance) !== 'resident') return false
    await this.dispose(entry).catch(unknownExit)
    return true
  }
  /** Explicit release is scoped to one idle resident. Never terminate an active operation. */
  async release(scope: string) {
    if (this.active.has(scope)) throw new Error('当前运行时仍有活动轮次，未强制释放。')
    const resident = this.idle.get(scope)
    if (resident) await this.dispose(resident).catch(unknownExit)
    for (const owner of this.owners.values()) if (owner.scope === scope) {
      if ('uncertain' in owner) unknownExit()
      if (owner.closing) await owner.closing.catch(unknownExit)
    }
  }
  invalidate(prefix?: string, keepWorkers = false) {
    if (!prefix) for (const key of this.transports.keys()) this.closeTransport(key)
    const matches = (entry: Entry) => !prefix || entry.scope === prefix ||
      entry.scope.startsWith(prefix + ':') && !(keepWorkers && entry.scope.startsWith(prefix + ':worker:'))
    for (const entry of this.active.values()) if (matches(entry)) entry.retired = true
    for (const entry of this.idle.values()) if (matches(entry)) void this.dispose(entry)
  }
  async close() {
    this.stopped = true
    this.invalidate()
    await Promise.allSettled(this.closing)
  }
  acquire<T extends Resident>(scope: string, identity: string, thread: string | undefined, create: () => T) {
    const execution = resourceExecution()
    if (this.stopped || this.active.has(scope)) throw new Error('当前运行时会话已关闭或仍有活动轮次，未重复提交。')
    const prior = this.idle.get(scope)
    const warm = !!(this.enabled && prior && thread && prior.thread === thread && prior.identity === identity && prior.resource.healthy())
    if (prior && warm) this.detach(prior)
    if (prior && !warm) void this.dispose(prior)
    let entry: Entry
    if (warm) entry = prior!
    else {
      // Some CLIs load the requested session during spawn. Reserve before even calling create.
      const instance = randomUUID(), ownership = thread ? this.reserve(identity, thread, instance) : undefined
      try {
        prepareActor(instance, execution)
        entry = { scope, identity, thread: thread ?? '', ownership, instance, resource: create() }
      }
      catch (error) { if (ownership) this.unreserve(ownership); throw error }
      if (ownership) {
        this.owners.set(ownership.key, entry)
        const { key, token } = ownership
        try {
          const pid = recoveryPid(entry.resource)
          if (this.db && !this.db.prepare("UPDATE kv SET value=? WHERE key=? AND value ->> '$.token'=?")
            .run(JSON.stringify({ token, instance, pid }), key, token).changes) unknownExit()
          ownership.pid = pid
        } catch (error) { void this.dispose(entry); throw error }
      }
    }
    try {
      if (warm) prepareActor(entry.instance, execution)
      recordActor(entry, execution)
      admitActor(entry.instance, execution)
    }
    catch (error) { void this.dispose(entry); throw error }
    entry.operation = Promise.withResolvers<void>()
    this.active.set(scope, entry)
    if (warm) this.hits++
    else this.starts++
    let released = false
    const confirm = (id: string) => {
      if (released || !id?.trim() || entry.thread && id !== entry.thread) throw new Error('原生会话编号不匹配。')
      // Resumption reserves the thread before spawning Conda. Its runner can only report
      // the inner PID later, so bind it to the exact same lease at thread confirmation.
      const inner = !warm ? entry.resource.wrappedRecoveryPid?.() : undefined
      if (entry.ownership) {
        if (inner && this.db) {
          const { key, token } = entry.ownership
          if (!this.db.prepare("UPDATE kv SET value=? WHERE key=? AND value ->> '$.token'=?")
            .run(JSON.stringify({ token, instance: entry.instance, pid: inner }), key, token).changes) unknownExit()
          entry.ownership.pid = inner
        }
        recordActor(entry, execution)
        return
      }
      entry.ownership = this.reserve(identity, id, entry.instance, { pid: inner ?? recoveryPid(entry.resource) })
      this.owners.set(entry.ownership.key, entry)
      entry.thread = id
      recordActor(entry, execution)
    }
    const observeExit = (id: string, record?: (instance: string) => void) => {
      if (released || !entry.ownership || entry.thread !== id) return
      if (record) entry.releasedWorker = record
      return { process_instance: entry.instance, resident: warm }
    }
    return { resource: entry.resource as T, warm, confirm, observeExit, release: async (confirmed?: string) => {
      if (released) return
      if (confirmed && !entry.thread) {
        try { confirm(confirmed) }
        catch (error) {
          released = true
          this.active.delete(scope)
          entry.operation!.resolve()
          entry.operation = undefined
          await this.dispose(entry)
          throw error
        }
      }
      released = true
      this.active.delete(scope)
      entry.operation!.resolve()
      entry.operation = undefined
      if (!confirmed || entry.thread !== confirmed || entry.retired || !this.enabled || !entry.resource.healthy())
        return this.dispose(entry)
      const retire = () => { if (this.idle.get(scope) === entry) void this.dispose(entry) }
      this.idle.set(scope, entry)
      this.watchPressure()
      entry.idleSince = Date.now()
      entry.detach = entry.resource.onIdle?.(retire)
      this.armResident(entry)
      while (this.idle.size > this.limit) void this.dispose(this.idle.values().next().value!)
    } }
  }
}
