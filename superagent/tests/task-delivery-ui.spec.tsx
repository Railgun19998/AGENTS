// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PanelProvider } from '../src/client/provider.tsx'
import { DeliveryResults } from '../src/client/task-delivery.tsx'
import { ChatApprovals } from '../src/client/task-approvals.tsx'
import { TaskAttachmentList } from '../src/client/attachments.tsx'
import { TaskConversation } from '../src/client/agents.tsx'
import { prepareVisuals } from '../src/cluster/visuals.ts'
import type { TaskGroupDetail } from '../src/cluster/model.ts'
import type { T } from '../src/client/text.ts'
import { clusterHost } from './fixtures/cluster.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let h: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement, detail: TaskGroupDetail
let posts: any[], loseReceipt: boolean, changed: () => Promise<void>
const click = async (label: string) => {
  const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label)!
  expect(button).toBeTruthy(); await act(async () => button.click()); await flush()
}
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
function View({ chat = false }: { chat?: boolean }) {
  const [current, setCurrent] = useState(detail)
  changed = async () => { setCurrent(h.engine.taskGroup(detail.task.id, 'local-owner')) }
  return <PanelProvider loadState={false} t={((key: string) => key) as T}>{chat
    ? <ChatApprovals id={detail.task.id} changed={changed} /> : <DeliveryResults detail={current} />}</PanelProvider>
}
beforeEach(() => {
  h = clusterHost(); posts = []; loseReceipt = false
  detail = h.engine.createTaskGroup({ title: '最终成果', goal: '核查真实文件' }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  const planHash = 'sha256:' + '1'.repeat(64), manifestHash = 'sha256:' + '2'.repeat(64)
  detail.task.stage = 'awaiting_delivery_approval'; detail.task.plan_id = 'delivery-plan'; detail.task.ticket_ids = ['maker', 'checker']
  h.store.cluster.groups.save(detail.task)
  h.store.cluster.plans.add({ id: 'delivery-plan', task_group_id: detail.task.id, revision: 1, hash: planHash, created_at: '', steps: [] })
  const artifact = { id: 'result-file', name: '核查结果.txt', revision: 1, sha256: '3'.repeat(64), bytes: 5, media_type: 'text/plain',
    ticket_id: 'maker', assignment_id: 'make-attempt', agent_id: 'executor', plan_hash: planHash, created_at: '' }
  h.store.cluster.deliveries.save(detail.task.id, { artifacts: [artifact], checks: [{ artifact_id: artifact.id, sha256: artifact.sha256, status: 'passed', method: '核对需求', evidence: '已保留零值与缺失值',
    id: 'check', ticket_id: 'checker', assignment_id: 'check-attempt', agent_id: 'verifier', plan_hash: planHash, created_at: '' }],
    manifest: { id: 'manifest', hash: manifestHash, plan_hash: planHash, artifact_ids: [artifact.id], check_ids: ['check'], created_at: '' } })
  for (const [id, assignment] of [['maker', 'make-attempt'], ['checker', 'check-attempt']]) h.store.tickets.save({ id: id!, title: id!, decisionId: '', mandate: {} as any, channels: [], inputs: [], undelivered: [],
    assignments: [{ id: assignment!, state: 'ended', createdAt: '', report: { state: 'ready', summary: '已检查', at: '' } }], origin: { triggerId: detail.task.trigger_id, triggerIds: [detail.task.trigger_id] }, ended: { outcome: 'completed', by: 'executor', at: '' }, createdAt: '', updatedAt: '' })
  detail = h.engine.taskGroup(detail.task.id, 'local-owner')
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers), body = init.body ? JSON.parse(String(init.body)) : undefined
    if (init.method === 'POST') posts.push({ url, body, key: headers.get('idempotency-key') })
    const result = await h.request(init.method ?? 'GET', url, init.body, Object.fromEntries(headers.entries()))
    if (loseReceipt && init.method === 'POST') { loseReceipt = false; throw new TypeError('lost reply') }
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { 'content-type': 'application/json' } })
  })
})
afterEach(() => { act(() => root.unmount()); container.remove(); h.close(); vi.unstubAllGlobals() })
it('shows the same conditional release, scope and missing evidence in chat and file details', async () => {
  detail.task.stage = 'completed'
  detail.delivery!.manifest!.scope = 'engineering_candidate'
  detail.delivery!.manifest!.completed_at = new Date().toISOString()
  detail.delivery!.manifest!.stages = [{ ticket_id: 'checker', step_id: 'stage', title: '离线测验', conclusion: 'conditional',
    reason: '必要项已通过', next: '补验真实教学', check_ids: ['check'], scenario_ids: [], affected: ['真实教学'],
    gaps: [{ item_id: 'live', outcome: '真实教学', reason: '缺少凭据', owner: '王老师', condition: '具备凭据', due_step: 'P5' }] }]
  h.store.cluster.deliveries.save(detail.task.id, detail.delivery!)
  const expected = ['工程候选版本', '有条件通过', '真实教学', '缺少凭据', '王老师', 'P5', '补验真实教学']
  await act(async () => root.render(<View />))
  for (const label of expected) expect(container.textContent).toContain(label)
  expect(container.textContent).not.toContain('以下成果已通过独立验收')
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}><TaskConversation id={detail.task.id} chatOnly compose /></PanelProvider>))
  await flush()
  for (const label of expected) expect(container.textContent).toContain(label)
})
it('shows completed files and evidence without a delivery confirmation action', async () => {
  detail.task.stage = 'completed'; detail.delivery!.manifest!.completed_at = new Date().toISOString()
  await act(async () => root.render(<View />))
  expect(container.textContent).toContain('核查结果.txt'); expect(container.textContent).toContain('任务已完成')
  expect(container.querySelector('a')!.getAttribute('href')).toContain('/results/result-file/download')
  expect(container.textContent).not.toContain('确认交付'); expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(posts).toEqual([])
})
it.each(['checking', 'dirty', 'missing'] as const)('shows %s without an accepted download or silently selecting the working copy', async state => {
  detail.task.stage = 'completed'; detail.delivery!.manifest!.completed_at = new Date().toISOString()
  detail.delivery!.artifacts[0]!.file = { root_id: 'project:test', relative_path: 'result.txt', state,
    ...(state === 'checking' ? { error_code: 'file_locked' } : { invalidated_at: new Date().toISOString() }) }
  await act(async () => root.render(<View />))
  expect(container.textContent).toContain('登记版本暂不可用')
  expect(container.textContent).toContain('历史记录，当前文件未沿用')
  expect([...container.querySelectorAll('a')].some(a => a.textContent === '下载验收版本')).toBe(false)
  expect([...container.querySelectorAll('a')].find(a => a.textContent === '下载当前工作版（未验收）')?.href).toContain('/working')
  if (state === 'checking') expect(container.textContent).toContain('文件被其他程序占用')
  expect(posts).toEqual([])
})
it('shows completed results without independent acceptance and never invents a self-check', async () => {
  detail.task.stage = 'completed'
  detail.delivery!.manifest = { ...detail.delivery!.manifest!, verification: 'not_requested', check_ids: [], completed_at: new Date().toISOString() }
  detail.delivery!.checks = []
  await act(async () => root.render(<View />))
  expect(container.textContent).toContain('任务已完成 · 未独立验收')
  expect(container.textContent).not.toContain('已通过独立验收')
  expect(container.textContent).not.toContain('待独立验收')
  expect(container.textContent).not.toContain('已自检')
  expect(container.textContent).toContain(detail.delivery!.artifacts[0]!.sha256)
  expect(container.querySelector('a')!.getAttribute('href')).toContain('/results/result-file/download')
  expect(posts).toEqual([])
})
it('never opens a delivery approval modal for a legacy pending snapshot', async () => {
  await act(async () => root.render(<View chat />)); await flush()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(container.textContent).not.toContain('确认正式交付'); expect(posts).toEqual([])
})
it.each(['verifying', 'awaiting_delivery_approval', 'completed'] as const)('uses only the existing chat composer with no delivery form in %s', async stage => {
  detail.task.stage = stage; detail.task.blocker = '本轮成果缺少独立验收记录'; h.store.cluster.groups.save(detail.task)
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}><TaskConversation id={detail.task.id} title="最终成果" chatOnly compose approvals /></PanelProvider>))
  await flush()
  expect(container.querySelector('[aria-label="验收与交付"]')).toBeNull()
  expect(container.querySelector('[aria-label="成果与交付"]')).toBeNull()
  expect(container.textContent).not.toContain('修改或验收要求')
  expect(container.textContent).not.toContain('交给总控安排返工或补充验收')
  expect(container.querySelectorAll('textarea')).toHaveLength(1)
  expect(posts).toEqual([])
})
it('keeps archived results downloadable from the toolbar before the next round has any files', async () => {
  detail.task.stage = 'planning'; delete detail.delivery!.manifest
  detail.delivery!.archived_artifact_ids = detail.delivery!.artifacts.map(item => item.id)
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}><TaskAttachmentList id={detail.task.id} toolbar detail={detail} /></PanelProvider>)); await flush()
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="任务文件（1）"]')!.click())
  expect(container.textContent).toContain('历史成果版本')
  expect(container.textContent).toContain('本轮尚未登记新成果')
  expect(container.querySelector('a')!.getAttribute('href')).toContain('/results/result-file/download')
})
it('keeps completed output files in the chat toolbar with preview, download and immutable verification evidence', async () => {
  detail.task.stage = 'completed'; h.store.cluster.groups.save(detail.task)
  detail.delivery!.manifest!.confirmed_at = new Date().toISOString(); h.store.cluster.deliveries.save(detail.task.id, detail.delivery!)
  const input = await h.request('POST', 'attachments', { name: '输入.txt', data: btoa('input') }, { 'idempotency-key': crypto.randomUUID() })
  h.store.cluster.attachments.bind([input.body.id], detail.task.id, 'local-owner')
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}><TaskConversation id={detail.task.id} title="最终成果" chatOnly /></PanelProvider>))
  await flush()
  expect(container.querySelector('[aria-label="成果与交付"]')).toBeNull()
  expect(container.querySelector('.fc-delivery-results')).toBeNull()
  expect(container.querySelector('.fc-conversation-heading .fc-attachment-trigger')).toBeNull()
  expect(container.querySelector('[aria-label="刷新协作消息"]')).toBeNull()
  const drawerToggle = container.querySelector<HTMLButtonElement>('[aria-label="概览面板"]')!
  expect(drawerToggle.textContent?.trim()).toBe('概览')
  if (drawerToggle.getAttribute('aria-expanded') !== 'true') { await act(async () => drawerToggle.click()); await flush() }
  const filesTab = [...container.querySelectorAll<HTMLButtonElement>('.fc-drawer-tabs [role="tab"]')].find(item => item.textContent?.startsWith('文件'))!
  await vi.waitFor(() => expect(filesTab.textContent).toBe('文件 (2)'))
  await act(async () => filesTab.click()); await flush()
  const drawer = container.querySelector('.fc-context-drawer')!
  expect(drawer.textContent).toContain('输入文件（1）'); expect(drawer.textContent).toContain('输出文件（1）')
  expect(drawer.textContent).toContain('核查结果.txt'); expect(drawer.textContent).toContain('已保留零值与缺失值')
  expect(drawer.querySelector<HTMLDetailsElement>('.fc-hash')!.open).toBe(false)
  expect(drawer.querySelector<HTMLAnchorElement>('a[download="核查结果.txt"]')!.getAttribute('href')).toContain('/results/result-file/download')
  const preview = [...drawer.querySelectorAll<HTMLButtonElement>('button')].filter(button => button.textContent === '预览').at(-1)!
  await act(async () => preview.click())
  expect(document.querySelector('iframe')!.getAttribute('sandbox')).toBe('allow-scripts')
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(document.querySelector('iframe')).toBeNull(); expect(container.querySelector('.fc-context-drawer')).toBeTruthy()
  expect(h.engine.taskGroup(detail.task.id, 'local-owner').delivery!.manifest!.hash).toBe(detail.delivery!.manifest!.hash)
})
it.each(['success', 'failure'] as const)('shows only animated running completion progress, hides queued work and clears it on %s', async outcome => {
  detail.task.stage = 'completed'; h.store.cluster.groups.save(detail.task)
  const status = vi.spyOn(h.orchestrator, 'communicationStatus').mockReturnValue({ task_id: detail.task.id, kind: 'delivery', state: 'queued' })
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}><TaskConversation id={detail.task.id} title="交付任务" chatOnly /></PanelProvider>))
  await flush()
  expect(container.querySelector('.fc-task-progress')).toBeNull()
  expect(container.textContent).not.toContain('等待整理收尾答复')
  status.mockReturnValue({ task_id: detail.task.id, kind: 'delivery', state: 'running' })
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  expect(container.querySelector('[role="status"]')?.textContent).toBe('总控正在整理收尾答复')
  expect(container.querySelectorAll('.fc-task-progress .is-active .fc-status-dots i')).toHaveLength(3)
  status.mockReturnValue(undefined)
  if (outcome === 'success') h.orchestrator.memory.record(detail.task.id, { scope: '', key: 'completion-progress-result',
    kind: 'agent.reply', role: 'orchestrator', actor: 'orchestrator', trust: 'context', content: '正式交付已完成。' })
  else h.store.cluster.events.add({ task_group_id: detail.task.id, at: new Date().toISOString(), version: detail.task.version,
    type: 'orchestrator.notice_failed', data: { source: 'delivery.completed', reason: '总控收尾回复合成失败，交付结果保留。' } })
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  expect(container.querySelector('.fc-task-progress')).toBeNull()
  expect(container.textContent).toContain(outcome === 'success' ? '正式交付已完成。' : '总控收尾回复合成失败')
  expect(h.engine.taskGroup(detail.task.id, 'local-owner').task.stage).toBe('completed')
  status.mockRestore()
})
it('retires only settled AGY notices and resends the failed task message once', async () => {
  const id = detail.task.id, messageId = crypto.randomUUID()
  const add = (type: string, data: Record<string, unknown>) => h.store.cluster.events.add({ task_group_id: id,
    at: new Date().toISOString(), version: detail.task.version, type, data })
  const text = 'AGY 正在检查启动与工具策略，尚未发送本轮内容。'
  add('collaboration.progress', { input_id: messageId, kind: 'progress', text, state: 'completed' })
  add('collaboration.progress', { input_id: 'other', kind: 'progress', text: '保留其他进度', state: 'completed' })
  add('conversation.failed', { id: messageId, task_id: id, actor: 'local-owner', text: '合成消息', state: 'failed',
    created_at: new Date().toISOString(), error: '原生 AGY 启动超时，未发送工作项目标。' })
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}><TaskConversation id={id} chatOnly /></PanelProvider>))
  await flush()
  expect(container.textContent).not.toContain(text)
  expect(container.textContent).toContain('保留其他进度')
  await click('重新发送')
  expect(posts).toEqual([expect.objectContaining({ url: expect.stringContaining('/messages/' + messageId + '/resend'), body: {} })])
  const retry = (mid: string) => h.orchestrator.resendMessage(id, mid, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  const duplicate = retry(messageId)
  expect(duplicate.text).toBe('合成消息')
  expect(h.engine.taskGroup(id,'local-owner').events.filter(e => e.type === 'conversation.queued')).toHaveLength(1)
  expect(container.textContent).not.toContain('重新发送')
  add('conversation.failed', { ...duplicate, state: 'failed', error: '原生 AGY 调用超时，未自动重试。' })
  expect(() => retry(duplicate.id)).toThrow('状态已变更')
})
it('offers existing files and a manifest-bound summary retry without sending a normal task message', async () => {
  const id = detail.task.id, manifest = detail.delivery!.manifest!
  detail.task.stage = 'completed'; manifest.completed_at = new Date().toISOString()
  h.store.cluster.groups.save(detail.task); h.store.cluster.deliveries.save(id, detail.delivery!)
  h.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: detail.task.version,
    type: 'orchestrator.notice_failed', data: { source: 'delivery.completed', manifest_hash: manifest.hash, reason: '任务已完成，但总控收尾汇报失败。' } })
  const retry = vi.spyOn(h.orchestrator, 'retryDelivery').mockReturnValue({ queued: true })
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}><TaskConversation id={id} chatOnly /></PanelProvider>))
  await flush()
  expect(container.textContent).toContain('任务已完成，但总控收尾汇报失败')
  await click('查看交付文件')
  expect(container.querySelector('.fc-context-drawer')?.textContent).toContain('核查结果.txt')
  await click('重新生成总结')
  expect(posts).toEqual([expect.objectContaining({ url: expect.stringContaining('/delivery-summary'),
    body: { manifest_hash: manifest.hash, failure_seq: expect.any(Number) } })])
  expect(retry).toHaveBeenCalledOnce()
  h.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: detail.task.version,
    type: 'orchestrator.message', data: { source: 'delivery.completed', manifest_hash: manifest.hash } })
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  expect(container.textContent).not.toContain('重新生成总结')
  retry.mockRestore()
})
it('offers output-only ordinary chat files from persisted resources and counts a delivered visual file once', async () => {
  const chatId = crypto.randomUUID(), at = new Date().toISOString()
  h.store.set('master-chat:' + chatId, { id: chatId, owner: 'local-owner', title: '文件对话', created_at: at, updated_at: at, next_seq: 0 })
  const blocks = prepareVisuals(h.store, { id: chatId, owner: 'local-owner' }, [{ type: 'file', name: '普通成果.json', source: 'data:application/json;base64,' + btoa('{"value":0}') }])!
  const renderFiles = async () => {
    await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}><TaskAttachmentList key={chatId} id={chatId} conversation toolbar /></PanelProvider>)); await flush()
  }
  await renderFiles()
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="对话文件（1）"]')!.click())
  expect(container.textContent).toContain('输出文件（1）'); expect(container.textContent).not.toContain('输入文件')
  expect(container.querySelector('a')!.getAttribute('href')).toContain(blocks[0]!.artifact_id)
  await click('预览'); expect(document.querySelector('iframe')!.getAttribute('src')).toContain('scope_id=' + chatId)
  await act(async () => root.render(<div />)); await renderFiles()
  expect(container.querySelector('[aria-label="对话文件（1）"]')).toBeTruthy()
  const artifact = detail.delivery!.artifacts[0]!
  const visual = prepareVisuals(h.store, { id: detail.task.id, owner: 'local-owner' }, [{ type: 'file', name: artifact.name, source: 'data:text/plain;base64,' + btoa('same') }])!
  artifact.sha256 = h.store.get<any>('visual-artifact:' + visual[0]!.artifact_id)!.sha256
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}><TaskAttachmentList key={detail.task.id} id={detail.task.id} toolbar detail={detail} /></PanelProvider>)); await flush()
  expect(container.querySelector('[aria-label="任务文件（1）"]')).toBeTruthy()
})
