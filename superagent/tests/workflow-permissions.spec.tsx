// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PanelProvider, usePanel } from '../src/client/provider.tsx'
import { PermissionSelect, usePermissionDraft } from '../src/client/workflow-permissions.tsx'
import type { T } from '../src/client/text.ts'
import { clusterHost } from './fixtures/cluster.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement
function Composer() {
  const permissions = usePermissionDraft(), { call } = usePanel()
  return <><PermissionSelect value={permissions.value} onChange={permissions.onChange} disabled={permissions.blocked} />
    <button disabled={permissions.blocked} onClick={() => void call('POST task-groups', {
      body: { goal: '仅检查新工作流的权限快照', permission_mode: permissions.value }, idempotency_key: 'new-workflow',
    })}>创建工作流</button></>
}
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function render() {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><Composer /></PanelProvider>)); await flush()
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
