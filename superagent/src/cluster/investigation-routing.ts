/** Choose one transport per authorized operation before constructing prompts or executable schemas. */
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { z } from 'zod'
import { approveReadonlyCommand, commandExamples } from './readonly-command.ts'
import type { Store } from '../app/store.ts'
import type { NativeSession } from '../executor/adapters/native-session.ts'
import { AgyReadChanged, agyReadSlice } from '../executor/adapters/agy-read-evidence.ts'
import { canAskForAgyRead } from '../executor/adapters/agy-planning-read.ts'
import type { ReasoningConfiguration } from './configuration-model.ts'
import { isApiRuntime, type RuntimeId, type TaskGroup } from './model.ts'
import { commandPurpose, noFunctionModel, projectFileActions, projectFileOperation, toolFreePurpose, type InvestigationCapability, type InvestigationTools } from './investigation-tools.ts'
import { PlanningProbe, PlanningProbeActionSchema, PLANNING_PROBE_PROTOCOL, PROJECT_READ_RULES } from './planning-probe.ts'
import { PlanningWeb, PlanningWebActionSchema, PLANNING_WEB_PROTOCOL } from './planning-web.ts'

const actions = [...PlanningProbeActionSchema.options, PlanningWebActionSchema]
type Operation = z.infer<(typeof actions)[number]>['action']
const descriptions: Record<Operation, string> = {
  project_list: '列出绑定项目指定目录的普通文件及子目录。根目录用 .。按 next_cursor 续查。',
  project_find: '递归查找文件名含 query 的文件，使用字面文本。按 next_cursor 续查。',
  project_search: '递归搜索文件正文中的字面文本，返回来源、行号及命中片段。跳过项不计入已搜索范围。按 next_cursor 续查。',
  project_read: '读取指定行范围，首行为 1。按 next_range（含 sha256）续读。confirmed_range 表示同一线程已收到相同版本和范围，复核原文时设 revalidate=true。',
  project_snapshot: '仅在需要固定项目原件版本或留存证据时获取快照。可指定已读 sha256，文件变化后拒绝固定旧版本。',
  planning_web_search: '匿名检索公开资料。不得发送项目原文、凭据、个人信息或机密。返回标题、链接和摘要，不能据此声称已读完整网页。',
}
const registered = actions.map(option => {
  const name = option.shape.action.value
  const { $schema: _dialect, required, properties, ...schema } = z.toJSONSchema(option)
  const { action: _action, ...args } = properties!
  return { name, description: descriptions[name], parameters: { ...schema, properties: args, required: required?.filter(key => key !== 'action') } }
})

type Receipt = (action: string, value: Record<string, unknown>) => void
type NativePolicy = 'agy' | 'claude' | 'dsh'

function nativeAccess(probe: PlanningProbe, check: () => void, directRead: boolean) {
  return {
    check(absolute: string) { check(); probe.checkNativePath(absolute) },
    pin(absolute: string, purpose?: 'read') {
      check()
      if (purpose === 'read' && !directRead) throw new Error('本轮未开放直接读取。')
      const lock = probe.authorizeNativeText(absolute, 1, undefined, false, purpose ?? 'search')
      return { close() {
        try { if (!lock.validate()) throw new Error('文件已变化，无法确认读取范围。') }
        finally { lock.close() }
      } }
    },
  }
}

function agyRead(probe: PlanningProbe, check: () => void, receipt?: Receipt): NonNullable<InvestigationTools['nativeRead']> {
  return (absolute, first, last) => {
    check()
    const lock = probe.authorizeNativeText(absolute, first, last)
    return { close: lock.close, completed(output, byteOffset) {
      check()
      if (!lock.validate()) throw new AgyReadChanged()
      if (!lock.verify(output, byteOffset)) return false
      const slice = agyReadSlice(output)
      receipt?.('read_file', !slice ? lock.locator : { ...lock.locator, partial: true,
        display_start_byte: slice.start, display_end_byte_exclusive: slice.end, display_total_bytes: slice.size })
      return true
    } }
  }
}

function functions(runtime: RuntimeId | undefined, names: readonly string[], probe?: PlanningProbe, web?: PlanningWeb,
  onReceipt?: Receipt, child = false, native?: NativePolicy, check: () => void = () => {}, binding?: unknown, nativeFiles: string[] = [], command?: InvestigationTools['command']): InvestigationTools {
  const api = !!runtime && isApiRuntime(runtime)
  const definitions = registered.filter(tool => names.includes(tool.name) && (api || !projectFileOperation(tool.name)))
  const allowed = new Set<string>(definitions.map(tool => tool.name))
  const results: { action: string; result: Record<string, unknown> }[] = []
  const identity = createHash('sha256').update(JSON.stringify(['runtime-files-v1', runtime, native, nativeFiles, child, probe?.scopeIdentity, definitions, binding])).digest('hex')
  const scope = (owner: string) => (child ? 'child:' : 'parent:') + owner
  const receive: Receipt = (action, result) => {
    if (!child && !result.confirmed_range) {
      // Cold recovery needs provenance, never pages from a previous model context.
      if (projectFileOperation(action)) {
        const { path, sha256, start_line, next_range, next_cursor, error } = result
        results.push({ action, result: { path, sha256, start_line, next_range, next_cursor, error, content_omitted: true } })
      } else results.push({ action, result })
      if (results.length > 16) results.shift()
    }
    onReceipt?.(action, result)
  }
  return {
    identity, definitions, command,
    ...native === 'agy' ? { nativeRead: agyRead(probe!, check, receive) } : {},
    ...native === 'dsh' ? { dsh: nativeAccess(probe!, check, nativeFiles.includes('read')), dsh_tools: nativeFiles } : {},
    ...native === 'claude' ? { claude: { ...nativeAccess(probe!, check, nativeFiles.includes('Read')), tools: nativeFiles } } : {},
    assertScope() { check(); probe?.checkRoot() },
    validate(name, args) {
      if (!allowed.has(name) || !args || typeof args !== 'object' || Array.isArray(args) || 'action' in args) return false
      return (name === 'planning_web_search' ? PlanningWebActionSchema : PlanningProbeActionSchema).safeParse({ ...args, action: name }).success
    },
    receipts: () => results.slice(),
    child: () => functions(runtime, names.filter(projectFileOperation), probe, undefined, undefined, true, undefined, check),
    confirm(owner) { if (owner) probe?.confirm(scope(owner)) },
    async execute(name, args, owner) {
      if (!allowed.has(name) || !args || typeof args !== 'object' || Array.isArray(args) || 'action' in args)
        return { error: 'investigation_denied' }
      check()
      const request = { ...args, action: name }
      const value = name === 'planning_web_search' ? await web!.execute(request)
        : await probe!.execute(request, { owner: owner ? scope(owner) : undefined, child })
      check()
      receive(name, value)
      return value
    },
  }
}

function boundProbe(store: Store, group: Pick<TaskGroup, 'project_id' | 'owner'>, directory: string,
  signal: AbortSignal, live: () => void, secrets: readonly string[]) {
  if (!group.project_id || !directory) return
  const id = group.project_id, owner = group.owner
  const selected = store.cluster.projects.get(id)
  if (!selected?.working_directory || selected.deleted_at || selected.owner !== owner || resolve(selected.working_directory) !== resolve(directory)) return
  const check = () => {
    live()
    const latest = store.cluster.projects.get(id)
    if (!latest || latest.deleted_at || latest.owner !== owner || latest.working_directory !== selected.working_directory ||
      JSON.stringify(latest.environment) !== JSON.stringify(selected.environment)) throw new Error('只读项目授权已失效。')
  }
  try { return new PlanningProbe(directory, check, signal, secrets) }
  catch { signal.throwIfAborted(); live(); return }
}

export function childInvestigationTools(runtime: RuntimeId, store: Store, group: Pick<TaskGroup, 'project_id' | 'owner'>, directory: string,
  signal: AbortSignal, live: () => void, secrets: readonly string[] = []): InvestigationTools | undefined {
  if (!isApiRuntime(runtime) || process.env.CLUSTER_INVESTIGATION_TOOLS === '0') return
  const probe = boundProbe(store, group, directory, signal, live, secrets)
  if (probe) return functions(runtime, projectFileActions, probe, undefined, undefined, true)
}

/** Ordinary chat and work items retain their own live grants. Native policies only authorize, never fetch. */
export function bindProjectCompatibility(store: Store, group: Pick<TaskGroup, 'project_id' | 'owner'>, session: NativeSession,
  config: ReasoningConfiguration, signal: AbortSignal, secrets: readonly string[], authorize?: () => void) {
  delete session.compatibility_read
  delete session.dsh_files
  delete session.agy_read
  const runtime = config.agent.runtime
  const api = isApiRuntime(runtime) && process.env.CLUSTER_INVESTIGATION_TOOLS !== '0' && noFunctionModel(config)
  const dsh = runtime === 'dsh' && session.permission_mode !== 'full' && session.environment?.kind !== 'docker'
  const agy = runtime === 'antigravity_cli' && process.env.CLUSTER_INVESTIGATION_TOOLS !== '0' && canAskForAgyRead(session)
  if (!(api || agy || dsh) || toolFreePurpose(config) || session.purpose || session.peer_answer || session.investigation_tools ||
    !group.project_id || !session.assertWork || (session.formal_worker && !authorize)) return
  const project = store.cluster.projects.get(group.project_id)
  if (JSON.stringify(project?.environment ?? { kind: 'local' }) !== JSON.stringify(session.environment ?? { kind: 'local' })) return
  const check = () => {
    signal.throwIfAborted()
    session.assertWork!()
    authorize?.()
    if (config.agent.runtime !== runtime || (api || agy) && process.env.CLUSTER_INVESTIGATION_TOOLS === '0' || api && !noFunctionModel(config))
      throw new Error('本轮模型工具配置已变化，未改用其他入口。')
  }
  const probe = boundProbe(store, group, session.directory, signal, check, secrets)
  if (!probe) return
  if (api) session.compatibility_read = functions(runtime, projectFileActions, probe, undefined, undefined, true, undefined, check)
  if (dsh) session.dsh_files = nativeAccess(probe, check, true)
  if (agy) session.agy_read = agyRead(probe, check)
}

/** Missing native capabilities never enable project actions or another transport. */
export function routeInvestigation(capability: InvestigationCapability | undefined, config?: ReasoningConfiguration,
  session?: NativeSession, probe?: PlanningProbe, web?: PlanningWeb, onReceipt?: Receipt) {
  const runtime = config?.agent.runtime
  const api = !!runtime && isApiRuntime(runtime)
  const managed = session?.purpose === 'master_readonly' && session.read_only && !session.formal_worker &&
    !session.peer_answer && session.permission_mode !== 'full' && !toolFreePurpose(config)
  if (toolFreePurpose(config) || session?.peer_answer || session?.network_access === false && (session.purpose === 'master_readonly' || web instanceof PlanningWeb)) web = undefined
  const enabled = process.env.CLUSTER_INVESTIGATION_TOOLS !== '0'
  const compatibility = api && noFunctionModel(config)
  const bound = !!(managed && probe instanceof PlanningProbe && probe.boundTo(session!.directory))
  const support = (name: string) => capability === true || !!capability?.includes(name)
  const canRegister = managed && enabled && runtime && !compatibility &&
    !(session!.environment?.kind === 'docker' && ['antigravity_cli', 'claude_cli'].includes(runtime))
  const nativeMap = runtime === 'claude_cli' ? { project_read: 'Read', project_find: 'Glob', project_search: 'Grep' }
    : runtime === 'dsh' ? { project_read: 'read', project_find: 'glob', project_search: 'grep' }
    : { project_read: 'read_file' }
  const selected = Object.entries(nativeMap).filter(([name]) => support(name))
  const guarded = canRegister && bound && session!.assertWork && session!.environment?.kind !== 'docker' &&
    process.platform === 'win32' && session!.no_subagents && session!.permission_mode === 'ask'
  const purpose = config?.prompt_purpose
  const commandTool = guarded && session!.readonly_commands && (!session!.environment || session!.environment.kind === 'local') &&
    commandPurpose(config) && support('readonly_command')
    ? runtime === 'codex_app_server' ? 'readonly_command' : runtime === 'dsh' ? 'pwsh' : runtime === 'claude_cli' ? 'Bash' : undefined
    : undefined
  const native = guarded && (selected.length || commandTool)
    ? runtime === 'antigravity_cli' && canAskForAgyRead(session!) ? 'agy'
      : runtime === 'dsh' ? 'dsh'
      : runtime === 'claude_cli' ? 'claude' : undefined
    : undefined
  const nativeFiles = native ? selected.map(([, tool]) => tool) : []
  const auxiliary = [
    ...probe?.capability.actions?.includes('project_snapshot') && bound ? ['project_snapshot'] : [],
    ...web && (web.capability.actions?.includes('planning_web_search') || 'enabled' in web.capability && web.capability.enabled === true) ? ['planning_web_search'] : [],
  ]
  const files = api && bound && enabled ? projectFileActions.filter(name => probe!.capability.actions.includes(name)) : []
  const tools = canRegister ? [...files, ...auxiliary].filter(support) : []
  const host = [...compatibility ? files : [], ...auxiliary.filter(name => !tools.includes(name))]
  const hostProbe = host.filter(name => name !== 'planning_web_search')
  const hostWeb = host.includes('planning_web_search')
  const check = () => {
    session?.assertWork?.()
    if (config?.agent.runtime !== runtime || enabled !== (process.env.CLUSTER_INVESTIGATION_TOOLS !== '0') ||
      api && compatibility !== noFunctionModel(config)) throw new Error('本轮调查工具配置已变化，未切换入口。')
  }
  const directory = session?.directory, grant = session?.assertWork
  const scoped = session?.purpose === 'master_readonly' ? { ...session } : session
  const authorized = (value?: NativeSession) => value?.readonly_commands && grant && value.assertWork === grant &&
    value.directory === directory && value.read_only && value.no_subagents && value.purpose === 'master_readonly' &&
    !value.peer_answer && !value.formal_worker && value.permission_mode === 'ask' && (!value.environment || value.environment.kind === 'local')
  const command = commandTool ? (text: string) => approveReadonlyCommand(directory!, probe!, () => {
    check()
    if (!authorized(session) || !authorized(scoped) || purpose !== config?.prompt_purpose || !support('readonly_command') || !commandPurpose(config))
      throw new Error('本轮只读命令授权已失效。')
  }, text) : undefined
  const bundle = managed ? functions(runtime, tools, probe, web, onReceipt, false, native, check,
    [enabled, capability, compatibility, ...commandTool ? ['native-commands-v1:' + commandTool] : []], nativeFiles, command) : undefined
  const provided = [...tools, ...host]
  const missing = commandTool ? [] : projectFileActions.filter(name => !provided.includes(name) &&
    !(native && support(name) && (name === 'project_read' || native === 'dsh' && name !== 'project_list')))
  const protocol = [
    commandTool ? '本轮可用 ' + commandTool + ' 调查授权项目。仅支持以下单条只读命令，方括号表示可省略的参数。' +
      commandExamples.join('、') + '。路径从项目根目录起算，带空格时用单引号。读段可用清单中的固定 Select-Object 形式，-Skip 从 0 起。禁止其他管道、重定向、组合命令和运行脚本。目录及检索仅覆盖通过安全检查的普通文本，跳过项与截断部分未核实。' : '',
    native === 'agy' ? '项目文本使用原生 read_file，Path 为项目根目录 ' + JSON.stringify(session!.directory) + ' 下的绝对路径。' : '',
    native === 'claude' && nativeFiles.length ? '原生工具 ' + nativeFiles.join('、') + ' 仅可核对项目内已知绝对文件路径。' +
      (nativeFiles.includes('Glob') ? 'Glob 仅核对指定目录下带子目录的精确相对路径（如 src/App.ts），未授权通配或递归扫描。' : '') : '',
    native === 'dsh' && nativeFiles.length ? '使用 DSH 的 ' + nativeFiles.join('、') + ' 只读调查。文件名匹配不能证明空目录不存在。' : '',
    probe && missing.length ? '本轮部分项目操作不可用。按缺失能力列明未取得的资料及对结论的影响，继续其余授权工作。禁止用快照或附件代替普通读取。' : '',
    tools.length ? '使用本轮登记的函数，MCP 使用运行时展示的完整名称。结果由工具返回，禁止作为最终 JSON 动作提交。' : '',
    host.some(projectFileOperation) ? PLANNING_PROBE_PROTOCOL : tools.some(projectFileOperation) ? PROJECT_READ_RULES : '',
    hostWeb ? PLANNING_WEB_PROTOCOL : '',
  ].filter(Boolean).join('\n')
  // Never inherit callbacks from an earlier invocation.
  if (scoped?.purpose === 'master_readonly') {
    scoped.investigation_tools = capability || api ? bundle : undefined
    scoped.investigation_policy = capability || api ? undefined : bundle?.identity
    scoped.compatibility_read = undefined
    scoped.agy_read = undefined
    scoped.dsh_files = undefined
  }
  return {
    session: scoped, protocol,
    capabilities: {
      ...commandTool ? { readonly_command: { tool: commandTool, syntax: commandExamples } } : {},
      ...nativeFiles.length ? { native_project_tools: nativeFiles } : {},
      ...native === 'agy' ? { native_project_read: 'read_file' } : {},
      ...probe && missing.length ? { unavailable_project_operations: missing.map(name =>
        ({ project_list: '列目录', project_find: '按文件名查找', project_search: '跨文件检索正文', project_read: '读取文本' })[name]) } : {},
      ...probe ? { project_files_available: !!commandTool || !!native || provided.some(projectFileOperation) } : {},
      ...hostProbe.length ? { project_probe_capability: { ...hostProbe.some(projectFileOperation) ? probe!.capability : {}, actions: hostProbe } } : {},
      ...hostWeb ? { planning_web_capability: web!.capability } : {},
      ...tools.length ? { investigation_capability: { functions: tools, max_web_calls: web?.capability.max_calls } } : {},
    },
    schemas: actions.filter(option => host.includes(option.shape.action.value)).map(option => z.toJSONSchema(option)),
    permits(name: string) { if (!host.includes(name)) return false; check(); return true },
  }
}
