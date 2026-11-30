import { afterEach, expect, it, vi } from 'vitest'
import { createServer, type Server, type RequestListener } from 'node:http'
import { ProviderReasoner, providerModels } from '../src/executor/adapters/provider-reasoner.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'

let server: Server | undefined
afterEach(async () => { server?.closeAllConnections(); if (server) await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined })
const proxy = { mode: 'direct' as const, url: '', no_proxy: '' }
const schema = { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'] }
const completion = (output: unknown) => ({ id: 'supplier-completion-id', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(output) } }] })
it('sends image bytes and labelled PDF pages as vision input and reports a rejecting model without retry', async () => {
  let captured: any, count = 0, reject = false
  const url = await endpoint(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    captured = JSON.parse(Buffer.concat(chunks).toString()); count++
    res.statusCode = reject ? 400 : 200; res.end(JSON.stringify(reject ? {} : completion({ reply: 'seen' })))
  })
  const config = configuration(url)
  config.attachments = [{ id: 'scan', name: 'scan.pdf', media_type: 'application/pdf', bytes: 1, sha256: 'hash', created_at: '', kind: 'pdf', data: 'cGRm',
    pages: [{ page: 1, data: 'aW1hZ2UtMQ==', width: 100, height: 100, text: '' }, { page: 2, data: 'aW1hZ2UtMg==', width: 100, height: 100, text: '' }] }]
  const adapter = new ProviderReasoner({ apiKey: () => 'fixture' })
  await adapter.run('orchestrator', '识别扫描件', schema, new AbortController().signal, config)
  expect(captured.messages[1].content).toHaveLength(3)
  expect(captured.messages[1].content[0].text).toContain('scan.pdf · 第 2 页')
  expect(captured.messages[1].content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2UtMQ==' } })
  reject = true
  await expect(adapter.run('orchestrator', '识别扫描件', schema, new AbortController().signal, config)).rejects.toThrow('拒绝图片 / PDF 页面输入')
  expect(count).toBe(2)
})
async function endpoint(handler: RequestListener) {
  server = createServer(handler)
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/custom/v1/`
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
it('passes a custom role and its actual duty description into the model instructions', async () => {
  let instructions = ''
  const url = await endpoint(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    instructions = JSON.parse(Buffer.concat(chunks).toString()).messages[0].content
    res.end(JSON.stringify(completion({ reply: 'ready' })))
  })
  const config = configuration(url)
  Object.assign(config.agent, { role: '材料核查', description: '核对实验温度与数据来源', agent_md: '保留原始记录' })
  await new ProviderReasoner({ apiKey: () => 'fixture' }).run('材料核查', '核查', schema, new AbortController().signal, config)
  for (const text of ['材料核查', '核对实验温度与数据来源', '保留原始记录', '用户交流统一由总控负责']) expect(instructions).toContain(text)
})
it('uses the chosen endpoint, key and arbitrary Agent model with instructions, JSON mode and no native tools', async () => {
  let request: any, authorization: string | undefined, path: string | undefined
  const url = await endpoint(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    request = JSON.parse(Buffer.concat(chunks).toString()); authorization = req.headers.authorization; path = req.url
    res.end(JSON.stringify(completion({ reply: '已收到' })))
  })
  const config = configuration(url), adapter = new ProviderReasoner({ apiKey: () => 'fixture-secret' }); config.agent.reasoning_effort = 'high'
  const result = await adapter.run('orchestrator', '用户原文', schema, new AbortController().signal, config)
  expect(path).toBe('/custom/v1/chat/completions'); expect(authorization).toBe('Bearer fixture-secret')
  expect(request).toMatchObject({ model: 'user-selected-model', reasoning_effort: 'high', response_format: { type: 'json_object' }, stream: false })
  expect(request.tools).toBeUndefined(); expect(request.messages[1]).toEqual({ role: 'user', content: '用户原文' })
  for (const text of ['自定义总控说明', '保留证据', '使用中文', '保留历史引用', 'JSON Schema', '普通 Agent 模式']) expect(request.messages[0].content).toContain(text)
  expect(JSON.stringify([request, config, result])).not.toContain('fixture-secret')
  expect(result).toMatchObject({ output: { reply: '已收到' }, turn_id: 'supplier-completion-id' })
  expect(result.thread_id).toMatch(/^api-/); expect(adapter.supportsSteering).toBe(false)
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
  const outputs = [{ response: '{"reply":"wrong type"}' }, { response: { steps: ['valid', 7], extra: true } }, { response: { reply: 'corrected' } }]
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
  const url = await endpoint(() => { requests++ })
  const adapter = new ProviderReasoner({ apiKey: () => 'fixture', timeout_ms: 5000 })
  const abort = new AbortController(), pending = adapter.run('orchestrator', 'test', schema, abort.signal, configuration(url))
  const cancelled = expect(pending).rejects.toThrow('已取消')
  await vi.waitFor(() => expect(requests).toBe(1)); abort.abort(); await cancelled
  await expect(new ProviderReasoner({ apiKey: () => 'fixture', timeout_ms: 80 }).run('orchestrator', 'test', schema, new AbortController().signal, configuration(url))).rejects.toThrow('超时')
  expect(requests).toBe(2)
})
it('fetches dynamic API model IDs without a hardcoded model list', async () => {
  const url = await endpoint((_req, res) => res.end(JSON.stringify({ data: [{ id: 'new-model-2030' }, { id: 'custom-finetune' }] })))
  expect((await providerModels(configuration(url).runtime, proxy, 'fixture')).models.map(item => item.id)).toEqual(['new-model-2030', 'custom-finetune'])
})
