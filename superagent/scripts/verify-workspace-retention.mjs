import { initializeFixtureGit } from '../tests/fixtures/workspace-git.ts'
/** W45 offline soak. Preserve the single interrupted attempt and every sample for review. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join, resolve } from 'node:path'
import { Store } from '../src/app/store.ts'
import { prepareWorkspace, recoverWorkspaces, recycleWorkspace, transitionWorkspace, validateWorkspace } from '../src/cluster/workspace-store.ts'

assert.match(process.cwd(), /[\\/](wi|resource-suite)-[\w-]+[\\/]AGENTS[\\/]superagent$/)
const area = fs.mkdtempSync(resolve('../../retention-'))
const root = join(area, 'project'), db = join(area, 'private', 'data.sqlite'), base = join(area, 'private', 'workspaces')
fs.mkdirSync(root)
fs.writeFileSync(join(root, 'source.txt'), Buffer.alloc(32768, 65))
let store = new Store(db)
const grant = { root, nativeGit: true, worktreeGrant: initializeFixtureGit(store, root, 'retention', 'test', ['source.txt']), maxCount: 3, owner: 'test', projectId: 'retention', writes: ['source.txt'], authorization: 'sample', valid: () => true }
const stalled = prepareWorkspace(store, { ...grant, key: 'unsubmitted' })
transitionWorkspace(store, stalled.id, 'running')
fs.writeFileSync(join(stalled.directory, 'source.txt'), 'unfinished')
store.close()
store = new Store(db)
recoverWorkspaces(store)
const start = Date.now(), samples = []
let retries = 0, peak = 0
const allocated = path => fs.readdirSync(path, { recursive: true }).reduce((total, name) => {
  const stat = fs.lstatSync(join(path, name))
  return total + (stat.isFile() ? stat.size : 0)
}, 0)
try {
  for (let i = 0; i < 256; i++) {
    const input = { ...grant, key: 'run-' + i }
    const w = prepareWorkspace(store, input)
    assert.equal(validateWorkspace(store, w.id, input).id, w.id)
    peak = Math.max(peak, allocated(base))
    transitionWorkspace(store, w.id, 'running')
    transitionWorkspace(store, w.id, 'stopped')
    transitionWorkspace(store, w.id, 'integrating')
    if (i % 4 === 0) {
      transitionWorkspace(store, w.id, 'conflict')
      transitionWorkspace(store, w.id, 'integrating')
      retries++
    }
    for (const next of ['frozen', 'delivering', 'delivered']) transitionWorkspace(store, w.id, next)
    recycleWorkspace(store, w.id)
    assert.deepEqual(fs.readdirSync(base), [stalled.id])
    assert.equal(fs.readFileSync(join(stalled.directory, 'source.txt'), 'utf8'), 'unfinished')
    const leases = store.db.prepare("SELECT count(*) AS n FROM kv WHERE key GLOB 'resource-lease:*' AND json_extract(value,'$.state')!='released'").get().n
    assert.equal(leases, 0)
    if (i % 16 === 15) {
      store.close()
      store = new Store(db)
      const retained = recoverWorkspaces(store).filter(w => w.state !== 'recycled')
      assert.equal(retained.length, 1)
      assert.equal(retained[0].state, 'uncertain')
      samples.push({ cycles: i + 1, at: Date.now(), leases, retained: 1, workspaceBytes: allocated(base), sqliteBytes: fs.statSync(db).size })
    }
  }
  assert.equal(new Set(samples.map(sample => sample.workspaceBytes)).size, 1)
  const effects = store.db.prepare('SELECT count(*) AS n FROM effect').get().n
  assert.equal(effects, 0)
  const result = { start, end: Date.now(), pid: process.pid, cycles: 256, retries, peak, gitWorktrees: true,
    reason: 'Unsubmitted change on interrupted run. All completed worktrees were recycled.', samples, effects }
  fs.writeFileSync(join(area, 'samples.json'), JSON.stringify(result, null, 2), { flag: 'wx' })
  console.log('PASS W45', area, result.end - start, 'ms', result.peak, 'peak bytes')
} finally { store.close() }
