// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TaskConversation } from '../src/client/agents.tsx'
import { WorkspacePage } from '../src/client/workspace.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import type { NativeRequest, PlanStep } from '../src/cluster/model.ts'
import { clusterHost } from './fixtures/cluster.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement
let native: NativeRequest[], posts: { path: string; body: any; key: string | null }[], loseReceipt: boolean
const identity = (key: string) => ({ actor: 'local-owner', idempotency_key: key })
const steps = [{ id: 'one', role: 'analyst' as const, title: '核查材料', acceptance: '保留 Strength=0 和 null', depends_on: [] }]
const scope = { runtime: 'codex_app_server' as const, working_directory: 'C:\\Projects\\chat-approval', tools: ['native'], network_access: false, external_data: '仅当前项目资料', max_workers: 1 }
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const button = (text: string, target: ParentNode = dialog() ?? document) => [...target.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === text)!
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function click(text: string) { expect(button(text)).toBeTruthy(); await act(async () => button(text).click()); await flush() }
async function refresh() {
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
}
function planned(title = '群聊计划', withScope = true, planSteps: PlanStep[] = steps) {
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get('fixture-project')!, working_directory: scope.working_directory })
  const created = host.engine.createTaskGroup({ title, goal: '核对原始实验结果', project_id: 'fixture-project' }, identity(crypto.randomUUID()))
  return host.engine.saveTaskPlan(created.task.id, { expected_version: created.task.version, steps: planSteps,
    ...(withScope ? { execution: { ...scope, runtime: 'agent_profiles' as const } } : {}) }, identity(crypto.randomUUID()))
}
async function render(id: string) {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><TaskConversation key={id} id={id} compose /></PanelProvider>))
  await flush()
}
function request(id = 'native-operation'): NativeRequest {
  return { id, ticket_id: 'work-one', assignment_id: 'attempt-one', method: 'item/commandExecution/requestApproval', params: { command: 'node verify.mjs', cwd: scope.working_directory }, state: 'pending', created_at: new Date().toISOString() }
}
beforeEach(() => {
  localStorage.clear()
  host = clusterHost(); native = []; posts = []; loseReceipt = false
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers), body = init.body ? JSON.parse(String(init.body)) : undefined
    if (init.method === 'POST') posts.push({ path, body, key: headers.get('idempotency-key') })
    if (path.includes('/native-requests/') && path.endsWith('/respond')) {
      const id = path.split('/native-requests/')[1]!.split('/')[0]!
      const item = native.find(item => item.id === id)!
      item.state = 'answered'
      return new Response(JSON.stringify({ answered: id }), { status: 200 })
    }
    const response = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(headers.entries()))
    if ((init.method ?? 'GET') === 'GET' && /\/task-groups\/[^/?]+(?:\?.*)?$/.test(path)) response.body.native_requests = native
    if (loseReceipt && init.method === 'POST') { loseReceipt = false; throw new TypeError('lost receipt') }
    return new Response(JSON.stringify(response.body), { status: response.status, headers: { 'content-type': 'application/json' } })
  })
})
afterEach(() => { act(() => root.unmount()); container.remove(); host.close(); Reflect.deleteProperty(document, 'hidden'); vi.unstubAllGlobals() })

it('does not advertise an independent check for a verifier with no upstream or reused result', async () => {
  const detail = planned('单独核查', true, [{ ...steps[0]!, role: 'verifier' }])
  await render(detail.task.id)
  expect(dialog()?.textContent).toContain('本轮未安排独立验收。')
})

it('approves the reviewed plan and frozen execution scope with one confirmation and one request', async () => {
  const detail = planned(), id = detail.task.id
  await render(id)
  expect(dialog()?.getAttribute('aria-label')).toBe('总控请求确认计划与执行范围')
  expect(dialog()?.textContent).toContain('核查材料')
  expect(dialog()?.textContent).toContain('本轮未安排独立验收。')
  expect(dialog()?.textContent).toContain('保留 Strength=0 和 null')
  expect(dialog()?.textContent).toContain(detail.plan!.hash)
  expect(host.store.cluster.approvals.list(id)).toEqual([])
  expect(dialog()?.textContent).toContain(detail.envelope!.hash)
  expect(dialog()?.textContent).toContain(scope.working_directory)
  expect(host.engine.taskGroup(id, 'local-owner').grant).toBeUndefined()
  await click('确认计划并开始执行')
  const final = host.engine.taskGroup(id, 'local-owner')
  expect(final.approvals.map(item => item.stage)).toEqual(['plan', 'execution'])
  expect(final.grant?.scope.working_directory).toBe(scope.working_directory)
  expect(final.grant?.scope.network_access).toBe(false)
  expect(dialog()).toBeNull()
  expect(posts.filter(item => item.path.endsWith('/approvals'))).toHaveLength(1)
  expect(posts[0]!.body).toMatchObject({ target_hash: detail.plan!.hash, execution_hash: detail.envelope!.hash })
})

it('prepares a legacy scope before the single combined confirmation without granting any authority', async () => {
  const detail = planned('旧计划', false), id = detail.task.id
  await render(id)
  expect(dialog()?.getAttribute('aria-label')).toBe('总控请求准备执行范围')
  expect(dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(true)
  const field = [...dialog()!.querySelectorAll('label')].find(item => item.textContent?.startsWith('工作目录'))!.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, scope.working_directory)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => dialog()!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))); await flush()
  expect(dialog()?.getAttribute('aria-label')).toBe('总控请求确认计划与执行范围')
  expect(dialog()?.textContent).toContain(scope.working_directory)
  expect(dialog()?.textContent).toContain('native')
  expect(host.engine.taskGroup(id, 'local-owner').envelope?.network_access).toBe(true)
  expect(host.engine.taskGroup(id, 'local-owner').grant).toBeUndefined()
  expect(host.store.cluster.approvals.list(id)).toEqual([])
  await click('确认计划并开始执行')
  const final = host.engine.taskGroup(id, 'local-owner')
  expect(final.approvals.map(item => item.stage)).toEqual(['plan', 'execution'])
  expect(final.grant?.scope.working_directory).toBe(scope.working_directory)
  expect(dialog()).toBeNull()
  expect(posts.filter(item => item.path.endsWith('/approvals'))).toHaveLength(1)
})

it('keeps a dismissed request in the chat and does not reopen it on every poll', async () => {
  const detail = planned(); await render(detail.task.id); await click('稍后处理')
  await refresh(); expect(dialog()).toBeNull()
  expect(document.querySelector('[aria-label="群聊待确认请求"]')?.textContent).toContain('总控请求确认计划与执行范围')
  expect(posts).toEqual([])
  await click('查看请求'); expect(dialog()?.textContent).toContain(detail.plan!.hash)
  await click('退回修改')
  expect(host.engine.taskGroup(detail.task.id, 'local-owner').task.stage).toBe('planning')
  expect(host.store.cluster.approvals.list(detail.task.id)[0]?.decision).toBe('reject')
})

it('freezes the reviewed plan when another client publishes a new version', async () => {
  const detail = planned(); await render(detail.task.id)
  const revised = host.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: [{ ...steps[0]!, title: '新计划内容' }], execution: { ...scope, runtime: 'agent_profiles' } }, identity('revise'))
  await refresh()
  expect(dialog()?.textContent).toContain(detail.plan!.hash)
  expect(dialog()?.textContent).not.toContain(revised.plan!.hash)
  expect(dialog()?.textContent).toContain('任务版本或请求已变化')
  expect(button('确认计划并开始执行').disabled).toBe(true)
  await click('确认计划并开始执行'); expect(posts).toEqual([])
  await click('稍后处理')
  expect(dialog()?.textContent).toContain(revised.plan!.hash)
  await click('确认计划并开始执行')
  expect(host.store.cluster.approvals.list(detail.task.id)[0]?.target_hash).toBe(revised.plan!.hash)
})

it('uses the original idempotency key after a lost approval receipt', async () => {
  const detail = planned(); await render(detail.task.id); loseReceipt = true
  await click('确认计划并开始执行')
  expect(dialog()?.querySelector('[role="alert"]')).toBeTruthy()
  await click('确认计划并开始执行')
  expect(posts).toHaveLength(2); expect(posts[0]!.key).toBe(posts[1]!.key)
  expect(host.store.cluster.approvals.list(detail.task.id)).toHaveLength(2)
})

it.each(['approve', 'reject'] as const)('opens a new native request during polling and sends %s to that exact request', async decision => {
  const detail = planned(), task = host.store.cluster.groups.get(detail.task.id)!
  task.stage = 'running'; host.store.cluster.groups.save(task)
  await render(task.id); expect(dialog()).toBeNull()
  native.push(request()); await refresh()
  expect(dialog()?.getAttribute('aria-label')).toBe('总控请求操作权限')
  expect(dialog()?.textContent).toContain('node verify.mjs')
  expect(JSON.parse(dialog()!.querySelector('pre')!.textContent!).cwd).toBe(scope.working_directory)
  await click(decision === 'approve' ? '允许本次操作' : '拒绝')
  expect(posts).toHaveLength(1)
  expect(posts[0]).toMatchObject({ path: `/orchestrator/api/task-groups/${task.id}/native-requests/native-operation/respond`, body: { expected_version: task.version, decision } })
  expect(dialog()).toBeNull()
  native.push(request('next-operation')); await refresh()
  expect(dialog()).toBeTruthy(); expect(button('允许本次操作').disabled).toBe(false)
})

it('waits for master question wording and replies through the existing request', async () => {
  const detail = planned(), task = host.store.cluster.groups.get(detail.task.id)!
  task.stage = 'running'; host.store.cluster.groups.save(task)
  native.push({ ...request(), method: 'item/tool/requestUserInput', params: { questions: [{ id: 'condition', options: [{ label: '7 天' }] }] }, communication: { state: 'pending' } })
  await render(task.id)
  expect(dialog()?.textContent).toContain('总控正在整理')
  native[0]!.communication = { state: 'ready', reply: '请确认龄期', questions: [{ id: 'condition', question: '实验龄期' }] }
  await refresh()
  expect(button('回复总控').disabled).toBe(true)
  const field = dialog()!.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '7 天')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click('回复总控')
  expect(posts[0]!.body).toEqual({ expected_version: task.version, decision: 'approve', answers: { condition: ['7 天'] } })
})

it.each(['expired', 'cancelled'] as const)('removes a native dialog when the request becomes %s', async reason => {
  const detail = planned(), task = host.store.cluster.groups.get(detail.task.id)!
  task.stage = 'running'; host.store.cluster.groups.save(task); native.push(request())
  await render(task.id); expect(dialog()).toBeTruthy()
  if (reason === 'expired') native[0]!.state = 'expired'
  else { task.stage = 'cancelled'; host.store.cluster.groups.save(task) }
  await refresh(); expect(dialog()).toBeNull(); expect(posts).toEqual([])
})

it('unlocks the inbox when a request expires while its response is still in flight', async () => {
  const detail = planned(), task = host.store.cluster.groups.get(detail.task.id)!
  task.stage = 'running'; host.store.cluster.groups.save(task); native.push(request())
  let finish!: () => void
  const fetch = globalThis.fetch
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path.endsWith('/native-requests/native-operation/respond')) {
      await new Promise<void>(resolve => { finish = resolve })
      return new Response(JSON.stringify({ error: '请求已过期' }), { status: 409 })
    }
    return fetch(path, init)
  })
  await render(task.id); await click('允许本次操作')
  expect(button('稍后处理').disabled).toBe(true)
  native[0]!.state = 'expired'; await refresh()
  expect(dialog()).toBeTruthy()
  await act(async () => finish()); await flush()
  expect(dialog()).toBeNull()
  native.push(request('next-operation')); await refresh()
  expect(button('允许本次操作').disabled).toBe(false)
})

it('disables decisions while the latest task cannot be refreshed', async () => {
  const detail = planned(); await render(detail.task.id)
  const fetch = globalThis.fetch
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (new URL(path, 'http://localhost').pathname.endsWith(`/task-groups/${detail.task.id}`)) throw new TypeError('offline')
    return fetch(path, init)
  })
  await refresh()
  expect(dialog()?.textContent).toContain('刷新失败')
  expect(button('确认计划并开始执行').disabled).toBe(true)
  await click('确认计划并开始执行'); expect(posts).toEqual([])
})

it('replaces pending dialogs when the user switches conversations without answering either task', async () => {
  const first = planned('第一任务'), second = planned('第二任务')
  await render(first.task.id); expect(dialog()?.textContent).toContain('第一任务')
  await render(second.task.id)
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  expect(dialog()?.textContent).toContain('第二任务'); expect(dialog()?.textContent).not.toContain('第一任务')
  await click('退回修改')
  expect(host.store.cluster.approvals.list(first.task.id)).toEqual([])
  expect(host.store.cluster.approvals.list(second.task.id)).toHaveLength(1)
})

it('opens the request in the main Agent conversation without duplicate legacy approval controls', async () => {
  const detail = planned()
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage projectId="fixture-project" /></PanelProvider>)); await flush()
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-recent-commands button')!.click()); await flush()
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  expect(dialog()?.textContent).toContain(detail.plan!.hash)
  expect(button('审阅并确认', document)).toBeUndefined()
  expect(posts).toEqual([])
})
it.each(['ask', 'auto', 'full'] as const)('selects %s for the entire new workflow from the main composer', async mode => {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage projectId="fixture-project" /></PanelProvider>)); await flush()
  await act(async () => document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.click())
  const trigger = document.querySelector<HTMLButtonElement>('[aria-label="工作流操作权限"]')!
  await act(async () => trigger.click()); await flush()
  const options = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
  expect(options.map(item => item.textContent)).toEqual(['请求批准', '帮我批准', '完全访问权限'])
  await act(async () => options[['ask', 'auto', 'full'].indexOf(mode)]!.click())
  const field = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '仅测试新工作流权限选项')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))); await flush()
  expect(posts.find(item => item.path.endsWith('/meetings'))?.body.permission_mode).toBe(mode)
  expect(host.store.cluster.groups.list()).toHaveLength(0)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '自检')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))); await flush()
  expect(posts.find(item => item.path.endsWith('/task-groups'))?.body.permission_mode).toBe(mode)
  const task = host.store.cluster.groups.list()[0]!
  expect(task.permission_mode).toBe(mode)
  expect(host.engine.taskGroup(task.id, 'local-owner').grant).toBeUndefined()
})
it('keeps the draft while keyboard navigation and dismissal of the compact permission menu change no authorization', async () => {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage /></PanelProvider>)); await flush()
  const field = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '保留这个草稿')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const trigger = document.querySelector<HTMLButtonElement>('[aria-label="工作流操作权限"]')!
  expect(trigger.classList.contains('fc-context-chip')).toBe(true)
  expect(document.querySelector('select[aria-label="工作流操作权限"]')).toBeNull()
  await act(async () => trigger.click()); await flush()
  expect(document.activeElement?.getAttribute('aria-checked')).toBe('true')
  await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
  expect(document.activeElement?.textContent).toBe('帮我批准')
  await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(document.querySelector('[role="menu"]')).toBeNull(); expect(document.activeElement).toBe(trigger)
  expect(trigger.textContent).toBe('请求批准')
  await act(async () => trigger.click()); await flush()
  await act(async () => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })))
  expect(document.querySelector('[role="menu"]')).toBeNull(); expect(field.value).toBe('保留这个草稿')
  expect(posts).toEqual([]); expect(host.store.cluster.groups.list()).toEqual([])
})
