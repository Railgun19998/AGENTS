import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { clusterHost } from './fixtures/cluster.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { CodexReasoner, type Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import { delegationTool, workerDelegationTool } from '../src/executor/adapters/single-agent.ts'
import { z } from 'zod'
import { ChatOutputSchema, chatOutputSchema } from '../src/cluster/schema.ts'
import { READ_APPROVAL_METHOD } from '../src/cluster/read-approval.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'

let host: ReturnType<typeof clusterHost> | undefined
const directories: string[] = []
const directory = () => { const value = mkdtempSync(join(tmpdir(), 'chat-native-')); directories.push(value); return value }
const headers = (key: string = crypto.randomUUID()) => ({ 'idempotency-key': key })
const reply = { output: { response: { title: '普通对话', reply: '已完成。' } }, thread_id: 'fixture', turn_id: 'fixture' }
const session = (extra: Partial<NativeSession> = {}): NativeSession => ({ directory: directory(), read_only: false, network_access: true,
  permission_mode: 'ask', no_subagents: true, event: () => {}, request: async () => ({ decision: 'accept' }), ...extra })
const cli = (runtime: 'claude_cli' | 'antigravity_cli', scenario: string) => new NativeCli(runtime, { binary: process.execPath,
  prefix: [resolve('tests/fixtures/native-cli-server.mjs'), runtime === 'claude_cli' ? 'claude' : 'agy', scenario], timeout_ms: 5000 })
const settled = async (id: string) => { await vi.waitFor(() => expect(host!.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('replied')); return host!.orchestrator.conversations.page(id, 'local-owner') }
afterEach(() => { host?.close(); host = undefined; for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })

it('runs tools in the selected project and exposes actual artifacts without creating a formal task', async () => {
  const project = directory()
  const run = vi.fn<Reasoner['run']>(async (_role, text, _schema, _signal, config, native) => {
    const input = JSON.parse(text)
    expect(input.instruction).toContain('自身工具')
    expect(input.delivery_instruction).toBeUndefined(); expect(input.delegation_instruction).toBeUndefined()
    expect(config?.prompt_purpose).toBe('chat')
    expect(native).toMatchObject({ directory: project, permission_mode: 'full', no_subagents: true, read_only: false, network_access: true })
    writeFileSync(join(native!.directory, 'result.txt'), 'measured zero: 0')
    native!.event('item/started', { item: { type: 'userMessage' } })
    native!.event('item/started', { item: { type: 'reasoning' } })
    native!.event('tool.call', { tool: 'write', arguments: { file_path: 'result.txt' } })
    return { ...reply, output: { response: { title: '完成', reply: '文件已写入。', blocks: [{ type: 'file', name: 'result.txt', source: 'result.txt' }] } } }
  })
  host = clusterHost({ run }); host.store.cluster.projects.add({ id: 'tool-project', name: '工具项目', owner: 'local-owner', created_at: '', working_directory: project })
  const first = await host.request('POST', 'conversations', { text: '写文件', project_id: 'tool-project', permission_mode: 'full' }, headers())
  const page = await settled(first.body.conversation.id)
  expect(run).toHaveBeenCalledTimes(1); expect(host.store.cluster.groups.list()).toEqual([])
  expect(page.messages[0]?.blocks?.[0]).toMatchObject({ type: 'file', artifact_id: expect.any(String) })
  expect(page.tools?.events).toMatchObject([{ type: 'tool.call', tool: 'write' }])
})
it('waits for a message-bound native approval, accepts an idempotent receipt and returns the real result', async () => {
  host = clusterHost({ run: async (_role, _text, _schema, _signal, _config, native) => {
    expect(native?.no_subagents).toBe(true)
    expect(await native!.request('item/commandExecution/requestApproval', { command: 'synthetic command' })).toEqual({ decision: 'accept' })
    return reply
  } })
  const first = await host.request('POST', 'conversations', { text: '执行', permission_mode: 'ask' }, headers()), id = first.body.conversation.id
  await vi.waitFor(() => expect(host!.orchestrator.conversations.page(id, 'local-owner').tools?.requests).toHaveLength(1))
  const request = host.orchestrator.conversations.page(id, 'local-owner').tools!.requests[0]!
  expect(request).toMatchObject({ state: 'pending', message_id: first.body.messages[0].id })
  expect((await host.request('POST', `conversations/wrong/tool-requests/${request.id}/respond`, { decision: 'approve' }, headers())).status).toBe(404)
  const receipt = headers('one-approval')
  expect((await host.request('POST', `conversations/${id}/tool-requests/${request.id}/respond`, { decision: 'approve' }, receipt)).status).toBe(200)
  await settled(id)
  expect((await host.request('POST', `conversations/${id}/tool-requests/${request.id}/respond`, { decision: 'approve' }, receipt)).status).toBe(200)
  expect((await host.request('POST', `conversations/${id}/tool-requests/${request.id}/respond`, { decision: 'approve' }, headers())).status).toBe(409)
})
it('cancels pending requests on stop and rejects a late approval', async () => {
  host = clusterHost({ run: async (_role, _text, _schema, _signal, _config, native) => { await native!.request('item/fileChange/requestApproval', { tool: 'write' }); return reply } })
  const first = await host.request('POST', 'conversations', { text: '等待批准' }, headers()), id = first.body.conversation.id
  await vi.waitFor(() => expect(host!.orchestrator.conversations.page(id, 'local-owner').tools?.requests).toHaveLength(1))
  const request = host.orchestrator.conversations.page(id, 'local-owner').tools!.requests[0]!
  await host.request('POST', `conversations/${id}/stop`, {}, headers())
  expect((await host.request('POST', `conversations/${id}/tool-requests/${request.id}/respond`, { decision: 'approve' }, headers())).status).toBe(409)
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]).toMatchObject({ state: 'cancelled' })
})
it('expires a released chat request without reporting an owner refusal', async () => {
  host = clusterHost()
  host.store.cluster.projects.add({ id: 'released', name: '只读样例', owner: 'local-owner', created_at: '', working_directory: directory() })
  const tools = host.orchestrator.conversations.tools
  const native = await tools.session('example', 'request', 'local-owner', 'released', 'ask', new AbortController().signal)
  const pending = native.request('item/commandExecution/requestApproval', { command: 'synthetic operation' })
  expect(tools.state('example').requests[0]?.state).toBe('pending')
  tools.release('request')
  await expect(pending).resolves.toBeUndefined()
  expect(tools.state('example').requests[0]?.state).toBe('cancelled')
})
it.each(['local', 'external', 'mixed', 'escalation', 'reject', 'unknown'] as const)('uses the owner decision for chat when file scope requires it (%s)', async kind => {
  const result = vi.fn(), reviewed = vi.fn()
  host = clusterHost({ run: async (_role, _text, _schema, _signal, config, native) => {
    if (config?.prompt_purpose === 'permission_review') { reviewed(); return reply }
    const command = kind === 'unknown' ? 'unknown-script' : kind === 'mixed' ? 'Copy-Item a.txt ../a.txt'
      : kind === 'local' || kind === 'escalation' ? 'Get-Content -LiteralPath build/file.txt' : 'Get-Content ../outside.txt'
    result(await native!.request('item/commandExecution/requestApproval', { tool: 'pwsh', arguments: { command }, harnessTool: true, escalation: kind === 'escalation' }))
    return reply
  } })
  host.store.cluster.projects.add({ id: 'automatic', name: '权限样例', owner: 'local-owner', created_at: '', working_directory: directory() })
  const first = await host.request('POST', 'conversations', { text: '运行合成样例', project_id: 'automatic', permission_mode: 'auto' }, headers()), id = first.body.conversation.id
  const requests = () => host!.orchestrator.conversations.page(id, 'local-owner').tools?.requests
  if (kind !== 'local') {
    await vi.waitFor(() => expect(requests()).toHaveLength(1))
    expect(result).not.toHaveBeenCalled()
    expect(requests()![0]).toMatchObject({ state: 'pending', params: { review: { decision: 'ask' } } })
    expect(JSON.stringify(requests())).not.toContain('private-test-value')
    const decision = kind === 'reject' ? 'approve' : 'reject'
    expect((await host.request('POST', `conversations/${id}/tool-requests/${requests()![0]!.id}/respond`, { decision }, headers())).status).toBe(200)
  }
  await settled(id)
  expect(reviewed).not.toHaveBeenCalled()
  expect(result).toHaveBeenCalledExactlyOnceWith({ decision: kind === 'local' || kind === 'reject' ? 'accept' : 'decline' })
  if (kind === 'local') expect(requests()).toEqual([])
})
it.runIf(process.platform === 'win32')('shows only real guarded chat read cards and revokes an expired card independently', async ({ onTestFinished }) => {
  const cancel = new AbortController(), results = vi.fn(), invalid = vi.fn()
  const cli = vi.spyOn(NativeCli.prototype, 'run').mockImplementation(async (_role, _text, _schema, _signal, _config, native) => {
    await native!.request(READ_APPROVAL_METHOD, { kind: 'read', path: 'forged' }).catch(invalid)
    results(await Promise.allSettled(['cancel', 'allow', 'reject'].map((id, i) =>
      native!.review_read!({ path: id + '.ps1', first: i + 1 }, i ? new AbortController().signal : cancel.signal))))
    return reply
  })
  onTestFinished(() => cli.mockRestore())
  host = clusterHost()
  const base = resolve('.cache/chat-read-requests')
  mkdirSync(base, { recursive: true })
  const project = mkdtempSync(join(base, 'review-'))
  directories.push(project)
  host.store.cluster.projects.add({ id: 'guarded-project', name: '只读样例', owner: 'local-owner', created_at: '', working_directory: project })
  const settings = new ClusterSettings(host.store)
  const identity = { actor: 'local-owner', idempotency_key: crypto.randomUUID() }
  settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'controlled-agy', api_key_env: '' }, identity)
  const { id: agentId, version, ...agent } = settings.agents().find(agent => agent.id === 'orchestrator')!
  settings.saveAgent(agentId, { ...agent, runtime: 'antigravity_cli', expected_version: version }, { ...identity, idempotency_key: crypto.randomUUID() })
  const first = await host.request('POST', 'conversations', { text: '阅读合成样例', project_id: 'guarded-project', network_access: false, permission_mode: 'auto' }, headers())
  const id = first.body.conversation.id
  const page = () => host!.orchestrator.conversations.page(id, 'local-owner')
  await vi.waitFor(() => expect(page().tools?.requests, page().messages[0]?.error).toHaveLength(3))
  expect(invalid).toHaveBeenCalledOnce()
  const [old, allow, deny] = page().tools!.requests
  expect(allow).toMatchObject({ method: READ_APPROVAL_METHOD, params: { path: 'allow.ps1', kind: 'read' } })
  cancel.abort()
  expect(page().tools?.requests.map(item => item.state)).toEqual(['cancelled', 'pending', 'pending'])
  const answer = async (key: string, decision: string) => (await host!.request('POST', `conversations/${id}/tool-requests/${key}/respond`, { decision }, headers())).status
  expect(await answer(old!.id, 'approve')).toBe(409)
  expect(await answer(allow!.id, 'approve')).toBe(200)
  expect(await answer(deny!.id, 'reject')).toBe(200)
  await settled(id)
  expect(results).toHaveBeenCalledExactlyOnceWith([{ status: 'rejected', reason: expect.any(Error) },
    { status: 'fulfilled', value: 'approve' }, { status: 'fulfilled', value: 'reject' }])
})
it('retains Codex native tools, integrations and networking while disabling native multi-agent tools', async () => {
  const native = session()
  const result = await new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'single-agent'], timeout_ms: 5000 })
    .run('orchestrator', 'Use tools yourself.', {}, new AbortController().signal, undefined, native)
  expect(result.output).toMatchObject({ state: 'ready' })
  expect(readFileSync(join(native.directory, 'native-result.txt'), 'utf8')).toBe('native tool output')
})
it('transports optional chat blocks through Codex strict schemas and restores their absence', async () => {
  const result = await new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'single-agent-schema'], timeout_ms: 5000 })
    .run('orchestrator', 'Use tools.', z.toJSONSchema(z.object({ response: ChatOutputSchema }).strict()), new AbortController().signal, undefined, session())
  expect(result.output).toEqual({ response: { title: '完成', reply: '原生工具已完成。' } })
  expect(ChatOutputSchema.parse((result.output as any).response).blocks).toBeUndefined()
})
it.each(['antigravity_cli', 'claude_cli'] as const)('accepts a long %s reply through its native protocol', async runtime => {
  const schema = z.object({ response: chatOutputSchema(runtime) }).strict()
  const result = await cli(runtime, 'long-chat').run('orchestrator', '长回复', z.toJSONSchema(schema),
    new AbortController().signal, undefined, session())
  expect(schema.parse(result.output).response.reply).toBe('中文🙂'.repeat(11000) + '末尾')
})
it('removes only the ordinary CLI reply cap and preserves strict validation and existing API limits', () => {
  const long = { title: '回复', reply: 'a'.repeat(32001) }
  for (const runtime of ['codex_app_server', 'antigravity_cli', 'claude_cli'] as const) {
    const chat = chatOutputSchema(runtime)
    expect(z.toJSONSchema(chat).properties?.reply).not.toHaveProperty('maxLength')
    expect(chat.safeParse(long).success).toBe(true)
    for (const invalid of [{ reply: ' ' }, { title: 'a'.repeat(161) }, { extra: true }, { blocks: [null] }])
      expect(chat.safeParse({ ...long, ...invalid }).success).toBe(false)
    for (const kind of ['diagnostic', 'self_check'] as const)
      expect(chatOutputSchema(runtime, kind).safeParse(long).success).toBe(false)
  }
  for (const runtime of ['provider_api', 'local_api', 'local_api_custom', 'dsh'] as const) {
    const bounded = chatOutputSchema(runtime)
    expect(bounded.safeParse({ ...long, reply: long.reply.slice(1) }).success).toBe(true)
    expect(bounded.safeParse(long).success).toBe(false)
  }
})
it.each(['chat', 'worker'])('returns %s answers to Codex in native App Server framing', async kind => {
  const request = vi.fn(async () => ({ answers: { file: kind === 'chat' ? ['fixture.md'] : { answers: ['fixture.md'] } } }))
  const adapter = new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'native-input'], timeout_ms: 4000 })
  const scope = session({ network_access: false, request, no_subagents: kind === 'chat' ? true : undefined, formal_worker: kind === 'worker' ? true : undefined })
  await expect(adapter.run('executor', 'Choose file', {}, new AbortController().signal, undefined, scope))
    .resolves.toMatchObject({ output: { state: 'ready' } })
  expect(request).toHaveBeenCalledExactlyOnceWith('item/tool/requestUserInput', { questions: [{ id: 'file', question: 'Output file?', options: undefined }], native_request_id: '903' })
})
it.each(['codex_app_server', 'claude_cli'] as const)('keeps %s worker questions on the task relay and blocks peer reply questions', async runtime => {
  const codex = runtime === 'codex_app_server'
  const adapter = codex ? new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'native-input'], timeout_ms: 4000 })
    : cli('claude_cli', 'worker-question')
  const ask_user = vi.fn(), request = vi.fn(async () => ({ answers: { file: { answers: ['fixture.md'] }, '0': { answers: ['First', 'Second'] } } }))
  const config = { runtime: { version: 0, path: '', model: '', api_key_env: '' }, ask_user,
    agent: { id: 'executor', role: 'executor', version: 0, name: '执行', description: '', runtime, model: '', enabled: true, agent_md: '', skills: [], prompts: [] } }
  const scope = session({ network_access: !codex, no_subagents: undefined, formal_worker: true, request })
  await adapter.run('executor', 'Question', {}, new AbortController().signal, config, scope)
  await expect(adapter.run('executor', 'Answer peer', {}, new AbortController().signal, config, { ...scope, peer_answer: true }))
    .rejects.toThrow('用户提问未获准')
  expect(request).toHaveBeenCalledTimes(1)
  expect(ask_user).not.toHaveBeenCalled()
})
it.each(['codex_app_server', 'claude_cli'] as const)('routes only a standalone current %s intermediate message once', async runtime => {
  const adapter = runtime === 'claude_cli' ? cli(runtime, 'peer-standalone') : new CodexReasoner({ binary: process.execPath,
    prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'peer-standalone'], timeout_ms: 5000 })
  const on_peer_text = vi.fn(() => true)
  const native = session({ formal_worker: true, network_access: runtime === 'claude_cli' })
  const config = { runtime: { version: 0, path: '', model: '', api_key_env: '' }, on_peer_text,
    agent: { id: 'executor', role: 'executor', version: 0, name: '执行', description: '', runtime, model: '', enabled: true, agent_md: '', skills: [], prompts: [] } }
  await adapter.run('executor', 'Receive', {}, new AbortController().signal, config, native)
  expect(on_peer_text).toHaveBeenCalledExactlyOnceWith('@backend 字段是什么？', runtime === 'claude_cli' ? 'native-cli' : 'native-thread', 'ok')
})
it('restricts a Claude reply to the resumed thread without business tools even on a full grant', async () => {
  const scope = session({ formal_worker: true, permission_mode: 'full', resumed_thread: 'native-cli', peer_answer: true })
  await expect(cli('claude_cli', 'peer-answer').run('executor', 'Answer', {}, new AbortController().signal, undefined, scope))
    .resolves.toMatchObject({ thread_id: 'native-cli', output: { answer: '字段为数组。' } })
})
it('keeps Claude tools enabled and refuses native Agent requests before presenting an approval', async () => {
  await expect(cli('claude_cli', 'single-agent').run('analyst', 'Use your tools.', {}, new AbortController().signal, undefined, session())).resolves.toMatchObject({ output: { state: 'ready' } })
  const request = vi.fn()
  await expect(cli('claude_cli', 'single-agent-attempt').run('analyst', 'Do it yourself.', {}, new AbortController().signal, undefined, session({ request })))
    .resolves.toMatchObject({ output: { response: { title: '工具权限未获批准' } } })
  expect(request).not.toHaveBeenCalled()
})
it('returns the actual user answer to Claude native AskUserQuestion', async () => {
  const request = vi.fn(async () => ({ answers: { '0': ['First'] } }))
  await expect(cli('claude_cli', 'single-agent-question').run('analyst', 'Ask user.', {}, new AbortController().signal, undefined, session({ request })))
    .resolves.toMatchObject({ output: { response: { reply: '收到用户选择。' } } })
  expect(request).toHaveBeenCalledWith('item/tool/requestUserInput', expect.objectContaining({ questions: [expect.objectContaining({ id: '0', question: 'Which fixture?' })] }))
})
it.each(['worker-question', 'offline-question', 'question-cancel'])('returns Claude worker questions as clarifications with nested responses (%s)', async scenario => {
  const values = scenario === 'worker-question' ? ['First', 'Second'] : ['First']
  const request = vi.fn(async () => ({ answers: scenario === 'question-cancel' ? {} : { '0': { answers: values } } }))
  const scope = session({ network_access: scenario !== 'offline-question', request, no_subagents: undefined, formal_worker: true })
  await expect(cli('claude_cli', scenario).run('executor', 'Question', {}, new AbortController().signal, undefined, scope))
    .resolves.toMatchObject({ output: { response: { reply: '收到用户选择。' } } })
  expect(request).toHaveBeenCalledExactlyOnceWith('item/tool/requestUserInput', { questions: [expect.objectContaining({ id: '0', multi_select: scenario === 'worker-question' })] })
})
it.each(['controller-question', 'controller-bash'])('exposes only Claude AskUserQuestion for controller decisions (%s)', async scenario => {
  const ask_user = vi.fn(async () => ({ answers: { '0': ['First'] } }))
  const adapter = new NativeCli('claude_cli', { binary: process.execPath, directory: directory(),
    prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'claude', scenario], timeout_ms: 5000 })
  const action = adapter.run('orchestrator', 'Choice', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' }, ask_user, prompt_purpose: 'result',
    agent: { id: 'orchestrator', role: 'orchestrator', version: 0, name: '总控', description: '', runtime: 'claude_cli', model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
  })
  if (scenario === 'controller-bash') { await expect(action).rejects.toThrow('业务工具'); expect(ask_user).not.toHaveBeenCalled() }
  else { await expect(action).resolves.toMatchObject({ output: { response: { title: '已答复' } } }); expect(ask_user).toHaveBeenCalledTimes(1) }
})
it('sends image bytes over AGY ACP with a native chat tool allowlist', async () => {
  const configuration = { runtime: { version: 0, path: '', model: '', api_key_env: '' },
    agent: { id: 'analyst', version: 0, name: '分析', description: '', role: 'analyst', runtime: 'antigravity_cli' as const, model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
    attachments: [{ id: 'one', name: 'one.png', kind: 'image' as const, media_type: 'image/png', bytes: 5, sha256: 'hash', created_at: '', data: 'aW1hZ2U=' }] }
  await expect(cli('antigravity_cli', 'image').run('analyst', 'Read image.', {}, new AbortController().signal, configuration, session())).resolves.toMatchObject({ output: { state: 'ready' } })
  await expect(cli('antigravity_cli', 'no-image').run('analyst', 'Read image.', {}, new AbortController().signal, configuration, session())).rejects.toThrow('未声明支持图片')
  await expect(cli('antigravity_cli', 'chat-fallback').run('analyst', 'Must not be sent.', {}, new AbortController().signal, configuration, session())).rejects.toThrow('未加载指定的 Agent')
})
it('keeps the delegation backstop independent of native tool selection', () => {
  for (const name of ['invoke_subagent', 'spawn_agent', 'Agent', 'Task', 'teamwork']) expect(delegationTool(name)).toBe(true)
  for (const name of ['read_file', 'edit_file', 'run_command', 'search_web']) expect(delegationTool(name)).toBe(false)
})

const worker = (extra: Partial<NativeSession> = {}) => session({ no_subagents: undefined, formal_worker: true, ...extra })
it('only recognizes actual worker delegation tool identifiers', () => {
  for (const name of ['invoke_subagent', 'spawn_agent', 'Agent', 'Task', 'TeamCreate', 'send_input']) expect(workerDelegationTool(name)).toBe(true)
  for (const name of ['swarmplot', 'rg invoke_subagent', 'task_list', 'read_file', 'run_command', 'search_web']) expect(workerDelegationTool(name)).toBe(false)
})
it('disables delegation on Codex worker start and resume while preserving normal native tools', async () => {
  const codex = new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'single-agent'], timeout_ms: 5000 })
  const native = worker()
  const run = (resumed_thread?: string) => codex.run('analyst', 'Do it yourself.', {}, new AbortController().signal, undefined, { ...native, resumed_thread })
  const first = await run()
  expect((await run(first.thread_id)).output).toMatchObject({ state: 'ready' })
  expect(readFileSync(join(native.directory, 'native-result.txt'), 'utf8')).toBe('native tool output')
})
it('stops a reported Codex delegation even when the CLI ignores the disabled feature', async () => {
  const codex = new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'worker-agent-event'], timeout_ms: 5000 })
  await expect(codex.run('analyst', 'Work.', {}, new AbortController().signal, undefined, worker({ network_access: false })))
    .rejects.toThrow('工作项禁止原生子 Agent')
})
it.each([['claude_cli', 'single-agent-attempt'], ['antigravity_cli', 'worker-agent-request']] as const)(
  'blocks %s delegation before human approval and preserves the worker refusal format', async (runtime, scenario) => {
    const request = vi.fn(async () => ({ decision: 'accept' }))
    const result = await cli(runtime, scenario).run('analyst', 'Do it yourself.', {}, new AbortController().signal, undefined, worker({ request }))
    expect(result.output).toMatchObject({ state: 'blocked', summary: expect.stringContaining('权限') })
    expect(result.output).not.toHaveProperty('response')
    expect(request).not.toHaveBeenCalled()
  })
it('preserves ordinary Claude and AGY worker tools, and stops an unapproved AGY agent event', async () => {
  const run = (runtime: 'claude_cli' | 'antigravity_cli', scenario: string) =>
    cli(runtime, scenario).run('analyst', 'Work.', {}, new AbortController().signal, undefined, worker())
  await expect(run('claude_cli', 'single-agent')).resolves.toMatchObject({ output: { state: 'ready' } })
  await expect(run('antigravity_cli', 'worker-read')).resolves.toMatchObject({ output: { state: 'ready' } })
  await expect(run('antigravity_cli', 'worker-agent-event')).rejects.toThrow('超出当前授权范围')
})
