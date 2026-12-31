import { rm } from 'node:fs/promises'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'
import { workspaceSha } from '../src/cluster/workspace-files.ts'
/** Real synthetic files, real coordinator, real SQLite. Git commands are protocol doubles. */
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { resourceClaims, resourcesFor } from '../src/cluster/resource-coordinator.ts'
import { projectFileScope } from '../src/cluster/file-handoff.ts'
import { discardUnchangedWorkspace, listWorkspaces, loadWorkspace, prepareWorkspace, recoverWorkspaces, recycleWorkspace, transitionWorkspace,
  referenceWorkspace, validateWorkspace, workspaceManifest, workspaceObjectId, type WorkspaceInput } from '../src/cluster/workspace-store.ts'
import { gitResource, inspectWorkspaceGit, manageWorkspaceGit, previewProjectGit, type GitDriver } from '../src/cluster/workspace-git.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { getIntegration, integrateWorkspaces, recordAcceptance } from '../src/cluster/workspace-integration.ts'
import { publishIntegration, recoverIntegrations } from '../src/cluster/workspace-publish.ts'

let store: Store, base: string, project: string, db: string, input: WorkspaceInput
beforeEach(() => {
  base = mkdtempSync(resolve('workspace-synthetic-'))
  project = join(base, 'project')
  db = join(base, 'ledger', 'db.sqlite')
  mkdirSync(project)
  writeFileSync(join(project, 'tracked.txt'), '用户编辑\r\n')
  input = { root: project, owner: 'local', key: 'work-1', projectId: 'project-1', writes: ['tracked.txt'], authorization: 'r1', valid: () => true }
  store = new Store(db)
})
afterEach(async () => {
  if (store.db.isOpen) store.close()
  if (dirname(base) === process.cwd() && basename(base).startsWith('workspace-synthetic-')) await rm(base, { recursive: true, force: true, maxRetries: 8 })
})
function reopen() {
  store.close()
  store = new Store(db)
  recoverWorkspaces(store)
}
function markDelivered(id: string) {
  for (const state of ['running', 'stopped', 'integrating', 'frozen', 'delivering', 'delivered'] as const) transitionWorkspace(store, id, state)
}
describe('durable isolated workspaces', () => {
  beforeEach(() => {
    input.nativeGit = true
    input.worktreeGrant = initializeFixtureGit(store, project, input.projectId, input.owner, ['tracked.txt'])
  })
  it('respects project and nested ignore rules for untracked inputs, while still noticing output written by a worker', () => {
    mkdirSync(join(project, '.tools'))
    mkdirSync(join(project, 'runtime'))
    writeFileSync(join(project, '.gitignore'), '/.tools/\nruntime/*.tmp\n')
    writeFileSync(join(project, '.tools', 'cli.zip'), 'x'.repeat(300))
    writeFileSync(join(project, 'runtime', '.gitignore'), '*\n!keep.tmp\n')
    writeFileSync(join(project, 'runtime', 'large.tar.gz'), 'x'.repeat(300))
    writeFileSync(join(project, 'runtime', 'keep.tmp'), 'needed')
    const w = prepareWorkspace(store, { ...input, inputPaths: ['runtime'] })
    expect(w.baseline['runtime/keep.tmp']?.kind).toBe('file')
    expect(w.baseline['runtime/large.tar.gz']).toBeUndefined()
    expect(w.baseline['.tools']).toBeUndefined()
    writeFileSync(join(w.directory, 'runtime', 'worker.tmp'), 'unexpected write')
    expect(() => workspaceManifest(w.directory, true, w)).toThrow()
    expect(() => validateWorkspace(store, w.id, { ...input, inputPaths: ['runtime'] })).toThrow()
  })
  it('keeps approved input in subsequent private candidates even when their own ignore rules match it', () => {
    writeFileSync(join(project, '.gitignore'), 'tracked.txt\n')
    const first = prepareWorkspace(store, input)
    transitionWorkspace(store, first.id, 'stopped', { inventory: workspaceManifest(first.directory, true, first) })
    const next = { ...input, root: first.directory, key: 'review', writes: [] }
    const review = prepareWorkspace(store, next)
    expect(readFileSync(join(review.directory, 'tracked.txt'), 'utf8')).toBe('用户编辑\r\n')
    expect(validateWorkspace(store, review.id, next).source).toBe(first.id)
  })
  it('W05 reuses only a matching caller-owned stable snapshot reservation and never releases it', () => {
    const c = resourcesFor(store), root = projectFileScope(project, '.')
    const lease = c.acquire({ ...input, root, claims: resourceClaims(root, [], ['.']), resources: [], mode: 'host', reason: 'copy' })
    expect(() => prepareWorkspace(store, { ...input, projectId: 'foreign' }, lease)).toThrow()
    expect(prepareWorkspace(store, input, lease).state).toBe('ready')
    expect(c.assert(lease).id).toBe(lease.id)
    expect(c.finish(lease)).toBe(true)
    expect(() => prepareWorkspace(store, input, lease)).toThrow()
  })
  it('W06 captures exact dirty bytes, untracked files, absent targets and an explicitly selected artifact without sharing inode or credentials', () => {
    writeFileSync(join(project, 'untracked'), 'x')
    writeFileSync(join(project, '.env.local'), 'syntheticCredential')
    writeFileSync(join(project, 'production.sqlite'), 'syntheticDatabase')
    writeFileSync(join(project, 'config.ini'), 'api_key=syntheticCredential')
    mkdirSync(join(project, 'dist'))
    writeFileSync(join(project, 'dist', 'fixture.txt'), 'needed')
    writeFileSync(join(project, 'dist', 'bundle.js'), 'ignored')
    const w = prepareWorkspace(store, { ...input, writes: ['tracked.txt', 'absent'], inputPaths: ['untracked', 'dist/fixture.txt', 'config.ini'] })
    expect(w.baseline['tracked.txt']!.objectId).toBe(workspaceObjectId(join(project, 'tracked.txt')))
    expect(w.baseline.absent).toBeUndefined()
    expect(w.missing).toEqual(['absent'])
    expect(w).not.toHaveProperty('baselineDir')
    {
      const root = w.directory
      expect(readFileSync(join(root, 'tracked.txt'), 'utf8')).toBe('用户编辑\r\n')
      expect(readFileSync(join(root, 'dist', 'fixture.txt'), 'utf8')).toBe('needed')
      expect(existsSync(join(root, 'dist', 'bundle.js'))).toBe(false)
      expect(workspaceObjectId(join(root, 'tracked.txt'))).not.toBe(w.baseline['tracked.txt']!.objectId)
      expect(readdirSync(root).sort()).toEqual(['.git', 'dist', 'tracked.txt', 'untracked'])
    }
    expect(JSON.stringify(w)).not.toMatch(/syntheticCredential|syntheticDatabase|用户编辑/)
  })
  it('W08 prepares only in the worktree, validates parent identity and rejects drift before admission', () => {
    const w = prepareWorkspace(store, { ...input, writes: ['new/sub/file'] })
    expect(existsSync(join(project, 'new'))).toBe(false)
    expect(existsSync(join(w.directory, 'new', 'sub'))).toBe(true)
    renameSync(join(w.directory, 'new'), join(w.directory, 'old'))
    mkdirSync(join(w.directory, 'new'))
    expect(() => validateWorkspace(store, w.id, { ...input, writes: w.writes })).toThrow()
    expect(() => prepareWorkspace(store, { ...input, key: 'drift', checkpoint: step => {
      if (step === 'sealed') writeFileSync(join(project, 'tracked.txt'), 'changed')
    } })).toThrow()
    expect(readFileSync(join(project, 'tracked.txt'), 'utf8')).toBe('changed')
  })
  it('W09 rejects cross-project, cross-authorization, cross-attempt or revoked reuse, including the final pre-launch check', () => {
    const w = prepareWorkspace(store, input)
    for (const patch of [{ key: 'work-2' }, { authorization: 'r2' }, { owner: 'other' }, { projectId: 'second' }, { valid: () => false }, { writes: ['.'] }]) {
      expect(() => validateWorkspace(store, w.id, { ...input, ...patch })).toThrow()
    }
    expect(validateWorkspace(store, w.id, input).id).toBe(w.id)
    let active = true
    expect(() => prepareWorkspace(store, { ...input, key: 'late', valid: () => active, checkpoint: step => {
      if (step === 'sealed') active = false
    } })).toThrow()
  })
  it('W10 rejects escaping aliases, junctions and hard links without changing an external marker', () => {
    const outside = join(base, 'outside'), marker = join(outside, 'marker')
    mkdirSync(outside)
    writeFileSync(marker, 'safe')
    for (const path of ['../outside', marker, '.git/HEAD', '\\\\server\\share', '.env', 'NUL', 'a:stream']) {
      expect(() => prepareWorkspace(store, { ...input, writes: [path] })).toThrow()
    }
    const w = prepareWorkspace(store, input)
    linkSync(marker, join(w.directory, 'copy'))
    expect(() => workspaceManifest(w.directory, true, w)).toThrow()
    symlinkSync(outside, join(project, 'pointer'), 'junction')
    expect(() => prepareWorkspace(store, { ...input, writes: ['pointer/marker'] })).toThrow()
    expect(readFileSync(marker, 'utf8')).toBe('safe')
  })
  for (const point of ['intent', 'created', 'sealed', 'ready']) it('W27 recovers without recreating or discarding after ' + point, () => {
    expect(() => prepareWorkspace(store, { ...input, checkpoint: step => {
      if (step === point) throw Error('crash')
    } })).toThrow('crash')
    for (let n = 0; n < 2; n++) {
      reopen()
      const list = listWorkspaces(store)
      expect(list).toHaveLength(1)
      expect(list[0]!.state).toBe(point === 'ready' ? 'ready' : 'uncertain')
      expect(existsSync(list[0]!.directory)).toBe(point !== 'intent')
      expect(store.db.prepare('SELECT count(*) AS count FROM effect').get()!.count).toBe(0)
    }
  })
  it('W37 rejects insufficient space before checkout and retains unsubmitted or replaced directories', async () => {
    expect(() => prepareWorkspace(store, { ...input, minFreeBytes: Number.MAX_SAFE_INTEGER })).toThrow()
    const w = prepareWorkspace(store, input)
    expect(() => recycleWorkspace(store, w.id)).toThrow()
    markDelivered(w.id)
    // Windows may hold the Git checkout briefly after the last process exits.
    await vi.waitFor(() => renameSync(w.directory, w.directory + '-saved'), { timeout: 3000 })
    mkdirSync(w.directory)
    writeFileSync(join(w.directory, 'mine.txt'), 'keep')
    expect(() => recycleWorkspace(store, w.id)).toThrow()
    expect(readFileSync(join(w.directory, 'mine.txt'), 'utf8')).toBe('keep')
  })
  it('W37 refuses a referenced tree and resumes partial cleanup only from the saved manifest', () => {
    const w = prepareWorkspace(store, input)
    markDelivered(w.id)
    referenceWorkspace(store, w.id, 'proof', true)
    expect(() => recycleWorkspace(store, w.id)).toThrow()
    referenceWorkspace(store, w.id, 'proof', false)
    expect(() => recycleWorkspace(store, w.id, point => {
      if (point === 'tree') throw Error('interrupted collection')
    })).toThrow('interrupted collection')
    expect(existsSync(w.directory)).toBe(false)
    expect(existsSync(dirname(w.directory))).toBe(true)
    reopen()
    reopen()
    const unknown = join(dirname(w.directory), 'user')
    writeFileSync(unknown, 'keep')
    expect(() => recycleWorkspace(store, w.id)).toThrow()
    expect(readFileSync(unknown, 'utf8')).toBe('keep')
    renameSync(unknown, join(base, 'user-recovered'))
    expect(recycleWorkspace(store, w.id).state).toBe('recycled')
    expect(existsSync(dirname(w.directory))).toBe(false)
  })
  it('W37 only discards an unchanged stopped chat copy for the same owner and keeps the non-delivery audit', () => {
    const scope = { ...input, writes: ['.'] }
    const w = prepareWorkspace(store, scope)
    transitionWorkspace(store, w.id, 'running')
    const discard = () => discardUnchangedWorkspace(store, w.id, scope)
    expect(discard).toThrow()
    transitionWorkspace(store, w.id, 'stopped')
    for (const field of ['owner', 'key', 'projectId', 'authorization']) {
      expect(() => discardUnchangedWorkspace(store, w.id, { ...scope, [field]: 'foreign' })).toThrow()
    }
    referenceWorkspace(store, w.id, 'handoff', true)
    expect(discard).toThrow()
    referenceWorkspace(store, w.id, 'handoff', false)
    const file = join(w.directory, 'tracked.txt')
    writeFileSync(file, 'unsubmitted')
    expect(discard).toThrow()
    expect(readFileSync(file, 'utf8')).toBe('unsubmitted')
    writeFileSync(file, '用户编辑\r\n')
    renameSync(file, join(base, 'original-copy'))
    writeFileSync(file, '用户编辑\r\n')
    expect(discard).toThrow()
    expect(readFileSync(file, 'utf8')).toBe('用户编辑\r\n')
    renameSync(file, join(base, 'same-bytes-user-file'))
    renameSync(join(base, 'original-copy'), file)
    writeFileSync(join(w.directory, 'extra.log'), 'retained')
    expect(discard).toThrow()
    renameSync(join(w.directory, 'extra.log'), join(base, 'extra.log'))
    expect(discard().state).toBe('recycled')
    expect(existsSync(w.directory)).toBe(false)
    reopen()
    expect(loadWorkspace(store, w.id)).toMatchObject({ prior: 'stopped', state: 'recycled',
      discarded: { reason: 'unchanged', delivered: false } })
    expect(readFileSync(join(project, 'tracked.txt'), 'utf8')).toBe('用户编辑\r\n')
  })
  it('W30 W37 retains all sealed inputs if publishing fails after the last copy was marked delivered', () => {
    const w = prepareWorkspace(store, input)
    transitionWorkspace(store, w.id, 'running')
    writeFileSync(join(w.directory, 'tracked.txt'), 'edited')
    transitionWorkspace(store, w.id, 'stopped')
    const scope = { ...input, root: w.root, taskId: 'test', grantId: 'grant', planHash: 'plan' }
    const candidate = integrateWorkspaces(store, scope, [{ id: w.id, actor: 'editor' }], input.valid)
    recordAcceptance(store, candidate.id, { reviewer: 'reviewer', assignment: 'verify', passed: true,
      evidence: 'byte check', environment: 'fixture', paths: candidate.paths, digest: candidate.digest }, input.valid)
    store.db.exec(`CREATE TRIGGER fail_publish BEFORE UPDATE ON kv
      WHEN new.key GLOB 'workspace-integration:*' AND new.value ->> '$.state'='published'
      BEGIN SELECT RAISE(ABORT, 'publish commit interrupted'); END`)
    expect(() => publishIntegration(store, candidate.id, input.valid)).toThrow('publish commit interrupted')
    for (let count = 0; count < 3; count++) {
      if (count) { reopen(); recoverIntegrations(store) }
      expect(getIntegration(store, candidate.id).state).toBe('review')
      for (const id of [w.id, candidate.targetId]) {
        const held = loadWorkspace(store, id)
        expect(held.state).toBe('delivered')
        expect(() => recycleWorkspace(store, id)).toThrow()
        expect(readFileSync(join(held.directory, 'tracked.txt'), 'utf8')).toBe('edited')
        expect(held.baseline['tracked.txt']!.sha256).toBe(workspaceSha('用户编辑\r\n'))
      }
      expect(readFileSync(join(project, 'tracked.txt'), 'utf8')).toBe('edited')
      expect(store.db.prepare('pragma integrity_check').get()?.integrity_check).toBe('ok')
    }
  })
  it('W37 retains failed proofs, archived conflicts, prior targets and pending writes until the entire chain settles', () => {
    const w = prepareWorkspace(store, input)
    markDelivered(w.id)
    const parent = { id: 'parent', targetId: w.id, state: 'superseded', proofs: [], conflicts: [] }
    const record = { id: 'next', targetId: 'target', state: 'publishing', parent: parent.id, journal: { id: 'write' } }
    store.set('workspace-integration:parent', parent)
    store.set('workspace-integration:next', record)
    expect(() => recycleWorkspace(store, w.id)).toThrow()
    store.set('workspace-integration:next', { ...record, state: 'published', sources: [{ id: w.id }] })
    store.set('workspace-write:next', { id: 'write', state: 'pending', claims: [] })
    expect(() => recycleWorkspace(store, w.id)).toThrow()
    store.set('workspace-write:next', { id: 'write', state: 'complete' })
    store.set('workspace-integration:parent', { ...parent, conflicts: [{ path: 'tracked.txt', reason: 'overlap' }] })
    expect(() => recycleWorkspace(store, w.id)).toThrow()
    store.set('workspace-integration:parent', { ...parent, state: 'failed', targetId: 'other',
      proofs: [{ assignment: w.key, passed: false }] })
    reopen()
    expect(() => recycleWorkspace(store, w.id)).toThrow()
    expect(readFileSync(join(w.directory, 'tracked.txt'), 'utf8')).toBe('用户编辑\r\n')
    store.set('workspace-integration:parent', parent)
    expect(recycleWorkspace(store, w.id).state).toBe('recycled')
  })
  it('W45 bounds growth over 48 independent cycles and refuses a stale authorization', () => {
    for (let n = 0; n < 48; n++) {
      const request = { ...input, key: 'cycle-' + n, maxCount: 1 }
      const w = prepareWorkspace(store, request)
      expect(validateWorkspace(store, w.id, request).id).toBe(w.id)
      expect(() => prepareWorkspace(store, { ...request, key: randomUUID() })).toThrow()
      markDelivered(w.id)
      recycleWorkspace(store, w.id)
      expect(existsSync(w.directory)).toBe(false)
      expect(loadWorkspace(store, w.id).state).toBe('recycled')
    }
    expect(listWorkspaces(store).filter(w => w.state !== 'recycled')).toEqual([])
    expect(store.db.prepare("SELECT count(*) AS count FROM kv WHERE key GLOB 'resource-lease:*' AND json_extract(value,'$.state') != 'released'").get()!.count).toBe(0)
  }, 900000)
})

function gitFixture() {
  const metadata = join(base, 'metadata')
  mkdirSync(metadata)
  const original = '1'.repeat(40), revision = '2'.repeat(40)
  const writes: string[][] = []
  const run: GitDriver = (root, args) => {
    const ok = (stdout = '') => ({ code: 0, stdout })
    switch (args[0]) {
      case 'rev-parse':
        if (args.includes('--show-toplevel')) return ok(root)
        if (args.includes('--absolute-git-dir') || args.includes('--git-common-dir')) return ok(metadata)
        if (args.at(-1) === 'HEAD^{commit}') return ok(original)
        if (args.at(-1)?.startsWith('refs/agents/')) return ok(revision)
        throw Error('unsupported probe')
      case 'ls-files': return ok(args.includes('--stage') ? '100644 ' + revision + ' 0\ttracked.txt\0' : 'temp.log\0')
      case 'ls-tree': return ok('100644 blob ' + original + '\ttracked.txt\0')
      case 'update-ref':
        writes.push(args)
        if (args.at(-1) !== original) return { code: 128, stdout: '' }
        return ok()
      default: throw Error('unexpected Git method')
    }
  }
  const grant = { ...input, rootId: workspaceObjectId(project), commonId: workspaceObjectId(metadata), manage: true }
  return { metadata, original, revision, run, writes, grant }
}

describe('host-only Git arbitration with protocol doubles', () => {
  it('W07 owner-only Git preview binds a project version and rejects edited or replayed approval payloads', async () => {
    const host = clusterHost()
    try {
      const p = host.store.cluster.projects.get('fixture-project')!
      host.store.cluster.projects.save({ ...p, working_directory: project })
      const draft = { action: 'disable', expected_version: p.version ?? 1, files: [] }
      const path = 'projects/fixture-project/git', headers = { 'idempotency-key': randomUUID() }
      expect(() => previewProjectGit(host.store, p.id, draft, { actor: 'foreign', idempotency_key: randomUUID() })).toThrow()
      const preview = await host.request('POST', path + '/preview', draft, headers)
      expect(preview.status).toBe(200)
      const input = { ...draft, basis: (preview.body as { basis: string }).basis, approved: true }
      expect((await host.request('PUT', path, { ...input, approved: false }, headers)).status).not.toBe(200)
      expect((await host.request('PUT', path, { ...input, root: project }, headers)).status).not.toBe(200)
      expect((await host.request('PUT', path, { ...input, expected_version: 99 }, headers)).status).toBe(409)
      expect(host.store.get('workspace-policy:' + p.id)).toBeUndefined()
      const result = await host.request('PUT', path, input, headers)
      expect(result).toMatchObject({ status: 200, body: { action: 'disable' } })
      expect(await host.request('PUT', path, input, headers)).toEqual(result)
      expect((await host.request('PUT', path, input, { 'idempotency-key': randomUUID() })).status).toBe(409)
      expect(host.store.get('workspace-policy:' + p.id)).toMatchObject({ revision: 1 })
      expect(existsSync(join(project, '.git'))).toBe(false)
    } finally { host.close() }
  })
  it('W05 shares common-directory keys while separating private and internal ref keys', () => {
    const { run } = gitFixture()
    const repo = inspectWorkspaceGit(project, run)
    const second = { ...repo, privateId: 'another-private-tree' }
    const coordinator = resourcesFor(store)
    const acquire = (resource: string) => coordinator.acquire({ ...input, root: repo.top!, key: randomUUID(),
      resources: [resource], claims: [], mode: 'host', reason: 'fixture' })
    const a = acquire(gitResource(repo, 'admin'))
    expect(() => acquire(gitResource(second, 'admin'))).toThrow()
    const b = acquire(gitResource(repo, 'private')), c = acquire(gitResource(second, 'private'))
    const d = acquire(gitResource(repo, 'ref', 'refs/agents/a'))
    const e = acquire(gitResource(second, 'ref', 'refs/agents/b'))
    expect(() => acquire(gitResource(second, 'ref', 'refs/agents/a'))).toThrow()
    expect(() => acquire(gitResource(second, 'maintenance'))).toThrow()
    for (const lease of [a, b, c, d, e]) expect(coordinator.finish(lease)).toBe(true)
  })
  it('W06 distinguishes HEAD, staged and actual working bytes without serializing project bytes', () => {
    const { run, original, revision } = gitFixture()
    const git = inspectWorkspaceGit(project, run)
    expect(git.committed?.['tracked.txt']).toContain(original)
    expect(git.staged?.['tracked.txt']).toContain(revision)
    expect(JSON.stringify(git)).not.toContain('用户编辑')
    expect(() => prepareWorkspace(store, input)).toThrow()
    expect(readFileSync(join(project, 'tracked.txt'), 'utf8')).toBe('用户编辑\r\n')
  })
  it('W07 declines to initialize without a separate grant and excludes a nested repository boundary', () => {
    const none: GitDriver = () => ({ code: 128, stdout: '', noRepo: true })
    expect(() => manageWorkspaceGit(store, { ...input, rootId: workspaceObjectId(project) }, { kind: 'init' }, none)).toThrow()
    expect(existsSync(join(project, '.git'))).toBe(false)
    mkdirSync(join(project, 'inner'))
    writeFileSync(join(project, 'inner', '.git'), 'invalid synthetic marker')
    writeFileSync(join(project, 'inner', 'other'), 'must not copy')
    expect(() => prepareWorkspace(store, input)).toThrow()
    expect(listWorkspaces(store)).toHaveLength(0)
    input.nativeGit = true
    input.worktreeGrant = initializeFixtureGit(store, project, input.projectId, input.owner, ['tracked.txt'])
    expect(prepareWorkspace(store, input).baseline.inner).toBeUndefined()
    expect(() => prepareWorkspace(store, { ...input, key: 'foreign', writes: ['inner/other'] })).toThrow()
  })
  it('W28 checks private and shared locks, preserves lock contents and uses a conditional internal ref update', () => {
    const { metadata, original, revision, run, grant, writes } = gitFixture()
    const op = { kind: 'update' as const, ref: 'refs/agents/output', from: original, to: revision }
    for (const name of ['index.lock', 'config.lock']) {
      const path = join(metadata, name)
      writeFileSync(path, 'other operator')
      expect(() => manageWorkspaceGit(store, grant, op, run)).toThrow()
      expect(readFileSync(path, 'utf8')).toBe('other operator')
      renameSync(path, path + '.saved-by-owner')
    }
    expect(writes).toHaveLength(0)
    expect(() => manageWorkspaceGit(store, grant, { ...op, ref: 'refs/heads/main' }, run)).toThrow()
    expect(manageWorkspaceGit(store, grant, op, run).state).toBe('released')
    expect(manageWorkspaceGit(store, grant, op, run).result).toBe(revision)
    expect(writes).toEqual([['update-ref', '--no-deref', op.ref, revision, original]])
    expect(() => manageWorkspaceGit(store, { ...grant, key: 'stale' }, { ...op, from: '0'.repeat(40) }, run)).toThrow()
    expect(writes).toHaveLength(2)
    for (let n = 0; n < 2; n++) {
      reopen()
      expect(() => manageWorkspaceGit(store, { ...grant, key: 'stale' }, { ...op, from: '0'.repeat(40) }, run)).toThrow()
      expect(writes).toHaveLength(2)
    }
  })
  it('W27 W28 retains interrupted admin operations, prevents file fallback and never retries a missing Git receipt', () => {
    const { run, grant, original, revision } = gitFixture()
    const op = { kind: 'update' as const, ref: 'refs/agents/output', from: original, to: revision }
    let called = 0
    const crash: GitDriver = (root, args) => {
      if (args[0] === 'update-ref') {
        called++
        throw Error('stopped after external write')
      }
      return run(root, args)
    }
    expect(() => manageWorkspaceGit(store, grant, op, crash)).toThrow('stopped after external write')
    for (let n = 0; n < 2; n++) {
      reopen()
      expect(() => manageWorkspaceGit(store, grant, op, crash)).toThrow()
      expect(called).toBe(1)
      expect(() => prepareWorkspace(store, { ...input, key: randomUUID() })).toThrow()
      expect(listWorkspaces(store)).toHaveLength(0)
    }
  })
})
