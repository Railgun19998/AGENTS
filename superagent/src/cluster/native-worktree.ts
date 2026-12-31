/** Native Git execution. The original worktree and index remain untouched.
 * Only immutable Git objects are shared, never an extra filesystem baseline. */
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { Store } from '../app/store.ts'
import { fingerprint, isWithin, locateFile } from './file-storage.ts'
import { ClusterError } from './model.ts'
import { checkedDirectory, changedWorkspace, workspaceObjectId, workspaceRoot, workspaceSha, type WorkspaceManifest, type WorkspaceScanCache } from './workspace-files.ts'
import { inspectWorkspaceGit, nativeGitCommand, type GitGrant } from './workspace-git.ts'
import { denied, sensitiveWorkspaceBytes, workspacePath } from './workspace-inputs.ts'
import { assertWorktree, assertWorktreeOrigin, createWorktree, originDigest, type ExecutionWorktree } from './workspace-worktree.ts'

const object = (s: string) => {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s)) throw changedWorkspace()
  return s
}
const key = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path
const split = (text: string) => text.split('\0').filter(Boolean)
const missing = (path: string) => !lstatSync(path, { throwIfNoEntry: false })
const pathName = (path: string) => {
  if (path === '.' || workspacePath(path) !== path) throw denied()
  return path
}
type Index = { gitDir: string; objects: string; index: string }
type NativeBase = { head: string; origin: string; commit: string }
type Entry = { oid: string; mode: string; bytes: number }

/** Isolate Git settings as well as the index. User .gitattributes may name
 * arbitrary filters, custom merge drivers, encodings or line ending rules. */
function withIndex<T>(common: string, hash: string, action: (getIndex: () => Index) => T, privateIndex?: string) {
  const objects = join(common, 'objects')
  checkedDirectory(objects)
  let active: Index | undefined, gitDir: string | undefined, id: string | undefined
  function getIndex() {
    if (active) return active
    gitDir = mkdtempSync(join(tmpdir(), 'agents-index-'))
    id = checkedDirectory(gitDir)
    nativeGitCommand(gitDir, ['init', '--bare', '--quiet', '--template=', '--object-format=' +
      (object(hash).length === 40 ? 'sha1' : 'sha256'), '--', '.'])
    // --template= omits info/. Only this private repository gets these rules.
    mkdirSync(join(gitDir, 'info'), { recursive: true })
    writeFileSync(join(gitDir, 'info', 'attributes'), '* !filter !merge !working-tree-encoding -ident -text !eol !crlf\n', { flag: 'wx' })
    return active = { gitDir, objects, index: privateIndex ?? join(gitDir, 'index') }
  }
  try { return action(getIndex) }
  finally {
    if (gitDir && id) {
      if (dirname(gitDir) !== tmpdir() || !basename(gitDir).startsWith('agents-index-')) throw denied()
      checkedDirectory(gitDir, id)
      rmSync(gitDir, { recursive: true, force: true, maxRetries: 3 })
    }
  }
}

/** ls-tree reads Git metadata only. Never ask Git to walk all untracked paths
 * of the user's project, even if the controller sent ".". */
function entries(root: string, commit: string, source = false) {
  const files = new Map<string, Entry>()
  let omitted = false
  const raw = nativeGitCommand(root, ['ls-tree', '-rlz', '--full-tree', object(commit)]).output
  for (const row of split(raw)) {
    const tab = row.indexOf('\t'), path = row.slice(tab + 1)
    const [mode, kind, oid, bytes] = row.slice(0, tab).split(/ +/)
    if (source && (kind !== 'blob' || mode === '120000')) { omitted = true; continue }
    if (!mode || !['100644', '100755'].includes(mode) || kind !== 'blob' || !oid ||
        !Number.isSafeInteger(Number(bytes)) || Number(bytes) < 0 || files.has(path)) throw denied()
    try { pathName(path) } catch (e) {
      if (!source) throw e
      omitted = true
      continue
    }
    files.set(path, { mode, oid: object(oid), bytes: Number(bytes) })
  }
  return { files, omitted }
}

function parents(root: string, path: string, existing: WorkspaceManifest) {
  const added: WorkspaceManifest = Object.create(null)
  for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
    const name = path.slice(0, i), dir = join(root, name)
    const previous = existing[name]
    if (previous) {
      if (previous.kind !== 'directory' || workspaceObjectId(dir) !== previous.objectId) throw changedWorkspace()
    } else {
      const id = checkedDirectory(dir)
      added[name] = { kind: 'directory', bytes: 0, sha256: '', objectId: id, mode: lstatSync(dir).mode & 0o777 }
    }
    if (!missing(join(dir, '.git'))) throw denied()
  }
  return added
}

function read(root: string, name: string, hash: string, manifest: WorkspaceManifest,
  accept?: (entry: Entry, chunks: Buffer[], fd: number) => void, omitSensitive = false) {
  const path = join(root, pathName(name))
  if (!isWithin(root, path)) throw denied()
  const initial = lstatSync(path, { bigint: true })
  if (!initial.isFile() || initial.nlink !== 1n || !Number.isSafeInteger(Number(initial.size))) throw denied()
  const same = (s: typeof initial) => s.isFile() && initial.dev === s.dev && initial.ino === s.ino &&
    initial.size === s.size && initial.mtimeNs === s.mtimeNs && initial.ctimeNs === s.ctimeNs &&
    initial.mode === s.mode && s.nlink === 1n
  const added = parents(root, name, manifest)
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    if (!same(fstatSync(fd, { bigint: true }))) throw changedWorkspace()
    const sha = createHash('sha256'), blob = createHash(hash.length === 40 ? 'sha1' : 'sha256')
    const chunks: Buffer[] = [], bytes = Number(initial.size)
    blob.update('blob ' + bytes + '\0')
    let tail = Buffer.alloc(0)
    for (let start = 0; start < bytes;) {
      const buf = Buffer.allocUnsafe(Math.min(bytes - start, 1024 * 1024))
      const count = readSync(fd, buf, 0, buf.length, start)
      if (!count) throw changedWorkspace()
      const part = buf.subarray(0, count)
      if (sensitiveWorkspaceBytes(name, tail.length ? Buffer.concat([tail, part]) : part)) {
        if (omitSensitive) return
        throw denied()
      }
      tail = part.subarray(-4096)
      sha.update(part)
      blob.update(part)
      if (accept && bytes <= 8 * 1024 ** 2) chunks.push(part)
      start += count
    }
    const mode = Number(initial.mode & 0o777n)
    const item = { oid: blob.digest('hex'), mode: mode & 0o111 ? '100755' : '100644', bytes }
    if (!same(fstatSync(fd, { bigint: true }))) throw changedWorkspace()
    accept?.(item, chunks, fd)
    const objectId = workspaceObjectId(path)
    if (!same(fstatSync(fd, { bigint: true })) || !same(lstatSync(path, { bigint: true }))) throw changedWorkspace()
    Object.assign(manifest, added)
    manifest[name] = { kind: 'file', objectId, bytes, mode, sha256: sha.digest('hex') }
    return item
  } finally { closeSync(fd) }
}

export function nativeManifest(root: string, commit: string): WorkspaceManifest {
  const id = checkedDirectory(root), manifest: WorkspaceManifest = Object.create(null)
  for (const [name, expected] of entries(root, commit).files) {
    if (missing(join(root, name))) throw changedWorkspace()
    const actual = read(root, name, commit, manifest)
    if (!actual || actual.oid !== expected.oid || actual.bytes !== expected.bytes ||
        process.platform !== 'win32' && actual.mode !== expected.mode) throw changedWorkspace()
  }
  checkedDirectory(root, id)
  return manifest
}

/** Observe the known Git paths, including planned creations and removals.
 * A missing path must stay missing. Never enumerate neighbors in the project. */
export function nativeObserved(root: string, paths: Iterable<string>, cache?: WorkspaceScanCache): WorkspaceManifest {
  const result: WorkspaceManifest = Object.create(null), id = checkedDirectory(root)
  const selected = new Set(paths)
  for (const name of selected) {
    const slash = name.lastIndexOf('/')
    if (slash !== -1) selected.add(name.slice(0, slash))
  }
  for (const name of [...selected].sort()) {
    const path = join(root, pathName(name)), slash = name.lastIndexOf('/')
    if (slash !== -1) {
      const parent = result[name.slice(0, slash)]
      if (!parent) continue
      if (parent.kind !== 'directory') throw changedWorkspace()
    }
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!stat) continue
    const mode = Number(stat.mode & 0o777n)
    if (stat.isDirectory()) {
      const objectId = checkedDirectory(path)
      if (!missing(join(path, '.git'))) throw denied()
      result[name] = { kind: 'directory', bytes: 0, sha256: '', objectId, mode }
      continue
    }
    if (!stat.isFile() || stat.nlink !== 1n) throw denied()
    const objectId = workspaceObjectId(path), old = cache?.get(path)
    if (old && old.entry.objectId === objectId && old.stat.size === stat.size &&
        old.stat.ctimeNs === stat.ctimeNs && old.stat.mtimeNs === stat.mtimeNs && old.stat.mode === stat.mode) {
      result[name] = old.entry
      continue
    }
    const { bytes, sha256 } = fingerprint(locateFile(root, name).path)
    const entry = { kind: 'file' as const, objectId, bytes, mode, sha256 }
    if (workspaceObjectId(path) !== objectId) throw changedWorkspace()
    result[name] = entry
    cache?.set(path, { stat, entry })
  }
  checkedDirectory(root, id)
  return result
}

const caches = ['node_modules', '__pycache__', '.gradle', '.next', '.cache', '.venv', '.pytest_cache', '.runtime', '.tools']
function inputNames(root: string, base: Map<string, Entry>, inputs: string[], writes: string[], staged: string) {
  const paths = new Set(base.keys())
  for (const row of split(staged)) {
    const name = row.slice(row.indexOf('\t') + 1)
    if (!/^100(?:644|755) [0-9a-f]+ 0\t/.test(row)) {
      if (/^(?:120000|160000) /.test(row)) continue
      throw changedWorkspace()
    }
    try { paths.add(pathName(name)) } catch { /* Never include restricted paths. */ }
  }
  for (const name of untrackedNames(root, [...inputs, ...writes])) paths.add(name)
  return [...paths].sort()
}

function untrackedNames(root: string, inputs: readonly string[]) {
  const paths = new Set<string>()
  const explicit = [...new Set(inputs.map(workspacePath).filter(p => p !== '.'))]
  // A positive, literal pathspec is mandatory. Negative-only pathspecs would
  // silently turn an empty request into an unbounded untracked-file search.
  for (let cursor = 0; cursor < explicit.length;) {
    const batch: string[] = []
    let length = 0
    do {
      const path = explicit[cursor++]!
      batch.push(':(literal)' + path)
      length += path.length + 16
    } while (cursor < explicit.length && length + explicit[cursor]!.length < 20000)
    const listed = nativeGitCommand(root, ['--no-literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--',
      ...batch, ':(exclude,glob)**/.*/**', ...caches.map(dir => ':(exclude,glob)**/' + dir + '/**')]).output
    for (const name of split(listed)) {
      if (name.endsWith('/')) continue
      try { paths.add(pathName(name)) } catch { /* Do not expose credentials to a worktree. */ }
    }
  }
  return [...paths].sort()
}

/** Check only additional, explicit inputs. Skip previously reviewed names and
 * apply the same sensitive-content exclusion as initial Git admission. */
export function nativeUntracked(root: string, inputs: readonly string[], known?: (name: string) => boolean) {
  const files: WorkspaceManifest = Object.create(null)
  return untrackedNames(root, inputs).filter(name => !known?.(name) && !!read(root, name, '', files, undefined, true))
}

function commitTree(root: string, index: Index, tree: string, parents: string[]) {
  return object(nativeGitCommand(root, ['commit-tree', object(tree), ...parents.flatMap(p => ['-p', object(p)]),
    '-m', 'AGENTS private worktree'], index).output)
}

/** Batch *only* checked bytes as raw Git blobs, never instructions or names
 * from a project. No user branch, index, ref, hook, filter or textconv. */
function capture(root: string, common: string, head: string, writes: string[], source?: { inputs: string[], staged: string }, skipVerificationScratch = false) {
  const original = !!source, manifest: WorkspaceManifest = Object.create(null)
  const { files: previous, omitted } = entries(root, head, original)
  // The private tree is already isolated. Its own ignore rules must never
  // conceal new unauthorized files or credentials written by an executor.
  const names = source ? inputNames(root, previous, source.inputs, writes, source.staged) :
    split(nativeGitCommand(root, ['ls-files', '--cached', '--others', '-z']).output)
  const allowed = writes.map(workspacePath).map(key)
  const permits = (name: string) => allowed.some(p => p === '.' || p === key(name) || key(name).startsWith(p + '/'))
  return withIndex(common, head, getIndex => {
    const rows: string[] = [], seen = new Set<string>()
    let batch: Buffer[] = [], pending: string[] = [], size = 0, changed = omitted
    const flush = () => {
      if (!pending.length) return
      batch.push(Buffer.from('done\n'))
      const written = nativeGitCommand(root, ['fast-import', '--quiet', '--done'], getIndex(), Buffer.concat(batch)).output
      if (written.split(/\r?\n/).join(',') !== pending.join(',')) throw changedWorkspace()
      batch = []
      pending = []
      size = 0
    }
    for (const name of names) {
      if (skipVerificationScratch && key(name).startsWith('.agents-verify/') && !previous.has(name)) continue
      if (seen.has(key(name))) throw denied()
      const path = join(root, pathName(name))
      if (missing(path)) continue
      const before = previous.get(name)
      const item = read(root, name, head, manifest, (file, chunks, fd) => {
        if (process.platform === 'win32' && before) file.mode = before.mode
        if (before?.oid === file.oid && before.mode === file.mode) return
        if (!original && !permits(name)) throw denied()
        changed = true
        if (before?.oid === file.oid) return
        if (file.bytes && !chunks.length) {
          const stored = nativeGitCommand(root, ['hash-object', '-w', '--no-filters', '--stdin'], { ...getIndex(), inputFd: fd }).output
          if (file.oid !== stored) throw changedWorkspace()
        } else {
          const mark = pending.push(file.oid)
          batch.push(Buffer.from('blob\nmark :' + mark + '\ndata ' + file.bytes + '\n'), ...chunks,
            Buffer.from('\nget-mark :' + mark + '\n'))
          if ((size += file.bytes) >= 8 * 1024 ** 2 || mark >= 1000) flush()
        }
      }, original)
      if (!item) continue
      seen.add(key(name))
      rows.push(item.mode + ' ' + item.oid + '\t' + name + '\0')
    }
    if (!original) {
      for (const name of previous.keys()) if (!seen.has(key(name)) && !permits(name)) throw denied()
    } else {
      for (const name of writes.map(workspacePath)) if (name !== '.' && !missing(join(root, name)) &&
          !manifest[name] && !lstatSync(join(root, name)).isDirectory()) throw denied()
    }
    if (!changed && previous.size === seen.size) return { commit: head, manifest, changes: [] }
    const index = getIndex()
    flush()
    if (rows.length) nativeGitCommand(root, ['update-index', '-z', '--index-info'], index, Buffer.from(rows.join('')))
    const tree = object(nativeGitCommand(root, ['write-tree'], index).output)
    const commit = commitTree(root, index, tree, [head])
    const changes = original ? [] : nativeDiff(root, head, commit)
    if (!original && changes.some(p => !permits(p))) throw denied()
    return { commit, manifest, changes }
  })
}

export function nativeBase(root: string, inputPaths: string[] = ['.'], writes: string[] = []) {
  root = workspaceRoot(root, true)
  const repo = inspectWorkspaceGit(root, undefined, true)
  if (!repo.head || !repo.commonDir || repo.top !== root) throw denied()
  const staged = nativeGitCommand(root, ['ls-files', '--stage', '-z']).output
  const origin = originDigest(root, { ...repo, index: workspaceSha(staged) })
  const { commit, manifest } = capture(root, repo.commonDir, repo.head, writes, { inputs: inputPaths, staged })
  assertWorktreeOrigin(root, origin)
  return { head: repo.head, origin, commit, manifest }
}

export function nativeCheckout(store: Store, grant: GitGrant, directory: string, base: NativeBase) {
  return createWorktree(store, grant, directory, base.head, base.origin, { commit: base.commit,
    checkout(tree) {
      withIndex(tree.commonDir, tree.head, getIndex => {
        nativeGitCommand(tree.directory, ['checkout-index', '--all'], getIndex())
      }, join(tree.privateDir, 'index'))
    } })
}

export function nativeSnapshot(tree: ExecutionWorktree, writes: string[], skipVerificationScratch = false) {
  assertWorktree(tree)
  // Verification and publication cannot introduce changes. Check the actual
  // checkout against its commit without writing a Git object or temporary index.
  if (!writes.length) {
    const extra = nativeGitCommand(tree.directory, ['ls-files', '--others', '-z']).output
    if (split(extra).some(name => !skipVerificationScratch || !key(name).startsWith('.agents-verify/'))) throw denied()
    const manifest = nativeManifest(tree.directory, tree.head)
    assertWorktree(tree)
    return { commit: tree.head, changes: [], manifest }
  }
  const result = capture(tree.directory, tree.commonDir, tree.head, writes, undefined, skipVerificationScratch)
  assertWorktree(tree)
  return result
}

export function nativeDiff(root: string, base: string, tip: string) {
  return split(nativeGitCommand(root, ['diff-tree', '-r', '--no-commit-id', '--no-renames', '--name-only', '--no-ext-diff',
    '--no-textconv', '-z', object(base), object(tip)]).output).map(pathName).sort()
}

export function nativeMerge(root: string, base: string, left: string, right: string): { commit?: string; conflicts: string[] } {
  const repo = inspectWorkspaceGit(root, undefined, true)
  if (!repo.commonDir) throw denied()
  return withIndex(repo.commonDir, base, getIndex => {
    const index = getIndex()
    const result = nativeGitCommand(root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z',
      '--merge-base=' + object(base), object(left), object(right)], index)
    const [tree, ...files] = split(result.output)
    if (result.conflict) {
      if (!files.length) throw new ClusterError(409, 'workspace_changed', 'Git 无法确认合并冲突路径，保留现有工作树。')
      return { conflicts: files.map(pathName) }
    }
    if (!tree || files.length) throw changedWorkspace()
    return { commit: commitTree(root, index, tree, [...new Set([left, right])]), conflicts: [] }
  })
}
