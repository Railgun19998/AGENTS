/** Online backup and preservation audit for this project's local delivery update. */
import assert from 'node:assert/strict'
import { DatabaseSync, backup } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const mode = process.argv[2], beforePath = '.cache/task-delivery-host-before.json'
const db = new DatabaseSync(resolve('.local-cluster/data/orchestrator.sqlite'), { readOnly: true })
const hash = value => createHash('sha256').update(value).digest('hex')
function snapshot() {
  return { tables: Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) =>
    [name, { count: db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n, sha256: hash(JSON.stringify(db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all())) }])),
    secrets: existsSync('.env.local') ? hash(readFileSync('.env.local')) : null }
}
async function idle() {
  assert.ok(!db.prepare("SELECT 1 FROM kv WHERE (key='schema' AND CAST(value AS INTEGER)>16) OR key GLOB 'resource-lease:*' AND json_extract(value,'$.state') IS NOT 'released' LIMIT 1").get(), 'Resource leases remain active or require review')
  const groups = db.prepare('SELECT value FROM cluster_task_group').all().map(row => JSON.parse(row.value))
  assert(!groups.some(group => ['running', 'delivering', 'cancelling'].includes(group.stage) || ['queued', 'running'].includes(group.planning?.state)), 'Task execution or planning is active')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM effect').get().n, 0, 'Effects are pending')
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cluster_memory_job WHERE json_extract(value,'$.state') IN ('queued','running')").get().n, 0, 'Memory work is active')
  assert(!db.prepare('SELECT value FROM ticket').all().map(row => JSON.parse(row.value)).some(ticket => !ticket.ended && ticket.assignments?.some(item => ['pending', 'running'].includes(item.state))), 'A worker assignment is active')
  assert(!db.prepare("SELECT value FROM kv WHERE key LIKE 'master-chat-message:%'").all().map(row => JSON.parse(row.value)).some(message => ['queued', 'running', 'steering'].includes(message.state)), 'Chat processing is active')
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cluster_event WHERE seq IN (SELECT MAX(seq) FROM cluster_event WHERE json_extract(value,'$.type') LIKE 'conversation.%' GROUP BY json_extract(value,'$.data.id')) AND json_extract(value,'$.data.state') IN ('queued','running','steering')").get().n, 0, 'Task inbox is active')
  for (const group of groups) {
    const response = await fetch(`http://127.0.0.1:4178/orchestrator/api/task-groups/${group.id}/steering`, { headers: { 'x-orchestrator-request': '1' }, signal: AbortSignal.timeout(4000) })
    assert.equal(response.status, 200); assert.equal((await response.json()).targets.length, 0, 'A runtime connection is active')
  }
  return { tasks_checked: groups.length }
}
try {
  if (mode === 'idle') console.log(JSON.stringify({ idle: true, ...await idle() }))
  else if (mode === 'before') {
    const active = await idle(), folder = resolve('.cache/task-delivery-host-backup-' + Date.now()); mkdirSync(folder, { recursive: true })
    await backup(db, resolve(folder, 'orchestrator.sqlite')); cpSync('.local-cluster/app', resolve(folder, 'app'), { recursive: true })
    writeFileSync(beforePath, JSON.stringify({ ...snapshot(), backup: folder }, null, 2))
    console.log(JSON.stringify({ idle: true, ...active, backup: folder }))
  } else if (mode === 'after') {
    const before = JSON.parse(readFileSync(beforePath, 'utf8')), after = snapshot()
    assert.deepEqual(after, { tables: before.tables, secrets: before.secrets }, 'Business records or secrets changed during update')
    const files = readdirSync('.cache/delivery-build/app').filter(name => name.endsWith('.js'))
    for (const name of files) assert.equal(hash(readFileSync(resolve('.cache/delivery-build/app', name))), hash(readFileSync(resolve('.local-cluster/app', name))))
    const response = await fetch('http://127.0.0.1:4178/', { signal: AbortSignal.timeout(4000) }); assert.equal(response.status, 200)
    const detailList = await fetch('http://127.0.0.1:4178/orchestrator/api/task-groups', { headers: { 'x-orchestrator-request': '1' }, signal: AbortSignal.timeout(4000) })
    const item = (await detailList.json()).items[0]
    if (item) {
      const detail = await fetch(`http://127.0.0.1:4178/orchestrator/api/task-groups/${item.id}`, { headers: { 'x-orchestrator-request': '1' }, signal: AbortSignal.timeout(4000) })
      assert(Array.isArray((await detail.json()).delivery.artifacts), 'Live host does not expose the delivery contract')
    }
    const report = { passed: true, checked_at: new Date().toISOString(), tables_preserved: Object.keys(after.tables).length,
      secrets_preserved: true, build_files_matched: files.length, http_status: 200, backup: before.backup }
    writeFileSync('.cache/task-delivery-host.json', JSON.stringify(report, null, 2)); console.log(JSON.stringify(report))
  } else throw new Error('Use before, idle or after')
} finally { db.close() }
