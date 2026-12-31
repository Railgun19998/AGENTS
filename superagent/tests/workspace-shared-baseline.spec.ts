/** Real private Git worktrees, SQLite restarts and interrupted collection. */
import { initializeFixtureGit } from './fixtures/workspace-git.ts'
import { basename, dirname, join, resolve } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { discardUnchangedWorkspace, listWorkspaces, loadWorkspace, prepareWorkspace, recoverWorkspaces, recycleWorkspace, referenceWorkspace,
  resumeWorkspace, transitionWorkspace, validateWorkspace, workspaceManifest, workspaceObjectId, type WorkspaceInput } from '../src/cluster/workspace-store.ts'

let area: string, root: string, db: string, store: Store, input: WorkspaceInput
beforeEach(() => {
  area = mkdtempSync(resolve('shared-base-'))
  root = join(area, 'project')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src/local.txt'), 'local')
  db = join(area, 'data', 'db.sqlite')
  store = new Store(db)
  input = { root, owner: 'owner', projectId: 'project', authorization: 'scope', key: 'one',
    inputPaths: ['src'], writes: ['src/local.txt'], valid: () => true, nativeGit: true,
    worktreeGrant: initializeFixtureGit(store, root, 'project', 'owner', ['src']) }
})
afterEach(async () => {
  if (store?.db.isOpen) store.close()
  if (dirname(area) === process.cwd() && basename(area).startsWith('shared-base-')) await rm(area, { recursive: true, force: true, maxRetries: 6 })
})
function reopen() {
  store.close()
  store = new Store(db)
  recoverWorkspaces(store)
}
function seal(id: string) {
  transitionWorkspace(store, id, 'stopped')
  expect(transitionWorkspace(store, id, 'delivered').state).toBe('delivered')
}
it('shares Git objects across private checkouts after restart and charges only checkout bytes', () => {
  const file = join(root, 'src/local.txt')
  writeFileSync(file, 'dirty')
  writeFileSync(join(root, 'src/new.txt'), 'new')
  const first = prepareWorkspace(store, input)
  expect(first.bytes).toBe(8)
  expect(first).not.toHaveProperty('baselineDir')
  expect(first).not.toHaveProperty('sharedBase')
  renameSync(file, join(area, 'saved'))
  writeFileSync(file, 'dirty')
  reopen()
  expect(() => prepareWorkspace(store, { ...input, key: 'two', maxTotalBytes: 15 }))
    .toThrowError(expect.objectContaining({ code: 'workspace_limit' }))
  const second = prepareWorkspace(store, { ...input, key: 'two', maxTotalBytes: 16 })
  expect(first.worktree!.commonId).toBe(second.worktree!.commonId)
  expect(first.worktree!.privateId).not.toBe(second.worktree!.privateId)
  expect(first.baseline['src/local.txt']!.objectId).not.toBe(second.baseline['src/local.txt']!.objectId)
  expect(first.baseline['src/local.txt']!.sha256).toBe(second.baseline['src/local.txt']!.sha256)
  expect(new Set([root, first.directory, second.directory].map(dir => workspaceObjectId(join(dir, 'src/local.txt')))).size).toBe(3)
  writeFileSync(join(first.directory, 'src/local.txt'), 'private')
  expect(readFileSync(join(second.directory, 'src/local.txt'), 'utf8')).toBe('dirty')
  expect(readFileSync(file, 'utf8')).toBe('dirty')
  expect(existsSync(join(dirname(db), 'workspace-baselines'))).toBe(false)
}, 90000)

it('binds normalized input paths to validation, continuation and candidates without changing their approved inputs', () => {
  const work = prepareWorkspace(store, { ...input, inputPaths: ['src/local.txt', 'src'] })
  expect(work.inputPaths).toEqual(['src'])
  expect(validateWorkspace(store, work.id, input).id).toBe(work.id)
  expect(() => validateWorkspace(store, work.id, { ...input, inputPaths: undefined })).toThrow()
  transitionWorkspace(store, work.id, 'stopped')
  expect(() => resumeWorkspace(store, work.id, { ...input, inputPaths: ['src/new.txt'] })).toThrow()
  expect(resumeWorkspace(store, work.id, input).id).toBe(work.id)
  transitionWorkspace(store, work.id, 'integrating')
  transitionWorkspace(store, work.id, 'frozen', { inventory: workspaceManifest(work.directory, true, work) })
  const next = { ...input, root: work.directory, key: 'review', writes: [] }
  expect(() => prepareWorkspace(store, { ...next, inputPaths: ['.'] })).toThrow()
  const review = prepareWorkspace(store, next)
  expect(review.source).toBe(work.id)
  expect(readFileSync(join(review.directory, 'src/local.txt'), 'utf8')).toBe('local')
  expect(validateWorkspace(store, review.id, next).id).toBe(review.id)
}, 30000)

it('resumes interrupted collection once while another worktree keeps its own registration', () => {
  const one = prepareWorkspace(store, input), two = prepareWorkspace(store, { ...input, key: 'two' })
  seal(one.id)
  referenceWorkspace(store, one.id, 'review', true)
  expect(() => recycleWorkspace(store, one.id)).toThrow()
  referenceWorkspace(store, one.id, 'review', false)
  expect(() => recycleWorkspace(store, one.id, () => { throw Error('interrupted') })).toThrow('interrupted')
  reopen()
  expect(recycleWorkspace(store, one.id).state).toBe('recycled')
  expect(recycleWorkspace(store, one.id).state).toBe('recycled')
  expect(existsSync(one.worktree!.privateDir)).toBe(false)
  expect(existsSync(two.worktree!.privateDir)).toBe(true)
  expect(readFileSync(join(two.directory, 'src/local.txt'), 'utf8')).toBe('local')
  seal(two.id)
  expect(recycleWorkspace(store, two.id).state).toBe('recycled')
  expect(existsSync(two.worktree!.privateDir)).toBe(false)
}, 90000)

it('never borrows a grant across projects or owners, and retains an interrupted intent', () => {
  for (const patch of [{ projectId: 'other' }, { owner: 'other' }, { worktreeGrant: 'other' }]) {
    expect(() => prepareWorkspace(store, { ...input, ...patch })).toThrow()
  }
  expect(listWorkspaces(store)).toHaveLength(0)
  expect(() => prepareWorkspace(store, { ...input, checkpoint: phase => {
    if (phase === 'intent') throw Error('interrupt')
  } })).toThrow('interrupt')
  reopen()
  const [held] = listWorkspaces(store)
  expect(held!.state).toBe('uncertain')
  expect(existsSync(held!.directory)).toBe(false)
  writeFileSync(join(root, 'src/local.txt'), 'edited')
  expect(prepareWorkspace(store, { ...input, key: 'next' }).native!.commit).not.toBe(held!.native!.commit)
}, 60000)

it('rejects an old file-copy grant before allocation, including when Git has since been enabled', () => {
  for (const patch of [{ nativeGit: undefined }, { worktreeGrant: false as const }, { worktreeGrant: undefined }]) {
    expect(() => prepareWorkspace(store, { ...input, ...patch })).toThrowError(expect.objectContaining({ code: 'workspace_git_scope' }))
  }
  expect(listWorkspaces(store)).toHaveLength(0)
  expect(existsSync(join(dirname(db), 'workspaces'))).toBe(false)
  const chat = { ...input, writes: ['src'] }
  const w = prepareWorkspace(store, chat)
  transitionWorkspace(store, w.id, 'stopped')
  expect(() => discardUnchangedWorkspace(store, w.id, { ...chat, inputPaths: ['.'] })).toThrow()
  expect(discardUnchangedWorkspace(store, w.id, chat).state).toBe('recycled')
}, 60000)

it('cannot collect a replaced Git index even when its bytes are identical', () => {
  const w = prepareWorkspace(store, input)
  seal(w.id)
  const path = join(w.worktree!.privateDir, 'index')
  const bytes = readFileSync(path)
  renameSync(path, join(area, 'saved-index'))
  writeFileSync(path, bytes)
  expect(() => recycleWorkspace(store, w.id)).toThrow()
  expect(readFileSync(path)).toEqual(bytes)
  expect(existsSync(w.directory)).toBe(true)
}, 60000)

it('keeps historical records readable without resuming, reusing or deleting legacy files', () => {
  const w = prepareWorkspace(store, input)
  store.set('workspace:' + w.id, { ...w, native: undefined, worktree: undefined, baselineDir: root })
  reopen()
  expect(loadWorkspace(store, w.id).key).toBe(w.key)
  expect(() => validateWorkspace(store, w.id, input)).toThrow()
  expect(() => resumeWorkspace(store, w.id, input)).toThrow()
  expect(() => recycleWorkspace(store, w.id)).toThrow()
  expect(readFileSync(join(root, 'src/local.txt'), 'utf8')).toBe('local')
}, 60000)
