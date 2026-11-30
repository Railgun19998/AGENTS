import { expect, it } from 'vitest'
import { resolve } from 'node:path'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
it.each([false, true])('executes Claude file tools with network disabled, read_only=%s', async read_only => {
  const events: { type: string; data: Record<string, unknown> }[] = []
  const adapter = new NativeCli('claude_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'claude', 'offline-resume'] })
  const result = await adapter.run('analyst', '核对本地文件', {}, new AbortController().signal, undefined,
    { directory: resolve('.'), read_only, network_access: false, resumed_thread: 'previous-thread',
      event: (type, data) => { events.push({ type, data }) }, request: async () => ({}) })
  expect(result.output).toMatchObject({ state: 'ready' })
  expect(events.find(event => event.type === 'session.tool_policy')?.data).toMatchObject({ network_access: false, commands: false, read_only })
})
it.each(['offline-unsafe-init', 'offline-mcp', 'offline-no-init', 'offline-unsafe-call'])('rejects a Claude offline policy violation: %s', async scenario => {
  const adapter = new NativeCli('claude_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'claude', scenario] })
  await expect(adapter.run('analyst', '核对文件', {}, new AbortController().signal, undefined,
    { directory: resolve('.'), read_only: false, network_access: false, event: () => {}, request: async () => ({}) })).rejects.toThrow(/禁网/)
})
it('passes Claude image source blocks and source text without changing the native permission mode', async () => {
  const adapter = new NativeCli('claude_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'claude', 'image'] })
  const result = await adapter.run('analyst', '看图', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' },
    agent: { id: 'analyst', version: 0, name: '分析', description: '', role: 'analyst', runtime: 'claude_cli', model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
    attachments: [{ id: 'image', name: 'sample.png', kind: 'image', media_type: 'image/png', bytes: 5, sha256: 'hash', created_at: '', data: 'aW1hZ2U=' }],
  }, { directory: resolve('.'), read_only: false, network_access: true, event: () => {}, request: async () => ({}) })
  expect(result.output).toMatchObject({ state: 'ready' })
})

it.each(['claude_cli', 'antigravity_cli'] as const)('keeps %s native tools and policies, and observes native tool events', async runtime => {
  const events: string[] = []
  const adapter = new NativeCli(runtime, { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), runtime === 'claude_cli' ? 'claude' : 'agy', 'success'] })
  const result = await adapter.run('analyst', 'analyze', {}, new AbortController().signal, undefined,
    { directory: resolve('.'), read_only: false, network_access: true, event: type => { events.push(type) }, request: async () => ({}) })
  expect(result.output).toEqual({ state: 'ready', summary: 'native CLI verified' })
  expect(result.thread_id).toBe('native-cli'); expect(events).toContain('native.tool')
})
it.each(['selected-model', 'inherited-model'])('passes %s to the AGY native tool session argv', async scenario => {
  const adapter = new NativeCli('antigravity_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'agy', scenario] })
  const result = await adapter.run('analyst', 'analyze', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: 'runtime-model', api_key_env: '' },
    agent: { id: 'analyst', version: 0, role: 'analyst', name: '分析', description: '', runtime: 'antigravity_cli',
      model: scenario === 'selected-model' ? 'agent-model' : '', enabled: true, agent_md: '', skills: [], prompts: [] },
  }, { directory: resolve('.'), read_only: false, network_access: true, event: () => {}, request: async () => ({}) })
  expect(result.thread_id).toBe('native-cli')
})
it.each(['claude_cli', 'antigravity_cli'] as const)('passes the chosen effort to %s native execution', async runtime => {
  const adapter = new NativeCli(runtime, { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), runtime === 'claude_cli' ? 'claude' : 'agy', 'effort'] })
  const result = await adapter.run('analyst', 'analyze', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: 'runtime-model', api_key_env: '' },
    agent: { id: 'analyst', version: 0, name: '分析', description: '', role: 'analyst', runtime, model: '', reasoning_effort: 'high', enabled: true, agent_md: '', skills: [], prompts: [] },
  }, { directory: resolve('.'), read_only: false, network_access: true, event: () => {}, request: async () => ({}) })
  expect(result.thread_id).toBe('native-cli')
})
it('does not turn Claude native permission denials into a successful work item', async () => {
  const adapter = new NativeCli('claude_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'claude', 'denied'] })
  const result = await adapter.run('analyst', 'analyze', {}, new AbortController().signal, undefined,
    { directory: resolve('.'), read_only: false, network_access: true, event: () => {}, request: async () => ({}) })
  expect(result.output).toMatchObject({ state: 'blocked' })
})
it('rejects another AGY conversation instead of accepting a foreign success', async () => {
  const adapter = new NativeCli('antigravity_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'agy', 'foreign'] })
  await expect(adapter.run('analyst', 'analyze', {}, new AbortController().signal, undefined,
    { directory: resolve('.'), read_only: false, network_access: true, event: () => {}, request: async () => ({}) })).rejects.toThrow('编号不匹配')
})
it.each(['claude_cli', 'antigravity_cli'] as const)('maps all three workflow modes to %s native permission arguments', async runtime => {
  for (const permission_mode of ['ask', 'auto', 'full'] as const) {
    const adapter = new NativeCli(runtime, { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), runtime === 'claude_cli' ? 'claude' : 'agy', `permission-${permission_mode}`], timeout_ms: 5000 })
    await expect(adapter.run('analyst', 'check policy', {}, new AbortController().signal, undefined,
      { directory: resolve('.'), permission_mode, read_only: false, network_access: true, event: () => {}, request: async () => ({ decision: 'accept' }) })).resolves.toMatchObject({ output: { state: 'ready' } })
  }
})

it('answers Claude permission control requests over the original process connection', async () => {
  const requests: unknown[] = []
  const adapter = new NativeCli('claude_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'claude', 'control'], timeout_ms: 5000 })
  const result = await adapter.run('analyst', 'check approval', {}, new AbortController().signal, undefined,
    { directory: resolve('.'), permission_mode: 'ask', read_only: false, network_access: true, event: () => {}, request: async (method, params) => { requests.push({ method, params }); return { decision: 'accept' } } })
  expect(result.output).toMatchObject({ state: 'ready' }); expect(requests).toHaveLength(1)
})
