// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ProjectWorkbench } from '../src/client/project-workbench.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import { clusterHost } from './fixtures/cluster.ts'

vi.mock('../src/cluster/runtime-models.ts', () => ({ runtimeModels: vi.fn(async () => ({ models: [], default_model: 'fixture' })) }))
vi.mock('../src/cluster/runtime-usage.ts', () => ({ runtimeUsage: vi.fn().mockRejectedValue(new Error('fixture')) }))
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const tick = () => act(async () => { await new Promise(r => setTimeout(r, 5)) })
async function click(label: string) {
  const el = [...document.querySelectorAll<HTMLElement>('summary,button')].find(e => e.getAttribute('aria-label') === label || e.textContent?.trim() === label)
  expect(el, label).toBeTruthy()
  await act(async () => el!.click())
  await tick()
}
it('opens a meeting from the project composer and navigates from review to the linked runtime', async () => {
  const host = clusterHost({ run: async (role, input) => ({ thread_id: role, turn_id: crypto.randomUUID(),
    output: JSON.parse(input).purpose === 'meeting' ? { text: '观点来自' + role, next: 'ready', draft: '分步实现并核验' }
      : { title: '执行安排', steps: [{ id: 'one', role: 'analyst', title: '核查数据', acceptance: '保存证据', depends_on: [] }] } }) })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const result = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { 'content-type': 'application/json' } })
  })
  try {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><ProjectWorkbench /></PanelProvider>))
    await tick()
    await click('测试项目工作空间')
    await click('测试项目 · 会议室')
    const roomField = document.querySelector<HTMLTextAreaElement>('[aria-label="会议发言"]')!
    expect(roomField.placeholder).toBe('@你想交流的对象')
    expect([...document.querySelectorAll('button')].some(b => ['@总控', '@规划'].includes(b.textContent?.trim() ?? ''))).toBe(false)
    expect(document.querySelector('.fc-rooms .fc-sender-shell .fc-composer-context')).toBeTruthy()
    await click('测试项目工作空间')
    await act(async () => container.querySelector<HTMLButtonElement>('.fc-chat-sidebar button')!.click())
    await tick()
    const field = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '@总控 @规划 讨论目标')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('发送指令')
    await vi.waitFor(async () => {
      await act(async () => document.dispatchEvent(new Event('visibilitychange')))
      await tick()
      expect(container.querySelectorAll('.fc-room-entry')).toHaveLength(3)
    })
    expect(host.store.cluster.groups.list()).toHaveLength(0)
    await click('查看并确认规划')
    await click('确认规划并转入运行时')
    await tick()
    expect(container.querySelector('[aria-current="page"][aria-label="测试项目 · 运行时"]')).toBeTruthy()
    expect(container.querySelector('[aria-label="查看会议记录"]')).toBeTruthy()
    expect(host.store.cluster.groups.list()).toHaveLength(1)
  } finally {
    act(() => root.unmount()); container.remove()
    await host.orchestrator.closeAndDrain(); host.close(); vi.unstubAllGlobals()
  }
})

it('shows accurate meeting states for done, user, and ready without fake speaking status', async () => {
  const calls: string[] = []
  let turn = 0
  const host = clusterHost({
    run: async role => {
      calls.push(role)
      turn++
      if (turn === 1) return { thread_id: role, turn_id: crypto.randomUUID(), output: { text: '你好，我在。', next: 'done', draft: '' } }
      if (turn === 2) return { thread_id: role, turn_id: crypto.randomUUID(), output: { text: '请先确认目标平台？', next: 'user', draft: '' } }
      if (turn === 3) return { thread_id: role, turn_id: crypto.randomUUID(), output: { text: '初版规划完成。', next: 'ready', draft: '方案 v1' } }
      return { thread_id: role, turn_id: crypto.randomUUID(), output: { text: '规划修订完成。', next: 'ready', draft: '方案 v2' } }
    },
  })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const result = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { 'content-type': 'application/json' } })
  })
  const sendRoom = async (msg: string) => {
    const field = document.querySelector<HTMLTextAreaElement>('[aria-label="会议发言"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, msg)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('发送会议消息')
  }
  const waitBadge = async (expected: string) => {
    await vi.waitFor(async () => {
      await act(async () => document.dispatchEvent(new Event('visibilitychange')))
      await tick()
      expect(container.querySelector('.fc-room-heading .fc-room-state')?.textContent).toBe(expected)
    })
  }
  try {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><ProjectWorkbench /></PanelProvider>))
    await tick()
    await click('测试项目工作空间')
    await click('测试项目 · 会议室')

    // 1. Casual greeting -> idle ("已回复"), planner NOT called
    await sendRoom('你好')
    await waitBadge('已回复')
    expect(calls).toEqual(['orchestrator'])
    expect(container.textContent).not.toContain('正在发言')
    expect(container.textContent).not.toContain('查看并确认规划')

    // 2. Agent asks user -> waiting ("等待回复")
    await sendRoom('帮我制定部署计划')
    await waitBadge('等待回复')
    expect(calls).toEqual(['orchestrator', 'orchestrator'])
    expect(container.textContent).toContain('正在等待你的回复或决定')

    // 3. Master submits v1 ready -> ready ("待确认")
    await sendRoom('部署在 Windows 本机')
    await waitBadge('待确认')
    expect(calls).toEqual(['orchestrator', 'orchestrator', 'orchestrator'])

    // 4. @规划 revises to v2 -> draft history viewable in modal
    await sendRoom('@规划 补充回滚步骤')
    await vi.waitFor(async () => {
      await act(async () => document.dispatchEvent(new Event('visibilitychange')))
      await tick()
      expect(container.querySelectorAll('.fc-room-entry')).toHaveLength(8)
      expect(container.querySelector('.fc-room-heading .fc-room-state')?.textContent).toBe('待确认')
    })
    expect(calls).toEqual(['orchestrator', 'orchestrator', 'orchestrator', 'planner'])
    await click('查看并确认规划')
    expect(document.body.textContent).toContain('历史草稿版本（共 2 版）')
    expect(document.body.textContent).toContain('方案 v2')
  } finally {
    act(() => root.unmount()); container.remove()
    await host.orchestrator.closeAndDrain(); host.close(); vi.unstubAllGlobals()
  }
})
