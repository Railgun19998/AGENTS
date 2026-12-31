import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { clusterHost } from './fixtures/cluster.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { tokenUsage } from '../src/cluster/token-usage.ts'

let host: ReturnType<typeof clusterHost>
const tempDirs: string[] = []
afterEach(async () => {
  await host?.orchestrator.closeAndDrain()
  host?.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const owner = 'local-owner'
const project_id = 'fixture-project'
const post = (path: string, body: unknown, key: string = crypto.randomUUID()) =>
  host.request('POST', path, body, { 'idempotency-key': key })
const reply = (output: unknown, thread_id = 'thread-default') =>
  ({ thread_id, turn_id: crypto.randomUUID(), output })

function makeProjectDir(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'agents-consult-proj-'))
  tempDirs.push(dir)
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, 'utf8')
  const project = host.store.cluster.projects.get(project_id)!
  host.store.cluster.projects.save({ ...project, working_directory: dir })
  return dir
}

it('1) completes an ordinary chat independently without creating tasks or consultations', async () => {
  const run = vi.fn<Reasoner['run']>(async () => reply({ response: { title: '代码解释', reply: '这是直接由总控独立完成的回答。' } }))
  host = clusterHost({ run })
  const { body } = await post('conversations', { project_id, text: '解释这段逻辑，你自己看就行', mode: 'chat' })
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(body.conversation.id, owner).messages[0]?.state).toBe('replied'))
  const page = host.orchestrator.conversations.page(body.conversation.id, owner)
  expect(page.messages[0]?.reply).toBe('这是直接由总控独立完成的回答。')
  expect(page.consultations).toEqual([])
  expect(page.participants).toEqual([])
  expect(host.store.cluster.groups.list()).toHaveLength(0)
})

it('2-4) runs master and multiple subagents truly in parallel without creating a formal plan or TaskGroup', async () => {
  let researcherStarted!: () => void
  let analystStarted!: () => void
  const researcherReady = new Promise<void>(r => { researcherStarted = r })
  const analystReady = new Promise<void>(r => { analystStarted = r })
  let releaseSubagents!: () => void
  const subagentGate = new Promise<void>(r => { releaseSubagents = r })
  let masterContinuedWhileSubagentsRunning = false
  let activeSubagents = 0
  let maxConcurrentSubagents = 0
  let masterRound = 0

  const run = vi.fn<Reasoner['run']>(async (role, input, _schema, _signal, config, session) => {
    const context = JSON.parse(input)
    if (role === 'orchestrator') {
      masterRound++
      if (masterRound === 1) {
        return reply({
          response: {
            action: 'consult_agents',
            mode: 'continue',
            note: '已委派研究与分析成员并行查证',
            requests: [
              { agent_id: 'researcher', question: '检索相关文献来源' },
              { agent_id: 'analyst', question: '复核实验指标统计口径' },
            ],
          },
        })
      }
      if (masterRound === 2) {
        // Wait until BOTH subagents have genuinely started so overlap is proved deterministically.
        await Promise.all([researcherReady, analystReady])
        masterContinuedWhileSubagentsRunning = activeSubagents === 2
        // Release subagents after proving master ran concurrently with them.
        return reply({
          response: {
            action: 'wait_consultations',
            master_notes: '总控同步完成原始实验数据趋势分析：均值 12.4。',
          },
        })
      }
      expect(context.master_parallel_notes).toContain('均值 12.4')
      expect(context.consultation_results).toHaveLength(2)
      expect(context.consultation_results.every((item: any) => item.state === 'completed')).toBe(true)
      return reply({
        response: {
          title: '数据与文献综合分析',
          reply: `综合结论：${context.master_parallel_notes}；文献：${context.consultation_results.find((c: any) => c.agent_id === 'researcher').reply}；复核：${context.consultation_results.find((c: any) => c.agent_id === 'analyst').reply}`,
        },
      })
    }

    // Subagent execution: verify strict readonly + no_subagents even when master is full!
    expect(session?.read_only).toBe(true)
    expect(session?.no_subagents).toBe(true)
    expect(session?.permission_mode).toBe('ask')
    expect(session?.file_permission_mode).toBe('full')
    config?.on_token_usage?.({ id: 'call-' + role, kind: 'request', counts: { input_tokens: 120, output_tokens: 40, total_tokens: 160 } })
    activeSubagents++
    maxConcurrentSubagents = Math.max(maxConcurrentSubagents, activeSubagents)
    if (role === 'researcher') researcherStarted()
    if (role === 'analyst') analystStarted()
    await Promise.race([
      subagentGate,
      new Promise<void>(r => _signal.addEventListener('abort', () => r(), { once: true })),
    ])
    activeSubagents--
    return reply({
      state: 'completed',
      reply: role === 'researcher' ? '找到 2026 年对照文献 Smith et al.' : '统计口径一致，零值与缺失值已区分。',
      evidence: [role === 'researcher' ? 'doi:10.1000/smith-2026' : 'data.csv#L1-L20'],
      read_scope: ['data.csv'],
    }, 'thread-' + role)
  })

  host = clusterHost({ run })
  makeProjectDir({ 'data.csv': 'x,y\n1,12.4\n' })
  const saved = await host.request('PUT', 'projects/' + project_id + '/permission', { expected_version: 0, permission_mode: 'full' },
    { 'idempotency-key': 'project-full' })
  expect(saved.status).toBe(200)
  const { body } = await post('conversations', { project_id, text: '分析实验数据并查文献', mode: 'chat', permission_mode: 'ask' })
  const convId = body.conversation.id

  // Wait until master has entered waiting_consultations (proving slot release while subagents are still running).
  await vi.waitFor(() => {
    const msg = host.orchestrator.conversations.page(convId, owner).messages[0]
    expect(msg?.state).toBe('running')
    expect(msg?.waiting_consultations).toBe(true)
  })
  expect(masterContinuedWhileSubagentsRunning).toBe(true)
  expect(maxConcurrentSubagents).toBe(2)

  releaseSubagents()

  await vi.waitFor(() => {
    const page = host.orchestrator.conversations.page(convId, owner)
    expect(page.messages[0]?.state).toBe('replied')
  })
  const page = host.orchestrator.conversations.page(convId, owner)
  expect(page.messages[0]?.reply).toContain('均值 12.4')
  expect(page.messages[0]?.reply).toContain('Smith et al.')
  expect(page.messages[0]?.reply).toContain('零值与缺失值已区分')
  // Zero formal TaskGroup, Ticket, or Grant created.
  expect(host.store.cluster.groups.list()).toHaveLength(0)
  expect(host.store.tickets.list()).toHaveLength(0)
  // Real participants and token usage attributed to conversationId + agent_id.
  expect(page.participants?.map(p => [p.agent_id, p.state]).sort()).toEqual([
    ['analyst', 'completed'],
    ['researcher', 'completed'],
  ])
  const researcherUsage = tokenUsage(host.store, new Date(), { task_id: convId, agent_id: 'researcher' })
  expect(researcherUsage.cumulative.total_tokens).toBe(160)
})

it('5) supports clarification, follow-up, adding a second member, deduplication and budget cap', async () => {
  let masterRound = 0
  const run = vi.fn<Reasoner['run']>(async (role, input) => {
    const context = JSON.parse(input)
    if (role === 'orchestrator') {
      masterRound++
      if (masterRound === 1) {
        return reply({
          response: {
            action: 'consult_agents',
            mode: 'wait',
            requests: [{ agent_id: 'researcher', question: '查文献 A' }],
          },
        })
      }
      if (masterRound === 2) {
        const first = context.consultation_results[0]
        expect(first.state).toBe('needs_clarification')
        expect(first.clarification).toContain('是否限定年份')
        // Follow up with researcher AND add analyst based on intermediate result.
        return reply({
          response: {
            action: 'consult_agents',
            mode: 'wait',
            requests: [
              { agent_id: 'researcher', question: '限定 2024-2026 年继续检索', follow_up_of: first.id },
              { agent_id: 'analyst', question: '交叉核对引用数据' },
            ],
          },
        })
      }
      if (masterRound === 3) {
        // Attempt exceeding total budget of 4 (already 3 calls; requesting 2 more should be rejected gracefully).
        return reply({
          response: {
            action: 'consult_agents',
            mode: 'wait',
            requests: [
              { agent_id: 'verifier', question: '额外核查 1' },
              { agent_id: 'executor', question: '额外核查 2' },
            ],
          },
        })
      }
      const budgetError = context.consultation_results.find((item: any) => item.error === 'total_budget_exceeded')
      expect(budgetError).toBeTruthy()
      return reply({ response: { title: '追问与追加成员汇总', reply: '已完成追问与交叉核对，超出预算的额外核查已说明未执行。' } })
    }
    if (role === 'researcher') {
      if (!context.prior_consultation) {
        return reply({ state: 'needs_clarification', reply: '需要确认检索时间范围', clarification: '是否限定年份？', evidence: [], read_scope: [] })
      }
      expect(context.prior_consultation.question).toBe('查文献 A')
      return reply({ state: 'completed', reply: '2024-2026 文献检索完成', evidence: ['ref-2025'], read_scope: [] })
    }
    return reply({ state: 'completed', reply: '交叉核对无异常', evidence: ['check-1'], read_scope: [] })
  })

  host = clusterHost({ run })
  const { body } = await post('conversations', { project_id, text: '先查文献再交叉核对', mode: 'chat' })
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(body.conversation.id, owner).messages[0]?.state).toBe('replied'))
  const page = host.orchestrator.conversations.page(body.conversation.id, owner)
  expect(page.consultations).toHaveLength(3)
  expect(page.messages[0]?.reply).toContain('超出预算')
})

it('12) enforces offline network_access=false and unassigned-chat no-directory isolation', async () => {
  let subagentSession: any = 'unset'
  let subagentInput: any
  const run = vi.fn<Reasoner['run']>(async (role, input, _schema, _signal, _config, session) => {
    const context = JSON.parse(input)
    if (role === 'orchestrator') {
      if (!context.consultation_results?.length) {
        expect(session?.network_access).toBe(false)
        return reply({ response: { action: 'consult_agents', mode: 'wait', requests: [{ agent_id: 'researcher', question: '仅根据附件分析' }] } })
      }
      return reply({ response: { title: '离线未归属分析', reply: '已离线分析附件。' } })
    }
    subagentSession = session
    subagentInput = context
    return reply({ state: 'completed', reply: '基于提供附件完成离线分析', evidence: ['note.txt'], read_scope: ['note.txt'] })
  })

  host = clusterHost({ run })
  const upload = await post('attachments', { name: 'note.txt', data: Buffer.from('offline data').toString('base64') })
  // Unassigned chat (no project_id) + network_access: false
  const { body } = await post('conversations', { text: '离线分析附件', mode: 'chat', network_access: false, attachment_ids: [upload.body.id] })
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(body.conversation.id, owner).messages[0]?.state).toBe('replied'))
  // No project dir => no native fs session, no PlanningProbe, no PlanningWeb!
  expect(subagentSession).toBeUndefined()
  expect(subagentInput.project.files_available).toBe(false)
  expect(subagentInput.network_access).toBe(false)
  expect(subagentInput.project_probe_capability).toBeUndefined()
  expect(subagentInput.planning_web_capability).toBeUndefined()
})

it.each([false, true])('limits each consultation to the selected originals, including list and read (project=%s)', async assigned => {
  let round = 0, childRound = 0
  const child: { text: string; paths: string[]; ids: string[] }[] = []
  const done = { title: '已核对', reply: '完成' }
  let old: string, selected: string
  const run = vi.fn<Reasoner['run']>(async (role, text, _schema, _signal, cfg, session) => {
    if (role === 'orchestrator') {
      round++
      if (round === 1 || round >= 4) return reply({ response: done })
      return reply({ response: { action: 'consult_agents', mode: 'wait', requests: [
        { agent_id: 'researcher', question: '仅查选中资料', attachment_ids: [round === 2 ? old : selected] },
      ] } })
    }
    child.push({ text, paths: session?.read_paths ?? [], ids: cfg?.attachments?.map(file => file.id) ?? [] })
    childRound++
    const response = childRound === 1 ? { action: 'list_attachments', offset: 0 }
      : childRound === 2 ? { action: 'read_attachments', attachment_ids: [old] }
        : { state: 'completed', reply: '已核对', evidence: [], read_scope: [] }
    return reply({ response, attachment_notes: [] }, 'child-thread')
  })
  host = clusterHost({ run })
  if (assigned) makeProjectDir({})
  const upload = async (name: string) => assigned
    ? (await host.store.cluster.attachments.receive(name, (async function* () { yield Buffer.from(name) })(), owner, crypto.randomUUID())).id
    : (await post('attachments', { name, data: Buffer.from(name).toString('base64') })).body.id
  old = await upload('old-secret.txt')
  const { body } = await post('conversations', { project_id: assigned ? project_id : undefined,
    text: '先前的问题', mode: 'chat', attachment_ids: [old] })
  const id = body.conversation.id, page = () => host.orchestrator.conversations.page(id, owner)
  await vi.waitFor(() => expect(page().messages[0]?.state).toBe('replied'))
  selected = await upload('chosen.txt')
  const other = await upload('other.txt')
  await post('conversations/' + id + '/messages', { text: '部分资料授权协作', attachment_ids: [selected, other] })
  await vi.waitFor(() => expect(page().messages[1]?.state, page().messages[1]?.error).toBe('replied'))
  expect(page().consultations).toHaveLength(1)
  expect(page().consultations?.[0]).toMatchObject({ attachment_ids: [selected], state: 'completed' })
  expect(child).toHaveLength(3)
  expect(child[1]!.text).toContain('chosen.txt')
  expect(child[2]!.text).toContain('附件不属于当前对话或任务的本轮读取范围')
  expect(JSON.stringify(child)).not.toMatch(/old-secret\.txt|other\.txt/)
  expect(child.flatMap(c => c.ids).every(file => file === selected)).toBe(true)
  if (assigned) expect(child.every(c => c.paths.length === 1)).toBe(true)
})
it('14) handles partial failure, user stop cancellation, restart recovery, and conversation deletion cleanup', async () => {
  // Case A: Partial success + partial failure synthesized truthfully
  const runA = vi.fn<Reasoner['run']>(async (role, input) => {
    const context = JSON.parse(input)
    if (role === 'orchestrator') {
      if (!context.consultation_results?.length) {
        return reply({
          response: {
            action: 'consult_agents',
            mode: 'wait',
            requests: [
              { agent_id: 'researcher', question: '正常成员' },
              { agent_id: 'analyst', question: '会失败的成员' },
            ],
          },
        })
      }
      const ok = context.consultation_results.find((c: any) => c.agent_id === 'researcher')
      const bad = context.consultation_results.find((c: any) => c.agent_id === 'analyst')
      expect(ok.state).toBe('completed')
      expect(bad.state).toBe('failed')
      return reply({ response: { title: '部分失败汇总', reply: `研究完成：${ok.reply}；分析失败：${bad.error}` } })
    }
    if (role === 'analyst') throw new Error('模型 API 连接中断')
    return reply({ state: 'completed', reply: '证据已核实', evidence: ['src-1'], read_scope: [] })
  })
  host = clusterHost({ run: runA })
  const chatA = await post('conversations', { project_id, text: '并行查证并容错', mode: 'chat' })
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(chatA.body.conversation.id, owner).messages[0]?.state).toBe('replied'))
  expect(host.orchestrator.conversations.page(chatA.body.conversation.id, owner).messages[0]?.reply).toContain('分析失败')
  // Delete conversation A and verify all consultation KV records are cleaned up.
  const listed = host.orchestrator.conversations.list(owner).find(c => c.id === chatA.body.conversation.id)!
  expect(host.store.keys('consultation:' + chatA.body.conversation.id + ':')).toHaveLength(2)
  const del = await host.request('DELETE', `conversations/${chatA.body.conversation.id}`, { expected_token: listed.delete_token }, { 'idempotency-key': 'del-a' })
  expect(del.status).toBe(200)
  expect(host.store.keys('consultation:' + chatA.body.conversation.id + ':')).toHaveLength(0)

  // Case B: User stops conversation while consultation is running -> consultation is cancelled & aborted.
  let subSignal: AbortSignal | undefined
  let started!: () => void
  const runningPromise = new Promise<void>(r => { started = r })
  await host.orchestrator.closeAndDrain(); host.close()
  host = clusterHost({
    run: vi.fn<Reasoner['run']>(async (role, input, _schema, signal) => {
      if (role === 'orchestrator') {
        return reply({ response: { action: 'consult_agents', mode: 'wait', requests: [{ agent_id: 'researcher', question: '长任务' }] } })
      }
      subSignal = signal
      started()
      await new Promise((_yes, no) => signal.addEventListener('abort', () => no(new Error('aborted')), { once: true }))
      return reply({ state: 'completed', reply: 'never', evidence: [], read_scope: [] })
    }),
  })
  const chatB = await post('conversations', { project_id, text: '测试停止', mode: 'chat' })
  await runningPromise
  const stopRes = await post(`conversations/${chatB.body.conversation.id}/stop`, {})
  expect(stopRes.status).toBe(200)
  expect(subSignal?.aborted).toBe(true)
  const pageB = host.orchestrator.conversations.page(chatB.body.conversation.id, owner)
  expect(pageB.messages[0]?.state).toBe('cancelled')
  expect(pageB.consultations?.[0]?.state).toBe('cancelled')

  // Case C: Restart recovery preserves completed consultations and fails/cancels interrupted ones without replay.
  const chatC = host.orchestrator.conversations.create({ project_id, title: '重启恢复' }, { actor: owner, idempotency_key: 'c' }).conversation
  host.store.set(`consultation:${chatC.id}:c-done`, {
    id: 'c-done', conversation_id: chatC.id, message_id: 'm1', message_seq: 1, owner, project_id,
    agent_id: 'researcher', agent_name: '研究', role: 'researcher', runtime: 'codex_app_server', agent_version: 0,
    question: '已完成', attachment_ids: [], read_only: true, network_access: true, attempt: 1, round: 1,
    state: 'completed', reply: '已保存结论', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), idempotency_key: 'k1',
  })
  host.store.set(`consultation:${chatC.id}:c-run`, {
    id: 'c-run', conversation_id: chatC.id, message_id: 'm1', message_seq: 1, owner, project_id,
    agent_id: 'analyst', agent_name: '分析', role: 'analyst', runtime: 'codex_app_server', agent_version: 0,
    question: '运行中', attachment_ids: [], read_only: true, network_access: true, attempt: 1, round: 1,
    state: 'running', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), idempotency_key: 'k2',
  })
  host.store.set(`consultation:${chatC.id}:c-queue`, {
    id: 'c-queue', conversation_id: chatC.id, message_id: 'm1', message_seq: 1, owner, project_id,
    agent_id: 'verifier', agent_name: '验证', role: 'verifier', runtime: 'codex_app_server', agent_version: 0,
    question: '排队中', attachment_ids: [], read_only: true, network_access: true, attempt: 1, round: 1,
    state: 'queued', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), idempotency_key: 'k3',
  })
  host.orchestrator.recover()
  expect(host.orchestrator.consultations.get(chatC.id, 'c-done')?.state).toBe('completed')
  expect(host.orchestrator.consultations.get(chatC.id, 'c-run')?.state).toBe('failed')
  expect(host.orchestrator.consultations.get(chatC.id, 'c-queue')?.state).toBe('cancelled')
})

it('does not run a member that was disabled while queued', async () => {
  const run = vi.fn<Reasoner['run']>(async (role, input) => {
    const context = JSON.parse(input)
    if (role === 'orchestrator') {
      if (!context.consultation_results?.length) {
        return reply({ response: { action: 'consult_agents', mode: 'wait', requests: [{ agent_id: 'researcher', question: '将被停用' }] } })
      }
      return reply({ response: { title: '成员停用处理', reply: '已收到成员失败状态。' } })
    }
    return reply({ state: 'completed', reply: 'ok', evidence: [], read_scope: [] })
  })
  host = clusterHost({ run })
  const cfg = new ClusterSettings(host.store)
  const researcher = cfg.read().agents.find(a => a.id === 'researcher')!
  // Disable researcher before dispatching -> dispatch rejects cleanly and master handles it.
  const { id, version, ...fields } = researcher
  cfg.saveAgent(id, { ...fields, enabled: false, expected_version: version }, { actor: owner, idempotency_key: 'disable-res' })
  const { body } = await post('conversations', { project_id, text: '查一下资料', mode: 'chat' })
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(body.conversation.id, owner).messages[0]?.state).toBe('replied'))
  expect(run.mock.calls.filter(c => c[0] === 'researcher')).toHaveLength(0)
})

it.each([['queue', 3, false], ['auto', 1, true]] as const)('resumes the original consultation before %s follow-ups (%i)', async (delivery, count, fail) => {
  const gate = Promise.withResolvers<void>(), goals: string[] = []
  const run = vi.fn<Reasoner['run']>(async (role, input) => {
    if (role !== 'orchestrator') {
      await gate.promise
      if (fail) throw new Error('consultation failed')
      return reply({ state: 'completed', reply: '完成', evidence: [], read_scope: [] }, 'consult')
    }
    const { goal, consultation_results } = JSON.parse(input)
    goals.push(goal)
    if (goal === 'original' && !consultation_results?.length) return reply({ response: {
      action: 'consult_agents', mode: 'wait', requests: [{ agent_id: 'researcher', question: '查证' }] } })
    return reply({ response: { title: '答复', reply: goal } })
  })
  host = clusterHost({ run })
  const id = (await post('conversations', { project_id, text: 'original' })).body.conversation.id
  const rows = () => host.orchestrator.conversations.page(id, owner).messages
  try {
    await vi.waitFor(() => expect(rows()[0]?.waiting_consultations).toBe(true))
    for (let n = 1; n <= count; n++)
      expect((await post('conversations/' + id + '/messages', { text: 'follow-' + n, ...(delivery === 'queue' && { delivery }) })).status).toBe(200)
    expect(goals).toEqual(['original'])
  } finally { gate.resolve() }
  await vi.waitFor(() => expect(rows().map(row => row.state)).toEqual(Array(count + 1).fill('replied')))
  expect(goals).toEqual(['original', 'original', ...Array.from({ length: count }, (_, i) => 'follow-' + (i + 1))])
})

it('prevents slot deadlock when 7 concurrent conversations all wait on consultations', async () => {
  const run = vi.fn<Reasoner['run']>(async (role, input) => {
    const context = JSON.parse(input)
    if (role === 'orchestrator') {
      if (!context.consultation_results?.length) {
        return reply({ response: { action: 'consult_agents', mode: 'wait', requests: [{ agent_id: 'researcher', question: '并发查证 ' + context.goal }] } })
      }
      return reply({ response: { title: context.goal, reply: '完成：' + context.consultation_results[0].reply } })
    }
    return reply({ state: 'completed', reply: '结果-' + context.question, evidence: [], read_scope: [] }, 'res-' + context.consultation_id)
  })
  host = clusterHost({ run })
  const created = await Promise.all(Array.from({ length: 7 }, (_, i) =>
    post('conversations', { project_id, text: `并发会话-${i + 1}`, mode: 'chat' })))
  await vi.waitFor(() => {
    for (const res of created) {
      expect(host.orchestrator.conversations.page(res.body.conversation.id, owner).messages[0]?.state).toBe('replied')
    }
  }, { timeout: 5000 })
})

it('routes read-only consultations by custom member id and hides disabled profiles and private rules', async () => {
  let chosen = '', disabled = ''
  const run = vi.fn<Reasoner['run']>(async (role, input, _schema, _signal, config) => {
    if (role !== 'orchestrator') {
      expect(config?.agent.id).toBe(chosen)
      expect(config?.prompt_purpose).toBe('consultation')
      return reply({ state: 'completed', reply: '已核查', evidence: [], read_scope: [] })
    }
    const context = JSON.parse(input)
    if (context.consultation_results?.length) {
      expect(context.consultation_results[0].state).toBe('completed')
      return reply({ response: { title: '结果', reply: '已核查' } })
    }
    expect(context.available_agents).toContainEqual({ id: chosen, name: '清洗', role: '数据处理', description: '检查缺失值',
      runtime: 'codex_app_server', model: 'custom-model', skills: [{ name: '统计' }] })
    expect(context.available_agents).not.toContainEqual(expect.objectContaining({ id: disabled }))
    return reply({ response: { action: 'consult_agents', mode: 'wait', requests: [{ agent_id: chosen, question: '检查' }] } })
  })
  host = clusterHost({ run })
  for (const name of ['停用', '清洗']) {
    const { body } = await post('agent-profiles', { name, role: '数据处理', description: '检查缺失值', runtime: 'codex_app_server',
      model: 'custom-model', enabled: name === '清洗', agent_md: '私有规则', skills: [{ id: 'stats', name: '统计', content: '私有正文' }], prompts: [] })
    if (name === '清洗') chosen = body.id
    else disabled = body.id
  }
  expect(disabled).toBeTruthy()
  const chat = await post('conversations', { project_id, text: '检查', mode: 'chat' })
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(chat.body.conversation.id, owner).messages[0]?.reply).toBe('已核查'))
  expect(run.mock.calls.map(call => call[0])).toEqual(['orchestrator', '数据处理', 'orchestrator'])
})
