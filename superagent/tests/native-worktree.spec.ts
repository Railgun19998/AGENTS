/** Real Git and SQLite, no host service or model. */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { canonical, fileObjectId } from '../src/cluster/file-storage.ts'
import { nativeBase, nativeCheckout, nativeDiff, nativeManifest, nativeMerge, nativeSnapshot } from '../src/cluster/native-worktree.ts'
import { executionPolicy, projectWorktreeSetup, inspectWorkspaceGit } from '../src/cluster/workspace-git.ts'
import * as driver from '../src/cluster/workspace-git.ts'
import { getIntegration, integrateWorkspaces, publicationCurrent, recordAcceptance } from '../src/cluster/workspace-integration.ts'
import { publishIntegration, recoverIntegrations } from '../src/cluster/workspace-publish.ts'
import { prepareWorkspace, recycleWorkspace, transitionWorkspace } from '../src/cluster/workspace-store.ts'

const clean: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of clean.splice(0)) await dispose() })
function fixture() {
  const scratch = resolve('../.cache')
  mkdirSync(scratch, { recursive: true })
  const area = mkdtempSync(join(scratch, 'agent-native-'))
  const root = canonical(join(area, 'project')), host = join(area, 'host')
  mkdirSync(join(root, 'src'), { recursive: true })
  mkdirSync(host)
  const store = new Store(join(host, 'test.sqlite'))
  clean.push(async () => {
    store.close()
    if (dirname(area) !== scratch || !basename(area).startsWith('agent-native-')) throw Error('Invalid scratch root')
    await rm(area, { recursive: true, force: true, maxRetries: 8 })
  })
  const owner = 'owner', projectId = 'fixture'
  store.cluster.projects.add({ id: projectId, name: 'fixture', owner, working_directory: root, created_at: new Date().toISOString() })
  const bin = process.platform === 'win32' ? resolve(process.env.ProgramFiles!, 'Git/cmd/git.exe') : '/usr/bin/git'
  const empty = process.platform === 'win32' ? 'NUL' : '/dev/null'
  const git = (...args: string[]) => execFileSync(bin, ['--no-optional-locks', '-c', 'core.hooksPath=' + empty,
    '-c', 'core.autocrlf=false', '-c', 'user.email=test@invalid', '-c', 'user.name=fixture', ...args], { cwd: root,
    windowsHide: true, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: empty,
      GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '' } }).trim()
  const write = (name: string, text: string) => writeFileSync(join(root, name), text)
  git('init', '--quiet', '--template=', '--', '.')
  write('src/main.ts', 'one\ntwo\nthree\nfour\nfive\n')
  write('note', 'retained')
  write('.gitignore', '*.ignored\n')
  git('add', '--', 'src/main.ts', 'note', '.gitignore')
  git('commit', '-qm', 'baseline')
  const setup = projectWorktreeSetup(store, projectId, owner)
  setup.enable('controller', setup.preview().basis, () => {})
  const authorization = executionPolicy(store, projectId)!.authorization
  const repo = inspectWorkspaceGit(root, undefined, true)
  const checkout = (base: ReturnType<typeof nativeBase>, commit = base.commit) => {
    const parent = mkdtempSync(join(host, 'worker-'))
    return nativeCheckout(store, { key: randomUUID(), projectId, owner, authorization, root, rootId: fileObjectId(root),
      valid: () => true, manage: true, commonId: repo.commonId }, join(parent, 'tree'), { ...base, commit })
  }
  return { root, store, git, write, checkout, authorization, projectId, owner }
}

it('uses explicit untracked files and dirty bytes without scanning unrelated AVD images or running user filters', () => {
  const { root, git, checkout, write } = fixture()
  write('src/main.ts', 'staged\n')
  git('add', '--', 'src/main.ts')
  write('src/main.ts', 'working\r\n')
  write('src/new.ts', 'export const lesson = 1\n')
  write('src/local.ignored', 'ignore')
  write('src/.env', 'hidden')
  write('src/private.txt', 'password="synthetic-value"')
  write('src/empty', '')
  write('cache.img', '')
  truncateSync(join(root, 'cache.img'), 700 * 1024 ** 2)
  mkdirSync(join(root, 'src/.p7-run/avd'), { recursive: true })
  write('src/.p7-run/avd/cache.img', 'not an input')
  write('.gitattributes', '*.ts filter=fixture text eol=lf\n')
  git('config', 'filter.fixture.smudge', 'false')
  git('config', 'filter.fixture.clean', 'false')
  git('config', 'filter.fixture.required', 'true')
  const index = readFileSync(join(root, '.git/index')), head = git('rev-parse', 'HEAD')
  const base = nativeBase(root, ['.', 'src', '.gitattributes'])
  const same = nativeBase(root, ['.', 'src', '.gitattributes'])
  expect(base.commit).toBe(same.commit)
  expect(base.commit).not.toBe(head)
  expect(base.manifest['src/new.ts']).toBeDefined()
  const w = checkout(base)
  expect(w.head).toBe(base.commit)
  expect(readFileSync(join(w.directory, 'src/main.ts'), 'utf8')).toBe('working\r\n')
  expect(statSync(join(w.directory, 'src/empty')).size).toBe(0)
  for (const path of ['src/local.ignored', 'src/.env', 'src/private.txt', 'cache.img', 'src/.p7-run']) {
    expect(existsSync(join(w.directory, path))).toBe(false)
  }
  expect(nativeManifest(w.directory, w.head)['src/main.ts']!.sha256).toBe(base.manifest['src/main.ts']!.sha256)
  expect(nativeSnapshot(w, []).changes).toEqual([])
  mkdirSync(join(w.directory, '.agents-verify'))
  writeFileSync(join(w.directory, '.agents-verify/result'), 'verifier scratch')
  expect(() => nativeSnapshot(w, [])).toThrow()
  expect(nativeSnapshot(w, [], true).changes).toEqual([])
  writeFileSync(join(w.directory, 'outside.ignored'), 'not authorized')
  expect(() => nativeSnapshot(w, [], true)).toThrow()
  expect(() => nativeSnapshot(w, ['src'], true)).toThrow()
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(readFileSync(join(root, '.git/index'))).toEqual(index)
}, 60000)

it('merges independent changes on a common commit and keeps overlapping versions for review', () => {
  const { root, checkout, git } = fixture()
  const base = nativeBase(root)
  const a = checkout(base), b = checkout(base)
  expect(a.privateId).not.toBe(b.privateId)
  const file = 'src/main.ts'
  const commands = vi.spyOn(driver, 'nativeGitCommand')
  try {
    expect(nativeBase(root).commit).toBe(base.head)
    expect(nativeSnapshot(a, [file]).commit).toBe(base.head)
    expect(nativeSnapshot(b, []).commit).toBe(base.head)
    expect(commands.mock.calls.every(([, args]) => ['ls-tree', 'ls-files'].includes(args[0]!))).toBe(true)
  } finally { commands.mockRestore() }
  writeFileSync(join(a.directory, file), 'A\ntwo\nthree\nfour\nfive\n')
  writeFileSync(join(b.directory, file), 'one\ntwo\nthree\nfour\nB\n')
  const left = nativeSnapshot(a, [file]), right = nativeSnapshot(b, ['src'])
  const merged = nativeMerge(root, base.commit, left.commit, right.commit)
  expect(merged.conflicts).toEqual([])
  expect(nativeDiff(root, base.commit, merged.commit!)).toEqual([file])
  const review = checkout(base, merged.commit)
  expect(readFileSync(join(review.directory, file), 'utf8')).toBe('A\ntwo\nthree\nfour\nB\n')
  writeFileSync(join(b.directory, file), 'B\ntwo\nthree\nfour\nfive\n')
  const overlapping = nativeSnapshot(b, ['src'])
  expect(nativeMerge(root, base.commit, left.commit, overlapping.commit)).toEqual({ conflicts: [file] })
  expect(git('rev-parse', 'HEAD')).toBe(base.head)
  expect(readFileSync(join(root, file), 'utf8')).toBe('one\ntwo\nthree\nfour\nfive\n')
}, 90000)

it('supports tracked files over 64 MiB, detects out-of-scope edits and rejects credential additions', () => {
  const { root, write, checkout, git } = fixture()
  write('src/release.bin', '')
  truncateSync(join(root, 'src/release.bin'), 66 * 1024 ** 2)
  git('add', '--', 'src/release.bin')
  git('commit', '-qm', 'tracked release')
  write('src/untracked.bin', '')
  truncateSync(join(root, 'src/untracked.bin'), 9 * 1024 ** 2)
  const base = nativeBase(root, ['src'])
  const w = checkout(base)
  expect(existsSync(join(w.directory, 'note'))).toBe(true)
  expect(statSync(join(w.directory, 'src/release.bin')).size).toBe(66 * 1024 ** 2)
  expect(nativeManifest(w.directory, w.head)['src/untracked.bin']!.bytes).toBe(9 * 1024 ** 2)
  expect(nativeSnapshot(w, []).changes).toEqual([])
  writeFileSync(join(w.directory, 'src/main.ts'), 'changed')
  expect(() => nativeSnapshot(w, [])).toThrow()
  writeFileSync(join(w.directory, 'src/main.ts'), 'password="synthetic-must-not-be-written"')
  expect(() => nativeSnapshot(w, ['src'])).toThrow()
}, 60000)

it('omits even tracked credentials without dropping legitimate config lookups', () => {
  const { root, write, checkout, git } = fixture()
  write('.env', 'hidden')
  write('src/confidential.txt', 'password="synthetic-value"')
  write('src/app.py', 'password = local_key(path)\n')
  write('src/build.gradle.kts', 'storePassword = credentials.getValue("store")\n')
  git('add', '--', '.env', 'src/confidential.txt', 'src/app.py', 'src/build.gradle.kts')
  git('commit', '-qm', 'fixture')
  const index = readFileSync(join(root, '.git/index')), head = git('rev-parse', 'HEAD')
  const base = nativeBase(root)
  const w = checkout(base)
  expect(existsSync(join(w.directory, '.env'))).toBe(false)
  expect(existsSync(join(w.directory, 'src/confidential.txt'))).toBe(false)
  expect(existsSync(join(w.directory, 'src/app.py'))).toBe(true)
  expect(existsSync(join(w.directory, 'src/build.gradle.kts'))).toBe(true)
  expect(() => nativeBase(root, ['src'], ['src/confidential.txt'])).toThrow()
  expect(git('rev-parse', 'HEAD')).toBe(head)
  expect(readFileSync(join(root, '.git/index'))).toEqual(index)
}, 60000)

const valid = () => true
it('reclaims large tracked files from a sealed checkout without touching the original', () => {
  const { root, owner, projectId, store, write, git, authorization } = fixture()
  const file = 'src/release.bin'
  write(file, '')
  truncateSync(join(root, file), 69206016)
  git('add', '--', file)
  git('commit', '-qm', 'release')
  const w = prepareWorkspace(store, { root, owner, projectId, worktreeGrant: authorization,
    authorization: 'approved', key: 'cleanup', writes: [], valid, nativeGit: true })
  for (const state of ['running', 'stopped', 'integrating', 'frozen', 'delivering', 'delivered'] as const)
    transitionWorkspace(store, w.id, state)
  expect(recycleWorkspace(store, w.id).state).toBe('recycled')
  expect(existsSync(w.directory)).toBe(false)
  expect(statSync(join(root, file)).size).toBe(69206016)
}, 90000)

it('blocks conflicting native sources without writing either proposal into the original', () => {
  const { root, owner, store, projectId, authorization } = fixture()
  const scope = { root, owner, projectId, worktreeGrant: authorization, taskId: 'conflicting', grantId: 'grant',
    authorization: 'approved', planHash: 'plan', nativeGit: true as const, inputPaths: ['note'] }
  const before = readFileSync(join(root, 'note'))
  const sources = ['one','two'].map(actor => {
    const w = prepareWorkspace(store, { ...scope, valid, key: actor, writes: ['note'] })
    transitionWorkspace(store, w.id, 'running')
    writeFileSync(join(w.directory, 'note'), actor)
    transitionWorkspace(store, w.id, 'stopped')
    return { id: w.id, actor }
  })
  const c = integrateWorkspaces(store, scope, sources, valid)
  expect(c.state).toBe('conflict')
  expect(c.conflicts).toMatchObject([{ path: 'note', source: sources[1]!.id, reason: 'overlap' }])
  expect(() => publishIntegration(store,c.id,valid)).toThrow()
  expect(readFileSync(join(root,'note'))).toEqual(before)
}, 90000)

function verified(large = false) {
  const f = fixture()
  const { root, owner, store, projectId, write } = f
  const result = 'artifacts/p72/result.txt', image = 'artifacts/p6/avd/cache.img'
  mkdirSync(join(root, 'artifacts/p6/avd'), { recursive: true })
  write(image, '')
  truncateSync(join(root, image), 700 * 1024 ** 2)
  const scope = { root, owner, projectId, worktreeGrant: f.authorization, taskId: 'task', grantId: 'grant',
    authorization: 'approved', planHash: 'plan', nativeGit: true as const, inputPaths: [result] }
  const w = prepareWorkspace(store, { ...scope, valid, key: 'worker', writes: [result] })
  transitionWorkspace(store, w.id, 'running')
  expect(statSync(join(w.directory, 'artifacts/p72')).isDirectory()).toBe(true)
  writeFileSync(join(w.directory, result), 'result')
  if (large) truncateSync(join(w.directory, result), 66 * 1024 ** 2)
  transitionWorkspace(store, w.id, 'stopped')
  const c = integrateWorkspaces(store, scope, [{ id: w.id, actor: 'worker' }], valid)
  expect(c.conflicts).toEqual([])
  const candidate = recordAcceptance(store, c.id, { reviewer: 'reviewer', assignment: 'verify', digest: c.digest,
    environment: 'fixture', evidence: 'checked', paths: c.paths, passed: true }, valid)
  return { ...f, result, image, candidate }
}

it('publishes only approved Git changes beside historical images and keeps the index intact', () => {
  const { root, store, result, candidate, image, write } = verified(true)
  const index = readFileSync(join(root, '.git/index')), address = fileObjectId(join(root, 'artifacts'))
  const c = publishIntegration(store, candidate.id, valid)
  expect(c.state).toBe('published')
  expect(statSync(join(root, result)).size).toBe(66 * 1024 ** 2)
  expect(fileObjectId(join(root, 'artifacts'))).toBe(address)
  expect(statSync(join(root, image)).size).toBe(700 * 1024 ** 2)
  expect(readFileSync(join(root, '.git/index'))).toEqual(index)
  write('artifacts/p6/other', 'changed ignored file')
  write('unrelated', 'outside approved inputs')
  expect(publicationCurrent(store, c)).toBe(true)
  write('note', 'tracked dependency changed')
  expect(publicationCurrent(store, c)).toBe(false)
}, 90000)

it('preserves a competing addition to an approved output and classifies it as unknown during recovery', () => {
  const { root, store, result, candidate, write } = verified()
  expect(() => publishIntegration(store, candidate.id, valid, phase => {
    if (phase === 'staged') {
      mkdirSync(join(root, 'artifacts/p72'))
      write(result, 'another writer')
    }
  })).toThrow()
  recoverIntegrations(store)
  const saved = getIntegration(store, candidate.id)
  expect(saved.journal!.items.find(i => i.path === result)?.state).toBe('unknown')
  expect(readFileSync(join(root, result), 'utf8')).toBe('another writer')
}, 90000)
