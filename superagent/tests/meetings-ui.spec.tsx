// @vitest-environment jsdom
import { conclusionCards, GroupChatMessages } from '../src/client/agents.tsx'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ProjectWorkbench } from '../src/client/project-workbench.tsx'
import { InvitedMeetingCard, InvitedMeetings, MeetingCapabilities, MeetingFailure, MeetingLinks, TaskMeetingNotice, MeetingNavigation, MeetingsPage, applyMeetingMention, buildMeetingMembers, filterMeetingMentions, findMeetingMention } from '../src/client/meetings.tsx'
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
    const toggle = node.querySelector('button')!
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(toggle.textContent).toContain('1/3 可用')
    await act(async () => toggle.click())
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect([...node.querySelectorAll('dt')].map(el => el.textContent)).toEqual(['项目探查可用', '公开资料联网不可用', '沙箱测试不可用'])
    expect([...node.querySelectorAll('dd')].map(el => el.textContent)).toEqual(['只读', '离线', '仅总结'])
    await act(async () => root.render(<MeetingCapabilities />))
    expect(node.textContent).toBe('调查能力待确认')
    expect(node.querySelector('button')).toBeNull()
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

it('orders intermediate meeting replies by emission time across user interruptions and keeps a replay out of the transcript', async () => {
  const node = document.createElement('div'), root = createRoot(node)
  const at = (seq: number) => new Date(seq * 1000).toISOString()
  const early = { id: 'early', scope: 'review', input_id: 'root', parent_input_id: 'root', run_id: 'run', seq: 1, revision: 2,
    action_id: 'one', action_revision: 1, text: '正在查阅', state: 'completed', kind: 'intermediate', completes_input: false, created_at: at(2) } as const
  const meeting: MeetingView = { id: 'review', project_id: 'project', owner: 'local-owner', version: 3, updated_at: at(6),
    state: 'idle', speaker: 'planner', both: false, summary: false, budget: 6, remaining: 5, attachment_ids: [], title: '讨论',
    entries: [{ author: 'user', text: '原问题', at: at(1) }, { author: 'user', text: '插话', at: at(3),
      assistant_messages: [{ ...early, id: 'late', input_id: 'steer', text: '插话答复', created_at: at(4), seq: 2 }] },
      { author: 'orchestrator', text: '最终答复', at: at(5), assistant_messages: [early] }],
    active_assistant_messages: [{ ...early, text: '过时片段', revision: 1 }] }
  vi.stubGlobal('fetch', async (path: string) => Response.json(path.endsWith('/meetings/review') ? meeting : []))
  try {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <MeetingNavigation.Provider value={{ room: vi.fn(), runtime: vi.fn() }}><MeetingsPage project="project" selected="review" /></MeetingNavigation.Provider>
    </PanelProvider>))
    await tick()
    expect([...node.querySelectorAll('.fc-room-bubble')].map(row => row.textContent))
      .toEqual(['原问题', '正在查阅', '插话', '插话答复', '最终答复'])
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals() }
})

it('shows recovery coverage and the exact host refusal after a user requests continuation', async () => {
  const node = document.createElement('div'), root = createRoot(node)
  const at = new Date().toISOString(), reason = '会议复核条件失效。执行授权已撤销，请重新核对授权和执行范围。'
  const names = ['教学引擎', 'Android', '课堂', '命题', '周教研']
  const meeting: MeetingView = { id: 'review', project_id: 'project', owner: 'local-owner', version: 3, updated_at: at,
    state: 'paused', speaker: 'planner', both: false, summary: false, budget: 6, remaining: 5, attachment_ids: [],
    title: '复核受阻工作项', isolated: true, entries: [{ author: 'orchestrator', text: '核查条件', at }],
    recovery_items: names.map((title, i) => ({ title, ticket_id: 't' + i, assignment_id: 'a' + i, step_id: 's' + i })),
    error: '服务重启，讨论已暂停。', error_kind: 'service_restart', end_reason: 'turn_failed' }
  const requests: unknown[] = []
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      requests.push(JSON.parse(String(init.body)))
      return Response.json({ error: reason, code: 'meeting_review_invalid' }, { status: 409 })
    }
    return Response.json(path.endsWith('/meetings/review') ? meeting : [])
  })
  try {
    document.body.append(node)
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <MeetingNavigation.Provider value={{ room: vi.fn(), runtime: vi.fn() }}><MeetingsPage project="project" selected="review" /></MeetingNavigation.Provider>
    </PanelProvider>))
    await tick()
    expect([...node.querySelectorAll('.fc-room-notice li')].map(li => li.textContent)).toEqual(names)
    expect(node.querySelector('.fc-room-notice')?.textContent).toContain('待处理的阻塞通知不再等待本次会议')
    expect(node.querySelector('.fc-room-notice')?.textContent).not.toContain('等待会议结论')
    expect(node.querySelector('.fc-room-controls')?.textContent).toContain('服务重启中断')
    await click('继续讨论')
    expect(requests).toEqual([{ action: 'continue', expected_version: 3 }])
    expect(node.querySelector('.fc-room-error [role="alert"]')?.textContent).toContain(reason)
    expect(node.querySelector('.fc-room-status-row')).toBeNull()
    for (const [error_kind, label] of [['review_invalid', '复核条件失效'], ['storage', '数据库保存失败'],
      ['runtime', '运行时调用失败']] as const) {
      expect(buildMeetingMembers(undefined, { ...meeting, error_kind }).find(m => m.id === 'planner')?.status).toBe(label)
    }
  } finally { await act(async () => root.unmount()); node.remove(); vi.unstubAllGlobals() }
})

it('matches old and new meeting images by position or explicit ID and preserves mixed attachments and queued images', async () => {
  const node = document.createElement('div'), root = createRoot(node), at = '2026-12-24T13:31:11Z'
  const meeting: MeetingView = {
    id: 'meeting', project_id: 'project', owner: 'local-owner', version: 3, state: 'discussing', updated_at: at,
    speaker: 'planner', both: false, summary: false, remaining: 1, budget: 2, title: '讨论贴图',
    attachment_ids: ['one', 'notes', 'two'], entries: [
      { author: 'user', text: '旧贴图', at, files: ['image.png', 'notes.pdf', 'image.png'] },
      { author: 'user', text: '无法确定旧引用', at, files: ['image.png'] },
      { author: 'user', text: '重新引用', at, files: ['image.png', 'image.png'], attachment_ids: ['two', 'one'] },
    ],
    queued_messages: [
      { id: 'q', seq: 1, meeting_id: 'meeting', text: '排队', created_at: at, state: 'queued', addressed: 'default',
        files: ['image.png', 'image.png'], reference_attachment_ids: ['two'], attachment_ids: ['three'] },
      { id: 's', seq: 2, meeting_id: 'meeting', text: '引导', created_at: at, state: 'steered', addressed: 'default',
        files: ['image.png'], attachment_ids: ['four'] },
    ],
  }
  vi.stubGlobal('fetch', async (path: string) => new Response(JSON.stringify(path.endsWith('/meetings/meeting') ? meeting : []),
    { headers: { 'content-type': 'application/json' } }))
  try {
    document.body.append(node)
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <MeetingNavigation.Provider value={{ room: vi.fn(), runtime: vi.fn() }}><MeetingsPage project="project" selected="meeting" /></MeetingNavigation.Provider>
    </PanelProvider>))
    await tick()
    const urls = (el: Element) => [...el.querySelectorAll('.fc-attachment-thumb img')].map(img => img.getAttribute('src'))
    const preview = (id: string) => '/orchestrator/api/attachments/' + id + '/preview'
    const entries = node.querySelectorAll('.fc-room-entry.is-user')
    expect(urls(entries[0]!)).toEqual(['one', 'two'].map(preview))
    expect(entries[0]!.querySelector('.fc-room-entry-files')?.textContent).toBe('附件 · notes.pdf')
    expect(urls(entries[1]!)).toEqual([])
    expect(entries[1]!.textContent).toContain('附件 · image.png')
    expect(urls(entries[2]!)).toEqual(['two', 'one'].map(preview))
    expect(urls(entries[3]!)).toEqual([preview('four')])
    expect(urls(node.querySelector('.fc-queued-message')!)).toEqual(['two', 'three'].map(preview))
  } finally { await act(async () => root.unmount()); node.remove(); vi.unstubAllGlobals() }
})

it('separates per-member evidence, unresolved questions and draft reviews by version', async () => {
  const node = document.createElement('div'), root = createRoot(node)
  const at = '2026-12-23T13:00:00Z'
  const active = { available: true, reason: '只读' }, unavailable = { available: false, reason: '当前模型未启用工具' }
  const meeting: MeetingView = { id: 'meeting', project_id: 'project', owner: 'local-owner', version: 4, state: 'paused', updated_at: at,
    attachment_ids: [], speaker: 'planner', both: false, summary: false, remaining: 0, budget: 2, title: '讨论验证路径', end_reason: 'budget_exhausted',
    draft_version: 2, draft: '草稿二', draft_author: 'planner', entries: [
      { author: 'orchestrator', name: '总控', text: '## 实现 A', draft: '草稿一', draft_version: 1, at,
        receipts: [{ kind: 'probe', tool: 'project_list', at }] },
      { author: 'planner', name: '规划', text: '实现 B', draft: '草稿二', draft_version: 2, at,
        receipts: [{ kind: 'probe', tool: 'project_read', at }] },
      { author: 'planner', name: '规划', text: '补充', at, receipts: [{ kind: 'web', tool: 'planning_web_search', at }] },
    ], draft_history: [
      { author: 'orchestrator', author_name: '总控', version: 1, entry_index: 0, content: '草稿一', at },
      { author: 'planner', author_name: '规划', version: 2, entry_index: 1, content: '草稿二', at },
    ], member_capabilities: {
      planner: { project_probe: active, public_web: active, meeting_test: unavailable },
      orchestrator: { project_probe: active, public_web: active, meeting_test: active },
    }, reviews: [{ author: 'planner', version: 1, verdict: 'agree', text: '**仅同意第一版**\n\n- 保留 `UTF-8`', at }],
    unresolved: ['是否支持 GBK？'], evidence: [{ id: 'ev1', author: 'planner', kind: 'probe', at, source: 'src/encode.ts:23', summary: '使用 UTF-8' }] }
  vi.stubGlobal('fetch', async (path: string) => new Response(JSON.stringify(path.endsWith('/meetings/meeting') ? meeting : []),
    { headers: { 'content-type': 'application/json' } }))
  try {
    document.body.append(node)
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <MeetingNavigation.Provider value={{ room: vi.fn(), runtime: vi.fn() }}><MeetingsPage project="project" selected="meeting" /></MeetingNavigation.Provider>
    </PanelProvider>))
    await tick()
    const chat = node.querySelector('.fc-room-scroll')!
    expect(chat.textContent).not.toMatch(/调查能力|调查记录|共享调查证据|当前模型未启用工具|project_read|src\/encode/)
    expect([...chat.querySelectorAll('summary')].map(el => el.textContent)).toEqual(['查看本轮草稿（v1）', '查看本轮草稿（v2）'])
    expect(chat.querySelector('.fc-room-bubble .fc-message-body.dt-md h2')?.textContent).toBe('实现 A')
    await click('查看本轮草稿（v1）')
    expect(chat.querySelector('details[open] > .fc-message-body.dt-md')?.textContent).toBe('草稿一')
    expect(chat.querySelector('details[open] .fc-room-reviews .fc-message-body strong')?.textContent).toBe('仅同意第一版')
    await click('成员列表')
    const drawer = node.querySelector('[aria-label="会议成员列表"]')!
    const [master, planner] = drawer.querySelectorAll('.fc-drawer-member-list > li')
    expect(master!.textContent).toContain('3/3 可用')
    expect(planner!.textContent).toContain('2/3 可用')
    const expand = async (card: Element, label: string) => {
      const button = [...card.querySelectorAll('button')].find(el => el.textContent?.includes(label))!
      expect(button.getAttribute('aria-expanded')).toBe('false')
      await act(async () => button.click())
      expect(button.getAttribute('aria-expanded')).toBe('true')
      expect(document.querySelector('[role="dialog"]')).toBeNull()
    }
    await expand(planner!, '调查能力')
    expect(planner!.textContent).toContain('当前模型未启用工具')
    expect(master!.textContent).not.toContain('当前模型未启用工具')
    await expand(planner!, '调查记录')
    await expand(master!, '调查记录')
    expect(planner!.textContent).toContain('project_read')
    expect(planner!.textContent).toContain('planning_web_search')
    expect(planner!.textContent).not.toContain('project_list')
    expect(master!.textContent).toContain('project_list')
    expect(master!.textContent).not.toContain('project_read')
    await expand(drawer, '共享调查证据')
    expect(drawer.textContent).toContain('src/encode.ts:23')
    expect(drawer.textContent).toContain('使用 UTF-8')
    expect(drawer.querySelector('.fc-drawer-member-list')?.textContent).not.toContain('共享调查证据')
    await click('成员列表')
    expect(node.textContent).not.toMatch(/调查能力|调查记录|共享调查证据|project_read|src\/encode/)
    expect(node.querySelector('.fc-room-unresolved')?.textContent).toContain('是否支持 GBK？')
    expect(node.textContent).toContain('已达到本轮发言上限，可继续讨论或请总控总结会议。')
    expect(node.textContent).not.toContain('生成正式计划')
    expect(node.textContent).not.toContain('审阅正式计划')
    await click('查看草稿')
    const modal = document.querySelector('[role="dialog"]')!
    expect(modal.querySelector('.fc-room-review-note + .fc-message-body.dt-md')?.textContent).toBe('草稿二')
    expect(modal.querySelectorAll('.fc-room-draft-version > .fc-message-body.dt-md')).toHaveLength(2)
    expect(modal.querySelector('.fc-room-reviews .fc-message-body li code')?.textContent).toBe('UTF-8')
    expect(modal.querySelector('[aria-label="草稿 v1 互审意见"]')?.textContent).toContain('仅同意第一版')
    expect(modal.querySelector('[aria-label="草稿 v2 互审意见"]')?.textContent).toContain('此版本暂无互审意见')
    expect(modal.querySelector('[aria-label="草稿 v2 互审意见"]')?.textContent).not.toContain('认可')
  } finally { await act(async () => root.unmount()); node.remove(); vi.unstubAllGlobals() }
})

it('only assigns a legacy capability snapshot to its speaker and clears it on a failed refresh', async () => {
  const node = document.createElement('div'), root = createRoot(node)
  const active = { available: true, reason: '当前发言人可用' }
  const meeting = { id: 'legacy', project_id: 'project', speaker: 'planner', entries: [], state: 'idle',
    capabilities: { project_probe: active, public_web: active, meeting_test: active } }
  let failed = false
  vi.stubGlobal('fetch', async (path: string) => {
    if (!path.endsWith('/meetings/legacy')) return Response.json([])
    return failed ? Response.json({ error: '刷新失败' }, { status: 503 }) : Response.json(meeting)
  })
  try {
    document.body.append(node)
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <MeetingNavigation.Provider value={{ room: vi.fn(), runtime: vi.fn() }}><MeetingsPage project="project" selected="legacy" /></MeetingNavigation.Provider>
    </PanelProvider>))
    await click('成员列表')
    const [master, planner] = node.querySelectorAll('.fc-drawer-member-list > li')
    expect(master!.textContent).toContain('待确认')
    expect(planner!.textContent).toContain('3/3 可用')
    await act(async () => planner!.querySelector<HTMLButtonElement>('button.fc-investigation-row')!.click())
    expect(planner!.textContent).toContain('当前发言人可用')
    failed = true
    await waitForMeeting(() => expect(planner!.textContent).toContain('待确认'))
    expect(planner!.textContent).not.toContain('当前发言人可用')
  } finally { await act(async () => root.unmount()); node.remove(); vi.unstubAllGlobals() }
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
    expect(node.textContent).toContain(pending ? '会议草稿 v2 可定稿 · 当前任务仍按旧计划运行' : '关联会议有讨论更新')
    expect(node.textContent).not.toContain('审阅正式计划')
    node.querySelector('button')!.click()
    expect(room).toHaveBeenCalledWith('project', 'room')
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals() }
})

it.each([true, false])('waits for a planner entry only in isolated reviews and refreshes paused and waiting invitations (%s)', async isolated => {
  const node = document.createElement('div'), root = createRoot(node), at = new Date().toISOString()
  const meeting: MeetingView = { id: 'review', project_id: 'project', task_id: 'task', owner: 'local-owner', version: 1, updated_at: at,
    title: '核查条件', state: 'discussing', speaker: 'planner', both: false, summary: false, budget: 6, remaining: 6, attachment_ids: [],
    isolated, initiated_by: 'orchestrator', auto_return: true, entries: [{ author: 'orchestrator', text: '请规划核查条件', at }] }
  const invitation = { key: 'invite', order: 1, at, author: '总控', text: '已邀请规划', kind: 'reply', source: 'chat',
    invitedMeeting: { projectId: 'project', id: meeting.id } }
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  vi.useFakeTimers()
  vi.stubGlobal('fetch', async (path: string) => Response.json(path.endsWith('/meetings/review') ? meeting : []))
  const control = (label: string) => [...node.querySelectorAll<HTMLButtonElement>('.fc-room-controls button')].find(item => item.textContent === label)!
  async function transition(state: MeetingView['state']) {
    meeting.state = state; meeting.version++
    await act(async () => { await vi.advanceTimersByTimeAsync(15000) })
    expect(node.querySelector('.fc-invited-meeting-card')?.getAttribute('data-meeting-state')).toBe(state)
  }
  try {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <MeetingNavigation.Provider value={{ room: vi.fn(), runtime: vi.fn() }}>
        <MeetingsPage project="project" selected="review" />
        <InvitedMeetings messages={[invitation]}><InvitedMeetingCard project="project" meetingId="review" /></InvitedMeetings>
      </MeetingNavigation.Provider>
    </PanelProvider>))
    expect(control('总结会议').disabled).toBe(isolated)
    expect(node.textContent?.includes('发言后才能总结会议')).toBe(isolated)
    expect(control('暂停讨论').disabled).toBe(false)
    await transition('paused')
    expect(control('继续讨论').disabled).toBe(false)
    await transition('waiting')
    meeting.entries.push({ author: 'orchestrator', text: '已有初步意见', at, next: 'done' })
    await transition('idle')
    expect(control('仅返回结论').disabled).toBe(isolated)
    meeting.entries.push({ author: 'planner', text: '已核查', at, next: 'done' })
    await transition('idle')
    expect(control('总结会议').disabled).toBe(false)
    expect(control('仅返回结论').disabled).toBe(false)
    expect(node.textContent).not.toContain('发言后才能总结会议')
  } finally { await act(async () => root.unmount()); hidden.mockRestore(); vi.useRealTimers(); vi.unstubAllGlobals() }
})

it.each([
  ['partial', 'decided', '仅有阶段性结论 · 总控已回复'],
  ['objections', 'queued', '仍有异议 · 等待总控处理'],
  ['questions', 'invalid', '有问题待确认 · 本次复核已失效'],
  ['failure', 'failed', '规划复核失败 · 总控处理失败'],
  ['failure', 'decided', '规划复核失败 · 总控已回复'],
] as const)('distinguishes %s from a restart in the room and the invitation', async (kind, state, expected) => {
  const node = document.createElement('div'), root = createRoot(node), at = new Date().toISOString()
  const meeting: MeetingView = { id: 'review', project_id: 'project', task_id: 'task', owner: 'local-owner', version: 3, updated_at: at,
    state: 'paused', speaker: 'planner', both: false, summary: false, budget: 6, remaining: 0, attachment_ids: [],
    title: '复核受阻工作项', isolated: true, entries: [{ author: 'orchestrator', text: '核查条件', at }],
    recovery_review: { kind, state }, recovery_items: [{ title: '核对', ticket_id: 't', assignment_id: 'a', step_id: 's' }],
    ...(kind === 'failure' ? { end_reason: 'turn_failed', error_kind: 'runtime', error: '调用失败' }
      : { end_reason: 'budget_exhausted', return_result: { mode: 'auto', status: 'sent' }, conclusion_version: 1 }),
    unresolved: kind === 'questions' ? ['待核对版本'] : [] }
  const invitation = { key: 'invite', order: 1, at, author: '总控', text: '已邀请规划', kind: 'reply', source: 'chat',
    invitedMeeting: { projectId: 'project', id: meeting.id } }
  const commands: unknown[] = []
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      commands.push(JSON.parse(String(init.body)))
      meeting.state = 'discussing'; meeting.version++
      delete meeting.end_reason; delete meeting.error_kind; delete meeting.error; delete meeting.recovery_review
    }
    return Response.json(path.endsWith('/meetings/review') ? meeting : [])
  })
  try {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <MeetingNavigation.Provider value={{ room: vi.fn(), runtime: vi.fn() }}>
        <MeetingsPage project="project" selected="review" />
        <InvitedMeetings messages={[invitation]}><InvitedMeetingCard project="project" meetingId="review" /></InvitedMeetings>
      </MeetingNavigation.Provider>
    </PanelProvider>))
    await tick()
    const outcomes = node.querySelectorAll('[data-review-state="' + state + '"]')
    expect(outcomes).toHaveLength(2)
    for (const outcome of outcomes) {
      expect(outcome.textContent).toContain(expected)
      expect(outcome.textContent?.includes('自动回传成功')).toBe(kind !== 'failure')
    }
    if (kind === 'questions') expect(node.querySelector('.fc-room-unresolved')?.textContent).toContain('待核对版本')
    expect(node.textContent).not.toContain('已安排恢复')
    expect(node.textContent).not.toContain('待处理的阻塞通知不再等待本次会议')
    const control = (label: string) => [...node.querySelectorAll<HTMLButtonElement>('.fc-room-controls button')].find(item => item.textContent === label)!
    expect(control('继续讨论').disabled).toBe(state === 'queued')
    expect(control('总结会议').disabled).toBe(state === 'queued' || kind === 'failure')
    expect(control('结束讨论').disabled).toBe(false)
    expect(commands).toHaveLength(0)
    if (kind === 'failure' && state === 'decided') {
      await act(async () => control('继续讨论').click())
      await act(async () => document.dispatchEvent(new Event('visibilitychange')))
      await tick()
      expect(commands).toEqual([{ action: 'continue', expected_version: 3 }])
      expect(node.querySelector('.fc-invited-meeting-card')?.textContent).toContain('讨论中')
      expect(node.querySelector('[data-review-state]')).toBeNull()
    }
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals() }
})

it('refreshes a late title in the idle room, sidebar, invitation and records without a meeting revision', async () => {
  const node = document.createElement('div'), root = createRoot(node), at = '2026-12-27T07:08:12Z'
  const topic = '复核已批准的计划中为什么无法接收继承成果'
  const meeting: MeetingView = { id: 'room', project_id: 'project', conversation_id: 'chat', owner: 'local-owner',
    state: 'idle', version: 2, updated_at: at, title: topic, speaker: 'planner', both: false, summary: false,
    budget: 2, remaining: 0, attachment_ids: [], entries: [{ author: 'orchestrator', text: topic, at }] }
  const invitation = { key: 'invite', order: 1, at, author: '总控', text: topic, kind: 'reply', source: 'chat',
    invitedMeeting: { projectId: 'project', id: meeting.id, topic } }
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  vi.useFakeTimers()
  vi.stubGlobal('fetch', async (path: string) => {
    const { id, conversation_id, title, state, updated_at } = meeting
    if (path.endsWith('/projects/project/meetings')) return Response.json([{ id, conversation_id, title, state, updated_at }])
    return Response.json(path.endsWith('/meetings/room') ? meeting : [])
  })
  try {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <MeetingNavigation.Provider value={{ room: vi.fn(), runtime: vi.fn() }}>
        <MeetingsPage project="project" selected="room" />
        <InvitedMeetings messages={[invitation]}><InvitedMeetingCard project="project" meetingId="room" topic={topic} /></InvitedMeetings>
        <MeetingLinks project="project" conversation="chat" />
      </MeetingNavigation.Provider>
    </PanelProvider>))
    await act(async () => node.querySelector<HTMLButtonElement>('[aria-label="查看会议记录"]')!.click())
    const checkTitles = (title: string) => {
      expect(node.querySelector('.fc-room-heading .fc-chat-title')?.textContent).toBe(title)
      expect(node.querySelector('#fc-meeting-sidebar li button')?.textContent).toContain(title)
      expect(node.querySelector('.fc-invited-meeting-meta strong')?.textContent).toBe(title)
      expect(node.querySelector('.fc-room-records-item-title')?.textContent).toBe(title)
    }
    checkTitles(topic)
    meeting.title = '计划成果继承复核'
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    checkTitles(meeting.title)
    expect(node.querySelector('.fc-room-log')?.textContent).toContain(topic)
  } finally {
    await act(async () => root.unmount())
    hidden.mockRestore(); vi.useRealTimers(); vi.unstubAllGlobals()
  }
})

it('pins the linked candidate across polling and blocks approval of the old or replaced revision', async () => {
  const node = document.createElement('div'), root = createRoot(node), room = vi.fn(), runtime = vi.fn()
  const posts: unknown[] = []
  let version = 2
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const candidate = { id: 'candidate-' + version, title: '执行安排 v' + version,
      plan: { revision: version, goal: '实际目标 ' + version, hash: 'plan-' + version, steps: [] },
      envelope: { hash: 'scope-' + version, tools: ['native-read-only'], max_workers: 1, network_access: false } }
    if (init.method === 'POST') posts.push(JSON.parse(String(init.body)))
    const view = path.endsWith('/meetings/room') ? { id: 'room', state: 'ready', task_id: 'task', version, task_version: 8, candidate }
      : [{ id: 'room', state: 'ready', task_id: 'task', candidate_id: candidate.id, candidate_revision: version, updated_at: '2026-12-23' }]
    return new Response(JSON.stringify(view), { headers: { 'content-type': 'application/json' } })
  })
  try {
    document.body.append(node)
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <MeetingNavigation.Provider value={{ room, runtime }}><TaskMeetingNotice project="project" task="task" planAt="2026-12-22" running /></MeetingNavigation.Provider>
    </PanelProvider>))
    await tick()
    expect(node.textContent).toContain('正式执行计划 v2 待审批 · 当前任务仍按旧计划运行')
    await click('审阅正式计划')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('实际目标 2')
    version = 3
    await waitForMeeting(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain('执行范围已变化'))
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('plan-2')
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('plan-3')
    await click('确认计划并开始执行')
    expect(posts).toEqual([])
    await click('稍后处理')
    await click('审阅正式计划')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('实际目标 3')
    await click('返回讨论')
    expect(posts).toEqual([{ action: 'back', expected_version: 3 }])
    expect(room).toHaveBeenCalledWith('project', 'room')
    expect(runtime).not.toHaveBeenCalled()
  } finally { await act(async () => root.unmount()); node.remove(); vi.unstubAllGlobals() }
})

it('keeps an unchanged meeting revision reviewable when an unrelated ticket progresses', async () => {
  const node = document.createElement('div'), root = createRoot(node), posts: unknown[] = []
  let taskVersion = 8
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const candidate = { id: 'candidate', title: '审阅分支修订', task_version: 8,
      plan: { revision: 2, hash: 'v2', steps: [], changes: { base_hash: 'v1' } },
      envelope: { hash: 'env', tools: ['native-read-only'], max_workers: 1, network_access: false } }
    if (init.method === 'POST') posts.push(JSON.parse(String(init.body)))
    const view = path.endsWith('/meetings/room') ? { id: 'room', state: 'ready', task_id: 'task', version: 4, task_version: taskVersion, candidate }
      : [{ id: 'room', state: 'ready', task_id: 'task', candidate_id: candidate.id, candidate_revision: 2, updated_at: '2026-12-23' }]
    return new Response(JSON.stringify(view), { headers: { 'content-type': 'application/json' } })
  })
  try {
    document.body.append(node)
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <TaskMeetingNotice project="project" task="task" planAt="2026-12-22" running />
    </PanelProvider>))
    await tick()
    await click('审阅正式计划')
    taskVersion = 9
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    await tick()
    await click('确认计划并开始执行')
    expect(posts).toEqual([{ action: 'confirm', expected_version: 4, task_version: 8, candidate_id: 'candidate',
      target_hash: 'v2', execution_hash: 'env' }])
  } finally { await act(async () => root.unmount()); node.remove(); vi.unstubAllGlobals() }
})

it('opens a meeting from the project composer and navigates from review to the linked runtime', async () => {
  const calls: string[] = [], posts: { action?: string; [key: string]: unknown }[] = []
  const host = clusterHost({ run: async (role, input) => {
    const { purpose } = JSON.parse(input)
    calls.push(role + ':' + purpose)
    return { thread_id: role, turn_id: crypto.randomUUID(), output: purpose === 'meeting'
      ? { text: '观点来自' + role, next: 'ready', draft: role === 'planner' ? '分步实现并核验' : '分步实现' }
      : { title: '执行安排', goal: '提交数据核查报告', constraints: ['不得修改原始数据'], deliverables: ['核查报告'], approach: '核对每个样例',
        execution: { runtime: 'agent_profiles', working_directory: resolve('tests'), tools: ['native-read-only'], network_access: false, max_workers: 1, external_data: '仅样例' },
        steps: [{ id: 'one', role: 'analyst', agent_id: 'analyst', title: '核查数据', acceptance: '保存证据', depends_on: [], references: [], reuse_artifact_ids: [], input_files: [], output_files: [], write_paths: [] }] } }
  } })
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get('fixture-project')!, working_directory: resolve('tests') })
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  Object.defineProperty(document, 'hidden', { value: false, configurable: true })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    if (init.method === 'POST') posts.push(JSON.parse(String(init.body)))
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
    expect(container.textContent).toContain('已发言 2/10 · 草稿可定稿')
    expect(host.store.cluster.groups.list()).toHaveLength(0)
    await click('查看草稿')
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('确认计划并开始执行')
    await click('关闭')
    const meeting = host.orchestrator.meetings.list('fixture-project', 'local-owner')[0]!
    expect(host.orchestrator.meetings.get(meeting.id, 'local-owner').draft_author).toBe('planner')
    expect(container.querySelector('.fc-room-controls select')).toBeNull()
    await click('生成正式计划')
    await waitForMeeting(() => expect(container.textContent).toContain('审阅正式计划'))
    await click('审阅正式计划')
    const candidate = host.orchestrator.meetings.get(meeting.id, 'local-owner').candidate!
    expect(candidate.plan.generated_by?.role).toBe('orchestrator')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('不得修改原始数据')
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(candidate.envelope.hash)
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('分步实现并核验')
    await click('稍后处理')
    expect(host.store.cluster.groups.list()).toHaveLength(0)
    expect(calls).toEqual(['orchestrator:meeting', 'planner:meeting', 'orchestrator:meeting_plan'])
    await click('审阅正式计划')
    await click('确认计划并开始执行')
    await tick()
    expect(posts.filter(row => row.action === 'confirm')).toEqual([expect.objectContaining({
      candidate_id: candidate.id, target_hash: candidate.plan.hash, execution_hash: candidate.envelope.hash })])
    expect(calls).toEqual(['orchestrator:meeting', 'planner:meeting', 'orchestrator:meeting_plan'])
    const group = host.store.cluster.groups.list()[0]!
    expect(group.ticket_ids).toHaveLength(1)
    expect(host.store.cluster.approvals.list(group.id).map(a => a.stage)).toEqual(['plan', 'execution'])
    expect(host.store.cluster.grants.get(group.grant_id!)?.envelope_hash).toBe(candidate.envelope.hash)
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
    expect(container.textContent).toContain('已授权 · 已创建 1 个工单 · 暂无执行尝试')
    await click('查看执行')
    expect(container.querySelector('[aria-current="page"][aria-label="测试项目 · 运行时"]')).toBeTruthy()
    await click('重新讨论')
    expect(container.querySelector('.fc-room-heading .fc-chat-title')?.textContent).toBe('重新讨论当前任务')
    expect(host.store.cluster.groups.list()).toHaveLength(1)
    await click('测试项目 · 运行时')
    const taskField = container.querySelector<HTMLTextAreaElement>('[aria-label="给总控的消息"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(taskField, '@规划 补充核查步骤')
      taskField.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => taskField.form!.requestSubmit())
    await waitForMeeting(() => expect(container.querySelector('.fc-room-log')?.textContent).toContain('观点来自planner'))
    expect(posts.at(-1)).toMatchObject({ project_id: 'fixture-project', network_access: false, conversation_id: group.id })
    expect(host.store.cluster.groups.list()).toHaveLength(1)
    expect(host.store.cluster.groups.get(group.id)?.grant_id).toBe(group.grant_id)
    expect(host.store.cluster.groups.get(group.id)?.ticket_ids).toEqual(group.ticket_ids)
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
      if (turn > 4) return { thread_id: role, turn_id: crypto.randomUUID(), output: { text: '回应第 ' + turn + ' 轮。', next: 'done', draft: '' } }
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
    expect(container.textContent).toContain('已发言 1/10')
    expect(container.querySelector('.fc-composer-context .fc-composer-context-end .fc-composer-send')).toBeTruthy()
    expect(calls).toEqual(['orchestrator'])
    expect(container.textContent).not.toContain('正在发言')
    expect(container.textContent).not.toContain('生成正式计划')
    expect(container.textContent).not.toContain('审阅正式计划')

    // 2. Agent asks user -> waiting ("等待回复")
    await sendRoom('帮我制定部署计划')
    await waitBadge('等待回复')
    expect(calls).toEqual(['orchestrator', 'orchestrator'])
    expect(container.textContent).toContain('正在等待你的回复或决定')

    // 3. A draft may be finalized, never executed directly.
    await sendRoom('部署在 Windows 本机')
    await waitBadge('可定稿')
    expect(calls).toEqual(['orchestrator', 'orchestrator', 'orchestrator'])

    // 4. @规划 revises to v2 -> draft history viewable in modal
    await sendRoom('@规划 补充回滚步骤')
    await waitForMeeting(() => {
      expect(container.querySelectorAll('.fc-room-entry')).toHaveLength(8)
      expect(container.querySelector('.fc-room-heading .fc-room-state')?.textContent).toBe('可定稿')
    })
    expect(calls).toEqual(['orchestrator', 'orchestrator', 'orchestrator', 'planner'])
    await click('查看草稿')
    expect(document.body.textContent).not.toContain('确认计划并开始执行')
    expect(document.body.textContent).toContain('历史草稿版本（共 2 版）')
    expect(document.body.textContent).toContain('方案 v2')
    await click('关闭')
    expect(container.querySelector('.fc-room-controls select')).toBeNull()
    const count = calls.length
    await click('总结会议')
    await waitForMeeting(() => expect(container.textContent).toContain('回应第 ' + (count + 1) + ' 轮。'))
    expect(calls.slice(count)).toEqual(['orchestrator'])
    expect(host.store.cluster.groups.list()).toHaveLength(0)
    await sendRoom('@规划 接着分析技术细节')
    await waitForMeeting(() => expect(calls.at(-1)).toBe('planner'))
    await click('另起议题')
    await sendRoom('查看另一个部署环境')
    await waitForMeeting(() => expect(calls.at(-1)).toBe('orchestrator'))
  } finally {
    await act(async () => root.unmount()); container.remove()
    await host.orchestrator.closeAndDrain(); host.close(); vi.unstubAllGlobals()
  }
})

it.each(['approve', 'reject'])('shows the AGY file and range on a single-read approval card (%s)', async decision => {
  const container = document.createElement('div'), root = createRoot(container)
  document.body.append(container)
  const meeting = { id: 'read-room', owner: 'local-owner', project_id: 'project', speaker: 'planner', version: 7,
    state: 'discussing', entries: [], budget: 6, remaining: 5, attachment_ids: [], check: { kind: 'read', state: 'pending',
      path: 'src/setup.ps1', range: '第 4 至 8 行', id: crypto.randomUUID(), description: '仅允许本次读取。' } }
  const submitted: unknown[] = []
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    if (!path.endsWith('/meetings/read-room')) return Response.json([])
    if (init.method === 'POST') submitted.push(JSON.parse(String(init.body)))
    return Response.json(meeting)
  })
  try {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <MeetingNavigation.Provider value={{ room: vi.fn(), runtime: vi.fn() }}>
        <MeetingsPage project="project" selected="read-room" />
      </MeetingNavigation.Provider>
    </PanelProvider>))
    await waitForMeeting(() => expect(container.querySelector('[aria-label="单次文件读取"]')).not.toBeNull())
    const card = container.querySelector('.fc-room-check')!
    expect(card.querySelector('pre')?.textContent).toBe('src/setup.ps1')
    expect(card.textContent).toContain('第 4 至 8 行')
    expect(card.textContent).toContain('仅允许本次读取。')
    expect(card.textContent).not.toMatch(/测试|命令可联网|临时目录可写/)
    await click(decision === 'approve' ? '批准本次读取' : '拒绝读取')
    expect(submitted).toEqual([{ action: 'decide_read', expected_version: 7, request_id: meeting.check.id, decision }])
  } finally {
    await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals()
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
    expect(container.querySelector('.fc-room-empty')?.textContent).not.toMatch(/调查能力|项目探查|沙箱测试/)
    expect(container.querySelector('[aria-label="查看成员用量：总控"]')?.closest('li')?.textContent).toContain('调查能力预览')
    expect(plannerBtnNew.closest('li')?.textContent).toContain('待确认')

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
      expect(container.querySelector('.fc-room-heading .fc-room-state')?.textContent).toBe('可定稿')
    })

    const plannerBtn = container.querySelector<HTMLButtonElement>('[aria-label="查看成员用量：规划"]')!
    expect(plannerBtn.textContent).toContain('已提交草稿')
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
      expect(container.querySelector('.fc-room-log')?.textContent).toContain('引导已接收')
    })

    // A new topic can be queued during an active turn, but not sent into that turn.
    await click('另起议题')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(activeField, '@规划 单独核查格式')
      activeField.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('发送会议消息')
    await waitForMeeting(() => {
      expect(container.querySelector('.fc-message-queue')?.textContent).toContain('新议题 · 目标：规划')
      expect(container.querySelector<HTMLButtonElement>('.fc-queued-message-actions button')!.disabled).toBe(true)
    })
    await click('撤回排队消息')
    await waitForMeeting(() => expect(container.querySelector('.fc-message-queue')).toBeNull())

    release()
    await waitForMeeting(() => {
      expect(container.querySelector('.fc-room-heading .fc-room-state')?.textContent).toBe('可定稿')
      expect(container.querySelector('.fc-room-log')?.textContent).toContain('中间答复')
      expect(container.querySelector('.fc-room-log .is-intermediate .fc-message-body.dt-md')?.textContent).toContain('收到插话，马上把兼容性要求纳入方案。')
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
