// @vitest-environment jsdom
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PanelProvider } from '../src/client/provider.tsx'
import { DeliveryResults } from '../src/client/task-delivery.tsx'
import { ChatApprovals, Scope } from '../src/client/task-approvals.tsx'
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
function pendingReview() {
  detail.task.stage = 'verifying'
  detail.task.grant_id = 'grant'
  detail.grant = { id: 'grant', task_group_id: detail.task.id, approval_id: 'approval', plan_hash: detail.plan!.hash,
    envelope_hash: 'approved', created_at: '', scope: { runtime: 'agent_profiles', working_directory: '', tools: [], external_data: '', max_workers: 1 } }
  const state = detail.delivery!
  delete state.manifest
  state.progress = { completed: 14, total: 14, reported: 28, accepted: 0, required: 28, pending_receipts: 6,
    pending_current: 4, pending_incidents: 3, blocked_stages: 4, delivered: false }
  state.unresolved_incident_ids = ['one', 'two', 'three']
  state.stages = Array.from({ length: 4 }, (_, i) => ({ ticket_id: 'step' + i, step_id: 'step' + i, title: '独立核查' + i,
    conclusion: 'blocked', reason: '证据待复核', next: '复核', check_ids: [], scenario_ids: [], affected: [], gaps: [] }))
  const base = { ...state.checks[0]!, id: 'receipt', review_reason: '工具记录待核查', report_state: 'ready' as const,
    inputs: [], raw_report: { summary: '独立验证已完成' } }
  state.receipts = [base, { ...base, id: 'historical', ticket_id: 'prior', assignment_id: 'prior-try' }]
  return state
}
it('shows host archive authority and the exact saved path without inventing locations for older reviews', async () => {
  const state = pendingReview()
  const receipt = state.receipts![0]!
  delete receipt.review_reason
  const path = 'verification-reports/' + detail.task.id + '/round-2.md'
  receipt.archive = { path, round: 2, agent_name: '独立复核员', status: 'pending', bytes: 21, sha256: 'a'.repeat(64) }
  const envelope = { ...detail.grant!.scope, id: 'scope', task_group_id: detail.task.id, hash: 'scope',
    plan_hash: detail.plan!.hash, created_at: '', workspace_mode: 'isolated' as const, workspace_access: 'copy' as const,
    verification_reports: true as const }
  await act(async () => root.render(<><Scope detail={{ ...detail, envelope }} /><View /></>))
  expect(container.querySelector('.fc-scope')?.textContent).toContain('未通过的报告也会留档')
  expect(container.textContent).toContain('第 2 轮报告 · 独立复核员 · 待核实')
  expect(container.textContent).toContain(path)
  expect(container.textContent).not.toContain('round-1.md')
  expect(posts).toEqual([])
})
it('distinguishes reported passes, accepted scenarios, current and older receipts and explicit review without delivering', async () => {
  const state = pendingReview()
  const review = { id: 'review1', ticket_id: 'checker', assignment_id: 'check-attempt', receipt_id: 'receipt',
    at: new Date().toISOString(), plan_id: detail.task.plan_id!, through_seq: 42, commands: 8, file_changes: 1, event_digest: 'event-digest',
    receipt_digest: 'receipt-digest', outcome: 'supplement' as const, reason: '原结论未采信，只能补验对应场景。' }
  state.evidence_reviews = [review, { ...review, id: 'review2', receipt_id: 'historical', outcome: 'historical', reason: '保留旧版记录。' }]
  const command = vi.spyOn(h.engine, 'reviewTaskEvidence').mockReturnValue({
    ...detail, task: { ...detail.task, version: detail.task.version + 1 }, delivery: {
      ...state, unresolved_incident_ids: [], evidence_reviews: [...state.evidence_reviews, { ...review, id: 'review3' }],
    },
  })
  await act(async () => root.render(<View />))
  const summary = container.querySelector('.fc-acceptance')!
  for (const line of ['工作项完成 14/14', '验证员报告通过 28/28', '宿主已采信 0/28', '不能据此判定功能测试失败',
    '当前 4 份，历史 2 份', '待核查文件变化 3 条', '受阻验收阶段 4/4', '正式交付未完成', '原始报告',
    '当前计划 · 仅可独立补验', '历史记录 · 已归档', '保留旧版记录。', 'event-digest', 'receipt-digest']) expect(summary.textContent).toContain(line)
  const originals = [...container.querySelectorAll('summary')].filter(row => row.textContent?.includes('原始验收报告'))
  expect(originals[0]?.textContent).not.toContain('历史记录')
  expect(originals[0]?.textContent).toContain('原始结论未采信')
  expect(originals[1]?.textContent).toContain('历史记录')
  expect(posts).toEqual([])
  await click('复核验收证据')
  expect(command).toHaveBeenCalledOnce()
  expect(posts).toEqual([{ url: expect.stringContaining('/task-groups/' + detail.task.id + '/evidence-review'),
    body: { expected_version: detail.task.version }, key: expect.any(String) }])
  expect(summary.textContent).toContain('新增 1 条回执复核记录，核实 3 条文件变化')
  command.mockRestore()
})
it.each(['paused', 'revoked', 'cancelled', 'completed'])('retains evidence without a review action if %s', async condition => {
  pendingReview()
  if (condition === 'paused') detail.task.paused = true
  if (condition === 'revoked') detail.grant!.revoked_at = new Date().toISOString()
  if (condition === 'cancelled' || condition === 'completed') detail.task.stage = condition
  await act(async () => root.render(<View />))
  expect(container.textContent).toContain('验证员报告通过 28/28')
  expect(container.textContent).not.toContain('复核验收证据')
  expect(posts).toEqual([])
})
it('keeps the original reports and shows the host error if the evidence review is refused', async () => {
  pendingReview()
  await act(async () => root.render(<View />))
  await click('复核验收证据')
  expect(container.querySelector('.fc-acceptance [role="alert"]')).toBeTruthy()
  expect(container.textContent).toContain('原始验收报告')
  expect(container.textContent).not.toContain('证据复核完成')
  expect(posts).toHaveLength(1)
})
it('keeps the registration error, observed paths, declared scope and recovery conditions separate', async () => {
  detail.task.stage = 'waiting_input'
  delete detail.delivery!.manifest
  detail.task.blocked_items = [{
    kind: 'worker', ticket_id: 'checker', step_id: 'review', assignment_id: 'check-attempt',
    reason: '制作成员不能验收自己的成果。', affected_steps: ['publish'], paths: ['deploy/start.ps1'],
    diagnostic: { phase: 'registration', code: 'verification_not_independent', message: '制作成员不能验收自己的成果。',
      changed_paths: ['docs/chart.svg', 'docs/page.html'], affected_ids: ['result-file'], partial: true, review: [],
      resume_when: '核对验收对象及独立成员。' },
    resume_when: '核对验收对象及独立成员。',
  }, {
    kind: 'worker', ticket_id: 'old', step_id: 'legacy', reason: '旧记录缺少回执', affected_steps: [],
    paths: ['legacy.md'], resume_when: '核查旧回执。',
  }]
  await act(async () => root.render(<View />))
  const [row, old] = container.querySelectorAll('.fc-acceptance > section')
  expect(row?.textContent?.split('制作成员不能验收自己的成果。')).toHaveLength(2)
  expect(row?.querySelector('code')?.textContent).toBe('verification_not_independent')
  expect(row?.textContent).toContain('验收登记')
  expect(row?.textContent).toContain('涉及成果 核查结果.txt（版本 1）')
  expect(row?.textContent).toContain('文件变化记录不完整')
  const [observed, declared] = row!.querySelectorAll('details')
  expect(observed?.textContent).toContain('实际变化路径 · 2 项')
  expect([...observed!.querySelectorAll('p')].map(p => p.textContent)).toEqual(['docs/chart.svg', 'docs/page.html'])
  expect(declared?.textContent).toContain('计划声明路径 · 1 项')
  expect(declared?.querySelector('p')?.textContent).toBe('deploy/start.ps1')
  expect(row?.textContent).toContain('影响 publish')
  expect(row?.textContent).toContain('恢复条件 核对验收对象及独立成员。')
  expect(old?.textContent).toContain('旧记录缺少回执')
  expect(old?.textContent).not.toMatch(/实际变化路径|错误代码/)
  expect(posts).toEqual([])
})
it('shows one collapsed stage summary in Results with the same conditional release and evidence as file details', async () => {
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
  expect(container.querySelector('.fc-acceptance')).toBeNull()
  await click('概览')
  expect(container.querySelector('.fc-acceptance')).toBeNull()
  await click('成果 (1)')
  expect(container.querySelectorAll('.fc-acceptance')).toHaveLength(1)
  const summary = container.querySelector<HTMLDetailsElement>('[aria-label="成果与工具记录"] > .fc-acceptance')!
  expect(summary.open).toBe(false)
  await act(async () => summary.querySelector('summary')!.click())
  expect(summary.open).toBe(true)
  for (const label of expected) expect(summary.textContent).toContain(label)
  expect(container.querySelector('.fc-conversation-scroll .fc-acceptance')).toBeNull()
  await click('记忆')
  await click('成果 (1)')
  expect(container.querySelector<HTMLDetailsElement>('.fc-acceptance')!.open).toBe(false)
})
it('shows pending verification in the collapsed Results header even without files and resets on reopen', async () => {
  h.store.cluster.deliveries.save(detail.task.id, { artifacts: [], checks: [], incidents: [{
    id: 'incident', ticket_id: 'checker', assignment_id: 'check-attempt', agent_id: 'verifier', plan_hash: detail.plan!.hash,
    created_at: '', kind: 'unresolved', path: 'data/input.csv', reason: '验收期间输入文件变更',
  }] })
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}><TaskConversation id={detail.task.id} chatOnly compose /></PanelProvider>))
  await flush()
  expect(container.textContent).not.toContain('阶段验收')
  await click('概览')
  expect(container.textContent).not.toContain('阶段验收')
  await click('成果 (0)')
  const summary = container.querySelector<HTMLDetailsElement>('.fc-context-drawer .fc-acceptance')!
  expect(summary.querySelector('summary')?.textContent).toBe('阶段验收 · 尚未交付 · 1 处待核查')
  expect(summary.open).toBe(false)
  await act(async () => summary.querySelector('summary')!.click())
  expect(summary.open).toBe(true)
  expect(summary.textContent).toContain('待核查 · data/input.csv · 验收期间输入文件变更')
  await click('概览')
  expect(container.querySelector('.fc-acceptance')).toBeNull()
  await click('概览')
  expect(container.querySelector<HTMLDetailsElement>('.fc-acceptance')!.open).toBe(false)
  expect(posts).toEqual([])
})
it('shows completed files and evidence without a delivery confirmation action', async () => {
  detail.task.stage = 'completed'; detail.delivery!.manifest!.completed_at = new Date().toISOString()
  await act(async () => root.render(<View />))
  expect(container.textContent).toContain('核查结果.txt'); expect(container.textContent).toContain('任务已完成')
  expect(container.querySelector('a')!.getAttribute('href')).toContain('/results/result-file/download')
  expect(container.textContent).not.toContain('确认交付'); expect(document.querySelector('[role="dialog"]')).toBeNull()
  expect(posts).toEqual([])
})

it('keeps the original failing report and the controller decision distinct without labelling the delivery as verified', async () => {
  detail.task.stage = 'completed'
  const state = detail.delivery!, file = state.artifacts[0]!, check = state.checks[0]!
  file.file = { root_id: 'project:test', relative_path: file.name, state: 'ready' }
  check.status = 'failed'; check.evidence = '新会话完成修改，未能接续'
  state.receipts = [{ ...check, id: 'receipt', report_state: 'ready', raw_report: { summary: '功能正常，会话测试未通过' },
    inputs: [{ ...file, artifact_id: file.id }] }]
  state.stages = [{ step_id: 'verify', ticket_id: 'checker', title: '会话测试', conclusion: 'failed', reason: '新会话', next: '待总控决定',
    check_ids: [check.id], scenario_ids: [], affected: [], gaps: [] }]
  const at = new Date().toISOString()
  state.manifest = { ...state.manifest!, completed_at: at, verification: 'reported', scope: 'declared', receipt_ids: ['receipt'],
    master_decision: { action: 'deliver_with_issues', explanation: '交付结算器并说明协作问题', thread_id: 'master', turn_id: 'close', basis: 'reviewed', at } }
  await act(async () => root.render(<View />))
  expect(container.querySelector('[aria-label="总控交付决定"]')?.textContent).toContain('带已知问题交付')
  expect(container.querySelector('[aria-label="宿主交付记录"]')).toBeNull()
  for (const text of ['原始验收报告', '功能正常，会话测试未通过', '会话测试 · 未通过', '新会话完成修改，未能接续', '交付结算器并说明协作问题', '下载交付版本'])
    expect(container.textContent).toContain(text)
  expect(container.textContent).not.toMatch(/已通过独立验收|待总控决定|需返工|下载验收版本/)
  expect(container.querySelector('a')!.href).not.toContain('accepted=1')
  await click('预览')
  expect(document.querySelector('iframe')!.src).not.toContain('accepted=1')
  expect(posts).toEqual([])
})

it('keeps host notes out of chat and the master reply while exposing unresolved evidence in Results', async () => {
  const task = detail.task, state = detail.delivery!, manifest = state.manifest!, at = new Date().toISOString()
  const explanation = '先交付核查结果，真机验证还没有完成。'
  const notes = ['验收记录\n真机验证仍需复核。', '本次未选成果\ndraft.txt']
  task.stage = 'completed'
  manifest.completed_at = at
  manifest.verification = 'reported'
  manifest.scope = 'declared'
  manifest.master_decision = { action: 'deliver', explanation, thread_id: 'master', turn_id: 'close', basis: 'reviewed', at }
  manifest.host_notes = notes
  manifest.check_ids = []
  manifest.stages = [{ step_id: 'review', ticket_id: 'checker', title: '真机验证', conclusion: 'blocked',
    reason: '缺少真机', next: '待总控决定', check_ids: [], scenario_ids: [], affected: [], gaps: [] }]
  state.checks[0]!.review_reason = '工具记录待核查'
  h.store.cluster.groups.save(task)
  h.store.cluster.deliveries.save(task.id, state)
  h.orchestrator.memory.record(task.id, { scope: '', key: 'communication-reply:test', kind: 'agent.reply',
    role: 'orchestrator', actor: 'orchestrator', trust: 'context', content: explanation })
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}>
    <TaskConversation id={task.id} chatOnly />
  </PanelProvider>))
  await flush()
  const chat = container.querySelector('.fc-conversation-scroll')!
  expect(chat.textContent).toContain(explanation)
  expect(chat.textContent).not.toMatch(/真机验证仍需复核|draft\.txt/)
  await click('概览')
  await click('成果 (1)')
  const header = container.querySelector('.fc-acceptance > summary')!
  expect(header.textContent).toContain('总控决定正式交付')
  expect(header.textContent).toContain('0/1 个阶段通过')
  expect(container.querySelector('[aria-label="总控交付决定"] p')?.textContent).toBe(explanation)
  const records = container.querySelector<HTMLDetailsElement>('[aria-label="宿主交付记录"]')!
  expect(records.open).toBe(false)
  await act(async () => records.querySelector('summary')!.click())
  expect(records.open).toBe(true)
  expect([...records.querySelectorAll('p')].map(row => row.textContent)).toEqual(notes)
  expect(container.textContent).toContain('真机验证 · 受阻')
  expect(container.textContent).toContain('原始结论未采信')
  expect(container.textContent).not.toMatch(/已通过独立验收|待总控决定|下载验收版本/)
  expect(chat.textContent).not.toMatch(/真机验证仍需复核|draft\.txt/)
  expect(posts).toEqual([])
})

it('separates scenario outcomes, check results and unaccepted downloads in the output drawer', async () => {
  const state = detail.delivery!, file = state.artifacts[0]!, item = 'p4.android_and_web_full_prod_regression'
  delete state.manifest
  file.file = { root_id: 'project:test', relative_path: file.name, state: 'ready' }
  detail.plan!.steps = [{ id: 'review', title: '回归', role: 'verifier', depends_on: ['build'], acceptance: '验证回归',
    acceptance_items: [{ id: item, outcome: '安卓与网页端联合回归' }] }]
  const scenario = { ...state.checks[0]!, id: 'selected', item_id: item, artifact_ids: [file.id], environment: 'emulator' as const,
    input: '课堂', expected: '打开成功', actual: '通过', cases: 8, reproduce: '重新打开', untested: '真机' }
  state.scenarios = [scenario, { ...scenario, id: 'older', status: 'failed', method: '旧版验证', item_id: 'older-scenario' }]
  state.stages = [{ step_id: 'review', ticket_id: 'checker', title: '验证', conclusion: 'passed', reason: '已复测', next: '继续',
    check_ids: ['check'], scenario_ids: ['selected'], affected: [], gaps: [] }]
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}>
    <DeliveryResults compact detail={detail} showAcceptance={false} />
  </PanelProvider>))
  const [selected, prior] = container.querySelectorAll('.fc-result-scenarios summary')
  expect(selected!.textContent).toContain('安卓与网页端联合回归')
  expect(selected!.textContent).toContain('模拟器 · 8 个用例 · 通过')
  expect(selected!.textContent).not.toContain(item)
  expect(selected!.closest('details')!.textContent).toContain(item)
  expect(prior!.textContent).toContain('旧版验证')
  expect(prior!.textContent).toContain('未通过')
  expect(prior!.textContent).toContain('未用于当前结论')
  expect(container.querySelector('.fc-result-file small')!.textContent).toContain('检查通过')
  const [registered, working] = container.querySelectorAll<HTMLAnchorElement>('.fc-result-file a')
  expect(registered!.textContent).toBe('下载登记版本（未验收）')
  expect(registered!.href).toMatch(/\/download\?revision=1$/)
  expect(working!.textContent).toBe('下载当前工作版（未验收）')
  expect(working!.href).toMatch(/\/working$/)
})
it('keeps partial failed evidence separate from the selected retest under an inherited work item', async () => {
  const state = detail.delivery!, passed = state.checks[0]!, base = passed.plan_hash
  detail.task.continuity = { checker: { plan_hash: base, step_id: 'review', grant_id: 'old', envelope_id: 'old' } }
  detail.plan!.hash = 'next'
  const failed = { ...passed, id: 'prior', status: 'failed' as const, assignment_id: 'prior-try', evidence: '旧脚本解析失败' }
  state.checks.unshift(failed)
  state.receipts = [{ ...failed, report_state: 'blocked', inputs: [] }]
  passed.resolves = [failed.id]; passed.resolution = '原反例已复验'
  state.artifacts[0]!.replaces = 'prior-file'
  await act(async () => root.render(<View />))
  expect(container.textContent).toContain('验收工单受阻')
  expect(container.textContent).toContain('旧脚本解析失败')
  expect(container.textContent).toContain('原反例已复验')
  expect(container.textContent).toContain('替代版本')
  expect(container.querySelector('.fc-result-file')?.textContent).toContain('通过')
  expect(container.querySelector('.fc-result-file')?.textContent).not.toContain('未通过')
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
  const filesTab = [...container.querySelectorAll<HTMLButtonElement>('.fc-drawer-tabs [role="tab"]')].find(item => item.textContent?.startsWith('成果'))!
  await vi.waitFor(() => expect(filesTab.textContent).toBe('成果 (2)'))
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
it.each([false, true])('shows a refused resume in the original exchange without success or resend (host receipt: %s)', async host => {
  const id = detail.task.id, mid = crypto.randomUUID(), at = new Date().toISOString()
  const reason = '本次续接缺少原生会话回执。'
  const reply = host ? reason : '验收仍在等待处理。'
  h.store.cluster.events.add({ task_group_id: id, at, version: detail.task.version, type: 'conversation.replied',
    data: { id: mid, task_id: id, actor: 'local-owner', text: '？', created_at: at, state: 'replied', reply,
      control_rejection: { action: 'resume', code: 'native_reference_missing', reason, version: detail.task.version, host_receipt: host } } })
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}><TaskConversation id={id} chatOnly /></PanelProvider>))
  await flush()
  const answer = container.querySelector('[data-message-key="message-reply:' + mid + '"]')!
  expect(answer.textContent).toContain(reply)
  expect(answer.textContent?.split(reason)).toHaveLength(2)
  expect(answer.querySelector('.fc-message-status')?.textContent).toContain('未恢复执行')
  expect(answer.querySelector('header strong')?.textContent === '宿主').toBe(host)
  expect(container.textContent).not.toMatch(/已通过原授权校验并提交恢复|总控回复失败|重新发送/)
  expect(posts).toEqual([])
})
it('distinguishes a fresh same-plan session request from a confirmed native continuation', async () => {
  const id = detail.task.id, mid = crypto.randomUUID(), at = new Date().toISOString()
  h.store.cluster.events.add({ task_group_id: id, at, version: detail.task.version, type: 'conversation.replied',
    data: { id: mid, task_id: id, actor: 'local-owner', text: '按原计划恢复', created_at: at, state: 'replied',
      reply: '申请继续原工作项。', control: { action: 'resume', version: detail.task.version, fresh_ticket_ids: ['blocked-worker'] } } })
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}><TaskConversation id={id} chatOnly /></PanelProvider>))
  await flush()
  const status = container.querySelector('[data-message-key="message-reply:' + mid + '"] .fc-message-status')?.textContent
  expect(status).toContain('已申请在原计划内为原工作项新建会话')
  expect(status).not.toMatch(/已确认续接|已启动|已通过原授权校验并提交恢复/)
  expect(posts).toEqual([])
})
it.each(['legacy', 'typed', 'unknown'] as const)('uses the same AGY resend gate on the button and the API (%s)', async kind => {
  const id = detail.task.id, messageId = crypto.randomUUID()
  const message = { id: messageId, task_id: id, actor: 'local-owner', text: '测试消息', state: 'failed', created_at: new Date().toISOString(),
    error: kind === 'typed' ? 'startup timeout' : '总控模型调用失败。原生 AGY 启动超时，未发送本轮内容。',
    ...(kind !== 'legacy' && { submission: { runtime: 'antigravity_cli', stage: 'startup_timeout', state: kind === 'typed' ? 'not_sent' : 'unknown' } }) }
  h.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: detail.task.version, type: 'conversation.failed', data: message })
  await act(async () => root.render(<PanelProvider loadState={false} t={((key: string) => key) as T}><TaskConversation id={id} chatOnly /></PanelProvider>))
  await flush()
  expect(container.textContent?.includes('重新发送')).toBe(kind !== 'unknown')
  const retry = () => h.orchestrator.resendMessage(id, messageId, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  if (kind === 'unknown') expect(retry).toThrow('状态已变更')
  else expect(retry().text).toBe(message.text)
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
