/** Real Store/inboxes/approval domains with an isolated QQ wire; no real account or model. */
import { afterEach, expect, it, vi } from 'vitest'
import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'
import { QQBridge } from '../src/cluster/qq-bridge.ts'
import { QQApiError } from '../src/cluster/qq-bot.ts'
import { QQDeliveryQueue, qqDeliveries, qqParts } from '../src/cluster/qq-delivery.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { Store } from '../src/app/store.ts'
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
const event = (text: string, id = crypto.randomUUID(), user = 'owner-openid', ext?: string[]): QQEvent => ({ id, type: 'C2C_MESSAGE_CREATE', data: { id, author: { user_openid: user }, content: text, message_scene: { ext } } })
const reply: Reasoner = { run: async (_role, input) => ({ thread_id: 'thread', turn_id: crypto.randomUUID(), output: JSON.parse(input).purpose === 'task_message'
  ? { reply: '完整答复', forward: null } : { title: '测试聊天', reply: '完整答复' } }) }
function host(reasoner = reply) {
  const h = clusterHost(reasoner), effects = new Effects(h.store, new HealthBoard())
  const secretFile = join(dirname(h.store.path), '.env.local')
  const bridge = new QQBridge(h.store, h.engine, h.orchestrator, effects, secretFile)
  const send = vi.fn(async () => ({ id: crypto.randomUUID(), ref_idx: crypto.randomUUID() }))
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
async function settle(h: ReturnType<typeof host>, id: string) {
  await vi.waitFor(() => expect(h.orchestrator.conversations.page(id, 'local-owner').messages.at(-1)?.state).toBe('replied'))
  h.bridge.reconcile(); await h.effects.idle('qq_send')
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
  h.bridge.reconcile(); await h.effects.idle('qq_send')
  const inbound = h.store.keys('qq-inbound:').map(key => h.store.get<{ external_id: string; message_id: string; handled?: boolean; id: string }>(key)!).find(row => row.external_id === input.data.id)!
  expect(h.orchestrator.conversations.page(a.id, 'local-owner').messages.find(row => row.text === '网页长任务')!.state).toBe('running')
  expect(getOutputInput(h.store, a.id, inbound.message_id)!.state).toBe('answered')
  expect(inbound.handled).toBe(true)
  expect(h.bridge.delivery.list().filter(row => row.inbound_id === inbound.id).map(row => row.text)).toEqual(['你好。'])
  h.choose(b.id); finish()
  await vi.waitFor(() => expect(h.orchestrator.conversations.page(a.id, 'local-owner').messages.find(row => row.text === '网页长任务')!.state).toBe('replied'))
  h.bridge.reconcile(); await h.effects.idle('qq_send')
  expect(h.bridge.delivery.list().filter(row => row.inbound_id === inbound.id).map(row => row.text)).toEqual(['你好。'])
  expect(h.bridge.binding()?.target?.id).toBe(b.id)
})

it('retains sent, unknown and pending QQ chunks independently and retries only the explicitly confirmed unknown chunk', async () => {
  const h = host(), binding = h.bind(); await h.effects.idle('qq_send'); h.send.mockClear()
  const firstId = crypto.randomUUID()
  h.send.mockResolvedValueOnce({ id: firstId, ref_idx: crypto.randomUUID() }).mockRejectedValueOnce(new QQApiError(0, 0, true))
  const row = h.bridge.delivery.enqueue({ id: 'chunked-visible', app_id: binding.app_id, user: binding.user, generation: binding.generation, text: '段'.repeat(4000) })
  await h.effects.idle('qq_send')
  const uncertain = h.bridge.delivery.list().find(item => item.id === row.id)!
  expect(uncertain.parts.map(part => part.state)).toEqual(['sent', 'unknown', 'pending'])
  expect(uncertain.parts.map(part => part.id)).toEqual(['chunked-visible:part:0', 'chunked-visible:part:1', 'chunked-visible:part:2'])
  expect(h.send).toHaveBeenCalledTimes(2)
  expect(() => h.bridge.delivery.resend(row.id, false)).toThrow('明确确认')
  h.bridge.delivery.resend(row.id, true); await h.effects.idle('qq_send')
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
  h.bridge.reconcile(); await h.effects.idle('qq_send')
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
  h.send.mockRejectedValueOnce(new QQApiError(400, 40034090)); enqueue('markdown-denied'); await h.effects.idle('qq_send')
  expect(h.send.mock.calls.map(call => (call as unknown[])[5])).toEqual([true, false])
  expect(h.bridge.delivery.list().find(row => row.id === 'markdown-denied')?.parts[0]).toMatchObject({ format: 'text', state: 'sent', fallback_error: expect.stringContaining('40034090') })
  expect(h.bridge.status().capabilities.markdown).toBe('unavailable')
  h.send.mockClear(); enqueue('after-denial'); await h.effects.idle('qq_send')
  expect(h.send.mock.calls.map(call => (call as unknown[])[5])).toEqual([false])
})
it('removes rejected buttons before trying Markdown, then text only if Markdown itself is explicitly denied', async () => {
  const h = host(), bound = h.bind(); await h.effects.idle(); h.send.mockClear()
  h.send.mockRejectedValueOnce(new QQApiError(400, 40034029)).mockRejectedValueOnce(new QQApiError(400, 40034090))
  h.bridge.delivery.enqueue({ id: 'two-rejections', app_id: bound.app_id, user: bound.user, generation: bound.generation, text: '**菜单**', buttons: [{ label: '选择', token: 'opaque' }] })
  await h.effects.idle('qq_send')
  expect(h.send.mock.calls.map(call => (call as unknown[])[5])).toEqual([true, true, false])
  const part = h.bridge.delivery.list().find(row => row.id === 'two-rejections')!.parts[0]!
  expect(part).toMatchObject({ format: 'text', state: 'sent' }); expect(part.fallback_error).toContain('40034029'); expect(part.fallback_error).toContain('40034090')
})
it('never falls back or resends a Markdown reply after an unknown result or unrelated business rejection', async () => {
  const h = host(), bound = h.bind(); await h.effects.idle(); h.send.mockClear()
  for (const [id, error, state] of [['unknown-markdown', new QQApiError(0, 0, true), 'unknown'], ['unrelated-markdown', new QQApiError(400, 12345), 'failed']] as const) {
    h.send.mockRejectedValueOnce(error)
    h.bridge.delivery.enqueue({ id, app_id: bound.app_id, user: bound.user, generation: bound.generation, text: '**加粗**' })
    await h.effects.idle('qq_send')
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
  await h.effects.idle('qq_send')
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
  await h.effects.idle('qq_send')
  expect(card).toBeTruthy(); bridge.receive(event('允许 ' + card.approval_id)); bridge.receive(event('允许 ' + card.approval_id))
  await vi.waitFor(() => expect(h.engine.taskGroup(detail.task.id, 'local-owner').native_requests?.[0]?.state).toBe('answered'))
})
it('answers ordinary-chat questions by ID and preserves pending handles on transaction rollback', async () => {
  const h = host(); h.bind(); const chat = h.chat('工具问题'); await settle(h, chat.id)
  const abort = new AbortController(), session = await h.orchestrator.conversations.tools.session(chat.id, 'question-message', 'local-owner', 'fixture-project', 'ask', abort.signal)
  const result = session.request!('item/tool/requestUserInput', { questions: [{ id: 'color', question: '颜色？' }, { id: 'size', question: '大小？' }] })
  h.bridge.reconcile(); const card = h.bridge.delivery.list().find(row => row.approval_id && row.text.includes('color'))!
  await h.effects.idle('qq_send')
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
  h.bridge.reconcile(); await h.effects.idle('qq_send')
  const card = h.bridge.delivery.list().find(row => row.approval_id)!
  expect(card.buttons).toBeUndefined(); expect(card.text).toContain('网页完整审阅')
  h.bridge.receive(event('允许 ' + card.approval_id))
  const request = h.orchestrator.conversations.tools.state(chat.id).requests.at(-1)!
  expect(request.state).toBe('pending'); h.orchestrator.conversations.tools.release('long-message'); await response
})

it('shows long plans one semantic page at a time and exposes allow only on the final delivered page', async () => {
  const h = host(); h.bind(); await h.effects.idle('qq_send')
  let detail = h.engine.createTaskGroup({ title: '长计划', goal: '完整阅读再批准' }, identity())
  detail = h.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: Array.from({ length: 5 }, (_, i) => ({
    id: 'step-' + i, role: 'analyst', title: '核对第 ' + (i + 1) + ' 项', acceptance: '核对来源、数据、单位和实际结果。'.repeat(40), depends_on: [],
  })) }, identity())
  h.bridge.reconcile(); await h.effects.idle('qq_send')
  const first = h.bridge.delivery.list().find(row => row.approval_id)!, code = first.approval_id!
  const action = h.store.get<{ pages: string[] }>('qq-approval:' + code)!
  expect(action.pages.length).toBeGreaterThan(1)
  expect(first.parts).toHaveLength(1); expect(first.buttons?.map(button => button.label)).toEqual(['查看详情'])
  expect(first.text).not.toContain('允许本次：'); expect(first.text).not.toMatch(/generated_by|thread_id|"acceptance"/)
  h.bridge.receive(event(`查看审批 ${code} ${action.pages.length}`)); await h.effects.idle('qq_send')
  expect(h.bridge.delivery.list().filter(row => row.approval_id === code)).toHaveLength(1)
  for (let page = 2; page <= action.pages.length; page++) {
    h.bridge.receive(event('允许 ' + code))
    expect(h.engine.taskGroup(detail.task.id, 'local-owner').approvals).toHaveLength(0)
    h.bridge.receive(event(`查看审批 ${code} ${page}`)); await h.effects.idle('qq_send')
    const row = h.store.get(qqDeliveries(`approval:${code}:page:${page}`))!
    expect(row.state).toBe('sent'); expect(row.parts).toHaveLength(1)
    expect(row.text).toContain(`第 ${page} / ${action.pages.length} 页`)
    expect(Array.from(row.text).length).toBeLessThanOrEqual(1800)
    expect(row.buttons?.some(button => button.label === '允许本次')).toBe(page === action.pages.length)
  }
  h.bridge.receive(event('允许 ' + code)); h.bridge.receive(event('允许 ' + code))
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
  const run = vi.fn(reply.run), h = host({ run }); h.bind(); await h.effects.idle('qq_send')
  let detail = h.engine.createTaskGroup({ title: '未知投递', goal: '保留未知结果' }, identity())
  detail = h.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: Array.from({ length: 4 }, (_, i) => ({
    id: 'step-' + i, role: 'analyst', title: '步骤 ' + (i + 1), acceptance: '完整核对来源与数据。'.repeat(65), depends_on: [],
  })) }, identity())
  h.bridge.reconcile(); await h.effects.idle('qq_send')
  const code = h.bridge.delivery.list().find(row => row.approval_id)!.approval_id!
  h.send.mockRejectedValueOnce(new QQApiError(0, 0, true))
  h.bridge.receive(event(`查看审批 ${code} 2`)); await h.effects.idle('qq_send')
  expect(h.store.get(qqDeliveries(`approval:${code}:page:2`))?.state).toBe('unknown')
  h.bridge.receive(event(`查看审批 ${code} 3`)); h.bridge.receive(event('允许 ' + code)); await h.effects.idle('qq_send')
  expect(h.store.get(qqDeliveries(`approval:${code}:page:3`))).toBeUndefined()
  expect(h.engine.taskGroup(detail.task.id, 'local-owner').approvals).toHaveLength(0)
  expect(h.store.get(qqDeliveries(`approval:${code}:page:2`))?.parts[0]?.attempts).toBe(1)
  expect(run).not.toHaveBeenCalled()
})

it('permits refusal of a web-only command and refuses to redisplay a completed approval', async () => {
  const h = host(); h.bind(); const chat = h.chat('拒绝长命令'); await settle(h, chat.id)
  const session = await h.orchestrator.conversations.tools.session(chat.id, 'refuse-long', 'local-owner', 'fixture-project', 'ask', new AbortController().signal)
  const response = session.request!('item/commandExecution/requestApproval', { command: 'x'.repeat(7500) })
  h.bridge.reconcile(); await h.effects.idle('qq_send')
  const code = h.bridge.delivery.list().find(row => row.approval_id)!.approval_id!
  h.bridge.receive(event('拒绝 ' + code)); expect(await response).toEqual({ decision: 'decline' })
  const before = h.bridge.delivery.list().filter(row => row.approval_id).length
  h.bridge.receive(event(`查看审批 ${code} 1`)); await h.effects.idle('qq_send')
  expect(h.bridge.delivery.list().filter(row => row.approval_id)).toHaveLength(before)
})

it('invalidates old page commands and approval when the task plan changes', async () => {
  const h = host(); h.bind(); await h.effects.idle('qq_send')
  let detail = h.engine.createTaskGroup({ title: '版本变化', goal: '审批绑定计划版本' }, identity())
  detail = h.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: Array.from({ length: 3 }, (_, i) => ({
    id: 'old-' + i, role: 'analyst', title: '旧步骤 ' + i, acceptance: '完整核对数据和来源。'.repeat(65), depends_on: [],
  })) }, identity())
  h.bridge.reconcile(); await h.effects.idle('qq_send')
  const code = h.bridge.delivery.list().find(row => row.approval_id)!.approval_id!
  h.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: [{ id: 'new', role: 'analyst', title: '新步骤', acceptance: '重新核对', depends_on: [] }] }, identity())
  h.bridge.reconcile(); h.bridge.receive(event(`查看审批 ${code} 2`)); h.bridge.receive(event('允许 ' + code)); await h.effects.idle('qq_send')
  expect(h.store.get(qqDeliveries(`approval:${code}:page:2`))).toBeUndefined()
  expect(h.engine.taskGroup(detail.task.id, 'local-owner').approvals).toHaveLength(0)
  expect(h.store.get<{ state: string }>('qq-approval:' + code)?.state).toBe('expired')
})
