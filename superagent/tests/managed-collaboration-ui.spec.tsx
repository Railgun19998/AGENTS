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
const tick = () => act(async () => { await new Promise(r => setTimeout(r, 15)) })

async function click(label: string) {
  const el = [...document.querySelectorAll<HTMLElement>('summary,button')].find(e => e.getAttribute('aria-label') === label || e.textContent?.trim() === label)
  expect(el, label).toBeTruthy()
  await act(async () => el!.click())
  await tick()
}

it('15) shows deduplicated consulted members with real usage, collapsed work records, and non-intrusive invited meeting card with stop button', async () => {
  let releaseMeeting!: () => void
  const meetingBlocker = new Promise<void>(r => { releaseMeeting = r })
  let consultTurn = 0

  const host = clusterHost({
    run: async (role, input, _schema, signal, config) => {
      const context = JSON.parse(input)
      if (context.purpose === 'meeting') {
        await Promise.race([
          meetingBlocker,
          new Promise((_yes, no) => signal.addEventListener('abort', () => no(new Error('aborted')), { once: true })),
        ])
        return { thread_id: role, turn_id: crypto.randomUUID(), output: { text: '讨论完成', next: 'ready', draft: '草稿' } }
      }
      if (context.purpose === 'chat') {
        if (context.goal.includes('查文献')) {
          consultTurn++
          if (consultTurn === 1) {
            return { thread_id: 'master-1', turn_id: crypto.randomUUID(), output: { response: { action: 'consult_agents', mode: 'wait', requests: [{ agent_id: 'researcher', question: '第一轮查文献' }] } } }
          }
          if (consultTurn === 2) {
            return { thread_id: 'master-1', turn_id: crypto.randomUUID(), output: { response: { action: 'consult_agents', mode: 'wait', requests: [{ agent_id: 'researcher', question: '第二轮补充检索' }] } } }
          }
          return { thread_id: 'master-1', turn_id: crypto.randomUUID(), output: { response: { title: '文献咨询对话', reply: '已汇总两轮研究结论。' } } }
        }
        return { thread_id: 'master-1', turn_id: crypto.randomUUID(), output: { response: { action: 'invite_planner', topic: '设计路线讨论' } } }
      }
      if (role === 'researcher') {
        config?.on_token_usage?.({ id: crypto.randomUUID(), kind: 'request', counts: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } })
        return { thread_id: 'res-1', turn_id: crypto.randomUUID(), output: { state: 'completed', reply: '研究证据已整理', evidence: ['paper-2026'], read_scope: ['notes.md'] } }
      }
      throw new Error('unexpected ' + role)
    },
  })

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  Object.defineProperty(window, 'innerWidth', { value: 1400, configurable: true })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const result = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { 'content-type': 'application/json' } })
  })

  try {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><ProjectWorkbench /></PanelProvider>))
    await tick()
    await click('测试项目工作空间')
    await click('展开项目对话')
    await act(async () => container.querySelector<HTMLButtonElement>('.fc-chat-sidebar button')!.click())
    await tick()

    // Send first chat message that consults researcher twice
    const field = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '帮我查文献并总结')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('发送指令')

    await vi.waitFor(async () => {
      await act(async () => document.dispatchEvent(new Event('visibilitychange')))
      await tick()
      expect(container.textContent).toContain('已汇总两轮研究结论。')
    })

    expect(container.querySelector('.fc-context-drawer')).toBeNull()
    await click('概览面板')
    // Right-hand drawer has Master + ONE deduplicated researcher (not two!)
    const memberBtns = [...container.querySelectorAll<HTMLButtonElement>('.fc-drawer-member-btn')]
    expect(memberBtns.map(b => b.getAttribute('aria-label'))).toEqual(['查看成员用量：总控', '查看成员用量：调研'])

    // Agent work records are rendered and DEFAULT COLLAPSED
    const details = container.querySelector<HTMLDetailsElement>('details.fc-consultation-records')!
    expect(details).toBeTruthy()
    expect(details.open).toBe(false)
    expect(details.textContent).toContain('临时协作记录（2 次')

    // Clicking researcher opens telemetry modal with real aggregated token usage (2 * 150 = 300)
    await click('查看成员用量：调研')
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain('300')
    })
    await click('关闭')

    // Send second message triggering master invite_planner -> stays in ordinary chat & shows InvitedMeetingCard!
    const field2 = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field2, '帮我权衡两种设计方案')
      field2.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('发送指令')

    await vi.waitFor(async () => {
      await act(async () => document.dispatchEvent(new Event('visibilitychange')))
      await tick()
      expect(container.querySelector('.fc-invited-meeting-card')).toBeTruthy()
    })
    // User was NOT forced away from ordinary chat to meetings page!
    expect(container.querySelector('[aria-label="给总控的指令"]')).toBeTruthy()
    expect(container.querySelector('.fc-invited-meeting-card')?.textContent).toContain('设计路线讨论')
    expect(container.querySelector('.fc-invited-meeting-card')?.textContent).toContain('进入会议室')
    expect(container.querySelector('.fc-invited-meeting-card')?.textContent).toContain('停止讨论')

    // Clicking 停止讨论 stops the meeting cleanly right from original chat
    await click('停止讨论')
    releaseMeeting()
    await vi.waitFor(async () => {
      await act(async () => document.dispatchEvent(new Event('visibilitychange')))
      await tick()
      expect(container.querySelector('.fc-invited-meeting-card')?.getAttribute('data-meeting-state')).toBe('ended')
    })
  } finally {
    releaseMeeting()
    act(() => root.unmount()); container.remove()
    await host.orchestrator.closeAndDrain(); host.close(); vi.unstubAllGlobals()
  }
})
