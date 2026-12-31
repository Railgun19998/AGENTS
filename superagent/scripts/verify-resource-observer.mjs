/** Exercise the packaged observer on an owned Windows child and isolated proof directory. */
import { once } from 'node:events'
import { spawn, fork } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { trackTree, hasProof } from '../src/executor/resource-job.ts'
import { readVerifiedBuild } from './build-manifest.ts'
import pkg from '../package.json' with { type: 'json' }

assert.equal(process.platform, 'win32')
// Only start the observer from an isolated build. Verify every file before loading the entry.
const base = realpathSync.native(process.argv[2] ?? process.env.CLUSTER_BUILD_DIR ?? ''), entry = join(base, 'resource-observer.js')
assert.ok(base.startsWith(realpathSync.native('.cache') + sep))
assert.ok(readVerifiedBuild('.', base, pkg.version).has('resource-observer.js'))
const manifest = JSON.parse(readFileSync(join(base, 'build-manifest.json'), 'utf8'))
const root = mkdtempSync(resolve('.cache/resource-observer-'))
const instance = randomUUID(), nonce = randomUUID(), proof = { root, instance, nonce }
const child = spawn(process.execPath, ['-e', 'process.stdin.resume();setTimeout(()=>process.exit(7),20000).unref()'], { windowsHide: true })
const end = once(child, 'exit')
const observer = fork(entry, [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true, execArgv: [],
  env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH } })
const complete = once(observer, 'exit')
let errors = ''
observer.stderr.on('data', bytes => { errors += bytes })
const { job } = trackTree(instance, child.pid)
const alarm = setTimeout(() => {
  if (child.exitCode === null && !child.signalCode) child.kill()
  if (observer.exitCode === null && !observer.signalCode) observer.kill()
}, 25000)
try {
  assert.ok(job)
  assert.ok(job.count() > 0)
  // Transfer lifetime observation. Simulate abrupt loss of the parent's last job handle.
  const ready = once(observer, 'message')
  observer.send(proof)
  assert.equal((await Promise.race([ready, complete]))[0], instance, errors)
  observer.disconnect()
  job.close()
  await wait(1200)
  assert.equal(child.exitCode, null)
  assert.equal(observer.exitCode, null)
  assert.equal(hasProof(proof), false)
  child.stdin.end()
  assert.equal((await end)[0], 0)
  assert.equal((await complete)[0], 0, errors)
  assert.equal(hasProof(proof), true)
  assert.equal(hasProof({ ...proof, nonce: randomUUID() }), false)
  const evidence = { root, base, build_manifest: manifest.version, inputs_sha256: manifest.inputs_sha256,
    observer: manifest.files['resource-observer.js'], loadedByIPC: true, noProofWhileRunning: true,
    confirmedAfterExit: true, wrongNonceRejected: true, observerExit: 0 }
  writeFileSync(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2))
  console.log(JSON.stringify(evidence))
} finally {
  clearTimeout(alarm)
  job?.close()
  if (observer.connected) observer.disconnect()
  if (child.exitCode === null && !child.signalCode) child.kill()
  if (observer.exitCode === null && !observer.signalCode) observer.kill()
}
