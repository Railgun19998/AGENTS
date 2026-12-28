/** Exercise authorized task-member lookups through the real dispatcher with controlled model replies. */
import { expect, it, vi } from 'vitest'
import { peerBudgetKey } from '../src/cluster/peer-limits.ts'
import { OutputFormat } from '../src/executor/adapters/output-format.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const producer = { id: 'build', role: 'executor', title: '实现接口', depends_on: [], acceptance: '核对接口约定' }
const consumer = { id: 'guide', role: 'document_builder', title: '编写调用示例', depends_on: ['build'], acceptance: '检查示例' }
const ready = { state: 'ready', summary: '已完成' }
const reply = (thread_id: string, output: unknown) => ({ thread_id, turn_id: crypto.randomUUID(), output })
const action = 'list_task_members'
const request = (schema: Record<string, unknown>) => new OutputFormat(schema).read(JSON.stringify({ response: { action } }))

it.each(['codex_app_server', 'antigravity_cli', 'claude_cli'] as const)('offers a private, on-demand roster before any peer starts on %s', async runtime => {
  let initial = '', instruction = '', roster: unknown
  const h = deliveryHost({ async run(_, raw, schema, _signal, config, session) {
    const body = JSON.parse(raw), id = body.work_item?.id ?? session!.resumed_thread!
    if (id === 'build') {
      if (!initial) {
        initial = raw
        instruction = [body.instruction, config?.context_protocol].join('\n')
        return reply(id, request(schema))
      }
      roster = body.task_members
    }
    return reply(id, ready)
  } })
  try {
    if (runtime !== 'codex_app_server') {
      h.settings.saveRuntime(runtime, { path: process.execPath, model: 'controlled', api_key_env: '', expected_version: 0 }, deliveryIdentity())
      const { id, version, ...profile } = h.settings.agents().find(a => a.id === 'executor')!
      h.settings.saveAgent(id, { ...profile, runtime, expected_version: version }, deliveryIdentity())
    }
    const { task } = h.prepare([producer, consumer])
    h.effects.start()
    await h.effects.idle()
    const detail = h.engine.taskGroup(task.id, 'local-owner')
    expect(instruction, detail.task.blocker).toContain(action)
    expect(JSON.parse(initial)).not.toHaveProperty('task_members')
    expect(initial).not.toContain(consumer.title)
    // Exact keys prevent leaking prompts, permissions, native session IDs or acceptance text.
    expect(roster, detail.task.blocker).toEqual([producer, consumer].map(step => ({
      step_id: step.id, agent_id: step.role, name: h.settings.agents().find(a => a.id === step.role)!.name,
      title: step.title, state: step === producer ? expect.stringMatching(/^(starting|running)$/) : 'pending', contactable: false,
    })))
    const attempt = h.store.tickets.get(task.ticket_ids[0]!)!.assignments.at(-1)!
    expect(h.store.get(peerBudgetKey(attempt.id))).toMatchObject({ accepted: [], invalid: 0 })
    expect(detail.events.filter(e => e.type.startsWith('collaboration.peer_'))).toEqual([])
  } finally { await h.close() }
})

it('refreshes a parallel peer from no live turn to contactable, then routes by step ID', async () => {
  const started = Promise.withResolvers<void>(), publish = Promise.withResolvers<void>()
  const published = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const snapshots: unknown[] = []
  let answer = '', question = ''
  const h = deliveryHost({ supportsSteering: true, async run(_, raw, schema, _signal, config, session, observe) {
    const body = JSON.parse(raw), id = body.work_item?.id ?? session!.resumed_thread!
    const result = reply(id, ready)
    session!.event('session.started', { thread_id: id })
    session!.event('session.turn', { thread_id: id, turn_id: result.turn_id })
    if (id === 'backend') {
      started.resolve()
      await publish.promise
      observe?.({ thread_id: id, turn_id: result.turn_id, async steer(text) {
        question = text
        config!.on_peer_text!('@frontend 返回空数组', id)
        return { state: 'delivered', code: 'runtime_accepted', message: '已送达' }
      } })
      published.resolve()
      await finish.promise
      return result
    }
    if (body.peer_note) {
      answer = body.peer_note
      finish.resolve()
      return result
    }
    await started.promise
    if (body.task_members) snapshots.push(body.task_members)
    if (snapshots.length === 1) { publish.resolve(); await published.promise }
    return { ...result, output: snapshots.length < 2 ? request(schema) : { message: '@backend 空列表返回什么？' } }
  } })
  try {
    const { task } = h.prepare(['frontend', 'backend'].map(id => ({ ...producer, id, title: id, write_paths: [] })), undefined, ['native'], 2)
    h.effects.start()
    await vi.waitFor(() => expect(answer, h.engine.taskGroup(task.id, task.owner).task.blocker).toBeTruthy(), { timeout: 5000 })
    await h.effects.idle()
    expect(snapshots).toMatchObject([
      [{ contactable: false }, { step_id: 'backend', state: 'running', contactable: false }],
      [{ contactable: false }, { step_id: 'backend', state: 'running', contactable: true }],
    ])
    expect(question).toContain('空列表返回什么')
    expect(answer).toContain('返回空数组')
    expect(h.engine.taskGroup(task.id, task.owner).events.filter(e => e.type.startsWith('collaboration.peer_')))
      .toMatchObject([{ type: 'collaboration.peer_question' }, { type: 'collaboration.peer_reply', data: { mode: 'active' } }])
  } finally { started.resolve(); publish.resolve(); published.resolve(); finish.resolve(); await h.close() }
}, 12000)

it.each(['no-budget', 'unavailable', 'pending-answer'] as const)('keeps completed steps visible but not contactable (%s)', async scenario => {
  let roster: unknown, key = '', denied = ''
  const h = deliveryHost({ async run(_, raw, schema, _signal, _config, session) {
    const body = JSON.parse(raw), id = body.work_item?.id ?? session!.resumed_thread!
    if (id === 'build') return reply(id, ready)
    if (body.peer_note) { denied = body.peer_note; return reply(id, ready) }
    if (body.task_members) {
      roster = body.task_members
      return reply(id, scenario === 'no-budget' ? ready : { message: '@build 返回什么？' })
    }
    const attempt = h.store.tickets.get(key)!.assignments.at(-1)!
    if (scenario === 'unavailable') h.store.set('native-peer-receipt:' + attempt.id, { thread: 'build', result: 'unavailable' })
    if (scenario === 'pending-answer') h.store.set('native-peer-pending:' + attempt.id, { thread: 'build' })
    return reply(id, request(schema))
  } })
  try {
    if (scenario === 'no-budget') h.settings.saveCollaboration({ ...h.settings.collaboration(), questions: 0 }, deliveryIdentity())
    const { task } = h.prepare([producer, consumer])
    key = task.ticket_ids[0]!
    h.effects.start()
    await h.effects.idle()
    expect(roster, h.engine.taskGroup(task.id, task.owner).task.blocker).toMatchObject([
      { step_id: 'build', state: 'completed', contactable: false }, { step_id: 'guide', contactable: false },
    ])
    if (scenario !== 'no-budget') expect(denied).toContain(scenario === 'unavailable' ? '无法恢复' : '待核实')
    const caller = h.store.tickets.get(task.ticket_ids[1]!)!.assignments.at(-1)!
    expect(h.store.get(peerBudgetKey(caller.id))).toMatchObject({ accepted: [] })
  } finally { await h.close() }
})

it.each(['foreign', 'corrected', 'revoked', 'extra', 'loop'] as const)('rejects unsafe or unbounded lookups (%s)', async scenario => {
  let calls = 0, results = 0, grant = ''
  const h = deliveryHost({ async run(_, raw, schema, _signal, _config, session) {
    calls++
    if (JSON.parse(raw).task_members) results++
    const result = reply('build', request(schema))
    if (scenario === 'foreign') session!.event('session.started', { thread_id: 'other' })
    if (scenario === 'revoked') h.store.cluster.grants.revoke(grant, new Date().toISOString())
    if (scenario === 'corrected') return { ...result, native_output: false as const }
    if (scenario === 'extra') return { ...result, output: { response: { action, task_id: 'other' } } }
    return result
  } })
  try {
    const { task } = h.prepare([producer, consumer])
    grant = task.grant_id!
    h.effects.start()
    await h.effects.idle()
    expect(calls).toBe(scenario === 'loop' ? 9 : 1)
    expect(results).toBe(scenario === 'loop' ? 8 : 0)
    expect(h.store.tickets.get(task.ticket_ids[0]!)!.ended?.outcome).not.toBe('completed')
    expect(h.engine.taskGroup(task.id, task.owner).events.filter(e => e.type.startsWith('collaboration.peer_'))).toEqual([])
  } finally { await h.close() }
})

it('lets a worker look up and contact a completed member without spending its only question on the lookup', async () => {
  let first = true, roster: unknown, answer = '', passive = ''
  const h = deliveryHost({ async run(_, raw, schema, _signal, config, session) {
    const body = JSON.parse(raw)
    if (body.peer_question) {
      passive = JSON.stringify([body, schema, config?.context_protocol])
      return reply(session!.resumed_thread!, { answer: '空列表返回空数组' })
    }
    const id = body.work_item?.id ?? session!.resumed_thread!
    if (id === 'build') return reply(id, ready)
    if (first) {
      first = false
      return reply(id, request(schema))
    }
    if (!body.peer_note) {
      roster = body.task_members
      const target = body.task_members.find((row: { contactable: boolean }) => row.contactable)
      return reply(id, { message: '@' + target.step_id + ' 空列表返回什么？' })
    }
    expect(body.task_members).toBeUndefined()
    answer = body.peer_note
    return reply(id, ready)
  } })
  try {
    h.settings.saveCollaboration({ ...h.settings.collaboration(), questions: 1 }, deliveryIdentity())
    const { task } = h.prepare([producer, consumer])
    h.effects.start()
    await h.effects.idle()
    const detail = h.engine.taskGroup(task.id, 'local-owner')
    expect(roster, detail.task.blocker).toMatchObject([
      { step_id: 'build', state: 'completed', contactable: true }, { step_id: 'guide', contactable: false },
    ])
    expect(answer, detail.task.blocker).toContain('空列表返回空数组')
    expect(passive).not.toContain('task_members')
    expect(detail.events.filter(e => e.type.startsWith('collaboration.peer_'))).toMatchObject([
      { type: 'collaboration.peer_question', data: { step_id: 'guide', recipient_step_id: 'build' } },
      { type: 'collaboration.peer_reply', data: { step_id: 'build', recipient_step_id: 'guide', mode: 'original' } },
    ])
  } finally { await h.close() }
})

it('omits the lookup protocol, schema and roster for a single work item', async () => {
  const packets: string[] = []
  const h = deliveryHost({ async run(_, raw, schema, _signal, config) {
    packets.push(JSON.stringify([raw, schema, config?.context_protocol]))
    return reply('build', ready)
  } })
  try {
    h.prepare([producer])
    h.effects.start()
    await h.effects.idle()
    expect(packets).toHaveLength(1)
    expect(packets[0]).not.toContain('task_members')
  } finally { await h.close() }
})

it.each([false, true])('honors required empty attachment notes and rejects mixed notes (mixed=%s)', async mixed => {
  const id = crypto.randomUUID()
  let received = false, prompt = ''
  const h = deliveryHost({ async run(_, raw, schema, _signal, config) {
    const body = JSON.parse(raw)
    if (body.task_members) received = true
    else prompt = config?.context_protocol ?? ''
    const packet = body.task_members ? { response: { state: 'blocked', summary: '已检查分工' }, attachment_notes: [] }
      : { response: { action }, attachment_notes: mixed ? [{ attachment_id: id, summary: '不应接收' }] : [] }
    return reply('build', new OutputFormat(schema).read(JSON.stringify(packet)))
  } })
  const archive = vi.spyOn(h.store.cluster.attachments, 'list').mockReturnValue([
    { id, name: 'source.txt', kind: 'text', media_type: 'text/plain', bytes: 1, sha256: 'source-hash', created_at: '' },
  ])
  try {
    const { task } = h.prepare([producer, consumer])
    h.effects.start()
    await h.effects.idle()
    const detail = h.engine.taskGroup(task.id, task.owner)
    expect(prompt).toContain('保留空数组 attachment_notes')
    expect(received, detail.task.blocker).toBe(!mixed)
    expect(detail.task.blocker).toContain(mixed ? '成员查询须单独提交' : '已检查分工')
  } finally { archive.mockRestore(); await h.close() }
})
