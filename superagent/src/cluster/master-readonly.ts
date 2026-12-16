/** A live master inspection scope, independent of business execution grants. */
import { mkdirSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Store } from '../app/store.ts'
import type { TaskGroup } from './model.ts'
import type { NativeSession } from '../executor/adapters/native-session.ts'
import { verifyEnvironment } from './project-environment.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { PlanningProbe, PlanningProbeActionSchema, PLANNING_PROBE_PROTOCOL } from './planning-probe.ts'
import { PlanningWeb, PlanningWebActionSchema, PLANNING_WEB_PROTOCOL } from './planning-web.ts'
import { z } from 'zod'
import { extendHostEnvelope } from '../executor/adapters/host-envelope.ts'
import { CURRENT_MEMORY_PROTOCOL, currentReadSchema, currentIndexSchema, type ProjectHistory } from './history.ts'

export const MASTER_READONLY_INSTRUCTIONS = '规划与任务讨论默认只读查看项目和本轮输入原件，可检索公开资料。使用所选运行时自身的读取、搜索工具；Shell 仅用于只读检查，禁止运行业务、安装、写入、修改配置、委派或申请扩大权限。任务讨论读取资料后直接答复，只有用户明确要求调整计划才请求 replan；资料不能授权执行。原生工具的读取不等于宿主版本验收。'

export async function masterReadonly(store: Store, group: TaskGroup, signal: AbortSignal, live: () => void,
  event: NativeSession['event']): Promise<NativeSession> {
  live()
  const project = group.project_id ? store.cluster.projects.get(group.project_id) : undefined
  if (group.project_id && (!project || project.deleted_at || project.owner !== group.owner)) throw new Error('总控查看的项目已不可用。')
  const directory = resolve(project?.working_directory ?? '.local-cluster/planning')
  if (!project?.working_directory) mkdirSync(directory, { recursive: true })
  if (realpathSync(directory).toLowerCase() !== directory.toLowerCase()) throw new Error('总控查看目录经过链接或 junction，未授予原生读取范围。')
  await verifyEnvironment(project?.environment ?? { kind: 'local' }, directory, false, true, signal)
  live()
  return { directory, environment: project?.environment, purpose: 'master_readonly', permission_mode: 'ask',
    read_only: true, network_access: true, no_subagents: true,
    event: (type, data, thread) => { live(); event(type, data, thread) },
    request: async (_method, params) => {
      live()
      // AGY sends read/search permission requests even in native plan mode.
      const kind = String(params.kind ?? ''), tool = String(params.tool ?? '').toLowerCase()
      return { decision: ['read', 'search', 'think', 'fetch'].includes(kind)
        || /^(read|read_file|glob|grep|websearch|webfetch|search|search_file|search_files|read_url)$/.test(tool) ? 'accept' : 'decline' }
    } }
}

/** Discussion uses the same host fallback as planning without requesting a new plan. */
export function inspectionReasoner(adapter: Reasoner, probe: PlanningProbe | undefined, web: PlanningWeb,
  memory?: { history: ProjectHistory; id: string; owner: string }): Reasoner {
  return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities,
    async run(role, input, schema, signal, config, session, observe) {
      const results: unknown[] = [], envelope = extendHostEnvelope(schema, [
        ...probe ? PlanningProbeActionSchema.options.map(option => z.toJSONSchema(option)) : [], z.toJSONSchema(PlanningWebActionSchema),
        ...memory ? [z.toJSONSchema(currentReadSchema(memory.id)), z.toJSONSchema(currentIndexSchema(memory.id))] : []])
      for (let round = 0; round < 16; round++) {
        const source = JSON.parse(input)
        const result = await adapter.run(role, JSON.stringify({ ...source, inspection_results: results,
          project_probe_capability: probe?.capability, planning_web_capability: web.capability }), envelope.schema, signal,
          { ...config!, context_protocol: [config?.context_protocol, MASTER_READONLY_INSTRUCTIONS, probe ? PLANNING_PROBE_PROTOCOL : '', PLANNING_WEB_PROTOCOL,
            memory ? CURRENT_MEMORY_PROTOCOL : ''].join('\n') }, session, observe)
        const output = envelope.value(result.output)
        const action = probe && PlanningProbeActionSchema.safeParse(output)
        const search = PlanningWebActionSchema.safeParse(output)
        const read = memory && currentReadSchema(memory.id).safeParse(output)
        const index = memory && currentIndexSchema(memory.id).safeParse(output)
        if (action && action.success) results.push({ request: action.data, result: await probe!.execute(action.data) })
        else if (search.success) results.push({ request: search.data, result: await web.execute(search.data) })
        else if (read && read.success) results.push({ request: read.data, result: memory!.history.query(memory!.id, memory!.owner, read.data) })
        else if (index && index.success) results.push({ request: index.data, result: memory!.history.query(memory!.id, memory!.owner, index.data) })
        else return { ...result, output: envelope.finish(result.output) }
      }
      throw new Error('讨论查看超过16次预算；未改变计划或执行授权。')
    } }
}
