import { afterEach, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { renderToStaticMarkup } from 'react-dom/server'
import { NativeChildren } from '../src/client/native-children.tsx'
import type { ClusterEvent } from '../src/cluster/model.ts'
import { projectRepeatedContext } from '../src/cluster/prompt-references.ts'
import { prepareContextDelta } from '../src/cluster/native-context-delta.ts'
import { routeInvestigation } from '../src/cluster/investigation-routing.ts'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import { meteredReasoner, tokenUsage } from '../src/cluster/token-usage.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import { enableRuntimePool } from '../src/cluster/runtime-pool.ts'
import { NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { HarnessTools } from '../src/executor/adapters/dsh-runtime.ts'
import { agyTools } from '../src/executor/adapters/agy-tool-policy.ts'
import { openInvestigationMcp } from '../src/executor/adapters/investigation-mcp.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { DshReasoner } from '../src/executor/adapters/dsh-reasoner.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { agyNative } from '../src/executor/adapters/agy-native.ts'
import { observeTools } from '../src/executor/tool-audit.ts'
import { delegationPolicy } from '../src/cluster/native-delegation.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })
function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'agents-native-tools-'))
  cleanup.push(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(directory, 'entry.txt'), 'HEAD\nTAIL-27')
  const host = clusterHost(), abort = new AbortController()
  cleanup.push(host.close, () => abort.abort())
  const { signal } = abort
  const settings = new ClusterSettings(host.store)
  const config = { ...settings.reasoning(settings.agents()[0]!), task_id: 'scope', input_id: 'i' }
  const base: NativeSession = { directory, purpose: 'master_readonly', read_only: true, network_access: false,
    no_subagents: true, permission_mode: 'ask', event: vi.fn(), request: async () => ({ decision: 'decline' }) }
  const probe = new PlanningProbe(directory, () => {}, signal, [], file => host.store.cluster.attachments.importProject(file, 'scope', 'local-owner'))
  const route = routeInvestigation(true, config, base, probe)
  return { ...host, config, signal, abort, session: route.session!, route }
}
const read = { path: 'entry.txt', start_line: 2, lines: 1 }

it('does not turn a provider failure into a new submission or use a denied output as a delivery receipt', async () => {
  const { store, session, signal, config } = setup()
  const pool = enableRuntimePool(store, 0, 0)
  try {
    const unavailable = new NativeSessionUnavailable('unrelated')
    const failed = vi.fn(async () => { throw unavailable })
    const scope = 'scope:master'
    const cli = persistentReasoner(store, scope, { run: failed })
    await expect(cli.run('analyst', '{}', {}, signal, { ...config, agent: { ...config.agent, runtime: 'codex_app_server' } }, session))
      .rejects.toBe(unavailable)
    expect(failed).toHaveBeenCalledTimes(1)
    const inputs: string[] = []
    const adapter = persistentReasoner(store, scope, { async run(_role, input) {
      inputs.push(input)
      return { thread_id: 'thread', turn_id: 'turn', output: {}, ...inputs.length === 1 ? { native_output: false as const } : {} }
    } })
    for (let i = 0; i < 3; i++) await adapter.run('analyst', '{"project":{"id":"same"}}', {}, signal,
      { ...config, agent: { ...config.agent, runtime: 'antigravity_cli' } }, session)
    expect(inputs.map(text => JSON.parse(text).project?.id)).toEqual(['same', 'same', undefined])
  } finally { await pool.close() }
})

it('pairs an obsolete snapshot version with the original AGY MCP request and keeps its final reply', async () => {
  const { session, signal } = setup()
  for (let i = 0; i < 8; i++) expect(await session.investigation_tools!.execute('project_list', { path: '.' }))
    .toEqual({ error: 'investigation_denied' })
  const events: Record<string, unknown>[] = []
  const result = await agyNative('inspect', { type: 'object', properties: { marker: { type: 'string' } } }, signal, undefined,
    { ...session, event(type, data) { if (type === 'native.tool') events.push(data) } },
    { directory: session.directory, binary: process.execPath, prefix: [resolve('tests/fixtures/agy-investigation.mjs'), 'obsolete'], timeout_ms: 15000 })
  expect(result.output).toContain('version-reported')
  expect(events.at(-1)).toMatchObject({ name: 'project_snapshot', status: 'failed', result_type: 'error' })
  expect(session.investigation_tools!.receipts!()).toMatchObject([{ action: 'project_snapshot', result: { error: 'project_version_changed' } }])
})

it.each(['ok', 'foreign', 'write', 'worker', 'project_list', 'project_find', 'project_search', 'project_read'])('verifies the AGY ACP server and function identity before accepting a snapshot (%s)', async scenario => {
  const { session, signal } = setup()
  const events: unknown[] = []
  const live = observeTools('attempt'), copy = observeTools('attempt'), previous = observeTools('previous')
  const worker = scenario === 'worker'
  const result = agyNative('inspect', { type: 'object', properties: { marker: { type: 'string' } } }, signal, undefined, {
    ...session, scope_id: 'attempt', event: (type, data) => {
      live.event(type, data)
      copy.event(type, structuredClone(data))
      previous.event(type, data)
      if (type === 'native.tool') events.push(data)
    },
    ...worker ? { purpose: undefined, formal_worker: true, delegation_policy: delegationPolicy('antigravity_cli', true),
      no_subagents: undefined, investigation_tools: undefined } : {},
  }, { directory: session.directory, binary: process.execPath, prefix: [resolve('tests/fixtures/agy-investigation.mjs'), scenario], timeout_ms: 15000 })
  if (scenario !== 'ok' && !worker) await expect(result).rejects.toThrow('超出当前授权范围')
  else expect((await result).output).toContain(worker ? 'scoped-worker' : 'snapshot-verified')
  expect(session.investigation_tools?.receipts?.()).toHaveLength(scenario === 'ok' ? 1 : 0)
  expect(JSON.stringify(events)).not.toMatch(/TAIL-27|entry.txt|rawInput|rawOutput/)
  const audit = (tools: typeof live) => tools.finish({} as never, [], { scope_id: 'attempt', files: [], partial: false })
  if (scenario === 'ok') {
    expect(events).toEqual([
      expect.objectContaining({ sessionUpdate: 'tool_call', toolCallId: 'm1', name: 'project_snapshot', server: 'agents_read', status: 'pending' }),
      expect.objectContaining({ sessionUpdate: 'tool_call_update', toolCallId: 'm1', name: 'project_snapshot', server: 'agents_read',
        thread_id: 'agy-investigation', turn_id: expect.any(String), status: 'completed', result_type: 'success' }),
    ])
    // A genuine snapshot is auditable, but creates an archive entry, so it is not a pure read.
    expect(audit(live)).toMatchObject({ complete: true, unsafe: true, audit: { readonly: 0, unknown: 1 } })
    for (const other of [copy, previous])
      expect(audit(other)).toMatchObject({ complete: false, unsafe: true, audit: { readonly: 0, unknown: 1 } })
  } else if (!worker) expect(audit(live)).toMatchObject({ complete: false, unsafe: true, audit: { readonly: 0 } })
}, 20000)

it.each(['new', 'load', 'never', 'exit', 'cancel'])('waits for AGY MCP discovery before submitting the first prompt (%s)', async scenario => {
  const { session, signal, abort } = setup()
  const submission = vi.fn()
  const delayed = ['new', 'load'].includes(scenario)
  const result = agyNative('inspect', {}, signal, undefined, {
    ...session, submission, ...(scenario === 'load' ? { resumed_thread: 'agy-investigation' } : {}),
    event(type) {
      if (scenario === 'cancel' && type === 'session.permissions') setTimeout(() => abort.abort(), 50)
    },
  }, { directory: session.directory, binary: process.execPath,
    prefix: [resolve('tests/fixtures/agy-investigation.mjs'), 'list-' + (delayed ? 'late' : scenario)],
    startup_timeout_ms: scenario === 'never' ? 2200 : 10000, timeout_ms: 15000 })
  if (delayed) {
    expect((await result).output).toContain('snapshot-verified')
    expect(submission).toHaveBeenCalledWith('sending')
  } else {
    const reason = scenario === 'never' ? '未确认加载本次调查工具' : scenario === 'exit' ? '提前退出' : '已取消'
    await expect(result).rejects.toThrow(reason)
    expect(submission).not.toHaveBeenCalledWith('sending')
  }
  expect(session.investigation_tools?.receipts?.()).toHaveLength(delayed ? 1 : 0)
}, 10000)

it('loads only native file tools in the actual DSH registry and rejects the four legacy project actions', async () => {
  const { session, signal, config } = setup()
  const route = routeInvestigation(true, { ...config, agent: { ...config.agent, runtime: 'dsh' } },
    { ...session, no_subagents: true, permission_mode: 'ask', assertWork: () => signal.throwIfAborted() },
    new PlanningProbe(session.directory, () => {}, signal))
  const tools = await HarnessTools.create(route.session!, signal)
  try {
    const names = ['glob', 'grep', 'read']
    expect(tools.ctx.tools.schemas().map(t => t.name).sort()).toEqual(names)
    expect(tools.schemas().map(t => t.name).sort()).toEqual(names)
    const result = await tools.execute('read', 'read', { file_path: 'entry.txt', offset: 2, limit: 1 })
    expect(result.isError, JSON.stringify(result)).toBeFalsy()
    expect(JSON.stringify(result)).toContain('TAIL-27')
    expect((await tools.execute('out', 'read', { file_path: '../entry.txt' })).isError).toBe(true)
    for (const name of ['project_find', 'project_list', 'project_read', 'project_search'])
      expect((await tools.execute(name, name, read)).isError).toBe(true)
  } finally { await tools.close() }
})

it('uses a single scoped stdio relay, requires binding, rejects repeats and unregistered tools, and stops at cancellation', async () => {
  const { session, signal, abort } = setup()
  expect(agyTools(session)).toEqual(['finish'])
  expect(new NativeCli('claude_cli').capabilities.investigation).toBe(true)
  expect(new AgyReasoner().capabilities.investigation).toBe(true)
  expect(new DshReasoner({ apiKey: () => undefined }).capabilities.investigation).toBe(true)
  const bridge = (await openInvestigationMcp(session, signal))!
  const child = spawn(bridge.config.command, bridge.config.args, { windowsHide: true, stdio: 'pipe' })
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const rpc = async (id: number, method: string, params: object = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    return JSON.parse((await replies.next()).value!)
  }
  const call = { name: 'project_snapshot', arguments: { path: read.path } }
  try {
    expect((await rpc(1, 'initialize', { protocolVersion: '2025-06-18' })).result.capabilities).toHaveProperty('tools')
    const listed = await rpc(2, 'tools/list')
    expect(listed.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(['project_snapshot'])
    expect((await rpc(3, 'tools/call', call)).error).toBeTruthy()
    bridge.bind('thread')
    expect(() => bridge.bind('other')).toThrow()
    expect((await rpc(4, 'tools/call', call)).result.content[0].text).toContain('entry.txt')
    expect((await rpc(4, 'tools/call', call)).error).toBeTruthy()
    for (const [index, name] of ['write', 'read_file', 'delegate_agent', 'planning_web_search', 'project_list', 'project_read', 'project_search', 'project_find'].entries())
      expect((await rpc(5 + index, 'tools/call', { ...call, name })).error).toBeTruthy()
    abort.abort()
    await closed
    expect(child.exitCode).toBe(0)
  } finally { bridge.close(); if (child.exitCode === null) child.kill() }
})

it('projects only the promoted user row across chunks, retains same-text neighbours and refuses partial or revised inputs', () => {
  const goal = 'identical'.repeat(2000)
  const source = { conversation_id: 'chat', goal_source: { message_id: 'm', index: 2 },
    messages: [{ role: 'user', text: goal }, { role: 'assistant', text: goal }, { role: 'user', text: goal }, { role: 'user', text: 'later instruction' }] }
  const text = JSON.stringify(source)
  const recent = [0, 12000].map((offset, i) => ({ kind: 'conversation.context', key: 'source-conversation:' + offset, seq: i + 1,
    content: text.slice(offset, i ? undefined : 12000) }))
  for (const packet of [{ goal: goal + ' ', memory: { recent } }, { goal, memory: { recent: recent.slice(0, 1) } }])
    expect(projectRepeatedContext(packet)).toBe(false)
  const packet = structuredClone({ goal, memory: { recent } })
  expect(projectRepeatedContext(packet)).toBe(true)
  expect(JSON.parse(packet.memory.recent[0]!.content).messages).toEqual([source.messages[0], source.messages[1],
    { role: 'user', text_from: 'goal' }, source.messages[3]])
  expect(packet.memory.recent[1]).toMatchObject({ part_of_seq: 1, content: '' })
  expect(recent.map(row => row.content).join('')).toBe(text)
  const stable = { project: { name: 'p' }, investigation_capability: { functions: ['project_list'] }, network_access: true }
  const previous = prepareContextDelta(stable, undefined, 'input')
  const next = { ...stable, network_access: false }
  prepareContextDelta(next, previous, 'input')
  expect(next).toEqual({ network_access: false })
  const withdrawn = { network_access: false }
  prepareContextDelta(withdrawn, previous, 'input')
  expect(withdrawn).toMatchObject({ native_context_delta: { cleared_fields: ['/project', '/investigation_capability'] } })
})

it('separates tool receipts, model requests, new inputs, zero cache and unknown historical counters', async () => {
  const { store, session, config, signal } = setup()
  const adapter = meteredReasoner(store, { async run(_role, _input, _schema, _signal, c, s) {
    for (const status of ['started', 'completed', 'completed']) s!.event('native.tool', { call_id: 'one', status })
    for (const id of ['r1', 'r1', 'r2']) c!.on_token_usage!({ id, kind: 'request', new_user_inputs: id === 'r1' ? 1 : 0,
      counts: { input_tokens: 4, cached_input_tokens: 0, output_tokens: 1, total_tokens: 5 } })
    return { thread_id: 'thread', turn_id: 't', output: {} }
  } })
  await adapter.run('analyst', '{}', {}, signal, config, session)
  const report = tokenUsage(store, undefined, { task_id: config.task_id })
  expect(report.cumulative).toEqual({ input_tokens: 8, cached_input_tokens: 0, output_tokens: 2, total_tokens: 10 })
  expect(report.telemetry?.metrics).toMatchObject({ new_user_inputs: 1, tool_calls: 1, model_requests: 2, first_ms: expect.any(Number), elapsed_ms: expect.any(Number) })
  const [key] = store.keys('cluster-token-call:')
  const original = store.get<Record<string, unknown>>(key!)!
  store.set(key!, { ...original, metrics: undefined })
  expect(tokenUsage(store, undefined, { task_id: config.task_id }).telemetry?.metrics).toEqual({
    new_user_inputs: null, tool_calls: null, model_requests: null, first_ms: null, elapsed_ms: null })
})

it('renders one expandable child per attempt and keeps progress, usage and duplicate completions out of the count', () => {
  const event = (seq: number, assignment_id: string, status: string): ClusterEvent => ({
    type: 'native.child', seq, task_group_id: 'task', version: 1, at: '2026-12-26T00:00:00Z', data: {
    agent_id: 'member', runtime: 'codex_app_server', scope_id: 'task', assignment_id, parent: 'p', child: 'c', status,
    tool_id: 'call', tool: 'project_list', usage: { total_tokens: 8 }, arguments: 'do-not-display',
  } })
  const html = renderToStaticMarkup(<NativeChildren events={[event(1, 'a', 'running'), event(2, 'a', 'completed'),
    event(3, 'a', 'completed'), event(4, 'b', 'unknown')]} />)
  expect(html).toContain('原生子运行（2）')
  expect(html).toContain('退出未确认')
  expect(html).toContain('工具回执（1）')
  expect(html).not.toContain('do-not-display')
})
