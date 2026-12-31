/** Correlate AGY's ACP stream with this invocation's private MCP pipe. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { projectFileOperation } from '../../cluster/investigation-tools.ts'
import { investigationServer, type McpObserver } from './investigation-mcp.ts'
import { hostDefinitions } from './host-tools.ts'
import type { NativeSession } from './native-session.ts'

type Frame = Record<string, any>
interface Call {
  id: string
  key: symbol
  name: string
  args: unknown
  permission?: 'pending' | 'once' | 'rejected'
  claimed: boolean
  ended: boolean
  result?: { hash: string; error: boolean }
}

// A JSON field, an echo of an earlier event, or a copy with modified metadata
// cannot authenticate a receipt. This map never holds requests or file content.
const attestations = new WeakMap<object, { scope?: string; call: symbol }>()
export function agyAttestation(frame: object, scope?: string) {
  const proof = attestations.get(frame)
  return proof && proof.scope === scope ? proof.call : undefined
}
export function mcpFrame(tool: Frame) {
  return tool.name === 'call_mcp_tool' || typeof tool.name === 'string' && /^(?:mcp_|project_)/.test(tool.name)
    || tool.server !== undefined || tool.rawInput?.ServerName !== undefined || tool.rawInput?.ToolName !== undefined
    || tool.args?.ServerName !== undefined || tool.args?.ToolName !== undefined
}
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const invalid = () => { throw new Error('AGY 受管工具回执与本轮实际调用不一致。') }
const terminal = new Set(['completed', 'failed', 'cancelled'])
/** A framing safeguard, independent from native reading or context limits. */
export class AgyProtocolLimit extends Error {
  constructor(source: 'read_file' | 'MCP') {
    super('AGY ' + source + ' 协议校验记录超过 256 条，已停止处理。未完成的操作无法确认，未自动重试。')
  }
}
export function agyToolFields(tool: Frame, thread_id: string, turn_id: string) {
  return { toolCallId: tool.toolCallId, sessionUpdate: tool.sessionUpdate, name: tool.name, kind: tool.kind,
    status: tool.status, thread_id, turn_id, result_type: tool.status === 'completed' ? 'success'
      : tool.status === 'failed' ? 'error' : tool.status === 'cancelled' ? 'cancelled' : 'pending' }
}

export function agyMcpReceipts(session: NativeSession, signal: AbortSignal, reject: () => void) {
  const api = session.investigation_tools, host = session.host_tools
  const definitions = [...api?.definitions ?? [], ...hostDefinitions(session)]
  const calls = new Map<string, Call>()
  let thread = '', turn = ''
  function check(name: string) {
    signal.throwIfAborted()
    session.assertWork?.()
    if (!thread || !turn || host !== session.host_tools || api !== session.investigation_tools || projectFileOperation(name)
      || !definitions.some(tool => tool.name === name)) invalid()
    api?.assertScope?.()
  }
  function identify(tool: Frame) {
    const wrapped = tool.name === 'call_mcp_tool'
    const name = wrapped ? tool.rawInput?.ToolName : definitions.find(({ name }) =>
      tool.name === 'mcp__' + investigationServer + '__' + name || tool.name === 'mcp_' + investigationServer + '_' + name)?.name
    const args = wrapped ? tool.rawInput?.Arguments : tool.rawInput
    if (typeof name !== 'string' || tool.kind !== 'execute' || !args || typeof args !== 'object' || Array.isArray(args)
      || wrapped && tool.rawInput?.ServerName !== investigationServer
      || tool.args?.ServerName !== undefined && tool.args.ServerName !== investigationServer
      || tool.args?.ToolName !== undefined && tool.args.ToolName !== name
      || tool.args?.Arguments !== undefined && !isDeepStrictEqual(tool.args.Arguments, args)
      || tool.server !== undefined && tool.server !== investigationServer
      || typeof tool.toolCallId !== 'string' || !tool.toolCallId.trim()) invalid()
    check(name)
    return { name, args }
  }
  function match(tool: Frame) {
    const { name, args } = identify(tool), call = calls.get(tool.toolCallId)
    if (!call || call.ended || call.name !== name || !isDeepStrictEqual(call.args, args)) return invalid()
    return call
  }
  const observer: McpObserver = {
    reject,
    begin(owner, name, args, meta) {
      check(name)
      const conversation = (meta as Frame | undefined)?.['antigravity.google/conversation_id']
      if (owner !== thread || conversation !== undefined && conversation !== thread) invalid()
      // ACP and JSON-RPC assign different ids. Claim exactly one started call,
      // before execution. Even two identical concurrent requests are ambiguous.
      const candidates = [...calls.values()].filter(call => !call.claimed && call.name === name && isDeepStrictEqual(call.args, args))
      if (candidates.length !== 1) invalid()
      const call = candidates[0]!
      if (call.permission === 'pending' || call.permission === 'rejected') invalid()
      call.claimed = true
      return Object.assign((text: string, error: boolean) => {
        check(name)
        if (call.result || call.ended) invalid()
        call.result = { hash: digest(text), error }
      }, { callId: call.id })
    },
  }
  return {
    observer,
    start(owner: string, id: string) { thread = owner; turn = id },
    permits(tool: Frame) {
      try {
        const call = match(tool)
        if (call.claimed || call.permission === 'once' || call.permission === 'rejected') return false
        call.permission = 'once'
        return true
      } catch { return false }
    },
    refuse(tool: Frame) {
      const call = match(tool)
      if (call.claimed || call.permission === 'rejected') invalid()
      call.permission = 'rejected'
    },
    frame(tool: Frame) {
      if (tool.sessionUpdate === 'tool_call') {
        const identity = identify(tool)
        if (calls.has(tool.toolCallId) || terminal.has(tool.status)) invalid()
        if (calls.size >= 256) throw new AgyProtocolLimit('MCP')
        const needsPermission = host?.definitions.some(definition => definition.name === identity.name) &&
          (tool.status === 'pending' || (session.permission_mode ?? 'ask') === 'ask')
        calls.set(tool.toolCallId, { ...identity, id: tool.toolCallId, key: Symbol(), claimed: false, ended: false,
          permission: needsPermission ? 'pending' : undefined })
      }
      const call = match(tool)
      const data = { ...agyToolFields(tool, thread, turn), name: call.name, server: investigationServer }
      if (call.permission === 'rejected') {
        // A matched host refusal only proves that this call was not executed.
        // Ignore rawOutput entirely and never attest a successful tool result.
        if (!['failed', 'cancelled'].includes(tool.status) || call.claimed) return invalid()
        call.ended = true
        data.result_type = 'rejected'
      } else if (terminal.has(tool.status)) {
        // AGY 1.6.4 supplies rawOutput as the original MCP text. Some clients
        // retain the one-block MCP result envelope instead.
        const out = tool.rawOutput
        const text = typeof out === 'string' ? out : Array.isArray(out?.content) && out.content.length === 1 &&
          out.content[0]?.type === 'text' && (out.isError ?? false) === call.result?.error ? out.content[0].text : undefined
        if (!call.result || typeof text !== 'string' || digest(text) !== call.result.hash ||
          tool.status === 'cancelled' || tool.status === 'failed' && !call.result.error) return invalid()
        data.result_type = call.result.error ? 'error' : 'success'
        call.ended = true
      } else if (tool.status !== undefined && !['started', 'pending', 'in_progress'].includes(tool.status)) invalid()
      attestations.set(data, { scope: session.scope_id, call: call.key })
      return Object.freeze(data)
    },
    complete() { return [...calls.values()].every(call => call.ended) },
  }
}
