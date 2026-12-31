/** Run using node --experimental-transform-types scripts/verify-worktree-merge.mjs --synthetic.
 * All Git mutations, SQLite data, edits and publication stay in a new generated project. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync,
  unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Store } from '../src/app/store.ts'
import { canonical } from '../src/cluster/file-storage.ts'
import { approveProjectGit, inspectWorkspaceGit, previewProjectGit } from '../src/cluster/workspace-git.ts'
import { workspaceSha } from '../src/cluster/workspace-files.ts'
import { getIntegration, integrateWorkspaces, publicationCurrent, recordAcceptance } from '../src/cluster/workspace-integration.ts'
import { publishIntegration, recoverIntegrations } from '../src/cluster/workspace-publish.ts'
import { loadWorkspace, prepareWorkspace, transitionWorkspace } from '../src/cluster/workspace-store.ts'

assert.deepEqual(process.argv.slice(2), ['--synthetic'])
const source = resolve(fileURLToPath(new URL('..', import.meta.url)))
assert.equal(basename(source), 'superagent')
const area = join(dirname(source), '.cache')
if (!existsSync(area)) mkdirSync(area)
assert.ok(lstatSync(area).isDirectory() && canonical(realpathSync.native(area)) === canonical(area))
const run = mkdtempSync(join(area, 'worktree-merge-')), root = join(run, 'project')
mkdirSync(root)
console.log('Isolated run', run)
assert.equal(inspectWorkspaceGit(root).kind, 'absent')
const store = new Store(join(run, 'data', 'synthetic.sqlite'))
const owner = 'synthetic-owner', projectId = 'synthetic-project'
const valid = () => canonical(realpathSync.native(root)) === canonical(root) && dirname(root) === run
const write = (directory, path, content) => writeFileSync(join(directory, path), content)
const read = (directory, path) => readFileSync(join(directory, path), 'utf8')
// Simulate an independent editor using Git, without the host command driver.
function editor(...args) {
  assert.ok(valid() && lstatSync(join(root, '.git')).isDirectory())
  const bin = process.platform === 'win32' ? resolve(process.env.ProgramFiles, 'Git/cmd/git.exe') : '/usr/bin/git'
  const empty = process.platform === 'win32' ? 'NUL' : '/dev/null'
  return execFileSync(bin, ['--no-optional-locks', '-c', 'core.hooksPath=' + empty, '-c', 'core.fsmonitor=false',
    '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'user.name=Editor', '-c', 'user.email=test@invalid', ...args],
  { cwd: root, windowsHide: true, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, PATH: dirname(bin),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: empty, GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0' } }).trim()
}
const stagedState = () => ({
  head: editor('rev-parse', 'HEAD'),
  branch: editor('symbolic-ref', 'HEAD'),
  index: workspaceSha(readFileSync(join(root, '.git', 'index'))),
  staged: editor('ls-files', '--stage', '-z'),
})
function approve(action, files = []) {
  const caller = { actor: owner, idempotency_key: action }, request = { action, files, expected_version: 1 }
  const { basis } = previewProjectGit(store, projectId, request, caller)
  approveProjectGit(store, projectId, { ...request, basis, approved: true }, caller)
  return basis
}

let ignored
try {
  store.cluster.projects.add({ id: projectId, owner, name: 'merge fixture', working_directory: root, created_at: new Date().toISOString() })
  approve('init')
  // Separate independent edits by context lines. Git reports adjacent lines
  // as one hunk, so the overlap check below deliberately uses the same line.
  const clean = 'first\nleft\nmiddle\nright\nlast\n'
  const dirty = 'first\r\nleft\r\n未暂存\r\nright\r\nlast\r\n'
  const tracked = ['clean.txt', 'dirty.txt', 'deleted.txt', '.gitignore']
  write(root, 'clean.txt', clean)
  write(root, 'dirty.txt', 'first\ncommitted\nlast\n')
  write(root, 'deleted.txt', 'original\n')
  write(root, '.gitignore', 'excluded.bin\n')
  approve('initial', tracked)
  write(root, 'dirty.txt', 'first\nstaged\nlast\n')
  assert.ok(valid())
  editor('add', '--', ...tracked)
  write(root, 'dirty.txt', dirty)
  write(root, 'untracked.txt', 'new input')
  unlinkSync(join(root, 'deleted.txt'))
  ignored = openSync(join(root, 'excluded.bin'), 'wx')
  ftruncateSync(ignored, 65 * 1024 * 1024)
  const original = stagedState(), repo = inspectWorkspaceGit(root)
  assert.notEqual(repo.staged['dirty.txt'], repo.committed['dirty.txt'])
  const worktreeGrant = approve('manage')
  const scope = { root, projectId, owner, nativeGit: true, inputPaths: ['untracked.txt'], worktreeGrant, taskId: 'merge', planHash: 'plan', authorization: 'grant', grantId: 'grant' }
  const privateIds = new Set()
  function verifyTree(w) {
    const git = inspectWorkspaceGit(w.directory)
    assert.equal(git.top, canonical(w.directory))
    assert.equal(git.commonId, repo.commonId)
    assert.equal(w.native.head, original.head)
    assert.equal(git.head, w.native.commit)
    assert.notEqual(git.privateId, repo.privateId)
    assert.equal(git.privateId, w.worktree.privateId)
    assert.ok(!privateIds.has(git.privateId))
    privateIds.add(git.privateId)
    assert.ok(!existsSync(join(w.directory, 'deleted.txt')))
    assert.ok(!existsSync(join(w.directory, 'excluded.bin')))
    assert.equal(read(w.directory, 'untracked.txt'), 'new input')
  }
  function start(grant, key) {
    const w = prepareWorkspace(store, { ...grant, key, valid, writes: ['clean.txt', 'dirty.txt'] })
    verifyTree(w)
    transitionWorkspace(store, w.id, 'running')
    return { ...w, actor: key }
  }
  function stop(w) { transitionWorkspace(store, w.id, 'stopped') }
  const a = start(scope, 'a'), b = start(scope, 'b')
  for (const w of [a, b]) {
    assert.deepEqual(readdirSync(dirname(w.directory)), ['tree'])
    assert.equal(read(w.directory, 'clean.txt'), clean)
    assert.equal(read(w.directory, 'dirty.txt'), dirty)
    const sum = Object.values(w.baseline).reduce((n, entry) => n + entry.bytes, 0)
    assert.equal(w.bytes, sum)
    write(w.directory, 'clean.txt', w === a ? clean.replace('first', 'A') : clean.replace('last', 'B'))
    write(w.directory, 'dirty.txt', w === a ? dirty.replace('first', 'A') : dirty.replace('last', 'B'))
    stop(w)
  }
  // Move both originals after the worktrees diverge. The merge must read the
  // exact input bytes of both files from each private Git commit.
  write(root, 'clean.txt', clean.replace('middle', 'user'))
  write(root, 'dirty.txt', dirty.replace('未暂存', '用户新编辑'))
  const saved = loadWorkspace(store, a.id)
  assert.equal(editor('show', saved.native.base + ':clean.txt'), clean.trim())
  assert.equal(editor('show', saved.native.base + ':dirty.txt'), dirty.trim())
  assert.equal(editor('rev-parse', saved.native.base + ':clean.txt'), editor('rev-parse', 'HEAD:clean.txt'))
  assert.notEqual(editor('rev-parse', saved.native.base + ':dirty.txt'), editor('rev-parse', 'HEAD:dirty.txt'))
  const another = 'refs/heads/synthetic-sibling'
  editor('branch', 'synthetic-sibling', original.head)
  editor('symbolic-ref', 'HEAD', another)
  assert.equal(stagedState().head, original.head)
  assert.throws(() => integrateWorkspaces(store, scope, [a, b], valid), { code: 'workspace_changed' })
  editor('symbolic-ref', 'HEAD', original.branch)
  const c = integrateWorkspaces(store, scope, [a, b], valid)
  assert.equal(c.state, 'frozen', JSON.stringify(c.conflicts))
  assert.deepEqual(c.paths, ['clean.txt', 'dirty.txt'])
  verifyTree(loadWorkspace(store, c.targetId))
  assert.equal(read(c.directory, 'clean.txt'), 'A\nleft\nuser\nright\nB\n')
  assert.equal(read(c.directory, 'dirty.txt'), 'A\r\nleft\r\n用户新编辑\r\nright\r\nB\r\n')
  assert.throws(() => publishIntegration(store, c.id, valid))
  assert.equal(read(root, 'clean.txt'), 'first\nleft\nuser\nright\nlast\n')
  assert.equal(read(root, 'dirty.txt'), 'first\r\nleft\r\n用户新编辑\r\nright\r\nlast\r\n')
  assert.deepEqual(stagedState(), original)
  const proof = { reviewer: 'fixture-reviewer', assignment: 'review', digest: c.digest,
    environment: 'synthetic', evidence: 'verified both merged files', paths: c.paths, passed: true }
  const commit = editor('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'same tree, new commit')
  editor('update-ref', original.branch, commit, original.head)
  assert.throws(() => recordAcceptance(store, c.id, proof, valid), { code: 'workspace_changed' })
  editor('update-ref', original.branch, original.head, commit)
  recordAcceptance(store, c.id, proof, valid)
  const published = publishIntegration(store, c.id, valid)
  assert.equal(published.state, 'published')
  assert.equal(read(root, 'clean.txt'), 'A\nleft\nuser\nright\nB\n')
  assert.equal(read(root, 'dirty.txt'), 'A\r\nleft\r\n用户新编辑\r\nright\r\nB\r\n')
  assert.deepEqual(stagedState(), original)

  const overlap = { ...scope, taskId: 'overlap', authorization: 'second', grantId: 'second' }
  const x = start(overlap, 'x'), y = start(overlap, 'y')
  for (const w of [x, y]) {
    write(w.directory, 'clean.txt', w === x ? 'A\nX\nB\n' : 'A\nY\nB\n')
    stop(w)
  }
  const conflict = integrateWorkspaces(store, overlap, [x, y], valid)
  assert.equal(conflict.state, 'conflict')
  assert.equal(conflict.conflicts[0].reason, 'overlap')
  assert.throws(() => publishIntegration(store, conflict.id, valid))
  assert.equal(read(root, 'clean.txt'), 'A\nleft\nuser\nright\nB\n')
  assert.equal(read(x.directory, 'clean.txt'), 'A\nX\nB\n')
  assert.equal(read(y.directory, 'clean.txt'), 'A\nY\nB\n')
  assert.deepEqual(stagedState(), original)

  const drift = { ...scope, taskId: 'drift', authorization: 'third', grantId: 'third' }
  const z = start(drift, 'z')
  write(z.directory, 'clean.txt', 'replacement')
  stop(z)
  const pending = integrateWorkspaces(store, drift, [z], valid)
  recordAcceptance(store, pending.id, { ...proof, paths: pending.paths, digest: pending.digest }, valid)
  editor('add', '--', 'clean.txt')
  assert.equal(publicationCurrent(store, published), false)
  assert.throws(() => publishIntegration(store, pending.id, valid), { code: 'workspace_changed' })
  assert.equal(read(root, 'clean.txt'), 'A\nleft\nuser\nright\nB\n')
  // Restore the staged entries without restoring Git's physical index file.
  editor('update-index', '--cacheinfo', '100644,' + editor('rev-parse', 'HEAD:clean.txt') + ',clean.txt')
  const refreshed = stagedState()
  assert.equal(refreshed.staged, original.staged)
  assert.notEqual(refreshed.index, original.index)
  assert.equal(publicationCurrent(store, published), true)
  assert.throws(() => publishIntegration(store, pending.id, valid, phase => {
    if (phase === 'before') editor('symbolic-ref', 'HEAD', another)
  }), { code: 'workspace_changed' })
  assert.equal(read(root, 'clean.txt'), 'A\nleft\nuser\nright\nB\n')
  recoverIntegrations(store)
  assert.equal(getIntegration(store, pending.id).journal.items[0].state, 'unknown')
  editor('symbolic-ref', 'HEAD', original.branch)
  recoverIntegrations(store)
  assert.equal(getIntegration(store, pending.id).journal.items[0].state, 'unchanged')
  assert.equal(read(root, 'clean.txt'), 'A\nleft\nuser\nright\nB\n')
  assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  console.log('PASS: real linked worktrees, Git object bases, clean/dirty merge, controlled acceptance, original index, overlap preserved, branch/commit/staging drift and interrupted publication')
} finally {
  store.close()
  if (ignored !== undefined) {
    try { ftruncateSync(ignored, 0) } finally { closeSync(ignored) }
  }
}
