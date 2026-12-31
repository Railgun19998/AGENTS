/** The Store is the arbitration boundary. No SQLite transaction is kept across a promise. */
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import type { Store } from '../app/store.ts'
import { exitHoldKey, retiredExitHold, type ExitHold } from '../executor/exit-holds.ts'
import { attachResourceWorker, probeResourceEnvironment, resourceResidual, reviewResourceExit } from '../executor/resource-exit.ts'
import { clearResourceExecution, resourceHost } from '../executor/resource-actors.ts'
import type { ToolWriter } from '../executor/resource-evidence.ts'
import { FileWriteCoordinator, fileConflict, matchProjectClaims, projectFileScope, type FileClaim } from './file-handoff.ts'
import { fileObjectId, isWithin, normalizeFilePath } from './file-storage.ts'
import { exclusiveConflict, exclusiveLabel } from './resource-key.ts'
import { ClusterError } from './model.ts'
import type { ResourceRow } from './resource-model.ts'

export interface ResourceRequest {
  key: string
  owner: string
  projectId?: string
  taskId?: string
  ticketId?: string
  assignmentId?: string
  conversationId?: string
  messageId?: string
  turnId?: string
  agent?: string
  authorization: string
  root: string
  claims: FileClaim[]
  resources: string[]
  reason: string
  environment?: string
  mode: 'host' | 'native' | 'worker'
}
export interface ResourceLease extends ResourceRequest {
  id: string
  /** Minted at queue admission. Older rows only have a lease ID. */
  requestId?: string
  reservation?: { host: string; pid: number; id: string }
  host: string
  hostPid: number
  rootIdentity: string
  state: 'active' | 'uncertain' | 'released'
  since: number
  pendingTools: string[]
  toolWriters?: ToolWriter[]
  /** Lifetime evidence only. Do not rewrite the tool's outcome or pending audit. */
  recoveredTools?: { callId: string; result: 'unknown'; at: number }[]
  last?: string
  checked?: number
}
type Wait = { request: ResourceRequest; id: string; since: number; valid: () => boolean; cancel?: () => void; blockers: string[]; rootIdentity: string }
type Blocker = { id: string; key: string; owner?: string; projectId?: string; requestId?: string }
const node = (b: Pick<Blocker, 'id' | 'requestId'>) => 'request:' + (b.requestId ?? b.id)
const unbound = (key: string) => 'future:' + key
const prefix = 'resource-lease:'
const shared = new WeakMap<Store, ResourceCoordinator>()
export function resourcesFor(store: Store) {
  let value = shared.get(store)
  if (!value) shared.set(store, value = new ResourceCoordinator(store))
  return value
}
const conflict = (a: ResourceRequest, b: Pick<ResourceRequest, 'claims' | 'resources'>) =>
  exclusiveConflict(a.resources, b.resources) || fileConflict(a.claims, b.claims)
const stale = () => new ClusterError(409, 'resource_stale', '资源申请、工作目录或授权已变化，未启动原申请。')
const forbidden = () => new ClusterError(404, 'resource_missing', '未找到可操作的资源申请。')
const legacyRef = (key: string) => 'history-' + createHash('sha256').update(key).digest('hex')
/** Only project-relative aliases may leave the host, including on stale or broken mappings. */
function displayResources(root: string | undefined, claims: FileClaim[], resources: string[]): ResourceRow['resources'] {
  const result: ResourceRow['resources'] = claims.map(c => {
    const mode = c.write ? 'write' : 'stable'
    try {
      if (root && isAbsolute(root) && isAbsolute(c.path) && isWithin(root, c.path)) {
        const path = relative(root, c.path)
        if (!path) return { kind: 'directory', name: '.', mode }
        const name = normalizeFilePath(path)
        if (projectFileScope(root, name) === c.path) {
          const existing = lstatSync(c.path, { throwIfNoEntry: false })
          return { kind: !existing ? 'scope' : existing.isDirectory() ? 'directory' : 'file', name, mode }
        }
      }
    } catch { /* A missing workspace is not evidence that a claim has been released. */ }
    return { kind: 'scope', name: '原路径待核实', mode }
  })
  for (const name of resources) result.push({ kind: 'exclusive', name: exclusiveLabel(name), mode: 'exclusive' })
  return result
}
function checkRoot(r: ResourceRequest) {
  if (!matchProjectClaims(r.root, r.claims)) throw stale()
  return fileObjectId(r.root)
}
export function resourceClaims(root: string, writes: string[], stable: string[] = []) {
  const claims: FileClaim[] = [...new Set(writes.map(path => projectFileScope(root, path)))].map(path => ({ path, write: true }))
  for (const path of new Set(stable.map(p => projectFileScope(root, p))))
    if (!claims.some(c => c.write && isWithin(c.path, path))) claims.push({ path, write: false, stable: true })
  return claims
}

/** Arbitrate one Store's file ranges and exclusive resources, including recovery of previous host generations. */
export class ResourceCoordinator {
  readonly host: string
  /** Legacy in-process file claims are part of the same conflict decision. */
  readonly files = new FileWriteCoordinator()
  private readonly held = new Map<string, ResourceLease>()
  private readonly reviewed = new Map<string, ResourceLease>()
  private readonly waits = new Map<string, Wait>()
  private readonly subscribers = new Set<() => void>()
  private readonly dependencies = new Set<{ source: string; target: string }>()
  private readonly backoff = new Map<string, number>()
  private scheduled = false
  private timer?: NodeJS.Timeout
  private readonly pendingPublications
  constructor(private readonly store: Store) {
    this.host = resourceHost(store)
    this.pendingPublications = store.db.prepare("SELECT key, value FROM kv WHERE key GLOB 'workspace-write:*' AND value ->> '$.state'='pending'")
    for (const row of store.db.prepare("SELECT value FROM kv WHERE key GLOB 'resource-lease:*' AND json_extract(value,'$.state') IS NOT 'released'").all()) {
      const lease = JSON.parse(String(row.value)) as ResourceLease
      if (!lease.id || !Array.isArray(lease.resources) || !Array.isArray(lease.claims)) throw stale()
      this.held.set(lease.id, { ...lease, state: 'uncertain' })
    }
    store.closing.addEventListener('abort', () => { clearTimeout(this.timer); this.timer = undefined }, { once: true })
    this.schedule()
  }
  subscribe(wake: () => void) {
    this.subscribers.add(wake)
    return () => { this.subscribers.delete(wake) }
  }
  private notify() {
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => {
      this.scheduled = false
      if (!this.store.db.isOpen) return
      clearResourceExecution(() => { for (const wake of [...this.subscribers]) wake() })
    })
  }
  private schedule() {
    // A dormant lease also fences an old binary. Keep checking even after the last
    // waiter cancels. Historical holds remain read-only and are probed on demand.
    if (this.store.closing.aborted) return
    if (![...this.held.values()].some(l => l.state === 'uncertain') && !(this.waits.size && this.store.keys(exitHoldKey).length)) {
      clearTimeout(this.timer)
      this.timer = undefined
      return
    }
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (!this.store.db.isOpen) return
      this.probe()
      if (this.waits.size) this.notify()
      this.schedule()
    }, 2000)
    this.timer.unref()
  }
  /** Called after legacy ownership recovery, before Effects.start(). */
  probe(force = false) {
    // A rolled-back outer business transaction must not unlock the in-memory view.
    if (this.store.db.isTransaction) return
    for (const lease of this.held.values()) {
      if (lease.state !== 'uncertain') continue
      const elapsed = Date.now() - (lease.checked ?? 0)
      if (!force && elapsed >= 0 && elapsed < (this.backoff.get(lease.id) ?? 0)) continue
      try { this.recheck(lease) }
      catch {
        // A failed terminal commit must neither free the range nor cause a busy
        // wake → retry → failure loop. Other leases can still be reviewed.
        this.backoff.set(lease.id, 30000)
        this.held.set(lease.id, { ...lease, checked: Date.now(), last: '复核结果未能持久化，继续保护。' })
      }
    }
  }
  private recheck(lease: ResourceLease) {
    const result = reviewResourceExit(this.store, lease)
    if (result.exited) return this.end(lease, 'released', result.reason)
    if (lease.environment === 'docker') void probeResourceEnvironment(this.store, lease).then(changed => {
      if (changed && this.store.db.isOpen) { this.probe(true); this.notify() }
    })
    this.backoff.set(lease.id, Math.min(30000, (this.backoff.get(lease.id) ?? 500) * 2))
    this.save({ ...lease, checked: Date.now(), last: result.reason })
    return false
  }
  review(id: string, owner: string) {
    if (id.startsWith('history-')) {
      const key = this.store.keys(exitHoldKey).find(key => legacyRef(key) === id)
      const row = key && this.history(key, owner)
      if (!row) throw forbidden()
      if (row.released) this.notify()
      return
    }
    const lease = this.held.get(id)
    if (!lease || lease.owner !== owner || lease.state !== 'uncertain') throw forbidden()
    this.recheck(lease)
    this.notify()
  }
  private save(lease: ResourceLease) {
    if (this.store.db.isTransaction) throw stale()
    this.store.set(prefix + lease.id, lease)
    if (lease.state === 'released') this.held.delete(lease.id)
    else this.held.set(lease.id, lease)
  }
  private end(lease: ResourceLease, state: 'released' | 'uncertain', last: string) {
    const ended = { ...lease, state, last, checked: Date.now() }
    if (state === 'released' && lease.pendingTools?.length) {
      ended.recoveredTools = lease.pendingTools.map(callId => ({ callId, result: 'unknown', at: ended.checked }))
    }
    try { this.save(ended) }
    catch (error) {
      this.held.set(lease.id, { ...lease, state: 'uncertain', last: '占用终态未能持久化，继续保护。' })
      throw error
    } finally { this.notify(); this.schedule() }
    if (state === 'released') {
      this.backoff.delete(lease.id)
      this.removeBlocker(node(lease))
      if (lease.state === 'uncertain') {
        this.reviewed.set(lease.id, ended)
        if (this.reviewed.size > 32) this.reviewed.delete(this.reviewed.keys().next().value!)
      }
    }
    return state === 'released'
  }
  finish(lease: ResourceLease, uncertain = false) {
    const current = this.held.get(lease.id)
    if (!current || lease.host !== this.host || current.host !== this.host || current.state !== 'active') return false
    const residual = resourceResidual(this.store, lease.id)
    return this.end(current, uncertain || current.pendingTools.length || residual ? 'uncertain' : 'released',
      residual || (uncertain || current.pendingTools.length ? '执行退出或工具终态待核实。' : '执行已结束，资源已释放。'))
  }
  assert(lease: ResourceLease) {
    const current = this.held.get(lease.id)
    if (!current || lease.host !== this.host || current.host !== this.host || current.state !== 'active' || checkRoot(current) !== current.rootIdentity) throw stale()
    return current
  }
  /** Verification pins the transfer, then the verification window audits subsequent changes. */
  handedOff(lease: ResourceLease) {
    const current = this.assert(lease)
    if (!current.claims.some(c => c.stable)) return
    this.save({ ...current, claims: current.claims.filter(c => c.write) })
    this.notify()
  }
  /** Retarget only an as-yet uncreated scratch leaf after an exclusive mkdir collision. */
  replaceScratch(lease: ResourceLease, prior: string, next: string) {
    const current = this.assert(lease)
    const scratch = /^\.agents-verify\/[a-zA-Z0-9_-]+$/
    if (!current.assignmentId || !scratch.test(prior) || !scratch.test(next) || current.pendingTools.length) throw stale()
    const original = projectFileScope(current.root, prior)
    const replacement = projectFileScope(current.root, next)
    if (!current.claims.some(c => c.write && c.path === original) || lstatSync(replacement, { throwIfNoEntry: false })) throw stale()
    const claims = current.claims.map(c => c.path === original ? { path: replacement, write: true } : c)
    const extra = { ...current, claims: [{ path: replacement, write: true }], resources: [] }
    if (this.blockers(extra).some(b => b.id !== current.id)) throw stale()
    this.save({ ...current, claims })
    lease.claims = claims
    this.notify()
  }
  tool(lease: ResourceLease, callId: string, start: boolean, pid?: number, kind?: ToolWriter['kind']) {
    const current = start ? this.assert(lease) : this.held.get(lease.id)
    if (!current || lease.host !== this.host || current.host !== this.host || !callId || current.pendingTools.includes(callId) === start) throw stale()
    if (start && pid) attachResourceWorker(this.store, lease.id, pid)
    const toolWriters = (current.toolWriters ?? []).filter(entry => entry.callId !== callId)
    if (start && kind) toolWriters.push({ callId, kind, id: current.id, host: current.host,
      pid: pid ?? process.pid, actor: pid ? 'worker' : 'host', since: Date.now() })
    this.save({ ...current, toolWriters, pendingTools: start ? [...current.pendingTools, callId] : current.pendingTools.filter(id => id !== callId) })
  }
  protects(path: string) {
    if (this.publicationHolds().some(row => !row.claims || fileConflict([{ path, write: false, stable: true }], row.claims))) return true
    return this.files.conflict([{ path, write: false, stable: true }]) || [...this.held.values()].some(l => fileConflict(l.claims, [{ path, write: false, stable: true }]) &&
      (l.state === 'active' || !reviewResourceExit(this.store, l).exited))
  }
  private legacy(request: ResourceRequest, keys: string[]): Blocker[] {
    const result: Blocker[] = []
    for (const key of keys) {
      const hold = this.store.get<ExitHold>(key)!, id = key.slice(exitHoldKey.length)
      if (!conflict(request, { claims: hold.paths.map(path => ({ path, write: true })), resources: hold.resources }) ||
          retiredExitHold(this.store, hold, id, request.taskId ?? '')) continue
      const groupId = this.store.tickets.get(hold.ticket)?.cluster?.taskGroupId
      const group = groupId ? this.store.cluster.groups.get(groupId) : undefined
      result.push({ key, id: key, owner: group?.owner, projectId: group?.project_id })
    }
    return result
  }
  private publicationHolds() {
    // One consistent read per synchronous admission decision, including all
    // earlier waiters. Never cache a pending or released publication across turns.
    return this.pendingPublications.all().map(row => {
      const hold = JSON.parse(String(row.value)) as { id: string; claims?: FileClaim[] }
      return { id: hold.id, key: String(row.key), claims: hold.claims }
    })
  }
  private blockers(request: ResourceRequest): Blocker[] {
    const held = [...this.held.values()], legacy = this.store.keys(exitHoldKey)
    const blocks = (r: ResourceRequest, l: ResourceLease) => l.key === r.key || conflict(r, l)
    const publications = this.publicationHolds()
    const result: Blocker[] = [...held.filter(l => blocks(request, l)),
      ...publications.filter(p => !p.claims || fileConflict(request.claims, p.claims))]
    if (this.files.conflict(request.claims)) result.push({ id: 'legacy', key: 'legacy' })
    for (const [key, wait] of this.waits) {
      if (key === request.key) break
      if (!conflict(request, wait.request)) continue
      // Quarantine is not a runnable request. Its direct targets remain protected
      // above. Keep the original queue position, so the old request wins as soon
      // as the missing exit evidence arrives, even under continuous new traffic.
      if (publications.some(p => !p.claims || fileConflict(wait.request.claims, p.claims)) ||
          held.some(l => l.state === 'uncertain' && blocks(wait.request, l)) ||
          legacy.length && this.legacy(wait.request, legacy).length) continue
      result.push({ owner: wait.request.owner, projectId: wait.request.projectId, key, id: wait.id })
    }
    return result.concat(this.legacy(request, legacy))
  }
  private prune(except?: string) {
    for (const [key, w] of this.waits) {
      if (key === except) continue
      try { if (w.valid()) continue } catch { /* A revoked or removed request cannot reserve priority. */ }
      this.forget(key)
    }
  }
  private removeBlocker(id: string) {
    for (const edge of this.dependencies) if (edge.source === id || edge.target === id) this.dependencies.delete(edge)
    for (const wait of this.waits.values()) if (wait.blockers.includes(id))
      wait.blockers = wait.blockers.filter(blocker => blocker !== id)
  }
  forget(key: string) {
    const waiting = this.waits.get(key)
    if (waiting && this.waits.delete(key)) { this.removeBlocker(node(waiting)); this.notify() }
  }
  cancel(id: string, owner: string) {
    const wait = [...this.waits.values()].find(w => w.id === id && w.request.owner === owner)
    if (!wait?.cancel || !wait.valid()) throw forbidden()
    wait.cancel()
    if (this.waits.get(wait.request.key) === wait) this.forget(wait.request.key)
  }
  private endpoint(key: string) {
    const value = this.waits.get(key) ?? [...this.held.values()].find(l => l.key === key && l.state === 'active')
    return value ? node(value) : unbound(key)
  }
  private bind(key: string, id: string) {
    for (const edge of this.dependencies) {
      if (edge.source === unbound(key)) edge.source = id
      if (edge.target === unbound(key)) edge.target = id
    }
  }
  /** Bind each consultation, parent/child or integration edge to one actual
   * admission. Releasing the first of two overlapping links preserves the other. */
  depend(source: string, target: string) {
    const edge = { source: this.endpoint(source), target: this.endpoint(target) }
    this.detect(edge.source, [edge.target])
    this.dependencies.add(edge)
    return () => { this.dependencies.delete(edge) }
  }
  private detect(source: string, targets: string[]) {
    const queue = targets.map(id => [id]), seen = new Set<string>()
    const waiting = new Map([...this.waits.values()].map(w => [node(w), w.blockers]))
    for (const path of queue) {
      const key = path.at(-1)!
      if (key === source) throw new ClusterError(409, 'resource_cycle', '检测到资源与答疑循环等待，已撤回新增请求。依赖链长度 ' + path.length)
      if (seen.has(key)) continue
      seen.add(key)
      for (const edge of this.dependencies) if (edge.source === key) queue.push([...path, edge.target])
      for (const next of waiting.get(key) ?? []) queue.push([...path, next])
    }
  }
  ready(request: ResourceRequest, valid: () => boolean, cancel?: () => void) {
    this.prune()
    this.probe()
    const prior = this.waits.get(request.key)
    const rootIdentity = checkRoot(request)
    if (!valid() || prior && (prior.rootIdentity !== rootIdentity || JSON.stringify(prior.request) !== JSON.stringify(request))) {
      this.forget(request.key)
      throw stale()
    }
    const blockers = this.blockers(request)
    if (!blockers.length) {
      if (prior) prior.blockers = []
      return true
    }
    if (request.turnId && [...this.held.values()].some(lease => lease.state === 'active' && lease.turnId === request.turnId))
      throw new ClusterError(409, 'resource_expansion', '本轮已持有部分资源，不能继续等待。请保存进度并整组申请。')
    const keys = blockers.map(node), id = prior?.id ?? randomUUID(), identity = node({ id })
    this.bind(request.key, identity)
    try { this.detect(identity, keys) }
    catch (error) { this.forget(request.key); this.removeBlocker(identity); throw error }
    this.waits.set(request.key, { request, id, since: prior?.since ?? Date.now(), valid, cancel, blockers: keys, rootIdentity })
    this.schedule()
    return false
  }
  /** Synchronous revalidation and registration. No pending request ever holds a subset. */
  acquire(request: ResourceRequest, valid?: () => boolean) {
    const prior = this.waits.get(request.key)
    this.prune(request.key)
    this.probe()
    const rootIdentity = checkRoot(request)
    if ((valid ?? prior?.valid)?.() === false || prior && (this.waits.get(request.key) !== prior || prior.rootIdentity !== rootIdentity ||
        JSON.stringify(request) !== JSON.stringify(prior.request))) {
      this.forget(request.key)
      throw stale()
    }
    if (this.blockers(request).length)
      throw new ClusterError(409, 'write_conflict', '资源冲突，未取得任何新增占用。')
    const id = randomUUID()
    const lease: ResourceLease = { ...request, rootIdentity, id, requestId: prior?.id ?? randomUUID(),
      reservation: { host: this.host, pid: process.pid, id }, host: this.host, hostPid: process.pid,
      state: 'active', since: Date.now(), pendingTools: [] }
    this.save(lease)
    this.bind(request.key, node(lease))
    this.waits.delete(request.key)
    return lease
  }
  /** Only in-turn tools that currently own nothing may suspend here. */
  wait(request: ResourceRequest, signal: AbortSignal, validate: () => void) {
    return new Promise<ResourceLease>((resolve, reject) => {
      let done = false
      const cleanup = () => { done = true; unsubscribe(); signal.removeEventListener('abort', cancel); this.forget(request.key) }
      const cancel = () => { cleanup(); reject(new ClusterError(409, 'resource_cancelled', '本次资源等待已取消，未写入。')) }
      const retry = () => {
        if (done) return
        try {
          signal.throwIfAborted()
          validate()
          if (!this.ready(request, () => !signal.aborted, cancel)) return
          const lease = this.acquire(request)
          cleanup()
          resolve(lease)
        } catch (e) { cleanup(); reject(e) }
      }
      const unsubscribe = this.subscribe(retry)
      signal.addEventListener('abort', cancel, { once: true })
      retry()
    })
  }
  /** Legacy holds are evaluated against the original task, never the requesting project.
   * Detached holds continue to block but expose no task, file or process identifiers. */
  private history(key: string, owner: string, projectId?: string) {
    const hold = this.store.get<ExitHold>(key)
    if (!hold || hold.detached) return
    const ticket = this.store.tickets.get(hold.ticket), link = ticket?.cluster
    if (!ticket || !link) return
    const group = this.store.cluster.groups.get(link.taskGroupId)
    if (!group || group.owner !== owner || projectId && group.project_id !== projectId) return
    const assignment = key.slice(exitHoldKey.length)
    const attempt = ticket.assignments.find(item => item.id === assignment)
    if (!attempt) return
    const execution = attempt.native?.execution
    const envelope = execution && this.store.cluster.envelopes.get(execution.envelope_id)
    const scope = envelope?.task_group_id === group.id ? envelope : undefined
    const agent = scope?.bindings?.find(b => b.step_id === link.stepId)?.configuration.agent.id ?? link.role
    const released = retiredExitHold(this.store, hold, assignment, '')
    const row: ResourceRow = {
      id: legacyRef(key), project_id: group.project_id, task_id: group.id, ticket_id: ticket.id, agent,
      since: Date.parse(attempt.endedAt ?? attempt.startedAt ?? attempt.createdAt),
      resources: displayResources(scope?.working_directory, hold.paths.map(path => ({ path, write: true })), hold.resources),
      state: released ? 'released' : 'review', can_review: !released,
      reason: released ? '旧资源已释放，未恢复原工作项或重发消息。' : '旧执行尚未确认退出，保留原占用。',
      last_check: released ? '已核实退出，操作结果仍以原回执为准。' : '旧进程、会话或未结操作的退出证据不完整。',
      next_check: released ? '后续派工仍需核对授权' : '冲突申请、手动核查或有等待者时自动复核',
    }
    return { row, released, assignment }
  }
  view(owner: string, projectId?: string, includeHistory = false): ResourceRow[] {
    const rows: ResourceRow[] = []
    const visible = (r: { owner?: string; projectId?: string }) => r.owner === owner && (!projectId || r.projectId === projectId)
    const project = (r: ResourceRequest) => ({
      project_id: r.projectId, task_id: r.taskId, ticket_id: r.ticketId, conversation_id: r.conversationId, agent: r.agent,
      resources: displayResources(r.root, r.claims, r.resources),
    })
    const aliases = new Map<string, string>()
    for (const l of this.held.values()) if (visible(l)) {
      const review = l.state === 'uncertain'
      rows.push({ ...project(l), id: l.id, since: l.since, state: review ? 'review' : 'active',
        reason: review ? '退出证据不足，继续保护。' : l.reason, last_check: l.last,
        next_check: review ? '退出通知、冲突申请或有等待者时自动复核' : '工具终态及执行结束后复核', can_review: review })
    }
    const releases: ResourceRow[] = []
    if (includeHistory) for (const l of this.reviewed.values()) if (visible(l))
      releases.push({ ...project(l), id: l.id, since: l.checked ?? l.since, state: 'released',
        reason: '退出已复核，资源已释放。原工作项状态及授权保持不变。', last_check: l.last })
    for (const key of this.store.keys(exitHoldKey)) {
      const prior = this.history(key, owner, projectId)
      if (!prior) continue
      const { row, assignment, released } = prior
      const match = [...this.held.values(), ...this.reviewed.values()].find(l => visible(l) &&
        l.assignmentId === assignment && l.ticketId === row.ticket_id)
      const current = match && rows.find(item => item.id === match.id)
      if (current) {
        aliases.set(key, current.id)
        for (const claim of row.resources) if (!current.resources.some(r => r.name === claim.name && r.mode === claim.mode))
          current.resources.push(claim)
      } else if (!released) {
        aliases.set(key, row.id)
        rows.push(row)
      } else if (includeHistory && !match) releases.push(row)
    }
    for (const w of this.waits.values()) if (visible(w.request)) {
      try { if (!w.valid()) continue } catch { continue }
      const blockers = this.blockers(w.request)
      rows.push({ ...project(w.request), id: w.id, since: w.since, state: 'waiting',
        blockers: [...new Set(blockers.filter(visible).flatMap(b => b.key.startsWith(exitHoldKey) ? aliases.get(b.key) ?? [] : b.id))],
        can_cancel: !!w.cancel,
        reason: blockers.some(b => !visible(b)) ? '其他任务占用' : blockers.some(b => b.key.startsWith(exitHoldKey)) ?
          '旧执行尚未确认退出。' : blockers.length ? '资源重叠，等待在先申请。' : '资源已就绪，等待调度额度。',
        next_check: '资源释放、取消或复核时自动唤醒' })
    }
    return rows.concat(releases.sort((a, b) => b.since - a.since).slice(0, 12))
  }
}
