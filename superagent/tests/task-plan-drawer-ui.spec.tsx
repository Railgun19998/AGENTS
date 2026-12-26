// @vitest-environment jsdom
/** Verifies the task work plan viewer inside the right-side context drawer and its full-plan modal. */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PanelProvider } from '../src/client/provider.tsx'
import { PlanReview } from '../src/client/task-approvals.tsx'
import { buildDrawerPlanSteps, HybridContextDrawer } from '../src/client/context-drawer.tsx'
import type { T } from '../src/client/text.ts'
import type { AgentProfile } from '../src/cluster/configuration-model.ts'
import type { TaskGroupDetail } from '../src/cluster/model.ts'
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

const profiles: AgentProfile[] = [
  { id: 'orchestrator', name: '甘织玲奈子', role: 'orchestrator', description: '', runtime: 'antigravity_cli', model: 'gemini-4-neon-high', agent_md: '', skills: [], prompts: [], enabled: true, version: 1 },
  { id: 'executor-1', name: '琴纱月', role: 'executor', description: '', runtime: 'codex_app_server', model: 'gpt-6.3-astra', agent_md: '', skills: [], prompts: [], enabled: true, version: 2 },
  { id: 'verifier-1', name: '验收员', role: 'verifier', description: '', runtime: 'codex_app_server', model: 'gpt-6.3-astra', agent_md: '', skills: [], prompts: [], enabled: true, version: 1 },
]

function sampleDetail(): TaskGroupDetail {
  const created = host.engine.createTaskGroup({ title: '协议层修复与实测', goal: '修复归档协议并完成门禁实测' }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  return {
    ...created,
    task: { ...created.task, stage: 'running', version: 4, plan_id: 'plan-1', envelope_id: 'env-1' },
    plan: {
      id: 'plan-1',
      task_group_id: created.task.id,
      revision: 2,
      hash: 'sha256:plan-hash-demo',
      created_at: '2026-12-20T14:04:00.000Z',
      steps: [
        {
          id: 'step-gate',
          role: 'executor',
          agent_id: 'executor-1',
          title: 'AGY隔离协议门禁实测',
          acceptance: '确认取消后进程树与临时目录均无残留，并输出复现报告。',
          depends_on: [],
          output_files: ['reports/gate.md'],
          write_paths: ['reports/'],
        },
        {
          id: 'step-archive',
          role: 'verifier',
          agent_id: 'verifier-1',
          title: '宿主归档与生图协议层验收',
          acceptance: '核验 prepareVisuals 返回块包含有效 artifact_id 且全部单测通过。',
          depends_on: ['step-gate'],
          input_files: [{ path: 'reports/gate.md', from_step: 'step-gate' }],
        },
      ],
    },
    envelope: {
      id: 'env-1',
      task_group_id: created.task.id,
      plan_hash: 'sha256:plan-hash-demo',
      hash: 'sha256:env-hash-demo',
      created_at: '2026-12-20T14:04:10.000Z',
      runtime: 'agent_profiles',
      working_directory: 'C:\\Project\\AGENTS',
      tools: ['native'],
      external_data: '仅限当前任务',
      max_workers: 2,
      network_access: true,
    },
    participants: [
      { agent_id: 'executor-1', agent_name: '琴纱月', role: 'executor', ticket_id: 'ticket-1', index: 1, title: 'AGY隔离协议门禁实测', state: 'completed' },
      { agent_id: 'verifier-1', agent_name: '验收员', role: 'verifier', ticket_id: 'ticket-2', index: 2, title: '宿主归档与生图协议层验收', state: 'running' },
    ],
    work_items: [
      { id: 'ticket-1', title: 'AGY隔离协议门禁实测', role: 'executor', agent_id: 'executor-1', agent_name: '琴纱月', attempts: 1, outcome: 'completed', report: '门禁实测已完成，无残留进程。' },
      { id: 'ticket-2', title: '宿主归档与生图协议层验收', role: 'verifier', agent_id: 'verifier-1', agent_name: '验收员', attempts: 1 },
    ],
  }
}

it('binds reordered work by step identity and separates supplementary work and reopened steps', () => {
  const detail = sampleDetail()
  Object.assign(detail.work_items[0]!, { step_id: 'step-gate', outcome: undefined, reworking: true })
  Object.assign(detail.work_items[1]!, { step_id: 'step-archive' })
  detail.work_items.reverse()
  detail.work_items.unshift({ id: 'extra', title: '补测', role: 'verifier', step_id: 'extra', attempts: 1, supplement: true })
  expect(buildDrawerPlanSteps(detail)).toMatchObject([
    { id: 'step-gate', status: '返工中', assignee: '琴纱月' },
    { id: 'step-archive', assignee: '验收员' },
    { id: 'supplement:extra', supplement: true },
  ])
})

it('loads historical details only on request, compares arbitrary versions, and keeps the legacy progress warning', async () => {
  const detail = sampleDetail(), plan = detail.plan!
  const frozen = { ticket_id: 'kept', step_id: 'step-gate', attempts: 1 }
  for (let revision = 1; revision <= 7; revision++) host.store.cluster.plans.add({ ...plan, id: 'v' + revision,
    revision, hash: 'hash-' + revision, goal: '目标' + revision, baseline: revision === 7 ? [frozen] : undefined })
  host.store.cluster.events.add({ type: 'revision.applied', task_group_id: detail.task.id, version: detail.task.version, at: plan.created_at,
    data: { hash: 'hash-7', activated: [{ ...frozen, outcome: 'completed' }] } })
  detail.plan = host.store.cluster.plans.get('v7')
  detail.task.plan_id = 'v7'
  host.store.cluster.groups.save(detail.task)
  detail.progress = { uncertain: true, done: 1, total: 2, phase: { title: '终验与交付', done: 0, total: 1 } }
  const fetches = vi.spyOn(globalThis, 'fetch')
  const history = () => fetches.mock.calls.filter(args => String(args[0]).includes('/plans'))
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
    <HybridContextDrawer open scopeId={detail.task.id} detail={detail} />
  </PanelProvider>))
  expect(container.textContent).toContain('整体进度待核对')
  expect(container.textContent).toContain('当前阶段 · 终验与交付 · 0 / 1')
  await act(async () => container.querySelector<HTMLButtonElement>('.fc-drawer-plan-open')!.click())
  expect(history()).toHaveLength(0)
  const section = document.querySelector<HTMLDetailsElement>('.fc-plan-history')!
  await act(async () => { section.open = true; section.dispatchEvent(new Event('toggle')) }); await flush()
  const [version, compare] = section.querySelectorAll('select')
  expect(version!.options).toHaveLength(7)
  expect(section.textContent).toMatch(/提出修订时的旧版工单.*工单 kept · 1 次尝试 · 未结束/)
  expect(section.textContent).toMatch(/修订生效时的工单.*工单 kept · 1 次尝试 · 已完成/)
  await act(async () => { version!.value = 'v4'; version!.dispatchEvent(new Event('change', { bubbles: true })) })
  await act(async () => { compare!.value = 'v2'; compare!.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(section.textContent).toContain('目标2 → 目标4')
  expect(section.textContent).toContain('未保存当时的进度快照')
  expect(history().some(args => args[1]?.method !== 'GET')).toBe(false)
})

it.each([false, true])('uses actual verifier inputs in the drawer and full plan for reuse=%s', async reuse => {
  const detail = sampleDetail(), step = detail.plan!.steps[1]!
  step.depends_on = []
  step.input_files = []
  step.reuse_artifact_ids = reuse ? ['historical-output'] : []
  step.reference_artifact_ids = ['historical-report']
  await act(async () => root.render(
    <PanelProvider t={((key: string) => key) as T} loadState={false}>
      <HybridContextDrawer open scopeId={detail.task.id} scopeTitle={detail.task.title} profiles={profiles} detail={detail} />
    </PanelProvider>
  ))
  await flush()
  expect(!!container.querySelector('.fc-drawer-plan-tag')).toBe(reuse)
  await act(async () => container.querySelector<HTMLButtonElement>('.fc-drawer-plan-open')!.click())
  const dialog = document.querySelector('[role="dialog"]')!
  expect(dialog.textContent).toContain(reuse ? '已安排独立验收' : '未安排独立验收')
  const row = dialog.querySelector('[data-plan-step="step-archive"]')!
  expect(row.textContent).toContain('本步仅供参考 · historical-report')
  expect(row.textContent?.includes('复用后重新验证 · historical-output')).toBe(reuse)
  expect(dialog.textContent).toContain('historical-report · 不纳入本轮验收和交付')
})

it('distinguishes a prior report from a deliverable at review and shows the change of scope', async () => {
  const detail = sampleDetail(), plan = detail.plan!, step = plan.steps[1]!
  const report = { id: 'history', name: '以往核查.md', revision: 3, sha256: 'a'.repeat(64), bytes: 12, media_type: 'text/plain',
    ticket_id: 'old-work', assignment_id: 'old-attempt', agent_id: step.agent_id!, plan_hash: 'prior', created_at: '' }
  detail.delivery = { artifacts: [report, { ...report, id: 'build', agent_id: 'executor-1', name: '构建脚本.ps1' }], checks: [] }
  detail.previous_plan = { ...plan, revision: 1, steps: [plan.steps[0]!, { ...step, reuse_artifact_ids: ['history', 'build'] }] }
  step.reuse_artifact_ids = ['build']
  step.reference_artifact_ids = ['history']
  await act(async () => root.render(<PlanReview detail={detail} />))
  expect(container.querySelector('.fc-plan-modal-wait')?.textContent).toContain('调整 step-archive（复用、参考资料）')
  const rows = [...container.querySelectorAll('.fc-plan-modal-steps .fc-plan-modal-io')].map(row => row.textContent)
  expect(rows).toContain('复用后重新验证 · 构建脚本.ps1（版本 3）')
  expect(rows).toContain('本步仅供参考 · 以往核查.md（版本 3）')
  expect(container.querySelector('.fc-plan-overview')?.textContent).toContain('以往核查.md（版本 3） · 不纳入本轮验收和交付')
})

it('renders the task work plan below members in the context drawer and opens full plan details on click', async () => {
  const detail = sampleDetail()
  Object.assign(detail.work_items[1]!, { resumption: 'confirmed', attempts: 2 })
  const projected = buildDrawerPlanSteps(detail, profiles)
  expect(projected).toMatchObject([
    { id: 'step-gate', index: 1, assignee: '琴纱月', status: '已完成', tone: 'done', dependsOnLabels: [] },
    { id: 'step-archive', index: 2, assignee: '验收员', status: '执行中', tone: 'active', dependsOnLabels: ['#1'] },
  ])

  await act(async () => root.render(
    <PanelProvider t={((key: string) => key) as T} loadState={false}>
      <HybridContextDrawer open scopeId={detail.task.id} scopeTitle={detail.task.title} profiles={profiles} detail={detail} />
    </PanelProvider>
  ))
  await flush()

  const planSection = container.querySelector<HTMLElement>('[aria-label="任务工作计划"]')!
  expect(planSection).toBeTruthy()
  expect(planSection.textContent).toContain('工作计划')
  expect(planSection.textContent).toContain('v2')
  expect(planSection.textContent).toContain('1 / 2 已完成')
  expect(planSection.textContent).toContain('独立验收')

  const step2Btn = planSection.querySelector<HTMLButtonElement>('[aria-label="查看工作计划步骤 #2：宿主归档与生图协议层验收"]')!
  expect(step2Btn).toBeTruthy()
  expect(step2Btn.textContent).toContain('执行中')
  expect(step2Btn.textContent).toContain('依赖 #1')

  await act(async () => step2Btn.click())
  await flush()

  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!
  expect(dialog).toBeTruthy()
  expect(dialog.textContent).toContain('任务工作计划 · v2')
  const badges = [...dialog.querySelectorAll('.fc-approval-pill')].map(badge => badge.textContent)
  expect(badges).toContain('计划 v2')
  expect(badges).toContain('进度 1 / 2')
  expect(badges).not.toContain(`任务 v${detail.task.version}`)
  expect(dialog.textContent).toContain('核验 prepareVisuals 返回块包含有效 artifact_id 且全部单测通过。')
  expect(dialog.textContent).toContain('reports/gate.md')
  expect(dialog.textContent).toContain('sha256:plan-hash-demo')
  expect(dialog.textContent).toContain('门禁实测已完成，无残留进程。')
  expect(dialog.textContent).toContain('第 2 次执行 · 已确认续接原会话')
  expect(dialog.querySelector('[data-plan-step="step-archive"]')?.getAttribute('data-focused')).toBe('true')
})

it('shows planning placeholder while orchestrator is drafting a plan and hides work plan in ordinary conversations', async () => {
  const created = host.engine.createTaskGroup({ title: '规划中任务', goal: '先制定计划' }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  const drafting: TaskGroupDetail = {
    ...created,
    task: { ...created.task, stage: 'planning', planning: { id: 'p-1', kind: 'plan', state: 'running', feedback: '' } },
  }

  await act(async () => root.render(
    <PanelProvider t={((key: string) => key) as T} loadState={false}>
      <HybridContextDrawer open scopeId={drafting.task.id} scopeTitle={drafting.task.title} profiles={profiles} detail={drafting} />
    </PanelProvider>
  ))
  await flush()
  expect(container.querySelector('[aria-label="任务工作计划"]')?.textContent).toContain('总控正在制定任务工作计划…')

  await act(async () => root.render(
    <PanelProvider t={((key: string) => key) as T} loadState={false}>
      <HybridContextDrawer open scopeId="chat-1" scopeTitle="普通对话" profiles={profiles} conversation />
    </PanelProvider>
  ))
  await flush()
  expect(container.querySelector('[aria-label="任务工作计划"]')).toBeNull()
})

it('does not bleed completed participants from earlier plan revisions into the current plan steps', () => {
  const detail = sampleDetail()
  // Simulate v1 having 5 completed tickets retained in detail.participants while v2 has 2 new work items:
  // step #1 is currently running, step #2 has not been dispatched yet.
  detail.participants = [
    { agent_id: 'executor-1', agent_name: '琴纱月', role: 'executor', ticket_id: 'v1-ticket-1', index: 1, title: '旧工作项1', state: 'completed' },
    { agent_id: 'executor-1', agent_name: '琴纱月', role: 'executor', ticket_id: 'v1-ticket-2', index: 2, title: '旧工作项2', state: 'completed' },
    { agent_id: 'executor-1', agent_name: '琴纱月', role: 'executor', ticket_id: 'v1-ticket-3', index: 3, title: '旧工作项3', state: 'completed' },
    { agent_id: 'executor-1', agent_name: '琴纱月', role: 'executor', ticket_id: 'v2-ticket-1', index: 1, title: 'AGY隔离协议门禁实测', state: 'running' },
  ]
  detail.work_items = [
    { id: 'v2-ticket-1', title: 'AGY隔离协议门禁实测', role: 'executor', agent_id: 'executor-1', agent_name: '琴纱月', attempts: 1 },
    { id: 'v2-ticket-2', title: '宿主归档与生图协议层验收', role: 'verifier', agent_id: 'verifier-1', agent_name: '验收员', attempts: 0 },
  ]

  expect(buildDrawerPlanSteps(detail, profiles)).toMatchObject([
    { id: 'step-gate', index: 1, status: '执行中', tone: 'active' },
    { id: 'step-archive', index: 2, status: '待执行', tone: 'idle' },
  ])

  // Before v2 is approved, work_items is empty and v1 participants must not mark v2 steps as completed.
  const awaitingApproval: TaskGroupDetail = {
    ...detail,
    task: { ...detail.task, stage: 'awaiting_plan_approval' },
    work_items: [],
  }
  expect(buildDrawerPlanSteps(awaitingApproval, profiles)).toMatchObject([
    { id: 'step-gate', index: 1, status: '待确认', tone: 'waiting' },
    { id: 'step-archive', index: 2, status: '待确认', tone: 'waiting' },
  ])
})

