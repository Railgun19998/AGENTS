import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { bindRuntime, enableRuntimePool, finishRuntime } from '../src/cluster/runtime-pool.ts'
import { delegationPolicy } from '../src/cluster/native-delegation.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { agyCanAsk, agyTools } from '../src/executor/adapters/agy-tool-policy.ts'
import { agyForm } from '../src/executor/adapters/agy-elicitation.ts'
import { checkedAnswers, validAnswers } from '../src/executor/adapters/user-questions.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const directories: string[] = []
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const answers = { action: ['重新打包'], checks: ['归档', '前端'], note: ['保留原版'] }
const questions = [
  { id: 'action', question: '请选择\n下一步', allow_custom: false, multi_select: false,
    options: [{ label: '重新打包', description: '包含缺少的文件' }, { label: '结束' }] },
  { id: 'checks', question: '复验', allow_custom: false, multi_select: true, options: [{ label: '前端' }, { label: '归档' }] },
  { id: 'note', question: '补充' },
]
function fixture(scenario: string, timeout_ms = 5000, idle_timeout_ms = 2000) {
  const directory = mkdtempSync(join(tmpdir(), 'agents-acp-form-')); directories.push(directory)
  const config: ReasoningConfiguration = { prompt_purpose: 'result', runtime: { version: 0, path: '', model: '', api_key_env: '' },
    agent: { id: 'orchestrator', version: 0, role: 'orchestrator', name: 'master', description: '', runtime: 'antigravity_cli', model: '', enabled: true, agent_md: '', skills: [], prompts: [] } }
  const options = { directory, timeout_ms, idle_timeout_ms, binary: process.execPath, prefix: [resolve('tests/fixtures/agy-elicitation.mjs'), scenario] }
  const ask = vi.fn(async () => ({ answers }))
  const signal = new AbortController()
  if (scenario !== 'disabled') config.ask_user = ask
  if (scenario === 'replay') config.text_session = { id: 'form-session', key: 'stable', started: vi.fn() }
  const run = (session?: NativeSession) => new AgyReasoner(options).run('orchestrator', 'synthetic', {}, signal.signal, config, session)
  return { options, run, config, ask, signal }
}

it.each(['success', 'standalone', 'unannounced'])('answers a controller %s ACP form on the current connection', async scenario => {
  const { run, ask } = fixture(scenario)
  await expect(run()).resolves.toMatchObject({ thread_id: 'form-session', output: { reply: 'accept' } })
  expect(ask).toHaveBeenCalledExactlyOnceWith(questions)
})
it('returns explicit cancellation without approving any action', async () => {
  const { run, config } = fixture('cancel')
  config.ask_user = async () => ({ answers: {} })
  await expect(run()).resolves.toMatchObject({ output: { reply: 'cancel' } })
})
it('combines a generated Other field with its choice and omits it on the ACP connection', async () => {
  const { run, config } = fixture('optional')
  const ask = vi.fn(async () => ({ answers: { action: ['先复核（推荐）'] } }))
  config.ask_user = ask
  await expect(run()).resolves.toMatchObject({ output: { reply: 'accept' } })
  expect(ask).toHaveBeenCalledExactlyOnceWith([
    { id: 'action', question: '下一步怎么安排？', allow_custom: false, multi_select: false,
      options: [{ label: '先复核（推荐）' }, { label: '等待' }] },
    { id: 'action_other', question: '补充说明', optional: true, supplement_for: 'action' },
  ])
})
it('suspends idle detection while waiting for a person', async () => {
  const { run, config } = fixture('success', 4000, 250)
  config.ask_user = async () => { await delay(500); return { answers } }
  await expect(run()).resolves.toMatchObject({ output: { reply: 'accept' } })
})
it('honors the hard timeout while awaiting the reply', async () => {
  const { run, config } = fixture('success', 1300, 200)
  config.ask_user = vi.fn(() => new Promise<never>(() => {}))
  await expect(run()).rejects.toThrow(/总时限/)
  expect(config.ask_user).toHaveBeenCalledOnce()
})
it('discards an answer after the host has cancelled the active turn', async () => {
  const { run, config, signal } = fixture('success')
  config.ask_user = async () => { signal.abort(); return { answers } }
  await expect(run()).rejects.toThrow(/已取消/)
})
it.each(['url', 'no-mode'])('requires an explicit negotiated ACP mode (%s)', async scenario => {
  const { run, ask } = fixture(scenario)
  await expect(run()).resolves.toMatchObject({ output: { reply: 'unsupported' } })
  expect(ask).not.toHaveBeenCalled()
})
it.each([
  ['disabled', /未接入/], ['foreign', /会话编号/], ['replay', /未关联/], ['extra-tool', /无工具推理/],
  ['permission', /无工具推理/], ['renamed', /超出当前授权/],
] as const)('rejects %s input before publishing a request', async (scenario, error) => {
  const { run, ask } = fixture(scenario)
  await expect(run()).rejects.toThrow(error)
  expect(ask).not.toHaveBeenCalled()
})
it('rejects replay of an already settled form ID', async () => {
  const { run, ask } = fixture('duplicate')
  await expect(run()).rejects.toThrow(/过期或重复/)
  expect(ask).toHaveBeenCalledOnce()
})
it('never completes an unanswered prompt if the peer ends it early', async () => {
  const { run, config } = fixture('early-end')
  config.ask_user = () => new Promise(() => {})
  await expect(run()).rejects.toThrow(/提前结束/)
})
it.each(['chat', 'worker'] as const)('routes %s through the request bridge, never through permissions or the controller callback', async role => {
  const { options, config, ask, signal } = fixture('success')
  const event = vi.fn()
  const request = vi.fn(async () => role === 'chat' ? { answers } : {
    answers: Object.fromEntries(Object.entries(answers).map(([k, v]) => [k, { answers: v }])) })
  config.prompt_purpose = role === 'chat' ? 'chat' : undefined
  if (role === 'chat') config.ask_user = undefined
  const session: NativeSession = { directory: options.directory, read_only: false, network_access: true, request, event,
    ...(role === 'worker' ? { formal_worker: true } : { no_subagents: true }) }
  await expect(new NativeCli('antigravity_cli', options).run('orchestrator', 'synthetic', {}, signal.signal, config, session))
    .resolves.toMatchObject({ output: { reply: 'accept' } })
  expect(request).toHaveBeenCalledExactlyOnceWith('item/tool/requestUserInput', { questions, native_request_id: 'form-1' })
  expect(ask).not.toHaveBeenCalled()
  expect(JSON.stringify(event.mock.calls)).not.toMatch(/not-for-events|保留原版|下一步/)
})
it('binds task chat questions to the controller and leaves unrelated work requests alone', async () => {
  const { options, config, ask, signal } = fixture('success')
  const request = vi.fn()
  config.prompt_purpose = 'chat'
  const session: NativeSession = { directory: options.directory, read_only: false, network_access: true, request,
    event: vi.fn(), no_subagents: true }
  await new NativeCli('antigravity_cli', options).run('orchestrator', 'synthetic', {}, signal.signal, config, session)
  expect(ask).toHaveBeenCalledExactlyOnceWith(questions)
  expect(request).not.toHaveBeenCalled()
})
it('rejects an elicitation tied to a different business tool', async () => {
  const { options, config, ask, signal } = fixture('other-call')
  config.prompt_purpose = 'chat'
  const session: NativeSession = { directory: options.directory, read_only: false, network_access: true, request: vi.fn(),
    event: vi.fn(), no_subagents: true }
  await expect(new NativeCli('antigravity_cli', options).run('orchestrator', 'synthetic', {}, signal.signal, config, session))
    .rejects.toThrow('未关联')
  expect(ask).not.toHaveBeenCalled()
})
it('permits only the controller callback alongside approved read-only tools', async () => {
  const { run, options, config, ask } = fixture('success')
  config.prompt_purpose = 'plan'
  const session: NativeSession = { directory: options.directory, purpose: 'master_readonly', read_only: true, network_access: false,
    no_subagents: true, request: vi.fn(), event: vi.fn() }
  expect(agyTools(session, config)).toEqual(['read_file', 'ask_question'])
  expect(agyTools(session, { ...config, ask_user: undefined })).toEqual(['read_file'])
  await expect(run(session)).resolves.toMatchObject({ output: { reply: 'accept' } })
  expect(ask).toHaveBeenCalledExactlyOnceWith(questions)
  expect(session.request).not.toHaveBeenCalled()
  expect(agyCanAsk({ ...session, peer_answer: true }, config)).toBe(false)
  for (const prompt_purpose of ['format_correction', 'diagnostic', 'permission_review', 'meeting', 'memory'] as const)
    expect(agyCanAsk(undefined, { ...config, prompt_purpose })).toBe(false)
})

it('retains the scoped worker process but never forwards user input in a peer turn', async () => {
  const { options, config, ask, signal } = fixture('peer')
  const owner = {}, pool = enableRuntimePool(owner, 120, 1)
  const request = vi.fn(), adapter = new NativeCli('antigravity_cli', options)
  config.prompt_purpose = undefined
  const session: NativeSession = { directory: options.directory, read_only: true, network_access: false, formal_worker: true,
    delegation_policy: delegationPolicy('antigravity_cli', false), request, event: vi.fn() }
  const peer: NativeSession = { ...session, peer_answer: true, resumed_thread: 'form-session' }
  expect(agyTools(peer, config)).toEqual(agyTools(session, config))
  expect(agyCanAsk(peer, config)).toBe(false)
  try {
    bindRuntime(owner, config, 'worker', 'same')
    const result = await adapter.run('executor', 'work', {}, signal.signal, config, session)
    expect(result.output).toEqual({ reply: 'producer' })
    await finishRuntime(config, true)
    bindRuntime(owner, config, 'worker', 'same', result.thread_id)
    await expect(adapter.run('executor', 'question', {}, signal.signal, config, peer)).rejects.toThrow('未接入')
    expect(pool.usage).toEqual({ started: 1, reused: 1 })
    expect(request).not.toHaveBeenCalled()
    expect(ask).not.toHaveBeenCalled()
  } finally { await finishRuntime(config, false); await pool.close() }
})

const parse = (properties: Record<string, unknown>, required?: string[]) => agyForm({ sessionId: 'live', message: '选择', mode: 'form',
  requestedSchema: { type: 'object', properties, required } })
it('accepts omitted and blank optional fields while checking any values supplied, including wrapped replies', () => {
  const form = parse({
    one: { type: 'string', title: '第一题', enum: ['等待', '其他'] },
    two: { type: 'string', title: '第二题', enum: ['重试 (Recommended)', 'Other'] },
    note: { type: 'string', title: 'Other', description: 'Optional free-form answer to "第二题"', minLength: 2 },
    checks: { type: 'array', minItems: 2, items: { enum: ['A', 'B'] } },
  }, ['two'])
  expect(form.questions[2]).toMatchObject({ question: '补充说明', optional: true, supplement_for: 'two' })
  const valid = { two: ['重试（推荐）'] }
  expect(validAnswers(form.questions, valid)).toBe(true)
  expect(validAnswers(form.questions, { ...valid, note: [], checks: [] })).toBe(true)
  expect(form.respond({ answers: valid })).toEqual({ action: 'accept', content: { two: '重试 (Recommended)' } })
  expect(form.respond({ answers: { two: { answers: ['其他'] }, note: { answers: ['稍后'] } } }))
    .toEqual({ action: 'accept', content: { two: 'Other', note: '稍后' } })
  const invalidAnswers: Record<string, string[]>[] = [{ two: [] }, { two: ['未知'] }, { note: ['短'] }, { checks: ['A'] }, { unknown: [] }]
  for (const invalid of invalidAnswers) {
    expect(validAnswers(form.questions, { ...valid, ...invalid })).toBe(false)
    expect(() => form.respond({ answers: { ...valid, ...invalid } })).toThrow()
  }
  expect(() => form.respond({ answers: { ...valid, note: { answers: [12] } } })).toThrow()
  expect(() => form.respond({ answers: { note: ['稍后'] } })).toThrow()
  expect(validAnswers([{ id: 'note', question: '旧版问题' }], {})).toBe(false)
})
it('distinguishes skipping all optional fields from rejecting the request and preserves false and zero', () => {
  for (const required of [undefined, []]) {
    const form = parse({ amount: { type: 'integer' }, want: { type: 'boolean', default: true } }, required)
    const answers = checkedAnswers(form.questions, {})
    expect(answers).toEqual({ amount: [], want: [] })
    expect(form.respond({ answers })).toEqual({ action: 'accept', content: {} })
    expect(form.respond({ answers: {} })).toEqual({ action: 'cancel' })
    expect(form.respond({ answers: { amount: ['0'], want: ['否'] } })).toEqual({ action: 'accept', content: { amount: 0, want: false } })
  }
})
it('validates scalar and array constraints and returns typed values without applying defaults', () => {
  const form = parse({ one: { type: 'string', enum: ['A', 'B'] }, many: { type: 'array', minItems: 1, maxItems: 2,
    items: { type: 'string', enum: ['A', 'B', 'C'] } }, on: { type: 'boolean', default: true },
    price: { type: 'number', minimum: 0 }, count: { type: 'integer', maximum: 5 } }, ['one', 'many', 'on', 'price', 'count'])
  const valid = { one: ['B'], many: ['C', 'A'], on: ['否'], price: ['1.4'], count: ['4'] }
  expect(validAnswers(form.questions, valid)).toBe(true)
  expect(form.respond({ answers: valid })).toEqual({ action: 'accept', content: { one: 'B', many: ['C', 'A'], on: false, price: 1.4, count: 4 } })
  expect(form.respond({ answers: {} })).toEqual({ action: 'cancel' })
  const badAnswers: Record<string, string[]>[] = [{ many: ['A', 'A'] }, { one: ['freeform'] }, { many: ['A', 'B', 'C'] }, { price: ['-1'] },
    { count: ['1.2'] }, { count: ['6'] }, { on: [] }, { extra: ['anything'] }]
  for (const invalid of badAnswers) {
    expect(validAnswers(form.questions, { ...valid, ...invalid })).toBe(false)
    expect(() => form.respond({ answers: { ...valid, ...invalid } })).toThrow()
  }
})
it('checks text lengths by code point and named enum bounds by constant before closing the form', () => {
  const form = parse({ note: { type: 'string', minLength: 2, maxLength: 2 }, option: { type: 'string', maxLength: 1,
    oneOf: [{ title: '批准复验', const: 'x' }, { title: '略', const: 'skip' }] } })
  const answers = { note: ['好👍'], option: ['批准复验'] }
  expect(validAnswers(form.questions, answers)).toBe(true)
  expect(form.respond({ answers })).toMatchObject({ content: { note: '好👍', option: 'x' } })
  for (const change of [{ note: ['👍'] }, { note: ['一二三'] }, { option: ['略'] }])
    expect(validAnswers(form.questions, { ...answers, ...change })).toBe(false)
})
it('rejects unsupported schema, ambiguous labels and unsafe identifiers', () => {
  for (const prop of [{ type: 'object' }, { type: 'string', format: 'password' },
    { type: 'string', oneOf: [{ const: 'x', title: 'same' }, { const: 'y', title: 'same' }] },
    { type: 'string', enum: ['a'], enumNames: ['b'] },
    { type: 'array', items: { type: 'number' } }, { type: 'array', items: { enum: [] } }])
    expect(() => parse({ test: prop })).toThrow()
  expect(() => parse({ constructor: { type: 'string' } })).toThrow()
  expect(() => parse({ test: { type: 'string', enum: ['A (Recommended)', 'A（推荐）'] } })).toThrow()
  expect(() => parse({ test: { type: 'string' } }, ['missing'])).toThrow()
  expect(() => parse({ test: { type: 'string' } }, ['test', 'test'])).toThrow()
  expect(() => parse({})).toThrow()
})
