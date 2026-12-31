import type { DatabaseSync } from 'node:sqlite'
import { SCHEMA_VERSION } from './migration.ts'

// 160001 is also understood by the previous candidate. An interrupted merge or
// publication requires a stronger marker, even when the last writer has exited.
const lease = "key GLOB 'resource-lease:*' AND json_extract(value,'$.state') IS NOT 'released'"
const records = [
  ['workspace:', 'delivered', 'recycled'],
  ['workspace-git:', 'released'],
  ['workspace-write:', 'complete', 'unchanged', 'classified'],
  ['workspace-grant:', 'retired'],
  ['workspace-integration:', 'published', 'superseded'],
]
const workspace = records.map(([prefix, ...done]) =>
  "(key GLOB '" + prefix + "*' AND coalesce(json_extract(value,'$.state'),'') NOT IN (" +
  done.map(s => "'" + s + "'").join(',') + '))').join(' OR ')
const managed = ['resource-lease:', ...records.map(([prefix]) => prefix)]
  .map(p => "new.key GLOB '" + p + "*'").join(' OR ')
const pending = '(' + lease + ') OR ' + workspace
const oldPending = pending.replace(/\b(key|value)\b/g, 'old.$1')
// A v2 host can run isolated grants, but ignores workspace_inputs and treats
// a shared baseline as one attempt's private directory during collection.
const scoped = `(${workspace}) AND (json_type(value,'$.inputPaths') IS NOT NULL
  OR json_type(value,'$.sharedBase') IS NOT NULL OR value ->> '$.scoped' = 1)`
const native = `(${workspace}) AND (json_type(value,'$.native') IS NOT NULL OR value ->> '$.nativeGit' = 1)`
const version = `CASE WHEN EXISTS(SELECT 1 FROM kv WHERE ${native}) THEN '160004'
  WHEN EXISTS(SELECT 1 FROM kv WHERE ${scoped}) THEN '160003'
  WHEN EXISTS(SELECT 1 FROM kv WHERE ${workspace}) THEN '160002'
  WHEN EXISTS(SELECT 1 FROM kv WHERE ${lease}) THEN '160001' ELSE '${SCHEMA_VERSION}' END`

export function hasUnresolvedResources(db: DatabaseSync) {
  return !!db.prepare(`SELECT 1 FROM kv WHERE ${pending} LIMIT 1`).get()
}

export function readStoreVersion(db: DatabaseSync, saved?: number) {
  if (saved !== 160001 && saved !== 160002 && saved !== 160003 && saved !== 160004) return saved
  const marker = saved >= 160002 ? 'workspace_guard_v2' : 'resource_lease_insert_v1'
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(marker) ||
      Number(db.prepare(`SELECT ${version} AS expected`).get()?.expected) !== saved)
    throw new Error('Invalid resource lease version fence')
  return SCHEMA_VERSION
}

/** Called in Store's migration transaction. Replace the definitions installed by v1. */
export function migrateResourceFence(db: DatabaseSync) {
  db.exec(`
    DROP INDEX IF EXISTS resource_lease_unresolved_v1;
    DROP INDEX IF EXISTS workspace_pending_v2;
    DROP INDEX IF EXISTS workspace_scoped_v3;
    DROP INDEX IF EXISTS workspace_native_v4;
    DROP TRIGGER IF EXISTS resource_lease_keep_v1;
    DROP TRIGGER IF EXISTS workspace_guard_v2;
    CREATE INDEX resource_lease_unresolved_v1 ON kv(key) WHERE ${lease};
    CREATE INDEX workspace_pending_v2 ON kv(key) WHERE ${workspace};
    CREATE INDEX workspace_scoped_v3 ON kv(key) WHERE ${scoped};
    CREATE INDEX workspace_native_v4 ON kv(key) WHERE ${native};
    CREATE INDEX IF NOT EXISTS workspace_task_active_v1 ON kv(value ->> '$.taskId')
      WHERE key GLOB 'workspace:*' AND value ->> '$.state' != 'recycled';
    CREATE TRIGGER resource_lease_keep_v1 BEFORE DELETE ON kv WHEN ${oldPending}
      BEGIN SELECT RAISE(ABORT, 'Cannot delete an unresolved resource lease'); END;
    CREATE TRIGGER workspace_guard_v2 BEFORE UPDATE OF key ON kv
      WHEN new.key != old.key AND (${oldPending})
      BEGIN SELECT RAISE(ABORT, 'Cannot rename an unresolved workspace or lease'); END;
  `)
  for (const change of ['insert', 'update']) {
    db.exec(`DROP TRIGGER IF EXISTS resource_lease_${change}_v1;
      CREATE TRIGGER resource_lease_${change}_v1 AFTER ${change} ON kv WHEN ${managed}
      BEGIN
        UPDATE kv SET value = ${version} WHERE key='schema' AND value IN ('${SCHEMA_VERSION}', '160001', '160002', '160003', '160004');
        SELECT CASE WHEN changes() != 1 THEN RAISE(ABORT, 'Resource lease version mismatch') END;
      END;`)
  }
  // A legacy host must not dispatch a newly approved isolated envelope on the original
  // project in the gap before the first execution workspace exists.
  const grantState = (value: string) => `CASE
    WHEN ${value} ->> '$.revoked_at' IS NOT NULL THEN json_object('state','retired')
    WHEN ${value} ->> '$.scope.workspace_access' = 'direct' OR ${value} ->> '$.scope.workspace_git_native' = 1
      THEN json_object('state','approved','native',1)
    WHEN json_type(${value}, '$.scope.workspace_inputs') IS NOT NULL THEN json_object('state','approved','scoped',1)
    ELSE json_object('state','approved') END`
  for (const operation of ['INSERT','UPDATE']) {
    db.exec(`DROP TRIGGER IF EXISTS workspace_grant_${operation}_v2;
      CREATE TRIGGER workspace_grant_${operation}_v2 AFTER ${operation} ON cluster_grant
      WHEN new.value ->> '$.scope.workspace_mode' = 'isolated' OR new.value ->> '$.scope.workspace_access' = 'direct'
      BEGIN
        INSERT INTO kv(key,value) VALUES ('workspace-grant:' || new.id, ${grantState('new.value')})
        ON CONFLICT(key) DO UPDATE SET value=excluded.value;
      END;`)
  }
  db.exec(`DROP TRIGGER IF EXISTS workspace_grant_delete_v2;
    CREATE TRIGGER workspace_grant_delete_v2 AFTER DELETE ON cluster_grant
    WHEN old.value ->> '$.scope.workspace_mode' = 'isolated' OR old.value ->> '$.scope.workspace_access' = 'direct'
    BEGIN
      UPDATE kv SET value=json_object('state','retired') WHERE key='workspace-grant:' || old.id;
    END;
    INSERT INTO kv(key,value)
      SELECT 'workspace-grant:' || id, ${grantState('value')}
      FROM cluster_grant WHERE value ->> '$.scope.workspace_mode' = 'isolated' OR value ->> '$.scope.workspace_access' = 'direct'
      ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value != excluded.value;`)
  db.exec(`UPDATE kv SET value = ${version} WHERE key='schema' AND value != (${version})`)
}
