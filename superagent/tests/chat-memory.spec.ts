import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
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
const headers = () => ({ 'idempotency-key': crypto.randomUUID() })
function deletion(id: string) {
  const item = host.orchestrator.conversations.list('local-owner').find(chat => chat.id === id)!
  return { expected_token: item.delete_token! }
}

it('deletes just one unassigned chat and its local data, without reading or rewriting project memory', async () => {
  run.mockClear()
  host = clusterHost({ run })
  const a = chat(80, null), other = chat(80, null), project = chat(80)
  const keep = [other, project].map(({ conversation }) => host.store.memory.entries.list(conversation.id))
  const id = a.conversation.id, path = 'conversations/' + id
  const uploaded = await host.request('POST', 'attachments', { name: 'notes.txt', data: Buffer.from('isolated').toString('base64') }, headers())
  host.store.cluster.attachments.bind([uploaded.body.id], id, a.conversation.owner)
  const projectKey = 'cluster-project-memory:fixture-project'
  host.store.set(projectKey, { marker: 'untouched' })
  host.store.set('cluster-runtime-session:' + id + ':master:binding', { thread_id: 'isolated' })
  host.store.set('consultation:' + id + ':worker', { id: 'worker', state: 'completed', created_at: a.message.created_at })
  const h = headers(), body = deletion(id)
  const result = await host.request('DELETE', path, body, h)
  expect(result).toEqual({ status: 200, body: { deleted: id } })
  expect(await host.request('DELETE', path, body, h)).toEqual(result)
  expect((await host.request('GET', path)).status).toBe(404)
  expect((await host.request('POST', path + '/messages', { text: '已删除' }, headers())).status).toBe(404)
  expect(host.store.cluster.attachments.list(id, a.conversation.owner)).toEqual([])
  for (const prefix of ['master-chat-message:', 'assistant-message:', 'output-input:', 'cluster-runtime-session:', 'consultation:'])
    expect(host.store.keys(prefix + id + ':')).toEqual([])
  expect(host.store.memory.entries.list(id)).toEqual([])
  expect(host.store.get(projectKey)).toEqual({ marker: 'untouched' })
  expect([other, project].map(({ conversation }) => host.store.memory.entries.list(conversation.id))).toEqual(keep)
  expect(run).not.toHaveBeenCalled()
})

it('rejects deletion during an unassigned reply, after project assignment or by another owner', async () => {
  host = clusterHost()
  const a = chat(80, null), id = a.conversation.id, path = 'conversations/' + id
  const body = deletion(id)
  expect(() => host.orchestrator.deleteConversation(id, body, { ...identity(), actor: 'someone-else' })).toThrow()
  saveConversationMessage(host.store, { ...a.message, state: 'running' })
  expect((await host.request('DELETE', path, deletion(id), headers())).status).toBe(409)
  saveConversationMessage(host.store, a.message)
  const beforeMove = deletion(id)
  host.orchestrator.conversations.assignProject(id, 'fixture-project', a.conversation.owner)
  expect((await host.request('DELETE', path, beforeMove, headers())).status).toBe(409)
  expect((await host.request('GET', path)).body.conversation.project_id).toBe('fixture-project')
})

it('removes legacy standalone chat memory even when no projects exist, and prevents recovery from reindexing it', async () => {
  host = clusterHost(undefined, false)
  const created = await host.request('POST', 'task-groups', { goal: '旧版普通对话' }, headers())
  const id = created.body.task.id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('replied'))
  expect(host.store.memory.entries.list(id).length).toBeGreaterThan(0)
  expect((await host.request('DELETE', 'conversations/' + id, deletion(id), headers())).status).toBe(200)
  host.orchestrator.memory.seed(id)
  host.orchestrator.recover()
  expect(host.store.cluster.groups.get(id)?.deleted_at).toBeTruthy()
  expect(host.store.memory.entries.list(id)).toEqual([])
  expect((await host.request('GET', 'conversations')).body.items).toEqual([])
  expect(host.store.cluster.projects.list()).toEqual([])
})

it('forgets only the selected sources including mixed claims, preserving peers in one completed batch without another call', async () => {
  const model = vi.fn<Reasoner['run']>(async (...args) => {
    const request = JSON.parse(args[1])
    if (request.purpose === 'memory_compaction') return run(...args)
    const item = (text: string, source_ids: number[]) => ({ topic: text, text, category: 'constraint', keywords: [text], source_ids })
    const [left, right] = request.task_memories.map((row: any) => row.summary.items[0].source_ids[0])
    return { thread_id: 'fake', turn_id: 'fake', output: { items: [item('单一来源', [left]), item('混合判断', [left, right]), item('保留来源', [right])] } }
  })
  host = clusterHost({ run: model })
  const a = chat().conversation, b = chat().conversation
  const project = a.project_id!, memory = host.orchestrator.projectMemory
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.orchestrator.maintainMemory()
  await vi.waitFor(() => expect(memory.view(project, a.owner).jobs[0]?.state).toBe('completed'))
  const job = memory.view(project, a.owner).jobs[0]!
  const [target, keep] = job.task_ids!
  expect([target, keep].sort()).toEqual([a.id, b.id].sort())
  const otherEntries = host.store.memory.entries.list(keep!)
  const before = memory.view(project, a.owner), root = before.directory
  const files = before.files.filter(item => item.path.startsWith('rollout_summaries/')).map(row => join(root, row.path))
  const removed = files.find(path => readFileSync(path, 'utf8').includes(target!))!
  expect(files.length).toBe(2)
  const calls = model.mock.calls.length, body = deletion(target!), h = headers(), path = 'conversations/' + target
  const result = await host.request('DELETE', path, body, h)
  expect(result).toEqual({ status: 200, body: { deleted: target } })
  expect(await host.request('DELETE', path, body, h)).toEqual(result)
  expect((await host.request('GET', path)).status).toBe(404)
  expect(existsSync(removed)).toBe(false)
  expect(existsSync(files.find(path => path !== removed)!)).toBe(true)
  expect(memory.search(project, a.owner, '混合判断')).toEqual([])
  expect(memory.search(project, a.owner, '单一来源')).toEqual([])
  expect(memory.search(project, a.owner, '保留来源')).toHaveLength(1)
  expect(memory.view(project, a.owner).revision).toBe(before.revision + 1)
  expect(memory.view(project, a.owner).jobs).toMatchObject([{ task_ids: [keep], state: 'completed' }])
  for (const file of memory.view(project, a.owner).files) expect(readFileSync(join(root, file.path), 'utf8')).not.toContain(target!)
  expect(host.store.memory.entries.list(keep!)).toEqual(otherEntries)
  expect(host.store.memory.summaries.list(target!)).toEqual([])
  expect(host.store.memory.jobs.list(target!)).toEqual([])
  expect(host.store.keys('assistant-message:' + target + ':')).toEqual([])
  memory.recover(); host.orchestrator.maintainMemory()
  expect(host.store.memory.entries.list(target!)).toEqual([])
  expect(host.store.get('cluster-memory-candidate:' + target)).toBeUndefined()
  expect(model).toHaveBeenCalledTimes(calls)
})

it('rejects stale, cross-origin and active deletions and rolls back history removal if the command fails', async () => {
  host = clusterHost()
  const { conversation: a, message } = chat(80), current = chat(80).conversation
  const path = 'conversations/' + a.id, old = deletion(a.id)
  expect((await host.request('DELETE', path, old)).status).toBe(400)
  expect((await host.request('DELETE', path, old, { ...headers(), origin: 'https://other.example' })).status).toBe(403)
  expect(() => host.orchestrator.deleteConversation(a.id, old, { ...identity(), actor: 'other' })).toThrow()
  saveConversationMessage(host.store, { ...message, state: 'running' })
  expect((await host.request('DELETE', path, old, headers())).status).toBe(409)
  expect((await host.request('DELETE', path, deletion(a.id), headers())).status).toBe(409)
  saveConversationMessage(host.store, message)
  const body = deletion(a.id)
  host.store.db.exec("CREATE TEMP TRIGGER refuse_delete BEFORE INSERT ON kv WHEN NEW.key GLOB 'master-chat-command:*' BEGIN SELECT RAISE(ABORT,'test'); END")
  expect((await host.request('DELETE', path, body, headers())).status).toBe(500)
  expect(host.store.memory.entries.list(a.id)).toHaveLength(2)
  expect((await host.request('GET', path)).status).toBe(200)
  host.store.db.exec('DROP TRIGGER refuse_delete')
  expect((await host.request('DELETE', path, body, headers())).status).toBe(200)
  expect(host.orchestrator.history.query(current.id, current.owner, { action: 'search_history', query: 'null', offset: 0 })).toMatchObject({ items: [] })
  expect(() => host.orchestrator.history.query(current.id, current.owner, { action: 'inspect_history', task_id: a.id, after_seq: 0 })).toThrow()
})

it('deletes a promoted conversation and the stopped task together, without backfilling either', async () => {
  host = clusterHost()
  const { conversation } = chat(80)
  const old = deletion(conversation.id), path = 'conversations/' + conversation.id
  const promoted = await host.request('POST', path + '/plan', { text: '核对资料' }, headers())
  expect(promoted.status).toBe(200)
  const task = promoted.body.conversation.task_id
  expect((await host.request('DELETE', path, old, headers())).status).toBe(409)
  await vi.waitFor(() => expect(host.store.cluster.groups.get(task)?.planning?.state).not.toBe('queued'))
  await vi.waitFor(() => expect(host.store.cluster.groups.get(task)?.planning?.state).not.toBe('running'))
  expect((await host.request('DELETE', path, deletion(conversation.id), headers())).status).toBe(409)
  host.engine.stopTaskGroup(task, { expected_version: host.store.cluster.groups.get(task)!.version }, identity())
  expect((await host.request('DELETE', path, deletion(conversation.id), headers())).status).toBe(200)
  expect(host.store.cluster.groups.get(task)?.deleted_at).toBeTruthy()
  expect(host.orchestrator.conversations.list('local-owner')).toEqual([])
  host.orchestrator.memory.seed(task)
  expect(host.store.memory.entries.list(task)).toEqual([])
  expect(host.store.memory.entries.list(conversation.id)).toEqual([])
})

it('refuses an active consolidation and removes queued memory before it can run or recover', async () => {
  run.mockClear()
  host = clusterHost({ run })
  const a = chat().conversation, id = a.id, body = deletion(id)
  const job = { id: crypto.randomUUID(), task_group_id: id, kind: 'project' as const, scope: '@project', state: 'running' as const,
    archive: true, task_ids: [id], source_ids: [], input_hash: 'fixture', created_at: a.created_at }
  host.store.memory.jobs.save(job)
  expect((await host.request('DELETE', 'conversations/' + id, body, headers())).status).toBe(409)
  expect(host.store.memory.entries.list(id)).toHaveLength(2)
  host.store.memory.jobs.save({ ...job, state: 'queued' })
  expect((await host.request('DELETE', 'conversations/' + id, body, headers())).status).toBe(200)
  host.orchestrator.recover()
  expect(host.store.memory.jobs.get(job.id)).toBeUndefined()
  expect(host.store.memory.entries.list(id)).toEqual([])
  expect(run).not.toHaveBeenCalled()
})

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
