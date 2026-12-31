import { afterEach, expect, it, vi } from 'vitest'
import { outputParser, visibleText, VisibleOutputParser, visibleReasoner, type VisibleMessageAction } from '../src/executor/adapters/visible-output.ts'
import { taskSteering } from '../src/cluster/steering.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { createVisibleRun, assistantMessages, getOutputInput, recoverAssistantMessages, recordAssistantFinal } from '../src/cluster/assistant-messages.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { saveConversationMessage } from '../src/cluster/conversation-store.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { steeringLabel } from '../src/client/steering-status.ts'
let host: ReturnType<typeof clusterHost>
afterEach(() => { host?.close(); host = undefined! })
const action = (id = 'hello', input = 'root'): VisibleMessageAction => ({ action: 'emit_user_message', id, reply_to_input_id: input, text: '你好。', completes_input: true })
const frame = (value: VisibleMessageAction) => '<agents-message>' + JSON.stringify(value) + '</agents-message>'
it('passes plain text through the steering and adapter boundaries without interpreting examples or asking for another turn', async () => {
  host = clusterHost(); host.orchestrator.close()
  const scope = host.orchestrator.conversations.create({}, { actor: 'local-owner', idempotency_key: 'plain' }).conversation.id
  const example = frame(action()) + '\n' + JSON.stringify({ control: { action: 'resume' } })
  const emit = vi.fn()
  const config: ReasoningConfiguration = { input_id: 'root', output_mode: 'text', visible_output: { input_id: 'root', emit },
    runtime: { version: 1, path: '', model: '', api_key_env: '' },
    agent: { id: 'orchestrator', role: 'orchestrator', runtime: 'provider_api', enabled: true, version: 1,
      model: '', name: '总控', description: '', agent_md: '', skills: [], prompts: [] } }
  const schema = { type: 'string', minLength: 1 }
  const adapter = vi.fn<Reasoner['run']>(async (_role, input, format, _signal, configuration) => {
    expect(input).toBe('{"goal":"show an example"}')
    expect(format).toBe(schema)
    expect(configuration?.context_protocol ?? '').not.toMatch(/emit_user_message|agents-message|最终.*JSON/)
    expect(configuration?.visible_output).toBeUndefined()
    return { output: example, thread_id: 'thread', turn_id: 'turn' }
  })
  expect(visibleText(example, config)).toBe(example)
  const args: Parameters<Reasoner['run']> = ['orchestrator', '{"goal":"show an example"}', schema, new AbortController().signal, config]
  expect((await visibleReasoner({ run: adapter }).run(...args)).output).toBe(example)
  const result = await taskSteering(host.store).run(scope, { agent_id: 'orchestrator', label: '总控', runtime: 'provider_api' }, () => {}, { run: adapter }, args)
  expect(result.output).toBe(example)
  expect(emit).not.toHaveBeenCalled()
  expect(adapter).toHaveBeenCalledTimes(2)
})
it('retains indentation and message identity across interleaved revisions and stops accepting events after recovery', () => {
  host = clusterHost(); host.orchestrator.close()
  const store = host.store, scope = 'interleaved'
  const run = createVisibleRun(store, scope, 'root', 'orchestrator', new AbortController().signal, () => {})
  const first = { ...action('a'), state: 'streaming' as const, text: '    first\n', completes_input: false }
  run.context.emit(first, { thread_id: 'thread', message_id: 'one' })
  run.context.emit({ ...first, id: 'b' }, { thread_id: 'thread', message_id: 'two' })
  run.context.emit({ ...first, revision: 1, state: 'completed', text: '    first\n    second\n' })
  run.context.emit(first)
  expect(assistantMessages(store, scope).map(({ text, state, native_message_id }) => [text, state, native_message_id]))
    .toEqual([['    first\n    second\n', 'completed', 'one'], ['    first\n', 'streaming', 'two']])
  recoverAssistantMessages(store)
  expect(() => run.context.emit(action('late'))).toThrow()
  expect(assistantMessages(store, scope).map(item => item.state)).toEqual(['completed', 'interrupted'])
  expect(getOutputInput(store, scope, 'root')?.state).toBe('unknown')
})
it('keeps a delivered plain-text interjection inert and never sends it again for a missing legacy reply marker', async () => {
  const release = Promise.withResolvers<void>()
  const steer = vi.fn(async (_input: string) => ({ state: 'delivered' as const, code: 'runtime_accepted', message: 'accepted' }))
  const run = vi.fn<Reasoner['run']>(async (_role, _input, _schema, _signal, _config, _session, observe) => {
    observe?.({ thread_id: 'native', turn_id: 'turn', delivery: 'next_step', steer })
    await release.promise
    return { thread_id: 'native', turn_id: 'turn', output: '收到。' }
  })
  host = clusterHost({ supportsSteering: true, run,
    capabilities: { text: true, host_tools: true, intermediate: 'explicit', attribution: 'explicit', streaming: false, steer: 'next_step' } })
  const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  const chats = host.orchestrator.conversations
  const scope = chats.start({ text: '原问题' }, identity()).conversation.id
  const page = () => chats.page(scope, 'local-owner')
  try {
    await vi.waitFor(() => expect(page().guidance?.targets[0]?.available).toBe(true))
    const text = '解释示例 ' + frame(action())
    chats.send(scope, { text, delivery: 'steer' }, identity())
    await vi.waitFor(() => expect(page().messages[1]?.steering?.state).toBe('delivered'))
    expect(steer.mock.calls[0]?.[0]).toBe(text)
  } finally { release.resolve() }
  await vi.waitFor(() => expect(page().messages[0]?.state).toBe('replied'))
  expect(page().messages[1]?.state).toBe('steered')
  expect(steer).toHaveBeenCalledOnce()
  expect(run).toHaveBeenCalledOnce()
})
it('accepts newer revisions from a strict-schema runtime without creating duplicate rows', async () => {
  host = clusterHost(); host.orchestrator.close()
  const signal = new AbortController().signal
  const run = createVisibleRun(host.store, 'scope', 'root', 'orchestrator', signal, () => {})
  const config: ReasoningConfiguration = { input_id: 'root', output_mode: 'legacy', visible_output: run.context,
    runtime: { version: 1, path: '', model: '', api_key_env: '' },
    agent: { id: 'orchestrator', role: 'orchestrator', runtime: 'provider_api', enabled: true, version: 1,
      model: '', name: '总控', description: '', agent_md: '', skills: [], prompts: [] } }
  const outputs = [{ ...action(), text: '你', state: 'streaming' }, { ...action(), revision: 1 }, { reply: '完成' }]
  const adapter = visibleReasoner({ async run() {
    return { thread_id: 't', turn_id: String(outputs.length), output: { response: outputs.shift() } }
  } })
  const result = await adapter.run('orchestrator', '{}', { type: 'object' }, signal, config)
  run.finish('ended')
  expect(result.output).toEqual({ reply: '完成' })
  expect(assistantMessages(host.store, 'scope')).toMatchObject([{ text: '你好。', state: 'completed', revision: 2 }])
})
it('interrupts unfinished sibling streams when an explicit reply closes their input', () => {
  host = clusterHost(); host.orchestrator.close()
  const run = createVisibleRun(host.store, 'scope', 'root', 'orchestrator', new AbortController().signal, () => {})
  run.context.emit({ ...action('old'), state: 'streaming', completes_input: false })
  run.context.emit(action('new'))
  run.finish('ended')
  expect(getOutputInput(host.store, 'scope', 'root')?.state).toBe('answered')
  expect(assistantMessages(host.store, 'scope').map(item => item.state)).toEqual(['interrupted', 'completed'])
})
it('preserves protocol tags and complete frame examples inside final JSON strings at every chunk boundary', () => {
  const report = JSON.stringify({ response: { title: '解析复现', reply: '`<agents-message>` 中间消息帧与最终 JSON 分离正常。\n示例：' + frame(action()) + '\n结束标记：</agents-message>' } })
  for (let split = 0; split <= report.length; split++) {
    const emit = vi.fn(), parser = new VisibleOutputParser(emit)
    parser.push(report.slice(0, split)); parser.push(report.slice(split))
    expect(parser.finish()).toBe(report); expect(emit).not.toHaveBeenCalled()
  }
})
it.each(['`<agents-message>` 是标签说明。', '<agents-message>\n这是报告引用的标签。', '```json\n' + frame(action()) + '\n```', '~~~text\n' + frame(action()) + '\n~~~', '`' + frame(action()) + '`'])('keeps quoted or non-action markup as ordinary report text: %s', report => {
  for (let split = 0; split <= report.length; split++) {
    const emit = vi.fn(), parser = new VisibleOutputParser(emit)
    parser.push(report.slice(0, split)); parser.push(report.slice(split))
    expect(parser.finish()).toBe(report); expect(emit).not.toHaveBeenCalled()
  }
})
it('allows literal delimiter strings inside a real action body and emits only the top-level frame', () => {
  const value = { ...action(), text: '正文引用 </agents-message> 和 <agents-message>，保留引号 " 与反斜线 \\。' }
  const report = '```text\n' + frame(action('example')) + '\n```\n' + frame(value) + '\n' + JSON.stringify({ response: { reply: '最终报告引用 <agents-message>。' } })
  for (let split = 0; split <= report.length; split++) {
    const emit = vi.fn(), parser = new VisibleOutputParser(emit)
    parser.push(report.slice(0, split)); parser.push(report.slice(split))
    expect(emit).toHaveBeenCalledExactlyOnceWith(value, undefined)
    expect(parser.finish()).toBe(report.replace(frame(value), ''))
  }
})
it('budgets only an action frame and preserves a large following report, including one-character transport chunks', () => {
  const report = JSON.stringify({ response: { reply: '资料'.repeat(70000) + '<agents-message>' } })
  const emit = vi.fn(), parser = new VisibleOutputParser(emit)
  parser.push(frame(action()) + '\n' + report)
  expect(parser.finish()).toBe('\n' + report); expect(emit).toHaveBeenCalledTimes(1)
  const small = JSON.stringify({ response: { reply: '引用：<agents-message> 和结束标记。' } }), incremental = new VisibleOutputParser(emit)
  for (const char of frame(action('second')) + '\n' + small) incremental.push(char)
  expect(incremental.finish()).toBe('\n' + small); expect(emit).toHaveBeenCalledTimes(2)
})
it('uses explicit frames across every chunk boundary and keeps final JSON out of visible messages', () => {
  const text = frame(action()) + '\n{"response":{"title":"Done","reply":"完整结果"}}'
  for (let split = 0; split <= text.length; split++) {
    const emit = vi.fn(), parser = new VisibleOutputParser(emit)
    parser.push(text.slice(0, split)); parser.push(text.slice(split))
    expect(emit).toHaveBeenCalledExactlyOnceWith(action(), undefined)
    expect(JSON.parse(parser.finish())).toEqual({ response: { title: 'Done', reply: '完整结果' } })
  }
  const emit = vi.fn(), parser = new VisibleOutputParser(emit)
  parser.push('{"response":{"reply":"ordinary JSON"}}\nordinary text\n')
  expect(emit).not.toHaveBeenCalled()
  expect(parser.finish()).toContain('ordinary text')
  const incomplete = new VisibleOutputParser(emit); incomplete.push(frame(action()).slice(0, -2))
  expect(() => incomplete.finish()).toThrow('未完整'); expect(emit).not.toHaveBeenCalled()
})
it('persists stable revisions, explicit input completion, deduplication and interrupted text without completing the parent', () => {
  host = clusterHost(); host.orchestrator.close()
  const page = host.orchestrator.conversations.create({}, { actor: 'local-owner', idempotency_key: 'chat' }), scope = page.conversation.id
  const message = { id: 'root', seq: 1, conversation_id: scope, text: '原任务', attachment_ids: [], created_at: new Date().toISOString(), state: 'running' as const }
  saveConversationMessage(host.store, message)
  const run = createVisibleRun(host.store, scope, 'root', 'orchestrator', new AbortController().signal, () => {})
  run.context.emit({ ...action(), completes_input: false, state: 'streaming' })
  run.context.emit({ ...action(), completes_input: false, state: 'streaming' })
  expect(assistantMessages(host.store, scope)).toHaveLength(1)
  const first = host.orchestrator.conversations.page(scope, 'local-owner').messages[0]!
  expect(first.state).toBe('running'); expect(first.assistant_messages?.[0]?.text).toBe('你好。')
  run.context.emit({ ...action(), text: '你好。继续工作。', completes_input: false, revision: 1, state: 'streaming' })
  const update = host.orchestrator.conversations.page(scope, 'local-owner', undefined, first.revision)
  expect(update.messages[0]!.assistant_messages?.[0]?.text).toBe('你好。继续工作。')
  run.register('steer'); run.context.emit(action('independent', 'steer'))
  expect(getOutputInput(host.store, scope, 'steer')!.state).toBe('answered')
  expect(getOutputInput(host.store, scope, 'root')!.state).toBe('waiting')
  expect(() => run.context.emit(action('foreign', 'another-chat-input'))).toThrow('未关联')
  expect(() => run.context.emit({ ...action('independent', 'steer'), text: '冲突正文' })).toThrow('冲突')
  run.register('unanswered'); run.finish('ended', true)
  expect(getOutputInput(host.store, scope, 'unanswered')!.state).toBe('ended_without_answer')
  recordAssistantFinal(host.store, scope, 'root', '最终结果')
  expect(assistantMessages(host.store, scope, 'root').map(message => message.state)).toEqual(['interrupted', 'completed'])
  expect(getOutputInput(host.store, scope, 'root')!.state).toBe('answered')
  expect(() => run.context.emit(action('late'))).toThrow('已结束')
})
it('closes only the indexed input without scanning historical replies', () => {
  host = clusterHost(); host.orchestrator.close()
  const store = host.store, scope = 'indexed'
  const run = createVisibleRun(store, scope, 'root', 'orchestrator', new AbortController().signal, () => {})
  run.context.emit({ ...action(), state: 'streaming', completes_input: false })
  const keys = vi.spyOn(store, 'keys')
  recordAssistantFinal(store, scope, 'unregistered', 'other')
  recordAssistantFinal(store, scope, 'root', 'done')
  expect(assistantMessages(store, scope, 'root').map(m => m.state)).toEqual(['interrupted', 'completed'])
  expect(keys).not.toHaveBeenCalledWith('assistant-message:indexed:')
  keys.mockRestore()
})
it('marks open streams unknown after recovery and never fabricates a native acknowledgement', () => {
  host = clusterHost(); host.orchestrator.close()
  const scope = host.orchestrator.conversations.create({}, { actor: 'local-owner', idempotency_key: 'recover' }).conversation.id
  const run = createVisibleRun(host.store, scope, 'root', 'orchestrator', new AbortController().signal, () => {})
  run.context.emit({ ...action(), state: 'streaming', completes_input: false })
  recoverAssistantMessages(host.store)
  expect(getOutputInput(host.store, scope, 'root')).toMatchObject({ state: 'unknown' })
  expect(getOutputInput(host.store, scope, 'root')!.receipt).toBeUndefined()
  expect(assistantMessages(host.store, scope)[0]!.state).toBe('interrupted')
})
it('distinguishes queued, connection-written, accepted and unknown steering states', () => {
  expect(steeringLabel({ state: 'queued', code: 'next_step_queued' })).toBe('排队中')
  expect(steeringLabel({ state: 'queued', code: 'dsh_inbox_inserted' })).toBe('引导已提交，等待确认')
  expect(steeringLabel({ state: 'queued', code: 'native_prompt_sent' })).toBe('引导已提交，等待确认')
  expect(steeringLabel({ state: 'pending' })).toBe('引导已提交，等待确认')
  expect(steeringLabel({ state: 'delivered' })).toBe('引导已接收')
  expect(steeringLabel({ state: 'delivered', late: true })).toBe('引导已确认接收')
  expect(steeringLabel({ state: 'rejected' })).toBe('引导未被接收')
  expect(steeringLabel({ state: 'unknown', code: 'receipt_lost' }, true)).toBe('引导暂未确认，任务仍在执行')
  expect(steeringLabel({ state: 'unknown', code: 'receipt_lost' }, false)).toBe('接收结果未知，未自动重发')
  expect(steeringLabel({ state: 'unknown', code: 'host_restarted' }, true)).toBe('接收结果未知，未自动重发')
  expect(steeringLabel({ state: 'unknown' })).toBe('接收结果未知，未自动重发')
})
it('shows a generated greeting before final completion and keeps repeated guidance inputs distinct', async () => {
  let release!: () => void
  const run = vi.fn<Reasoner['run']>(async (_role, _input, _schema, _signal, config, _native, observe) => {
    observe?.({ thread_id: 'native', turn_id: 'turn', delivery: 'native', steer: async text => {
      const id = /\[AGENTS input_id=([^;]+);/.exec(text)![1]!
      const parser = outputParser(config), value = frame(action(id, id))
      parser!.push(value.slice(0, 10)); parser!.push(value.slice(10)); parser!.finish()
      // A complete native snapshot replay must not create another bubble.
      const replay = outputParser(config); replay!.push(value); replay!.finish()
      return { state: 'delivered', code: 'runtime_accepted', message: 'accepted' }
    } })
    await new Promise<void>(resolve => { release = resolve })
    return { thread_id: 'native', turn_id: 'turn', output: { title: 'Done', reply: '完整补测方案' } }
  })
  host = clusterHost({ supportsSteering: true, run })
  const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  const page = host.orchestrator.conversations.start({ text: '原任务' }, identity()), scope = page.conversation.id
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  for (let i = 0; i < 2; i++) host.orchestrator.conversations.send(scope, { text: 'now 说一句你好', delivery: 'steer' }, identity())
  await vi.waitFor(() => expect(assistantMessages(host.store, scope)).toHaveLength(2))
  expect(host.orchestrator.conversations.page(scope, 'local-owner').messages[0]!.state).toBe('running')
  expect(new Set(assistantMessages(host.store, scope).map(message => message.input_id)).size).toBe(2)
  release()
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(scope, 'local-owner').messages[0]!.state).toBe('replied'))
  expect(run).toHaveBeenCalledTimes(1)
  expect(assistantMessages(host.store, scope).map(message => message.text)).toEqual(['你好。', '你好。', '完整补测方案'])
})

it('queues guidance arriving at the native end boundary exactly once as the following input', async () => {
  let release!: () => void, finish!: () => void, between = false
  const run = vi.fn<Reasoner['run']>(async (_r, input, _s, _a, _c, _n, observe) => {
    if (JSON.parse(input).goal === 'original') {
      observe?.({ thread_id: 'native', turn_id: 'turn', steer: async () => ({ state: 'rejected', code: 'turn_ended', message: 'ended' }) })
      await new Promise<void>(resolve => { release = resolve }); observe?.(undefined); between = true
      await new Promise<void>(resolve => { finish = resolve })
      return { thread_id: 'native', turn_id: 'turn', output: { title: 'Original', reply: '原任务结果' } }
    }
    return { thread_id: _n?.resumed_thread ?? 'next', turn_id: 'next-turn', output: { title: 'Greeting', reply: '你好。' } }
  })
  host = clusterHost({ supportsSteering: true, run })
  const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  const first = host.orchestrator.conversations.start({ text: 'original' }, identity()), id = first.conversation.id
  await vi.waitFor(() => expect(release).toBeTypeOf('function')); release()
  await vi.waitFor(() => expect(between).toBe(true))
  host.orchestrator.conversations.send(id, { text: 'now 说一句你好', delivery: 'steer' }, identity()); finish()
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages.filter(message => message.state === 'replied')).toHaveLength(2))
  expect(run).toHaveBeenCalledTimes(2)
  expect(assistantMessages(host.store, id).filter(message => message.text === '你好。')).toHaveLength(1)
})
