/** Opt-in synthetic end-to-end run. Only the fixture owner is scripted.
 * node --experimental-transform-types scripts/verify-checkout-live.mjs --live codex|agy
 * No production store, settings, project, files, outputs or task IDs.
 * An existing synthetic fixture UUID can follow the provider. Options:
 *   --resident-followup       exercise warm continuation after reopening a cold restore
 *   --restore-approved-boundary   review a scope correction before an unstarted change
 *   --review-handoff          exercise the master reply -> revision transition and reject the draft
 * Failed revision generation never replays automatically. Only a fixture owner can
 * explicitly submit its matching job ID in retry-<version>.txt while the harness waits. */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { executionBoundary } from '../src/cluster/plan-revision.ts'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID, createHash } from 'node:crypto'
import { Store } from '../src/app/store.ts'
import { Engine } from '../src/core/engine.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { enableRuntimePool } from '../src/cluster/runtime-pool.ts'
import { runtimeEntry } from '../src/cluster/runtime-entry.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { NativeDispatcher } from '../src/executor/dispatcher.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'

const [, , flag, provider] = process.argv
if (flag !== '--live' || !['codex', 'agy'].includes(provider)) throw Error('Explicit --live codex|agy required')
const agy = provider === 'agy', runtime = agy ? 'antigravity_cli' : 'codex_app_server'
const existing = process.argv[4]
const reviewOnly = process.argv[5] === '--review-handoff'
if (reviewOnly) assert(existing, 'Requires a completed synthetic checkout')
const align = process.argv[5] === '--restore-approved-boundary'
const exerciseResident = process.argv[5] === '--resident-followup'
let approvedBoundary
if (existing) assert(/^[a-f0-9-]{36}$/.test(existing), 'Invalid fixture')
const log = resolve('.cache/checkout-live', provider + '-' + (existing ?? randomUUID()))
mkdirSync(log, { recursive: true })
const prior = existing && JSON.parse(readFileSync(join(log, 'report.json'), 'utf8'))
const directory = prior ? prior.directory : mkdtempSync(join(log, 'project-'))
assert(directory.startsWith(join(log, 'project-')) && !directory.slice(log.length + 1).match(/[\\/]/), 'Invalid workspace')
const store = new Store(join(log, 'fixture.sqlite')), pool = enableRuntimePool(store, 1200, 12)
const settings = new ClusterSettings(store), effects = new Effects(store, new HealthBoard())
const identity = () => ({ actor: 'local-owner', idempotency_key: randomUUID() })
const entry = runtimeEntry(runtime)
if (!entry.available) throw Error('No installed runtime')
const options = { binary: entry.path, timeout_ms: 720000, directory: join(log, 'rules') }
if (!existing) settings.saveRuntime(runtime, { path: entry.path, model: '', api_key_env: '', expected_version: 0 }, identity())
if (!existing) for (const { id, version, ...fields } of settings.agents()) {
  if (['executor', 'orchestrator', 'verifier', 'document_builder'].includes(id))
    settings.saveAgent(id, { ...fields, enabled: true, runtime, model: '', expected_version: version }, identity())
}
if (!existing) store.cluster.projects.add({ id: 'synthetic', owner: 'local-owner', name: '合成结算器', working_directory: directory, created_at: new Date().toISOString() })
const adapter = agy ? new NativeCli(runtime, options) : new CodexReasoner(options)
const dispatcher = new NativeDispatcher(store, effects, { [runtime]: adapter })
const deny = () => { throw Error('External action denied') }
const engine = new Engine({ repo: store, clusterExecution: dispatcher.policy, executor: dispatcher.port,
  policy: () => ({ version: 'synthetic', paused: true, evalTimeoutMs: 1000, gate: () => ({ admissible: false, reason: 'local' }), revalidate: () => true, admitsInferred: () => false }),
  scope: { scope: () => ({ listened: false, reason: 'local' }) }, assessor: { request: deny }, outbox: { send: deny, status: () => undefined, withdraw() {} } })
dispatcher.attach(engine)
const master = new Orchestrator(store, engine, agy ? undefined : adapter, agy ? new AgyReasoner(options) : undefined, effects, undefined, dispatcher)
const report = { runtime, directory, synthetic: true, scripted_owner: true, live: true, started: new Date().toISOString(), leases: [], rounds: [], passed: false }
const eventsFor = taskId => store.db.prepare('SELECT seq, value FROM cluster_event WHERE group_id=? ORDER BY seq').all(taskId)
  .map(row => ({ ...JSON.parse(row.value), seq: row.seq }))
const answered = events => events.some(e => e.type === 'collaboration.peer_question' && e.data.step_id === 'readme' && e.data.recipient_step_id === 'shipping' &&
  events.some(f => f.type === 'collaboration.peer_reply' && f.seq > e.seq && e.data.question_id === f.data.question_id &&
    f.data.step_id === 'shipping' && f.data.ticket_id === e.data.recipient_ticket_id && f.data.recipient_ticket_id === e.data.ticket_id))
const save = () => writeFileSync(join(log, reviewOnly ? 'review-handoff.json' : 'report.json'), JSON.stringify(report, null, 2))
const acquire = pool.acquire.bind(pool)
let round = 1, id
pool.acquire = (scope, fingerprint, thread, create) => {
  const lease = acquire(scope, fingerprint, thread, create)
  if (!agy && !lease.warm) lease.resource.lines.on('line', line => {
    if (!line.includes('-32600')) return
    try {
      const error = JSON.parse(line).error
      if (error?.code === -32600 && /already has an active writer/i.test(error.message))
        console.log('Fixture protocol error: previous thread writer still active')
    } catch {}
  })
  report.leases.push({ round, scope: scope.split(':').slice(1), thread: thread?.slice(-10), pid: lease.resource.child?.pid ?? null, warm: lease.warm })
  save()
  return lease
}
function assert(condition, message) { if (!condition) throw new Error(message) }
const detail = () => engine.taskGroup(id, 'local-owner')
const group = () => store.cluster.groups.get(id)
async function waitUntil(test, seconds, planning = false) {
  const until = Date.now() + seconds * 1000
  let previous
  while (Date.now() < until) {
    const task = group()
    const progress = [round, task.stage, task.version, task.planning?.state].join(' ')
    if (progress !== previous) { console.log(progress); previous = progress }
    if (task.planning?.state === 'failed') {
      // Keep idle worker handles while the fixture owner reviews a failed
      // proposal. Never repeat an assignment or silently retry a model call.
      const last = report.rounds.at(-1)
      if (!planning || !last?.decision || task.stage !== 'completed' || report.retryVersion ||
        task.planning.base_hash !== last.plan || !task.planning.feedback) throw Error(task.planning.error)
      const retry = join(log, 'retry-' + task.version + '.txt')
      console.log('Review failed proposal', task.version, task.planning.error?.slice(0,180))
      const deadline = Date.now() + 240000
      while (Date.now() < deadline && !existsSync(retry)) await delay(750)
      assert(existsSync(retry) && readFileSync(retry, 'utf8').trim() === task.planning.id, 'No explicit fixture retry')
      report.retryVersion = task.version
      report.rejectedProposal = task.planning.error
      engine.requestTaskPlan(id, { expected_version: task.version, intent: 'retry', feedback: task.planning.feedback }, identity())
      master.wake()
      continue
    }
    if (test(task)) return
    const notice = store.cluster.events.recent(id).find(e => e.type === 'orchestrator.notice_failed' && e.version === task.version)
    if (notice) throw Error(notice.data.reason)
    if (planning) { await delay(500); continue }
    if (task.blocked_items?.some(row => row.kind === 'preflight') && !master.communicationStatus(id, 'local-owner'))
      throw Error(task.blocker ?? 'Preflight')
    if (['waiting_input', 'verifying'].includes(task.stage) && !master.communicationStatus(id, 'local-owner') && !task.dispatch_pending &&
      task.ticket_ids.every(key => { const t = store.tickets.get(key); return t?.ended || t?.assignments.at(-1)?.report || !t?.assignments.length }))
      throw Error(task.blocker ?? 'Awaiting input')
    await delay(500)
  }
  throw Error('Phase timeout')
}
// The Windows Store Python alias cannot start inside AGY's filesystem sandbox.
const ext = agy ? '.mjs' : '.py'
const files = { discount: 'discount' + ext, shipping: 'shipping' + ext, readme: 'README.md' }
const spec = '隔离合成购物结算器回归。项目内只做以下四步，使用内置角色，省略 duty 字段。用同一个 executor 的两个并行独立工单 discount 和 shipping，分别写 discount.py 函数 discount(n) 返回整数金额 n 减 1（最低 0）和 shipping.py 函数 shipping(n) 满100免运费、否则6。两者同时开始，各自仅声明自己的相对文件。然后 readme 由 document_builder 依赖这两项，写 README.md 列规则和联合计算示例，必须实际向运费工单发送一次 @shipping 技术提问（使用宿主提供的成员提问通道，在结束前实际发出，禁止用 blocked 总结代替提问），核实门槛和费用并等待原会话答复，把这一要求写进 acceptance。最后 verifier 的 verify 依赖前三项，以 input_files 接收三个文件，运行 python -B 联合与边界测试，核对文档、并行开发及问答回执，仅需按需 read_execution_records 单次批量查询 kind=["attempts","peers"]，增量轮再查 sessions。联合与边界测试合并为一条 python -B 命令，直接在 delivery 提交简短原始检查及证据，无需另外写测试报告文件，verify 的 write_paths 和 output_files 均为空数组。独立报告完成后由总控决定交付，即使协作证据不足也交付测试报告并说明问题。步骤 ID 严格使用 discount、shipping、readme、verify，max_workers=2，native，只在项目内操作，不联网检索、安装、外发或委派。' + (agy ? 'AGY 本地执行包 network_access=true，只供运行时连通。' : '执行包 network_access=false。')
const goal = agy ? spec.replaceAll('.py', '.mjs').replaceAll('python -B', 'node --input-type=module -e')
  .replaceAll('函数 ', '具名导出函数 ').replace('AGY 本地', '使用纯 JavaScript ES 模块，不需要第三方库。AGY 本地') : spec
console.log(log)
try {
  effects.start()
  if (existing) {
    const [t, other] = store.cluster.groups.list()
    assert(!other && prior.synthetic && prior.runtime === runtime && t.project_id === 'synthetic' &&
      store.db.prepare("SELECT value ->> '$.content' goal FROM cluster_memory_entry WHERE group_id=? AND entry_key='goal:0'").get(t.id)?.goal === goal &&
      store.cluster.projects.get('synthetic').working_directory === directory, 'Wrong synthetic project')
    id = t.id
    const original = store.db.prepare("SELECT value FROM cluster_envelope WHERE value ->> '$.task_group_id'=? ORDER BY rowid LIMIT 1").get(id)
    if (original) approvedBoundary = JSON.parse(original.value)
    if (reviewOnly) {
      const before = detail()
      assert(t.stage === 'completed' && !t.pending_revision && before.grant.revoked_at &&
        prior.rounds.at(-1)?.plan === before.plan.hash && before.delivery.manifest.master_decision, 'Expected the latest delivered synthetic checkout')
      master.message(id, { text: '合成测试，直接 replan。只修改主计划的目标文字，在目标后注明“已核对运费规则”，保留全部工单与执行范围，不申请新的业务操作。修订只供我审阅。' }, identity())
      await effects.idle()
      master.wake()
      await waitUntil(task => !!task.pending_revision, 720, true)
      const pending = detail()
      assert(pending.pending_plan?.generated_by?.runtime === runtime, 'No generated revision')
      // A review probe may reject a proposal but must never start a worker.
      engine.approveTaskStage(id, { stage: 'plan', expected_version: pending.task.version, decision: 'reject',
        target_hash: pending.pending_plan.hash }, identity())
      const after = detail()
      assert(after.task.stage === 'completed' && after.plan.hash === before.plan.hash &&
        after.delivery.manifest.hash === before.delivery.manifest.hash && after.grant.revoked_at &&
        isDeepStrictEqual(after.task.ticket_ids, before.task.ticket_ids) &&
        !report.leases.some(l => l.scope.includes('worker')), 'Review changed the delivered task')
      report.reviewed = pending.pending_plan.hash
      report.passed = true
    } else if (align) {
      if (t.planning?.state === 'running') master.recover()
      const current = detail()
      const blockedPlan = prior.blockedPlan ?? prior.rounds.at(-1)?.plan
      const approved = current.approvals.some(a => a.stage === 'plan' && a.target_hash === blockedPlan && a.decision === 'approve')
      const shipping = t.ticket_ids.map(key => store.tickets.get(key)).find(x => x.cluster.stepId === 'shipping')
      assert(t.stage === 'waiting_input' && blockedPlan === current.plan.hash && current.plan.revision === 2 && approved &&
        !current.delivery.manifest && t.blocked_items?.some(b => b.kind === 'preflight' && b.ticket_id === shipping.id) &&
        !shipping.assignments.some(a => a.native) && current.plan.changes.actions.some(a => a.step_id === 'shipping' && a.session === 'resume') &&
        approvedBoundary && !isDeepStrictEqual(executionBoundary(approvedBoundary), executionBoundary(current.envelope)),
        'Only an unstarted, approved strict revision with a changed execution boundary may be corrected')
      writeFileSync(join(log, 'attempt-' + Date.now() + '.json'), JSON.stringify(prior, null, 2), { flag: 'wx' })
      Object.assign(report, { started: prior.started, rounds: prior.rounds.slice(0,1), leases: prior.leases, restartRound: 2, retryRound: 2,
        blockedPlan })
      report.rounds[0].question = answered(eventsFor(id))
      round = 2
      if (!t.pending_revision) engine.requestTaskPlan(id, { expected_version: current.task.version,
        feedback: '只纠正执行范围误改，保留当前批准的运费增量工单及其严格接续指令。将 execution.external_data 恢复成首版原文 ' +
        JSON.stringify(approvedBoundary.external_data) + '。其余执行字段不变。所有工作项、目标及验收要求均不改，保留全部已有工单，steps 和 revision_request.actions 均为空数组。原任务只在启动前暂停，确认后再按授权继续。' }, identity())
    } else if (t.stage === 'completed') {
      const end = detail(), done = prior.rounds.filter(r => r.decision && r.independent)
      const completed = done.at(-1)
      const unfinished = t.planning?.state === 'failed' || !!t.pending_revision
      assert(end.grant.revoked_at && done.length >= 1 && done.length <= 2 && end.plan.hash === completed.plan &&
        completed.approved && end.delivery.manifest?.master_decision?.action === completed.decision &&
        (unfinished ? t.planning.base_hash === end.plan.hash : done.length === 2 && t.planning.state === 'completed'),
        'Only a delivered synthetic base or its pending revision can be opened')
      writeFileSync(join(log, 'attempt-' + Date.now() + '.json'), JSON.stringify(prior,null,2), { flag: 'wx' })
      report.started = prior.started
      report.rounds = done
      report.rounds[0].question = answered(eventsFor(id))
      report.leases = prior.leases
      round = done.length + 1
      report.restartRound = round
      if (unfinished) report.retryRound = round
      if (unfinished && !t.pending_revision) engine.requestTaskPlan(id, { expected_version: t.version, feedback: t.planning.feedback + ' 同 ID 的步骤省略 source_step_id，未修改的 discount 省略动作，新建会话无需填写接续来源。完整保留 execution，尤其不要重写 external_data。', intent: 'retry' }, identity())
    } else assert(t.stage === 'awaiting_plan_approval' && !t.grant_id, 'Only an unapproved initial synthetic proposal may be opened')
  } else id = engine.submitTaskGoal({ goal, mode: 'plan', project_id: 'synthetic', permission_mode: 'auto', network_access: agy }, identity()).task.id
  if (!reviewOnly) {
    master.wake()
    // If an earlier test ended after a cold restore, the first edit after
    // reopening must again be cold. A further owner request exercises the warm path.
    const last = exerciseResident ? 4 : 3
    if (exerciseResident) assert(report.restartRound === 3 && report.rounds[1].work.shipping.resumption === 'confirmed' &&
      report.rounds[1].work.shipping.thread === report.rounds[0].work.shipping.thread,
      'Requires a completed restore on the same fixture')
    for (; round <= last; round++) {
      const target = [0, 100, 125, 150, 175][round], fee = [0, 6, 8, 9, 10][round]
      if (round > 1 && round !== report.retryRound) {
        if (round === 3 && !report.restartRound) { pool.invalidate(); await delay(1500) }
        const feedback = '追加合成需求，直接申请 replan 局部修订原主计划。将运费改为满' + target + '元免运费、否则' + fee + '元。保留 discount。revision_request.actions 指定 shipping modify 严格 session=resume 原工作项原生会话，readme modify 同步示例，verify reverify 独立实测新旧边界及会话回执，仅需查 sessions。文档问答仅首版需做。四步 ID 和权限均不变，execution 完整沿用，不重写 external_data。同 ID 修改不填写 source_step_id。其他约束沿用。'
        master.message(id, { text: feedback }, identity())
        await effects.idle()
        master.wake()
      }
      await waitUntil(t => round === 1 ? t.stage === 'awaiting_plan_approval' : !!t.pending_revision, 900, true)
      const snapshot = detail(), plan = snapshot.pending_plan ?? snapshot.plan, envelope = snapshot.pending_envelope ?? snapshot.envelope
      const steps = plan.steps
      // Only the same synthetic task's already approved evidence and actual
      // delivered artifact versions are available as edit references.
      const known = new Set((snapshot.delivery?.manifest ?? snapshot.delivery?.previous_manifests?.at(-1))?.artifact_ids ?? [])
      const withinFixture = step => (step.references ?? []).every(ref => round > 1 && ref.source_task_id === id) &&
        [...step.reuse_artifact_ids ?? [], ...step.reference_artifact_ids ?? []].every(key => round > 1 && known.has(key))
      const r = { round, target, fee, plan: plan.hash, plan_source: plan.generated_by?.runtime, steps: steps.map(s => s.id), actions: plan.changes?.actions }
      report.rounds.push(r); save()
      assert(plan.generated_by?.runtime === runtime && envelope.working_directory === directory && envelope.network_access === agy &&
        envelope.tools.join() === 'native' && envelope.max_workers === 2 && steps.length === 4 &&
        ['discount', 'shipping', 'readme', 'verify'].every(name => steps.some(s => s.id === name &&
          s.agent_id === (name === 'verify' ? 'verifier' : name === 'readme' ? 'document_builder' : 'executor') &&
          s.output_files?.length === (files[name] ? 1 : 0) && (!files[name] || s.output_files[0] === files[name]) &&
          s.write_paths?.every(path => path === files[name] || name === 'verify' && /^[a-zA-Z0-9_-]+\.md$/.test(path)) && withinFixture(s))),
      'Generated plan outside fixture owner scope')
      if (round === 1) approvedBoundary = envelope
      assert(isDeepStrictEqual(executionBoundary(approvedBoundary), executionBoundary(envelope)), 'Unexpected change to approved scope')
      if (align && round === 2)
        assert(steps.every(s => plan.changes.preserved.includes(s.id)) && !plan.changes.changed.length, 'Expected scope-only correction')
      else if (round > 1) assert(plan.changes.preserved.includes('discount') && r.actions?.some(a => a.step_id === 'shipping' &&
        a.action === 'modify' && a.session === 'resume'), 'No approved strict continuation')
      engine.approveTaskStage(id, { stage: 'plan', expected_version: snapshot.task.version, decision: 'approve',
        target_hash: plan.hash, execution_hash: envelope.hash }, identity())
      r.approved = true; save()
      if (align && round === 2 && group().stage === 'waiting_input' && group().blocked_items?.some(b => b.kind === 'preflight')) {
        assert(engine.taskResumeEligibility(id, 'local-owner').ok, 'No safe resume permitted')
        engine.resumeTaskExecution(id, { expected_version: group().version }, identity())
      }
      await waitUntil(t => t.stage === 'completed', 1800)
      await effects.idle()
      const end = detail(), tickets = end.task.ticket_ids.map(key => store.tickets.get(key))
      r.decision = end.delivery.manifest?.master_decision?.action
      r.work = Object.fromEntries(tickets.map(t => {
        const a = t.assignments.at(-1)
        return [t.cluster.stepId, { ticket: t.id, attempts: t.assignments.length, thread: a.native?.thread_id?.slice(-10),
          turn: a.native?.turn_id?.slice(-10), start: a.startedAt ?? a.native?.started_at, end: a.endedAt, resumption: a.native?.resumption }]
      }))
      const events = eventsFor(id)
      r.question = answered(events)
      r.queries = events.filter(e => e.type === 'execution.records_read' && e.data.ticket_id === r.work.verify.ticket).map(e => e.data.kind)
      const review = end.delivery.receipts?.find(row => row.ticket_id === r.work.verify.ticket)
      r.independent = review?.report_state === 'ready' && !!review.raw_report &&
        end.delivery.manifest.receipt_ids.includes(review.id)
      r.versions = Object.fromEntries(Object.entries(files).map(([key, file]) => [key, createHash('sha256').update(readFileSync(join(directory, file))).digest('hex')]))
      assert(Object.values(r.versions).every(hash => review?.inputs.some(input => input.sha256 === hash)),
        'Independent report does not cover the files on disk')
      const a = r.work.discount, b = r.work.shipping
      const started = work => events.find(e => e.type === 'native.session.started' && e.data.ticket_id === work.ticket)?.at
      a.started = started(a); b.started = started(b)
      r.parallel = !!a.thread && !!b.thread && a.thread !== b.thread && a.started < b.end && b.started < a.end
      save()
      assert(r.decision && r.independent, 'Missing controller decision or verification')
      if (round > 1) {
        const first = report.rounds[0].work
        const lease = report.leases.find(l => l.scope.at(-1) === 'shipping' && l.round === round)
        const original = report.leases.findLast(l => l.scope.at(-1) === 'shipping' && l.round === round - 1)
        const warm = exerciseResident ? round === 4 : report.restartRound === 2 ? round === 3 : round === 2
        const firstNative = store.tickets.get(first.shipping.ticket).assignments.at(-1).native
        const latestNative = store.tickets.get(b.ticket).assignments.at(-1).native
        assert(latestNative.session_action === (warm ? 'continued' : 'restored') &&
          firstNative.thread_id === latestNative.thread_id && firstNative.turn_id !== latestNative.turn_id &&
          report.rounds[0].versions.discount === r.versions.discount && report.rounds.at(-2).versions.shipping !== r.versions.shipping &&
          a.ticket === first.discount.ticket && a.attempts === 1 && b.thread === first.shipping.thread &&
          b.resumption === 'confirmed' && lease?.thread === b.thread && lease.warm === warm && lease.pid && original?.pid && (lease.pid === original.pid) === warm, 'Missing exact session proof')
      }
    }
    const continuation = report.rounds.slice(1).map(({ round: n }) => report.leases.find(l => l.round === n && l.scope.at(-1) === 'shipping'))
    const events = eventsFor(id)
    for (const row of report.rounds) {
      row.queries = events.filter(e => e.type === 'execution.records_read' && e.data.ticket_id === row.work.verify.ticket).map(e => e.data.kind)
    }
    report.passed = report.rounds[0].parallel && answered(events) &&
      report.rounds[0].queries.includes('attempts') && report.rounds[0].queries.includes('peers') &&
      report.rounds.slice(1).every(row => row.queries.includes('sessions')) &&
      continuation.some(l => l?.warm) && continuation.some(l => l && !l.warm)
  }
} catch (error) {
  report.failure = String(error.message).slice(0, 700)
  if (id) report.stage = group().stage
} finally {
  report.finished = new Date().toISOString()
  if (reviewOnly || !existing || report.rounds.length) save()
  console.log(JSON.stringify({ passed: report.passed, stage: report.stage, failure: report.failure }))
  await master.closeAndDrain(); dispatcher.close(); await effects.drain(); await pool.close(); store.close()
  if (!report.passed) process.exitCode = 1
}
