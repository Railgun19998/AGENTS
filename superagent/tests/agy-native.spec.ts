import { expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { channel } from 'node:diagnostics_channel'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import { agyNative } from '../src/executor/adapters/agy-native.ts'
import { OutputFormat } from '../src/executor/adapters/output-format.ts'
import type { LiveTurn } from '../src/executor/adapters/codex-reasoner.ts'

const adapter = (scenario: string) => new NativeCli('antigravity_cli', { binary: process.execPath,
  prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'agy', scenario], timeout_ms: 5000 })
const session = (extra: Partial<NativeSession> = {}): NativeSession => ({ directory: resolve('.'), permission_mode: 'ask',
  read_only: false, network_access: true, event: () => {}, request: async () => ({ decision: 'accept' }), ...extra })
const run = (scenario: string, scope = session(), signal = new AbortController().signal) =>
  adapter(scenario).run('analyst', 'Inspect the synthetic fixture.', {}, signal, undefined, scope)

it.each(['online', 'offline', 'fallback', 'drift'])('enforces scoped investigation tools and detects default fallback: %s', async scenario => {
  const sent = vi.fn()
  const result = agyNative('synthetic', {}, new AbortController().signal, undefined, session({
    no_subagents: true, purpose: 'master_readonly', read_only: true, network_access: scenario !== 'offline',
    ...(scenario === 'online' ? { resumed_thread: 'native-cli' } : {}),
  }), { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'agy', 'investigate-' + scenario],
    timeout_ms: 7000 }, turn => { if (turn) sent() })
  if (scenario === 'fallback' || scenario === 'drift') {
    await expect(result).rejects.toThrow(scenario === 'fallback' ? '未加载指定的 Agent' : '超出当前授权范围')
    expect(sent).toHaveBeenCalledTimes(scenario === 'fallback' ? 0 : 1)
  } else await expect(result).resolves.toMatchObject({ output: '{"state":"ready"}' })
})

it('finishes one approved file edit after an interim answer, early primary end and receipt timeout on real stdio', async () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'guided-edit-')), path = resolve(directory, 'fixture.txt')
  const events: any[] = [], listener = (data: unknown) => { events.push(data) }
  const lifecycle = channel('agents.agy.lifecycle')
  const progress = vi.fn()
  lifecycle.subscribe(listener)
  try {
    writeFileSync(path, 'before')
    const request = vi.fn(async (method: string) => {
      expect(method).toBe('item/fileChange/requestApproval')
      expect(readFileSync(path, 'utf8')).toBe('before')
      return { decision: 'accept' }
    })
    const start = Promise.withResolvers<LiveTurn>()
    const runner = new NativeCli('antigravity_cli', { binary: process.execPath, steering_timeout_ms: 20, timeout_ms: 8000,
      prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'agy', 'guided-edit'] })
    const running = runner.run('analyst', 'append once', { type: 'object', required: ['state', 'summary'],
      properties: { state: { const: 'ready' }, summary: { type: 'string' } }, additionalProperties: false },
      new AbortController().signal, { runtime: { version: 0, path: '', model: '', api_key_env: '' },
        agent: { id: 'analyst', role: 'analyst', name: 'Test', description: '', version: 0,
          runtime: 'antigravity_cli', model: '', enabled: true, agent_md: '', skills: [], prompts: [] }, on_progress: progress },
      session({ directory, network_access: false, request }), turn => { if (turn) start.resolve(turn) })
    void running.catch(start.reject)
    const ack = await (await start.promise).steer('status?')
    expect(await ack.confirmation).toMatchObject({ state: 'unknown', timed_out_at: expect.any(String) })
    await expect(running).resolves.toMatchObject({ output: { state: 'ready', summary: 'updated' } })
    expect(await ack.late_confirmation).toMatchObject({ state: 'delivered' })
    expect(progress.mock.calls.filter(([p]) => p.kind === 'native_message')).toMatchObject([[{ text: '正在核对。' }]])
    expect(request).toHaveBeenCalledOnce()
    expect(readFileSync(path, 'utf8')).toBe('before+after')
    expect(events.at(-1)).toMatchObject({ event: 'report_validation', validation: 'passed' })
    expect(new Set(events.map(e => e.invocation)).size).toBe(1)
    expect(JSON.stringify(events)).not.toMatch(/status\?|正在核对|edit-local|fixture\.txt|before|after/)
  } finally {
    lifecycle.unsubscribe(listener)
    rmSync(directory, { recursive: true, force: true })
  }
})

it.each(['natural-guided', 'natural-boundary', 'natural-only', 'natural-lost'])('keeps an AGY steer reply separate from completion: %s', async scenario => {
  const on_progress = vi.fn()
  let delivery!: ReturnType<LiveTurn['steer']>
  const result = agyNative('original', {}, new AbortController().signal,
    { runtime: { version: 1, path: '', model: '', api_key_env: '' }, agent: { id: 'analyst', name: 'analyst', role: 'analyst',
      description: '', version: 0, runtime: 'antigravity_cli', model: '', enabled: true, agent_md: '', skills: [], prompts: [] }, on_progress },
    session(), { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'agy', scenario],
      timeout_ms: 5000, steering_timeout_ms: 200 }, turn => { if (turn) delivery = turn.steer('你在干什么？') })
  if (scenario === 'natural-only') await expect(result).rejects.toThrow('原任务缺少最终结果')
  else expect(JSON.parse(String((await result).output))).toEqual({ state: 'ready', summary: 'done' })
  await expect((await delivery).confirmation).resolves.toMatchObject({ state: scenario === 'natural-lost' ? 'unknown' : 'delivered' })
  expect(on_progress.mock.calls.map(([update]) => update).filter(update => update.kind === 'native_message'))
    .toEqual([expect.objectContaining({ message_id: 'step-80', text: '正在排查。' })])
})

it.each(['multiple-guided', 'multiple-incomplete', 'multiple-invalid', 'multiple-rejected', 'multiple-unguided'])(
  'keeps complete guided AGY reports separate without hiding invalid output: %s', async scenario => {
    const schema = { type: 'object', additionalProperties: false, properties: { reply: { type: 'string' }, forward: { type: 'null' },
      control: { type: 'string', enum: ['resume', 'pause'] }, values: { type: 'array', items: { type: ['number', 'null'] } } }, required: ['reply', 'forward', 'control', 'values'] }
    const emit = vi.fn(), config = { runtime: { version: 0, path: '', model: '', api_key_env: '' },
      agent: { id: 'analyst', role: 'analyst' as const, name: 'Analyst', description: '', version: 0, runtime: 'antigravity_cli' as const,
        model: '', enabled: true, agent_md: '', skills: [], prompts: [] }, visible_output: { input_id: 'root', emit } }
    let ready!: (turn: LiveTurn) => void
    const active = new Promise<LiveTurn>(resolve => { ready = resolve })
    const running = agyNative('Synthetic task', schema, new AbortController().signal, config, session(), {
      binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'agy', scenario], timeout_ms: 5000,
    }, turn => { if (turn) ready(turn) })
    if (scenario !== 'multiple-unguided') {
      const delivery = await (await active).steer('Synthetic follow-up')
      await expect(delivery.confirmation).resolves.toMatchObject({ state: scenario === 'multiple-rejected' ? 'rejected' : 'delivered' })
    }
    const result = await running, format = new OutputFormat(schema)
    if (scenario === 'multiple-guided') expect(format.read(result.output)).toMatchObject({ control: 'pause', values: [0, null], reply: expect.stringContaining('after:') })
    else expect(() => format.read(result.output)).toThrow()
    expect(emit).toHaveBeenCalledTimes(scenario === 'multiple-unguided' ? 0 : 1)
  })

it.each(['intermediate', 'intermediate-quoted'])('emits an independent intermediate message and preserves the %s final report without exposing thought or tool arguments', async scenario => {
  const emit = vi.fn(), configuration = { runtime: { version: 0, path: '', model: '', api_key_env: '' },
    agent: { id: 'analyst', role: 'analyst' as const, name: 'Analyst', description: '', version: 0, runtime: 'antigravity_cli' as const,
      model: '', enabled: true, agent_md: '', skills: [], prompts: [] }, visible_output: { input_id: 'root', emit } }
  let complete = false
  const promise = adapter(scenario).run('analyst', 'Synthetic task', {}, new AbortController().signal, configuration, session()).then(result => { complete = true; return result })
  await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(1), { interval: 5 })
  expect(complete).toBe(false)
  expect(emit.mock.calls[0]![0]).toMatchObject({ id: 'hello', reply_to_input_id: 'steer-input', text: '你好。' })
  const result = await promise
  if (scenario === 'intermediate') expect(result.output).toEqual({ state: 'ready', summary: 'original task continued' })
  else expect(result.output).toMatchObject({ state: 'ready', summary: expect.stringContaining('报告引用 `<agents-message>`：<agents-message>') })
  expect(emit).toHaveBeenCalledTimes(1)
})

it('waits for host approval and grants only the requested operation over the same ACP connection', async () => {
  let answer!: (value: unknown) => void
  const request = vi.fn<NativeSession['request']>(() => new Promise(resolve => { answer = resolve }))
  let finished = false
  const result = run('approval', session({ request })).then(value => { finished = true; return value })
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  expect(finished).toBe(false)
  expect(request.mock.calls[0]).toMatchObject(['item/commandExecution/requestApproval', { tool: 'Inspect fixture', arguments: { CommandLine: 'Write-Output fixture' } }])
  answer({ decision: 'accept' })
  await expect(result).resolves.toMatchObject({ thread_id: 'native-cli', output: { state: 'ready', summary: 'approved command completed' } })
})
it('reports a permission denial as blocked even when the native final answer is plain text', async () => {
  const event = vi.fn(), result = await run('denied', session({ event, request: async () => ({ decision: 'decline' }) }))
  expect(result.output).toMatchObject({ state: 'blocked', summary: expect.stringContaining('宿主审批未批准本次操作') })
  expect(result.output).toMatchObject({ summary: expect.stringContaining('Write-Output fixture') })
  expect(event).toHaveBeenCalledWith('permission.rejected', expect.objectContaining({ native_request_id: 'permission-1', reason: '宿主审批未批准本次操作。' }))
})
it('never substitutes a persistent grant when allow_once is unavailable', async () => {
  const request = vi.fn()
  await expect(run('missing-once', session({ request }))).resolves.toMatchObject({ output: { state: 'blocked' } })
  expect(request).not.toHaveBeenCalled()
  const result = await run('missing-once')
  expect(result.output).toMatchObject({ summary: expect.stringContaining('未提供单次允许选项') })
})
it('redacts sensitive parameter fields in the denial summary', async () => {
  const result = await run('denied-sensitive', session({ request: async () => ({ decision: 'decline' }) }))
  expect(JSON.stringify(result.output)).not.toContain('synthetic-sensitive-value')
  expect(JSON.stringify(result.output)).toContain('[redacted]')
})
it('cancels a pending approval without accepting its late answer', async () => {
  const controller = new AbortController()
  let answer!: (value: unknown) => void
  const request = vi.fn<NativeSession['request']>(() => new Promise(resolve => { answer = resolve }))
  const result = run('cancel', session({ request }), controller.signal)
  const rejected = expect(result).rejects.toThrow('取消')
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  controller.abort(); answer({ decision: 'accept' })
  await rejected
})
it('rejects an empty explicit ACP load id before recording a resume receipt', async () => {
  const event = vi.fn(), submission = vi.fn()
  await expect(run('resume-invalid-id', session({ resumed_thread: 'old-session', event, submission }))).rejects.toThrow('会话编号不匹配')
  expect(event.mock.calls.map(args => args[0])).not.toContain('session.started')
  expect(submission.mock.calls.map(args => args[0])).not.toContain('sending')
})

it('discards resumed history and returns only this turn', async () => {
  await expect(run('resume', session({ resumed_thread: 'old-session' }))).resolves.toMatchObject({ thread_id: 'old-session', output: { summary: 'native CLI verified' } })
})
it('rejects a permission request belonging to another session', async () => {
  const request = vi.fn()
  await expect(run('foreign-permission', session({ request }))).rejects.toThrow('编号不匹配')
  expect(request).not.toHaveBeenCalled()
})
it('does not approve execution tools in a read-only session', async () => {
  const request = vi.fn(), event = vi.fn()
  await expect(run('read-only', session({ request, event, read_only: true }))).resolves.toMatchObject({ output: { state: 'blocked', summary: expect.stringContaining('未发起人工审批') } })
  expect(request).not.toHaveBeenCalled()
  expect(event).toHaveBeenCalledWith('permission.rejected', expect.objectContaining({ kind: 'execute', reason: expect.stringContaining('执行范围为原生工具只读') }))
})
it.each([['malformed', '协议数据'], ['invalid-answer', '最终报告'], ['rpc-error', '协议请求失败（-32603）']] as const)(
  'distinguishes %s from permission denial', async (scenario, message) => {
    await expect(run(scenario)).rejects.toThrow(message)
  })
it('does not label event persistence failures as invalid model JSON', async () => {
  await expect(run('success', session({ event: () => { throw new Error('private storage detail') } }))).rejects.toThrow('事件保存失败')
})
it('stops a native permission-mode change instead of silently expanding an ask grant', async () => {
  await expect(run('mode-drift')).rejects.toThrow('改变了已批准的权限模式')
})
it('counts this prompt usage including cache, without adding thinking tokens or resumed history twice', async () => {
  const usage = vi.fn()
  await adapter('resume').run('analyst', 'synthetic check', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' },
    agent: { id: 'analyst', version: 0, name: '分析', description: '', role: 'analyst', runtime: 'antigravity_cli',
      model: '', enabled: true, agent_md: '', skills: [], prompts: [] }, on_token_usage: usage,
  }, session({ resumed_thread: 'old-session' }))
  expect(usage).toHaveBeenCalledTimes(1)
  expect(usage).toHaveBeenCalledWith({ id: expect.stringContaining('old-session:'), kind: 'request',
    counts: { input_tokens: 70, output_tokens: 10, total_tokens: 80, cached_input_tokens: 50, reasoning_output_tokens: 5 },
    aggregate: true })
})
it('captures ACP usage_update context window and active occupancy alongside cache and thinking breakdowns', async () => {
  const usage = vi.fn()
  await adapter('usage-update').run('analyst', 'synthetic check', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' },
    agent: { id: 'analyst', version: 0, name: '分析', description: '', role: 'analyst', runtime: 'antigravity_cli',
      model: '', enabled: true, agent_md: '', skills: [], prompts: [] }, on_token_usage: usage,
  }, session())
  expect(usage).toHaveBeenCalledTimes(1)
  expect(usage).toHaveBeenCalledWith({ id: expect.stringContaining('native-cli:'), kind: 'request',
    counts: { input_tokens: 70, output_tokens: 10, total_tokens: 80, cached_input_tokens: 50, reasoning_output_tokens: 5 },
    context_window: 200000, last_context_tokens: 53000 })
})
