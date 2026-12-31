/** Master inbox, fixed-target forwarding and recovery use real SQLite, Engine, Effects and native protocol fixtures. */
import { afterEach, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { NativeSessionUnavailable, BeforePromptTimeout } from '../src/executor/adapters/native-session.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { steeringHost, identity } from './fixtures/steering.ts'
import { taskSteering } from '../src/cluster/steering.ts'
import { ClusterError, type TaskMessage } from '../src/cluster/model.ts'
import { planFor } from './fixtures/meeting-plan.ts'

const hosts: ReturnType<typeof steeringHost>[] = []
afterEach(async () => { for (const h of hosts.splice(0)) await h.close() })
const host = (master: Reasoner) => { const h = steeringHost('steer', undefined, master); hosts.push(h); return h }
const message = (h: ReturnType<typeof host>, taskId: string, id: string) => h.store.cluster.events.recent(taskId)
  .filter(event => event.type.startsWith('conversation.') && event.data.id === id).at(-1)!.data as unknown as TaskMessage
async function ready(h: ReturnType<typeof host>, taskId: string) {
  await vi.waitFor(() => expect(taskSteering(h.store).view(taskId, 'local-owner').targets.some(target => target.available)).toBe(true), { timeout: 4000 })
}
const protocol = (h: ReturnType<typeof host>) => readFileSync(join(h.directory, 'protocol.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
async function pendingManualRevision(h: ReturnType<typeof host>, id: string) {
  await vi.waitFor(() => {
    const { task } = h.engine.taskGroup(id, 'local-owner')
    expect(task.pending_revision?.stage, task.planning?.error).toBe('plan')
  })
  const { pending_plan, pending_envelope, plan } = h.engine.taskGroup(id, 'local-owner')
  expect(pending_plan?.changes?.base_hash).toBe(plan!.hash)
  expect(pending_plan?.execution).toBeUndefined()
  expect(pending_envelope).toMatchObject({ working_directory: h.directory, tools: ['native'], network_access: false, max_workers: 1 })
}

it.each(['unsent', 'submitted', 'plain error'])('uses AGY setup receipts for manual resend from the actual failure event (%s)', async outcome => {
  const h = host({ async run() { throw new Error('unexpected') } })
  const settings = new ClusterSettings(h.store), config = settings.read()
  config.agents.find(a => a.id === 'orchestrator')!.runtime = 'antigravity_cli'
  h.store.set('cluster-configuration', config)
  const mock = vi.spyOn((h.orchestrator as any).agy as Reasoner, 'run').mockImplementation(async (_r, _i, _s, _signal, _c, session) => {
    if (outcome === 'plain error') throw new Error('原生 AGY 启动超时，未发送工作项目标。')
    if (outcome === 'submitted') session!.event('session.turn', { turn_id: 'submitted' })
    throw new BeforePromptTimeout('startup timeout before submission')
  })
  const task = h.engine.createTaskGroup({ goal: '进度', title: '合成任务' }, identity()).task
  const original = h.orchestrator.message(task.id, { text: '当前进度' }, identity())
  h.effects.start(); await h.effects.idle('master_message')
  const failed = message(h, task.id, original.id)
  expect(failed.state).toBe('failed')
  expect(mock).toHaveBeenCalledTimes(1)
  const retry = () => h.orchestrator.resendMessage(task.id, original.id, identity())
  if (outcome !== 'unsent') expect(retry).toThrow('状态已变更')
  else {
    expect(failed.submission).toMatchObject({ runtime: 'antigravity_cli', stage: 'startup_timeout', state: 'not_sent' })
    expect(retry().id).toBe(retry().id)
    await h.effects.idle('master_message')
    expect(mock).toHaveBeenCalledTimes(2)
  }
})

it('discusses recorded task history without project tools when the directory disappears', async () => {
  const run = vi.fn<Reasoner['run']>(async () => ({ thread_id: 'safe', turn_id: crypto.randomUUID(), output: { reply: '暂无执行记录。', forward: null } }))
  const h = host({ run }), project_id = 'missing-root'
  h.store.cluster.projects.add({ id: project_id, name: '临时目录', owner: 'local-owner', working_directory: join(h.directory, 'missing'), created_at: '' })
  const task = h.engine.createTaskGroup({ project_id, goal: '核查', title: '核查' }, identity()).task
  const ask = async () => {
    const item = h.orchestrator.message(task.id, { text: '进度' }, identity())
    await h.effects.idle('master_message'); return message(h, task.id, item.id)
  }
  h.effects.start()
  expect(await ask()).toMatchObject({ state: 'replied', reply: expect.stringMatching(/目录.*未复查/) })
  expect(run).toHaveBeenCalledTimes(1)
  const call = run.mock.calls[0]!
  expect(call[5]).toBeUndefined()
  expect(JSON.parse(call[1])).toMatchObject({ available_controls: [], network_access: false })
  expect(JSON.stringify(call[2])).not.toMatch(/project_read|dispatch_verification|read_attachments/)
  run.mockResolvedValueOnce({ thread_id: 'safe', turn_id: 'bad', output: { reply: '擅自重排', forward: null, control: 'replan' } })
  expect((await ask()).state).toBe('failed')
  expect(h.store.cluster.groups.get(task.id)?.version).toBe(task.version)
  h.store.cluster.projects.save({ ...h.store.cluster.projects.get(project_id)!, working_directory: h.directory })
  expect((await ask()).state).toBe('replied')
  expect(run.mock.calls.at(-1)![5]?.directory).toBe(h.directory)
})

it('keeps host and early events while omitting confirmed tool and assistant history on the next discussion', async () => {
  const run = vi.fn<Reasoner['run']>(async (_r, input, _schema, _signal, config, session) => {
    const thread = 'discussion-thread', root = JSON.parse(input).input_id
    session!.event('native.tool', { marker: 'early-unbound', args: { thread_id: thread, native_history: { source: 'tool' } } })
    session!.event('session.started', { thread_id: thread })
    session!.event('native.tool', { marker: 'confirmed-tool' }, thread)
    session!.event('session.permissions', { mode: 'ask' })
    session!.event('session.tool_policy', { network_access: false })
    config!.visible_output!.emit({ action: 'emit_user_message', id: 'intermediate', reply_to_input_id: root,
      text: 'intermediate output', completes_input: false }, { thread_id: thread, message_id: 'actual-id' })
    return { thread_id: thread, turn_id: root, output: { reply: 'final output', forward: null } }
  })
  const h = host({ run }), group = h.engine.createTaskGroup({ goal: '讨论', title: '讨论' }, identity()).task
  h.effects.start()
  for (const text of ['first', 'second']) {
    const item = h.orchestrator.message(group.id, { text }, identity())
    await h.effects.idle('master_message')
    expect(message(h, group.id, item.id).state).toBe('replied')
  }
  const recent = JSON.parse(run.mock.calls[1]![1]).memory_context.recent
  const payload = JSON.stringify(recent)
  expect(payload).toContain('early-unbound')
  expect(payload).toContain('session.permissions')
  expect(payload).toContain('session.tool_policy')
  for (const original of ['confirmed-tool', 'intermediate output', 'final output']) expect(payload).not.toContain(original)
  const originals = h.store.memory.entries.list(group.id)
  expect(originals.find(entry => entry.content === 'intermediate output')).toMatchObject({
    thread_id: 'discussion-thread', native_history: { runtime: 'codex_app_server', source: 'output' },
  })
})

it('does not accept an unsolicited model approval control in place of user review for a new formal proposal', async () => {
  const run = vi.fn<Reasoner['run']>(async (_role, input) => ({
    thread_id: 'scoped-thread', turn_id: crypto.randomUUID(), output: JSON.parse(input).purpose === 'task_message'
      ? { reply: '假定已通过', forward: null, control: 'approve_plan_and_execution' }
      : { ...plan, execution: { ...plan.execution, working_directory: h.directory } },
  }))
  const plan = planFor('检查成本')
  const h = host({ run })
  const project_id = 'formal-review'
  h.store.cluster.projects.add({ id: project_id, name: '隔离项目', owner: 'local-owner', working_directory: h.directory,
    created_at: new Date().toISOString() })
  const { task } = h.engine.submitTaskGoal({ project_id, mode: 'plan', goal: plan.goal }, identity())
  h.effects.start()
  h.orchestrator.wake()
  await vi.waitFor(() => expect(h.store.cluster.groups.get(task.id)?.stage).toBe('awaiting_plan_approval'))
  const receipt = h.orchestrator.message(task.id, { text: '请解释依赖关系' }, identity())
  await h.effects.idle('master_message')
  expect(JSON.parse(run.mock.calls.at(-1)![1]).available_controls).not.toContain('approve_plan_and_execution')
  expect(message(h, task.id, receipt.id).state).toBe('failed')
  const detail = h.engine.taskGroup(task.id, 'local-owner')
  expect(detail.task.stage).toBe('awaiting_plan_approval')
  expect(detail.approvals).toHaveLength(0)
  expect(detail.grant).toBeUndefined()
  expect(detail.work_items).toHaveLength(0)
})
it('keeps a combined confirmation on the owner review path even for legacy manual plans', async () => {
  const run = vi.fn<Reasoner['run']>(async (_role, input) => {
    expect(JSON.parse(input).available_controls).not.toContain('approve_plan_and_execution')
    expect(JSON.parse(input)).toMatchObject({
      execution_scope: { network_access: false } })
    return { thread_id: 'master-combined', turn_id: 'reply', output: { reply: '正在确认当前计划和范围并提交执行。', forward: null, control: 'approve_plan_and_execution' } }
  })
  const h = steeringHost('unused', { run: async () => ({ thread_id: 'worker', turn_id: 'done', output: { state: 'ready', summary: '已核对' } }) }, { run }); hosts.push(h)
  let d = h.engine.createTaskGroup({ title: '合并确认', goal: '按当前范围核对' }, identity())
  d = h.engine.saveTaskPlan(d.task.id, { expected_version: d.task.version, steps: [{ id: 'one', role: 'analyst', title: '核对', acceptance: '保存结果', depends_on: [] }] }, identity())
  d = h.engine.saveTaskEnvelope(d.task.id, { expected_version: d.task.version, runtime: 'agent_profiles', working_directory: h.directory,
    tools: ['native'], network_access: false, external_data: '合成资料', max_workers: 1 }, identity())
  const receipt = h.orchestrator.message(d.task.id, { text: '确认当前计划和执行范围，开始执行' }, identity())
  h.effects.start(); await h.effects.idle('master_message')
  expect(message(h, d.task.id, receipt.id).state).toBe('failed')
  expect(h.engine.taskGroup(d.task.id, 'local-owner').approvals).toEqual([])
  h.engine.approveTaskStage(d.task.id, { stage: 'plan', decision: 'approve', expected_version: d.task.version,
    target_hash: d.plan!.hash, execution_hash: d.envelope!.hash }, identity())
  const after = h.engine.taskGroup(d.task.id, 'local-owner')
  expect(after.approvals.map(item => item.stage)).toEqual(['plan', 'execution'])
  expect(after.grant?.envelope_hash).toBe(d.envelope!.hash)
  expect(message(h, d.task.id, receipt.id).control).toBeUndefined()
})

async function blockedHost(master: Reasoner) {
  const worker = vi.fn<Reasoner['run']>(async (role, _input, _schema, _signal, _config, session) => {
    session!.event('session.started', { thread_id: 'saved-' + role })
    return { thread_id: 'saved-' + role, turn_id: crypto.randomUUID(), output: role === 'analyst' && !session!.resumed_thread
      ? { state: 'blocked', summary: '受控工具拒绝' } : { state: 'ready', summary: role + ' 已生成并核对文件' } }
  })
  const run = vi.fn<Reasoner['run']>(async (...args) => JSON.parse(args[1]).purpose === 'master_communication'
    ? { thread_id: 'communication', turn_id: 'reply', output: { reply: '工作项记录已保存。', questions: [] } } : master.run(...args))
  const h = steeringHost('unused', { run: worker }, { run }); hosts.push(h)
  const d = h.start(['executor', 'analyst', 'verifier'])
  const task = h.store.cluster.groups.get(d.task.id)!; task.mode = 'plan'; h.store.cluster.groups.save(task)
  await h.effects.idle()
  expect(h.engine.taskGroup(d.task.id, 'local-owner').task.stage).toBe('waiting_input')
  return { h, d, worker, run }
}

it('keeps the plan mode and answers a blocked-task question without resuming or replanning', async () => {
  const { h, d, worker } = await blockedHost({ run: async (_role, input, _schema, _signal, configuration) => {
    expect(configuration?.mode).toBe('plan')
    expect(JSON.parse(input)).toMatchObject({ mode: 'plan', available_controls: expect.arrayContaining(['replan', 'resume', 'pause', 'stop']) })
    return { thread_id: 'master', turn_id: 'reply', output: { reply: '分析工作项受阻，需要明确的调整或恢复要求。', forward: null, control: null } }
  } })
  const before = h.engine.taskGroup(d.task.id, 'local-owner')
  const receipt = h.orchestrator.message(d.task.id, { text: '那你为什么不继续？' }, identity())
  await h.effects.idle('master_message')
  expect(message(h, d.task.id, receipt.id)).toMatchObject({ state: 'replied' })
  expect(h.engine.taskGroup(d.task.id, 'local-owner')).toMatchObject({ task: before.task, grant: before.grant, work_items: before.work_items })
  expect(worker).toHaveBeenCalledTimes(2)
})

it('replans a skip request on the same task once, retaining completed reports and requiring new approvals', async () => {
  const { h, d, worker } = await blockedHost({ run: async (_role, input, _schema, _signal, configuration) => {
    expect(configuration?.mode).toBe('plan')
    const body = JSON.parse(input)
    if (body.purpose === 'task_message') return { thread_id: 'master', turn_id: 'reply', output: {
      reply: '正在按要求调整本任务计划，保留实现成果并交你确认。', forward: null, control: 'replan' } }
    expect(body.feedback).toBe('跳过报错的分析 Agent，复用实现成果继续验证')
    expect(JSON.stringify(body.memory_context)).toContain('executor 已生成并核对文件')
    expect(JSON.stringify(body.memory_context)).toContain('受控工具拒绝')
    const snapshot = body.memory_context.recent.find((entry: { kind: string }) => entry.kind === 'execution.snapshot')
    expect(snapshot).toBeTruthy()
    expect(body.base_hash).toBeUndefined()
    expect(body.previous_execution).toMatchObject({ tools: ['native'], network_access: false, max_workers: 1 })
    return { thread_id: 'master', turn_id: 'plan', output: { title: '保留成果并验证', revision_request: {
      reason: body.feedback, links: [{ from: ['s1', 's2'], to: ['verify'] }] }, steps: [
      { id: 'verify', role: 'verifier', title: '验证已完成成果，记录分析步骤跳过', acceptance: '核对原文件与报告', depends_on: [],
        references: [{ text: '复用实现工作项已核对的文件，不重跑实现步骤。', source_task_id: body.memory_context.task_group_id, source_ids: [snapshot.seq] }] },
    ] } }
  } })
  const headers = { 'idempotency-key': 'skip-once' }, body = { text: '跳过报错的分析 Agent，复用实现成果继续验证' }
  const first = await h.request('POST', `task-groups/${d.task.id}/messages`, body, headers)
  await pendingManualRevision(h, d.task.id)
  const second = await h.request('POST', `task-groups/${d.task.id}/messages`, body, headers)
  expect(second.body.id).toBe(first.body.id)
  expect(message(h, d.task.id, first.body.id)).toMatchObject({ state: 'replied', control: { action: 'replan' } })
  const after = h.engine.taskGroup(d.task.id, 'local-owner')
  expect(h.store.cluster.groups.list()).toHaveLength(1); expect(h.store.cluster.plans.count(d.task.id)).toBe(2)
  expect(after.task.mode).toBe('plan'); expect(after.task.grant_id).toBe(d.task.grant_id)
  expect(h.store.cluster.grants.get(d.task.grant_id!)?.revoked_at).toBeUndefined()
  expect(after.pending_plan?.steps).toHaveLength(2); expect(after.pending_plan?.steps[1]?.role).toBe('verifier')
  expect(h.store.tickets.get(d.work_items[0]!.id)?.ended?.outcome).toBe('completed')
  expect(h.store.memory.entries.list(d.task.id).some(entry => entry.kind === 'execution.snapshot' && entry.content.includes('executor 已生成并核对文件'))).toBe(true)
  expect(worker).toHaveBeenCalledTimes(2)
  let approved = h.engine.approveTaskStage(d.task.id, { expected_version: after.task.version, stage: 'plan', target_hash: after.pending_plan!.hash, decision: 'approve' }, identity())
  expect(approved.task.ticket_ids).toEqual(d.task.ticket_ids)
  h.engine.approveTaskStage(d.task.id, { expected_version: approved.task.version, stage: 'execution', target_hash: approved.pending_envelope!.hash, decision: 'approve' }, identity())
  await h.effects.idle('launch')
  expect(worker.mock.calls.map(call => call[0])).toEqual(['executor', 'analyst', 'verifier'])
  expect(worker.mock.calls[2]![1]).toContain('复用实现工作项已核对的文件，不重跑实现步骤。')
  expect(h.engine.taskGroup(d.task.id, 'local-owner').work_items[0]?.outcome).toBe('completed')
})

it.each(['fresh', 'question', 'old version', 'queued before release', 'conflict returned'] as const)(
  'rechecks a zero-attempt exit preflight only on a fresh request (%s)', async scenario => {
    let held = true
    const worker = vi.fn<Reasoner['run']>(async () => ({ thread_id: 'first', turn_id: 'work', output: { state: 'ready', summary: '已核对' } }))
    const master = vi.fn<Reasoner['run']>(async (_role, input) => {
      const { purpose } = JSON.parse(input)
      if (purpose === 'task_message' && scenario === 'conflict returned') held = true
      const output = purpose === 'resume_rejected' ? { reply: '预检未通过，尚未派工。' }
        : purpose !== 'task_message' ? { reply: '收到工作状态。', questions: [] }
          : scenario === 'question' ? { reply: '尚未派工。', forward: null }
            : { reply: '已经恢复执行。', forward: null, control: 'resume' }
      return { thread_id: 'master', turn_id: crypto.randomUUID(), output }
    })
    const h = steeringHost('unused', { run: worker }, { run: master }); hosts.push(h)
    const validate = h.native.policy.validate
    vi.spyOn(h.native.policy, 'validate').mockImplementation((ticket, envelope) => {
      validate(ticket, envelope)
      if (held) throw new ClusterError(409, 'native_exit_unknown', '旧任务占用待核对。')
    })
    const d = h.start(), id = d.task.id
    await h.effects.idle()
    expect(d.task).toMatchObject({ stage: 'waiting_input', blocked_items: [{ kind: 'preflight', diagnostic: { code: 'native_exit_unknown' } }] })
    expect(d.work_items).toMatchObject([{ attempts: 0 }])
    expect(worker).not.toHaveBeenCalled()
    const submit = vi.spyOn(h.engine, 'resumeTaskExecution')
    const key = identity(), request = { text: scenario === 'question' ? '为什么还没有开工？' : '按原计划恢复执行' }
    held = scenario === 'queued before release'
    const receipt = h.store.atomic(() => {
      const queued = h.orchestrator.message(id, request, key)
      held = false
      if (scenario === 'old version') {
        const task = h.store.cluster.groups.get(id)!
        task.version++
        h.store.cluster.groups.save(task)
      }
      return queued
    })
    await h.effects.idle()
    const body = master.mock.calls.map(call => JSON.parse(call[1])).find(row => row.purpose === 'task_message')
    const saved = message(h, id, receipt.id)
    expect(body.exit_preflight).toContain('尚未启动')
    expect(saved.state, saved.error).toBe('replied')
    expect(saved.reply).not.toContain('已经恢复执行')
    if (scenario === 'old version' || scenario === 'queued before release') {
      expect(body.available_controls).not.toContain('resume')
      expect(saved.control_rejection?.code).toBe('fresh_message_stale')
    } else expect(body.available_controls).toContain('resume')
    if (scenario !== 'fresh') {
      if (scenario === 'conflict returned') expect(saved.control_rejection?.code).toBe('native_exit_unknown')
      if (scenario !== 'question') expect(saved.control_rejection?.host_receipt).toBe(true)
      expect(master.mock.calls.some(call => JSON.parse(call[1]).purpose === 'resume_rejected')).toBe(false)
      expect(saved.control).toBeUndefined()
      expect(submit).not.toHaveBeenCalled()
      expect(worker).not.toHaveBeenCalled()
      return
    }
    expect(saved.control?.action).toBe('resume')
    expect(saved.reply).toContain('提交派工')
    expect(h.orchestrator.message(id, request, key).id).toBe(receipt.id)
    await h.effects.idle()
    expect(submit).toHaveBeenCalledTimes(1)
    expect(worker).toHaveBeenCalledTimes(1)
    expect(h.engine.taskGroup(id, 'local-owner')).toMatchObject({ task: { grant_id: d.task.grant_id }, work_items: [{ attempts: 1 }] })
  })

it('resumes only the blocked native session under the original grant after an explicit message', async () => {
  const { h, d, worker } = await blockedHost({ run: async () => ({ thread_id: 'master', turn_id: 'reply', output: {
    reply: '正在核对原授权并恢复原生会话。', forward: null, control: 'resume' } }) })
  const before = h.engine.taskGroup(d.task.id, 'local-owner')
  const receipt = h.orchestrator.message(d.task.id, { text: '权限已处理，按原计划和原范围恢复执行' }, identity())
  await h.effects.idle()
  expect(message(h, d.task.id, receipt.id)).toMatchObject({ state: 'replied', control: { action: 'resume' } })
  expect(message(h, d.task.id, receipt.id).control?.fresh_ticket_ids).toBeUndefined()
  expect(h.engine.taskGroup(d.task.id, 'local-owner')).toMatchObject({ task: { mode: 'plan', stage: 'verifying', grant_id: before.task.grant_id }, grant: before.grant,
    work_items: [{ attempts: 1, outcome: 'completed' }, { attempts: 2, outcome: 'completed' }, { attempts: 1, outcome: 'completed' }] })
  expect(worker.mock.calls[2]![5]?.resumed_thread).toBe('saved-analyst')
  expect(worker).toHaveBeenCalledTimes(4)
})

it('offers a fresh session only as an explicit same-plan recovery after a proven failed load', async () => {
  let first = true
  const worker = vi.fn<Reasoner['run']>(async (_role, _input, _schema, _signal, _config, session) => {
    session!.submission?.('starting')
    if (session!.resumed_thread) throw new NativeSessionUnavailable(session!.resumed_thread)
    const thread_id = first ? 'original' : 'new-session'
    session!.event('session.started', { thread_id })
    session!.submission?.('accepted')
    if (first) { first = false; throw new Error('interrupted worker') }
    return { thread_id, turn_id: 'verified', output: { state: 'ready', summary: '已核对原工作项记录。' } }
  })
  const master = vi.fn<Reasoner['run']>(async (_role, input) => {
    const body = JSON.parse(input)
    return { thread_id: 'master', turn_id: crypto.randomUUID(), output: body.purpose === 'task_message'
      ? { reply: '申请按原计划恢复。', forward: null, control: 'resume' }
      : { reply: '已核对工作项状态。', questions: [] } }
  })
  const h = steeringHost('unused', { run: worker }, { run: master }); hosts.push(h)
  const d = h.start(), id = d.task.id, ticketId = d.work_items[0]!.id
  const task = h.store.cluster.groups.get(id)!; task.mode = 'plan'; h.store.cluster.groups.save(task)
  await h.effects.idle()
  const firstReceipt = h.orchestrator.message(id, { text: '按原计划恢复执行' }, identity())
  await h.effects.idle()
  expect(message(h, id, firstReceipt.id).control?.fresh_ticket_ids).toBeUndefined()
  expect(worker).toHaveBeenCalledTimes(2)
  expect(worker.mock.calls[1]![5]?.resumed_thread).toBe('original')
  const eligibility = h.engine.taskResumeEligibility(id, 'local-owner')
  expect(eligibility).toMatchObject({ ok: true, fresh_ticket_ids: [ticketId] })
  const report = master.mock.calls.map(call => JSON.parse(call[1])).find(body =>
    body.purpose === 'master_communication' && body.explicit_resume)
  expect(report.explicit_resume).toMatchObject({ mode: 'fresh_session', fresh_ticket_ids: [ticketId] })
  expect(report.available_controls).not.toContain('resume_stalled')
  expect(report.available_controls).not.toContain('resume')
  const key = identity(), request = { text: '在原工作项新建会话，核对后继续原计划' }
  const receipt = h.orchestrator.message(id, request, key)
  await h.effects.idle()
  const latest = master.mock.calls.map(call => JSON.parse(call[1])).filter(body => body.purpose === 'task_message').at(-1)
  expect(latest).toMatchObject({ message: request.text, available_controls: expect.arrayContaining(['resume']),
    explicit_resume: { mode: 'fresh_session', fresh_ticket_ids: [ticketId], verification: expect.stringContaining('核对已有文件') } })
  expect(message(h, id, receipt.id)).toMatchObject({ state: 'replied', control: { action: 'resume', fresh_ticket_ids: [ticketId] } })
  expect(h.orchestrator.message(id, request, key).id).toBe(receipt.id)
  await h.effects.idle()
  expect(worker, h.engine.taskGroup(id, 'local-owner').task.blocker).toHaveBeenCalledTimes(3)
  expect(worker.mock.calls[2]![5]?.resumed_thread).toBeUndefined()
  expect(h.engine.taskGroup(id, 'local-owner')).toMatchObject({ task: { plan_id: d.task.plan_id, grant_id: d.task.grant_id },
    work_items: [{ id: ticketId, attempts: 3, resumption: 'fresh' }] })
})

it('does not silently switch from a native continuation to a fresh session while the master replies', async () => {
  const { h, d, worker } = await blockedHost({ run: async (_role, input) => ({
    thread_id: 'master', turn_id: 'reply', output: JSON.parse(input).purpose === 'resume_rejected'
      ? { reply: '恢复方式已变，本次没有执行。' }
      : { reply: '申请续接。', control: 'resume', forward: null },
  }) })
  const before = h.engine.taskGroup(d.task.id, 'local-owner')
  vi.spyOn(h.engine, 'taskResumeEligibility').mockReturnValueOnce({ ok: true })
    .mockReturnValueOnce({ ok: true, fresh_ticket_ids: [d.work_items[1]!.id] })
  const submit = vi.spyOn(h.engine, 'resumeTaskExecution')
  const receipt = h.orchestrator.message(d.task.id, { text: '恢复原会话' }, identity())
  await h.effects.idle()
  expect(submit).not.toHaveBeenCalled()
  expect(message(h, d.task.id, receipt.id)).toMatchObject({ state: 'replied', control_rejection: { code: 'resume_mode_changed' } })
  expect(h.engine.taskGroup(d.task.id, 'local-owner')).toMatchObject({ task: before.task, work_items: before.work_items })
  expect(worker).toHaveBeenCalledTimes(2)
})

it.each(['fresh', 'question', 'original'] as const)('checks the original queue version only for a fresh session (%s)', async scenario => {
  const master = vi.fn<Reasoner['run']>(async (_role, input) => {
    const purpose = JSON.parse(input).purpose
    const output = purpose === 'resume_rejected' ? { reply: '任务版本已变化，本次没有恢复。' }
      : scenario === 'question' ? { reply: '验收仍受阻。', control: null, forward: null }
        : { reply: '申请按原计划恢复。', control: 'resume', forward: null }
    return { thread_id: 'master', turn_id: crypto.randomUUID(), output }
  })
  const { h, d, worker } = await blockedHost({ run: master })
  const id = d.task.id, text = scenario === 'question' ? '？' : '按原计划恢复'
  if (scenario !== 'original') vi.spyOn(h.engine, 'taskResumeEligibility')
    .mockReturnValue({ ok: true, fresh_ticket_ids: [d.work_items[1]!.id] })
  const submit = vi.spyOn(h.engine, 'resumeTaskExecution')
  const receipt = h.store.atomic(() => {
    const queued = h.orchestrator.message(id, { text }, identity())
    const task = h.store.cluster.groups.get(id)!
    task.version++
    h.store.cluster.groups.save(task)
    // Simulate a queue metadata refresh at the newer version, before the first claim.
    h.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: task.version,
      type: 'conversation.queued', data: { ...queued } })
    return queued
  })
  await h.effects.idle()
  const [, input, schema] = master.mock.calls[0]!, context = JSON.parse(input)
  const saved = message(h, id, receipt.id)
  expect(context.message).toBe(text)
  expect(saved.state).toBe('replied')
  if (scenario === 'original') {
    expect(submit).toHaveBeenCalledTimes(1)
    expect(saved.control?.action).toBe('resume')
    expect(worker.mock.calls[2]![5]?.resumed_thread).toBe('saved-analyst')
    return
  }
  expect(context.resume_unavailable?.code).toBe('fresh_message_stale')
  expect(context.explicit_resume).toBeUndefined()
  expect(context.available_controls).not.toContain('resume')
  expect(context.available_controls).not.toContain('rework_steps')
  expect(JSON.stringify(schema)).not.toContain('"resume"')
  expect(submit).not.toHaveBeenCalled()
  expect(worker).toHaveBeenCalledTimes(2)
  expect(saved.control).toBeUndefined()
  if (scenario === 'fresh') expect(saved.control_rejection?.code).toBe('fresh_message_stale')
  else {
    expect(saved.control_rejection).toBeUndefined()
    expect(saved.reply).toBe('验收仍受阻。')
  }
})

it('preserves an already blocked worker report when pausing the task', async () => {
  const { h, d, worker } = await blockedHost({ run: async () => ({ thread_id: 'master', turn_id: 'reply', output: { reply: '正在暂停。', forward: null, control: 'pause' } }) })
  const before = h.store.tickets.get(d.work_items[1]!.id)!.assignments.at(-1)!.report
  const receipt = h.orchestrator.message(d.task.id, { text: '先暂停，保留报错记录' }, identity())
  await h.effects.idle('master_message')
  expect(message(h, d.task.id, receipt.id).control?.action).toBe('pause')
  expect(h.store.tickets.get(d.work_items[1]!.id)!.assignments.at(-1)!.report).toEqual(before)
  expect(worker).toHaveBeenCalledTimes(2)
})

it.each(['native_reference_missing', 'native_binding_changed'])('keeps the question and omits resume from the prompt and schema for %s', async code => {
  const master = vi.fn<Reasoner['run']>(async () => ({ thread_id: 'master', turn_id: 'reply',
    output: { reply: '验收受阻，无法核对原生会话。', forward: null } }))
  const { h, d, worker } = await blockedHost({ run: master })
  const ticket = h.store.tickets.get(d.work_items[1]!.id)!
  if (code === 'native_reference_missing') delete ticket.assignments.at(-1)!.native!.thread_id
  else ticket.assignments.at(-1)!.native!.configuration_hash = 'changed'
  h.store.tickets.save(ticket)
  const before = h.engine.taskGroup(d.task.id, 'local-owner')
  const receipt = h.orchestrator.message(d.task.id, { text: '？' }, identity())
  await h.effects.idle('master_message')
  expect(master).toHaveBeenCalledTimes(1)
  const [, input, schema] = master.mock.calls[0]!
  const body = JSON.parse(input)
  expect(body).toMatchObject({ message: '？', resume_unavailable: { code, reason: expect.stringContaining('会话') } })
  expect(body.available_controls).not.toContain('resume')
  expect(body.available_controls).toContain('replan')
  expect(JSON.stringify(schema)).not.toContain('"resume"')
  expect(message(h, d.task.id, receipt.id)).toMatchObject({ state: 'replied', reply: '验收受阻，无法核对原生会话。' })
  expect(h.engine.taskGroup(d.task.id, 'local-owner')).toMatchObject({ task: before.task, work_items: before.work_items })
  expect(worker).toHaveBeenCalledTimes(2)
})

it.each(['version', 'grant', 'thread'] as const)('explains the rejected resume once after the %s is no longer valid', async change => {
  let finish!: () => void
  const master = vi.fn<Reasoner['run']>(async (_role, input) => {
    if (JSON.parse(input).purpose === 'resume_rejected') return { thread_id: 'explain', turn_id: 'explain',
      output: { reply: '本次未恢复，请核对当前状态。' } }
    await new Promise<void>(resolve => { finish = resolve })
    return { thread_id: 'master', turn_id: 'reply', output: { reply: '已经恢复执行。', forward: null, control: 'resume' } }
  })
  const { h, d, worker } = await blockedHost({ run: master })
  const key = identity(), body = { text: '按原范围恢复执行' }
  const receipt = h.orchestrator.message(d.task.id, body, key)
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  if (change === 'version') { const task = h.store.cluster.groups.get(d.task.id)!; task.version++; h.store.cluster.groups.save(task) }
  else if (change === 'grant') h.store.cluster.grants.revoke(d.task.grant_id!, new Date().toISOString())
  else { const ticket = h.store.tickets.get(d.work_items[1]!.id)!; delete ticket.assignments.at(-1)!.native!.thread_id; h.store.tickets.save(ticket) }
  finish(); await h.effects.idle('master_message')
  const code = { version: 'version_conflict', grant: 'execution_not_authorized', thread: 'native_reference_missing' }[change]
  const saved = message(h, d.task.id, receipt.id)
  expect(saved).toMatchObject({ state: 'replied', reply: '本次未恢复，请核对当前状态。', control_rejection: { action: 'resume', code } })
  expect(saved.control).toBeUndefined()
  expect(h.orchestrator.message(d.task.id, body, key).id).toBe(receipt.id)
  await h.effects.idle('master_message')
  expect(master).toHaveBeenCalledTimes(2)
  const [, input, schema, , configuration, session, observe] = master.mock.calls[1]!
  expect(JSON.parse(input)).toMatchObject({ control_rejection: { code } })
  expect(input).not.toContain(body.text)
  expect(input).not.toContain('已经恢复执行')
  expect(Object.keys(schema.properties as object)).toEqual(['reply'])
  expect([configuration?.text_session, configuration?.attachments, configuration?.visible_output, session, observe].filter(Boolean)).toEqual([])
  const events = h.store.cluster.events.recent(d.task.id)
  expect(events.filter(e => e.type === 'execution.resume_rejected' && e.data.message_id === receipt.id)).toHaveLength(1)
  expect(events.some(e => e.type === 'execution.resuming' || e.type === 'conversation.failed')).toBe(false)
  expect(h.engine.taskGroup(d.task.id, 'local-owner').task.stage).toBe('waiting_input')
  expect(worker).toHaveBeenCalledTimes(2)
  const replies = h.store.memory.entries.list(d.task.id).filter(entry => entry.key.startsWith('conversation-reply:' + receipt.id))
  expect(replies.map(entry => entry.content)).toEqual([saved.reply])
})

it.each(['action', 'error', 'cancel', 'stale'] as const)('keeps a rejection receipt without replay or late success on %s', async outcome => {
  let finish!: () => void
  const master = vi.fn<Reasoner['run']>(async (_role, input) => {
    if (JSON.parse(input).purpose === 'resume_rejected') {
      if (outcome === 'error') throw new Error('unavailable')
      if (outcome !== 'action') {
        await new Promise<void>(resolve => { finish = resolve })
        return { thread_id: 'explain', turn_id: 'late', output: { reply: '迟到的解释' } }
      }
    }
    return { thread_id: 'master', turn_id: 'reply', output: { reply: '已经恢复执行。', forward: null, control: 'resume' } }
  })
  const { h, d, worker } = await blockedHost({ run: master })
  const ticket = h.store.tickets.get(d.work_items[1]!.id)!
  delete ticket.assignments.at(-1)!.native!.thread_id
  h.store.tickets.save(ticket)
  const resume = vi.spyOn(h.engine, 'resumeTaskExecution')
  const receipt = h.orchestrator.message(d.task.id, { text: '？' }, identity())
  if (outcome === 'cancel' || outcome === 'stale') {
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    if (outcome === 'cancel') h.orchestrator.cancel(d.task.id)
    else { const task = h.store.cluster.groups.get(d.task.id)!; task.version++; h.store.cluster.groups.save(task) }
    finish()
  }
  await h.effects.idle('master_message')
  expect(master).toHaveBeenCalledTimes(2)
  expect(resume).not.toHaveBeenCalled()
  expect(worker).toHaveBeenCalledTimes(2)
  const saved = message(h, d.task.id, receipt.id)
  expect(saved.control).toBeUndefined()
  if (outcome === 'cancel') {
    expect(saved.state).toBe('cancelled')
    expect(h.store.cluster.events.recent(d.task.id).filter(e => e.type === 'conversation.cancelled' && e.data.id === receipt.id)).toHaveLength(1)
  }
  else expect(saved).toMatchObject({ state: 'replied', reply: expect.stringContaining('会话编号'),
    control_rejection: { action: 'resume', code: 'native_reference_missing', host_receipt: true } })
  expect(h.store.memory.entries.list(d.task.id).some(entry => entry.key.startsWith('conversation-reply:' + receipt.id))).toBe(false)
})

it('rejects a task control that was not offered for a running worker', async () => {
  const h = host({ run: async () => ({ thread_id: 'master', turn_id: 'reply', output: { reply: '不能重复恢复运行中的任务', forward: null, control: 'resume' } }) })
  const d = h.start(); await ready(h, d.task.id)
  const before = h.engine.taskGroup(d.task.id, 'local-owner')
  const receipt = h.orchestrator.message(d.task.id, { text: '当前进度？' }, identity())
  await h.effects.idle('master_message')
  expect(message(h, d.task.id, receipt.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('不在当前允许范围') })
  expect(h.engine.taskGroup(d.task.id, 'local-owner')).toMatchObject({ task: before.task, grant: before.grant })
})

it.each(['pause', 'stop', 'replan'] as const)('lets a running task accept %s through the master inbox', async action => {
  const run: Reasoner['run'] = async (_role, input) => ({ thread_id: 'master', turn_id: 'reply', output: JSON.parse(input).purpose === 'task_message'
    ? { reply: '正在处理当前任务控制。', forward: null, control: action }
    : { title: '调整后的任务', steps: [{ id: 'remaining', role: 'verifier', title: '仅验证剩余成果', acceptance: '核查已有产物', depends_on: [] }] } })
  const h = host({ run }), d = h.start(); await ready(h, d.task.id)
  const receipt = h.orchestrator.message(d.task.id, { text: action === 'pause' ? '先暂停整个任务' : action === 'stop' ? '终止整个任务' : '跳过当前步骤，调整后续计划' }, identity())
  await vi.waitFor(() => expect(message(h, d.task.id, receipt.id).state).toBe('replied'))
  if (action !== 'replan') await h.effects.idle('launch')
  const task = h.engine.taskGroup(d.task.id, 'local-owner').task
  expect(message(h, d.task.id, receipt.id).control?.action).toBe(action)
  expect(h.store.cluster.groups.list()).toHaveLength(1)
  if (action === 'pause') {
    expect(task).toMatchObject({ stage: 'waiting_input', paused: true, grant_id: d.task.grant_id })
    expect(h.store.cluster.grants.get(d.task.grant_id!)?.revoked_at).toBeUndefined()
    h.engine.dispatchTaskGroup(d.task.id)
    expect(h.store.tickets.get(d.work_items[0]!.id)?.assignments).toHaveLength(1)
    const resumed = h.engine.resumeTaskExecution(d.task.id, { expected_version: task.version }, identity())
    expect(resumed.work_items[0]?.attempts).toBe(2)
    expect(resumed.task.paused).toBeUndefined()
  } else if (action === 'stop') {
    await vi.waitFor(() => expect(h.store.cluster.groups.get(d.task.id)?.stage).toBe('cancelled'))
    expect(h.store.cluster.grants.get(d.task.grant_id!)?.revoked_at).toBeTruthy()
  } else {
    await pendingManualRevision(h, d.task.id)
    expect(h.store.cluster.grants.get(d.task.grant_id!)?.revoked_at).toBeUndefined()
    const current = h.store.cluster.groups.get(d.task.id)!
    h.engine.stopTaskGroup(d.task.id, { expected_version: current.version }, identity())
    await h.effects.idle('launch')
    expect(h.store.cluster.grants.get(d.task.grant_id!)?.revoked_at).toBeTruthy()
  }
})

it.each(['read', 'question', 'deferred'] as const)('does not turn a %s decision into an owner rejection of the plan', async kind => {
  let ask: (signal: AbortSignal) => Promise<unknown>
  const h = host({ run: async (_role, _input, _schema, signal, config) => {
    if (kind === 'read') await ask(signal)
    if (kind === 'question') await config!.ask_user!([{ id: 'note', question: '核对哪个文件？' }])
    return { thread_id: 'master', turn_id: 'reply', output: { reply: '退回计划。', forward: null, control: 'reject_plan' } }
  } })
  const group = h.engine.createTaskGroup({ title: '确认范围', goal: '只核对文件' }, identity())
  const { task } = h.engine.saveTaskPlan(group.task.id, { expected_version: group.task.version, steps: [
    { id: 'one', role: 'executor', title: '待授权执行', acceptance: '真实验证', depends_on: [] },
  ] }, identity())
  ask = signal => h.orchestrator.questions.bindRead(task, 'read-turn', signal, () => {})({ path: 'file.ps1', first: 1 }, signal)
  h.effects.start()
  if (kind === 'deferred')
    h.orchestrator.questions.defer(task, 'previous', [{ id: 'note', question: '核对哪个文件？' }], '请补充文件名。')
  else h.orchestrator.message(task.id, { text: '只讨论文件，不改变计划。' }, identity())
  const detail = () => h.engine.taskGroup(task.id, task.owner)
  await vi.waitFor(() => expect(detail().native_requests?.[0]).toBeDefined(), { timeout: 5000 })
  const item = detail().native_requests![0]!
  h.orchestrator.questions.respond(task.id, item.id, { expected_version: task.version, decision: 'approve',
    ...(kind === 'read' ? {} : { answers: { note: ['file.ps1'] } }) }, identity())
  await h.effects.idle('master_message')
  expect(detail().task.stage).toBe('awaiting_plan_approval')
  expect(detail().approvals).toHaveLength(0)
  expect(detail().events.some(e => e.type === 'conversation.failed')).toBe(true)
})

it.each(['approve_plan', 'reject_plan', 'approve_execution', 'reject_execution'] as const)('reserves %s for the explicit owner review action', async action => {
  const run = vi.fn<Reasoner['run']>(async () => ({ thread_id: 'master', turn_id: 'reply', output: { reply: '正在提交本阶段决定。', forward: null, control: action } }))
  const h = host({ run })
  let d = h.engine.createTaskGroup({ title: '阶段确认', goal: '仅确认当前阶段' }, identity())
  d = h.engine.saveTaskPlan(d.task.id, { expected_version: d.task.version, steps: [
    { id: 'one', role: 'executor', title: '待授权执行', acceptance: '真实验证', depends_on: [] },
  ] }, identity())
  if (action.endsWith('_execution')) {
    d = h.engine.approveTaskStage(d.task.id, { expected_version: d.task.version, stage: 'plan', target_hash: d.plan!.hash, decision: 'approve' }, identity())
    d = h.engine.saveTaskEnvelope(d.task.id, { expected_version: d.task.version, runtime: 'agent_profiles', working_directory: h.directory,
      tools: ['native'], external_data: '合成数据', network_access: false, max_workers: 1 }, identity())
  }
  h.effects.start()
  const receipt = h.orchestrator.message(d.task.id, { text: action.startsWith('approve') ? '我确认当前阶段' : '退回当前阶段' }, identity())
  await h.effects.idle('master_message')
  const call = run.mock.calls[0]!
  expect(JSON.parse(call[1]).available_controls).not.toContain(action)
  expect(JSON.stringify(call[2])).not.toContain(action)
  expect(message(h, d.task.id, receipt.id).state).toBe('failed')
  const pending = h.engine.taskGroup(d.task.id, 'local-owner')
  expect(pending.approvals).toEqual(d.approvals)
  expect(pending.task).toMatchObject({ stage: d.task.stage, version: d.task.version })
  h.engine.approveTaskStage(d.task.id, { stage: action.endsWith('_plan') ? 'plan' : 'execution',
    decision: action.startsWith('approve') ? 'approve' : 'reject',
    expected_version: d.task.version, target_hash: action.endsWith('_plan') ? d.plan!.hash : d.envelope!.hash }, identity())
  const after = h.engine.taskGroup(d.task.id, 'local-owner')
  expect(after.approvals.at(-1)).toMatchObject({ stage: action.endsWith('_plan') ? 'plan' : 'execution', decision: action.startsWith('approve') ? 'approve' : 'reject' })
  if (action === 'approve_plan') { expect(after.task.stage).toBe('preparing_execution'); expect(after.task.grant_id).toBeUndefined() }
})

it.each(['new-turn', 'replayed-turn'])('waits for the paused runtime to exit before permitting recovery and ignores its late result (%s)', async mode => {
  let release!: () => void
  const worker = vi.fn<Reasoner['run']>(async (_role, _input, _schema, signal, _config, session) => {
    session!.event('session.started', { thread_id: 'paused-thread' })
    if (!session!.resumed_thread) await new Promise<void>(resolve => { signal.addEventListener('abort', () => { release = resolve }, { once: true }) })
    const fresh = session!.resumed_thread && mode === 'new-turn'
    return { thread_id: 'paused-thread', turn_id: fresh ? 'next' : 'turn', output: { state: 'ready', summary: fresh ? '恢复后的有效结果' : '暂停后迟到的旧结果' } }
  })
  const h = steeringHost('unused', { run: worker }, { run: async () => ({ thread_id: 'master', turn_id: 'reply', output: { reply: '正在暂停。', forward: null, control: 'pause' } }) }); hosts.push(h)
  const d = h.start()
  await vi.waitFor(() => expect(worker).toHaveBeenCalledOnce())
  const receipt = h.orchestrator.message(d.task.id, { text: '暂停整个任务' }, identity())
  await h.effects.idle('master_message')
  expect(message(h, d.task.id, receipt.id).control?.action).toBe('pause')
  const paused = h.engine.taskGroup(d.task.id, 'local-owner')
  expect(() => h.engine.resumeTaskExecution(d.task.id, { expected_version: paused.task.version }, identity())).toThrow('正在停止原生调用')
  release(); await h.effects.idle('launch')
  expect(h.engine.taskGroup(d.task.id, 'local-owner').work_items[0]?.outcome).toBeUndefined()
  h.engine.resumeTaskExecution(d.task.id, { expected_version: paused.task.version }, identity())
  await h.effects.idle('launch')
  expect(worker).toHaveBeenCalledTimes(2)
  expect(worker.mock.calls[1]![5]?.resumed_thread).toBe('paused-thread')
  const current = h.engine.taskGroup(d.task.id, 'local-owner').work_items[0]!
  if (mode === 'new-turn') {
    expect(current.outcome).toBe('completed')
    expect(current.report).toBe('恢复后的有效结果')
  } else {
    expect(current.outcome).toBeUndefined()
    expect(current.report).toContain('未确认续接原会话')
  }
})

it('answers a progress message during execution without replanning, forwarding or changing the worker grant', async () => {
  const run = vi.fn<Reasoner['run']>(async (_role, input) => {
    const body = JSON.parse(input)
    expect(body).toMatchObject({ purpose: 'task_message', message: '你在干活吗？', stage: 'running', work_items: [{ attempts: 1 }] })
    return { thread_id: 'inbox', turn_id: 'reply', output: { reply: '执行 Agent 仍在运行，尚未返回结果。', forward: null } }
  })
  const h = host({ run }), d = h.start(); await ready(h, d.task.id)
  const before = h.engine.taskGroup(d.task.id, 'local-owner')
  const received = await h.request('POST', `task-groups/${d.task.id}/messages`, { text: '你在干活吗？' }, { 'idempotency-key': 'progress' })
  expect(received).toMatchObject({ status: 200, body: { state: 'queued' } })
  await h.effects.idle('master_message')
  expect(message(h, d.task.id, received.body.id)).toMatchObject({ state: 'replied', reply: '执行 Agent 仍在运行，尚未返回结果。' })
  expect(h.engine.taskGroup(d.task.id, 'local-owner')).toMatchObject({ task: before.task, grant: before.grant, work_items: before.work_items })
  expect(protocol(h).filter(row => row.method === 'turn/start')).toHaveLength(1)
  expect(protocol(h).filter(row => row.method === 'turn/steer')).toHaveLength(0)
  expect(h.store.cluster.groups.list()).toHaveLength(1); expect(run).toHaveBeenCalledOnce()
  const workerMemory = h.orchestrator.memory.context(d.task.id, 'local-owner', before.work_items[0]!.id)
  expect(JSON.stringify(workerMemory)).not.toContain('你在干活吗？')
})

it('lets the master forward once to the original live worker and deduplicates HTTP retries', async () => {
  const run = vi.fn<Reasoner['run']>(async (_role, input) => ({ thread_id: 'inbox', turn_id: 'reply', output: JSON.parse(input).purpose === 'master_communication'
    ? { control: 'deliver', reply: '工作项已结束。', questions: [] } : {
      reply: '已收到补充要求，正在向实现工作项转交。', forward: { target_id: JSON.parse(input).available_targets[0].id, text: '最后增加一张对比表，保留 0 与 null。' },
    } }))
  const h = host({ run }), d = h.start(); await ready(h, d.task.id)
  const grant = h.store.cluster.grants.get(d.task.grant_id!), headers = { 'idempotency-key': 'forward-once' }, body = { text: '最后增加一张对比表，保留 0 与 null。' }
  const replies = await Promise.all([h.request('POST', `task-groups/${d.task.id}/messages`, body, headers), h.request('POST', `task-groups/${d.task.id}/messages`, body, headers)])
  expect(replies[0]!.body.id).toBe(replies[1]!.body.id)
  await h.effects.idle('master_message'); await h.effects.idle('launch')
  expect(message(h, d.task.id, replies[0]!.body.id)).toMatchObject({ state: 'replied', forwarded: { state: 'delivered' } })
  expect(protocol(h).filter(row => row.method === 'turn/start')).toHaveLength(1)
  expect(protocol(h).filter(row => row.method === 'turn/steer')).toMatchObject([{ params: { expectedTurnId: 'native-turn', input: [{ text: body.text }] } }])
  expect(h.engine.taskGroup(d.task.id, 'local-owner').work_items).toMatchObject([{ attempts: 1, outcome: 'completed' }])
  await h.effects.idle('communication')
  const { revoked_at, ...preservedGrant } = h.store.cluster.grants.get(grant!.id)!
  expect(preservedGrant).toEqual(grant)
  expect(revoked_at).toEqual(expect.any(String)) // The controller decision closes the existing grant.
  await h.request('POST', `task-groups/${d.task.id}/messages`, body, headers)
  expect(run.mock.calls.filter(args => JSON.parse(args[1]).purpose === 'task_message')).toHaveLength(1)
  expect((await h.request('POST', `task-groups/${d.task.id}/messages`, { text: '换一条' }, headers)).status).toBe(409)
})

it('queues messages behind a busy master and processes them without replacing its planning job', async () => {
  let finish!: () => void
  const run = vi.fn<Reasoner['run']>(async (_role, input) => {
    if (JSON.parse(input).purpose === 'task_message') return { thread_id: 'inbox', turn_id: 'reply', output: { reply: '我已经读到你的留言。', forward: null } }
    await new Promise<void>(resolve => { finish = resolve })
    return { thread_id: 'original', turn_id: 'original-turn', output: { title: '原始对话', reply: '原回复' } }
  })
  const h = host({ run })
  const d = await h.request('POST', 'task-groups', { goal: '原目标' }, { 'idempotency-key': 'create' })
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
  const jobId = h.store.cluster.groups.get(d.body.task.id)!.planning!.id
  const receipt = await h.request('POST', `task-groups/${d.body.task.id}/messages`, { text: '稍后说明当前进度' }, { 'idempotency-key': 'while-busy' })
  expect(receipt.body.state).toBe('queued'); expect(run).toHaveBeenCalledOnce()
  h.effects.start(); finish()
  await vi.waitFor(() => expect(message(h, d.body.task.id, receipt.body.id).state).toBe('replied'))
  expect(run).toHaveBeenCalledTimes(2)
  expect(h.store.cluster.groups.get(d.body.task.id)).toMatchObject({ stage: 'replied', planning: { id: jobId, state: 'completed' } })
  expect(h.store.cluster.groups.list()).toHaveLength(1)
})

it('cancels the old inbox durably before a new message reopens the same conversation', async () => {
  let finish!: () => void
  const run = vi.fn<Reasoner['run']>(async () => {
    if (run.mock.calls.length === 1) await new Promise<void>(resolve => { finish = resolve })
    return { thread_id: 'master', turn_id: 'reply', output: { title: '重新唤起', reply: '继续当前对话' } }
  })
  const h = host({ run }); h.effects.start()
  const created = await h.request('POST', 'task-groups', { goal: '原目标' }, { 'idempotency-key': 'create' })
  const id = created.body.task.id
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const first = h.orchestrator.message(id, { text: '终止前排队的旧消息一' }, identity())
  const second = h.orchestrator.message(id, { text: '终止前排队的旧消息二' }, identity())
  const current = h.store.cluster.groups.get(id)!
  const stopped = await h.request('POST', `task-groups/${id}/stop`, { expected_version: current.version }, { 'idempotency-key': 'stop' })
  expect(message(h, id, first.id).state).toBe('cancelled'); expect(message(h, id, second.id).state).toBe('cancelled')
  const reopened = await h.request('POST', `task-groups/${id}/plan-requests`, { expected_version: stopped.body.task.version, feedback: '现在继续' }, { 'idempotency-key': 'reopen' })
  expect(reopened.status).toBe(200)
  finish()
  await vi.waitFor(() => expect(h.store.cluster.groups.get(id)?.stage).toBe('replied'))
  await h.effects.idle('master_message')
  expect(run).toHaveBeenCalledTimes(2)
  expect(message(h, id, first.id).state).toBe('cancelled'); expect(message(h, id, second.id).state).toBe('cancelled')
  expect(h.store.cluster.groups.list()).toHaveLength(1)
})

it('waits for a cancelled native worker to exit before accepting a new planning message', async () => {
  let finish!: () => void
  const worker: Reasoner = { run: async () => {
    await new Promise<void>(resolve => { finish = resolve })
    return { thread_id: 'worker', turn_id: 'turn', output: { state: 'ready', summary: '过期的工作结果' } }
  } }
  const h = steeringHost('unused', worker, { run: async () => ({ thread_id: 'master', turn_id: 'plan', output: {
    title: '重新安排工作', steps: [{ id: 'new', role: 'executor', title: '检查现有文件后继续', acceptance: '保存验证结果', depends_on: [] }],
  } }) }); hosts.push(h)
  const d = h.start()
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const current = h.store.cluster.groups.get(d.task.id)!
  const stopped = await h.request('POST', `task-groups/${d.task.id}/stop`, { expected_version: current.version }, { 'idempotency-key': 'native-stop' })
  expect(stopped.body.task.stage).toBe('cancelling')
  const early = await h.request('POST', `task-groups/${d.task.id}/plan-requests`, { expected_version: stopped.body.task.version, feedback: '现在继续' }, { 'idempotency-key': 'too-early' })
  expect(early).toMatchObject({ status: 409, body: { code: 'stage_conflict' } })
  finish(); await h.effects.idle('launch')
  const ended = h.store.cluster.groups.get(d.task.id)!
  expect(ended.stage).toBe('cancelled')
  const reopened = await h.request('POST', `task-groups/${d.task.id}/plan-requests`, { expected_version: ended.version, feedback: '现在继续' }, { 'idempotency-key': 'after-native-exit' })
  expect(reopened.status).toBe(200)
  await pendingManualRevision(h, d.task.id)
  expect(h.engine.taskGroup(d.task.id, 'local-owner').grant?.revoked_at).toBeTruthy()
  expect(h.store.cluster.grants.get(d.task.grant_id!)?.revoked_at).toBeTruthy()
  expect(h.store.memory.entries.list(d.task.id).some(entry => entry.kind === 'worker.report')).toBe(false)
})

it('does not replay an interrupted claimed message when its durable effect resumes', async () => {
  const run = vi.fn<Reasoner['run']>(), h = host({ run })
  const d = h.engine.createTaskGroup({ title: '中断恢复', goal: '原目标' }, identity())
  const receipt = h.orchestrator.message(d.task.id, { text: '可能已经转发过' }, identity())
  h.store.cluster.events.add({ task_group_id: d.task.id, at: new Date().toISOString(), version: d.task.version,
    type: 'conversation.running', data: { ...receipt, state: 'running' } })
  h.effects.start(); await h.effects.idle('master_message')
  expect(message(h, d.task.id, receipt.id)).toMatchObject({ state: 'unknown' })
  expect(run).not.toHaveBeenCalled()
})

it('rejects foreign forwarding targets and keeps the error on the original message', async () => {
  const h = host({ run: async () => ({ thread_id: 'inbox', turn_id: 'reply', output: { reply: '准备转交', forward: { target_id: 'another-task-turn', text: '不能串任务' } } }) })
  const d = h.start(); await ready(h, d.task.id)
  const receipt = h.orchestrator.message(d.task.id, { text: '补充要求' }, identity())
  await h.effects.idle('master_message')
  expect(message(h, d.task.id, receipt.id)).toMatchObject({ state: 'failed', error: expect.stringContaining('不在本次可转交范围') })
  expect(protocol(h).filter(row => row.method === 'turn/steer')).toHaveLength(0)
})

it('cancels old messages durably, enforces ownership and accepts new chat after cancellation', async () => {
  let finish!: () => void
  let calls = 0
  const h = host({ run: async () => {
    if (++calls === 1) await new Promise<void>(resolve => { finish = resolve })
    return { thread_id: 'inbox', turn_id: 'reply', output: { reply: calls === 1 ? '不应出现的迟到回复' : '当前任务保持停止', forward: null } }
  } })
  const d = h.start(); await ready(h, d.task.id)
  expect(() => h.orchestrator.message(d.task.id, { text: '越权' }, { ...identity(), actor: 'intruder' })).toThrow()
  expect((await h.request('POST', `task-groups/${d.task.id}/messages`, { text: '不能注入权限', tools: ['all'] }, { 'idempotency-key': 'bad-shape' })).status).toBe(400)
  const receipt = h.orchestrator.message(d.task.id, { text: '等待回复' }, identity())
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const task = h.store.cluster.groups.get(d.task.id)!
  await h.request('POST', `task-groups/${d.task.id}/stop`, { expected_version: task.version }, { 'idempotency-key': 'stop' })
  finish(); await h.effects.idle('master_message'); await h.effects.idle('launch')
  expect(message(h, d.task.id, receipt.id).state).toBe('cancelled')
  expect(h.store.memory.entries.list(d.task.id).some(entry => entry.content.includes('不应出现的迟到回复'))).toBe(false)
  const before = h.engine.taskGroup(d.task.id, 'local-owner')
  const said = await h.request('POST', `task-groups/${d.task.id}/messages`, { text: '任务已经停止' }, { 'idempotency-key': 'after-stop' })
  expect(said.status).toBe(200)
  await h.effects.idle('master_message')
  expect(message(h, d.task.id, said.body.id)).toMatchObject({ state: 'replied', reply: '当前任务保持停止' })
  expect(h.engine.taskGroup(d.task.id, 'local-owner')).toMatchObject({ task: before.task, grant: before.grant, work_items: before.work_items })
})

it.each(['ended', 'revoked'] as const)('does not redirect a master forwarding decision when the original target is %s', async change => {
  let finishWorker!: () => void, finishMaster!: () => void, selected = ''
  const steer = vi.fn(async () => ({ state: 'delivered' as const, code: 'runtime_accepted', message: '已送达' }))
  const worker: Reasoner = { supportsSteering: true, run: async (_role, _input, _schema, signal, _config, _session, observe) => {
    observe?.({ thread_id: 'original-worker', turn_id: 'original-turn', steer })
    await new Promise<void>(resolve => { finishWorker = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) }); observe?.(undefined)
    return { thread_id: 'original-worker', turn_id: 'original-turn', output: { state: 'ready', summary: '工作项结束' } }
  } }
  const master: Reasoner = { run: async (_role, input, _schema, signal) => {
    if (JSON.parse(input).purpose !== 'task_message') return { thread_id: 'communication', turn_id: 'reply', output: { reply: '等待验收', questions: [] } }
    selected = JSON.parse(input).available_targets[0].id
    await new Promise<void>(resolve => { finishMaster = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    return { thread_id: 'master', turn_id: 'reply', output: { reply: '准备转交要求。', forward: { target_id: selected, text: '保持固定接收方' } } }
  } }
  const h = steeringHost('unused', worker, master); hosts.push(h)
  const d = h.start(); await ready(h, d.task.id)
  const receipt = h.orchestrator.message(d.task.id, { text: '保持固定接收方' }, identity())
  await vi.waitFor(() => expect(selected).not.toBe(''))
  if (change === 'ended') { finishWorker(); await h.effects.idle('launch') }
  else h.store.cluster.grants.revoke(d.task.grant_id!, new Date().toISOString())
  finishMaster(); await h.effects.idle('master_message')
  expect(message(h, d.task.id, receipt.id)).toMatchObject({ state: 'replied', forwarded: { state: 'rejected', code: change === 'ended' ? 'turn_ended' : 'authorization_revoked' } })
  expect(steer).not.toHaveBeenCalled(); expect(h.store.cluster.groups.list()).toHaveLength(1)
  finishWorker()
})
