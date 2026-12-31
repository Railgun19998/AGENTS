// @vitest-environment jsdom
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PanelProvider, usePanel } from '../src/client/provider.tsx'
import { PermissionSelect, usePermissionDraft } from '../src/client/workflow-permissions.tsx'
import { WorkspacePage } from '../src/client/workspace.tsx'
import { MeetingNavigation, MeetingsPage } from '../src/client/meetings.tsx'
import { ClusterPage } from '../src/client/cluster.tsx'
import type { T } from '../src/client/text.ts'
import { clusterHost } from './fixtures/cluster.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement
function Composer({ projectId }: { projectId?: string }) {
  const permissions = usePermissionDraft(projectId), { call } = usePanel()
  return <><PermissionSelect {...permissions} disabled={permissions.blocked} />
    {permissions.error && <p role="alert">{permissions.error}</p>}
    <button disabled={permissions.blocked} onClick={() => void call('POST task-groups', {
      body: { goal: '仅检查新工作流的权限快照', project_id: projectId, permission_mode: permissions.value }, idempotency_key: 'new-workflow',
    })}>创建工作流</button></>
}
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function render(projectId?: string) {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><Composer projectId={projectId} /></PanelProvider>)); await flush()
}
async function reload() { await act(async () => root.render(<div />)); await render() }
const trigger = () => document.querySelector<HTMLButtonElement>('[aria-label="工作流操作权限"]')!
async function choose(label: string) {
  await act(async () => trigger().click()); await flush()
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find(item => item.textContent === label)!.click())
}
beforeEach(() => {
  localStorage.clear(); host = clusterHost()
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const response = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(response.body), { status: response.status, headers: { 'content-type': 'application/json' } })
  })
})
afterEach(() => { act(() => root.unmount()); container.remove(); host.close(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

it.each([['ask', '请求批准'], ['auto', '帮我批准'], ['full', '完全访问权限']] as const)('remembers %s after a page reload and submits that mode for a new workflow', async (mode, label) => {
  await render(); await choose(label); await reload()
  expect(trigger().textContent).toBe(label)
  expect(host.store.cluster.groups.list()).toEqual([])
  expect((await host.request('GET', 'harness-settings')).body.permission_mode).toBe('ask')
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === '创建工作流')!.click()); await flush()
  const task = host.store.cluster.groups.list()[0]!
  expect(task.permission_mode).toBe(mode)
  expect(host.engine.taskGroup(task.id, 'local-owner').grant).toBeUndefined()
})

it('gives newly saved settings precedence over a remembered choice and preserves existing workflow permissions', async () => {
  const existing = host.engine.createTaskGroup({ title: '既有工作流', goal: '保留既有权限', permission_mode: 'auto' }, { actor: 'local-owner', idempotency_key: 'existing' })
  await render(); await choose('完全访问权限')
  const current = (await host.request('GET', 'harness-settings')).body
  expect((await host.request('PUT', 'harness-settings', { expected_version: current.version, proxy: current.proxy, lan_port: current.lan_port, permission_mode: 'ask' },
    { 'idempotency-key': 'save-default-again' })).status).toBe(200)
  await reload()
  expect(trigger().textContent).toBe('请求批准')
  expect(host.store.cluster.groups.get(existing.task.id)!.permission_mode).toBe('auto')
})

it.each(['invalid-json', JSON.stringify({ mode: 'invalid-mode', settings_version: 0 })])('falls back to the saved default for invalid browser storage: %s', async stored => {
  localStorage.setItem('orchestrator.workflow-permission', stored)
  await render()
  expect(trigger().textContent).toBe('请求批准')
  expect(trigger().disabled).toBe(false)
})

it('persists permissions per project, independently of ordinary chat drafts and later Harness changes', async () => {
  const first = 'fixture-project', second = 'another-project'
  host.store.cluster.projects.add({ id: second, name: '另一个项目', owner: 'local-owner', created_at: new Date().toISOString() })
  await render(); await choose('完全访问权限')
  const unbound = localStorage.getItem('orchestrator.workflow-permission')
  await render(first)
  expect(trigger().textContent).toBe('请求批准')
  expect(trigger().title).toMatch(/沿用全局默认权限.*所有 Agent.*已批准/)
  await choose('帮我批准'); await flush()
  expect(trigger().textContent).toBe('帮我批准')
  expect(host.store.cluster.projects.get(first)).toMatchObject({ permission_mode: 'auto', permission_version: 1 })
  expect(localStorage.getItem('orchestrator.workflow-permission')).toBe(unbound)
  await render(second)
  expect(trigger().textContent).toBe('请求批准')
  expect(host.store.cluster.projects.get(second)?.permission_mode).toBeUndefined()
  await render()
  expect(trigger().textContent).toBe('完全访问权限')
  const current = (await host.request('GET', 'harness-settings')).body
  expect((await host.request('PUT', 'harness-settings', { expected_version: current.version,
    proxy: current.proxy, lan_port: current.lan_port, permission_mode: 'full' }, { 'idempotency-key': 'change-default' })).status).toBe(200)
  await act(async () => root.render(<div />))
  localStorage.clear()
  await render(first)
  expect(trigger().textContent).toBe('帮我批准')
  await render(second)
  expect(trigger().textContent).toBe('完全访问权限')
  await choose('完全访问权限'); await flush()
  expect(host.store.cluster.projects.get(second)).toMatchObject({ permission_mode: 'full', permission_version: 1 })
  expect(host.store.cluster.groups.list()).toEqual([])
})

it('does not overwrite a concurrent permission edit or show the failed selection as active', async () => {
  await render('fixture-project')
  const saved = await host.request('PUT', 'projects/fixture-project/permission', { expected_version: 0, permission_mode: 'auto' },
    { 'idempotency-key': 'other-window' })
  expect(saved.status).toBe(200)
  await choose('完全访问权限'); await flush()
  expect(trigger().textContent).toBe('帮我批准')
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('项目操作权限已变化')
  expect(host.store.cluster.projects.get('fixture-project')).toMatchObject({ permission_mode: 'auto', permission_version: 1 })
  await choose('请求批准'); await flush()
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(host.store.cluster.projects.get('fixture-project')).toMatchObject({ permission_mode: 'ask', permission_version: 2 })
})

it('shares the pending and acknowledged permission across composers before polling, blocking sends until saved', async () => {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
    <Composer projectId="fixture-project" /><Composer projectId="fixture-project" />
  </PanelProvider>))
  await flush()
  const call = globalThis.fetch, gate = Promise.withResolvers<void>()
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    if (init.method === 'PUT') await gate.promise
    return call(path, init)
  })
  await choose('帮我批准')
  expect([...container.querySelectorAll('button')].every(button => button.disabled)).toBe(true)
  expect(host.store.cluster.projects.get('fixture-project')?.permission_mode).toBeUndefined()
  await act(async () => gate.resolve()); await flush()
  expect([...container.querySelectorAll('[aria-label="工作流操作权限"]')].map(el => el.textContent)).toEqual(['帮我批准', '帮我批准'])
  expect([...container.querySelectorAll('button')].every(button => !button.disabled)).toBe(true)
})

it('uses a single project permission in the actual chat, meeting and task creation controls', async () => {
  const project = 'fixture-project'
  const view = async (child: ReactNode) => {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <MeetingNavigation.Provider value={{ room: vi.fn(), runtime: vi.fn() }}>{child}</MeetingNavigation.Provider>
    </PanelProvider>))
    await flush()
  }
  await view(<WorkspacePage projectId={project} />)
  await choose('帮我批准'); await flush()
  await view(<MeetingsPage project={project} />)
  expect(trigger().textContent).toBe('帮我批准')
  await choose('完全访问权限'); await flush()
  await view(<ClusterPage projectId={project} />)
  await act(async () => [...container.querySelectorAll('button')].find(el => el.textContent === '新任务')!.click())
  await flush()
  expect(trigger().textContent).toBe('完全访问权限')
  await choose('请求批准'); await flush()
  await view(<WorkspacePage projectId={project} />)
  expect(trigger().textContent).toBe('请求批准')
  expect(host.store.cluster.projects.get(project)).toMatchObject({ permission_mode: 'ask', permission_version: 3 })
  expect(host.store.cluster.groups.list()).toEqual([])
  expect(localStorage.getItem('orchestrator.workflow-permission')).toBeNull()
})
