/** Windows integration check. Only a temporary copy of the built host is stopped. */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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
const host = join(root, 'superagent', '.local-cluster'), data = join(root, 'custom data')
cpSync(resolve(project, process.env.CLUSTER_BUILD_DIR ?? '.local-cluster/app'), join(host, 'app'), { recursive: true })
const metadata = join(root, 'superagent', 'package.json')
const buildVersion = JSON.parse(readFileSync(join(project, 'package.json'), 'utf8')).version
writeFileSync(metadata, JSON.stringify({ type: 'module', version: '99.0.0' }))
const probe = createServer().listen(0, '127.0.0.1')
await once(probe, 'listening')
const port = String(probe.address().port)
probe.close()
assert.notEqual(port, '4178')
for (const dir of [root, join(root, 'other')]) {
  const scripts = join(dir, 'superagent', 'scripts')
  mkdirSync(scripts, { recursive: true })
  for (const name of ['stop-local.ps1', 'start-local.ps1']) cpSync(join(project, 'scripts', name), join(scripts, name))
  for (const name of ['终止AGENTS.cmd', '启动AGENTS.cmd']) cpSync(join(project, '..', name), join(dir, name))
}
function check(label, status, pattern, { dir = root, preview = false, start = false, directory = data } = {}) {
  const result = spawnSync('cmd.exe', ['/d', '/c', start ? '启动AGENTS.cmd' : '终止AGENTS.cmd', '-Port', port,
    ...directory ? ['-DataDirectory', directory] : [], ...preview ? ['-CheckOnly'] : [], ...start ? ['-NoBrowser'] : []], {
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
  env: { ...process.env, CLUSTER_LOCAL_PORT: port, CLUSTER_LOCAL_DATA_DIR: data },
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
  const path = join(data, 'orchestrator.sqlite')
  const db = new DatabaseSync(path)
  try {
    // Keep the fixture's automatic version check on loopback.
    db.prepare('INSERT INTO kv (key,value) VALUES (?,?)').run('app-update-config', JSON.stringify({ mirror_url: url, version: 1 }))
    const endpoint = url + '/orchestrator/api/local-instance'
    const headers = { 'x-orchestrator-request': '1' }
    const version = () => fetch(url + '/orchestrator/api/app-update', { headers }).then(res => res.json()).then(data => data.current_version)
    assert.equal(await version(), buildVersion)
    writeFileSync(metadata, JSON.stringify({ type: 'module', version: '0.0.1' }))
    assert.equal(await version(), buildVersion)
    console.log('PASS running build ignores package version changes before and after startup')
    assert.equal((await fetch(endpoint)).status, 403)
    assert.equal((await fetch(endpoint, { headers: { ...headers, origin: url } })).status, 403)
    const instance = await fetch(endpoint, { headers }).then(res => res.json())
    assert.equal(instance.pid, child.pid)
    assert.equal(instance.data_dir, data)
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { ...headers,
      'x-agents-action': 'stop', 'x-agents-instance': 'stale' } })).status, 403)
    check('other project refused', 1, /does not match/, { dir: join(root, 'other') })
    check('default data directory refused', 1, /does not match/, { directory: '' })
    check('wrong data directory not reused', 1, /does not match/, { start: true, directory: '' })
    check('exact instance reused', 0, /already running/, { start: true })
    check('idle preview', 0, /Check only/, { preview: true })
    const insert = db.prepare('INSERT INTO cluster_task_group (id,value) VALUES (?,?)')
    insert.run('test', JSON.stringify({ id: 'test', stage: 'running' }))
    check('active task refused', 1, /busy or could not/)
    db.exec("DELETE FROM cluster_task_group WHERE id='test'")
    db.prepare('INSERT INTO kv (key,value) VALUES (?,?)').run('master-chat-message:test', '{"state":"running"}')
    check('active chat refused', 1, /busy or could not/)
    db.exec("DELETE FROM kv WHERE key='master-chat-message:test'")
  } finally { db.close() }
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
