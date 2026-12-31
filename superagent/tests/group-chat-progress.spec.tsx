// @vitest-environment jsdom
/** Exercise the real feed hooks and message UI with local, in-memory HTTP responses only. */
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GroupChatMessages, TaskConversation, type ChatMessage } from '../src/client/agents.tsx'
import { WorkspacePage } from '../src/client/workspace.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import { conversationProgressMessages } from '../src/client/conversation-feed.ts'
import type { ClusterEvent, TaskGroupDetail, WorkerParticipation } from '../src/cluster/model.ts'
import type { ChatToolEvent } from '../src/cluster/chat-tools.ts'
import type { ConversationPage } from '../src/cluster/conversations.ts'
import type { ProgressBroadcast } from '../src/cluster/progress-broadcast.ts'
import type { T } from '../src/client/text.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root, container: HTMLDivElement, events: ClusterEvent[], entries: Record<string, unknown>[], profiles: Record<string, unknown>[], tools: ChatToolEvent[], page: ConversationPage
let liveTask: Pick<TaskGroupDetail, 'participants' | 'work_items'> & { task: Partial<TaskGroupDetail['task']> }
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
  events = []; entries = []; profiles = []; tools = []; localStorage.clear()
  liveTask = { task: { id: 'task', version: 1, stage: 'completed' }, work_items: [] }
  page = { conversation: { id: 'chat', owner: 'fixture', title: '普通对话', next_seq: 2, created_at: at(0), updated_at: at(9) },
    has_older: false, next_revision: 1, messages: [{ id: 'input', seq: 1, conversation_id: 'chat', attachment_ids: [],
      text: '先检查一下', state: 'replied', reply: '正式回复', created_at: at(0), replied_at: at(9) }] }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    expect(init?.method ?? 'GET').toBe('GET')
    const url = new URL(path, 'http://fixture.local'), route = url.pathname.replace('/orchestrator/api/', '')
    let body: unknown
    if (route === 'agent-avatars') body = {}
    else if (route === 'agent-profiles') body = profiles
    else if (route === 'harness-settings') body = { version: 1, permission_mode: 'auto' }
    else if (route === 'agent-profiles/orchestrator/models') body = { runtime: 'codex', status: 'unavailable', models: [], detail: 'fixture' }
    else if (route === 'conversations') body = { items: [page.conversation] }
    else if (route === 'conversations/chat') {
      const incremental = url.searchParams.has('after_revision'), cursor = Number(url.searchParams.get('after_tool') ?? 0)
      body = { ...page, incremental, messages: incremental ? page.messages.filter(row => (row.revision ?? 0) > Number(url.searchParams.get('after_revision'))) : page.messages,
        tools: { requests: page.tools?.requests ?? [], events: tools.slice(incremental ? cursor : 0) }, next_tool: tools.length }
    } else if (route === 'task-groups/task') body = liveTask
    else if (route === 'task-groups/task/steering') body = { targets: [] }
    else if (route === 'task-groups/task/messages') body = { items: [] }
    else if (route === 'task-groups/task/activity') {
      const cursor = Number(url.searchParams.get('after_event') ?? 0)
      const entryCursor = Number(url.searchParams.get('after_entry') ?? 0)
      body = { events: events.filter(item => item.seq > cursor), entries: entries.filter(item => Number(item.seq) > entryCursor),
        next_event: Math.max(0, ...events.map(item => item.seq)),
        next_entry: Math.max(0, ...entries.map(item => Number(item.seq))), before_event: 0, before_entry: 0, has_older: false }
    } else if (route === 'projects' || route === 'artifacts' || route.startsWith('attachment-runs/') || route.endsWith('/attachments')) body = []
    else throw new Error('Unexpected fixture endpoint: ' + route)
    return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
  }))
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove(); vi.unstubAllGlobals()
})

it('keeps legacy startup receipts without echoing resumption claims on dispatch or reply', async () => {
  events = [
    event(1, 'collaboration.command', { ...worker(1, 2), resumption: 'requested', text: 'dispatch' }),
    event(2, 'collaboration.started', { ...worker(1, 2), resumption: 'confirmed', text: 'started' }),
    event(3, 'collaboration.reply', { ...worker(1, 2), resumption: 'unconfirmed', text: 'conflict', state: 'blocked' }),
    event(4, 'collaboration.started', { ...worker(2, 2), resumption: 'fresh', text: 'started' }),
    event(5, 'collaboration.started', { ...worker(3, 2), thread_id: 'legacy', text: 'started' }),
  ]
  await task()
  const visible = rows().map(row => row.textContent)
  expect(visible[0]).not.toMatch(/会话|等待回执/)
  expect(visible[1]).toContain('已确认续接原会话')
  expect(visible[2]).not.toContain('会话')
  expect(visible[3]).toContain('新建会话')
  expect(visible[4]).not.toContain('续接')
})

it('shows one real session action per startup, preserving the custom dispatch and separating strict failures', async () => {
  profiles = [{ id: 'orchestrator', name: '总控', chat_dispatch: 'GO WORK！GO WORK！' }]
  events = ['new', 'continued', 'restored', 'switched'].flatMap((session_action, i) => {
    const info = { ...worker(i + 1), resumption: i === 0 || i === 3 ? 'fresh' : 'confirmed', session_action }
    return [event(i * 3 + 1, 'collaboration.command', { ...info, text: '执行内容' }),
      event(i * 3 + 2, 'collaboration.started', { ...info, text: '实际原生回执' }),
      event(i * 3 + 3, 'collaboration.reply', { ...info, text: '工作报告', state: 'ready' })]
  })
  events.push(event(13, 'native.rework_session_unavailable', { ...worker(5) }),
    event(14, 'native.session.paused', { ...worker(6), reason: 'incompatible', message: '授权收缩的详细说明' }))
  await task()
  for (const text of ['新建会话', '原会话继续执行', '原会话已恢复', '已切换新会话', '原会话不可用', '原会话不符合当前授权', '已暂停，等待处理'])
    expect(log().textContent?.split(text)).toHaveLength(2)
  expect(log().textContent?.split('GO WORK！GO WORK！')).toHaveLength(5)
  expect(log().textContent).not.toMatch(/本次为新调用|授权收缩的详细说明|实际原生回执/)
  await click(rows()[1]!.querySelector<HTMLButtonElement>('.fc-message-mask')!)
  expect(document.querySelector('.fc-message-preview')?.textContent).toContain('实际原生回执')
})

it('retains first-event order and the highest revision when an input, a stream and its replay share a timestamp', async () => {
  const reply = { id: 'a', input_id: 'root', seq: 1, agent_id: 'orchestrator', created_at: at(2), text: '开', revision: 1, state: 'streaming' }
  const question = { id: 'question', actor: 'local-owner', text: '再问', state: 'running', created_at: at(2) }
  events = [event(1, 'assistant.message', reply, 2),
    event(2, 'conversation.running', question, 2),
    event(3, 'assistant.message', { ...reply, state: 'completed', revision: 2, text: '开始检查', blocks: [{ type: 'markdown', text: '**已开始**' }] }, 2),
    event(4, 'conversation.replied', { ...question, state: 'replied', reply: '答复' }, 2),
    event(5, 'assistant.message', reply, 3)]
  await task()
  expect(rows().map(row => row.dataset.messageKey)).toEqual(['assistant:a', 'message:question', 'message-reply:question'])
  expect(rows()[0]!.textContent).toContain('开始检查')
  expect(rows()[0]!.querySelector('.fc-message-body strong')?.textContent).toBe('已开始')
})

it('renders native Markdown and code once per message identity across repeated delivery without collapsing equal replies', async () => {
  const text = '**进展**\n\n```json\n{"action":"resume"}\n```'
  const first = { ...worker(1), ...broadcast(text), kind: 'native_message', state: 'completed' }
  events = [event(1, 'collaboration.progress', first),
    event(2, 'collaboration.progress', { ...first, message_id: 'independent' }),
    event(3, 'collaboration.progress', { ...first, ...worker(2) })]
  await task()
  expect(rows()).toHaveLength(3)
  const original = rows()[0]!
  events.push(event(4, 'collaboration.progress', first))
  await refresh()
  expect(rows()).toHaveLength(3)
  expect(rows()[0]).toBe(original)
  for (const row of rows()) {
    expect(row.querySelector('.fc-message-body strong')?.textContent).toBe('进展')
    expect(row.querySelector('.fc-message-body code')?.textContent).toContain('{"action":"resume"}')
    expect(row.querySelector('.fc-copy-reply')).toBeTruthy()
  }
})

it('keeps parallel workers, repeated greetings and proactive messages in separate original bubbles after the report', async () => {
  const a = { ...worker(11), agent_id: 'analyst', agent_name: '遥奈', role: 'analyst' }
  const b = { ...worker(12), agent_name: '琴纱月', step_title: '实现G1归属与答疑闭环' }
  const greeting = { kind: 'native_message', text: '你好！', state: 'completed' }
  events = [event(1, 'collaboration.progress', { ...a, ...greeting }),
    event(2, 'collaboration.progress', { ...b, ...greeting }, 1),
    event(3, 'collaboration.progress', { ...a, ...greeting }, 1),
    event(4, 'collaboration.progress', { ...a, ...greeting }, 1),
    ...['正在核对。', '已核对。'].map((text, i) => event(5 + i, 'collaboration.progress',
      { ...a, kind: 'progress', assistant_text: true, text, state: 'completed' }))]
  await task()
  expect(rows().map(row => row.querySelector('header strong')?.textContent)).toEqual(['遥奈', '琴纱月', '遥奈', '遥奈', '遥奈', '遥奈'])
  expect(rows().map(row => row.querySelector('.fc-message-body')?.textContent)).toEqual(['你好！', '你好！', '你好！', '你好！', '正在核对。', '已核对。'])
  const before = rows()
  for (const [i, row] of before.entries()) {
    expect(row.querySelector('.fc-chat-avatar')?.getAttribute('data-agent-id')).toBe(i === 1 ? 'executor' : 'analyst')
    expect(row.querySelector('.fc-work-item-tag')?.textContent).toContain(i === 1 ? '#12 实现G1归属与答疑闭环' : '#11 检查类型')
    expect(row.querySelector('time')?.dateTime).toBe(events[i]!.at)
    expect(row.querySelector('.fc-message-actions button')).toBeTruthy()
  }
  events.push(event(7, 'collaboration.reply', { ...a, state: 'ready', text: '完成报告' }))
  await refresh()
  await vi.waitFor(() => expect(rows()).toHaveLength(7))
  expect(rows().slice(0, 6).every((row, i) => row === before[i])).toBe(true)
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
  expect(log().querySelectorAll('.fc-thought-chain')).toHaveLength(2)
  expect(log().querySelector('.fc-thought-chain-body')).toBeTruthy()
  expect(log().querySelectorAll('.fc-progress-label')).toHaveLength(3)
  expect(log().textContent).toContain('过程同步'); expect(log().textContent).toContain('思考摘要')
  expect(rows()[2]!.classList.contains('is-progress')).toBe(false)
  expect(log().querySelector('.fc-message-mask')).toBeTruthy()
})

it('keeps only the live attempt running in TaskConversation while another dependency waits for input', async () => {
  const participant = (index: number, state: WorkerParticipation['state']): WorkerParticipation => {
    const { agent_id, agent_name, role, ticket_id, step_title: title } = worker(index)
    return { agent_id, agent_name, role, ticket_id, title, index, state }
  }
  const finished = participant(1, 'completed'), current = participant(2, 'running')
  liveTask = {
    task: { id: 'task', version: 5, stage: 'waiting_input', blocked_items: [{ kind: 'acceptance', ticket_id: finished.ticket_id,
      step_id: 'server', affected_steps: ['guide'], paths: [], reason: '等待实测', resume_when: '下游所需场景通过' }] },
    participants: [current, finished],
    work_items: [finished, current].map(item => ({ id: item.ticket_id, title: item.title, role: item.role,
      agent_id: item.agent_id, attempts: item === current ? 2 : 1 })),
  }
  // No closing reply for the previous attempt in the visible history. Only the
  // ticket and attempt in the live snapshot distinguish it from the active one.
  const start = Date.parse('2026-12-26T11:09:51.613+08:00'), last = Date.parse('2026-12-26T11:17:08.700+08:00')
  events = [
    event(1, 'collaboration.progress', { ...worker(1), ...broadcast('第一项已核对') }),
    event(2, 'collaboration.progress', { ...worker(2, 1), ...broadcast('旧尝试') }),
    ...Array.from({ length: 40 }, (_, i) => ({
      ...event(i + 3, 'collaboration.progress', { ...worker(2, 2), ...broadcast('检查 ' + (i + 1)) }),
      at: new Date(start + Math.round((last - start) * i / 39)).toISOString(),
    })),
  ]
  await task()
  const chain = (seq: number) => log().querySelector<HTMLElement>(`[data-chain-key="event:${seq}"] .fc-thought-chain`)!
  const title = (seq: number) => chain(seq).querySelector('.fc-thought-chain-title')!.textContent
  expect(container.querySelector('.fc-task-progress')).toBeNull()
  expect(title(1)).toBe('已完成工作（1 步）')
  expect(chain(2).hasAttribute('data-running')).toBe(false)
  expect(title(3)).toBe('正在工作（40 步 · 用时 437.1s）')
  expect(chain(3).dataset.running).toBe('true')
  expect([...log().querySelectorAll<HTMLElement>('.fc-thought-step.is-running')].map(step => step.dataset.messageKey)).toEqual(['event:42'])
  for (const state of ['approval', 'blocked', 'failed'] as const) {
    current.state = state
    await refresh()
    expect(title(3), state).not.toMatch(/已完成工作|正在工作/)
    if (state === 'approval') expect(title(3)).toContain('等待用户确认')
    if (state === 'failed') expect(title(3)).toContain('工作异常结束')
    expect(log().querySelector('[data-running="true"]')).toBeNull()
  }
  current.state = 'completed'
  await refresh()
  expect(title(3)).toBe('已完成工作（40 步 · 用时 437.1s）')
  expect(log().querySelector('.fc-thought-step.is-running')).toBeNull()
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
  expect(rows()[4]!.querySelector('header')?.textContent).toContain('执行员·#1')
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

it('keeps the original work live through a guidance timeout and updates only the matching receipt on late confirmation', async () => {
  const root = page.messages[0]!
  Object.assign(root, { state: 'running', reply: undefined, replied_at: undefined })
  tools = [{ type: 'conversation.progress', message_id: root.id, at: at(1), progress: broadcast('原任务仍在执行', 'thinking') }]
  const guide = { ...root, id: 'guide', text: '补充条件', seq: 2, created_at: at(2), state: 'steered' as const, steering: {
    id: 'guide-ack', parent_input_id: root.id, input_id: 'guide', task_id: 'chat', actor: 'fixture', key: 'k', hash: 'h', text: '补充条件',
    target: { id: 'target', agent_id: 'orchestrator', label: '总控', available: true, reason: '', runtime: 'antigravity_cli' as const },
    state: 'queued' as const, code: 'native_prompt_sent', message: '等待确认',
  } }
  page.messages.push(guide)
  await render(<WorkspacePage conversationId="chat" onSelect={() => {}} />)
  const status = () => log().querySelector<HTMLElement>('[data-message-key="chat:guide"] .fc-message-status')!
  expect(status().textContent).toContain('引导已提交，等待确认')
  expect(status().dataset.tone).toBe('waiting')
  const timeout = '2026-12-06T13:01:32.000Z'
  page.messages[1] = { ...guide, revision: ++page.next_revision!, state: 'unknown', error: '引导接收结果未知，未自动重发。',
    steering: { ...guide.steering, state: 'unknown', code: 'receipt_lost', updated_at: timeout, timed_out_at: timeout } }
  await refresh()
  expect(status().textContent).toContain('引导暂未确认，任务仍在执行')
  expect(status().querySelector('time')?.dateTime).toBe(timeout)
  expect(log().querySelector('[data-message-key="chat:guide"] header time')?.getAttribute('datetime')).toBe(at(2))
  expect(log().querySelector('.is-failure')).toBeNull()
  expect(log().textContent).toContain('正在工作')
  expect(log().textContent).not.toContain('已完成工作')
  page.tools = { requests: [{ message_id: root.id, state: 'pending', method: 'session/request_permission', params: {}, created_at: timeout, id: 'perm' }], events: [] }
  await refresh()
  expect(log().textContent).toContain('等待用户确认')
  page.tools.requests = []
  const late = '2026-12-06T13:03:05.000Z'
  page.messages[1] = { ...guide, revision: ++page.next_revision!, steering: { ...guide.steering, state: 'delivered', late: true, updated_at: late } }
  await refresh()
  expect(status().textContent).toContain('引导已确认接收')
  expect(status().dataset.tone).toBe('delivered')
  expect(status().querySelector('time')?.dateTime).toBe(late)
  expect(log().textContent).toContain('正在工作')
  page.messages[0] = { ...root, state: 'failed', revision: ++page.next_revision!, error: '原生进程异常退出', failed_at: '2026-12-06T13:03:10.000Z' }
  await refresh()
  expect(log().textContent).toContain('工作异常结束')
  expect(log().textContent).not.toContain('已完成工作')
  expect(log().querySelectorAll('[data-message-key="chat:guide"]')).toHaveLength(1)
})

it('keeps each input outcome independent of later work and never claims a failed or cancelled input succeeded', async () => {
  const first = page.messages[0]!
  page.messages.push({ ...first, id: 'failed', state: 'failed', text: '第二个问题', reply: undefined, replied_at: undefined,
    error: '本次失败', seq: 2, created_at: at(11), failed_at: at(15) },
  { ...first, id: 'cancelled', state: 'cancelled', text: '第三个问题', reply: undefined, replied_at: undefined, seq: 3, created_at: at(20) },
  { ...first, id: 'new', state: 'running', text: '接着处理', reply: undefined, replied_at: undefined, seq: 4, created_at: at(30) })
  tools = page.messages.map((row, i) => ({ type: 'conversation.progress', message_id: row.id, at: at(i * 10 + 2), progress: broadcast('工作中') }))
  await render(<WorkspacePage conversationId="chat" onSelect={() => {}} />)
  expect([...log().querySelectorAll('.fc-thought-chain-title')].map(title => title.textContent)).toEqual([
    '已完成工作（1 步）', '工作异常结束（1 步）', '已停止工作（1 步）', '正在工作（1 步）',
  ])
})

it('closes only a segment on a new exchange and reports the actual master failure on the last segment', async () => {
  events = [
    event(1, 'collaboration.progress', { agent_id: 'orchestrator', input_id: 'root', ...broadcast('检查') }),
    event(2, 'collaboration.peer_question', { question_id: 'q', agent_id: 'a', recipient_agent_id: 'b', text: '进度如何' }),
    event(3, 'collaboration.progress', { agent_id: 'orchestrator', input_id: 'root', ...broadcast('检查中') }),
    event(4, 'conversation.failed', { id: 'root', state: 'failed', text: '问题', error: '调用失败', created_at: at(0) }),
  ]
  await task()
  expect([...log().querySelectorAll('.fc-thought-chain-title')].map(title => title.textContent)).toEqual([
    '已结束本段进度（1 步）', '工作异常结束（1 步）',
  ])
  expect(log().querySelector('.fc-message-status time')?.getAttribute('datetime')).toBe(at(4))
})

it('matches worker receipt times and attempts without attaching the active status to an older attempt', async () => {
  liveTask = { task: { id: 'task', version: 2, stage: 'running' },
    work_items: [{ id: 'ticket-1', role: 'executor', title: '测试', attempts: 2 }] }
  const receipt = (id: string, attempt: number) => ({
    id, key: 'direct-' + id, target: { ...worker(1, attempt), label: '执行员' }, text: '测试引导 ' + id, code: 'receipt_lost',
    state: 'unknown', submitted_at: at(1), updated_at: at(5),
  })
  events = [event(1, 'collaboration.progress', { ...worker(1, 2), ...broadcast('工作中') }),
    event(2, 'steering.unknown', receipt('old', 1)), event(3, 'steering.unknown', receipt('active', 2)),
    event(4, 'steering.rejected', { ...receipt('rejected', 2), code: 'refused', state: 'rejected', updated_at: at(7) })]
  await task()
  const row = (id: string) => log().querySelector<HTMLElement>(`[data-message-key="steering:${id}"]`)!
  const item = liveTask.work_items[0]!
  expect(row('active').textContent).not.toContain('任务仍在执行')
  for (const state of ['queued', 'starting'] as const) {
    item.execution_state = state
    await refresh()
    expect(row('active').textContent).not.toContain('任务仍在执行')
  }
  item.execution_state = 'running'
  await refresh()
  expect(row('old').textContent).toContain('接收结果未知，未自动重发')
  expect(row('active').textContent).toContain('引导暂未确认，任务仍在执行')
  expect(row('active').querySelector('header time')?.getAttribute('datetime')).toBe(at(1))
  expect(row('active').querySelector('.fc-message-status time')?.getAttribute('datetime')).toBe(at(5))
  expect(row('rejected').textContent).toContain('引导未被接收')
  expect(row('rejected').querySelector('.fc-message-status')?.getAttribute('data-tone')).toBe('rejected')
  delete item.execution_state
  item.outcome = 'failed'
  await refresh()
  expect(row('active').textContent).not.toContain('任务仍在执行')
  expect(log().textContent).toContain('工作异常结束')
  expect(log().textContent).not.toContain('已完成工作')
})

it('does not infer success when a task cancellation closes the work log', async () => {
  liveTask = { task: { id: 'task', version: 2, stage: 'cancelled' }, work_items: [] }
  events = [event(1, 'collaboration.progress', { agent_id: 'orchestrator', input_id: 'run', ...broadcast('工作中') }),
    event(2, 'task.cancelled', {})]
  await render(<TaskConversation id="task" approvals={false} />)
  expect(log().textContent).toContain('已停止工作')
  expect(log().textContent).not.toContain('已完成工作')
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

it('keeps worker progress updating in its own ThoughtChain instead of merging into orchestrator thinking', async () => {
  const stepTitle = '补充自动化测试并校验构建'
  const messages: ChatMessage[] = [
    { key: 'imp:1', order: 1, at: at(10), author: '琴纱月', agentId: 'implementer', text: '实现步骤一', kind: '过程同步', source: '',
      workItem: { id: 'ticket-3', index: 3, title: stepTitle, attempt: 1 }, progress: broadcast('实现步骤一') },
    { key: 'imp:2', order: 2, at: at(20), author: '琴纱月', agentId: 'implementer', text: '实现步骤二', kind: '过程同步', source: '',
      workItem: { id: 'ticket-3', index: 3, title: stepTitle, attempt: 1 }, progress: broadcast('实现步骤二') },
    { key: 'user:1', order: 3, at: at(30), author: '你', recipient: '总控', user: true, text: '那为什么不并发调用？', kind: '用户消息', source: '' },
    { key: 'orch:1', order: 4, at: at(40), author: '甘织玲奈子', agentId: 'orchestrator', text: '总控思考一', kind: '思考摘要', source: '',
      progress: broadcast('总控思考一', 'thinking') },
    { key: 'imp:3', order: 5, at: at(45), author: '琴纱月', agentId: 'implementer', text: '实现步骤三', kind: '过程同步', source: '',
      workItem: { id: 'ticket-3', index: 3, title: stepTitle, attempt: 1 }, progress: broadcast('实现步骤三') },
    { key: 'orch:2', order: 6, at: at(46), author: '甘织玲奈子', agentId: 'orchestrator', text: '总控思考二', kind: '思考摘要', source: '',
      progress: broadcast('总控思考二', 'thinking') },
    { key: 'orch:reply', order: 7, at: at(50), author: '总控', agentId: 'orchestrator', text: '存在前后依赖关系。', kind: '总控回复', source: '' },
  ]
  await render(<GroupChatMessages id="interleaved" messages={messages} active />)
  const chains = [...log().querySelectorAll<HTMLLIElement>('li.is-thought-chain')]
  expect(chains).toHaveLength(2)
  expect(chains[0]!.querySelector('header strong')?.textContent).toBe('琴纱月')
  expect([...chains[0]!.querySelectorAll('.fc-progress-preview')].map(el => el.textContent)).toEqual(['实现步骤一', '实现步骤二', '实现步骤三'])
  expect(chains[0]!.querySelector('.fc-thought-chain')?.getAttribute('data-running')).toBe('true')
  expect(chains[1]!.querySelector('header strong')?.textContent).toBe('甘织玲奈子')
  expect([...chains[1]!.querySelectorAll('.fc-progress-preview')].map(el => el.textContent)).toEqual(['总控思考一', '总控思考二'])
  expect(chains[1]!.querySelector('.fc-thought-chain')?.getAttribute('data-running')).toBeNull()
  expect(log().textContent).not.toContain('名成员')

  // Once the implementer submits a formal reply, its ThoughtChain closes and stops pulsing.
  const finished: ChatMessage[] = [...messages, {
    key: 'imp:reply', order: 8, at: at(55), author: '琴纱月', agentId: 'implementer', recipient: '总控', text: '全部通过', kind: '工作项完成', source: '',
    workItem: { id: 'ticket-3', index: 3, title: stepTitle, attempt: 1 },
  }]
  await render(<GroupChatMessages id="interleaved" messages={finished} active />)
  const settledChains = [...log().querySelectorAll<HTMLLIElement>('li.is-thought-chain')]
  expect(settledChains[0]!.querySelector('.fc-thought-chain')?.getAttribute('data-running')).toBeNull()
})

it('separates concurrent work items assigned to the same agent into independent ThoughtChains', async () => {
  const item1 = { id: 'ticket-1', index: 1, title: 'AGY隔离协议门禁实测', attempt: 1 }
  const item2 = { id: 'ticket-2', index: 2, title: '宿主归档与生图协议层', attempt: 1 }
  const messages: ChatMessage[] = [
    { key: 'start:2', order: 1, at: at(1), author: '琴纱月', agentId: 'implementer', recipient: '总控', text: 'start 2', displayText: '收到', kind: '开始执行', source: '', workItem: item2 },
    { key: 'start:1', order: 2, at: at(2), author: '琴纱月', agentId: 'implementer', recipient: '总控', text: 'start 1', displayText: '收到', kind: '开始执行', source: '', workItem: item1 },
    { key: 'p2:1', order: 3, at: at(10), author: '琴纱月', agentId: 'implementer', text: '工作项二步骤一', kind: '过程同步', source: '', workItem: item2, progress: broadcast('工作项二步骤一') },
    { key: 'p1:1', order: 4, at: at(15), author: '琴纱月', agentId: 'implementer', text: '工作项一步骤一', kind: '过程同步', source: '', workItem: item1, progress: broadcast('工作项一步骤一') },
    { key: 'p1:2', order: 5, at: at(20), author: '琴纱月', agentId: 'implementer', text: '工作项一步骤二', kind: '过程同步', source: '', workItem: item1, progress: broadcast('工作项一步骤二') },
  ]
  await render(<GroupChatMessages id="parallel-same-agent" messages={messages} active />)
  const chains = [...log().querySelectorAll<HTMLLIElement>('li.is-thought-chain')]
  expect(chains).toHaveLength(2)
  expect(chains[0]!.querySelector('header')?.textContent).toContain('#2 宿主归档与生图协议层')
  expect([...chains[0]!.querySelectorAll('.fc-progress-preview')].map(el => el.textContent)).toEqual(['工作项二步骤一'])
  expect(chains[0]!.querySelector('.fc-thought-chain')?.getAttribute('data-running')).toBe('true')
  expect(chains[0]!.querySelector('.fc-thought-step')?.classList.contains('is-running')).toBe(true)

  expect(chains[1]!.querySelector('header')?.textContent).toContain('#1 AGY隔离协议门禁实测')
  expect([...chains[1]!.querySelectorAll('.fc-progress-preview')].map(el => el.textContent)).toEqual(['工作项一步骤一', '工作项一步骤二'])
  expect(chains[1]!.querySelector('.fc-thought-chain')?.getAttribute('data-running')).toBe('true')

  // Finishing #1 closes only #1's ThoughtChain; #2 stays running and keeps appending updates.
  const next: ChatMessage[] = [...messages,
    { key: 'reply:1', order: 6, at: at(25), author: '琴纱月', agentId: 'implementer', recipient: '总控', text: '门禁完成', kind: '工作项完成', source: '', workItem: item1 },
    { key: 'p2:2', order: 7, at: at(30), author: '琴纱月', agentId: 'implementer', text: '工作项二步骤二', kind: '过程同步', source: '', workItem: item2, progress: broadcast('工作项二步骤二') },
  ]
  await render(<GroupChatMessages id="parallel-same-agent" messages={next} active />)
  const updated = [...log().querySelectorAll<HTMLLIElement>('li.is-thought-chain')]
  expect(updated).toHaveLength(2)
  expect(updated[0]!.querySelector('.fc-thought-chain')?.getAttribute('data-running')).toBe('true')
  expect([...updated[0]!.querySelectorAll('.fc-progress-preview')].map(el => el.textContent)).toEqual(['工作项二步骤一', '工作项二步骤二'])
  expect(updated[1]!.querySelector('.fc-thought-chain')?.getAttribute('data-running')).toBeNull()
})

it('uses the configured orchestrator profile name across plans, commands, receipts, chat replies, and composer recipient', async () => {
  profiles = [{
    id: 'orchestrator', version: 1, name: '甘织玲奈子', description: '', role: 'orchestrator',
    runtime: 'codex_app_server', model: '', enabled: true, agent_md: '', skills: [], prompts: [],
    chat_dispatch: 'GO WORK! GO WORK!',
  }]
  entries = [{
    seq: 1, task_group_id: 'task', scope: '', key: 'plan:p1', kind: 'plan', actor: 'orchestrator',
    role: 'orchestrator', trust: 'context', at: at(2), hash: 'h', source_ids: [],
    content: JSON.stringify({ steps: [{ title: '改造增量引擎并补齐测试', role: 'executor', depends_on: [], acceptance: '测试通过' }] }),
  }]
  const qin = { ...worker(1), agent_id: 'executor', agent_name: '琴纱月', step_title: '改造增量引擎并补齐测试' }
  events = [
    event(1, 'collaboration.progress', { agent_id: 'orchestrator', agent_name: '甘织玲奈子', role: 'orchestrator', ...broadcast('思考规划', 'thinking') }, 1),
    event(2, 'collaboration.command', { ...qin, text: '执行详情' }, 3),
    event(3, 'collaboration.started', { ...qin, text: 'started' }, 4),
    event(4, 'conversation.replied', { id: 'msg-1', task_id: 'task', actor: 'local-owner', text: '进度如何？', state: 'replied', reply: '正在推进。', created_at: at(5) }, 5),
  ]
  await render(<TaskConversation id="task" chatOnly compose approvals={false} />)
  await vi.waitFor(() => expect(rows().length).toBe(6))

  // ThoughtChain, saved plan, command, started receipt, user question, and master reply all use the custom name.
  expect(rows()[0]!.querySelector('header strong')?.textContent).toBe('甘织玲奈子')
  expect(rows()[1]!.querySelector('header strong')?.textContent).toBe('甘织玲奈子')
  expect(rows()[1]!.textContent).toContain('已保存工作计划，点击查看详情。')
  expect(rows()[2]!.querySelector('header strong')?.textContent).toBe('甘织玲奈子')
  expect(rows()[2]!.querySelector('.fc-message-recipient')?.textContent).toBe('→ 琴纱月')
  expect(rows()[2]!.textContent).toContain('GO WORK! GO WORK! @琴纱月')
  expect(rows()[3]!.querySelector('header strong')?.textContent).toBe('琴纱月')
  expect(rows()[3]!.querySelector('.fc-message-recipient')?.textContent).toBe('→ 甘织玲奈子')
  expect(rows()[4]!.querySelector('.fc-message-recipient')?.textContent).toBe('→ 甘织玲奈子')
  expect(rows()[5]!.querySelector('header strong')?.textContent).toBe('甘织玲奈子')
  expect(container.querySelector('textarea')?.placeholder).toBe('给甘织玲奈子发送消息，或 @指定接收方…')

  // Ordinary workspace chat also resolves the configured orchestrator name for both recipient and reply author.
  await render(<WorkspacePage conversationId="chat" onSelect={() => {}} />)
  await vi.waitFor(() => expect(rows()[1]!.querySelector('header strong')?.textContent).toBe('甘织玲奈子'))
  expect(rows()[0]!.querySelector('.fc-message-recipient')?.textContent).toBe('→ 甘织玲奈子')

  // User messages targeted at a renamed orchestrator still close the orchestrator ThoughtChain via recipientAgentId.
  const chainMessages: ChatMessage[] = [
    { key: 'p:1', order: 1, at: at(1), author: '甘织玲奈子', agentId: 'orchestrator', text: '思考中', kind: '思考摘要', source: '', progress: broadcast('思考中', 'thinking') },
    { key: 'u:1', order: 2, at: at(2), author: '你', recipient: '甘织玲奈子', recipientAgentId: 'orchestrator', user: true, text: '补充一下', kind: '用户消息', source: '' },
  ]
  await render(<GroupChatMessages id="renamed-close" messages={chainMessages} active />)
  expect(log().querySelector('.fc-thought-chain')?.getAttribute('data-running')).toBeNull()
})

it('renders one guidance reply outside while keeping subsequent worker progress syncing inside the same ThoughtChain', async () => {
  const item = { id: 'ticket-3', index: 3, title: '修复会议回传与上下文同步', attempt: 1 }
  const messages: ChatMessage[] = [
    { key: 'p:1', order: 1, at: at(10), author: '琴纱月', agentId: 'executor', text: '直接调用 Vitest 验证。', kind: '过程同步', source: '', workItem: item, progress: broadcast('直接调用 Vitest 验证。') },
    { key: 'u:1', order: 2, at: at(20), author: '你', recipient: '琴纱月 · #3 修复会议回传与上下文同步', recipientAgentId: 'executor', user: true, text: '@琴纱月 在干嘛呢', kind: '直接消息', source: '' },
    { key: 'n:1', order: 3, at: at(30), author: '琴纱月', agentId: 'executor', text: '正在验证会议结论回传。', kind: '原生消息', source: '', workItem: item, progress: { ...broadcast('正在验证会议结论回传。'), kind: 'native_message', state: 'completed' } },
    { key: 'p:2', order: 4, at: at(40), author: '琴纱月', agentId: 'executor', text: '任务计划隔离和界面测试已通过。', kind: '过程同步', source: '', workItem: item, progress: broadcast('任务计划隔离和界面测试已通过。') },
  ]
  await render(<GroupChatMessages id="steer-continuity" messages={messages} active />)
  const chains = [...log().querySelectorAll<HTMLLIElement>('li.is-thought-chain')]
  expect(chains).toHaveLength(1)
  expect(chains[0]!.querySelector('.fc-thought-chain')?.getAttribute('data-running')).toBe('true')
  expect([...chains[0]!.querySelectorAll('.fc-progress-preview')].map(el => el.textContent)).toEqual(['直接调用 Vitest 验证。', '任务计划隔离和界面测试已通过。'])
  const replyRow = container.querySelector('[data-message-key="n:1"]')!
  expect(replyRow).toBeTruthy()
  expect(replyRow.textContent).toContain('正在验证会议结论回传。')

  // Completing the work item closes the ThoughtChain.
  await render(<GroupChatMessages id="steer-continuity" messages={[...messages, {
    key: 'done:1', order: 5, at: at(50), author: '琴纱月', agentId: 'executor', recipient: '总控', text: '全部修复完成', kind: '工作项完成', source: '', workItem: item,
  }]} active />)
  expect(log().querySelector('.fc-thought-chain')?.getAttribute('data-running')).toBeNull()
})
