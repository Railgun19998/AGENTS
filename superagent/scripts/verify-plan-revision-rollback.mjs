/** Use a disposable *old build* to test rollback, never a downgraded version marker. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { readVerifiedBuild } from './build-manifest.ts'
import pkg from '../package.json' with { type: 'json' }

const build = resolve(process.env.CLUSTER_BUILD_DIR ?? '')
assert(build.startsWith(resolve('.cache') + (process.platform === 'win32' ? '\\' : '/')))
readVerifiedBuild('.', build, pkg.version)
assert(process.env.CLUSTER_V15_APP, 'Point CLUSTER_V15_APP at a trusted schema-15 application directory')
const source = resolve(process.env.CLUSTER_V15_APP)
assert.match(readFileSync(join(source, 'local-host.js'), 'utf8'), /version > 15\) throw new Error\(`Unsupported orchestrator database version/)
const root = mkdtempSync(resolve('.cache/revision-rollback-'))
const old = join(root, 'old', 'app')
mkdirSync(old, { recursive: true })
for (const entry of readdirSync(source, { withFileTypes: true })) {
  if (entry.isFile() && (/\.js$/.test(entry.name) || entry.name === 'build-manifest.json'))
    copyFileSync(join(source, entry.name), join(old, entry.name))
}
const path = dir => join(root, dir, 'orchestrator.sqlite')
async function launch(app, dir, reject = false) {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  server.close()
  await once(server, 'close')
  const data = join(root, dir)
  const child = spawn(process.execPath, [join(app, 'local-host.js')], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, CLUSTER_LOCAL_DATA_DIR: data, CLUSTER_LOCAL_PORT: String(port) } })
  const done = once(child, 'exit')
  let error = ''
  child.stderr.on('data', bytes => { error += bytes })
  // Module loading can take longer than the running host when the full suite saturates the CPU.
  let timer = setTimeout(() => child.kill(), 20000)
  child.stdout.once('data', () => {
    clearTimeout(timer)
    timer = setTimeout(() => child.kill(), 4500)
  })
  try {
    if (reject) {
      const [code] = await done
      assert(code && code > 0)
      assert.match(error, /Unsupported orchestrator database version 16/)
      return
    }
    const url = 'http://127.0.0.1:' + port + '/orchestrator/api/local-instance'
    for (let i = 0; i < 350 && child.exitCode === null && !child.signalCode; i++) {
      const response = await fetch(url, { headers: { 'x-orchestrator-request': '1' }, signal: AbortSignal.timeout(500) }).catch(() => undefined)
      if (!response?.ok) { await wait(50); continue }
      const instance = await response.json()
      assert.equal(instance.pid, child.pid)
      assert.equal(instance.data_dir, data)
      assert.equal(instance.entrypoint, join(app, 'local-host.js'))
      const stopped = await fetch(url, { method: 'POST', headers: { 'x-orchestrator-request': '1', 'x-agents-instance': instance.nonce, 'x-agents-action': 'stop' } })
      assert.equal(stopped.status, 200)
      assert.equal((await done)[0], 0)
      return
    }
    throw Error('Isolated startup failed for ' + dir + ' (' + (child.signalCode ?? child.exitCode ?? 'timeout') + '): ' + error.slice(-500))
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && !child.signalCode) { child.kill(); await done }
  }
}
function check(dir, version, seed = false) {
  const db = new DatabaseSync(path(dir))
  try {
    assert.equal(db.prepare("SELECT value FROM kv WHERE key='schema'").get().value, String(version))
    if (seed) db.prepare("INSERT INTO kv(key,value) VALUES ('rollback-fixture',?)").run(JSON.stringify('v15'))
    assert.equal(db.prepare("SELECT value FROM kv WHERE key='rollback-fixture'").get().value, JSON.stringify('v15'))
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0)
  } finally { db.close() }
}
function duplicate(dir) {
  mkdirSync(join(root, dir))
  copyFileSync(path('baseline'), path(dir))
}
await launch(old, 'baseline')
check('baseline', 15, true)
duplicate('upgrade')
await launch(build, 'upgrade')
check('upgrade', 16)
await launch(build, 'upgrade')
check('upgrade', 16)
await launch(old, 'upgrade', true)
check('upgrade', 16)
duplicate('restore')
await launch(old, 'restore')
check('restore', 15)
console.log(JSON.stringify({ root, old: 15, upgraded: 16, restarted: 16, rejectedByOldHost: true, restored: 15, integrity: 'ok' }))
