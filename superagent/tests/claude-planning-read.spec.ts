import { afterEach, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { buffer } from 'node:stream/consumers'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { claudePlanningRead } from '../src/executor/adapters/claude-planning-read.ts'
import { routeInvestigation } from '../src/cluster/investigation-routing.ts'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import * as network from '../src/cluster/network.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const fn of cleanup.splice(0)) await fn() })
function fixture(commands = false, purpose: ReasoningConfiguration['prompt_purpose'] = 'plan', extra: Partial<NativeSession> = {}) {
  const root = mkdtempSync(resolve('.cache/claude-investigation-')), directory = join(root, 'project'), home = join(root, 'home')
  const path = join(directory, 'src', 'example.ts')
  const controller = new AbortController(), signal = controller.signal
  cleanup.push(async () => { controller.abort(); await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 }) })
  mkdirSync(join(directory, 'src'), { recursive: true })
  mkdirSync(home)
  writeFileSync(path, 'line1\nCLAUDE_EVIDENCE_28')
  writeFileSync(join(directory, 'blocked.md'), 'synthetic-private-marker')
  writeFileSync(join(root, 'outside.md'), 'synthetic-outside-marker')
  const config: ReasoningConfiguration = { runtime: { path: '', model: 'claude-sonnet-4-6', api_key_env: '', version: 0 },
    mode: 'plan', prompt_purpose: purpose,
    agent: { id: 'orchestrator', version: 1, name: 'master', description: '', role: 'orchestrator', runtime: 'claude_cli',
      model: 'claude-sonnet-4-6', enabled: true, agent_md: '', skills: [], prompts: [] } }
  const probe = new PlanningProbe(directory, () => signal.throwIfAborted(), signal, ['synthetic-private-marker'])
  const base: NativeSession = { readonly_commands: commands ? true : undefined, directory, read_only: true, network_access: false, permission_mode: 'ask', no_subagents: true,
    assertWork() { signal.throwIfAborted() }, purpose: 'master_readonly', event: vi.fn(), request: async () => ({ decision: 'decline' }), ...extra }
  const route = routeInvestigation(true, config, base, probe)
  return { home, root, path, directory, controller, signal, config, probe, session: route.session! }
}

it.runIf(process.platform === 'win32')('approves an unchanged Claude call once, pins through terminal and releases on cancellation', async () => {
  const { path, signal, session, directory, root, controller } = fixture()
  const policy = claudePlanningRead(session, signal)!
  const request = (id: string, name: string, input: object) => {
    policy.observe({ type: 'assistant', session_id: 'thread', message: { content: [{ type: 'tool_use', name, input, id }] } }, 'thread')
    return { tool_name: name, input, tool_use_id: id }
  }
  const read = request('r1', 'Read', { file_path: path, offset: 1, limit: 900 })
  await expect(policy.decide('id', { ...read, input: { file_path: path } })).rejects.toThrow()
  expect(await policy.decide('id', read)).toEqual({ behavior: 'allow', updatedInput: read.input })
  await expect(policy.decide('again', read)).rejects.toThrow()
  expect(() => writeFileSync(path, 'changed')).toThrow()
  expect(() => policy.observe({ type: 'result' }, 'thread')).toThrow()
  policy.observe({ type: 'user', session_id: 'thread', message: { content: [{ type: 'tool_result', tool_use_id: 'r1' }] } }, 'thread')
  writeFileSync(path, 'approved')
  for (const [name, input] of [
    ['Read', { file_path: join(root, 'outside.md') }], ['Read', { file_path: path, pages: '2' }],
    ['Grep', { path: directory, pattern: 'private' }], ['Grep', { path: join(directory, 'blocked.md'), pattern: 'private' }],
    ['Glob', { path: directory, pattern: '**/*' }], ['Glob', { path: directory, pattern: '../outside.md' }],
  ] as const) {
    const id = crypto.randomUUID()
    expect(await policy.decide(id, request(id, name, input))).toMatchObject({ behavior: 'deny' })
  }
  expect(await policy.decide('next', request('again', 'Read', read.input))).toMatchObject({ behavior: 'allow' })
  controller.abort()
  writeFileSync(path, 'released')
  policy.close()
})

it.runIf(process.platform === 'win32').each(['approve', 'reject', 'full'] as const)(
  'pins independent external Claude reads while awaiting a single %s decision', async choice => {
    const answer = Promise.withResolvers<'approve' | 'reject'>()
    const owner = vi.fn(() => answer.promise)
    const { root, signal, session, directory } = fixture(false, 'plan', {
      file_permission_mode: choice === 'full' ? 'full' : 'auto', review_read: owner })
    const policy = claudePlanningRead(session, signal)!
    const read = (id: string, file_path: string) => {
      const input = { file_path, offset: 2, limit: 3 }
      policy.observe({ type: 'assistant', session_id: 't', message: { content: [{ type: 'tool_use', name: 'Read', input, id }] } }, 't')
      return policy.decide(id, { tool_name: 'Read', tool_use_id: id, input })
    }
    const done = (id: string, is_error = false) => policy.observe({ type: 'user', session_id: 't',
      message: { content: [{ type: 'tool_result', tool_use_id: id, is_error }] } }, 't')
    const inside = join(directory, 'build', 'manifest.json'), outside = join(root, 'outside.md')
    mkdirSync(join(directory, 'build'))
    writeFileSync(inside, '{}')
    try {
      await expect(read('inside', inside)).resolves.toMatchObject({ behavior: 'allow' })
      done('inside')
      expect(owner).not.toHaveBeenCalled()
      const pending = read('outside', outside)
      if (choice !== 'full') {
        await vi.waitFor(() => expect(owner).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          path: outside, first: 2, last: 4, reason: 'external' }), expect.any(AbortSignal)))
        expect(() => writeFileSync(outside, 'changed')).toThrow()
        expect(() => done('outside')).toThrow()
        answer.resolve(choice)
      }
      await expect(pending).resolves.toMatchObject({ behavior: choice === 'reject' ? 'deny' : 'allow' })
      if (choice === 'full') expect(owner).not.toHaveBeenCalled()
      if (choice !== 'reject') expect(() => writeFileSync(outside, 'changed')).toThrow()
      done('outside', choice === 'reject')
      writeFileSync(outside, 'released')
    } finally { policy.close() }
  })

it.runIf(process.platform === 'win32')('routes an ordinary read through the Claude file guard and keeps the original read-only tool list', async () => {
  const owner = vi.fn(async () => 'approve' as const)
  const { root, signal, session, config } = fixture(false, 'plan', { file_permission_mode: 'auto', review_read: owner })
  const outside = join(root, 'outside.md')
  const ordinary: NativeSession = { ...session, permission_mode: 'auto', resourceBoundary: 'workspace', resourcePaths: [],
    purpose: undefined, investigation_tools: undefined, claude_read: { ...session.investigation_tools!.claude!, tools: ['Read'] } }
  const peer = `
    const send = event => console.log(JSON.stringify({session_id:'fixture', ...event}))
    const tools = process.argv[process.argv.indexOf('--tools')+1].split(',')
    const settings = JSON.parse(require('node:fs').readFileSync(process.argv[process.argv.indexOf('--settings')+1]))
    if (tools.includes('Write') || tools.includes('Bash') || tools.includes('WebSearch') ||
        !settings.permissions.ask.includes('Read') || process.argv[process.argv.indexOf('--permission-prompt-tool')+1] !== 'stdio') process.exit(17)
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const item = JSON.parse(line), input = {file_path:${JSON.stringify(outside)}}
      if (item.type === 'user') {
        send({type:'system',subtype:'init',permissionMode:process.argv[process.argv.indexOf('--permission-mode')+1],mcp_servers:[],tools})
        send({type:'assistant', message:{content:[{type:'tool_use',id:'read',name:'Read',input}]}})
        send({type:'control_request',request_id:'control',request:{subtype:'can_use_tool',tool_name:'Read',tool_use_id:'read',input}})
      } else {
        const r=item.response.response
        if (r.behavior!=='allow' || r.updatedInput.file_path!==input.file_path) process.exit(19)
        send({type:'user',message:{content:[{type:'tool_result',tool_use_id:'read',content:'synthetic-outside-marker'}]}})
        send({type:'result',subtype:'success',uuid:'result',structured_output:{ok:true}})
      }
    })`
  const cli = new NativeCli('claude_cli', { binary: process.execPath, prefix: ['-e', peer, '--'], timeout_ms: 5000 })
  await expect(cli.run('orchestrator', 'inspect', {}, signal, { ...config, prompt_purpose: 'chat' }, ordinary))
    .resolves.toMatchObject({ output: { ok: true } })
  expect(owner).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: outside, reason: 'external' }), expect.any(AbortSignal))
  const events = JSON.stringify(vi.mocked(ordinary.event).mock.calls)
  expect(events).not.toContain('synthetic-outside-marker')
  expect(events).not.toContain('outside.md')
  writeFileSync(outside, 'released')
}, 12000)

it.runIf(process.platform === 'win32')('checks only direct Claude Read against verified dynamic headers', async () => {
  const { signal, session, directory } = fixture(true)
  const path = join(directory, 'src', 'client.py')
  const source = 'import os\ntoken = os.getenv("MODEL_TOKEN", "")\nheaders = {"Authorization": "Bearer " + token}'
  writeFileSync(path, source)
  const policy = claudePlanningRead(session, signal)!
  async function decide(name: string, input: object) {
    const id = crypto.randomUUID()
    policy.observe({ type: 'assistant', session_id: 't', message: { content: [{ type: 'tool_use', name, input, id }] } }, 't')
    const response = await policy.decide(id, { tool_name: name, tool_use_id: id, input })
    policy.observe({ type: 'user', session_id: 't', message: { content: [{ type: 'tool_result',
      tool_use_id: id, is_error: response.behavior !== 'allow' }] } }, 't')
    return response.behavior
  }
  try {
    expect(await decide('Read', { file_path: path })).toBe('allow')
    expect(await decide('Grep', { path, pattern: 'MODEL_TOKEN' })).toBe('deny')
    expect(await decide('Glob', { path: directory, pattern: 'src/client.py' })).toBe('deny')
    expect(await decide('Bash', { command: 'Get-Content -LiteralPath src/client.py' })).toBe('deny')
    writeFileSync(path, source + '\npassword = "plain"')
    expect(await decide('Read', { file_path: path })).toBe('deny')
  } finally { policy.close() }
})

it.runIf(process.platform === 'win32')('binds Claude commands to approval, replaces input, and denies execution controls', async () => {
  const { path, signal, session } = fixture(true)
  const policy = claudePlanningRead(session, signal)!
  expect(policy.tools).toEqual(['Read', 'Glob', 'Grep', 'Bash'])
  async function approve(input: Record<string, unknown>) {
    const id = crypto.randomUUID()
    policy.observe({ type: 'assistant', session_id: 't', message: { content: [{ type: 'tool_use', name: 'Bash', input, id }] } }, 't')
    return { id, reply: await policy.decide(id, { tool_use_id: id, tool_name: 'Bash', input }) }
  }
  const command = 'Get-Content -LiteralPath src/example.ts'
  for (const controls of [{ timeout: 60000 }, { run_in_background: true }, { dangerouslyDisableSandbox: true },
    { cwd: '..' }, { env: {} }, { stdin: 'bad' }]) expect((await approve({ command, ...controls })).reply.behavior).toBe('deny')
  const { id, reply } = await approve({ command, timeout: 5000, description: 'untrusted description' })
  expect(reply.behavior).toBe('allow')
  expect(reply.updatedInput.command).toMatch(/powershell\.exe' -NoLogo -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/)
  expect(JSON.stringify(reply)).not.toContain('untrusted description')
  expect(reply.updatedInput.timeout).toBe(5000)
  expect(() => writeFileSync(path, 'pinned')).toThrow()
  policy.observe({ type: 'user', session_id: 't', message: { content: [{ type: 'tool_result', tool_use_id: id }] } }, 't')
  writeFileSync(path, 'released')
  session.permission_mode = 'full'
  await expect(approve({ command })).rejects.toThrow()
  policy.close()
})

it.runIf(process.platform === 'win32')('rejects a command-bearing plan reused by a different Claude call before startup', async () => {
  const { config, signal, session } = fixture(true)
  for (const prompt_purpose of [undefined, 'result', 'chat', 'meeting_plan'] as const)
    await expect(new NativeCli('claude_cli', { binary: 'never-invoked', timeout_ms: 1000 }).run('orchestrator', 'test', {}, signal,
      { ...config, prompt_purpose }, session)).rejects.toThrow('只读命令未获本轮授权')
})

it.runIf(process.platform === 'win32')('handles a Claude task permission notice without forwarding a rejected result', async () => {
  const { config, session, signal } = fixture(false, 'task_message')
  const peer = `
    process.stdin.once('data', () => {
      const send = event => console.log(JSON.stringify({ session_id: 'fixture', ...event }))
      send({ type: 'system', subtype: 'init', permissionMode: 'default', mcp_servers: [],
        tools: process.argv[process.argv.indexOf('--tools') + 1].split(',') })
      send({ type: 'result', uuid: 'result', subtype: 'success', permission_denials: [{ tool_name: 'Read' }],
        structured_output: { reply: 'discard', forward: { target_id: 'worker', text: 'discard' } } })
    })`
  const cli = new NativeCli('claude_cli', { binary: process.execPath, prefix: ['-e', peer, '--'], timeout_ms: 5000 })
  const schema = { type: 'object', additionalProperties: false, required: ['reply', 'forward'],
    properties: { reply: { type: 'string' }, forward: { type: 'null' } } }
  const result = await cli.run('orchestrator', 'inspect', schema, signal, config, session)
  expect(result.native_output).toBe(false)
  expect(result.output).toEqual({ reply: expect.stringContaining('Claude 原生权限策略拒绝'), forward: null })
  expect(session.event).not.toHaveBeenCalledWith('report.format_correction', expect.anything())
}, 12000)

async function readBody(chunks: AsyncIterable<Uint8Array>) {
  return new TextDecoder('utf-8', { fatal: true }).decode(await buffer(chunks))
}

it('decodes the whole Claude request across every Chinese and emoji byte split and rejects broken UTF-8', async () => {
  const raw = JSON.stringify({ system: '按指定 JSON 返回结果', content: 'line-188-中文😀' })
  const bytes = Buffer.from(raw)
  async function* stream(parts: Buffer[]) { yield* parts }
  for (let i = 1; i < bytes.length; i++)
    expect(await readBody(stream([bytes.subarray(0, i), bytes.subarray(i)]))).toBe(raw)
  // Seeded chunk lengths make failures reproducible.
  let seed = 20261230
  for (let i = 0; i < 50; i++) {
    const parts = []
    for (let offset = 0; offset < bytes.length;) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const next = offset + 1 + seed % 13
      parts.push(bytes.subarray(offset, next))
      offset = next
    }
    expect(await readBody(stream(parts))).toBe(raw)
  }
  await expect(readBody(stream([Buffer.from([0xe4, 0xb8])]))).rejects.toThrow()
})

const binary = process.env.AGENTS_CLAUDE_LOOPBACK_BINARY
if (binary) it.each(['denied', 'long', 'commands', 'blocked'] as const)('real Claude with a local Messages fixture (%s)', async scenario => {
  const commands = scenario === 'commands' || scenario === 'blocked'
  const { directory, path, home, config, probe, controller, signal, session } = fixture(commands)
  const execute = vi.spyOn(probe, 'execute')
  const lines = Array.from({ length: 1000 }, (_, i) => 'line-' + (i + 1) + '-中文😀' + 'x'.repeat(1000))
  if (scenario === 'long') writeFileSync(path, lines.join('\n'))
  if (scenario === 'commands') writeFileSync(join(directory, "例'子😀.txt"), '命中内容😀')
  const calls: [string, object][] = scenario === 'long'
    ? Array.from({ length: 50 }, (_, i) => ['Read', { file_path: path, offset: i * 20 + 1, limit: 20 }])
    : scenario === 'commands' ? [
      ['Bash', { command: 'Get-ChildItem -Name .' }], ['Bash', { command: "rg --files -g '*.ts' src" }],
      ['Bash', { command: "rg -n -F 'EVIDENCE' src" }], ['Bash', { command: 'Get-Content -LiteralPath src/example.ts' }],
      ['Bash', { command: 'Get-FileHash -LiteralPath src/example.ts' }], ['Bash', { command: 'Get-Location' }],
      ['Bash', { command: "rg -n -F '命中内容' ." }],
      ['Bash', { command: 'Get-Content -LiteralPath src/example.ts | Select-Object -Skip 1 -First 1' }],
    ] : scenario === 'blocked' ? [
      ['Bash', { command: 'cat blocked.md' }], ['Bash', { command: 'Get-Content -LiteralPath ../outside.md' }],
      ['Bash', { command: 'echo BAD > unauthorized.txt' }], ['Bash', { command: 'pwd' }],
    ] : [
    ['Read', { file_path: path }], ['Glob', { path: directory, pattern: 'src/example.ts' }],
    ['Grep', { path, pattern: 'EVIDENCE', output_mode: 'content' }], ['Read', { file_path: join(directory, 'blocked.md') }],
  ]
  let requests = 0, failure: unknown
  const server = createServer(async (req, res) => {
    try {
      if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) { res.end('{}'); return }
      const raw = await readBody(req)
      const { messages, tools, model } = JSON.parse(raw)
      expect(raw).not.toMatch(/synthetic-private-marker|synthetic-outside-marker/)
      expect(tools.map((item: any) => item.name).sort()).toEqual([...commands ? ['Bash'] : [], 'Glob', 'Grep', 'Read', 'StructuredOutput'])
      // In Messages, the native tool_result also has role=user. Count it separately from host instructions.
      const users = messages.filter((row: any) => row.role === 'user')
      const receipts = users.filter((row: any) => Array.isArray(row.content) && row.content.some((block: any) => block.type === 'tool_result'))
      expect(receipts).toHaveLength(requests)
      expect(users.filter((row: any) => !receipts.includes(row))).toHaveLength(1)
      expect(JSON.stringify(users).split('BUSINESS_INPUT_ONCE_28')).toHaveLength(2)
      if (requests > 0) {
        const result = messages.at(-1).content.find((item: any) => item.type === 'tool_result')
        expect(result?.tool_use_id).toBe('tool_' + requests)
        if (scenario === 'long') {
          const offset = (requests - 1) * 20
          expect(result.content).toContain(lines.slice(offset, offset + 20).map((line, i) => (offset + i + 1) + '\t' + line).join('\n'))
        } else if (scenario === 'commands') {
          expect(result.is_error).toBeFalsy()
          if (requests === 1) { expect(result.content).toContain('src'); expect(result.content).not.toContain('blocked.md') }
          else if (requests === 5) expect(result.content).toMatch(/[0-9A-F]{64}/)
          else if (requests === 6) expect(result.content).toContain(directory)
          else if (requests === 7) { expect(result.content).toContain("例'子😀.txt"); expect(result.content).toContain('命中内容😀') }
          else if (requests === 8) { expect(result.content).toContain('CLAUDE_EVIDENCE_28'); expect(result.content).not.toContain('line1') }
          else expect(result.content).toContain(requests === 2 ? 'example.ts' : 'CLAUDE_EVIDENCE_28')
        } else if (scenario === 'blocked' || requests === 4) expect(result.is_error).toBe(true)
        else expect(result.content).toContain(requests === 2 ? 'example.ts' : 'CLAUDE_EVIDENCE_28')
      }
      const call = calls[requests++]
      const message = { id: 'msg_' + requests, type: 'message', role: 'assistant', model, content: [], stop_reason: null,
        stop_sequence: null, usage: { input_tokens: 20, output_tokens: 4 } }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const send = (type: string, data: object) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
      send('message_start', { message })
      send('content_block_start', { index: 0, content_block: call ? { type: 'tool_use', id: 'tool_' + requests, name: call[0], input: {} }
        : { type: 'text', text: '' } })
      send('content_block_delta', { index: 0, delta: call ? { type: 'input_json_delta', partial_json: JSON.stringify(call[1]) }
        : { type: 'text_delta', text: '{"summary":"observed"}' } })
      send('content_block_stop', { index: 0 })
      send('message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } })
      send('message_stop', {})
      res.end()
    } catch (error) { failure = error; res.writeHead(400); res.end(); controller.abort() }
  })
  await new Promise<void>((yes, no) => server.once('error', no).listen(0, '127.0.0.1', yes))
  const port = (server.address() as { port: number }).port
  const { SystemRoot, PATH, TEMP, TMP, ComSpec, ProgramFiles } = process.env
  vi.spyOn(network, 'runtimeEnvironment').mockReturnValue({ SystemRoot, PATH, TEMP, TMP, ComSpec, ProgramFiles,
    HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home, ANTHROPIC_API_KEY: 'synthetic',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + port, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' })
  try {
    const result = new NativeCli('claude_cli', { binary, timeout_ms: 45000 }).run('orchestrator', 'BUSINESS_INPUT_ONCE_28', {
      type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false,
    }, signal, config, session)
    if (scenario === 'denied' || scenario === 'blocked') await expect(result).rejects.toThrow('Claude 原生权限策略拒绝')
    else expect((await result).output).toEqual({ summary: 'observed' })
    if (failure) throw failure
    expect(requests).toBe(calls.length + 1)
    if (scenario === 'long') expect(readFileSync(path, 'utf8')).toBe(lines.join('\n'))
    expect(existsSync(join(directory, 'unauthorized.txt'))).toBe(false)
    expect(execute).not.toHaveBeenCalled()
    expect(JSON.stringify(vi.mocked(session.event).mock.calls)).not.toContain('CLAUDE_EVIDENCE_28')
    writeFileSync(path, 'lock released')
  } catch (error) { throw failure ?? error }
  finally { server.closeAllConnections(); server.close() }
}, 55000)
