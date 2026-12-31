/** Real local Git, synthetic repositories, a private ledger and no model or service calls.
 * node --experimental-transform-types scripts/verify-execution-worktree.mjs --synthetic */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, ftruncateSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { resolve, join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Store } from '../src/app/store.ts'
import { workspaceObjectId } from '../src/cluster/workspace-files.ts'
import { approveProjectGit, previewProjectGit, executionPolicy } from '../src/cluster/workspace-git.ts'
import { assertWorktree } from '../src/cluster/workspace-worktree.ts'
import { prepareWorkspace, transitionWorkspace, recycleWorkspace, recoverWorkspaces, loadWorkspace } from '../src/cluster/workspace-store.ts'

assert.deepEqual(process.argv.slice(2), ['--synthetic'])
const area = realpathSync.native(resolve(dirname(fileURLToPath(import.meta.url)), '../../.cache'))
const run = mkdtempSync(join(area, 'worktree-smoke-'))
console.log('Isolated worktree run', run)
const root = join(run, 'project'), host = join(run, 'host')
const nullFile = process.platform === 'win32' ? 'NUL' : '/dev/null'
const bin = process.platform === 'win32' ? resolve(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe') : '/usr/bin/git'
function git(cwd, ...args) {
  assert.ok(realpathSync.native(cwd).toLowerCase().startsWith((run + (process.platform === 'win32' ? '\\' : '/')).toLowerCase()))
  return execFileSync(bin, ['--no-optional-locks', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
    '-c', 'user.name=fixture', '-c', 'user.email=f@example.invalid', '-c', 'core.hooksPath=' + nullFile,
    '-c', 'core.autocrlf=false', ...args], { cwd, windowsHide: true, encoding: 'utf8', env: {
      PATH: dirname(bin), SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: nullFile, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' } }).trim()
}
for (const dir of [root, host]) {
  mkdirSync(dir)
  git(dir, 'init', '--quiet', '--template=')
}
const binary = Buffer.from([0x80, 0xff, 0x00, 0x0a, 0x00])
// Cross the 16 MiB checkout batch threshold. The original and execution
// trees must be independently writable, while clean base bytes stay in Git.
const largeBlob = Buffer.alloc(17 * 1024 ** 2, 0x80)
const inputs = { 'ordinary.bin': binary, 'dirty.txt': 'hello\n', 'empty.txt': '', 'large.bin': largeBlob }
for (const [file, bytes] of Object.entries(inputs)) writeFileSync(join(root, file), bytes)
git(root, 'add', '--', ...Object.keys(inputs))
git(root, 'commit', '-qm', 'initial')
writeFileSync(join(root, 'dirty.txt'), 'staged\n')
git(root, 'add', '--', 'dirty.txt')
writeFileSync(join(root, 'dirty.txt'), 'dirty\n')
const head = git(root, 'rev-parse', 'HEAD')
const index = readFileSync(join(root, '.git', 'index'))
const db = join(host, '.local-cluster', 'data', 'db.sqlite')
let store = new Store(db)
const owner = 'test', projectId = 'smoke'
function management(action = 'manage') {
  const req = { action, expected_version: 1, files: [] }
  const actor = { actor: owner, idempotency_key: randomUUID() }
  const { basis } = previewProjectGit(store, projectId, req, actor)
  approveProjectGit(store, projectId, { ...req, basis, approved: true }, actor)
}
function selectedBaseline() {
  const id = 'new-project', project = join(run, id), src = join(project, 'src')
  mkdirSync(src, { recursive: true })
  store.cluster.projects.add({ id, name: id, owner, working_directory: project, created_at: new Date().toISOString() })
  const actor = () => ({ actor: owner, idempotency_key: randomUUID() })
  const init = { action: 'init', files: [], expected_version: 1 }, caller = actor()
  const preview = previewProjectGit(store, id, init, caller)
  approveProjectGit(store, id, { ...init, basis: preview.basis, approved: true }, caller)
  const request = files => ({ action: 'initial', files, expected_version: 1 })
  const check = files => previewProjectGit(store, id, request(files), actor())
  writeFileSync(join(project, '.gitignore'), 'ignored/\n')
  writeFileSync(join(src, '.gitignore'), '*.tmp\n')
  writeFileSync(join(src, 'main.txt'), 'approved\n')
  writeFileSync(join(src, 'private.tmp'), 'local cache\n')
  writeFileSync(join(src, 'secret-data.txt'), 'protected name\n')
  writeFileSync(join(src, 'settings'), 'password=synthetic\n')
  writeFileSync(join(src, 'original'), 'two names\n')
  linkSync(join(src, 'original'), join(src, 'alias'))
  symlinkSync(src, join(project, 'redirect'), process.platform === 'win32' ? 'junction' : 'dir')
  for (const dir of ['dist', 'ignored', 'nested']) {
    mkdirSync(join(project, dir))
    writeFileSync(join(project, dir, 'main.txt'), 'excluded\n')
  }
  git(join(project, 'nested'), 'init', '--quiet', '--template=')
  const handles = []
  const large = (name, size) => {
    const fd = openSync(join(project, name), 'wx')
    handles.push(fd)
    ftruncateSync(fd, size)
    return name
  }
  try {
    const huge = large('src/huge.bin', 65 * 1024 ** 2)
    for (const blocked of ['dist/main.txt', 'ignored/main.txt', 'nested/main.txt', 'redirect/main.txt',
      'src', 'src/alias', 'src/private.tmp', 'src/settings', 'src/secret-data.txt', 'src/../main.txt', 'src/missing.txt'])
      assert.throws(() => check(['src/main.txt', blocked]), undefined, blocked)
    assert.throws(() => check([huge]), { code: 'workspace_limit' })
    const inputs = Array.from({ length: 5 }, (_, i) => large('part' + i, 13 * 1024 ** 2))
    assert.throws(() => check(inputs), { code: 'workspace_limit' })
    const selection = ['src/main.txt'], approval = check(selection)
    assert.deepEqual(approval.files.map(f => f.path), selection)
    approveProjectGit(store, id, { ...request(selection), basis: approval.basis, approved: true }, actor())
    assert.equal(git(project, 'ls-tree', '-r', '--name-only', 'HEAD'), 'src/main.txt')
    assert.equal(git(project, 'ls-files', '--stage'), '')
    assert.equal(fstatSync(handles[0]).size, 65 * 1024 ** 2)
    console.log('PASS: initial selection excludes large siblings and refuses aliases, ignores, secrets, nested repos and budget violations.')
  } finally {
    for (const fd of handles) { ftruncateSync(fd, 0); closeSync(fd) }
  }
}
try {
  selectedBaseline()
  store.cluster.projects.add({ id: projectId, name: 'test', owner, working_directory: root, created_at: new Date().toISOString() })
  management()
  const key = 'workspace-policy:' + projectId
  const old = store.get(key)
  delete old.executionWorktrees
  store.set(key, old)
  assert(!executionPolicy(store, projectId))
  management()
  assert.equal(store.get(key).tree.id, old.tree.id)
  const auth = executionPolicy(store, projectId)
  const input = { root, projectId, owner, nativeGit: true, worktreeGrant: auth.authorization, key: 'one', authorization: 'abc', valid: () => true, writes: ['.'] }
  const registration = git(root, 'worktree', 'list', '--porcelain')
  for (const legacy of [{ worktreeGrant: false }, { nativeGit: undefined }, { worktreeGrant: undefined }])
    assert.throws(() => prepareWorkspace(store, { ...input, key: 'legacy', ...legacy }), { code: 'workspace_git_scope' })
  assert.equal(git(root, 'worktree', 'list', '--porcelain'), registration)
  const w = prepareWorkspace(store, input)
  assert(w.worktree)
  assertWorktree(w.worktree)
  assert.equal(w.native.head, head)
  assert.equal(git(w.directory, 'rev-parse', 'HEAD'), w.native.commit)
  assert.equal(git(w.directory, 'show', 'HEAD:dirty.txt'), 'dirty')
  assert.equal(git(w.directory, 'show', ':dirty.txt'), 'dirty')
  assert.equal(realpathSync.native(git(w.directory, 'rev-parse', '--show-toplevel')), realpathSync.native(w.directory))
  assert.deepEqual(readFileSync(join(root, '.git', 'index')), index)
  const originalBytes = Object.values(w.baseline).reduce((n, item) => n + item.bytes, 0)
  assert.deepEqual(readdirSync(dirname(w.directory)), ['tree'])
  assert.equal(w.bytes, originalBytes)
  assert.notEqual(w.baseline['large.bin'].objectId, workspaceObjectId(join(w.directory, 'large.bin')))
  assert.deepEqual(readFileSync(join(w.directory, 'large.bin')), largeBlob)
  console.log('PASS: legacy grants rejected, Git-only checkout bytes', w.bytes)
  assert.deepEqual(readFileSync(join(w.directory, 'ordinary.bin')), binary)
  assert.equal(readFileSync(join(w.directory, 'dirty.txt'), 'utf8'), 'dirty\n')
  assert.equal(git(w.directory, 'rev-parse', 'HEAD:ordinary.bin'), git(root, 'rev-parse', 'HEAD:ordinary.bin'))
  assert.equal(git(w.directory, 'rev-parse', 'HEAD:large.bin'), git(root, 'rev-parse', 'HEAD:large.bin'))
  assert.notEqual(git(w.directory, 'rev-parse', 'HEAD:dirty.txt'), git(root, 'rev-parse', 'HEAD:dirty.txt'))
  const other = prepareWorkspace(store, { ...input, key: 'two' })
  assert.notEqual(w.worktree.privateDir, other.worktree.privateDir)
  assert.equal(w.worktree.commonDir, other.worktree.commonDir)
  store.close()
  store = new Store(db)
  recoverWorkspaces(store)
  assert.equal(loadWorkspace(store, w.id).state, 'ready')
  const lock = join(other.worktree.privateDir, 'index.lock')
  writeFileSync(lock, 'external lock', { flag: 'wx' })
  assert.throws(() => assertWorktree(other.worktree))
  renameSync(lock, join(run, 'owner-lock'))
  assertWorktree(other.worktree)
  const marker = join(w.directory, '.git')
  renameSync(marker, join(run, 'marked'))
  writeFileSync(marker, readFileSync(join(run, 'marked')), { flag: 'wx' })
  assert.throws(() => assertWorktree(w.worktree))
  renameSync(marker, join(run, 'replacement'))
  renameSync(join(run, 'marked'), marker)
  assertWorktree(w.worktree)
  management('disable')
  assert.throws(() => prepareWorkspace(store, { ...input, key: 'three' }))
  for (const work of [w, other]) {
    transitionWorkspace(store, work.id, 'stopped')
    assert.equal(transitionWorkspace(store, work.id, 'delivered').state, 'delivered')
    assert.equal(recycleWorkspace(store, work.id).state, 'recycled')
    assert(!existsSync(work.directory))
    assert(!existsSync(work.worktree.privateDir))
    assert.deepEqual(readFileSync(join(root, '.git', 'index')), index)
  }
  assert.equal(git(root, 'worktree', 'list', '--porcelain').split(/^worktree /m).length - 1, 2)
  assert.equal(git(root, 'rev-parse', 'HEAD'), head)
  assert.equal(readFileSync(join(root, 'dirty.txt'), 'utf8'), 'dirty\n')
  console.log('PASS: owner upgrade, detached execution, raw binary and dirty baselines, restart, locks, gitfile replacement and scoped collection.')
} finally { store.close() }
