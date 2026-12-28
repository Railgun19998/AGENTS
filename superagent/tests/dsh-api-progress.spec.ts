import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type RequestListener, type Server } from 'node:http'
import { listenForFetch } from './fixtures/http-listener.ts'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { DshInProcess, DshReasoner } from '../src/executor/adapters/dsh-reasoner.ts'
import type { SteeringDelivery } from '../src/executor/adapters/codex-reasoner.ts'
import { createDshWorkerProgress } from '../src/executor/adapters/dsh-worker.ts'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'
import { AgentsTools } from '../src/executor/adapters/dsh-runtime.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import type { ProgressBroadcast } from '../src/cluster/progress-broadcast.ts'

const fixture = vi.hoisted(() => ({ chunks: [] as any[], child: undefined as any, sent: [] as any[], realWorker: false }))
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>(), { EventEmitter } = await import('node:events')
  return { ...actual, fork: vi.fn((modulePath: string, _args: string[], options: any) => {
    if (fixture.realWorker) {
      // Launch the actual worker with only its model loop substituted in memory. No fixture files or provider calls.
      const bootstrap = `import { registerHooks } from 'node:module'; import { pathToFileURL } from 'node:url';
        registerHooks({ load(url, context, next) {
          if (url.endsWith('/dsh-reasoner.ts')) return {format:'module',shortCircuit:true,source:
            "export class DshInProcess { constructor(options,routePeer){this.options=options;this.routePeer=routePeer} async run(role,input,schema,signal,configuration,session,observe){" +
            "if(input==='peer'){observe({thread_id:'worker',turn_id:'worker:loop',delivery:'next_step'});" +
            "const matched=await this.routePeer('@Web '+this.options.apiKey(),'worker','one',true);" +
            "const other=await this.routePeer('@Other ok','worker','two',true);" +
            "observe(undefined);return {output:{matched,other},thread_id:'worker',turn_id:'worker:2'}}" +
            "if(input==='steering'){const done=Promise.withResolvers();observe({thread_id:'worker',turn_id:'worker:loop',delivery:'next_step'," +
            "steer:async text=>{const claim=Promise.withResolvers();setTimeout(()=>{claim.resolve({state:'delivered',code:'native_claimed',message:'claimed'});" +
            "setImmediate(()=>done.resolve(text))},10);return {state:'queued',code:'next_step_queued',message:'inserted',confirmation:claim.promise}}});" +
            "const received=await done.promise;observe(undefined);return {output:{received},thread_id:'worker',turn_id:'worker:1'}}" +
            "const key=this.options.apiKey();configuration.on_progress({kind:'thinking',text:'Review '+key.slice(0,12)});" +
            "await new Promise(resolve=>setTimeout(resolve,800));configuration.on_progress({kind:'thinking',text:key.slice(12)+' sk-test-secret {\\\"encryptedContent\\\":\\\"encrypted-private\\\"} done'});" +
            "return {output:{reply:'done'}}}}"};
          return next(url,context);
        }}); await import(pathToFileURL(${JSON.stringify(modulePath)}).href);`
      return actual.spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '--eval', bootstrap], options)
    }
    const child = Object.assign(new EventEmitter(), { connected: true, exitCode: null as number | null,
      stdout: { resume() {} }, stderr: { resume() {} }, send(message: any, callback?: (error: Error | null) => void) {
        fixture.sent.push(message); callback?.(null)
      } })
    fixture.child = child; return child
  }) }
})
// Exercise the official in-process Agent loop, replacing only the model transport.
vi.mock('../src/executor/adapters/dsh-runtime.ts', async original => {
  const actual = await original<typeof import('../src/executor/adapters/dsh-runtime.ts')>()
  return { ...actual, mountDsh: async (ctx: any, entries: [string, object][]) => {
    await actual.mountDsh(ctx, entries.filter(([name]) => name !== 'dsh-llm-deepseek-api-key'))
    if (entries.some(([name]) => name === 'dsh-llm-deepseek-api-key')) ctx.llm.registerAdapter(['deepseek-official'], new FixtureAdapter())
  } }
})
class FixtureAdapter extends LlmAdapter {
  providerInfo(id: string) { return { id, name: 'Fixture' } }
  async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    for (const chunk of fixture.chunks) yield chunk
    yield { type: 'block-start', index: 1, blockType: 'text' }
    yield { type: 'text-delta', index: 1, text: '{"reply":"done"}' }
    yield { type: 'block-end', index: 1, block: { type: 'text', text: '{"reply":"done"}' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}
const schema = { type: 'object', additionalProperties: false, properties: { reply: { type: 'string' } }, required: ['reply'] }
const key = 'fixture-current-api-credential'
const proxy = { mode: 'direct' as const, url: '', no_proxy: '' }
function configuration(path = '', runtime: ReasoningConfiguration['agent']['runtime'] = 'provider_api'): ReasoningConfiguration {
  return { runtime: { version: 0, path, model: 'fixture-model', api_key_env: '' }, proxy,
    agent: { id: 'analyst', role: 'analyst', name: 'Analyst', description: '', runtime, model: '', enabled: true, version: 0, agent_md: '', skills: [], prompts: [] } }
}
const servers: Server[] = []
afterEach(async () => {
  vi.useRealTimers(); vi.restoreAllMocks(); fixture.chunks = []; fixture.sent = []; fixture.realWorker = false
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
async function endpoint(handler: RequestListener) {
  const server = createServer(handler); servers.push(server)
  const port = await listenForFetch(server)
  return `http://127.0.0.1:${port}/v1`
}
async function body(req: Parameters<RequestListener>[0]) {
  const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString())
}
function event(delta: unknown, finish_reason: string | null = null, id = 'completion-1') {
  return { id, choices: [{ index: 0, delta, finish_reason }] }
}
const sse = (value: unknown) => `data: ${JSON.stringify(value)}\r\n\r\n`
const completed = (content: string, extra = {}) => ({ id: 'json-completion', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content, ...extra } }] })
function noSecrets(value: unknown) {
  const text = JSON.stringify(value)
  for (const secret of [key, 'sk-test-secret', 'encrypted-private', 'ghp_privatevalue', 'password-value']) expect(text).not.toContain(secret)
  expect(text).not.toContain('encryptedContent')
}

describe('DSH reasoning and child-process boundary', () => {
  it.each([true, false])('reads native deltas or committed blocks without duplicates (deltas=%s)', async streamed => {
    const text = `Review ${key} sk-test-secret {"encryptedContent":"encrypted-private"} safely.`
    fixture.chunks = [{ type: 'block-start', index: 0, blockType: 'reasoning' },
      ...streamed ? [{ type: 'reasoning-delta', index: 0, text: text.slice(0, 20) }, { type: 'reasoning-delta', index: 0, text: text.slice(20) }] : [],
      { type: 'block-end', index: 0, block: { type: 'reasoning', text } }]
    const updates: ProgressBroadcast[] = [], emit = vi.fn(), usage = vi.fn()
    const result = await new DshInProcess({ apiKey: () => key, timeout_ms: 10000 }).run('analyst', 'Check', schema,
      new AbortController().signal, { ...configuration('', 'dsh'), on_progress: update => updates.push(update as ProgressBroadcast),
        on_token_usage: usage, visible_output: { input_id: 'root', emit } })
    expect(result.output).toEqual({ reply: 'done' }); expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({ kind: 'thinking', text: expect.stringContaining('Review [REDACTED]'), thread_id: result.thread_id })
    noSecrets([updates, result]); expect(emit).not.toHaveBeenCalled()
  })

  it('buffers partial credentials across time windows, bounds updates and strips all native encrypted fields', async () => {
    vi.useFakeTimers()
    const sent: any[] = [], progress = createDshWorkerProgress(value => sent.push(value), key)
    progress.push({ kind: 'thinking', text: `Checking ${key.slice(0, 12)}` })
    await vi.advanceTimersByTimeAsync(750)
    expect(sent.map(value => value.update.text).join('')).toBe('Checking')
    progress.push({ kind: 'thinking', text: key.slice(12) + ' ghp_privatevalue password=password-value\n\n' })
    progress.push({ kind: 'thinking', text: '{"encryptedContent":"encrypted-private","ok":"safe"}', encryptedContent: 'encrypted-private' } as any)
    progress.close()
    noSecrets(sent); expect(JSON.stringify(sent)).toContain('[REDACTED]')
    const bounded: any[] = [], long = createDshWorkerProgress(value => bounded.push(value), key)
    long.push({ kind: 'thinking', text: 'x '.repeat(50000) }); long.close()
    expect(bounded[0].update.text.length).toBeLessThanOrEqual(8000); expect(bounded[0].update.truncated).toBe(true)
  })

  it('redacts in the actual owned worker before IPC and forwards to the parent callback', async () => {
    fixture.realWorker = true
    const updates: any[] = []
    const result = await new DshReasoner({ apiKey: () => key, timeout_ms: 10000 }).run('analyst', 'Check', schema,
      new AbortController().signal, { ...configuration('', 'dsh'), on_progress: update => updates.push(update) })
    expect(result.output).toEqual({ reply: 'done' }); noSecrets(updates)
    expect(updates.map(value => value.text).join(' ')).toContain('[REDACTED]')
  }, 15000)

  it('round-trips both inbox and claim receipts through an actual owned worker with a simulated Agent', async () => {
    fixture.realWorker = true
    const delivery = Promise.withResolvers<SteeringDelivery>()
    const result = await new DshReasoner({ apiKey: () => key, timeout_ms: 10000 }).run('analyst', 'steering', schema,
      new AbortController().signal, configuration('', 'dsh'), undefined, turn => {
        if (turn) delivery.resolve(turn.steer('runtime-guidance'))
      })
    expect(result.output).toEqual({ received: 'runtime-guidance' })
    const initial = await delivery.promise
    expect(initial.state).toBe('queued')
    await expect(initial.confirmation).resolves.toMatchObject({ state: 'delivered', code: 'native_claimed' })
    await expect(initial.late_confirmation).resolves.toBeUndefined()
  }, 15000)

  it('round-trips a redacted peer reply through the owning DSH worker and waits only for an exact match', async () => {
    fixture.realWorker = true
    const on_peer_text = vi.fn((text: string) => text.startsWith('@Web ')), wait_for_peer = vi.fn(async () => {})
    const result = await new DshReasoner({ apiKey: () => key, timeout_ms: 10000 }).run('analyst', 'peer', schema,
      new AbortController().signal, { ...configuration('', 'dsh'), on_peer_text, wait_for_peer })
    expect(result.output).toEqual({ matched: true, other: false })
    expect(on_peer_text.mock.calls).toEqual([['@Web [REDACTED]', 'worker', 'one', true], ['@Other ok', 'worker', 'two', true]])
    expect(wait_for_peer).toHaveBeenCalledOnce()
    noSecrets(on_peer_text.mock.calls)
  }, 15000)

  it('forwards display-only IPC to on_progress without serializing its callback or changing the result', async () => {
    const updates: any[] = [], visible = vi.fn(), activity = vi.fn()
    const running = new DshReasoner({ apiKey: () => key, timeout_ms: 3000 }).run('analyst', 'Check', schema,
      new AbortController().signal, { ...configuration('', 'dsh'), on_progress: update => { updates.push(update); throw new Error('display failure') },
        visible_output: { input_id: 'root', emit: visible } },
      { directory: process.cwd(), read_only: true, network_access: false, event() {}, activity, request: async () => ({}) })
    await vi.waitFor(() => expect(fixture.sent).toHaveLength(1))
    expect(fixture.sent[0].configuration.on_progress).toBeUndefined()
    expect(fixture.sent[0].timedWorker).toBe(true)
    expect(fixture.sent[0].session.activity).toBeUndefined()
    fixture.child.emit('message', { type: 'activity', runId: 'stale', kind: 'progress' })
    const progress = createDshWorkerProgress(value => fixture.child.emit('message', value), key)
    progress.push({ kind: 'thinking', text: key + ' safe summary' }); progress.close()
    expect(activity).not.toHaveBeenCalled()
    fixture.child.emit('message', { type: 'activity', runId: fixture.sent[0].runId, kind: 'progress' })
    expect(activity).toHaveBeenCalledExactlyOnceWith('progress')
    fixture.child.emit('message', { type: 'result', runId: fixture.sent[0].runId, result: { output: { reply: 'done' }, thread_id: 'native-thread' } })
    fixture.child.exitCode = 0; fixture.child.connected = false; fixture.child.emit('close', 0)
    expect((await running).output).toEqual({ reply: 'done' }); noSecrets(updates)
    expect(updates).toHaveLength(1); expect(visible).not.toHaveBeenCalled()
  })
})

describe('OpenAI compatible API, Ollama and LM Studio', () => {
  it.each(['provider_api', 'local_api_ollama', 'local_api_lmstudio'] as const)('streams independent and inline reasoning for %s before final JSON validation', async runtime => {
    const updates: any[] = [], usage = vi.fn(), visible = vi.fn(); let request: any, release!: () => void
    const url = await endpoint(async (req, res) => {
      request = await body(req); res.setHeader('Content-Type', 'text/event-stream')
      res.write(': keepalive\r\n\r\n' + sse(event({ role: 'assistant', reasoning_content: `Checking ${key.slice(0, 12)}` })))
      res.write(sse(event({ reasoning_content: key.slice(12) + ' safely. ' })))
      res.write(sse(event({ reasoning: 'Independent reasoning. ' })))
      await new Promise<void>(resolve => { release = resolve })
      for (const content of ['<thi', 'nk>内嵌思考 sk-test-', 'secret</th', 'ink>{"reply":', '"done"}']) res.write(sse(event({ content })))
      res.end(sse(event({}, 'stop')) + sse({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 4 } }) + 'data: [DONE]\r\n\r\n')
    })
    const pending = new ProviderReasoner({ apiKey: () => key }).run('analyst', 'Check', schema, new AbortController().signal,
      { ...configuration(url, runtime), on_progress: update => updates.push(update), on_token_usage: usage,
        visible_output: { input_id: 'root', emit: visible } })
    try {
      await vi.waitFor(() => expect(updates.length).toBeGreaterThan(0), { timeout: 2500 })
      noSecrets(updates); expect(request.stream).toBe(true)
    } finally { release?.() }
    expect((await pending).output).toEqual({ reply: 'done' })
    const thinking = updates.map(value => value.text).join(' ')
    expect(thinking).toContain('Independent reasoning.'); expect(thinking).toContain('内嵌思考')
    noSecrets(updates); expect(visible).not.toHaveBeenCalled(); expect(usage).toHaveBeenCalledTimes(1)
  })

  it('decodes UTF-8 and SSE records split at every byte, including multiline data and EOF without DONE', async () => {
    const updates: any[] = []
    const url = await endpoint(async (_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream')
      const records = 'event: message\r\n' + sse(event({ content: '<think>中文思考</think>{"reply":"中文"}' })).replace(',"choices"', ',\r\ndata: "choices"')
        + sse(event({}, 'stop')).trimEnd()
      for (const byte of Buffer.from(records)) res.write(Buffer.from([byte]))
      res.end()
    })
    const result = await new ProviderReasoner({ apiKey: () => key }).run('analyst', 'Check', schema, new AbortController().signal,
      { ...configuration(url), on_progress: update => updates.push(update) })
    expect(result.output).toEqual({ reply: '中文' }); expect(updates.map(value => value.text).join('')).toBe('中文思考')
  })

  it.each(['missing', 'mislabelled'] as const)('detects %s stream content types without losing JSON compatibility', async mode => {
    const updates: any[] = []
    const url = await endpoint((_req, res) => {
      if (mode === 'mislabelled') { res.setHeader('Content-Type', 'text/event-stream'); res.end(JSON.stringify(completed('<think>JSON thought</think>{"reply":"done"}'))) }
      else { res.write('da'); res.end('ta: ' + JSON.stringify(event({ content: '<think>SSE thought</think>{"reply":"done"}' }, 'stop')) + '\n\n') }
    })
    const result = await new ProviderReasoner({ apiKey: () => key }).run('analyst', 'Check', schema, new AbortController().signal,
      { ...configuration(url), on_progress: update => updates.push(update) })
    expect(result.output).toEqual({ reply: 'done' }); expect(updates).toHaveLength(1)
  })

  it('retains original reasoning, content and assembled call IDs for the next tool round', async () => {
    const requests: any[] = [], updates: any[] = [], eventLog = vi.fn(), activity = vi.fn()
    const execute = vi.fn(async () => ({ isError: false, value: { checked: true } })), close = vi.fn()
    vi.spyOn(AgentsTools, 'create').mockResolvedValue({ schemas: () => [{ name: 'inspect', description: 'inspect',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }], execute, close } as any)
    const url = await endpoint(async (req, res) => {
      requests.push(await body(req)); res.setHeader('Content-Type', 'text/event-stream')
      if (requests.length === 1) res.end(sse(event({ role: 'assistant', reasoning_content: 'original thought', reasoning: 'original reasoning',
        content: '<think>inline original</think>', tool_calls: [{ index: 0, id: 'call-', type: 'function', function: { name: 'ins', arguments: '{"path":' } }] }))
        + sse(event({ tool_calls: [{ index: 0, id: 'one', function: { name: 'pect', arguments: '"sample"}' } }] }, 'tool_calls')) + 'data: [DONE]\n\n')
      else res.end(sse(event({ content: '<think>final thought</think>{"reply":"done"}' }, 'stop', 'completion-2')) + 'data: [DONE]\n\n')
    })
    const result = await new ProviderReasoner({ apiKey: () => key }).run('analyst', 'Check', schema, new AbortController().signal,
      { ...configuration(url), on_progress: update => updates.push(update) },
      { directory: process.cwd(), read_only: true, network_access: false, event: eventLog, activity, request: async () => ({}) })
    expect(activity).toHaveBeenCalledWith('progress')
    expect(activity).toHaveBeenLastCalledWith('report')
    expect(JSON.stringify(activity.mock.calls)).not.toContain('thought')
    expect(result.output).toEqual({ reply: 'done' }); expect(execute).toHaveBeenCalledExactlyOnceWith('call-one', 'inspect', { path: 'sample' })
    expect(requests[1].messages[2]).toEqual({ role: 'assistant', content: '<think>inline original</think>', reasoning_content: 'original thought', reasoning: 'original reasoning',
      tool_calls: [{ id: 'call-one', type: 'function', function: { name: 'inspect', arguments: '{"path":"sample"}' } }] })
    expect(requests[1].messages[3]).toMatchObject({ role: 'tool', tool_call_id: 'call-one' })
    expect(JSON.stringify(eventLog.mock.calls)).not.toContain('thought'); expect(close).toHaveBeenCalledTimes(1)
  })

  it('supports a JSON-only server and excludes think frames from visible output and format correction', async () => {
    const requests: any[] = [], updates: any[] = [], visible = vi.fn()
    const frame = '<agents-message>' + JSON.stringify({ action: 'emit_user_message', id: 'private', reply_to_input_id: 'root', text: 'private thought', completes_input: false }) + '</agents-message>'
    const url = await endpoint(async (req, res) => {
      requests.push(await body(req))
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(completed(requests.length === 1 ? `<think>${frame} ${key}</think>{"reply":5}` : '<think>correction reasoning</think>{"reply":"done"}',
        { reasoning_content: 'JSON reasoning_content', reasoning: 'JSON reasoning', encryptedContent: 'encrypted-private' })))
    })
    const result = await new ProviderReasoner({ apiKey: () => key }).run('analyst', 'Check', schema, new AbortController().signal,
      { ...configuration(url), on_progress: update => updates.push(update), visible_output: { input_id: 'root', emit: visible } })
    expect(result.output).toEqual({ reply: 'done' }); expect(requests).toHaveLength(2)
    expect(requests[1].messages[2]).toEqual({ role: 'assistant', content: '{"reply":5}' })
    expect(JSON.stringify(requests[1].messages.at(-1))).not.toContain('private thought')
    expect(visible).not.toHaveBeenCalled(); noSecrets([result, updates])
    expect(updates.map(value => value.text).join(' ')).toContain('JSON reasoning')
  })

  it('never executes a partially streamed tool call when cancelled', async () => {
    const execute = vi.fn(), close = vi.fn(); let started = false
    vi.spyOn(AgentsTools, 'create').mockResolvedValue({ schemas: () => [{ name: 'inspect', parameters: { type: 'object' } }], execute, close } as any)
    const url = await endpoint((_req, res) => {
      res.setHeader('Content-Type', 'text/event-stream'); started = true
      res.write(sse(event({ tool_calls: [{ index: 0, id: 'partial', type: 'function', function: { name: 'inspect', arguments: '{' } }] })))
    })
    const abort = new AbortController(), pending = new ProviderReasoner({ apiKey: () => key }).run('analyst', 'Check', schema, abort.signal,
      configuration(url), { directory: process.cwd(), read_only: true, network_access: false, event() {}, request: async () => ({}) })
    const failed = expect(pending).rejects.toThrow('取消')
    await vi.waitFor(() => expect(started).toBe(true)); abort.abort(); await failed
    expect(execute).not.toHaveBeenCalled(); expect(close).toHaveBeenCalledTimes(1)
  })

  it.each(['cancel', 'timeout', 'size', 'truncated', 'malformed', 'provider-error'] as const)('preserves %s failure semantics without replaying a stream', async mode => {
    let requests = 0
    const url = await endpoint((_req, res) => {
      requests++; res.setHeader('Content-Type', 'text/event-stream')
      res.write(sse(event({ reasoning_content: 'Thinking safely. ' })))
      if (mode === 'size') res.end(sse(event({ content: 'x'.repeat(4 * 1024 * 1024) })))
      else if (mode === 'truncated') res.end(sse(event({ content: '{"reply":"done"}' })))
      else if (mode === 'malformed') res.end('data: not-json\n\n')
      else if (mode === 'provider-error') res.end(sse({ error: { message: key } }))
    })
    const abort = new AbortController(), updates: any[] = []
    const pending = new ProviderReasoner({ apiKey: () => key, timeout_ms: mode === 'timeout' ? 100 : 5000 }).run('analyst', 'Check', schema,
      abort.signal, { ...configuration(url), on_progress: update => updates.push(update) })
    const failed = expect(pending).rejects.toThrow(mode === 'size' ? '响应超过限制' : mode === 'cancel' ? '取消' : '模型 API')
    if (mode === 'cancel') { await vi.waitFor(() => expect(requests).toBe(1)); abort.abort() }
    await failed; expect(requests).toBe(1); noSecrets(updates)
  })
})
