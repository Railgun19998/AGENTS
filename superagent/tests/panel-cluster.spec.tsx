// @vitest-environment jsdom
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { documentsDirectory } from '../src/cluster/paths.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { collaborationDispatchers } from '../src/cluster/collaboration-settings.ts'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ClusterPage, RuntimeProfilesPage, TaskDetail } from '../src/client/cluster.tsx'
import { PlanReview } from '../src/client/task-approvals.tsx'
import type { ExecutionEnvelope, PlanRevision } from '../src/cluster/model.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { LOCAL_OWNER } from '../src/app/cluster-http.ts'
import { WorkspacePage } from '../src/client/workspace.tsx'
import { AgentModelPicker } from '../src/client/agent-model-picker.tsx'
import { AgentsPage } from '../src/client/agents.tsx'
import { HarnessSettingsPage } from '../src/client/harness-settings.tsx'
import { ProjectWorkbench } from '../src/client/project-workbench.tsx'
import { runtimeModels } from '../src/cluster/runtime-models.ts'
import { AgentRuntimeModel } from '../src/client/cluster-profiles.tsx'
import { providerModels } from '../src/executor/adapters/provider-reasoner.ts'
vi.mock('../src/cluster/runtime-models.ts', () => ({ runtimeModels: vi.fn() }))
vi.mock('../src/cluster/runtime-usage.ts', () => ({ runtimeUsage: vi.fn().mockRejectedValue(new Error('isolated usage fixture')) }))
vi.mock('../src/cluster/runtime-account.ts', () => ({ runtimeAccount: vi.fn().mockResolvedValue({ status: 'available', email: 'fixture@example.com', plan: 'plus', detail: 'fixture account', checked_at: '' }) }))
vi.mock('../src/executor/adapters/provider-reasoner.ts', async importOriginal => ({ ...await importOriginal<typeof import('../src/executor/adapters/provider-reasoner.ts')>(), providerModels: vi.fn() }))

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement
const t = ((key: string) => key) as T
const contents = () => document.body.textContent ?? ''
const button = (name: string) => [...(document.querySelector('[role="dialog"]') ?? document).querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === name)!
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function fillFolderInput(label: string, value: string) {
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function chooseProjectFolder(path = process.cwd()) {
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-project-add')!.click()); await flush()
  await fillFolderInput('文件夹路径', path)
  await click('前往'); await click('选择此文件夹')
}
async function click(name: string) { expect(button(name)).toBeTruthy(); await act(async () => { button(name).click() }); await flush() }
async function type(name: string, value: string) {
  if (name === '模型') {
    const select = document.querySelector<HTMLSelectElement>('[aria-label="Agent 模型"]')!
    await act(async () => select.dispatchEvent(new Event('pointerdown', { bubbles: true }))); await flush()
    await vi.waitFor(() => expect([...select.options].some(option => option.value === value)).toBe(true))
    await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })) }); await flush(); return
  }
  const label = [...document.querySelectorAll('label')].find(label => [...label.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent).join('').trim() === name)!
  const field = label.querySelector<HTMLInputElement | HTMLTextAreaElement>('input,textarea')!
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  await act(async () => { Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(field, value); field.dispatchEvent(new Event('input', { bubbles: true })) })
}
async function render(id?: string) {
  await act(async () => { root.render(<PanelProvider t={t} loadState={false}><ClusterPage initialId={id} /></PanelProvider>) })
  await flush()
}

it('omits group-chat messages from Task Center and keeps the conversation in Agent chat', async () => {
  const response = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '任务中心展示检查', mode: 'plan' }, { 'idempotency-key': 'task-center-no-chat' })
  const id = response.body.task.id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('awaiting_plan_approval'))
  await render(id)
  expect(contents()).toContain('任务目标'); expect(contents()).toContain('任务记忆')
  expect(contents()).not.toContain('协作群聊')
  expect(document.querySelector('.fc-task-conversation')).toBeNull()
  const plan = document.querySelector<HTMLDetailsElement>('.fc-task-plan')!
  expect(plan.open).toBe(false)
  await act(async () => plan.querySelector('summary')!.click())
  expect(plan.open).toBe(true)
  expect(plan.textContent).toContain('检查接口')
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><TaskDetail id={id} back={() => {}} chatApprovals /></PanelProvider>))
  await flush()
  expect(contents()).toContain('协作群聊')
})
beforeEach(() => {
  vi.mocked(runtimeModels).mockReset().mockResolvedValue({ models: [{ id: 'cli-default', label: 'CLI Default', reasoning_efforts: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }], default_reasoning_effort: 'low' },
    { id: 'cli-other', label: 'CLI Other', reasoning_efforts: [{ id: 'ultra', label: 'Extended' }], default_reasoning_effort: 'ultra' }], default_model: 'cli-default' })
  vi.mocked(providerModels).mockReset().mockResolvedValue({ models: ['user-model-from-catalog', 'my-selected-model', 'changed-model'].map(id => ({ id, label: id })), default_model: '' })
  host = clusterHost()
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const headers = Object.fromEntries(new Headers(init.headers).entries())
    const result = await host.request(init.method ?? 'GET', input, init.body, headers)
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { 'content-type': 'application/json' } })
  })
})
afterEach(() => { act(() => root.unmount()); container.remove(); host.close(); vi.unstubAllGlobals() })

it.each(['native_exit_unknown', 'native_binding_changed', 'revoked'])('offers a first launch recheck only for an authorized exit hold (%s)', async reason => {
  const owner = () => ({ actor: LOCAL_OWNER, idempotency_key: crypto.randomUUID() })
  const { task: { id } } = host.engine.createTaskGroup({ title: '旧任务占用', goal: '核对派工入口' }, owner())
  let d = host.engine.saveTaskPlan(id, { expected_version: 1, steps: [
    { id: 'one', role: 'executor', title: '核对文件', acceptance: '保存证据', depends_on: [] },
  ] }, owner())
  d = host.engine.saveTaskEnvelope(id, { expected_version: d.task.version, runtime: 'agent_profiles',
    working_directory: 'C:\\Projects\\exit-hold', tools: ['native'], external_data: '当前项目', max_workers: 1 }, owner())
  d = host.engine.approveTaskStage(id, { expected_version: d.task.version, stage: 'plan',
    target_hash: d.plan!.hash, execution_hash: d.envelope!.hash, decision: 'approve' }, owner())
  expect(d.work_items).toMatchObject([{ attempts: 0 }])
  const code = reason === 'revoked' ? 'native_exit_unknown' : reason
  d.task.blocked_items = [{ kind: 'preflight', step_id: 'one', ticket_id: d.work_items[0]!.id, reason: '旧会话待核对',
    paths: [], affected_steps: [], resume_when: '等待核对', diagnostic: { phase: 'handoff', code, message: '旧会话待核对',
      changed_paths: [], affected_ids: [], review: [], partial: false, resume_when: '等待核对' } }]
  host.store.cluster.groups.save(d.task)
  if (reason === 'revoked') host.store.cluster.grants.revoke(d.grant!.id, new Date().toISOString())
  const resume = vi.spyOn(host.engine, 'resumeTaskExecution')
  await render(id)
  expect(resume).not.toHaveBeenCalled()
  if (reason !== 'native_exit_unknown') {
    expect(button('核对并恢复工作项')).toBeUndefined()
    return
  }
  expect(contents()).toContain('重新核对占用、授权和文件交接')
  await click('核对并恢复工作项')
  expect(resume).toHaveBeenCalledExactlyOnceWith(id, { expected_version: d.task.version }, expect.objectContaining({ actor: LOCAL_OWNER }))
  // The fixture has no dispatcher. A refused recheck must not claim that any work started.
  expect(host.engine.taskGroup(id, LOCAL_OWNER).work_items[0]?.attempts).toBe(0)
  expect(document.querySelector('[role="alert"]')).toBeTruthy()
  expect(contents()).not.toContain('已恢复执行')
})

it.each(['exit_review_required', 'exit_released'])('opens the revision form without resuming or sending anything for %s', async code => {
  const owner = { actor: LOCAL_OWNER, idempotency_key: crypto.randomUUID() }
  const { task } = host.engine.createTaskGroup({ title: '受阻收尾', goal: '核对已有工作' }, owner)
  const request = host.request, writes: string[] = []
  host.request = async (...args) => {
    if (args[0] !== 'GET') writes.push(args[1])
    const response = await request(...args)
    if (response.body.task?.id === task.id && response.body.work_items) {
      response.body.task.stage = 'waiting_input'
      response.body.task.blocked_items = [{ kind: 'worker', step_id: 'one', ticket_id: 'blocked',
        reason: '原会话无法恢复', affected_steps: [], paths: [], resume_when: '确认新会话' }]
      response.body.work_items = [{ id: 'blocked', title: '收尾', step_id: 'one', role: 'executor', attempts: 2 }]
      response.body.resume_check = { ok: false, code, reason: code === 'exit_review_required'
        ? '请仅修订工作项 one，明确选择新建会话。' : '占用已自动解除，原工作项仍暂停。' }
    }
    return response
  }
  await render(task.id)
  expect(contents()).toContain(code === 'exit_review_required' ? '请仅修订工作项 one' : '占用已自动解除，原工作项仍暂停')
  expect(button('核对并恢复工作项')).toBeUndefined()
  await click('调整受阻工作项')
  expect(button('交给总控调整')).toBeTruthy()
  const draft = button('交给总控调整').closest('form')?.querySelector('textarea')
  if (code === 'exit_review_required') expect(draft?.value).toContain('one，保留原编号并明确选择新建会话（session=new）')
  else expect(draft?.value).toBe('')
  await type('调整意见', '先核对已有文件')
  expect(draft?.value).toBe('先核对已有文件')
  expect(writes).toEqual([])
})

it('deletes a cancelled task from the list after confirmation and keeps it removed on remount', async () => {
  const owner = () => ({ actor: LOCAL_OWNER, idempotency_key: crypto.randomUUID() })
  const created = host.engine.createTaskGroup({ title: '可删除任务', goal: '删除入口验收' }, owner())
  host.engine.stopTaskGroup(created.task.id, { expected_version: created.task.version }, owner())
  const active = host.engine.createTaskGroup({ title: '进行中任务', goal: '继续保留' }, owner())
  await render()
  expect(document.querySelectorAll('.fc-task-open button')).toHaveLength(0)
  expect(document.querySelectorAll('[aria-label^="删除任务："]')).toHaveLength(1)
  const remove = () => document.querySelector<HTMLButtonElement>('[aria-label="删除任务：可删除任务"]')!
  await act(async () => remove().click()); await flush()
  await click('保留任务')
  expect(host.store.cluster.groups.get(created.task.id)?.deleted_at).toBeUndefined()
  await act(async () => remove().click()); await flush(); await click('确认删除')
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(document.querySelector('.fc-task-list')!.textContent).not.toContain('可删除任务')
  expect(document.querySelector('.fc-count')!.textContent).toBe('1')
  expect(document.querySelector('[aria-label="刷新任务"]')).toBeNull()
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  await act(async () => root.render(<div />)); await render()
  expect(contents()).not.toContain('可删除任务')
  expect(host.store.cluster.groups.get(active.task.id)?.deleted_at).toBeUndefined()
})

it('returns to the task list after deletion from task details', async () => {
  const owner = () => ({ actor: LOCAL_OWNER, idempotency_key: crypto.randomUUID() })
  const created = host.engine.createTaskGroup({ title: '详情删除任务', goal: '详情删除验收' }, owner())
  host.engine.stopTaskGroup(created.task.id, { expected_version: created.task.version }, owner())
  await render(created.task.id)
  await click('删除'); await click('确认删除')
  expect(document.querySelector('.fc-detail')).toBeNull()
  expect(document.querySelector('.fc-task-list')).toBeNull()
  expect(contents()).toContain('开始你的第一个协作任务')
})

it('shows persisted project memory below the task list and clears it when switching projects', async () => {
  const content = '# 项目经验\n\n零值保留，null 表示未测试。'
  host.store.set('cluster-project-memory:fixture-project', { project_id: 'fixture-project', owner: LOCAL_OWNER,
    revision: 2, updated_at: new Date().toISOString(), items: [], files: { 'MEMORY.md': content }, rollouts: [],
    runtime: 'codex', model: '', thread_id: 'saved-memory-thread', turn_id: 'saved-memory-turn' })
  host.engine.createTaskGroup({ project_id: 'fixture-project', title: '项目内任务', goal: '读取已有记忆' }, { actor: LOCAL_OWNER, idempotency_key: 'memory-list-task' })
  host.store.cluster.projects.add({ id: 'empty-project', name: '空项目', owner: LOCAL_OWNER, created_at: new Date().toISOString() })
  async function show(projectId?: string, inbox = false) {
    await act(async () => root.render(<PanelProvider t={t} loadState={false}><ClusterPage projectId={projectId} inbox={inbox} /></PanelProvider>))
    await flush()
  }
  await show('fixture-project')
  const memory = document.querySelector<HTMLElement>('[aria-label="项目记忆"]')!
  expect(memory).toBeTruthy()
  expect(document.querySelector('.fc-task-list')!.nextElementSibling).toBe(memory)
  expect(document.querySelector('.fc-overview-stats')).toBeNull()
  expect(memory.textContent).toContain('项目记忆 · v2')
  await click('MEMORY.md')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(content)
  await show('empty-project')
  await vi.waitFor(() => expect(contents()).toContain('尚未整理项目记忆。'))
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(contents()).not.toContain('项目记忆 · v2')
  expect(document.querySelector('.fc-empty')!.nextElementSibling).toBe(document.querySelector('[aria-label="项目记忆"]'))
  await show('empty-project', true)
  expect(document.querySelector('[aria-label="项目记忆"]')).toBeNull()
  expect(document.querySelector('.fc-overview-stats')).toBeTruthy()
  await show()
  expect(document.querySelector('[aria-label="项目记忆"]')).toBeNull()
})
it('identifies a failed task and retries its project job without dispatching the original work', async () => {
  const task = host.engine.createTaskGroup({ project_id: 'fixture-project', title: '长任务甲', goal: '资料提取' },
    { actor: LOCAL_OWNER, idempotency_key: 'failed-memory' }).task
  host.store.cluster.groups.save({ ...task, stage: 'completed' })
  const job = host.orchestrator.projectMemory.queue(task.id, true)!
  host.store.memory.jobs.save({ ...job, state: 'failed', error: '任务摘要失败，网络连接中断，已自动重试 2 次。' })
  const retry = vi.spyOn(host.orchestrator.projectMemory, 'retry')
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><ClusterPage projectId="fixture-project" /></PanelProvider>))
  await flush()
  const memory = document.querySelector<HTMLElement>('[aria-label="项目记忆"]')!
  expect(memory.textContent).toContain('长任务甲')
  expect(memory.textContent).toContain('网络连接中断')
  await click('重试项目记忆')
  expect(retry).toHaveBeenCalledOnce()
  expect(retry.mock.calls[0]?.slice(0, 2)).toEqual(['fixture-project', { job_id: job.id, expected_revision: 0 }])
  expect(host.store.cluster.groups.get(task.id)?.stage).toBe('completed')
  expect(host.store.memory.jobs.list(task.id).filter(j => j.archive)).toHaveLength(2)
})
it('shows the 5000-character ordinary-chat policy and retries a failed chat from project memory', async () => {
  const id = crypto.randomUUID(), at = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString()
  host.store.set('master-chat:' + id, { id, owner: LOCAL_OWNER, project_id: 'fixture-project', title: '长聊天', created_at: at, updated_at: at, next_seq: 1 })
  host.store.set('master-chat-message:' + id + ':one', { id: 'one', conversation_id: id, seq: 1, created_at: at, replied_at: at,
    text: '长聊天资料'.repeat(1000), reply: '零值保留', state: 'replied', attachment_ids: [] })
  host.store.set('master-chat-revision:' + id, 1); host.orchestrator.memory.seed(id)
  host.store.memory.jobs.save({ id: 'failed-chat-memory', task_group_id: id, kind: 'project', scope: '@project', state: 'failed',
    archive: true, trigger: 'idle', task_ids: [id], source_ids: [], input_hash: 'old-generation', created_at: at, error: '上次整理失败' })
  const retry = vi.spyOn(host.orchestrator.projectMemory, 'retryConversation')
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><ClusterPage projectId="fixture-project" /></PanelProvider>)); await flush()
  expect(contents()).toContain('5000 字符'); expect(contents()).toContain('停止交流至少 6 小时')
  expect(contents()).toContain('上次整理失败'); await click('重试对话记忆')
  await vi.waitFor(() => expect(retry).toHaveBeenCalledOnce())
  expect(retry.mock.calls[0]?.slice(0, 2)).toEqual([id, { expected_revision: 1 }])
  expect(host.store.memory.jobs.list(id).filter(job => job.archive && job.trigger === 'manual')).toHaveLength(1)
  expect(host.store.cluster.groups.list()).toEqual([])
})

it('creates a legacy task, prepares its scope and starts it with one combined confirmation', async () => {
  let free = 5
  collaborationDispatchers.set(host.store, {
    capacity: () => ({ global_remaining: free, task_running: 0, task_workers: 8 }), refresh() {},
  })
  await render()
  expect(contents()).toContain('开始你的第一个协作任务')
  await click('新任务')
  expect(contents()).not.toContain('任务名称')
  await type('目标与验收要求', '检查真实管理接口与持久化')
  await act(async () => document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.click())
  await click('提交给总控')
  await vi.waitFor(() => expect(contents()).toContain('等待计划确认'))
  await vi.waitFor(() => expect(contents()).toContain('准备执行范围'))
  await type('工作目录', 'C:\\Projects\\cluster-ui-test')
  await click('保存范围并审阅')
  expect(host.store.cluster.approvals.list(host.store.cluster.groups.list()[0]!.id)).toEqual([])
  await click('审阅并确认')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('native')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('检查真实管理接口与持久化')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('保存证据')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('正式成员可在本任务内互相提问')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('计划批准上限 1 个工作项 · 当前可用并发 1 个')
  free = 0
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await flush()
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('计划批准上限 1 个工作项 · 当前可用并发 0 个')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('等待全局并发名额')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('整个项目目录（.）')
  await click('确认计划并开始执行')
  await vi.waitFor(() => expect(contents()).toContain('等待处理'))
  const group = host.store.cluster.groups.list()[0]!
  expect(host.store.cluster.approvals.list(group.id)).toHaveLength(2)
  expect(host.store.tickets.get(group.ticket_ids[0]!)?.assignments).toEqual([])
  expect(contents()).toContain('执行尝试 0 个')
  expect([...container.querySelectorAll('.fc-scope')].some(scope => scope.textContent.includes('当前可用并发'))).toBe(true)
  expect(contents()).not.toContain('正在执行')
})
it('shows the exact business intent, revision impact, bindings and effective permissions for a formal review', async () => {
  const settings = new ClusterSettings(host.store)
  const configuration = settings.reasoning({ ...settings.agents().find(agent => agent.id === 'executor')!,
    name: '小王', model: 'test-frozen', service_tier: 'default', agent_md: 'private-instructions' })
  const plan: PlanRevision = { id: 'plan', task_group_id: 'task', revision: 2, hash: 'plan-hash', created_at: '2026-12-23',
    goal: '实现导出按钮', constraints: ['不得修改原始数据'], deliverables: ['可用的 TSV 导出按钮'], approach: '复用格式转换模块',
    generated_by: { role: 'planner', runtime: 'dsh', thread_id: 'thread', turn_id: 'turn' },
    steps: [{ id: 'ship', title: '实现导出', role: 'executor', agent_id: 'executor', acceptance: '保留 null', depends_on: [], output_files: ['src/download.ts'], write_paths: ['src/download.ts'] },
      { id: 'review', title: '独立验证', role: 'verifier', agent_id: 'verifier', acceptance: '样例哈希不变', depends_on: ['ship'], input_files: [{ path: 'src/download.ts', from_step: 'ship' }], write_paths: [] }] }
  const envelope: ExecutionEnvelope = { id: 'scope', task_group_id: 'task', plan_hash: plan.hash, hash: 'scope-hash', created_at: plan.created_at,
    runtime: 'agent_profiles', working_directory: 'C:\\Projects\\exports', tools: ['native'], max_workers: 2, network_access: false,
    external_data: '仅脱敏样例', environment: { kind: 'conda', executable: 'conda.exe', prefix: 'base' }, bindings: [{ step_id: 'ship', configuration }] }
  await act(async () => root.render(<PlanReview detail={{ plan, envelope, active_work: 2,
    concurrency: { global_remaining: 4, task_running: 2, task_workers: 1 },
    previous_plan: { ...plan, id: 'old', revision: 1, goal: '只导出 CSV', steps: plan.steps.slice(0, 1) },
    previous_envelope: { ...envelope, network_access: true } }} />))
  const overview = container.querySelector('.fc-plan-overview')!.textContent
  for (const text of ['实现导出按钮', '不得修改原始数据', '可用的 TSV 导出按钮', '复用格式转换模块', 'src/download.ts', '不允许', '仅脱敏样例'])
    expect(overview).toContain(text)
  expect(container.querySelector('[data-revision-step="review"] [data-kind]')?.textContent).toBe('新增')
  expect(container.querySelector('.fc-revision-scope summary')?.textContent).toContain('计划批准上限 2')
  expect(container.textContent).toContain('当前可用并发 0 个')
  expect(container.textContent).toContain('正式成员可在本任务内互相提问')
  expect([...container.querySelectorAll('[data-field="network_access"] td')].map(td => td.textContent)).toEqual(['允许', '不允许'])
  for (const text of ['正式执行计划 v2', '规划 Agent 定稿', '本轮已安排独立验收', '2 个在途工作项', '与 v1 相比', '只导出 CSV', '小王', 'test-frozen', '速度设置 标准',
    '保留 null', '样例哈希不变', '依赖 ship', 'src/download.ts（来自 ship）', '无项目写入', 'Conda · base', 'conda.exe', plan.hash, envelope.hash])
    expect(container.textContent).toContain(text)
  expect(container.textContent).not.toContain('private-instructions')
})
it('lists the five controller-selected work item changes and the required session in the checkout revision', async () => {
  const step = (id: string) => ({ id, title: id, role: id === 'review' ? 'verifier' : 'executor', depends_on: id === 'review' ? ['shipping'] : [], acceptance: '按计划执行' })
  const previous: PlanRevision = { id: 'v1', task_group_id: 'checkout', revision: 1, hash: 'p1', created_at: '2026-12-25',
    steps: ['discount', 'shipping', 'integration', 'review', 'outdated'].map(step) }
  const plan: PlanRevision = { ...previous, id: 'v2', revision: 2, hash: 'p2',
    steps: ['discount', 'shipping', 'integration', 'review', 'readme'].map(step),
    changes: { base_hash: 'p1', reason: '更新运费规则', links: [{ from: ['outdated'], to: [] }],
      actions: [{ step_id: 'shipping', action: 'modify', session: 'resume', reason: '按原会话修改' }, { step_id: 'review', action: 'reverify' }],
      changed: ['shipping', 'review', 'readme'], removed: ['outdated'], preserved: ['discount', 'integration'], downstream: ['integration'] } }
  const envelope: ExecutionEnvelope = { id: 'scope', task_group_id: 'checkout', plan_hash: plan.hash, hash: 'scope', created_at: plan.created_at,
    runtime: 'agent_profiles', working_directory: 'C:\\Projects\\checkout', tools: ['native'], max_workers: 2, external_data: '当前项目' }
  await act(async () => root.render(<PlanReview detail={{ plan, envelope, previous_plan: previous, previous_envelope: envelope }} />))
  expect([...container.querySelectorAll('[aria-label="修订工作项"] button')].map(line => line.textContent))
    .toEqual(['修改1', '新增1', '复验1', '保留2', '取消1'])
  const cards = () => [...container.querySelectorAll<HTMLElement>('[data-revision-step]')].map(node => node.dataset.revisionStep)
  expect(cards()).toEqual(['shipping'])
  expect(container.querySelector('[data-revision-step="shipping"] .fc-revision-tags')?.textContent).toContain('必须接续原会话')
  expect(container.querySelector('[data-revision-step="shipping"] .fc-plan-text')?.textContent).toBe('按原会话修改')
  expect(container.querySelector<HTMLDetailsElement>('.fc-review-complete')!.open).toBe(false)
  expect(container.querySelector<HTMLDetailsElement>('.fc-review-original')!.open).toBe(false)
  await click('新增1')
  expect(cards()).toEqual(['readme'])
  expect(container.querySelector('.fc-revision-tags')?.textContent).toContain('新建独立会话')
  await click('复验1')
  expect(cards()).toEqual(['review'])
  expect(container.querySelector('.fc-revision-list .fc-step-meta')?.textContent).toContain('依赖 #2')
  expect(container.querySelector('.fc-revision-list .fc-drawer-plan-index')?.textContent).toBe('#4')
  await click('保留2')
  expect(cards()).toEqual(['discount', 'integration'])
  expect(container.querySelector('[data-revision-step="integration"]')?.textContent).toContain('关联下游')
  await click('取消1')
  expect(cards()).toEqual(['outdated'])
  expect(container.querySelector('.fc-revision-list .fc-step-meta')?.textContent).toContain('原计划 v1')
})

it('A5 identifies changes to real-world gates and deferrals in the approval comparison before dispatch', async () => {
  const plan: PlanRevision = { id: 'plan', task_group_id: 'task', revision: 2, hash: 'new-plan', created_at: '2026-12-25',
    steps: [{ id: 'make', title: '制作', role: 'executor', acceptance: '导出', depends_on: [] },
      { id: 'check', title: '验收', role: 'verifier', acceptance: '核对导出', depends_on: ['make'],
        acceptance_items: [{ id: 'offline', outcome: '离线核对' }, { id: 'device', outcome: '导出一致', required_environment: 'device',
          defer: { condition: '借到真机后复验', owner: 'verifier', due_step: 'ship' } }] },
      { id: 'ship', title: '交付', role: 'executor', acceptance: '发布包', depends_on: ['check'], requires_acceptance: ['device'] }] }
  const envelope: ExecutionEnvelope = { id: 'scope', task_group_id: 'task', plan_hash: plan.hash, hash: 'scope', created_at: plan.created_at,
    runtime: 'agent_profiles', working_directory: 'C:\\Projects\\exports', tools: ['native'], max_workers: 2, external_data: '仅脱敏样例' }
  const prior = { ...plan, revision: 1, hash: 'old-plan', steps: plan.steps.map(({ acceptance_items, requires_acceptance, ...step }) => step) }
  await act(async () => root.render(<PlanReview detail={{ plan, envelope, previous_plan: prior, previous_envelope: envelope }} />))
  expect(container.querySelector('[data-revision-step="check"] [data-field="acceptance_items"] td:last-child')?.textContent)
    .toContain('导出一致 · 真机（可后补')
  expect(container.querySelector('[data-revision-step="ship"] [data-field="requires_acceptance"] td:last-child')?.textContent).toBe('device')
  for (const text of ['离线核对（必要）', '导出一致 · 真机（可后补',
    '借到真机后复验', '负责人 verifier', '截至 ship', '启动前须实测通过 device'])
    expect(container.textContent).toContain(text)
})
it('freezes the reviewed hash and disables approval when another client changes the version', async () => {
  const identity = (key: string) => ({ actor: LOCAL_OWNER, idempotency_key: key })
  const created = host.engine.createTaskGroup({ title: '并发确认', goal: '版本必须确定' }, identity('create'))
  const steps = [{ id: 'one', role: 'executor' as const, title: '原计划', acceptance: '检查', depends_on: [] }]
  let planned = host.engine.saveTaskPlan(created.task.id, { expected_version: 1, steps }, identity('plan'))
  planned = host.engine.saveTaskEnvelope(created.task.id, { expected_version: planned.task.version, runtime: 'agent_profiles',
    working_directory: 'C:\\Projects\\stale-review', tools: ['native'], external_data: '当前项目', max_workers: 1 }, identity('prepare'))
  await render(created.task.id)
  await click('审阅并确认')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(planned.plan!.hash)
  host.engine.saveTaskPlan(created.task.id, { expected_version: planned.task.version, steps: [{ ...steps[0]!, title: '更新后的计划' }] }, identity('new-plan'))
  const original = Object.getOwnPropertyDescriptor(document, 'hidden')
  Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) }); await flush()
  if (original) Object.defineProperty(document, 'hidden', original)
  else Reflect.deleteProperty(document, 'hidden')
  await vi.waitFor(() => expect(contents()).toContain('任务版本已变化，请返回后重新审阅'))
  expect(button('确认计划并开始执行').disabled).toBe(true)
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain(planned.plan!.hash)
  expect(host.store.cluster.approvals.list(created.task.id)).toEqual([])
})
it('uses the capability report to show six runtimes including local models', async () => {
  await act(async () => { root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage /></PanelProvider>) })
  await vi.waitFor(() => expect(document.querySelectorAll('.fc-runtime-grid .fc-card')).toHaveLength(6))
  expect(contents()).toContain('Codex App Server')
  expect(contents()).toContain('Google Antigravity · agy')
  expect(document.querySelectorAll('.fc-runtime-grid .fc-badge')).toHaveLength(6)
  expect(contents()).toContain('本地模型')
  expect(contents()).not.toContain('ChatGPT')
})
it('adds and renames a local interface and selects it for the master through the rendered controls', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage asAgents /></PanelProvider>)); await flush()
  await click('添加本地模型接口')
  await type('接口名称', '本地测试接口'); await type('API 基础地址', 'http://127.0.0.1:1234/v1'); await type('默认模型', 'loaded-model')
  await click('保存本地模型接口')
  await vi.waitFor(() => expect(document.querySelectorAll('.fc-runtime-grid .fc-card')).toHaveLength(7))
  const local = (await host.request('GET', 'runtime-profiles')).body.find((profile: any) => profile.label === '本地测试接口')
  expect(local.configuration).toMatchObject({ path: 'http://127.0.0.1:1234/v1', model: 'loaded-model' })
  const toggle = [...document.querySelectorAll<HTMLButtonElement>('.fc-profile-toggle')].find(item => item.textContent?.includes('本地测试接口'))!
  await act(async () => toggle.click()); await flush()
  expect(contents()).toContain('API Key（可选）')
  await type('接口名称', '本地接口新名称'); await click('保存接入配置')
  await vi.waitFor(() => expect(toggle.textContent).toContain('本地接口新名称'))
  await act(async () => toggle.click())
  const master = [...document.querySelectorAll<HTMLButtonElement>('.fc-profile-toggle')].find(item => item.textContent?.includes('总控'))!
  await act(async () => master.click()); await flush()
  const select = [...document.querySelectorAll('label')].find(label => label.firstChild?.textContent === '运行时')!.querySelector('select')!
  await vi.waitFor(() => expect([...select.options].some(option => option.value === local.id && option.textContent === '本地接口新名称')).toBe(true))
  await act(async () => { select.value = local.id; select.dispatchEvent(new Event('change', { bubbles: true })) }); await flush()
  await click('保存 Agent 配置')
  await vi.waitFor(() => expect(host.store.get<any>('cluster-configuration').agents.find((agent: any) => agent.id === 'orchestrator').runtime).toBe(local.id))
})
it('renders all six reachability receipts without business approval controls', async () => {
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '自检' }, { 'idempotency-key': 'self-check-ui' })
  await vi.waitFor(() => expect(host.store.cluster.groups.get(created.body.task.id)?.stage).toBe('self_checked'))
  await render(created.body.task.id)
  expect(document.querySelectorAll('.fc-check-row[data-status="reachable"]')).toHaveLength(5)
  expect(contents()).toContain('重新自检')
  expect(document.querySelector('.fc-stage-track')).toBeNull()
  expect(contents()).not.toContain('审阅并确认')
})
it('expands every runtime inline, persists a path, and displays a real failed connection result', async () => {
  await act(async () => { root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage /></PanelProvider>) }); await flush()
  for (const card of document.querySelectorAll<HTMLElement>('.fc-profile-card')) {
    const toggle = card.querySelector<HTMLButtonElement>('button')!
    await act(async () => toggle.click())
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(card.querySelector('form')).toBeTruthy()
    await act(async () => toggle.click())
  }
  const toggle = [...document.querySelectorAll<HTMLButtonElement>('.fc-profile-toggle')].find(item => item.textContent?.includes('Codex App Server'))!
  await act(async () => toggle.click())
  await type('可执行文件路径', 'C:\\missing\\codex.exe')
  await type('默认模型', 'saved-ui-model')
  expect(button('检查连接').disabled).toBe(true)
  await click('保存接入配置')
  expect(button('检查连接').disabled).toBe(false)
  await click('检查连接')
  await vi.waitFor(() => expect(contents()).toContain('检测失败'))
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  await act(async () => toggle.click()); await act(async () => toggle.click())
  expect(document.querySelector<HTMLInputElement>('input:not([type="checkbox"])')?.value).toBe('C:\\missing\\codex.exe')
})
it('saves desktop Codex discovery and restores it when the editor reopens', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage /></PanelProvider>)); await flush()
  const toggle = [...document.querySelectorAll<HTMLButtonElement>('.fc-profile-toggle')].find(item => item.textContent?.includes('Codex App Server'))!
  await act(async () => toggle.click()); await flush()
  const checkbox = () => document.querySelector<HTMLInputElement>('#runtime-codex_app_server input[type="checkbox"]')!
  await act(async () => checkbox().click())
  expect(contents()).toContain('应用更新后自动使用新版')
  expect(button('检查连接').disabled).toBe(true)
  await click('保存接入配置')
  expect((await host.request('GET', 'runtime-profiles')).body.find((profile: any) => profile.id === 'codex_app_server').configuration.path).toBe('codex-desktop')
  await act(async () => toggle.click()); await act(async () => toggle.click())
  expect(checkbox().checked).toBe(true)
})
it('saves an API Key from a password field, clears the draft and keeps the saved key on later edits', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage /></PanelProvider>)); await flush()
  const toggle = [...document.querySelectorAll<HTMLButtonElement>('.fc-profile-toggle')].find(item => item.textContent?.includes('模型 API'))!
  await act(async () => toggle.click())
  expect(document.querySelector('input[type="password"]')).toBeTruthy()
  expect(contents()).toContain('API 模型暂未实现上下文压缩')
  expect(contents()).not.toContain('密钥环境变量名')
  await type('API Key', 'sk-password-field-fixture')
  expect(button('检查连接').disabled).toBe(true)
  await click('保存接入配置')
  expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe('')
  expect(contents()).toContain('已保存密钥。')
  expect(contents()).not.toContain('sk-password-field-fixture')
  expect(button('检查连接').disabled).toBe(false)
  await act(async () => toggle.click()); await act(async () => toggle.click())
  expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe('')
  await type('默认模型', 'replacement-model')
  await click('保存接入配置')
  const profiles = await host.request('GET', 'runtime-profiles')
  expect(profiles.body.find((profile: { id: string }) => profile.id === 'provider_api').configuration).toMatchObject({ model: 'replacement-model', api_key_saved: true })
  expect(JSON.stringify(profiles)).not.toContain('sk-password-field-fixture')
})

it('edits and restores the master dispatch mask from the Agent settings', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage asAgents /></PanelProvider>)); await flush()
  const openMaster = () => [...document.querySelectorAll<HTMLButtonElement>('.fc-profile-toggle')].find(item => item.querySelector('strong')?.textContent === '总控')!
  await act(async () => openMaster().click())
  const field = () => [...document.querySelectorAll('label')].find(label => label.firstChild?.textContent === '派发任务遮罩文案')!.querySelector('textarea')!
  expect(field().value).toBe('请开始处理分配的任务。')
  expect(contents()).not.toContain('答复1（执行成功）')
  await type('派发任务遮罩文案', '开始行动，等你们的结果。'); await click('保存 Agent 配置')
  expect((await host.request('GET', 'agent-profiles')).body.find((agent: { id: string }) => agent.id === 'orchestrator').chat_dispatch).toBe('开始行动，等你们的结果。')
  await click('收起'); await act(async () => openMaster().click())
  expect(field().value).toBe('开始行动，等你们的结果。')
})

it('creates an agent with project skills and prompts, without the separate legacy Skill editor', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage asAgents /></PanelProvider>)); await flush()
  await click('新建子 Agent')
  await type('成员名称', '测试资料员'); await type('职责描述', '检查来源')
  await type('模型', 'cli-other'); await type('AGENTS.md', '保留原始资料')
  await type('答复1（执行成功）', '资料已核对完毕'); await type('答复2（失败或受阻）', '需要总控协助')
  expect(contents()).not.toContain('Skill 配置'); expect(contents()).not.toContain('添加 Skill')
  expect(contents()).toContain('启用项目 Skill')
  await click('添加 Prompt'); await type('Prompt 名称 1', '语言'); await type('Prompt 内容 1', '中文回答')
  await click('创建子 Agent')
  const profile = (await host.request('GET', 'agent-profiles')).body.find((agent: { name: string }) => agent.name === '测试资料员')
  expect(profile).toMatchObject({ model: 'cli-other', agent_md: '保留原始资料', skills: [], prompts: [{ name: '语言', content: '中文回答' }], chat_replies: { success: '资料已核对完毕', failure: '需要总控协助' } })
  const toggle = [...document.querySelectorAll<HTMLButtonElement>('.fc-profile-toggle')].find(item => item.querySelector('strong')?.textContent === '测试资料员')!
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  expect(document.querySelector<HTMLInputElement>('[aria-label="选择头像图片"]')!.disabled).toBe(false)
  const reply = [...document.querySelectorAll('label')].find(label => label.firstChild?.textContent === '答复1（执行成功）')!.querySelector('textarea')!
  expect(reply.value).toBe('资料已核对完毕')
  await type('答复1（执行成功）', '新版完成答复')
  await type('AGENTS.md', '更新后的规则')
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="移除 Prompt 1"]')!.click())
  await click('保存 Agent 配置')
  expect((await host.request('GET', 'agent-profiles')).body.find((agent: { id: string }) => agent.id === profile.id)).toMatchObject({ agent_md: '更新后的规则', skills: [], prompts: [], chat_replies: { success: '新版完成答复', failure: '需要总控协助' } })
  await click('删除子 Agent'); await click('确认删除')
  expect((await host.request('GET', 'agent-profiles')).body.some((agent: { id: string }) => agent.id === profile.id)).toBe(false)
  expect(contents()).not.toContain('测试资料员')
})
it('updates the sidebar immediately on creating, disabling, switching and deleting an Agent without refreshing quotas', async () => {
  const settings = new ClusterSettings(host.store)
  settings.saveRuntime('provider_api', { expected_version: 0, path: 'https://api.deepseek.com', model: 'my-selected-model', api_key_env: '' },
    { actor: LOCAL_OWNER, idempotency_key: 'ring-fixture' })
  const key = 'agents.provider-usage.v1'
  const saved = JSON.stringify({ data: await settings.usage(), failed: false, nextQuery: Date.now() + 300000 })
  localStorage.setItem(key, saved)
  try {
    await act(async () => root.render(<PanelProvider t={t} loadState={false}><ProjectWorkbench /></PanelProvider>)); await flush()
    const providers = () => [...container.querySelectorAll<SVGGElement>('.fc-usage-ring [data-provider]')].map(g => g.dataset.provider)
    expect(providers()).toEqual(['codex'])
    await click('Agents'); await click('新建子 Agent')
    const selectRuntime = async (value: string) => {
      const runtime = [...document.querySelectorAll<HTMLSelectElement>('.fc-editor-fields select')].find(select =>
        [...select.options].some(option => option.value === 'provider_api'))!
      await act(async () => { runtime.value = value; runtime.dispatchEvent(new Event('change', { bubbles: true })) })
    }
    await type('成员名称', '额度测试员')
    await selectRuntime('provider_api')
    expect(providers()).toEqual(['codex'])
    await click('创建子 Agent')
    expect(providers()).toEqual(['codex', 'deepseek'])
    const toggle = async () => {
      await act(async () => container.querySelector<HTMLInputElement>('.fc-editor-fields input[type="checkbox"]')!.click())
      await click('保存 Agent 配置')
    }
    await toggle()
    expect(providers()).toEqual(['codex'])
    await toggle()
    expect(providers()).toEqual(['codex', 'deepseek'])
    await selectRuntime('codex_app_server'); await click('保存 Agent 配置')
    expect(providers()).toEqual(['codex'])
    await selectRuntime('provider_api'); await click('保存 Agent 配置')
    expect(providers()).toEqual(['codex', 'deepseek'])
    await click('删除子 Agent'); await click('确认删除')
    expect(providers()).toEqual(['codex'])
    expect(localStorage.getItem(key)).toBe(saved)
  } finally { localStorage.removeItem(key) }
})
it('defaults a new Agent to Codex and selects the API model from its catalog without a custom ID field', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage asAgents /></PanelProvider>)); await flush()
  await click('新建子 Agent')
  const selects = [...document.querySelectorAll<HTMLSelectElement>('.fc-editor-fields select')]
  const runtimeSelect = selects.find(select => [...select.options].some(option => option.value === 'provider_api'))!
  expect(runtimeSelect.value).toBe('codex_app_server')
  await type('成员名称', '自定义 API Agent')
  await act(async () => { runtimeSelect.value = 'provider_api'; runtimeSelect.dispatchEvent(new Event('change', { bubbles: true })) })
  await type('模型', 'user-model-from-catalog')
  expect(contents()).not.toContain('自定义模型 ID')
  expect(document.querySelector<HTMLSelectElement>('[aria-label="模型思考强度"]')!.disabled).toBe(true)
  expect(contents()).not.toContain('所选运行时的文本会话适配尚未接入')
  expect(contents()).toContain('使用 AGENTS 本地的文件、搜索、命令、网页读取和提问工具')
  await click('创建子 Agent')
  expect((await host.request('GET', 'agent-profiles')).body.find((agent: { name: string }) => agent.name === '自定义 API Agent')).toMatchObject({ runtime: 'provider_api', model: 'user-model-from-catalog' })
})
it('allows a custom role, isolates defaults from runtime and model, and preserves edited AGENTS.md until explicitly refilled', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage asAgents /></PanelProvider>)); await flush()
  await click('新建子 Agent')
  expect(document.querySelector('input[list], datalist')).toBeNull()
  const role = document.querySelector<HTMLSelectElement>('.fc-editor-fields select')!
  expect([...role.options].map(o => o.text)).toEqual(['调研', '分析', '执行', '内容制作', '验证', '自定义角色'])
  const choose = async (value: string) => act(async () => { role.value = value; role.dispatchEvent(new Event('change', { bubbles: true })) })
  await choose('verifier')
  expect(contents()).toContain('独立验收角色，受宿主只读核查与验收门禁约束')
  await choose('')
  await type('成员名称', '文献专员'); await type('自定义角色名', '材料文献核查'); await type('职责描述', '核查原始论文并给出带来源的结论')
  const md = () => [...document.querySelectorAll('label')].find(label => label.firstChild?.textContent === 'AGENTS.md')!.querySelector('textarea')!.value
  expect(md()).toContain('材料文献核查'); expect(contents()).toContain('使用角色默认模板')
  const standard = md()
  const runtimeSelect = document.querySelector<HTMLSelectElement>('.fc-editor-fields select:has(option[value=provider_api])')!
  await act(async () => { runtimeSelect.value = 'provider_api'; runtimeSelect.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(md()).toBe(standard)
  await type('模型', 'my-selected-model'); expect(md()).toBe(standard)
  await type('AGENTS.md', '用户保留的规则'); await type('模型', 'changed-model')
  expect(md()).toBe('用户保留的规则')
  expect(contents()).toContain('已自定义内容')
  await choose('analyst')
  expect(md()).toBe('用户保留的规则')
  await choose(''); await type('自定义角色名', '材料文献核查')
  await click('恢复角色默认模板'); expect(md()).toBe(standard)
  await type('AGENTS.md', '最终手写规则'); await click('创建子 Agent')
  const profile = (await host.request('GET', 'agent-profiles')).body.find((agent: { name: string }) => agent.name === '文献专员')
  expect(profile).toMatchObject({ role: '材料文献核查', description: '核查原始论文并给出带来源的结论', model: 'changed-model', agent_md: '最终手写规则' })
  expect(contents()).toContain('材料文献核查')
})

it('saves model-specific effort, restores it on reopen and resets it when changing model or runtime', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage asAgents /></PanelProvider>)); await flush()
  const open = async () => { await act(async () => document.querySelector<HTMLButtonElement>('[aria-controls="agent-document_builder"]')!.click()); await flush() }
  await open()
  await click('重试模型目录')
  const effort = () => document.querySelector<HTMLSelectElement>('[aria-label="模型思考强度"]')!
  await vi.waitFor(() => expect(effort().disabled).toBe(false))
  expect([...effort().options].map(option => option.value)).toEqual(['', 'low', 'high'])
  expect(effort().selectedOptions[0]!.textContent).toContain('low')
  expect(document.querySelector('input[list], datalist')).toBeNull(); expect(contents()).not.toContain('自定义模型 ID')
  await act(async () => { effort().value = 'high'; effort().dispatchEvent(new Event('change', { bubbles: true })) })
  await click('保存 Agent 配置')
  expect((await host.request('GET', 'agent-profiles')).body.find((agent: { id: string }) => agent.id === 'document_builder').reasoning_effort).toBe('high')
  await open(); await open()
  expect(effort().value).toBe('high')
  await type('模型', 'cli-other')
  expect(effort().value).toBe(''); expect([...effort().options].map(option => option.value)).toEqual(['', 'ultra'])
  await act(async () => { effort().value = 'ultra'; effort().dispatchEvent(new Event('change', { bubbles: true })) })
  const runtime = document.querySelector<HTMLSelectElement>('.fc-editor-fields select:has(option[value=provider_api])')!
  await act(async () => { runtime.value = 'provider_api'; runtime.dispatchEvent(new Event('change', { bubbles: true })) }); await flush()
  expect(effort().value).toBe(''); expect(effort().disabled).toBe(true)
  expect(document.querySelector<HTMLSelectElement>('[aria-label="Agent 模型"]')!.value).toBe('')
})
const speed = () => document.querySelector<HTMLSelectElement>('.fc-codex-speed select')!
async function selectValue(select: HTMLSelectElement, value: string) {
  await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })) })
  await flush()
}
it('saves Codex speed per Agent, resets it on model changes and hides it on other runtimes', async () => {
  vi.mocked(runtimeModels).mockResolvedValue({ default_model: 'one', models: [
    { id: 'one', label: 'One', fast_mode: true, default_service_tier: 'priority' },
    { id: 'two', label: 'Two', fast_mode: false },
  ] })
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage asAgents /></PanelProvider>)); await flush()
  const open = async () => { await act(async () => document.querySelector<HTMLButtonElement>('[aria-controls="agent-document_builder"]')!.click()); await flush() }
  await open()
  const runtimeColumn = document.querySelector('.fc-runtime-fields > div:first-child')!
  expect(runtimeColumn.querySelector('select:has(option[value=codex_app_server])')).toBeTruthy()
  expect(runtimeColumn.querySelector('.fc-codex-speed select')).toBe(speed())
  expect(runtimeColumn.nextElementSibling?.querySelector('[aria-label="模型思考强度"]')).toBeTruthy()
  expect(speed().options[2]!.disabled).toBe(true)
  expect(runtimeModels).not.toHaveBeenCalled()
  await click('重试模型目录')
  expect(speed().value).toBe('')
  expect(document.querySelector('.fc-codex-speed .dt-select-value')?.textContent).toBe('跟随 Codex 默认 · 快速')
  expect(speed().options[2]!.disabled).toBe(false)
  await selectValue(speed(), 'priority'); await click('保存 Agent 配置')
  await open(); await open()
  expect(speed().value).toBe('priority')
  await type('模型', 'two')
  expect(speed().value).toBe('')
  expect(speed().options[2]!.disabled).toBe(true)
  expect(speed().options[2]!.textContent).toContain('当前接入不支持快速模式')
  await selectValue(speed(), 'default')
  const runtime = document.querySelector<HTMLSelectElement>('.fc-editor-fields select:has(option[value=provider_api])')!
  await selectValue(runtime, 'claude_cli')
  expect(speed()).toBeNull()
  await click('保存 Agent 配置')
  const saved = (await host.request('GET', 'agent-profiles')).body.find((agent: { id: string }) => agent.id === 'document_builder')
  expect(saved.runtime).toBe('claude_cli')
  expect(saved.service_tier).toBeUndefined()
})
it('shows the inherited Codex speed in the Sender, switches it independently of effort and clears it on model changes', async () => {
  vi.mocked(runtimeModels).mockResolvedValue({ default_model: 'one', default_service_tier: 'priority', models: [
    { id: 'one', label: 'One', fast_mode: true, default_service_tier: 'default', reasoning_efforts: [{ id: 'high', label: 'High' }] },
    { id: 'two', label: 'Two', fast_mode: false },
  ] })
  await host.request('GET', 'agent-profiles/orchestrator/models?refresh=1')
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><WorkspacePage /></PanelProvider>)); await flush()
  expect(document.querySelector('.fc-composer-context-end .fc-codex-speed.is-fast .dt-select-value svg')).toBeTruthy()
  const trigger = document.querySelector<HTMLButtonElement>('.fc-codex-speed .dt-select-trigger')!
  expect(trigger.textContent).toBe('快速')
  await act(async () => trigger.click())
  const options = document.querySelectorAll<HTMLButtonElement>('.fc-speed-menu [role="option"]')
  expect(options[0]!.getAttribute('aria-selected')).toBe('true')
  expect(options[2]!.textContent).toContain('可能消耗更多额度')
  await act(async () => options[1]!.click()); await flush()
  expect(speed().value).toBe('default')
  expect(trigger.textContent).toBe('标准')
  const effort = document.querySelector<HTMLSelectElement>('[aria-label="当前 Agent 思考强度"]')!
  await selectValue(effort, 'high')
  expect(speed().value).toBe('default')
  await selectValue(speed(), 'priority')
  expect(effort.value).toBe('high')
  expect(speed().value).toBe('priority')
  await selectValue(document.querySelector<HTMLSelectElement>('[aria-label="当前 Agent 模型"]')!, 'two')
  expect(speed().value).toBe('')
  expect(speed().options[2]!.disabled).toBe(true)
  expect(runtimeModels).toHaveBeenCalledTimes(1)
})
it('allows standard speed and clearing the override without a catalog but requires positive support for Fast', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><WorkspacePage /></PanelProvider>)); await flush()
  expect(speed().options[2]!.disabled).toBe(true)
  expect(speed().options[2]!.textContent).toContain('重试模型目录')
  await selectValue(speed(), 'default')
  expect(speed().value).toBe('default')
  await selectValue(speed(), '')
  expect(speed().value).toBe('')
  expect(runtimeModels).not.toHaveBeenCalled()
})
it('retains a saved but unsupported Fast choice until the user switches back to the Codex default', async () => {
  vi.mocked(runtimeModels).mockResolvedValue({ default_model: 'one', models: [{ id: 'one', label: 'One', fast_mode: false }] })
  const changed = vi.fn()
  await act(async () => root.render(<PanelProvider t={t} loadState={false}>
    <AgentRuntimeModel runtime="codex_app_server" model="one" serviceTier="priority" onServiceTierChange={changed} onChange={() => {}} />
  </PanelProvider>)); await flush()
  await click('重试模型目录')
  expect(speed().value).toBe('priority')
  expect(speed().options[2]!.disabled).toBe(true)
  expect(document.querySelector('.fc-codex-speed.is-fast')).toBeNull()
  expect(changed).not.toHaveBeenCalled()
  await selectValue(speed(), '')
  expect(changed).toHaveBeenCalledWith('')
})
it.each(['claude_cli', 'antigravity_cli', 'dsh'] as const)('automatically loads %s effort choices when connecting a model', async runtime => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage asAgents /></PanelProvider>)); await flush()
  await click('新建子 Agent')
  const runtimeSelect = document.querySelector<HTMLSelectElement>('.fc-editor-fields select:has(option[value=provider_api])')!
  await act(async () => { runtimeSelect.value = runtime; runtimeSelect.dispatchEvent(new Event('change', { bubbles: true })) }); await flush()
  await type('成员名称', '新接入模型'); await type('模型', 'cli-other')
  const effort = () => document.querySelector<HTMLSelectElement>('[aria-label="模型思考强度"]')!
  await vi.waitFor(() => expect([...effort().options].map(option => option.value)).toEqual(['', 'ultra']))
  await act(async () => { effort().value = 'ultra'; effort().dispatchEvent(new Event('change', { bubbles: true })) })
  await click('创建子 Agent')
  expect((await host.request('GET', 'agent-profiles')).body.find((agent: { name: string }) => agent.name === '新接入模型')).toMatchObject({ runtime, model: 'cli-other', reasoning_effort: 'ultra' })
})
it('distinguishes unsupported effort from unknown model capabilities', async () => {
  vi.mocked(runtimeModels).mockResolvedValue({ models: [{ id: 'fixed', label: 'Fixed', reasoning_status: 'unsupported' }, { id: 'unknown', label: 'Unknown', reasoning_status: 'unknown' }], default_model: 'fixed' })
  const show = async (model: string) => { await act(async () => root.render(<PanelProvider t={t} loadState={false}><AgentRuntimeModel runtime="claude_cli" model={model} onChange={() => {}} /></PanelProvider>)); await flush() }
  await show('fixed'); await click('重试模型目录'); expect(contents()).toContain('当前模型不支持调节')
  await show('unknown'); expect(contents()).toContain('尚未查询到可选强度')
  expect(document.querySelector<HTMLSelectElement>('[aria-label="模型思考强度"]')!.disabled).toBe(true)
})
it('queries the unsaved runtime, ignores stale catalogs and preserves an unlisted saved model with its inherited default', async () => {
  let codex!: (value: any) => void, dsh!: (value: any) => void
  vi.mocked(runtimeModels).mockImplementation(id => new Promise(resolve => { if (id === 'codex_app_server') codex = resolve; else dsh = resolve }))
  const show = async (runtime: 'codex_app_server' | 'dsh') => {
    await act(async () => root.render(<PanelProvider t={t} loadState={false}><AgentRuntimeModel runtime={runtime} model="saved-but-removed" onChange={() => {}} /></PanelProvider>))
    await flush()
  }
  await show('codex_app_server'); expect(runtimeModels).not.toHaveBeenCalled()
  await click('重试模型目录'); expect(contents()).toContain('正在加载')
  await show('dsh')
  await act(async () => dsh({ models: [{ id: 'dsh-only', label: 'DSH own catalog' }], default_model: 'dsh-inherited' })); await flush()
  expect(contents()).toContain('DSH own catalog'); expect(contents()).toContain('继承默认 · dsh-inherited')
  await act(async () => codex({ models: [{ id: 'codex-only', label: 'late Codex catalog' }], default_model: 'codex-default' })); await flush()
  expect(contents()).not.toContain('late Codex catalog')
  expect(contents()).toContain('saved-but-removed · 未在当前目录中')
  expect(document.querySelector<HTMLSelectElement>('[aria-label="Agent 模型"]')!.value).toBe('saved-but-removed')
  expect(host.store.cluster.groups.list()).toHaveLength(0)
})
it('shows a failed form catalog and retries an empty catalog without deleting the model', async () => {
  vi.mocked(runtimeModels).mockRejectedValue(new Error('private failure'))
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><AgentRuntimeModel runtime="antigravity_cli" model="legacy" onChange={() => {}} /></PanelProvider>)); await flush()
  await click('重试模型目录')
  expect(contents()).toContain('模型目录读取失败')
  vi.mocked(runtimeModels).mockResolvedValue({ models: [], default_model: 'agy-default' })
  await click('重试模型目录')
  expect(contents()).toContain('空模型列表'); expect(contents()).toContain('agy-default')
  expect(document.querySelector<HTMLSelectElement>('[aria-label="Agent 模型"]')!.value).toBe('legacy')
})
it('keeps cached models and effort on reopen after 24 hours and refreshes only on request', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
  const show = async (visible: boolean) => {
    await act(async () => root.render(<PanelProvider t={t} loadState={false}>{visible && <AgentRuntimeModel runtime="codex_app_server" model="cli-default" reasoningEffort="high" onChange={() => {}} />}</PanelProvider>))
    await flush()
  }
  await show(true)
  await click('重试模型目录')
  expect(contents()).toContain('CLI Default')
  await show(false)
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 60 * 60 * 1000 + 1)
  let finish!: (value: any) => void
  vi.mocked(runtimeModels).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  try {
    await show(true)
    expect(contents()).toContain('CLI Default'); expect(contents()).not.toContain('正在更新模型列表')
    expect(contents()).not.toContain('思考强度未读取')
    expect(document.querySelector<HTMLSelectElement>('[aria-label="模型思考强度"]')!.value).toBe('high')
    expect(runtimeModels).toHaveBeenCalledTimes(1)
    await click('重试模型目录')
    expect(contents()).toContain('正在更新模型列表')
    await act(async () => finish({ models: [{ id: 'cli-default', label: 'Updated catalog' }], default_model: 'cli-default' })); await flush()
    expect(contents()).toContain('Updated catalog'); expect(contents()).not.toContain('正在更新模型列表')
  } finally { now.mockRestore() }
})
it('shares simultaneous form reads and reuses the server cache when another Agent opens', async () => {
  vi.mocked(runtimeModels).mockClear()
  const fetch = vi.spyOn(globalThis, 'fetch')
  let finish!: (value: any) => void
  vi.mocked(runtimeModels).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const show = async (count: number) => {
    await act(async () => root.render(<PanelProvider t={t} loadState={false}>{Array.from({ length: count }, (_, index) =>
      <AgentRuntimeModel key={index} runtime="codex_app_server" model="cli-default" onChange={() => {}} />)}</PanelProvider>))
    await flush()
  }
  await show(2)
  expect(runtimeModels).not.toHaveBeenCalled()
  await act(async () => { for (const select of document.querySelectorAll('[aria-label="Agent 模型"]')) select.dispatchEvent(new Event('pointerdown', { bubbles: true })) }); await flush()
  expect(runtimeModels).toHaveBeenCalledTimes(1)
  await act(async () => finish({ models: [{ id: 'cli-default', label: 'Shared catalog' }], default_model: 'cli-default' })); await flush()
  await show(0); await show(1)
  expect(contents()).toContain('Shared catalog'); expect(runtimeModels).toHaveBeenCalledTimes(1)
})
it('retains the last successful list during manual refresh and failure, then replaces it after a retry', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><AgentRuntimeModel runtime="codex_app_server" model="cli-default" onChange={() => {}} /></PanelProvider>)); await flush()
  await click('重试模型目录')
  let fail!: (error: Error) => void
  vi.mocked(runtimeModels).mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject }))
  await click('重试模型目录')
  expect(contents()).toContain('CLI Default'); expect(contents()).toContain('正在更新模型列表')
  expect(String(fetch.mock.calls.at(-1)![0])).toContain('refresh=1')
  await act(async () => fail(new Error('offline'))); await flush()
  expect(contents()).toContain('上次读取结果'); expect(contents()).toContain('CLI Default')
  expect(document.querySelector<HTMLSelectElement>('[aria-label="模型思考强度"]')!.disabled).toBe(true)
  vi.mocked(runtimeModels).mockResolvedValueOnce({ models: [{ id: 'cli-default', label: 'Restored catalog' }], default_model: 'cli-default' })
  await click('重试模型目录')
  expect(contents()).toContain('Restored catalog'); expect(contents()).not.toContain('上次读取结果')
})
it('installs a shared Skill, saves independent agent selections, and removes references when uninstalled', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage asAgents /></PanelProvider>)); await flush()
  await click('Skill'); await click('安装 Skill')
  await type('项目 Skill 名称', '项目核对'); await type('项目 Skill 描述', '核对来源'); await type('项目 Skill 正文', '保留原始数值')
  await click('确认安装 Skill')
  expect(contents()).toContain('已安装 项目核对')
  const library = (await host.request('GET', 'project-skills')).body
  const skill = library.items.find((item: { name: string }) => item.name === '项目核对')
  await click('Agent 配置')
  async function openAgent(id: string) {
    const toggle = [...document.querySelectorAll<HTMLButtonElement>('.fc-role-grid .fc-profile-toggle')].find(item => item.getAttribute('aria-controls') === `agent-${id}`)!
    await act(async () => toggle.click()); await flush()
  }
  const choice = () => [...document.querySelectorAll<HTMLInputElement>('.fc-skill-choice input')].find(input => input.closest('label')?.textContent?.includes('项目核对'))!
  await openAgent('researcher'); expect(choice().checked).toBe(false)
  await act(async () => choice().click()); await click('保存 Agent 配置'); await click('收起')
  await openAgent('analyst'); expect(choice().checked).toBe(false); await click('收起')
  await openAgent('researcher'); expect(choice().checked).toBe(true); await click('收起')
  const agents = (await host.request('GET', 'agent-profiles')).body
  expect(agents.find((agent: { id: string }) => agent.id === 'researcher').skill_ids).toEqual([skill.id])
  await click('Skill')
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="卸载 Skill 项目核对"]')!.click())
  expect(contents()).toContain('取消所有 Agent 对它的启用')
  await click('保留 Skill')
  expect((await host.request('GET', 'project-skills')).body.items).toHaveLength(3)
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="卸载 Skill 项目核对"]')!.click())
  await click('确认卸载 Skill')
  expect((await host.request('GET', 'project-skills')).body.items).toHaveLength(2)
  expect((await host.request('GET', 'agent-profiles')).body.find((agent: { id: string }) => agent.id === 'researcher').skill_ids).toEqual([])
  expect(contents()).toContain('已卸载 项目核对')
})

it('imports a SKILL.md file into a reviewable installation form and reports invalid files', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage asAgents /></PanelProvider>)); await flush()
  await click('Skill'); await click('安装 Skill')
  const upload = document.querySelector<HTMLInputElement>('input[type="file"]')!
  async function file(text: string) {
    Object.defineProperty(upload, 'files', { configurable: true, value: [new File([text], 'SKILL.md', { type: 'text/markdown' })] })
    await act(async () => upload.dispatchEvent(new Event('change', { bubbles: true })))
  }
  await file('invalid')
  await vi.waitFor(() => expect(contents()).toContain('需要 YAML 头部'))
  await file('---\nname: imported-check\ndescription: Read original data\n---\nKeep null values.')
  await vi.waitFor(() => expect([...document.querySelectorAll<HTMLInputElement>('input')].some(input => input.value === 'imported-check')).toBe(true))
  expect((await host.request('GET', 'project-skills')).body.items).toHaveLength(2)
  await click('确认安装 Skill')
  expect((await host.request('GET', 'project-skills')).body.items.find((item: { name: string }) => item.name === 'imported-check')).toMatchObject({ content: 'Keep null values.', description: 'Read original data' })
})

it('keeps explicit reachability checks in the shared group chat and reopens their history', async () => {
  await act(async () => { root.render(<PanelProvider t={t} loadState={false}><WorkspacePage /></PanelProvider>) }); await flush()
  expect(contents()).toContain('我们聊些什么？')
  expect(document.querySelector('.fc-command-suggestions')).toBeNull()
  await act(async () => {
    const input = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '自检')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')?.value).toBe('自检')
  await click('发送')
  await vi.waitFor(() => expect(contents()).toContain('可达性检查已结束'))
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('独立会话已返回有效身份回执')
  expect(host.store.cluster.groups.list()).toHaveLength(1)
  // The new-chat control lives in the workbench sidebar; remount its child here to model that navigation.
  await act(async () => { root.render(<PanelProvider t={t} loadState={false}><WorkspacePage key="new-chat" /></PanelProvider>) }); await flush()
  expect(document.querySelectorAll('.fc-recent-commands li')).toHaveLength(1)
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-recent-commands li button')!.click())
  await vi.waitFor(() => expect(contents()).toContain('可达性检查已结束'))
  expect(host.store.cluster.groups.list()).toHaveLength(1)
})

it('keeps team editing in global Agents and removes it from the task center and inbox', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><ClusterPage inbox /></PanelProvider>)); await flush()
  expect(document.querySelector('[aria-label="Agent 团队配置"]')).toBeNull()
  await render()
  expect(document.querySelector('[aria-label="Agent 团队配置"]')).toBeNull()
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage asAgents /></PanelProvider>)); await flush()
  expect(document.querySelector('[aria-label="Agent 团队配置"]')).toBeTruthy()
})

it('groups collapsible project modules, filters their tasks, and keeps Agents and settings global', async () => {
  host.store.cluster.projects.add({ id: 'second', name: '项目乙', owner: 'local-owner', created_at: new Date().toISOString() })
  const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  host.engine.createTaskGroup({ title: '甲项目独有任务', goal: '甲数据', project_id: 'fixture-project' }, identity())
  host.engine.createTaskGroup({ title: '乙项目独有任务', goal: '乙数据', project_id: 'second' }, identity())
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><ProjectWorkbench /></PanelProvider>)); await flush()
  expect(document.querySelectorAll('.fc-nav-project')).toHaveLength(2)
  expect(document.querySelectorAll('.fc-nav-project[open]')).toHaveLength(0)
  expect(document.querySelectorAll('.fc-nav-projects .fc-nav-project-children .fc-nav-project')).toHaveLength(2)
  expect(document.querySelector('[aria-label="功能导航"]')!.textContent).not.toContain('Agent 对话')
  expect(document.querySelector('nav')!.textContent).not.toContain('未归属任务与历史')
  expect(document.querySelectorAll('.fc-nav-project .fc-nav-modules button')).toHaveLength(6)
  expect(document.querySelectorAll('.fc-nav-modules [aria-label$="会议室"]')).toHaveLength(2)
  expect(document.querySelectorAll('.fc-nav-modules [aria-label$="待处理事项"]')).toHaveLength(0)
  expect(document.querySelectorAll('.fc-nav-modules [aria-label$="执行环境"]')).toHaveLength(0)
  expect(document.querySelectorAll('.fc-nav-modules [aria-label$="Agents"]')).toHaveLength(0)
  const select = async (label: string) => { await act(async () => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click()); await flush() }
  await select('测试项目 · 任务中心')
  expect(document.querySelector('main')!.textContent).toContain('甲项目独有任务')
  expect(document.querySelector('main')!.textContent).not.toContain('乙项目独有任务')
  await select('项目乙 · 任务中心')
  expect(document.querySelector('main')!.textContent).toContain('乙项目独有任务')
  expect(document.querySelector('main')!.textContent).not.toContain('甲项目独有任务')
  const projectsToggle = document.querySelector<HTMLButtonElement>('[aria-label="折叠项目工作空间"]')!
  const projectsList = document.querySelector<HTMLElement>('#fc-projects-list')!
  expect(projectsToggle.getAttribute('aria-expanded')).toBe('true'); expect(projectsList.hidden).toBe(false)
  await act(async () => projectsToggle.click())
  expect(projectsList.hidden).toBe(true)
  expect(document.querySelector<HTMLButtonElement>('[aria-label="展开项目工作空间"]')?.getAttribute('aria-expanded')).toBe('false')
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="展开项目工作空间"]')!.click())
  expect(projectsList.hidden).toBe(false)
  const recentsToggle = document.querySelector<HTMLButtonElement>('[aria-label="折叠最近对话"]')!
  const recentsList = document.querySelector<HTMLElement>('#fc-recents-list')!
  expect(recentsToggle.getAttribute('aria-expanded')).toBe('true'); expect(recentsList.hidden).toBe(false)
  await act(async () => recentsToggle.click())
  expect(recentsList.hidden).toBe(true)
  expect(document.querySelector<HTMLButtonElement>('[aria-label="展开最近对话"]')?.getAttribute('aria-expanded')).toBe('false')
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="展开最近对话"]')!.click())
  expect(recentsList.hidden).toBe(false)
  const folder = document.querySelector<HTMLDetailsElement>('.fc-nav-project')!
  await act(async () => folder.querySelector<HTMLElement>('summary')!.click()); expect(folder.open).toBe(true)
  await act(async () => folder.querySelector<HTMLElement>('summary')!.click()); expect(folder.open).toBe(false)
  await click('Agents')
  expect(document.querySelector('main')!.textContent).toContain('Codex App Server')
  expect(document.querySelector('[aria-label="Agent 团队配置"]')).toBeTruthy()
  await select('项目乙 · 运行时')
  expect(document.querySelector('main')!.textContent).toContain('乙项目独有任务')
  expect(document.querySelector('main')!.textContent).not.toContain('甲项目独有任务')
})

it('assigns an unassigned legacy task to a user-selected project from its detail page', async () => {
  const created = host.engine.createTaskGroup({ title: '旧任务', goal: '原始目标保留' }, { actor: 'local-owner', idempotency_key: 'legacy-ui' })
  await render(created.task.id)
  expect(contents()).toContain('所属项目：未指定')
  await click('确认项目归属')
  await vi.waitFor(() => expect(contents()).toContain('所属项目：测试项目'))
  expect(host.store.cluster.groups.get(created.task.id)?.project_id).toBe('fixture-project')
  expect(host.store.memory.entries.list(created.task.id).map(entry => entry.content)).toContain('原始目标保留')
})
it('keeps management destinations in the narrow rail and opens both navigation columns together on compact screens', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><ProjectWorkbench /></PanelProvider>)); await flush()
  const rail = document.querySelector<HTMLElement>('[aria-label="功能导航"]')!
  const history = document.querySelector<HTMLElement>('[aria-label="主要导航"]')!
  expect(history.textContent).toContain('项目工作空间'); expect(history.textContent).toContain('最近对话')
  for (const name of ['Agents', '已删除项目', '设置']) {
    expect(rail.querySelector(`button[aria-label="${name}"]`)?.getAttribute('title')).toBe(name)
    expect(history.querySelector(`button[aria-label="${name}"]`)).toBeNull()
  }
  expect(rail.querySelector('[aria-label="查看模型用量、额度与余额"]')).toBeTruthy()
  expect(history.querySelector('.fc-usage')).toBeNull()
  const recent = history.querySelector('.fc-nav-recents')!, note = history.querySelector('.fc-nav-bottom')!
  expect(note.textContent).toBe('我怎么可能成为你的AGENT？不行不行！（不是不可能？！）')
  expect(recent.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(rail.textContent).not.toContain('我怎么可能成为')
  expect(note.querySelector('.fc-sr-only')).toBeNull()
  const toggle = document.querySelector<HTMLButtonElement>('[aria-label="切换导航"]')!
  await act(async () => toggle.click())
  expect(rail.classList.contains('is-open')).toBe(true); expect(history.classList.contains('is-open')).toBe(true)
  await click('设置')
  for (const name of ['外观', '应用更新', '未发送附件', '工作流操作权限', '辅助模型', 'QQ 机器人', '网络代理', '局域网通信']) {
    expect(document.querySelector(`main button[aria-label="${name}"]`)).toBeTruthy()
  }
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(document.querySelector('main')?.textContent).not.toContain('保存设置')
  expect(rail.querySelector('[aria-label="设置"]')?.getAttribute('aria-current')).toBe('page')
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(rail.classList.contains('is-open')).toBe(false); expect(history.classList.contains('is-open')).toBe(false)
  await click('已删除项目'); expect(document.querySelector('main')?.textContent).toContain('暂无已删除项目')
  await click('新聊天'); expect(document.querySelector('main')?.textContent).toContain('我们聊些什么？')
})
it('opens ordinary chat with zero projects and sends without a project selector', async () => {
  host.close(); host = clusterHost(undefined, false)
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><ProjectWorkbench /></PanelProvider>)); await flush()
  expect(document.querySelector('.fc-composer')).toBeTruthy()
  expect(document.querySelector('.fc-composer [aria-label="所属项目"]')).toBeNull()
  await act(async () => {
    const input = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '没有项目也能普通对话')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click('发送')
  await vi.waitFor(() => expect(contents()).toContain('你好，已收到你的消息。'))
  const chat = host.orchestrator.conversations.list('local-owner')[0]!
  expect(chat.project_id).toBeUndefined(); expect(chat).not.toHaveProperty('stage')
  expect(host.store.cluster.groups.list()).toEqual([])
  expect((await host.request('GET', 'projects')).body).toEqual([])
})

it('keeps ordinary chat outside existing projects and filters its recent conversation list', async () => {
  host.engine.createTaskGroup({ project_id: 'fixture-project', title: '项目内的私有任务', goal: '不要自动显示在普通对话' }, { actor: 'local-owner', idempotency_key: 'scoped-chat' })
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><ProjectWorkbench /></PanelProvider>)); await flush()
  expect(document.querySelector('main')!.textContent).not.toContain('项目内的私有任务')
  await act(async () => {
    const input = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '独立普通对话')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click('发送'); await vi.waitFor(() => expect(contents()).toContain('你好，已收到你的消息。'))
  expect(host.store.cluster.groups.list().find(task => task.goal === '独立普通对话')?.project_id).toBeUndefined()
})
async function openGlobalDraftWithProject() {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><WorkspacePage /></PanelProvider>)); await flush()
  await click('项目'); await click('测试项目')
  expect(document.querySelector('[aria-label="所属项目"]')?.textContent).toBe('测试项目')
}
it('searches and switches the composer project without losing its draft, and submits to that project', async () => {
  host.store.cluster.projects.add({ id: 'second', name: '项目乙', owner: 'local-owner', created_at: new Date().toISOString() })
  await openGlobalDraftWithProject()
  const field = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '项目内的普通指令')
    field.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector<HTMLButtonElement>('.fc-project-context > button')!.click()
  }); await flush()
  const search = document.querySelector<HTMLInputElement>('[aria-label="搜索项目"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, '乙')
    search.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(document.querySelector('.fc-project-menu-list')!.textContent).not.toContain('测试项目')
  await click('项目乙')
  expect(field.value).toBe('项目内的普通指令')
  expect(document.querySelector('.fc-project-context > button')!.textContent).toBe('项目乙')
  await click('发送')
  await vi.waitFor(() => expect(contents()).toContain('你好，已收到你的消息。'))
  expect(host.orchestrator.conversations.list('local-owner')[0]?.project_id).toBe('second')
  expect(host.store.cluster.groups.list()).toEqual([])
})
it('clears the composer project explicitly and sends outside projects while preserving the draft', async () => {
  await openGlobalDraftWithProject()
  await act(async () => document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.click())
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-project-context > button')!.click()); await flush()
  expect(document.querySelector<HTMLButtonElement>('.fc-project-menu-list button')!.getAttribute('aria-pressed')).toBe('true')
  await click('不在项目中工作')
  expect(document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.checked).toBe(false)
  await act(async () => {
    const field = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '项目外的消息')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click('发送')
  await vi.waitFor(() => expect(contents()).toContain('你好，已收到你的消息。'))
  expect(host.orchestrator.conversations.list('local-owner')[0]?.project_id).toBeUndefined()
  expect(host.store.cluster.groups.list()).toEqual([])
})
it('creates a project from the composer menu and keeps the instruction draft', async () => {
  await openGlobalDraftWithProject()
  const field = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '新项目的目标')
    field.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector<HTMLButtonElement>('.fc-project-context > button')!.click()
  }); await flush()
  await click('新建项目'); await type('项目名称', '输入框项目'); await chooseProjectFolder(); await click('创建项目')
  expect(field.value).toBe('新项目的目标')
  expect(document.querySelector('.fc-project-context > button')!.textContent).toBe('输入框项目')
  expect(host.store.cluster.groups.list()).toEqual([])
})
it('shows full project controls on new chat, hides them in started ordinary chat until planning setup, and closes the project menu with Escape or an outside click', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><WorkspacePage /></PanelProvider>)); await flush()
  expect(document.querySelector('[aria-label="所属项目"]')).toBeTruthy()
  expect(document.querySelector<HTMLButtonElement>('[aria-label="执行环境"]')?.disabled).toBe(true)
  const trigger = document.querySelector<HTMLButtonElement>('.fc-project-context > button')!
  await act(async () => trigger.click()); await flush()
  await act(async () => document.querySelector<HTMLInputElement>('[aria-label="搜索项目"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  await act(async () => trigger.click()); await flush()
  await act(async () => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })))
  expect(document.querySelector('.fc-project-menu')).toBeNull()
  await act(async () => {
    const field = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '开始普通对话')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click('发送')
  await vi.waitFor(() => expect(contents()).toContain('你好，已收到你的消息。'))
  expect(document.querySelector('[aria-label="所属项目"]')).toBeNull()
  expect(document.querySelector('[aria-label="执行环境"]')).toBeNull()
  await act(async () => document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.click()); await flush()
  expect(document.querySelector('.fc-plan-setup-dialog')?.textContent).toContain('项目归属')
  expect(document.querySelector('.fc-plan-setup-dialog')?.textContent).toContain('执行环境')
  expect(button('开启规划模式').disabled).toBe(true)
  await click('取消')
  expect(document.querySelector('.fc-plan-setup-dialog')).toBeNull()
  expect(document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.checked).toBe(false)
  expect(document.querySelector('[aria-label="所属项目"]')).toBeNull()
  await act(async () => document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.click()); await flush()
  await act(async () => { const control = document.querySelector<HTMLSelectElement>('select[aria-label="规划所属项目"]')!; control.value = 'fixture-project'; control.dispatchEvent(new Event('change', { bubbles: true })) }); await flush()
  await vi.waitFor(() => expect(button('开启规划模式').disabled).toBe(false))
  await click('开启规划模式')
  expect(document.querySelector('.fc-plan-setup-dialog')).toBeNull()
  expect(document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.checked).toBe(true)
  expect(document.querySelector('.fc-project-context > button')!.textContent).toBe('测试项目')
  expect(button('发送').disabled).toBe(true)
  await act(async () => document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.click()); await flush()
  expect(document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.checked).toBe(false)
  expect(document.querySelector('[aria-label="所属项目"]')).toBeNull()
  expect(document.querySelector('[aria-label="执行环境"]')).toBeNull()
})

it('creates and deletes a project from navigation, supports cancelling, and keeps task records in deleted projects', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><ProjectWorkbench /></PanelProvider>)); await flush()
  await click('新建项目'); await type('项目名称', '可删除项目'); await chooseProjectFolder(); await click('创建项目')
  const project = host.store.cluster.projects.list().find(project => project.name === '可删除项目')!
  expect(project).toBeTruthy()
  expect(document.querySelector('[aria-label="可删除项目工作空间"]')?.closest('.fc-nav-project-children')).toBeTruthy()
  host.engine.createTaskGroup({ project_id: project.id, title: '删除后保留的任务记录', goal: '3 行缺少单位' }, { actor: 'local-owner', idempotency_key: 'archive-ui' })
  const removeBtn = document.querySelector<HTMLButtonElement>('[aria-label="删除项目 可删除项目"]')!
  expect(removeBtn.closest('summary')).toBeTruthy()
  expect(removeBtn.textContent?.trim()).toBe('')
  const remove = async () => { await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="删除项目 可删除项目"]')!.click()); await flush() }
  await remove(); expect(document.querySelector('[role="dialog"]')?.textContent).toContain('任务和记忆保留')
  await click('取消'); expect(host.store.cluster.projects.get(project.id)?.deleted_at).toBeUndefined()
  await remove(); await click('确认删除项目')
  await vi.waitFor(() => expect(document.querySelector('[aria-label="可删除项目工作空间"]')).toBeNull())
  expect(document.querySelector('.fc-composer')).toBeTruthy()
  await click('已删除项目'); await click('可删除项目 · 查看记录')
  await vi.waitFor(() => expect(document.querySelector('main')!.textContent).toContain('删除后保留的任务记录'))
  expect(document.querySelector('main')!.textContent).not.toContain('新任务')
})
it('opens the reference-style project dialog without inline fields and saves nothing when dismissed', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><ProjectWorkbench /></PanelProvider>)); await flush()
  await click('新建项目')
  expect(document.querySelector('.fc-project-dialog')).toBeTruthy()
  expect(document.querySelector('.fc-nav-create')).toBeNull()
  expect(contents()).toContain('源文件夹'); expect(contents()).toContain('仅限项目的记忆')
  expect(button('创建项目').disabled).toBe(true)
  await type('项目名称', '取消创建')
  expect(button('创建项目').disabled).toBe(true)
  await chooseProjectFolder()
  expect(button('创建项目').disabled).toBe(false)
  expect(host.store.cluster.projects.list()).toHaveLength(1)
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))); await flush()
  expect(document.querySelector('.fc-project-dialog')).toBeNull()
  expect(host.store.cluster.projects.list()).toHaveLength(1)
})
it('opens Documents, creates a child in the browsed folder and only saves the project after confirmation', async () => {
  const parent = mkdtempSync(join(realpathSync(process.cwd()), 'project-picker-'))
  try {
    mkdirSync(join(parent, '已存在'))
    await act(async () => root.render(<PanelProvider t={t} loadState={false}><ProjectWorkbench /></PanelProvider>)); await flush()
    await click('新建项目')
    await act(async () => document.querySelector<HTMLButtonElement>('.fc-project-add')!.click()); await flush()
    const location = () => document.querySelector<HTMLInputElement>('[aria-label="文件夹路径"]')!.value
    expect(location()).toBe(realpathSync(documentsDirectory()))
    expect(button('选择此文件夹').disabled).toBe(true)
    expect(button('新建文件夹').disabled).toBe(false)
    await click('此电脑')
    expect(button('新建文件夹').disabled).toBe(true)
    await fillFolderInput('文件夹路径', parent)
    await click('前往')
    expect(location()).toBe(parent)
    await fillFolderInput('文件夹路径', join(parent, '已存在'))
    expect(button('新建文件夹').disabled).toBe(true)
    await fillFolderInput('文件夹路径', parent)
    await click('新建文件夹')
    expect(button('选择此文件夹').disabled).toBe(true)
    expect(button('创建').disabled).toBe(true)
    await fillFolderInput('新文件夹名称', '取消目录')
    await click('取消')
    expect(readdirSync(parent)).toEqual(['已存在'])
    await click('新建文件夹')
    await fillFolderInput('新文件夹名称', '已存在')
    await click('创建')
    expect(document.querySelector('.fc-folder-browser [role="alert"]')?.textContent).toContain('同名')
    expect(location()).toBe(parent)
    const name = '新项目 02', path = join(parent, name)
    await fillFolderInput('新文件夹名称', name)
    await click('创建')
    expect(location()).toBe(path)
    expect(readdirSync(path)).toEqual([])
    // A click must not turn its own button into the next form's submitter in the browser.
    const select = button('选择此文件夹')
    await click('选择此文件夹')
    expect(select.form).toBeNull()
    expect(document.querySelector<HTMLInputElement>('.fc-project-form input')!.value).toBe(name)
    expect(host.store.cluster.projects.list()).toHaveLength(1)
    await click('更换')
    expect(location()).toBe(path)
    await click('选择此文件夹')
    await click('创建项目')
    expect(host.store.cluster.projects.list()).toContainEqual(expect.objectContaining({ name, working_directory: path }))
  } finally { rmSync(parent, { recursive: true, force: true }) }
})
it('uses the same project dialog in planning and keeps the task draft when its nested dialog is dismissed', async () => {
  await render(); await click('新任务'); await type('目标与验收要求', '保留此目标')
  await act(async () => document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.click()); await flush()
  expect(document.querySelector('#fc-new-task .fc-project-picker input')).toBeNull()
  await click('新建项目')
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2)
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))); await flush()
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  expect(document.querySelector<HTMLTextAreaElement>('#fc-new-task textarea')!.value).toBe('保留此目标')
  expect(document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.checked).toBe(true)
})
it('shows frozen master-proposed settings and starts with one confirmation without a settings form', async () => {
  host.close(); host = clusterHost({ run: async () => ({ thread_id: 'settings-ui', turn_id: 'settings-turn', output: { title: '自动设定项目任务',
    steps: [{ id: 'one', role: 'analyst', title: '核对输入', acceptance: '核对完整', depends_on: [] }],
    execution: { runtime: 'agent_profiles', working_directory: process.cwd(), tools: ['native-read-only'], network_access: false, external_data: '本项目资料', max_workers: 2 } } }) })
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get('fixture-project')!, working_directory: process.cwd() })
  const created = await host.request('POST', 'task-groups', { goal: '安排核对', project_id: 'fixture-project', mode: 'plan' }, { 'idempotency-key': 'proposal-ui' })
  await vi.waitFor(() => expect(host.store.cluster.groups.get(created.body.task.id)?.stage).toBe('awaiting_plan_approval'))
  await render(created.body.task.id)
  expect(contents()).toContain('执行范围')
  expect(contents()).toContain(process.cwd())
  await click('审阅并确认'); await click('确认计划并开始执行')
  await vi.waitFor(() => expect(contents()).toContain('等待处理'))
  expect(document.querySelector('.fc-form [type="number"]')).toBeNull()
  expect(contents()).not.toContain('保存范围并审阅')
  expect(host.store.cluster.approvals.list(created.body.task.id)).toHaveLength(2)
  expect(host.store.cluster.groups.get(created.body.task.id)?.grant_id).toBeTruthy()
})
it('restores a project in place, refreshes both lists and reopens its original task history', async () => {
  const id = 'fixture-project'
  const { task } = host.engine.createTaskGroup({ title: '恢复后保留的任务', goal: '保留历史记录', project_id: id }, { actor: LOCAL_OWNER, idempotency_key: 'restore-ui-task' })
  expect((await host.request('DELETE', 'projects/' + id, { expected_version: 1 }, { 'idempotency-key': 'archive-ui-restore' })).status).toBe(200)
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><ProjectWorkbench /></PanelProvider>)); await flush()
  expect(document.querySelector('[aria-label="测试项目工作空间"]')).toBeNull()
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="折叠项目工作空间"]')!.click())
  await click('已删除项目')
  expect(button('恢复项目').getAttribute('aria-label')).toBe('恢复项目 测试项目')
  await click('恢复项目')
  expect(document.querySelector('main')?.textContent).toContain('已将“测试项目”恢复到项目工作空间。')
  expect(document.querySelector('main')?.textContent).toContain('暂无已删除项目。')
  expect(document.querySelector('.fc-deleted-project-row')).toBeNull()
  expect(document.querySelector('#fc-projects-list[hidden]')).toBeNull()
  expect(document.querySelector('[aria-label="测试项目工作空间"]')).toBeTruthy()
  expect(host.store.cluster.projects.get(id)).toMatchObject({ version: 3, name: '测试项目' })
  expect(host.store.cluster.groups.get(task.id)).toEqual(task)
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="测试项目 · 任务中心"]')!.click()); await flush()
  expect(document.querySelector('main')?.textContent).toContain('恢复后保留的任务')
})
it('keeps same-name projects separate and allows cancelling or choosing a new name during restore', async () => {
  expect((await host.request('DELETE', 'projects/fixture-project', { expected_version: 1 }, { 'idempotency-key': 'archive-ui-conflict' })).status).toBe(200)
  const other = await host.request('POST', 'projects', { name: '测试项目' }, { 'idempotency-key': 'create-ui-conflict' })
  expect(other.status).toBe(200)
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><ProjectWorkbench /></PanelProvider>)); await flush()
  await click('已删除项目'); await click('恢复项目')
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('已有同名项目')
  expect(button('确认恢复').disabled).toBe(true)
  await type('恢复后的项目名称', '   '); expect(button('确认恢复').disabled).toBe(true)
  await click('取消')
  expect(host.store.cluster.projects.get('fixture-project')?.deleted_at).toBeTruthy()
  await click('恢复项目'); await type('恢复后的项目名称', ' 历史测试项目 '); await click('确认恢复')
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(document.querySelector('[aria-label="测试项目工作空间"]')).toBeTruthy()
  expect(document.querySelector('[aria-label="历史测试项目工作空间"]')).toBeTruthy()
  expect(host.store.cluster.projects.get('fixture-project')).toMatchObject({ version: 3, name: '历史测试项目' })
  expect(host.store.cluster.projects.get(other.body.id)).toEqual(other.body)
})
it('refreshes both lists without prompting for a new name when another window already restored the project', async () => {
  expect((await host.request('DELETE', 'projects/fixture-project', { expected_version: 1 }, { 'idempotency-key': 'archive-ui-race' })).status).toBe(200)
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><ProjectWorkbench /></PanelProvider>)); await flush()
  await click('已删除项目')
  expect((await host.request('POST', 'projects/fixture-project/restore', { expected_version: 2 }, { 'idempotency-key': 'restore-other-window' })).status).toBe(200)
  await click('恢复项目')
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('项目版本已变化')
  expect(document.querySelector('[aria-label="测试项目工作空间"]')).toBeTruthy()
  expect(document.querySelector('.fc-deleted-project-row')).toBeNull()
})
it('permanently deletes an archived project only after its exact name is entered, and supports cancelling', async () => {
  const d = host.engine.createTaskGroup({ title: '彻底删除的任务', goal: '彻底删除的原文', project_id: 'fixture-project' }, { actor: 'local-owner', idempotency_key: 'purge-ui-task' })
  expect((await host.request('DELETE', 'projects/fixture-project', { expected_version: 1 }, { 'idempotency-key': 'archive-ui-purge' })).status).toBe(200)
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><ProjectWorkbench /></PanelProvider>)); await flush()
  await click('已删除项目'); await click('彻底删除')
  expect(button('确认彻底删除').disabled).toBe(true)
  await type('输入项目名称以确认', '错误名称'); expect(button('确认彻底删除').disabled).toBe(true)
  await click('取消'); expect(host.store.cluster.groups.get(d.task.id)).toBeTruthy()
  await click('彻底删除'); await type('输入项目名称以确认', '测试项目')
  expect(button('确认彻底删除').disabled).toBe(false)
  await click('确认彻底删除')
  await vi.waitFor(() => expect(contents()).toContain('暂无已删除项目。'))
  expect(host.store.cluster.projects.get('fixture-project')).toBeUndefined()
  expect(host.store.cluster.groups.get(d.task.id)).toBeUndefined(); expect(host.store.memory.entries.list(d.task.id)).toEqual([])
})
it('defaults the composer to ordinary replies and retains the explicit planning control', async () => {
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><WorkspacePage /></PanelProvider>)); await flush()
  expect(document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.checked).toBe(false)
  await act(async () => {
    const input = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '你好')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await click('发送')
  await vi.waitFor(() => expect(contents()).toContain('你好，已收到你的消息。'))
  expect(document.querySelector('.fc-stage-track')).toBeNull()
  expect(host.store.cluster.groups.list()).toEqual([])
  await act(async () => { root.render(<PanelProvider t={t} loadState={false}><WorkspacePage key="new-chat" /></PanelProvider>) }); await flush()
  expect(button('规划一个新任务')).toBeUndefined()
  await act(async () => document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.click()); await flush()
  expect(document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.checked).toBe(false)
  expect(document.querySelector('.fc-plan-setup-dialog')).toBeTruthy()
})
it('never discovers models on mount, timers or visibility changes, and retains cached choices on remount', async () => {
  const show = async () => { await act(async () => root.render(<PanelProvider t={t} loadState={false}><AgentModelPicker disabled={false} onBusyChange={() => {}} /></PanelProvider>)); await flush() }
  await show()
  expect(runtimeModels).not.toHaveBeenCalled()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(120000); document.dispatchEvent(new Event('visibilitychange')) })
    expect(runtimeModels).not.toHaveBeenCalled()
    await act(async () => document.querySelector('[aria-label="当前 Agent 模型"]')!.dispatchEvent(new Event('pointerdown', { bubbles: true })))
    expect(runtimeModels).not.toHaveBeenCalled()
    expect(document.querySelector('[aria-label="刷新模型列表"]')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(120000); document.dispatchEvent(new Event('visibilitychange')) })
    expect(runtimeModels).not.toHaveBeenCalled()
  } finally { vi.useRealTimers() }
  await host.request('GET', 'agent-profiles/orchestrator/models?refresh=1')
  await act(async () => root.render(<div />)); await show()
  expect(document.querySelector<HTMLSelectElement>('[aria-label="当前 Agent 模型"]')!.options).toHaveLength(3)
  expect(runtimeModels).toHaveBeenCalledTimes(1)
})
it('shows the CLI model, saves only allowed choices and restores the selection on remount', async () => {
  const show = async () => {
    await act(async () => root.render(<PanelProvider t={t} loadState={false}><WorkspacePage /></PanelProvider>)); await flush()
  }
  await show()
  expect(runtimeModels).not.toHaveBeenCalled()
  expect(document.querySelector('[aria-label="刷新模型列表"]')).toBeNull()
  await host.request('GET', 'agent-profiles/orchestrator/models?refresh=1')
  await act(async () => root.render(<div />)); await show()
  const select = () => document.querySelector<HTMLSelectElement>('[aria-label="当前 Agent 模型"]')!
  await vi.waitFor(() => expect(select().disabled).toBe(false))
  expect(select().selectedOptions[0]!.textContent).toBe('CLI Default')
  expect([...select().options].map(option => option.value)).toEqual(['', 'cli-default', 'cli-other'])
  const effort = () => document.querySelector<HTMLSelectElement>('[aria-label="当前 Agent 思考强度"]')!
  expect([...effort().options].map(option => option.value)).toEqual(['', 'low', 'high'])
  await act(async () => { effort().value = 'high'; effort().dispatchEvent(new Event('change', { bubbles: true })) })
  await vi.waitFor(() => expect(effort().value).toBe('high'))
  expect((await host.request('GET', 'agent-profiles')).body.find((agent: { id: string }) => agent.id === 'orchestrator').reasoning_effort).toBe('high')
  await act(async () => { select().value = 'cli-other'; select().dispatchEvent(new Event('change', { bubbles: true })) })
  await vi.waitFor(() => expect(select().value).toBe('cli-other'))
  expect(effort().value).toBe(''); expect([...effort().options].map(option => option.value)).toEqual(['', 'ultra'])
  await act(async () => { effort().value = 'ultra'; effort().dispatchEvent(new Event('change', { bubbles: true })) })
  await vi.waitFor(() => expect(effort().value).toBe('ultra'))
  expect((await host.request('GET', 'agent-profiles')).body.find((agent: { id: string }) => agent.id === 'orchestrator').model).toBe('cli-other')
  await act(async () => root.render(<div />)); await show()
  await vi.waitFor(() => expect(select().value).toBe('cli-other'))
  expect(effort().value).toBe('ultra')
  expect(select().selectedOptions[0]!.textContent).toBe('CLI Other')
  expect(select().closest('.fc-composer-context-end')!.textContent).not.toContain('普通 Agent')
})
it('disables unavailable model choices, shows a retry and preserves legacy Skill data when saving the Agent', async () => {
  vi.mocked(runtimeModels).mockRejectedValue(new Error('offline'))
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><WorkspacePage /></PanelProvider>)); await flush()
  expect(document.querySelector<HTMLSelectElement>('[aria-label="当前 Agent 模型"]')!.disabled).toBe(true)
  expect(document.querySelector('[aria-label="刷新模型列表"]')).toBeNull()
  expect(contents()).toContain('Agents 设置')
  vi.mocked(runtimeModels).mockResolvedValue({ models: [{ id: 'restored', label: 'Restored' }], default_model: 'restored' })
  await host.request('GET', 'agent-profiles/orchestrator/models?refresh=1')
  await act(async () => root.render(<div />))
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><WorkspacePage /></PanelProvider>)); await flush()
  expect(document.querySelector<HTMLSelectElement>('[aria-label="当前 Agent 模型"]')!.disabled).toBe(false)
  const agent = (await host.request('GET', 'agent-profiles')).body.find((agent: { id: string }) => agent.id === 'researcher')
  const { id, version, ...fields } = agent
  const legacy = [{ id: 'legacy', name: '原有 Skill', content: '保留旧内容' }]
  await host.request('PUT', `agent-profiles/${id}`, { ...fields, skills: legacy, expected_version: version }, { 'idempotency-key': 'legacy-skill' })
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage asAgents /></PanelProvider>)); await flush()
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-controls="agent-researcher"]')!.click()); await flush()
  expect(contents()).not.toContain('Skill 配置')
  await type('AGENTS.md', '更新规则'); await click('保存 Agent 配置')
  expect((await host.request('GET', 'agent-profiles')).body.find((agent: { id: string }) => agent.id === id).skills).toEqual(legacy)
})
it('saves proxy and reserved LAN port in separate settings dialogs and restores both on remount', async () => {
  const renderSettings = async () => { await act(async () => root.render(<PanelProvider t={t} loadState={false}><HarnessSettingsPage /></PanelProvider>)); await flush() }
  async function open(name: string) {
    await act(async () => container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!.click()); await flush()
    const dialog = document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${name}"]`)!
    expect(dialog).toBeTruthy()
    return dialog
  }
  async function close() {
    await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-label="关闭"]')!.click()); await flush()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  }
  await renderSettings()
  const proxy = await open('网络代理')
  await act(async () => { const select = proxy.querySelector<HTMLSelectElement>('select[aria-label="代理方式"]')!; select.value = 'manual'; select.dispatchEvent(new Event('change', { bubbles: true })) })
  await type('代理地址', 'http://127.0.0.1:7890')
  await click('保存设置')
  expect(proxy.textContent).toContain('设置已保存')
  expect((await host.request('GET', 'harness-settings')).body).toMatchObject({ lan_port: 4179, proxy: { mode: 'manual', url: 'http://127.0.0.1:7890' } })
  await close()
  const lan = await open('局域网通信')
  await type('局域网通信端口', '45123')
  await click('保存设置')
  expect(lan.textContent).toContain('设置已保存')
  expect((await host.request('GET', 'harness-settings')).body).toMatchObject({ lan_port: 45123, proxy: { mode: 'manual', url: 'http://127.0.0.1:7890' } })
  await act(async () => root.render(<div />)); await renderSettings()
  expect((await open('局域网通信')).querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe('45123')
  await close()
  expect((await open('网络代理')).querySelector<HTMLInputElement>('input[type="url"]')!.value).toBe('http://127.0.0.1:7890')
  await close()
  const appearance = await open('外观')
  expect(appearance.querySelectorAll('input[type="radio"]')).toHaveLength(3)
  for (const label of ['跟随系统', '浅色', '深色']) expect(appearance.textContent).toContain(label)
})
it('shows real role receipts in Agents and changes task conversations without mixing messages', async () => {
  const chat = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '普通对话独有内容' }, { 'idempotency-key': 'chat-room' })
  await vi.waitFor(() => expect(host.store.cluster.groups.get(chat.body.task.id)?.stage).toBe('replied'))
  const check = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '自检' }, { 'idempotency-key': 'check-room' })
  await vi.waitFor(() => expect(host.store.cluster.groups.get(check.body.task.id)?.stage).toBe('self_checked'))
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><AgentsPage /></PanelProvider>)); await flush()
  expect(document.querySelector('.fc-chat-log')!.textContent).toContain('子 Agent 可达性检查已结束')
  expect(document.querySelector('.fc-chat-log')!.textContent).toContain('独立会话已返回有效身份回执')
  expect(document.querySelector('.fc-chat-log')!.textContent).not.toContain('普通对话独有内容')
  await act(async () => document.querySelectorAll<HTMLButtonElement>('.fc-chat-sidebar button')[1]!.click()); await flush()
  expect(document.querySelector('.fc-chat-log')!.textContent).toContain('普通对话独有内容')
  expect(document.querySelector('.fc-chat-log')!.textContent).not.toContain('独立会话已返回有效身份回执')
  expect(document.querySelector('[aria-label="Agent 团队配置"]')).toBeNull()
})
it('shows only master-prepared questions and relays the owner answer using the original request id', async () => {
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '制作演讲稿', mode: 'plan' }, { 'idempotency-key': 'report-question' })
  const id = created.body.task.id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('awaiting_plan_approval'))
  const detail = host.engine.taskGroup(id, 'local-owner'), originalFetch = globalThis.fetch
  const request = { id: 'original-question', ticket_id: 'worker', assignment_id: 'attempt', method: 'item/tool/requestUserInput',
    state: 'pending', created_at: new Date().toISOString(), params: { questions: [{ id: 'audience', question: '子 Agent 原始问题', options: [{ label: '项目组' }] }] },
    communication: { state: 'pending' } as { state: string; reply?: string; questions?: { id: string; question: string }[] } }
  let answer: unknown
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    if (new URL(input, 'http://localhost').pathname.endsWith(`task-groups/${id}`)) return new Response(JSON.stringify({ ...detail, native_requests: request.state === 'pending' ? [request] : [] }), { status: 200 })
    if (input.endsWith('/native-requests/original-question/respond')) {
      answer = JSON.parse(String(init.body)); request.state = 'answered'
      return new Response(JSON.stringify({ answered: request.id }), { status: 200 })
    }
    return originalFetch(input, init)
  })
  await render(id)
  expect(contents()).toContain('总控正在整理工作项的问题')
  expect(contents()).not.toContain('子 Agent 原始问题')
  expect(document.querySelectorAll('[role="dialog"].fc-question-dialog')).toHaveLength(1)
  expect(document.querySelector('.fc-question-dialog input')).toBeNull()
  request.communication = { state: 'ready', reply: '我需要确认演讲听众。', questions: [{ id: 'audience', question: '汇报面向哪些人？' }] }
  await act(async () => root.render(<PanelProvider key="master-ready" t={t} loadState={false}><ClusterPage initialId={id} /></PanelProvider>)); await flush()
  expect(contents()).toContain('汇报面向哪些人？')
  expect(contents()).not.toContain('子 Agent 原始问题')
  expect(document.querySelector('.fc-question-dialog')?.textContent).toContain('我需要确认演讲听众。')
  expect(document.querySelector('.fc-detail .fc-chat-question')).toBeNull()
  await act(async () => document.querySelector<HTMLInputElement>('.fc-chat-question input[type="radio"][value="项目组"]')!.click())
  await click('回复总控')
  expect(answer).toMatchObject({ expected_version: detail.task.version, decision: 'approve', answers: { audience: ['项目组'] } })
})

it('reviews master memory summaries and opens the exact persisted original from the task panel', async () => {
  host.close()
  host = clusterHost({ run: async (_role, text) => {
    const input = JSON.parse(text)
    return { thread_id: 'ui-memory-thread', turn_id: 'ui-memory-turn', output: input.purpose
      ? { items: input.originals.map((entry: { seq: number; content: string }) => ({ category: 'reference', text: entry.content.slice(0, 300), source_ids: [entry.seq] })) }
      : { title: '记忆界面', steps: [{ id: 'one', role: 'analyst', title: '数据核对', acceptance: '保留零值', depends_on: [] }] } }
  } })
  const response = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: 'Strength=0 是实测值；null 是未测试。', mode: 'plan' }, { 'idempotency-key': 'memory-ui' })
  const id = response.body.task.id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.planning?.state).toBe('completed'))
  await render(id)
  expect(contents()).toContain('任务记忆')
  const supplement = [...document.querySelectorAll('details')].find(item => item.querySelector('summary')?.textContent === '补充资料')!
  await act(async () => { supplement.open = true })
  await type('记忆补充', '所有数值必须保留单位 MPa')
  await click('保存记忆资料')
  expect(contents()).toContain('所有数值必须保留单位 MPa')
  await click('让总控整理记忆')
  await vi.waitFor(() => expect(host.store.memory.summaries.latest(id, '@master')).toBeTruthy())
  const original = Object.getOwnPropertyDescriptor(document, 'hidden')
  Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) }); await flush()
  if (original) Object.defineProperty(document, 'hidden', original)
  else Reflect.deleteProperty(document, 'hidden')
  await vi.waitFor(() => expect(contents()).toContain('总控摘要 · v1'))
  const summary = document.querySelector<HTMLDetailsElement>('.fc-memory-summary')!
  const history = [...document.querySelectorAll<HTMLDetailsElement>('details')].find(item => item.querySelector('summary')?.textContent?.startsWith('记忆整理与交接记录'))!
  expect(history.open).toBe(false)
  expect(summary.open).toBe(false)
  await act(async () => summary.querySelector('summary')!.click())
  expect(summary.open).toBe(true)
  const citation = document.querySelector<HTMLButtonElement>('.fc-memory-summary button')!
  await act(async () => citation.click()); await flush()
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Strength=0 是实测值；null 是未测试。')
  expect(host.store.cluster.approvals.list(id)).toEqual([])
  expect(host.store.tickets.list()).toEqual([])
})
it('keeps cancelled task memory readable and removes memory write controls', async () => {
  const created = host.engine.createTaskGroup({ title: '停止后查阅', goal: '保留原始记录' }, { actor: LOCAL_OWNER, idempotency_key: 'memory-closed' })
  host.engine.stopTaskGroup(created.task.id, { expected_version: created.task.version }, { actor: LOCAL_OWNER, idempotency_key: 'memory-stop' })
  await render(created.task.id)
  expect(contents()).toContain('任务记忆')
  expect(button('让总控整理记忆').disabled).toBe(true)
  expect(contents()).not.toContain('保存记忆资料')
  await click('查看原文 #' + host.store.memory.entries.last(created.task.id))
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('保留原始记录')
})

it('shows an existing reporter without adding it to new presets', async () => {
  const stored = new ClusterSettings(host.store).read()
  stored.agents.push({ ...stored.agents[2]!, id: 'reporter', role: 'reporter', name: '旧汇报员', agent_md: '保留旧规范' })
  host.store.set('cluster-configuration', stored)
  await act(async () => root.render(<PanelProvider t={t} loadState={false}><RuntimeProfilesPage asAgents /></PanelProvider>)); await flush()
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-controls="agent-reporter"]')!.click()); await flush()
  const select = document.querySelector<HTMLSelectElement>('.fc-editor-fields select')!
  expect(select.value).toBe('reporter')
  expect(select.selectedOptions[0]!.text).toBe('汇报制作（旧版）')
  expect(contents()).toContain('已自定义内容')
})
