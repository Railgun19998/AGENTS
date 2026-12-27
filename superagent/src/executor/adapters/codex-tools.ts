/** Codex dynamic tools are limited to the current turn's host investigation functions. */
import { isDeepStrictEqual } from 'node:util'
import type { NativeSession } from './native-session.ts'

export function codexTools(session?: NativeSession) {
  const investigation = session?.investigation_tools
  const definitions = investigation?.definitions ?? []
  const names = new Set(definitions.map(tool => tool.name))
  if (names.size !== definitions.length || names.has('delegate_agent')) throw new Error('Codex 动态工具名称冲突。')
  return { investigation, names,
    dynamicTools: definitions.map(({ name, description, parameters }) => ({ type: 'function', name, description, inputSchema: parameters })) }
}

type CallParams = { tool: string; arguments: unknown; callId: string; namespace?: unknown }
type ToolReply = { success: boolean; contentItems: { type: 'inputText'; text: string }[] }
type Turn = { parent: string; signal: AbortSignal; session: NativeSession }

export function codexCalls(tools: ReturnType<typeof codexTools>) {
  const calls = new Map<string, { params: CallParams; reply: Promise<ToolReply> }>()
  const results = new Map<string, boolean>()
  const pending = new Set<Promise<ToolReply>>()
  const cancellation = new AbortController()
  async function execute(params: CallParams, turn: Turn): Promise<ToolReply> {
    turn.signal.throwIfAborted()
    turn.session.assertWork?.()
    const result = await tools.investigation!.execute(params.tool, params.arguments, turn.parent)
    turn.signal.throwIfAborted()
    const success = !Object.hasOwn(result, 'error')
    results.set(params.callId, success)
    return { success, contentItems: [{ type: 'inputText', text: JSON.stringify(result) }] }
  }
  return {
    get pending() { return pending.size },
    received(item: any) {
      return typeof item.id === 'string' && results.has(item.id) && calls.get(item.id)?.params.tool === item.tool &&
        item.success === results.get(item.id)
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
export function codexAudit(method: string, params: any) {
  if (isAutoReview(method)) return autoReviewMetadata(params)
  const clean = (item: any) => item?.type === 'dynamicToolCall'
    ? { type: item.type, id: item.id, tool: item.tool, status: item.status, success: item.success } : item
  if (method === 'item/started' || method === 'item/completed') return { ...params, item: clean(params.item) }
  if (method === 'turn/completed' && Array.isArray(params.turn?.items))
    return { ...params, turn: { ...params.turn, items: params.turn.items.map(clean) } }
  return params
}
