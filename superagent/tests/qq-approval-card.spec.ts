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
it('renders a short scope as one Chinese card without frozen prompt JSON or transport metadata', () => {
  const card = stageApprovalCard(detail(), 'execution', () => undefined), rendered = approvalPages(card)
  expect(rendered.reviewable).toBe(true); expect(rendered.pages).toHaveLength(1)
  expect(rendered.pages[0]).toContain('工作目录：C:\\Project\\AGENTS')
  expect(rendered.pages[0]).toContain('工具权限：原生工具 · 只读')
  expect(rendered.pages[0]).toContain('允许联网：是')
  expect(rendered.pages[0]).toContain('最大并行数：1')
  expect(rendered.pages[0]).toContain('数据分析员'); expect(rendered.pages[0]).toContain('selected-model')
  expect(rendered.pages[0]).not.toMatch(/INTERNAL_PROMPT|generated_by|thread_id|internal-thread|"bindings"/)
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
it('preserves full command, path and unknown permission parameters, and omits only transport IDs', () => {
  const command = 'echo "[source](/private/file)"', cwd = 'C:\\Project\\AGENTS'
  const card = toolApprovalCard('item/commandExecution/requestApproval', { threadId: 'transport-thread', turnId: 'transport-turn', command, cwd,
    additionalPermissions: { network: true, write: ['/exact/path'] }, futureField: 'must stay visible' }, '总控')
  const text = approvalPages(card).pages.join('\n')
  expect(text).toContain(command); expect(text).toContain(cwd); expect(text).toContain('/exact/path')
  expect(text).toContain('网络：是'); expect(text).toContain('futureField：must stay visible')
  expect(text).not.toMatch(/transport-thread|transport-turn/)
})
it('renders question IDs and option descriptions needed for answering', () => {
  const card = toolApprovalCard('item/tool/requestUserInput', { questions: [{ id: 'color', question: '选择颜色', options: [{ label: '蓝', description: '用于表格' }] }] }, '总控')
  const text = approvalPages(card).pages.join('\n')
  expect(text).toContain('问题编号：color'); expect(text).toContain('选择颜色'); expect(text).toContain('用于表格')
})
