/** Exercise the host adapter, its actual MCP relay and the planning probe without an AGY account. */
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { routeInvestigation } from '../src/cluster/investigation-routing.ts'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import { evidenceCollector } from '../src/cluster/meeting-evidence.ts'
import { agyNative } from '../src/executor/adapters/agy-native.ts'
import { agyTools } from '../src/executor/adapters/agy-tool-policy.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const roots: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const config: ReasoningConfiguration = {
  runtime: { version: 1, path: '', model: '', api_key_env: '' },
  agent: { id: 'orchestrator', role: 'orchestrator', name: '总控', runtime: 'antigravity_cli', model: '',
    description: '', agent_md: '', skills: [], prompts: [], version: 1, enabled: true },
  prompt_purpose: 'plan',
}
const native = it.runIf(process.platform === 'win32')
function setup(scenario = 'ok') {
  vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '1')
  const cache = resolve('.cache')
  mkdirSync(cache, { recursive: true })
  const root = mkdtempSync(join(cache, 'agy-plan-')), directory = join(root, 'project')
  roots.push(root)
  vi.stubEnv('USERPROFILE', root)
  mkdirSync(directory)
  const overBudget = ['too-long', 'failed-location', 'denied-completion', 'no-final'].includes(scenario)
  const length = overBudget ? 24001 : scenario.startsWith('parallel-limit') ? 16000 : 0
  writeFileSync(join(directory, 'entry.txt'), length ? 'HEADER\n' + '文'.repeat(length) : 'HEADER\nPRIVATE-LINE-27\nFOOTER')
  if (scenario === 'wide' || scenario.startsWith('parallel')) {
    const guide = Array.from({ length: 105 }, (_, i) => '教材'.repeat(40) + (i < 90 ? '。' : '')).join('\n')
    expect(guide.length).toBe(8594)
    writeFileSync(join(directory, 'guide.txt'), guide)
  }
  if (scenario.startsWith('parallel-double-')) {
    const chapter = Array.from({ length: 80 }, () => '文'.repeat(200)).join('\n')
    for (const name of ['chapter-a.txt', 'chapter-b.txt']) writeFileSync(join(directory, name), chapter)
  }
  writeFileSync(join(directory, 'notes.txt'), 'CONFIDENTIAL-MARKER\nordinary second line')
  writeFileSync(join(root, 'outside.txt'), 'OUTSIDE\nOFF-LIMITS')
  if (scenario === 'hardlink') linkSync(join(root, 'outside.txt'), join(directory, 'alias.txt'))
  if (scenario === 'linked') symlinkSync(root, join(directory, 'linked'), 'junction')
  const abort = new AbortController(), { signal } = abort
  const events: { type: string; data: Record<string, unknown> }[] = []
  let live = true
  const assertWork = () => {
    signal.throwIfAborted()
    if (!live) throw new Error('project revoked')
  }
  const request = vi.fn(async () => ({ decision: 'decline' }))
  const scope: NativeSession = {
    directory, environment: { kind: 'local' }, scope_id: 'planning', purpose: 'master_readonly', read_only: true,
    no_subagents: true, permission_mode: 'ask', network_access: false, assertWork, request,
    event(type, data) {
      events.push({ type, data })
      if (type !== 'native.tool' || data.sessionUpdate !== 'tool_call') return
      if (scenario === 'cancel') abort.abort()
      if (scenario === 'revoked') live = false
    },
  }
  const probe = new PlanningProbe(directory, assertWork, signal, ['CONFIDENTIAL-MARKER'])
  const evidence = evidenceCollector('orchestrator', [])
  const current: ReasoningConfiguration = scenario === 'parallel-limit-discussion' ? { ...config, prompt_purpose: 'task_message' } : config
  const route = routeInvestigation(true, current, scope, probe, undefined, evidence.inspect)
  const session = route.session!, tools = session.investigation_tools!
  const file = join(root, 'permission.txt')
  const permission = () => existsSync(file) ? readFileSync(file, 'utf8') : undefined
  const prompts = () => readFileSync(join(root, 'prompts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const run = () => agyNative('inspect-project-fixture-092', { type: 'object', properties: { marker: { type: 'string' } } },
    signal, current, session, { directory: join(root, 'rules'), binary: process.execPath,
      prefix: [resolve('tests/fixtures/agy-planning-read.mjs'), scenario, directory], timeout_ms: 12000 })
  const privateEvents = () => {
    expect(request).not.toHaveBeenCalled()
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE-LINE-27|CONFIDENTIAL-MARKER|OFF-LIMITS|教材教材|文{20}|entry\.txt|guide\.txt|chapter-[ab]\.txt|notes\.txt|outside\.txt|rawInput|rawOutput|locations|agy-plan-/)
  }
  return { root, scope, probe, run, route, session, tools, permission, events, privateEvents, evidence, prompts }
}

native('selects a single native read entry and shares the project budget with MCP lookups', async () => {
  const h = setup()
  expect(h.tools.nativeRead).toBeTypeOf('function')
  expect(h.route.capabilities.native_project_read).toBe('read_file')
  expect(agyTools(h.session)).toEqual(['read_file'])
  expect(h.tools.definitions.map(t => t.name).sort()).toEqual(['project_find', 'project_list', 'project_search'])
  expect(h.route.permits('project_read')).toBe(false)
  expect(await h.tools.execute('project_read', { path: 'entry.txt', start_line: 2, lines: 1 })).toEqual({ error: 'investigation_denied' })
  for (let i = 0; i < 7; i++) await h.tools.execute('project_list', { path: '.' })
  expect((await h.run()).output).toContain('read-completed')
  expect(h.permission()).toBe('once')
  expect(h.evidence.merge().at(-1)?.source).toBe('entry.txt#2')
  expect(h.tools.receipts?.().at(-1)).toMatchObject({ action: 'read_file', result: { path: 'entry.txt', start_line: 2 } })
  expect(JSON.stringify(h.tools.receipts?.())).not.toContain('PRIVATE-LINE-27')
  writeFileSync(join(h.scope.directory, 'entry.txt'), 'unlocked after successful read')
  expect(h.events.filter(row => row.type === 'native.tool').map(row => row.data)).toEqual([
    expect.objectContaining({ name: 'read_file', toolCallId: 'read-1', status: 'in_progress' }),
    expect.objectContaining({ name: 'read_file', toolCallId: 'read-1', status: 'pending' }),
    expect.objectContaining({ name: 'read_file', toolCallId: 'read-1', status: 'in_progress' }),
    expect.objectContaining({ name: 'read_file', toolCallId: 'read-1', status: 'completed', result_type: 'success' }),
  ])
  h.privateEvents()
  await expect(h.tools.execute('project_list', { path: '.' })).rejects.toThrow('次数超过上限')
}, 16000)

native.each(['wide', 'parallel'])('delivers all 105 lines of an 8594-character Chinese document in one 1–200 read (%s)', async scenario => {
  const h = setup(scenario)
  expect((await h.run()).output).toContain('read-completed')
  expect(h.permission()).toBe('once')
  const parallel = scenario === 'parallel'
  if (parallel) expect(readFileSync(join(h.root, 'permission-2.txt'), 'utf8')).toBe('once')
  const toolEvents = h.events.filter(row => row.type === 'native.tool').map(row => row.data)
  expect(toolEvents.filter(t => t.sessionUpdate === 'tool_call').map(t => t.toolCallId))
    .toEqual(parallel ? ['read-1', 'read-2'] : ['read-1'])
  expect(toolEvents.filter(t => t.status === 'completed').map(t => t.toolCallId))
    .toEqual(parallel ? ['read-2', 'read-1'] : ['read-1'])
  expect(h.events.some(row => row.type === 'permission.rejected')).toBe(false)
  expect(h.evidence.merge().map(e => e.source).sort()).toEqual(parallel ? ['entry.txt#2', 'guide.txt#1'] : ['guide.txt#1'])
  expect(h.tools.receipts?.().at(-1)).toMatchObject({ action: 'read_file', result: { path: 'guide.txt', start_line: 1, requested_end: 200 } })
  expect(JSON.stringify(h.tools.receipts?.())).not.toMatch(/教材教材|PRIVATE-LINE-27/)
  h.privateEvents()
}, 16000)

native('charges each approved range to the same 24000-character budget even while other reads are in flight', () => {
  const h = setup('wide')
  expect(h.probe.capability.max_result_chars).toBe(24000)
  const path = join(h.scope.directory, 'guide.txt')
  const first = h.tools.nativeRead!(path, 1, 200)
  try {
    const second = h.tools.nativeRead!(path, 1, 200)
    try { expect(() => h.tools.nativeRead!(path, 1, 200)).toThrow(/字符预算/) }
    finally { second.close() }
  } finally { first.close() }
  expect(h.tools.receipts?.()).toEqual([])
  expect(h.evidence.merge()).toEqual([])
  writeFileSync(path, 'unlocked after budget check')
})

native('preserves a concurrent approved read and only its evidence after the other read exceeds the shared budget', async () => {
  const h = setup('parallel-limit')
  expect((await h.run()).output).toContain('read-completed')
  expect(h.prompts()).toHaveLength(1)
  expect(h.permission()).toBe('once')
  expect(readFileSync(join(h.root, 'permission-2.txt'), 'utf8')).toBe('reject')
  expect(h.events.filter(row => row.type === 'permission.rejected').map(row => row.data))
    .toEqual([expect.objectContaining({ tool_call_id: 'read-2', reason: expect.stringMatching(/字符预算/) })])
  const terminal = h.events.filter(e => e.type === 'native.tool' && e.data.result_type !== 'pending')
  expect(terminal.map(e => e.data)).toEqual([
    expect.objectContaining({ toolCallId: 'read-2', status: 'failed', result_type: 'error', read_limit: 'result' }),
    expect.objectContaining({ toolCallId: 'read-1', status: 'completed', result_type: 'success' }),
  ])
  expect(terminal[1]?.data).not.toHaveProperty('read_limit')
  expect(h.evidence.merge().map(e => e.source)).toEqual(['guide.txt#1'])
  expect(h.tools.receipts?.()).toMatchObject([{ action: 'read_file', result: { path: 'guide.txt', start_line: 1 } }])
  expect(JSON.stringify(h.tools.receipts?.())).not.toMatch(/教材教材|文{20}/)
  h.privateEvents()
}, 16000)

native.each(['summary', 'empty', 'tool'])('closes an empty planning turn with at most one text-only prompt (%s)', async ending => {
  const h = setup('parallel-limit-' + ending)
  if (ending === 'summary') expect((await h.run()).output).toContain('finalized-from-accepted-evidence')
  else if (ending === 'empty') await expect(h.run()).rejects.toThrow(/字符预算.*未返回最终结果/)
  else await expect(h.run()).rejects.toThrow(/AGY 无工具推理(?:请求了业务工具|返回了业务工具调用)，已终止/)
  const prompts = h.prompts()
  expect(prompts).toHaveLength(2)
  expect(prompts[0]).toMatchObject({ original: true, session: 'planning-read-fixture' })
  expect(prompts[1]).toMatchObject({ original: false, forbidsTools: true, includesBody: false,
    session: prompts[0].session, pid: prompts[0].pid })
  expect(prompts[1].id).not.toBe(prompts[0].id)
  expect(h.permission()).toBe('once')
  expect(readFileSync(join(h.root, 'permission-2.txt'), 'utf8')).toBe('reject')
  expect(h.events.some(e => e.type === 'native.tool' && e.data.toolCallId === 'read-2'
    && e.data.status === 'failed' && e.data.read_limit === 'result')).toBe(true)
  const third = join(h.root, 'permission-3.txt')
  if (existsSync(third)) expect(readFileSync(third, 'utf8')).toMatch(/^(cancelled|reject)$/)
  expect(h.events.some(e => e.type === 'native.tool' && e.data.toolCallId === 'read-3' && e.data.status === 'completed')).toBe(false)
  expect(h.evidence.merge().map(e => e.source)).toEqual(['guide.txt#1'])
  expect(h.tools.receipts?.()).toMatchObject([{ action: 'read_file', result: { path: 'guide.txt', start_line: 1 } }])
  h.privateEvents()
}, 16000)

native('never prompts again for a task discussion even with both a verified read and a terminal budget rejection', async () => {
  const h = setup('parallel-limit-discussion')
  await expect(h.run()).rejects.toThrow(/字符预算.*未返回最终结果/)
  expect(h.prompts()).toHaveLength(1)
  expect(h.evidence.merge().map(e => e.source)).toEqual(['guide.txt#1'])
  h.privateEvents()
}, 16000)

native.each(['complete', 'incomplete', 'unrelated'])('handles the first refusal cancelling two concurrent over-budget reads (%s receipts)', async state => {
  const h = setup('parallel-double-' + state)
  const complete = state === 'complete'
  if (complete) expect((await h.run()).output).toContain('finalized-from-accepted-evidence')
  else if (state === 'unrelated') await expect(h.run()).rejects.toThrow()
  else await expect(h.run()).rejects.toThrow(/原生读取缺少终态回执/)
  const prompts = h.prompts()
  expect(prompts).toHaveLength(complete ? 2 : 1)
  expect(prompts[0]).toMatchObject({ original: true, session: 'planning-read-fixture' })
  if (complete) expect(prompts[1]).toMatchObject({ original: false, forbidsTools: true, includesBody: false,
    session: prompts[0].session, pid: prompts[0].pid })

  // Request 130 is deferred while 131 is waiting. After AGY cancels the group there
  // must be no second permission reply, including during the text-only conclusion.
  const replies = readFileSync(join(h.root, 'batch-replies.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(replies).toEqual([{ id: 131, option: 'reject' }])
  const tools = h.events.filter(row => row.type === 'native.tool').map(row => row.data)
  expect(tools.filter(e => e.sessionUpdate === 'tool_call').map(e => e.toolCallId))
    .toEqual(['list-200', 'read-1', 'read-2', 'list-201', 'read-3', 'read-4'])
  expect(tools.filter(e => e.status === 'completed' && e.result_type === 'success').map(e => e.toolCallId))
    .toEqual(['list-200', 'read-2', 'read-1', 'list-201'])
  expect(tools.filter(e => e.read_limit === 'result').map(e => [e.toolCallId, e.status])).toEqual(
    complete ? [['read-4', 'failed'], ['read-3', 'failed']] : state === 'unrelated'
      ? [['read-3', 'failed'], ['read-4', 'cancelled']] : [['read-4', 'failed']])
  expect(h.tools.receipts?.().map(r => r.action)).toEqual(['project_list', 'read_file', 'read_file', 'project_list'])
  expect(h.evidence.merge().map(e => e.source).sort()).toEqual(['.', 'entry.txt#2', 'guide.txt#1'])
  expect(JSON.stringify(h.tools.receipts?.())).not.toMatch(/教材教材|PRIVATE-LINE-27|文{20}/)
  h.privateEvents()
}, 16000)

native('uses the same read gate for a Windows Conda project without publishing a second text reader', () => {
  const h = setup()
  const scoped = routeInvestigation(true, config, { ...h.scope, environment: {
    kind: 'conda', executable: join(h.root, 'conda.exe'), prefix: join(h.root, 'env'),
  } }, h.probe)
  expect(agyTools(scoped.session!)).toEqual(['read_file'])
  expect(scoped.session!.investigation_tools!.definitions.map(tool => tool.name)).not.toContain('project_read')
  expect(scoped.permits('project_read')).toBe(false)
})

native.each(['budget', 'too-many-lines', 'too-long'])('keeps the final AGY answer after a %s refusal with a Windows failed location', async scenario => {
  const h = setup(scenario)
  if (scenario === 'budget') for (let i = 0; i < 8; i++) await h.tools.execute('project_list', { path: '.' })
  const result = await h.run()
  expect(result.output).toContain('denied')
  expect(h.permission()).toBe('reject')
  const refusal = h.events.find(e => e.type === 'permission.rejected')
  expect(refusal?.data.reason).toMatch(scenario === 'too-many-lines' ? /行/ : /预算/)
  expect(JSON.stringify(h.events)).not.toMatch(/超出当前授权范围|unverified/)
  expect(h.events.filter(e => e.type === 'native.tool').at(-1)?.data).toMatchObject({
    name: 'read_file', toolCallId: 'read-1', status: 'failed', result_type: 'error',
    read_limit: scenario === 'budget' ? 'calls' : scenario === 'too-many-lines' ? 'lines' : 'result',
  })
  expect(h.tools.receipts?.().some(entry => entry.action === 'read_file')).toBe(false)
  expect(h.evidence.merge().some(e => e.source.startsWith('entry.txt'))).toBe(false)
  expect(h.events.some(e => e.type === 'native.tool' && e.data.status === 'completed')).toBe(false)
  h.privateEvents()
}, 16000)

native('reports the specific character budget when a failed Windows read has no final answer', async () => {
  const h = setup('no-final')
  await expect(h.run()).rejects.toThrow(/字符预算.*未返回最终结果/)
  expect(h.prompts()).toHaveLength(1)
  expect(h.permission()).toBe('reject')
  expect(h.evidence.merge()).toEqual([])
  expect(h.tools.receipts?.()).toEqual([])
  h.privateEvents()
}, 16000)

native.each(['failed-location', 'denied-completion'])('refuses a forged terminal frame after a denied read (%s)', async scenario => {
  const h = setup(scenario)
  await expect(h.run()).rejects.toThrow(/回执|校验/)
  expect(h.permission()).toBe('reject')
  expect(h.events.some(e => e.type === 'permission.rejected')).toBe(true)
  expect(h.events.some(e => e.type === 'native.tool' && e.data.status === 'completed')).toBe(false)
  expect(h.evidence.merge()).toEqual([])
  expect(h.tools.receipts?.()).toEqual([])
  h.privateEvents()
}, 16000)

native.each(['secret', 'outside', 'hardlink', 'linked', 'no-once', 'changed-input', 'changed-location', 'revoked', 'cancel'])(
  'never issues an AGY read grant on %s', async scenario => {
    const h = setup(scenario)
    const result = await h.run().then(v => JSON.stringify(v.output), (error: Error) => error.message)
    expect(result).toMatch(scenario === 'cancel' ? /取消/ : ['changed-input', 'changed-location', 'revoked'].includes(scenario)
      ? /回执|校验|project revoked/ : /未获批准/)
    expect(h.events.some(e => e.type === 'native.tool' && e.data.toolCallId === 'read-1')).toBe(true)
    expect([undefined, 'cancelled', 'reject']).toContain(h.permission())
    if (['secret', 'outside', 'hardlink', 'linked', 'no-once'].includes(scenario)) {
      expect(h.permission()).toBe('reject')
      expect(h.events.some(e => e.type === 'permission.rejected')).toBe(true)
    }
    expect(h.events.some(e => e.type === 'native.tool' && e.data.status === 'completed')).toBe(false)
    h.privateEvents()
  }, 16000)

native.each(['no-permission', 'changed-receipt', 'unfinished', 'empty-receipt'])('rejects an unconfirmed read result (%s)', async scenario => {
  const h = setup(scenario)
  await expect(h.run()).rejects.toThrow(/回执|校验/)
  expect(h.permission()).toBe(scenario === 'no-permission' ? undefined : 'once')
  expect(h.evidence.merge()).toEqual([])
  writeFileSync(join(h.scope.directory, 'entry.txt'), 'unlocked after adapter failure')
  expect(h.events.some(e => e.type === 'native.tool' && e.data.status === 'completed')).toBe(false)
  h.privateEvents()
}, 16000)

it('keeps the managed reader when any prerequisite for an isolated native read is missing', () => {
  const h = setup()
  for (const patch of [{ directory: h.root }, { assertWork: undefined }, { no_subagents: false }, { permission_mode: 'full' as const }]) {
    const managed = routeInvestigation(true, config, { ...h.scope, ...patch }, h.probe).session!.investigation_tools!
    expect(managed.nativeRead).toBeUndefined()
    expect(managed.definitions.map(t => t.name)).toContain('project_read')
    if (h.tools.nativeRead) expect(managed.identity).not.toBe(h.tools.identity)
  }
})

native('falls back before dispatch when the CLI can grant reads without asking, and rejects a stale native binding', async () => {
  const h = setup()
  const dir = join(h.root, '.gemini', 'antigravity-cli')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ permissions: { allow: ['read_file(*)'] } }))
  const fallback = routeInvestigation(true, config, h.scope, h.probe)
  expect(fallback.session!.investigation_tools!.nativeRead).toBeUndefined()
  expect(fallback.session!.investigation_tools!.definitions.map(t => t.name)).toContain('project_read')
  await expect(h.run()).rejects.toThrow('未发送')
  expect(h.events.some(e => e.type === 'session.turn')).toBe(false)
  expect(h.permission()).toBeUndefined()
})
