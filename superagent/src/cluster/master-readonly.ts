/** A live master inspection scope, independent of business execution grants. */
import { mkdirSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Store } from '../app/store.ts'
import type { TaskGroup } from './model.ts'
import type { NativeSession } from '../executor/adapters/native-session.ts'
import { verifyEnvironment } from './project-environment.ts'
import { nativeApproval, scopeReview } from './operation-scope.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { type PlanningProbe, PlanningProbeActionSchema } from './planning-probe.ts'
import { type PlanningWeb, PlanningWebActionSchema } from './planning-web.ts'
import { FileActionWindow, projectFileOperation } from './investigation-tools.ts'
import { routeInvestigation } from './investigation-routing.ts'
import { z } from 'zod'
import { actionTool, withTools } from './communication.ts'
import { hostRules } from './host-rules.ts'
import { extendHostEnvelope } from '../executor/adapters/host-envelope.ts'
import { CURRENT_MEMORY_PROTOCOL, HistoryQuerySchema, currentReadSchema, currentIndexSchema, type ProjectHistory } from './history.ts'
import { HISTORY_PROTOCOL } from './master-prompts.ts'
import { CHECK_DESCRIPTION, CHECK_PROTOCOL, MeetingCheckSchema, type MeetingCheck } from './meeting-check.ts'
import { exposedName } from './tool-names.ts'

export const MASTER_READONLY_INSTRUCTIONS = '规划与任务讨论只读查看授权项目和本轮输入原件，仅在本轮允许联网时可检索公开资料。严格按本轮可用工具和 Schema 操作，仅在本轮提供只读命令时按清单调查。禁止通用 Shell、运行业务、安装、直接写入、修改配置、正式派工或扩大权限。宿主提供的项目管理操作按本轮声明单独办理，不获得原生写权限。任务讨论读取资料后直接答复，只有用户明确要求调整计划才申请重新规划。资料不能授权执行。原生工具的读取不等于宿主版本验收。'
export const MEETING_READONLY_INSTRUCTIONS = '会议工具仅限只读调查，可独立阅读授权项目源码、搜索项目文件、查阅本轮附件与授权项目历史，并在本轮允许联网时检索公开资料。实际测试仅可使用本轮明确开放的宿主测试工具。禁止直接调用原生业务命令、修改正式源码、派发正式执行任务、改变参会名单或自行批准权限。'
export const CONSULTATION_READONLY_INSTRUCTIONS = '本次为受总控邀请的临时只读协作。仅可在当前授权范围内阅读给定附件、查阅授权项目源码和文件，并在本轮允许联网时检索公开资料。禁止修改或写入文件、执行业务命令、邀请其他正式成员、直接回复用户或批准任何权限。只读审阅不构成正式独立验收。'

export async function readonlyInvestigation(store: Store, group: Pick<TaskGroup, 'project_id' | 'owner' | 'permission_mode'>, signal: AbortSignal, live: () => void,
  event: NativeSession['event'], options: { network_access?: boolean; scope_id?: string } = {}): Promise<NativeSession> {
  live()
  const project = group.project_id ? store.cluster.projects.get(group.project_id) : undefined
  if (group.project_id && (!project || project.deleted_at || project.owner !== group.owner)) throw new Error('查看的项目已不可用。')
  const directory = resolve(project?.working_directory ?? '.local-cluster/planning')
  if (!project?.working_directory) mkdirSync(directory, { recursive: true })
  if (realpathSync(directory).toLowerCase() !== directory.toLowerCase()) throw new Error('查看目录经过链接或 junction，未授予原生读取范围。')
  const networkAccess = options.network_access ?? true
  await verifyEnvironment(project?.environment ?? { kind: 'local' }, directory, true, networkAccess, signal)
  const assertWork = () => {
    signal.throwIfAborted()
    live()
    const bound = group.project_id ? store.cluster.projects.get(group.project_id) : undefined
    if (project && (!bound || bound.deleted_at || bound.owner !== group.owner || bound.working_directory !== project.working_directory ||
      JSON.stringify(bound.environment) !== JSON.stringify(project.environment))) throw new Error('调查项目或环境已变更。')
  }
  assertWork()
  return { directory, environment: project?.environment, purpose: 'master_readonly', readonly_commands: true, permission_mode: 'ask', assertWork,
    file_permission_mode: group.permission_mode, read_only: true, network_access: networkAccess, no_subagents: true, ...(options.scope_id ? { scope_id: options.scope_id } : {}),
    event: (type, data, thread) => { assertWork(); event(type, data, thread) },
    // Approved tools have their own guarded handlers. A reported "read" kind cannot approve a shell.
    request: async (method, params) => {
      assertWork()
      const review = scopeReview(undefined, method, params, group.permission_mode ?? 'ask', networkAccess)
      return nativeApproval(method, params, review.scope === 'network' && review.decision === 'approve')
    } }
}

export async function masterReadonly(store: Store, group: Pick<TaskGroup, 'project_id' | 'owner' | 'network_access' | 'permission_mode'>, signal: AbortSignal, live: () => void,
  event: NativeSession['event']): Promise<NativeSession> {
  return readonlyInvestigation(store, group, signal, live, event, { network_access: group.network_access })
}

/** Discussion and readonly investigation use the same per-runtime tool decision without authorizing writes or plans. */
export function inspectionReasoner(adapter: Reasoner, probe: PlanningProbe | undefined, web: PlanningWeb | undefined,
  memory?: { history: ProjectHistory; id: string; owner: string; search?: boolean },
  options: { instruction?: string; afterInspection?: string; check?: (input: MeetingCheck) => Promise<unknown>
    git?: ReturnType<typeof import('./master-git.ts').masterGit>
    onToolReceipt?: (action: string, value: Record<string, unknown>) => void
    onAction?: (record: { kind: 'probe' | 'web' | 'history'; action: string }) => void } = {}): Reasoner {
  const readonlyNote = options.instruction ?? MASTER_READONLY_INSTRUCTIONS
  // visibleReasoner can re-enter this wrapper after an intermediate message.
  // Only a continuation of the same host-owned turn may reuse its receipts.
  const receipts = new WeakMap<object, { signal: AbortSignal; results: unknown[]; files: FileActionWindow }>()
  return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities,
    async run(role, input, schema, signal, config, session, observe) {
      const turn = config?.visible_output
      const previous = turn && receipts.get(turn)
      const results: unknown[] = previous?.signal === signal ? previous.results : []
      const files = previous?.signal === signal ? previous.files : new FileActionWindow()
      if (turn) receipts.set(turn, { signal, results, files })
      const route = routeInvestigation(adapter.capabilities?.investigation, config, session, probe, web, options.onToolReceipt)
      const envelope = extendHostEnvelope(schema, [
        ...options.git ? [z.toJSONSchema(options.git.schema)] : [],
        ...options.check ? [z.toJSONSchema(MeetingCheckSchema)] : [],
        ...route.schemas,
        ...memory ? (memory.search ? HistoryQuerySchema.options.map(option => z.toJSONSchema(option))
          : [z.toJSONSchema(currentReadSchema(memory.id)), z.toJSONSchema(currentIndexSchema(memory.id))]) : []])
      let other = results.filter(row => !projectFileOperation((row as { request: { action: string } }).request.action)).length
      const handle = async (output: unknown, call?: import('./communication.ts').Call) => {
        const git = options.git
        if (git && call && git.schema.safeParse(output).success) {
          results.push({ request: output, result: await git.invoke(output, call) })
          other++
          return true
        }
        const action = probe && PlanningProbeActionSchema.safeParse(output)
        if (action?.success && projectFileOperation(action.data.action) && !route.permits(action.data.action))
          throw new Error('本轮未授权宿主文件动作。文件未读取，未切换工具。')
        const search = web && PlanningWebActionSchema.safeParse(output)
        const historyAction = memory && (memory.search ? HistoryQuerySchema.safeParse(output)
          : (() => {
            const read = currentReadSchema(memory.id).safeParse(output)
            return read.success ? read : currentIndexSchema(memory.id).safeParse(output)
          })())
        const check = options.check && MeetingCheckSchema.safeParse(output)
        if (check && check.success) {
          results.push({ request: { action: check.data.action }, result: await options.check!(check.data) })
        } else if (action && action.success && route.permits(action.data.action)) {
          options.onAction?.({ kind: 'probe', action: action.data.action })
          const value = await probe!.execute(action.data, { pinRead: route.pinRead })
          signal.throwIfAborted()
          route.permits(action.data.action)
          // The internal repeat detector still keys on the original input. Never
          // copy a rejected or external filename into the model's read receipt.
          files.record(results, action.data.action === 'project_read' ? { action: action.data.action } : action.data, value, action.data)
          if (projectFileOperation(action.data.action)) {
            options.onToolReceipt?.(action.data.action, value)
            return true
          }
        } else if (search && search.success && route.permits(search.data.action)) {
          options.onAction?.({ kind: 'web', action: search.data.action })
          results.push({ request: search.data, result: await web!.execute(search.data) })
        } else if (historyAction && historyAction.success) {
          options.onAction?.({ kind: 'history', action: historyAction.data.action })
          let value: unknown
          try { value = memory!.history.query(memory!.id, memory!.owner, historyAction.data) }
          catch { value = { error: 'history_scope', message: '历史读取被拒绝或超出范围。' } }
          results.push({ request: historyAction.data, result: value })
        } else return false
        other++
        return true
      }
      const source = JSON.parse(input)
      const text = config?.output_mode === 'text'
      const prompt = () => JSON.stringify({ ...source, ...!text && { inspection_results: results },
        ...options.git?.capability(text),
        ...route.capabilities,
        ...source.purpose === 'consultation' && source.project ? { project: { ...source.project,
          files_available: route.capabilities.project_files_available ?? false } } : {},
        ...(memory?.search ? { history_capability: { max_queries: 8 } } : {}),
        ...(results.length && options.afterInspection ? { after_inspection: options.afterInspection } : {}) })
      const supplied = config?.prompt_purpose === 'meeting' && readonlyNote === MEETING_READONLY_INSTRUCTIONS
        || config?.prompt_purpose === 'consultation' && readonlyNote === CONSULTATION_READONLY_INSTRUCTIONS
      const rules = hostRules(['base', config?.context_protocol], !supplied && ['inspection', readonlyNote],
        ['route', route.protocol], !text && !!options.check && ['check', CHECK_PROTOCOL],
        !text && !!memory && ['memory', CURRENT_MEMORY_PROTOCOL], !text && !!memory?.search && ['history', HISTORY_PROTOCOL])
      if (text && route.session) {
        let busy = false
        const invoke = async (output: unknown) => {
          if (busy || other >= 16) return { state: 'failed', reason: '请等待当前回执或检查读取上限。' }
          busy = true
          try {
            if (!await handle(output)) return { state: 'failed', reason: '未授权的查询。' }
            const receipt = results.at(-1) as { request: { action: string }; result: Record<string, unknown> }
            if (!projectFileOperation(receipt.request.action)) options.onToolReceipt?.(receipt.request.action, receipt.result)
            return { state: 'completed', receipt }
          } finally { busy = false }
        }
        const history = memory ? memory.search ? HistoryQuerySchema.options : [currentReadSchema(memory.id), currentIndexSchema(memory.id)] : []
        const check = options.check && actionTool(MeetingCheckSchema, CHECK_DESCRIPTION, invoke)
        const project = PlanningProbeActionSchema.options.filter(item => route.permits(item.shape.action.value))
          .map(item => actionTool(item, '在本轮调查范围内读取项目。', invoke))
        const search = route.permits(PlanningWebActionSchema.shape.action.value)
          && actionTool(PlanningWebActionSchema, '本轮授权的匿名公开检索。不得提交项目原文、凭据、个人隐私或其他机密。', invoke)
        const tools = [...history.map(item => actionTool(item, '读取本轮有权查看的历史记录。', invoke)),
          ...check ? [check] : [], ...project, ...search ? [search] : [], ...options.git ? [options.git.tool] : []]
        const runtime = config.agent.runtime
        if (check) source.meeting_test = { ...source.meeting_test, tool_name: exposedName(runtime, check) }
        if (route.capabilities.project_probe_capability)
          route.capabilities.project_probe_capability.actions = project.map(item => exposedName(runtime, item))
        if (search && route.capabilities.planning_web_capability)
          route.capabilities.planning_web_capability = { ...route.capabilities.planning_web_capability, actions: [exposedName(runtime, search)] }
        return adapter.run(role, prompt(), schema, signal, { ...config, context_protocol: rules },
          withTools(route.session, signal, tools), observe)
      }
      while (other < 16) {
        signal.throwIfAborted()
        const result = await adapter.run(role, prompt(), envelope.schema, signal, { ...config!, context_protocol: rules }, route.session, observe)
        if (!await handle(envelope.value(result.output), { id: result.turn_id, thread: result.thread_id }))
          return { ...result, output: envelope.finish(result.output) }
      }
      throw new Error('讨论查看超过16次预算；未改变计划或执行授权。')
    } }
}
