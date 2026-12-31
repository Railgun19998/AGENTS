import { afterEach, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { VERIFICATION_REPORTS_DIR as archive } from '../src/cluster/verification-directory.ts'
import { prepareWorkspace, transitionWorkspace, validateWorkspace } from '../src/cluster/workspace-store.ts'
import { projectRootEntries } from '../src/cluster/workspace-files.ts'
import { assertCandidate, integrateWorkspaces, publicationCurrent, recordAcceptance, type Integration } from '../src/cluster/workspace-integration.ts'
import { publishIntegration } from '../src/cluster/workspace-publish.ts'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'

const valid = () => true
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { while (cleanup.length) await cleanup.pop()!() })
function fixture(inputPaths?: string[]) {
  const dir = mkdtempSync(join(process.cwd(), 'reports-workspace-')), root = join(dir, 'project')
  mkdirSync(root)
  const store = new Store(join(dir, 'store'))
  cleanup.push(async () => { store.close(); await rm(dir, { recursive: true, force: true, maxRetries: 4 }) })
  const worktreeGrant = initializeFixtureGit(store, root, 'project', 'owner')
  const scope = { root, taskId: 'task', projectId: 'project', owner: 'owner', grantId: 'grant', planHash: 'plan',
    authorization: 'scope', worktreeGrant, nativeGit: true as const, inputPaths }
  const input = { ...scope, valid, key: 'writer', writes: ['.'] }
  return { dir, root, store, scope, input }
}
function publish(store: Store, c: Integration) {
  recordAcceptance(store, c.id, { digest: c.digest, environment: 'fixture', reviewer: 'independent',
    evidence: 'tested', assignment: 'audit', paths: c.paths, passed: true }, valid)
  return publishIntegration(store, c.id, valid)
}

it('keeps archive creation out of the baseline, candidate, publication and dependency digest', () => {
  const { root, store, scope, input } = fixture(['docs'])
  mkdirSync(join(root, 'docs', archive), { recursive: true })
  writeFileSync(join(root, 'docs', archive, 'guide.md'), 'nested')
  const w = prepareWorkspace(store, input)
  mkdirSync(join(root, archive))
  const first = join(root, archive, 'review.md')
  writeFileSync(first, 'independent')
  expect(validateWorkspace(store, w.id, input).baseline).not.toHaveProperty(archive)
  transitionWorkspace(store, w.id, 'running')
  writeFileSync(join(w.directory, 'new.md'), 'reviewed')
  transitionWorkspace(store, w.id, 'stopped')
  const candidate = integrateWorkspaces(store, scope, [{ id: w.id, actor: 'writer' }], valid)
  expect(candidate.paths).toEqual(['new.md'])
  expect(existsSync(join(candidate.directory, archive))).toBe(false)
  expect(readFileSync(join(candidate.directory, 'docs', archive, 'guide.md'), 'utf8')).toBe('nested')
  const result = publish(store, candidate)
  expect(readFileSync(first, 'utf8')).toBe('independent')
  writeFileSync(join(root, archive, 'next.md'), 'again')
  expect(publicationCurrent(store, result)).toBe(true)
  writeFileSync(join(root, 'docs', archive, 'guide.md'), 'modified dependency')
  expect(publicationCurrent(store, result)).toBe(false)
}, 120_000)

it('allows the first report after publication without invalidating a published version', () => {
  const { root, store, scope, input } = fixture()
  const w = prepareWorkspace(store, input)
  transitionWorkspace(store, w.id, 'running')
  writeFileSync(join(w.directory, 'out.txt'), 'ok')
  transitionWorkspace(store, w.id, 'stopped')
  const c = integrateWorkspaces(store, scope, [{ id: w.id, actor: 'writer' }], valid)
  expect(() => assertCandidate(store, { ...c, paths: [archive + '/retired.md'] })).toThrow()
  const done = publish(store, c)
  mkdirSync(join(root, archive))
  writeFileSync(join(root, archive, 'round.md'), 'checked')
  expect(publicationCurrent(store, done)).toBe(true)
  writeFileSync(join(root, 'normal.md'), 'outside')
  expect(publicationCurrent(store, done)).toBe(true)
  writeFileSync(join(root, 'out.txt'), 'modified')
  expect(publicationCurrent(store, done)).toBe(false)
}, 120_000)

it('does not treat an ignored report created during checkout as project input drift', () => {
  const { store, root, input } = fixture()
  const w = prepareWorkspace(store, { ...input,
    checkpoint: step => {
      if (step !== 'created') return
      mkdirSync(join(root, archive))
      writeFileSync(join(root, archive, 'during.md'), 'review')
    },
  })
  expect(w.state).toBe('ready')
  expect(existsSync(join(root, archive, 'during.md'))).toBe(true)
  expect(existsSync(join(w.directory, archive))).toBe(false)
}, 120_000)

it('rejects private archive writes through a developer whole-worktree grant', () => {
  const { root, store, scope, input } = fixture()
  mkdirSync(join(root, archive))
  const report = join(root, archive, 'report.md')
  writeFileSync(report, 'real')
  const w = prepareWorkspace(store, input)
  expect(existsSync(join(w.directory, archive))).toBe(false)
  transitionWorkspace(store, w.id, 'running')
  mkdirSync(join(w.directory, archive))
  writeFileSync(join(w.directory, archive, 'report.md'), 'forged')
  transitionWorkspace(store, w.id, 'stopped')
  expect(() => integrateWorkspaces(store, scope, [{ id: w.id, actor: 'developer' }], valid))
    .toThrowError(expect.objectContaining({ code: 'workspace_scope' }))
  expect(readFileSync(report, 'utf8')).toBe('real')
}, 120_000)

it('blocks the entire Worktree publication when an edit also introduces an archive', () => {
  const { store, root, scope, input } = fixture()
  const w = prepareWorkspace(store, input)
  transitionWorkspace(store, w.id, 'running')
  writeFileSync(join(w.directory, 'changes.md'), 'other edit')
  mkdirSync(join(w.directory, archive))
  writeFileSync(join(w.directory, archive, 'fake.md'), 'forged')
  transitionWorkspace(store, w.id, 'stopped')
  expect(() => integrateWorkspaces(store, scope, [{ id: w.id, actor: 'developer' }], valid))
    .toThrowError(expect.objectContaining({ code: 'workspace_scope' }))
  expect(existsSync(join(root, archive))).toBe(false)
  expect(existsSync(join(root, 'changes.md'))).toBe(false)
}, 120_000)

it('rejects explicit grants, aliases, links and files in the archive slot', () => {
  const { dir, root, store, input } = fixture()
  for (const path of [archive, archive + '/x.md', './' + archive.toUpperCase() + '\\x.md']) {
    expect(() => prepareWorkspace(store, { ...input, writes: [path] })).toThrow()
    expect(() => prepareWorkspace(store, { ...input, inputPaths: [path] })).toThrow()
  }
  const slot = join(root, archive), target = join(dir, 'other')
  mkdirSync(target)
  symlinkSync(target, slot, process.platform === 'win32' ? 'junction' : 'dir')
  expect(() => projectRootEntries(root)).toThrow()
  rmSync(slot)
  writeFileSync(slot, 'not a folder')
  expect(() => projectRootEntries(root)).toThrow()
  rmSync(slot)
  mkdirSync(join(root, archive.toUpperCase()))
  expect(() => projectRootEntries(root)).toThrow()
}, 120_000)

it('rejects historical archive deletion even with a whole-root grant', () => {
  const { root, store, scope, input } = fixture()
  const name = archive + '/report.md'
  mkdirSync(join(root, archive))
  writeFileSync(join(root, name), 'prior')
  const w = prepareWorkspace(store, input)
  transitionWorkspace(store, w.id, 'running')
  writeFileSync(join(w.directory, 'out.txt'), 'new work')
  transitionWorkspace(store, w.id, 'stopped')
  const candidate = integrateWorkspaces(store, scope, [{ id: w.id, actor: 'developer' }], valid)
  expect(candidate.paths).toEqual(['out.txt'])
  expect(() => assertCandidate(store, { ...candidate, paths: [...candidate.paths, name] })).toThrow()
  publish(store, candidate)
  expect(readFileSync(join(root, name), 'utf8')).toBe('prior')
}, 120_000)
