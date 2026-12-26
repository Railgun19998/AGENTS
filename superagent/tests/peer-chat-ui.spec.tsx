// @vitest-environment jsdom
/** Exercise the real task feed, incremental history and work records with isolated HTTP fixtures. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TaskConversation } from '../src/client/agents.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import { WorkRecords } from '../src/client/work-records.tsx'
import type { T } from '../src/client/text.ts'
import type { ClusterEvent, TaskGroupDetail } from '../src/cluster/model.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root, container: HTMLDivElement, events: ClusterEvent[], pageSize: number, history: number[]
const agent = (index: number, id: string, name: string, title: string) => ({
  agent_id: id, agent_name: name, role: id, ticket_id: 'ticket-' + index, assignment_id: 'attempt-' + index,
  step_index: index, step_title: title, attempt: index,
})
const maker = agent(1, 'executor', '琴纱月', '构建新包'), verifier = agent(2, 'verifier', '花取单衣', '独立复验')
function event(seq: number, type: string, data: Record<string, unknown>): ClusterEvent {
  return { seq, type: 'collaboration.' + type, task_group_id: 'task', version: 1, at: new Date(seq * 1000).toISOString(), data }
}
const ask = (seq: number, question_id: string, text: string) => event(seq, 'peer_question', {
  ...verifier, question_id, text, recipient_agent_id: maker.agent_id, recipient_name: maker.agent_name,
})
const reply = (seq: number, question_id: string, text: string, mode = 'session') => event(seq, 'peer_reply', {
  ...maker, question_id, text, mode, recipient_agent_id: verifier.agent_id, recipient_name: verifier.agent_name,
})
const unavailable = (seq: number, question_id: string) => event(seq, 'peer_unavailable', {
  ...ask(seq, question_id, '当前成员不可用。').data,
})
const detail = (): TaskGroupDetail => ({
  task: { id: 'task', title: '复验', goal: '复验', owner: 'owner', version: 1, stage: 'completed', created_at: '', updated_at: '', trigger_id: '', ticket_ids: [] },
  events: [], last_seq: 0, approvals: [], work_items: [],
})
const row = (seq: number) => container.querySelector<HTMLElement>('[data-message-key="event:' + seq + '"]')!
const body = (seq: number) => row(seq).querySelector<HTMLElement>('.fc-message-body')!
const feed = () => container.querySelector<HTMLOListElement>('.fc-chat-log')!
async function render() {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
    <TaskConversation id="task" chatOnly approvals={false} />
  </PanelProvider>))
}
beforeEach(() => {
  events = []; history = []; pageSize = 100
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    expect(init?.method ?? 'GET').toBe('GET')
    const url = new URL(path, 'http://fixture.local'), route = url.pathname.replace('/orchestrator/api/', '')
    let value: unknown
    if (route === 'agent-profiles') value = [{ id: 'executor', name: '后来改名' }]
    else if (route === 'agent-avatars') value = {}
    else if (route === 'task-groups/task') value = detail()
    else if (route === 'task-groups/task/activity') {
      const p = url.searchParams, before = Number(p.get('before_event') ?? Infinity), after = Number(p.get('after_event') ?? 0)
      expect(p.get('view')).toBe('chat')
      if (p.has('before_event')) history.push(before)
      const matching = events.filter(e => e.seq < before && e.seq > after).sort((a, b) => a.seq - b.seq)
      const page = p.has('latest') ? matching.slice(-pageSize) : matching
      value = { events: page, entries: [], next_event: page.at(-1)?.seq ?? after, next_entry: 0,
        before_event: page[0]?.seq ?? 0, before_entry: 0, has_older: page.length < matching.length }
    } else throw new Error('Unexpected fixture endpoint: ' + route)
    return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
  }))
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove(); vi.unstubAllGlobals()
})

it('renders addressed, literal peer messages and locates the correct question across interleaved replies', async () => {
  events = [reply(4, 'first', '使用 candidate.apk'), ask(1, 'first', '哪一个包？'),
    ask(2, 'second', '入口？'), reply(3, 'second', '启动 <main>\n第二行', 'context')]
  await render()
  expect([...feed().querySelectorAll('.fc-message-body')].map(el => el.textContent))
    .toEqual(['@琴纱月 哪一个包？', '@琴纱月 入口？', '@花取单衣 启动 <main>\n第二行', '@花取单衣 使用 candidate.apk'])
  expect(feed().querySelectorAll('.fc-peer-mention')).toHaveLength(4)
  expect(feed().querySelector('.fc-message-mask, .fc-message-recipient, main')).toBeNull()
  expect(feed().textContent).not.toMatch(/后来改名|总控|已提交|收到/)
  expect(row(1).dataset.workItem).toBe('ticket-2')
  expect(row(1).querySelector('header')?.textContent).toContain('花取单衣·#2 独立复验第 2 次')
  expect(row(3).textContent).toContain('据工作记录答复')
  expect(row(4).textContent).toContain('原会话只读分支')
  expect(row(4).querySelector('.fc-chat-avatar')?.getAttribute('data-agent-id')).toBe('executor')
  await act(async () => row(4).querySelector<HTMLButtonElement>('.fc-work-item-tag')!.click())
  await act(async () => body(4).click())
  expect(document.activeElement).toBe(body(1))
  expect(row(1).classList.contains('is-work-item-muted')).toBe(false)
  await act(async () => body(3).click())
  expect(document.activeElement).toBe(body(2))
  expect(history).toEqual([])
})

it('loads earlier pages only on demand and stops at the referenced question', async () => {
  pageSize = 1
  events = [ask(1, 'old', '旧问题'), ask(2, 'target', '本轮问题'), ask(3, 'other', '其他问题'), reply(4, 'target', '本轮答复')]
  await render()
  expect(history).toEqual([])
  expect(row(2)).toBeNull()
  const viewport = container.querySelector<HTMLDivElement>('.fc-conversation-scroll')!
  Object.defineProperty(viewport, 'scrollHeight', { value: 1000 })
  Object.defineProperty(viewport, 'clientHeight', { value: 300 })
  await act(async () => body(4).click())
  await act(async () => viewport.dispatchEvent(new Event('scroll')))
  expect(history).toEqual([4, 3])
  expect(document.activeElement).toBe(body(2))
  expect(row(1)).toBeNull()
  expect(feed().querySelectorAll('.fc-peer-reply')).toHaveLength(1)
  viewport.scrollTop = 5
  await act(async () => viewport.dispatchEvent(new Event('scroll')))
  expect(history).toEqual([4, 3, 2])
  expect(body(1).textContent).toContain('旧问题')
})

it('keeps progress on either side in order and leaves the existing master exchange unchanged', async () => {
  const progress = (seq: number) => event(seq, 'progress', { ...verifier, text: 'progress ' + seq, kind: 'progress', state: 'completed', truncated: false })
  events = [progress(1), ask(2, 'one', '入口？'), progress(3), reply(4, 'one', '请看 README', 'active'),
    event(5, 'question', { ...verifier, text: '给总控' })]
  await render()
  expect([...feed().querySelectorAll<HTMLElement>('[data-message-key]')].map(item => item.dataset.messageKey))
    .toEqual(['event:1', 'event:2', 'event:3', 'event:4', 'event:5'])
  expect(row(4).textContent).toContain('执行中答复')
  expect(row(5).querySelector('.fc-message-mask')?.textContent).toContain('总控')
  expect(row(5).querySelector('.fc-peer-mention')).toBeNull()
})

it('uses a system notice for an unavailable recipient without inventing a reply or closing the user task', async () => {
  events = [ask(1, 'one', '可用吗？'), unavailable(2, 'one'), reply(3, 'legacy', '找不到引用的历史答复'),
    event(4, 'peer_question', { text: '缺少目标', question_id: 'malformed', ...verifier })]
  await render()
  expect(row(2).classList.contains('is-status')).toBe(true)
  expect(row(2).querySelector('header strong')?.textContent).toBe('系统')
  expect(body(2).textContent).toBe('当前成员不可用。')
  expect(row(2).querySelector('.fc-peer-mention, .fc-message-mask, [role=alert]')).toBeNull()
  expect(body(3).textContent).toBe('@花取单衣 找不到引用的历史答复')
  expect(body(3).tagName).toBe('P')
  expect(row(4)).toBeNull()
})

it('groups the two actual speakers separately from a host notice in the work records', async () => {
  events = [ask(1, 'one', '哪个 APK？'), reply(2, 'one', '候选包'), ask(3, 'two', '其他文件？'), unavailable(4, 'two')]
  await act(async () => root.render(<WorkRecords detail={{ ...detail(), events }} />))
  const groups = [...container.querySelectorAll('.fc-record-group')]
  expect(groups.map(g => g.querySelector('summary strong')?.textContent)).toEqual(['花取单衣', '琴纱月', '任务流程'])
  expect(groups[0]!.textContent).toContain('@琴纱月 哪个 APK？')
  expect(groups[1]!.textContent).toContain('@花取单衣 候选包')
  expect(groups[2]!.textContent).toContain('当前成员不可用。')
  expect(container.textContent).not.toMatch(/向总控|工作项完成/)
})
