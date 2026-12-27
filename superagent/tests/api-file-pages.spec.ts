/** Real scoped filesystem, DSH API bridge, HTTP transport and usage callbacks.
 * The model choices are scripted. No provider account or production task. */
import { afterEach, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import { bindProjectCompatibility, routeInvestigation } from '../src/cluster/investigation-routing.ts'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { listenForFetch } from './fixtures/http-listener.ts'

const runtimes = ['provider_api', 'local_api', 'local_api_00000000-0000-4000-8000-000000000001'] as const
const cleanup: (() => void | Promise<void>)[] = []
const schema = { type: 'object', required: ['reply'], properties: { reply: { type: 'string' } }, additionalProperties: false }
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const stop of cleanup.splice(0).reverse()) await stop()
})
async function setup(runtime: (typeof runtimes)[number], mode: 'function' | 'compatibility' | 'bytes',
  respond: (body: any, round: number, abort: AbortController) => any) {
  const directory = mkdtempSync(join(tmpdir(), 'api-pages-'))
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const controller = new AbortController(), signal = controller.signal
  const event = vi.fn(), usage = vi.fn()
  let requests = 0, failure: unknown
  const server = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const value = respond(JSON.parse(Buffer.concat(chunks).toString()), requests++, controller)
      if (typeof value === 'number') { res.writeHead(value); res.end('{}') }
      else res.end(JSON.stringify(value))
    } catch (error) { failure = error; res.writeHead(500); res.end('{}') }
  })
  const port = await listenForFetch(server)
  cleanup.push(async () => {
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
  })
  const config: ReasoningConfiguration = {
    agent: { runtime, model: 'same-model', id: 'orchestrator', name: '测试', role: 'orchestrator', enabled: true,
      version: 1, skills: [], prompts: [], agent_md: '', description: '' },
    runtime: { version: 1, path: 'http://127.0.0.1:' + port, model: 'same-model', api_key_env: '' },
    proxy: { mode: 'direct', url: '', no_proxy: '' }, prompt_purpose: mode === 'function' ? 'plan' : 'chat',
    on_token_usage: usage, input_id: 'input-1',
  }
  const scope: NativeSession = { directory, assertWork: () => signal.throwIfAborted(), read_only: true,
    network_access: false, event, request: async () => ({ decision: 'decline' }), api_history: { messages: [] } }
  const adapter = new ProviderReasoner({ apiKey: () => undefined })
  let session = scope
  if (mode === 'function') {
    const probe = new PlanningProbe(directory, scope.assertWork!, signal)
    session = routeInvestigation(true, config, { ...scope, purpose: 'master_readonly' }, probe).session!
  } else if (mode === 'compatibility') {
    const host = clusterHost()
    cleanup.push(() => host.close())
    host.store.cluster.projects.save({ ...host.store.cluster.projects.get('fixture-project')!, working_directory: directory })
    vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify([runtime + ':same-model']))
    bindProjectCompatibility(host.store, { project_id: 'fixture-project', owner: 'local-owner' }, session, config, signal, [])
  }
  return { directory, session, config, event, usage, requests: () => requests, async run() {
    try { return await adapter.run('orchestrator', '{}', schema, signal, config, session) }
    catch (error) { throw failure ?? error }
  } }
}

for (const mode of ['function', 'compatibility', 'bytes'] as const) {
  it.each(runtimes)('delivers complete ' + mode + ' pages through %s without replay or accumulating full input', async runtime => {
    const original = ' {  "k" : 1 }\r\n' + (mode === 'bytes' ? '\\'.repeat(26000) : '') +
      '中🙂'.repeat(runtime === 'provider_api' ? 350000 : mode === 'bytes' ? 270000 : 91000) + '\nTAIL-MARKER'
    let received = '', version: string | undefined, maxSize = 0
    const test = await setup(runtime, mode, (body, round) => {
      maxSize = Math.max(maxSize, JSON.stringify(body.messages).length)
      if (mode === 'compatibility') expect(body.tools).toBeUndefined()
      else {
        const names = body.tools.map((row: any) => row.function.name)
        expect(names).toContain(mode === 'bytes' ? 'read_bytes' : 'project_read')
        expect(names).not.toContain(mode === 'bytes' ? 'project_read' : 'read_bytes')
        expect(body.messages.filter((row: any) => row.role === 'user')).toHaveLength(1)
      }
      let args: any = mode === 'bytes' ? { file_path: 'source.txt' } : { path: 'source.txt', start_line: 1, lines: 200 }
      if (round) {
        const receipt = body.messages.at(-1), parsed = JSON.parse(receipt.content)
        if (mode !== 'compatibility') expect(receipt).toMatchObject({ role: 'tool', tool_call_id: 'id-' + (round - 1) })
        const page = mode === 'compatibility' ? parsed.project_probe_results[0].result : parsed.value
        expect(page, 'page ' + round + ': ' + receipt.content.slice(0, 240)).toBeDefined()
        expect(page.error).toBeUndefined()
        const stamp = page.version ?? page.sha256
        expect(stamp).toEqual(expect.any(String))
        expect(stamp).toBe(version ??= stamp)
        received += page.content ?? page.text
        if (!page.truncated) {
          const answer = { reply: 'done' }
          return { id: 'complete', choices: [{ finish_reason: 'stop', message: { role: 'assistant',
            content: JSON.stringify(mode === 'compatibility' ? { response: answer } : answer) } }] }
        }
        if (mode === 'bytes') args = { ...args, byte_offset: page.next_byte_offset, version: page.version }
        else args = { ...args, ...page.next_range }
      }
      if (mode === 'compatibility') return { id: 'step-' + round, choices: [{ finish_reason: 'stop',
        message: { role: 'assistant', content: JSON.stringify({ response: { action: 'project_read', ...args } }) } }] }
      return { id: 'step-' + round, choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'id-' + round, type: 'function', function: {
          name: mode === 'bytes' ? round ? 'read_bytes' : 'read' : 'project_read', arguments: JSON.stringify(args),
        } }] } }] }
    })
    writeFileSync(join(test.directory, 'source.txt'), original)
    expect((await test.run()).output).toEqual({ reply: 'done' })
    expect(received).toBe(original)
    const count = test.requests()
    expect(count).toBe(runtime === 'provider_api' ? mode === 'bytes' ? 46 : 133 : 36)
    expect(test.event.mock.calls.filter(([type, data]) => type === 'native.tool' && data.status === 'completed')).toHaveLength(count - 1)
    expect(test.usage).toHaveBeenCalledTimes(count)
    expect(test.usage.mock.calls.reduce((n, [value]) => n + value.new_user_inputs, 0)).toBe(mode === 'compatibility' ? count : 1)
    expect(maxSize).toBeLessThan(145000)
    expect(JSON.stringify(test.session.api_history)).not.toContain('TAIL-MARKER')
  }, 60000)
  it.each(runtimes)('stops ' + mode + ' on auth failure and cancellation without changing transport for %s', async runtime => {
    for (const cancel of [false, true]) {
      const test = await setup(runtime, mode, (_body, _round, abort) => {
        if (cancel) abort.abort()
        return 401
      })
      await expect(test.run()).rejects.toThrow(cancel ? '取消' : '认证失败')
      expect(test.requests()).toBe(1)
      expect(test.event.mock.calls.filter(([type]) => type === 'native.tool')).toHaveLength(0)
    }
  }, 15000)
}

it('does not mount an API adapter when a stale investigation scope is handed to a CLI runtime', async () => {
  const test = await setup('provider_api', 'function', () => 500)
  test.config.agent.runtime = 'dsh'
  await expect(test.run()).rejects.toThrow('未绑定 API')
  expect(test.requests()).toBe(0)
})

it.each(['stalled', 'empty', 'review'])('distinguishes new cursors, consumed empty pages and explicit review (%s)', async mode => {
  let consumed = 0, issued = ''
  const test = await setup('local_api', 'function', (body, round) => {
    if (round === 72) return { id: 'stop', choices: [{ finish_reason: 'stop',
      message: { role: 'assistant', content: JSON.stringify({ reply: 'done' }) } }] }
    const last = round ? JSON.parse(body.messages.at(-1).content).value : undefined
    const args = mode === 'review' ? { path: 'read.txt', start_line: round % 2 ? 1 : 2 + round, lines: 1, revalidate: round % 2 === 1 }
      : { path: '.', query: 'missing', ...mode === 'empty' && last ? { cursor: last.next_cursor } : {} }
    return { id: 'query-' + round, choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
      tool_calls: [{ id: 'q-' + round, type: 'function', function: {
        name: mode === 'review' ? 'project_read' : 'project_find', arguments: JSON.stringify(args),
      } }] } }] }
  })
  if (mode === 'review') writeFileSync(join(test.directory, 'read.txt'), '\ufeffreview\r\n' + 'ordinary line\n'.repeat(75))
  else {
    // Model a series of equally sized, empty directory pages. A real scan would
    // need 144,000 unmatched entries to trigger this condition.
    test.session.investigation_tools!.execute = async (_name, args) => {
      const cursor = (args as { cursor?: string }).cursor
      if (cursor) { expect(cursor).toBe(issued); consumed++ }
      issued = crypto.randomUUID()
      return { path: '.', entries: [], truncated: true, next_cursor: issued }
    }
  }
  if (mode === 'stalled') {
    await expect(test.run()).rejects.toThrow('无新进展')
    expect(test.requests()).toBe(33)
    expect(consumed).toBe(0)
  } else {
    expect((await test.run()).output).toEqual({ reply: 'done' })
    expect(test.requests()).toBe(73)
    expect(consumed).toBe(mode === 'empty' ? 71 : 0)
  }
}, 30000)
