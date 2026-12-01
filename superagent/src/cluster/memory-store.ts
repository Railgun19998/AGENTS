/** Append-only memory originals and versioned summaries in the existing Store's SQLite transaction. */
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryEntry, MemoryJob, MemoryRepository, MemorySummary } from './memory-model.ts'
import { createHash } from 'node:crypto'

export function migrateMemory(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cluster_memory_entry (seq INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL, scope TEXT NOT NULL,
      entry_key TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(group_id, entry_key));
    CREATE INDEX IF NOT EXISTS cluster_memory_scope ON cluster_memory_entry(group_id, scope, seq);
    CREATE TABLE IF NOT EXISTS cluster_memory_summary (id TEXT PRIMARY KEY, group_id TEXT NOT NULL, scope TEXT NOT NULL, revision INTEGER NOT NULL,
      value TEXT NOT NULL, UNIQUE(group_id, scope, revision));
    CREATE TABLE IF NOT EXISTS cluster_memory_job (id TEXT PRIMARY KEY, group_id TEXT NOT NULL, value TEXT NOT NULL);
  `)
}
export function memoryRepository(db: DatabaseSync): MemoryRepository {
  const entries = (rows: Record<string, unknown>[]) => rows.map(row => ({ ...JSON.parse(String(row.value)), seq: Number(row.seq) }) as MemoryEntry)
  return {
    entries: {
      add: entry => {
        db.prepare('INSERT INTO cluster_memory_entry (group_id,scope,entry_key,value) VALUES (?,?,?,?) ON CONFLICT(group_id,entry_key) DO NOTHING')
          .run(entry.task_group_id, entry.scope, entry.key, JSON.stringify(entry))
        const row = db.prepare('SELECT seq,value FROM cluster_memory_entry WHERE group_id=? AND entry_key=?').get(entry.task_group_id, entry.key)!
        const stored = entries([row])[0]!
        if (stored.hash !== entry.hash || stored.scope !== entry.scope || stored.kind !== entry.kind) throw new Error('Memory entry key was reused with different content')
        return stored
      },
      get: seq => { const row = db.prepare('SELECT seq,value FROM cluster_memory_entry WHERE seq=?').get(seq); return row ? entries([row])[0] : undefined },
      find: (group, key) => { const row = db.prepare('SELECT seq,value FROM cluster_memory_entry WHERE group_id=? AND entry_key=?').get(group, key); return row ? entries([row])[0] : undefined },
      list: (group, scope, after = 0, limit = 200) => entries(scope === undefined
        ? db.prepare('SELECT seq,value FROM cluster_memory_entry WHERE group_id=? AND seq>? ORDER BY seq LIMIT ?').all(group, after, limit)
        : db.prepare('SELECT seq,value FROM cluster_memory_entry WHERE group_id=? AND scope=? AND seq>? ORDER BY seq LIMIT ?').all(group, scope, after, limit)),
      last: group => Number(db.prepare('SELECT IFNULL(MAX(seq),0) AS seq FROM cluster_memory_entry WHERE group_id=?').get(group)?.seq ?? 0),
    },
    summaries: {
      get: id => { const row = db.prepare('SELECT value FROM cluster_memory_summary WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as MemorySummary : undefined },
      latest: (group, scope) => { const row = db.prepare('SELECT value FROM cluster_memory_summary WHERE group_id=? AND scope=? ORDER BY revision DESC LIMIT 1').get(group, scope); return row ? JSON.parse(String(row.value)) as MemorySummary : undefined },
      list: (group, scope, limit = 100) => (scope === undefined
        ? db.prepare('SELECT value FROM cluster_memory_summary WHERE group_id=? ORDER BY rowid DESC LIMIT ?').all(group, limit)
        : db.prepare('SELECT value FROM cluster_memory_summary WHERE group_id=? AND scope=? ORDER BY revision DESC LIMIT ?').all(group, scope, limit))
        .map(row => JSON.parse(String(row.value)) as MemorySummary),
      add: summary => { db.prepare('INSERT INTO cluster_memory_summary VALUES (?,?,?,?,?)').run(summary.id, summary.task_group_id, summary.scope, summary.revision, JSON.stringify(summary)) },
    },
    jobs: {
      get: id => { const row = db.prepare('SELECT value FROM cluster_memory_job WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as MemoryJob : undefined },
      save: job => { db.prepare('INSERT INTO cluster_memory_job VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(job.id, job.task_group_id, JSON.stringify(job)) },
      list: group => (group === undefined ? db.prepare('SELECT value FROM cluster_memory_job ORDER BY rowid').all()
        : db.prepare("SELECT j.value FROM cluster_memory_job j WHERE j.group_id=? OR EXISTS (SELECT 1 FROM json_each(j.value,'$.task_ids') task WHERE task.value=?) ORDER BY j.rowid").all(group, group)).map(row => JSON.parse(String(row.value)) as MemoryJob),
    },
  }
}
/** Long originals are split without dropping characters; stable keys make retries harmless. Caller owns the transaction. */
export function appendMemory(repository: MemoryRepository | undefined, entry: Omit<MemoryEntry, 'seq' | 'hash'>): MemoryEntry[] {
  if (!repository) return []
  const entries: MemoryEntry[] = []
  // A retry of an existing original keeps its old chunk keys and hashes after upgrading.
  const first = repository.entries.find?.(entry.task_group_id, entry.key + ':0')
  const chunkSize = first?.content.length === 6000 ? 6000 : 12000
  for (let offset = 0; offset < entry.content.length || offset === 0; offset += chunkSize) {
    const content = entry.content.slice(offset, offset + chunkSize)
    const blocks = offset === 0 ? entry.blocks : undefined
    entries.push(repository.entries.add({ ...entry, blocks, file_changes_ref: offset === 0 ? entry.file_changes_ref : undefined, key: entry.key + ':' + offset, content,
      hash: 'sha256:' + createHash('sha256').update(blocks?.length ? JSON.stringify({ content, blocks }) : content).digest('hex') }))
  }
  return entries
}
