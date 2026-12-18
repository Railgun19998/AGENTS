/** Guarded Google agy reasoning; user-facing multimodal turns reuse the native ACP adapter. */
import { invalidateAgyHooksCache, verifyAgyHooks } from './agy-preflight.ts'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { AgentRole } from '../../cluster/model.ts'
import type { ReasoningConfiguration } from '../../cluster/configuration-model.ts'
import { type Reasoner, type ReasoningResult } from './codex-reasoner.ts'
import { agentInstructions, HOST_ACTION_TEXT_INSTRUCTIONS } from './agent-instructions.ts'
import { runtimeEnvironment } from '../../cluster/network.ts'
import { runtimeEntry } from '../../cluster/runtime-entry.ts'
import { executionInstructions, nativePrompt, nativeRuleIdentity, stopOwnedProcess } from './native-session.ts'
import { SINGLE_AGENT_INSTRUCTIONS } from './single-agent.ts'
import { acquireAgyRules } from './agy-rule-cache.ts'
import { attachmentImages, attachmentText, rejectImages } from '../../cluster/attachments.ts'
import { agyNative } from './agy-native.ts'
import { cliTokenReporter } from '../../cluster/token-usage.ts'
import { GuidanceInbox, guidanceAccepted, type GuidanceInput } from './guidance-inbox.ts'
import { formattedRun } from './output-format.ts'
import { spawnEnvironment } from './environment-process.ts'
import type { ProjectEnvironment } from '../../cluster/model.ts'

/** Verifies strict mode and a native hook that permits only internal result finalization. */
export class AgyReasoner implements Reasoner {
  readonly capabilities = { steer: 'next_turn', intermediate: 'native', attribution: 'unknown', streaming: false } as const
  readonly supportsSteering = true
  constructor(private readonly options: { directory?: string; binary?: string; prefix?: string[]; timeout_ms?: number; startup_timeout_ms?: number; idle_timeout_ms?: number; environment?: ProjectEnvironment } = {}) {}
  async run(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal, configuration?: ReasoningConfiguration,
    _session?: import('./native-session.ts').NativeSession, observe?: Parameters<Reasoner['run']>[6]): Promise<ReasoningResult> {
    if (signal.aborted) throw new Error('总控请求已取消。')
    if (_session) return formattedRun(schema, signal, this.options.timeout_ms ?? 15 * 60000, configuration, _session,
      abort => agyNative(attachmentText(input, configuration?.attachments), schema, abort, configuration, _session,
        { ...this.options, instructions: [executionInstructions(_session), `本次身份：${role}`, agentInstructions(role, configuration),
          _session.no_subagents ? SINGLE_AGENT_INSTRUCTIONS : '', configuration?.context_protocol].filter(Boolean).join('\n\n') }, observe),
      (report, abort, config) => this.runRaw(role, report, schema, abort, config, _session))
    return formattedRun(schema, signal, this.options.timeout_ms ?? 15 * 60000, configuration, undefined,
      abort => this.runRaw(role, input, schema, abort, configuration, undefined, observe),
      (report, abort, config) => this.runRaw(role, report, schema, abort, config))
  }
  /** Single tool-free submission, also used by the native adapter's bounded report repair. */
  async runRaw(role: AgentRole, input: string, schema: Record<string, unknown>, signal: AbortSignal, configuration?: ReasoningConfiguration,
    _session?: import('./native-session.ts').NativeSession, observe?: Parameters<Reasoner['run']>[6]): Promise<ReasoningResult> {
    if (signal.aborted) throw new Error('总控请求已取消。')
    const environment = _session?.environment ?? this.options.environment
    if (environment?.kind === 'docker') throw new Error('AGY 尚未提供容器内的受限文本纠正入口；未改用宿主身份或重跑业务工具。')
    const reportUsage = cliTokenReporter(configuration, 'agy')
    // stream-json only accepts text. User-facing turns also need images supplied later by guidance.
    const multimodal = !!attachmentImages(configuration?.attachments).length
      || ['chat', 'plan', 'task_message', 'diagnostic', 'preflight_failure', 'result'].includes(configuration?.prompt_purpose ?? '')
    input = attachmentText(input, configuration?.attachments)
    const base = resolve(this.options.directory ?? '.local-cluster/planning')
    mkdirSync(base, { recursive: true })
    const directory = configuration?.text_session ? resolve(base, 'agy-' + configuration.text_session.key) : mkdtempSync(resolve(base, 'agy-'))
    mkdirSync(directory, { recursive: true })
    const ruleFiles: Record<string, string> = {}
    const agent = configuration?.agent
    const instructions = agentInstructions(role, configuration)
    const delivery = nativePrompt(configuration, configuration?.text_session?.id,
      [HOST_ACTION_TEXT_INSTRUCTIONS, role, instructions, configuration?.context_protocol, multimodal].join('\n'), schema,
      { purpose: configuration?.prompt_purpose, mode: configuration?.mode })
    ruleFiles['.agents/agents/cluster-text.md'] = `---\nname: cluster-text\ndescription: Guarded cluster reasoning\nmainAgent: true\nsubagent: false\ntools: [finish]\ninheritMcp: false\nmcpServers: []\nskills: []\nplugins: []\ncommandExecutionPolicy: off\n---\n本次身份为 ${role}。仅输出指定 JSON。${HOST_ACTION_TEXT_INSTRUCTIONS}\n${instructions}\n${configuration?.mode === 'agent' && configuration?.prompt_purpose !== 'chat' ? '本次使用普通 Agent 模式，直接回复用户，不生成正式计划或要求阶段确认。' : ''}\n${configuration?.context_protocol ?? ''}\n${multimodal ? '本轮资料通过消息原文和原图直接输入。阅读图像不需要文件或工具；禁止任何工具调用，直接返回符合 JSON Schema 的对象。' : '结构化结果提交：仅允许原生内部 finish 提交答案。提交参数必须是下方 JSON Schema 要求的对象；对象和数组字段必须保留原类型，不得 JSON.stringify 成字符串。尤其 response 字段要求对象时，直接提交该对象。如果 finish 报参数类型错误，根据原生错误在本轮内修正后重新提交，不能改用其他工具。'}\nJSON Schema：\n${JSON.stringify(schema)}\n`
    // Empty tool lists inherit defaults in the real CLI; its init inventory is not an effective permission list.
    // ACP denies every tool; stream-json permits only its internal result finalization.
    const hookSource = `let input = ''
process.stdin.on('data', value => input += value)
process.stdin.on('end', () => {
  let decision = 'deny'
  try { if (${!multimodal} && JSON.parse(input).toolCall?.name === 'finish') decision = 'allow' } catch {}
  process.stdout.write(JSON.stringify({ decision, reason: 'AGENTS text sessions permit only internal result finalization.' }) + '\\n')
})
`
    // The inline command resolves no business-directory script and is identical in every immutable version.
    const hookCommand = `"${process.execPath}" -e "eval(Buffer.from('${Buffer.from(hookSource).toString('base64')}','base64').toString())"`
    ruleFiles['.agents/deny-tools.cjs'] = hookSource
    ruleFiles['.agents/hooks.json'] = JSON.stringify({ 'cluster-text-guard': {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: hookCommand, timeout: 5 }] }],
    } })
    ruleFiles['output-schema.json'] = JSON.stringify(schema)
    const pinned = await acquireAgyRules(base, nativeRuleIdentity(configuration), ruleFiles, signal)
    try {
    const schemaPath = resolve(pinned.directory, 'output-schema.json')
    const model = agent?.model || configuration?.runtime.model
    const binary = runtimeEntry('antigravity_cli', configuration?.runtime.path || this.options.binary).path || (process.platform === 'win32' ? 'agy.exe' : 'agy')
    const env = runtimeEnvironment(configuration?.proxy), prefix = this.options.prefix ?? []
    const policy = ['--add-dir', pinned.directory, '--agent', 'cluster-text', '--settings', JSON.stringify({ agentMode: '', toolPermission: 'strict', trustedWorkspaces: [directory, pinned.directory],
      permissions: { deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)'] } })]
    const hookCheck = { binary, prefix, cwd: directory, environment, signal, configuration, timeout_ms: this.options.timeout_ms,
      guard: 'cluster-text-guard' as const, command: hookCommand, args: policy }
    await verifyAgyHooks(hookCheck)
    if (multimodal) return await agyNative(`本次身份：${role}\n${input}`, schema, signal, configuration, {
      directory, resumed_thread: configuration?.text_session?.id, environment,
      read_only: true, permission_mode: 'ask', network_access: false,
      request: async () => ({ decision: 'decline' }),
      event: (type, data) => {
        if (type === 'session.started' && typeof data.thread_id === 'string') configuration?.text_session?.started(data.thread_id)
      },
    }, { binary, prefix: [...prefix, ...policy, '--disable-slash-commands'], timeout_ms: this.options.timeout_ms ?? 15 * 60000, tool_free: true, startup_timeout_ms: this.options.startup_timeout_ms,
      idle_timeout_ms: this.options.idle_timeout_ms, on_guard_violation: () => invalidateAgyHooksCache(hookCheck),
      instructions: [HOST_ACTION_TEXT_INSTRUCTIONS, role, instructions, configuration?.context_protocol, multimodal].join('\n') }, observe)
    const totalMs = this.options.timeout_ms ?? 15 * 60000
    // stream-json has no periodic heartbeat: native thinking can stay silent until a response step completes.
    // Default to the absolute deadline; callers may explicitly opt into a separate idle deadline.
    const startupMs = this.options.startup_timeout_ms ?? 30000, idleMs = this.options.idle_timeout_ms
    const child = spawnEnvironment(binary,
      [...prefix, ...policy, '--disable-slash-commands', '--input-format', 'stream-json', '--output-format', 'stream-json',
        ...(configuration?.text_session?.id ? ['--conversation', configuration.text_session.id] : []),
        '--json-schema', schemaPath, '--print-timeout', `${Math.ceil(totalMs / 1000)}s`, ...(model ? ['--model', model] : []),
        ...(agent?.reasoning_effort ? ['--effort', agent.reasoning_effort] : [])],
      { cwd: directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env }, environment)
    const lines = createInterface({ input: child.stdout })
    let initialized = false, conversation = '', result: ReasoningResult | undefined, failure: Error | undefined, bytes = 0
    const failedFinishes = new Set<number>()
    const guidance = new GuidanceInbox('next_turn')
    let supplemental: GuidanceInput[] = [], rounds = 0
    let finishError: string | undefined, failedFinishIndex = -1
    let stderr = '', schemaError: string | undefined
    const connectionError = (detail: unknown) => typeof detail === 'string'
      && /bad record mac|\b(?:EOF|ECONNRESET|EAI_AGAIN|ETIMEDOUT)\b|connection reset|TLS handshake timeout/i.test(detail)
      ? 'AGY 网络连接中断。' : undefined
    let reject!: (error: Error) => void
    const completed = new Promise<ReasoningResult>((yes, no) => {
      reject = no
      child.once('close', code => {
        if (failure) no(failure)
        else if (code !== 0 || !result) no(new Error(finishError ?? schemaError ?? connectionError(stderr) ?? 'AGY 未成功返回结构化文本结果，请检查登录、模型与 CLI 版本。'))
        else yes(result)
      })
    })
    let stopping: Promise<void> | undefined
    const stop = (message: string) => { if (!failure) failure = new Error(message); stopping ??= stopOwnedProcess(child) }
    let idleTimeout: ReturnType<typeof setTimeout> | undefined
    const withFinishError = (message: string) => finishError ? `${finishError} ${message}` : message
    const touch = () => {
      clearTimeout(idleTimeout)
      if (idleMs !== undefined && initialized && !result && !failure) idleTimeout = setTimeout(() =>
        stop(withFinishError(`AGY 连续 ${Math.ceil(idleMs / 1000)} 秒未收到当前会话响应，已停止等待；未自动重试。`)), idleMs)
    }
    const onAbort = () => stop('总控请求已取消。')
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    const timeout = setTimeout(() => stop(withFinishError(`AGY 调用超时：已达到 ${Math.ceil(totalMs / 1000)} 秒总时限；未自动重试。`)), totalMs)
    const startupTimeout = setTimeout(() => stop(`AGY 启动超时：${Math.ceil(startupMs / 1000)} 秒内未收到有效初始化，未发送用户目标；请检查入口、账号和连接。`), startupMs)
    lines.on('line', line => {
      if (failure) return
      bytes += Buffer.byteLength(line)
      if (bytes > 1024 * 1024) { stop('AGY 协议输出超过限制。'); return }
      try {
        const event = JSON.parse(line)
        if (event.event === 'init') {
          if (initialized || !Array.isArray(event.init?.tools) || event.init.permission_mode !== 'strict' || event.init.agent !== 'cluster-text'
            || typeof event.conversation_id !== 'string' || !event.conversation_id) { invalidateAgyHooksCache(hookCheck); stop('AGY 未接受严格文本策略，未发送用户目标。'); return }
          if (configuration?.text_session?.id && event.conversation_id !== configuration.text_session.id) { stop('AGY 未恢复指定的原生会话。'); return }
          conversation = event.conversation_id
          configuration?.text_session?.started(conversation)
          initialized = true
          clearTimeout(startupTimeout); touch()
          // The native guard was verified before startup; init must confirm that strict mode was accepted.
          const first = `${JSON.stringify({ event: 'user', message: { content: input } })}\n`
          if (observe) {
            child.stdin.write(first)
            observe({ thread_id: conversation, turn_id: `${conversation}:stream`, delivery: 'next_turn', steer: async (text, attachments) => {
              if (failure || result || signal.aborted) return { state: 'rejected', code: 'turn_ended', message: '原 AGY 文本调用已结束。' }
              rejectImages(attachments, 'AGY 文本引导')
              return guidance.enqueue(text, attachments)
            } })
          } else child.stdin.end(first)
        } else if (event.event === 'step_update') {
          const step = event.step_update
          if (!initialized || step?.conversation_id !== conversation || !['user_input', 'agent_response', 'system_message', 'checkpoint', 'finish'].includes(step?.step_type)
            || step.tool_info || step.subagent_info || step.tool_name || step.step_type === 'finish' && !['ACTIVE', 'DONE', 'ERROR'].includes(step.state)) {
            invalidateAgyHooksCache(hookCheck); stop('AGY 返回了工具调用或无效会话事件，已终止。'); return
          }
          // A failed internal submission can be corrected by the native agent in this same turn.
          // It never permits business tools, starts another turn, or counts as a successful result.
          if (step.step_type === 'finish' && step.state === 'ERROR') {
            if (!Number.isSafeInteger(step.step_index) || step.step_index < 0) { stop('AGY 返回了无效的答案提交事件。'); return }
            failedFinishes.add(step.step_index); failedFinishIndex = Math.max(failedFinishIndex, step.step_index)
            const detail = typeof step.error === 'string' ? step.error : step.error?.message
            finishError = `AGY 结构化答案提交失败${typeof detail === 'string' && detail.trim() ? `：${detail.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 500)}` : '，内部 finish 尚未成功。'}`
            if (failedFinishes.size >= 3) stop(`${finishError} 本轮已达到 3 次失败提交上限，未自动重试原任务。`)
          } else if (step.step_type === 'finish' && step.state === 'DONE' && Number.isSafeInteger(step.step_index) && step.step_index > failedFinishIndex) finishError = undefined
          if (step.usage && step.state === 'DONE') reportUsage(step.usage, `step:${step.step_index}`)
          // Only validated progress from this conversation renews the idle deadline, never the total limit.
          if (['ACTIVE', 'DONE', 'ERROR'].includes(step.state)) touch()
        } else if (event.event === 'result') {
          const value = event.result
          if (initialized && value?.conversation_id === conversation)
            reportUsage(value.usage, undefined, { aggregate: typeof value.num_turns === 'number' && value.num_turns > 1 })
          if (!initialized || result || value?.conversation_id !== conversation) { stop('AGY 会话未成功结束。'); return }
          if (finishError) { stop(finishError); return }
          if (value.status !== 'SUCCESS') { stop(connectionError(value.error?.message ?? value.error) ?? connectionError(stderr) ?? 'AGY 会话未成功结束。'); return }
          const output = value.structured_output ?? value.response
          for (const item of supplemental) item.confirm(guidanceAccepted)
          if (guidance.waiting) {
            if (++rounds >= 32) { stop('AGY 文本补充输入已达到本次调用上限。'); return }
            supplemental = guidance.take()
            finishError = undefined; failedFinishIndex = -1; failedFinishes.clear(); touch()
            child.stdin.write(JSON.stringify({ event: 'user', message: { content: supplemental.map(item => attachmentText(item.text, item.attachments)).join('\n\n') } }) + '\n')
            return
          }
          result = { output, thread_id: conversation, turn_id: `${conversation}:${value.num_turns ?? 1}` }
          if (observe) { observe(undefined); child.stdin.end() }
          clearTimeout(idleTimeout)
        } else stop('AGY 返回了不支持的协议事件。')
      } catch { stop('AGY 返回了无效的结构化协议数据。') }
    })
    child.on('error', () => { failure = new Error('AGY 无法启动，请配置 Google 官方 agy 可执行文件路径。'); reject(failure) })
    child.stdin.on('error', () => stop('AGY 标准输入连接已断开。'))
    child.stderr.on('data', chunk => {
      // Classify only known schema errors; raw stderr can contain account details or credentials.
      stderr = (stderr + chunk.toString()).slice(-4096)
      if (stderr.includes('invalid --json-schema:')) schemaError = stderr.includes('schema root must specify "type": "object"')
        ? 'AGY 拒绝输出 Schema：根节点必须显式声明 type: object（invalid_json_schema）；未发送用户目标。'
        : 'AGY 拒绝输出 Schema（invalid_json_schema）；未发送用户目标，请检查结构定义。'
    })
    try { const result = await completed; delivery.confirm(result.thread_id); return result }
    finally { observe?.(undefined); guidance.close(); clearTimeout(timeout); clearTimeout(startupTimeout); clearTimeout(idleTimeout); signal.removeEventListener('abort', onAbort); lines.close(); await (stopping ?? stopOwnedProcess(child)) }
    } finally { await pinned.close() }
  }
}
