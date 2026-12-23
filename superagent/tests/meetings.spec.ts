import { afterEach, expect, it, vi } from 'vitest'
import { clusterHost } from './fixtures/cluster.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'

let host: ReturnType<typeof clusterHost>
afterEach(async () => { await host.orchestrator.closeAndDrain(); host.close() })
const project_id = 'fixture-project', owner = 'local-owner'
const post = (path: string, body: unknown, key: string = crypto.randomUUID()) => host.request('POST', path, body, { 'idempotency-key': key })
const reply = (output: unknown) => ({ thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(), output })
const ready = { text: '完成讨论', next: 'ready', draft: '按阶段交付并验证。' }
const plan = { title: '准备执行', steps: [{ id: 'one', role: 'analyst', title: '检查接口', acceptance: '保存证据', depends_on: [] }] }
const get = (id: string) => host.orchestrator.meetings.get(id, owner)
async function wait(id: string, state = 'ready') {
  await vi.waitFor(() => expect(get(id).state).toBe(state))
  return get(id)
}
it('runs independent speakers, carries peer responses and only transfers a reviewed draft once', async () => {
  const run = vi.fn<Reasoner['run']>(async (role, input) => {
    const context = JSON.parse(input)
    if (context.mode === 'plan') return reply(plan)
    if (context.task) return reply(ready)
    if (role === 'planner') return reply({ text: '规划的独立意见', next: 'peer', draft: '草稿' })
    return reply(context.transcript.length === 1 ? { text: '总控的提议', next: 'peer', draft: '' } : ready)
  })
  host = clusterHost({ run })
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
  const path = 'meetings/' + id, confirm = { action: 'confirm', expected_version: m.version }
  expect((await post(path, { ...confirm, expected_version: 1 })).status).toBe(409)
  const handoff = await post(path, confirm, 'confirm')
  expect(handoff.body.state).toBe('transferred')
  expect((await post(path, confirm, 'confirm')).body.task_id).toBe(handoff.body.task_id)
  await vi.waitFor(() => expect(host.store.cluster.groups.get(handoff.body.task_id)?.stage).toBe('awaiting_plan_approval'))
  const task = host.store.cluster.groups.list()[0]!
  expect(host.store.cluster.attachments.list(task.id, owner).map(f => f.name)).toEqual(['goal.txt'])
  expect(task.goal).toContain(ready.draft)
  expect(task.goal).not.toContain('规划的独立意见')
  expect(task.ticket_ids).toEqual([])
  expect((await host.request('GET', 'projects/' + project_id + '/meetings')).body).toHaveLength(1)
  const revision = await post('meetings', { project_id, text: '@总控 修订规划', conversation_id: handoff.body.conversation_id })
  const reviewed = await wait(revision.body.id)
  expect(reviewed.linked_task).toMatchObject({ revision: 1, status: '等待计划确认' })
  expect(host.store.cluster.groups.get(task.id)?.plan_id).toBe(task.plan_id)
  expect(host.orchestrator.meetings.list(project_id, owner).find(room => room.id === reviewed.id))
    .toMatchObject({ draft_version: reviewed.draft_version, draft_at: reviewed.draft_history?.at(-1)?.at })
  const update = { action: 'confirm', expected_version: reviewed.version, task_version: reviewed.task_version }
  expect((await post('meetings/' + reviewed.id, { ...update, task_version: 999 })).status).toBe(409)
  expect((await post('meetings/' + reviewed.id, update)).body.task_id).toBe(task.id)
  expect(host.store.cluster.groups.list()).toHaveLength(1)
  await vi.waitFor(() => expect(host.store.cluster.groups.get(task.id)?.stage).toBe('awaiting_plan_approval'))
  const before = host.store.cluster.groups.get(task.id)!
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
  run.mockImplementation(async () => reply({ ...ready, draft: '未确认的新建议' }))
  await post('meetings/' + linked.id, { action: 'continue', expected_version: get(linked.id).version })
  expect((await wait(linked.id)).conclusion_version).toBe(2)
  expect(host.store.cluster.groups.get(task.id)?.plan_id).toBe(before.plan_id)
  const memory = host.orchestrator.memory.context(task.id, owner)
  expect(memory.summaries[0]?.items).toEqual([])
  const notes = memory.recent.filter(e => e.meeting_id === linked.id)
  expect(notes.map(e => e.conclusion_version)).toEqual([2])
  expect(notes[0]?.content).toContain('未确认的新建议')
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
it.each([project_id, undefined])('promotes ordinary chat through the engine without a grant (project %s)', async project_id => {
  const run = vi.fn<Reasoner['run']>(async (_role, input) => {
    const context = JSON.parse(input)
    return reply(context.mode === 'plan' ? plan : { response: { action: 'request_team', reason: '需要实现和验证协作' } })
  })
  host = clusterHost({ run })
  const { body } = await post('conversations', { project_id, text: '完成项目', mode: 'chat' })
  if (!project_id) {
    await vi.waitFor(() => expect(host.orchestrator.conversations.page(body.conversation.id, owner).messages[0]?.team_requested).toBe(true))
    expect(host.store.cluster.groups.list()).toHaveLength(0)
    const assigned = await post('conversations/' + body.conversation.id + '/plan', { text: '完成项目', project_id: 'fixture-project' })
    expect(assigned.body.conversation.project_id).toBe('fixture-project')
  }
  await vi.waitFor(() => expect(host.store.cluster.groups.list()[0]?.stage).toBe('awaiting_plan_approval'))
  const task = host.store.cluster.groups.list()[0]!
  expect(task.goal).toBe('完成项目')
  expect(task.grant_id).toBeUndefined()
  expect(host.orchestrator.conversations.get(body.conversation.id, owner).task_id).toBe(task.id)
  expect(JSON.parse(run.mock.calls[0]![1]).available_agents.map((a: {id:string}) => a.id)).not.toContain('planner')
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
  answer = { ...ready, draft: '修订后的草稿' }
  await command('continue')
  expect((await wait(id)).conclusion_version).toBe(2)
  const failed = vi.spyOn(chats, 'addMeetingNote').mockImplementationOnce(() => { throw Error('private detail') })
  answer = { next: 'done', draft: '', text: '共识是取消方案，分歧与未验证事项均无。' }
  await command('continue')
  expect((await wait(id, 'idle')).return_result).toMatchObject({ status: 'failed', reason: '写入原对话失败，请重试。' })
  failed.mockRestore()
  expect(chats.meetingContext(chat)).toHaveLength(1)
  expect(chats.meetingContext(chat)[0]?.text).toContain('修订后的草稿')
  expect((await command('return')).return_result).toEqual({ mode: 'manual', status: 'sent' })
  expect(chats.meetingContext(chat).map(row => row.text)).toEqual([expect.stringContaining(answer.text)])
  expect(host.store.memory.entries.list(chat.id, '', 0, 10).map(e => [e.conclusion_version, e.superseded_by]))
    .toEqual([[1, 2], [2, 3], [3, undefined]])
})
