/** Durable ownership, admission and retirement of registered Git worktrees. */
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, statfsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import type { Store } from '../app/store.ts'
import { projectFileScope } from './file-handoff.ts'
import { canonical, fileIdentity, isWithin } from './file-storage.ts'
import { ClusterError, independentVerification, writePaths, type NativeRecovery } from './model.ts'
import { resourceClaims, resourcesFor, type ResourceLease } from './resource-coordinator.ts'
import { changedWorkspace, checkedDirectory, workspaceDigest, workspaceLimit,
  workspaceObjectId, workspacePath, workspaceRoot, workspaceSha, type WorkspaceManifest, type WorkspaceOptions } from './workspace-files.ts'
import { executionPolicy, inspectWorkspaceGit, projectGitAnchor, recoverWorkspaceGit } from './workspace-git.ts'
import { assertWorktree, assertWorktreeOrigin, removeWorktree, type ExecutionWorktree } from './workspace-worktree.ts'
import { normalizeWorkspaceInputs, sameWorkspaceInputs } from './workspace-inputs.ts'
import { nativeBase, nativeCheckout, nativeManifest, nativeObserved, nativeSnapshot } from './native-worktree.ts'
import { pin } from './workspace-handles.ts'
import { changesBetween, sameEntry } from './workspace-merge.ts'

export { workspaceDigest, workspaceObjectId, type WorkspaceEntry, type WorkspaceManifest, type WorkspaceOptions } from './workspace-files.ts'
export type WorkspaceState = 'preparing' | 'ready' | 'running' | 'stopped' | 'integrating' | 'conflict' | 'frozen' | 'delivering' |
  'delivered' | 'uncertain' | 'recycling' | 'recycled'
export interface WorkspaceInput extends WorkspaceOptions {
  nativeGit?: true
  nativeTarget?: { base: ReturnType<typeof nativeBase>; commit: string }
  root: string
  taskId?: string
  projectId: string
  owner: string
  key: string
  authorization: string
  writes: string[]
  valid: () => boolean
  baseDir?: string
  maxCount?: number
  maxTotalBytes?: number
  minFreeBytes?: number
  /** Must match the current project Git management authorization. */
  worktreeGrant?: string | false
  checkpoint?: (stage: 'intent' | 'created' | 'sealed' | 'ready') => void
}
export interface Workspace {
  id: string
  taskId?: string
  attempt?: { ticketId: string; settled: boolean; reportHash?: string; reviewProof?: string }
  /** Physical files captured at handoff. The journal binds this by digest, never by a later directory listing. */
  inventory?: WorkspaceManifest
  adoptedBy?: string
  retention?: { at: number; reason: 'changed' | 'unpublished' | 'unverified' | 'pending' | 'report'; paths: string[] }
  host: string
  root: string
  rootId: string
  projectId: string
  owner: string
  key: string
  authorization: string
  writes: string[]
  inputPaths?: string[]
  state: WorkspaceState
  stage: string
  created: number
  updated: number
  directory: string
  directoryId: string
  parentId: string
  baseline: WorkspaceManifest
  copySeal?: string
  protectedSeal?: string
  missing: string[]
  scaffold: Record<string, string>
  bytes: number
  refs: string[]
  anchor?: ReturnType<typeof projectGitAnchor>
  worktree?: ExecutionWorktree
  native?: { head: string; base: string; commit: string }
  sealed?: string
  reclaim?: { tree: WorkspaceManifest; unregistered?: true }
  source?: string
  prior?: WorkspaceState
  discarded?: { reason: 'unchanged'; at: number; delivered: false }
}
const prefix = 'workspace:'
const unavailable = () => new ClusterError(409, 'workspace_unavailable', '工作区状态、身份、来源、权限或使用者已变化，已保留现场。')
const transitions: Record<WorkspaceState, WorkspaceState[]> = {
  preparing: ['ready'], ready: ['running', 'stopped'], running: ['stopped'], stopped: ['integrating', 'delivered'],
  integrating: ['conflict', 'frozen'], conflict: ['integrating'], frozen: ['delivering', 'integrating'],
  delivering: ['delivered'], delivered: [], recycling: [], recycled: [], uncertain: [],
}
function save(store: Store, w: Workspace) {
  w.updated = Date.now()
  store.set(prefix + w.id, w)
  return w
}
export function listWorkspaces(store: Store): Workspace[] {
  return store.keys(prefix).map(key => loadWorkspace(store, key.slice(prefix.length)))
}
export function loadWorkspace(store: Store, id: string): Workspace {
  const w = store.get<Workspace>(prefix + id)
  if (!w || w.id !== id || !Object.hasOwn(transitions, w.state)) throw unavailable()
  // Names such as "constructor" are valid project entries, never inherited manifest entries.
  w.baseline = Object.assign(Object.create(null), w.baseline) as WorkspaceManifest
  return w
}
function assertManaged(w: Workspace) {
  const container = dirname(w.directory)
  if (basename(container) !== w.id || basename(w.directory) !== 'tree' ||
    !w.parentId || !w.directoryId || !w.native || !w.worktree ||
    w.worktree.head !== w.native.commit || canonical(w.worktree.directory) !== canonical(w.directory)) throw unavailable()
  checkedDirectory(container, w.parentId)
  checkedDirectory(w.directory, w.directoryId)
  assertWorktree(w.worktree)
}
export function assertWorktreeGrant(store: Store, w: Workspace, active = false) {
  if (!w.native || !w.worktree) throw unavailable()
  const policy = executionPolicy(store, w.projectId)
  if (!policy || policy.owner !== w.owner || policy.rootId !== w.worktree.rootId ||
      policy.authorization !== w.anchor?.authorization) throw changedWorkspace()
  if (!active) return assertManaged(w)
  // An adapter can call this hundreds of times while enumerating a single
  // command's inputs. Full private index seals are checked at handoff boundaries.
  const tree = w.worktree
  checkedDirectory(tree.directory, tree.directoryId)
  checkedDirectory(tree.privateDir, tree.privateId)
  checkedDirectory(tree.commonDir, tree.commonId)
  if (workspaceObjectId(join(tree.directory, '.git')) !== tree.markerId) throw changedWorkspace()
}
/** Check directory identity before admitting a supplemental run. Contents and
 * live operations are checked again under the verifier's lease at launch. */
export function reviewDirectory(store: Store, id: string, taskId: string, key: string) {
  const w = loadWorkspace(store, id)
  if (w.state !== 'delivered' || w.taskId !== taskId || w.key !== key || !w.sealed) throw unavailable()
  assertManaged(w)
  return w
}
/** Git has no entries for empty directories. Track only the parents created
 * by the host, with the same object checks as the rest of the checkout. */
export function withScaffold(w: Workspace, files: WorkspaceManifest) {
  for (const [name, id] of Object.entries(w.scaffold)) {
    const dir = join(w.directory, name)
    if (w.reclaim && !lstatSync(dir, { throwIfNoEntry: false })) continue
    checkedDirectory(dir, id)
    files[name] ??= { kind: 'directory', objectId: id, bytes: 0, sha256: '', mode: lstatSync(dir).mode & 0o777 }
  }
  return files
}
export function workspaceManifest(root: string, strict: true, w: Workspace, skipVerificationScratch = false): WorkspaceManifest {
  if (!strict || !w.native || !w.worktree || canonical(root) !== canonical(w.directory)) throw unavailable()
  return withScaffold(w, nativeSnapshot(w.worktree, w.writes, skipVerificationScratch).manifest)
}
function protectedSeal(w: Workspace, files: WorkspaceManifest) {
  const fixed = Object.entries(files).filter(([path]) => Object.hasOwn(w.scaffold, path) ||
    !w.writes.some(p => p === '.' || path === p || path.startsWith(p + '/')))
  return workspaceDigest(Object.fromEntries(fixed))
}
function verifyCheckout(w: Workspace) {
  assertManaged(w)
  const expected = workspaceDigest(w.baseline, false)
  const actual = workspaceManifest(w.directory, true, w)
  const seal = workspaceDigest(actual)
  if (!w.copySeal || w.copySeal !== seal) throw changedWorkspace()
  for (const [name, id] of Object.entries(w.scaffold)) {
    if (actual[name]?.objectId !== id) throw changedWorkspace()
    delete actual[name]
  }
  if (workspaceDigest(actual, false) !== expected) throw changedWorkspace()
  return seal
}
function normalizeWrites(input: WorkspaceInput) {
  return [...new Set(input.writes.map(path => {
    const name = workspacePath(path)
    if (projectFileScope(input.root, name) !== canonical(resolve(input.root, name))) throw unavailable()
    return name
  }))].sort()
}
function normalizedInputs(input: WorkspaceInput) {
  return input.inputPaths === undefined ? undefined : normalizeWorkspaceInputs(input.inputPaths)
}
function assertInput(input: WorkspaceInput, w: Workspace) {
  if (!input.valid() || input.authorization !== w.authorization || input.projectId !== w.projectId || input.owner !== w.owner ||
    !input.nativeGit || !w.native || !input.worktreeGrant || input.worktreeGrant !== w.anchor?.authorization || input.key !== w.key || workspaceRoot(input.root) !== w.root || checkedDirectory(w.root) !== w.rootId ||
    JSON.stringify(normalizeWrites(input)) !== JSON.stringify(w.writes) ||
    !sameWorkspaceInputs(input.inputPaths, w.inputPaths)) throw unavailable()
}
function checkInputVersion(w: Workspace) {
  if (w.native && w.worktree) {
    assertWorktreeOrigin(w.worktree.root, w.worktree.origin)
    const files = w.source ? nativeManifest(w.root, w.native.base) : nativeBase(w.root, w.inputPaths, w.writes).manifest
    if (workspaceDigest(files) !== workspaceDigest(w.baseline)) throw changedWorkspace()
    return
  }
  throw unavailable()
}
/** A stopped or stale worktree is never implicitly lent to a different attempt. */
export function validateWorkspace(store: Store, id: string, input: WorkspaceInput) {
  const w = loadWorkspace(store, id)
  if (w.state !== 'ready' || w.host !== resourcesFor(store).host) throw unavailable()
  assertInput(input, w)
  assertWorktreeGrant(store, w)
  verifyCheckout(w)
  checkInputVersion(w)
  return w
}
/** Capture before cancellation while the writer owns the private tree. Never
 * infer a paused version from whatever happens to be on disk at restart. */
export function workspaceDraft(w: Workspace) {
  assertManaged(w)
  const actual = workspaceManifest(w.directory, true, w)
  if (!w.protectedSeal || protectedSeal(w, actual) !== w.protectedSeal) throw changedWorkspace()
  const removed = Object.entries(w.baseline).flatMap(([path, entry]) => actual[path] ? [] :
    [{ path, kind: entry.kind, original_sha256: entry.sha256 }])
  const directories: string[] = []
  const files = Object.entries(actual).flatMap(([path, entry]) => {
    const before = w.baseline[path]
    if (before && (before.mode !== entry.mode || before.kind !== entry.kind)) throw changedWorkspace()
    if (entry.kind === 'directory') {
      if (!before && !Object.hasOwn(w.scaffold, path)) directories.push(path)
      return []
    }
    if (before?.sha256 === entry.sha256) return []
    return [{ path, object_id: entry.objectId, identity: fileIdentity(join(w.directory, path)), bytes: entry.bytes,
      sha256: entry.sha256, original_sha256: before?.sha256 }]
  })
  const count = files.length + removed.length + directories.length
  if (count > 256) throw workspaceLimit()
  return { seal: workspaceDigest(actual), files, removed, directories, count }
}
export type WorkspaceDraft = ReturnType<typeof workspaceDraft>
export function assertWorkspaceDraft(w: Workspace, draft: WorkspaceDraft) {
  assertManaged(w)
  if (!draft.count || checkedDirectory(w.root) !== w.rootId) throw changedWorkspace()
  checkInputVersion(w)
  if (JSON.stringify(workspaceDraft(w)) !== JSON.stringify(draft)) throw changedWorkspace()
}
/** Reclaim just this stopped attempt after proving its thread, exit and
 * unchanged checkout or exact pause checkpoint. A frozen source stays immutable. */
export function resumeWorkspace(store: Store, id: string, original: WorkspaceInput, nextKey?: string, draft?: WorkspaceDraft) {
  const w = loadWorkspace(store, id)
  if (w.state !== 'stopped' || w.refs.length || !w.copySeal || w.sealed || w.discarded ||
      store.db.prepare(`SELECT 1 FROM kv c WHERE c.key GLOB 'workspace-integration:*' AND (
        c.value ->> '$.targetId'=? OR EXISTS (SELECT 1 FROM json_each(c.value,'$.sources') s WHERE s.value ->> '$.id'=?)
        OR EXISTS (SELECT 1 FROM json_each(c.value,'$.proofs') p WHERE p.value ->> '$.assignment'=?)) LIMIT 1`).get(id, id, w.key))
    throw new ClusterError(409, 'native_binding_changed', '原 Git 工作树已封存、回收或仍有引用，无法继续写入。请核对并明确选择新建会话。')
  assertInput(original, w)
  assertWorktreeGrant(store, w)
  if (draft) assertWorkspaceDraft(w, draft)
  else {
    verifyCheckout(w)
    if (workspaceDigest(workspaceManifest(w.directory, true, w)) !== w.copySeal) throw changedWorkspace()
    checkInputVersion(w)
  }
  if (!nextKey) return w
  // Called inside the transaction recording the new native attempt, after
  // obtaining the private tree lease. A restart changes the coordinator host.
  if (!store.db.isTransaction || nextKey === w.key) throw unavailable()
  w.host = resourcesFor(store).host
  w.key = nextKey
  delete w.attempt
  w.state = w.stage = 'running'
  return save(store, w)
}
const manifestBytes = (files: WorkspaceManifest) => Object.values(files).reduce((sum, entry) => sum + entry.bytes, 0)
function retain(store: Store, w: Workspace, reason: NonNullable<Workspace['retention']>['reason'], files?: WorkspaceManifest) {
  if (files) w.bytes = manifestBytes(files)
  const expected = w.inventory
  const paths = reason === 'unpublished' && files ? changesBetween(w.baseline, files).filter(path =>
    !Object.hasOwn(w.scaffold, path) || files[path]?.objectId !== w.scaffold[path]) :
    files && expected ? [...new Set([...Object.keys(files), ...Object.keys(expected)])].filter(path =>
    !sameEntry(files[path], expected[path]) || files[path]?.objectId !== expected[path]?.objectId).sort() : []
  w.prior = w.state
  w.state = w.stage = 'uncertain'
  w.retention = { at: Date.now(), reason, paths }
  return save(store, w)
}

/** Check the original assignment, including late and outstanding operations, again before collection. */
function finishedAttempt(store: Store, w: Workspace, discarded = false) {
  if (store.get('native-exit-hold:' + w.key)) return false
  const recovery = store.get<NativeRecovery & { workspaceId?: string }>('native-recovery:' + w.key)
  if (recovery && (!discarded || recovery.workspaceId !== w.id || !recovery.tool_records_complete ||
      recovery.side_effects !== 'none' || !recovery.audit || recovery.audit.unknown || recovery.audit.pending)) return false
  if (!w.attempt) return true
  const ticket = store.tickets.get(w.attempt.ticketId)
  const a = ticket?.assignments.find(item => item.id === w.key), native = a?.native
  if (!w.attempt.settled || !ticket?.cluster || ticket.cluster.taskGroupId !== w.taskId ||
      a?.state !== 'ended' || native?.workspace?.id !== w.id || native.exit_unknown || native.late_receipt ||
      native.requests?.some(req => req.state === 'pending')) return false
  if (discarded) return native.state === 'stopped' && ticket.ended?.outcome === 'stopped' && !!recovery
  return a.report?.state === 'ready' && native.state === 'completed' && !!native.thread_id && !!native.turn_id &&
    (!w.attempt.reportHash || workspaceSha(a.report.summary) === w.attempt.reportHash &&
      store.cluster.deliveries.get(w.taskId!)?.artifacts.some(file => file.ticket_id === ticket.id &&
        file.assignment_id === w.key && file.source_key === 'report:' + ticket.id && file.sha256 === w.attempt!.reportHash))
}

/** Report-only turns need both durable report bytes and a confirmed exit.
 * Do not infer either from an empty list of write permissions. */
export function archiveWorkspaceReport(store: Store, id: string) {
  const w = loadWorkspace(store, id)
  if (!w.attempt || !w.taskId || !w.copySeal || w.state !== 'stopped' ||
      w.writes.length && (!w.inventory || workspaceDigest(w.inventory) !== w.copySeal)) throw unavailable()
  const task = store.cluster.groups.get(w.taskId), ticket = store.tickets.get(w.attempt.ticketId)
  const a = ticket?.assignments.at(-1), grant = task?.grant_id && store.cluster.grants.get(task.grant_id)
  if (task?.owner !== w.owner || task.project_id !== w.projectId || task.paused || task.deleted_at || task.pending_revision ||
      ['cancelled','cancelling'].includes(task.stage) || !grant || grant.revoked_at || grant.envelope_hash !== w.authorization ||
      !a?.native || a.id !== w.key || ticket?.ended?.outcome !== 'completed' || a.report?.state !== 'ready' ||
      a.native.execution?.grant_id !== grant.id || !a.report.summary) return retain(store, w, 'report')
  w.attempt.reportHash = workspaceSha(a.report.summary)
  save(store, w)
  return sealWorkspace(store, w.id, { directoryId: w.directoryId, seal: w.copySeal })
}

/** A valid publication says nothing about subsequent changes to a private source.
 * A difference preserves that source independently of the published candidate. */
export function sealWorkspace(store: Store, id: string,
  expected: { directoryId: string; seal: string; inventory?: WorkspaceManifest; adoptedBy?: string; reviewProof?: string }) {
  const w = loadWorkspace(store, id)
  if (!['frozen', 'delivering', 'stopped'].includes(w.state)) throw unavailable()
  const inventory = expected.inventory ?? w.inventory
  if (w.directoryId !== expected.directoryId || !expected.seal ||
      (inventory ? workspaceDigest(inventory) : w.copySeal) !== expected.seal)
    return retain(store, w, 'unverified')
  w.sealed = expected.seal
  w.adoptedBy = expected.adoptedBy
  w.inventory = inventory
  let files: WorkspaceManifest
  try {
    assertManaged(w)
    files = workspaceManifest(w.directory, true, w)
    assertManaged(w)
  } catch { return retain(store, w, 'unverified') }
  w.bytes = manifestBytes(files)
  if (workspaceDigest(files) !== expected.seal) return retain(store, w, 'changed', files)
  if (!finishedAttempt(store, w) || w.attempt && resourcesFor(store).protects(canonical(w.directory)))
    return retain(store, w, 'pending')
  // For unchanged turns the original checkout seal was verified above, including physical identity.
  w.inventory ??= files
  if (w.attempt && expected.reviewProof) w.attempt.reviewProof = expected.reviewProof
  w.state = w.stage = 'delivered'
  return save(store, w)
}

export function transitionWorkspace(store: Store, id: string, state: WorkspaceState,
  observation?: Pick<Workspace, 'attempt' | 'inventory'>) {
  const w = loadWorkspace(store, id)
  if (w.state === state) return w
  if (state === 'uncertain' && !['recycled', 'delivered'].includes(w.state)) {
    w.prior = w.state
  } else {
    if (!transitions[w.state].includes(state)) throw unavailable()
    // Only a byte- and object-identical initial checkout can close without explicit handoff evidence.
    if (state === 'delivered') return sealWorkspace(store, id, { directoryId: w.directoryId, seal: w.copySeal! })
    assertManaged(w)
    if (state === 'running') {
      if (w.host !== resourcesFor(store).host) throw unavailable()
      assertWorktreeGrant(store, w)
      if (w.worktree) assertWorktreeOrigin(w.worktree.root, w.worktree.origin)
      verifyCheckout(w)
    }
    if (observation?.attempt && state === 'stopped') w.attempt = observation.attempt
    if (observation?.inventory && (state === 'frozen' || state === 'stopped')) w.inventory = observation.inventory
    // Failed and interrupted work may never reach publication. Count the
    // retained output as soon as its writer has stopped, even without a seal.
    if (observation?.inventory) w.bytes = manifestBytes(observation.inventory)
    else if (state === 'stopped' && observation?.attempt) {
      try { w.bytes = manifestBytes(workspaceManifest(w.directory, true, w)) }
      catch { /* Keep the last estimate and the independent free-space floor for unreadable trees. */ }
    }
  }
  w.state = w.stage = state
  return save(store, w)
}
function reserveArea(base: string, root: string) {
  if (isWithin(root, base)) throw unavailable()
  const parents: string[] = []
  let ancestor = base
  while (!existsSync(ancestor)) {
    if (ancestor === dirname(ancestor)) throw unavailable()
    parents.unshift(ancestor)
    ancestor = dirname(ancestor)
  }
  checkedDirectory(ancestor)
  for (const parent of parents) {
    checkedDirectory(dirname(parent))
    mkdirSync(parent, { mode: 0o700 })
    checkedDirectory(parent)
  }
  return checkedDirectory(base)
}
function prepareParents(w: Workspace) {
  for (const name of w.writes) {
    let current = w.directory
    for (const part of name.split('/').slice(0, -1)) {
      checkedDirectory(current)
      current = join(current, part)
      const rel = relative(w.directory, current).replaceAll('\\', '/')
      if (!lstatSync(current, { throwIfNoEntry: false })) {
        // An omitted dependency (e.g. a nested repository) is never an absent target.
        const original = join(w.root, rel)
        if (lstatSync(original, { throwIfNoEntry: false })) {
          if (!w.native || lstatSync(join(original, '.git'), { throwIfNoEntry: false })) throw unavailable()
          checkedDirectory(original)
        }
        mkdirSync(current, { mode: 0o700 })
        w.scaffold[rel] = checkedDirectory(current)
      } else checkedDirectory(current)
    }
  }
}

type Allocation = Pick<Workspace, 'id' | 'directory' | 'key' | 'authorization' | 'taskId' | 'state' | 'bytes'>
function activeWorkspaces(store: Store): Allocation[] {
  // Avoid materializing all file inventories just to count reservations.
  return store.db.prepare(`SELECT key, value ->> '$.directory' directory, value ->> '$.key' assignment,
    value ->> '$.authorization' authorization, value ->> '$.taskId' taskId,
    value ->> '$.state' state, value ->> '$.bytes' bytes
    FROM kv WHERE key GLOB 'workspace:*' AND value ->> '$.state' != 'recycled'`).all().map(row => ({
      id: String(row.key).slice(prefix.length), directory: String(row.directory), key: String(row.assignment),
      authorization: String(row.authorization), taskId: row.taskId ? String(row.taskId) : undefined,
      state: row.state as WorkspaceState, bytes: Number(row.bytes),
    }))
}

/** Account for the remaining approved steps of every admitted task. Each writer
 * checks out an integration tree at handoff. Read-only steps only need their own
 * tree. Recompute from the current plan and tickets on every allocation so a
 * revision, cancellation or restart cannot leave an orphan reservation. */
function capacityError(store: Store, active: Allocation[], next: Workspace, input: WorkspaceInput, base: string) {
  const trees = [...active, next]
  let count = trees.length, pending = next.bytes
  for (const id of new Set(trees.map(w => w.taskId))) {
    if (!id) continue
    const task = store.cluster.groups.get(id)
    if (!task?.envelope_id || !task.plan_id || !['running','verifying','waiting_input'].includes(task.stage)) continue
    const envelope = store.cluster.envelopes.get(task.envelope_id)
    const plan = store.cluster.plans.get(task.plan_id)
    if (!plan || envelope?.workspace_mode !== 'isolated') continue
    const owned = trees.filter(w => w.taskId === id && w.authorization === envelope.hash)
    if (!owned.length) continue
    const tickets = task.ticket_ids.map(key => store.tickets.get(key))
    const estimate = Math.max(...owned.map(w => w.bytes))
    // A revision can require a fresh integration target even without a writer.
    if (plan.inherited_publication && !owned.some(w => w.key.startsWith('integrate:')) &&
        !plan.steps.some(step => !plan.inherited_tickets?.[step.id] && !independentVerification(step) &&
          writePaths(step, envelope.tools.includes('native-read-only')).length)) {
      count++
      pending += estimate
    }
    for (const step of plan.steps) {
      const ticket = tickets.find(t => !t?.cluster?.supplement && t?.cluster?.stepId === step.id)
      if (ticket?.ended?.outcome === 'completed') continue
      const key = ticket?.assignments.at(-1)?.id
      const copy = owned.find(w => w.key === key)
      // A writer transitions to stopped immediately before allocating the target.
      if (copy && !['preparing','ready','running'].includes(copy.state)) continue
      const merge = !independentVerification(step) && writePaths(step, envelope.tools.includes('native-read-only')).length > 0
      const remaining = Number(!copy) + Number(merge)
      count += remaining
      pending += remaining * estimate
    }
  }
  const space = statfsSync(base), limit = input.maxCount ?? 128
  const total = active.reduce((sum, item) => sum + item.bytes, pending)
  const bytes = input.maxTotalBytes ?? 8 * 1024 ** 3, free = input.minFreeBytes ?? 128 * 1024 ** 2
  if (count <= limit && total <= bytes && space.bavail * space.bsize >= pending + free) return
  return new ClusterError(409, 'workspace_limit', `工作区现有 ${active.length} 份，含后续执行、集成和验收预计共 ${count} 份，上限 ${limit} 份。` +
    `预计合计占用 ${total} 字节，上限 ${bytes} 字节。磁盘还需可用 ${pending + free} 字节。未交付和待核查的工作树会保留。`)
}

/** Synchronous short stable read. A caller that cannot acquire the whole scope must requeue before dispatch. */
export function prepareWorkspace(store: Store, input: WorkspaceInput, reserved?: ResourceLease): Workspace {
  if (store.db.isTransaction || !input.valid() || !input.authorization || !input.projectId || !input.key || !input.owner) throw unavailable()
  const root = workspaceRoot(input.root), rootId = workspaceObjectId(root), writes = normalizeWrites(input), inputPaths = normalizedInputs(input)
  if (!input.nativeGit || !input.worktreeGrant) throw new ClusterError(409, 'workspace_git_scope', '隔离执行必须绑定原生 Git Worktree，请重新确认执行范围。')
  const coordinator = resourcesFor(store), host = coordinator.host, id = randomUUID()
  const base = resolve(input.baseDir ?? (store.path === ':memory:' ? join(tmpdir(), 'agents-private-' + host) : join(dirname(store.path), 'workspaces')))
  const container = join(base, id), now = Date.now()
  const active = activeWorkspaces(store)
  const origin = active.find(item => canonical(item.directory) === root)
  const source = origin && loadWorkspace(store, origin.id)
  if (source && (!['stopped', 'frozen', 'delivered'].includes(source.state) || source.owner !== input.owner || source.projectId !== input.projectId ||
      source.authorization !== input.authorization || source.directoryId !== rootId ||
      !sameWorkspaceInputs(source.inputPaths, inputPaths))) throw unavailable()
  const assertReserved = (grant: ResourceLease) => {
    const current = coordinator.assert(grant)
    if (current.root !== root || current.owner !== input.owner || current.authorization !== input.authorization ||
      current.projectId !== input.projectId || current.host !== host ||
      !current.claims.some(c => c.path === root && c.stable && !c.write)) throw unavailable()
    return current
  }
  const lease = reserved ? assertReserved(reserved) : coordinator.acquire({ key: 'workspace-checkout:' + id, mode: 'host', owner: input.owner, root, projectId: input.projectId,
    authorization: input.authorization, reason: '准备隔离工作区，核对项目输入。', claims: resourceClaims(root, [], ['.']), resources: [] }, input.valid)
  try {
    const areaId = reserveArea(base, root)
    if (source) assertWorktreeGrant(store, source)
    const projectRoot = source?.worktree?.root ?? root
    const projectRootId = source?.worktree?.rootId ?? rootId
    const git = inspectWorkspaceGit(projectRoot, undefined, true)
    const anchor = projectGitAnchor(store, input.projectId, input.owner, projectRootId, git)
    if (!anchor?.executionWorktrees || !input.worktreeGrant || input.worktreeGrant !== anchor.authorization ||
        !git.head || !git.commonId || source && input.nativeTarget)
      throw new ClusterError(409, 'workspace_git_scope', '并发工单需要有效的项目 Git Worktree 授权。')
    const version = source?.native && source.worktree ? {
      head: source.native.head, origin: source.worktree.origin, commit: source.native.commit,
      manifest: nativeSnapshot(source.worktree, []).manifest
    } : input.nativeTarget?.base ?? nativeBase(root, inputPaths, writes)
    if (source && (!source.inventory || workspaceDigest(source.inventory) !== workspaceDigest(version.manifest))) throw changedWorkspace()
    assertWorktreeOrigin(projectRoot, version.origin, git)
    const commit = input.nativeTarget?.commit ?? version.commit
    const baseline = version.manifest
    const missing = writes.filter(path => path !== '.' && !Object.hasOwn(baseline, path))
    if (missing.some(path => lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile())) throw unavailable()
    const w: Workspace = { id, host, root, rootId, taskId: input.taskId, projectId: input.projectId, owner: input.owner, key: input.key,
      authorization: input.authorization, writes, inputPaths, missing, state: 'preparing', stage: 'intent', created: now, updated: now,
      directory: join(container, 'tree'), directoryId: '', parentId: '',
      native: { head: version.head, base: version.commit, commit }, anchor, source: source?.id,
      baseline, scaffold: Object.create(null), bytes: manifestBytes(baseline), refs: [] }
    if (capacityError(store, active, w, input, base)) {
      for (const taskId of new Set(active.map(item => item.taskId)))
        if (taskId && taskId !== source?.taskId) releaseTaskWorkspaces(store, taskId)
    }
    store.atomic(() => {
      const error = capacityError(store, activeWorkspaces(store), w, input, base)
      if (error) throw error
      assertInput(input, w)
      save(store, w)
    })
    input.checkpoint?.('intent')
    checkedDirectory(base, areaId)
    mkdirSync(container, { mode: 0o700 })
    w.parentId = checkedDirectory(container)
    const valid = () => {
      const policy = executionPolicy(store, w.projectId)
      return input.valid() && !!policy && policy.authorization === anchor.authorization &&
        policy.owner === w.owner && policy.rootId === projectRootId && checkedDirectory(container) === w.parentId
    }
    w.worktree = nativeCheckout(store, { key: id, root: projectRoot, rootId: projectRootId, manage: true,
      commonId: git.commonId, projectId: w.projectId, owner: w.owner, authorization: w.authorization, valid },
      w.directory, { head: version.head, origin: version.origin, commit })
    w.directoryId = checkedDirectory(w.directory)
    w.stage = 'created'
    save(store, w)
    input.checkpoint?.('created')
    const initial = nativeManifest(w.directory, commit)
    if (!input.nativeTarget && workspaceDigest(initial, false) !== workspaceDigest(baseline, false)) throw changedWorkspace()
    prepareParents(w)
    withScaffold(w, initial)
    w.copySeal = workspaceDigest(initial)
    if (writes.length) w.protectedSeal = protectedSeal(w, initial)
    input.checkpoint?.('sealed')
    assertReserved(lease)
    assertInput(input, w)
    assertWorktreeGrant(store, w)
    checkInputVersion(w)
    w.stage = w.state = 'ready'
    save(store, w)
    input.checkpoint?.('ready')
    return w
  } finally { if (!reserved) coordinator.finish(lease) }
}

/** Startup classifies durable records only. No model calls, no setup replay, no destructive cleanup. */
export function recoverWorkspaces(store: Store) {
  recoverWorkspaceGit(store)
  for (const w of listWorkspaces(store)) {
    if (w.state === 'recycled' || w.state === 'delivered' || w.state === 'uncertain' || w.state === 'recycling') continue
    try {
      if (['preparing', 'running', 'integrating'].includes(w.state)) throw unavailable()
      assertManaged(w)
      if (w.state === 'ready') verifyCheckout(w)
    } catch {
      w.prior = w.state
      w.state = 'uncertain'
      save(store, w)
    }
  }
  return listWorkspaces(store)
}

/** Explicit references are owned by integration, verification and recovery, never by an Agent. */
export function referenceWorkspace(store: Store, id: string, key: string, add: boolean) {
  const w = loadWorkspace(store, id)
  if (!key || w.state === 'recycled' || w.state === 'recycling') throw unavailable()
  w.refs = add ? [...new Set([...w.refs, key])] : w.refs.filter(item => item !== key)
  save(store, w)
  if (!add && !w.refs.length && w.taskId) store.afterCommit(() => releaseTaskWorkspaces(store, w.taskId!))
  return w
}
function removeObject(path: string, id: string, file?: WorkspaceManifest[string]) {
  // On the supported publication platform, deny concurrent writes and delete
  // through the exact handle checked here rather than resolving the name twice.
  const held = process.platform === 'win32' && process.arch === 'x64' ? pin(path, id, true, !file) : undefined
  try {
    if (file) {
      // Re-hash under the pinned handle without allocating a buffer or text
      // string the size of the file. A checkout may contain large Git blobs.
      const name = basename(path)
      const current = nativeObserved(dirname(path), [name])[name]
      if (!current || current.objectId !== id || !sameEntry(current, file)) throw unavailable()
    } else checkedDirectory(path, id)
    if (held) held.remove()
    else if (file) unlinkSync(path)
    else rmdirSync(path)
  } finally { held?.close() }
}
function removeCheckedTree(path: string, id: string, manifest: WorkspaceManifest, keepRoot = false) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return
  checkedDirectory(path, id)
  for (const name of Object.keys(manifest).reverse()) {
    const node = join(path, name), entry = manifest[name]!
    if (workspacePath(name) !== name || !isWithin(path, node) || workspaceObjectId(node) !== entry.objectId) throw unavailable()
    checkedDirectory(dirname(node))
    removeObject(node, entry.objectId, entry.kind === 'file' ? entry : undefined)
  }
  if (!keepRoot) removeObject(path, id)
}
/** Publication seals its sources before committing the receipt. A delivered flag
 * alone does not release a merge, a verifier's evidence, or a prior generation.
 * Traverse only unfinished chains and stop at a previous published boundary. */
function integrationUses(store: Store, w: Workspace) {
  return !!store.db.prepare(`WITH RECURSIVE held(key) AS (
    SELECT c.key FROM kv c LEFT JOIN kv j ON j.key='workspace-write:' || (c.value ->> '$.id')
    WHERE c.key GLOB 'workspace-integration:*' AND (
      coalesce(c.value ->> '$.state','') NOT IN ('published','superseded')
      OR json_array_length(c.value,'$.conflicts') > 0
      OR (j.key IS NOT NULL AND coalesce(j.value ->> '$.state','') NOT IN ('complete','classified','unchanged'))
      OR (c.value ->> '$.journal.id' IS NOT NULL AND (
        (j.value ->> '$.id') IS NOT (c.value ->> '$.journal.id') OR (j.value ->> '$.state') IS NOT 'complete')))
    UNION
    SELECT p.key FROM held h JOIN kv c ON c.key=h.key
      JOIN kv p ON p.key='workspace-integration:' || (c.value ->> '$.parent')
    WHERE (p.value ->> '$.state') IS NOT 'published'
  )
  SELECT 1 FROM held h JOIN kv c ON c.key=h.key
  WHERE c.value ->> '$.targetId'=? OR c.value ->> '$.targetId'=?
    OR EXISTS (SELECT 1 FROM json_each(c.value,'$.sources') WHERE value ->> '$.id'=?)
    OR EXISTS (SELECT 1 FROM json_each(c.value,'$.proofs') WHERE value ->> '$.assignment'=?)
  LIMIT 1`).get(w.id, w.source ?? null, w.id, w.key)
}
/** A current publication receipt and the inventory from the handoff must agree.
 * A pre-existing delivered flag without that evidence cannot authorize deletion. */
function reclaimableSeal(store: Store, w: Workspace) {
  if (!w.sealed || !w.inventory || workspaceDigest(w.inventory) !== w.sealed ||
      w.reclaim && workspaceDigest(w.reclaim.tree) !== w.sealed) return false
  if (!w.adoptedBy) return true
  const c = store.get<import('./workspace-integration.ts').Integration>('workspace-integration:' + w.adoptedBy)
  const source = c?.sources.find(item => item.id === w.id)
  return !!source && c?.id === w.adoptedBy && c.state === 'published' && c.owner === w.owner && c.projectId === w.projectId &&
    source.key === w.key && source.authorization === w.authorization && source.directoryId === w.directoryId &&
    source.seal === w.sealed && source.input === workspaceDigest(w.baseline)
}
// An integration target has no worker assignment. Its task still owns it until
// formal delivery, including while a published version is open for review.
function closedTask(store: Store, w: Workspace) {
  const task = w.taskId && store.cluster.groups.get(w.taskId)
  if (!task || task.owner !== w.owner || task.project_id !== w.projectId || task.paused ||
      task.pending_revision || task.draining_assignments?.length) return
  if (task.stage === 'completed' || task.stage === 'cancelled') return task.stage
}

/** Recheck persisted ownership after commit. A failed check leaves the evidence
 * and the private copy in place, independently of the delivery decision. */
export function releaseTaskWorkspaces(store: Store, taskId: string) {
  const task = store.cluster.groups.get(taskId)
  if (task?.stage !== 'completed' && task?.stage !== 'cancelled') return
  const rows = store.db.prepare(`SELECT value ->> '$.id' id FROM kv WHERE key GLOB 'workspace:*'
    AND value ->> '$.state' != 'recycled' AND value ->> '$.taskId'=? AND value ->> '$.state' IN ('delivered','stopped','recycling')
    ORDER BY (value ->> '$.source') IS NULL`).all(taskId)
  for (const row of rows) {
    try { recycleWorkspace(store, String(row.id)) } catch { /* Live, changed or unconfirmed. */ }
  }
}
/** Reclaim only exactly identified, sealed trees. Never recursively delete an unknown or replaced path. */
export function recycleWorkspace(store: Store, id: string, checkpoint?: (step: 'tree') => void) {
  return collectWorkspace(store, id, checkpoint)
}
type WorkspaceOwner = Pick<Workspace, 'owner' | 'projectId' | 'key' | 'authorization' | 'inputPaths'>
/** Only a confirmed stopped, unchanged chat attempt can be discarded. Never manufacture delivery. */
export function discardUnchangedWorkspace(store: Store, id: string, owner: WorkspaceOwner) {
  if (!owner) throw unavailable()
  return collectWorkspace(store, id, undefined, owner)
}
/** Persist the exact inventory before removal so interrupted cleanup can resume. */
function collectWorkspace(store: Store, id: string, checkpoint?: (step: 'tree') => void, owner?: WorkspaceOwner) {
  const w = loadWorkspace(store, id)
  if (owner && (w.owner !== owner.owner || w.authorization !== owner.authorization || w.projectId !== owner.projectId ||
      w.key !== owner.key || w.host !== resourcesFor(store).host || !sameWorkspaceInputs(owner.inputPaths, w.inputPaths) ||
      (w.state !== 'stopped' && !w.discarded))) throw unavailable()
  if (w.state === 'recycled') return w
  const terminal = closedTask(store, w)
  if (w.taskId && (!terminal || owner)) throw unavailable()
  const discard = w.state === 'stopped' && (!!owner || terminal === 'cancelled' && !!w.attempt)
  if (store.db.isTransaction || (!discard && (!['delivered', 'recycling'].includes(w.state) || !w.sealed)) || w.refs.length ||
      store.get('native-peer-pending:' + w.key) || store.get('verify-scratch:' + w.key) ||
      !finishedAttempt(store, w, discard || !!w.discarded) ||
      integrationUses(store, w) ||
      store.db.prepare("SELECT 1 FROM kv WHERE key GLOB 'workspace:*' AND value ->> '$.source'=? AND coalesce(value ->> '$.state','') NOT IN ('recycled','delivered') LIMIT 1").get(id)) throw unavailable()
  if (!discard && !reclaimableSeal(store, w)) {
    if (w.state === 'delivered') retain(store, w, 'unverified')
    throw unavailable()
  }
  // A verifier may have written its own notes. Sealing a review is not a
  // publication receipt for those files. Only adopted changes can be retired.
  if (w.attempt && !w.adoptedBy && !discard && w.sealed !== w.copySeal) {
    if (w.state === 'delivered') retain(store, w, 'unpublished', w.inventory)
    throw unavailable()
  }
  const root = dirname(w.directory)
  if (basename(root) !== w.id || basename(w.directory) !== 'tree') throw unavailable()
  if (!w.native || !w.worktree || w.worktree.head !== w.native.commit) throw unavailable()
  // A closing native transport may still be holding the gitfile read-only. Defer
  // before the first deletion and keep this sealed version eligible for retry.
  if (w.worktree && !w.reclaim?.unregistered && process.platform === 'win32' && process.arch === 'x64') {
    assertWorktree(w.worktree)
    pin(join(w.directory, '.git'), w.worktree.markerId, true, false).close()
  }
  if (w.state === 'recycling' && w.reclaim && (!w.worktree || w.reclaim.unregistered) &&
      !lstatSync(root, { throwIfNoEntry: false })) {
    return recycled(store, w)
  }
  try { checkedDirectory(root, w.parentId) }
  catch (error) {
    if (w.state === 'delivered') retain(store, w, 'unverified')
    throw error
  }
  const c = resourcesFor(store), lease = c.acquire({ root: canonical(root), owner: w.owner, key: 'workspace-gc:' + id,
    projectId: w.projectId, authorization: w.authorization, reason: '核对已停止工作区的归属和保留条件。', mode: 'host',
    claims: resourceClaims(root, ['.']), resources: [] })
  try {
    if (readdirSync(root).some(name => name !== 'tree')) throw unavailable()
    if (w.worktree) {
      if (canonical(w.worktree.directory) !== canonical(w.directory)) throw unavailable()
      if (w.reclaim?.unregistered) {
        if (lstatSync(w.directory, { throwIfNoEntry: false })) throw unavailable()
      } else assertWorktree(w.worktree)
    }
    function remaining(directory: string, object: string, sealed?: WorkspaceManifest) {
      if (!lstatSync(directory, { throwIfNoEntry: false }) && sealed) return Object.create(null) as WorkspaceManifest
      checkedDirectory(directory, object)
      // A stopped cleanup may already have removed tracked files. Validate
      // every remaining object against its pre-removal seal before resuming.
      const present = sealed ? nativeObserved(directory, Object.keys(sealed)) :
        workspaceManifest(directory, true, w)
      if (sealed && Object.entries(present).some(([name, entry]) =>
        !Object.hasOwn(sealed, name) || !sameEntry(entry, sealed[name]) || entry.objectId !== sealed[name]!.objectId)) throw unavailable()
      return present
    }
    const files = remaining(w.directory, w.directoryId, w.reclaim?.tree)
    if (discard) {
      if (w.reclaim || w.sealed || owner && (w.source || !w.writes.length || !sameWorkspaceInputs(w.writes, w.inputPaths))) throw unavailable()
      if (!w.copySeal || workspaceDigest(files) !== w.copySeal) {
        if (w.taskId) retain(store, w, 'unpublished', files)
        throw changedWorkspace()
      }
      verifyCheckout(w)
      w.prior = 'stopped'
      w.discarded = { reason: 'unchanged', at: Date.now(), delivered: false }
      w.sealed = workspaceDigest(files)
      w.inventory = files
    }
    if (!w.reclaim) {
      if (workspaceDigest(files) !== w.sealed) {
        if (!discard) retain(store, w, 'changed', files)
        throw unavailable()
      }
      w.state = 'recycling'
      w.reclaim = { tree: files }
      save(store, w)
    }
    removeCheckedTree(w.directory, w.directoryId, files, !!w.worktree)
    if (w.worktree && !w.reclaim.unregistered) {
      const tree = w.worktree
      // Stopping project management may prevent new execution but never transfers
      // ownership of this one already-sealed, fully inventoried registration.
      removeWorktree(store, tree, { key: id, root: tree.root, rootId: tree.rootId, owner: w.owner, projectId: w.projectId,
        authorization: w.authorization, manage: true, commonId: tree.commonId,
        valid: () => checkedDirectory(root) === w.parentId && loadWorkspace(store, id).state === 'recycling' })
      w.reclaim.unregistered = true
      save(store, w)
    }
    checkpoint?.('tree')
    removeObject(root, w.parentId)
    return recycled(store, w)
  } catch (error) {
    // A replaced or unreadable object must leave the normal collection queue.
    if (w.state === 'delivered') {
      // Read-only Git inspection aborts on drift. Report the changed known paths
      // without treating this partial inventory as authorization for deletion.
      let changed: WorkspaceManifest | undefined
      if (w.inventory && error instanceof ClusterError && error.code === 'workspace_changed') {
        try {
          assertManaged(w)
          const known = nativeObserved(w.directory, Object.keys(w.inventory))
          assertManaged(w)
          if (workspaceDigest(known) !== w.sealed) changed = known
        } catch { /* Keep unverified when an identity cannot be established. */ }
      }
      retain(store, w, changed ? 'changed' : 'unverified', changed)
    }
    throw error
  } finally { c.finish(lease) }
}
function recycled(store: Store, w: Workspace) {
  w.state = w.stage = 'recycled'
  w.baseline = Object.create(null)
  w.bytes = 0
  delete w.reclaim
  delete w.worktree
  delete w.native
  if (!w.adoptedBy) delete w.inventory
  return save(store, w)
}
