// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HarnessSettingsPage } from '../src/client/harness-settings.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import { THEME_KEY } from '../src/client/theme.tsx'
import type { T } from '../src/client/text.ts'
import { clusterHost } from './fixtures/cluster.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, element: HTMLDivElement
const requests: string[] = []
const button = (name: string) => document.querySelector<HTMLButtonElement>('button[aria-label="' + name + '"]')!
const dialog = () => document.querySelector<HTMLElement>('.fc-settings-dialog')!
const click = (item: HTMLElement) => act(async () => { item.focus(); item.click() })
const escape = () => act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
const tab = (shiftKey = false) => act(async () => {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, cancelable: true }))
})
const byText = (label: string) => [...document.querySelectorAll('button')].find(item => item.textContent?.trim() === label)!
const read = async () => (await host.request('GET', 'harness-settings')).body
async function input(field: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(async () => {
  requests.length = 0
  host = clusterHost()
  element = document.createElement('div')
  document.body.append(element)
  root = createRoot(element)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    requests.push((init.method ?? 'GET') + ' ' + path.split('/api/').at(-1))
    const result = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(result.body), { status: result.status })
  })
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}><HarnessSettingsPage /></PanelProvider>))
})
afterEach(() => {
  act(() => root.unmount())
  element.remove()
  host.close()
  vi.unstubAllGlobals()
  localStorage.clear()
  delete document.documentElement.dataset.clusterTheme
  document.documentElement.style.colorScheme = ''
})

it('filters by keywords, mounts one editor and preserves the search and focus on dismissal', async () => {
  expect(element.querySelectorAll('[aria-haspopup="dialog"]')).toHaveLength(9)
  expect(requests.join(' ')).not.toMatch(/qq-bot|auxiliary-settings|runtime-profiles|attachment-drafts/)
  const search = element.querySelector<HTMLInputElement>('input[type="search"]')!
  await input(search, '夜间')
  expect(element.querySelectorAll('.fc-setting')).toHaveLength(1)
  const appearance = button('外观')
  await click(appearance)
  await click(dialog().querySelector('input[value="dark"]')!)
  expect(localStorage.getItem(THEME_KEY)).toBe('dark')
  expect(document.documentElement.dataset.clusterTheme).toBe('dark')
  await escape()
  expect(document.activeElement).toBe(appearance)
  expect(appearance.textContent).toContain('深色')
  expect(search.value).toBe('夜间')
  await input(search, '找不到的条目')
  await click(byText('清空搜索'))
  await click(button('未发送附件'))
  expect(requests.some(path => path.includes('attachment-drafts'))).toBe(true)
  await escape()
  requests.length = 0
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(requests.join(' ')).not.toMatch(/qq-bot|auxiliary-settings|runtime-profiles|attachment-drafts/)
})

it('edits residency independently, accepts zero and restores the built-in defaults', async () => {
  const harness = await read()
  expect(requests.join(' ')).not.toContain('runtime-residency')
  await click(button('运行时驻留'))
  const [minutes, limit] = dialog().querySelectorAll<HTMLInputElement>('input[type="number"]')
  expect([minutes!.min, minutes!.max, limit!.min, limit!.max]).toEqual(['0', '1440', '0', '64'])
  await input(minutes!, '1441')
  expect(byText('保存设置').disabled).toBe(true)
  await input(minutes!, '0')
  await input(limit!, '2')
  await click(byText('保存设置'))
  expect((await host.request('GET', 'runtime-residency')).body).toMatchObject({ idle_seconds: 0, idle_limit: 2, version: 1 })
  await escape()
  await click(button('运行时驻留'))
  expect(dialog().querySelector('input')!.value).toBe('0')
  await click(byText('恢复默认值'))
  expect((await host.request('GET', 'runtime-residency')).body.version).toBe(1)
  await click(byText('保存设置'))
  expect((await host.request('GET', 'runtime-residency')).body).toEqual({ idle_seconds: 900, idle_limit: 4, version: 2, source: 'settings' })
  expect(await read()).toEqual(harness)
})

it('protects permission edits and never overwrites a newer proxy or LAN revision', async () => {
  const before = await read()
  await click(button('工作流操作权限'))
  await click(dialog().querySelector('input[value="auto"]')!)
  await escape()
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2)
  await click(byText('继续编辑'))
  expect(dialog().querySelector<HTMLInputElement>('input[value="auto"]')!.checked).toBe(true)
  await click(byText('保存设置'))
  expect(await read()).toMatchObject({ permission_mode: 'auto', lan_port: before.lan_port, proxy: before.proxy })
  await escape()
  expect(button('工作流操作权限').textContent).toContain('帮我批准')
  await click(button('工作流操作权限'))
  await click(dialog().querySelector('input[value="full"]')!)
  const current = await read()
  await host.request('PUT', 'harness-settings', { expected_version: current.version, proxy: current.proxy, lan_port: 5001 },
    { 'idempotency-key': crypto.randomUUID() })
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(byText('保存设置').disabled).toBe(true)
  await click(byText('放弃修改并读取新设置'))
  expect(dialog().querySelector<HTMLInputElement>('input[value="auto"]')!.checked).toBe(true)
  await escape()
  expect(requests.filter(path => path === 'PUT harness-settings')).toHaveLength(1)
  expect(await read()).toMatchObject({ permission_mode: 'auto', lan_port: 5001 })
})

it('discards unsubmitted QQ credentials only after confirmation and does not keep them mounted', async () => {
  await click(button('QQ 机器人'))
  await input(dialog().querySelector('input[type="password"]')!, 'test-only')
  await click(document.querySelector('.dt-modal-mask')!)
  await click(byText('放弃修改'))
  expect(dialog()).toBeNull()
  expect(document.querySelector('input[type="password"]')).toBeNull()
  await click(button('QQ 机器人'))
  expect(dialog().querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe('')
  expect(requests.filter(path => path.startsWith('PUT'))).toEqual([])
})

it('keeps keyboard focus inside theme choices, collapsed sections and nested confirmations', async () => {
  for (const name of ['外观', 'QQ 机器人']) {
    const entry = button(name)
    await click(entry)
    const last = name === '外观' ? dialog().querySelector('input:checked') : [...dialog().querySelectorAll('summary')].at(-1)
    expect(last).toBeTruthy()
    await tab(true)
    expect(document.activeElement).toBe(last)
    await tab()
    expect(document.activeElement).toBe(dialog().querySelector('.dt-modal-close'))
    await escape()
    expect(document.activeElement).toBe(entry)
  }
  const entry = button('网络代理')
  await click(entry)
  const trigger = dialog().querySelector<HTMLButtonElement>('[role="combobox"]')!
  await click(trigger)
  await escape()
  expect(document.activeElement).toBe(trigger)
  await click(trigger)
  await click(byText('直连'))
  await escape()
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2)
  await escape()
  expect(document.activeElement).toBe(trigger)
  expect(trigger.textContent).toContain('直连')
  await escape()
  await click(byText('放弃修改'))
  expect(document.activeElement).toBe(entry)
  expect((await read()).proxy.mode).toBe('environment')
})
