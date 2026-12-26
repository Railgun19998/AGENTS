import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { PlanStep } from '../src/cluster/model.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

// Plan v5, 11:09:41–11:10:39. Both reviews feed the same successor, but only
// the first review has finished when the second review is queued.
const files = Array.from({ length: 11 }, (_, i) => 'part-' + i + '.txt')
const first = ['query', 'update', 'export'], second = ['load', 'sync', 'save']
const inputs = (paths: string[]) => paths.map(path => ({ path, from_step: 'build' }))
const items = (ids: string[]) => ids.map(id => ({ id, outcome: id + ' 功能可用' }))
const steps: PlanStep[] = [
  { id: 'build', title: '制作', role: 'executor', acceptance: '提交候选', depends_on: [], output_files: files, write_paths: files },
  { id: 'server', title: '接口验收', role: 'verifier', acceptance: '核对接口', depends_on: ['build'],
    input_files: inputs(files.slice(0, 6)), acceptance_items: items(first), write_paths: [] },
  { id: 'client', title: '客户端验收', role: 'verifier', acceptance: '核对客户端', depends_on: ['server'],
    input_files: inputs(files.slice(5)), acceptance_items: items(second), requires_acceptance: first, write_paths: [] },
  { id: 'guide', title: '制作说明', role: 'executor', acceptance: '汇总已验功能', depends_on: ['server', 'client'],
    requires_acceptance: [...first, ...second], write_paths: ['guide.txt'], output_files: ['guide.txt'] },
]

const guideReview: PlanStep = { id: 'check-guide', title: '说明验收', role: 'verifier', acceptance: '核对已验功能',
  depends_on: ['guide'], input_files: [{ path: 'guide.txt', from_step: 'guide' }], write_paths: [] }

it.each(['none', 'scenario', 'guide'])('advances sequential reviews autonomously and delivers once (real gap: %s)', async gap => {
  const calls: string[] = [], reviews: { paths: string[]; ids: string[] }[] = [], communications: string[] = []
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  const h = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    const { work_item, delivery_candidates } = JSON.parse(input)
    const id = work_item.id
    calls.push(id)
    const reply = (delivery: object) => ({ thread_id: id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: id + ' 完成', delivery } })
    if (role !== 'verifier') {
      const paths = id === 'build' ? files : ['guide.txt']
      for (const path of paths) writeFileSync(join(session!.directory, path), path)
      return reply({ files: paths.map(path => ({ path, name: path })), checks: [] })
    }
    const candidates: { id: string; path: string; sha256: string }[] = delivery_candidates
    const ids: string[] = (work_item.acceptance_items ?? []).map((item: { id: string }) => item.id)
    reviews.push({ paths: candidates.map(f => f.path), ids })
    if (id === 'client') await hold
    const tested = gap === 'scenario' && id === 'client' ? ids.slice(0, 2)
      : gap === 'scenario' && ![...steps, guideReview].some(step => step.id === id) ? second.slice(2) : ids
    return reply({ files: [], checks: candidates.map(f => ({ artifact_id: f.id, sha256: f.sha256,
      status: 'passed', method: '核对输入', evidence: '文件内容与名称一致' })),
      scenarios: tested.map(item_id => ({ item_id, artifact_ids: candidates.map(f => f.id), status: 'passed',
        method: '接口回放', cases: 2, environment: 'simulation', input: '两次请求', expected: '两次成功',
        actual: '两次成功', reproduce: '重复执行操作', untested: '未使用真实设备' })) })
  } })
  const master: Reasoner = { async run(_, input) {
    const ctx = JSON.parse(input)
    communications.push(ctx.source ?? ctx.source_work_item)
    const supplement = gap === 'scenario' && ctx.stage === 'waiting_input'
    return { thread_id: 'master', turn_id: crypto.randomUUID(), output: { questions: [],
      reply: supplement ? '只补验缺项' : gap === 'guide' ? '说明未安排独立复验，按范围交付。' : '已交付',
      ...supplement ? { control: 'dispatch_verification', verification_step_id: 'client', verification_instruction: '只复验 save' }
        : { control: gap === 'guide' ? 'deliver_with_issues' : 'deliver' } } }
  } }
  const controller = new Orchestrator(h.store, h.engine, master, master, h.effects)
  try {
    const enqueued = vi.spyOn(h.effects, 'enqueue')
    const start = h.prepare(gap === 'guide' ? steps : [...steps, guideReview]), id = start.task.id
    const detail = () => h.engine.taskGroup(id, 'local-owner')
    const server = () => h.store.tickets.get(start.task.ticket_ids[1]!)!
    const client = () => h.store.tickets.get(start.task.ticket_ids[2]!)!
    function checkWaiting() {
      const { task, delivery } = detail()
      expect(task.stage, task.blocker).toBe('running')
      expect(task.blocked_items ?? []).toEqual([])
      expect(delivery?.stages?.map(s => [s.step_id, s.conclusion])).toEqual([['server', 'passed']])
      expect(communications).toEqual([])
      expect(h.engine.canVerify(id)).toBe(false)
      if (gap !== 'none') return
      // Older hosts persisted a spurious blocker against the completed first review.
      const saved = h.store.cluster.groups.get(id)!
      h.store.cluster.groups.save({ ...saved, stage: 'waiting_input', blocked_items: [{ kind: 'acceptance',
        ticket_id: server().id, step_id: 'server', assignment_id: server().assignments[0]!.id,
        affected_steps: ['guide'], paths: [], reason: '等待必要能力实测通过 ' + second.join('、'), resume_when: '完成实测' }] })
      try {
        expect(h.engine.canVerify(id)).toBe(false)
        expect(() => h.engine.dispatchVerification(id, { expected_version: saved.version }, deliveryIdentity()))
          .toThrow(expect.objectContaining({ code: 'verification_unavailable' }))
      } finally { h.store.cluster.groups.save(saved) }
    }
    if (gap === 'none') {
      // Pause at the dispatch boundary, then inspect the durable launch in the same
      // tick as dispatch. The other runs exercise the automatic path unmodified.
      const dispatch = h.engine.dispatchTaskGroup.bind(h.engine)
      const pause = vi.spyOn(h.engine, 'dispatchTaskGroup').mockImplementation(taskId => {
        if (!server().ended) dispatch(taskId)
      })
      h.effects.start()
      await h.effects.idle()
      pause.mockRestore()
      expect(calls, detail().task.blocker).toEqual(['build', 'server'])
      expect(client().assignments).toEqual([])
      checkWaiting()
      h.engine.dispatchTaskGroup(id)
      const queued = client().assignments[0]!.id
      expect(h.effects.pending('launch', queued)).toBe(true)
      expect(h.effects.running('launch', queued)).toBe(false)
      checkWaiting()
    } else {
      if (gap === 'guide') {
        const dispatch = h.engine.dispatchTaskGroup.bind(h.engine)
        vi.spyOn(h.engine, 'dispatchTaskGroup').mockImplementation(taskId => {
          dispatch(taskId)
          // The final gate has a real gap. A stale success notice arriving just
          // before the last producer's notice must not claim that gap.
          if (h.store.cluster.groups.get(id)?.stage === 'verifying')
            h.effects.enqueue('communication', 'late-success', { ticketId: server().id, assignmentId: server().assignments[0]!.id })
        })
      }
      h.effects.start()
    }
    await vi.waitFor(() => expect(calls).toEqual(['build', 'server', 'client']), { timeout: 5000 })
    expect(h.effects.running('launch', client().assignments[0]!.id)).toBe(true)
    expect(enqueued.mock.calls.filter(([kind]) => kind === 'communication')).toEqual([])
    if (gap === 'none') {
      // An already persisted master job must also be harmless after normal progress.
      h.effects.enqueue('communication', 'legacy-notice', { ticketId: server().id, assignmentId: server().assignments[0]!.id })
    expect(controller.communicationStatus(id, 'local-owner')).toBeUndefined()
      await h.effects.idle('communication')
    }
    checkWaiting()
    release()
    await h.effects.idle()
    const end = detail()
    expect(end.task.stage, end.task.blocker).toBe('completed')
    expect(calls.filter(id => steps.some(s => s.id === id))).toEqual(['build', 'server', 'client', 'guide'])
    expect(calls).toHaveLength(gap === 'scenario' ? 6 : gap === 'guide' ? 4 : 5)
    expect(reviews).toEqual([{ paths: files.slice(0, 6), ids: first }, { paths: files.slice(5), ids: second },
      ...gap === 'scenario' ? [{ paths: files.slice(5), ids: second }] : [],
      ...gap === 'guide' ? [] : [{ paths: ['guide.txt'], ids: [] }]])
    expect(end.delivery?.manifest?.scenario_ids).toHaveLength(6)
    expect(end.delivery?.manifest?.completed_at).toBeTruthy()
    const expected = gap === 'scenario' ? ['客户端验收'] : []
    expect(communications).toEqual([...expected, 'delivery.decision'])
    expect(end.delivery?.manifest?.master_decision?.action).toBe(gap === 'guide' ? 'deliver_with_issues' : 'deliver')
    expect(end.task.reply).toBe(gap === 'guide' ? '说明未安排独立复验，按范围交付。' : '已交付')
  } finally { release(); controller.close(); await h.close() }
}, 20_000)

it('refuses an already queued legacy supplement for a still-unfinished planned review before native launch', async () => {
  const calls: string[] = []
  const h = deliveryHost({ async run(_, input) {
    const { work_item } = JSON.parse(input)
    calls.push(work_item.id)
    return { thread_id: work_item.id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '只提交说明' } }
  } })
  try {
    const start = h.prepare([
      { ...steps[0]!, write_paths: [], output_files: [] },
      { ...steps[1]!, input_files: [] },
    ])
    const id = start.task.id, original = h.store.tickets.get(start.task.ticket_ids[1]!)!
    h.effects.start()
    await h.effects.idle()
    const group = h.store.cluster.groups.get(id)!
    const dispatched = h.engine.dispatchVerification(id, { expected_version: group.version }, deliveryIdentity())
    const duplicate = h.store.tickets.get(dispatched.task.ticket_ids.at(-1)!)!, attempt = duplicate.assignments[0]!
    expect(h.effects.pending('launch', attempt.id)).toBe(true)
    // Restore the pre-review ticket before the effect runs. The old supplement was
    // bound only to the completed producer, so dependency checks alone cannot stop it.
    h.store.tickets.save(original)
    const supplement = duplicate.cluster!.supplement!
    expect(supplement.step.acceptance_items).toEqual(items(first))
    supplement.step.depends_on = ['build']
    h.store.tickets.save(duplicate)
    await h.effects.idle()
    expect(calls).toEqual(['build', 'server'])
    const blocked = h.store.tickets.get(duplicate.id)!.assignments[0]!
    expect(blocked.deferred).toBe(true)
    expect(blocked.native).toBeUndefined()
    expect(h.effects.pending('launch', attempt.id)).toBe(false)
  } finally { await h.close() }
})

it('supplements only the missing upstream experiment across two overlapping sets of reused versions', async () => {
  const guides = Array.from({ length: 9 }, (_, i) => 'guide-' + i + '.txt')
  const calls: [string, string[], string[]][] = []
  const h = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    const { work_item: step, delivery_candidates: candidates }: {
      work_item: PlanStep; delivery_candidates: { id: string; sha256: string }[]
    } = JSON.parse(input)
    const artifact_ids = candidates.map(f => f.id), ids = (step.acceptance_items ?? []).map(item => item.id)
    calls.push([step.id, artifact_ids, ids])
    const outputs = step.output_files ?? []
    for (const path of outputs) writeFileSync(join(session!.directory, path), path)
    const delivery = role === 'verifier' ? { files: [],
      checks: candidates.map(f => ({ artifact_id: f.id, sha256: f.sha256, status: 'passed', method: '逐件检查', evidence: '内容一致' })),
      scenarios: ids.filter(id => step.id !== 'server' || id !== first[2]).map(item_id => ({ item_id, artifact_ids,
        status: 'passed', method: '独立回放', cases: 1, environment: 'simulation', input: '请求', expected: '成功',
        actual: '成功', reproduce: '重放请求', untested: '未真机验证' })),
    } : { files: outputs.map(path => ({ path, name: path })), checks: [] }
    return { thread_id: step.id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: step.title, delivery } }
  } })
  try {
    const id = h.prepare([steps[0]!]).task.id
    const detail = () => h.engine.taskGroup(id, 'local-owner')
    h.effects.start()
    await h.effects.idle()
    const prior = decideDelivery(h, id), history = prior.delivery!.artifacts.map(f => f.id)
    expect(history).toHaveLength(11)
    const server = history.slice(0, 6), client = [6, 7, 8, 3, 9, 10].map(i => history[i]!)
    const next = h.engine.requestTaskPlan(id, { expected_version: prior.task.version, feedback: '复验旧版本并制作说明' }, deliveryIdentity())
    next.task.planning!.state = 'completed'
    h.store.cluster.groups.save(next.task)
    h.prepare([
      { ...steps[1]!, depends_on: [], input_files: [], reuse_artifact_ids: server },
      { ...steps[2]!, input_files: [], reuse_artifact_ids: client },
      { ...steps[3]!, input_files: [], reuse_artifact_ids: history, write_paths: guides, output_files: guides },
    ], next)
    await h.effects.idle()
    const blocked = detail()
    expect(blocked.work_items.map(item => item.attempts)).toEqual([1, 0, 0])
    expect(blocked.delivery?.stages).toMatchObject([{ step_id: 'server', conclusion: 'blocked', gaps: [{ item_id: first[2] }] }])
    const dispatched = h.engine.dispatchVerification(id, { expected_version: blocked.task.version,
      step_id: 'server', instruction: '补验 export' }, deliveryIdentity())
    const supplement = h.store.tickets.get(dispatched.task.ticket_ids.at(-1)!)!.cluster!.supplement!
    expect(supplement.target_ids).toEqual(server)
    await h.effects.idle()
    const end = detail()
    expect(calls, end.task.blocker).toEqual([['build', [], []], ['server', server, first],
      [supplement.step.id, server, first], ['client', client, second], ['guide', history, []]])
    expect(end.delivery?.stages?.map(s => s.conclusion)).toEqual(['passed', 'passed'])
    expect(end.delivery?.artifacts.filter(f => f.plan_hash === end.plan!.hash).map(f => f.path)).toEqual(guides)
    expect(end.task.stage).toBe('verifying') // The new guides have no independent checks yet.
  } finally { await h.close() }
}, 20_000)
