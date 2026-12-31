import { afterEach, expect, it, vi } from 'vitest'
import { createFixtureWorktree } from './fixtures/workspace-git.ts'
import { MockAgent } from 'undici'
import * as network from '../src/cluster/network.ts'
import { createServer, type Server } from 'node:http'
import { listenForFetch } from './fixtures/http-listener.ts'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync, symlinkSync, truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentsTools, HarnessTools, scopedPath } from '../src/executor/adapters/dsh-runtime.ts'
import { Store } from '../src/app/store.ts'
import { ChatTools } from '../src/cluster/chat-tools.ts'
import { READ_APPROVAL_METHOD } from '../src/cluster/read-approval.ts'
import { bindProjectCompatibility } from '../src/cluster/investigation-routing.ts'
import { claudePlanningRead } from '../src/executor/adapters/claude-planning-read.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import { NativeSessionMismatch, NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import { ROLES } from '../src/cluster/model.ts'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'
import { extendHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import { z } from 'zod'
import { VisualBlocksSchema } from '../src/cluster/visual-model.ts'

const clean: (() => void | Promise<void>)[] = []
afterEach(async () => {
  const errors: unknown[] = []
  for (const close of clean.splice(0).reverse()) try { await close() } catch (error) { errors.push(error) }
  if (errors.length) throw new AggregateError(errors, 'Runtime fixture failed')
})
function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'agents-runtime-test-')), directory = join(root, 'approved')
  mkdirSync(directory); mkdirSync(join(root, 'outside'))
  clean.push(() => rmSync(root, { force: true, recursive: true }))
  return { root, directory }
}
function session(directory: string, read_only = false, network_access = true) {
  const event = vi.fn(), scope: NativeSession = { directory, read_only, network_access, event, request: async () => { throw new Error('No escalation') } }
  return scope
}
async function registry(scope: NativeSession, signal = new AbortController().signal) {
  const tools = await HarnessTools.create(scope, signal); clean.push(() => tools.close()); return tools
}
async function localRegistry(scope: NativeSession, signal = new AbortController().signal) {
  const tools = await AgentsTools.create(scope, signal); clean.push(() => tools.close()); return tools
}
const config = (path: string): ReasoningConfiguration => ({
  runtime: { version: 0, path, model: 'inherited', api_key_env: 'TEST_KEY' }, proxy: { mode: 'direct', url: '', no_proxy: '' },
  agent: { id: 'test-api', version: 0, name: '测试', role: 'executor', runtime: 'provider_api', model: 'selected', enabled: true,
    description: '', agent_md: '执行合成验收', skills: [], prompts: [] },
})
async function endpoint(handler: (request: any) => unknown | Promise<unknown>) {
  const failures: unknown[] = []
  const server: Server = createServer((req, res) => {
    void respond().catch(error => {
      failures.push(error)
      if (!res.destroyed) { res.statusCode = 500; res.end() }
    })
    async function respond() {
      const chunks = []; for await (const chunk of req) chunks.push(chunk)
      const result = await handler(JSON.parse(Buffer.concat(chunks).toString()))
      if (res.destroyed) return
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(result))
    }
  })
  const port = await listenForFetch(server)
  clean.push(async () => {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
    if (failures.length) throw failures[0]
  })
  return `http://127.0.0.1:${port}`
}
const completion = (round: number, tool?: [string, object], id = `call-${round}`) => ({ id: `turn-${round}`, choices: [{
  finish_reason: tool ? 'tool_calls' : 'stop', message: { role: 'assistant', reasoning_content: `private-reasoning-${round}`,
    content: tool ? null : JSON.stringify({ state: 'ready', summary: 'checked' }),
    ...tool ? { tool_calls: [{ id, type: 'function', function: { name: tool[0], arguments: JSON.stringify(tool[1]) } }] } : {} },
}] })

it.each(['normalize', 'repair'])('uses program-first API worker report %s without repeating its tool', async mode => {
  const { directory } = workspace(), requests: any[] = []
  const chart = { type: 'chart', chart_type: 'bar', title: '数据', labels: ['零值', '未测试'], series: [{ name: '强度', values: [0, null] }] }
  const expected = { state: 'ready', summary: '文件已写入', blocks: [chart] }
  const url = await endpoint(body => {
    requests.push(body)
    if (requests.length === 1) return completion(0, ['write', { file_path: 'once.txt', content: 'one execution' }])
    const result = completion(requests.length)
    result.choices[0]!.message.content = requests.length === 2
      ? mode === 'normalize' ? '```json\n' + JSON.stringify({ ...expected, blocks: JSON.stringify([chart]) }) + '\n```' : JSON.stringify({ state: 'ready', blocks: [chart] })
      : JSON.stringify(expected)
    return result
  })
  const schema = z.toJSONSchema(z.object({ state: z.enum(['ready', 'blocked', 'failed']), summary: z.string(), blocks: VisualBlocksSchema }).strict())
  const scope = session(directory)
  const result = await new ProviderReasoner({ apiKey: () => 'fixture' }).run('executor', 'Write once.', schema, new AbortController().signal, config(url), scope)
  expect(result.output).toEqual(expected); expect(requests).toHaveLength(mode === 'normalize' ? 2 : 3)
  expect(readFileSync(join(directory, 'once.txt'), 'utf8')).toBe('one execution')
  expect((scope.event as any).mock.calls.filter(([type, data]: any[]) => type === 'native.tool' && data.status === 'completed')).toHaveLength(1)
  if (mode === 'repair') { expect(requests[2].tools).toBeUndefined(); expect(requests[2].messages.at(-1).content).toContain('output_format_correction') }
})
it.each(['provider_api', 'local_api', 'local_api_00000000-0000-4000-8000-000000000001'] as const)('runs the complete %s tool protocol with real files and sandboxed commands, preserving reasoning and exact IDs', async runtime => {
  const { directory } = workspace(), scope = session(directory)
  const calls: [string, object][] = [
    ['write', { file_path: 'result.txt', content: 'alpha' }],
    ['edit', { file_path: 'result.txt', old_string: 'alpha', new_string: 'beta' }],
    ['pwsh', { description: 'Check real result', command: "if ((Get-Content result.txt -Raw) -ne 'beta') { exit 5 }; 'verified-beta'" }],
    ['read', { file_path: 'result.txt' }],
  ]
  let round = 0
  const url = await endpoint(body => {
    expect(body.model).toBe('selected'); expect(body.reasoning_effort).toBe('high'); expect(body.tools.map((tool: any) => tool.function.name)).toContain('list_directory')
    for (let index = 0; index < round; index++) {
      const assistant = body.messages[2 + index * 2], receipt = body.messages[3 + index * 2]
      expect(assistant.reasoning_content).toBe(`private-reasoning-${index}`)
      expect(receipt).toMatchObject({ role: 'tool', tool_call_id: `call-${index}` })
    }
    return { ...completion(round, calls[round++]), usage: { prompt_tokens: 100, completion_tokens: 20 } }
  })
  const selectedConfig = config(url); selectedConfig.agent.reasoning_effort = 'high'; selectedConfig.agent.runtime = runtime
  if (runtime !== 'provider_api') selectedConfig.runtime.api_key_optional = true
  selectedConfig.on_token_usage = vi.fn()
  const result = await new ProviderReasoner({ apiKey: () => runtime === 'provider_api' ? 'never-in-prompt' : undefined }).run('executor', '闭环', {}, new AbortController().signal, selectedConfig, scope)
  expect(result.output).toMatchObject({ state: 'ready' }); expect(round).toBe(5)
  expect(vi.mocked(selectedConfig.on_token_usage).mock.calls.map(([usage]) => usage.counts?.total_tokens)).toEqual([120, 120, 120, 120, 120])
  expect(readFileSync(join(directory, 'result.txt'), 'utf8')).toBe('beta')
  const events = vi.mocked(scope.event).mock.calls
  expect(events.filter(([type, event]) => type === 'native.tool' && event.status === 'completed')).toHaveLength(4)
  expect(JSON.stringify(events)).toContain('verified-beta'); expect(JSON.stringify(events)).not.toContain('private-reasoning')
})
it('denies unknown tools, malformed parameters and repeated call IDs before replaying any operation', async () => {
  const { directory } = workspace()
  for (const [tool, args] of [['unknown', {}], ['write', { file_path: 5, content: 'bad' }]] as [string, object][]) {
    const url = await endpoint(() => completion(0, [tool, args]))
    await expect(new ProviderReasoner({ apiKey: () => 'key' }).run('executor', '', {}, new AbortController().signal, config(url), session(directory))).rejects.toThrow('模型 API')
  }
  let count = 0
  const url = await endpoint(() => completion(count++, ['write', { file_path: 'once.txt', content: String(count) }], 'same-id'))
  await expect(new ProviderReasoner({ apiKey: () => 'key' }).run('executor', '', {}, new AbortController().signal, config(url), session(directory))).rejects.toThrow('重复')
  expect(readFileSync(join(directory, 'once.txt'), 'utf8')).toBe('1'); expect(count).toBe(2)
})
it('does not replay a business tool when its final response has invalid JSON', async () => {
  const { directory } = workspace(), scope = session(directory)
  let count = 0
  const url = await endpoint(() => {
    if (count++ === 0) return completion(0, ['write', { file_path: 'once.txt', content: 'once' }])
    const result = completion(1); result.choices[0]!.message.content = 'not JSON'; return result
  })
  await expect(new ProviderReasoner({ apiKey: () => 'key' }).run('executor', '', {}, new AbortController().signal, config(url), scope)).rejects.toThrow('未重放已执行工具')
  expect(count).toBe(4); expect(readFileSync(join(directory, 'once.txt'), 'utf8')).toBe('once')
  expect(vi.mocked(scope.event).mock.calls.filter(([type, value]) => type === 'native.tool' && value.status === 'started')).toHaveLength(1)
})
it('corrects a native chat final response without re-executing tools or offering them in the correction round', async () => {
  const { directory } = workspace(), scope = { ...session(directory), no_subagents: true }
  let count = 0
  const url = await endpoint(body => {
    count++
    if (count === 1) return completion(0, ['write', { file_path: 'once.txt', content: 'once' }])
    const result = completion(count)
    if (count === 2) result.choices[0]!.message.content = 'not JSON'
    else {
      expect(body.tools).toBeUndefined()
      expect(body.messages.some((message: any) => message.role === 'tool')).toBe(true)
      result.choices[0]!.message.content = JSON.stringify({ reply: '文件已写入。' })
    }
    return result
  })
  const schema = { type: 'object', additionalProperties: false, properties: { reply: { type: 'string' } }, required: ['reply'] }
  const result = await new ProviderReasoner({ apiKey: () => 'key' }).run('orchestrator', '写一次文件', schema, new AbortController().signal, config(url), scope)
  expect(result.output).toEqual({ reply: '文件已写入。' }); expect(count).toBe(3)
  expect(readFileSync(join(directory, 'once.txt'), 'utf8')).toBe('once')
  expect(vi.mocked(scope.event).mock.calls.filter(([type, value]) => type === 'native.tool' && value.status === 'started')).toHaveLength(1)
})
it.each(['chat', 'worker'])('exposes native DSH/API file tools while excluding delegation even with full %s access', async mode => {
  const { directory } = workspace(), tools = await registry({ ...session(directory), permission_mode: 'full',
    ...mode === 'worker' ? { formal_worker: true as const } : { no_subagents: true } })
  const execute = vi.fn(async () => 'must not run')
  tools.ctx.tools.register({ name: 'invoke_subagent', description: 'Forbidden synthetic delegation', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: value => [{ type: 'text', text: String(value) }] }, execute })
  expect(tools.schemas().map(tool => tool.name)).toContain('write')
  expect(tools.schemas().map(tool => tool.name)).not.toContain('invoke_subagent')
  expect((await tools.execute('forbidden', 'invoke_subagent', {})).isError).toBe(true)
  expect(execute).not.toHaveBeenCalled()
  expect((await tools.execute('allowed', 'write', { file_path: 'single.txt', content: 'own tools' })).isError).not.toBe(true)
  expect(readFileSync(join(directory, 'single.txt'), 'utf8')).toBe('own tools')
})
it('enforces read-only, canonical directory boundaries, secret paths and offline command policy in the shared registry', async () => {
  const { directory } = workspace(), tools = await registry(session(directory, true, false))
  for (const [name, args] of [ ['write', { file_path: 'no.txt', content: 'denied' }],
    ['read', { file_path: '../outside/secret.txt' }], ['read', { file_path: '.env.local' }],
    ['pwsh', { description: 'Offline command', command: 'Write-Output not-run' }],
    ['pwsh', { description: 'Escalation', command: 'echo denied', sandbox_permissions: 'danger-full-access' }],
  ] as [string, object][]) expect((await tools.execute(name, name, args)).isError).toBe(true)
  expect(existsSync(join(directory, 'no.txt'))).toBe(false)
  expect((await tools.execute('list', 'list_directory', { path: '.' })).isError).toBe(true)
  expect((await tools.execute('discover', 'glob', { pattern: '*', path: '.' })).isError).toBe(false)
})
it('proves the actual Windows command sandbox denies a sibling write outside the writable root', async () => {
  const { directory, root } = workspace(), tools = await registry(session(directory))
  const result = await tools.execute('outside-write', 'pwsh', { description: 'Probe denied sibling write',
    command: "$ErrorActionPreference='Stop'; Set-Content -LiteralPath '../outside/escaped.txt' -Value escaped" })
  expect(existsSync(join(root, 'outside', 'escaped.txt'))).toBe(false)
  expect((result as any).value?.sandbox?.mode).toBe('workspace-write')
  expect((result as any).value?.exitCode).not.toBe(0)
})
it('cancels an in-flight command and drains its owned process before returning', async () => {
  const { directory } = workspace(), abort = new AbortController(), tools = await registry(session(directory), abort.signal)
  const pending = tools.execute('cancel', 'pwsh', { description: 'Cancel delayed write', command: "Set-Content started.txt yes; Start-Sleep -Seconds 30; Set-Content late.txt no" })
  await vi.waitFor(() => expect(existsSync(join(directory, 'started.txt'))).toBe(true), { timeout: 15000 })
  abort.abort(); const result = await pending
  expect(existsSync(join(directory, 'late.txt'))).toBe(false)
  expect(result.isError).toBe(true)
}, 25000)
it('does not accept a text-only success as evidence that tools executed', async () => {
  const { directory } = workspace(), url = await endpoint(() => completion(0))
  await expect(new ProviderReasoner({ apiKey: () => 'key' }).run('executor', '', {}, new AbortController().signal, config(url), session(directory))).rejects.toThrow('没有成功执行')
})
it('requires a real API tool for wrapped ready and shares its receipt only across this dispatch', async () => {
  const { directory } = workspace(), signal = new AbortController().signal
  writeFileSync(join(directory, 'one.txt'), 'evidence')
  const scope: NativeSession = { ...session(directory), scope_id: 'first', worker_tools: { scope_id: 'first' } }
  const adapter = new ProviderReasoner({ apiKey: () => 'fixture' })
  const schema = extendHostEnvelope({ type: 'object', required: ['state'], properties: { state: { type: 'string' } } },
    [{ type: 'object', required: ['action'], properties: { action: { const: 'list_attachments' } } }]).schema
  let round = 0
  const url = await endpoint(() => {
    if (++round === 2) return completion(round, ['read', { file_path: 'one.txt' }])
    const result = completion(round)
    result.choices[0]!.message.content = JSON.stringify({ response: round === 3 ? { action: 'list_attachments' } : { state: 'ready' } })
    return result
  })
  const run = (target: NativeSession) => adapter.run('executor', 'test', schema, signal, config(url), target)
  await expect(run(scope)).rejects.toThrow('没有成功执行')
  expect((await run(scope)).output).toMatchObject({ response: { action: 'list_attachments' } })
  expect((await run({ ...scope })).output).toMatchObject({ response: { state: 'ready' } })
  await expect(run({ ...scope, scope_id: 'other' })).rejects.toThrow('没有成功执行')
  await expect(run({ ...scope, worker_tools: { scope_id: 'first' } })).rejects.toThrow('没有成功执行')
  expect((scope.event as any).mock.calls.filter(([type, data]: any[]) => type === 'native.tool' && data.status === 'completed')).toHaveLength(1)
})
it.each(['project', 'exact-input'])('denies a secret-bearing project source and redacts separately granted originals before API receipts and events (%s)', async mode => {
  const { directory } = workspace(), secret = 'fixture-credential-never-returned', scope = session(directory)
  writeFileSync(join(directory, 'input.txt'), secret)
  const requests: any[] = []
  const url = await endpoint(body => {
    requests.push(body)
    return requests.length === 2 ? completion(1) : completion(0, ['read', { file_path: 'input.txt' }])
  })
  if (mode === 'exact-input') scope.read_paths = [join(directory, 'input.txt')]
  const run = new ProviderReasoner({ apiKey: () => secret }).run('executor', '', {}, new AbortController().signal, config(url), scope)
  if (mode === 'project') await expect(run).rejects.toThrow('没有成功执行任何工具')
  else await run
  expect(requests).toHaveLength(2)
  expect(JSON.stringify(requests).includes(secret)).toBe(false)
  expect(requests[1].messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'call-0',
    content: expect.stringContaining(mode === 'project' ? '"isError":true' : '[REDACTED]') })
  const events = vi.mocked(scope.event).mock.calls
  expect(JSON.stringify(events).includes(secret)).toBe(false)
  if (mode === 'project') expect(events.find(([type, data]) => type === 'native.tool' && data.status === 'failed')).toBeDefined()
  else expect(events.find(([type, data]) => type === 'native.tool' && data.status === 'completed')?.[1].result).toContain('[REDACTED]')
  expect(readFileSync(join(directory, 'input.txt'), 'utf8')).toBe(secret)
})
it('cancellation terminates the command descendant created by this task', async () => {
  const { directory } = workspace(), abort = new AbortController(), tools = await registry(session(directory), abort.signal)
  const program = 'const fs=require("fs"),cp=require("child_process");const c=cp.spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore",windowsHide:true});fs.writeFileSync("child.pid",String(c.pid));setInterval(()=>{},1000)'
  writeFileSync(join(directory, 'spawn.cjs'), program)
  const pending = tools.execute('tree', 'pwsh', { description: 'Check owned process tree cancellation', command: `& '${process.execPath.replaceAll("'", "''")}' './spawn.cjs'` })
  await vi.waitFor(() => expect(existsSync(join(directory, 'child.pid'))).toBe(true), { timeout: 15000 })
  const pid = Number(readFileSync(join(directory, 'child.pid'), 'utf8'))
  clean.push(() => { try { process.kill(pid) } catch { /* Already reaped. */ } })
  abort.abort(); await pending
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 })
}, 25000)
it.each([['DSH', registry], ['API local', localRegistry]] as const)('%s allows full-access file and command tools outside the project only when explicitly selected', async (_name, create) => {
  const { directory, root } = workspace(), scope = { ...session(directory), permission_mode: 'full' as const }, tools = await create(scope)
  expect((await tools.execute('full-write', 'write', { file_path: '../outside/full.txt', content: 'explicit full access' })).isError).not.toBe(true)
  expect(readFileSync(join(root, 'outside', 'full.txt'), 'utf8')).toBe('explicit full access')
  if (_name === 'API local') expect(await tools.execute('full-read', 'read', { file_path: '../outside/full.txt' })).toMatchObject({ value: { text: 'explicit full access' } })
  const result = await tools.execute('full-command', 'pwsh', { description: 'Check explicit full access', command: "Set-Content -LiteralPath '../outside/command.txt' -Value checked" })
  expect((result as any).value?.sandbox?.mode).toBe('danger-full-access')
  expect(readFileSync(join(root, 'outside', 'command.txt'), 'utf8')).toContain('checked')
})

it.each([['DSH', registry], ['API local', localRegistry]] as const)('%s waits for per-call approval and does not carry the grant into the next operation', async (_name, create) => {
  const { directory, root } = workspace()
  const request = vi.fn().mockResolvedValueOnce({ decision: 'accept' }).mockResolvedValue({ decision: 'decline' })
  const tools = await create({ ...session(directory), permission_mode: 'ask', request })
  expect((await tools.execute('approved-outside', 'write', { file_path: '../outside/once.txt', content: 'once' })).isError).not.toBe(true)
  expect(readFileSync(join(root, 'outside', 'once.txt'), 'utf8')).toBe('once')
  expect((await tools.execute('denied-outside', 'write', { file_path: '../outside/twice.txt', content: 'denied' })).isError).toBe(true)
  expect(existsSync(join(root, 'outside', 'twice.txt'))).toBe(false)
  expect(request).toHaveBeenCalledTimes(2)
})
it('retains single-call API read grants, binding both the file and the configured sensitive value check', async () => {
  const { directory, root } = workspace()
  const request = vi.fn().mockResolvedValueOnce({ decision: 'accept' }).mockResolvedValueOnce({ decision: 'decline' }).mockResolvedValue({ decision: 'accept' })
  const tools = await AgentsTools.create({ ...session(directory), permission_mode: 'ask', request }, new AbortController().signal, undefined, ['DENIED-MARKER'])
  clean.push(() => tools.close())
  const file_path = '../outside/once.txt'
  writeFileSync(join(root, 'outside/once.txt'), 'read once')
  expect(await tools.execute('approved', 'read', { file_path })).toMatchObject({ value: { text: 'read once' } })
  expect((await tools.execute('denied', 'read', { file_path })).isError).toBe(true)
  writeFileSync(join(root, 'outside/once.txt'), 'DENIED-MARKER')
  const restricted = await tools.execute('restricted', 'read', { file_path })
  expect(restricted.isError).toBe(true)
  expect(JSON.stringify(restricted)).not.toContain('DENIED-MARKER')
  expect(request).toHaveBeenCalledTimes(3)
})

it.each([['DSH', registry], ['API local', localRegistry]] as const)('%s routes automatic command review through the current permission request', async (_name, create) => {
  const { directory } = workspace(), request = vi.fn().mockResolvedValue({ decision: 'decline' })
  const tools = await create({ ...session(directory), permission_mode: 'auto', request })
  const result = await tools.execute('review-command', 'pwsh', { description: 'Test denied review', command: 'Set-Content denied.txt no' })
  expect(result.isError).toBe(true); expect(existsSync(join(directory, 'denied.txt'))).toBe(false)
  expect(request).toHaveBeenCalledWith('item/commandExecution/requestApproval', expect.objectContaining({
    harnessTool: true, escalation: false, tool: 'pwsh', kind: 'execute', cwd: directory,
    arguments: { description: 'Test denied review', command: 'Set-Content denied.txt no' },
  }))
})

for (const [name, create] of [['DSH', registry], ['API', localRegistry]] as const) {
  it.runIf(process.platform === 'win32').each(['ask', 'auto', 'full'] as const)(
    name + ' applies %s to ordinary commands and writes within a leased workspace', async mode => {
      const directory = createFixtureWorktree(workspace().root)
      const request = vi.fn().mockResolvedValue({ decision: mode === 'ask' ? 'decline' : 'accept' })
      const tools = await create({ ...session(directory), permission_mode: mode, file_permission_mode: mode, request,
        resourceBoundary: 'workspace', resource: async () => {}, resourcePaths: ['.'], isolated_workspace: true })
      const file = await tools.execute('change', 'write', { file_path: 'write.txt', content: 'written' })
      const command = await tools.execute('command', 'pwsh', { description: 'Write a project file', command: 'Set-Content shell.txt yes' })
      expect(request.mock.calls.map(call => call[0])).toEqual(mode === 'full' ? [] :
        ['item/fileChange/requestApproval', 'item/commandExecution/requestApproval'])
      for (const result of [file, command]) expect(!!result.isError, JSON.stringify(result)).toBe(mode === 'ask')
      for (const path of ['write.txt', 'shell.txt']) expect(existsSync(join(directory, path))).toBe(mode !== 'ask')
    })

  it.each(['ask', 'auto', 'full'] as const)(name + ' keeps network capability separate from %s file approvals', async mode => {
    const { directory } = workspace(), request = vi.fn()
    for (const network of [true, false]) {
      const tools = await create({ ...session(directory, false, network), permission_mode: mode, request })
      const fetch = vi.spyOn((tools.ctx as any).web, 'fetch').mockResolvedValue({ url: 'https://example.com', statusCode: 200,
        body: { kind: 'html', content: '<h1>Public fixture</h1>' }, truncated: false })
      const result = await tools.execute('web', 'web_fetch', { url: 'https://example.com' })
      expect(fetch).toHaveBeenCalledTimes(network ? 1 : 0)
      expect(!!result.isError).toBe(!network)
      expect(request).not.toHaveBeenCalled()
    }
  })

  it.runIf(process.platform === 'win32').each(['ask', 'auto', 'full'] as const)(name + ' pins a single project or external file under %s without granting its siblings', async mode => {
    const { root, directory } = workspace(), project_id = 'project', owner = 'owner'
    const store = new Store(join(root, 'reads.sqlite'))
    clean.push(() => store.close())
    store.cluster.projects.add({ id: project_id, owner, name, working_directory: directory, created_at: '' })
    const abort = new AbortController(), request = vi.fn(), review = vi.fn().mockResolvedValue('approve')
    const context: NativeSession = { ...session(directory, true), permission_mode: mode === 'full' ? 'ask' : mode,
      file_permission_mode: mode, no_subagents: true, assertWork: () => abort.signal.throwIfAborted(),
      resourceBoundary: 'workspace', resource: async () => {}, resourcePaths: [], request }
    const settings = config('')
    settings.agent.runtime = name === 'DSH' ? 'dsh' : 'provider_api'
    bindProjectCompatibility(store, { project_id, owner }, context, settings, abort.signal, ['WITHHELD-FIXTURE'])
    context.review_read = review
    const tools = name === 'DSH' ? await create(context, abort.signal)
      : await AgentsTools.create(context, abort.signal, undefined, ['WITHHELD-FIXTURE'])
    if (name === 'API') clean.push(() => tools.close())
    const outside = join(root, 'outside', 'one.txt')
    mkdirSync(join(directory, 'build'))
    writeFileSync(join(directory, 'build', 'manifest.json'), '{"build":"project-input"}')
    writeFileSync(join(directory, '.env'), 'ordinary-fixture')
    writeFileSync(join(directory, 'settings.txt'), 'password=sample-value')
    writeFileSync(join(directory, 'blocked.txt'), 'WITHHELD-FIXTURE')
    writeFileSync(outside, 'external-input')
    for (const [file_path, marker] of [['build/manifest.json', 'project-input'], ['.env', 'ordinary-fixture'], ['settings.txt', 'sample-value']] as const) {
      const result = await tools.execute(file_path, 'read', { file_path })
      expect(result.isError, JSON.stringify(result)).toBeFalsy()
      expect(JSON.stringify(result)).toContain(marker)
    }
    expect(review).toHaveBeenCalledTimes(mode === 'ask' ? 3 : 0)
    if (mode === 'ask') expect(review.mock.calls[2]![0]).toMatchObject({ path: 'settings.txt', reason: 'sensitive_literal' })
    if (mode !== 'ask') {
      const names = await tools.execute('generated', 'glob', { pattern: '**/manifest.json' })
      expect(JSON.stringify(names)).toContain('manifest.json')
      const matches = await tools.execute('hidden', 'grep', { pattern: 'ordinary-fixture', include: '.env' })
      expect(JSON.stringify(matches)).toContain('ordinary-fixture')
      expect(review).not.toHaveBeenCalled()
    }
    const blocked = await tools.execute('blocked', 'read', { file_path: 'blocked.txt' })
    expect(blocked.isError).toBeTruthy()
    expect(JSON.stringify(blocked)).not.toContain('WITHHELD-FIXTURE')
    review.mockClear()
    if (name === 'API') {
      const large = join(root, 'outside', 'large.txt')
      writeFileSync(large, '')
      truncateSync(large, 24 * 1024 * 1024 + 1)
      const oversized = await tools.execute('large', 'read', { file_path: large })
      expect(oversized.isError).toBeTruthy()
      expect(JSON.stringify(oversized)).toContain('24 MiB')
      expect(review).not.toHaveBeenCalled()
    }
    const result = await tools.execute('external', 'read', { file_path: outside })
    expect(result.isError, JSON.stringify(result)).toBeFalsy()
    expect(JSON.stringify(result)).toContain('external-input')
    expect(review).toHaveBeenCalledTimes(mode === 'full' ? 0 : 1)
    if (mode !== 'full') {
      expect(review.mock.calls[0]![0]).toMatchObject({ path: outside, reason: 'external' })
      review.mockResolvedValue('reject')
      const sibling = join(root, 'outside', 'two.txt')
      writeFileSync(sibling, 'sibling-input')
      const denied = await tools.execute('second', 'read', { file_path: '../outside/two.txt' })
      expect(denied.isError).toBeTruthy()
      expect(JSON.stringify(denied)).not.toContain('sibling-input')
      expect(review).toHaveBeenCalledTimes(2)
      expect(review.mock.calls[1]![0]).toMatchObject({ path: sibling, reason: 'external' })
    }
    if (name === 'API') {
      review.mockClear().mockResolvedValueOnce('approve')
      const search = await tools.execute('external-search', 'search_file', { file_path: outside, query: 'input' })
      expect(search).toMatchObject({ isError: false, value: { matches: [{ byte_offset: 9 }] } })
      expect(review).toHaveBeenCalledTimes(mode === 'full' ? 0 : 1)
      if (mode !== 'full') {
        expect(review.mock.calls[0]![0]).toMatchObject({ path: outside, reason: 'external' })
        const denied = await tools.execute('external-denied', 'search_file', { file_path: outside, query: 'input' })
        expect(denied.isError).toBeTruthy()
        expect(review).toHaveBeenCalledTimes(2)
      }
    }
    expect(request).not.toHaveBeenCalled()
    writeFileSync(outside, 'released')
  })

  it.runIf(process.platform === 'win32')(name + ' rechecks a formal assignment after one read card without a second approval channel', async () => {
    const { root, directory } = workspace(), project_id = 'project', owner = 'owner'
    const store = new Store(join(root, 'formal.sqlite')), abort = new AbortController()
    clean.push(() => store.close(), () => abort.abort())
    store.cluster.projects.add({ id: project_id, owner, name, working_directory: directory, created_at: '' })
    const request = vi.fn(), authorize = vi.fn(() => { if (revoked) throw new Error('assignment withdrawn') })
    let revoked = false
    const context: NativeSession = { ...session(directory, true), permission_mode: 'auto', file_permission_mode: 'auto',
      formal_worker: true, assertWork: authorize, resourceBoundary: 'workspace', resource: async () => {}, resourcePaths: [], request }
    const settings = config('')
    settings.agent.runtime = name === 'DSH' ? 'dsh' : 'provider_api'
    bindProjectCompatibility(store, { project_id, owner }, context, settings, abort.signal, [], authorize)
    const review = vi.fn<NonNullable<NativeSession['review_read']>>(async () => { revoked = true; return 'approve' })
    context.review_read = review
    const tools = await create(context, abort.signal)
    const outside = join(root, 'outside', 'assignment.txt')
    writeFileSync(outside, 'stale-assignment')
    const result = await tools.execute('expired', 'read', { file_path: outside })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain('stale-assignment')
    expect(review).toHaveBeenCalledTimes(1)
    expect(request).not.toHaveBeenCalled()
    writeFileSync(outside, 'released')
  })
}

it.runIf(process.platform === 'win32').each(['chat', 'work', 'unbound'] as const)(
  'describes the one-file API compatibility exception only with an active read grant (%s)', async scene => {
    const { root, directory } = workspace(), project_id = 'fixture', owner = 'owner', signal = new AbortController().signal
    const store = new Store(join(root, 'text-model.sqlite'))
    clean.push(() => store.close(), () => { vi.unstubAllEnvs() })
    store.cluster.projects.add({ id: project_id, owner, working_directory: directory, name: 'fixture', created_at: '' })
    vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', '["provider_api:selected"]')
    vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '1')
    const settings = config('http://127.0.0.1:43123')
    if (scene === 'work') settings.ticket_id = 'work'
    else settings.prompt_purpose = 'chat'
    const read = vi.fn().mockResolvedValue('approve'), request = vi.fn(), path = join(root, 'outside', 'source.txt')
    writeFileSync(path, 'approved outside text')
    const scope: NativeSession = { ...session(directory, true), permission_mode: 'auto', formal_worker: scene === 'work' || undefined,
      no_subagents: true, assertWork: () => signal.throwIfAborted(), review_read: scene === 'unbound' ? undefined : read, request }
    bindProjectCompatibility(store, { project_id, owner }, scope, settings, signal, [], scope.assertWork)
    const transport = new MockAgent()
    transport.disableNetConnect()
    const dispatch = vi.spyOn(network, 'networkDispatcher').mockReturnValue(transport as unknown as ReturnType<typeof network.networkDispatcher>)
    clean.push(() => { dispatch.mockRestore() })
    const requests: string[] = []
    transport.get(settings.runtime.path).intercept({ path: '/chat/completions', method: 'POST' }).reply(200, options => {
      requests.push(String(options.body))
      const response = requests.length === 1 ? { action: 'project_read', path, start_line: 1, lines: 1 } : { reply: 'checked' }
      return { id: 'fixture', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ response }) } }] }
    }).times(2)
    await new ProviderReasoner({ apiKey: () => 'fixture' }).run('executor', '{}', z.toJSONSchema(z.object({ reply: z.string() }).strict()),
      signal, settings, scope)
    expect(requests).toHaveLength(2)
    const body = JSON.parse(requests[0]!)
    expect(body.messages[0].content.includes('仅 project_read 可按本轮权限单独读取指定的项目外本机绝对路径文本文件')).toBe(scene !== 'unbound')
    expect(body.tools).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(scene === 'unbound' ? 0 : 1)
    expect(requests[1]!.includes('approved outside text')).toBe(scene !== 'unbound')
    expect(request).not.toHaveBeenCalled()
  })

it.runIf(process.platform === 'win32').each(['dsh', 'provider_api', 'claude_cli'] as const)(
  '%s waits for the live chat owner before granting an automatic external read', async runtime => {
    const { root, directory } = workspace(), id = 'chat', message = 'turn', project_id = 'project', owner = 'owner'
    const store = new Store(join(root, 'bound-chat.sqlite')), chat = new ChatTools(store), abort = new AbortController()
    clean.push(() => store.close(), () => chat.release(message), () => abort.abort())
    store.cluster.projects.add({ id: project_id, owner, name: 'fixture', working_directory: directory, created_at: '' })
    store.set('master-chat:' + id, { owner, project_id })
    store.set('master-chat-message:' + id + ':' + message, { state: 'running', permission_mode: 'auto' })
    const context = await chat.session(id, message, owner, project_id, 'auto', abort.signal, { runtime })
    const settings = config('')
    settings.agent.runtime = runtime
    bindProjectCompatibility(store, { project_id, owner }, context, settings, abort.signal, [])
    const claude = runtime === 'claude_cli' ? claudePlanningRead(context, abort.signal)! : undefined
    if (claude) clean.push(() => claude.close())
    const tools = claude ? undefined : await (runtime === 'dsh' ? registry : localRegistry)(context, abort.signal)
    async function read(call: string, file_path: string) {
      if (tools) {
        const result = await tools.execute(call, 'read', { file_path })
        return !result.isError && JSON.stringify(result).includes('sample-value')
      }
      const input = { file_path }
      claude!.observe({ type: 'assistant', session_id: id, message: { content: [{ type: 'tool_use', id: call, name: 'Read', input }] } }, id)
      const reply = await claude!.decide('permit-' + call, { tool_use_id: call, tool_name: 'Read', input })
      const allowed = reply.behavior === 'allow'
      claude!.observe({ type: 'user', session_id: id, message: { content: [{ type: 'tool_result', tool_use_id: call, is_error: !allowed }] } }, id)
      return allowed
    }
    const inside = join(directory, '.env'), outside = join(root, 'outside', 'file.txt')
    for (const file of [inside, outside]) writeFileSync(file, 'password=sample-value')
    expect(await read('inside', inside)).toBe(true)
    expect(chat.state(id).requests).toHaveLength(0)
    for (const decision of ['approve', 'reject'] as const) {
      const done = vi.fn()
      const value = read(decision, outside).then(result => { done(); return result })
      const pending = () => chat.state(id).requests.filter(row => row.state === 'pending')
      await vi.waitFor(() => expect(pending()).toHaveLength(1))
      expect(done).not.toHaveBeenCalled()
      expect(() => writeFileSync(outside, 'cannot replace')).toThrow()
      const [card] = pending()
      expect(card).toMatchObject({ message_id: message, method: READ_APPROVAL_METHOD, params: { path: outside, kind: 'read' } })
      expect(JSON.stringify(card)).not.toContain('sample-value')
      chat.answer(id, card!.id, { decision }, owner)
      expect(await value).toBe(decision === 'approve')
    }
    expect(chat.state(id).requests.map(row => row.state)).toEqual(['approved', 'rejected'])
    writeFileSync(outside, 'released')
  })

it.each([['DSH', registry], ['API local', localRegistry]] as const)('%s searches the session project and excludes nested credentials and junction escapes', async (_name, create) => {
  const { directory, root } = workspace(), tools = await create(session(directory, true, false))
  mkdirSync(join(directory, 'src')); mkdirSync(join(directory, 'src', '.agents'))
  writeFileSync(join(directory, 'src', 'sample.ts'), 'visible-marker\nsecond-line')
  writeFileSync(join(directory, 'src', '.ENV.local'), 'secret-marker')
  writeFileSync(join(directory, 'src', '.agents', 'config.ts'), 'secret-marker')
  writeFileSync(join(root, 'outside', 'secret.ts'), 'secret-marker')
  symlinkSync(join(root, 'outside'), join(directory, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  const found = await tools.execute('find', 'glob', { pattern: '**/*' })
  expect(found.isError).not.toBe(true); expect(JSON.stringify(found)).toContain('sample.ts')
  expect(JSON.stringify(found)).not.toMatch(/\.ENV|config\.ts|secret\.ts/)
  const matched = await tools.execute('match', 'grep', { pattern: 'visible-marker', path: join(directory, 'src'), include: '*.ts' })
  expect(matched.isError).not.toBe(true); expect(JSON.stringify(matched)).toContain('visible-marker')
  const hidden = await tools.execute('hidden', 'grep', { pattern: 'secret-marker', include: '**/*' })
  expect(hidden.isError).not.toBe(true); expect(JSON.stringify(hidden)).not.toContain('secret-marker')
  for (const path of ['../outside', 'linked', 'src/.ENV.local']) expect((await tools.execute(path, 'grep', { path, pattern: '.' })).isError).toBe(true)
  expect(() => scopedPath(directory, '../outside/secret.ts')).toThrow()
  expect((await tools.execute('regex', 'grep', { pattern: '[' })).isError).toBe(true)
})

it.each([['DSH', registry, 'ask_user_question'], ['API local', localRegistry, 'request_user_input']] as const)('%s bridges questions without granting file permissions', async (_name, create, tool) => {
  const { directory } = workspace(), request = vi.fn().mockResolvedValue({ answers: { color: ['Blue'], note: ['custom text'] } })
  const tools = await create({ ...session(directory, true, false), request, no_subagents: true })
  const names = tools.schemas().map(tool => tool.name)
  expect(names).toContain(tool); expect(names).not.toContain(tool === 'ask_user_question' ? 'request_user_input' : 'ask_user_question')
  expect(names).not.toContain('web_search'); expect(names).not.toContain('spawn_agent')
  const result = await tools.execute('question', tool, { questions: [{ id: 'color', question: 'Choose a color', options: [{ label: 'Blue' }] }, { id: 'note', question: 'Any notes?' }] })
  expect(result.isError).not.toBe(true); expect(JSON.stringify(result)).toContain('Blue'); expect(JSON.stringify(result)).toContain('custom text')
  expect(request).toHaveBeenCalledWith('item/tool/requestUserInput', expect.objectContaining({ questions: expect.any(Array) }))
  expect((await tools.execute('no-write', 'write', { file_path: 'denied.txt', content: 'no' })).isError).toBe(true)
  expect(existsSync(join(directory, 'denied.txt'))).toBe(false)
})

it.each([['DSH', registry, 'ask_user_question'], ['API local', localRegistry, 'request_user_input']] as const)('%s returns nested worker answers for multi-select and free text', async (_name, create, tool) => {
  const { directory } = workspace()
  const request = vi.fn(async () => ({ answers: { color: { answers: ['Blue', 'Green'] }, note: { answers: ['custom text'] } } }))
  const tools = await create({ ...session(directory, true, false), request, formal_worker: true })
  const result = await tools.execute('question', tool, { questions: [
    { id: 'color', question: 'Which colors?', multi_select: true, options: [{ label: 'Blue' }, { label: 'Green' }] },
    { id: 'note', question: 'Any notes?' },
  ] })
  expect(result.isError).not.toBe(true)
  for (const value of ['Blue', 'Green', 'custom text']) expect(JSON.stringify(result)).toContain(value)
  expect(request).toHaveBeenCalledExactlyOnceWith('item/tool/requestUserInput', { questions: [
    expect.objectContaining({ id: 'color', multi_select: true }), expect.objectContaining({ id: 'note' }),
  ] })
})

it.each([['DSH', registry, 'ask_user_question'], ['API local', localRegistry, 'request_user_input']] as const)('%s releases a pending question on worker cancellation', async (_name, create, tool) => {
  const { directory } = workspace(), cancel = new AbortController()
  const request = vi.fn(() => new Promise<never>(() => {}))
  const tools = await create({ ...session(directory, true, false), request, formal_worker: true }, cancel.signal)
  const pending = tools.execute('question', tool, { questions: [{ id: 'note', question: 'Any notes?' }] })
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
  cancel.abort()
  expect((await pending).isError).toBe(true)
})

it.each([['DSH', registry], ['API local', localRegistry]] as const)('%s enforces web permission before fetch and rejects private URLs', async (_name, create) => {
  const { directory } = workspace(), offline = await create(session(directory, false, false))
  const fetch = vi.spyOn((offline.ctx as any).web, 'fetch')
  expect((await offline.execute('offline', 'web_fetch', { url: 'https://example.com' })).isError).toBe(true)
  expect(fetch).not.toHaveBeenCalled()
  const online = await create(session(directory))
  expect((await online.execute('private', 'web_fetch', { url: 'http://127.0.0.1:4178/' })).isError).toBe(true)
  const fixture = vi.spyOn((online.ctx as any).web, 'fetch').mockResolvedValue({ url: 'https://example.com', statusCode: 200,
    body: { kind: 'html', content: '<h1>Public fixture</h1><script>hidden-script</script>' }, truncated: false })
  const result = await online.execute('public', 'web_fetch', { url: 'https://example.com' })
  expect(result.isError).not.toBe(true); expect(JSON.stringify(result)).toContain('Public fixture')
  expect(JSON.stringify(result)).toMatch(/untrusted/i); expect(fixture).toHaveBeenCalledOnce()
})

it('uses local read windows and refuses ambiguous edits, traversal and offline commands', async () => {
  const { directory, root } = workspace(), tools = await localRegistry(session(directory, false, false))
  writeFileSync(join(directory, 'sample.txt'), 'alpha\nbeta\nalpha')
  expect((await tools.execute('read-window', 'read', { file_path: 'sample.txt', offset: 2, limit: 1 })).value).toMatchObject({ text: 'beta\n', offset: 2, next_byte_offset: 11 })
  expect((await tools.execute('ambiguous', 'edit', { file_path: 'sample.txt', old_string: 'alpha', new_string: 'changed' })).isError).toBe(true)
  expect(readFileSync(join(directory, 'sample.txt'), 'utf8')).toBe('alpha\nbeta\nalpha')
  expect((await tools.execute('outside', 'write', { file_path: '../outside/no.txt', content: 'no' })).isError).toBe(true)
  expect(existsSync(join(root, 'outside', 'no.txt'))).toBe(false)
  expect((await tools.execute('offline', 'pwsh', { description: 'offline', command: 'Set-Content no.txt denied' })).isError).toBe(true)
  expect(existsSync(join(directory, 'no.txt'))).toBe(false)
  expect((await tools.execute('edit-all', 'edit', { file_path: 'sample.txt', old_string: 'alpha', new_string: 'changed', replace_all: true })).isError).not.toBe(true)
  expect(readFileSync(join(directory, 'sample.txt'), 'utf8')).toBe('changed\nbeta\nchanged')
})

it('runs API local commands in the real write sandbox and terminates an in-flight process on cancellation', async () => {
  const { directory, root } = workspace(), abort = new AbortController(), tools = await localRegistry(session(directory), abort.signal)
  const denied = await tools.execute('sandbox', 'pwsh', { description: 'Probe sandbox', command: "$ErrorActionPreference='Stop'; Set-Content '../outside/denied.txt' no" })
  expect((denied.value as any).sandbox.mode).toBe('workspace-write')
  expect((denied.value as any).exitCode).not.toBe(0); expect(existsSync(join(root, 'outside', 'denied.txt'))).toBe(false)
  const pending = tools.execute('cancel', 'pwsh', { description: 'Cancel delayed write', command: 'Set-Content started.txt yes; Start-Sleep -Seconds 30; Set-Content late.txt no' })
  await vi.waitFor(() => expect(existsSync(join(directory, 'started.txt'))).toBe(true), { timeout: 15000 })
  abort.abort(); await pending
  expect(existsSync(join(directory, 'late.txt'))).toBe(false)
}, 25000)

it.each([...ROLES, '材料工程师'].flatMap(role => (['provider_api', 'local_api', 'local_api_00000000-0000-4000-8000-000000000001'] as const).map(runtime => ({ role, runtime }))))('lets $runtime act as $role with local tools and the selected model', async ({ role, runtime }) => {
  const { directory } = workspace(), scope = session(directory), configuration = config('')
  configuration.agent.role = role; configuration.agent.description = 'role-specific instructions'; configuration.agent.runtime = runtime
  let round = 0
  configuration.runtime.path = await endpoint(body => {
    expect(body.model).toBe('selected'); expect(body.messages[0].content).toContain(role)
    expect(body.messages[0].content.includes('role-specific instructions')).toBe(role === 'orchestrator')
    expect(body.tools.map((tool: any) => tool.function.name)).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'glob', 'grep', 'web_fetch', 'request_user_input']))
    expect(body.tools.map((tool: any) => tool.function.name)).not.toContain('ask_user_question')
    return round++ ? completion(1) : completion(0, ['write', { file_path: 'role.txt', content: role }])
  })
  await expect(new ProviderReasoner({ apiKey: () => 'key' }).run(role, 'complete role work', {}, new AbortController().signal, configuration, scope))
    .resolves.toMatchObject({ output: { state: 'ready' } })
  expect(readFileSync(join(directory, 'role.txt'), 'utf8')).toBe(role)
})

it('resumes only the authorized API worker history for questions, without tool calls, hidden reasoning or secrets', async () => {
  const store = new Store(':memory:')
  clean.push(() => store.close())
  const { directory } = workspace(), requests: any[] = []
  const url = await endpoint(body => {
    requests.push(body)
    const response = completion(requests.length)
    response.choices[0]!.message.content = requests.length === 1
      ? '<think>hidden-details</think>{"answer":"public reply"}' : '{"answer":"original reply retained"}'
    return response
  })
  const adapter = persistentReasoner(store, 'group:worker:test-api:code', new ProviderReasoner({ apiKey: () => 'fixture-secret' }))
  const configuration = { ...config(url), task_id: 'group', ticket_id: 'ticket' }
  const run = (assignment_id: string, thread?: string) => adapter.run('executor', JSON.stringify({
    worker_authorization: { valid: true, assignment_id, task_id: 'group', ticket_id: 'ticket', grant_id: 'grant',
      plan_hash: 'plan', envelope_hash: 'envelope' }, question: thread ? 'Where?' : 'fixture-secret',
  }), z.toJSONSchema(z.object({ answer: z.string() })), new AbortController().signal, configuration,
    { ...session(directory), resumed_thread: thread, peer_answer: thread ? true : undefined })
  const first = await run('source')
  await expect(run('other', first.thread_id)).rejects.toBeInstanceOf(NativeSessionUnavailable)
  await expect(run('source', 'wrong-thread')).rejects.toBeInstanceOf(NativeSessionMismatch)
  const answer = await run('source', first.thread_id)
  expect(answer.thread_id).toBe(first.thread_id)
  expect(answer.turn_id).not.toBe(first.turn_id)
  expect(requests).toHaveLength(2)
  expect(JSON.stringify(requests[1].messages)).toContain('public reply')
  expect(JSON.stringify(requests[1].messages)).not.toMatch(/private-reasoning|hidden-details|fixture-secret/)
})
