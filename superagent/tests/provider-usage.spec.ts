import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { codexUsage, claudeUsage, deepseekUsage, agyUsage, agyCredits, runtimeUsage } from '../src/cluster/runtime-usage.ts'
import { codexAccount, claudeAccount, runtimeAccount } from '../src/cluster/runtime-account.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { fetch } from 'undici'
import { agyMetadataCommand, agyMetadataReader, agyAccountBanner, AgyMetadataError } from '../src/cluster/agy-metadata.ts'

vi.mock('../src/cluster/runtime-entry.ts', () => ({ runtimeEntry: (id: string, path = '') => ({ path: path || `fixture-${id}`, source: 'path', available: id !== 'antigravity_cli' || !!path }) }))
vi.mock('../src/cluster/runtime-usage.ts', async original => ({ ...await original<typeof import('../src/cluster/runtime-usage.ts')>(), runtimeUsage: vi.fn() }))
vi.mock('../src/cluster/runtime-account.ts', async original => ({ ...await original<typeof import('../src/cluster/runtime-account.ts')>(), runtimeAccount: vi.fn() }))
vi.mock('undici', async original => ({ ...await original<typeof import('undici')>(), fetch: vi.fn() }))
vi.mock('../src/cluster/agy-metadata.ts', async original => ({ ...await original<typeof import('../src/cluster/agy-metadata.ts')>(), agyMetadataCommand: vi.fn(), agyMetadataReader: vi.fn(), agyAccountBanner: vi.fn() }))
let host: ReturnType<typeof clusterHost>
const balance = { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }] }
const reading = { limits: [{ id: '5h', label: '5 小时限额', remaining_percent: 8 }], balances: [], source: 'fixture' }
const identity = (key: string) => ({ actor: 'local-owner', idempotency_key: key })
beforeEach(() => { host = clusterHost(); vi.mocked(runtimeUsage).mockReset().mockResolvedValue(reading); vi.mocked(runtimeAccount).mockReset().mockResolvedValue({ status: 'available', email: 'account@example.com', plan: 'plus', detail: '', checked_at: '' }) })
afterEach(() => { host.close(); vi.restoreAllMocks(); vi.unstubAllEnvs() })

it('reads every Codex bucket without duplicating the legacy bucket, retaining zero and reset times', () => {
  const primary = { usedPercent: 92, windowDurationMins: 300, resetsAt: 1796000000 }
  const bucket = { limitId: 'codex', primary, secondary: { usedPercent: 100, windowDurationMins: 10080 }, planType: 'plus', credits: { balance: '0', unlimited: false } }
  const result = codexUsage({ rateLimits: bucket, rateLimitsByLimitId: { codex: bucket, spark: { limitName: 'Spark', primary: { ...primary, usedPercent: 0 } } } })
  expect(result.limits.map(limit => limit.remaining_percent)).toEqual([8, 0, 100])
  expect(result.limits[0]).toMatchObject({ label: 'Codex · 5 小时限额', resets_at: new Date(1796000000000).toISOString() })
  expect(result.limits[1]?.label).toContain('每周限额')
  expect(result.credits).toEqual({ balance: '0', unlimited: false })
})
it('retains Claude shared and model-specific windows without inventing missing windows', () => {
  expect(claudeUsage({ five_hour: { utilization: 10, resets_at: null }, seven_day: null,
    seven_day_sonnet: { utilization: 42, resets_at: '2026-12-01T00:00:00Z' } }).limits).toEqual([
    { id: 'five_hour', label: '5 小时限额', remaining_percent: 90, resets_at: undefined },
    { id: 'seven_day_sonnet', label: 'Sonnet · 每周限额', remaining_percent: 58, resets_at: '2026-12-01T00:00:00.000Z' },
  ])
})
it('retains AGY model groups, zero and fractional quota, and omits epoch reset sentinels', () => {
  const result = agyUsage({ groups: [{ name: 'Gemini Models', buckets: [
    { id: 'weekly', window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-06T00:00:00Z' },
    { id: '5h', window: '5h', remaining_fraction: 0.8945, reset_time: '1970-01-01T00:00:00Z' },
  ] }, { name: 'Claude and GPT models', buckets: [{ id: 'third-party', window: 'weekly', remaining_fraction: 1 }] }] })
  expect(result.limits.map(item => item.remaining_percent)).toEqual([0, 89.45, 100])
  expect(result.limits[0]).toMatchObject({ label: 'Gemini Models · 每周限额', resets_at: '2026-12-06T00:00:00.000Z' })
  expect(result.limits[1]?.resets_at).toBeUndefined(); expect(result.limits[2]?.label).toContain('Claude and GPT models')
  expect(agyCredits({ remaining_credits: 0 })).toEqual({ unlimited: false, balance: '0' })
  for (const value of [null, {}, { groups: [] }, { groups: [{ name: 'group', buckets: [{ id: 'one', remaining_fraction: null }] }] }]) expect(() => agyUsage(value)).toThrow()
  for (const value of [null, { remaining_credits: '0' }, { remaining_credits: -1 }]) expect(() => agyCredits(value)).toThrow()
})
it('includes a configured AGY source in the existing quota endpoint and keeps its errors specific', async () => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
  const settings = new ClusterSettings(host.store)
  settings.saveRuntime('antigravity_cli', { expected_version: 0, path: 'configured-agy.exe', model: '', api_key_env: '' }, identity('agy'))
  expect((await settings.usage()).find(row => row.id === 'antigravity')).toMatchObject({ configured: true, status: 'available', kind: 'quota', limits: reading.limits })
  expect(runtimeUsage).toHaveBeenCalledWith({ type: 'agy', path: 'configured-agy.exe' }, expect.anything())
  vi.mocked(runtimeUsage).mockRejectedValue(new Error('private-diagnostic'))
  now += 300000
  const row = (await settings.usage(true)).find(row => row.id === 'antigravity')!
  expect(row).toMatchObject({ configured: true, status: 'unavailable', limits: [] }); expect(row.detail).toContain('Antigravity'); expect(JSON.stringify(row)).not.toContain('private-diagnostic')
})
it('starts AGY quota and credits together after a single CLI check', async () => {
  const actual = await vi.importActual<typeof import('../src/cluster/runtime-usage.ts')>('../src/cluster/runtime-usage.ts')
  const gate = Promise.withResolvers<void>(), proxy = { mode: 'direct' as const, url: '', no_proxy: '' }
  const read = vi.fn(async (command: 'usage' | 'credits') => {
    await gate.promise
    if (command === 'credits') return { remaining_credits: 0 }
    return { groups: [{ name: 'account group', buckets: [{ id: 'limit', window: 'weekly', remaining_fraction: 0 }] }] }
  })
  vi.mocked(agyMetadataReader).mockClear().mockResolvedValueOnce(read)
  const result = actual.runtimeUsage({ type: 'agy', path: 'selected-agy.exe' }, proxy)
  try {
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    expect(agyMetadataReader).toHaveBeenCalledExactlyOnceWith('selected-agy.exe', proxy)
    expect(read).toHaveBeenCalledWith('usage'); expect(read).toHaveBeenCalledWith('credits')
  } finally { gate.resolve() }
  expect(await result).toMatchObject({ limits: [{ remaining_percent: 0 }], credits: { balance: '0' } })
})
it.each(['failed', 'invalid'])('preserves AGY quota on %s credits without forwarding CLI diagnostics', async outcome => {
  const actual = await vi.importActual<typeof import('../src/cluster/runtime-usage.ts')>('../src/cluster/runtime-usage.ts')
  vi.mocked(agyMetadataReader).mockResolvedValueOnce(async command => {
    if (command === 'usage') return { groups: [{ name: 'account group', buckets: [{ id: 'limit', window: '5h', remaining_fraction: 1 }] }] }
    if (outcome === 'failed') throw new Error('private-diagnostic')
    return { remaining_credits: 'private-diagnostic' }
  })
  const partial = await actual.runtimeUsage({ type: 'agy', path: 'selected-agy.exe' }, { mode: 'direct', url: '', no_proxy: '' })
  expect(partial.limits[0]?.remaining_percent).toBe(100); expect(partial.credits).toBeUndefined(); expect(partial.detail).toContain('Credits 暂时无法查询')
  expect(JSON.stringify(partial)).not.toContain('private-diagnostic')
})
it('requires AGY quota even when credits succeed and handles failures of both commands', async () => {
  const actual = await vi.importActual<typeof import('../src/cluster/runtime-usage.ts')>('../src/cluster/runtime-usage.ts')
  for (const failCredits of [false, true]) {
    vi.mocked(agyMetadataReader).mockResolvedValueOnce(async command => {
      if (command === 'usage') throw new Error('quota failed')
      if (failCredits) throw new Error('credits failed')
      return { remaining_credits: 10 }
    })
    await expect(actual.runtimeUsage({ type: 'agy', path: 'selected-agy.exe' }, { mode: 'direct', url: '', no_proxy: '' })).rejects.toThrow('quota failed')
  }
})
it('returns the configured AGY account and handles logged-out and old versions without launching a terminal', async () => {
  const actual = await vi.importActual<typeof import('../src/cluster/runtime-account.ts')>('../src/cluster/runtime-account.ts')
  vi.mocked(agyMetadataCommand).mockResolvedValueOnce({ groups: [] })
  vi.mocked(agyAccountBanner).mockReset().mockResolvedValueOnce({ email: 'agy@example.com', plan: 'Google AI Pro' })
  const proxy = { mode: 'direct' as const, url: '', no_proxy: '' }
  expect(await actual.runtimeAccount('antigravity_cli', 'selected-agy.exe', proxy)).toMatchObject({ status: 'available', email: 'agy@example.com', plan: 'Google AI Pro' })
  expect(agyAccountBanner).toHaveBeenCalledWith('selected-agy.exe', proxy)
  for (const status of ['logged_out', 'unsupported'] as const) {
    vi.mocked(agyAccountBanner).mockClear(); vi.mocked(agyMetadataCommand).mockRejectedValueOnce(new AgyMetadataError(status, 'safe public detail'))
    expect((await actual.runtimeAccount('antigravity_cli', 'selected-agy.exe', proxy)).status).toBe(status)
    expect(agyAccountBanner).not.toHaveBeenCalled()
  }
})
it('keeps currency, decimal precision and real zero balances separate from percentages', () => {
  expect(deepseekUsage(balance).balances[0]).toEqual({ currency: 'CNY', total: '110.00', granted: '10.00', topped_up: '100.00' })
  expect(deepseekUsage({ is_available: false, balance_infos: [{ currency: 'USD', total_balance: '0.00', granted_balance: '0', topped_up_balance: '0' }] }).balances[0]?.total).toBe('0.00')
  expect(() => deepseekUsage({})).toThrow()
  expect(() => codexUsage({ rateLimits: { primary: { usedPercent: null } } })).toThrow()
  expect(() => claudeUsage({ five_hour: { utilization: '0' } })).toThrow()
})
it('distinguishes auto-discovered CLIs from enabled agent selections without repeating quota queries', async () => {
  const settings = new ClusterSettings(host.store)
  const initial = await settings.usage()
  expect(initial.map(row => [row.id, row.configured])).toEqual([['codex', false], ['claude', false]])
  const { id, version, ...fields } = settings.agents().find(agent => agent.id === 'analyst')!
  const assigned = settings.saveAgent(id, { ...fields, runtime: 'claude_cli', expected_version: version }, identity('select-claude'))
  expect((await settings.usage()).find(row => row.id === 'claude')).toMatchObject({ configured: true, models: [] })
  settings.saveAgent(id, { ...fields, runtime: 'claude_cli', enabled: false, expected_version: assigned.version }, identity('disable-claude'))
  expect((await settings.usage()).find(row => row.id === 'claude')?.configured).toBe(false)
  expect(runtimeUsage).toHaveBeenCalledTimes(2)
})
it('shows connected providers only and enforces 300 seconds even for explicit refresh', async () => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
  const settings = new ClusterSettings(host.store)
  const [first, second] = await Promise.all([settings.usage(), settings.usage(true)])
  expect(first.map(row => row.id)).toEqual(['codex', 'claude']); expect(second).toEqual(first)
  expect(runtimeUsage).toHaveBeenCalledTimes(2)
  await settings.usage(); expect(runtimeUsage).toHaveBeenCalledTimes(2)
  now += 299999
  await settings.usage(true); expect(runtimeUsage).toHaveBeenCalledTimes(2)
  now += 1
  await settings.usage(true); expect(runtimeUsage).toHaveBeenCalledTimes(4)
  expect(host.store.cluster.groups.list()).toHaveLength(0)
})
it('coalesces slow queries and starts the cooldown after completion, including failed queries', async () => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  vi.mocked(runtimeUsage).mockImplementation(async () => { await gate; throw new Error('offline') })
  const settings = new ClusterSettings(host.store), first = settings.usage()
  now += 600000
  const second = settings.usage(true)
  expect(runtimeUsage).toHaveBeenCalledTimes(2)
  release()
  expect(await second).toEqual(await first)
  now += 299999
  await settings.usage(true); expect(runtimeUsage).toHaveBeenCalledTimes(2)
  now += 1
  await settings.usage(true); expect(runtimeUsage).toHaveBeenCalledTimes(4)
})
it('groups the same DeepSeek credential across API and DSH, but preserves separate accounts', async () => {
  const settings = new ClusterSettings(host.store)
  settings.saveRuntime('provider_api', { expected_version: 0, path: 'https://api.deepseek.com/v1', model: 'deepseek-fixture', api_key_env: 'DEEPSEEK_API_KEY', api_key: 'sk-fixture-account' }, identity('api'))
  settings.saveRuntime('dsh', { expected_version: 0, path: '', model: 'dsh-fixture', api_key_env: 'DEEPSEEK_API_KEY' }, identity('dsh'))
  const same = (await settings.usage()).filter(row => row.kind === 'balance')
  expect(same).toHaveLength(1); expect(same[0]?.runtimes).toEqual(['provider_api', 'dsh'])
  expect(same[0]?.configured).toBe(true)
  expect(same[0]?.models).toEqual(['deepseek-fixture', 'dsh-fixture'])
  vi.stubEnv('OTHER_DEEPSEEK_KEY', 'sk-other-fixture')
  settings.saveRuntime('dsh', { expected_version: 1, path: '', model: 'dsh-fixture', api_key_env: 'OTHER_DEEPSEEK_KEY' }, identity('dsh-other'))
  expect((await settings.usage()).filter(row => row.kind === 'balance')).toHaveLength(2)
})
it('keeps failures and unsupported APIs visible without exposing diagnostics or claiming empty quota', async () => {
  vi.mocked(runtimeUsage).mockRejectedValue(new Error('secret-sk-raw-diagnostic'))
  const settings = new ClusterSettings(host.store)
  settings.saveRuntime('provider_api', { expected_version: 0, path: 'https://other.example/v1', model: 'custom', api_key_env: '' }, identity('other'))
  const rows = await settings.usage()
  expect(rows.find(row => row.id === 'provider_api')).toMatchObject({ configured: true, status: 'unsupported', limits: [], balances: [] })
  expect(rows.find(row => row.id === 'codex')).toMatchObject({ status: 'unavailable', limits: [] })
  expect(JSON.stringify(rows)).not.toContain('secret-sk')
})
it('expires usage caches after completion and re-reads changed provider credentials', async () => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
  const settings = new ClusterSettings(host.store)
  await settings.usage(); now += 300000; await settings.usage()
  expect(runtimeUsage).toHaveBeenCalledTimes(4)
  settings.saveRuntime('provider_api', { expected_version: 0, path: 'https://api.deepseek.com', model: 'fixture', api_key_env: 'DEEPSEEK_API_KEY', api_key: 'sk-first' }, identity('key1'))
  await settings.usage()
  settings.saveRuntime('provider_api', { expected_version: 1, path: 'https://api.deepseek.com', model: 'fixture', api_key_env: 'DEEPSEEK_API_KEY', api_key: 'sk-second' }, identity('key2'))
  await settings.usage()
  expect(runtimeUsage).toHaveBeenCalledTimes(6)
})
it('queries the official DeepSeek balance URL with a server-only key and never follows redirects', async () => {
  const actual = await vi.importActual<typeof import('../src/cluster/runtime-usage.ts')>('../src/cluster/runtime-usage.ts')
  vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(balance)) as never)
  expect((await actual.runtimeUsage({ type: 'deepseek', path: 'https://api.deepseek.com/v1/', key: 'fixture-secret' }, { mode: 'direct', url: '', no_proxy: '' })).balances[0]?.total).toBe('110.00')
  expect(fetch).toHaveBeenLastCalledWith('https://api.deepseek.com/user/balance', expect.objectContaining({ redirect: 'error', headers: { Authorization: 'Bearer fixture-secret' } }))
  await expect(actual.runtimeUsage({ type: 'deepseek', path: 'https://other.example', key: 'fixture-secret' }, { mode: 'direct', url: '', no_proxy: '' })).rejects.toThrow()
})
it('returns only allowlisted account identity fields for subscription, API and logged-out accounts', () => {
  const account = codexAccount({ account: { type: 'chatgpt', email: 'codex@example.com', planType: 'plus', accessToken: 'secret' } })
  expect(account).toMatchObject({ status: 'available', email: 'codex@example.com', plan: 'plus' })
  expect(JSON.stringify(account)).not.toContain('secret')
  expect(codexAccount({ account: { type: 'apiKey' } })).toMatchObject({ status: 'available', auth_method: 'apiKey' })
  expect(codexAccount({ account: null }).status).toBe('logged_out')
  expect(claudeAccount({ loggedIn: true, email: 'claude@example.com', subscriptionType: 'max', authMethod: 'claude.ai', token: 'secret' })).toMatchObject({ status: 'available', email: 'claude@example.com', plan: 'max' })
  expect(claudeAccount({ loggedIn: true, authMethod: 'oauth_token' }).email).toBeUndefined()
  expect(claudeAccount({ loggedIn: false }).status).toBe('logged_out')
})
it('serves cached account identity and refresh through the local-owner HTTP boundary', async () => {
  const first = await host.request('GET', 'runtime-profiles/codex_app_server/account')
  expect(first.status).toBe(200); expect(first.body).toMatchObject({ email: 'account@example.com' })
  await host.request('GET', 'runtime-profiles/codex_app_server/account'); expect(runtimeAccount).toHaveBeenCalledTimes(1)
  await host.request('GET', 'runtime-profiles/codex_app_server/account?refresh=1'); expect(runtimeAccount).toHaveBeenCalledTimes(2)
  expect((await host.request('GET', 'runtime-profiles/provider_api/account')).status).toBe(400)
  expect((await host.request('GET', 'provider-usage')).body).toHaveLength(2)
  await host.request('GET', 'provider-usage?refresh=1')
  expect(runtimeUsage).toHaveBeenCalledTimes(2)
})
it('keeps account identity across time, settings instances and proxy edits without another CLI read', async () => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
  const settings = new ClusterSettings(host.store), first = await settings.account('codex_app_server')
  now += 86400000
  settings.saveHarness({ expected_version: 0, lan_port: 4179, proxy: { mode: 'direct', url: '', no_proxy: '' } }, identity('account-proxy'))
  expect(await settings.account('codex_app_server')).toEqual(first)
  expect(await new ClusterSettings(host.store).account('codex_app_server')).toEqual(first)
  expect(runtimeAccount).toHaveBeenCalledTimes(1)
})
it('retains the last account on a transient refresh failure, but clears it on confirmed logout', async () => {
  const settings = new ClusterSettings(host.store), first = await settings.account('codex_app_server')
  vi.mocked(runtimeAccount).mockResolvedValueOnce({ status: 'unavailable', detail: '账号暂时无法更新。', checked_at: '2026-12-12T01:00:00Z' })
  expect(await settings.account('codex_app_server', true)).toEqual({ ...first,
    refresh_error: { detail: '账号暂时无法更新。', checked_at: '2026-12-12T01:00:00Z' } })
  expect(await new ClusterSettings(host.store).account('codex_app_server')).toMatchObject({ email: first.email, refresh_error: { detail: '账号暂时无法更新。' } })
  vi.mocked(runtimeAccount).mockResolvedValueOnce({ status: 'logged_out', detail: '未登录', checked_at: '2026-12-12T02:00:00Z' })
  const loggedOut = await settings.account('codex_app_server', true)
  expect(loggedOut).toMatchObject({ status: 'logged_out' }); expect(loggedOut.email).toBeUndefined()
  expect((await new ClusterSettings(host.store).account('codex_app_server')).email).toBeUndefined()
})
it('coalesces in-flight account refreshes and keeps different CLI paths isolated', async () => {
  const settings = new ClusterSettings(host.store)
  let finish!: (value: Awaited<ReturnType<typeof runtimeAccount>>) => void
  vi.mocked(runtimeAccount).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const first = settings.account('codex_app_server'), concurrent = settings.account('codex_app_server', true)
  await Promise.resolve()
  finish({ status: 'available', email: 'first@example.com', detail: '', checked_at: '' })
  expect(await first).toEqual(await concurrent); expect(runtimeAccount).toHaveBeenCalledTimes(1)
  settings.saveRuntime('codex_app_server', { expected_version: 0, path: 'other-codex.exe', model: '', api_key_env: '' }, identity('account-path'))
  expect((await settings.account('codex_app_server')).email).toBe('account@example.com')
  expect(runtimeAccount).toHaveBeenCalledTimes(2)
})
it('does not let an old CLI read overwrite the snapshot after the saved entry changes', async () => {
  const settings = new ClusterSettings(host.store)
  let finish!: (value: Awaited<ReturnType<typeof runtimeAccount>>) => void
  vi.mocked(runtimeAccount).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const oldRead = settings.account('codex_app_server'); await Promise.resolve()
  settings.saveRuntime('codex_app_server', { expected_version: 0, path: 'new-codex.exe', model: '', api_key_env: '' }, identity('new-account-path'))
  expect((await settings.account('codex_app_server')).email).toBe('account@example.com')
  finish({ status: 'available', email: 'old@example.com', detail: '', checked_at: '' }); await oldRead
  expect((await new ClusterSettings(host.store).account('codex_app_server')).email).toBe('account@example.com')
  settings.saveRuntime('codex_app_server', { expected_version: 1, path: '', model: '', api_key_env: '' }, identity('original-account-path'))
  await settings.account('codex_app_server'); expect(runtimeAccount).toHaveBeenCalledTimes(3)
})
it('retains a known AGY email when only authentication succeeds, then replaces it on a successful account refresh', async () => {
  const settings = new ClusterSettings(host.store)
  settings.saveRuntime('antigravity_cli', { expected_version: 0, path: 'saved-agy.exe', model: '', api_key_env: '' }, identity('agy-account-path'))
  const first = await settings.account('antigravity_cli')
  vi.mocked(runtimeAccount).mockResolvedValueOnce({ status: 'available', detail: 'CLI 已认证，但未能读取账号启动信息。', checked_at: '2026-12-12T01:00:00Z' })
  expect(await settings.account('antigravity_cli', true)).toMatchObject({ email: first.email, refresh_error: { checked_at: '2026-12-12T01:00:00Z' } })
  vi.mocked(runtimeAccount).mockResolvedValueOnce({ status: 'available', email: 'replacement@example.com', detail: '', checked_at: '2026-12-12T02:00:00Z' })
  const replacement = await settings.account('antigravity_cli', true)
  expect(replacement.email).toBe('replacement@example.com'); expect(replacement.refresh_error).toBeUndefined()
  vi.mocked(runtimeAccount).mockResolvedValueOnce({ status: 'not_installed', detail: '入口不可用', checked_at: '' })
  expect((await settings.account('antigravity_cli', true)).email).toBeUndefined()
})
