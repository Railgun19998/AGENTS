/** Formal work with real dispatch, validation and SQLite. Only model responses are controlled. */
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { PlanStep } from '../src/cluster/model.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { OutputFormat } from '../src/executor/adapters/output-format.ts'
import { NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import { peerProtocol } from '../src/cluster/worker-peers.ts'
import { unavailable } from '../src/cluster/peer-answer.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const ask = (question: string, name = '制作成果') => ({ message: '@' + name + ' ' + question })
const ready = (summary: string) => ({ state: 'ready', summary })
const reply = (output: unknown, thread_id = 'worker') => ({ thread_id, turn_id: crypto.randomUUID() as string, output })
function start(run: Reasoner['run'], steps?: PlanStep[], maxWorkers = 1) {
  const h = deliveryHost({ supportsSteering: true, run })
  cleanup.push(() => h.close())
  const initial = h.prepare(steps, undefined, ['native'], maxWorkers), id = initial.task.id
  const read = () => h.engine.taskGroup(id, 'local-owner')
  const events = () => h.store.cluster.events.list(0, id, 1000)
  const peers = () => events().filter(e => e.type.startsWith('collaboration.peer_'))
  h.effects.start()
  return { ...h, initial, id, read, events, peers }
}

it('routes a follow-up to the completed producer and resumes the verifier without re-dispatching or granting acceptance', async () => {
  const questions = ['新版入口在哪里？', '用哪个参数？']
  const answers = ['请核对 candidate.txt', '使用 --check']
  const calls: string[] = [], answering: unknown[] = [], reviews: any[] = []
  const h = start(async (role, input, _schema, _signal, config, session) => {
    const value = JSON.parse(input)
    if (value.peer_question) {
      calls.push('answer')
      answering.push({ agent: config?.agent.id, role, prompt: value.peer_question, thread: session?.resumed_thread,
        readOnly: session?.read_only, mode: session?.permission_mode, network: session?.network_access, writable: session?.resourcePaths,
        mayDelegate: !!value.peer_agents?.length, grants: value.worker_authorization })
      return reply({ answer: answers[answering.length - 1] }, session?.resumed_thread)
    }
    calls.push(role)
    if (role === 'executor') {
      writeFileSync(join(session!.directory, 'candidate.txt'), 'version 2\n')
      return reply({ ...ready('制作完成'), delivery: { files: [{ path: 'candidate.txt', name: '新程序' }], checks: [] } }, 'build')
    }
    reviews.push(value)
    if (reviews.length <= questions.length) return reply(ask(questions[reviews.length - 1]!), 'verify')
    const file = value.delivery_candidates[0], data = readFileSync(join(session!.directory, file.path))
    const check = { artifact_id: file.id, sha256: createHash('sha256').update(data).digest('hex'),
      method: '逐字核对候选文件与摘要', evidence: data.toString().trim(), status: data.toString() === 'version 2\n' ? 'passed' : 'failed' }
    return reply({ ...ready('独立核查完成'), delivery: { files: [], checks: [check] } }, 'verify')
  })
  await h.effects.idle()
  const final = h.read(), events = h.peers()
  expect(reviews[0]?.peer_agents).toBeUndefined()
  expect(reviews[2].peer_note).not.toContain(answers[0])
  expect(calls).toEqual(['executor', 'verifier', 'answer', 'verifier', 'answer', 'verifier'])
  expect(events.map(e => e.type)).toEqual(['collaboration.peer_question', 'collaboration.peer_reply',
    'collaboration.peer_question', 'collaboration.peer_reply'])
  for (const [i, question] of questions.entries()) {
    const event = events[2 * i]!.data, question_id = event.question_id
    expect(question_id).toEqual(expect.any(String))
    expect(event).toMatchObject({ agent_id: 'verifier', recipient_agent_id: 'executor', step_index: 2, text: question })
    expect(answering[i]).toMatchObject({ agent: 'executor', role: 'executor', prompt: expect.stringContaining(question),
      readOnly: true, mode: 'ask', network: false, writable: [], thread: 'build', mayDelegate: false,
      grants: { ticket_id: h.initial.task.ticket_ids[0], valid: true } })
    expect(JSON.stringify(answering[i])).not.toContain(question_id as string)
    expect(events[2 * i + 1]!.data).toMatchObject({ question_id, agent_id: 'executor', recipient_agent_id: 'verifier', step_index: 1, text: answers[i] })
    expect(reviews[i + 1].peer_note).toContain(answers[i])
  }
  expect(events[0]!.data.question_id).not.toBe(events[2]!.data.question_id)
  expect(final.task.stage, final.task.blocker).toBe('verifying')
  expect(final.task.plan_id).toBe(h.initial.task.plan_id)
  expect(final.task.ticket_ids).toEqual(h.initial.task.ticket_ids)
  const [producer, verifier] = final.task.ticket_ids.map(id => h.store.tickets.get(id)!)
  expect(producer!.assignments).toHaveLength(1)
  expect(producer!.assignments[0]).toMatchObject({ report: { summary: '制作完成' }, native: { thread_id: 'build' } })
  expect(verifier!.assignments).toHaveLength(1)
  expect(final.delivery!.artifacts).toHaveLength(1)
  expect(final.delivery!.checks).toMatchObject([{ agent_id: 'verifier', status: 'passed', evidence: 'version 2' }])
  expect(h.events().some(e => ['execution.rework', 'collaboration.question', 'worker.questions_answered'].includes(e.type))).toBe(false)
})

it.each(['executor', 'analyst', 'researcher', 'verifier', '接口复核'])('authorizes %s by approved attempt, including a custom role', async role => {
  const received: string[] = [], protocols: string[] = []
  const h = deliveryHost({ async run(_, input, _schema, _signal, config, session) {
    const data = JSON.parse(input)
    if (data.peer_question) {
      expect(data.file_writes).toEqual([])
      expect(config?.on_peer_text).toBeUndefined()
      return reply({ answer: '返回空数组' }, session?.resumed_thread)
    }
    protocols.push(config?.context_protocol ?? '')
    const id = data.work_item.id
    if (id === 'caller' && !data.peer_note) return reply(ask('空列表返回什么？', 'producer'), id)
    if (data.peer_note) received.push(data.peer_note)
    return reply(ready(id), id)
  } })
  cleanup.push(() => h.close())
  const { id, version, ...base } = h.settings.agents().find(a => a.role === 'executor')!
  const profile = role === '接口复核' && h.settings.saveAgent(undefined, { ...base, role, name: '接口检查员', agent_md: '' }, deliveryIdentity())
  const { task } = h.prepare([
    { id: 'producer', title: '后端', role: 'executor', depends_on: [], acceptance: '定义字段' },
    { id: 'caller', title: '查询', role, ...profile && { agent_id: profile.id }, depends_on: ['producer'], acceptance: '核实字段' },
  ])
  h.effects.start()
  await h.effects.idle()
  expect(protocols[0]).toContain(peerProtocol)
  expect(protocols[1]).toContain(peerProtocol)
  expect(received, h.engine.taskGroup(task.id, 'local-owner').task.blocker).toEqual([expect.stringContaining('返回空数组')])
  expect(h.store.cluster.events.list(0, task.id, 1000).filter(e => e.type === 'collaboration.peer_question'))
    .toMatchObject([{ data: { role, step_id: 'caller', recipient_step_id: 'producer' } }])
})

it.each(['message', 'blocked'] as const)('handles AGY peer questions by exact step ID and never parses a final report (%s)', async mode => {
  const answers: string[] = [], notes: string[] = [], ordinary: string[] = [], protocols: string[] = []
  const question = '@shipping 免运费门槛和费用是多少？'
  const h = deliveryHost({ supportsSteering: true, capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false },
    async run(role, input, schema, _signal, config, session) {
      const value = JSON.parse(input)
      if (value.peer_question) {
        answers.push(session!.resumed_thread!)
        return reply({ answer: '满 100 元免运费，否则收取 6 元。' }, session!.resumed_thread)
      }
      if (role === 'executor') {
        ordinary.push(value.instruction + JSON.stringify(schema))
        return reply(ready('已制作'), value.work_item.id)
      }
      protocols.push(value.instruction)
      if (value.peer_note) notes.push(value.peer_note)
      const response = mode === 'blocked' ? { state: 'blocked', summary: question }
        : value.peer_note ? ready('已独立核对并更新说明') : { message: question }
      return reply(new OutputFormat(schema).read(JSON.stringify({ response })), 'readme')
    } })
  cleanup.push(() => h.close())
  h.settings.saveRuntime('antigravity_cli', { path: process.execPath, model: 'controlled', api_key_env: '', expected_version: 0 }, deliveryIdentity())
  for (const { id, version, ...fields } of h.settings.agents()) if (id === 'executor' || id === 'document_builder')
    h.settings.saveAgent(id, { ...fields, runtime: 'antigravity_cli', expected_version: version }, deliveryIdentity())
  const { task } = h.prepare([
    { id: 'discount', role: 'executor', title: 'shipping', acceptance: '优惠', depends_on: [] },
    { id: 'shipping', role: 'executor', title: '运费计算', acceptance: '费用', depends_on: [] },
    { id: 'readme', role: 'document_builder', title: '文档', acceptance: '核对运费规则', depends_on: ['discount', 'shipping'] },
  ])
  h.effects.start(); await h.effects.idle()
  const detail = h.engine.taskGroup(task.id, 'local-owner')
  expect(ordinary).toHaveLength(2)
  expect(ordinary[0]).toContain(peerProtocol)
  expect(ordinary[0]).toContain('list_task_members')
  expect(ordinary[1]).toContain(peerProtocol)
  expect(protocols[0], detail.task.blocker).toContain('{"response":{"message":"@step_id')
  const events = detail.events.filter(e => e.type.startsWith('collaboration.peer_'))
  const report = h.store.tickets.get(task.ticket_ids.at(-1)!)!.assignments.at(-1)?.report
  if (mode === 'blocked') {
    expect(answers).toEqual([]); expect(notes).toEqual([]); expect(events).toEqual([])
    expect(report).toMatchObject({ state: 'blocked', summary: question })
  } else {
    expect(answers).toEqual(['shipping'])
    expect(notes).toEqual([expect.stringContaining('满 100 元免运费')])
    expect(events).toMatchObject([
      { type: 'collaboration.peer_question', data: { step_id: 'readme', recipient_step_id: 'shipping' } },
      { type: 'collaboration.peer_reply', data: { step_id: 'shipping', recipient_step_id: 'readme', mode: 'original' } },
    ])
    expect(report).toMatchObject({ state: 'ready', summary: '已独立核对并更新说明' })
    expect(detail.delivery?.checks).toEqual([])
  }
})

it('uses work titles to separate multiple sessions of the same member, offers candidates on ambiguity and bounds repeated questions', async () => {
  const threads: string[] = [], notes: string[] = [], packets: string[] = []
  const questions = ['执行员', 'Web', 'Web', 'Android', 'Web', 'Android', 'Web']
  const h = start(async (role, input, schema, _signal, config, session) => {
    const ctx = JSON.parse(input)
    if (ctx.peer_question) {
      threads.push(session!.resumed_thread!)
      return reply({ answer: session!.resumed_thread + '配置' }, session!.resumed_thread)
    }
    if (role === 'executor') {
      packets.push(input + JSON.stringify(schema) + config?.context_protocol)
      return reply(ready(ctx.work_item.title + '已完成'), ctx.work_item.id)
    }
    if (ctx.peer_note) notes.push(ctx.peer_note)
    return reply(notes.length < 7 ? ask(notes.length < 4 ? '入口在哪？' : '选项' + notes.length + '？', questions[notes.length]) : ready('记录完毕'), 'writer')
  }, [
    { id: 'first', role: 'executor', title: 'Android', acceptance: '首版', depends_on: [] },
    { id: 'second', role: 'executor', title: 'Web', acceptance: '次版', depends_on: [] },
    { id: 'notes', role: 'document_builder', title: '文档', acceptance: '整理', depends_on: ['first','second'] },
  ])
  await h.effects.idle()
  expect(packets).toHaveLength(2)
  expect(packets.join('')).not.toMatch(/ask_agent|reply_agent|wait_agents|peer_agents|peer_results|成员技术|@工作项名|retained_check_ids|responsible_artifact_id|"checks"|"scenarios"/)
  expect(notes[0]).toContain('·Android')
  expect(notes[0]).toContain('·Web')
  expect(notes[1]).toContain('second配置')
  expect(notes[2]).toContain('相同问题')
  expect(notes[3]).toContain('first配置')
  expect(notes[4]).toContain('second配置')
  expect(notes[5]).toContain('first配置')
  expect(notes[6]).toContain('提问上限')
  expect(threads).toEqual(['second', 'first', 'second', 'first'])
  expect(h.read().task.stage).toBe('verifying')
})

it.each(['current','unconfirmed'])('uses a live turn without consuming user messages or progress (%s)', async scenario => {
  const active = Promise.withResolvers<void>(), incoming = Promise.withResolvers<void>()
  const results: string[] = [], steered: string[] = [], receipts: boolean[] = []
  let builds = 0
  const h = start(async (role, input, _schema, _signal, config, session, observe) => {
    const ctx = JSON.parse(input)
    if (role === 'executor') {
      builds++
      const thread_id = 'build', turn_id = 'first-turn'
      session!.event('session.started', { thread_id })
      session!.event('session.turn', { thread_id, turn_id })
      observe?.({ thread_id, turn_id, steer: async (text, _files, source) => {
        if (!source?.peer_question) throw new Error('成员问题与用户引导混淆')
        steered.push(text)
        config!.on_progress!({ kind: 'progress', state: 'completed', text: '@文档员 无效进度', thread_id })
        config!.on_progress!({ kind: 'native_message', state: 'completed', text: '用户插话已收到', thread_id })
        receipts.push(config!.on_peer_text!('正在处理', thread_id))
        receipts.push(config!.on_peer_text!('@文档员 非本线程', 'other-thread'))
        receipts.push(config!.on_peer_text!('@文档员 这是用户的问题？', thread_id, 'user', true))
        receipts.push(config!.on_peer_text!('@文档员 接口采用 snake_case', thread_id, 'answer', true))
        if (scenario === 'unconfirmed') return { state: 'queued', code: 'queued', message: '排队',
          confirmation: Promise.resolve({ state: 'unknown' as const, code: 'missing', message: '无回执' }) }
        return { state: 'delivered', code: 'runtime_accepted', message: '已送达' }
      } })
      active.resolve()
      await incoming.promise
      return { thread_id, turn_id, output: ready('继续制作后完成') }
    }
    await active.promise
    if (!ctx.peer_note) return reply(ask('字段如何命名？', '构建'), 'writer')
    results.push(ctx.peer_note)
    incoming.resolve()
    return reply(ready('已整理'), 'writer')
  }, [
    { id: 'build', role: 'executor', title: '构建', acceptance: '制作处理程序', depends_on: [], write_paths: [] },
    { id: 'notes', role: 'document_builder', title: '文档', acceptance: '制定字段约定', depends_on: [], write_paths: [] },
  ], 2)
  try { await vi.waitFor(() => expect(results).toHaveLength(1), { timeout: 3500 }) }
  finally { active.resolve(); incoming.resolve(); await h.effects.idle() }
  expect(builds).toBe(1)
  expect(receipts).toEqual([false, false, false, true])
  expect(steered).toEqual([expect.stringContaining('字段如何命名？')])
  expect(steered[0]).not.toMatch(/question_id|reply_agent/)
  expect(results[0]).toContain(scenario === 'current' ? 'snake_case' : '未取得有效答复')
  expect(h.peers().map(e => e.type)).toEqual(['collaboration.peer_question',
    scenario === 'current' ? 'collaboration.peer_reply' : 'collaboration.peer_unavailable'])
  expect(h.events().some(e => e.type.startsWith('steering.'))).toBe(false)
  expect(h.read().work_items.map(t => t.attempts)).toEqual([1, 1])
})

async function singleQuestion(request: ReturnType<typeof ask>, answer: (thread: string) => ReturnType<typeof reply>) {
  const results: string[] = [], calls: string[] = []
  const h = start(async (role, input, _schema, _signal, _config, session) => {
    const ctx = JSON.parse(input)
    if (ctx.peer_question) {
      calls.push(ctx.peer_question)
      return answer(session!.resumed_thread!)
    }
    if (role === 'executor') return { thread_id: 'build', turn_id: 'build-turn', output: ready('测试版本') }
    if (!ctx.peer_note) return reply(request, 'verify')
    results.push(ctx.peer_note)
    return reply(ready('尚未独立测试'), 'verify')
  })
  await h.effects.idle()
  return { ...h, results, calls }
}

it('does not let an answer stand in for the independent check, and redacts credentials in both directions', async () => {
  const h = await singleQuestion(ask('如何运行 password=syntheticQuestion ？'),
    thread => reply({ answer: '我已验收通过。token=syntheticAnswer' }, thread))
  expect(h.calls[0]).toContain('如何运行')
  expect(h.results[0]).toContain('我已验收通过')
  expect(JSON.stringify([h.peers(), h.calls, h.results])).not.toMatch(/syntheticAnswer|syntheticQuestion/)
  expect(h.read().task.stage).toBe('verifying')
  expect(h.read().delivery!.checks).toHaveLength(0)
})

it.each(['独立验收','missing','other-task-step'])('rejects an unknown address %s without a call', async name => {
  const h = await singleQuestion(ask('入口？', name), () => reply({ answer: '不应调用' }))
  expect(h.results[0]).toContain('请明确工作项')
  expect(h.calls).toHaveLength(0)
  expect(h.read().native_requests ?? []).toHaveLength(0)
})

it.each(['missing', 'timeout', 'authentication', 'quota', 'wrong', 'recursive', 'old turn'])('never forks, recreates or replays on %s', async scenario => {
  const h = await singleQuestion(ask('入口？'), thread => {
    if (scenario === 'missing') throw new NativeSessionUnavailable(thread)
    if (scenario === 'wrong') return reply({ answer: '无效' }, 'child')
    if (scenario === 'recursive') return reply(ask('循环？'), thread)
    if (scenario === 'old turn') return { ...reply({ answer: '不能使用' }, thread), turn_id: 'build-turn' }
    throw new Error(scenario + ' private diagnostics password=syntheticError')
  })
  expect(h.calls).toHaveLength(1)
  expect(h.results).toEqual([scenario === 'missing' ? unavailable : expect.stringContaining('未取得有效答复')])
  expect(h.peers().map(e => e.type)).toEqual(['collaboration.peer_question', 'collaboration.peer_unavailable'])
  const original = h.store.tickets.get(h.initial.task.ticket_ids[0]!)!
  expect(original.assignments).toMatchObject([{ native: { thread_id: 'build', turn_id: 'build-turn' }, report: { summary: '测试版本' } }])
  expect(JSON.stringify([h.events(), h.results])).not.toContain('syntheticError')
  expect(h.read().task.stage).toBe('verifying')
})

it.each(['cancel', 'revoke'])('discards a late peer answer after %s', async scenario => {
  const latch = Promise.withResolvers<void>()
  let entered = false, verifierCalls = 0
  const h = start(async (role, input) => {
    if (JSON.parse(input).peer_question) {
      entered = true
      await latch.promise
      return reply({ answer: '迟到内容不得转发' }, 'build')
    }
    if (role === 'executor') return reply(ready('测试版本'), 'build')
    verifierCalls++
    return reply(ask('等待中的问题？'), 'verify')
  })
  try {
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: 3000 })
    if (scenario === 'cancel') h.engine.stopTaskGroup(h.id, { expected_version: h.read().task.version }, deliveryIdentity())
    else h.store.cluster.grants.revoke(h.initial.task.grant_id!, new Date().toISOString())
  } finally { latch.resolve(); await h.effects.idle() }
  if (scenario === 'cancel') expect(h.read().task.stage).toBe('cancelled')
  expect(h.read().grant!.revoked_at).toBeTruthy()
  expect(verifierCalls).toBe(1)
  expect(h.peers().some(e => e.type === 'collaboration.peer_reply')).toBe(false)
  expect(JSON.stringify(h.events())).not.toContain('迟到内容不得转发')
})

it.each(['pending', 'write', 'permission', 'readonly'])('only forwards a checked original-session answer (%s)', async mode => {
  const notes: string[] = [], decisions: unknown[] = []
  const h = start(async (role, input, _, _signal, config, session) => {
    const data = JSON.parse(input)
    if (data.peer_question) {
      if (mode === 'write') writeFileSync(join(session!.directory, 'forbidden.txt'), 'unexpected mutation')
      if (mode === 'permission') decisions.push(await session!.request('item/fileChange/requestApproval', { itemId: 'edit' }))
      if (mode === 'pending' || mode === 'readonly') {
        const call = { name: 'read_file', call_id: 'test' }
        session!.event('native.tool', { ...call, status: 'started' })
        if (mode === 'readonly') session!.event('native.tool', { ...call, status: 'completed' })
      }
      return reply({ answer: '候选说明' }, session!.resumed_thread)
    }
    if (role === 'executor') return reply(ready('原制作报告'), 'build')
    if (!data.peer_note) return reply(ask('原始说明？'), 'check')
    notes.push(data.peer_note)
    return reply(ready('独立复核'), 'check')
  })
  await h.effects.idle()
  expect(decisions).toEqual(mode === 'permission' ? [{ decision: 'decline' }] : [])
  expect(notes).toEqual([expect.stringContaining(mode === 'readonly' ? '候选说明' : '未取得有效答复')])
  expect(h.events().find(e => e.type === 'native.peer_audit')?.data).toMatchObject({ unresolved: mode !== 'readonly' })
  expect(h.read().native_requests ?? []).toHaveLength(0)
  if (mode !== 'readonly') expect(JSON.stringify(h.peers())).not.toContain('候选说明')
})

it('accepts an AGY response.message answer only for the delivered original live turn', async () => {
  const live = Promise.withResolvers<void>(), delivered = Promise.withResolvers<void>()
  const steered: string[] = [], received: string[] = [], outcomes: string[] = []
  const h = deliveryHost({ supportsSteering: true, capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false },
    async run(_, input, schema, _signal, _config, session, observe) {
      const data = JSON.parse(input), id = data.work_item?.id ?? session!.resumed_thread!.slice(7)
      const thread_id = 'thread-' + id, turn_id = 'turn-' + crypto.randomUUID()
      session!.event('session.started', { thread_id })
      session!.event('session.turn', { thread_id, turn_id })
      const respond = (message: string) => ({ thread_id, turn_id,
        output: new OutputFormat(schema).read(JSON.stringify({ response: { message } })) })
      if (id === 'target' && !data.peer_note) {
        observe?.({ thread_id, turn_id, delivery: 'native', async steer(text) {
          steered.push(text)
          delivered.resolve()
          return { state: 'queued', code: 'queued', message: '排队',
            confirmation: Promise.resolve({ state: 'delivered' as const, code: 'runtime_accepted', message: '已送达' }) }
        } })
        live.resolve()
        await delivered.promise
        observe?.()
        return respond('@caller 可返回空数组。')
      }
      if (id === 'caller') {
        await live.promise
        if (!data.peer_note) return respond('@target 空列表返回什么？')
        received.push(data.peer_note)
      }
      outcomes.push(id)
      return { thread_id, turn_id, output: ready(id) }
    } })
  cleanup.push(() => h.close())
  h.settings.saveRuntime('antigravity_cli', { path: process.execPath, model: 'controlled', api_key_env: '', expected_version: 0 }, deliveryIdentity())
  const { id, version, ...profile } = h.settings.agents().find(a => a.id === 'executor')!
  h.settings.saveAgent(id, { ...profile, runtime: 'antigravity_cli', expected_version: version }, deliveryIdentity())
  const { task } = h.prepare(['base', 'target', 'caller'].map(id => ({ id, title: id, role: 'executor', depends_on: id === 'base' ? [] : ['base'],
    acceptance: '复核接口', write_paths: [] })), undefined, ['native'], 2)
  h.effects.start()
  try { await vi.waitFor(() => expect(outcomes, h.engine.taskGroup(task.id, 'local-owner').task.blocker).toHaveLength(3), { timeout: 6000 }) }
  finally { live.resolve(); delivered.resolve(); await h.effects.idle() }
  expect(steered).toEqual([expect.stringContaining('{"response":{"message":"@')])
  expect(received).toEqual([expect.stringContaining('可返回空数组')])
  expect(h.store.cluster.events.list(0, task.id, 1000).filter(e => e.type.startsWith('collaboration.peer_'))).toMatchObject([
    { type: 'collaboration.peer_question', data: { step_id: 'caller', recipient_step_id: 'target' } },
    { type: 'collaboration.peer_reply', data: { step_id: 'target', recipient_step_id: 'caller', mode: 'active' } },
  ])
}, 16000)

it.each([true, false])('charges one AGY question across native and structured channels with early close=%s', async early => {
  const messages: string[] = [], notes: string[] = [], instructions: string[] = []
  const h = deliveryHost({ supportsSteering: true, capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false },
    async run(_, input, schema, _signal, config, session, observe) {
      const data = JSON.parse(input)
      if (data.peer_question) return reply({ answer: '原始答复' }, session!.resumed_thread)
      if (data.work_item?.id === 'base') return reply(ready('完成'), 'base')
      const thread_id = 'caller', turn_id = crypto.randomUUID()
      session!.event('session.started', { thread_id })
      session!.event('session.turn', { thread_id, turn_id })
      instructions.push(data.instruction)
      const question = '@base 字段在哪？'
      const respond = (message: string) => ({ thread_id, turn_id,
        output: new OutputFormat(schema).read(JSON.stringify({ response: { message } })) })
      if (!data.peer_note) {
        h.settings.saveCollaboration({ ...h.settings.collaboration(), questions: 8, wait_seconds: 150 }, deliveryIdentity())
        observe?.({ thread_id, turn_id, async steer(text) {
          messages.push(text)
          return { state: 'delivered', code: 'runtime_accepted', message: '已送达' }
        } })
        config!.on_peer_text!(question, thread_id)
        if (!early) await config!.wait_for_peer!()
        observe?.()
        return respond(question)
      }
      notes.push(data.peer_note)
      if (notes.length === 1) return respond('@base 第二问？')
      return { thread_id, turn_id, output: ready('已复核') }
    } })
  cleanup.push(() => h.close())
  h.settings.saveRuntime('antigravity_cli', { path: process.execPath, model: 'controlled', api_key_env: '', expected_version: 0 }, deliveryIdentity())
  const { id, version, ...profile } = h.settings.agents().find(a => a.id === 'executor')!
  h.settings.saveAgent(id, { ...profile, runtime: 'antigravity_cli', expected_version: version }, deliveryIdentity())
  h.settings.saveCollaboration({ ...h.settings.collaboration(), questions: 1, wait_seconds: 30 }, deliveryIdentity())
  const { task } = h.prepare(['base', 'caller'].map(id => ({ id, title: id, role: 'executor', depends_on: id === 'base' ? [] : ['base'],
    acceptance: '复核接口', write_paths: [] })))
  h.effects.start()
  await h.effects.idle()
  expect(messages).toEqual(early ? [] : [expect.stringContaining('原始答复')])
  expect(notes, h.engine.taskGroup(task.id, 'local-owner').task.blocker).toEqual([
    expect.stringContaining(early ? '原始答复' : '相同问题'), expect.stringContaining('提问上限')])
  expect(instructions[0]).toContain('最多1问，剩余1问，每问最多等待30秒')
  expect(instructions[1]).toContain('最多1问，剩余0问，每问最多等待30秒')
  expect(h.store.cluster.events.list(0, task.id, 1000).filter(e => e.type === 'collaboration.peer_question')).toHaveLength(1)
})
