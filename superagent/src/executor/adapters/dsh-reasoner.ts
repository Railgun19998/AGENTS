/** DSH's own Agent loop, session log, tools and Windows sandbox; never a Codex protocol emulation. */
import { randomUUID } from 'node:crypto'
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { MessageId, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { resolve } from 'node:path'
import type { AgentRole } from '../../cluster/model.ts'
import type { ReasoningConfiguration, RuntimeConfiguration, RuntimeModels } from '../../cluster/configuration-model.ts'
import { runtimeEnvironment } from '../../cluster/network.ts'
import { HarnessTools, dshPackagePath, dshPlugin, mountDsh } from './dsh-runtime.ts'
import { roleInstructions, COMMUNICATION_INSTRUCTIONS } from '../../cluster/agent-defaults.ts'
import { EXECUTION_INSTRUCTIONS, stopOwnedProcess, type NativeSession } from './native-session.ts'
import { stopBackground } from '../background.ts'
import type { Reasoner, ReasoningResult } from './codex-reasoner.ts'
import { attachmentText, rejectImages } from '../../cluster/attachments.ts'
import { disjointTokens } from '../../cluster/token-usage.ts'
import { SINGLE_AGENT_INSTRUCTIONS } from './single-agent.ts'

const PROVIDER = 'deepseek-official' // Official Harness route ID, not a model name.
function checkHost(runtime: RuntimeConfiguration) {
  if (runtime.path && resolve(runtime.path) !== resolve(dshPackagePath)) throw new Error('DSH 当前工作台使用项目内官方宿主；自定义外部可执行入口尚未支持，请核对接入路径。')
}
async function provider(ctx: Context, runtime: RuntimeConfiguration, key?: string, proxy?: ReasoningConfiguration['proxy']) {
  checkHost(runtime)
  const launch = await dshPlugin('dsh-launch-environment')
  ctx.provide('launchEnvironment', launch.createLaunchEnvironmentSnapshot([{ source: 'process', values: runtimeEnvironment(proxy) }]))
  // Keep the actual credential outside config, prompt assemblies and session logs.
  if (key) (ctx as any).provide('credentials', { resolve: async () => ({ value: key }) })
  await mountDsh(ctx, [['dsh-llm', {}], ['dsh-llm-deepseek-api-key', { apiKeyEnv: runtime.api_key_env || 'DEEPSEEK_API_KEY' }]])
}
export async function dshModels(runtime: RuntimeConfiguration, proxy?: ReasoningConfiguration['proxy']): Promise<RuntimeModels> {
  const ctx = new Context()
  try {
    await provider(ctx, runtime, undefined, proxy)
    // Same live registry as the original host's modelCatalog, without creating an Agent or an inference call.
    const catalog = await ctx.llm.listModels(PROVIDER)
    const models = await Promise.all(catalog.map(async model => {
      try {
        const info = await ctx.llm.resolveModelInfo(PROVIDER, model.id, AbortSignal.timeout(10000))
        return { id: model.id, label: model.name || model.id,
          reasoning_efforts: info.reasoning?.efforts.map(effort => ({ id: effort.id, label: effort.name })) ?? [],
          default_reasoning_effort: info.reasoning?.defaultEffort ?? '', reasoning_status: info.reasoning?.efforts.length ? 'supported' as const : 'unsupported' as const }
      } catch { return { id: model.id, label: model.name || model.id, reasoning_status: 'unknown' as const, reasoning_detail: '模型能力查询失败，请重试。' } }
    }))
    return { models, default_model: runtime.model }
  } finally { await ctx.fiber.dispose() }
}
/** Official loop implementation owned by dsh-worker; it never changes the parent process transport. */
export class DshInProcess implements Reasoner {
  readonly supportsSteering = false
  constructor(private readonly options: { apiKey: (runtime: RuntimeConfiguration) => string | undefined; sessionsDirectory?: string; timeout_ms?: number }) {}
  async run(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal,
    configuration?: ReasoningConfiguration, session?: NativeSession): Promise<ReasoningResult> {
    const runtime = configuration?.runtime, agent = configuration?.agent, model = agent?.model || runtime?.model
    rejectImages(configuration?.attachments, 'DSH')
    input = attachmentText(input, configuration?.attachments)
    if (!runtime || !model) throw new Error('DSH 请先为 Agent 或该接入设置默认模型，未猜测其他模型。')
    checkHost(runtime); signal.throwIfAborted()
    const combined = AbortSignal.any([signal, AbortSignal.timeout(this.options.timeout_ms ?? (session ? 30 * 60_000 : 90000))])
    const key = this.options.apiKey(runtime)
    const safe = (value: unknown): any => key ? JSON.parse(JSON.stringify(value).replaceAll(key, '[redacted]')) : value
    const tools = session ? await HarnessTools.create(session, combined, safe) : undefined, ctx = tools?.ctx ?? new Context()
    let handle: AgentHandle | undefined
    let failure: unknown, steps = 0, bytes = 0, successfulTools = 0
    const stop = () => handle?.agent.cancel({ kind: 'user' })
    combined.addEventListener('abort', stop, { once: true })
    try {
      if (!session) await mountDsh(ctx, [['dsh-session', {}], ['dsh-session-projection', {}],
        ['dsh-system-prompt', { includeHarnessIdentity: false, includeRuntimeContext: false }], ['dsh-tools', { mode: 'native' }]])
      await provider(ctx, runtime, key, configuration?.proxy)
      const entries: [string, object][] = [['dsh-agent', {}], ['dsh-agent-loop', { agents: [], maxParallelToolCalls: 1 }]]
      if (session) entries.push(['dsh-session-persistence-jsonl', { root: resolve(this.options.sessionsDirectory ?? '.local-cluster/dsh-sessions'), compression: 'none' }])
      await mountDsh(ctx, entries)
      ctx.systemPrompt.section({ name: 'workbench:instructions', order: 0, interpolate: false, text: [agent?.agent_md,
        ...agent?.skills.map(item => `Skill: ${item.name}\n${item.content}`) ?? [], ...agent?.prompts.map(item => `Prompt: ${item.name}\n${item.content}`) ?? [],
        roleInstructions(role, agent?.description), COMMUNICATION_INSTRUCTIONS,
        session ? EXECUTION_INSTRUCTIONS : '仅进行文本推理，不调用工具、文件、命令或外部操作。',
        session?.no_subagents ? SINGLE_AGENT_INSTRUCTIONS : '', configuration?.context_protocol,
        `身份 ${role}；最终仅输出符合以下 JSON Schema 的 JSON：${JSON.stringify(schema)}`].filter(Boolean).join('\n\n') })
      ctx.on('agent/error', ({ error }) => { failure = error })
      ctx.on('session/event', (_session, event) => {
        if (event.type === 'assistant/message') configuration?.on_token_usage?.({ id: `${_session.id}:${event.seq}`,
          kind: 'request', counts: disjointTokens(event.data.usage, 'dsh') })
        if (event.type === 'assistant/attempt') {
          const record = event.data.stream.findLast(item => item.type === 'chunk' && item.chunk.type === 'usage')
          configuration?.on_token_usage?.({ id: `${_session.id}:${event.seq}`, kind: 'request',
            counts: record?.type === 'chunk' && record.chunk.type === 'usage' ? disjointTokens(record.chunk.usage, 'dsh') : undefined })
        }
        if (event.type === 'step/start') {
          if (++steps > 32) { failure = new Error('DSH 工具循环超过 32 轮限制'); stop() }
          session?.event('session.turn', { turn_id: `${_session.id}:${event.seq}` })
        }
        if (event.type === 'turn/end' && (event.data as any).reason?.kind !== 'completed') failure ??= new Error('DSH 原生轮次未正常完成')
      })
      ctx.on('tools/pre-execute', (exec, next) => {
        session?.event('native.tool', safe({ call_id: exec.callId, name: exec.name, status: 'started', arguments: exec.arguments }))
        return next()
      })
      ctx.on('tools/result', (exec, result) => {
        bytes += JSON.stringify(result).length
        if (bytes > 2 * 1024 * 1024) { failure = new Error('DSH 工具结果超过限制'); stop() }
        const value = (result as any).value
        if (!result.isError && !value?.timedOut && !value?.aborted && (value?.exitCode === undefined || value.exitCode === 0)) successfulTools++
        session?.event('native.tool', safe({ call_id: exec.callId, name: exec.name,
          status: combined.aborted ? 'cancelled' : result.isError || value?.timedOut || value?.aborted || value?.exitCode ? 'failed' : 'completed', result: JSON.stringify(safe(result)).slice(0, 48000) }))
      })
      const options = { agentOptions: { provider: PROVIDER, model, maxTokens: 16384,
        ...agent?.reasoning_effort ? { reasoningEffort: ReasoningEffortId(agent.reasoning_effort) } : {} }, signal: combined }
      handle = session?.resumed_thread ? await ctx.agents.resume({ ...options, resumeSessionId: session.resumed_thread as SessionId })
        : await ctx.agents.create({ ...options, sessionId: `workbench-${randomUUID()}` as SessionId, meta: { cwd: session?.directory ?? resolve('.local-cluster/planning') } })
      combined.throwIfAborted()
      const native = handle.agent
      session?.event('session.started', { thread_id: native.id })
      native.followup({ id: MessageId(randomUUID()), role: 'user', content: [{ type: 'text', text: input }], source: { kind: 'dsh-superagent', form: 'relay' } })
      await native.whenIdle()
      combined.throwIfAborted()
      if (failure) throw failure
      const last = native.session.snapshotEvents().filter(event => event.type === 'assistant/message').at(-1)
      if (last?.type !== 'assistant/message') throw new Error('DSH 没有返回完整回复')
      const text = last.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      const output = JSON.parse(text)
      if (session && output.state === 'ready' && !successfulTools) throw new Error('DSH 未成功执行工具，不能将文字回复视为执行成功')
      return { output: safe(output), thread_id: native.id, turn_id: `${native.id}:${last.seq}` }
    } catch {
      throw new Error(combined.aborted ? 'DSH 调用已取消或超时；请核对真实执行记录，没有自动重放。' : 'DSH 调用未确认成功，请检查宿主、凭据、模型、工具记录与文件；没有自动重放。')
    } finally {
      combined.removeEventListener('abort', stop)
      if (handle) { await stopBackground(ctx, handle.agent.id, 'Workbench session ended'); await handle.dispose() }
      if (tools) await tools.close(); else await ctx.fiber.dispose()
    }
  }
}

/** A dedicated owned host keeps DSH's process-global proxy transport and credential scope off the workbench. */
export class DshReasoner implements Reasoner {
  readonly supportsSteering = false
  constructor(private readonly options: ConstructorParameters<typeof DshInProcess>[0]) {}
  async run(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal,
    configuration?: ReasoningConfiguration, session?: NativeSession): Promise<ReasoningResult> {
    signal.throwIfAborted()
    if (!configuration) throw new Error('DSH 缺少接入配置')
    rejectImages(configuration.attachments, 'DSH')
    checkHost(configuration.runtime)
    const source = import.meta.url.endsWith('.ts')
    const child = fork(fileURLToPath(new URL(source ? './dsh-worker.ts' : './dsh-worker.js', import.meta.url)), [], {
      execArgv: source ? ['--experimental-transform-types'] : [], ...{ windowsHide: true }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: Object.fromEntries(Object.entries(runtimeEnvironment(configuration.proxy)).filter(([name, value]) => value !== undefined && !/key|password|secret|token|^DSH_/i.test(name))),
    })
    child.stdout?.resume(); child.stderr?.resume()
    let result: ReasoningResult | undefined, failure: Error | undefined, kill: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      failure ??= new Error('DSH 调用已取消或超时；请核对真实记录，没有自动重放。')
      if (child.connected) child.send({ type: 'cancel' }, () => {})
      kill ??= setTimeout(() => { void stopOwnedProcess(child) }, 8000)
    }
    signal.addEventListener('abort', stop, { once: true })
    const timer = setTimeout(stop, this.options.timeout_ms ?? (session ? 30 * 60_000 : 90000))
    try {
      const completed = new Promise<ReasoningResult>((yes, no) => {
        child.on('message', (message: any) => {
          try {
            if (message.type === 'event') session?.event(message.event, message.data)
            else if (message.type === 'request' && session) {
              void session.request(message.method, message.params).then(value => {
                if (child.connected) child.send({ type: 'request-response', id: message.id, value }, () => {})
              }, () => { if (child.connected) child.send({ type: 'request-response', id: message.id, error: true }, () => {}) })
            }
            else if (message.type === 'usage') configuration.on_token_usage?.(message.usage)
            else if (message.type === 'result') result = message.result
            else if (message.type === 'error') failure ??= new Error('DSH 官方宿主调用失败；请核对模型、凭据、会话与实际工具记录，没有自动重放。')
          } catch { failure = new Error('DSH 事件无法保存，调用已停止；没有自动重放。'); stop() }
        })
        child.once('error', () => { failure = new Error('DSH 项目内宿主无法启动。') })
        child.once('close', () => failure || !result ? no(failure ?? new Error('DSH 宿主中断，结果未知；没有自动重放。')) : yes(result))
      })
      if (signal.aborted) stop()
      if (child.connected) child.send({ type: 'run', role, input, schema, configuration,
        key: this.options.apiKey(configuration.runtime), sessionsDirectory: this.options.sessionsDirectory, timeout_ms: this.options.timeout_ms,
        ...session ? { session: { directory: session.directory, read_only: session.read_only, network_access: session.network_access, permission_mode: session.permission_mode, resumed_thread: session.resumed_thread, environment: session.environment, no_subagents: session.no_subagents } } : {},
      }, error => { if (error) { failure = new Error('DSH 启动请求未确认送达，没有自动重发。'); stop() } })
      return await completed
    } finally {
      clearTimeout(timer); clearTimeout(kill); signal.removeEventListener('abort', stop)
      await stopOwnedProcess(child)
    }
  }
}
