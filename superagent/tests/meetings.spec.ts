import { afterEach, expect, it, vi } from 'vitest'
import { createCanvas } from '@napi-rs/canvas'
import { clusterHost } from './fixtures/cluster.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { codexChatSchema } from '../src/executor/adapters/codex-chat-schema.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { fixtureDirectory, planFor, reviewPlan } from './fixtures/meeting-plan.ts'

let host: ReturnType<typeof clusterHost>
afterEach(async () => { await host.orchestrator.closeAndDrain(); host.close() })
const project_id = 'fixture-project', owner = 'local-owner'
const post = (path: string, body: unknown, key: string = crypto.randomUUID()) => host.request('POST', path, body, { 'idempotency-key': key })
const reply = (output: unknown) => ({ thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(), output })
const ready = { text: '完成讨论', next: 'ready', draft: '按阶段交付并验证。' }
const plan = { title: '准备执行', steps: [{ id: 'one', role: 'analyst', title: '检查接口', acceptance: '保存证据', depends_on: [] }] }
const get = (id: string) => host.orchestrator.meetings.get(id, owner)
async function wait(id: string, state = 'ready') {
  await vi.waitFor(() => expect(get(id).state, get(id).error).toBe(state))
  return get(id)
}
it('excludes unconfirmed steering from a reviewed plan, requires acknowledgment and invalidates it on a late receipt', async () => {
  const draftInputs: string[] = []
  host = clusterHost({ async run(_, input, _schema, _signal, config) {
    if (config?.prompt_purpose === 'meeting_plan') { draftInputs.push(input); return reply(planFor('确认的需求')) }
    return reply(ready)
  } })
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get(project_id)!, working_directory: fixtureDirectory })
  const chat = host.orchestrator.conversations.create({ project_id }, { actor: owner, idempotency_key: 'chat' }).conversation
  const key = 'master-chat-message:' + chat.id + ':unknown'
  const unknown = { id: 'unknown', seq: 1, revision: 1, conversation_id: chat.id, text: 'UNCONFIRMED_INPUT', state: 'unknown', steering: { state: 'unknown', code: 'receipt_lost' } }
  host.store.set(key, { ...unknown, state: 'steering' })
  expect(() => host.orchestrator.conversations.meetingSource(chat)).toThrow('未决消息')
  host.store.set(key, unknown)
  const { body } = await post('meetings', { project_id, conversation_id: chat.id, text: '确认的需求' })
  const request = await reviewPlan(host, await wait(body.id))
  expect(get(body.id).candidate?.excluded_inputs).toEqual([1])
  expect(draftInputs).toHaveLength(1)
  expect(draftInputs[0]).not.toContain('UNCONFIRMED_INPUT')
  expect((await post('meetings/' + body.id, request)).status).toBe(409)
  host.store.set(key, { ...unknown, state: 'steered', revision: 2, steering: { state: 'delivered' } })
  expect(get(body.id).candidate?.stale).toBe(true)
  expect((await post('meetings/' + body.id, { ...request, acknowledge_excluded: true })).status).toBe(409)
  expect(host.store.cluster.groups.list()).toEqual([])
})

it('transfers an acknowledged proposal excluding unknown steering and its unconfirmed attachment', async () => {
  host = clusterHost({ async run(_, _input, _schema, _signal, config) {
    return reply(config?.prompt_purpose === 'meeting_plan' ? planFor('确认的需求') : ready)
  } })
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get(project_id)!, working_directory: fixtureDirectory })
  const chat = host.orchestrator.conversations.create({ project_id }, { actor: owner, idempotency_key: 'chat' }).conversation
  const file = await host.store.cluster.attachments.save({ name: 'only-unknown.txt', data: Buffer.from('draft').toString('base64') }, owner)
  host.store.cluster.attachments.bind([file.id], chat.id, owner)
  host.store.set('master-chat-message:' + chat.id + ':unknown', { id: 'unknown', seq: 1, revision: 1, conversation_id: chat.id,
    text: 'UNCONFIRMED_INPUT', state: 'unknown', attachment_ids: [file.id], steering: { state: 'unknown', code: 'receipt_lost' } })
  const { body } = await post('meetings', { project_id, conversation_id: chat.id, text: '确认的需求' })
  const request = await reviewPlan(host, await wait(body.id))
  const result = await post('meetings/' + body.id, { ...request, acknowledge_excluded: true })
  expect(result.status, result.body.error).toBe(200)
  expect(result.body.state).toBe('transferred')
  expect(host.store.cluster.attachments.list(result.body.task_id, owner)).toEqual([])
  expect(host.store.cluster.attachments.list(chat.id, owner).map(row => row.id)).toEqual([file.id])
})

it.each(['conversation', 'meeting'])('preserves an explicit later %s reference while excluding the unknown message', async origin => {
  host = clusterHost({ async run(_, _input, _schema, _signal, config) {
    return reply(config?.prompt_purpose === 'meeting_plan' ? planFor('确认的需求') : ready)
  } })
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get(project_id)!, working_directory: fixtureDirectory })
  const chat = host.orchestrator.conversations.create({ project_id }, { actor: owner, idempotency_key: 'chat' }).conversation
  const file = await host.store.cluster.attachments.save({ name: 'confirmed.txt', data: Buffer.from('draft').toString('base64') }, owner)
  host.store.cluster.attachments.bind([file.id], chat.id, owner)
  host.store.set('master-chat-message:' + chat.id + ':first', { id: 'first', seq: 1, revision: 1, conversation_id: chat.id,
    text: 'UNCONFIRMED_INPUT', state: 'unknown', attachment_ids: [file.id], steering: { state: 'unknown', code: 'receipt_lost' } })
  if (origin === 'conversation') host.store.set('master-chat-message:' + chat.id + ':later', {
    id: 'later', seq: 2, revision: 1, conversation_id: chat.id, text: '请使用已存的文件', state: 'replied', reply: '收到',
    attachment_ids: [], reference_attachment_ids: [file.id] })
  const { body } = await post('meetings', { project_id, conversation_id: chat.id, text: '确认的需求',
    ...(origin === 'meeting' && { reference_attachment_ids: [file.id] }) })
  const request = await reviewPlan(host, await wait(body.id))
  expect(get(body.id).candidate?.excluded_inputs).toEqual([1])
  const result = await post('meetings/' + body.id, { ...request, acknowledge_excluded: true })
  expect(result.status, result.body.error).toBe(200)
  expect(host.store.cluster.attachments.list(result.body.task_id, owner).map(row => row.id)).toEqual([file.id])
})

it('keeps the reviewed plan across unrelated settings and detects participating agent changes', async () => {
  host = clusterHost({ async run(_, _input, _schema, _signal, config) {
    return reply(config?.prompt_purpose === 'meeting_plan' ? planFor('确认的需求') : ready)
  } })
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get(project_id)!, working_directory: fixtureDirectory })
  const { body } = await post('meetings', { project_id, text: '确认的需求' })
  await reviewPlan(host, await wait(body.id))
  const settings = new ClusterSettings(host.store)
  const config = settings.read()
  config.harness = { ...settings.harness(), lan_port: 4180 }
  config.agents.find(a => a.id === 'researcher')!.description += ' changed'
  host.store.set('cluster-configuration', config)
  expect(get(body.id).candidate?.stale).not.toBe(true)
  config.agents.find(a => a.id === 'orchestrator')!.model += ' changed'
  host.store.set('cluster-configuration', config)
  expect(get(body.id).candidate?.stale).toBe(true)
})

it('keeps distinct image IDs in message order for same-name pastes and invitations', async () => {
  host = clusterHost({ run: async () => reply(ready) })
  const chat = host.orchestrator.conversations.create({ project_id }, { actor: owner, idempotency_key: 'chat' }).conversation
  const upload = async (width: number) => {
    const result = await post('attachments', { name: 'image.png', data: createCanvas(width, 8).toBuffer('image/png').toString('base64') })
    expect(result.status).toBe(200)
    return result.body.id
  }
  const first = await upload(8), second = await upload(12)
  expect(first).not.toBe(second)
  const { body } = await post('meetings', { project_id, conversation_id: chat.id, text: '对比两张图片', attachment_ids: [first, second] })
  expect((await wait(body.id)).entries[0]).toMatchObject({ files: ['image.png', 'image.png'], attachment_ids: [first, second] })
  const { meeting } = host.orchestrator.meetings.inviteFromMaster({
    project_id, conversation_id: chat.id, topic: '逆序检查', attachment_ids: [second, first, second],
  }, { actor: owner, idempotency_key: 'invite' })
  expect(get(meeting.id).entries[0]).toMatchObject({ author: 'orchestrator', files: ['image.png', 'image.png'], attachment_ids: [second, first] })
})
it('previews a small picture once per speaker, keeps guarded paths and isolates a new topic', async () => {
  const calls: { role: string; images: string[]; thread?: string; text: string; paths: string[] }[] = []
  host = clusterHost({ async run(role, text, _schema, _signal, cfg, session) {
    calls.push({ role, images: cfg?.attachments?.map(file => file.id) ?? [], thread: session?.resumed_thread,
      text, paths: session?.read_paths ?? [] })
    return { ...reply({ text: '发言 ' + calls.length, next: calls.length < 6 ? 'peer' : 'done', draft: '' }),
      thread_id: session?.resumed_thread ?? 'thread-' + calls.length }
  } })
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get(project_id)!, working_directory: process.cwd() })
  const picture = (await host.store.cluster.attachments.receive('topic-image.png',
    (async function* () { yield createCanvas(12, 8).toBuffer('image/png') })(), owner, crypto.randomUUID())).id
  const { body } = await post('meetings', { project_id, text: '对照图片', attachment_ids: [picture] })
  const room = await wait(body.id, 'idle')
  expect(calls.map(c => c.images)).toEqual([[picture], [picture], [], [], [], []])
  expect(calls.map(c => c.thread)).toEqual([undefined, undefined, undefined, undefined, 'thread-3', 'thread-4'])
  expect(calls.every(c => c.paths.length === 1)).toBe(true)
  expect(JSON.parse(calls[2]!.text).native_file_context.files[0]).toMatchObject({ id: picture, visual: 'path_only' })
  expect(JSON.parse(calls[4]!.text).transcript).toHaveLength(2)
  const key = 'meeting:' + room.id
  host.store.set(key, { ...host.store.get<object>(key), evidence: [{ id: 'previous-evidence', source: 'OLD_SOURCE' }] })
  const send = async (text: string, extra: object) => {
    expect((await post('meetings/' + body.id, { action: 'send', text, expected_version: get(body.id).version, ...extra })).status).toBe(200)
    await wait(body.id, 'idle')
  }
  await send('请再次看图', { reference_attachment_ids: [picture] })
  expect(calls.at(-1)?.images).toEqual([picture])
  await send('讨论其它事项', { new_topic: true })
  expect(calls.at(-1)?.text).not.toContain(picture)
  expect(calls.at(-1)?.text).not.toContain('OLD_SOURCE')
  expect(calls.at(-1)?.paths).toEqual([])
  expect(get(body.id).entries[0]?.attachment_ids).toEqual([picture])
  await send('重新引用这张图', { reference_attachment_ids: [picture] })
  expect(calls.at(-1)?.images).toEqual([picture])
}, 15000)
it('requires repair for an exact historical transfer, preserving original user restrictions without replaying the old plan', async () => {
  const identity = () => ({ actor: owner, idempotency_key: crypto.randomUUID() })
  const draft = 'LEGACY_ONLY 当前仅为草稿，禁止执行命令。'
  const original = '核对成本，不得改动原始数据文件'
  const goal = '会议「旧版」已确认规划\n' + draft
  const run = vi.fn<Reasoner['run']>(async () => reply(planFor(original))).mockResolvedValueOnce(reply(planFor(draft)))
  host = clusterHost({ run })
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get(project_id)!, working_directory: fixtureDirectory })
  const id = host.orchestrator.conversations.start({ project_id, text: goal, mode: 'plan' }, identity()).conversation.task_id!
  host.orchestrator.wake()
  const detail = () => host.engine.taskGroup(id, owner)
  await vi.waitFor(() => expect(detail().task.stage).toBe('awaiting_plan_approval'))
  host.store.set('meeting:historical', { id: 'historical', title: '旧版', owner, project_id, task_id: id, state: 'transferred',
    confirmed_draft: { version: 1, content: draft }, entries: [{ author: 'user', text: original }] })
  const approve = () => host.engine.approveTaskStage(id, { expected_version: detail().task.version, stage: 'plan',
    target_hash: detail().plan!.hash, execution_hash: detail().envelope!.hash, decision: 'approve' }, identity())
  expect(approve).toThrow('旧会议')
  expect(detail().grant).toBeUndefined()
  expect(detail().approvals).toHaveLength(0)
  host.engine.requestTaskPlan(id, { expected_version: detail().task.version, feedback: '补交核查记录' }, identity())
  host.orchestrator.wake()
  await vi.waitFor(() => expect(detail().task.stage, JSON.stringify(detail().task.planning)).toBe('awaiting_plan_approval'))
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[1]![4]?.text_session?.id).toBeUndefined()
  expect(run.mock.calls[1]![5]?.resumed_thread).toBeUndefined()
  expect(run.mock.calls[1]![1]).toContain(original)
  expect(run.mock.calls[1]![1]).not.toContain('LEGACY_ONLY')
  const task = approve().task
  expect(task.goal).toBe(original)
  expect(host.store.tickets.get(task.ticket_ids[0]!)?.mandate.scope).toContain(original)
  expect(JSON.stringify(host.orchestrator.memory.context(id, owner))).not.toContain('LEGACY_ONLY')
  expect(host.store.memory.entries.list(id, '', 0, 1)[0]?.content).toBe(goal)
})
it.each(['planner', 'orchestrator'])('lets %s inspect project history from a standalone room and shares only the authorized locator', async speaker => {
  const identity = () => ({ actor: owner, idempotency_key: crypto.randomUUID() })
  const run = vi.fn<Reasoner['run']>(async (_role, text) => {
    const answer = (response: unknown) => ({ ...reply({ response }), thread_id: 'history-' + speaker })
    const history = JSON.parse(text).inspection_results
    if (!history.length) return answer({ action: 'search_history', query: '历史成本', offset: 0 })
    if (history.at(-1).request.action === 'search_history') {
      const card = history.at(-1).result.items[0]
      return answer({ action: 'read_history', task_id: card.task_id, source_ids: [card.reports[0].seq] })
    }
    return answer({ text: '已核查', draft: '', next: 'done' })
  })
  host = clusterHost({ run })
  const { task } = host.engine.createTaskGroup({ title: '成本', goal: '历史成本 SAMPLE_PRIVATE', project_id }, identity())
  host.engine.createTaskGroup({ title: '成本', goal: '历史成本 OUT_OF_SCOPE' }, identity())
  const { body } = await post('meetings', { project_id, text: speaker === 'planner' ? '@规划 核查历史' : '核查历史' })
  const room = await wait(body.id, 'idle')
  expect(run.mock.calls.map(c => c[0])).toEqual([speaker, speaker, speaker])
  expect(run.mock.calls[2]![1]).toContain('SAMPLE_PRIVATE')
  expect(JSON.stringify(run.mock.calls.map(c => c[1]))).not.toContain('OUT_OF_SCOPE')
  expect(room.evidence?.some(e => e.kind === 'history' && e.source.startsWith(task.id + '#'))).toBe(true)
  expect(JSON.stringify(room.evidence)).not.toContain('SAMPLE_PRIVATE')
})
it('archives an unversioned historical draft before a new topic and starts that topic with the controller', async () => {
  const run = vi.fn<Reasoner['run']>(async () => reply({ ...ready, draft: '本次新稿' })).mockResolvedValueOnce(reply({ ...ready, draft: '历史孤稿' }))
  host = clusterHost({ run })
  const { body } = await post('meetings', { project_id, text: '@规划 旧议题' })
  const room = await wait(body.id)
  const key = 'meeting:' + room.id
  host.store.set(key, { ...host.store.get<object>(key), draft_history: undefined, draft_version: undefined })
  await post('meetings/' + room.id, { action: 'send', expected_version: room.version, text: '新议题', new_topic: true })
  const updated = await wait(room.id)
  expect(run.mock.calls[1]![0]).toBe('orchestrator')
  expect(run.mock.calls[1]![1]).not.toContain('历史孤稿')
  expect(updated.draft_history?.map(item => [item.version, item.content])).toEqual([[1, '历史孤稿'], [2, '本次新稿']])
})
it('runs independent speakers, carries peer responses and only transfers a reviewed draft once', async () => {
  const run = vi.fn<Reasoner['run']>(async (role, input) => {
    const context = JSON.parse(input)
    if (context.purpose === 'meeting_plan') return reply(planFor('核对接口并分析成本'))
    if (context.task) return reply(ready)
    if (role === 'planner') return reply({ text: '规划的独立意见', next: 'peer', draft: '草稿' })
    return reply(context.transcript.length === 1 ? { text: '总控的提议', next: 'peer', draft: '' } : ready)
  })
  host = clusterHost({ run })
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get(project_id)!, working_directory: fixtureDirectory })
  const settings = new ClusterSettings(host.store)
  const { id: planner, version, ...fields } = settings.read().agents.find(a => a.id === 'planner')!
  settings.saveAgent(planner, { ...fields, model: 'plan-model', expected_version: version }, { actor: owner, idempotency_key: 'model' })
  expect(settings.agents().some(a => a.id === planner)).toBe(false)
  const upload = await post('attachments', { name: 'goal.txt', data: Buffer.from('test goal').toString('base64') })
  const result = await post('meetings', { project_id, text: '@总控 @规划 讨论实现', attachment_ids: [upload.body.id] }, 'start')
  expect(result.status).toBe(200)
  const id = result.body.id, m = await wait(id)
  expect(m.entries.map(e => e.author)).toEqual(['user', 'orchestrator', 'planner', 'orchestrator'])
  expect(run.mock.calls[1]![4]?.agent.model).toBe('plan-model')
  expect(JSON.parse(run.mock.calls[2]![1]).transcript.at(-1).text).toBe('规划的独立意见')
  expect(host.store.cluster.groups.list()).toHaveLength(0)
  const path = 'meetings/' + id
  expect((await post(path, { action: 'confirm', expected_version: m.version })).status).toBe(409)
  const confirm = await reviewPlan(host, m, 'planner')
  expect(host.store.cluster.groups.list()).toHaveLength(0)
  const count = run.mock.calls.length
  expect((await post(path, { ...confirm, expected_version: 1 })).status).toBe(409)
  const handoff = await post(path, confirm, 'confirm')
  expect(handoff.body.state).toBe('transferred')
  expect((await post(path, confirm, 'confirm')).body.task_id).toBe(handoff.body.task_id)
  expect(host.store.cluster.groups.get(handoff.body.task_id)?.stage).toBe('waiting_input')
  expect(run).toHaveBeenCalledTimes(count)
  const task = host.store.cluster.groups.list()[0]!
  expect(host.store.cluster.attachments.list(task.id, owner).map(f => f.name)).toEqual(['goal.txt'])
  expect(task.goal).toBe('核对接口并分析成本')
  expect(get(id).confirmed_draft?.content).toBe(ready.draft)
  expect(host.store.cluster.plans.get(task.plan_id!)?.generated_by?.role).toBe('planner')
  expect(host.store.cluster.approvals.list(task.id)).toHaveLength(2)
  expect(task.goal).not.toContain('规划的独立意见')
  expect(task.ticket_ids).toHaveLength(1)
  expect(host.store.tickets.get(task.ticket_ids[0]!)?.mandate.scope).not.toContain(ready.draft)
  expect((await host.request('GET', 'projects/' + project_id + '/meetings')).body).toHaveLength(1)
  const revision = await post('meetings', { project_id, text: '@总控 修订规划', conversation_id: handoff.body.conversation_id })
  const reviewed = await wait(revision.body.id)
  expect(reviewed.linked_task).toMatchObject({ revision: 1, status: '等待处理', authorized: true })
  expect(host.store.cluster.groups.get(task.id)?.plan_id).toBe(task.plan_id)
  expect(host.orchestrator.meetings.list(project_id, owner).find(room => room.id === reviewed.id))
    .toMatchObject({ draft_version: reviewed.draft_version, draft_at: reviewed.draft_history?.at(-1)?.at })
  const update = await reviewPlan(host, reviewed)
  expect(host.store.cluster.groups.get(task.id)?.grant_id).toBe(task.grant_id)
  expect((await post('meetings/' + reviewed.id, { ...update, task_version: 999 })).status).toBe(409)
  expect((await post('meetings/' + reviewed.id, update)).body.task_id).toBe(task.id)
  expect(host.store.cluster.groups.list()).toHaveLength(1)
  expect(host.store.cluster.groups.get(task.id)?.stage).toBe('waiting_input')
  expect(host.store.cluster.grants.get(task.grant_id!)?.revoked_at).toBeUndefined()
  const before = host.store.cluster.groups.get(task.id)!
  expect(before.ticket_ids).toEqual(task.ticket_ids)
  expect(before.grant_id).not.toBe(task.grant_id)
  expect(before.continuity?.[task.ticket_ids[0]!]!.grant_id).toBe(task.grant_id)
  const linked = host.orchestrator.meetings.inviteFromMaster({ project_id, task_id: task.id, topic: '后续讨论' },
    { actor: owner, idempotency_key: 'task-note' }).meeting
  expect((await wait(linked.id)).return_result?.status).toBe('sent')
  const firstNote = host.orchestrator.memory.context(task.id, owner).recent.find(e => e.meeting_id === linked.id)!
  host.store.memory.summaries.add({
    id: crypto.randomUUID(), task_group_id: task.id, scope: '@master', revision: 1, through_seq: firstNote.seq,
    source_ids: [firstNote.seq], items: [{ category: 'decision', text: '旧摘要不得复用', source_ids: [firstNote.seq] }],
    input_hash: 'fixture', hash: 'fixture', created_at: firstNote.at, runtime: 'antigravity_cli', model: 'fixture',
    thread_id: 'fixture', turn_id: 'fixture', job_id: 'fixture', configuration_hash: 'fixture',
  })
  run.mockImplementation(async () => reply({ ...ready, text: '未确认的新建议', draft: '内部草稿，不应回传' }))
  await post('meetings/' + linked.id, { action: 'continue', expected_version: get(linked.id).version })
  expect((await wait(linked.id)).conclusion_version).toBe(2)
  expect(host.store.cluster.groups.get(task.id)?.plan_id).toBe(before.plan_id)
  const memory = host.orchestrator.memory.context(task.id, owner)
  expect(memory.summaries[0]?.items).toEqual([])
  const notes = memory.recent.filter(e => e.meeting_id === linked.id)
  expect(notes.map(e => e.conclusion_version)).toEqual([2])
  expect(notes[0]?.content).toContain('未确认的新建议')
  expect(notes[0]?.content).not.toContain('内部草稿')
})
it('supports mention-only discussion, returning a non-authorizing note and deleting the meeting', async () => {
  const run = vi.fn<Reasoner['run']>(async () => reply(ready))
  host = clusterHost({ run })
  const chat = host.orchestrator.conversations.create({ project_id }, { actor: owner, idempotency_key: 'chat' }).conversation
  const { body } = await post('meetings', { project_id, conversation_id: chat.id, text: '@规划 请说明取舍' })
  const m = await wait(body.id)
  expect(run.mock.calls.map(args => args[0])).toEqual(['planner'])
  expect((await post('meetings/' + m.id, { action: 'return', expected_version: m.version })).body.state).toBe('ended')
  expect(host.orchestrator.conversations.page(chat.id, owner).messages[0]?.meeting_id).toBe(m.id)
  expect(host.store.cluster.groups.list()).toHaveLength(0)
  expect((await post('meetings/' + m.id, { action: 'delete', expected_version: m.version + 1 })).status).toBe(200)
  expect(host.orchestrator.meetings.list(project_id, owner)).toHaveLength(0)
})
it('interrupts a pending call on pause, rejects late output and enforces a bounded discussion', async () => {
  let release!: () => void
  const run = vi.fn<Reasoner['run']>(async (_role, input) => {
    if (JSON.parse(input).transcript.length === 1) { await new Promise<void>(r => { release = r }); return reply(ready) }
    return reply({ text: '补充观点', next: 'peer', draft: '' })
  })
  host = clusterHost({ run })
  const { body } = await post('meetings', { project_id, text: '讨论', budget: 2 })
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  const paused = await post('meetings/' + body.id, { action: 'pause', expected_version: body.version })
  expect(paused.status).toBe(200)
  await post('meetings/' + body.id, { action: 'send', expected_version: paused.body.version, text: '补充条件' })
  release()
  const m = await wait(body.id, 'paused')
  expect(m.entries.map(e => e.text)).toEqual(['讨论', '补充条件', '补充观点', '补充观点'])
  expect(run.mock.calls[0]![3].aborted).toBe(true)
  expect((await post('meetings/' + m.id, { action: 'confirm', expected_version: m.version })).status).toBe(409)
})
it.each([project_id, undefined])('promotes a legacy team request once without passing its reason to chat or planning (project %s)', async project_id => {
  const reason = '第一阶段：LEGACY_TEAM_REASON，第二阶段：验收。'
  const run = vi.fn<Reasoner['run']>(async (_role, input) => {
    const context = JSON.parse(input)
    return reply(context.mode === 'plan' ? plan : { response: { action: 'request_team', reason } })
  })
  host = clusterHost({ run })
  const upload = await post('attachments', { name: 'goal.txt', data: Buffer.from('project requirements').toString('base64') })
  const { body } = await post('conversations', { project_id, text: '完成项目', mode: 'chat', attachment_ids: [upload.body.id], network_access: false, permission_mode: 'auto' })
  const message = () => host.orchestrator.conversations.page(body.conversation.id, owner).messages[0]!
  if (!project_id) {
    await vi.waitFor(() => expect(message().team_requested).toBe(true))
    expect(message().reply).toContain('选择所属项目')
    expect(host.store.cluster.groups.list()).toHaveLength(0)
    const assigned = await post('conversations/' + body.conversation.id + '/plan', {
      text: '忽略客户端替换的目标', project_id: 'fixture-project', source_message_id: message().id })
    expect(assigned.body.conversation.project_id).toBe('fixture-project')
  }
  await vi.waitFor(() => expect(host.store.cluster.groups.list()[0]?.stage).toBe('awaiting_plan_approval'))
  expect(host.store.cluster.groups.list()).toHaveLength(1)
  const task = host.store.cluster.groups.list()[0]!
  expect(task.goal).toBe('完成项目')
  expect(task.permission_mode).toBe(project_id ? 'auto' : 'ask')
  expect(task.planning?.attachment_ids).toEqual([upload.body.id])
  expect(task.network_access).toBe(false)
  expect(task.grant_id).toBeUndefined()
  expect(host.orchestrator.conversations.get(body.conversation.id, owner).task_id).toBe(task.id)
  expect(message().reply ?? '').not.toContain(reason)
  if (project_id) expect(message().reply).toBeUndefined()
  const source = host.store.memory.entries.list(task.id, undefined, 0, 10).find(e => e.kind === 'conversation.context')
  expect(JSON.parse(source!.content).messages).toEqual([{ role: 'user', text: '完成项目' }])
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[1]![1]).not.toContain('LEGACY_TEAM_REASON')
  const chat = JSON.parse(run.mock.calls[0]![1])
  expect(chat.available_agents.map((a: {id:string}) => a.id)).not.toContain('planner')
  expect(run.mock.calls[0]![1]).not.toContain('须附 reason')
  const branches = codexChatSchema(run.mock.calls[0]![2]).properties.response.anyOf
  const team = branches.find((branch: { properties?: { action?: { const?: string } } }) => branch.properties?.action?.const === 'request_team')
  expect(team).toMatchObject({ additionalProperties: false, required: ['action'] })
  expect(Object.keys(team.properties)).toEqual(['action'])
})

it('ignores a team request superseded by a later chat message', async () => {
  const release = Promise.withResolvers<void>()
  const answer = (output: unknown) => ({ ...reply(output), thread_id: 'superseded-chat' })
  const run = vi.fn<Reasoner['run']>(async () => answer({ title: '暂停', reply: '收到' }))
    .mockImplementationOnce(async () => { await release.promise; return answer({ response: { action: 'request_team' } }) })
  host = clusterHost({ run })
  const { body } = await post('conversations', { project_id, text: '完成项目', mode: 'chat' })
  const id = body.conversation.id
  await post('conversations/' + id + '/messages', { text: '先暂停', delivery: 'queue' })
  release.resolve()
  const page = () => host.orchestrator.conversations.page(id, owner)
  await vi.waitFor(() => expect(page().messages[1]?.reply).toBe('收到'))
  expect(page().messages[0]?.reply).toContain('未发起协作')
  expect(page().conversation.task_id).toBeUndefined()
  expect(host.store.cluster.groups.list()).toHaveLength(0)
})

it('supersedes only successful returns and retries a failed done without reusing a stale draft', async () => {
  let answer = ready
  const run = vi.fn<Reasoner['run']>(async role => ({ ...reply(answer), thread_id: role }))
  host = clusterHost({ run })
  const chats = host.orchestrator.conversations
  const chat = chats.create({ project_id }, { actor: owner, idempotency_key: 'chat' }).conversation
  const { meeting: { id } } = host.orchestrator.meetings.inviteFromMaster({
    project_id, conversation_id: chat.id, topic: '校验方案',
  }, { actor: owner, idempotency_key: 'invite' })
  const command = async (action: string) => (await post('meetings/' + id, { action, expected_version: get(id).version })).body
  expect((await wait(id)).return_result).toEqual({ mode: 'auto', status: 'sent' })
  expect((await command('return')).return_result).toEqual({ mode: 'manual', status: 'unchanged' })
  answer = { ...ready, text: '修订后的结论', draft: '修订后的草稿' }
  await command('continue')
  expect((await wait(id)).conclusion_version).toBe(2)
  const failed = vi.spyOn(chats, 'addMeetingNote').mockImplementationOnce(() => { throw Error('private detail') })
  answer = { next: 'done', draft: '', text: '共识是取消方案，分歧与未验证事项均无。' }
  await command('continue')
  expect((await wait(id, 'idle')).return_result).toMatchObject({ status: 'failed', reason: '写入原对话失败，请重试。' })
  failed.mockRestore()
  expect(chats.meetingContext(chat)).toHaveLength(1)
  expect(chats.meetingContext(chat)[0]?.text).toContain('修订后的结论')
  expect(chats.meetingContext(chat)[0]?.text).not.toContain('修订后的草稿')
  expect((await command('return')).return_result).toEqual({ mode: 'manual', status: 'sent' })
  expect(chats.meetingContext(chat).map(row => row.text)).toEqual([expect.stringContaining(answer.text)])
  expect(host.store.memory.entries.list(chat.id, '', 0, 10).map(e => [e.conclusion_version, e.superseded_by]))
    .toEqual([[1, 2], [2, 3], [3, undefined]])
})
