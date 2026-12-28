import { afterEach, expect, it, vi } from 'vitest'
import { createServer, type ServerResponse } from 'node:http'
import { Store } from '../src/app/store.ts'
import { OutputFormat } from '../src/executor/adapters/output-format.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { auxiliaryService, estimateAuxiliaryTokens } from '../src/cluster/auxiliary.ts'
import { AuxiliaryScheduler } from '../src/cluster/auxiliary-scheduler.ts'
import { tokenUsage } from '../src/cluster/token-usage.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { listenForFetch } from './fixtures/http-listener.ts'

const owner = 'local-owner'
const command = () => ({ actor: owner, idempotency_key: crypto.randomUUID() })
const headers = () => ({ 'idempotency-key': crypto.randomUUID() })
const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0)) await close()
})
type Body = { model: string; messages: { role: string; content: string }[]; max_tokens: number; reasoning_effort?: string }
function respond(res: ServerResponse, content: string, usage?: unknown, reason = 'stop') {
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    choices: [{ finish_reason: reason, message: { role: 'assistant', content, reasoning_content: 'PRIVATE_TRACE' } }], usage,
  }))
}
async function fixture(answer: (body: Body, res: ServerResponse) => void, legacy = false) {
  const prompts: any[] = [], requests: Body[] = []
  const host = clusterHost({ async run(_role, input, schema) {
    prompts.push({ input, schema })
    return { output: JSON.parse(input).mode === 'plan' ? { title: '正式计划标题', steps: [{ id: 'one', role: 'analyst', title: '检查接口', acceptance: '保存证据', depends_on: [] }] }
      : { reply: '主回复', ...legacy && { title: '旧协议标题' } }, thread_id: 'x', turn_id: 'y' }
  } })
  const server = createServer(async (req, res) => {
    if (req.url === '/v1/models') {
      res.end(JSON.stringify({ data: [{ id: 'tiny', supported_reasoning_efforts: ['off'], context_length: 1536, max_output_tokens: 250 },
        { id: 'main' }, { id: 'fallback' }] }))
      return
    }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body: Body = JSON.parse(raw)
    requests.push(body)
    answer(body, res)
  })
  const port = await listenForFetch(server)
  cleanup.push(async () => {
    await host.orchestrator.closeAndDrain()
    host.close()
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
  })
  const { store } = host, settings = new ClusterSettings(store), service = auxiliaryService(store)
  settings.saveRuntime('local_api', { expected_version: 0, model: 'main', path: 'http://127.0.0.1:' + port + '/v1', api_key_env: '' }, command())
  const save = (changes: object = {}) => {
    const { version, ...rest } = settings.auxiliary()
    return settings.saveAuxiliary({ ...rest, default_model: { runtime: 'local_api', model: 'main' }, expected_version: version, ...changes }, command())
  }
  const page = (id: string) => host.orchestrator.conversations.page(id, owner)
  const run = (input: string, signal = new AbortController().signal) => service.run(service.resolve('translation')!, { input, signal, scope: 'scope' })
  return { ...host, settings, service, save, requests, prompts, page, run }
}

it('persists only references, inherits current master, checks catalog limits and rejects stale writes or invented efforts', async () => {
  const h = await fixture((_body, res) => respond(res, '已翻译'))
  expect(h.service.resolve('translation')).toBeUndefined()
  const catalog = await h.settings.runtimeCatalog('local_api', true)
  expect(catalog.models[0]).toMatchObject({ id: 'tiny', context_window: 1536, max_output_tokens: 250 })
  const { features } = h.settings.auxiliary()
  features.title.source = 'master'
  features.translation.reasoning_effort = 'off'
  const config = h.save({ features, default_model: { runtime: 'local_api', model: 'tiny' } })
  expect(h.service.resolve('title')?.runtime).toBe('codex_app_server')
  const saved = new Store(String(h.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(new ClusterSettings(saved).auxiliary()).toEqual(config) } finally { saved.close() }
  expect(() => h.save({ expected_version: 0 })).toThrow(/版本/)
  expect(() => h.save({ features })).toThrow(/强度/)
  expect(() => h.save({ allow_cloud_fallback: true })).toThrow(/回退/)
  await h.run('Hello there')
  expect(h.requests[0]).toMatchObject({ model: 'tiny', reasoning_effort: 'off', max_tokens: 250 })
  expect(estimateAuxiliaryTokens('hello '.repeat(100))).toBeLessThan(600)
  await expect(h.run('hello '.repeat(1100))).rejects.toThrow(/预算/)
  expect(h.requests).toHaveLength(1)
  expect(JSON.stringify((await h.request('GET', 'auxiliary-settings')).body)).not.toMatch(/127\.0\.0\.1|api_key|\.env/)
})

it('uses a single tool-free title input, returns the main reply first, and persists an independent title', async () => {
  let send!: () => void
  const h = await fixture((_body, res) => { send = () => respond(res, 'AGENTS 接口检查') })
  h.save()
  const input = { text: '核查 AGENTS 接口 password=hidden-value' }, key = headers()
  const id = (await h.request('POST', 'conversations', input, key)).body.conversation.id
  await vi.waitFor(() => { expect(h.page(id).messages[0]?.state).toBe('replied'); expect(h.requests).toHaveLength(1) })
  expect(h.page(id).messages[0]?.text).toBe(input.text)
  expect(h.page(id).conversation.title).toBe('核查 AGENTS 接口 password=[REDACTED]')
  const revision = () => h.orchestrator.conversations.meetingSource(h.page(id).conversation).revision
  const before = revision(), binding = h.store.get('cluster-configuration')
  h.save({ max_concurrency: 3 })
  expect(h.store.get('cluster-configuration')).toEqual(binding)
  const format = new OutputFormat(h.prompts[0].schema)
  expect(format.read({ response: { title: '工具权限未获批准', reply: '拒绝' } })).toEqual({ response: { reply: '拒绝' } })
  expect(() => format.read({ response: { title: '拒绝', reply: '拒绝', action: 'unknown' } })).toThrow()
  expect(h.prompts[0].schema.properties.response.anyOf[0].properties.title).toBeUndefined()
  expect(h.requests[0]?.messages.map(row => row.role)).toEqual(['system', 'user'])
  expect(JSON.stringify(h.requests)).not.toMatch(/hidden-value|tools|角色|审批|context_protocol|agent_md|skill_results|主回复/)
  send()
  await vi.waitFor(() => expect(h.page(id).conversation.title).toBe('AGENTS 接口检查'))
  expect(revision()).toBe(before)
  await h.request('POST', 'conversations', input, key)
  await h.request('POST', 'conversations/' + id + '/messages', { text: '新的主题' }, headers())
  await vi.waitFor(() => expect(h.page(id).messages[1]?.state).toBe('replied'))
  expect(h.requests).toHaveLength(1)
  expect(h.page(id).conversation.title).toBe('AGENTS 接口检查')
})

it.each(['rename', 'delete', 'promote'])('discards an in-flight title after %s', async action => {
  let send!: () => void
  const h = await fixture((_body, res) => { send = () => respond(res, '迟到标题') })
  h.save()
  const id: string = (await h.request('POST', 'conversations', { project_id: 'fixture-project', text: '开始检查' }, headers())).body.conversation.id
  const path = 'conversations/' + id
  await vi.waitFor(() => { expect(h.page(id).messages[0]?.state).toBe('replied'); expect(h.requests).toHaveLength(1) })
  if (action === 'rename') expect((await h.request('PUT', path + '/title', { title: '保留手动标题' }, headers())).status).toBe(200)
  if (action === 'delete') {
    const expected_token = h.orchestrator.conversations.list(owner)[0]!.delete_token
    expect((await h.request('DELETE', path, { expected_token }, headers())).status).toBe(200)
  }
  if (action === 'promote') expect((await h.request('POST', path + '/plan', { text: '正式执行' }, headers())).status).toBe(200)
  send()
  await vi.waitFor(() => expect(tokenUsage(h.store).auxiliary?.[0]?.failures).toBe(1))
  if (action === 'delete') expect(h.store.get('master-chat:' + id)).toBeUndefined()
  else if (action === 'rename') expect(h.page(id).conversation.title).toBe('保留手动标题')
  else {
    const task = h.page(id).conversation.task_id!
    await vi.waitFor(() => expect(h.store.cluster.groups.get(task)?.title).toBe('正式计划标题'))
    expect(h.page(id).conversation.title).not.toBe('迟到标题')
  }
})

it('keeps explicit names, skips attachment placeholders, and restores the original protocol when disabled', async () => {
  const h = await fixture((_body, res) => respond(res, '标题：无效标题'), true)
  const config = h.save()
  const fixed = h.orchestrator.conversations.create({ title: '指定名称' }, command()).conversation.id
  h.orchestrator.conversations.send(fixed, { text: '保存标题' }, command())
  const file = (await h.request('POST', 'attachments', { name: 'private-name.txt', data: Buffer.from('private-body').toString('base64') }, headers())).body.id
  const id = (await h.request('POST', 'conversations', { text: '请阅读并分析附件。', attachment_ids: [file] }, headers())).body.conversation.id
  await vi.waitFor(() => expect([fixed, id].map(key => h.page(key).messages[0]?.state)).toEqual(['replied', 'replied']))
  expect(h.page(fixed).conversation.title).toBe('指定名称')
  expect(h.page(id).conversation.title).toBe('附件分析')
  expect(h.requests).toEqual([])
  h.orchestrator.conversations.send(id, { text: '实际主题' }, command())
  await vi.waitFor(() => expect(tokenUsage(h.store).auxiliary?.[0]?.failures).toBe(1))
  expect(h.page(id).conversation.title).toBe('实际主题')
  expect(JSON.stringify(h.requests)).not.toContain('private-')
  config.features.title.enabled = false
  h.save({ features: config.features })
  const legacy = h.orchestrator.conversations.start({ text: '原路径' }, command()).conversation.id
  await vi.waitFor(() => expect(h.page(legacy).conversation.title).toBe('旧协议标题'))
  expect(h.requests).toHaveLength(1)
})

it('distinguishes cache receipts, zero and missing usage, rejects truncated or invalid output and never counts it as a master call', async () => {
  const h = await fixture((body, res) => {
    const input = body.messages[1]!.content
    if (input === 'invalid') respond(res, '   ')
    else if (input === 'cut') respond(res, '半句', { prompt_tokens: 9, completion_tokens: 0 }, 'length')
    else respond(res, '有效译文', { prompt_tokens: 20, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 8 } })
  })
  h.save()
  for (const input of ['invalid', 'cut', 'invalid', 'cut']) await expect(h.run(input)).rejects.toThrow()
  expect(h.store.keys('auxiliary-cache:')).toHaveLength(0)
  await h.run('good'); await h.run('good')
  const totals = tokenUsage(h.store)
  expect(totals.auxiliary).toMatchObject([{ feature: 'translation', runtime: 'local_api', model: 'main',
    calls: 5, successes: 1, failures: 4, cache_hits: 1, input_tokens: 38, output_tokens: 4, cached_input_tokens: 8, unreported_calls: 2 }])
  expect(totals.providers).toEqual([])
  expect(tokenUsage(h.store, new Date(), { agent_id: 'orchestrator' }).auxiliary).toBeUndefined()
  expect(h.requests).toHaveLength(5)
})

it('does not switch models on its own and only sends a minimal request to an explicitly authorized fallback', async () => {
  const h = await fixture((body, res) => {
    if (body.model === 'main') res.writeHead(503).end('PRIVATE_SERVER_BODY')
    else respond(res, '回退译文')
  })
  h.save()
  await expect(h.run('First')).rejects.toThrow()
  expect(h.requests.map(item => item.model)).toEqual(['main', 'main'])
  expect(h.service.view().warnings?.join()).toContain('暂时不可用')
  expect(JSON.stringify(h.service.view())).not.toContain('PRIVATE_SERVER_BODY')
  h.save({ allow_cloud_fallback: true, fallback_model: { runtime: 'local_api', model: 'fallback' } })
  expect(await h.run('Second')).toBe('回退译文')
  expect(h.requests.at(-1)?.model).toBe('fallback')
  expect(JSON.stringify(h.requests.at(-1))).not.toMatch(/First|PRIVATE_SERVER_BODY/)
  expect(tokenUsage(h.store).auxiliary?.find(row => row.model === 'fallback')).toMatchObject({ calls: 1, input_tokens: null, cached_input_tokens: null })
})

it('does not fall back on a permanent rejection, including another request during cooldown', async () => {
  const h = await fixture((_body, res) => res.writeHead(403).end('PRIVATE_DENIAL'))
  const extra = await h.request('POST', 'runtime-profiles', { label: '第二接口', path: h.settings.runtime('local_api').path, model: 'fallback' }, headers())
  expect(extra.status).toBe(200)
  h.save({ allow_cloud_fallback: true, fallback_model: { runtime: extra.body.id, model: 'fallback' } })
  expect(h.service.resolve('translation')!.fallback?.runtime).toBe(extra.body.id)
  for (const input of ['Check access', 'Another request']) await expect(h.run(input)).rejects.toThrow(/认证/)
  expect(h.requests.map(item => item.model)).toEqual(['main'])
  expect(JSON.stringify(h.service.view())).not.toContain('PRIVATE_DENIAL')
})

it('caches the model text without comparing wording, language, formatting, length or measurements', async () => {
  const examples = new Map([
    ['No threshold.', '阈值为 25 MPa。'],
    ['Set threshold to 25 kPa.', '阈值为 25 MPa。'],
    ['Set threshold to 250 MPa.', '阈值为 25 MPa。'],
    ['Check https://example.invalid/doc and `variable_name` in 23.11.5.', '检查文档。'],
    ['Checking the service.', 'Checking the service.'],
    ['Check.', '译文：' + '说明。'.repeat(50)],
  ])
  const h = await fixture((body, res) => respond(res, examples.get(body.messages[1]!.content)!))
  h.save()
  for (const [input, output] of examples) {
    expect(await h.run(input)).toBe(output)
    expect(await h.run(input)).toBe(output)
  }
  expect(h.requests).toHaveLength(examples.size)
  expect(h.store.keys('auxiliary-cache:')).toHaveLength(examples.size)
})

it('skips the QQ file placeholder and its failure diagnostics until the first user text', async () => {
  const h = await fixture((_body, res) => respond(res, '真正的主题'))
  h.save()
  const chat = h.orchestrator.conversations.create({}, command()).conversation
  h.orchestrator.conversations.send(chat.id, { text: '〔用户发送了附件，请查看附件内容〕\n附件保存失败（其他成功附件继续处理）：private.txt' }, command())
  await vi.waitFor(() => expect(h.page(chat.id).messages[0]?.state).toBe('replied'))
  expect(h.requests).toHaveLength(0)
  h.orchestrator.conversations.send(chat.id, { text: '现在核实需求' }, command())
  await vi.waitFor(() => expect(h.page(chat.id).conversation.title).toBe('真正的主题'))
  expect(h.requests[0]?.messages[1]?.content).toBe('现在核实需求')
})

it('restores the master title contract for the first meaningful message after disabling takeover', async () => {
  const h = await fixture((_body, res) => respond(res, '不应调用'), true)
  const config = h.save()
  const id = h.orchestrator.conversations.start({ text: '〔用户发送了附件，请查看附件内容〕' }, command()).conversation.id
  await vi.waitFor(() => expect(h.page(id).messages[0]?.state).toBe('replied'))
  config.features.title.enabled = false
  h.save({ features: config.features })
  h.orchestrator.conversations.send(id, { text: '有效文字' }, command())
  await vi.waitFor(() => expect(h.page(id).conversation.title).toBe('旧协议标题'))
  expect(h.prompts[1].schema.properties.response.anyOf[0].properties.title).toBeDefined()
  expect(h.requests).toHaveLength(0)
})

it('only caches redacted public text and rejects empty, private or tool output', async () => {
  const replies = ['encrypted_content: 中文', '<think>private</think>译文', '<tool_call>private</tool_call>', 'Check password=fixture-secret']
  const h = await fixture((_body, res) => respond(res, replies.shift()!))
  h.save()
  for (const input of ['First', 'Second', 'Third'])
    await expect(h.run(input)).rejects.toThrow()
  expect(h.store.keys('auxiliary-cache:')).toEqual([])
  expect(await h.run('Fourth')).toBe('Check password=[REDACTED]')
  expect(await h.run('Fourth')).toBe('Check password=[REDACTED]')
  expect(tokenUsage(h.store).auxiliary?.[0]).toMatchObject({ calls: 4, failures: 3, successes: 1, cache_hits: 1 })
})

it('cancels coalesced waiters independently and aborts a running request on shutdown', async () => {
  let reply!: () => void
  const h = await fixture((_body, res) => { reply = () => respond(res, '仍然有效') })
  h.save()
  const controller = new AbortController()
  const stopped = h.run('Same', controller.signal), kept = h.run('Same')
  await vi.waitFor(() => expect(h.requests).toHaveLength(1))
  controller.abort(); reply()
  await expect(stopped).rejects.toThrow()
  await expect(kept).resolves.toBe('仍然有效')
  const pending = expect(h.run('Closing')).rejects.toThrow()
  await vi.waitFor(() => expect(h.requests).toHaveLength(2))
  await h.service.close()
  await pending
  expect(h.store.keys('auxiliary-cache:')).toHaveLength(1)
})

it('backs off after timeout, releases the slot and probes successfully after recovery', async () => {
  const h = await fixture((body, res) => {
    if (body.messages[1]?.content !== 'Timeout') respond(res, '恢复正常')
  })
  h.save()
  const real = AbortSignal.timeout.bind(AbortSignal)
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => real(ms === 12000 ? 250 : ms))
  await expect(h.run('Timeout')).rejects.toThrow(/超时/)
  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now + 11000)
  await expect(h.run('Recovered')).resolves.toBe('恢复正常')
  expect(h.service.view().warnings).toBeUndefined()
  expect(h.requests).toHaveLength(2)
})

it('reserves a realtime slot, bounds memory parallelism and promotes long-waiting work under continuous load', async () => {
  const order: string[] = [], signal = new AbortController().signal
  let capacity = 2, finish!: () => void
  const scheduler = new AuxiliaryScheduler(() => capacity)
  const blocked = scheduler.schedule('project_memory', signal, async () => { order.push('first'); await new Promise<void>(done => { finish = done }) })
  const schedule = (feature: 'translation' | 'title' | 'task_memory' | 'project_memory') => scheduler.schedule(feature, signal, async () => { order.push(feature) })
  const task = schedule('task_memory'), title = schedule('title')
  await schedule('translation')
  expect(order).toEqual(['first', 'translation'])
  finish(); await Promise.all([blocked, task, title])
  expect(order).toEqual(['first', 'translation', 'title', 'task_memory'])
  capacity = 1
  order.length = 0
  await Promise.all([schedule('title'), schedule('project_memory'), schedule('task_memory'), ...Array.from({ length: 20 }, () => schedule('translation'))])
  expect(order.slice(0, 3)).toEqual(['title', 'translation', 'translation'])
  expect(order.indexOf('project_memory')).toBeLessThanOrEqual(10)
  expect(order.indexOf('task_memory')).toBeLessThanOrEqual(11)
  order.length = 0
  capacity = 4
  let memory = 0, maximum = 0
  await Promise.all(Array.from({ length: 8 }, () => scheduler.schedule('task_memory', signal, async () => {
    maximum = Math.max(maximum, ++memory); await Promise.resolve(); memory--
  })))
  expect(maximum).toBe(1)
})
