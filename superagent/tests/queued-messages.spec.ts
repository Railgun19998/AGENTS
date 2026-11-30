import { afterEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { taskSteering } from '../src/cluster/steering.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { steeringHost, identity } from './fixtures/steering.ts'

const hosts: ReturnType<typeof steeringHost>[] = []
afterEach(async () => { for (const h of hosts.splice(0)) await h.close() })
async function busyMaster(state: 'delivered' | 'unknown' | 'rejected' = 'delivered') {
  let finish!: () => void
  const steer = vi.fn(async () => ({ state, code: state, message: '受控回执' }))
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
  expect(steer).toHaveBeenCalledOnce(); expect(steer).toHaveBeenCalledWith(message.text)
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

it('does not requeue unknown delivery or replay a durable interrupted promotion after recovery', async () => {
  const { h, id, target, message, steer, run, finish } = await busyMaster('unknown')
  expect((await h.request('POST', `task-groups/${id}/messages/${message.id}/steer`, { target_id: target.id }, { 'idempotency-key': 'lost' })).body).toMatchObject({ state: 'steered', steering: { state: 'unknown' } })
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

it('promotes to an explicitly selected native worker, preserving one task, attempt, process and turn/start', async () => {
  let finish!: () => void
  const run = vi.fn<Reasoner['run']>(async (_r, input, _s, signal) => {
    if (JSON.parse(input).purpose === 'master_communication') return { thread_id: 'communication', turn_id: 'reply', output: { reply: '已完成', questions: [] } }
    await new Promise<void>(resolve => { finish = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    return { thread_id: 'master', turn_id: 'reply', output: { title: '占用总控', reply: '完成' } }
  })
  const h = steeringHost('steer', undefined, { run }); hosts.push(h)
  await h.request('POST', 'task-groups', { goal: '占用总控' }, { 'idempotency-key': 'busy' })
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const d = h.start(), id = d.task.id
  await vi.waitFor(() => expect(taskSteering(h.store).view(id, 'local-owner').targets.some(t => t.available)).toBe(true))
  const target = taskSteering(h.store).view(id, 'local-owner').targets.find(t => t.available)!
  const csv = await h.store.cluster.attachments.save({ name: 'values.csv', data: Buffer.from('score\n407').toString('base64') }, 'local-owner')
  const message = h.orchestrator.message(id, { text: '对照附件补充对比表', attachment_ids: [csv.id] }, identity())
  const grant = h.store.cluster.grants.get(d.task.grant_id!)
  const result = await h.request('POST', `task-groups/${id}/messages/${message.id}/steer`, { target_id: target.id }, { 'idempotency-key': 'native' })
  expect(result).toMatchObject({ status: 200, body: { state: 'steered', steering: { state: 'delivered', attachment_ids: [csv.id] } } })
  await h.effects.idle('launch')
  const protocol = readFileSync(join(h.directory, 'protocol.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(protocol.filter(row => row.method === 'turn/start')).toHaveLength(1)
  const steers = protocol.filter(row => row.method === 'turn/steer')
  expect(steers).toHaveLength(1); expect(steers[0].params).toMatchObject({ threadId: 'native-thread', expectedTurnId: 'native-turn' })
  expect(steers[0].params.input[0].text).toContain(message.text)
  expect(steers[0].params.input[0].text).toContain('score\\n407')
  expect(new Set(protocol.map(row => row.pid)).size).toBe(1)
  expect(h.engine.taskGroup(id, 'local-owner').work_items).toMatchObject([{ attempts: 1, outcome: 'completed' }])
  expect(h.store.cluster.grants.get(grant!.id)).toEqual(grant)
  finish(); await h.effects.idle()
  expect(run.mock.calls.filter(row => JSON.parse(row[1]).purpose === 'task_message')).toHaveLength(0)
})
