import { afterEach, expect, it, vi } from 'vitest'
import { clusterHost } from './fixtures/cluster.ts'
import { saveConversationMessage } from '../src/cluster/conversation-store.ts'
import { MEMORY_IDLE_MS } from '../src/cluster/memory-model.ts'
import { referenceEntries } from '../src/cluster/history.ts'
import type { Conversation, ConversationMessage } from '../src/cluster/conversations.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'

let host: ReturnType<typeof clusterHost>
afterEach(() => { host?.close(); vi.restoreAllMocks() })
const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
const run = vi.fn<Reasoner['run']>(async (_role, text) => {
  const input = JSON.parse(text)
  return { thread_id: 'memory', turn_id: crypto.randomUUID(), output: input.purpose === 'memory_compaction'
    ? { items: [...input.previous_summary?.items ?? [], ...input.originals.map((entry: { seq: number; content: string }) =>
      ({ category: 'reference', text: entry.content.slice(0, 200), source_ids: [entry.seq] }))] }
    : { items: [{ topic: '普通聊天规则', category: 'constraint', text: '保留零值，null 未测试。', keywords: ['null'],
      source_ids: input.task_memories.flatMap((item: any) => item.summary.items.flatMap((item: any) => item.source_ids)) }] } }
})
function chat(length = 5000, project: string | null = 'fixture-project', owner = 'local-owner', overrides: Partial<ConversationMessage> = {}) {
  const at = new Date().toISOString(), id = crypto.randomUUID()
  const project_id = project ?? undefined
  const conversation: Conversation = { id, owner, project_id, title: '普通聊天数据规则', created_at: at, updated_at: at, next_seq: 1 }
  host.store.set('master-chat:' + id, conversation)
  const message: ConversationMessage = { id: crypto.randomUUID(), conversation_id: id, seq: 1, text: '问'.repeat(length - 8), reply: '零值保留null',
    attachment_ids: [], state: 'replied', created_at: at, replied_at: at, ...overrides }
  saveConversationMessage(host.store, message)
  if (!project_id || host.store.cluster.projects.get(project_id)?.owner === owner) host.orchestrator.projectMemory.queue(id)
  return { conversation, message }
}
it('uses the chosen 5000-character threshold and six idle hours before extracting ordinary chat memory', async () => {
  run.mockClear(); host = clusterHost({ run })
  const short = chat(4999), eligible = chat(5000)
  host.orchestrator.maintainMemory(Date.now() + MEMORY_IDLE_MS - 1000)
  expect(run).not.toHaveBeenCalled(); expect(host.store.memory.jobs.list()).toEqual([])
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.orchestrator.maintainMemory()
  await vi.waitFor(() => expect(host.store.memory.jobs.list(eligible.conversation.id).find(job => job.archive)?.state).toBe('completed'))
  expect(host.store.memory.jobs.list(short.conversation.id)).toEqual([])
  expect(host.store.cluster.groups.list()).toEqual([]); expect(host.store.tickets.list()).toEqual([])
  const view = host.orchestrator.projectMemory.view('fixture-project', 'local-owner')
  expect(view.revision).toBe(1); expect(view.jobs[0]?.state).toBe('completed')
  const count = run.mock.calls.length
  host.orchestrator.maintainMemory(); await new Promise(resolve => setTimeout(resolve, 10))
  expect(run).toHaveBeenCalledTimes(count)
})
it('searches and reads even short ordinary chats without storing derived memory or accepting foreign references', () => {
  host = clusterHost({ run })
  host.store.cluster.projects.add({ id: 'other-project', name: '其他', owner: 'local-owner', created_at: new Date().toISOString() })
  const source = chat(80), foreign = chat(80, 'other-project'), otherOwner = chat(80, 'fixture-project', 'someone-else')
  const current = host.engine.createTaskGroup({ title: '新任务', goal: '参考旧聊天', project_id: 'fixture-project' }, identity()).task
  const found = host.orchestrator.history.query(current.id, current.owner, { action: 'search_history', query: 'null', offset: 0 })
  expect('items' in found && found.items.map(item => item.task_id)).toEqual([source.conversation.id])
  const inspected = host.orchestrator.history.query(current.id, current.owner, { action: 'inspect_history', task_id: source.conversation.id, after_seq: 0 })
  expect('records' in inspected && inspected.records).toHaveLength(2)
  const entries = host.store.memory.entries.list(source.conversation.id)
  expect(referenceEntries(host.store, current, { text: '保留零值', source_task_id: source.conversation.id, source_ids: [entries[1]!.seq] })[0]?.content).toBe('零值保留null')
  expect(() => referenceEntries(host.store, current, { text: '越权', source_task_id: foreign.conversation.id, source_ids: [entries[1]!.seq] })).toThrow()
  expect(() => referenceEntries(host.store, current, { text: '越权', source_task_id: otherOwner.conversation.id, source_ids: [entries[1]!.seq] })).toThrow()
  expect(() => referenceEntries(host.store, current, { text: '错号', source_task_id: source.conversation.id, source_ids: host.store.memory.entries.list(foreign.conversation.id).map(entry => entry.seq) })).toThrow()
  expect(host.store.memory.jobs.list()).toEqual([])
})
it('backfills existing chat originals and idle candidates without model calls, duplication or invented tasks', async () => {
  run.mockClear(); host = clusterHost({ run })
  const old = chat(), id = old.conversation.id
  host.store.db.prepare('DELETE FROM cluster_memory_entry WHERE group_id=?').run(id)
  host.store.delete('master-chat-memory-index:' + id); host.store.delete('cluster-memory-candidate:' + id)
  host.orchestrator.projectMemory.recover()
  const sources = host.store.memory.entries.list(id)
  expect(sources).toHaveLength(2); expect(host.store.get('cluster-memory-candidate:' + id)).toBeTruthy()
  host.orchestrator.projectMemory.recover()
  expect(host.store.memory.entries.list(id)).toEqual(sources)
  expect(host.store.memory.jobs.list()).toEqual([]); expect(run).not.toHaveBeenCalled()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.orchestrator.maintainMemory()
  await vi.waitFor(() => expect(host.store.memory.jobs.list(id).find(job => job.archive)?.state).toBe('completed'))
  expect(host.store.cluster.groups.list()).toEqual([])
})
it('never derives memory from an unassigned, unanswered or still-active conversation', () => {
  host = clusterHost({ run })
  const unassigned = chat(6000, null), unanswered = chat(6000, 'fixture-project', 'local-owner', { state: 'failed', reply: undefined })
  expect(host.orchestrator.projectMemory.queue(unanswered.conversation.id, true)).toBeUndefined()
  const active = chat(6000)
  saveConversationMessage(host.store, { ...active.message, id: crypto.randomUUID(), seq: 2, state: 'queued', text: '下一条尚未处理', reply: undefined })
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.orchestrator.maintainMemory()
  for (const item of [unassigned, unanswered, active]) expect(host.store.memory.jobs.list(item.conversation.id)).toEqual([])
})
it.each(['memory_compaction', 'project_memory_consolidation'])('rejects a late %s result after new chat activity', async purpose => {
  let finish!: (value: Awaited<ReturnType<Reasoner['run']>>) => void, input = ''
  host = clusterHost({ run: async (...args) => {
    if (JSON.parse(args[1]).purpose === purpose) { input = args[1]; return new Promise(resolve => { finish = resolve }) }
    return run(...args)
  } })
  const source = chat(), id = source.conversation.id
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.orchestrator.maintainMemory(); await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  host.store.set('master-chat:' + id, { ...source.conversation, next_seq: 2, updated_at: new Date(Date.now()).toISOString() })
  saveConversationMessage(host.store, { ...source.message, id: crypto.randomUUID(), seq: 2, state: 'queued', text: '新的限制', reply: undefined })
  finish(await run('orchestrator', input, {}, new AbortController().signal))
  await vi.waitFor(() => expect(host.store.memory.jobs.list(id).find(job => job.archive)?.state).toBe('cancelled'))
  expect(host.orchestrator.projectMemory.view('fixture-project', 'local-owner').revision).toBe(0)
  if (purpose === 'memory_compaction') expect(host.store.memory.summaries.latest(id, '@master')).toBeUndefined()
})
it('keeps failed generations from retrying automatically and allows an explicit retry of a long chat', async () => {
  let fail = true
  const calls = vi.fn<Reasoner['run']>(async (...args) => { if (fail) throw new Error('offline'); return run(...args) })
  host = clusterHost({ run: calls }); const { conversation } = chat()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.orchestrator.maintainMemory()
  await vi.waitFor(() => expect(host.store.memory.jobs.list(conversation.id).find(job => job.archive)?.state).toBe('failed'))
  host.orchestrator.maintainMemory(); await new Promise(resolve => setTimeout(resolve, 10))
  expect(calls).toHaveBeenCalledOnce(); expect(host.store.memory.entries.list(conversation.id)).toHaveLength(2)
  fail = false; host.orchestrator.projectMemory.queue(conversation.id, true)
  await vi.waitFor(() => expect(host.store.memory.jobs.list(conversation.id).findLast(job => job.archive)?.state).toBe('completed'))
})
it('defers ordinary-chat extraction on cached low quota and keeps short chats below the threshold even on retry', () => {
  host = clusterHost({ run }); chat()
  const short = chat(4999)
  expect(host.orchestrator.projectMemory.queue(short.conversation.id, true)).toBeUndefined()
  host.store.set('cluster-memory-quota:codex', { runtimes: ['codex_app_server'], limits: [{ remaining_percent: 24 }] })
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.orchestrator.maintainMemory(); expect(host.store.memory.jobs.list()).toEqual([])
})
it('batches a long conversation with settled project tasks and preserves conversation source references', async () => {
  run.mockClear(); host = clusterHost({ run }); const source = chat()
  const task = host.engine.createTaskGroup({ title: '正式任务', goal: '保留零值', project_id: 'fixture-project' }, identity()).task
  host.store.cluster.groups.save({ ...task, stage: 'replied' })
  host.orchestrator.memory.record(task.id, { scope: '', key: 'reply', kind: 'agent.reply', actor: 'orchestrator', trust: 'context', content: '任务答复'.repeat(40) })
  host.orchestrator.projectMemory.queue(task.id)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.orchestrator.maintainMemory()
  await vi.waitFor(() => expect(host.store.memory.jobs.list(source.conversation.id).find(job => job.archive)?.state).toBe('completed'))
  expect(run.mock.calls.filter(call => JSON.parse(call[1]).purpose === 'project_memory_consolidation')).toHaveLength(1)
  const found = host.orchestrator.projectMemory.search('fixture-project', 'local-owner', 'null')
  expect(found[0]?.sources.map(item => item.source_task_id)).toContain(source.conversation.id)
  const handbook = host.orchestrator.projectMemory.file('fixture-project', 'local-owner', 'MEMORY.md').content
  expect(handbook).toContain('conversation/' + source.conversation.id + '#'); expect(handbook).toContain('task/' + task.id + '#')
})
it('validates ordinary-chat references again at plan save and worker creation', () => {
  host = clusterHost({ run }); const source = chat(80), entry = host.store.memory.entries.list(source.conversation.id)[1]!
  const task = host.engine.createTaskGroup({ title: '引用聊天', goal: '只参考选定规则', project_id: 'fixture-project' }, identity()).task
  let detail = host.engine.saveTaskPlan(task.id, { expected_version: task.version, steps: [{ id: 'one', role: 'analyst', title: '核对', acceptance: '保留零值', depends_on: [],
    references: [{ text: '零值保留', source_task_id: source.conversation.id, source_ids: [entry.seq] }] }] }, identity())
  detail = host.engine.approveTaskStage(task.id, { expected_version: detail.task.version, stage: 'plan', target_hash: detail.plan!.hash, decision: 'approve' }, identity())
  detail = host.engine.saveTaskEnvelope(task.id, { expected_version: detail.task.version, runtime: 'codex_app_server', working_directory: 'C:\\Projects\\chat-memory', tools: [], max_workers: 1, external_data: '合成文本' }, identity())
  detail = host.engine.approveTaskStage(task.id, { expected_version: detail.task.version, stage: 'execution', target_hash: detail.envelope!.hash, decision: 'approve' }, identity())
  const ticket = detail.work_items[0]!
  const context = host.orchestrator.memory.forTicket(ticket.id)
  expect(JSON.stringify(context)).toContain(source.conversation.id)
  expect(() => host.orchestrator.memory.originalForTicket(ticket.id, entry.seq)).toThrow()
  expect(host.store.cluster.groups.list()).toHaveLength(1)
})
it('retains ordinary-chat memory on archive and purges all its indexes and jobs on permanent deletion', async () => {
  host = clusterHost({ run }); const source = chat()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.orchestrator.maintainMemory()
  await vi.waitFor(() => expect(host.store.memory.jobs.list(source.conversation.id).find(job => job.archive)?.state).toBe('completed'))
  const key = () => ({ 'idempotency-key': crypto.randomUUID() })
  expect((await host.request('DELETE', 'projects/fixture-project', { expected_version: 1 }, key())).status).toBe(200)
  expect(host.store.memory.entries.list(source.conversation.id)).toHaveLength(2)
  expect((await host.request('DELETE', 'projects/fixture-project/permanent', { expected_version: 2, confirm_name: '测试项目' }, key())).status).toBe(200)
  expect(host.store.memory.entries.list(source.conversation.id)).toEqual([])
  expect(host.store.memory.summaries.list(source.conversation.id)).toEqual([])
  expect(host.store.memory.jobs.list(source.conversation.id)).toEqual([])
  expect(host.store.get('cluster-memory-candidate:' + source.conversation.id)).toBeUndefined()
  expect(host.store.get('master-chat-memory-index:' + source.conversation.id)).toBeUndefined()
})
it('retries an eligible failed conversation through the owner API once and rejects stale or foreign requests', async () => {
  let fail = true
  host = clusterHost({ run: async (...args) => { if (fail) throw new Error('offline'); return run(...args) } })
  const source = chat(), short = chat(4999), id = source.conversation.id
  const path = `conversations/${id}/memory/retry`, revision = () => host.store.get<number>('master-chat-revision:' + id)!
  const headers = (key: string = crypto.randomUUID()) => ({ 'idempotency-key': key })
  expect((await host.request('POST', path, { expected_revision: revision() }, headers())).status).toBe(409)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.orchestrator.maintainMemory()
  await vi.waitFor(() => expect(host.store.memory.jobs.list(id).find(job => job.archive)?.state).toBe('failed'))
  expect((await host.request('POST', path, { expected_revision: 0 }, headers())).status).toBe(409)
  expect((await host.request('POST', `conversations/${short.conversation.id}/memory/retry`, { expected_revision: 1 }, headers())).status).toBe(409)
  expect(() => host.orchestrator.projectMemory.retryConversation(id, { expected_revision: revision() }, { actor: 'foreign', idempotency_key: 'foreign' })).toThrow()
  fail = false
  const key = headers('retry-one'), body = { expected_revision: revision() }
  const first = await host.request('POST', path, body, key), second = await host.request('POST', path, body, key)
  expect(first.status).toBe(200); expect(first.body.job.id).toBe(second.body.job.id)
  await vi.waitFor(() => expect(host.store.memory.jobs.get(first.body.job.id)?.state).toBe('completed'))
  expect((await host.request('POST', path, { expected_revision: revision() + 1 }, key)).status).toBe(409)
})
it('lets a new ordinary-chat master search and read prior chat originals using the host history loop', async () => {
  let sourceId = ''
  const history: any[] = [] // Simulate history already retained by the resumed native session.
  const calls = vi.fn<Reasoner['run']>(async (_role, text) => {
    const input = JSON.parse(text)
    history.push(...input.history_results ?? [])
    const output = !history.length ? { action: 'search_history', query: 'null', offset: 0 }
      : history.length === 1 ? { action: 'read_history', task_id: sourceId, source_ids: [history[0].result.items[0].reports.find((entry: any) => entry.kind === 'agent.reply').seq] }
        : { title: '复用旧聊天', reply: history[1].result.entries[0].content }
    return { thread_id: 'history-loop', turn_id: crypto.randomUUID(), output }
  })
  host = clusterHost({ run: calls }); sourceId = chat(80).conversation.id
  const response = await host.request('POST', 'conversations', { project_id: 'fixture-project', text: '查一下以前的数据规则' }, { 'idempotency-key': crypto.randomUUID() })
  const id = response.body.conversation.id
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('replied'))
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.reply).toBe('零值保留null')
  expect(calls).toHaveBeenCalledTimes(3); expect(host.store.cluster.groups.list()).toEqual([])
})
it('keeps linked conversation sources readable but avoids a second archive after promotion to a task', () => {
  host = clusterHost({ run }); const source = chat(), current = chat(80)
  const task = host.engine.createTaskGroup({ title: '已转计划', goal: '正式计划', project_id: 'fixture-project' }, identity()).task
  host.store.set('master-chat:' + source.conversation.id, { ...source.conversation, task_id: task.id })
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.orchestrator.maintainMemory()
  expect(host.store.memory.jobs.list(source.conversation.id)).toEqual([])
  const found = host.orchestrator.history.query(current.conversation.id, 'local-owner', { action: 'search_history', query: 'null', offset: 0 })
  expect('items' in found && found.items).toEqual([])
  const entries = host.store.memory.entries.list(source.conversation.id)
  expect(referenceEntries(host.store, current.conversation, { text: '已有来源', source_task_id: source.conversation.id, source_ids: [entries[1]!.seq] })).toHaveLength(1)
})
it('pages mixed ordinary-chat and task history without duplicate or foreign cards', () => {
  host = clusterHost({ run })
  const current = chat(80)
  const sources = Array.from({ length: 7 }, () => chat(80).conversation.id)
  const task = host.engine.createTaskGroup({ title: 'null 的任务', goal: '同项目资料', project_id: 'fixture-project' }, identity()).task
  const ids: string[] = []
  let offset: number | null = 0
  do {
    const result = host.orchestrator.history.query(current.conversation.id, 'local-owner', { action: 'search_history', query: 'null', offset })
    if (!('items' in result)) throw new Error('Expected search cards')
    ids.push(...result.items.map(item => item.task_id)); offset = result.next_offset
  } while (offset !== null)
  expect(ids.sort()).toEqual([...sources, task.id].sort())
  expect(new Set(ids).size).toBe(ids.length)
})
