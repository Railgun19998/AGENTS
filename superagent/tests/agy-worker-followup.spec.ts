import { expect, it, vi } from 'vitest'
import { deliveryHost } from './fixtures/task-delivery.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { TaskMemory } from '../src/cluster/memory.ts'

const diagnostic = { category: 'authentication_required', requested_mode: 'auto', os_sandbox: 'requested_unverified', prompt_sent: false }
const unsafeDiagnostic = { ...diagnostic, stderr: 'private-stderr-sentinel', credentials: 'private-credential-sentinel', message: 'private-message-sentinel' }

it('persists only structured AGY diagnostics through the actual dispatcher event path', async () => {
  const host = deliveryHost({ async run(_role, _input, _schema, _signal, _config, session) {
    session!.event('session.diagnostic', unsafeDiagnostic)
    session!.event('session.diagnostic', { ...unsafeDiagnostic, category: 'stderr', hint: 'network', truncated: true, prompt_sent: true })
    throw new Error('原生 AGY 需要登录验证。')
  } })
  try {
    const id = host.prepare().task.id; host.effects.start(); await host.effects.idle()
    const events = host.store.cluster.events.list(0, id, 200).filter(row => row.type === 'native.session.diagnostic')
    expect(events).toHaveLength(2)
    expect(events[0]!.data).toMatchObject(diagnostic)
    expect(events[1]!.data).toMatchObject({ category: 'stderr', hint: 'network', truncated: true, prompt_sent: true })
    expect(JSON.stringify(events)).not.toMatch(/private-(?:stderr|credential|message)-sentinel/)
  } finally { await host.close() }
})

it.each(['authentication_required', 'mode_unavailable', 'startup_incomplete'])('retains %s diagnostics and sanitized native errors in ordinary chat', async category => {
  const message = category === 'authentication_required' ? '原生 AGY 需要登录验证：可能未登录，或代理/网络异常导致静默刷新令牌失败。' : '原生 AGY 未提供所选权限模式 auto。'
  const host = clusterHost({ async run(_role, _text, _schema, _signal, _config, session) {
    session!.event('session.diagnostic', { ...unsafeDiagnostic, category })
    throw new Error(message)
  } })
  try {
    const first = await host.request('POST', 'conversations', { text: 'synthetic diagnostic only' }, { 'idempotency-key': crypto.randomUUID() })
    const id = first.body.conversation.id
    await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('failed'))
    const page = host.orchestrator.conversations.page(id, 'local-owner')
    expect(page.messages[0]!.error).toBe(message)
    expect(Date.parse(page.messages[0]!.failed_at!)).toBeGreaterThanOrEqual(Date.parse(page.messages[0]!.created_at))
    expect(page.messages[0]!.replied_at).toBeUndefined()
    expect(page.tools?.events).toMatchObject([{ type: 'session.diagnostic', message_id: first.body.messages[0].id, diagnostic: { ...diagnostic, category } }])
    expect(JSON.stringify(page.tools)).not.toMatch(/private-(?:stderr|credential|message)-sentinel/)
  } finally { host.close() }
})

it('uses the closed input for a historical failure without changing the saved message', async () => {
  const host = clusterHost({ async run() { throw new Error('fixture') } })
  try {
    const first = await host.request('POST', 'conversations', { text: 'history' }, { 'idempotency-key': crypto.randomUUID() })
    const id = first.body.conversation.id, messageId = first.body.messages[0].id
    const key = 'master-chat-message:' + id + ':' + messageId
    await vi.waitFor(() => expect(host.store.get<any>(key)?.state).toBe('failed'))
    const message = host.store.get<any>(key)
    expect(message.failed_at).toBeTruthy()
    delete message.failed_at
    host.store.set(key, message)
    const closed = new Date(Date.parse(message.created_at) + 26000).toISOString()
    host.store.set('output-input:' + id + ':' + messageId, { state: 'ended_without_answer', closed_at: closed })
    expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]!.failed_at).toBe(closed)
    expect(host.store.get<any>(key).failed_at).toBeUndefined()
  } finally { host.close() }
})

it('keeps unclassified chat errors private', async () => {
  const host = clusterHost({ async run() { throw new Error('private-stderr-sentinel') } })
  try {
    const first = await host.request('POST', 'conversations', { text: 'synthetic unknown error' }, { 'idempotency-key': crypto.randomUUID() })
    const id = first.body.conversation.id
    await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('failed'))
    expect(host.orchestrator.conversations.page(id, 'local-owner').messages[0]!.error).toContain('总控回复失败')
  } finally { host.close() }
})

it.each([3800, 5200])('converges duplicate references and mixed long/short reports at the 18000 serialized limit (%i)', async length => {
  let observed: any, taskId = '', injected = false
  const context = TaskMemory.prototype.context
  const host = deliveryHost({ async run(role, input) {
    if (role !== 'verifier') return { thread_id: 'producer', turn_id: 'p', output: { state: 'ready', summary: 'short source 0 MPa; null' } }
    observed = JSON.parse(input)
    return { thread_id: 'verifier', turn_id: 'v', output: { response: { state: 'blocked', summary: 'synthetic payload inspected' } } }
  } })
  const spy = vi.spyOn(TaskMemory.prototype, 'context').mockImplementation(function (this: TaskMemory, id, actor, ticketId) {
    if (id === taskId && ticketId && host.store.tickets.get(ticketId)?.cluster?.role === 'verifier' && !injected) {
      injected = true
      const source = host.store.cluster.groups.get(id)!.ticket_ids.map(key => host.store.tickets.get(key)!).find(row => row.cluster?.role === 'executor')!
      const duplicate = JSON.stringify(source.assignments.at(-1)!.report)
      const contents = [...Array.from({ length: 36 }, () => duplicate), ...Array.from({ length: 3 }, (_, i) => `long-${i}: 0.012300 MPa; null; ` + 'x'.repeat(length)), 'short-A: 0', 'short-B: null']
      contents.forEach((content, i) => this.record(id, { scope: ticketId, key: `mixed-${i}`, kind: 'worker.report', actor: 'runtime', trust: 'context', content }))
    }
    return context.call(this, id, actor, ticketId)
  })
  try {
    taskId = host.prepare().task.id; host.effects.start(); await host.effects.idle()
    expect(injected).toBe(true)
    expect(observed, host.store.cluster.groups.get(taskId)?.blocker).toBeDefined()
    const zone = [...observed.dependencies.map((row: any) => JSON.stringify(row.report)),
      ...observed.delivery_candidates.map((row: any) => row.report_original ? JSON.stringify({ report_original: row.report_original, report_projection: row.report_projection }) : JSON.stringify(row.report_text)),
      ...observed.memory.recent.filter((row: any) => ['worker.report', 'handoff', 'file.handoff'].includes(row.kind)).map((row: any) => JSON.stringify(row.content))]
    expect(zone.every(row => row.length <= 3200)).toBe(true)
    expect(zone.reduce((sum, row) => sum + row.length, 0)).toBeLessThanOrEqual(18000)
    expect(observed.memory.recent.filter((row: any) => row.content.includes('worker_report_reference_v1')).length).toBeGreaterThanOrEqual(36)
    expect(host.store.memory.entries.list(taskId, ticketIdForVerifier(), 0, 1000).find(row => row.key.startsWith('mixed-36:'))!.content).toContain('x'.repeat(length))
    function ticketIdForVerifier() { return host.store.cluster.groups.get(taskId)!.ticket_ids.find(id => host.store.tickets.get(id)?.cluster?.role === 'verifier')! }
  } finally { spy.mockRestore(); await host.close() }
})

it('sends current plan steps once while retaining current and historical original identities', async () => {
  let observed: any, id = ''
  const host = deliveryHost({ async run(_role, input) {
    observed = JSON.parse(input)
    return { thread_id: 'worker', turn_id: 'w', output: { state: 'blocked', summary: 'synthetic plan inspected' } }
  } })
  try {
    const detail = host.prepare(); id = detail.task.id
    const old = { ...detail.plan!, id: 'historical-plan', hash: 'old-hash', revision: 1 }
    new TaskMemory(host.store).record(id, { scope: '', key: 'old-plan', kind: 'plan', actor: 'host', trust: 'context', content: JSON.stringify(old) })
    host.effects.start(); await host.effects.idle()
    expect(observed.plan_projection.steps).toHaveLength(1)
    const plans = observed.memory.recent.filter((row: any) => row.kind === 'plan').map((row: any) => ({ ...JSON.parse(row.content), seq: row.seq }))
    const current = plans.find((row: any) => row.plan.id === detail.plan!.id)
    expect(current.plan).toEqual({ id: detail.plan!.id, revision: detail.plan!.revision, hash: detail.plan!.hash })
    expect(current.original.ref).toMatch(/^memory:/)
    expect(plans.find((row: any) => row.plan.id === 'historical-plan').original.ref).toMatch(/^memory:/)
    expect(JSON.parse(host.store.memory.entries.get(current.seq)!.content).steps).toHaveLength(2)
  } finally { await host.close() }
})
