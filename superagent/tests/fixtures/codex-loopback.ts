/** Explicit opt-in only. Real CLI + ephemeral SQLite/threads + local, deterministic Responses SSE.
 * No inherited provider credentials or user config. This does not test remote model autonomy. */
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, vi } from 'vitest'
import { Store } from '../../src/app/store.ts'
import { PlanningProbe } from '../../src/cluster/planning-probe.ts'
import { persistentReasoner } from '../../src/cluster/runtime-session.ts'
import { enableRuntimePool } from '../../src/cluster/runtime-pool.ts'
import type { NativeSession } from '../../src/executor/adapters/native-session.ts'
import { CodexReasoner } from '../../src/executor/adapters/codex-reasoner.ts'
import * as network from '../../src/cluster/network.ts'
import type { InvestigationTools } from '../../src/cluster/investigation-tools.ts'
import type { ReasoningConfiguration } from '../../src/cluster/configuration-model.ts'

export async function verifyCodexLoopback(directory: string, binary: string, base: ReasoningConfiguration,
  scenario: 'read' | 'denied' | 'cancel' | 'formal-resume' | 'warm') {
  const project = join(directory, 'project'), home = join(directory, 'home')
  mkdirSync(project)
  mkdirSync(home)
  writeFileSync(join(project, 'allowed.txt'), 'first\nEND_MARKER')
  writeFileSync(join(directory, 'outside.txt'), 'PROTECTED_MARKER')
  const store = new Store(join(directory, 'state.sqlite'))
  const formal = scenario === 'formal-resume'
  const pool = scenario === 'warm' ? enableRuntimePool(store, 60, 2) : undefined
  const controller = new AbortController()
  const probe = new PlanningProbe(project, () => controller.signal.throwIfAborted(), controller.signal)
  const reads: Array<{ owner?: string; allowed: boolean }> = []
  const tools: InvestigationTools = { identity: 'codex-loopback', definitions: [{ name: 'project_read', description: 'Read allowed project file',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } }],
    child() { return { ...tools } },
    async execute(name, args, owner) {
      const result = await probe.execute({ action: name, path: (args as any).path, start_line: 2, lines: 1 }, { owner })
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
      const names = body.tools.map((item: any) => item.name ?? item.type).sort()
      const msg = JSON.stringify(body.input)
      expect(raw).not.toContain('delegate_agent')
      if (formal) {
        expect(names).not.toContain('project_read')
        expect(JSON.stringify(body.tools)).not.toMatch(/"name":"(?:spawn_agent|wait_agent|followup_task|send_message|close_agent|resume_agent)"/)
      } else expect(names).toEqual(['project_read'])
      const id = 'response_' + (++requests)
      const item = (content: unknown) => ({ id: 'msg_' + id, type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: JSON.stringify(content) }] })
      const call = (name: string, args: object) => ({ id: 'fc_' + id, type: 'function_call', call_id: 'call_' + id,
        name, arguments: JSON.stringify(args) })
      let output
      if (msg.includes('resume_check')) output = item({ summary: 'resumed' })
      else if (formal) output = item({ summary: 'formal' })
      else if (body.input.some((entry: any) => entry.type === 'function_call_output')) {
        const denied = scenario === 'denied'
        expect(msg).toContain(denied ? 'project_probe_denied' : 'END_MARKER')
        output = item({ summary: denied ? 'REFUSED' : 'READ_OK' })
      } else {
        expect(msg).toContain('PARENT_PRIVATE')
        output = call('project_read', { path: scenario === 'denied' ? '../outside.txt' : 'allowed.txt' })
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
    const cli = new CodexReasoner({ binary, timeout_ms: 25000 })
    const reasoner = formal ? cli : persistentReasoner(store, 'fixture:plan', cli)
    const usage = vi.fn()
    const config: ReasoningConfiguration = { ...base, agent: { ...base.agent, model: 'gpt-5.4' },
      input_id: 'fixture-input', task_id: 'fixture', prompt_purpose: 'plan', on_token_usage: usage }
    const scope: NativeSession = { directory: project, read_only: !formal, no_subagents: true, network_access: false,
      event() {}, request: async () => { throw new Error('Unexpected approval request') },
      ...formal ? { formal_worker: true, permission_mode: 'ask' }
        : { purpose: 'master_readonly', investigation_tools: tools } }
    const run = (text: string) => reasoner.run('researcher', text, {
      type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false,
    }, controller.signal, config, scope)
    try {
      if (scenario === 'cancel') await expect(run('PARENT_PRIVATE')).rejects.toThrow('取消')
      else {
        const result = await run('PARENT_PRIVATE')
        expect(result.output).toEqual({ summary: formal ? 'formal' : scenario === 'denied' ? 'REFUSED' : 'READ_OK' })
        expect(reads).toEqual(formal ? [] : [{ owner: result.thread_id, allowed: scenario !== 'denied' }])
        if (formal || pool) {
          if (formal) scope.resumed_thread = result.thread_id
          const next = await run('resume_check')
          expect(next.output).toEqual({ summary: 'resumed' })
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
    if (scenario !== 'cancel') {
      expect(requests).toBe(pool ? 3 : 2)
      expect(new Set(usage.mock.calls.map(([row]) => row.id)).size).toBe(1)
    } else expect(reads).toHaveLength(0)
  } finally {
    await pool?.close()
    server.closeAllConnections()
    server.close()
    store.close()
  }
}
