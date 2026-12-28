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
  sessionStorage.clear()
  vi.stubGlobal('matchMedia', vi.fn(() => Object.assign(new EventTarget(), { matches: false })))
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  localStorage.clear()
  sessionStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const sampleStatus = (): AppUpdateStatus => ({
  supported: true, repo: 'Railgun19998/AGENTS', current_version: '1.3.1', runtime_major: 22,
  lockfile_sha256: null, phase: 'idle', config: { mirror_url: '', version: 0 },
  check: {
    checked_at: new Date().toISOString(), source: 'GitHub', latest_tag: 'ver1.3.2', latest_version: '1.3.2',
    has_update: true, mode: 'patch', notes: '', release_url: 'https://example.org/release',
    patch: { file: 'patch.zip', url: 'https://example.org/patch.zip', sha256: 'b'.repeat(64), size: 123 },
  },
})
const openSettings = () => act(async () => {
  root.render(<PanelProvider t={t} loadState={false}><AppUpdateSettings /></PanelProvider>)
})
const click = (label: string) => act(async () => {
  const scope = document.querySelector('[role="dialog"]') ?? container
  Array.from(scope.querySelectorAll('button')).find(button => button.textContent?.includes(label))!.click()
})
const poll = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')) })

const fullAsset = { file: 'AGENTS-ver1.3.2-windows-x64.zip', url: 'https://example.org/full.zip', sha256: 'c'.repeat(64), size: 240 * 1024 * 1024 }

it('selects the full package over an incompatible patch, polls during download and verifies the restart', async () => {
  vi.useFakeTimers()
  const reload = vi.fn()
  vi.stubGlobal('location', { reload })
  const state = sampleStatus()
  state.check = { ...state.check!, mode: 'full', full: fullAsset, reason: '依赖已变更' }
  let complete!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { complete = resolve })
  const requests: unknown[] = []
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (input.endsWith('/app-update/apply')) {
      requests.push(JSON.parse(String(init?.body)))
      state.phase = 'downloading'
      state.progress = { downloaded: 0, total: fullAsset.size }
      return pending
    }
    return jsonResponse(state)
  })
  await openSettings()
  expect(container.textContent).toContain('下载完整包并升级至 ver1.3.2（240.00 MiB）')
  expect(container.textContent).toContain('备份程序和数据库')
  expect(container.textContent).toContain('保留本地数据')
  expect(container.textContent).toContain('依赖已变更')
  expect(container.querySelector('a')?.href).toBe(fullAsset.url)
  expect(container.textContent).not.toContain('下载并热更新至')
  await click('下载完整包并升级至')
  expect(requests).toEqual([{ target_version: '1.3.2', mode: 'full' }])
  state.progress!.downloaded = fullAsset.size / 2
  await act(async () => { await vi.advanceTimersByTimeAsync(1_200) })
  expect(container.textContent).toContain('正在下载完整包：120.00 MiB / 240.00 MiB（50%）')
  expect([...container.querySelectorAll('button')].every(button => button.disabled)).toBe(true)
  expect(sessionStorage.getItem('agents:pending-update')).toBeNull()
  state.phase = 'applying'
  state.last_update = { run_id: 'full-run', mode: 'full', state: 'applying', from_version: '1.3.1',
    target_version: '1.3.2', at: new Date().toISOString() }
  await act(async () => { complete(jsonResponse(state)) })
  expect(container.textContent).toContain('正在校验并解压完整包')
  await act(async () => { root.render(null) })
  state.last_update.state = 'installing'
  await openSettings()
  expect(container.textContent).toContain('安装完整包并重启至 ver1.3.2')
  state.phase = 'idle'
  state.current_version = '1.3.2'
  state.check = undefined
  state.last_update.state = 'verifying'
  await poll()
  expect(reload).not.toHaveBeenCalled()
  state.last_update.state = 'succeeded'
  await poll()
  expect(reload).toHaveBeenCalledTimes(1)
  expect(container.textContent).toContain('已使用完整包升级至 ver1.3.2')
})

it('enables full-only releases and keeps manual fallback when automatic installation is unavailable', async () => {
  const state = sampleStatus()
  state.check = { ...state.check!, mode: 'full', full: fullAsset, patch: undefined }
  vi.stubGlobal('fetch', async () => jsonResponse(state))
  await openSettings()
  expect(container.textContent).toContain('下载完整包并升级至')
  state.supported = false
  await poll()
  expect(container.textContent).not.toContain('下载完整包并升级至')
  expect(container.querySelector('a')?.href).toBe(fullAsset.url)
  state.supported = true
  state.check = { ...sampleStatus().check!, mode: 'full_required', full: fullAsset }
  await poll()
  expect(container.textContent).not.toMatch(/下载完整包并升级至|下载并热更新至/)
  expect(container.querySelector('a')?.href).toBe(fullAsset.url)
  state.check.full = undefined
  await poll()
  expect(container.querySelector('a')?.href).toBe(state.check.release_url)
})

it('gives a full install ten minutes from its receipt before offering a manual status refresh', async () => {
  vi.useFakeTimers()
  const state = sampleStatus()
  state.last_update = { run_id: 'full-run', mode: 'full', state: 'installing', from_version: '1.3.1',
    target_version: '1.3.2', at: new Date(Date.now() - 595_000).toISOString() }
  vi.stubGlobal('fetch', async () => jsonResponse(state))
  await openSettings()
  expect(container.textContent).toContain('安装完整包并重启至 ver1.3.2')
  await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
  expect(container.textContent).toContain('更新验证超时')
})

it('hides stale up-to-date results on failed checks, including a failed status refresh, and recovers on retry', async () => {
  const state = sampleStatus()
  state.check = { ...state.check!, has_update: false, mode: 'up_to_date' }
  let fail = true, offline = false
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    if (input.endsWith('/app-update/check') && fail) {
      offline = true
      return jsonResponse({ error: '镜像检查失败 HTTP 403' }, 503)
    }
    if (offline) throw new Error('offline')
    return jsonResponse(state)
  }))
  await openSettings()
  expect(container.textContent).toContain('已是最新版本')
  await click('检查更新')
  expect(container.textContent).toContain('镜像检查失败 HTTP 403')
  expect(container.textContent).not.toMatch(/已是最新版本|上次检查/)
  fail = offline = false
  await click('检查更新')
  expect(container.textContent).toContain('已是最新版本')
  expect(container.textContent).not.toContain('镜像检查失败')
  state.error = '自动检查失败'
  await poll()
  expect(container.textContent).toContain('自动检查失败')
  expect(container.textContent).not.toContain('已是最新版本')
})

it('reports the actual source version of a historical rollback independently from the running version', async () => {
  const state = sampleStatus()
  state.last_update = { state: 'rolled_back', from_version: '1.2.0', target_version: '1.3.0', at: new Date().toISOString() }
  vi.stubGlobal('fetch', async () => jsonResponse(state))
  await openSettings()
  expect(container.textContent).toContain('当前版本：ver1.3.1')
  expect(container.textContent).toContain('已自动回滚至 ver1.2.0')
  expect(container.textContent).not.toContain('已自动回滚至 ver1.3.1')
})

it('resumes verification on mount, times out even while disconnected, and accepts a late rollback', async () => {
  vi.useFakeTimers()
  const state = sampleStatus()
  state.current_version = '1.3.2'
  state.last_update = { state: 'verifying', from_version: '1.3.1', target_version: '1.3.2',
    at: new Date(Date.now() - 295_000).toISOString() }
  let offline = false
  vi.stubGlobal('fetch', async () => {
    if (offline) throw new Error('offline')
    return jsonResponse(state)
  })
  await openSettings()
  expect(container.textContent).toContain('正在验证新版本')
  offline = true
  await act(async () => { await vi.advanceTimersByTimeAsync(6_000) })
  expect(container.textContent).toContain('超时')
  expect(container.textContent).not.toMatch(/正在验证新版本|正在停止旧服务|已成功热更新|已是最新版本/)
  offline = false
  state.current_version = '1.3.1'
  state.last_update = { ...state.last_update, state: 'rolled_back', at: new Date().toISOString() }
  await click('重新读取更新状态')
  expect(container.textContent).toContain('已自动回滚至 ver1.3.1')
  expect(container.textContent).not.toContain('超时')
  expect(container.querySelector('button')!.disabled).toBe(false)
})

it('keeps the acknowledged restart across a full remount and ignores an unrelated completion for the same version pair', async () => {
  const reload = vi.fn()
  vi.stubGlobal('location', { reload })
  const state = sampleStatus()
  const record = { state: 'applying' as const, from_version: '1.3.1', target_version: '1.3.2',
    at: new Date().toISOString(), run_id: 'expected' }
  vi.stubGlobal('fetch', async (input: string) => {
    if (input.endsWith('/app-update/apply')) Object.assign(state, { phase: 'applying', last_update: record })
    return jsonResponse(state)
  })
  await openSettings()
  await click('下载并热更新至')
  await act(async () => { root.render(null) })
  state.phase = 'idle'
  state.current_version = '1.3.2'
  const unrelated = { ...record, state: 'succeeded' as const, run_id: 'other' }
  state.last_update = unrelated
  await openSettings()
  expect(container.textContent).toContain('正在停止旧服务')
  expect(reload).not.toHaveBeenCalled()
  state.last_update = { ...record, state: 'succeeded' }
  await poll()
  expect(reload).toHaveBeenCalledTimes(1)
  await act(async () => { root.render(null) })
  await openSettings()
  expect(reload).toHaveBeenCalledTimes(1)
})

it('reloads when the apply response is lost and the next successful poll already has a final receipt', async () => {
  const state = sampleStatus()
  const reload = vi.fn()
  vi.stubGlobal('location', { reload })
  let offline = false
  vi.stubGlobal('fetch', async (input: string) => {
    if (input.endsWith('/app-update/apply')) offline = true
    if (offline) throw new Error('disconnected')
    return jsonResponse(state)
  })
  await openSettings()
  await click('下载并热更新至')
  expect(reload).not.toHaveBeenCalled()
  offline = false
  state.current_version = '1.3.2'
  state.check = undefined
  state.last_update = { from_version: '1.3.1', target_version: '1.3.2', state: 'succeeded', at: new Date().toISOString() }
  await poll()
  expect(reload).toHaveBeenCalledTimes(1)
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
      expect(JSON.parse(String(init?.body))).toEqual({ target_version: '1.3.2' })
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

async function openWorkbench(update: (input: string) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (input: string) => {
    if (input.includes('/app-update')) return update(input)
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
}

const updateDialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="应用更新"]')
async function openUpdateDialog() {
  await click('设置')
  expect(document.querySelector('#app-update-settings')).toBeNull()
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="应用更新"]')!.click())
  expect(updateDialog()?.querySelector('#app-update-settings')).toBeTruthy()
}
async function closeUpdateDialog() {
  await act(async () => updateDialog()!.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click())
  expect(updateDialog()).toBeNull()
}

it('tracks a restart across navigation while the apply request is pending and reloads outside Settings', async () => {
  const state = sampleStatus()
  const reload = vi.fn()
  vi.stubGlobal('location', { reload })
  let confirm!: (response: Response) => void
  const apply = new Promise<Response>(resolve => { confirm = resolve })
  await openWorkbench(input => input.endsWith('/app-update/apply') ? apply : jsonResponse(state))
  await openUpdateDialog()
  await click('下载并热更新至')
  await closeUpdateDialog()
  await click('新聊天')
  expect(document.querySelector('#app-update-settings')).toBeNull()
  const record = { run_id: 'this-update', from_version: '1.3.1', target_version: '1.3.2', at: new Date().toISOString() }
  state.phase = 'applying'
  state.last_update = { ...record, state: 'stopping' }
  await act(async () => { confirm(jsonResponse(state)) })
  expect(container.querySelector('.fc-update-badge')).toBeNull()
  await openUpdateDialog()
  expect(updateDialog()?.textContent).toContain('正在停止旧服务')
  state.phase = 'idle'
  state.current_version = '1.3.2'
  state.check = undefined
  state.last_update = { ...record, state: 'verifying' }
  await closeUpdateDialog()
  await click('新聊天')
  expect(reload).not.toHaveBeenCalled()
  state.last_update = { ...record, state: 'succeeded' }
  await poll()
  expect(reload).toHaveBeenCalledTimes(1)
})

it('clears the workbench badge after a failed check', async () => {
  const state = sampleStatus()
  await openWorkbench(input => input.endsWith('/app-update/check')
    ? jsonResponse({ error: '检查失败' }, 503) : jsonResponse(state))
  expect(container.querySelector('.fc-update-badge')).not.toBeNull()
  await openUpdateDialog()
  await click('检查更新')
  expect(container.querySelector('.fc-update-badge')).toBeNull()
  expect(updateDialog()?.textContent).not.toContain('下载并热更新至')
  expect(updateDialog()?.textContent).toContain('检查失败')
  state.check = { ...state.check!, checked_at: new Date(Date.now() + 10_000).toISOString() }
  await poll()
  expect(container.querySelector('.fc-update-badge')).not.toBeNull()
  expect(updateDialog()?.textContent).not.toContain('检查失败')
})

it('opens the update dialog directly from the sidebar badge, including when already on Settings', async () => {
  const state = sampleStatus()
  await openWorkbench(() => jsonResponse(state))
  const badge = container.querySelector('.fc-sider-brand .fc-update-badge') as HTMLButtonElement | null
  expect(badge).not.toBeNull()
  expect(badge?.textContent).toBe('有更新')
  expect(badge?.getAttribute('title')).toContain('ver1.3.2')

  await act(async () => badge!.click())
  expect(updateDialog()?.querySelector('#app-update-settings')?.textContent).toContain('下载并热更新至 ver1.3.2')
  await closeUpdateDialog()
  expect(container.querySelector('button[aria-label="设置"]')?.getAttribute('aria-current')).toBe('page')
  await act(async () => badge!.click())
  expect(updateDialog()?.querySelector('#app-update-settings')).toBeTruthy()
})
