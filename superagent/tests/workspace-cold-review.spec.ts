/** Cold-review regressions. Host, filesystem and SQLite are real. All Agent turns
 * are offline test adapters. A fresh Node process checks actual module resolution.
 * Evidence, exact build inputs and replay instructions: docs/workspace-cold-review.md.
 * First eight on the frozen input: .cache/wi-coldaudit-VOnzz7/AGENTS/superagent/.cache/before-test.json.
 * Corrected input: .cache/wi-coldcheck-agqqnw/AGENTS/superagent/.cache/{after-test,after-directory}.json. */
import { expect, it, vi } from 'vitest'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { prepareWorkspace, transitionWorkspace } from '../src/cluster/workspace-store.ts'
import { approvedIntegration, integrateWorkspaces, integrationHead, publicationCurrent, recordAcceptance } from '../src/cluster/workspace-integration.ts'
import { integrationStatus } from '../src/cluster/workspace-status.ts'
import { publishIntegration } from '../src/cluster/workspace-publish.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

vi.setConfig({ testTimeout: 90000 })
const valid = () => true
const read = (root: string, file: string) => readFileSync(join(root, file), 'utf8')
const main = 'module.exports = require("./config") + 1;'
const runMain = (cwd: string) => execFileSync(process.execPath, ['-p', 'require("./main.js")'],
  { cwd, windowsHide: true, encoding: 'utf8' }).trim()

function inputs(root: string) {
  writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}')
  writeFileSync(join(root, 'config.json'), '1')
}

function fixture(inputPaths?: string[]) {
  const h = deliveryHost({ run: async () => { throw Error('No model expected') } }, undefined, true)
  const scope = { taskId: 'group', owner: 'local-owner', projectId: 'delivery-project', grantId: 'grant',
    authorization: 'hash', planHash: 'plan', root: h.directory, inputPaths, nativeGit: true as const,
    get worktreeGrant() { return initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', readdirSync(h.directory).filter(name => name !== '.git')) } }
  function checkout(actor: string) {
    const w = prepareWorkspace(h.store, { ...scope, key: actor, writes: ['.'], valid })
    transitionWorkspace(h.store, w.id, 'running')
    return { id: w.id, root: w.directory, actor }
  }
  function integrate(...sources: ReturnType<typeof checkout>[]) {
    for (const s of sources) transitionWorkspace(h.store, s.id, 'stopped')
    return integrateWorkspaces(h.store, scope, sources, valid)
  }
  return { ...h, checkout, integrate }
}

// W14 requires ambiguous rename destinations to retain both versions for a decision.
// Byte equality alone misses an ordinary save following the rename.
it('W14 conflicting renames with edits retain both proposals and the original', async () => {
  const f = fixture()
  try {
    writeFileSync(join(f.directory, 'x'), 'base')
    const a = f.checkout('a'), b = f.checkout('b')
    for (const [item, dest] of [[a, 'y'], [b, 'z']] as const) {
      renameSync(join(item.root, 'x'), join(item.root, dest))
      writeFileSync(join(item.root, dest), dest + '-version')
    }
    const c = f.integrate(a, b)
    expect(c.state).toBe('conflict')
    expect(c.conflicts.some(item => item.reason === 'rename')).toBe(true)
    expect(read(f.directory, 'x')).toBe('base')
    expect(read(a.root, 'y')).toBe('y-version')
    expect(read(b.root, 'z')).toBe('z-version')
    expect(() => publishIntegration(f.store, c.id, valid)).toThrow()
  } finally { await f.close() }
})

// The conflict is recorded at x, but the review also depends on destinations y
// and z, including y in the previously integrated source and the missing z in B.
it.each(['control', 'old-path', 'proposal-new-path', 'candidate-new-path', 'original-new-path',
  'previous-source', 'same-bytes', 'after-choice'] as const)(
  'W14 W22 W46 changed endpoints must invalidate a rename decision (%s)', async mode => {
    const h = deliveryHost({ run: async () => { throw Error('No model expected') } }, undefined, true)
    try {
      writeFileSync(join(h.directory, 'x'), 'base')
      const { task, envelope } = h.prepare([
        { id: 'left', title: 'left', role: 'executor', acceptance: 'rename x to y', write_paths: ['x', 'y'], output_files: ['y'], depends_on: [] },
        { id: 'right', title: 'right', role: 'executor', acceptance: 'rename x to z', write_paths: ['x', 'z'], output_files: ['z'], depends_on: [] },
        { id: 'verify', title: 'verify', role: 'verifier', acceptance: 'verify', depends_on: ['left', 'right'] },
      ])
      const scope = approvedIntegration(task, envelope!)
      const checkout = (actor: string, dest: string) => {
        const w = prepareWorkspace(h.store, { ...scope, key: actor, writes: ['x', dest], valid })
        transitionWorkspace(h.store, w.id, 'running')
        renameSync(join(w.directory, 'x'), join(w.directory, dest))
        writeFileSync(join(w.directory, dest), dest + '-edit')
        transitionWorkspace(h.store, w.id, 'stopped')
        return { actor, id: w.id, directory: w.directory }
      }
      const a = checkout('left', 'y'), b = checkout('right', 'z')
      const c = integrateWorkspaces(h.store, scope, [a, b], valid)
      const before = integrationStatus(h.store, task)!
      expect(before).toMatchObject({ state: 'conflict', can_decide: true })
      expect(c.conflicts).toContainEqual(expect.objectContaining({ path: 'x', reason: 'rename' }))
      expect(read(c.directory, 'y')).toBe('y-edit')
      expect(read(b.directory, 'z')).toBe('z-edit')
      const submit = () => h.engine.requestTaskPlan(task.id, {
        expected_version: task.version, workspace_choice: before.basis, feedback: 'Review the rename.',
      }, deliveryIdentity())
      if (mode === 'control' || mode === 'after-choice') {
        const pending = submit().task.planning!
        expect(pending.workspace_choice).toBe(before.basis)
        if (mode === 'after-choice') writeFileSync(join(b.directory, 'z'), 'later')
        const job = h.engine.beginTaskPlanning(task.id, pending.id)
        if (mode === 'control') expect(job?.planning?.state).toBe('running')
        else {
          expect(job).toBeUndefined()
          expect(h.store.cluster.groups.get(task.id)?.planning?.state).toBe('failed')
        }
      } else {
        const change = mode === 'old-path' ? join(h.directory, 'x') : mode === 'original-new-path' ? join(h.directory, 'z')
          : mode === 'previous-source' ? join(a.directory, 'y') : mode === 'candidate-new-path' ? join(c.directory, 'y')
          : join(b.directory, 'z')
        if (mode === 'same-bytes') {
          writeFileSync(change + '.tmp', 'z-edit')
          renameSync(change + '.tmp', change)
        } else writeFileSync(change, 'later')
        const after = integrationStatus(h.store, task)!
        expect.soft(after.basis).not.toBe(before.basis)
        expect.soft(after).toMatchObject({ stale: true, can_decide: false })
        expect(submit).toThrow(expect.objectContaining({ code: 'integration_changed' }))
        expect(h.store.cluster.groups.get(task.id)?.version).toBe(task.version)
      }
      expect(read(h.directory, 'x')).toBe(mode === 'old-path' ? 'later' : 'base')
      expect(existsSync(join(h.directory, 'y'))).toBe(false)
      if (mode === 'original-new-path') expect(read(h.directory, 'z')).toBe('later')
      else expect(existsSync(join(h.directory, 'z'))).toBe(false)
      expect(() => publishIntegration(h.store, c.id, valid)).toThrow()
    } finally { await h.close() }
  }, 180000)

// W20 includes negative dependencies. A new file can change the actual program
// even though every previously enumerated hash and physical identity still matches.
it('W17 W20 a new higher-priority module invalidates a published version', async () => {
  const f = fixture(['config.js', 'main.js'])
  try {
    inputs(f.directory)
    writeFileSync(join(f.directory, 'main.js'), 'module.exports = require("./config") + 0;')
    const a = f.checkout('a')
    writeFileSync(join(a.root, 'main.js'), main)
    const c = f.integrate(a)
    expect(runMain(c.directory)).toBe('2')
    recordAcceptance(f.store, c.id, { digest: c.digest, reviewer: 'other', assignment: 'verification',
      environment: 'local Node', evidence: 'main.js returned 2', paths: c.paths, passed: true }, valid)
    const result = publishIntegration(f.store, c.id, valid)
    expect(publicationCurrent(f.store, result)).toBe(true)
    expect(runMain(f.directory)).toBe('2')
    writeFileSync(join(f.directory, 'config.js'), 'module.exports = 99;')
    expect(runMain(f.directory)).toBe('100')
    expect(publicationCurrent(f.store, result)).toBe(false)
  } finally { await f.close() }
}, 180000)

// W47 covers every required acceptance step. W14 deletion is a separate,
// digest-bound assertion. A normal check on the new file cannot approve it.
it.each(['control', 'two-verifiers', 'delete-confirmed', 'delete-missing', 'delete-stale', 'shadow'] as const)(
  'W14 W20 W47 formal delivery requires all current independent checks (%s)', async mode => {
  const turns: string[] = [], deleting = mode.startsWith('delete-')
  const artifact = mode === 'shadow' ? 'main.js' : 'new.txt'
  const content = mode === 'shadow' ? main : 'done'
  const expected = mode === 'shadow' ? '2' : deleting ? 'done, old.txt absent' : 'done'
  const evidence: string[] = []
  const h = deliveryHost({ run: async (role, body, _schema, _signal, _config, native) => {
    const root = native!.directory, thread_id = crypto.randomUUID()
    native!.event('session.started', { thread_id })
    const report = (delivery: unknown) => ({ thread_id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: 'checked', delivery } })
    turns.push(role)
    if (role === 'executor') {
      writeFileSync(join(root, artifact), content)
      if (deleting) unlinkSync(join(root, 'old.txt'))
      return report({ files: [{ name: artifact, path: artifact }], checks: [] })
    }
    const ctx = JSON.parse(body), [item] = ctx.delivery_candidates
    expect(read(root, artifact)).toBe(content)
    expect(existsSync(join(h.directory, artifact))).toBe(false)
    expect(read(h.directory, 'old.txt')).toBe('stale')
    const actual = mode === 'shadow' ? runMain(root) : read(root, artifact) +
      (deleting && !existsSync(join(root, 'old.txt')) ? ', old.txt absent' : '')
    expect(actual).toBe(expected)
    const review = ctx.workspace_review
    if (deleting) {
      expect(review?.targets).toContainEqual(expect.objectContaining({ path: 'old.txt', state: 'absent' }))
      expect(review?.digest).toMatch(/^(?:sha256:)?[a-f0-9]{64}$/)
    }
    const mark = 'v' + (turns.length - 1)
    evidence.push(actual)
    return report({ files: [], checks: [{ artifact_id: item.id, sha256: item.sha256, status: 'passed', method: 'read', evidence: actual }],
      ...(deleting && mode !== 'delete-missing' && { workspace_checks: [{
        digest: mode === 'delete-stale' ? review.digest.replace(/.$/, (v: string) => v === '0' ? '1' : '0') : review.digest,
        path: 'old.txt', state: 'absent', status: 'passed', method: 'existsSync', evidence: actual,
      }] }),
      scenarios: [{ item_id: mark, artifact_ids: [item.id], method: 'read', status: 'passed', environment: 'real',
        cases: 1, input: artifact, expected, actual, reproduce: mode === 'shadow' ? 'Node require main.js' : 'Read new.txt, verify deletion when requested',
        untested: 'External apps' }] })
  } }, undefined, true)
  try {
    writeFileSync(join(h.directory, 'old.txt'), 'stale')
    if (mode === 'shadow') inputs(h.directory)
    initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', ['.'])
    const check = (n: number) => ({ id: 'review' + n, role: 'verifier' as const, title: 'review ' + n,
      acceptance: 'Check file ' + n, depends_on: ['write'], acceptance_items: [{ id: 'v' + n,
        outcome: expected + ' (review ' + n + ')', required_environment: 'real' as const }] })
    const { task } = h.prepare([{ id: 'write', role: 'executor', title: 'edit', acceptance: mode === 'shadow' ?
      'Require main.js should return 2' : deleting ? 'Write new.txt and delete old.txt' : 'Write new.txt', depends_on: [],
      output_files: [artifact], write_paths: deleting ? [artifact, 'old.txt'] : [artifact] },
      check(1), ...(mode === 'two-verifiers' ? [check(2)] : [])], undefined, ['native'], 1, mode === 'shadow' ? ['config.js'] : undefined)
    h.effects.start()
    await h.effects.idle()
    const view = h.engine.taskGroup(task.id, task.owner)
    const twice = mode === 'two-verifiers'
    expect(turns, view.task.blocker).toEqual(twice ? ['executor', 'verifier', 'verifier'] : ['executor', 'verifier'])
    expect(evidence).toEqual(twice ? [expected, expected] : [expected])
    if (mode === 'delete-missing' || mode === 'delete-stale') {
      expect(view.integration?.state).not.toBe('published')
      expect(read(h.directory, 'old.txt')).toBe('stale')
      expect(existsSync(join(h.directory, artifact))).toBe(false)
      expect(() => decideDelivery(h, task.id)).toThrow()
      return
    }
    expect(view.integration?.state, view.task.blocker).toBe('published')
    expect(view.delivery!.checks.map(check => check.status)).toEqual(twice ? ['passed', 'passed'] : ['passed'])
    expect(read(h.directory, artifact)).toBe(content)
    expect(existsSync(join(h.directory, 'old.txt'))).toBe(!deleting)
    if (mode === 'shadow') {
      expect(runMain(h.directory)).toBe('2')
      writeFileSync(join(h.directory, 'config.js'), 'module.exports = 99;')
      expect(runMain(h.directory)).toBe('100')
      expect(() => decideDelivery(h, task.id)).toThrow()
      expect(h.engine.taskGroup(task.id, task.owner).task.stage).not.toBe('completed')
      expect(publicationCurrent(h.store, integrationHead(h.store, task.id)!)).toBe(false)
    } else {
      const end = decideDelivery(h, task.id)
      expect(end.task.stage).toBe('completed')
      expect(end.delivery!.manifest?.scenario_ids).toHaveLength(twice ? 2 : 1)
    }
  } finally { await h.close() }
}, 180000)

// Git tracks a directory via its files. Its own identity has no file hash. An explicit check must
// describe the same object type and generation. Even a valid receipt cannot
// authorize deletion of an original modified while the verifier was working.
it.each(['directory-confirmed', 'directory-missing', 'directory-stale', 'directory-implicit', 'delete-concurrent',
  'delete-failed', 'delete-incorrect-state'] as const)(
  'W14 W17 W20 W47 explicit directory and deletion checks protect the whole batch (%s)', async mode => {
  const directory = mode.startsWith('directory-')
  const target = directory ? 'bundle' : 'old.txt', state = directory ? 'directory' : 'absent'
  const implicit = mode === 'directory-implicit'
  const artifact = directory ? 'bundle/new.txt' : 'new.txt'
  const expected = directory ? 'done, bundle directory' : 'done, old.txt absent'
  const turns: string[] = [], evidence: string[] = []
  const h = deliveryHost({ run: async (role, body, _schema, _signal, _config, native) => {
    const root = native!.directory, thread_id = crypto.randomUUID()
    native!.event('session.started', { thread_id })
    const report = (delivery: unknown) => ({ thread_id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: 'checked', delivery } })
    turns.push(role)
    if (role === 'executor') {
      if (directory) mkdirSync(join(root, target), { recursive: true })
      else unlinkSync(join(root, target))
      writeFileSync(join(root, artifact), 'done')
      return report({ files: [{ name: 'new.txt', path: artifact }], checks: [] })
    }
    const ctx = JSON.parse(body), [item] = ctx.delivery_candidates, review = ctx.workspace_review
    expect(review?.targets).toContainEqual(expect.objectContaining({ path: target, state }))
    expect(review?.digest).toMatch(/^[a-f0-9]{64}$/)
    expect(read(h.directory, 'old.txt')).toBe('stale')
    expect(existsSync(join(h.directory, artifact))).toBe(false)
    expect(existsSync(join(h.directory, 'bundle'))).toBe(false)
    if (directory) {
      expect(lstatSync(join(root, target)).isDirectory()).toBe(true)
      expect(readdirSync(join(root, target))).toEqual(['new.txt'])
    } else expect(existsSync(join(root, target))).toBe(false)
    const actual = read(root, artifact) + (directory ? ', bundle directory' : ', old.txt absent')
    expect(actual).toBe(expected)
    evidence.push(actual)
    if (mode === 'delete-concurrent') writeFileSync(join(h.directory, 'old.txt'), 'user edit')
    const digest = mode === 'directory-stale' ? review.digest.replace(/.$/, (v: string) => v === '0' ? '1' : '0') : review.digest
    return report({ files: [], checks: [{ artifact_id: item.id, sha256: item.sha256, status: 'passed', method: 'read', evidence: actual }],
      ...(mode !== 'directory-missing' && !implicit && { workspace_checks: [{ digest, path: target,
        state: mode === 'delete-incorrect-state' ? 'directory' : state, status: mode === 'delete-failed' ? 'failed' : 'passed',
        method: directory ? 'lstatSync and readdirSync' : 'existsSync', evidence: actual }] }),
      scenarios: [{ item_id: 'check', artifact_ids: [item.id], method: 'read', status: 'passed', environment: 'real',
        cases: 1, input: artifact, expected, actual, reproduce: 'Check ' + artifact + ' and ' + target, untested: 'External apps' }] })
  } }, undefined, true)
  try {
    writeFileSync(join(h.directory, 'old.txt'), 'stale')
    const { task } = h.prepare([{ id: 'write', role: 'executor', title: 'edit', acceptance: implicit ? 'Write bundle/new.txt' : directory ?
      'Write bundle/new.txt and verify the new directory' : 'Write new.txt and delete old.txt', depends_on: [],
      output_files: [artifact], write_paths: implicit ? [artifact] : directory ? [target] : [artifact, target] },
      { id: 'verify', role: 'verifier', title: 'review', acceptance: expected, depends_on: ['write'],
        acceptance_items: [{ id: 'check', outcome: expected, required_environment: 'real' }] }])
    h.effects.start()
    await h.effects.idle()
    const view = h.engine.taskGroup(task.id, task.owner)
    expect(turns, view.task.blocker).toEqual(['executor', 'verifier'])
    expect(evidence).toEqual([expected])
    expect(read(h.directory, 'old.txt')).toBe(mode === 'delete-concurrent' ? 'user edit' : 'stale')
    if (mode !== 'directory-confirmed' && !implicit) {
      expect(view.integration?.state).not.toBe('published')
      expect(existsSync(join(h.directory, artifact))).toBe(false)
      expect(existsSync(join(h.directory, 'bundle'))).toBe(false)
      expect(() => decideDelivery(h, task.id)).toThrow()
      return
    }
    expect(view.integration?.state, view.task.blocker).toBe('published')
    expect(view.delivery!.checks.map(check => check.status)).toEqual(['passed'])
    expect(read(h.directory, artifact)).toBe('done')
    expect(readdirSync(join(h.directory, 'bundle'))).toEqual(['new.txt'])
    const end = decideDelivery(h, task.id)
    expect(end.task.stage).toBe('completed')
    expect(end.delivery!.manifest?.scenario_ids).toHaveLength(1)
  } finally { await h.close() }
}, 180000)
