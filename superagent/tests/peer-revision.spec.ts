/** Peer answers must follow the approved work item across a revision, never just its name. */
import { expect, it, vi } from 'vitest'
import type { PlanStep, TaskGroupDetail } from '../src/cluster/model.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const ticket = (detail: TaskGroupDetail, id: string) => detail.work_items.find(item => item.step_id === id)!
const build: PlanStep = { id: 'build', role: 'executor', title: '构建候选', acceptance: '初版', depends_on: [], write_paths: [] }
const notes: PlanStep = { id: 'notes', role: 'document_builder', title: '整理术语', acceptance: '初版', depends_on: [], write_paths: [] }
// No dependency on build. The documentation step must survive even if the production step changes.
const analysis: PlanStep = { id: 'analysis', role: 'document_builder', title: '技术分析', acceptance: '独立分析', depends_on: [], write_paths: [] }

it('lists only the approved revision when a parallel step changes during a retained attempt', async () => {
  const release = Promise.withResolvers<void>()
  const snapshots: { step_id: string; title: string; contactable: boolean }[][] = []
  const h = deliveryHost({ async run(_, raw, _schema, _signal, _configuration, session) {
    const body = JSON.parse(raw), thread_id = body.work_item?.id ?? session!.resumed_thread!
    const reply = (output: unknown) => ({ output, thread_id, turn_id: crypto.randomUUID() })
    if (thread_id === 'analysis') {
      if (body.task_members) snapshots.push(body.task_members)
      if (snapshots.length === 1) await release.promise
      if (snapshots.length < 2) return reply({ response: { action: 'list_task_members' } })
    }
    return reply({ state: 'ready', summary: '已核对任务分工' })
  } })
  try {
    const start = h.prepare([analysis, notes], undefined, ['native'], 1)
    const id = start.task.id, read = () => h.engine.taskGroup(id, start.task.owner)
    h.effects.start()
    await vi.waitFor(() => expect(snapshots).toHaveLength(1), { timeout: 5000 })
    const draft = h.engine.saveTaskPlan(id, { expected_version: read().task.version,
      steps: [{ ...notes, title: '更新术语表', acceptance: '第二版' }],
      revision_request: { base_hash: start.plan!.hash, reason: '仅修订未启动步骤', links: [] } }, deliveryIdentity())
    const approved = h.engine.approveTaskStage(id, { stage: 'plan', expected_version: draft.task.version,
      target_hash: draft.pending_plan!.hash, execution_hash: draft.pending_envelope!.hash, decision: 'approve' }, deliveryIdentity())
    expect(ticket(approved, 'analysis').id).toBe(ticket(start, 'analysis').id)
    expect(ticket(approved, 'notes').id).not.toBe(ticket(start, 'notes').id)
    release.resolve()
    await h.effects.idle()
    expect(snapshots.map(rows => rows.map(row => [row.step_id, row.title, row.contactable])), read().task.blocker).toEqual([
      [['analysis', '技术分析', false], ['notes', '整理术语', false]],
      [['analysis', '技术分析', false], ['notes', '更新术语表', false]],
    ])
    expect(ticket(read(), 'analysis')).toMatchObject({ attempts: 1, outcome: 'completed' })
  } finally { release.resolve(); await h.close() }
}, 15000)

it.each([
  { changed: notes, posted: false, askAfterCommit: true },
  { changed: notes, posted: false },
  { changed: build, posted: false },
  { changed: build, posted: true },
])('replacing $changed.id rechecks peer responses before delivery (answer already posted: $posted, new question after revision: $askAfterCommit)', async ({ changed, posted, askAfterCommit }) => {
  const release = Promise.withResolvers<void>(), collect = Promise.withResolvers<void>()
  const answer = '原版本答复使用入口 one'
  const received: unknown[] = [], questions: string[] = [], jobs: string[] = []
  const analysisInputs: string[] = []
  const h = deliveryHost({ run: async (role, input, _schema, _signal, _configuration, session) => {
    const value = JSON.parse(input)
    const reply = (output: unknown, thread: string) => ({ output, thread_id: session?.resumed_thread ?? thread, turn_id: crypto.randomUUID() })
    if (value.peer_question) {
      questions.push(_configuration!.input_id!)
      await release.promise
      return reply({ answer }, 'build')
    }
    if (role === 'document_builder' && (value.work_item?.id === 'analysis' || value.peer_note)) {
      analysisInputs.push(input)
      if (askAfterCommit) await collect.promise
      if (analysisInputs.length === 1) return reply({ message: '@构建候选 首版候选的启动入口？' }, 'analysis')
      if (posted) await collect.promise
      received.push(value.peer_note)
      return reply({ state: 'ready', summary: '分析结束' }, 'analysis')
    }
    const item = value.work_item
    jobs.push(item.id + '/' + item.acceptance)
    return reply({ state: 'ready', summary: item.title + item.acceptance }, item.id)
  } })
  try {
    const start = h.prepare([build, analysis, notes], undefined, ['native'], 1)
    const id = start.task.id, read = () => h.engine.taskGroup(id, 'local-owner')
    const events = () => h.store.cluster.events.list(0, id, 1000).filter(event => event.type.startsWith('collaboration.peer_'))
    h.effects.start()
    await vi.waitFor(() => expect(askAfterCommit ? analysisInputs : questions).toHaveLength(1), { timeout: 5000 })
    const original = read()
    expect(ticket(original, 'build').outcome).toBe('completed')
    if (askAfterCommit) expect(events()).toHaveLength(0)
    else expect(events()).toMatchObject([{ type: 'collaboration.peer_question', data: { question_id: questions[0],
      ticket_id: ticket(start, 'analysis').id, recipient_ticket_id: ticket(start, 'build').id } }])
    if (posted) {
      release.resolve()
      await vi.waitFor(() => expect(analysisInputs).toHaveLength(2))
      await vi.waitFor(() => expect(events()[1]).toMatchObject({ type: 'collaboration.peer_reply', data: {
        question_id: questions[0], text: answer, ticket_id: ticket(start, 'build').id } }))
    }
    const beforeApproval = events()
    const draft = h.engine.saveTaskPlan(id, { expected_version: original.task.version,
      steps: [{ ...changed, acceptance: '第二版' }],
      revision_request: { base_hash: start.plan!.hash, reason: '只改指定步骤的要求', links: [] } }, deliveryIdentity())
    expect(draft.pending_plan!.changes!.changed).toEqual([changed.id])
    const active = h.engine.approveTaskStage(id, { stage: 'plan', expected_version: draft.task.version,
      target_hash: draft.pending_plan!.hash, execution_hash: draft.pending_envelope!.hash, decision: 'approve' }, deliveryIdentity())
    expect(active.plan!.hash).not.toBe(start.plan!.hash)
    expect(ticket(active, changed.id).id).not.toBe(ticket(start, changed.id).id)
    expect(ticket(active, 'analysis').id).toBe(ticket(start, 'analysis').id)
    expect(received).toHaveLength(0)
    release.resolve()
    collect.resolve()
    await h.effects.idle()
    decideDelivery(h, id)
    const final = read()
    expect(questions).toHaveLength(1)
    expect(events()).toHaveLength(2)
    expect(events()[1]!.data.question_id).toBe(questions[0])
    if (changed.id === 'notes') {
      expect(ticket(final, 'build').id).toBe(ticket(start, 'build').id)
      expect(received).toEqual([expect.stringContaining(answer)])
      expect(events()[1]).toMatchObject({ type: 'collaboration.peer_reply', data: { text: answer,
        ticket_id: ticket(start, 'build').id, recipient_ticket_id: ticket(start, 'analysis').id } })
      expect(jobs).toEqual(['build/初版', 'notes/第二版'])
    } else {
      if (posted) {
        expect(events()).toEqual(beforeApproval)
        // A previously delivered answer cannot be unsent, but never inject it a second time.
        expect(analysisInputs).toHaveLength(2)
        expect(analysisInputs.filter(input => input.includes(answer))).toHaveLength(1)
      } else {
        expect(events()[1]!.type).toBe('collaboration.peer_unavailable')
        expect(JSON.stringify(events())).not.toContain(answer)
      }
      if (!posted) expect(received).toEqual([expect.stringContaining('未取得有效答复')])
      expect(JSON.stringify(final.delivery)).not.toContain(answer)
      expect(jobs.filter(item => item.startsWith('build/'))).toEqual(['build/初版', 'build/第二版'])
    }
    expect(ticket(final, 'analysis')).toMatchObject({ attempts: 1, outcome: 'completed' })
    expect(final.task.stage, final.task.blocker).toBe('completed')
  } finally {
    release.resolve()
    collect.resolve()
    await h.close()
  }
}, 15000)
