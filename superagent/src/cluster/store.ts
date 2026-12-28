/** Additive schema 12 tables in the existing orchestrator database, never a second task store. */
import type { DatabaseSync } from 'node:sqlite'
import type { Store } from '../app/store.ts'
import { purgeAuxiliaryCache } from './auxiliary-cache.ts'
import { TaskAttachments } from './attachments.ts'
import type { ClusterEvent, ClusterRepository, ExecutionEnvelope, ExecutionGrant, PlanRevision, StageApproval, TaskGroup, TaskGroupDetail, TaskProject } from './model.ts'

/** Remove per-turn data in the same transaction as the owning chat, meeting or task. */
export function purgeTurnRecords(store: Store, scope: string): void {
  purgeAuxiliaryCache(store, scope)
  store.db.prepare("DELETE FROM kv WHERE key GLOB 'progress-translation:*' AND value ->> '$.scope'=?").run(scope)
  store.delete('assistant-message-seq:' + scope)
  store.delete('master-question:' + scope)
  store.delete('master-question-receipt:' + scope)
  for (const prefix of ['assistant-message:', 'output-input:', 'attachment-run:', 'attachment-prelude:',
    'cluster-runtime-session:', 'cluster-runtime-generation:']) {
    const start = prefix + scope + ':'
    for (const key of store.keys(start)) if (key.startsWith(start)) store.delete(key)
  }
  store.db.prepare("DELETE FROM effect WHERE kind='attachment_read' AND json_extract(value,'$.scope')=?").run(scope)
}

export function migrateCluster(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cluster_attachment (id TEXT PRIMARY KEY, owner TEXT NOT NULL, group_id TEXT, value TEXT NOT NULL, data BLOB NOT NULL, text TEXT, pages TEXT, upload_key TEXT, UNIQUE(owner,upload_key));
    CREATE INDEX IF NOT EXISTS cluster_attachment_group ON cluster_attachment(group_id);
    CREATE TABLE IF NOT EXISTS cluster_task_group (id TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS cluster_stage_approvals ON cluster_task_group(json_extract(value,'$.owner'))
      WHERE json_extract(value,'$.stage') IN ('awaiting_plan_approval','awaiting_execution_approval');
    CREATE TABLE IF NOT EXISTS cluster_plan (id TEXT PRIMARY KEY, group_id TEXT NOT NULL, value TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS cluster_plan_group ON cluster_plan(group_id);
    CREATE TABLE IF NOT EXISTS cluster_envelope (id TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cluster_approval (id TEXT PRIMARY KEY, group_id TEXT NOT NULL, value TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS cluster_approval_group ON cluster_approval(group_id);
    CREATE TABLE IF NOT EXISTS cluster_grant (id TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cluster_event (seq INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL, value TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS cluster_event_group ON cluster_event(group_id, seq);
    CREATE INDEX IF NOT EXISTS cluster_event_participants ON cluster_event(group_id, seq)
      WHERE value ->> '$.type' IN ('collaboration.command','collaboration.started','collaboration.reply');
    CREATE INDEX IF NOT EXISTS cluster_event_sessions ON cluster_event(group_id, seq)
      WHERE value ->> '$.type' IN ('execution.rework','collaboration.peer_reply','native.session.started','native.session.turn','native.rework_session_unavailable','collaboration.progress');
    CREATE TABLE IF NOT EXISTS cluster_command (actor TEXT NOT NULL, key TEXT NOT NULL, hash TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(actor, key));
    CREATE INDEX IF NOT EXISTS qq_inbound_waiting ON kv(json_extract(value,'$.generation'),key)
      WHERE key GLOB 'qq-inbound:*' AND COALESCE(json_extract(value,'$.handled'),0)=0;
    CREATE INDEX IF NOT EXISTS qq_pending_cards ON kv(key) WHERE key GLOB 'qq-delivery:*'
      AND json_extract(value,'$.state')='pending' AND json_extract(value,'$.approval_id') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS qq_open_approvals ON kv(key)
      WHERE key GLOB 'qq-approval:*' AND json_extract(value,'$.state')='pending';
    CREATE INDEX IF NOT EXISTS qq_approval_snapshot ON kv(json_extract(value,'$.generation'),json_extract(value,'$.snapshot'))
      WHERE key GLOB 'qq-approval:*';
    CREATE INDEX IF NOT EXISTS token_call_task_time ON kv(json_extract(value,'$.task_id'),json_extract(value,'$.started_at'))
      WHERE key GLOB 'cluster-token-call:*';
    CREATE INDEX IF NOT EXISTS chat_linked_task ON kv(value ->> '$.task_id',value ->> '$.owner')
      WHERE key GLOB 'master-chat:*';
    CREATE INDEX IF NOT EXISTS chat_waiting_consultations ON kv(value ->> '$.conversation_id')
      WHERE key GLOB 'master-chat-message:*' AND value ->> '$.waiting_consultations'=1;
    CREATE INDEX IF NOT EXISTS cluster_event_work_time ON cluster_event(group_id, seq)
      WHERE value ->> '$.type' IN ('execution.paused','execution.resuming','task.cancelled','task.cancelling','plan.revised')
        OR (value ->> '$.type'='native.native.tool' AND value ->> '$.data.request_id' IS NOT NULL);
  `)
}
export function clusterRepository(db: DatabaseSync, release?: (scope: string, keepWorkers?: boolean) => void): ClusterRepository {
  const get = <T>(table: string, id: string): T | undefined => {
    const row = db.prepare(`SELECT value FROM ${table} WHERE id=?`).get(id)
    return row ? JSON.parse(String(row.value)) as T : undefined
  }
  // Table identifiers below are constants owned by this module; values are always bound parameters.
  const add = (table: string, value: { id: string }) => { db.prepare(`INSERT INTO ${table} (id,value) VALUES (?,?)`).run(value.id, JSON.stringify(value)) }
  return {
    masterQuestions: task => {
      const row = db.prepare('SELECT value FROM kv WHERE key=?').get('master-question:' + task.id)
      if (!row || task.deleted_at || task.stage === 'cancelling') return []
      const { request, version, owner } = JSON.parse(String(row.value)) as import('./master-questions.ts').QuestionRecord
      return owner === task.owner && (version === undefined || version === task.version) ? [request] : []
    },
    peerPending: id => {
      const row = db.prepare('SELECT value FROM kv WHERE key=?').get('native-peer-pending:' + id)
      return !!row && JSON.parse(String(row.value)) !== false
    },
    // Reconstruct only the exact envelope written by the previous host. Never classify user prose by keywords.
    legacyTransfers: (id, owner) => db.prepare(`SELECT value FROM kv WHERE key GLOB 'meeting:*'
      AND value ->> '$.task_id'=? AND value ->> '$.owner'=? AND value ->> '$.state'='transferred'
      AND value ->> '$.approved_candidate_id' IS NULL`).all(id, owner).flatMap(row => {
      const room = JSON.parse(String(row.value)) as import('./meetings.ts').Meeting
      const draft = room.confirmed_draft?.content ?? room.draft
      return draft ? [{ text: '会议「' + room.title + '」已确认规划\n' + draft,
        users: room.entries.filter(entry => entry.author === 'user').map(entry => entry.text) }] : []
    }),
    conversations: { get: id => {
      const row = db.prepare('SELECT value FROM kv WHERE key=?').get('master-chat:' + id)
      return row ? JSON.parse(String(row.value)) : undefined
    } },
    deliveries: {
      visual: id => { const row = db.prepare('SELECT value FROM kv WHERE key=?').get('visual-artifact:' + id); return row ? JSON.parse(String(row.value)) : undefined },
      get: id => { const row = db.prepare('SELECT value FROM kv WHERE key=?').get('cluster-delivery:' + id); return row ? JSON.parse(String(row.value)) : undefined },
      save: (id, state) => { db.prepare('INSERT INTO kv (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('cluster-delivery:' + id, JSON.stringify(state)) },
      file: id => { const row = db.prepare('SELECT value FROM kv WHERE key=?').get('cluster-delivery-file:' + id); return row ? JSON.parse(String(row.value)) : undefined },
      addFile: file => { db.prepare('INSERT INTO kv (key,value) VALUES (?,?)').run('cluster-delivery-file:' + file.id, JSON.stringify(file)) },
    },
    attachments: new TaskAttachments(db),
    // Project identity is metadata in the existing KV store, never a project summary or another memory database.
    projects: { get: id => {
      const row = db.prepare('SELECT value FROM kv WHERE key=?').get('cluster-project:' + id)
      return row ? JSON.parse(String(row.value)) as TaskProject : undefined
    }, list: () => db.prepare("SELECT value FROM kv WHERE key LIKE 'cluster-project:%' ORDER BY rowid").all().map(row => JSON.parse(String(row.value)) as TaskProject),
    add: project => { db.prepare('INSERT INTO kv (key,value) VALUES (?,?)').run('cluster-project:' + project.id, JSON.stringify(project)) },
    save: project => { db.prepare('UPDATE kv SET value=? WHERE key=?').run(JSON.stringify(project), 'cluster-project:' + project.id) } },
    groups: { get: id => get<TaskGroup>('cluster_task_group', id), save: group => {
      db.prepare('INSERT INTO cluster_task_group VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(group.id, JSON.stringify(group))
      if (group.deleted_at || group.stage === 'cancelled') release?.(group.id)
      else if (group.stage === 'completed') release?.(group.id, true)
    }, list: () => db.prepare('SELECT value FROM cluster_task_group ORDER BY rowid DESC').all().map(row => JSON.parse(String(row.value)) as TaskGroup) },
    plans: { get: id => get<PlanRevision>('cluster_plan', id), add: plan => {
      db.prepare('INSERT INTO cluster_plan VALUES (?,?,?)').run(plan.id, plan.task_group_id, JSON.stringify(plan))
    }, count: id => Number(db.prepare('SELECT COUNT(*) AS count FROM cluster_plan WHERE group_id=?').get(id)?.count ?? 0) },
    envelopes: { get: id => get<ExecutionEnvelope>('cluster_envelope', id), add: envelope => add('cluster_envelope', envelope) },
    approvals: { add: approval => { db.prepare('INSERT INTO cluster_approval VALUES (?,?,?)').run(approval.id, approval.task_group_id, JSON.stringify(approval)) },
      list: id => db.prepare('SELECT value FROM cluster_approval WHERE group_id=? ORDER BY rowid').all(id).map(row => JSON.parse(String(row.value)) as StageApproval) },
    grants: { get: id => get<ExecutionGrant>('cluster_grant', id), add: grant => add('cluster_grant', grant), revoke: (id, at) => {
      const grant = get<ExecutionGrant>('cluster_grant', id)
      if (grant && !grant.revoked_at) db.prepare('UPDATE cluster_grant SET value=? WHERE id=?').run(JSON.stringify({ ...grant, revoked_at: at }), id)
    } },
    events: { add: event => {
      db.prepare('INSERT INTO cluster_event (group_id,value) VALUES (?,?)').run(event.task_group_id, JSON.stringify(event))
      // Carry the exact deferred form through a display-only transition. A different
      // execution decision closes it explicitly in this same event transaction.
      if (event.version_impact) {
        const key = 'master-question:' + event.task_group_id
        const row = db.prepare('SELECT value FROM kv WHERE key=?').get(key)
        const saved = row && JSON.parse(String(row.value)) as import('./master-questions.ts').QuestionRecord
        if (saved?.version !== undefined && saved.version < event.version) {
          if (event.version_impact === 'display' && saved.version + 1 === event.version) {
            db.prepare('UPDATE kv SET value=json_set(value,\'$.version\',?) WHERE key=?').run(event.version, key)
          } else {
            db.prepare('DELETE FROM kv WHERE key=?').run(key)
            db.prepare('INSERT INTO cluster_event (group_id,value) VALUES (?,?)').run(event.task_group_id,
              JSON.stringify({ task_group_id: event.task_group_id, version: event.version, at: event.at,
                type: 'orchestrator.question_expired', data: { request_id: saved.request.id, reason: event.type } }))
          }
        }
      }
      // Drafts, rejections and rolled-back approvals leave all original processes untouched.
      // release is scheduled after commit. Historical bindings and receipts are never deleted.
      if (release && event.type === 'revision.applied') {
        const group = get<TaskGroup>('cluster_task_group', event.task_group_id)
        const plan = group?.plan_id && get<PlanRevision>('cluster_plan', group.plan_id)
        if (!plan || !plan.previous_envelope_id || !group?.envelope_id) return
        const prior = get<ExecutionEnvelope>('cluster_envelope', plan.previous_envelope_id)
        const current = get<ExecutionEnvelope>('cluster_envelope', group.envelope_id)
        for (const { step_id, configuration } of prior?.bindings ?? []) {
          const agent = configuration.agent.id
          const kept = current?.bindings?.some(row => row.step_id === step_id && row.configuration.agent.id === agent)
          if (!kept || plan.changes?.actions?.some(row => row.step_id === step_id && row.session === 'new'))
            release(group.id + ':worker:' + agent + ':' + step_id)
        }
      }
    },
      list: (seq, id, limit = 200) => db.prepare(`SELECT seq,value FROM cluster_event WHERE seq>? ${id ? 'AND group_id=?' : ''} ORDER BY seq LIMIT ?`)
        .all(...(id ? [seq, id, limit] : [seq, limit])).map(row => ({ ...JSON.parse(String(row.value)), seq: Number(row.seq) }) as ClusterEvent),
      processHistory: id => db.prepare(`SELECT seq,value FROM cluster_event WHERE group_id=? AND value ->> '$.task_group_id'=?
        AND value ->> '$.type' IN ('native.session.started','native.session.turn','native.peer_audit','native.session.released',
          'collaboration.peer_question','collaboration.peer_reply','collaboration.peer_unavailable') ORDER BY seq`)
        .all(id, id).map(row => ({ ...JSON.parse(String(row.value)), seq: Number(row.seq) }) as ClusterEvent),
      recent: (id, limit = 200) => db.prepare('SELECT seq,value FROM cluster_event WHERE group_id=? ORDER BY seq DESC LIMIT ?')
        .all(id, limit).reverse().map(row => ({ ...JSON.parse(String(row.value)), seq: Number(row.seq) }) as ClusterEvent),
      lastSeq: id => Number((id ? db.prepare('SELECT IFNULL(MAX(seq),0) AS seq FROM cluster_event WHERE group_id=?').get(id)
        : db.prepare('SELECT IFNULL(MAX(seq),0) AS seq FROM cluster_event').get())?.seq ?? 0) },
    commands: { get: (actor, key) => {
      const row = db.prepare('SELECT hash,result FROM cluster_command WHERE actor=? AND key=?').get(actor, key)
      return row ? { hash: String(row.hash), result: JSON.parse(String(row.result)) as TaskGroupDetail } : undefined
    }, add: (actor, key, hash, result) => { db.prepare('INSERT INTO cluster_command VALUES (?,?,?,?)').run(actor, key, hash, JSON.stringify(result)) } },
  }
}
