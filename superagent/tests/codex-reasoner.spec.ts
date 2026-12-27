import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CodexReasoner, type SteeringDelivery } from '../src/executor/adapters/codex-reasoner.ts'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
function reasoner(scenario: string, timeout_ms = 5000, timeouts: { startup_timeout_ms?: number; idle_timeout_ms?: number; steer_timeout_ms?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'codex-protocol-')); directories.push(directory)
  return new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/codex-server.mjs'), scenario], directory, timeout_ms, ...timeouts })
}
it.each(['missing', 'stale', 'gateway', 'refusal', 'accepted'])('keeps turn/completed independent of a late or lost Codex steer (%s)', async mode => {
  const events: [string, string][] = []
  const receipt = Promise.withResolvers<SteeringDelivery>()
  const running = reasoner('steer-' + mode, 5000, { steer_timeout_ms: 10 }).run('researcher', 'original', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' },
    agent: { id: 'researcher', version: 0, role: 'researcher', name: '研究', description: '', runtime: 'codex_app_server',
      model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
    on_progress: event => events.push([event.kind, event.text]),
  }, undefined, live => { if (live) receipt.resolve(live.steer('more information')) })
  await expect(running).resolves.toMatchObject({ output: { reply: 'finished' }, turn_id: 'turn-test' })
  expect(events).toEqual([['progress', 'original progress'], ['progress', 'already streaming'], [mode === 'accepted' ? 'native_message' : 'progress', 'second progress'],
    ['progress', 'third progress']])
  const initial = await receipt.promise
  expect(initial).toMatchObject({ state: 'unknown', code: 'receipt_lost', timed_out_at: expect.any(String) })
  expect(initial.late_confirmation).toBeInstanceOf(Promise)
  const late = await initial.late_confirmation
  if (mode === 'missing' || mode === 'stale' || mode === 'gateway') expect(late).toBeUndefined()
  else expect(late?.state).toBe(mode === 'accepted' ? 'delivered' : 'rejected')
})
it('uses real stdio framing, disables inherited integrations, and consumes only the matching final result', async () => {
  expect(await reasoner('success').run('researcher', 'ping', {}, new AbortController().signal)).toEqual({
    output: { role: 'researcher', reply: 'ready' }, thread_id: 'thread-test', turn_id: 'turn-test',
  })
})
it.each(['answer', 'cancel', 'stale', 'secret', 'permission'])('handles Codex delivery questions in the active turn without enabling operations (%s)', async mode => {
  const asked: unknown[] = []
  const action = reasoner(mode === 'permission' ? mode : 'question-' + mode).run('orchestrator', 'delivery', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' }, prompt_purpose: 'result',
    agent: { id: 'orchestrator', version: 0, role: 'orchestrator', name: '总控', description: '', runtime: 'codex_app_server',
      model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
    ask_user: async questions => {
      asked.push(questions)
      const answers: Record<string, string[]> = mode === 'cancel' ? {} : { direction: ['Repack'] }
      return { answers }
    },
  })
  if (['stale', 'secret', 'permission'].includes(mode)) {
    await expect(action).rejects.toThrow(/用户提问|额外权限/)
    expect(asked).toHaveLength(0)
  } else {
    await expect(action).resolves.toMatchObject({ output: { reply: 'resumed' }, turn_id: 'turn-test' })
    expect(asked).toMatchObject([[{ id: 'direction', options: [{ label: 'Repack' }] }]])
  }
})
it('keeps text sessions durable and resumes their exact thread without enabling tools', async () => {
  const started: string[] = []
  const configuration = { runtime: { version: 0, path: '', model: '', api_key_env: '' },
    agent: { id: 'orchestrator', version: 0, role: 'orchestrator' as const, name: '总控', description: '', runtime: 'codex_app_server' as const,
      model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
    text_session: { key: 'task', started: (id: string) => { started.push(id) } } }
  await reasoner('persistent-start').run('orchestrator', 'first', {}, new AbortController().signal, configuration)
  await reasoner('persistent-resume').run('orchestrator', 'rework', {}, new AbortController().signal,
    { ...configuration, text_session: { ...configuration.text_session, id: started[0] } })
  await reasoner('standard-resume').run('orchestrator', 'use standard', {}, new AbortController().signal,
    { ...configuration, agent: { ...configuration.agent, service_tier: 'default' }, text_session: { ...configuration.text_session, id: started[0] } })
  expect(started).toEqual(['thread-test', 'thread-test', 'thread-test'])
})
it.each(['inherit-fast', 'inherit-standard'])('restores the current CLI speed on resume instead of reusing the previous override (%s)', async scenario => {
  await expect(reasoner(scenario).run('researcher', 'follow', {}, new AbortController().signal, {
    runtime: { version: 1, path: '', model: '', api_key_env: '' },
    agent: { id: 'researcher', version: 1, role: 'researcher', name: '研究', description: '', runtime: 'codex_app_server', model: '', enabled: true,
      service_tier: '', agent_md: '', skills: [], prompts: [] },
    text_session: { id: 'thread-test', key: 'task', started: () => {} },
  })).resolves.toMatchObject({ thread_id: 'thread-test' })
})
it('accepts native context-compaction lifecycle events in a tool-free text session', async () => {
  await expect(reasoner('context-compaction').run('orchestrator', 'continue', {}, new AbortController().signal)).resolves.toMatchObject({ thread_id: 'thread-test' })
})
it.each([
  ['unsafe-policy', '只读规划策略'], ['permission', '额外权限'], ['tool', '未授权工具'], ['broken', '无效的协议数据'], ['failed', '未成功结束'],
])('fails closed for %s', async (scenario, message) => {
  await expect(reasoner(scenario).run('orchestrator', 'plan', {}, new AbortController().signal)).rejects.toThrow(message)
})
it('bounds an unresponsive invocation without automatically retrying', async () => {
  await expect(reasoner('hang', 600).run('orchestrator', 'plan', {}, new AbortController().signal)).rejects.toThrow('超时')
})
it('renews the idle deadline while the matching turn streams progress', async () => {
  await expect(reasoner('progress', 5000, { idle_timeout_ms: 400 }).run('orchestrator', 'plan', {}, new AbortController().signal))
    .resolves.toMatchObject({ output: { reply: 'finished' } })
})
it('does not let another thread keep a stalled invocation alive', async () => {
  await expect(reasoner('foreign-progress', 5000, { idle_timeout_ms: 400 }).run('orchestrator', 'plan', {}, new AbortController().signal)).rejects.toThrow('未收到当前轮次响应')
})
it('retains an absolute limit even when progress never stops', async () => {
  await expect(reasoner('endless-progress', 1100, { idle_timeout_ms: 400 }).run('orchestrator', 'plan', {}, new AbortController().signal)).rejects.toThrow('总时限')
})
it('bounds setup separately before a turn becomes available', async () => {
  await expect(reasoner('startup-hang', 5000, { startup_timeout_ms: 600 }).run('orchestrator', 'plan', {}, new AbortController().signal)).rejects.toThrow('启动超时')
})
it.each([['quota', '账号使用额度已用尽'], ['network-error', 'HTTP 502'], ['schema-error', '输出 JSON Schema 被服务拒绝（HTTP 400）'],
  ['schema-error-terminal', '输出 JSON Schema 被服务拒绝（HTTP 400）']])('reports a safe %s cause without exposing raw diagnostics', async (scenario, cause) => {
  const failure = await reasoner(scenario).run('orchestrator', 'plan', {}, new AbortController().signal).catch(error => error as Error)
  expect(failure).toBeInstanceOf(Error); expect((failure as Error).message).toContain(cause)
  expect((failure as Error).message).not.toMatch(/sk-do-not-show|private\.example|raw secret/)
})
it('honors cancellation before spawning a provider', async () => {
  const abort = new AbortController(); abort.abort()
  await expect(reasoner('success').run('orchestrator', 'plan', {}, abort.signal)).rejects.toThrow('取消')
})
it('starts an ordinary text session with the saved proxy environment and explicit direct-reply instructions', async () => {
  const result = await reasoner('agent-network').run('orchestrator', 'hello', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' }, mode: 'agent', proxy: { mode: 'manual', url: 'http://127.0.0.1:7890', no_proxy: 'localhost' },
    agent: { id: 'orchestrator', version: 0, role: 'orchestrator', name: '总控', description: '', runtime: 'codex_app_server', model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
  })
  expect(result.output).toEqual({ role: 'researcher', reply: 'ready' })
})
it('stops before sending input if the runtime fails to confirm explicit Fast mode', async () => {
  await expect(reasoner('tier-ignored').run('researcher', 'ping', {}, new AbortController().signal, {
    runtime: { version: 1, path: '', model: '', api_key_env: '' },
    agent: { id: 'researcher', version: 1, role: 'researcher', name: '研究', description: '', runtime: 'codex_app_server', model: '', enabled: true,
      service_tier: 'priority', agent_md: '', skills: [], prompts: [] },
  })).rejects.toThrow('未确认快速模式')
})
it('applies Fast independently of the saved model, reasoning effort, agent.md, skills and prompts', async () => {
  const result = await reasoner('configured').run('researcher', 'ping', {}, new AbortController().signal, {
    runtime: { version: 1, path: '', model: 'runtime-default', api_key_env: '' },
    agent: { id: 'researcher', version: 1, role: 'researcher', name: '研究', description: '', runtime: 'codex_app_server', model: 'configured-native-model', enabled: true,
      service_tier: 'priority', reasoning_effort: 'high', agent_md: 'custom-agent-md', skills: [{ id: 'skill', name: 'source', content: 'custom-skill' }], prompts: [{ id: 'prompt', name: 'rule', content: 'custom-prompt' }] },
  })
  expect(result.output).toEqual({ role: 'researcher', reply: 'ready' })
})
