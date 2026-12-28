import { textFileApi } from './fixtures/file-api.ts'
/** Independent acceptance. Only model completions are scripted. The SQLite store,
 * orchestrator, command transactions, grant checks, worker and delivery paths run normally. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { NativeExitUnconfirmed } from '../src/cluster/runtime-pool.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { Effects } from '../src/app/effects.ts'
import { Store } from '../src/app/store.ts'
import { Engine } from '../src/core/engine.ts'
import { NativeDispatcher } from '../src/executor/dispatcher.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { TaskAttachments } from '../src/cluster/attachments.ts'
import { agentInstructions } from '../src/executor/adapters/agent-instructions.ts'
import type { TaskGroupDetail } from '../src/cluster/model.ts'
import type { MeetingView } from '../src/cluster/meetings.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { deliveryHost, deliveryIdentity as identity } from './fixtures/task-delivery.ts'

const owner = 'local-owner', project_id = 'delivery-project'
const goal = '请直接安排团队实现导出按钮，禁止修改原始数据 raw.csv。'
const response = (output: unknown, thread_id: string = crypto.randomUUID()) =>
  ({ thread_id, turn_id: crypto.randomUUID(), output })
const prepare = (directory: string) => ({
  title: '导出按钮及独立验收', goal, approach: '先实现再独立验收', constraints: ['禁止修改原始数据 raw.csv'], deliverables: ['button.html'], blocks: [],
  steps: [
    { id: 'make', agent_id: 'executor', role: 'executor', title: '实现导出按钮', depends_on: [], references: [], reuse_artifact_ids: [],
      acceptance: '按钮包含导出动作，禁止修改原始数据 raw.csv', input_files: [], output_files: ['button.html'], write_paths: ['button.html'] },
    { id: 'check', agent_id: 'verifier', role: 'verifier', title: '独立验证', depends_on: ['make'], references: [], reuse_artifact_ids: [],
      acceptance: '核对按钮输出和原始数据', input_files: [{ path: 'button.html', from_step: 'make' }], output_files: [], write_paths: [] },
  ],
  execution: { runtime: 'agent_profiles', working_directory: directory, tools: ['native'], network_access: false,
    external_data: '仅合成测试数据', max_workers: 1 },
})
const approval = (review: TaskGroupDetail) => ({
  expected_version: review.task.version, stage: 'plan' as const, decision: 'approve' as const,
  target_hash: review.plan!.hash, execution_hash: review.envelope!.hash,
})

function isolated() {
  const workers = vi.fn<Reasoner['run']>(async (role, raw, _, __, ___, session) => {
    const input = JSON.parse(raw)
    const thread = session!.resumed_thread ?? crypto.randomUUID()
    session!.event('session.started', { thread_id: thread })
    if (role === 'executor') {
      writeFileSync(join(session!.directory, 'button.html'), '<button id="export">导出</button>')
      return response({ state: 'ready', summary: '已完成按钮', delivery: { files: [{ path: 'button.html', name: 'button.html' }], checks: [] } }, thread)
    }
    const passed = readFileSync(join(session!.directory, 'raw.csv'), 'utf8') === '1,2,3' &&
      readFileSync(join(session!.directory, 'button.html'), 'utf8').includes('id="export"')
    return response({ state: 'ready', summary: '核查完成', delivery: { files: [],
      checks: input.delivery_candidates.map((item: { id: string, sha256: string }) => ({
        artifact_id: item.id, sha256: item.sha256, method: '读取按钮标识与数据', evidence: passed ? '核查通过' : '数据或按钮异常',
        status: passed ? 'passed' : 'failed' })) } }, thread)
  })
  const host = deliveryHost({ run: workers })
  const directory = join(host.directory, 'demo')
  mkdirSync(directory)
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get(project_id)!, working_directory: directory })
  host.store.cluster.attachments = new TaskAttachments(host.store.db, join(host.directory, 'isolated-inputs'))
  writeFileSync(join(directory, 'raw.csv'), '1,2,3')
  const master = vi.fn<Reasoner['run']>(async (_role, raw, _schema, _signal, _cfg, session) => {
    const input = JSON.parse(raw)
    if (input.mode === 'plan') return response({ response: prepare(directory) })
    if (input.collaboration_capabilities) return response({ response: { action: 'request_team' } })
    if (input.source === 'delivery.decision') return response({ reply: '确认交付', questions: [], control: 'deliver' }, session?.resumed_thread ?? _cfg?.text_session?.id)
    return response({ reply: '已记录', questions: [] })
  })
  const app = new Orchestrator(host.store, host.engine, { run: master }, { run: master }, host.effects, undefined, host.dispatcher)
  const detail = (id: string) => host.engine.taskGroup(id, owner)
  const grants = () => host.store.db.prepare('SELECT id FROM cluster_grant').all()
  host.effects.start()
  return { ...host, directory, master, workers, app, detail, grants }
}
let h: ReturnType<typeof isolated>
const metric = (raw: string) => [Buffer.byteLength(raw), raw.length]
function measurements(model: typeof h.master) {
  return model.mock.calls.map(([role, raw, schema, , config], i) => {
    const out = model.mock.settledResults[i]
    return { role, purpose: config?.prompt_purpose, input: metric(raw), schema: metric(JSON.stringify(schema)),
      instructions: metric(agentInstructions(role, config)), protocol: metric(config?.context_protocol ?? ''),
      output: out?.type === 'fulfilled' ? metric(JSON.stringify(out.value.output)) : null,
      sourceCopies: raw.split('LARGE_CODE_MARKER').length - 1, draftCopies: raw.split('DRAFT_MARKER').length - 1 }
  })
}
afterEach(async () => {
  await h.app.closeAndDrain()
  if (process.env.MEETING_TEST_METRICS === '1') console.log(JSON.stringify({ master: measurements(h.master), workers: measurements(h.workers) }))
  await h.close()
})

async function ordinary(bound = true) {
  h = isolated()
  const chat = h.app.conversations.start({ mode: 'chat', text: goal, project_id: bound ? project_id : undefined }, identity()).conversation
  await h.effects.idle('conversation_message')
  if (!bound) {
    expect(h.app.conversations.page(chat.id, owner).messages[0]?.team_requested).toBe(true)
    expect(h.store.cluster.groups.list()).toHaveLength(0)
    h.app.conversations.plan(chat.id, { text: goal, project_id,
      source_message_id: h.app.conversations.page(chat.id, owner).messages[0]!.id }, identity())
  }
  h.app.wake()
  const taskId = h.app.conversations.get(chat.id, owner).task_id!
  expect(taskId, h.app.conversations.page(chat.id, owner).messages.at(-1)?.error).toBeTruthy()
  await vi.waitFor(() => expect(h.detail(taskId).task.stage, h.detail(taskId).task.blocker).toBe('awaiting_plan_approval'), { timeout: 3000 })
  expect(h.app.meetings.list(project_id, owner)).toHaveLength(0)
  expect(h.master.mock.calls.map(call => call[0])).toEqual(['orchestrator', 'orchestrator'])
  const review = h.detail(taskId)
  expect(review.plan?.generated_by?.role).toBe('orchestrator')
  expect(review.task.goal).toBe(goal)
  expect(review.envelope?.bindings?.map(b => b.configuration.agent.id)).toEqual(['executor', 'verifier'])
  expect(h.grants()).toHaveLength(0)
  expect(h.store.tickets.list()).toHaveLength(0)
  expect(h.workers).not.toHaveBeenCalled()
  return review
}

async function checkExecution(review: Pick<TaskGroupDetail, 'plan' | 'envelope'>) {
  const id = review.plan!.task_group_id
  await h.effects.idle()
  const result = h.detail(id)
  expect(result.task.stage, JSON.stringify([result.task.blocker, result.work_items, result.events.slice(-6)])).toBe('completed')
  expect(result.delivery!.manifest!.verification).toBe('reported')
  expect(result.approvals.map(a => a.target_hash)).toEqual([review.plan!.hash, review.envelope!.hash])
  expect(h.grants()).toHaveLength(1)
  expect(result.grant).toMatchObject({ approval_id: result.approvals[1]!.id, plan_hash: review.plan!.hash,
    envelope_hash: review.envelope!.hash, scope: prepare(h.directory).execution })
  expect(result.grant!.revoked_at).toBeTruthy()
  expect(result.task.ticket_ids).toHaveLength(2)
  expect(h.workers.mock.calls.map(call => call[0])).toEqual(['executor', 'verifier'])
  for (const [i, call] of h.workers.mock.calls.entries()) {
    const input = JSON.parse(call[1]), tid = result.task.ticket_ids[i]!
    expect(input.worker_authorization).toMatchObject({ task_id: id, ticket_id: tid, plan_hash: review.plan!.hash,
      envelope_hash: review.envelope!.hash, grant_id: result.grant!.id, valid: true })
    expect(input.work_item).toEqual(review.plan!.steps[i])
    expect(input.approved_scope).toMatchObject({ directory: h.directory, network_access: false, tools: ['native'] })
    expect(call[4]?.agent.id).toBe(review.envelope!.bindings![i]!.configuration.agent.id)
    expect(h.store.tickets.get(tid)?.cluster).toMatchObject({ stepId: input.work_item.id, planHash: review.plan!.hash })
  }
}
it.each([true, false])('A1 ordinary team request (bound=%s) approves once, dispatches exact members and delivers', async bound => {
  const review = await ordinary(bound), request = approval(review), key = identity()
  const approve = () => h.engine.approveTaskStage(review.task.id, request, key)
  const first = approve()
  expect(first.task.stage).toBe('running')
  expect(approve().grant?.id).toBe(first.grant!.id)
  expect(() => h.engine.approveTaskStage(review.task.id, request, identity())).toThrow()
  await checkExecution(review)
  expect(h.master.mock.calls.filter(call => JSON.parse(call[1]).mode === 'plan')).toHaveLength(1)
  expect(h.master.mock.calls.some(call => call[0] === 'planner')).toBe(false)
})

it.each(['model', 'environment', 'unbound', 'target', 'scope'])('A6 ordinary approval refuses stale %s and issues nothing', async change => {
  const review = await ordinary(), request = approval(review)
  if (change === 'model') {
    const { id, version, ...profile } = h.settings.agents().find(a => a.id === 'executor')!
    h.settings.saveAgent(id, { ...profile, expected_version: version, model: 'different-model' }, identity())
  }
  if (change === 'environment') h.store.cluster.projects.save({ ...h.store.cluster.projects.get(project_id)!,
    environment: { kind: 'conda', executable: process.execPath, prefix: h.directory } })
  if (change === 'unbound') h.store.cluster.projects.save({ ...h.store.cluster.projects.get(project_id)!, working_directory: undefined })
  if (change === 'target') request.target_hash = request.execution_hash
  if (change === 'scope') request.execution_hash = request.target_hash
  expect(() => h.engine.approveTaskStage(review.task.id, request, identity())).toThrow()
  expect(h.grants()).toEqual([])
  expect(h.detail(review.task.id).approvals).toEqual([])
  expect(h.store.tickets.list()).toEqual([])
  expect(h.workers).not.toHaveBeenCalled()
})

const room = (id: string) => h.app.meetings.get(id, owner)
const command = (id: string, body: object) =>
  h.app.meetings.update(id, { expected_version: room(id).version, ...body }, identity())
const marker = 'DRAFT_MARKER 当前只读，不得执行命令，等待用户确认。'
async function discussion() {
  h = isolated()
  textFileApi(h.store, { run: h.master })
  const line = 'export const value = "' + 'x'.repeat(70) + '";\n'
  writeFileSync(join(h.directory, 'spec.ts'), '// LARGE_CODE_MARKER\n' + line.repeat(2000))
  const firstDraft = marker + '草稿 v1。' + '核对商定的数据保护范围，保留原始数据。'.repeat(500)
  const nextDraft = firstDraft.replace('v1', 'v2') + '新增独立复验。'
  const replies = [
    { action: 'project_read', path: 'spec.ts', start_line: 1, lines: 200 },
    { text: '按核查情况提出 v1，请核对独立验收。', next: 'peer', draft: firstDraft },
    { text: 'v1 缺独立核验。我已补齐，请复核。', next: 'peer', draft: nextDraft, review: 'question' },
    { text: 'v2 已包含独立核查，建议提交。', next: 'ready', draft: '', review: 'resolved' },
  ]
  for (const reply of replies) h.master.mockImplementationOnce(async role => response({ response: reply }, role + '-meeting'))
  const { id } = h.app.meetings.start({ project_id, text: '@总控 @规划 讨论。' + goal, budget: 6, network_access: false }, identity())
  await h.effects.idle('meeting')
  const m = room(id)
  expect(m.state, m.error).toBe('ready')
  expect(m.draft_history?.map(d => [d.author, d.version, d.content])).toEqual([
    ['orchestrator', 1, firstDraft], ['planner', 2, nextDraft],
  ])
  expect(h.master.mock.calls.map(c => c[0])).toEqual(['orchestrator', 'orchestrator', 'planner', 'orchestrator'])
  expect(h.master.mock.calls[1]![1]).toContain('LARGE_CODE_MARKER')
  expect(h.master.mock.calls[2]![1]).toContain('草稿 v1')
  expect(h.master.mock.calls[3]![1]).toContain('草稿 v2')
  expect(m.reviews?.map(r => [r.version, r.author, r.verdict])).toEqual([[1, 'planner', 'question']])
  expect(m.unresolved ?? []).toHaveLength(0)
  expect(h.store.cluster.groups.list()).toHaveLength(0)
  expect(h.grants()).toHaveLength(0)
  return m
}
async function finalize(m: MeetingView, output: unknown = prepare(h.directory), speaker = 'planner') {
  h.master.mockResolvedValueOnce(response({ response: output }))
  command(m.id, { action: 'finalize', speaker })
  await h.effects.idle('meeting')
  const latest = room(m.id)
  expect(latest.candidate, latest.error).toBeDefined()
  return latest
}
function confirmation(m: MeetingView) {
  const c = m.candidate!
  return { action: 'confirm', expected_version: m.version, task_version: m.task_version,
    candidate_id: c.id, target_hash: c.plan.hash, execution_hash: c.envelope.hash }
}
async function shortMeeting(text = goal, conversation_id?: string) {
  h.master.mockResolvedValueOnce(response({ response: { text: '请核对提案', next: 'ready', draft: marker } }))
  const m = h.app.meetings.start({ project_id, text, conversation_id, network_access: false }, identity())
  await h.effects.idle('meeting')
  expect(room(m.id).state, room(m.id).error).toBe('ready')
  return room(m.id)
}
it('defaults to the orchestrator when finalizing a planner draft without a speaker', async () => {
  h = isolated()
  const draft = await shortMeeting('@规划 ' + goal)
  expect(draft.draft_author).toBe('planner')
  h.master.mockResolvedValueOnce(response({ response: prepare(h.directory) }))
  command(draft.id, { action: 'finalize' })
  await h.effects.idle('meeting')
  const latest = room(draft.id)
  expect(h.master.mock.calls.map(call => call[0])).toEqual(['planner', 'orchestrator'])
  expect(latest.candidate?.plan.generated_by?.role, latest.error).toBe('orchestrator')
  expect(h.grants()).toHaveLength(0)
})

it('A2 A4 A6 long reviewed drafts, large source and concurrent one-click approval produce only the formal scope', async () => {
  const draft = await discussion()
  expect(() => command(draft.id, { action: 'confirm' })).toThrow()
  const m = await finalize(draft), c = m.candidate!, id = c.plan.task_group_id
  expect(c.plan.generated_by).toMatchObject({ role: 'planner', meeting_id: m.id, draft_version: 2 })
  expect(c.plan).toMatchObject({ goal, constraints: ['禁止修改原始数据 raw.csv'], deliverables: ['button.html'] })
  expect(c.envelope).toMatchObject(prepare(h.directory).execution)
  const callsBefore = h.master.mock.calls.length
  expect(callsBefore).toBe(5)
  expect(h.master.mock.calls.at(-1)?.[0]).toBe('planner')
  expect(JSON.parse(h.master.mock.calls.at(-1)![1]).purpose).toBe('meeting_plan')
  expect(h.store.cluster.groups.list()).toHaveLength(0)
  expect(h.grants()).toHaveLength(0)
  expect(h.store.tickets.list()).toHaveLength(0)
  expect(h.workers).not.toHaveBeenCalled()
  const key = identity(), payload = confirmation(m)
  const submit = (auth = key) => h.app.meetings.update(m.id, payload, auth)
  for (const field of ['candidate_id', 'target_hash', 'execution_hash']) expect(() =>
    h.app.meetings.update(m.id, { ...payload, [field]: 'obsolete' }, identity())).toThrow()
  expect(h.grants()).toEqual([])
  const attempts = await Promise.allSettled([key, key, identity()].map(auth => Promise.resolve().then(() => submit(auth))))
  expect(attempts.map(r => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected'])
  expect(submit()?.task_id).toBe(id)
  expect(h.store.cluster.groups.list()).toHaveLength(1)
  await checkExecution(c)
  expect(h.detail(id).plan).toEqual(c.plan)
  expect(h.detail(id).envelope).toEqual(c.envelope)
  expect(room(m.id).draft_history).toEqual(draft.draft_history)
  expect(h.master.mock.calls.slice(callsBefore).map(call => call[4]?.prompt_purpose)).toEqual(['result'])
  const records = h.store.memory.entries.list(id, undefined, 0, Number.MAX_SAFE_INTEGER)
  expect(JSON.stringify([records, h.store.tickets.list(), h.workers.mock.calls.map(c => c[1])])).not.toContain('DRAFT_MARKER')
  expect(JSON.parse(h.workers.mock.calls[0]![1]).file_writes).toEqual(['button.html'])
  expect(readFileSync(join(h.directory, 'raw.csv'), 'utf8')).toBe('1,2,3')
})

it('A4 read-only cost analysis stays read-only through dispatch', async () => {
  h = isolated()
  const cost = '仅分析成本，不修改文件', m = await shortMeeting(cost)
  const plan = { ...prepare(h.directory), goal: cost, constraints: ['不修改文件'], title: '成本测算', deliverables: ['成本报告'],
    approach: '仅根据现有材料估算',
    steps: [{ id: 'estimate', role: 'analyst', agent_id: 'analyst', title: '测算', acceptance: '列出结果和假设',
      input_files: [], output_files: [], write_paths: [], references: [], reuse_artifact_ids: [], depends_on: [] }],
    execution: { ...prepare(h.directory).execution, tools: ['native-read-only'] } }
  const latest = await finalize(m, plan, 'orchestrator')
  h.workers.mockResolvedValueOnce(response({ state: 'ready', summary: '假设 1 件 5 元，合计 5 元。', delivery: { files: [], checks: [] } }))
  command(m.id, confirmation(latest))
  await h.effects.idle()
  expect(h.workers).toHaveBeenCalledOnce()
  const [role, raw, , , , session] = h.workers.mock.calls[0]!
  expect(role).toBe('analyst')
  expect(session?.read_only).toBe(true)
  expect(JSON.parse(raw)).toMatchObject({ goal: cost, approved_scope: { tools: ['native-read-only'], network_access: false }, file_writes: [] })
  expect(raw).not.toContain('DRAFT_MARKER')
  expect(h.detail(latest.candidate!.plan.task_group_id).task.stage).toBe('completed')
})

it.each(['reference', 'accept', 'append', 'ordinary', 'model'])('A5 A6 invitation and source conflict (%s)', async route => {
  h = isolated()
  const attachment = await h.store.cluster.attachments.save({ name: 'business.txt', data: Buffer.from('原始数据保持不变').toString('base64') }, owner)
  const topic = '来自总控的讨论议题'
  h.master.mockResolvedValueOnce(response({ response: { action: 'invite_planner', topic, focus: '审查独立验收' } }))
    .mockResolvedValueOnce(response({ response: { text: '建议增加独立验收', next: 'ready', draft: marker } }))
  const cid = h.app.conversations.start({ text: goal, project_id, mode: 'chat', attachment_ids: [attachment.id] }, identity()).conversation.id
  await h.effects.idle()
  const page = () => h.app.conversations.page(cid, owner)
  const id = page().messages[0]!.invited_meeting_id!
  expect(id, page().messages[0]!.error).toBeTruthy()
  const draft = room(id)
  expect(draft.entries[0]!.author).toBe('orchestrator')
  expect(draft.return_result?.status, draft.error).toBe('sent')
  expect(h.grants()).toHaveLength(0)
  expect(h.store.cluster.groups.list()).toHaveLength(0)
  if (route === 'reference') {
    expect(page().messages.find(row => row.meeting_id === id)).toBeDefined()
    expect(page().conversation.task_id).toBeUndefined()
    expect(h.master).toHaveBeenCalledTimes(2)
    return
  }
  const m = await finalize(draft), request = confirmation(m), c = m.candidate!
  const context = JSON.parse(h.master.mock.calls[2]![1])
  expect(context.conversation_user).toContain(goal)
  expect(JSON.stringify([context.conversation_user, context.meeting_user])).not.toContain(topic)
  expect(page().conversation.task_id).toBeUndefined()
  expect(h.store.cluster.attachments.list(cid, owner).map(a => a.id)).toEqual([attachment.id])
  expect(h.app.meetings.list(project_id, owner).find(row => row.conversation_id === cid)?.candidate_id).toBe(c.id)
  if (route === 'accept') {
    const task = command(id, request)!.task_id!
    expect(page().conversation.task_id).toBe(task)
    expect(h.store.cluster.attachments.list(task, owner).map(a => a.id)).toEqual([attachment.id])
    await checkExecution(c)
    expect(JSON.stringify(h.workers.mock.calls.map(call => call[1]))).not.toContain('DRAFT_MARKER')
    return
  }
  if (route === 'append') {
    h.master.mockResolvedValueOnce(response({ response: { title: '新增条件', reply: '收到' } }))
    h.app.conversations.send(cid, { text: '需要补充格式' }, identity())
    await h.effects.idle()
  } else if (route === 'ordinary') {
    h.app.conversations.plan(cid, { text: goal }, identity())
    h.app.wake()
    await vi.waitFor(() => expect(h.store.cluster.groups.list()[0]?.stage).toBe('awaiting_plan_approval'), { timeout: 3000 })
    expect(h.master.mock.calls.at(-1)![1]).not.toContain('DRAFT_MARKER')
  } else {
    const { id: member, version, ...profile } = h.settings.agents().find(a => a.id === 'executor')!
    h.settings.saveAgent(member, { ...profile, expected_version: version, model: 'changed' }, identity())
  }
  expect(() => command(id, request)).toThrow()
  expect(h.store.cluster.groups.list()).toHaveLength(route === 'ordinary' ? 1 : 0)
  expect(h.grants()).toEqual([])
  expect(h.store.tickets.list()).toEqual([])
})

it.each([true, false])('A1 offline request gives its original author one bounded correction (valid=%s)', async valid => {
  h = isolated()
  const off = prepare(h.directory), bad = { ...off, execution: { ...off.execution, network_access: true } }
  h.master.mockResolvedValueOnce(response({ response: { action: 'request_team', reason: '制作、验收' } }))
    .mockResolvedValueOnce(response({ response: bad }))
    .mockResolvedValueOnce(response(valid ? off : bad))
  const chat = h.app.conversations.start({ text: goal, project_id, mode: 'chat', network_access: false }, identity())
  await h.effects.idle('conversation_message')
  h.app.wake()
  const id = h.app.conversations.get(chat.conversation.id, owner).task_id!
  await vi.waitFor(() => expect(h.detail(id).task.planning?.state).toBe(valid ? 'completed' : 'failed'), { timeout: 3000 })
  expect(h.master.mock.calls.map(c => c[0])).toEqual(['orchestrator', 'orchestrator', 'orchestrator'])
  const correction = h.master.mock.calls[2]!
  expect(JSON.parse(correction[1])).toMatchObject({ network_access: false, rejected_plan: { execution: { network_access: true } } })
  expect(correction[5]).toBeUndefined()
  expect(h.store.cluster.plans.count(id)).toBe(valid ? 1 : 0)
  expect(h.detail(id).envelope?.network_access).toBe(valid ? false : undefined)
  expect(h.grants()).toHaveLength(0)
  expect(h.workers).not.toHaveBeenCalled()
})

it('A9 preserves native approval and re-verifies same-scope rework on the original grant', async () => {
  const review = await ordinary(), id = review.task.id
  h.master.mockResolvedValueOnce(response({ control: 'rework_steps', reply: '按钮缺失导出动作', questions: [],
    targets: ['make', 'check'].map(step_id => ({ step_id, instruction: '补导出动作并复验' })) }))
  let toolAnswer: unknown
  h.workers.mockImplementationOnce(async (_role, _raw, _schema, _signal, _cfg, session) => {
    session!.event('session.started', { thread_id: 'file-write' })
    toolAnswer = await session!.request('item/fileChange/requestApproval', { grantRoot: session!.directory, reason: '制作按钮' })
    writeFileSync(join(session!.directory, 'button.html'), '<button>缺少导出动作</button>')
    return response({ state: 'ready', summary: '交付初版按钮', delivery: { files: [{ path: 'button.html', name: 'button.html' }], checks: [] } }, 'file-write')
  })
  const start = h.engine.approveTaskStage(id, approval(review), identity())
  await vi.waitFor(() => expect(h.detail(id).native_requests).toHaveLength(1), { timeout: 3000 })
  const waiting = h.detail(id)
  expect(toolAnswer).toBeUndefined()
  expect(waiting.approvals).toHaveLength(2)
  h.dispatcher.respond(id, waiting.native_requests![0]!.id, { expected_version: waiting.task.version, decision: 'approve' }, identity())
  await h.effects.idle()
  const end = h.detail(id)
  expect(toolAnswer).toEqual({ decision: 'accept' })
  expect(end.task.stage, JSON.stringify(end.events.slice(-3))).toBe('completed')
  expect(end.delivery?.checks.map(c => c.status)).toEqual(['failed', 'passed'])
  expect(h.workers.mock.calls.map(c => c[0])).toEqual(['executor', 'verifier', 'executor', 'verifier'])
  expect(end.approvals).toEqual(start.approvals)
  expect(end.plan?.hash).toBe(start.plan!.hash)
  expect(end.grant?.id).toBe(start.grant!.id)
  expect(h.grants()).toHaveLength(1)
})

it.each(['abort', 'exit', 'unknown'])('A7 A9 waits for the old writer to really exit (%s)', async route => {
  const original = await ordinary(), id = original.task.id
  const cid = h.app.conversations.list(owner).find(c => c.task_id === id)!.id
  let release!: () => void, signal!: AbortSignal
  const gate = new Promise<void>(resolve => { release = resolve })
  h.workers.mockImplementationOnce(async (_role, _raw, _schema, oldSignal, _cfg, session) => {
    session!.event('session.started', { thread_id: 'old-writer' })
    signal = oldSignal
    await gate
    if (route === 'unknown') throw new NativeExitUnconfirmed()
    writeFileSync(join(session!.directory, 'button.html'), '<button id="export">v1</button>')
    return response({ state: 'ready', summary: '旧版交付', delivery: { files: [{ path: 'button.html', name: 'button.html' }], checks: [] } }, 'old-writer')
  })
  const started = h.engine.approveTaskStage(id, approval(original), identity())
  try {
    await vi.waitFor(() => expect(signal).toBeDefined(), { timeout: 3000 })
    const m = await shortMeeting('调整按钮实现，保持原始数据不变', cid)
    const revised = { ...prepare(h.directory), goal: '实现第二版导出按钮，原始数据不能修改' }
    revised.steps[0]!.acceptance += ' 执行第二版调整'
    revised.steps[1]!.acceptance += ' 复验第二版'
    const candidate = await finalize(m, revised)
    expect(candidate.task_id).toBe(id)
    expect(candidate.candidate!.plan.revision).toBe(2)
    expect(h.detail(id).task.ticket_ids).toEqual(started.task.ticket_ids)
    expect(signal.aborted).toBe(false)
    expect(h.detail(id).grant!.revoked_at).toBeUndefined()
    expect(h.grants()).toHaveLength(1)
    const confirm = confirmation(candidate)
    if (route === 'abort') {
      command(m.id, { action: 'back' })
      expect(room(m.id).candidate).toBeUndefined()
      expect(() => command(m.id, confirm)).toThrow()
      expect(h.detail(id).grant!.id).toBe(started.grant!.id)
      expect(signal.aborted).toBe(false)
    } else {
      command(m.id, confirm)
      expect(signal.aborted).toBe(true)
      expect(h.store.cluster.grants.get(started.grant!.id)!.revoked_at).toBeTruthy()
      expect(h.detail(id).plan?.hash).toBe(candidate.candidate!.plan.hash)
      h.engine.dispatchTaskGroup(id)
      await Promise.resolve()
      expect(h.workers).toHaveBeenCalledOnce()
      expect(h.detail(id).work_items.every(item => !item.attempts)).toBe(true)
    }
  } finally { release() }
  await h.effects.idle()
  const end = h.detail(id)
  if (route === 'unknown') {
    h.dispatcher.recover()
    h.engine.taskGroupCancelled(id)
    h.engine.dispatchTaskGroup(id)
    await h.effects.idle()
    expect(h.workers).toHaveBeenCalledOnce()
    expect(end.task.stage).toBe('waiting_input')
    expect(h.detail(id).work_items.every(item => !item.attempts)).toBe(true)
    return
  }
  expect(end.task.stage, JSON.stringify(end.events.slice(-3))).toBe('completed')
  expect(h.workers.mock.calls.map(c => c[0])).toEqual(route === 'abort' ? ['executor', 'verifier'] : ['executor', 'executor', 'verifier'])
  expect(h.grants()).toHaveLength(route === 'abort' ? 1 : 2)
  expect(end.plan!.revision).toBe(route === 'abort' ? 1 : 2)
})

it('A7 completed output is reused by revision and rechecked without re-running its producer', async () => {
  const first = await ordinary(), id = first.task.id
  h.engine.approveTaskStage(id, approval(first), identity())
  await checkExecution(first)
  const file = h.detail(id).delivery!.artifacts.find(a => a.path === 'button.html')!
  const cid = h.app.conversations.list(owner).find(c => c.task_id === id)!.id
  const draft = await shortMeeting('沿用已完成的按钮，只重新核对验收', cid)
  const plan = prepare(h.directory)
  const candidate = await finalize(draft, { ...plan, goal: '重新验收已有的导出按钮',
    revision_request: { base_hash: first.plan!.hash, reason: '仅复验已交付版本', links: [{ from: ['make'], to: [] }] }, steps: [
    { ...plan.steps[1], input_files: [], depends_on: [], reuse_artifact_ids: [file.id] },
  ] })
  expect(h.detail(id).task.stage).toBe('completed')
  expect(h.workers).toHaveBeenCalledTimes(2)
  command(draft.id, confirmation(candidate))
  await h.effects.idle()
  const latest = h.detail(id)
  expect(latest.task.stage, JSON.stringify(latest.events.slice(-3))).toBe('completed')
  expect(h.workers.mock.calls.map(c => c[0])).toEqual(['executor', 'verifier', 'verifier'])
  expect(JSON.parse(h.workers.mock.calls[2]![1]).delivery_candidates[0]).toMatchObject({ id: file.id, sha256: file.sha256 })
  expect(latest.delivery!.manifest!.verification).toBe('reported')
})

it('A7 recomputes continuation evidence once and rejects a changed finding even with the original approval hashes', async () => {
  const first = await ordinary(), id = first.task.id
  h.engine.approveTaskStage(id, approval(first), identity())
  await checkExecution(first)
  const cid = h.app.conversations.list(owner).find(c => c.task_id === id)!.id
  const draft = await shortMeeting('复核已有成果', cid)
  let finding = '接续来源待核对'
  h.dispatcher.policy.previewContinuation = (_group, _plan, _envelope, step) => step.id === 'check' ? finding : undefined
  const reason = '再次检查交付结果'
  const candidate = await finalize(draft, {
    revision_request: { reason, links: [], actions: [{ step_id: 'check', action: 'reverify', session: 'prefer_resume', reason }] },
    steps: [{ id: 'check' }],
  })
  const reviewed = candidate.candidate!
  expect(reviewed.revision_request?.actions?.[0]?.reason).toBe(reason)
  expect(reviewed.plan.changes?.actions?.[0]?.reason).toBe(reason + '\n宿主接续预检（check）' + finding)
  finding = '接续来源已经变化'
  expect(() => command(draft.id, confirmation(candidate))).toThrow(/计划、执行范围或成员已变化/)
  expect(h.grants()).toHaveLength(1)
  expect(h.workers).toHaveBeenCalledTimes(2)
  expect(h.detail(id).plan?.hash).toBe(first.plan!.hash)
})

it('A4 historical meeting goal and a derived summary are retained for audit but absent from adopted worker inputs', async () => {
  h = isolated()
  const legacyGoal = '会议「旧版」已确认规划\n' + marker
  const { id: cid, task_id: id } = h.app.conversations.start({ project_id, text: legacyGoal, mode: 'plan' }, identity()).conversation
  h.app.wake()
  await vi.waitFor(() => expect(h.detail(id!).task.stage).toBe('awaiting_plan_approval'), { timeout: 3000 })
  const old = h.store.memory.entries.list(id!, '', 0, Number.MAX_SAFE_INTEGER).find(e => e.kind === 'user.goal')!
  expect(old.content).toContain('DRAFT_MARKER')
  h.store.memory.summaries.add({
    id: crypto.randomUUID(), task_group_id: id!, scope: '', revision: 1, through_seq: old.seq, source_ids: [old.seq],
    items: [{ category: 'decision', text: 'LEGACY_SUMMARY 不执行', source_ids: [old.seq] }],
    input_hash: 'historical', hash: 'historical', created_at: old.at, runtime: 'codex_app_server', model: 'fixture',
    thread_id: 'history', turn_id: 'history', job_id: 'history', configuration_hash: 'history',
  })
  const draft = await shortMeeting('确认需要实际实现功能，原始数据不得修改。', cid)
  const m = await finalize(draft)
  command(draft.id, confirmation(m))
  await checkExecution(m.candidate!)
  expect(h.store.memory.entries.list(id!, '', 0, Number.MAX_SAFE_INTEGER).find(e => e.seq === old.seq)?.content).toContain('DRAFT_MARKER')
  expect(h.detail(id!).task.goal).toBe(goal)
  expect(JSON.stringify(h.app.memory.context(id!, owner))).not.toMatch(/DRAFT_MARKER|LEGACY_SUMMARY/)
  expect(() => h.app.memory.entry(id!, old.seq, owner, h.detail(id!).task.ticket_ids[0])).toThrow()
  expect(JSON.stringify([h.store.tickets.list(), h.workers.mock.calls.map(c => c[1])])).not.toMatch(/DRAFT_MARKER|LEGACY_SUMMARY/)
})

it('A9 a larger write scope needs a new reviewed version and stale hashes cannot approve it', async () => {
  h = isolated()
  const draft = await shortMeeting(), initial = await finalize(draft)
  const previous = confirmation(initial)
  command(draft.id, { action: 'back' })
  h.master.mockImplementationOnce(async (_role, _raw, _schema, _signal, _cfg, session) =>
    response({ response: { text: '扩大写入范围供测试', next: 'ready', draft: marker + '变更测试范围' } }, session?.resumed_thread))
  command(draft.id, { action: 'send', text: '请增加测试目录' })
  await h.effects.idle('meeting')
  expect(room(draft.id).state, room(draft.id).error).toBe('ready')
  const plan = prepare(h.directory)
  plan.steps[0]!.write_paths = ['button.html', 'tests']
  const revised = await finalize(room(draft.id), plan)
  const request = confirmation(revised)
  expect(request.execution_hash).not.toBe(previous.execution_hash)
  expect(() => command(draft.id, { ...request, execution_hash: previous.execution_hash })).toThrow()
  expect(h.grants()).toEqual([])
  expect(h.workers).not.toHaveBeenCalled()
  command(draft.id, request)
  await checkExecution(revised.candidate!)
  expect(JSON.parse(h.workers.mock.calls[0]![1]).file_writes).toEqual(['button.html', 'tests'])
})

it('A9 reopening SQLite after unconfirmed native submission does not replay the meeting work', async () => {
  h = isolated()
  const m = await finalize(await shortMeeting())
  // Crash fixture: leave the durable launch effect queued with a persisted starting receipt.
  h.dispatcher.close()
  const id = command(m.id, confirmation(m))!.task_id!
  const ticket = h.store.tickets.get(h.detail(id).task.ticket_ids[0]!)!
  ticket.assignments[0]!.native = { runtime: 'codex_app_server', configuration_hash: 'submitted', state: 'starting', thread_id: 'native-before-restart' }
  h.store.tickets.save(ticket)
  await h.app.closeAndDrain()
  await h.effects.drain()
  const store = new Store(h.filename)
  const effects = new Effects(store, new HealthBoard())
  const dispatcher = new NativeDispatcher(store, effects, { codex_app_server: { run: h.workers } })
  const deny = () => { throw new Error('Unrelated source blocked') }
  const engine = new Engine({ repo: store, executor: dispatcher.port, clusterExecution: dispatcher.policy,
    assessor: { request: deny }, scope: { scope: () => ({ listened: false, reason: 'isolated' }) },
    policy: () => ({ version: 'isolated', paused: true, evalTimeoutMs: 1000, gate: () => ({ admissible: false, reason: 'local' }),
      revalidate: () => true, admitsInferred: () => false }), outbox: { send: deny, status: () => undefined, withdraw: deny } })
  dispatcher.attach(engine)
  try {
    dispatcher.recover()
    effects.start()
    await effects.idle()
    const end = engine.taskGroup(id, owner)
    expect(end.task.stage).toBe('waiting_input')
    expect(end.task.blocker).toContain('没有自动重发')
    expect(end.work_items[0]!.attempts).toBe(1)
    expect(h.workers).not.toHaveBeenCalled()
    expect(end.approvals).toHaveLength(2)
    expect(h.grants()).toHaveLength(1)
  } finally { dispatcher.close(); await effects.drain(); store.close() }
})

it.each(['corrected', 'rejected', 'clarify'])('A4 finalizer receives one verifier file correction by step ID (%s)', async outcome => {
  h = isolated()
  const path = 'reports/export.md', question = '报告是否也要作为正式交付文件？'
  const draft = await shortMeeting(goal + '独立验收记录保存至 ' + path)
  const plan = prepare(h.directory)
  const review = { ...plan.steps[1]!, id: 'verify_export_09', write_paths: [path] }
  const corrected = { ...plan, steps: [plan.steps[0]!, review] }
  const rejected = { ...plan, steps: [plan.steps[0]!, { ...review, output_files: [path] }] }
  speak(rejected, outcome === 'clarify' ? { question } : outcome === 'corrected' ? corrected : rejected)
  command(draft.id, { action: 'finalize', speaker: 'planner' })
  await h.effects.idle('meeting')

  expect(h.master.mock.calls.map(c => c[0])).toEqual(['orchestrator', 'planner', 'planner'])
  const first = h.master.mock.calls[1]!, retry = h.master.mock.calls[2]!
  expect(JSON.parse(first[1]).correction).toBeUndefined()
  expect(retry[5]).toBeUndefined()
  expect(retry[4]?.attachments).toBeUndefined()
  expect(retry[2]).toEqual(first[2])
  const { correction, network_access, meeting_user, permission_mode } = JSON.parse(retry[1])
  expect(meeting_user).toEqual([goal + '独立验收记录保存至 ' + path])
  expect(permission_mode).toBe('ask')
  expect(network_access).toBe(false)
  expect(correction.previous.response.steps[1]).toMatchObject({ id: review.id, output_files: [path], write_paths: [path] })
  const latest = room(draft.id)
  if (outcome === 'corrected') {
    expect(latest.state, latest.error).toBe('ready')
    expect(latest.candidate?.plan).toMatchObject({ generated_by: { role: 'planner' }, deliverables: plan.deliverables, steps: corrected.steps })
  } else {
    expect(latest).toMatchObject({ state: 'waiting', question_owner: 'planner', end_reason: 'waiting_user' })
    expect(latest.candidate).toBeUndefined()
    if (outcome === 'clarify') expect(latest.entries.at(-1)).toMatchObject({ author: 'planner', next: 'user', text: question })
    else expect(latest.error).toContain('steps.1.output_files')
  }
  expect(h.store.cluster.groups.list()).toHaveLength(0)
  expect(h.grants()).toEqual([])
  expect(h.store.tickets.list()).toEqual([])
  expect(h.workers).not.toHaveBeenCalled()
  expect(Object.keys(correction).sort()).toEqual(['previous', 'problem'])
  for (const term of [review.id, '独立验收', 'output_files[0]', 'write_paths[0]'])
    expect(correction.problem).toContain(term)
  expect(correction.problem).not.toMatch(/请修正|若属正式交付|制作步骤|独立报告路径|禁止改角色|发言失败/)
})

it('A4 limits meeting feedback to six facts and never promotes untrusted fields into correction instructions', async () => {
  h = isolated()
  const draft = await shortMeeting()
  const plan = prepare(h.directory)
  const steps = Array.from({ length: 8 }, (_, index) => ({ ...plan.steps[0]!, id: 'part_' + index, title: 42 }))
  h.master.mockResolvedValueOnce(response({ response: { ...plan, steps }, reasoning: 'PRIVATE_NOTES', attachments: ['PRIVATE_TEXT'] }))
  speak(plan)
  command(draft.id, { action: 'finalize' })
  await h.effects.idle('meeting')
  expect(h.master.mock.calls.map(c => c[0])).toEqual(['orchestrator', 'orchestrator', 'orchestrator'])
  const raw = h.master.mock.calls[2]![1]
  const { correction, instruction, plan_rules } = JSON.parse(raw)
  expect(plan_rules).toBe(JSON.parse(h.master.mock.calls[1]![1]).instruction)
  expect(plan_rules).toContain('role=verifier')
  expect(plan_rules).toContain('project.working_directory')
  expect(correction.problem.match(/part_[0-9]/g)).toEqual(steps.slice(0, 6).map(step => step.id))
  expect(correction.problem).toContain('另有 2 项已省略')
  expect(correction.problem).toContain('title')
  expect(instruction).not.toMatch(/part_|制作步骤|独立报告路径/)
  expect(raw).not.toMatch(/PRIVATE_NOTES|PRIVATE_TEXT/)
  expect(room(draft.id).candidate?.plan.steps).toMatchObject(plan.steps)
  expect(h.grants()).toEqual([])
  expect(h.workers).not.toHaveBeenCalled()
})

it.each([true, false])('A4 finalizer gets only one correction on copying a draft (valid=%s)', async valid => {
  h = isolated()
  const draft = await shortMeeting()
  const plan = prepare(h.directory), copied = { ...plan, goal: marker }
  h.master.mockResolvedValueOnce(response(copied)).mockResolvedValueOnce(response(valid ? plan : copied))
  command(draft.id, { action: 'finalize', speaker: 'planner' })
  await h.effects.idle('meeting')
  expect(h.master.mock.calls.map(c => c[0])).toEqual(['orchestrator', 'planner', 'planner'])
  expect(h.master.mock.calls[2]![5]).toBeUndefined()
  const { problem } = JSON.parse(h.master.mock.calls[2]![1]).correction
  expect(problem).toContain('草稿')
  expect(problem).not.toMatch(/请提取|发言失败|DRAFT_MARKER/)
  const m = room(draft.id)
  expect(m.state).toBe(valid ? 'ready' : 'waiting')
  expect(m.candidate?.plan.goal).toBe(valid ? goal : undefined)
  expect(h.store.cluster.groups.list()).toHaveLength(0)
  expect(h.grants()).toEqual([])
})

it.each(['duplicate', 'expired', 'permission', 'cancelled', 'late_change'])('A4 rechecks the bound task around a meeting revision correction (%s)', async kind => {
  const first = await ordinary(), id = first.task.id
  h.engine.approveTaskStage(id, approval(first), identity())
  await checkExecution(first)
  const cid = h.app.conversations.list(owner).find(c => c.task_id === id)!.id
  const draft = await shortMeeting('复核上次计划', cid)
  const start = h.master.mock.calls.length
  const edit = { id: 'check' }
  const revision_request = { reason: '复核上次计划', links: [] }
  h.master.mockImplementationOnce(async () => {
    const task = h.store.cluster.groups.get(id)!
    if (kind === 'permission') h.store.cluster.groups.save({ ...task, permission_mode: task.permission_mode === 'full' ? 'ask' : 'full' })
    if (kind === 'cancelled') h.store.cluster.groups.save({ ...task, stage: 'cancelled' })
    return response({ response: kind === 'expired'
      ? { revision_request: { ...revision_request, base_hash: 'sha256:' + '0'.repeat(64) }, steps: [] }
      : { revision_request, steps: [edit, edit] } })
  })
  h.master.mockImplementationOnce(async () => {
    if (kind === 'late_change') h.store.cluster.groups.save({ ...h.store.cluster.groups.get(id)!, stage: 'cancelling' })
    return response({ response: { question: '本轮需要复核哪些项目？' } })
  })
  command(draft.id, { action: 'finalize' })
  await h.effects.idle('meeting')
  const latest = room(draft.id)
  const calls = h.master.mock.calls.slice(start)
  expect(calls.map(c => c[0])).toEqual(kind === 'duplicate' || kind === 'late_change' ? ['orchestrator', 'orchestrator'] : ['orchestrator'])
  if (kind === 'duplicate') {
    expect(latest).toMatchObject({ state: 'waiting', question_owner: 'orchestrator' })
    const { correction, previous_plan } = JSON.parse(calls[1]![1])
    expect(previous_plan).toEqual(first.plan!.steps)
    for (const term of ['修订差量', 'steps[0].id', 'steps[1].id', '重复']) expect(correction.problem).toContain(term)
  } else {
    expect(latest.end_reason).toBe('turn_failed')
    expect(latest.error).toBeTruthy()
    expect(latest.entries).toEqual(draft.entries)
  }
  expect(latest.candidate).toBeUndefined()
  expect(h.detail(id).plan!.hash).toBe(first.plan!.hash)
  expect(h.grants()).toHaveLength(1)
  expect(h.workers).toHaveBeenCalledTimes(2)
})

function speak(...lines: unknown[]) {
  for (const line of lines) h.master.mockImplementationOnce(async (role, _raw, _schema, _signal, cfg, session) => {
    if (line instanceof Error) throw line
    const attachment_notes = cfg?.attachments?.map(a => ({ attachment_id: a.id, summary: '已核对附件标记' })) ?? []
    return response({ response: line, ...(attachment_notes.length ? { attachment_notes } : {}) },
      session?.resumed_thread ?? cfg?.text_session?.id ?? role + '-turn')
  })
}
const publicAnswer = { text: '已完成本次核查', next: 'done', draft: '' }
const promptChoice = { text: '格式选 A 还是 B？', next: 'user', draft: '' }
const choiceB = { text: '采用 B', next: 'ready', draft: '基于 B 的正式计划草稿' }
const members = [
  ['planner', '@规划', 'orchestrator', '@总控'],
  ['orchestrator', '@总控', 'planner', '@规划'],
] as const

it.each(members)('A3 %s reads originals, handles its answer, summarizes and switches speaker', async (member, at, peer, mention) => {
  h = isolated()
  const att = await h.store.cluster.attachments.save({ name: 'choice.txt', data: Buffer.from('ATTACHMENT-CHOICE').toString('base64') }, owner)
  writeFileSync(join(h.directory, 'choice.ts'), 'export const choice = "SOURCE-CHOICE"')
  textFileApi(h.store, { run: h.master }, [member])
  speak({ action: 'project_read', path: 'choice.ts', start_line: 1, lines: 3 }, promptChoice, choiceB, publicAnswer, publicAnswer, publicAnswer)
  const { id } = h.app.meetings.start({ project_id, text: at + ' 根据附件和源码核查两种方案', attachment_ids: [att.id], network_access: false }, identity())
  const update = async (body: object) => { command(id, body); await h.effects.idle('meeting') }
  await h.effects.idle('meeting')
  expect(room(id).state, room(id).error).toBe('waiting')
  expect(h.master.mock.calls[0]![4]?.attachments?.some(file => file.text?.includes('ATTACHMENT-CHOICE'))).toBe(true)
  expect(h.master.mock.calls[1]![1]).toContain('SOURCE-CHOICE')
  expect(h.master.mock.calls[0]![5]).toMatchObject({ read_only: true, no_subagents: true, network_access: false })
  expect(room(id).evidence?.some(item => item.source.startsWith('choice.ts#'))).toBe(true)
  await update({ action: 'send', text: 'B' })
  expect(room(id).draft_author).toBe(member)
  await update({ action: 'summarize', speaker: member })
  expect(h.master.mock.calls.map(c => c[0])).toEqual([member, member, member, member])
  await update({ action: 'send', text: mention + ' 也请给出你的意见' })
  expect(h.master.mock.calls.at(-1)![0]).toBe(peer)
  const before = JSON.parse(h.master.mock.calls[0]![1]), after = JSON.parse(h.master.mock.calls[4]![1])
  expect(before.available_agents).toEqual(after.available_agents)
  expect(before.available_agents.some((a: { id: string }) => a.id === 'planner')).toBe(false)
  expect(before.available_agents[0]).toEqual(expect.objectContaining({ id: expect.any(String), name: expect.any(String),
    role: expect.any(String), description: expect.any(String), runtime: expect.any(String), model: expect.any(String), skills: expect.any(Array) }))
  expect(h.master.mock.calls[4]![1]).not.toContain('SOURCE-CHOICE')
  expect(h.master.mock.calls[4]![1]).toContain('choice.ts#')
  await update({ action: 'send', text: '新的议题', new_topic: true })
  expect(h.master.mock.calls.at(-1)![0]).toBe('orchestrator')
  expect(h.grants()).toEqual([])
})

it('A3 a clarification raised during finalization goes back to the same member', async () => {
  h = isolated()
  const m = await shortMeeting()
  h.master.mockResolvedValueOnce(response({ response: { question: '请选择导出格式 A/B' } }))
  command(m.id, { action: 'finalize', speaker: 'planner' })
  await h.effects.idle('meeting')
  expect(room(m.id).state).toBe('waiting')
  speak(choiceB)
  command(m.id, { action: 'send', text: 'B' })
  await h.effects.idle('meeting')
  expect(h.master.mock.calls.at(-1)![0]).toBe('planner')
  expect(room(m.id).draft_author).toBe('planner')
  expect(h.grants()).toEqual([])
})

it.each(members)('A3 %s verifies through a real approved meeting test and resumes without replay', async (member, at) => {
  h = isolated()
  writeFileSync(join(h.directory, 'synthetic.cjs'), 'console.log("INDEPENDENT-TEST-OK")')
  speak({ action: 'meeting_test', description: '核对独立合成样例', command: 'node synthetic.cjs' }, new Error('offline test interruption'))
  const { id } = h.app.meetings.start({ project_id, text: at + ' 申请测试后说明结果', permission_mode: 'ask' }, identity())
  await vi.waitFor(() => expect(room(id).check?.state).toBe('pending'), { timeout: 5000 })
  expect(h.master).toHaveBeenCalledOnce()
  command(id, { action: 'decide_test', request_id: room(id).check!.id, decision: 'approve' })
  await h.effects.idle('meeting')
  const failed = room(id)
  expect(failed.state).toBe('paused')
  expect(failed.recovery?.token, failed.error).toBeTruthy()
  expect(h.master.mock.calls[1]![1]).toContain('INDEPENDENT-TEST-OK')
  h.master.mockResolvedValueOnce(response(publicAnswer))
  const resume = { action: 'resume_answer', token: failed.recovery!.token, expected_version: failed.version }
  command(id, resume)
  await h.effects.idle('meeting')
  expect(() => command(id, resume)).toThrow()
  expect(room(id).state, room(id).error).toBe('idle')
  expect(h.master.mock.calls.map(c => c[0])).toEqual([member, member, member])
  const last = h.master.mock.calls[2]!
  expect(last[1]).toContain('INDEPENDENT-TEST-OK')
  expect(JSON.stringify(last[2])).not.toMatch(/meeting_test|project_read/)
  expect(last[5]).toBeUndefined()
  expect(h.grants()).toEqual([])
}, 30000)

it.each(['disagreement', 'budget', 'failure'])('A8 binds each review to the version seen and blocks unresolved approval (%s)', async route => {
  h = isolated()
  const issue = '原始数据必须保持只读，v1 却提出覆盖源数据'
  speak({ text: '提出 v1', draft: '版本 1', next: 'peer' },
    { text: issue, next: 'ready', draft: '', review: 'disagree' })
  if (route === 'failure') speak(new Error('participant unavailable'))
  if (route === 'disagreement') speak({ text: '已改用输出副本，建议核对', next: 'peer', draft: '版本 2', review: 'resolved' },
    { text: '第二版已避免原始数据写入', next: 'ready', draft: '', review: 'agree' })
  const { id } = h.app.meetings.start({ text: '@总控 @规划 请讨论实施路线', project_id, budget: route === 'budget' ? 2 : 8 }, identity())
  await h.effects.idle('meeting')
  const m = room(id)
  expect(m.reviews, m.error).toContainEqual(expect.objectContaining({ version: 1, author: 'planner', verdict: 'disagree' }))
  if (route === 'disagreement') {
    expect(h.master.mock.calls.map(c => c[0])).toEqual(['orchestrator', 'planner', 'orchestrator', 'planner'])
    expect(m.state, m.error).toBe('ready')
    expect(m.reviews).toContainEqual(expect.objectContaining({ version: 2, author: 'planner', verdict: 'agree' }))
    expect(m.unresolved ?? []).toHaveLength(0)
  } else {
    expect(m.unresolved?.join(' ')).toContain(issue)
    expect(() => command(id, { action: 'finalize' })).toThrow()
    expect(m.reviews?.some(review => review.verdict === 'agree')).toBe(false)
    expect(h.master).toHaveBeenCalledTimes(route === 'budget' ? 2 : 3)
  }
  expect(h.grants()).toEqual([])
})

it.each(['discussion', 'finalization'])('A3 pre-question queue is not a reply and is consumed once after the real answer (%s)', async phase => {
  h = isolated()
  const initial = phase === 'finalization' ? await shortMeeting() : undefined
  let release!: () => void
  h.master.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { release = resolve })
    return response({ response: initial ? { question: promptChoice.text } : promptChoice }, 'planner-turn')
  })
  const m = initial ? command(initial.id, { action: 'finalize', speaker: 'planner' })!
    : h.app.meetings.start({ project_id, text: '@规划 请提问' }, identity())
  await vi.waitFor(() => expect(release).toBeDefined())
  const queued = '@总控 补充背景资料，非问题答复'
  try { command(m.id, { action: 'send', delivery: 'queue', text: queued }) }
  finally { release() }
  await h.effects.idle('meeting')
  expect(room(m.id).state, room(m.id).error).toBe('waiting')
  expect(room(m.id).queued_messages?.map(row => row.text)).toEqual([queued])
  speak(choiceB, publicAnswer)
  command(m.id, { action: 'send', text: 'B' })
  await h.effects.idle('meeting')
  expect(h.master.mock.calls.slice(-2).map(c => c[0])).toEqual(['planner', 'orchestrator'])
  expect(room(m.id).entries.filter(e => e.text === queued)).toHaveLength(1)
  expect(room(m.id).queued_messages ?? []).toEqual([])
  expect(h.grants()).toEqual([])
})

it('A8 review and a new draft in the same response cannot self-approve the new draft', async () => {
  h = isolated()
  speak({ text: '第一版', draft: '版本 1', next: 'peer' },
    { text: '认可原方案的核心目标，并补充第二版', next: 'ready', draft: '版本 2', review: 'agree' })
  const { id } = h.app.meetings.start({ text: '@总控 @规划 核对目标并提出具体方案', project_id }, identity())
  await h.effects.idle('meeting')
  expect(room(id).draft_version).toBe(2)
  expect(room(id).reviews?.map(r => [r.version, r.author, r.verdict])).toEqual([[1, 'planner', 'agree']])
  expect(h.grants()).toHaveLength(0)
})
