/** Real Store/inboxes/approval domains with an isolated QQ wire; no real account or model. */
import { afterEach, expect, it, vi } from 'vitest'
import { dirname, join } from 'node:path'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { QQBridge } from '../src/cluster/qq-bridge.ts'
import { QQApiError, QQBot } from '../src/cluster/qq-bot.ts'
import { QQDeliveryQueue, qqDeliveries, qqParts } from '../src/cluster/qq-delivery.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { Store } from '../src/app/store.ts'
import { Engine } from '../src/core/engine.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { TaskAttachments } from '../src/cluster/attachments.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { steeringHost, identity } from './fixtures/steering.ts'
import type { QQBinding, QQConfig, QQEvent, QQTarget } from '../src/cluster/qq-model.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { RUNTIME_PROFILES } from '../src/cluster/model.ts'
import { outputParser } from '../src/executor/adapters/visible-output.ts'
import { assistantMessages, getOutputInput } from '../src/cluster/assistant-messages.ts'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks() })
const event = (text: string, id: string = crypto.randomUUID(), user = 'owner-openid', ext?: string[]): QQEvent => ({ id, type: 'C2C_MESSAGE_CREATE', data: { id, author: { user_openid: user }, content: text, message_scene: { ext } } })
const reply: Reasoner = { run: async (_role, input) => ({ thread_id: 'thread', turn_id: crypto.randomUUID(), output: JSON.parse(input).purpose === 'task_message'
  ? { reply: '完整答复', forward: null } : { title: '测试聊天', reply: '完整答复' } }) }
function host(reasoner = reply) {
  const h = clusterHost(reasoner), effects = new Effects(h.store, new HealthBoard())
  const secretFile = join(dirname(h.store.path), '.env.local')
  const bridge = new QQBridge(h.store, h.engine, h.orchestrator, effects, secretFile)
  const send = vi.fn(async (..._args: unknown[]) => ({ id: crypto.randomUUID(), ref_idx: crypto.randomUUID() }))
  h.store.set<QQConfig>('qq-config', { enabled: true, app_id: '12345', version: 0, sandbox: true })
  bridge.start({ send }); effects.start()
  cleanup.push(async () => { bridge.close(); await effects.drain(); h.close() })
  const bind = (user = 'owner-openid') => { const code = bridge.bindingCode(); bridge.receive(event('绑定 ' + code.code, undefined, user)); return bridge.binding()! }
  const chat = (name: string, project = 'fixture-project') => h.orchestrator.conversations.start({ text: name, project_id: project }, identity()).conversation
  const choose = (id: string) => {
    bridge.receive(event('切换聊天'))
    const menu = h.store.get<{ targets: QQTarget[] }>('qq-menu')!
    const index = menu.targets.findIndex(target => target.id === id)
    for (let p = 0; p < Math.floor(index / 5); p++) bridge.receive(event('下一页'))
    bridge.receive(event('选择 ' + (index + 1)))
  }
  return { ...h, effects, bridge, send, bind, chat, choose, secretFile }
}
async function qqIdle(h: { effects: Effects }) {
  await h.effects.idle('qq_interaction'); await h.effects.idle('qq_send')
}
it('reconciles only unfinished inbound messages for the active binding and pending approval cards', async () => {
  const h = host(), bound = h.bind()
  await qqIdle(h)
  const base = { app_id: bound.app_id, user: bound.user, generation: bound.generation, target: { kind: 'chat', id: 'example' },
    message_id: 'example', external_id: 'external', at: new Date().toISOString() }
  for (const [id, extra] of [['done', { handled: true }], ['other', { generation: 'old' }], ['waiting', {}], ['pending', { handled: false }]] as const) {
    h.store.set('master-chat-message:example:' + id, { id, conversation_id: 'example', state: 'replied', reply: 'test', created_at: base.at })
    h.store.set('qq-inbound:' + id, { ...base, id, message_id: id, ...extra })
  }
  h.store.set('qq-delivery:old-card', { id: 'old-card', state: 'pending', approval_id: 'expired', parts: [{ state: 'pending' }] })
  const keys = vi.spyOn(h.store, 'keys'), list = vi.spyOn(h.bridge.delivery, 'list')
  const conversations = vi.spyOn(h.orchestrator.conversations, 'list'), groups = vi.spyOn(h.store.cluster.groups, 'list')
  h.bridge.reconcile()
  expect(list).not.toHaveBeenCalled()
  expect(conversations).not.toHaveBeenCalled()
  expect(groups).not.toHaveBeenCalled()
  expect(keys.mock.calls.flat().map(value => typeof value === 'string' ? value : (value as { prefix: string }).prefix))
    .not.toContainEqual(expect.stringMatching(/^qq-(inbound|delivery|approval):/))
  expect(h.store.get('qq-inbound:other')).not.toHaveProperty('handled')
  expect(h.store.get('qq-delivery:old-card')).toMatchObject({ state: 'cancelled' })
  expect(h.store.get('qq-delivery:reply:done')).toBeUndefined()
  expect(h.store.get('qq-delivery:reply:other')).toBeUndefined()
  for (const id of ['waiting', 'pending']) {
    expect(h.store.get('qq-inbound:' + id)).toMatchObject({ handled: true })
    expect(h.store.get('qq-delivery:reply:' + id)).toMatchObject({ text: 'test' })
  }
  await qqIdle(h)
})
it('refreshes current approval controls and approves once through C2C command messages without any interaction callback', async () => {
  const h = combinedHost(); await qqIdle(h)
  let detail = h.engine.createTaskGroup({ title: '指令按钮', goal: '通过消息通道审批', project_id: 'fixture-project' }, identity())
  detail = h.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version,
    steps: [{ id: 'read', role: 'executor', agent_id: 'executor', title: '核对', acceptance: '完整核对', depends_on: [] }],
    execution: { runtime: 'agent_profiles', working_directory: 'C:\\Projects\\qq-combined', tools: ['native'], external_data: '当前项目', network_access: false, max_workers: 1 },
  }, identity())
  const payloads: any[] = [], wire = new QQBot('12345', 'fixture-secret', true, () => {}, () => {}, async (url, init) => {
    if (String(url).includes('getAppAccessToken')) return new Response(JSON.stringify({ access_token: 'fixture-token', expires_in: 7200 }))
    payloads.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ id: crypto.randomUUID() }))
  })
  cleanup.push(() => wire.stop()); h.bridge.start({ send: wire.send.bind(wire) })
  h.bridge.reconcile(); await qqIdle(h)
  const code = h.bridge.delivery.list().find(row => row.approval_id)!.approval_id!, approve = vi.spyOn(h.engine, 'approveTaskStage')
  const view = event(`查看审批 ${code} 1`); h.bridge.receive(view); h.bridge.receive(view); await qqIdle(h)
  expect(h.bridge.delivery.list().filter(row => row.id.includes(':view:'))).toHaveLength(1)
  const button = payloads.at(-1).keyboard.content.rows.flatMap((row: any) => row.buttons).find((button: any) => button.render_data.label === '允许本次')
  expect(button.action).toMatchObject({ type: 2, enter: true, data: '允许 ' + code, permission: { type: 2 } })
  h.bridge.receive(event(button.action.data, 'stranger-command', 'not-the-bound-owner')); await qqIdle(h)
  expect(approve).not.toHaveBeenCalled()
  const command = event(button.action.data, 'command-message'); h.bridge.receive(command); h.bridge.receive(command); await qqIdle(h)
  expect(approve).toHaveBeenCalledOnce()
  expect(h.engine.taskGroup(detail.task.id, 'local-owner').approvals.map(row => row.stage)).toEqual(['plan', 'execution'])
  expect(h.store.keys('qq-interaction:')).toHaveLength(0)
  expect(payloads.at(-1).msg_id).toBe('command-message')
  expect(payloads.at(-1).event_id).toBeUndefined()
  expect(h.store.get('qq-approval:' + code)).toMatchObject({ state: 'done', result: { decision: 'approve' } })
})
it('durably accepts a click and confirms it before processing approval; failed receipts and repeated clicks preserve the decision', async () => {
  const h = host(); h.bind(); await qqIdle(h)
  let detail = h.engine.createTaskGroup({ title: '确认次序', goal: '测试确认', project_id: 'fixture-project' }, identity())
  detail = h.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version,
    steps: [{ id: 'read', role: 'analyst', title: '核对', acceptance: '完整核对', depends_on: [] }] }, identity())
  h.bridge.reconcile(); await qqIdle(h)
  const code = h.bridge.delivery.list().find(row => row.approval_id)!.approval_id!, approve = vi.spyOn(h.engine, 'approveTaskStage')
  let finish!: () => void
  const acknowledge = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
  h.bridge.start({ send: h.send, acknowledge })
  const click: QQEvent = { id: 'INTERACTION_CREATE:ordered-ack', type: 'INTERACTION_CREATE', data: {
    id: 'ordered-ack', user_openid: 'owner-openid', data: { resolved: { button_data: '允许 ' + code } }, private_extra: 'DO_NOT_PERSIST',
  } }
  h.bridge.receive(click); h.bridge.receive(click)
  expect(acknowledge).toHaveBeenCalledOnce()
  expect(approve).not.toHaveBeenCalled()
  expect(h.store.keys('qq-interaction:')).toHaveLength(1)
  expect(JSON.stringify(h.store.get(h.store.keys('qq-interaction:')[0]!))).not.toContain('DO_NOT_PERSIST')
  h.send.mockRejectedValueOnce(new QQApiError(0, 0, true))
  finish(); await qqIdle(h)
  expect(approve).toHaveBeenCalledOnce()
  expect(h.store.get('qq-approval:' + code)).toMatchObject({ state: 'done', result: { decision: 'approve' } })
  expect(h.bridge.delivery.list().find(row => row.text.includes('已允许本次'))!.state).toBe('unknown')
  h.bridge.receive(event('审批状态 ' + code)); await qqIdle(h)
  expect(h.bridge.delivery.list().some(row => row.state === 'sent' && row.text.includes('已允许本次') && row.text.includes('无需重复操作'))).toBe(true)
  h.bridge.start({ send: h.send, acknowledge: vi.fn(async () => { throw new QQApiError(0, 0, false, '请求：网络连接异常（ECONNRESET）；耗时 1 ms。') }) })
  h.bridge.receive({ ...click, id: 'INTERACTION_CREATE:again', data: { ...click.data, id: 'again' } }); await qqIdle(h)
  expect(approve).toHaveBeenCalledOnce()
  expect(h.bridge.status().records.some(row => row.kind === 'interaction_ack_error' && row.text.includes('ECONNRESET'))).toBe(true)
})
it('rolls back accepted clicks before any ACK and cancels queued approvals after rebinding', async () => {
  const h = host(); h.bind(); await qqIdle(h)
  const acknowledge = vi.fn(async () => {}); h.bridge.start({ send: h.send, acknowledge })
  const click: QQEvent = { id: 'INTERACTION_CREATE:rolled-back', type: 'INTERACTION_CREATE', data: { id: 'rolled-back', user_openid: 'owner-openid', data: { resolved: { button_data: '帮助' } } } }
  expect(() => h.store.atomic(() => { h.bridge.receive(click); throw new Error('rollback') })).toThrow('rollback')
  expect(acknowledge).not.toHaveBeenCalled(); expect(h.store.keys('qq-interaction:')).toHaveLength(0)
  h.bridge.receive(click); h.bridge.unbind(); await qqIdle(h)
  expect(h.store.get(h.store.keys('qq-interaction:')[0]!)).toMatchObject({ state: 'cancelled' })
})
it('records a safe rejection reason for filtered callback fields without exposing identity or the command', async () => {
  const h = host(); h.bind(); await qqIdle(h)
  const acknowledge = vi.fn(async () => {}); h.bridge.start({ send: h.send, acknowledge })
  h.bridge.receive({ id: 'INTERACTION_CREATE:shape-test', type: 'INTERACTION_CREATE', data: { id: 'shape-test',
    user_openid: 'owner-openid', scene: 'unsupported-scene', data: { resolved: { button_data: 'private-operation' } } } })
  const rejected = h.bridge.status().records.filter(row => row.kind === 'interaction_rejected')
  expect(rejected).toHaveLength(1)
  expect(rejected[0]!.text).toContain('场景字段未通过单聊检查')
  expect(rejected[0]!.text).not.toMatch(/owner-openid|private-operation/)
  expect(acknowledge).not.toHaveBeenCalled()
  expect(h.store.keys('qq-interaction:')).toHaveLength(0)
})
it('recovers durable clicks after restart without resending an ACK whose result is unknown', async () => {
  const h = host(), bound = h.bind(); await qqIdle(h)
  h.bridge.close(); await h.effects.drain()
  const row = { app_id: bound.app_id, user: bound.user, generation: bound.generation, state: 'pending', ack: 'sending',
    event: { id: 'INTERACTION_CREATE:recovered', type: 'INTERACTION_CREATE', data: { id: 'recovered', user_openid: bound.user,
      timestamp: new Date().toISOString(), data: { resolved: { button_data: '帮助' } } } } }
  h.store.set('qq-interaction:recovered', row)
  const effects = new Effects(h.store, new HealthBoard()), bridge = new QQBridge(h.store, h.engine, h.orchestrator, effects)
  effects.enqueue('qq_interaction', 'recovered', { id: 'recovered' })
  const acknowledge = vi.fn(async () => {}), send = vi.fn(async () => ({ id: crypto.randomUUID() }))
  bridge.start({ send, acknowledge }); effects.start()
  cleanup.push(async () => { bridge.close(); await effects.drain() })
  await qqIdle({ effects })
  expect(acknowledge).not.toHaveBeenCalled()
  expect(h.store.get('qq-interaction:recovered')).toMatchObject({ state: 'done', ack: 'unknown' })
  expect(bridge.delivery.list().some(row => row.state === 'sent' && row.text.includes('审批状态 <编号>'))).toBe(true)
})
it('reports rejected and legacy decisions accurately without performing approvals during status queries', async () => {
  const h = host(), bound = h.bind(); await qqIdle(h)
  h.store.set('qq-approval:0123456789abcdef', { id: '0123456789abcdef', generation: bound.generation, state: 'done',
    expires: 0, result: { decision: 'reject', at: new Date().toISOString() } })
  const approve = vi.spyOn(h.engine, 'approveTaskStage')
  expect(h.bridge.approvals.respond(bound, '允许 0123456789abcdef')).toContain('已拒绝')
  h.store.set('qq-approval:0123456789abcdef', { id: '0123456789abcdef', generation: bound.generation, state: 'done', expires: 0 })
  expect(h.bridge.approvals.respond(bound, '审批状态 0123456789abcdef')).toContain('历史记录未保存具体决定')
  expect(h.bridge.approvals.respond({ ...bound, generation: 'different' }, '审批状态 0123456789abcdef')).toContain('账号绑定已变化')
  expect(approve).not.toHaveBeenCalled()
})
async function settle(h: ReturnType<typeof host>, id: string) {
  await vi.waitFor(() => expect(h.orchestrator.conversations.page(id, 'local-owner').messages.at(-1)?.state).toBe('replied'))
  h.bridge.reconcile(); await qqIdle(h)
}

it('sends only a complete explicitly attributed QQ greeting while the web task keeps running and closes that QQ input', async () => {
  let finish!: () => void
  const h = host({ supportsSteering: true, run: async (role, input, schema, signal, config, session, observe) => {
    if (JSON.parse(input).goal === '网页长任务') {
      observe?.({ thread_id: 'web-native', turn_id: 'turn', delivery: 'native', steer: async text => {
        const id = /\[AGENTS input_id=([^;]+);/.exec(text)![1]!
        const emit = (revision: number, state: 'streaming' | 'completed', value: string) => {
          const parser = outputParser(config)!
          parser.push('<agents-message>' + JSON.stringify({ action: 'emit_user_message', id: 'greeting-' + id, reply_to_input_id: id, text: value, completes_input: true, revision, state }) + '</agents-message>'); parser.finish()
        }
        emit(0, 'streaming', '你'); emit(1, 'streaming', '你好'); emit(2, 'completed', '你好。')
        return { state: 'delivered', code: 'runtime_accepted', message: 'accepted' }
      } })
      await new Promise<void>(resolve => { finish = resolve })
    }
    return reply.run(role, input, schema, signal, config, session, observe)
  } })
  h.bind(); const a = h.chat('A'), b = h.chat('B'); await settle(h, a.id); await settle(h, b.id); h.choose(a.id)
  h.orchestrator.conversations.send(a.id, { text: '网页长任务' }, identity())
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const input = event('引导 now 说一句你好'); h.bridge.receive(input)
  await vi.waitFor(() => expect(assistantMessages(h.store, a.id).filter(message => message.kind === 'intermediate')).toHaveLength(1))
  h.bridge.reconcile(); await qqIdle(h)
  const inbound = h.store.keys('qq-inbound:').map(key => h.store.get<{ external_id: string; message_id: string; handled?: boolean; id: string }>(key)!).find(row => row.external_id === input.data.id)!
  expect(h.orchestrator.conversations.page(a.id, 'local-owner').messages.find(row => row.text === '网页长任务')!.state).toBe('running')
  expect(getOutputInput(h.store, a.id, inbound.message_id)!.state).toBe('answered')
  expect(inbound.handled).toBe(true)
  expect(h.bridge.delivery.list().filter(row => row.inbound_id === inbound.id).map(row => row.text)).toEqual(['你好。'])
  h.choose(b.id); finish()
  await vi.waitFor(() => expect(h.orchestrator.conversations.page(a.id, 'local-owner').messages.find(row => row.text === '网页长任务')!.state).toBe('replied'))
  h.bridge.reconcile(); await qqIdle(h)
  expect(h.bridge.delivery.list().filter(row => row.inbound_id === inbound.id).map(row => row.text)).toEqual(['你好。'])
  expect(h.bridge.binding()?.target?.id).toBe(b.id)
})

it('retains sent, unknown and pending QQ chunks independently and retries only the explicitly confirmed unknown chunk', async () => {
  const h = host(), binding = h.bind(); await qqIdle(h); h.send.mockClear()
  const firstId = crypto.randomUUID()
  h.send.mockResolvedValueOnce({ id: firstId, ref_idx: crypto.randomUUID() }).mockRejectedValueOnce(new QQApiError(0, 0, true))
  const row = h.bridge.delivery.enqueue({ id: 'chunked-visible', app_id: binding.app_id, user: binding.user, generation: binding.generation, text: '段'.repeat(4000) })
  await qqIdle(h)
  const uncertain = h.bridge.delivery.list().find(item => item.id === row.id)!
  expect(uncertain.parts.map(part => part.state)).toEqual(['sent', 'unknown', 'pending'])
  expect(uncertain.parts.map(part => part.id)).toEqual(['chunked-visible:part:0', 'chunked-visible:part:1', 'chunked-visible:part:2'])
  expect(h.send).toHaveBeenCalledTimes(2)
  expect(() => h.bridge.delivery.resend(row.id, false)).toThrow('明确确认')
  h.bridge.delivery.resend(row.id, true); await qqIdle(h)
  expect(h.send).toHaveBeenCalledTimes(4)
  expect(h.bridge.delivery.list().find(item => item.id === row.id)!.parts[0]!.message_id).toBe(firstId)
})
it('handles conversation aliases and creates a chat in an empty project without waking a model', async () => {
  const run = vi.fn(reply.run), h = host({ run }); h.bind()
  h.store.cluster.projects.add({ id: 'empty-project', owner: 'local-owner', name: '空项目', created_at: new Date().toISOString() })
  h.bridge.receive(event('切换对话'))
  expect(h.store.get('qq-menu')).toBeDefined()
  h.bridge.receive(event('列出项目'))
  const menu = h.store.get<{ projects: { id: string }[] }>('qq-menu')!
  const index = menu.projects.findIndex(project => project.id === 'empty-project') + 1
  expect(index).toBeGreaterThan(0)
  h.bridge.receive(event('进入项目 ' + index))
  expect(h.bridge.binding()?.project_id).toBe('empty-project')
  expect(h.bridge.binding()?.target).toBeUndefined()
  const create = event('新建对话 手机资料核查'); h.bridge.receive(create); h.bridge.receive(create)
  const target = h.bridge.binding()?.target!
  expect(target).toMatchObject({ project_id: 'empty-project', title: '手机资料核查', kind: 'chat' })
  expect(h.orchestrator.conversations.page(target.id, 'local-owner').messages).toEqual([])
  h.bridge.receive(event('帮助')); h.bridge.receive(event('当前状态'))
  expect(run).not.toHaveBeenCalled(); expect(h.store.keys('qq-inbound:')).toEqual([])
  expect(h.orchestrator.conversations.list('local-owner')).toHaveLength(1)
  h.bridge.receive(event('实际提问')); await settle(h, target.id)
  expect(run).toHaveBeenCalledOnce()
  expect(h.orchestrator.conversations.get(target.id, 'local-owner').title).toBe('手机资料核查')
})
it('uses the current project permission on each new QQ turn with network access enabled by default', async () => {
  const run = vi.fn(reply.run), h = host({ run })
  h.bind()
  const id = h.chat('项目权限').id
  await settle(h, id)
  h.choose(id)
  const modes = ['auto', 'full', 'ask'] as const
  for (const [expected_version, permission_mode] of modes.entries()) {
    const saved = await h.request('PUT', 'projects/fixture-project/permission', { expected_version, permission_mode },
      { 'idempotency-key': 'qq-permission-' + expected_version })
    expect(saved.status).toBe(200)
    h.bridge.receive(event('查收第 ' + (expected_version + 1) + ' 轮'))
    await settle(h, id)
  }
  const messages = h.orchestrator.conversations.page(id, 'local-owner').messages
  expect(messages.filter(message => message.qq).map(message => message.permission_mode)).toEqual(modes)
  expect(run.mock.calls.slice(1).map(call => JSON.parse(call[1]).network_access)).toEqual([true, true, true])
  expect(run.mock.calls.slice(1).map(call => call[5]?.file_permission_mode)).toEqual(modes)
})
it.each(['chat', 'task'] as const)('auto-steers plain QQ messages once to the busy %s master and respects queue ordering', async kind => {
  let finish!: () => void
  const steer = vi.fn(async (_text: string) => ({ state: 'delivered' as const, code: 'accepted', message: 'accepted' }))
  const run = vi.fn<Reasoner['run']>(async (role, input, schema, signal, config, session, observe) => {
    if (input.includes('等待插话') && !finish) {
      observe?.({ thread_id: 'busy-master', turn_id: 'held', delivery: 'native', steer })
      await new Promise<void>(resolve => { finish = resolve })
      observe?.(undefined)
    }
    return reply.run(role, input, schema, signal, config, session, observe)
  })
  const h = host({ supportsSteering: true, capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false }, run })
  h.bind()
  const id = kind === 'task' ? h.engine.createTaskGroup({ title: 'QQ 工作', goal: '比对数据', project_id: 'fixture-project' }, identity()).task.id : h.chat('QQ 对话').id
  if (kind === 'chat') await settle(h, id)
  else h.store.cluster.groups.save({ ...h.store.cluster.groups.get(id)!, mode: 'plan' })
  h.choose(id)
  expect(h.bridge.binding()?.target).toMatchObject({ kind, id })
  h.bridge.receive(event('等待插话'))
  try {
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    const follow = event('你在干什么？')
    h.bridge.receive(follow); h.bridge.receive(follow)
    await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce())
    expect(steer.mock.calls[0]![0]).toBe('你在干什么？')
    h.bridge.receive(event('排队 稍后再说'))
    h.bridge.receive(event('保持队列顺序'))
    h.bridge.receive(event('引导 立即调整'))
    await vi.waitFor(() => expect(steer.mock.calls.map(([text]) => text)).toEqual(['你在干什么？', '立即调整']))
    await vi.waitFor(() => {
      const queued = kind === 'task' ? h.orchestrator.queuedMessages(id, 'local-owner').items
        : h.orchestrator.conversations.page(id, 'local-owner').messages.filter(message => ['queued', 'steering'].includes(message.state))
      expect(queued.map(message => message.text)).toEqual(['稍后再说', '保持队列顺序'])
    })
  } finally { finish?.() }
  await vi.waitFor(() => expect(run.mock.calls.length).toBe(kind === 'task' ? 3 : 4))
  await qqIdle(h)
})

it('closes an unattributed QQ follow-up without borrowing its parent answer after switching targets', async () => {
  let finish!: () => void
  const steer = vi.fn(async () => ({ state: 'delivered' as const, code: 'accepted', message: 'accepted' }))
  const run = vi.fn<Reasoner['run']>(async (role, input, schema, signal, config, session, observe) => {
    if (JSON.parse(input).goal === '长工具任务') {
      observe?.({ thread_id: 'original', turn_id: 'original', steer })
      await new Promise<void>(resolve => { finish = resolve })
    }
    return reply.run(role, input, schema, signal, config, session, observe)
  })
  const h = host({ supportsSteering: true, run }); h.bind()
  const a = h.chat('A'), b = h.chat('B'); await settle(h, a.id); await settle(h, b.id); h.choose(a.id)
  h.bridge.receive(event('长工具任务')); await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const followup = event('引导 修改后续步骤'); h.bridge.receive(followup); h.bridge.receive(followup)
  await vi.waitFor(() => expect(steer).toHaveBeenCalledOnce())
  h.choose(b.id); finish()
  await vi.waitFor(() => expect(h.orchestrator.conversations.page(a.id, 'local-owner').messages[1]?.state).toBe('replied'))
  h.bridge.reconcile(); await qqIdle(h)
  const incoming = h.store.keys('qq-inbound:').map(key => h.store.get<{ external_id: string; id: string }>(key)!).find(row => row.external_id === followup.data.id)!
  expect(h.bridge.delivery.list().find(row => row.inbound_id === incoming.id)).toMatchObject({ target: { id: a.id }, text: expect.stringContaining('没有生成与本次输入关联') })
  expect(h.bridge.delivery.list().filter(row => row.inbound_id === incoming.id).some(row => row.text === '完整答复')).toBe(false)
  expect(h.bridge.binding()?.target?.id).toBe(b.id)
  expect(run.mock.calls.filter(call => JSON.parse(call[1]).goal === '修改后续步骤')).toEqual([])
})

it('requires a one-use expiring code; unauthorized users see no projects or approvals', async () => {
  const h = host(); h.chat('私有名称'); const code = h.bridge.bindingCode()
  h.bridge.receive(event('切换聊天', undefined, 'stranger')); await h.effects.idle()
  expect(h.send.mock.calls.flat().join('')).not.toContain('私有名称')
  h.bridge.receive(event('绑定 wrong', undefined, 'stranger')); expect(h.bridge.binding()).toBeUndefined()
  h.bridge.receive(event('绑定 ' + code.code)); expect(h.bridge.binding()?.user).toBe('owner-openid')
  h.bridge.receive(event('绑定 ' + code.code, undefined, 'stranger')); expect(h.bridge.binding()?.user).toBe('owner-openid')
  const expired = h.bridge.bindingCode(); vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 600001)
  h.bridge.receive(event('绑定 ' + expired.code, undefined, 'stranger')); expect(h.bridge.binding()?.user).toBe('owner-openid')
  expect(JSON.stringify(h.store.keys('qq-').map(key => h.store.get(key)))).not.toContain(code.code)
})
it('routes one ordinary QQ question once and exposes delivery changes to incremental web history', async () => {
  const run = vi.fn(reply.run), h = host({ run }); h.bind(); const chat = h.chat('原网页问题'); h.choose(chat.id)
  await settle(h, chat.id); expect(h.bridge.delivery.list().filter(row => row.inbound_id)).toEqual([])
  const revision = h.orchestrator.conversations.page(chat.id, 'local-owner').next_revision
  const input = event('来自 QQ 的问题'); h.bridge.receive(input); h.bridge.receive(input)
  await settle(h, chat.id)
  const page = h.orchestrator.conversations.page(chat.id, 'local-owner', undefined, revision)
  expect(page.messages).toHaveLength(1)
  expect(page.messages[0]).toMatchObject({ text: '来自 QQ 的问题', reply: '完整答复', qq: { delivery: 'sent' } })
  expect(h.bridge.delivery.list().find(row => row.inbound_id)?.text).toBe('完整答复')
  expect(h.bridge.delivery.list().filter(row => row.inbound_id)).toHaveLength(1)
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls.map(call => call[1]).join('')).not.toContain('owner-openid')
  expect(h.store.tickets.list()).toEqual([])
})
it('retains a first-message draft until explicit confirmation and preserves menu snapshots across pages', async () => {
  const h = host(); h.bind()
  const chats = Array.from({ length: 7 }, (_, i) => h.chat('聊天 ' + i))
  h.bridge.receive(event('这是未选目标的正文'))
  expect(h.store.keys('qq-inbound:')).toHaveLength(0)
  const menu = h.store.get<{ id: string; targets: QQTarget[] }>('qq-menu')!
  h.bridge.receive(event('下一页')); h.bridge.receive(event('选择 1'))
  expect(h.bridge.binding()?.target).toBeUndefined()
  h.bridge.receive(event('选择 6')); expect(h.bridge.binding()?.target?.id).toBe(menu.targets[5]!.id)
  h.bridge.receive(event('发送草稿')); h.bridge.receive(event('发送草稿'))
  expect(h.store.keys('qq-inbound:')).toHaveLength(1)
  await settle(h, menu.targets[5]!.id)
  h.bridge.receive(event(`菜单 ${menu.id} 0 1`)); expect(h.bridge.binding()?.target?.id).toBe(menu.targets[5]!.id)
  expect(chats).toHaveLength(7)
})
it('routes official quote indexes to A while default B and pending answers remain fixed', async () => {
  const h = host(); h.bind(); const a = h.chat('A'), b = h.chat('B'); h.choose(a.id)
  h.bridge.receive(event('A 的问题')); await settle(h, a.id)
  const sent = h.bridge.delivery.list().find(row => row.inbound_id)!, index = sent.parts[0]!.ref_idx!
  h.choose(b.id); h.bridge.receive(event('引用 A', undefined, undefined, ['ref_msg_idx=' + index])); await settle(h, a.id)
  expect(h.bridge.binding()?.target?.id).toBe(b.id)
  expect(h.orchestrator.conversations.page(a.id, 'local-owner').messages.at(-1)?.text).toBe('引用 A')
  h.bridge.receive(event('不应回退 B', undefined, undefined, ['ref_msg_idx=missing']))
  expect(h.orchestrator.conversations.page(b.id, 'local-owner').messages).toHaveLength(1)
  const reopened = new Store(h.store.path)
  try { expect(reopened.get<QQBinding>('qq-binding')?.target?.id).toBe(b.id) } finally { reopened.close() }
})
it('cancels old-account queued deliveries and rejects forged metadata and stale menu actions', async () => {
  const h = host(); h.bind(); const chat = h.chat('范围'); h.choose(chat.id)
  const old = h.bridge.binding()!
  h.bridge.delivery.enqueue({ id: 'queued-old', app_id: old.app_id, user: old.user, generation: old.generation, text: '旧账号内容' })
  h.bridge.unbind(); h.bind('new-owner'); await h.effects.idle()
  expect(h.bridge.delivery.list().find(row => row.id === 'queued-old')?.state).toBe('cancelled')
  expect(() => h.bridge.delivery.resend('queued-old', true)).toThrow()
  expect((await h.request('POST', `conversations/${chat.id}/messages`, { text: '伪造', qq: { inbound_id: 'forged' } }, { 'idempotency-key': 'forged' })).status).toBe(400)
})
it('splits full Unicode answers deterministically and never retries ambiguous sends automatically', async () => {
  const h = host(); const bound = h.bind(); await h.effects.idle()
  const original = '字😀'.repeat(2400)
  expect(qqParts(original).map(part => part.text).join('')).toBe(original)
  h.send.mockRejectedValueOnce(new QQApiError(0, 0, true))
  h.bridge.delivery.enqueue({ id: 'uncertain', app_id: bound.app_id, user: bound.user, generation: bound.generation, text: original })
  await h.effects.idle(); const count = h.send.mock.calls.length
  expect(h.bridge.delivery.list().find(row => row.id === 'uncertain')?.state).toBe('unknown')
  await h.effects.idle(); expect(h.send).toHaveBeenCalledTimes(count)
  expect(() => h.bridge.delivery.resend('uncertain', false)).toThrow('明确确认')
  h.bridge.delivery.resend('uncertain', true); await h.effects.idle()
  expect(h.bridge.delivery.list().find(row => row.id === 'uncertain')?.state).toBe('sent')
  const row = h.bridge.delivery.list().find(row => row.id === 'uncertain')!; row.parts[0]!.state = 'sending'; row.state = 'sending'; h.store.set(qqDeliveries(row.id), row)
  h.bridge.delivery.recover(); expect(h.store.get(qqDeliveries(row.id))?.state).toBe('unknown')
})
it('falls back only on an explicit keyboard rejection and respects proactive opt-out', async () => {
  const h = host(); const bound = h.bind(); await h.effects.idle()
  h.send.mockRejectedValueOnce(new QQApiError(400, 40034090))
  h.bridge.delivery.enqueue({ id: 'buttons', app_id: bound.app_id, user: bound.user, generation: bound.generation, text: '菜单', buttons: [{ label: '选择', token: 'opaque' }] })
  await h.effects.idle(); expect(h.bridge.delivery.list().find(row => row.id === 'buttons')?.state).toBe('sent')
  expect(h.bridge.status().capabilities.keyboard).toBe('unknown')
  expect(h.bridge.status().capabilities.markdown).toBe('unavailable')
  expect(h.bridge.delivery.list().find(row => row.id === 'buttons')?.parts[0]?.fallback_error).toContain('40034090')
  h.bridge.receive({ id: 'reject-proactive', type: 'C2C_MSG_REJECT', data: { openid: bound.user } })
  h.bridge.delivery.enqueue({ id: 'active-blocked', app_id: bound.app_id, user: bound.user, generation: bound.generation, text: '过期答复', reply_to: 'old', received_at: '2020-01-01T00:00:00Z' })
  await h.effects.idle(); expect(h.bridge.delivery.list().find(row => row.id === 'active-blocked')?.state).toBe('failed')
})
it('keeps Markdown available after a keyboard-layout rejection and preserves the downgrade reason', async () => {
  const h = host(), bound = h.bind(); await h.effects.idle()
  h.bridge.delivery.enqueue({ id: 'verified-keyboard', app_id: bound.app_id, user: bound.user, generation: bound.generation, text: '菜单', buttons: [{ label: '选择', token: 'opaque' }] })
  await h.effects.idle(); expect(h.bridge.status().capabilities.markdown).toBe('available')
  h.send.mockRejectedValueOnce(new QQApiError(400, 40034029))
  h.bridge.delivery.enqueue({ id: 'bad-layout', app_id: bound.app_id, user: bound.user, generation: bound.generation, text: '菜单', buttons: [{ label: '选择', token: 'opaque' }] })
  await h.effects.idle()
  expect(h.bridge.status().capabilities.markdown).toBe('available')
  expect(h.bridge.status().capabilities.keyboard).toBe('unknown')
  expect(h.bridge.status().capability_details?.keyboard).toContain('40034029')
  expect(h.bridge.delivery.list().find(row => row.id === 'bad-layout')?.parts[0]).toMatchObject({ state: 'sent', format: 'markdown', fallback_error: expect.stringContaining('40034029') })
})
it('uses Markdown for normal replies and only falls back to text on the known Markdown rejection', async () => {
  const h = host(), bound = h.bind(); await h.effects.idle(); h.send.mockClear()
  const enqueue = (id: string) => h.bridge.delivery.enqueue({ id, app_id: bound.app_id, user: bound.user, generation: bound.generation, text: '**加粗**' })
  h.send.mockRejectedValueOnce(new QQApiError(400, 40034090)); enqueue('markdown-denied'); await qqIdle(h)
  expect(h.send.mock.calls.map(call => (call as unknown[])[5])).toEqual([true, false])
  expect(h.bridge.delivery.list().find(row => row.id === 'markdown-denied')?.parts[0]).toMatchObject({ format: 'text', state: 'sent', fallback_error: expect.stringContaining('40034090') })
  expect(h.bridge.status().capabilities.markdown).toBe('unavailable')
  h.send.mockClear(); enqueue('after-denial'); await qqIdle(h)
  expect(h.send.mock.calls.map(call => (call as unknown[])[5])).toEqual([false])
})
it('removes rejected buttons before trying Markdown, then text only if Markdown itself is explicitly denied', async () => {
  const h = host(), bound = h.bind(); await h.effects.idle(); h.send.mockClear()
  h.send.mockRejectedValueOnce(new QQApiError(400, 40034029)).mockRejectedValueOnce(new QQApiError(400, 40034090))
  h.bridge.delivery.enqueue({ id: 'two-rejections', app_id: bound.app_id, user: bound.user, generation: bound.generation, text: '**菜单**', buttons: [{ label: '选择', token: 'opaque' }] })
  await qqIdle(h)
  expect(h.send.mock.calls.map(call => (call as unknown[])[5])).toEqual([true, true, false])
  const part = h.bridge.delivery.list().find(row => row.id === 'two-rejections')!.parts[0]!
  expect(part).toMatchObject({ format: 'text', state: 'sent' }); expect(part.fallback_error).toContain('40034029'); expect(part.fallback_error).toContain('40034090')
})
it('never falls back or resends a Markdown reply after an unknown result or unrelated business rejection', async () => {
  const h = host(), bound = h.bind(); await h.effects.idle(); h.send.mockClear()
  for (const [id, error, state] of [['unknown-markdown', new QQApiError(0, 0, true), 'unknown'], ['unrelated-markdown', new QQApiError(400, 12345), 'failed']] as const) {
    h.send.mockRejectedValueOnce(error)
    h.bridge.delivery.enqueue({ id, app_id: bound.app_id, user: bound.user, generation: bound.generation, text: '**加粗**' })
    await qqIdle(h)
    expect(h.bridge.delivery.list().find(row => row.id === id)?.state).toBe(state)
  }
  expect(h.send).toHaveBeenCalledTimes(2)
})
it('stores the secret only in the project dotenv file and never returns the binding code in status', () => {
  const h = host(); h.bridge.save({ enabled: false, app_id: '12345', sandbox: true, version: 0, app_secret: 'fixture-secret' })
  expect(readFileSync(h.secretFile, 'utf8')).toContain('QQ_BOT_APP_SECRET=fixture-secret')
  expect(JSON.stringify(h.bridge.status())).not.toContain('fixture-secret')
  expect(JSON.stringify(h.store.keys('qq-').map(key => h.store.get(key)))).not.toContain('fixture-secret')
  expect(h.bridge.status().secret_configured).toBe(true)
})
it('uses original plan/execution approval contracts and invalidates website-first or oversized cards', async () => {
  const h = host(); h.bind()
  let detail = h.engine.createTaskGroup({ title: '审批任务', goal: '范围' }, identity())
  detail = h.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: [{ id: 'one', role: 'executor', title: '实现', acceptance: '验证', depends_on: [] }] }, identity())
  h.bridge.reconcile()
  const card = h.bridge.delivery.list().find(row => row.approval_id)!, code = card.approval_id!
  h.bridge.receive(event('允许 ' + code)); expect(h.engine.taskGroup(detail.task.id, 'local-owner').approvals).toHaveLength(0)
  await qqIdle(h)
  h.bridge.receive(event('好')); expect(h.engine.taskGroup(detail.task.id, 'local-owner').approvals).toHaveLength(0)
  h.bridge.receive(event('允许 ' + code))
  detail = h.engine.taskGroup(detail.task.id, 'local-owner'); expect(detail.approvals).toHaveLength(1)
  h.bridge.receive(event('拒绝 ' + code)); expect(h.engine.taskGroup(detail.task.id, 'local-owner').approvals).toHaveLength(1)
  detail = h.engine.saveTaskEnvelope(detail.task.id, { expected_version: detail.task.version, working_directory: 'C:\\Projects\\qq-fixture', runtime: 'codex_app_server', tools: [], external_data: '无', network_access: false, max_workers: 1 }, identity())
  h.bridge.reconcile()
  const execution = h.bridge.delivery.list().find(row => row.approval_id && row.id !== card.id)!
  h.engine.approveTaskStage(detail.task.id, { expected_version: detail.task.version, stage: 'execution', target_hash: detail.envelope!.hash, decision: 'reject' }, identity())
  h.bridge.receive(event('允许 ' + execution.approval_id)); expect(h.engine.taskGroup(detail.task.id, 'local-owner').grant).toBeUndefined()
})
it.each(RUNTIME_PROFILES.map(profile => profile.id))('routes %s task messages through the existing inbox and suppresses background messages', async runtime => {
  const run = vi.fn(reply.run), h = host({ run }); h.bind()
  const settings = new ClusterSettings(h.store)
  const master = settings.agents().find(agent => agent.id === 'orchestrator')!
  // Queue routing is runtime-neutral; do not start a real provider here.
  const { id: _id, version, ...fields } = master
  await settings.saveAgentProfile('orchestrator', { ...fields, runtime, expected_version: version }, identity())
  const detail = h.engine.createTaskGroup({ title: runtime + '任务', goal: '路由' }, identity())
  const task = h.store.cluster.groups.get(detail.task.id)!; task.mode = 'plan'; h.store.cluster.groups.save(task)
  h.choose(detail.task.id); const input = event('QQ 任务消息'); h.bridge.receive(input); h.bridge.receive(input)
  const incoming = h.store.keys('qq-inbound:').map(key => h.store.get<{ target: QQTarget; message_id: string }>(key)!).find(row => row.target.id === detail.task.id)!
  expect(incoming.target.kind).toBe('task'); expect(incoming.message_id).toBeTruthy()
  const messages = h.store.cluster.events.recent(detail.task.id).filter(item => item.type === 'conversation.queued')
  expect(new Set(messages.map(item => item.data.id)).size).toBe(1)
  h.orchestrator.close()
  h.store.cluster.events.add({ task_group_id: detail.task.id, at: new Date().toISOString(), version: detail.task.version, type: 'orchestrator.progress', data: { text: '不外发的后台消息' } })
  h.bridge.reconcile(); expect(h.bridge.delivery.list().some(row => row.text.includes('不外发的后台消息'))).toBe(false)
})
it('answers a live task-native request once through NativeDispatcher', async () => {
  const h = steeringHost('approval'), bridge = new QQBridge(h.store, h.engine, h.orchestrator, h.effects, undefined, h.native)
  h.store.set('qq-config', { enabled: true, app_id: '12345', version: 0, sandbox: true }); bridge.start({ send: async () => ({ id: crypto.randomUUID() }) })
  cleanup.push(async () => { bridge.close(); await h.close() })
  const code = bridge.bindingCode(); bridge.receive(event('绑定 ' + code.code))
  const detail = h.start(['executor'])
  await vi.waitFor(() => expect(h.engine.taskGroup(detail.task.id, 'local-owner').native_requests?.some(item => item.state === 'pending')).toBe(true))
  bridge.reconcile(); const card = bridge.delivery.list().find(row => row.approval_id && row.text.includes('命令执行'))!
  await qqIdle(h)
  expect(card).toBeTruthy(); bridge.receive(event('允许 ' + card.approval_id)); bridge.receive(event('允许 ' + card.approval_id))
  await vi.waitFor(() => expect(h.engine.taskGroup(detail.task.id, 'local-owner').native_requests?.[0]?.state).toBe('answered'))
})
it('allows an optional AGY explanation to be skipped in the same chat request', async () => {
  const h = host(); h.bind(); const chat = h.chat('补充说明'); await settle(h, chat.id)
  const session = await h.orchestrator.conversations.tools.session(chat.id, 'question-message', 'local-owner', 'fixture-project', 'ask', new AbortController().signal)
  const result = session.request!('item/tool/requestUserInput', { questions: [
    { id: 'color', question: '颜色？' }, { id: 'note', question: '补充说明', optional: true }] })
  h.bridge.reconcile(); const card = h.bridge.delivery.list().find(row => row.approval_id && row.text.includes('color'))!
  await qqIdle(h)
  expect(card.text).toContain('可选：是')
  h.bridge.receive(event('回答 ' + card.approval_id + ' color=蓝'))
  expect(await result).toEqual({ answers: { color: ['蓝'], note: [] } })
})
it('answers ordinary-chat questions by ID and preserves pending handles on transaction rollback', async () => {
  const h = host(); h.bind(); const chat = h.chat('工具问题'); await settle(h, chat.id)
  const abort = new AbortController(), session = await h.orchestrator.conversations.tools.session(chat.id, 'question-message', 'local-owner', 'fixture-project', 'ask', abort.signal)
  const result = session.request!('item/tool/requestUserInput', { questions: [{ id: 'color', question: '颜色？' }, { id: 'size', question: '大小？' }] })
  h.bridge.reconcile(); const card = h.bridge.delivery.list().find(row => row.approval_id && row.text.includes('color'))!
  await qqIdle(h)
  h.bridge.receive(event('允许 ' + card.approval_id)); expect(h.orchestrator.conversations.tools.state(chat.id).requests[0]!.state).toBe('pending')
  h.bridge.receive(event('回答 ' + card.approval_id + ' color=蓝'))
  expect(h.orchestrator.conversations.tools.state(chat.id).requests[0]!.state).toBe('pending')
  h.bridge.receive(event('回答 ' + card.approval_id + ' size=大'))
  expect(await result).toEqual({ answers: { color: ['蓝'], size: ['大'] } })
  const second = session.request!('item/commandExecution/requestApproval', { command: 'fixture-command' })
  const request = h.orchestrator.conversations.tools.state(chat.id).requests.at(-1)!
  expect(() => h.store.atomic(() => {
    h.orchestrator.conversations.tools.answer(chat.id, request.id, { decision: 'approve' }, 'local-owner'); throw new Error('rollback')
  })).toThrow('rollback')
  expect(h.orchestrator.conversations.tools.isLive(request.id)).toBe(true)
  h.orchestrator.conversations.answerTool(chat.id, request.id, { decision: 'reject' }, identity())
  expect(await second).toEqual({ decision: 'decline' })
})

it('keeps queued A questions and delayed answers in A after selecting B', async () => {
  let finish: (() => void) | undefined
  const h = host({ run: async (role, input, ...rest) => {
    if (JSON.parse(input).goal === 'A 慢问题') await new Promise<void>(resolve => { finish = resolve })
    return reply.run(role, input, ...rest)
  } })
  h.bind(); const a = h.chat('A'), b = h.chat('B'); await settle(h, a.id); await settle(h, b.id); h.choose(a.id)
  h.bridge.receive(event('A 慢问题')); h.bridge.receive(event('A 排队问题'))
  await vi.waitFor(() => expect(finish).toBeTypeOf('function')); h.choose(b.id); finish!()
  await settle(h, a.id)
  expect(h.orchestrator.conversations.page(a.id, 'local-owner').messages.map(message => message.text)).toEqual(['A', 'A 慢问题', 'A 排队问题'])
  expect(h.bridge.delivery.list().filter(row => row.inbound_id).every(row => row.target?.id === a.id && row.state === 'sent')).toBe(true)
  expect(h.bridge.binding()?.target?.id).toBe(b.id)
})
it('refuses an oversized approval even when its shortcode is known', async () => {
  const h = host(); h.bind(); const chat = h.chat('长审批'); await settle(h, chat.id)
  const session = await h.orchestrator.conversations.tools.session(chat.id, 'long-message', 'local-owner', 'fixture-project', 'ask', new AbortController().signal)
  const response = session.request!('item/commandExecution/requestApproval', { command: 'x'.repeat(7500) })
  h.bridge.reconcile(); await qqIdle(h)
  const card = h.bridge.delivery.list().find(row => row.approval_id)!
  expect(card.buttons).toBeUndefined(); expect(card.text).toContain('网页完整审阅')
  h.bridge.receive(event('允许 ' + card.approval_id))
  const request = h.orchestrator.conversations.tools.state(chat.id).requests.at(-1)!
  expect(request.state).toBe('pending'); h.orchestrator.conversations.tools.release('long-message'); await response
})

it('pages long plans through C2C buttons while rejecting other accounts and approving only after complete delivery', async () => {
  const h = host(); h.bind(); await qqIdle(h)
  const buttons: { data: string; permission: unknown }[] = []
  const wire = new QQBot('12345', 'fixture-secret', true, () => {}, () => {}, async (url, init) => {
    if (String(url).includes('getAppAccessToken')) return new Response(JSON.stringify({ access_token: 'fixture-token', expires_in: 7200 }))
    const body = JSON.parse(String(init?.body))
    for (const row of body.keyboard?.content.rows ?? []) for (const button of row.buttons) buttons.push(button.action)
    return new Response(JSON.stringify({ id: crypto.randomUUID() }))
  })
  cleanup.push(() => wire.stop())
  h.bridge.start({ send: wire.send.bind(wire) })
  const click = (command: string, user = 'owner-openid') => {
    const button = buttons.findLast(button => button.data === command)!
    expect(button).toBeDefined(); expect(button.permission).toEqual({ type: 2 })
    const input: QQEvent = { id: crypto.randomUUID(), type: 'INTERACTION_CREATE', data: {
      user_openid: user, chat_type: 2, data: { resolved: { button_data: button.data } },
    } }
    h.bridge.receive(input)
    return input
  }
  let detail = h.engine.createTaskGroup({ title: '长计划', goal: '完整阅读再批准' }, identity())
  detail = h.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: Array.from({ length: 5 }, (_, i) => ({
    id: 'step-' + i, role: 'analyst', title: '核对第 ' + (i + 1) + ' 项', acceptance: '核对来源、数据、单位和实际结果。'.repeat(40), depends_on: [],
  })) }, identity())
  h.bridge.reconcile(); await qqIdle(h)
  const first = h.bridge.delivery.list().find(row => row.approval_id)!, code = first.approval_id!
  const action = h.store.get<{ pages: string[] }>('qq-approval:' + code)!
  expect(action.pages.length).toBeGreaterThan(1)
  expect(first.parts).toHaveLength(1); expect(first.buttons?.map(button => button.label)).toEqual(['查看详情'])
  expect(first.text).not.toContain('允许本次：'); expect(first.text).not.toMatch(/generated_by|thread_id|"acceptance"/)
  click(`查看审批 ${code} 2`, 'other-openid'); await qqIdle(h)
  expect(h.bridge.delivery.list().filter(row => row.approval_id === code)).toHaveLength(1)
  h.bridge.receive(event(`查看审批 ${code} ${action.pages.length}`)); await qqIdle(h)
  expect(h.bridge.delivery.list().filter(row => row.approval_id === code)).toHaveLength(1)
  for (let page = 2; page <= action.pages.length; page++) {
    h.bridge.receive(event('允许 ' + code))
    expect(h.engine.taskGroup(detail.task.id, 'local-owner').approvals).toHaveLength(0)
    const input = click(`查看审批 ${code} ${page}`); h.bridge.receive(input); await qqIdle(h)
    const row = h.store.get(qqDeliveries(`approval:${code}:page:${page}`))!
    expect(row.state).toBe('sent'); expect(row.parts).toHaveLength(1)
    expect(row.text).toContain(`第 ${page} / ${action.pages.length} 页`)
    expect(Array.from(row.text).length).toBeLessThanOrEqual(1800)
    expect(row.buttons?.some(button => button.label === '允许本次')).toBe(page === action.pages.length)
  }
  click('允许 ' + code, 'other-openid')
  expect(h.engine.taskGroup(detail.task.id, 'local-owner').approvals).toHaveLength(0)
  const approval = click('允许 ' + code); h.bridge.receive(approval); click('允许 ' + code); await qqIdle(h)
  expect(h.engine.taskGroup(detail.task.id, 'local-owner').approvals).toHaveLength(1)
})

it('keeps command text verbatim and puts buttons only on the last part of a legacy approval delivery', async () => {
  const h = clusterHost(), binding: QQBinding = { app_id: 'fixture', user: 'owner', generation: 'generation', at: new Date().toISOString() }
  const text = 'echo "[source](/exact/path)"\n' + 'line\n'.repeat(500)
  const effects = new Effects(h.store, new HealthBoard()), send = vi.fn(async (..._args: unknown[]) => ({ id: crypto.randomUUID() }))
  cleanup.push(async () => { await effects.drain(); h.close() })
  const queue = new QQDeliveryQueue(h.store, effects, () => ({ send }), () => binding, () => true)
  effects.start(); queue.enqueue({ id: 'approval-wire', app_id: binding.app_id, user: binding.user, generation: binding.generation, approval_id: 'legacy', text,
    buttons: [{ label: '允许本次', token: '允许 legacy' }] })
  await effects.idle('qq_send')
  const calls = send.mock.calls
  expect(calls.map(call => call[1]).join('')).toBe(text)
  expect(calls.slice(0, -1).every(call => call[4] === undefined)).toBe(true)
  expect(calls.at(-1)![4]).toEqual([{ label: '允许本次', token: '允许 legacy' }])
})

it('blocks approval and later pages after an unknown page send without retrying or calling the model', async () => {
  const run = vi.fn(reply.run), h = host({ run }); h.bind(); await qqIdle(h)
  let detail = h.engine.createTaskGroup({ title: '未知投递', goal: '保留未知结果' }, identity())
  detail = h.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: Array.from({ length: 4 }, (_, i) => ({
    id: 'step-' + i, role: 'analyst', title: '步骤 ' + (i + 1), acceptance: '完整核对来源与数据。'.repeat(65), depends_on: [],
  })) }, identity())
  h.bridge.reconcile(); await qqIdle(h)
  const code = h.bridge.delivery.list().find(row => row.approval_id)!.approval_id!
  h.send.mockRejectedValueOnce(new QQApiError(0, 0, true))
  h.bridge.receive(event(`查看审批 ${code} 2`)); await qqIdle(h)
  expect(h.store.get(qqDeliveries(`approval:${code}:page:2`))?.state).toBe('unknown')
  h.bridge.receive(event(`查看审批 ${code} 3`)); h.bridge.receive(event('允许 ' + code)); await qqIdle(h)
  expect(h.store.get(qqDeliveries(`approval:${code}:page:3`))).toBeUndefined()
  expect(h.engine.taskGroup(detail.task.id, 'local-owner').approvals).toHaveLength(0)
  expect(h.store.get(qqDeliveries(`approval:${code}:page:2`))?.parts[0]?.attempts).toBe(1)
  expect(run).not.toHaveBeenCalled()
})

it('permits refusal of a web-only command and refuses to redisplay a completed approval', async () => {
  const h = host(); h.bind(); const chat = h.chat('拒绝长命令'); await settle(h, chat.id)
  const session = await h.orchestrator.conversations.tools.session(chat.id, 'refuse-long', 'local-owner', 'fixture-project', 'ask', new AbortController().signal)
  const response = session.request!('item/commandExecution/requestApproval', { command: 'x'.repeat(7500) })
  h.bridge.reconcile(); await qqIdle(h)
  const code = h.bridge.delivery.list().find(row => row.approval_id)!.approval_id!
  h.bridge.receive(event('拒绝 ' + code)); expect(await response).toEqual({ decision: 'decline' })
  const before = h.bridge.delivery.list().filter(row => row.approval_id).length
  h.bridge.receive(event(`查看审批 ${code} 1`)); await qqIdle(h)
  expect(h.bridge.delivery.list().filter(row => row.approval_id)).toHaveLength(before)
})

it('invalidates old page commands and approval when the task plan changes', async () => {
  const h = host(); h.bind(); await qqIdle(h)
  let detail = h.engine.createTaskGroup({ title: '版本变化', goal: '审批绑定计划版本' }, identity())
  detail = h.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: Array.from({ length: 3 }, (_, i) => ({
    id: 'old-' + i, role: 'analyst', title: '旧步骤 ' + i, acceptance: '完整核对数据和来源。'.repeat(65), depends_on: [],
  })) }, identity())
  h.bridge.reconcile(); await qqIdle(h)
  const code = h.bridge.delivery.list().find(row => row.approval_id)!.approval_id!
  h.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: [{ id: 'new', role: 'analyst', title: '新步骤', acceptance: '重新核对', depends_on: [] }] }, identity())
  h.bridge.reconcile(); h.bridge.receive(event(`查看审批 ${code} 2`)); h.bridge.receive(event('允许 ' + code)); await qqIdle(h)
  expect(h.store.get(qqDeliveries(`approval:${code}:page:2`))).toBeUndefined()
  expect(h.engine.taskGroup(detail.task.id, 'local-owner').approvals).toHaveLength(0)
  expect(h.store.get<{ state: string }>('qq-approval:' + code)?.state).toBe('expired')
})

it('acknowledges pure interaction_id on PUT /interactions/{d.id}, records ACK failures, uses event_id passive replies, and supports openid/resolved_value', async () => {
  const h = host(); h.bind(); await qqIdle(h)
  for (let i = 0; i < 7; i++) h.chat('菜单对话 ' + i)
  let failAck = false
  const ackCalls: string[] = []
  const sentPayloads: Record<string, any>[] = []
  const wire = new QQBot('12345', 'fixture-secret', true, () => {}, () => {}, async (url, init) => {
    if (String(url).includes('getAppAccessToken')) return new Response(JSON.stringify({ access_token: 'fixture-token', expires_in: 7200 }))
    if (init?.method === 'PUT' && String(url).includes('/interactions/')) {
      ackCalls.push(String(url))
      return failAck ? new Response(null, { status: 500 }) : new Response(null, { status: 204 })
    }
    const body = JSON.parse(String(init?.body))
    sentPayloads.push(body)
    return new Response(JSON.stringify({ id: crypto.randomUUID() }))
  })
  cleanup.push(() => wire.stop())
  h.bridge.start({ send: wire.send.bind(wire), acknowledge: wire.acknowledge.bind(wire) })

  // 1. Trigger menu via C2C message -> msg_id passive reply with canonical button.id + full action.data token
  const menuReq = event('切换对话')
  h.bridge.receive(menuReq); await qqIdle(h)
  const expectedTargetId = h.store.get<{ targets: QQTarget[] }>('qq-menu')!.targets[5]!.id
  expect(sentPayloads.at(-1)).toMatchObject({ msg_id: menuReq.data.id })
  expect(sentPayloads.at(-1)!.event_id).toBeUndefined()
  const page1Buttons = sentPayloads.at(-1)!.keyboard.content.rows.flatMap((row: { buttons: any[] }) => row.buttons)
  const nextToken = page1Buttons.find((b: any) => b.render_data.label === '下一页').action.data as string
  expect(page1Buttons.every((b: any) => /^[a-z0-9-]+$/.test(b.id) && b.id !== b.action.data)).toBe(true)

  // 2. Reject stranger using openid / resolved.user_id + resolved_value
  h.bridge.receive({ id: 'INTERACTION_CREATE:stranger-1', type: 'INTERACTION_CREATE', data: { id: 'stranger-1', openid: 'stranger-openid', data: { resolved_value: nextToken } } })
  h.bridge.receive({ id: 'INTERACTION_CREATE:stranger-2', type: 'INTERACTION_CREATE', data: { id: 'stranger-2', data: { resolved: { user_id: 'stranger-openid', button_data: nextToken } } } })
  await qqIdle(h)
  expect(ackCalls).toEqual([])

  // 3. Opt out of proactive messages so passive event_id is required for button replies
  h.bridge.receive({ id: 'opt-out', type: 'C2C_MSG_REJECT', data: { openid: 'owner-openid' } })

  // 4. Click "下一页" with outer INTERACTION_CREATE: prefix + inner d.id + openid + resolved_value
  h.bridge.receive({ id: 'INTERACTION_CREATE:inter-page-2', type: 'INTERACTION_CREATE', data: { id: 'inter-page-2', openid: 'owner-openid', data: { resolved_value: nextToken } } })
  await qqIdle(h)
  await vi.waitFor(() => expect(ackCalls).toEqual(['https://sandbox.api.sgroup.qq.com/interactions/inter-page-2']))
  expect(sentPayloads.at(-1)).toMatchObject({ event_id: 'INTERACTION_CREATE:inter-page-2' })
  expect(sentPayloads.at(-1)!.msg_id).toBeUndefined()

  // 5. Click target on page 2 without data.id (falls back to stripping INTERACTION_CREATE: prefix), while ACK fails -> diagnostic recorded
  const page2Buttons = sentPayloads.at(-1)!.keyboard.content.rows.flatMap((row: { buttons: any[] }) => row.buttons)
  const select6 = page2Buttons.find((b: any) => b.render_data.label === '选择 6').action.data as string
  failAck = true
  h.bridge.receive({ id: 'INTERACTION_CREATE:inter-choose-6', type: 'INTERACTION_CREATE', data: { data: { resolved: { user_id: 'owner-openid', button_data: select6 } } } })
  await qqIdle(h)
  await vi.waitFor(() => {
    expect(ackCalls).toEqual([
      'https://sandbox.api.sgroup.qq.com/interactions/inter-page-2',
      'https://sandbox.api.sgroup.qq.com/interactions/inter-choose-6',
    ])
    expect(h.bridge.status().records.some(record => record.kind === 'interaction_ack_error' && record.text.includes('inter-choose-6'))).toBe(true)
  })
  expect(sentPayloads.at(-1)).toMatchObject({ event_id: 'INTERACTION_CREATE:inter-choose-6' })
  expect(sentPayloads.at(-1)!.msg_id).toBeUndefined()
  expect(h.bridge.binding()?.target?.id).toBe(expectedTargetId)

  // 6. Long approval: push page 1 while proactive=true, then disable proactive and verify 查看详情 & 允许 use event_id passive replies
  failAck = false
  h.bridge.receive({ id: 'opt-in', type: 'C2C_MSG_RECEIVE', data: { openid: 'owner-openid' } })
  let detail = h.engine.createTaskGroup({ title: '交互审批', goal: '按钮被动回复' }, identity())
  detail = h.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: Array.from({ length: 4 }, (_, i) => ({
    id: 'step-' + i, role: 'analyst', title: '步骤 ' + (i + 1), acceptance: '核对来源与数值。'.repeat(55), depends_on: [],
  })) }, identity())
  h.bridge.reconcile(); await qqIdle(h)
  const firstCard = h.bridge.delivery.list().find(row => row.approval_id)!, code = firstCard.approval_id!
  const action = h.store.get<{ pages: string[] }>('qq-approval:' + code)!
  expect(action.pages.length).toBeGreaterThan(1)
  h.bridge.receive({ id: 'opt-out-2', type: 'C2C_MSG_REJECT', data: { openid: 'owner-openid' } })

  for (let page = 2; page <= action.pages.length; page++) {
    const eventId = `INTERACTION_CREATE:approval-page-${page}`
    h.bridge.receive({ id: eventId, type: 'INTERACTION_CREATE', data: { id: `approval-page-${page}`, openid: 'owner-openid', data: { resolved_value: `查看审批 ${code} ${page}` } } })
    await qqIdle(h)
    const pageDelivery = h.store.get(qqDeliveries(`approval:${code}:page:${page}`))!
    expect(pageDelivery).toMatchObject({ state: 'sent', reply_to: eventId, reply_kind: 'event' })
    expect(pageDelivery.parts[0]!.active).toBe(false)
    expect(sentPayloads.at(-1)).toMatchObject({ event_id: eventId })
    expect(sentPayloads.at(-1)!.msg_id).toBeUndefined()
  }

  h.bridge.receive({ id: 'INTERACTION_CREATE:approval-ok', type: 'INTERACTION_CREATE', data: { id: 'approval-ok', user_openid: 'owner-openid', data: { resolved: { button_data: '允许 ' + code } } } })
  await qqIdle(h)
  expect(sentPayloads.at(-1)).toMatchObject({ event_id: 'INTERACTION_CREATE:approval-ok' })
  expect(sentPayloads.at(-1)!.msg_id).toBeUndefined()
  expect(h.engine.taskGroup(detail.task.id, 'local-owner').approvals).toHaveLength(1)
})

it('keeps legacy persisted QQDelivery records without reply_kind compatible as msg_id passive replies', async () => {
  const h = clusterHost(), binding: QQBinding = { app_id: 'fixture', user: 'owner', generation: 'generation', at: new Date().toISOString() }
  const effects = new Effects(h.store, new HealthBoard()), send = vi.fn(async (..._args: unknown[]) => ({ id: crypto.randomUUID() }))
  cleanup.push(async () => { await effects.drain(); h.close() })
  new QQDeliveryQueue(h.store, effects, () => ({ send }), () => binding, () => true)
  h.store.set(qqDeliveries('legacy-delivery'), {
    id: 'legacy-delivery', app_id: binding.app_id, user: binding.user, generation: binding.generation,
    reply_to: 'legacy-msg-id', received_at: new Date().toISOString(), text: '历史记录', created_at: new Date().toISOString(),
    parts: [{ id: 'legacy-delivery:part:0', text: '历史记录', state: 'pending', attempts: 0 }], state: 'pending',
  })
  effects.enqueue('qq_send', 'legacy-delivery', { id: 'legacy-delivery' })
  effects.start(); await effects.idle('qq_send')
  expect(send).toHaveBeenCalledWith('owner', '历史记录', 1, 'legacy-msg-id', undefined, true, undefined)
})

function combinedHost() {
  const directory = mkdtempSync(join(tmpdir(), 'qq-combined-')), store = new Store(join(directory, 'state.sqlite'))
  store.cluster.attachments = new TaskAttachments(store.db, join(directory, 'inputs'))
  store.cluster.projects.add({ id: 'fixture-project', name: '测试项目', owner: 'local-owner', working_directory: 'C:\\Projects\\qq-combined', created_at: new Date().toISOString() })
  const unavailable = () => { throw new Error('No runtime should execute in this fixture') }
  const start = vi.fn()
  const engine = new Engine({ repo: store, policy: () => ({ version: 'local', paused: true, evalTimeoutMs: 1000,
    gate: () => ({ admissible: false, reason: 'local' }), revalidate: () => false, admitsInferred: () => false }),
    scope: { scope: () => ({ listened: false, reason: 'local' }) }, assessor: { request: unavailable },
    executor: { start, deliver: unavailable, stop: unavailable }, outbox: { send: unavailable, status: () => undefined, withdraw: unavailable },
    clusterExecution: {
      prepare: plan => plan.steps.map(step => ({ step_id: step.id, configuration: {
        runtime: { path: process.execPath, model: 'runtime-model', api_key_env: '', version: 1 },
        agent: { id: step.agent_id ?? step.role, name: '定制执行者', description: '', role: step.role, runtime: 'antigravity_cli',
          model: 'frozen-model', enabled: true, agent_md: 'INTERNAL_FROZEN_PROMPT',
          skills: [{ id: 'skill-1', name: '核对技能', description: '技能说明', content: 'INTERNAL_SKILL_CONTENT' }],
          prompts: [{ id: 'prompt-1', name: '内部提示', content: 'INTERNAL_EXTRA_PROMPT' }], version: 3 },
      } })),
      validate: () => {},
    } })
  const orchestrator = new Orchestrator(store, engine, reply), effects = new Effects(store, new HealthBoard())
  const bridge = new QQBridge(store, engine, orchestrator, effects, join(dirname(store.path), '.env.local'))
  const send = vi.fn(async (..._args: unknown[]) => ({ id: crypto.randomUUID(), ref_idx: crypto.randomUUID() }))
  const acknowledge = vi.fn(async () => {})
  store.set<QQConfig>('qq-config', { enabled: true, app_id: '12345', version: 0, sandbox: true })
  bridge.start({ send, acknowledge }); effects.start()
  cleanup.push(async () => { bridge.close(); await effects.drain(); orchestrator.close(); store.close(); rmSync(directory, { recursive: true, force: true }) })
  const code = bridge.bindingCode(); bridge.receive(event('绑定 ' + code.code))
  return { store, engine, orchestrator, effects, bridge, send, acknowledge, start }
}

it('shows the frozen project permission across QQ stage review after the project default changes', async () => {
  const h = combinedHost(); await qqIdle(h)
  const project = h.store.cluster.projects.get('fixture-project')!
  h.store.cluster.projects.save({ ...project, permission_mode: 'auto', permission_version: 1 })
  const created = h.engine.createTaskGroup({ title: '权限快照', goal: '核对', project_id: project.id, permission_mode: 'full' }, identity())
  const detail = h.engine.saveTaskPlan(created.task.id, {
    expected_version: created.task.version,
    steps: [{ id: 'one', role: 'executor', agent_id: 'executor', title: '复核', acceptance: '保存结果', depends_on: [] }],
    execution: { runtime: 'agent_profiles', working_directory: project.working_directory!, tools: ['native'], external_data: '仅项目', max_workers: 1 },
  }, identity())
  expect(detail.envelope).toMatchObject({ permission_mode: 'auto', network_access: true })
  h.store.cluster.projects.save({ ...project, permission_mode: 'full', permission_version: 2 })
  h.bridge.reconcile(); await qqIdle(h)
  const card = h.bridge.delivery.list().find(row => row.approval_id)!
  expect(card.text).toContain('操作权限：帮我批准')
  expect(card.text).not.toMatch(/完全访问权限|联网/)
  h.bridge.receive(event('允许 ' + card.approval_id)); await qqIdle(h)
  const accepted = h.engine.taskGroup(created.task.id, 'local-owner')
  expect(accepted.grant?.envelope_hash).toBe(detail.envelope!.hash)
  expect(accepted.envelope?.permission_mode).toBe('auto')
})

it('shows frozen bindings on combined plan cards without prompt leaks and approves plan + execution in one step', async () => {
  const h = combinedHost(); await qqIdle(h)
  let detail = h.engine.createTaskGroup({ title: '合并审批任务', goal: '一步确认计划与执行范围', project_id: 'fixture-project' }, identity())
  detail = h.engine.saveTaskPlan(detail.task.id, {
    expected_version: detail.task.version,
    steps: [{ id: 'exec-1', role: 'executor', agent_id: 'executor', title: '实施修改', acceptance: '完成检查', depends_on: [] }],
    execution: { runtime: 'agent_profiles', working_directory: 'C:\\Projects\\qq-combined', tools: ['native'], external_data: '仅当前项目', network_access: true, max_workers: 1 },
  }, identity())
  expect(detail.task.stage).toBe('awaiting_plan_approval')
  expect(detail.envelope?.plan_hash).toBe(detail.plan!.hash)

  const approveSpy = vi.spyOn(h.engine, 'approveTaskStage')
  h.bridge.reconcile(); await qqIdle(h)
  const cards = h.bridge.delivery.list().filter(row => row.approval_id)
  expect(cards).toHaveLength(1)
  const card = cards[0]!, code = card.approval_id!
  expect(card.text).toContain('待确认：计划与执行范围')
  expect(card.text).toContain('同时确认计划、执行范围与执行者配置，批准后直接开始执行')
  expect(card.text).toContain('工作目录：C:\\Projects\\qq-combined')
  expect(card.text).toContain('执行者：定制执行者 · 实施修改')
  expect(card.text).toContain('运行时：Antigravity')
  expect(card.text).toContain('模型：frozen-model')
  expect(card.text).toContain('配置版本：3')
  expect(card.text).toContain('Skill：核对技能')
  expect(card.text).not.toMatch(/INTERNAL_FROZEN_PROMPT|INTERNAL_SKILL_CONTENT|INTERNAL_EXTRA_PROMPT|仍需单独确认执行范围/)

  h.bridge.receive(event('允许 ' + code)); await qqIdle(h)
  expect(approveSpy).toHaveBeenCalledTimes(1)
  expect(approveSpy.mock.calls[0]![1]).toEqual({
    expected_version: detail.task.version,
    stage: 'plan',
    target_hash: detail.plan!.hash,
    decision: 'approve',
    execution_hash: detail.envelope!.hash,
  })
  const updated = h.engine.taskGroup(detail.task.id, 'local-owner')
  expect(updated.approvals.map(item => ({ stage: item.stage, decision: item.decision }))).toEqual([
    { stage: 'plan', decision: 'approve' },
    { stage: 'execution', decision: 'approve' },
  ])
  expect(updated.grant).toMatchObject({ plan_hash: detail.plan!.hash, envelope_hash: detail.envelope!.hash })
  expect(updated.task.stage).toBe('running')

  h.bridge.reconcile(); await qqIdle(h)
  expect(h.bridge.delivery.list().filter(row => row.approval_id)).toHaveLength(1)
  expect(h.bridge.delivery.list().some(row => row.text.includes('待确认：执行范围'))).toBe(false)
})

it.each(['approve', 'reject'] as const)('binds QQ %s to a revision while an unrelated branch keeps running', async decision => {
  const h = combinedHost(); await qqIdle(h)
  const created = h.engine.createTaskGroup({ title: '局部修订', goal: '确认新增分支', project_id: 'fixture-project' }, identity())
  const id = created.task.id
  const first = h.engine.saveTaskPlan(id, { expected_version: created.task.version,
    steps: [{ id: 'other', role: 'executor', agent_id: 'executor', title: '未变分支', acceptance: '完成检查', depends_on: [] }],
    execution: { runtime: 'agent_profiles', working_directory: 'C:\\Projects\\qq-combined', tools: ['native'], external_data: '仅当前项目', network_access: false, max_workers: 1 },
  }, identity())
  const live = h.engine.approveTaskStage(id, { expected_version: first.task.version, stage: 'plan', target_hash: first.plan!.hash,
    execution_hash: first.envelope!.hash, decision: 'approve' }, identity())
  const ticket = live.task.ticket_ids[0]!
  const pending = h.engine.saveTaskPlan(id, { expected_version: live.task.version,
    revision_request: { base_hash: first.plan!.hash, reason: '新增独立分支', links: [] },
    steps: [{ id: 'new', role: 'analyst', agent_id: 'analyst', title: '排查异常', acceptance: '完成检查', depends_on: [] }],
  }, identity())
  expect(pending.task.stage).toBe('running')
  expect(pending.plan!.id).toBe(first.plan!.id)
  const approve = vi.spyOn(h.engine, 'approveTaskStage')
  h.bridge.reconcile(); await qqIdle(h)
  const code = h.bridge.delivery.list().find(row => row.approval_id)!.approval_id!
  const action = h.store.get<{ pages: string[] }>('qq-approval:' + code)!
  const card = action.pages.join('\n')
  expect(card).toContain('主计划 v2 修订原因　新增独立分支')
  expect(card).toContain('保留　other')
  expect(card).toContain('排查异常')
  expect(card).not.toContain('INTERNAL_')
  for (let page = 2; page <= action.pages.length; page++) {
    h.bridge.receive(event('查看审批 ' + code + ' ' + page)); await qqIdle(h)
  }
  h.engine.report(ticket, { state: 'progress', summary: '未变分支正在执行' })
  h.engine.dispatchTaskGroup(id)
  expect(h.engine.taskGroup(id, 'local-owner').task.version).toBeGreaterThan(pending.task.version)
  h.bridge.reconcile(); await qqIdle(h)
  expect(h.bridge.approvals.valid(code)).toBe(true)
  expect(new Set(h.bridge.delivery.list().flatMap(row => row.approval_id ? [row.approval_id] : []))).toEqual(new Set([code]))
  const command = event((decision === 'approve' ? '允许 ' : '拒绝 ') + code)
  h.bridge.receive(command); h.bridge.receive(command); await qqIdle(h)
  expect(approve).toHaveBeenCalledTimes(1)
  expect(approve.mock.calls[0]![1]).toEqual({ expected_version: pending.task.pending_revision!.version, stage: 'plan', decision,
    target_hash: pending.pending_plan!.hash, ...(decision === 'approve' ? { execution_hash: pending.pending_envelope!.hash } : {}) })
  const result = h.engine.taskGroup(id, 'local-owner')
  expect(result.task.pending_revision).toBeUndefined()
  expect(result.task.stage).toBe('running')
  expect(result.plan!.id).toBe(decision === 'approve' ? pending.pending_plan!.id : first.plan!.id)
  expect(result.grant!.plan_hash).toBe(result.plan!.hash)
  expect(result.task.ticket_ids).toContain(ticket)
  expect(h.store.tickets.get(ticket)!.assignments).toHaveLength(1)
})

it('omits execution_hash when rejecting a combined approval card and returns the task to planning without schema errors', async () => {
  const h = combinedHost(); await qqIdle(h)
  let detail = h.engine.createTaskGroup({ title: '合并拒绝任务', goal: '拒绝合并卡', project_id: 'fixture-project' }, identity())
  detail = h.engine.saveTaskPlan(detail.task.id, {
    expected_version: detail.task.version,
    steps: [{ id: 'exec-1', role: 'executor', agent_id: 'executor', title: '实施修改', acceptance: '完成检查', depends_on: [] }],
    execution: { runtime: 'agent_profiles', working_directory: 'C:\\Projects\\qq-combined', tools: ['native'], external_data: '仅当前项目', network_access: false, max_workers: 1 },
  }, identity())

  const approveSpy = vi.spyOn(h.engine, 'approveTaskStage')
  h.bridge.reconcile(); await qqIdle(h)
  const code = h.bridge.delivery.list().find(row => row.approval_id)!.approval_id!

  h.bridge.receive({ id: 'INTERACTION_CREATE:reject-combined', type: 'INTERACTION_CREATE', data: {
    id: 'reject-combined', user_openid: 'owner-openid', data: { resolved: { button_data: '拒绝 ' + code } },
  } })
  await qqIdle(h)

  expect(approveSpy).toHaveBeenCalledTimes(1)
  const passedInput = approveSpy.mock.calls[0]![1]
  expect(Object.hasOwn(passedInput, 'execution_hash')).toBe(false)
  expect(passedInput).toEqual({
    expected_version: detail.task.version,
    stage: 'plan',
    target_hash: detail.plan!.hash,
    decision: 'reject',
  })

  const updated = h.engine.taskGroup(detail.task.id, 'local-owner')
  expect(updated.task.stage).toBe('planning')
  expect(updated.envelope).toBeUndefined()
  expect(updated.grant).toBeUndefined()
  expect(updated.approvals.map(item => ({ stage: item.stage, decision: item.decision }))).toEqual([{ stage: 'plan', decision: 'reject' }])
  expect(h.send.mock.calls.at(-1)?.[1]).toContain('已拒绝')
  expect(h.send.mock.calls.at(-1)?.[6]).toBe('event')
})

it('invalidates the old combined approval card when only the execution scope changes', async () => {
  const h = combinedHost(); await qqIdle(h)
  let detail = h.engine.createTaskGroup({ title: '范围变更任务', goal: '验证仅范围变化失效', project_id: 'fixture-project' }, identity())
  detail = h.engine.saveTaskPlan(detail.task.id, {
    expected_version: detail.task.version,
    steps: Array.from({ length: 3 }, (_, index) => ({
      id: 'step-' + index, role: 'executor', agent_id: 'executor', title: '步骤 ' + (index + 1), acceptance: '完整核对结果。'.repeat(65), depends_on: [],
    })),
    execution: { runtime: 'agent_profiles', working_directory: 'C:\\Projects\\qq-combined', tools: ['native'], external_data: '仅当前项目', network_access: true, max_workers: 1 },
  }, identity())
  const firstEnvelopeHash = detail.envelope!.hash

  h.bridge.reconcile(); await qqIdle(h)
  const oldCode = h.bridge.delivery.list().find(row => row.approval_id)!.approval_id!
  expect(h.store.get<{ request: { body: { execution_hash?: string } } }>('qq-approval:' + oldCode)?.request.body.execution_hash).toBe(firstEnvelopeHash)

  const project = h.store.cluster.projects.get('fixture-project')!
  expect(() => h.engine.saveTaskEnvelope(detail.task.id, {
    expected_version: detail.task.version, runtime: 'agent_profiles', working_directory: 'C:\\Projects\\scope-v2',
    tools: ['native-read-only'], external_data: '仅当前项目', network_access: false, max_workers: 1,
  }, identity())).toThrow('目录')
  h.store.cluster.projects.save({ ...project, working_directory: 'C:\\Projects\\scope-v2' })
  detail = h.engine.saveTaskEnvelope(detail.task.id, {
    expected_version: detail.task.version, runtime: 'agent_profiles', working_directory: 'C:\\Projects\\scope-v2',
    tools: ['native-read-only'], external_data: '仅当前项目', network_access: false, max_workers: 1,
  }, identity())
  expect(detail.envelope!.hash).not.toBe(firstEnvelopeHash)
  expect(detail.task.stage).toBe('awaiting_plan_approval')

  // Even before reconcile(), stale card actions are rejected because snapshot includes envelope.hash
  h.bridge.receive(event(`查看审批 ${oldCode} 2`))
  h.bridge.receive(event('允许 ' + oldCode))
  h.bridge.receive(event('拒绝 ' + oldCode))
  await qqIdle(h)
  expect(h.store.get(qqDeliveries(`approval:${oldCode}:page:2`))).toBeUndefined()
  expect(h.engine.taskGroup(detail.task.id, 'local-owner').approvals).toEqual([])

  h.bridge.reconcile(); await qqIdle(h)
  expect(h.store.get<{ state: string }>('qq-approval:' + oldCode)?.state).toBe('expired')
  expect(h.store.get(qqDeliveries('approval-ended:' + oldCode))?.state).toBe('sent')

  const newDelivery = h.bridge.delivery.list().find(row => row.approval_id && row.approval_id !== oldCode)!
  const newCode = newDelivery.approval_id!
  const newAction = h.store.get<{ pages: string[]; request: { body: { execution_hash?: string } } }>('qq-approval:' + newCode)!
  expect(newAction.request.body.execution_hash).toBe(detail.envelope!.hash)
  for (let page = 2; page <= newAction.pages.length; page++) {
    h.bridge.receive(event(`查看审批 ${newCode} ${page}`)); await qqIdle(h)
  }
  expect(h.store.get(qqDeliveries(`approval:${newCode}:page:${newAction.pages.length}`))?.text).toContain('C:\\Projects\\scope-v2')
  expect(h.store.get(qqDeliveries(`approval:${newCode}:page:${newAction.pages.length}`))?.text).toContain('此任务已限制联网。')
  expect(newAction.pages.join('\n')).not.toContain('允许联网')

  h.bridge.receive(event('允许 ' + newCode)); await qqIdle(h)
  expect(h.engine.taskGroup(detail.task.id, 'local-owner').grant).toMatchObject({ plan_hash: detail.plan!.hash, envelope_hash: detail.envelope!.hash })
})

it('preserves two-stage fallback when envelope is missing or plan_hash mismatches', async () => {
  const h = combinedHost(); await qqIdle(h)

  // 1. Missing envelope -> two-stage flow without execution_hash
  let t1 = h.engine.createTaskGroup({ title: '无范围兜底', goal: '两阶段确认', project_id: 'fixture-project' }, identity())
  t1 = h.engine.saveTaskPlan(t1.task.id, {
    expected_version: t1.task.version,
    steps: [{ id: 'step-1', role: 'executor', agent_id: 'executor', title: '实施', acceptance: '验证', depends_on: [] }],
  }, identity())
  h.bridge.reconcile(); await qqIdle(h)
  const planCard1 = h.bridge.delivery.list().find(row => row.approval_id && row.target?.id === t1.task.id)!
  expect(planCard1.text).toContain('待确认：任务计划')
  expect(planCard1.text).toContain('确认计划后仍需单独确认执行范围')
  expect(h.store.get<{ request: { body: Record<string, unknown> } }>('qq-approval:' + planCard1.approval_id!)?.request.body.execution_hash).toBeUndefined()

  h.bridge.receive(event('允许 ' + planCard1.approval_id!)); await qqIdle(h)
  t1 = h.engine.taskGroup(t1.task.id, 'local-owner')
  expect(t1.task.stage).toBe('preparing_execution')
  expect(t1.grant).toBeUndefined()

  const project = h.store.cluster.projects.get('fixture-project')!
  h.store.cluster.projects.save({ ...project, working_directory: 'C:\\Projects\\two-stage' })
  t1 = h.engine.saveTaskEnvelope(t1.task.id, {
    expected_version: t1.task.version, runtime: 'agent_profiles', working_directory: 'C:\\Projects\\two-stage',
    tools: ['native'], external_data: '无', network_access: false, max_workers: 1,
  }, identity())
  h.bridge.reconcile(); await qqIdle(h)
  const execCard1 = h.bridge.delivery.list().find(row => row.approval_id && row.target?.id === t1.task.id && row.approval_id !== planCard1.approval_id)!
  expect(execCard1.text).toContain('待确认：执行范围')
  h.bridge.receive(event('允许 ' + execCard1.approval_id!)); await qqIdle(h)
  expect(h.engine.taskGroup(t1.task.id, 'local-owner').grant).toMatchObject({ plan_hash: t1.plan!.hash, envelope_hash: t1.envelope!.hash })

  // 2. Mismatched envelope.plan_hash !== plan.hash -> stays two-stage and never passes stale execution_hash
  h.store.cluster.projects.save(project)
  let t2 = h.engine.createTaskGroup({ title: '哈希不匹配兜底', goal: '旧范围不合并', project_id: 'fixture-project' }, identity())
  t2 = h.engine.saveTaskPlan(t2.task.id, {
    expected_version: t2.task.version,
    steps: [{ id: 'old-step', role: 'executor', agent_id: 'executor', title: '旧计划', acceptance: '验证', depends_on: [] }],
    execution: { runtime: 'agent_profiles', working_directory: 'C:\\Projects\\qq-combined', tools: ['native'], external_data: '无', network_access: true, max_workers: 1 },
  }, identity())
  const staleEnvelopeId = t2.envelope!.id
  t2 = h.engine.saveTaskPlan(t2.task.id, {
    expected_version: t2.task.version,
    steps: [{ id: 'new-step', role: 'executor', agent_id: 'executor', title: '新计划', acceptance: '新验证', depends_on: [] }],
  }, identity())
  const rawGroup = h.store.cluster.groups.get(t2.task.id)!
  rawGroup.envelope_id = staleEnvelopeId
  h.store.cluster.groups.save(rawGroup)

  h.bridge.reconcile(); await qqIdle(h)
  const planCard2 = h.bridge.delivery.list().find(row => row.approval_id && row.target?.id === t2.task.id)!
  expect(planCard2.text).toContain('待确认：任务计划')
  expect(planCard2.text).toContain('确认计划后仍需单独确认执行范围')
  expect(planCard2.text).not.toContain('同时确认计划、执行范围与执行者配置')
  expect(planCard2.text).not.toContain('配置版本：3')
  expect(h.store.get<{ request: { body: Record<string, unknown> } }>('qq-approval:' + planCard2.approval_id!)?.request.body.execution_hash).toBeUndefined()

  h.bridge.receive(event('允许 ' + planCard2.approval_id!)); await qqIdle(h)
  const afterPlan2 = h.engine.taskGroup(t2.task.id, 'local-owner')
  expect(afterPlan2.approvals).toHaveLength(1)
  expect(afterPlan2.approvals[0]).toMatchObject({ stage: 'plan', decision: 'approve', target_hash: t2.plan!.hash })
  expect(afterPlan2.grant).toBeUndefined()
  expect(afterPlan2.task.stage).toBe('awaiting_execution_approval')
  expect(() => h.engine.approveTaskStage(t2.task.id, { expected_version: afterPlan2.task.version,
    stage: 'execution', target_hash: afterPlan2.envelope!.hash, decision: 'approve' }, identity())).toThrow('旧计划')
  expect(h.engine.taskGroup(t2.task.id, 'local-owner').grant).toBeUndefined()
})
