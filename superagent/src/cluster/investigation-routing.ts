/** Choose one transport per authorized operation before constructing prompts or executable schemas. */
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import type { NativeSession } from '../executor/adapters/native-session.ts'
import { canAskForAgyRead } from '../executor/adapters/agy-planning-read.ts'
import type { ReasoningConfiguration } from './configuration-model.ts'
import { isApiRuntime, type TaskGroup } from './model.ts'
import { noFunctionModel, type InvestigationCapability, type InvestigationTools } from './investigation-tools.ts'
import { PlanningProbe, PlanningProbeActionSchema, PLANNING_PROBE_PROTOCOL, PROJECT_READ_RULES } from './planning-probe.ts'
import { PlanningWeb, PlanningWebActionSchema, PLANNING_WEB_PROTOCOL } from './planning-web.ts'

const actions = [...PlanningProbeActionSchema.options, PlanningWebActionSchema]
type Operation = z.infer<(typeof actions)[number]>['action']
const descriptions: Record<Operation, string> = {
  project_list: '列出绑定项目指定目录的普通文件及子目录。根目录用 .。',
  project_find: '递归查找文件名含 query 的文件，使用字面文本。',
  project_search: '递归搜索文件正文中的字面文本，返回来源、行号及命中片段。跳过项不计入已搜索范围。',
  project_read: '读取指定行范围，首行为 1。按 next_range 续读。confirmed_range 表示同一线程已收到相同版本和范围，复核原文时设 revalidate=true。',
  project_snapshot: '仅在需要固定项目原件版本或留存证据时获取快照。可指定已读 sha256，文件变化后拒绝固定旧版本。',
  planning_web_search: '匿名检索公开资料。不得发送项目原文、凭据、个人信息或机密。返回标题、链接和摘要，不能据此声称已读完整网页。',
}
const registered = actions.map(option => {
  const name = option.shape.action.value
  const { $schema: _dialect, required, properties, ...schema } = z.toJSONSchema(option)
  const { action: _action, ...args } = properties!
  return { name, description: descriptions[name], parameters: { ...schema, properties: args, required: required?.filter(key => key !== 'action') } }
})

function functions(names: readonly string[], probe?: PlanningProbe, web?: PlanningWeb,
  onReceipt?: (action: string, value: Record<string, unknown>) => void, child = false,
  nativeRead?: PlanningProbe['authorizeNativeText']): InvestigationTools {
  const definitions = registered.filter(tool => names.includes(tool.name))
  const allowed = new Set<string>(definitions.map(tool => tool.name))
  const results: { action: string; result: Record<string, unknown> }[] = []
  const identity = createHash('sha256').update(JSON.stringify([nativeRead ? 'agy-read-v2' : 'managed-v1', child, probe?.scopeIdentity, definitions])).digest('hex')
  const scope = (owner: string) => (child ? 'child:' : 'parent:') + owner
  return {
    identity, definitions,
    nativeRead: nativeRead && ((absolute, first, last) => {
      const { close, locator } = nativeRead(absolute, first, last)
      return { close, completed() {
        // Only the terminal ACP event may publish a locator. The preflight
        // read is neither evidence of delivery nor a second source of text.
        results.push({ action: 'read_file', result: locator })
        onReceipt?.('read_file', locator)
      } }
    }),
    assertScope() { probe?.checkRoot() },
    validate(name, args) {
      if (!allowed.has(name) || !args || typeof args !== 'object' || Array.isArray(args) || 'action' in args) return false
      return (name === 'planning_web_search' ? PlanningWebActionSchema : PlanningProbeActionSchema).safeParse({ ...args, action: name }).success
    },
    receipts: () => results.slice(),
    child: () => functions(names.filter(name => name !== 'planning_web_search' && name !== 'project_snapshot'), probe, undefined, undefined, true),
    confirm(owner) { if (owner) probe?.confirm(scope(owner)) },
    async execute(name, args, owner) {
      if (!allowed.has(name) || !args || typeof args !== 'object' || Array.isArray(args) || 'action' in args)
        return { error: 'investigation_denied' }
      const request = { ...args, action: name }
      const value = name === 'planning_web_search' ? await web!.execute(request)
        : await probe!.execute(request, { owner: owner ? scope(owner) : undefined, child })
      if (!child && !value.confirmed_range) results.push({ action: name, result: value })
      onReceipt?.(name, value)
      return value
    },
  }
}

export function childInvestigationTools(store: Store, group: Pick<TaskGroup, 'project_id' | 'owner'>, directory: string,
  signal: AbortSignal, live: () => void, secrets: readonly string[] = []): InvestigationTools | undefined {
  if (process.env.CLUSTER_INVESTIGATION_TOOLS !== '0') return restrictedProjectTools(store, group, directory, signal, live, secrets)
}

/** This binding never publishes snapshots, runs commands or handles registered API functions. */
export function bindProjectCompatibility(store: Store, group: Pick<TaskGroup, 'project_id' | 'owner'>, session: NativeSession,
  config: ReasoningConfiguration, signal: AbortSignal, secrets: readonly string[], authorize?: () => void) {
  const agy = config.agent.runtime === 'antigravity_cli' && !!session.agy_search
  if (!agy && (!isApiRuntime(config.agent.runtime) || !noFunctionModel(config)) || session.purpose || session.peer_answer ||
    session.investigation_tools || !group.project_id || !session.assertWork || (session.formal_worker && !authorize)) return
  const project = store.cluster.projects.get(group.project_id)
  if (JSON.stringify(project?.environment ?? { kind: 'local' }) !== JSON.stringify(session.environment ?? { kind: 'local' })) return
  const tools = restrictedProjectTools(store, group, session.directory, signal, () => {
    session.assertWork!()
    authorize?.()
    if (agy ? process.env.CLUSTER_INVESTIGATION_TOOLS === '0' : !noFunctionModel(config))
      throw new Error('本轮模型工具配置已变化，未改用其他入口。')
  }, secrets, agy)
  if (agy) session.agy_lookup = tools
  else session.compatibility_read = tools
}

function restrictedProjectTools(store: Store, group: Pick<TaskGroup, 'project_id' | 'owner'>, directory: string,
  signal: AbortSignal, live: () => void, secrets: readonly string[], searchOnly = false): InvestigationTools | undefined {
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
  try {
    const probe = new PlanningProbe(directory, check, signal, secrets)
    return functions(searchOnly ? ['project_list', 'project_find', 'project_search'] : probe.capability.actions, probe, undefined, undefined, true)
  } catch { signal.throwIfAborted(); live(); return }
}

/** Missing function support is a pre-dispatch fact. A failed attempt never enables a second route. */
export function routeInvestigation(capability: InvestigationCapability | undefined, config?: ReasoningConfiguration,
  session?: NativeSession, probe?: PlanningProbe, web?: PlanningWeb,
  onReceipt?: (action: string, value: Record<string, unknown>) => void) {
  const runtime = config?.agent.runtime
  const managed = session?.purpose === 'master_readonly' && session.read_only && capability !== undefined
  // Older host-only callbacks can serve preloaded records without networking. A live web provider
  // or an actual investigation always obeys the session's current network authorization.
  if (session?.network_access === false && (session.purpose === 'master_readonly' || web instanceof PlanningWeb)) web = undefined
  const enabled = managed && process.env.CLUSTER_INVESTIGATION_TOOLS !== '0' && runtime &&
    !(isApiRuntime(runtime) && noFunctionModel(config)) &&
    !(session.environment?.kind === 'docker' && ['antigravity_cli', 'claude_cli'].includes(runtime))
  const supported = (source: { actions?: string[]; enabled?: boolean } | undefined, legacy: string[]) =>
    source?.actions ?? (!managed && source?.enabled === true ? legacy : [])
  const projectActions = supported(probe?.capability, ['project_list', 'project_read', 'project_search'])
  const available = [...projectActions, ...supported(web?.capability, ['planning_web_search'])]
    .filter(name => session || !['project_find', 'project_snapshot'].includes(name))
  const supportedTools = available.filter(name => enabled && (capability === true || capability?.includes(name)))
  const nativeRead = runtime === 'antigravity_cli' && supportedTools.includes('project_read') && session &&
    probe instanceof PlanningProbe && probe.boundTo(session.directory) && canAskForAgyRead(session)
    ? probe.authorizeNativeText.bind(probe) : undefined
  const tools = supportedTools.filter(name => !(nativeRead && name === 'project_read'))
  const host = available.filter(name => !supportedTools.includes(name))
  const hostProbe = projectActions.filter(name => host.includes(name))
  const hostWeb = host.includes('planning_web_search')
  const investigation_tools = managed ? functions(tools, probe, web, onReceipt, false, nativeRead) : undefined
  const protocol = [
    nativeRead ? '项目文本只用原生 read_file，Path 请填绑定项目根目录 ' + JSON.stringify(session!.directory) +
      ' 下的绝对路径。使用 StartLine 和 EndLine 分段读取，每次至多 200 行。原生读取与项目检索共用 8 次、24000 字符的总预算（含行号和结果头）。长文档先定位，再按需分段。读取失败时保留已核实结果，说明缺口，不得声称已读。只读原件仅可用已授权的确切路径。' : '',
    tools.length ? '规划只读探查通过本轮登记的函数直接读取，MCP 工具使用运行时展示的完整名称。结果由工具返回，禁止将函数调用作为最终 JSON 动作提交。previous_investigation 是本轮已完成的工具回执，沿用现有证据，按需核查变化。' : '',
    hostProbe.length ? PLANNING_PROBE_PROTOCOL : probe ? (nativeRead ? '以下相对路径要求仅适用于项目 MCP 工具。' : '') + PROJECT_READ_RULES : '',
    hostWeb ? PLANNING_WEB_PROTOCOL : '',
  ].filter(Boolean).join('\n')
  return {
    session: investigation_tools ? { ...session!, investigation_tools } : session,
    protocol,
    capabilities: {
      ...(nativeRead ? { native_project_read: 'read_file' } : {}),
      ...hostProbe.length ? { project_probe_capability: { ...probe!.capability, actions: hostProbe } } : {},
      ...hostWeb ? { planning_web_capability: web!.capability } : {},
      ...tools.length ? { investigation_capability: { functions: tools, max_project_calls: probe?.capability.max_calls,
        max_web_calls: web?.capability.max_calls } } : {},
    },
    schemas: actions.filter(option => host.includes(option.shape.action.value)).map(option => z.toJSONSchema(option)),
    permits(name: string) { return host.includes(name) },
  }
}
