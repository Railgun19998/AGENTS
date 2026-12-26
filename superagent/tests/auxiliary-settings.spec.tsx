// @vitest-environment jsdom
/** Real configuration, model catalog and usage endpoints on an isolated SQLite host. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AuxiliaryModelSettings } from '../src/client/auxiliary-settings.tsx'
import { TokenUsageSummary } from '../src/client/token-usage.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import { AUXILIARY_FEATURES, AUXILIARY_LABELS, defaultAuxiliary } from '../src/cluster/auxiliary-model.ts'
import { recordAuxiliary } from '../src/cluster/auxiliary-usage.ts'
import { providerModels } from '../src/executor/adapters/provider-reasoner.ts'
import { runtimeModels } from '../src/cluster/runtime-models.ts'
import { clusterHost } from './fixtures/cluster.ts'

vi.mock('../src/executor/adapters/provider-reasoner.ts', async original => ({
  ...await original<typeof import('../src/executor/adapters/provider-reasoner.ts')>(), providerModels: vi.fn(),
}))
vi.mock('../src/cluster/runtime-models.ts', () => ({ runtimeModels: vi.fn() }))
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let element: HTMLDivElement, root: Root, host: ReturnType<typeof clusterHost>, other: string
const requests: { url: string; body?: string }[] = []
const catalog = { default_model: 'small', models: [
  { id: 'small', label: 'Small', reasoning_efforts: [{ id: 'off', label: 'Off' }, { id: 'high', label: 'High' }] },
  { id: 'large', label: 'Large' },
] }
const command = () => ({ 'idempotency-key': crypto.randomUUID() })
const render = async (usage = false) => act(async () => {
  root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
    {usage ? <TokenUsageSummary /> : <AuxiliaryModelSettings />}
  </PanelProvider>)
})
const select = (name: string) => element.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`)!
const options = (name: string) => [...select(name).options].map(item => item.value)
async function choose(name: string, value: string) {
  expect(options(name)).toContain(value)
  await act(async () => {
    const field = select(name)
    expect(field.disabled).toBe(false)
    field.value = value
    field.dispatchEvent(new Event('change', { bubbles: true }))
  })
}
const toggle = (label: string) => element.querySelector<HTMLButtonElement>(`button[role=switch][aria-label="${label}"]`)!
const click = async (target: HTMLElement) => act(async () => target.click())
const save = () => element.querySelector<HTMLButtonElement>('button[type=submit]')!
const text = () => element.querySelector('.fc-auxiliary')?.textContent ?? ''

beforeEach(async () => {
  localStorage.clear()
  element = document.createElement('div'); document.body.append(element); root = createRoot(element)
  requests.length = 0
  host = clusterHost()
  other = (await host.request('POST', 'runtime-profiles', { label: '独立接口', model: 'remote',
    path: 'http://127.0.0.1:1/v1' }, command())).body.id
  vi.mocked(providerModels).mockReset().mockImplementation(async runtime =>
    runtime.label === '独立接口' ? { default_model: 'remote', models: [{ id: 'remote', label: 'Remote' }] } : catalog)
  vi.mocked(runtimeModels).mockReset().mockResolvedValue({ default_model: 'controller', models: [
    { id: 'controller', label: 'Controller', reasoning_efforts: [{ id: 'low', label: 'Low' }] },
  ] })
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    requests.push({ url, body: init.body as string })
    const result = await host.request(init.method ?? 'GET', url, init.body, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(result.body), { status: result.status })
  })
})
afterEach(() => { act(() => root.unmount()); element.remove(); host.close(); vi.unstubAllGlobals() })

it('keeps an incompatible response local to the card and can reload the valid configuration', async () => {
  const original = globalThis.fetch
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) =>
    url.endsWith('/auxiliary-settings') ? new Response('[]') : original(url, init))
  await render()
  expect(text()).toContain('无法读取辅助模型设置')
  expect(save()).toBeNull()
  vi.stubGlobal('fetch', original)
  await click(element.querySelector('.fc-auxiliary button')!)
  expect(text()).not.toContain('无法读取辅助模型设置')
  expect(save()).toBeTruthy()
})

it('routes independent features, exposes only declared efforts and restores saved references without probing on mount', async () => {
  await render()
  expect(element.querySelectorAll('[role=switch][aria-checked=true]')).toHaveLength(4)
  expect(element.querySelectorAll('input[type=checkbox]:checked')).toHaveLength(1)
  expect(element.querySelector('input[type=checkbox]:checked')?.parentElement?.textContent).toBe('Gemini')
  expect(select('目标语言').value).toBe('简体中文')
  expect(toggle('允许云端回退').getAttribute('aria-checked')).toBe('false')
  expect(element.querySelector('input[type=password],input[type=url]')).toBeNull()
  expect(providerModels).not.toHaveBeenCalled()
  expect(runtimeModels).not.toHaveBeenCalled()
  await choose('默认辅助模型接口', 'local_api')
  expect(save().disabled).toBe(true)
  await choose('默认辅助模型', 'small')
  expect(options('思考摘要翻译思考强度')).toEqual(['', 'off', 'high'])
  await choose('思考摘要翻译思考强度', 'off')
  await choose('任务记忆整理使用模型', 'local_api')
  await choose('任务记忆整理指定模型', 'large')
  expect(options('任务记忆整理思考强度')).toEqual([''])
  expect(select('任务记忆整理思考强度').disabled).toBe(true)
  await choose('项目记忆整理使用模型', other)
  await choose('项目记忆整理指定模型', 'remote')
  await host.request('GET', 'agent-profiles/orchestrator/models?refresh=1')
  await choose('会话标题生成使用模型', 'master')
  expect(options('会话标题生成思考强度')).toEqual(['', 'low'])
  await choose('会话标题生成思考强度', 'low')
  await choose('目标语言', '繁體中文')
  await click(element.querySelectorAll<HTMLInputElement>('input[type=checkbox]')[1]!)
  const number = element.querySelector<HTMLInputElement>('input[type=number]')!
  expect(number.value).toBe('2')
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(number, '3')
    number.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click(save())
  expect(text()).toContain('辅助模型设置已保存')
  const body = requests.find(r => r.url.endsWith('/auxiliary-settings') && r.body)!.body!
  expect(body).not.toMatch(/api_key|https?:|warnings|agent_md|skills/)
  expect(JSON.parse(body)).toEqual({ expected_version: 0, default_model: { runtime: 'local_api', model: 'small' },
    features: {
      translation: { enabled: true, source: 'default', reasoning_effort: 'off' },
      title: { enabled: true, source: 'master', reasoning_effort: 'low' },
      task_memory: { enabled: true, source: 'custom', target: { runtime: 'local_api', model: 'large' }, reasoning_effort: '' },
      project_memory: { enabled: true, source: 'custom', target: { runtime: other, model: 'remote' }, reasoning_effort: '' },
    }, target_language: '繁體中文', applicable_models: ['gemini', 'codex'], max_concurrency: 3, allow_cloud_fallback: false })
  await act(async () => root.render(null))
  vi.mocked(providerModels).mockClear(); vi.mocked(runtimeModels).mockClear()
  await render()
  expect(providerModels).not.toHaveBeenCalled(); expect(runtimeModels).not.toHaveBeenCalled()
  expect(select('思考摘要翻译思考强度').value).toBe('off')
  expect(select('项目记忆整理指定模型').value).toBe('remote')
  await choose('默认辅助模型', 'large')
  expect(select('思考摘要翻译思考强度').value).toBe('')
  expect(select('会话标题生成思考强度').value).toBe('low')
  await click(toggle('会话标题生成')); await click(save())
  expect((await host.request('GET', 'auxiliary-settings')).body.features.title.enabled).toBe(false)
})

it('requires explicit fallback selection after disclosure and clears it when disabled', async () => {
  await render()
  await click(toggle('允许云端回退'))
  expect(text()).toContain('可能会发送至其他服务')
  expect(save().disabled).toBe(true)
  await choose('回退模型接口', other)
  expect(save().disabled).toBe(true)
  await choose('回退模型', 'remote'); await click(save())
  expect((await host.request('GET', 'auxiliary-settings')).body).toMatchObject({
    allow_cloud_fallback: true, fallback_model: { runtime: other, model: 'remote' },
  })
  await click(toggle('允许云端回退')); await click(save())
  const saved = (await host.request('GET', 'auxiliary-settings')).body
  expect(saved.allow_cloud_fallback).toBe(false); expect(saved.fallback_model).toBeUndefined()
})

it('recovers after a failed catalog read and rejects stale settings without overwriting another edit', async () => {
  vi.mocked(providerModels).mockRejectedValueOnce(new Error('private diagnostics'))
  await render()
  await choose('默认辅助模型接口', 'local_api')
  expect(text()).toContain('模型目录读取失败')
  expect(text()).not.toContain('private diagnostics')
  await click(element.querySelector<HTMLButtonElement>('.fc-catalog-actions button')!)
  await choose('默认辅助模型', 'small')
  const { version, ...initial } = defaultAuxiliary()
  await host.request('PUT', 'auxiliary-settings', { ...initial, expected_version: version, max_concurrency: 5 }, command())
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(text()).toContain('已在别处更新')
  expect(save().disabled).toBe(true)
  expect(select('默认辅助模型').value).toBe('small')
  await click([...element.querySelectorAll('button')].find(button => button.textContent === '放弃修改并读取新设置')!)
  expect(element.querySelector<HTMLInputElement>('input[type=number]')!.value).toBe('5')
  expect(select('默认辅助模型接口').value).toBe('')
})

it('reports separate auxiliary categories and distinguishes model cache tokens, translation hits, zero and unknown', async () => {
  for (const feature of AUXILIARY_FEATURES) {
    const target = { feature, runtime: 'local_api' as const, label: '本地接口', model: 'small' }
    recordAuxiliary(host.store, target, { success: true, duration_ms: 76, counts: { input_tokens: 3333, output_tokens: 0, cached_input_tokens: 24 } })
    if (feature === 'translation') {
      recordAuxiliary(host.store, target)
      recordAuxiliary(host.store, target)
    }
    if (feature === 'task_memory') recordAuxiliary(host.store, target, { success: true, duration_ms: 1, counts: { input_tokens: 12, output_tokens: 0 } })
  }
  recordAuxiliary(host.store, { feature: 'title', runtime: 'provider_api', label: '未报告接口', model: 'legacy' },
    { success: false, duration_ms: 33, counts: {} })
  await render(true)
  const panel = element.querySelector<HTMLDetailsElement>('.fc-aux-usage')!
  await click(panel.querySelector('summary')!)
  expect(panel.open).toBe(true)
  for (const name of Object.values(AUXILIARY_LABELS)) expect(panel.textContent).toContain(name)
  for (const fragment of ['本地接口 · small', '未报告接口 · legacy', '调用次数 1', '成功 / 失败 0 / 1', '输入 Token 3,333', '输出 Token 0',
    '模型缓存输入 Token 24（部分覆盖）', '累计响应耗时 76 ms', '译文缓存命中 2 次', '输出 Token 未知', '1 次调用未完整返回用量']) {
    expect(panel.textContent).toContain(fragment)
  }
  expect([...element.querySelectorAll('.fc-token-metrics strong')].map(item => item.textContent)).toEqual(['0', '0'])
})
