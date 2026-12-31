/** Exercise the actual old Windows host only in a disposable installation. Never open a live database. */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { Store } from '../src/app/store.ts'
import { resourcesFor } from '../src/cluster/resource-coordinator.ts'

const source = resolve(process.env.CLUSTER_SCHEMA16_APP ?? '.local-cluster/app')
const old = JSON.parse(readFileSync(join(source, 'build-manifest.json'), 'utf8'))
assert.equal(old.schema, 1)
assert.ok(old.files['local-host.js'] && !old.files['resource-observer.js'], 'Expected a pre-coordinator host')
mkdirSync(resolve('.cache'), { recursive: true })
const work = mkdtempSync(resolve('.cache/resource-rollback-'))
const cluster = join(work, 'superagent', '.local-cluster'), data = join(cluster, 'data'), app = join(cluster, 'app')
const file = join(data, 'orchestrator.sqlite'), entry = join(app, 'local-host.js')
mkdirSync(app, { recursive: true })
for (const [name, hash] of Object.entries(old.files)) {
  assert.match(name, /^[\w-][\w.-]*$/)
  const path = join(source, name)
  assert.ok(lstatSync(path).isFile())
  const bytes = readFileSync(path)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), hash)
  writeFileSync(join(app, name), bytes, { flag: 'wx' })
}
assert.match(readFileSync(entry, 'utf8'), /version > 16\) throw new Error\(`Unsupported orchestrator database version/)
const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: work, TMP: work, HOME: work, USERPROFILE: work }
async function launch(expectRefusal) {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  const child = spawn(process.execPath, [entry], { windowsHide: true, cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, CLUSTER_LOCAL_DATA_DIR: data, CLUSTER_LOCAL_PORT: String(port) } })
  const done = once(child, 'exit')
  let stderr = ''
  child.stderr.on('data', bytes => { stderr += bytes })
  let timer = setTimeout(() => child.kill(), 30000)
  child.stdout.once('data', () => { clearTimeout(timer); timer = setTimeout(() => child.kill(), 4000) })
  try {
    if (expectRefusal) {
      const [code] = await done
      assert.ok(code > 0)
      assert.match(stderr, /Unsupported orchestrator database version 160001/)
      return
    }
    const url = 'http://127.0.0.1:' + port + '/orchestrator/api/local-instance'
    const headers = { 'x-orchestrator-request': '1' }
    while (child.exitCode === null && !child.signalCode) {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(500) }).catch(() => undefined)
      if (!res?.ok) { await wait(50); continue }
      const instance = await res.json()
      assert.equal(instance.pid, child.pid)
      assert.equal(instance.data_dir, data)
      assert.equal(instance.entrypoint, entry)
      const stopped = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(2500),
        headers: { ...headers, 'x-agents-action': 'stop', 'x-agents-instance': instance.nonce } })
      assert.equal(stopped.status, 200)
      assert.equal((await done)[0], 0)
      return
    }
    throw Error('Isolated old host did not start: ' + stderr.slice(-500))
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && !child.signalCode) { child.kill(); await done }
  }
}
function check(version, state) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const get = key => JSON.parse(db.prepare('SELECT value FROM kv WHERE key=?').get(key).value)
    assert.equal(get('schema'), version)
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    if (!state) return
    assert.equal(db.prepare("SELECT value ->> '$.state' AS state FROM kv WHERE key GLOB 'resource-lease:*'").get().state, state)
    assert.equal(get('native-recovery:test').result, 'unknown')
    assert.equal(db.prepare("SELECT value ->> '$.decision' AS decision FROM cluster_approval WHERE id='test'").get().decision, 'approve')
    assert.equal(db.prepare('SELECT count(*) AS n FROM effect').get().n, 0)
  } finally { db.close() }
}
await launch(false)
check(16)
const incident = spawnSync(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', `
  import { Store } from './src/app/store.ts'
  import { resourcesFor, resourceClaims } from './src/cluster/resource-coordinator.ts'
  import { projectFileScope } from './src/cluster/file-handoff.ts'
  const store = new Store(process.argv[1]), root = projectFileScope(process.argv[2], '.')
  store.db.prepare('INSERT INTO cluster_approval(id,group_id,value) VALUES (?,?,?)').run('test', 'g', JSON.stringify({ decision: 'approve' }))
  store.set('native-recovery:test', {result:'unknown'})
  resourcesFor(store).acquire({ key:'host', owner:'local', authorization:'test', root, mode:'host', claims:resourceClaims(root,['result']), resources:[], reason:'test' })
  process.exit(17)
`, file, work], { windowsHide: true, timeout: 30000, encoding: 'utf8', env })
assert.equal(incident.status, 17, incident.stderr)
check(160001, 'active')
await launch(true)
check(160001, 'active')
const recovered = new Store(file)
try { resourcesFor(recovered).probe(true) } finally { recovered.close() }
check(16, 'released')
await launch(false)
check(16, 'released')
const evidence = { work, version: old.version, prior_host_sha256: old.files['local-host.js'], oldStart: true,
  rejectedBeforeRecovery: true, restartedAfterRelease: true, approvalAndReceiptPreserved: true, integrity: 'ok', effects: 0 }
writeFileSync(join(work, 'validation.json'), JSON.stringify(evidence, null, 2))
console.log(JSON.stringify(evidence))
