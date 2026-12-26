import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { TaskMemory } from '../src/cluster/memory.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { appendMemory } from '../src/cluster/memory-store.ts'
import type { MemoryOutput } from '../src/cluster/memory-model.ts'
import type { Reasoner, ReasoningResult } from '../src/executor/adapters/codex-reasoner.ts'
import { clusterHost } from './fixtures/cluster.ts'

let host: ReturnType<typeof clusterHost> | undefined
const identity = (key: string) => ({ actor: 'local-owner', idempotency_key: key })
const result = (output: unknown): ReasoningResult => ({ output, thread_id: 'master-memory-session', turn_id: 'memory-turn' })
const plan = { title: '协作记忆', steps: [
  { id: 'research', role: 'researcher', title: '研究资料', acceptance: '保留来源', depends_on: [] },
  { id: 'document', role: 'document_builder', title: '制作报告', acceptance: '核对原文', depends_on: ['research'] },
  { id: 'other', role: 'analyst', title: '独立分析', acceptance: '核对数据', depends_on: [] },
] }
const summarise: Reasoner['run'] = async (_role, text) => {
  const input = JSON.parse(text)
  if (!input.purpose) return result(plan)
  return result({ items: [...(input.previous_summary?.items ?? []), ...input.originals.map((entry: { seq: number; content: string }) =>
    ({ category: 'reference', text: entry.content.slice(0, 500), source_ids: [entry.seq] }))] })
}
afterEach(async () => { await new Promise(resolve => setTimeout(resolve, 0)); host?.close(); host = undefined })
async function create(goal = '零值保留，null 是未测试') {
  host ??= clusterHost({ run: summarise })
  const response = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal, mode: 'plan' }, { 'idempotency-key': 'create-' + goal })
  const id = response.body.task.id as string
  await vi.waitFor(() => expect(host!.store.cluster.groups.get(id)?.planning?.state).toBe('completed'))
  return id
}
const detail = (id: string) => host!.engine.taskGroup(id, 'local-owner')
function config() { const settings = new ClusterSettings(host!.store); return settings.reasoning(settings.agents()[0]!) }
async function manualCompact(id: string, scope?: string) {
  const job = host!.orchestrator.memory.compact(id, { expected_version: detail(id).task.version, ticket_id: scope }, identity(crypto.randomUUID()))!
  await host!.orchestrator.memory.run(job.id, { run: summarise }, config(), new AbortController().signal)
  return host!.store.memory.jobs.get(job.id)!
}
async function tickets(id: string) {
  let d = detail(id)
  d = host!.engine.approveTaskStage(id, { expected_version: d.task.version, target_hash: d.plan!.hash, stage: 'plan', decision: 'approve' }, identity(id + 'plan'))
  d = host!.engine.saveTaskEnvelope(id, { expected_version: d.task.version, runtime: 'codex_app_server', working_directory: 'C:\\Projects\\memory',
    tools: [], external_data: 'none', max_workers: 1 }, identity(id + 'scope'))
  d = host!.engine.approveTaskStage(id, { expected_version: d.task.version, target_hash: d.envelope!.hash, stage: 'execution', decision: 'approve' }, identity(id + 'execution'))
  return d.task.ticket_ids
}

it('feeds earlier feedback and durable memory back into later planning calls', async () => {
  const run = vi.fn<Reasoner['run']>(summarise); host = clusterHost({ run })
  const id = await create()
  for (const feedback of ['所有图表必须保留单位 MPa', '使用中文']) {
    await host.request('POST', `task-groups/${id}/plan-requests`, { expected_version: detail(id).task.version, feedback }, { 'idempotency-key': feedback })
    await vi.waitFor(() => expect(host!.store.cluster.groups.get(id)?.planning?.state).toBe('completed'))
  }
  const prompt = JSON.parse(run.mock.calls.at(-1)![1])
  expect(prompt.memory_context.continued_session).toBe(true)
  expect(host.orchestrator.memory.context(id, 'local-owner').recent.some(entry => entry.content === '所有图表必须保留单位 MPa')).toBe(true)
  expect(prompt.memory_context.trust).toBe('context')
  expect(detail(id).approvals).toEqual([])
})
it('cancels queued compaction at an adopted plan boundary and blocks old citations even from an explicit handoff', async () => {
  const id = await create(), [source, target] = await tickets(id), memory = host!.orchestrator.memory
  const job = memory.compact(id, { expected_version: detail(id).task.version }, identity('old-compact'))!
  const task = detail(id).task
  task.memory_boundary = host!.store.memory.entries.last(id)
  host!.store.cluster.groups.save(task)
  const run = vi.fn<Reasoner['run']>(summarise)
  await memory.run(job.id, { run }, config(), new AbortController().signal)
  expect(run).not.toHaveBeenCalled()
  expect(host!.store.memory.jobs.get(job.id)?.state).toBe('cancelled')
  expect(() => memory.handoff(id, { expected_version: task.version, source_ticket_id: source,
    target_ticket_id: target, source_ids: job.source_ids.slice(0, 1) }, identity('old-handoff'))).toThrow('旧计划')
  const [note] = memory.note(id, { expected_version: task.version, text: '当前约束' }, identity('new-note'))
  const next = memory.compact(id, { expected_version: task.version }, identity('new-compact'))!
  expect(next.source_ids).toEqual([note!.seq])
})
it('retains exact long Unicode originals through chunking and deduplicates owner commands', async () => {
  const id = await create(), memory = host!.orchestrator.memory, text = '原始数据🙂\n0 不等于 null。'.repeat(500)
  const body = { expected_version: detail(id).task.version, text }
  const first = memory.note(id, body, identity('unicode')), second = memory.note(id, body, identity('unicode'))
  expect(second).toEqual(first); expect(first.map(entry => entry.content).join('')).toBe(text)
  expect(() => memory.note(id, { ...body, text: 'different' }, identity('unicode'))).toThrow('幂等键')
  expect(() => host!.store.memory.entries.add({ ...first[0]!, hash: 'different' })).toThrow('reused')
})
it('retains long active history without automatic model calls and preserves manual extraction links', async () => {
  const id = await create()
  for (let n = 0; n < 4; n++) await host!.request('POST', `task-groups/${id}/memory/notes`,
    { expected_version: detail(id).task.version, text: '第' + n + '项约束：' + '原始资料。'.repeat(1400) }, { 'idempotency-key': 'long-' + n })
  expect(host!.store.memory.jobs.list(id)).toEqual([])
  await manualCompact(id)
  await vi.waitFor(() => expect(host!.store.memory.jobs.list(id).filter(job => job.state === 'running' || job.state === 'queued')).toEqual([]))
  expect(host!.orchestrator.memory.context(id, 'local-owner').complete).toBe(true)
  const summary = host!.store.memory.summaries.latest(id, '@master')!
  expect(summary.thread_id).toBe('master-memory-session')
  expect(summary.items.every(item => item.source_ids.every(seq => host!.store.memory.entries.get(seq)?.task_group_id === id))).toBe(true)
  expect(host!.store.memory.entries.list(id, undefined, 0, 100)).toHaveLength(7)
  expect(host!.store.memory.entries.list(id, '@master').some(entry => entry.kind === 'model.output')).toBe(true)
})
it('keeps earlier summary versions, original inputs and native provenance after repeated compaction', async () => {
  const id = await create(), first = await manualCompact(id)
  host!.orchestrator.memory.note(id, { expected_version: detail(id).task.version, text: '新增约束：保留小数 0.00' }, identity('next'))
  const second = await manualCompact(id)
  const old = host!.store.memory.summaries.get(first.summary_id!)!, latest = host!.store.memory.summaries.get(second.summary_id!)!
  expect(latest).toMatchObject({ revision: 2, base_id: old.id, runtime: 'codex_app_server' })
  expect(latest.items.some(item => item.text.includes('0.00'))).toBe(true)
  expect(host!.store.memory.summaries.get(old.id)).toEqual(old)
  expect(host!.store.memory.jobs.get(second.id)?.raw_output).toBeTruthy()
})
it('recovers uncovered originals from a mixed obsolete summary across compactions without exposing other ticket scopes', async () => {
  const id = await create(), [source, other] = await tickets(id), memory = host!.orchestrator.memory
  const owner = 'local-owner', store = host!.store
  const note = (text: string, ticket_id?: string) => memory.note(id, { expected_version: detail(id).task.version, ticket_id, text }, identity(text))[0]!
  const keep = note('必须保留单位 MPa'), privateNote = note('仅来源工作项可读', source), covered = note('已有其他有效摘要')
  const old = appendMemory(store.memory, { task_group_id: id, scope: '', key: 'meeting:one', kind: 'agent.reply',
    actor: 'meeting', meeting_id: 'one', conclusion_version: 1, trust: 'context', content: '旧结论', at: new Date().toISOString(), source_ids: [] })[0]!
  const job = memory.compact(id, { expected_version: detail(id).task.version }, identity('first'))!
  await memory.run(job.id, { run: async () => result({ items: [
    { category: 'decision', text: '旧结论与其他限制', source_ids: [keep.seq, old.seq, privateNote.seq, covered.seq] },
    { category: 'reference', text: '有效来源', source_ids: job.source_ids.filter(seq => ![keep.seq, old.seq, privateNote.seq].includes(seq)) },
  ] }) }, config(), new AbortController().signal)
  expect(store.memory.jobs.get(job.id)?.state).toBe('completed')
  store.db.prepare("UPDATE cluster_memory_entry SET value=json_set(value,'$.superseded_by',2) WHERE seq=?").run(old.seq)
  const next = appendMemory(store.memory, { task_group_id: id, scope: '', key: 'meeting:one:v2', kind: 'agent.reply',
    actor: 'meeting', meeting_id: 'one', conclusion_version: 2, trust: 'context', content: '新结论', at: new Date().toISOString(), source_ids: [] })[0]!
  const context = memory.context(id, owner)
  expect(context.recent.map(e => e.seq)).toEqual([keep.seq, privateNote.seq, next.seq])
  expect(JSON.stringify(context)).not.toContain('旧结论')
  expect(JSON.stringify(memory.forTicket(other!))).not.toContain(privateNote.content)
  expect(JSON.stringify(memory.forTicket(source!))).toContain(privateNote.content)
  const repaired = await manualCompact(id)
  expect(repaired.source_ids).toEqual([keep.seq, privateNote.seq, next.seq])
  expect(memory.context(id, owner).recent).toEqual([])
  note('下一批')
  expect((await manualCompact(id)).state).toBe('completed')
  const after = memory.context(id, owner)
  expect(after.summaries.flatMap(s => s.items).filter(item => item.text.includes(keep.content))).toHaveLength(1)
  expect(JSON.stringify(after)).not.toContain('旧结论')
  expect(JSON.stringify(after)).toContain('新结论')
  expect(store.memory.entries.get(old.seq)?.content).toBe('旧结论')
})
it('repairs shared originals dropped by a previous compact without rewinding the high water mark', async () => {
  const id = await create(), [source, other] = await tickets(id), memory = host!.orchestrator.memory
  const store = host!.store
  const keep = memory.note(id, { expected_version: detail(id).task.version, text: '共用的验收条件' }, identity('shared'))[0]!
  const hidden = memory.note(id, { expected_version: detail(id).task.version, ticket_id: source, text: '仅来源可见' }, identity('private'))[0]!
  const meeting = { task_group_id: id, scope: '', kind: 'agent.reply', actor: 'meeting', trust: 'context' as const,
    meeting_id: 'room', at: new Date().toISOString(), source_ids: [] }
  const old = appendMemory(store.memory, { ...meeting, key: 'meeting:room', conclusion_version: 1, content: '废弃方案' })[0]!
  const first = memory.queueCompact(id, '', true)!
  await memory.run(first.id, { run: async () => result({ items: [
    { category: 'reference', text: '废弃方案与验收条件', source_ids: [keep.seq, old.seq] },
    { category: 'reference', text: '其他资料', source_ids: first.source_ids.filter(seq => seq !== keep.seq && seq !== old.seq) },
  ] }) }, config(), new AbortController().signal)
  const base = store.memory.summaries.latest(id, '')!
  store.db.prepare("UPDATE cluster_memory_entry SET value=json_set(value,'$.superseded_by',2) WHERE seq=?").run(old.seq)
  const next = appendMemory(store.memory, { ...meeting, key: 'meeting:room:v2', conclusion_version: 2, content: '新方案' })[0]!
  // An older version already advanced the cursor and omitted both citations in the mixed item.
  store.memory.summaries.add({ ...base, id: crypto.randomUUID(), base_id: base.id, revision: base.revision + 1,
    through_seq: next.seq, source_ids: [next.seq], items: [base.items[1]!, { category: 'decision', text: '新方案', source_ids: [next.seq] }] })
  const context = memory.forTicket(other!)
  expect(context.recent.map(entry => entry.seq)).toEqual([keep.seq])
  expect(JSON.stringify(context)).not.toContain('废弃方案')
  expect(JSON.stringify(context)).not.toContain(hidden.content)
  expect(memory.forTicket(source!).recent.map(entry => entry.seq)).toEqual([keep.seq, hidden.seq])
  const repaired = memory.queueCompact(id, '', true)!
  expect(repaired.source_ids).toEqual([keep.seq])
  await memory.run(repaired.id, { run: summarise }, config(), new AbortController().signal)
  expect(store.memory.summaries.latest(id, '')?.through_seq).toBe(next.seq)
  expect(memory.queueCompact(id, '', true)).toBeUndefined()
  expect(memory.forTicket(other!).recent).toEqual([])
})
it.each([
  { items: [{ category: 'pending', text: 'invented reference', source_ids: [999999] }] },
  { items: [{ category: 'pending', text: 'missing coverage', source_ids: [1] }] },
  { items: [{ category: 'pending', text: 'forged authority', source_ids: [1] }], approvals: ['approve'] },
])('rejects invalid citations, missing originals or authority-bearing summary fields', async output => {
  const id = await create(), job = host!.orchestrator.memory.compact(id, { expected_version: detail(id).task.version }, identity('invalid'))!
  await host!.orchestrator.memory.run(job.id, { run: async () => result(output) }, config(), new AbortController().signal)
  expect(host!.store.memory.jobs.get(job.id)?.state).toBe('failed')
  expect(host!.store.memory.summaries.latest(id, '@master')).toBeUndefined()
  expect(host!.store.memory.entries.last(id)).toBeGreaterThan(0)
  expect(detail(id).grant).toBeUndefined()
})
it('keeps the previous summary usable when the next model invocation fails', async () => {
  const id = await create(); await manualCompact(id)
  const previous = host!.store.memory.summaries.latest(id, '@master')!
  host!.orchestrator.memory.note(id, { expected_version: detail(id).task.version, text: '尚待验证' }, identity('pending'))
  const job = host!.orchestrator.memory.compact(id, { expected_version: detail(id).task.version }, identity('offline'))!
  await host!.orchestrator.memory.run(job.id, { run: async () => { throw new Error('provider secret must not leak') } }, config(), new AbortController().signal)
  expect(host!.store.memory.summaries.latest(id, '@master')).toEqual(previous)
  expect(JSON.stringify(host!.store.memory.jobs.get(job.id))).not.toContain('secret')
  expect(host!.orchestrator.memory.context(id, 'local-owner').recent.some(entry => entry.content === '尚待验证')).toBe(true)
})
it('commits only its frozen history range while new originals arrive during summarisation', async () => {
  const id = await create(), memory = host!.orchestrator.memory
  const job = memory.compact(id, { expected_version: detail(id).task.version }, identity('snapshot'))!
  let finish!: (value: ReasoningResult) => void, input = ''
  const pending = memory.run(job.id, { run: async (_role, text) => { input = text; return new Promise(resolve => { finish = resolve }) } }, config(), new AbortController().signal)
  const tail = memory.note(id, { expected_version: detail(id).task.version, text: '压缩期间追加的资料' }, identity('tail'))
  finish(await summarise('orchestrator', input, {}, new AbortController().signal)); await pending
  expect(host!.store.memory.summaries.latest(id, '@master')!.through_seq).toBeLessThan(tail[0]!.seq)
  expect(memory.context(id, 'local-owner').recent).toEqual(tail)
})
it('rejects a late result based on a superseded summary version', async () => {
  const id = await create(), memory = host!.orchestrator.memory
  const first = memory.compact(id, { expected_version: detail(id).task.version }, identity('first'))!
  let finish!: (value: ReasoningResult) => void, input = ''
  const pending = memory.run(first.id, { run: async (_role, text) => { input = text; return new Promise(resolve => { finish = resolve }) } }, config(), new AbortController().signal)
  memory.note(id, { expected_version: detail(id).task.version, text: '新记录' }, identity('new'))
  const queued = memory.compact(id, { expected_version: detail(id).task.version }, identity('coalesced'))!
  expect(queued.id).toBe(first.id)
  host!.store.memory.summaries.add({ id: 'newer-summary', task_group_id: id, scope: '@master', revision: 1, through_seq: 0,
    source_ids: [], input_hash: '', hash: '', created_at: new Date().toISOString(), items: [], runtime: 'codex_app_server', model: '',
    thread_id: '', turn_id: '', job_id: 'other', configuration_hash: '' })
  finish(await summarise('orchestrator', input, {}, new AbortController().signal)); await pending
  expect(host!.store.memory.jobs.get(first.id)?.state).toBe('failed')
  expect(host!.store.memory.summaries.latest(id, '@master')?.id).toBe('newer-summary')
})
it('hands cited facts to a dependent role without leaking other private ticket history', async () => {
  const id = await create(), [source, target, other] = await tickets(id), memory = host!.orchestrator.memory
  const originals = memory.note(id, { expected_version: detail(id).task.version, ticket_id: source, text: '研究结论：Strength=0 是实测值，null 未测试。来源：实验一。' }, identity('research'))
  expect(JSON.stringify(memory.forTicket(target!))).not.toContain('来源：实验一')
  expect(JSON.stringify(memory.context(id, 'local-owner'))).toContain('来源：实验一')
  const job = memory.handoff(id, { expected_version: detail(id).task.version, source_ticket_id: source, target_ticket_id: target, source_ids: originals.map(entry => entry.seq) }, identity('handoff'))
  await memory.run(job.id, { run: summarise }, config(), new AbortController().signal)
  expect(JSON.stringify(memory.forTicket(target!))).toContain('来源：实验一')
  expect(JSON.stringify(memory.forTicket(other!))).not.toContain('来源：实验一')
  expect(memory.originalForTicket(target!, originals[0]!.seq)).toEqual(originals[0])
  expect(() => memory.originalForTicket(other!, originals[0]!.seq)).toThrow('交接授权')
  expect(detail(id).work_items.every(item => item.attempts === 0)).toBe(true)
})
it('rejects unrelated dependencies, foreign groups and another ticket private records', async () => {
  const id = await create(), [source, target, other] = await tickets(id), memory = host!.orchestrator.memory
  const privateEntry = memory.note(id, { expected_version: detail(id).task.version, ticket_id: other, text: '独立任务资料' }, identity('private'))[0]!
  const body = { expected_version: detail(id).task.version, source_ticket_id: source, target_ticket_id: target, source_ids: [privateEntry.seq] }
  expect(() => memory.handoff(id, body, identity('wrong-private'))).toThrow('私有记录')
  expect(() => memory.handoff(id, { ...body, target_ticket_id: other }, identity('no-dependency'))).toThrow('依赖')
  const foreign = await create('另一个任务')
  expect(() => memory.context(foreign, 'not-owner')).toThrow('所有者')
  expect(() => memory.context(foreign, 'local-owner', source)).toThrow('不属于')
  expect(() => memory.handoff(id, { ...body, source_ids: [host!.store.memory.entries.last(foreign)] }, identity('foreign'))).toThrow('不属于')
})
it('rejects a superseded meeting citation before and during handoff while preserving audit access', async () => {
  const id = await create(), [source, target] = await tickets(id), memory = host!.orchestrator.memory
  const store = host!.store
  const old = appendMemory(store.memory, { task_group_id: id, scope: '', key: 'meeting:old', kind: 'agent.reply',
    actor: 'meeting', meeting_id: 'old', conclusion_version: 1, trust: 'context', content: '旧会议结论', at: new Date().toISOString(), source_ids: [] })[0]!
  const body = { expected_version: detail(id).task.version, source_ticket_id: source, target_ticket_id: target, source_ids: [old.seq] }
  const job = memory.handoff(id, body, identity('first'))
  await memory.run(job.id, { run: async (...args) => {
    store.db.prepare("UPDATE cluster_memory_entry SET value=json_set(value,'$.superseded_by',2) WHERE seq=?").run(old.seq)
    return summarise(...args)
  } }, config(), new AbortController().signal)
  expect(store.memory.jobs.get(job.id)?.state).toBe('failed')
  expect(() => memory.handoff(id, body, identity('again'))).toThrow('已被替换')
  expect(JSON.stringify(memory.forTicket(target!))).not.toContain(old.content)
  expect(memory.entry(id, old.seq, 'local-owner').content).toBe(old.content)
})
it('cancels pending memory and ignores an abort-resistant late provider result', async () => {
  const id = await create(), memory = host!.orchestrator.memory
  const job = memory.compact(id, { expected_version: detail(id).task.version }, identity('cancel-job'))!
  let finish!: (value: ReasoningResult) => void, text = ''
  const pending = memory.run(job.id, { run: async (_role, input) => { text = input; return new Promise(resolve => { finish = resolve }) } }, config(), new AbortController().signal)
  host!.engine.stopTaskGroup(id, { expected_version: detail(id).task.version }, identity('stop')); host!.orchestrator.cancel(id)
  finish(await summarise('orchestrator', text, {}, new AbortController().signal)); await pending
  expect(host!.store.memory.jobs.get(job.id)?.state).toBe('cancelled')
  expect(host!.store.memory.summaries.latest(id, '@master')).toBeUndefined()
  expect(memory.view(id, 'local-owner').entries.length).toBeGreaterThan(0)
  expect(() => memory.note(id, { expected_version: detail(id).task.version, text: 'restart' }, identity('restart'))).toThrow('只读')
})
it('rolls back memory originals, jobs and Effects atomically before any model call', async () => {
  const id = await create(), memory = host!.orchestrator.memory, count = host!.store.memory.entries.last(id)
  expect(() => host!.store.atomic(() => {
    memory.note(id, { expected_version: detail(id).task.version, text: '不能留存' }, identity('rollback-note'))
    memory.compact(id, { expected_version: detail(id).task.version }, identity('rollback-job'))
    throw new Error('rollback')
  })).toThrow('rollback')
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(host!.store.memory.entries.last(id)).toBe(count)
  expect(host!.store.memory.jobs.list(id)).toEqual([])
  expect(host!.store.db.prepare("SELECT * FROM effect WHERE kind='memory'").all()).toEqual([])
})
it('uses the configured master in a separate tool-free summary call without inheriting planning skills', async () => {
  const id = await create(), memory = host!.orchestrator.memory
  const run = vi.fn<Reasoner['run']>(summarise), job = memory.compact(id, { expected_version: detail(id).task.version }, identity('config'))!
  const configuration = config(); configuration.agent.model = 'memory-master-model'; configuration.agent.skills = [{ id: 's', name: 'plan-only', content: 'create a plan' }]
  await memory.run(job.id, { run }, configuration, new AbortController().signal)
  expect(run.mock.calls[0]![0]).toBe('orchestrator')
  expect(run.mock.calls[0]![4]?.agent).toMatchObject({ model: 'memory-master-model', skills: [], prompts: [] })
  expect(JSON.parse(run.mock.calls[0]![1]).purpose).toBe('memory_compaction')
})
it('recovers queued metadata and marks interrupted calls failed without automatically repeating them', async () => {
  const id = await create(), memory = host!.orchestrator.memory
  const job = memory.compact(id, { expected_version: detail(id).task.version }, identity('interrupted'))!
  host!.store.memory.jobs.save({ ...job, state: 'running' }); memory.recover()
  expect(host!.store.memory.jobs.get(job.id)).toMatchObject({ state: 'failed' })
  expect(memory.context(id, 'local-owner').recent.length).toBeGreaterThan(0)
})
it('rejects stale runtime bindings and preserves the valid attempt provenance', async () => {
  const id = await create(), [ticketId] = await tickets(id), memory = host!.orchestrator.memory
  const ticket = host!.store.tickets.get(ticketId!)!
  ticket.assignments.push({ id: 'current', state: 'running', createdAt: new Date().toISOString() }); host!.store.tickets.save(ticket)
  expect(() => memory.recordWorker(ticket.id, 'old', 'event', 'tool.result', '旧回调')).toThrow('旧执行')
  const entries = memory.recordWorker(ticket.id, 'current', 'event', 'tool.result', '实测为 0；未测试为 null')
  expect(entries[0]).toMatchObject({ assignment_id: 'current', ticket_id: ticket.id, role: 'researcher', trust: 'context' })
})
it('exposes paged originals and rejects spoofed provenance, stale versions and invalid cursors over HTTP', async () => {
  const id = await create(), version = detail(id).task.version
  expect((await host!.request('POST', `task-groups/${id}/memory/notes`, { expected_version: version, text: '资料', actor: 'orchestrator' }, { 'idempotency-key': 'spoof' })).status).toBe(400)
  expect((await host!.request('POST', `task-groups/${id}/memory/notes`, { expected_version: version - 1, text: '资料' }, { 'idempotency-key': 'stale' })).status).toBe(409)
  expect((await host!.request('GET', `task-groups/${id}/memory?after_seq=-1`)).status).toBe(400)
  for (let n = 0; n < 55; n++) host!.orchestrator.memory.record(id, { scope: '', key: 'page:' + n, kind: 'reference', actor: 'host', trust: 'context', content: String(n) })
  const first = await host!.request('GET', `task-groups/${id}/memory`)
  expect(first.body.entries).toHaveLength(50); expect(first.body.has_more).toBe(true)
  const second = await host!.request('GET', `task-groups/${id}/memory?after_seq=${first.body.next_seq}`)
  expect(second.body.entries[0].seq).toBeGreaterThan(first.body.next_seq)
})
it('migrates schema 12 in place and retains originals and summary versions after reopening', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'memory-migration-')), path = join(directory, 'db.sqlite')
  let store = new Store(path)
  try {
    store.cluster.groups.save({ id: 'legacy', title: '旧任务', goal: '旧要求', owner: 'owner', version: 1, stage: 'planning',
      trigger_id: 'legacy-trigger', ticket_ids: [], created_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    store.db.exec('DROP TABLE cluster_memory_entry; DROP TABLE cluster_memory_summary; DROP TABLE cluster_memory_job')
    store.set('schema', 12); store.close(); store = new Store(path)
    const memory = new TaskMemory(store); memory.seed('legacy')
    const original = memory.view('legacy', 'owner').entries[0]!
    const job = memory.compact('legacy', { expected_version: 1 }, { actor: 'owner', idempotency_key: 'legacy-summary' })!
    const settings = new ClusterSettings(store)
    await memory.run(job.id, { run: summarise }, settings.reasoning(settings.agents()[0]!), new AbortController().signal)
    const summary = store.memory.summaries.latest('legacy', '@master')!
    store.close(); store = new Store(path)
    expect(store.get('schema')).toBe(16)
    expect(store.memory.entries.get(original.seq)).toEqual(original)
    expect(store.memory.summaries.latest('legacy', '@master')).toEqual(summary)
    expect(store.cluster.groups.get('legacy')?.goal).toBe('旧要求')
  } finally {
    store.close()
    if (!directory.startsWith(join(tmpdir(), 'memory-migration-'))) throw new Error('Unexpected temporary directory')
    rmSync(directory, { recursive: true, force: true })
  }
})

it('allows a completed source to hand its results to a still-open dependent ticket', async () => {
  const id = await create(), [source, target] = await tickets(id), memory = host!.orchestrator.memory
  const entries = memory.note(id, { expected_version: detail(id).task.version, ticket_id: source, text: '完成研究：准确引用原文。' }, identity('complete-source'))
  const ticket = host!.store.tickets.get(source!)!
  ticket.ended = { at: new Date().toISOString(), by: 'executor', outcome: 'completed' }; host!.store.tickets.save(ticket)
  const job = memory.handoff(id, { expected_version: detail(id).task.version, source_ticket_id: source, target_ticket_id: target, source_ids: entries.map(entry => entry.seq) }, identity('after-complete'))
  await memory.run(job.id, { run: summarise }, config(), new AbortController().signal)
  expect(host!.store.memory.jobs.get(job.id)?.state).toBe('completed')
  expect(JSON.stringify(memory.forTicket(target!))).toContain('准确引用原文')
})
it('marks a queued handoff stale before invoking the model after a plan revision', async () => {
  const id = await create(), [source, target] = await tickets(id), memory = host!.orchestrator.memory
  const entry = memory.note(id, { expected_version: detail(id).task.version, ticket_id: source, text: '旧计划资料' }, identity('old-plan'))[0]!
  const job = memory.handoff(id, { expected_version: detail(id).task.version, source_ticket_id: source, target_ticket_id: target, source_ids: [entry.seq] }, identity('old-handoff'))
  const queued = host!.engine.requestTaskPlan(id, { expected_version: detail(id).task.version, feedback: '改计划' }, identity('revise-plan'))
  const changed = host!.engine.saveTaskPlan(id, { expected_version: queued.task.version, goal: '新目标', steps: queued.plan!.steps.map(s => ({ ...s, acceptance: '替换旧工作项' })) }, identity('save-revision'))
  host!.engine.approveTaskStage(id, { expected_version: changed.task.version, stage: 'plan', decision: 'approve',
    target_hash: changed.pending_plan!.hash, execution_hash: changed.pending_envelope!.hash }, identity('apply-revision'))
  const run = vi.fn<Reasoner['run']>(summarise)
  await memory.run(job.id, { run }, config(), new AbortController().signal)
  expect(host!.store.memory.jobs.get(job.id)?.state).toBe('failed')
  expect(run).not.toHaveBeenCalled()
})
