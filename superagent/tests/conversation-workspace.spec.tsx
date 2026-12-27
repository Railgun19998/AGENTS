// @vitest-environment jsdom
/** Recent records, project navigation and plan promotion all use the existing group-chat view. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createCanvas } from '@napi-rs/canvas'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProjectWorkbench } from '../src/client/project-workbench.tsx'
import { resolve } from 'node:path'
import { WorkspacePage } from '../src/client/workspace.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { GuidanceInbox, guidanceAccepted } from '../src/executor/adapters/guidance-inbox.ts'
import { AgentsPage } from '../src/client/agents.tsx'
import type { Conversation } from '../src/cluster/conversations.ts'
import { saveConversationMessage } from '../src/cluster/conversation-store.ts'
vi.mock('../src/cluster/runtime-models.ts', () => ({ runtimeModels: vi.fn(async () => ({ models: [{ id: 'fixture', label: 'Fixture' }], default_model: 'fixture' })) }))
vi.mock('../src/cluster/runtime-usage.ts', () => ({ runtimeUsage: vi.fn().mockRejectedValue(new Error('fixture')) }))
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement
const posts: string[] = []
const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.getAttribute('aria-label') === name || item.textContent?.trim() === name)!
async function click(name: string) {
  const element = button(name) ?? [...document.querySelectorAll('summary')].find(item => item.getAttribute('aria-label') === name)
  expect(element).toBeTruthy(); await act(async () => element!.click()); await flush()
}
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
  host = clusterHost({ run: async (_role, input, _schema, _signal, _configuration, native) => {
    const request = JSON.parse(input)
    if (request.purpose === 'meeting') return { thread_id: _role, turn_id: crypto.randomUUID(),
      output: { text: '核对前面的讨论', next: 'ready', draft: '验证 0 与 null 的区别' } }
    if (request.purpose === 'meeting_plan') return { thread_id: _role, turn_id: crypto.randomUUID(),
      output: { title: '验证计划', goal: '核对数据缺失标记', constraints: ['保留原始值'], approach: '比对样例', deliverables: ['核对结论'],
        execution: { runtime: 'agent_profiles', working_directory: resolve('tests'), tools: ['native-read-only'], network_access: false, max_workers: 1, external_data: '不得外传' },
        steps: [{ id: 'one', agent_id: 'analyst', role: 'analyst', title: '核查数据', acceptance: '保留原始值', depends_on: [], input_files: [], output_files: [], write_paths: [], references: [], reuse_artifact_ids: [] }] } }
    return { thread_id: 'fixture', turn_id: 'fixture', output: request.mode === 'plan'
      ? { title: '验证计划', steps: [{ id: 'one', agent_id: 'analyst', role: 'analyst', title: '核查数据', acceptance: '保留原始值', depends_on: [] }] }
      : { title: request.goal === '独立话题' ? '独立话题' : '数据讨论', reply: native?.resumed_thread || request.conversation?.length ? '继续：0 是实测值。' : '### 数据说明\n\n0 是实测值，null 是未测试。' } }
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
it.each(['request_team', 'invite_planner'])('binds the latest offline %s request when a project is selected', async action => {
  host.close()
  const calls: string[] = []
  host = clusterHost({ run: async (role, input) => {
    const request = JSON.parse(input)
    calls.push(role)
    return { thread_id: role, turn_id: crypto.randomUUID(), output: request.purpose === 'meeting'
      ? { text: '讨论完成', next: 'done', draft: '' }
      : request.mode === 'plan' ? { title: '成本分析', steps: [{ id: 'one', role: 'analyst', title: '分析成本', acceptance: '列出单价', depends_on: [] }] }
      : { response: action === 'request_team' ? { action, reason: '需要拆分步骤' } : { action, topic: '两种方案比较' } } }
  } })
  const owner = 'local-owner', project = 'fixture-project'
  const page = await host.request('POST', 'conversations', { text: '分析采购成本', mode: 'chat', network_access: false }, { 'idempotency-key': action })
  const id = page.body.conversation.id
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, owner).messages.at(-1)?.state).toBe('replied'))
  expect(host.orchestrator.meetings.list(project, owner)).toEqual([])
  expect(host.store.cluster.groups.list()).toEqual([])
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage conversationId={id} onSelect={() => {}} /></PanelProvider>))
  await flush()
  const start = action === 'request_team' ? '在所选项目发起协作' : '在所选项目发起讨论'
  expect(button(start).disabled).toBe(true)
  await click('所属项目')
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-project-menu-list button')!.click())
  await click(start)
  if (action === 'request_team') {
    await vi.waitFor(() => expect(host.store.cluster.groups.list()[0]?.stage).toBe('awaiting_plan_approval'))
    await refresh()
    expect([...container.querySelectorAll('.fc-chat-log .is-user .fc-message-body')].map(row => row.textContent)).toEqual(['分析采购成本'])
    const [task] = host.store.cluster.groups.list()
    expect(task).toMatchObject({ project_id: project, goal: '分析采购成本', network_access: false })
    expect(task?.grant_id).toBeUndefined()
    expect(host.orchestrator.meetings.list(project, owner)).toEqual([])
    expect(calls).toEqual(['orchestrator', 'orchestrator'])
  } else {
    await vi.waitFor(() => expect(host.orchestrator.meetings.list(project, owner)[0]?.state).toBe('idle'))
    const meeting = host.orchestrator.meetings.get(host.orchestrator.meetings.list(project, owner)[0]!.id, owner)
    expect(meeting).toMatchObject({ initiated_by: 'orchestrator', network_access: false, conversation_id: id })
    expect(meeting.entries[0]).toMatchObject({ author: 'orchestrator', text: '两种方案比较' })
    expect(host.store.cluster.groups.list()).toEqual([])
    expect(calls).toEqual(['orchestrator', 'planner'])
  }
})
it('shows the original request once and replaces live planning progress with the approval after a chat promotion', async () => {
  host.close()
  let finish!: () => void
  host = clusterHost({ run: async (role, input) => {
    const planning = JSON.parse(input).mode === 'plan'
    if (planning) await new Promise<void>(resolve => { finish = resolve })
    return { thread_id: role, turn_id: crypto.randomUUID(), output: planning
      ? { title: '成本分析', steps: [{ id: 'one', role: 'analyst', title: '分析成本', acceptance: '列出单价', depends_on: [] }] }
      : { response: { action: 'request_team', reason: '内部拆分建议' } } }
  } })
  const file = await host.store.cluster.attachments.save({ name: '报价.png', data: createCanvas(10, 10).toBuffer('image/png').toString('base64') }, 'local-owner')
  const text = '分析采购成本，请先生成主计划\n' + '附注'.repeat(6000)
  const page = await host.request('POST', 'conversations', { text, mode: 'chat', project_id: 'fixture-project', attachment_ids: [file.id] }, { 'idempotency-key': 'auto-team' })
  const id = page.body.conversation.id
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage conversationId={id} onSelect={() => {}} /></PanelProvider>))
  await flush()
  const bodies = () => [...container.querySelectorAll('.fc-chat-log .fc-message-body')].map(row => row.textContent)
  expect(bodies()).toHaveLength(1)
  expect(bodies()).toEqual([text])
  expect(container.querySelectorAll('.fc-chat-log .is-user img[alt="报价.png"]')).toHaveLength(1)
  expect(container.querySelectorAll('.fc-task-progress')).toHaveLength(1)
  expect(container.querySelector('.fc-task-progress')?.textContent).toBe('正在生成主计划')
  expect(container.querySelector('[aria-label="群聊待确认请求"]')).toBeNull()
  finish()
  await vi.waitFor(() => expect(host.store.cluster.groups.list()[0]?.stage).toBe('awaiting_plan_approval'))
  await refresh()
  expect(container.textContent).not.toContain('正在生成主计划')
  expect(bodies()).toEqual([text, '已保存工作计划，点击查看详情。'])
  expect(container.querySelectorAll('.fc-chat-log .is-user img[alt="报价.png"]')).toHaveLength(1)
  expect(document.querySelector('[aria-label="群聊待确认请求"]')).not.toBeNull()
  expect(posts).toEqual([])
})
it('clears optimistic queue status on failed and successful replies without resending', async () => {
  host.close()
  const run = vi.fn().mockRejectedValueOnce(new Error('AGY 未加载指定的 Agent，已停止调用，本轮内容尚未发送。'))
    .mockResolvedValueOnce({ thread_id: 'fresh', turn_id: 'next', output: { title: '测试', reply: '第二轮已处理' } })
  host = clusterHost({ run })
  await render(); await type('第一次'); await click('发送指令')
  await vi.waitFor(async () => { await refresh(); expect(document.body.textContent).toContain('AGY 未加载指定的 Agent') })
  expect(document.body.textContent).not.toContain('排队中')
  expect(run).toHaveBeenCalledTimes(1)
  await type('第二次'); await click('发送指令')
  await vi.waitFor(async () => { await refresh(); expect(document.body.textContent).toContain('第二轮已处理') })
  expect(document.body.textContent).not.toContain('排队中')
  expect(run).toHaveBeenCalledTimes(2)
})
it('shows each linked-chat source message once, retaining distinct identical texts and QQ delivery status', async () => {
  host.close()
  host = clusterHost({ run: async () => ({ thread_id: 'linked-chat', turn_id: crypto.randomUUID(), output: { title: '旧聊天', reply: '相同答复' } }) })
  const created = await host.request('POST', 'task-groups', { goal: '旧聊天' }, { 'idempotency-key': 'legacy' }), id = created.body.task.id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('replied'))
  for (let i = 0; i < 2; i++) {
    host.orchestrator.conversations.send(id, { text: '相同提问' }, { actor: 'local-owner', idempotency_key: 'linked-' + i })
    await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages.at(-1)?.state).toBe('replied'))
    const message = host.orchestrator.conversations.page(id, 'local-owner').messages.at(-1)!
    saveConversationMessage(host.store, { ...message, qq: { inbound_id: 'qq-' + i, delivery: 'sent' } })
  }
  const memoryCount = host.store.memory.entries.list(id, '').length
  await render(); await click('打开对话：旧聊天')
  await vi.waitFor(async () => { await refresh(); expect(document.querySelectorAll('.fc-qq-source')).toHaveLength(2) })
  const rows = [...document.querySelectorAll('.fc-chat-log > li')]
  expect(rows.filter(row => row.querySelector('.fc-message-body')?.textContent === '相同提问')).toHaveLength(2)
  expect(rows.filter(row => row.querySelector('.fc-message-body')?.textContent?.trim() === '相同答复')).toHaveLength(3)
  expect(rows.filter(row => row.textContent?.includes('QQ 已发送'))).toHaveLength(2)
  expect(host.store.memory.entries.list(id, '')).toHaveLength(memoryCount)
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages).toHaveLength(2)
})
it('shows ordinary-chat queued guidance above the composer and updates its delivery receipt', async () => {
  host.close()
  const inbox = new GuidanceInbox()
  let finish!: () => void
  host = clusterHost({ supportsSteering: true, run: async (_role, _text, _schema, signal, _config, _native, observe) => {
    observe?.({ thread_id: 'original-chat', turn_id: 'original-turn', delivery: 'next_step', steer: async text => inbox.enqueue(text) })
    await new Promise<void>(resolve => { finish = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    return { thread_id: 'original-chat', turn_id: 'original-turn', output: { title: '引导对话', reply: '已结合补充要求。' } }
  } })
  await render(); await type('原问题'); await click('发送指令')
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const mode = document.querySelector<HTMLButtonElement>('[aria-label="跟进消息处理方式"]')!
  expect(mode.textContent).toBe('引导')
  expect(mode.title).toBe('自动引导')
  await act(async () => { mode.click() })
  const menu = document.querySelector('[role="menu"][aria-label="选择跟进方式"]')!
  expect(menu.querySelector('[aria-checked="true"]')?.textContent).toBe('自动引导')
  await act(async () => { menu.querySelector<HTMLButtonElement>('[aria-checked="true"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
  expect(document.activeElement?.textContent).toBe('排队')
  await act(async () => { (document.activeElement as HTMLButtonElement).click() })
  expect(mode.textContent).toBe('排队'); expect(document.activeElement).toBe(mode)
  expect(document.querySelector('[role="menu"][aria-label="选择跟进方式"]')).toBeNull()
  await act(async () => { mode.click() })
  await act(async () => { mode.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  expect(mode.getAttribute('aria-expanded')).toBe('false'); expect(mode.textContent).toBe('排队')
  await type('补充要求'); await click('发送指令'); await refresh()
  const queue = document.querySelector('[aria-label="待发送消息"]')!
  expect(queue.textContent).toContain('补充要求')
  expect(queue.compareDocumentPosition(document.querySelector('[aria-label="群聊消息"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(button('转为引导').disabled).toBe(false)
  await click('转为引导'); await refresh()
  expect(document.body.textContent).toContain('排队中')
  await act(async () => { for (const input of inbox.take()) input.confirm(guidanceAccepted) }); await refresh()
  expect(document.body.textContent).toContain('引导已接收')
  expect(posts.filter(path => path.endsWith('/steer'))).toHaveLength(1)
  expect(host.store.cluster.groups.list()).toEqual([])
  finish(); await flush()
})
it.each(['提交答复', '取消回答'])('defers and reopens an ordinary chat question dialog, then resumes the same turn with %s', async action => {
  host.close()
  let received: unknown
  host = clusterHost({ run: async (_role, _input, _schema, _signal, _configuration, native) => {
    received = await native!.request('item/tool/requestUserInput', { questions: [
      { id: 'days', question: '实验龄期', options: [{ label: '3 天' }, { label: '7 天' }] },
      { id: 'format', question: '格式', multi_select: true, limits: { type: 'array', min: 2 }, options: [{ label: 'PDF' }, { label: '图片' }] },
      { id: 'note', question: '补充说明' },
    ] })
    return { thread_id: 'same-chat', turn_id: 'one', output: { response: { title: '普通提问', reply: '已结束本次提问。' } } }
  } })
  await render(); await type('核对报告格式'); await click('发送指令')
  await vi.waitFor(async () => { await refresh(); expect(button('提交答复')).toBeTruthy() })
  const inbox = document.querySelector('.fc-chat-tool-inbox')!
  const dialog = () => document.querySelector('.fc-question-dialog[role="dialog"]')
  const responses = () => posts.filter(path => path.includes('/tool-requests/') && path.endsWith('/respond'))
  expect(inbox.querySelector('input')).toBeNull()
  expect(inbox.textContent).not.toContain('允许本次')
  expect(dialog()?.getAttribute('aria-label')).toBe('总控需要补充信息')
  expect(dialog()?.getAttribute('aria-modal')).toBe('true')
  expect(dialog()?.textContent).not.toContain('允许本次')
  expect(button('提交答复').disabled).toBe(true)
  await act(async () => dialog()!.querySelector<HTMLInputElement>('input[type="radio"][value="7 天"]')!.click())
  const later = [...dialog()!.querySelectorAll('button')].find(item => item.textContent?.trim() === '稍后处理')!
  await act(async () => later.click())
  expect(dialog()).toBeNull()
  await refresh()
  expect(dialog()).toBeNull()
  expect(responses()).toHaveLength(0)
  expect(document.querySelector('.fc-chat-tool-inbox')?.contains(button('查看问题'))).toBe(true)
  await click('查看问题')
  expect(dialog()!.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.value).toBe('7 天')
  await act(async () => dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"][value="PDF"]')!.click())
  expect(dialog()!.textContent).toContain('请至少选择 2 项')
  await act(async () => dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"][value="图片"]')!.click())
  expect(dialog()!.textContent).not.toContain('请至少选择 2 项')
  await refresh()
  expect(dialog()!.querySelectorAll('input:checked')).toHaveLength(3)
  const field = dialog()!.querySelector<HTMLInputElement>('input[aria-label="补充说明"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '保留原值')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const originalFetch = globalThis.fetch
  let offline = true
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (offline && path.includes('/conversations/') && init?.method === 'GET') throw new TypeError('offline')
    if (path.endsWith('/respond')) offline = true
    return originalFetch(path, init)
  })
  await refresh()
  expect(dialog()?.textContent).toContain('刷新失败')
  expect(button('提交答复').disabled).toBe(true)
  expect(button('取消回答').disabled).toBe(true)
  offline = false
  await refresh()
  expect(button('提交答复').disabled).toBe(false)
  await click(action)
  await refresh()
  expect(dialog()).toBeNull()
  expect(document.querySelector('.fc-chat-tool-inbox')).toBeNull()
  offline = false
  await vi.waitFor(async () => { await refresh(); expect(document.body.textContent).toContain('已结束本次提问。') })
  expect(received).toEqual({ answers: action === '取消回答' ? {} : { days: ['7 天'], format: ['PDF', '图片'], note: ['保留原值'] } })
  expect(dialog()).toBeNull()
  expect(document.querySelector('.fc-chat-tool-inbox')).toBeNull()
  expect(host.store.cluster.groups.list()).toEqual([])
  expect(responses()).toHaveLength(1)
})

it('shows native chat approvals inline and resumes the same reply after one approval', async () => {
  host.close()
  host = clusterHost({ run: async (_role, _input, _schema, _signal, _configuration, native) => {
    native!.event('tool.call', { tool: 'Bash' })
    await native!.request('item/commandExecution/requestApproval', { tool: 'Bash', command: 'synthetic command' })
    return { thread_id: 'same-chat', turn_id: 'one', output: { response: { title: '工具对话', reply: '本次工具已完成。' } } }
  } })
  await render(); await type('执行合成命令'); await click('发送指令')
  await vi.waitFor(async () => { await refresh(); expect(document.body.textContent).toContain('工具需要批准') })
  expect(document.querySelector('.fc-conversation-heading .fc-attachment-trigger')).toBeNull()
  expect(document.querySelector('.fc-chat-tool-inbox')?.textContent).not.toContain('工具记录')
  await click('概览面板')
  const filesTab = () => [...document.querySelectorAll<HTMLButtonElement>('.fc-drawer-tabs [role="tab"]')].find(item => item.textContent?.startsWith('成果'))!
  await vi.waitFor(() => expect(filesTab().textContent).toBe('成果 (1)'))
  await act(async () => filesTab().click()); await flush()
  const records = document.querySelector<HTMLDetailsElement>('.fc-context-drawer details')!
  expect(records.querySelector('summary')?.textContent).toBe('工具记录（1）')
  expect(records.open).toBe(false)
  expect(records.querySelector('li')?.textContent).toBe('Bash')
  await act(async () => records.querySelector('summary')!.click())
  expect(records.open).toBe(true)
  await click('允许本次')
  await vi.waitFor(async () => { await refresh(); expect(document.body.textContent).toContain('本次工具已完成。') })
  expect(document.body.textContent).not.toContain('工具需要批准')
  expect(document.querySelector('.fc-chat-tool-inbox')).toBeNull()
  expect(filesTab().textContent).toBe('成果 (1)')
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
it('confirms deletion in recent chats without switching the open chat when removing a different row', async () => {
  const create = (title: string) => host.orchestrator.conversations.create({ title },
    { actor: 'local-owner', idempotency_key: crypto.randomUUID() }).conversation.id
  const a = create('甲'), b = create('乙'), c = create('丙')
  await render(); await click('打开对话：甲')
  await click('删除对话：乙')
  expect(document.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe('删除普通对话')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('“乙”')
  await click('取消')
  expect(host.orchestrator.conversations.get(b, 'local-owner')).toBeTruthy()
  await click('删除对话：乙'); await click('确认删除')
  expect(button('打开对话：乙')).toBeUndefined()
  expect(button('打开对话：甲').getAttribute('aria-current')).toBe('page')
  await click('删除对话：甲'); await click('确认删除')
  expect(button('打开对话：丙').getAttribute('aria-current')).toBe('page')
  expect((await host.request('GET', 'conversations/' + a)).status).toBe(404)
  await click('删除对话：丙'); await click('确认删除')
  expect((await host.request('GET', 'conversations/' + c)).status).toBe(404)
  expect(document.querySelector('.fc-command-hero')).toBeTruthy()
  expect(document.querySelector('.fc-nav-empty')).toBeTruthy()
})
it('keeps the version shown in the confirmation dialog even after a background refresh', async () => {
  const create = host.orchestrator.conversations.create({ title: '更新测试' }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  const id = create.conversation.id
  await render(); await click('删除对话：更新测试')
  saveConversationMessage(host.store, { id: 'new', seq: 1, conversation_id: id, state: 'replied', text: '新内容',
    attachment_ids: [], created_at: new Date().toISOString(), reply: '已收到' })
  await refresh(); await click('确认删除')
  expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain('对话已更新')
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages).toHaveLength(1)
  await click('取消'); await click('删除对话：更新测试'); await click('确认删除')
  expect(button('打开对话：更新测试')).toBeUndefined()
})
it('also supports deleting a standalone chat from the embedded workspace', async () => {
  host.orchestrator.conversations.create({ title: '独立工作区' }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage /></PanelProvider>))
  await flush(); await click('独立工作区'); await click('删除对话：独立工作区'); await click('确认删除')
  expect(document.querySelector('.fc-command-hero')).toBeTruthy()
  expect(host.orchestrator.conversations.list('local-owner')).toEqual([])
})
it('confirms project chat deletion, switches the active chat and opens a draft after the last deletion', async () => {
  for (const title of ['第一条', '第二条']) host.orchestrator.conversations.create({ project_id: 'fixture-project', title },
    { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  await render(); await click('测试项目工作空间'); await click('第一条总控对话')
  await click('删除对话：第一条')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('项目记忆')
  await click('取消')
  expect(host.orchestrator.conversations.list('local-owner')).toHaveLength(2)
  await click('删除对话：第一条'); await click('确认删除')
  expect(button('第二条总控对话').getAttribute('aria-pressed')).toBe('true')
  expect(button('第一条总控对话')).toBeUndefined()
  await click('删除对话：第二条'); await click('确认删除')
  expect(document.querySelector('.fc-command-hero')).toBeTruthy()
  expect(host.orchestrator.conversations.list('local-owner')).toEqual([])
})

it('restores an ordinary project chat from the project entry after leaving and remounting', async () => {
  await render(); await click('测试项目工作空间')
  await type('项目中保留 0 与 null 的区别'); await click('发送指令')
  await vi.waitFor(() => expect(document.querySelector('.fc-chat-log h3')?.textContent).toBe('数据说明'))
  const original = host.orchestrator.conversations.list('local-owner')[0]!
  expect(original.project_id).toBe('fixture-project'); expect(original.task_id).toBeUndefined()
  await click('新聊天'); await click('测试项目工作空间')
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('项目中保留 0 与 null 的区别')
  expect(document.querySelector('.fc-command-hero')).toBeNull()
  expect(button('展开项目对话').textContent).toContain('历史对话')
  await act(async () => root.render(<div />)); await render(); await click('测试项目工作空间')
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('项目中保留 0 与 null 的区别')
  await type('请继续'); await click('发送指令')
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(original.id, 'local-owner').messages).toHaveLength(2))
  await vi.waitFor(() => expect(document.querySelector('.fc-chat-log')?.textContent).toContain('继续：0 是实测值。'))
  expect(host.store.cluster.groups.list()).toEqual([])
  expect(host.orchestrator.conversations.list('local-owner')).toHaveLength(1)
})
it('opens the visible project history and continues an older ordinary chat without mixing other projects', async () => {
  host.store.cluster.projects.add({ id: 'other-project', name: '第二项目', owner: 'local-owner', created_at: new Date().toISOString() })
  const chats: Conversation[] = []
  for (const [text, project_id] of [['项目旧话题', 'fixture-project'], ['项目新话题', 'fixture-project'], ['别的项目', 'other-project'], ['项目外聊天', undefined]] as const) {
    const result = await host.request('POST', 'conversations', { text, project_id }, { 'idempotency-key': crypto.randomUUID() })
    const id = result.body.conversation.id as string
    await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('replied'))
    const saved = host.store.get<Conversation>('master-chat:' + id)!
    saved.title = text; saved.updated_at = new Date(Date.now() + chats.length * 1000).toISOString()
    host.store.set('master-chat:' + id, saved); chats.push(saved)
  }
  await render(); await click('测试项目工作空间')
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('项目新话题')
  expect(button('展开项目对话').getAttribute('aria-expanded')).toBe('false')
  await click('展开项目对话')
  expect(button('收起项目对话').getAttribute('aria-expanded')).toBe('true')
  const directory = document.querySelector<HTMLElement>('.fc-chat-sidebar')!
  expect(directory.hidden).toBe(false)
  expect(directory.textContent).toContain('项目旧话题'); expect(directory.textContent).toContain('项目新话题')
  expect(directory.textContent).not.toContain('别的项目'); expect(directory.textContent).not.toContain('项目外聊天')
  await click('项目旧话题总控对话')
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('项目旧话题')
  expect(directory.hidden).toBe(false)
  await type('接着旧话题聊'); await click('发送指令')
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(chats[0]!.id, 'local-owner').messages).toHaveLength(2))
  expect(host.orchestrator.conversations.page(chats[1]!.id, 'local-owner').messages).toHaveLength(1)
  expect(host.store.cluster.groups.list()).toEqual([])
})
it('opens the newly created chat with its history controls even when the shared list is stale', async () => {
  projectChats()
  await render(); await click('测试项目 · 任务中心'); await click('新任务')
  expect(document.querySelector('.fc-command-hero')).toBeTruthy()
  expect(button('历史对话')).toBeUndefined()
  const original = globalThis.fetch
  let release!: () => Promise<void>
  vi.stubGlobal('fetch', (path: string, init?: RequestInit) => path === '/orchestrator/api/conversations' && init?.method === 'GET'
    ? new Promise<Response>(resolve => { release = async () => resolve(await original(path, init)) }) : original(path, init))
  await type('从新任务入口开始普通聊天'); await click('发送指令')
  await vi.waitFor(() => expect(document.querySelector('.fc-chat-log h3')?.textContent).toBe('数据说明'))
  expect(button('展开项目对话')).toBeTruthy()
  const chat = host.orchestrator.conversations.list('local-owner').find(item => item.next_seq === 1)!
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('从新任务入口开始普通聊天')
  await act(async () => release()); await flush()
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('从新任务入口开始普通聊天')
  expect(chat.task_id).toBeUndefined(); expect(host.store.cluster.groups.list()).toEqual([])
})
it('keeps project chats out of navigation, reopens them in project Runtime and enables plans in the same group view', async () => {
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get('fixture-project')!, working_directory: resolve('tests') })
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
  await click('展开项目对话')
  expect(document.querySelectorAll('.fc-chat-main .fc-conversation-heading')).toHaveLength(1)
  expect(document.querySelector('.fc-chat-main .fc-conversation-heading')?.textContent).not.toContain('新聊天')
  await type('保留草稿')
  await click('收起项目对话')
  expect(document.querySelector<HTMLElement>('.fc-chat-sidebar')?.hidden).toBe(true)
  await click('展开项目对话')
  expect(document.querySelector<HTMLElement>('.fc-chat-sidebar')?.hidden).toBe(false)
  await click('收起项目对话')
  expect(document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')?.value).toBe('保留草稿')
  const chat = host.orchestrator.conversations.list('local-owner')[0]!
  host.store.set('master-chat-tools:' + chat.id, { requests: [], events: [{ type: 'tool.call', tool: 'Read', at: new Date().toISOString() }] })
  await refresh()
  expect(document.querySelector('.fc-conversation-heading .fc-attachment-trigger')).toBeNull()
  await click('概览面板')
  await vi.waitFor(() => expect(document.querySelector('.fc-drawer-tabs')?.textContent).toContain('成果 (1)'))
  await type('按前面的讨论制定验证计划')
  await act(async () => document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.click())
  await click('发送指令')
  await vi.waitFor(async () => { await refresh(); expect(button('生成正式计划')).toBeTruthy() })
  expect(host.store.cluster.groups.list()).toHaveLength(0)
  await click('生成正式计划')
  await vi.waitFor(async () => { await refresh(); expect(button('审阅正式计划')).toBeTruthy() })
  await click('审阅正式计划')
  const pinned = document.querySelector('.fc-plan-review .fc-hash code')!.textContent
  await click('稍后处理')
  await click('返回原对话')
  await vi.waitFor(async () => { await refresh(); expect(button('审阅正式计划')).toBeTruthy() })
  expect(host.store.cluster.groups.list()).toHaveLength(0)
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('解释 0 与 null')
  await click('审阅正式计划')
  await vi.waitFor(() => expect(document.querySelector('.fc-plan-review .fc-hash code')?.textContent).toBe(pinned))
  await click('确认计划并开始执行')
  await vi.waitFor(() => expect(host.store.cluster.groups.list()[0]?.stage).toBe('waiting_input'))
  await refresh()
  const task = host.store.cluster.groups.list()[0]!
  expect(host.store.cluster.approvals.list(task.id).map(a => a.stage)).toEqual(['plan', 'execution'])
  expect(task.ticket_ids).toHaveLength(1)
  expect(button('确认计划并开始执行')).toBeUndefined()
  expect(document.querySelectorAll('.fc-chat-log')).toHaveLength(1)
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('解释 0 与 null')
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('已保存工作计划，点击查看详情。')
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-message-mask')!.click())
  expect(document.querySelector('[aria-label="消息原文"]')?.textContent).toContain('核查数据')
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  const composer = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的消息"]')!
  expect(composer.placeholder).toContain('@指定接收方')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, '@')
    composer.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(document.querySelector('[aria-label="可 @ 的接收方"]')).toBeTruthy()
  expect(document.querySelector('.fc-conversation-heading .fc-attachment-trigger')).toBeNull()
  await click('概览面板')
  await vi.waitFor(() => expect(document.querySelector('.fc-drawer-tabs')?.textContent).toContain('成果 (1)'))
  expect(document.querySelector('.fc-chat-tool-inbox')).toBeNull()
  expect(host.orchestrator.conversations.list('local-owner')).toHaveLength(1)
})

function projectChats(): Conversation[] {
  host.store.cluster.projects.add({ id: 'other-project', name: '第二项目', owner: 'local-owner', created_at: new Date().toISOString() })
  return ['fixture-project', 'other-project'].map((project_id, index) => {
    const chat: Conversation = { id: 'runtime-chat-' + index, title: '项目会话 ' + index, project_id, owner: 'local-owner', next_seq: 0,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString() }
    host.store.set('master-chat:' + chat.id, chat); return chat
  })
}
it('pins the first project chat on refresh and keeps unsent instructions in memory per conversation', async () => {
  const [chat] = projectChats()
  await render(); await click('测试项目 · 运行时')
  const draft = () => document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!.value
  await type('草稿只属于原对话')
  const recent = { ...chat!, id: 'sibling', title: '新回复', updated_at: new Date(Date.now() + 3000).toISOString() }
  host.store.set('master-chat:' + recent.id, recent); await refresh()
  expect(document.querySelector('.fc-chat-sidebar li button')?.textContent).toContain('新回复')
  expect(button('项目会话 0总控对话').getAttribute('aria-pressed')).toBe('true')
  expect(draft()).toBe('草稿只属于原对话')
  await click('新回复总控对话'); expect(draft()).toBe('')
  await type('另一份内容'); await click('项目会话 0总控对话')
  expect(draft()).toBe('草稿只属于原对话')
  expect(JSON.stringify([localStorage, sessionStorage])).not.toContain('草稿只属于原对话')
  await click('新回复总控对话'); expect(draft()).toBe('另一份内容')
})
it('retains the original command key and text after a lost receipt and navigation', async () => {
  const original = globalThis.fetch, keys: string[] = []
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    const response = await original(path, init)
    if (path.endsWith('/conversations') && init?.method === 'POST') {
      keys.push(new Headers(init.headers).get('idempotency-key')!)
      if (keys.length === 1) throw new TypeError('lost receipt')
    }
    return response
  })
  await render(); await type('网络断开后的草稿'); await click('发送指令')
  await click('设置'); await click('新聊天')
  expect(document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!.value).toBe('网络断开后的草稿')
  await click('发送指令'); await refresh()
  expect(keys).toEqual([expect.any(String), keys[0]])
  expect(host.orchestrator.conversations.list('local-owner')).toHaveLength(1)
  await click('新聊天')
  expect(document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!.value).toBe('')
})
it('keeps the project fixed and the environment available in project history and new chats', async () => {
  projectChats()
  const checkControls = async () => {
    await vi.waitFor(() => expect(button('执行环境')?.disabled).toBe(false))
    expect(button('所属项目')).toBeUndefined()
  }
  await render(); await click('所属项目'); await click('第二项目')
  await click('测试项目 · 运行时')
  await checkControls()
  await click('展开项目对话')
  await act(async () => container.querySelector<HTMLButtonElement>('.fc-chat-sidebar > button')!.click()); await flush()
  expect(document.querySelector('.fc-command-hero')).toBeTruthy()
  await checkControls()
  await type('沿用当前项目'); await click('发送指令')
  await vi.waitFor(() => expect(document.querySelector('.fc-chat-log h3')?.textContent).toBe('数据说明'))
  expect(host.orchestrator.conversations.list('local-owner').find(chat => chat.next_seq === 1)?.project_id).toBe('fixture-project')
  await checkControls()
})
it.each(['第二项目', '不在项目中工作'])('routes a new conversation to its saved project after choosing %s', async destination => {
  projectChats()
  await render(); await click('所属项目'); await click('测试项目')
  await click('所属项目'); await click(destination)
  await type('跨项目新对话'); await click('发送指令'); await refresh()
  const saved = host.orchestrator.conversations.list('local-owner').find(chat => chat.next_seq === 1)!
  expect(saved.project_id).toBe(destination === '第二项目' ? 'other-project' : undefined)
  expect(button('测试项目 · 运行时').getAttribute('aria-current')).toBeNull()
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('跨项目新对话')
  if (saved.project_id) {
    expect(button('第二项目 · 运行时').getAttribute('aria-current')).toBe('page')
    expect(document.querySelector('.fc-chat-sidebar')?.textContent).toContain('项目会话 1')
    expect(document.querySelector('.fc-chat-sidebar')?.textContent).not.toContain('项目会话 0')
  } else {
    expect(document.querySelector('.fc-chat-sidebar')).toBeNull()
    expect(document.querySelector('.fc-nav-conversation[aria-current="page"]')).toBeTruthy()
  }
})
it('uses the shared project list immediately when switching Runtime pages without flashing a new-chat composer', async () => {
  projectChats()
  const original = globalThis.fetch, reads: string[] = []
  vi.stubGlobal('fetch', (path: string, init?: RequestInit) => { reads.push(path); return original(path, init) })
  await render()
  const initial = reads.filter(path => path === '/orchestrator/api/conversations').length
  const flashes: string[] = []
  const observer = new MutationObserver(() => { if (document.querySelector('.fc-chat-main .fc-command-hero')) flashes.push('new-chat') })
  observer.observe(container, { childList: true, subtree: true })
  for (const project of ['测试项目', '第二项目', '测试项目', '第二项目']) {
    await click(project + ' · 运行时')
    expect(document.querySelector('.fc-command-hero')).toBeNull()
    const expected = project === '测试项目' ? '项目会话 0' : '项目会话 1'
    expect(document.querySelector('.fc-conversation-heading')?.textContent).toContain(expected)
    expect(document.querySelector('.fc-chat-sidebar')?.textContent).not.toContain(project === '测试项目' ? '项目会话 1' : '项目会话 0')
  }
  observer.disconnect(); expect(flashes).toEqual([])
  expect(reads.filter(path => path === '/orchestrator/api/conversations')).toHaveLength(initial)
})
it('shows loading until the correct project list arrives and discards a late response after rapid switching', async () => {
  const chats = projectChats(), original = globalThis.fetch
  const pending: (() => Promise<void>)[] = []
  vi.stubGlobal('fetch', (path: string, init?: RequestInit) => path === '/orchestrator/api/conversations'
    ? new Promise<Response>(resolve => { pending.push(async () => resolve(await original(path, init))) }) : original(path, init))
  const renderer = vi.fn((id: string | undefined) => <p data-conversation={id}>{id ?? '错误的新聊天'}</p>)
  const show = async (id: string) => { await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
    <AgentsPage projectId={id} asRuntime renderConversation={renderer} /></PanelProvider>)); await flush() }
  await show(chats[0]!.project_id!)
  expect(renderer).not.toHaveBeenCalled(); expect(container.textContent).toContain('正在读取项目会话')
  await act(async () => { await pending.shift()!() }); await flush()
  expect(container.querySelector('[data-conversation]')?.getAttribute('data-conversation')).toBe(chats[0]!.id)
  renderer.mockClear(); await show(chats[1]!.project_id!)
  expect(renderer).not.toHaveBeenCalled(); expect(container.querySelector('[data-conversation]')).toBeNull()
  await show(chats[0]!.project_id!)
  await act(async () => { await pending.shift()!() }); await flush()
  expect(container.querySelector('[data-conversation]')?.getAttribute('data-conversation')).toBe(chats[0]!.id)
  await act(async () => { await pending.shift()!() }); await flush()
  expect(container.querySelector('[data-conversation]')?.getAttribute('data-conversation')).toBe(chats[0]!.id)
  expect(renderer.mock.calls.every(([id]) => id === chats[0]!.id)).toBe(true)
})
it('opens new chat only for an explicit request or a loaded empty project, and scopes that choice to the project', async () => {
  const chats = projectChats(), renderer = vi.fn((id: string | undefined) => <p data-conversation={id}>{id ?? '主动新聊天'}</p>)
  const show = async (projectId: string, rows = chats) => { await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
    <AgentsPage projectId={projectId} conversations={rows} asRuntime renderConversation={renderer} /></PanelProvider>)); await flush() }
  await show(chats[0]!.project_id!)
  await click('展开项目对话')
  await act(async () => container.querySelector<HTMLButtonElement>('.fc-chat-sidebar button')!.click()); await flush()
  expect(container.textContent).toContain('主动新聊天')
  await show(chats[1]!.project_id!)
  expect(container.querySelector('[data-conversation]')?.getAttribute('data-conversation')).toBe(chats[1]!.id)
  await show('empty-project', [])
  expect(container.textContent).toContain('主动新聊天')
})
it('omits the @ shortcut button and renders the stop-reply action as a pause icon button', async () => {
  host.close()
  let finish!: () => void
  host = clusterHost({ run: async (_role, _text, _schema, signal) => {
    await new Promise<void>(resolve => { finish = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    return { thread_id: 'pause-chat', turn_id: 'pause-turn', output: { title: '暂停测试', reply: '回复内容' } }
  } })
  await render(); await click('测试项目工作空间')
  expect([...document.querySelectorAll('.fc-composer-context button')].some(item => item.textContent?.trim() === '@')).toBe(false)
  await type('测试暂停图标'); await click('发送指令')
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const pause = document.querySelector<HTMLButtonElement>('.fc-composer-pause[aria-label="停止回复"]')!
  expect(pause).toBeTruthy()
  expect(pause.getAttribute('title')).toBe('停止回复')
  expect(pause.querySelector('svg')).toBeTruthy()
  expect(pause.querySelector('.fc-sr-only')?.textContent).toBe('停止回复')
  await act(async () => pause.click()); await flush()
  expect(posts.some(path => path.endsWith('/stop'))).toBe(true)
})
