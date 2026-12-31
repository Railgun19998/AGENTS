/** Decision replay for the checked 1.6.3 baseline. Only the fixture writes data. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'
import { Store } from '../src/app/store.ts'
import { resourceClaims, resourcesFor } from '../src/cluster/resource-coordinator.ts'
import { projectFileScope, pathsOverlap } from '../src/cluster/file-handoff.ts'

const prior = readFileSync(join(process.env.CLUSTER_SCHEMA16_APP ?? '.local-cluster/app', 'local-host.js'))
const baseline = createHash('sha256').update(prior).digest('hex')
assert.equal(baseline, '7e44d7a2a03f73c48973a9ff9c4f711a55ae3a3baaed97df4e94883609a9e19e')
assert.ok(prior.includes('a.write && claims.some((b) => b.write && pathsOverlap(a.path, b.path))'))
assert.ok(prior.includes('!resource && !this.writes.conflict(this.fileClaims(step, envelope))'))
mkdirSync('.cache', { recursive: true })
const work = mkdtempSync(resolve('.cache/resource-compare-'))
const root = projectFileScope(work, '.'), db = new Store(':memory:'), c = resourcesFor(db)
const request = (key, paths, stable = []) => ({ key, root, mode: 'host', owner: 'test', authorization: 'test',
  reason: 'controlled fixture', claims: resourceClaims(root, paths, stable), resources: [] })
const decisions = []
try {
  const writer = request('worker', ['src/value'])
  const lease = c.acquire(writer)
  // Mirror the validated old worker-only predicate. The shadow side never starts an operation.
  const shadow = (name, next, chat = false) => {
    const legacy = chat || !writer.claims.some(a => a.write && next.claims.some(b => b.write && pathsOverlap(a.path, b.path)))
    const current = c.ready(next, () => true)
    decisions.push({ name, legacy, current })
    c.forget(next.key)
  }
  shadow('worker-overlap', request('worker-2', ['src']))
  shadow('sibling', request('worker-3', ['src-old']))
  shadow('chat-overlap', request('chat', ['src/value']), true)
  shadow('stable-input', request('read', [], ['src/value']))
  shadow('ordinary-read', { ...request('read', []), claims: [{ path: writer.claims[0].path, write: false }] })
  const command = request('command', ['.'])
  assert.equal(c.ready(command, () => true), false)
  shadow('behind-root', request('later', ['docs']))
  c.forget(command.key)
  c.finish(lease)
  assert.deepEqual(decisions.map(d => [d.legacy, d.current]), [[false,false],[true,true],[true,false],[true,false],[true,true],[true,false]])
  async function replay(legacy, wide) {
    const pending = ['client', 'server', 'docs', 'tests'].map(id => request(id, wide ? ['.'] : [id]))
    const held = new Map()
    const started = []
    let peak = 0, writes = 0
    while (pending.length) {
      const group = []
      for (const next of [...pending]) {
        if (legacy) {
          if ([...held.values()].some(l => l.claims.some(a => a.write && next.claims.some(b => b.write && pathsOverlap(a.path, b.path))))) continue
          held.set(next.key, next)
        } else {
          if (!c.ready(next, () => true)) continue
          held.set(next.key, c.acquire(next))
        }
        pending.splice(pending.indexOf(next), 1)
        group.push(next.key)
      }
      assert.ok(group.length)
      await Promise.all(group.map(async id => {
        started.push(id)
        peak = Math.max(peak, held.size)
        await turn()
        const path = join(work, id)
        const content = JSON.stringify([legacy, wide, id])
        writeFileSync(path, content)
        assert.equal(readFileSync(path, 'utf8'), content)
        writes++
        if (!legacy) assert.equal(c.finish(held.get(id)), true)
        held.delete(id)
      }))
    }
    assert.equal(new Set(started).size, 4)
    assert.equal(peak, wide ? 1 : 4)
    return { legacy, wide, peak, writes }
  }
  const runs = []
  for (const legacy of [true, false]) for (const wide of [true, false]) runs.push(await replay(legacy, wide))
  assert.deepEqual(c.view('test'), [])
  const result = { work, baseline, decisions, runs }
  writeFileSync(join(work, 'result.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result))
} finally { db.close() }
