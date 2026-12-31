/** Real persistence and HTTP tests for chats that never enter the task state machine. */
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { assistantMessages, getOutputInput } from '../src/cluster/assistant-messages.ts'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import { clusterHost } from './fixtures/cluster.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { GuidanceInbox, guidanceAccepted } from '../src/executor/adapters/guidance-inbox.ts'
let host: ReturnType<typeof clusterHost>
afterEach(() => host?.close())
const headers = (key: string = crypto.randomUUID()) => ({ 'idempotency-key': key })
const reply = (text = '已记住 0 是实测值。') => ({ thread_id: 'chat-thread', turn_id: 'chat-turn', output: { title: '数值讨论', reply: text } })
it('keeps an offline follow-up out of online steering and carries the restriction into a linked room', async () => {
  let finish!: () => void
  const steer = vi.fn(async (_text: string) => guidanceAccepted)
  const run = vi.fn<Reasoner['run']>(async (_role, text, _schema, _signal, _config, _session, observe) => {
    const context = JSON.parse(text)
    if (context.purpose === 'meeting') return { ...reply(), output: { text: '只用已有信息', next: 'done', draft: '' } }
    if (context.goal === '第一条') {
      observe?.({ thread_id: 'live', turn_id: 'original', delivery: 'native', steer })
      await new Promise<void>(resolve => { finish = resolve })
      observe?.(undefined)
    }
    return reply()
  })
  host = clusterHost({ supportsSteering: true, run })
  const project_id = 'fixture-project', actor = 'local-owner'
  const first = await host.request('POST', 'conversations', { text: '第一条', project_id }, headers())
  const id = first.body.conversation.id
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const next = await host.request('POST', `conversations/${id}/messages`, { text: '禁网跟进', network_access: false }, headers())
  const message = next.body.messages.at(-1)
  expect(message.state).toBe('queued')
  const target = host.orchestrator.conversations.page(id, actor).guidance!.targets.find(t => t.available)!
  const result = await host.request('POST', `conversations/${id}/messages/${message.id}/steer`, { target_id: target.id }, headers())
  expect(result.status).toBe(409)
  expect(steer).not.toHaveBeenCalled()
  finish()
  await settled(id)
  expect(run.mock.calls[1]![5]?.network_access).toBe(false)
  expect(host.orchestrator.meetings.preview(project_id, actor, id).public_web.available).toBe(false)
  const room = await host.request('POST', 'meetings', { project_id, text: '继续讨论', conversation_id: id }, headers())
  await vi.waitFor(() => expect(host.orchestrator.meetings.get(room.body.id, actor).state).toBe('idle'))
  expect(JSON.parse(run.mock.calls.at(-1)![1]).network_access).toBe(false)
  expect(JSON.stringify(run.mock.calls.at(-1)![2])).not.toContain('planning_web_search')
})
it('automatically steers a running chat while explicit queue messages wait for their own turn', async () => {
  let finish!: () => void
  const steer = vi.fn(async (_text: string) => guidanceAccepted)
  const run = vi.fn<Reasoner['run']>(async (_role, text, _schema, _signal, config, _session, observe) => {
    if (JSON.parse(text).goal === '多步任务') {
      expect(config?.visible_output).toBeUndefined()
      expect(JSON.stringify([text, _schema, config?.context_protocol])).not.toMatch(/emit_user_message|agents-message/)
      observe?.({ thread_id: 'live', turn_id: 'original', delivery: 'native', steer })
      await new Promise<void>(resolve => { finish = resolve }); observe?.(undefined)
    }
    return reply()
  })
  host = clusterHost({ supportsSteering: true, capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false }, run })
  const first = await host.request('POST', 'conversations', { text: '多步任务' }, headers()), id = first.body.conversation.id
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const guidance = '立即调整\n[AGENTS input_id=literal;] 是用户原文'
  await host.request('POST', `conversations/${id}/messages`, { text: guidance }, headers())
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[1]).toMatchObject({ state: 'steered', steering: { state: 'delivered' }, steered_into: first.body.messages[0].id }))
  await host.request('POST', `conversations/${id}/messages`, { text: '下轮再做', delivery: 'queue' }, headers())
  expect(run).toHaveBeenCalledTimes(1); expect(steer).toHaveBeenCalledOnce()
  expect(steer.mock.calls[0]![0]).toBe(guidance)
  finish(); await settled(id)
  expect(run).toHaveBeenCalledTimes(2); expect(JSON.parse(run.mock.calls[1]![1]).goal).toBe('下轮再做')
})
it.each([true, false])('updates the original timed-out guidance once, without replay or ending the chat (queued %s)', async queued => {
  const release = Promise.withResolvers<void>(), late = Promise.withResolvers<typeof guidanceAccepted>()
  const timeout = { state: 'unknown' as const, code: 'receipt_lost', message: '接收结果未知', timed_out_at: new Date(Date.now() + 90_000).toISOString() }
  const steer = vi.fn(async () => queued
    ? { state: 'queued' as const, code: 'sent', message: 'waiting', confirmation: Promise.resolve(timeout), late_confirmation: late.promise }
    : { ...timeout, late_confirmation: late.promise })
  const run = vi.fn<Reasoner['run']>(async (_role, _input, _schema, _signal, _config, _session, observe) => {
    observe?.({ thread_id: 'live', turn_id: 'original', delivery: 'native', steer })
    await release.promise
    observe?.(undefined)
    return reply()
  })
  host = clusterHost({ supportsSteering: true, capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false }, run })
  const first = await host.request('POST', 'conversations', { text: '原任务' }, headers()), id = first.body.conversation.id
  const page = () => host.orchestrator.conversations.page(id, 'local-owner')
  await vi.waitFor(() => expect(page().guidance?.targets.some(t => t.available)).toBe(true))
  await host.request('POST', `conversations/${id}/messages`, { text: '补充', delivery: 'steer' }, headers())
  await vi.waitFor(() => expect(page().messages[1]).toMatchObject({ state: 'unknown', failed_at: timeout.timed_out_at,
    steering: { state: 'unknown', updated_at: timeout.timed_out_at } }))
  const row = page().messages[1]!
  expect(getOutputInput(host.store, id, row.id)).toMatchObject({ state: 'waiting', receipt: 'unknown' })
  expect(page().messages[0]!.state).toBe('running')
  expect(JSON.stringify(page().guidance?.receipts)).not.toContain('confirmation')
  late.resolve(guidanceAccepted)
  await vi.waitFor(() => expect(page().messages[1]).toMatchObject({ state: 'steered',
    steering: { id: row.steering!.id, state: 'delivered', late: true, timed_out_at: timeout.timed_out_at } }))
  expect(page().messages[1]!.error).toBeUndefined()
  expect(page().messages[1]!.failed_at).toBeUndefined()
  expect(getOutputInput(host.store, id, row.id)?.receipt).toBe('delivered')
  release.resolve()
  await vi.waitFor(() => expect(page().messages[0]!.state).toBe('replied'))
  expect(page().messages[1]!.state).toBe('steered')
  expect(run).toHaveBeenCalledOnce()
  expect(steer).toHaveBeenCalledOnce()
})

it('keeps deferred steering rejection in its original queue position and never retries an unknown receipt', async () => {
  const inbox = new GuidanceInbox()
  let finish!: () => void, unknown = false
  const steer = vi.fn(async (text: string) => unknown ? { state: 'unknown' as const, code: 'lost', message: 'lost acknowledgement' } : inbox.enqueue(text))
  const run = vi.fn<Reasoner['run']>(async (_role, text, _schema, _signal, _config, _session, observe) => {
    if (JSON.parse(text).goal === '原请求') {
      observe?.({ thread_id: 'live', turn_id: 'original', steer }); await new Promise<void>(resolve => { finish = resolve })
    }
    return reply()
  })
  host = clusterHost({ supportsSteering: true, run })
  const first = await host.request('POST', 'conversations', { text: '原请求' }, headers()), id = first.body.conversation.id
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const a = await host.request('POST', `conversations/${id}/messages`, { text: '被拒绝的跟进' }, headers()), mid = a.body.messages.at(-1).id
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[1]?.state).toBe('steered'))
  const before = host.store.db.prepare('SELECT seq FROM effect WHERE kind=? AND key=?').get('conversation_message', mid)!.seq
  await host.request('POST', `conversations/${id}/messages`, { text: '后面的排队', delivery: 'queue' }, headers())
  inbox.close()
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[1]?.state).toBe('queued'))
  expect(host.store.db.prepare('SELECT seq FROM effect WHERE kind=? AND key=?').get('conversation_message', mid)!.seq).toBe(before)
  unknown = true
  await host.request('POST', `conversations/${id}/messages`, { text: '不能重发', delivery: 'steer' }, headers())
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages.at(-1)).toMatchObject({ state: 'unknown', steering: { state: 'unknown' } }))
  finish()
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3))
  expect(run.mock.calls.map(call => JSON.parse(call[1]).goal)).toEqual(['原请求', '被拒绝的跟进', '后面的排队'])
  expect(steer).toHaveBeenCalledTimes(2)
})
it('guides an ordinary chat once, updates its confirmation and withdraws unsent text without creating tasks', async () => {
  const inbox = new GuidanceInbox()
  let finish!: () => void
  const steer = vi.fn(async (text: string) => inbox.enqueue(text))
  const run = vi.fn<Reasoner['run']>(async (_role, text, _schema, signal, config, _session, observe) => {
    if (JSON.parse(text).goal === '原聊天') {
      observe?.({ thread_id: 'original-chat', turn_id: 'original-turn', delivery: 'next_step', steer: async (value) => {
        const result = await steer(value)
        const id = /\[AGENTS input_id=([^;]+);/.exec(value)?.[1]
        if (id) void result.confirmation?.then(final => {
          if (final.state === 'delivered') config?.visible_output?.emit({ action: 'emit_user_message', id: 'ans-' + id, reply_to_input_id: id, text: '已补充。', completes_input: true })
        })
        return result
      } })
      await new Promise<void>(resolve => { finish = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
      observe?.(undefined)
    }
    return reply()
  })
  host = clusterHost({ supportsSteering: true, run })
  const first = await host.request('POST', 'conversations', { text: '原聊天' }, headers()), id = first.body.conversation.id
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const second = await host.request('POST', `conversations/${id}/messages`, { text: '补充要求', delivery: 'queue' }, headers()), message = second.body.messages.at(-1)
  const third = await host.request('POST', `conversations/${id}/messages`, { text: '删除的草稿', delivery: 'queue' }, headers()), withdrawn = third.body.messages.at(-1)
  const target = host.orchestrator.conversations.page(id, 'local-owner').guidance!.targets.find(target => target.available)!
  const path = `conversations/${id}/messages/${message.id}/steer`, key = headers('guide-once')
  const [a, b] = await Promise.all([host.request('POST', path, { target_id: target.id }, key), host.request('POST', path, { target_id: target.id }, key)])
  expect(a).toEqual(b); expect(a.body).toMatchObject({ state: 'steered', steering: { state: 'queued' } })
  expect(steer).toHaveBeenCalledOnce()
  for (const input of inbox.take()) input.confirm(guidanceAccepted)
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[1]?.steering?.state).toBe('delivered'))
  expect((await host.request('POST', path, { target_id: target.id }, key)).body.steering.state).toBe('delivered')
  expect((await host.request('POST', path, { target_id: 'changed' }, key)).status).toBe(409)
  expect((await host.request('POST', `conversations/${id}/messages/${withdrawn.id}/withdraw`, {}, headers())).body.state).toBe('withdrawn')
  finish()
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('replied'))
  await host.request('POST', `conversations/${id}/messages`, { text: '下一轮' }, headers()); await settled(id)
  const context = JSON.parse(run.mock.calls[1]![1])
  // The mock steered original-chat but resumed chat-thread. That thread never saw either row.
  expect(context.conversation).toEqual([{ role: 'user', text: '补充要求' }, { role: 'assistant', text: '已补充。' }])
  expect(context.native_context_delta.reset_results).toBe(true)
  expect(run.mock.calls[1]![5]?.resumed_thread).toBe('chat-thread')
  expect(JSON.stringify(host.orchestrator.conversations.page(id, 'local-owner').messages)).toContain('补充要求')
  expect(run).toHaveBeenCalledTimes(2); expect(host.store.cluster.groups.list()).toEqual([])
})
it('rejects another chat recipient and cancels queued ordinary-chat messages without redirecting them', async () => {
  const finishes: (() => void)[] = [], steer = vi.fn(async () => guidanceAccepted)
  host = clusterHost({ supportsSteering: true, run: async (_role, _text, _schema, signal, _config, _session, observe) => {
    observe?.({ thread_id: crypto.randomUUID(), turn_id: 'same-call', steer })
    await new Promise<void>(resolve => { finishes.push(resolve); signal.addEventListener('abort', () => resolve(), { once: true }) }); return reply()
  } })
  const a = await host.request('POST', 'conversations', { text: '甲' }, headers()), aid = a.body.conversation.id
  const b = await host.request('POST', 'conversations', { text: '乙' }, headers()), bid = b.body.conversation.id
  await vi.waitFor(() => expect(finishes).toHaveLength(2))
  const pending = await host.request('POST', `conversations/${aid}/messages`, { text: '只能留在甲', delivery: 'queue' }, headers()), message = pending.body.messages.at(-1)
  const target = host.orchestrator.conversations.page(bid, 'local-owner').guidance!.targets[0]!
  expect((await host.request('POST', `conversations/${aid}/messages/${message.id}/steer`, { target_id: target.id }, headers())).body).toMatchObject({ state: 'queued', steering: { state: 'rejected' } })
  expect(steer).not.toHaveBeenCalled()
  await host.request('POST', `conversations/${aid}/stop`, {}, headers()); await host.request('POST', `conversations/${bid}/stop`, {}, headers())
  for (const finish of finishes) finish()
  expect(host.orchestrator.conversations.page(aid, 'local-owner').messages.map(message => message.state)).toEqual(['cancelled', 'cancelled'])
})
it('retires the original steering handle when a second turn starts inside one adapter invocation', async () => {
  const steer = vi.fn(async () => guidanceAccepted)
  let rotate!: () => void, finish!: () => void
  host = clusterHost({ supportsSteering: true, run: async (_role, _input, _schema, signal, _config, _session, observe) => {
    observe?.({ thread_id: 'chat-thread', turn_id: 'first', steer })
    await new Promise<void>(resolve => { rotate = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    observe?.(undefined)
    observe?.({ thread_id: 'chat-thread', turn_id: 'second', steer })
    await new Promise<void>(resolve => { finish = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    return reply()
  } })
  const first = await host.request('POST', 'conversations', { text: 'original' }, headers()), id = first.body.conversation.id
  const current = () => host.orchestrator.conversations.page(id, 'local-owner').guidance!.targets[0]!
  await vi.waitFor(() => expect(current()?.turn_id).toBe('first'))
  const old = current().id
  rotate()
  await vi.waitFor(() => expect(current()?.turn_id).toBe('second'))
  expect(current().id).not.toBe(old)
  const queued = await host.request('POST', 'conversations/' + id + '/messages', { text: 'first only', delivery: 'queue' }, headers())
  const attempt = await host.request('POST', 'conversations/' + id + '/messages/' + queued.body.messages.at(-1).id + '/steer', { target_id: old }, headers())
  expect(attempt.body.steering).toMatchObject({ state: 'rejected', code: 'turn_ended' })
  expect(steer).not.toHaveBeenCalled()
  await host.request('POST', 'conversations/' + id + '/messages/' + queued.body.messages.at(-1).id + '/withdraw', {}, headers())
  finish()
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('replied'))
})
async function settled(id: string) {
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages.at(-1)?.state).toBe('replied'))
  return host.orchestrator.conversations.page(id, 'local-owner')
}
it('continues an API chat past 180k and can retrieve an older original without mixing in other chats', async ({ onTestFinished }) => {
  const run = vi.spyOn(ProviderReasoner.prototype, 'run').mockImplementation(async (_role, input) => {
    const packet = JSON.parse(input)
    if (packet.goal === '回查' && !packet.history_results.length) {
      return { ...reply(), output: { action: 'read_chat_history', index: 0, offset: 0, query: '检索目标' } }
    }
    return reply('收到')
  })
  onTestFinished(() => { run.mockRestore() })
  host = clusterHost(undefined, false)
  const config = new ClusterSettings(host.store).read()
  config.agents.find(a => a.id === 'orchestrator')!.runtime = 'provider_api'
  host.store.set('cluster-configuration', config)
  const other = await host.request('POST', 'conversations', { text: '检索目标-其他聊天' }, headers())
  await settled(other.body.conversation.id)
  const first = await host.request('POST', 'conversations', { text: 'a'.repeat(16000) }, headers())
  const id = first.body.conversation.id
  await settled(id)
  for (let i = 1; i < 12; i++) {
    const text = (i === 3 ? '检索目标-本聊天' : String(i)).padEnd(16000, 'x')
    await host.request('POST', `conversations/${id}/messages`, { text }, headers())
    await settled(id)
  }
  await host.request('POST', `conversations/${id}/messages`, { text: '回查' }, headers())
  const page = await settled(id)
  expect(page.messages[3]!.text).toHaveLength(16000)
  const last = run.mock.calls.at(-1)!
  expect(last[1].length).toBeLessThan(24000)
  expect(last[1]).not.toContain('其他聊天')
  expect(JSON.parse(last[1])).toMatchObject({ goal: '回查', conversation_archive: { count: 23 },
    history_results: [{ result: { index: 6, offset: 0, content: expect.stringContaining('检索目标-本聊天'), next_offset: 4000 } }] })
  expect(JSON.stringify(last[2])).toContain('read_chat_history')
  expect(JSON.stringify(run.mock.calls[1]![2])).not.toContain('read_chat_history')
})
it('uses current chat rules across resume, SQLite reopen, permission changes and legacy conversations', async () => {
  const run = vi.fn<Reasoner['run']>(async () => reply())
  host = clusterHost({ run }, false)
  const settings = new ClusterSettings(host.store)
  async function change(md: string, ids: string[]) {
    const { id, version, ...old } = settings.agents().find(a => a.id === 'orchestrator')!
    expect((await host.request('PUT', 'agent-profiles/' + id, { ...old, agent_md: md, skill_ids: ids,
      expected_version: version }, headers())).status).toBe(200)
  }
  const skill = await host.request('POST', 'project-skills', { name: 'frozen', description: 'sample', content: 'original skill', expected_version: 0 }, headers())
  await change('original md', [skill.body.id])
  const first = await host.request('POST', 'conversations', { text: 'first', permission_mode: 'ask' }, headers())
  const id = first.body.conversation.id
  await settled(id)
  const blank = host.orchestrator.conversations.create({}, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  expect(blank.messages).toEqual([])
  expect(host.store.keys('cluster-chat-rules:')).toEqual([])
  const snapshotKey = 'cluster-chat-rules:' + id + ':master'
  const snapshot = { agent_md: 'obsolete md', skill_ids: [skill.body.id], skills: run.mock.calls[0]![4]!.agent.skills }
  host.store.set(snapshotKey, snapshot)
  await host.request('DELETE', 'project-skills/' + skill.body.id, { expected_version: 1 }, headers())
  await change('replacement md', [settings.skills().items[0]!.id])
  await host.request('POST', 'conversations/' + id + '/messages', { text: 'resume', permission_mode: 'ask' }, headers())
  await settled(id)
  const frozen = run.mock.calls[0]![4]!.agent
  expect(frozen.skills.map(s => s.content)).toEqual(['original skill'])
  const updated = settings.resolveAgentSkills(settings.agents().find(a => a.id === 'orchestrator')!)
  expect(run.mock.calls[1]![5]?.resumed_thread).toBeUndefined()
  expect(run.mock.calls[1]![4]?.agent).toEqual(updated)
  expect(JSON.parse(run.mock.calls[1]![1]).conversation).toContainEqual(expect.objectContaining({ text: 'first' }))
  const reopened = new Store(host.store.path)
  try {
    const cfg = settings.reasoning(settings.agents().find(a => a.id === 'orchestrator')!)
    await persistentReasoner(reopened, id + ':master', { run }).run('orchestrator', '{}', {}, new AbortController().signal,
      { ...cfg, prompt_purpose: 'chat' }, { ...run.mock.calls[0]![5]!, event: vi.fn(), permission_mode: 'auto' })
    expect(run.mock.calls[2]![4]?.agent).toEqual(updated)
    expect(run.mock.calls[2]![5]).toMatchObject({ permission_mode: 'auto', no_subagents: true, resumed_thread: undefined })
    expect(reopened.get(snapshotKey)).toEqual(snapshot)
    expect(reopened.keys('cluster-chat-rules:')).toEqual([snapshotKey])
  } finally { reopened.close() }
  const next = await host.request('POST', 'conversations', { text: 'new' }, headers())
  await settled(next.body.conversation.id)
  expect(run.mock.calls[3]![4]?.agent.agent_md).toBe('replacement md')
  expect(run.mock.calls[3]![4]?.agent.skills.map(s => s.id)).toEqual([settings.skills().items[0]!.id])
  host.store.delete(snapshotKey)
  await host.request('POST', 'conversations/' + id + '/messages', { text: 'legacy', permission_mode: 'ask' }, headers())
  await settled(id)
  expect(run.mock.calls[4]![4]?.agent).toEqual(updated)
  expect(run.mock.calls[4]![5]).toMatchObject({ resumed_thread: 'chat-thread', no_subagents: true, permission_mode: 'ask' })
  await host.request('POST', 'conversations/' + blank.conversation.id + '/messages', { text: 'first after change' }, headers())
  await settled(blank.conversation.id)
  expect(run.mock.calls[5]![4]?.agent).toEqual(updated)
  expect(host.store.keys('cluster-chat-rules:')).toEqual([])
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages.map(m => m.text)).toEqual(['first', 'resume', 'legacy'])
  expect(JSON.stringify(run.mock.calls.slice(1).map(call => [call[1], call[4]?.agent]))).not.toMatch(/obsolete md|original skill/)
})
it('saves a chat, continues it with exact originals, reopens it and creates no tasks, grants or planning jobs', async () => {
  const run = vi.fn<Reasoner['run']>(async () => reply())
  host = clusterHost({ run }, false)
  const first = await host.request('POST', 'conversations', { text: '0 是实测值；null 表示未测试。' }, headers('first'))
  expect(first.status).toBe(200)
  const id = first.body.conversation.id
  await settled(id)
  await host.request('POST', `conversations/${id}/messages`, { text: '请复述区别' }, headers())
  const page = await settled(id)
  expect(page.messages).toHaveLength(2)
  expect(run.mock.calls[1]![5]?.resumed_thread).toBe('chat-thread')
  expect(page.messages[0]).toMatchObject({ text: '0 是实测值；null 表示未测试。', reply: '已记住 0 是实测值。' })
  expect(run.mock.calls[1]![4]?.mode).toBe('agent')
  expect(host.store.cluster.groups.list()).toEqual([])
  expect(host.store.memory.jobs.list()).toEqual([])
  expect(host.store.tickets.list()).toEqual([])
  expect(page.conversation).not.toHaveProperty('stage')
  const reopened = new Store(host.store.path)
  try {
    expect(reopened.get('master-chat:' + id)).toEqual(page.conversation)
    expect(reopened.keys('master-chat-message:' + id + ':')).toHaveLength(2)
  } finally { reopened.close() }
})
it('keeps request replays idempotent and rejects changed text, missing keys and cross-origin writes', async () => {
  host = clusterHost()
  const body = { text: '同一条消息' }, first = await host.request('POST', 'conversations', body, headers('same'))
  await settled(first.body.conversation.id)
  expect((await host.request('POST', 'conversations', body, headers('same'))).body.conversation.id).toBe(first.body.conversation.id)
  expect((await host.request('POST', 'conversations', { text: '另一条' }, headers('same'))).status).toBe(409)
  expect((await host.request('POST', 'conversations', body)).status).toBe(400)
  expect((await host.request('POST', 'conversations', body, { ...headers(), origin: 'https://other.example' })).status).toBe(403)
  expect((await host.request('GET', 'conversations')).body.items).toHaveLength(1)
})
it('sorts recent chats by their last exchange and isolates owners and projects', async () => {
  host = clusterHost()
  const a = await host.request('POST', 'conversations', { text: '甲', project_id: 'fixture-project' }, headers())
  await settled(a.body.conversation.id)
  const b = await host.request('POST', 'conversations', { text: '乙' }, headers())
  await settled(b.body.conversation.id)
  await host.request('POST', `conversations/${a.body.conversation.id}/messages`, { text: '甲继续' }, headers())
  await settled(a.body.conversation.id)
  expect((await host.request('GET', 'conversations')).body.items.map((chat: { id: string }) => chat.id)).toEqual([a.body.conversation.id, b.body.conversation.id])
  host.store.set('master-chat:foreign', { id: 'foreign', owner: 'someone-else', title: '私有', next_seq: 0 })
  expect((await host.request('GET', 'conversations/foreign')).status).toBe(404)
  expect((await host.request('POST', 'conversations', { text: '越权', project_id: 'missing' }, headers())).status).toBe(403)
  expect((await host.request('GET', 'conversations')).body.items).toHaveLength(2)
})
it('runs project and unassigned chats independently while keeping each chat in order', async () => {
  let finish!: (value: ReturnType<typeof reply>) => void
  const run = vi.fn<Reasoner['run']>(async (_role, text) => JSON.parse(text).goal === '项目第一轮'
    ? new Promise(resolve => { finish = resolve }) : reply('独立回复'))
  host = clusterHost({ run })
  const first = await host.request('POST', 'conversations', { text: '项目第一轮', project_id: 'fixture-project' }, headers())
  const id = first.body.conversation.id
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  // A long same-chat backlog must not hide another chat behind a fixed query window.
  for (let i = 0; i < 20; i++) await host.request('POST', `conversations/${id}/messages`, { text: `项目后续${i}` }, headers())
  const other = await host.request('POST', 'conversations', { text: '项目外独立问题' }, headers())
  try {
    await settled(other.body.conversation.id)
    expect(run.mock.calls.map(call => JSON.parse(call[1]).goal)).toEqual(['项目第一轮', '项目外独立问题'])
    expect(host.orchestrator.conversations.page(id, 'local-owner').messages.at(-1)?.state).toBe('queued')
  } finally { finish(reply('第一轮结果')) }
  await settled(id)
  const followup = JSON.parse(run.mock.calls.find(call => JSON.parse(call[1]).goal === '项目后续0')![1])
  expect(followup.conversation).toBeUndefined()
  expect(followup.native_context_delta.reset_results).toBe(true)
  expect(run.mock.calls.find(call => JSON.parse(call[1]).goal === '项目后续0')![5]?.resumed_thread).toBe('chat-thread')
  expect(JSON.stringify(followup)).not.toContain('项目外独立问题')
})
it('stops only the selected chat and closes all remaining concurrent calls on shutdown', async () => {
  const calls: { goal: string; signal: AbortSignal; finish(value: ReturnType<typeof reply>): void }[] = []
  host = clusterHost({ run: (_role, text, _schema, signal) => new Promise(resolve => calls.push({ goal: JSON.parse(text).goal, signal, finish: resolve })) })
  const a = await host.request('POST', 'conversations', { text: '甲' }, headers())
  const b = await host.request('POST', 'conversations', { text: '乙' }, headers())
  try {
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    await host.request('POST', `conversations/${a.body.conversation.id}/stop`, {}, headers())
    expect(calls[0]!.signal.aborted).toBe(true)
    expect(calls[1]!.signal.aborted).toBe(false)
    host.orchestrator.close()
    expect(calls[1]!.signal.aborted).toBe(true)
  } finally { for (const call of calls) call.finish(reply()) }
})
it('limits simultaneous master calls and starts another chat as soon as a slot is free', async () => {
  const calls: { signal: AbortSignal; finish(value: ReturnType<typeof reply>): void }[] = []
  host = clusterHost({ run: (_role, _text, _schema, signal) => new Promise(resolve => calls.push({ signal, finish: resolve })) })
  const ids: string[] = []
  for (let i = 0; i < 8; i++) ids.push((await host.request('POST', 'conversations', { text: `并发${i}` }, headers())).body.conversation.id)
  try {
    await vi.waitFor(() => expect(calls).toHaveLength(7))
    expect(host.orchestrator.conversations.page(ids[7]!, 'local-owner').messages[0]?.state).toBe('queued')
    calls[1]!.finish(reply())
    await vi.waitFor(() => expect(calls).toHaveLength(8))
    expect(calls[0]!.signal.aborted).toBe(false)
  } finally { for (const call of calls) call.finish(reply()) }
  for (const id of ids) await settled(id)
})
it('answers another chat while background memory for a project task is still running', async () => {
  let finish!: () => void
  host = clusterHost({ run: async (_role, text) => {
    const input = JSON.parse(text)
    if (input.purpose === 'memory_compaction') {
      await new Promise<void>(resolve => { finish = resolve })
      return { ...reply(), output: { items: input.originals.map((entry: { seq: number; content: string }) => ({ category: 'reference', text: entry.content, source_ids: [entry.seq] })) } }
    }
    if (input.purpose === 'project_memory_consolidation') return { ...reply(), output: { items: [] } }
    return reply()
  } })
  const task = await host.request('POST', 'task-groups', { goal: '项目记忆来源', project_id: 'fixture-project', mode: 'agent' }, headers())
  await vi.waitFor(() => expect(host.store.cluster.groups.get(task.body.task.id)?.stage).toBe('replied'))
  host.orchestrator.projectMemory.queue(task.body.task.id, true)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  try {
    const other = await host.request('POST', 'conversations', { text: '独立聊天' }, headers())
    await settled(other.body.conversation.id)
    expect(host.store.memory.jobs.list().some(job => job.state === 'running')).toBe(true)
  } finally { finish() }
  await vi.waitFor(() => expect(host.store.memory.jobs.list().some(job => job.state === 'running')).toBe(false))
})
it('hands the original input to planning once, closes it without a synthetic answer and preserves earlier context', async () => {
  const goal = '按刚才的约定安排开发和验收'
  const run = vi.fn<Reasoner['run']>(async (_role, raw, _schema, _signal, config) => {
    if (config?.prompt_purpose === 'plan') return { ...reply(), output: {
      title: '数据核查', steps: [{ id: 'check', role: 'analyst', title: '核对', acceptance: '保留零值', depends_on: [] }],
    } }
    return JSON.parse(raw).goal === goal ? { ...reply(), output: { response: { action: 'request_team' } } } : reply()
  })
  host = clusterHost({ run })
  const upload = async (name: string) => (await host.request('POST', 'attachments',
    { name, data: Buffer.from(name).toString('base64') }, headers())).body.id
  const previous = await upload('previous.txt'), added = await upload('new.txt')
  const start = await host.request('POST', 'conversations', { text: '零值是实测值', project_id: 'fixture-project', attachment_ids: [previous] }, headers())
  const id = start.body.conversation.id
  await settled(id)
  const input = { text: goal, reference_attachment_ids: [previous], attachment_ids: [added], permission_mode: 'ask', network_access: false }
  const send = () => host.request('POST', `conversations/${id}/messages`, input, headers('team-turn'))
  const mid = (await send()).body.sent_message_id
  await vi.waitFor(() => expect(host.store.cluster.groups.list()[0]?.stage).toBe('awaiting_plan_approval'))
  const [task] = host.store.cluster.groups.list()
  expect((await send()).body.conversation).toMatchObject({ task_id: task!.id, task_source_message_id: mid })
  expect(host.store.cluster.groups.list()).toHaveLength(1)
  expect(task).toMatchObject({ goal, permission_mode: 'ask', network_access: false, planning: { attachment_ids: [previous, added] } })
  expect(getOutputInput(host.store, id, mid)).toMatchObject({ state: 'answered', closed_at: expect.any(String) })
  expect(assistantMessages(host.store, id, mid)).toEqual([])
  const source = host.store.memory.entries.list(task!.id).find(entry => entry.kind === 'conversation.context')!
  expect(JSON.parse(source.content).messages).toEqual([
    { role: 'user', text: '零值是实测值' }, { role: 'assistant', text: reply().output.reply }, { role: 'user', text: goal },
  ])
  expect(run.mock.calls.filter(call => call[4]?.prompt_purpose === 'plan')).toHaveLength(1)
})
it('creates a plan only on explicit promotion, brings context and attachments, and keeps one recent entry', async () => {
  host = clusterHost()
  const uploaded = await host.request('POST', 'attachments', { name: 'notes.txt', data: Buffer.from('Strength=0 means measured').toString('base64') }, headers())
  const first = await host.request('POST', 'conversations', { text: '讨论数据', project_id: 'fixture-project', attachment_ids: [uploaded.body.id] }, headers())
  const id = first.body.conversation.id
  await settled(id)
  expect(host.store.cluster.groups.list()).toEqual([])
  const promoted = await host.request('POST', `conversations/${id}/plan`, { text: '按刚才讨论安排验证', permission_mode: 'auto' }, headers('promote'))
  expect(promoted.status).toBe(200)
  const taskId = promoted.body.conversation.task_id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(taskId)?.stage).toBe('awaiting_plan_approval'))
  expect(host.store.cluster.groups.get(taskId)?.permission_mode).toBe('auto')
  expect(host.store.memory.entries.list(taskId).find(entry => entry.kind === 'conversation.context')?.content).toContain('讨论数据')
  expect(host.store.cluster.attachments.list(taskId, 'local-owner')[0]?.id).toBe(uploaded.body.id)
  expect((await host.request('GET', 'conversations')).body.items).toHaveLength(1)
  await host.request('POST', `conversations/${id}/plan`, { text: '按刚才讨论安排验证', permission_mode: 'auto' }, headers('promote'))
  expect(host.store.cluster.groups.list()).toHaveLength(1)
  expect((await host.request('POST', `conversations/${id}/messages`, { text: '错误入口' }, headers())).status).toBe(409)
  expect(host.engine.taskGroup(taskId, 'local-owner').grant).toBeUndefined()
})
it('can start directly in plan mode or assign an unassigned chat to a project when enabling a plan', async () => {
  host = clusterHost()
  const first = await host.request('POST', 'conversations', { text: '新计划', mode: 'plan', project_id: 'fixture-project' }, headers())
  expect(first.status).toBe(200); expect(first.body.messages).toEqual([])
  expect(first.body.conversation.task_id).toBeTruthy()
  const chat = await host.request('POST', 'conversations', { text: '先讨论' }, headers())
  await settled(chat.body.conversation.id)
  expect((await host.request('POST', `conversations/${chat.body.conversation.id}/plan`, { text: '实施' }, headers())).status).toBe(400)
  expect((await host.request('POST', `conversations/${chat.body.conversation.id}/plan`, { text: '实施', project_id: 'fixture-project' }, headers())).status).toBe(200)
})
it('shows legacy chat records without rewriting them, and continues without new task states', async () => {
  host = clusterHost()
  const original = await host.request('POST', 'task-groups', { goal: '旧对话' }, headers())
  const id = original.body.task.id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('replied'))
  const before = host.store.cluster.groups.get(id)
  expect((await host.request('GET', 'conversations')).body.items[0]).toMatchObject({ id, history_task_id: id })
  await host.request('POST', `conversations/${id}/messages`, { text: '继续旧记录' }, headers())
  await settled(id)
  expect(host.store.cluster.groups.get(id)).toEqual(before)
  expect(host.store.cluster.groups.list()).toHaveLength(1)
})
it('marks interrupted replies visibly, preserves queued messages, and drops late replies after stop', async () => {
  let finish!: (value: ReturnType<typeof reply>) => void
  host = clusterHost({ run: () => new Promise(resolve => { finish = resolve }) })
  const first = await host.request('POST', 'conversations', { text: '正在回复' }, headers()), id = first.body.conversation.id
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  expect((await host.request('POST', `conversations/${id}/plan`, { text: '还不能计划', project_id: 'fixture-project' }, headers())).status).toBe(409)
  await host.request('POST', `conversations/${id}/stop`, {}, headers())
  finish(reply('迟到回复')); await new Promise(resolve => setTimeout(resolve, 0))
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]).toMatchObject({ state: 'cancelled' })
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.reply).toBeUndefined()
  const message = { ...first.body.messages[0], state: 'running' }
  host.store.set('master-chat-message:' + id + ':' + message.id, message)
  const interrupted = { ...message, seq: 2, id: crypto.randomUUID(), state: 'steering', steering_key: 'pending' }
  host.store.set('master-chat-message:' + id + ':' + interrupted.id, interrupted)
  host.orchestrator.conversations.recover()
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.error).toContain('中断')
  expect(host.store.get('master-chat-message:' + id + ':' + interrupted.id)).toMatchObject({ state: 'unknown' })
})
it('pages exact original messages without truncating the persisted history', async () => {
  host = clusterHost()
  const first = await host.request('POST', 'conversations', { text: '分页' }, headers()), id = first.body.conversation.id
  await settled(id)
  for (let seq = 2; seq <= 61; seq++) host.store.set('master-chat-message:' + id + ':' + seq, {
    id: String(seq), seq, conversation_id: id, text: '原文' + seq, created_at: new Date().toISOString(), state: 'replied', attachment_ids: [], reply: '答复' + seq,
  })
  const latest = await host.request('GET', `conversations/${id}`)
  expect(latest.body.messages).toHaveLength(50); expect(latest.body.has_older).toBe(true)
  const older = await host.request('GET', `conversations/${id}?before_seq=12`)
  expect(older.body.messages).toHaveLength(11); expect(older.body.messages[0].text).toBe('分页'); expect(older.body.has_older).toBe(false)
  expect((await host.request('GET', `conversations/${id}?before_seq=-1`)).status).toBe(400)
})
it('allows scoped project-history requests without creating a task for the chat', async () => {
  const run = vi.fn<Reasoner['run']>(async (_role, text) => {
    const input = JSON.parse(text)
    return { ...reply(), output: input.history_results?.length ? { response: { title: '历史讨论', reply: '已查到本项目记录。' } }
      : { response: { action: 'search_history', query: '旧记录', offset: 0 } } }
  })
  host = clusterHost({ run })
  host.engine.createTaskGroup({ title: '旧记录', goal: '待核实', project_id: 'fixture-project' }, { actor: 'local-owner', idempotency_key: 'seed' })
  const first = await host.request('POST', 'conversations', { text: '之前的旧记录呢？', project_id: 'fixture-project' }, headers())
  expect((await settled(first.body.conversation.id)).messages[0]?.reply).toContain('本项目')
  expect(run).toHaveBeenCalledTimes(2); expect(host.store.cluster.groups.list()).toHaveLength(1)
})
it('does not stop a later reply when the browser repeats an earlier stop receipt', async () => {
  const finishes: ((value: ReturnType<typeof reply>) => void)[] = [], signals: AbortSignal[] = []
  host = clusterHost({ run: (_role, _text, _schema, signal) => { signals.push(signal); return new Promise(resolve => finishes.push(resolve)) } })
  const first = await host.request('POST', 'conversations', { text: '第一轮' }, headers()), id = first.body.conversation.id
  await vi.waitFor(() => expect(finishes).toHaveLength(1))
  await host.request('POST', `conversations/${id}/stop`, {}, headers('old-stop'))
  finishes[0]!(reply()); await new Promise(resolve => setTimeout(resolve, 0))
  await host.request('POST', `conversations/${id}/messages`, { text: '第二轮' }, headers())
  await vi.waitFor(() => expect(finishes).toHaveLength(2))
  await host.request('POST', `conversations/${id}/stop`, {}, headers('old-stop'))
  expect(signals[1]?.aborted).toBe(false)
  finishes[1]!(reply('第二轮正常完成'))
  expect((await settled(id)).messages[1]?.reply).toBe('第二轮正常完成')
})
it('retains project chats on soft deletion, rejects a busy purge and removes them only on permanent deletion', async () => {
  host = clusterHost()
  const first = await host.request('POST', 'conversations', { text: '项目讨论', project_id: 'fixture-project' }, headers()), id = first.body.conversation.id
  await settled(id)
  await host.request('DELETE', 'projects/fixture-project', { expected_version: 1 }, headers())
  expect((await host.request('GET', `conversations/${id}`)).status).toBe(200)
  const purged = await host.request('DELETE', 'projects/fixture-project/permanent', { expected_version: 2, confirm_name: '测试项目' }, headers())
  expect(purged.status).toBe(200)
  expect((await host.request('GET', 'conversations')).body.items).toEqual([])
  expect(host.store.keys('master-chat-message:')).toEqual([])
})
it('preserves explicitly requested Skill management in chat without creating a task', async () => {
  host = clusterHost({ run: async (_role, text) => {
    const input = JSON.parse(text)
    return { ...reply(), output: input.skill_results?.length ? { response: { title: 'Skill 设置', reply: '已安装。' } }
      : { response: { action: 'install_skill', name: 'zero-check', description: 'Keep zeros', content: 'Keep measured zeros.', expected_version: 0 } } }
  } })
  const first = await host.request('POST', 'conversations', { text: '安装 Skill zero-check，正文 Keep measured zeros.' }, headers())
  await settled(first.body.conversation.id)
  expect((await host.request('GET', 'project-skills')).body.items.some((skill: { name: string }) => skill.name === 'zero-check')).toBe(true)
  expect(host.store.cluster.groups.list()).toEqual([])
})
it('requeues ended_without_answer steered messages on turn end, while keeping cancelled and unknown messages unqueued', async () => {
  let finish!: () => void
  let steerMode: 'unanswered' | 'unknown' = 'unanswered'
  const run = vi.fn<Reasoner['run']>(async (_role, text, _schema, _signal, _config, _session, observe) => {
    const goal = JSON.parse(text).goal
    if (goal === '主轮任务') {
      observe?.({ thread_id: 'live', turn_id: 'main', delivery: 'native', steer: async () =>
        steerMode === 'unknown'
          ? { state: 'unknown', code: 'receipt_lost', message: '回执丢失，结果未知；未自动重发。' }
          : guidanceAccepted })
      await new Promise<void>(resolve => { finish = resolve })
      observe?.(undefined)
      return reply('主轮已完成。')
    }
    return reply('后续轮次已回复：' + goal)
  })
  host = clusterHost({ supportsSteering: true, run })
  const first = await host.request('POST', 'conversations', { text: '主轮任务' }, headers()), id = first.body.conversation.id
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))

  // 1. Delivered steer without an intermediate answer -> ended_without_answer -> must auto-requeue.
  const unanswered = await host.request('POST', `conversations/${id}/messages`, { text: '未生效的引导', delivery: 'steer' }, headers())
  const unansweredId = unanswered.body.messages.at(-1).id as string
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages.find(m => m.id === unansweredId)?.state).toBe('steered'))

  // 2. Cancelled OutputInput -> must NOT requeue.
  const cancelledMsg = await host.request('POST', `conversations/${id}/messages`, { text: '用户已取消的引导', delivery: 'steer' }, headers())
  const cancelledId = cancelledMsg.body.messages.at(-1).id as string
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages.find(m => m.id === cancelledId)?.state).toBe('steered'))
  const cancelledKey = `output-input:${id}:${cancelledId}`
  host.store.set(cancelledKey, { ...host.store.get<Record<string, unknown>>(cancelledKey)!, state: 'cancelled' })

  // 3. Unknown receipt -> must NOT requeue and must expose unknown state with explicit prompt.
  steerMode = 'unknown'
  const unknownMsg = await host.request('POST', `conversations/${id}/messages`, { text: '状态未知的引导', delivery: 'steer' }, headers())
  const unknownId = unknownMsg.body.messages.at(-1).id as string
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages.find(m => m.id === unknownId)?.steering?.state).toBe('unknown'))

  finish()
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages.find(m => m.id === unansweredId)?.state).toBe('replied'))

  const page = host.orchestrator.conversations.page(id, 'local-owner')
  expect(page.messages.find(m => m.id === unansweredId)).toMatchObject({ state: 'replied', reply: '后续轮次已回复：未生效的引导' })
  expect(page.messages.find(m => m.id === cancelledId)?.state).toBe('steered')
  expect(page.messages.find(m => m.id === unknownId)).toMatchObject({ state: 'unknown', error: expect.stringContaining('未知') })
  expect(run.mock.calls.map(call => JSON.parse(call[1]).goal)).toEqual(['主轮任务', '未生效的引导'])
})
it.each([
  '原生结构化输出校验失败：返回内容为空。',
  '原生调用超时：已达到 60 秒总时限；未重放原任务或已执行工具。',
  '原生会话编号不匹配。',
])('surfaces real runtime error prefix instead of generic fallback: %s', async errorMessage => {
  host = clusterHost({ run: async () => { throw new Error(errorMessage) } })
  const first = await host.request('POST', 'conversations', { text: '触发报错' }, headers()), id = first.body.conversation.id
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('failed'))
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.error).toBe(errorMessage)
})
it('annotates failed undelivered turns in both context and resumed follow-up payloads', async () => {
  let attempt = 0
  const run = vi.fn<Reasoner['run']>(async () => {
    attempt++
    if (attempt === 2) throw new Error('原生 AGY 生成空闲超时，180000ms 未收到本轮有效进展，未自动重试。')
    return reply('第 ' + attempt + ' 轮回复')
  })
  host = clusterHost({ run })
  const first = await host.request('POST', 'conversations', { text: '第一轮成功' }, headers()), id = first.body.conversation.id
  await settled(id)
  await host.request('POST', `conversations/${id}/messages`, { text: '第二轮超时' }, headers())
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[1]?.state).toBe('failed'))
  await host.request('POST', `conversations/${id}/messages`, { text: '怎么回事' }, headers())
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[2]?.state).toBe('replied'))

  const thirdPayload = JSON.parse(run.mock.calls[2]![1])
  expect(thirdPayload.undelivered_turns).toEqual([
    expect.objectContaining({ seq: 2, user_text: '第二轮超时', state: 'failed', delivered_to_user: false, error: expect.stringContaining('180000ms') }),
  ])
  // Subsequent turn after a successful reply no longer carries stale undelivered_turns.
  await host.request('POST', `conversations/${id}/messages`, { text: '第四轮正常' }, headers())
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[3]?.state).toBe('replied'))
  expect(JSON.parse(run.mock.calls[3]![1]).undelivered_turns).toBeUndefined()
})
