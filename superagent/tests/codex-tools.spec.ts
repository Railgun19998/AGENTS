import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import { EphemeralLeaseMiss, NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import type { InvestigationTools } from '../src/cluster/investigation-tools.ts'
import { codexCalls, codexTools } from '../src/executor/adapters/codex-tools.ts'

const directories: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function harness(scenario: string) {
  const directory = mkdtempSync(join(tmpdir(), 'agents-codex-tools-'))
  directories.push(directory)
  const reasoner = new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/codex-tools-server.mjs'), scenario], timeout_ms: 9000 })
  const abort = new AbortController()
  const execute = vi.fn<InvestigationTools['execute']>(async (_name, args) => ({ value: (args as any).path + '-checked' }))
  const confirm = vi.fn<NonNullable<InvestigationTools['confirm']>>()
  const tools: InvestigationTools = { identity: 'fixture',
    definitions: [{ name: 'project_snapshot', description: 'guarded snapshot',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } }],
    execute, confirm, child() { return { ...tools } } }
  const session: NativeSession = {
    directory, no_subagents: true, permission_mode: 'ask', network_access: false, event: vi.fn(), request: vi.fn(async () => ({ decision: 'decline' })),
    ...(scenario.startsWith('formal') ? { formal_worker: true, read_only: false } : { read_only: true, purpose: 'master_readonly', investigation_tools: tools }),
  }
  const configuration = { runtime: { version: 1, path: '', model: 'fixture-model', api_key_env: '' },
    agent: { id: 'researcher', version: 1, role: 'researcher' as const, name: '研究', description: '', runtime: 'codex_app_server' as const,
      model: 'fixture-model', enabled: true, agent_md: '', skills: [], prompts: [] }, on_token_usage: vi.fn() }
  return { directory, execute, confirm, session, tools, configuration, abort, reasoner,
    run: () => reasoner.run('researcher', 'self', {}, abort.signal, configuration, session) }
}

it.each(['answer', 'cancel'])('adds a scoped question while preserving Codex isolated tools (%s)', async mode => {
  const h = harness('question-' + mode)
  const ask_user = vi.fn(async () => {
    if (mode === 'cancel') {
      h.abort.abort()
      await new Promise(() => {})
    }
    return { answers: { plan: ['Only P6'] } }
  })
  const action = h.reasoner.run('orchestrator', 'Plan', {}, h.abort.signal,
    { ...h.configuration, ask_user, prompt_purpose: 'plan' }, h.session)
  if (mode === 'cancel') await expect(action).rejects.toThrow('取消')
  else await expect(action).resolves.toMatchObject({ output: { summary: 'Only P6' } })
  expect(ask_user).toHaveBeenCalledExactlyOnceWith([{ id: 'plan', question: 'Which project scope?' }])
  expect(h.execute).not.toHaveBeenCalled()
  expect(h.session.request).not.toHaveBeenCalled()
  expect(h.tools.definitions.map(t => t.name)).toEqual(['project_snapshot'])
})
it('advertises only scoped evidence functions and rejects injected delegation definitions', () => {
  const h = harness('investigate')
  expect(h.reasoner.capabilities).not.toHaveProperty('native_delegation')
  expect([...codexTools(h.session).names]).toEqual(['project_snapshot'])
  expect(codexTools(harness('formal').session).dynamicTools).toEqual([])
  h.tools.definitions.push({ ...h.tools.definitions[0]!, name: 'delegate_agent' })
  expect(() => codexTools(h.session)).toThrow('动态工具名称冲突')
})
it.each(['project_list', 'project_find', 'project_search', 'project_read', 'readonly_command'])('refuses stale Codex dynamic tool %s before dispatch', name => {
  const h = harness('investigate')
  h.tools.definitions.push({ ...h.tools.definitions[0]!, name })
  expect(() => codexTools(h.session)).toThrow('动态工具名称冲突')
  expect(h.execute).not.toHaveBeenCalled()
})

function commandHarness(mode: string) {
  const h = harness('command-' + mode)
  const close = vi.fn(), command = vi.fn((_text: string) => ({
    executable: process.execPath, args: ['APPROVED'], powershell: 'NEVER_SEND', close,
  }))
  h.session.readonly_commands = true
  h.session.assertWork = vi.fn()
  h.session.investigation_tools = { ...h.tools, command }
  const run = () => h.reasoner.run('orchestrator', 'Plan', {}, h.abort.signal,
    { ...h.configuration, prompt_purpose: 'plan' }, h.session)
  return { ...h, close, command, run }
}

const windows = it.runIf(process.platform === 'win32')
windows.each(['repeated', 'stronger'])('runs only the approved argv in the verified App Server sandbox (%s)', async mode => {
  const h = commandHarness(mode)
  const starting = h.session.submission = vi.fn()
  expect((await h.run()).output).toEqual({ summary: 'verified' })
  expect(h.command).toHaveBeenCalledExactlyOnceWith('Get-Location')
  expect(h.close).toHaveBeenCalledTimes(1)
  expect(h.execute).not.toHaveBeenCalled()
  expect(h.session.request).not.toHaveBeenCalled()
  expect(JSON.stringify(vi.mocked(h.session.event).mock.calls)).not.toMatch(/Get-Location|APPROVED|RECEIVED|NEVER_SEND/)
  expect(starting.mock.calls.map(args => args[0])).toEqual(['starting', 'sending', 'accepted'])
})
windows.each(['off', 'downgrade'])('blocks an unattested or weakened Windows sandbox before starting a thread (%s)', async mode => {
  const h = commandHarness(mode)
  await expect(h.run()).rejects.toThrow(/只读沙箱/)
  expect(h.command).not.toHaveBeenCalled()
  expect(h.session.event).not.toHaveBeenCalled()
})
windows.each(['unknown', 'missing', 'unfinished', 'revoked', 'cancel'])('blocks unconfirmed, revoked and interrupted native command delivery (%s)', async mode => {
  const h = commandHarness(mode)
  if (mode === 'revoked') h.close.mockImplementation(() => { delete h.session.readonly_commands })
  if (mode === 'cancel') h.session.event = (method) => {
    if (method === 'item/agentMessage/delta') h.abort.abort()
  }
  await expect(h.run()).rejects.toThrow(/工具回执|未收取|动态工具受阻|请求已取消/)
  expect(h.close).toHaveBeenCalledTimes(1)
  expect(h.execute).not.toHaveBeenCalled()
})
windows('rejects extra command arguments before authorization and never selects a host file operation', async () => {
  const h = commandHarness('malformed')
  expect((await h.run()).output).toEqual({ summary: 'readonly_command_denied' })
  expect(h.command).not.toHaveBeenCalled()
  expect(h.execute).not.toHaveBeenCalled()
})
windows('does not reuse a stale read command after the scope or purpose is changed', async () => {
  const h = commandHarness('repeated')
  expect(codexTools(h.session).names.has('readonly_command')).toBe(true)
  for (const override of [{ readonly_commands: undefined }, { assertWork: undefined }, { no_subagents: false }, { formal_worker: true as const },
    { permission_mode: 'full' as const }, { investigation_tools: h.tools }, { purpose: undefined }])
    expect(codexTools({ ...h.session, ...override }).names.has('readonly_command')).toBe(false)
  await expect(h.reasoner.run('researcher', 'Plan', {}, h.abort.signal, { ...h.configuration, prompt_purpose: 'chat' }, h.session))
    .rejects.toThrow('未获本轮授权')
  expect(h.command).not.toHaveBeenCalled()
})
windows.each(['65536\n', '55357\n', '0\n', '92,70', 'X\n'])('rejects malformed or incomplete encoded name records (%j)', async stdout => {
  const h = commandHarness('encoding')
  const command = () => ({ ...h.command('Get-Location'), transport: 'utf16-codes' as const })
  h.session.investigation_tools = { ...h.tools, command }
  const ledger = codexCalls(codexTools(h.session))
  const exec = async () => ({ stdout, stderr: '', exitCode: 0 })
  await expect(ledger.call({ tool: 'readonly_command', callId: 'a', arguments: { command: 'Get-Location' } },
    { session: h.session, parent: 'p', signal: h.abort.signal, exec })).rejects.toThrow('只读命令传输')
  expect(h.close).toHaveBeenCalledTimes(1)
})
it.each(['formal', 'investigate'])('ignores stale delegation callbacks without disturbing %s tools', async scenario => {
  const h = harness(scenario)
  const reserve = vi.fn(), child = vi.fn()
  Object.assign(h.session, { native_delegation: {
    policy: { version: 1, enabled: true, max_depth: 1, max_children: 2, read_only: true }, reserve },
    child_investigation_tools: child })
  const result = await h.run()
  expect(result.output).toEqual({ summary: scenario === 'formal' ? 'ready' : 'self-checked' })
  expect(reserve).not.toHaveBeenCalled()
  expect(child).not.toHaveBeenCalled()
})
it.each(['formal-stale', 'investigate-stale'])('rejects an obsolete delegation request before any dispatch (%s)', async scenario => {
  const h = harness(scenario)
  if (scenario === 'formal-stale') h.session.resumed_thread = 'formal-thread'
  await expect(h.run()).rejects.toThrow(/动态工具未授权|隔离调查出现未获授权/)
  expect(h.execute).not.toHaveBeenCalled()
  expect(h.session.request).not.toHaveBeenCalled()
  expect(vi.mocked(h.session.event).mock.calls.filter(([type]) => type === 'session.started')).toHaveLength(1)
})
it('resumes a formal thread without registering a delegation function', async () => {
  const h = harness('formal')
  h.session.resumed_thread = (await h.run()).thread_id
  const result = await h.run()
  expect(result.thread_id).toBe(h.session.resumed_thread)
  expect(result.output).toEqual({ summary: 'ready' })
})
it('cancels an in-flight investigation without starting another process', async () => {
  const h = harness('cancel')
  h.session.event = vi.fn(type => { if (type === 'session.turn') h.abort.abort() })
  await expect(h.run()).rejects.toThrow('取消')
  expect(vi.mocked(h.session.event).mock.calls.filter(([type]) => type === 'session.started')).toHaveLength(1)
  expect(h.execute).not.toHaveBeenCalled()
})
it('cannot restore ephemeral investigation state from disk or a replacement process', async () => {
  const h = harness('cold')
  h.session.resumed_thread = 'stale'
  const failure = h.run()
  await expect(failure).rejects.toBeInstanceOf(EphemeralLeaseMiss)
  await expect(failure).rejects.not.toBeInstanceOf(NativeSessionUnavailable)
  expect(h.session.event).not.toHaveBeenCalled()
  expect(h.execute).not.toHaveBeenCalled()
})
it('executes a duplicate function call once and confirms the exact recipient', async () => {
  const h = harness('repeated'), result = await h.run()
  expect(result.output).toEqual({ summary: 'self-checked' })
  expect(h.execute).toHaveBeenCalledExactlyOnceWith('project_snapshot', { path: 'self' }, result.thread_id)
  expect(h.confirm).toHaveBeenCalledWith(result.thread_id)
})
it.each(['no-isolation', 'foreign', 'conflict', 'fabricated', 'blocked-subAgentActivity', 'blocked-collabAgentToolCall', 'blocked-commandExecution'])(
  'rejects missing isolation, foreign tool scope or unmanaged activity without an approval fallback (%s)', async scenario => {
    const h = harness(scenario)
    await expect(h.run()).rejects.toThrow(/隔离|轮次不匹配|编号冲突|未经授权的子运行|回执与实际调用不匹配/)
    expect(h.execute).toHaveBeenCalledTimes(scenario === 'conflict' ? 1 : 0)
    expect(h.session.request).not.toHaveBeenCalled()
  })
it('blocks a report before collecting a pending investigation function', async () => {
  const h = harness('premature')
  h.execute.mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve({ value: 'delayed' }), 250)))
  await expect(h.run()).rejects.toThrow('尚有未收取')
})

const loopbackBinary = process.env.AGENTS_CODEX_LOOPBACK_BINARY
it('releases the process if authorization is revoked at the starting receipt', async () => {
  const { ResidentCli } = await import('../src/executor/adapters/resident-cli.ts')
  const close = vi.spyOn(ResidentCli.prototype, 'close')
  const h = harness('investigate')
  h.session.submission = state => { if (state === 'starting') throw new Error('scope revoked') }
  await expect(h.run()).rejects.toThrow('scope revoked')
  expect(h.execute).not.toHaveBeenCalled()
  expect(close).toHaveBeenCalledTimes(1)
  const cli = close.mock.contexts[0]
  if (!(cli instanceof ResidentCli)) throw new Error('missing owned CLI instance')
  expect(cli.child.exitCode != null || cli.child.signalCode != null).toBe(true)
})

if (loopbackBinary) it.each(['empty', 'read', 'denied', 'cancel', 'formal-resume', 'warm', 'command', 'long-command', 'host-text'] as const)('real Codex CLI with a local Responses fixture (%s)', async scenario => {
  const { verifyCodexLoopback } = await import('./fixtures/codex-loopback.ts')
  const h = harness(scenario)
  await verifyCodexLoopback(h.directory, loopbackBinary, h.configuration, scenario)
}, 35000)

if (loopbackBinary) it('real Codex CLI reads every line through native selections (full-command)', async () => {
  const { verifyCodexLoopback } = await import('./fixtures/codex-loopback.ts')
  const h = harness('full-command')
  await verifyCodexLoopback(h.directory, loopbackBinary, h.configuration, 'full-command')
}, 135000)
