import { expect, it, vi } from 'vitest'
import { approvalDecision, networkOnly, projectOperation } from '../src/cluster/operation-scope.ts'
import { resolve } from 'node:path'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import type { LiveTurn } from '../src/executor/adapters/codex-reasoner.ts'
it.each(['claude_cli', 'antigravity_cli'] as const)('delivers guidance through the original %s process and session', async runtime => {
  let ready!: (turn: LiveTurn) => void
  const active = new Promise<LiveTurn>(resolve => { ready = resolve })
  const adapter = new NativeCli(runtime, { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), runtime === 'claude_cli' ? 'claude' : 'agy', 'guidance'], timeout_ms: 4000 })
  const starts: string[] = []
  const running = adapter.run('analyst', 'original', {}, new AbortController().signal, undefined,
    { directory: resolve('.'), read_only: false, network_access: true, event: type => { starts.push(type) }, request: async () => ({}) }, turn => { if (turn) ready(turn) })
  const turn = await active, receipt = await turn.steer('supplement-marker')
  if (runtime === 'antigravity_cli') expect(turn.delivery).toBe('native')
  expect(receipt.state).toBe('queued')
  await expect(receipt.confirmation).resolves.toMatchObject({ state: 'delivered' })
  const result = await running
  expect(result.thread_id).toBe('native-cli')
  expect(result.output).toMatchObject({ summary: 'supplement-marker', pid: expect.any(Number) })
  expect(starts.filter(type => type === 'session.started')).toHaveLength(1)
  if (runtime === 'antigravity_cli') expect(result.output).toMatchObject({ prompts: 2 })
  expect((await turn.steer('too late')).state).toBe('rejected')
})
it('shows only native Claude text from the guided tool step', async () => {
  const adapter = new NativeCli('claude_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'claude', 'guidance-text'], timeout_ms: 4000 })
  const text: string[] = []
  const result = await adapter.run('analyst', 'original', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' },
    agent: { id: 'analyst', name: 'Analyst', version: 0, role: 'analyst', runtime: 'claude_cli', enabled: true, model: '', description: '', skills: [], prompts: [], agent_md: '' },
    on_progress: update => { if (update.kind === 'native_message') text.push(update.text) },
  }, { directory: resolve('.'), read_only: false, network_access: true, event() {}, request: async () => ({}) },
  turn => { if (turn) void turn.steer('进展？') })
  expect(text).toEqual(['收到。'])
  expect(result.output).toMatchObject({ summary: '进展？' })
})
it('keeps Claude guidance unknown when stdout never acknowledges the submitted message', async () => {
  let ready!: (turn: LiveTurn) => void
  const active = new Promise<LiveTurn>(resolve => { ready = resolve })
  const adapter = new NativeCli('claude_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'claude', 'guidance-no-ack'], timeout_ms: 4000, steering_timeout_ms: 100 })
  const running = adapter.run('analyst', 'original', {}, new AbortController().signal, undefined,
    { directory: resolve('.'), read_only: false, network_access: true, event: () => {}, request: async () => ({}) }, turn => { if (turn) ready(turn) })
  const receipt = await (await active).steer('supplement-marker')
  await running
  await expect(receipt.confirmation).resolves.toMatchObject({ state: 'unknown' })
})
it('keeps Claude planning tool-free without an execution session', async () => {
  const adapter = new NativeCli('claude_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'claude', 'text-only'], timeout_ms: 4000 })
  expect((await adapter.run('orchestrator', 'plan', {}, new AbortController().signal)).output).toEqual({ reply: 'tool-free text' })
})
it('does not treat a Claude user-message echo as proof of a resumed native session', async () => {
  const adapter = new NativeCli('claude_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'claude', 'resume-echo'] })
  const events: string[] = []
  await expect(adapter.run('executor', 'continue', {}, new AbortController().signal, undefined,
    { directory: resolve('.'), read_only: false, network_access: true, resumed_thread: 'requested',
      event: name => { events.push(name) }, request: async () => ({}) })).rejects.toThrow(/回执|会话/)
  expect(events).not.toContain('session.started')
})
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
it.each(['edit', 'command', 'search', 'mixed', 'full'])('routes Claude %s once to its bound host', async scenario => {
  const requests: { method: string; params: Record<string, unknown> }[] = []
  const edit = scenario === 'edit' || scenario === 'full'
  const tool = edit ? 'Write' : scenario === 'command' ? 'Bash' : 'WebFetch'
  const input = edit ? { file_path: resolve('sample.txt'), content: 'fixture' } : scenario === 'command'
    ? { command: 'synthetic-command' } : { url: 'https://example.invalid', prompt: 'read', ...scenario === 'mixed' && { file_path: 'out' } }
  const script = `
    const send = event => console.log(JSON.stringify({session_id:'native-cli', ...event}))
    const permissionMode = process.argv[process.argv.indexOf('--permission-mode') + 1]
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const item=JSON.parse(line)
      if(item.type==='user') {
        send({type:'system',subtype:'init',permissionMode,tools:['Write','Bash','WebFetch'],mcp_servers:[]})
        send({type:'control_request',request_id:'pending',request:{subtype:'can_use_tool',tool_name:'${tool}',input:${JSON.stringify(input)}}})
      } else {
        if(item.response.response.behavior!=='allow')process.exit(73)
        send({type:'result',subtype:'success',structured_output:{ok:true}})
      }
    })`
  const adapter = new NativeCli('claude_cli', { binary: process.execPath, prefix: ['-e', script, '--'], timeout_ms: 5000 })
  await expect(adapter.run('analyst', 'check', {}, new AbortController().signal, undefined, {
    directory: resolve('.'), permission_mode: scenario === 'full' ? 'full' : 'auto', read_only: false, network_access: true, event() {},
    request: async (method, params) => { requests.push({ method, params }); return { decision: 'accept' } },
  })).resolves.toMatchObject({ output: { ok: true } })
  expect(requests).toMatchObject([{ method: edit ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval',
    params: { harnessTool: true, native_request_id: 'pending', tool, arguments: input, cwd: resolve('.') } }])
})

it.each(['offline-file','online-search','outside-file','mixed-search','guarded-read'])('keeps the Claude guard and routes permitted %s requests once', async scenario => {
  const web = scenario.endsWith('search'), read = scenario === 'guarded-read', normal = read || ['offline-file','online-search'].includes(scenario)
  const input = read ? { file_path: resolve('package.json') } : web ? { url: 'https://example.invalid', prompt: 'inspect', ...!normal && { file_path: '../outside.txt' } }
    : { file_path: resolve(normal ? 'sample.txt' : '../outside.txt'), content: 'fixture' }
  const peer = `
    const send = event => console.log(JSON.stringify({session_id:'claude-guard', ...event}))
    const arg = key => process.argv[process.argv.indexOf(key)+1]
    const tools=arg('--tools').split(','), tool_name='${read ? 'Read' : web ? 'WebFetch' : 'Write'}'
    const settings=JSON.parse(require('node:fs').readFileSync(arg('--settings')))
    if (!settings.permissions.ask.includes(tool_name) || arg('--permission-prompt-tool')!=='stdio') process.exit(41)
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const item=JSON.parse(line)
      if(item.type==='user') {
        send({type:'system',subtype:'init',permissionMode:arg('--permission-mode'),tools,mcp_servers:[]})
        send({type:'control_request',request_id:'permission',request:{subtype:'can_use_tool',tool_name,input:${JSON.stringify(input)}}})
      } else {
        if(item.response.response.behavior!=='allow')process.exit(73)
        send({type:'result',subtype:'success',structured_output:{ok:true}})
      }
    })`
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    const scope = networkOnly(method, params) ? 'network' : projectOperation(resolve('.'), method, params) ? 'project' : 'unknown'
    return { decision: approvalDecision('auto', scope) === 'approve' ? 'accept' : 'decline' }
  })
  const adapter = new NativeCli('claude_cli', { binary: process.execPath, prefix: ['-e', peer, '--'], timeout_ms: 5000 })
  const result = adapter.run('analyst', 'check', {}, new AbortController().signal, undefined, {
    directory: resolve('.'), resourceBoundary: 'workspace', resourcePaths: read || web ? [] : ['.'],
    permission_mode: 'auto', read_only: read || web, network_access: web, request, event() {},
  })
  if (normal) await expect(result).resolves.toMatchObject({ output: { ok: true } })
  else await expect(result).rejects.toThrow(/禁网|额外操作/)
  expect(request).toHaveBeenCalledTimes(normal ? 1 : 0)
  if (read) expect(request.mock.calls[0]![1]).toMatchObject({ tool: 'Read', kind: 'read', guarded_read: true,
    harnessTool: true, native_request_id: 'permission', arguments: input })
})
