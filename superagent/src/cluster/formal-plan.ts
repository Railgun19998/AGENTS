/** Shared model-facing contract. Host permissions, project ownership and effective bindings are checked by Engine. */
import type { ClusterSettings } from './configuration.ts'
import type { Store } from '../app/store.ts'
import { ClusterError, type TaskGroup } from './model.ts'
import { GeneratedPlanSchema } from './schema.ts'
import { parsePlanInput, planError } from './plan-correction.ts'

export const PLAN_BUSINESS_INSTRUCTIONS = '按用户原始需求及最新决定核对实际交付。goal 写获批后要完成的业务目标，constraints 逐项保留用户明确的业务约束，deliverables 列出可核验成果，approach 说明技术路线、并行与复验安排。讨论、调查阶段的临时限制不属于执行约束。不要复制会议草稿、以分析替代实施或擅自扩大权限。'

function members(settings: ClusterSettings) {
  return settings.agents().filter(agent => agent.enabled && agent.id !== 'planner' && agent.role !== 'orchestrator')
}

/** A plan can remain in storage while a legacy meeting is being repaired. Never reintroduce it via previous_plan. */
export function contextPlan(store: Store, group: TaskGroup) {
  if (!group.plan_id) return
  if (group.memory_boundary !== undefined) {
    const first = store.memory.entries.find?.(group.id, 'plan:' + group.plan_id + ':0')
    if (!first || first.seq <= group.memory_boundary || first.superseded_by) return
  }
  return store.cluster.plans.get(group.plan_id)
}

export function executionTeam(settings: ClusterSettings) {
  return members(settings).map(agent => ({ id: agent.id, name: agent.name, role: agent.role, description: agent.description,
    runtime: agent.runtime, model: agent.model || settings.runtime(agent.runtime).model,
    skills: settings.resolveAgentSkills(agent).skills.map(skill => ({ name: skill.name })) }))
}

export function formalPlan(output: unknown, settings: ClusterSettings, read: Set<number>, directory?: string) {
  const plan = parsePlanInput(GeneratedPlanSchema, output, 'plan')
  if (directory && !plan.execution) throw planError(new ClusterError(400, 'execution_required', '未返回项目执行设定，请补全 execution。'),
    { field: 'execution', message: '项目已绑定工作目录，计划缺少执行设定。' })
  // The storage schema defaults legacy proposals to online. Never infer that permission on new output.
  if (plan.execution && (plan.goal || plan.constraints || plan.approach || plan.deliverables)
    && typeof (output as { execution: { network_access?: boolean } }).execution.network_access !== 'boolean')
    throw planError(new ClusterError(400, 'network_scope', '请明确填写 execution.network_access，不能推断联网范围。'),
      { field: 'execution.network_access', message: '计划未声明布尔类型的联网范围。' })
  const roster = members(settings)
  for (const step of plan.steps) {
    const candidates = roster.filter(agent => agent.role === step.role && (!step.agent_id || agent.id === step.agent_id))
    if (candidates.length !== 1) throw planError(new ClusterError(409, 'agent_unavailable', '计划未指定唯一可用的 Agent，或 Agent 与角色不匹配；请重新规划并明确 agent_id。'),
      { stepId: step.id, field: 'agent_id', message: `agent_id 和 role 必须唯一匹配可用成员，当前匹配 ${candidates.length} 人。` })
    step.agent_id = candidates[0]!.id
    for (const [index, ref] of (step.references ?? []).entries()) {
      const unread = ref.source_ids.findIndex(seq => !read.has(seq))
      if (unread >= 0) throw planError(new ClusterError(403, 'unread_reference', '计划请求引用尚未读取的历史原文。'),
        { stepId: step.id, field: `references[${index}].source_ids[${unread}]`, message: '本次规划尚未读取引用的历史原文。' })
    }
  }
  return plan
}
