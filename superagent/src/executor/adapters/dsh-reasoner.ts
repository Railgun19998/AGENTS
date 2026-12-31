/** DSH's own Agent loop, session log, tools and Windows sandbox; never a Codex protocol emulation. */
import { randomUUID } from 'node:crypto'
import { NativeExitUnconfirmed, useNativeRuntime } from '../../cluster/runtime-pool.ts'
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
import { HarnessTools, dshPackagePath, dshPlugin, mountDsh, mountDshQuestions } from './dsh-runtime.ts'
import { dshFileLeases, dshFileRequest, dshHostTools, dshReadPreset, dshReads } from './dsh-files.ts'
import { dshCommandAvailable } from './dsh-command.ts'
import { dshResourceBridge, resourceRequest } from './resource-tools.ts'
import { UserQuestionsSchema } from './user-questions.ts'
import { DSH_QUESTION } from '../../cluster/tool-names.ts'
import { agentInstructions, HOST_ACTION_TEXT_INSTRUCTIONS, HOST_ONLY_TEXT_INSTRUCTIONS } from './agent-instructions.ts'
import { executionInstructions, recordWorkerTool, stopOwnedProcess, unverifiedWorkerReady, type NativeSession } from './native-session.ts'
import { callHost, failedReceipt, hostDefinitions, isHostTool } from './host-tools.ts'
import { isHostEnvelope } from './host-envelope.ts'
import { stopBackground } from '../background.ts'
import type { Reasoner, ReasoningResult, LiveTurn, SteeringAck, SteeringDelivery } from './codex-reasoner.ts'
import { GuidanceInbox, guidanceAccepted, type GuidanceInput } from './guidance-inbox.ts'
import { attachmentText, rejectImages } from '../../cluster/attachments.ts'
import { disjointTokens } from '../../cluster/token-usage.ts'
import { SINGLE_AGENT_INSTRUCTIONS } from './single-agent.ts'
import { commandPurpose, investigationCapability, markInvestigation } from '../../cluster/investigation-tools.ts'
import { formattedRun } from './output-format.ts'
import { runtimeTimeout } from '../execution-clock.ts'
import { visibleText } from './visible-output.ts'
import { redactValue } from '../../cluster/redaction.ts'
import { createProgressBroadcast, nativeMessageText, reportAssistantText, reportProgress } from '../../cluster/progress-broadcast.ts'

const PROVIDER = 'deepseek-official' // Official Harness route ID, not a model name.
function checkCommandScope(config?: ReasoningConfiguration, session?: NativeSession) {
  const tools = session?.investigation_tools
  if ((tools?.command || tools?.commandAsync) && (config?.agent.runtime !== 'dsh' || !commandPurpose(config) || !dshCommandAvailable(session))) {
    throw new Error('DSH 只读命令与本次接入或任务用途不匹配。')
  }
}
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
  readonly supportsSteering = true
  get capabilities() { return { steer: 'next_step', intermediate: 'native', attribution: 'unknown', streaming: false, investigation: investigationCapability(this.run), text: !!investigationCapability(this.run), host_tools: !!investigationCapability(this.run) } as const }
  constructor(private readonly options: { apiKey: (runtime: RuntimeConfiguration) => string | undefined; sessionsDirectory?: string; timeout_ms?: number },
    private readonly routePeer?: (text: string, thread: string, id: string, replyOnly?: boolean) => Promise<boolean>) {}
  async run(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal,
    configuration?: ReasoningConfiguration, session?: NativeSession, observe?: Parameters<Reasoner['run']>[6]): Promise<ReasoningResult> {
    checkCommandScope(configuration, session)
    const proof = { tools: 0 }
    const result = await formattedRun(schema, signal, runtimeTimeout(session, this.options.timeout_ms, session ? 30 * 60000 : 90000), configuration, session,
      abort => this.runRaw(role, input, schema, abort, configuration, session, observe, proof),
      (report, abort, config) => this.runRaw(role, report, schema, abort, config))
    if (unverifiedWorkerReady(session, schema, result.output, proof.tools > 0)) throw new Error('DSH 未成功执行工具，不能将文字回复视为执行成功')
    return result
  }
  private async runRaw(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal,
    configuration?: ReasoningConfiguration, session?: NativeSession, observe?: Parameters<Reasoner['run']>[6], proof?: { tools: number }): Promise<ReasoningResult> {
    const runtime = configuration?.runtime, agent = configuration?.agent, model = agent?.model || runtime?.model
    rejectImages(configuration?.attachments, 'DSH')
    input = attachmentText(input, configuration?.attachments)
    if (!runtime || !model) throw new Error('DSH 请先为 Agent 或该接入设置默认模型，未猜测其他模型。')
    checkHost(runtime); signal.throwIfAborted()
    const combined = AbortSignal.any([signal, AbortSignal.timeout(runtimeTimeout(session, this.options.timeout_ms, session ? 30 * 60_000 : 90000))])
    const key = this.options.apiKey(runtime)
    const safe = (value: unknown): any => redactValue(value, { secrets: [key], maxLength: Infinity, maxArrayItems: Infinity, preserveLayout: configuration?.output_mode === 'text' })
    const progress = createProgressBroadcast(update => reportProgress(configuration, update), { secrets: [key] })
    const ask = !configuration?.auxiliary_instruction && !session?.formal_worker && !session?.peer_answer ? configuration?.ask_user : undefined
    const tools = session ? await HarnessTools.create(session, combined, safe, 'dsh', ask) : undefined, ctx = tools?.ctx ?? new Context()
    let handle: AgentHandle | undefined
    const guidance = new GuidanceInbox(), guided = new Map<string, { input: GuidanceInput; inserted(): void }>()
    let failure: unknown, steps = 0, bytes = 0
    const missingReport = new Error('DSH 已输出中间消息，但原任务缺少最终结果，未自动重试。')
    const stop = () => handle?.agent.cancel({ kind: 'user' })
    combined.addEventListener('abort', stop, { once: true })
    try {
      if (!session) await mountDsh(ctx, [['dsh-session', {}], ['dsh-session-projection', {}],
        ['dsh-system-prompt', { includeHarnessIdentity: false, includeRuntimeContext: false }], ['dsh-tools', { mode: 'native' }]])
      if (!session && ask) await mountDshQuestions(ctx, combined, ask)
      await provider(ctx, runtime, key, configuration?.proxy)
      const entries: [string, object][] = [['dsh-agent', {}], ['dsh-agent-loop', { agents: [], maxParallelToolCalls: 1 }]]
      entries.push(['dsh-compaction-basic', {}], ['dsh-compaction-tool-result-pruner', { thresholdChars: 8192 }])
      if (session || configuration?.text_session) entries.push(['dsh-session-persistence-jsonl', { root: resolve(this.options.sessionsDirectory ?? '.local-cluster/dsh-sessions'), compression: 'none' }])
      await mountDsh(ctx, entries)
      const plainText = configuration?.output_mode === 'text'
      const question = ask && ctx.tools.schemas().find(tool => tool.name === DSH_QUESTION)
      ctx.systemPrompt.section({ name: 'workbench:instructions', order: 0, interpolate: false, text: !session && configuration?.auxiliary_instruction
        ? configuration.auxiliary_instruction + '\n只输出符合以下结构的 JSON。\n' + JSON.stringify(schema) : [agentInstructions(role, configuration),
        session ? executionInstructions(session, configuration) : plainText ? HOST_ONLY_TEXT_INSTRUCTIONS : HOST_ACTION_TEXT_INSTRUCTIONS,
        question ? `需要用户选择时可用 ${question.name}，答复只用于澄清，不能替代授权。` : '',
        session?.no_subagents && configuration?.output_mode !== 'text' ? SINGLE_AGENT_INSTRUCTIONS : '', configuration?.context_protocol,
        plainText ? '' : `身份 ${role}；${session ? '最终结束本轮时' : '最终'}仅输出符合以下 JSON Schema 的纯 JSON：${JSON.stringify(schema)}`].filter(Boolean).join('\n\n') })
      ctx.on('agent/error', ({ error }) => { failure = error })
      let prompting = false, activeThread = '', pendingGuidanceReplies = 0
      // Only the active attempt is tracked; committed reasoning blocks fill in blocks without deltas.
      const streamedReasoning = new Set<number>()
      ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        if (!prompting || agent.id !== activeThread) return
        if (frame.type === 'chunk' && (frame.chunk.type === 'text-delta' || frame.chunk.type === 'reasoning-delta')
          && frame.chunk.text.trim()) session?.activity?.('progress')
        if (frame.type === 'start') streamedReasoning.clear()
        if (frame.type === 'chunk' && frame.chunk.type === 'reasoning-delta') {
          streamedReasoning.add(frame.chunk.index)
          progress.push({ kind: 'thinking', text: frame.chunk.text, thread_id: agent.id, message_id: frame.attemptId })
        }
        if (frame.type === 'end') { progress.flush(); streamedReasoning.clear() }
      })
      const visibleBySequence = new Map<number, string>()
      const routePeer = this.routePeer ?? configuration?.on_peer_text
      const directed = new Map<number, boolean>()
      const nativeText = (body: string) => !session?.peer_answer && !configuration?.visible_output &&
        !configuration?.auxiliary_instruction && configuration?.prompt_purpose !== 'format_correction' &&
        nativeMessageText(body, plainText) && !/^\s*"/.test(body)
      const publish = (body: string, seq: number) => {
        // Only a stand-alone message at the peer boundary below may address a member.
        if (reportAssistantText({ ...configuration!, on_peer_text: undefined }, pendingGuidanceReplies > 0,
          body, activeThread, String(seq)) === 'native_message') pendingGuidanceReplies--
      }
      let pendingText: number | undefined
      let steered = 0
      ctx.on('session/event', (_session, event) => {
        if (!prompting || _session.id !== activeThread) return
        if (event.type === 'assistant/message') {
          if (visibleBySequence.has(event.seq)) return
          event.data.message.content.forEach((block, index) => {
            if (block.type === 'reasoning' && !streamedReasoning.has(index)) progress.push({ kind: 'thinking', text: block.text,
              state: 'completed', thread_id: _session.id, message_id: String(event.seq) })
          })
          progress.flush()
          const blocks = event.data.message.content.filter(block => block.type === 'text')
          const text = blocks.map(block => block.text).join('\n')
          const body = visibleText(String(safe(text)), configuration, { thread_id: _session.id, message_id: String(event.seq) })
          const mixed = event.data.message.content.some(block => block.type === 'tool-call')
          const plain = nativeText(body)
          session?.activity?.(mixed || plain ? 'progress' : 'report')
          // A committed assistant/message is the boundary, even when steering keeps
          // the agent busy through another no-tool step before whenIdle() resolves.
          visibleBySequence.set(event.seq, body)
          if (!mixed && plain && routePeer && blocks.length === 1 && /^@[^@\r\n]+$/u.test(body.trim())
            && (!pendingGuidanceReplies || !/[?？]$/.test(body.trimEnd())))
            directed.set(event.seq, pendingGuidanceReplies > 0)
          else if (plainText) {
            // Only the last no-tool message is the final text. Earlier messages retain their sequence IDs.
            if (pendingText !== undefined) publish(visibleBySequence.get(pendingText)!, pendingText)
            pendingText = !mixed && plain ? event.seq : undefined
            if (mixed && plain) publish(body, event.seq)
          } else if (plain) publish(body, event.seq)
        }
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
        session?.activity?.('progress')
        session?.event('native.tool', safe({ call_id: exec.callId, name: exec.name, status: 'started',
          ...session.investigation_tools || isHostTool(session, exec.name) ? {} : { arguments: exec.arguments } }), handle?.agent.id)
        return next()
      })
      ctx.on('tools/result', (exec, result) => {
        session?.activity?.('progress')
        const value = (result as any).value
        const success = !(isHostTool(session, exec.name) && value && failedReceipt(value)) && !combined.aborted && !result.isError && !value?.timedOut && !value?.aborted && (value?.exitCode === undefined || value.exitCode === 0)
        const size = JSON.stringify(result).length
        const nativeRead = dshReads.has(exec.name) || exec.name === 'pwsh' && dshCommandAvailable(session)
        if (!success || !nativeRead) bytes += size
        if (Math.max(size, bytes) > 2 * 1024 * 1024) { failure = new Error('DSH 工具结果超过限制'); stop() }
        if (proof && !isHostTool(session, exec.name) && exec.name !== DSH_QUESTION && success) proof.tools++
        // Successful native reads are governed by DSH's own windows and
        // compaction. Failed/no-tool steps still consume the loop guard.
        if (success && nativeRead) steps = Math.max(0, steps - 1)
        session?.event('native.tool', safe({ call_id: exec.callId, name: exec.name,
          status: combined.aborted ? 'cancelled' : !success ? 'failed' : 'completed',
          ...session.investigation_tools || isHostTool(session, exec.name) ? exec.name === 'read' && success && value?.lines?.length ? {
            first_line: value.lines[0].number, last_line: value.lines.at(-1).number,
            line_truncated: value.lines.some((line: { text: string }) => /\.\.\. \(line truncated to \d+ chars\)$/.test(line.text)),
          } : {} : { result: JSON.stringify(safe(result)).slice(0, 48000) } }), handle?.agent.id)
      })
      const maxTokens = !session && configuration?.auxiliary_instruction ? configuration.auxiliary_output_tokens ?? 16384 : 16384
      const options = { agentOptions: { provider: PROVIDER, model, maxTokens,
        ...agent?.reasoning_effort ? { reasoningEffort: ReasoningEffortId(agent.reasoning_effort) } : {} }, signal: combined }
      const resumed = session?.resumed_thread ?? configuration?.text_session?.id
      // The answer reuses the producer transcript but never its actual tools.
      // Only the host can attest to the header of the original worker thread.
      const peer = session?.peer_answer && session.formal_worker
      if (peer && (!resumed || !session.read_only || !session.no_subagents || session.network_access ||
          session.resourcePaths?.length || ctx.tools.schemas().length))
        throw new Error('DSH 答疑缺少原始线程或存在未关闭的工具。')
      const agentPreset = peer ? session.dsh_preset : dshReadPreset(session, ctx)
      handle = resumed ? await ctx.agents.resume({ ...options, resumeSessionId: resumed as SessionId })
        : await ctx.agents.create({ ...options, sessionId: `workbench-${randomUUID()}` as SessionId,
          meta: { cwd: session?.directory ?? resolve('.local-cluster/planning'), ...agentPreset ? { agentPreset } : {} } })
      combined.throwIfAborted()
      const native = handle.agent
      if (resumed && (native.id !== resumed || native.session.header.agentPreset !== agentPreset ||
        session && native.session.header.cwd !== session.directory)) throw new Error('DSH 未恢复匹配的原生会话和工具配置。')
      session?.event('session.started', { thread_id: native.id,
        ...session.formal_worker && !peer && agentPreset ? { dsh_preset: agentPreset } : {} })
      if (!session) configuration?.text_session?.started?.(native.id)
      const beforeSequence = native.session.snapshotEvents().at(-1)?.seq ?? 0
      activeThread = native.id; prompting = true
      session?.activity?.('running')
      native.followup({ id: MessageId(randomUUID()), role: 'user', content: [{ type: 'text', text: input }], source: { kind: 'dsh-superagent', form: 'relay' } })
      ctx.on('agent/inbox/inserted', ({ agent, message }) => {
        if (agent.id === native.id) guided.get(message.id)?.inserted()
      })
      ctx.on('agent/inbox/claimed', ({ agent, message }) => {
        if (agent.id !== native.id) return
        const item = guided.get(message.id)?.input
        if (item) {
          if (!item.peer_question) pendingGuidanceReplies++
          item.confirm(guidanceAccepted); guided.delete(message.id)
        }
      })
      ctx.on('agent/inbox/discarded', ({ agent, message }) => {
        if (agent.id !== native.id) return
        guided.get(message.id)?.input.confirm({ state: 'rejected', code: 'input_discarded', message: '原运行时取消了尚未读取的补充消息。' }); guided.delete(message.id)
      })
      observe?.({ thread_id: native.id, turn_id: `${native.id}:loop`, delivery: 'next_step', steer: async (text, attachments, context) => {
        if (combined.aborted) return { state: 'rejected', code: 'turn_ended', message: '原调用已取消。' }
        rejectImages(attachments, 'DSH')
        const delivery = guidance.enqueue(text, attachments, context)
        if (delivery.state !== 'queued') return delivery
        const item = guidance.take()[0]!, id = MessageId(randomUUID())
        steered++
        const inserted = Promise.withResolvers<SteeringDelivery>()
        guided.set(id, { input: item, inserted: () => inserted.resolve({ ...delivery,
          code: 'dsh_inbox_inserted', message: '引导已进入原 DSH 收件箱，等待 Agent 领取。' }) })
        native.steer({ id, role: 'user', content: [{ type: 'text', text: attachmentText(text, attachments) }], source: { kind: 'dsh-superagent', form: 'relay' } })
        // Only the Agent's inbox event proves insertion. If that event is missing, a claim or
        // discard (or closing the inbox) still settles the request without a second steer.
        return Promise.race([inserted.promise, delivery.confirmation!])
      } })
      // A stand-alone member message ends one model step. Keep the same agent and
      // inbox open while the host routes it. Never process a tool batch as a question.
      for (let round = 0; ; round++) {
        await native.whenIdle()
        combined.throwIfAborted()
        if (failure) throw failure
        const last = native.session.snapshotEvents().filter(event => event.type === 'assistant/message' && event.seq > beforeSequence).at(-1)
        if (last?.type !== 'assistant/message') throw new Error('DSH 没有返回完整回复')
        const text = last.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
        const output = safe(visibleBySequence.get(last.seq) ?? visibleText(String(safe(text)), configuration, { thread_id: native.id, message_id: String(last.seq) }))
        const prior = steered
        const replyOnly = directed.get(last.seq)
        if (directed.delete(last.seq) && routePeer && await (replyOnly
          ? routePeer(output, native.id, String(last.seq), true)
          : routePeer(output, native.id, String(last.seq)))) {
          if (round >= 31) throw new Error('DSH 成员问答回合已达上限。')
          await configuration?.wait_for_peer?.()
          combined.throwIfAborted()
          if (prior === steered) native.followup({ id: MessageId(randomUUID()), role: 'user',
            content: [{ type: 'text', text: '请继续本工作项，最终单独提交工作报告。' }], source: { kind: 'dsh-superagent', form: 'relay' } })
          continue
        }
        // A chat message cannot seed a repair that fabricates a work report.
        if (!plainText && nativeText(output)) {
          if (replyOnly !== undefined) publish(output, last.seq)
          throw missingReport
        }
        // step/start identifies a loop step. The completed peer reply is the final assistant message.
        if (session?.peer_answer) session.event('session.turn', { turn_id: `${native.id}:${last.seq}` }, native.id)
        return { output, thread_id: native.id, turn_id: `${native.id}:${last.seq}` }
      }
    } catch (error) {
      if (error === missingReport) throw error
      throw new Error(combined.aborted ? 'DSH 调用已取消或超时；请核对真实执行记录，没有自动重放。' : 'DSH 调用未确认成功，请检查宿主、凭据、模型、工具记录与文件；没有自动重放。')
    } finally {
      progress.close()
      observe?.(undefined); guidance.close(); guided.clear()
      combined.removeEventListener('abort', stop)
      if (handle) { await stopBackground(ctx, handle.agent.id, 'Workbench session ended'); await handle.dispose() }
      if (tools) await tools.close(); else await ctx.fiber.dispose()
    }
  }
}

type DshTurn = Pick<LiveTurn, 'thread_id' | 'turn_id' | 'delivery'>
/** One worker request. IPC write, Agent inbox insertion and actual consumption are distinct events. */
function dshReceipt(turn: DshTurn, peer: boolean) {
  const initial = Promise.withResolvers<SteeringDelivery>()
  const claim = Promise.withResolvers<SteeringAck>()
  const late = Promise.withResolvers<SteeringAck | undefined>()
  let stage: 'sending' | 'sent' | 'inserted' | 'closed' = 'sending'
  let uncertain = false
  function unknown(ack: SteeringAck) {
    if (uncertain || stage === 'closed') return
    uncertain = true
    clearTimeout(timer)
    initial.resolve({ ...ack, late_confirmation: late.promise })
    claim.resolve(ack)
  }
  const timer = setTimeout(() => unknown({ state: 'unknown', code: 'receipt_lost', timed_out_at: new Date().toISOString(),
    message: stage === 'inserted' ? '引导已进入 DSH 收件箱，尚未确认领取。'
      : stage === 'sent' ? '已发往 DSH 宿主，尚未确认进入收件箱。' : 'DSH 引导接收结果未知，未自动重发。' }), 8000)
  return {
    turn, delivery: initial.promise, unknown,
    sent(error: unknown) {
      if (stage !== 'sending') return
      if (error) unknown({ state: 'unknown', code: 'receipt_lost', message: 'DSH 引导未确认送达。' })
      else stage = 'sent'
    },
    inserted(value: SteeringDelivery) {
      if (stage === 'closed' || stage === 'inserted') return
      stage = 'inserted'
      if (peer) clearTimeout(timer) // Member questions have their own claim deadline.
      initial.resolve({ ...value, confirmation: claim.promise, late_confirmation: late.promise })
    },
    finish(ack: SteeringAck) {
      stage = 'closed'
      clearTimeout(timer)
      initial.resolve(ack)
      claim.resolve(ack)
      late.resolve(uncertain && ack.state !== 'unknown' ? ack : undefined)
    },
  }
}

/** A dedicated owned host keeps DSH's process-global proxy transport and credential scope off the workbench. */
export class DshReasoner implements Reasoner {
  readonly supportsSteering = true
  get capabilities() { return { steer: 'next_step', intermediate: 'native', attribution: 'unknown', streaming: false, investigation: investigationCapability(this.run), text: !!investigationCapability(this.run), host_tools: !!investigationCapability(this.run) } as const }
  constructor(private readonly options: ConstructorParameters<typeof DshInProcess>[0]) {}
  async run(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal,
    configuration?: ReasoningConfiguration, session?: NativeSession, observe?: Parameters<Reasoner['run']>[6]): Promise<ReasoningResult> {
    signal.throwIfAborted()
    if (!configuration) throw new Error('DSH 缺少接入配置')
    checkCommandScope(configuration, session)
    rejectImages(configuration.attachments, 'DSH')
    checkHost(configuration.runtime)
    const source = import.meta.url.endsWith('.ts')
    const key = this.options.apiKey(configuration.runtime)
    const ask = !configuration.auxiliary_instruction && !session?.formal_worker && !session?.peer_answer ? configuration.ask_user : undefined
    const runId = randomUUID()
    const lease = await useNativeRuntime(configuration, 'dsh', [this.options.sessionsDirectory, key, 'native-files-v1',
      !!session?.dsh_files, session?.investigation_tools?.identity, session?.host_tools?.identity, session?.environment,
      session?.direct_workspace ? 'direct' : session?.isolated_workspace, session?.resourceBoundary, session?.resourcePaths, session?.permission_mode, session?.file_permission_mode,
      session?.read_only, session?.network_access],
      signal, session?.resumed_thread ?? configuration.text_session?.id, () => {
      const child = fork(fileURLToPath(new URL(source ? './dsh-worker.ts' : './dsh-worker.js', import.meta.url)), [], {
        execArgv: source ? ['--experimental-transform-types'] : [], ...{ windowsHide: true }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: Object.fromEntries(Object.entries(runtimeEnvironment(configuration.proxy)).filter(([name, value]) => value !== undefined && !/key|password|secret|token|^DSH_/i.test(name))),
      })
      child.stdout?.resume(); child.stderr?.resume()
      child.on('error', () => {}) // Keep IPC errors handled even between turns.
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
      return { child, healthy: () => child.connected && !child.killed && child.exitCode === null,
        onIdle(retire: () => void) {
          child.on('disconnect', retire).on('error', retire)
          return () => { child.off('disconnect', retire).off('error', retire) }
        },
        close: async () => {
          let timer: NodeJS.Timeout | undefined
          try {
            await Promise.race([stopOwnedProcess(child).then(() => closed), new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new NativeExitUnconfirmed(undefined, 'DSH 子进程退出未确认。')), 5000)
            })])
          } finally { clearTimeout(timer) }
        } }
    })
    const { child } = lease.resource
    let ended = false, retain = false, completedTool = false, thread: string | undefined
    let receive!: (message: any) => void, onError!: () => void, onClose!: () => void, onDisconnect!: () => void
    let result: ReasoningResult | undefined, failure: Error | undefined, kill: ReturnType<typeof setTimeout> | undefined
    const command = dshCommandAvailable(session) ? session?.investigation_tools?.command : undefined
    const resources = dshResourceBridge(session, child.pid, () => !ended && !failure && child.connected && !signal.aborted)
    const files = dshFileLeases(session?.purpose ? session.investigation_tools?.dsh : session?.dsh_files, () => {
      if (ended || failure || !child.connected || !session) throw new Error('DSH 文件请求已失效。')
      signal.throwIfAborted()
      session.assertWork?.()
    }, command)
    const steering = new Map<string, ReturnType<typeof dshReceipt>>()
    let activeTurn: DshTurn | undefined, unconfirmedAtClose = false
    const closeSteering = () => {
      activeTurn = undefined
      if (steering.size) unconfirmedAtClose = true
      for (const pending of steering.values()) pending.finish({ state: 'unknown', code: 'host_ended', message: '原 DSH 调用已结束，未自动重发补充输入。' })
      steering.clear()
    }
    const publish = (turn?: DshTurn) => {
      // Stop admitting input immediately. A claim already in flight can still arrive before
      // the worker result. Retire outstanding receipts on a replacement turn or on shutdown.
      if (!turn) { activeTurn = undefined; observe?.(undefined); return }
      if (!turn.thread_id || !turn.turn_id || activeTurn?.thread_id === turn.thread_id && activeTurn.turn_id === turn.turn_id) return
      closeSteering()
      activeTurn = turn
      observe?.({ ...turn, steer: async (text, attachments, context) => {
        if (activeTurn !== turn || ended || failure || signal.aborted || !child.connected)
          return { state: 'rejected', code: 'turn_ended', message: '原 DSH 调用已结束。' }
        rejectImages(attachments, 'DSH')
        context?.peer_check?.()
        const id = randomUUID(), pending = dshReceipt(turn, !!context?.peer_question)
        steering.set(id, pending)
        try { child.send({ type: 'steer', runId, id, turn, text, attachments, peer_question: context?.peer_question }, pending.sent) }
        catch (error) { pending.sent(error) }
        return pending.delivery
      } })
    }
    const stop = () => {
      failure ??= new Error('DSH 调用已取消或超时；请核对真实记录，没有自动重放。')
      if (child.connected) child.send({ type: 'cancel', runId }, () => {})
      kill ??= setTimeout(() => { void stopOwnedProcess(child) }, 8000)
    }
    signal.addEventListener('abort', stop, { once: true })
    const timer = setTimeout(stop, runtimeTimeout(session, this.options.timeout_ms, session ? 30 * 60_000 : 90000))
    try {
      const completed = new Promise<ReasoningResult>((yes, no) => {
        receive = (message: any) => {
          if (ended || message.runId !== runId &&
            (lease.managed || session?.resource || session?.host_tools || ['turn', 'steer-result', 'steer-confirmation', 'result', 'error'].includes(message.type))) return
          try {
            if (message.type === 'event') {
              if (message.event === 'session.started') {
                if (thread && thread !== message.data.thread_id) { stop(); return }
                lease.confirm(message.data.thread_id)
                thread = message.data.thread_id
              }
              session?.event(message.event, message.data, message.thread_id)
            }
            else if (message.type === 'activity' && message.runId === runId && ['running', 'progress', 'report'].includes(message.kind))
              session?.activity?.(message.kind)
            else if (message.type === 'request' && message.method === 'agents/wait-peer' && message.runId === runId) {
              // Only the owner of this live turn can confirm an addressed message.
              // An unmatched @mention remains a user-visible reply in the worker.
              const turn = activeTurn, candidate = message.params
              const matched = !!turn && !failure && !signal.aborted && candidate?.thread === turn.thread_id &&
                typeof candidate.id === 'string' && typeof candidate.text === 'string' && candidate.text.length <= 3000 &&
                !!configuration.on_peer_text?.(candidate.text, candidate.thread, candidate.id, candidate.replyOnly === true)
              const complete = () => {
                if (!ended && child.connected) child.send({ type: 'request-response', runId, id: message.id,
                  value: matched, error: !turn || turn !== activeTurn || signal.aborted || !!failure }, () => {})
              }
              if (matched) void Promise.resolve(configuration.wait_for_peer?.()).then(complete, stop)
              else complete()
            }
            else if (message.type === 'request' && (session || ask)) {
              const investigate = message.method === 'agents/investigate'
              const bundle = session?.investigation_tools
              const action = message.method === resourceRequest
                ? message.runId === runId ? resources(message.params) : Promise.reject(new Error('DSH 资源请求已失效。'))
                : message.method === dshFileRequest
                ? message.runId === runId && session ? files.request(message.params) : Promise.reject(new Error('DSH 文件请求已失效。'))
                : ask && message.method === 'item/tool/requestUserInput'
                ? message.runId === runId && !signal.aborted && !failure ? ask(UserQuestionsSchema.parse(message.params?.questions))
                  : Promise.reject(new Error('本轮提问已失效。'))
                : message.method === 'agents/host'
                  ? session && message.runId === runId && thread && message.params?.thread === thread && !signal.aborted && !failure
                    ? callHost(session, message.params.name, message.params.args, message.params.callId, thread)
                    : Promise.reject(new Error('DSH 宿主工具不属于当前会话。'))
                : investigate
                  ? bundle && message.runId === runId && !signal.aborted && !failure && dshHostTools.has(message.params?.name) &&
                    (message.params.name !== 'planning_web_search' || session?.network_access) &&
                    bundle.definitions.some(tool => tool.name === message.params?.name)
                  ? bundle.execute(message.params.name, message.params.args, message.params.owner) : Promise.reject(new Error('调查工具未获准。'))
                : session ? session.request(message.method, message.params) : Promise.reject(new Error('未授权的原生请求。'))
              void action.then(value => {
                if (!ended && child.connected) child.send({ type: 'request-response', runId, id: message.id, value }, () => {})
              }, () => { if (!ended && child.connected) child.send({ type: 'request-response', runId, id: message.id, error: true }, () => {}) })
            }
            else if (message.type === 'usage') configuration.on_token_usage?.(message.usage)
            else if (message.type === 'progress') reportProgress(configuration, message.update)
            else if (message.type === 'visible-message') configuration.visible_output?.emit(message.action, message.source)
            else if (message.type === 'text-session') {
              lease.confirm(message.id)
              configuration.text_session?.started(message.id)
            }
            else if (message.type === 'turn') publish(message.turn)
            else if (message.type === 'steer-result' || message.type === 'steer-confirmation') {
              const pending = steering.get(message.id), ack = message.result
              if (!pending || activeTurn && activeTurn !== pending.turn ||
                  message.turn?.thread_id !== pending.turn.thread_id || message.turn?.turn_id !== pending.turn.turn_id ||
                  typeof ack?.code !== 'string' || typeof ack.message !== 'string') return
              if (message.type === 'steer-result' && ack.state === 'queued') pending.inserted(ack)
              else if (ack.state === 'unknown') pending.unknown(ack)
              else if (ack.state === 'rejected' || message.type === 'steer-confirmation' && ack.state === 'delivered') {
                pending.finish(ack)
                steering.delete(message.id)
              }
            }
            else if (message.type === 'result') {
              activeTurn = undefined
              result = message.result
              completedTool = message.runId === runId && message.completedTool === true
              if (lease.managed) onClose()
            }
            else if (message.type === 'error') failure ??= new Error('DSH 官方宿主调用失败；请核对模型、凭据、会话与实际工具记录，没有自动重放。')
          } catch { failure = new Error('DSH 事件无法保存，调用已停止；没有自动重放。'); stop() }
          if (failure && message.type === 'error') no(failure)
        }
        onError = () => no(new Error('DSH 项目内宿主无法启动。'))
        onClose = () => failure || !result ? no(failure ?? new Error('DSH 宿主中断，结果未知；没有自动重放。')) : yes(result)
        // An interrupted IPC transport can leave a worker alive with no
        // possible recipient. Start the owned lease cleanup immediately.
        onDisconnect = () => { if (!result) no(new Error('DSH 宿主连接已断开，结果未知；没有自动重放。')) }
        child.on('message', receive).once('error', onError).once('close', onClose).once('disconnect', onDisconnect)
      })
      if (signal.aborted) { stop(); onClose() }
      else if (!child.connected) onClose()
      else child.send({ type: 'run', runId, keep: lease.managed, role, input, schema, hostEnvelope: isHostEnvelope(schema),
        askUser: !!ask, peerText: !!configuration.on_peer_text, configuration: { ...configuration, ask_user: undefined, on_peer_text: undefined, wait_for_peer: undefined, on_token_usage: undefined, on_tool_receipt: undefined, on_runtime_text: undefined, on_progress: undefined, on_thought_boundary: undefined,
        visible_output: configuration.visible_output ? { input_id: configuration.visible_output.input_id } : undefined,
        text_session: configuration.text_session ? { id: configuration.text_session.id, key: configuration.text_session.key } : undefined },
        key, sessionsDirectory: this.options.sessionsDirectory, timeout_ms: this.options.timeout_ms, timedWorker: !!session?.activity,
        ...session ? { session: { peer_answer: session.peer_answer, directory: session.directory, read_only: session.read_only, network_access: session.network_access, permission_mode: session.permission_mode, resumed_thread: session.resumed_thread, environment: session.environment, no_subagents: session.no_subagents, formal_worker: session.formal_worker, purpose: session.purpose, read_paths: session.read_paths, scope_id: session.scope_id, worker_tools: session.worker_tools,
          dsh_files: !!session.dsh_files, file_permission_mode: session.file_permission_mode, dsh_preset: session.dsh_preset,
          resource: !!session.resource, resourceBoundary: session.resourceBoundary,
          isolated_workspace: session.isolated_workspace, direct_workspace: session.direct_workspace, resourcePaths: session.resourcePaths,
          readonly_commands: command ? true : undefined,
          host_tools: session.host_tools && { identity: session.host_tools.identity, definitions: hostDefinitions(session) },
          investigation_tools: session.investigation_tools && { identity: session.investigation_tools.identity, dsh: !!session.investigation_tools.dsh,
            command: !!command,
            dsh_tools: session.investigation_tools.dsh_tools,
            definitions: session.investigation_tools.definitions.filter(tool => dshHostTools.has(tool.name) && (tool.name !== 'planning_web_search' || session.network_access)) } } } : {},
      }, error => { if (error && !ended) { failure = new Error('DSH 启动请求未确认送达，没有自动重发。'); stop() } })
      const answer = await completed
      if (!failure && !signal.aborted && completedTool) recordWorkerTool(session, true)
      retain = !failure && !signal.aborted && !steering.size && !unconfirmedAtClose
      return answer
    } finally {
      ended = true
      child.off('message', receive).off('error', onError).off('close', onClose).off('disconnect', onDisconnect)
      await files.close()
      closeSteering()
      clearTimeout(timer); clearTimeout(kill); signal.removeEventListener('abort', stop)
      try { observe?.(undefined) } finally { await lease.release(retain ? result?.thread_id : undefined) }
    }
  }
}
markInvestigation(DshInProcess.prototype.run)
markInvestigation(DshReasoner.prototype.run)
