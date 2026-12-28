import { afterEach, expect, it, vi } from 'vitest'
import { createServer, type Server, type RequestListener } from 'node:http'
import { listenForFetch } from './fixtures/http-listener.ts'
import { enableRuntimePool, bindRuntime } from '../src/cluster/runtime-pool.ts'
import { ProviderReasoner, providerModels } from '../src/executor/adapters/provider-reasoner.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import type { LiveTurn } from '../src/executor/adapters/codex-reasoner.ts'
import { visibleReasoner } from '../src/executor/adapters/visible-output.ts'

let server: Server | undefined
afterEach(async () => { server?.closeAllConnections(); if (server) await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined })
const proxy = { mode: 'direct' as const, url: '', no_proxy: '' }
const schema = { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'] }
const completion = (output: unknown) => ({ id: 'supplier-completion-id', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(output) } }] })
it.each(['controller', 'worker'])('uses native API questions without treating the answer as execution evidence (%s)', async mode => {
  const requests: any[] = []
  const url = await endpoint(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString()))
    res.end(JSON.stringify(requests.length === 1 ? { id: 'question', choices: [{ finish_reason: 'tool_calls', message: {
      role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'choice', function: { name: 'request_user_input',
        arguments: JSON.stringify({ questions: [{ id: 'decision', question: 'Continue?' }] }) } }],
    } }] } : completion(mode === 'worker' ? { state: 'ready' } : { reply: 'received' })))
  })
  const ask_user = vi.fn(async () => ({ answers: { decision: ['Repack'] } }))
  const adapter = new ProviderReasoner({ apiKey: () => 'fixture' })
  if (mode === 'controller') {
    const result = await adapter.run('orchestrator', 'delivery', schema, new AbortController().signal,
      { ...configuration(url), ask_user, prompt_purpose: 'result' })
    expect(requests[0].tools.map((tool: any) => tool.function.name)).toEqual(['request_user_input'])
    expect(result.output).toEqual({ reply: 'received' })
    expect(ask_user).toHaveBeenCalledExactlyOnceWith([{ id: 'decision', question: 'Continue?' }])
  } else {
    const request = vi.fn(async () => ({ answers: { decision: { answers: ['Repack'] } } }))
    await expect(adapter.run('executor', 'work', {}, new AbortController().signal, configuration(url), {
      directory: process.cwd(), read_only: true, network_access: false, formal_worker: true, event: () => {}, request,
    })).rejects.toThrow('没有成功执行任何工具')
    expect(request).toHaveBeenCalledExactlyOnceWith('item/tool/requestUserInput', { questions: [{ id: 'decision', question: 'Continue?' }] })
  }
  expect(requests).toHaveLength(2)
  const receipt = requests[1].messages.at(-1)
  expect(receipt).toMatchObject({ role: 'tool', tool_call_id: 'choice' })
  expect(JSON.parse(receipt.content)).toMatchObject({ value: { answers: { decision: ['Repack'] } } })
})
it('keeps an HTTP connection across calls and separates a changed credential', async () => {
  const sockets: unknown[] = [], owner = {}, pool = enableRuntimePool(owner)
  const url = await endpoint(async (req, res) => {
    sockets.push(req.socket)
    for await (const _ of req) { /* drain */ }
    res.end(JSON.stringify(completion({ reply: 'ok' })))
  })
  const settings = configuration(url)
  bindRuntime(owner, settings, 'chat', 'http')
  let key = 'one'
  const adapter = new ProviderReasoner({ apiKey: () => key })
  const run = async () => {
    await adapter.run('orchestrator', 'hello', schema, new AbortController().signal, settings)
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  try {
    await run(); await run()
    key = 'two'; await run()
    expect(sockets).toHaveLength(3)
    expect(sockets[0]).toBe(sockets[1])
    expect(sockets[1]).not.toBe(sockets[2])
  } finally { await pool.close() }
})

it('continues a strict JSON intermediate action inside the same API history instead of restarting the business call', async () => {
  const requests: any[] = [], emit = vi.fn(), action = { action: 'emit_user_message', id: 'hello', reply_to_input_id: 'root', text: '你好。', completes_input: false }
  const url = await endpoint(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString()))
    res.end(JSON.stringify(completion(requests.length === 1 ? action : { reply: 'final result' })))
  })
  const config = { ...configuration(url), visible_output: { input_id: 'root', emit } }
  const adapter = new ProviderReasoner({ apiKey: () => 'fixture' }), run = vi.spyOn(adapter, 'run')
  const result = await visibleReasoner(adapter).run('orchestrator', 'original goal', schema, new AbortController().signal, config)
  expect(result.output).toEqual({ reply: 'final result' }); expect(emit).toHaveBeenCalledTimes(1); expect(run).toHaveBeenCalledTimes(1)
  expect(requests).toHaveLength(2); expect(requests[1].messages).toHaveLength(4)
  expect(JSON.parse(requests[1].messages[2].content)).toEqual(action)
  expect(requests.every(request => request.stream === true)).toBe(true)
})
it.each(['plan', 'task_message'] as const)('sends image bytes and labelled PDF pages in %s and reports a rejecting model without retry', async purpose => {
  let captured: any, count = 0, reject = false
  const url = await endpoint(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    captured = JSON.parse(Buffer.concat(chunks).toString()); count++
    res.statusCode = reject ? 400 : 200; res.end(JSON.stringify(reject ? {} : completion({ reply: 'seen' })))
  })
  const config = configuration(url)
  config.prompt_purpose = purpose; config.mode = 'plan'
  config.attachments = [{ id: 'scan', name: 'scan.pdf', media_type: 'application/pdf', bytes: 1, sha256: 'hash', created_at: '', kind: 'pdf', data: 'cGRm',
    pages: [{ page: 1, data: 'aW1hZ2UtMQ==', width: 100, height: 100, text: '' }, { page: 2, data: 'aW1hZ2UtMg==', width: 100, height: 100, text: '' }] }]
  const adapter = new ProviderReasoner({ apiKey: () => 'fixture' })
  await adapter.run('orchestrator', '识别扫描件', schema, new AbortController().signal, config)
  expect(captured.messages[1].content).toHaveLength(3)
  expect(captured.model).toBe('user-selected-model')
  expect(captured.tools).toBeUndefined()
  expect(captured.messages[1].content[0].text).toContain('scan.pdf · 第 2 页')
  expect(captured.messages[1].content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2UtMQ==' } })
  reject = true
  await expect(adapter.run('orchestrator', '识别扫描件', schema, new AbortController().signal, config)).rejects.toThrow('拒绝图片 / PDF 页面输入')
  expect(count).toBe(2)
})
it('keeps later image guidance out of the text-only context limit in a planning call', async () => {
  let captured: any, count = 0, active: LiveTurn | undefined
  const url = await endpoint(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    captured = JSON.parse(Buffer.concat(chunks).toString()); count++
    if (count === 1) await new Promise(yes => setTimeout(yes, 100))
    res.end(JSON.stringify(completion({ reply: 'seen' })))
  })
  const config = configuration(url); config.prompt_purpose = 'plan'; config.mode = 'plan'
  const running = new ProviderReasoner({ apiKey: () => 'fixture' }).run('orchestrator', 'Start planning', schema, new AbortController().signal, config, undefined,
    turn => { if (turn) active = turn })
  await vi.waitFor(() => expect(active).toBeDefined())
  const data = Buffer.alloc(2 * 1024 * 1024, 1).toString('base64')
  const delivery = await active!.steer('Read the added image', [{ id: 'late', name: 'late.png', kind: 'image', media_type: 'image/png', data,
    bytes: 2 * 1024 * 1024, sha256: 'hash', created_at: '' }])
  await expect(delivery.confirmation).resolves.toMatchObject({ state: 'delivered' })
  await expect(running).resolves.toMatchObject({ output: { reply: 'seen' } })
  expect(count).toBe(2)
  expect(captured.messages.at(-1).content[1].image_url.url).toBe('data:image/png;base64,' + data)
  expect(captured.tools).toBeUndefined()
})
async function endpoint(handler: RequestListener) {
  server = createServer(handler)
  const port = await listenForFetch(server)
  return `http://127.0.0.1:${port}/custom/v1/`
}
function configuration(path: string): ReasoningConfiguration {
  return { proxy, runtime: { path, model: 'runtime-model', api_key_env: 'FIXTURE_KEY', version: 1 }, mode: 'agent', context_protocol: '保留历史引用',
    agent: { id: 'orchestrator', role: 'orchestrator', name: '总控', description: '', enabled: true, version: 1, runtime: 'provider_api', model: 'user-selected-model',
      agent_md: '自定义总控说明', skills: [{ id: 's', name: '来源', content: '保留证据' }], prompts: [{ id: 'p', name: '语言', content: '使用中文' }] } }
}
it('uses advertised API effort capabilities and keeps missing metadata unknown', async () => {
  const url = await endpoint((_req, res) => res.end(JSON.stringify({ data: [{ id: 'adjustable', supported_reasoning_efforts: ['low', 'high'] },
    { id: 'fixed', supported_reasoning_efforts: [] }, { id: 'unknown' }] })))
  const result = await providerModels(configuration(url).runtime, proxy, 'fixture')
  expect(result.models.map(model => model.reasoning_status)).toEqual(['supported', 'unsupported', 'unknown'])
  expect(result.models[0]!.reasoning_efforts!.map(effort => effort.id)).toEqual(['low', 'high'])
})
it('reads DeepSeek model effort levels and defaults from the native models response', async () => {
  const url = await endpoint((_req, res) => res.end(JSON.stringify({ data: [
    { id: 'deepseek-flash', effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' } },
    { id: 'deepseek-v4-pro', effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' } },
  ] })))
  const result = await providerModels(configuration(url).runtime, proxy, 'fixture')
  for (const model of result.models) {
    expect(model.reasoning_status).toBe('supported')
    expect(model.reasoning_efforts!.map(effort => effort.id)).toEqual(['low', 'high', 'max'])
    expect(model.default_reasoning_effort).toBe('high')
  }
})
it('prefers native effort metadata and excludes invalid levels or unadvertised defaults', async () => {
  const url = await endpoint((_req, res) => res.end(JSON.stringify({ data: [
    { id: 'fixed', effort: { supported_levels: [] }, supported_reasoning_efforts: ['high'] },
    { id: 'broken', effort: { supported_levels: ['high', null], default_level: 'high' } },
    { id: 'stale-default', effort: { supported_levels: ['low', 'high'], default_level: 'max' } },
  ] })))
  const result = await providerModels(configuration(url).runtime, proxy, 'fixture')
  expect(result.models.map(model => model.reasoning_status)).toEqual(['unsupported', 'unknown', 'supported'])
  for (const model of result.models) expect(model.default_reasoning_effort).toBeUndefined()
})
it('keeps custom routing descriptions out of model instructions', async () => {
  let instructions = ''
  const url = await endpoint(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    instructions = JSON.parse(Buffer.concat(chunks).toString()).messages[0].content
    res.end(JSON.stringify(completion({ reply: 'ready' })))
  })
  const config = configuration(url)
  Object.assign(config.agent, { role: '材料核查', description: '核对实验温度与数据来源', agent_md: '保留原始记录' })
  await new ProviderReasoner({ apiKey: () => 'fixture' }).run('材料核查', '核查', schema, new AbortController().signal, config)
  for (const text of ['保留原始记录', '用户沟通与决策确认由总控负责']) expect(instructions).toContain(text)
  expect(instructions).not.toContain('核对实验温度与数据来源')
})
it('uses the chosen endpoint, key and arbitrary Agent model with instructions, JSON mode and no native tools', async () => {
  let request: any, authorization: string | undefined, path: string | undefined
  const reply = '## 核查进度\n\n**验收通过**，正式交付暂缓。\n\n- 已核验 `demo.md`'
  const url = await endpoint(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    request = JSON.parse(Buffer.concat(chunks).toString()); authorization = req.headers.authorization; path = req.url
    res.end(JSON.stringify(completion({ reply })))
  })
  const config = configuration(url), adapter = new ProviderReasoner({ apiKey: () => 'fixture-secret' }); config.agent.reasoning_effort = 'high'
  const result = await adapter.run('orchestrator', '用户原文', schema, new AbortController().signal, config)
  expect(path).toBe('/custom/v1/chat/completions'); expect(authorization).toBe('Bearer fixture-secret')
  expect(request).toMatchObject({ model: 'user-selected-model', reasoning_effort: 'high', response_format: { type: 'json_object' }, stream: true })
  expect(request.tools).toBeUndefined(); expect(request.messages[1]).toEqual({ role: 'user', content: '用户原文' })
  for (const text of ['自定义总控说明', '保留证据', '使用中文', '保留历史引用', 'JSON Schema', '普通 Agent 模式']) expect(request.messages[0].content).toContain(text)
  expect(request.messages[0].content).toContain('不在 JSON 外添加 Markdown 围栏')
  expect(request.messages[0].content).toContain('正文字符串可按需使用 Markdown')
  expect(JSON.stringify([request, config, result])).not.toContain('fixture-secret')
  expect(result).toMatchObject({ output: { reply }, turn_id: 'supplier-completion-id' })
  expect(result.thread_id).toMatch(/^api-/); expect(adapter.supportsSteering).toBe(true)
})
it('inherits the runtime model only when the Agent model is blank, without inventing a provider default', async () => {
  let model = ''
  const url = await endpoint(async (req, res) => { const chunks = []; for await (const chunk of req) chunks.push(chunk); model = JSON.parse(Buffer.concat(chunks).toString()).model; res.end(JSON.stringify(completion({ reply: 'ready' }))) })
  const config = configuration(url); config.agent.model = ''
  const adapter = new ProviderReasoner({ apiKey: () => 'fixture' })
  await adapter.run('orchestrator', 'test', schema, new AbortController().signal, config)
  expect(model).toBe('runtime-model')
  config.runtime.model = ''
  await expect(adapter.run('orchestrator', 'test', schema, new AbortController().signal, config)).rejects.toThrow('请先配置')
})
it.each([
  { ...completion({ reply: 'ready' }), choices: [{ finish_reason: 'length', message: { content: '{"reply":"partial"}' } }] },
  { ...completion({ reply: 'ready' }), choices: [{ finish_reason: 'stop', message: { content: '{"reply":"ready"}', tool_calls: [{ id: 'forged-tool' }] } }] },
])('rejects incomplete or tool-bearing output without retrying', async response => {
  let requests = 0
  const url = await endpoint((_req, res) => { requests++; res.end(JSON.stringify(response)) })
  await expect(new ProviderReasoner({ apiKey: () => 'fixture' }).run('orchestrator', 'test', schema, new AbortController().signal, configuration(url))).rejects.toThrow('模型 API')
  expect(requests).toBe(1)
})
it.each(['  ', 'not JSON', '[]', '{"reply":5}', '{}'])('corrects invalid text output %j using the same model and original context', async content => {
  const requests: any[] = [], usage = vi.fn()
  const url = await endpoint(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString()))
    const result = completion({ reply: 'corrected' })
    result.id = `completion-${requests.length}`
    if (requests.length === 1) result.choices[0]!.message.content = content
    res.end(JSON.stringify({ ...result, usage: { prompt_tokens: 20, completion_tokens: 5 } }))
  })
  const config = configuration(url); config.on_token_usage = usage
  const result = await new ProviderReasoner({ apiKey: () => 'fixture' }).run('orchestrator', '原始目标', schema, new AbortController().signal, config)
  expect(result.output).toEqual({ reply: 'corrected' }); expect(result.turn_id).toBe('completion-2')
  expect(requests).toHaveLength(2)
  expect(requests[1].messages.slice(0, 2)).toEqual(requests[0].messages)
  expect(requests[1].messages.at(-1).content).toContain('校验')
  expect(requests.every(body => body.model === 'user-selected-model' && !body.tools && body.response_format.type === 'json_object')).toBe(true)
  expect(usage).toHaveBeenCalledTimes(2)
  expect(new Set(usage.mock.calls.map(([value]) => value.id)).size).toBe(2)
})
it('validates nested anyOf, array members and unknown fields instead of accepting parseable JSON', async () => {
  let requests = 0
  const strictSchema = { type: 'object', additionalProperties: false, properties: { response: { anyOf: [
    { type: 'object', additionalProperties: false, properties: { steps: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } } }, required: ['steps'] },
    { type: 'object', additionalProperties: false, properties: { reply: { type: 'string', minLength: 1 } }, required: ['reply'] },
  ] } }, required: ['response'] }
  const outputs = [{ response: 'not an encoded object' }, { response: { steps: ['valid', 7], extra: true } }, { response: { reply: 'corrected' } }]
  const url = await endpoint((_req, res) => res.end(JSON.stringify(completion(outputs[requests++]))))
  const result = await new ProviderReasoner({ apiKey: () => 'fixture' }).run('orchestrator', 'test', strictSchema, new AbortController().signal, configuration(url))
  expect(requests).toBe(3); expect(result.output).toEqual(outputs[2])
})
it('stops after three invalid outputs and redacts secrets from correction history and diagnostics', async () => {
  const requests: any[] = []
  const strictSchema = { ...schema, additionalProperties: false }
  const url = await endpoint(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString()))
    res.end(JSON.stringify(completion({ reply: 5, 'fixture-secret': 'fixture-secret' })))
  })
  const error = await new ProviderReasoner({ apiKey: () => 'fixture-secret' }).run('orchestrator', 'test', strictSchema, new AbortController().signal, configuration(url)).catch(error => error)
  expect(error.message).toContain('结构化输出校验失败'); expect(error.message).toContain('3')
  expect(requests).toHaveLength(3)
  expect(JSON.stringify(requests)).not.toContain('fixture-secret'); expect(error.message).not.toContain('fixture-secret')
})
it('keeps cancellation and the original timeout active during format correction', async () => {
  let requests = 0
  const url = await endpoint((_req, res) => { requests++; if (requests % 2) res.end(JSON.stringify(completion({ reply: 5 }))) })
  const abort = new AbortController()
  const pending = new ProviderReasoner({ apiKey: () => 'fixture' }).run('orchestrator', 'test', schema, abort.signal, configuration(url)).catch(error => error)
  try { await vi.waitFor(() => expect(requests).toBe(2)) } finally { abort.abort() }
  expect((await pending).message).toContain('已取消')
  await expect(new ProviderReasoner({ apiKey: () => 'fixture', timeout_ms: 150 }).run('orchestrator', 'test', schema, new AbortController().signal, configuration(url))).rejects.toThrow('超时')
  expect(requests).toBe(4)
})
it('redacts provider failures, rejects redirects and never forwards the secret to a redirected endpoint', async () => {
  let forwarded = false
  const url = await endpoint((req, res) => {
    if (req.url === '/leak') { forwarded = true; res.end('fixture-secret'); return }
    res.writeHead(302, { location: '/leak' }); res.end('fixture-secret')
  })
  const error = await new ProviderReasoner({ apiKey: () => 'fixture-secret' }).run('orchestrator', 'test', schema, new AbortController().signal, configuration(url)).catch(error => error)
  expect(error.message).not.toContain('fixture-secret'); expect(forwarded).toBe(false)
})
it.each([401, 402, 429, 500])('reports HTTP %i without exposing the response body or retrying', async status => {
  let requests = 0
  const url = await endpoint((_req, res) => { requests++; res.writeHead(status); res.end('fixture-secret private-provider-diagnostic') })
  const error = await new ProviderReasoner({ apiKey: () => 'fixture-secret' }).run('orchestrator', 'test', schema, new AbortController().signal, configuration(url)).catch(error => error)
  expect(error.message).toContain('模型 API'); expect(error.message).not.toContain('fixture-secret'); expect(error.message).not.toContain('private-provider-diagnostic'); expect(requests).toBe(1)
})
it('cancels a pending HTTP request and times out without retries', async () => {
  let requests = 0
  const abort = new AbortController()
  const url = await endpoint(() => { if (++requests === 1) abort.abort() })
  const adapter = new ProviderReasoner({ apiKey: () => 'fixture', timeout_ms: 5000 })
  await expect(adapter.run('orchestrator', 'test', schema, abort.signal, configuration(url))).rejects.toThrow('已取消')
  expect(requests).toBe(1)
  await expect(new ProviderReasoner({ apiKey: () => 'fixture', timeout_ms: 500 }).run('orchestrator', 'test', schema, new AbortController().signal, configuration(url))).rejects.toThrow('超时')
  expect(requests).toBe(2)
})
it('fetches dynamic API model IDs without a hardcoded model list', async () => {
  const url = await endpoint((_req, res) => res.end(JSON.stringify({ data: [{ id: 'new-model-2030' }, { id: 'custom-finetune' }] })))
  expect((await providerModels(configuration(url).runtime, proxy, 'fixture')).models.map(item => item.id)).toEqual(['new-model-2030', 'custom-finetune'])
})
it('consumes guidance in the existing API loop and confirms it only after the next response', async () => {
  const inputs: any[] = []
  let release!: () => void, live: import('../src/executor/adapters/codex-reasoner.ts').LiveTurn | undefined
  const url = await endpoint(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    inputs.push(JSON.parse(Buffer.concat(chunks).toString()))
    if (inputs.length === 1) await new Promise<void>(resolve => { release = resolve })
    res.end(JSON.stringify(completion({ reply: inputs.length === 1 ? 'initial' : 'supplement-marker' })))
  })
  const adapter = new ProviderReasoner({ apiKey: () => 'fixture' })
  const running = adapter.run('orchestrator', 'original', schema, new AbortController().signal, configuration(url), undefined, turn => { if (turn) live = turn })
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  const delivery = await live!.steer('supplement-marker')
  expect(delivery.state).toBe('queued'); expect(inputs).toHaveLength(1)
  release()
  await expect(delivery.confirmation).resolves.toMatchObject({ state: 'delivered' })
  expect((await running).output).toEqual({ reply: 'supplement-marker' })
  expect(inputs).toHaveLength(2)
  expect(inputs[1].messages.filter((message: any) => message.content === 'supplement-marker')).toHaveLength(1)
  expect(inputs[1].messages).toContainEqual({ role: 'assistant', content: '{"reply":"initial"}' })
  expect((await live!.steer('too late')).state).toBe('rejected')
})
it('keeps multiple API inputs ordered and never replays claimed guidance after a lost response', async () => {
  const inputs: any[] = [], first = Promise.withResolvers<void>()
  let live!: import('../src/executor/adapters/codex-reasoner.ts').LiveTurn
  const url = await endpoint(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    inputs.push(JSON.parse(Buffer.concat(chunks).toString()))
    if (inputs.length === 1) {
      await first.promise
      res.end(JSON.stringify(completion({ reply: 'initial' })))
    } else res.destroy()
  })
  const adapter = new ProviderReasoner({ apiKey: () => 'fixture' })
  const running = adapter.run('orchestrator', 'original', schema, new AbortController().signal, configuration(url), undefined, turn => { if (turn) live = turn })
  const failed = expect(running).rejects.toThrow()
  await vi.waitFor(() => expect(inputs).toHaveLength(1))
  const a = await live.steer('marker-1'), b = await live.steer('marker-2')
  expect([a.state, b.state]).toEqual(['queued', 'queued'])
  first.resolve()
  await failed
  expect((await Promise.all([a.confirmation, b.confirmation])).map(ack => ack?.state)).toEqual(['unknown', 'unknown'])
  expect(inputs).toHaveLength(2)
  expect(inputs[1].messages.filter((m: any) => /^marker-/.test(m.content)).map((m: any) => m.content)).toEqual(['marker-1', 'marker-2'])
  expect((await live.steer('late')).state).toBe('rejected')
})
it('does not send queued API guidance after the original call is cancelled', async () => {
  let live: import('../src/executor/adapters/codex-reasoner.ts').LiveTurn | undefined, requests = 0
  const url = await endpoint((_req, _res) => { requests++ })
  const abort = new AbortController(), adapter = new ProviderReasoner({ apiKey: () => 'fixture' })
  const running = adapter.run('orchestrator', 'original', schema, abort.signal, configuration(url), undefined, turn => { if (turn) live = turn })
  const failed = expect(running).rejects.toThrow('取消')
  await vi.waitFor(() => expect(requests).toBe(1))
  const delivery = await live!.steer('never sent'); abort.abort()
  await failed
  await expect(delivery.confirmation).resolves.toMatchObject({ state: 'rejected' })
  expect(requests).toBe(1)
})

it('never routes a mixed API tool call or truncated message to the member channel', async () => {
  let count = 0
  const url = await endpoint(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    const mixed = !count++
    res.end(JSON.stringify({ id: 'reply', choices: [{ finish_reason: mixed ? 'tool_calls' : 'length',
      message: { role: 'assistant', content: '@Web 问题？', ...(mixed ? { tool_calls: [{ id: 'x' }] } : {}) } }] }))
  })
  const config = { ...configuration(url), on_peer_text: vi.fn(() => true) }
  const adapter = new ProviderReasoner({ apiKey: () => 'test-only' })
  for (let i = 0; i < 2; i++)
    await expect(adapter.run('executor', 'work', schema, new AbortController().signal, config)).rejects.toThrow()
  expect(config.on_peer_text).not.toHaveBeenCalled()
})

it('waits for the technical answer before making a follow-up API call', async () => {
  const requests: any[] = []
  const url = await endpoint(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString()))
    const response = completion({ reply: '已收到' })
    response.id += '-' + requests.length
    if (requests.length === 1) response.choices[0]!.message.content = '@Android 调试地址？'
    Object.assign(response.choices[0]!.message, { reasoning_content: 'hidden-trace' })
    res.end(JSON.stringify(response))
  })
  const config = configuration(url), adapter = new ProviderReasoner({ apiKey: () => 'fixture-secret' })
  let handle: LiveTurn | undefined, answer: Promise<void> | undefined
  const controller = new AbortController()
  config.on_peer_text = (text, thread) => {
    expect(text).toBe('@Android 调试地址？')
    expect(thread).toBe(handle?.thread_id)
    answer = (async () => {
      await new Promise(resolve => setTimeout(resolve, 80))
      expect(requests).toHaveLength(1)
      const receipt = await handle!.steer('答复正文 example.test')
      expect(receipt.state).toBe('queued')
    })()
    return true
  }
  config.wait_for_peer = async () => { await answer }
  const report = await adapter.run('document_builder', '先核实', schema, controller.signal, config, undefined, turn => { handle = turn })
  expect(report.output).toEqual({ reply: '已收到' })
  expect(requests).toHaveLength(2)
  expect(requests[1].messages.at(-1)).toEqual({ role: 'user', content: '答复正文 example.test' })
})
