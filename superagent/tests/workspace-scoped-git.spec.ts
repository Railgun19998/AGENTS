/** Real local Git, temporary projects and SQLite. No model or user project. */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { join, resolve, toNamespacedPath } from 'node:path'
import koffi from 'koffi'
import { afterEach, expect, it, vi } from 'vitest'
import { deliveryHost } from './fixtures/task-delivery.ts'
import { canonical } from '../src/cluster/file-storage.ts'
import { nativeBase, nativeObserved } from '../src/cluster/native-worktree.ts'
import { type WorkspaceScanCache } from '../src/cluster/workspace-files.ts'
import { executionPolicy, inspectWorkspaceGit, projectWorktreeSetup } from '../src/cluster/workspace-git.ts'
import { getIntegration, integrateWorkspaces, publicationCurrent, recordAcceptance } from '../src/cluster/workspace-integration.ts'
import { publishIntegration, recoverIntegrations } from '../src/cluster/workspace-publish.ts'
import { prepareWorkspace, recycleWorkspace, transitionWorkspace, validateWorkspace, workspaceManifest } from '../src/cluster/workspace-store.ts'
import * as driver from '../src/cluster/workspace-git.ts'
import { normalizeWorkspaceInputs } from '../src/cluster/workspace-inputs.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })
const projectId = 'delivery-project', owner = 'local-owner', valid = () => true
const source = 'app/src/lesson.ts', config = 'app/config.json', result = 'artifacts/p7/result.txt'
const inputPaths = normalizeWorkspaceInputs(['app/src', config, 'artifacts/p7'])
function fixture() {
  const h = deliveryHost({ async run() { throw Error('unexpected model call') } }, undefined, true)
  cleanup.push(() => h.close())
  const root = canonical(h.directory)
  const gitAt = (cwd: string, ...args: string[]) => {
    const bin = process.platform === 'win32' ? resolve(process.env.ProgramFiles!, 'Git/cmd/git.exe') : '/usr/bin/git'
    const empty = process.platform === 'win32' ? 'NUL' : '/dev/null'
    return execFileSync(bin, ['--no-optional-locks', '-c', 'core.hooksPath=' + empty, '-c', 'core.autocrlf=false',
      '-c', 'user.name=fixture', '-c', 'user.email=test@invalid', ...args], { cwd, windowsHide: true, encoding: 'utf8',
      env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '' } })
  }
  const git = (...args: string[]) => gitAt(root, ...args)
  for (const p of ['app/src', 'app/tmp', 'artifacts/p6/avd']) mkdirSync(join(root, p), { recursive: true })
  git('init', '--quiet', '--template=', '--', '.')
  const write = (path: string, data: string) => writeFileSync(join(root, path), data)
  write(source, 'tracked\n')
  write(config, 'original')
  write('other', 'unrelated')
  write('.gitignore', 'app/tmp/\napp/src/*.tmp\n')
  git('add', '--', 'app', 'other', '.gitignore')
  git('commit', '-qm', 'baseline')
  write(config, 'staged')
  git('add', '--', config)
  write(config, 'working')
  write('app/src/ignored.tmp', 'ignored')
  write('app/tmp/ignored', 'ignored')
  write('app/src/new.ts', 'untracked')
  write('artifacts/p6/avd/cache.img', '')
  truncateSync(join(root, 'artifacts/p6/avd/cache.img'), 66 * 1024 ** 2)
  const setup = projectWorktreeSetup(h.store, projectId, owner)
  setup.enable('enable', setup.preview().basis, () => {})
  const scope = { root, owner, projectId, taskId: 'task', grantId: 'grant', planHash: 'plan', authorization: 'approved',
    nativeGit: true as const, worktreeGrant: executionPolicy(h.store, projectId)!.authorization, inputPaths }
  const input = { ...scope, valid, key: 'worker', writes: [result] }
  function candidate() {
    const w = prepareWorkspace(h.store, input)
    transitionWorkspace(h.store, w.id, 'running')
    writeFileSync(join(w.directory, result), 'new result')
    transitionWorkspace(h.store, w.id, 'stopped')
    const c = integrateWorkspaces(h.store, scope, [{ id: w.id, actor: 'worker' }], valid)
    expect(c.conflicts).toEqual([])
    return recordAcceptance(h.store, c.id, { reviewer: 'independent', assignment: 'verify', digest: c.digest,
      environment: 'fixture', evidence: 'checked', paths: c.paths, passed: true }, valid)
  }
  return { h, root, input, write, git, gitAt, candidate }
}

it.runIf(process.platform === 'win32' && process.arch === 'x64').each([false, true])(
  'checks the exact empty directory after Git unregisters a pinned tree, foreign file %s', foreign => {
    const { h, input } = fixture()
    const w = prepareWorkspace(h.store, { ...input, taskId: undefined })
    transitionWorkspace(h.store, w.id, 'stopped')
    transitionWorkspace(h.store, w.id, 'delivered')
    const run = driver.worktreeCommand, extra = join(w.directory, 'unexpected.txt')
    let removals = 0, checked = 0
    const spy = vi.spyOn(driver, 'worktreeCommand').mockImplementation((root, args, data, check) => {
      if (args[0] !== 'worktree' || args[1] !== 'remove') return run(root, args, data, check)
      removals++
      // List access without delete sharing keeps the directory in place
      // while still allowing Git's own status check to run.
      const lib = koffi.load('kernel32.dll')
      const open = lib.func('intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)')
      const close = lib.func('int __stdcall CloseHandle(intptr_t)')
      const held = open(toNamespacedPath(w.directory), 0x81, 3, null, 3, 0x02200000, null)
      expect(Number(held)).not.toBe(-1)
      try {
        return run(root, args, data, () => {
          close(held)
          checked++
          expect(existsSync(w.worktree!.privateDir)).toBe(false)
          if (foreign) writeFileSync(extra, 'preserve')
          check!()
        })
      } finally { if (!checked) close(held) }
    })
    try {
      if (foreign) {
        expect(() => recycleWorkspace(h.store, w.id)).toThrow()
        expect(readFileSync(extra, 'utf8')).toBe('preserve')
      } else {
        expect(recycleWorkspace(h.store, w.id).state).toBe('recycled')
        expect(existsSync(w.directory)).toBe(false)
      }
      expect([removals, checked]).toEqual([1, 1])
    } finally { spy.mockRestore() }
  }, 60000)

it('filters Git enumeration, preserves staged and working bytes and never treats omitted files as deletions', () => {
  const { h, root, input, write, git, gitAt } = fixture()
  expect(nativeBase(root, ['.']).manifest['artifacts/p6/avd/cache.img']).toBeUndefined()
  const gitView = inspectWorkspaceGit(root, undefined, false, undefined, inputPaths)
  expect(Object.keys(gitView.committed!).sort()).toEqual([config, source])
  expect(Object.keys(gitView.staged!).sort()).toEqual([config, source])
  const selected = nativeBase(root, ['app/tmp/ignored', 'app/src']).manifest
  expect(selected['app/tmp/ignored']).toBeUndefined()
  expect(selected['app/src/ignored.tmp']).toBeUndefined()
  expect(selected['app/src/new.ts']).toBeDefined()
  const w = prepareWorkspace(h.store, input)
  expect(w.native?.commit).not.toBe(w.native?.head)
  expect(w).not.toHaveProperty('baselineDir')
  expect(gitAt(w.directory, 'show', 'HEAD:' + source)).toBe('tracked\n')
  expect(readFileSync(join(w.directory, config), 'utf8')).toBe('working')
  expect(existsSync(join(w.directory, 'artifacts/p6'))).toBe(false)
  expect(existsSync(join(w.directory, 'other'))).toBe(true)
  expect(gitAt(w.directory, 'ls-files', '-t', '--', 'other').trim()).toBe('H other')
  expect(git('ls-files', '-t', '--', 'other').trim()).toBe('H other')
  expect(git('show', ':' + config)).toBe('staged')
  write('artifacts/p6/unrelated', 'outside the selection')
  expect(validateWorkspace(h.store, w.id, input).id).toBe(w.id)
  write('app/src/another.ts', 'new dependency')
  expect(() => validateWorkspace(h.store, w.id, input)).toThrow()
  const large = prepareWorkspace(h.store, { ...input, inputPaths: ['artifacts'], key: 'large' })
  expect(statSync(join(large.directory, 'artifacts/p6/avd/cache.img')).size).toBe(69206016)
}, 60000)

it('admits a named build output through integration and verification, never an entire sibling cache', () => {
  const { h, root, input, write, git, gitAt } = fixture()
  const apk = 'artifacts/p7/build/lesson.apk'
  const paths = normalizeWorkspaceInputs([...inputPaths, apk])
  expect(paths).toContain(apk)
  mkdirSync(join(root, 'artifacts/p7/build'), { recursive: true })
  write('artifacts/p7/build/archive.apk', 'private history')
  write('artifacts/p7/build/.gitignore', 'archive.apk\n')
  const scope = { ...input, inputPaths: paths, writes: [apk] }
  const w = prepareWorkspace(h.store, scope)
  expect(existsSync(join(w.directory, 'artifacts/p7/build/archive.apk'))).toBe(false)
  expect(gitAt(w.directory, 'ls-files', '-t', '--', 'artifacts/p7/build/archive.apk').trim()).toBe('')
  writeFileSync(join(w.directory, apk), 'candidate')
  transitionWorkspace(h.store, w.id, 'stopped')
  const c = integrateWorkspaces(h.store, scope, [{ id: w.id, actor: 'worker' }], valid)
  expect(c.conflicts).toEqual([])
  expect(c.paths).toContain(apk)
  const review = prepareWorkspace(h.store, { ...scope, root: c.directory, key: 'review', writes: [] })
  expect(readFileSync(join(review.directory, apk), 'utf8')).toBe('candidate')
  expect(existsSync(join(review.directory, 'artifacts/p7/build/archive.apk'))).toBe(false)
  recordAcceptance(h.store, c.id, { reviewer: 'independent', assignment: 'review', digest: c.digest,
    environment: 'fixture', evidence: 'checked', paths: c.paths, passed: true }, valid)
  const published = publishIntegration(h.store, c.id, valid)
  expect(published.state).toBe('published')
  write('artifacts/p6/other.apk', 'unrelated')
  expect(publicationCurrent(h.store, published)).toBe(true)
  expect(readFileSync(join(root, apk), 'utf8')).toBe('candidate')
  expect(readFileSync(join(root, 'artifacts/p7/build/archive.apk'), 'utf8')).toBe('private history')
}, 60000)

it('guards selected directory membership through publishing, leaving unrelated siblings untouched', () => {
  const { h, root, candidate, write } = fixture()
  const c = candidate()
  const published = publishIntegration(h.store, c.id, valid, phase => {
    if (phase === 'staged') write('artifacts/p6/other', 'external update')
  })
  expect(readFileSync(join(root, result), 'utf8')).toBe('new result')
  expect(statSync(join(root, 'artifacts/p6/avd/cache.img')).size).toBe(66 * 1024 ** 2)
  write('app/other', 'unrelated')
  expect(publicationCurrent(h.store, published)).toBe(true)
  write('app/src/another.ts', 'new dependency')
  expect(publicationCurrent(h.store, published)).toBe(false)
}, 60000)

it('rejects a changed dependency before writing and recovers the journal with the same selection', async () => {
  const { h, root, candidate, write } = fixture()
  const c = candidate()
  expect(() => publishIntegration(h.store, c.id, valid, phase => {
    if (phase === 'before') write(config, 'changed')
  })).toThrow()
  expect(existsSync(join(root, result))).toBe(false)
  await h.reopen()
  recoverIntegrations(h.store)
  const saved = getIntegration(h.store, c.id)
  expect(saved.state).toBe('review')
  // The original artifacts/ parent already contains p6. Publication keeps it in place.
  expect(saved.journal!.items.map(x => x.path).sort()).toEqual(saved.paths.filter(p => p !== 'artifacts').sort())
  expect(saved.journal!.items.every(x => x.state === 'unchanged')).toBe(true)
  expect(statSync(join(root, 'artifacts/p6/avd/cache.img')).size).toBe(69206016)
  expect(readFileSync(join(root, config), 'utf8')).toBe('changed')
}, 60000)

it('reuses only matching file observations within a publication and always inspects private writes', () => {
  const { h, input, root, write } = fixture()
  expect(() => nativeObserved(root, ['other/child'])).toThrowError(expect.objectContaining({ code: 'workspace_changed' }))
  const scanCache: WorkspaceScanCache = new Map()
  const scan = () => nativeObserved(root, [config, source], scanCache)
  const initial = scan()
  write(config, 'updated')
  const second = scan()
  expect(second[source]).toBe(initial[source])
  expect(second[config]!.sha256).not.toBe(initial[config]!.sha256)
  const w = prepareWorkspace(h.store, input)
  expect(workspaceManifest(w.directory, true, w)['app/src/new.ts']).toBeDefined()
  writeFileSync(join(w.directory, 'app/src/hidden.tmp'), 'unapproved')
  expect(() => workspaceManifest(w.directory, true, w)).toThrow()
}, 60000)
