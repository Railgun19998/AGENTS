/** Project-scoped idle guard, online SQLite/app backup, candidate install and served-byte verification. */
import { DatabaseSync, backup } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, mkdirSync, cpSync, existsSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'
import assert from 'node:assert/strict'
import { releaseTree as tree, verifyReleaseCandidate } from './release-candidate.mjs'
const [mode, phase = 'phase1'] = process.argv.slice(2)
assert.ok(['phase1', 'phase2', 'frame-parser', 'attachment-receipt', 'codex-schema', 'agy-guided', 'native-result-deltas', 'qq-approval-cards', 'qq-button-permission', 'qq-reliability', 'qq-intake', 'optional-verifier', 'planning-readonly', 'agy-recovery', 'planning-files', 'native-file-m1', 'native-file-m23', 'delivery-plan-isolation', 'codex-discovery', 'native-context-envelope', 'agy-sandbox-codex-worker', 'agy-worker-m1-followup', 'runtime-account-cache', 'agy-delivery-reliability', 'agy-acp-startup', 'assistant-author', 'repair-1217', 'meetings-1217', 'agy-mode-recovery', 'managed-collab-1217', 'native-steer-prompt-1218', 'ordinary-delete-1218', 'meeting-autonomy-1218', 'agy-permissions-1219', 'agy-resume-1219', 'meeting-members-1220', 'autonomy-1224', 'attachment-preview-1224'].includes(phase))
const project = resolve('.'), base = resolve('.cache/input-output-upgrade'), app = resolve('.local-cluster/app'), candidate = join(base, phase, 'app')
assert.ok(relative(project, app) === '.local-cluster\\app' || relative(project, app) === '.local-cluster/app')
const hash = data => createHash('sha256').update(data).digest('hex')
const db = new DatabaseSync(resolve('.local-cluster/data/orchestrator.sqlite'), { readOnly: true })
const parsed = table => db.prepare(`SELECT value FROM ${table}`).all().map(row => JSON.parse(row.value))
async function idle(online = true) {
  assert.ok(!db.prepare("SELECT 1 FROM kv WHERE (key='schema' AND CAST(value AS INTEGER)>16) OR key GLOB 'resource-lease:*' AND json_extract(value,'$.state') IS NOT 'released' LIMIT 1").get(), 'Resource leases remain active or require review')
  const groups = parsed('cluster_task_group'), interrupted = new Set()
  assert.ok(!groups.some(row => ['queued', 'running'].includes(row.planning?.state) || ['running', 'verifying', 'delivering', 'cancelling', 'preparing_execution'].includes(row.stage)), 'Task work active')
  assert.ok(!parsed('cluster_memory_job').some(row => ['queued', 'running'].includes(row.state)), 'Memory work active')
  assert.ok(!parsed('ticket').some(row => row.assignments?.some(item => {
    const settled = item.native?.state === 'interrupted' && item.report?.state === 'blocked'
      && groups.find(group => group.id === row.cluster?.taskGroupId)?.stage === 'waiting_input'
    if (settled) interrupted.add(row.cluster.taskGroupId)
    return item.state === 'pending' || item.state === 'running' && !settled || ['starting', 'running'].includes(item.native?.state)
  })), 'Native work active')
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM effect').get().n, 0, 'Effects pending')
  const rows = db.prepare('SELECT key,value FROM kv').all()
  assert.ok(!rows.some(row => row.key.startsWith('master-chat-message:') && ['queued', 'running', 'steering'].includes(JSON.parse(row.value).state)), 'Conversation active')
  assert.ok(!rows.some(row => row.key.startsWith('consultation:') && ['queued', 'running'].includes(JSON.parse(row.value).state)), 'Consultation active')
  assert.ok(!rows.some(row => row.key.startsWith('meeting:') && JSON.parse(row.value).state === 'discussing'), 'Meeting active')
  assert.ok(!rows.some(row => /^(qq-image-inbox:|qq-delivery:)/.test(row.key) && ['queued', 'pending', 'sending'].includes(JSON.parse(row.value).state)), 'QQ work active')
  assert.ok(!rows.some(row => row.key.startsWith('attachment-run:') && JSON.parse(row.value).batches?.some(batch => batch.state === 'running')), 'Attachment batch active')
  // A blocked interrupted assignment can retain domain state=running. Confirm its live turn is gone before treating it as idle.
  for (const id of online ? interrupted : []) {
    const response = await fetch('http://127.0.0.1:4178/orchestrator/api/task-groups/' + id + '/steering',
      { headers: { 'x-orchestrator-request': '1' }, signal: AbortSignal.timeout(5000) })
    assert.equal(response.status, 200, 'Cannot confirm interrupted native call is inactive')
    assert.equal((await response.json()).targets.length, 0, 'Interrupted task still owns a live turn')
  }
}
function snapshot() {
  return { tables: Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => {
    const rows = db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all(); return [name, { rows: rows.length, hash: hash(JSON.stringify(rows)) }]
  })), secrets_hash: existsSync('.env.local') ? hash(readFileSync('.env.local')) : null }
}
function verifyPreservation(before) {
  const current = snapshot(), derived = []
  let originalKvRows
  if (['codex-schema', 'agy-guided', 'optional-verifier', 'planning-readonly', 'agy-recovery', 'planning-files', 'native-file-m1', 'native-file-m23', 'delivery-plan-isolation', 'native-context-envelope', 'agy-sandbox-codex-worker', 'agy-worker-m1-followup', 'assistant-author', 'repair-1217', 'meetings-1217', 'managed-collab-1217', 'native-steer-prompt-1218', 'ordinary-delete-1218', 'meeting-autonomy-1218', 'agy-permissions-1219', 'agy-resume-1219', 'meeting-members-1220'].includes(phase)) {
    const saved = new DatabaseSync(join(before.directory, 'orchestrator.sqlite'), { readOnly: true })
    try {
      const original = new Map(saved.prepare('SELECT key,value FROM kv').all().map(row => [row.key, row.value]))
      const present = new Map(db.prepare('SELECT key,value FROM kv').all().map(row => [row.key, row.value]))
      originalKvRows = original.size
      for (const [key, value] of original) {
        if (phase === 'native-file-m1' && key === 'schema') {
          assert.equal(JSON.parse(value), 14, 'Expected M1 source schema 14')
          assert.equal(JSON.parse(present.get(key)), 15, 'Expected migrated M1 schema 15')
        } else assert.equal(present.get(key), value, `Original KV changed: ${key}`)
      }
      for (const [key, value] of present) if (!original.has(key)) {
        assert.ok(key.startsWith('master-chat-memory-index:'), `Unexpected KV addition: ${key}`)
        const id = key.slice('master-chat-memory-index:'.length)
        assert.ok(original.has('master-chat:' + id), 'Derived index has no original conversation')
        assert.equal(JSON.parse(value), JSON.parse(original.get('master-chat-revision:' + id) ?? '0'), 'Derived index does not match original revision')
        derived.push(key)
      }
      // Only the verified derived index additions may differ; all original rows and all other tables remain exact.
      assert.deepEqual(current, { tables: { ...before.tables, kv: current.tables.kv }, secrets_hash: before.secrets_hash }, 'Business data changed during loading')
    } finally { saved.close() }
  } else assert.deepEqual(current, { tables: before.tables, secrets_hash: before.secrets_hash }, 'Business data changed during loading')
  return { preserved_tables: Object.keys(before.tables).length - (derived.length ? 1 : 0),
    ...(originalKvRows !== undefined ? { preserved_original_kv_rows: originalKvRows, derived_kv_additions: derived } : {}) }
}
const beforeFile = join(base, `${phase}-before.json`)
try {
  if (mode === 'idle') {
    await idle(); console.log(JSON.stringify({ idle: true }))
  } else if (mode === 'prepare') {
    const release = verifyReleaseCandidate(app, candidate)
    await idle(); verifyReleaseCandidate(app, candidate)
    const directory = join(base, `${phase}-backup-${Date.now()}`); mkdirSync(directory, { recursive: true })
    await backup(db, join(directory, 'orchestrator.sqlite')); cpSync(app, join(directory, 'app'), { recursive: true })
    assert.deepEqual(verifyReleaseCandidate(app, candidate), release, 'Release manifest changed during backup')
    writeFileSync(beforeFile, JSON.stringify({ ...snapshot(), directory, app: release.source_app, candidate: release.candidate, release, at: new Date().toISOString() }, null, 2))
    console.log(JSON.stringify({ idle: true, backup: directory }))
  } else if (mode === 'guard' || mode === 'install') {
    // Installation runs after the owned host has stopped; the unchanged full snapshot below retains the online guard's proof.
    await idle(mode !== 'install'); const before = JSON.parse(readFileSync(beforeFile, 'utf8'))
    assert.deepEqual(verifyReleaseCandidate(app, candidate), before.release, 'Release manifest changed since backup')
    assert.deepEqual(snapshot(), { tables: before.tables, secrets_hash: before.secrets_hash }, 'Data changed since backup; leave service running')
    assert.deepEqual(tree(app), before.app, 'App changed since backup'); assert.deepEqual(tree(candidate), before.candidate, 'Candidate changed')
    if (mode === 'install') for (const file of Object.keys(before.candidate)) if (before.app[file] !== before.candidate[file]) cpSync(join(candidate, file), join(app, file), { recursive: true })
    console.log(JSON.stringify({ [mode]: true }))
  } else if (mode === 'verify' || mode === 'verify-data') {
    const before = JSON.parse(readFileSync(beforeFile, 'utf8'))
    const preservation = verifyPreservation(before)
    if (mode === 'verify-data') { console.log(JSON.stringify({ ...preservation, secrets_preserved: true })); process.exitCode = 0 }
    else {
    assert.deepEqual(tree(app), before.candidate, 'Installed app does not match the complete verified candidate')
    const home = await fetch('http://127.0.0.1:4178/'); assert.equal(home.status, 200)
    const ui = Buffer.from(await fetch('http://127.0.0.1:4178/local-ui.js').then(response => response.arrayBuffer())); assert.equal(hash(ui), before.candidate['local-ui.js'])
    const response = await fetch('http://127.0.0.1:4178/orchestrator/api/conversations', { headers: { 'x-orchestrator-request': '1' } }); assert.equal(response.status, 200)
    const evidence = { phase, checked_at: new Date().toISOString(), ...preservation, secrets_preserved: true,
      served_ui_matches: true, candidate_files: Object.keys(before.candidate).length, backup: before.directory, passed: true }
    writeFileSync(join(base, `${phase}-loaded.json`), JSON.stringify(evidence, null, 2)); console.log(JSON.stringify(evidence))
    }
  } else throw Error('Expected prepare, guard, install or verify')
} finally { db.close() }
