import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { Store } from '../src/app/store.ts'
import type { DeliveryArtifact } from '../src/cluster/delivery-model.ts'
import type { PlanStep, TaskGroupDetail } from '../src/cluster/model.ts'
import { priorWorker } from '../src/cluster/worker-continuation.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const paths = ['package.txt', 'manifest.txt']
const from = (from_step: string) => paths.map(path => ({ from_step, path }))
const build: PlanStep = { id: 'build', title: '制作', role: 'executor', acceptance: '生成包和清单',
  depends_on: [], input_files: [], output_files: paths, write_paths: paths }
const verify: PlanStep = { id: 'verify', title: '独立验收', role: 'verifier', acceptance: '检查包和清单',
  depends_on: ['build'], input_files: from('build'), output_files: [], write_paths: [] }

/** Hide new metadata and selectively remove proof from the in-memory view only. */
function legacySource(store: Store, detail: TaskGroupDetail, missing?: string, damaged?: string) {
  const plan = detail.plan!, review = plan.steps.find(s => s.id === 'verify')!
  const legacy = store.cluster.deliveries.get(detail.task.id)!
  for (const file of legacy.artifacts) delete file.revised_from
  const projection = Object.assign(Object.create(store) as Store, {
    cluster: { ...store.cluster, deliveries: { ...store.cluster.deliveries, get: () => legacy } },
    tickets: { ...store.tickets, get: (key: string) => {
      const ticket = store.tickets.get(key)
      if (ticket && ticket.id === damaged) ticket.assignments[0]!.input_snapshot = 'damaged'
      return ticket
    } },
    memory: { ...store.memory, entries: { ...store.memory.entries, find: (group: string, key: string) => {
      const row = store.memory.entries.find?.(group, key)
      return row?.ticket_id === missing && row?.kind === 'file.handoff' ? undefined : row
    } } },
  })
  return priorWorker(projection, detail.task, plan, detail.envelope!, review, plan)?.attempt.id
}

it.each(['recheck', 'missing resolution', 'reuse old pass', 'stale digest', 'replayed result'] as const)(
  'resumes the verifier after another member edits both files and requires V2 evidence (%s)', async mode => {
    let oldPass = '', oldHash = '', oldTurn = ''
    let failures: unknown
    const handoffs: unknown[] = []
    const reads: string[][] = []
    const h = deliveryHost({ run: async (role, input, _schema, _signal, _config, session) => {
      const packet = JSON.parse(input)
      const replay = mode === 'replayed result' && role === 'verifier' && !!oldTurn
      const thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = replay ? oldTurn : crypto.randomUUID()
      session!.event('session.started', { thread_id })
      // A result without a turn notification must still be checked before saving a session receipt.
      if (!replay) session!.event('session.turn', { thread_id, turn_id })
      const output = (delivery: unknown) => ({ thread_id, turn_id, output: { state: 'ready', summary: '完成本轮检查', delivery } })
      const pathOf = (name: string) => join(session!.directory, name)
      if (packet.work_item.id !== 'build') {
        handoffs.push(packet.file_handoff)
        reads.push(paths.map(path => readFileSync(pathOf(path), 'utf8')))
      }
      if (role !== 'verifier') {
        for (const path of paths) writeFileSync(pathOf(path), packet.work_item.id + '-' + path)
        return output({ files: paths.map(path => ({ name: path, path })), checks: [] })
      }
      const second = !!oldPass
      if (second) failures = packet.verification_evidence?.prior_failures?.checks
      const files: DeliveryArtifact[] = packet.delivery_candidates
      const checks = files.map(file => ({ artifact_id: file.id,
        sha256: second && mode === 'stale digest' && file.path === paths[1] ? oldHash : file.sha256,
        status: !second && file.path === paths[0] ? 'failed' : 'passed', method: '读取交接版本',
        evidence: readFileSync(pathOf(file.path!), 'utf8'),
        ...(second && mode !== 'missing resolution' && { resolution: '实测已修订的包及清单' }) }))
      if (second && mode === 'reuse old pass') return output({ files: [], checks: checks.slice(0, 1), retained_check_ids: [oldPass] })
      return output({ files: [], checks })
    } })
    try {
      const { id: originalAgent, version: _, ...profile } = h.settings.agents().find(a => a.role === 'executor')!
      const editor = h.settings.saveAgent(undefined, { ...profile, name: '修订成员' }, deliveryIdentity())
      const initial = h.prepare([{ ...build, agent_id: originalAgent }, verify]), id = initial.task.id
      const read = () => h.engine.taskGroup(id, 'local-owner')
      h.effects.start()
      await h.effects.idle()
      const before = read(), first = before.delivery!
      expect(first.checks.map(c => c.status), before.task.blocker).toEqual(['failed', 'passed'])
      oldPass = first.checks[1]!.id
      oldHash = first.checks[1]!.sha256
      const [buildId, verifyId] = initial.task.ticket_ids
      const original = h.store.tickets.get(verifyId!)!
      const sessionPrefix = 'cluster-runtime-session:' + id + ':worker:'
      const previousKeys = h.store.keys(sessionPrefix)
      oldTurn = original.assignments[0]!.native!.turn_id!
      const pending = h.engine.saveTaskPlan(id, { expected_version: before.task.version,
        revision_request: { base_hash: before.plan!.hash, reason: '其他成员修复后交原验收员复验', links: [],
          actions: [{ step_id: 'build', action: 'keep' }, { step_id: 'verify', action: 'reverify', session: 'prefer_resume' }] },
        steps: [{ ...build, id: 'edit', title: '修订', agent_id: editor.id, depends_on: ['build'], input_files: from('build') },
          { ...verify, depends_on: ['build', 'edit'], input_files: from('edit'), acceptance: '检查修复及新版清单' }] }, deliveryIdentity())
      expect(pending.pending_plan!.changes!.actions!.find(a => a.step_id === 'verify')?.reason)
        .toContain('待上游登记修订版本')
      const active = h.engine.approveTaskStage(id, { expected_version: pending.task.version, stage: 'plan', decision: 'approve',
        target_hash: pending.pending_plan!.hash, execution_hash: pending.pending_envelope!.hash }, deliveryIdentity())
      await h.effects.idle()
      const after = read(), state = after.delivery!
      expect(active.task.ticket_ids).toContain(buildId)
      expect(h.store.tickets.get(verifyId!)).toEqual(original)
      const edited = state.artifacts.filter(f => f.agent_id === editor.id)
      expect(edited, after.task.blocker).toHaveLength(2)
      for (const file of edited) {
        const previous = first.artifacts.find(f => f.path === file.path)!
        expect(file).toMatchObject({ revision: 2, revised_from: previous.id,
          sha256: createHash('sha256').update('edit-' + file.path).digest('hex') })
        expect(file.sha256).not.toBe(previous.sha256)
      }
      const both = (files: DeliveryArtifact[]) => files.map(f =>
        expect.objectContaining({ artifact_id: f.id, sha256: f.sha256, revision: f.revision }))
      expect(handoffs, after.task.blocker).toEqual([both(first.artifacts), both(first.artifacts), both(edited)])
      expect(reads).toEqual(['build', 'build', 'edit'].map(prefix => paths.map(path => prefix + '-' + path)))
      expect(state.checks.slice(0, 2)).toEqual(first.checks)
      expect(state.receipts?.[0]).toEqual(first.receipts![0])
      const revised = h.store.tickets.get(after.work_items.find(w => w.step_id === 'verify')!.id)!
      const current = revised.assignments[0]!, prior = original.assignments[0]!
      expect(current.resumeSourceId).toBe(prior.id)
      expect(current.resumeThreadId).toBe(prior.native!.thread_id)
      if (mode === 'replayed result') {
        expect(after.task.stage).toBe('waiting_input')
        expect(state.receipts).toEqual(first.receipts)
        expect(state.checks).toEqual(first.checks)
        expect(current.native?.resumption).toBe('unconfirmed')
        const readSession = (key: string) => h.store.get<{ thread_id: string; assignment_id: string; completed: boolean }>(key)
        expect(previousKeys.map(readSession).some(r => r?.assignment_id === prior.id && r.completed)).toBe(true)
        const newSessions = h.store.keys(sessionPrefix).filter(key => !previousKeys.includes(key)).map(readSession)
        expect(newSessions.some(r => r?.completed && (r.assignment_id === current.id || r.thread_id === current.resumeThreadId))).toBe(false)
        return
      }
      if (mode === 'reuse old pass' || mode === 'stale digest') {
        expect(current.native?.diagnostic?.code).toBe(mode === 'reuse old pass' ? 'verification_scope' : 'verification_version_conflict')
        expect(state.manifest).toBeUndefined()
        expect(state.checks).toEqual(first.checks)
        expect(after.task.stage).not.toBe('completed')
        return
      }
      expect(current.native).toMatchObject({ state: 'completed', resumption: 'confirmed', thread_id: prior.native!.thread_id })
      expect(current.native!.turn_id).toBeTruthy()
      expect(current.native!.turn_id).not.toBe(prior.native!.turn_id)
      const receipt = state.receipts![1]!
      expect(receipt).toMatchObject({ ticket_id: revised.id, assignment_id: current.id,
        agent_id: first.receipts![0]!.agent_id, inputs: both(edited) })
      expect(edited.every(file => file.agent_id !== receipt.agent_id)).toBe(true)
      if (mode === 'recheck') {
        expect(legacySource(h.store, after)).toBe(prior.id)
        for (const ticket of [original.id, edited[0]!.ticket_id]) {
          expect(legacySource(h.store, after, ticket), 'Missing handoff for ' + ticket).toBeUndefined()
          expect(legacySource(h.store, after, undefined, ticket), 'Invalid input snapshot for ' + ticket).toBeUndefined()
        }
      }
      expect(failures).toEqual([expect.objectContaining({ id: first.checks[0]!.id, status: 'failed' })])
      if (mode === 'missing resolution') {
        expect(state.manifest).toBeUndefined()
        expect(state.stages![0]!.conclusion).toBe('failed')
        expect(state.stages![0]!.unresolved_failure_ids).toContain(first.checks[0]!.id)
        expect(state.checks[2]!.resolves).toBeUndefined()
        return
      }
      expect(state.checks[2]!.resolves).toContain(first.checks[0]!.id)
      const final = decideDelivery(h, id)
      expect(final.task.stage, final.task.blocker).toBe('completed')
      expect(final.delivery!.manifest!.check_ids.sort()).toEqual(state.checks.slice(2).map(c => c.id).sort())
    } finally { await h.close() }
  }, 15000)
