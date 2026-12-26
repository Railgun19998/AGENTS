import { afterEach, beforeEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { TaskProjects } from '../src/cluster/projects.ts'
import { recordAssistantFinal } from '../src/cluster/assistant-messages.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { existsSync } from 'node:fs'
import { locateFile } from '../src/cluster/file-storage.ts'

let host: ReturnType<typeof clusterHost>
beforeEach(() => { host = clusterHost(undefined, false) })
afterEach(() => host.close())
const owner = (key = crypto.randomUUID()) => ({ actor: 'local-owner', idempotency_key: key })
const headers = () => ({ 'idempotency-key': crypto.randomUUID() })
const create = (name: string) => new TaskProjects(host.store).create({ name }, owner())
const archive = (id: string) => new TaskProjects(host.store).remove(id, { expected_version: 1 }, owner())
const purge = (id: string, name: string, h: Record<string, string | undefined> = headers(), version = 2) => host.request('DELETE', `projects/${id}/permanent`, { expected_version: version, confirm_name: name }, h)
function task(project: string, goal: string) {
  return host.engine.createTaskGroup({ title: goal, goal, project_id: project }, owner())
}
function approve(id: string) {
  let d = host.engine.taskGroup(id, 'local-owner')
  d = host.engine.saveTaskPlan(id, { expected_version: d.task.version, steps: [{ id: 'one', role: 'analyst', title: d.task.title, acceptance: d.grant ? '修订后再次核对' : '核对', depends_on: [] }] }, owner())
  if (d.pending_plan) return host.engine.approveTaskStage(id, { expected_version: d.task.version, stage: 'plan',
    target_hash: d.pending_plan.hash, execution_hash: d.pending_envelope!.hash, decision: 'approve' }, owner())
  d = host.engine.approveTaskStage(id, { expected_version: d.task.version, stage: 'plan', target_hash: d.plan!.hash, decision: 'approve' }, owner())
  d = host.engine.saveTaskEnvelope(id, { expected_version: d.task.version, runtime: 'codex_app_server', working_directory: 'C:\\Projects\\purge-test', tools: [], external_data: '仅隔离文本', max_workers: 1 }, owner())
  return host.engine.approveTaskStage(id, { expected_version: d.task.version, stage: 'execution', target_hash: d.envelope!.hash, decision: 'approve' }, owner())
}
function snapshot() {
  return Object.fromEntries(host.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(row => [String(row.name), host.store.db.prepare(`SELECT * FROM "${String(row.name)}" ORDER BY rowid`).all()]))
}

it('purges all owned task generations, memory, summaries, jobs, native records and cached originals, preserving another project and global settings', async () => {
  const project = create('彻底删除验收'), other = create('另一项目'), secret = 'PURGE-SECRET-319'
  const d = task(project.id, secret), second = task(project.id, secret + '-second'), otherTask = task(other.id, '其他项目原文')
  recordAssistantFinal(host.store, d.task.id, 'input', secret)
  recordAssistantFinal(host.store, otherTask.task.id, 'input', 'retain this reply')
  for (const prefix of ['attachment-prelude:', 'attachment-run:', 'cluster-runtime-generation:'])
    host.store.set(prefix + d.task.id + ':input', { result: secret })
  const file = await host.store.cluster.attachments.save({ name: 'purged.txt', data: Buffer.from(secret).toString('base64') }, 'local-owner')
  host.store.cluster.attachments.bind([file.id], d.task.id, 'local-owner')
  const firstPlan = approve(d.task.id), firstTicket = firstPlan.work_items[0]!.id
  const revised = approve(d.task.id), secondTicket = revised.work_items[0]!.id
  host.store.set('session-prompts:worker-' + firstTicket, [1])
  expect(secondTicket).not.toBe(firstTicket)
  const entries = host.orchestrator.memory.note(d.task.id, { expected_version: revised.task.version, text: secret }, owner())
  host.orchestrator.memory.seed(d.task.id)
  const at = new Date().toISOString(), seq = entries[0]!.seq
  host.store.memory.jobs.save({ id: 'purge-job', task_group_id: d.task.id, kind: 'compact', scope: '@master', state: 'failed', source_ids: [seq], input_hash: 'input', created_at: at, raw_output: { text: secret } })
  host.store.memory.summaries.add({ id: 'purge-summary', task_group_id: d.task.id, scope: '@master', revision: 1, through_seq: seq, source_ids: [seq],
    items: [{ category: 'reference', text: secret, source_ids: [seq] }], input_hash: 'input', hash: 'summary', created_at: at, runtime: 'codex_app_server', model: '',
    thread_id: 'synthetic-thread', turn_id: 'synthetic-turn', job_id: 'purge-job', configuration_hash: 'config' })
  host.store.db.prepare('INSERT INTO outbox (id,value) VALUES (?,?)').run('purge-reply', JSON.stringify({ id: 'purge-reply', ticketId: secondTicket, text: secret, kind: 'notice', status: 'pending' }))
  for (const [kind, key, value] of [['memory', 'purge-job', { jobId: 'purge-job' }], ['launch', 'purge-launch', { ticketId: secondTicket }], ['reply', 'purge-reply', {}],
    ['attachment_read', 'purge-read', { scope: d.task.id, input: 'input' }],
    ['master_message', 'purge-master-message', { taskId: d.task.id, messageId: 'pending-message' }],
    ['communication', 'purge-delivery-notice', { taskId: d.task.id, planId: revised.plan!.id, manifestHash: 'purge-manifest' }]] as const)
    host.store.db.prepare('INSERT INTO effect (kind,key,value,seq,due,since) VALUES (?,?,?,?,?,?)').run(kind, key, JSON.stringify(value), 1000, Date.now() + 600000, at)
  const config = new ClusterSettings(host.store).read(); host.store.set('cluster-configuration', config)
  const otherBefore = host.engine.taskGroup(otherTask.task.id, 'local-owner'), otherMemory = host.store.memory.entries.list(otherTask.task.id)
  archive(project.id); const h = headers(), deleted = await purge(project.id, project.name, h)
  expect(deleted).toMatchObject({ status: 200, body: { purged: project.id } })
  expect(await purge(project.id, project.name, h)).toEqual(deleted)
  expect(host.store.cluster.projects.get(project.id)).toBeUndefined()
  for (const id of [d.task.id, second.task.id]) {
    expect(host.store.cluster.groups.get(id)).toBeUndefined(); expect(host.store.memory.entries.list(id)).toEqual([])
    expect(host.store.memory.jobs.list(id)).toEqual([]); expect(host.store.memory.summaries.list(id)).toEqual([])
    expect(host.store.triggers.get('local:' + id)).toBeUndefined(); expect(host.store.threads.get('local:' + id)).toBeUndefined()
    expect((await host.request('GET', `task-groups/${id}`)).status).toBe(404)
  }
  expect(host.store.tickets.get(firstTicket)).toBeUndefined(); expect(host.store.tickets.get(secondTicket)).toBeUndefined()
  expect(host.store.get('session-prompts:worker-' + firstTicket)).toBeUndefined()
  expect(host.store.db.prepare("SELECT * FROM effect WHERE key LIKE 'purge-%'").all()).toEqual([])
  expect(host.store.db.prepare('SELECT * FROM outbox WHERE id=?').all('purge-reply')).toEqual([])
  expect(host.store.cluster.plans.get(firstPlan.plan!.id)).toBeUndefined(); expect(host.store.cluster.envelopes.get(firstPlan.envelope!.id)).toBeUndefined()
  expect(host.store.cluster.grants.get(firstPlan.grant!.id)).toBeUndefined()
  expect(JSON.stringify(snapshot())).not.toContain(secret)
  expect(host.store.keys('assistant-message:' + d.task.id + ':')).toEqual([])
  expect(host.store.keys('output-input:' + d.task.id + ':')).toEqual([])
  expect(host.store.get('assistant-message-seq:' + d.task.id)).toBeUndefined()
  expect(host.store.keys('assistant-message:' + otherTask.task.id + ':')).toHaveLength(1)
  // The global event cursor may decrease when the removed project's later events disappear.
  expect({ ...host.engine.taskGroup(otherTask.task.id, 'local-owner'), last_seq: otherBefore.last_seq }).toEqual(otherBefore)
  expect(host.store.memory.entries.list(otherTask.task.id)).toEqual(otherMemory); expect(host.store.get('cluster-configuration')).toEqual(config)
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(reopened.cluster.projects.get(project.id)).toBeUndefined(); expect(reopened.memory.entries.list(d.task.id)).toEqual([]); expect(reopened.cluster.groups.get(otherTask.task.id)).toEqual(otherTask.task) } finally { reopened.close() }
})

it('requires an archived owned project, exact name, version, request key and same-origin access', async () => {
  const p = create('名称确认')
  expect((await purge(p.id, p.name, headers(), 1)).status).toBe(409)
  archive(p.id)
  expect((await purge(p.id, '错误名称')).status).toBe(400)
  expect((await purge(p.id, p.name, headers(), 1)).status).toBe(409)
  expect((await host.request('DELETE', `projects/${p.id}/permanent`, { expected_version: 2, confirm_name: p.name })).status).toBe(400)
  expect((await purge(p.id, p.name, { ...headers(), origin: 'https://other.example' })).status).toBe(403)
  host.store.cluster.projects.add({ id: 'foreign', name: 'other', owner: 'another-owner', created_at: new Date().toISOString(), deleted_at: new Date().toISOString(), version: 2 })
  expect((await purge('foreign', 'other')).status).toBe(403)
  expect(host.store.cluster.projects.get(p.id)).toBeTruthy(); expect(host.store.cluster.projects.get('foreign')).toBeTruthy()
})

it('removes path-backed task and conversation originals after a permanent project deletion commits', async () => {
  const project = create('路径原件清理'), group = task(project.id, '清理测试'), chatId = crypto.randomUUID(), at = new Date().toISOString()
  host.store.set('master-chat:' + chatId, { id: chatId, owner: 'local-owner', project_id: project.id, title: '原件对话', created_at: at, updated_at: at, next_seq: 0 })
  const paths: string[] = []
  for (const scope of [group.task.id, chatId]) {
    const ref = await host.store.cluster.attachments.receive('input.dat', (async function* () { yield Buffer.from('private source') })(), 'local-owner', crypto.randomUUID())
    host.store.cluster.attachments.bind([ref.id], scope, 'local-owner')
    paths.push(locateFile(host.store.cluster.attachments.inputRoot, ref.file!.relative_path).path)
  }
  archive(project.id)
  expect((await purge(project.id, project.name)).status).toBe(200)
  expect(paths.every(path => !existsSync(path))).toBe(true)
  expect(host.store.keys('cluster-file-input-gc:')).toEqual([])
})

it.each(['planning', 'memory', 'worker'] as const)('refuses permanent deletion during active %s work', async kind => {
  const p = create('忙碌项目'), d = task(p.id, '正在处理'), approved = approve(d.task.id)
  archive(p.id)
  if (kind === 'planning') host.store.cluster.groups.save({ ...approved.task, planning: { id: 'busy', kind: 'plan', state: 'running', feedback: '' } })
  if (kind === 'memory') host.store.memory.jobs.save({ id: 'busy', task_group_id: d.task.id, kind: 'compact', scope: '@master', state: 'running', source_ids: [], input_hash: '', created_at: new Date().toISOString() })
  if (kind === 'worker') {
    const ticket = host.store.tickets.get(approved.work_items[0]!.id)!
    ticket.assignments.push({ id: 'busy', state: 'running', createdAt: new Date().toISOString() }); host.store.tickets.save(ticket)
  }
  const before = snapshot()
  expect(await purge(p.id, p.name)).toMatchObject({ status: 409, body: { code: 'project_busy' } })
  expect(snapshot()).toEqual(before)
})

it('rolls back every removal when a database deletion fails partway through', async () => {
  const p = create('回滚项目'), d = task(p.id, '不可部分删除'), plan = approve(d.task.id)
  archive(p.id)
  host.store.db.exec(`CREATE TEMP TRIGGER refuse_project_purge BEFORE DELETE ON cluster_task_group WHEN OLD.id='${d.task.id}' BEGIN SELECT RAISE(ABORT,'isolated purge failure'); END`)
  const before = snapshot()
  expect((await purge(p.id, p.name)).status).toBe(500)
  expect(snapshot()).toEqual(before)
  expect(host.store.cluster.plans.get(plan.plan!.id)).toEqual(plan.plan)
})
