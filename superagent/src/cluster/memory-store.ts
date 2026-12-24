/** Append-only memory originals and versioned summaries in the existing Store's SQLite transaction. */
import type { DatabaseSync } from 'node:sqlite'
import type { MemoryEntry, MemoryJob, MemoryRepository, MemorySummary } from './memory-model.ts'
import { nativeHistory, type NativeHistory } from './memory-model.ts'
import { RUNTIME_IDS } from './model.ts'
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
  // Cache only positive, deterministic joins. A source event may still arrive after an original was written.
  const legacyV1 = new Map<string, { native_history: NativeHistory; thread_id: string }>()
  let legacyRevision = ''
  function original(entry: MemoryEntry): string | undefined {
    const match = /^(.*:)(\d+)$/.exec(entry.key)
    if (!match) return
    const rows = db.prepare('SELECT value FROM cluster_memory_entry WHERE group_id=? AND substr(entry_key,1,?)=?')
      .all(entry.task_group_id, match[1]!.length, match[1]!)
      .map(row => JSON.parse(String(row.value)) as MemoryEntry)
      .sort((a, b) => Number(a.key.slice(match[1]!.length)) - Number(b.key.slice(match[1]!.length)))
    let offset = 0, content = ''
    for (const row of rows) {
      if (!/^\d+$/.test(row.key.slice(match[1]!.length)) || Number(row.key.slice(match[1]!.length)) !== offset
        || row.kind !== entry.kind || row.scope !== entry.scope || row.actor !== entry.actor || row.thread_id !== entry.thread_id
        || row.turn_id !== entry.turn_id || row.native_history === null) return
      content += row.content; offset += row.content.length
    }
    return content
  }
  function runtimeFor(group: string, thread: string, turn?: string) {
    const evidence = db.prepare(`SELECT DISTINCT runtime FROM (
      SELECT value ->> '$.generated_by.runtime' AS runtime FROM cluster_plan WHERE group_id=?
      AND value ->> '$.generated_by.thread_id'=? AND (? IS NULL OR value ->> '$.generated_by.turn_id'=?)
      UNION ALL SELECT value ->> '$.data.target.runtime' FROM cluster_event WHERE group_id=? AND value ->> '$.type'='turn.steering_target'
      AND value ->> '$.data.target.thread_id'=? AND (? IS NULL OR value ->> '$.data.target.turn_id'=?) AND value ->> '$.data.target.agent_id'='orchestrator'
    )`).all(group, thread, turn ?? null, turn ?? null, group, thread, turn ?? null, turn ?? null)
    return evidence.length === 1 ? RUNTIME_IDS.find(id => id === evidence[0]?.runtime) : undefined
  }
  function legacy(entry: MemoryEntry) {
    if (entry.native_history !== undefined) return
    if (!['', '@master'].includes(entry.scope) || !['model.output', 'conversation.reply', 'agent.reply', 'conversation.user', 'planning.native_tool', 'discussion.native_tool'].includes(entry.kind)) return
    // Changes from this connection and other connections invalidate positive joins, including later conflicts.
    const revision = JSON.stringify([db.prepare('PRAGMA data_version').get(), db.prepare('SELECT total_changes() AS n').get()])
    if (revision !== legacyRevision) { legacyV1.clear(); legacyRevision = revision }
    const cacheKey = JSON.stringify([entry.task_group_id, entry.key, entry.seq, entry.kind, entry.actor, entry.thread_id, entry.turn_id, entry.hash])
    const cached = legacyV1.get(cacheKey)
    if (cached) return cached
    let origin: NativeHistory | undefined, thread = entry.thread_id
    if (entry.actor === 'orchestrator' && entry.scope === '@master' && thread?.trim() && entry.turn_id?.trim() && (
      entry.kind === 'model.output' && /^(planning|communication)-output:/.test(entry.key) ||
      entry.kind === 'conversation.reply' && entry.key.startsWith('conversation-reply:'))) {
      const runtime = runtimeFor(entry.task_group_id, thread, entry.turn_id)
      if (runtime) origin = nativeHistory(runtime, 'output', thread)
    } else if (entry.kind === 'agent.reply' && entry.key.startsWith('assistant-message:')) {
      const id = entry.key.slice('assistant-message:'.length).replace(/:\d+$/, '')
      const row = db.prepare('SELECT value FROM kv WHERE key=?').get('assistant-message:' + entry.task_group_id + ':' + id)
      const message = row && JSON.parse(String(row.value)), content = original(entry)
      if (message?.scope === entry.task_group_id && message.id === id && message.kind === 'intermediate' && message.state === 'completed'
        && message.text === content && message.thread_id === thread && message.native_history?.source === 'output'
        && RUNTIME_IDS.includes(message.native_history.runtime)) origin = nativeHistory(message.native_history.runtime, 'output', thread)
    } else if (entry.actor === 'orchestrator' && entry.kind === 'agent.reply' && entry.key.startsWith('communication-reply:') && thread && entry.turn_id) {
      const key = entry.key.replace('communication-reply:', 'communication-output:')
      const row = db.prepare('SELECT value FROM cluster_memory_entry WHERE group_id=? AND entry_key=?').get(entry.task_group_id, key)
      const output = row && JSON.parse(String(row.value)) as MemoryEntry | undefined
      const event = db.prepare(`SELECT 1 FROM cluster_event WHERE group_id=? AND value ->> '$.type'='orchestrator.message'
        AND value ->> '$.data.thread_id'=? AND value ->> '$.data.turn_id'=?`).get(entry.task_group_id, thread, entry.turn_id)
      if (output && output.thread_id === thread && output.turn_id === entry.turn_id && output.native_history !== null && event) try {
        const report = JSON.parse(original(output) ?? ''), runtime = runtimeFor(entry.task_group_id, thread, entry.turn_id)
        if (runtime && typeof report.reply === 'string' && Array.isArray(report.questions)
          && [report.reply, ...report.questions.map((item: { question: string }) => item.question)].join('\n\n') === original(entry))
          origin = nativeHistory(runtime, 'output', thread)
      } catch { /* Missing/truncated reports remain unconfirmed. */ }
    } else if (entry.kind === 'conversation.user' && entry.key.startsWith('conversation-user:')) {
      const id = entry.key.slice('conversation-user:'.length).replace(/:\d+$/, '')
      const row = db.prepare(`SELECT value FROM cluster_event WHERE group_id=? AND value ->> '$.type' LIKE 'steering.%'
        AND value ->> '$.data.input_id'=? ORDER BY seq DESC LIMIT 1`).get(entry.task_group_id, id)
      const receipt = row && JSON.parse(String(row.value)).data
      const message = db.prepare(`SELECT value FROM cluster_event WHERE group_id=? AND value ->> '$.type' LIKE 'conversation.%'
        AND value ->> '$.data.id'=? ORDER BY seq DESC LIMIT 1`).get(entry.task_group_id, id)
      const saved = message && JSON.parse(String(message.value)).data
      if (receipt?.state === 'delivered' && receipt.task_id === entry.task_group_id && receipt.text === original(entry)
        && saved?.text === receipt.text && saved.steering?.id === receipt.id && saved.steering_target_id === receipt.target?.id
        && receipt.target?.agent_id === 'orchestrator' && receipt.target.thread_id === thread && receipt.target.turn_id === entry.turn_id
        && runtimeFor(entry.task_group_id, thread!, entry.turn_id) === receipt.target.runtime)
        origin = nativeHistory(receipt.target.runtime, 'steering', thread)
    } else if (entry.actor === 'host' && /^(discussion|planning)-native:.*:\d+$/.test(entry.key) && ['discussion.native_tool', 'planning.native_tool'].includes(entry.kind)) {
      // Old Claude audit envelopes included session_id on the protocol event, outside the tool arguments.
      try {
        const { type, data } = JSON.parse(original(entry) ?? '')
        const block = data?.type === 'assistant' ? 'tool_use' : data?.type === 'user' ? 'tool_result' : undefined
        if (type === 'native.tool' && block && Array.isArray(data.message?.content) && data.message.content.length
          && data.message.content.every((item: { type?: string }) => item?.type === block) && typeof data.session_id === 'string'
          && (!thread || thread === data.session_id)) {
          if (runtimeFor(entry.task_group_id, data.session_id) === 'claude_cli') {
            thread = data.session_id
            origin = nativeHistory('claude_cli', 'tool', thread)
          }
        }
      } catch { /* Split or truncated records have no verifiable protocol envelope. */ }
    }
    if (origin && thread) {
      const result = { native_history: origin, thread_id: thread }
      legacyV1.set(cacheKey, result)
      return result
    }
  }
  const entries = (rows: Record<string, unknown>[]) => rows.map(row => {
    const entry: MemoryEntry = { ...JSON.parse(String(row.value)), seq: Number(row.seq) }
    return Object.assign(entry, legacy(entry))
  })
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
      pending: (group, scope, summaries, limit) => {
        const through = summaries.at(-1)?.through_seq ?? 0
        const floor = Number(db.prepare("SELECT value ->> '$.memory_boundary' AS cutoff FROM cluster_task_group WHERE id=?").get(group)?.cutoff ?? 0)
        // A replaced conclusion can invalidate a mixed item in any archived segment. Use
        // surviving citations for coverage, including on older databases already compacted again.
        const revised = through && db.prepare(`SELECT 1 FROM cluster_memory_entry WHERE group_id=?
          AND entry_key GLOB 'meeting:*' AND seq<=? AND value ->> '$.superseded_by' IS NOT NULL LIMIT 1`).get(group, through)
        const covered = revised ? [...new Set(summaries.flatMap(part => part.items.flatMap(item => item.source_ids)))] : []
        return entries(db.prepare(`SELECT seq,value FROM cluster_memory_entry WHERE group_id=? AND seq>?
          ${scope === undefined ? '' : 'AND scope=?'}
          ${covered.length ? 'AND seq NOT IN (SELECT value FROM json_each(?))' : ''}
          AND value ->> '$.superseded_by' IS NULL ORDER BY seq LIMIT ?`)
          .all(group, Math.max(floor, revised ? 0 : through), ...(scope === undefined ? [] : [scope]), ...(covered.length ? [JSON.stringify(covered)] : []), limit))
      },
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
