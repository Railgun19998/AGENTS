import { afterEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { taskSteering } from '../src/cluster/steering.ts'
import type { Reasoner, LiveTurn } from '../src/executor/adapters/codex-reasoner.ts'
import { steeringHost, identity } from './fixtures/steering.ts'
import { GuidanceInbox, guidanceAccepted } from '../src/executor/adapters/guidance-inbox.ts'

const hosts: ReturnType<typeof steeringHost>[] = []
it('keeps the queue claim live through synchronous status queries and a replay from the adapter', async () => {
  const { h, id, target, message, steer, finish } = await busyMaster()
  const command = identity(), promote = () => h.orchestrator.steerMessage(id, message.id, { target_id: target.id }, command)
  let observed: string | undefined, replay: ReturnType<typeof promote> | undefined
  steer.mockImplementationOnce(async () => {
    observed = h.orchestrator.queuedMessages(id, command.actor).items.find(m => m.id === message.id)?.state
    replay = promote()
    return guidanceAccepted
  })
  try {
    const result = await promote()
    expect(observed).toBe('steering')
    expect(result).toMatchObject({ state: 'steered', steering: { state: 'delivered' } })
    expect(await replay).toEqual(result)
    expect(steer).toHaveBeenCalledOnce()
    expect(h.store.cluster.events.recent(id).some(e => e.data.id === message.id && e.type === 'conversation.unknown')).toBe(false)
  } finally { finish(); await h.effects.idle() }
})

it('persists queued guidance and later updates the promoted task message without repeating delivery', async () => {
  const inbox = new GuidanceInbox(), { h, id, target, message, steer, finish } = await busyMaster()
  steer.mockImplementationOnce(async text => inbox.enqueue(text))
  const input = { target_id: target.id }, command = identity()
  const accepted = await h.orchestrator.steerMessage(id, message.id, input, command)
  expect(accepted).toMatchObject({ state: 'steered', steering: { state: 'queued' } })
  expect(taskSteering(h.store).view(id, 'local-owner').receipts.at(-1)?.state).toBe('queued')
  expect(h.store.memory.entries.list(id).some(entry => entry.content === message.text)).toBe(false)
  for (const input of inbox.take()) input.confirm(guidanceAccepted)
  await vi.waitFor(() => expect(h.store.cluster.events.recent(id).filter(event => event.type === 'conversation.steered').at(-1)?.data.steering).toMatchObject({ state: 'delivered' }))
  expect(h.store.memory.entries.list(id).filter(entry => entry.content === message.text)).toMatchObject([{
    key: 'conversation-user:' + message.id + ':0', thread_id: target.thread_id, turn_id: target.turn_id,
    native_history: { runtime: target.runtime, source: 'steering' },
  }])
  const replay = await taskSteering(h.store).send(id, { target_id: target.id, text: message.text }, { actor: 'local-owner', idempotency_key: accepted.steering!.key })
  expect(replay.state).toBe('delivered'); expect(steer).toHaveBeenCalledOnce()
  finish(); await h.effects.idle()
})
it.each(['rejected', 'unknown'] as const)('settles deferred %s once without replaying the promotion', async state => {
  const { h, id, target, message, steer, run, finish } = await busyMaster()
  const inbox = new GuidanceInbox(), command = identity()
  steer.mockImplementationOnce(async text => inbox.enqueue(text))
  const promote = () => h.orchestrator.steerMessage(id, message.id, { target_id: target.id }, command)
  expect(await promote()).toMatchObject({ state: 'steered', steering: { state: 'queued' } })
  expect(h.orchestrator.queuedMessages(id, 'local-owner').items).toEqual([])
  if (state === 'unknown') inbox.take()
  inbox.close()
  await vi.waitFor(async () => expect(await promote()).toMatchObject({
    state: state === 'rejected' ? 'queued' : 'unknown', steering: { state },
  }))
  expect(steer).toHaveBeenCalledOnce()
  finish()
  await vi.waitFor(() => expect(h.store.cluster.groups.get(id)?.stage).toBe('replied'))
  await h.effects.idle()
  expect(run).toHaveBeenCalledTimes(state === 'rejected' ? 2 : 1)
})

it('does not retry a thrown transport error even when the client repeats the request', async () => {
  const { h, id, target, message, steer, run, finish } = await busyMaster()
  steer.mockRejectedValueOnce(new Error('lost connection'))
  const key = identity()
  for (let i = 0; i < 2; i++) {
    expect(await h.orchestrator.steerMessage(id, message.id, { target_id: target.id }, key))
      .toMatchObject({ state: 'unknown', steering: { state: 'unknown', code: 'receipt_lost' } })
  }
  finish(); await h.effects.idle()
  expect(steer).toHaveBeenCalledOnce()
  expect(run).toHaveBeenCalledOnce()
})

it('does not restore a cancelled promotion when its late confirmation refuses delivery', async () => {
  const { h, id, target, message, steer, finish } = await busyMaster()
  const inbox = new GuidanceInbox()
  steer.mockImplementationOnce(async text => inbox.enqueue(text))
  const accepted = await h.orchestrator.steerMessage(id, message.id, { target_id: target.id }, identity())
  h.orchestrator.cancel(id)
  inbox.close()
  await taskSteering(h.store).confirmed(accepted.steering!)
  expect(h.orchestrator.queuedMessages(id, 'local-owner').items).toEqual([])
  expect(h.store.cluster.events.recent(id).filter(e => e.data.id === message.id).at(-1)?.data.state).toBe('cancelled')
  finish(); await h.effects.idle()
})

it('applies auto, queue and explicit steering to task messages with FIFO and replay protection', async () => {
  const { h, id, message, steer, finish } = await busyMaster()
  h.orchestrator.withdrawMessage(id, message.id, 'local-owner')
  const send = (text: string, delivery: string) => h.request('POST', 'task-groups/' + id + '/messages',
    { text, delivery }, { 'idempotency-key': text })
  await send('one', 'auto')
  await send('one', 'auto')
  await send('two', 'queue')
  await send('three', 'auto')
  await send('four', 'steer')
  await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(2))
  expect(steer.mock.calls.map(([text]) => text.split('\n')[0])).toEqual(['one', 'four'])
  await vi.waitFor(() => expect(h.orchestrator.queuedMessages(id, 'local-owner').items.map(item => item.text)).toEqual(['two', 'three']))
  expect(h.store.cluster.events.recent(id).filter(e => e.type === 'conversation.steered').map(e => e.data.text)).toEqual(['one', 'four'])
  finish(); await h.effects.idle()
})

afterEach(async () => { for (const h of hosts.splice(0)) await h.close() })
async function busyMaster(state: 'delivered' | 'unknown' | 'rejected' = 'delivered') {
  let finish!: () => void
  const steer = vi.fn<LiveTurn['steer']>(async () => ({ state, code: state, message: '受控回执' }))
  const run = vi.fn<Reasoner['run']>(async (_r, input, _s, signal, _c, _session, observe) => {
    if (JSON.parse(input).purpose === 'task_message') return { thread_id: 'master', turn_id: 'reply', output: { reply: '排队处理完成', forward: null } }
    observe?.({ thread_id: 'original-master', turn_id: 'original-turn', steer })
    await new Promise<void>(resolve => { finish = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    observe?.(undefined)
    return { thread_id: 'original-master', turn_id: 'original-turn', output: { title: '原任务', reply: '原调用完成' } }
  })
  const h = steeringHost('unused', undefined, { supportsSteering: true, run }); hosts.push(h)
  h.effects.start()
  const d = await h.request('POST', 'task-groups', { goal: '原目标' }, { 'idempotency-key': 'create' })
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const id = d.body.task.id as string, target = taskSteering(h.store).view(id, 'local-owner').targets.find(t => t.available)!
  const message = h.orchestrator.message(id, { text: '就像这样' }, identity())
  return { h, id, target, message, steer, run, finish: () => finish() }
}

it('promotes a queued message to the original busy master once across concurrent and later HTTP retries', async () => {
  const { h, id, target, message, steer, run, finish } = await busyMaster()
  expect((await h.request('GET', `task-groups/${id}/messages`)).body.items).toMatchObject([{ id: message.id, state: 'queued' }])
  const path = `task-groups/${id}/messages/${message.id}/steer`, body = { target_id: target.id }, headers = { 'idempotency-key': 'promote' }
  const [first, second] = await Promise.all([h.request('POST', path, body, headers), h.request('POST', path, body, headers)])
  expect(first).toEqual(second)
  expect(first).toMatchObject({ status: 200, body: { state: 'steered', steering: { state: 'delivered', text: message.text, target: { thread_id: 'original-master', turn_id: 'original-turn' } } } })
  expect(steer).toHaveBeenCalledOnce()
  expect(steer).toHaveBeenCalledWith(expect.stringContaining(message.text + '\n[AGENTS input_id=' + message.id + ';'))
  expect(h.store.memory.entries.find!(id, 'conversation-user:' + message.id + ':0')).toMatchObject({
    content: message.text, thread_id: target.thread_id, native_history: { runtime: target.runtime, source: 'steering' },
  })
  expect((await h.request('GET', `task-groups/${id}/messages`)).body.items).toEqual([])
  expect(await h.request('POST', path, body, headers)).toEqual(first)
  expect((await h.request('POST', path, { target_id: 'changed' }, headers)).status).toBe(409)
  finish(); await vi.waitFor(() => expect(h.store.cluster.groups.get(id)?.stage).toBe('replied'))
  await h.effects.idle()
  expect(run).toHaveBeenCalledOnce(); expect(h.store.cluster.groups.list()).toHaveLength(1)
})

it('withdraws only queued messages and never places deleted text in model memory', async () => {
  const { h, id, message, run, finish } = await busyMaster()
  const path = `task-groups/${id}/messages/${message.id}/withdraw`
  expect(await h.request('POST', path, {}, { 'idempotency-key': 'delete' })).toMatchObject({ status: 200, body: { state: 'withdrawn' } })
  expect((await h.request('POST', path, {}, { 'idempotency-key': 'delete-again' })).body.state).toBe('withdrawn')
  expect((await h.request('GET', `task-groups/${id}/messages`)).body.items).toEqual([])
  expect(h.store.memory.entries.list(id).some(entry => entry.content === message.text)).toBe(false)
  finish(); await vi.waitFor(() => expect(h.store.cluster.groups.get(id)?.stage).toBe('replied')); await h.effects.idle()
  expect(run).toHaveBeenCalledOnce()
})

it('registers the active master inbox reply so another queued message can guide that exact turn', async () => {
  let finish!: () => void
  const steer = vi.fn(async () => ({ state: 'delivered' as const, code: 'accepted', message: '已接收' }))
  const run = vi.fn<Reasoner['run']>(async (_r, input, _s, signal, _c, _session, observe) => {
    if (JSON.parse(input).purpose !== 'task_message') return { thread_id: 'initial', turn_id: 'initial', output: { title: '会话', reply: '已就绪' } }
    observe?.({ thread_id: 'inbox-thread', turn_id: 'inbox-turn', steer })
    await new Promise<void>(resolve => { finish = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    observe?.(undefined)
    return { thread_id: 'inbox-thread', turn_id: 'inbox-turn', output: { reply: '长回复完成', forward: null } }
  })
  const h = steeringHost('unused', undefined, { supportsSteering: true, run }); hosts.push(h); h.effects.start()
  const d = await h.request('POST', 'task-groups', { goal: '原会话' }, { 'idempotency-key': 'create' }), id = d.body.task.id
  await vi.waitFor(() => expect(h.store.cluster.groups.get(id)?.stage).toBe('replied'))
  const first = h.orchestrator.message(id, { text: '写一段长回复' }, identity())
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const second = h.orchestrator.message(id, { text: '补充要求' }, identity())
  const target = taskSteering(h.store).view(id, 'local-owner').targets.find(t => t.available)!
  expect(target).toMatchObject({ agent_id: 'orchestrator', thread_id: 'inbox-thread', turn_id: 'inbox-turn' })
  expect((await h.request('POST', `task-groups/${id}/messages/${first.id}/withdraw`, {})).status).toBe(409)
  expect(await h.orchestrator.steerMessage(id, second.id, { target_id: target.id }, identity())).toMatchObject({ state: 'steered' })
  finish(); await h.effects.idle()
  expect(steer).toHaveBeenCalledOnce(); expect(run).toHaveBeenCalledTimes(2)
})

it('keeps rejected steering queued for normal master processing', async () => {
  const { h, id, target, message, steer, run, finish } = await busyMaster('rejected')
  const second = h.orchestrator.message(id, { text: '后发的第二条消息' }, identity())
  const path = `task-groups/${id}/messages/${message.id}/steer`, body = { target_id: target.id }, headers = { 'idempotency-key': 'reject' }
  expect(await h.request('POST', path, body, headers)).toMatchObject({ status: 200, body: { state: 'queued', steering: { state: 'rejected' } } })
  await h.request('POST', path, body, headers); expect(steer).toHaveBeenCalledOnce()
  expect((await h.request('GET', `task-groups/${id}/messages`)).body.items.map((item: { id: string }) => item.id)).toEqual([message.id, second.id])
  finish(); await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3)); await h.effects.idle()
  const replies = h.store.cluster.events.recent(id).filter(e => e.type === 'conversation.replied')
  expect(replies).toHaveLength(2); expect(replies[0]!.data.error).toBeUndefined()
  expect(run.mock.calls.filter(row => JSON.parse(row[1]).purpose === 'task_message').map(row => JSON.parse(row[1]).message))
    .toEqual([message.text, second.text])
})
it('does not pause another conversation while steering delivery is awaiting acknowledgement', async () => {
  const { h, id, target, message, steer, run, finish } = await busyMaster()
  let acknowledge!: () => void
  steer.mockImplementationOnce(() => new Promise(resolve => { acknowledge = () => resolve({ state: 'delivered', code: 'delivered', message: '已接收' }) }))
  const delivery = h.orchestrator.steerMessage(id, message.id, { target_id: target.id }, identity())
  await vi.waitFor(() => expect(acknowledge).toBeTypeOf('function'))
  run.mockImplementationOnce(async () => ({ thread_id: 'outside', turn_id: 'outside', output: { title: '独立对话', reply: '正常回复' } }))
  try {
    const other = await h.request('POST', 'conversations', { text: '引导期间的其他对话' }, { 'idempotency-key': 'outside-chat' })
    await vi.waitFor(() => expect(h.orchestrator.conversations.page(other.body.conversation.id, 'local-owner').messages[0]?.state).toBe('replied'))
    expect(h.orchestrator.queuedMessages(id, 'local-owner').items[0]?.state).toBe('steering')
  } finally { acknowledge(); await delivery; finish() }
  await h.effects.idle()
})

it('does not requeue unknown delivery or replay a durable interrupted promotion after recovery', async () => {
  const { h, id, target, message, steer, run, finish } = await busyMaster('unknown')
  expect((await h.request('POST', `task-groups/${id}/messages/${message.id}/steer`, { target_id: target.id }, { 'idempotency-key': 'lost' })).body).toMatchObject({ state: 'unknown', steering: { state: 'unknown' } })
  const interrupted = h.orchestrator.message(id, { text: '宿主中断的另一条消息' }, identity())
  h.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: 0, type: 'conversation.steering',
    data: { ...interrupted, state: 'steering', steering_key: 'interrupted', steering_target_id: target.id } })
  expect(h.orchestrator.queuedMessages(id, 'local-owner').items).toEqual([])
  expect(h.store.cluster.events.recent(id).filter(e => e.data.id === interrupted.id).at(-1)?.data).toMatchObject({ state: 'unknown' })
  finish(); await vi.waitFor(() => expect(h.store.cluster.groups.get(id)?.stage).toBe('replied')); await h.effects.idle()
  expect(run).toHaveBeenCalledOnce(); expect(steer).toHaveBeenCalledOnce()
})

it('enforces ownership, refuses already claimed messages, and does not redirect expired targets', async () => {
  const { h, id, target, message, finish } = await busyMaster()
  expect(() => h.orchestrator.queuedMessages(id, 'someone-else')).toThrow()
  expect(() => h.orchestrator.withdrawMessage(id, message.id, 'someone-else')).toThrow()
  const path = `task-groups/${id}/messages/${message.id}/steer`
  expect((await h.request('POST', path, { target_id: 'expired-target' }, { 'idempotency-key': 'expired' })).body).toMatchObject({ state: 'queued', steering: { state: 'rejected' } })
  expect((await h.request('POST', path, { target_id: target.id, text: '替换原文' }, { 'idempotency-key': 'bad' })).status).toBe(400)
  finish(); await vi.waitFor(() => expect(h.store.cluster.events.recent(id).some(e => e.type === 'conversation.replied')).toBe(true))
  expect((await h.request('POST', path, { target_id: target.id }, { 'idempotency-key': 'too-late' })).status).toBe(409)
  expect((await h.request('POST', `task-groups/${id}/messages/${message.id}/withdraw`, {})).status).toBe(409)
})

it('delivers guidance to the original worker and supplies the queued attachment in its own batch', { timeout: 15000 }, async () => {
  let finish!: () => void
  const run = vi.fn<Reasoner['run']>(async (_r, input, _s, signal) => {
    if (JSON.parse(input).purpose === 'master_communication') return { thread_id: 'communication', turn_id: 'reply', output: { control: 'deliver', reply: '已完成', questions: [] } }
    await new Promise<void>(resolve => { finish = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    return { thread_id: 'master', turn_id: 'reply', output: { reply: '完成', forward: null } }
  })
  const h = steeringHost('steer', undefined, { run }); hosts.push(h)
  const d = h.start(), id = d.task.id
  await vi.waitFor(() => expect(taskSteering(h.store).view(id, 'local-owner').targets.some(t => t.available)).toBe(true), { timeout: 5000 })
  const target = taskSteering(h.store).view(id, 'local-owner').targets.find(t => t.available)!
  h.orchestrator.message(id, { text: '本任务的总控长回复' }, identity())
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'), { timeout: 5000 })
  const csv = await h.store.cluster.attachments.save({ name: 'values.csv', data: Buffer.from('score\n407').toString('base64') }, 'local-owner')
  const message = h.orchestrator.message(id, { text: '对照附件补充对比表', attachment_ids: [csv.id] }, identity())
  const grant = h.store.cluster.grants.get(d.task.grant_id!)
  const result = await h.request('POST', `task-groups/${id}/messages/${message.id}/steer`, { target_id: target.id }, { 'idempotency-key': 'native' })
  expect(result).toMatchObject({ status: 200, body: { state: 'steered', steering: { state: 'delivered', attachment_ids: [csv.id] } } })
  await h.effects.idle('launch')
  const protocol = readFileSync(join(h.directory, 'protocol.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const turns = protocol.filter(row => row.method === 'turn/start')
  expect(turns).toHaveLength(2)
  expect(turns[0].params.input[0].text).not.toContain('score\\n407')
  expect(turns[1].params.input[0].text).toContain('score\\n407')
  const steers = protocol.filter(row => row.method === 'turn/steer')
  expect(steers).toHaveLength(1); expect(steers[0].params).toMatchObject({ threadId: 'native-thread', expectedTurnId: 'native-turn' })
  expect(steers[0].params.input[0].text).toContain(message.text)
  expect(steers[0].params.input[0].text).not.toContain('score\\n407')
  expect(steers[0].pid).toBe(turns[0].pid)
  expect(result.body.steering.delivered_attachments ?? []).toEqual([])
  expect(h.store.memory.entries.find!(id, 'conversation-user:' + message.id + ':0')).toMatchObject({
    content: message.text, thread_id: target.thread_id, native_history: { runtime: target.runtime, source: 'steering' },
  })
  expect(h.engine.taskGroup(id, 'local-owner').work_items).toMatchObject([{ attempts: 1, outcome: 'completed' }])
  const { revoked_at, ...closedGrant } = h.store.cluster.grants.get(grant!.id)!
  expect(closedGrant).toEqual(grant)
  expect(revoked_at).toBeUndefined()
  finish(); await h.effects.idle()
  expect(h.store.cluster.grants.get(grant!.id)!.revoked_at).toEqual(expect.any(String))
  expect(run.mock.calls.filter(row => JSON.parse(row[1]).purpose === 'task_message').map(row => JSON.parse(row[1]).message)).toEqual(['本任务的总控长回复'])
})
