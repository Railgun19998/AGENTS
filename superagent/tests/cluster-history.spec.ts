import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { TaskProjects } from '../src/cluster/projects.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { clusterHost } from './fixtures/cluster.ts'

let host: ReturnType<typeof clusterHost> | undefined
afterEach(() => { host?.close(); host = undefined })
const owner = (key = crypto.randomUUID()) => ({ actor: 'local-owner', idempotency_key: key })
const headers = () => ({ 'idempotency-key': crypto.randomUUID() })
const result = (output: unknown) => ({ output: { response: output }, thread_id: 'history-master', turn_id: crypto.randomUUID() })
function old(projectId?: string, text = '本批数据有 3 行数据缺少单位，需要核对。', title = '数据检查') {
  const d = host!.engine.createTaskGroup({ title, goal: '检查这批数据', project_id: projectId }, owner())
  const entries = host!.orchestrator.memory.record(d.task.id, { scope: '', key: 'report', kind: 'worker.report', actor: 'runtime', trust: 'context', content: text })
  host!.store.cluster.groups.save({ ...d.task, stage: 'completed' })
  return { id: d.task.id, entries }
}
function scope() {
  host!.store.cluster.projects.add({ id: 'project-b', name: '项目乙', owner: 'local-owner', created_at: new Date().toISOString() })
  return { a: old('fixture-project'), b: old('project-b', '乙项目的 12 行温度数据已完整，单位 K。') }
}
async function settled(id: string) {
  await vi.waitFor(() => expect(['completed', 'failed']).toContain(host!.store.cluster.groups.get(id)?.planning?.state))
  return host!.engine.taskGroup(id, 'local-owner')
}
function approve(id: string) {
  let d = host!.engine.taskGroup(id, 'local-owner')
  d = host!.engine.approveTaskStage(id, { expected_version: d.task.version, stage: 'plan', target_hash: d.plan!.hash, decision: 'approve' }, owner())
  d = host!.engine.saveTaskEnvelope(id, { expected_version: d.task.version, runtime: 'codex_app_server', working_directory: 'C:\\Projects\\history-test', tools: [], external_data: '隔离文本', max_workers: 1 }, owner())
  return host!.engine.approveTaskStage(id, { expected_version: d.task.version, stage: 'execution', target_hash: d.envelope!.hash, decision: 'approve' }, owner())
}

it('runs the complete master search/read/plan/worker handoff with same-title tasks isolated by project', async () => {
  const history: any[] = [] // A native runtime retains the prior query responses in its transcript.
  const run = vi.fn(async (_role: string, input: string, schema: Record<string, unknown>) => {
    // The host accepts historical plans without stage contracts. Existing required keys stay strict.
    expect(schema.type).toBe('object')
    const check = (value: unknown): void => {
      if (!value || typeof value !== 'object') return
      const node = value as Record<string, any>
      expect(node.oneOf).toBeUndefined()
      if (node.properties) {
        const optional = node.properties.action?.const === 'emit_user_message' ? ['blocks', 'revision', 'state']
          : node.properties.depends_on ? ['phase', 'acceptance_items', 'requires_acceptance', 'reference_artifact_ids', 'duty', 'exclusive_resources']
          : node.properties.outcome && node.properties.id ? ['required_environment', 'defer']
          : node.properties.action?.const === 'read_history' ? ['blocks', 'offset', 'limit'] : ['blocks']
        if (node.properties.depends_on) expect(node.properties.reference_artifact_ids).toMatchObject({ type: 'array', maxItems: 100 })
        expect(node.required).toEqual(Object.keys(node.properties).filter(key => !optional.includes(key)))
      }
      for (const [key, child] of Object.entries(node)) if (key !== 'blocks') { if (Array.isArray(child)) child.forEach(check); else check(child) }
    }
    check(schema)
    const text = JSON.parse(input)
    history.push(...text.history_results ?? [])
    if (!history.length) return result({ action: 'search_history', query: '数据', offset: 0 })
    if (history.length === 1) {
      const card = history[0].result.items[0]
      expect(card.title).toBe('数据检查'); expect(card.status).toBe('completed')
      return result({ action: 'read_history', task_id: card.task_id, source_ids: [card.reports.find((r: { kind: string }) => r.kind === 'worker.report').seq] })
    }
    const original = history[1].result.entries[0]
    return result({ title: '本批数据报告', steps: [
      { id: 'report', role: 'document_builder', title: '撰写报告', acceptance: '核对这 3 行缺少单位的数据后再引用', depends_on: [],
        references: [{ text: '3 行数据缺少单位，写报告前需要核对，不得推断单位。', source_task_id: original.task_group_id, source_ids: [original.seq] }] },
      { id: 'other', role: 'verifier', title: '核对版式', acceptance: '版式一致', depends_on: [] },
    ] })
  })
  host = clusterHost({ run }); const { a, b } = scope()
  const response = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '用这批数据写报告', mode: 'plan' }, headers())
  const d = await settled(response.body.task.id)
  expect(d.task.planning?.state, JSON.stringify(d.task.planning)).toBe('completed'); expect(run).toHaveBeenCalledTimes(3)
  expect(run.mock.calls.map(call => JSON.parse(call[1]).history_results?.length ?? 0)).toEqual([0, 1, 1])
  expect(run.mock.calls[0]![1]).not.toContain(a.entries[0]!.content)
  expect(run.mock.calls.every(call => !call[1].includes(b.entries[0]!.content))).toBe(true)
  const ready = approve(d.task.id), worker = ready.work_items.find(item => item.role === 'document_builder')!, other = ready.work_items.find(item => item.role === 'verifier')!
  const context = host.orchestrator.memory.forTicket(worker.id)
  expect(JSON.stringify(context)).toContain('3 行数据缺少单位')
  expect(JSON.parse(context.recent.find(entry => entry.kind === 'history.reference')!.content)).toMatchObject({ source_task_id: a.id, source_ids: [a.entries[0]!.seq] })
  expect(JSON.stringify(host.orchestrator.memory.forTicket(other.id))).not.toContain(a.id)
  expect(() => host!.orchestrator.memory.originalForTicket(worker.id, a.entries[0]!.seq)).toThrow('当前任务')
  expect(ready.work_items.every(item => item.attempts === 0)).toBe(true)
  expect(host.store.memory.jobs.list()).toEqual([])
})

it('keeps five history query audits while sending each result only once across six native planning calls', async () => {
  const run = vi.fn(async (_role: string, input: string) => {
    const results = JSON.parse(input).history_results ?? []
    expect(results).toHaveLength(run.mock.calls.length === 1 ? 0 : 1)
    return result(run.mock.calls.length <= 5 ? { action: 'search_history', query: '数据', offset: 0 }
      : { title: '完成规划', steps: [{ id: 'one', role: 'analyst', title: '检查数据', acceptance: '保留零值和缺失值', depends_on: [] }] })
  })
  host = clusterHost({ run }); old('fixture-project')
  const response = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '检查旧数据', mode: 'plan' }, headers())
  const detail = await settled(response.body.task.id)
  expect(detail.task.planning?.state).toBe('completed'); expect(run).toHaveBeenCalledTimes(6)
  expect(host.store.memory.entries.list(detail.task.id).filter(entry => entry.kind === 'history.query')).toHaveLength(5)
  const payloads = run.mock.calls.slice(1).map(call => JSON.parse(call[1]).history_results)
  const full = payloads.flat()
  const actual = payloads.reduce((sum, payload) => sum + JSON.stringify(payload).length, 0)
  const repeated = full.reduce((sum, _result, index) => sum + JSON.stringify(full.slice(0, index + 1)).length, 0)
  expect(actual).toBeLessThan(repeated / 2)
})

it('rejects foreign task IDs, foreign original IDs, forged references and caller-supplied scopes at the server', async () => {
  host = clusterHost(); const { a, b } = scope(), current = old('fixture-project', '当前任务', '报告任务')
  const query = (body: unknown) => host!.request('POST', `task-groups/${current.id}/history/query`, body, headers())
  for (const body of [
    { action: 'read_history', task_id: b.id, source_ids: [b.entries[0]!.seq] },
    { action: 'read_history', task_id: a.id, source_ids: [b.entries[0]!.seq] },
    { action: 'inspect_history', task_id: b.id, after_seq: 0 },
  ]) expect((await query(body)).status).toBe(403)
  expect((await query({ action: 'search_history', query: '数据', offset: 0, project_id: 'project-b' })).status).toBe(400)
  expect((await query({ action: 'search_history', query: '数据', offset: 0, ticket_id: 'worker' })).status).toBe(400)
  const c = host.engine.createTaskGroup({ title: '伪造引用', goal: 'test', project_id: 'fixture-project' }, owner())
  expect(() => host!.engine.saveTaskPlan(c.task.id, { expected_version: 1, steps: [{ id: 'one', role: 'executor', title: 'test', acceptance: 'test', depends_on: [],
    references: [{ text: 'forged', source_task_id: a.id, source_ids: [b.entries[0]!.seq] }] }] }, owner())).toThrow('原文编号')
})

it('preserves legacy tasks and all originals, excludes them until explicit owner assignment, and persists assignment after reopen', async () => {
  host = clusterHost(); const legacy = old(), current = old('fixture-project', '新任务')
  const before = host.store.memory.entries.list(legacy.id)
  const search = () => host!.orchestrator.history.query(current.id, 'local-owner', { action: 'search_history', query: '数据', offset: 0 })
  expect(JSON.stringify(search())).not.toContain(legacy.id)
  expect(() => host!.orchestrator.history.query(legacy.id, 'local-owner', { action: 'search_history', query: '数据', offset: 0 })).toThrow('指定')
  expect(host.orchestrator.memory.entry(legacy.id, legacy.entries[0]!.seq, 'local-owner')).toEqual(legacy.entries[0])
  const body = { expected_version: 1, project_id: 'fixture-project' }, h = headers()
  const saved = await host.request('PUT', `task-groups/${legacy.id}/project`, body, h)
  expect(saved.status).toBe(200); expect(await host.request('PUT', `task-groups/${legacy.id}/project`, body, h)).toEqual(saved)
  expect(JSON.stringify(search())).toContain(legacy.id)
  expect(host.store.memory.entries.list(legacy.id)).toEqual(before)
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(reopened.cluster.groups.get(legacy.id)?.project_id).toBe('fixture-project'); expect(reopened.memory.entries.list(legacy.id)).toEqual(before) } finally { reopened.close() }
  expect((await host.request('PUT', `task-groups/${legacy.id}/project`, { expected_version: 2, project_id: 'other' }, headers())).status).toBe(409)
})

it('keeps project identity through feedback and queued recovery; new workbench requests require an owned project', async () => {
  host = clusterHost()
  expect((await host.request('POST', 'task-groups', { goal: 'missing project', mode: 'plan' }, headers())).status).toBe(400)
  expect((await host.request('POST', 'task-groups', { project_id: 'other-owner-project', goal: 'wrong project' }, headers())).status).toBe(403)
  const d = host.engine.submitTaskGoal({ project_id: 'fixture-project', goal: '你好' }, owner())
  const worker = new Orchestrator(host.store, host.engine, { run: async () => result({ title: '直接回复', reply: '你好' }) })
  worker.recover(); const first = await settled(d.task.id); worker.close()
  const next = await host.request('POST', `task-groups/${d.task.id}/plan-requests`, { expected_version: first.task.version, feedback: '继续' }, headers())
  expect(next.body.task.project_id).toBe('fixture-project')
  expect((await settled(d.task.id)).task.project_id).toBe('fixture-project')
})

it('does no history query for a self-contained task and queues completion memory separately', async () => {
  const run = vi.fn(async (_role: string, text: string) => {
    const input = JSON.parse(text)
    if (input.purpose === 'memory_compaction') return { ...result(null), output: { items: input.originals.map((entry: { seq: number }) =>
      ({ category: 'reference', text: '独立对话', source_ids: [entry.seq] })) } }
    if (input.purpose === 'project_memory_consolidation') return { ...result(null), output: { items: [] } }
    return result({ title: '简单回复', reply: '你好' })
  })
  host = clusterHost({ run }); scope()
  const history = vi.spyOn(host.orchestrator.history, 'query')
  const d = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '回复你好' }, headers())
  await settled(d.body.task.id)
  expect(host.store.memory.jobs.list(d.body.task.id)).toEqual([])
  host.orchestrator.projectMemory.queue(d.body.task.id, true)
  await vi.waitFor(() => expect(host!.store.memory.jobs.list(d.body.task.id).find(job => job.kind === 'project')?.state).toBe('completed'))
  expect(run.mock.calls.filter(call => !JSON.parse(call[1]).purpose)).toHaveLength(1)
  expect(history).not.toHaveBeenCalled()
  expect(host.store.memory.entries.list(d.body.task.id).filter(entry => entry.kind === 'history.query')).toEqual([])
})

it('returns scope refusals to the master so it can continue without leaking foreign text', async () => {
  let foreign = ''
  const run = vi.fn(async (_role: string, input: string) => JSON.parse(input).history_results?.length
    ? result({ title: '范围受限', reply: '已拒绝其他项目资料。' }) : result({ action: 'inspect_history', task_id: foreign, after_seq: 0 }))
  host = clusterHost({ run }); const { b } = scope(); foreign = b.id
  const d = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '检查历史' }, headers())
  expect((await settled(d.body.task.id)).task.stage).toBe('replied')
  expect(run.mock.calls[1]![1]).toContain('history_scope'); expect(run.mock.calls[1]![1]).not.toContain(b.entries[0]!.content)
})

it('creates project identities idempotently without changing or summarizing historical tasks', async () => {
  host = clusterHost(); const projects = new TaskProjects(host.store), identity = owner()
  const first = projects.create({ name: '项目甲' }, identity)
  expect(projects.create({ name: '项目甲' }, identity)).toEqual(first)
  expect(() => projects.create({ name: '项目乙' }, identity)).toThrow('幂等键')
  expect(host.store.cluster.groups.list()).toEqual([]); expect(host.store.memory.jobs.list()).toEqual([])
})

it('bounds cards and original reads, supports pagination without dropping records, and matches literal search text', () => {
  host = clusterHost(); const source = old('fixture-project'), current = old('fixture-project', '新任务')
  const cards = host.orchestrator.history.query(current.id, 'local-owner', { action: 'search_history', query: '检查', offset: 0 })
  if (!('items' in cards)) throw new Error('No cards')
  expect(cards.items[0]!.reports[0]!.kind).toBe('worker.report')
  for (let n = 0; n < 12; n++) host.orchestrator.memory.record(source.id, { scope: '', key: 'extra:' + n, kind: 'user.note', actor: 'owner', trust: 'user', content: '资料 ' + n })
  const first = host.orchestrator.history.query(current.id, 'local-owner', { action: 'inspect_history', task_id: source.id, after_seq: 0 })
  expect('records' in first).toBe(true)
  if (!('records' in first)) throw new Error('No records')
  expect(first.records).toHaveLength(10)
  const second = host.orchestrator.history.query(current.id, 'local-owner', { action: 'inspect_history', task_id: source.id, after_seq: first.next_seq! })
  if (!('records' in second)) throw new Error('No records')
  expect([...first.records, ...second.records].map(record => record.seq)).toEqual(host.store.memory.entries.list(source.id).map(entry => entry.seq))
  expect(host.orchestrator.history.query(current.id, 'local-owner', { action: 'search_history', query: '%', offset: 0 })).toEqual({ items: [], next_offset: null })
  const large = host.orchestrator.memory.record(source.id, { scope: '', key: 'large', kind: 'user.note', actor: 'owner', trust: 'user', content: 'x'.repeat(30000) })
  expect(() => host!.orchestrator.history.query(current.id, 'local-owner', { action: 'read_history', task_id: source.id, source_ids: large.map(entry => entry.seq) })).toThrow('读取过多')
})

it('retains accepted native reports in existing task memory without querying history or generating project summaries', async () => {
  host = clusterHost()
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '独立数据检查', mode: 'plan' }, headers())
  await settled(created.body.task.id); const d = approve(created.body.task.id), ticket = host.store.tickets.get(d.work_items[0]!.id)!
  ticket.assignments.push({ id: 'synthetic-running', state: 'running', createdAt: new Date().toISOString() }); host.store.tickets.save(ticket)
  const history = vi.spyOn(host.orchestrator.history, 'query')
  host.engine.report(ticket.id, { state: 'progress', summary: '3 行数据缺少单位' })
  const original = host.store.memory.entries.list(d.task.id, ticket.id).find(entry => entry.kind === 'worker.report')!
  expect(JSON.parse(original.content)).toMatchObject({ state: 'progress', summary: '3 行数据缺少单位' })
  expect(original.assignment_id).toBe('synthetic-running')
  expect(history).not.toHaveBeenCalled(); expect(host.store.memory.jobs.list()).toEqual([])
})
