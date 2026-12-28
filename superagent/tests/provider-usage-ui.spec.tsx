// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProviderUsageControl } from '../src/client/provider-usage.tsx'
import { RuntimeCard } from '../src/client/cluster-profiles.tsx'
import type { ProviderUsage } from '../src/cluster/usage-model.ts'
import type { RuntimeProfile } from '../src/cluster/model.ts'
const { call } = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock('../src/client/provider.tsx', () => ({ usePanel: () => ({ call }) }))
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root, container: HTMLDivElement
const agents = [{ enabled: true, runtime: 'codex_app_server', model: 'native-model' }, { enabled: true, runtime: 'provider_api', model: 'deepseek-fixture' }] as const
const rows: ProviderUsage[] = [
  { id: 'codex', label: 'OpenAI · Codex', runtimes: ['codex_app_server'], models: ['native-model'], kind: 'quota', status: 'available', source: 'Codex · Plus', detail: '', checked_at: '2026-11-29T00:00:00Z', balances: [], limits: [
    { id: '5h', label: '5 小时限额', remaining_percent: 8, resets_at: '2026-11-30T00:00:00Z' }, { id: 'week', label: '每周限额', remaining_percent: 86 }], credits: { balance: '0', unlimited: false } },
  { id: 'deepseek', label: 'DeepSeek', runtimes: ['provider_api'], models: ['deepseek-fixture'], kind: 'balance', status: 'available', source: '按量计费', detail: '', checked_at: '', limits: [], balances: [{ currency: 'CNY', total: '0.00', topped_up: '0.00', granted: '0.00' }] },
  { id: 'claude', label: 'Anthropic · Claude', runtimes: ['claude_cli'], models: [], kind: 'quota', status: 'unavailable', source: '', detail: '请检查登录', checked_at: '', limits: [], balances: [] },
]
const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
const trigger = () => document.querySelector<HTMLButtonElement>('[aria-label="查看模型用量、额度与余额"]')!
it.each([
  [undefined, '连接未检查'],
  ['reachable', '已接通'],
  ['failed', '检测失败'],
  ['available', '入口可用'],
  ['unsupported', '暂不支持此检查'],
] as const)('keeps an integrated runtime badge separate from the %s connection receipt', async (status, label) => {
  const profile: RuntimeProfile = { id: 'dsh', label: 'DeepSeek Harness', status: 'integrated', detail: 'Official native tools',
    entry: { path: 'project/dsh/package.json', source: 'environment', available: true },
    configuration: { version: 0, path: '', model: '', api_key_env: '', ...status ? {
      last_check: { status, detail: 'Saved connection receipt', checked_at: '2026-11-30T00:00:00Z', duration_ms: 100 },
    } : {} } }
  await act(async () => root.render(<RuntimeCard profile={profile} changed={async () => {}} />))
  expect(container.querySelector('.fc-badge')?.textContent).toBe('已接入')
  expect(container.querySelector('[aria-label="连接检测状态"]')?.textContent).toContain(label)
  expect(container.textContent).not.toContain('待接入 / 待验收'); expect(call).not.toHaveBeenCalled()
})
it.each([['dsh', '未安装 / 入口不可用'], ['provider_api', '待配置接入地址']] as const)('shows a missing %s entry independently of an old successful connection receipt', async (id, label) => {
  await act(async () => root.render(<RuntimeCard changed={async () => {}} profile={{ id, label: id, status: 'not_installed', detail: '',
    entry: { path: '', source: 'missing', available: false }, configuration: { version: 0, path: '', model: '', api_key_env: '',
      last_check: { status: 'reachable', detail: 'Old connection result', checked_at: '', duration_ms: 1 } } }} />))
  expect(container.querySelector('.fc-badge')?.textContent).toBe(label)
  expect(container.querySelector('[aria-label="连接检测状态"]')?.textContent).toContain('已接通')
  expect(call).not.toHaveBeenCalled()
})
beforeEach(() => { localStorage.clear(); call.mockReset().mockImplementation(async (route: string) => route === 'GET token-usage'
  ? { date: '2026-11-29', timezone: 'Asia/Hong_Kong', today: { total_tokens: 0 }, cumulative: { total_tokens: 0 }, providers: [] }
  : rows); container = document.createElement('div'); document.body.append(container); root = createRoot(container) })
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks(); vi.useRealTimers() })
async function render(compact = false, team: React.ComponentProps<typeof ProviderUsageControl>['agents'] = agents) {
  await act(async () => root.render(<ProviderUsageControl agents={team} compact={compact} />)); await flush()
}
async function remount() { act(() => root.unmount()); root = createRoot(container); await render() }
const refreshButton = () => [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '刷新')!
it.each([0, 1234])('shows cached token counts (%s) in the closed sidebar while querying only quotas', async total => {
  localStorage.setItem('agents.token-usage.v1', JSON.stringify({ data: { date: '2026-11-29', timezone: 'Asia/Hong_Kong',
    today: { total_tokens: total }, cumulative: { total_tokens: 9876 }, providers: [] }, failed: false, nextQuery: 0 }))
  await render()
  expect(trigger().textContent).toContain(`今日 ${total.toLocaleString('zh-CN')} Token`)
  expect(trigger().textContent).toContain('累计 9,876 Token')
  expect(trigger().textContent).not.toContain('点击查询')
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(call.mock.calls).toEqual([['GET provider-usage']])
})
it('keeps the sidebar summary in sync with refreshed local counts after closing the popover', async () => {
  await render(); await act(async () => trigger().click())
  expect(trigger().textContent).toContain('今日 0 Token')
  call.mockImplementation(async (route: string) => route === 'GET token-usage'
    ? { date: '2026-11-29', timezone: 'Asia/Hong_Kong', today: { total_tokens: 4567 }, cumulative: { total_tokens: 10000 }, providers: [] }
    : rows)
  await act(async () => trigger().click()); await act(async () => trigger().click())
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
  now += 300000
  await act(async () => refreshButton().click()); await flush()
  await act(async () => trigger().click())
  expect(trigger().textContent).toContain('今日 4,567 Token')
  expect(trigger().textContent).toContain('累计 10,000 Token')
  expect(document.querySelector('[role="dialog"]')).toBeNull()
})
it('only divides the ring among enabled agents’ providers and keeps every provider in the popover', async () => {
  await render()
  expect(call.mock.calls).toEqual([['GET provider-usage']])
  expect(trigger().textContent).toContain('使用 2 个提供商')
  expect(trigger().title).toContain('使用 2 个提供商')
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  await act(async () => trigger().click())
  expect([...trigger().querySelectorAll('[data-provider]')].map(row => row.getAttribute('data-provider'))).toEqual(['codex', 'deepseek'])
  expect(trigger().querySelector('[data-provider="deepseek"]')?.getAttribute('transform')).toBe('rotate(90 18 18)')
  const panel = document.querySelector('[role="dialog"]')!
  expect(panel.textContent).toContain('剩余 8%'); expect(panel.textContent).toContain('剩余 86%')
  expect(panel.textContent).toContain('0 credits'); expect(panel.textContent).toContain('¥0.00')
  expect(panel.textContent).toContain('暂时无法查询'); expect(panel.textContent).toContain('请检查登录')
  const tokens = panel.querySelector<HTMLButtonElement>('.fc-usage-switch button:first-child')!
  const quota = panel.querySelector<HTMLButtonElement>('.fc-usage-switch button:last-child')!
  const footer = panel.querySelector('footer')!
  expect(footer.hidden).toBe(true)
  await act(async () => quota.click())
  expect(footer.hidden).toBe(false)
  expect(quota.getAttribute('aria-pressed')).toBe('true')
  expect(panel.querySelectorAll('div:not([hidden]) > section.fc-usage-provider')).toHaveLength(3)
  expect(panel.querySelectorAll('div:not([hidden]) > section.fc-usage-provider progress')).toHaveLength(2)
  await act(async () => tokens.click())
  expect(footer.hidden).toBe(true)
})
it.each([false, true])('tracks agent assignments despite stale saved models, credentials and query failures (compact: %s)', async compact => {
  const data = [{ ...rows[0]!, configured: true }, { ...rows[1]!, configured: true }, { ...rows[2]!, configured: false }]
  localStorage.setItem('agents.provider-usage.v1', JSON.stringify({ data, failed: true, nextQuery: Date.now() + 300000 }))
  const ids = () => [...trigger().querySelectorAll('[data-provider]')].map(item => item.getAttribute('data-provider'))
  const team = [agents[0], agents[0], { enabled: true, runtime: 'claude_cli', model: '' }] as const
  await act(async () => root.render(<ProviderUsageControl agents={undefined} compact={compact} />))
  expect(ids()).toEqual([])
  await render(compact, [...team, { ...agents[1], enabled: false }])
  expect(ids()).toEqual(['codex', 'claude'])
  expect(trigger().querySelector('[data-provider="claude"] title')?.textContent).toContain('额度未知')
  expect(trigger().title).toContain('使用 2 个提供商')
  await render(compact, [...team, agents[1]])
  expect(ids()).toEqual(['codex', 'deepseek', 'claude'])
  await render(compact, team)
  expect(ids()).toEqual(['codex', 'claude'])
  expect(call).not.toHaveBeenCalled()
  await act(async () => trigger().click())
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('DeepSeek')
})
it('includes a shared DeepSeek account once for either runtime and hides it when neither is used', async () => {
  call.mockResolvedValueOnce([{ ...rows[1]!, runtimes: ['provider_api', 'dsh'] }])
  const dsh = { enabled: true, runtime: 'dsh', model: '' } as const
  for (const team of [[dsh], [dsh, agents[1]], [agents[1]]]) {
    await render(false, team)
    expect(trigger().querySelectorAll('[data-provider="deepseek"]')).toHaveLength(1)
  }
  await render(false, [agents[0]])
  expect(trigger().querySelectorAll('[data-provider]')).toHaveLength(0)
  expect(call.mock.calls).toEqual([['GET provider-usage']])
})
it('leaves a neutral ring when no enabled agent uses a discovered provider but keeps the details', async () => {
  call.mockResolvedValueOnce(rows.map(row => ({ ...row, configured: true })))
  await render(false, [{ enabled: true, runtime: 'local_api', model: '' }])
  expect(trigger().querySelectorAll('[data-provider]')).toHaveLength(0)
  expect(trigger().querySelector('.fc-usage-ring > circle[r="13"]')).toBeTruthy()
  await act(async () => trigger().click())
  expect(document.querySelectorAll('.fc-usage-providers .fc-usage-provider')).toHaveLength(3)
})
it('closes on Escape with focus restoration, and on outside pointer input', async () => {
  await render(); await act(async () => trigger().click())
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(document.activeElement).toBe(trigger())
  await act(async () => trigger().click())
  await act(async () => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })))
  expect(trigger().getAttribute('aria-expanded')).toBe('false')
})
it('refreshes on request and keeps the last successful readings visibly stale if the host fails', async () => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
  await render(); await act(async () => trigger().click())
  now += 300000
  call.mockRejectedValueOnce(new Error('offline'))
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '刷新')!.click()); await flush()
  expect(call.mock.calls.filter(([route]) => route === 'GET provider-usage')).toHaveLength(2)
  expect(document.body.textContent).toContain('当前显示上次查询结果'); expect(document.body.textContent).toContain('剩余 8%')
})
const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
const quotaCalls = () => call.mock.calls.filter(([route]) => route === 'GET provider-usage').length
it('labels the last good readings and both timestamps, restores them on remount and clears the warning on recovery', async () => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
  const checked_at = rows[0]!.checked_at, failed_at = '2026-11-29T00:05:00Z'
  const stale = { status: 'stale', detail: '额度查询超时。', checked_at, failed_at } as const
  const data: ProviderUsage[] = [
    { ...rows[0]!, ...stale, limits: [{ ...rows[0]!.limits[0]!, remaining_percent: 42 }] },
    { ...rows[1]!, ...stale },
    { ...rows[2]!, status: 'unconfigured', detail: '当前使用 API 计费。' },
  ]
  call.mockResolvedValueOnce(data)
  await render(); await remount()
  expect(quotaCalls()).toBe(1)
  const ring = trigger().querySelector('[data-provider="codex"]')!
  expect(ring.querySelector('title')?.textContent).toContain('上次结果 · 剩余 42%')
  expect(ring.querySelector('circle:last-of-type')?.getAttribute('stroke-width')).toBe('2')
  expect(trigger().getAttribute('aria-description')).toContain('刷新失败，显示上次结果')
  expect(trigger().querySelector('svg text')?.textContent).toBe('!')
  await act(async () => trigger().click())
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-usage-switch button:last-child')!.click())
  const codex = document.querySelector('[aria-label="OpenAI · Codex额度信息"]')!
  expect(codex.textContent).toContain('刷新失败')
  expect(codex.textContent).toContain(stale.detail)
  expect(codex.textContent).toContain('上次成功查询')
  expect([...codex.querySelectorAll('time')].map(item => item.dateTime)).toEqual([failed_at, checked_at])
  expect(codex.textContent).not.toContain('更新于')
  expect(codex.textContent).toContain('剩余 42%')
  expect(codex.textContent).toContain('0 credits')
  expect(document.querySelector('[aria-label="DeepSeek额度信息"]')?.textContent).toContain('¥0.00')
  const claude = document.querySelector('[aria-label="Anthropic · Claude额度信息"]')!
  expect(claude.textContent).toContain('未配置订阅账号')
  expect(claude.textContent).toContain('当前使用 API 计费。')
  expect(claude.textContent).not.toContain('暂时无法查询')
  now += 299999; await act(async () => refreshButton().click())
  expect(quotaCalls()).toBe(1)
  now += 1; await act(async () => refreshButton().click())
  expect(quotaCalls()).toBe(2)
  expect(codex.textContent).toContain('剩余 8%')
  expect(codex.textContent).toContain('更新于')
  expect(codex.textContent).not.toContain('刷新失败')
  expect(trigger().querySelector('svg text')).toBeNull()
  expect(trigger().hasAttribute('aria-description')).toBe(false)
})
it('never adds old quota to an unavailable provider just because it has the same id', async () => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
  await render(); await act(async () => trigger().click())
  now += 300000
  call.mockResolvedValueOnce([{ ...rows[2]!, id: 'codex', label: 'OpenAI · Codex', runtimes: ['codex_app_server'] }])
  await act(async () => refreshButton().click())
  const codex = document.querySelector('[aria-label="OpenAI · Codex额度信息"]')!
  expect(codex.textContent).toContain('暂时无法查询')
  expect(codex.querySelector('progress')).toBeNull()
  expect(codex.textContent).not.toContain('credits')
  expect(trigger().querySelector('[data-provider="codex"] title')?.textContent).toContain('额度未知')
})
it.each([{ failed_at: 'invalid' }, { checked_at: '', failed_at: '2026-11-29T00:05:00Z' }, {}])('ignores stale snapshots with missing or invalid timestamps (%j)', async fields => {
  const data = [{ ...rows[0]!, status: 'stale', ...fields }]
  localStorage.setItem('agents.provider-usage.v1', JSON.stringify({ data, failed: false, nextQuery: Date.now() + 300000 }))
  await render()
  expect(quotaCalls()).toBe(1)
  expect(trigger().querySelector('svg text')).toBeNull()
})
it('refreshes the closed sidebar every five minutes from completion and stops on unmount', async () => {
  vi.useFakeTimers()
  await act(async () => root.render(<ProviderUsageControl agents={agents} />))
  expect(call.mock.calls).toEqual([['GET provider-usage']])
  await advance(299999)
  expect(quotaCalls()).toBe(1)
  let finish!: (value: ProviderUsage[]) => void
  call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await advance(1)
  expect(quotaCalls()).toBe(2)
  await advance(310000)
  expect(quotaCalls()).toBe(2)
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(document.querySelector('[data-provider="codex"] title')?.textContent).toContain('8%')
  await act(async () => finish([{ ...rows[0]!, limits: [{ ...rows[0]!.limits[0]!, remaining_percent: 42 }] }]))
  expect(document.querySelector('[data-provider="codex"] title')?.textContent).toContain('42%')
  await advance(299999)
  expect(quotaCalls()).toBe(2)
  await advance(1)
  expect(quotaCalls()).toBe(3)
  expect(call).toHaveBeenCalledTimes(3)
  act(() => root.render(null))
  await advance(300000)
  await act(async () => document.dispatchEvent(new Event('visibilitychange')))
  expect(quotaCalls()).toBe(3)
})
it('uses the remaining persisted cooldown and retries a failed background refresh five minutes later', async () => {
  vi.useFakeTimers()
  localStorage.setItem('agents.provider-usage.v1', JSON.stringify({ data: rows, failed: false, nextQuery: Date.now() + 1234 }))
  call.mockRejectedValueOnce(new Error('offline'))
  await act(async () => root.render(<ProviderUsageControl agents={agents} />))
  await advance(1233)
  expect(call).not.toHaveBeenCalled()
  await advance(1)
  expect(quotaCalls()).toBe(1)
  expect(JSON.parse(localStorage.getItem('agents.provider-usage.v1')!)).toMatchObject({ data: rows, failed: true })
  await advance(299999)
  expect(quotaCalls()).toBe(1)
  await advance(1)
  expect(quotaCalls()).toBe(2)
  expect(JSON.parse(localStorage.getItem('agents.provider-usage.v1')!).failed).toBe(false)
})
it('catches up once after suspension and shares the request with open and refresh', async () => {
  vi.useFakeTimers()
  await act(async () => root.render(<ProviderUsageControl agents={agents} />))
  const resume = () => act(async () => document.dispatchEvent(new Event('visibilitychange')))
  await resume()
  expect(quotaCalls()).toBe(1)
  vi.setSystemTime(Date.now() + 301000)
  let finish!: (value: ProviderUsage[]) => void
  call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await resume()
  expect(quotaCalls()).toBe(2)
  await act(async () => trigger().click())
  await resume()
  expect(document.body.textContent).toContain('刷新中')
  expect(document.body.textContent).toContain('剩余 8%')
  await act(async () => finish(rows))
  await act(async () => refreshButton().click())
  expect(quotaCalls()).toBe(2)
})
it('refreshes the compact rail without a click and preserves the cached readings and cooldown', async () => {
  await render(true)
  expect(trigger().querySelector('.fc-usage-ring')).toBeTruthy()
  expect(trigger().querySelector('span')?.className).toBe('fc-sr-only')
  expect(call.mock.calls).toEqual([['GET provider-usage']])
  await act(async () => trigger().click()); await flush()
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('剩余 8%')
  const count = () => call.mock.calls.filter(([route]) => route === 'GET provider-usage').length
  expect(count()).toBe(1)
  await act(async () => trigger().click()); await act(async () => trigger().click())
  await act(async () => refreshButton().click()); await flush()
  expect(count()).toBe(1)
})
it.each([false, true])('restores persisted readings and refreshes on opening at the cooldown boundary (compact: %s)', async compact => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
  await render(compact); await act(async () => trigger().click())
  expect(JSON.parse(localStorage.getItem('agents.provider-usage.v1')!).data).toEqual(rows)
  call.mockClear(); act(() => root.unmount()); root = createRoot(container); await render(compact)
  expect(document.querySelectorAll('[data-provider]')).toHaveLength(2)
  expect(call).not.toHaveBeenCalled()
  now += 299999
  await act(async () => trigger().click())
  expect(document.body.textContent).toContain('剩余 8%')
  expect(call.mock.calls.filter(([route]) => route === 'GET provider-usage')).toHaveLength(0)
  await act(async () => trigger().click())
  now += 1
  call.mockImplementation(async (route: string) => route === 'GET provider-usage'
    ? [{ ...rows[0], limits: [{ ...rows[0]!.limits[0]!, remaining_percent: 42 }] }, ...rows.slice(1)]
    : { date: '2026-11-29', timezone: 'Asia/Hong_Kong', today: { total_tokens: 0 }, cumulative: { total_tokens: 0 }, providers: [] })
  await act(async () => trigger().click())
  expect(call.mock.calls.filter(([route]) => route === 'GET provider-usage')).toHaveLength(1)
  expect(document.body.textContent).toContain('剩余 42%')
  expect(document.body.textContent).not.toContain('剩余 8%')
  expect(document.body.textContent).toContain('每 5 分钟自动刷新额度')
  await act(async () => refreshButton().click())
  expect(call.mock.calls.filter(([route]) => route === 'GET provider-usage')).toHaveLength(1)
})
it('restores cooldowns and failed refresh feedback after remount while preserving zero balances', async () => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
  await render(); await act(async () => trigger().click())
  now += 300000
  call.mockImplementation(async (route: string) => { if (route === 'GET provider-usage') throw new Error('offline'); return { providers: [], today: { total_tokens: 0 }, cumulative: { total_tokens: 0 } } })
  await act(async () => refreshButton().click())
  call.mockClear(); await remount(); await act(async () => trigger().click())
  expect(document.body.textContent).toContain('当前显示上次查询结果')
  expect(document.body.textContent).toContain('¥0.00')
  now += 299999; await act(async () => refreshButton().click())
  expect(call.mock.calls.filter(([route]) => route === 'GET provider-usage')).toHaveLength(0)
  await act(async () => trigger().click())
  now += 1; await act(async () => trigger().click())
  expect(call.mock.calls.filter(([route]) => route === 'GET provider-usage')).toHaveLength(1)
})
it('shares a pending request across remounts and persists its result even if the initiating view was removed', async () => {
  let resolve!: (value: ProviderUsage[]) => void
  const request = new Promise<ProviderUsage[]>(yes => { resolve = yes })
  call.mockImplementation((route: string) => route === 'GET provider-usage' ? request : Promise.resolve({ providers: [], today: { total_tokens: 0 }, cumulative: { total_tokens: 0 } }))
  await render(); await act(async () => trigger().click())
  await remount(); await act(async () => trigger().click())
  expect(call.mock.calls.filter(([route]) => route === 'GET provider-usage')).toHaveLength(1)
  await act(async () => resolve(rows))
  expect(document.body.textContent).toContain('剩余 8%')
  await remount(); expect(document.querySelectorAll('[data-provider]')).toHaveLength(2)
})
it.each(['{broken', JSON.stringify({ data: [{ ...rows[0], limits: [{}] }], failed: false, nextQuery: 0 })])('ignores invalid stored readings: %s', async stored => {
  localStorage.setItem('agents.provider-usage.v1', stored)
  await render(); expect(call.mock.calls).toEqual([['GET provider-usage']])
  await act(async () => trigger().click())
  expect(document.body.textContent).toContain('剩余 8%')
})
it('keeps readings and the current-view cooldown usable when browser storage cannot be written', async () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
  await render(); await act(async () => trigger().click())
  expect(document.body.textContent).toContain('剩余 8%')
  await act(async () => refreshButton().click())
  expect(call.mock.calls.filter(([route]) => route === 'GET provider-usage')).toHaveLength(1)
})
it('coalesces repeated clicks during a slow request and throttles retries after an HTTP failure', async () => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
  let reject!: (error: Error) => void
  const request = new Promise<ProviderUsage[]>((_resolve, no) => { reject = no })
  call.mockImplementation((route: string) => route === 'GET provider-usage' ? request : Promise.resolve({ providers: [], today: { total_tokens: 0 }, cumulative: { total_tokens: 0 } }))
  await render(); await act(async () => trigger().click())
  now += 600000
  await act(async () => trigger().click()); await act(async () => trigger().click())
  const count = () => call.mock.calls.filter(([route]) => route === 'GET provider-usage').length
  expect(count()).toBe(1)
  await act(async () => reject(new Error('offline')))
  expect(document.body.textContent).toContain('额度查询失败')
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '重试')!.click())
  expect(count()).toBe(1)
  now += 300000
  call.mockImplementation(async (route: string) => route === 'GET provider-usage' ? rows : { providers: [], today: { total_tokens: 0 }, cumulative: { total_tokens: 0 } })
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '重试')!.click())
  expect(count()).toBe(2); expect(document.body.textContent).toContain('剩余 8%')
})
it('handles empty and initial failure states without inventing full or zero quota', async () => {
  call.mockResolvedValueOnce([]); await render(); await act(async () => trigger().click())
  expect(document.body.textContent).toContain('尚未接入模型提供商')
  expect(document.querySelectorAll('[data-provider]')).toHaveLength(0)
})
it('shows the current CLI email and plan inside its saved connection configuration, and refreshes identity', async () => {
  call.mockResolvedValue({ status: 'available', email: 'signed-in@example.com', plan: 'plus', auth_method: 'chatgpt', detail: '当前 CLI 登录账号。', checked_at: '' })
  await act(async () => root.render(<RuntimeCard changed={async () => {}} profile={{ id: 'codex_app_server', label: 'Codex', status: 'unverified', detail: '', configuration: { version: 0, path: '', model: '', api_key_env: '' } }} />))
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-profile-toggle')!.click()); await flush()
  expect(document.querySelector('[aria-label="当前接入账号"]')?.textContent).toContain('signed-in@example.com')
  expect(document.body.textContent).toContain('plus · chatgpt')
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '刷新账号')!.click()); await flush()
  expect(call).toHaveBeenLastCalledWith('GET runtime-profiles/:id/account', { id: 'codex_app_server', query: { refresh: '1' } })
})
it('shows the cached account immediately on reopening and never polls on a timer or visibility change', async () => {
  const profile: RuntimeProfile = { id: 'antigravity_cli', label: 'Antigravity', status: 'integrated', detail: '',
    configuration: { version: 0, path: 'saved-agy.exe', model: '', api_key_env: '' } }
  call.mockResolvedValue({ status: 'available', email: 'cached@example.com', plan: 'Google AI Pro', detail: '', checked_at: '2026-12-12T00:00:00Z' })
  await act(async () => root.render(<RuntimeCard profile={profile} changed={async () => {}} />))
  const toggle = () => container.querySelector<HTMLButtonElement>('.fc-profile-toggle')!
  await act(async () => toggle().click()); await flush()
  vi.useFakeTimers()
  await act(async () => { await vi.advanceTimersByTimeAsync(300000); document.dispatchEvent(new Event('visibilitychange')) })
  expect(call).toHaveBeenCalledTimes(1)
  await act(async () => toggle().click())
  call.mockImplementation(() => new Promise(() => {}))
  await act(async () => toggle().click())
  const account = container.querySelector('[aria-label="当前接入账号"]')!
  expect(account.textContent).toContain('cached@example.com'); expect(account.textContent).not.toContain('正在读取 CLI 登录账号')
})
it('keeps the cached account visible when a refresh request fails and replaces it on confirmed logout', async () => {
  call.mockResolvedValue({ status: 'available', email: 'cached@example.com', detail: '', checked_at: '2026-12-12T00:00:00Z' })
  await act(async () => root.render(<RuntimeCard changed={async () => {}} profile={{ id: 'codex_app_server', label: 'Codex', status: 'integrated', detail: '' }} />))
  await act(async () => container.querySelector<HTMLButtonElement>('.fc-profile-toggle')!.click()); await flush()
  const refresh = () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '刷新账号')!
  call.mockRejectedValueOnce(new Error('private transport error'))
  await act(async () => refresh().click()); await flush()
  expect(container.textContent).toContain('cached@example.com'); expect(container.textContent).toContain('刷新失败')
  expect(container.textContent).not.toContain('private transport error')
  call.mockResolvedValueOnce({ status: 'logged_out', detail: '当前 CLI 未登录账号。', checked_at: '2026-12-12T01:00:00Z' })
  await act(async () => refresh().click()); await flush()
  expect(container.textContent).toContain('未登录'); expect(container.textContent).not.toContain('cached@example.com')
})
it('restores the account after a full remount and drops it when the resolved CLI entry changes', async () => {
  const profile: RuntimeProfile = { id: 'antigravity_cli', label: 'Antigravity', status: 'integrated', detail: '',
    entry: { path: 'old-agy.exe', source: 'path', available: true } }
  call.mockResolvedValue({ status: 'available', email: 'old@example.com', detail: '', checked_at: '2026-12-12T00:00:00Z' })
  await act(async () => root.render(<RuntimeCard profile={profile} changed={async () => {}} />))
  await act(async () => container.querySelector<HTMLButtonElement>('.fc-profile-toggle')!.click()); await flush()
  act(() => root.unmount()); root = createRoot(container)
  let finish!: (value: unknown) => void
  call.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await act(async () => root.render(<RuntimeCard profile={profile} changed={async () => {}} />))
  await act(async () => container.querySelector<HTMLButtonElement>('.fc-profile-toggle')!.click())
  expect(container.textContent).toContain('old@example.com')
  call.mockResolvedValue({ status: 'available', email: 'new@example.com', detail: '', checked_at: '2026-12-12T01:00:00Z' })
  await act(async () => root.render(<RuntimeCard profile={{ ...profile, entry: { ...profile.entry!, path: 'new-agy.exe' } }} changed={async () => {}} />))
  await flush()
  await act(async () => finish({ status: 'available', email: 'late-old@example.com', detail: '', checked_at: '' }))
  expect(container.textContent).toContain('new@example.com'); expect(container.textContent).not.toContain('old@example.com')
})
it('ignores malformed account storage and still reads the saved CLI entry', async () => {
  localStorage.setItem('agents.runtime-account.v1.antigravity_cli', '{broken')
  call.mockResolvedValue({ status: 'available', email: 'valid@example.com', detail: '', checked_at: '' })
  await act(async () => root.render(<RuntimeCard changed={async () => {}} profile={{ id: 'antigravity_cli', label: 'Antigravity', status: 'integrated', detail: '' }} />))
  await act(async () => container.querySelector<HTMLButtonElement>('.fc-profile-toggle')!.click()); await flush()
  expect(container.textContent).toContain('valid@example.com')
})
const agyAgent = (model: string, enabled = true) => ({ runtime: 'antigravity_cli' as const, model, enabled })
const agyRow: ProviderUsage = {
  ...rows[0]!, id: 'antigravity', label: 'Google · Antigravity', runtimes: ['antigravity_cli'],
  models: ['claude-opus-5-5-high'], source: 'Antigravity CLI', limits: [
    { id: 'gemini-weekly', label: 'Gemini Models · 每周限额', remaining_percent: 87.5 },
    { id: 'gemini-5h', label: 'Gemini Models · 5 小时限额', remaining_percent: 82.9 },
    { id: '3p-weekly', label: 'Claude and GPT models · 每周限额', remaining_percent: 52.3 },
    { id: '3p-5h', label: 'Claude and GPT models · 5 小时限额', remaining_percent: 100 },
  ],
}
function expectAgyFill(percent: number) {
  const segment = trigger().querySelector('[data-provider="antigravity"]')!
  const lengths = [...segment.querySelectorAll('circle')].map(circle => parseFloat(circle.getAttribute('stroke-dasharray')!))
  expect(100 * lengths[1]! / lengths[0]!).toBeCloseTo(percent)
  expect(segment.querySelector('title')?.textContent).toContain(`${percent}%`)
}
it('uses only enabled AGY model groups for the ring while retaining all four cached quota windows', async () => {
  localStorage.setItem('agents.provider-usage.v1', JSON.stringify({ data: [rows[0], agyRow], failed: false, nextQuery: Date.now() + 300000 }))
  const gemini = [agents[0], agyAgent('gemini-4-neon-high'), agyAgent('gemini-helium-xhigh')]
  await render(false, [...gemini, agyAgent('claude-opus-5-5-high', false)])
  expectAgyFill(82.9)
  expect(trigger().querySelector('[data-provider="antigravity"] title')?.textContent).toContain('Gemini')
  await act(async () => trigger().click())
  const details = document.querySelector('[aria-label="Google · Antigravity额度信息"]')!
  expect([...details.querySelectorAll('progress')].map(bar => bar.value)).toEqual([87.5, 82.9, 52.3, 100])
  await render(false, [...gemini, agyAgent('claude-sonnet-5-5-high')])
  expectAgyFill(52.3)
  await render(false, gemini)
  expectAgyFill(82.9)
  expect(call.mock.calls.filter(([route]) => route === 'GET provider-usage')).toHaveLength(0)
})
it.each(['claude-opus-5-5-medium', 'gpt-oss-120b'])('excludes exhausted Gemini quota when AGY only runs %s', async model => {
  call.mockResolvedValueOnce([{ ...agyRow, limits: agyRow.limits.map(limit => limit.id === 'gemini-weekly' ? { ...limit, remaining_percent: 0 } : limit) }])
  await render(true, [agyAgent(model), agyAgent('gemini-4-hydrogen-high', false)])
  expectAgyFill(52.3)
  await render(true, [agyAgent('gemini-4-hydrogen-high')])
  expectAgyFill(0)
})
it('keeps the conservative minimum if any enabled AGY model is unresolved', async () => {
  call.mockResolvedValueOnce([agyRow])
  for (const model of ['', 'unknown-model']) {
    await render(false, [agyAgent('gemini-helium-high'), agyAgent(model)])
    expectAgyFill(52.3)
    expect(trigger().querySelector('[data-provider="antigravity"] title')?.textContent).toContain('全部模型组')
  }
})
it('shows the scope of the fallback when the selected AGY quota group is missing', async () => {
  call.mockResolvedValueOnce([{ ...agyRow, limits: agyRow.limits.slice(2) }])
  await render(false, [agyAgent('gemini-helium-high')])
  expectAgyFill(52.3)
  expect(trigger().querySelector('[data-provider="antigravity"] title')?.textContent).toContain('全部模型组')
})
it('recognizes native AGY group labels even with opaque bucket IDs', async () => {
  call.mockResolvedValueOnce([{ ...agyRow, limits: agyRow.limits.map((limit, index) => ({ ...limit, id: String(index) })) }])
  await render(false, [agyAgent('gemini-4-carbon-high')])
  expectAgyFill(82.9)
})
it('renders AGY quota groups, real zero credits, partial failure and its current CLI account', async () => {
  call.mockResolvedValueOnce([{ id: 'antigravity', label: 'Google · Antigravity', runtimes: ['antigravity_cli'], models: [], kind: 'quota', status: 'available',
    source: 'Antigravity CLI', detail: '模型组限额已读取，AI Credits 暂时无法查询。', checked_at: '', balances: [],
    limits: [{ id: 'gemini', label: 'Gemini Models · 每周限额', remaining_percent: 97.36 }, { id: '3p', label: 'Claude and GPT models · 5 小时限额', remaining_percent: 0 }] }])
  await render(); await act(async () => trigger().click())
  expect(document.body.textContent).toContain('Gemini Models · 每周限额'); expect(document.body.textContent).toContain('剩余 97.4%')
  expect(document.body.textContent).toContain('Claude and GPT models · 5 小时限额'); expect(document.body.textContent).toContain('剩余 0%')
  expect(document.body.textContent).toContain('Credits 暂时无法查询')
  call.mockResolvedValue({ status: 'available', email: 'agy@example.com', plan: 'Google AI Pro', detail: '来自 CLI 启动信息', checked_at: '' })
  await act(async () => root.render(<RuntimeCard changed={async () => {}} profile={{ id: 'antigravity_cli', label: 'Antigravity', status: 'unverified', detail: '' }} />))
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-profile-toggle')!.click()); await flush()
  expect(document.querySelector('[aria-label="当前接入账号"]')?.textContent).toContain('agy@example.com')
  expect(document.body.textContent).toContain('Google AI Pro')
})
