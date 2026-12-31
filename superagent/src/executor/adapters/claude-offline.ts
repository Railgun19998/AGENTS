/** A native file-tool policy for Claude; shell commands require a separate network sandbox. */
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { projectFileScope } from '../../cluster/file-handoff.ts'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { claudeMcpName } from '../../cluster/tool-names.ts'
import { hostDefinitions } from './host-tools.ts'
import type { NativeSession } from './native-session.ts'

/** Preserve native model connection settings while excluding executable user/project customizations. */
export function claudeOfflineEnvironment(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base }
  try {
    const settings = JSON.parse(readFileSync(join(base.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'), 'utf8'))
    for (const [key, value] of Object.entries(settings.env ?? {}))
      if (/^ANTHROPIC_(?:BASE_URL|AUTH_TOKEN|API_KEY|MODEL|DEFAULT_(?:OPUS|SONNET|HAIKU)_MODEL|SMALL_FAST_MODEL)$/.test(key) && typeof value === 'string') env[key] = value
  } catch { /* Native OAuth/environment authentication remains available without a settings file. */ }
  return env
}

/** Serialized into an owned Node hook; it has no imports, credentials or network operations. */
function fileGuard(root: string, readOnly: boolean, questions: boolean, writes: { file: string; directory: boolean }[], host: string[],
  web: boolean, pinned: boolean, request?: { tool_name: string; tool_input: unknown }) {
  const fs = process.getBuiltinModule('node:fs')
  const path = process.getBuiltinModule('node:path')
  const check = (tool: string, args: any) => {
    try {
      if (questions && tool === 'AskUserQuestion' || pinned && tool === 'Read') return 'ask'
      const tools = readOnly ? ['Read', 'Glob', 'Grep'] : ['Read', 'Glob', 'Grep', 'Edit', 'Write']
      const inside = (file: string) => { const relative = path.relative(root, file); return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) }
      const protectedPath = (file: string) => path.relative(root, file).split(/[\\/]/).some(part => /^(?:\.git|\.claude|\.codex|\.agents|\.aws|\.ssh|\.local-cluster|\.mcp\.json|\.env(?:\..*)?)$/i.test(part))
      const local = (value: string) => {
        if (!value || /[\x00-\x1f]/.test(value) || /^(?:[\\/]{2}|[a-z]+:\/\/)/i.test(value) ||
            value.split(/[\\/]/).includes('..')) throw Error('ambiguous or network path')
        const file = path.resolve(root, value)
        if (!inside(file) || protectedPath(file)) throw Error('outside project')
        // Reject links before resolving them, including junctions to UNC shares on Windows.
        let current = root
        for (const part of path.relative(root, file).split(path.sep).filter(Boolean)) {
          if (/[:\x00-\x1f]|[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) throw Error('ambiguous path')
          current = path.join(current, part)
          try {
            const entry = fs.lstatSync(current)
            if (entry.isSymbolicLink() || entry.isFile() && entry.nlink !== 1 || path.relative(current, fs.realpathSync(current)) !== '') throw Error('link')
          }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
        }
        return file
      }
      if (tool === 'StructuredOutput' || host.includes(tool)) return 'allow'
      if (web && (tool === 'WebSearch' || tool === 'WebFetch')) return 'ask'
      if (tools.includes(tool) && args && typeof args === 'object' && !Array.isArray(args)) {
        const search = tool === 'Glob' || tool === 'Grep'
        const value = search ? args.path ?? root : args.file_path
        if (typeof value !== 'string') throw Error('missing path')
        const file = local(value)
        if ((tool === 'Edit' || tool === 'Write') && !writes.some(grant => {
          const child = path.relative(grant.file, file)
          return child === '' || grant.directory && child !== '..' && !child.startsWith('..' + path.sep) && !path.isAbsolute(child)
        })) throw Error('outside approved write paths')
        if (search) {
          // Native recursive searches must not follow a nested link outside the approved tree.
          const pending = [file], deadline = Date.now() + 2000; let count = 0
          while (pending.length) {
            const directory = pending.pop()!
            if (++count > 10000 || Date.now() > deadline) throw Error('search too large')
            if (!fs.statSync(directory).isDirectory()) continue
            for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
              const child = path.join(directory, entry.name)
              if (entry.isSymbolicLink() || protectedPath(child)) throw Error('search includes protected path or link')
              if (entry.isDirectory()) pending.push(child)
            }
          }
          if (tool === 'Glob' && (typeof args.pattern !== 'string' || path.isAbsolute(args.pattern) || /(^|[\\/])\.\.([\\/]|$)/.test(args.pattern))) throw Error('unsafe glob')
        }
        return 'ask'
      }
    } catch { /* Malformed input and inaccessible paths are denied. */ }
    return 'deny'
  }
  if (request) return check(request.tool_name, request.tool_input)
  let input = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => { input += chunk; if (input.length > 1024 * 1024) process.exit(2) })
  process.stdin.on('end', () => {
    const event = JSON.parse(input)
    const permissionDecision = check(event.tool_name, event.tool_input)
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision,
      ...permissionDecision === 'deny' && { permissionDecisionReason: 'Outside the approved file or tool scope.' } } }) + '\n')
  })
}

export function claudeOfflinePolicy(session: NativeSession, questions = false) {
  const paths = session.resourceBoundary ? session.resourcePaths ?? (session.formal_worker ? [] : ['.']) : ['.']
  const writes = session.read_only ? [] : paths.map(path => {
    const file = projectFileScope(session.directory, path)
    return { file, directory: !!lstatSync(file, { throwIfNoEntry: false })?.isDirectory() }
  })
  const host = hostDefinitions(session).map(definition => claudeMcpName(definition.name))
  const web = !!session.resourceBoundary && session.network_access && session.read_only
  const pinned = !!session.claude_read && session.read_only
  const tools = !writes.length ? ['Read', 'Glob', 'Grep'] : ['Read', 'Glob', 'Grep', 'Edit', 'Write']
  if (questions) tools.push('AskUserQuestion')
  if (web) tools.push('WebSearch', 'WebFetch')
  const policy = [realpathSync(session.directory), !writes.length, questions, writes, host, web, pinned] as const
  const source = `(${fileGuard.toString()})(...${JSON.stringify(policy)})`
  // Keep the policy outside the writable project and below Windows/Conda's command-line length limit.
  const base = resolve('.local-cluster/claude-file-policies'); mkdirSync(base, { recursive: true })
  const directory = mkdtempSync(join(base, 'session-')), guard = join(directory, 'guard.cjs'), config = join(directory, 'settings.json')
  writeFileSync(guard, source, { encoding: 'utf8', mode: 0o600 })
  const command = `"${process.execPath.replaceAll('\\', '/')}" "${guard.replaceAll('\\', '/')}" || exit 2`
  const deny = ['Bash', 'PowerShell', ...web ? [] : ['WebSearch', 'WebFetch'], 'Agent', 'Task', 'Skill', ...host.length ? [] : ['mcp__*']]
  const settings = { disableAllHooks: false, autoMemoryEnabled: false,
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: 10 }] }] },
    permissions: { deny, ask: tools } }
  writeFileSync(config, JSON.stringify(settings), { encoding: 'utf8', mode: 0o600 })
  const permission = 'default'
  return { tools, source, permission,
    eligible: (tool_name: string, tool_input: unknown) => tools.includes(tool_name) && fileGuard(...policy, { tool_name, tool_input }) === 'ask',
    close: () => { if (dirname(directory) === base) rmSync(directory, { recursive: true, force: true }) },
    args: ['--tools', tools.join(','), '--permission-mode', permission, '--setting-sources=',
    '--settings', config, ...host.length ? [] : ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'],
    '--disallowedTools', deny.join(','), '--no-chrome', '--disable-slash-commands', '--include-hook-events'],
  instructions: pinned
    ? '项目只读。Read 需指定单个本地文件的绝对路径，按本轮文件授权规则处理。Glob 和 Grep 限受管项目范围。' +
      (web ? '公开资料可用 WebSearch 和 WebFetch。' : '') + '本轮不开放命令和文件写入。'
    : session.read_only
    ? '项目只读。可使用原生 Read、Glob、Grep 核对资料，不能读取受保护配置、密钥或链接目标。' +
      (web ? '公开资料可用 WebSearch 和 WebFetch。' : '') + '当前不开放命令和直接写文件。'
    : '工具禁网：仅可使用批准项目内的原生文件读取、搜索和按授权编辑；命令、网页、MCP、插件及子委派未启用。不能读取配置、密钥或链接目标。搜索目录含受保护路径或链接时应缩小到具体源码目录或文件。需要运行程序或联网验证时如实报告 blocked，不得声称已运行。' }
}
