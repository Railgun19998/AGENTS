// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TaskWorkRecords, WorkRecords } from '../src/client/work-records.tsx'
import type { ClusterEvent, TaskGroupDetail } from '../src/cluster/model.ts'
import type { AgentProfile } from '../src/cluster/configuration-model.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import { clusterHost } from './fixtures/cluster.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root, container: HTMLDivElement
let host: ReturnType<typeof clusterHost> | undefined
beforeEach(() => { container = document.createElement('div'); document.body.append(container); root = createRoot(container) })
afterEach(() => { act(() => root.unmount()); container.remove(); host?.close(); host = undefined; vi.unstubAllGlobals() })
const agent = (id: string, name: string, role = 'analyst'): AgentProfile => ({ id, name, role, description: '', runtime: 'codex_app_server',
  model: '', enabled: true, agent_md: '', skills: [], prompts: [], version: 1 })
const event = (seq: number, type: string, data: Record<string, unknown> = {}): ClusterEvent => ({ seq, type, data,
  task_group_id: 'task', version: 1, at: '2026-11-29T13:57:00.000Z' })
function detail(events: ClusterEvent[], members: AgentProfile[] = []): TaskGroupDetail {
  return { task: { id: 'task', title: '分类', goal: '核对', owner: 'owner', version: 1, stage: 'running', created_at: '', updated_at: '', trigger_id: '', ticket_ids: [] },
    events, last_seq: 10, approvals: [], work_items: [], envelope: { id: 'envelope', task_group_id: 'task', plan_hash: '', hash: '', created_at: '',
      runtime: 'agent_profiles', working_directory: '', tools: [], external_data: '', max_workers: 2,
      bindings: members.map((member, index) => ({ step_id: 'step-' + index, configuration: { agent: member, runtime: { version: 1, path: '', model: '', api_key_env: '' } } })) } }
}
function render(value: TaskGroupDetail, agents: AgentProfile[] = []) { act(() => root.render(<WorkRecords detail={value} agents={agents} />)) }
const groups = () => [...container.querySelectorAll<HTMLDetailsElement>('.fc-record-group')]
const seqs = (element: Element) => [...element.querySelectorAll('[data-event-seq]')].map(row => Number(row.getAttribute('data-event-seq')))

it('separates members with the same name and role, preserves saved identity and groups tool events by work item', () => {
  const first = agent('first', '核查员'), second = agent('second', '核查员')
  const value = detail([event(5, 'native.native.tool', { ticket_id: 'ticket-2' }), event(1, 'task.created'), event(4, 'native.session.started', { ticket_id: 'ticket-1' }),
    event(2, 'planning.started'), event(3, 'approval.approved', { stage: 'execution' })], [first, second])
  value.work_items = [{ id: 'ticket-1', title: '工作一', role: first.role, attempts: 1, agent_id: first.id, agent_name: first.name },
    { id: 'ticket-2', title: '工作二', role: second.role, attempts: 1, agent_id: second.id, agent_name: second.name }]
  render(value, [agent('first', '后来改名')])
  expect(groups().map(group => group.querySelector('summary')!.textContent)).toEqual([
    '任务流程2 条记录', '总控1 条记录总控 · orchestrator', '核查员1 条记录分析 · first', '核查员1 条记录分析 · second'])
  expect(seqs(groups()[0]!)).toEqual([1, 3])
  expect(seqs(groups()[2]!)).toEqual([4]); expect(seqs(groups()[3]!)).toEqual([5])
  expect(container.textContent).not.toContain('后来改名')
  expect(groups().every(group => !group.open)).toBe(true)
})

it('keeps a denied resume and a host-only receipt in workflow history', () => {
  render(detail([event(1, 'execution.resume_rejected', { reason: '会话编号无法核对。' }),
    event(2, 'conversation.replied', { control_rejection: { action: 'resume', host_receipt: true } })]))
  expect(groups()).toHaveLength(1)
  expect(container.textContent).toContain('任务流程')
  expect(container.textContent).toContain('恢复请求被拒绝')
  expect(container.textContent).toContain('会话编号无法核对。')
  expect(container.textContent).toContain('宿主已返回操作回执')
  expect(container.textContent).not.toContain('总控已回复留言')
})

it('shows the separate live session and recorded switch for each ticket of one agent', () => {
  const value = detail([event(1, 'task.created')])
  value.work_items = ['Android', 'Web'].map((title, i) => ({ title, id: 'ticket-' + i, agent_name: '琴纱月',
    agent_id: 'executor', runtime: 'codex_app_server', role: 'executor', attempts: i + 1,
    ...(i ? { reworking: true } : { outcome: 'completed' }) }))
  value.worker_sessions = [
    { ticket_id: 'ticket-0', assignment_id: 'first', thread_id: 'android', turn_id: 'answer',
      state: 'answering', resume: 'confirmed', session_action: 'restored', resident: false, reworks: 0, answers: 2, last_activity: event(1, 'x').at },
    { ticket_id: 'ticket-1', assignment_id: 'second', thread_id: 'web', turn_id: 'fix', state: 'running',
      switched: { from: 'previous', to: 'web', at: event(1, 'x').at, rework: true },
      resident: false, reworks: 1, answers: 0, last_activity: event(1, 'x').at },
  ]
  render(value)
  const [android, web] = [...container.querySelectorAll('.fc-worker-session')].map(row => row.textContent)
  expect(android).toMatch(/Android · 已完成.*答疑中.*原会话已恢复.*琴纱月.*成员答疑 2 次/)
  expect(android).not.toContain('previous')
  expect(web).toMatch(/Web · 返工中.*执行中.*已切换新会话.*返工 1 次/)
  expect(web).toContain('previous → web')
  expect(web).not.toContain('android')
})

it('retains the exact native receipt and failure reason without claiming user approval', () => {
  render(detail([
    event(1, 'native.session.started', { session_action: 'continued', thread_id: 'same-thread' }),
    event(2, 'native.session.paused', { reason: 'incompatible', message: '网络授权收缩' }),
    event(3, 'delivery.completed', { master_decision: 'deliver_with_issues' }),
  ]))
  expect(container.textContent).toContain('原会话继续执行')
  expect(container.textContent).toContain('原会话不符合当前授权 · 已暂停，等待处理')
  expect(container.textContent).toContain('总控决定带已知问题交付')
  expect(container.textContent).not.toMatch(/原会话已恢复|用户已确认交付/)
  expect([...container.querySelectorAll('details pre')].map(el => el.textContent).join(' ')).toMatch(/same-thread.*网络授权收缩/s)
})

it('identifies legacy tool rows only from an unambiguous approved snapshot and retains native details', () => {
  const value = detail([event(1, 'native.native.tool', { ticket_id: 'legacy-ticket', command: 'verify' })], [agent('removed', '执行时的核查员')])
  value.work_items = [{ id: 'legacy-ticket', title: '历史工作项', role: 'analyst', attempts: 1 }]
  render(value)
  expect(groups()[0]!.textContent).toContain('执行时的核查员')
  expect(container.querySelector('pre')!.textContent).toContain('verify')
  value.envelope!.bindings!.push({ ...value.envelope!.bindings![0]!, step_id: 'other', configuration: {
    ...value.envelope!.bindings![0]!.configuration, agent: agent('another', '另一位核查员') } })
  render(value)
  expect(groups()[0]!.querySelector('summary')!.textContent).toBe('未关联 Agent1 条记录')
})

it('uses saved targets and collaboration identity for deleted agents without merging unrelated workflow rows', () => {
  render(detail([event(1, 'native.session.started', { ticket_id: 'old-ticket' }),
    event(2, 'collaboration.reply', { ticket_id: 'old-ticket', agent_id: 'deleted', agent_name: '已移除的成员', role: '自定义核查' }),
    event(3, 'steering.delivered', { target: { agent_id: 'deleted', label: '已移除的成员 · 检查', ticket_id: 'old-ticket' } }),
    event(4, 'execution.scheduled')]))
  expect(groups()).toHaveLength(2)
  expect(seqs(groups()[0]!)).toEqual([1, 2, 3]); expect(seqs(groups()[1]!)).toEqual([4])
  expect(groups()[0]!.querySelector('summary')!.textContent).toContain('已移除的成员')
  expect(groups()[0]!.querySelector('summary')!.textContent).toContain('deleted')
  expect(groups()[0]!.textContent).toContain('引导已接收')
})

it('keeps the unresolved receipt and its later confirmation distinct in the event history', () => {
  render(detail([event(1, 'steering.queued', { code: 'native_prompt_sent' }),
    event(2, 'steering.unknown', { code: 'receipt_lost' }), event(3, 'steering.delivered', { late: true })]))
  expect(container.textContent).toContain('引导已提交，等待确认')
  expect(container.textContent).toContain('接收结果未知，未自动重发')
  expect(container.textContent).toContain('引导已确认接收')
})

it('switches to a chronological view without losing rows, preserves collapsed groups on refresh and handles empty records', () => {
  const value = detail([event(3, 'planning.started'), event(1, 'task.created'), event(2, 'approval.approved', { stage: 'plan' })])
  render(value)
  groups()[0]!.open = false
  render({ ...value, events: [...value.events, event(4, 'execution.scheduled')] })
  expect(groups()[0]!.open).toBe(false)
  const select = container.querySelector('select')!
  act(() => { select.value = 'time'; select.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(groups()).toHaveLength(0)
  expect(seqs(container)).toEqual([1, 2, 3, 4])
  expect(container.textContent).toContain('已确认阶段 · 计划确认')
  expect(container.textContent).toContain('总控 · ')
  render(detail([])); expect(container.textContent).toContain('暂无工作记录')
})

it('loads completed members before a global 200-event window and retains them on subsequent refreshes', async () => {
  host = clusterHost()
  const created = host.engine.createTaskGroup({ title: '完整任务', goal: '保留所有成员的记录' }, { actor: 'local-owner', idempotency_key: 'history' })
  const id = created.task.id, paths: URL[] = []
  const add = (type: string, data: Record<string, unknown>) => host!.store.cluster.events.add({ ...event(0, type, data), task_group_id: id })
  for (const [role, name] of [['researcher', '研究成员'], ['executor', '实现成员'], ['analyst', '分析成员'], ['document_builder', '文档成员']])
    add('collaboration.reply', { agent_id: role, agent_name: name, role, ticket_id: role + '-ticket', state: 'ready' })
  add('collaboration.command', { agent_id: 'reporter', agent_name: '汇报成员', role: 'reporter', ticket_id: 'report-ticket' })
  for (let index = 0; index < 230; index++) add('native.native.tool', { ticket_id: 'report-ticket' })
  for (let index = 0; index < 10; index++) add('planning.started', {})
  const snapshot = host.engine.taskGroup(id, 'local-owner'), total = host.store.cluster.events.recent(id, 1000).length
  expect(snapshot.events).toHaveLength(200)
  expect(snapshot.events.some(row => row.data.agent_id === 'researcher')).toBe(false)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const url = new URL(path, 'http://127.0.0.1'); if (url.pathname.endsWith('/activity')) paths.push(url)
    expect(init.method).toBe('GET')
    const result = await host!.request('GET', path, undefined, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(result.body), { status: result.status })
  })
  const show = (value: TaskGroupDetail) => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
    <TaskWorkRecords detail={value} /></PanelProvider>)
  await act(async () => show(snapshot))
  await vi.waitFor(() => expect(seqs(container)).toHaveLength(total))
  for (const name of ['研究成员', '实现成员', '分析成员', '文档成员', '汇报成员'])
    expect(groups().some(group => group.querySelector('summary')!.textContent!.includes(name))).toBe(true)
  expect(paths).toHaveLength(3)
  expect(paths.every(url => url.searchParams.get('after_entry') === String(Number.MAX_SAFE_INTEGER))).toBe(true)
  expect(new Set(seqs(container)).size).toBe(total)
  expect(container.querySelector('[role="status"]')!.textContent).toBe(`已加载 ${total} 条工作记录`)
  groups().find(group => group.textContent!.includes('研究成员'))!.open = false
  add('native.native.tool', { ticket_id: 'report-ticket' })
  const previous = Object.getOwnPropertyDescriptor(document, 'hidden')
  Object.defineProperty(document, 'hidden', { configurable: true, value: false })
  try {
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  } finally {
    if (previous) Object.defineProperty(document, 'hidden', previous)
    else Reflect.deleteProperty(document, 'hidden')
  }
  await vi.waitFor(() => expect(seqs(container)).toHaveLength(total + 1))
  expect(paths.at(-1)!.searchParams.get('after_event')).toBe(String(snapshot.last_seq))
  await act(async () => show(host!.engine.taskGroup(id, 'local-owner')))
  expect(groups().find(group => group.textContent!.includes('研究成员'))!.open).toBe(false)
  expect(new Set(seqs(container)).size).toBe(total + 1)
})

it('reports an incomplete history and retries from the last successful page without duplicates', async () => {
  host = clusterHost()
  const created = host.engine.createTaskGroup({ title: '分页重试', goal: '不静默漏掉历史' }, { actor: 'local-owner', idempotency_key: 'retry-history' })
  const id = created.task.id
  for (let index = 0; index < 350; index++) host.store.cluster.events.add({ ...event(0, 'planning.started'), task_group_id: id })
  let calls = 0
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    if (new URL(path, 'http://localhost').pathname.endsWith('/activity') && ++calls === 2) return new Response(JSON.stringify({ error: '分页连接中断' }), { status: 503 })
    const result = await host!.request('GET', path, undefined, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(result.body), { status: result.status })
  })
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
    <TaskWorkRecords detail={host!.engine.taskGroup(id, 'local-owner')} /></PanelProvider>))
  await vi.waitFor(() => expect(container.querySelector('[role="alert"]')!.textContent).toContain('当前显示可能不全'))
  expect(seqs(container).length).toBeLessThan(351)
  await act(async () => container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click())
  await vi.waitFor(() => expect(seqs(container)).toHaveLength(351))
  expect(container.querySelector('[role="alert"]')).toBeNull()
  expect(new Set(seqs(container)).size).toBe(351)
})
