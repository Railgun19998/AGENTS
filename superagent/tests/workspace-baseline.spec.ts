/** No filesystem baseline. Exercise Git object formats, selected bytes and admission failures. */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { checkedWorkspaceFile, workspaceSha } from '../src/cluster/workspace-files.ts'
import { nativeBase, nativeManifest, nativeObserved } from '../src/cluster/native-worktree.ts'
import { listWorkspaces, prepareWorkspace } from '../src/cluster/workspace-store.ts'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'

let dir: string, root: string, store: Store
beforeEach(() => {
  dir = mkdtempSync(resolve('baseline-synthetic-'))
  root = join(dir, 'original')
  mkdirSync(root)
  store = new Store(join(dir, 'host.sqlite'))
})
afterEach(() => {
  store.close()
  if (dirname(dir) === process.cwd() && basename(dir).startsWith('baseline-synthetic-')) rmSync(dir, { recursive: true, maxRetries: 3 })
})

it.each(['sha1', 'sha256'])('checks out exact %s bytes once, without a second baseline folder or index mutation', algorithm => {
  const binary = process.platform === 'win32' ? resolve(process.env.ProgramFiles!, 'Git/cmd/git.exe') : '/usr/bin/git'
  const empty = process.platform === 'win32' ? 'NUL' : '/dev/null'
  const git = (...args: string[]) => execFileSync(binary, ['--no-optional-locks', '-c', 'core.hooksPath=' + empty,
    '-c', 'core.autocrlf=false', '-c', 'user.name=test', '-c', 'user.email=local@invalid', ...args],
  { cwd: root, windowsHide: true, env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1' } })
  git('init', '--quiet', '--template=', '--object-format=' + algorithm, '--', '.')
  const clean = Buffer.from('保留原始字节\n')
  for (const name of ['same', 'converted', 'constructor', 'deleted']) writeFileSync(join(root, name), clean)
  git('add', '--', 'same', 'converted', 'constructor', 'deleted')
  git('commit', '--quiet', '-m', 'baseline')
  const bytes = readFileSync(join(root, '.git/index'))
  const saved = join(root, 'converted')
  writeFileSync(saved, '保留原始字节\r\n')
  rmSync(join(root, 'deleted'))
  writeFileSync(join(root, 'cache.img'), '')
  truncateSync(join(root, 'cache.img'), 69206016)
  const worktreeGrant = initializeFixtureGit(store, root, 'demo', 'local')
  const w = prepareWorkspace(store, { root, owner: 'local', projectId: 'demo', authorization: 'approved', key: 'run',
    nativeGit: true, worktreeGrant, inputPaths: ['.'], writes: ['same'], valid: () => true })
  expect(w.native!.commit).toHaveLength(algorithm === 'sha1' ? 40 : 64)
  expect(readdirSync(dirname(w.directory))).toEqual(['tree'])
  expect(readdirSync(w.directory).sort()).toEqual(['.git', 'constructor', 'converted', 'same'])
  expect(readFileSync(join(w.directory, 'same'))).toEqual(clean)
  expect(readFileSync(join(w.directory, 'converted'))).toEqual(readFileSync(saved))
  expect(readFileSync(join(root, '.git/index'))).toEqual(bytes)
  expect(nativeBase(root).manifest['same']!.sha256).toEqual(workspaceSha(clean))
  expect(existsSync(join(dir, 'workspace-baselines'))).toBe(false)
  writeFileSync(join(w.directory, 'same'), clean.subarray(0, 3))
  expect(() => nativeManifest(w.directory, w.native!.commit)).toThrow()
  expect(readFileSync(join(root, 'same'))).toEqual(clean)
}, 90000)

it('rejects an unregistered checkout before touching any existing file', () => {
  writeFileSync(join(root, 'keep'), 'good')
  expect(() => prepareWorkspace(store, { root, owner: 'local', projectId: 'demo', authorization: 'old', key: 'test',
    writes: ['keep'], valid: () => true })).toThrowError(expect.objectContaining({ code: 'workspace_git_scope' }))
  expect(listWorkspaces(store)).toHaveLength(0)
  expect(readdirSync(root)).toEqual(['keep'])
  expect(readFileSync(join(root, 'keep'), 'utf8')).toBe('good')
})

it('reports explicit file limits without disclosing paths or claiming a copy was created', () => {
  const path = join(root, 'restricted.bin')
  writeFileSync(path, '12345')
  expect(() => checkedWorkspaceFile(path, 4)).toThrowError(expect.objectContaining({ code: 'workspace_limit' }))
  try { checkedWorkspaceFile(path, 4) } catch (err) {
    expect(String(err)).not.toContain(root)
    expect(String(err)).not.toMatch(/restricted|副本/)
  }
})

it('rejects .git markers and nested repositories in observed paths', () => {
  mkdirSync(join(root, 'nested'))
  writeFileSync(join(root, 'nested/.git'), 'foreign')
  expect(() => nativeObserved(root, ['nested/file'])).toThrow()
  expect(() => nativeObserved(root, ['.git'])).toThrow()
})
