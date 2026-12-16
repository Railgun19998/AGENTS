/** Windows integration check. Only a temporary copy of the built host is stopped. */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

assert.equal(process.platform, 'win32')
const project = resolve(import.meta.dirname, '..')
const cache = join(project, '.cache')
mkdirSync(cache, { recursive: true })
const root = mkdtempSync(join(cache, 'stop local '))
const host = join(root, 'superagent', '.local-cluster')
cpSync(join(project, '.local-cluster', 'app'), join(host, 'app'), { recursive: true })
const probe = createServer().listen(0, '127.0.0.1')
await once(probe, 'listening')
const port = String(probe.address().port)
probe.close()
assert.notEqual(port, '4178')
for (const dir of [root, join(root, 'other')]) {
  const scripts = join(dir, 'superagent', 'scripts')
  mkdirSync(scripts, { recursive: true })
  for (const name of ['stop-local.ps1', 'load-input-output-upgrade.mjs', 'release-candidate.mjs']) {
    writeFileSync(join(scripts, name), readFileSync(join(project, 'scripts', name), 'utf8').replaceAll('4178', port))
  }
  cpSync(join(project, '..', '终止AGENTS.cmd'), join(dir, '终止AGENTS.cmd'))
}
function check(label, status, pattern, dir = root, option = '') {
  const result = spawnSync('cmd.exe', ['/d', '/c', '终止AGENTS.cmd', option].filter(Boolean), {
    cwd: dir, windowsHide: true, input: '\r\n', encoding: 'utf8', timeout: 45000,
  })
  if (result.error) throw result.error
  const output = result.stdout + result.stderr
  assert.equal(result.status, status, output)
  assert.match(output, pattern)
  console.log('PASS', label)
}
const child = spawn(process.execPath, [join(host, 'app', 'local-host.js')], {
  cwd: join(root, 'superagent'), windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
  env: { ...process.env, CLUSTER_LOCAL_PORT: port, CLUSTER_LOCAL_DATA_DIR: join(host, 'data') },
})
const exited = once(child, 'exit')
const url = 'http://127.0.0.1:' + port
function homepage() {
  return new Promise((resolvePage, reject) => {
    get(url, { agent: false }, response => {
      let text = ''
      response.on('data', chunk => { text += chunk })
      response.on('end', () => resolvePage(text))
      response.on('error', reject)
    }).on('error', reject)
  })
}
try {
  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    if (await homepage().catch(() => false)) break
    await delay(100)
  }
  assert.equal(child.exitCode, null)
  assert.match(await homepage(), /<title>AGENTS<\/title>/)
  check('other project refused', 1, /does not match/, join(root, 'other'))
  const guard = join(root, 'superagent', 'scripts', 'load-input-output-upgrade.mjs')
  renameSync(guard, guard + '.disabled')
  check('missing guard refused', 1, /busy or could not/)
  renameSync(guard + '.disabled', guard)
  const path = join(host, 'data', 'orchestrator.sqlite')
  const db = new DatabaseSync(path)
  try {
    const insert = db.prepare('INSERT INTO cluster_task_group (id,value) VALUES (?,?)')
    insert.run('test', JSON.stringify({ id: 'test', stage: 'running' }))
    check('active task refused', 1, /busy or could not/)
    db.exec("DELETE FROM cluster_task_group WHERE id='test'")
    db.prepare('INSERT INTO kv (key,value) VALUES (?,?)').run('master-chat-message:test', '{"state":"running"}')
    check('active chat refused', 1, /busy or could not/)
    db.exec("DELETE FROM kv WHERE key='master-chat-message:test'")
  } finally { db.close() }
  check('idle preview', 0, /Check only/, root, '-CheckOnly')
  assert.match(await homepage(), /<title>AGENTS<\/title>/)
  check('stop idle host', 0, /AGENTS stopped/)
  await exited
  check('repeat stop', 0, /already stopped/)
  const saved = new DatabaseSync(path, { readOnly: true })
  try { assert.equal(saved.prepare('PRAGMA integrity_check').get().integrity_check, 'ok') }
  finally { saved.close() }
  console.log('PASS SQLite integrity')
} finally {
  if (child.exitCode === null && child.signalCode === null) child.kill()
}
