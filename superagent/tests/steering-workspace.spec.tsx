// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { WorkspacePage } from '../src/client/workspace.tsx'
import { ProjectWorkbench } from '../src/client/project-workbench.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { taskSteering } from '../src/cluster/steering.ts'
import { steeringHost } from './fixtures/steering.ts'

vi.mock('../src/cluster/runtime-models.ts', () => ({ runtimeModels: vi.fn(async () => ({ models: [{ id: 'test', label: 'test' }], default_model: 'test' })) }))
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let h: ReturnType<typeof steeringHost>, root: Root, container: HTMLDivElement
const requests: { path: string; body: any; key: string | null }[] = []
let loseReceipt = false
afterEach(async () => { if (root) act(() => root.unmount()); container?.remove(); if (h) await h.close(); vi.unstubAllGlobals(); requests.length = 0; loseReceipt = false })
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.getAttribute('aria-label') === label || item.textContent?.trim() === label)!
async function click(label: string) { expect(button(label)).toBeTruthy(); await act(async () => button(label).click()); await flush() }
async function type(label: string, text: string) {
  const input = document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text); input.dispatchEvent(new Event('input', { bubbles: true })) })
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
async function choose(id: string) {
  const trigger = document.querySelector<HTMLButtonElement>('[aria-label="消息接收方"]')!
  await act(async () => trigger.click())
  const option = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(item => item.dataset.value === id)!
  expect(option).toBeTruthy()
  await act(async () => option.click())
}

it('stops the owned process directly from the composer while a draft remains editable', async () => {
  h = steeringHost(); const detail = h.start(); await ready(detail.task.id); await render()
  await type('给总控的消息', '尚未发送的补充要求')
  const input = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的消息"]')!
  expect(input.disabled).toBe(false)
  const protocol = readFileSync(join(h.directory, 'protocol.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const pid = protocol[0].pid
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-composer-stop')!.click()); await flush()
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
  expect(document.querySelector<HTMLButtonElement>('[aria-label="消息接收方"]')!.value).toBe('master')
  await choose(taskSteering(h.store).view(d.task.id, 'local-owner').targets[0]!.id)
  await type('给子 Agent 的消息', '继续当前任务，但最后加一张对比表')
  await act(async () => { button('发送').click(); document.querySelector<HTMLFormElement>('.fc-composer')!.requestSubmit() })
  await vi.waitFor(() => expect(document.querySelector('.fc-chat-log .is-user .fc-message-status')?.textContent).toContain('运行时已接收'), { timeout: 3000 })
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

it('keeps the master selected for concurrent Agents and sends directly only after an explicit selection', async () => {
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
  const recipient = document.querySelector<HTMLButtonElement>('[aria-label="消息接收方"]')!
  expect(recipient.value).toBe('master')
  const analyst = taskSteering(h.store).view(d.task.id, 'local-owner').targets.find(item => item.agent_id === 'analyst')!
  await choose(analyst.id)
  expect(recipient.value).toBe(analyst.id)
  expect(recipient.dataset.selected).toBe('true')
  await click('发送')
  expect(steers).toEqual([expect.stringContaining('analyst:增加对比表')]); expect(run).toHaveBeenCalledTimes(2)
  expect(requests.filter(item => item.path.endsWith('/steering') && item.body)).toHaveLength(1)
  for (const done of finish) done()
  await h.effects.idle('launch')
  expect(h.store.cluster.groups.list()).toHaveLength(1)
})

it('queries the same immutable send after an HTTP receipt is lost, even when the original turn has finished', async () => {
  h = steeringHost(); const d = h.start(); await ready(d.task.id); await render()
  await choose(taskSteering(h.store).view(d.task.id, 'local-owner').targets[0]!.id)
  await type('给子 Agent 的消息', '原补充要求'); loseReceipt = true
  await click('发送')
  await vi.waitFor(() => expect(document.body.textContent).toContain('未确认投递结果'))
  await h.effects.idle('launch'); await click('查询投递结果')
  await vi.waitFor(() => expect(document.querySelector('.fc-chat-log .is-user .fc-message-status')?.textContent).toContain('运行时已接收'), { timeout: 3000 })
  const sends = requests.filter(item => item.path.endsWith('/steering') && item.body)
  expect(sends).toHaveLength(2); expect(sends[0]).toEqual(sends[1])
  const protocol = readFileSync(join(h.directory, 'protocol.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  expect(protocol.filter(message => message.method === 'turn/steer')).toHaveLength(1)
  expect(h.store.cluster.groups.list()).toHaveLength(1)
})

it('keeps an ended recipient fixed and preserves the draft when the user chooses to contact the master', async () => {
  const finish: (() => void)[] = []
  const run: Reasoner['run'] = async (_role, _input, _schema, signal, _config, _session, observe) => {
    observe?.({ thread_id: 'held', turn_id: 'held-turn', steer: async () => ({ state: 'delivered', code: 'runtime_accepted', message: '已送达' }) })
    await new Promise<void>(resolve => { finish.push(resolve); signal.addEventListener('abort', () => resolve(), { once: true }) })
    observe?.(undefined)
    return { output: { state: 'ready', summary: '已结束' }, thread_id: 'held', turn_id: 'held-turn' }
  }
  h = steeringHost('unused', { supportsSteering: true, run }); const d = h.start(['executor', 'analyst'])
  await ready(d.task.id); await render()
  const original = taskSteering(h.store).view(d.task.id, 'local-owner').targets[0]!.id
  await choose(original); await type('给子 Agent 的消息', '保留这条草稿')
  finish[0]!()
  await vi.waitFor(() => expect(taskSteering(h.store).view(d.task.id, 'local-owner').targets.some(target => target.agent_id === 'analyst')).toBe(true))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1100)) })
  expect(document.querySelector<HTMLButtonElement>('[aria-label="消息接收方"]')!.value).toBe(original)
  expect(document.querySelector<HTMLButtonElement>('[aria-label="消息接收方"]')!.dataset.ended).toBe('true')
  expect(button('发送').disabled).toBe(true)
  await click('联系总控')
  expect(document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的消息"]')!.value).toBe('保留这条草稿')
  expect(document.querySelector<HTMLButtonElement>('[aria-label="消息接收方"]')!.value).toBe('master')
  expect(requests.some(item => item.path.endsWith('/steering') && item.body)).toBe(false)
  finish[1]!(); await h.effects.idle('launch')
})

it('renders a custom accessible recipient popover with keyboard navigation and outside dismissal', async () => {
  const finish: (() => void)[] = []
  const run: Reasoner['run'] = async (role, _input, _schema, signal, _config, _session, observe) => {
    observe?.({ thread_id: `thread-${role}`, turn_id: `turn-${role}`, steer: async () => ({ state: 'delivered', code: 'runtime_accepted', message: '已送达' }) })
    await new Promise<void>(resolve => { finish.push(resolve); signal.addEventListener('abort', () => resolve(), { once: true }) })
    observe?.(undefined)
    return { output: { state: 'ready', summary: '已完成' }, thread_id: `thread-${role}`, turn_id: `turn-${role}` }
  }
  h = steeringHost('unused', { supportsSteering: true, run }); const d = h.start(['executor', 'analyst'], true)
  await ready(d.task.id, 2); await render()
  const trigger = document.querySelector<HTMLButtonElement>('[aria-label="消息接收方"]')!
  expect(trigger.tagName).toBe('BUTTON')
  expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  await act(async () => trigger.click())
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="发送目标"]')!
  expect(menu).toBeTruthy()
  const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
  expect(items).toHaveLength(3)
  expect(items[0]!.dataset.value).toBe('master')
  expect(items[0]!.getAttribute('aria-checked')).toBe('true')
  expect(document.activeElement).toBe(items[0])
  await act(async () => { menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
  expect(document.activeElement).toBe(items[1])
  await act(async () => { menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true })) })
  expect(document.activeElement).toBe(items[2])
  await act(async () => { menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  expect(document.querySelector('[role="menu"][aria-label="发送目标"]')).toBeNull()
  expect(document.activeElement).toBe(trigger)
  await act(async () => trigger.click())
  expect(document.querySelector('[role="menu"][aria-label="发送目标"]')).toBeTruthy()
  await act(async () => { document.dispatchEvent(new Event('pointerdown', { bubbles: true })) })
  expect(document.querySelector('[role="menu"][aria-label="发送目标"]')).toBeNull()
  for (const done of finish) done()
  await h.effects.idle('launch')
})
