import { expect, it } from 'vitest'
import { bindingText, comparePlans } from '../src/client/plan-comparison.ts'
import type { ExecutionEnvelope, PlanRevision, PlanStep } from '../src/cluster/model.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'

const step = (id: string, extra: Partial<PlanStep> = {}): PlanStep => ({
  id, title: id, role: 'executor', acceptance: '验证导出', depends_on: [], ...extra,
})
const prior: PlanRevision = { id: 'v1', task_group_id: 'checkout', revision: 1, hash: 'first', created_at: '2026-12-25',
  steps: [step('build'), step('verify', { role: 'verifier', depends_on: ['build'] }), step('docs'), step('retired')] }
const plan: PlanRevision = { ...prior, id: 'v2', revision: 2, hash: 'second',
  steps: [prior.steps[1]!, prior.steps[0]!, prior.steps[2]!, step('extra', { role: 'verifier', depends_on: ['build'] })],
  changes: { base_hash: prior.hash, reason: '重新验证候选版本', links: [{ from: ['retired'], to: [] }],
    actions: [{ step_id: 'verify', action: 'reverify', session: 'new', reason: '原独立验收尚未执行' },
      { step_id: 'build', action: 'modify', session: 'resume' }],
    changed: ['verify', 'build', 'extra'], removed: ['retired'], preserved: ['docs'], downstream: ['docs'] } }
const envelope: ExecutionEnvelope = { id: 'scope', hash: 'scope-hash', task_group_id: prior.task_group_id,
  plan_hash: prior.hash, created_at: prior.created_at, runtime: 'agent_profiles', working_directory: 'D:/checkout',
  tools: ['native-read-only'], external_data: '仅脱敏样本', environment: { kind: 'local' }, network_access: false, max_workers: 1 }

it('groups by approved impact, even when the text of a modified or reverified step did not change', () => {
  const result = comparePlans(plan, prior)
  expect(result.items.map(item => [item.id, item.kind])).toEqual([
    ['verify', '复验'], ['build', '修改'], ['docs', '保留'], ['extra', '新增'], ['retired', '取消'],
  ])
  expect(result.items[0]).toMatchObject({ old: prior.steps[1], action: plan.changes!.actions![0], fields: [] })
  expect(result.items[1]?.action?.session).toBe('resume')
  expect(result.items[4]?.old).toBe(prior.steps[3])
  expect(result.items[4]?.step).toBeUndefined()
  expect(result.change?.downstream).toEqual(['docs'])
})

it('never carries approval actions or claims of reuse across unrelated historical comparisons', () => {
  const other = { ...prior, hash: 'older', steps: prior.steps.map(s => s.id === 'verify' ? { ...s, title: '原验收' } : s) }
  for (const result of [comparePlans(plan, other), comparePlans({ ...plan, changes: undefined }, other)]) {
    expect(result.change).toBeUndefined()
    expect(result.items.every(item => !item.action)).toBe(true)
    expect(result.items.map(item => item.kind)).toEqual(['调整', '未变', '未变', '新增', '取消'])
    expect(result.items[0]?.fields).toEqual([{ key: 'title', label: '步骤', before: '原验收', after: 'verify' }])
  }
})

it('compares the effective envelopes and falls back to plan scopes when no envelope was saved', () => {
  const candidate: ExecutionEnvelope = { ...envelope, runtime: 'codex_app_server', working_directory: 'D:/other',
    environment: { kind: 'conda', executable: 'conda.exe', prefix: 'test' }, network_access: true, tools: ['native'],
    external_data: '项目材料', permission_mode: 'auto', max_workers: 2 }
  const next = { ...plan, goal: '导出', constraints: ['不覆盖'], approach: '临时文件', deliverables: ['CSV'], execution: envelope }
  const result = comparePlans(next, { ...prior, execution: candidate }, candidate, envelope)
  expect(result.business.map(f => f.key)).toEqual(['goal', 'deliverables', 'approach', 'constraints'])
  expect(result.scope.map(f => f.key)).toEqual(['working_directory', 'environment', 'runtime', 'permission_mode', 'tools', 'network_access', 'external_data', 'max_workers'])
  expect(result.scope.find(f => f.key === 'network_access')).toMatchObject({ before: false, after: true })
  expect(comparePlans({ ...next, execution: candidate }, { ...prior, execution: envelope }).scope).toEqual(result.scope)
})

it('explains a change of isolation backend even when the logical project directory stays the same', () => {
  const base = { ...envelope, workspace_mode: 'isolated' as const }
  const result = comparePlans(plan, prior, { ...base, workspace_access: 'worktree', workspace_policy: 'private-git-policy' },
    { ...base, workspace_access: 'copy' })
  expect(result.scope).toEqual([{ key: 'workspace_access', label: '工作区权限', before: 'copy', after: 'worktree' }])
})

it('retains the raw gate, history and write scope data for comparison, including explicit no-write', () => {
  const before = step('A', { acceptance_items: [{ id: 'device', outcome: '验收' }] })
  const after = step('A', {
    title: '交付', phase: '四', role: 'document_builder', agent_id: 'writer', depends_on: ['B'],
    acceptance: '发布', exclusive_resources: ['device:test'], acceptance_items: [{ id: 'device', outcome: '验收', required_environment: 'device',
      defer: { condition: '借到真机', owner: 'verifier', due_step: 'ship' } }], requires_acceptance: ['other'], release_after_verification: ['B'],
    input_files: [{ path: 'input.txt', from_step: 'B' }], output_files: ['output.txt'], write_paths: [],
    reuse_artifact_ids: ['old'], reference_artifact_ids: ['notes'], references: [{ source_task_id: 'past', source_ids: [1], text: '说明' }],
  })
  const fields = comparePlans({ ...prior, steps: [after] }, { ...prior, steps: [before] }).items[0]!.fields
  expect(fields.map(f => f.key).sort()).toEqual(Object.keys(after).filter(k => k !== 'id').sort())
  expect(fields.find(f => f.key === 'write_paths')).toMatchObject({ before: undefined, after: [] })
  expect(fields.find(f => f.key === 'acceptance_items')).toMatchObject({ before: before.acceptance_items, after: after.acceptance_items })
})

it('uses the authorized member for a role-only plan and exposes only public labels from the binding', () => {
  const config: ReasoningConfiguration = {
    agent: { id: 'executor', name: '小王', enabled: true, role: 'executor', description: 'private-description', agent_md: 'private-instruction',
      model: '', runtime: 'codex_app_server', version: 4, reasoning_effort: 'high', service_tier: 'default',
      skills: [{ id: 'shared', name: '资料核对', content: 'private-skill' }], prompts: [{ id: 'p', name: 'private-name', content: 'private-content' }] },
    runtime: { path: 'private-file', api_key_env: 'private-variable', version: 1, model: 'test-model' },
  }
  const saved = { ...envelope, bindings: [{ step_id: 'build', configuration: config }] }
  const next = { ...prior, steps: [step('build', { agent_id: 'executor', reuse_artifact_ids: [], reference_artifact_ids: [], release_after_verification: [] })] }
  expect(comparePlans(next, prior, saved, saved).items[0]?.fields).toEqual([])
  const updated = { ...config, agent: { ...config.agent, version: 5, service_tier: 'priority' as const } }
  const fields = comparePlans(next, prior, { ...saved, bindings: [{ step_id: 'build', configuration: updated }] }, saved).items[0]!.fields
  expect(fields.map(f => f.key)).toEqual(['binding'])
  expect(bindingText(fields[0]?.before)).toContain('速度设置 标准')
  const rendered = bindingText(fields[0]?.after)
  for (const label of ['小王', 'executor', 'test-model', '配置 v5', '推理强度 high', '速度设置 快速', '资料核对']) expect(rendered).toContain(label)
  expect(rendered).not.toContain('private-')
  expect(bindingText(undefined)).toBe('未保存成员快照')
})
