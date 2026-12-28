import { afterEach, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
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
function fixture(commands = false, purpose: ReasoningConfiguration['prompt_purpose'] = 'plan') {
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
    assertWork() { signal.throwIfAborted() }, purpose: 'master_readonly', event: vi.fn(), request: async () => ({ decision: 'decline' }) }
  const route = routeInvestigation(true, config, base, probe)
  return { home, root, path, directory, controller, signal, config, probe, session: route.session! }
}

it.runIf(process.platform === 'win32')('approves an unchanged Claude call once, pins through terminal and releases on cancellation', () => {
  const { path, signal, session, directory, root, controller } = fixture()
  const policy = claudePlanningRead(session, signal)!
  const request = (id: string, name: string, input: object) => {
    policy.observe({ type: 'assistant', session_id: 'thread', message: { content: [{ type: 'tool_use', name, input, id }] } }, 'thread')
    return { tool_name: name, input, tool_use_id: id }
  }
  const read = request('r1', 'Read', { file_path: path, offset: 1, limit: 900 })
  expect(() => policy.decide('id', { ...read, input: { file_path: path } })).toThrow()
  expect(policy.decide('id', read)).toEqual({ behavior: 'allow', updatedInput: read.input })
  expect(() => policy.decide('again', read)).toThrow()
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
    expect(policy.decide(id, request(id, name, input))).toMatchObject({ behavior: 'deny' })
  }
  expect(policy.decide('next', request('again', 'Read', read.input))).toMatchObject({ behavior: 'allow' })
  controller.abort()
  writeFileSync(path, 'released')
  policy.close()
})

it.runIf(process.platform === 'win32')('checks only direct Claude Read against verified dynamic headers', () => {
  const { signal, session, directory } = fixture(true)
  const path = join(directory, 'src', 'client.py')
  const source = 'import os\ntoken = os.getenv("MODEL_TOKEN", "")\nheaders = {"Authorization": "Bearer " + token}'
  writeFileSync(path, source)
  const policy = claudePlanningRead(session, signal)!
  function decide(name: string, input: object) {
    const id = crypto.randomUUID()
    policy.observe({ type: 'assistant', session_id: 't', message: { content: [{ type: 'tool_use', name, input, id }] } }, 't')
    const response = policy.decide(id, { tool_name: name, tool_use_id: id, input })
    policy.observe({ type: 'user', session_id: 't', message: { content: [{ type: 'tool_result',
      tool_use_id: id, is_error: response.behavior !== 'allow' }] } }, 't')
    return response.behavior
  }
  try {
    expect(decide('Read', { file_path: path })).toBe('allow')
    expect(decide('Grep', { path, pattern: 'MODEL_TOKEN' })).toBe('deny')
    expect(decide('Glob', { path: directory, pattern: 'src/client.py' })).toBe('deny')
    expect(decide('Bash', { command: 'Get-Content -LiteralPath src/client.py' })).toBe('deny')
    writeFileSync(path, source + '\npassword = "plain"')
    expect(decide('Read', { file_path: path })).toBe('deny')
  } finally { policy.close() }
})

it.runIf(process.platform === 'win32')('binds Claude commands to approval, replaces input, and denies execution controls', () => {
  const { path, signal, session } = fixture(true)
  const policy = claudePlanningRead(session, signal)!
  expect(policy.tools).toEqual(['Read', 'Glob', 'Grep', 'Bash'])
  function approve(input: Record<string, unknown>) {
    const id = crypto.randomUUID()
    policy.observe({ type: 'assistant', session_id: 't', message: { content: [{ type: 'tool_use', name: 'Bash', input, id }] } }, 't')
    return { id, reply: policy.decide(id, { tool_use_id: id, tool_name: 'Bash', input }) }
  }
  const command = 'Get-Content -LiteralPath src/example.ts'
  for (const controls of [{ timeout: 60000 }, { run_in_background: true }, { dangerouslyDisableSandbox: true },
    { cwd: '..' }, { env: {} }, { stdin: 'bad' }]) expect(approve({ command, ...controls }).reply.behavior).toBe('deny')
  const { id, reply } = approve({ command, timeout: 5000, description: 'untrusted description' })
  expect(reply.behavior).toBe('allow')
  expect(reply.updatedInput.command).toMatch(/powershell\.exe' -NoLogo -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/)
  expect(JSON.stringify(reply)).not.toContain('untrusted description')
  expect(reply.updatedInput.timeout).toBe(5000)
  expect(() => writeFileSync(path, 'pinned')).toThrow()
  policy.observe({ type: 'user', session_id: 't', message: { content: [{ type: 'tool_result', tool_use_id: id }] } }, 't')
  writeFileSync(path, 'released')
  session.permission_mode = 'full'
  expect(() => approve({ command })).toThrow()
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
      let raw = ''
      for await (const chunk of req) raw += chunk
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
    expect(existsSync(join(directory, 'unauthorized.txt'))).toBe(false)
    expect(execute).not.toHaveBeenCalled()
    expect(JSON.stringify(vi.mocked(session.event).mock.calls)).not.toContain('CLAUDE_EVIDENCE_28')
    writeFileSync(path, 'lock released')
  } catch (error) { throw failure ?? error }
  finally { server.closeAllConnections(); server.close() }
}, 55000)
