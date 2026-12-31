// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AgentsPage, TaskConversation } from '../src/client/agents.tsx'
import { MeetingNavigation } from '../src/client/meetings.tsx'
import type { MeetingView } from '../src/cluster/meetings.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import { clusterHost } from './fixtures/cluster.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { DEFAULT_CHAT_REPLIES } from '../src/cluster/configuration-model.ts'
import { WorkspacePage } from '../src/client/workspace.tsx'
import { useMutation } from '../src/client/cluster-actions.tsx'
import { saveConversationMessage } from '../src/cluster/conversation-store.ts'
import { createVisibleRun } from '../src/cluster/assistant-messages.ts'

const STYLES = readFileSync('src/client/fluent.css', 'utf8')

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement
const sends: { path: string; body: string; key: string | null }[] = []
let loseReceipt = false
beforeEach(() => {
  host = clusterHost(); sends.length = 0; loseReceipt = false
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    if (init.method === 'POST') sends.push({ path, body: String(init.body), key: headers.get('idempotency-key') })
    const response = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(headers.entries()))
    if (loseReceipt && init.method === 'POST') { loseReceipt = false; throw new TypeError('lost receipt') }
    return new Response(JSON.stringify(response.body), { status: response.status, headers: { 'content-type': 'application/json' } })
  })
})
afterEach(() => { act(() => root.unmount()); container.remove(); host.close(); vi.unstubAllGlobals() })
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function chat(goal = '原来的对话') {
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal }, { 'idempotency-key': crypto.randomUUID() })
  await vi.waitFor(() => expect(host.store.cluster.groups.get(created.body.task.id)?.stage).toBe('replied'))
  return created.body.task.id as string
}
async function render() {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><AgentsPage projectId="fixture-project" asRuntime /></PanelProvider>))
  await flush()
}
const input = () => document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的消息"]')!
const send = () => document.querySelector<HTMLButtonElement>('.fc-chat-composer button[type="submit"]')!
async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input(), text)
    input().dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('shows one steered user input when its optimistic bubble and linked memory index arrive together', async () => {
  const id = await chat(), messageId = crypto.randomUUID(), content = 'steer-dedup-regression'
  host.orchestrator.memory.record(id, { scope: '', key: 'chat-user:' + messageId, kind: 'user.message', actor: 'local-owner', trust: 'user', content })
  const intro = [{ key: 'outgoing:local-key', sourceKey: 'chat:' + messageId, order: 200, at: new Date().toISOString(), author: '你', text: content,
    user: true, kind: '用户消息', source: '对话原文', status: '运行时已接收' }]
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><TaskConversation id={id} intro={intro} /></PanelProvider>)); await flush()
  expect([...container.querySelectorAll('.fc-message-body')].filter(body => body.textContent === content)).toHaveLength(1)
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  expect([...container.querySelectorAll('.fc-message-body')].filter(body => body.textContent === content)).toHaveLength(1)
  expect(host.store.memory.entries.list(id).some(entry => entry.content === content)).toBe(true)
})

it('loads linked original history by scrolling inside the transcript with one history control and no model call', async () => {
  const id = await chat(), legacy = host.orchestrator.conversations.get(id, 'local-owner')
  host.store.set('master-chat:' + id, { ...legacy, history_task_id: id, next_seq: 55 })
  for (let seq = 1; seq <= 55; seq++) host.store.set('master-chat-message:' + id + ':' + seq, {
    id: String(seq), conversation_id: id, seq, text: '原始历史-' + seq, attachment_ids: [], created_at: new Date(seq * 1000).toISOString(), state: 'unknown', error: '合成未知状态',
  })
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage conversationId={id} onSelect={() => {}} /></PanelProvider>)); await flush()
  const controls = [...container.querySelectorAll('button')].filter(button => button.textContent === '加载更早消息')
  expect(controls).toHaveLength(1); expect(controls[0]!.closest('.fc-conversation-scroll')).not.toBeNull()
  expect(container.textContent).not.toContain('原始历史-1合成')
  const viewport = container.querySelector<HTMLDivElement>('.fc-conversation-scroll')!
  Object.defineProperty(viewport, 'scrollHeight', { configurable: true, get: () => viewport.querySelectorAll('.fc-chat-log li').length * 30 })
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 300 })
  viewport.scrollTop = 10
  const posts = sends.length
  await act(async () => viewport.dispatchEvent(new Event('scroll', { bubbles: true }))); await flush()
  await vi.waitFor(() => expect([...container.querySelectorAll('.fc-message-body')].some(body => body.textContent === '原始历史-1')).toBe(true))
  expect(sends).toHaveLength(posts)
  expect([...container.querySelectorAll('.fc-message-body')].filter(body => body.textContent === '原始历史-55')).toHaveLength(1)
})

it('keeps ordinary chat inputs, public progress and replies in emission order at the same millisecond', async () => {
  host.orchestrator.close()
  const { conversations } = host.orchestrator
  const { conversation: { id } } = conversations.create({}, { actor: 'local-owner', idempotency_key: 'ordered' })
  const stamp = new Date().toISOString(), signal = new AbortController().signal
  const first = { id: 'first', seq: 1, conversation_id: id, text: '起点', attachment_ids: [], created_at: stamp, state: 'running' as const }
  const fixed = vi.spyOn(Date.prototype, 'toISOString').mockReturnValue(stamp)
  try {
    saveConversationMessage(host.store, first)
    const run = createVisibleRun(host.store, id, first.id, 'orchestrator', signal, () => {})
    const progress = conversations.tools.progress(id, first.id, { id: 'orchestrator', name: '总控' }, signal)
    progress.push({ kind: 'native_message', state: 'completed', message_id: 'a', text: '读取中' })
    saveConversationMessage(host.store, { ...first, id: 'second', seq: 2, text: '插话', state: 'steered' })
    run.context.emit({ action: 'emit_user_message', id: 'b', reply_to_input_id: first.id, text: '中途答复', completes_input: false })
    progress.push({ kind: 'native_message', state: 'completed', message_id: 'c', text: '读取中' })
    run.finish('ended', true); progress.close()
    saveConversationMessage(host.store, { ...first, state: 'replied', reply: '最终答复', replied_at: stamp })
  } finally { fixed.mockRestore() }
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage conversationId={id} onSelect={() => {}} /></PanelProvider>))
  await flush()
  expect([...container.querySelectorAll('.fc-chat-log .fc-message-body')].map(body => body.textContent))
    .toEqual(['起点', '读取中', '插话', '中途答复', '读取中', '最终答复'])
})

it('updates one visible reply in place before final completion and preserves its row through refresh', async () => {
  host.close()
  let emit!: NonNullable<Parameters<Reasoner['run']>[4]>['visible_output'], finish!: () => void, inputId = ''
  host = clusterHost({ run: async (_r, _i, _s, _a, config) => {
    emit = config!.visible_output; inputId = config!.input_id!
    await new Promise<void>(resolve => { finish = resolve })
    return { thread_id: 'native', turn_id: 'turn', output: { title: 'Done', reply: '完整补测方案' } }
  } })
  const page = host.orchestrator.conversations.start({ text: '原任务继续运行' }, { actor: 'local-owner', idempotency_key: 'visible-ui' }), id = page.conversation.id
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage conversationId={id} onSelect={() => {}} /></PanelProvider>)); await flush()
  const action = { action: 'emit_user_message' as const, id: 'hello', reply_to_input_id: inputId, text: '你', completes_input: false, state: 'streaming' as const }
  await act(async () => { emit!.emit(action); document.dispatchEvent(new Event('visibilitychange')) }); await flush()
  const row = [...container.querySelectorAll('.fc-message-body')].find(body => body.textContent === '你')!.closest('li')
  await act(async () => { emit!.emit({ ...action, text: '你好。', state: 'completed', revision: 1 }); document.dispatchEvent(new Event('visibilitychange')) }); await flush()
  expect([...container.querySelectorAll('.fc-message-body')].find(body => body.textContent === '你好。')!.closest('li')).toBe(row)
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]!.state).toBe('running')
  await act(async () => finish()); await flush()
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  expect([...container.querySelectorAll('.fc-message-body')].filter(body => body.textContent === '你好。')).toHaveLength(1)
  expect(container.textContent).toContain('完整补测方案')
})

it.each(['new-chat', 'chat', 'task-message', 'task-continuation'] as const)('shows %s text and clears the draft before the server acknowledges it', async mode => {
  const text = '点击后立即显示这条消息'
  let id: string | undefined
  if (mode === 'chat') {
    const created = await host.request('POST', 'conversations', { text: '之前的普通聊天', project_id: 'fixture-project' }, { 'idempotency-key': 'send-feedback-chat' })
    id = created.body.conversation.id
    await vi.waitFor(() => expect(host.orchestrator.conversations.page(id!, 'local-owner').messages[0]?.state).toBe('replied'))
  } else if (mode.startsWith('task')) {
    id = await chat()
    if (mode === 'task-message') {
      const task = host.store.cluster.groups.get(id)!
      task.mode = 'plan'; task.stage = 'cancelled'; host.store.cluster.groups.save(task)
    }
  }
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
    {mode.startsWith('task') ? <TaskConversation id={id!} compose approvals={false} />
      : <WorkspacePage conversationId={id} {...(id ? { onSelect: () => {} } : {})} />}
  </PanelProvider>)); await flush()
  const field = container.querySelector<HTMLTextAreaElement>('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const original = fetch
  let release!: () => void, posts = 0
  const gate = new Promise<void>(resolve => { release = resolve })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    if (init.method === 'POST') { posts++; await gate }
    return original(path, init)
  })
  await act(async () => { field.form!.requestSubmit(); field.form!.requestSubmit() })
  expect(posts).toBe(1)
  expect(field.value).toBe('')
  const row = container.querySelector('.fc-conversation-scroll .fc-chat-log [data-send-state="sending"]')!
  expect(row.querySelector('.fc-message-body')?.textContent).toBe(text)
  expect(row.querySelector('.fc-message-status')?.textContent).toBe('发送中')
  expect(row.querySelectorAll('.fc-status-dots i')).toHaveLength(3)
  expect(container.querySelector('.fc-command-input .fc-message-body')).toBeNull()
  expect(field.disabled).toBe(true)
  await act(async () => release()); await flush()
  await vi.waitFor(() => expect(container.querySelector('[data-send-state="sending"]')).toBeNull())
  expect(posts).toBe(1)
  await vi.waitFor(() => expect([...container.querySelectorAll('.fc-chat-log .is-user .fc-message-body')].filter(body => body.textContent === text)).toHaveLength(1))
  if (mode !== 'new-chat') expect([...container.querySelectorAll('.fc-chat-log .is-user .fc-message-body')].find(body => body.textContent === text)?.closest('li')).toBe(row)
})

it('updates to accepted while the ordinary-chat refresh is still waiting', async () => {
  const created = await host.request('POST', 'conversations', { text: '之前的普通聊天' }, { 'idempotency-key': 'slow-chat-refresh' })
  const id = created.body.conversation.id
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('replied'))
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage conversationId={id} onSelect={() => {}} /></PanelProvider>)); await flush()
  const field = container.querySelector<HTMLTextAreaElement>('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '刷新慢也立即反馈')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const original = fetch
  let release!: () => void, posted = false
  const gate = new Promise<void>(resolve => { release = resolve })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    if (posted && init.method !== 'POST' && path.includes('/conversations/' + id)) await gate
    const result = await original(path, init)
    if (init.method === 'POST') posted = true
    return result
  })
  await act(async () => field.form!.requestSubmit()); await flush()
  const row = container.querySelector('.fc-conversation-scroll [data-send-state="accepted"]')!
  expect(row).toBeTruthy()
  expect(row.querySelector('.fc-message-status')?.textContent).not.toBe('发送中')
  expect(field.value).toBe('')
  expect(field.disabled).toBe(false)
  await act(async () => release()); await flush()
  expect([...container.querySelectorAll('.fc-chat-log .is-user .fc-message-body')].find(body => body.textContent === '刷新慢也立即反馈')?.closest('li')).toBe(row)
})

it('keeps a failed ordinary-chat message and retries the original request without creating a second message', async () => {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage /></PanelProvider>)); await flush()
  const field = container.querySelector<HTMLTextAreaElement>('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '普通聊天只提交一次')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  loseReceipt = true
  await act(async () => field.form!.requestSubmit()); await flush()
  expect(field.value).toBe('普通聊天只提交一次')
  expect(container.querySelector('[data-send-state="failed"] .fc-message-body')?.textContent).toBe('普通聊天只提交一次')
  expect(container.querySelector('[data-send-state="failed"] .fc-message-status')?.textContent).toBe('发送未确认')
  await act(async () => container.querySelector<HTMLButtonElement>('[data-send-state="failed"] button')!.click()); await flush()
  expect(sends).toHaveLength(2); expect(sends[0]).toEqual(sends[1])
  expect(host.orchestrator.conversations.list('local-owner')).toHaveLength(1)
  expect(host.orchestrator.conversations.page(host.orchestrator.conversations.list('local-owner')[0]!.id, 'local-owner').messages).toHaveLength(1)
  expect(container.querySelector('[data-send-state="failed"]')).toBeNull()
})

it('retries an unconfirmed message from its row while preserving a newer draft', async () => {
  const created = await host.request('POST', 'conversations', { text: '原聊天' }, { 'idempotency-key': 'retry-original-row' })
  const id = created.body.conversation.id
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('replied'))
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage conversationId={id} onSelect={() => {}} /></PanelProvider>)); await flush()
  const field = container.querySelector<HTMLTextAreaElement>('textarea')!
  const write = async (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await write('需要查询原回执的消息'); loseReceipt = true
  await act(async () => field.form!.requestSubmit()); await flush()
  await write('刚写好的另一条草稿')
  await act(async () => container.querySelector<HTMLButtonElement>('[data-send-state="failed"] button')!.click()); await flush()
  expect(field.value).toBe('刚写好的另一条草稿')
  expect(sends).toHaveLength(2); expect(sends[0]).toEqual(sends[1])
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages).toHaveLength(2)
  expect([...container.querySelectorAll('.fc-chat-log .is-user .fc-message-body')].filter(body => body.textContent === '需要查询原回执的消息')).toHaveLength(1)
})

it.each([false, true])('retries a lost receipt after a second send without aliasing the newer row (legacy=%s)', async legacy => {
  const created = await host.request('POST', 'conversations', { text: '原聊天' }, { 'idempotency-key': 'retry-before-another-send' })
  const id = created.body.conversation.id
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('replied'))
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage conversationId={id} onSelect={() => {}} /></PanelProvider>)); await flush()
  const field = container.querySelector<HTMLTextAreaElement>('textarea')!
  const submit = async (text: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => field.form!.requestSubmit()); await flush()
  }
  loseReceipt = true
  await submit('丢失回执 A')
  const failed = container.querySelector<HTMLLIElement>('[data-send-state="failed"]')!
  await submit('成功接收 B')
  const rows = (text: string) => [...container.querySelectorAll('.fc-chat-log .is-user .fc-message-body')].filter(body => body.textContent === text)
  const second = rows('成功接收 B')[0]!.closest('li')
  if (legacy) {
    const original = fetch
    vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
      const response = await original(path, init)
      if (init.method !== 'POST') return response
      const body = await response.json()
      delete body.sent_message_id
      return Response.json(body)
    })
  }
  await act(async () => failed.querySelector<HTMLButtonElement>('button')!.click()); await flush()
  expect(sends).toHaveLength(3)
  expect(sends[2]).toEqual(sends[0])
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages).toHaveLength(3)
  expect(container.querySelector('[data-send-state="failed"]')).toBeNull()
  expect(rows('丢失回执 A')).toHaveLength(1)
  expect(rows('成功接收 B')).toHaveLength(1)
  expect(rows('成功接收 B')[0]!.closest('li')).toBe(second)
  if (!legacy) expect(rows('丢失回执 A')[0]!.closest('li')).toBe(failed)
})

it('keeps two deliberately identical sends as two distinct transcript rows', async () => {
  const created = await host.request('POST', 'conversations', { text: '原聊天' }, { 'idempotency-key': 'two-same-texts' })
  const id = created.body.conversation.id
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('replied'))
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage conversationId={id} onSelect={() => {}} /></PanelProvider>)); await flush()
  for (let i = 0; i < 2; i++) {
    const field = container.querySelector<HTMLTextAreaElement>('textarea')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '同样的文字')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => field.form!.requestSubmit()); await flush()
  }
  expect(sends).toHaveLength(2); expect(sends[0]!.key).not.toBe(sends[1]!.key)
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages).toHaveLength(3)
  expect([...container.querySelectorAll('.fc-chat-log .is-user .fc-message-body')].filter(body => body.textContent === '同样的文字')).toHaveLength(2)
})

it('retains acknowledgement when the following refresh fails', async () => {
  let confirmed = false, result: unknown
  function Command() {
    const action = useMutation(async () => { throw new Error('读取记录失败') })
    return <><button onClick={() => { void action.mutate('POST conversations', { body: { text: '已确认的消息' } }, () => { confirmed = true }).then(value => { result = value }) }}>提交</button><p>{action.error}</p></>
  }
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><Command /></PanelProvider>))
  await act(async () => container.querySelector('button')!.click()); await flush()
  expect(confirmed).toBe(true); expect(result).toHaveProperty('conversation.id')
  expect(container.textContent).toContain('读取记录失败')
  expect(sends).toHaveLength(1)
  expect(host.orchestrator.conversations.list('local-owner')).toHaveLength(1)
})

it.each(['master', 'worker', 'forwarded'])('animates only the in-progress %s receipt and stops after delivery or reply', async kind => {
  const id = await chat(), at = new Date().toISOString()
  const add = (active: boolean) => host.store.cluster.events.add({ task_group_id: id, at, version: 1,
    type: kind === 'worker' ? active ? 'steering.pending' : 'steering.delivered' : active && kind === 'master' ? 'conversation.running' : 'conversation.replied',
    data: kind === 'worker'
      ? { id: 'animated', key: 'direct', text: '补充要求', target: { label: '研究 Agent', assignment_id: 'attempt' }, state: active ? 'pending' : 'delivered' }
      : { id: 'animated', created_at: at, text: '补充要求', state: kind === 'master' && active ? 'running' : 'replied', reply: !active || kind === 'forwarded' ? '已收到' : undefined,
          ...(kind === 'forwarded' ? { forwarded: { target: { label: '研究 Agent' }, state: active ? 'pending' : 'delivered' } } : {}) } })
  add(true); await render()
  expect(document.querySelectorAll('.fc-message-status.is-active .fc-status-dots i')).toHaveLength(3)
  expect(document.querySelector('.fc-status-dots')?.getAttribute('aria-hidden')).toBe('true')
  add(false)
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  expect(document.querySelector('.fc-status-dots')).toBeNull()
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain(kind === 'master' ? '总控已回复' : '引导已接收')
})

it.each([
  ['plan', '正在生成主计划'], ['chat', '总控正在回复'], ['self_check', '总控正在自检'], ['diagnostic', '总控正在分析故障'],
] as const)('shows current %s progress in project chat and removes it when the call ends', async (kind, label) => {
  const id = await chat(), task = host.store.cluster.groups.get(id)!
  task.stage = 'planning'; task.planning!.kind = kind; task.planning!.state = 'queued'
  host.store.cluster.groups.save(task)
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><TaskConversation id={id} chatOnly approvals={false} /></PanelProvider>))
  await flush()
  const refresh = async () => {
    await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  }
  expect(document.querySelector('.fc-task-progress')?.textContent).toBe(kind === 'plan' ? '正在生成主计划…' : '总控已接收 · 等待处理')
  expect(document.querySelector('.fc-task-progress .fc-status-dots')).toBeNull()
  task.planning!.state = 'running'; host.store.cluster.groups.save(task); await refresh()
  expect(document.querySelector('.fc-task-progress')?.textContent).toBe(label)
  expect(document.querySelectorAll('.fc-task-progress .fc-status-dots i')).toHaveLength(3)
  // Reopening must use persisted state even though the start event is hidden in chatOnly mode.
  await act(async () => root.render(<div />))
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><TaskConversation id={id} chatOnly approvals={false} /></PanelProvider>))
  await flush(); expect(document.querySelector('.fc-task-progress')?.textContent).toBe(label)
  for (const state of ['completed', 'failed', 'cancelled'] as const) {
    task.planning!.state = state; host.store.cluster.groups.save(task); await refresh()
    expect(document.querySelector('.fc-task-progress')).toBeNull()
    expect(document.querySelector('.fc-status-dots')).toBeNull()
  }
})

it('tracks a blocker review in project chat from the invitation through the controller decision without opening the room', async () => {
  const id = await chat(), room = vi.fn(), runtime = vi.fn()
  const meeting: MeetingView = { id: 'review', task_id: id, project_id: 'fixture-project', owner: 'local-owner', version: 1,
    updated_at: new Date().toISOString(), state: 'discussing', speaker: 'planner', both: false, summary: false,
    title: '复核本次阻塞', isolated: true, budget: 10, remaining: 9, attachment_ids: [], entries: [] }
  const get = vi.spyOn(host.orchestrator.meetings, 'get').mockImplementation(() => meeting)
  const communication = vi.spyOn(host.orchestrator, 'communicationStatus').mockReturnValue(undefined)
  host.orchestrator.memory.record(id, { scope: '', key: 'communication-reply:blocked', kind: 'agent.reply',
    actor: 'orchestrator', role: 'orchestrator', trust: 'context', content: '已邀请规划', recovery_meeting_id: meeting.id })
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
    <MeetingNavigation.Provider value={{ room, runtime }}><TaskConversation id={id} chatOnly approvals={false} /></MeetingNavigation.Provider>
  </PanelProvider>))
  await flush()
  const refresh = async () => { await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush() }
  const card = container.querySelector('.fc-chat-log [data-meeting-id="review"]')!
  expect(card.textContent).toContain('讨论中')
  expect(card.textContent).toContain('复核本次阻塞')
  meeting.state = 'idle'; meeting.end_reason = 'speaker_done'
  meeting.return_result = { mode: 'auto', status: 'sent' }; meeting.conclusion_version = 1
  meeting.recovery_review = { kind: 'complete', state: 'queued' }
  await refresh()
  expect(card.textContent).toContain('自动回传成功，结论 v1')
  expect(card.textContent).toContain('规划复核完成 · 等待总控处理')
  expect(card.textContent).not.toContain('已安排恢复')
  communication.mockReturnValue({ task_id: id, kind: 'review', state: 'running' })
  meeting.recovery_review.state = 'processing'
  await refresh()
  expect(card.querySelector('.fc-status-dots')).toBeTruthy()
  expect(container.querySelector('.fc-task-progress')?.textContent).toBe('总控正在处理复核结果')
  communication.mockReturnValue(undefined)
  meeting.recovery_review.state = 'decided'; meeting.recovery_review.action = 'resume_stalled'
  await refresh()
  expect(card.textContent).toContain('总控已安排恢复，启动情况以工作项回执为准')
  expect(card.querySelector('.fc-status-dots')).toBeNull()
  expect(container.querySelector('.fc-task-progress')).toBeNull()
  const reads = get.mock.calls.length
  await refresh()
  expect(get.mock.calls).toHaveLength(reads)
  expect(room).not.toHaveBeenCalled(); expect(runtime).not.toHaveBeenCalled()
  expect(sends).toHaveLength(0)
})

it('shows preflight reasons and master-unavailable fallbacks from the chat activity API', async () => {
  const id = await chat(), task = host.store.cluster.groups.get(id)!
  const reason = 'AGY 当前尚未支持本机 / Conda 的工具禁网执行'
  task.stage = 'waiting_input'; task.blocker = reason; host.store.cluster.groups.save(task)
  host.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: task.version,
    type: 'execution.blocked', data: {} })
  const fallback = '总控暂时无法解释启动检查故障，原始原因保留。'
  host.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: task.version,
    type: 'orchestrator.notice_failed', data: { reason: fallback } })
  const activity = await host.request('GET', `task-groups/${id}/activity?view=chat&latest=1`)
  expect(activity.body.events.find((event: any) => event.type === 'execution.blocked')?.data.reason).toBe(reason)
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><TaskConversation id={id} approvals={false} /></PanelProvider>))
  await flush()
  expect(container.querySelector('.fc-chat-log')?.textContent).toContain(reason)
  expect(container.querySelector('.fc-chat-log')?.textContent).toContain(fallback)
  expect(container.querySelector('.fc-chat-log')?.textContent).toContain('系统')
})

it('continues the selected runtime conversation and persists the message and master reply on the same task', async () => {
  const id = await chat(); await render()
  expect(send().disabled).toBe(true)
  expect(document.querySelector('.fc-chat-main .is-chat .fc-chat-composer')).toBeTruthy()
  expect(document.querySelector('.fc-chat-log .is-user')?.textContent).toContain('原来的对话')
  await type('继续本次对话\n保留原始数据')
  await act(async () => { send().click(); document.querySelector<HTMLFormElement>('.fc-chat-composer')!.requestSubmit() })
  await vi.waitFor(() => expect(host.store.memory.entries.list(id).filter(entry => entry.kind === 'agent.reply')).toHaveLength(2))
  expect(sends).toHaveLength(1); expect(sends[0]!.path).toContain(`/task-groups/${id}/plan-requests`)
  expect(host.store.cluster.groups.list()).toHaveLength(1)
  expect(host.store.cluster.groups.get(id)?.planning?.kind).toBe('chat')
  expect(host.store.cluster.plans.count(id)).toBe(0)
  expect(host.store.memory.entries.list(id).find(entry => entry.kind === 'user.feedback')?.content).toBe('继续本次对话\n保留原始数据')
  await flush(); expect(input().value).toBe(''); expect(document.activeElement).toBe(input())
  await act(async () => root.render(<div />)); await render()
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('继续本次对话')
})

it.each([false, true])('renders master and original-dialog Markdown while preserving the exact worker source (compose=%s)', async compose => {
  const goal = '用户**原文**\n保留 `字符`', id = await chat(goal), task = host.store.cluster.groups.get(id)!
  const code = 'const html = "<img src=x onerror=alert(1)>"\n\n**literal**\n![raw](https://example.com/image.png)'
  const text = ['现在**可以继续**，状态为 `waiting_input`。', '', '### 当前真实状态', '- **已完成**：研究', '- 验证待处理', '',
    '3. 检查记录', '4. 继续汇报', '', '> 保留原始数据', '', '| Agent | 状态 |', '| :--- | ---: |', '| 研究 | **状态 `ready`** |', '',
    '```ts', code, '```', '', '[说明](https://example.com/docs)', '[危险](javascript:alert(1))', '<script>alert(1)</script>'].join('\n')
  const saved = host.orchestrator.memory.record(id, { scope: '', key: 'markdown-master', kind: 'agent.reply', actor: 'model', role: 'orchestrator', trust: 'context', content: text })
  const at = new Date(Date.now() + 1000).toISOString()
  host.store.cluster.events.add({ task_group_id: id, at, version: task.version, type: 'collaboration.reply', data: {
    agent_name: '研究', ticket_id: 'markdown-work', assignment_id: 'markdown-attempt', text, state: 'ready',
  } })
  host.store.cluster.events.add({ task_group_id: id, at, version: task.version, type: 'conversation.replied', data: {
    id: 'markdown-message', created_at: at, text: '查看格式', state: 'replied', reply: text,
  } })
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><style>{STYLES}</style><div className="fc-workspace"><TaskConversation id={id} compose={compose} approvals={false} /></div></PanelProvider>))
  await flush()
  const bodies = [...container.querySelectorAll<HTMLElement>('.fc-message-body.dt-md')].filter(body => body.querySelector('h3'))
  expect(bodies).toHaveLength(2)
  for (const body of bodies) {
    expect(body.querySelector('h3')!.textContent).toBe('当前真实状态')
    expect(body.querySelector('p > strong')!.textContent).toBe('可以继续')
    expect(body.querySelectorAll('ul > li')).toHaveLength(2)
    expect(body.querySelector('ol')!.start).toBe(3)
    expect(body.querySelector('blockquote')!.textContent).toBe('保留原始数据')
    expect(body.querySelector('pre > code')!.textContent).toBe(code)
    expect(body.querySelector('pre > code')!.getAttribute('data-language')).toBe('ts')
    expect(body.querySelectorAll('table th')).toHaveLength(2)
    expect(body.querySelector('td strong code.dt-code')?.textContent).toBe('ready')
    expect((body.querySelector('td:last-child') as HTMLElement).style.textAlign).toBe('right')
    expect(body.querySelectorAll('a')).toHaveLength(1)
    expect(body.querySelector('a')!.getAttribute('rel')).toBe('noopener noreferrer')
    expect(body.querySelector('script, img')).toBeNull()
    expect(body.textContent).toContain('[危险](javascript:alert(1))')
    expect(getComputedStyle(body.querySelector('p')!).borderTopWidth).not.toBe('1px')
    expect(getComputedStyle(body).fontSize).toBe('16px')
    expect(getComputedStyle(body.querySelector('p > code')!).borderTopStyle).toBe('solid')
    expect(getComputedStyle(body.querySelector('pre')!).overflowX).toBe('auto')
    expect(getComputedStyle(body.querySelector('.dt-md-table')!).overflowX).toBe('auto')
  }
  const user = container.querySelector('.is-user .fc-message-body')!
  expect(user.textContent).toBe(goal); expect(user.querySelector('strong, code')).toBeNull()
  expect(host.store.memory.entries.get(saved[0]!.seq)?.content).toBe(text)
  await act(async () => container.querySelector<HTMLButtonElement>('.fc-message-mask')!.click())
  const preview = document.querySelector<HTMLElement>('[role="dialog"] .fc-message-preview')!
  expect(preview.querySelector('h3')!.textContent).toBe('当前真实状态')
  expect(preview.querySelector('p > strong')!.textContent).toBe('可以继续')
  expect(preview.querySelectorAll('ul > li')).toHaveLength(2)
  expect(preview.querySelectorAll('table th')).toHaveLength(2)
  expect(preview.querySelector('pre > code')!.textContent).toBe(code)
  expect(preview.querySelectorAll('a')).toHaveLength(1)
  expect(preview.textContent).toContain('[危险](javascript:alert(1))')
  expect(getComputedStyle(preview).display).toBe('block')
  expect(getComputedStyle(preview).fontSize).toBe('16px')
  expect(getComputedStyle(preview.querySelector('pre')!).overflowX).toBe('auto')
  expect(getComputedStyle(preview.querySelector('.dt-md-table')!).overflowX).toBe('auto')
  const source = document.querySelector<HTMLDetailsElement>('[role="dialog"] .fc-message-raw')!
  expect(source.open).toBe(false)
  await act(async () => source.querySelector('summary')!.click())
  expect(source.open).toBe(true)
  expect(document.querySelector('.fc-message-original')!.textContent).toBe(text)
  expect(document.querySelector('[role="dialog"] script, [role="dialog"] img')).toBeNull()
  expect(host.store.memory.entries.get(saved[0]!.seq)?.content).toBe(text)
})

it.each([false, true])('keeps a split plan behind one detail entry and preserves its full source (chatOnly=%s)', async chatOnly => {
  const id = await chat(), plan = { id: 'internal-plan', task_group_id: id, revision: 2, hash: 'sha256:internal-plan',
    steps: Array.from({ length: 4 }, (_, index) => ({ id: 'step-' + index, title: '核查步骤 ' + index, role: 'researcher',
      acceptance: '保留验收证据。'.repeat(500), depends_on: index ? ['step-' + (index - 1)] : [] })) }
  const raw = JSON.stringify(plan), saved = host.orchestrator.memory.record(id, { scope: '', key: 'plan:' + plan.id, kind: 'plan',
    actor: 'orchestrator', role: 'orchestrator', trust: 'context', content: raw })
  expect(saved.length).toBeGreaterThan(1)
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><TaskConversation id={id} chatOnly={chatOnly} approvals={false} /></PanelProvider>))
  await flush()
  const log = document.querySelector('.fc-chat-log')!
  expect(log.querySelectorAll('.fc-message-mask')).toHaveLength(1)
  expect(log.textContent).toContain('已保存工作计划，点击查看详情。')
  expect(log.textContent).not.toContain('internal-plan'); expect(log.textContent).not.toContain('核查步骤')
  await act(async () => log.querySelector<HTMLButtonElement>('.fc-message-mask')!.click())
  const preview = document.querySelector('.fc-message-preview')!
  expect(preview.textContent).toContain('调研：核查步骤 0'); expect(preview.textContent).toContain('调研：核查步骤 3')
  expect(preview.textContent).toContain('依赖：step-2'); expect(preview.textContent).not.toContain('sha256:internal-plan')
  expect(document.querySelector<HTMLDetailsElement>('.fc-message-raw')!.open).toBe(false)
  expect(document.querySelector('.fc-message-original')!.textContent).toBe(raw)
  for (const entry of saved) {
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('原文 #' + entry.seq)
    expect(host.store.memory.entries.get(entry.seq)?.content).toBe(entry.content)
  }
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  expect(log.querySelectorAll('.fc-message-mask')).toHaveLength(1)
})

it('merges the saved plan and its visual reply from the same turn without hiding unrelated replies', async () => {
  const id = await chat(), raw = JSON.stringify({ steps: [{ role: 'verifier', title: '复用已登记成果', acceptance: '独立检查', depends_on: [] }] })
  const source = { thread_id: 'plan-thread', turn_id: 'plan-turn' }
  const saved = host.orchestrator.memory.record(id, { scope: '', key: 'plan:with-visual', kind: 'plan', actor: 'orchestrator',
    role: 'orchestrator', trust: 'context', content: raw, ...source })
  const visual = host.orchestrator.memory.record(id, { scope: '', key: 'plan-visual:job', kind: 'agent.reply', actor: 'orchestrator',
    role: 'orchestrator', trust: 'context', content: '工作计划：复验', blocks: [{ type: 'markdown', text: '只运行一步复测。' }], ...source })
  host.orchestrator.memory.record(id, { scope: '', key: 'reply:separate', kind: 'agent.reply', actor: 'orchestrator', role: 'orchestrator',
    trust: 'context', content: '其他轮次的回复', thread_id: source.thread_id, turn_id: 'other-turn' })
  await render()
  const log = document.querySelector('.fc-chat-log')!
  expect(log.querySelectorAll('.fc-message-mask')).toHaveLength(1)
  expect(log.textContent).not.toContain('工作计划：复验'); expect(log.textContent).not.toContain('只运行一步复测')
  expect(log.textContent).toContain('其他轮次的回复')
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-message-mask')!.click())
  const modal = document.querySelector('[role="dialog"]')!
  expect(modal.textContent).toContain('复用已登记成果'); expect(modal.textContent).toContain('只运行一步复测')
  for (const entry of [...saved, ...visual]) {
    expect(modal.textContent).toContain('原文 #' + entry.seq)
    expect(host.store.memory.entries.get(entry.seq)?.content).toBe(entry.content)
  }
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  expect(log.querySelectorAll('.fc-message-mask')).toHaveLength(1)
})

it('waits for earlier history before displaying a trailing plan part from a page boundary', async () => {
  const id = await chat(), raw = JSON.stringify({ steps: [{ role: 'verifier', title: '跨页计划', acceptance: '证据'.repeat(6200), depends_on: [] }] })
  const saved = host.orchestrator.memory.record(id, { scope: '', key: 'plan:across-pages', kind: 'plan', actor: 'orchestrator',
    role: 'orchestrator', trust: 'context', content: raw })
  expect(saved).toHaveLength(2)
  for (let index = 0; index < 99; index++) host.orchestrator.memory.record(id, { scope: '', key: 'after-plan-' + index,
    kind: 'user.note', actor: 'local-owner', trust: 'user', content: '后续消息 ' + index })
  await render()
  expect(document.querySelector('.fc-message-mask')).toBeNull()
  expect(document.querySelector('.fc-chat-log')!.textContent).not.toContain('证据')
  const older = [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '加载更早消息')!
  await act(async () => older.click()); await flush()
  expect(document.querySelectorAll('.fc-message-mask')).toHaveLength(1)
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-message-mask')!.click())
  expect(document.querySelector('.fc-message-preview')!.textContent).toContain('跨页计划')
  expect(document.querySelector('.fc-message-original')!.textContent).toBe(raw)
})

it.each(['{"steps":[', '{"unexpected":"internal-data"}'])('keeps unreadable historical plan data inside the raw disclosure: %s', async raw => {
  const id = await chat()
  host.orchestrator.memory.record(id, { scope: '', key: 'plan:unreadable', kind: 'plan', actor: 'orchestrator',
    role: 'orchestrator', trust: 'context', content: raw })
  await render()
  expect(document.querySelector('.fc-chat-log')!.textContent).not.toContain(raw)
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-message-mask')!.click())
  expect(document.querySelector('.fc-message-preview')!.textContent).toContain('计划详情暂不可用')
  expect(document.querySelector('.fc-message-preview')!.textContent).not.toContain(raw)
  expect(document.querySelector<HTMLDetailsElement>('.fc-message-raw')!.open).toBe(false)
  expect(document.querySelector('.fc-message-original')!.textContent).toBe(raw)
})

it('keeps IME confirmation and Shift Enter from sending, and sends a plain Enter', async () => {
  await chat(); await render(); await type('中文消息')
  await act(async () => {
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }))
    input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }))
  })
  expect(sends).toHaveLength(0)
  await act(async () => { input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
  await vi.waitFor(() => expect(sends).toHaveLength(1))
})

it('reuses the original message, version and key after a lost receipt without duplicating the reply', async () => {
  const id = await chat(); await render(); await type('只发送一次')
  loseReceipt = true
  await act(async () => send().click()); await flush()
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('replied'))
  expect(input().value).toBe('只发送一次'); expect(input().disabled).toBe(true)
  expect(send().textContent).toBe('重试发送')
  await act(async () => send().click()); await flush()
  expect(sends).toHaveLength(2); expect(sends[0]).toEqual(sends[1])
  expect(host.store.memory.entries.list(id).filter(entry => entry.kind === 'user.feedback')).toHaveLength(1)
  expect(host.store.memory.entries.list(id).filter(entry => entry.kind === 'agent.reply')).toHaveLength(2)
  expect(input().value).toBe('')
})

it.each([false, true])('reawakens a stopped conversation with a new message and deduplicates a lost receipt (lost=%s)', async lost => {
  const id = await chat(), task = host.store.cluster.groups.get(id)!, oldJob = task.planning!.id
  await host.request('POST', `task-groups/${id}/stop`, { expected_version: task.version }, { 'idempotency-key': 'stop' })
  await render(); await type('唤醒一下实现 agent'); loseReceipt = lost
  expect(send().disabled).toBe(false)
  expect(document.querySelector('.fc-composer-status')).toBeNull()
  await act(async () => send().click()); await flush()
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('replied'))
  if (lost) { await act(async () => send().click()); await flush() }
  expect(sends).toHaveLength(lost ? 2 : 1)
  expect(sends[0]!.path).toContain(`/task-groups/${id}/plan-requests`)
  if (lost) expect(sends[1]).toEqual(sends[0])
  expect(JSON.parse(sends[0]!.body)).toMatchObject({ feedback: '唤醒一下实现 agent' })
  expect(JSON.parse(sends[0]!.body).intent).toBeUndefined()
  expect(host.store.cluster.groups.list()).toHaveLength(1)
  expect(host.store.cluster.groups.get(id)).toMatchObject({ project_id: 'fixture-project', mode: 'agent', stage: 'replied' })
  expect(host.store.cluster.groups.get(id)?.planning?.id).not.toBe(oldJob)
  expect(host.store.memory.entries.list(id).filter(entry => entry.kind === 'agent.reply')).toHaveLength(2)
  expect(host.store.memory.entries.list(id).filter(entry => entry.content === '唤醒一下实现 agent')).toHaveLength(1)
})

it('keeps a message draft while native execution is still stopping', async () => {
  const id = await chat(), task = host.store.cluster.groups.get(id)!
  task.stage = 'cancelling'; host.store.cluster.groups.save(task)
  await render(); await type('停止后继续')
  expect(send().disabled).toBe(true)
  expect(document.querySelector('.fc-composer-status')).toBeNull()
  await act(async () => input().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
  expect(sends).toHaveLength(0); expect(input().value).toBe('停止后继续')
  task.stage = 'cancelled'; host.store.cluster.groups.save(task)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1100)) })
  expect(send().disabled).toBe(false); expect(input().value).toBe('停止后继续')
})

it.each(['self_check', 'diagnostic'] as const)('reopens a stopped %s chat job without retrying a diagnostic or self-check', async kind => {
  const id = await chat(), task = host.store.cluster.groups.get(id)!
  task.mode = 'agent'; task.planning!.kind = kind
  host.store.cluster.groups.save(task)
  await host.request('POST', `task-groups/${id}/stop`, { expected_version: task.version }, { 'idempotency-key': 'stop' })
  await render(); await type('重新唤起，继续处理用户的新消息')
  expect(send().disabled).toBe(false)
  await act(async () => send().click()); await flush()
  expect(JSON.parse(sends[0]!.body).intent).toBeUndefined()
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('replied'))
  expect(host.store.cluster.groups.get(id)?.planning?.kind).toBe('chat')
  expect(host.engine.taskGroup(id, 'local-owner').grant).toBeUndefined()
})

it.each(['猫猫你在吗', '猫猫不要规划了', '为什么失败？'])('replies to %s on a stopped plan without reopening it, even after a lost receipt', async text => {
  const id = await chat(), task = host.store.cluster.groups.get(id)!
  task.mode = 'plan'; task.planning!.kind = 'plan'; host.store.cluster.groups.save(task)
  await host.request('POST', `task-groups/${id}/stop`, { expected_version: task.version }, { 'idempotency-key': 'stop-plan' })
  const before = structuredClone(host.store.cluster.groups.get(id))
  await render(); await type(text); loseReceipt = true
  expect(document.querySelector('.fc-composer-status')).toBeNull()
  await act(async () => send().click()); await flush()
  await act(async () => send().click()); await flush()
  expect(sends).toHaveLength(2); expect(sends[0]).toEqual(sends[1])
  expect(sends[0]!.path).toContain(`/task-groups/${id}/messages`)
  await vi.waitFor(() => expect(host.store.memory.entries.list(id).filter(entry => entry.kind === 'conversation.reply')).toHaveLength(1))
  expect(host.store.cluster.groups.get(id)).toEqual(before)
  expect(host.store.cluster.plans.count(id)).toBe(0)
})

it('switches the recipient with the task selection and keeps conversation messages separate', async () => {
  const first = await chat('第一段会话'), second = await chat('第二段会话')
  await render(); await type('尚未发送的草稿')
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-chat-sidebar button[aria-pressed="false"]')!.click())
  await flush(); expect(input().value).toBe('')
  await type('发给第一段会话'); await act(async () => send().click()); await flush()
  expect(sends[0]!.path).toContain(`/task-groups/${first}/plan-requests`)
  expect(host.store.memory.entries.list(second).some(entry => entry.content === '发给第一段会话')).toBe(false)
})

it('keeps long-task guidance editable without turning messages into new planning work', async () => {
  const id = await chat(), task = host.store.cluster.groups.get(id)!
  task.stage = 'running'; task.grant_id = 'existing-grant'; host.store.cluster.groups.save(task)
  await render()
  const guidance = input()
  expect(guidance).toBeTruthy(); expect(guidance.disabled).toBe(false)
  expect(input().placeholder).toContain('发送消息，或 @指定接收方')
  expect(document.querySelector('.fc-composer-stop')).toBeTruthy()
  expect(sends).toHaveLength(0)
  expect(host.store.cluster.groups.get(id)).toMatchObject({ stage: 'running', grant_id: 'existing-grant' })
})

it('shows queued cards above the input and promotes one directly to the busy master without disturbing the draft', async () => {
  host.close()
  let finish!: () => void
  const steer = vi.fn(async () => ({ state: 'delivered' as const, code: 'accepted', message: '原轮次已接收' }))
  const run: Reasoner['run'] = async (_r, _i, _s, signal, _c, _session, observe) => {
    observe?.({ thread_id: 'ui-master', turn_id: 'ui-turn', steer })
    await new Promise<void>(resolve => { finish = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    observe?.(undefined)
    return { thread_id: 'ui-master', turn_id: 'ui-turn', output: { title: '忙碌总控', reply: '原任务完成' } }
  }
  host = clusterHost({ supportsSteering: true, run })
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '长任务' }, { 'idempotency-key': 'busy-ui' })
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const id = created.body.task.id
  await render()
  const followup = document.querySelector<HTMLButtonElement>('.fc-followup-control')!
  expect(followup.textContent).toContain('自动引导')
  await act(async () => followup.click())
  await act(async () => document.querySelectorAll<HTMLButtonElement>('.fc-followup-menu button')[1]!.click())
  await type('就像这样'); await act(async () => send().click()); await flush()
  expect(JSON.parse(sends.find(row => row.path.endsWith('/messages'))!.body).delivery).toBe('queue')
  const card = document.querySelector<HTMLElement>('.fc-queued-message')!
  expect(card.textContent).toContain('就像这样'); expect(card.textContent).toContain('排队中')
  expect(card.compareDocumentPosition(input()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(document.querySelector('.fc-chat-log')!.textContent).toContain('就像这样')
  await type('尚未发送的草稿')
  const guide = [...card.querySelectorAll('button')].find(button => button.textContent === '转为引导')!
  expect(guide.disabled).toBe(false)
  await act(async () => { guide.click(); guide.click() }); await flush()
  expect(steer).toHaveBeenCalledOnce(); expect(steer).toHaveBeenCalledWith(expect.stringContaining('就像这样'))
  expect(sends.filter(row => row.path.endsWith('/steer'))).toHaveLength(1)
  expect(document.querySelector('.fc-queued-message')).toBeNull()
  expect(input().value).toBe('尚未发送的草稿')
  expect(document.querySelector('.fc-chat-log')!.textContent).toContain('引导已接收')
  expect([...document.querySelectorAll('.fc-chat-log .fc-message-body')].filter(row => row.textContent === '就像这样')).toHaveLength(1)
  await act(async () => finish()); await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('replied'))
})

it('deletes a queued card without sending it to a runtime and disables guiding an unavailable master', async () => {
  const id = await chat(), message = host.orchestrator.message(id, { text: '待删除的排队消息' }, { actor: 'local-owner', idempotency_key: 'delete-ui' })
  // Hold the persisted inbox while the UI exercises deletion.
  host.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: 0, type: 'conversation.queued', data: { ...message, state: 'queued' } })
  host.orchestrator.close()
  await render()
  const card = document.querySelector<HTMLElement>('.fc-queued-message')!
  const guide = [...card.querySelectorAll('button')].find(button => button.textContent === '转为引导')!
  expect(guide.disabled).toBe(true); expect(guide.title).toContain('没有可引导')
  await type('保留草稿')
  await act(async () => card.querySelector<HTMLButtonElement>('[aria-label="撤回排队消息"]')!.click()); await flush()
  expect(document.querySelector('.fc-queued-message')).toBeNull()
  expect(document.querySelector('.fc-chat-log')!.textContent).not.toContain(message.text)
  expect(input().value).toBe('保留草稿')
  expect(sends.filter(row => row.path.endsWith('/withdraw'))).toHaveLength(1)
  expect(sends.some(row => row.path.endsWith('/steer'))).toBe(false)
})

it('answers failure questions through the master inbox and only retries through the explicit button', async () => {
  const id = await chat(), task = host.store.cluster.groups.get(id)!
  task.title = '总控正在创建任务…'; task.stage = 'planning'; task.mode = 'plan'; task.planning!.kind = 'plan'
  task.planning!.state = 'failed'; task.planning!.error = 'Codex 连续 180 秒未收到当前轮次响应。'
  host.store.cluster.groups.save(task)
  for (const [type, data] of [['turn.steering_target', {}], ['planning.failed', {}]] as const)
    host.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: task.version, type, data })
  await render()
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('连续 180 秒未收到当前轮次响应')
  expect(document.querySelector('.fc-chat-log')?.textContent).not.toContain('turn.steering_target')
  expect(document.querySelector('.fc-chat-title')?.textContent).toBe(task.goal)
  await type('为什么失败？'); await act(async () => send().click()); await flush()
  expect(sends[0]!.path).toContain(`/task-groups/${id}/messages`)
  expect(JSON.parse(sends[0]!.body).intent).toBeUndefined()
  await vi.waitFor(() => expect(host.store.memory.entries.list(id).some(entry => entry.kind === 'conversation.reply')).toBe(true))
  expect(host.store.cluster.groups.get(id)?.planning?.state).toBe('failed')
  expect(host.store.cluster.groups.get(id)?.stage).toBe('planning')
  const retry = [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '重试原任务')!
  await act(async () => retry.click()); await flush()
  expect(sends[1]!.path).toContain(`/task-groups/${id}/plan-requests`)
  expect(JSON.parse(sends[1]!.body).intent).toBe('retry')
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('awaiting_plan_approval'))
})

it('shows the failure phase and real redacted cause from the saved planning event', async () => {
  host.close()
  host = clusterHost({ run: async () => { throw new Error('fetch failed', { cause: Object.assign(new Error('upstream connection closed'), { code: 'ECONNRESET' }) }) } })
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '检测 Agent', mode: 'plan' }, { 'idempotency-key': 'diagnostic-ui' })
  await vi.waitFor(() => expect(host.store.cluster.groups.get(created.body.task.id)?.planning?.state).toBe('failed'))
  await render()
  const log = document.querySelector('.fc-chat-log')!.textContent
  expect(log).toContain('fetch failed'); expect(log).toContain('ECONNRESET')
  expect(log).toContain('失败阶段：调用运行时 · Error')
  expect(log).not.toContain('未生成有效计划')
})

it('groups failed plan validation locally and expands only saved examples without a third call', async () => {
  host.close()
  const step = { id: 'first', role: 'executor', agent_id: 'executor', title: '编写', acceptance: '产物完整', depends_on: [] }
  const steps = Array.from({ length: 18 }, (_, i) => ({ ...step, id: 's' + i,
    exclusive_resources: i < 6 ? ['bad-alias', 'private-resource'] : ['bad-alias'],
    acceptance_items: [{ id: 'a' + i, outcome: '匹配要求' }] }))
  const run = vi.fn<Reasoner['run']>(async (_role, raw) => ({
    thread_id: 'fixture', turn_id: crypto.randomUUID(),
    output: JSON.parse(raw).purpose === 'plan_correction' ? { title: '修正稿', steps } : {
      title: '初稿', steps: [step], execution: { runtime: 'agent_profiles', working_directory: '.',
        tools: ['native'], network_access: false, max_workers: 1, external_data: '无' },
    },
  }))
  host = clusterHost({ run })
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '生成计划', mode: 'plan' }, { 'idempotency-key': 'grouped-errors' })
  const id = created.body.task.id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.planning?.state).toBe('failed'))
  const detail = host.engine.taskGroup(id, 'local-owner'), diagnostic = detail.task.planning!.diagnostic!
  expect(detail.plan).toBeUndefined()
  expect(detail.grant).toBeUndefined()
  expect(diagnostic.issue_count).toBe(42)
  expect(diagnostic.issues).toHaveLength(12)
  expect(JSON.stringify(diagnostic)).not.toMatch(/bad-alias|private-resource/)
  await render()
  const alert = container.querySelector('.fc-chat-log .is-failure article')!
  const body = alert.querySelector('.fc-message-body')!.textContent
  expect(body).toContain('首次未通过')
  expect(body).toContain('execution.working_directory')
  expect(body).toContain('共 42 项问题')
  expect(body).toContain('独占资源格式错误 24 项')
  expect(body).toContain('非独立验收步骤声明验收场景 18 项')
  expect(body).not.toContain('steps.0.exclusive_resources')
  const details = alert.querySelector('details')!
  expect(details.open).toBe(false)
  await act(async () => details.querySelector('summary')!.click())
  expect(details.open).toBe(true)
  expect(details.textContent).toContain('steps.0.exclusive_resources.0')
  expect(details.textContent).toContain('steps.0.acceptance_items')
  expect(details.textContent).toContain('分组抽取的 12 项')
  expect(sends).toHaveLength(0)
  expect(run).toHaveBeenCalledTimes(2)
})

it.each([false, true])('shows directed master/worker exchanges in sequence in the group chat (chatOnly=%s)', async chatOnly => {
  const other = await chat('另一任务'), id = await chat('协作任务'), task = host.store.cluster.groups.get(id)!
  const data = { ticket_id: 'work-one', assignment_id: 'attempt-one', agent_id: 'reviewer-two', agent_name: '第二位核查员', role: 'reviewer' }
  const at = new Date(Date.now() + 1000).toISOString()
  const add = (taskId: string, type: string, text: string) => host.store.cluster.events.add({ task_group_id: taskId, at, version: task.version, type,
    data: { ...data, text, state: 'ready', thread_id: 'worker-session' } })
  // Cross the single-digit sequence boundary with identical timestamps.
  for (let index = 0; index < 9; index++) add(id, 'native.item/completed', '内部工具和推理内容')
  add(other, 'collaboration.reply', '另一任务的回复')
  add(id, 'collaboration.command', '请核查 Strength=0 和 null，验收时保留单位 MPa。')
  add(id, 'collaboration.question', '请总控确认实验条件。')
  add(id, 'collaboration.reply', '核查完成，Strength=0 是实测值，null 是未测试。')
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><style>{STYLES}</style><TaskConversation id={id} chatOnly={chatOnly} compose={!chatOnly} /></PanelProvider>))
  await flush()
  const log = document.querySelector('.fc-chat-log')!, text = log.textContent!
  expect(text).toContain('协作任务'); expect(text).not.toContain('另一任务的回复'); expect(text).not.toContain('内部工具和推理内容')
  const messages = [...log.querySelectorAll('li')].filter(item => item.classList.contains('is-exchange'))
  expect(messages).toHaveLength(3)
  expect(messages.map(item => item.querySelector('header strong')?.textContent)).toEqual(['总控', '第二位核查员', '第二位核查员'])
  expect(messages.map(item => item.querySelector('header')?.textContent)).toEqual([
    expect.stringContaining('→ 第二位核查员'), expect.stringContaining('→ 总控'), expect.stringContaining('→ 总控'),
  ])
  expect(messages.map(item => item.querySelector('.fc-message-body')?.textContent)).toEqual([
    '请开始处理分配的任务。 @第二位核查员', '有问题需要总控确认。', DEFAULT_CHAT_REPLIES.success,
  ])
  expect(text).not.toContain('Strength=0')
  for (const [index, raw] of ['请核查 Strength=0 和 null，验收时保留单位 MPa。', '请总控确认实验条件。', '核查完成，Strength=0 是实测值，null 是未测试。'].entries()) {
    const bubble = messages[index]!.querySelector<HTMLButtonElement>('.fc-message-mask')!
    bubble.focus(); await act(async () => bubble.click())
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('工作项 work-one')
    if (index === 2) expect(document.querySelector('[role="dialog"]')!.textContent).toContain('会话 worker-session')
    expect(document.querySelector('[role="dialog"] .fc-message-original')!.textContent).toBe(raw)
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain('第二位核查员')
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(document.activeElement).toBe(bubble)
  }
  expect(messages.every(item => !item.classList.contains('is-status'))).toBe(true)
  expect(messages.every(item => getComputedStyle(item.querySelector('header span')!).display !== 'none')).toBe(true)
  expect(messages[2]!.textContent).toContain('工作项完成')
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  expect([...document.querySelectorAll('.fc-chat-log li')].filter(item => item.classList.contains('is-exchange'))).toHaveLength(3)
})

it('opens at the newest page, prepends history and drains more than one page of live updates without duplicates', async () => {
  const id = await chat()
  const add = (text: string) => host.orchestrator.memory.record(id, { scope: '', key: text, kind: 'user.feedback', actor: 'local-owner', trust: 'user', content: text })
  for (let index = 1; index <= 205; index++) add(`history-${index}-end`)
  for (let index = 1; index <= 205; index++) {
    host.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: 1, type: 'native.tool', data: { text: '内部工具事件' } })
    host.orchestrator.memory.record(id, { scope: '@master', key: `internal-${index}`, kind: 'model.output', actor: 'runtime', trust: 'context', content: '内部模型原文' })
  }
  await render()
  const texts = () => [...document.querySelectorAll('.fc-chat-log .fc-message-body')].map(item => item.textContent)
  expect(texts()).toContain('history-205-end'); expect(texts()).not.toContain('history-1-end')
  expect(document.body.textContent).not.toContain('后续消息')
  for (let index = 0; index < 3; index++) {
    const older = [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === '加载更早消息')
    if (!older) break
    await act(async () => older.click()); await flush()
  }
  expect(texts()).toContain('history-1-end')
  for (let index = 1; index <= 150; index++) add(`live-${index}-end`)
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  expect(texts()).toContain('history-1-end'); expect(texts()).toContain('live-1-end'); expect(texts()).toContain('live-150-end')
  expect(texts().filter(text => text === 'history-205-end')).toHaveLength(1)
}, 20_000)

it('uses the master dispatch setting for task masks while retaining the original command', async () => {
  const id = await chat(), profile = (await host.request('GET', 'agent-profiles')).body.find((agent: { id: string }) => agent.id === 'orchestrator')
  const { id: masterId, version, ...fields } = profile
  await host.request('PUT', `agent-profiles/${masterId}`, { ...fields, expected_version: version, chat_dispatch: '这件事交给你了。' }, { 'idempotency-key': 'custom-dispatch' })
  const raw = '任务：完整的实际工作内容。\n\n验收：保留证据与实验条件。'
  host.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: 0, type: 'collaboration.command',
    data: { agent_id: 'analyst', agent_name: '分析', text: raw, ticket_id: 'custom-dispatch-work' } })
  await render()
  const bubble = document.querySelector<HTMLButtonElement>('.fc-message-mask')!
  expect(bubble.textContent).toBe('这件事交给你了。 @分析')
  expect(document.querySelector('.fc-chat-log')!.textContent).not.toContain(raw)
  await act(async () => bubble.click())
  expect(document.querySelector('.fc-message-original')!.textContent).toBe(raw)
  expect(host.store.cluster.events.list(0, id).find(event => event.type === 'collaboration.command')!.data.text).toBe(raw)
})

it.each(['ready', 'blocked', 'failed', 'unknown'])('uses per-Agent reply settings for %s and opens the unchanged original safely', async state => {
  const id = await chat(), profiles = (await host.request('GET', 'agent-profiles')).body
  const profile = profiles.find((agent: { id: string }) => agent.id === 'analyst')
  const { id: agentId, version, ...fields } = profile
  await host.request('PUT', `agent-profiles/${agentId}`, { ...fields, expected_version: version,
    chat_replies: { success: '我的答复1', failure: '我的答复2' } }, { 'idempotency-key': 'chat-replies' })
  const raw = '# 实际结果\n\nStrength=0，null 未测试。\n<script>window.injected=true</script>'
  host.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: 0, type: 'collaboration.reply',
    data: { agent_id: agentId, agent_name: '分析', text: raw, state, ticket_id: 'work' } })
  await render()
  const bubble = document.querySelector<HTMLButtonElement>('.fc-message-mask')!
  expect(bubble.textContent).toBe(state === 'ready' ? '我的答复1' : state === 'unknown' ? '已向总控提交回复。' : '我的答复2')
  expect(document.querySelector('.fc-chat-log')!.textContent).not.toContain('实际结果')
  await act(async () => bubble.click())
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.querySelector('pre')!.textContent).toBe(raw); expect(dialog.querySelector('script')).toBeNull()
  expect(host.store.cluster.events.list(0, id).find(item => item.type === 'collaboration.reply')!.data.text).toBe(raw)
})

it('keeps saved replies for a deleted Agent and uses host startup receipts and forwarded-message masks', async () => {
  const id = await chat(), raw = JSON.stringify({ type: 'session.started', thread_id: 'real-thread' }, null, 2)
  for (const [type, text, state] of [['collaboration.started', raw, undefined], ['collaboration.reply', '已删除成员的详细结果', 'ready']] as const)
    host.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: 0, type,
      data: { text, state, agent_id: 'deleted', agent_name: '历史成员', chat_replies: { success: '历史答复1', failure: '历史答复2' } } })
  host.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: 0, type: 'steering.delivered', data: {
    id: 'forward', key: 'conversation-forward:one', target: { label: '历史成员', assignment_id: 'attempt' }, text: '实际补充要求', state: 'delivered' } })
  await render()
  const bubbles = [...document.querySelectorAll<HTMLButtonElement>('.fc-message-mask')]
  expect(bubbles.map(item => item.textContent)).toEqual(['收到', '历史答复1', '请按补充要求继续处理。'])
  await act(async () => bubbles[0]!.click())
  expect(document.querySelector('.fc-message-original')!.textContent).toBe(raw)
  expect(document.querySelector('[role="dialog"]')!.textContent).toContain('运行时实际启动事件')
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="关闭消息原文"]')!.click())
  await act(async () => bubbles[2]!.click())
  expect(document.querySelector('.fc-message-original')!.textContent).toBe('实际补充要求')
})

it('collapses internal command protocols and shows a receipt beside its user message, separately from the actual reply', async () => {
  const id = await chat(), task = host.store.cluster.groups.get(id)!, at = new Date(Date.now() + 1000).toISOString()
  const raw = '任务：核对证据\n\n验收：保留原始数据\n\n完成本工作项并实际验证；结果与问题交给总控，最终仅返回 state 和 summary。ready 仅表示此工作项结束，不代表正式交付已完成。'
  host.store.cluster.events.add({ task_group_id: id, at, version: task.version, type: 'collaboration.command', data: { text: raw, agent_name: '实现', ticket_id: 'internal-work', assignment_id: 'internal-attempt' } })
  const receipt = { id: 'one-message', task_id: id, created_at: at, text: '你在干活吗？', actor: 'local-owner', key: 'one', hash: 'hash', state: 'queued' }
  host.store.cluster.events.add({ task_group_id: id, at, version: task.version, type: 'conversation.queued', data: receipt })
  await render()
  const command = [...document.querySelectorAll('.fc-chat-log li')].find(item => item.classList.contains('is-exchange'))!
  expect(command.querySelector('.fc-message-body')!.textContent).toBe('请开始处理分配的任务。 @实现')
  expect(command.textContent).not.toContain('state 和 summary')
  await act(async () => command.querySelector<HTMLButtonElement>('.fc-message-mask')!.click())
  expect(document.querySelector('.fc-message-original')!.textContent).toBe(raw)
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="关闭消息原文"]')!.click())
  const queued = document.querySelector('.fc-message-queue')!
  expect(queued.textContent).toContain(receipt.text); expect(queued.textContent).toContain('排队中')
  expect(document.querySelector('.fc-chat-log')!.textContent).not.toContain(receipt.text)
  expect(queued.compareDocumentPosition(document.querySelector('.fc-chat-composer')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  host.store.cluster.events.add({ task_group_id: id, at, version: task.version, type: 'conversation.replied', data: { ...receipt, state: 'replied', reply: '执行 Agent 正在运行，暂未返回结果。' } })
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  const rows = [...document.querySelectorAll('.fc-chat-log li')]
  expect(rows.filter(item => item.querySelector('.fc-message-body')?.textContent === receipt.text)).toHaveLength(1)
  const answer = rows.find(item => item.querySelector('.fc-message-body')?.textContent === '执行 Agent 正在运行，暂未返回结果。')!
  expect(answer.querySelector('header strong')!.textContent).toBe('总控'); expect(answer.classList.contains('is-user')).toBe(false)
})

it('shows a descriptive title and live execution state separately while keeping the master as the recipient', async () => {
  const id = await chat(), task = host.store.cluster.groups.get(id)!
  task.title = '能力测试（待用户确认，本轮不执行）'; task.stage = 'running'; host.store.cluster.groups.save(task)
  await render()
  expect(document.querySelector('.fc-chat-title')!.textContent).toBe('能力测试')
  expect(document.querySelector('.fc-chat-heading .fc-badge')!.textContent).toBe('正在执行')
  await type('你在干活吗？'); await act(async () => send().click()); await flush()
  expect(sends[0]!.path).toContain(`/task-groups/${id}/messages`)
  expect(sends.some(item => item.path.endsWith('/plan-requests') || item.path.endsWith('/steering'))).toBe(false)
  expect(input().placeholder).toContain('发送消息，或 @指定接收方')
  expect(host.store.cluster.groups.get(id)!.stage).toBe('running')
})

it.each(['running', 'waiting_input', 'awaiting_plan_approval', 'awaiting_execution_approval', 'planning', 'replied', 'completed'] as const)('keeps %s messages with the task master instead of blindly replanning', async stage => {
  const id = await chat(), task = host.store.cluster.groups.get(id)!
  task.mode = 'plan'; task.stage = stage; task.planning!.kind = 'plan'
  if (stage === 'planning') { task.planning!.state = 'failed'; task.planning!.error = '调用失败，请明确重试。' }
  host.store.cluster.groups.save(task)
  const before = structuredClone(task)
  await render(); await type('和我随便说一句话'); await act(async () => send().click()); await flush()
  expect(sends).toHaveLength(1); expect(sends[0]!.path).toContain(`/task-groups/${id}/messages`)
  await vi.waitFor(() => expect(host.store.cluster.events.recent(id).some(event => event.type === 'conversation.replied')).toBe(true))
  expect(host.store.cluster.groups.get(id)).toEqual(before)
  expect(host.store.cluster.plans.count(id)).toBe(0)
})

it('submits a skip request through the group chat and shows one message with the control receipt and new plan', async () => {
  host.close()
  host = clusterHost({ run: async (_role, input) => {
    const body = JSON.parse(input)
    return { thread_id: 'master', turn_id: 'reply', output: body.purpose === 'task_message'
      ? { reply: '正在调整本任务，保留已有成果并等待新计划确认。', forward: null, control: 'replan' }
      : { title: '仅验证已有成果', steps: [{ id: 'verify', role: 'verifier', title: '核查已有成果，记录报错步骤跳过', acceptance: '核对文件', depends_on: [] }] } }
  } })
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '检测各 Agent', mode: 'plan' }, { 'idempotency-key': 'plan-task' })
  const id = created.body.task.id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('awaiting_plan_approval'))
  const task = host.store.cluster.groups.get(id)!; task.stage = 'waiting_input'; host.store.cluster.groups.save(task)
  await render(); expect(document.querySelector('.fc-composer-status')).toBeNull()
  await type('跳过报错的子 Agent，保留成果继续验证'); await act(async () => send().click())
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('awaiting_plan_approval'))
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  const rows = [...document.querySelectorAll('.fc-chat-log .fc-message-body')]
  expect(rows.filter(row => row.textContent === '跳过报错的子 Agent，保留成果继续验证')).toHaveLength(1)
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('已提交计划调整请求')
  expect(document.querySelector('.fc-chat-log')?.textContent).not.toContain('等待新计划确认')
  expect(document.querySelector('.fc-chat-log')?.textContent).not.toContain('核查已有成果，记录报错步骤跳过')
  const plans = [...document.querySelectorAll<HTMLButtonElement>('.fc-message-mask')].filter(button => button.textContent?.includes('已保存工作计划'))
  expect(plans).toHaveLength(2)
  await act(async () => plans[1]!.click())
  expect(document.querySelector('.fc-message-preview')?.textContent).toContain('核查已有成果，记录报错步骤跳过')
  expect(host.store.cluster.groups.list()).toHaveLength(1); expect(host.store.cluster.plans.count(id)).toBe(2)
})

it('queries a lost master-message receipt with the original body and key without duplicating the reply', async () => {
  const id = await chat(), task = host.store.cluster.groups.get(id)!
  task.stage = 'running'; host.store.cluster.groups.save(task)
  await render(); await type('只问一次当前进度'); loseReceipt = true
  await act(async () => send().click()); await flush()
  expect(input().disabled).toBe(true); expect(send().textContent).toBe('重试发送')
  await act(async () => send().click()); await flush()
  expect(sends).toHaveLength(2); expect(sends[0]).toEqual(sends[1])
  expect(host.store.memory.entries.list(id).filter(entry => entry.kind === 'conversation.user')).toHaveLength(1)
  await vi.waitFor(() => expect(host.store.memory.entries.list(id).filter(entry => entry.kind === 'conversation.reply')).toHaveLength(1))
})

it('opens read-only group chats at the newest message, follows replies, preserves older reading and resets on switching', async () => {
  const height = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function(this: Element) {
    return this.matches('.fc-conversation-scroll') ? this.querySelectorAll('.fc-chat-log > li').length * 120 : 0
  })
  const client = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(200)
  try {
    const id = await chat('需要默认定位末尾的历史对话')
    const add = (key: string) => host.orchestrator.memory.record(id, { scope: '', key, kind: 'agent.reply', actor: 'orchestrator', role: 'orchestrator', trust: 'context', content: key })
    for (let index = 0; index < 12; index++) add('已保存的回复' + index)
    const show = async (id: string, intro?: { key: string; order: number; at: string; author: string; text: string; kind: string; source: string }[]) => {
      await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><TaskConversation id={id} chatOnly approvals={false} intro={intro} /></PanelProvider>)); await flush()
    }
    await show(id)
    const viewport = document.querySelector<HTMLDivElement>('.fc-conversation-scroll')!
    expect(viewport.scrollTop).toBeGreaterThan(0); expect(viewport.scrollTop).toBe(viewport.scrollHeight)
    add('底部继续跟随的回复')
    await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
    expect(viewport.scrollTop).toBe(viewport.scrollHeight)
    await act(async () => { viewport.scrollTop = 20; viewport.dispatchEvent(new Event('scroll', { bubbles: true })) })
    add('阅读旧记录时到达的回复')
    await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
    expect(viewport.scrollTop).toBe(20)
    const next = await chat('切换后新对话的独有内容')
    await show(next)
    await vi.waitFor(() => expect(viewport.textContent).toContain('切换后新对话的独有内容'))
    expect(viewport.scrollTop).toBe(viewport.scrollHeight)
    const before = viewport.scrollHeight
    await show(next, [{ key: 'external-new-reply', order: 999, at: new Date().toISOString(), author: '总控', text: '同会话后续的新回复', kind: '总控回复', source: 'fixture' }])
    expect(viewport.scrollHeight).toBeGreaterThan(before); expect(viewport.scrollTop).toBe(viewport.scrollHeight)
  } finally { height.mockRestore(); client.mockRestore() }
})

it('keeps the reading position when live updates arrive while an older page is loading', async () => {
  const id = await chat()
  const add = (text: string) => host.orchestrator.memory.record(id, { scope: '', key: text, kind: 'user.feedback', actor: 'local-owner', trust: 'user', content: text })
  for (let index = 0; index < 205; index++) add(`scroll-history-${index}`)
  await render()
  const viewport = document.querySelector<HTMLDivElement>('.fc-conversation-scroll')!
  Object.defineProperty(viewport, 'scrollHeight', { configurable: true, get: () => viewport.querySelectorAll('.fc-chat-log li').length * 10 })
  viewport.scrollTop = 30
  const originalFetch = globalThis.fetch
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path.includes('before_entry=')) await gate
    return originalFetch(path, init)
  })
  const older = [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === '加载更早消息')!
  await act(async () => older.click()); await flush()
  add('live-while-loading')
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  expect(viewport.scrollTop).toBe(30)
  const height = viewport.scrollHeight
  await act(async () => release()); await flush()
  expect(viewport.scrollTop).toBe(30 + viewport.scrollHeight - height)
  expect(viewport.textContent).toContain('live-while-loading')
})
