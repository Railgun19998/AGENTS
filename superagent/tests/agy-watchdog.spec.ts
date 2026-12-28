import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { FormalOutputSchema, RevisionOutputSchema } from '../src/cluster/schema.ts'
import { workerSchema as workItemSchema } from '../src/cluster/worker-output.ts'
import { markHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
import { EventEmitter } from 'node:events'
import { channel } from 'node:diagnostics_channel'
import { PassThrough } from 'node:stream'
import { agyNative, agyQuotaMessage, agyQuotaNotice } from '../src/executor/adapters/agy-native.ts'
import { executionClock } from '../src/executor/execution-clock.ts'
import { cleanupEnvironmentProcess, spawnEnvironment } from '../src/executor/adapters/environment-process.ts'
import type { LiveTurn } from '../src/executor/adapters/codex-reasoner.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'

vi.mock('../src/executor/adapters/environment-process.ts', () => ({ spawnEnvironment: vi.fn(), cleanupEnvironmentProcess: vi.fn() }))
vi.mock('../src/executor/adapters/agy-rule-cache.ts', () => ({
  acquireAgyRules: async () => ({ directory: process.cwd(), close: vi.fn() }),
}))
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })

async function fixture(stallFirst = false, request = vi.fn(), noClose = false, disconnected = false, defaultTimeouts = false, managed = false,
  schema?: Record<string, unknown>, planning = false) {
  vi.useFakeTimers()
  const progress = vi.fn(), event = vi.fn(), prompts: any[] = [], stop = vi.fn()
  const controller = new AbortController()
  let live!: LiveTurn, write!: (frame: object) => void, stdout!: PassThrough, stderr!: PassThrough
  vi.mocked(spawnEnvironment).mockImplementation(() => {
    const stdin = new PassThrough()
    stdout = new PassThrough()
    stderr = new PassThrough()
    const child = Object.assign(new EventEmitter(), { stdout, stdin, stderr, exitCode: null, pid: undefined })
    write = frame => { stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n') }
    stdin.on('data', data => {
      const { method, params, id } = JSON.parse(data.toString())
      if (!method) return
      if (stallFirst && !stop.mock.calls.length) return
      if (method === 'session/prompt') { prompts.push({ id, params }); return }
      if (disconnected && method === 'session/new') {
        stderr.write('Post "https://private.invalid/v1internal:loadCodeAssist": EOF')
        write({ id, result: { sessionId: 'original', models: { availableModels: [{ modelId: 'cached' }] },
          modes: { availableModes: [{ id: 'plan' }] } } })
        return
      }
      write({ id, result: method === 'initialize' ? { protocolVersion: 1, agentCapabilities: { loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } } } }
        : { sessionId: 'original', modes: { availableModes: [{ id: planning ? 'plan' : 'default' }] } } })
    })
    vi.mocked(cleanupEnvironmentProcess).mockImplementationOnce(async target => { stop(); if (!noClose) target.emit('close') })
    return child as unknown as ReturnType<typeof spawnEnvironment>
  })
  const config = { agent: { id: planning ? 'orchestrator' : 'analyst', runtime: 'antigravity_cli' },
    ...(planning && { mode: 'plan', prompt_purpose: 'plan' }), runtime: {}, on_progress: progress } as unknown as ReasoningConfiguration
  const clock = managed && defaultTimeouts ? executionClock('antigravity_cli') : undefined
  const running = agyNative('synthetic task', schema ?? {}, clock ? AbortSignal.any([clock.signal, controller.signal]) : controller.signal, config, {
    ...planning ? { purpose: 'master_readonly' as const, no_subagents: true } : schema && { formal_worker: true },
    activity: clock?.activity,
    directory: process.cwd(), read_only: planning, network_access: false, event, request, submission: managed ? vi.fn() : undefined,
  }, { binary: 'synthetic', ...defaultTimeouts ? {} : {
    startup_timeout_ms: 50, idle_timeout_ms: 100, heartbeat_ms: 25, timeout_ms: 2000, steering_timeout_ms: 60,
  } },
  turn => { if (turn) live = turn })
  const outcome = running.catch((error: Error) => error.message).finally(() => clock?.close())
  await vi.advanceTimersByTimeAsync(stallFirst ? 51 : 1)
  const update = (text: string) => write({ method: 'session/update', params: { sessionId: 'original',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
  const end = (index: number, sessionId = 'original') => ({ id: prompts[index].id, result: { sessionId, stopReason: 'end_turn' } })
  const finish = (index: number, sessionId?: string) => write(end(index, sessionId))
  const finishTogether = (...indices: number[]) => stdout.write(indices.map(index => JSON.stringify({ jsonrpc: '2.0', ...end(index) }) + '\n').join(''))
  const frame = (update: object) => write({ method: 'session/update', params: { sessionId: 'original', update } })
  const thought = () => frame({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'synthetic private thought' } })
  const chunk = (messageId: string, text: string) => frame({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } })
  const messages = () => progress.mock.calls.map(([p]) => p).filter(p => p.kind === 'native_message' || p.assistant_text).map(p => p.text)
  return { live, prompts, finish, finishTogether, write, frame, thought, update, chunk, messages, progress, stderr, stop, event, outcome, controller, running }
}

const workerSchema = { type: 'object', required: ['state', 'summary'], additionalProperties: false,
  properties: { state: { enum: ['ready', 'blocked'] }, summary: { type: 'string' } } }
const worker = () => fixture(false, vi.fn(), false, false, false, false, workerSchema)
const report = '{"state":"ready","summary":"done"}'

const proposal = {
  title: '合成计划', goal: '检查样本', constraints: [], deliverables: ['记录'], approach: '依次检查', blocks: [],
  execution: { working_directory: process.cwd(), runtime: 'agent_profiles', tools: ['native-read-only'],
    network_access: false, external_data: '无', max_workers: 1 },
  steps: Array.from({ length: 10 }, (_, i) => ({ id: 's' + i, title: '检查 ' + i, role: 'executor', agent_id: 'executor',
    acceptance: '核对结果', depends_on: i ? ['s' + (i - 1)] : [], references: [], reuse_artifact_ids: [],
    input_files: [], output_files: [], write_paths: [] })),
}
const planText = JSON.stringify({ response: proposal })
const planner = (revision = false) => fixture(false, vi.fn(), false, false, false, false, markHostEnvelope({
  type: 'object', required: ['response'], additionalProperties: false, properties: { response: { anyOf: [
    z.toJSONSchema(revision ? RevisionOutputSchema : FormalOutputSchema),
    z.toJSONSchema(z.object({ action: z.literal('search_history') }).strict()),
  ] } },
}), true)

it('keeps the ten-step plan from step 37 when inputs 38–40 yield only a single reply at step 41', async () => {
  expect(FormalOutputSchema.parse(proposal).steps).toHaveLength(10)
  const h = await planner()
  const first = await h.live.steer('怎么回事？在干什么呢')
  h.finish(0)
  await vi.advanceTimersByTimeAsync(61)
  expect(await first.confirmation).toMatchObject({ state: 'unknown' })
  h.chunk('step-37', planText.slice(0, 90))
  const second = await h.live.steer('刚刚网络中断了吗')
  h.finish(1)
  await vi.advanceTimersByTimeAsync(61)
  expect(await second.confirmation).toMatchObject({ state: 'unknown' })
  const third = await h.live.steer('刚刚网络中断了吗')
  h.finish(2)
  h.chunk('step-37', planText.slice(90))
  h.chunk('step-41', '刚才在规划。'); h.chunk('step-41', '已收到消息。')
  h.finish(3)
  for (const ack of [first.late_confirmation, second.late_confirmation, third.confirmation])
    expect(await ack).toMatchObject({ state: 'delivered' })
  expect(h.messages()).toEqual(['刚才在规划。已收到消息。'])
  expect(await h.outcome).toMatchObject({ output: planText })
  expect(h.prompts).toHaveLength(4)
})

it('keeps the latest validated revision for approval through commentary and replay, including empty deltas', async () => {
  const h = await planner(true)
  const delta = (reason: string) => JSON.stringify({ response: { revision_request: { reason }, steps: [] } })
  h.chunk('first', delta('初稿'))
  await h.live.steer('补充约束')
  h.chunk('second', delta('已增加约束'))
  h.chunk('reply', '已更新。'); h.chunk('first', delta('初稿'))
  await h.live.steer('进度如何')
  h.chunk('reply2', '等待审阅。')
  h.finishTogether(0, 1, 2)
  expect(h.messages()).toEqual(['已更新。', '等待审阅。'])
  expect(await h.outcome).toMatchObject({ output: delta('已增加约束') })
})

it('retains the formal result when primary end_turn publishes a reply before the final receipt', async () => {
  const h = await planner()
  h.chunk('plan', planText)
  await h.live.steer('进度')
  h.chunk('reply', '等待确认。')
  h.finish(0)
  expect(h.messages()).toEqual(['等待确认。'])
  h.finish(1)
  expect(await h.outcome).toMatchObject({ output: planText })
  expect(h.messages()).toHaveLength(1)
})

it('uses a primary end_turn to separate a complete anonymous plan from the next reply', async () => {
  const h = await planner()
  h.update(planText)
  await h.live.steer('进度')
  h.finish(0)
  h.update('计划等待确认。')
  h.finish(1)
  expect(await h.outcome).toMatchObject({ output: planText })
  expect(h.messages()).toEqual(['计划等待确认。'])
})

it('does not split an anonymous plan at a steering receipt or an incomplete primary result', async () => {
  const h = await planner()
  await h.live.steer('进度'); await h.live.steer('还有吗')
  h.update(planText.slice(0, 50)); h.finish(0)
  h.update(planText.slice(50, 100)); h.finish(1)
  h.update(planText.slice(100)); h.finish(2)
  expect(await h.outcome).toMatchObject({ output: planText })
  expect(h.messages()).toEqual([])
})

it('keeps a complete worker report when only unsolicited progress follows it', async () => {
  const h = await worker()
  h.chunk('final', report)
  h.chunk('note', '核对结束。'); h.finish(0)
  expect(await h.outcome).toMatchObject({ output: report })
  expect(h.messages()).toEqual(['核对结束。'])
})

it.each(['action', 'invalid', 'tool', 'rejected', 'missing'] as const)('does not promote a planning candidate after %s', async reason => {
  const h = await planner()
  await h.live.steer('进度')
  if (reason !== 'missing') h.chunk('plan', planText)
  if (reason === 'action') h.chunk('next', '{"response":{"action":"search_history"}}')
  if (reason === 'invalid') h.chunk('next', '{"response":{"steps":[]}}')
  if (reason === 'tool') h.frame({ sessionUpdate: 'tool_call', toolCallId: 'x', kind: 'think', status: 'completed' })
  h.chunk('reply', '收到。')
  if (reason === 'rejected') h.write({ id: h.prompts[1].id, error: { code: -32602 } })
  else h.finish(1)
  h.finish(0)
  expect(await h.outcome).toContain('原任务缺少最终结果')
  expect(h.messages()).toEqual(['收到。'])
})

it('preserves the independently validated verifier checks when its last message answers the user', async () => {
  const schema = workItemSchema({ id: 'verify', title: '复核', role: 'verifier', acceptance: '核实', depends_on: ['build'] })
  const h = await fixture(false, vi.fn(), false, false, false, false, schema)
  const checked = JSON.stringify({ state: 'ready', summary: '核对通过', blocks: [], delivery: { checks: [
    { artifact_id: 'sample', sha256: 'a'.repeat(64), status: 'passed', method: '读取样本', evidence: '内容一致' },
  ] } })
  await h.live.steer('进度')
  h.chunk('verification', checked); h.chunk('reply', '已检查。')
  h.finishTogether(1, 0)
  expect(await h.outcome).toMatchObject({ output: checked })
  expect(h.messages()).toEqual(['已检查。'])
})

it('keeps three equal replies and proactive messages in order through late receipts and replayed old IDs', async () => {
  const h = await worker()
  h.chunk('p1', '检查中。'); h.chunk('p2', '已核对。')
  const sends = await Promise.all(['一','二','三'].map(text => h.live.steer(text)))
  h.chunk('a', '你')
  await vi.advanceTimersByTimeAsync(61)
  expect(h.messages()).toEqual(['检查中。', '已核对。'])
  for (const sent of sends) expect(await sent.confirmation).toMatchObject({ state: 'unknown' })
  h.chunk('a', '好！'); h.chunk('b', '你好！'); h.chunk('a', '你好！'); h.chunk('c', '你好！')
  h.chunk('final', report); h.chunk('b', '你好！')
  expect(h.messages()).toEqual(['检查中。', '已核对。', '你好！', '你好！', '你好！'])
  h.finishTogether(2, 3, 1, 0)
  for (const sent of sends) expect(await sent.late_confirmation).toMatchObject({ state: 'delivered' })
  expect(await h.outcome).toMatchObject({ output: report })
  expect(h.messages()).toHaveLength(5)
  expect(h.prompts.slice(1).map(p => p.params.prompt[0].text)).toEqual(['一','二','三'])
})

it('buffers anonymous fragments through receipt-only frames and splits a terminal work report without a tool', async () => {
  const h = await worker(), sent = await h.live.steer('回复我一句你好')
  h.update('你'); h.finish(1)
  expect(await sent.confirmation).toMatchObject({ state: 'delivered' })
  h.update('好！\n\n{'); h.update(report.slice(1))
  expect(h.messages()).toEqual([])
  h.finish(0)
  expect(await h.outcome).toMatchObject({ output: report })
  expect(h.messages()).toEqual(['你好！'])
})

it('preserves a complete anonymous reply at primary end_turn while another prompt is still running', async () => {
  const h = await worker(), sent = await h.live.steer('回复我一句你好')
  h.update('你好！'); h.finish(0)
  await vi.advanceTimersByTimeAsync(61)
  expect(h.messages()).toEqual(['你好！'])
  expect(await sent.confirmation).toMatchObject({ state: 'unknown' })
  h.update(report); h.finish(1)
  expect(await h.outcome).toMatchObject({ output: report })
  expect(await sent.late_confirmation).toMatchObject({ state: 'delivered' })
  expect(h.messages()).toHaveLength(1)
})

it('preserves the last unsolicited message without manufacturing a worker report', async () => {
  const h = await worker()
  h.chunk('p1', '正在核对。'); h.chunk('p2', '还有一项。'); h.finish(0)
  expect(await h.outcome).toContain('原任务缺少最终结果')
  expect(h.messages()).toEqual(['正在核对。', '还有一项。'])
  expect(h.prompts).toHaveLength(1)
  expect(h.event.mock.calls.some(([type]) => type === 'native.result')).toBe(false)
})

it('retains the checked report when ACP sends more distinct replies after it in the same guided batch', async () => {
  const h = await worker()
  for (const text of ['a', 'b', 'c']) await h.live.steer(text)
  h.finishTogether(0, 1, 3)
  h.chunk('m1', '第一条。\n\n' + report)
  h.chunk('m2', '第二条。'); h.chunk('m3', '第三条。')
  h.finish(2)
  expect(await h.outcome).toMatchObject({ output: report })
  expect(h.messages()).toEqual(['第一条。', '第二条。', '第三条。'])
})

it('keeps one multi-paragraph reply together when ACP supplies only one native message ID', async () => {
  const h = await worker()
  await h.live.steer('一'); await h.live.steer('二')
  h.chunk('same', '第一段。\n\n')
  await vi.advanceTimersByTimeAsync(45)
  expect(h.messages()).toEqual([])
  h.chunk('same', '第二段。'); h.chunk('final', report)
  h.finishTogether(0, 1, 2)
  expect(await h.outcome).toMatchObject({ output: report })
  expect(h.messages()).toEqual(['第一段。\n\n第二段。'])
})

it('does not restore a report buffered before a new steer', async () => {
  const h = await worker()
  await h.live.steer('一')
  h.chunk('old', report)
  await h.live.steer('二')
  h.chunk('answer', '你好！')
  h.finishTogether(0, 1, 2)
  expect(await h.outcome).toContain('原任务缺少最终结果')
  expect(h.messages()).toEqual(['你好！'])
})

it.each(['tool','invalid-report','rejection'])('invalidates an earlier candidate on %s before the last plain reply', async reason => {
  const h = await worker()
  await h.live.steer('progress')
  h.chunk('m1', report); h.chunk('m2', '检查中。')
  if (reason === 'tool') h.frame({ sessionUpdate: 'tool_call', toolCallId: 'tool', kind: 'read', status: 'in_progress' })
  if (reason === 'invalid-report') h.chunk('invalid', '{"state":"ready"}')
  h.chunk('m3', '没有提交新报告。')
  if (reason === 'rejection') h.write({ id: h.prompts[1].id, error: { code: -32602 } })
  else h.finish(1)
  h.finish(0)
  expect(await h.outcome).toContain('原任务缺少最终结果')
  expect(h.messages()).toEqual(['检查中。', '没有提交新报告。'])
})

it.each(['示例：\n' + report, '示例\n```json\n' + report + '\n```', '你好！\n' + report + '\n尾注',
  '你好！\n{"state":"ready"}', '你好！\n{"response":{"action":"list_task_members"}}'])(
  'never extracts a report from a quote, invalid suffix or host action (%#)', async text => {
    const h = await worker()
    await h.live.steer('hello')
    h.update(text); h.finishTogether(0, 1)
    expect(await h.outcome).toMatchObject({ output: text })
    expect(h.messages()).toEqual([])
  })

it('traces only lifecycle metadata, with independent primary, timeout, late response and release times', async () => {
  const events: any[] = [], record = (data: unknown) => { events.push(data) }
  const stream = channel('agents.agy.lifecycle')
  stream.subscribe(record)
  try {
    const h = await fixture(), ack = await h.live.steer('private guidance')
    h.finish(0)
    await vi.advanceTimersByTimeAsync(59)
    h.thought()
    await vi.advanceTimersByTimeAsync(2)
    h.update('{"reply":"private answer"}'); h.finish(1)
    await h.running
    expect((await ack.late_confirmation)?.state).toBe('delivered')
    expect(events.map(x => x.event)).toEqual(['steering_submitted', 'primary_end_turn', 'steering_timeout',
      'steering_late_delivered', 'final_candidate', 'release'])
    expect(events[2]).toMatchObject({ pending_requests: 1, waiting_receipts: 0, rpc_id: h.prompts[1].id })
    expect(Date.parse(events[2].at) - Date.parse(events[0].at)).toBe(60)
    expect(Date.parse(events[2].at) - Date.parse(events[2].last_progress_at)).toBe(1)
    expect(events.at(-1)).toMatchObject({ validation: 'schema_valid', pending_requests: 0, reason: 'generation_ended' })
    expect(JSON.stringify(events)).not.toMatch(/private|original|synthetic task|password|token/i)
  } finally { stream.unsubscribe(record) }
})

it.each([false, true])('keeps generating for 180s after primary end_turn, including progress at 89s (formal %s)', async formal => {
  const h = await fixture(false, vi.fn(), false, false, true, formal)
  const ack = await h.live.steer('synthetic guidance')
  h.finish(0)
  for (const ms of [30_000, 30_000, 29_000]) { await vi.advanceTimersByTimeAsync(ms); h.thought() }
  await vi.advanceTimersByTimeAsync(1000)
  expect(await ack.confirmation).toMatchObject({ state: 'unknown', code: 'receipt_lost' })
  expect(h.stop).not.toHaveBeenCalled()
  for (let i = 0; i < 3; i++) { await vi.advanceTimersByTimeAsync(30_000); h.thought() }
  h.update('{"reply":"original completed"}')
  await vi.advanceTimersByTimeAsync(10)
  expect(h.stop).not.toHaveBeenCalled()
  h.finish(1)
  expect(await ack.late_confirmation).toMatchObject({ state: 'delivered' })
  expect(await h.outcome).toMatchObject({ output: '{"reply":"original completed"}' })
  expect(h.prompts).toHaveLength(2)
  expect(h.stop).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['context_length_exceeded', 'max_tokens', 'max_turn_requests'])('keeps %s separate from file authorization, without replay', async scenario => {
  const h = await fixture(), id = h.prompts[0].id
  if (scenario === 'context_length_exceeded')
    h.write({ id, error: { code: -32603, message: 'hidden sample text', data: { code: scenario } } })
  else h.write({ id, result: { sessionId: 'original', stopReason: scenario } })
  const message = await h.outcome
  expect(message).toMatch(scenario === 'context_length_exceeded' ? /上下文长度超限/ : scenario === 'max_tokens' ? /输出 Token 上限/ : /本轮请求上限/)
  expect(message).not.toMatch(/hidden sample text|权限|字符预算/)
  expect(h.prompts).toHaveLength(1)
})

it.each([429, 502, 503, 504, -32603])('does not authorize replay when steering RPC fails ambiguously (%s)', async code => {
  const h = await fixture(), ack = await h.live.steer('single submission')
  h.thought()
  h.write({ id: h.prompts[1].id, error: { code, message: 'upstream failure' } })
  await expect(ack.confirmation).resolves.toMatchObject({ state: 'unknown' })
  h.update('{"reply":"original"}'); h.finish(0)
  expect(await h.outcome).toMatchObject({ output: '{"reply":"original"}' })
  expect(h.prompts).toHaveLength(2)
})

it('retains the intermediate reply, approval and original edit through two out-of-order late receipts', async () => {
  let approve!: () => void
  const request = vi.fn(() => new Promise(resolve => { approve = () => resolve({ decision: 'accept' }) }))
  const h = await fixture(false, request)
  const a = await h.live.steer('first'), b = await h.live.steer('second')
  h.update('正在排查。')
  h.finish(0)
  await vi.advanceTimersByTimeAsync(61)
  expect(h.stop).not.toHaveBeenCalled()
  h.frame({ sessionUpdate: 'tool_call', kind: 'edit', toolCallId: 'edit', status: 'pending' })
  h.write({ id: 'approval', method: 'session/request_permission', params: { sessionId: 'original',
    toolCall: { toolCallId: 'edit', kind: 'edit' }, options: [{ kind: 'allow_once', optionId: 'once' }] } })
  await vi.advanceTimersByTimeAsync(240)
  expect(request).toHaveBeenCalledOnce()
  expect(h.stop).not.toHaveBeenCalled()
  approve()
  await vi.advanceTimersByTimeAsync(30)
  h.finish(2)
  expect(await b.late_confirmation).toMatchObject({ state: 'delivered' })
  expect(h.stop).not.toHaveBeenCalled()
  h.frame({ sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'completed', rawOutput: { lines: 3 } })
  h.update('{"reply":"original edited"}'); h.finish(1)
  expect(await a.late_confirmation).toMatchObject({ state: 'delivered' })
  expect(await h.outcome).toMatchObject({ output: '{"reply":"original edited"}' })
  expect(h.progress.mock.calls.filter(([v]) => v.kind === 'native_message')).toMatchObject([[{ text: '正在排查。' }]])
  expect(h.prompts).toHaveLength(3)
  expect(h.stop).toHaveBeenCalledOnce()
})

it('keeps the idle deadline across primary completion, duplicate tool snapshots, metadata, usage and lost receipts', async () => {
  const h = await fixture(false, vi.fn(), false, false, true)
  const ack = await h.live.steer('lost')
  const snapshot = { sessionUpdate: 'tool_call_update', toolCallId: 'T', status: 'in_progress', rawOutput: { current: 1 } }
  h.frame(snapshot)
  h.finish(0)
  for (let i = 0; i < 15; i++) {
    expect(h.stop).not.toHaveBeenCalled()
    h.frame({ ...snapshot, title: 'heartbeat ' + i })
    h.frame({ sessionUpdate: 'usage_update', used: i + 1 })
    h.frame({ sessionUpdate: 'config_option_update' })
    await vi.advanceTimersByTimeAsync(60_000)
  }
  expect(await h.outcome).toContain('生成空闲超时，900000ms')
  expect(await ack.late_confirmation).toBeUndefined()
  expect(h.stop).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['cancel', 'exit', 'no-answer'] as const)('settles execution after receipt expiry on %s', async reason => {
  const h = await fixture(), ack = await h.live.steer('question')
  h.finish(0); h.thought()
  await vi.advanceTimersByTimeAsync(65)
  expect(h.stop).not.toHaveBeenCalled()
  if (reason === 'cancel') h.controller.abort()
  if (reason === 'exit') vi.mocked(spawnEnvironment).mock.results[0]!.value.emit('close', 1)
  if (reason === 'no-answer') h.finish(1)
  expect(await h.outcome).toContain({ cancel: '取消', exit: '提前退出', 'no-answer': '空响应' }[reason])
  expect(await ack.confirmation).toMatchObject({ state: 'unknown' })
  expect((await ack.late_confirmation)?.state).toBe(reason === 'no-answer' ? 'delivered' : undefined)
  expect(vi.getTimerCount()).toBe(0)
})

it('recovers a disconnected config load even with cached models and keeps raw diagnostics private', async () => {
  const h = await fixture(false, vi.fn(), false, true)
  expect(h.prompts).toHaveLength(1)
  expect(h.prompts[0].params.sessionId).toBe('original')
  h.update('ok'); h.finish(0)
  expect(await h.outcome).toMatchObject({ output: 'ok' })
  expect(h.event).toHaveBeenCalledWith('session.diagnostic', expect.objectContaining({ hint: 'network', prompt_sent: false }))
  expect(JSON.stringify([h.progress.mock.calls, h.event.mock.calls])).not.toContain('private.invalid')
  expect(h.stop).toHaveBeenCalledTimes(2)
})
it('expires default AGY generation after 15 minutes without progress', async () => {
  const h = await fixture(false, vi.fn(), false, false, true)
  h.update('progress')
  await vi.advanceTimersByTimeAsync(899_999)
  expect(h.stop).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(await h.outcome).toContain('生成空闲超时，900000ms')
})
it('allows a formal AGY turn to continue through minute 30, reaping the original process after its report', async () => {
  const h = await fixture(false, vi.fn(), false, false, true, true)
  for (let index = 0; index < 8; index++) {
    await vi.advanceTimersByTimeAsync(4 * 60_000)
    h.update(String(index))
  }
  expect(h.stop).not.toHaveBeenCalled()
  h.finish(0)
  expect(await h.outcome).toMatchObject({ output: '01234567' })
  expect(h.prompts).toHaveLength(1)
  expect(h.stop).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
it('does not treat formal AGY heartbeat or usage frames as activity and closes without another prompt', async () => {
  const h = await fixture(false, vi.fn(), false, false, true, true)
  for (let i = 0; i < 15; i++) {
    expect(h.stop).not.toHaveBeenCalled()
    h.write({ method: 'session/update', params: { sessionId: 'original', update: { sessionUpdate: 'usage_update', used: i + 1 } } })
    await vi.advanceTimersByTimeAsync(60_000)
  }
  expect(await h.outcome).toContain('取消')
  expect(h.prompts).toHaveLength(1)
  expect(h.progress).toHaveBeenCalled()
  expect(h.stop).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
it('counts fresh tool output with the same shape but ignores repeated snapshots of that output', async () => {
  const h = await fixture(false, vi.fn(), false, false, true, true)
  const snapshot = (text: string) => h.write({ method: 'session/update', params: { sessionId: 'original', update: {
    sessionUpdate: 'tool_call_update', toolCallId: 'T', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text } }],
  } } })
  snapshot('1')
  await vi.advanceTimersByTimeAsync(10 * 60_000)
  expect(h.stop).not.toHaveBeenCalled()
  snapshot('2')
  await vi.advanceTimersByTimeAsync(10 * 60_000)
  expect(h.stop).not.toHaveBeenCalled()
  snapshot('2')
  await vi.advanceTimersByTimeAsync(5 * 60_000)
  expect(await h.outcome).toContain('取消')
  expect(h.stop).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
it('expires silent generation despite local heartbeats, metadata and stderr, reaping without replay', async () => {
  const h = await fixture()
  await vi.advanceTimersByTimeAsync(70)
  h.update('')
  h.stderr.write('ECONNRESET password=synthetic-' + 'private'.repeat(2000))
  h.write({ method: 'session/update', params: { sessionId: 'original', update: { sessionUpdate: 'config_option_update' } } })
  await vi.advanceTimersByTimeAsync(31)
  expect(await h.outcome).toContain('生成空闲超时')
  expect(h.progress).toHaveBeenCalled()
  expect(h.event).toHaveBeenCalledWith('session.diagnostic', { category: 'stderr', hint: 'network', truncated: true, prompt_sent: true })
  expect(JSON.stringify([h.progress.mock.calls, h.event.mock.calls, await h.outcome])).not.toContain('private')
  expect(h.prompts).toHaveLength(1); expect(h.stop).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
it('leaves managed startup timeout backoff to the host after closing the child', async () => {
  const h = await fixture(true, vi.fn(), false, false, false, true)
  expect(await h.outcome).toContain('启动超时')
  expect(h.stop).toHaveBeenCalledOnce()
  expect(spawnEnvironment).toHaveBeenCalledOnce()
  expect(h.prompts).toEqual([])
})
it('retries only startup and lets long generation complete on real progress', async () => {
  const h = await fixture(true)
  for (const chunk of ['long', 'active', 'answer']) { await vi.advanceTimersByTimeAsync(80); h.update(chunk) }
  h.finish(0)
  expect(await h.outcome).toMatchObject({ output: 'longactiveanswer' })
  expect(h.prompts).toHaveLength(1); expect(h.stop).toHaveBeenCalledTimes(2)
})
it('never starts a replacement when the previous process did not confirm close', async () => {
  const h = await fixture(true, vi.fn(), true)
  await vi.advanceTimersByTimeAsync(5000)
  expect(await h.outcome).toContain('清理超时')
  expect(spawnEnvironment).toHaveBeenCalledOnce()
  expect(h.prompts).toEqual([])
})
it('keeps the absolute deadline even with continuous activity', async () => {
  const h = await fixture()
  for (let i = 0; i < 25; i++) { h.update('a'); await vi.advanceTimersByTimeAsync(80) }
  expect(await h.outcome).toContain('总时限'); expect(h.stop).toHaveBeenCalledOnce()
})
it('routes by original session and RPC ID while primary is pending, bounds missing receipts and rejects late steering', async () => {
  const h = await fixture()
  expect(h.event).toHaveBeenCalledWith('session.turn', { turn_id: h.live.turn_id })
  const a = await h.live.steer('first'), b = await h.live.steer('second'), c = await h.live.steer('third')
  expect([a.state,b.state,c.state]).toEqual(['queued','queued','queued'])
  expect(h.prompts.map(p => p.params.sessionId)).toEqual(Array(4).fill('original'))
  h.finish(2); h.finish(1, 'foreign')
  expect(await b.confirmation).toMatchObject({ state: 'delivered' })
  expect(await a.confirmation).toMatchObject({ state: 'unknown' })
  await vi.advanceTimersByTimeAsync(61)
  expect(await c.confirmation).toMatchObject({ state: 'unknown' })
  h.finish(3); h.update('{"reply":"ok"}'); h.finish(0)
  expect(await h.outcome).toMatchObject({ output: '{"reply":"ok"}' })
  expect(await h.live.steer('late')).toMatchObject({ state: 'rejected' })
  expect(h.prompts).toHaveLength(4)
})
it('accepts a default AGY steering receipt after 15 seconds and expires a missing receipt at exactly 90 seconds', async () => {
  const h = await fixture(false, vi.fn(), false, false, true)
  const delayed = await h.live.steer('delayed'), missing = await h.live.steer('missing')
  const settled = vi.fn()
  void missing.confirmation!.then(settled)
  await vi.advanceTimersByTimeAsync(20_000)
  h.finish(1)
  expect(await delayed.confirmation).toMatchObject({ state: 'delivered' })
  h.update('{"reply":"done"}'); h.finish(0)
  await vi.advanceTimersByTimeAsync(69_999)
  expect(settled).not.toHaveBeenCalled()
  expect(h.stop).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(settled).toHaveBeenCalledWith(expect.objectContaining({ state: 'unknown', code: 'receipt_lost' }))
  expect(await h.outcome).toMatchObject({ output: '{"reply":"done"}' })
  expect(h.prompts).toHaveLength(3)
  expect(h.stop).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
it('settles outstanding guidance on cancellation without waiting for primary', async () => {
  const h = await fixture(), ack = await h.live.steer('cancel')
  h.controller.abort()
  expect(await ack.confirmation).toMatchObject({ state: 'unknown' })
  expect(await h.outcome).toContain('取消')
  expect(h.stop).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0)
})
it('bounds a lost acknowledgement even after a valid primary reply and never resubmits it', async () => {
  const h = await fixture(), ack = await h.live.steer('follow up')
  h.update('{"reply":"done"}'); h.finish(0)
  await vi.advanceTimersByTimeAsync(61)
  expect(await ack.confirmation).toMatchObject({ state: 'unknown' })
  expect(await h.outcome).toMatchObject({ output: '{"reply":"done"}' })
  expect(h.prompts).toHaveLength(2); expect(h.stop).toHaveBeenCalledOnce()
})
it('does not accept a final response while a guided permission request is still unanswered', async () => {
  const request = vi.fn(() => new Promise(() => {}))
  const h = await fixture(false, request)
  await h.live.steer('follow up')
  h.finish(0)
  h.write({ id: 'approval', method: 'session/request_permission', params: { sessionId: 'original',
    toolCall: { toolCallId: 'test', kind: 'edit' }, options: [{ kind: 'allow_once', optionId: 'once' }] } })
  await vi.advanceTimersByTimeAsync(90)
  expect(request).toHaveBeenCalledOnce()
  h.update('{"reply":"premature"}')
  h.finish(1)
  expect(await h.outcome).toContain('权限审批答复前提前结束')
  expect(h.stop).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})
it('waits for genuine host approval, then restarts the idle deadline', async () => {
  let answer!: () => void
  const request = vi.fn(() => new Promise(resolve => { answer = () => resolve({ decision: 'accept' }) }))
  const h = await fixture(false, request)
  h.write({ id: 'approval', method: 'session/request_permission', params: { sessionId: 'original',
    toolCall: { toolCallId: 'test', kind: 'execute' }, options: [{ kind: 'allow_once', optionId: 'just-once' }] } })
  await vi.advanceTimersByTimeAsync(300)
  expect(request).toHaveBeenCalledOnce(); expect(h.stop).not.toHaveBeenCalled()
  answer()
  await vi.advanceTimersByTimeAsync(101)
  expect(await h.outcome).toContain('生成空闲超时')
  expect(h.stop).toHaveBeenCalledOnce()
})
it('preserves generated answer when a late tool_call_update arrives after agent_message_chunk and emits merged tool metadata', async () => {
  const h = await fixture()
  h.write({ method: 'session/update', params: { sessionId: 'original', update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', title: 'Read' } } })
  h.update('{"response":{"title":"完成","reply":"保留正文"}}')
  h.write({ method: 'session/update', params: { sessionId: 'original', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } } })
  h.finish(0)
  expect(await h.outcome).toMatchObject({ output: '{"response":{"title":"完成","reply":"保留正文"}}' })
  const toolEvents = h.event.mock.calls.filter(call => call[0] === 'native.tool').map(call => call[1])
  expect(toolEvents.at(-1)).toMatchObject({ sessionUpdate: 'tool_call_update', toolCallId: 't1', kind: 'read', title: 'Read', status: 'completed' })
})
it('intercepts empty output and classifies bad record mac / TLS handshake timeout / connection reset as network', async () => {
  const h = await fixture()
  h.stderr.write('read tcp: remote error: tls: bad record mac')
  h.finish(0)
  expect(await h.outcome).toMatch(/^AGY 网络连接异常/)
  expect(h.event).toHaveBeenCalledWith('session.diagnostic', expect.objectContaining({ category: 'stderr', hint: 'network' }))
})
it('intercepts plain-text upstream network errors returned with end_turn', async () => {
  const h = await fixture()
  h.update('⚠ There was a network issue connecting to the server. Please try again.')
  h.finish(0)
  expect(await h.outcome).toMatch(/^AGY 网络连接中断/)
})
const quota = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 82h58m6s.'
it.each([quota, JSON.stringify({ reply: quota, questions: [] }), JSON.stringify({ response: { summary: quota } })])(
  'rejects a nonempty AGY quota warning before report correction (%#)', async warning => {
    const h = await fixture()
    h.update(warning.slice(0, 14)); h.update(warning.slice(14)); h.finish(0)
    await expect(h.running).rejects.toMatchObject({ errorClass: 'quota', message: agyQuotaMessage(quota) })
    expect(await h.outcome).toContain('82小时58分6秒')
    expect(h.prompts).toHaveLength(1)
    expect(h.event.mock.calls.some(([type]) => type === 'native.result')).toBe(false)
  })
it('preserves quota discussion and never copies arbitrary warning text into the error', async () => {
  const h = await fixture()
  const answer = JSON.stringify({ reply: '报错原文是 ' + quota, evidence: [{ text: quota }] })
  h.update(answer); h.finish(0)
  expect(await h.outcome).toMatchObject({ output: answer })
  expect(agyQuotaNotice({ text: '请分析本次额度不足。' })).toBe(false)
  expect(agyQuotaMessage('⚠ Individual quota reached. Resets in 2h99m. private-token')).not.toMatch(/private|99/)
})
it.each([
  ['rate limit exceeded', 'rate_limit', 'transient'],
  ['429 quota exhausted', 'quota', 'quota'],
  ['网络连接中断', 'network', 'transient'],
  ['authentication failed 429', 'authentication', 'authentication'],
  ['permission denied: rate limit', 'permission', 'permission'],
])('classifies an empty response with %s and keeps diagnostics private', async (detail, hint, errorClass) => {
  const h = await fixture()
  h.stderr.write(detail + ' private-value')
  h.finish(0)
  await expect(h.running).rejects.toMatchObject({ errorClass })
  expect(h.event).toHaveBeenCalledWith('session.diagnostic', expect.objectContaining({ hint }))
  expect(JSON.stringify([h.event.mock.calls, await h.outcome])).not.toContain('private-value')
})
it.each([
  ['⚠ Rate limit exceeded.', 'transient'],
  ['⚠ Rate limit exceeded. Quota exhausted.', 'quota'],
  ['⚠ Network error: permission denied', 'permission'],
  ['⚠ 网络连接中断。', 'transient'],
])('keeps mixed AGY warnings conservative (%s)', async (text, errorClass) => {
  const h = await fixture()
  h.update(text); h.finish(0)
  await expect(h.running).rejects.toMatchObject({ errorClass })
  expect(h.prompts).toHaveLength(1)
})
it.each([
  [429, 'rate limit', 'transient'], [429, 'quota exceeded', 'quota'], [-32602, 'loadCodeAssist: EOF network timeout', 'unknown'],
  [502, 'bad gateway', 'transient'], [503, 'service unavailable', 'transient'], [504, 'gateway timeout', 'transient'],
  [503, 'permission denied', 'permission'], [503, 'quota exceeded', 'quota'],
] as const)('classifies post-submit RPC %s/%s without startup replay', async (code, detail, errorClass) => {
  const h = await fixture()
  h.write({ id: h.prompts[0].id, error: { code, message: detail + ' private-value' } })
  await expect(h.running).rejects.toMatchObject({ errorClass })
  expect(await h.outcome).not.toContain('private-value')
  expect(h.prompts).toHaveLength(1)
  expect(spawnEnvironment).toHaveBeenCalledOnce()
})
it.each([
  { together: true, first: 1, state: 'delivered', code: 'runtime_accepted' },
  { together: false, first: 1, state: 'delivered', code: 'runtime_accepted' },
  { together: true, first: 0, state: 'delivered', code: 'runtime_accepted' },
  { together: false, first: 0, state: 'delivered', code: 'runtime_accepted' },
])('never infers rejection or permits replay from RPC order alone (same chunk $together, first $first)', async ({ together, first, state, code }) => {
  const h = await fixture()
  h.update('{"state":"ready","summary":"primary done"}')
  const ack = await h.live.steer('late follow-up')
  if (together) h.finishTogether(first, 1 - first)
  else { h.finish(first); await Promise.resolve(); h.finish(1 - first) }
  expect(await ack.confirmation).toMatchObject({ state, code })
  expect(h.prompts).toHaveLength(2)
  expect(await h.outcome).toMatchObject({ output: '{"state":"ready","summary":"primary done"}' })
})
it('invokes on_guard_violation when ACP encounters a permission mode drift', async () => {
  vi.useFakeTimers()
  const onGuardViolation = vi.fn()
  vi.mocked(spawnEnvironment).mockImplementationOnce(() => {
    const stdout = new PassThrough(), stdin = new PassThrough(), stderr = new PassThrough()
    const child = Object.assign(new EventEmitter(), { stdout, stdin, stderr, exitCode: null, pid: undefined })
    const write = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
    stdin.on('data', data => {
      const { method, id } = JSON.parse(data.toString())
      if (method === 'initialize') write({ id, result: { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } } })
      else if (method === 'session/new') write({ id, result: { sessionId: 'original', modes: { availableModes: [{ id: 'default' }] } } })
      else if (method === 'session/set_mode') write({ id, result: {} })
      else if (method === 'session/prompt') write({ method: 'session/update', params: { sessionId: 'original', update: { sessionUpdate: 'current_mode_update', currentModeId: 'auto' } } })
    })
    vi.mocked(cleanupEnvironmentProcess).mockImplementationOnce(async target => { target.emit('close') })
    return child as unknown as ReturnType<typeof spawnEnvironment>
  })
  const running = agyNative('task', {}, new AbortController().signal, undefined, {
    directory: process.cwd(), read_only: false, network_access: false, event: vi.fn(), request: vi.fn(),
  }, { binary: 'synthetic', on_guard_violation: onGuardViolation })
  const outcome = running.catch((error: Error) => error.message)
  await vi.advanceTimersByTimeAsync(1)
  expect(await outcome).toContain('改变了已批准的权限模式')
  expect(onGuardViolation).toHaveBeenCalledOnce()
})
