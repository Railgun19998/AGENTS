import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { Store } from '../src/app/store.ts'
import type { DeliveryArtifact } from '../src/cluster/delivery-model.ts'
import { digest } from '../src/cluster/engine.ts'
import { fileObjectId, fileRootId, fingerprint } from '../src/cluster/file-storage.ts'
import { legacyHandoff } from '../src/cluster/handoff-history.ts'
import type { ExecutionEnvelope, NativeRecovery, PlanStep } from '../src/cluster/model.ts'
import { reviewContinuation } from '../src/cluster/working-version.ts'
import type { Ticket } from '../src/core/model.ts'

let db: DatabaseSync
afterEach(() => db.close())

// Recreate the old host's event encoding. No real workspaces, sessions or approvals.
function fixture(edit?: { path: string; peer: boolean }) {
  const now = Date.now()
  const at = (offset: number) => new Date(now + offset).toISOString()
  db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE cluster_event(seq INTEGER PRIMARY KEY, group_id TEXT, value TEXT)')
  const kv = new Map<string, unknown>()
  const ids = { plan_id: 'plan', envelope_id: 'scope', grant_id: 'grant' }
  const group = { id: 'group', ...ids, ticket_ids: ['ticket'] }
  const grant = { task_group_id: group.id, plan_hash: 'hash', envelope_hash: 'scope-hash', revoked_at: undefined as string | undefined }
  const configuration = { agent: { id: 'editor', runtime: 'codex_app_server' } }
  const envelope = { id: ids.envelope_id, task_group_id: group.id, plan_hash: grant.plan_hash, hash: grant.envelope_hash,
    bindings: [{ step_id: 'step', configuration }] } as ExecutionEnvelope
  const store = { db, get: (k: string) => kv.get(k), cluster: {
    grants: { get: () => grant }, groups: { get: () => group }, plans: { get: () => ({ hash: grant.plan_hash }) },
  } } as unknown as Store
  const native = { runtime: 'codex_app_server', configuration_hash: digest(configuration), execution: { ...ids, visibility: 'scope' } }
  const diagnostic = { code: 'hash_mismatch', phase: 'handoff', partial: false }
  const original = { thread_id: 'thread', process_instance: 'process' }
  const ticket = { id: 'ticket', cluster: { taskGroupId: group.id, stepId: 'step', planHash: grant.plan_hash },
    assignments: [
      { id: 'first', startedAt: at(-10000), state: 'ended', endedReason: 'retried', report: { state: 'blocked' },
        input_snapshot: 'original', input_artifact_ids: ['file'],
        native: { ...native, state: 'stopped', thread_id: 'thread', turn_id: 'turn', session_action: 'new' } },
      { id: 'second', startedAt: at(10000), state: 'running', report: { state: 'blocked' }, resumeThreadId: 'thread',
        native: { ...native, state: 'interrupted', diagnostic, resumption: 'unconfirmed' } },
    ] } as unknown as Ticket
  const failed = { error_class: 'unknown', tool_records_complete: false, side_effects: 'external_or_unknown',
    audit: { readonly: 0, local: 0, unknown: 0, pending: 0, verified_files: 0 } }
  const accepted = { ...failed, submission: 'accepted', audit: { ...failed.audit, local: 3, unknown: 4, pending: 1 } }
  kv.set('native-recovery:first', accepted)
  kv.set('native-recovery:second', failed)
  let tick = -8000
  function add(type: string, assignment_id?: string, data = {}) {
    db.prepare("INSERT INTO cluster_event(group_id,value) VALUES ('group',?)").run(JSON.stringify({
      task_group_id: 'group', type, at: at(tick++), data: assignment_id ? { ticket_id: 'ticket', assignment_id, ...data } : data,
    }))
  }
  for (const type of ['file.write_acquired', 'collaboration.command', 'native.session.permissions']) add(type, 'first')
  add('collaboration.started', 'first', { thread_id: 'thread', agent_id: 'editor', attempt: 1, host_receipt: true })
  add('native.session.started', 'first', { ...original, session_action: 'new' })
  add('native.session.turn', 'first', { ...original, turn_id: 'turn' })
  add('native.item/started', 'first', { threadId: 'thread', turnId: 'turn', item: { type: 'commandExecution', id: 'cmd' } })
  if (edit) {
    tick = -1000
    for (const who of edit.peer ? ['first', 'peer'] : ['first']) {
      const origin = who === 'first' ? { threadId: 'thread', turnId: 'turn', step_id: 'step' } :
        { threadId: 'other-thread', turnId: 'other-turn', step_id: 'other-step', ticket_id: 'other-ticket' }
      const item = { id: 'update-' + who, type: 'fileChange', changes: [{ path: edit.path, kind: { type: 'update' } }] }
      add('native.item/started', who, { ...origin, item: { ...item, status: 'inProgress' } })
      tick += 1200
      add('native.item/completed', who, { ...origin, item: { ...item, status: 'completed' } })
    }
  }
  tick = 5000
  add('execution.paused')
  add('native.session.released', 'first', { ...original, runtime: native.runtime, exit_confirmed: true })
  add('native.recovery', 'first', accepted)
  add('execution.diagnostic', 'first', { phase: 'runtime', code: 'runtime_failed' })
  tick = 9999
  add('execution.resuming')
  add('file.write_acquired', 'second')
  add('native.recovery', 'second', failed)
  add('execution.diagnostic', 'second', diagnostic)
  add('collaboration.reply', 'second', { host_receipt: true, state: 'blocked', attempt: 2, agent_id: 'editor', resumption: 'unconfirmed' })
  add('collaboration.progress', 'second', { role: 'orchestrator' })
  add('orchestrator.message', 'second', { thread_id: 'master' })
  return { kv, grant, ticket, add, accepted, failed, envelope, store, at, inspect: () => legacyHandoff(store, ticket, envelope) }
}

it('binds the reviewed handoff to the stopped thread and never rewrites either recovery audit', () => {
  const h = fixture()
  db.exec('PRAGMA query_only=ON')
  const original = JSON.stringify([...h.kv])
  const proof = h.inspect()
  expect(proof).toMatchObject({ thread: 'thread', source_id: 'first', evidence: expect.stringMatching(/^sha256:/) })
  Object.assign(h.ticket.assignments[1]!, { state: 'ended', endedReason: 'retried' })
  expect(h.inspect()).toEqual(proof)
  expect(JSON.stringify([...h.kv])).toBe(original)
  expect(h.accepted.audit.pending).toBe(1)
})

it.each(['wrong-process', 'no-exit', 'no-pause', 'no-resume', 'no-reply', 'no-write', 'late-result', 'after-start',
  'changed-thread', 'submitted', 'late-activity', 'pending-peer', 'approval', 'changed-grant', 'wrong-runtime',
  'wrong-diagnosis', 'duplicate', 'wrong-version', 'missing-recovery', 'stale-attempt', 'new-host'] as const)(
  'refuses ambiguous history (%s)', mode => {
    const h = fixture()
    const second = h.ticket.assignments[1]!
    const remove = (type: string) => db.prepare("DELETE FROM cluster_event WHERE value ->> '$.type'=?").run(type)
    switch (mode) {
      case 'wrong-process':
        db.exec("UPDATE cluster_event SET value=json_set(value,'$.data.process_instance','other') WHERE value ->> '$.type'='native.session.released'")
        break
      case 'no-exit': remove('native.session.released'); break
      case 'no-pause': remove('execution.paused'); break
      case 'no-resume': remove('execution.resuming'); break
      case 'no-reply': remove('collaboration.reply'); break
      case 'no-write': remove('file.write_acquired'); break
      case 'late-result': h.add('native.item/completed', 'first', { threadId: 'thread', turnId: 'turn' }); break
      case 'after-start': h.add('native.session.started', 'second'); break
      case 'changed-thread': second.resumeThreadId = 'unrelated'; break
      case 'submitted': h.kv.set('native-recovery:second', { ...h.failed, submission: 'sending' }); break
      case 'late-activity': second.native!.last_activity = 'late'; break
      case 'pending-peer': h.kv.set('native-peer-pending:first', { thread: 'thread' }); break
      case 'approval': Object.assign(h.ticket.assignments[0]!.native!, { requests: [{ state: 'pending' }] }); break
      case 'changed-grant': h.grant.revoked_at = 'later'; break
      case 'wrong-runtime': second.native!.runtime = 'antigravity_cli'; break
      case 'wrong-diagnosis': second.native!.diagnostic!.code = 'runtime_failed'; break
      case 'duplicate': h.add('native.recovery', 'second', h.failed); break
      case 'wrong-version': second.input_snapshot = 'other'; break
      case 'missing-recovery': h.kv.delete('native-recovery:first'); break
      case 'stale-attempt': h.ticket.assignments.push({ ...second, id: 'other' }); break
      case 'new-host': db.exec("UPDATE cluster_event SET value=json_set(value,'$.version_impact','execution') WHERE value ->> '$.type'='execution.paused'"); break
    }
    expect(h.inspect()).toBeUndefined()
  })

it.each(['review', 'no-start', 'other-editor', 'panel-only', 'missing-input', 'wrong-pair', 'late-refresh',
  'unchanged-sibling', 'wrong-sibling-object', 'missing-sibling-object', 'changed-sibling', 'all-unchanged'] as const)(
  'requires the assigned editor’s paired receipt for review of the actual legacy working file (%s)', mode => {
    const base = resolve('.cache')
    mkdirSync(base, { recursive: true })
    const directory = mkdtempSync(join(base, 'legacy-editor-'))
    const path = 'regression.txt', full = join(directory, path)
    const sibling = 'other.txt', siblingFull = join(directory, sibling)
    writeFileSync(full, 'baseline')
    try {
      const original = fingerprint(full), object_id = fileObjectId(full)
      if (mode !== 'all-unchanged') writeFileSync(full, 'baseline plus another assertion')
      const current = fingerprint(full)
      const h = fixture({ path: full, peer: mode === 'other-editor' })
      h.envelope.working_directory = directory
      h.envelope.tools = ['native']
      const step: PlanStep = { id: 'step', role: 'executor', title: '修复', acceptance: '补测', depends_on: ['baseline'],
        input_files: [{ path, from_step: 'baseline' }], output_files: [path], write_paths: [path] }
      const file: DeliveryArtifact = { id: 'file', name: path, path, revision: 1, ...original, media_type: 'text/plain',
        ticket_id: 'red', assignment_id: 'red-original', agent_id: 'editor', plan_hash: h.envelope.plan_hash, created_at: h.at(-20000),
        file: { root_id: fileRootId(directory, 'project'), relative_path: path, state: 'dirty', error_code: 'hash_mismatch',
          observed_sha256: current.sha256, object_id, invalidated_at: h.at(mode === 'late-refresh' ? 20000 : 100) } }
      const inputs = [file]
      if (mode.includes('sibling') || mode === 'all-unchanged') {
        writeFileSync(siblingFull, 'other baseline')
        step.input_files!.push({ path: sibling, from_step: 'baseline' })
        step.output_files!.push(sibling)
        step.write_paths!.push(sibling)
        h.ticket.assignments[0]!.input_artifact_ids!.push('sibling')
        const second: DeliveryArtifact = { ...file, id: 'sibling', path: sibling, name: sibling, ...fingerprint(siblingFull),
          file: { root_id: file.file!.root_id, relative_path: sibling, state: 'ready', object_id: fileObjectId(siblingFull) } }
        inputs.push(second)
        if (mode === 'wrong-sibling-object') second.file!.object_id = object_id
        if (mode === 'missing-sibling-object') delete second.file!.object_id
        if (mode === 'changed-sibling') writeFileSync(siblingFull, 'other changes!')
        if (mode === 'all-unchanged')
          file.file = { root_id: file.file!.root_id, relative_path: path, state: 'ready', object_id }
      }
      if (mode === 'no-start' || mode === 'panel-only')
        db.prepare("DELETE FROM cluster_event WHERE value ->> '$.data.item.type'='fileChange' AND (? OR value ->> '$.type'='native.item/started')")
          .run(Number(mode === 'panel-only'))
      if (mode === 'missing-input') delete h.ticket.assignments[0]!.input_artifact_ids
      if (mode === 'wrong-pair')
        db.exec("UPDATE cluster_event SET value=json_set(value,'$.data.item.id','other') WHERE value ->> '$.type'='native.item/completed'")
      db.exec('PRAGMA query_only=ON')
      const originalEvidence = JSON.stringify([h.ticket, [...h.kv], inputs])
      const review = (manual: boolean) => reviewContinuation(h.store, h.ticket, h.envelope, step, inputs,
        id => h.kv.get('native-recovery:' + id) as NativeRecovery | undefined, manual)
      expect(() => review(false)).toThrow(expect.objectContaining({ code: 'working_version_conflict' }))
      if (mode === 'review' || mode === 'unchanged-sibling') {
        const result = review(true)
        expect(result.review).toMatchObject({ legacy: true, thread: 'thread', source_id: 'first', pending: 1, unknown: 4,
          files: [{ path, sha256: current.sha256, original_sha256: original.sha256 }] })
        expect(result.working.get('file')).toMatchObject({ ...current, path, object_id, source_id: 'first' })
        expect([...result.working.keys()]).toEqual(['file'])
        expect(review(true).review.token).toBe(result.review.token)
      } else expect(() => review(true)).toThrow(expect.objectContaining({ code: 'working_version_conflict' }))
      expect(JSON.stringify([h.ticket, [...h.kv], inputs])).toBe(originalEvidence)
      if (mode === 'review') {
        // A reviewed load may be blocked again by a lock before the adapter starts.
        const first = review(true).review
        const load = h.ticket.assignments[1]!
        const next = { ...load, id: 'third', resumeReviewToken: first.token,
          native: { ...load.native!, diagnostic: { ...load.native!.diagnostic!, code: 'file_locked' } } }
        Object.assign(load, { state: 'ended', endedReason: 'retried' })
        h.ticket.assignments.push(next)
        const proof = { ...h.failed, submission: 'not_sent', tool_records_complete: true, side_effects: 'none' }
        h.kv.set('native-recovery:third', proof)
        const again = review(true).review
        expect(again.token).not.toBe(first.token)
        expect(again.files).toEqual(first.files)
        expect(() => review(false)).toThrow()
        h.kv.set('native-recovery:third', { ...proof, submission: 'sending' })
        expect(() => review(true)).toThrow()
        h.kv.set('native-recovery:third', proof)
        next.native.late_receipt = { thread_id: 'thread', turn_id: 'late', at: h.at(30000) }
        expect(() => review(true)).toThrow()
      }
      expect(readFileSync(full, 'utf8')).toBe(mode === 'all-unchanged' ? 'baseline' : 'baseline plus another assertion')
    } finally {
      if (existsSync(siblingFull)) unlinkSync(siblingFull)
      unlinkSync(full)
      rmdirSync(directory)
    }
  })
