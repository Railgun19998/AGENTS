/** Bind a tool channel to one execution, never to a provider thread shared across turns. */
import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { basename, dirname, relative } from 'node:path'
import type { Store } from '../app/store.ts'
import { verifierScratch, type ResourceToolEvent } from '../executor/adapters/resource-tools.ts'
import { resourceResidual } from '../executor/resource-exit.ts'
import { TaskDelivery } from './delivery.ts'
import { fileConflict, pathsOverlap, projectFileScope, storedPath } from './file-handoff.ts'
import { canonical, isWithin } from './file-storage.ts'
import { checkedDirectory } from './workspace-files.ts'
import { loadWorkspace, type Workspace } from './workspace-store.ts'
import { ClusterError } from './model.ts'
import { resourceClaims, resourcesFor, type ResourceLease, type ResourceRequest } from './resource-coordinator.ts'

/** A chat edit has a lease as its owner. No synthetic worker ticket or acceptance receipt. */
export function suspendDeliveries(store: Store, lease: ResourceLease) {
  const delivery = new TaskDelivery(store, () => new Date().toISOString())
  const finishes: (() => void)[] = []
  for (const group of store.cluster.groups.list()) {
    const envelope = group.envelope_id && store.cluster.envelopes.get(group.envelope_id)
    if (!envelope || !store.cluster.deliveries.get(group.id)?.artifacts.some(a => a.file)) continue
    const root = storedPath(envelope.working_directory)
    const paths = lease.claims.filter(c => c.write && pathsOverlap(root, c.path))
      .map(c => isWithin(c.path, root) ? '.' : relative(root, c.path).replaceAll('\\', '/'))
    if (paths.length) finishes.push(delivery.beginWrite(group.id, paths, { resource_id: lease.id }))
  }
  return () => { for (const finish of finishes) finish() }
}

type Call = { lease: ResourceLease; identity: string; paths: string[]; finish?: () => void }
type ScratchGrant = { taskId: string; ticketId: string; assignmentId: string; path: string }

/** A supplemental verifier borrows a sealed, unchanged tree. Only its new
 * scratch leaf belongs to the current assignment. Never transfer the old key. */
function borrowedScratch(store: Store, work: Workspace, path: string) {
  if (!work.taskId || !work.attempt?.settled || work.refs.length !== 1 || !work.refs[0]?.startsWith('verification:') ||
      verifierScratch([path]) !== path) return false
  const assignmentId = work.refs[0].slice('verification:'.length)
  const grant = store.get<ScratchGrant>('verify-scratch:' + assignmentId)
  if (!assignmentId || assignmentId === work.key || grant?.path !== path ||
      grant.taskId !== work.taskId || grant.assignmentId !== assignmentId) return false
  const ticket = store.tickets.get(grant.ticketId)
  const round = ticket?.cluster?.supplement?.round, attempt = ticket?.assignments.at(-1)
  return !ticket?.ended && ticket?.cluster?.taskGroupId === work.taskId &&
    round?.ticket_id === work.attempt.ticketId && round.assignment_id === work.key &&
    attempt?.id === assignmentId && attempt.native?.workspace?.id === work.id &&
    ['starting', 'running'].includes(attempt.native.state)
}
/** Check the host's own allocation, never a worker's claim that it is isolated. */
export function toolWorkspace(store: Store, owner: string, projectId: string | undefined, directory: string,
  readOnly = false, scratch?: string) {
  const work = loadWorkspace(store, basename(dirname(directory)))
  const borrowed = work.state === 'delivered' && !work.writes.length && work.sealed && work.sealed === work.copySeal &&
    (readOnly || scratch && borrowedScratch(store, work, scratch))
  if (!projectId || work.owner !== owner || work.projectId !== projectId || canonical(work.directory) !== canonical(directory) ||
      !work.directoryId || !work.parentId || work.state !== 'running' && !borrowed)
    throw new Error('独立工作区的授权或目录已失效。')
  checkedDirectory(dirname(work.directory), work.parentId)
  checkedDirectory(work.directory, work.directoryId)
  return work
}
/** Bind tool admission, write checks and terminal receipts to one authorized turn and its exact call IDs. */
export class ResourceChannel {
  private readonly calls = new Map<string, Call>()
  private readonly issued = new Set<string>()
  private readonly generation = randomUUID()
  private readonly stop = new AbortController()
  private readonly signal: AbortSignal
  private readonly multiplePaths: boolean
  private readonly scratch?: { path: string; parentId: string; id: string }
  private unknown = false
  constructor(private readonly store: Store, private readonly base: ResourceRequest, signal: AbortSignal,
    private readonly authorize: () => void, private readonly parent?: ResourceLease,
    private readonly allowed: () => string[] = () => ['.'], private readonly direct = false) {
    this.signal = AbortSignal.any([signal, this.stop.signal])
    const paths = allowed()
    this.multiplePaths = paths.length > 1
    const path = this.scratchGrant(paths)
    if (path) {
      const directory = projectFileScope(base.root, path)
      this.scratch = { path, parentId: checkedDirectory(dirname(directory)), id: checkedDirectory(directory) }
    }
  }
  private scratchGrant(allowed: string[]) {
    const { assignmentId, taskId, ticketId, root } = this.base
    if (!assignmentId || !taskId || !ticketId || !this.parent) return
    const path = verifierScratch(allowed)
    const scratch = this.store.get<ScratchGrant>('verify-scratch:' + assignmentId)
    if (path && scratch?.taskId === taskId && scratch.ticketId === ticketId && scratch.assignmentId === assignmentId &&
        scratch.path === path && this.parent.claims.some(claim => claim.write && claim.path === projectFileScope(root, path)))
      return path
  }
  private check() {
    this.signal.throwIfAborted()
    this.authorize()
    if (this.unknown) throw new Error('前次工具调用尚未确认退出，禁止继续写入。')
  }
  private checkGrant(event: ResourceToolEvent) {
    this.check()
    const allowed = this.allowed()
    // Removing the scratch path cannot turn a report directory into a shell root.
    const multiple = this.multiplePaths || allowed.length > 1
    const scope = multiple ? this.scratch?.path : allowed[0]
    if (this.direct) {
      const project = this.base.projectId && this.store.cluster.projects.get(this.base.projectId)
      if (!project || !project.working_directory || project.owner !== this.base.owner || project.deleted_at ||
          project.environment?.kind === 'docker' || this.base.environment === 'docker' || !this.parent ||
          this.parent.root !== this.base.root || this.parent.key !== this.base.key || this.parent.projectId !== project.id ||
          this.parent.owner !== this.base.owner || projectFileScope(project.working_directory, '.') !== this.base.root)
        throw new Error('当前工具没有项目原目录的有效授权，未继续。')
    }
    if (event.kind === 'command' && (event.full || multiple || this.direct)) {
      if (!this.parent || this.parent.root !== this.base.root || this.base.environment === 'docker')
        throw new Error('免审命令必须绑定已核验的独立工作区。')
      if (!this.direct) {
        const work = toolWorkspace(this.store, this.base.owner, this.base.projectId, this.base.root, false,
          !multiple ? this.scratch?.path : undefined)
        const current = work.state === 'delivered' ? work.refs.includes('verification:' + this.base.assignmentId)
          : work.key === (this.base.assignmentId ?? this.base.key)
        if (!current || work.directoryId !== this.parent.rootIdentity || (multiple || this.scratch) && work.taskId !== this.base.taskId)
          throw new Error('命令与当前工作区代次不符，未执行。')
      }
      if (multiple || this.scratch) {
        if (!this.scratch || this.scratchGrant(allowed) !== this.scratch.path)
          throw new Error('命令缺少本次验收的独立临时目录授权，未执行。')
        const directory = projectFileScope(this.base.root, this.scratch.path)
        checkedDirectory(dirname(directory), this.scratch.parentId)
        checkedDirectory(directory, this.scratch.id)
      }
    }
    if (!event.paths.length || event.kind === 'command' && (event.paths.length !== 1 ||
        !scope || event.paths[0] !== scope || !lstatSync(projectFileScope(this.base.root, scope)).isDirectory()))
      throw new Error('无法约束命令的实际写入范围，未启动。')
    const actual = resourceClaims(this.base.root, event.paths)
    const grant = allowed.map(p => projectFileScope(this.base.root, p))
    if (actual.some(c => !grant.some(root => isWithin(root, c.path))))
      throw new ClusterError(403, 'resource_scope', '工具写入超出已批准的范围。请修订执行计划。')
    return actual
  }
  readonly handle = async (event: ResourceToolEvent) => {
    const { callId, phase, kind, paths, full, workerPid } = event
    const identity = JSON.stringify([kind, paths, full, workerPid])
    const coordinator = resourcesFor(this.store)
    if (phase === 'acquire') {
      if (!callId || this.issued.has(callId)) throw new Error('工具调用编号已使用。')
      this.issued.add(callId)
      const claims = this.checkGrant(event)
      const request: ResourceRequest = { ...this.base, key: this.generation + ':' + callId, turnId: this.generation, claims,
        mode: workerPid ? 'worker' : kind === 'command' ? 'native' : 'host',
        reason: kind === 'command' ? '命令按实际可写目录独占。' : '按文件工具实际目标申请。' }
      if (this.parent && claims.some(c => !this.parent!.claims.some(h => h.write && isWithin(h.path, c.path))))
        throw new Error('新增路径未在本轮预留，未执行工具调用。')
      if (this.parent && [...this.calls.values()].some(c => fileConflict(claims, resourceClaims(this.base.root, c.paths))))
        throw new Error('本轮已有工具正在写入相同范围，未执行并发修改。')
      const lease = this.parent ?? await coordinator.wait(request, this.signal, () => this.check())
      try {
        this.checkGrant(event)
        coordinator.assert(lease)
        const finish = this.parent ? undefined : suspendDeliveries(this.store, lease)
        coordinator.tool(lease, callId, true, workerPid, kind)
        this.calls.set(callId, { lease, identity, paths: [...paths], finish })
      } catch (error) {
        if (!this.parent) {
          coordinator.finish(lease)
          // An editor record written before a failed IPC registration must be rechecked.
          for (const group of this.store.cluster.groups.list()) if (group.envelope_id &&
            this.store.cluster.deliveries.get(group.id)?.artifacts.some(a => a.file?.error_code === 'editing'))
            new TaskDelivery(this.store, () => new Date().toISOString()).refresh(group.id)
        }
        throw error
      }
      return
    }
    const call = this.calls.get(callId)
    if (!call || call.identity !== identity) throw new Error('工具调用身份不一致或已结束。')
    if (phase === 'check') {
      this.checkGrant(event)
      coordinator.assert(call.lease)
      return
    }
    if (phase !== 'release' && phase !== 'unknown') throw new Error('工具调用阶段无效。')
    this.calls.delete(callId)
    if (phase === 'unknown') this.unknown = true
    else coordinator.tool(call.lease, callId, false)
    if (!this.parent) {
      try {
        if (phase === 'release' && !resourceResidual(this.store, call.lease.id)) call.finish?.()
      } finally { coordinator.finish(call.lease, phase === 'unknown') }
    }
  }
  close() {
    this.stop.abort()
    if (!this.parent) for (const call of this.calls.values()) resourcesFor(this.store).finish(call.lease, true)
    return this.unknown || this.calls.size > 0
  }
}
