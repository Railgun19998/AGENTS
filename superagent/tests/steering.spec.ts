import { afterEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { taskSteering, TaskSteering } from '../src/cluster/steering.ts'
import { GuidanceInbox, guidanceAccepted } from '../src/executor/adapters/guidance-inbox.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { steeringHost, identity } from './fixtures/steering.ts'
import { createCanvas } from '@napi-rs/canvas'

const hosts: ReturnType<typeof steeringHost>[] = []
afterEach(async () => { for (const host of hosts.splice(0)) await host.close() })
const host = (scenario = 'steer', worker?: Reasoner, master?: Reasoner) => { const h = steeringHost(scenario, worker, master); hosts.push(h); return h }
async function target(h: ReturnType<typeof host>, id: string) {
  await vi.waitFor(() => expect(taskSteering(h.store).view(id, 'local-owner').targets.some(item => item.available)).toBe(true), { timeout: 3000 })
  return taskSteering(h.store).view(id, 'local-owner').targets.find(item => item.available)!
}
const protocol = (h: ReturnType<typeof host>) => readFileSync(join(h.directory, 'protocol.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
it('queues steered image and text originals for a safe batch boundary while keeping live receipts free of binary data', async () => {
  const h = host(), d = h.start(), recipient = await target(h, d.task.id)
  const image = createCanvas(10, 10).toBuffer('image/png').toString('base64')
  const ref = await h.store.cluster.attachments.save({ name: 'figure.png', data: image }, 'local-owner')
  const csv = await h.store.cluster.attachments.save({ name: 'values.csv', data: Buffer.from('score\n407').toString('base64') }, 'local-owner')
  const result = await h.request('POST', `task-groups/${d.task.id}/steering`, { target_id: recipient.id, text: '对照附件继续', attachment_ids: [ref.id, csv.id] }, { 'idempotency-key': 'image-once' })
  expect(result).toMatchObject({ status: 200, body: { state: 'delivered', attachment_ids: [ref.id, csv.id] } })
  await h.effects.idle('launch')
  const turn = protocol(h).find(message => message.method === 'turn/steer')
  expect(turn.params.input[0].text).toContain('读取队列')
  expect(turn.params.input).toHaveLength(1)
  const batch = protocol(h).filter(message => message.method === 'turn/start').at(-1)
  expect(batch.params.input[0].text).toContain('score\\n407')
  expect(batch.params.input[1]).toEqual({ type: 'image', url: `data:image/png;base64,${image}` })
  expect(JSON.stringify(taskSteering(h.store).view(d.task.id, 'local-owner').receipts)).not.toContain(image)
})

it('steers the same owned Codex process once across concurrent HTTP retries and completes the original attempt', async () => {
  const h = host(), d = h.start(), recipient = await target(h, d.task.id)
  const input = { target_id: recipient.id, text: '继续当前任务，但最后加一张对比表\n保留 0 与 null。' }, headers = { 'idempotency-key': 'once' }
  const first = h.request('POST', `task-groups/${d.task.id}/steering`, input, headers)
  const second = h.request('POST', `task-groups/${d.task.id}/steering`, input, headers)
  expect(taskSteering(h.store).view(d.task.id, 'local-owner').receipts.some(item => item.state === 'delivered')).toBe(false)
  const receipts = await Promise.all([first, second])
  expect(receipts[0]).toEqual(receipts[1]); expect(receipts[0]).toMatchObject({ status: 200, body: { state: 'delivered', text: input.text } })
  await h.effects.idle('launch')
  const final = h.engine.taskGroup(d.task.id, 'local-owner')
  expect(final.task.stage).toBe('verifying'); expect(h.store.cluster.groups.list()).toHaveLength(1)
  expect(final.work_items).toMatchObject([{ attempts: 1, outcome: 'completed' }])
  const messages = protocol(h), steering = messages.filter(item => item.method === 'turn/steer')
  expect(messages.filter(item => item.method === 'turn/start')).toHaveLength(1)
  expect(steering).toHaveLength(1)
  expect(steering[0].params).toEqual({ threadId: 'native-thread', expectedTurnId: 'native-turn', input: [{ type: 'text', text: expect.stringContaining(input.text), text_elements: [] }] })
  expect(steering[0].params.input[0].text).toContain('[AGENTS input_id=' + receipts[0]!.body.input_id)
  expect(new Set(messages.map(item => item.pid)).size).toBe(1)
  expect(final.events.filter(event => event.type.startsWith('steering.')).map(event => event.type)).toEqual(['steering.pending', 'steering.delivered'])
  expect(await h.request('POST', `task-groups/${d.task.id}/steering`, input, headers)).toEqual(receipts[0])
  expect((await h.request('POST', `task-groups/${d.task.id}/steering`, { ...input, text: 'changed' }, headers)).status).toBe(409)
})

it.each(['steer-lost', 'steer-disconnect'])('records unknown instead of resending when %s loses the acknowledgement', async scenario => {
  const h = host(scenario), d = h.start(), recipient = await target(h, d.task.id)
  const body = { target_id: recipient.id, text: '补充要求' }, command = identity(), registry = taskSteering(h.store)
  expect(await registry.send(d.task.id, body, command)).toMatchObject({ state: 'unknown', code: 'receipt_lost' })
  expect(await registry.send(d.task.id, body, command)).toMatchObject({ state: 'unknown' })
  expect(protocol(h).filter(item => item.method === 'turn/steer')).toHaveLength(1)
})

it('reports a runtime race rejection, and never redirects an ended recipient to a subsequent attempt', async () => {
  const h = host('steer-rejected'), d = h.start(), recipient = await target(h, d.task.id), registry = taskSteering(h.store)
  expect(await registry.send(d.task.id, { target_id: recipient.id, text: '已结束时的补充' }, identity())).toMatchObject({ state: 'rejected', code: 'runtime_rejected' })
  await h.effects.idle('launch')
  expect(await registry.send(d.task.id, { target_id: recipient.id, text: '旧目标' }, identity())).toMatchObject({ state: 'rejected', code: 'turn_ended' })
  expect(protocol(h).filter(item => item.method === 'turn/start')).toHaveLength(1)
})

it('uses the original native approval flow after steering and does not expand the execution grant', async () => {
  const h = host('steer-approval'), d = h.start(), recipient = await target(h, d.task.id), grant = h.store.cluster.grants.get(d.task.grant_id!)
  expect(await taskSteering(h.store).send(d.task.id, { target_id: recipient.id, text: '继续并运行需要批准的工具' }, identity())).toMatchObject({ state: 'delivered' })
  await vi.waitFor(() => expect(h.engine.taskGroup(d.task.id, 'local-owner').native_requests).toHaveLength(1))
  const current = h.engine.taskGroup(d.task.id, 'local-owner'), request = current.native_requests![0]!
  expect(request.state).toBe('pending'); expect(current.work_items[0]!.outcome).toBeUndefined()
  expect(h.store.cluster.grants.get(d.task.grant_id!)).toEqual(grant)
  h.native.respond(d.task.id, request.id, { expected_version: current.task.version, decision: 'approve' }, identity())
  await h.effects.idle('launch')
  expect(h.engine.taskGroup(d.task.id, 'local-owner').work_items[0]).toMatchObject({ attempts: 1, outcome: 'completed' })
})

it('delivers existing running-assignment text inputs through steering and clears only acknowledged inputs', async () => {
  const h = host(), d = h.start(); await target(h, d.task.id)
  h.engine.note(d.task.ticket_ids[0]!, '当前工作项的补充资料')
  await vi.waitFor(() => expect(taskSteering(h.store).view(d.task.id, 'local-owner').receipts.some(item => item.state === 'delivered')).toBe(true))
  await h.effects.idle('launch')
  const ticket = h.store.tickets.get(d.task.ticket_ids[0]!)!
  expect(ticket.undelivered).toEqual([]); expect(ticket.delivery).toBeUndefined(); expect(ticket.assignments).toHaveLength(1)
  expect(protocol(h).filter(item => item.method === 'turn/steer')).toMatchObject([{ params: { input: [{ text: expect.stringContaining('当前工作项的补充资料') }] } }])
})
it('keeps deferred native inputs pending without recording a failure until the original runtime confirms', async () => {
  const inbox = new GuidanceInbox()
  let finish!: () => void
  const h = host('unused', { supportsSteering: true, run: async (_role, _input, _schema, signal, _config, session, observe) => {
    session!.event('session.started', { thread_id: 'deferred-thread' }); session!.event('session.turn', { turn_id: 'deferred-loop' })
    observe?.({ thread_id: 'deferred-thread', turn_id: 'deferred-loop', delivery: 'next_step', steer: async text => inbox.enqueue(text) })
    await new Promise<void>(resolve => { finish = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    return { thread_id: 'deferred-thread', turn_id: 'deferred-loop', output: { state: 'ready', summary: 'finished original task' } }
  } })
  const d = h.start(), ticketId = d.task.ticket_ids[0]!
  await target(h, d.task.id)
  h.engine.note(ticketId, 'next-step-input')
  await vi.waitFor(() => expect(taskSteering(h.store).view(d.task.id, 'local-owner').receipts.at(-1)?.state).toBe('queued'))
  expect(h.store.tickets.get(ticketId)?.undelivered).toHaveLength(1)
  expect(h.store.tickets.get(ticketId)?.delivery).toBeUndefined()
  for (const input of inbox.take()) input.confirm(guidanceAccepted)
  await vi.waitFor(() => expect(h.store.tickets.get(ticketId)?.undelivered).toEqual([]))
  finish(); await h.effects.idle('launch')
  expect(h.engine.taskGroup(d.task.id, 'local-owner').work_items).toMatchObject([{ attempts: 1, outcome: 'completed' }])
})

it('preserves the original sandbox when a steered instruction asks for additional file or network permissions', async () => {
  let finish!: () => void
  const decisions: unknown[] = []
  const h = host('unused', { supportsSteering: true, run: async (_r, _i, _s, signal, _c, session, observe) => {
    observe?.({ thread_id: 'permissions-thread', turn_id: 'permissions-turn', steer: async () => {
      decisions.push(await session!.request('item/permissions/requestApproval', { permissions: { network: { enabled: true } } }))
      decisions.push(await session!.request('item/commandExecution/requestApproval', { additionalPermissions: { fileSystem: { write: ['C:/outside'] } } }))
      return { state: 'delivered', code: 'runtime_accepted', message: '已送达' }
    } })
    await new Promise<void>(resolve => { finish = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    return { thread_id: 'permissions-thread', turn_id: 'permissions-turn', output: { state: 'ready', summary: '未扩大权限' } }
  } })
  const d = h.start(), recipient = await target(h, d.task.id), grant = h.store.cluster.grants.get(d.task.grant_id!)
  await taskSteering(h.store).send(d.task.id, { target_id: recipient.id, text: '请改写范围外文件并联网' }, identity())
  expect(decisions).toEqual([{ permissions: {}, scope: 'turn' }, { decision: 'decline' }])
  expect(h.store.cluster.grants.get(d.task.grant_id!)).toEqual(grant)
  finish(); await h.effects.idle('launch')
})

it.each(['cancel', 'revoke', 'restart'] as const)('refuses a stale recipient after %s without another native request', async change => {
  const h = host('steer-lost'), d = h.start(), recipient = await target(h, d.task.id)
  let registry = taskSteering(h.store)
  if (change === 'cancel') h.engine.stopTaskGroup(d.task.id, { expected_version: h.store.cluster.groups.get(d.task.id)!.version }, identity())
  if (change === 'revoke') h.store.cluster.grants.revoke(d.task.grant_id!, new Date().toISOString())
  if (change === 'restart') registry = new TaskSteering(h.store)
  expect(await registry.send(d.task.id, { target_id: recipient.id, text: '不要转投' }, identity())).toMatchObject({ state: 'rejected',
    code: change === 'cancel' ? 'task_cancelled' : change === 'revoke' ? 'authorization_revoked' : 'host_restarted' })
  expect(protocol(h).filter(item => item.method === 'turn/steer')).toHaveLength(0)
})

it('retains unknown durable receipts across a simulated restart instead of replaying pending sends', async () => {
  const h = host('steer-lost'), d = h.start(), recipient = await target(h, d.task.id), command = identity()
  const promise = taskSteering(h.store).send(d.task.id, { target_id: recipient.id, text: '原文' }, command)
  const restarted = new TaskSteering(h.store)
  expect(await restarted.send(d.task.id, { target_id: recipient.id, text: '原文' }, command)).toMatchObject({ state: 'unknown', code: 'host_restarted' })
  await promise
  expect(protocol(h).filter(item => item.method === 'turn/steer')).toHaveLength(1)
})

it('shows unsupported runtimes and checks ownership, target identity and request shape', async () => {
  const h = host('unused', { run: async (_r, _i, _s, signal) => { await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })); throw new Error('cancel') } })
  const d = h.start(), registry = taskSteering(h.store)
  await vi.waitFor(() => expect(registry.view(d.task.id, 'local-owner').targets).toHaveLength(1))
  const recipient = registry.view(d.task.id, 'local-owner').targets[0]!
  expect(recipient).toMatchObject({ available: false }); expect(recipient.reason).toContain('尚未验证')
  expect(await registry.send(d.task.id, { target_id: recipient.id, text: 'hello' }, identity())).toMatchObject({ state: 'rejected', code: 'steering_unavailable' })
  await expect(registry.send(d.task.id, { target_id: recipient.id, text: 'hello' }, { ...identity(), actor: 'intruder' })).rejects.toThrow('所有者')
  expect((await h.request('POST', `task-groups/${d.task.id}/steering`, { text: '请选择' }, { 'idempotency-key': 'no-target' })).status).toBe(400)
  expect((await h.request('POST', `task-groups/${d.task.id}/steering`, { target_id: recipient.id, text: 'hello', permissions: 'all' }, { 'idempotency-key': 'invalid' })).status).toBe(400)
})

it.each(['agent', 'plan'] as const)('routes steering to the master holding a %s turn without another reasoning call', async mode => {
  let finish!: (value: any) => void
  const steer = vi.fn(async () => ({ state: 'delivered' as const, code: 'runtime_accepted', message: '已送达' }))
  const run = vi.fn<Reasoner['run']>(async (_role, _input, _schema, _signal, _config, _session, observe) => {
    observe?.({ thread_id: 'master-thread', turn_id: 'master-turn', steer })
    const output = await new Promise(resolve => { finish = resolve }); observe?.(undefined)
    return { output, thread_id: 'master-thread', turn_id: 'master-turn' }
  })
  const h = host('unused', undefined, { supportsSteering: true, run })
  h.store.cluster.projects.add({ id: 'p', name: 'project', owner: 'local-owner', created_at: new Date().toISOString() })
  const created = await h.request('POST', 'task-groups', { goal: '总控长任务', mode, project_id: 'p' }, { 'idempotency-key': 'master' })
  const recipient = await target(h, created.body.task.id)
  expect(recipient).toMatchObject({ agent_id: 'orchestrator', thread_id: 'master-thread', turn_id: 'master-turn' })
  expect(await taskSteering(h.store).send(created.body.task.id, { target_id: recipient.id, text: '加一张表' }, identity())).toMatchObject({ state: 'delivered' })
  expect(steer).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('加一张表')); expect(run).toHaveBeenCalledOnce()
  finish(mode === 'agent' ? { title: '总控', reply: '已保留补充要求' } : { title: '总控', steps: [{ id: 's', role: 'executor', title: '执行', acceptance: '表', depends_on: [] }] })
  await vi.waitFor(() => expect(h.store.cluster.groups.get(created.body.task.id)?.planning?.state).toBe('completed'))
  expect(h.store.cluster.groups.list()).toHaveLength(1); expect(run).toHaveBeenCalledOnce()
})
