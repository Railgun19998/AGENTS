// @vitest-environment jsdom
/** Verifies per-task member telemetry popup: token consumption, cache hit rate, context window, and model info. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PanelProvider } from '../src/client/provider.tsx'
import { buildDrawerMembers, HybridContextDrawer } from '../src/client/context-drawer.tsx'
import type { T } from '../src/client/text.ts'
import { meteredReasoner, tokenUsage } from '../src/cluster/token-usage.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { clusterHost } from './fixtures/cluster.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement
const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }

beforeEach(() => {
  localStorage.clear()
  host = clusterHost()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const response = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(response.body), { status: response.status, headers: { 'content-type': 'application/json' } })
  })
})
afterEach(() => { act(() => root.unmount()); container.remove(); host.close(); vi.unstubAllGlobals() })

it('shows per-task token usage, cache hit rate, context window and model info when clicking a member', async () => {
  const config = (task_id: string, agent_id: string, model: string): ReasoningConfiguration => ({
    task_id,
    runtime: { path: '', model: 'default-codex', api_key_env: '', version: 1 },
    agent: {
      id: agent_id, name: agent_id === 'analyst' ? '资料调研员' : '总控', role: agent_id === 'analyst' ? 'analyst' : 'orchestrator',
      description: '', runtime: 'codex_app_server', model, reasoning_effort: 'high', agent_md: '', skills: [], prompts: [], enabled: true, version: 3,
    },
  })
  const reasoner = meteredReasoner(host.store, {
    run: async (_role, _input, _schema, _signal, configuration) => {
      configuration?.on_token_usage?.({
        id: `${configuration.task_id}:${configuration.agent.id}`,
        kind: 'request',
        counts: { input_tokens: 10000, output_tokens: 2500, total_tokens: 12500, cached_input_tokens: 7500, reasoning_output_tokens: 900 },
        context_window: 200000,
        last_context_tokens: 32000,
      })
      return { output: {}, thread_id: 'th-1', turn_id: 'turn-1' }
    },
  })
  await reasoner.run('analyst', '{}', {}, new AbortController().signal, config('task-alpha', 'analyst', 'gpt-5.4'))
  // Another task's usage for the same agent must not leak into task-alpha.
  await reasoner.run('analyst', '{}', {}, new AbortController().signal, config('task-other', 'analyst', 'gpt-5.4'))

  const report = tokenUsage(host.store, new Date(), { task_id: 'task-alpha', agent_id: 'analyst' })
  expect(report.cumulative.total_tokens).toBe(12500)
  expect(report.cumulative.cached_input_tokens).toBe(7500)
  expect(report.telemetry).toMatchObject({ model: 'gpt-5.4', reasoning_effort: 'high', context_window: 200000, last_context_tokens: 32000, calls: 1 })

  const profiles = [config('task-alpha', 'orchestrator', 'gemini-4').agent, config('task-alpha', 'analyst', 'gpt-5.4').agent]
  const detail = host.engine.createTaskGroup({ title: '成员', goal: '查看成员' }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  expect(buildDrawerMembers(profiles, detail).map(item => item.id)).toEqual(['orchestrator'])
  detail.participants = [{ agent_id: 'analyst', agent_name: '资料调研员', ticket_id: 'one', title: '调研', index: 1, role: 'analyst', state: 'completed' },
    { agent_id: 'analyst', agent_name: '资料调研员', ticket_id: 'two', title: '调研', index: 2, role: 'analyst', state: 'approval' }]
  expect(buildDrawerMembers(profiles, detail)).toMatchObject([{ id: 'orchestrator' }, { id: 'analyst', status: '等待审批', workItems: [{ ticketId: 'one' }, { ticketId: 'two' }] }])
  await act(async () => root.render(
    <PanelProvider t={((key: string) => key) as T} loadState={false}>
      <HybridContextDrawer open scopeId="task-alpha" scopeTitle="前端 Ant Design X 重构" profiles={profiles} detail={detail} />
    </PanelProvider>
  ))
  await flush()

  const memberBtn = container.querySelector<HTMLButtonElement>('[aria-label="查看成员用量：资料调研员"]')!
  expect(memberBtn.textContent).toContain('等待审批')
  const ring = memberBtn.querySelector<HTMLElement>('.fc-member-context-ring')!
  expect(ring).toBeTruthy()
  expect(ring.textContent).toBe('16%')
  expect(ring.getAttribute('aria-label')).toContain('32.0K / 200.0K')
  await act(async () => memberBtn.click())
  await flush()

  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog).toBeTruthy()
  expect(dialog.textContent).toContain('资料调研员 · 本次任务用量与模型')
  expect(dialog.textContent).toContain('12,500')
  expect(dialog.textContent).toContain('75.0%')
  expect(dialog.textContent).toContain('200,000')
  expect(dialog.textContent).toContain('32,000')
  expect(dialog.textContent).toContain('gpt-5.4')
  expect(dialog.textContent).toContain('高（high）')
  expect(dialog.textContent).toContain('共 1 次调用')
})

it('displays AGY cache hit rate and distinguishes session context occupancy from unreported multi-step aggregates', async () => {
  const cfg: ReasoningConfiguration = {
    task_id: 'task-agy',
    runtime: { path: '', model: 'gemini-4-neon-high', api_key_env: '', version: 1 },
    agent: {
      id: 'orchestrator', name: '总控', role: 'orchestrator', description: '', runtime: 'antigravity_cli',
      model: 'gemini-4-neon-high', agent_md: '', skills: [], prompts: [], enabled: true, version: 15,
    },
  }
  await meteredReasoner(host.store, {
    run: async (_r, _i, _s, _sig, configuration) => {
      configuration?.on_token_usage?.({
        id: 'agy-turn-1', kind: 'request',
        counts: { input_tokens: 700000, output_tokens: 10000, total_tokens: 710000, cached_input_tokens: 560000, reasoning_output_tokens: 4000 },
        aggregate: true,
      })
      return { output: {}, thread_id: 'agy-th-1', turn_id: 'agy-t-1' }
    },
  }).run('orchestrator', '{}', {}, new AbortController().signal, cfg)

  const detail = host.engine.createTaskGroup({ title: 'AGY 任务', goal: '核对缓存' }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  await act(async () => root.render(
    <PanelProvider t={((key: string) => key) as T} loadState={false}>
      <HybridContextDrawer open scopeId="task-agy" scopeTitle="AGY 缓存核对" profiles={[cfg.agent]} detail={detail} />
    </PanelProvider>
  ))
  await flush()

  const memberBtn = container.querySelector<HTMLButtonElement>('[aria-label="查看成员用量：总控"]')!
  await act(async () => memberBtn.click())
  await flush()

  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog.textContent).toContain('80.0%')
  expect(dialog.textContent).toContain('含推理 4,000')
  expect(dialog.textContent).toContain('运行时未上报')
  expect(dialog.textContent).not.toContain('700.0K')
})
