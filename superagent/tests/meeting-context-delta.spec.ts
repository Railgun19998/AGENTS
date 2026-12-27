import { NativeCli } from '../src/executor/adapters/cli-native.ts'
/** Meeting room incremental context delta: unit, persistent-session recovery, end-to-end Meetings, and 1/5/10/20 round payload comparison. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Store } from '../src/app/store.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import { USER_REPLY_INSTRUCTIONS } from '../src/cluster/master-prompts.ts'
import { NATIVE_CONTEXT_DELTA_PROTOCOL, prepareContextDelta, type ContextDelivery } from '../src/cluster/native-context-delta.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { clusterHost } from './fixtures/cluster.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const cleanup: (() => void)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

const makeEntries = (texts: string[], startIndex = 0) =>
  texts.map((text, offset) => ({
    index: startIndex + offset,
    author: offset % 3 === 0 ? 'user' : offset % 3 === 1 ? 'orchestrator' : 'planner',
    text,
    ...(offset % 3 === 0 ? {} : { next: 'peer' }),
  }))

const meetingBase = (overrides: Record<string, any> = {}): Record<string, any> => ({
  purpose: 'meeting',
  working_directory: '/repo',
  project_files_available: true,
  read_only: true,
  network_access: true,
  meeting_test: { available: true, shell: 'powershell', permission_mode: 'ask', timeout_ms: 30000, scratch_env: 'AGENTS_TEST_DIR' },
  goal: '初始议题：设计会议室增量上下文',
  speaker: 'orchestrator',
  addressed: 'default',
  peer_response_pending: false,
  initiated_by: 'user',
  budget_limit: 6,
  remaining: 6,
  project: '测试项目',
  conversation: [{ role: 'user', text: '关联聊天背景'.repeat(40) }],
  task: {
    goal: '原任务目标',
    stage: 'awaiting_plan_approval',
    current_plan: [{ title: '步骤1', acceptance: '验收1' }],
    execution_scope: { working_directory: '/repo', tools: ['native'], network_access: true },
    work: [{ title: '工单1', outcome: 'done', report: '报告内容'.repeat(60) }],
  },
  transcript: makeEntries(['初始议题：设计会议室增量上下文']),
  current_draft: '规划草稿 v1：'.repeat(30),
  instruction: '首条发言（index: 0）即初始议题；当首条未在窗口内时以宿主提供的 goal 为准。',
  ...overrides,
})

const config = (runtime: ReasoningConfiguration['agent']['runtime'] = 'antigravity_cli', input_id = 'turn-1'): ReasoningConfiguration => ({
  input_id,
  runtime: { version: 0, path: '', model: 'chosen', api_key_env: '' },
  agent: { id: 'orchestrator', version: 0, name: '总控', description: '', role: 'orchestrator', runtime, model: 'chosen', enabled: true, agent_md: '', skills: [], prompts: [] },
})

function sessionFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'agents-meeting-delta-'))
  const store = new Store(join(dir, 'state.sqlite'))
  cleanup.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const raw = vi.fn<Reasoner['run']>(async (_role, _input, _schema, _signal, configuration, session) => {
    const id = session?.resumed_thread ?? configuration?.text_session?.id ?? crypto.randomUUID()
    session?.event('session.started', { thread_id: id })
    configuration?.text_session?.started(id)
    return { thread_id: id, turn_id: crypto.randomUUID(), output: {} }
  })
  const invoke = (scope: string, value: Record<string, any>, cfg = config(), session?: NativeSession, signal = new AbortController().signal) =>
    persistentReasoner(store, scope, { run: raw }).run('orchestrator', JSON.stringify(value), {}, signal, cfg, session)
  const sentInput = (callIndex = -1) => JSON.parse(raw.mock.calls.at(callIndex)![1])
  return { store, raw, invoke, sentInput }
}

/** Measure serialized input in exact units. Provider billing and cache counts are unavailable offline. */
describe('meeting context delta protocol & engine', () => {
  it('documents transcript delta, empty array, omitted_before and truncated_range in NATIVE_CONTEXT_DELTA_PROTOCOL', () => {
    expect(NATIVE_CONTEXT_DELTA_PROTOCOL).toContain('transcript')
    expect(NATIVE_CONTEXT_DELTA_PROTOCOL).toContain('index')
    expect(NATIVE_CONTEXT_DELTA_PROTOCOL).toContain('空数组')
    expect(NATIVE_CONTEXT_DELTA_PROTOCOL).toContain('omitted_before')
    expect(NATIVE_CONTEXT_DELTA_PROTOCOL).toContain('truncated_range')
  })

  it('dedups first-turn goal when matching transcript[0], keeps goal when different or outside initial 18 window, and omits unchanged goal on continuation', () => {
    // Case 1: identical to index 0 -> omitted on turn 1, hash still remembered on turn 2+ even past 18 entries
    const first = meetingBase()
    const d1 = prepareContextDelta(first, undefined, 't1')
    expect(first.goal).toBeUndefined()
    expect(first.transcript).toHaveLength(1)
    expect(first.transcript[0].index).toBe(0)
    expect(d1.fields.goal).toBeTruthy()
    expect(d1.transcript?.last_index).toBe(0)

    const second = meetingBase({ transcript: makeEntries(Array.from({ length: 26 }, (_, i) => i === 0 ? first.transcript[0].text : `msg-${i}`)) })
    prepareContextDelta(second, d1, 't2')
    expect(second.goal).toBeUndefined()
    expect(second.transcript).toHaveLength(25)
    expect(second.transcript[0].index).toBe(1)
    expect(second.transcript.at(-1).index).toBe(25)

    // Case 2: transcript[0].text differs from goal -> goal kept
    const diff = meetingBase({ goal: '另一份议题' })
    prepareContextDelta(diff, undefined, 't1')
    expect(diff.goal).toBe('另一份议题')

    // Case 3: initial load with 20 entries (>18) -> index 0 omitted from window -> goal kept on turn 1, omitted on turn 2
    const longInitTexts = Array.from({ length: 20 }, (_, i) => i === 0 ? '初始议题：超过18条窗口' : `entry-${i}`)
    const longFirst = meetingBase({ goal: '初始议题：超过18条窗口', transcript: makeEntries(longInitTexts) })
    const dLong = prepareContextDelta(longFirst, undefined, 't1')
    expect(longFirst.goal).toBe('初始议题：超过18条窗口')
    expect(longFirst.transcript).toHaveLength(18)
    expect(longFirst.transcript[0].index).toBe(2)
    expect(longFirst.transcript.at(-1).index).toBe(19)
    expect(longFirst.native_context_delta.transcript.omitted_before).toEqual({ count: 2, start_index: 0, end_index: 1 })

    const longSecond = meetingBase({ goal: '初始议题：超过18条窗口', transcript: makeEntries([...longInitTexts, 'entry-20']) })
    prepareContextDelta(longSecond, dLong, 't2')
    expect(longSecond.goal).toBeUndefined()
    expect(longSecond.transcript).toEqual([{ index: 20, author: 'planner', text: 'entry-20', next: 'peer' }])
  })

  it('omits unchanged context blocks, resends changed draft, clears removed draft, and always preserves permission fields', () => {
    const turn1 = meetingBase()
    const d1 = prepareContextDelta(turn1, undefined, 't1')

    const turn2 = meetingBase({ transcript: makeEntries([turn1.transcript[0].text, '发言1']) })
    const d2 = prepareContextDelta(turn2, d1, 't2')
    for (const omitted of ['goal', 'current_draft', 'task', 'conversation', 'instruction', 'working_directory']) {
      expect(turn2).not.toHaveProperty(omitted)
    }
    expect(turn2.meeting_test).toEqual(turn1.meeting_test)
    expect(turn2.read_only).toBe(true)
    expect(turn2.network_access).toBe(true)
    expect(turn2.project_files_available).toBe(true)
    expect(turn2.transcript.map((e: any) => e.index)).toEqual([1])

    const turn3 = meetingBase({
      current_draft: '规划草稿 v2：已修订',
      transcript: makeEntries([turn1.transcript[0].text, '发言1', '发言2']),
    })
    const d3 = prepareContextDelta(turn3, d2, 't3')
    expect(turn3.current_draft).toBe('规划草稿 v2：已修订')
    expect(turn3).not.toHaveProperty('task')
    expect(turn3).not.toHaveProperty('conversation')
    expect(turn3.meeting_test).toEqual(turn1.meeting_test)

    const turn4 = meetingBase({
      current_draft: undefined,
      transcript: makeEntries([turn1.transcript[0].text, '发言1', '发言2', '发言3']),
    })
    prepareContextDelta(turn4, d3, 't4')
    expect(turn4.native_context_delta.cleared_fields).toContain('/current_draft')
    expect(turn4.meeting_test).toEqual(turn1.meeting_test)
  })

  it('delivers all 25 new entries after a >18 gap without dropping any message', () => {
    const entries = makeEntries(Array.from({ length: 27 }, (_, i) => `发言-${i}`))
    const first = meetingBase({ goal: '发言-0', transcript: entries.slice(0, 2) })
    const d1 = prepareContextDelta(first, undefined, 't1')
    expect(d1.transcript?.last_index).toBe(1)

    const second = meetingBase({ goal: '发言-0', transcript: entries })
    prepareContextDelta(second, d1, 't2')
    expect(second.transcript).toHaveLength(25)
    expect(second.transcript.map((e: any) => e.index)).toEqual(Array.from({ length: 25 }, (_, i) => i + 2))
    expect(second.native_context_delta.transcript).toMatchObject({
      continued: true,
      previous_last_index: 1,
      first_index: 2,
      last_index: 26,
      count: 25,
    })
    expect(second.native_context_delta.transcript.truncated_range).toBeUndefined()
  })

  it('emits explicit truncated_range under extreme count backlog and char-size backlog', () => {
    // Count cap (>64 new items)
    const entries81 = makeEntries(Array.from({ length: 81 }, (_, i) => `m-${i}`))
    const first = meetingBase({ goal: 'm-0', transcript: entries81.slice(0, 1) })
    const d1 = prepareContextDelta(first, undefined, 't1')

    const backlog = meetingBase({ goal: 'm-0', transcript: entries81 })
    prepareContextDelta(backlog, d1, 't2')
    expect(backlog.transcript).toHaveLength(64)
    expect(backlog.transcript[0].index).toBe(17)
    expect(backlog.transcript.at(-1).index).toBe(80)
    expect(backlog.native_context_delta.transcript.truncated_range).toEqual([1, 16])

    // Char cap (>120k chars across fewer than 64 items)
    const hugeTexts = ['seed', ...Array.from({ length: 12 }, (_, i) => `H${i}-` + 'x'.repeat(15_000))]
    const hugeEntries = makeEntries(hugeTexts)
    const hFirst = meetingBase({ goal: 'seed', transcript: hugeEntries.slice(0, 1) })
    const hd1 = prepareContextDelta(hFirst, undefined, 't1')

    const hBacklog = meetingBase({ goal: 'seed', transcript: hugeEntries })
    prepareContextDelta(hBacklog, hd1, 't2')
    expect(hBacklog.transcript.length).toBeGreaterThanOrEqual(1)
    expect(hBacklog.transcript.length).toBeLessThan(12)
    expect(hBacklog.transcript.at(-1).index).toBe(12)
    expect(hBacklog.native_context_delta.transcript.truncated_range).toEqual([1, hBacklog.transcript[0].index - 1])
  })

  it('sends empty transcript array during same-turn probe loops and preserves cursor verbatim', () => {
    const first = meetingBase()
    const d1 = prepareContextDelta(first, undefined, 'same-turn')

    const probe1 = meetingBase({ inspection_results: [{ request: { action: 'project_read' }, result: { content: 'a' } }] })
    const d2 = prepareContextDelta(probe1, d1, 'same-turn')
    expect(probe1.transcript).toEqual([])
    expect(d2.transcript).toEqual(d1.transcript)
    expect(probe1.native_context_delta.transcript).toEqual({
      continued: true,
      previous_last_index: 0,
      last_index: 0,
      count: 0,
    })

    const probe2 = meetingBase({
      inspection_results: [
        { request: { action: 'project_read' }, result: { content: 'a' } },
        { request: { action: 'project_search' }, result: { content: 'b' } },
      ],
    })
    const d3 = prepareContextDelta(probe2, d2, 'same-turn')
    expect(probe2.transcript).toEqual([])
    expect(probe2.inspection_results).toHaveLength(1)
    expect(d3.transcript).toEqual(d1.transcript)
  })

  it('falls back to full 18-entry sync on boundary hash mismatch, missing last_index, or invalid indices', () => {
    const entries22 = makeEntries(Array.from({ length: 22 }, (_, i) => `msg-${i}`))
    const first = meetingBase({ goal: 'msg-0', transcript: entries22.slice(0, 3) })
    const d1 = prepareContextDelta(first, undefined, 't1')

    // Hash mismatch on boundary entry 2
    const tampered = makeEntries(Array.from({ length: 22 }, (_, i) => i === 2 ? 'TAMPERED' : `msg-${i}`))
    const resync1 = meetingBase({ goal: 'msg-0', transcript: tampered })
    prepareContextDelta(resync1, d1, 't2')
    expect(resync1.transcript).toHaveLength(18)
    expect(resync1.transcript[0].index).toBe(4)
    expect(resync1.native_context_delta.transcript).toMatchObject({
      resync: true,
      omitted_before: { count: 4, start_index: 0, end_index: 3 },
      first_index: 4,
      last_index: 21,
    })

    // Missing last_index
    const badCursor: ContextDelivery = { ...d1, transcript: { last_index: 999, last_hash: 'sha256:deadbeef' } }
    const resync2 = meetingBase({ goal: 'msg-0', transcript: entries22 })
    prepareContextDelta(resync2, badCursor, 't3')
    expect(resync2.transcript).toHaveLength(18)
    expect(resync2.native_context_delta.transcript.resync).toBe(true)

    // Invalid (non-monotonic) indices fall back safely without saving a cursor
    const invalid = meetingBase({ transcript: [{ index: 1, author: 'user', text: 'a' }, { index: 1, author: 'planner', text: 'b' }] })
    const dInvalid = prepareContextDelta(invalid, d1, 't4')
    expect(dInvalid.transcript).toBeUndefined()
    expect(invalid.native_context_delta.transcript.resync).toBe(true)
  })
})

describe('persistentReasoner recovery & API runtime preservation', () => {
  it('does not advance cursor on failure or abort, and resyncs fully on thread change', async () => {
    const h = sessionFixture()
    const scope = 'meeting-1:orchestrator'
    const entries = makeEntries(['议题', '回复1', '回复2', '回复3'])

    await h.invoke(scope, meetingBase({ goal: '议题', transcript: entries.slice(0, 1) }), config('antigravity_cli', 't1'))
    expect(h.sentInput().goal).toBeUndefined()
    expect(h.sentInput().transcript).toHaveLength(1)

    // Failure on turn 2 must not advance cursor
    h.raw.mockRejectedValueOnce(new Error('network drop'))
    await expect(h.invoke(scope, meetingBase({ goal: '议题', transcript: entries.slice(0, 2) }), config('antigravity_cli', 't2'))).rejects.toThrow('network drop')

    // Abort on turn 2 must not advance cursor
    const abort = new AbortController()
    h.raw.mockImplementationOnce(async (_r, _i, _s, _sig, cfg) => {
      abort.abort()
      return { thread_id: cfg!.text_session!.id!, turn_id: 'aborted', output: {} }
    })
    await h.invoke(scope, meetingBase({ goal: '议题', transcript: entries.slice(0, 3) }), config('antigravity_cli', 't2'), undefined, abort.signal)

    // Next successful turn receives ALL missed entries (indices 1, 2, 3)
    await h.invoke(scope, meetingBase({ goal: '议题', transcript: entries }), config('antigravity_cli', 't3'))
    expect(h.sentInput().transcript.map((e: any) => e.index)).toEqual([1, 2, 3])
    expect(h.sentInput().goal).toBeUndefined()
    expect(h.sentInput().conversation).toBeUndefined()

    // Explicit thread change triggers full resync
    const session: NativeSession = { directory: tmpdir(), read_only: true, network_access: true, resumed_thread: 'brand-new-thread', event() {}, request: async () => ({}) }
    await h.invoke(scope, meetingBase({ goal: '议题', transcript: entries }), config('antigravity_cli', 't4'), session)
    expect(h.sentInput().transcript.map((e: any) => e.index)).toEqual([0, 1, 2, 3])
    expect(h.sentInput().conversation).toEqual(meetingBase().conversation)
    expect(h.sentInput().task).toEqual(meetingBase().task)
    expect(h.sentInput().current_draft).toEqual(meetingBase().current_draft)
  })

  it('preserves full context and 18-entry window for provider_api and local_api without session bookkeeping', async () => {
    const h = sessionFixture()
    const entries20 = makeEntries(Array.from({ length: 20 }, (_, i) => `api-msg-${i}`)).map(({ author, text, next }) => ({ author, text, ...(next ? { next } : {}) }))
    const payload = meetingBase({ goal: 'api-msg-0', transcript: entries20.slice(-18) })
    for (const runtime of ['provider_api', 'local_api'] as const) {
      await h.invoke(`meeting-api:${runtime}`, payload, config(runtime, 'api-1'))
      await h.invoke(`meeting-api:${runtime}`, payload, config(runtime, 'api-2'))
      expect(h.sentInput()).toEqual(payload)
      expect(h.raw.mock.calls.at(-1)![4]?.text_session).toBeUndefined()
    }
    expect(h.store.keys('cluster-runtime-session:')).toEqual([])
  })
})

describe('Meetings end-to-end dual-speaker delta & provider_api fallback', () => {
  it('tracks orchestrator and planner cursors independently, sends [] on same-turn probe, and keeps meeting_test', async () => {
    const calls: { role: string; input: any }[] = []
    const run = vi.fn<Reasoner['run']>(async (role, input) => {
      const ctx = JSON.parse(input)
      calls.push({ role, input: ctx })
      if (role === 'orchestrator' && calls.filter(c => c.role === 'orchestrator').length === 1) {
        return { thread_id: 'th-master', turn_id: 't1', output: { response: { action: 'project_snapshot', path: 'note.md' } } }
      }
      if (role === 'orchestrator' && calls.filter(c => c.role === 'orchestrator').length === 2) {
        return { thread_id: 'th-master', turn_id: 't1b', output: { response: { text: '总控初稿', next: 'peer', draft: '初版草稿' } } }
      }
      if (role === 'planner') {
        const count = calls.filter(c => c.role === 'planner').length
        return { thread_id: 'th-planner', turn_id: `p${count}`, output: { text: `规划反馈-${count}`, next: 'peer', draft: '' } }
      }
      if (role === 'orchestrator' && calls.filter(c => c.role === 'orchestrator').length === 3) {
        return { thread_id: 'th-master', turn_id: 't2', output: { text: '总控继续', next: 'peer', draft: '初版草稿' } }
      }
      return { thread_id: 'th-master', turn_id: 't3', output: { text: '总控定稿', next: 'ready', draft: '初版草稿' } }
    })
    const host = clusterHost({ run })
    // A mock cannot claim an isolated Codex resident. Test native resume on a persistent CLI profile.
    const settings = new ClusterSettings(host.store)
    for (const entry of settings.read().agents.filter(row => ['orchestrator', 'planner'].includes(row.id))) {
      const { id, version, ...fields } = entry
      settings.saveAgent(id, { ...fields, runtime: 'claude_cli', expected_version: version },
        { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
    }
    const cli = vi.spyOn(NativeCli.prototype, 'run').mockImplementation(run)
    cleanup.push(async () => { cli.mockRestore() })
    const dir = mkdtempSync(join(resolve('.cache'), 'meeting-delta-e2e-'))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'note.md'), '# hello\n', 'utf8')
    const project = host.store.cluster.projects.get('fixture-project')!
    host.store.cluster.projects.save({ ...project, working_directory: dir })
    cleanup.push(async () => { await host.orchestrator.closeAndDrain(); host.close(); rmSync(dir, { recursive: true, force: true }) })

    const res = await host.request('POST', 'meetings', { project_id: 'fixture-project', text: '固定 note.md 原件证据并讨论增量上下文' }, { 'idempotency-key': 'start-e2e' })
    expect(res.status).toBe(200)
    await vi.waitFor(() => expect(host.orchestrator.meetings.get(res.body.id, 'local-owner').state).not.toBe('discussing'))
    const done = host.orchestrator.meetings.get(res.body.id, 'local-owner')
    expect(done.error).toBeUndefined()
    expect(done.state).toBe('ready')

    // Call 0: orchestrator turn 1, probe request (index 0 in transcript, goal omitted)
    expect(calls[0]!.role).toBe('orchestrator')
    expect(calls[0]!.input.reporting_instruction).toContain(USER_REPLY_INSTRUCTIONS)
    expect(calls[0]!.input.reporting_instruction).toContain('新增发现、分歧和依据')
    expect(calls[0]!.input.goal).toBeUndefined()
    expect(calls[0]!.input.transcript.map((e: any) => e.index)).toEqual([0])
    expect(calls[0]!.input.meeting_test).toMatchObject({ available: true })

    // Call 1: orchestrator turn 1, same-turn probe reply (transcript=[], meeting_test kept, goal omitted)
    expect(calls[1]!.role).toBe('orchestrator')
    expect(calls[1]!.input.reporting_instruction).toBeUndefined()
    expect(calls[1]!.input.transcript).toEqual([])
    expect(calls[1]!.input.native_context_delta.transcript).toMatchObject({ continued: true, previous_last_index: 0, last_index: 0, count: 0 })
    expect(calls[1]!.input.goal).toBeUndefined()
    expect(calls[1]!.input.meeting_test).toMatchObject({ available: true })

    // Call 2: planner turn 1, independent cursor sees indices [0, 1], goal omitted
    expect(calls[2]!.role).toBe('planner')
    expect(calls[2]!.input.reporting_instruction).toBe(calls[0]!.input.reporting_instruction)
    expect(calls[2]!.input.goal).toBeUndefined()
    expect(calls[2]!.input.transcript.map((e: any) => e.index)).toEqual([0, 1])
    expect(calls[2]!.input.current_draft).toBe('初版草稿')

    // Call 3: orchestrator turn 2, sees only new indices [1, 2], first time host delivers '初版草稿' so it is sent; goal/instruction omitted, meeting_test kept
    expect(calls[3]!.role).toBe('orchestrator')
    expect(calls[3]!.input.transcript.map((e: any) => e.index)).toEqual([1, 2])
    expect(calls[3]!.input.goal).toBeUndefined()
    expect(calls[3]!.input.current_draft).toBe('初版草稿')
    expect(calls[3]!.input.instruction).toBeUndefined()
    expect(calls[3]!.input.meeting_test).toMatchObject({ available: true })

    // Call 4: planner turn 2, sees [2, 3], unchanged draft omitted
    expect(calls[4]!.role).toBe('planner')
    expect(calls[4]!.input.transcript.map((e: any) => e.index)).toEqual([2, 3])
    expect(calls[4]!.input.current_draft).toBeUndefined()

    // Call 5: orchestrator turn 3, sees [3, 4], now unchanged draft IS omitted
    expect(calls[5]!.role).toBe('orchestrator')
    expect(calls[5]!.input.transcript.map((e: any) => e.index)).toEqual([3, 4])
    expect(calls[5]!.input.current_draft).toBeUndefined()
    expect(calls[5]!.input.meeting_test).toMatchObject({ available: true })
  })

  it('keeps full 18-entry unindexed transcript and goal when meeting speaker uses provider_api', async () => {
    const seen: any[] = []
    const run = vi.fn<Reasoner['run']>(async (role, input) => {
      seen.push({ role, input: JSON.parse(input) })
      return { thread_id: 'api', turn_id: crypto.randomUUID(), output: { text: `api reply ${seen.length}`, next: seen.length === 1 ? 'peer' : 'done', draft: 'API 草稿' } }
    })
    const host = clusterHost()
    cleanup.push(async () => { await host.orchestrator.closeAndDrain(); host.close() })
    const settings = new ClusterSettings(host.store)
    for (const agentId of ['orchestrator', 'planner'] as const) {
      const agent = settings.read().agents.find(a => a.id === agentId)!
      const { id, version, ...fields } = agent
      settings.saveAgent(id, { ...fields, runtime: 'provider_api', model: 'api-model', expected_version: version }, { actor: 'local-owner', idempotency_key: `set-api-${agentId}` })
    }

    const meetingId = 'api-window-meeting'
    const now = new Date().toISOString()
    const entries = Array.from({ length: 20 }, (_, i) => ({
      author: i === 0 ? 'user' : i % 2 === 1 ? 'orchestrator' : 'planner',
      text: `api-entry-${i}`,
      at: now,
      ...(i === 0 ? {} : { next: 'peer' }),
    }))
    host.store.set('meeting:' + meetingId, {
      id: meetingId, owner: 'local-owner', project_id: 'fixture-project', title: 'API 模式测试',
      version: 1, updated_at: now, state: 'discussing', entries,
      draft: 'API 草稿', attachment_ids: [], budget: 6, remaining: 6, speaker: 'orchestrator', both: false, summary: false,
    })

    await host.orchestrator.meetings.run(meetingId, 1, settings, () => ({ run }), new AbortController().signal)
    const afterTurn1 = host.orchestrator.meetings.get(meetingId, 'local-owner')
    expect(afterTurn1.error).toBeUndefined()
    expect(afterTurn1.state).toBe('discussing')
    expect(afterTurn1.speaker).toBe('planner')

    await host.orchestrator.meetings.run(meetingId, afterTurn1.version, settings, () => ({ run }), new AbortController().signal)
    const afterTurn2 = host.orchestrator.meetings.get(meetingId, 'local-owner')
    expect(afterTurn2.error).toBeUndefined()
    expect(afterTurn2.state).toBe('idle')

    expect(seen[0]!.input.goal).toBe('api-entry-0')
    expect(seen[0]!.input.transcript).toHaveLength(18)
    expect(seen[0]!.input.transcript[0]).toEqual({ author: 'planner', text: 'api-entry-2', next: 'peer' })
    expect(seen[0]!.input.transcript[0]).not.toHaveProperty('index')
    expect(seen[1]!.input.goal).toBe('api-entry-0')
    expect(seen[1]!.input.current_draft).toBe('API 草稿')
    expect(seen[1]!.input.transcript).toHaveLength(18)
    expect(seen[1]!.input.transcript[0]).toEqual({ author: 'orchestrator', text: 'api-entry-3', next: 'peer' })
    expect(seen[1]!.input.transcript[0]).not.toHaveProperty('index')
    expect(host.store.keys('cluster-runtime-session:')).toEqual([])
  })
})

describe('1 / 5 / 10 / 20 round simulated meeting payload comparison', () => {
  it('eliminates snowball growth while preserving complete message delivery for both speakers', () => {
    const checkpoints = [1, 5, 10, 20]
    const totalRounds = 20
    const goalText = '讨论：如何改造多 Agent 协作控制面，消除冗余上下文重复发送并保持严格权限边界。'.repeat(6)
    const entries: { index: number; author: string; text: string; next?: string }[] = [
      { index: 0, author: 'user', text: goalText },
    ]
    let draft = '规划草稿 v1：' + '目标、约束、关键决策、实施步骤、验收标准与交付物说明。'.repeat(12)

    const cursors: Record<'orchestrator' | 'planner', ContextDelivery | undefined> = {
      orchestrator: undefined,
      planner: undefined,
    }
    const receivedIndices: Record<'orchestrator' | 'planner', Set<number>> = {
      orchestrator: new Set(),
      planner: new Set(),
    }

    let baselineChars = 0, deltaChars = 0
    let baselineBytes = 0, deltaBytes = 0
    const rows: { round: number; baselineChars: number; deltaChars: number; savedPct: string; baselineBytes: number; deltaBytes: number; byteSavedPct: string }[] = []

    for (let round = 1; round <= totalRounds; round++) {
      const speaker: 'orchestrator' | 'planner' = round % 2 === 1 ? 'orchestrator' : 'planner'
      if (round === 6) draft = '规划草稿 v2：新增极端积压保护与失败恢复语义。' + '详细约束说明。'.repeat(12)

      const fullContext = meetingBase({
        goal: goalText,
        speaker,
        remaining: Math.max(1, 21 - round),
        current_draft: draft,
        transcript: entries,
      })

      // Baseline (pre-change): always full fields + last 18 unindexed entries
      const baselinePayload = {
        ...fullContext,
        transcript: entries.slice(-18).map(({ author, text, next }) => ({ author, text, ...(next ? { next } : {}) })),
      }
      const baselineJson = JSON.stringify(baselinePayload)
      baselineChars += baselineJson.length
      baselineBytes += Buffer.byteLength(baselineJson)

      // Delta (post-change): native persistent per-speaker cursor
      const deltaPayload = structuredClone(fullContext)
      cursors[speaker] = prepareContextDelta(deltaPayload, cursors[speaker], `round-${round}`)
      for (const row of deltaPayload.transcript) receivedIndices[speaker].add(row.index)
      const deltaJson = JSON.stringify(deltaPayload)
      deltaChars += deltaJson.length
      deltaBytes += Buffer.byteLength(deltaJson)

      if (checkpoints.includes(round)) {
        rows.push({
          round,
          baselineChars,
          deltaChars,
          savedPct: `${((1 - deltaChars / baselineChars) * 100).toFixed(1)}%`,
          baselineBytes,
          deltaBytes,
          byteSavedPct: `${((1 - deltaBytes / baselineBytes) * 100).toFixed(1)}%`,
        })
      }

      entries.push({
        index: entries.length,
        author: speaker,
        text: `第 ${round} 轮 ${speaker} 发言：` + '针对权限边界、游标提交时机、边界校验与极端积压保护的核查意见。'.repeat(4),
        next: 'peer',
      })
    }

    // Both speakers must have received every entry up to their final turn with zero gaps
    const lastIndexFor = { orchestrator: 19, planner: 20 }
    for (const speaker of ['orchestrator', 'planner'] as const) {
      const seen = receivedIndices[speaker]
      for (let i = 0; i < lastIndexFor[speaker]; i++) {
        expect(seen.has(i), `${speaker} missing transcript index ${i}`).toBe(true)
      }
    }

    // Round 20 cumulative delta payload must be dramatically smaller than baseline
    const finalRow = rows.at(-1)!
    expect(finalRow.deltaChars).toBeLessThan(finalRow.baselineChars * 0.5)
    expect(finalRow.deltaBytes).toBeLessThan(finalRow.baselineBytes * 0.5)

    console.log('\n[meeting-context-delta 1/5/10/20 round cumulative comparison]')
    console.log('Chars: UTF-16 code units. Bytes: UTF-8. Input, output and cache tokens: null.')
    console.table(rows)
  })
})
