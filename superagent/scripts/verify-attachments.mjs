/** Exercise the actual built host and PDF worker with isolated data, including a host restart. */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { resolve, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
const directory = mkdtempSync(resolve('.cache/attachment-host-'))
const probe = createServer(); await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
const port = probe.address().port; await new Promise(resolve => probe.close(resolve))
const url = `http://127.0.0.1:${port}`
// Disable inference in this HTTP/storage smoke test. Real vision has a separate synthetic-document check.
const db = new DatabaseSync(join(directory, 'orchestrator.sqlite'))
db.exec('CREATE TABLE kv (key TEXT PRIMARY KEY,value TEXT NOT NULL)')
db.prepare('INSERT INTO kv VALUES (?,?)').run('cluster-configuration', JSON.stringify({ agents: [{ id: 'orchestrator', role: 'orchestrator', version: 0,
  name: '测试总控', description: '', runtime: 'claude_cli', model: '', enabled: true, agent_md: '', skills: [], prompts: [] }], runtimes: {} }))
db.close()
let child
async function start() {
  child = spawn(process.execPath, ['.local-cluster/app/local-host.js'], { cwd: resolve('.'), windowsHide: true,
    env: { ...process.env, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: directory }, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stderr.resume()
  await new Promise((yes, no) => {
    const timer = setTimeout(() => no(new Error('Host start timed out')), 10000)
    child.on('error', no); child.once('exit', code => { clearTimeout(timer); no(new Error(`Host exited (${code})`)) })
    child.stdout.on('data', chunk => { if (String(chunk).includes('Agent Cluster:')) { clearTimeout(timer); yes() } })
  })
}
async function stop() { if (!child || child.exitCode !== null) return; const closed = new Promise(yes => child.once('close', yes)); child.kill(); await closed }
async function call(path, body) {
  const response = await fetch(`${url}/orchestrator/api/${path}`, { method: body ? 'POST' : 'GET', headers: {
    'x-orchestrator-request': '1', 'idempotency-key': crypto.randomUUID(), 'content-type': 'application/json' }, ...body ? { body: JSON.stringify(body) } : {} })
  const value = await response.json(); assert.equal(response.status, 200, JSON.stringify(value)); return value
}
try {
  await start()
  const original = readFileSync('.cache/attachment-scan-sample.pdf'), hash = bytes => createHash('sha256').update(bytes).digest('hex')
  const file = await call('attachments', { name: 'scan.pdf', data: original.toString('base64') }); assert.equal(file.page_count, 2)
  const task = await call('task-groups', { goal: '仅检查附件持久化', attachment_ids: [file.id] })
  const initial = await call(`attachments/${file.id}`); assert.equal(hash(Buffer.from(initial.data, 'base64')), hash(original))
  await stop(); await start()
  const after = await call(`attachments/${file.id}`), refs = await call(`task-groups/${task.task.id}/attachments`)
  assert.equal(refs[0].id, file.id); assert.equal(after.pages.length, 2)
  assert.equal(hash(Buffer.from(after.data, 'base64')), hash(original))
  const script = await (await fetch(url + '/local-ui.js')).arrayBuffer()
  assert.equal(hash(Buffer.from(script)), hash(readFileSync('.local-cluster/app/local-ui.js')))
  const report = { checked_at: new Date().toISOString(), built_host: true, built_pdf_worker: true, port,
    pages: after.pages.length, source_text_lengths: after.pages.map(page => page.text.length), original_hash_preserved: true,
    task_attachment_after_restart: true, served_ui_matches_build: true, isolated_directory: directory, inference_calls: 0 }
  writeFileSync('.cache/attachment-built-host.json', JSON.stringify(report, null, 2)); console.log(JSON.stringify(report))
} finally { await stop() }
