import { textFileApi } from './fixtures/file-api.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { NativeExitUnconfirmed } from '../src/cluster/runtime-pool.ts'
import { Store } from '../src/app/store.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { USER_REPLY_INSTRUCTIONS, RESULT_REPORTING_INSTRUCTIONS } from '../src/cluster/master-prompts.ts'
import { CodexReasoner, type Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { BeforePromptFailure, BeforePromptTimeout } from '../src/executor/adapters/native-session.ts'
import { resolve } from 'node:path'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const close: (() => Promise<void>)[] = []
afterEach(async () => { for (const stop of close.splice(0)) await stop() })
const reply = (output: unknown, thread_id = 'master') => ({ output, thread_id, turn_id: crypto.randomUUID() })
const step = { id: 'build', title: '构建', role: 'executor' as const, acceptance: '测试命令 pnpm test，路径 src/main.ts，接口字段 count', depends_on: [] }
function setup(worker: Reasoner, action: (controls: string[]) => object, steps: import('../src/cluster/model.ts').PlanStep[] = [step]) {
  const h = deliveryHost(worker), calls: string[][] = []
  const master: Reasoner = { run: async (_, input) => {
    const ctx = JSON.parse(input)
    if (ctx.source === 'delivery.decision') return reply({ control: 'deliver', reply: '已完成', questions: [] })
    if (ctx.stage === 'completed' || ctx.purpose !== 'master_communication') return reply({ reply: '完成', questions: [] })
    calls.push(ctx.available_controls)
    return reply({ reply: '请核对', questions: [], ...action(ctx.available_controls) })
  } }
  const controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  close.push(async () => { controller.close(); await h.close() })
  const start = h.prepare(steps), id = start.task.id
  h.effects.start()
  return { ...h, id, calls, start, detail: () => h.engine.taskGroup(id, 'local-owner'),
    attempt: () => h.store.tickets.get(start.task.ticket_ids[0]!)!.assignments.at(-1)! }
}
const resume = (controls: string[]) => controls.includes('resume_stalled') ? { control: 'resume_stalled' } : {}

const decisionQuestion = { id: 'p6_delivery_decision', question: '接下来如何处理？',
  options: [{ label: '补打包并复验' }, { label: '暂缓交付' }] }
const finishedWorker: Reasoner = { async run() { return reply({ state: 'ready', summary: '报告已生成，仍需确认' }, 'worker') } }

function blockedAgyNotice(scenario: 'secret' | 'metering-batch-first' | 'metering-batch-result-plain' | 'metering-batch-result-control' | 'review-card') {
  const worker = vi.fn<Reasoner['run']>(async (_, _input, _schema, _signal, _config, session) => {
    session!.event('session.started', { thread_id: 'worker' })
    throw Object.assign(new Error('network timeout'), { retryAfter: '0' })
  })
  const h = deliveryHost({ run: worker })
  // The ACP peer spawns in a rules subdirectory with a session key. Keep this
  // separate from the project so Windows can start it in a nested suite copy.
  const ruleHome = mkdtempSync(resolve('.cache', 'a-'))
  vi.stubEnv('USERPROFILE', resolve(h.directory, 'sandbox-user'))
  vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '1')
  const correction = vi.fn<AgyReasoner['runRaw']>().mockRejectedValue(new Error('unexpected correction'))
  const purposes: string[] = []
  // The scripted ACP peer offers read_file only. Keep both real host schemas and action envelopes.
  const master: Reasoner = {
    capabilities: { ...new AgyReasoner().capabilities, investigation: ['project_read'], host_tools: false, text: false },
    async run(role, input, schema, signal, config, session, observe) {
      const purpose = config!.prompt_purpose!
      purposes.push(purpose)
      expect(session?.investigation_tools?.nativeRead).toBeTypeOf('function')
      if (purpose === 'result') expect(JSON.parse(input).available_controls).toContain('resume_stalled')
      const dir = resolve(h.directory, purpose), project = resolve(dir, 'project')
      mkdirSync(project, { recursive: true })
      if (scenario === 'secret') writeFileSync(resolve(project, 'notes.txt'), 'password = "private-test-marker"\npublic line')
      else if (scenario === 'review-card') writeFileSync(resolve(project, 'init-dev-signing.ps1'), '$storePassword = $random\n"storePassword=$storePassword"')
      else {
        expect(config?.attachment_context?.archived).toBe(true)
        expect(config?.attachments).toEqual([])
        writeFileSync(resolve(project, 'request.py'), 'import secrets\ndef make():\n    password = secrets.token_urlsafe(24)\n    return password\n')
        for (const name of ['entry.txt', 'guide.txt']) writeFileSync(resolve(project, name), 'first\nprivate-test-marker\n')
      }
      const agy = new AgyReasoner({ binary: process.execPath, directory: resolve(ruleHome, purpose), timeout_ms: 10000,
        prefix: [resolve('tests/fixtures/agy-planning-read.mjs'), scenario === 'review-card' ? 'review-card-' + purpose : scenario, project] })
      agy.runRaw = correction
      return agy.run(role, input, schema, signal, { ...config!, ask_user: undefined }, session, observe)
    },
  }
  h.settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'fixture', api_key_env: '' }, deliveryIdentity())
  const { id, version, ...profile } = h.settings.agents().find(a => a.id === 'orchestrator')!
  h.settings.saveAgent(id, { ...profile, runtime: 'antigravity_cli', model: 'fixture', expected_version: version }, deliveryIdentity())
  const controller = new Orchestrator(h.store, h.engine, finishedWorker, master, h.effects, undefined, h.dispatcher)
  close.push(async () => {
    try { controller.close(); await h.close() }
    finally {
      vi.unstubAllEnvs()
      rmSync(ruleHome, { recursive: true, force: true, maxRetries: 4 })
    }
  })
  const { task, grant, approvals } = h.prepare([step])
  const detail = () => h.engine.taskGroup(task.id, task.owner)
  return { h, task, grant, approvals, controller, detail, worker, correction, purposes }
}

it.runIf(process.platform === 'win32')('requires separate owner decisions for a blocked inspection and the next discussion', async () => {
  const { h, task, grant, approvals, controller, detail, worker, correction } = blockedAgyNotice('review-card')
  h.effects.start()
  const decide = async (decision: 'reject' | 'approve') => {
    await vi.waitFor(() => expect(detail().native_requests?.[0]?.method).toBe('item/fileRead/requestApproval'), { timeout: 8000 })
    const before = detail(), request = before.native_requests![0]!
    expect(request).toMatchObject({ source: 'orchestrator', state: 'pending', params: { kind: 'read', range: '第 2 行' } })
    expect(JSON.stringify(request)).not.toMatch(/storePassword|\$random/)
    expect(request.params.path).toContain('init-dev-signing.ps1')
    const identity = deliveryIdentity(), body = { decision, expected_version: before.task.version }
    const respond = () => controller.questions.respond(task.id, request.id, body, identity)
    expect(() => controller.questions.respond(task.id, request.id, body, { ...identity, actor: 'other' })).toThrow()
    expect(() => controller.questions.respond(task.id, request.id, { ...body, answers: {} }, identity)).toThrow()
    expect(() => controller.questions.respond(task.id, request.id, { ...body, expected_version: before.task.version - 1 }, identity)).toThrow()
    expect(() => h.store.atomic(() => { respond(); throw new Error('rollback') })).toThrow('rollback')
    expect(detail().native_requests?.[0]?.id).toBe(request.id)
    expect(respond()).toEqual({ answered: request.id })
    expect(respond()).toEqual({ answered: request.id })
    await h.effects.idle()
    expect(detail().native_requests).toEqual([])
    return request.id
  }
  const first = await decide('reject')
  expect(readFileSync(resolve(h.directory, 'result', 'permission.txt'), 'utf8')).toBe('reject')
  expect(detail().task.reply).toContain('用户明确拒绝')
  const message = controller.message(task.id, { text: '这次可以再申请核对文件' }, deliveryIdentity())
  expect(await decide('approve')).not.toBe(first)
  expect(readFileSync(resolve(h.directory, 'task_message', 'permission.txt'), 'utf8')).toBe('once')
  const after = detail()
  expect(after.events.find(e => e.type === 'conversation.replied' && e.data.id === message.id)?.data.reply).toContain('已核对所选文件')
  expect(after.events.filter(e => e.data.source === 'owner').map(e => e.data.decision)).toEqual(['reject', 'approve'])
  expect(JSON.stringify(after.events)).not.toMatch(/init-dev-signing|storePassword|\$random/)
  expect(after.grant).toEqual(grant)
  expect(after.approvals).toEqual(approvals)
  expect(worker).toHaveBeenCalledOnce()
  expect(correction).not.toHaveBeenCalled()
}, 25000)

it.runIf(process.platform === 'win32')('keeps rejected AGY reads informational in both the blocked notice and the task inbox', async () => {
  const { h, task, grant, controller, detail, worker, correction, purposes } = blockedAgyNotice('secret')
  const decline = async () => {
    await vi.waitFor(() => expect(detail().native_requests?.[0]?.method).toBe('item/fileRead/requestApproval'), { timeout: 8000 })
    const current = detail(), pending = current.native_requests![0]!
    expect(pending.params.path).toContain('notes.txt')
    expect(JSON.stringify(pending.params)).not.toContain('private-test-marker')
    controller.questions.respond(task.id, pending.id, { decision: 'reject', expected_version: current.task.version }, deliveryIdentity())
    await h.effects.idle()
    return pending.id
  }
  h.effects.start()
  const first = await decline()
  const blocked = detail()
  expect(blocked.task.stage).toBe('waiting_input')
  expect(blocked.grant).toEqual(grant)
  const message = controller.message(task.id, { text: '请核查受阻原因' }, deliveryIdentity())
  expect(await decline()).not.toBe(first)
  const after = detail()
  const response = after.events.filter(e => e.type.startsWith('conversation.') && e.data.id === message.id).at(-1)?.data
  expect.soft(blocked.task.reply, JSON.stringify(blocked.events.find(e => e.type === 'orchestrator.notice_failed'))).toContain('用户明确拒绝')
  expect.soft(response).toMatchObject({ state: 'replied', reply: expect.stringContaining('用户明确拒绝') })
  expect(after.events.filter(e => e.data.source === 'owner').map(e => e.data.decision)).toEqual(['reject', 'reject'])
  for (const key of ['forwarded', 'control', 'invited_meeting_id']) expect(response).not.toHaveProperty(key)
  expect(after).toMatchObject({ task: blocked.task, grant, work_items: blocked.work_items, approvals: blocked.approvals })
  expect(after.events.filter(e => e.type === 'orchestrator.message').map(e => e.data.action ?? null)).toEqual([null])
  expect(JSON.stringify(after.events)).not.toMatch(/private-test-marker|orchestrator\.reconsider|orchestrator\.notice_failed/)
  expect(worker).toHaveBeenCalledOnce()
  expect(correction).not.toHaveBeenCalled()
  expect(purposes).toEqual(['result', 'task_message'])
  for (const purpose of purposes) {
    expect(readFileSync(resolve(h.directory, purpose, 'permission.txt'), 'utf8')).toBe('reject')
    expect(readFileSync(resolve(h.directory, purpose, 'prompts.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1)
  }
}, 25000)

it.runIf(process.platform === 'win32').each(['metering-batch-first', 'metering-batch-result-plain', 'metering-batch-result-control'] as const)(
  'reports partial AGY reads for a stalled worker with historical attachments and no new batch (%s)', async scenario => {
  const { h, task, grant, approvals, detail, worker, correction, purposes } = blockedAgyNotice(scenario)
  const archive = h.store.cluster.attachments
  const prior = await archive.save({ name: 'previous.txt', data: Buffer.from('private-archive-marker').toString('base64') }, task.owner)
  archive.bind([prior.id], task.id, task.owner)
  h.effects.start()
  await h.effects.idle()
  const after = detail()
  expect(purposes).toEqual(['result'])
  expect(after.task.stage).toBe('waiting_input')
  expect(after.grant).toEqual(grant)
  expect(after.approvals).toEqual(approvals)
  expect(after.task.blocked_items).toHaveLength(1)
  expect(after.task.blocker).toContain('network timeout')
  expect(after.task.reply, JSON.stringify(after.events.find(e => e.type === 'orchestrator.notice_failed'))).toContain('工作项仍受阻')
  expect(after.task.reply).toContain('network timeout')
  expect(after.task.reply).toContain('核验通过 3 次')
  expect(after.task.reply).toContain('文件缺失 1 次')
  expect(after.task.reply?.includes('已核对部分文件')).toBe(scenario === 'metering-batch-result-plain')
  expect(after.task.reply).not.toContain('resume_stalled')
  expect(after.task.reply).not.toBe(after.task.blocker)
  expect(after.events.filter(e => e.type === 'orchestrator.message')).toMatchObject([{ version_impact: 'display', data: { action: null } }])
  expect(after.events.some(e => e.data.reviewed_assignments || e.type === 'orchestrator.notice_failed')).toBe(false)
  const messages = h.store.memory.entries.list(task.id).filter(entry => entry.kind === 'agent.reply')
  expect(messages).toContainEqual(expect.objectContaining({ actor: 'host', content: after.task.reply }))
  expect(JSON.stringify([after.events, messages])).not.toMatch(/private-test-marker|private-archive-marker|request\.py|gone\.txt|entry\.txt|guide\.txt|token_urlsafe|def make/)
  expect(archive.list(task.id, task.owner)).toEqual([prior])
  expect(h.store.tickets.get(task.ticket_ids[0]!)!.assignments).toHaveLength(1)
  expect(worker).toHaveBeenCalledOnce()
  expect(correction).not.toHaveBeenCalled()
  expect(readFileSync(resolve(h.directory, 'result', 'prompts.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1)
}, 16000)

it('transports a final delivery decision through the real host and a scripted ACP process in the same turn', async () => {
  const h = deliveryHost(finishedWorker)
  h.settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'fixture', api_key_env: '' }, deliveryIdentity())
  const { id, version, ...profile } = h.settings.agents().find(a => a.id === 'orchestrator')!
  h.settings.saveAgent(id, { ...profile, runtime: 'antigravity_cli', model: 'fixture', expected_version: version }, deliveryIdentity())
  const agy = new AgyReasoner({ prefix: [resolve('tests/fixtures/agy-elicitation.mjs'), 'delivery'], directory: h.directory, timeout_ms: 10000 })
  const controller = new Orchestrator(h.store, h.engine, finishedWorker, agy, h.effects, undefined, h.dispatcher)
  close.push(async () => { controller.close(); await h.close() })
  const task = h.prepare([step]).task
  const detail = () => h.engine.taskGroup(task.id, task.owner)
  h.effects.start()
  await vi.waitFor(() => expect(detail().native_requests?.[0]?.source, detail().task.blocker).toBe('orchestrator'), { timeout: 6000 })
  const request = detail().native_requests![0]!
  expect(request.params.questions).toMatchObject([{ id: 'action' }, { id: 'checks', multi_select: true }, { id: 'note' }])
  expect(() => controller.questions.respond(task.id, request.id, { expected_version: detail().task.version, decision: 'approve',
    answers: { action: ['重新打包'], checks: ['归档'], note: ['保留原版'] } }, deliveryIdentity())).toThrow('完整回答')
  expect(detail().native_requests?.[0]?.id).toBe(request.id)
  expect(detail().events.some(e => e.type === 'orchestrator.question_answered')).toBe(false)
  controller.questions.respond(task.id, request.id, { expected_version: detail().task.version, decision: 'approve',
    answers: { action: ['重新打包'], checks: ['归档', '前端'], note: ['保留原版'] } }, deliveryIdentity())
  await h.effects.idle()
  const after = detail()
  expect(after.task).toMatchObject({ reply: '已收到复验选择，暂缓交付。', stage: 'verifying', grant_id: task.grant_id })
  expect(after.native_requests).toEqual([])
  expect(after.events.filter(e => e.type === 'orchestrator.message' && e.data.thread_id === 'form-session')).toHaveLength(1)
  expect(after.events.some(e => e.type === 'orchestrator.notice_failed' || e.type === 'conversation.queued')).toBe(false)
  expect(JSON.stringify(after.events)).not.toMatch(/not-for-events|保留原版/)
  const memory = h.store.memory.entries.list(task.id)
  const answer = memory.find(m => m.kind === 'user.answer')!
  expect(answer.content).toContain('保留原版')
  expect(answer.content).not.toContain('请选择')
}, 15000)

it('resumes the original decision only after a complete, committed response to its own form', async () => {
  const resumed = vi.fn()
  const h = incident(finishedWorker, { async run(_, input, _schema, _signal, config) {
    expect(JSON.parse(input).source).toBe('delivery.decision')
    const result = await config!.ask_user!([decisionQuestion, { id: 'checks', question: '复验范围', multi_select: true,
      allow_custom: false, options: [{ label: 'Web' }, { label: '交付' }] }])
    resumed(result)
    return reply({ reply: '已收到决定，等待修订计划。', control: null, questions: [] })
  } })
  await vi.waitFor(() => expect(h.detail().native_requests?.[0]?.source).toBe('orchestrator'))
  const pending = h.detail().native_requests![0]!, version = h.detail().task.version
  expect(pending.communication?.state).toBe('ready')
  const identity = deliveryIdentity(), body = { expected_version: version, decision: 'approve',
    answers: { p6_delivery_decision: ['补打包并复验'], checks: ['Web', '交付'] } }
  const handle = (value = body, actor = identity) => h.controller.questions.respond(h.id, pending.id, value, actor)
  expect(() => handle(body, { ...identity, actor: 'other' })).toThrow()
  expect(() => handle({ ...body, expected_version: version - 1 })).toThrow('版本')
  expect(() => handle({ ...body, answers: { ...body.answers, checks: ['其他'] } })).toThrow('完整')
  expect(() => h.store.atomic(() => { handle(); throw new Error('rollback') })).toThrow('rollback')
  expect(resumed).not.toHaveBeenCalled()
  expect(h.detail().native_requests![0]?.id).toBe(pending.id)
  expect(handle()).toEqual({ answered: pending.id })
  expect(handle()).toEqual({ answered: pending.id })
  expect(() => handle(body, deliveryIdentity())).toThrow()
  await h.effects.idle()
  expect(resumed).toHaveBeenCalledExactlyOnceWith({ answers: body.answers })
  expect(h.detail().task.stage).toBe('verifying')
  expect(h.detail().native_requests).toEqual([])
  expect(h.events().filter(e => e.type === 'orchestrator.question_answered')).toHaveLength(1)
  expect(h.events().some(e => e.type === 'orchestrator.notice_failed')).toBe(false)
})

it.each(['approve', 'reject'])('keeps a new question in a submitted decision separate from worker relay IDs (%s)', async decision => {
  const messages: string[] = []
  const h = incident(finishedWorker, { async run(_, input) {
    const ctx = JSON.parse(input)
    if (ctx.source === 'delivery.decision') {
      expect(ctx.questions).toEqual([])
      return reply({ reply: '25/28，暂缓交付。', control: null, questions: [decisionQuestion] })
    }
    messages.push(ctx.message)
    return reply({ reply: '已记录。', forward: null })
  } })
  await h.effects.idle()
  const before = h.detail()
  expect(before.task.stage).toBe('verifying')
  expect(before.task.reply).toContain('25/28')
  expect(h.events().some(e => e.type === 'orchestrator.notice_failed')).toBe(false)
  const request = before.native_requests![0]!
  expect(request.params.questions).toEqual([decisionQuestion])
  h.controller.questions.recover()
  const identity = deliveryIdentity(), body = { expected_version: before.task.version, decision,
    answers: { p6_delivery_decision: ['补打包并复验'] } }
  for (let i = 0; i < 2; i++) h.controller.questions.respond(h.id, request.id, body, identity)
  await h.effects.idle()
  expect(messages).toEqual(decision === 'approve' ? ['问题 1 的回答：补打包并复验'] : [])
  expect(h.detail().native_requests).toEqual([])
  expect(h.detail().task.grant_id).toBe(before.task.grant_id)
  expect(h.detail().task.stage).toBe('verifying')
})

it.each(['display', 'execution'] as const)('tracks deferred question scope across %s updates', async impact => {
  const h = incident(finishedWorker, { async run() { return reply({ reply: '待确认', control: null, questions: [decisionQuestion] }) } })
  await h.effects.idle()
  const { task, native_requests } = h.detail(), item = native_requests![0]!
  task.version++
  h.store.cluster.groups.save(task)
  h.store.cluster.events.add({ task_group_id: task.id, type: impact === 'display' ? 'orchestrator.message' : 'execution.paused',
    version_impact: impact, version: task.version, data: { request_id: 'different-worker' }, at: new Date().toISOString() })
  const cmd = deliveryIdentity(), answer = () => h.controller.questions.respond(task.id, item.id,
    { decision: 'reject', expected_version: task.version }, cmd)
  if (impact === 'display') {
    expect(h.detail().native_requests?.map(q => q.id)).toContain(item.id)
    answer(); answer()
    expect(h.events().filter(e => e.type === 'orchestrator.question_cancelled')).toHaveLength(1)
  } else {
    expect(h.detail().native_requests).toEqual([])
    expect(answer).toThrow()
    expect(h.events().filter(e => e.type === 'orchestrator.question_expired')).toHaveLength(1)
  }
})

it('expires controller questions on cancellation and never resumes a later turn', async () => {
  const h = incident(finishedWorker, { async run(_, _input, _schema, _signal, config) {
    await config!.ask_user!([decisionQuestion])
    return reply({ reply: '失效结果', control: 'deliver', questions: [] })
  } })
  await vi.waitFor(() => expect(h.detail().native_requests?.[0]?.source).toBe('orchestrator'))
  const pending = h.detail().native_requests![0]!
  h.controller.cancel(h.id)
  await h.effects.idle()
  expect(h.detail().native_requests).toEqual([])
  expect(() => h.controller.questions.respond(h.id, pending.id, { expected_version: h.detail().task.version, decision: 'reject' }, deliveryIdentity())).toThrow()
  expect(h.detail().task.stage).toBe('verifying')
})

it('does not interpret a declined question as approval to deliver', async () => {
  const h = incident(finishedWorker, { async run(_, _input, _schema, _signal, config) {
    expect(await config!.ask_user!([decisionQuestion])).toEqual({ answers: {} })
    expect(await config!.ask_user!([{ id: 'again', question: '还有补充说明吗？' }])).toEqual({ answers: {} })
    return reply({ reply: '错误地决定交付', control: 'deliver', questions: [] })
  } })
  await vi.waitFor(() => expect(h.detail().native_requests?.[0]?.source).toBe('orchestrator'))
  const pending = h.detail().native_requests![0]!
  h.controller.questions.respond(h.id, pending.id, { expected_version: h.detail().task.version, decision: 'reject' }, deliveryIdentity())
  await h.effects.idle()
  expect(h.detail().task.reply).toContain('回答已取消')
  expect(h.events().filter(e => e.type === 'orchestrator.question_requested')).toHaveLength(1)
  expect(h.detail().task.stage).toBe('verifying')
  expect(h.detail().delivery?.manifest?.master_decision).toBeUndefined()
})

it.each([{ ready_step_id: 'build' }, { targets: [{ step_id: 'build', instruction: 'redo' }] },
  { answers: [{ id: 'technical', answer: 'yes' }] }])('rejects unrelated arguments on an otherwise safe recovery %j', async extra => {
  const h = setup({ async run(_, _input, _schema, _signal, _config, session) {
    session!.event('session.started', { thread_id: 'worker' })
    throw Object.assign(new Error('network timeout'), { retryAfter: '0' })
  } }, controls => ({ ...resume(controls), ...extra }))
  await h.effects.idle()
  expect(h.calls).toEqual([['resume_stalled']])
  expect(h.detail().task.stage).toBe('waiting_input')
  expect(h.store.tickets.get(h.start.task.ticket_ids[0]!)!.assignments).toHaveLength(1)
  expect(h.detail().events.some(e => e.type === 'orchestrator.notice_failed')).toBe(true)
})

// Use the real dispatcher, effect queue, plan and probe. Only native calls are synthetic.
function incident(worker: Reasoner, master: Reasoner, textApi = false) {
  const h = deliveryHost(worker)
  if (textApi) textFileApi(h.store, master)
  const controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  close.push(async () => { controller.close(); await h.close() })
  const path = resolve(h.directory, 'validation.txt')
  writeFileSync(path, 'missing field: local_evidence')
  const start = h.prepare([step]), id = start.task.id
  const group = h.store.cluster.groups.get(id)!
  group.mode = 'plan'
  h.store.cluster.groups.save(group)
  h.effects.start()
  return { ...h, id, path, controller, detail: () => h.engine.taskGroup(id, 'local-owner'),
    events: () => h.store.cluster.events.list(0, id, 1000),
    attempt: () => h.store.tickets.get(start.task.ticket_ids[0]!)!.assignments.at(-1)! }
}

it('accepts plain incident explanations even when a recovery is available, without resuming from pasted data', async () => {
  const text = '旧进程中断，文件仍在。示例如下。\n\n```json\n{"control":"resume_stalled"}\n```'
  const worker = vi.fn<Reasoner['run']>(async (_, _input, _schema, _signal, _config, session) => {
    session!.event('session.started', { thread_id: 'worker' })
    throw Object.assign(new Error('network timeout'), { retryAfter: '0' })
  })
  const h = incident({ run: worker }, {
    capabilities: { ...new AgyReasoner().capabilities, text: true, host_tools: true },
    async run(_, input, schema, _signal, config, session) {
      const context = JSON.parse(input)
      expect(context.available_controls).toContain('resume_stalled')
      expect(context.delivery_instruction).toBeUndefined()
      expect(config!.output_mode).toBe('text')
      expect(schema.type).toBe('string')
      expect(session!.host_tools!.definitions.map(t => t.name)).toContain('agents_record_decision')
      return reply(text)
    },
  })
  await h.effects.idle()
  expect(h.detail().task).toMatchObject({ stage: 'waiting_input', reply: text })
  expect(worker).toHaveBeenCalledOnce()
})

it.each([false, true])('checks project evidence after an AGY disconnect without upgrading unknown effects (commands=%s)', async commands => {
  const attempts: (string | undefined)[] = [], checks: string[] = []
  const h = incident({ async run(_, _input, _schema, _signal, _config, session) {
    attempts.push(session!.resumed_thread)
    session!.event('session.started', { thread_id: 'worker' })
    session!.submission!('accepted')
    if (attempts.length > 1) return reply({ state: 'ready', summary: '已完成' }, 'worker')
    for (let i = 0; i < 28; i++) {
      const name = !commands || i < 21 ? 'read_file' : i === 27 ? 'update_steps' : 'run_command'
      const data = { toolCallId: 'tool-' + i, name, kind: name === 'read_file' ? 'read' : 'execute' }
      session!.event('native.tool', { ...data, sessionUpdate: 'tool_call', status: 'in_progress' })
      session!.event('native.tool', { ...data, sessionUpdate: 'tool_call_update', status: 'completed' })
    }
    throw Object.assign(new Error('AGY 网络连接中断（上游返回网络错误），本轮未完成；请检查网络或代理连接。'), { retryAfter: '0' })
  } }, { async run(_, input, _schema, _signal, _config, session) {
    const ctx = JSON.parse(input)
    if (ctx.source === 'delivery.decision') return reply({ control: 'deliver', reply: '已完成', questions: [] })
    expect(session).toMatchObject({ purpose: 'master_readonly', network_access: true, read_only: true })
    expect(ctx.recovery).toMatchObject({ tool_records_complete: true, error_class: 'transient',
      side_effects: commands ? 'external_or_unknown' : 'none' })
    expect(ctx.available_controls).toEqual(commands ? [] : ['resume_stalled'])
    const seen = ctx.inspection_results
    if (seen.length) {
      expect(ctx.after_inspection).not.toMatch(/control|questions|核查结论、关键依据、影响及下一步|最终 JSON/)
      expect(ctx.after_inspection).toContain('用户或验收标准要求逐字列出的证据')
      expect(ctx.after_inspection).not.toMatch(/将具体证据逐字写进 reply|不要发中间消息、Markdown/)
    } else {
      expect(ctx.reporting_instruction).toBe(USER_REPLY_INSTRUCTIONS)
      expect(ctx.after_inspection).toBeUndefined()
    }
    if (!seen.length) return reply({ response: { action: 'project_read', path: '../outside', start_line: 1, lines: 2 } })
    // The explicitly text-only API sees the two distinct receipts.
    const offset = seen.length - 1
    if (offset === 0) {
      expect(seen[0].result.error).toBe('project_probe_denied')
      return reply({ response: { action: 'project_read', path: 'validation.txt', start_line: 1, lines: 2 } })
    }
    expect(offset).toBe(1)
    checks.push(seen[1].result.content)
    return reply({ response: { ...resume(ctx.available_controls), reply: '核查完成', questions: [] } })
  } }, true)
  await h.effects.idle()
  expect(checks, JSON.stringify(h.events().find(e => e.type === 'orchestrator.notice_failed'))).toEqual(['missing field: local_evidence'])
  expect(readFileSync(h.path, 'utf8')).toBe('missing field: local_evidence')
  expect(attempts).toEqual(commands ? [undefined] : [undefined, 'worker'])
  expect(h.detail().task.stage).toBe(commands ? 'waiting_input' : 'completed')
  if (commands) expect(h.detail().task.blocker).toContain('网络连接中断')
  const progress = h.events().filter(e => e.type === 'collaboration.progress')
  expect(progress.length).toBeGreaterThanOrEqual(2)
  expect(JSON.stringify(progress)).not.toContain('local_evidence')
}, 15000)

it.each(['resolve', 'pause'] as const)('requests one linked planner opinion and rechecks the attempt before acting (%s)', async route => {
  let workers = 0, planners = 0, decisions = 0
  const h = incident({ async run(_, _input, _schema, _signal, _config, session) {
    session!.event('session.started', { thread_id: 'worker' })
    return reply(++workers === 1 ? { state: 'blocked', summary: '技术路线需要复核' } : { state: 'ready', summary: '已修正' }, 'worker')
  } }, { async run(role, input) {
    const ctx = JSON.parse(input)
    if (role === 'planner') {
      planners++
      expect(ctx.network_access).toBe(true)
      expect(ctx.meeting_test.available).toBe(false)
      if (route === 'pause') {
        const current = h.store.cluster.groups.get(h.id)!
        current.paused = true
        current.version++
        h.store.cluster.groups.save(current)
      }
      return reply({ response: { text: '建议修正字段映射', next: 'done', draft: '', review: 'none', participation: 'auto' } }, 'planner')
    }
    if (ctx.source === 'delivery.decision') return reply({ control: 'deliver', reply: '已完成', questions: [] })
    decisions++
    if (decisions === 1) {
      expect(ctx.planner_invite_available).toBe(true)
      return reply({ reply: '请规划核查', questions: [], invite_planner: { topic: '核实技术路线' } })
    }
    expect(ctx.planner_invite_available).toBe(false)
    expect(ctx.planner_conclusion).toBe('建议修正字段映射')
    return reply({ reply: '按原计划修复', questions: [], control: 'rework_steps', targets: [{ step_id: 'build', instruction: '修正字段映射' }] })
  } })
  await h.effects.idle()
  const events = h.events()
  expect(events.filter(e => e.type === 'orchestrator.notice_failed')).toEqual([])
  expect(events.filter(e => e.data.action === 'invite_planner')).toHaveLength(1)
  const roomId = events.find(e => e.data.action === 'invite_planner')!.data.recovery_meeting_id as string
  const room = h.controller.meetings.get(roomId, 'local-owner')
  if (route === 'pause') {
    expect(room.state).toBe('paused')
    expect(room.return_result).toBeUndefined()
    expect(room.entries.some(entry => entry.author === 'planner')).toBe(false)
  } else expect(room.return_result).toEqual({ mode: 'auto', status: 'sent' })
  expect(planners).toBe(1)
  expect(decisions).toBe(route === 'pause' ? 1 : 2)
  expect(workers).toBe(route === 'pause' ? 1 : 2)
  expect(h.detail().task.stage).toBe(route === 'pause' ? 'waiting_input' : 'completed')
}, 15000)

it('retains the original worker failure when the controller itself exhausts quota', async () => {
  const h = incident({ async run(_, _input, _schema, _signal, _config, session) {
    session!.event('session.started', { thread_id: 'worker' })
    throw new Error('原生结构化输出校验失败：格式纠正未完成。')
  } }, { async run() { throw new Error('AGY 模型额度已用尽，本轮未完成。') } })
  await h.effects.idle()
  expect(h.detail().task.blocker).toContain('结构化输出校验失败')
  expect(h.events().filter(e => e.type === 'orchestrator.notice_failed').map(e => e.data.reason)).toEqual([expect.stringContaining('额度已用尽')])
  expect(h.events().some(e => e.type === 'execution.auto_resumed')).toBe(false)
})

it.each(['config_disconnect', 'model_rejected', 'timeout_after_retry'] as const)('keeps AGY setup failures out of task replay but permits explicit resume: %s', async kind => {
  const attempts: (string | undefined)[] = []
  const h = setup({ async run(_, input, schema, signal, config, session) {
    attempts.push(session!.resumed_thread)
    session!.submission!('starting')
    session!.event('session.started', { thread_id: 'worker' })
    if (attempts.length === 1) {
      if (kind === 'timeout_after_retry') throw new BeforePromptTimeout('AGY 启动超时，未发送本轮内容。', true)
      throw new BeforePromptFailure('原生 AGY 设置模型时被拒绝，未发送本轮内容。', kind)
    }
    return reply({ state: 'ready', summary: '手动恢复成功' }, 'worker')
  } }, resume)
  await h.effects.idle()
  const transient = kind !== 'model_rejected'
  expect(h.dispatcher.recovery(h.attempt().id)).toMatchObject({
    error_class: transient ? 'transient' : 'unknown', tool_records_complete: true, submission: 'not_sent', side_effects: 'none',
    ...(transient ? { startup_retry_handled: true } : {}),
  })
  expect(h.attempt().report?.summary).not.toContain('可能存在部分操作')
  expect(h.calls).toEqual([[]])
  await expect(h.engine.autoResumeStalled(h.id, [h.start.task.ticket_ids[0]!], 'retry', deliveryIdentity()))
    .rejects.toMatchObject({ code: transient ? 'recovery_limit' : 'not_transient' })
  h.engine.resumeTaskExecution(h.id, { expected_version: h.detail().task.version }, deliveryIdentity())
  await h.effects.idle()
  expect(attempts).toEqual([undefined, 'worker'])
  expect(h.detail().task.stage).toBe('completed')
}, 10000)

it.each(['untyped', 'prior submission', 'tool', 'denied'])('preserves unsafe evidence across AGY setup failure: %s', async kind => {
  const h = setup({ async run(_, input, schema, signal, config, session) {
    if (kind === 'prior submission') session!.submission!('accepted')
    session!.submission!('starting')
    session!.event('session.started', { thread_id: 'worker' })
    if (kind === 'tool') session!.event('native.tool', { id: 'read', status: 'started', name: 'read_file' })
    if (kind === 'denied') session!.event('permission.rejected', {})
    if (kind === 'untyped') throw Object.assign(new Error('AGY 启动超时，未发送本轮内容。'), { kind: 'config_disconnect' })
    throw new BeforePromptFailure('AGY 获取模型配置时连接中断。', 'config_disconnect')
  } }, resume)
  await h.effects.idle()
  expect(h.dispatcher.recovery(h.attempt().id)).toMatchObject({ error_class: kind === 'denied' ? 'permission' : 'transient',
    tool_records_complete: false, submission: 'starting', side_effects: 'external_or_unknown' })
  expect(h.calls).toEqual([[]])
  await expect(h.engine.autoResumeStalled(h.id, [h.start.task.ticket_ids[0]!], 'retry', deliveryIdentity()))
    .rejects.toMatchObject({ code: 'unsafe_replay' })
}, 10000)

it.each(['startup-hang', 'no-turn-ack'])('only retries confirmed pre-submit timeout: %s', async scenario => {
  const before = scenario === 'startup-hang'
  const adapter = new CodexReasoner({ prefix: [resolve('tests/fixtures/' + (before ? 'codex-server.mjs' : 'native-codex-server.mjs')), scenario],
    timeout_ms: 10000, startup_timeout_ms: 1200 })
  const times: number[] = []
  const h = setup({ async run(...args) {
    times.push(Date.now())
    if (times.length === 1) return adapter.run(...args)
    return reply({ state: 'ready', summary: '恢复成功' }, 'worker')
  } }, resume)
  await h.effects.idle()
  const first = h.store.tickets.get(h.start.task.ticket_ids[0]!)!.assignments[0]!
  expect(h.dispatcher.recovery(first.id)).toMatchObject({ error_class: 'transient', tool_records_complete: before, submission: before ? 'not_sent' : 'sending',
    side_effects: before ? 'none' : 'external_or_unknown' })
  expect(times).toHaveLength(before ? 2 : 1)
  if (before) expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(6200)
  else expect(h.calls).toEqual([[]])
}, 20000)

it.each(['fake timeout', 'cleanup failed', 'approval pending'])('never replays an unproven startup: %s', async kind => {
  const h = setup({ async run(_, input, schema, signal, config, session) {
    session!.submission!('starting')
    session!.event('session.started', { thread_id: 'worker' })
    if (kind === 'approval pending') {
      session!.submission!('sending')
      session!.submission!('accepted')
      void session!.request('item/commandExecution/requestApproval', { command: 'echo test' }).catch(() => {})
    }
    if (kind === 'cleanup failed') throw new NativeExitUnconfirmed()
    throw new Error('Codex 启动超时，尚未发送任务。')
  } }, resume)
  await h.effects.idle()
  expect(h.dispatcher.recovery(h.attempt().id)).toMatchObject({ side_effects: 'external_or_unknown' })
  expect(h.calls).toEqual([[]])
}, 10000)

it('charges controller-directed upstream repairs to the same plan and stops after three rounds', async () => {
  const turns: string[] = []
  const h = setup({ run: async (_, input, schema, signal, config, session) => {
    const id = session!.resumed_thread ?? JSON.parse(input).work_item.id
    session!.event('session.started', { thread_id: id })
    turns.push(id)
    return reply(id === 'build' ? { state: 'ready', summary: '接口' } : { state: 'blocked', summary: '上游 build 字段不匹配' }, id)
  } }, controls => controls.includes('rework_steps') ? {
    control: 'rework_steps', targets: [{ step_id: 'build', instruction: '修复字段' }, { step_id: 'consumer', instruction: '检查新字段' }],
  } : {}, [step, { ...step, id: 'consumer', role: 'analyst', depends_on: ['build'] }])
  await h.effects.idle()
  expect(h.calls, h.detail().task.blocker).toEqual([['rework_steps'], ['rework_steps'], ['rework_steps'], []])
  expect(turns).toEqual(Array(4).fill(['build', 'consumer']).flat())
  expect(h.detail().task.automation![h.start.plan!.hash]!.reworks).toBe(3)
  expect(() => h.engine.reworkSteps(h.id, [{ step_id: 'consumer', instruction: '改派' }], deliveryIdentity())).toThrow('已返工 3 轮')
}, 15000)

it('wakes without a user, backs off on disconnect and timeout, honors Retry-After and persists both limits', async () => {
  const times: number[] = []
  const h = setup({ run: async (_, input, schema, signal, config, session) => {
    const thread = session!.resumed_thread ?? JSON.parse(input).work_item.id
    session!.event('session.started', { thread_id: thread })
    if (times.length < 2 || thread === 'next') session!.event('session.turn', { thread_id: thread, turn_id: crypto.randomUUID() })
    times.push(Date.now())
    if (times.length === 1) throw new Error('ECONNRESET')
    if (times.length === 2) throw new Error('stream timeout')
    if (thread === 'next') throw Object.assign(new Error('429'), { headers: { 'Retry-After': '1' } })
    return reply({ state: 'ready', summary: '恢复成功' }, thread)
  } }, resume, [step, { ...step, id: 'next', depends_on: ['build'] }])
  await h.effects.idle()
  expect(times, h.detail().task.blocker).toHaveLength(5)
  for (const [i, delay] of [5000, 15000, 0, 1000].entries()) expect(times[i + 1]! - times[i]!).toBeGreaterThanOrEqual(delay)
  expect(times[4]! - times[3]!).toBeLessThan(5000)
  const [first, second] = h.start.task.ticket_ids
  expect(h.calls).toEqual([['resume_stalled'], ['resume_stalled'], ['resume_stalled'], []])
  const reopened = new Store(h.filename)
  try {
    expect(reopened.cluster.groups.get(h.id)!.automation![h.start.plan!.hash]).toEqual({
      reworks: 0, recoveries: { [first!]: 2, [second!]: 1 } })
  } finally { reopened.close() }
  await expect(h.engine.autoResumeStalled(h.id, [second!], 'retry', deliveryIdentity())).rejects.toMatchObject({ code: 'recovery_limit' })
}, 45000)

it.each(['external', 'missing record', '401', 'quota', 'sandbox denied', 'model_missing', 'ENOENT', 'step limit'])('stops and reports %s without duplicate communication', async kind => {
  const h = setup({ run: async (_, input, schema, signal, config, session) => {
    session!.event('session.started', { thread_id: 'worker' })
    session!.event('session.turn', { thread_id: 'worker', turn_id: crypto.randomUUID() })
    if (kind === 'external' || kind === 'missing record') {
      const item = { id: 'op', type: kind === 'external' ? 'http_post' : 'read_file' }
      session!.event('item/started', { item })
      if (kind === 'external') session!.event('item/completed', { item })
    }
    throw new Error(kind + ' network timeout Retry-After: 0')
  } }, resume)
  await h.effects.idle()
  const ticketId = h.start.task.ticket_ids[0]!, assignmentId = h.attempt().id
  h.effects.enqueue('communication', 'duplicate', { ticketId, assignmentId })
  await h.effects.idle()
  expect(h.calls).toEqual(kind === 'step limit' ? [['resume_stalled'], ['resume_stalled'], []] : [[]])
  expect(h.detail().task).toMatchObject({ stage: 'waiting_input', reply: '请核对' })
  const unsafe = kind === 'external' || kind === 'missing record'
  if (unsafe) expect(h.dispatcher.recovery(assignmentId)).toMatchObject({ side_effects: 'external_or_unknown', tool_records_complete: kind === 'external' })
  await expect(h.engine.autoResumeStalled(h.id, [ticketId], 'retry', deliveryIdentity())).rejects.toMatchObject({
    code: unsafe ? 'unsafe_replay' : kind === 'step limit' ? 'recovery_limit' : 'not_transient' })
}, 10000)

it.each(['technical', '业务选择是什么？', '是否允许扩权访问目录？', 'mixed'])('routes the entire batch: %s', async kind => {
  const facts = ['测试命令是什么？', '文件路径在哪里？', '接口字段是什么？']
  const questions = (kind === 'technical' ? facts : kind === 'mixed' ? [...facts, '是否批准发布？'] : [kind])
    .map((question, i) => ({ question, id: String(i) }))
  const answers = ['pnpm test', 'src/main.ts', 'count'].map((answer, i) => ({ id: String(i), answer }))
  let result: unknown
  const h = setup({ run: async (_, input, schema, signal, config, session) => {
    result = await session!.request('item/tool/requestUserInput', { questions })
    return reply({ state: 'ready', summary: 'done' }, 'worker')
  } }, controls => controls.includes('answer_worker_questions') ? { control: 'answer_worker_questions', answers } : { questions })
  const request = () => h.attempt()?.native?.requests?.[0]
  await vi.waitFor(() => expect(request()?.answered_by ?? request()?.communication?.state).toBe(kind === 'technical' ? 'orchestrator' : 'ready'), { timeout: 5000 })
  const pending = request()!
  h.effects.enqueue('communication', 'duplicate', { ticketId: pending.ticket_id, assignmentId: pending.assignment_id, requestId: pending.id })
  if (kind === 'technical') {
    await h.effects.idle()
    expect(result).toEqual({ answers: Object.fromEntries(answers.map(a => [a.id, { answers: [a.answer] }])) })
    expect(h.detail().events.find(e => e.type === 'worker.questions_answered')?.data.actor).toBe('orchestrator')
    expect(h.detail().task.stage).toBe('completed')
  } else {
    expect(pending.communication?.questions).toEqual(questions)
    expect(result).toBeUndefined()
    h.dispatcher.respond(h.id, pending.id, { decision: 'reject', expected_version: h.detail().task.version }, deliveryIdentity())
    await h.effects.idle()
  }
  expect(h.calls).toEqual(kind === 'technical' ? [['answer_worker_questions']] : [[]])
}, 10000)

it('cancels recovery when the user closes the review room during backoff without changing the task', async () => {
  let workers = 0, decisions = 0
  const h = incident({ async run(_, _input, _schema, _signal, _config, session) {
    session!.event('session.started', { thread_id: 'worker' })
    if (++workers > 2) return reply({ state: 'ready', summary: '不应自动执行' }, 'worker')
    session!.event('session.turn', { thread_id: 'worker', turn_id: crypto.randomUUID() })
    throw Object.assign(new Error('ECONNRESET'), { retryAfter: workers === 1 ? '0' : '2' })
  } }, { async run(role, input) {
    if (role === 'planner') return reply({ response: { text: '可在原范围重试', next: 'done', draft: '', review: 'none', participation: 'auto' } }, 'planner')
    const ctx = JSON.parse(input)
    if (!ctx.source_ticket_id) return reply({ reply: '完成', questions: [] })
    if (++decisions === 2) return reply({ reply: '复核重试条件', questions: [], invite_planner: { topic: '网络恢复' } })
    return reply({ reply: '请求恢复', questions: [], control: 'resume_stalled' })
  } })
  await vi.waitFor(() => expect(h.events().filter(e => e.type === 'collaboration.progress'
    && String(e.data.text).includes('等待退避'))).toHaveLength(2), { timeout: 5000 })
  const invitation = h.events().find(e => e.data.action === 'invite_planner')!
  const room = h.controller.meetings.get(String(invitation.data.recovery_meeting_id), 'local-owner')
  const version = h.detail().task.version
  h.controller.meetings.update(room.id, { action: 'end', expected_version: room.version }, deliveryIdentity())
  expect(h.detail().task.version).toBe(version)
  await h.effects.idle()
  expect(decisions).toBe(3)
  expect(workers).toBe(2)
  expect(h.events().filter(e => e.type === 'execution.auto_resumed')).toHaveLength(1)
  expect(h.detail().task.stage).toBe('waiting_input')
}, 10000)

it('rechecks host liveness in the final recovery transaction even for zero delay', async () => {
  const h = setup({ async run(_, _input, _schema, _signal, _config, session) {
    session!.event('session.started', { thread_id: 'worker' })
    throw Object.assign(new Error('ECONNRESET'), { retryAfter: '0' })
  } }, () => ({}))
  await h.effects.idle()
  const previous = h.attempt().id
  await expect(h.engine.autoResumeStalled(h.id, [h.start.task.ticket_ids[0]!], 'retry', deliveryIdentity(),
    () => { throw new Error('stale host review') })).rejects.toThrow('stale host review')
  expect(h.attempt().id).toBe(previous)
  expect(h.detail().events.some(e => e.type === 'execution.auto_resumed')).toBe(false)
}, 10000)
