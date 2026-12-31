import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import type { DeliveryArtifact } from '../src/cluster/delivery-model.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import { workspaceSha } from '../src/cluster/workspace-files.ts'
import { getIntegration, integrationHead, publicationCurrent } from '../src/cluster/workspace-integration.ts'
import { recoverIntegrations } from '../src/cluster/workspace-publish.ts'
import { listWorkspaces, recoverWorkspaces } from '../src/cluster/workspace-store.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const survey: PlanStep = { id: 'survey', role: 'researcher', title: '制作说明', acceptance: '记录批号与余量',
  depends_on: [], write_paths: [] }
const exportId: PlanStep = { id: 'file', role: 'executor', title: '导出编号', acceptance: '从原始记录导出编号',
  depends_on: [], write_paths: ['id.txt'], output_files: ['id.txt'] }
const review: PlanStep = { id: 'review', role: 'verifier', title: '独立审阅', acceptance: '核对说明与编号',
  depends_on: ['survey', 'file'], input_files: [{ from_step: 'file', path: 'id.txt' }] }

function identity(path: string) {
  const { dev, ino, mtimeNs } = statSync(path, { bigint: true })
  return { dev, ino, mtimeNs, text: readFileSync(path, 'utf8') }
}

type Input = DeliveryArtifact & { report_text?: string }
function setup(onRevisedReport: () => void) {
  const reviews: { root: string; thread: string; file: Input; report: Input; references?: Input[] }[] = []
  let writes = 0, reports = 0
  const h = deliveryHost({ async run(role, raw, _schema, _signal, _config, session) {
    const thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID()
    const root = session!.directory
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    session!.submission?.('accepted')
    const read = (path: string) => {
      const tool = { name: 'read_file', call_id: crypto.randomUUID(), thread_id, turn_id }
      session!.event('native.tool', { ...tool, status: 'started' })
      const text = readFileSync(join(root, path), 'utf8')
      session!.event('native.tool', { ...tool, status: 'completed' })
      return text
    }
    const [batch, count] = read('source.txt').split('\n') as [string, string]
    if (role === 'researcher') {
      if (++reports === 2) onRevisedReport()
      return { thread_id, turn_id, output: { state: 'ready',
        summary: '批号 ' + batch + ' 余量 ' + count + ' 第' + reports + '版' } }
    }
    if (role === 'executor') {
      writes++
      writeFileSync(join(root, 'id.txt'), batch)
      return { thread_id, turn_id, output: { state: 'ready', summary: '已导出编号',
        delivery: { files: [{ path: 'id.txt', name: '编号' }], checks: [] } } }
    }
    const ctx = JSON.parse(raw), inputs: Input[] = ctx.delivery_candidates
    const report = inputs.find(f => !f.path)!, file = inputs.find(f => f.path === 'id.txt')!
    reviews.push({ root, thread: thread_id, file, report, references: ctx.reference_artifacts })
    expect(inputs).toHaveLength(2)
    const actual = read('id.txt')
    expect(actual).toBe(batch)
    expect(file.sha256).toBe(workspaceSha(actual))
    expect(report.report_text).toBe('批号 ' + batch + ' 余量 ' + count + ' 第' + reports + '版')
    expect(report.sha256).toBe(workspaceSha(report.report_text!))
    const checks = inputs.map(f => ({ artifact_id: f.id, sha256: f.sha256, status: 'passed',
      method: '逐项对照原始记录', evidence: f.path ? actual : report.report_text }))
    return { thread_id, turn_id, output: { state: 'ready', summary: '说明与编号一致', delivery: { files: [], checks } } }
  } }, undefined, true)
  const original = join(h.directory, 'id.txt')
  writeFileSync(join(h.directory, 'source.txt'), 'sample-17\n0')
  writeFileSync(original, 'before')
  initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', ['source.txt', 'id.txt'])
  return { h, original, reviews, writes: () => writes }
}

it.each(['delivered', 'retained', 'reopen', 'reference', 'intermediate', 'changed', 'replaced', 'late-change', 'late-replace'] as const)(
  'R2-A binds the inherited file and revised report to the new approved review (%s)', async mode => {
    const late = mode === 'late-change' || mode === 'late-replace'
    let external: ReturnType<typeof identity> | undefined
    const { h, original, reviews, writes } = setup(() => { if (late) changeOriginal() })
    function changeOriginal() {
      if (mode === 'changed' || mode === 'late-change') writeFileSync(original, 'owner edit')
      else {
        const other = join(dirname(h.filename), 'other.txt')
        writeFileSync(other, 'sample-17')
        renameSync(other, original)
      }
      external = identity(original)
    }
    try {
      const { task, plan } = h.prepare([survey, exportId, review])
      const read = () => h.engine.taskGroup(task.id, task.owner)
      const head = () => integrationHead(h.store, task.id)!
      h.effects.start()
      await h.effects.idle()
      const first = head(), initial = identity(original)
      expect(first.state, read().task.blocker).toBe('published')
      expect(initial.text).toBe('sample-17')
      expect(reviews).toHaveLength(1)
      const old = reviews[0]!, receipt = read().delivery!.receipts![0]!
      if (mode !== 'retained') {
        expect(decideDelivery(h, task.id).task.stage).toBe('completed')
        await h.effects.idle()
      }
      expect(existsSync(first.directory)).toBe(mode === 'retained')
      expect(listWorkspaces(h.store).every(w => w.state === (mode === 'retained' ? 'delivered' : 'recycled'))).toBe(true)
      if (mode === 'reopen') {
        await h.reopen()
        recoverWorkspaces(h.store)
        recoverIntegrations(h.store)
        h.dispatcher.recover()
        h.effects.start()
      }
      const pending = h.engine.saveTaskPlan(task.id, { expected_version: read().task.version,
        revision_request: { base_hash: plan!.hash, reason: '只改说明，编号沿用第一版', links: [] },
        steps: [{ ...survey, acceptance: '补充第二版说明' }, exportId, { ...review, acceptance: '核对第二版说明和原编号',
          ...(mode === 'reference' && { reference_artifact_ids: [old.report.id] }) }] }, deliveryIdentity())
      expect(pending.pending_plan!.inherited_tickets).toEqual({ file: old.file.ticket_id })
      const approve = () => h.engine.approveTaskStage(task.id, { stage: 'plan', decision: 'approve',
        expected_version: pending.task.version, target_hash: pending.pending_plan!.hash,
        execution_hash: pending.pending_envelope!.hash }, deliveryIdentity())

      if (mode === 'changed' || mode === 'replaced' || late) {
        if (late) approve()
        else {
          changeOriginal()
          expect(approve).toThrowError(expect.objectContaining({ code: 'target_conflict' }))
        }
        await h.effects.idle()
        expect(external).toBeDefined()
        if (mode === 'replaced' || mode === 'late-replace') expect(external!.ino).not.toBe(initial.ino)
        else expect(external!.text).toBe('owner edit')
        expect(reviews).toHaveLength(1)
        expect(writes()).toBe(1)
        expect(() => decideDelivery(h, task.id)).toThrow()
        expect(identity(original)).toEqual(external)
        return
      }

      let approved = approve()
      if (mode === 'intermediate') {
        const revision = h.engine.saveTaskPlan(task.id, { expected_version: approved.task.version,
          revision_request: { base_hash: approved.plan!.hash, reason: '验收启动前再次修订说明', links: [] },
          steps: [{ ...survey, acceptance: '增加说明' }, exportId, { ...review, acceptance: '核对最新版说明和原编号' }] },
        deliveryIdentity())
        expect(revision.pending_plan!.inherited_publication?.id).toBe(first.id)
        expect(revision.pending_plan!.inherited_publication).toEqual(approved.plan!.inherited_publication)
        approved = h.engine.approveTaskStage(task.id, { stage: 'plan', decision: 'approve',
          expected_version: revision.task.version, target_hash: revision.pending_plan!.hash,
          execution_hash: revision.pending_envelope!.hash }, deliveryIdentity())
        expect(approved.plan!.revision).toBe(3)
      }
      await h.effects.idle()
      expect(reviews, read().task.blocker).toHaveLength(2)
      const next = reviews[1]!, current = head()
      expect(approved.task.grant_id).not.toBe(first.grantId)
      expect(current.id).not.toBe(first.id)
      expect(current).toMatchObject({ grantId: approved.task.grant_id, planHash: approved.plan!.hash,
        authorization: approved.envelope!.hash, state: 'published' })
      expect(publicationCurrent(h.store, current)).toBe(true)
      expect(getIntegration(h.store, first.id).proofs).toEqual(first.proofs)
      expect(next.root).not.toBe(old.root)
      expect(next.root).not.toBe(h.directory)
      expect(next.thread).not.toBe(old.thread)
      expect(next.file).toMatchObject({ id: old.file.id, ticket_id: old.file.ticket_id, sha256: old.file.sha256 })
      expect(next.report.revision).toBe(2)
      expect(next.report.id).not.toBe(old.report.id)
      expect(next.report.sha256).not.toBe(old.report.sha256)
      expect(read().delivery?.manifest).toBeUndefined()
      expect(identity(original)).toEqual(initial)
      if (mode === 'reference') {
        expect(next.references).toMatchObject([{ id: old.report.id, report_text: old.report.report_text }])
        h.engine.dispatchVerification(task.id, { expected_version: read().task.version, step_id: review.id }, deliveryIdentity())
        await h.effects.idle()
        expect(reviews, read().task.blocker).toHaveLength(3)
        expect(reviews[2]).toMatchObject({ root: next.root, thread: next.thread, references: next.references,
          file: { id: next.file.id }, report: { id: next.report.id } })
      }
      const done = decideDelivery(h, task.id)
      expect(done.task.stage).toBe('completed')
      const manifest = done.delivery!.manifest!
      expect(manifest.artifact_ids.toSorted()).toEqual([next.file.id, next.report.id].sort())
      expect(manifest.receipt_ids).not.toContain(receipt.id)
      expect(manifest.receipt_ids).toContain(done.delivery!.receipts!.at(-1)!.id)
      if (mode === 'delivered') {
        await h.effects.idle()
        const third = h.engine.saveTaskPlan(task.id, { expected_version: read().task.version,
          revision_request: { base_hash: done.plan!.hash, reason: '第三版说明仍沿用同一编号', links: [] },
          steps: [{ ...survey, acceptance: '补充第三版说明' }, exportId, { ...review, acceptance: '核对第三版与原编号' }] },
        deliveryIdentity())
        expect(third.pending_plan!.inherited_tickets).toEqual({ file: old.file.ticket_id })
        const v3 = h.engine.approveTaskStage(task.id, { stage: 'plan', decision: 'approve',
          expected_version: third.task.version, target_hash: third.pending_plan!.hash,
          execution_hash: third.pending_envelope!.hash }, deliveryIdentity())
        await h.effects.idle()
        expect(reviews, read().task.blocker).toHaveLength(3)
        expect(reviews[2]!.report.revision).toBe(3)
        expect(reviews[2]!.file.id).toBe(old.file.id)
        expect(head()).toMatchObject({ grantId: v3.task.grant_id, state: 'published' })
        const final = decideDelivery(h, task.id)
        expect(final.task.stage).toBe('completed')
        expect(final.delivery!.manifest!.artifact_ids.toSorted()).toEqual([old.file.id, reviews[2]!.report.id].sort())
      }
      expect(writes()).toBe(1)
      expect(identity(original)).toEqual(initial)
    } finally { await h.close() }
  }, 240_000)
