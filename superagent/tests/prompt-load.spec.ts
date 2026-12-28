/** Offline host-packet benchmark. The fake adapter sees the result of the real chat and session wrappers. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { clusterHost } from './fixtures/cluster.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import { RevisionOutputSchema } from '../src/cluster/schema.ts'
import { MASTER_REVISION_INSTRUCTIONS } from '../src/cluster/master-prompts.ts'
import { workerSchema } from '../src/cluster/worker-output.ts'
import { peerProtocol } from '../src/cluster/worker-peers.ts'
import { unavailable } from '../src/cluster/peer-answer.ts'
import { enableRuntimePool, useNativeRuntime } from '../src/cluster/runtime-pool.ts'
import { NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import { Effects } from '../src/app/effects.ts'
import { Store } from '../src/app/store.ts'
import { TaskAttachments } from '../src/cluster/attachments.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { Consultations } from '../src/cluster/consultations.ts'
import { Conversations } from '../src/cluster/conversations.ts'
import { Meetings } from '../src/cluster/meetings.ts'
import { appendMemory } from '../src/cluster/memory-store.ts'
import { RuntimeSecrets } from '../src/cluster/runtime-secrets.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import type { EngineForCluster } from '../src/core/engine.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'

type Runtime = 'codex_app_server' | 'provider_api'
const size = (text: string) => ({ utf8_bytes: Buffer.byteLength(text, 'utf8'), utf16_units: text.length })
const sum = (values: ReturnType<typeof size>[]) => values.reduce((a, b) =>
  ({ utf8_bytes: a.utf8_bytes + b.utf8_bytes, utf16_units: a.utf16_units + b.utf16_units }))
const goal = (i: number) => String.fromCharCode(65 + i).repeat(1000)
const ack = (i: number) => 'ack-' + (i + 1)

// Measure the exact UTF-8 packets at the Reasoner boundary, after host deduplication.
// The host instruction fields are a subset of the body. Do not add them to it twice.
function payload(input: string, schema: unknown, protocol = '') {
  const context = JSON.parse(input)
  for (const key of Object.keys(context)) if (/(^|_)instructions?$/.test(key)) delete context[key]
  const body = Buffer.byteLength(input), remaining = Buffer.byteLength(JSON.stringify(context))
  const fixed = Buffer.byteLength(protocol), schemaBytes = Buffer.byteLength(JSON.stringify(schema))
  return { body_utf8_bytes: body, schema_utf8_bytes: schemaBytes, fixed_protocol_utf8_bytes: fixed,
    host_instructions_in_body_utf8_bytes: body - remaining, context_increment_utf8_bytes: remaining,
    total_utf8_bytes: body + schemaBytes + fixed }
}
type Payload = ReturnType<typeof payload>
function total(rows: Payload[]) {
  const sums = payload('{}', {})
  for (const key of Object.keys(sums) as (keyof Payload)[]) {
    sums[key] = rows.reduce((sum, item) => sum + item[key], 0)
  }
  return sums
}
function offline(rows: Payload[]) {
  return { measurement: 'offline_adapter', actual_model_calls: 0, simulated_prompt_calls: rows.length, tokens: null,
    input_tokens: null, output_tokens: null, cached_input_tokens: null, ...total(rows) }
}
function workload(scenario: string) {
  const stages = new Map<string, Payload[]>()
  const stage = (key: string) => {
    if (!stages.has(key)) stages.set(key, [])
    return stages.get(key)!
  }
  return {
    control(key: string) { stage(key) }, // pool eviction and failed loads have no prompt
    capture(key: string, input: string, schema: unknown, protocol?: string) {
      stage(key).push(payload(input, schema, protocol))
    },
    finish(extra: object = {}) {
      const rows = [...stages.values()].flat()
      const by_stage = Object.fromEntries([...stages].map(([name, calls]) => [name, { calls: calls.length, ...total(calls) }]))
      console.log(JSON.stringify({ kind: 'prompt_load', scenario, runtime: 'codex_app_server', calls: rows.length,
        ...offline(rows), by_stage, ...extra }))
      return by_stage
    },
  }
}

beforeEach(() => {
  // Never inspect the local dotenv file, process credentials or a host attachment directory.
  vi.spyOn(RuntimeSecrets.prototype, 'read').mockReturnValue(undefined)
  vi.spyOn(ClusterSettings.prototype, 'providerSecrets').mockReturnValue([])
  vi.spyOn(TaskAttachments.prototype, 'collectInputs').mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

async function chat(scenario: string, runtime: Runtime, network: boolean[]) {
  const errors: unknown[] = []
  const store = new Store(':memory:', error => errors.push(error))
  const bodies: ReturnType<typeof size>[] = [], schemas: ReturnType<typeof size>[] = []
  const rows: Payload[] = []
  const histories: { role: string; text: string }[][] = [], threads: string[] = []
  try {
    const settings = new ClusterSettings(store)
    const configuration = settings.read()
    configuration.agents.find(agent => agent.id === 'orchestrator')!.runtime = runtime
    store.set('cluster-configuration', configuration)
    const effects = new Effects(store, { claim() { throw new Error('Unexpected background handler') } })
    const engine = {} as EngineForCluster
    const conversations = new Conversations(store, effects, engine)
    const unexpected = () => { throw new Error('Unexpected collaboration') }
    conversations.bind({ meetings: new Meetings(store, effects, engine, conversations, unexpected),
      consultations: new Consultations(store, effects, conversations.tools, unexpected) })
    const session = vi.spyOn(conversations.tools, 'session').mockImplementation(async (_id, _message, _owner, _project, mode, _signal, _review, options) => ({
      directory: 'C:/mock', permission_mode: mode, no_subagents: true, read_only: false, network_access: options?.network_access ?? true,
      event() {}, finish_files: () => undefined, async request() { throw new Error('Unexpected tool request') },
    }))
    const run = vi.fn<Reasoner['run']>(async (role, input, schema, _signal, config, native) => {
      const i = bodies.length
      const value = JSON.parse(input)
      expect(role).toBe('orchestrator')
      expect(config?.agent.runtime).toBe(runtime)
      expect(config?.prompt_purpose).toBe('chat')
      expect(value.network_access).toBe(network[i])
      expect(native?.network_access).toBe(network[i])
      expect(value.goal === goal(i)).toBe(true)
      expect(value.chat_origins).toBeUndefined()
      if (runtime === 'provider_api') {
        expect(value.conversation.length + (value.conversation_archive?.count ?? 0)).toBe(i * 2)
        expect(JSON.stringify(value.conversation).length).toBeLessThanOrEqual(10_000)
      }
      histories.push(value.conversation ?? [])
      rows.push(payload(input, schema, config?.context_protocol))
      bodies.push(size(input))
      schemas.push(size(JSON.stringify(schema)))
      const thread = native?.resumed_thread ?? 'thread-' + i
      threads.push(thread)
      if (runtime === 'codex_app_server') native!.event('session.started', { thread_id: thread })
      return { output: { response: { title: 'demo', reply: ack(i), blocks: [] } }, thread_id: thread, turn_id: 'turn-' + i }
    })
    const actor = 'fixture'
    const id = conversations.create({}, { actor, idempotency_key: 'create' }).conversation.id
    for (const [i, network_access] of network.entries()) {
      const page = conversations.send(id, { text: goal(i), network_access }, { actor, idempotency_key: 'send-' + i })
      const message = page.sent_message_id!
      expect(effects.pending('conversation_message', message)).toBe(true)
      await conversations.run(id, message, () => ({ run, capabilities: { intermediate: runtime === 'provider_api' ? 'explicit' : 'native',
        steer: 'native', attribution: 'unknown', streaming: false } }), settings, new AbortController().signal)
      const reply = conversations.page(id, actor).messages.find(row => row.id === message)
      expect(reply?.state).toBe('replied')
      expect(reply?.reply === ack(i)).toBe(true)
      effects.cancel('conversation_message', message)
    }
    expect(errors).toHaveLength(0)
    expect(run).toHaveBeenCalledTimes(network.length)
    expect(session).toHaveBeenCalledTimes(network.length)
    expect(store.cluster.groups.list()).toHaveLength(0)
    const body = sum(bodies), schema = sum(schemas)
    const metrics = { kind: 'prompt_load', scenario, runtime, calls: bodies.length, threads: new Set(threads).size,
      body, first_body: bodies[0], last_body: bodies.at(-1), schema, ...offline(rows) }
    console.log(JSON.stringify(metrics))
    return { histories, threads, metrics }
  } finally { store.close() }
}

it.each(['codex_app_server', 'provider_api'] as const)('measures 20 consecutive %s chat turns', async runtime => {
  const { histories, metrics } = await chat('sequential_20', runtime, Array(20).fill(true))
  expect(metrics.schema.utf16_units).toBeGreaterThan(0)
  expect(metrics.schema.utf16_units).toBeLessThan(160_000)
  expect(metrics.schema.utf8_bytes).toBeLessThan(170_000)
  if (runtime === 'codex_app_server') {
    expect(metrics.threads).toBe(1)
    expect(histories.flat()).toHaveLength(0)
    expect(metrics.body.utf16_units).toBeLessThan(41_000)
    expect(metrics.body.utf8_bytes).toBeLessThan(45_000)
  } else {
    expect(metrics.threads).toBe(20)
    for (let i = 1; i < histories.length; i++) {
      expect(histories[i]!.at(-2)?.text === goal(i - 1)).toBe(true)
      expect(histories[i]!.at(-1)?.text === ack(i - 1)).toBe(true)
    }
    expect(metrics.body.utf16_units).toBeLessThan(246_000)
    expect(metrics.body.utf8_bytes).toBeLessThan(292_000)
  }
}, 15000)

it('backfills the missing question and reply exactly once after a change of network scope', async () => {
  const { histories, threads, metrics } = await chat('network_switch', 'codex_app_server', [true, false, true, true])
  expect(threads).toEqual(['thread-0', 'thread-1', 'thread-0', 'thread-0'])
  expect(histories.map(rows => rows.length)).toEqual([0, 2, 2, 0])
  for (const i of [1, 2]) {
    const rows = histories[i]!
    expect(rows.map(row => row.role)).toEqual(['user', 'assistant'])
    expect(rows[0]!.text === goal(i - 1)).toBe(true)
    expect(rows[1]!.text === ack(i - 1)).toBe(true)
  }
  expect(metrics.body.utf16_units).toBeLessThan(18_000)
  expect(metrics.body.utf8_bytes).toBeLessThan(23_000)
})

it('sends five matching 10k reports once and updates only the changed status', async () => {
  const store = new Store(':memory:')
  try {
    const work = Array.from({ length: 5 }, (_, i) => ({ id: 'W' + i, report: goal(i).repeat(10),
      attempts: 1, blocks: [{ type: 'markdown', text: 'evidence-' + i }] }))
    const recent = work.flatMap(item => appendMemory(store.memory, {
      task_group_id: 'bench', scope: item.id, key: 'worker-report:' + item.id, kind: 'worker.report', actor: 'runtime',
      role: 'executor', trust: 'context', content: JSON.stringify({ state: 'ready', summary: item.report, blocks: item.blocks }),
      at: '2026-01-01T00:00:00Z', source_ids: [], ticket_id: item.id, assignment_id: 'A' + item.id,
    }))
    const settings = new ClusterSettings(store)
    const config = settings.reasoning(settings.agents().find(agent => agent.id === 'orchestrator')!)
    const schema = { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'], additionalProperties: false }
    const run = vi.fn<Reasoner['run']>(async (_role, _input, _schema, _signal, cfg) => ({
      thread_id: cfg!.text_session!.id ?? 'first', turn_id: cfg!.input_id!, output: { reply: 'ok' },
    }))
    const adapter = persistentReasoner(store, 'bench:master', { run })
    for (let i = 0; i < 3; i++) {
      const work_items = work.map((item, index) => i === 2 && index === 4 ? { ...item, outcome: 'completed' } : item)
      const input = JSON.stringify({ purpose: 'task_message', goal: 'g', mode: 'plan', work_items,
        memory_context: { goal: 'g', recent, summaries: [] } })
      await adapter.run('orchestrator', input, schema, new AbortController().signal,
        { ...config, input_id: 'turn-' + i, prompt_purpose: 'task_message', mode: 'plan' })
    }
    expect(run).toHaveBeenCalledTimes(3)
    const bodies = run.mock.calls.map(args => size(args[1]))
    const schemas = run.mock.calls.map(args => size(JSON.stringify(args[2])))
    console.log(JSON.stringify({ kind: 'prompt_load', scenario: 'five_reports', runtime: config.agent.runtime,
      calls: bodies.length, body: sum(bodies), by_call: bodies, schema: sum(schemas),
      ...offline(run.mock.calls.map(args => payload(args[1], args[2], args[4]?.context_protocol))) }))
    expect(run.mock.calls.map(args => args[4]?.text_session?.id)).toEqual([undefined, 'first', 'first'])
    const [initial, unchanged, updated] = run.mock.calls.map(args => args[1])
    for (const item of work) {
      expect(initial!.split(item.report).length).toBe(2)
      expect(unchanged!.includes(item.report)).toBe(false)
      expect(updated!.includes(item.report)).toBe(false)
      expect(updated!.includes(item.blocks[0]!.text)).toBe(false)
    }
    expect(JSON.parse(updated!).work_items).toEqual([{ id: 'W4', attempts: 1, outcome: 'completed', report_continued: true }])
    expect(store.memory.entries.list('bench').every(row => row.content.length >= 10_000)).toBe(true)
    expect(bodies[0]!.utf16_units).toBeLessThan(55_000)
    expect(bodies[1]!.utf16_units).toBeLessThan(1_000)
    expect(bodies[2]!.utf16_units).toBeLessThan(1_000)
  } finally { store.close() }
})

const production = (id: string): PlanStep => ({ id, title: id, role: 'executor', acceptance: '通过样例检查', depends_on: [], write_paths: [] })
const ready = (summary: string, delivery?: object) => ({ state: 'ready', summary, delivery })

it('measures real planning wrappers from initial proposal through local and global revisions', async () => {
  const load = workload('master_planning'), directory = join(process.cwd(), '.cache', 'prompt-load-plan')
  mkdirSync(directory, { recursive: true })
  const steps = ['Android', 'Web', 'Backend'].map(production)
  let calls = 0
  const h = clusterHost({ async run(_, raw, schema, _signal, config, session) {
    const scene = ['initial_plan', 'local_revision', 'global_revision'][calls++]!
    const body = JSON.parse(raw)
    load.capture(scene, raw, schema, config?.context_protocol)
    expect(body.base_hash).toBeUndefined()
    expect(JSON.stringify(schema)).not.toContain('base_hash')
    const thread_id = session?.resumed_thread ?? 'planning'
    session?.event('session.started', { thread_id })
    const output = scene === 'initial_plan' ? {
      title: '三端项目', goal: '三个模块独立开发', constraints: ['离线'], approach: '约定接口后并行实施',
      deliverables: ['三个模块'], steps, execution: { runtime: 'agent_profiles', working_directory: directory,
        network_access: false, tools: ['native'], max_workers: 3, external_data: '合成数据' },
    } : { revision_request: { reason: body.feedback },
      ...(scene === 'global_revision' ? { goal: '核对全部模块与离线要求', steps: [] }
        : { steps: [{ id: 'Android', acceptance: '通过断网检查' }] }) }
    return { thread_id, turn_id: crypto.randomUUID(), output }
  } })
  try {
    h.store.cluster.projects.save({ ...h.store.cluster.projects.get('fixture-project')!, working_directory: directory })
    const response = await h.request('POST', 'task-groups', { goal: '按接口并行开发', project_id: 'fixture-project', mode: 'plan',
      network_access: false }, { 'idempotency-key': crypto.randomUUID() })
    const id = response.body.task.id
    for (const feedback of ['', '只调整 Android 的检查方式', '所有模块增加离线约束']) {
      if (feedback) {
        const current = h.engine.taskGroup(id, 'local-owner')
        const request = await h.request('POST', 'task-groups/' + id + '/plan-requests',
          { expected_version: current.task.version, feedback }, { 'idempotency-key': crypto.randomUUID() })
        expect(request.status).toBe(200)
      }
      await vi.waitFor(() => expect(h.store.cluster.groups.get(id)?.planning?.state).toBe('completed'), { timeout: 3000 })
      const detail = h.engine.taskGroup(id, 'local-owner')
      const plan = detail.pending_plan ?? detail.plan!, envelope = detail.pending_envelope ?? detail.envelope!
      expect(envelope.max_workers).toBe(3)
      if (feedback) expect(plan.changes?.changed).toHaveLength(calls === 2 ? 1 : 0)
      if (calls < 3) h.engine.approveTaskStage(id, { expected_version: detail.task.version, stage: 'plan', decision: 'approve',
        target_hash: plan.hash, execution_hash: envelope.hash }, deliveryIdentity())
    }
    const revision = z.toJSONSchema(RevisionOutputSchema)
    const revision_request_schema_utf8_bytes = Buffer.byteLength(JSON.stringify(revision.properties!.revision_request))
    const revision_instruction_utf8_bytes = Buffer.byteLength(MASTER_REVISION_INSTRUCTIONS)
    load.finish({ revision_request_schema_utf8_bytes, revision_instruction_utf8_bytes })
    expect(calls).toBe(3)
  } finally { h.close() }
}, 15000)

it.each(['single_worker', 'multiple_workers', 'parallel_workers', 'peer_followup', 'peer_missing_session'])(
  'measures complete offline work and communication sequences (%s)', async scenario => {
  const load = workload(scenario), parallel = scenario === 'parallel_workers', peer = scenario.startsWith('peer_')
  const names = scenario === 'single_worker' || peer ? ['制作成果'] : ['Android', 'Web', 'Backend']
  const steps = names.map((title, i) => ({ ...production('s' + i), title }))
  if (peer) steps.push({ ...production('guide'), title: '编写文档', role: 'document_builder', depends_on: ['s0'] })
  else if (scenario === 'multiple_workers') steps[1]!.role = 'analyst'
  let answers = 0, questions = 0, failedLoads = 0, peak = 0, active = 0, offered = 0
  const gate = Promise.withResolvers<void>()
  const h = deliveryHost({ async run(role, raw, schema, signal, config, session) {
    const body = JSON.parse(raw), thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID()
    if (body.peer_question && scenario === 'peer_missing_session') {
      failedLoads++
      load.control('session_unavailable')
      throw new NativeSessionUnavailable(thread_id)
    }
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    const reply = (output: unknown) => ({ thread_id, turn_id, output })
    if (body.peer_question) {
      expect(session!.resumed_thread).toBeTruthy()
      expect(body.peer_question).toContain('本次仅答疑')
      load.capture(answers++ ? 'passive_followup' : 'passive_answer', raw, schema, config?.context_protocol)
      return reply({ answer: '沿用当前项目配置' })
    }
    const protocol = config?.context_protocol ?? ''
    const enabled = protocol.includes(peerProtocol)
    if (enabled) {
      offered++
      expect(protocol).toMatch(/4问.*90秒/)
    }
    if (role === 'document_builder') {
      expect(enabled).toBe(true)
      load.capture(!questions ? 'active_question' : questions === 1 ? 'receive_answer' : 'receive_followup', raw, schema, config?.context_protocol)
      if (!questions) { questions++; return reply({ message: '@制作成果 默认地址在哪配置？' }) }
      if (scenario === 'peer_missing_session') expect(body.peer_note).toBe(unavailable)
      else {
        expect(body.peer_note).toContain('沿用当前项目配置')
        if (questions === 1) { questions++; return reply({ message: '@制作成果 离线场景也用该配置吗？' }) }
      }
    } else {
      expect(enabled).toBe(scenario !== 'single_worker')
      expect(JSON.stringify(schema).includes('list_task_members')).toBe(enabled)
      expect(body.task_members).toBeUndefined()
      expect(JSON.stringify(schema)).not.toMatch(/ask_agent|reply_agent|wait_agents|responsible_artifact_id|retained_check_ids/)
      expect(body.peer_agents).toBeUndefined()
      load.capture(enabled ? 'available_peer' : 'no_communication', raw, schema, config?.context_protocol)
      peak = Math.max(peak, ++active)
      if (parallel) {
        if (active === 3) gate.resolve()
        signal.addEventListener('abort', () => gate.resolve(), { once: true })
        await gate.promise
      }
      active--
    }
    return reply(ready('合成工作已完成'))
  } })
  try {
    const id = h.prepare(steps, undefined, ['native'], parallel ? 3 : 1).task.id
    h.effects.start()
    await h.effects.idle()
    const end = decideDelivery(h, id)
    expect(end.task.stage, end.task.blocker).toBe('completed')
    expect(peak).toBe(parallel ? 3 : 1)
    expect(answers).toBe(scenario === 'peer_followup' ? 2 : 0)
    expect(failedLoads).toBe(scenario === 'peer_missing_session' ? 1 : 0)
    load.finish({ peak, failed_loads: failedLoads, offered, active_instruction_utf8_bytes: offered ? Buffer.byteLength(peerProtocol) : 0 })
  } finally { gate.resolve(); await h.close() }
}, 15000)

it.each(['independent', 'joint_and_supplement', 'same_thread_rework', 'clean_thread_rework'])(
  'measures independent checks, missing evidence and actual host repair dispatch (%s)', async scenario => {
  const load = workload(scenario), repair = scenario.endsWith('_rework'), joint = scenario === 'joint_and_supplement'
  let repairs = 0, reviews = 0, missing = 0
  const path = 'candidate.txt'
  const step: PlanStep = { ...production('build'), output_files: [path], write_paths: [path] }
  const review: PlanStep = { ...production('verify'), role: 'verifier', depends_on: ['build'],
    input_files: [{ path, from_step: 'build' }], ...(joint ? {
      acceptance_items: [{ id: 'login', outcome: '认证成功' }, { id: 'reopen', outcome: '重启后可用' }] } : {}) }
  const h = deliveryHost({ async run(role, raw, schema, _signal, config, session) {
    const ctx = JSON.parse(raw)
    const thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.submission?.('starting')
    if (role === 'executor' && session!.resumed_thread && scenario === 'clean_thread_rework') {
      missing++
      load.control('session_unavailable')
      throw new NativeSessionUnavailable(thread_id)
    }
    session!.event('session.started', { thread_id })
    session!.submission?.('accepted')
    session!.event('session.turn', { turn_id, thread_id })
    if (role === 'executor') {
      const fixing = !!ctx.rework_feedback
      if (fixing) {
        repairs++
        expect(!!session!.resumed_thread).toBe(scenario === 'same_thread_rework')
        expect(ctx.recovery_context).toBeUndefined()
        expect(ctx.previous_summary).toBeUndefined()
        expect(ctx.plan_projection).toBeUndefined()
        expect(raw).not.toContain('PRIVATE_BUILD_SUMMARY')
      }
      load.capture(fixing ? scenario : 'production', raw, schema, config?.context_protocol)
      writeFileSync(join(session!.directory, path), fixing ? 'fixed' : 'first')
      return { thread_id, turn_id, output: ready(fixing ? '已修复' : 'PRIVATE_BUILD_SUMMARY', { files: [{ path, name: path }] }) }
    }
    const second = !!reviews++
    const stage = joint ? second ? 'supplement' : 'joint' : second ? 'reverification' : 'independent'
    load.capture(stage, raw, schema, config?.context_protocol)
    const file = ctx.delivery_candidates[0]
    const failed = repair && !second
    const checks = [{ artifact_id: file.id, sha256: file.sha256, method: '读取候选版本',
      status: failed ? 'failed' : 'passed', evidence: failed ? '初版配置错误' : '合成反例通过' }]
    const scenarios = joint ? [{ item_id: second ? 'reopen' : 'login', artifact_ids: [file.id], status: 'passed',
      method: '合成回放', environment: 'simulation', cases: 1, input: '登录', expected: '成功', actual: '成功',
      reproduce: '登录后重启', untested: '未调用真实设备' }] : undefined
    return { thread_id, turn_id, output: ready('合成验收', { files: [], checks, scenarios }) }
  } })
  try {
    const id = h.prepare([step, review]).task.id
    h.effects.start()
    await h.effects.idle()
    if (repair) {
      h.engine.reworkSteps(id, ['build', 'verify'].map(step_id => ({ step_id, instruction: '初版配置错误，修复并复测' })), deliveryIdentity())
      await h.effects.idle()
    }
    if (joint) {
      const before = h.engine.taskGroup(id, 'local-owner')
      expect(h.engine.canVerify(id), before.task.blocker).toBe(true)
      h.engine.dispatchVerification(id, { expected_version: before.task.version }, deliveryIdentity())
      await h.effects.idle()
    }
    const end = decideDelivery(h, id)
    expect(end.task.stage, end.task.blocker).toBe('completed')
    expect(repairs).toBe(repair ? 1 : 0)
    expect(reviews).toBe(repair || joint ? 2 : 1)
    expect(missing).toBe(scenario === 'clean_thread_rework' ? 1 : 0)
    expect(end.delivery?.manifest?.verification).toBe('reported')
    const regular = JSON.stringify(workerSchema(step))
    expect(regular).not.toMatch(/"checks"|"scenarios"|retained_check_ids|responsible_artifact_id/)
    load.finish({ failed_loads: missing, ordinary_verification_fields_utf8_bytes: 0,
      ordinary_schema_utf8_bytes: Buffer.byteLength(regular), verification_schema_utf8_bytes: Buffer.byteLength(JSON.stringify(workerSchema(review))) })
  } finally { await h.close() }
}, 15000)

it('measures residency, eviction, native recovery and an unavailable session without counting control RPCs as prompts', async () => {
  const store = new Store(':memory:'), pool = enableRuntimePool(store, 60, 1), settings = new ClusterSettings(store)
  const master = settings.reasoning(settings.agents().find(agent => agent.id === 'orchestrator')!)
  const load = workload('session_management'), scenes: string[] = []
  let closed = 0, missing = false
  const adapter = persistentReasoner(store, 'offline:master', { async run(_, input, schema, _signal, config) {
    const requested = config!.text_session!.id, thread_id = requested ?? 'test-thread'
    const lease = await useNativeRuntime(config, 'offline', 'synthetic', _signal, requested,
      () => ({ healthy: () => true, close: async () => { closed++ } }))
    if (missing) {
      load.control('session_unavailable')
      await lease.release()
      throw new NativeSessionUnavailable(thread_id)
    }
    const stage = lease.warm ? 'resident_reuse' : requested ? 'native_resume' : 'first_start'
    scenes.push(stage)
    load.capture(stage, input, schema, config?.context_protocol)
    config!.text_session!.started!(thread_id)
    await lease.release(thread_id)
    return { thread_id, turn_id: crypto.randomUUID(), output: { reply: 'ok' } }
  } })
  const run = () => adapter.run('orchestrator', JSON.stringify({ mode: 'plan', goal: '只传增量', message: '回合' + scenes.length }),
    { type: 'object', properties: { reply: { type: 'string' } } }, new AbortController().signal,
    { ...master, mode: 'plan', prompt_purpose: 'plan', input_id: 'stage-' + scenes.length })
  try {
    await run()
    await run()
    pool.configure({ idle_seconds: 0, idle_limit: 1 })
    expect(pool.counts.idle).toBe(0)
    expect(closed).toBe(1)
    load.control('process_released')
    pool.configure({ idle_seconds: 60, idle_limit: 1 })
    await run()
    expect(scenes).toEqual(['first_start', 'resident_reuse', 'native_resume'])
    pool.invalidate()
    missing = true
    await expect(run()).rejects.toBeInstanceOf(NativeSessionUnavailable)
    const stages = load.finish({ failed_loads: 1, pool_usage: pool.usage })
    expect(stages.process_released!.total_utf8_bytes).toBe(0)
    expect(stages.session_unavailable!.calls).toBe(0)
  } finally { await pool.close(); store.close() }
})

// Optional, offline replay of the redacted counters from verify-worker-residency-live.mjs.
// Never read provider logs or create a live session as part of a test run.
const recorded = process.env.CLUSTER_PROMPT_LOAD_LIVE_RUN
if (recorded) it('includes measured native token receipts from the explicitly selected synthetic run', () => {
  const id = z.uuid().parse(recorded)
  const count = z.number().int().nonnegative()
  const usage = z.object({ adapter_calls: count, input_tokens: count.nullable(), output_tokens: count.nullable(),
    cached_input_tokens: count.nullable() })
  let found = 0
  for (const [name, runtime] of [['codex', 'codex_app_server'], ['agy', 'antigravity_cli']] as const) {
    const path = join('.cache', 'worker-residency-live', id, name + '.json')
    if (!existsSync(path)) continue
    const report = z.object({
      live: z.literal(true), synthetic: z.literal(true), passed: z.literal(true), runtime: z.literal(runtime), usage,
      steps: z.array(z.object({ name: z.enum(['develop', 'resident', 'answer', 'rework']), input_bytes: count,
        schema_bytes: count, usage })).length(4),
    }).parse(JSON.parse(readFileSync(path, 'utf8')))
    expect(report.steps.map(s => s.name)).toEqual(['develop', 'resident', 'answer', 'rework'])
    const by_stage = Object.fromEntries(report.steps.map(s => [s.name,
      { body_utf8_bytes: s.input_bytes, schema_utf8_bytes: s.schema_bytes, ...s.usage }]))
    console.log(JSON.stringify({ kind: 'prompt_load', scenario: 'recorded_session', measurement: 'recorded_live_synthetic',
      runtime, actual_model_calls: report.usage.adapter_calls, ...report.usage, by_stage,
      body_utf8_bytes: report.steps.reduce((n, s) => n + s.input_bytes, 0),
      schema_utf8_bytes: report.steps.reduce((n, s) => n + s.schema_bytes, 0),
      fixed_protocol_utf8_bytes: null, host_instructions_in_body_utf8_bytes: null, context_increment_utf8_bytes: null,
      total_utf8_bytes: null }))
    found++
  }
  expect(found).toBeGreaterThan(0)
})
