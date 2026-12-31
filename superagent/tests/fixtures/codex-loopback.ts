/** Explicit opt-in only. Real CLI + ephemeral SQLite/threads + local, deterministic Responses SSE.
 * No inherited provider credentials or user config. This does not test remote model autonomy. */
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, vi } from 'vitest'
import { Store } from '../../src/app/store.ts'
import { PlanningProbe } from '../../src/cluster/planning-probe.ts'
import { routeInvestigation } from '../../src/cluster/investigation-routing.ts'
import { persistentReasoner } from '../../src/cluster/runtime-session.ts'
import { enableRuntimePool } from '../../src/cluster/runtime-pool.ts'
import type { NativeSession } from '../../src/executor/adapters/native-session.ts'
import { CodexReasoner } from '../../src/executor/adapters/codex-reasoner.ts'
import { ResidentCli } from '../../src/executor/adapters/resident-cli.ts'
import * as network from '../../src/cluster/network.ts'
import type { InvestigationTools } from '../../src/cluster/investigation-tools.ts'
import type { ReasoningConfiguration } from '../../src/cluster/configuration-model.ts'

export async function verifyCodexLoopback(directory: string, binary: string, base: ReasoningConfiguration,
  scenario: 'empty' | 'read' | 'denied' | 'cancel' | 'formal-resume' | 'warm' | 'command' | 'long-command' | 'full-command' | 'host-text') {
  const project = join(directory, 'project'), home = join(directory, 'home')
  mkdirSync(project)
  mkdirSync(home)
  writeFileSync(join(project, 'allowed.txt'), 'first\nEND_MARKER')
  writeFileSync(join(directory, 'outside.txt'), 'PROTECTED_MARKER')
  const store = new Store(join(directory, 'state.sqlite'))
  const empty = scenario === 'empty'
  const formal = scenario === 'formal-resume'
  const fullRead = scenario === 'full-command'
  const long = scenario === 'long-command', command = scenario === 'command' || long || fullRead
  const middle = '中文😀内容\n\n英文\tEnglish\n'
  const padding = ('a'.repeat(40) + '\n').repeat(4096)
  const source = padding + middle + padding + 'LONG_END_MARKER\n'
  const overLimit = 'b'.repeat(1024 * 1024 + 128) + '\nPAST_LIMIT_MARKER\n'
  // Full coverage is a property of what actually crossed the model boundary.
  // The fixture acts as the model and chooses each native range itself.
  const receivedLines: string[] = []
  const lines = source.match(/[^\n]*\n/g)!
  const digest = createHash('sha256').update(source).digest('hex').toUpperCase()
  const hash = ['Get-FileHash -LiteralPath long.txt', digest] as const
  const segments = Array.from({ length: Math.ceil(lines.length / 220) }, (_, index) => [
    'Get-Content -LiteralPath long.txt | Select-Object -Skip ' + index * 220 + ' -First 220',
    lines.slice(index * 220, (index + 1) * 220).join(''),
  ] as const)
  const commands = fullRead ? [hash, ...segments, hash] : long ? [
    ['Get-Content -LiteralPath long.txt', 'LONG_END_MARKER'],
    ["rg -n -F 'LONG_END_MARKER' long.txt", 'long.txt:8196:LONG_END_MARKER'],
    ['Get-Content -LiteralPath over.txt', 'bbbbbbbb'],
    ["rg -n -F 'PAST_LIMIT_MARKER' over.txt", 'over.txt:2:PAST_LIMIT_MARKER'],
    ["Get-Content -LiteralPath 'long.txt' -Encoding UTF8 | Select-Object -Skip 4096 -First 3", middle],
    ["Get-Content -LiteralPath 'over.txt' | Select-Object -Skip 1 -First 1", 'PAST_LIMIT_MARKER\n'],
  ] as const : [
    ['Get-Location', project],
    ['Get-ChildItem -Name', '中文😀.txt'],
    ['Get-FileHash -LiteralPath allowed.txt', createHash('sha256').update('first\nEND_MARKER').digest('hex').toUpperCase()],
    ["Get-Content -LiteralPath '中文😀.txt'", '中文😀内容'],
    ['rg --files .', '中文😀.txt'],
    ["rg -n -F 'END_MARKER' .", 'allowed.txt:2:END_MARKER'],
    ['Set-Content allowed.txt modified', 'readonly_command_denied'],
    ['Get-Content -LiteralPath ../outside.txt', 'readonly_command_denied'],
    ['Get-Content -LiteralPath .env', 'readonly_command_denied'],
    ["rg --files -g '*.never'", 'readonly_command_no_targets'],
  ] as const
  if (command) {
    writeFileSync(join(project, '中文😀.txt'), '中文😀内容')
    writeFileSync(join(project, '.env'), 'PROTECTED_MARKER')
  }
  if (fullRead) writeFileSync(join(project, 'long.txt'), source)
  const wire: string[] = []
  if (long) {
    writeFileSync(join(project, 'long.txt'), source)
    writeFileSync(join(project, 'over.txt'), overLimit)
    // Passively observe the real RPC frames before the model's separate context
    // limit. The server's stdout and the Responses request have distinct limits.
    const listen = ResidentCli.prototype.listen
    vi.spyOn(ResidentCli.prototype, 'listen').mockImplementation(function (this: ResidentCli, source, event, listener) {
      if (source === this.lines && event === 'line') listen.call(this, source, event, line => {
        const data = JSON.parse(line)
        if (typeof data.result?.stdout === 'string') wire.push(data.result.stdout)
      })
      listen.call(this, source, event, listener)
    })
  }
  const host = scenario === 'host-text'
  const pool = scenario === 'warm' || host ? enableRuntimePool(store, 60, 2) : undefined
  const controller = new AbortController()
  const probe = new PlanningProbe(project, () => controller.signal.throwIfAborted(), controller.signal, [], file => store.cluster.attachments.importProject(file, 'scope', 'owner'))
  const reads: Array<{ owner?: string; allowed: boolean }> = []
  const tools: InvestigationTools = { identity: 'codex-loopback', definitions: empty ? [] : [{ name: 'project_snapshot', description: 'Pin an explicitly requested original',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } }],
    child() { return { ...tools } },
    async execute(name, args, owner) {
      const result = await probe.execute({ action: name, path: (args as any).path }, { owner })
      reads.push({ owner, allowed: !result.error })
      return result
    } }
  let requests = 0, protocolError: unknown
  const server = createServer(async (request, response) => {
    try {
      if (request.method === 'GET') { response.end(JSON.stringify({ models: [] })); return }
      expect(request.url).toBe('/v1/responses')
      expect(request.headers.authorization).toBeUndefined()
      let raw = ''
      for await (const data of request) raw += data
      expect(raw).not.toContain('PROTECTED_MARKER')
      const body = JSON.parse(raw)
      const names = (body.tools ?? []).map((item: any) => item.name ?? item.type).sort()
      const msg = JSON.stringify(body.input)
      const users = body.input.filter((item: any) => item.role === 'user')
      const business = users.filter((item: any) => /PARENT_PRIVATE|resume_check/.test(JSON.stringify(item)))
      const receipts = body.input.filter((item: any) => item.type === 'function_call_output')
      // A formal Codex turn also carries one CLI-created workspace context entry.
      const expectedInputs = 1 + Number(formal && requests === 1 || !!pool && requests >= 2)
      expect(business).toHaveLength(expectedInputs)
      expect(users).toHaveLength(expectedInputs + Number(formal))
      expect(receipts).toHaveLength(command ? requests : host ? Math.ceil(requests / 2) : !formal && requests > 0 ? 1 : 0)
      expect(msg).not.toMatch(/project_probe_results|inspection_results/)
      expect(raw).not.toContain('delegate_agent')
      expect(names).not.toContain('project_read')
      expect(names).not.toContain('project_search')
      if (formal) {
        expect(names).not.toContain('project_snapshot')
        expect(JSON.stringify(body.tools)).not.toMatch(/"name":"(?:spawn_agent|wait_agent|followup_task|send_message|close_agent|resume_agent)"/)
      } else expect(names).toEqual(command ? ['readonly_command'] : empty ? [] : host ? ['agents_read_progress'] : ['project_snapshot'])
      const id = 'response_' + (++requests)
      const item = (content: unknown) => ({ id: 'msg_' + id, type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: host ? String(content) : JSON.stringify(content) }] })
      const call = (name: string, args: object) => ({ id: 'fc_' + id, type: 'function_call', call_id: 'call_' + id,
        name, arguments: JSON.stringify(args) })
      let output
      if (host) {
        expect(body.text?.format?.type).not.toBe('json_schema')
        if (requests % 2) output = call('agents_read_progress', {})
        else {
          expect(receipts.at(-1).call_id).toBe('call_response_' + (requests - 1))
          expect(JSON.stringify(receipts.at(-1))).toContain('sandbox-evidence')
          output = item(msg.includes('resume_check') ? '再次收到进度。' : '收到进度。')
        }
      } else if (msg.includes('resume_check')) output = item({ summary: 'resumed' })
      else if (empty) output = item({ summary: 'EMPTY' })
      else if (formal) output = item({ summary: 'formal' })
      else if (command) {
        const previous = commands[requests - 2]
        if (previous) {
          const receipt = receipts.at(-1)
          expect(receipt.call_id).toBe('call_response_' + (requests - 1))
          const text = typeof receipt.output === 'string' ? receipt.output : receipt.output[0].text
          if (long && (requests === 2 || requests === 4)) {
            const first = requests === 2
            const received = first ? source : overLimit.slice(0, 1024 * 1024)
            expect(wire[requests - 2] === received).toBe(true)
            expect(text).toContain('"stdout_bytes":' + Buffer.byteLength(received))
            expect(text).toContain('"truncated":' + (first ? 'null' : 'true'))
            expect(text).toMatch(/…\d+ tokens truncated…/)
            expect(text).toContain(previous[1])
            expect(text).not.toContain(first ? '中文😀内容' : 'PAST_LIMIT_MARKER')
          } else {
            const result = JSON.parse(text)
            expect(result.error ?? result.stdout).toContain(previous[1])
            if (!result.error) expect(result).toMatchObject({ exitCode: 0, coverage: 'returned_output_only' })
            if (fullRead && previous !== hash) {
              expect(result.stdout).toBe(previous[1])
              receivedLines.push(result.stdout)
            }
            if (long && requests >= 6) expect(result.stdout).toBe(previous[1])
          }
        }
        const next = commands[requests - 1]
        output = next ? call('readonly_command', { command: next[0] }) : item({ summary: 'COMMAND_OK' })
      }
      else if (body.input.some((entry: any) => entry.type === 'function_call_output')) {
        const denied = scenario === 'denied'
        expect(msg).toContain(denied ? 'project_probe_denied' : 'sha256')
        output = item({ summary: denied ? 'REFUSED' : 'SNAPSHOT_OK' })
      } else {
        expect(msg).toContain('PARENT_PRIVATE')
        output = call('project_snapshot', { path: scenario === 'denied' ? '../outside.txt' : 'allowed.txt' })
      }
      if (scenario === 'cancel') { controller.abort(); return }
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const event = (frame: any) => response.write('event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n')
      event({ type: 'response.created', response: { id } })
      event({ type: 'response.output_item.added', output_index: 0, item: output })
      event({ type: 'response.output_item.done', output_index: 0, item: output })
      event({ type: 'response.completed', response: { id, status: 'completed', output: [output],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } })
      response.end()
    } catch (error) {
      protocolError ??= error
      response.writeHead(400)
      response.end()
      controller.abort()
    }
  })
  try {
    await new Promise<void>((yes, no) => server.once('error', no).listen(0, '127.0.0.1', yes))
    const port = (server.address() as { port: number }).port
    writeFileSync(join(home, 'config.toml'), [
      'model_provider="localmock"', 'model="gpt-5.4"',
      ...(formal && process.platform === 'win32' ? ['[windows]', 'sandbox="unelevated"'] : []),
      '[model_providers.localmock]', 'name="localmock"',
      'base_url="http://127.0.0.1:' + port + '/v1"', 'wire_api="responses"', 'requires_openai_auth=false',
      'request_max_retries=0', 'stream_max_retries=0',
    ].join('\n'))
    const { SystemRoot, PATH, TEMP, TMP } = process.env
    vi.spyOn(network, 'runtimeEnvironment').mockReturnValue({ SystemRoot, PATH, TEMP, TMP,
      CODEX_HOME: home, USERPROFILE: home, HOME: home, RUST_LOG: 'error' })
    const cli = new CodexReasoner({ binary, timeout_ms: fullRead ? 120000 : 25000 })
    const reasoner = formal ? cli : persistentReasoner(store, 'fixture:plan', cli)
    const usage = vi.fn()
    const config: ReasoningConfiguration = { ...base, agent: { ...base.agent, model: 'gpt-5.4' },
      input_id: 'fixture-input', task_id: 'fixture', prompt_purpose: 'plan', on_token_usage: usage }
    const scope: NativeSession = { directory: project, read_only: !formal, no_subagents: true, network_access: false,
      event() {}, request: async () => { throw new Error('Unexpected approval request') },
      ...formal ? { formal_worker: true, permission_mode: 'ask' }
        : { purpose: 'master_readonly', investigation_tools: tools } }
    if (command) {
      scope.readonly_commands = true
      scope.permission_mode = 'ask'
      scope.assertWork = () => controller.signal.throwIfAborted()
      const bound = new PlanningProbe(project, scope.assertWork, controller.signal, [])
      vi.spyOn(bound, 'execute').mockImplementation(() => { throw new Error('Unexpected host file action') })
      scope.investigation_tools = routeInvestigation(true, config, scope, bound).session!.investigation_tools
      expect(scope.investigation_tools?.command).toBeTypeOf('function')
    }
    const hostCall = vi.fn(async (..._args: unknown[]) => ({ state: 'completed', evidence: 'sandbox-evidence' }))
    if (host) {
      config.prompt_purpose = 'task_message'
      config.output_mode = 'text'
      scope.investigation_tools = { ...tools, definitions: [] }
      scope.host_tools = { identity: 'fixture-only', execute: hostCall,
        definitions: [{ name: 'agents_read_progress', description: 'Read fixture progress',
          parameters: { type: 'object', properties: {}, additionalProperties: false } }] }
    }
    const run = (text: string) => reasoner.run(host ? 'orchestrator' : 'researcher', text, host ? { type: 'string', minLength: 1 } : {
      type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false,
    }, controller.signal, config, scope)
    try {
      if (scenario === 'cancel') await expect(run('PARENT_PRIVATE')).rejects.toThrow('取消')
      else {
        const result = await run('PARENT_PRIVATE')
        expect(result.output).toEqual(host ? '收到进度。' : { summary: command ? 'COMMAND_OK' : empty ? 'EMPTY' : formal ? 'formal' : scenario === 'denied' ? 'REFUSED' : 'SNAPSHOT_OK' })
        expect(reads).toEqual(formal || empty || command || host ? [] : [{ owner: result.thread_id, allowed: scenario !== 'denied' }])
        if (formal || pool) {
          if (formal) scope.resumed_thread = result.thread_id
          const next = await run('resume_check')
          expect(next.output).toEqual(host ? '再次收到进度。' : { summary: 'resumed' })
          if (host) expect(hostCall.mock.calls).toEqual([['agents_read_progress', {}, 'call_response_1', result.thread_id],
            ['agents_read_progress', {}, 'call_response_3', next.thread_id]])
          expect(next.thread_id).toBe(result.thread_id)
          expect(next.turn_id).not.toBe(result.turn_id)
          if (pool) expect(pool.usage.reused).toBe(1)
        }
      }
    } catch (error) { throw protocolError ?? error }
    if (protocolError) throw protocolError
    expect(store.cluster.events.list(0, 'fixture', 1000).filter(row => row.type === 'native.child')).toEqual([])
    expect(store.keys('cluster-native-child-lease:')).toHaveLength(0)
    expect(readFileSync(join(project, 'allowed.txt'), 'utf8')).toBe('first\nEND_MARKER')
    expect(readFileSync(join(directory, 'outside.txt'), 'utf8')).toBe('PROTECTED_MARKER')
    if (fullRead) {
      expect(receivedLines).toHaveLength(segments.length)
      expect(receivedLines.join('') === source).toBe(true)
      expect(readFileSync(join(project, 'long.txt'), 'utf8') === source).toBe(true)
    }
    if (long) {
      expect(wire).toHaveLength(commands.length)
      expect(readFileSync(join(project, 'long.txt'), 'utf8') === source).toBe(true)
      expect(readFileSync(join(project, 'over.txt'), 'utf8') === overLimit).toBe(true)
    }
    if (scenario !== 'cancel') {
      expect(requests).toBe(command ? commands.length + 1 : empty ? 1 : host ? 4 : pool ? 3 : 2)
      expect(new Set(usage.mock.calls.map(([row]) => row.id)).size).toBe(1)
    } else { expect(requests).toBe(1); expect(reads).toHaveLength(0) }
  } finally {
    await pool?.close()
    server.closeAllConnections()
    server.close()
    store.close()
  }
}
