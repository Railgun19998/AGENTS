// @vitest-environment jsdom
/** Real loopback request handler, coordinator and isolated SQLite. No live model or production project. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LOCAL_OWNER } from '../src/app/cluster-http.ts'
import { projectFileScope } from '../src/cluster/file-handoff.ts'
import { resourceClaims, resourcesFor, type ResourceRequest } from '../src/cluster/resource-coordinator.ts'
import { resourceScope, type ResourceRow } from '../src/cluster/resource-model.ts'
import { ProjectWorkbench } from '../src/client/project-workbench.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import { PlanReview } from '../src/client/task-approvals.tsx'
import { ResourceWait, WorkspaceNotice } from '../src/client/resource-wait.tsx'
import { WorkerSession } from '../src/client/worker-session.tsx'
import { AcceptanceSummary } from '../src/client/task-delivery.tsx'
import { currentBlockers } from '../src/cluster/preflight-resume.ts'
import { MASTER_PLAN_INSTRUCTIONS } from '../src/cluster/master-prompts.ts'
import type { ExitStatus, IntegrationStatus, TaskGroupDetail } from '../src/cluster/model.ts'
import type { T } from '../src/client/text.ts'
import { exitHoldKey } from '../src/executor/exit-holds.ts'
import { clusterHost } from './fixtures/cluster.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement, directory: string
let posts: string[], failQuery = false
const projectId = 'fixture-project', owner = LOCAL_OWNER
const identity = () => ({ actor: owner, idempotency_key: crypto.randomUUID() })
const t = ((key: string) => key) as T
const request = (key: string, extras: Partial<ResourceRequest> = {}): ResourceRequest => ({
  owner, projectId, key, root: directory, agent: key, mode: 'host', claims: resourceClaims(directory, ['src/test.txt']),
  reason: '按文件目标占用', resources: [], authorization: 'private-grant', ...extras,
})
const rows = async () => (await host.request('GET', 'resource-occupancy')).body as ResourceRow[]
const post = (path: string, body = {}) => host.request('POST', 'resource-occupancy/' + path, body,
  { 'idempotency-key': crypto.randomUUID(), 'x-owner': 'other' })
const render = () => act(async () => root.render(<PanelProvider loadState={false} t={t}><ProjectWorkbench /></PanelProvider>))
const button = (name: string) => [...document.querySelectorAll('button')].find(e => e.getAttribute('aria-label') === name || e.textContent?.trim() === name)
const click = async (name: string) => { expect(button(name)).toBeTruthy(); await act(async () => button(name)!.click()) }
beforeEach(() => {
  host = clusterHost()
  directory = projectFileScope(dirname(host.store.path), '.')
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get(projectId)!, working_directory: directory })
  mkdirSync(join(directory, 'src'))
  writeFileSync(join(directory, 'src/test.txt'), 'initial')
  posts = []
  failQuery = false
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    if (init.method === 'POST') posts.push(path)
    if (failQuery && path.includes('/resource-occupancy')) return new Response('{"error":"unavailable"}', { status: 403 })
    const response = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(response.body), { status: response.status })
  })
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  host.close()
})

it('15: redacts competing projects, rejects forged owners and only withdraws this generation of a personal wait', async () => {
  const c = resourcesFor(host.store), cancel = vi.fn(), otherCancel = vi.fn()
  host.store.cluster.projects.add({ id: 'private-project', owner: 'other', name: 'private-prompt', created_at: '', working_directory: directory })
  const foreign = { owner: 'other', projectId: 'private-project', conversationId: 'private-chat' }
  const held = c.acquire(request('private-agent', { ...foreign, reason: 'private-reason' }))
  expect(c.ready(request('me'), () => true, cancel)).toBe(false)
  expect(c.ready(request('other-wait', foreign), () => true, otherCancel)).toBe(false)
  const before = host.store.db.prepare('SELECT total_changes() AS n').get()
  const personal = await rows(), other = c.view('other')
  expect(personal).toMatchObject([{ state: 'waiting', reason: '其他任务占用', blockers: [], can_cancel: true }])
  for (const value of [held.id, held.host, directory, 'private-', 'other-wait']) expect(JSON.stringify(personal)).not.toContain(value)
  expect(other.map(row => row.agent)).toEqual(['private-agent', 'other-wait'])
  expect(other[1]?.blockers).toEqual([held.id])
  expect((await host.request('GET', 'resource-occupancy?project_id=private-project')).status).toBe(403)
  expect((await host.request('GET', 'resource-occupancy?owner=other')).status).toBe(400)
  expect((await post(other[1]!.id + '/cancel')).status).toBe(404)
  expect((await post(held.id + '/review')).status).toBe(404)
  expect((await post(personal[0]!.id + '/cancel', { owner: 'other' })).status).toBe(400)
  expect(host.store.db.prepare('SELECT total_changes() AS n').get()).toEqual(before)
  expect((await post(personal[0]!.id + '/cancel')).status).toBe(200)
  expect(c.ready(request('me'), () => true, cancel)).toBe(false)
  expect((await post(personal[0]!.id + '/cancel')).status).toBe(404)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(otherCancel).not.toHaveBeenCalled()
  expect(c.assert(held).id).toBe(held.id)
})

it('15: keeps the blocker graph scoped and cancels once in the original chat without a resource management page', async () => {
  const c = resourcesFor(host.store), cancelled = vi.spyOn(host.orchestrator.conversations, 'withdraw')
  const { task } = host.engine.createTaskGroup({ title: '实际关联工单', goal: '限定验收', project_id: projectId }, identity())
  const { conversation } = host.orchestrator.conversations.create({ title: '实际关联聊天', project_id: projectId }, identity())
  host.store.cluster.projects.add({ id: 'second', name: '第二项目', owner, created_at: '' })
  c.acquire(request('writer', { taskId: task.id, resources: ['device:tablet'], claims: resourceClaims(directory, ['src'], ['ref.txt']) }))
  c.acquire(request('isolated', { projectId: 'second', claims: resourceClaims(directory, ['other']) }))
  const sent = host.orchestrator.conversations.send(conversation.id, { text: '限定验收' }, identity())
  await vi.waitFor(() => expect(c.view(owner).filter(row => row.state === 'waiting')).toHaveLength(1))
  const all = await rows()
  expect(all).toHaveLength(3)
  const scoped = (await host.request('GET', 'resource-occupancy?project_id=' + projectId)).body as ResourceRow[]
  expect(scoped).toHaveLength(2)
  expect(scoped[0]).toMatchObject({ task_id: task.id, agent: 'writer', resources: [
    { kind: 'directory', mode: 'write', name: 'src' }, { mode: 'stable', name: 'ref.txt' },
    { kind: 'exclusive', name: 'device:tablet' },
  ] })
  expect(scoped[1]).toMatchObject({ agent: 'orchestrator', conversation_id: conversation.id, blockers: [scoped[0]!.id],
    can_cancel: true, next_check: expect.any(String) })
  expect(JSON.stringify(scoped)).not.toContain('isolated')
  await render()
  expect([...container.querySelectorAll('.fc-utility-item')].map(node => node.textContent)).toEqual(['Agents', '已删除项目', '设置'])
  expect(button('资源占用')).toBeUndefined()
  expect(container.querySelector('.fc-resource-panel')).toBeNull()
  await click('测试项目 · 任务中心')
  await act(async () => container.querySelector<HTMLButtonElement>('.fc-task-open')!.click())
  expect(container.querySelector('.fc-detail-heading')!.textContent).toContain('实际关联工单')
  await click('测试项目 · 运行时')
  expect(container.querySelectorAll('.fc-conversation-heading')).toHaveLength(1)
  expect(container.querySelector('.fc-conversation-heading')!.textContent).toContain('实际关联聊天')
  const text = container.querySelector('.fc-resource-wait')!.textContent
  for (const label of ['orchestrator', '等待中', '已等待', '整个项目目录']) expect(text).toContain(label)
  expect(text).not.toContain('isolated')
  expect(text).not.toContain('清空')
  await click('取消我的等待')
  expect(cancelled).toHaveBeenCalledTimes(1)
  expect(cancelled).toHaveBeenCalledWith(conversation.id, sent.sent_message_id, owner)
  expect(host.orchestrator.conversations.page(conversation.id, owner).messages[0]?.state).toBe('withdrawn')
  expect(posts).toHaveLength(1)
  expect(posts[0]).toMatch(/\/cancel$/)
  expect(container.querySelector('.fc-resource-wait')).toBeNull()
  expect((await rows()).filter(row => row.project_id === projectId)).toHaveLength(1)
  expect(c.view(owner, projectId).map(row => row.state)).toEqual(['active'])
  expect(host.store.cluster.groups.get(task.id)).toEqual(task)
})

it('15: keeps uncertain tools protected after review and hides stale actions if access changes', async () => {
  const c = resourcesFor(host.store), held = c.acquire(request('worker', { taskId: 'review-task' }))
  c.tool(held, 'private-tool', true)
  expect(c.finish(held)).toBe(false)
  expect((await post(held.id + '/cancel')).status).toBe(404)
  expect(() => c.review(held.id, 'other')).toThrow()
  vi.useFakeTimers()
  await act(async () => root.render(<PanelProvider loadState={false} t={t}><ResourceWait id="review-task" /></PanelProvider>))
  await click('重新核查')
  expect(container.textContent).toContain('存在未结工具调用')
  expect(container.textContent).not.toContain('private-tool')
  expect(c.view(owner)[0]?.state).toBe('review')
  expect(posts).toEqual(['/orchestrator/api/resource-occupancy/' + held.id + '/review'])
  failQuery = true
  await act(async () => vi.advanceTimersByTimeAsync(1500))
  expect(container.textContent).toContain('资源状态暂时无法核实')
  expect(button('重新核查')).toBeUndefined()
  expect(container.querySelector('.fc-resource-wait')).toBeNull()
  expect(posts).toHaveLength(1)
  expect(c.view(owner)[0]?.state).toBe('review')
})

it('15: task and chat inline displays are scoped, and a stale cancel cannot interrupt an active writer', async () => {
  const c = resourcesFor(host.store), cancel = vi.fn()
  const held = c.acquire(request('writer'))
  const other = request('waiting-chat', { conversationId: 'chat' })
  c.ready(other, () => true, cancel)
  c.ready(request('waiting-task', { taskId: 'task' }), () => true, cancel)
  const show = (scope: string) => act(async () => root.render(<PanelProvider loadState={false} t={t}><ResourceWait key={scope} id={scope} /></PanelProvider>))
  await show('task')
  expect(container.textContent).toContain('waiting-task')
  expect(container.textContent).not.toContain('waiting-chat')
  await show('chat')
  expect(container.textContent).toContain('waiting-chat')
  expect(container.textContent).not.toContain('waiting-task')
  c.finish(held)
  const nowActive = c.acquire(other)
  await click('取消我的等待')
  expect(cancel).not.toHaveBeenCalled()
  expect(c.assert(nowActive).id).toBe(nowActive.id)
  expect(container.querySelector('.fc-resource-wait')).toBeNull()
})

it('15: preserves legacy holds, redacts untrusted names, and never leaks assignment credentials', async () => {
  const { store, engine } = host
  const { task } = engine.createTaskGroup({ title: '旧任务', goal: '审查占用', project_id: projectId }, identity())
  const c = resourcesFor(store), id = 'private-attempt'
  const native = { state: 'interrupted', exit_unknown: true, runtime: 'claude_cli', execution: { envelope_id: 'envelope' } }
  store.db.prepare('INSERT INTO cluster_envelope(id,value) VALUES (?,?)').run('envelope', JSON.stringify({
    id: 'envelope', working_directory: directory, task_group_id: task.id }))
  store.db.prepare('INSERT INTO ticket(id,value) VALUES (?,?)').run('ticket', JSON.stringify({ id: 'ticket', decisionId: 'original',
    cluster: { taskGroupId: task.id, stepId: 'one', role: 'executor' }, assignments: [{ id, native, createdAt: new Date().toISOString() }] }))
  const hold = { ticket: 'ticket', paths: [projectFileScope(directory, 'src/test.txt'), join(directory, '..', 'private-outside')],
    resources: ['device:tablet', 'private-credential'], prior_owner: 'private-fingerprint' }
  store.set(exitHoldKey + id, hold)
  expect(c.ready(request('next'), () => true, () => {})).toBe(false)
  const changes = () => store.db.prepare('SELECT total_changes() AS n').get()
  const before = changes(), list = await rows()
  expect(list).toMatchObject([{ state: 'review', can_review: true, task_id: task.id }, { state: 'waiting', blockers: [list[0]!.id] }])
  expect(list[0]!.resources.map(entry => entry.name)).toEqual(['src/test.txt', '原路径待核实', 'device:tablet', '原资源名待核实'])
  expect(JSON.stringify(list[0])).not.toContain('private-')
  expect(JSON.stringify(list[0])).not.toContain(directory)
  expect(c.view('other')).toEqual([])
  expect(() => c.review(list[0]!.id, 'other')).toThrow()
  expect((await post(list[0]!.id + '/review')).status).toBe(200)
  expect(changes()).toEqual(before)
  expect(store.get(exitHoldKey + id)).toEqual(hold)
  expect(store.cluster.groups.get(task.id)).toEqual(task)
})

it('07: explains the difference between the submitted write scope and actual runtime reservations', async () => {
  const step = { id: 'write', role: 'executor', title: '写文件', acceptance: '核查结果', depends_on: [], output_files: ['src/test.txt'] }
  expect(resourceScope(step, 'local_api_mock', false).actual).toEqual(['src/test.txt'])
  expect(resourceScope(step, 'dsh', true).actual).toEqual([])
  expect(resourceScope(step, 'codex_app_server', false).reason).toContain('仅支持已存在的可写目录')
  expect(resourceScope(step, 'claude_cli', false).reason).toContain('禁网文件工具')
  const shared = { task_group_id: 'task', created_at: '' }
  await act(async () => root.render(<PlanReview detail={{
    plan: { ...shared, id: 'p', hash: 'hash', revision: 1, steps: [step] },
    envelope: { ...shared, id: 'e', hash: 'eh', plan_hash: 'hash', runtime: 'antigravity_cli',
      working_directory: directory, tools: ['native'], max_workers: 1, external_data: '无' },
  }} />))
  expect(container.textContent).toContain('计划写入范围 · src/test.txt')
  expect(container.textContent).toContain('实际占用范围 · 整个项目目录')
  expect(container.textContent).toContain('阻止启动')
})

it('W36: shows current exit facts beside the untouched receipt, preserving other attempts and controls', async () => {
  const detail = host.engine.createTaskGroup({ title: '退出核对', goal: '保留其他阻塞', project_id: projectId }, identity())
  const show = async (exit_status: ExitStatus) => {
    const block = { kind: 'worker' as const, step_id: 'audit', ticket_id: 'work', assignment_id: 'latest',
      reason: '原生执行中断', affected_steps: [], paths: [], resume_when: '核查原会话' }
    const d: TaskGroupDetail = { ...detail,
      task: { ...detail.task, stage: 'waiting_input', blocked_items: [block, { ...block, assignment_id: 'prior', reason: '待核对先前的报告' }] },
      worker_sessions: [{ ticket_id: 'work', assignment_id: 'latest', state: 'unknown', resident: false, reworks: 0,
        answers: 0, last_activity: detail.task.updated_at }],
      work_items: [{ id: 'work', step_id: 'audit', role: 'executor', title: '检查', runtime: 'codex_app_server',
        attempts: 2, resumption: 'unconfirmed', exit_status: { ...exit_status, assignment_id: 'latest' } }],
    }
    expect(currentBlockers(d)?.map(b => b.refreshed)).toEqual([true, false])
    await act(async () => root.render(<PanelProvider loadState={false} t={t}>
      <WorkspaceNotice detail={d} reload={async () => {}} stale={false} />
      <WorkerSession ticket="work" detail={d} />
      <AcceptanceSummary detail={d} />
    </PanelProvider>))
    for (const text of ['历史回执', '原始阻塞记录 · 原生执行中断', '待核对先前的报告', exit_status.reason])
      expect(container.textContent).toContain(text)
    expect(button('核对并接续此项')).toBeUndefined()
    expect(posts).toHaveLength(0)
  }
  await show({ code: 'native_exit_unknown', protected: true, can_resume: false, revision: false, reason: '尚未确认退出' })
  expect(container.textContent).not.toContain('session=new')
  await show({ code: 'exit_review_required', protected: false, can_resume: false, revision: true,
    reason: '已解除，请在修订中指明 session=new', pending: 0, unknown: 1 })
  expect(container.textContent).toContain('未结 0 · 结果未知 1')
  expect(container.textContent).not.toContain('尚未确认退出')
})

it('W46: scopes blocker names to the same authorized project and removes IDs from other views', async () => {
  const c = resourcesFor(host.store)
  const { task } = host.engine.createTaskGroup({ title: '内部名称不跨任务传递', goal: '核对等待', project_id: projectId }, identity())
  const active = c.acquire(request('worker', { taskId: task.id }))
  c.ready(request('chat', { conversationId: 'talk' }), () => true, vi.fn())
  const view = await host.request('GET', 'resource-occupancy?scope_id=talk')
  expect(view.body).toMatchObject([{ blockers: [], blocker_labels: ['任务 ' + task.id.slice(0, 8) + ' · worker'] }])
  for (const value of [task.title, active.id, directory]) expect(JSON.stringify(view.body)).not.toContain(value)
  expect(c.view('not-owner')).toEqual([])
  expect(c.assert(active).id).toBe(active.id)
})

it('F02 keeps an open choice for the unchanged file when a different conflict goes stale', async () => {
  const detail = host.engine.createTaskGroup({ title: '核对冲突', goal: '分别处理', project_id: projectId }, identity())
  const show = (stale: boolean) => act(async () => root.render(
    <PanelProvider loadState={false} t={t}><WorkspaceNotice detail={{ ...detail, integration: {
      stale, state: 'conflict', basis: (stale ? 'd' : 'c').repeat(64), can_decide: true, count: 2,
      conflicts: [{ path: 'a.txt', reason: '文件冲突', basis: stale ? undefined : 'a'.repeat(64) },
        { path: 'b.txt', reason: '文件冲突', basis: 'b'.repeat(64) }] } }} reload={async () => {}} stale={false} /></PanelProvider>))
  await show(false)
  await click('单独核对 b.txt')
  await show(true)
  expect(button('单独核对 a.txt')).toBeUndefined()
  const box = document.querySelector<HTMLTextAreaElement>('[role=dialog] textarea')!
  expect(box.disabled).toBe(false)
  expect(document.querySelector('[role=dialog]')!.textContent).not.toContain('a.txt')
  expect(document.querySelector('[role=dialog]')!.textContent).toContain('b.txt')
})

it('W46: an open decision cannot follow a new candidate or a lost permission, and double submit has one command', async () => {
  const detail = host.engine.createTaskGroup({ title: '冲突处理', goal: '保留两种需求', project_id: projectId }, identity())
  const candidate: IntegrationStatus = { state: 'conflict', basis: 'a'.repeat(64), conflicts: [
    { path: 'src/server.ts', reason: '同一位置有不同修改' }], count: 1, can_decide: true }
  const show = (integration: IntegrationStatus, stale = false) => act(async () => root.render(
    <PanelProvider loadState={false} t={t}><WorkspaceNotice detail={{ ...detail, integration }} reload={async () => {}} stale={stale} /></PanelProvider>))
  await show({ ...candidate, can_decide: false })
  expect(button('核对冲突')).toBeUndefined()
  await show(candidate)
  await click('核对冲突')
  const edit = async () => act(async () => {
    const box = document.querySelector<HTMLTextAreaElement>('[role=dialog] textarea')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, '分别处理上传和查询')
    box.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await edit()
  expect(button('交给总控修订')!.disabled).toBe(false)
  await show(candidate, true)
  expect(button('交给总控修订')!.disabled).toBe(true)
  const changed = { ...candidate, basis: 'b'.repeat(64) }
  await show(changed)
  expect(button('交给总控修订')!.disabled).toBe(true)
  expect(document.querySelector('[role=dialog]')!.textContent).toContain('授权已变化')
  expect(posts).toHaveLength(0)
  await click('返回')
  await click('核对冲突')
  await edit()
  const handler = vi.spyOn(host.engine, 'requestTaskPlan')
  await act(async () => { button('交给总控修订')!.click(); button('交给总控修订')!.click() })
  expect(posts).toHaveLength(1)
  expect(handler).toHaveBeenCalledExactlyOnceWith(detail.task.id,
    { expected_version: detail.task.version, workspace_choice: changed.basis, feedback: '分别处理上传和查询' },
    expect.objectContaining({ actor: owner }))
  // This fixture has no integration host. A forged candidate is rejected by the real HTTP command.
  expect(host.engine.taskGroup(detail.task.id, owner).task).toEqual(detail.task)
})

it('W46: preview marks a legacy isolated authorization as retired', async () => {
  expect(MASTER_PLAN_INSTRUCTIONS.split('execution.workspace_mode="isolated"')).toHaveLength(2)
  for (const text of ['预计重叠位置', '集成顺序', '独立验收须覆盖全部修改', '不得扩大已有权限', 'write_paths=[]', '由总控按任务要求决定是否安排独立验收'])
    expect(MASTER_PLAN_INSTRUCTIONS).toContain(text)
  const shared = { task_group_id: 'job', created_at: '' }
  const step = { id: 'write', role: 'executor' as const, title: '开发', acceptance: '复核', depends_on: [], write_paths: ['src/new.ts'] }
  await act(async () => root.render(<PlanReview detail={{
    plan: { ...shared, id: 'p', hash: 'version', revision: 1, steps: [step,
      { ...step, id: 'verify', title: '独立验收', role: 'verifier', depends_on: ['write'], write_paths: [] }] },
    envelope: { ...shared, id: 'e', hash: 'approved', plan_hash: 'version', runtime: 'codex_app_server',
      working_directory: directory, tools: ['native'], max_workers: 2, external_data: '无', workspace_mode: 'isolated' },
  }} />))
  expect(container.textContent).toContain('计划写入范围 · src/new.ts')
  expect(container.textContent).toContain('历史授权已失效，无法继续执行')
  expect(container.textContent).not.toContain('整个独立工作副本')
  expect(container.textContent).not.toContain('直接按批准范围编辑')
  expect(container.textContent).not.toContain('单文件、未建目录')
})

it('shows the Git Worktree grant separately from publication scope and keeps the policy digest private', async () => {
  const shared = { task_group_id: 'job', created_at: '' }
  const step = { id: 'write', role: 'executor' as const, title: '开发', acceptance: '复核', depends_on: [], write_paths: ['src/new.ts'] }
  await act(async () => root.render(<PlanReview detail={{
    plan: { ...shared, id: 'p', hash: 'version', revision: 1, steps: [step,
      { ...step, id: 'verify', title: '独立验收', role: 'verifier', depends_on: ['write'], write_paths: [] }] },
    envelope: { ...shared, id: 'e', hash: 'approved', plan_hash: 'version', runtime: 'codex_app_server',
      working_directory: directory, tools: ['native'], max_workers: 2, external_data: '无', workspace_mode: 'isolated',
      workspace_access: 'worktree', workspace_policy: 'private-git-policy', workspace_git_native: true },
  }} />))
  expect(container.textContent).toContain('Git Worktree')
  expect(container.textContent).toContain('整个独立工作树')
  expect(container.textContent).toContain('原件写回范围 · src/new.ts')
  expect(container.textContent).toContain('原件写回范围 · 无项目写入')
  expect(container.textContent).not.toContain('整个独立工作副本')
  expect(container.textContent).not.toContain('private-git-policy')
})
