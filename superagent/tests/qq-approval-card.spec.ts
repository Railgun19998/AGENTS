import { expect, it } from 'vitest'
import { approvalPages, stageApprovalCard, toolApprovalCard } from '../src/cluster/qq-approval-card.ts'
import type { TaskGroupDetail } from '../src/cluster/model.ts'

function detail(): TaskGroupDetail {
  return { task: { permission_mode: 'ask' }, plan: { generated_by: { thread_id: 'internal-thread' }, steps: [
    { id: 'internal-one', role: 'analyst', agent_id: 'analyst', title: '检查数据', acceptance: '保留 0 和 null，核对单位。', depends_on: [], references: [{ text: '不推断未测试结果。' }] },
    { id: 'internal-two', role: 'verifier', title: '独立复验', acceptance: '核对当前成果版本。', depends_on: ['internal-one'] },
  ] }, envelope: { runtime: 'agent_profiles', working_directory: 'C:\\Project\\AGENTS', tools: ['native-read-only'], network_access: true,
    external_data: '仅项目源码、测试和本地记录', max_workers: 1, bindings: [{ step_id: 'internal-one', configuration: {
      agent: { id: 'analyst', name: '数据分析员', runtime: 'antigravity_cli', model: 'selected-model', version: 2, skills: [], agent_md: 'INTERNAL_PROMPT'.repeat(3000) }, runtime: {} } }] } } as unknown as TaskGroupDetail
}
it('builds a specific bounded tool overview from request fields while preserving full details', () => {
  const command = 'node scripts/check.mjs ' + '--verify '.repeat(45)
  const card = toolApprovalCard('item/commandExecution/requestApproval', {
    command, cwd: 'C:\\Project\\AGENTS', justification: '核对当前构建',
    additionalPermissions: { network: true, write: ['C:\\Project\\AGENTS\\report.json'] },
  }, '研究')
  expect(card.summary).toContain('研究')
  expect(card.summary).toContain('node scripts/check.mjs')
  expect(card.summary).toContain('核对当前构建')
  expect(card.summary).toContain('写入：1. C:\\Project\\AGENTS\\report.json')
  expect(card.summary).not.toContain('网络')
  expect(Array.from(card.summary!).length).toBeLessThanOrEqual(1200)
  expect(approvalPages(card).pages.join('\n')).toContain(command)
  const short = toolApprovalCard('item/fileChange/requestApproval', { changes: { 'src/a.ts': { type: 'update', diff: '+x' } } }, '开发')
  expect(short.summary).toContain('src/a.ts')
  expect(short.blocks.join('\n')).toContain('审批事项概览')
})
it('bounds an overview with every supported field and never infers read-only safety from a command', () => {
  const card = toolApprovalCard('item/commandExecution/requestApproval', { command: 'Get-Content x; Remove-Item y',
    tool: '工'.repeat(1000), cwd: '目'.repeat(1000), reason: '原'.repeat(1000), paths: Array.from({ length: 20 }, () => '路'.repeat(1000)),
    permissions: { network: true, fileSystem: { write: ['write-path'] } }, futureField: '完整参数',
  }, '员'.repeat(1000))
  expect(Array.from(card.summary!).length).toBeLessThanOrEqual(1200)
  expect(card.summary).not.toContain('仅查看')
  expect(card.blocks.join('\n')).toContain('futureField：完整参数')
  expect(card.blocks).toContain('执行者：' + '员'.repeat(1000))
})
it('renders a short scope as one Chinese card without frozen prompt JSON or transport metadata', () => {
  const card = stageApprovalCard(detail(), 'execution', () => undefined), rendered = approvalPages(card)
  expect(rendered.reviewable).toBe(true); expect(rendered.pages).toHaveLength(1)
  expect(rendered.pages[0]).toContain('工作目录：C:\\Project\\AGENTS')
  expect(rendered.pages[0]).toContain('工具权限：原生工具 · 只读')
  expect(rendered.pages[0]).toContain('操作权限：请求批准')
  expect(rendered.pages[0]).not.toContain('联网')
  expect(card.summary).not.toContain('联网')
  expect(rendered.pages[0]).toContain('计划批准上限：1')
  expect(rendered.pages.join('')).toContain('正式成员可在本任务内互相提问')
  expect(rendered.pages[0]).toContain('数据分析员'); expect(rendered.pages[0]).toContain('selected-model')
  expect(rendered.pages[0]).not.toMatch(/INTERNAL_PROMPT|generated_by|thread_id|internal-thread|"bindings"/)
})
it('uses the frozen scope permission and reports only explicit offline restrictions as runtime conditions', () => {
  const current = detail()
  current.envelope!.permission_mode = 'auto'
  delete current.envelope!.network_access
  const execution = () => approvalPages(stageApprovalCard(current, 'execution', () => undefined)).pages.join('\n')
  expect(execution()).toContain('操作权限：帮我批准')
  expect(execution()).not.toContain('联网')
  current.envelope!.network_access = false
  expect(execution()).toContain('此任务已限制联网。')
  expect(execution()).not.toContain('允许联网')
  current.task.network_access = false
  delete current.envelope
  const plan = approvalPages(stageApprovalCard(current, 'plan', () => undefined)).pages.join('\n')
  expect(plan).toContain('操作权限：请求批准')
  expect(plan).toContain('此任务已限制联网。')
  expect(plan).not.toContain('允许联网')
})
it('preserves every plan step, acceptance and reference, and labels dependencies by step number', () => {
  const card = stageApprovalCard(detail(), 'plan', () => undefined), text = approvalPages(card).pages.join('\n')
  expect(text).toContain('步骤 1：检查数据'); expect(text).toContain('步骤 2：独立复验')
  expect(text).toContain('保留 0 和 null，核对单位。'); expect(text).toContain('不推断未测试结果。')
  expect(text).toContain('依赖：第 1 步'); expect(text).not.toContain('internal-one')
  expect(text).toContain('本轮已安排独立验收。')
})
it('shows omitted independent acceptance in both the plan overview and its full details', () => {
  const current = detail(); current.plan!.steps = current.plan!.steps.filter(step => step.role !== 'verifier')
  const card = stageApprovalCard(current, 'plan', () => undefined)
  expect(card.summary).toContain('本轮未安排独立验收。')
  expect(approvalPages(card).pages.join('\n')).toContain('本轮未安排独立验收。')
})
it('describes the controller-approved revision and strict session requirement without assigning downstream work', () => {
  const current = detail()
  const plan = current.plan!
  plan.revision = 2
  plan.baseline = plan.steps.map(s => ({ step_id: s.id, ticket_id: 'private-ticket-' + s.id, attempts: 1 }))
  plan.changes = { base_hash: 'v1', reason: '复查一项', changed: ['internal-two'], removed: [], preserved: ['internal-one'],
    links: [], downstream: [], actions: [{ step_id: 'internal-two', action: 'reverify', session: 'resume' }] }
  const text = approvalPages(stageApprovalCard(current, 'plan', () => undefined)).pages.join('\n')
  expect(text).toContain('保留　internal-one')
  expect(text).toContain('复验　internal-two')
  expect(text).toContain('必须接续原会话')
  expect(text).not.toContain('private-ticket-')
})
it('keeps complete semantic blocks together rather than splitting in the middle of a field', () => {
  const blocks = [1, 2, 3].map(index => `步骤 ${index}\n验收标准：${'核对原始记录。'.repeat(100)}`)
  const result = approvalPages({ title: '长计划', blocks })
  expect(result.reviewable).toBe(true); expect(result.pages).toEqual(blocks)
  expect(result.pages.every(page => Array.from(page).length <= 1200)).toBe(true)
})
it('requires web review for an indivisible long command without sending a truncated command', () => {
  const result = approvalPages(toolApprovalCard('item/commandExecution/requestApproval', { command: 'x'.repeat(7500) }, '总控'))
  expect(result.reviewable).toBe(false); expect(result.pages).toHaveLength(1)
  expect(result.pages[0]).toContain('网页完整审阅'); expect(result.pages[0]).not.toContain('xxx')
})
it('preserves full command, path and unknown permissions without presenting network access as an approval choice', () => {
  const command = 'echo "[source](/private/file)"', cwd = 'C:\\Project\\AGENTS'
  const request = { threadId: 'transport-thread', turnId: 'transport-turn', command, cwd, arguments: { network: 'literal-argument' },
    permissions: { network: { enabled: true }, futurePermission: 'kept' },
    additionalPermissions: { network: true, write: ['/exact/path'] }, futureField: 'must stay visible' }
  const card = toolApprovalCard('item/commandExecution/requestApproval', request, '总控')
  const text = approvalPages(card).pages.join('\n')
  expect(text).toContain(command); expect(text).toContain(cwd); expect(text).toContain('/exact/path')
  expect(text).toContain('futurePermission：kept'); expect(text).toContain('futureField：must stay visible')
  expect(text).toContain('参数：网络：literal-argument')
  expect(text).not.toMatch(/transport-thread|transport-turn|权限：网络|网络：是|enabled/)
  expect(request.additionalPermissions.network).toBe(true)
  expect(request.permissions.network).toEqual({ enabled: true })
  const networkOnly = toolApprovalCard('item/commandExecution/requestApproval', { command, permissions: { network: true } }, '总控')
  expect([networkOnly.summary, ...networkOnly.blocks].join('\n')).not.toMatch(/申请权限：|网络/)
})
it('renders question IDs and option descriptions needed for answering', () => {
  const card = toolApprovalCard('item/tool/requestUserInput', { questions: [{ id: 'color', question: '选择颜色', options: [{ label: '蓝', description: '用于表格' }] }] }, '总控')
  const text = approvalPages(card).pages.join('\n')
  expect(text).toContain('问题编号：color'); expect(text).toContain('选择颜色'); expect(text).toContain('用于表格')
})

it('renders a combined plan-and-execution card with frozen bindings when plan.hash matches envelope.plan_hash without leaking prompts', () => {
  const current = detail() as unknown as {
    task: { permission_mode: 'ask' }
    plan: { hash: string; generated_by: { thread_id: string }; steps: any[] }
    envelope: { plan_hash: string; runtime: string; working_directory: string; tools: string[]; network_access: boolean; external_data: string; max_workers: number; bindings: any[] }
  }
  current.plan.hash = 'sha256:' + 'a'.repeat(64)
  current.envelope.plan_hash = current.plan.hash
  current.envelope.bindings[0].configuration.agent.skills = [{ id: 'skill-1', name: '核对技能', description: '只读核对', content: 'INTERNAL_SKILL_CONTENT' }]
  current.envelope.bindings[0].configuration.agent.prompts = [{ id: 'prompt-1', name: '内部提示', content: 'INTERNAL_EXTRA_PROMPT' }]
  const card = stageApprovalCard(current as unknown as TaskGroupDetail, 'plan', () => undefined)
  const rendered = approvalPages(card), text = rendered.pages.join('\n')
  expect(card.title).toBe('待确认：计划与执行范围')
  expect(card.summary).toContain('计划与执行范围概览')
  expect(card.summary).toContain('同时确认计划、执行范围与执行者配置')
  expect(rendered.reviewable).toBe(true)
  expect(rendered.pages.every(page => Array.from(page).length <= 1200)).toBe(true)
  expect(text).toContain('本次将同时确认计划、执行范围与执行者配置，批准后直接开始执行。')
  expect(text).not.toContain('仍需单独确认执行范围')
  expect(text).toContain('工作目录：C:\\Project\\AGENTS')
  expect(text).toContain('执行者：数据分析员 · 检查数据')
  expect(text).toContain('运行时：Antigravity')
  expect(text).toContain('模型：selected-model')
  expect(text).toContain('配置版本：2')
  expect(text).toContain('Skill：核对技能')
  expect(text).not.toMatch(/INTERNAL_PROMPT|INTERNAL_SKILL_CONTENT|INTERNAL_EXTRA_PROMPT|generated_by|thread_id|internal-thread|"bindings"/)
})

it('falls back to original two-stage plan copy when envelope is missing or plan_hash mismatches', () => {
  const missing = detail() as unknown as { plan: { hash?: string }; envelope?: unknown }
  missing.plan.hash = 'sha256:' + 'b'.repeat(64)
  delete missing.envelope
  const missingCard = stageApprovalCard(missing as unknown as TaskGroupDetail, 'plan', () => undefined)
  expect(missingCard.title).toBe('待确认：任务计划')
  expect(missingCard.summary).toContain('计划概览 · 共 2 步')
  expect(missingCard.summary).toContain('请查看完整验收标准、参考要求及执行范围后决定。')
  expect(missingCard.blocks[0]).toContain('确认计划后仍需单独确认执行范围。')

  const mismatched = detail() as unknown as {
    plan: { hash: string }
    envelope: { plan_hash: string; working_directory: string; bindings: any[] }
  }
  mismatched.plan.hash = 'sha256:' + 'c'.repeat(64)
  mismatched.envelope.plan_hash = 'sha256:' + 'd'.repeat(64)
  mismatched.envelope.working_directory = 'C:\\Stale\\Directory'
  mismatched.envelope.bindings[0].configuration.agent.skills = [{ id: 'stale-skill', name: '旧技能', content: 'STALE' }]
  const mismatchedCard = stageApprovalCard(mismatched as unknown as TaskGroupDetail, 'plan', () => undefined)
  const mismatchedText = approvalPages(mismatchedCard).pages.join('\n')
  expect(mismatchedCard.title).toBe('待确认：任务计划')
  expect(mismatchedText).toContain('确认计划后仍需单独确认执行范围。')
  expect(mismatchedText).not.toContain('同时确认计划、执行范围与执行者配置')
  expect(mismatchedText).not.toContain('C:\\Stale\\Directory')
  expect(mismatchedText).not.toContain('配置版本：2')
  expect(mismatchedText).not.toContain('旧技能')
})

it('paginates long combined plans within 1200 chars and refuses oversized binding lines without truncation', () => {
  const longPlan = detail() as unknown as {
    plan: { hash: string; steps: any[] }
    envelope: { plan_hash: string; bindings: any[] }
  }
  longPlan.plan.hash = 'sha256:' + 'e'.repeat(64)
  longPlan.envelope.plan_hash = longPlan.plan.hash
  longPlan.plan.steps = Array.from({ length: 4 }, (_, index) => ({
    id: 'step-' + index, role: 'analyst', agent_id: 'analyst-' + index,
    title: '核对步骤 ' + (index + 1), acceptance: '核对原始数据与单位。'.repeat(35), depends_on: [],
  }))
  longPlan.envelope.bindings = longPlan.plan.steps.map((step, index) => ({
    step_id: step.id,
    configuration: {
      agent: { id: 'analyst-' + index, name: '执行成员' + (index + 1), runtime: 'antigravity_cli', model: 'selected-model', version: index + 1,
        skills: [{ id: 'sk-' + index, name: '技能' + (index + 1), content: 'HIDDEN' }], agent_md: 'HIDDEN_PROMPT' },
      runtime: {},
    },
  }))
  const card = stageApprovalCard(longPlan as unknown as TaskGroupDetail, 'plan', () => undefined)
  const paged = approvalPages(card)
  expect(paged.reviewable).toBe(true)
  expect(paged.pages.length).toBeGreaterThan(1)
  expect(paged.pages[0]).toBe(card.summary)
  expect(paged.pages.every(page => Array.from(page).length <= 1200)).toBe(true)
  expect(paged.pages.join('\n')).toContain('技能4')

  longPlan.envelope.bindings[0].configuration.agent.skills = [{ id: 'oversized', name: '极长技能'.repeat(400), content: 'HIDDEN' }]
  const oversized = approvalPages(stageApprovalCard(longPlan as unknown as TaskGroupDetail, 'plan', () => undefined))
  expect(oversized.reviewable).toBe(false)
  expect(oversized.pages).toHaveLength(1)
  expect(oversized.pages[0]).toContain('网页完整审阅')
  expect(oversized.pages[0]).not.toContain('极长技能')
})
