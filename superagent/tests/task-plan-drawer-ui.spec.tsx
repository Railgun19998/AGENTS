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
import { acceptanceText, type TaskGroupDetail } from '../src/cluster/model.ts'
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
  expect([...section.querySelectorAll('[data-field="goal"] td')].map(cell => cell.textContent)).toEqual(['目标2', '目标4'])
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

it('labels past Codex delegation grants as historical in both the scope and step', async () => {
  const detail = sampleDetail()
  detail.envelope!.bindings = [{
    step_id: 'step-gate',
    configuration: { agent: profiles[1]!, runtime: { path: '', model: '', api_key_env: '', version: 1 } },
    native_delegation: { version: 1, enabled: true, max_depth: 1, max_children: 2, read_only: true },
  }]
  await act(async () => root.render(<PlanReview detail={detail} />))
  expect(container.querySelector('.fc-plan-modal-extra .fc-scope')?.textContent).toContain('AGENTS 已移除该工具')
  expect(container.querySelector('.fc-plan-modal-steps')?.textContent).toContain('最多并行 2 个。AGENTS 已移除该工具')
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
  const item = container.querySelector('[data-revision-step="step-archive"]')!
  expect(item.querySelector('[data-kind]')?.textContent).toBe('调整')
  expect(item.querySelector('.fc-revision-fields summary')?.textContent).toContain('复用、参考资料')
  expect([...item.querySelectorAll('[data-field="reuse_artifact_ids"] td')].map(cell => cell.textContent)).toEqual(['history\nbuild', 'build'])
  const rows = [...container.querySelectorAll('.fc-plan-modal-steps .fc-plan-modal-io')].map(row => row.textContent)
  expect(rows).toContain('复用后重新验证 · 构建脚本.ps1（版本 3）')
  expect(rows).toContain('本步仅供参考 · 以往核查.md（版本 3）')
  expect(container.querySelector('.fc-plan-overview')?.textContent).toContain('以往核查.md（版本 3） · 不纳入本轮验收和交付')
})

it('shows permission and acceptance impact above the filters, using the proposed snapshot rather than running work', async () => {
  const detail = sampleDetail(), plan = detail.plan!, envelope = detail.envelope!
  const check = plan.steps[1]!
  detail.previous_plan = { ...plan, revision: 1, hash: 'original',
    steps: [plan.steps[0]!, { ...check, acceptance_items: [{ id: 'device', outcome: '真机检查', required_environment: 'device' }] }] }
  detail.previous_envelope = { ...envelope, tools: ['native-read-only'], network_access: false, permission_mode: 'ask' }
  envelope.permission_mode = 'auto'
  envelope.bindings = [{ step_id: check.id, configuration: {
    agent: { ...profiles[2]!, name: '候选核验员', agent_md: 'private-agent-text' },
    runtime: { path: '', model: '', api_key_env: '', version: 3 },
  } }]
  plan.changes = { base_hash: 'original', reason: '对照独立验收范围', links: [], downstream: [], removed: [],
    preserved: ['step-gate'], changed: [check.id], remove_acceptance_ids: ['device'],
    actions: [{ step_id: check.id, action: 'reverify', session: 'new', reason: '只复验候选包' }] }
  await act(async () => root.render(<PlanReview detail={detail} />))
  const review = container.querySelector('.fc-revision-changes')!
  expect(review.querySelector('.fc-revision-warning')?.textContent).toContain('device')
  const scope = review.querySelector<HTMLDetailsElement>('.fc-revision-scope-changes')!
  expect(scope.open).toBe(false)
  expect(scope.querySelector('[data-field="network_access"]')).toBeNull()
  expect(review.textContent).toContain('新版本恢复默认联网')
  for (const text of ['请求批准 → 帮我批准', '无项目写入 → 1 处可写'])
    expect(scope.querySelector('summary')?.textContent).toContain(text)
  expect(scope.querySelector('[data-field="write_paths"] td:last-child')?.textContent).toBe('reports/')
  expect(review.querySelector('[aria-pressed=true]')?.textContent).toBe('复验1')
  expect(review.querySelector('.fc-revision-groups button:first-child')?.hasAttribute('disabled')).toBe(true)
  expect(review.querySelector('.fc-step-meta')?.textContent).toContain('候选核验员')
  expect(review.querySelector('.fc-step-meta')?.textContent).not.toContain('验收员')
  expect(review.querySelector('.fc-revision-tags')?.textContent).toContain('新建会话')
  expect(review.textContent).not.toContain('private-agent-text')
  expect(review.textContent).not.toContain('执行中')
  expect(review.querySelector('.fc-plan-modal-wait')).toBeNull()
})

it('renders the task work plan below members in the context drawer and opens full plan details on click', async () => {
  const detail = sampleDetail()
  detail.work_time = { elapsed_ms: 5025876, active: true }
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
  const timer = dialog.querySelector('[role="timer"]')!
  expect(timer.previousElementSibling?.textContent).toBe('进度 1 / 2')
  expect(timer.nextElementSibling?.textContent).toContain('独立验收')
  expect(timer.textContent).toBe('1 小时 23 分钟')
  expect(timer.getAttribute('aria-label')).toBe('工作用时 1 小时 23 分钟')
  expect(badges).not.toContain(`任务 v${detail.task.version}`)
  expect(dialog.textContent).toContain('核验 prepareVisuals 返回块包含有效 artifact_id 且全部单测通过。')
  expect(dialog.textContent).toContain('reports/gate.md')
  expect(dialog.textContent).toContain('sha256:plan-hash-demo')
  expect(dialog.textContent).toContain('门禁实测已完成，无残留进程。')
  expect(dialog.textContent).toContain('第 2 次执行 · 已确认续接原会话')
  expect(dialog.querySelector('[data-plan-step="step-archive"]')?.getAttribute('data-focused')).toBe('true')
})

async function openArchiveStep(detail: TaskGroupDetail) {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
    <HybridContextDrawer open scopeId={detail.task.id} profiles={profiles} detail={detail} />
  </PanelProvider>))
  await act(async () => container.querySelector<HTMLButtonElement>('.fc-drawer-plan-open')!.click())
  return document.querySelector<HTMLElement>('[data-plan-step="step-archive"]')!
}

it('follows the latest assignment in the drawer and open plan even with a stale running participant', async () => {
  const detail = sampleDetail(), item = detail.work_items[1]!
  item.attempts = 2
  item.execution_state = 'queued'
  const modal = await openArchiveStep(detail)
  const check = (label: string, tone: string) => {
    const card = container.querySelector('[aria-label^="查看工作计划步骤 #2"]')!
    for (const step of [card, modal]) {
      const badge = step.querySelector('.fc-drawer-plan-status')!
      expect(badge.textContent).toBe(label)
      expect(badge.getAttribute('data-tone')).toBe(tone)
    }
  }
  check('排队中', 'waiting')
  for (const [execution_state, label, tone] of [['starting', '启动中', 'waiting'], ['running', '执行中', 'active'],
    ['paused', '已暂停', 'waiting'], ['failed', '执行失败', 'error'], ['completed', '已完成', 'done']] as const) {
    const next = { ...detail, work_items: [detail.work_items[0]!, { ...item, execution_state }] }
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <HybridContextDrawer open scopeId={detail.task.id} profiles={profiles} detail={next} />
    </PanelProvider>))
    check(label, tone)
  }
})

it('never treats attempt counts or a prior dispatch as proof that a retry is running', () => {
  const detail = sampleDetail(), item = detail.work_items[1]!
  item.attempts = 3
  const step = () => buildDrawerPlanSteps(detail)[1]
  expect(buildDrawerPlanSteps({ ...detail, participants: [] })[1]?.tone).toBe('idle')
  item.reworking = true
  item.execution_state = 'queued'
  expect(step()).toMatchObject({ status: '排队中', tone: 'waiting' })
  item.execution_state = 'starting'
  expect(step()).toMatchObject({ status: '启动中', tone: 'waiting' })
  item.execution_state = 'running'
  expect(step()).toMatchObject({ status: '返工中', tone: 'active' })
})

it('uses only confirmed work snapshots across pauses, stale polls and plan changes, including times over 24 hours', async () => {
  const detail = sampleDetail()
  await openArchiveStep(detail)
  const timer = () => document.querySelector<HTMLElement>('[role="timer"]')!
  const update = async (elapsed_ms: number, active: boolean, partial?: true) => {
    const next = { ...detail, work_time: { elapsed_ms, active, partial } }
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <HybridContextDrawer open scopeId={detail.task.id} profiles={profiles} detail={next} />
    </PanelProvider>))
  }
  expect(timer().textContent).toBe('—')
  await update(0, false, true)
  expect(timer().textContent).toBe('—')
  await update(0, false)
  expect(timer().textContent).toBe('00:00:00')
  for (const [elapsed, text] of [
    [59_999, '00:00:59'], [60_000, '00:01:00'], [60_001, '1 分钟'],
    [119_999, '1 分钟'], [120_000, '2 分钟'], [3_600_000, '1 小时 0 分钟'],
  ] as const) {
    await update(elapsed, true)
    expect(timer().textContent).toBe(text)
    expect(timer().getAttribute('aria-label')).toBe('工作用时 ' + text)
  }
  await update(90061000, true)
  expect(timer().textContent).toBe('25 小时 1 分钟')
  detail.task.paused = true
  await update(90062000, false)
  detail.task.updated_at = '2026-12-27T11:00:00Z'
  await update(90062000, false)
  expect(timer().textContent).toBe('25 小时 1 分钟')
  delete detail.task.paused
  detail.plan!.revision++
  await update(90123000, true, true)
  expect(timer().textContent).toBe('25 小时 2 分钟')
  expect(timer().title).toContain('部分历史记录不完整')
})

it('keeps the full goal and original list boundaries in the compact work plan, resetting only on a new plan', async () => {
  const detail = sampleDetail(), plan = detail.plan!
  plan.goal = '继续现有工作。\n' + '特别长的计划目标。'.repeat(60)
  plan.deliverables = ['交付 A、B 两份附件（保留原名）', 'artifacts/build/很长的目录名/'.repeat(6) + 'app.apk']
  plan.constraints = ['保留历史迁移，不覆盖已有记录。', '核对 A、B、C\n不得跳过复验。']
  plan.approach = '先核对实现，再做复验。'
  detail.work_time = { elapsed_ms: 5_305_000, active: true }
  await openArchiveStep(detail)
  const modal = document.querySelector('.fc-task-plan-dialog')!
  const overview = () => modal.querySelector('.fc-plan-outline')!
  const active = () => overview().querySelector<HTMLElement>('.fc-outline-panel:not([hidden])')
  const show = async (title: string) => {
    const control = [...overview().querySelectorAll<HTMLButtonElement>('.fc-outline-controls button')]
      .find(button => button.textContent?.startsWith(title))!
    await act(async () => control.click())
    expect(control.getAttribute('aria-expanded')).toBe('true')
    expect(active()?.id).toBe(control.getAttribute('aria-controls'))
  }
  expect(modal.querySelector('[role=timer]')?.textContent).toBe('1 小时 28 分钟')
  expect(overview().querySelector('.fc-plan-text p')?.textContent).toBe(plan.goal)
  expect(active()).toBeNull()
  await show('交付物')
  expect([...active()!.querySelectorAll('li')].map(li => li.textContent)).toEqual(plan.deliverables)
  await show('业务约束')
  expect([...active()!.querySelectorAll('li')].map(li => li.textContent)).toEqual(plan.constraints)
  await show('技术路线')
  expect(active()?.textContent).toBe(plan.approach)
  await show('执行范围')
  expect(active()?.textContent).toContain(detail.envelope!.working_directory)
  expect(active()?.textContent).toContain('reports/')
  const update = async (hash: string) => {
    const next = { ...detail, plan: { ...plan, hash }, work_time: { elapsed_ms: 5_306_000, active: true } }
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <HybridContextDrawer open scopeId={detail.task.id} profiles={profiles} detail={next} />
    </PanelProvider>))
  }
  await update(plan.hash)
  expect(active()?.textContent).toContain('reports/')
  await update('new-hash')
  expect(active()).toBeNull()
})

it('previews long prose and restores every acceptance condition and the exact original text', async () => {
  const detail = sampleDetail(), step = detail.plan!.steps[1]!
  step.acceptance = '准备隔离环境。核对 tests/a.py 的 3.14 版本。\n保存断言。禁止修改业务实现。保留脱敏证据。'
  step.acceptance_items = [{ id: 'probe', outcome: '回归通过', required_environment: 'device' }]
  step.requires_acceptance = ['gate']
  step.release_after_verification = ['step-gate']
  const text = acceptanceText(step)
  const row = await openArchiveStep(detail)
  const acceptance = row.querySelector('.fc-step-acceptance')!
  const toggle = acceptance.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(acceptance.textContent).toContain('准备隔离环境。')
  expect(acceptance.textContent).not.toContain('保留脱敏证据')
  await act(async () => toggle.click())
  const lines = [...acceptance.querySelectorAll('li')].map(li => li.textContent)
  expect(lines).toContain('核对 tests/a.py 的 3.14 版本。')
  expect(lines).toContain('禁止修改业务实现。')
  expect(lines).toContain('probe · 回归通过 · 真机（必要）')
  expect(lines).toContain('启动前须实测通过 gate')
  expect(lines.join('')).toEqual(text.replaceAll('\n', ''))
  await act(async () => acceptance.querySelector<HTMLButtonElement>('button[aria-pressed]')!.click())
  expect(acceptance.querySelector('p')!.textContent).toBe(text)
  await act(async () => toggle.click())
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(acceptance.querySelector('button[aria-pressed]')?.getAttribute('aria-pressed')).toBe('false')
  expect(acceptanceText(step)).toBe(text)
})

it('renders plan Markdown without loading images, activating links, translating markers, or executing markup', async () => {
  const detail = sampleDetail(), step = detail.plan!.steps[1]!
  step.acceptance = [
    '### 场景', '- **必要** 检查 `test_due`。', '> ![证据](https://example.invalid/secret.png)',
    '[链接](https://example.invalid/) [image]', '~~~mermaid', 'graph TD; A-->B', '~~~', '<img src=x onerror=alert(1)>',
  ].join('\n')
  const row = await openArchiveStep(detail)
  const acceptance = row.querySelector('.fc-step-acceptance')!
  expect(acceptance.textContent).toContain('必要 检查 test_due。')
  await act(async () => acceptance.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click())
  expect(acceptance.querySelector('h3')?.textContent).toBe('场景')
  expect(acceptance.querySelector('ul strong')?.textContent).toBe('必要')
  expect(acceptance.querySelector('li code')?.textContent).toBe('test_due')
  expect(acceptance.querySelector('blockquote')?.textContent).toContain('https://example.invalid/secret.png')
  expect(acceptance.querySelector('pre')?.textContent).toBe('graph TD; A-->B')
  expect(acceptance.textContent).toContain('[image]')
  expect(acceptance.textContent).toContain('<img src=x onerror=alert(1)>')
  expect(acceptance.querySelector('a, img, iframe, script')).toBeNull()
})

it('merges only identical file paths and retains input sources, outputs and directory scope separately', async () => {
  const detail = sampleDetail(), step = detail.plan!.steps[1]!
  const report = 'artifacts/p6/repro/before.md', directory = 'artifacts/p6/repro'
  step.input_files = [{ path: 'a.py', from_step: 'inspect' }, { path: 'a.py', from_step: 'collect' }]
  step.output_files = ['a.py', 'a.py', report]
  step.write_paths = ['a.py', 'A.py', directory]
  const row = await openArchiveStep(detail)
  const files = row.querySelector<HTMLDetailsElement>('.fc-step-files')!
  expect(files.open).toBe(false)
  expect(files.querySelector('summary')?.textContent).toContain('输入 1 · 输出 2 · 写入 3')
  await act(async () => files.querySelector('summary')!.click())
  expect(files.open).toBe(true)
  const entries = [...files.querySelectorAll('li')].map(li => [li.querySelector('code')!.textContent, li.querySelector('div')!.textContent])
  expect(entries).toEqual([
    ['a.py', '输入文件 · 来自 inspect、collect预期输出写入范围'],
    [report, '预期输出'], ['A.py', '写入范围'], [directory, '写入范围'],
  ])
  expect(row.querySelector('.fc-step-acceptance button[aria-expanded]')).toBeNull()
})

it('uses the same default, verifier and read-only write scopes as the approval viewer', () => {
  const detail = sampleDetail(), step = detail.plan!.steps[0]!
  delete step.write_paths
  expect(buildDrawerPlanSteps(detail).map(item => item.writePaths)).toEqual([['reports/gate.md'], []])
  delete step.output_files
  expect(buildDrawerPlanSteps(detail)[0]?.writePaths).toEqual(['.'])
  step.write_paths = ['reports/']
  detail.envelope!.tools = ['native-read-only']
  expect(buildDrawerPlanSteps(detail)[0]?.writePaths).toEqual([])
})

it.each(['running', 'released'] as const)('keeps session details accessible and surfaces distinct %s state and rework', async state => {
  const detail = sampleDetail()
  detail.worker_sessions = [{ ticket_id: 'ticket-2', assignment_id: 'second', state, last_activity: detail.plan!.created_at,
    resident: false, reworks: state === 'released' ? 1 : 0, answers: state === 'released' ? 1 : 0, session_action: 'new' }]
  const row = await openArchiveStep(detail)
  const session = row.querySelector<HTMLDetailsElement>('.fc-worker-session')!
  expect(session.open).toBe(false)
  const compact = session.querySelector('summary')!
  expect(compact.textContent).not.toContain('验收员')
  expect(compact.textContent).toContain('新建会话')
  if (state === 'running') expect(compact.textContent).not.toMatch(/执行中|返工 0 次|成员答疑 0 次/)
  else expect(compact.textContent).toMatch(/进程已释放.*执行 1 次 · 返工 1 次 · 成员答疑 1 次/)
  await act(async () => compact.click())
  expect(session.open).toBe(true)
  expect(session.textContent).toContain('second')
  expect(session.textContent).toContain('验收员')
  if (state === 'running') expect(session.textContent).toContain('返工 0 次 · 成员答疑 0 次')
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

