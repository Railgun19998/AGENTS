/** Independent counterexamples using the real scheduler, grants and SQLite with controlled adapters. */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import type { DeliveryArtifact } from '../src/cluster/delivery-model.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import { reportAssistantText } from '../src/cluster/progress-broadcast.ts'
import { taskSteering } from '../src/cluster/steering.ts'
import { workerSessionStatus } from '../src/cluster/worker-session-status.ts'
import { NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import { decideDelivery, deliveryHost, deliveryIdentity as user } from './fixtures/task-delivery.ts'

const build = (id: string): PlanStep => ({ id, title: id, depends_on: [], role: 'executor', write_paths: [id], acceptance: '完成独立模块' })
const review = (id: string): PlanStep => ({ id, title: id, role: 'verifier', depends_on: ['Android'], acceptance: '检查应用能否启动', write_paths: [], input_files: [] })
const ready = (summary: string) => ({ state: 'ready', summary })
const result = (thread_id: string, output: unknown) => ({ thread_id, turn_id: crypto.randomUUID(), output })

it('keeps three same-profile sessions distinct when two live verifiers ask another branch and replies arrive out of order', async () => {
  const androidDone = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const runs = new Map<string, ReasoningConfiguration>(), inbox: { id: string; text: string; member: boolean }[] = []
  const h = deliveryHost({ supportsSteering: true,
    capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false },
    async run(_, input, _schema, _signal, config, session, observe) {
      const id = JSON.parse(input).work_item.id, thread_id = 'thread-' + id, turn_id = 'turn-' + id
      session!.event('session.started', { thread_id })
      session!.event('session.turn', { thread_id, turn_id })
      observe?.({ thread_id, turn_id, async steer(text, _files, source) {
        inbox.push({ id, text, member: !!source?.peer_question })
        return { state: 'delivered', code: 'runtime_accepted', message: '已收到' }
      } })
      runs.set(id, config!)
      await (id === 'Android' ? androidDone.promise : finish.promise)
      return { thread_id, turn_id, output: ready('完成' + id) }
    } })
  try {
    const ids = ['Android', 'Web', 'Backend'], reviews = ['P1', 'P2']
    const start = h.prepare([...ids.map(build), ...reviews.map(review)], undefined, ['native'], 4), id = start.task.id
    const tickets = () => start.task.ticket_ids.map(t => h.store.tickets.get(t)!)
    const peers = () => h.store.cluster.events.list(0, id, 1000).filter(e => e.type.startsWith('collaboration.peer_'))
    const speak = (step: string, text: string) => reportAssistantText(runs.get(step), false, text, 'thread-' + step, crypto.randomUUID())
    h.effects.start()
    await vi.waitFor(() => expect([...runs.keys()].sort()).toEqual(ids.slice().sort()), { timeout: 5000 })
    expect(ids.map(i => runs.get(i)!.agent.id)).toEqual(['executor', 'executor', 'executor'])
    const attempts = tickets().slice(0, 3).map(t => t.assignments[0]!)
    expect(new Set(attempts.map(a => a.id)).size).toBe(3)
    expect(attempts.map(a => a.native?.thread_id)).toEqual(ids.map(i => 'thread-' + i))
    expect(attempts.map(a => a.native?.turn_id)).toEqual(ids.map(i => 'turn-' + i))
    androidDone.resolve()
    await vi.waitFor(() => expect(runs.size).toBe(5), { timeout: 5000 })
    for (const step of reviews) speak(step, '@执行员·Web ' + step + '接口路径？')
    await vi.waitFor(() => expect(inbox.map(i => i.id)).toEqual(['Web', 'Web']), { timeout: 3500 })
    const steer = taskSteering(h.store), view = () => steer.view(id, 'local-owner')
    const session = () => workerSessionStatus(h.store, h.engine.taskGroup(id, 'local-owner'), view().targets)
      .find(s => s.assignment_id === attempts[1]!.id)
    expect(session()).toMatchObject({ state: 'answering', answers: 0 })
    const target = view().targets.find(t => t.thread_id === 'thread-Web')!
    expect((await steer.send(id, { target_id: target.id, text: '用户插话' }, user())).state).toBe('delivered')
    const web = runs.get('Web')!
    web.on_progress!({ kind: 'progress', state: 'completed', text: '@验收员·P1 进度不算答复', thread_id: 'thread-Web' })
    expect(web.on_peer_text!('@验收员·P2 错线程', 'thread-Backend')).toBe(false)
    expect(web.on_peer_text!('@验收员 地址不明确', 'thread-Web')).toBe(false)
    expect(peers()).toHaveLength(2)
    for (const step of ['P2', 'P1']) {
      speak('Web', '@验收员·' + step + ' 请查 path-' + step)
      await vi.waitFor(() => expect(inbox.at(-1)).toMatchObject({ id: step, member: true, text: expect.stringContaining('path-' + step) }), { timeout: 3500 })
    }
    expect(inbox.filter(i => !i.member)).toEqual([{ id: 'Web', text: expect.stringContaining('用户插话'), member: false }])
    expect(view().receipts).toHaveLength(1)
    expect(session()).toMatchObject({ state: 'running', answers: 2, turn_id: 'turn-Web' })
    expect(peers()).toHaveLength(4)
    for (const step of reviews) {
      const question = peers().find(e => e.type === 'collaboration.peer_question' && e.data.step_id === step)!.data
      expect(question).toMatchObject({ recipient_assignment_id: attempts[1]!.id, text: step + '接口路径？' })
      const reply = peers().find(e => e.type === 'collaboration.peer_reply' && e.data.question_id === question.question_id)!.data
      expect(reply).toMatchObject({ mode: 'active', recipient_assignment_id: question.assignment_id, text: '请查 path-' + step })
    }
    finish.resolve()
    await h.effects.idle()
    expect(tickets().map(t => t.assignments.length)).toEqual([1, 1, 1, 1, 1])
    expect(tickets()[1]!.assignments[0]!.report?.summary).toBe('完成Web')
    expect(h.engine.taskGroup(id, 'local-owner').delivery?.manifest).toBeUndefined()
  } finally { androidDone.resolve(); finish.resolve(); await h.close() }
}, 22000)

it.each(['completed', 'queued'])('never shortens a full title to favor the wrong dependency when the target is %s', async state => {
  const asked: string[] = [], notes: string[] = []
  const h = deliveryHost({ async run(role, input, _, _signal, _config, session) {
    const ctx = JSON.parse(input)
    if (ctx.peer_question) {
      asked.push(session!.resumed_thread!)
      return result(session!.resumed_thread!, { answer: '路径为 ' + session!.resumed_thread })
    }
    if (role === 'document_builder') {
      if (!ctx.peer_note) return result('doc', { message: '@执行员·Android Native 调试地址？' })
      notes.push(ctx.peer_note)
    }
    return result(ctx.work_item.id, ready('完成' + ctx.work_item.id))
  } })
  try {
    const native = { ...build('native'), title: 'Android Native' }
    const doc: PlanStep = { id: 'doc', title: '文档', role: 'document_builder', depends_on: ['Android'], acceptance: '整理文档' }
    h.prepare(state === 'completed' ? [native, build('Android'), doc] : [build('Android'), doc, { ...native, depends_on: ['doc'] }])
    h.effects.start()
    await h.effects.idle()
    expect(asked, JSON.stringify(notes)).toEqual(state === 'completed' ? ['native'] : [])
    expect(notes).toHaveLength(1)
    if (state === 'completed') expect(notes[0]).toContain('路径为 native')
  } finally { await h.close() }
})

it.each([false, true])('tracks supplement use across a replacement verifier with changed requirements=%s', async changed => {
  const h = deliveryHost({ async run(_, input) { return result(JSON.parse(input).work_item.id, ready('暂无独立结论')) } })
  try {
    const id = h.prepare([build('Android'), review('old')]).task.id
    const read = () => h.engine.taskGroup(id, 'local-owner')
    h.effects.start()
    await h.effects.idle()
    h.engine.dispatchVerification(id, { expected_version: read().task.version }, user())
    await h.effects.idle()
    expect(h.engine.canVerify(id)).toBe(false)
    const replacement = review('new')
    if (changed) replacement.acceptance = '离线并发提交100份订单，恢复网络后核对无丢失和重复'
    const draft = h.engine.saveTaskPlan(id, { expected_version: read().task.version, steps: [replacement],
      revision_request: { base_hash: read().plan!.hash, reason: '替换验收步骤', links: [{ from: ['old'], to: ['new'] }] } }, user())
    h.engine.approveTaskStage(id, { stage: 'plan', expected_version: draft.task.version, decision: 'approve',
      target_hash: draft.pending_plan!.hash, execution_hash: draft.pending_envelope!.hash }, user())
    await h.effects.idle()
    expect(read().task.stage, read().task.blocker).toBe('verifying')
    expect(h.engine.canVerify(id), read().task.blocker).toBe(changed)
    expect(read().delivery?.manifest).toBeUndefined()
  } finally { await h.close() }
}, 15000)

const app = { ...build('Android'), write_paths: ['app.txt'], output_files: ['app.txt'] }
const testApp = { ...review('P1'), input_files: [{ from_step: 'Android', path: 'app.txt' }] }
const appReport = { ...ready('prior-build-private'), delivery: { files: [{ name: 'Android', path: 'app.txt' }] } }

it.each(['original', 'missing', 'unconfirmed', 'pending tool'])('rechecks rework safety after an incremental peer answer (%s)', async scenario => {
  const questions: string[] = [], notes: string[] = [], inspections: string[] = []
  const attempts: { thread?: string; assignment: string; prompt: string }[] = []
  const h = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    const ctx = JSON.parse(input), path = join(session!.directory, 'app.txt')
    const reply = (thread: string, output: unknown) => {
      const turn = result(thread, output)
      session!.event('session.started', { thread_id: thread })
      session!.event('session.turn', { thread_id: thread, turn_id: turn.turn_id })
      return turn
    }
    if (ctx.peer_question) {
      questions.push(session!.resumed_thread!)
      if (scenario === 'missing') throw new NativeSessionUnavailable('owner')
      if (scenario === 'pending tool') {
        session!.submission?.('sending')
        session!.event('native.tool', { name: 'command', call_id: 'pending', status: 'started' })
        throw new Error('EOF')
      }
      return reply('owner', { answer: 'peer-only-marker' })
    }
    if (role === 'executor') {
      attempts.push({ thread: session!.resumed_thread, assignment: ctx.worker_authorization.assignment_id, prompt: input })
      session!.submission?.('starting')
      if (session!.resumed_thread && scenario !== 'original') {
        if (scenario === 'unconfirmed') session!.submission?.('sending')
        throw new NativeSessionUnavailable('owner')
      }
      const initial = attempts.length === 1
      writeFileSync(path, initial ? 'bad' : 'repaired')
      return reply(initial || session!.resumed_thread ? 'owner' : 'fresh', initial ? appReport : { ...appReport, summary: '已修复' })
    }
    if (!ctx.peer_note && !inspections.length) return reply('check', { message: '@Android 入口在哪？' })
    if (ctx.peer_note) notes.push(ctx.peer_note)
    const f = ctx.delivery_candidates[0], actual = readFileSync(path, 'utf8')
    inspections.push(actual)
    return reply('check', { ...ready('复核'), delivery: { files: [], checks: [{
      artifact_id: f.id, sha256: f.sha256, status: actual === 'bad' ? 'failed' : 'passed',
      method: '读取当前文件', evidence: actual === 'bad' ? 'login-broken' : 'login-ok',
      ...(actual === 'repaired' ? { resolution: '登录复现测试已通过' } : {}),
    }] } })
  } })
  try {
    const start = h.prepare([app, testApp]), id = start.task.id
    h.effects.start()
    await h.effects.idle()
    expect(inspections).toEqual(['bad'])
    expect(attempts).toHaveLength(1)
    expect(h.engine.taskGroup(id, 'local-owner').delivery?.stages?.[0]?.conclusion).toBe('failed')
    const rework = () => h.engine.reworkSteps(id, [{ step_id: 'Android', instruction: '修复 login-broken' },
      { step_id: 'P1', instruction: '复验登录场景' }], user())
    if (scenario === 'pending tool') {
      const before = h.engine.taskGroup(id, 'local-owner')
      expect(rework).toThrow(/答疑尚未确认结束/)
      expect(h.engine.taskGroup(id, 'local-owner').task).toEqual(before.task)
      expect(attempts).toHaveLength(1)
    } else rework()
    await h.effects.idle()
    if (scenario === 'original' || scenario === 'missing') decideDelivery(h, id)
    const final = h.engine.taskGroup(id, 'local-owner'), ticket = h.store.tickets.get(start.task.ticket_ids[0]!)!
    const status = workerSessionStatus(h.store, final).find(s => s.ticket_id === ticket.id)
    expect(questions).toEqual(['owner'])
    expect(ticket.assignments[0]!.report?.summary).toBe('prior-build-private')
    expect(attempts[0]!.prompt).not.toMatch(/@工作项名|ask_agent|reply_agent|peer_agents/)
    expect(notes).toEqual([scenario === 'missing' ? '系统提示：原生会话无法恢复了，自行处理问题。' :
      expect.stringContaining(scenario === 'pending tool' ? '未取得有效答复' : 'peer-only-marker')])
    if (scenario === 'unconfirmed' || scenario === 'pending tool') {
      expect(attempts.slice(1).map(a => a.thread)).not.toContain(undefined)
      expect(inspections).toEqual(['bad'])
      expect(final.delivery?.manifest).toBeUndefined()
      return
    }
    expect(inspections, final.task.blocker).toEqual(['bad', 'repaired'])
    expect(final.delivery?.manifest?.verification).toBe('reported')
    expect(final.delivery?.stages?.[0]?.conclusion).toBe('passed')
    expect(final.task.automation?.[start.plan!.hash]).toEqual({ reworks: 1, recoveries: {} })
    expect(ticket.assignments).toHaveLength(2)
    for (const a of attempts.slice(1)) {
      expect(a.assignment).toBe(ticket.assignments[1]!.id)
      expect(a.prompt).toContain('login-broken')
      expect(a.prompt).not.toMatch(/prior-build-private|peer-only-marker|previous_report|recovery_context|worker\.report/)
    }
    if (scenario === 'missing') {
      expect(attempts.at(-1)!.thread).toBeUndefined()
      expect(attempts.at(-1)!.prompt).not.toMatch(/"memory"|require_resume|plan_projection/)
      expect(status).toMatchObject({ answers: 0, reworks: 1, switched: { from: 'owner', to: 'fresh', rework: true } })
    } else {
      expect(attempts.map(a => a.thread)).toEqual([undefined, 'owner'])
      expect(status).toMatchObject({ answers: 1, reworks: 1, thread_id: 'owner', resume: 'confirmed' })
    }
  } finally { await h.close() }
}, 15000)

it('invalidates a previously checked artifact modified during a documentation question, preserving the work report', async () => {
  const h = deliveryHost({ async run(role, input, _, _signal, _config, session) {
    const ctx = JSON.parse(input), path = join(session!.directory, 'app.txt')
    if (ctx.peer_question) {
      writeFileSync(path, 'accidental change to accepted artifact')
      return result(session!.resumed_thread!, { answer: '答疑文字不可覆盖报告' })
    }
    if (role === 'executor') {
      writeFileSync(path, 'accepted')
      return result('app', appReport)
    }
    if (role === 'verifier') {
      const f = ctx.delivery_candidates[0]
      return result('checked', { ...ready('已核查'), delivery: { files: [], checks: [{
        artifact_id: f.id, sha256: f.sha256, status: 'passed', method: '读取', evidence: readFileSync(path, 'utf8'),
      }] } })
    }
    return result('doc', ctx.peer_note ? ready('完成说明') : { message: '@Android 接口在哪？' })
  } })
  try {
    const start = h.prepare([app, testApp, { id: 'doc', title: '说明', role: 'document_builder', depends_on: ['Android', 'P1'], acceptance: '记录接口', write_paths: [] }])
    h.effects.start()
    await h.effects.idle()
    const final = h.engine.taskGroup(start.task.id, 'local-owner'), events = h.store.cluster.events.list(0, start.task.id, 1000)
    expect(final.delivery?.checks[0]).toMatchObject({ status: 'passed', evidence: 'accepted' })
    expect(events.find(e => e.type === 'native.peer_audit')?.data.observed_changes, final.task.blocker).toBeGreaterThan(0)
    expect(final.delivery?.artifacts.find(f => f.path === 'app.txt')?.file?.invalidated_at).toBeTruthy()
    expect(final.delivery?.manifest).toBeUndefined()
    expect(h.store.tickets.get(start.task.ticket_ids[0]!)!.assignments).toMatchObject([{ report: { summary: 'prior-build-private' } }])
  } finally { await h.close() }
}, 15000)

it.each([['Android'], ['Web', 'Backend']].map(failures => ({ failures })))(
  'repairs only controller-selected producers after a new review standard fails $failures', async ({ failures }) => {
  const ids = ['Android', 'Web', 'Backend'], seen = new Map<string, string>(), applied: string[] = []
  const joint = { ...review('joint'), depends_on: ids, input_files: ids.map(path => ({ from_step: path, path })) }
  let revised = false, initialReview = true, retesting = false
  const release = Promise.withResolvers<void>()
  const h = deliveryHost({ async run(role, input, _, _signal, _config, session) {
    const ctx = JSON.parse(input), step = session!.resumed_thread ?? ctx.work_item.id
    const turn = result(step, ready(step))
    session!.event('session.started', { thread_id: step })
    session!.event('session.turn', { thread_id: step, turn_id: turn.turn_id })
    if (role === 'executor') {
      if (revised) {
        applied.push(step)
        seen.set(step, ctx.rework_feedback)
      }
      writeFileSync(join(session!.directory, step), revised ? 'fixed' : 'v1')
      turn.output = { ...ready(step), delivery: { files: [{ path: step, name: step }] } }
    } else {
      if (revised && !initialReview) { retesting = true; await release.promise }
      const checks = ctx.delivery_candidates.map((file: DeliveryArtifact) => {
        const path = file.path!, data = readFileSync(join(session!.directory, path), 'utf8')
        const failed = revised && failures.includes(path) && data !== 'fixed'
        return { artifact_id: file.id, sha256: file.sha256, method: '读取候选文件', status: failed ? 'failed' : 'passed',
          evidence: failed ? path + '-fault' : path + '-passed', ...(data === 'fixed' ? { resolution: '回归缺陷用例通过' } : {}) }
      })
      if (revised) initialReview = false
      turn.output = { ...ready(step), delivery: { files: [], checks } }
    }
    return turn
  } })
  try {
    const start = h.prepare([...ids.map(id => ({ ...build(id), output_files: [id] })), joint], undefined, ['native'], 3)
    const id = start.task.id, read = () => h.engine.taskGroup(id, 'local-owner')
    h.effects.start()
    await h.effects.idle()
    const before = decideDelivery(h, id)
    expect(before.task.stage, before.task.blocker).toBe('completed')
    const draft = h.engine.saveTaskPlan(id, { expected_version: before.task.version, steps: [{ ...joint, acceptance: '加入长连接断网后重连检查' }],
      revision_request: { base_hash: before.plan!.hash, reason: '扩展回归测试', links: [] } }, user())
    revised = true
    h.engine.approveTaskStage(id, { stage: 'plan', expected_version: draft.task.version, decision: 'approve',
      target_hash: draft.pending_plan!.hash, execution_hash: draft.pending_envelope!.hash }, user())
    await h.effects.idle()
    expect(applied).toEqual([])
    expect(read().delivery?.stages?.[0]?.conclusion).toBe('failed')
    h.engine.reworkSteps(id, [...failures.map(step_id => ({ step_id, instruction: step_id + '-fault' })),
      { step_id: 'joint', instruction: '独立复验' }], user())
    await vi.waitFor(() => expect(retesting, JSON.stringify({ blocker: read().task.blocker, applied })).toBe(true), { timeout: 7500 })
    expect(read().delivery?.manifest).toBeUndefined()
    expect(applied.slice().sort()).toEqual(failures.slice().sort())
    for (const step of failures) {
      expect(seen.get(step)).toContain(step + '-fault')
      for (const other of ids.filter(i => i !== step)) expect(seen.get(step)).not.toContain(other + '-fault')
    }
    for (const [index, step] of ids.entries()) {
      const t = h.store.tickets.get(start.task.ticket_ids[index]!)!
      expect(t.assignments.map(a => a.native?.thread_id)).toEqual(failures.includes(step) ? [step, step] : [step])
    }
    release.resolve()
    await h.effects.idle()
    const final = decideDelivery(h, id)
    expect(final.task.stage, final.task.blocker).toBe('completed')
    expect(final.task.automation![final.plan!.hash]!.reworks).toBe(1)
    expect(final.delivery?.manifest?.verification).toBe('reported')
    expect(final.delivery?.stages?.[0]?.conclusion).toBe('passed')
  } finally { release.resolve(); await h.close() }
}, 20000)

it('queues a nested writer while unrelated work continues after a branch blocks', async () => {
  const release = Promise.withResolvers<void>(), started: string[] = []
  const h = deliveryHost({ async run(_, input) {
    const id = JSON.parse(input).work_item.id
    started.push(id)
    if (id === 'Android') await release.promise
    return result(id, id === 'Web' ? { state: 'blocked', summary: '需澄清接口' } : ready(id))
  } })
  try {
    const start = h.prepare([build('Android'), { ...build('nested'), write_paths: ['Android/src'] },
      build('Web'), build('Backend'), { ...build('BackendDocs'), depends_on: ['Backend'] }], undefined, ['native'], 4)
    h.effects.start()
    await vi.waitFor(() => expect(started).toContain('BackendDocs'), { timeout: 5000 })
    expect(started).not.toContain('nested')
    expect(h.store.tickets.get(start.task.ticket_ids[2]!)!.assignments[0]?.report?.state).toBe('blocked')
    release.resolve()
    await h.effects.idle()
    expect(started.at(-1)).toBe('nested')
    expect(h.store.tickets.get(start.task.ticket_ids[1]!)!.assignments[0]?.report?.state).toBe('ready')
  } finally { release.resolve(); await h.close() }
}, 15000)

it('serializes simultaneous document questions for one completed thread and retains the matching recipients', async () => {
  const release = Promise.withResolvers<void>(), notes: Record<string, string> = {}, answering: string[] = []
  let active = 0, peak = 0
  const h = deliveryHost({ async run(role, input, _, _signal, _config, session) {
    const ctx = JSON.parse(input)
    if (ctx.peer_question) {
      const subject = ctx.peer_question.includes('故障代码') ? 'error' : 'guide'
      answering.push(session!.resumed_thread!)
      peak = Math.max(++active, peak)
      await release.promise
      active--
      return result(session!.resumed_thread!, { answer: 'answer-' + subject })
    }
    const id = session!.resumed_thread ?? ctx.work_item.id
    if (role === 'document_builder') {
      if (!ctx.peer_note) return result(id, { message: id === 'error' ? '@Android 故障代码？' : '@Android 启动方式？' })
      notes[id] = ctx.peer_note
    }
    return result(id, ready('完成' + id))
  } })
  try {
    const start = h.prepare([build('Android'), ...['guide', 'error'].map(id => ({
      id, role: 'document_builder', title: id, depends_on: ['Android'], write_paths: [id], acceptance: '整理',
    }))], undefined, ['native'], 2)
    const events = () => h.store.cluster.events.list(0, start.task.id, 1000)
    h.effects.start()
    await vi.waitFor(() => {
      expect(events().filter(e => e.type === 'collaboration.peer_question')).toHaveLength(2)
      expect(answering).toHaveLength(1)
    }, { timeout: 5000 })
    release.resolve()
    await h.effects.idle()
    expect(peak).toBe(1)
    expect(answering).toEqual(['Android', 'Android'])
    expect(notes, h.engine.taskGroup(start.task.id, 'local-owner').task.blocker)
      .toEqual({ guide: expect.stringContaining('answer-guide'), error: expect.stringContaining('answer-error') })
    expect(h.store.tickets.get(start.task.ticket_ids[0]!)!.assignments).toMatchObject([{ report: { summary: '完成Android' } }])
  } finally { release.resolve(); await h.close() }
}, 15000)

it('rejects a stale answer turn replayed after an intervening valid answer for the same completed thread', async () => {
  const notes: string[] = [], turns = ['ret-1', 'ret-2', 'ret-1']
  const h = deliveryHost({ async run(role, input, _, _signal, _config, session) {
    const ctx = JSON.parse(input)
    if (ctx.peer_question) {
      const thread_id = session!.resumed_thread!, turn_id = turns.shift()!
      session!.event('session.started', { thread_id })
      session!.event('session.turn', { thread_id, turn_id })
      return { thread_id, turn_id, output: { answer: 'answer-' + turn_id } }
    }
    if (role === 'document_builder') {
      if (ctx.peer_note) notes.push(ctx.peer_note)
      if (notes.length < 3) return result('guide', { message: '@Android 脚本' + notes.length + '的入口？' })
    }
    return result(ctx.work_item.id, ready('完成'))
  } })
  try {
    const start = h.prepare([build('Android'), { id: 'guide', role: 'document_builder', title: '指南', depends_on: ['Android'], acceptance: '整理' }])
    h.effects.start()
    await h.effects.idle()
    expect(notes.slice(0, 2)).toEqual([expect.stringContaining('answer-ret-1'), expect.stringContaining('answer-ret-2')])
    expect(notes[2]).toContain('未取得有效答复')
    expect(h.store.cluster.events.list(0, start.task.id, 1000).filter(e => e.type === 'collaboration.peer_reply')).toHaveLength(2)
  } finally { await h.close() }
}, 15000)
