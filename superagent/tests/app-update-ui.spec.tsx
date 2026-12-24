// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppUpdateStatus } from '../src/cluster/app-update.ts'
import { zh } from '../src/client/locales.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { ProjectWorkbench } from '../src/client/project-workbench.tsx'
import type { T } from '../src/client/text.ts'
import { AppUpdateSettings } from '../src/client/update-settings.tsx'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const t = ((key: keyof typeof zh) => zh[key] ?? key) as T

let root: Root
let container: HTMLDivElement

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('matchMedia', vi.fn(() => Object.assign(new EventTarget(), { matches: false })))
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
})

it('renders update check, patch hot-update action, and mirror config in Settings', async () => {
  let state: AppUpdateStatus = {
    supported: true,
    repo: 'Railgun19998/AGENTS',
    current_version: '1.3.1',
    runtime_major: 22,
    lockfile_sha256: 'a'.repeat(64),
    config: { mirror_url: '', version: 0 },
    phase: 'idle',
  }

  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (input.endsWith('/app-update') && method === 'GET') return jsonResponse(state)
    if (input.endsWith('/app-update/config') && method === 'PUT') {
      const saved = JSON.parse(String(init?.body))
      state = { ...state, check: undefined, config: { mirror_url: saved.mirror_url, version: saved.expected_version + 1 } }
      return jsonResponse(state)
    }
    if (input.endsWith('/app-update/check') && method === 'POST') {
      state = {
        ...state,
        check: {
          checked_at: '2026-12-20T08:00:00.000Z',
          source: 'GitHub (Railgun19998/AGENTS)',
          latest_version: '1.3.2',
          latest_tag: 'ver1.3.2',
          has_update: true,
          mode: 'patch',
          notes: '支持增量热更新',
          release_url: 'https://github.com/Railgun19998/AGENTS/releases/tag/ver1.3.2',
          patch: { file: 'AGENTS-ver1.3.2-app-patch.zip', url: 'https://github.com/Railgun19998/AGENTS/releases/download/ver1.3.2/AGENTS-ver1.3.2-app-patch.zip', sha256: 'b'.repeat(64), size: 3_500_000 },
        },
      }
      return jsonResponse(state)
    }
    if (input.endsWith('/app-update/apply') && method === 'POST') {
      state = { ...state, phase: 'applying' }
      return jsonResponse(state)
    }
    return jsonResponse({})
  })
  vi.stubGlobal('fetch', fetchMock)

  await act(async () => {
    root.render(<PanelProvider t={t} loadState={false}><AppUpdateSettings /></PanelProvider>)
  })
  expect(container.textContent).toContain('ver1.3.1')

  const checkBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('检查更新'))!
  await act(async () => { checkBtn.click() })
  expect(container.textContent).toContain('发现新版本 ver1.3.2')
  expect(container.textContent).toContain('支持增量热更新')

  const mirror = container.querySelector('input[type="url"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(mirror, 'https://mirror.example/agents')
    mirror.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => { [...container.querySelectorAll('button')].find(btn => btn.textContent === '保存更新源')!.click() })
  expect(container.textContent).toContain('更新源：https://mirror.example/agents')
  expect(container.textContent).toContain('请重新检查更新')
  expect(container.textContent).not.toContain('下载并热更新至')
  await act(async () => { checkBtn.click() })

  const applyBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('下载并热更新至 ver1.3.2'))!
  await act(async () => { applyBtn.click() })
  expect(container.textContent).toContain('正在停止旧服务、应用补丁并重启至 ver1.3.2')
  state = { ...state, phase: 'idle', last_update: { state: 'rolled_back', from_version: '1.3.1', target_version: '1.3.2',
    at: new Date().toISOString(), backup_dir: 'fixture-backup' } }
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(container.textContent).not.toContain('正在停止旧服务')
  expect(container.textContent).toContain('已自动回滚至 ver1.3.1')
  expect(container.textContent).toContain('fixture-backup')
  expect(checkBtn.disabled).toBe(false)
})

it.each(['succeeded', 'failed'] as const)('waits for this update to be verified before reloading (%s)', async outcome => {
  const reload = vi.fn()
  vi.stubGlobal('location', { reload })
  const old = { state: 'succeeded' as const, from_version: '1.3.1', target_version: '1.3.2', at: '2026-12-20T07:12:34Z' }
  let state: AppUpdateStatus = {
    supported: true, repo: 'Railgun19998/AGENTS', current_version: old.from_version, runtime_major: 22,
    lockfile_sha256: null, phase: 'idle', config: { mirror_url: '', version: 0 }, last_update: old,
    check: { checked_at: old.at, source: 'GitHub', latest_tag: 'ver1.3.2', latest_version: old.target_version,
      has_update: true, mode: 'patch', notes: '', release_url: 'https://example.org/release',
      patch: { file: 'patch.zip', url: 'https://example.org/patch.zip', sha256: 'b'.repeat(64), size: 123 } },
  }
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    if (input.endsWith('/app-update/apply')) {
      state = { ...state, phase: 'applying', last_update: { ...old, state: 'applying', at: '2026-12-20T08:00:00Z' } }
    }
    return jsonResponse(state)
  }))
  await act(async () => {
    root.render(<PanelProvider t={t} loadState={false}><AppUpdateSettings /></PanelProvider>)
  })
  await act(async () => { [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('下载并热更新至'))!.click() })
  const poll = async (record: AppUpdateStatus['last_update'], version = old.target_version) => {
    state = { ...state, phase: 'idle', current_version: version, last_update: record,
      check: { ...state.check!, has_update: false, mode: 'up_to_date' } }
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  }
  const final = { ...old, at: '2026-12-20T08:00:45.1234567Z' }
  await poll({ ...final, state: 'verifying' })
  expect(container.textContent).toContain('正在验证新版本')
  await poll(undefined)
  await poll(old)
  await poll({ ...final, at: '2026-12-20T07:59:50Z' })
  await poll({ ...final, target_version: '1.3.3' })
  await poll({ ...final, from_version: '1.3.0' })
  await poll(final, old.from_version)
  expect(reload).not.toHaveBeenCalled()
  expect(container.textContent).toContain('正在停止旧服务')
  expect(container.textContent).not.toMatch(/已成功热更新|已是最新版本/)
  await poll({ ...final, state: outcome }, outcome === 'succeeded' ? old.target_version : old.from_version)
  expect(reload).toHaveBeenCalledTimes(outcome === 'succeeded' ? 1 : 0)
  expect(container.textContent).toContain(outcome === 'succeeded' ? '已成功热更新至 ver1.3.2' : '最近一次更新未完成')
  expect(container.textContent).not.toContain('正在停止旧服务')
  expect(container.querySelector('button')!.disabled).toBe(false)
})

it('shows the clickable update badge beside the local status pill in the sidebar brand header', async () => {
  const fetchMock = vi.fn(async (input: string) => {
    if (input.endsWith('/app-update')) {
      return jsonResponse({
        supported: true,
        repo: 'Railgun19998/AGENTS',
        current_version: '1.3.1',
        runtime_major: 22,
        lockfile_sha256: 'a'.repeat(64),
        config: { mirror_url: '', version: 0 },
        phase: 'idle',
        check: {
          checked_at: '2026-12-20T08:00:00.000Z',
          source: 'GitHub (Railgun19998/AGENTS)',
          latest_version: '1.3.2',
          latest_tag: 'ver1.3.2',
          has_update: true,
          mode: 'patch',
          notes: '新版本说明',
          release_url: 'https://github.com/Railgun19998/AGENTS/releases/tag/ver1.3.2',
        },
      } satisfies AppUpdateStatus)
    }
    if (input.endsWith('/projects')) return jsonResponse([])
    if (input.endsWith('/conversations')) return jsonResponse({ items: [] })
    if (input.endsWith('/agent-profiles')) return jsonResponse([])
    if (input.endsWith('/agent-avatars')) return jsonResponse({ items: {} })
    if (input.includes('/models')) return jsonResponse({ models: [], default_model: '', status: 'available', detail: '' })
    if (input.endsWith('/harness-settings')) return jsonResponse({ version: 1, proxy: { mode: 'environment', url: '', no_proxy: '' }, lan_port: 4179 })
    if (input.endsWith('/qq-bot')) return jsonResponse({ config: { enabled: false, app_id: '', sandbox: false, version: 0 }, secret_configured: false, connection: 'disabled', capabilities: { authentication: 'unknown', c2c: 'unknown', markdown: 'unknown', keyboard: 'unknown', proactive: 'unknown', reference: 'unknown', image_receive: 'unknown', image_send: 'unknown', file_receive: 'unknown', file_send: 'unknown' }, deliveries: [], records: [] })
    return jsonResponse([])
  })
  vi.stubGlobal('fetch', fetchMock)

  await act(async () => {
    root.render(<PanelProvider t={t} loadState={false}><ProjectWorkbench /></PanelProvider>)
  })

  const badge = container.querySelector('.fc-sider-brand .fc-update-badge') as HTMLButtonElement | null
  expect(badge).not.toBeNull()
  expect(badge?.textContent).toBe('有更新')
  expect(badge?.getAttribute('title')).toContain('ver1.3.2')

  const scroll = vi.fn()
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll })
  try {
    await act(async () => { badge!.click() })
    await vi.waitFor(() => expect(scroll.mock.contexts).toContain(container.querySelector('#app-update-settings')))
  } finally {
    if (original) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', original)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  }
  expect(container.querySelector('#app-update-settings')).not.toBeNull()
})
