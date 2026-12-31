/** The shared library is separate from the Skills already bound to an Agent. */
import { z } from 'zod'
import type { ClusterSettings } from './configuration.ts'
import { actionTool, tool, type Tool } from './communication.ts'
import { isApiRuntime, type RuntimeId } from './model.ts'
import { MAX_SKILL_ACTIONS, SkillActionSchema } from './skills.ts'

export function skillCapability(settings: ClusterSettings) {
  const { version, items } = settings.skills()
  return { library: { version, items: items.map(({ id, name, description }) => ({ id, name, description })) }, max_actions: MAX_SKILL_ACTIONS }
}

/** Construct once per input. Native tool names stay fixed for the lifetime of a CLI thread. */
export function skillTools(runtime: RuntimeId, settings: ClusterSettings, valid: () => void, invoke: Tool['run']): Tool[] {
  const describe = () => {
    valid()
    const catalog = skillCapability(settings)
    return { ...catalog, instruction: '仅按用户明确要求变更。安装用用户给出的正文。expected_version 取库版本，安装不自动启用。只按回执确认结果。' }
  }
  const apply: Tool['run'] = async (input, call) => {
    valid()
    const result = await invoke(input, call)
    const version = settings.skills().version
    const receipt = result.result
    if (receipt && typeof receipt === 'object' && 'error' in receipt)
      return { ...result, version, state: 'failed', reason: receipt.error }
    return { ...result, version }
  }
  if (isApiRuntime(runtime)) {
    let actions: Tool[] | undefined
    const lookup = tool('skills', z.object({}).strict(), '查询共享 Skill 库，按需加载安装和卸载工具。', () => {
      const catalog = describe()
      actions ??= SkillActionSchema.options.map(schema => actionTool(schema, '仅按用户明确要求修改共享 Skill 库，使用当前版本。', apply))
      return { ...catalog, tools: actions.map(action => action.name) }
    })
    return [{ ...lookup, discovered: () => actions ?? [] }]
  }

  // Fixed-registration transports receive the two exact argument schemas only in the lookup receipt.
  let loaded = false
  const request = z.object({ change: z.object({}).catchall(z.unknown()).optional() }).strict()
  return [tool('skills', request, '先用 {} 查询共享 Skill 库及变更格式。仅用户要求安装或卸载时再传 change。', ({ change }, call) => {
    if (!change) {
      const receipt = { ...describe(), change: z.toJSONSchema(SkillActionSchema, { io: 'input' }) }
      loaded = true
      return receipt
    }
    if (!loaded) return { state: 'failed', reason: '请先用 {} 查询本轮 Skill 库版本及变更格式。' }
    const action = SkillActionSchema.safeParse(change)
    if (!action.success) return { state: 'failed', reason: 'Skill 变更参数不符合本轮格式，未执行。' }
    return apply(action.data, call)
  })]
}
