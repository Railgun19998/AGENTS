// @vitest-environment jsdom
/** Exercise the real feed hooks and message UI with local, in-memory HTTP responses only. */
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GroupChatMessages, TaskConversation, type ChatMessage } from '../src/client/agents.tsx'
import { WorkspacePage } from '../src/client/workspace.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import { conversationProgressMessages } from '../src/client/conversation-feed.ts'
import type { ClusterEvent } from '../src/cluster/model.ts'
import type { ChatToolEvent } from '../src/cluster/chat-tools.ts'
import type { ConversationPage } from '../src/cluster/conversations.ts'
import type { ProgressBroadcast } from '../src/cluster/progress-broadcast.ts'
import type { T } from '../src/client/text.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root, container: HTMLDivElement, events: ClusterEvent[], tools: ChatToolEvent[], page: ConversationPage
const at = (second: number) => `2026-12-06T13:00:${String(second).padStart(2, '0')}.000Z`
const longTitle = '检查并发工作项过程播报气泡及交互效果'
const broadcast = (text: string, kind: 'progress' | 'thinking' = 'progress'): ProgressBroadcast => ({
  kind, text, summary: text.split('\n').slice(0, 3).join('\n').slice(0, 360), state: 'streaming', truncated: false,
  thread_id: 'thread', message_id: 'same-native-message',
})
function event(seq: number, type: string, data: Record<string, unknown>, second = seq): ClusterEvent {
  return { seq, task_group_id: 'task', version: 1, at: at(second), type, data }
}
function worker(index = 1, attempt = 1) {
  return { agent_id: 'executor', agent_name: '执行员', role: 'executor', ticket_id: 'ticket-' + index,
    step_index: index, step_title: index === 1 ? longTitle : '检查类型', attempt, assignment_id: `run-${index}-${attempt}` }
}
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(item =>
  item.getAttribute('aria-label') === label || item.textContent?.trim() === label)!
const log = () => container.querySelector<HTMLOListElement>('.fc-chat-log')!
const rows = () => [...log().querySelectorAll<HTMLLIElement>(':scope > li')]
const previews = () => [...log().querySelectorAll<HTMLButtonElement>('.fc-progress-preview')]
async function click(element: HTMLElement | string) {
  const target = typeof element === 'string' ? button(element) : element
  expect(target).toBeTruthy()
  await act(async () => target.click())
}
async function render(node: ReactNode) {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>{node}</PanelProvider>))
}
async function task() {
  await render(<TaskConversation id="task" chatOnly approvals={false} />)
}
async function refresh() { await act(async () => { document.dispatchEvent(new Event('visibilitychange')); await new Promise(resolve => setTimeout(resolve, 0)) }) }

beforeEach(() => {
  events = []; tools = []; localStorage.clear()
  page = { conversation: { id: 'chat', owner: 'fixture', title: '普通对话', next_seq: 2, created_at: at(0), updated_at: at(9) },
    has_older: false, next_revision: 1, messages: [{ id: 'input', seq: 1, conversation_id: 'chat', attachment_ids: [],
      text: '先检查一下', state: 'replied', reply: '正式回复', created_at: at(0), replied_at: at(9) }] }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    expect(init?.method ?? 'GET').toBe('GET')
    const url = new URL(path, 'http://fixture.local'), route = url.pathname.replace('/orchestrator/api/', '')
    let body: unknown
    if (route === 'agent-avatars') body = {}
    else if (route === 'agent-profiles') body = []
    else if (route === 'harness-settings') body = { version: 1, permission_mode: 'auto' }
    else if (route === 'agent-profiles/orchestrator/models') body = { runtime: 'codex', status: 'unavailable', models: [], detail: 'fixture' }
    else if (route === 'conversations') body = { items: [page.conversation] }
    else if (route === 'conversations/chat') {
      const incremental = url.searchParams.has('after_revision'), cursor = Number(url.searchParams.get('after_tool') ?? 0)
      body = { ...page, incremental, messages: incremental ? [] : page.messages,
        tools: { requests: [], events: tools.slice(incremental ? cursor : 0) }, next_tool: tools.length }
    } else if (route === 'task-groups/task') body = { task: { id: 'task', version: 1, stage: 'completed' }, work_items: [] }
    else if (route === 'task-groups/task/activity') {
      const cursor = Number(url.searchParams.get('after_event') ?? 0)
      body = { events: events.filter(item => item.seq > cursor), entries: [], next_event: Math.max(0, ...events.map(item => item.seq)),
        next_entry: 0, before_event: 0, before_entry: 0, has_older: false }
    } else if (route === 'projects' || route === 'artifacts' || route.startsWith('attachment-runs/') || route.endsWith('/attachments')) body = []
    else throw new Error('Unexpected fixture endpoint: ' + route)
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
  }))
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove(); vi.unstubAllGlobals()
})

it('links legacy intermediate replies to the exact worker and assignment, including steered inputs', async () => {
  const analysis = { ...worker(2), agent_id: 'analyst', agent_name: '分析', role: 'analyst', step_title: '汇总量化数据与M1归因' }
  const reply = { id: 'a', agent_id: 'analyst', parent_input_id: analysis.assignment_id, input_id: 'guide', created_at: at(3), text: '开始核对' }
  events = [event(1, 'collaboration.started', { ...analysis, text: 'started' }),
    event(2, 'collaboration.started', { ...worker(1), text: 'other' }),
    event(3, 'assistant.message', reply),
    event(4, 'assistant.message', { ...reply, id: 'b', created_at: at(4), agent_id: 'orchestrator' }),
    event(5, 'assistant.message', { ...reply, id: 'c', created_at: at(5), parent_input_id: 'other-run' })]
  await task()
  expect(rows().map(row => row.querySelector('strong')?.textContent)).toEqual(['分析', '执行员', '分析', '总控', '分析'])
  expect(rows()[2]!.querySelector('.fc-chat-avatar')?.getAttribute('data-agent-id')).toBe('analyst')
  expect(rows()[2]!.querySelector('.fc-work-item-tag')?.textContent).toContain('#2 汇总量化数据')
  expect(rows().slice(3).every(row => !row.dataset.workItem)).toBe(true)
  await click(rows()[2]!.querySelector<HTMLButtonElement>('.fc-work-item-tag')!)
  expect(log().querySelectorAll('.is-work-item-selected')).toHaveLength(2)
})

it('keeps the saved worker name and retry without the dispatch page or a current profile', async () => {
  const reply = { ...worker(2, 3), agent_id: 'custom', agent_name: '数据复核员', id: 'x', created_at: at(1), text: '核对中' }
  events = [event(1, 'assistant.message', reply),
    event(2, 'assistant.message', { ...reply, state: 'completed', text: '已核对' })]
  await task()
  expect(rows()).toHaveLength(1)
  expect(rows()[0]!.querySelector('header')?.textContent).toContain('数据复核员·#2 检查类型第 3 次')
  expect(rows()[0]!.textContent).toContain('已核对')
})

it('renders each collaboration broadcast in chronological order beside formal replies', async () => {
  events = [event(4, 'collaboration.reply', { ...worker(), text: '交付原文', state: 'ready' }),
    event(2, 'collaboration.progress', { ...worker(), ...broadcast('第二条') }),
    event(1, 'collaboration.progress', { ...worker(), ...broadcast('第一条') }),
    event(3, 'collaboration.progress', { ...worker(2), ...broadcast('第三条', 'thinking') })]
  await task()
  expect(previews().map(item => item.textContent)).toEqual(['第一条', '第二条', '第三条'])
  expect([...log().querySelectorAll<HTMLLIElement>('[data-message-key]')].map(item => item.dataset.messageKey)).toEqual(['event:1', 'event:2', 'event:3', 'event:4'])
  expect(log().querySelectorAll('.fc-thought-chain')).toHaveLength(1)
  expect(log().querySelector('.fc-thought-chain-body')).toBeTruthy()
  expect(log().querySelectorAll('.fc-progress-label')).toHaveLength(3)
  expect(log().textContent).toContain('过程同步'); expect(log().textContent).toContain('思考摘要')
  expect(rows()[1]!.classList.contains('is-progress')).toBe(false)
  expect(log().querySelector('.fc-message-mask')).toBeTruthy()
})

it('uses the same numbered short task header for commands, starts, replies and rerun progress', async () => {
  events = ['command', 'started', 'reply', 'question', 'progress'].map((type, index) => event(index + 1, 'collaboration.' + type, {
    ...worker(1, index === 4 ? 3 : 1), ...(type === 'progress' ? broadcast('重跑同步') : { text: '原文', state: 'ready' }),
  }))
  await task()
  const tags = [...log().querySelectorAll<HTMLButtonElement>('.fc-work-item-tag')]
  expect(tags).toHaveLength(5)
  for (const tag of tags) {
    expect(tag.textContent).toBe('#1 ' + Array.from(longTitle).slice(0, 12).join('') + '…')
    expect(tag.title).toBe(longTitle)
  }
  expect(rows()[4]!.querySelector('.fc-thought-step-meta')?.textContent).toContain('执行员·#1')
  expect(rows()[4]!.textContent).toContain('第 3 次')
  expect(log().querySelectorAll('.fc-work-attempt')).toHaveLength(1)
  await click(previews()[0]!)
  expect(document.querySelector('.fc-message-meta')?.textContent).toContain('#1 ' + longTitle + ' · 第 3 次')
})

it('highlights all messages for a ticket across reruns and cancels on another click', async () => {
  events = [event(1, 'collaboration.command', { ...worker(), text: '指令' }),
    event(2, 'collaboration.reply', { ...worker(), text: '回复', state: 'ready' }),
    event(3, 'collaboration.progress', { ...worker(1, 2), ...broadcast('同一工作项重跑') }),
    event(4, 'collaboration.progress', { ...worker(2), ...broadcast('其他工作项') })]
  await task()
  const tag = log().querySelector<HTMLButtonElement>('.fc-work-item-tag')!
  await click(tag)
  expect(log().querySelectorAll('.is-work-item-selected')).toHaveLength(3)
  expect(log().querySelectorAll('.is-work-item-muted')).toHaveLength(1)
  expect(log().querySelectorAll('.fc-work-item-tag[aria-pressed="true"]')).toHaveLength(3)
  expect(rows()[0]!.dataset.workColor).not.toBe(log().querySelector<HTMLLIElement>('[data-message-key="event:4"]')!.dataset.workColor)
  await click(tag)
  expect(log().querySelectorAll('.is-work-item-selected, .is-work-item-muted')).toHaveLength(0)
})

it('previews only a few thinking lines and opens the complete retained redacted text as plain text', async () => {
  const text = ['第一行摘要', '第二行', '第三行', '第四行原文 token=[REDACTED]', '<img src=x onerror=alert(1)>'].join('\n')
  events = [event(1, 'collaboration.progress', { ...worker(), ...broadcast(text, 'thinking'), truncated: true })]
  await task()
  expect(previews()[0]!.textContent).toBe('第一行摘要\n第二行\n第三行…')
  expect(log().textContent).not.toContain('第四行原文')
  await click(previews()[0]!)
  expect(document.querySelector('[role="dialog"] .fc-message-preview')?.textContent).toBe(text)
  expect(document.querySelector('[role="dialog"] img')).toBeNull()
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('长度上限')
  await click('关闭消息原文')
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})

it('bounds a long single-line preview even when no server summary is present', async () => {
  const text = '长'.repeat(900)
  events = [event(1, 'collaboration.progress', { ...worker(), ...broadcast(text, 'thinking'), summary: '' })]
  await task()
  expect(previews()[0]!.textContent).toHaveLength(361)
  await click(previews()[0]!)
  expect(document.querySelector('.fc-message-preview')?.textContent).toBe(text)
})

it('collapses broadcasts from the ThoughtChain card without a top-right toggle, retains replies and includes new broadcasts on expansion', async () => {
  events = [event(1, 'collaboration.progress', { ...worker(), ...broadcast('初始同步') }),
    event(2, 'collaboration.reply', { ...worker(), text: '回复原文', state: 'ready' })]
  await task()
  expect(button('折叠过程播报')).toBeUndefined()
  await click('收起')
  expect(button('展开').getAttribute('aria-expanded')).toBe('false')
  expect(previews()).toHaveLength(0); expect(log().querySelector('.fc-message-mask')).toBeTruthy()
  events.push(event(3, 'collaboration.progress', { ...worker(), ...broadcast('折叠期间的新同步') }))
  await refresh()
  expect(previews()).toHaveLength(1)
  await click('展开')
  expect(previews().map(item => item.textContent)).toEqual(['初始同步', '折叠期间的新同步'])
})

it('shows the failure time separately from submission and preserves old rows without a failure time', async () => {
  const failed = { ...page.messages[0]!, state: 'failed' as const, reply: undefined, replied_at: undefined, error: '启动失败' }
  page.messages = [{ ...failed, failed_at: at(26) }, { ...failed, id: 'legacy', seq: 2, created_at: at(30) }]
  await render(<WorkspacePage conversationId="chat" onSelect={() => {}} />)
  expect(rows().map(row => row.querySelector('time')?.dateTime)).toEqual([at(0), at(26), at(30), at(30)])
})

it('merges ordinary conversation progress incrementally without duplicates or a #1 label', async () => {
  tools = [{ type: 'tool.call', tool: 'Read', at: at(1) },
    { type: 'conversation.progress', at: at(2), agent_name: '总控', message_id: 'input', progress: broadcast('聊天同步') }]
  await render(<WorkspacePage conversationId="chat" onSelect={() => {}} />)
  expect(previews().map(item => item.textContent)).toEqual(['聊天同步'])
  expect([...log().querySelectorAll<HTMLLIElement>('[data-message-key]')].map(item => item.dataset.messageKey)).toEqual(['chat:input', 'progress:chat:1', 'reply:input'])
  expect([...log().querySelectorAll('header')].map(item => item.textContent).join('')).not.toContain('#1')
  expect(log().querySelector('.fc-work-item-tag')).toBeNull()
  const first = previews()[0]
  tools.push({ type: 'conversation.progress', at: at(3), agent_name: '总控', message_id: 'input', progress: broadcast('聊天思考', 'thinking') })
  await refresh()
  expect(previews().map(item => item.textContent)).toEqual(['聊天同步', '聊天思考'])
  expect(log().querySelectorAll('.fc-thought-chain')).toHaveLength(1)
  expect(previews()[0]).toBe(first)
  await refresh(); expect(previews()).toHaveLength(2)
  expect(button('折叠过程播报')).toBeUndefined()
  await click('收起')
  expect(previews()).toHaveLength(0); expect(log().textContent).toContain('正式回复')
  await click('展开'); expect(previews()).toHaveLength(2)
})

it('displays native text outside the collapsed work record, as literal text with no invented input attribution', async () => {
  const messages = conversationProgressMessages([
    { type: 'conversation.progress', at: at(1), progress: broadcast('思考', 'thinking') },
    { type: 'conversation.progress', at: at(2), progress: { ...broadcast('正在检查 <img src=x>'), kind: 'native_message', state: 'completed' } },
  ], 'first')
  await render(<GroupChatMessages id="first" messages={messages} />)
  const item = container.querySelector('[data-message-key="progress:first:1"]')!
  expect(item.textContent).toContain('正在检查 <img src=x>')
  expect(item.querySelector('img')).toBeNull()
  expect(item.textContent).toContain('原生消息')
})

it('keeps identical ordinary progress paragraphs as separate bubbles and leaves input events unchanged', () => {
  const update: ChatToolEvent = { type: 'conversation.progress', at: at(1), progress: broadcast('相同文字') }
  const input = [update, update], original = JSON.stringify(input)
  const messages = conversationProgressMessages(input, 'chat')
  expect(messages.map(item => item.key)).toEqual(['progress:chat:0', 'progress:chat:1'])
  expect(messages.every(item => !item.workItem)).toBe(true)
  expect(JSON.stringify(input)).toBe(original)
})

it('does not number master task progress and resets highlight when switching conversations', async () => {
  events = [event(1, 'collaboration.progress', { agent_id: 'orchestrator', agent_name: '总控', ...broadcast('总控同步') })]
  await task()
  expect(log().querySelector('header')?.textContent).not.toContain('#1')
  expect(log().querySelector('.fc-work-item-tag')).toBeNull()
  const messages: ChatMessage[] = [{ key: 'one', at: at(1), order: 1, author: '执行员', text: '同步', kind: '过程同步', source: '',
    workItem: { id: 'ticket', index: 1, title: '短任务', attempt: 1 }, progress: broadcast('同步') }]
  await render(<GroupChatMessages id="first" messages={messages} />)
  await click(log().querySelector<HTMLButtonElement>('.fc-work-item-tag')!)
  expect(log().querySelector('.is-work-item-selected')).toBeTruthy()
  await render(<GroupChatMessages id="second" messages={messages} />)
  expect(log().querySelector('.is-work-item-selected')).toBeNull()
  expect(log().querySelector('.fc-work-item-tag')?.textContent).toBe('#1 短任务')
})
