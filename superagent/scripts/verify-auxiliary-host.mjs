/** Start only the isolated candidate. Exercise HTTP configuration, UI bytes and a real cold reopen. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { resolve, join } from 'node:path'
import { readVerifiedBuild } from './build-manifest.ts'
import pkg from '../package.json' with { type: 'json' }

const root = resolve('.cache/auxiliary-offline'), app = join(root, 'app')
const files = readVerifiedBuild('.', app, pkg.version)
const entry = join(app, 'local-host.js')
assert(!existsSync(resolve(root, '..', '.env.local')))
const data = mkdtempSync(join(root, 'smoke-'))
const evidence = []
async function boot(first) {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address()
  await new Promise(done => listener.close(done))
  assert(port > 1024 && port !== 4178 && port !== 4179)
  // No automatic update or other outbound connection is allowed from the test host.
  const offline = "import {Socket} from 'node:net'; Socket.prototype.connect = () => { throw new Error('offline fixture') }"
  const child = spawn(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(offline), entry], {
    windowsHide: true, cwd: root, stdio: ['ignore', 'pipe', 'inherit'],
    env: { SystemRoot: process.env.SystemRoot, TEMP: data, TMP: data, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: data },
  })
  const exited = once(child, 'exit')
  const origin = 'http://127.0.0.1:' + port
  const api = async (path, options = {}) => {
    const res = await fetch(origin + '/orchestrator/api/' + path, { ...options, signal: AbortSignal.timeout(3000), redirect: 'error',
      headers: { 'x-orchestrator-request': '1', connection: 'close', ...options.headers } })
    assert.equal(res.status, 200, path)
    return res.json()
  }
  const deadline = setTimeout(() => { if (child.exitCode === null) child.kill() }, 15000)
  try {
    const ready = await Promise.race([once(child.stdout, 'data').then(([data]) => String(data)), exited.then(() => '')])
    assert(ready.includes(origin))
    const id = await api('local-instance')
    assert.equal(id.pid, child.pid)
    assert.equal(resolve(id.data_dir), data)
    assert.equal(resolve(id.entrypoint), entry)
    const result = await fetch(origin + '/local-ui.js', { redirect: 'error', headers: { connection: 'close' }, signal: AbortSignal.timeout(3000) })
    assert.equal(result.status, 200)
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), Buffer.from(files.get('local-ui.js')))
    const { version, ...config } = await api('auxiliary-settings')
    assert.equal(config.allow_cloud_fallback, false)
    assert.equal(config.default_model, undefined)
    assert.equal(version, first ? 0 : 1)
    assert.equal(config.max_concurrency, first ? 2 : 3)
    assert.deepEqual(config.applicable_models, ['gemini'])
    if (first) {
      const saved = await api('auxiliary-settings', { method: 'PUT', headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
        body: JSON.stringify({ ...config, expected_version: version, max_concurrency: 3 }) })
      assert.equal(saved.version, 1)
    }
    const stop = await api('local-instance', { method: 'POST', headers: { 'x-agents-instance': id.nonce, 'x-agents-action': 'stop' } })
    assert(stop.idle && stop.pid === child.pid)
    assert.equal((await exited)[0], 0)
    evidence.push({ port, version, max_concurrency: config.max_concurrency, ui_identical: true, stopped: true })
  } finally {
    clearTimeout(deadline)
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
  }
}
await boot(true)
await boot(false)
writeFileSync(join(data, 'report.json'), JSON.stringify(evidence, null, 2))
console.log(JSON.stringify({ data, evidence }))
