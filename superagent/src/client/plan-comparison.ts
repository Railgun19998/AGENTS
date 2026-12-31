import { independentVerification, type ExecutionEnvelope, type PlanRevision, type PlanStep, type RevisionRequest } from '../cluster/model.ts'
import type { ReasoningConfiguration } from '../cluster/configuration-model.ts'
import { codexSpeedLabel } from './codex-speed.tsx'

export interface FieldChange {
  key: string
  label: string
  before: unknown
  after: unknown
}
export interface ItemChange {
  id: string
  step?: PlanStep
  old?: PlanStep
  kind: '修改' | '新增' | '复验' | '保留' | '取消' | '调整' | '未变'
  fields: FieldChange[]
  action?: NonNullable<RevisionRequest['actions']>[number]
}
export interface PlanComparison {
  business: FieldChange[]
  scope: FieldChange[]
  items: ItemChange[]
  change?: PlanRevision['changes']
}

const businessFields = [['goal', '业务目标'], ['deliverables', '交付物'], ['approach', '技术路线'], ['constraints', '业务约束']] as const
const scopeFields = [['working_directory', '工作目录'], ['environment', '执行环境'], ['runtime', '执行入口'], ['permission_mode', '操作权限'],
  ['workspace_mode', '执行位置'], ['workspace_access', '工作区权限'], ['workspace_git_native', '工作树准备方式'], ['workspace_inputs', '工作区输入范围'],
  ['tools', '工具权限'], ['network_access', '联网'], ['external_data', '对外数据'], ['max_workers', '计划批准上限']] as const
const stepFields = [['title', '步骤'], ['phase', '阶段'], ['role', '角色'], ['agent_id', '成员'], ['depends_on', '依赖'], ['acceptance', '验收'],
  ['exclusive_resources', '独占资源'], ['acceptance_items', '验收场景'], ['requires_acceptance', '启动条件'],
  ['release_after_verification', '验收后释放'], ['input_files', '输入'], ['output_files', '输出'], ['write_paths', '写入'],
  ['reuse_artifact_ids', '复用'], ['reference_artifact_ids', '参考资料'], ['references', '历史引用']] as const

// These are plain snapshot values. Object property order is incidental, array order is meaningful.
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => same(v, b[i]))
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(b)) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(key =>
    Object.hasOwn(b, key) && same(Reflect.get(a, key), Reflect.get(b, key)))
}

/** Compare the whole saved configuration, but only display the fields approved for the review UI. */
export function bindingText(value: unknown): string {
  const config = value as ReasoningConfiguration | undefined
  const agent = config?.agent
  if (!agent) return '未保存成员快照'
  return [agent.name, agent.id, agent.runtime, agent.model || config.runtime?.model || '原生默认模型', '配置 v' + agent.version,
    agent.reasoning_effort && '推理强度 ' + agent.reasoning_effort,
    agent.runtime === 'codex_app_server' && '速度设置 ' + codexSpeedLabel(agent.service_tier),
    agent.skills?.length && 'Skill ' + agent.skills.map(skill => skill.name).join('、')].filter(Boolean).join(' · ')
}

export function comparePlans(plan: PlanRevision, prior: PlanRevision, envelope?: ExecutionEnvelope, previous?: ExecutionEnvelope): PlanComparison {
  const change = plan.changes?.base_hash === prior.hash ? plan.changes : undefined
  const business: FieldChange[] = [], scope: FieldChange[] = []
  for (const [key, label] of businessFields) {
    if (!same(prior[key], plan[key])) business.push({ key, label, before: prior[key], after: plan[key] })
  }
  const before = previous ?? prior.execution, after = envelope ?? plan.execution
  for (const [key, label] of scopeFields) {
    if (!same(before?.[key], after?.[key])) scope.push({ key, label, before: before?.[key], after: after?.[key] })
  }

  const oldSteps = new Map(prior.steps.map(step => [step.id, step]))
  const oldBindings = new Map(previous?.bindings?.map(binding => [binding.step_id, binding.configuration]))
  const bindings = new Map(envelope?.bindings?.map(binding => [binding.step_id, binding.configuration]))
  const actions = new Map(change?.actions?.map(action => [action.step_id, action]))
  const changed = new Set(change?.changed), preserved = new Set(change?.preserved)
  const items = plan.steps.map((step): ItemChange => {
    const id = step.id, old = oldSteps.get(id), action = actions.get(id)
    if (!old) return { id, step, action, kind: '新增', fields: [] }
    oldSteps.delete(id)
    const initial = oldBindings.get(id), next = bindings.get(id)
    const fields: FieldChange[] = []
    for (const [key, label] of stepFields) {
      // Older plans only named a role. Resolve the actual member from each authorized snapshot.
      const a = key === 'agent_id' ? old.agent_id ?? initial?.agent.id : old[key]
      const b = key === 'agent_id' ? step.agent_id ?? next?.agent.id : step[key]
      const optionalList = key === 'reference_artifact_ids' || key === 'reuse_artifact_ids' || key === 'release_after_verification'
      if (!same(optionalList ? a ?? [] : a, optionalList ? b ?? [] : b)) fields.push({ key, label, before: a, after: b })
    }
    if (!same(initial, next)) fields.push({ key: 'binding', label: '成员配置', before: initial, after: next })
    // A restart may change no fields at all. For an arbitrary historical pair we only know field differences.
    const kind = changed.has(id) ? independentVerification(step) ? '复验' : '修改'
      : preserved.has(id) ? '保留' : fields.length ? '调整' : '未变'
    return { id, step, old, action, kind, fields }
  })
  for (const [id, old] of oldSteps) items.push({ id, old, kind: '取消', fields: [] })
  return { business, scope, items, change }
}
