/** Independent negative cases. Alter only isolated fixture bytes, never user projects. */
import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'
import { Store } from '../src/app/store.ts'
import { projectFileScope } from '../src/cluster/file-handoff.ts'
import { prepareWorkspace, transitionWorkspace } from '../src/cluster/workspace-store.ts'
import { getIntegration, integrateWorkspaces, recordAcceptance, saveIntegration } from '../src/cluster/workspace-integration.ts'
import { publishIntegration } from '../src/cluster/workspace-publish.ts'

vi.setConfig({ testTimeout: 90000 })
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })
const valid = () => true
function setup() {
  const scratch = resolve('.cache')
  mkdirSync(scratch, { recursive: true })
  const area = mkdtempSync(join(scratch, 'agents-publication-review-'))
  mkdirSync(join(area, 'project'))
  const store = new Store(join(area, 'store.sqlite')), root = projectFileScope(join(area, 'project'), '.')
  cleanup.push(async () => { store.close(); await rm(area, { recursive: true, force: true, maxRetries: 8 }) })
  const file = join(root, 'x'), dependency = join(root, 'input')
  writeFileSync(file, 'before')
  writeFileSync(dependency, 'baseline')
  const scope = { root, owner: 'test', taskId: 'task', projectId: 'project', authorization: 'scope', planHash: 'plan', grantId: 'grant',
    nativeGit: true as const, worktreeGrant: initializeFixtureGit(store, root, 'project', 'test', ['x', 'input']) }
  function source(key: string) {
    const w = prepareWorkspace(store, { ...scope, key, writes: ['x'], valid })
    transitionWorkspace(store, w.id, 'running')
    writeFileSync(join(w.directory, 'x'), key)
    transitionWorkspace(store, w.id, 'stopped')
    return { id: w.id, actor: key }
  }
  const first = source('approved')
  const candidate = integrateWorkspaces(store, scope, [first], valid)
  recordAcceptance(store, candidate.id, { reviewer: 'independent', assignment: 'review-1', digest: candidate.digest,
    passed: true, paths: candidate.paths, evidence: 'fixture contract', environment: 'temporary' }, valid)
  return { store, file, dependency, candidate, scope, first, source }
}

it.each(['staged', 'retired'] as const)('W17 independent publication review refuses a stale install after %s', phase => {
  const { store, file, dependency, candidate } = setup()
  let injected = false
  expect(() => publishIntegration(store, candidate.id, valid, stage => {
    if (stage !== phase) return
    if (phase === 'staged') {
      const published = getIntegration(store, candidate.id)
      writeFileSync(published.journal!.items[0]!.prepared!, 'unexpected')
    } else writeFileSync(dependency, 'changed')
    injected = true
  })).toThrow()
  expect(injected).toBe(true)
  const content = existsSync(file) ? readFileSync(file, 'utf8') : null
  expect(content).not.toBe('unexpected')
  expect(content).not.toBe('approved')
  if (phase === 'staged') expect(content).toBe('before')
  else {
    expect(readFileSync(dependency, 'utf8')).toBe('changed')
    expect(readFileSync(getIntegration(store, candidate.id).journal!.items[0]!.backup!, 'utf8')).toBe('before')
  }
})
it('W13 W20 W22 a newer conflicting integration cannot silently publish the previous approved x', () => {
  const { store, file, candidate, scope, first, source } = setup()
  const second = source('newer')
  const conflict = integrateWorkspaces(store, scope, [first, second], valid)
  expect(conflict.conflicts).toMatchObject([{ path: 'x', reason: 'overlap' }])
  expect(() => publishIntegration(store, candidate.id, valid)).toThrow()
  expect(readFileSync(file, 'utf8')).toBe('before')
})

it('retains historical approvals for inspection without activating a file-backed merge or publication', () => {
  const { store, file, scope, first, candidate } = setup()
  const existing = store.keys('workspace:')
  const legacy = { ...scope, nativeGit: undefined, worktreeGrant: false as const }
  expect(() => integrateWorkspaces(store, legacy, [first], valid)).toThrow(expect.objectContaining({ code: 'workspace_changed' }))
  expect(store.keys('workspace:')).toEqual(existing)
  const prior = getIntegration(store, candidate.id)
  saveIntegration(store, { ...prior, ...legacy })
  expect(() => publishIntegration(store, candidate.id, valid)).toThrow(expect.objectContaining({ code: 'workspace_changed' }))
  expect(getIntegration(store, candidate.id)).toMatchObject({ state: 'verified', proofs: prior.proofs })
  expect(getIntegration(store, candidate.id).journal).toBeUndefined()
  expect(readFileSync(file, 'utf8')).toBe('before')
  expect(readFileSync(join(candidate.directory, 'x'), 'utf8')).toBe('approved')
})

