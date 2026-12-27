/** Independent API checks against synthetic data and a loopback model. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { bindProjectCompatibility, routeInvestigation } from '../src/cluster/investigation-routing.ts'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import { AgentsTools } from '../src/executor/adapters/dsh-runtime.ts'
import { extendHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { listenForFetch } from './fixtures/http-listener.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  vi.unstubAllEnvs()
  for (const stop of cleanup.splice(0).reverse()) await stop()
})
const read = { path: 'notes.txt', start_line: 1, lines: 1 }
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'native-api-review-'))
  const controller = new AbortController(), signal = controller.signal
  cleanup.push(() => { controller.abort(); rmSync(directory, { recursive: true, force: true }) })
  writeFileSync(join(directory, read.path), 'one\r\n\r\nthree')
  vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '1')
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', '[]')
  const config: ReasoningConfiguration = {
    prompt_purpose: 'plan', input_id: 'isolated', proxy: { mode: 'direct', url: '', no_proxy: '' },
    runtime: { model: 'fixture', path: '', version: 1, api_key_env: '' },
    agent: { runtime: 'local_api', id: 'orchestrator', name: 'review', role: 'orchestrator', model: 'fixture',
      description: '', enabled: true, version: 1, skills: [], prompts: [], agent_md: '' },
  }
  const session: NativeSession = { directory, read_only: true, purpose: 'master_readonly', no_subagents: true,
    permission_mode: 'ask', network_access: false, assertWork: () => signal.throwIfAborted(), event: vi.fn(),
    request: async () => ({ decision: 'decline' }) }
  return { signal, config, session, probe: new PlanningProbe(directory, session.assertWork!, signal) }
}

async function model(config: ReasoningConfiguration, respond: (requests: any[]) => Record<string, unknown>) {
  const requests: any[] = []
  const server = createServer(async (request, response) => {
    const parts = []
    for await (const part of request) parts.push(part)
    requests.push(JSON.parse(Buffer.concat(parts).toString()))
    const message = respond(requests)
    response.end(JSON.stringify({ id: 'response-' + requests.length, choices: [{
      finish_reason: message.tool_calls ? 'tool_calls' : 'stop', message: { role: 'assistant', ...message },
    }] }))
  })
  config.runtime.path = 'http://127.0.0.1:' + await listenForFetch(server)
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())) })
  return requests
}

it.each(['direct', 'envelope'])('stops a file action (%s) on the function route before any corrective request', async shape => {
  const { session, config, probe, signal } = fixture()
  const seen = await model(config, requests => {
    const action = { action: 'project_read', ...read }
    const reply = requests.length > 1 ? { response: { reply: 'unexpected correction' } }
      : shape === 'direct' ? action : { response: action }
    return { content: JSON.stringify(reply) }
  })
  const route = routeInvestigation(true, config, session, probe), calls = vi.spyOn(probe, 'execute')
  const { schema } = extendHostEnvelope({ type: 'object', additionalProperties: false, required: ['reply'],
    properties: { reply: { type: 'string' } } }, route.schemas)
  const adapter = new ProviderReasoner({ apiKey: () => undefined })
  await expect(adapter.run('orchestrator', '{}', schema, signal, config, route.session)).rejects.toThrow(/未授权/)
  expect(calls).not.toHaveBeenCalled()
  expect(seen).toHaveLength(1)
  expect(seen[0].tools.map((tool: any) => tool.function.name).sort()).toEqual(['project_find', 'project_list', 'project_read', 'project_search'])
  expect(seen[0].messages.filter((message: any) => message.role === 'user')).toHaveLength(1)
})

it.each(['chat', 'work'])('checks the complete file against other configured provider values before %s delivery', async scene => {
  const { session, config, signal } = fixture()
  const marker = 'synthetic-secondary-provider-value'
  writeFileSync(join(session.directory, 'unavailable.txt'), 'not-for-model\n'.padEnd(65530, 'x') + marker)
  const seen = await model(config, requests => {
    if (requests.length > 2) return { content: '{"reply":"checked"}' }
    const file_path = requests.length === 1 ? read.path : 'unavailable.txt'
    return { content: null, tool_calls: [{ type: 'function', id: 'read-' + requests.length,
      function: { name: 'read', arguments: JSON.stringify({ file_path, offset: 1, limit: 1 }) } }] }
  })
  const adapter = new ProviderReasoner({ apiKey: () => undefined, providerSecrets: () => [marker] })
  const output = await adapter.run('orchestrator', '{}', {
    type: 'object', required: ['reply'], properties: { reply: { type: 'string' } }, additionalProperties: false,
  }, signal, { ...config, prompt_purpose: scene === 'chat' ? 'chat' : undefined, ticket_id: scene === 'work' ? 'ticket' : undefined },
  { ...session, purpose: undefined, formal_worker: scene === 'work' ? true : undefined })
  expect(output.output).toEqual({ reply: 'checked' })
  expect(seen).toHaveLength(3)
  const results = seen[2].messages.filter((message: any) => message.role === 'tool')
  expect(results.map((message: any) => message.tool_call_id)).toEqual(['read-1', 'read-2'])
  expect(JSON.parse(results[0].content)).toMatchObject({ isError: false, value: { text: 'one\r\n' } })
  expect(JSON.parse(results[1].content).isError).toBe(true)
  expect(JSON.stringify([seen, vi.mocked(session.event).mock.calls])).not.toMatch(/not-for-model|synthetic-secondary-provider-value/)
})

it('resumes an API peer answer with existing conversation context and no execution tools', async () => {
  const { session, config, signal } = fixture()
  const seen = await model(config, () => ({ content: '{"answer":"context only"}' }))
  const adapter = new ProviderReasoner({ apiKey: () => undefined })
  const output = await adapter.run('executor', '{}', {
    type: 'object', required: ['answer'], properties: { answer: { type: 'string' } }, additionalProperties: false,
  }, signal, { ...config, prompt_purpose: undefined, ticket_id: 'ticket' },
  { ...session, purpose: undefined, read_only: false, formal_worker: true, peer_answer: true, resumed_thread: 'existing',
    api_history: { thread: 'existing', messages: [{ role: 'user', content: 'prior input' }, { role: 'assistant', content: 'prior answer' }] } })
  expect(output).toMatchObject({ output: { answer: 'context only' }, thread_id: 'existing' })
  expect(seen).toHaveLength(1)
  expect(seen[0].tools ?? []).toEqual([])
  expect(seen[0].messages).toContainEqual({ role: 'assistant', content: 'prior answer' })
})

it.each(['chat', 'work'])('does not retain or rebind disabled text-model project actions for %s', async scene => {
  const { session, config, signal } = fixture(), host = clusterHost()
  cleanup.push(() => host.close())
  const group = { project_id: 'fixture-project', owner: 'local-owner' }
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get(group.project_id)!, working_directory: session.directory })
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', '["local_api:fixture"]')
  const scope: NativeSession = { ...session, purpose: undefined, formal_worker: scene === 'work' ? true : undefined }
  const bind = () => bindProjectCompatibility(host.store, group, scope, config, signal, [], () => signal.throwIfAborted())
  bind()
  const previous = scope.compatibility_read!
  expect(await previous.execute('project_read', read)).toMatchObject({ content: 'one\r\n' })
  vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '0')
  await expect(previous.execute('project_read', read)).rejects.toThrow()
  bind()
  expect(scope.compatibility_read).toBeUndefined()
})

it('distinguishes an actual empty line from an out-of-range line on the same file', async () => {
  const { probe } = fixture()
  const ask = (start_line: number) => probe.execute({ action: 'project_read', ...read, start_line })
  expect(await ask(2)).toMatchObject({ content: '\r\n', next_range: { start_line: 3 } })
  expect(await ask(3)).toMatchObject({ content: 'three', truncated: false })
  for (const line of [4, 500]) {
    const outside = await ask(line)
    expect(outside.error).toEqual(expect.any(String))
    expect(outside).not.toHaveProperty('content')
  }
})

it('rechecks a formal API grant between two read calls before returning more text', async () => {
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', '[]')
  const received: { success: boolean; text: boolean }[] = []
  let revoked = false
  const host = deliveryHost({ async run(_role, _input, _schema, signal, _config, session) {
    const thread_id = crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { turn_id })
    const tools = await AgentsTools.create(session!, signal)
    const readLine = async (offset: number) => {
      try {
        const result = await tools.execute('line-' + offset, 'read', { file_path: read.path, offset, limit: 1 })
        received.push({ success: !result.isError, text: JSON.stringify(result).includes('fixture-' + offset) })
      } catch { received.push({ success: false, text: false }) }
    }
    try {
      await readLine(1)
      host.store.cluster.grants.revoke(initial.grant!.id, new Date().toISOString())
      revoked = true
      await readLine(2)
    } finally { await tools.close() }
    return { thread_id, turn_id, output: { state: 'ready', summary: 'late result' } }
  } })
  cleanup.push(() => host.close())
  const { settings } = host
  settings.saveRuntime('provider_api', { expected_version: settings.runtime('provider_api').version,
    path: 'http://127.0.0.1:19999/v1', model: 'controlled', api_key_env: '' }, deliveryIdentity())
  const { id, version, ...agent } = settings.agents().find(row => row.id === 'executor')!
  settings.saveAgent(id, { ...agent, runtime: 'provider_api', model: 'controlled', expected_version: version }, deliveryIdentity())
  writeFileSync(join(host.directory, read.path), 'fixture-1\nfixture-2')
  const initial = host.prepare([{ id: 'inspect', title: '查阅', role: 'executor', acceptance: '复核记录', depends_on: [] }],
    undefined, ['native-read-only'])
  host.effects.start()
  await host.effects.idle()
  expect(revoked).toBe(true)
  expect(received).toEqual([{ success: true, text: true }, { success: false, text: false }])
  expect(host.engine.taskGroup(initial.task.id, 'local-owner').work_items[0]?.outcome).not.toBe('completed')
})
