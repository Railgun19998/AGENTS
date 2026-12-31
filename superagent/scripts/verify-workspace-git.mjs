/** Requires explicit authorization for synthetic Git init, baseline, staging and detached worktrees.
 * All Git commands run in new non-repository fixtures outside the source checkout. No cleanup. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const faults = process.argv[3] === '--faults'
assert.deepEqual(process.argv.slice(2), faults ? ['--synthetic', '--faults'] : ['--synthetic'])
const source = fileURLToPath(new URL('../', import.meta.url))
const area = resolve(source, '..', '.cache')
assert.equal(basename(resolve(source)), 'superagent')
assert.equal(basename(dirname(resolve(source))), 'AGENTS')
assert.equal(fs.realpathSync.native(area).toLowerCase(), area.toLowerCase())
assert.ok(fs.lstatSync(area).isDirectory())
const run = fs.mkdtempSync(join(area, 'workspace-git-'))
const isolated = join(run, 'AGENTS', 'superagent')
fs.mkdirSync(isolated, { recursive: true })
for (const path of ['src', 'skills', 'prompts', 'locale', 'package.json']) fs.cpSync(join(source, path), join(isolated, path), {
  recursive: true, filter: file => !fs.lstatSync(file).isSymbolicLink(),
})
fs.symlinkSync(join(source, 'node_modules'), join(isolated, 'node_modules'), 'junction')
process.chdir(isolated)
console.log('Isolated run', run)
const moduleAt = path => import(pathToFileURL(join(isolated, 'src', path)).href)
const { Store } = await moduleAt('app/store.ts')
const { gitResource, inspectWorkspaceGit, manageWorkspaceGit, previewProjectGit, approveProjectGit, projectWorktreeSetup, executionPolicy } = await moduleAt('cluster/workspace-git.ts')
const { workspaceObjectId, prepareWorkspace, workspaceDigest, recoverWorkspaces } = await moduleAt('cluster/workspace-store.ts')
const { resourcesFor } = await moduleAt('cluster/resource-coordinator.ts')
const store = new Store(join(run, 'ledger', 'synthetic.sqlite'))
const root = join(run, 'test-project'), trees = join(run, 'trees')
fs.mkdirSync(root)
fs.mkdirSync(trees)
const events = []
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = file => fs.readFileSync(join(root, file))
const put = (file, content) => fs.writeFileSync(join(root, file), content)
const bin = process.platform === 'win32' ? resolve(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe') : '/usr/bin/git'
const rootId = workspaceObjectId(root)
function verifyRoot() {
  assert.equal(fs.realpathSync.native(root).toLowerCase(), root.toLowerCase())
  assert.equal(workspaceObjectId(root), rootId)
  assert.equal(dirname(root), run)
}
function query(args, code = 0) {
  verifyRoot()
  const nullFile = process.platform === 'win32' ? 'NUL' : '/dev/null'
  const result = spawnSync(bin, ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=' + nullFile, '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args],
    { encoding: 'utf8', cwd: root, windowsHide: true, env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullFile,
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', LC_ALL: 'C', PATH: dirname(bin), SystemRoot: process.env.SystemRoot } })
  if (result.error) throw result.error
  assert.equal(result.status, code, result.stderr)
  events.push({ at: Date.now(), args, cwd: root, code })
  return (code === 0 ? result.stdout : result.stderr).trim()
}
function stage(names) {
  assert.deepEqual(names.filter(name => !['tracked.txt', 'deleted.txt', 'old.txt', '.gitignore'].includes(name)), [])
  const actual = fs.realpathSync.native(query(['rev-parse', '--show-toplevel']))
  assert.equal(actual.toLowerCase(), root.toLowerCase())
  query(['add', '--', ...names])
}
const grant = { root, rootId, key: 'init', owner: 'synthetic-user', projectId: 'synthetic-project', authorization: 'test-only',
  valid: () => { verifyRoot(); return true } }
const entry = path => ({ path, objectId: workspaceObjectId(join(root, path)), sha256: sha(read(path)) })
function state() {
  return { head: query(['rev-parse', '--verify', 'HEAD']), branch: query(['symbolic-ref', 'HEAD']),
    index: sha(read('.git/index')), staged: query(['ls-files', '--stage', '-z']),
    files: Object.fromEntries(['tracked.txt', 'moved.txt', 'untracked.txt', 'needed.dat'].map(path => [path, entry(path)])) }
}
try {
  assert.match(query(['rev-parse', '--show-toplevel'], 128), /^fatal: not a git repository/)
  assert.equal(inspectWorkspaceGit(root).kind, 'absent')
  assert.throws(() => manageWorkspaceGit(store, grant, { kind: 'init' }))
  assert.ok(!fs.existsSync(join(root, '.git')))
  const initialized = manageWorkspaceGit(store, { ...grant, init: true }, { kind: 'init' })
  assert.equal(manageWorkspaceGit(store, { ...grant, init: true }, { kind: 'init' }).id, initialized.id)
  assert.equal(inspectWorkspaceGit(root).kind, 'empty')
  put('tracked.txt', 'baseline\n')
  put('deleted.txt', 'deleted\n')
  put('old.txt', 'rename\n')
  put('.gitignore', '*.dat\n')
  put('.env', 'synthetic-credential')
  const approved = ['tracked.txt', 'deleted.txt', 'old.txt', '.gitignore']
  const initial = { files: approved.map(entry), ref: query(['symbolic-ref', 'HEAD']) }
  const access = { ...grant, commonId: initialized.commonId }
  assert.throws(() => manageWorkspaceGit(store, { ...access, key: 'initial' }, { kind: 'initial' }))
  const commit = manageWorkspaceGit(store, { ...access, key: 'initial', initial }, { kind: 'initial' })
  assert.equal(commit.result, query(['rev-parse', '--verify', 'HEAD']))
  const reference = {}
  if (faults) {
    // A second request approved before the sole allowed baseline must not
    // advance the now populated branch or add even a second commit object.
    const before = query(['count-objects', '-v'])
    const intents = store.keys('workspace-git:')
    assert.throws(() => manageWorkspaceGit(store, { ...access, key: 'stale-empty', initial }, { kind: 'initial' }),
      { code: 'workspace_git_scope' })
    assert.deepEqual(store.keys('workspace-git:'), intents)
    assert.equal(query(['count-objects', '-v']), before)
    assert.equal(query(['rev-parse', '--verify', initial.ref]), commit.result)
    Object.assign(reference, { expected: 'unborn', observed: commit.result, ref: initial.ref,
      afterRejection: query(['rev-parse', '--verify', 'HEAD']), objects: before })
  }
  assert.deepEqual(query(['ls-tree', '--name-only', '-r', 'HEAD']).split('\n').sort(), approved.slice().sort())
  stage(approved)
  put('tracked.txt', 'staged\n')
  stage(['tracked.txt'])
  put('tracked.txt', 'user \u7f16\u8f91\r\n')
  fs.renameSync(join(root, 'old.txt'), join(root, 'moved.txt'))
  fs.unlinkSync(join(root, 'deleted.txt'))
  put('untracked.txt', 'untracked\n')
  put('needed.dat', 'fixture\n')
  put('excluded.dat', 'ignored\n')
  const original = state()
  const repo = inspectWorkspaceGit(root)
  assert.equal(repo.kind, 'repository')
  assert.notEqual(repo.staged['tracked.txt'], repo.committed['tracked.txt'])
  assert.ok(repo.staged['deleted.txt'] && repo.committed['old.txt'])
  store.cluster.projects.add({ id: grant.projectId, owner: grant.owner, name: 'synthetic',
    working_directory: root, created_at: new Date().toISOString() })
  const caller = { actor: grant.owner, idempotency_key: 'manage' }
  const draft = { action: 'manage', expected_version: 1, files: [] }
  const preview = previewProjectGit(store, grant.projectId, draft, caller)
  assert.equal(preview.head, repo.head)
  const command = { ...draft, basis: preview.basis, approved: true }
  assert.throws(() => approveProjectGit(store, grant.projectId, command, { ...caller, actor: 'foreign' }))
  const registered = approveProjectGit(store, grant.projectId, command, caller)
  assert.deepEqual(approveProjectGit(store, grant.projectId, command, caller), registered)
  const accepted = { ...grant, worktreeGrant: preview.basis, nativeGit: true }
  const w = prepareWorkspace(store, { ...accepted, key: 'develop', inputPaths: ['moved.txt', 'untracked.txt', 'needed.dat'],
    writes: ['tracked.txt', 'new/sub/item'] })
  assert.equal(w.native.head, original.head)
  assert.equal(w.worktree.head, w.native.commit)
  assert.deepEqual(fs.readdirSync(dirname(w.directory)), ['tree'])
  assert.ok(fs.lstatSync(join(w.directory, '.git')).isFile())
  assert.equal(w.baseline['tracked.txt'].sha256, original.files['tracked.txt'].sha256)
  for (const name of ['tracked.txt', 'moved.txt', 'untracked.txt'])
    assert.deepEqual(read(name), fs.readFileSync(join(w.directory, name)))
  for (const name of ['.env', 'deleted.txt', 'old.txt', 'needed.dat', 'excluded.dat']) assert.ok(!fs.existsSync(join(w.directory, name)))
  fs.writeFileSync(join(w.directory, 'tracked.txt'), 'isolated edit\n')
  assert.deepEqual(state(), original)
  const operation = { kind: 'detached', head: repo.head, parent: trees, parentId: workspaceObjectId(trees) }
  const permission = { ...access, key: 'managed-tree', manage: true }
  const managed = manageWorkspaceGit(store, permission, operation)
  assert.equal(manageWorkspaceGit(store, permission, operation).id, managed.id)
  const tree = inspectWorkspaceGit(managed.managedTree)
  assert.equal(tree.commonId, repo.commonId)
  assert.notEqual(tree.privateId, repo.privateId)
  assert.equal(tree.head, repo.head)
  const c = resourcesFor(store)
  const reserve = (key, resource) => c.acquire({ key, resources: [resource], root: repo.top, owner: 'test', authorization: 'scope',
    reason: 'synthetic exclusive', mode: 'host', claims: [] })
  const admin = reserve('A', gitResource(repo, 'admin'))
  assert.throws(() => reserve('B', gitResource(tree, 'admin')))
  const left = reserve('C', gitResource(repo, 'private')), right = reserve('D', gitResource(tree, 'private'))
  assert.throws(() => reserve('E', gitResource(tree, 'maintenance')))
  for (const lease of [admin, left, right]) assert.ok(c.finish(lease))
  fs.mkdirSync(join(root, 'nested'))
  assert.equal(inspectWorkspaceGit(join(root, 'nested')).kind, 'enclosed')
  assert.throws(() => manageWorkspaceGit(store, { ...grant, root: join(root, 'nested'), rootId: workspaceObjectId(join(root, 'nested')),
    key: 'nested', init: true }, { kind: 'init' }))
  assert.ok(!fs.existsSync(join(root, 'nested', '.git')))
  const crashes = []
  for (const phase of faults ? ['reserved', 'issuing', 'registered', 'sealed', 'ready'] : ['reserved', 'registered', 'sealed']) {
    const path = join(run, 'crash-' + phase, 'ledger.sqlite')
    const before = fs.readdirSync(trees)
    const child = spawnSync(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', `
      import { Store } from './src/app/store.ts'
      import { manageWorkspaceGit, previewProjectGit, approveProjectGit } from './src/cluster/workspace-git.ts'
      import { prepareWorkspace } from './src/cluster/workspace-store.ts'
      import { resourcesFor } from './src/cluster/resource-coordinator.ts'
      const [path, at, input, operation] = process.argv.slice(1)
      const store = new Store(path)
      // Exit after Git returned but before the host persisted its result.
      // Keep the production Git driver and all pre-write checks intact.
      if (at === 'issuing') {
        const c = resourcesFor(store), tool = c.tool.bind(c)
        c.tool = (lease, call, start, ...args) => {
          if (!start && call.startsWith('git:')) process.exit(47)
          return tool(lease, call, start, ...args)
        }
      }
      const checkout = at === 'sealed' || at === 'ready'
      const options = { ...JSON.parse(input), valid: () => true, [checkout ? 'checkpoint' : 'gitCheckpoint']: step => {
        if (step === at) process.exit(47)
      } }
      if (checkout) {
        const { projectId, owner, root } = options
        store.cluster.projects.add({ id: projectId, owner, working_directory: root, name: 'fixture', created_at: new Date().toISOString() })
        const actor = { actor: owner, idempotency_key: 'manage' }
        const draft = { action: 'manage', expected_version: 1, files: [] }
        const { basis } = previewProjectGit(store, projectId, draft, actor)
        approveProjectGit(store, projectId, { ...draft, basis, approved: true }, actor)
        prepareWorkspace(store, { ...options, nativeGit: true, worktreeGrant: basis, writes: ['tracked.txt'] })
      } else manageWorkspaceGit(store, options, JSON.parse(operation))
      process.exit(49)
    `, path, phase, JSON.stringify({ ...permission, key: 'crash-' + phase }), JSON.stringify(operation)],
    { cwd: isolated, encoding: 'utf8', windowsHide: true, timeout: 60000, env: {
      PATH: process.env.PATH, TEMP: run, TMP: run, HOME: run, USERPROFILE: run, SystemRoot: process.env.SystemRoot,
      ProgramFiles: process.env.ProgramFiles } })
    assert.equal(child.status, 47, child.stderr)
    const after = fs.readdirSync(trees)
    assert.equal(after.length, before.length + (['issuing', 'registered'].includes(phase) ? 1 : 0))
    assert.ok(after.includes(basename(managed.managedTree)))
    for (let restart = 1; restart <= 2; restart++) {
      const reopened = new Store(path)
      try {
        const checkouts = recoverWorkspaces(reopened)
        resourcesFor(reopened).probe(true)
        const operations = reopened.keys('workspace-git:').map(key => reopened.get(key))
        if (phase === 'sealed' || phase === 'ready') {
          assert.equal(checkouts.length, 1)
          assert.equal(checkouts[0].state, phase === 'ready' ? 'ready' : 'uncertain')
          assert.deepEqual(fs.readdirSync(dirname(checkouts[0].directory)), ['tree'])
          assert.deepEqual(fs.readFileSync(join(checkouts[0].directory, 'tracked.txt')), read('tracked.txt'))
          assert.equal(checkouts[0].worktree.head, checkouts[0].native.commit)
        } else if (phase === 'issuing') {
          assert.equal(operations.length, 1)
          const [op] = operations
          assert.equal(op.phase, 'issuing')
          assert.equal(op.state, 'started')
          assert.equal(op.treeId, undefined)
          assert.equal(op.result, undefined)
          assert.ok(!before.includes(basename(op.managedTree)) && after.includes(basename(op.managedTree)))
          const created = inspectWorkspaceGit(op.managedTree)
          assert.equal(created.commonId, repo.commonId)
          assert.equal(created.head, original.head)
          assert.notEqual(created.privateId, tree.privateId)
          assert.throws(() => manageWorkspaceGit(reopened, { ...permission, key: 'crash-issuing' }, operation),
            { code: 'workspace_git_scope' })
          assert.equal(reopened.get('schema'), 160002)
          const c = resourcesFor(reopened)
          assert.throws(() => c.acquire({ key: 'admin-' + restart, resources: [gitResource(tree, 'admin')],
            root: tree.top, owner: grant.owner, authorization: grant.authorization,
            reason: 'unacknowledged common administration', mode: 'host', claims: [] }))
          const admitted = c.acquire({ key: 'sibling-' + restart, resources: [gitResource(tree, 'private')],
            root: tree.top, owner: grant.owner, authorization: grant.authorization,
            reason: 'independent private resource', mode: 'host', claims: [] })
          assert.ok(c.finish(admitted))
        } else {
          assert.equal(operations.length, 1)
          assert.equal(operations[0].state, 'released')
          assert.equal(operations[0].phase, phase === 'registered' ? 'registered' : 'not-started')
        }
        assert.deepEqual(fs.readdirSync(trees), after)
        assert.equal(reopened.db.prepare('SELECT COUNT(*) AS n FROM effect').get().n, 0)
        assert.equal(reopened.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
        crashes.push({ phase, pid: child.pid, code: child.status, restart, trees: after.length,
          ...(phase === 'issuing' && { intent: operations[0], active: reopened.keys('resource-lease:')
            .map(key => reopened.get(key)).filter(lease => lease.state !== 'released').map(lease => ({
              state: lease.state, pendingTools: lease.pendingTools.length, resources: lease.resources })) }),
          state: operations[0]?.phase ?? checkouts[0]?.state, effects: 0, integrity: 'ok' })
      } finally { reopened.close() }
    }
  }
  assert.deepEqual(state(), original)
  // Even after project setup, a historical file or file-populated Worktree grant cannot be used.
  for (const legacy of [{ worktreeGrant: false }, { nativeGit: undefined }, { worktreeGrant: undefined }])
    assert.throws(() => prepareWorkspace(store, { ...accepted, ...legacy, key: 'legacy', writes: ['tracked.txt'] }),
      { code: 'workspace_git_scope' })
  const linked = prepareWorkspace(store, { ...accepted, key: 'worktree-execution', writes: ['tracked.txt'] })
  assert.equal(linked.native.head, repo.head)
  assert.equal(linked.worktree.head, linked.native.commit)
  assert.equal(inspectWorkspaceGit(linked.directory).commonId, repo.commonId)
  assert.equal(fs.readFileSync(join(linked.directory, 'tracked.txt'), 'utf8'), read('tracked.txt').toString('utf8'))
  assert.deepEqual(fs.readdirSync(dirname(linked.directory)), ['tree'])
  assert.deepEqual(state(), original)
  const off = { ...draft, action: 'disable' }
  const disable = previewProjectGit(store, grant.projectId, off, caller)
  approveProjectGit(store, grant.projectId, { ...off, basis: disable.basis, approved: true }, { ...caller, idempotency_key: 'disable' })
  assert.throws(() => prepareWorkspace(store, { ...accepted, key: 'owner-disabled', writes: ['tracked.txt'] }),
    { code: 'workspace_git_scope' })
  const locks = []
  if (faults) {
    // Create only our own never-before-existing lock sentinels. Leave both in
    // place. There is no stale-lock cleanup, restore or change to Git config.
    function lock(target, name) {
      verifyRoot()
      const main = inspectWorkspaceGit(root)
      const current = inspectWorkspaceGit(target.top)
      assert.equal(main.top, root.toLowerCase())
      assert.equal(main.commonDir, join(root, '.git').toLowerCase())
      assert.equal(main.commonId, repo.commonId)
      assert.equal(current.top, target.top)
      assert.equal(current.privateId, target.privateId)
      assert.equal(current.commonId, main.commonId)
      assert.equal(current.commonDir, main.commonDir)
      let parent
      if (name === 'index.lock') {
        assert.equal(current.top, managed.managedTree.toLowerCase())
        assert.equal(workspaceObjectId(current.top), managed.treeId)
        assert.equal(dirname(current.privateDir), join(main.commonDir, 'worktrees'))
        assert.equal(workspaceObjectId(current.privateDir), managed.result)
        parent = current.privateDir
      } else {
        assert.equal(name, 'config.lock')
        assert.equal(current.top, main.top)
        parent = current.commonDir
      }
      const path = join(parent, name), text = 'synthetic busy ' + name
      assert.equal(fs.realpathSync.native(parent).toLowerCase(), parent)
      assert.equal(workspaceObjectId(parent), name === 'index.lock' ? tree.privateId : repo.commonId)
      fs.writeFileSync(path, text, { flag: 'wx', flush: true })
      return { path, text, id: workspaceObjectId(path), sha256: sha(fs.readFileSync(path)) }
    }
    function unchanged(marker) {
      assert.equal(workspaceObjectId(marker.path), marker.id)
      assert.equal(fs.readFileSync(marker.path, 'utf8'), marker.text)
      assert.equal(sha(fs.readFileSync(marker.path)), marker.sha256)
    }
    function refused(key, target, marker) {
      const before = fs.readdirSync(trees), intents = store.keys('workspace-git:')
      const request = { ...permission, key, root: target.top, rootId: workspaceObjectId(target.top) }
      assert.throws(() => manageWorkspaceGit(store, request, operation), { code: 'workspace_git_scope' })
      assert.deepEqual(store.keys('workspace-git:'), intents)
      assert.deepEqual(fs.readdirSync(trees), before)
      unchanged(marker)
      locks.push({ key, target: target.top, marker, trees: before.length, outcome: 'denied' })
    }
    const privateLock = lock(tree, 'index.lock')
    refused('private-index', tree, privateLock)
    const otherTree = manageWorkspaceGit(store, { ...permission, key: 'other-private' }, operation)
    const other = inspectWorkspaceGit(otherTree.managedTree)
    assert.equal(other.commonId, repo.commonId)
    assert.notEqual(other.privateId, tree.privateId)
    unchanged(privateLock)
    locks.push({ key: 'other-private', target: other.top, marker: privateLock, outcome: 'registered' })
    const commonLock = lock(repo, 'config.lock')
    refused('main-common', repo, commonLock)
    refused('other-common', other, commonLock)
    const free = join(run, 'unrelated')
    fs.mkdirSync(free)
    fs.writeFileSync(join(free, 'input.txt'), 'unrelated', { flag: 'wx' })
    store.cluster.projects.add({ id: 'free', owner: grant.owner, name: 'other', working_directory: free, created_at: new Date().toISOString() })
    const setup = projectWorktreeSetup(store, 'free', grant.owner)
    setup.enable('enable-other', setup.preview().basis, () => {})
    const separate = prepareWorkspace(store, { ...grant, root: free, projectId: 'free', key: 'unrelated',
      nativeGit: true, worktreeGrant: executionPolicy(store, 'free').authorization,
      writes: ['input.txt'], valid: () => true })
    assert.equal(fs.readFileSync(join(separate.directory, 'input.txt'), 'utf8'), 'unrelated')
    locks.push({ key: 'unrelated', target: free, outcome: separate.state })
    for (const marker of [privateLock, commonLock]) unchanged(marker)
  }
  assert.deepEqual(state(), original)
  const evidence = { result: 'pass', version: query(['--version']), root, rootId, original, after: state(),
    ...(faults && { locks, reference }),
    baseline: workspaceDigest(w.baseline), worktree: w.directory, initialized, commit, managed, tree, events, crashes, anchor: linked.anchor,
    operations: store.keys('workspace-git:').map(key => store.get(key)), checkedAt: Date.now() }
  fs.writeFileSync(join(run, 'git-evidence.json'), JSON.stringify(evidence, null, 2), { flag: 'wx' })
  console.log('PASS W05 W06 W07 W27 real synthetic baseline, staging, detached tree, arbitration and restarts', join(run, 'git-evidence.json'))
} finally { store.close() }
