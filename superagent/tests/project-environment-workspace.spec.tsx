// @vitest-environment jsdom
/** User-selected environments are scoped to one project and survive reopening the workspace. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { PanelProvider } from '../src/client/provider.tsx'
import { ProjectWorkbench } from '../src/client/project-workbench.tsx'
import { clusterHost } from './fixtures/cluster.ts'
import { environmentCatalog } from '../src/cluster/project-environment.ts'
import type { T } from '../src/client/text.ts'

vi.mock('../src/cluster/project-environment.ts', async original => ({ ...await original<typeof import('../src/cluster/project-environment.ts')>(), environmentCatalog: vi.fn() }))
vi.mock('../src/cluster/runtime-usage.ts', () => ({ runtimeUsage: vi.fn().mockRejectedValue(new Error('isolated usage fixture')) }))
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root | undefined, container: HTMLDivElement | undefined, host: ReturnType<typeof clusterHost> | undefined
afterEach(() => { act(() => root?.unmount()); container?.remove(); host?.close(); vi.unstubAllGlobals(); vi.resetAllMocks() })
const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function click(name: string) {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === name || item.getAttribute('aria-label') === name)!
  expect(button).toBeTruthy(); await act(async () => button.click()); await flush()
}
async function select(label: string, value: string) {
  const control = [...document.querySelectorAll('label')].find(item => item.childNodes[0]?.textContent === label)!.querySelector('select')!
  await act(async () => { control.value = value; control.dispatchEvent(new Event('change', { bubbles: true })) }); await flush()
}
it('lets the owner choose Conda then Docker, displays unavailable saved selections, and reloads the persisted value', async () => {
  host = clusterHost()
  const conda = { kind: 'conda' as const, executable: process.execPath, prefix: 'E:\\Ancona\\envs\\fixture' }
  const docker = { kind: 'docker' as const, executable: process.execPath, container_id: 'a'.repeat(64), directory: '/workspace' }
  vi.mocked(environmentCatalog).mockResolvedValue({ conda: { available: true, detail: '', environments: [{ label: 'fixture-conda', value: conda }] }, docker: { available: true, detail: '', containers: [{ label: 'fixture-docker', value: docker }] } })
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const result = await host!.request(init.method ?? 'GET', input, init.body, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { 'content-type': 'application/json' } })
  })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  const render = async () => { await act(async () => root!.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><ProjectWorkbench /></PanelProvider>)); await flush() }
  await render(); await vi.waitFor(() => expect(document.body.textContent).toContain('测试项目'))
  await click('测试项目 · 执行环境'); await select('环境类型', 'conda')
  await vi.waitFor(() => expect(document.body.textContent).toContain('fixture-conda'))
  await select('Conda 环境', JSON.stringify(conda)); await click('保存执行环境')
  expect(host.store.cluster.projects.get('fixture-project')?.environment).toEqual(conda)
  await select('环境类型', 'docker'); await select('Docker 容器', JSON.stringify(docker)); await click('保存执行环境')
  expect(host.store.cluster.projects.get('fixture-project')?.environment).toEqual(docker)
  await click('Agent 对话'); await click('测试项目 · 执行环境')
  expect(document.querySelector<HTMLSelectElement>('label select')?.value).toBe('docker')
  vi.mocked(environmentCatalog).mockRejectedValue(new Error('Docker service unavailable'))
  await click('刷新环境列表'); await vi.waitFor(() => expect(document.body.textContent).toContain('Docker service unavailable'))
  expect(host.store.cluster.projects.get('fixture-project')?.environment).toEqual(docker)
})
