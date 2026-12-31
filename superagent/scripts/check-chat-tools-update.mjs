/** Read-only business snapshots and an online SQLite backup for the ordinary-chat host update. */
import assert from 'node:assert/strict'
import { DatabaseSync, backup } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
const mode = process.argv[2], cache = resolve('.cache'), beforePath = resolve(cache, 'chat-tools-update-before.json')
mkdirSync(cache, { recursive: true })
const db = new DatabaseSync(resolve('.local-cluster/data/orchestrator.sqlite'), { readOnly: true })
const hash = value => createHash('sha256').update(value).digest('hex')
function idle() {
  assert.ok(!db.prepare("SELECT 1 FROM kv WHERE (key='schema' AND CAST(value AS INTEGER)>16) OR key GLOB 'resource-lease:*' AND json_extract(value,'$.state') IS NOT 'released' LIMIT 1").get(), 'Resource leases remain active or require review')
  const tasks = db.prepare("SELECT COUNT(*) AS n FROM cluster_task_group WHERE json_extract(value,'$.planning.state') IN ('queued','running') OR json_extract(value,'$.stage') IN ('running','verifying','delivering','cancelling')").get().n
  const memory = db.prepare("SELECT COUNT(*) AS n FROM cluster_memory_job WHERE json_extract(value,'$.state') IN ('queued','running')").get().n
  const chats = db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'master-chat-message:%' AND json_extract(value,'$.state') IN ('queued','running')").get().n
  assert.equal(tasks, 0, 'Project host has active task work'); assert.equal(memory, 0, 'Project host has active memory work'); assert.equal(chats, 0, 'Project host has active chat work')
  return { tasks, memory, chats }
}
function snapshot() {
  return { tables: Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => {
    const rows = db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()
    return [name, { count: rows.length, sha256: hash(JSON.stringify(rows)) }]
  })), secrets_sha256: existsSync('.env.local') ? hash(readFileSync('.env.local')) : null }
}
try {
  if (mode === 'idle') console.log(JSON.stringify({ idle: true, ...idle() }))
  else if (mode === 'before') {
    const active = idle(), path = resolve(cache, 'chat-tools-update-' + Date.now() + '.sqlite')
    await backup(db, path)
    writeFileSync(beforePath, JSON.stringify({ ...snapshot(), backup: path }, null, 2))
    console.log(JSON.stringify({ idle: true, ...active, backup: path }))
  } else if (mode === 'after') {
    const before = JSON.parse(readFileSync(beforePath, 'utf8')), current = snapshot()
    assert.deepEqual(current.tables, before.tables, 'Business tables changed during update')
    assert.equal(current.secrets_sha256, before.secrets_sha256, 'Secrets changed during update')
    const result = { checked_at: new Date().toISOString(), business_tables_preserved: Object.keys(current.tables).length, secrets_preserved: true,
      schema: JSON.parse(db.prepare("SELECT value FROM kv WHERE key='schema'").get().value), backup: before.backup }
    writeFileSync(resolve(cache, 'chat-tools-update-after.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result))
  } else throw new Error('Use idle, before or after')
} finally { db.close() }
