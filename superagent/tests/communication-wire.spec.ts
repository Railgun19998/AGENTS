/** Capture actual HTTP bodies at a fake loopback endpoint. Never print payloads, paths or credentials. */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { listenForFetch } from './fixtures/http-listener.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { RUNTIME_IDS } from '../src/cluster/model.ts'
import { CHAT_TEXT_PROTOCOL, TEXT_PROTOCOL } from '../src/cluster/communication.ts'
import { Effects } from '../src/app/effects.ts'
import { Store } from '../src/app/store.ts'
import { TaskAttachments } from '../src/cluster/attachments.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { Consultations } from '../src/cluster/consultations.ts'
import { Conversations } from '../src/cluster/conversations.ts'
import { Meetings } from '../src/cluster/meetings.ts'
import { RuntimeSecrets } from '../src/cluster/runtime-secrets.ts'
import type { TokenCounts } from '../src/cluster/token-usage.ts'
import type { EngineForCluster } from '../src/core/engine.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

it.each(RUNTIME_IDS)('names only registered chat functions for %s, including the consultation follow-up', async runtime => {
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', '[]')
  vi.stubEnv('CLUSTER_HOST_TOOLS', '1')
  vi.spyOn(RuntimeSecrets.prototype, 'read').mockReturnValue(undefined)
  const store = new Store(':memory:')
  const directory = mkdtempSync(join(tmpdir(), 'tool-name-'))
  try {
    const settings = new ClusterSettings(store), cfg = settings.read()
    cfg.agents.find(a => a.id === 'orchestrator')!.runtime = runtime
    cfg.runtimes[runtime] = { version: 1, path: '', model: 'fixture', api_key_env: '' }
    store.set('cluster-configuration', cfg)
    const unexpected = () => { throw new Error('No background processing allowed') }
    const effects = new Effects(store, { claim: unexpected }), engine = {} as EngineForCluster
    const chat = new Conversations(store, effects, engine)
    chat.bind({ meetings: new Meetings(store, effects, engine, chat, unexpected),
      consultations: new Consultations(store, effects, chat.tools, unexpected) })
    vi.spyOn(chat.tools, 'session').mockResolvedValue({ directory, no_subagents: true, read_only: false, network_access: true,
      event() {}, finish_files: () => undefined, request: unexpected })
    const run = vi.fn<Reasoner['run']>(async () => ({ output: '已阅读。', thread_id: 'chat', turn_id: 'one' }))
    const page = chat.start({ text: '列出可用的协作方式。' }, { actor: 'fixture', idempotency_key: 'start' })
    await chat.run(page.conversation.id, page.sent_message_id!, () => ({
      capabilities: { text: true, host_tools: true, intermediate: 'native', attribution: 'native', steer: 'native', streaming: false }, run,
    }), settings, new AbortController().signal)
    expect(run).toHaveBeenCalledOnce()
    const [, input, , , config, session] = run.mock.calls[0]!
    expect(config?.agent.runtime).toBe(runtime)
    expect(config?.context_protocol).toContain(CHAT_TEXT_PROTOCOL)
    const context = JSON.parse(input)
    const { instruction, collaboration_capabilities } = context
    const tools = session!.host_tools!.definitions
    const names = tools.map(t => t.name)
    expect(names).toContain('agents_skills')
    expect(names).toContain('agents_read_history')
    expect(names).toContain('agents_inspect_history')
    for (const removed of ['agents_display', 'agents_install_skill', 'agents_uninstall_skill']) {
      expect(names).not.toContain(removed)
      expect(context.available_tools.join(' ')).not.toContain(removed)
    }
    expect(context).not.toHaveProperty('skill_capability')
    for (const item of settings.skills().items) expect(input).not.toContain(item.id)
    for (const name of ['consult_agents', 'invite_planner', 'request_team', 'wait_consultations']) {
      const registered = tools.find(t => t.name === 'agents_' + name)!.name
      const exposed = runtime === 'claude_cli' ? 'mcp__agents_read__' + registered : registered
      if (name === 'wait_consultations') expect(tools.find(t => t.name === 'agents_consult_agents')?.description).toContain(exposed)
      else {
        expect(collaboration_capabilities[name].tool_name).toBe(exposed)
        expect(instruction).toContain(exposed)
        expect(instruction).not.toContain(' ' + name)
      }
    }
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

it.each(['prompt', 'short'])('uses the exact suggested planning tool without inferring a retry (%s)', async mode => {
  vi.spyOn(RuntimeSecrets.prototype, 'read').mockReturnValue(undefined)
  vi.stubEnv('CLUSTER_HOST_TOOLS', '1')
  const host = clusterHost({ run: async () => { throw new Error('Unexpected non-API invocation') } })
  const directory = mkdtempSync(join(tmpdir(), 'plan-wire-'))
  let calls = 0, name: string | undefined, receipt: unknown
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const input = JSON.parse(messages[1].content)
    if (input.purpose !== 'chat') { res.writeHead(400).end(); return }
    const first = !calls++
    name = input.instruction.match(/用 (\w+) 发起正式规划/)?.[1]
    if (!first) receipt = JSON.parse(messages.at(-1).content).value
    const message = first ? { role: 'assistant', content: null, tool_calls: [{ id: 'proposal', type: 'function',
      function: { name: mode === 'prompt' ? name : 'request_team', arguments: '{}' } }] }
      : { role: 'assistant', content: '已申请，尚未派工。' }
    res.end(JSON.stringify({ id: 'request-' + calls, choices: [{ finish_reason: first ? 'tool_calls' : 'stop', message }] }))
  })
  try {
    const endpoint = 'http://127.0.0.1:' + await listenForFetch(server) + '/v1'
    const settings = new ClusterSettings(host.store), cfg = settings.read()
    cfg.agents.find(a => a.id === 'orchestrator')!.runtime = 'local_api'
    cfg.runtimes.local_api = { version: 1, path: endpoint, model: 'wire-fixture', api_key_env: '' }
    host.store.set('cluster-configuration', cfg)
    host.store.cluster.projects.save({ ...host.store.cluster.projects.get('fixture-project')!, working_directory: directory })
    const { body } = await host.request('POST', 'conversations', { text: '申请正式规划，不执行。', project_id: 'fixture-project',
      network_access: false }, { 'idempotency-key': 'plan' })
    const state = () => host.orchestrator.conversations.page(body.conversation.id, 'local-owner').messages[0]!.state
    await vi.waitFor(() => expect(state()).toBe(mode === 'prompt' ? 'replied' : 'failed'), { timeout: 5000 })
    expect(name).toBe('agents_request_team')
    expect(calls).toBe(mode === 'prompt' ? 2 : 1)
    if (mode === 'prompt') expect(receipt).toMatchObject({ state: 'submitted', requires_project: false })
    const tasks = host.store.cluster.groups.list()
    expect(tasks).toHaveLength(mode === 'prompt' ? 1 : 0)
    if (mode === 'prompt') {
      expect(tasks[0]?.mode).toBe('plan')
      expect(tasks[0]?.grant_id).toBeUndefined()
      expect(host.store.cluster.approvals.list(tasks[0]!.id)).toHaveLength(0)
    }
    expect(host.store.tickets.list()).toHaveLength(0)
  } finally {
    await host.orchestrator.closeAndDrain()
    host.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(directory, { recursive: true, force: true })
  }
}, 10000)

it('measures the first chat, continuation and a real read round trip at the HTTP boundary', async () => {
  const baseline = process.env.AGENTS_WIRE_BASELINE === '1'
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', '[]')
  vi.stubEnv('CLUSTER_HOST_TOOLS', '1')
  vi.spyOn(RuntimeSecrets.prototype, 'read').mockReturnValue(undefined)
  vi.spyOn(ClusterSettings.prototype, 'providerSecrets').mockReturnValue([])
  vi.spyOn(TaskAttachments.prototype, 'collectInputs').mockImplementation(() => {})
  const turns = [
    ['实测为 0 的样品应怎样记录？', '记录实测值 0。'],
    ['那未测的呢？', '未测项记为 null，和实测零区分。'],
    ['请读取 sample.txt，核对两个样品。', '甲实测为 0，乙未测。'],
  ] as const
  const bytes: number[] = [], usage: (TokenCounts | null)[] = []
  const tools: number[] = [], system: number[] = [], messages: number[] = []
  const shapes: { display: boolean; outputSchema: boolean; read: boolean; skills: string[]; catalog: boolean }[] = []
  const toolCounts: number[] = [], extensionBytes: number[] = []
  const directory = mkdtempSync(join(tmpdir(), 'wire-chat-'))
  const store = new Store(':memory:', error => { throw error })
  let receipt = '', turn = 0
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks)
    bytes.push(raw.length)
    const body = JSON.parse(raw.toString('utf8'))
    tools.push(Buffer.byteLength(JSON.stringify(body.tools ?? [])))
    messages.push(Buffer.byteLength(JSON.stringify(body.messages)))
    system.push(Buffer.byteLength(JSON.stringify(body.messages[0])))
    const instructions = body.messages[0].content as string
    extensionBytes.push(Buffer.byteLength(JSON.stringify(instructions)) -
      Buffer.byteLength(JSON.stringify(instructions.replaceAll(CHAT_TEXT_PROTOCOL, TEXT_PROTOCOL))))
    const names: string[] = body.tools?.map((tool: { function: { name: string } }) => tool.function.name) ?? []
    toolCounts.push(names.length)
    shapes.push({ display: names.includes('agents_display'), read: names.includes('read'),
      skills: names.filter(name => name.includes('skill')),
      catalog: Object.hasOwn(JSON.parse(body.messages[1].content), 'skill_capability'),
      outputSchema: body.messages[0].content.includes('JSON Schema') })
    const last = body.messages.at(-1)
    if (last.role === 'tool' && last.tool_call_id === 'sample-read') receipt = last.content
    const read = turn === 2 && last.role !== 'tool' && bytes.length === 3
    const reply = turns[turn]![1]
    const message = read ? { role: 'assistant', content: null, tool_calls: [{ id: 'sample-read', type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ file_path: 'sample.txt' }) } }] }
      : { role: 'assistant', content: baseline ? JSON.stringify({ response: { title: '样品', reply, blocks: [] } }) : reply }
    res.end(JSON.stringify({ id: 'sample-' + bytes.length, choices: [{ finish_reason: read ? 'tool_calls' : 'stop', message }] }))
  })
  try {
    writeFileSync(join(directory, 'sample.txt'), '甲=0,乙=null')
    const endpoint = 'http://127.0.0.1:' + await listenForFetch(server) + '/v1'
    const settings = new ClusterSettings(store)
    const cfg = settings.read()
    cfg.agents.find(agent => agent.id === 'orchestrator')!.runtime = 'local_api'
    cfg.runtimes.local_api = { version: 1, path: endpoint, model: 'wire-fixture', api_key_env: '' }
    store.set('cluster-configuration', cfg)
    const unexpected = () => { throw new Error('Unexpected background operation') }
    const effects = new Effects(store, { claim: unexpected })
    const engine = {} as EngineForCluster
    const chat = new Conversations(store, effects, engine)
    chat.bind({ meetings: new Meetings(store, effects, engine, chat, unexpected),
      consultations: new Consultations(store, effects, chat.tools, unexpected) })
    vi.spyOn(chat.tools, 'session').mockImplementation(async (_id, _message, _owner, _project, permission_mode) => ({
      directory, permission_mode, no_subagents: true, read_only: false, network_access: false,
      event() {}, finish_files: () => undefined, request: unexpected,
    }))
    const provider = new ProviderReasoner({ apiKey: () => undefined })
    const adapter: Reasoner = { capabilities: provider.capabilities, supportsSteering: provider.supportsSteering,
      run(role, input, schema, signal, config, session, observe) {
        if (config?.agent.runtime !== 'local_api' || config.runtime.path !== endpoint) return unexpected()
        return provider.run(role, input, schema, signal, { ...config, on_token_usage(update) {
          if (update.kind === 'request') usage.push(update.counts ?? null)
          config.on_token_usage?.(update)
        } }, session, observe)
      } }
    const actor = 'fixture'
    const id = chat.create({}, { actor, idempotency_key: 'create' }).conversation.id
    for (const [i, [text, reply]] of turns.entries()) {
      turn = i
      const page = chat.send(id, { text, network_access: false }, { actor, idempotency_key: 'sample-' + i })
      const message = page.sent_message_id!
      await chat.run(id, message, () => adapter, settings, new AbortController().signal)
      const state = chat.page(id, actor).messages.find(row => row.id === message)
      expect(state?.state).toBe('replied')
      expect(state?.reply === reply).toBe(true)
      expect(bytes).toHaveLength(i === 2 ? 4 : i + 1)
      effects.cancel('conversation_message', message)
    }
    expect(receipt.includes('甲=0,乙=null')).toBe(true)
    expect(shapes).toEqual(Array(4).fill({ display: false, read: true, outputSchema: baseline,
      skills: baseline ? [] : ['agents_skills'], catalog: baseline }))
    // Same offline fixture before on-demand registration, including all 22 definitions.
    if (!baseline) {
      expect(Math.max(...tools)).toBeLessThan(12_673)
      const extra = Buffer.byteLength(JSON.stringify(CHAT_TEXT_PROTOCOL)) - Buffer.byteLength(JSON.stringify(TEXT_PROTOCOL))
      expect(extra).toBeLessThan(232)
      for (const tag of ['chart', 'agents-file', 'agents-html']) expect(CHAT_TEXT_PROTOCOL).toContain(tag)
      expect(extensionBytes).toEqual(Array(4).fill(extra))
    }
    expect(usage).toEqual([null, null, null, null])
    expect(store.cluster.groups.list()).toHaveLength(0)
    console.log(JSON.stringify({ kind: 'communication_wire', mode: baseline ? 'baseline' : 'text',
      first_utf8_bytes: bytes[0], followup_utf8_bytes: bytes[1], before_read_utf8_bytes: bytes[2], after_read_utf8_bytes: bytes[3],
      total_utf8_bytes: bytes.reduce((a, b) => a + b), calls: bytes.length, extra_calls: bytes.length - turns.length,
      tool_counts: toolCounts, tools_utf8_bytes: tools, messages_utf8_bytes: messages, system_in_messages_utf8_bytes: system,
      markdown_extension_utf8_bytes: extensionBytes, real_model_calls: 0, usage, total_tokens: null }))
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    store.close()
    rmSync(directory, { recursive: true, force: true })
  }
}, 20_000)

it.each(['conversation', 'task', 'premature batch'] as const)('scopes Skill tools to discovery and the current input (%s)', async route => {
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', '[]')
  vi.stubEnv('CLUSTER_HOST_TOOLS', '1')
  vi.spyOn(RuntimeSecrets.prototype, 'read').mockReturnValue(undefined)
  const host = clusterHost({ run: async () => { throw new Error('Unexpected non-API invocation') } })
  const directory = mkdtempSync(join(tmpdir(), 'skill-wire-'))
  const settings = new ClusterSettings(host.store)
  const initial = settings.skills()
  const skill = { name: '数据说明', description: '测试项', content: '保留实测零。' }
  const seen: string[][] = [], upfront: boolean[] = []
  type Catalog = { version: number; items: { id: string; name: string }[] }
  const receipts: { result?: { id?: string; deleted?: string }; version?: number; library?: Catalog }[] = []
  const bundled = initial.items[0]!
  const calls = ['agents_skills', 'agents_install_skill', 'agents_skills', 'agents_uninstall_skill']
  const headers = (key: string) => ({ 'idempotency-key': key })
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    const { messages, tools } = JSON.parse(raw)
    const round = seen.length
    const names: string[] = tools.map((t: { function: { name: string } }) => t.function.name)
    seen.push(names.filter(name => name.includes('skill') || name === 'agents_display').sort())
    const last = messages.at(-1)
    if (last.role === 'user') upfront.push(raw.includes(bundled.id) || raw.includes('skill_capability'))
    const value = last.role === 'tool' ? JSON.parse(last.content).value : undefined
    if (value) receipts.push(value)
    const name = calls[round]
    const args = name === 'agents_install_skill' ? { ...skill, expected_version: value?.library?.version }
      : name === 'agents_uninstall_skill' ? { id: value?.library?.items.find((item: { name: string }) => item.name === skill.name)?.id,
        expected_version: value?.library?.version } : {}
    const tool_calls = [{ id: 'skill-' + round, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
    // Discovery cannot retroactively authorize a second function in the same model response.
    if (route === 'premature batch') tool_calls.push({ id: 'early', type: 'function',
      function: { name: 'agents_install_skill', arguments: JSON.stringify({ ...skill, expected_version: 0 }) } })
    const message = name ? { role: 'assistant', content: null, tool_calls } : { role: 'assistant', content: '确认。' }
    res.end(JSON.stringify({ id: 'round-' + round, choices: [{ finish_reason: name ? 'tool_calls' : 'stop', message }] }))
  })
  try {
    const endpoint = 'http://127.0.0.1:' + await listenForFetch(server) + '/v1'
    const cfg = settings.read()
    cfg.agents.find(a => a.id === 'orchestrator')!.runtime = 'local_api'
    cfg.runtimes.local_api = { version: 1, path: endpoint, model: 'wire-fixture', api_key_env: '' }
    host.store.set('cluster-configuration', cfg)
    host.store.cluster.projects.save({ ...host.store.cluster.projects.get('fixture-project')!, working_directory: directory })
    const options = { project_id: 'fixture-project', network_access: false }
    const text = '安装数据说明 Skill，描述为测试项，正文为“保留实测零。”，核对后再卸载。'
    const chat = host.orchestrator.conversations
    const light = ['agents_skills'], loaded = [...light, 'agents_install_skill', 'agents_uninstall_skill'].sort()
    if (route !== 'task') {
      const { body } = await host.request('POST', 'conversations', { ...options, text }, headers('change'))
      const id = body.conversation.id
      if (route === 'premature batch') {
        await vi.waitFor(() => expect(chat.page(id, 'local-owner').messages[0]?.state).toBe('failed'), { timeout: 5000 })
        expect(seen).toEqual([light])
        expect(settings.skills()).toEqual(initial)
        return
      }
      await vi.waitFor(() => expect(chat.page(id, 'local-owner').messages[0]?.state).toBe('replied'), { timeout: 5000 })
      await host.request('POST', 'conversations/' + id + '/messages', { text: '谢谢。', network_access: false }, headers('follow-up'))
      await vi.waitFor(() => expect(chat.page(id, 'local-owner').messages[1]?.state).toBe('replied'), { timeout: 5000 })
    } else {
      const { body } = await host.request('POST', 'task-groups', { ...options, goal: text, mode: 'agent' }, headers('change'))
      const current = () => host.store.cluster.groups.get(body.task.id)!
      await vi.waitFor(() => expect(['completed', 'failed']).toContain(current().planning?.state), { timeout: 5000 })
      expect(current().stage, current().planning?.error).toBe('replied')
      const audit = host.store.memory.entries.list(body.task.id).filter(entry => entry.kind === 'skill.management')
      expect(audit.map(entry => JSON.parse(entry.content).request.action)).toEqual(['install_skill', 'uninstall_skill'])
    }
    expect(seen).toEqual([light, loaded, loaded, loaded, loaded, ...route === 'conversation' ? [light] : []])
    expect(upfront).toEqual(route === 'conversation' ? [false, false] : [false])
    expect(receipts).toHaveLength(4)
    expect(receipts[0]!.library).toMatchObject({ version: 0, items: expect.arrayContaining([expect.objectContaining({ id: bundled.id })]) })
    expect(receipts[0]!.library!.items.every(item => !('content' in item))).toBe(true)
    const id = receipts[1]!.result?.id
    expect(id).toEqual(expect.any(String))
    expect(receipts[1]!.version).toBe(1)
    expect(receipts[2]!.library).toMatchObject({ version: 1, items: expect.arrayContaining([expect.objectContaining({ id, name: skill.name })]) })
    expect(receipts[3]).toMatchObject({ version: 2, result: { deleted: id } })
    expect(settings.skills()).toEqual({ ...initial, version: 2 })
    expect(host.store.tickets.list()).toHaveLength(0)
  } finally {
    await host.orchestrator.closeAndDrain()
    host.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(directory, { recursive: true, force: true })
  }
}, 15000)
