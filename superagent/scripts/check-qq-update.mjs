/** Idle-only update gate, online SQLite backup and unchanged business/secret verification. */
import assert from 'node:assert/strict'
import { DatabaseSync, backup } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
const mode = process.argv[2], cache = resolve('.cache'), beforePath = resolve(cache, 'qq-update-before.json')
mkdirSync(cache, { recursive: true })
const db = new DatabaseSync(resolve('.local-cluster/data/orchestrator.sqlite'), { readOnly: true })
const hash = value => createHash('sha256').update(value).digest('hex')
function idle() {
  assert.ok(!db.prepare("SELECT 1 FROM kv WHERE (key='schema' AND CAST(value AS INTEGER)>16) OR key GLOB 'resource-lease:*' AND json_extract(value,'$.state') IS NOT 'released' LIMIT 1").get(), 'Resource leases remain active or require review')
  const counts = {
    tasks: db.prepare("SELECT COUNT(*) AS n FROM cluster_task_group WHERE value ->> '$.planning.state' IN ('queued','running') OR value ->> '$.stage' IN ('running','verifying','delivering','cancelling')").get().n,
    memory: db.prepare("SELECT COUNT(*) AS n FROM cluster_memory_job WHERE value ->> '$.state' IN ('queued','running')").get().n,
    chats: db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'master-chat-message:%' AND value ->> '$.state' IN ('queued','running','steering')").get().n,
    task_messages: db.prepare("SELECT COUNT(*) AS n FROM (SELECT value ->> '$.data.state' AS state, ROW_NUMBER() OVER (PARTITION BY group_id,value ->> '$.data.id' ORDER BY seq DESC) AS rn FROM cluster_event WHERE value ->> '$.type' LIKE 'conversation.%') WHERE rn=1 AND state IN ('queued','running','steering')").get().n,
    effects: db.prepare("SELECT COUNT(*) AS n FROM effect WHERE kind IN ('conversation_message','master_message','memory','communication','launch','delivery','reply','qq_send','qq_receive')").get().n,
    chat_requests: db.prepare("SELECT COUNT(*) AS n FROM kv,json_each(kv.value,'$.requests') AS request WHERE kv.key LIKE 'master-chat-tools:%' AND request.value ->> '$.state'='pending'").get().n,
  }
  for (const [kind, count] of Object.entries(counts)) assert.equal(count, 0, 'Host has active/pending ' + kind)
  return counts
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
    const active = idle(), path = resolve(cache, 'qq-update-' + Date.now() + '.sqlite')
    await backup(db, path); writeFileSync(beforePath, JSON.stringify({ ...snapshot(), backup: path }, null, 2))
    console.log(JSON.stringify({ idle: true, ...active, backup: path }))
  } else if (mode === 'after') {
    const before = JSON.parse(readFileSync(beforePath, 'utf8')), current = snapshot()
    assert.deepEqual(current.tables, before.tables, 'Business tables changed during update')
    assert.equal(current.secrets_sha256, before.secrets_sha256, 'Secrets changed during update')
    const result = { checked_at: new Date().toISOString(), business_tables_preserved: Object.keys(current.tables).length, secrets_preserved: true,
      schema: JSON.parse(db.prepare("SELECT value FROM kv WHERE key='schema'").get().value), backup: before.backup }
    writeFileSync(resolve(cache, 'qq-update-after.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result))
  } else throw new Error('Use idle, before or after')
} finally { db.close() }
