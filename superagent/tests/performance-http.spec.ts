/** Real SQLite + HTTP checks for lean task reads and revision-based ordinary chat. */
import { afterEach, expect, it, vi } from 'vitest'
import { clusterHost } from './fixtures/cluster.ts'

let host: ReturnType<typeof clusterHost>
afterEach(() => host?.close())
const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
const headers = () => ({ 'idempotency-key': crypto.randomUUID() })
it('can poll targets without reading historical receipts, preserving the full view on demand', async () => {
  host = clusterHost()
  const id = host.orchestrator.conversations.create({}, identity()).conversation.id
  const prefix = 'master-chat-guidance:' + id + ':'
  for (let i = 0; i < 100; i++) host.store.set(prefix + i, { id: String(i), state: 'delivered', text: 'history' })
  const keys = vi.spyOn(host.store, 'keys')
  const page = (await host.request('GET', `conversations/${id}?after_revision=0&guidance=targets`)).body
  expect(page.guidance).toEqual({ targets: [], receipts: [] })
  expect(keys).not.toHaveBeenCalledWith(prefix)
  keys.mockRestore()
  expect((await host.request('GET', `conversations/${id}`)).body.guidance.receipts).toHaveLength(100)
})
it('returns the original send receipt even after that row leaves the current page', () => {
  host = clusterHost(); host.orchestrator.close()
  const chats = host.orchestrator.conversations, start = identity(), send = identity()
  const first = chats.start({ text: 'A' }, start), id = first.conversation.id
  const second = chats.send(id, { text: 'B' }, send)
  for (let i = 0; i < 51; i++) chats.send(id, { text: String(i) }, identity())
  expect(chats.start({ text: 'A' }, start).sent_message_id).toBe(first.messages[0]!.id)
  const replay = chats.send(id, { text: 'B' }, send)
  expect(replay.sent_message_id).toBe(second.messages[1]!.id)
  expect(replay.messages.some(m => m.id === replay.sent_message_id)).toBe(false)
  expect(replay.conversation.next_seq).toBe(53)
})
it('keeps historical events out of live snapshots without changing the full detail or owner checks', async () => {
  host = clusterHost()
  const detail = host.engine.createTaskGroup({ title: '性能验收', goal: '只读比较' }, identity()), id = detail.task.id
  host.store.cluster.events.add({ task_group_id: id, type: 'native.tool', version: detail.task.version,
    at: new Date().toISOString(), data: { output: 'synthetic history '.repeat(50000) } })
  const full = await host.request('GET', `task-groups/${id}`), live = await host.request('GET', `task-groups/${id}?view=live`)
  expect(full.body.events.length).toBeGreaterThan(0); expect(live.body.events).toEqual([])
  expect(live.body.task).toEqual(full.body.task)
  expect(live.body.last_seq).toBe(full.body.last_seq)
  expect(JSON.stringify(live.body).length).toBeLessThan(JSON.stringify(full.body).length / 100)
  expect(() => host.engine.taskGroup(id, 'someone-else', false)).toThrow()
})
it('returns a changed old message when its reply finishes and only appends new tool records', async () => {
  let finish!: () => void
  host = clusterHost({ run: async (_role, _text, _schema, signal, _configuration, native) => {
    native!.event('tool.call', { tool: '合成读取' })
    await new Promise<void>(resolve => { finish = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    return { thread_id: 'synthetic', turn_id: 'one', output: { title: '增量验收', reply: '旧消息补上的回复。' } }
  } })
  const created = await host.request('POST', 'conversations', { text: '核对回复变化' }, headers()), id = created.body.conversation.id
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const initial = (await host.request('GET', `conversations/${id}`)).body
  expect(initial.messages[0].state).toBe('running'); expect(initial.tools.events).toHaveLength(1)
  finish(); await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('replied'))
  const path = `conversations/${id}?after_revision=${initial.next_revision}&after_tool=${initial.next_tool}`
  const delta = (await host.request('GET', path)).body
  expect(delta.incremental).toBe(true); expect(delta.messages).toHaveLength(1)
  expect(delta.messages[0]).toMatchObject({ id: initial.messages[0].id, seq: initial.messages[0].seq, state: 'replied', reply: '旧消息补上的回复。' })
  expect(delta.tools.events).toEqual([])
  const empty = (await host.request('GET', `conversations/${id}?after_revision=${delta.next_revision}&after_tool=${delta.next_tool}`)).body
  expect(empty.messages).toEqual([]); expect(empty.tools.events).toEqual([])
  const reset = (await host.request('GET', `conversations/${id}?after_revision=${delta.next_revision + 1}&after_tool=${delta.next_tool}`)).body
  expect(reset).toMatchObject({ incremental: false, reset_tools: true, next_tool: delta.next_tool })
  expect(reset.tools.events).toEqual(initial.tools.events)
  expect((await host.request('GET', `conversations/${id}?after_revision=-1`)).status).toBe(400)
  expect((await host.request('GET', `conversations/${id}?after_tool=NaN`)).status).toBe(400)
  const tools = host.orchestrator.conversations.tools.state(id)
  tools.requests.push({ id: 'synthetic-request', message_id: initial.messages[0].id, method: 'test', params: {}, state: 'approved', created_at: new Date().toISOString() })
  host.store.set('master-chat-tools:' + id, tools)
  expect((await host.request('GET', `conversations/${id}?after_revision=${delta.next_revision}&after_tool=${delta.next_tool}`)).body.tools.requests[0].state).toBe('approved')
})
it('drains more than fifty changed messages and preserves cancellations with the same cursor protocol', async () => {
  host = clusterHost({ run: async (_role, _text, _schema, signal) => {
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return { thread_id: 'synthetic', turn_id: 'one', output: { title: '队列', reply: '结束' } }
  } })
  const start = (await host.request('POST', 'conversations', { text: '阻塞合成回复' }, headers())).body, id = start.conversation.id
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('running'))
  const before = host.orchestrator.conversations.page(id, 'local-owner').next_revision
  for (let i = 0; i < 55; i++) await host.request('POST', `conversations/${id}/messages`, { text: '队列 ' + i }, headers())
  const first = (await host.request('GET', `conversations/${id}?after_revision=${before}`)).body
  expect(first.messages).toHaveLength(50); expect(first.has_more).toBe(true)
  const second = (await host.request('GET', `conversations/${id}?after_revision=${first.next_revision}`)).body
  expect(second.messages).toHaveLength(5); expect(second.has_more).toBe(false)
  expect(new Set([...first.messages, ...second.messages].map(message => message.id)).size).toBe(55)
  await host.request('POST', `conversations/${id}/stop`, {}, headers())
  const stopped = (await host.request('GET', `conversations/${id}?after_revision=${second.next_revision}`)).body
  expect(stopped.messages.every((message: { state: string }) => message.state === 'cancelled')).toBe(true)
  expect(stopped.has_more).toBe(true)
})
