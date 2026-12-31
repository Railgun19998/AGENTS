/** Online backup and digest-only preservation checks for the project-local host update. */
import { DatabaseSync, backup } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
const mode = process.argv[2], path = resolve('.local-cluster/data/orchestrator.sqlite'), db = new DatabaseSync(path, { readOnly: true })
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
function snapshot() {
  const tables = Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'cluster_attachment' ORDER BY name").all().map(({ name }) => {
    const rows = db.prepare(`SELECT * FROM "${name}" ${name === 'kv' ? "WHERE key<>'schema'" : ''} ORDER BY rowid`).all()
    return [name, { rows: rows.length, hash: hash(JSON.stringify(rows)) }]
  }))
  return { tables, secrets_hash: existsSync('.env.local') ? hash(readFileSync('.env.local')) : null }
}
try {
  if (mode === 'before') {
    assert.ok(!db.prepare("SELECT 1 FROM kv WHERE (key='schema' AND CAST(value AS INTEGER)>16) OR key GLOB 'resource-lease:*' AND json_extract(value,'$.state') IS NOT 'released' LIMIT 1").get(), 'Resource leases remain active or require review')
    const busy = db.prepare("SELECT COUNT(*) AS n FROM cluster_task_group WHERE json_extract(value,'$.planning.state') IN ('queued','running') OR json_extract(value,'$.stage') IN ('running','verifying','delivering','cancelling')").get().n
    const memory = db.prepare("SELECT COUNT(*) AS n FROM cluster_memory_job WHERE json_extract(value,'$.state') IN ('queued','running')").get().n
    assert.equal(busy, 0, 'Host has active task work'); assert.equal(memory, 0, 'Host has active memory work')
    const target = resolve(`.cache/attachment-update-backup-${Date.now()}.sqlite`)
    await backup(db, target)
    writeFileSync('.cache/attachment-update-before.json', JSON.stringify({ ...snapshot(), backup: target }, null, 2))
    console.log(JSON.stringify({ idle: true, backup: target, business_tables: Object.keys(snapshot().tables).length }))
  } else if (mode === 'after') {
    const before = JSON.parse(readFileSync('.cache/attachment-update-before.json', 'utf8')), after = snapshot()
    assert.deepEqual(after.tables, before.tables, 'Existing table contents changed'); assert.equal(after.secrets_hash, before.secrets_hash)
    const schema = JSON.parse(db.prepare("SELECT value FROM kv WHERE key='schema'").get().value)
    assert.equal(schema, 14); assert.equal(db.prepare('SELECT COUNT(*) AS n FROM cluster_attachment').get().n, 0)
    const report = { checked_at: new Date().toISOString(), existing_tables_preserved: Object.keys(after.tables).length, secrets_preserved: true, schema,
      attachments_table_created: true, backup: before.backup }
    writeFileSync('.cache/attachment-update-after.json', JSON.stringify(report, null, 2)); console.log(JSON.stringify(report))
  } else throw new Error('Use before or after')
} finally { db.close() }
