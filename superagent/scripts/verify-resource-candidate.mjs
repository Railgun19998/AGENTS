/** Verify a private copy of the candidate and its served files against the source digest. */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { readVerifiedBuild } from './build-manifest.ts'

const version = JSON.parse(readFileSync('package.json', 'utf8')).version
assert.ok(process.argv[2], 'Specify the directory of the candidate')
const files = readVerifiedBuild('.', resolve(process.argv[2]), version)
const manifest = files.get('build-manifest.json')
for (const name of ['local-host','local-ui','dsh-worker','pdf-worker','document-worker','resource-observer']) {
  assert.ok(files.has(name + '.js'))
  assert.equal(spawnSync(process.execPath, ['--check', join(process.argv[2], name + '.js')], { windowsHide: true }).status, 0)
}
mkdirSync('.cache', { recursive: true })
const work = mkdtempSync(resolve('.cache/resource-candidate-'))
const root = join(work, 'superagent', '.local-cluster'), data = join(root, 'data'), app = join(root, 'app')
const entry = join(app, 'local-host.js'), file = join(data, 'orchestrator.sqlite')
mkdirSync(app, { recursive: true })
for (const [name, bytes] of files) writeFileSync(join(app, name), bytes, { flag: 'wx' })
const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: work, TMP: work, HOME: work, USERPROFILE: work }
const runs = []
for (let i = 0; i < 2; i++) {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  const child = spawn(process.execPath, [entry], { windowsHide: true, cwd: work, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...env, CLUSTER_LOCAL_DATA_DIR: data, CLUSTER_LOCAL_PORT: String(port) } })
  const done = once(child, 'exit')
  const timer = setTimeout(() => child.kill(), 30000)
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  try {
    const origin = 'http://127.0.0.1:' + port, api = origin + '/orchestrator/api/'
    const headers = { 'x-orchestrator-request': '1' }
    let instance
    while (child.exitCode === null && !child.signalCode) {
      const r = await fetch(api + 'local-instance', { headers, signal: AbortSignal.timeout(800) }).catch(() => undefined)
      if (r?.ok) { instance = await r.json(); break }
      await wait(60)
    }
    assert.equal(instance?.pid, child.pid, stderr)
    assert.equal(instance.entrypoint, entry)
    assert.equal(instance.data_dir, data)
    assert.match(await (await fetch(origin)).text(), /src="\/local-ui.js"/)
    let served = 0
    for (const [name, bytes] of files) if (name === 'local-ui.js' || name.startsWith('visual-')) {
      const res = await fetch(origin + '/' + name)
      assert.equal(res.status, 200)
      assert.ok(bytes.equals(Buffer.from(await res.arrayBuffer())), name)
      served++
    }
    assert.ok(served > 1)
    assert.equal((await fetch(origin + '/resource-observer.js')).status, 404)
    const rows = await fetch(api + 'resource-occupancy', { headers })
    assert.equal(rows.status, 200)
    assert.deepEqual(await rows.json(), [])
    for (const action of ['cancel','review']) {
      const invalid = await fetch(api + 'resource-occupancy/' + randomUUID() + '/' + action, {
        method: 'POST', headers: { ...headers, 'idempotency-key': randomUUID(), 'content-type': 'application/json' }, body: '{}' })
      assert.equal(invalid.status, 404)
    }
    const stopped = await fetch(api + 'local-instance', { method: 'POST', signal: AbortSignal.timeout(3000),
      headers: { ...headers, 'x-agents-action': 'stop', 'x-agents-instance': instance.nonce } })
    assert.equal(stopped.status, 200)
    assert.equal((await done)[0], 0)
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
      assert.equal(db.prepare("SELECT value FROM kv WHERE key='schema'").get().value, '16')
      assert.equal(db.prepare('SELECT count(*) AS n FROM effect').get().n, 0)
      runs.push({ pid: child.pid, port, served, integrity: 'ok', effects: 0, unauthorizedChanges: 0 })
    } finally { db.close() }
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && !child.signalCode) { child.kill(); await done }
  }
}
const result = { version, files: files.size, inputs: JSON.parse(manifest).inputs_sha256,
  manifest: createHash('sha256').update(manifest).digest('hex'), work, runs }
writeFileSync(join(work, 'verification.json'), JSON.stringify(result, null, 2))
console.log(JSON.stringify(result))
