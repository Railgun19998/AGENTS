/** W48. Exercise the shipped coordinators in a fresh fixture, without loading any host bootstrap. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { once } from 'node:events'
import { PerformanceObserver } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { Worker, isMainThread, parentPort, threadId } from 'node:worker_threads'
import { inputDigest, readVerifiedBuild } from './build-manifest.ts'
import pkg from '../package.json' with { type: 'json' }

const limits = { concurrency: 4, tasks: 24, bytes: 8192, toolMs: 12, repetitions: 3 }
const sha = data => createHash('sha256').update(data).digest('hex')
const payload = index => Buffer.from((index.toString().padStart(4, '0') + 'abcd').repeat(limits.bytes / 8))
const now = () => performance.now()
const sum = values => values.reduce((a, b) => a + b, 0)
const percentile = (values, fraction) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1]

if (!isMainThread) {
  // All file handles are opened and the first half committed before the barrier is released.
  parentPort.on('message', async ({ index, path, go }) => {
    if (go) return
    const bytes = payload(index), half = bytes.length / 2
    const fd = openSync(path, 'a'), started = now()
    let syncMs
    try {
      assert.equal(writeSync(fd, bytes, 0, half), half)
      const gate = once(parentPort, 'message')
      parentPort.postMessage({ started, threadId, pid: process.pid })
      await gate
      await delay(limits.toolMs)
      assert.equal(writeSync(fd, bytes, half, half), half)
      const beforeSync = now()
      fsyncSync(fd)
      syncMs = now() - beforeSync
    } finally { closeSync(fd) }
    parentPort.postMessage({ finished: now(), index, syncMs })
  })
  parentPort.postMessage('ready')
}

/** The two old hashes refer to the exact installed and 23:20 builds, never a version label alone. */
async function bundle(dir, name, source, expected) {
  const data = readFileSync(join(source, 'build-manifest.json'))
  const manifest = JSON.parse(data)
  const files = Object.keys(manifest.files).sort()
  if (expected) {
    assert.equal(sha(data), expected[0])
    assert.equal(manifest.inputs_sha256, expected[1])
    assert.deepEqual(readdirSync(source).sort(), [...files, 'build-manifest.json'].sort())
    for (const file of files) {
      assert.match(file, /^[\w.-]+$/)
      assert.ok(lstatSync(join(source, file)).isFile())
      assert.equal(sha(readFileSync(join(source, file))), manifest.files[file])
    }
  } else readVerifiedBuild('.', source, pkg.version)
  const host = readFileSync(join(source, 'local-host.js'))
  assert.equal(sha(host), manifest.files['local-host.js'])
  const marker = '//#region src/app/local-host.ts'
  const prefix = host.toString('utf8').split(marker)
  assert.equal(prefix.length, 2)
  assert.ok(prefix[1].includes('await listenLocal('))
  assert.ok(!prefix[0].includes('await listenLocal('))
  const legacy = name === 'installed'
  const view = 'export { Store, projectFileScope, ' + (legacy ? 'FileWriteCoordinator' : 'resourceClaims, resourcesFor') + ' }\n'
  const moduleDir = join(dir, name)
  mkdirSync(moduleDir)
  for (const file of files) {
    if (file === 'local-host.js' || file === 'local-ui.js' || file.startsWith('visual-')) continue
    const bytes = readFileSync(join(source, file))
    assert.equal(sha(bytes), manifest.files[file])
    writeFileSync(join(moduleDir, file), bytes, { flag: 'wx' })
  }
  const temp = join(moduleDir, 'arbitration.mjs')
  writeFileSync(temp, prefix[0] + view, { flag: 'wx' })
  const mod = await import(pathToFileURL(temp).href)
  return { name, legacy, mod, metadata: { name, source, version: manifest.version, inputs: manifest.inputs_sha256,
    manifest: sha(data), host: sha(host), testedPrefix: sha(prefix[0]), testedBytes: Buffer.byteLength(prefix[0]),
    files: files.length + 1, bundleBytes: sum(files.map(f => statSync(join(source, f)).size)) + data.length } }
}

const size = dir => sum(readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
  .map(e => statSync(join(e.parentPath, e.name)).size))

// Timings are inclusive. In particular, SQLite UPSERT and preparation are inside acquisition/release.
// Wrap only this fixture's instances, never the prototypes or production code.
function instrument(store, coordinator, times) {
  function wrap(target, method, label) {
    const original = target[method].bind(target)
    target[method] = (...args) => {
      const start = now()
      try { return original(...args) }
      finally {
        times[label + 'Ms'] += now() - start
        times[label + 'Calls']++
      }
    }
    times[label + 'Ms'] = times[label + 'Calls'] = 0
  }
  wrap(store.db, 'prepare', 'sqlPrepare')
  wrap(store, 'set', 'kvWrite')
  wrap(coordinator, 'blockers', 'blockers')
}

async function measure(dir, workers, { mod, legacy, name, source }, profile, repeat) {
  const work = join(dir, name + '-' + profile + '-' + repeat), project = join(work, 'project')
  mkdirSync(project, { recursive: true })
  const root = mod.projectFileScope(project, '.')
  const store = new mod.Store(join(work, 'test.sqlite'))
  const gc = [], observer = new PerformanceObserver(list => gc.push(...list.getEntries()))
  const times = { claimsMs: 0, readyMs: 0, acquireMs: 0, releaseMs: 0, fsyncMs: 0 }
  try {
    if (source) observer.observe({ entryTypes: ['gc'] })
    const c = legacy ? new mod.FileWriteCoordinator() : mod.resourcesFor(store)
    if (source) {
      assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous, 2)
      instrument(store, c, times)
    }
    const requests = Array.from({ length: limits.tasks }, (_, index) => {
      const file = profile === 'shared' ? 'shared' : profile === 'copies' ? 'clone' + index % 4 + '/app.txt'
        : 'item-' + index % (profile === 'mixed' ? 3 : 8)
      if (profile === 'copies') mkdirSync(join(project, 'clone' + index % 4), { recursive: true })
      const path = join(project, file)
      if (!existsSync(path)) writeFileSync(path, Buffer.alloc(0), { flag: 'wx' })
      const scope = profile === 'mixed' && index % 8 === 4 ? '.' : file
      const key = 'fixture-' + index
      return { index, path, file, scope, key, checks: 0 }
    })
    const pending = [...requests], before = size(work), startedAt = Date.now(), start = now()
    const records = [], windows = []
    while (pending.length) {
      const batch = []
      for (const job of [...pending]) {
        if (batch.length === (profile === 'single' ? 1 : workers.length)) break
        job.checks++
        const beginClaims = now()
        const claims = legacy ? [{ path: mod.projectFileScope(project, job.scope), write: true }] : mod.resourceClaims(root, [job.scope])
        times.claimsMs += now() - beginClaims
        const req = { key: job.key, root, owner: 'test', reason: 'W48', mode: 'host', authorization: 'synthetic', resources: [], claims }
        const beginReady = now()
        const available = legacy ? !c.conflict(claims) : c.ready(req, () => true)
        times.readyMs += now() - beginReady
        if (!available) continue
        const beginAcquire = now()
        const lease = legacy ? (c.acquire(job.key, claims), { id: job.key }) : c.acquire(req)
        times.acquireMs += now() - beginAcquire
        pending.splice(pending.indexOf(job), 1)
        batch.push({ job, lease, acquired: now() - start })
      }
      assert.ok(batch.length > 0, 'Queue did not progress')
      assert.equal(new Set(batch.map(({ job }) => job.file)).size, batch.length, 'Two writers on one physical file')
      if (batch.some(({ job }) => job.scope === '.')) assert.equal(batch.length, 1)
      const opened = await Promise.all(batch.map(async ({ job }, i) => {
        const ready = once(workers[i], 'message')
        workers[i].postMessage({ path: job.path, index: job.index })
        return (await ready)[0]
      }))
      const done = await Promise.all(batch.map(async (_, i) => {
        const result = once(workers[i], 'message')
        workers[i].postMessage({ go: true })
        return (await result)[0]
      }))
      const from = Math.max(...opened.map(o => o.started)) - start, to = Math.min(...done.map(r => r.finished)) - start
      assert.ok(to > from)
      windows.push({ from, to, concurrent: batch.length, files: batch.map(({ job }) => job.file) })
      batch.forEach(({ job, lease, acquired }, i) => {
        assert.equal(done[i].index, job.index)
        times.fsyncMs += done[i].syncMs
        const beginRelease = now()
        if (legacy) c.release(job.key)
        else assert.equal(c.finish(lease), true)
        times.releaseMs += now() - beginRelease
        records.push({ index: job.index, key: job.key, file: job.file, scope: job.scope, checks: job.checks,
          lease: lease.id, acquired, started: opened[i].started - start, finished: done[i].finished - start,
          released: now() - start, pid: opened[i].pid, thread: opened[i].threadId })
      })
    }
    const elapsed = now() - start, bytes = size(work)
    if (source) {
      await new Promise(resolve => setImmediate(resolve))
      gc.push(...observer.takeRecords())
      times.mainGcMs = sum(gc.filter(entry => entry.startTime >= start && entry.startTime <= start + elapsed).map(entry => entry.duration))
    }
    const outputs = [...new Set(requests.map(r => r.file))].map(file => {
      const actual = readFileSync(join(project, file))
      assert.deepEqual(actual, Buffer.concat(records.filter(r => r.file === file).map(r => payload(r.index))))
      return { file, bytes: actual.length, sha256: sha(actual) }
    })
    assert.equal(new Set(records.map(r => r.index)).size, requests.length)
    assert.equal(readdirSync(project, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).length, outputs.length)
    assert.equal(sum(outputs.map(r => r.bytes)), limits.bytes * limits.tasks)
    for (const file of outputs) {
      const writes = records.filter(r => r.file === file.file)
      for (let i = 1; i < writes.length; i++) assert.ok(writes[i - 1].released <= writes[i].started)
    }
    const remaining = legacy ? c.active.size : c.view('test').length
    assert.equal(remaining, 0)
    const unknown = legacy ? null : store.db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key GLOB 'resource-lease:*' AND value ->> '$.state'='uncertain'").get().n
    if (!legacy) {
      assert.equal(unknown, 0)
      assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key GLOB 'resource-lease:*' AND value ->> '$.state'='released'").get().n, limits.tasks)
    }
    assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM effect').get().n, 0)
    const peak = Math.max(...windows.map(w => w.concurrent))
    assert.equal(peak, ['independent', 'copies'].includes(profile) ? limits.concurrency : profile === 'mixed' ? 3 : 1)
    return { name, profile, repeat, startedAt, elapsed, success: records.length / requests.length,
      peak, overlap: sum(windows.filter(w => w.concurrent > 1).map(w => w.to - w.from)), unknown, remaining,
      conflicts: requests.filter(r => r.checks > 1).length, blockedProbes: sum(requests.map(r => r.checks - 1)),
      retries: 0, bytes, growth: bytes - before, windows, records, outputs, times }
  } finally { observer.disconnect(); store.close() }
}

// Node --experimental-transform-types scripts/verify-workspace-perf.mjs --source-pair <frozen-superagent>
// Compare the same two source modules without starting either host or writing into the older tree.
async function compareSources() {
  const roots = [realpathSync.native(process.argv[3]), realpathSync.native('.')]
  assert.notEqual(roots[0], roots[1])
  const builds = []
  for (const [index, source] of roots.entries()) {
    const load = name => import(pathToFileURL(join(source, 'src', name + '.ts')).href)
    const mod = { ...await load('app/store'), ...await load('cluster/file-handoff'), ...await load('cluster/resource-coordinator') }
    builds.push({ mod, source, name: index ? 'current' : 'baseline', inputs: inputDigest(source) })
  }
  mkdirSync('.cache', { recursive: true })
  const dir = mkdtempSync(resolve('.cache/source-perf-'))
  const workers = Array.from({ length: limits.concurrency }, () => new Worker(new URL(import.meta.url)))
  try {
    await Promise.all(workers.map(w => once(w, 'message')))
    const profiles = ['single', 'independent', 'copies', 'shared', 'mixed'], runs = [], summary = []
    for (let repeat = 0; repeat < 4; repeat++) for (let offset = 0; offset < profiles.length; offset++) {
      const profile = profiles[(offset + repeat) % profiles.length]
      for (const build of repeat % 2 ? [...builds].reverse() : builds) {
        const row = await measure(dir, workers, build, profile, repeat)
        runs.push(row)
        console.log(repeat, build.name, profile, row.elapsed.toFixed(1), row.peak)
      }
    }
    for (const profile of profiles) for (const { name } of builds) {
      const rows = runs.filter(row => row.name === name && row.profile === profile)
      const waits = rows.flatMap(row => row.records.map(r => r.acquired))
      summary.push({ profile, name, tasks: waits.length, peak: Math.max(...rows.map(r => r.peak)),
        elapsed: sum(rows.map(r => r.elapsed)), p95Ms: percentile(waits, .95),
        ...Object.fromEntries(Object.keys(rows[0].times).map(key => [key, sum(rows.map(r => r.times[key]))])) })
    }
    const result = { limits: { ...limits, repetitions: 4 }, builds: builds.map(({ mod, ...meta }) => meta), summary, runs }
    writeFileSync(join(dir, 'result.json'), JSON.stringify(result, null, 2), { flag: 'wx' })
    console.log(JSON.stringify({ dir, summary }))
  } finally { await Promise.all(workers.map(w => w.terminate())) }
}

async function main() {
  const [installed, previous, candidate] = process.argv.slice(2).map(p => realpathSync.native(resolve(p)))
  assert.ok(installed && previous && candidate)
  assert.match(realpathSync.native('.').replaceAll('\\', '/'), /\/\.cache\/(?:resource-suite|wi)-[^/]+\/AGENTS\/superagent$/i)
  mkdirSync('.cache', { recursive: true })
  const dir = mkdtempSync(resolve('.cache/performance-'))
  const builds = [
    await bundle(dir, 'installed', installed, ['2937eada92e90e4b45240ef15bb664c6b5583f1aedf8e4a6f3981233294ca46a',
      '38808bf2ce238c502e460d4ca577a602e37c1c2c965808779b11571ce09e81b4']),
    await bundle(dir, 'previous', previous, ['cef8feef90bd783dd264c861618bd3ad11c44c992817683517de18a654d62257',
      '2adf732599f079fb3afd630e1482aed2f119d410f2ba7785a2237f2a67939770']),
    await bundle(dir, 'candidate', candidate),
  ]
  const workers = Array.from({ length: limits.concurrency }, () => new Worker(new URL(import.meta.url)))
  try {
    await Promise.all(workers.map(w => once(w, 'message')))
    const runs = [], summary = []
    for (const profile of ['independent', 'mixed', 'shared']) {
      // Rotate order per repetition. The fixture only compares the common physical-write capability.
      for (let repeat = 0; repeat < limits.repetitions; repeat++) for (let i = 0; i < builds.length; i++)
        runs.push(await measure(dir, workers, builds[(repeat + i) % builds.length], profile, repeat))
      for (const { name, legacy } of builds) {
        const rows = runs.filter(r => r.name === name && r.profile === profile)
        const wait = rows.flatMap(r => r.records.map(record => record.acquired))
        summary.push({ name, profile, calls: wait.length, success: Math.min(...rows.map(r => r.success)),
          totalMs: sum(rows.map(r => r.elapsed)), medianMs: percentile(wait, .5), p95Ms: percentile(wait, .95),
          overlapMs: sum(rows.map(r => r.overlap)), peak: Math.max(...rows.map(r => r.peak)),
          conflicts: sum(rows.map(r => r.conflicts)), blockedProbes: sum(rows.map(r => r.blockedProbes)),
          retries: sum(rows.map(r => r.retries)), diskGrowth: sum(rows.map(r => r.growth)),
          unknown: legacy ? null : sum(rows.map(r => r.unknown)) })
      }
    }
    writeFileSync(join(dir, 'result.json'), JSON.stringify({ limits, builds: builds.map(b => b.metadata), summary, runs }, null, 2))
    console.log(JSON.stringify({ dir, summary }))
  } finally { await Promise.all(workers.map(w => w.terminate())) }
}

if (isMainThread) {
  if (process.argv[2] === '--source-pair') await compareSources()
  else await main()
}
