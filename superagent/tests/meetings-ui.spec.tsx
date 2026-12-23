// @vitest-environment jsdom
import { conclusionCards, GroupChatMessages } from '../src/client/agents.tsx'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ProjectWorkbench } from '../src/client/project-workbench.tsx'
import { MeetingCapabilities, MeetingFailure, TaskMeetingNotice, MeetingNavigation, applyMeetingMention, buildMeetingMembers, filterMeetingMentions, findMeetingMention } from '../src/client/meetings.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import type { MeetingView } from '../src/cluster/meetings.ts'
import { meteredReasoner } from '../src/cluster/token-usage.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { resolve } from 'node:path'

vi.mock('../src/cluster/runtime-models.ts', () => ({ runtimeModels: vi.fn(async () => ({ models: [], default_model: 'fixture' })) }))
vi.mock('../src/cluster/runtime-usage.ts', () => ({ runtimeUsage: vi.fn().mockRejectedValue(new Error('fixture')) }))
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const tick = () => act(async () => { await new Promise(r => setTimeout(r, 5)) })
// A timed-out vi.waitFor can leave its async callback inside act during unmount.
async function waitForMeeting(assertState: () => void) {
  const deadline = Date.now() + 2500
  for (;;) {
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    await tick()
    try { assertState(); return } catch (error) {
      if (Date.now() >= deadline) throw error
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

async function click(label: string) {
  const el = [...document.querySelectorAll<HTMLElement>('summary,button')].find(e => e.getAttribute('aria-label') === label || e.textContent?.trim() === label)
  expect(el, label).toBeTruthy()
  await act(async () => el!.click())
  await tick()
}
it('renders capability reasons and clears stale claims when unavailable', async () => {
  const node = document.createElement('div'), root = createRoot(node)
  try {
    await act(async () => root.render(<MeetingCapabilities value={{ project_probe: { available: true, reason: '只读' },
      public_web: { available: false, reason: '离线' }, meeting_test: { available: false, reason: '仅总结' } }} />))
    expect(node.textContent).toContain('项目探查可用（只读）')
    expect(node.textContent).toContain('公开资料联网不可用（离线）')
    expect(node.textContent).toContain('沙箱测试不可用（仅总结）')
    await act(async () => root.render(<MeetingCapabilities />))
    expect(node.textContent).toBe('会议能力尚未确认')
  } finally { await act(async () => root.unmount()) }
})

it('separates evidence and failure and disables stale recovery', async () => {
  const node = document.createElement('div')
  const root = createRoot(node), resume = vi.fn()
  const meeting = { failed_summary: '退出码 0', error: '校验失败', recovery: { token: 'receipt' } } as MeetingView
  try {
    await act(async () => root.render(<MeetingFailure meeting={meeting} busy={false} resume={resume} />))
    expect(node.textContent).toContain('退出码 0')
    expect(node.textContent).toContain('校验失败')
    node.querySelector('button')!.click()
    expect(resume).toHaveBeenCalledWith('receipt')
    await act(async () => root.render(<MeetingFailure meeting={{ ...meeting, recovery: { reason: '已过期' } }} busy={false} resume={resume} />))
    expect(node.querySelector('button')!.disabled).toBe(true)
    expect(node.textContent).toContain('已过期')
  } finally { await act(async () => root.unmount()) }
})

it.each([true, false])('distinguishes newer drafts from ordinary discussion (%s)', async pending => {
  const node = document.createElement('div'), root = createRoot(node), room = vi.fn()
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify([{ id: 'room', state: 'ready', task_id: 'task',
    updated_at: '2026-12-03', draft_at: pending ? '2026-12-03' : '2026-12-01', draft_version: 2 }]), { headers: { 'content-type': 'application/json' } }))
  try {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <MeetingNavigation.Provider value={{ room, runtime: vi.fn() }}>
        <TaskMeetingNotice task="task" project="project" running planAt="2026-12-02" />
      </MeetingNavigation.Provider></PanelProvider>))
    await tick()
    expect(node.textContent).toContain(pending ? '待确认的新方案 v2 · 当前任务仍按旧计划运行' : '关联会议有讨论更新')
    node.querySelector('button')!.click()
    expect(room).toHaveBeenCalledWith('project', 'room')
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals() }
})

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
    await click('展开项目对话')
    await act(async () => container.querySelector<HTMLButtonElement>('.fc-chat-sidebar button')!.click())
    await tick()
    const field = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '@总控 @规划 讨论目标')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('发送指令')
    await waitForMeeting(() => {
      expect(container.querySelectorAll('.fc-room-entry')).toHaveLength(3)
    })
    expect(container.textContent).toContain('已发言 2/6 · 规划待确认')
    expect(host.store.cluster.groups.list()).toHaveLength(0)
    await click('查看并确认规划')
    await click('确认规划并转入运行时')
    await tick()
    expect(container.querySelector('[aria-current="page"][aria-label="测试项目 · 运行时"]')).toBeTruthy()
    const recordsTrigger = container.querySelector<HTMLButtonElement>('.fc-conversation-heading [aria-label="查看会议记录"]')!
    expect(recordsTrigger).toBeTruthy()
    expect(recordsTrigger.tagName).toBe('BUTTON')
    expect(recordsTrigger.getAttribute('aria-expanded')).toBe('false')
    expect(recordsTrigger.querySelector('.fc-room-records-count')?.textContent).toBe('1')
    expect(container.querySelector('.fc-conversation-heading .fc-room-rediscuss-btn')?.textContent).toContain('重新讨论')
    await click('查看会议记录')
    expect(recordsTrigger.getAttribute('aria-expanded')).toBe('true')
    const menuItems = [...container.querySelectorAll<HTMLButtonElement>('.fc-room-records-menu [role="menuitem"]')]
    expect(menuItems).toHaveLength(1)
    expect(menuItems[0]!.textContent).toContain('已转执行')
    await act(async () => menuItems[0]!.click())
    await tick()
    expect(container.querySelector('[aria-current="page"][aria-label="测试项目 · 会议室"]')).toBeTruthy()
    expect(container.querySelector('.fc-room-heading')?.textContent).toContain('返回原任务')
    await click('查看执行')
    expect(container.querySelector('[aria-current="page"][aria-label="测试项目 · 运行时"]')).toBeTruthy()
    await click('重新讨论')
    expect(container.querySelector('.fc-room-heading .fc-chat-title')?.textContent).toBe('重新讨论当前任务')
    expect(host.store.cluster.groups.list()).toHaveLength(1)
  } finally {
    await act(async () => root.unmount()); container.remove()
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
    await waitForMeeting(() => {
      expect(container.querySelector('.fc-room-heading .fc-room-state')?.textContent).toBe(expected)
    })
  }
  try {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><ProjectWorkbench /></PanelProvider>))
    await tick()
    await click('测试项目工作空间')
    await click('测试项目 · 会议室')
    expect(container.textContent).not.toContain('允许联网')
    expect(container.querySelector('.fc-composer-tools')).toBeNull()
    expect(container.querySelector('.fc-composer-context .fc-composer-context-end .fc-composer-send')).toBeTruthy()

    // 1. Casual greeting -> idle ("已回复"), planner NOT called
    await sendRoom('你好')
    await waitBadge('已回复')
    expect(container.querySelector('.fc-composer-context .fc-composer-context-end .fc-composer-send')).toBeTruthy()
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
    await waitForMeeting(() => {
      expect(container.querySelectorAll('.fc-room-entry')).toHaveLength(8)
      expect(container.querySelector('.fc-room-heading .fc-room-state')?.textContent).toBe('待确认')
    })
    expect(calls).toEqual(['orchestrator', 'orchestrator', 'orchestrator', 'planner'])
    await click('查看并确认规划')
    expect(document.body.textContent).toContain('历史草稿版本（共 2 版）')
    expect(document.body.textContent).toContain('方案 v2')
  } finally {
    await act(async () => root.unmount()); container.remove()
    await host.orchestrator.closeAndDrain(); host.close(); vi.unstubAllGlobals()
  }
})

it('shows a live test approval inline and resumes the meeting after rejection', { timeout: 10000 }, async () => {
  const host = clusterHost({ run: async (role, input) => ({
    thread_id: role, turn_id: crypto.randomUUID(), output: { response:
      JSON.parse(input).inspection_results?.length ? { text: '已取消验证', next: 'done', draft: '' } :
        { action: 'meeting_test', command: 'node --version', description: '检查本地版本' } },
  }) })
  const project = host.store.cluster.projects.get('fixture-project')!
  host.store.cluster.projects.save({ ...project, working_directory: resolve('tests') })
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
    const field = container.querySelector<HTMLTextAreaElement>('[aria-label="会议发言"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '@规划 验证本地版本')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('发送会议消息')
    await waitForMeeting(() => {
      expect(container.querySelector('.fc-room-check')?.textContent).toContain('批准本次测试')
    })
    expect(container.querySelector('.fc-room-check pre')?.textContent).toBe('node --version')
    expect(container.textContent).not.toContain('正在发言')
    await click('拒绝测试')
    await waitForMeeting(() => {
      expect(container.textContent).toContain('已取消验证')
    })
    expect(container.querySelector('.fc-room-check')).toBeNull()
  } finally {
    await act(async () => root.unmount()); container.remove()
    await host.orchestrator.closeAndDrain(); host.close(); vi.unstubAllGlobals()
  }
})

it('shows meeting room member list, toggle, live status, and per-meeting telemetry without leaking unrelated usage', async () => {
  const baseMeeting = (overrides: Partial<MeetingView>): MeetingView => ({
    id: 'm-1', owner: 'local-owner', project_id: 'fixture-project', title: '架构讨论', version: 1,
    updated_at: new Date().toISOString(), state: 'discussing', entries: [], attachment_ids: [],
    budget: 6, remaining: 5, speaker: 'orchestrator', both: false, summary: false, ...overrides,
  })
  expect(buildMeetingMembers(undefined, undefined).map(m => [m.id, m.status])).toEqual([['orchestrator', '待命'], ['planner', '待命']])
  expect(buildMeetingMembers(undefined, baseMeeting({ both: true })).map(m => [m.id, m.status])).toEqual([['orchestrator', '发言中'], ['planner', '排队中']])
  expect(buildMeetingMembers(undefined, baseMeeting({ speaker: 'planner', check: { id: 'c1', description: 'test', command: 'npm test', directory: '.', shell: 'pwsh', state: 'pending' } })).map(m => [m.id, m.status]))
    .toEqual([['orchestrator', '待命'], ['planner', '等待审批']])
  expect(buildMeetingMembers(undefined, baseMeeting({ state: 'waiting', entries: [{ author: 'planner', name: '规划', text: '需要确认', at: new Date().toISOString() }] })).map(m => [m.id, m.status]))
    .toEqual([['orchestrator', '待命'], ['planner', '等待回复']])
  expect(buildMeetingMembers(undefined, baseMeeting({ state: 'paused', speaker: 'planner', error: '规划发言失败，请检查后继续。' })).map(m => [m.id, m.status]))
    .toEqual([['orchestrator', '待命'], ['planner', '发言失败']])

  const host = clusterHost({
    run: async (role, _input, _schema, _signal, config) => {
      if (role === 'orchestrator') {
        config?.on_token_usage?.({
          id: 'orch-turn', kind: 'request',
          counts: { input_tokens: 1200, output_tokens: 300, total_tokens: 1500 },
          context_window: 100000, last_context_tokens: 10000,
        })
        return { thread_id: role, turn_id: crypto.randomUUID(), output: { text: '总控意见', next: 'peer', draft: '' } }
      }
      config?.on_token_usage?.({
        id: 'planner-turn', kind: 'request',
        counts: { input_tokens: 2000, output_tokens: 500, total_tokens: 2500, cached_input_tokens: 1500 },
        context_window: 100000, last_context_tokens: 20000,
      })
      return { thread_id: role, turn_id: crypto.randomUUID(), output: { text: '规划方案', next: 'ready', draft: '分工调整方案' } }
    },
  })
  // Record unrelated usage in another task to ensure new/active meetings never leak it.
  await meteredReasoner(host.store, {
    run: async (_r, _i, _s, _sig, configuration) => {
      configuration?.on_token_usage?.({ id: 'other-call', kind: 'request', counts: { input_tokens: 90000, output_tokens: 9000, total_tokens: 99000 } })
      return { output: {}, thread_id: 'other-th', turn_id: 'other-t' }
    },
  }).run('orchestrator', '{}', {}, new AbortController().signal, {
    task_id: 'unrelated-task',
    runtime: { path: '', model: 'other-model', api_key_env: '', version: 1 },
    agent: { id: 'orchestrator', name: '总控', role: 'orchestrator', description: '', runtime: 'codex_app_server', model: 'other-model', agent_md: '', skills: [], prompts: [], enabled: true, version: 1 },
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
    await click('测试项目 · 会议室')

    const sidebar = container.querySelector<HTMLElement>('#fc-meeting-sidebar')!
    expect(sidebar.hidden).toBe(true)
    expect(container.querySelector('.fc-context-drawer')).toBeNull()
    await click('切换会议列表')
    expect(sidebar.hidden).toBe(false)
    await click('切换会议列表')
    expect(sidebar.hidden).toBe(true)
    await click('成员列表')
    await vi.waitFor(() => {
      const btns = [...container.querySelectorAll<HTMLButtonElement>('.fc-drawer-member-btn')]
      expect(btns.map(b => b.getAttribute('aria-label'))).toEqual(['查看成员用量：总控', '查看成员用量：规划'])
    })
    const plannerBtnNew = container.querySelector<HTMLButtonElement>('[aria-label="查看成员用量：规划"]')!
    expect(plannerBtnNew.textContent).toContain('规划')
    expect(plannerBtnNew.textContent).not.toContain('planner')
    expect(plannerBtnNew.textContent).toContain('待命')

    // Clicking a member before creating a meeting must NOT leak global/unrelated usage.
    await click('查看成员用量：总控')
    const newDialog = document.querySelector<HTMLElement>('[role="dialog"]')!
    expect(newDialog.textContent).toContain('总控 · 本次会议用量与模型')
    expect(newDialog.textContent).toContain('待开始')
    expect(newDialog.textContent).not.toContain('99,000')
    await click('关闭')

    // Toggle collapses and re-expands the member drawer.
    await click('成员列表')
    expect(container.querySelector('.fc-context-drawer')).toBeNull()
    await click('成员列表')
    expect(container.querySelector('.fc-context-drawer')).toBeTruthy()

    // Send a meeting message invoking both agents and verify live status + telemetry.
    const field = container.querySelector<HTMLTextAreaElement>('[aria-label="会议发言"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '@总控 @规划 调整子 agent 职责')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('发送会议消息')
    await waitForMeeting(() => {
      expect(container.querySelector('.fc-room-heading .fc-room-state')?.textContent).toBe('待确认')
    })

    const plannerBtn = container.querySelector<HTMLButtonElement>('[aria-label="查看成员用量：规划"]')!
    expect(plannerBtn.textContent).toContain('待确认')
    await vi.waitFor(() => {
      expect(plannerBtn.querySelector('.fc-member-context-ring')?.textContent).toBe('20%')
    })
    await click('查看成员用量：规划')
    await vi.waitFor(() => {
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
      expect(dialog.textContent).toContain('规划 · 本次会议用量与模型')
      expect(dialog.textContent).toContain('2,500')
      expect(dialog.textContent).toContain('75.0%')
      expect(dialog.textContent).toContain('100,000')
      expect(dialog.textContent).toContain('20,000')
      expect(dialog.textContent).not.toContain('99,000')
    })
  } finally {
    await act(async () => root.unmount()); container.remove()
    await host.orchestrator.closeAndDrain(); host.close(); vi.unstubAllGlobals()
  }
})

it('supports followup mode switch, queued messages, manual steer, receipt display, and intermediate replies in the meeting room', async () => {
  let release!: () => void
  let steeredInputId: string | undefined
  const host = clusterHost({
    supportsSteering: true,
    capabilities: { steer: 'next_step', intermediate: 'explicit', attribution: 'explicit', streaming: false },
    run: async (role, input, _schema, signal, config, _session, observe) => {
      const parsed = JSON.parse(input)
      const thread = config?.text_session?.id ?? `th-${role}`
      if (parsed.visible_message_results?.length) {
        return { thread_id: thread, turn_id: `${thread}:final`, output: { response: { text: '完整方案已更新', next: 'ready', draft: '含补充要求的最终方案' } } }
      }
      observe?.({
        thread_id: thread,
        turn_id: `${thread}:1`,
        delivery: 'next_step',
        steer: async text => {
          steeredInputId = /\[AGENTS input_id=([^;\]]+)/.exec(text)?.[1]
          return { state: 'delivered', code: 'runtime_accepted', message: '已接收' }
        },
      })
      await new Promise<void>(r => {
        release = r
        signal.addEventListener('abort', () => r(), { once: true })
      })
      observe?.(undefined)
      return {
        thread_id: thread,
        turn_id: `${thread}:mid`,
        output: {
          response: {
            action: 'emit_user_message',
            id: 'mid-1',
            reply_to_input_id: steeredInputId!,
            text: '收到插话，马上把兼容性要求纳入方案。',
            completes_input: true,
          },
        },
      }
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
  try {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><ProjectWorkbench /></PanelProvider>))
    await tick()
    await click('测试项目工作空间')
    await click('测试项目 · 会议室')
    const field = container.querySelector<HTMLTextAreaElement>('[aria-label="会议发言"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '讨论迁移方案')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('发送会议消息')
    await waitForMeeting(() => {
      expect(container.querySelector('[aria-label="跟进消息处理方式"]')).toBeTruthy()
    })

    // Switch followup mode to queue and send a message
    await click('跟进消息处理方式')
    await click('排队')
    const activeField = container.querySelector<HTMLTextAreaElement>('[aria-label="会议发言"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(activeField, '补充兼容性约束')
      activeField.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('发送会议消息')
    await waitForMeeting(() => {
      expect(container.querySelector('.fc-message-queue')?.textContent).toContain('补充兼容性约束')
    })

    // Manually steer the queued message into the live turn
    await click('转为引导')
    await waitForMeeting(() => {
      expect(container.querySelector('.fc-message-queue')).toBeNull()
      expect(container.querySelector('.fc-room-log')?.textContent).toContain('运行时已接收')
    })

    release()
    await waitForMeeting(() => {
      expect(container.querySelector('.fc-room-heading .fc-room-state')?.textContent).toBe('待确认')
      expect(container.querySelector('.fc-room-log')?.textContent).toContain('中间答复')
      expect(container.querySelector('.fc-room-log')?.textContent).toContain('收到插话，马上把兼容性要求纳入方案。')
      expect(container.querySelector('.fc-room-log')?.textContent).toContain('完整方案已更新')
    })
  } finally {
    await act(async () => root.unmount()); container.remove()
    await host.orchestrator.closeAndDrain(); host.close(); vi.unstubAllGlobals()
  }
})

it('suggests mentionable meeting room members when typing @ and supports keyboard and click selection', async () => {
  const members = buildMeetingMembers(undefined, undefined)
  expect(findMeetingMention('@', 1)).toEqual({ start: 0, end: 1, query: '' })
  expect(findMeetingMention('请问@规', 4)).toEqual({ start: 2, end: 4, query: '规' })
  expect(findMeetingMention('@总控 @', 5)).toEqual({ start: 4, end: 5, query: '' })
  expect(findMeetingMention('@总控 请看', 6)).toBeNull()
  expect(findMeetingMention('test@example.com', 12)).toBeNull()
  expect(filterMeetingMentions(members, '').map(item => item.handle)).toEqual(['总控', '规划'])
  expect(filterMeetingMentions(members, '规').map(item => item.handle)).toEqual(['规划'])
  expect(filterMeetingMentions(members, 'plan').map(item => item.handle)).toEqual(['规划'])
  expect(filterMeetingMentions(members, '不存在')).toEqual([])
  expect(applyMeetingMention('请@规看看', { start: 1, end: 3, query: '规' }, '规划')).toEqual({ text: '请@规划 看看', cursor: 5 })
  expect(applyMeetingMention('@规 看看', { start: 0, end: 2, query: '规' }, '规划')).toEqual({ text: '@规划 看看', cursor: 4 })

  const calls: string[] = []
  const host = clusterHost({
    run: async role => {
      calls.push(role)
      return { thread_id: role, turn_id: crypto.randomUUID(), output: { text: '收到', next: 'done', draft: '' } }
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
  const setFieldValue = async (field: HTMLTextAreaElement, value: string, cursor = value.length) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value)
      field.setSelectionRange(cursor, cursor)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const pressKey = async (field: HTMLTextAreaElement, key: string) => {
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
  }
  try {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><ProjectWorkbench /></PanelProvider>))
    await tick()
    await click('测试项目工作空间')
    await click('测试项目 · 会议室')

    const field = container.querySelector<HTMLTextAreaElement>('[aria-label="会议发言"]')!
    expect(container.querySelector('[role="listbox"][aria-label="可 @ 的会议成员"]')).toBeNull()

    // Typing @ opens the mention menu with both orchestrator and planner.
    await setFieldValue(field, '@')
    const menu = container.querySelector('[role="listbox"][aria-label="可 @ 的会议成员"]')!
    expect(menu).toBeTruthy()
    const options = [...menu.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    expect(options.map(option => option.querySelector('strong')?.textContent)).toEqual(['@总控', '@规划'])
    expect(options[0]!.getAttribute('aria-selected')).toBe('true')

    // ArrowDown + Enter selects @规划 without submitting the meeting message.
    await pressKey(field, 'ArrowDown')
    expect(container.querySelectorAll<HTMLButtonElement>('[role="option"]')[1]!.getAttribute('aria-selected')).toBe('true')
    await pressKey(field, 'Enter')
    expect(field.value).toBe('@规划 ')
    expect(container.querySelector('[role="listbox"][aria-label="可 @ 的会议成员"]')).toBeNull()
    expect(calls).toEqual([])

    // Typing a second @ filters and supports clicking an option.
    await setFieldValue(field, '@规划 @总')
    const filtered = [...container.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="可 @ 的会议成员"] [role="option"]')]
    expect(filtered).toHaveLength(1)
    expect(filtered[0]!.querySelector('strong')?.textContent).toBe('@总控')
    await act(async () => filtered[0]!.click())
    expect(field.value).toBe('@规划 @总控 ')
    expect(container.querySelector('[role="listbox"][aria-label="可 @ 的会议成员"]')).toBeNull()

    // Escape dismisses the menu cleanly without clearing the input.
    await setFieldValue(field, '@规划 @总控 @')
    expect(container.querySelector('[role="listbox"][aria-label="可 @ 的会议成员"]')).toBeTruthy()
    await pressKey(field, 'Escape')
    expect(container.querySelector('[role="listbox"][aria-label="可 @ 的会议成员"]')).toBeNull()
    expect(field.value).toBe('@规划 @总控 @')
  } finally {
    await act(async () => root.unmount()); container.remove()
    await host.orchestrator.closeAndDrain(); host.close(); vi.unstubAllGlobals()
  }
})

it('uses configured custom agent names in meeting @ mention suggestions and routes them to the right speaker', async () => {
  const calls: string[] = []
  const host = clusterHost({
    run: async role => {
      calls.push(role)
      return { thread_id: role, turn_id: crypto.randomUUID(), output: { text: `回复来自${role}`, next: 'done', draft: '' } }
    },
  })
  const profilesRes = await host.request('GET', 'agent-profiles')
  const agents = profilesRes.body as unknown as Array<Record<string, any>>
  const master = agents.find(a => a.id === 'orchestrator')!
  const planner = agents.find(a => a.id === 'planner')!
  const rename = async (agent: Record<string, any>, name: string, key: string) => {
    const res = await host.request('PUT', `agent-profiles/${agent.id}`, {
      name, description: agent.description, role: agent.role, runtime: agent.runtime,
      model: agent.model, enabled: agent.enabled, agent_md: agent.agent_md, skills: agent.skills,
      prompts: agent.prompts, expected_version: agent.version,
    }, { 'idempotency-key': key })
    expect(res.status).toBe(200)
  }
  await rename(master, '甘织玲奈子', 'rename-master')
  await rename(planner, '王家真唯', 'rename-planner')

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const result = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { 'content-type': 'application/json' } })
  })
  const setFieldValue = async (field: HTMLTextAreaElement, value: string, cursor = value.length) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value)
      field.setSelectionRange(cursor, cursor)
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  try {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><ProjectWorkbench /></PanelProvider>))
    await tick()
    await click('测试项目工作空间')
    await click('测试项目 · 会议室')

    await vi.waitFor(() => {
      expect(container.textContent).toContain('@甘织玲奈子 / @王家真唯')
    })

    const field = container.querySelector<HTMLTextAreaElement>('[aria-label="会议发言"]')!
    await setFieldValue(field, '@')
    const options = [...container.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="可 @ 的会议成员"] [role="option"]')]
    expect(options.map(option => option.querySelector('strong')?.textContent)).toEqual(['@甘织玲奈子', '@王家真唯'])
    expect(options[0]!.querySelector('small')?.textContent).toBe('总控 · 评估可行性')
    expect(options[1]!.querySelector('small')?.textContent).toBe('规划 · 梳理需求与取舍')

    // Filtering by role keyword still matches the custom-named member.
    await setFieldValue(field, '@规划')
    const byRole = [...container.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="可 @ 的会议成员"] [role="option"]')]
    expect(byRole).toHaveLength(1)
    expect(byRole[0]!.querySelector('strong')?.textContent).toBe('@王家真唯')
    await act(async () => byRole[0]!.click())
    expect(field.value).toBe('@王家真唯 ')

    // Sending @王家真唯 routes directly to the planner on the backend.
    await setFieldValue(field, '@王家真唯 请梳理需求')
    await click('发送会议消息')
    await waitForMeeting(() => {
      expect(container.querySelector('.fc-room-heading .fc-room-state')?.textContent).toBe('已回复')
    })
    expect(calls).toEqual(['planner'])
  } finally {
    await act(async () => root.unmount()); container.remove()
    await host.orchestrator.closeAndDrain(); host.close(); vi.unstubAllGlobals()
  }
})

it('collapses earlier conclusions by meeting and keeps other meetings visible', async () => {
  const rows = ['旧结论', '其他会议', '修订结论'].map((text, i) => ({
    id: i === 1 ? 'b' : 'a', version: i === 2 ? 2 : 1, text, at: new Date().toISOString(), order: i, key: String(i),
  }))
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    const messages = conclusionCards(rows)
    expect(messages.map(item => item.text)).toEqual(['修订结论', '其他会议'])
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <GroupChatMessages id="fixture" messages={messages} /></PanelProvider>))
    const details = container.querySelector('details')!
    expect(details.open).toBe(false)
    await act(async () => details.querySelector('summary')!.click())
    expect(details.open).toBe(true)
    expect(details.textContent).toContain('旧结论')
  } finally { await act(async () => root.unmount()) }
})
