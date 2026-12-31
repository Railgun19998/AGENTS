import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { PlanReview } from '../src/client/task-approvals.tsx'
import { RevisionReview } from '../src/client/revision-review.tsx'
import { MASTER_PLAN_INSTRUCTIONS, masterChatInstructions } from '../src/cluster/master-prompts.ts'
import type { ExecutionEnvelope, PlanRevision, TaskGroupDetail } from '../src/cluster/model.ts'
import { stageApprovalCard } from '../src/cluster/qq-approval-card.ts'
import { requiresWorktree, resourceScope } from '../src/cluster/resource-model.ts'

const shared = { task_group_id: 't', created_at: '' }
const write = { id: 'a', role: 'executor', title: '开发', acceptance: '核对', depends_on: [], write_paths: ['src/a.ts'] }
const parallel = { ...write, id: 'b', write_paths: ['src/b.ts'] }
const verify = { ...write, id: 'v', role: 'verifier', depends_on: ['a'], write_paths: [] }
const serial: PlanRevision = { ...shared, id: 'p', hash: 'plan', revision: 1, steps: [write, verify] }
const concurrent: PlanRevision = { ...serial, revision: 2, steps: [write, parallel, { ...verify, depends_on: ['a', 'b'] }] }
const direct: ExecutionEnvelope = { ...shared, id: 'e', hash: 'scope', plan_hash: serial.hash, runtime: 'codex_app_server',
  working_directory: 'project', tools: ['native'], max_workers: 2, external_data: '无', workspace_access: 'direct', verification_reports: true }
const worktree: ExecutionEnvelope = { ...direct, workspace_mode: 'isolated', workspace_access: 'worktree',
  workspace_git_native: true, workspace_policy: 'private-digest' }

function approvalTexts(plan: PlanRevision, envelope: ExecutionEnvelope) {
  const detail = { plan, envelope, task: {} } as TaskGroupDetail
  const qq = (stage: 'plan' | 'execution') => stageApprovalCard(detail, stage, () => undefined)
  return { html: renderToStaticMarkup(<PlanReview detail={detail} />), plan: qq('plan'), execution: qq('execution') }
}

it('distinguishes the project-wide direct lease from file-only write access, including in QQ summaries', () => {
  expect(requiresWorktree(serial.steps, 2)).toBe(false)
  expect(resourceScope(write, 'codex_app_server', false, false, true)).toMatchObject({ actual: ['.'], planned: ['src/a.ts'] })
  const { html, plan, execution } = approvalTexts(serial, direct)
  for (const view of [html, plan.blocks.join('\n'), execution.blocks.join('\n')]) {
    expect(view).toContain('项目原目录，修改立即生效，取消不会自动回滚')
    expect(view).toContain('src/a.ts')
    expect(view).not.toMatch(/副本|Git Worktree|单文件、未建目录|将被阻止|整个项目的合规文件/)
  }
  for (const card of [plan, execution]) expect(card.summary).toContain('取消不会自动回滚')
  expect(html).toContain('实际占用范围 · 整个项目目录（.）')
  expect(html).toContain('原目录操作 · 直接按批准范围编辑')
  expect(html).not.toContain('写回')
  expect(html).toContain('验收临时目录')
})

it('shows native Git checkout plus only declared extras across web and QQ, without exposing policy data', () => {
  expect(requiresWorktree(concurrent.steps, 2)).toBe(true)
  expect(requiresWorktree(concurrent.steps, 1)).toBe(false)
  for (const workspace_inputs of [undefined, ['.'], ['assets/input.json']]) {
    const { html, plan, execution } = approvalTexts(concurrent, { ...worktree, workspace_inputs })
    for (const view of [html, plan.blocks.join('\n'), execution.blocks.join('\n')]) {
      expect(view).toContain('Git Worktree')
      expect(view).toContain('Git 已跟踪文件')
      expect(view.includes('额外输入\nassets/input.json')).toBe(!!workspace_inputs?.includes('assets/input.json'))
      expect(view).not.toContain('额外输入\n.')
      expect(view).not.toMatch(/副本|未限定|整个项目的合规文件|private-digest|直接按批准范围编辑/)
    }
    for (const card of [plan, execution]) expect(card.summary).toContain('独立验收后写回')
    expect(html).toContain('整个独立工作树')
    expect(html).toContain('原件写回范围 · src/a.ts')
  }
})

it('keeps historical approvals accurate and shows native checkout as a revision to a legacy worktree', () => {
  const old = { ...worktree, workspace_git_native: undefined }
  const { html, plan, execution } = approvalTexts(serial, { ...old, workspace_access: 'copy', workspace_policy: undefined })
  for (const view of [html, plan.blocks.join('\n'), execution.blocks.join('\n')]) {
    expect(view).toContain('隔离文件副本，授权已失效')
    expect(view).not.toMatch(/直接按批准范围编辑|制作成员可在整个副本内工作/)
  }
  expect(html).toContain('未限定，纳入整个项目的合规文件')
  expect(approvalTexts(serial, old).html).toContain('未限定，纳入整个项目的合规文件')
  const changed = renderToStaticMarkup(<RevisionReview plan={concurrent} prior={serial} previous={old} envelope={worktree} scopeDetails={null} />)
  expect(changed).toContain('data-field="workspace_git_native"')
  expect(changed).toContain('Git 原生检出与合并')
  expect(changed).not.toContain('private-digest')
})

it('tells the planner which location the host enforces and keeps the direct chat request free of input selection', () => {
  expect(MASTER_PLAN_INSTRUCTIONS).toContain('开发步骤可与其他步骤并发时必须使用 Git Worktree')
  expect(MASTER_PLAN_INSTRUCTIONS).toContain('新计划和修订都不要自行填写 workspace_mode 或 workspace_access')
  expect(MASTER_PLAN_INSTRUCTIONS).toContain('禁止用根目录代替')
  const chat = masterChatInstructions({ request_workspace: { available: true } })
  expect(chat).toContain('申请在项目原目录直接执行')
  expect(chat).not.toMatch(/workspace_inputs|隔离副本/)
})
