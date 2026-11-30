/** Real persistence and HTTP tests for chats that never enter the task state machine. */
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { clusterHost } from './fixtures/cluster.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
let host: ReturnType<typeof clusterHost>
afterEach(() => host?.close())
const headers = (key: string = crypto.randomUUID()) => ({ 'idempotency-key': key })
const reply = (text = '已记住 0 是实测值。') => ({ thread_id: 'chat-thread', turn_id: 'chat-turn', output: { title: '数值讨论', reply: text } })
async function settled(id: string) {
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages.at(-1)?.state).toBe('replied'))
  return host.orchestrator.conversations.page(id, 'local-owner')
}
it('saves a chat, continues it with exact originals, reopens it and creates no tasks, grants or planning jobs', async () => {
  const run = vi.fn<Reasoner['run']>(async () => reply())
  host = clusterHost({ run }, false)
  const first = await host.request('POST', 'conversations', { text: '0 是实测值；null 表示未测试。' }, headers('first'))
  expect(first.status).toBe(200)
  const id = first.body.conversation.id
  await settled(id)
  await host.request('POST', `conversations/${id}/messages`, { text: '请复述区别' }, headers())
  const page = await settled(id)
  expect(page.messages).toHaveLength(2)
  expect(run.mock.calls[1]![1]).toContain('0 是实测值；null 表示未测试。')
  expect(run.mock.calls[1]![1]).toContain('已记住 0 是实测值。')
  expect(run.mock.calls[1]![4]?.mode).toBe('agent')
  expect(host.store.cluster.groups.list()).toEqual([])
  expect(host.store.memory.jobs.list()).toEqual([])
  expect(host.store.tickets.list()).toEqual([])
  expect(page.conversation).not.toHaveProperty('stage')
  const reopened = new Store(host.store.path)
  try {
    expect(reopened.get('master-chat:' + id)).toEqual(page.conversation)
    expect(reopened.keys('master-chat-message:' + id + ':')).toHaveLength(2)
  } finally { reopened.close() }
})
it('keeps request replays idempotent and rejects changed text, missing keys and cross-origin writes', async () => {
  host = clusterHost()
  const body = { text: '同一条消息' }, first = await host.request('POST', 'conversations', body, headers('same'))
  await settled(first.body.conversation.id)
  expect((await host.request('POST', 'conversations', body, headers('same'))).body.conversation.id).toBe(first.body.conversation.id)
  expect((await host.request('POST', 'conversations', { text: '另一条' }, headers('same'))).status).toBe(409)
  expect((await host.request('POST', 'conversations', body)).status).toBe(400)
  expect((await host.request('POST', 'conversations', body, { ...headers(), origin: 'https://other.example' })).status).toBe(403)
  expect((await host.request('GET', 'conversations')).body.items).toHaveLength(1)
})
it('sorts recent chats by their last exchange and isolates owners and projects', async () => {
  host = clusterHost()
  const a = await host.request('POST', 'conversations', { text: '甲', project_id: 'fixture-project' }, headers())
  await settled(a.body.conversation.id)
  const b = await host.request('POST', 'conversations', { text: '乙' }, headers())
  await settled(b.body.conversation.id)
  await host.request('POST', `conversations/${a.body.conversation.id}/messages`, { text: '甲继续' }, headers())
  await settled(a.body.conversation.id)
  expect((await host.request('GET', 'conversations')).body.items.map((chat: { id: string }) => chat.id)).toEqual([a.body.conversation.id, b.body.conversation.id])
  host.store.set('master-chat:foreign', { id: 'foreign', owner: 'someone-else', title: '私有', next_seq: 0 })
  expect((await host.request('GET', 'conversations/foreign')).status).toBe(404)
  expect((await host.request('POST', 'conversations', { text: '越权', project_id: 'missing' }, headers())).status).toBe(403)
  expect((await host.request('GET', 'conversations')).body.items).toHaveLength(2)
})
it('creates a plan only on explicit promotion, brings context and attachments, and keeps one recent entry', async () => {
  host = clusterHost()
  const uploaded = await host.request('POST', 'attachments', { name: 'notes.txt', data: Buffer.from('Strength=0 means measured').toString('base64') }, headers())
  const first = await host.request('POST', 'conversations', { text: '讨论数据', project_id: 'fixture-project', attachment_ids: [uploaded.body.id] }, headers())
  const id = first.body.conversation.id
  await settled(id)
  expect(host.store.cluster.groups.list()).toEqual([])
  const promoted = await host.request('POST', `conversations/${id}/plan`, { text: '按刚才讨论安排验证', permission_mode: 'auto' }, headers('promote'))
  expect(promoted.status).toBe(200)
  const taskId = promoted.body.conversation.task_id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(taskId)?.stage).toBe('awaiting_plan_approval'))
  expect(host.store.cluster.groups.get(taskId)?.permission_mode).toBe('auto')
  expect(host.store.memory.entries.list(taskId).find(entry => entry.kind === 'conversation.context')?.content).toContain('讨论数据')
  expect(host.store.cluster.attachments.list(taskId, 'local-owner')[0]?.id).toBe(uploaded.body.id)
  expect((await host.request('GET', 'conversations')).body.items).toHaveLength(1)
  await host.request('POST', `conversations/${id}/plan`, { text: '按刚才讨论安排验证', permission_mode: 'auto' }, headers('promote'))
  expect(host.store.cluster.groups.list()).toHaveLength(1)
  expect((await host.request('POST', `conversations/${id}/messages`, { text: '错误入口' }, headers())).status).toBe(409)
  expect(host.engine.taskGroup(taskId, 'local-owner').grant).toBeUndefined()
})
it('can start directly in plan mode or assign an unassigned chat to a project when enabling a plan', async () => {
  host = clusterHost()
  const first = await host.request('POST', 'conversations', { text: '新计划', mode: 'plan', project_id: 'fixture-project' }, headers())
  expect(first.status).toBe(200); expect(first.body.messages).toEqual([])
  expect(first.body.conversation.task_id).toBeTruthy()
  const chat = await host.request('POST', 'conversations', { text: '先讨论' }, headers())
  await settled(chat.body.conversation.id)
  expect((await host.request('POST', `conversations/${chat.body.conversation.id}/plan`, { text: '实施' }, headers())).status).toBe(400)
  expect((await host.request('POST', `conversations/${chat.body.conversation.id}/plan`, { text: '实施', project_id: 'fixture-project' }, headers())).status).toBe(200)
})
it('shows legacy chat records without rewriting them, and continues without new task states', async () => {
  host = clusterHost()
  const original = await host.request('POST', 'task-groups', { goal: '旧对话' }, headers())
  const id = original.body.task.id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('replied'))
  const before = host.store.cluster.groups.get(id)
  expect((await host.request('GET', 'conversations')).body.items[0]).toMatchObject({ id, history_task_id: id })
  await host.request('POST', `conversations/${id}/messages`, { text: '继续旧记录' }, headers())
  await settled(id)
  expect(host.store.cluster.groups.get(id)).toEqual(before)
  expect(host.store.cluster.groups.list()).toHaveLength(1)
})
it('marks interrupted replies visibly, preserves queued messages, and drops late replies after stop', async () => {
  let finish!: (value: ReturnType<typeof reply>) => void
  host = clusterHost({ run: () => new Promise(resolve => { finish = resolve }) })
  const first = await host.request('POST', 'conversations', { text: '正在回复' }, headers()), id = first.body.conversation.id
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  expect((await host.request('POST', `conversations/${id}/plan`, { text: '还不能计划', project_id: 'fixture-project' }, headers())).status).toBe(409)
  await host.request('POST', `conversations/${id}/stop`, {}, headers())
  finish(reply('迟到回复')); await new Promise(resolve => setTimeout(resolve, 0))
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]).toMatchObject({ state: 'cancelled' })
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.reply).toBeUndefined()
  const message = { ...first.body.messages[0], state: 'running' }
  host.store.set('master-chat-message:' + id + ':' + message.id, message)
  host.orchestrator.conversations.recover()
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.error).toContain('中断')
})
it('pages exact original messages without truncating the persisted history', async () => {
  host = clusterHost()
  const first = await host.request('POST', 'conversations', { text: '分页' }, headers()), id = first.body.conversation.id
  await settled(id)
  for (let seq = 2; seq <= 61; seq++) host.store.set('master-chat-message:' + id + ':' + seq, {
    id: String(seq), seq, conversation_id: id, text: '原文' + seq, created_at: new Date().toISOString(), state: 'replied', attachment_ids: [], reply: '答复' + seq,
  })
  const latest = await host.request('GET', `conversations/${id}`)
  expect(latest.body.messages).toHaveLength(50); expect(latest.body.has_older).toBe(true)
  const older = await host.request('GET', `conversations/${id}?before_seq=12`)
  expect(older.body.messages).toHaveLength(11); expect(older.body.messages[0].text).toBe('分页'); expect(older.body.has_older).toBe(false)
  expect((await host.request('GET', `conversations/${id}?before_seq=-1`)).status).toBe(400)
})
it('allows scoped project-history requests without creating a task for the chat', async () => {
  const run = vi.fn<Reasoner['run']>(async (_role, text) => {
    const input = JSON.parse(text)
    return { ...reply(), output: input.history_results?.length ? { response: { title: '历史讨论', reply: '已查到本项目记录。' } }
      : { response: { action: 'search_history', query: '旧记录', offset: 0 } } }
  })
  host = clusterHost({ run })
  host.engine.createTaskGroup({ title: '旧记录', goal: '待核实', project_id: 'fixture-project' }, { actor: 'local-owner', idempotency_key: 'seed' })
  const first = await host.request('POST', 'conversations', { text: '之前的旧记录呢？', project_id: 'fixture-project' }, headers())
  expect((await settled(first.body.conversation.id)).messages[0]?.reply).toContain('本项目')
  expect(run).toHaveBeenCalledTimes(2); expect(host.store.cluster.groups.list()).toHaveLength(1)
})
it('does not stop a later reply when the browser repeats an earlier stop receipt', async () => {
  const finishes: ((value: ReturnType<typeof reply>) => void)[] = [], signals: AbortSignal[] = []
  host = clusterHost({ run: (_role, _text, _schema, signal) => { signals.push(signal); return new Promise(resolve => finishes.push(resolve)) } })
  const first = await host.request('POST', 'conversations', { text: '第一轮' }, headers()), id = first.body.conversation.id
  await vi.waitFor(() => expect(finishes).toHaveLength(1))
  await host.request('POST', `conversations/${id}/stop`, {}, headers('old-stop'))
  finishes[0]!(reply()); await new Promise(resolve => setTimeout(resolve, 0))
  await host.request('POST', `conversations/${id}/messages`, { text: '第二轮' }, headers())
  await vi.waitFor(() => expect(finishes).toHaveLength(2))
  await host.request('POST', `conversations/${id}/stop`, {}, headers('old-stop'))
  expect(signals[1]?.aborted).toBe(false)
  finishes[1]!(reply('第二轮正常完成'))
  expect((await settled(id)).messages[1]?.reply).toBe('第二轮正常完成')
})
it('retains project chats on soft deletion, rejects a busy purge and removes them only on permanent deletion', async () => {
  host = clusterHost()
  const first = await host.request('POST', 'conversations', { text: '项目讨论', project_id: 'fixture-project' }, headers()), id = first.body.conversation.id
  await settled(id)
  await host.request('DELETE', 'projects/fixture-project', { expected_version: 1 }, headers())
  expect((await host.request('GET', `conversations/${id}`)).status).toBe(200)
  const purged = await host.request('DELETE', 'projects/fixture-project/permanent', { expected_version: 2, confirm_name: '测试项目' }, headers())
  expect(purged.status).toBe(200)
  expect((await host.request('GET', 'conversations')).body.items).toEqual([])
  expect(host.store.keys('master-chat-message:')).toEqual([])
})
it('preserves explicitly requested Skill management in chat without creating a task', async () => {
  host = clusterHost({ run: async (_role, text) => {
    const input = JSON.parse(text)
    return { ...reply(), output: input.skill_results?.length ? { response: { title: 'Skill 设置', reply: '已安装。' } }
      : { response: { action: 'install_skill', name: 'zero-check', description: 'Keep zeros', content: 'Keep measured zeros.', expected_version: 0 } } }
  } })
  const first = await host.request('POST', 'conversations', { text: '安装 Skill zero-check，正文 Keep measured zeros.' }, headers())
  await settled(first.body.conversation.id)
  expect((await host.request('GET', 'project-skills')).body.items.some((skill: { name: string }) => skill.name === 'zero-check')).toBe(true)
  expect(host.store.cluster.groups.list()).toEqual([])
})
