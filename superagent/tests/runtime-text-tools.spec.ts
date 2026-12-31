/** Exercise final wire requests, including the real DSH registry and local MCP pipe; all models are doubles. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { listenForFetch } from './fixtures/http-listener.ts'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { DshInProcess } from '../src/executor/adapters/dsh-reasoner.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'
import { formattedRun, OutputFormat } from '../src/executor/adapters/output-format.ts'
import { extendHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'

const dirs: string[] = []
afterEach(() => {
  for (const directory of dirs.splice(0)) rmSync(directory, { recursive: true, force: true })
  vi.unstubAllEnvs()
})
const schema = { type: 'string', minLength: 1 }
const name = 'agents_read_progress', answer = '确认收到 **测试**'
function setup(runtime: ReasoningConfiguration['agent']['runtime']) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-message-'))
  dirs.push(directory)
  const execute = vi.fn(async (..._args: unknown[]) => ({ result: 'observed' }))
  const investigation = vi.fn(async () => { throw new Error('no investigation authority') })
  const event = vi.fn(), progress = vi.fn()
  const session: NativeSession = { directory, purpose: 'master_readonly', permission_mode: 'ask', no_subagents: true, read_only: true,
    network_access: false, event, request: async () => ({ decision: 'decline' }),
    investigation_tools: { identity: 'empty', definitions: [], execute: investigation, child() { throw Error() } },
    host_tools: { identity: 'sample', execute, definitions: [{ name, description: 'fixture',
      parameters: { type: 'object', properties: {}, additionalProperties: false } }] } }
  const config: ReasoningConfiguration = { prompt_purpose: 'task_message', output_mode: 'text',
    runtime: { version: 1, path: '', model: '', api_key_env: '' }, proxy: { mode: 'direct', url: '', no_proxy: '' },
    agent: { id: 'orchestrator', version: 1, role: 'orchestrator', name: 'fixture', description: '', enabled: true,
      runtime, model: '', agent_md: 'role fixture', skills: [], prompts: [] }, on_progress: progress }
  const options = { binary: process.execPath, directory, prefix: [resolve('tests/fixtures/runtime-text-tools.mjs'), runtime], timeout_ms: 10000 }
  return { options, config, session, execute, investigation, event, progress }
}

it.each(['codex_app_server', 'antigravity_cli', 'claude_cli'] as const)('%s uses native callback and returns a plain final exactly once', async runtime => {
  const h = setup(runtime)
  const adapter = runtime === 'codex_app_server' ? new CodexReasoner(h.options) :
    runtime === 'antigravity_cli' ? new AgyReasoner(h.options) : new NativeCli(runtime, h.options)
  const result = await adapter.run('orchestrator', 'fixture input', schema, new AbortController().signal, h.config, h.session)
  expect(result.output).toBe(answer)
  expect(h.investigation).not.toHaveBeenCalled()
  expect(h.execute).toHaveBeenCalledExactlyOnceWith(name, {}, 'native-id', result.thread_id)
  expect(h.progress.mock.calls.filter(([update]) => update.text === answer)).toHaveLength(1)
  expect(h.event.mock.calls.some(([type]) => type === 'report.format_correction')).toBe(false)
}, 15000)

it('does not accept a pending ACP tool as a one-shot grant on the MCP pipe', async () => {
  const h = setup('antigravity_cli')
  h.options.prefix.push('no-permission')
  await expect(new AgyReasoner(h.options).run('orchestrator', 'fixture input', schema, new AbortController().signal, h.config, h.session))
    .rejects.toThrow(/授权|回执/)
  expect(h.execute).not.toHaveBeenCalled()
}, 15000)

it('keeps a denied ACP permission request informational when using native MCP and plain text', async () => {
  const h = setup('antigravity_cli')
  h.options.prefix.push('deny')
  const result = await new AgyReasoner(h.options).run('orchestrator', 'fixture input', schema, new AbortController().signal, h.config, h.session)
  expect(result.native_output).toBe(false)
  expect(result.output).toBeTypeOf('string')
  expect(result.output).toContain('权限请求未获批准')
  expect(result.output).not.toContain('未授权的假结果')
  expect(h.event.mock.calls.some(([type]) => type === 'permission.rejected')).toBe(true)
  expect(h.event.mock.calls.some(([type]) => type === 'report.format_correction')).toBe(false)
  expect(h.execute).not.toHaveBeenCalled()
  expect(h.investigation).not.toHaveBeenCalled()
}, 15000)

it.each(['late-stdout', 'no-stdout'] as const)('requires a correlated Claude tool_use even when MCP arrives first (%s)', async scenario => {
  const h = setup('claude_cli')
  h.options.prefix.push(scenario)
  const adapter = new NativeCli('claude_cli', h.options)
  const invoke = adapter.run('orchestrator', 'fixture input', schema, new AbortController().signal, h.config, h.session)
  if (scenario === 'no-stdout') {
    await expect(invoke).rejects.toThrow('回执')
    expect(h.execute).not.toHaveBeenCalled()
  } else {
    expect((await invoke).output).toBe(answer)
    expect(h.execute).toHaveBeenCalledExactlyOnceWith(name, {}, 'native-id', 'fake-thread')
  }
}, 15000)

vi.mock('../src/executor/adapters/dsh-runtime.ts', async original => {
  const actual = await original<typeof import('../src/executor/adapters/dsh-runtime.ts')>()
  return { ...actual, mountDsh: async (ctx: any, entries: [string, object][]) => {
    await actual.mountDsh(ctx, entries.filter(([name]) => name !== 'dsh-llm-deepseek-api-key'))
    if (entries.some(([name]) => name === 'dsh-llm-deepseek-api-key')) ctx.llm.registerAdapter(['deepseek-official'], new FixtureAdapter())
  } }
})
class FixtureAdapter extends LlmAdapter {
  turns = 0
  providerInfo(id: string) { return { id, name: 'Fixture' } }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (!this.turns++) {
      const id = ToolCallId('dsh-id')
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: '{}' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: '{}' } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else {
      const text = JSON.stringify(options.messages.at(-1)).includes('observed') && !JSON.stringify(options).includes('JSON Schema') ? answer : 'missing'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}
it('runs a native DSH tool with the real registry and keeps the last text out of progress', async () => {
  const h = setup('dsh')
  h.config.agent.model = 'test-model'
  const adapter = new DshInProcess({ apiKey: () => 'fixture', sessionsDirectory: h.options.directory })
  const result = await adapter.run('orchestrator', 'fixture input', schema, new AbortController().signal, h.config, h.session)
  expect(h.execute).toHaveBeenCalledExactlyOnceWith(name, {}, 'dsh-id', result.thread_id)
  expect(result.output).toBe(answer)
  expect(h.investigation).not.toHaveBeenCalled()
  expect(h.progress.mock.calls.filter(([update]) => update.text === answer)).toHaveLength(0)
}, 15000)

it.each(['native', 'disabled', 'truncated', 'invalid'] as const)('routes API %s without executing body JSON, partial arguments or format repair', async mode => {
  const h = setup('provider_api'), packets: any[] = []
  const example = '{\n  "control": "resume"\n}'
  if (mode === 'disabled') {
    h.session.host_tools = undefined
    vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', '["provider_api:fixture"]')
  }
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    packets.push(JSON.parse(raw))
    res.setHeader('Content-Type', 'text/event-stream')
    const frame = (delta: object, finish_reason?: string) => 'data: ' + JSON.stringify({ id: 'chunk-' + packets.length,
      choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
    res.end((mode === 'disabled' || packets.length > 1 ? frame({ content: example }, 'stop') :
      frame({ content: '<think>internal</think>正在查阅。', tool_calls: [{ index: 0, id: 'native-', type: 'function', function: { name: 'agents_', arguments: '{' } }] }) +
      frame({ tool_calls: [{ index: 0, id: 'id', function: { name: 'read_progress', arguments: mode === 'invalid' ? '"extra":true}' : '}' } }] },
        mode === 'truncated' ? 'length' : 'tool_calls')) + 'data: [DONE]\n\n')
  })
  const port = await listenForFetch(server)
  h.config.runtime.path = 'http://127.0.0.1:' + port + '/v1'
  h.config.agent.model = 'fixture'
  try {
    const adapter = new ProviderReasoner({ apiKey: () => undefined })
    const invoke = adapter.run('orchestrator', example, schema, new AbortController().signal, h.config, h.session)
    if (mode === 'invalid' || mode === 'truncated') await expect(invoke).rejects.toThrow()
    else expect((await invoke).output).toBe(example)
    expect(packets).toHaveLength(mode === 'native' ? 2 : 1)
    expect(packets[0].response_format).toBeUndefined()
    expect(packets[0].messages[0].content).not.toContain('JSON Schema')
    if (mode === 'native') {
      expect(h.execute).toHaveBeenCalledExactlyOnceWith(name, {}, 'native-id', expect.any(String))
      expect(h.progress.mock.calls.filter(([update]) => update.kind !== 'thinking')).toMatchObject([[{ text: '正在查阅。', message_id: 'chunk-1' }]])
      expect(packets[1].messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'native-id', content: expect.stringContaining('observed') })
    } else expect(h.execute).not.toHaveBeenCalled()
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

it('does not use tool-free format repair to create legacy actions, control changes, or approvals', async () => {
  const action = { type: 'object', properties: { action: { const: 'request_team' } }, additionalProperties: false, required: ['action'] }
  const envelope = extendHostEnvelope({ type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'], additionalProperties: false }, [action])
  const submit = async (output: unknown) => ({ output, thread_id: 'thread', turn_id: 'turn' })
  for (const raw of ['{"response":{"action":"request_team","extra":1}}', '{"control":"approve_plan"}', '{"invite_planner":{}}', '{"reply":false}']) {
    const repair = vi.fn(() => submit('{"response":{"action":"request_team"}}'))
    await expect(formattedRun(envelope.schema, new AbortController().signal, 2000, undefined, undefined, () => submit(raw), repair)).rejects.toThrow()
    if (!raw.includes('reply')) expect(repair).not.toHaveBeenCalled()
  }
})

it('does not convert incomplete permission advice into a grant through correction', async () => {
  const h = setup('codex_app_server')
  const config = { ...h.config, prompt_purpose: 'permission_review' as const, output_mode: 'record' as const }
  const review = { type: 'object', required: ['decision'], properties: { decision: { enum: ['approve', 'ask', 'reject'] } } }
  const repair = vi.fn(async () => ({ output: { decision: 'approve' }, thread_id: 'thread', turn_id: 'other' }))
  await expect(formattedRun(review, new AbortController().signal, 2000, config, undefined,
    async () => ({ output: '{}', thread_id: 'thread', turn_id: 'turn' }), repair)).rejects.toThrow()
  expect(repair).not.toHaveBeenCalled()
})

it('only accepts nullable Codex transport placeholders for optional action parameters', () => {
  const action = { type: 'object', properties: { action: { type: 'string', const: 'dispatch' }, options: { type: 'object' } },
    required: ['action'], additionalProperties: false }
  const codex = new OutputFormat(action, true)
  expect(codex.read({ action: 'dispatch', options: null })).toEqual({ action: 'dispatch' })
  expect(() => new OutputFormat(action).read({ action: 'dispatch', options: null })).toThrow()
  for (const value of [{ action: 'dispatch', options: '{}' }, { action: 'dispatch', extra: null },
    { action: null }, '"{\\"action\\":\\"dispatch\\"}"']) expect(() => codex.read(value)).toThrow()
})
