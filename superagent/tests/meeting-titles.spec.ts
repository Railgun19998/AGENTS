import { createServer } from 'node:http'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { auxiliaryService } from '../src/cluster/auxiliary.ts'
import { auxiliaryUsage } from '../src/cluster/auxiliary-usage.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { listenForFetch } from './fixtures/http-listener.ts'
import { fixtureDirectory, planFor } from './fixtures/meeting-plan.ts'

const owner = 'local-owner', project_id = 'fixture-project'
const command = () => ({ actor: owner, idempotency_key: crypto.randomUUID() })
type Request = { model: string; messages: { role: string; content: string }[] }

async function fixture(holdSpeaker = false) {
  const calls: { body: Request; respond: (content: string) => void }[] = []
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return }
    let raw = ''
    for await (const chunk of req) raw += chunk
    calls.push({ body: JSON.parse(raw), respond: content => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content } }] }))
    } })
  })
  const port = await listenForFetch(server)
  const speaker = Promise.withResolvers<void>()
  const run = vi.fn<Reasoner['run']>(async () => {
    if (holdSpeaker) await speaker.promise
    return { thread_id: 'speaker', turn_id: 'turn', output: { text: '讨论已完成', next: 'done', draft: '' } }
  })
  const host = clusterHost({ run })
  const submissions = vi.spyOn(auxiliaryService(host.store), 'run')
  onTestFinished(async () => {
    speaker.resolve()
    await host.orchestrator.closeAndDrain()
    submissions.mockRestore()
    host.close()
    server.closeAllConnections()
    await new Promise<void>(done => server.close(() => done()))
  })
  const settings = new ClusterSettings(host.store)
  settings.saveRuntime('local_api', { expected_version: 0, model: 'main', path: 'http://127.0.0.1:' + port + '/v1', api_key_env: '' }, command())
  const configure = (source: 'custom' | 'default' | 'disabled') => {
    const { version, ...config } = settings.auxiliary()
    config.default_model = { runtime: 'local_api', model: 'main' }
    if (source === 'custom') config.features.title = { enabled: true, source, target: { runtime: 'local_api', model: 'short-title' }, reasoning_effort: '' }
    else config.features.title = { enabled: source !== 'disabled', source: 'default', reasoning_effort: '' }
    settings.saveAuxiliary({ ...config, expected_version: version }, command())
  }
  configure('default')
  const { meetings } = host.orchestrator
  const get = (id: string) => meetings.get(id, owner)
  const received = async () => {
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    return calls[0]!
  }
  return { ...host, meetings, get, calls, received, configure, run, speaker, submissions }
}

it('applies a bounded title without invalidating the running speaker or losing it when the turn saves', async () => {
  const h = await fixture(true)
  h.configure('custom')
  const text = '核查 P6 password=hidden-value ' + '细节'.repeat(1100) + 'TAIL'
  const input = { project_id, text }, key = command()
  const { id, version, updated_at } = h.meetings.start(input, key)
  h.orchestrator.wake()
  await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1))
  const { body, respond } = await h.received()
  expect(body).toMatchObject({ model: 'short-title', max_tokens: 128, stream: false })
  expect(body.messages).toEqual([{ role: 'system', content: expect.stringContaining('标题') },
    { role: 'user', content: text.replace('hidden-value', '[REDACTED]').slice(0, 2000) }])
  expect(body).not.toHaveProperty('tools')
  expect(h.meetings.start(input, key)).toMatchObject({ id, title: text.replace('hidden-value', '[REDACTED]').slice(0, 80) })
  const title = 'P6 检查细节'
  respond(title)
  await vi.waitFor(() => expect(h.get(id)).toMatchObject({ title, version, updated_at, state: 'discussing' }))
  h.speaker.resolve()
  await vi.waitFor(() => expect(h.get(id).state).toBe('idle'))
  expect(h.get(id)).toMatchObject({ title, entries: [{ text }, { text: '讨论已完成' }] })
  expect(h.meetings.list(project_id, owner)).toMatchObject([{ id, title }])
  expect(h.run).toHaveBeenCalledTimes(1)
  expect(h.submissions).toHaveBeenCalledTimes(1)
  expect(h.calls).toHaveLength(1)
})

it.each([false, true])('titles a controller invitation from its topic alone, once per room (isolated=%s)', async isolated => {
  const h = await fixture()
  const chat = h.orchestrator.conversations.create({ project_id, title: '独立会话名称' }, command()).conversation
  const input = { project_id, conversation_id: chat.id, isolated, topic: '核查 P6 password=hidden-value', focus: '仅供规划查看' }
  const key = command(), invite = () => h.meetings.inviteFromMaster(input, key).meeting
  const { id } = invite()
  const { body, respond } = await h.received()
  expect(body.model).toBe('main')
  expect(body.messages[1]).toEqual({ role: 'user', content: '核查 P6 password=[REDACTED]' })
  expect(JSON.stringify(body)).not.toMatch(/hidden-value|仅供规划查看|独立会话名称/)
  if (!isolated) {
    h.orchestrator.wake()
    await vi.waitFor(() => expect(h.get(id).state).toBe('idle'))
  }
  const before = h.store.get<object>('meeting:' + id)
  const title = 'P6 预检复核'
  respond(title)
  await vi.waitFor(() => expect(h.get(id).title).toBe(title))
  if (!isolated) expect(h.store.get('meeting:' + id)).toEqual({ ...before, title })
  expect(invite()).toMatchObject({ id, title })
  if (!isolated) expect(h.meetings.inviteFromMaster(input, command())).toMatchObject({ reused: true, meeting: { id, title } })
  expect(h.orchestrator.conversations.get(chat.id, owner).title).toBe(chat.title)
  await Promise.resolve()
  expect(h.submissions).toHaveBeenCalledTimes(1)
  expect(auxiliaryUsage(h.store)).toMatchObject([{ feature: 'title', runtime: 'local_api', successes: 1 }])
  expect(h.calls).toHaveLength(1)
})

it('keeps the meeting title separate from the formal plan even when it arrives during finalization', async () => {
  const h = await fixture()
  h.store.cluster.projects.save({ ...h.store.cluster.projects.get(project_id)!, working_directory: fixtureDirectory })
  const text = '核对成本，不改原始数据', plan = planFor(text)
  h.run.mockResolvedValueOnce({ thread_id: 'speaker', turn_id: 'draft',
    output: { text: '完成讨论', next: 'ready', draft: '按阶段交付并验证。' } })
    .mockImplementationOnce(async () => {
      await h.speaker.promise
      return { thread_id: 'finalizer', turn_id: 'plan', output: plan }
    })
  const { id } = h.meetings.start({ project_id, text }, command())
  h.orchestrator.wake()
  const { respond } = await h.received()
  await vi.waitFor(() => expect(h.get(id).state).toBe('ready'))
  const version = h.meetings.update(id, { action: 'finalize', expected_version: h.get(id).version }, command())!.version
  h.orchestrator.wake()
  await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(2))
  const title = '成本复核'
  respond(title)
  await vi.waitFor(() => expect(h.get(id)).toMatchObject({ title, version, finalizing: true }))
  h.speaker.resolve()
  await vi.waitFor(() => expect(h.get(id).state, h.get(id).error).toBe('ready'))
  expect(h.get(id)).toMatchObject({ title, candidate: { title: plan.title, plan: { goal: text } } })
  expect(h.get(id).candidate?.stale).not.toBe(true)
  expect(h.calls).toHaveLength(1)
})

it('never submits rolled-back rooms or attachment-only placeholders', async () => {
  const h = await fixture()
  expect(() => h.store.atomic(() => {
    h.meetings.start({ project_id, text: '事务内创建' }, command())
    throw new Error('rollback')
  })).toThrow('rollback')
  const upload = await h.request('POST', 'attachments', { name: 'private.txt', data: Buffer.from('private body').toString('base64') },
    { 'idempotency-key': crypto.randomUUID() })
  expect(upload.status).toBe(200)
  const text = '请结合附件讨论。'
  const { id } = h.meetings.start({ project_id, text, attachment_ids: [upload.body.id] }, command())
  h.orchestrator.wake()
  await vi.waitFor(() => expect(h.get(id).state).toBe('idle'))
  expect(h.meetings.list(project_id, owner)).toMatchObject([{ id, title: text }])
  expect(h.submissions).not.toHaveBeenCalled()
  expect(h.calls).toHaveLength(0)
})

it('keeps excerpts when disabled or given an invalid title, without retrying on reads or follow-ups', async () => {
  const h = await fixture()
  h.configure('disabled')
  const disabled = h.meetings.start({ project_id, text: '禁用标题' }, command())
  h.configure('default')
  const text = '复核计划'.repeat(30)
  const { id } = h.meetings.start({ project_id, text }, command())
  const { body, respond } = await h.received()
  expect(body.messages[1]?.content).toBe(text)
  respond('标题：无效结果')
  h.orchestrator.wake()
  await vi.waitFor(() => {
    expect(auxiliaryUsage(h.store)).toMatchObject([{ feature: 'title', failures: 1 }])
    expect(h.get(id).state).toBe('idle')
  })
  h.meetings.update(id, { action: 'send', text: '补充说明', expected_version: h.get(id).version }, command())
  h.orchestrator.wake()
  await vi.waitFor(() => expect(h.get(id).state).toBe('idle'))
  expect(h.get(disabled.id).title).toBe('禁用标题')
  expect(h.get(id).title).toBe(text.slice(0, 80))
  expect(h.calls).toHaveLength(1)
})

it.each(['delete', 'new_topic'])('discards a late title after %s', async change => {
  const h = await fixture()
  const { id } = h.meetings.start({ project_id, text: '旧议题' }, command())
  h.orchestrator.wake()
  const { respond } = await h.received()
  await vi.waitFor(() => expect(h.get(id).state).toBe('idle'))
  const expected_version = h.get(id).version
  h.meetings.update(id, change === 'delete' ? { action: 'delete', expected_version }
    : { action: 'send', text: '另起议题', new_topic: true, expected_version }, command())
  respond('迟到的旧标题')
  await vi.waitFor(() => expect(auxiliaryUsage(h.store)).toMatchObject([{ feature: 'title', failures: 1 }]))
  if (change === 'delete') expect(h.store.get('meeting:' + id)).toBeUndefined()
  else {
    expect(h.get(id).title).not.toBe('迟到的旧标题')
    expect(h.get(id).entries[h.get(id).topic_start!]?.text).toBe('另起议题')
  }
})
