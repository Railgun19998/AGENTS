/** Windows release rehearsal. Only the freshly extracted package and its own loopback listener are updated. */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import JSZip from 'jszip'

assert.equal(process.platform, 'win32')
assert.ok(process.argv[2], 'Usage: node scripts/verify-app-update.mjs <release-directory>')
const project = resolve(import.meta.dirname, '..'), release = resolve(process.argv[2])
const manifest = JSON.parse(readFileSync(join(release, 'update-manifest.json'), 'utf8'))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
function asset(info) {
  assert.equal(basename(info.file), info.file)
  const bytes = readFileSync(join(release, info.file))
  assert.equal(bytes.length, info.size)
  assert.equal(sha(bytes), info.sha256)
  return bytes
}
const patch = asset(manifest.patch)
const full = await JSZip.loadAsync(asset(manifest.full))
const files = await JSZip.loadAsync(patch)
const prefix = basename(manifest.full.file, '.zip') + '/'
const cache = join(project, '.cache')
mkdirSync(cache, { recursive: true })
const source = mkdtempSync(join(cache, 'update-build-'))
const root = mkdtempSync(join(tmpdir(), 'AGENTS 更新 '))
const dir = join(root, 'superagent'), cluster = join(dir, '.local-cluster')
const app = join(cluster, 'app'), data = join(root, 'custom data')
const entry = join(app, 'local-host.js'), statusFile = join(cluster, 'updates/status.json')
const snapshot = () => Object.fromEntries(readdirSync(app).sort().map(name => [name, sha(readFileSync(join(app, name)))]))
const expected = {}
console.log('Isolated installation', root)
for (const item of Object.values(full.files)) {
  if (item.dir) continue
  assert.ok(item.name.startsWith(prefix) && item.name === item.unsafeOriginalName && !/[\\:]/.test(item.name))
  const name = item.name.slice(prefix.length), path = resolve(root, name)
  assert.ok(path.startsWith(root + sep) && !existsSync(path))
  const bytes = await item.async('nodebuffer')
  if (path.startsWith(app + sep)) expected[basename(path)] = sha(bytes)
  else {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, bytes, { flag: 'wx' })
  }
}
for (const item of Object.values(files.files)) {
  if (item.dir) continue
  const other = full.file(prefix + item.name)
  assert.ok(other && item.name === item.unsafeOriginalName, item.name)
  assert.equal(sha(await item.async('nodebuffer')), sha(await other.async('nodebuffer')), item.name)
}
const build = JSON.parse(await files.file('superagent/.local-cluster/app/build-manifest.json').async('string'))
assert.equal(build.version, manifest.version)
assert.deepEqual({ ...build.files, 'build-manifest.json': expected['build-manifest.json'] }, expected)
console.log('PASS full package, patch, manifest', Object.keys(expected).length, 'app files')

// A real lower-version build of the repaired sources exercises the outgoing host's handoff too.
const from = '0.0.1'
const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
assert.equal(pkg.version, manifest.version)
pkg.version = from
for (const file of ['src', 'scripts/build-manifest.ts', 'tsdown.local.config.ts', 'tsconfig.json', 'pnpm-lock.yaml']) {
  cpSync(join(project, file), join(source, file), { recursive: true })
}
for (const location of [source, dir]) writeFileSync(join(location, 'package.json'), JSON.stringify(pkg))
execFileSync(process.execPath, [join(project, 'node_modules/tsdown/dist/run.mjs'), '--config', 'tsdown.local.config.ts'],
  { cwd: source, windowsHide: true, env: { ...process.env, CLUSTER_BUILD_DIR: app }, stdio: ['ignore', 'ignore', 'inherit'], timeout: 90000 })
const original = snapshot()
const marker = randomUUID()
const config = join(dir, '.env.local')
writeFileSync(config, 'UPDATE_REHEARSAL=' + marker, { flag: 'wx' })
const listen = async server => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}
const probe = createServer(), port = await listen(probe)
await new Promise(done => probe.close(done))
assert.notEqual(port, 4178)
let offered = manifest
const mirror = createServer((req, res) => {
  if (req.url === '/update-manifest.json') res.end(JSON.stringify(offered))
  else if (req.url === '/' + manifest.patch.file) res.end(patch)
  else res.writeHead(404).end()
})
const mirrorUrl = 'http://127.0.0.1:' + await listen(mirror)
const base = 'http://127.0.0.1:' + port
async function api(route, method = 'GET', body, headers = {}) {
  const res = await fetch(base + '/orchestrator/api/' + route, {
    method, headers: { 'x-orchestrator-request': '1', 'idempotency-key': randomUUID(), 'content-type': 'application/json',
      connection: 'close', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(80000),
  })
  const value = await res.json()
  assert.ok(res.ok, JSON.stringify(value))
  return value
}
async function waitFor(read, timeout = 30000) {
  const until = performance.now() + timeout
  while (performance.now() < until) {
    const result = await read()
    if (result) return result
    await delay(250)
  }
  throw new Error('Timed out. Last receipt ' + (existsSync(statusFile) ? readFileSync(statusFile, 'utf8') : 'missing'))
}
async function instance() {
  const result = await api('local-instance')
  assert.equal(result.entrypoint, entry)
  assert.equal(result.data_dir, data)
  assert.equal(result.port, port)
  return result
}
async function waitForExit(pid) {
  await waitFor(() => {
    try { process.kill(pid, 0); return false }
    catch (error) { if (error.code === 'ESRCH') return true; throw error }
  })
}
const child = spawn(join(root, 'runtime/node.exe'), [entry], {
  cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
  env: { ...process.env, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: data, NO_PROXY: '127.0.0.1,localhost' },
})
try {
  await waitFor(() => api('local-instance').catch(() => null))
  assert.equal((await instance()).pid, child.pid)
  await api('app-update/config', 'PUT', { mirror_url: mirrorUrl, expected_version: 0 })
  const path = join(data, 'orchestrator.sqlite')
  const db = new DatabaseSync(path)
  try { db.prepare('INSERT INTO kv(key,value) VALUES (?,?)').run('update-rehearsal', JSON.stringify(marker)) }
  finally { db.close() }
  for (const rollback of [true, false]) {
    // Advertise a deliberately wrong target to force a health failure AFTER the candidate is listening.
    const target = rollback ? manifest.version + '0' : manifest.version
    offered = { ...manifest, version: target, tag: 'ver' + target }
    const previous = await instance()
    const check = await api('app-update/check', 'POST', {})
    assert.equal(check.current_version, from)
    assert.equal(check.check.mode, 'patch')
    const result = await api('app-update/apply', 'POST', { target_version: target })
    const run = result.last_update.run_id
    assert.ok(run)
    const states = new Set()
    const final = await waitFor(() => {
      const record = JSON.parse(readFileSync(statusFile, 'utf8'))
      assert.equal(record.run_id, run)
      if (!states.has(record.state)) console.log(target, record.state)
      states.add(record.state)
      return ['succeeded', 'rolled_back', 'failed'].includes(record.state) && record
    }, 240000)
    assert.equal(final.state, rollback ? 'rolled_back' : 'succeeded', final.error)
    assert.ok(states.has('verifying'))
    assert.equal(final.from_version, from)
    assert.equal(final.target_version, target)
    assert.ok(existsSync(join(final.backup_dir, 'data/orchestrator.sqlite')))
    const current = await instance()
    assert.notEqual(current.pid, previous.pid)
    assert.ok(current.update_run)
    const status = await api('app-update')
    assert.equal(status.phase, 'idle')
    assert.equal(status.last_update.state, final.state)
    assert.equal(status.current_version, rollback ? from : target)
    assert.equal(status.config.mirror_url, mirrorUrl)
    assert.deepEqual(snapshot(), rollback ? original : expected)
    const ui = await fetch(base + '/local-ui.js')
    assert.equal(sha(Buffer.from(await ui.arrayBuffer())), snapshot()['local-ui.js'])
    assert.equal(readFileSync(config, 'utf8'), 'UPDATE_REHEARSAL=' + marker)
    const saved = new DatabaseSync(path, { readOnly: true })
    try {
      assert.equal(saved.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
      assert.equal(saved.prepare('SELECT value FROM kv WHERE key=?').get('update-rehearsal').value, JSON.stringify(marker))
    } finally { saved.close() }
    console.log('PASS', final.state, status.current_version, 'new PID, app, served UI, config, backup and SQLite')
  }
} finally {
  mirror.close()
  const current = await instance().catch(() => null)
  if (current) {
    const stopped = await api('local-instance', 'POST', undefined, { 'x-agents-instance': current.nonce, 'x-agents-action': 'stop' })
    assert.equal(stopped.idle, true)
    // Releasing the listener precedes SQLite drain and unlocking the bundled node.exe.
    await waitForExit(current.pid)
  } else if (child.exitCode === null && child.signalCode === null) child.kill()
}
// A failure keeps the unique test directory for diagnosis.
for (const [path, parent] of [[root, tmpdir()], [source, cache]]) {
  assert.equal(dirname(resolve(path)), resolve(parent))
  assert.match(basename(path), /^(AGENTS 更新 |update-build-)[a-zA-Z0-9]{6}$/)
  for (let attempt = 0; ; attempt++) {
    try { rmSync(path, { recursive: true, force: true }); break }
    catch (error) {
      if (attempt >= 10 || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) throw error
      await delay(500)
    }
  }
}
console.log('PASS stopped the isolated host and removed its temporary files')
