/** Exercise the real AGY adapter and file locks with a scripted ACP child. */
import { createHash } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { attachmentReasoner } from '../src/cluster/attachment-context.ts'
import { attachmentRunKey, type AttachmentRun } from '../src/cluster/attachment-batches.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { routeInvestigation } from '../src/cluster/investigation-routing.ts'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import { evidenceCollector } from '../src/cluster/meeting-evidence.ts'
import { agyNative } from '../src/executor/adapters/agy-native.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { extendHostEnvelope, markHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
import { agyPlanningReads } from '../src/executor/adapters/agy-planning-read.ts'
import { verifyAgyRead } from '../src/executor/adapters/agy-read-evidence.ts'
import { agyTools } from '../src/executor/adapters/agy-tool-policy.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import { clusterHost } from './fixtures/cluster.ts'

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
function setup(scenario = 'ok', purpose = config.prompt_purpose) {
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
  if (scenario.startsWith('owner-review')) writeFileSync(join(directory, 'init-dev-signing.ps1'), '$storePassword = $random\n"storePassword=$storePassword"')
  if (scenario === 'dynamic-python' || scenario === 'mixed-python') {
    writeFileSync(join(directory, 'request.py'), [
      'import os', 'token = os.getenv("MODEL_TOKEN", "")', 'headers = {"Authorization": "Bearer " + token}',
      ...(scenario === 'mixed-python' ? ['password = "blocked-example"'] : []),
    ].join('\n'))
  }
  if (scenario.startsWith('metering-batch')) {
    writeFileSync(join(directory, 'request.py'), [
      'import secrets',
      'def read_password(e):',
      "    password = e.a.creds['password']",
      '    return password',
      'def provision(env):',
      '    password = secrets.token_urlsafe(24)',
      "    admin_creds = dict(username='tester', password=password)",
      '    env.update(dict(JF_P7_PASSWORD=password))',
      '    return admin_creds',
    ].join('\n'))
    writeFileSync(join(directory, 'guide.txt'), 'Guide\nGUIDE-MARKER')
  }
  if (scenario === 'binary') writeFileSync(join(directory, 'bytes.txt'), Buffer.from([0xff, 0xff]))
  if (scenario === 'wide' || scenario.startsWith('parallel')) {
    const guide = Array.from({ length: 105 }, (_, i) => '教材'.repeat(40) + (i < 90 ? '。' : '')).join('\n')
    expect(guide.length).toBe(8594)
    writeFileSync(join(directory, 'guide.txt'), guide)
  }
  if (scenario.startsWith('parallel-double-')) {
    const chapter = Array.from({ length: 80 }, () => '文'.repeat(200)).join('\n')
    for (const name of ['chapter-a.txt', 'chapter-b.txt']) writeFileSync(join(directory, name), chapter)
  }
  if (scenario === 'million') {
    const lines = Array.from({ length: 4500 }, (_, i) => String(i + 1) + '🌍' + '测'.repeat(224) + (i === 4499 ? 'LAST-MARKER' : ''))
    writeFileSync(join(directory, 'entry.txt'), lines.join('\r\n'))
  }
  if (scenario === 'long-line') writeFileSync(join(directory, 'entry.txt'), 'header\n' + '🌍文'.repeat(335000) + 'LAST-MARKER')
  const prefix = scenario === 'boundary-secret' ? 'a'.repeat(262144 - 6) : ''
  writeFileSync(join(directory, 'notes.txt'), prefix + 'CONFIDENTIAL-MARKER\nordinary second line')
  if (scenario.startsWith('local-read-plan-')) {
    mkdirSync(join(directory, 'build'))
    writeFileSync(join(directory, 'build', 'blocked.txt'), 'Build\nOFF-LIMITS')
    writeFileSync(join(directory, 'second.txt'), 'CONFIDENTIAL-MARKER\nsecond')
    writeFileSync(join(directory, 'guide.txt'), 'Guide\nGUIDE-MARKER')
  }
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
    directory, environment: { kind: 'local' }, scope_id: 'planning', purpose: 'master_readonly', read_only: true, readonly_commands: true,
    no_subagents: true, permission_mode: 'ask', network_access: false, assertWork, request,
    resumed_thread: scenario === 'stale' ? 'planning-read-fixture' : undefined,
    event(type, data) {
      events.push({ type, data })
      if (type !== 'native.tool') return
      if (data.status === 'in_progress' && data.sessionUpdate === 'tool_call_update') {
        if (scenario === 'cancel-approved' || scenario === 'metering-batch-first-cancel') abort.abort()
        if (scenario === 'revoke-approved' || scenario === 'metering-batch-first-revoke') live = false
      }
      if (data.sessionUpdate !== 'tool_call') return
      if (scenario === 'cancel') abort.abort()
      if (scenario === 'revoked') live = false
    },
  }
  const probe = new PlanningProbe(directory, assertWork, signal, ['CONFIDENTIAL-MARKER'])
  const evidence = evidenceCollector('orchestrator', [])
  const current: ReasoningConfiguration = { ...config, prompt_purpose: scenario === 'parallel-limit-discussion' ? 'task_message' : purpose }
  const route = routeInvestigation(true, current, scope, probe, undefined, evidence.inspect)
  const session = route.session!, tools = session.investigation_tools!
  const permission = (index = 1) => {
    const file = join(root, index === 1 ? 'permission.txt' : 'permission-' + index + '.txt')
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined
  }
  const prompts = () => readFileSync(join(root, 'prompts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const options = { directory: join(root, 'rules'), binary: process.execPath,
    prefix: [resolve('tests/fixtures/agy-planning-read.mjs'), scenario, directory], timeout_ms: 12000 }
  const run = () => agyNative('inspect-project-fixture-092', { type: 'object', properties: { marker: { type: 'string' } } },
    signal, current, session, options)
  const privateEvents = () => {
    expect(request).not.toHaveBeenCalled()
    expect(JSON.stringify(events)).not.toMatch(/request\.py|bytes\.txt|gone\.txt|MODEL_TOKEN|blocked-example|JF_P7_PASSWORD|GUIDE-MARKER|token_urlsafe/)
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE-LINE-27|CONFIDENTIAL-MARKER|OFF-LIMITS|教材教材|文{20}|entry\.txt|guide\.txt|chapter-[ab]\.txt|notes\.txt|outside\.txt|rawInput|rawOutput|locations|agy-plan-/)
  }
  return { root, scope, probe, run, route, session, tools, permission, events, privateEvents, evidence, prompts, options, current, abort }
}

native('selects a single native read entry and never publishes or executes the four host file functions', async () => {
  const h = setup()
  expect(h.tools.nativeRead).toBeTypeOf('function')
  expect(h.route.capabilities.native_project_read).toBe('read_file')
  expect(agyTools(h.session)).toEqual(['read_file'])
  expect(h.tools.definitions).toEqual([])
  for (const name of ['project_list', 'project_read', 'project_find', 'project_search']) {
    expect(h.route.permits(name)).toBe(false)
    expect(await h.tools.execute(name, { path: 'entry.txt', start_line: 2, lines: 1 })).toEqual({ error: 'investigation_denied' })
  }
  expect(h.route.capabilities.unavailable_project_operations).toEqual(['列目录', '按文件名查找', '跨文件检索正文'])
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
  expect(h.prompts()).toHaveLength(1)
}, 16000)

native.each(['plan', 'meeting', 'consultation', 'task_message'] as const)(
  'keeps the isolated AGY workspace in %s even with a generic read-only command grant', prompt_purpose => {
    const h = setup()
    const route = routeInvestigation(['project_read', 'readonly_command'], { ...config, prompt_purpose }, h.scope, h.probe)
    expect(route.capabilities).not.toHaveProperty('readonly_command')
    expect(route.session!.investigation_tools?.command).toBeUndefined()
    expect(route.session!.investigation_tools?.commandAsync).toBeUndefined()
    expect(agyTools(route.session!)).toEqual(['read_file'])
    expect(route.capabilities.unavailable_project_operations).toEqual(['列目录', '按文件名查找', '跨文件检索正文'])
  })

native.each(['unexpected-command-approval', 'unexpected-command-receipt'])(
  'refuses an unlisted AGY command without reading or promoting its output (%s)', async scenario => {
    const h = setup(scenario)
    await expect(h.run()).rejects.toThrow(/校验|超出当前授权范围/)
    expect(h.prompts()).toHaveLength(1)
    expect(h.permission()).toBe(scenario.endsWith('approval') ? 'reject' : undefined)
    expect(h.evidence.merge()).toEqual([])
    expect(h.tools.receipts?.()).toEqual([])
    expect(h.events.some(row => row.type === 'native.tool' && row.data.status === 'completed')).toBe(false)
    expect(JSON.stringify(h.events)).not.toContain('Get-Content')
    h.privateEvents()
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

native('reproduces the legacy 24000-character rejection and permits all three requests without preflight evidence', () => {
  const h = setup('wide'), path = join(h.scope.directory, 'guide.txt')
  const raw = readFileSync(path, 'utf8')
  const rendered = raw.split('\n').map((row, i) => (i + 1) + ': ' + row).join('\n')
  expect(2 * rendered.length).toBeLessThan(24000)
  expect(3 * rendered.length).toBeGreaterThan(24000)
  const held = Array.from({ length: 3 }, () => h.tools.nativeRead!(path, 1, 200))
  try { expect(() => writeFileSync(path, 'replacement')).toThrow() }
  finally { held.forEach(call => call.close()) }
  expect(h.tools.receipts?.()).toEqual([])
  expect(h.evidence.merge()).toEqual([])
  writeFileSync(path, 'unlocked after all three')
})

native('keeps two concurrent reads that formerly exceeded the project budget and does not request a summary', async () => {
  const h = setup('parallel-limit')
  expect((await h.run()).output).toContain('read-completed')
  expect(h.prompts()).toHaveLength(1)
  expect(h.permission()).toBe('once')
  expect(readFileSync(join(h.root, 'permission-2.txt'), 'utf8')).toBe('once')
  const terminal = h.events.filter(e => e.type === 'native.tool' && e.data.result_type !== 'pending')
  expect(terminal.map(e => e.data)).toEqual([
    expect.objectContaining({ toolCallId: 'read-2', status: 'completed', result_type: 'success' }),
    expect.objectContaining({ toolCallId: 'read-1', status: 'completed', result_type: 'success' }),
  ])
  expect(h.events.some(e => e.type === 'permission.rejected' || 'read_limit' in e.data)).toBe(false)
  expect(h.evidence.merge().map(e => e.source).sort()).toEqual(['entry.txt#2', 'guide.txt#1'])
  expect(h.tools.receipts?.()).toHaveLength(2)
  expect(JSON.stringify(h.tools.receipts?.())).not.toMatch(/教材教材|文{20}/)
  h.privateEvents()
}, 16000)

native.each(['summary', 'empty', 'tool', 'discussion'])('never sends a follow-up summary or tools after empty ACP termination (%s)', async ending => {
  const h = setup('parallel-limit-' + ending)
  await expect(h.run()).rejects.toThrow(/空响应.*未自动重试/)
  expect(h.prompts()).toEqual([expect.objectContaining({ original: true, includesBody: false, session: 'planning-read-fixture' })])
  expect(h.permission()).toBe('once')
  expect(readFileSync(join(h.root, 'permission-2.txt'), 'utf8')).toBe('once')
  expect(existsSync(join(h.root, 'permission-3.txt'))).toBe(false)
  expect(h.evidence.merge().map(e => e.source).sort()).toEqual(['entry.txt#2', 'guide.txt#1'])
  h.privateEvents()
}, 16000)

native.each(['complete', 'incomplete', 'unrelated'])('correlates two sets of parallel receipts, independent of the former budget (%s)', async state => {
  const h = setup('parallel-double-' + state)
  if (state === 'complete') expect((await h.run()).output).toContain('read-completed')
  else if (state === 'unrelated') await expect(h.run()).rejects.toThrow(/校验|回执|授权范围/)
  else await expect(h.run()).rejects.toThrow(/原生读取缺少终态回执/)
  expect(h.prompts()).toHaveLength(1)
  const replies = readFileSync(join(h.root, 'batch-replies.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(replies).toEqual([{ id: 130, option: 'once' }, { id: 131, option: 'once' }])
  const tools = h.events.filter(row => row.type === 'native.tool').map(row => row.data)
  expect(tools.filter(e => e.sessionUpdate === 'tool_call').map(e => e.toolCallId)).toEqual(['read-1','read-2','read-3','read-4'])
  const successful = ['read-2', 'read-1', ...state === 'unrelated' ? [] : ['read-4'], ...state === 'complete' ? ['read-3'] : []]
  expect(tools.filter(e => e.status === 'completed' && e.result_type === 'success').map(e => e.toolCallId)).toEqual(successful)
  expect(h.tools.receipts?.().map(r => r.action)).toEqual(successful.map(() => 'read_file'))
  expect(JSON.stringify(h.tools.receipts?.())).not.toMatch(/教材教材|PRIVATE-LINE-27|文{20}/)
  for (const name of ['chapter-a.txt', 'chapter-b.txt']) writeFileSync(join(h.scope.directory, name), 'unlocked')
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

native.each(['budget', 'too-many-lines', 'too-long', 'long-line', 'million'])('leaves %s read coverage and repetition to the runtime', async scenario => {
  const h = setup(scenario)
  const original = readFileSync(join(h.scope.directory, 'entry.txt'), 'utf8')
  const result = await h.run()
  expect(result.output).toContain('read-completed')
  expect(h.permission()).toBe('once')
  expect(h.prompts()).toHaveLength(1)
  const count = scenario === 'budget' ? 9 : scenario === 'million' ? 16 : 1
  expect(h.events.filter(row => row.type === 'native.tool' && row.data.result_type === 'success')).toHaveLength(count)
  expect(h.events.some(row => row.type === 'permission.rejected' || 'read_limit' in row.data)).toBe(false)
  expect(h.tools.receipts?.()).toHaveLength(count)
  if (scenario === 'million') {
    expect(original.length).toBeGreaterThan(1_000_000)
    expect(Buffer.byteLength(original) * count).toBeGreaterThan(24 * 1024 * 1024)
    const ranges = readFileSync(join(h.root, 'ranges.jsonl'), 'utf8').trim().split('\n').map(row => JSON.parse(row))
    expect(ranges).toHaveLength(16)
    expect(ranges.at(-1)).toEqual(ranges[1])
    expect(ranges.slice(0, 15).flatMap(row => row.selected).join('\n')).toBe(original)
    expect(original.endsWith('LAST-MARKER')).toBe(true)
  }
  expect(readFileSync(join(h.scope.directory, 'entry.txt'), 'utf8')).toBe(original)
  writeFileSync(join(h.scope.directory, 'entry.txt'), 'unlocked')
  h.privateEvents()
}, 16000)

native('does not synthesize a budget failure for an empty final answer after a long line', async () => {
  const h = setup('no-final')
  await expect(h.run()).rejects.toThrow(/空响应.*未自动重试/)
  expect(h.prompts()).toHaveLength(1)
  expect(h.permission()).toBe('once')
  expect(h.evidence.merge().map(item => item.source)).toEqual(['entry.txt#2'])
  h.privateEvents()
}, 16000)

native.each(['truncated', 'forged'])('does not attest to an unmatched %s body, or send any replacement request', async scenario => {
  const h = setup(scenario)
  await h.run()
  expect(h.prompts()).toHaveLength(1)
  expect(h.tools.receipts?.()).toEqual([])
  expect(h.evidence.merge()).toEqual([])
  expect(h.events.filter(row => row.type === 'native.tool').at(-1)?.data).toMatchObject({ result_type: 'unverified' })
  h.privateEvents()
})

it('matches an observed AGY 1.6.4 numbered receipt including carriage returns and detects changed or omitted text', () => {
  const raw = 'first\r\nabc\r\nhello\r\n世界🥭\r\n'
  const output = 'Showing lines 2-4 of 4\n2: abc\r\n3: hello\r\n4: 世界🥭\r'
  expect(verifyAgyRead(output, raw, 2, 4)).toBe(true)
  expect(verifyAgyRead(output + '\n(no newline at end of file)', raw.slice(0, -1), 2, 4)).toBe(true)
  expect(verifyAgyRead(output + '\n(no newline at end of file)', raw, 2, 4)).toBe(false)
  for (const bad of [output.replace('hello', 'HELLO'), output.replace('2-4', '2-3'), output.slice(0, -1), output + '\n'])
    expect(verifyAgyRead(bad, raw, 2, 4)).toBe(false)
})

native('identifies each confirmed receipt with the version actually locked for that call', () => {
  const h = setup(), path = join(h.scope.directory, 'entry.txt')
  const expected = ['first version', 'other version'].map(text => {
    writeFileSync(path, text)
    const lock = h.tools.nativeRead!(path, 1)
    try { expect(lock.completed(text)).toBe(true) }
    finally { lock.close() }
    return createHash('sha256').update(text).digest('hex')
  })
  expect(h.tools.receipts?.().map(row => row.result.sha256)).toEqual(expected)
  expect(JSON.stringify(h.tools.receipts?.())).not.toContain('version')
})

native('validates observed AGY byte continuation on a long line without combining the two receipts', () => {
  const h = setup()
  const path = join(h.scope.directory, 'entry.txt')
  const marker = '9abc'.repeat(9)
  writeFileSync(path, 'head\n' + 'n'.repeat(60000) + marker + '\n')
  const reader = agyPlanningReads(h.session, new AbortController().signal)!
  const first = 'Partial read (lines 2-2 of 2). Showing bytes 0-46080 of 60039 in this line range, truncated at the 46080-byte limit. To read the rest of this line range, call this tool again with the same StartLine and EndLine and ByteOffset=46080.\n2: ' + 'n'.repeat(46077)
  const last = 'Partial read (lines 2-2 of 2). Showing bytes 46080-60039 of 60039 in this line range.\n' + 'n'.repeat(13923) + marker
  try {
    for (const [index, rawOutput] of [first, last].entries()) {
      const rawInput = { Path: path, StartLine: 2, EndLine: 2, ...index ? { ByteOffset: 46080 } : {} }
      const tool = { toolCallId: 'slice-' + index, name: 'read_file', kind: 'read', rawInput }
      reader.frame({ ...tool, sessionUpdate: 'tool_call', status: 'pending' })
      expect(reader.permit(tool)).toBe(true)
      expect(reader.frame({ ...tool, sessionUpdate: 'tool_call_update', status: 'completed', rawOutput })).toBe(true)
    }
  } finally { reader.close() }
  expect(h.tools.receipts?.()).toMatchObject([
    { action: 'read_file', result: { partial: true, display_start_byte: 0, display_end_byte_exclusive: 46080, display_total_bytes: 60039 } },
    { action: 'read_file', result: { partial: true, display_start_byte: 46080, display_end_byte_exclusive: 60039, display_total_bytes: 60039 } },
  ])
  const text = readFileSync(path, 'utf8')
  expect(verifyAgyRead(last, text, 2, 2, 46081)).toBe(false)
  expect(verifyAgyRead(last.replace(marker, 'x'.repeat(36)), text, 2, 2, 46080)).toBe(false)
  expect(verifyAgyRead(first.replace('ByteOffset=46080', 'ByteOffset=46079'), text, 2, 2)).toBe(false)
  expect(verifyAgyRead(last, text, 2, 2)).toBe(false)
  writeFileSync(path,'unlocked')
  expect(JSON.stringify(h.tools.receipts?.())).not.toContain(marker)
})

native.each([{ByteOffset:-1}, {ByteOffset: '1'}, {ByteOffset: 1.5}, {ByteOffset: null}, {StartLine:0}, {EndLine: -1},
  {StartLine:3, EndLine:2}, {Offset: 5}])('rejects invalid native arguments %j before approval', args => {
  const h = setup(), reader = agyPlanningReads(h.session, new AbortController().signal)!
  const tool = { toolCallId: 'bad-range', name: 'read_file', kind: 'read', status: 'pending', sessionUpdate: 'tool_call',
    rawInput: {Path: join(h.scope.directory, 'entry.txt'), ...args} }
  expect(() => reader.frame(tool)).toThrow('校验')
  expect(h.tools.receipts?.()).toEqual([])
})

native.each([
  'cancel-approved', 'revoke-approved', 'disconnect', 'metering-batch-first-cancel', 'metering-batch-first-revoke',
])('releases an approved in-flight lock on %s', async scenario => {
  const h = setup(scenario)
  await expect(h.run()).rejects.toThrow(/取消|校验|提前退出|project revoked/)
  expect(h.permission()).toBe('once')
  expect(h.evidence.merge()).toEqual([])
  if (scenario.startsWith('metering-batch-first')) {
    expect(h.events.some(e => e.type === 'permission.rejected' && e.data.read_reason === 'missing')).toBe(true)
    expect(h.permission(3)).toBeUndefined()
    expect(h.prompts()).toHaveLength(1)
    expect(h.tools.receipts?.()).toEqual([])
    for (const file of ['request.py', 'guide.txt']) writeFileSync(join(h.scope.directory, file), 'unlocked')
  }
  writeFileSync(join(h.scope.directory, 'entry.txt'), 'unlocked')
  h.privateEvents()
})

native('preserves the independent 256-call protocol limit', () => {
  const h = setup()
  const reader = agyPlanningReads(h.session, new AbortController().signal)!
  const frame = (i: number) => ({ sessionUpdate: 'tool_call', toolCallId: 'read-'+i, status: 'pending', name: 'read_file',
    kind: 'read', rawInput: { Path: join(h.scope.directory, 'entry.txt') } })
  try {
    for (let i=0; i<256; i++) reader.frame(frame(i))
    expect(() => reader.frame(frame(256))).toThrow(/协议校验记录超过 256 条/)
  } finally { reader.close() }
})

native.each([
  ['binary', 'bytes.txt', 'format', true],
  ['hardlink', 'alias.txt', 'file', true],
  ['ok', '.env', 'excluded', true],
  ['ok', '../outside.txt', 'scope', false],
] as const)('keeps the file boundary after an earlier sensitive refusal (%s, %s)', (scenario, file, kind, local) => {
  const h = setup(scenario)
  const reader = agyPlanningReads(h.session, new AbortController().signal)!
  const frames = ['entry.txt', 'notes.txt', file, 'other.txt'].map((name, i) => ({
    sessionUpdate: 'tool_call', name: 'read_file', kind: 'read', toolCallId: String(i), status: 'pending',
    rawInput: { Path: join(h.scope.directory, name), StartLine: 2, EndLine: 2 },
  }))
  try {
    for (const frame of frames) reader.frame(frame)
    for (const frame of frames.slice(0, 3)) {
      const accepted = reader.permit(frame)
      expect(accepted).toBe(frame.toolCallId === '0')
      reader.frame({ ...frame, sessionUpdate: 'tool_call_update', status: accepted ? 'completed' : 'failed',
        rawOutput: accepted ? 'PRIVATE-LINE-27' : undefined })
    }
    expect(reader.denial('2')?.kind).toBe(kind)
    expect(reader.independent('3')).toBe(local)
    reader.frame({ ...frames[3], sessionUpdate: 'tool_call_update', status: 'cancelled' })
    expect(reader.summary()?.canFinishPlan).toBe(local)
    expect(h.evidence.merge().map(e => e.source)).toEqual(['entry.txt#2'])
  } finally { reader.close() }
})

native('reports an unknown failure without native strings and refuses new grants in that batch', () => {
  const h = setup(), path = join(h.scope.directory, 'entry.txt')
  const nativeRead = vi.fn(() => { throw new Error('PRIVATE-LINE-27 ' + path) })
  const session = { ...h.session, investigation_tools: { ...h.tools, nativeRead } }
  const reader = agyPlanningReads(session, new AbortController().signal)!
  try {
    for (const id of ['first', 'second']) {
      const tool = { toolCallId: id, name: 'read_file', kind: 'read', rawInput: { Path: path } }
      reader.frame({ ...tool, sessionUpdate: 'tool_call', status: 'pending' })
      expect(reader.permit(tool, id === 'first' ? 'once' : 'cancelled')).toBe(false)
      expect(reader.denial(id)?.reason).toBe(id === 'first' ? 'unknown' : 'cancelled')
      reader.frame({ ...tool, sessionUpdate: 'tool_call_update', status: 'failed' })
    }
    expect(nativeRead).toHaveBeenCalledOnce()
    expect(reader.summary()?.text).toContain('拒绝 1 次，同轮取消 1 次')
    expect(reader.summary()?.first.message).toContain('无法确认')
    expect(JSON.stringify(reader.summary())).not.toMatch(/PRIVATE-LINE-27|entry\.txt/)
  } finally { reader.close() }
})

native('rejects changes to the approved origin, stale declarations and settings before publication', async () => {
  const h = setup()
  const old = { name: 'project_read', description: 'stale', parameters: {} }
  h.tools.definitions.push(old)
  await expect(h.run()).rejects.toThrow('已失效的项目工具')
  h.tools.definitions.pop()
  vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '0')
  await expect(h.run()).rejects.toThrow('未发送')
  expect(h.events.some(e => e.type === 'session.turn')).toBe(false)
  expect(existsSync(join(h.root, 'prompts.jsonl'))).toBe(false)
})

native('rejects replayed retired MCP tool records before sending the new request', async () => {
  const h = setup('stale')
  await expect(h.run()).rejects.toThrow(/已失效的项目工具/)
  expect(h.events.some(e => e.type === 'session.turn')).toBe(false)
  expect(existsSync(join(h.root,'prompts.jsonl'))).toBe(false)
})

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

native('allows only the native read for a verified Python header and checks its terminal receipt', async () => {
  const h = setup('dynamic-python')
  expect((await h.run()).output).toContain('read-completed')
  expect(h.permission()).toBe('once')
  expect(h.tools.receipts?.()).toMatchObject([{ action: 'read_file', result: { path: 'request.py', start_line: 2 } }])
  expect(h.prompts()).toHaveLength(1)
  h.privateEvents()
}, 16000)

native.each(['approve', 'reject', 'unavailable', 'revoke', 'disable'] as const)(
  'waits for the exact owner decision before answering a pinned AGY permission (%s)', async decision => {
    const h = setup('owner-review')
    const gate = Promise.withResolvers<'approve' | 'reject'>()
    const review = vi.fn<NonNullable<NativeSession['review_read']>>(() => gate.promise)
    h.session.review_read = review
    const pending = h.run()
    await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(1), { timeout: 8000 })
    expect(review.mock.calls[0]?.[0]).toEqual({ path: 'init-dev-signing.ps1', first: 2, last: 2 })
    expect(h.permission()).toBeUndefined()
    expect(h.tools.receipts?.()).toHaveLength(0)
    if (decision === 'revoke') h.session.review_read = undefined
    if (decision === 'disable') {
      // A stale response cannot revive a policy removed during this invocation.
      vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '0')
    }
    if (decision === 'unavailable') gate.reject(new Error('review expired'))
    else gate.resolve(decision === 'reject' ? 'reject' : 'approve')
    if (decision === 'approve') {
      expect((await pending).output).toContain('read-completed')
      expect(h.permission()).toBe('once')
      expect(h.tools.receipts?.()).toHaveLength(1)
      expect(h.events.find(e => e.type === 'permission.approved')?.data.decision_source).toBe('owner')
    } else {
      await expect(pending).rejects.toThrow(decision === 'reject' ? /用户明确拒绝/ : /没有用户拒绝记录|授权|校验/)
      expect(h.permission()).toBe('reject')
      expect(h.tools.receipts?.()).toHaveLength(0)
      const denied = h.events.find(e => e.type === 'permission.rejected')?.data
      expect(denied?.read_reason).toBe(decision === 'reject' ? 'user_rejected' : decision === 'unavailable' ? 'review_unavailable' : 'authorization')
    }
    expect(h.prompts()).toHaveLength(1)
    expect(JSON.stringify(h.events)).not.toMatch(/init-dev-signing|storePassword|\$random/)
    h.privateEvents()
  }, 16000)

native('cancels an open read card and ignores a late grant after the invocation stops', async () => {
  const h = setup('owner-review')
  const gate = Promise.withResolvers<'approve' | 'reject'>()
  const review = vi.fn<NonNullable<NativeSession['review_read']>>(() => gate.promise)
  h.session.review_read = review
  const pending = h.run()
  await vi.waitFor(() => expect(review).toHaveBeenCalledTimes(1), { timeout: 8000 })
  const lifetime = review.mock.calls[0]![1]
  expect(lifetime.aborted).toBe(false)
  h.abort.abort()
  expect(lifetime.aborted).toBe(true)
  gate.resolve('approve')
  await expect(pending).rejects.toThrow(/取消|abort/i)
  expect(h.permission()).toBeUndefined()
  expect(h.tools.receipts?.()).toHaveLength(0)
  expect(h.events.some(e => e.type === 'permission.approved')).toBe(false)
  h.privateEvents()
}, 16000)

native.each(['before', 'during'] as const)('keeps an independent read review live if a sibling is missing %s review', async order => {
  const h = setup('owner-review-batch-' + order)
  const gate = Promise.withResolvers<'approve' | 'reject'>()
  const review = vi.fn<NonNullable<NativeSession['review_read']>>(() => gate.promise)
  h.session.review_read = review
  const pending = h.run().catch(error => error as Error)
  await vi.waitFor(() => {
    expect(review).toHaveBeenCalledTimes(1)
    expect(h.events.some(e => e.data.read_reason === 'missing')).toBe(true)
  }, { timeout: 8000 })
  // A premature reject_once aborts outstanding permissions in the real client.
  await new Promise(resolve => setTimeout(resolve, 750))
  expect(h.permission(2)).toBeUndefined()
  expect(h.permission()).toBeUndefined()
  gate.resolve(order === 'before' ? 'approve' : 'reject')
  const result = await pending
  expect(result).toBeInstanceOf(Error)
  expect(h.permission(2)).toBe('reject')
  expect(h.permission()).toBe(order === 'before' ? 'once' : 'reject')
  expect(h.tools.receipts?.()).toHaveLength(order === 'before' ? 1 : 0)
  expect(String(result)).toMatch(order === 'before' ? /完成 1 次，拒绝 1 次/ : /用户明确拒绝/)
  if (order === 'during') expect(String(result)).not.toMatch(/没有用户拒绝记录/)
  expect(h.events.filter(e => e.data.decision_source === 'owner')).toHaveLength(1)
  h.privateEvents()
}, 16000)

native.each(['auto', 'full', 'reject'] as const)(
  'uses the same project setting for an external AGY text file (%s)', async variant => {
    const h = setup('outside')
    const gate = Promise.withResolvers<'approve' | 'reject'>()
    const review = vi.fn<NonNullable<NativeSession['review_read']>>(() => gate.promise)
    h.session.review_read = review
    h.session.file_permission_mode = variant === 'full' ? 'full' : 'auto'
    const pending = h.run()
    if (variant !== 'full') {
      await vi.waitFor(() => expect(review).toHaveBeenCalledOnce(), { timeout: 8000 })
      expect(review.mock.calls[0]?.[0]).toEqual({ path: join(h.root, 'outside.txt'), first: 2, last: 2, reason: 'external' })
      expect(h.permission()).toBeUndefined()
      expect(h.tools.receipts?.()).toHaveLength(0)
      gate.resolve(variant === 'reject' ? 'reject' : 'approve')
    }
    if (variant === 'reject') await expect(pending).rejects.toThrow(/用户明确拒绝/)
    else expect((await pending).output).toContain('read-completed')
    expect(h.permission()).toBe(variant === 'reject' ? 'reject' : 'once')
    if (variant === 'full') expect(review).not.toHaveBeenCalled()
    expect(h.prompts()).toHaveLength(1)
    h.privateEvents()
  }, 16000)

native.each(['auto', 'full', 'ask', 'reject-one', 'missing'] as const)(
  'routes the seven simultaneous ordinary chat files individually (%s)', async variant => {
    const h = setup('project-batch', 'chat')
    const root = h.scope.directory
    const names = ['AGENTS.md', 'AGENTS交接说明.md', 'README.md', '开发文档.md', '开发进度.md',
      'artifacts/p7-device/build/manifest.json', 'artifacts/p7-device/build/signing-fingerprint.txt']
    mkdirSync(join(root, 'artifacts/p7-device/build'), { recursive: true })
    for (const [i, name] of names.entries()) {
      if (variant !== 'missing' || i !== 6) writeFileSync(join(root, name), 'header\nfixture-' + i)
    }
    const mode = variant === 'reject-one' ? 'ask' : variant === 'missing' ? 'auto' : variant
    const review = vi.fn<NonNullable<NativeSession['review_read']>>(async scope =>
      variant === 'reject-one' && scope.path === names[6] ? 'reject' : 'approve')
    const session: NativeSession = { ...h.scope, purpose: undefined, readonly_commands: undefined,
      permission_mode: mode === 'full' ? 'ask' : mode, file_permission_mode: mode,
      review_read: review, agy_read: h.tools.nativeRead }
    const result = await agyNative('inspect-project-fixture-092', { type: 'object', properties: { marker: { type: 'string' } } },
      h.abort.signal, h.current, session, h.options)
    const denied = variant === 'missing' || variant === 'reject-one'
    expect(review.mock.calls.map(([scope]) => scope.path)).toEqual(mode === 'ask' ? [names[6], names[5]] : [])
    expect(names.map((_, i) => h.permission(i + 1))).toEqual([...Array(6).fill('once'), denied ? 'reject' : 'once'])
    expect(h.events.filter(e => e.type === 'permission.cancelled')).toHaveLength(0)
    expect(h.tools.receipts?.()).toHaveLength(denied ? 6 : 7)
    if (denied) {
      expect(result.native_output).toBe(false)
      expect(h.events.find(e => e.type === 'permission.rejected')?.data.decision_source)
        .toBe(variant === 'missing' ? 'host' : 'owner')
    } else expect(result.output).toContain('read-completed')
    expect(h.prompts()).toHaveLength(1)
    h.privateEvents()
  }, 16000)

native('does not offer a manual override for known secrets', async () => {
  const h = setup('secret')
  const review = vi.fn<NonNullable<NativeSession['review_read']>>()
  h.session.review_read = review
  await expect(h.run()).rejects.toThrow(/敏感内容.*没有用户拒绝记录/)
  expect(review).not.toHaveBeenCalled()
  expect(h.permission()).toBe('reject')
  expect(h.events.find(e => e.type === 'permission.rejected')?.data.decision_source).toBe('host')
  h.privateEvents()
}, 16000)

native('checks an independent registered read after refusing a sensitive file in the same batch', async () => {
  const h = setup('denied-batch')
  await expect(h.run()).rejects.toThrow(/敏感内容.*完成 1 次，拒绝 1 次，同轮取消 0 次/)
  expect(h.permission()).toBe('reject')
  expect(h.permission(2)).toBe('once')
  expect(h.events.filter(e => e.type === 'permission.rejected')).toHaveLength(1)
  expect(h.events.filter(e => e.type === 'permission.cancelled')).toHaveLength(0)
  expect(h.tools.receipts?.()).toMatchObject([{ action: 'read_file', result: { path: 'entry.txt' } }])
  expect(h.evidence.merge().map(e => e.source)).toEqual(['entry.txt#2'])
  expect(h.prompts()).toHaveLength(1)
  h.privateEvents()
}, 16000)

native.each(['denied-batch-late', 'denied-batch-duplicate', 'outside-batch'])(
  'keeps host refusals for late calls, repeated paths and scope violations (%s)', async scenario => {
    const h = setup(scenario), independent = scenario !== 'outside-batch'
    await expect(h.run()).rejects.toThrow(/拒绝 1 次，同轮取消 1 次.*宿主取消/)
    expect(h.permission()).toBe('reject')
    expect(h.permission(2)).toBe(independent ? 'once' : 'reject')
    if (independent) expect(h.permission(3)).toBe('reject')
    expect(h.events.filter(e => e.type === 'permission.cancelled').map(e => e.data.tool_call_id))
      .toEqual([independent ? 'read-3' : 'read-2'])
    expect(h.events.filter(e => e.type === 'permission.rejected').map(e => e.data.read_reason))
      .toEqual([independent ? 'sensitive' : 'scope'])
    expect(h.evidence.merge().map(e => e.source)).toEqual(independent ? ['entry.txt#2'] : [])
    expect(h.prompts()).toHaveLength(1)
    h.privateEvents()
  }, 16000)

native.each(['incomplete', 'unverified'])(
  'does not count a permitted sibling with an %s receipt as a verified read', async kind => {
    const h = setup('denied-batch-' + kind)
    await expect(h.run()).rejects.toThrow(kind === 'incomplete' ? /原生读取缺少终态回执/
      : /完成 0 次，拒绝 1 次，同轮取消 0 次.*未核验/)
    expect(h.permission(2)).toBe('once')
    expect(h.tools.receipts?.()).toEqual([])
    expect(h.evidence.merge()).toEqual([])
    expect(h.prompts()).toHaveLength(1)
    writeFileSync(join(h.scope.directory, 'entry.txt'), 'unlocked')
    h.privateEvents()
  }, 16000)

const localReadPlans = ['resume', 'reverse', 'double', 'missing', 'two-missing', 'direct',
  'no-data', 'early'].map(kind => 'local-read-plan-' + kind)
native.each(['secret', 'mixed-python', 'sensitive-plan-direct', 'sensitive-plan-resume', ...localReadPlans])('validates a plan separately from a refusal, without reprompting the original task (%s)', async scenario => {
  const h = setup(scenario)
  const local = new AgyReasoner(h.options)
  const run = local.run.bind(local)
  const correction = vi.spyOn(local, 'runRaw').mockRejectedValue(new Error('unexpected format correction'))
  const calls = vi.spyOn(AgyReasoner.prototype, 'run').mockImplementation((role, input, schema, signal) =>
    run(role, input, schema, signal, h.current, h.session))
  const usage = vi.fn(), progress = vi.fn()
  h.current.on_token_usage = usage
  h.current.on_progress = progress
  const host = clusterHost()
  try {
    host.store.cluster.projects.save({ ...host.store.cluster.projects.get('fixture-project')!, working_directory: h.scope.directory })
    const settings = new ClusterSettings(host.store)
    const { id, version, ...master } = settings.agents().find(agent => agent.id === 'orchestrator')!
    settings.saveAgent(id, { ...master, runtime: 'antigravity_cli', expected_version: version },
      { actor: 'local-owner', idempotency_key: 'agy-refusal' })
    const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', mode: 'plan',
      goal: 'inspect-project-fixture-092', network_access: false }, { 'idempotency-key': 'refuse-project-read' })
    const task = created.body.task.id as string
    await vi.waitFor(() => expect(['completed', 'failed']).toContain(host.store.cluster.groups.get(task)?.planning?.state), { timeout: 12000 })
    const detail = host.engine.taskGroup(task, 'local-owner')
    expect(h.events.some(e => e.type === 'native.result')).toBe(true)
    expect(h.events.some(e => e.type === 'report.format_correction')).toBe(false)
    expect(correction).not.toHaveBeenCalled()
    expect(calls).toHaveBeenCalledOnce()
    expect(detail.grant).toBeUndefined()
    expect(detail.approvals).toEqual([])
    expect(detail.work_items).toEqual([])
    h.privateEvents()
    if (localReadPlans.includes(scenario)) {
      const direct = scenario.endsWith('direct'), noData = scenario.endsWith('no-data')
      const twoMissing = scenario.endsWith('two-missing')
      const other = scenario.endsWith('double') ? 'sensitive' : scenario.endsWith('missing') ? 'missing' : 'excluded'
      expect([1, 2, 3, 4].map(h.permission)).toEqual(['once', 'once', 'reject', 'reject'])
      expect(h.events.filter(e => e.type === 'permission.rejected').map(e => e.data.read_reason).sort())
        .toEqual([twoMissing ? 'missing' : 'sensitive', other].sort())
      expect(h.events.filter(e => e.type === 'permission.cancelled')).toHaveLength(0)
      expect(h.evidence.merge().map(e => e.source)).toEqual(noData ? [] : ['entry.txt#2'])
      expect(h.events.filter(e => e.type === 'native.tool' && e.data.status === 'failed')).toHaveLength(noData ? 4 : 3)
      expect(JSON.stringify([h.events, progress.mock.calls])).not.toMatch(/second\.txt|blocked\.txt|CONFIDENTIAL-MARKER|OFF-LIMITS/)
      if (noData || scenario.endsWith('early')) {
        expect(detail.task.planning?.state).toBe('failed')
        expect(host.store.cluster.plans.count(task)).toBe(0)
        expect(h.prompts()).toHaveLength(1)
        return
      }
      expect(detail.task.planning?.error).toBeUndefined()
      expect(detail.task.stage).toBe('awaiting_plan_approval')
      expect(host.store.cluster.plans.count(task)).toBe(1)
      const summary = progress.mock.calls.at(-1)?.[0].text
      expect(summary).toMatch(/4 次.*完成 1 次.*拒绝 2 次.*另有 1 次失败或无法确认/)
      expect(summary).not.toMatch(/一个文件因敏感/)
      if (twoMissing) expect(summary).not.toContain('敏感')
      else expect(summary).toContain(other === 'sensitive' ? '敏感内容被拦截 2 次' : '敏感内容被拦截 1 次')
      if (other === 'missing') expect(summary).toContain(twoMissing ? '文件缺失 2 次' : '文件缺失 1 次')
      if (other === 'excluded') expect(summary).toMatch(/排除.*1 次/)
      const prompts = h.prompts()
      expect(prompts).toHaveLength(direct ? 1 : 2)
      expect(prompts[0].original).toBe(true)
      if (!direct) expect(prompts[1]).toMatchObject({ pid: prompts[0].pid, session: prompts[0].session,
        original: false, includesBody: false, forbidsTools: true })
      expect(usage.mock.calls.map(([u]) => u.counts.total_tokens)).toEqual(direct ? [30] : [50, 30])
      expect(new Set(usage.mock.calls.map(([u]) => u.id)).size).toBe(usage.mock.calls.length)
      return
    }
    if (scenario.startsWith('sensitive-plan-')) {
      const resume = scenario.endsWith('resume')
      expect(detail.task.planning?.error).toBeUndefined()
      expect(host.store.cluster.plans.count(task)).toBe(1)
      expect(detail.task.stage).toBe('awaiting_plan_approval')
      expect(h.events.filter(e => e.type === 'permission.rejected')).toHaveLength(1)
      expect(h.events.filter(e => e.type === 'permission.cancelled')).toHaveLength(0)
      expect(h.permission(23)).toBe('once')
      expect(h.events.filter(e => e.type === 'native.tool' && e.data.status === 'cancelled').map(e => e.data.toolCallId))
        .toEqual(['read-23'])
      expect(h.events.filter(e => e.type === 'native.tool' && e.data.result_type === 'success')).toHaveLength(18)
      expect(h.evidence.merge().map(e => e.source)).toEqual(['entry.txt#2'])
      expect(progress.mock.calls.at(-1)?.[0].text).toMatch(/未读取.*23 次.*18 次.*拒绝 1 次.*取消 1 次.*3 次/)
      expect(progress.mock.calls.at(-1)?.[0].text).toContain('AGY 自行取消')
      expect(JSON.stringify(progress.mock.calls)).not.toMatch(/notes\.txt|entry\.txt|CONFIDENTIAL-MARKER|PRIVATE-LINE-27/)
      expect(h.prompts()).toHaveLength(resume ? 2 : 1)
      const [initial, next] = h.prompts()
      expect(initial.original).toBe(true)
      if (resume) expect(next).toMatchObject({ pid: initial.pid, session: initial.session, original: false, includesBody: false, forbidsTools: true })
      expect(usage.mock.calls.map(([u]) => u.counts.total_tokens)).toEqual(resume ? [50, 30] : [30])
      expect(new Set(usage.mock.calls.map(([u]) => u.id)).size).toBe(usage.mock.calls.length)
      return
    }
    expect(detail.task.planning?.state).toBe('failed')
    expect(detail.task.planning?.error).toContain('未获批准')
    expect(detail.task.planning?.error).toContain('敏感内容')
    expect(JSON.stringify(detail.task.planning)).not.toMatch(/notes\.txt|CONFIDENTIAL-MARKER|ZodError|定向修正|blocked-example|MODEL_TOKEN/)
    expect(detail.task.planning?.diagnostic).toMatchObject({ phase: 'runtime', runtime: 'antigravity_cli', read_reason: 'sensitive' })
    expect(JSON.stringify(detail.events)).not.toMatch(/request\.py|blocked-example|MODEL_TOKEN|CONFIDENTIAL-MARKER/)
    if (scenario === 'mixed-python') {
      expect(detail.task.planning?.error).toContain('request.py 第 4 行')
      expect(detail.task.planning?.error).toContain('18 次，完成 13 次，拒绝 1 次，同轮取消 4 次')
      expect(detail.task.planning?.error).toContain('AGY 自行取消')
      expect(h.events.filter(e => e.type === 'native.tool' && e.data.read_reason === 'cancelled')).toHaveLength(4)
      expect(h.events.filter(e => e.type === 'native.tool' && e.data.read_reason === 'sensitive')).toHaveLength(1)
      expect(h.tools.receipts?.()).toHaveLength(13)
      expect(readFileSync(join(h.root, 'permission-14.txt'), 'utf8')).toBe('reject')
    } else expect(h.permission()).toBe('reject')
    expect(h.prompts()).toHaveLength(1)
    expect(host.store.cluster.plans.count(task)).toBe(0)
  } finally { host.close(); calls.mockRestore(); correction.mockRestore() }
}, 16000)

const guardedSchema = markHostEnvelope({ type: 'object', required: ['response'], properties: { response: { anyOf: [
  { type: 'object', required: ['steps'], properties: { steps: { type: 'array', items: {} } } },
  { type: 'object', required: ['action'], properties: { action: { const: 'read_memory' } } },
] } } })
native.each(['local-read-plan-no-receipt', 'local-read-plan-cancelled'])(
  'requires a failed receipt for each rejected file before continuing a plan (%s)', async scenario => {
    const h = setup(scenario), cancelled = scenario.endsWith('cancelled')
    await expect(agyNative('inspect-project-fixture-092', guardedSchema, new AbortController().signal, h.current, h.session, h.options))
      .rejects.toThrow(cancelled ? /未获批准/ : /缺少终态回执/)
    expect([1, 2, 3, 4].map(h.permission)).toEqual(['once', 'once', 'reject', 'reject'])
    expect(h.evidence.merge().map(e => e.source)).toEqual(['entry.txt#2'])
    expect(h.events.filter(e => e.type === 'native.tool' && e.data.status === 'failed').map(e => e.data.toolCallId).sort())
      .toEqual(['read-2', 'read-3'])
    expect(h.events.filter(e => e.type === 'native.tool' && e.data.status === 'cancelled').map(e => e.data.toolCallId))
      .toEqual(cancelled ? ['read-4'] : [])
    expect(h.prompts()).toHaveLength(1)
    h.privateEvents()
  }, 16000)

const noFollowup = ['missing', 'cancelled', 'forged', 'one-forged', 'no-reject', 'stale', 'late']
native.each([...noFollowup, 'empty', 'mismatch', 'action', 'tool', 'frame', 'question'])(
  'never accepts a plan with incomplete evidence or an unsafe continuation (%s)', async kind => {
    const h = setup('sensitive-plan-' + kind)
    await expect(agyNative('inspect-project-fixture-092', guardedSchema, new AbortController().signal, h.current, h.session, h.options))
      .rejects.toThrow(/敏感内容|回执|会话|工具|授权/)
    expect(h.prompts()).toHaveLength(noFollowup.includes(kind) ? 1 : 2)
    if (kind === 'no-reject') {
      expect(h.permission(23)).toBe('cancelled')
      expect(h.events.filter(e => e.type === 'permission.cancelled').map(e => e.data.tool_call_id)).toEqual(['read-23'])
    }
    if (kind === 'one-forged') {
      const reads = h.events.filter(e => e.type === 'native.tool' && e.data.status === 'completed')
      expect(reads.filter(e => e.data.result_type === 'success')).toHaveLength(17)
      expect(reads.filter(e => e.data.result_type === 'unverified').map(e => e.data.toolCallId)).toEqual(['read-1'])
    }
    expect(h.events.some(e => e.data.toolCallId === 'read-24' && e.data.result_type === 'success')).toBe(false)
    writeFileSync(join(h.scope.directory, 'entry.txt'), 'lock released')
    h.privateEvents()
  }, 16000)

native('keeps the idle watchdog active during a tool-free plan continuation', async () => {
  const h = setup('sensitive-plan-progress')
  const result = await agyNative('inspect-project-fixture-092', guardedSchema, new AbortController().signal, h.current, h.session,
    { ...h.options, idle_timeout_ms: 500 })
  expect(result.output).toMatchObject({ response: { title: '核对资料' } })
  expect(h.prompts()).toHaveLength(2)
  h.privateEvents()
}, 16000)

native('rechecks the project binding before sending a continuation', async () => {
  const h = setup('sensitive-plan-resume')
  h.current.on_progress = update => {
    if (update.text.includes('只用已核实')) h.session.investigation_tools = undefined
  }
  await expect(agyNative('inspect-project-fixture-092', guardedSchema, new AbortController().signal, h.current, h.session, h.options))
    .rejects.toThrow(/授权/)
  expect(h.prompts()).toHaveLength(1)
  h.privateEvents()
}, 16000)

function refusedTask(purpose: 'result' | 'task_message', scenario: string) {
  const h = setup(scenario, purpose)
  const adapter = new AgyReasoner(h.options)
  const correction = vi.spyOn(adapter, 'runRaw').mockRejectedValue(new Error('unexpected format correction'))
  const field = purpose === 'result' ? 'questions' : 'forward'
  const reply = { type: 'object', additionalProperties: false, required: ['reply', field],
    properties: { reply: { type: 'string', minLength: 1 }, [field]: purpose === 'result' ? { type: 'array', maxItems: 0 } : { type: 'null' } } }
  const { schema } = extendHostEnvelope(reply, [{ type: 'object', required: ['action'], properties: { action: { const: 'read_memory' } } }])
  const check = () => {
    expect(correction).not.toHaveBeenCalled()
    expect(h.events.some(e => e.type === 'report.format_correction')).toBe(false)
    expect(h.events.filter(e => e.type === 'native.result')).toHaveLength(1)
    expect(h.events.filter(e => e.type === 'permission.rejected')).toHaveLength(1)
    expect(h.prompts()).toHaveLength(1)
    if (!scenario.startsWith('metering-batch')) {
      expect(h.permission()).toBe('reject')
      expect(h.tools.receipts?.()).toHaveLength(scenario === 'denied-batch' ? 1 : 0)
    }
    h.privateEvents()
  }
  return { adapter, schema, config: h.current, session: h.session, check, h }
}

native.each(['metering-batch', 'metering-batch-first'])(
  'verifies all three available files independently of a missing sibling and approval order (%s)', async scenario => {
    const { h, adapter, schema, check } = refusedTask('result', scenario)
    const result = await adapter.run('orchestrator', 'inspect-project-fixture-092', schema, new AbortController().signal, h.current, h.session)
    expect(result.native_output).toBe(false)
    expect(result.output).toEqual({ response: {
      reply: expect.stringMatching(/项目文件不存在。.*原生读取共 4 次，完成 3 次，拒绝 1 次，同轮取消 0 次/), questions: [],
    } })
    check()
    expect([1, 2, 3, 4].map(h.permission)).toEqual(['once', 'once', 'reject', 'once'])
    expect(h.events.filter(e => e.type === 'permission.rejected').map(e => e.data))
      .toMatchObject([{ tool_call_id: 'read-3', read_reason: 'missing' }])
    expect(h.events.some(e => e.type === 'permission.cancelled')).toBe(false)
    expect(h.tools.receipts?.().map(r => r.result.path)).toEqual(['guide.txt', 'entry.txt', 'request.py'])
    expect(h.evidence.merge().map(e => e.source).sort()).toEqual(['entry.txt#2', 'guide.txt#2', 'request.py#2'])
    expect(JSON.stringify(result.output)).not.toMatch(/request\.py|gone\.txt|JF_P7_PASSWORD|PRIVATE-LINE-27|GUIDE-MARKER|agy-plan-/)
  }, 16000)

native.each(['missing', 'sensitive'])(
  'lets approved reads finish before reject_once aborts the native batch (%s)', async reason => {
    const { h, adapter, schema, check } = refusedTask('result', 'metering-batch-abort-' + reason)
    const result = await adapter.run('orchestrator', 'inspect-project-fixture-092', schema, new AbortController().signal, h.current, h.session)
    check()
    expect(result.native_output).toBe(false)
    expect(result.output).toEqual({ response: {
      reply: expect.stringMatching(/原生读取共 4 次，完成 3 次，拒绝 1 次，同轮取消 0 次/), questions: [],
    } })
    const replies = readFileSync(join(h.root, 'batch-replies.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
    expect(replies.at(-1)).toEqual({ id: 102, option: 'reject' })
    expect([1, 2, 3, 4].map(h.permission)).toEqual(['once', 'once', 'reject', 'once'])
    expect(h.events.filter(e => e.type === 'permission.rejected').map(e => e.data.read_reason)).toEqual([reason])
    expect(h.tools.receipts?.().map(r => r.result.path).sort()).toEqual(['entry.txt', 'guide.txt', 'request.py'])
    expect(h.evidence.merge().map(e => e.source).sort()).toEqual(['entry.txt#2', 'guide.txt#2', 'request.py#2'])
  }, 16000)

native('rejects end_turn before a deferred refusal and its terminal receipt', async () => {
  const { h, adapter, schema } = refusedTask('result', 'metering-batch-end-before-refusal')
  h.session.on_read_gap = vi.fn()
  await expect(adapter.run('orchestrator', 'inspect-project-fixture-092', schema, new AbortController().signal, h.current, h.session))
    .rejects.toThrow(/回执|审批|拒绝/)
  expect(h.events.some(e => e.type === 'native.result')).toBe(false)
  expect(h.session.on_read_gap).not.toHaveBeenCalled()
  expect(h.prompts()).toHaveLength(1)
  expect(h.tools.receipts?.()).toEqual([])
  h.privateEvents()
}, 16000)

native.each(['plain', 'control', 'action', 'question', 'forward', 'early'])(
  'accepts only a plain post-receipt analysis for a blocked result (%s)', async kind => {
    const { h, adapter, check } = refusedTask('result', 'metering-batch-result-' + kind)
    const gap = vi.fn()
    h.session.on_read_gap = gap
    // Allow action-shaped responses at the schema layer to exercise the narrower host check.
    const schema = markHostEnvelope({ type: 'object', required: ['response'], properties: { response: { type: 'object' } } })
    const result = await adapter.run('orchestrator', 'inspect-project-fixture-092', schema, new AbortController().signal, h.current, h.session)
    check()
    expect(gap).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/核验通过 3 次.*文件缺失 1 次/),
      kind === 'plain' ? '已核对部分文件' : undefined)
    expect(result.native_output).toBe(false)
    expect(result.output).toEqual({ response: { reply: expect.stringMatching(/项目文件不存在。.*完成 3 次/), questions: [] } })
    expect(JSON.stringify(result.output)).not.toMatch(/已核对部分文件|resume_stalled|read_memory|继续？|unused/)
  }, 16000)

native.each([
  ['result', 'denied-command', /只读调查/],
  ['task_message', 'denied-batch', /敏感内容.*完成 1 次，拒绝 1 次，同轮取消 0 次/],
] as const)('returns a terminal permission notice for %s without model correction or actions', async (purpose, scenario, reason) => {
  const h = refusedTask(purpose, scenario)
  const result = await h.adapter.run('orchestrator', 'inspect-project-fixture-092', h.schema, new AbortController().signal, h.config, h.session)
  h.check()
  expect(result.native_output).toBe(false)
  expect(result.output).toEqual({ response: { reply: expect.stringMatching(reason),
    ...purpose === 'result' ? { questions: [] } : { forward: null } } })
  expect(JSON.stringify(result.output)).not.toMatch(/CONFIDENTIAL-MARKER|PRIVATE-LINE-27|notes\.txt|agy-plan-/)
}, 16000)

native.each(['task_message', 'result'] as const)('pauses an unconfirmed attachment batch after a terminal refusal (%s)', async purpose => {
  const h = refusedTask(purpose, 'secret')
  if (purpose === 'result') h.session.on_read_gap = vi.fn()
  const host = clusterHost(), owner = 'local-owner', turn = 'refusal'
  try {
    const scope = host.orchestrator.conversations.create({}, { actor: owner, idempotency_key: turn }).conversation.id
    const archive = host.store.cluster.attachments
    const file = await archive.save({ name: 'sample.txt', data: Buffer.from('sample').toString('base64') }, owner)
    archive.bind([file.id], scope, owner)
    const adapter = attachmentReasoner(host.store, scope, owner, turn, h.adapter)
    await expect(adapter.run('orchestrator', '{}', h.schema, new AbortController().signal,
      { ...h.config, attachments: [archive.read(file.id, owner)] }, h.session)).rejects.toMatchObject({
      errorClass: 'permission', message: expect.stringMatching(/未获批准[\s\S]*敏感内容/),
    })
    h.check()
    if (purpose === 'result') expect(h.session.on_read_gap).not.toHaveBeenCalled()
    expect(host.store.get<AttachmentRun>(attachmentRunKey(scope, turn))).toMatchObject({
      state: 'paused', batches: [{ state: 'unknown', attempts: 1 }],
    })
    expect(archive.list(scope, owner)[0]?.observation).toBeUndefined()
  } finally { host.close() }
}, 16000)

native.each(['meeting', 'consultation', 'task_message'] as const)('retains the refusal notice for %s', async purpose => {
  const h = setup('secret', purpose)
  const result = await h.run()
  expect(result.native_output).toBe(false)
  expect(JSON.stringify(result.output)).toContain('未获批准')
  expect(h.permission()).toBe('reject')
  h.privateEvents()
}, 16000)

native.each(['secret', 'boundary-secret', 'outside', 'hardlink', 'linked', 'no-once', 'changed-input', 'changed-location', 'revoked', 'cancel', 'binary', 'missing'])(
  'never issues an AGY read grant on %s', async scenario => {
    const h = setup(scenario)
    const result = await h.run().then(v => JSON.stringify(v.output), (error: Error) => error.message)
    expect(result).toMatch(scenario === 'cancel' ? /取消/ : ['changed-input', 'changed-location', 'revoked'].includes(scenario)
      ? /回执|校验|project revoked/ : /未获批准/)
    expect(h.events.some(e => e.type === 'native.tool' && e.data.toolCallId === 'read-1')).toBe(true)
    expect([undefined, 'cancelled', 'reject']).toContain(h.permission())
    const reason: Record<string, string> = { secret: 'sensitive', 'boundary-secret': 'sensitive', outside: 'scope',
      hardlink: 'file', linked: 'file', binary: 'format', missing: 'missing', revoked: 'authorization', 'no-once': 'authorization' }
    if (reason[scenario]) expect(h.events.some(e => e.data.read_reason === reason[scenario])).toBe(true)
    if (['secret', 'boundary-secret', 'outside', 'hardlink', 'linked', 'no-once'].includes(scenario)) {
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

it('keeps ordinary file access closed when a native reader prerequisite is missing', () => {
  const h = setup()
  for (const patch of [{ directory: h.root }, { assertWork: undefined }, { no_subagents: false }, { permission_mode: 'full' as const }]) {
    const route = routeInvestigation(true, config, { ...h.scope, ...patch }, h.probe)
    const managed = route.session!.investigation_tools
    expect(managed?.nativeRead).toBeUndefined()
    expect(managed?.definitions ?? []).toEqual([])
    expect(route.permits('project_read')).toBe(false)
    if (h.tools.nativeRead) expect(managed?.identity).not.toBe(h.tools.identity)
  }
})

native('leaves ordinary files unavailable before dispatch when the CLI can grant reads without asking, and rejects a stale native binding', async () => {
  const h = setup()
  const dir = join(h.root, '.gemini', 'antigravity-cli')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'settings.json'), JSON.stringify({ permissions: { allow: ['read_file(*)'] } }))
  const fallback = routeInvestigation(true, config, h.scope, h.probe)
  expect(fallback.session!.investigation_tools!.nativeRead).toBeUndefined()
  expect(fallback.session!.investigation_tools!.definitions).toEqual([])
  expect(agyTools(fallback.session!)).toEqual(['finish'])
  await expect(h.run()).rejects.toThrow('未发送')
  expect(h.events.some(e => e.type === 'session.turn')).toBe(false)
  expect(h.permission()).toBeUndefined()
})
