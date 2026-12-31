/** Official DSH services shared by its native loop and the direct API tool bridge. */
import { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { callHost, hostDefinitions, isHostTool } from './host-tools.ts'
import type { NativeSession } from './native-session.ts'
import { condaShellCommand } from './environment-process.ts'
import { containerCommand } from './container-command.ts'
import { delegationTool, workerDelegationTool } from './single-agent.ts'
import { registerLocalTools } from './local-tools.ts'
import { commandEnvironment, isolatedCommand, managedSpawn, requireCommandContainment, reservedShell, ToolResources, unrestrictedTools } from './resource-tools.ts'
import { answerValues, UserQuestionsSchema, type AskUser } from './user-questions.ts'
import { waitForAnswer } from './request-input.ts'
import { DSH_QUESTION } from '../../cluster/tool-names.ts'
import { approvalDecision } from '../../cluster/operation-scope.ts'
import { ownerFileScope } from '../../cluster/pinned-read.ts'
import { applyDshReads, dshHostTools, dshReads, guardDshFiles, guardedDshSearch } from './dsh-files.ts'
import { applyDshCommand, dshCommandAvailable, dshCommandSpawn, dshSystemShell } from './dsh-command.ts'

const cli = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
const base = createRequire(cli.resolve('@deepseek-ai/dsh-base/package.json'))
const FILE_TOOLS = ['read', 'write', 'edit', 'list_directory', 'glob', 'grep', 'read_bytes', 'search_file', 'file_inspect', 'document_read']
const COMMAND_TOOLS = ['pwsh', 'bash', 'run_command']
const BASIC_TOOLS = [...FILE_TOOLS, ...COMMAND_TOOLS, 'web_fetch', 'request_user_input', DSH_QUESTION]
// A host boundary cannot be expanded by a one-call approval. An unbound SDK
// session may still request such approval through its own permission callback.
function availableTool(session: NativeSession, name: string) {
  if (!session.resourceBoundary) return true
  if (name === 'web_fetch') return session.network_access
  const writable = !session.read_only && session.resourcePaths?.length !== 0
  if (name === 'write' || name === 'edit') return writable
  if (COMMAND_TOOLS.includes(name)) return writable && session.network_access && session.environment?.kind !== 'docker' &&
    (approvalDecision(session.permission_mode, 'unknown') !== 'approve' || isolatedCommand(session))
  return true
}
const fileQueries = new Set([...dshReads, 'read_bytes', 'list_directory', 'search_file'])
const searchConfig = { sampleOverCapGlobResults: false, globMaxResults: 100, grepMaxMatches: 100, grepMaxLineBytes: 1000, rawOutputMaxBytes: 262144 }
export const dshPackagePath = cli.resolve('@deepseek-ai/dsh/package.json')
export async function dshPlugin(name: string): Promise<any> {
  let path: string
  try { path = cli.resolve(`@deepseek-ai/${name}`) } catch { path = base.resolve(`@deepseek-ai/${name}`) }
  const module = await import(pathToFileURL(path).href)
  return module.default ?? module
}
export async function mountDsh(ctx: Context, entries: [string, object][], session?: NativeSession): Promise<void> {
  const fibers = []
  for (const [name, config] of entries) {
    const plugin = await dshPlugin(name)
    const shell = name === 'dsh-pwsh-sandbox' || name === 'dsh-bash-sandbox'
    fibers.push(ctx.plugin(shell && session?.resource ? reservedShell(plugin, session) : plugin, config))
  }
  await Promise.all(fibers)
}

/** Also used in controller-only turns. Mounting questions must not mount local file or command tools. */
export async function mountDshQuestions(ctx: Context, signal: AbortSignal, ask: (questions: Parameters<AskUser>[0]) => Promise<unknown>) {
  await mountDsh(ctx, [['dsh-user-questions', {}], ['dsh-tool-ask-user', { mode: 'legacy' }]])
  const events = ctx as any
  events.on('user-questions/request', async (request: any) => {
    signal.throwIfAborted()
    const questions = UserQuestionsSchema.parse(request.questions.map((q: any) => ({ ...q, multi_select: q.multiSelect })))
    const reply = await waitForAnswer(signal, () => ask(questions))
    signal.throwIfAborted()
    return { answers: questions.map(q => {
      const values = answerValues(reply, q.id), labels = new Set(q.options?.map(option => option.label))
      const selected = values.filter(value => labels.has(value)), custom = values.filter(value => !labels.has(value)).join('\n')
      return { id: q.id, selected, ...custom ? { custom } : {} }
    }) }
  })
}
/** Canonicalize the deepest existing ancestor, so junctions cannot escape the approved root. */
export function scopedPath(root: string, input: string, full = false, projectRead = false): string {
  const path = resolve(root, input), tail: string[] = []
  let parent = path
  while (!existsSync(parent)) { tail.unshift(basename(parent)); const next = dirname(parent); if (next === parent) throw new Error('路径不可解析'); parent = next }
  const canonical = resolve(realpathSync(parent), ...tail), delta = relative(realpathSync(root), canonical)
  if (full) return canonical
  if (delta === '..' || delta.startsWith(`..${sep}`) || isAbsolute(delta)) throw new Error('路径超出已批准目录')
  if (!projectRead && delta.split(/[\\/]/).some(part => /^(?:\.git|\.aws|\.codex|\.agents|\.env(?:\..*)?)$/i.test(part))) throw new Error('工具不允许读取或修改密钥和宿主配置目录')
  return canonical
}
/** Extra inputs authorize one canonical file for reads, never its siblings or parent. */
export function sessionReadPath(session: NativeSession, input: string, projectRead = false): string {
  try { return scopedPath(session.directory, input, unrestrictedTools(session), projectRead) }
  catch (error) {
    const target = resolve(session.directory, input), real = existsSync(target) ? realpathSync(target) : target
    if ((session.read_paths ?? []).some(path => resolve(path) === resolve(real) && resolve(path) === target)) return real
    throw error
  }
}

/** Owns session policy and sandbox services; native DSH and AGENTS API definitions are mounted separately. */
export class HarnessTools {
  private calls = 0
  private closed = false
  private constructor(readonly ctx: Context, readonly session: NativeSession, private readonly signal: AbortSignal, private readonly ask?: AskUser) {}
  static async create(session: NativeSession, signal: AbortSignal, redact: (value: any) => any = value => value, surface: 'dsh' | 'agents' = 'dsh',
    ask?: AskUser, secrets: readonly string[] = [], owner?: ToolResources): Promise<HarnessTools> {
    if (session.resourceBoundary && !session.resource || (session.isolated_workspace || session.direct_workspace) && (!session.resource || !session.resourceBoundary))
      throw new Error('缺少本轮宿主资源授权通道，未启用工具。')
    const ctx = new Context(), tools = new HarnessTools(ctx, session, signal, ask)
    const environmentCalls = new Set<string>()
    // A rejected guard can prevent tools/execute from running. Bind a grant
    // to this execution object so a later call reusing its ID cannot inherit it.
    const escalations = new WeakSet<object>(), full = unrestrictedTools(session)
    const permitsUnknown = !session.purpose && approvalDecision(session.permission_mode, 'unknown') === 'approve'
    try {
      const mountHost = () => {
        if (surface !== 'dsh') return
        for (const { name, description, parameters } of hostDefinitions(session)) ctx.tools.register({
          name, description, parameters: { ...parameters, type: 'object' },
          output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
          execute: async (args, exec) => {
            signal.throwIfAborted()
            exec.signal.throwIfAborted()
            if (tools.closed || !exec.agent) throw new Error('DSH 宿主工具没有活动会话。')
            const value = await callHost(session, name, args, exec.callId, exec.agent.id)
            signal.throwIfAborted()
            return redact(value)
          },
        })
      }
      const investigation = session.investigation_tools
      const readonly = surface === 'dsh' && session.purpose === 'master_readonly'
      const commands = readonly && dshCommandAvailable(session)
      const scope = surface === 'dsh' && session.environment?.kind !== 'docker' && !session.peer_answer
        ? readonly ? investigation?.dsh : session.dsh_files : undefined
      const fileMode = session.file_permission_mode ?? session.permission_mode
      const projectRead = approvalDecision(fileMode, 'project') === 'approve' && (surface === 'agents' || !!scope)
      // Only direct reads with a mandatory live file check may defer the path
      // decision to their own handler. Search and mutation keep their root.
      const pinned = (name: string) => surface === 'dsh' ? name === 'read' && !!scope
        : (name === 'read' || name === 'read_bytes' || name === 'search_file') && ownerFileScope(session)
      if (surface === 'dsh' && session.peer_answer) {
        await mountDsh(ctx, [['dsh-session', {}], ['dsh-session-projection', {}],
          ['dsh-system-prompt', { includeHarnessIdentity: false, includeRuntimeContext: false }], ['dsh-tools', { mode: 'native' }]])
        return tools
      }
      if (scope || commands) {
        const LocalSubprocess = await dshPlugin('dsh-subprocess-local')
        /** Pin DSH searches to the checked project files and preserve separately approved commands. */
        class FileSearch extends LocalSubprocess {
          constructor(context: Context) { super(context) }
          selectContainmentMode(kind: string) { return requireCommandContainment(super.selectContainmentMode(kind)) }
          spawn(spec: any) {
            const approved = commands && dshCommandSpawn(spec)
            if (approved) return super.spawn(approved)
            if (!readonly && !/^rg(?:\.exe)?$/i.test(basename(spec.argv[0])))
              return managedSpawn(() => super.spawn(commandEnvironment(spec)))
            return super.spawn({ ...spec, cwd: session.directory, argv: guardedDshSearch(spec.argv, session.directory, projectRead),
              signal: AbortSignal.any([signal, spec.signal, AbortSignal.timeout(30000)]) })
          }
        }
        await ctx.plugin(FileSearch)
      }
      if (investigation || readonly) {
        if (session.purpose !== 'master_readonly' || full || !session.read_only) throw new Error('调查权限与调用不匹配。')
        await mountDsh(ctx, [['dsh-session', {}], ['dsh-session-projection', {}],
          ['dsh-system-prompt', { includeHarnessIdentity: false, includeRuntimeContext: false }], ['dsh-tools', { mode: 'native' }]])
        if (readonly && (scope || commands || session.read_paths?.length) && !session.peer_answer) {
          await mountDsh(ctx, [
            ['dsh-sandbox-policy', { mode: 'read-only', workspaceRoot: session.directory }],
            ['dsh-fs-sandbox', { cwd: session.directory }], ['dsh-working-directory', { defaultDirectory: session.directory }],
          ])
          const selected = scope ? investigation?.dsh_tools ?? [] : []
          if (selected.includes('read') || session.read_paths?.length) await applyDshReads(ctx, await dshPlugin('dsh-tool-fs'), ['read'])
          const search = ['glob', 'grep'].filter(name => selected.includes(name))
          if (search.length) await applyDshReads(ctx, await dshPlugin('dsh-tool-fs-search'), search, searchConfig)
          guardDshFiles(ctx, session, scope, scope && await dshPlugin('dsh-tool-fs-search'), signal, () => tools.closed)
          if (commands) {
            await mountDsh(ctx, [['dsh-shell-env', {}], ['dsh-sandbox-local', {}],
              ['dsh-pwsh-sandbox', { cwd: session.directory, pwshPath: dshSystemShell(), timeoutMs: 30000,
                maxTimeoutMs: 30000, maxOutputBytes: 32768, maxSpillBytes: 32768, graceMs: 1000 }]])
            await applyDshCommand(ctx, session, await dshPlugin('dsh-tool-pwsh'), signal, () => tools.closed)
          }
        }
        if (readonly && !investigation && session.network_access && !session.peer_answer) await mountDsh(ctx, [
          ['dsh-web', {}], ['dsh-web-fetch-http', { maxResponseBytes: 1024 * 1024, maxBodyChars: 24000, timeoutMs: 30000 }],
          ['dsh-tool-web', { search: false, fetchMaxOutputChars: 24000 }],
        ])
        if (ask && !session.peer_answer) await mountDshQuestions(ctx, signal, ask)
        mountHost()
        if (investigation) for (const { name, description, parameters } of investigation.definitions) {
          if (surface === 'dsh' && (!dshHostTools.has(name) || name === 'planning_web_search' && !session.network_access)) continue
          ctx.tools.register({
            name, description, parameters: { ...parameters, type: 'object' },
            output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
            execute: async args => {
              signal.throwIfAborted()
              if (tools.closed || !fileQueries.has(name) && ++tools.calls > 128) throw new Error('调查调用已结束或超过预算。')
              const result = await investigation.execute(name, args)
              signal.throwIfAborted()
              return redact(result)
            },
          })
        }
        return tools
      }
      const LocalSubprocess = await dshPlugin('dsh-subprocess-local')
      /** Adds project boundaries to the official search process without changing native search tools. */
      class ScopedSubprocess extends LocalSubprocess {
        constructor(context: Context) { super(context) }
        selectContainmentMode(kind: string) { return requireCommandContainment(super.selectContainmentMode(kind)) }
        spawn(spec: any) {
          if (/^rg(?:\.exe)?$/i.test(basename(spec.argv[0])) && spec.argv[1] === '--no-config') {
            if (surface === 'agents' && spec.argv.at(-1) === '-' && typeof spec.stdio.stdin?.data === 'string') return super.spawn(spec)
            const separator = spec.argv.indexOf('--'), flags = spec.argv.slice(0, separator < 0 ? undefined : separator)
            const target = scopedPath(session.directory, separator < 0 ? '.' : spec.argv[separator + 1], full, projectRead)
            const exclusions = full || projectRead ? [] : ['.git', '.aws', '.codex', '.agents', '.env', '.env.*']
              .flatMap(part => ['--iglob=!' + part, '--iglob=!**/' + part + '/**'])
            spec = { ...spec, cwd: session.directory, signal: AbortSignal.any([spec.signal, AbortSignal.timeout(30000)]),
              argv: [...flags, '--no-follow', ...exclusions, '--', relative(session.directory, target) || '.'] }
          }
          return managedSpawn(() => super.spawn(commandEnvironment(spec)))
        }
      }
      if (!scope) await ctx.plugin(ScopedSubprocess)
      // The native loop reads the registry directly, independently of schemas()
      // below. Omit unavailable tools and their system prompt sections together.
      const readOnlyFiles = !availableTool(session, 'write')
      const shell = availableTool(session, 'run_command')
      await mountDsh(ctx, [
        ['dsh-session', {}], ['dsh-session-projection', {}],
        ['dsh-system-prompt', { includeHarnessIdentity: false, includeRuntimeContext: false }], ['dsh-tools', { mode: 'native' }],
        ['dsh-sandbox-policy', { mode: full ? 'danger-full-access' : session.read_only ? 'read-only' : 'workspace-write', workspaceRoot: session.directory }],
        ['dsh-fs-sandbox', { cwd: session.directory }], ['dsh-working-directory', {}], ['dsh-shell-env', {}],
        ['dsh-sandbox-local', {}],
        [process.platform === 'win32' ? 'dsh-pwsh-sandbox' : 'dsh-bash-sandbox', { cwd: session.directory, timeoutMs: 60000, maxTimeoutMs: 120000,
          maxOutputBytes: 32768, maxSpillBytes: 32768, graceMs: 1000 }],
        ...surface === 'dsh' ? [
          ...readOnlyFiles ? [] : [['dsh-tool-fs', {}]],
          ...shell ? [[process.platform === 'win32' ? 'dsh-tool-pwsh' : 'dsh-tool-bash', { enableRunInBackground: false, promoteOnTimeout: false }]] : [],
          ['dsh-tool-fs-search', searchConfig],
        ] as [string, object][] : [],
        ['dsh-web', {}], ['dsh-web-fetch-http', { maxResponseBytes: 1024 * 1024, maxBodyChars: 24000, timeoutMs: 30000 }],
        ...surface === 'dsh' && availableTool(session, 'web_fetch') ? [['dsh-tool-web', { search: false, fetchMaxOutputChars: 24000 }]] as [string, object][] : [],
      ], session)
      if (surface === 'dsh' && readOnlyFiles) await applyDshReads(ctx, await dshPlugin('dsh-tool-fs'), ['read'])
      if (scope || surface === 'dsh' && !full && (session.formal_worker || session.no_subagents))
        guardDshFiles(ctx, session, scope, scope && await dshPlugin('dsh-tool-fs-search'), signal, () => tools.closed)
      const resources = owner ?? new ToolResources(session.directory)
      const active = () => {
        signal.throwIfAborted()
        if (tools.closed) throw new Error('工具调用已结束。')
        session.assertWork?.()
      }
      mountHost()
      if (surface === 'agents') registerLocalTools(ctx, session, input => scopedPath(session.directory, input, full),
        () => createRequire(base.resolve('@deepseek-ai/dsh-tool-fs-search/package.json'))('@vscode/ripgrep').rgPath, input => sessionReadPath(session, input, projectRead), signal, secrets, resources, active)
      else if (!session.peer_answer && (ask || session.purpose !== 'master_readonly'))
        await mountDshQuestions(ctx, signal, ask ?? (questions => session.request('item/tool/requestUserInput', { questions })))
      if (shell && session.environment && session.environment.kind !== 'local') ctx.tools.register({ name: 'run_command',
        description: session.environment.kind === 'docker'
          ? `Run a POSIX shell command inside the selected Docker container, working directory ${session.environment.directory}. File tools use host project paths; command paths are container paths.`
          : `Run a ${process.platform === 'win32' ? 'PowerShell' : 'POSIX shell'} command in Conda environment ${session.environment.prefix}, within the approved project folder.`,
        parameters: { type: 'object', properties: { command: { type: 'string', minLength: 1, maxLength: 65536 }, timeout_ms: { type: 'integer', minimum: 1, maximum: 120000 } }, required: ['command'], additionalProperties: false },
        output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        execute: async args => { const value = args as { command: string; timeout_ms?: number }
          if (session.environment?.kind === 'conda') {
            const id = randomUUID(); environmentCalls.add(id)
            try {
              const result = await ctx.tools.execute({ callId: id as never, name: process.platform === 'win32' ? 'pwsh' : 'bash',
                arguments: { description: 'Run command in approved Conda environment', command: condaShellCommand(session.environment, value.command), timeoutMs: value.timeout_ms ?? 60000 }, signal })
              if (result.isError) throw new Error(JSON.stringify(result))
              return result.value
            } finally { environmentCalls.delete(id) }
          }
          const result = await containerCommand(session, value.command, value.timeout_ms ?? 60000, signal)
          if (result.aborted || result.timedOut || result.exitCode !== 0) throw new Error(JSON.stringify(result))
          return result },
      })
      const readonlyBlocked = () => ['write', 'edit', ...COMMAND_TOOLS, 'request_user_input', ...ask ? [] : [DSH_QUESTION], ...(!session.network_access ? ['web_fetch'] : [])]
      function checkPath(name: string, key: string, path: string) {
        if (key === 'file_path' && pinned(name)) return
        if (['read', 'read_bytes', 'search_file', 'file_inspect', 'document_read'].includes(name))
          sessionReadPath(session, path, projectRead)
        else scopedPath(session.directory, path, full, projectRead && fileQueries.has(name))
      }
      ctx.on('tools/pre-execute', async (exec, next) => {
        if (session.purpose === 'master_readonly' && readonlyBlocked().includes(exec.name)) return { kind: 'deny', reason: '只读调查与讨论仅允许读取和许可范围内的公开检索；修改/执行须走原任务授权。' }
        if (session.no_subagents && delegationTool(exec.name)) return { kind: 'deny', reason: '普通对话禁止子 Agent，未执行委派。' }
        if (session.formal_worker && workerDelegationTool(exec.name)) return { kind: 'deny', reason: '本工作项禁止子 Agent，未执行委派。' }
        if (!session.permission_mode || environmentCalls.has(exec.callId) || !BASIC_TOOLS.includes(exec.name)) return next()
        const args = exec.arguments as Record<string, unknown>
        if (!args || typeof args !== 'object' || Array.isArray(args)) return next()
        const command = COMMAND_TOOLS.includes(exec.name), web = exec.name === 'web_fetch'
        if ((web || command) && !session.network_access) return next()
        if (web && approvalDecision(session.permission_mode, 'network') === 'approve') return next()
        if (permitsUnknown) {
          // Consume a redundant native escalation through the same one-shot
          // path so the tool cannot re-prompt or alter the workspace sandbox.
          if (command && args.sandbox_permissions && (full || isolatedCommand(session))) escalations.add(exec)
          return next()
        }
        const mutation = exec.name === 'write' || exec.name === 'edit'
        let escalation = session.read_only && mutation
        for (const key of ['file_path', 'path', 'workdir']) if (typeof args[key] === 'string') {
          try { checkPath(exec.name, key, args[key]) } catch { escalation = true }
        }
        // A one-call decision can only approve a command in the leased workspace.
        // Never present approval for an operation the current grant cannot allow.
        if (session.resourceBoundary && (escalation || args.sandbox_permissions && !(command && isolatedCommand(session))))
          return { kind: 'deny', reason: '本轮工作区、只读或联网限制不允许该操作，未执行。' }
        escalation ||= !!args.sandbox_permissions
        // A workspace lease confines execution. It cannot approve writes or
        // commands on behalf of the owner. Pinned reads have their own callback.
        if (!escalation && !command && !mutation && !web) return next()
        const input = structuredClone(args), cwd = session.directory
        const kind = mutation ? 'edit' : command ? 'execute' : web ? 'fetch' : 'read'
        const answer = await session.request(mutation ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval',
          { tool: exec.name, kind, arguments: input, cwd, harnessTool: true, escalation }) as { decision?: string } | undefined
        active()
        exec.signal.throwIfAborted()
        if (cwd !== session.directory || !isDeepStrictEqual(exec.arguments, input)) return { kind: 'deny', reason: '审批期间操作参数已变化，未执行。' }
        if (answer?.decision !== 'accept') return { kind: 'deny', reason: '操作未获工作流权限批准，未执行。' }
        if (escalation) escalations.add(exec)
        return next()
      })
      ctx.tools.guard(exec => {
        try {
          signal.throwIfAborted()
          if (tools.closed || !fileQueries.has(exec.name) && ++tools.calls > 128) return '工具调用已结束或超过 128 次限制'
          if (surface === 'dsh' && isHostTool(session, exec.name)) return undefined
          if (!BASIC_TOOLS.includes(exec.name)) return '工具未获授权'
          if (session.purpose === 'master_readonly' && readonlyBlocked().includes(exec.name)) return '只读调查与讨论禁止业务执行、写入或未授权联网'
          if (session.environment && session.environment.kind !== 'local' && ['pwsh', 'bash'].includes(exec.name) && !environmentCalls.has(exec.callId)) return '项目已选择执行环境，请使用 run_command；禁止直接在宿主执行命令'
          if (exec.name === 'run_command' && (!session.environment || session.environment.kind === 'local')) return '没有选择项目执行环境'
          const args = exec.arguments as Record<string, unknown>
          if (!args || typeof args !== 'object' || Array.isArray(args)) return '工具参数必须是对象'
          if (JSON.stringify(args).length > 1024 * 1024) return '工具输入超过大小限制'
          const once = escalations.has(exec)
          const expanded = full || !session.resourceBoundary && once
          if (!expanded && !once && args.sandbox_permissions !== undefined) return '额外沙箱权限超出已批准执行范围，未执行'
          if (session.resourceBoundary && COMMAND_TOOLS.includes(exec.name) &&
              (session.read_only || !session.network_access || session.environment?.kind === 'docker' ||
              (permitsUnknown || once) && !isolatedCommand(session)))
            return '当前命令缺少获准的可写工作区或联网权限，未执行。'
          if (!expanded && session.read_only && ['write', 'edit'].includes(exec.name)) return '已批准范围为只读，禁止修改文件'
          for (const key of ['file_path', 'path', 'workdir']) if (args[key] !== undefined) {
            if (typeof args[key] !== 'string') return '路径参数必须是字符串'
            if (!expanded) checkPath(exec.name, key, args[key])
            else scopedPath(session.directory, args[key], true)
          }
          // The shipped Windows runner confines writes, not networking. Never claim an offline command sandbox.
          if (COMMAND_TOOLS.includes(exec.name) && !session.network_access) return '当前命令沙箱未证明网络隔离；此范围未允许网络，命令未执行'
          if (exec.name === 'web_fetch' && !session.network_access) return '此范围未允许网络，网页未读取'
          return undefined
        } catch { return '执行已取消，或路径超出已批准目录 / 指向受保护配置' }
      })
      // Scrub the canonical value before official rendering/logging, not merely the public workbench event.
      ctx.on('tools/execute', async (exec, next) => {
        if (escalations.delete(exec)) {
          // A grant applies to this call only; the standing sandbox remains unchanged.
          const granted = await HarnessTools.create({ ...session, permission_mode: 'full',
            ...!session.resourceBoundary && { read_only: false } }, signal, redact, surface, undefined, secrets, resources)
          const { sandbox_permissions: _, justification: __, ...args } = exec.arguments as Record<string, unknown>
          try { return redact(await granted.execute(exec.callId, exec.name, args)) } finally { await granted.close() }
        }
        const args = exec.arguments as { file_path: string }
        if (exec.name === 'read' || exec.name === 'read_bytes') return redact(await resources.read(session, args.file_path, next))
        const check = () => { active(); exec.signal.throwIfAborted() }
        // Conda run_command invokes a generated, private nested shell call.
        // Its outer call owns the lease for the entire command.
        if (COMMAND_TOOLS.includes(exec.name) && !environmentCalls.has(exec.callId))
          return redact(await resources.command(session, exec.callId, check, next))
        if (surface === 'dsh' && (exec.name === 'write' || exec.name === 'edit')) {
          // Retain the DSH registry's permission, validation, rendering and
          // result pipeline. Replace its unconditional fs mutation body only.
          if (exec.agent && await (ctx as any).workingDirectory.ensure(exec.agent, exec.signal) !== session.directory)
            throw new Error('DSH 项目目录已变化，未执行。')
          const { before, after, target } = await resources.mutate(session, exec.callId, exec.name, args, check)
          return redact({ isError: false, value: { path: target, before, after,
            ...exec.name === 'write' ? { operation: before === null ? 'create' : 'update' } : {} } })
        }
        return redact(await next())
      })
      return tools
    } catch (error) { await ctx.fiber.dispose(); throw error }
  }
  schemas() { return this.ctx.tools.schemas().filter(tool => isHostTool(this.session, tool.name) || (this.session.investigation_tools
    ? this.session.investigation_tools.definitions.some(item => item.name === tool.name) || dshReads.has(tool.name)
      || tool.name === 'pwsh' && dshCommandAvailable(this.session) || this.ask && tool.name === DSH_QUESTION
    : BASIC_TOOLS.includes(tool.name) && availableTool(this.session, tool.name) && !(this.session.no_subagents && delegationTool(tool.name))
    && !(this.session.purpose === 'master_readonly' && ['write', 'edit', ...COMMAND_TOOLS, 'request_user_input', ...this.ask ? [] : [DSH_QUESTION], ...(!this.session.network_access ? ['web_fetch'] : [])].includes(tool.name))
    && (!this.session.environment || this.session.environment.kind === 'local' || !['pwsh', 'bash'].includes(tool.name)))) }
  async execute(callId: string, name: string, args: unknown) {
    return this.ctx.tools.execute({ callId: callId as never, name, arguments: args, signal: this.signal })
  }
  async close(): Promise<void> { this.closed = true; await this.ctx.fiber.dispose() }
}

/** Model APIs receive AGENTS-owned definitions independently of Harness native tool plugins. */
export class AgentsTools {
  static create(session: NativeSession, signal: AbortSignal, redact?: (value: any) => any, secrets?: readonly string[]) {
    return HarnessTools.create(session, signal, redact, 'agents', undefined, secrets)
  }
}
