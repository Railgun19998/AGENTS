// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TokenUsageSummary } from '../src/client/token-usage.tsx'
const { call } = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock('../src/client/provider.tsx', () => ({ usePanel: () => ({ call }) }))
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root, container: HTMLDivElement
const counts = (total_tokens: number) => ({ input_tokens: total_tokens, output_tokens: 0, total_tokens })
const report = { date: '2026-11-29', timezone: 'Asia/Hong_Kong', today: counts(1234), cumulative: counts(9876), providers: [
  { id: 'openai', label: 'OpenAI', today: counts(1000), cumulative: counts(9000), unreported_calls: 0 },
  { id: 'deepseek', label: 'DeepSeek', today: counts(234), cumulative: counts(876), unreported_calls: 2 },
] }
beforeEach(() => { localStorage.clear(); call.mockReset().mockResolvedValue(report); container = document.createElement('div'); document.body.append(container); root = createRoot(container) })
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks() })
const render = async (revision = 0) => { await act(async () => { root.render(<TokenUsageSummary revision={revision} />); await new Promise(resolve => setTimeout(resolve, 0)) }) }
it('shows overall daily and cumulative counts with exact provider totals and incomplete-coverage feedback', async () => {
  await render()
  expect(call).toHaveBeenCalledWith('GET token-usage')
  const section = container.querySelector('[aria-label="Token 消耗统计"]')!
  for (const text of ['1,234', '9,876', 'OpenAI', 'DeepSeek', '1,000', '9,000', '234', '876', '2 次调用用量未完整返回', '香港时间']) expect(section.textContent).toContain(text)
  expect(section.querySelectorAll('tbody th[scope="row"]')).toHaveLength(2)
  const toggle = section.querySelector<HTMLButtonElement>('tbody button')!
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(section.querySelector('tbody .fc-token-details')).toBeNull()
  await act(async () => toggle.click())
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(section.querySelector('tbody .fc-token-details')?.textContent).toContain('缓存输入 未知')
  await act(async () => toggle.click())
  expect(section.querySelector('tbody .fc-token-details')).toBeNull()
})
it('shows an explicit start boundary when no AGENTS call has been recorded', async () => {
  call.mockResolvedValue({ ...report, today: counts(0), cumulative: counts(0), providers: [] })
  await render()
  expect(container.textContent).toContain('暂无消耗记录')
  expect(container.textContent).toContain('仅统计启用后的 AGENTS 调用')
  expect(container.querySelector('table')).toBeNull()
})
it('preserves the last successful numbers after a failed refresh and recovers on the next refresh', async () => {
  await render(); call.mockRejectedValueOnce(new Error('offline')); await render(1)
  expect(container.textContent).toContain('显示上次结果'); expect(container.textContent).toContain('9,876')
  call.mockResolvedValue({ ...report, cumulative: counts(10000) }); await render(2)
  expect(container.textContent).toContain('10,000'); expect(container.textContent).not.toContain('显示上次结果')
})
it('shows persisted counts immediately and skips requerying on reopen until the local 15-second cache expires', async () => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
  await render(); call.mockClear()
  act(() => root.unmount()); root = createRoot(container)
  act(() => root.render(<TokenUsageSummary />))
  expect(container.textContent).toContain('9,876')
  await render(); expect(call).not.toHaveBeenCalled()
  now += 15000
  act(() => root.unmount()); root = createRoot(container)
  call.mockResolvedValue({ ...report, cumulative: counts(10000) })
  await render()
  expect(call).toHaveBeenCalledOnce(); expect(container.textContent).toContain('10,000')
})
it('keeps persisted counts visible when the first request after reopening fails', async () => {
  let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
  await render(); now += 15000
  act(() => root.unmount()); root = createRoot(container)
  call.mockRejectedValueOnce(new Error('offline')); await render()
  expect(container.textContent).toContain('9,876'); expect(container.textContent).toContain('显示上次结果')
})
it('shows known zero, unknown and partial breakdowns without inventing an uncached difference', async () => {
  call.mockResolvedValue({ ...report, today: { ...counts(100), cached_input_tokens: 0, reasoning_output_tokens: 0 },
    cumulative: { ...counts(200), cached_input_tokens: 80 }, breakdown_coverage: {
      today: { cached_input_tokens: 'complete', reasoning_output_tokens: 'complete' },
      cumulative: { cached_input_tokens: 'partial', reasoning_output_tokens: 'unknown' } } })
  await render()
  const totals = container.querySelector('.fc-token-totals')!
  expect(totals.textContent).toContain('缓存输入 0'); expect(totals.textContent).toContain('推理输出 0')
  expect(totals.textContent).toContain('未缓存输入 100'); expect(totals.textContent).toContain('80（部分覆盖）')
  expect(totals.textContent).toContain('推理输出 未知'); expect(totals.textContent).not.toContain('未缓存输入 120')
})
