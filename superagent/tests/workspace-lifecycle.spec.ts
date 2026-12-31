/** One real queue, SQLite store and set of private trees, with controlled worker replies. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { hasUnresolvedResources } from '../src/app/resource-schema.ts'
import { fileObjectId } from '../src/cluster/file-storage.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import { resourcesFor } from '../src/cluster/resource-coordinator.ts'
import { NativeExitUnconfirmed } from '../src/cluster/runtime-pool.ts'
import { workspaceSha } from '../src/cluster/workspace-files.ts'
import { integrationHead, publicationCurrent } from '../src/cluster/workspace-integration.ts'
import { recoverIntegrations } from '../src/cluster/workspace-publish.ts'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'
import { listWorkspaces, loadWorkspace, recycleWorkspace } from '../src/cluster/workspace-store.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const owner = 'local-owner', file = 'unit.txt', unit = '0 kg'
type Host = ReturnType<typeof deliveryHost>
const steps = (path: string, surveys = 0): PlanStep[] => {
  const readers = Array.from({ length: surveys }, (_, n) => ({ id: 'survey' + n, role: 'researcher',
    title: '调研 ' + n, acceptance: '提交文字报告', depends_on: [], write_paths: [] }))
  return [...readers,
    { id: 'author', role: 'executor', title: '记录测量值', acceptance: '生成文件',
      write_paths: [path], output_files: [path], depends_on: readers.map(r => r.id) },
    { id: 'check', role: 'verifier', title: '独立核对', acceptance: '实测文件内容及版本',
      write_paths: [], depends_on: ['author'] }]
}

function fixture(privateReport?: { path: string; content: string }) {
  const reviews: { thread: string; turn: string; resumed?: string; directory: string; scratch: string;
    ticket: string; assignment: string }[] = []
  let path = file, value = unit, reports = 0, writers = 0
  const h = deliveryHost({ async run(role, raw, _schema, _signal, _config, session) {
    const directory = session!.directory, thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    session!.submission?.('accepted')
    const reply = (summary: string, delivery?: unknown) => ({ thread_id, turn_id,
      output: { state: 'ready', summary, ...(delivery !== undefined && { delivery }) } })
    if (role === 'researcher') return reply('文字调研 ' + ++reports)
    if (role === 'executor') {
      writers++
      writeFileSync(join(directory, path), value)
      return reply(value, { files: [{ path, name: path }], checks: [] })
    }
    const input = JSON.parse(raw), f = input.delivery_candidates.find((item: { path?: string }) => item.path === path)
    const tool = { name: 'read_file', call_id: crypto.randomUUID(), thread_id, turn_id }
    session!.event('native.tool', { ...tool, status: 'started' })
    const actual = readFileSync(join(directory, path), 'utf8')
    session!.event('native.tool', { ...tool, status: 'completed' })
    expect(actual).toBe(value)
    expect(f.sha256).toBe(workspaceSha(actual))
    const scratch = join(directory, input.verify_scratch_dir)
    writeFileSync(join(scratch, 'measurement.txt'), actual, { flag: 'wx' })
    if (privateReport) writeFileSync(join(directory, privateReport.path), privateReport.content, { flag: 'wx' })
    if (path !== 'other.txt') reviews.push({ thread: thread_id, turn: turn_id, resumed: session!.resumed_thread,
      directory, scratch, ticket: input.worker_authorization.ticket_id, assignment: input.worker_authorization.assignment_id })
    const summary = '独立实测 ' + actual + (privateReport ? '，报告见 ' + privateReport.path : '')
    return reply(summary, { files: [], checks: [{ artifact_id: f.id, sha256: f.sha256, method: '逐字核对',
      status: path === 'other.txt' ? 'failed' : 'passed', evidence: actual }] })
  } }, undefined, true)
  return { h, reviews, get reports() { return reports }, get writers() { return writers },
    output(name: string, text: string) { path = name; value = text } }
}

async function reopen(h: Host) {
  await h.reopen()
  recoverIntegrations(h.store)
  h.dispatcher.recover()
  expect(h.store.db.prepare('pragma integrity_check').get()?.integrity_check).toBe('ok')
}

it.each([7, 8, 9])('F05 keeps the pending handoff across %i unrelated reports and a queued supplement', async count => {
  const f = fixture(), { h, reviews } = f
  try {
    const { task } = h.prepare(steps(file))
    const detail = () => h.engine.taskGroup(task.id, owner)
    h.effects.start()
    await h.effects.idle()
    expect(reviews, detail().task.blocker).toHaveLength(1)
    const first = integrationHead(h.store, task.id)!, original = join(h.directory, file), object = fileObjectId(original)
    expect(first.state).toBe('published')
    const before = listWorkspaces(h.store).filter(w => w.taskId === task.id)
    expect(before).toHaveLength(3)
    f.output('other.txt', '未通过的另一个成果')
    const other = h.prepare(steps('other.txt', count)).task
    await h.effects.idle()
    expect(f.reports).toBe(count)
    expect(integrationHead(h.store, other.id)?.state).toBe('failed')
    expect(existsSync(join(h.directory, 'other.txt'))).toBe(false)
    expect(listWorkspaces(h.store).filter(w => w.taskId === other.id && w.attempt?.reportHash && w.state === 'delivered')).toHaveLength(count)
    f.output(file, unit)
    if (count === 9) await reopen(h)
    expect(publicationCurrent(h.store, first)).toBe(true)
    expect(fileObjectId(original)).toBe(object)
    expect(detail().delivery?.manifest).toBeUndefined()
    const request = { expected_version: detail().task.version, step_id: 'check', instruction: '按原交接重新测量' }
    const key = deliveryIdentity()
    const dispatch = () => h.engine.dispatchVerification(task.id, request, key)
    const accepted = dispatch()
    expect(dispatch().task.ticket_ids).toEqual(accepted.task.ticket_ids)
    if (count === 9) {
      // No launch effect can run until we start this newly opened queue.
      expect(reviews).toHaveLength(1)
      for (const w of before) expect(() => recycleWorkspace(h.store, w.id)).toThrow()
      h.effects.start()
    }
    await h.effects.idle()
    expect(reviews, detail().task.blocker).toHaveLength(2)
    const [initial, next] = [reviews[0]!, reviews[1]!]
    expect(next).toMatchObject({ thread: initial.thread, resumed: initial.thread, directory: initial.directory })
    for (const field of ['ticket', 'assignment', 'turn', 'scratch'] as const) expect(next[field]).not.toBe(initial[field])
    expect(reviews.every(r => !existsSync(r.scratch))).toBe(true)
    for (const w of before) {
      expect(loadWorkspace(h.store, w.id)).toMatchObject({ state: 'delivered', key: w.key, sealed: w.sealed, refs: [] })
      expect(fileObjectId(w.directory)).toBe(w.directoryId)
    }
    const after = integrationHead(h.store, task.id)!
    expect(after.journal).toEqual(first.journal)
    expect(after.proofs[0]).toEqual(first.proofs[0])
    expect(after.proofs.map(p => p.assignment)).toEqual(reviews.map(r => r.assignment))
    expect(detail().events.filter(e => e.type === 'verification.dispatched')).toHaveLength(1)
    expect(decideDelivery(h, task.id).task.stage).toBe('completed')
    await h.effects.idle()
    for (const w of before) {
      expect(loadWorkspace(h.store, w.id).state).toBe('recycled')
      expect(existsSync(dirname(w.directory))).toBe(false)
    }
    expect(integrationHead(h.store, task.id)!.proofs).toEqual(after.proofs)
    expect(readFileSync(original, 'utf8')).toBe(unit)
    expect(fileObjectId(original)).toBe(object)
    expect(existsSync(join(h.directory, 'other.txt'))).toBe(false)
  } finally { await h.close() }
}, 600_000)

function projectTask(h: Host, project_id: string, working_directory: string, path: string) {
  initializeFixtureGit(h.store, working_directory, project_id, owner, ['input.txt'])
  const command = deliveryIdentity
  let d = h.engine.createTaskGroup({ title: '独立项目交付', goal: '核对一个文件', project_id }, command())
  const id = d.task.id
  d = h.engine.saveTaskPlan(id, { expected_version: d.task.version, steps: steps(path) }, command())
  d = h.engine.approveTaskStage(id, { expected_version: d.task.version, stage: 'plan', target_hash: d.plan!.hash, decision: 'approve' }, command())
  d = h.engine.saveTaskEnvelope(id, { expected_version: d.task.version, runtime: 'agent_profiles', working_directory,
    workspace_mode: 'isolated', tools: ['native'], max_workers: 1, network_access: false, external_data: '仅合成测试' }, command())
  return h.engine.approveTaskStage(id, { expected_version: d.task.version, stage: 'execution',
    target_hash: d.envelope!.hash, decision: 'approve' }, command()).task
}

it('WS-R2 releases all three delivered trees across 43 projects, a return visit and a fresh project', async () => {
  const f = fixture(), { h } = f
  const history: { id: string; path: string; value: string; hash: string; object: string; ticket: string }[] = []
  try {
    h.effects.start()
    for (let n = 1; n <= 45; n++) {
      const project = 'project-' + (n === 44 ? 1 : n), directory = join(dirname(h.directory), project)
      if (n !== 44) {
        mkdirSync(directory)
        writeFileSync(join(directory, 'input.txt'), 'stable')
        h.store.cluster.projects.add({ id: project, name: project, owner, working_directory: directory, created_at: new Date().toISOString() })
      }
      const path = n === 44 ? 'second.txt' : file, value = 'edition-' + n
      f.output(path, value)
      const task = projectTask(h, project, directory, path)
      await h.effects.idle()
      const current = h.engine.taskGroup(task.id, owner)
      expect(f.writers, current.task.blocker).toBe(n)
      expect(f.reviews, current.task.blocker).toHaveLength(n)
      const work = listWorkspaces(h.store).filter(w => w.taskId === task.id)
      expect(work).toHaveLength(3)
      expect(work.every(w => w.state === 'delivered' && existsSync(w.directory))).toBe(true)
      const manifest = decideDelivery(h, task.id).delivery!.manifest!
      await h.effects.idle()
      const target = join(directory, path)
      expect(readFileSync(target, 'utf8')).toBe(value)
      expect(readFileSync(join(directory, 'input.txt'), 'utf8')).toBe('stable')
      history.push({ id: task.id, path: target, value, hash: manifest.hash, object: fileObjectId(target), ticket: task.ticket_ids[0]! })
      for (const w of work) {
        expect(loadWorkspace(h.store, w.id)).toMatchObject({ state: 'recycled', bytes: 0, refs: [] })
        expect(existsSync(dirname(w.directory))).toBe(false)
      }
      expect(resourcesFor(h.store).view(owner).filter(row => row.state !== 'released')).toHaveLength(0)
      expect(hasUnresolvedResources(h.store.db)).toBe(false)
      expect(h.store.get('schema')).toBe(16)
      if ([42, 43, 45].includes(n)) {
        await reopen(h)
        const workspaces = listWorkspaces(h.store)
        expect(workspaces.filter(w => w.state === 'recycled')).toHaveLength(n * 3)
        expect(workspaces.filter(w => w.state !== 'recycled')).toHaveLength(0)
        h.effects.start()
      }
    }
    for (const row of history) {
      const detail = h.engine.taskGroup(row.id, owner)
      expect(detail.task.stage).toBe('completed')
      expect(detail.delivery!.manifest!.hash).toBe(row.hash)
      expect(detail.delivery!.checks).toContainEqual(expect.objectContaining({ status: 'passed', sha256: workspaceSha(row.value) }))
      expect(h.store.tickets.get(row.ticket)!.assignments[0]!.report?.summary).toBe(row.value)
      expect(fileObjectId(row.path)).toBe(row.object)
      expect(readFileSync(row.path, 'utf8')).toBe(row.value)
    }
  } finally { await h.close() }
}, 3_600_000)

it('WS-R2 retains an approved private verifier report separately from the delivered file', async () => {
  const report = { path: 'review.md', content: '独立验收底稿，包含未交付的测量细节' }
  const { h, reviews } = fixture(report)
  try {
    const plan = steps(file)
    plan[1]!.write_paths = [report.path]
    const { task } = h.prepare(plan)
    h.effects.start()
    await h.effects.idle()
    const work = listWorkspaces(h.store).find(w => w.directory === reviews[0]!.directory)!
    const privateFile = join(work.directory, report.path), object = fileObjectId(privateFile)
    expect(decideDelivery(h, task.id).task.stage).toBe('completed')
    await h.effects.idle()
    await reopen(h)
    const detail = h.engine.taskGroup(task.id, owner)
    expect(detail.delivery!.artifacts.map(f => f.path)).toEqual([file])
    expect(readFileSync(join(h.directory, file), 'utf8')).toBe(unit)
    expect(existsSync(join(h.directory, report.path))).toBe(false)
    expect(loadWorkspace(h.store, work.id)).toMatchObject({ state: 'uncertain', retention: { reason: 'unpublished' } })
    expect(detail.workspace_retention).toContainEqual(expect.objectContaining({
      id: work.id, paths: [report.path], reason: expect.stringContaining('未写回') }))
    expect(() => recycleWorkspace(h.store, work.id)).toThrow()
    expect(readFileSync(privateFile, 'utf8')).toBe(report.content)
    expect(fileObjectId(privateFile)).toBe(object)
  } finally { await h.close() }
}, 180_000)

it.each(['unchanged', 'draft', 'unknown', 'pending', 'late'] as const)('WS-R2 checks exit and private changes on stop (%s)', async mode => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const h = deliveryHost({ async run(_role, _raw, _schema, signal, _config, session) {
    session!.event('session.started', { thread_id: 'local' })
    session!.event('session.turn', { thread_id: 'local', turn_id: 'one' })
    session!.submission?.('accepted')
    if (mode === 'pending') session!.event('native.tool', { name: 'read_file', call_id: 'unfinished',
      thread_id: 'local', turn_id: 'one', status: 'started' })
    if (mode === 'draft') writeFileSync(join(session!.directory, file), '未提交的手稿')
    entered.resolve()
    await release.promise
    if (mode === 'unknown') throw new NativeExitUnconfirmed()
    if (mode === 'late') return { thread_id: 'local', turn_id: 'one', output: { state: 'ready', summary: '迟到回执' } }
    signal.throwIfAborted()
    throw Error('expected stop before verification')
  } }, undefined, true)
  try {
    writeFileSync(join(h.directory, file), '原件')
    initializeFixtureGit(h.store, h.directory, 'delivery-project', owner, [file])
    const { task } = h.prepare(steps(file))
    h.effects.start()
    await Promise.race([entered.promise, h.effects.idle()])
    const work = listWorkspaces(h.store)[0]!
    expect(work.state).toBe('running')
    const current = h.engine.taskGroup(task.id, owner)
    h.engine.stopTaskGroup(task.id, { expected_version: current.task.version }, deliveryIdentity())
    expect(existsSync(work.directory)).toBe(true)
    release.resolve()
    await h.effects.idle()
    await reopen(h)
    const after = loadWorkspace(h.store, work.id)
    expect(readFileSync(join(h.directory, file), 'utf8')).toBe('原件')
    expect(h.engine.taskGroup(task.id, owner).delivery?.manifest).toBeUndefined()
    const recovery = h.store.get('native-recovery:' + work.key)
    if (mode === 'unchanged') {
      expect(recovery).toMatchObject({ tool_records_complete: true, side_effects: 'none', audit: { pending: 0, unknown: 0 } })
      expect(after).toMatchObject({ state: 'recycled', discarded: { reason: 'unchanged', delivered: false } })
      expect(existsSync(dirname(work.directory))).toBe(false)
    } else {
      const native = h.store.tickets.get(task.ticket_ids[0]!)!.assignments[0]!.native!
      if (mode === 'late') expect(native.late_receipt?.summary).toBe('迟到回执')
      if (mode === 'draft') expect(after.bytes).toBe(Buffer.byteLength('未提交的手稿'))
      if (mode === 'pending') expect(recovery).toMatchObject({ audit: { pending: 1 } })
      if (mode === 'unknown') expect(native.exit_unknown).toBe(true)
      expect(after.state).not.toBe('recycled')
      expect(() => recycleWorkspace(h.store, work.id)).toThrow()
      expect(readFileSync(join(work.directory, file), 'utf8')).toBe(mode === 'draft' ? '未提交的手稿' : '原件')
    }
  } finally { release.resolve(); await h.close() }
}, 180_000)
