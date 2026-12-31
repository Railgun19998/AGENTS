// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TaskConversation } from '../src/client/agents.tsx'
import { ProjectWorkbench } from '../src/client/project-workbench.tsx'
import { WorkspacePage } from '../src/client/workspace.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const t = ((key: string) => key) as T
const at = (seq: number) => new Date(seq * 1000).toISOString()
const translation = '00000000-0000-4000-8000-000000000001'
const chat = (id: string) => ({ id, title: '会话' + id, next_seq: 2, created_at: at(1), updated_at: at(3) })
function page(id: string, text: string, revision = 7) {
  const initial = revision === 7
  const events = initial && id === 'A' ? [{ type: 'conversation.progress', at: at(2), message_id: 'm1',
    progress: { kind: 'thinking', text: 'Checking inputs', summary: 'Checking inputs', translation_id: translation } }] : []
  return { conversation: chat(id), messages: [{ id: 'm1', seq: 1, conversation_id: id, text: '问题' + id,
    created_at: at(1), state: 'replied', attachment_ids: [], replied_at: at(3), reply: text }],
    incremental: !initial, next_revision: revision, next_tool: id === 'A' ? 1 : 0,
    tools: { events, requests: [] }, consultations: [], has_more: false, has_older: false }
}
function activity(seq: number, text: string) {
  return { events: [{ seq, type: 'collaboration.progress', at: at(seq), version: 1,
    data: { kind: 'progress', text, agent_id: 'orchestrator' } }], entries: [], next_event: seq, next_entry: 4,
    before_event: seq, before_entry: 4, has_more: false, has_older: false }
}

let container: HTMLDivElement, root: Root
const requests: URL[] = []
const reads = (route: string) => requests.filter(url => url.pathname === '/orchestrator/api/' + route)
const transcript = () => container.querySelector('.fc-chat-log')?.textContent ?? ''
const render = (node: ReactNode) => act(async () => root.render(<PanelProvider t={t} loadState={false}>{node}</PanelProvider>))
const click = (selector: string) => act(async () => container.querySelector<HTMLButtonElement>(selector)!.click())
const openChat = (id: string) => click('[aria-label="打开对话：会话' + id + '"]')

// A delayed response keeps the old view observable until the test explicitly allows the refresh.
const delayed = new Map<string, Promise<Response>>()
function hold(route: string) {
  const { promise, resolve } = Promise.withResolvers<Response>()
  delayed.set(route, promise)
  return (value: unknown) => act(async () => resolve(Response.json(value)))
}
beforeEach(() => {
  vi.useFakeTimers()
  requests.length = 0
  delayed.clear()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  vi.stubGlobal('fetch', async (path: string) => {
    const url = new URL(path, 'http://fixture.local')
    requests.push(url)
    const route = url.pathname.slice('/orchestrator/api/'.length)
    const response = delayed.get(route)
    if (response) { delayed.delete(route); return response }
    switch (route) {
      case 'projects': case 'agent-profiles': case 'provider-usage': return Response.json([])
      case 'agent-avatars': return Response.json({})
      case 'app-update': return Response.json({ phase: 'idle' })
      case 'conversations': return Response.json({ items: [chat('A'), chat('B')] })
      case 'conversations/A': case 'conversations/B': {
        const id = route.slice(-1)
        return Response.json(page(id, '正文' + id))
      }
      case 'progress-translations': return Response.json({ [translation]: '正在核对输入' })
      case 'task-groups/T': return Response.json({ task: { id: 'T', title: '合成任务', stage: 'completed', version: 1 }, work_items: [] })
      case 'task-groups/T/activity': return Response.json(activity(12, '任务的已有进度'))
      default: return new Response('', { status: 404 })
    }
  })
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it.each(['另一会话', '已删除项目'])('切到%s后返回，先恢复正文、折叠和译文，再按双游标更新', async target => {
  await render(<ProjectWorkbench />)
  await openChat('A')
  expect(transcript()).toContain('正文A')
  expect(transcript()).toContain('正在核对输入')
  await click('.fc-thought-chain-toggle')
  if (target === '另一会话') {
    await openChat('B')
    expect(transcript()).toContain('正文B')
    expect(reads('conversations/B')[0]!.searchParams.has('after_revision')).toBe(false)
  } else {
    await click('[aria-label="已删除项目"]')
    expect(container.querySelector('.fc-deleted-projects')).toBeTruthy()
  }
  expect(transcript()).not.toMatch(/正文A|正在核对输入/)
  const finish = hold('conversations/A')
  await openChat('A')
  expect(transcript()).toContain('正文A')
  expect(transcript()).not.toContain('正文B')
  expect(container.querySelector('.fc-thought-chain-toggle')?.getAttribute('aria-expanded')).toBe('false')
  await click('.fc-thought-chain-toggle')
  expect(transcript()).toContain('正在核对输入')
  expect(reads('progress-translations')).toHaveLength(1)
  expect(Object.fromEntries(reads('conversations/A').at(-1)!.searchParams)).toMatchObject({ after_revision: '7', after_tool: '1' })
  await finish(page('A', '更新后的回复', 8))
  expect(transcript()).toContain('更新后的回复')
  expect(transcript()).not.toContain('正文A')
  expect(transcript()).toContain('正在核对输入')
  expect(reads('progress-translations')).toHaveLength(1)
})

it('离开会话后迟到的旧请求不会覆盖新快照或回退下次请求的游标', async () => {
  await render(<ProjectWorkbench />)
  await openChat('A')
  const stale = hold('conversations/A')
  await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
  expect(reads('conversations/A')).toHaveLength(2)
  await openChat('B')
  const fresh = hold('conversations/A')
  await openChat('A')
  await fresh(page('A', '最新回复', 9))
  expect(transcript()).toContain('最新回复')
  await stale(page('A', '迟到的旧回复', 8))
  expect(transcript()).not.toContain('迟到的旧回复')
  await openChat('B')
  const finish = hold('conversations/A')
  await openChat('A')
  expect(transcript()).toContain('最新回复')
  expect(reads('conversations/A').at(-1)!.searchParams.get('after_revision')).toBe('9')
  await finish(page('A', '再次更新', 10))
  expect(transcript()).toContain('再次更新')
})

it('返回项目时恢复选中的旧对话，不回到列表第一条', async () => {
  const project = { id: 'p', name: '示例' }
  const items = ['B', 'A'].map(id => ({ ...chat(id), project_id: project.id }))
  const original = globalThis.fetch
  vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
    if (path === '/orchestrator/api/projects') return Promise.resolve(Response.json([project]))
    if (path === '/orchestrator/api/conversations') return Promise.resolve(Response.json({ items }))
    return original(path, init)
  })
  await render(<ProjectWorkbench />)
  const runtime = '[aria-label="示例 · 运行时"]'
  await click(runtime)
  expect(transcript()).toContain('正文B')
  await click('[aria-label="展开项目对话"]')
  await click('.fc-chat-sidebar li:nth-child(2) button')
  expect(transcript()).toContain('正文A')
  await click('[aria-label="已删除项目"]')
  const finish = hold('conversations/A')
  await click(runtime)
  expect(transcript()).toContain('正文A')
  expect(reads('conversations/B')).toHaveLength(1)
  await finish(page('A', '项目最新内容', 8))
  expect(transcript()).toContain('项目最新内容')
})

it('断线后忽略游标内重放的进展和旧消息版本，保留游标外同文进展', async () => {
  const route = 'conversations/A', initial = hold(route)
  const event = { type: 'conversation.progress', at: at(2), message_id: 'm1', progress: { kind: 'progress', text: '同文进展' } }
  const input = page('A', '已完成')
  await render(<WorkspacePage conversationId="A" onSelect={() => {}} />)
  await initial({ ...input, messages: [{ ...input.messages[0], revision: 7 }], tools: { requests: [], events: [event] } })
  const replay = hold(route)
  await act(async () => document.dispatchEvent(new Event('visibilitychange')))
  await replay({ ...input, incremental: true, next_tool: 2, tools: { requests: [], events: [event, event] },
    messages: [{ ...input.messages[0], revision: 5, reply: '旧回复' }] })
  expect(container.querySelectorAll('.fc-progress-preview')).toHaveLength(2)
  expect(transcript()).toContain('已完成')
  expect(transcript()).not.toContain('旧回复')
  const stale = hold(route)
  await act(async () => document.dispatchEvent(new Event('visibilitychange')))
  await stale({ ...input, incremental: true, next_revision: 5, next_tool: 1, messages: [], tools: { requests: [], events: [event] } })
  const refresh = hold(route)
  await act(async () => document.dispatchEvent(new Event('visibilitychange')))
  expect(Object.fromEntries(reads(route).at(-1)!.searchParams)).toMatchObject({ after_revision: '7', after_tool: '2' })
  await refresh({ ...input, incremental: true, next_revision: 8, next_tool: 2, messages: [], tools: { requests: [], events: [] } })
  expect(container.querySelectorAll('.fc-progress-preview')).toHaveLength(2)
})

it('重新打开任务先展示已有进度，再增量读事件和记忆', async () => {
  const task = <TaskConversation id="T" approvals={false} />
  await render(task)
  expect(transcript()).toContain('任务的已有进度')
  await render(null)
  const route = 'task-groups/T/activity'
  const finish = hold(route)
  await render(task)
  expect(transcript()).toContain('任务的已有进度')
  expect(container.textContent).not.toContain('正在读取消息…')
  const query = reads(route).at(-1)!.searchParams
  expect(query.has('latest')).toBe(false)
  expect(Object.fromEntries(query)).toMatchObject({ after_event: '12', after_entry: '4' })
  await finish(activity(13, '任务的新进度'))
  expect(transcript()).toContain('任务的已有进度')
  expect(transcript()).toContain('任务的新进度')
})

it('保留已经翻到的历史页和阅读位置，后台更新不把读者拖回底部', async () => {
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(1600)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(400)
  const view = (id: string) => render(<WorkspacePage conversationId={id} onSelect={() => {}} />)
  const viewport = () => container.querySelector<HTMLDivElement>('.fc-conversation-scroll')!
  const current = page('A', '当前正文')
  current.messages[0]!.seq = 51
  const start = hold('conversations/A')
  await view('A')
  await start({ ...current, has_older: true })
  const history = hold('conversations/A')
  const older = [...container.querySelectorAll('button')].find(button => button.textContent === '加载更早消息')!
  await act(async () => older.click())
  expect(reads('conversations/A').at(-1)!.searchParams.get('before_seq')).toBe('51')
  await history({ ...current, messages: [{ ...current.messages[0], id: 'older', seq: 1, reply: '旧页的内容' }] })
  await act(async () => {
    viewport().scrollTop = 222
    viewport().dispatchEvent(new Event('scroll', { bubbles: true }))
  })
  await view('B')
  expect(transcript()).not.toContain('旧页的内容')
  const finish = hold('conversations/A')
  await view('A')
  expect(transcript()).toContain('旧页的内容')
  expect(viewport().scrollTop).toBe(222)
  await finish(page('A', '后台更新', 8))
  expect(viewport().scrollTop).toBe(222)
  expect(transcript()).toContain('旧页的内容')
  expect(transcript()).toContain('后台更新')
  const reset = hold('conversations/A')
  await act(async () => document.dispatchEvent(new Event('visibilitychange')))
  await reset({ ...page('A', '重置后的记录'), next_revision: 2, reset_tools: true })
  expect(transcript()).toContain('重置后的记录')
  expect(transcript()).not.toMatch(/旧页的内容|后台更新/)
})

it('临时断线保留已读内容，确认无权读取后清除，重新打开不带旧游标', async () => {
  await render(<ProjectWorkbench />)
  await openChat('A')
  await openChat('B')
  delayed.set('conversations/A', Promise.resolve(new Response('', { status: 503 })))
  await openChat('A')
  expect(transcript()).toContain('正文A')
  delayed.set('conversations/A', Promise.resolve(Response.json({ error: '无权读取' }, { status: 403 })))
  await act(async () => document.dispatchEvent(new Event('visibilitychange')))
  expect(transcript()).not.toContain('正文A')
  await openChat('B')
  const finish = hold('conversations/A')
  await openChat('A')
  expect(transcript()).not.toContain('正文A')
  expect(reads('conversations/A').at(-1)!.searchParams.has('after_revision')).toBe(false)
  await finish(page('A', '新内容'))
  expect(transcript()).toContain('新内容')
})

it('工作台之间不复用对话，超过容量后最早的会话重新读取', async () => {
  const view = (id: string) => render(<WorkspacePage conversationId={id} onSelect={() => {}} />)
  await view('A')
  expect(transcript()).toContain('正文A')
  for (let i = 0; i < 24; i++) {
    const id = 'other-' + i
    delayed.set('conversations/' + id, Promise.resolve(Response.json(page(id, id))))
    await view(id)
  }
  const fresh = hold('conversations/A')
  await view('A')
  expect(transcript()).not.toContain('正文A')
  expect(reads('conversations/A').at(-1)!.searchParams.has('after_revision')).toBe(false)
  await fresh(page('A', '重新读取'))
  await act(async () => root.render(null))
  const next = hold('conversations/A')
  await view('A')
  expect(transcript()).not.toContain('重新读取')
  await next(page('A', '新工作台'))
  expect(transcript()).toContain('新工作台')
})
