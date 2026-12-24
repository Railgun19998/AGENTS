import { z } from 'zod'
import { MeetingCheckSchema } from '../src/cluster/meeting-check.ts'
import { extendHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, existsSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import type { LiveTurn } from '../src/executor/adapters/codex-reasoner.ts'
const directories: string[] = []
const workspaces = (directory: string) => readdirSync(directory).filter(name => name.startsWith('agy-') && name !== 'agy-rules-v1')
const rulesDirectory = (directory: string) => join(directory, 'agy-rules-v1', readdirSync(join(directory, 'agy-rules-v1')).find(name => name.startsWith('v1-'))!)
it('continues queued guidance in the same strict tool-free AGY process', async () => {
  let ready!: (turn: LiveTurn) => void
  const active = new Promise<LiveTurn>(resolve => { ready = resolve })
  const { reasoner } = fixture('guidance', 4000)
  const running = reasoner.run('researcher', 'original', {}, new AbortController().signal, undefined, undefined, turn => { if (turn) ready(turn) })
  const turn = await active, delivery = await turn.steer('supplement-marker')
  expect(delivery.state).toBe('queued')
  await expect(delivery.confirmation).resolves.toMatchObject({ state: 'delivered' })
  expect(await running).toMatchObject({ thread_id: 'agy-native', turn_id: 'agy-native:2', output: { reply: 'supplement-marker', pid: expect.any(Number) } })
  expect((await turn.steer('too late')).state).toBe('rejected')
})
afterEach(() => { vi.restoreAllMocks(); for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
function fixture(scenario: string, timeout_ms = 3000, timeouts: { startup_timeout_ms?: number; idle_timeout_ms?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'agy-protocol-')); directories.push(directory)
  return { directory, reasoner: new AgyReasoner({ directory, binary: process.execPath, prefix: [resolve('tests/fixtures/agy-server.mjs'), scenario], timeout_ms, ...timeouts }) }
}

it.each(['meeting', 'format_correction'] as const)('writes the AGY transport schema for %s', async prompt_purpose => {
  const { directory, reasoner } = fixture('meeting-text')
  const schema = extendHostEnvelope({ type: 'object' }, [z.toJSONSchema(MeetingCheckSchema)]).schema
  await reasoner.runRaw('orchestrator', 'synthetic', schema, new AbortController().signal, {
    prompt_purpose, runtime: { version: 0, path: '', model: '', api_key_env: '' },
    agent: { id: 'orchestrator', version: 0, role: 'orchestrator', name: 'master', description: '', runtime: 'antigravity_cli', model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
  })
  const file = readFileSync(join(rulesDirectory(directory), 'output-schema.json'), 'utf8')
  expect(file).toContain(String.fromCharCode(0x202a))
  expect(JSON.stringify(schema)).toContain('\\u202a')
})

it('classifies a broken TLS stream without forwarding stderr', async () => {
  await expect(fixture('tls-failed').reasoner.run('orchestrator', 'private-goal', {}, new AbortController().signal))
    .rejects.toThrow(/^AGY 网络连接中断。$/)
})
const meetingPlan = {
  prompt_purpose: 'meeting_plan', mode: 'plan', runtime: { version: 0, path: '', model: '', api_key_env: '' },
  agent: { id: 'orchestrator', version: 0, role: 'orchestrator', name: 'master', description: '', runtime: 'antigravity_cli', model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
} satisfies import('../src/cluster/configuration-model.ts').ReasoningConfiguration
it.each(['stream-recovered', 'stream-error-state'])('allows the same AGY process to recover after an API error while finalizing a meeting (%s)', async scenario => {
  const { directory, reasoner } = fixture(scenario)
  await expect(reasoner.run('orchestrator', 'plan-once', {}, new AbortController().signal, meetingPlan))
    .resolves.toMatchObject({ output: { response: { title: 'recovered' } }, turn_id: 'agy-native:1' })
  expect(workspaces(directory)).toHaveLength(1)
  expect(readFileSync(join(directory, workspaces(directory)[0]!, 'received.txt'), 'utf8')).toBe('plan-once')
})
it.each(['stream-failed', 'stream-exit', 'stream-response-only'])('classifies the final network failure without leaking diagnostics for %s', async scenario => {
  await expect(fixture(scenario).reasoner.run('orchestrator', 'private-goal', {}, new AbortController().signal, meetingPlan))
    .rejects.toThrow(/^AGY 网络连接中断。$/)
})
it.each(['stream-tool', 'stream-name', 'stream-agent', 'stream-foreign', 'stream-index', 'stream-state', 'stream-unknown'])('rejects unsafe or malformed AGY notices for %s', async scenario => {
  await expect(fixture(scenario).reasoner.run('orchestrator', 'plan', {}, new AbortController().signal, meetingPlan))
    .rejects.toThrow('工具调用或无效会话事件')
})
it('does not extend an idle deadline on repeated API error notices', async () => {
  await expect(fixture('stream-hang', 3000, { idle_timeout_ms: 350 }).reasoner.run('orchestrator', 'plan', {}, new AbortController().signal, meetingPlan))
    .rejects.toThrow('未收到当前会话响应')
})
it('gives a meeting plan 90 seconds for strict startup while honoring a shorter explicit limit', async () => {
  const schedule = globalThis.setTimeout
  const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms?: number, ...args: unknown[]) =>
    schedule(callback, ms === 30000 ? 100 : ms, ...args)) as typeof setTimeout)
  await expect(fixture('slow-plan-init').reasoner.run('orchestrator', 'plan', {}, new AbortController().signal, meetingPlan))
    .resolves.toMatchObject({ thread_id: 'agy-native' })
  expect(spy).toHaveBeenCalledWith(expect.any(Function), 90000)
  const { reasoner, directory } = fixture('slow-plan-init', 3000, { startup_timeout_ms: 100 })
  await expect(reasoner.run('orchestrator', 'plan', {}, new AbortController().signal, meetingPlan)).rejects.toThrow('未发送用户目标')
  expect(existsSync(join(directory, workspaces(directory)[0]!, 'received.txt'))).toBe(false)
})
it('reports native schema rejection without leaking stderr or misdiagnosing login', async () => {
  await expect(fixture('schema-rejected').reasoner.run('researcher', 'private-goal', {}, new AbortController().signal))
    .rejects.toThrow(/AGY.*Schema.*type: object/)
  try { await fixture('schema-rejected').reasoner.run('researcher', 'private-goal', {}, new AbortController().signal) }
  catch (error) { expect(String(error)).not.toMatch(/private-stderr|synthetic-secret|检查登录/) }
})
it('restores the saved strict text conversation and keeps its guarded workspace', async () => {
  const { directory, reasoner } = fixture('persistent-resume')
  const started = vi.fn()
  await expect(reasoner.run('orchestrator', 'rework', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' },
    agent: { id: 'orchestrator', version: 0, role: 'orchestrator', name: '总控', description: '', runtime: 'antigravity_cli', model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
    text_session: { id: 'agy-native', key: 'stable', started },
  })).resolves.toMatchObject({ thread_id: 'agy-native' })
  expect(started).toHaveBeenCalledWith('agy-native')
  expect(existsSync(join(directory, 'agy-stable'))).toBe(true)
  expect(existsSync(join(rulesDirectory(directory), '.agents', 'hooks.json'))).toBe(false)
})
it.each(['meeting', 'permission_review', 'format_correction', 'attachment_read'] as const)('uses only the native finish allowlist for meeting %s', async prompt_purpose => {
  const { reasoner } = fixture('meeting-text')
  const result = await reasoner.run('researcher', 'ping', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' }, prompt_purpose,
    agent: { id: 'researcher', version: 0, role: 'researcher', name: '研究', description: '', runtime: 'antigravity_cli',
      model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
  })
  expect(result.thread_id).toBe('agy-native')
})
it('passes the tool-free meeting image profile to the ACP subcommand without a hook', async () => {
  const { reasoner } = fixture('meeting-image')
  const result = await reasoner.run('researcher', 'image', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' }, prompt_purpose: 'meeting',
    agent: { id: 'researcher', version: 0, role: 'researcher', name: '研究', description: '', runtime: 'antigravity_cli',
      model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
    attachments: [{ id: 'one', name: 'one.png', kind: 'image', media_type: 'image/png', bytes: 5, sha256: 'test', created_at: '', data: 'aW1hZ2U=' }],
  })
  expect(result.output).toEqual({ reply: 'ready' })
})
it('rejects a fallback agent before submitting a meeting text prompt', async () => {
  const { reasoner, directory } = fixture('meeting-fallback')
  await expect(reasoner.run('researcher', 'private', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' }, prompt_purpose: 'meeting',
    agent: { id: 'researcher', version: 0, role: 'researcher', name: '研究', description: '', runtime: 'antigravity_cli',
      model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
  })).rejects.toThrow('未接受严格文本策略')
  expect(existsSync(join(directory, workspaces(directory)[0]!, 'received.txt'))).toBe(false)
})
it('pins the finish-only profile without creating host hooks', async () => {
  const { directory, reasoner } = fixture('success')
  expect(await reasoner.run('researcher', 'ping', {}, new AbortController().signal)).toEqual({ output: { role: 'researcher', reply: 'ready' }, thread_id: 'agy-native', turn_id: 'agy-native:1' })
  const workspace = rulesDirectory(directory)
  expect(readFileSync(join(workspace, '.agents/agents/cluster-text.md'), 'utf8')).toContain('excludeDefaultComponents: true\ntools: [finish]')
  expect(existsSync(join(workspace, '.agents/hooks.json'))).toBe(false)
  expect(existsSync(join(workspace, '.agents/deny-tools.cjs'))).toBe(false)
})
it.each(['selected-model', 'inherited-model'])('passes %s to the actual text CLI argv', async scenario => {
  const result = await fixture(scenario).reasoner.run('researcher', 'ping', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: 'runtime-model', api_key_env: '' },
    agent: { id: 'researcher', version: 0, role: 'researcher', name: '研究', description: '', runtime: 'antigravity_cli',
      model: scenario === 'selected-model' ? 'agent-model' : '', reasoning_effort: 'high', enabled: true, agent_md: '', skills: [], prompts: [] },
  })
  expect(result.thread_id).toBe('agy-native')
})
it('omits native plan mode for ordinary replies and passes the saved proxy to the owned CLI', async () => {
  const result = await fixture('agent-network').reasoner.run('orchestrator', 'hello', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' }, mode: 'agent', proxy: { mode: 'manual', url: 'http://127.0.0.1:7890', no_proxy: 'localhost' },
    agent: { id: 'orchestrator', version: 0, role: 'orchestrator', name: '总控', description: '', runtime: 'antigravity_cli', model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
  })
  expect(result.thread_id).toBe('agy-native')
})
it('withholds the user goal if the official CLI does not confirm strict permission mode', async () => {
  const { directory, reasoner } = fixture('unsafe')
  await expect(reasoner.run('researcher', 'private-goal', {}, new AbortController().signal)).rejects.toThrow('未发送用户目标')
  expect(existsSync(join(directory, workspaces(directory)[0]!, 'received.txt'))).toBe(false)
})
it.each(['tool', 'broken', 'failed', 'foreign', 'finish-failed', 'finish-tool'])('rejects %s instead of recording false success', async scenario => {
  await expect(fixture(scenario).reasoner.run('researcher', 'ping', {}, new AbortController().signal)).rejects.toThrow('AGY')
})
it('lets the native session correct a failed finish before accepting its final result', async () => {
  const { directory, reasoner } = fixture('finish-recovered')
  expect(await reasoner.run('researcher', 'ping', {}, new AbortController().signal)).toMatchObject({ output: { role: 'researcher', reply: 'ready' } })
  expect(workspaces(directory)).toHaveLength(1)
})
it.each(['finish-unrecovered', 'finish-unrecovered-error', 'finish-stale-done'])('preserves the unresolved schema error for %s', async scenario => {
  await expect(fixture(scenario).reasoner.run('researcher', 'ping', {}, new AbortController().signal)).rejects.toThrow("结构化答案提交失败：invalid arguments: at '/response': got string, want object")
})
it('bounds repeated failed submissions and keeps tool denial active during correction', async () => {
  await expect(fixture('finish-exhausted').reasoner.run('researcher', 'ping', {}, new AbortController().signal)).rejects.toThrow('结构化答案提交失败')
  await expect(fixture('finish-tool-after-error').reasoner.run('researcher', 'ping', {}, new AbortController().signal)).rejects.toThrow('工具调用')
})
it('keeps the original timeout and cancellation active while finish is being corrected', async () => {
  await expect(fixture('finish-hang', 700).reasoner.run('researcher', 'ping', {}, new AbortController().signal)).rejects.toThrow('超时')
  const abort = new AbortController(), { directory, reasoner } = fixture('finish-cancel')
  const running = reasoner.run('researcher', 'ping', {}, abort.signal)
  const received = () => readdirSync(directory).some(name => existsSync(join(directory, name, 'received.txt')))
  await expect.poll(received).toBe(true)
  abort.abort()
  await expect(running).rejects.toThrow('取消')
})
it('times out and honors cancellation without automatic retries', async () => {
  await expect(fixture('hang', 500).reasoner.run('researcher', 'ping', {}, new AbortController().signal)).rejects.toThrow('超时')
  const abort = new AbortController(); abort.abort()
  await expect(fixture('success').reasoner.run('researcher', 'ping', {}, abort.signal)).rejects.toThrow('取消')
})
it('uses a fifteen-minute native print deadline by default', async () => {
  const { directory } = fixture('success')
  const reasoner = new AgyReasoner({ directory, binary: process.execPath, prefix: [resolve('tests/fixtures/agy-server.mjs'), 'default-timeout'] })
  await expect(reasoner.run('researcher', 'ping', {}, new AbortController().signal)).resolves.toMatchObject({ thread_id: 'agy-native' })
})
it('allows silent generation beyond the former default idle cutoff without replaying the request', async () => {
  // Accelerate only the former three-minute cutoff; subprocess I/O and the overall deadline stay real.
  const schedule = globalThis.setTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms?: number, ...args: unknown[]) =>
    schedule(callback, ms === 180000 ? 100 : ms, ...args)) as typeof setTimeout)
  const { directory } = fixture('success')
  const reasoner = new AgyReasoner({ directory, binary: process.execPath, prefix: [resolve('tests/fixtures/agy-server.mjs'), 'silent-success'] })
  await expect(reasoner.run('researcher', 'ping', {}, new AbortController().signal)).resolves.toMatchObject({ output: { reply: 'ready' } })
  expect(workspaces(directory)).toHaveLength(1)
})
it('bounds silent generation by the caller total deadline without retrying', async () => {
  const { directory, reasoner } = fixture('hang', 1100)
  await expect(reasoner.run('researcher', 'ping', {}, new AbortController().signal)).rejects.toThrow('总时限')
  expect(workspaces(directory)).toHaveLength(1)
})
it('renews the idle deadline while the current AGY conversation streams progress', async () => {
  await expect(fixture('progress', 5000, { startup_timeout_ms: 600, idle_timeout_ms: 400 }).reasoner.run('researcher', 'ping', {}, new AbortController().signal))
    .resolves.toMatchObject({ output: { reply: 'ready' } })
})
it('reports a stalled conversation separately from the total deadline without retrying', async () => {
  const { directory, reasoner } = fixture('hang', 5000, { idle_timeout_ms: 400 })
  await expect(reasoner.run('researcher', 'ping', {}, new AbortController().signal)).rejects.toThrow('未收到当前会话响应')
  expect(workspaces(directory)).toHaveLength(1)
})
it('keeps the absolute total deadline even when progress never stops', async () => {
  await expect(fixture('endless-progress', 1100, { idle_timeout_ms: 400 }).reasoner.run('researcher', 'ping', {}, new AbortController().signal)).rejects.toThrow('总时限')
})
it('withholds the goal and bounds startup separately when init never arrives', async () => {
  const { directory, reasoner } = fixture('startup-hang', 5000, { startup_timeout_ms: 600 })
  await expect(reasoner.run('researcher', 'private-goal', {}, new AbortController().signal)).rejects.toThrow('启动超时')
  expect(existsSync(join(directory, workspaces(directory)[0]!, 'received.txt'))).toBe(false)
})
it('keeps the finish failure detail when its correction stalls', async () => {
  const { reasoner } = fixture('finish-hang', 5000, { idle_timeout_ms: 400 })
  await expect(reasoner.run('researcher', 'ping', {}, new AbortController().signal)).rejects.toThrow(/结构化答案提交失败.*未收到当前会话响应/)
})
it('rejects progress from another conversation instead of extending its idle deadline', async () => {
  await expect(fixture('foreign-progress', 5000, { idle_timeout_ms: 400 }).reasoner.run('researcher', 'ping', {}, new AbortController().signal)).rejects.toThrow('无效会话事件')
})
it('does not let unrecognized step states renew the idle deadline', async () => {
  await expect(fixture('invalid-progress', 5000, { idle_timeout_ms: 400 }).reasoner.run('researcher', 'ping', {}, new AbortController().signal)).rejects.toThrow('未收到当前会话响应')
})
