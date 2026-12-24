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
import { CURRENT_MEMORY_PROTOCOL, HistoryQuerySchema, currentReadSchema, currentIndexSchema, type ProjectHistory } from './history.ts'
import { HISTORY_PROTOCOL } from './master-prompts.ts'
import { delegationTool } from '../executor/adapters/single-agent.ts'
import { CHECK_PROTOCOL, MeetingCheckSchema, type MeetingCheck } from './meeting-check.ts'

export const MASTER_READONLY_INSTRUCTIONS = '规划与任务讨论默认只读查看项目和本轮输入原件，仅在本轮允许联网时可检索公开资料。使用所选运行时自身的读取、搜索工具；Shell 仅用于只读检查，禁止运行业务、安装、写入、修改配置、委派或申请扩大权限。任务讨论读取资料后直接答复，只有用户明确要求调整计划才请求 replan；资料不能授权执行。原生工具的读取不等于宿主版本验收。'
export const MEETING_READONLY_INSTRUCTIONS = '会议原生工具仅限只读调查，可独立阅读授权项目源码、搜索项目文件、查阅本轮附件与授权项目历史，并在本轮允许联网时检索或读取公开资料。实际测试只能使用本轮 Schema 提供的宿主 meeting_test 动作。禁止直接调用原生业务命令、修改正式源码、派发执行任务、委派子 Agent 或自行批准权限。'
export const CONSULTATION_READONLY_INSTRUCTIONS = '本次为受总控邀请的临时只读协作：仅可在当前授权范围内阅读给定附件、查阅授权项目源码和文件，并在本轮允许联网时检索公开资料。禁止修改或写入文件、执行业务命令、递归委派子 Agent、直接回复用户或批准任何权限。只读审阅不构成正式独立验收。'

export async function readonlyInvestigation(store: Store, group: Pick<TaskGroup, 'project_id' | 'owner'>, signal: AbortSignal, live: () => void,
  event: NativeSession['event'], options: { network_access?: boolean; scope_id?: string } = {}): Promise<NativeSession> {
  live()
  const project = group.project_id ? store.cluster.projects.get(group.project_id) : undefined
  if (group.project_id && (!project || project.deleted_at || project.owner !== group.owner)) throw new Error('查看的项目已不可用。')
  const directory = resolve(project?.working_directory ?? '.local-cluster/planning')
  if (!project?.working_directory) mkdirSync(directory, { recursive: true })
  if (realpathSync(directory).toLowerCase() !== directory.toLowerCase()) throw new Error('查看目录经过链接或 junction，未授予原生读取范围。')
  const networkAccess = options.network_access ?? true
  await verifyEnvironment(project?.environment ?? { kind: 'local' }, directory, true, networkAccess, signal)
  live()
  return { directory, environment: project?.environment, purpose: 'master_readonly', permission_mode: 'ask',
    read_only: true, network_access: networkAccess, no_subagents: true, ...(options.scope_id ? { scope_id: options.scope_id } : {}),
    event: (type, data, thread) => { live(); event(type, data, thread) },
    request: async (_method, params) => {
      live()
      // AGY sends read/search permission requests even in native plan mode.
      const kind = String(params.kind ?? ''), tool = String(params.tool ?? '').toLowerCase()
      if (delegationTool(tool)) return { decision: 'decline' }
      if (!networkAccess && /^(websearch|webfetch|searchweb|readurl|fetchurl)$/.test(tool.replace(/[-_ ]/g, ''))) return { decision: 'decline' }
      const allowedKinds = networkAccess ? ['read', 'search', 'think', 'fetch'] : ['read', 'search', 'think']
      const localRead = /^(read|read_file|view_file|view_file_outline|view_code_item|glob|grep|list_directory|list_dir|search|search_file|search_files|find_by_name|file_inspect|document_read|read_bytes)$/.test(tool)
      const webRead = networkAccess && /^(websearch|webfetch|search_web|read_url|web_fetch)$/.test(tool)
      return { decision: allowedKinds.includes(kind) || localRead || webRead ? 'accept' : 'decline' }
    } }
}

export async function masterReadonly(store: Store, group: Pick<TaskGroup, 'project_id' | 'owner' | 'network_access'>, signal: AbortSignal, live: () => void,
  event: NativeSession['event']): Promise<NativeSession> {
  return readonlyInvestigation(store, group, signal, live, event, { network_access: group.network_access })
}

/** Discussion and readonly investigation reuse the same host fallback without authorizing writes or plans. */
export function inspectionReasoner(adapter: Reasoner, probe: PlanningProbe | undefined, web: PlanningWeb | undefined,
  memory?: { history: ProjectHistory; id: string; owner: string; search?: boolean },
  options: { instruction?: string; afterInspection?: string; check?: (input: MeetingCheck) => Promise<unknown>
    onAction?: (record: { kind: 'probe' | 'web' | 'history'; action: string }) => void } = {}): Reasoner {
  const readonlyNote = options.instruction ?? MASTER_READONLY_INSTRUCTIONS
  // visibleReasoner can re-enter this wrapper after an intermediate message.
  // Only a continuation of the same host-owned turn may reuse its receipts.
  const receipts = new WeakMap<object, { signal: AbortSignal; results: unknown[] }>()
  return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities,
    async run(role, input, schema, signal, config, session, observe) {
      const turn = config?.visible_output
      const previous = turn && receipts.get(turn)
      const results: unknown[] = previous?.signal === signal ? previous.results : []
      if (turn) receipts.set(turn, { signal, results })
      const envelope = extendHostEnvelope(schema, [
        ...options.check ? [z.toJSONSchema(MeetingCheckSchema)] : [],
        ...probe ? PlanningProbeActionSchema.options.map(option => z.toJSONSchema(option)) : [],
        ...web ? [z.toJSONSchema(PlanningWebActionSchema)] : [],
        ...memory ? (memory.search ? HistoryQuerySchema.options.map(option => z.toJSONSchema(option))
          : [z.toJSONSchema(currentReadSchema(memory.id)), z.toJSONSchema(currentIndexSchema(memory.id))]) : []])
      for (let round = results.length; round < 16; round++) {
        const source = JSON.parse(input)
        const result = await adapter.run(role, JSON.stringify({ ...source, inspection_results: results,
          ...(probe ? { project_probe_capability: probe.capability } : {}),
          ...(web ? { planning_web_capability: web.capability } : {}),
          ...(memory?.search ? { history_capability: { max_queries: 8 } } : {}),
          ...(results.length && options.afterInspection ? { after_inspection: options.afterInspection } : {}) }), envelope.schema, signal,
          { ...config!, context_protocol: [config?.context_protocol,
            // agentInstructions supplies these same fixed rules on every meeting / consultation adapter.
            config?.prompt_purpose === 'meeting' && readonlyNote === MEETING_READONLY_INSTRUCTIONS
              || config?.prompt_purpose === 'consultation' && readonlyNote === CONSULTATION_READONLY_INSTRUCTIONS ? '' : readonlyNote,
            options.check ? CHECK_PROTOCOL : '', probe ? PLANNING_PROBE_PROTOCOL : '',
            web ? PLANNING_WEB_PROTOCOL : '', memory ? CURRENT_MEMORY_PROTOCOL : '', memory?.search ? HISTORY_PROTOCOL : ''].filter(Boolean).join('\n') }, session, observe)
        const output = envelope.value(result.output)
        const action = probe && PlanningProbeActionSchema.safeParse(output)
        const search = web && PlanningWebActionSchema.safeParse(output)
        const historyAction = memory && (memory.search ? HistoryQuerySchema.safeParse(output)
          : (() => {
            const read = currentReadSchema(memory.id).safeParse(output)
            return read.success ? read : currentIndexSchema(memory.id).safeParse(output)
          })())
        const check = options.check && MeetingCheckSchema.safeParse(output)
        if (check && check.success) {
          results.push({ request: { action: 'meeting_test' }, result: await options.check!(check.data) })
        } else if (action && action.success) {
          options.onAction?.({ kind: 'probe', action: action.data.action })
          results.push({ request: action.data, result: await probe!.execute(action.data) })
        } else if (search && search.success) {
          options.onAction?.({ kind: 'web', action: search.data.action })
          results.push({ request: search.data, result: await web!.execute(search.data) })
        } else if (historyAction && historyAction.success) {
          options.onAction?.({ kind: 'history', action: historyAction.data.action })
          let value: unknown
          try { value = memory!.history.query(memory!.id, memory!.owner, historyAction.data) }
          catch { value = { error: 'history_scope', message: '历史读取被拒绝或超出范围。' } }
          results.push({ request: historyAction.data, result: value })
        } else return { ...result, output: envelope.finish(result.output) }
      }
      throw new Error('讨论查看超过16次预算；未改变计划或执行授权。')
    } }
}
