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

it.each(['partial', 'missing'] as const)('keeps known usage without inferring a cache hit rate for %s responses', async mode => {
  const cfg: ReasoningConfiguration = {
    task_id: 'cache-coverage', runtime: { path: '', model: 'default', api_key_env: '', version: 1 },
    agent: { id: 'orchestrator', name: '总控', role: 'orchestrator', description: '', runtime: 'codex_app_server',
      model: 'default', agent_md: '', skills: [], prompts: [], enabled: true, version: 1 },
  }
  await meteredReasoner(host.store, {
    async run(_role, _input, _schema, _signal, config) {
      const counts = { input_tokens: 100, output_tokens: 0, total_tokens: 100 }
      config?.on_token_usage?.({ id: 'one', kind: 'request', counts: { ...counts, cached_input_tokens: 80 } })
      config?.on_token_usage?.(mode === 'partial' ? { id: 'two', kind: 'request', counts } : { id: 'two', kind: 'missing' })
      return { output: {}, thread_id: 'thread', turn_id: 'turn' }
    },
  }).run('orchestrator', '{}', {}, new AbortController().signal, cfg)
  await act(async () => root.render(
    <PanelProvider t={((key: string) => key) as T} loadState={false}>
      <HybridContextDrawer open scopeId="cache-coverage" profiles={[cfg.agent]} />
    </PanelProvider>
  ))
  await flush()
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="查看成员用量：总控"]')!.click())
  await flush()
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  const cache = dialog.querySelector('section[aria-label="缓存命中率"]')!
  expect(cache.textContent).toContain('已上报缓存输入 80 Token')
  expect(cache.textContent).toContain('无法计算')
  expect(cache.textContent).not.toContain('%')
  expect(cache.querySelector('[role="progressbar"]')!.hasAttribute('aria-valuenow')).toBe(false)
  if (mode === 'missing') expect(dialog.textContent).toContain('总数包含已上报的部分')
})

it('separates token usage and context window per work item when multiple plan steps invoke the same sub-agent', async () => {
  const detail = host.engine.createTaskGroup({ title: '多计划成员核对', goal: '分开查看同成员多个计划' }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  const taskId = detail.task.id
  // Seed a legacy ticket whose historical usage record only carries input_id = assignment.id (no ticket_id).
  host.store.tickets.save({
    id: 'ticket-legacy', title: '旧计划步骤', source: 'local', createdAt: new Date().toISOString(),
    inputs: [], undelivered: [],
    assignments: [{ id: 'assign-legacy-1', state: 'ended', startedAt: new Date().toISOString(), endedAt: new Date().toISOString() }],
  } as never)

  const makeCfg = (ticket_id: string | undefined, input_id: string): ReasoningConfiguration => ({
    task_id: taskId,
    ticket_id,
    input_id,
    runtime: { path: '', model: 'gpt-5.4', api_key_env: '', version: 1 },
    agent: {
      id: 'executor-1', name: '琴纱月', role: 'executor', description: '', runtime: 'codex_app_server',
      model: 'gpt-5.4', reasoning_effort: 'medium', agent_md: '', skills: [], prompts: [], enabled: true, version: 5,
    },
  })

  const reasoner = meteredReasoner(host.store, {
    run: async (_role, input, _schema, _signal, configuration) => {
      const payload = JSON.parse(input) as { inputTokens: number; outputTokens: number; cached: number; ctx: number; thread: string }
      configuration?.on_token_usage?.({
        id: payload.thread,
        kind: 'request',
        counts: { input_tokens: payload.inputTokens, output_tokens: payload.outputTokens, total_tokens: payload.inputTokens + payload.outputTokens, cached_input_tokens: payload.cached },
        context_window: 258400,
        last_context_tokens: payload.ctx,
      })
      return { output: {}, thread_id: payload.thread, turn_id: payload.thread + ':turn' }
    },
  })

  await reasoner.run('executor', JSON.stringify({ inputTokens: 100000, outputTokens: 2000, cached: 80000, ctx: 40000, thread: 'th-1' }), {}, new AbortController().signal, makeCfg(undefined, 'assign-legacy-1'))
  await reasoner.run('executor', JSON.stringify({ inputTokens: 300000, outputTokens: 5000, cached: 270000, ctx: 120000, thread: 'th-3' }), {}, new AbortController().signal, makeCfg('ticket-3', 'assign-3'))

  expect(tokenUsage(host.store, new Date(), { task_id: taskId, agent_id: 'executor-1', ticket_id: 'ticket-legacy' }).cumulative.total_tokens).toBe(102000)
  expect(tokenUsage(host.store, new Date(), { task_id: taskId, agent_id: 'executor-1', ticket_id: 'ticket-3' }).cumulative.total_tokens).toBe(305000)

  const profiles = [makeCfg('ticket-3', 'assign-3').agent]
  detail.participants = [
    { agent_id: 'executor-1', agent_name: '琴纱月', ticket_id: 'ticket-legacy', title: '修复旧计划', index: 1, role: 'executor', state: 'completed' },
    { agent_id: 'executor-1', agent_name: '琴纱月', ticket_id: 'ticket-3', title: '修复会议回传与上下文同步', index: 3, role: 'executor', state: 'running' },
  ]

  await act(async () => root.render(
    <PanelProvider t={((key: string) => key) as T} loadState={false}>
      <HybridContextDrawer open scopeId={taskId} scopeTitle={detail.task.title} profiles={profiles} detail={detail} />
    </PanelProvider>
  ))
  await flush()

  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="查看成员用量：琴纱月"]')!.click())
  await flush()

  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog.textContent).toContain('全部计划（2）')
  expect(dialog.textContent).toContain('407,000')
  expect(dialog.textContent).toContain('共 2 次调用')
  expect(dialog.textContent).toContain('切换上方计划可分开查看')

  const buttons = [...dialog.querySelectorAll<HTMLButtonElement>('.fc-telemetry-filter')]
  expect(buttons).toHaveLength(3)

  // Switch to #1 (legacy assignment-matched ticket)
  await act(async () => buttons[1]!.click())
  await flush()
  expect(buttons[1]!.getAttribute('aria-pressed')).toBe('true')
  expect(dialog.textContent).toContain('#1 Token 消耗')
  expect(dialog.textContent).toContain('102,000')
  expect(dialog.textContent).toContain('80.0%')
  expect(dialog.textContent).toContain('40,000')
  expect(dialog.textContent).toContain('共 1 次调用')

  // Switch to #3 (explicit ticket_id)
  await act(async () => buttons[2]!.click())
  await flush()
  expect(buttons[2]!.getAttribute('aria-pressed')).toBe('true')
  expect(dialog.textContent).toContain('#3 Token 消耗')
  expect(dialog.textContent).toContain('305,000')
  expect(dialog.textContent).toContain('90.0%')
  expect(dialog.textContent).toContain('120,000')
  expect(dialog.textContent).toContain('共 1 次调用')
})
