/** Offline host-packet benchmark. The fake adapter sees the result of the real chat and session wrappers. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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
      body, first_body: bodies[0], last_body: bodies.at(-1), schema, tokens: null }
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
      calls: bodies.length, body: sum(bodies), by_call: bodies, schema: sum(schemas), tokens: null }))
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
