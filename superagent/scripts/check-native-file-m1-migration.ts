/** Open an online backup with M1's Store, asserting schema-only change and zero queued work. */
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { Store } from '../src/app/store.ts'

const before = JSON.parse(readFileSync('.cache/input-output-upgrade/native-file-m1-before.json', 'utf8'))
const output = resolve('.cache/native-file-m1-migration'); mkdirSync(output, { recursive: true })
const filename = join(output, 'orchestrator.sqlite'); cpSync(join(before.directory, 'orchestrator.sqlite'), filename)
const database = new DatabaseSync(filename, { readOnly: true })
const original = new Map(database.prepare('SELECT key,value FROM kv').all().map(row => [String(row.key), String(row.value)])); database.close()
assert.equal(original.get('schema'), '14')
const store = new Store(filename)
try {
  const present = new Map(store.db.prepare('SELECT key,value FROM kv').all().map(row => [String(row.key), String(row.value)]))
  assert.equal(present.get('schema'), '15'); assert.equal(present.size, original.size)
  for (const [key, value] of original) if (key !== 'schema') assert.equal(present.get(key), value, `Changed KV: ${key}`)
  for (const [name, expected] of Object.entries(before.tables) as [string, { rows: number; hash: string }][]) {
    if (name === 'kv') continue
    const rows = store.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()
    assert.equal(rows.length, expected.rows)
    assert.equal(createHash('sha256').update(JSON.stringify(rows)).digest('hex'), expected.hash, `Changed table: ${name}`)
  }
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM effect').get()!.n, 0)
  const report = { passed: true, at: new Date().toISOString(), source: before.directory, original_kv_rows: original.size,
    schema_before: 14, schema_after: 15, all_other_records_preserved: true, queued_effects: 0 }
  writeFileSync(join(output, 'result.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report))
} finally { store.close() }
