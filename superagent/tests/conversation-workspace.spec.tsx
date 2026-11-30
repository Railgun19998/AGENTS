// @vitest-environment jsdom
/** Recent records, project navigation and plan promotion all use the existing group-chat view. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectWorkbench } from '../src/client/project-workbench.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import { clusterHost } from './fixtures/cluster.ts'
vi.mock('../src/cluster/runtime-models.ts', () => ({ runtimeModels: vi.fn(async () => ({ models: [{ id: 'fixture', label: 'Fixture' }], default_model: 'fixture' })) }))
vi.mock('../src/cluster/runtime-usage.ts', () => ({ runtimeUsage: vi.fn().mockRejectedValue(new Error('fixture')) }))
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement
const posts: string[] = []
const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.getAttribute('aria-label') === name || item.textContent?.trim() === name)!
async function click(name: string) { expect(button(name)).toBeTruthy(); await act(async () => button(name).click()); await flush() }
async function type(text: string) {
  const field = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text); field.dispatchEvent(new Event('input', { bubbles: true })) })
}
async function render() {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><ProjectWorkbench /></PanelProvider>)); await flush()
}
async function refresh() { await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush() }
beforeEach(() => {
  posts.length = 0; localStorage.clear()
  host = clusterHost({ run: async (_role, input) => {
    const request = JSON.parse(input)
    return { thread_id: 'fixture', turn_id: 'fixture', output: request.mode === 'plan'
      ? { title: '验证计划', steps: [{ id: 'one', agent_id: 'analyst', role: 'analyst', title: '核查数据', acceptance: '保留原始值', depends_on: [] }] }
      : { title: request.goal === '独立话题' ? '独立话题' : '数据讨论', reply: request.conversation?.length ? '继续：0 是实测值。' : '### 数据说明\n\n0 是实测值，null 是未测试。' } }
  } })
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    if (init.method === 'POST') posts.push(path)
    const result = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { 'content-type': 'application/json' } })
  })
})
afterEach(() => { act(() => root.unmount()); container.remove(); host.close(); vi.unstubAllGlobals() })
it('shows native chat approvals inline and resumes the same reply after one approval', async () => {
  host.close()
  host = clusterHost({ run: async (_role, _input, _schema, _signal, _configuration, native) => {
    await native!.request('item/commandExecution/requestApproval', { tool: 'Bash', command: 'synthetic command' })
    return { thread_id: 'same-chat', turn_id: 'one', output: { response: { title: '工具对话', reply: '本次工具已完成。' } } }
  } })
  await render(); await type('执行合成命令'); await click('发送指令')
  await vi.waitFor(async () => { await refresh(); expect(document.body.textContent).toContain('工具需要批准') })
  await click('允许本次')
  await vi.waitFor(async () => { await refresh(); expect(document.body.textContent).toContain('本次工具已完成。') })
  expect(document.body.textContent).not.toContain('工具需要批准')
  expect(host.store.cluster.groups.list()).toEqual([])
  expect(posts.some(path => path.includes('/tool-requests/') && path.endsWith('/respond'))).toBe(true)
})
it('adds recent chats to the sidebar, reopens them after remount, and never shows a task stage for ordinary chat', async () => {
  await render(); await type('解释 0 与 null'); await click('发送指令')
  await vi.waitFor(() => expect(document.querySelector('.fc-chat-log h3')?.textContent).toBe('数据说明'))
  await refresh()
  expect(document.querySelector('.fc-chat-log .is-user')?.textContent).toContain('解释 0 与 null')
  expect(document.querySelector('.fc-conversation-heading')?.textContent).not.toContain('新聊天')
  expect(document.querySelector('.fc-chat-log .fc-chat-avatar')?.textContent).toBe('你')
  expect(document.querySelector('.fc-nav-recents')?.textContent).toContain('数据讨论')
  expect(document.querySelector('.fc-stage-track')).toBeNull()
  expect(document.querySelector('.fc-badge[data-state]')).toBeNull()
  expect(posts.some(path => path.endsWith('/task-groups'))).toBe(false)
  expect(host.store.cluster.groups.list()).toEqual([])
  await click('新聊天'); await type('独立话题'); await click('发送指令'); await refresh()
  await vi.waitFor(() => expect(document.querySelector('.fc-nav-recents')?.textContent).toContain('独立话题'))
  await click('打开对话：数据讨论'); await type('请继续'); await click('发送指令')
  await vi.waitFor(() => expect(document.querySelector('.fc-chat-log')?.textContent).toContain('继续：0 是实测值。'))
  await act(async () => root.render(<div />)); await render(); await click('打开对话：数据讨论')
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('解释 0 与 null')
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('请继续')
  expect(document.querySelector('.fc-chat-log')?.textContent).not.toContain('独立话题')
  expect(host.orchestrator.conversations.list('local-owner')).toHaveLength(2)
})
it('keeps project chats out of navigation, reopens them in project Runtime and enables plans in the same group view', async () => {
  await render()
  await act(async () => document.querySelector<HTMLElement>('.fc-nav-project summary')!.click()); await flush()
  await type('解释 0 与 null'); await click('发送指令')
  await vi.waitFor(() => expect(document.querySelector('.fc-chat-log h3')?.textContent).toBe('数据说明'))
  await refresh()
  expect(document.querySelector('.fc-nav-project')?.textContent).not.toContain('数据讨论')
  expect(document.querySelector('.fc-nav-recents')?.textContent).not.toContain('数据讨论')
  await click('测试项目 · 运行时')
  await vi.waitFor(() => expect(document.querySelector('.fc-chat-log')?.textContent).toContain('解释 0 与 null'))
  expect(document.querySelector('.fc-chat-sidebar')?.textContent).toContain('数据讨论')
  expect(document.querySelector('.fc-chat-main .fc-badge[data-state]')).toBeNull()
  expect(document.querySelector<HTMLElement>('.fc-chat-sidebar')?.hidden).toBe(true)
  expect(document.querySelectorAll('.fc-chat-main .fc-conversation-heading')).toHaveLength(1)
  expect(document.querySelector('.fc-chat-main .fc-conversation-heading')?.textContent).not.toContain('新聊天')
  await type('保留草稿')
  await click('展开项目对话')
  expect(document.querySelector<HTMLElement>('.fc-chat-sidebar')?.hidden).toBe(false)
  await click('收起项目对话')
  expect(document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')?.value).toBe('保留草稿')
  await type('按前面的讨论制定验证计划')
  await act(async () => document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.click())
  await click('发送指令')
  await vi.waitFor(() => expect(host.store.cluster.groups.list()[0]?.stage).toBe('awaiting_plan_approval'))
  await refresh()
  expect(document.querySelectorAll('.fc-chat-log')).toHaveLength(1)
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('解释 0 与 null')
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('核查数据')
  expect(document.querySelector('[aria-label="消息接收方"]')).toBeTruthy()
  expect(host.orchestrator.conversations.list('local-owner')).toHaveLength(1)
})
