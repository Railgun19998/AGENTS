// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TaskConversation } from '../src/client/agents.tsx'
import { RevisionElapsed } from '../src/client/plan-timers.tsx'
import { WorkspacePage } from '../src/client/workspace.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import type { NativeRequest, PlanStep } from '../src/cluster/model.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { agyForm } from '../src/executor/adapters/agy-elicitation.ts'
import { readApprovalParams, READ_APPROVAL_METHOD } from '../src/cluster/read-approval.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement
let native: NativeRequest[], posts: { path: string; body: any; key: string | null }[], loseReceipt: boolean
const identity = (key: string) => ({ actor: 'local-owner', idempotency_key: key })
const steps = [{ id: 'one', role: 'analyst' as const, title: '核查材料', acceptance: '保留 Strength=0 和 null', depends_on: [] }]
const scope = { runtime: 'codex_app_server' as const, working_directory: 'C:\\Projects\\chat-approval', tools: ['native'], network_access: false, external_data: '仅当前项目资料', max_workers: 1 }
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')
const button = (text: string, target: ParentNode = dialog() ?? document) => [...target.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === text)!
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
async function click(text: string) { expect(button(text)).toBeTruthy(); await act(async () => button(text).click()); await flush() }
async function answerText(label: string, value: string) {
  const field = dialog()!.querySelector<HTMLInputElement>('input[aria-label="' + label + '"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
async function answerOption(value: string) {
  await act(async () => dialog()!.querySelector<HTMLInputElement>('input[value="' + value + '"]')!.click())
}
async function refresh() {
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
}
function planned(title = '群聊计划', withScope = true, planSteps: PlanStep[] = steps) {
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get('fixture-project')!, working_directory: scope.working_directory })
  const created = host.engine.createTaskGroup({ title, goal: '核对原始实验结果', project_id: 'fixture-project' }, identity(crypto.randomUUID()))
  return host.engine.saveTaskPlan(created.task.id, { expected_version: created.task.version, steps: planSteps,
    ...(withScope ? { execution: { ...scope, runtime: 'agent_profiles' as const } } : {}) }, identity(crypto.randomUUID()))
}
async function render(id: string) {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><TaskConversation key={id} id={id} compose /></PanelProvider>))
  await flush()
}
function request(id = 'native-operation'): NativeRequest {
  return { id, ticket_id: 'work-one', assignment_id: 'attempt-one', method: 'item/commandExecution/requestApproval', params: { command: 'node verify.mjs', cwd: scope.working_directory }, state: 'pending', created_at: new Date().toISOString() }
}
beforeEach(() => {
  localStorage.clear()
  host = clusterHost(); native = []; posts = []; loseReceipt = false
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers), body = init.body ? JSON.parse(String(init.body)) : undefined
    if (init.method === 'POST') posts.push({ path, body, key: headers.get('idempotency-key') })
    if (native.length && path.includes('/native-requests/') && path.endsWith('/respond')) {
      const id = path.split('/native-requests/')[1]!.split('/')[0]!
      const item = native.find(item => item.id === id)!
      item.state = 'answered'
      return new Response(JSON.stringify({ answered: id }), { status: 200 })
    }
    const response = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(headers.entries()))
    if (native.length && (init.method ?? 'GET') === 'GET' && /\/task-groups\/[^/?]+(?:\?.*)?$/.test(path)) response.body.native_requests = native
    if (loseReceipt && init.method === 'POST') { loseReceipt = false; throw new TypeError('lost receipt') }
    return new Response(JSON.stringify(response.body), { status: response.status, headers: { 'content-type': 'application/json' } })
  })
})
afterEach(() => { act(() => root.unmount()); container.remove(); host.close(); Reflect.deleteProperty(document, 'hidden'); vi.unstubAllGlobals() })

it('does not advertise an independent check for a verifier with no upstream or reused result', async () => {
  const detail = planned('单独核查', true, [{ ...steps[0]!, role: 'verifier' }])
  await render(detail.task.id)
  expect(dialog()?.textContent).toContain('本轮未安排独立验收。')
})

function requestRevision() {
  const first = planned(), id = first.task.id
  const live = host.engine.approveTaskStage(id, { expected_version: first.task.version, stage: 'plan', target_hash: first.plan!.hash,
    execution_hash: first.envelope!.hash, decision: 'approve' }, identity('active-v1'))
  const queued = host.engine.requestTaskPlan(id, { expected_version: live.task.version, feedback: '调整材料说明' }, identity('revision'))
  return { id, live, job: queued.task.planning! }
}

it('stops ticking every second once a running revision exceeds one minute', async () => {
  const start = new Date('2026-12-27T03:00:00Z')
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  try {
    vi.setSystemTime(start.getTime() + 59_000)
    await act(async () => root.render(<RevisionElapsed started={start.toISOString()} />))
    expect(container.textContent).toBe('，已用时 59 秒')
    for (const text of ['60 秒', '1 分钟', '2 分钟', '3 分钟']) {
      await act(async () => { vi.advanceTimersToNextTimer() })
      expect(container.textContent).toBe('，已用时 ' + text)
    }
    expect(Date.now() - start.getTime()).toBe(180_000)
    await act(async () => root.render(<RevisionElapsed started="invalid" />))
    expect(container.textContent).toBe('')
    expect(vi.getTimerCount()).toBe(0)
  } finally { vi.useRealTimers() }
})

it('waits for a saved revision before showing confirmation, then reopens the same snapshot only on request', async () => {
  const { id, job, live } = requestRevision()
  await render(id)
  const status = () => document.querySelector('.fc-revision-status')?.textContent
  expect(status()).toContain('正在准备修订计划')
  expect(status()).not.toContain('确认')
  expect(dialog()).toBeNull()
  const claimed = host.engine.beginTaskPlanning(id, job.id)!
  const started = Date.parse(claimed.planning!.started_at!)
  expect(Number.isFinite(started)).toBe(true)
  const now = vi.spyOn(Date, 'now').mockReturnValue(started + 32000)
  try {
    await refresh()
    expect(status()).toContain('正在修订计划，已用时 32 秒')
    expect(status()).not.toContain('确认')
    expect(dialog()).toBeNull()
  } finally { now.mockRestore() }
  host.engine.finishTaskPlanning(id, job.id, { steps: [{ id: 'one', title: '调整说明' }],
    revision_request: { reason: job.feedback, links: [], base_hash: live.plan!.hash } },
    { role: 'orchestrator', runtime: 'codex_app_server', thread_id: 'master', turn_id: 'revision-turn' })
  await refresh()
  expect(dialog()?.textContent).toContain('正式执行计划 v2')
  expect(dialog()?.textContent).toContain('调整说明')
  await click('稍后处理'); await refresh()
  expect(dialog()).toBeNull()
  expect(document.querySelector('[aria-label="群聊待确认请求"]')?.textContent).toContain('主计划 v2 待确认')
  await click('查看并确认')
  expect(dialog()?.textContent).toContain('正式执行计划 v2')
  await click('确认计划并开始执行'); await refresh()
  expect(dialog()).toBeNull()
  expect(document.querySelector('.fc-chat-log')?.textContent).toContain('主计划 v2 已生效')
  expect(host.engine.taskGroup(id, 'local-owner').plan?.revision).toBe(2)
})

it('abandons an in-flight revision without applying a late reply or replacing work on the original plan', async () => {
  const { id, job, live } = requestRevision()
  host.engine.beginTaskPlanning(id, job.id)
  await render(id)
  await click('放弃本次修订')
  host.engine.finishTaskPlanning(id, job.id, { steps: [{ id: 'one', title: '迟到的结果' }] },
    { role: 'orchestrator', runtime: 'codex_app_server', thread_id: 'master', turn_id: 'late' })
  await refresh()
  expect(dialog()).toBeNull()
  const after = host.engine.taskGroup(id, 'local-owner')
  expect(after.plan?.id).toBe(live.plan!.id)
  expect(after.task.ticket_ids).toEqual(live.task.ticket_ids)
  expect(after.grant).toEqual(live.grant)
  expect(after.task.stage).toBe(live.task.stage)
  expect(after.pending_plan).toBeUndefined()
})

it('reports a failed revision and retries only that request with its original instructions', async () => {
  const { id, job, live } = requestRevision()
  host.engine.beginTaskPlanning(id, job.id)
  host.engine.failTaskPlanning(id, job.id, '缺少执行范围')
  await render(id)
  const status = document.querySelector('.fc-revision-status')?.textContent
  expect(status).toContain('修订失败，原计划仍然有效')
  expect(status).toContain('缺少执行范围')
  expect(dialog()).toBeNull()
  expect(button('重试原任务')).toBeUndefined()
  expect(host.engine.taskGroup(id, 'local-owner').plan?.id).toBe(live.plan!.id)
  expect(posts).toHaveLength(0)
  await click('重新修订')
  expect(posts).toHaveLength(1)
  expect(posts[0]).toMatchObject({ path: `/orchestrator/api/task-groups/${id}/plan-requests`, body: { feedback: job.feedback, intent: 'retry' } })
})

it('aborts only the abandoned revision turn and ignores a replay of its cancellation during the next revision', async () => {
  host.close()
  const calls: AbortSignal[] = []
  host = clusterHost({ run: async (_role, _input, _schema, signal) => {
    calls.push(signal)
    return new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
  } })
  const { id, live } = requestRevision()
  host.orchestrator.wake()
  await vi.waitFor(() => expect(calls).toHaveLength(1))
  const first = host.store.cluster.groups.get(id)!
  const cancel = () => host.request('POST', 'task-groups/' + id + '/revision-cancel', { expected_version: first.version }, { 'idempotency-key': 'cancel-1' })
  expect((await cancel()).status).toBe(200)
  expect(calls[0]!.aborted).toBe(true)
  const original = host.engine.taskGroup(id, 'local-owner')
  expect(original.grant).toEqual(live.grant)
  expect(original.task.ticket_ids).toEqual(live.task.ticket_ids)
  host.engine.requestTaskPlan(id, { expected_version: original.task.version, feedback: '另一次调整' }, identity('revision-2'))
  host.orchestrator.wake()
  await vi.waitFor(() => expect(calls).toHaveLength(2))
  expect((await cancel()).status).toBe(200)
  expect(calls[1]!.aborted).toBe(false)
  const second = host.store.cluster.groups.get(id)!
  await host.request('POST', 'task-groups/' + id + '/revision-cancel', { expected_version: second.version }, { 'idempotency-key': 'cancel-2' })
  expect(calls[1]!.aborted).toBe(true)
  await flush()
})

it.each(['accept', 'reject', 'cancel', 'pause', 'closed', 'revoked', 'wrong-manifest', 'unconfirmed'])('reviews only the proposed version during execution (%s)', async decision => {
  const first = planned(), id = first.task.id
  const live = host.engine.approveTaskStage(id, { expected_version: first.task.version, stage: 'plan', target_hash: first.plan!.hash,
    execution_hash: first.envelope!.hash, decision: 'approve' }, identity('grant-v1'))
  const proposal = host.engine.saveTaskPlan(id, { expected_version: live.task.version,
    revision_request: { base_hash: first.plan!.hash, reason: '规范步骤名称', links: [] },
    steps: [{ ...steps[0]!, title: '核查现场材料' }] }, identity('revise-v1'))
  expect(proposal.plan?.id).toBe(first.plan!.id)
  await render(id)
  expect(dialog()?.getAttribute('aria-label')).toBe('总控请求确认主计划修订与执行范围')
  expect(dialog()?.textContent).toContain('规范步骤名称')
  const fields = dialog()!.querySelector<HTMLDetailsElement>('[data-revision-step="one"] .fc-revision-fields')!
  expect(fields.open).toBe(false)
  await act(async () => fields.querySelector('summary')!.click())
  expect(fields.open).toBe(true)
  expect([...fields.querySelectorAll('[data-field="title"] td')].map(cell => cell.textContent)).toEqual(['核查材料', '核查现场材料'])
  expect(posts).toHaveLength(0)
  expect(dialog()?.textContent).toContain(proposal.pending_envelope!.hash)
  const closed = ['closed', 'wrong-manifest', 'unconfirmed'].includes(decision)
  if (closed || decision === 'revoked') {
    const now = new Date().toISOString()
    host.store.cluster.grants.revoke(live.grant!.id, now)
    if (closed) host.store.cluster.deliveries.save(id, { artifacts: [], checks: [], manifest: {
      id: 'final', hash: 'final-hash', plan_hash: decision === 'wrong-manifest' ? 'unrelated-plan' : first.plan!.hash,
      artifact_ids: [], check_ids: [], created_at: now, completed_at: decision === 'unconfirmed' ? undefined : now,
    } })
  }
  host.store.cluster.groups.save({ ...proposal.task, version: proposal.task.version + 1, stage: closed ? 'completed' : proposal.task.stage,
    ...(decision === 'pause' ? { paused: true } : {}) })
  await refresh()
  const stale = ['pause', 'revoked', 'wrong-manifest', 'unconfirmed'].includes(decision)
  expect(button('确认计划并开始执行').disabled).toBe(stale)
  if (stale || closed) return
  if (decision === 'cancel') { await click('稍后处理'); await click('放弃本次修订') }
  else await click(decision === 'accept' ? '确认计划并开始执行' : '拒绝本次修订')
  const result = host.engine.taskGroup(id, 'local-owner')
  expect(result.task.pending_revision).toBeUndefined()
  expect(result.plan?.id).toBe(decision === 'accept' ? proposal.pending_plan!.id : first.plan!.id)
  expect(result.task.ticket_ids).toEqual(live.task.ticket_ids)
  expect(posts).toHaveLength(1)
  if (decision !== 'cancel') expect(posts[0]!.body.target_hash).toBe(proposal.pending_plan!.hash)
})

it.each(['approve', 'reject', 'stale'] as const)('only acknowledges a reviewed fresh session through its own approval action (%s)', async mode => {
  const { id, live } = requestRevision()
  const stopped = host.engine.stopTaskGroup(id, { expected_version: host.store.cluster.groups.get(id)!.version }, identity('stop'))
  const detail = host.engine.saveTaskPlan(id, { expected_version: stopped.task.version, steps: [],
    revision_request: { base_hash: live.plan!.hash, reason: '核对现场', links: [],
      actions: [{ step_id: 'one', action: 'modify', session: 'new' }] } }, identity('fresh'))
  // Simulate only the evidence snapshot returned by the server. The real
  // server must still refuse the flag if its own proposal has no evidence.
  const real = host.request
  host.request = async (...args) => {
    const response = await real(...args)
    if (args[0] === 'GET' && response.body.pending_plan)
      response.body.pending_plan.restart_review = [{ step_id: 'one', pending: 2, unknown: 3, evidence: 'proof' }]
    return response
  }
  await render(id)
  expect(dialog()?.textContent).toContain('未结 2 · 结果未知 3')
  expect(button('确认计划并开始执行')).toBeUndefined()
  const label = '确认并新建会话执行'
  expect(posts).toHaveLength(0)
  if (mode === 'stale') {
    host.engine.cancelRevision(id, { expected_version: detail.task.version }, identity('cancel'))
    await refresh()
    expect(button(label).disabled).toBe(true)
    await click(label)
    expect(posts).toHaveLength(0)
    return
  }
  await click(mode === 'approve' ? label : '拒绝本次修订')
  expect(posts).toHaveLength(1)
  expect(posts[0]!.body).toMatchObject({ target_hash: detail.pending_plan!.hash, decision: mode })
  if (mode === 'approve') {
    expect(posts[0]!.body).toMatchObject({ execution_hash: detail.pending_envelope!.hash, acknowledged_restart: true })
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain('停止记录不符')
  } else expect(posts[0]!.body).not.toHaveProperty('acknowledged_restart')
  expect(host.store.cluster.groups.get(id)?.stage).toBe('cancelled')
})

it('distinguishes a reviewed exit hold from cancellation and requires a new-session confirmation', async () => {
  const { id, job, live } = requestRevision()
  host.engine.beginTaskPlanning(id, job.id)
  host.engine.finishTaskPlanning(id, job.id, { steps: [{ id: 'one', title: '补充收尾记录' }],
    revision_request: { reason: job.feedback, links: [], base_hash: live.plan!.hash,
      actions: [{ step_id: 'one', action: 'modify', session: 'new' }] } },
  { role: 'orchestrator', runtime: 'codex_app_server', thread_id: 'test', turn_id: job.id })
  const real = host.request
  host.request = async (...args) => {
    const response = await real(...args)
    if (args[0] === 'GET' && response.body.pending_plan)
      response.body.pending_plan.restart_review = [{ step_id: 'one', pending: 0, unknown: 65, evidence: 'proof',
        exit_hold: { ticket_id: 'old', assignment_id: 'blocked' } }]
    return response
  }
  await render(id)
  expect(dialog()?.textContent).toContain('旧退出回执仍缺失')
  expect(dialog()?.textContent).toContain('资源占用已自动解除')
  expect(dialog()?.textContent).toContain('未结 0 · 结果未知 65')
  expect(dialog()?.textContent).not.toContain('文件交接时中断')
  expect(posts).toHaveLength(0)
  await click('确认并新建会话执行')
  expect(posts).toHaveLength(1)
  expect(posts[0]!.body.acknowledged_restart).toBe(true)
})

it('approves the reviewed plan and frozen execution scope with one confirmation and one request', async () => {
  const detail = planned(), id = detail.task.id
  await render(id)
  expect(dialog()?.getAttribute('aria-label')).toBe('总控请求确认计划与执行范围')
  expect(dialog()?.textContent).toContain('核查材料')
  expect(dialog()?.textContent).toContain('本轮未安排独立验收。')
  expect(dialog()?.textContent).toContain('保留 Strength=0 和 null')
  expect(dialog()?.textContent).toContain(detail.plan!.hash)
  expect(host.store.cluster.approvals.list(id)).toEqual([])
  expect(dialog()?.textContent).toContain(detail.envelope!.hash)
  expect(dialog()?.textContent).toContain(scope.working_directory)
  expect(host.engine.taskGroup(id, 'local-owner').grant).toBeUndefined()
  await click('确认计划并开始执行')
  const final = host.engine.taskGroup(id, 'local-owner')
  expect(final.approvals.map(item => item.stage)).toEqual(['plan', 'execution'])
  expect(final.grant?.scope.working_directory).toBe(scope.working_directory)
  expect(final.grant?.scope.network_access).toBe(false)
  expect(dialog()).toBeNull()
  expect(posts.filter(item => item.path.endsWith('/approvals'))).toHaveLength(1)
  expect(posts[0]!.body).toMatchObject({ target_hash: detail.plan!.hash, execution_hash: detail.envelope!.hash })
})

it('derives the execution location from concurrent work and does not offer a copy option', async () => {
  const detail = planned('并发开发', false, [{ ...steps[0]!, write_paths: ['one.txt'] },
    { ...steps[0]!, id: 'two', write_paths: ['two.txt'] }])
  await render(detail.task.id)
  expect(dialog()?.textContent).toContain('项目原目录')
  const limit = dialog()!.querySelector<HTMLInputElement>('input[type="number"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(limit, '2')
    limit.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(dialog()!.querySelectorAll('input[type="checkbox"]')).toHaveLength(0)
  expect(dialog()?.textContent).toContain('并发开发必须启用 Git Worktree')
  expect(dialog()?.textContent).toContain('Git 自动检出已跟踪文件')
  expect(dialog()?.textContent).not.toContain('副本')
  const inputs = dialog()!.querySelector<HTMLTextAreaElement>('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(inputs, '.\nmanifest.json')
    inputs.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(inputs.getAttribute('aria-invalid')).toBe('true')
  expect(button('保存范围并审阅').disabled).toBe(true)
  expect(posts).toHaveLength(0)
})

it('prepares a legacy scope before the single combined confirmation without granting any authority', async () => {
  const detail = planned('旧计划', false), id = detail.task.id
  await render(id)
  expect(dialog()?.getAttribute('aria-label')).toBe('总控请求准备执行范围')
  const toggle = (label: string) => [...dialog()!.querySelectorAll('label')].find(item =>
    item.textContent?.includes(label))?.querySelector<HTMLInputElement>('input[type="checkbox"]')
  expect(toggle('允许工具联网')).toBeUndefined()
  expect(dialog()!.querySelectorAll('input[type="checkbox"]')).toHaveLength(0)
  expect(toggle('使用独立工作副本')).toBeUndefined()
  expect(dialog()?.textContent).toContain('项目原目录，修改立即生效，取消不会自动回滚')
  const field = [...dialog()!.querySelectorAll('label')].find(item => item.textContent?.startsWith('工作目录'))!.querySelector('input')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, scope.working_directory)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => dialog()!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))); await flush()
  expect(dialog()?.getAttribute('aria-label')).toBe('总控请求确认计划与执行范围')
  expect(dialog()?.textContent).toContain(scope.working_directory)
  expect(dialog()?.textContent).toContain('native')
  expect(host.engine.taskGroup(id, 'local-owner').envelope?.network_access).toBe(true)
  expect(host.engine.taskGroup(id, 'local-owner').grant).toBeUndefined()
  expect(host.store.cluster.approvals.list(id)).toEqual([])
  await click('确认计划并开始执行')
  const final = host.engine.taskGroup(id, 'local-owner')
  expect(final.approvals.map(item => item.stage)).toEqual(['plan', 'execution'])
  expect(final.grant?.scope.working_directory).toBe(scope.working_directory)
  expect(dialog()).toBeNull()
  expect(posts.filter(item => item.path.endsWith('/approvals'))).toHaveLength(1)
})

it('keeps a dismissed request in the chat and does not reopen it on every poll', async () => {
  const detail = planned(); await render(detail.task.id); await click('稍后处理')
  await refresh(); expect(dialog()).toBeNull()
  expect(document.querySelector('[aria-label="群聊待确认请求"]')?.textContent).toContain('总控请求确认计划与执行范围')
  expect(posts).toEqual([])
  await click('查看请求'); expect(dialog()?.textContent).toContain(detail.plan!.hash)
  await click('退回修改')
  expect(host.engine.taskGroup(detail.task.id, 'local-owner').task.stage).toBe('planning')
  expect(host.store.cluster.approvals.list(detail.task.id)[0]?.decision).toBe('reject')
})

it('freezes the reviewed plan when another client publishes a new version', async () => {
  const detail = planned(); await render(detail.task.id)
  const revised = host.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: [{ ...steps[0]!, title: '新计划内容' }], execution: { ...scope, runtime: 'agent_profiles' } }, identity('revise'))
  await refresh()
  expect(dialog()?.textContent).toContain(detail.plan!.hash)
  expect(dialog()?.textContent).not.toContain(revised.plan!.hash)
  expect(dialog()?.textContent).toContain('任务版本或请求已变化')
  expect(button('确认计划并开始执行').disabled).toBe(true)
  await click('确认计划并开始执行'); expect(posts).toEqual([])
  await click('稍后处理')
  expect(dialog()?.textContent).toContain(revised.plan!.hash)
  await click('确认计划并开始执行')
  expect(host.store.cluster.approvals.list(detail.task.id)[0]?.target_hash).toBe(revised.plan!.hash)
})

it('uses the original idempotency key after a lost approval receipt', async () => {
  const detail = planned(); await render(detail.task.id); loseReceipt = true
  await click('确认计划并开始执行')
  expect(dialog()?.querySelector('[role="alert"]')).toBeTruthy()
  await click('确认计划并开始执行')
  expect(posts).toHaveLength(2); expect(posts[0]!.key).toBe(posts[1]!.key)
  expect(host.store.cluster.approvals.list(detail.task.id)).toHaveLength(2)
})

it.each(['approve', 'reject'] as const)('opens a new native request during polling and sends %s to that exact request', async decision => {
  const detail = planned(), task = host.store.cluster.groups.get(detail.task.id)!
  task.stage = 'running'; host.store.cluster.groups.save(task)
  await render(task.id); expect(dialog()).toBeNull()
  native.push(request()); await refresh()
  expect(dialog()?.getAttribute('aria-label')).toBe('总控请求操作权限')
  expect(dialog()?.textContent).toContain('node verify.mjs')
  expect(JSON.parse(dialog()!.querySelector('pre')!.textContent!).cwd).toBe(scope.working_directory)
  await click(decision === 'approve' ? '允许本次操作' : '拒绝')
  expect(posts).toHaveLength(1)
  expect(posts[0]).toMatchObject({ path: `/orchestrator/api/task-groups/${task.id}/native-requests/native-operation/respond`, body: { expected_version: task.version, decision } })
  expect(dialog()).toBeNull()
  native.push(request('next-operation')); await refresh()
  expect(dialog()).toBeTruthy(); expect(button('允许本次操作').disabled).toBe(false)
})

it('separates a risk recommendation from the owner decision and folds the original parameters', async () => {
  const task = planned().task
  task.stage = 'running'; host.store.cluster.groups.save(task)
  const params = { tool: 'pwsh', arguments: { command: './gradlew.bat assembleDebug' }, cwd: scope.working_directory,
    escalation: true, harnessTool: true, review: { decision: 'ask', risk: 'medium', recommendation: 'reject', reason: '需要确认构建范围。' } }
  native.push({ ...request(), params })
  await render(task.id)
  const body = dialog()!.querySelector('.fc-operation')!
  expect(body.querySelector('.fc-operation-command')?.textContent).toBe(params.arguments.command)
  expect(body.querySelector('dd')?.textContent).toBe(params.cwd)
  expect(body.querySelector('.fc-operation-notice')?.textContent).toMatch(/中风险.*建议拒绝.*由你决定.*构建范围/)
  expect(body.querySelector('details')?.open).toBe(false)
  expect(JSON.parse(body.querySelector('details pre')!.textContent!)).toEqual(params)
  expect(dialog()!.querySelectorAll('.dt-modal-footer')).toHaveLength(1)
  await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })) })
  expect(posts).toHaveLength(0)
  await click('查看请求')
  await click('允许本次操作')
  expect(posts.map(p => p.body)).toEqual([{ expected_version: task.version, decision: 'approve' }])
})

it('shows the requested turn permissions and blocks an altered request even at the same task version', async () => {
  const task = planned().task
  task.stage = 'running'; host.store.cluster.groups.save(task)
  const req = { ...request(), method: 'item/permissions/requestApproval', params: { permissions: {
    fileSystem: { write: ['outputA'] }, network: { enabled: true }, future: 'keep-this-value' } } }
  native.push(req)
  await render(task.id)
  const details = dialog()!.querySelector('dl')!
  expect(details.textContent).not.toMatch(/网络权限|允许联网/)
  expect(details.textContent).toContain('可写路径outputA')
  expect(details.textContent).toContain('keep-this-value')
  expect(dialog()?.textContent).toContain('当前轮次内有效')
  expect(dialog()?.querySelector('.fc-operation-notice')).toBeNull()
  native[0] = { ...req, params: { permissions: { fileSystem: { write: ['outputB'] } } } }
  await refresh()
  expect(dialog()?.textContent).toContain('请求已变化')
  expect(button('授予本轮权限').disabled).toBe(true)
  expect(button('拒绝').disabled).toBe(true)
  await click('稍后处理')
  expect(posts).toHaveLength(0)
  await click('查看请求')
  expect(dialog()?.querySelector('dd')?.textContent).toContain('outputB')
  expect(button('授予本轮权限').disabled).toBe(false)
})

it.each(['approve', 'reject'])('keeps a sensitive read separate from an answer or execution grant (%s)', async decision => {
  const task = planned().task
  task.stage = 'waiting_input'; host.store.cluster.groups.save(task)
  native.push({ ...request('master-sensitive'), method: READ_APPROVAL_METHOD, source: 'orchestrator',
    params: readApprovalParams({ path: 'android/init-dev-signing.ps1', first: 2, last: 9 }) })
  await render(task.id)
  expect(dialog()?.getAttribute('aria-label')).toBe('文件读取需要确认')
  expect(dialog()?.textContent).toContain('android/init-dev-signing.ps1')
  expect(dialog()?.textContent).toContain('第 2 至 9 行')
  expect(dialog()?.textContent).toContain('不允许执行脚本')
  expect(dialog()?.querySelector('.fc-operation-file')?.textContent).toContain('仅本次')
  expect(dialog()?.querySelector('.dt-modal-footer')?.textContent).toBe('拒绝稍后处理允许本次读取')
  expect(dialog()?.querySelector('pre')).toBeNull()
  await click('稍后处理')
  expect(posts).toHaveLength(0)
  await click('查看请求')
  await click(decision === 'approve' ? '允许本次读取' : '拒绝')
  expect(posts.map(p => [p.path, p.body])).toEqual([[`/orchestrator/api/task-groups/${task.id}/native-requests/master-sensitive/respond`,
    { expected_version: task.version, decision }]])
})

it.each([true, false])('allows cancellation after a failed relay and shows only validated originals (%s)', async valid => {
  const task = planned().task
  task.stage = 'running'; host.store.cluster.groups.save(task)
  native.push({ ...request(), method: 'item/tool/requestUserInput', params: { questions: [{ id: 'target', question: '哪个目标？' }] },
    communication: { state: 'failed' }, ...(valid && { relay_original_hash: 'validated' }) })
  await render(task.id)
  expect(dialog()?.textContent?.includes('哪个目标？')).toBe(valid)
  expect(dialog()?.textContent?.includes('重试转交')).toBe(valid)
  await click('取消回答')
  expect(posts[0]!.body).toEqual({ expected_version: task.version, decision: 'reject' })
})

it('shows a structured worker question to the owner as an answer, separate from tool approval', async () => {
  const task = planned().task
  task.stage = 'running'; host.store.cluster.groups.save(task)
  const question = { id: 'q1', question: '如何处理项目外的目录？' }
  native.push({ ...request('worker-choice'), method: 'item/tool/requestUserInput',
    params: { owner_required: true, source: 'codex_agent_message', questions: [{ ...question, options: [{ label: '另行申请' }, { label: '暂不处理' }] }] },
    communication: { state: 'ready', reply: '请直接回答执行员的问题。回答不会改变操作权限。', questions: [question] } })
  await render(task.id)
  expect(dialog()?.getAttribute('aria-label')).toBe('执行员需要你本人确认')
  expect(dialog()?.textContent).toContain('回答不会改变操作权限')
  expect(dialog()?.textContent).not.toMatch(/允许本次操作|总控正在整理/)
  await answerOption('另行申请')
  await click('回复工作项')
  expect(posts.map(p => [p.path, p.body])).toEqual([[`/orchestrator/api/task-groups/${task.id}/native-requests/worker-choice/respond`,
    { expected_version: task.version, decision: 'approve', answers: { q1: ['另行申请'] } }]])
})

it('waits for master question wording and replies through the existing request', async () => {
  const detail = planned(), task = host.store.cluster.groups.get(detail.task.id)!
  task.stage = 'running'; host.store.cluster.groups.save(task)
  native.push({ ...request(), method: 'item/tool/requestUserInput', params: { questions: [{ id: 'condition', options: [{ label: '7 天' }] }] }, communication: { state: 'pending' } })
  await render(task.id)
  expect(dialog()?.textContent).toContain('总控正在整理')
  native[0]!.communication = { state: 'ready', reply: '请确认龄期', questions: [{ id: 'condition', question: '实验龄期' }] }
  task.version++; host.store.cluster.groups.save(task)
  await refresh()
  expect(dialog()?.textContent).not.toContain('任务版本或请求已变化')
  expect(button('回复总控').disabled).toBe(true)
  expect(dialog()!.querySelector('input[type="radio"]')).toBeTruthy()
  await answerOption('7 天')
  task.version++; host.store.cluster.groups.save(task)
  await refresh()
  expect(dialog()!.querySelector<HTMLInputElement>('input[type="radio"]')!.checked).toBe(true)
  await click('回复总控')
  expect(posts[0]!.body).toEqual({ expected_version: task.version, decision: 'approve', answers: { condition: ['7 天'] } })
})

it('opens one question at a time and keeps deferred answers local to their pending request', async () => {
  const task = planned().task
  task.stage = 'waiting_input'; host.store.cluster.groups.save(task)
  for (const [id, question] of [['scope', '范围'], ['format', '格式']] as const) {
    const questions = [{ id: 'choice', question, options: [{ label: '默认（推荐）' }, { label: '自定义' }] }]
    native.push({ ...request(id), method: 'item/tool/requestUserInput', params: { questions }, communication: { state: 'ready', questions } })
  }
  await render(task.id)
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  expect(dialog()?.querySelectorAll('.dt-modal-footer')).toHaveLength(1)
  expect(dialog()?.querySelector('.dt-modal-footer')?.textContent).toBe('取消回答稍后处理回复总控')
  expect(dialog()?.querySelector('legend')?.textContent).toContain('范围')
  await answerOption('默认（推荐）')
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  expect(dialog()?.querySelector('legend')?.textContent).toContain('格式')
  expect(dialog()?.querySelector('input:checked')).toBeNull()
  await answerText('格式', 'PDF')
  await click('稍后处理'); await refresh()
  expect(dialog()).toBeNull()
  expect(posts).toEqual([])
  expect([...document.querySelectorAll('.fc-question-entry > span')].map(el => el.textContent)).toEqual(['范围', '格式'])
  await click('查看问题')
  expect(dialog()?.querySelector<HTMLInputElement>('input:checked')?.value).toBe('默认（推荐）')
  await click('回复总控')
  expect(posts[0]?.body).toMatchObject({ decision: 'approve', answers: { choice: ['默认（推荐）'] } })
  expect(dialog()).toBeNull()
  await click('查看问题')
  expect(dialog()?.querySelector<HTMLInputElement>('input[aria-label="格式"]')?.value).toBe('PDF')
  native[1]!.state = 'expired'; await refresh()
  expect(dialog()).toBeNull()
  expect(button('查看问题')).toBeUndefined()
  expect(posts).toHaveLength(1)
})

it('locks an edited question and drops its old draft on explicit re-open, even if its ID was reused', async () => {
  const task = planned().task
  task.stage = 'waiting_input'; host.store.cluster.groups.save(task)
  const questions = [{ id: 'choice', question: '第一轮的回复' }]
  native.push({ ...request('question'), method: 'item/tool/requestUserInput', params: { questions }, communication: { state: 'ready', questions } })
  await render(task.id)
  await answerText('第一轮的回复', '只属于第一轮')
  native[0]!.communication = { state: 'ready', questions: [{ id: 'choice', question: '第二轮的回复' }] }
  await refresh()
  expect(dialog()?.textContent).toContain('任务版本或请求已变化')
  expect(button('回复总控').disabled).toBe(true)
  expect(button('取消回答').disabled).toBe(true)
  await click('稍后处理'); await click('查看问题')
  expect(dialog()?.querySelector<HTMLInputElement>('input[aria-label="第二轮的回复"]')?.value).toBe('')
  expect(button('回复总控').disabled).toBe(true)
  expect(posts).toEqual([])
})

it('keeps the original option sets when the controller reorders questions and submits one complete batch', async () => {
  const task = planned().task
  task.stage = 'waiting_input'; host.store.cluster.groups.save(task)
  native.push({ ...request(), method: 'item/tool/requestUserInput', params: { questions: [
    { id: 'format', question: 'worker-format', multi_select: true, options: [{ label: 'PDF', description: '供审阅' }, { label: 'HTML' }] },
    { id: 'notes', question: 'worker-notes' },
    { id: 'days', question: 'worker-days', options: [{ label: '3 天' }, { label: '7 天' }] },
  ] }, communication: { state: 'ready', questions: [
    { id: 'days', question: '实验龄期' }, { id: 'format', question: '文件格式' }, { id: 'notes', question: '备注' },
  ] } })
  await render(task.id)
  expect(dialog()!.textContent).not.toContain('worker-')
  expect(dialog()!.textContent).toContain('供审阅')
  const fields = dialog()!.querySelectorAll('fieldset.fc-chat-question')
  expect(fields[0]!.querySelectorAll('input[type=radio]')).toHaveLength(2)
  expect(fields[1]!.querySelectorAll('input[type=checkbox]')).toHaveLength(2)
  await answerOption('3 天'); await answerOption('7 天')
  expect([...dialog()!.querySelectorAll('input[type=radio]:checked')].map(input => input.getAttribute('value'))).toEqual(['7 天'])
  await answerText('实验龄期', '14 天')
  expect(dialog()!.querySelector('input[type=radio]:checked')).toBeNull()
  await answerOption('PDF'); await answerOption('HTML'); await answerOption('PDF')
  await answerText('文件格式', 'CSV')
  await answerText('备注', '  ')
  expect(button('回复总控').disabled).toBe(true)
  await answerText('备注', '原始值')
  await click('回复总控')
  expect(posts).toHaveLength(1)
  expect(posts[0]!.body).toEqual({ expected_version: task.version, decision: 'approve',
    answers: { format: ['HTML', 'CSV'], notes: ['原始值'], days: ['14 天'] } })
})

it.each(['', '补充内容'])('answers a required AGY radio question with an optional note through HTTP (%s)', async note => {
  host.close()
  const received = vi.fn()
  const form = agyForm({ sessionId: 'fixture', mode: 'form', message: 'The agent has a question.',
    requestedSchema: { type: 'object', required: ['choice'], properties: {
      choice: { type: 'string', title: '选择复核范围', description: '选择复核范围', oneOf: [
        { const: 'service', title: '服务端 (Recommended)' }, { const: 'web', title: '网页端' }] },
      detail: { type: 'string', title: 'Other', description: 'Optional free-form answer to: 选择复核范围', minLength: 2 },
    } } })
  host = clusterHost({ run: async (_role, _input, _schema, _signal, config) => {
    received(form.respond(await config!.ask_user!(form.questions)))
    return { thread_id: 'test-controller', turn_id: 'planning-turn', output: { title: '核查计划', steps } }
  } })
  const response = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '核查资料', mode: 'plan' },
    { 'idempotency-key': 'master-ask' })
  await render(response.body.task.id)
  await vi.waitFor(async () => { await refresh(); expect(dialog()?.textContent).toContain('选择复核范围') })
  expect(dialog()!.textContent?.match(/选择复核范围/g)).toHaveLength(1)
  expect(dialog()!.textContent).not.toMatch(/The agent|Other|free-form|Recommended/)
  expect(dialog()!.querySelectorAll('fieldset.fc-chat-question')).toHaveLength(1)
  expect(dialog()!.textContent).toContain('补充说明（可选）')
  expect(button('回复总控').disabled).toBe(true)
  await answerOption('服务端（推荐）')
  expect(button('回复总控').disabled).toBe(false)
  await answerText('补充说明', '短')
  expect(button('回复总控').disabled).toBe(true)
  await answerText('补充说明', note)
  expect(button('回复总控').disabled).toBe(false)
  await click('回复总控')
  await vi.waitFor(() => expect(received).toHaveBeenCalledExactlyOnceWith({
    action: 'accept', content: { choice: 'service', ...(note && { detail: note }) },
  }))
})
it('clears an optional radio selection without cancelling the form', async () => {
  const task = planned().task
  task.stage = 'waiting_input'; host.store.cluster.groups.save(task)
  const questions = [{ id: 'action', question: '补充方向', allow_custom: false, optional: true, options: [{ label: '网页端' }] }]
  native.push({ ...request(), method: 'item/tool/requestUserInput', params: { questions }, communication: { state: 'ready', questions } })
  await render(task.id)
  expect(button('回复总控').disabled).toBe(false)
  await answerOption('网页端')
  await click('清除选择')
  expect(dialog()!.querySelector('input[type=radio]:checked')).toBeNull()
  await click('回复总控')
  expect(posts[0]!.body).toMatchObject({ decision: 'approve', answers: { action: [] } })
})

it('answers a live controller question during first planning through HTTP and awaits plan approval', async () => {
  host.close()
  const received = vi.fn()
  host = clusterHost({ run: async (_role, _input, _schema, _signal, config) => {
    received(await config!.ask_user!([{ id: 'scope', question: '计划核对哪些资料？', multi_select: true,
      options: [{ label: '文档' }, { label: '源文件' }] }]))
    return { thread_id: 'test-controller', turn_id: 'planning-turn', output: { title: '核查计划', steps } }
  } })
  const response = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '核查资料', mode: 'plan' },
    { 'idempotency-key': 'master-ask' })
  const id = response.body.task.id
  await render(id)
  await vi.waitFor(async () => { await refresh(); expect(dialog()?.textContent).toContain('计划核对哪些资料？') })
  expect(host.store.cluster.groups.get(id)?.stage).toBe('planning')
  await answerOption('文档'); await answerOption('源文件')
  await click('回复总控')
  await vi.waitFor(async () => { await refresh(); expect(host.store.cluster.groups.get(id)?.stage).toBe('awaiting_plan_approval') })
  expect(received).toHaveBeenCalledExactlyOnceWith({ answers: { scope: ['文档', '源文件'] } })
  expect(host.store.cluster.approvals.list(id)).toEqual([])
  expect(host.engine.taskGroup(id, 'local-owner').native_requests).toEqual([])
  expect(posts).toHaveLength(1)
  expect(posts[0]!.path).toContain('/native-requests/master-')
})

it.each(['planning', 'completed', 'replied', 'self_checked', 'cancelled'] as const)('shows live master questions in %s and cancels without sending partial answers', async stage => {
  const { task } = host.engine.createTaskGroup({ title: '澄清', goal: '核对原始实验结果', project_id: 'fixture-project' }, identity('question'))
  task.stage = stage; host.store.cluster.groups.save(task)
  const questions = [{ id: 'country', question: '选择地区', allow_custom: false, options: [{ label: '本地' }] },
    { id: 'action', question: '下一步', isOther: false, options: [{ label: '等待' }] }]
  if (stage !== 'planning') native.push(request('stale-worker-request'))
  native.push({ ...request('master-question'), source: 'orchestrator', method: 'item/tool/requestUserInput',
    params: { questions }, communication: { state: 'ready', questions } })
  await render(task.id)
  expect(dialog()!.textContent).toContain('选择地区')
  expect(dialog()!.querySelectorAll('.fc-chat-question input')).toHaveLength(2)
  await answerOption('本地')
  expect(button('回复总控').disabled).toBe(true)
  await click('取消回答')
  expect(posts).toHaveLength(1)
  expect(posts[0]!.path).toContain('/native-requests/master-question/respond')
  expect(posts[0]!.body).toEqual({ expected_version: task.version, decision: 'reject' })
  expect(dialog()).toBeNull()
})

it('keeps a command approval locked to the reviewed version during a refresh', async () => {
  const task = planned().task
  task.stage = 'running'; host.store.cluster.groups.save(task)
  native.push(request())
  await render(task.id)
  task.version++; host.store.cluster.groups.save(task)
  await refresh()
  expect(dialog()!.textContent).toContain('任务版本或请求已变化')
  await click('允许本次操作')
  expect(posts).toEqual([])
})

it.each(['expired', 'cancelled'] as const)('removes a native dialog when the request becomes %s', async reason => {
  const detail = planned(), task = host.store.cluster.groups.get(detail.task.id)!
  task.stage = 'running'; host.store.cluster.groups.save(task); native.push(request())
  await render(task.id); expect(dialog()).toBeTruthy()
  if (reason === 'expired') native[0]!.state = 'expired'
  else { task.stage = 'cancelled'; host.store.cluster.groups.save(task) }
  await refresh(); expect(dialog()).toBeNull(); expect(posts).toEqual([])
})

it('unlocks the inbox when a request expires while its response is still in flight', async () => {
  const detail = planned(), task = host.store.cluster.groups.get(detail.task.id)!
  task.stage = 'running'; host.store.cluster.groups.save(task); native.push(request())
  let finish!: () => void
  const fetch = globalThis.fetch
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (path.endsWith('/native-requests/native-operation/respond')) {
      await new Promise<void>(resolve => { finish = resolve })
      return new Response(JSON.stringify({ error: '请求已过期' }), { status: 409 })
    }
    return fetch(path, init)
  })
  await render(task.id); await click('允许本次操作')
  expect(button('稍后处理').disabled).toBe(true)
  native[0]!.state = 'expired'; await refresh()
  expect(dialog()).toBeTruthy()
  await act(async () => finish()); await flush()
  expect(dialog()).toBeNull()
  native.push(request('next-operation')); await refresh()
  expect(button('允许本次操作').disabled).toBe(false)
})

it('disables decisions while the latest task cannot be refreshed', async () => {
  const detail = planned(); await render(detail.task.id)
  const fetch = globalThis.fetch
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    if (new URL(path, 'http://localhost').pathname.endsWith(`/task-groups/${detail.task.id}`)) throw new TypeError('offline')
    return fetch(path, init)
  })
  await refresh()
  expect(dialog()?.textContent).toContain('刷新失败')
  expect(button('确认计划并开始执行').disabled).toBe(true)
  await click('确认计划并开始执行'); expect(posts).toEqual([])
})

it('replaces pending dialogs when the user switches conversations without answering either task', async () => {
  const first = planned('第一任务'), second = planned('第二任务')
  await render(first.task.id); expect(dialog()?.textContent).toContain('第一任务')
  await render(second.task.id)
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  expect(dialog()?.textContent).toContain('第二任务'); expect(dialog()?.textContent).not.toContain('第一任务')
  await click('退回修改')
  expect(host.store.cluster.approvals.list(first.task.id)).toEqual([])
  expect(host.store.cluster.approvals.list(second.task.id)).toHaveLength(1)
})

it('opens the request in the main Agent conversation without duplicate legacy approval controls', async () => {
  const detail = planned()
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage projectId="fixture-project" /></PanelProvider>)); await flush()
  await act(async () => document.querySelector<HTMLButtonElement>('.fc-recent-commands button')!.click()); await flush()
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  expect(dialog()?.textContent).toContain(detail.plan!.hash)
  expect(button('审阅并确认', document)).toBeUndefined()
  expect(posts).toEqual([])
})
it.each(['ask', 'auto', 'full'] as const)('selects %s for the entire new workflow from the main composer', async mode => {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage projectId="fixture-project" /></PanelProvider>)); await flush()
  await act(async () => document.querySelector<HTMLInputElement>('.fc-mode-switch input')!.click())
  const trigger = document.querySelector<HTMLButtonElement>('[aria-label="工作流操作权限"]')!
  await act(async () => trigger.click()); await flush()
  const options = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
  expect(options.map(item => item.textContent)).toEqual(['请求批准', '帮我批准', '完全访问权限'])
  await act(async () => options[['ask', 'auto', 'full'].indexOf(mode)]!.click())
  const field = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '仅测试新工作流权限选项')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))); await flush()
  expect(posts.find(item => item.path.endsWith('/meetings'))?.body.permission_mode).toBe(mode)
  expect(host.store.cluster.groups.list()).toHaveLength(0)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '自检')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))); await flush()
  expect(posts.find(item => item.path.endsWith('/task-groups'))?.body.permission_mode).toBe(mode)
  const task = host.store.cluster.groups.list()[0]!
  expect(task.permission_mode).toBe(mode)
  expect(host.engine.taskGroup(task.id, 'local-owner').grant).toBeUndefined()
})
it('keeps the draft while keyboard navigation and dismissal of the compact permission menu change no authorization', async () => {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage /></PanelProvider>)); await flush()
  const field = document.querySelector<HTMLTextAreaElement>('[aria-label="给总控的指令"]')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, '保留这个草稿')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const trigger = document.querySelector<HTMLButtonElement>('[aria-label="工作流操作权限"]')!
  expect(trigger.classList.contains('fc-context-chip')).toBe(true)
  expect(document.querySelector('select[aria-label="工作流操作权限"]')).toBeNull()
  await act(async () => trigger.click()); await flush()
  expect(document.activeElement?.getAttribute('aria-checked')).toBe('true')
  await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })))
  expect(document.activeElement?.textContent).toBe('帮我批准')
  await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(document.querySelector('[role="menu"]')).toBeNull(); expect(document.activeElement).toBe(trigger)
  expect(trigger.textContent).toBe('请求批准')
  await act(async () => trigger.click()); await flush()
  await act(async () => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })))
  expect(document.querySelector('[role="menu"]')).toBeNull(); expect(field.value).toBe('保留这个草稿')
  expect(posts).toEqual([]); expect(host.store.cluster.groups.list()).toEqual([])
})
