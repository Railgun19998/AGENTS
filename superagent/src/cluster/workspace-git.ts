/** Host-only Git view, owner consent and the project registration used by execution worktrees. */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { canonical, isWithin } from './file-storage.ts'
import { ClusterError, type CommandIdentity } from './model.ts'
import { resourceClaims, resourcesFor } from './resource-coordinator.ts'
import { normalizeWorkspaceInputs, outputDirectory, workspaceSelection } from './workspace-inputs.ts'
import { checkedDirectory, checkedWorkspaceFile, workspaceObjectId, workspacePath, workspaceRoot, workspaceSha } from './workspace-files.ts'

type GitResult = { code: number, stdout: string, noRepo?: boolean }
export type GitDriver = (root: string, args: string[], stdin?: Buffer) => GitResult
export interface WorkspaceGit {
  kind: 'absent' | 'empty' | 'repository' | 'enclosed' | 'unavailable'
  top?: string
  privateDir?: string
  commonDir?: string
  privateId?: string
  commonId?: string
  head?: string
  index?: string
  staged?: Record<string, string>
  committed?: Record<string, string>
  ignored: string[]
}
const denied = () => new ClusterError(409, 'workspace_git_scope', 'Git 项目根、登记、锁、权限或预期版本不能确认。已保留现场。')
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const folder = (path: string) => {
  if (!isAbsolute(path) || /^[/\\]{2}/.test(path)) throw denied()
  checkedDirectory(path)
  return canonical(path)
}
interface GitPlumbing {
  gitDir?: string
  objects?: string
  index?: string
  inputFd?: number
}
function runGit(root: string, args: string[], stdin?: Buffer, maxBuffer = 16 * 1024 ** 2, isolated?: GitPlumbing) {
  const bin = process.platform === 'win32' ? resolve(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe') : '/usr/bin/git'
  const nullFile = process.platform === 'win32' ? 'NUL' : '/dev/null'
  const flags = ['--no-pager', '--no-optional-locks', '--literal-pathspecs', '--no-replace-objects',
    '-c', 'core.hooksPath=' + nullFile, '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
    '-c', 'core.attributesFile=' + nullFile, '-c', 'core.excludesFile=' + nullFile, '-c', 'maintenance.auto=false',
    '-c', 'gc.auto=0', '-c', 'protocol.allow=never', '-c', 'commit.gpgSign=false', '-c', 'submodule.recurse=false',
    '-c', 'core.longpaths=true', '-c', 'core.splitIndex=false', '-c', 'worktree.useRelativePaths=false']
  return spawnSync(bin, [...flags, ...args], { cwd: root, windowsHide: true, input: stdin, maxBuffer,
    stdio: [isolated?.inputFd ?? 'pipe', 'pipe', 'pipe'],
    timeout: 120_000, env: { SystemRoot: process.env.SystemRoot, PATH: dirname(bin), GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: nullFile, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C',
      GIT_AUTHOR_NAME: 'AGENTS', GIT_COMMITTER_NAME: 'AGENTS', GIT_AUTHOR_EMAIL: 'local@invalid', GIT_COMMITTER_EMAIL: 'local@invalid',
      ...(isolated?.gitDir && { GIT_DIR: isolated.gitDir, GIT_WORK_TREE: root, GIT_INDEX_FILE: isolated.index,
        GIT_OBJECT_DIRECTORY: isolated.objects, GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z' }) } })
}
/** Host-only plumbing. Native staging uses a throwaway Git directory, with no
 * user hooks, clean/smudge filters, merge drivers, or access to the user index. */
export function nativeGitCommand(root: string, args: string[], isolated?: GitPlumbing, input?: Buffer) {
  const read = ['ls-tree', 'ls-files', 'diff-tree'].includes(args[0]!) ||
    args[0] === '--no-literal-pathspecs' && args[1] === 'ls-files'
  if (!read && args[0] !== 'init' && (!isolated?.gitDir || !isolated.objects || !isolated.index ||
      !['hash-object', 'fast-import', 'update-index', 'write-tree', 'commit-tree', 'checkout-index', 'merge-tree'].includes(args[0]!)))
    throw denied()
  const result = runGit(root, args, input, 128 * 1024 ** 2, isolated)
  if (result.error || result.signal || result.status !== 0 && !(args[0] === 'merge-tree' && result.status === 1)) throw denied()
  const output = result.stdout.toString('utf8')
  if (output.includes('\uFFFD')) throw denied()
  return { output: output.replace(/[\r\n]+$/, ''), conflict: result.status === 1 }
}
const git: GitDriver = (root, args, stdin) => {
  const result = runGit(root, args, stdin)
  if (result.error && (result.error as NodeJS.ErrnoException).code === 'ENOENT') return { code: -1, stdout: '' }
  if (result.error || result.signal || result.status === null) throw denied()
  return { code: result.status, stdout: result.stdout.toString('utf8'), noRepo: result.status === 128 &&
    /^fatal: not a git repository/.test(result.stderr.toString('utf8')) }
}

export type WorktreeCommand = ['worktree', 'add', '--detach', '--no-checkout', '--', string, string] |
  ['read-tree', string] | ['ls-files', '--cached', '-z'] | ['update-index', '--skip-worktree', '-z', '--stdin'] |
  ['rev-parse', '--symbolic-full-name', 'HEAD'] | ['ls-files', '--stage', '-z'] |
  ['worktree', 'remove', '--', string]
export function worktreeCommand(root: string, args: WorktreeCommand, input?: Buffer, checkRemoval?: () => void) {
  const result = git(root, args, input)
  if (args[0] === 'worktree' && args[1] === 'remove' && result.code === 255 && checkRemoval) {
    checkRemoval()
    return ''
  }
  return ok(result)
}
function ok(result: GitResult) {
  if (result.code || result.stdout.includes('\uFFFD')) throw denied()
  return result.stdout.replace(/[\r\n]+$/, '')
}
function parseFiles(output: string, include?: (path: string) => boolean) {
  const files: Record<string, string> = Object.create(null)
  for (const row of output.split('\0').filter(Boolean)) {
    const index = row.indexOf('\t')
    if (index < 0) throw denied()
    const path = row.slice(index + 1)
    if (include && !include(path)) continue
    try { workspacePath(path) } catch { continue }
    const record = row.slice(0, index)
    // Unmerged indexes can list multiple stages for one name.
    if (!/^[0-7]{6} (?:[a-z]+ )?[0-9a-f]{40,64}(?: [0-3])?$/.test(record)) throw denied()
    files[path] = [files[path], record].filter(Boolean).join('|')
  }
  return files
}
/** No implicit index refresh, diff filters, status helpers, remote fetch, Git hook or model-supplied argument. */
export function inspectWorkspaceGit(directory: string, driver: GitDriver = git, identityOnly = false,
  initialFiles?: readonly string[], inputPaths?: readonly string[]): WorkspaceGit {
  const root = workspaceRoot(directory, true)
  const marker = lstatSync(join(root, '.git'), { throwIfNoEntry: false })
  if (marker && !marker.isDirectory()) {
    if (!marker.isFile() || marker.nlink !== 1 || marker.size > 4096) throw denied()
    const value = readFileSync(join(root, '.git'), 'utf8').trim()
    if (!/^gitdir: [^\r\n]+$/.test(value) || /^[/\\]{2}/.test(value.slice(8))) throw denied()
    folder(resolve(root, value.slice(8)))
  }
  // A registered tree is checked several times per dispatch. Resolve the three
  // locations with a single Git process, preserving the injected probe contract.
  const combined = driver === git && !!marker
  const probe = driver(root, combined ?
    ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir'] :
    ['rev-parse', '--show-toplevel'])
  if (probe.code === -1) return { kind: 'unavailable', ignored: [] }
  if (probe.noRepo && !marker) return { kind: 'absent', ignored: [] }
  const locations = ok(probe).split(/\r?\n/)
  if (locations.length !== (combined ? 3 : 1)) throw denied()
  const top = folder(locations[0]!)
  if (top !== root) return { kind: 'enclosed', top, ignored: [] }
  const read = (...args: string[]) => ok(driver(root, args))
  const privateDir = folder(locations[1] ?? read('rev-parse', '--absolute-git-dir'))
  const commonDir = folder(locations[2] ?? read('rev-parse', '--path-format=absolute', '--git-common-dir'))
  if (driver === git) {
    if (!marker || basename(commonDir) !== '.git' || (marker.isDirectory() && commonDir !== join(root, '.git'))) throw denied()
    // A linked tree must have a matching backlink. A .git file alone gives no management authority.
    if (privateDir !== commonDir) {
      if (dirname(privateDir) !== join(commonDir, 'worktrees')) throw denied()
      const backlink = readFileSync(join(privateDir, 'gitdir'), 'utf8').trim()
      if (!isAbsolute(backlink) || canonical(backlink) !== join(root, '.git')) throw denied()
    } else if (privateDir !== join(root, '.git')) throw denied()
  }
  const hash = driver(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])
  if (hash.code !== 0 && hash.code !== 1) throw denied()
  const head = hash.code === 0 ? ok(hash) : undefined
  if (head && !oid.test(head)) throw denied()
  if (identityOnly) return { kind: head ? 'repository' : 'empty', top, privateDir, commonDir, head, ignored: [],
    privateId: workspaceObjectId(privateDir), commonId: workspaceObjectId(commonDir) }
  const index = read('ls-files', '--stage', '-z')
  if (initialFiles?.length) {
    for (const name of initialFiles)
      if (name === '.' || workspacePath(name) !== name || fileInSubrepo(root, name)) throw denied()
    // check-ignore takes literal filenames, but rejects Git's global literal
    // pathspec mode. Send only canonical, NUL-separated names over stdin.
    const status = driver(root, ['--no-literal-pathspecs', 'check-ignore', '--no-index', '-z', '--stdin'],
      Buffer.from(initialFiles.join('\0') + '\0'))
    if (status.code !== 1 || status.stdout) throw denied()
  }
  // Keep the complete index fingerprint for origin checks. Bound directory
  // traversal and blob enumeration to literal pathspecs, in Windows-sized batches.
  const paths = inputPaths && normalizeWorkspaceInputs(inputPaths)
  const selected = (...args: string[]) => {
    if (!paths || paths.includes('.')) return read(...args)
    let result = '', batch: string[] = [], length = 0
    for (const path of paths) {
      if (length + path.length > 24000) {
        result += read(...args, '--', ...batch)
        batch = []
        length = 0
      }
      batch.push(path)
      length += path.length + 3
    }
    return result + read(...args, '--', ...batch)
  }
  const ignored = initialFiles ? [] :
    selected('ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z').split('\0').filter(Boolean)
  const include = workspaceSelection(paths)
  return { kind: head ? 'repository' : 'empty', top, privateDir, commonDir, head, ignored,
    privateId: workspaceObjectId(privateDir), commonId: workspaceObjectId(commonDir), index: workspaceSha(index),
    committed: head && !initialFiles ? parseFiles(selected('ls-tree', '-r', '--full-tree', '-z', head), include) : {},
    staged: parseFiles(index, include) }
}

/** Only this module derives these private names. They are invalid in the public resource schema. */
export function gitResource(repo: WorkspaceGit, op: 'admin' | 'maintenance' | 'private' | 'ref', ref?: string) {
  if (!repo.commonId || !repo.privateId || op === 'ref' && !ref) throw denied()
  const suffix = op === 'private' ? 'private-' + workspaceSha(repo.privateId) : op === 'ref' ? 'ref-' + workspaceSha(ref!) : op
  return 'git:' + workspaceSha(repo.commonId) + ':' + suffix
}
export interface GitGrant {
  root: string
  rootId: string
  key: string
  owner: string
  projectId: string
  authorization: string
  valid: () => boolean
  init?: boolean
  commonId?: string
  manage?: boolean
  initial?: { ref: string, files: { path: string, sha256: string, objectId: string }[], empty?: true }
  gitCheckpoint?: (phase: 'reserved' | 'registered') => void
}
type GitOperation = { kind: 'init' } | { kind: 'initial' } |
  { kind: 'update', ref: string, from: string, to: string } | { kind: 'detached', head: string, parent: string, parentId: string }
type GitIntent = { id: string; key: string; state: 'started' | 'released'; operation: string; rootId: string;
  projectId: string; authorization: string; commonId?: string; managedTree?: string; result?: string;
  phase?: 'reserved' | 'issuing' | 'registered' | 'not-started' | 'completed'; treeId?: string; head?: string; parentId?: string }

/** A reservation alone cannot have issued a command. A detached result can be recognized only
 * from its persisted full identity and Git backlink. Never replay an interrupted Git invocation. */
export function recoverWorkspaceGit(store: Store) {
  for (const key of store.keys('workspace-git:')) {
    const row = store.get<GitIntent>(key)
    if (row?.state !== 'started' || row.operation !== 'detached' || !row.managedTree || !row.parentId ||
        basename(row.managedTree) !== 'managed-' + row.id) continue
    try {
      checkedDirectory(dirname(row.managedTree), row.parentId)
      if (row.phase === 'reserved' && !lstatSync(row.managedTree, { throwIfNoEntry: false })) {
        store.set(key, { ...row, state: 'released', phase: 'not-started' })
      } else if (row.phase === 'registered' && row.treeId && row.head && row.result && row.commonId) {
        checkedDirectory(row.managedTree, row.treeId)
        const tree = inspectWorkspaceGit(row.managedTree, undefined, true)
        if (tree.head === row.head && tree.privateId === row.result && tree.commonId === row.commonId &&
          git(row.managedTree, ['symbolic-ref', '-q', 'HEAD']).code === 1) store.set(key, { ...row, state: 'released' })
      }
    } catch { /* Unreadable metadata or a changed directory must remain protected. */ }
  }
}
function noParentRepository(root: string) {
  for (let parent = root; ; parent = dirname(parent)) {
    if (lstatSync(join(parent, '.git'), { throwIfNoEntry: false })) throw denied()
    if (dirname(parent) === parent) return
  }
}
export function noLock(repo: WorkspaceGit) {
  if (repo.privateDir && ['index.lock', 'HEAD.lock'].some(name => existsSync(join(repo.privateDir!, name))) ||
      repo.commonDir && ['config.lock', 'packed-refs.lock'].some(name => existsSync(join(repo.commonDir!, name)))) throw denied()
}
/** Scope contains only a fixed prefix and a root digest. Avoid loading every historical
 * registration on each checkout, including all the previously collected worktrees. */
export function assertGitIdle(store: Store, scope: string) {
  if (store.db.prepare("SELECT 1 FROM kv WHERE key GLOB ? AND value ->> '$.state' IS NOT 'released' LIMIT 1")
      .get(scope + '*')) throw denied()
}
function checkedHash(value: string) {
  if (!oid.test(value)) throw denied()
  return value
}
const products = /^(?:node_modules|\.pnpm-store|\.cache|\.turbo|\.gradle|\.next|\.venv|\.agents-verify|venv|__pycache__|\.pytest_cache|\.mypy_cache|.*\.log)$/i
const initialLimits = { maxBytes: 64 * 1024 ** 2, maxFileBytes: 16 * 1024 ** 2 }
/** An empty baseline or explicitly approved path/object/digest triples in an empty repository.
 * Plumbing bypasses clean filters, attributes, the primary index and implicit directory traversal. */
function initialCommit(root: string, grant: NonNullable<GitGrant['initial']>, write: (args: string[], data?: Buffer) => string) {
  if ((grant.empty === true) !== (grant.files.length === 0) || grant.files.length > 1024 ||
      !/^refs\/heads\/[a-zA-Z0-9_-]+$/.test(grant.ref)) throw denied()
  let available = initialLimits.maxBytes
  const entries = grant.files.map(item => {
    const name = workspacePath(item.path)
    if (name !== item.path || name === '.' || fileInSubrepo(root, name)) throw denied()
    const file = checkedWorkspaceFile(join(root, name), Math.min(available, initialLimits.maxFileBytes))
    available -= file.data.length
    if (file.sensitive || workspaceSha(file.data) !== item.sha256 || workspaceObjectId(join(root, name)) !== item.objectId) throw denied()
    return { name, mode: file.stat.mode & 0o111n ? '100755' : '100644', data: file.data }
  })
  function tree(prefix: string): string {
    const rows: string[] = []
    const names = new Set(entries.filter(file => file.name.startsWith(prefix)).map(file => file.name.slice(prefix.length).split('/')[0]!))
    for (const name of [...names].sort()) {
      const file = entries.find(entry => entry.name === prefix + name)
      const hash = file ? checkedHash(write(['hash-object', '--no-filters', '-w', '--stdin'], file.data)) : tree(prefix + name + '/')
      rows.push((file ? file.mode + ' blob ' : '040000 tree ') + hash + '\t' + name + '\0')
    }
    return checkedHash(write(['mktree', '-z'], Buffer.from(rows.join(''))))
  }
  return checkedHash(write(['commit-tree', tree(''), '-m', 'Approved local project baseline']))
}
function fileInSubrepo(root: string, name: string) {
  let directory = root
  for (const part of name.split('/').slice(0, -1)) {
    directory = join(directory, part)
    if (!isWithin(root, directory) || !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return true
    checkedDirectory(directory)
    if (lstatSync(join(directory, '.git'), { throwIfNoEntry: false })) return true
  }
  return false
}

/** Privileged host operation, separate from prepareWorkspace and from formal delivery.
 * Unknown command outcomes stay recorded and never trigger an automatic retry. */
export function manageWorkspaceGit(store: Store, grant: GitGrant, op: GitOperation, driver: GitDriver = git) {
  const root = workspaceRoot(grant.root, true)
  const valid = () => !!grant.authorization && !!grant.owner && !!grant.projectId && !!grant.key && grant.valid() &&
    checkedDirectory(root) === grant.rootId
  if (store.db.isTransaction || !valid()) throw denied()
  const selected = op.kind === 'initial' ? grant.initial?.files.map(file => file.path) : []
  const repo = inspectWorkspaceGit(root, driver, false, selected)
  const init = op.kind === 'init'
  const scope = 'workspace-git:' + workspaceSha(grant.rootId) + ':'
  const record = scope + workspaceSha(grant.key)
  const prior = store.get<GitIntent>(record)
  const identity = workspaceSha(JSON.stringify([grant.owner, grant.projectId, grant.authorization, op, grant.initial]))
  if (prior) {
    if (prior.key !== identity || prior.state !== 'released' || prior.phase === 'not-started') throw denied()
    return prior
  }
  assertGitIdle(store, scope)
  if (init) {
    if (!grant.init || repo.kind !== 'absent') throw denied()
    noParentRepository(root)
  } else {
    if (repo.top !== root || !grant.commonId || grant.commonId !== repo.commonId) throw denied()
    if (op.kind === 'initial') {
      if (!grant.initial || repo.kind !== 'empty' || repo.index !== workspaceSha('') ||
          grant.initial.ref !== ok(driver(root, ['symbolic-ref', 'HEAD']))) throw denied()
    } else if (!grant.manage || repo.kind !== 'repository') throw denied()
  }
  const c = resourcesFor(store)
  const resources = init ? ['git:' + workspaceSha(grant.rootId) + ':admin'] :
    [op.kind === 'update' ? gitResource(repo, 'ref', op.ref) : gitResource(repo, 'admin')]
  const lease = c.acquire({ key: 'git-op:' + identity, root, claims: resourceClaims(root, init ? ['.'] : [],
    op.kind === 'initial' ? grant.initial?.files.map(f => f.path) : []), resources, mode: 'host', projectId: grant.projectId,
    authorization: grant.authorization, owner: grant.owner, reason: '核对宿主管理的 Git 操作。' }, valid)
  const intent: GitIntent = { id: randomUUID(), key: identity, state: 'started', operation: op.kind, rootId: grant.rootId,
    authorization: grant.authorization, commonId: repo.commonId, projectId: grant.projectId }
  let pending = false
  try {
    noLock(repo)
    if (op.kind === 'detached') {
      const area = workspaceRoot(op.parent, true)
      if (checkedDirectory(area) !== op.parentId || isWithin(root, area) || op.head !== repo.head) throw denied()
      const admin = join(repo.commonDir!, 'worktrees')
      if (lstatSync(admin, { throwIfNoEntry: false })) checkedDirectory(admin)
      intent.managedTree = join(area, 'managed-' + intent.id)
      if (existsSync(intent.managedTree)) throw denied()
      intent.parentId = op.parentId
      intent.head = op.head
      intent.phase = 'reserved'
      store.set(record, intent)
      grant.gitCheckpoint?.('reserved')
    }
    if (op.kind === 'update' && (!/^refs\/agents\/[A-Za-z0-9_-]+$/.test(op.ref) ||
      !oid.test(op.to) || !oid.test(op.from) || op.from.length !== op.to.length)) throw denied()
    const write = (args: string[], input?: Buffer) => {
      c.assert(lease)
      if (!valid()) throw denied()
      const observed = inspectWorkspaceGit(root, driver, false, selected)
      if (init) {
        if (observed.kind !== 'absent') throw denied()
        noParentRepository(root)
      } else if (observed.top !== root || observed.commonId !== repo.commonId || observed.privateId !== repo.privateId ||
          observed.head !== repo.head || observed.index !== repo.index) throw denied()
      noLock(observed)
      const token = 'git:' + randomUUID()
      if (intent.managedTree) {
        checkedDirectory(dirname(intent.managedTree), intent.parentId)
        if (lstatSync(intent.managedTree, { throwIfNoEntry: false })) throw denied()
      }
      intent.phase = 'issuing'
      store.set(record, intent)
      c.tool(lease, token, true)
      pending = true
      const result = driver(root, args, input)
      c.tool(lease, token, false)
      pending = false
      return ok(result)
    }
    if (init) {
      write(['init', '--quiet', '--template=', '--', '.'])
      const observed = inspectWorkspaceGit(root, driver, true)
      if (observed.top !== root || observed.kind !== 'empty') throw denied()
      intent.commonId = observed.commonId
    } else if (op.kind === 'initial') {
      const hash = initialCommit(root, grant.initial!, write)
      if (ok(driver(root, ['symbolic-ref', 'HEAD'])) !== grant.initial!.ref) throw denied()
      write(['update-ref', '--no-deref', grant.initial!.ref, hash, '0'.repeat(hash.length)])
      if (inspectWorkspaceGit(root, driver, true).head !== hash) throw denied()
      intent.result = hash
    } else if (op.kind === 'update') {
      write(['update-ref', '--no-deref', op.ref, op.to, op.from])
      if (ok(driver(root, ['rev-parse', '--verify', op.ref])) !== op.to) throw denied()
      intent.result = op.to
    } else {
      write(['worktree', 'add', '--detach', '--no-checkout', '--', intent.managedTree!, checkedHash(op.head)])
      const detached = inspectWorkspaceGit(intent.managedTree!, driver, true)
      if (detached.head !== op.head || detached.commonId !== repo.commonId || detached.privateId === repo.privateId ||
          driver(intent.managedTree!, ['symbolic-ref', '-q', 'HEAD']).code !== 1) throw denied()
      intent.result = detached.privateId
      intent.treeId = checkedDirectory(intent.managedTree!)
      intent.phase = 'registered'
      store.set(record, intent)
      grant.gitCheckpoint?.('registered')
    }
    if (op.kind !== 'detached') intent.phase = 'completed'
    intent.state = 'released'
    store.set(record, intent)
    return intent
  } finally { c.finish(lease, pending) }
}

const previewInput = z.object({
  action: z.enum(['init', 'initial', 'manage', 'disable']),
  expected_version: z.number().int().positive(),
  files: z.array(z.string().min(1).max(512)).max(128),
}).strict()
const confirmInput = previewInput.extend({ basis: z.string().regex(/^[0-9a-f]{64}$/), approved: z.literal(true) })
export type GitPreviewInput = z.infer<typeof previewInput>
export type GitApprovalInput = z.infer<typeof confirmInput>
export interface GitPreview {
  action: GitPreviewInput['action']
  basis: string
  head?: string
  ref?: string
  files: { path: string, sha256: string }[]
}
interface GitPolicy {
  revision: number
  owner: string
  rootId: string
  authorization: string
  tree?: GitIntent
  executionWorktrees?: true
}
const policyKey = (projectId: string) => 'workspace-policy:' + projectId
const consentKey = (owner: string, key: string) => 'workspace-consent:' + workspaceSha(JSON.stringify([owner, key]))

/** Prior releases authorized a version anchor only. Their receipts never confer execution rights. */
export function executionPolicy(store: Store, id: string) {
  const policy = store.get<GitPolicy>(policyKey(id))
  if (!policy?.executionWorktrees || !policy.tree) return
  const { authorization, owner, rootId } = policy
  return { authorization, owner, rootId }
}

function registrationArea(store: Store, root: string, repo: WorkspaceGit) {
  if (store.path === ':memory:') throw denied()
  const parent = workspaceRoot(resolve(dirname(store.path)), true)
  // A host data directory may live inside an unrelated checkout, never in the project being managed.
  if (isWithin(root, parent) || parent.split(sep).includes('.git') ||
      existsSync(join(parent, '.git')) || repo.commonDir && isWithin(dirname(repo.commonDir), parent)) throw denied()
  return { parent, parentId: checkedDirectory(parent) }
}

/** Bind the whole controller operation before owner review. No repository path, file list,
 * branch or Git command is supplied by the model. An empty tree leaves the main index intact. */
export function projectWorktreeSetup(store: Store, id: string, owner: string) {
  const p = store.cluster.projects.get(id)
  if (!owner || p?.owner !== owner || p.deleted_at || !p.working_directory || p.environment?.kind === 'docker') throw denied()
  const root = workspaceRoot(p.working_directory, true), rootId = checkedDirectory(root)
  const policy = store.get<GitPolicy>(policyKey(id))
  if (policy && (policy.owner !== owner || policy.rootId !== rootId)) throw denied()
  const repo = inspectWorkspaceGit(root, undefined, false, [])
  const anchor = projectGitAnchor(store, id, owner, rootId, repo)
  const enabled = !!anchor?.executionWorktrees
  const branch = repo.privateDir ? git(root, ['symbolic-ref', '-q', 'HEAD']) : undefined
  const ref = branch && branch.code !== 1 ? ok(branch) : undefined
  const empty = repo.kind === 'empty'
  const blocked = repo.kind === 'enclosed' ? '项目位于上级仓库内，不能在此自动建仓。'
    : repo.kind === 'unavailable' ? '本机 Git 不可用。'
    : empty && (repo.index !== workspaceSha('') || !ref || !/^refs\/heads\/[a-zA-Z0-9_-]+$/.test(ref) ||
        ok(git(root, ['for-each-ref', '--count=1', '--format=%(refname)'])))
      ? '仓库已有暂存、其他引用或分支状态异常，不能自动创建首个提交。' : undefined
  const status = { repository: repo.kind, head: repo.head, worktree_enabled: enabled, blocked }
  const external = !!repo.commonDir && !isWithin(root, repo.commonDir)
  const binding = workspaceSha(JSON.stringify([id, owner, p.version, rootId, policy?.revision, repo.kind,
    repo.commonId, repo.privateId, repo.head, repo.index, ref]))
  function preview() {
    if (blocked || enabled) throw denied()
    assertGitIdle(store, 'workspace-git:' + workspaceSha(rootId) + ':')
    noLock(repo)
    if (repo.kind === 'absent') noParentRepository(root)
    const area = registrationArea(store, root, repo)
    const basis = workspaceSha(JSON.stringify([binding, area]))
    const reason = (repo.kind === 'absent' ? '初始化本地 Git 仓库并创建空基线提交。' :
      empty ? '创建空基线提交。' : '复用现有提交。') +
      '在当前项目启用 Git Worktree，用于后续新的隔离执行。保留工作文件和暂存区，不推送，不变更已批准的任务。' +
      (external ? '项目为关联工作树，将登记到项目外的共享 Git 目录。' : '')
    return { basis, reason, cwd: root, ...(external && { common_directory: repo.commonDir }) }
  }
  function enable(key: string, basis: string, live: () => void) {
    const current = () => {
      live()
      const fresh = store.cluster.projects.get(id)
      return !!fresh && !fresh.deleted_at && fresh.owner === owner && fresh.version === p!.version &&
        fresh.working_directory === p!.working_directory && checkedDirectory(root) === rootId &&
        store.get<GitPolicy>(policyKey(id))?.revision === policy?.revision
    }
    if (!key || !current() || projectWorktreeSetup(store, id, owner).preview().basis !== basis) throw denied()
    const grant = { root, rootId, owner, authorization: basis, projectId: id, valid: current }
    let head = repo.head, commonId = repo.commonId
    if (repo.kind === 'absent') {
      const created = manageWorkspaceGit(store, { ...grant, key: key + ':init', init: true }, { kind: 'init' })
      commonId = created.commonId
    }
    if (!head) {
      const branchName = ref ?? ok(git(root, ['symbolic-ref', 'HEAD']))
      if (ok(git(root, ['for-each-ref', '--count=1', '--format=%(refname)']))) throw denied()
      const initial = manageWorkspaceGit(store, { ...grant, key: key + ':initial', commonId,
        initial: { ref: branchName, files: [], empty: true } }, { kind: 'initial' })
      head = initial.result
    }
    const actor = { actor: owner, idempotency_key: key + ':manage' }
    const request = { action: 'manage' as const, expected_version: p!.version ?? 1, files: [] }
    const target = projectPlan(store, id, request, actor)
    if (!current() || target.repo.head !== head || target.repo.commonId !== commonId ||
        target.repo.index !== (repo.index ?? workspaceSha('')) ||
        workspaceSha(JSON.stringify([binding, { parent: target.parent, parentId: target.parentId }])) !== basis) throw denied()
    approveProjectGit(store, id, { ...request, basis: target.preview.basis, approved: true }, actor)
    return projectWorktreeSetup(store, id, owner).status
  }
  // Report only this call's durable receipts. An interrupted Git write or a
  // registered tree without a confirmed policy must never be replayed.
  function interrupted(key: string) {
    const step = (name: string) => store.get<GitIntent>('workspace-git:' + workspaceSha(rootId) + ':' + workspaceSha(name))
    const init = step(key + ':init'), initial = step(key + ':initial'), manage = step(consentKey(owner, key + ':manage'))
    const initialized = init?.state === 'released', empty_commit = initial?.state === 'released'
    const unknown = !!manage || [init, initial].some(s => s?.state === 'started')
    if (!unknown && !initialized && !empty_commit) return
    const confirmed = (initialized ? '已初始化本地仓库。' : '') + (empty_commit ? '已创建空基线提交。' : '')
    return { state: unknown ? 'unknown' as const : 'failed' as const, code: unknown ? 'git_unconfirmed' : 'git_partial',
      ...(initialized && { initialized }), ...(empty_commit && { empty_commit }),
      reason: confirmed + (unknown ? '后续 Git 操作结果无法确认。' : '工作树启用未完成。') + '请先核对项目状态，勿自动重试。' }
  }
  return { status, external, preview, enable, interrupted }
}

/** No path or identity is accepted from an Agent. The project must be open, owned and unchanged. */
function projectPlan(store: Store, id: string, request: GitPreviewInput, caller: CommandIdentity) {
  const p = store.cluster.projects.get(id)
  if (!caller.actor || !caller.idempotency_key || !p?.working_directory || p.deleted_at ||
      p.owner !== caller.actor || (p.version ?? 1) !== request.expected_version || p.environment?.kind === 'docker') throw denied()
  const root = workspaceRoot(p.working_directory, true), rootId = checkedDirectory(root)
  const policy = store.get<GitPolicy>(policyKey(id))
  const action = request.action
  const repo: WorkspaceGit = action === 'disable' ? { kind: 'absent', ignored: [] } :
    inspectWorkspaceGit(root, undefined, false, request.files)
  if (action !== 'initial' && request.files.length || action === 'init' && repo.kind !== 'absent' ||
      action === 'initial' && (repo.kind !== 'empty' || !request.files.length || repo.index !== workspaceSha(''))) throw denied()
  if (action === 'init') noParentRepository(root)
  let parent: string | undefined, parentId: string | undefined
  if (action === 'manage') {
    if (repo.kind !== 'repository' || policy?.executionWorktrees) throw denied()
    const area = registrationArea(store, root, repo)
    parent = area.parent
    if (policy?.tree) projectGitAnchor(store, id, p.owner, rootId, repo)
    parentId = area.parentId
  }
  const ref = action === 'initial' ? ok(git(root, ['symbolic-ref', 'HEAD'])) : undefined
  if (ref && !/^refs\/heads\/[a-zA-Z0-9_-]+$/.test(ref)) throw denied()
  // Only owner-selected paths are eligible for an initial commit. Check the exact
  // spelling at each level so aliases and short names cannot bypass the filters.
  let available = initialLimits.maxBytes
  const files = request.files.map(path => {
    const parents = new Map<string, string>()
    let current = root
    for (const part of path.split('/')) {
      parents.set(current, checkedDirectory(current))
      if (products.test(part) || outputDirectory.test(part) || !readdirSync(current).includes(part)) throw denied()
      current = join(current, part)
    }
    const file = checkedWorkspaceFile(current, Math.min(available, initialLimits.maxFileBytes))
    if (file.sensitive) throw denied()
    available -= file.data.length
    for (const [dir, identity] of parents) checkedDirectory(dir, identity)
    return { path, sha256: workspaceSha(file.data), objectId: workspaceObjectId(current) }
  })
  if (new Set(files.map(f => f.objectId)).size !== files.length) throw denied()
  const basis = workspaceSha(JSON.stringify([id, rootId, p.owner, request, policy?.revision ?? 0, repo.commonId,
    repo.privateId, repo.head, repo.index, parentId, ref, files,
    ...(action === 'manage' ? ['execution-worktrees-v1', policy?.tree?.id] : [])]))
  const preview: GitPreview = { action, basis, head: repo.head, ref, files: files.map(({ path, sha256 }) => ({ path, sha256 })) }
  return { root, rootId, policy, repo, files, parent, parentId, preview }
}

export function previewProjectGit(store: Store, id: string, body: unknown, caller: CommandIdentity) {
  return projectPlan(store, id, previewInput.parse(body), caller).preview
}

/** Owner-only management command. A preview can authorize just one operation on its pinned inputs. */
export function approveProjectGit(store: Store, id: string, body: unknown, caller: CommandIdentity) {
  const { approved, basis, ...request } = confirmInput.parse(body)
  const key = consentKey(caller.actor, caller.idempotency_key)
  const receipt = store.get<{ hash: string; action: GitPreviewInput['action'] }>(key)
  const hash = workspaceSha(JSON.stringify([id, request, basis]))
  if (!approved || !caller.idempotency_key || !caller.actor || store.db.isTransaction) throw denied()
  if (receipt) {
    if (hash !== receipt.hash) throw denied()
    return { action: receipt.action }
  }
  const { root, rootId, policy, repo, files, parent, parentId, preview } = projectPlan(store, id, request, caller)
  if (basis !== preview.basis) throw denied()
  const valid = () => {
    const p = store.cluster.projects.get(id)
    return !!p?.working_directory && p.owner === caller.actor && !p.deleted_at && canonical(p.working_directory) === root &&
      (p.version ?? 1) === request.expected_version && store.get<GitPolicy>(policyKey(id))?.revision === policy?.revision
  }
  const grant: GitGrant = { root, rootId, key, projectId: id, authorization: basis, owner: caller.actor, commonId: repo.commonId, valid }
  const next: GitPolicy = { revision: (policy?.revision ?? 0) + 1, owner: caller.actor, authorization: basis, rootId }
  if (request.action === 'init') manageWorkspaceGit(store, { ...grant, init: true }, { kind: 'init' })
  if (request.action === 'initial')
    manageWorkspaceGit(store, { ...grant, initial: { files, ref: preview.ref! } }, { kind: 'initial' })
  if (request.action === 'manage') {
    next.tree = policy?.tree ?? manageWorkspaceGit(store, { ...grant, manage: true },
      { kind: 'detached', head: repo.head!, parent: parent!, parentId: parentId! })
    next.executionWorktrees = true
  }
  store.atomic(() => {
    if (!valid()) throw denied()
    store.set(policyKey(id), next)
    store.set(key, { hash, action: request.action })
  })
  return { action: request.action }
}

/** The persistent project anchor is never given to an executor. Each execution gets its own private index. */
export function projectGitAnchor(store: Store, id: string, owner: string, rootId: string, repo?: WorkspaceGit) {
  const policy = store.get<GitPolicy>(policyKey(id))
  const tree = policy?.tree
  if (!tree) return
  if (policy.owner !== owner || policy.rootId !== rootId || !repo?.commonId || tree.commonId !== repo.commonId ||
      !tree.managedTree || !tree.treeId || !tree.result || tree.state !== 'released') throw denied()
  checkedDirectory(tree.managedTree, tree.treeId)
  const actual = inspectWorkspaceGit(tree.managedTree, undefined, true)
  if (actual.privateId !== tree.result || actual.commonId !== repo.commonId || actual.head !== tree.head ||
      git(tree.managedTree, ['symbolic-ref', '-q', 'HEAD']).code !== 1) throw denied()
  return { registration: tree.id, head: tree.head, authorization: policy.authorization, executionWorktrees: policy.executionWorktrees }
}
