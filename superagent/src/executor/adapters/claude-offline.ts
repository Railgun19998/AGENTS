/** A native file-tool policy for Claude; shell commands require a separate network sandbox. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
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
function fileGuard(root: string, readOnly: boolean, questions: boolean) {
  const fs = process.getBuiltinModule('node:fs')
  const path = process.getBuiltinModule('node:path')
  let input = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => { input += chunk; if (input.length > 1024 * 1024) process.exit(2) })
  process.stdin.on('end', () => {
    let allowed = false
    try {
      const event = JSON.parse(input), tool = event.tool_name, args = event.tool_input
      if (questions && tool === 'AskUserQuestion') {
        // Leave the interaction to the stdio permission host, never answer or approve it here.
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } }) + '\n')
        return
      }
      const tools = readOnly ? ['Read', 'Glob', 'Grep'] : ['Read', 'Glob', 'Grep', 'Edit', 'Write']
      const inside = (file: string) => { const relative = path.relative(root, file); return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) }
      const protectedPath = (file: string) => path.relative(root, file).split(/[\\/]/).some(part => /^(?:\.git|\.claude|\.codex|\.agents|\.aws|\.ssh|\.local-cluster|\.mcp\.json|\.env(?:\..*)?)$/i.test(part))
      const local = (value: string) => {
        if (!value || /[\x00-\x1f]/.test(value) || /^(?:[\\/]{2}|[a-z]+:\/\/)/i.test(value)) throw Error('network path')
        const file = path.resolve(root, value)
        if (!inside(file) || protectedPath(file)) throw Error('outside project')
        // Reject links before resolving them, including junctions to UNC shares on Windows.
        let current = root
        for (const part of path.relative(root, file).split(path.sep).filter(Boolean)) {
          current = path.join(current, part)
          try { if (fs.lstatSync(current).isSymbolicLink()) throw Error('link') }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; break }
        }
        return file
      }
      if (tool === 'StructuredOutput') allowed = true
      else if (tools.includes(tool) && args && typeof args === 'object') {
        const search = tool === 'Glob' || tool === 'Grep'
        const value = search ? args.path ?? root : args.file_path
        if (typeof value !== 'string') throw Error('missing path')
        const file = local(value)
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
        allowed = true
      }
    } catch { /* Malformed input and inaccessible paths are denied. */ }
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: allowed ? 'allow' : 'deny',
      permissionDecisionReason: allowed ? 'AGENTS approved local file operation.' : 'AGENTS tool-offline policy: only approved project files; no commands, network, protected paths or links.' } }) + '\n')
  })
}

export function claudeOfflinePolicy(session: NativeSession, questions = false) {
  const tools = session.read_only ? ['Read', 'Glob', 'Grep'] : ['Read', 'Glob', 'Grep', 'Edit', 'Write']
  if (questions) tools.push('AskUserQuestion')
  const source = `(${fileGuard.toString()})(${JSON.stringify(realpathSync(session.directory))},${session.read_only},${questions})`
  // Keep the policy outside the writable project and below Windows/Conda's command-line length limit.
  const base = resolve('.local-cluster/claude-file-policies'); mkdirSync(base, { recursive: true })
  const directory = mkdtempSync(join(base, 'session-')), guard = join(directory, 'guard.cjs'), config = join(directory, 'settings.json')
  writeFileSync(guard, source, { encoding: 'utf8', mode: 0o600 })
  const command = `"${process.execPath.replaceAll('\\', '/')}" "${guard.replaceAll('\\', '/')}" || exit 2`
  const settings = { disableAllHooks: false, autoMemoryEnabled: false,
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: 10 }] }] },
    // Native ask rules override a hook's allow decision, even for operations already approved by this host.
    permissions: { deny: ['Bash', 'PowerShell', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'Skill', 'mcp__*'] } }
  writeFileSync(config, JSON.stringify(settings), { encoding: 'utf8', mode: 0o600 })
  return { tools, source, close: () => { if (dirname(directory) === base) rmSync(directory, { recursive: true, force: true }) },
    args: ['--tools', tools.join(','), '--permission-mode', 'dontAsk', '--setting-sources=',
    '--settings', config, '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--disallowedTools', 'Bash,PowerShell,WebFetch,WebSearch,Agent,Task,Skill,mcp__*', '--no-chrome', '--disable-slash-commands', '--include-hook-events'],
  instructions: '工具禁网：仅可使用批准项目内的原生文件读取、搜索和按授权编辑；命令、网页、MCP、插件及子委派未启用。不能读取配置、密钥或链接目标。搜索目录含受保护路径或链接时应缩小到具体源码目录或文件。需要运行程序或联网验证时如实报告 blocked，不得声称已运行。' }
}
