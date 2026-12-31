/** Isolated Codex turns only expose explicitly scoped functions. */
import { callHost, failedReceipt, hostDefinitions, isHostTool } from './host-tools.ts'
import { randomUUID } from 'node:crypto'
import { basename, isAbsolute, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { CommandScopeError, projectFileOperation } from '../../cluster/investigation-tools.ts'
import { ProbeDenied } from '../../cluster/planning-read-error.ts'
import { commandExamples, externalCommandRead } from '../../cluster/readonly-command.ts'
import type { NativeSession } from './native-session.ts'

import { CODEX_COMMAND as commandName } from '../../cluster/tool-names.ts'
function commandApproval(session?: NativeSession) {
  return process.platform === 'win32' && session?.purpose === 'master_readonly' && session.readonly_commands === true &&
    session.read_only && session.no_subagents && session.assertWork && !session.formal_worker && !session.peer_answer &&
    session.permission_mode === 'ask' && (!session.environment || session.environment.kind === 'local')
    ? session.investigation_tools?.command : undefined
}

export function codexTools(session?: NativeSession) {
  const investigation = session?.investigation_tools
  const definitions = [...investigation?.definitions ?? [], ...hostDefinitions(session)]
  const names = new Set(definitions.map(tool => tool.name))
  if (definitions.some(tool => projectFileOperation(tool.name)) || names.size !== definitions.length ||
    names.has('delegate_agent') || names.has(commandName)) throw new Error('Codex 动态工具名称冲突。')
  const command = commandApproval(session)
  const dynamicTools = definitions.map(({ name, description, parameters }) => ({ type: 'function', name, description, inputSchema: parameters }))
  if (command) {
    names.add(commandName)
    const scope = investigation?.reviewCommand ? '执行一条只读命令。' + externalCommandRead : '仅限授权项目的一条只读命令。'
    dynamicTools.push({ type: 'function', name: commandName, description: scope + '支持 ' + commandExamples.join('、'),
      inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false } })
  }
  return { investigation, names, command, dynamicTools }
}

type CallParams = { tool: string; arguments: unknown; callId: string; namespace?: unknown }
type ToolReply = { success: boolean; contentItems: { type: 'inputText'; text: string }[] }
type Turn = { parent: string; signal: AbortSignal; session: NativeSession
  exec?(params: { command: string[]; processId: string; cwd: string; timeoutMs: number
    sandboxPolicy: { type: 'readOnly'; networkAccess: false } }): Promise<unknown> }

// Windows PowerShell can lose Unicode when redirecting to a pipe. Decode only
// complete decimal UTF-16 records, preserving blank lines and terminal newlines.
function decodeRecords(stdout: string) {
  if (!stdout) return ''
  if (!stdout.endsWith('\n')) throw new Error('只读命令传输不完整。')
  return stdout.split(/\r?\n/).map(line => {
    if (!line) return ''
    let value = ''
    for (const code of line.split(',')) {
      if (!/^\d{1,5}$/.test(code) || +code > 65535 || +code < 32 && +code !== 9)
        throw new Error('只读命令传输无效。')
      value += String.fromCharCode(Number(code))
    }
    if (/[\uD800-\uDFFF]/u.test(value)) throw new Error('只读命令传输无效。')
    return value
  }).join('\n')
}

async function runCommand(tools: ReturnType<typeof codexTools>, input: unknown, turn: Turn) {
  const { session, signal, exec } = turn
  const { command, investigation } = tools
  const review = investigation?.reviewCommand
  const check = () => {
    signal.throwIfAborted()
    session.assertWork?.()
    investigation?.assertScope?.()
    if (!command || commandApproval(session) !== command || session.investigation_tools?.reviewCommand !== review)
      throw new Error('Codex 只读命令授权已失效。')
  }
  check()
  if (!command || !exec || !input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).length !== 1 || !('command' in input) || typeof input.command !== 'string')
    return { error: 'readonly_command_denied' }
  let approved
  try { approved = review ? await review(input.command, signal) : command(input.command) }
  catch (error) {
    check()
    if (error instanceof CommandScopeError) return { error: 'readonly_command_' + error.code, message: error.message }
    if (error instanceof ProbeDenied) return { error: 'readonly_command_denied', message: error.message }
    return { error: 'readonly_command_denied' }
  }
  let reply: unknown
  try {
    check()
    if (!isAbsolute(approved.executable) || !isAbsolute(session.directory)) throw new Error('命令路径未固定。')
    reply = await exec({ command: [approved.executable, ...approved.args], processId: randomUUID(),
      cwd: session.directory, timeoutMs: 30000, sandboxPolicy: { type: 'readOnly', networkAccess: false } })
  } finally { approved.close() }
  check()
  if (!reply || typeof reply !== 'object' || !('exitCode' in reply) || !Number.isSafeInteger(reply.exitCode) ||
    !('stdout' in reply) || typeof reply.stdout !== 'string' || !('stderr' in reply) || typeof reply.stderr !== 'string')
    throw new Error('Codex 未确认只读命令终态。')
  const { exitCode, stdout, stderr } = reply
  // rg exits 1 with no matches. Never forward stderr, which can contain the command or local paths.
  if (stderr || exitCode !== 0 && !(exitCode === 1 && !stdout && basename(approved.executable).toLowerCase() === 'rg.exe'))
    return { error: 'readonly_command_failed', exitCode }
  // The Windows App Server silently caps each stream at 1 MiB and has no truncation bit.
  const atLimit = Buffer.byteLength(stdout) >= 1024 * 1024
  if (approved.transport && atLimit) return { error: 'readonly_command_incomplete', exitCode, truncated: true }
  const value = approved.transport === 'utf16-codes' ? decodeRecords(stdout) : stdout
  // Put coverage first. Codex may independently trim the middle of a dynamic
  // tool result for model context, even when command/exec returned all bytes.
  return { exitCode, coverage: 'returned_output_only', truncated: atLimit ? true : null,
    stdout_bytes: Buffer.byteLength(value), stdout: value }
}

export function codexCalls(tools: ReturnType<typeof codexTools>) {
  const calls = new Map<string, { params: CallParams; reply: Promise<ToolReply> }>()
  const results = new Map<string, boolean>()
  const awaitingReceipt = new Set<string>()
  const pending = new Set<Promise<ToolReply>>()
  const cancellation = new AbortController()
  async function execute(params: CallParams, turn: Turn): Promise<ToolReply> {
    turn.signal.throwIfAborted()
    turn.session.assertWork?.()
    const result = params.tool === commandName ? await runCommand(tools, params.arguments, turn)
      : isHostTool(turn.session, params.tool) ? await callHost(turn.session, params.tool, params.arguments, params.callId, turn.parent)
      : await tools.investigation!.execute(params.tool, params.arguments, turn.parent)
    turn.signal.throwIfAborted()
    const success = isHostTool(turn.session, params.tool) ? !failedReceipt(result) : !Object.hasOwn(result, 'error')
    results.set(params.callId, success)
    if (params.tool === commandName || isHostTool(turn.session, params.tool)) awaitingReceipt.add(params.callId)
    return { success, contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] }
  }
  return {
    get pending() { return pending.size + awaitingReceipt.size },
    received(item: any) {
      const matches = typeof item.id === 'string' && results.has(item.id) && calls.get(item.id)?.params.tool === item.tool &&
        item.success === results.get(item.id) &&
        (item.tool !== commandName || item.status === (item.success ? 'completed' : 'failed'))
      if (matches) awaitingReceipt.delete(item.id)
      return matches
    },
    call(params: CallParams, turn: Turn) {
      if (params.namespace != null || !tools.names.has(params.tool) || typeof params.callId !== 'string' ||
        !params.callId.trim() || params.callId.length > 256) throw new Error('未获授权的 Codex 动态工具。')
      const previous = calls.get(params.callId)
      if (previous) {
        if (!isDeepStrictEqual(previous.params, params)) throw new Error('Codex 工具调用编号冲突。')
        return previous.reply
      }
      const reply = execute(params, { ...turn, signal: AbortSignal.any([turn.signal, cancellation.signal]) })
      calls.set(params.callId, { params, reply })
      pending.add(reply)
      const release = () => pending.delete(reply)
      void reply.then(release, release)
      return reply
    },
    async stop() {
      cancellation.abort()
      await Promise.allSettled(pending)
    },
  }
}

/** Also check the final summary for native calls absent from the event stream. */
export function codexItems(method: string, params: any): any[] {
  if (method === 'item/started' || method === 'item/completed') return [params.item]
  if (method === 'turn/completed' && Array.isArray(params.turn?.items)) return params.turn.items
  return []
}
export function codexBuiltInDelegation(item: any) {
  return item?.type === 'subAgentActivity' || item?.type === 'collabAgentToolCall'
}

export const isAutoReview = (method: string) =>
  method === 'item/autoApprovalReview/started' || method === 'item/autoApprovalReview/completed'

export const receiptId = (value: unknown) =>
  typeof value === 'string' && /^[\w.:@/-]{1,256}$/.test(value) ? value : undefined

/** Guardian actions contain command arguments, patch paths and sometimes stdin.
 * Keep only the join keys and decision. Never transport its rationale to task history. */
export function autoReviewMetadata(params: Record<string, unknown>) {
  const type = (params.action as { type?: unknown } | undefined)?.type
  const status = (params.review as { status?: unknown } | undefined)?.status
  return {
    threadId: receiptId(params.threadId), turnId: receiptId(params.turnId), reviewId: receiptId(params.reviewId),
    targetItemId: params.targetItemId === null ? null : receiptId(params.targetItemId),
    review: { status: typeof status === 'string' && ['inProgress', 'approved', 'denied', 'timedOut', 'aborted'].includes(status)
      ? status : 'unknown' },
    action: { type: typeof type === 'string' && ['command', 'execve', 'writeStdin', 'applyPatch', 'networkAccess', 'mcpToolCall', 'requestPermissions'].includes(type)
      ? type : 'unknown' },
    ...(Number.isSafeInteger(params.startedAtMs) ? { startedAtMs: Number(params.startedAtMs) } : {}),
    ...(Number.isSafeInteger(params.completedAtMs) ? { completedAtMs: Number(params.completedAtMs) } : {}),
  }
}

/** Function arguments, model-supplied subtask text and raw results stay only in the native transport. */
export function codexAudit(method: string, params: any, commandDirectory?: string) {
  if (isAutoReview(method)) return autoReviewMetadata(params)
  const clean = (item: any) => {
    if (item?.type === 'dynamicToolCall')
      return { type: item.type, id: item.id, tool: item.tool, status: item.status, success: item.success }
    // Worker file accounting is project-relative. Native patches can instead
    // name files relative to the first authorized command directory.
    if (commandDirectory && item?.type === 'fileChange' && Array.isArray(item.changes))
      return { ...item, changes: item.changes.map((change: any) =>
        typeof change?.path === 'string' && change.path && !isAbsolute(change.path)
          ? { ...change, path: resolve(commandDirectory, change.path) } : change) }
    return item
  }
  if (method === 'item/started' || method === 'item/completed') return { ...params, item: clean(params.item) }
  if (method === 'turn/completed' && Array.isArray(params.turn?.items))
    return { ...params, turn: { ...params.turn, items: params.turn.items.map(clean) } }
  return params
}
