/** Live synthetic shopping checkout only. Run node --experimental-transform-types
 * scripts/verify-lifecycle-live.mjs --live codex|agy. No connection to the installed host.
 * For a round 2 shipping quota stop only, --check-quota agy UUID inspects an offline copy.
 * --resume-quota agy UUID is a separate live action after quota is available again. */
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, realpathSync, copyFileSync } from 'node:fs'
import { DatabaseSync, backup } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { executionBoundary } from '../src/cluster/plan-revision.ts'
import { basename, dirname, join, resolve } from 'node:path'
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

const [, , flag, provider, fixture] = process.argv
const dry = flag === '--check-quota'
const continuing = dry || flag === '--resume-quota'
if (continuing ? !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(fixture) || provider !== 'agy'
  : flag !== '--live' || !['codex', 'agy'].includes(provider) || fixture) throw Error('Explicit live provider or quota fixture required')
const agy = provider === 'agy', runtime = agy ? 'antigravity_cli' : 'codex_app_server'
const log = resolve('.cache/lifecycle-live', provider + '-' + (fixture ?? randomUUID()))
if (!continuing) mkdirSync(log, { recursive: true })
const original = join(log, 'report.json'), db = join(log, 'fixture.sqlite')
const prior = continuing && JSON.parse(readFileSync(original, 'utf8'))
const directory = prior ? prior.directory : mkdtempSync(join(log, 'project-'))
if (continuing && (!prior?.synthetic || !prior.live || !prior.scripted_owner || prior.runtime !== runtime ||
    !prior.finished || prior.passed || prior.stage !== 'waiting_input' || prior.rounds.length !== 2 ||
    !prior.rounds[1].approved || prior.leases.some(l => !l.warm && !l.exit) ||
    !/^project-\w+$/.test(basename(directory)) || dirname(directory) !== log ||
    [log, original, db, directory].some(path => realpathSync.native(path) !== path))) throw Error('Invalid synthetic fixture')
console.log(log)
let workingDb = db
if (dry) {
  workingDb = join(mkdtempSync(resolve('.cache/lifecycle-check-')), 'copy.sqlite')
  const source = new DatabaseSync(db, { readOnly: true })
  try { await backup(source, workingDb) } finally { source.close() }
}
const store = new Store(workingDb), pool = enableRuntimePool(store, 1200, 12)
const settings = new ClusterSettings(store), effects = new Effects(store, new HealthBoard())
const identity = () => ({ actor: 'local-owner', idempotency_key: randomUUID() })
const entry = runtimeEntry(runtime, dry ? settings.runtime(runtime).path : '')
if (!entry.available) throw Error('No installed runtime')
const options = { binary: entry.path, timeout_ms: 720000, directory: join(log, 'rules') }
if (!continuing) {
  settings.saveRuntime(runtime, { path: entry.path, model: '', api_key_env: '', expected_version: 0 }, identity())
  for (const { id, version, ...fields } of settings.agents()) {
    if (['executor', 'orchestrator', 'verifier', 'document_builder'].includes(id))
      settings.saveAgent(id, { ...fields, enabled: true, runtime, model: '', expected_version: version }, identity())
  }
  store.cluster.projects.add({ id: 'synthetic', owner: 'local-owner', name: '合成结算器', working_directory: directory, created_at: new Date().toISOString() })
}
const adapter = agy ? new NativeCli(runtime, options) : new CodexReasoner(options)
const dispatcher = new NativeDispatcher(store, effects, { [runtime]: adapter })
const deny = () => { throw Error('External action denied') }
const engine = new Engine({ repo: store, clusterExecution: dispatcher.policy, executor: dispatcher.port,
  policy: () => ({ version: 'synthetic', paused: true, evalTimeoutMs: 1000, gate: () => ({ admissible: false, reason: 'local' }), revalidate: () => true, admitsInferred: () => false }),
  scope: { scope: () => ({ listened: false, reason: 'local' }) }, assessor: { request: deny }, outbox: { send: deny, status: () => undefined, withdraw() {} } })
dispatcher.attach(engine)
const master = new Orchestrator(store, engine, agy ? undefined : adapter, agy ? new AgyReasoner(options) : undefined, effects, undefined, dispatcher)

const report = prior || { runtime, directory, synthetic: true, scripted_owner: true, live: true, started: new Date().toISOString(),
  leases: [], rounds: [], passed: false }
const save = () => writeFileSync(join(log, 'report.json'), JSON.stringify(report, null, 2))
let round = 1, id, boundary
const now = () => new Date().toISOString()
const events = () => store.db.prepare('SELECT seq,value FROM cluster_event WHERE group_id=? ORDER BY seq').all(id)
  .map(row => ({ ...JSON.parse(row.value), seq: row.seq }))
const group = () => store.cluster.groups.get(id)
const read = () => engine.taskGroup(id, 'local-owner')
const assert = (ok, msg) => { if (!ok) throw Error(msg) }
const acquire = pool.acquire.bind(pool), processes = new Map()
pool.acquire = (scope, key, thread, create) => {
  const lease = acquire(scope, key, thread, create), child = lease.resource.child
  const row = { round, scope, thread, pid: child?.pid, warm: lease.warm, acquired: now() }
  report.leases.push(row)
  if (child && !processes.has(child)) {
    processes.set(child, row)
    child.once('close', (code, signal) => { Object.assign(row, { exit: now(), code, signal }); save() })
  }
  save()
  return lease
}
async function waitUntil(test, planning = false) {
  const until = Date.now() + (planning ? 900 : 1800) * 1000
  let previous
  while (Date.now() < until) {
    const t = group(), key = [round, t.stage, t.version, t.planning?.state].join(' ')
    if (key !== previous) { console.log(key); previous = key }
    if (test(t)) return
    if (t.planning?.state === 'failed') throw Error(t.planning.error)
    const failed = store.cluster.events.recent(id).find(e => e.type === 'orchestrator.notice_failed' && e.version === t.version)
    if (failed) throw Error(failed.data.reason)
    if (!planning && ['waiting_input','verifying'].includes(t.stage) && !master.communicationStatus(id, 'local-owner') &&
        t.ticket_ids.every(key => { const w = store.tickets.get(key); return w?.ended || w?.assignments.at(-1)?.report || !w?.assignments.length || w.assignments.at(-1)?.deferred }))
      throw Error(t.blocker || 'Awaiting input')
    await delay(500)
  }
  throw Error('Phase timeout')
}
const files = { discount: 'discount.mjs', shipping: 'shipping.mjs', checkout: 'checkout.mjs', readme: 'README.md', coupon: 'coupon.mjs' }
const goal = '隔离合成购物结算器。原生工具 native，max_workers=2，network_access=' + agy +
  '，external_data 固定填“仅合成内容”。只在本项目用纯 JavaScript ES 模块，具名导出，无安装、联网检索、外发或委派。仅以下五项，严格使用给定步骤 ID 和内置 agent_id，省略 duty。每项制作只声明指定的一个相对文件为 output_files 和 write_paths。' +
  '同一 executor 并行制作 discount 写 discount.mjs 函数 discount(n) 返回整数金额减1最低0，shipping 写 shipping.mjs 函数 shipping(n) 满100免运费否则6，互不依赖。' +
  '然后 checkout 由 executor 依赖前两项，写 checkout.mjs 导出 checkout(n) 返回 discount(n)+shipping(n)，直接导入两模块，不硬编码运费。' +
  'readme 由 document_builder 依赖前三项写 README.md 列出规则和示例，首版必须实际通过中间消息 @shipping 询问门槛并取得原会话答复。' +
  'verify 由 verifier 依赖以上四项，用 input_files 接收全部四文件，write_paths 和 output_files 均为空数组。首版必须实际通过中间消息 @discount 咨询折扣边界并取得原会话答复，随后 read_execution_records 批量查 kind=["attempts","peers"]，核对并行与问答。' +
  '两次成员咨询和查询都要在各自 acceptance 明确指定，禁止在总结中假装已咨询。验证员使用 node --input-type=module -e 一条命令实测联合功能及边界、核对文档，按文件在 delivery 提交原始检查和证据，不另写报告文件。' +
  '所有阶段总控都根据实际报告正式决定交付，证据缺口用 deliver_with_issues 如实说明。'
const instructions = [
  '',
  '',
  '只改运费为满125免运费否则8。shipping modify 严格 session=resume。保留 discount 和 checkout 原工单和代码，验证兼容性。',
  '新增 coupon 由 executor 新建独立工单和会话，仅写 coupon.mjs，依赖 discount 读取折扣接口，导出 coupon(n) 返回 max(0,discount(n)-5)。checkout modify 严格 session=resume，保留原依赖并增加 coupon，更新 input_files。导出 checkout(n,use=false)，启用券返回 coupon(n)+shipping(n)，否则不变。保留 discount、shipping 工单。',
  '只将运费改为满150免运费否则9。shipping modify 严格 session=resume，保留 discount、coupon 和 checkout 原工单，复验现有集成兼容性及运费释放后恢复。',
]
const expected = [[], ['discount','shipping','checkout','readme','verify'], ['shipping','readme','verify'],
  ['coupon','checkout','readme','verify'], ['shipping','readme','verify']]
const digest = name => createHash('sha256').update(readFileSync(join(directory, files[name]))).digest('hex')
const activeFiles = () => Object.keys(files).filter(key => key !== 'coupon' || round >= 3)
const actor = key => key === 'readme' ? 'document_builder' : key === 'verify' ? 'verifier' : 'executor'
const answered = (list, from, to) => list.some(e => e.type === 'collaboration.peer_question' && e.data.step_id === from && e.data.recipient_step_id === to &&
  list.some(f => f.type === 'collaboration.peer_reply' && f.seq > e.seq && f.data.question_id === e.data.question_id &&
    f.data.ticket_id === e.data.recipient_ticket_id && f.data.recipient_ticket_id === e.data.ticket_id))
async function releaseShipping() {
  const entry = report.leases.findLast(l => l.scope.endsWith(':worker:executor:shipping'))
  const owner = report.leases.find(l => l.pid && l.pid === entry?.pid)
  assert(owner && !owner.exit && pool.resident(entry.scope, report.rounds[1].work.shipping.thread), 'Shipping is not resident')
  report.release = { requested: now(), pid: entry.pid }
  await pool.release(entry.scope)
  report.release.confirmed = now()
  assert(owner.exit && !pool.resident(entry.scope, report.rounds[1].work.shipping.thread), 'Shipping did not exit')
  save()
}
function checkPlan(d, plan, envelope) {
  const names = [...activeFiles(), 'verify']
  const known = new Set(d.delivery?.manifest?.artifact_ids ?? [])
  assert(plan.generated_by?.runtime === runtime && envelope.working_directory === directory && envelope.network_access === agy &&
    envelope.tools.join() === 'native' && envelope.max_workers === 2 && plan.steps.length === names.length &&
    names.every(name => plan.steps.some(s => name === s.id && s.agent_id === actor(name) &&
      isDeepStrictEqual(s.output_files ?? [], files[name] ? [files[name]] : []) &&
      s.write_paths?.every(path => path === files[name]) && (s.references ?? []).every(r => r.source_task_id === id) &&
      [...s.reuse_artifact_ids ?? [], ...s.reference_artifact_ids ?? []].every(key => known.has(key)))), 'Outside fixture owner scope')
  boundary ??= executionBoundary(envelope)
  assert(isDeepStrictEqual(boundary, executionBoundary(envelope)), 'Unexpected execution scope change')
  if (round > 1) {
    assert(isDeepStrictEqual([...plan.changes.changed].sort(), [...expected[round]].sort()), 'Incorrect changed steps')
    for (const name of expected[round].filter(n => !['coupon','verify'].includes(n)))
      assert(plan.changes.actions?.some(a => a.step_id === name && a.action === 'modify' && a.session === 'resume'), 'Strict continuation missing ' + name)
  }
  return names
}
if (continuing) {
  id = report.task
  round = 2
  const g = group(), detail = read(), blocked = g.blocked_items?.[0]
  const initial = store.db.prepare("SELECT value FROM [trigger] WHERE id=?").get(g.trigger_id)
  assert(initial && JSON.parse(initial.value).text === goal && g.goal === detail.plan.goal &&
    g.project_id === 'synthetic' && g.owner === 'local-owner' && g.stage === 'waiting_input' &&
    g.blocked_items.length === 1 && blocked.step_id === 'shipping' && !g.pending_revision &&
    detail.plan.hash === report.rounds[1].plan && detail.envelope.working_directory === directory &&
    settings.runtime(runtime).path === entry.path, 'Changed plan or project')
  checkPlan(detail, detail.plan, detail.envelope)
  const last = store.tickets.get(blocked.ticket_id).assignments.at(-1)
  const audit = dispatcher.policy.recovery(last.id), allowed = engine.taskResumeEligibility(id, 'local-owner')
  assert(last.id === blocked.assignment_id && last.native.thread_id === report.rounds[0].work.shipping.thread &&
    last.native.resumption === 'confirmed' && audit?.error_class === 'quota' && audit.tool_records_complete &&
    audit.side_effects === 'none' && audit.audit.local === 0 && audit.audit.unknown === 0 && audit.audit.pending === 0 &&
    activeFiles().every(k => report.rounds[0].versions[k] === digest(k)) &&
    allowed.ok && !allowed.fresh_ticket_ids?.length, allowed.reason || 'Unsafe quota recovery')
  console.log(JSON.stringify({ quota_stop: last.id, eligible: true, verified_files: activeFiles().length, dry }))
  if (dry) {
    await pool.close()
    store.close()
    process.exit(0)
  }
  const snapshot = 'before-resume-' + randomUUID() + '.json'
  copyFileSync(original, join(log, snapshot))
  report.resumptions ??= []
  report.resumptions.push({ at: now(), snapshot, assignment: last.id })
  delete report.failure
  delete report.stage
  delete report.finished
}
try {
  effects.start()
  if (!continuing) id = report.task = engine.submitTaskGoal({ goal, mode: 'plan', project_id: 'synthetic', permission_mode: 'auto', network_access: agy }, identity()).task.id
  save()
  for (; round <= 4; round++) {
    if (round === 4) await releaseShipping()
    const retry = continuing && round === 2
    if (!retry && round > 1) {
      const feedback = instructions[round] +
        ' 局部修订本主计划，revision_request.actions 对需修改的既有工作项填 modify 并严格 session=resume。readme modify 接续更新，verify reverify 新建会话，独立验收全部当前文件及新旧边界，read_execution_records 查 sessions 核对会话回执。' +
        (round === 3 ? 'readme 和 verify 都需增加 coupon 依赖及输入。' : '') +
        '首轮问答不再要求。保留全部未指定步骤和 ID。不更改运行环境、权限和任何 execution 字段，省略 execution。'
      engine.requestTaskPlan(id, { expected_version: group().version, feedback }, identity())
    }
    if (!retry) {
      master.wake()
      await waitUntil(t => round === 1 ? t.stage === 'awaiting_plan_approval' : !!t.pending_revision, true)
    }
    const d = read(), plan = d.pending_plan ?? d.plan, envelope = d.pending_envelope ?? d.envelope
    const row = retry ? report.rounds[1] : { round, plan: plan.hash, revision: plan.revision, steps: plan.steps.map(s => s.id), actions: plan.changes?.actions }
    if (!retry) report.rounds.push(row)
    save()
    const names = checkPlan(d, plan, envelope)
    if (retry) engine.resumeTaskExecution(id, { expected_version: group().version }, identity())
    else engine.approveTaskStage(id, { expected_version: group().version, stage: 'plan', decision: 'approve',
      target_hash: plan.hash, execution_hash: envelope.hash }, identity())
    row.approved = true; save()
    await waitUntil(t => t.stage === 'completed')
    await effects.idle()
    const end = read(), list = events(), tickets = end.task.ticket_ids.map(key => store.tickets.get(key))
    row.work = Object.fromEntries(tickets.map(t => {
      const a = t.assignments.at(-1)
      return [t.cluster.stepId, { ticket: t.id, assignment: a.id, count: t.assignments.length, thread: a.native?.thread_id,
        turn: a.native?.turn_id, action: a.native?.session_action, resume: a.native?.resumption,
        start: list.find(e => e.type === 'native.session.started' && e.data.ticket_id === t.id)?.at, finish: a.endedAt }]
    }))
    const manifest = end.delivery.manifest, review = end.delivery.receipts.find(r => r.assignment_id === row.work.verify.assignment)
    row.decision = manifest?.master_decision
    row.queries = list.filter(e => e.type === 'execution.records_read' && e.data.ticket_id === row.work.verify.ticket).map(e => e.data.kind)
    row.review = review
    row.versions = Object.fromEntries(activeFiles().map(k => [k, digest(k)]))
    row.checks = end.delivery.checks.filter(c => c.assignment_id === row.work.verify.assignment)
    row.scenarios = end.delivery.scenarios?.filter(c => c.assignment_id === row.work.verify.assignment)
    if (round === 1) {
      const a = row.work.discount, b = row.work.shipping
      row.parallel = a.start < b.finish && b.start < a.finish
      row.consulted = [answered(list, 'readme','shipping'), answered(list, 'verify','discount')]
    }
    save()
    assert(row.decision && review?.report_state === 'ready' && review.raw_report && manifest.receipt_ids.includes(review.id), 'Missing approval or independent report')
    assert(Object.values(row.versions).every(hash => review.inputs.some(i => i.sha256 === hash)), 'Untested disk version')
    assert(new Set(Object.values(row.work).map(w => w.thread)).size === names.length, 'Shared thread')
    if (round > 1) {
      const prior = report.rounds.at(-2)
      for (const name of names) {
        const a = prior.work[name], b = row.work[name]
        if (!expected[round].includes(name)) assert(a.ticket === b.ticket && a.assignment === b.assignment &&
          a.count === b.count && prior.versions[name] === row.versions[name], 'Unexpected rerun ' + name)
        else if (name === 'coupon') assert(b.action === 'new' && !report.rounds.slice(0,-1).some(r =>
          Object.values(r.work).some(w => w.thread === b.thread)), 'Coupon inherited a thread')
        else if (name !== 'verify') assert(a.ticket !== b.ticket && a.thread === b.thread && a.turn !== b.turn &&
          b.resume === 'confirmed' && prior.versions[name] !== row.versions[name], 'Missing resume or edit ' + name)
      }
    }
    if (round === 4) {
      const lease = report.leases.find(l => l.scope.endsWith(':worker:executor:shipping') && l.round === 4)
      assert(lease?.pid && !lease.warm && lease.pid !== report.release.pid && lease.acquired >= report.release.confirmed &&
        lease.thread === row.work.shipping.thread && row.work.shipping.action === 'restored', 'No proven cold restore')
    }
  }
  report.passed = report.rounds.every(r => (r.round === 1 ? r.parallel && r.consulted.every(Boolean) &&
    ['attempts','peers'].every(k => r.queries.includes(k)) : r.queries.includes('sessions')) &&
    r.checks.length === Object.keys(r.versions).length && r.checks.every(c => !c.review_reason && c.status === 'passed') &&
    (r.scenarios ?? []).every(c => !c.review_reason && c.status === 'passed'))
} catch (error) {
  report.failure = String(error.message).slice(0, 700)
  if (id) report.stage = group().stage
} finally {
  await master.closeAndDrain(); dispatcher.close(); await effects.drain(); await pool.close()
  report.finished = now(); save()
  console.log(JSON.stringify({ passed: report.passed, stage: report.stage, failure: report.failure }))
  store.close()
  if (!report.passed) process.exitCode = 1
}
