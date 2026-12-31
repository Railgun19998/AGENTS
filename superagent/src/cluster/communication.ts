/** One turn owns its tool callbacks. A message is never a source of calls or authority. */
import { z } from 'zod'
import { createHash } from 'node:crypto'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import type { HostTools, NativeSession } from '../executor/adapters/native-session.ts'
import type { ReasoningConfiguration } from './configuration-model.ts'
import { noFunctionModel } from './investigation-tools.ts'
import { ClusterError, isApiRuntime } from './model.ts'
import { reportProgress } from './progress-broadcast.ts'
import { LIST_ATTACHMENTS } from './tool-names.ts'

export const TEXT_OUTPUT = { type: 'string', minLength: 1 } as const
export const TEXT_PROTOCOL = '直接回复正文。操作仅通过本轮工具提出。'
export const CHAT_TEXT_PROTOCOL = TEXT_PROTOCOL +
  '扩展代码块 chart(type=bar|line,labels,values)、agents-file(source,name) 用 JSON，agents-html 自包含。'
export const speech = z.string().refine(value => !!value.trim(), '回复为空。')
export function textAvailable(adapter: Reasoner, config: ReasoningConfiguration, session?: NativeSession, needsTools = false) {
  if (!adapter.capabilities?.text) return false
  if (!needsTools) return true
  const runtime = config.agent.runtime
  return !!session && !!adapter.capabilities.host_tools && process.env.CLUSTER_HOST_TOOLS !== '0' &&
    !(isApiRuntime(runtime) && noFunctionModel(config)) &&
    !(session.environment?.kind === 'docker' && (runtime === 'claude_cli' || runtime === 'antigravity_cli')) &&
    !(runtime === 'claude_cli' && session.purpose !== 'master_readonly' && !session.network_access && !session.resourceBoundary)
}

type Receipt = Record<string, unknown>
export interface Call { id: string; thread: string }
type Run = (input: unknown, call: Call) => Receipt | Promise<Receipt>
export interface Tool { name: string; description: string; parameters: Record<string, unknown>; run: Run; discovered?: () => readonly Tool[] }
const rejected = (code: string, reason: string) => ({ state: 'failed', code, reason })

export function tool<S extends z.ZodObject>(name: string, schema: S, description: string,
  execute: (args: z.infer<S>, call: Call) => Receipt | Promise<Receipt>): Tool {
  const { $schema, ...parameters } = z.toJSONSchema(schema, { io: 'input' })
  return { name: 'agents_' + name, description, parameters, run(args, call) {
    const parsed = schema.safeParse(args)
    if (!parsed.success) return rejected('invalid_arguments', '参数无效，未执行。' +
      parsed.error.issues.map(issue => issue.path.join('.') || issue.code).join('、'))
    return execute(parsed.data, call)
  } }
}

/** Reuse the exact legacy action validator, excluding its discriminator from native arguments. */
export function actionTool(schema: z.ZodObject, description: string, execute: Run): Tool {
  const name = schema.shape.action.value as string
  const parameters = z.object(Object.fromEntries(Object.entries(schema.shape).filter(([key]) => key !== 'action')) as z.ZodRawShape).strict()
  return tool(name, parameters, description, (args, call) => execute(schema.parse({ ...args, action: name }), call))
}

export function withTools(session: NativeSession, signal: AbortSignal, tools: Tool[]): NativeSession {
  if (!tools.length) return session
  const parent = session.host_tools
  // Nested attachment and investigation wrappers must reflect this turn's API tool discovery.
  // Keep the transport identity fixed, and only serialize public definitions.
  const currentTools = tools.some(item => item.discovered)
    ? () => tools.flatMap(item => item.discovered ? [item, ...item.discovered()] : item)
    : () => tools
  const definitions = () => {
    const own = currentTools().map(({ name, description, parameters }) => ({ name, description, parameters }))
    const current = [...parent?.definitions ?? [], ...own]
    if (new Set(current.map(item => item.name)).size !== current.length) throw new Error('重复的宿主工具。')
    return current
  }
  const calls = new Map<string, { name: string; hash: string; result: Promise<Receipt> }>()
  const hash = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex')
  const host_tools: HostTools = { get definitions() { return definitions() }, identity: hash(definitions()),
    async execute(name, args, id, thread) {
      try {
        signal.throwIfAborted()
        session.assertWork?.()
        const selected = currentTools().find(item => item.name === name)
        if (!selected && parent) return parent.execute(name, args, id, thread)
        if (!selected || !id?.trim() || !thread?.trim() || process.env.CLUSTER_HOST_TOOLS === '0')
          return rejected('not_available', '本轮未提供此工具或缺少调用标识。')
        const key = JSON.stringify([thread, id]), prior = calls.get(key), digest = hash(args ?? null)
        if (prior) return prior.name === name && prior.hash === digest ? await prior.result
          : rejected('call_conflict', '调用编号已用于其他参数。')
        if (calls.size >= 128) return rejected('call_limit', '本轮工具调用已达上限。')
        const result = Promise.resolve().then(() => { signal.throwIfAborted(); session.assertWork?.(); return selected.run(args, { id, thread }) })
        calls.set(key, { name, hash: digest, result })
        return await result
      } catch (error) {
        return error instanceof ClusterError ? rejected(error.code, error.message)
          : { state: 'unknown', code: 'tool_unavailable', reason: '调用已失效或无法核实结果。请查看记录，勿自动重试。' }
      }
    } }
  return { ...session, host_tools }
}

/** A file batch changes the guarded input set. Only a host callback may request the next batch.
 * The adapter finishes the current turn before new paths, images or pages are bound. */
export function attachmentTools(options: readonly z.ZodObject[], list: () => { id: string }[], pageSize: number) {
  let pending: unknown
  return {
    tools: options.map(item => actionTool(item, item.shape.action.value === LIST_ATTACHMENTS
      ? '分页查看本轮可读的原件索引。' : '申请下一批原件。本轮结束后宿主才核对并提供内容，未收到前不能声称已读。', value => {
      const request = value as { action: string; offset: number; attachment_ids?: string[] }
      const files = list()
      if (request.action === LIST_ATTACHMENTS) {
        const end = request.offset + pageSize
        return { state: 'completed', total: files.length, files: files.slice(request.offset, end), next_offset: end < files.length ? end : null }
      }
      if (pending) return { state: 'failed', reason: '请先等待已申请的批次。' }
      if (request.attachment_ids?.some(id => !files.some(file => file.id === id)))
        return { state: 'failed', reason: '附件不属于当前对话或任务的本轮读取范围。' }
      pending = value
      return { state: 'submitted', content_available: false }
    })),
    take(config: ReasoningConfiguration, result: { thread_id: string; turn_id: string; output: unknown }) {
      if (pending && typeof result.output === 'string') reportProgress(config, { kind: 'native_message', state: 'completed',
        thread_id: result.thread_id, message_id: 'attachment:' + result.turn_id, text: result.output })
      return pending
    },
  }
}
