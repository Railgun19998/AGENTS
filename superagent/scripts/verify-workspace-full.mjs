/** Independent W38 full-package rehearsal. Only accepts a private installation from a disposable fixture.
 * The historical verify-app-update.mjs stays unchanged, including its older database-restore assertion. */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import JSZip from 'jszip'
import { readVerifiedBuild } from './build-manifest.ts'

assert.equal(process.platform, 'win32')
assert.equal(process.argv.length, 4, 'Expected isolated package and corresponding verified app')
const project = resolve(import.meta.dirname, '..')
assert.equal(process.cwd(), project)
assert.match(project, /\\(?:resource-suite|wi)-[\w-]+\\AGENTS\\superagent$/)
assert.ok(!fs.existsSync(join(project, '.env.local')) && !fs.existsSync(join(project, '.git')))
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const read = file => fs.readFileSync(file)
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'))
const pkg = resolve(process.argv[2]), manifest = json(join(pkg, 'update-manifest.json'))
const expected = readVerifiedBuild(project, resolve(process.argv[3]), manifest.version)
assert.equal(manifest.runtime_major, Number(process.versions.node.split('.')[0]))
assert.equal(manifest.lockfile_sha256, sha(read('pnpm-lock.yaml')))
const prefix = 'AGENTS-ver' + manifest.version + '-windows-x64'
assert.equal(manifest.full.file, prefix + '.zip')
const full = read(join(pkg, manifest.full.file))
assert.equal(sha(full), manifest.full.sha256)
assert.equal(full.length, manifest.full.size)
const archive = await JSZip.loadAsync(full)
const root = fs.mkdtempSync(join(tmpdir(), 'ag-w38-'))
const evidence = fs.mkdtempSync(resolve('../../w38-'))
const dir = join(root, 'superagent'), cluster = join(dir, '.local-cluster'), app = join(cluster, 'app')
const data = join(root, 'isolated-data'), database = join(data, 'orchestrator.sqlite'), entry = join(app, 'local-host.js')
console.log('W38 temporary installation', root, 'evidence', evidence)
for (const member of Object.values(archive.files)) {
  if (member.dir) continue
  assert.ok(member.name === member.unsafeOriginalName && member.name.startsWith(prefix + '/') && !/[\\:]/.test(member.name))
  const name = member.name.slice(prefix.length + 1)
  assert.ok(!name.split('/').some(n => !n || /[. ]$/.test(n) || /^(\.env|\.git$)/i.test(n)))
  const path = resolve(root, name)
  assert.ok(path.startsWith(root + sep) && !fs.existsSync(path))
  const bytes = await member.async('nodebuffer')
  if (path.startsWith(app + sep)) {
    assert.deepEqual(bytes, expected.get(basename(path)))
    continue
  }
  fs.mkdirSync(dirname(path), { recursive: true })
  fs.writeFileSync(path, bytes, { flag: 'wx' })
}
const launcher = prefix + '/superagent/scripts/start-local.ps1'
const updater = join(dir, 'scripts/apply-update.ps1')
assert.deepEqual(read(updater), read('scripts/apply-update.ps1'))
assert.deepEqual(read(join(dir, 'scripts/start-local.ps1')), read('scripts/start-local.ps1'))
// Build a genuinely lower-version program and force the updater to select the complete archive.
fs.mkdirSync(join(project, '.cache'), { recursive: true })
const source = fs.mkdtempSync(join(project, '.cache/w38-outgoing-'))
const previous = '0.0.1'
const oldPkg = JSON.stringify({ ...json('package.json'), version: previous })
const oldLock = Buffer.concat([read('pnpm-lock.yaml'), Buffer.from('\n# synthetic upgrade fixture\n')])
for (const target of [source, dir]) {
  fs.writeFileSync(join(target, 'package.json'), oldPkg)
  fs.writeFileSync(join(target, 'pnpm-lock.yaml'), oldLock)
}
for (const file of ['src', 'tsconfig.json', 'tsdown.local.config.ts', 'scripts/build-manifest.ts'])
  fs.cpSync(file, join(source, file), { recursive: true })
assert.ok(!fs.existsSync(app))
const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: root, TMP: root, HOME: root, USERPROFILE: root,
  ComSpec: process.env.ComSpec, ProgramFiles: process.env.ProgramFiles, PATHEXT: process.env.PATHEXT, NO_PROXY: 'localhost,127.0.0.1',
  HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1' }
execFileSync(process.execPath, [resolve('node_modules/tsdown/dist/run.mjs'), '--config', 'tsdown.local.config.ts'],
  { cwd: source, env: { ...env, CLUSTER_BUILD_DIR: app }, windowsHide: true, timeout: 120000, stdio: ['ignore', 'ignore', 'inherit'] })
const old = readVerifiedBuild(source, app, previous)
const uid = randomUUID(), sentinel = join(dir, 'node_modules', 'synthetic-' + uid)
fs.writeFileSync(sentinel, uid, { flag: 'wx' })
const rows = {
  ['assistant-message:w38:' + uid]: { id: uid, scope: 'w38', kind: 'final', state: 'completed', text: 'retained reply', seq: 1 },
  ['output-input:w38:' + uid]: { id: uid, scope: 'w38', receipt: 'unknown', state: 'unknown', message_ids: [uid] },
  ['native-recovery:' + uid]: { result: 'unknown', count: 1 },
}
const approval = { id: uid, task_group_id: 'w38', decision: 'approve' }
const injection = [
  '', "@'", "const { DatabaseSync } = require('node:sqlite')",
  "const db = new DatabaseSync(require('node:path').join(process.env.CLUSTER_LOCAL_DATA_DIR, 'orchestrator.sqlite'), { timeout: 5000 })",
  "db.exec('BEGIN IMMEDIATE')",
  "if (!db.prepare('SELECT 1 FROM kv WHERE key=?').get('w38-before-" + uid + "')) throw Error('Wrong database')",
  "db.prepare('INSERT INTO cluster_approval(id,group_id,value) VALUES (?,?,?)').run('" + uid + "','w38','" + JSON.stringify(approval) + "')",
  "for (const [key, item] of Object.entries(" + JSON.stringify(rows) + ")) db.prepare('INSERT INTO kv(key,value) VALUES (?,?)').run(key, JSON.stringify(item))",
  "db.exec('COMMIT')", 'db.close()', "'@ | & (Get-Command node.exe -ErrorAction Stop).Source",
  'if ($LASTEXITCODE -ne 0) { exit 71 }', 'exit 73', '',
].join('\r\n')
archive.file(launcher, await archive.file(launcher).async('string') + injection, { createFolders: false })
const failedBytes = await archive.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
function verifyDb(path, additions) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const select = key => db.prepare('SELECT value FROM kv WHERE key=?').get(key)?.value
    const approvalRow = db.prepare('SELECT value FROM cluster_approval WHERE id=?').get(uid)?.value
    assert.equal(select('schema'), '16')
    assert.equal(select('w38-before-' + uid), JSON.stringify(uid))
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM effect').get().count, 0)
    assert.equal(approvalRow, additions ? JSON.stringify(approval) : undefined)
    for (const [key, value] of Object.entries(rows)) assert.equal(select(key), additions ? JSON.stringify(value) : undefined)
    return { schema: 16, integrity: 'ok', effects: 0, approval: additions, message: additions, receipt: additions ? 'unknown' : null }
  } finally { db.close() }
}
async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  assert.notEqual(port, 4178)
  return port
}
const probe = createServer(), port = await listen(probe)
await new Promise(done => probe.close(done))
const address = 'http://127.0.0.1:' + port
let download = failedBytes, downloads = 0
const mirror = createServer((request, response) => {
  if (request.url === '/update-manifest.json') response.end(JSON.stringify({ ...manifest,
    full: { ...manifest.full, sha256: sha(download), size: download.length } }))
  else if (request.url === '/' + manifest.full.file) { downloads++; response.end(download) }
  else response.writeHead(404).end()
})
const mirrorUrl = 'http://127.0.0.1:' + await listen(mirror)
async function api(route, method = 'GET', body, headers = {}) {
  const response = await fetch(address + '/orchestrator/api/' + route, {
    method, body: JSON.stringify(body), signal: AbortSignal.timeout(240000),
    headers: { 'x-orchestrator-request': '1', 'idempotency-key': randomUUID(), 'content-type': 'application/json', connection: 'close', ...headers },
  })
  const result = await response.json()
  assert.ok(response.ok, JSON.stringify(result))
  return result
}
async function identity() {
  const result = await api('local-instance')
  assert.equal(result.entrypoint, entry)
  assert.equal(result.data_dir, data)
  assert.equal(result.port, port)
  return result
}
async function wait(predicate, ms = 60000) {
  const end = Date.now() + ms
  do {
    const value = await predicate()
    if (value) return value
    await sleep(200)
  } while (Date.now() < end)
  throw Error('Timed out waiting for owned installation')
}
function exited(pid) {
  return wait(() => {
    try { process.kill(pid, 0); return false } catch (error) { if (error.code !== 'ESRCH') throw error; return true }
  }, 120000)
}
const child = spawn(join(root, 'runtime/node.exe'), [entry], { cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
  env: { ...env, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: data } })
const facts = { root, port, mirrorUrl, packageSha: manifest.full.sha256, incoming: sha(expected.get('build-manifest.json')),
  outgoing: sha(old.get('build-manifest.json')), initialPid: child.pid, rounds: [] }
try {
  const instance = await wait(() => identity().catch(() => null))
  assert.equal(instance.pid, child.pid)
  await api('app-update/config', 'PUT', { mirror_url: mirrorUrl, expected_version: 0 })
  const db = new DatabaseSync(database)
  try { db.prepare('INSERT INTO kv(key,value) VALUES (?,?)').run('w38-before-' + uid, JSON.stringify(uid)) } finally { db.close() }
  verifyDb(database, false)
  for (const rollback of [true, false]) {
    download = rollback ? failedBytes : full
    const prior = await identity()
    const check = await api('app-update/check', 'POST', {})
    assert.equal(check.current_version, previous)
    assert.equal(check.check.mode, 'full')
    const update = await api('app-update/apply', 'POST', { target_version: manifest.version, mode: 'full' })
    const run = update.last_update.run_id
    assert.match(run, /^[a-f0-9-]{36}$/)
    const stage = join(cluster, 'updates/staging', manifest.version + '-' + run)
    const ready = json(join(stage, 'ready.json'))
    assert.equal(ready.run_id, run)
    const events = []
    const terminal = await wait(() => {
      const status = json(join(cluster, 'updates/status.json'))
      assert.equal(status.run_id, run)
      if (events.at(-1)?.state !== status.state) {
        console.log(run, status.state)
        events.push({ state: status.state, at: status.at })
      }
      return ['rolled_back', 'succeeded', 'failed'].includes(status.state) && status
    }, 300000)
    await exited(ready.pid)
    assert.equal(terminal.state, rollback ? 'rolled_back' : 'succeeded', terminal.error)
    if (rollback) assert.match(terminal.error, /exit code 73/)
    assert.ok(!fs.existsSync(stage))
    const next = await identity()
    assert.notEqual(next.pid, prior.pid)
    const current = await api('app-update')
    assert.equal(current.current_version, rollback ? previous : manifest.version)
    assert.equal(current.lockfile_sha256, rollback ? sha(oldLock) : manifest.lockfile_sha256)
    assert.equal(current.config.mirror_url, mirrorUrl)
    assert.equal(fs.existsSync(sentinel), rollback)
    const bundle = rollback ? old : expected
    assert.deepEqual(fs.readdirSync(app).sort(), [...bundle.keys()].sort())
    for (const [name, bytes] of bundle) assert.deepEqual(read(join(app, name)), bytes)
    const ui = await fetch(address + '/local-ui.js')
    assert.equal(sha(Buffer.from(await ui.arrayBuffer())), sha(bundle.get('local-ui.js')))
    const backup = verifyDb(join(terminal.backup_dir, 'data/orchestrator.sqlite'), !rollback)
    const live = verifyDb(database, true)
    facts.rounds.push({ run, events, updaterPid: ready.pid, previousPid: prior.pid, nextPid: next.pid,
      files: bundle.size, state: terminal.state, version: current.current_version, backup, live })
    console.log('PASS', terminal.state, JSON.stringify(live))
  }
  assert.equal(downloads, 2)
} finally {
  mirror.close()
  const own = await identity().catch(() => null)
  if (own) {
    const stopped = await api('local-instance', 'POST', undefined, { 'x-agents-action': 'stop', 'x-agents-instance': own.nonce })
    assert.equal(stopped.pid, own.pid)
    assert.equal(stopped.idle, true)
    await exited(own.pid)
    facts.stopped = own.pid
  } else if (child.exitCode === null && !child.signalCode) child.kill()
}
assert.ok(facts.stopped)
facts.reopened = verifyDb(database, true)
fs.writeFileSync(join(evidence, 'verification.json'), JSON.stringify(facts, null, 2), { flag: 'wx' })
console.log('PASS W38 independent full archive', join(evidence, 'verification.json'))
