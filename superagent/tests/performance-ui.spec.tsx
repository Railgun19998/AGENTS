// @vitest-environment jsdom
/** Real HTTP-backed components share one task poll and back off without hiding changes. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GroupChatMessages, TaskConversation } from '../src/client/agents.tsx'
import { MeetingNavigation } from '../src/client/meeting-mentions.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { MessageContent } from '../src/client/message-content.tsx'
import * as markdown from '../src/client/markdown.ts'
import type { T } from '../src/client/text.ts'
import { clusterHost } from './fixtures/cluster.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement
const requests: string[] = [], t = ((key: string) => key) as T
const flush = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve() })
beforeEach(() => {
  vi.useFakeTimers(); requests.length = 0; host = clusterHost()
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    requests.push(path)
    const result = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(result.body), { status: result.status })
  })
})
afterEach(() => { act(() => root.unmount()); container.remove(); host.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })
it('shares one event-free task snapshot between progress, approvals, composer and stop controls', async () => {
  const task = host.engine.createTaskGroup({ title: '共享轮询', goal: '合成检查' }, { actor: 'local-owner', idempotency_key: 'performance' }).task
  const detailReads = () => requests.filter(path => new URL(path, 'http://localhost').pathname === '/orchestrator/api/task-groups/' + task.id)
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><TaskConversation id={task.id} compose /></PanelProvider>)); await flush()
  expect(detailReads()).toEqual([`/orchestrator/api/task-groups/${task.id}?view=live`])
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) }); await flush()
  expect(detailReads()).toHaveLength(2)
  expect(document.querySelector('[aria-label="任务消息"]')).toBeTruthy()
})
it('refreshes the shared live task once for a send and once for a withdrawal', async () => {
  const task = host.engine.createTaskGroup({ title: '队列', goal: '合成检查' }, { actor: 'local-owner', idempotency_key: 'send-refresh' }).task
  host.orchestrator.close()
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><TaskConversation id={task.id} compose /></PanelProvider>)); await flush()
  const field = container.querySelector<HTMLTextAreaElement>('[aria-label="任务消息"] textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '保留在队列中')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const reads = () => requests.filter(path => path.endsWith('/task-groups/' + task.id + '?view=live')).length
  expect(reads()).toBe(1)
  await act(async () => field.form!.requestSubmit()); await flush()
  expect(reads()).toBe(2)
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="撤回排队消息"]')!.click()); await flush()
  expect(reads()).toBe(3)
  expect(container.querySelector('.fc-queued-message')).toBeNull()
})
it('shares repeated invitations, retries a temporarily unavailable host and stops after confirmed meeting deletion', async () => {
  const original = fetch
  let reads = 0
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    if (!path.endsWith('/meetings/shared')) return original(path, init)
    reads++
    if (reads === 1) return new Response('', { status: 404 })
    if (reads === 2) return Response.json({ id: 'shared', state: 'discussing', title: '重复邀请', version: 1 })
    return original(path, init)
  })
  const messages = [1, 2].map(order => ({ key: 'invite-' + order, order, at: new Date().toISOString(), author: '总控', kind: '总控回复',
    source: '测试', text: '发起讨论', invitedMeeting: { projectId: 'fixture-project', id: 'shared' } }))
  await act(async () => root.render(<PanelProvider t={t} loadState={false}>
    <MeetingNavigation.Provider value={{ room: vi.fn(), runtime: vi.fn() }}>
      <GroupChatMessages id="chat" messages={messages} />
    </MeetingNavigation.Provider>
  </PanelProvider>)); await flush()
  expect(reads).toBe(1)
  expect(container.querySelectorAll('[data-meeting-state="loading"]')).toHaveLength(2)
  await act(async () => { await vi.advanceTimersByTimeAsync(2000) }); await flush()
  expect(reads).toBe(2)
  expect(container.querySelectorAll('[data-meeting-state="discussing"]')).toHaveLength(2)
  expect(container.textContent).toContain('进入会议室')
  await act(async () => { await vi.advanceTimersByTimeAsync(2000) }); await flush()
  expect(container.querySelectorAll('[data-meeting-state="deleted"]')).toHaveLength(2)
  expect(container.textContent).toContain('会议已删除')
  expect(container.textContent).not.toContain('进入会议室')
  expect(container.textContent).not.toContain('停止讨论')
  await act(async () => document.dispatchEvent(new Event('visibilitychange')))
  await act(async () => { await vi.advanceTimersByTimeAsync(30000) }); await flush()
  expect(reads).toBe(3)
})
it('backs off ended tasks, refreshes immediately on visibility and resumes fast polling after a new stage', async () => {
  const task = host.engine.createTaskGroup({ title: '结束后刷新', goal: '合成检查' }, { actor: 'local-owner', idempotency_key: 'idle' }).task
  host.store.cluster.groups.save({ ...task, stage: 'completed' })
  const reads = () => requests.filter(path => path.endsWith(`/task-groups/${task.id}?view=live`)).length
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><TaskConversation id={task.id} compose /></PanelProvider>)); await flush()
  expect(reads()).toBe(1)
  await act(async () => { await vi.advanceTimersByTimeAsync(14000) }); await flush(); expect(reads()).toBe(1)
  host.store.cluster.groups.save({ ...task, stage: 'planning', planning: { id: 'synthetic', kind: 'plan', state: 'running' } } as typeof task)
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush(); expect(reads()).toBe(2)
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) }); await flush(); expect(reads()).toBe(3)
})
it('reuses Markdown parsing for unchanged messages while new text remains visible', async () => {
  const parse = vi.spyOn(markdown, 'markdownBlocks')
  const render = async (text: string, counter: number) => {
    await act(async () => root.render(<PanelProvider t={t} loadState={false}><span>{counter}</span><MessageContent scopeId="synthetic" text={text} /></PanelProvider>))
  }
  await render('### 原始消息\n\n保持显示。', 1)
  const count = parse.mock.calls.length
  await render('### 原始消息\n\n保持显示。', 2)
  expect(parse).toHaveBeenCalledTimes(count)
  await render('### 已更新\n\n新的回复。', 3)
  expect(parse.mock.calls.length).toBeGreaterThan(count)
  expect(document.querySelector('h3')?.textContent).toBe('已更新')
})
it('keeps a completed task inbox responsive while a new master reply is queued or running', async () => {
  const task = host.engine.createTaskGroup({ title: '完成后继续聊天', goal: '合成检查' }, { actor: 'local-owner', idempotency_key: 'inbox' }).task
  host.store.cluster.groups.save({ ...task, stage: 'completed' })
  const at = new Date().toISOString(), message = { id: 'synthetic-inbox', task_id: task.id, actor: 'local-owner', text: '继续核对', state: 'running', created_at: at }
  const add = (state: string) => host.store.cluster.events.add({ task_group_id: task.id, version: task.version, type: 'conversation.' + state, at,
    data: { ...message, state, ...(state === 'replied' ? { reply: '已完成补充核对', replied_at: at } : {}) } })
  add('running')
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><TaskConversation id={task.id} compose /></PanelProvider>)); await flush()
  const reads = () => requests.filter(path => new URL(path, 'http://localhost').pathname.endsWith('/activity')).length
  const initial = reads()
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) }); await flush()
  expect(reads()).toBe(initial + 1)
  add('replied')
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) }); await flush()
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('已完成补充核对')
  const ended = reads()
  await act(async () => { await vi.advanceTimersByTimeAsync(14000) }); await flush()
  expect(reads()).toBe(ended)
})
