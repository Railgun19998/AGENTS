import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { Store } from '../src/app/store.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { documentsDirectory } from '../src/cluster/paths.ts'
import { TaskProjects } from '../src/cluster/projects.ts'
import { runtimeEnvironment } from '../src/cluster/network.ts'
import { runtimeEntry } from '../src/cluster/runtime-entry.ts'
import { clusterHost } from './fixtures/cluster.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'

let host: ReturnType<typeof clusterHost>
const headers = (key: string = crypto.randomUUID()) => ({ 'idempotency-key': key })
const result = (output: unknown) => ({ output, thread_id: 'native-chat', turn_id: 'turn-chat' })
// A confirmed native continuation retains the prior reply in its thread and local history, without resending its text.
function expectContinuation(id: string, next: Parameters<Reasoner['run']>, reply: string) {
  const saved = host.store.memory.entries.list(id).find(entry => entry.kind === 'agent.reply')
  expect(saved).toMatchObject({ content: reply, thread_id: 'native-chat', native_history: { source: 'output' } })
  expect(next[5]?.resumed_thread ?? next[4]?.text_session?.id).toBe(saved!.thread_id)
  expect(JSON.parse(next[1]).memory_context.continued_session).toBe(true)
  expect(next[1]).not.toContain(reply)
}
const settled = async (id: string) => { await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.planning?.state).toBe('completed')); return host.engine.taskGroup(id, 'local-owner') }
beforeEach(() => { host = clusterHost() })
afterEach(() => { host.close(); vi.unstubAllEnvs() })

it('persists an existing project directory, replays creation and retains it across database reopen', async () => {
  const input = { name: '有文件夹的项目', working_directory: process.cwd() }, key = headers()
  const created = await host.request('POST', 'projects', input, key)
  expect(created.status).toBe(200)
  expect(created.body.working_directory).toBe(realpathSync(process.cwd()))
  expect(await host.request('POST', 'projects', input, key)).toEqual(created)
  expect((await host.request('POST', 'projects', { ...input, working_directory: 'C:\\missing' }, key)).status).toBe(409)
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(reopened.cluster.projects.get(created.body.id)).toEqual(created.body) } finally { reopened.close() }
})
it('browses only one existing directory and refuses unsafe or missing project folders', async () => {
  expect(await host.request('GET', 'project-folders')).toMatchObject({
    status: 200, body: { path: realpathSync(documentsDirectory()), selectable: false, creatable: true },
  })
  const folders = await host.request('GET', 'project-folders?path=' + encodeURIComponent(process.cwd()))
  expect(folders).toMatchObject({ status: 200, body: { path: realpathSync(process.cwd()), selectable: true } })
  expect(folders.body.directories.some((entry: { name: string }) => entry.name === 'src')).toBe(true)
  expect((await host.request('GET', 'project-folders?path=computer')).body.directories).toContainEqual({ name: 'C:', path: 'C:\\' })
  for (const path of ['C:\\', homedir(), homedir() + '\\Documents', 'C:\\definitely-missing-agents-project', 'relative/path'])
    expect((await host.request('POST', 'projects', { name: path, working_directory: path }, headers())).status).toBe(400)
  expect((await host.request('GET', 'projects')).body).toHaveLength(1)
  expect((await host.request('GET', 'project-folders?path=relative')).status).toBe(400)
  expect((await host.request('GET', 'project-folders', undefined, { origin: 'https://other.example' })).status).toBe(403)
})
it('creates and enters one project folder, replays the command and waits for explicit project creation', async () => {
  const parent = mkdtempSync(join(realpathSync(process.cwd()), 'project-folders-'))
  try {
    const name = '新项目 01', path = join(parent, name), input = { parent, name }, key = headers()
    const created = await host.request('POST', 'project-folders', input, key)
    expect(created).toMatchObject({ status: 200, body: { path, parent, selectable: true, directories: [] } })
    expect(readdirSync(path)).toEqual([])
    expect(await host.request('POST', 'project-folders', input, key)).toEqual(created)
    expect((await host.request('POST', 'project-folders', { parent, name: '其他目录' }, key)).status).toBe(409)
    expect((await host.request('POST', 'project-folders', input, headers())).status).toBe(409)
    expect(readdirSync(parent)).toEqual([name])
    expect((await host.request('GET', 'projects')).body).toHaveLength(1)
    expect(await host.request('POST', 'projects', { name, working_directory: path }, headers()))
      .toMatchObject({ status: 200, body: { name, working_directory: path } })
  } finally { rmSync(parent, { recursive: true, force: true }) }
})
it('refuses cross-origin, unkeyed, invalid and nested folder creation without writing anything', async () => {
  const root = mkdtempSync(join(realpathSync(process.cwd()), 'project-folders-'))
  try {
    const parent = join(root, 'parent'), input = { parent, name: '新项目' }
    mkdirSync(parent)
    expect((await host.request('POST', 'project-folders', input, { ...headers(), origin: 'https://other.example' })).status).toBe(403)
    expect((await host.request('POST', 'project-folders', input)).status).toBe(400)
    for (const location of ['computer', relative(process.cwd(), parent), join(parent, 'missing')])
      expect((await host.request('POST', 'project-folders', { ...input, parent: location }, headers())).status).toBe(400)
    for (const name of ['', ' ', '.', '..', '../escape', '..\\escape', 'a/b', 'a\\b', 'a:b', 'bad?', 'CON.txt', 'NUL', 'end.', 'end '])
      expect((await host.request('POST', 'project-folders', { parent, name }, headers())).status, name).toBe(400)
    expect(readdirSync(parent)).toEqual([])
    expect(readdirSync(root)).toEqual(['parent'])
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it.each([undefined, 'agent'] as const)('defaults %s to a direct reply without a plan, approvals, tickets or grant', async mode => {
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '你好，回复我。', ...(mode ? { mode } : {}) }, headers())
  const detail = await settled(created.body.task.id)
  expect(detail.task).toMatchObject({ stage: 'replied', planning: { kind: 'chat' }, reply: '你好，已收到你的消息。' })
  expect(detail.plan).toBeUndefined(); expect(detail.approvals).toEqual([]); expect(detail.grant).toBeUndefined(); expect(detail.work_items).toEqual([])
  expect(host.store.cluster.plans.count(detail.task.id)).toBe(0)
})
it('requires explicit plan mode, rejects invalid modes and distinguishes mode changes under an idempotency key', async () => {
  const input = { project_id: 'fixture-project', goal: '安排工作', mode: 'plan' }
  const created = await host.request('POST', 'task-groups', input, headers('plan'))
  expect((await settled(created.body.task.id)).task.stage).toBe('awaiting_plan_approval')
  expect(await host.request('POST', 'task-groups', input, headers('plan'))).toEqual(created)
  expect((await host.request('POST', 'task-groups', { ...input, mode: 'agent' }, headers('plan'))).status).toBe(409)
  expect((await host.request('POST', 'task-groups', { ...input, mode: 'auto' }, headers())).status).toBe(400)
})
it('continues ordinary conversation with original messages and replies in context and keeps the mode', async () => {
  host.close()
  const run = vi.fn<Reasoner['run']>(async (_role, text) => result({ title: '连续对话', reply: JSON.parse(text).feedback ? '仍保留 0 和 null 的区别。' : '0 是实测值，null 是未测试。' }))
  host = clusterHost({ run })
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '记住：0 与 null 含义不同。' }, headers())
  const first = await settled(created.body.task.id)
  await host.request('POST', `task-groups/${first.task.id}/plan-requests`, { expected_version: first.task.version, feedback: '复述这个区别' }, headers())
  const second = await settled(first.task.id)
  expect(second.task.planning?.kind).toBe('chat'); expect(second.plan).toBeUndefined()
  expectContinuation(first.task.id, run.mock.calls[1]!, '0 是实测值，null 是未测试。')
  expect(run.mock.calls.find(call => JSON.parse(call[1]).feedback === '复述这个区别')?.[4]?.mode).toBe('agent')
  const entries = host.store.memory.entries.list(first.task.id)
  expect(entries.filter(entry => entry.kind === 'agent.reply')).toHaveLength(2)
  expect(entries.find(entry => entry.kind === 'user.feedback')?.content).toBe('复述这个区别')
})
it.each(['fixture-project', undefined])('resends the original reply if the saved native binding is missing (%s)', async project_id => {
  host.close()
  const reply = '0 是实测值，null 是未测试。'
  const run = vi.fn<Reasoner['run']>(async () => result({ title: '连续对话', reply }))
  host = clusterHost({ run }, !!project_id)
  const created = await host.request('POST', 'task-groups', { project_id, goal: '记住这个区别' }, headers())
  const first = await settled(created.body.task.id)
  const bindings = host.store.keys('cluster-runtime-session:' + first.task.id + ':master:')
  expect(bindings).toHaveLength(1)
  host.store.delete(bindings[0]!)
  await host.request('POST', `task-groups/${first.task.id}/plan-requests`, { expected_version: first.task.version, feedback: '复述' }, headers())
  await settled(first.task.id)
  expect(run.mock.calls[1]![1]).toContain(reply)
})
it.each(['failed', 'diagnostic', 'replied'] as const)('answers chat in a %s planning task without changing it, then accepts an explicit plan adjustment', async state => {
  host.close()
  const run = vi.fn<Reasoner['run']>(async (_role, text) => {
    const input = JSON.parse(text)
    return result(input.purpose === 'task_message'
      ? { reply: input.message === '和我随便说一句话' ? '今天也可以轻松一点。' : '正在申请调整本任务计划。', forward: null,
          control: input.message === '跳过研究步骤，改为核查已有成果' ? 'replan' : null }
      : { title: '核查已有成果', steps: [{ id: 'verify', role: 'verifier', title: '核查已有成果', acceptance: '核对文件', depends_on: [] }] })
  })
  host = clusterHost({ run })
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '检查总控和子 Agent', mode: 'plan' }, headers())
  const first = await settled(created.body.task.id), task = host.store.cluster.groups.get(first.task.id)!
  task.stage = state === 'replied' ? 'replied' : 'planning'
  task.planning!.kind = state === 'diagnostic' ? 'diagnostic' : 'plan'
  task.planning!.state = state === 'failed' ? 'failed' : 'completed'
  task.planning!.error = 'Codex 连续 180 秒未收到当前轮次响应。'
  if (state === 'diagnostic') task.planning!.retry_kind = 'plan'
  host.store.cluster.groups.save(task)
  const before = structuredClone(task)
  const said = await host.request('POST', `task-groups/${task.id}/messages`, { text: '和我随便说一句话' }, headers())
  const latest = (id: string) => host.store.cluster.events.recent(task.id).filter(event => event.type.startsWith('conversation.') && event.data.id === id).at(-1)?.data
  await vi.waitFor(() => expect(latest(said.body.id)).toMatchObject({ state: 'replied', reply: '今天也可以轻松一点。' }))
  expect(host.store.cluster.groups.get(task.id)).toEqual(before)
  expect(host.store.cluster.plans.count(task.id)).toBe(1)
  const input = JSON.parse(run.mock.calls.find(call => JSON.parse(call[1]).purpose === 'task_message')![1])
  expect(input.available_controls).toContain('replan')
  expect(input.planning_failure).toBe(task.planning!.error)
  const changed = await host.request('POST', `task-groups/${task.id}/messages`, { text: '跳过研究步骤，改为核查已有成果' }, headers())
  await vi.waitFor(() => expect(latest(changed.body.id)).toMatchObject({ state: 'replied', control: { action: 'replan' } }))
  await vi.waitFor(() => expect(host.store.cluster.groups.get(task.id)?.stage).toBe('awaiting_plan_approval'))
  expect(host.store.cluster.plans.count(task.id)).toBe(2)
  expect(host.store.cluster.groups.list()).toHaveLength(1)
  expect(host.engine.taskGroup(task.id, 'local-owner').grant).toBeUndefined()
})
it.each([undefined, 'agent'] as const)('allows %s ordinary conversation with no project ever created, retains follow-up and reload, and never queries project history', async mode => {
  host.close()
  const run = vi.fn<Reasoner['run']>(async (_role, input) => result({ title: '独立对话', reply: JSON.parse(input).feedback ? '0 是实测值，仍已记住。' : '已记住：0 是实测值。' }))
  host = clusterHost({ run }, false)
  const history = vi.spyOn(host.orchestrator.history, 'query')
  const created = await host.request('POST', 'task-groups', { goal: '记住 0 是实测值', ...(mode ? { mode } : {}) }, headers())
  expect(created.status).toBe(200)
  const first = await settled(created.body.task.id)
  expect(first.task.project_id).toBeUndefined(); expect(first.task.stage).toBe('replied')
  await host.request('POST', `task-groups/${first.task.id}/plan-requests`, { expected_version: first.task.version, feedback: '继续，复述' }, headers())
  const next = await settled(first.task.id)
  expect(next.task.project_id).toBeUndefined(); expect(next.task.reply).toContain('实测值')
  expectContinuation(first.task.id, run.mock.calls[1]!, '已记住：0 是实测值。')
  expect(run).toHaveBeenCalledTimes(2); expect(history).not.toHaveBeenCalled(); expect(host.store.memory.jobs.list()).toEqual([])
  expect((await host.request('GET', 'projects')).body).toEqual([])
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(reopened.cluster.groups.get(first.task.id)).toEqual(next.task); expect(reopened.memory.entries.list(first.task.id)).toEqual(host.store.memory.entries.list(first.task.id)) } finally { reopened.close() }
})

it('deletes a project idempotently while retaining tasks, memory, original IDs and the archive across reload', async () => {
  const d = host.engine.createTaskGroup({ title: '保留的项目任务', goal: '原记录 3 行缺少单位', project_id: 'fixture-project' }, { actor: 'local-owner', idempotency_key: 'preserve-task' })
  const originals = host.store.memory.entries.list(d.task.id), key = headers('delete-project')
  const deleted = await host.request('DELETE', 'projects/fixture-project', { expected_version: 1 }, key)
  expect(deleted).toMatchObject({ status: 200, body: { deleted: 'fixture-project' } })
  expect(await host.request('DELETE', 'projects/fixture-project', { expected_version: 1 }, key)).toEqual(deleted)
  expect((await host.request('GET', 'projects')).body).toEqual([])
  const all = (await host.request('GET', 'projects?include_deleted=1')).body
  expect(all[0]).toMatchObject({ id: 'fixture-project', version: 2 }); expect(all[0].deleted_at).toBeTruthy()
  expect((await host.request('GET', `task-groups/${d.task.id}`)).body.task).toEqual(d.task)
  expect(host.store.memory.entries.list(d.task.id)).toEqual(originals)
  expect(host.orchestrator.memory.entry(d.task.id, originals[0]!.seq, 'local-owner')).toEqual(originals[0])
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(reopened.cluster.projects.get('fixture-project')?.deleted_at).toBeTruthy(); expect(reopened.memory.entries.list(d.task.id)).toEqual(originals) } finally { reopened.close() }
  const recreated = await host.request('POST', 'projects', { name: '测试项目' }, headers())
  expect(recreated.status).toBe(200); expect(recreated.body.id).not.toBe('fixture-project')
  expect((await host.request('POST', 'task-groups', { goal: '不能加入已删除项目', project_id: 'fixture-project' }, headers())).status).toBe(403)
  const newTask = host.engine.createTaskGroup({ title: '新项目任务', goal: '检查记录', project_id: recreated.body.id }, { actor: 'local-owner', idempotency_key: 'new-task' })
  expect(host.orchestrator.history.query(newTask.task.id, 'local-owner', { action: 'search_history', query: '缺少单位', offset: 0 })).toEqual({ items: [], next_offset: null })
  expect(host.store.memory.jobs.list()).toEqual([])
})

it('restores the original project, chat, task, memory and environment durably without replaying any work', async () => {
  const project = host.store.cluster.projects.get('fixture-project')!
  const chat = await host.request('POST', 'conversations', { text: '只保留原对话', project_id: project.id }, headers())
  const chatId = chat.body.conversation.id
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(chatId, project.owner).messages[0]?.state).toBe('replied'))
  const history = (await host.request('GET', `conversations/${chatId}`)).body.messages
  const { task } = host.engine.createTaskGroup({ title: '旧任务', goal: '必须保留原始单位', project_id: project.id },
    { actor: project.owner, idempotency_key: 'old-task' })
  const entries = host.store.memory.entries.list(task.id)
  expect(entries.length).toBeGreaterThan(0)
  // A temporarily offline working directory must not prevent history recovery.
  const saved = { ...project, working_directory: 'D:\\Offline\\project', version: 6,
    environment: { kind: 'conda' as const, executable: 'D:\\Offline\\conda.exe', prefix: 'D:\\Offline\\env' } }
  host.store.cluster.projects.save(saved)
  expect((await host.request('DELETE', 'projects/fixture-project', { expected_version: 6 }, headers())).status).toBe(200)
  const request = { expected_version: 7 }, key = headers(), restored = await host.request('POST', 'projects/fixture-project/restore', request, key)
  expect(restored).toEqual({ status: 200, body: { ...saved, version: 8 } })
  expect((await host.request('GET', 'projects')).body).toEqual([restored.body])
  expect((await host.request('GET', `conversations/${chatId}`)).body).toMatchObject({ conversation: { id: chatId, project_id: project.id }, messages: history })
  expect(host.store.cluster.groups.list()).toEqual([task])
  expect(host.store.memory.jobs.list()).toEqual([])
  const reopened = new Store(host.store.path)
  try {
    const projects = new TaskProjects(reopened)
    expect(projects.list(project.owner)).toEqual([restored.body])
    expect(projects.restore(project.id, request, { actor: project.owner, idempotency_key: key['idempotency-key'] })).toEqual(restored.body)
    expect(reopened.cluster.groups.get(task.id)).toEqual(task)
    expect(reopened.memory.entries.list(task.id)).toEqual(entries)
  } finally { reopened.close() }
})

it('requires a distinct name when restoring beside a newer namesake and keeps their histories separate', async () => {
  const old = host.engine.createTaskGroup({ title: '旧资料', goal: '仅旧项目的说明', project_id: 'fixture-project' },
    { actor: 'local-owner', idempotency_key: 'old-history' })
  await host.request('DELETE', 'projects/fixture-project', { expected_version: 1 }, headers())
  const other = (await host.request('POST', 'projects', { name: '测试项目' }, headers())).body
  const path = 'projects/fixture-project/restore', request = { expected_version: 2 }
  for (const input of [request, { ...request, name: ' 测试项目 ' }])
    expect(await host.request('POST', path, input, headers())).toMatchObject({ status: 409, body: { code: 'project_exists' } })
  expect((await host.request('GET', 'projects')).body).toEqual([other])
  const restored = await host.request('POST', path, { ...request, name: ' 旧项目 ' }, headers())
  expect(restored).toMatchObject({ status: 200, body: { id: 'fixture-project', name: '旧项目', version: 3 } })
  expect(host.store.cluster.projects.get(other.id)).toEqual(other)
  expect((await host.request('GET', 'task-groups?project_id=fixture-project')).body.items).toContainEqual(expect.objectContaining({ id: old.task.id }))
  expect((await host.request('GET', 'task-groups?project_id=' + other.id)).body.items).toEqual([])
  const next = await host.request('POST', 'task-groups', { project_id: restored.body.id, goal: '继续讨论' }, headers())
  expect((await settled(next.body.task.id)).task).toMatchObject({ stage: 'replied', project_id: 'fixture-project' })
})

it('checks restore authorization, version, strict input and command identity, including legacy archives', async () => {
  const path = 'projects/fixture-project/restore', input = { expected_version: 1 }
  expect(await host.request('POST', path, input, headers())).toMatchObject({ status: 409, body: { code: 'project_not_deleted' } })
  const archived = { ...host.store.cluster.projects.get('fixture-project')!, deleted_at: new Date().toISOString() }
  host.store.cluster.projects.save(archived)
  host.store.cluster.projects.add({ ...archived, id: 'foreign', owner: 'someone-else' })
  expect((await host.request('POST', 'projects/foreign/restore', input, headers())).status).toBe(403)
  expect((await host.request('POST', 'projects/missing/restore', input, headers())).status).toBe(404)
  expect((await host.request('POST', path, input, { ...headers(), origin: 'https://other.example' })).status).toBe(403)
  expect((await host.request('POST', path, input)).status).toBe(400)
  for (const body of [{}, { expected_version: 0 }, { ...input, owner: 'other' }, { ...input, name: ' ' }, { ...input, name: 'a'.repeat(161) }])
    expect((await host.request('POST', path, body, headers())).status).toBe(400)
  expect(await host.request('POST', path, { expected_version: 2 }, headers())).toMatchObject({ status: 409, body: { code: 'version_conflict' } })
  expect(host.store.cluster.projects.get('fixture-project')).toEqual(archived)
  const key = headers(), restored = await host.request('POST', path, input, key)
  expect(restored).toMatchObject({ status: 200, body: { version: 2, id: 'fixture-project' } })
  expect(await host.request('POST', path, { ...input, name: '不同请求' }, key)).toMatchObject({ status: 409, body: { code: 'idempotency_conflict' } })
  expect(await host.request('DELETE', 'projects/fixture-project', { expected_version: 2 }, key)).toMatchObject({ status: 409, body: { code: 'idempotency_conflict' } })
  expect((await host.request('DELETE', 'projects/fixture-project', { expected_version: 2 }, headers())).status).toBe(200)
  expect(await host.request('POST', path, input, key)).toEqual(restored)
  expect((await host.request('GET', 'projects')).body).toEqual([])
  expect((await host.request('DELETE', 'projects/fixture-project/permanent', { expected_version: 3, confirm_name: archived.name }, headers())).status).toBe(200)
  expect((await host.request('POST', path, input, key)).status).toBe(404)
})

it('checks project delete ownership, versions, command keys and the same-origin boundary', async () => {
  expect((await host.request('DELETE', 'projects/fixture-project', { expected_version: 1 })).status).toBe(400)
  expect((await host.request('DELETE', 'projects/fixture-project', { expected_version: 2 }, headers())).status).toBe(409)
  expect((await host.request('DELETE', 'projects/fixture-project', { expected_version: 1, wipe_tasks: true }, headers())).status).toBe(400)
  expect((await host.request('DELETE', 'projects/missing', { expected_version: 1 }, headers())).status).toBe(404)
  expect((await host.request('DELETE', 'projects/fixture-project', { expected_version: 1 }, { ...headers(), origin: 'https://other.example' })).status).toBe(403)
  host.store.cluster.projects.add({ id: 'another-owner', name: 'other', owner: 'other', created_at: new Date().toISOString() })
  expect((await host.request('DELETE', 'projects/another-owner', { expected_version: 1 }, headers())).status).toBe(403)
  expect((await host.request('GET', 'projects?include_deleted=1')).body).toHaveLength(1)
})

it('keeps an in-flight task and its reply when its project is deleted', async () => {
  host.close(); let finish!: (value: ReturnType<typeof result>) => void
  host = clusterHost({ run: () => new Promise(resolve => { finish = resolve }) })
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '继续当前对话' }, headers())
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  expect((await host.request('DELETE', 'projects/fixture-project', { expected_version: 1 }, headers())).status).toBe(200)
  finish(result({ title: '保留对话', reply: '回复保留' }))
  const d = await settled(created.body.task.id)
  expect(d.task).toMatchObject({ project_id: 'fixture-project', stage: 'replied', reply: '回复保留' })
})
it('self-checks without creating a formal plan even if the composer was in plan mode', async () => {
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '自检', mode: 'plan' }, headers())
  const detail = await settled(created.body.task.id)
  expect(detail.task.stage).toBe('self_checked'); expect(detail.task.planning?.checks).toHaveLength(5)
  expect(detail.plan).toBeUndefined(); expect(detail.approvals).toEqual([])
})
it('discards a cancelled ordinary reply that arrives after the provider ignores abort', async () => {
  host.close()
  let finish!: (value: ReturnType<typeof result>) => void
  host = clusterHost({ run: () => new Promise(resolve => { finish = resolve }) })
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '迟到结果' }, headers())
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const task = host.store.cluster.groups.get(created.body.task.id)!
  await host.request('POST', `task-groups/${task.id}/stop`, { expected_version: task.version }, headers())
  finish(result({ title: '过期', reply: '不应保存' })); await new Promise(resolve => setTimeout(resolve, 0))
  expect(host.store.cluster.groups.get(task.id)?.stage).toBe('cancelled')
  expect(host.store.memory.entries.list(task.id).some(entry => entry.kind === 'agent.reply')).toBe(false)
})
it('persists LAN and network settings across reopen, checks versions and validates the port and proxy', async () => {
  const settings = (await host.request('GET', 'harness-settings')).body
  const input = { expected_version: settings.version, lan_port: 45123, proxy: { mode: 'manual', url: 'http://127.0.0.1:7890', no_proxy: 'localhost,127.0.0.1' } }
  const saved = await host.request('PUT', 'harness-settings', input, headers('save-network'))
  expect(saved).toMatchObject({ status: 200, body: { version: 1, lan_port: 45123, proxy: input.proxy } })
  expect(await host.request('PUT', 'harness-settings', input, headers('save-network'))).toEqual(saved)
  expect((await host.request('PUT', 'harness-settings', input, headers())).status).toBe(409)
  for (const lan_port of [0, 80, 65536, 4179.5, '45123']) expect((await host.request('PUT', 'harness-settings', { ...input, expected_version: 1, lan_port }, headers())).status).toBe(400)
  for (const url of ['socks5://localhost:7890', 'http://user:pass@localhost:7890', 'https://localhost/path'])
    expect((await host.request('PUT', 'harness-settings', { ...input, expected_version: 1, proxy: { ...input.proxy, url } }, headers())).status).toBe(400)
  const path = String(host.store.db.prepare('PRAGMA database_list').get()!.file), reopened = new Store(path)
  try { expect(new ClusterSettings(reopened).harness()).toEqual(saved.body) } finally { reopened.close() }
})
it('scopes proxy environment to owned child processes and clears conflicting inherited aliases on direct mode', () => {
  const base = { HTTP_PROXY: 'old', https_proxy: 'other', ALL_PROXY: 'socks5://old', NO_PROXY: 'old-host', unrelated: 'keep' }
  const manual = runtimeEnvironment({ mode: 'manual', url: 'http://127.0.0.1:7890', no_proxy: 'localhost' }, base)
  expect(manual.HTTP_PROXY).toBe(manual.https_proxy); expect(manual.no_proxy).toBe('localhost'); expect(manual.unrelated).toBe('keep')
  const direct = runtimeEnvironment({ mode: 'direct', url: '', no_proxy: '' }, base)
  expect(direct.HTTP_PROXY).toBeUndefined(); expect(direct.ALL_PROXY).toBeUndefined(); expect(direct.NO_PROXY).toBe('*')
  expect(base.HTTP_PROXY).toBe('old'); expect(runtimeEnvironment({ mode: 'environment', url: '', no_proxy: '' }, base)).toEqual(base)
})
it('routes a real API check through the saved HTTP CONNECT proxy and invalidates its receipt after proxy edits', async () => {
  let target = ''
  const proxy = createServer()
  proxy.on('connect', (request, socket) => {
    target = request.url ?? ''; socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.once('data', () => { const body = JSON.stringify({ id: 'proxy-check', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ role: 'researcher', reply: 'ready' }) } }] }); socket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`) })
  })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  try {
    const port = (proxy.address() as { port: number }).port
    await host.request('PUT', 'harness-settings', { expected_version: 0, lan_port: 4179, proxy: { mode: 'manual', url: `http://127.0.0.1:${port}`, no_proxy: '' } }, headers())
    await host.request('PUT', 'runtime-profiles/provider_api', { expected_version: 0, path: 'http://cluster-model.invalid/v1', model: 'via-proxy', api_key_env: '' }, headers())
    const checked = await host.request('POST', 'runtime-profiles/provider_api/check', { expected_version: 1 }, headers())
    expect(checked.body.last_check.status).toBe('reachable'); expect(target).toBe('cluster-model.invalid:80')
    await host.request('PUT', 'harness-settings', { expected_version: 1, lan_port: 4179, proxy: { mode: 'direct', url: '', no_proxy: '' } }, headers())
    expect((await host.request('GET', 'runtime-profiles')).body.find((item: { id: string }) => item.id === 'provider_api').configuration.last_check).toBeUndefined()
  } finally { await new Promise<void>(resolve => proxy.close(() => resolve())) }
})
it('shows the actual environment entry without filling or overwriting the saved path', async () => {
  vi.stubEnv('CLUSTER_CODEX_BINARY', process.execPath)
  expect(runtimeEntry('codex_app_server')).toEqual({ path: process.execPath, source: 'environment', available: true })
  const profile = (await host.request('GET', 'runtime-profiles')).body.find((item: { id: string }) => item.id === 'codex_app_server')
  expect(profile.entry.path).toBe(process.execPath)
  // Runtime defaults can themselves come from the environment; profiles must never write to KV merely by reading.
  expect(host.store.get('cluster-configuration')).toBeUndefined()
})
it('isolates activity by task and validates independent event/original cursors', async () => {
  const first = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '第一任务独有' }, headers())
  await settled(first.body.task.id)
  const second = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '第二任务独有' }, headers())
  await settled(second.body.task.id)
  const activity = await host.request('GET', `task-groups/${first.body.task.id}/activity`)
  expect(JSON.stringify(activity.body)).toContain('第一任务独有'); expect(JSON.stringify(activity.body)).not.toContain('第二任务独有')
  const next = await host.request('GET', `task-groups/${first.body.task.id}/activity?after_entry=${activity.body.next_entry}&after_event=${activity.body.next_event}`)
  expect(next.body.entries).toEqual([]); expect(next.body.events).toEqual([])
  expect((await host.request('GET', `task-groups/${first.body.task.id}/activity?after_event=-1`)).status).toBe(400)
  expect((await host.request('GET', 'task-groups/missing/activity')).status).toBe(404)
})
