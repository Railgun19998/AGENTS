// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createCanvas } from '@napi-rs/canvas'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { WorkspacePage } from '../src/client/workspace.tsx'
import { ProjectWorkbench } from '../src/client/project-workbench.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { taskSteering } from '../src/cluster/steering.ts'
import { identity, steeringHost } from './fixtures/steering.ts'

vi.mock('../src/cluster/runtime-usage.ts', () => ({ runtimeUsage: vi.fn().mockRejectedValue(new Error('isolated usage fixture')) }))
vi.mock('../src/cluster/runtime-models.ts', () => ({ runtimeModels: vi.fn(async () => ({ models: [{ id: 'test', label: 'test' }], default_model: 'test' })) }))
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let h: ReturnType<typeof steeringHost>, root: Root, container: HTMLDivElement
const requests: { path: string; body: any; key: string | null }[] = []
let loseReceipt = false
afterEach(async () => { if (root) act(() => root.unmount()); container?.remove(); if (h) await h.close(); vi.unstubAllGlobals(); requests.length = 0; loseReceipt = false })
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.getAttribute('aria-label') === label || item.textContent?.trim() === label)!
async function click(label: string) { expect(button(label)).toBeTruthy(); await act(async () => button(label).click()); await flush() }
async function type(label: string, text: string, cursor = text.length) {
  const input = document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text)
    input.setSelectionRange(cursor, cursor)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function choose(id: string) {
  const input = document.querySelector<HTMLTextAreaElement>('form[aria-label="任务消息"] textarea')!
  const prefix = input.value ? input.value + (/\s$/.test(input.value) ? '' : ' ') : ''
  const next = prefix + '@'
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, next)
    input.setSelectionRange(next.length, next.length)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const option = [...document.querySelectorAll<HTMLButtonElement>('[role="listbox"][aria-label="可 @ 的接收方"] [role="option"]')].find(item => item.dataset.value === id)!
  expect(option).toBeTruthy()
  await act(async () => option.click())
}
async function render(withSidebar = false) {
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers), body = init.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ path, body, key: headers.get('idempotency-key') })
    const result = await h.request(init.method ?? 'GET', path, body, Object.fromEntries(headers.entries()))
    if (loseReceipt && init.method === 'POST' && path.endsWith('/steering')) { loseReceipt = false; throw new TypeError('lost HTTP receipt') }
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { 'content-type': 'application/json' } })
  })
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>{withSidebar ? <ProjectWorkbench /> : <WorkspacePage />}</PanelProvider>))
  await flush()
  await act(async () => document.querySelector<HTMLButtonElement>(withSidebar ? '[aria-label^="打开对话："]' : '.fc-recent-commands li button')!.click()); await flush()
}
async function ready(id: string, count = 1) {
  await vi.waitFor(() => expect(taskSteering(h.store).view(id, 'local-owner').targets.filter(item => item.available)).toHaveLength(count))
}
async function image(width: number) {
  const data = createCanvas(width, 12).toBuffer('image/png').toString('base64')
  return h.store.cluster.attachments.save({ name: 'image.png', data }, 'local-owner')
}
function previews(text: string, selector = '.fc-chat-log .is-user') {
  const row = [...document.querySelectorAll(selector)].find(item => item.textContent?.includes(text))
  expect(row, text).toBeTruthy()
  return [...row!.querySelectorAll('.fc-attachment-thumb img')].map(img => img.getAttribute('src'))
}

it('keeps same-name images on the right goal, plan revision and queued follow-up after delivery', async () => {
  h = steeringHost()
  const project_id = 'task-image-preview'
  h.store.cluster.projects.add({ id: project_id, name: '贴图测试', owner: 'local-owner', created_at: new Date().toISOString() })
  const goal = await image(10), revision = await image(20), extra = await image(30)
  const { task } = h.engine.submitTaskGoal({ project_id, mode: 'plan', goal: '检查首张图片', attachment_ids: [goal.id] }, identity())
  h.engine.beginTaskPlanning(task.id, task.planning!.id)
  h.engine.finishTaskPlanning(task.id, task.planning!.id, { title: '图片核对',
    steps: [{ id: 'one', role: 'analyst', title: '核对', acceptance: '保存结果', depends_on: [] }] },
    { role: 'orchestrator', runtime: 'codex_app_server', thread_id: 'test', turn_id: 'plan' })
  h.engine.requestTaskPlan(task.id, { expected_version: h.engine.taskGroup(task.id, 'local-owner').task.version,
    feedback: '改用第二张图片', attachment_ids: [revision.id] }, identity())
  const message = h.orchestrator.message(task.id, { text: '补充第三张图片', reference_attachment_ids: [goal.id],
    attachment_ids: [extra.id], delivery: 'queue' }, identity())
  // Offsets for the two lists are independent. No matching event is present on this transcript page.
  const page = await h.request('GET', `task-groups/${task.id}/activity?view=chat&latest=1&before_event=1`)
  expect(page.body.events).toEqual([])
  expect(page.body.entries).toEqual(expect.arrayContaining([
    expect.objectContaining({ key: 'goal:0', attachment_ids: [goal.id] }),
    expect.objectContaining({ kind: 'user.feedback', attachment_ids: [revision.id] }),
  ]))
  await render()
  const url = (file: { id: string }) => `/orchestrator/api/attachments/${file.id}/preview`
  expect(previews(task.goal)).toEqual([url(goal)])
  expect(previews('改用第二张图片')).toEqual([url(revision)])
  const expected = [url(goal), url(extra)]
  expect(previews(message.text, '.fc-queued-message')).toEqual(expected)
  h.effects.start()
  await h.effects.idle('master_message')
  expect(h.store.cluster.events.recent(task.id).some(e => e.type === 'conversation.replied' && e.data.id === message.id)).toBe(true)
  await act(async () => document.dispatchEvent(new Event('visibilitychange')))
  await flush()
  expect(document.querySelector('.fc-queued-message')).toBeNull()
  expect(previews(message.text)).toEqual(expected)
})

it('shows the saved image in a direct worker message after reopening the task', async () => {
  h = steeringHost()
  const { task } = h.start()
  await ready(task.id)
  const target = taskSteering(h.store).view(task.id, 'local-owner').targets.find(item => item.available)!
  const file = await image(15)
  const receipt = await taskSteering(h.store).send(task.id, { target_id: target.id, text: '请按贴图继续核对', attachment_ids: [file.id] }, identity())
  expect(receipt.state).toBe('delivered')
  await h.effects.idle('launch')
  await render()
  expect(previews(receipt.text)).toEqual([`/orchestrator/api/attachments/${file.id}/preview`])
})

it('stops the owned process directly from the composer while a draft remains editable', async () => {
  h = steeringHost(); const detail = h.start(); await ready(detail.task.id); await render()
  await type('给总控的消息', '尚未发送的补充要求')
  const input = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的消息"]')!
  expect(input.disabled).toBe(false)
  const protocol = readFileSync(join(h.directory, 'protocol.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const pid = protocol[0].pid
  const cancel = document.querySelector<HTMLButtonElement>('.fc-composer-stop')!
  expect(cancel.title).toContain('取消任务将撤销执行授权，不会生成正式交付记录')
  expect(cancel.getAttribute('aria-label')).toContain('不会正式交付')
  await act(async () => cancel.click()); await flush()
  await h.effects.idle('launch')
  await vi.waitFor(() => expect(h.store.cluster.groups.get(detail.task.id)?.stage).toBe('cancelled'))
  expect(() => process.kill(pid, 0)).toThrow()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(requests.filter(request => request.path.endsWith('/stop'))).toHaveLength(1)
  expect(requests.some(request => request.path.endsWith('/plan-requests'))).toBe(false)
  expect(h.store.cluster.grants.get(detail.grant!.id)?.revoked_at).toBeTruthy()
  expect(h.store.cluster.groups.list()).toHaveLength(1)
})

it('steers a held Codex turn on one connection and creates an independent chat from New Chat', async () => {
  h = steeringHost(); const d = h.start(); await ready(d.task.id); await render(true)
  expect(document.querySelector('[aria-label="消息接收方"]')).toBeNull()
  expect(document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的消息"]')).toBeTruthy()
  await choose(taskSteering(h.store).view(d.task.id, 'local-owner').targets[0]!.id)
  const workerField = document.querySelector<HTMLTextAreaElement>('[aria-label="给子 Agent 的消息"]')!
  await type('给子 Agent 的消息', workerField.value + '继续当前任务，但最后加一张对比表')
  await act(async () => { button('发送').click(); document.querySelector<HTMLFormElement>('.fc-composer')!.requestSubmit() })
  await vi.waitFor(() => expect(document.querySelector('.fc-chat-log .is-user .fc-message-status')?.textContent).toContain('引导已接收'), { timeout: 3000 })
  await h.effects.idle('launch')
  const messages = readFileSync(join(h.directory, 'protocol.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(new Set(messages.map(message => message.pid)).size).toBe(1)
  expect(messages.filter(message => message.method === 'turn/start')).toHaveLength(1)
  expect(messages.filter(message => message.method === 'turn/steer')).toMatchObject([{ params: { threadId: 'native-thread', expectedTurnId: 'native-turn', input: [{ text: expect.stringContaining('继续当前任务，但最后加一张对比表') }] } }])
  expect(h.store.cluster.groups.list()).toHaveLength(1)
  expect(h.engine.taskGroup(d.task.id, 'local-owner').work_items).toMatchObject([{ attempts: 1, outcome: 'completed' }])
  await click('新聊天'); expect(document.body.textContent).toContain('我们聊些什么？')
  await type('给总控的指令', '一条独立的新指令'); await click('发送')
  await vi.waitFor(() => expect(h.orchestrator.conversations.list('local-owner')).toHaveLength(2))
  expect(h.store.cluster.groups.list()).toHaveLength(1)
  expect(h.orchestrator.conversations.list('local-owner').find(chat => chat.id !== d.task.id)?.task_id).toBeUndefined()
})

it('keeps the master selected for concurrent Agents and sends directly only after an explicit @ mention', async () => {
  const steers: string[] = [], finish: (() => void)[] = []
  const run = vi.fn<Reasoner['run']>(async (role, _input, _schema, signal, config, _session, observe) => {
    config!.visible_output!.emit({ action: 'emit_user_message', id: 'update', reply_to_input_id: config!.input_id!,
      text: `正在核对 ${role}`, completes_input: false })
    observe?.({ thread_id: `thread-${role}`, turn_id: `turn-${role}`, steer: async text => { steers.push(`${role}:${text}`); return { state: 'delivered', code: 'runtime_accepted', message: '已送达' } } })
    await new Promise<void>(resolve => { finish.push(resolve); signal.addEventListener('abort', () => resolve(), { once: true }) }); observe?.(undefined)
    return { output: { state: 'ready', summary: '已完成' }, thread_id: `thread-${role}`, turn_id: `turn-${role}` }
  })
  h = steeringHost('unused', { supportsSteering: true, run }); const d = h.start(['executor', 'analyst'], true)
  await ready(d.task.id, 2); await render()
  for (const [role, header] of [['executor', '执行·#1 工作项 1'], ['analyst', '分析·#2 工作项 2']] as const) {
    const row = [...document.querySelectorAll('.fc-chat-log > li')].find(item => item.textContent?.includes(`正在核对 ${role}`))
    expect(row?.querySelector('header')?.textContent).toContain(header)
    expect(row?.querySelector('.fc-chat-avatar')?.getAttribute('data-agent-id')).toBe(role)
  }
  await type('给总控的消息', '增加对比表')
  expect(button('发送').disabled).toBe(false)
  expect(document.querySelector('[aria-label="消息接收方"]')).toBeNull()
  const analyst = taskSteering(h.store).view(d.task.id, 'local-owner').targets.find(item => item.agent_id === 'analyst')!
  await choose(analyst.id)
  const workerField = document.querySelector<HTMLTextAreaElement>('[aria-label="给子 Agent 的消息"]')!
  expect(workerField.value).toContain('@分析')
  await click('发送')
  expect(steers).toEqual([expect.stringContaining('analyst:增加对比表 @分析')])
  expect(run).toHaveBeenCalledTimes(2)
  expect(requests.filter(item => item.path.endsWith('/steering') && item.body)).toHaveLength(1)
  for (const done of finish) done()
  await h.effects.idle('launch')
  expect(h.store.cluster.groups.list()).toHaveLength(1)
})

it('queries the same immutable send after an HTTP receipt is lost, even when the original turn has finished', async () => {
  h = steeringHost(); const d = h.start(); await ready(d.task.id); await render()
  await choose(taskSteering(h.store).view(d.task.id, 'local-owner').targets[0]!.id)
  const workerField = document.querySelector<HTMLTextAreaElement>('[aria-label="给子 Agent 的消息"]')!
  await type('给子 Agent 的消息', workerField.value + '原补充要求'); loseReceipt = true
  await click('发送')
  await vi.waitFor(() => expect(document.body.textContent).toContain('未确认投递结果'))
  await h.effects.idle('launch'); await click('查询投递结果')
  await vi.waitFor(() => expect(document.querySelector('.fc-chat-log .is-user .fc-message-status')?.textContent).toContain('引导已接收'), { timeout: 3000 })
  const sends = requests.filter(item => item.path.endsWith('/steering') && item.body)
  expect(sends).toHaveLength(2); expect(sends[0]).toEqual(sends[1])
  const protocol = readFileSync(join(h.directory, 'protocol.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  expect(protocol.filter(message => message.method === 'turn/steer')).toHaveLength(1)
  expect(h.store.cluster.groups.list()).toHaveLength(1)
})

it('keeps an ended recipient fixed and preserves the draft when the user chooses to contact the master', async () => {
  const finish: (() => void)[] = []
  const run: Reasoner['run'] = async (_role, _input, _schema, signal, _config, _session, observe) => {
    const thread_id = 'held-' + _role, turn_id = thread_id + '-turn'
    observe?.({ thread_id, turn_id, steer: async () => ({ state: 'delivered', code: 'runtime_accepted', message: '已送达' }) })
    await new Promise<void>(resolve => { finish.push(resolve); signal.addEventListener('abort', () => resolve(), { once: true }) })
    observe?.(undefined)
    return { output: { state: 'ready', summary: '已结束' }, thread_id, turn_id }
  }
  h = steeringHost('unused', { supportsSteering: true, run }); const d = h.start(['executor', 'analyst'])
  await ready(d.task.id); await render()
  const original = taskSteering(h.store).view(d.task.id, 'local-owner').targets[0]!.id
  await choose(original)
  const workerField = document.querySelector<HTMLTextAreaElement>('[aria-label="给子 Agent 的消息"]')!
  await type('给子 Agent 的消息', workerField.value + '保留这条草稿')
  finish[0]!()
  await vi.waitFor(() => expect(taskSteering(h.store).view(d.task.id, 'local-owner').targets.some(target => target.agent_id === 'analyst')).toBe(true))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1100)) })
  expect(document.querySelector('[aria-label="给子 Agent 的消息"]')).toBeTruthy()
  expect(button('发送').disabled).toBe(true)
  await click('联系总控')
  expect(document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的消息"]')!.value).toBe('保留这条草稿')
  expect(button('发送').disabled).toBe(false)
  expect(requests.some(item => item.path.endsWith('/steering') && item.body)).toBe(false)
  finish[1]!(); await h.effects.idle('launch')
})

it('suggests task recipients via @ with keyboard navigation and outside dismissal', async () => {
  const finish: (() => void)[] = []
  const run: Reasoner['run'] = async (role, _input, _schema, signal, _config, _session, observe) => {
    observe?.({ thread_id: `thread-${role}`, turn_id: `turn-${role}`, steer: async () => ({ state: 'delivered', code: 'runtime_accepted', message: '已送达' }) })
    await new Promise<void>(resolve => { finish.push(resolve); signal.addEventListener('abort', () => resolve(), { once: true }) })
    observe?.(undefined)
    return { output: { state: 'ready', summary: '已完成' }, thread_id: `thread-${role}`, turn_id: `turn-${role}` }
  }
  h = steeringHost('unused', { supportsSteering: true, run }); const d = h.start(['executor', 'analyst'], true)
  await ready(d.task.id, 2); await render()
  expect(document.querySelector('[aria-label="消息接收方"]')).toBeNull()
  const field = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的消息"]')!
  await type('给总控的消息', '@')
  const menu = document.querySelector<HTMLElement>('[role="listbox"][aria-label="可 @ 的接收方"]')!
  expect(menu).toBeTruthy()
  const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="option"]')]
  expect(items).toHaveLength(3)
  expect(items[0]!.dataset.value).toBe('master')
  expect(items[0]!.getAttribute('aria-selected')).toBe('true')
  await act(async () => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })) })
  expect(menu.querySelectorAll<HTMLButtonElement>('[role="option"]')[1]!.getAttribute('aria-selected')).toBe('true')
  await act(async () => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })) })
  expect(menu.querySelectorAll<HTMLButtonElement>('[role="option"]')[2]!.getAttribute('aria-selected')).toBe('true')
  await act(async () => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
  expect(document.querySelector('[role="listbox"][aria-label="可 @ 的接收方"]')).toBeNull()
  await type('给总控的消息', '')
  await type('给总控的消息', '@')
  expect(document.querySelector('[role="listbox"][aria-label="可 @ 的接收方"]')).toBeTruthy()
  await act(async () => { document.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
  expect(document.querySelector('[role="listbox"][aria-label="可 @ 的接收方"]')).toBeNull()
  // Bare @mention without message body keeps send disabled until content is typed.
  await type('给总控的消息', '')
  await type('给总控的消息', '@分')
  await act(async () => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })) })
  expect(document.querySelector<HTMLTextAreaElement>('[aria-label="给子 Agent 的消息"]')!.value).toBe('@分析 ')
  expect(button('发送').disabled).toBe(true)
  for (const done of finish) done()
  await h.effects.idle('launch')
})
