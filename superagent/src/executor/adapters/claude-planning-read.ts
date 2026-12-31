/** Claude opens files itself. A stdio permission decision cannot return or modify project text. */
import { isDeepStrictEqual } from 'node:util'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { CommandScopeError, type ReadonlyCommand } from '../../cluster/investigation-tools.ts'
import { ProbeDenied } from '../../cluster/planning-read-error.ts'
import type { NativeSession } from './native-session.ts'

const fileTools = ['Read', 'Glob', 'Grep']
const bash = z.object({ command: z.string().min(1).max(2048), description: z.string().max(500).optional(),
  timeout: z.number().int().positive().max(30000).optional(), run_in_background: z.literal(false).optional() }).strict()

// The CLI runs Bash on Windows. Replace its input at the stdio approval boundary.
// The approved script contains only fixed operations and literal arguments.
function bashInput(approved: ReadonlyCommand, timeout = 30000) {
  const script = approved.powershell
  // Redirected Windows PowerShell can silently drop a grandchild's stdout.
  // Run the fixed rg executable and the exact approved arguments in Bash.
  if (script.startsWith('& ')) {
    const argv = [approved.executable.replaceAll('\\', '/'), ...approved.args]
    const command = argv.map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ')
    if (command.length > 29000) throw new CommandScopeError('too_broad')
    return { command, timeout }
  }
  const shell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe').replaceAll('\\', '/')
  if (!/^[a-z]:\/[\w ./-]+$/i.test(shell)) invalid()
  const text = '$ErrorActionPreference="Stop"\n$OutputEncoding=[Console]::OutputEncoding=[Text.Encoding]::UTF8\n' + script
  const encoded = Buffer.from(text, 'utf16le').toString('base64')
  if (encoded.length > 29000) throw new CommandScopeError('too_broad')
  return { command: "'" + shell + "' -NoLogo -NoProfile -NonInteractive -EncodedCommand " + encoded, timeout }
}
const positive = z.number().int().positive()
const path = z.string().min(1).refine(value => isAbsolute(value) && /^[a-z]:[\\/]/i.test(value)
  && resolve(value).toLowerCase() === value.replaceAll('/', '\\').toLowerCase())
const read = z.object({ file_path: path, offset: positive.optional(), limit: positive.optional() }).strict()
// A single basename glob would match descendants as well. Require an anchored,
// literal relative path with at least one separator and pin that exact file.
const glob = z.object({ path, pattern: z.string().regex(/^[\p{L}\p{N}_ -]+(?:[.][\p{L}\p{N}_ -]+)*(?:\/[\p{L}\p{N}_ -]+(?:[.][\p{L}\p{N}_ -]+)*)+$/u) }).strict()
const count = z.number().int().nonnegative().optional()
const grep = z.object({ path, pattern: z.string().min(1).refine(value => !/^-|\0/.test(value)),
  output_mode: z.enum(['content', 'files_with_matches', 'count']).optional(), '-A': count, '-B': count, '-C': count,
  context: count, '-n': z.boolean().optional(), '-i': z.boolean().optional(), multiline: z.boolean().optional(),
  head_limit: count, offset: count }).strict()

type Call = { name: string; input: unknown; state: 'pending' | 'reviewing' | 'approved' | 'denied' | 'ended'; lock?: { validate?(): boolean; close(): void } }
const invalid = (): never => { throw new Error('Claude 文件工具的请求、授权或终态不匹配。') }
export function claudePlanningRead(session: NativeSession, signal: AbortSignal) {
  const ordinary = !!session.claude_read
  const policy = session.investigation_tools?.claude ?? session.claude_read
  if (!policy) return
  const command = session.investigation_tools?.command
  const tools = [...policy.tools, ...command ? ['Bash'] : []]
  if (command && (!session.readonly_commands || session.environment && session.environment.kind !== 'local')) invalid()
  const valid = () => session.read_only && !!session.assertWork && !session.peer_answer && session.environment?.kind !== 'docker' &&
    (ordinary ? !session.investigation_tools && !session.purpose && !session.isolated_workspace && !!policy.pinRead &&
      session.claude_read === policy && policy.tools.length === 1 && policy.tools[0] === 'Read' && (session.no_subagents || session.formal_worker)
      : session.investigation_tools?.claude === policy && session.no_subagents && session.purpose === 'master_readonly' &&
        session.permission_mode === 'ask' && !session.formal_worker)
  if (!tools.length || policy.tools.some(name => !fileTools.includes(name)) || !valid() || process.platform !== 'win32')
    throw new Error('Claude 文件读取与当前授权不匹配。')
  const calls = new Map<string, Call>(), requests = new Set<string>()
  const lifetime = new AbortController()
  const live = AbortSignal.any([signal, lifetime.signal])
  function check() {
    live.throwIfAborted()
    if (!valid() || session.investigation_tools?.command !== command ||
        command && (!session.readonly_commands || session.environment && session.environment.kind !== 'local')) invalid()
    session.assertWork!()
    session.investigation_tools?.assertScope?.()
  }
  return {
    tools,
    observe(event: any, thread: string) {
      for (const block of Array.isArray(event.message?.content) ? event.message.content : []) {
        if (event.type === 'assistant' && block.type === 'tool_use' && (fileTools.includes(block.name) || block.name === 'Bash')) {
          if (ordinary && block.name !== 'Read') continue // Glob/Grep remain under the local file guard.
          check()
          if (!tools.includes(block.name) || !thread || event.session_id !== thread || typeof block.id !== 'string' || !block.id || calls.has(block.id)) invalid()
          calls.set(block.id, { name: block.name, input: block.input, state: 'pending' })
        } else if (event.type === 'user' && block.type === 'tool_result') {
          const call = calls.get(block.tool_use_id)
          if (!call) continue // StructuredOutput, questions and scoped MCP tools have independent ledgers.
          check()
          if (event.session_id !== thread || call.state !== 'approved' && call.state !== 'denied' ||
            call.state === 'denied' && !block.is_error) invalid()
          const lock = call.lock
          call.lock = undefined
          try { if (lock?.validate && !lock.validate()) invalid() }
          finally { lock?.close() }
          call.state = 'ended'
        }
      }
      if (event.type === 'result') {
        check()
        if (!thread || event.session_id !== thread) invalid()
        for (const call of calls.values()) if (call.state !== 'ended') invalid()
      }
    },
    async decide(id: string, request: any) {
      check()
      const call = calls.get(request.tool_use_id)
      if (!id || requests.has(id) || !call || call.name !== request.tool_name || call.state !== 'pending' ||
          !isDeepStrictEqual(call.input, request.input)) return invalid()
      requests.add(id)
      call.state = 'reviewing'
      let updatedInput = request.input
      try {
        const input = request.input
        if (call.name === 'Bash') {
          const args = bash.parse(input)
          const approved = command!(args.command)
          call.lock = approved
          updatedInput = bashInput(approved, args.timeout)
        } else if (call.name === 'Glob') {
          const args = glob.parse(input)
          policy.check(args.path)
          call.lock = policy.pin(join(args.path, args.pattern))
        } else if (call.name === 'Read') {
          const { file_path, offset = 1, limit } = read.parse(input)
          const last = limit === undefined ? undefined : offset + (limit - 1)
          if (last !== undefined && !Number.isSafeInteger(last)) invalid()
          call.lock = policy.pinRead ? await policy.pinRead(file_path, live, offset, last) : policy.pin(file_path, 'read')
        } else call.lock = policy.pin(grep.parse(input).path)
        check()
        if (call.lock.validate && !call.lock.validate()) invalid()
      } catch (error) {
        call.lock?.close()
        call.lock = undefined
        check()
        call.state = 'denied'
        if (error instanceof CommandScopeError || error instanceof ProbeDenied) return { behavior: 'deny', message: error.message }
        return { behavior: 'deny', message: call.name === 'Bash' ? '仅允许本轮列出的单条只读命令，请核对路径和参数或缩小范围。未执行。' : '未授权此范围。仅可读取或检索已核准的单个项目文本，Glob 只支持精确相对路径。未取得此资料。' }
      }
      call.state = 'approved'
      return { behavior: 'allow', updatedInput }
    },
    close() {
      lifetime.abort()
      for (const call of calls.values()) {
        try { call.lock?.close() } catch { /* Already stopping. Release the remaining handles as well. */ }
      }
      calls.clear()
    },
  }
}
