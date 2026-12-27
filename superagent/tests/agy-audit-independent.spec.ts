/** Independent acceptance through the real task engine, SQLite, ACP adapter and MCP pipe.
 * Only the AGY child process is scripted. Its ACP and MCP frames can fail independently. */
import { afterEach, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { cleanupEnvironmentProcess, spawnEnvironment } from '../src/executor/adapters/environment-process.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import type { PlanStep } from '../src/cluster/model.ts'

vi.mock('../src/executor/adapters/environment-process.ts', () => ({ spawnEnvironment: vi.fn(), cleanupEnvironmentProcess: vi.fn() }))
vi.mock('../src/executor/adapters/agy-rule-cache.ts', () => ({
  acquireAgyRules: async () => ({ directory: process.cwd(), close() {} }),
}))
const hosts: ReturnType<typeof deliveryHost>[] = []
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.close()
  vi.resetAllMocks()
})

type Frame = Record<string, unknown>
type Channel = { update(value: Frame, thread?: string): void; call(name: string, args: Frame, thread?: string): Promise<string> }
type Run = { session: NativeSession; agent: string; thread: string; methods: string[]; calls: string[] }
type Inspect = (channel: Channel, run: Run, index: number) => Promise<string | void>
const step: PlanStep = { id: 'inspect', title: '读取合成文件', depends_on: [], acceptance: '核对合成结论', role: 'executor', write_paths: [] }
const verify: PlanStep = { id: 'verify', title: '独立复查', depends_on: [step.id], acceptance: '复核合成结论', role: 'verifier', write_paths: [] }
const marker = 'SYNTHETIC-PRIVATE-CONTENT'
const source = 'audit-fixture.txt'
const owner = 'local-owner'

function transport(run: Run, script: (channel: Channel) => Promise<string>, errors: unknown[]) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, exitCode: null })
  const send = (frame: Frame) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  let seq = 0, pipe: ReturnType<typeof connect> | undefined, lines: AsyncIterator<string>
  async function request(method: string, params: Frame) {
    const id = ++seq
    pipe!.write(JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n')
    const frame = JSON.parse((await lines.next()).value)
    if (frame.id !== id || frame.error) throw new Error('MCP request failed: ' + method)
    return frame.result
  }
  const channel: Channel = {
    update(update, sessionId = run.thread) { send({ method: 'session/update', params: { sessionId, update } }) },
    async call(name, args, thread = run.thread) {
      run.calls.push(name)
      const result = await request('tools/call', { name, arguments: args, _meta: { 'antigravity.google/conversation_id': thread,
        'antigravity.google/root_conversation_id': run.thread, progressToken: seq + 1 } })
      if (result.isError) throw new Error('Unexpected MCP execution failure: ' + name)
      return result.content[0].text
    },
  }
  async function processFrame({ id, method, params }: { id: number; method: string; params: any }) {
    run.methods.push(method)
    if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: {
      loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } },
    } } })
    if (method === 'session/new' || method === 'session/load') {
      if (params.mcpServers.length) {
        const server = params.mcpServers[0]
        expect(server.name).toBe('agents_read')
        pipe = connect(server.args.at(-1))
        lines = createInterface({ input: pipe })[Symbol.asyncIterator]()
        await request('initialize', { protocolVersion: '2025-03-26', capabilities: {} })
        const listing = await request('tools/list', {})
        expect(listing.tools.map((tool: Frame) => tool.name).sort()).toEqual(['project_find', 'project_list', 'project_search'])
      }
      if (method === 'session/load') expect(params.sessionId).toBe(run.thread)
      return send({ id, result: { sessionId: run.thread, modes: { availableModes: [{ id: 'plan' }, { id: 'default' }] } } })
    }
    if (method === 'session/prompt') {
      const text = await script(channel)
      channel.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
      return send({ id, result: { sessionId: run.thread, stopReason: 'end_turn' } })
    }
    return send({ id, result: {} })
  }
  stdin.on('data', data => {
    // A real child cannot dispatch an ACP response synchronously inside the host's stdin.write().
    queueMicrotask(() => void processFrame(JSON.parse(data.toString())).catch(error => { errors.push(error); child.emit('error', error) }))
  })
  vi.mocked(cleanupEnvironmentProcess).mockImplementationOnce(async target => { pipe?.destroy(); target.emit('close', 0) })
  return child as unknown as ReturnType<typeof spawnEnvironment>
}

function fixture(inspect: Inspect, review = false, writable = false) {
  const cli = new NativeCli('antigravity_cli', { binary: 'scripted-acp' })
  const runs: Run[] = [], errors: unknown[] = []
  const h = deliveryHost({ capabilities: cli.capabilities, async run(...args) {
    const session = args[5]!, agent = args[4]!.agent.id
    const row: Run = { session, agent, thread: session.resumed_thread ?? crypto.randomUUID(), methods: [], calls: [] }
    const index = runs.push(row) - 1
    vi.mocked(spawnEnvironment).mockImplementationOnce(() => transport(row, async channel => {
      const response = await inspect(channel, row, index)
      if (response) return response
      const report = { state: 'ready', summary: '合成资料已核对' }
      if (agent !== 'verifier') return JSON.stringify(report)
      const candidates = JSON.parse(args[1]).delivery_candidates
      expect(candidates).toHaveLength(1)
      const [{ id, sha256, report_text }] = candidates
      expect(report_text).toBe(report.summary)
      return JSON.stringify({ ...report, delivery: { files: [], checks: [{ artifact_id: id, sha256, status: 'passed',
        method: '独立读取项目资料和上游文本', evidence: '合成结论与原始资料一致，仅核对合成项目。' }] } })
    }, errors))
    return cli.run(...args)
  } })
  hosts.push(h)
  h.settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'fixture', api_key_env: '' }, deliveryIdentity())
  for (const agent of ['executor', 'verifier']) {
    const { id, version, ...profile } = h.settings.agents().find(row => row.id === agent)!
    h.settings.saveAgent(id, { ...profile, runtime: 'antigravity_cli', expected_version: version }, deliveryIdentity())
  }
  writeFileSync(join(h.directory, source), marker)
  const start = h.prepare(review ? [step, verify] : [writable ? { ...step, write_paths: ['edit.txt'] } : step],
    undefined, [writable ? 'native' : 'native-read-only'])
  const id = start.task.id, ticket = start.task.ticket_ids[0]!
  const attempts = () => h.store.tickets.get(ticket)!.assignments
  const detail = () => h.engine.taskGroup(id, owner)
  const audit = () => h.dispatcher.recovery(attempts()[0]!.id)
  const idle = async () => {
    await h.effects.idle()
    expect(errors).toEqual([])
    expect(readFileSync(join(h.directory, source), 'utf8')).toBe(marker)
  }
  return { ...h, runs, start, id, ticket, attempts, detail, audit, idle,
    async launch() { h.effects.start(); await idle() },
    resume: () => h.engine.autoResumeStalled(id, [ticket], '网络恢复后核对已有结果', deliveryIdentity()) }
}

const list = { path: '.' }
function first(name: string, args: Frame, id = name) {
  return { sessionUpdate: 'tool_call', toolCallId: id, kind: 'execute', status: 'in_progress', name: 'call_mcp_tool',
    rawInput: { ServerName: 'agents_read', ToolName: name, Arguments: args } }
}
function frame(toolCallId: string, status: string) { return { sessionUpdate: 'tool_call_update', toolCallId, status } }

async function hybrid({ call, update }: Channel, run: Run) {
  expect(run.session).toMatchObject({ formal_worker: true, read_only: true, agy_search: true })
  expect(run.session.native_delegation).toBeUndefined()
  for (const [name, args, needle] of [
    ['project_list', list, source], ['project_find', { path: '.', query: 'audit-fixture' }, source],
    ['project_search', { path: '.', query: 'SYNTHETIC-PRIVATE' }, marker],
  ] as const) {
    update(first(name, args))
    update(frame(name, 'pending'))
    update(frame(name, 'in_progress'))
    const output = await call(name, args)
    expect(output).toContain(needle)
    update({ ...frame(name, 'completed'), rawOutput: output, content: [{ type: 'content', content: { type: 'text', text: output } }] })
  }
  const path = join(run.session.directory, source)
  update({ sessionUpdate: 'tool_call', toolCallId: 'native', name: 'read_file', kind: 'read', status: 'in_progress',
    rawInput: { Path: path } })
  update({ ...frame('native', 'completed'), rawOutput: readFileSync(path, 'utf8') })
}

const clean = { tool_records_complete: true, submission: 'accepted', side_effects: 'none',
  audit: { readonly: 4, local: 0, unknown: 0, pending: 0 } }
it('records three MCP reads plus a native read, then stops for quota without requesting replay', async () => {
  const h = fixture(async (channel, run) => { await hybrid(channel, run); return 'Individual quota exceeded.' })
  await h.launch()
  expect(h.audit()).toMatchObject({ ...clean, error_class: 'quota' })
  await expect(h.resume()).rejects.toMatchObject({ code: 'not_transient' })
  expect(h.runs).toHaveLength(1)
  const events = h.detail().events.filter(row => row.type === 'native.native.tool').map(row => row.data)
  expect(events).toHaveLength(14)
  expect(events.filter(row => row.sessionUpdate === 'tool_call')).toHaveLength(4)
  expect(events.filter(row => row.sessionUpdate === 'tool_call_update' && row.status === 'completed')).toHaveLength(4)
  expect(events.every(row => row.assignment_id === h.attempts()[0]!.id && row.ticket_id === h.ticket)).toBe(true)
  expect(events.every(row => row.thread_id === h.runs[0]!.thread && row.turn_id === h.attempts()[0]!.native!.turn_id)).toBe(true)
  expect(events.filter(row => row.server === 'agents_read')).toHaveLength(12)
  expect(events.filter(row => row.status === 'completed').every(row => !!row.result_type)).toBe(true)
  expect(JSON.stringify(events)).not.toMatch(/SYNTHETIC-PRIVATE|rawInput|rawOutput|"content"|audit-fixture/)
})

it('resumes the original thread through the recovery gate after a network failure, without repeating completed reads', async () => {
  const h = fixture(async (channel, run, index) => {
    if (index === 0) { await hybrid(channel, run); return 'Network error' }
  })
  await h.launch()
  expect(h.audit()).toMatchObject({ ...clean, error_class: 'transient' })
  await h.resume()
  await h.idle()
  expect(h.attempts()).toHaveLength(2)
  expect(h.attempts()[1]?.native).toMatchObject({ resumption: 'confirmed', state: 'completed', thread_id: h.runs[0]!.thread })
  expect(h.runs.map(run => run.methods.filter(method => ['session/new', 'session/load', 'session/prompt'].includes(method))))
    .toEqual([['session/new', 'session/prompt'], ['session/load', 'session/prompt']])
  expect(h.runs.flatMap(run => run.calls)).toEqual(['project_list', 'project_find', 'project_search'])
  expect(h.detail().events.filter(row => row.type === 'execution.auto_resumed')).toHaveLength(1)
}, 15000)

it('accepts independent MCP checks on the exact producer revision with overlapping ACP call IDs across attempts', async () => {
  const h = fixture(hybrid, true)
  await h.launch()
  expect(h.runs.map(run => run.agent)).toEqual(['executor', 'verifier'])
  expect(h.runs[1]!.thread).not.toBe(h.runs[0]!.thread)
  const result = h.detail()
  expect(result.delivery?.receipts).toHaveLength(1)
  expect(result.delivery!.receipts![0]!.review_reason).toBeUndefined()
  expect(result.delivery!.checks).toMatchObject([{ status: 'passed', agent_id: 'verifier', sha256: result.delivery!.artifacts[0]!.sha256 }])
  expect(decideDelivery(h, h.id).task.stage).toBe('completed')
})

const damage = ['missing-end', 'missing-output', 'wrong-output', 'wrong-id', 'duplicate-end', 'wrong-thread', 'foreign-server',
  'forged-pair', 'switched-name', 'mismatched-arguments', 'foreign-mcp-thread', 'no-acp'] as const
async function damaged({ update, call }: Channel, mode: typeof damage[number]) {
  const name = 'project_list', start = first(name, list)
  if (mode === 'foreign-server') start.rawInput.ServerName = 'other_server'
  if (mode !== 'no-acp') update(start, mode === 'wrong-thread' ? 'some-other-thread' : undefined)
  if (mode === 'wrong-thread' || mode === 'foreign-server') return
  let rawOutput = '{"synthetic":true}'
  if (mode !== 'forged-pair') {
    try { rawOutput = await call(name, mode === 'mismatched-arguments' ? { path: './' } : list,
      mode === 'foreign-mcp-thread' ? 'another-conversation' : undefined) }
    catch (error) {
      // The adapter may stop the request before dispatch when there is no matching ACP start.
      if (mode !== 'no-acp' && mode !== 'mismatched-arguments' && mode !== 'foreign-mcp-thread') throw error
      return
    }
  }
  if (mode === 'missing-end' || mode === 'no-acp') return
  const end = { ...frame(mode === 'wrong-id' ? 'foreign' : name, 'completed'),
    rawOutput: mode === 'missing-output' ? undefined : mode === 'wrong-output' ? 'different data' : rawOutput }
  if (mode === 'switched-name') Object.assign(end, { rawInput: { ...start.rawInput, ToolName: 'project_search' } })
  update(end)
  if (mode === 'duplicate-end') update(end)
}

it.each(damage)('refuses automatic recovery with damaged ACP/MCP evidence (%s)', async mode => {
  const h = fixture(async channel => {
    // Establish provider acceptance independently even if the invalid tool event is rejected before emission.
    channel.update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '核查中' } })
    await damaged(channel, mode)
    return 'Network error'
  })
  await h.launch()
  expect(h.audit()).toMatchObject({ side_effects: 'external_or_unknown' })
  expect(h.engine.canAutoResumeStalled(h.id, [h.ticket], owner)).toBe(false)
  await expect(h.resume()).rejects.toMatchObject({ code: 'unsafe_replay' })
  expect(h.attempts()).toHaveLength(1)
})

it.each(['producer', 'verifier'])('blocks a claimed pass when a %s fabricates a call on a listed but unused MCP server', async actor => {
  const h = fixture(async (channel, run) => {
    if ((run.agent === 'verifier') === (actor === 'verifier')) await damaged(channel, 'forged-pair')
    else await hybrid(channel, run)
  }, true)
  await h.launch()
  expect(h.runs.map(row => row.agent)).toContain(actor === 'verifier' ? 'verifier' : 'executor')
  expect(() => decideDelivery(h, h.id)).toThrow()
  expect(h.detail().delivery?.manifest).toBeUndefined()
})

it.each(['read_file', 'project_list'])('preserves unverified MCP provenance after filtering a writable worker’s %s event', async name => {
  const h = fixture(async ({ update }, run) => {
    expect(run.session.agy_lookup).toBeUndefined()
    update({ sessionUpdate: 'tool_call', toolCallId: 'unbound', name, kind: 'read', status: 'in_progress',
      rawInput: { ServerName: 'foreign', ToolName: name, Arguments: { path: marker } } })
    update({ ...frame('unbound', 'completed'), rawOutput: marker })
    return 'Network error'
  }, false, true)
  await h.launch()
  expect(h.audit()).toMatchObject({ side_effects: 'external_or_unknown', audit: { readonly: 0 } })
  expect(h.engine.canAutoResumeStalled(h.id, [h.ticket], owner)).toBe(false)
  expect(JSON.stringify(h.detail().events.filter(row => row.type === 'native.native.tool'))).not.toContain(marker)
})

it.each(['edit', 'command'])('preserves existing side-effect checks for a writable AGY %s outside the hybrid scope', async kind => {
  const edit = kind === 'edit'
  const h = fixture(async ({ update }, run) => {
    expect(run.session.read_only).toBe(false)
    expect(run.session.agy_lookup).toBeUndefined()
    const path = join(run.session.directory, 'edit.txt')
    update({ sessionUpdate: 'tool_call', name: edit ? 'edit_file' : 'run_command', kind: edit ? 'edit' : 'execute',
      toolCallId: 'project_list', status: 'in_progress', rawInput: edit ? { TargetFile: path } : { CommandLine: 'project_list' } })
    if (edit) writeFileSync(path, 'simulated edit')
    update(frame('project_list', 'completed'))
    return 'Network error'
  }, false, true)
  await h.launch()
  expect(h.audit()).toMatchObject({ tool_records_complete: true, side_effects: edit ? 'local_verifiable' : 'external_or_unknown',
    audit: { readonly: 0, local: +edit, unknown: +!edit, verified_files: +edit } })
  if (edit) {
    writeFileSync(join(h.directory, 'edit.txt'), 'subsequent change')
    expect(h.audit()?.side_effects).toBe('external_or_unknown')
  }
  expect(h.engine.canAutoResumeStalled(h.id, [h.ticket], owner)).toBe(false)
})

it.each(['cancel', 'revoke'])('prevents stale tools and results after %s during an active read', async mode => {
  let withdraw!: () => void
  let denied = false
  const h = fixture(async ({ update, call }, run) => {
    const name = 'project_list'
    update(first(name, list))
    const rawOutput = await call(name, list)
    withdraw()
    try { await run.session.agy_lookup!.execute('project_find', { path: '.', query: source }, run.thread) }
    catch { denied = true }
    update({ ...frame(name, 'completed'), rawOutput })
  })
  withdraw = () => {
    if (mode === 'cancel') h.engine.stopTaskGroup(h.id, { expected_version: h.detail().task.version }, deliveryIdentity())
    else h.store.cluster.grants.revoke(h.start.grant!.id, new Date().toISOString())
  }
  await h.launch()
  expect(denied).toBe(true)
  expect(h.attempts()[0]!.native?.state).not.toBe('completed')
  expect(h.detail().delivery?.artifacts ?? []).toHaveLength(0)
  expect(h.engine.canAutoResumeStalled(h.id, [h.ticket], owner)).toBe(false)
})

it('isolates a reassigned ticket from the first worker and its late receipt with a reused ACP ID', async () => {
  const h = fixture(hybrid)
  await h.launch()
  const done = decideDelivery(h, h.id), previous = h.runs[0]!
  const { id: _id, version: _version, ...profile } = h.settings.agents().find(agent => agent.id === 'executor')!
  const replacement = h.settings.saveAgent(undefined, { ...profile, name: '复核成员' }, deliveryIdentity())
  const revision = h.engine.saveTaskPlan(h.id, { expected_version: done.task.version, steps: [{ ...step, agent_id: replacement.id }],
    revision_request: { base_hash: done.plan!.hash, reason: '由新成员独立核查', links: [],
      actions: [{ step_id: step.id, action: 'modify', session: 'prefer_resume' }] } }, deliveryIdentity())
  const current = h.engine.approveTaskStage(h.id, { expected_version: revision.task.version, stage: 'plan', decision: 'approve',
    target_hash: revision.pending_plan!.hash, execution_hash: revision.pending_envelope!.hash }, deliveryIdentity())
  await h.idle()
  const next = current.task.ticket_ids[0]!, before = h.store.tickets.get(next)
  expect(next).not.toBe(h.ticket)
  expect(h.runs.map(row => row.agent)).toEqual(['executor', replacement.id])
  expect(h.runs[1]!.thread).not.toBe(previous.thread)
  await expect(previous.session.agy_lookup!.execute('project_list', list, previous.thread)).rejects.toThrow()
  previous.session.event('native.tool', { ...frame('project_list', 'completed'), name: 'project_list',
    server: 'agents_read', kind: 'execute', assignment_id: before!.assignments[0]!.id }, previous.thread)
  expect(h.store.tickets.get(next)).toEqual(before)
  const events = h.detail().events.filter(row => row.type === 'native.native.tool' && row.data.ticket_id === next)
  expect(events).toHaveLength(14)
  expect(events.every(row => row.data.assignment_id === before!.assignments[0]!.id)).toBe(true)
})
