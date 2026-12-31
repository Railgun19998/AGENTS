/** Linked execution trees. The host alone registers trees and populates the private Git index.
 * Work files are materialized separately from checked bytes, with no checkout hooks or filters. */
import { randomUUID } from 'node:crypto'
import { lstatSync, readdirSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { Store } from '../app/store.ts'
import { canonical, fingerprint, isWithin } from './file-storage.ts'
import { ClusterError } from './model.ts'
import { resourcesFor } from './resource-coordinator.ts'
import { pin } from './workspace-handles.ts'
import { checkedDirectory, checkedWorkspaceFile, workspaceObjectId, workspaceRoot, workspaceSha } from './workspace-files.ts'
import { assertGitIdle, executionPolicy, gitResource, inspectWorkspaceGit, noLock, worktreeCommand,
  type GitGrant, type WorkspaceGit, type WorktreeCommand } from './workspace-git.ts'

export interface ExecutionWorktree {
  directory: string
  directoryId: string
  parentId: string
  root: string
  rootId: string
  head: string
  origin: string
  privateDir: string
  privateId: string
  commonDir: string
  commonId: string
  markerId: string
  metadata: string
  index: string
}
const denied = () => new ClusterError(409, 'workspace_git_scope', 'Git 工作树的登记、索引、版本、占用或授权已改变，已保留现场。')
const absent = (path: string) => !lstatSync(path, { throwIfNoEntry: false })
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const scope = (grant: GitGrant) => 'workspace-git:' + workspaceSha(grant.rootId) + ':'
const record = (grant: GitGrant) => scope(grant) + workspaceSha('execution:' + grant.key)
type Registration = {
  operation: 'execution'
  state: 'started' | 'released'
  phase: 'issuing' | 'registered' | 'removing' | 'removed'
  owner: string
  projectId: string
  authorization: string
  managedTree: string
  head: string
  tree?: ExecutionWorktree
}

function indexSeal(dir: string) {
  const path = join(dir, 'index'), stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024 ** 2) throw denied()
  const id = workspaceObjectId(path), file = fingerprint(path)
  if (workspaceObjectId(path) !== id) throw denied()
  return id + ':' + file.sha256
}

/** Seal the exact Git-created files, including the reverse link, reflog and empty
 * directories. Unexpected private refs, locks or unrecognized files prevent collection. */
function metadata(tree: ExecutionWorktree) {
  const { directory, privateDir, commonDir } = tree
  if (dirname(privateDir) !== join(commonDir, 'worktrees') || basename(commonDir) !== '.git' ||
      isWithin(directory, commonDir) || isWithin(commonDir, directory)) throw denied()
  checkedDirectory(tree.root, tree.rootId)
  checkedDirectory(dirname(directory), tree.parentId)
  checkedDirectory(directory, tree.directoryId)
  checkedDirectory(commonDir, tree.commonId)
  checkedDirectory(privateDir, tree.privateId)
  const marker = join(directory, '.git')
  if (workspaceObjectId(marker) !== tree.markerId) throw denied()
  const rows: string[] = []
  function read(path: string) {
    const { data } = checkedWorkspaceFile(path, 16384)
    rows.push(workspaceObjectId(path), workspaceSha(data))
    return data.toString('utf8').replace(/\r?\n$/, '')
  }
  const link = read(marker), back = read(join(privateDir, 'gitdir')), common = read(join(privateDir, 'commondir'))
  if (!link.startsWith('gitdir: ') || !isAbsolute(link.slice(8)) || canonical(link.slice(8)) !== privateDir ||
      !isAbsolute(back) || canonical(back) !== marker || canonical(resolve(privateDir, common)) !== commonDir ||
      !oid.test(tree.head) || read(join(privateDir, 'HEAD')) !== tree.head) throw denied()
  for (const name of readdirSync(privateDir).sort()) {
    if (['gitdir', 'commondir', 'HEAD', 'index'].includes(name)) continue
    const path = join(privateDir, name)
    if (name === 'config.worktree') { read(path); continue }
    if (name !== 'logs' && name !== 'refs' && name !== 'info') throw denied()
    rows.push(name, checkedDirectory(path))
    for (const child of readdirSync(path).sort()) {
      if (!(name === 'logs' && child === 'HEAD' || name === 'info' && child === 'sparse-checkout')) throw denied()
      read(join(path, child))
    }
  }
  return workspaceSha(JSON.stringify(rows))
}

export function assertWorktree(tree: ExecutionWorktree) {
  if (metadata(tree) !== tree.metadata || indexSeal(tree.privateDir) !== tree.index) throw denied()
}

/** Bind an execution to the user's actual branch (including detached HEAD)
 * and staged entries. A stat-cache refresh of the main index is harmless.
 * No working files, diffs or filters are involved in these reads. */
export function originDigest(root: string, repo: WorkspaceGit) {
  if (!repo.head || !repo.privateId || !repo.commonId || repo.top !== canonical(root)) throw denied()
  noLock(repo)
  const ref = worktreeCommand(root, ['rev-parse', '--symbolic-full-name', 'HEAD'])
  if (!ref || /[\r\n]/.test(ref)) throw denied()
  const index = repo.index ?? workspaceSha(worktreeCommand(root, ['ls-files', '--stage', '-z']))
  noLock(repo)
  return workspaceSha(JSON.stringify([repo.commonId, repo.privateId, repo.head, ref, index]))
}

/** Check at lifecycle boundaries, never on the per-tool hot path. */
export function assertWorktreeOrigin(root: string, expected?: string, surveyed?: WorkspaceGit) {
  if (expected === undefined) return
  if (originDigest(root, surveyed ?? inspectWorkspaceGit(root, undefined, true)) !== expected)
    throw new ClusterError(409, 'workspace_changed', '原项目的 Git 仓库、分支、提交或暂存内容已改变。已保留工作树，请重新核对版本。')
}

// Git for Windows can unregister the tree and remove its marker, then fail
// to remove the empty directory. Never retry Git or clean up a replacement.
function finishRemoval(tree: ExecutionWorktree, check: () => void) {
  check()
  checkedDirectory(tree.commonDir, tree.commonId)
  checkedDirectory(join(tree.commonDir, 'worktrees'))
  checkedDirectory(dirname(tree.directory), tree.parentId)
  if (!absent(tree.privateDir)) throw denied()
  if (absent(tree.directory)) return
  // A just-closed Windows handle may still be pending. Retry only opening
  // the exact object on ERROR_SHARING_VIOLATION, for at most 310 ms.
  let held
  for (let delay = 10; ; delay *= 2) {
    try { held = pin(tree.directory, tree.directoryId, true, true); break }
    catch (error) {
      if (delay > 160 || (error as { win32Code?: number }).win32Code !== 32) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
    }
  }
  try {
    check()
    checkedDirectory(dirname(tree.directory), tree.parentId)
    checkedDirectory(tree.commonDir, tree.commonId)
    if (readdirSync(tree.directory).length || !absent(tree.privateDir)) throw denied()
    held.remove()
  } finally { held.close() }
  if (!absent(tree.directory)) throw denied()
}

function administer<T>(store: Store, grant: GitGrant, removing: ExecutionWorktree | undefined,
  action: (repo: WorkspaceGit, issue: (directory: string, args: WorktreeCommand, input?: Buffer) => void) => T) {
  const root = workspaceRoot(grant.root, true)
  const valid = () => grant.valid() && checkedDirectory(root) === grant.rootId
  if (store.db.isTransaction || !grant.manage || !grant.key || !grant.authorization || !grant.owner ||
      !grant.projectId || !grant.commonId || !valid()) throw denied()
  const repo = inspectWorkspaceGit(root, undefined, true)
  if (!repo.head || repo.top !== root || repo.commonId !== grant.commonId) throw denied()
  assertGitIdle(store, scope(grant))
  const c = resourcesFor(store), resources = [gitResource(repo, 'admin')]
  if (removing) resources.push(gitResource({ ...repo, privateId: removing.privateId }, 'private'))
  const lease = c.acquire({ key: 'git-tree:' + randomUUID(), root, claims: [], resources, mode: 'host',
    owner: grant.owner, projectId: grant.projectId, authorization: grant.authorization,
    reason: removing ? '注销已封存的 Git 工作树。' : '登记独立 Git 工作树。' }, valid)
  let pending = false
  try {
    noLock(repo)
    return action(repo, (directory, args, input) => {
      c.assert(lease)
      if (!valid()) throw denied()
      checkedDirectory(repo.commonDir!, repo.commonId)
      checkedDirectory(repo.privateDir!, repo.privateId)
      checkedDirectory(join(repo.commonDir!, 'worktrees'))
      noLock(repo)
      const token = 'git:' + randomUUID()
      c.tool(lease, token, true)
      pending = true
      worktreeCommand(directory, args, input, removing && process.platform === 'win32' && process.arch === 'x64'
        ? () => finishRemoval(removing, () => { c.assert(lease); if (!valid()) throw denied() }) : undefined)
      c.tool(lease, token, false)
      pending = false
    })
  } finally { c.finish(lease, pending) }
}

export function createWorktree(store: Store, grant: GitGrant, directory: string, head: string, origin: string,
  native: { commit: string; checkout: (tree: ExecutionWorktree) => void }): ExecutionWorktree {
  const target = canonical(directory), parent = workspaceRoot(dirname(target), true), parentId = checkedDirectory(parent)
  const policy = executionPolicy(store, grant.projectId)
  if (!policy || policy.owner !== grant.owner || policy.rootId !== grant.rootId || !oid.test(head) ||
      basename(target) !== 'tree' || !absent(target) || isWithin(grant.root, target) || store.get(record(grant))) throw denied()
  return administer(store, grant, undefined, (repo, issue) => {
    if (head !== repo.head || isWithin(dirname(repo.commonDir!), target)) throw denied()
    if (!oid.test(native.commit) || native.commit.length !== head.length) throw denied()
    head = native.commit
    assertWorktreeOrigin(repo.top!, origin, repo)
    checkedDirectory(parent, parentId)
    const entry: Registration = { operation: 'execution', state: 'started', phase: 'issuing', owner: grant.owner,
      projectId: grant.projectId, authorization: grant.authorization, managedTree: target, head }
    store.set(record(grant), entry)
    issue(repo.top!, ['worktree', 'add', '--detach', '--no-checkout', '--', target, head])
    const linked = inspectWorkspaceGit(target, undefined, true)
    if (linked.head !== head || linked.commonId !== repo.commonId || linked.privateId === repo.privateId ||
        linked.top !== target || !linked.privateId || !linked.privateDir || !linked.commonDir || !linked.commonId) throw denied()
    const tree: ExecutionWorktree = { directory: target, directoryId: checkedDirectory(target), parentId,
      root: repo.top!, rootId: grant.rootId, head, origin, privateDir: linked.privateDir, privateId: linked.privateId,
      commonDir: linked.commonDir, commonId: linked.commonId, markerId: workspaceObjectId(join(target, '.git')),
      metadata: '', index: '' }
    tree.metadata = metadata(tree)
    issue(target, ['read-tree', head])
    if (!grant.valid()) throw denied()
    native.checkout(tree)
    tree.index = indexSeal(tree.privateDir)
    assertWorktree(tree)
    store.set(record(grant), { ...entry, state: 'released', phase: 'registered', tree })
    return tree
  })
}

/** Never use --force or prune. After the caller has collected the sealed files,
 * mark the absent files sparse in just this private index. Emptying it instead
 * would stage deletions and make Git refuse to remove the worktree. */
export function removeWorktree(store: Store, tree: ExecutionWorktree, grant: GitGrant) {
  const saved = store.get<Registration>(record(grant))
  if (saved?.operation !== 'execution' || saved.phase !== 'registered' || saved.owner !== grant.owner ||
      saved.authorization !== grant.authorization || saved.projectId !== grant.projectId ||
      JSON.stringify(saved.tree) !== JSON.stringify(tree) || canonical(grant.root) !== tree.root ||
      grant.rootId !== tree.rootId || grant.commonId !== tree.commonId) throw denied()
  administer(store, grant, tree, (repo, issue) => {
    const empty = () => {
      const names = readdirSync(tree.directory)
      return names.length === 1 && names[0] === '.git'
    }
    if (repo.privateId === tree.privateId || repo.commonDir !== tree.commonDir || !empty()) throw denied()
    assertWorktree(tree)
    const names = worktreeCommand(tree.directory, ['ls-files', '--cached', '-z'])
    store.set(record(grant), { ...saved, state: 'started', phase: 'removing' })
    if (names) issue(tree.directory, ['update-index', '--skip-worktree', '-z', '--stdin'], Buffer.from(names))
    if (metadata(tree) !== tree.metadata || !empty()) throw denied()
    issue(tree.root, ['worktree', 'remove', '--', tree.directory])
    if (!absent(tree.directory) || !absent(tree.privateDir)) throw denied()
    store.set(record(grant), { ...saved, phase: 'removed' })
  })
}
