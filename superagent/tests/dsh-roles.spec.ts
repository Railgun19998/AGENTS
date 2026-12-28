import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { DshInProcess } from '../src/executor/adapters/dsh-reasoner.ts'
import { extendHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import { ROLES } from '../src/cluster/model.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import type { LiveTurn } from '../src/executor/adapters/codex-reasoner.ts'
import { z } from 'zod'
import { VisualBlocksSchema } from '../src/cluster/visual-model.ts'
import { MemoryOutputSchema } from '../src/cluster/memory-model.ts'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

// Replace only the model transport. The official Agent loop, tool plugins and filesystem execute normally.
vi.mock('../src/executor/adapters/dsh-runtime.ts', async original => {
  const actual = await original<typeof import('../src/executor/adapters/dsh-runtime.ts')>()
  return { ...actual, mountDsh: async (ctx: any, entries: [string, object][]) => {
    await actual.mountDsh(ctx, entries.filter(([name]) => name !== 'dsh-llm-deepseek-api-key'))
    if (entries.some(([name]) => name === 'dsh-llm-deepseek-api-key')) ctx.llm.registerAdapter(['deepseek-official'], new FixtureAdapter())
  } }
})
const observed: GenerateOptions[] = [], directories: string[] = []
const reportOutputs: string[] = []
const commentary: string[] = []
let skipTools = false
let holdFirst: (() => Promise<void>) | undefined

it('does not open a replacement DSH session or run a model when the interrupted session has expired', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-expired-')); directories.push(directory)
  const event = vi.fn()
  const adapter = new DshInProcess({ apiKey: () => undefined, sessionsDirectory: join(directory, 'sessions'), timeout_ms: 10000 })
  await expect(adapter.run('executor', 'continue', {}, new AbortController().signal, configuration('executor'), {
    directory, resumed_thread: 'workbench-' + crypto.randomUUID(), read_only: true, network_access: true, event, request: async () => ({}),
  })).rejects.toThrow()
  expect(event.mock.calls.map(args => args[0])).not.toContain('session.started')
  expect(observed).toHaveLength(0)
})

it('emits a complete visible frame from the real DSH loop and excludes its history when resuming another input', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-visible-')); directories.push(directory)
  const emit = vi.fn(), nextEmit = vi.fn()
  let thread = ''
  const frame = '<agents-message>' + JSON.stringify({ action: 'emit_user_message', id: 'hello', reply_to_input_id: 'root', text: '你好。', completes_input: false }) + '</agents-message>'
  reportOutputs.push(frame + '{"role":"text","reply":"first"}')
  const adapter = new DshInProcess({ apiKey: () => undefined, sessionsDirectory: join(directory, 'sessions'), timeout_ms: 10000 })
  const schema = { type: 'object', properties: { role: { type: 'string' }, reply: { type: 'string' } }, required: ['role', 'reply'] }
  const first = await adapter.run('analyst', 'first input', schema, new AbortController().signal, { ...configuration('analyst'),
    text_session: { key: 'visible', started: id => { thread = id } }, visible_output: { input_id: 'root', emit } })
  expect(first.output).toEqual({ role: 'text', reply: 'first' }); expect(emit).toHaveBeenCalledTimes(1); expect(thread).not.toBe('')
  reportOutputs.push('{"role":"text","reply":"second"}')
  const second = await adapter.run('analyst', 'second input', schema, new AbortController().signal, { ...configuration('analyst'),
    text_session: { id: thread, key: 'visible', started() {} }, visible_output: { input_id: 'next', emit: nextEmit } })
  expect(second.output).toEqual({ role: 'text', reply: 'second' }); expect(nextEmit).not.toHaveBeenCalled()
})
/** Deterministic model stream drives the real native tool loop in isolated role workspaces. */
class FixtureAdapter extends LlmAdapter {
  private round = 0
  providerInfo(id: string) { return { id, name: 'Controlled transport' } }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    observed.push(options)
    if (holdFirst && !this.round) await holdFirst()
    const calls = options.tools?.length === 1 && options.tools[0]!.name === 'ask_user_question'
      ? [['ask_user_question', { questions: [{ id: 'scope', question: 'Scope?' }] }]] as const
      : [['glob', { pattern: '*.ts' }], ['grep', { pattern: 'role-marker', include: '*.ts' }], ['write', { file_path: 'role.txt', content: 'native-role-result' }]] as const
    const call = options.tools?.length && !skipTools ? calls[this.round++] : undefined
    if (call) {
      const id = ToolCallId(`call-${this.round}`), arguments_ = JSON.stringify(call[1])
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: call[0], argumentsDelta: arguments_ }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: call[0], arguments: arguments_ } }
      const text = commentary.shift() ?? (holdFirst && this.round === 2 ? '已收到补充，正在检查。' : '')
      if (text) {
        yield { type: 'block-start', index: 1, blockType: 'text' }
        yield { type: 'text-delta', index: 1, text: text.slice(0, 1) }
        yield { type: 'text-delta', index: 1, text: text.slice(1) }
        yield { type: 'block-end', index: 1, block: { type: 'text', text } }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else {
      const text = reportOutputs.shift() ?? JSON.stringify(options.tools?.length ? { state: 'ready', summary: 'checked native tools' } : { role: 'text', reply: 'checked text role' })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}
afterEach(() => { skipTools = false; holdFirst = undefined; observed.length = 0; reportOutputs.length = 0; commentary.length = 0; for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
function configuration(role: string): ReasoningConfiguration {
  return { runtime: { version: 0, path: '', model: 'runtime-default', api_key_env: '' }, proxy: { mode: 'direct', url: '', no_proxy: '' },
    agent: { id: 'role-agent', version: 0, name: role, role, description: 'Role-specific duty', runtime: 'dsh', model: 'selected-role-model',
      agent_md: 'Configured agent instructions', enabled: true, skills: [], prompts: [] } }
}
it('sends an independent member question and claims the answer in the same DSH loop', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-peer-')); directories.push(directory)
  const adapter = new DshInProcess({ apiKey: () => undefined, sessionsDirectory: join(directory, 'sessions'), timeout_ms: 10000 })
  let live: LiveTurn | undefined, delivered: string | undefined
  const on_peer_text = vi.fn(() => true)
  skipTools = true
  reportOutputs.push('@Web 空列表？', '{"state":"blocked","summary":"@Web 最终报告？"}')
  const result = await adapter.run('executor', 'check', {}, new AbortController().signal, {
    ...configuration('executor'), on_peer_text, wait_for_peer: async () => {
      const ack = await live!.steer('空数组', undefined, { peer_question: true, original: '空数组' })
      delivered = (await ack.confirmation ?? ack).state
    } }, { directory, read_only: true, network_access: false, formal_worker: true, event() {}, request: async () => ({}) },
  turn => { live = turn })
  expect(result.output).toMatchObject({ state: 'blocked' })
  expect(on_peer_text).toHaveBeenCalledExactlyOnceWith('@Web 空列表？', result.thread_id, expect.any(String))
  expect(delivered).toBe('delivered')
  expect(observed).toHaveLength(2)
  expect(JSON.stringify(observed[1]?.messages)).toContain('空数组')
})
it('returns a task directory to the original DSH session across distinct step and assistant sequences', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-members-')); directories.push(directory)
  const adapter = new DshInProcess({ apiKey: () => undefined, sessionsDirectory: directory, timeout_ms: 10000 })
  const calls = vi.spyOn(adapter, 'run')
  const host = deliveryHost(adapter)
  try {
    const model = 'dsh-member-fixture'
    host.settings.saveRuntime('dsh', { expected_version: 0, path: '', model, api_key_env: '' }, deliveryIdentity())
    const { id, version, ...agent } = host.settings.agents().find(row => row.id === 'executor')!
    host.settings.saveAgent(id, { ...agent, runtime: 'dsh', model, expected_version: version }, deliveryIdentity())
    skipTools = true
    reportOutputs.push('{"response":{"action":"list_task_members"}}', '{"response":{"state":"blocked","summary":"等待接口资料"}}')
    const { task } = host.prepare()
    host.effects.start()
    await host.effects.idle()
    const detail = host.engine.taskGroup(task.id, task.owner)
    expect(calls.mock.calls.length, detail.task.blocker).toBe(2)
    expect(JSON.parse(calls.mock.calls[0]![1])).not.toHaveProperty('task_members')
    expect(JSON.parse(calls.mock.calls[1]![1]).task_members).toMatchObject([
      { step_id: 'build', contactable: false }, { step_id: 'verify', contactable: false },
    ])
    const result = calls.mock.results[0]!
    if (result.type !== 'return') throw new Error('Missing DSH adapter result')
    const first = await result.value
    const step = detail.events.find(event => event.type === 'native.session.turn')!.data.turn_id
    expect(step).toMatch(new RegExp('^' + first.thread_id + ':\\d+$'))
    expect(step).not.toBe(first.turn_id)
    expect(calls.mock.calls[1]![5]?.resumed_thread).toBe(first.thread_id)
    expect(JSON.stringify(observed[1]!.messages.findLast(row => row.role === 'user'))).toContain('task_members')
    expect(detail.task.blocker).toContain('等待接口资料')
  } finally { calls.mockRestore(); await host.close() }
})
it('mounts only the official DSH question tool for controller results and returns the answer to the same loop', async () => {
  const ask_user = vi.fn(async () => ({ answers: { scope: ['Only repack'] } }))
  reportOutputs.push('{"reply":"decision"}')
  const result = await new DshInProcess({ apiKey: () => undefined, timeout_ms: 10000 })
    .run('orchestrator', 'delivery', {}, new AbortController().signal, { ...configuration('orchestrator'), prompt_purpose: 'result', ask_user })
  expect(result.output).toEqual({ reply: 'decision' })
  expect(observed[0]?.tools?.map(tool => tool.name)).toEqual(['ask_user_question'])
  expect(ask_user).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ id: 'scope' })])
  expect(JSON.stringify(observed[1]?.messages)).toContain('Only repack')
})
it('requires DSH tool evidence on wrapped reports and retains it across original pages only within one dispatch', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-evidence-')); directories.push(directory)
  writeFileSync(join(directory, 'sample.ts'), 'role-marker')
  const event = vi.fn(), signal = new AbortController().signal
  const scope: NativeSession = { directory, scope_id: 'one', worker_tools: { scope_id: 'one' },
    read_only: false, network_access: true, event, request: async () => ({}) }
  const adapter = new DshInProcess({ apiKey: () => undefined, sessionsDirectory: join(directory, 'sessions'), timeout_ms: 10000 })
  const schema = extendHostEnvelope({ type: 'object', required: ['state'], properties: { state: { type: 'string' } } },
    [{ type: 'object', required: ['action'], properties: { action: { const: 'read_worker_originals' } } }]).schema
  const run = (session: NativeSession, response: object) => {
    reportOutputs.push(JSON.stringify({ response }))
    return adapter.run('executor', 'controlled', schema, signal, configuration('executor'), session)
  }
  const first = await run(scope, { action: 'read_worker_originals' })
  skipTools = true
  const page = { ...scope, resumed_thread: first.thread_id }
  expect((await run(page, { state: 'ready' })).output).toMatchObject({ response: { state: 'ready' } })
  await expect(run({ ...page, worker_tools: { scope_id: 'one' } }, { state: 'ready' })).rejects.toThrow('未成功执行工具')
  expect(event.mock.calls.filter(([type, data]) => type === 'native.tool' && data.status === 'completed')).toHaveLength(3)
})
it.each(['normalize', 'repair'])('uses program-first report %s in the real DSH loop without replaying tools', async mode => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-format-')); directories.push(directory)
  writeFileSync(join(directory, 'sample.ts'), 'role-marker')
  const chart = { type: 'chart', chart_type: 'bar', title: '数据', labels: ['零值', '未测试'], series: [{ name: '强度', values: [0, null] }] }
  const expected = { state: 'ready', summary: 'checked native tools', blocks: [chart] }
  if (mode === 'normalize') reportOutputs.push('```json\n' + JSON.stringify({ ...expected, blocks: JSON.stringify([chart]) }) + '\n```')
  else reportOutputs.push(JSON.stringify({ state: 'ready', blocks: [chart] }), JSON.stringify(expected))
  const schema = z.toJSONSchema(z.object({ state: z.enum(['ready', 'blocked', 'failed']), summary: z.string(), blocks: VisualBlocksSchema }).strict())
  const event = vi.fn()
  const result = await new DshInProcess({ apiKey: () => undefined, sessionsDirectory: join(directory, 'sessions'), timeout_ms: 10000 })
    .run('executor', 'Execute once.', schema, new AbortController().signal, configuration('executor'),
      { directory, read_only: false, network_access: true, event, request: async () => ({}) })
  expect(result.output).toEqual(expected)
  expect(observed).toHaveLength(mode === 'normalize' ? 4 : 5)
  if (mode === 'repair') expect(observed.at(-1)?.tools ?? []).toHaveLength(0)
  expect(event.mock.calls.filter(([type, value]) => type === 'native.tool' && value.status === 'completed')).toHaveLength(3)
})
it('publishes each committed DSH commentary once before any steering without exposing the tool or report', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-commentary-')); directories.push(directory)
  writeFileSync(join(directory, 'sample.ts'), 'role-marker')
  commentary.push('正在检查。', '正在检查。', '已完成 fixture-credential 的核验。')
  const updates = vi.fn()
  const result = await new DshInProcess({ apiKey: () => 'fixture-credential', sessionsDirectory: join(directory, 'sessions'), timeout_ms: 10000 })
    .run('analyst', 'original', {}, new AbortController().signal, { ...configuration('analyst'), on_progress: updates },
      { directory, read_only: false, network_access: false, event() {}, request: async () => ({}) })
  expect(result.output).toEqual({ state: 'ready', summary: 'checked native tools' })
  const rows = updates.mock.calls.map(([value]) => value)
  expect(rows.map(row => row.text)).toEqual(['正在检查。', '正在检查。', '已完成 [REDACTED] 的核验。'])
  expect(new Set(rows.map(row => row.message_id)).size).toBe(3)
  for (const row of rows) expect(row).toMatchObject({ kind: 'progress', state: 'completed', thread_id: result.thread_id, assistant_text: true })
  expect(JSON.stringify(rows)).not.toMatch(/fixture-credential|role-marker|checked native tools/)
})
it.each([true, false])('retains committed no-tool DSH text separately from the final report (report=%s)', async withReport => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-no-tool-')); directories.push(directory)
  const release = Promise.withResolvers<void>(), active = Promise.withResolvers<LiveTurn>()
  skipTools = true
  holdFirst = () => { holdFirst = undefined; return release.promise }
  reportOutputs.push('正在核对。', withReport ? '{"state":"blocked","summary":"缺少样品"}' : '你好！')
  const updates = vi.fn(), event = vi.fn()
  const run = new DshInProcess({ apiKey: () => undefined, sessionsDirectory: join(directory, 'sessions'), timeout_ms: 10000 })
    .run('analyst', 'original', {}, new AbortController().signal, { ...configuration('analyst'), on_progress: updates },
      { directory, formal_worker: true, read_only: true, network_access: false, event, request: async () => ({}) },
      turn => { if (turn) active.resolve(turn) })
  await vi.waitFor(() => expect(observed).toHaveLength(1))
  const delivery = await (await active.promise).steer('补充资料')
  release.resolve()
  if (withReport) await expect(run).resolves.toMatchObject({ output: { state: 'blocked', summary: '缺少样品' } })
  else await expect(run).rejects.toThrow('缺少最终结果')
  expect((await delivery.confirmation ?? delivery).state).toBe('delivered')
  expect(observed).toHaveLength(2)
  expect(event.mock.calls.map(([type]) => type)).not.toContain('report.format_correction')
  const rows = updates.mock.calls.map(([row]) => [row.kind, row.text])
  expect(rows).toEqual([['progress', '正在核对。'], ...withReport ? [] : [['native_message', '你好！']]])
})
it.each([true, false])('routes only a verified pending DSH peer answer alongside user guidance (matched=%s)', async matched => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-overlap-')); directories.push(directory)
  const release = Promise.withResolvers<void>(), active = Promise.withResolvers<LiveTurn>()
  skipTools = true
  holdFirst = () => { holdFirst = undefined; return release.promise }
  reportOutputs.push('正在核对。', '@Web 空列表返回 []。', '你好！')
  const on_progress = vi.fn(), on_peer_text = vi.fn(() => matched)
  const run = new DshInProcess({ apiKey: () => undefined, sessionsDirectory: join(directory, 'sessions'), timeout_ms: 10000 })
    .run('analyst', 'original', {}, new AbortController().signal, { ...configuration('analyst'), on_progress, on_peer_text },
      { directory, formal_worker: true, read_only: true, network_access: false, event() {}, request: async () => ({}) },
      turn => { if (turn) active.resolve(turn) })
  await vi.waitFor(() => expect(observed).toHaveLength(1))
  const turn = await active.promise
  const peer = await turn.steer('空列表？', undefined, { original: '空列表？', peer_question: true })
  const user = await turn.steer('你好')
  release.resolve()
  await expect(run).rejects.toThrow('缺少最终结果')
  for (const input of [user, peer]) expect((await input.confirmation ?? input).state).toBe('delivered')
  expect(on_peer_text).toHaveBeenCalledExactlyOnceWith('@Web 空列表返回 []。', turn.thread_id, expect.any(String), true)
  expect(observed).toHaveLength(matched ? 3 : 2)
  expect(on_progress.mock.calls.map(([row]) => [row.kind, row.text])).toEqual([
    ['progress', '正在核对。'], ['native_message', matched ? '你好！' : '@Web 空列表返回 []。'],
  ])
})
it.each(['member', 'user'])('uses the real DSH next-step inbox for %s input without restarting or replaying completed tools', async source => {
  let release!: () => void, ready!: (turn: LiveTurn) => void
  holdFirst = () => new Promise<void>(resolve => { release = resolve })
  const active = new Promise<LiveTurn>(resolve => { ready = resolve })
  const directory = mkdtempSync(join(tmpdir(), 'dsh-guidance-')); directories.push(directory)
  writeFileSync(join(directory, 'sample.ts'), 'role-marker')
  const events = vi.fn(), updates = vi.fn(), running = new DshInProcess({ apiKey: () => undefined, sessionsDirectory: join(directory, 'sessions'), timeout_ms: 10000 })
    .run('analyst', 'original', {}, new AbortController().signal, { ...configuration('analyst'), on_progress: updates },
      { directory, read_only: false, network_access: true, no_subagents: true, event: events, request: async () => ({}) }, turn => { if (turn) ready(turn) })
  const turn = await active
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  const delivery = await turn.steer('supplement-marker', undefined,
    source === 'member' ? { original: 'supplement-marker', peer_question: true } : undefined)
  expect(delivery.state).toBe('queued'); release()
  await expect(delivery.confirmation).resolves.toMatchObject({ state: 'delivered' })
  const result = await running
  expect(result.thread_id).toBe(turn.thread_id)
  expect(JSON.stringify(observed[1]?.messages)).toContain('supplement-marker')
  const messages = updates.mock.calls.map(([value]) => value)
  expect(messages.filter(value => value.kind === 'native_message'))
    .toEqual(source === 'member' ? [] : [expect.objectContaining({ text: '已收到补充，正在检查。' })])
  if (source === 'member') expect(messages).toContainEqual(expect.objectContaining({ kind: 'progress', text: '已收到补充，正在检查。' }))
  expect(observed).toHaveLength(4)
  expect(events.mock.calls.filter(([type]) => type === 'session.started')).toHaveLength(1)
})
it.each([...ROLES, '材料工程师'])('lets DSH act as %s through its official loop and native tools', async role => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-role-')); directories.push(directory)
  writeFileSync(join(directory, 'sample.ts'), 'role-marker')
  const event = vi.fn(), request = vi.fn(), signal = new AbortController().signal
  const probe = new PlanningProbe(directory, () => signal.throwIfAborted(), signal)
  const result = await new DshInProcess({ apiKey: () => undefined, sessionsDirectory: join(directory, 'sessions'), timeout_ms: 10000 })
    .run(role, 'Complete the role work', {}, signal, configuration(role), { directory, read_only: false, network_access: true,
      no_subagents: true, event, request, dsh_files: { check: path => probe.checkNativePath(path),
        pin: path => probe.authorizeNativeText(path, 1, undefined, false) } })
  expect(result.output).toMatchObject({ state: 'ready' }); expect(observed).toHaveLength(4)
  expect(observed.every(options => options.model === 'selected-role-model')).toBe(true)
  expect(JSON.stringify(observed[0]?.messages)).toContain(role)
  expect(JSON.stringify(observed[0]?.messages).includes('Role-specific duty')).toBe(role === 'orchestrator')
  const names = observed[0]?.tools?.map(tool => tool.name)
  expect(names).toEqual(expect.arrayContaining(['glob', 'grep', 'ask_user_question', 'web_fetch']))
  expect(names).not.toContain('request_user_input'); expect(names).not.toContain('spawn_agent')
  expect(readFileSync(join(directory, 'role.txt'), 'utf8')).toBe('native-role-result')
  expect(event.mock.calls.filter(([type, value]) => type === 'native.tool' && value.status === 'completed')).toHaveLength(3)
})

it.each([...ROLES, '材料工程师'])('retains a tool-free planning/diagnostic path for DSH role %s', async role => {
  const result = await new DshInProcess({ apiKey: () => undefined, timeout_ms: 10000 })
    .run(role, 'Text-only check', {}, new AbortController().signal, configuration(role))
  expect(result.output).toMatchObject({ reply: 'checked text role' }); expect(observed).toHaveLength(1)
  expect(observed[0]?.tools ?? []).toHaveLength(0)
})

it('submits only the current auxiliary instruction, schema and input through the DSH loop without tools or stored history', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-auxiliary-')); directories.push(directory)
  const sessions = join(directory, 'sessions')
  const adapter = new DshInProcess({ apiKey: () => undefined, sessionsDirectory: sessions, timeout_ms: 10000 })
  const config = configuration('orchestrator')
  config.context_protocol = 'private planning and approval protocol'
  config.agent.prompts = [{ id: 'private', name: 'private', content: 'private custom prompt' }]
  config.agent.skills = [{ id: 'skill', name: 'skill', content: 'private skill instructions' }]
  const cases = [
    { instruction: '仅翻译当前摘要。', input: 'The fixture is checking the first request.', maxTokens: 2048,
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      output: { text: '正在检查第一条请求。' } },
    { instruction: '整理本批记忆。', input: JSON.stringify({ originals: [{ seq: 23, content: '保留零值与未知值的区别。' }] }), maxTokens: 8192,
      schema: z.toJSONSchema(MemoryOutputSchema), output: { items: [{ category: 'constraint', text: '区分零值与未知值。', source_ids: [23] }] } },
  ]
  for (const [index, { instruction, input, schema, output, maxTokens }] of cases.entries()) {
    reportOutputs.push(JSON.stringify(output))
    const result = await adapter.run('orchestrator', input, schema, new AbortController().signal,
      { ...config, auxiliary_instruction: instruction, auxiliary_output_tokens: maxTokens })
    expect(result.output).toEqual(output)
    expect(observed).toHaveLength(index + 1)
    const request = observed[index]!
    expect(request.model).toBe(config.agent.model)
    expect(request.maxTokens).toBe(maxTokens)
    expect(request.tools ?? []).toHaveLength(0)
    expect(request.system).toBeUndefined()
    expect(request.messages.map(({ role, content }) => ({ role, content }))).toEqual([
      { role: 'system', content: [{ type: 'text', text: instruction + '\n只输出符合以下结构的 JSON。\n' + JSON.stringify(schema) }] },
      { role: 'user', content: [{ type: 'text', text: input }] },
    ])
  }
  expect(observed[1]?.sessionId).not.toBe(observed[0]?.sessionId)
  expect(existsSync(sessions)).toBe(false)
})
