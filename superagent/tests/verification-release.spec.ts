/** Real SQLite and Codex stdio child processes. No provider, account or network. */
import { afterEach, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deliveryHost, decideDelivery, deliveryIdentity } from './fixtures/task-delivery.ts'
import { CodexReasoner, type Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { enableRuntimePool } from '../src/cluster/runtime-pool.ts'
import { readExecutionRecords } from '../src/cluster/execution-records.ts'
import { releaseVerifiedWorkers } from '../src/cluster/worker-process.ts'
import { workerSessionStatus } from '../src/cluster/worker-session-status.ts'

const server = `
const send = msg => console.log(JSON.stringify(msg))
let thread
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id,method,params} = JSON.parse(line)
  if (method === 'thread/start' || method === 'thread/resume') {
    thread = params.threadId || crypto.randomUUID()
    return send({id,result:{thread:{id:thread},sandbox:{type:'workspaceWrite'},approvalPolicy:'on-request',approvalsReviewer:params.approvalsReviewer}})
  }
  if (method === 'turn/start') {
    if (JSON.parse(params.input[0].text).peer_question && (params.sandboxPolicy?.type !== 'readOnly' ||
        params.sandboxPolicy.networkAccess !== false || params.approvalPolicy !== 'never'))
      return send({id,error:{code:-32602,message:'unsafe answer policy'}})
    const turn = {id:crypto.randomUUID(),status:'completed',items:[{type:'agentMessage',id:'a',text:JSON.stringify({pid:process.pid})}]}
    send({id,result:{turn:{id:turn.id}}})
    return send({method:'turn/completed',params:{threadId:thread,turn}})
  }
  if (id) send({id,result:{}})
})`
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const clean of cleanup.splice(0)) await clean() })

it('rejects release requests for API workers when binding the approved execution scope', () => {
  const h = deliveryHost({ async run() { throw Error('no dispatch') } })
  cleanup.push(() => h.close())
  h.settings.saveRuntime('provider_api', { expected_version: h.settings.runtime('provider_api').version,
    path: 'http://127.0.0.1:19999/v1', model: 'controlled', api_key_env: '' }, deliveryIdentity())
  const { id, version, ...agent } = h.settings.agents().find(row => row.id === 'executor')!
  h.settings.saveAgent(id, { ...agent, runtime: 'provider_api', model: 'controlled', expected_version: version }, deliveryIdentity())
  expect(() => h.prepare([
    { id: 'shipping', role: 'executor', title: '运费', acceptance: '制作', depends_on: [], write_paths: [] },
    { id: 'verify', role: 'verifier', title: '复验', acceptance: '核实退出', depends_on: ['shipping'],
      release_after_verification: ['shipping'], write_paths: [] },
  ])).toThrow('没有可独立释放的原生进程')
})

function scenario(mode: 'warm' | 'cold' | 'stay' | 'missing' | 'lost-first' | 'guard' |
  'not-sent' | 'not-loaded' | 'not-submitted' | 'lost-unsent' | 'submitted-timeout') {
  let adapter: CodexReasoner, step = 0, task = '', thread = '', verifierThread = crypto.randomUUID()
  const pids: number[] = [], decisions: any[] = []
  const read = (kind = 'peers') => readExecutionRecords(h.store, task, 'local-owner', {
    action: 'read_execution_records', kind, step_id: 'shipping', detail: true,
  }, [], true).items as Record<string, unknown>[]
  const replies = () => read().filter(e => e.type === 'collaboration.peer_reply')
  const h = deliveryHost({ async run(role, text, _schema, signal, config, session) {
    const input = JSON.parse(text)
    if (role === 'executor') {
      const first = input.peer_question && step === 1
      if (first && mode === 'not-sent') throw Error('before acquiring the runtime')
      if (first && ['not-loaded', 'not-submitted', 'lost-unsent'].includes(mode)) {
        await pool.release(task + ':worker:executor:shipping')
        const original = session!
        session = { ...original, event(type, ...rest) {
          if (mode === 'not-loaded' && type === 'session.started') throw Error('load rejected')
          original.event(type, ...rest)
        }, submission(stage) {
          if (stage === 'sending') throw Error('before submitting the question')
          original.submission?.(stage)
        } }
      }
      const result = await adapter.run(role, text, { type: 'object' }, signal, config, session)
      if (first && mode === 'submitted-timeout') throw Error('answer timeout after turn/start')
      thread = result.thread_id
      pids.push((result.output as {pid: number}).pid)
      return { ...result, output: input.peer_question ? { answer: '答复' + step } : { state: 'ready', summary: '制作完成' } }
    }
    const reply = (output: unknown) => ({ thread_id: verifierThread, turn_id: crypto.randomUUID(), output })
    session!.event('session.started', { thread_id: verifierThread })
    if (step === 1 && (mode === 'cold' || mode === 'lost-first')) await pool.release(task + ':worker:executor:shipping')
    if (step < 2) return reply({ message: '@shipping 订单' + (149 + step++) + '元的运费是多少？' })
    const f = input.delivery_candidates[0]
    return reply({ state: 'ready', summary: '独立验收完成', delivery: { files: [], checks: [
      { artifact_id: f.id, sha256: f.sha256, status: 'passed', method: '核对', evidence: '测试回执' },
    ] } })
  } })
  const file = join(h.directory, 'worker.cjs')
  writeFileSync(file, server)
  adapter = new CodexReasoner({ binary: process.execPath, prefix: [file], directory: h.directory, timeout_ms: 7000 })
  const pool = enableRuntimePool(h.store, 900, 4)
  const master: Reasoner = { async run(_, input) {
    const ctx = JSON.parse(input)
    if (ctx.source === 'delivery.decision') decisions.push(ctx)
    return { thread_id: 'master', turn_id: crypto.randomUUID(), output: { response: {
      control: null, reply: '核对宿主回执后等待用户决定。', questions: [],
    } } }
  } }
  if (mode === 'missing' || mode === 'lost-first' || mode === 'lost-unsent') {
    const add = h.store.cluster.events.add
    let drop = mode === 'lost-unsent' ? 2 : 1
    h.store.cluster.events.add = event => {
      if (event.type === 'native.session.released' && --drop === 0) return
      add(event)
    }
  }
  const controller = mode === 'guard' ? undefined : new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  cleanup.push(async () => { controller?.close(); await pool.close(); await h.close() })
  const initial = h.prepare([
    { id: 'shipping', role: 'executor', title: '运费', acceptance: '制作', depends_on: [], write_paths: [] },
    { id: 'verify', role: 'verifier', title: '复验', acceptance: '验收后释放运费进程', depends_on: ['shipping'],
      ...mode !== 'stay' && { release_after_verification: ['shipping'] }, write_paths: [] },
  ])
  task = initial.task.id
  h.effects.start()
  return { ...h, task, pool, initial, pids, read, replies, decisions, thread: () => thread,
    askAgain() { step = 0; verifierThread = crypto.randomUUID() } }
}

const deliveryActions = ['deliver', 'deliver_with_issues'] as const

function expectReleaseWarning(h: ReturnType<typeof scenario>, action: typeof deliveryActions[number]) {
  const [decision] = h.decisions
  for (const key of deliveryActions) {
    expect(decision.available_controls).toContain(key)
    expect(decision.delivery_preflight[key].available).toBe(true)
  }
  const warning = expect.stringContaining('退出回执')
  expect(decision.delivery_preflight.warnings).toContainEqual(warning)
  const result = decideDelivery(h, h.task, action)
  expect(result.task.stage).toBe('completed')
  expect(result.delivery?.manifest?.master_decision?.action).toBe(action)
  expect(result.delivery?.manifest?.master_decision?.explanation).not.toContain('退出回执')
  expect(result.delivery?.manifest?.host_notes).toContainEqual(warning)
}

function expectPendingPeer(h: ReturnType<typeof scenario>) {
  const { preflight } = h.engine.decisionOptions(h.task, 'local-owner')
  for (const action of deliveryActions) {
    expect(preflight[action]).toMatchObject({ available: false, reason: expect.stringContaining('未决操作') })
    expect(() => decideDelivery(h, h.task, action)).toThrow('未决操作')
  }
  const detail = h.engine.taskGroup(h.task, 'local-owner')
  expect(detail.task.stage).toBe('verifying')
  expect(detail.delivery?.manifest).toBeUndefined()
  expect(detail.grant?.revoked_at).toBeUndefined()
}

it.each(['not-sent', 'not-loaded', 'not-submitted', 'lost-unsent', 'submitted-timeout'] as const)(
  'separates the question submission from actual process ownership (%s)', async mode => {
    const h = scenario(mode)
    await h.effects.idle()
    const detail = h.engine.taskGroup(h.task, 'local-owner')
    const audit = detail.events.find(e => e.type === 'native.peer_audit')!.data
    const status = workerSessionStatus(h.store, detail).find(row => row.assignment_id === audit.assignment_id)
    expect(h.decisions, detail.task.blocker).toHaveLength(1)
    const [decision] = h.decisions
    const releases = decision.worker_releases.map((r: { exit_confirmed: boolean }) => r.exit_confirmed)
    if (mode === 'submitted-timeout') {
      expect(h.replies()).toHaveLength(0)
      expect(status).toMatchObject({ resume: 'confirmed', peer_pending: true })
      expect(releases).toEqual([false])
      for (const action of deliveryActions) expect(decision.available_controls).not.toContain(action)
      expect(audit).toMatchObject({ submission: 'unknown', unresolved: true })
      expectPendingPeer(h)
      return
    }
    expect(h.replies()).toHaveLength(1)
    expect(releases).toEqual(mode === 'not-sent' ? [true] : [true, mode !== 'lost-unsent', true])
    expect(audit).toMatchObject({ submission: 'not_sent', unresolved: false, process_state: mode === 'not-sent' ? 'none' : 'created' })
    if (mode === 'lost-unsent') expectReleaseWarning(h, 'deliver')
    else expect(decideDelivery(h, h.task).task.stage).toBe('completed')
  })

it('keeps a proven answer and exit if returning it to the original questioner failed', async () => {
  const h = scenario('warm')
  await h.effects.idle()
  const group = h.store.cluster.groups.get(h.task)!
  const question = h.store.cluster.events.recent(h.task).find(e => e.type === 'collaboration.peer_question')!
  h.store.cluster.events.add({ type: 'collaboration.peer_unavailable', task_group_id: h.task, version: group.version,
    at: new Date().toISOString(), data: { ...question.data, phase: 'return', text: '未确认送达' } })
  expect(h.replies()[0]).toMatchObject({ resumption: 'confirmed', process_state: 'released' })
  expect(decideDelivery(h, h.task).task.stage).toBe('completed')
})

it.each(['warm', 'cold', 'stay', 'missing', 'lost-first'] as const)('tracks both answers through the controller decision (%s)', async mode => {
  const h = scenario(mode)
  await h.effects.idle()
  const group = h.store.cluster.groups.get(h.task)!
  expect(h.pids, group.blocker).toHaveLength(3)
  const cold = mode === 'cold' || mode === 'lost-first'
  expect(new Set(h.pids).size).toBe(cold ? 2 : 1)
  expect(h.decisions, group.blocker).toHaveLength(1)
  const [decision] = h.decisions
  const [a, b] = h.replies()
  expect(a).toMatchObject({ resumption: 'confirmed', session_action: 'continued', thread_id: h.thread() })
  expect(b).toMatchObject({ resumption: 'confirmed', session_action: cold ? 'restored' : 'continued', thread_id: h.thread() })
  expect(a!.turn_id).not.toBe(b!.turn_id)
  expect(h.read('attempts')).toHaveLength(1)
  const sessions = h.read('sessions')
  const exits = sessions.filter(e => e.type === 'native.session.released')
  expect(sessions.find(e => e.type === 'native.session.turn')?.process_instance).toBe(a!.process_instance)
  expect(JSON.stringify([sessions, a, b, decision.worker_releases])).not.toMatch(/"pid"|worker\.cjs|owner-|native-peer-pending/)
  if (mode === 'stay') {
    expect(decision.worker_releases).toBeUndefined()
    expect(exits).toHaveLength(0)
    expect(b!.process_state).toBe('resident')
    expect(h.pool.resident(h.task + ':worker:executor:shipping', h.thread())).toBe(true)
    return
  }
  if (mode === 'missing' || mode === 'lost-first') {
    expect(decision.worker_releases.map((r: { exit_confirmed: boolean }) => r.exit_confirmed)).toEqual(cold ? [false, true] : [false])
    expect(a!.process_state).toBe('unknown')
    expect(b!.process_state).toBe(cold ? 'released' : 'unknown')
    expectReleaseWarning(h, cold ? 'deliver_with_issues' : 'deliver')
    return
  }
  expect(exits).toHaveLength(mode === 'cold' ? 2 : 1)
  expect(decision.worker_releases).toMatchObject(exits.map(exit => ({ step_id: 'shipping', process_instance: exit.process_instance,
    exit_confirmed: true, release_seq: exit.seq })))
  expect(decision.available_controls).toContain('deliver')
  expect(decision.delivery_preflight.warnings ?? []).not.toContainEqual(expect.stringContaining('退出回执'))
  for (const answer of [a!, b!]) {
    const exit = exits.find(e => e.process_instance === answer.process_instance)!
    expect(answer).toMatchObject({ process_state: 'released', exit_confirmed: true, release_seq: exit.seq })
  }
  expect(a!.process_instance === b!.process_instance).toBe(mode === 'warm')
  expect(decideDelivery(h, h.task).task.stage).toBe('completed')
}, 20000)

it('does not reclaim a resident on stale review or an unresolved question', async () => {
  const h = scenario('guard')
  await h.effects.idle()
  const g = h.store.cluster.groups.get(h.task)!, plan = h.initial.plan!
  expect(h.replies()[1]?.process_state).toBe('resident')
  await releaseVerifiedWorkers(h.store, g, plan, () => false)
  const id = h.store.tickets.get(g.ticket_ids[0]!)!.assignments[0]!.id
  h.store.set('native-peer-pending:' + id, { thread: h.thread() })
  await releaseVerifiedWorkers(h.store, g, plan, () => true)
  expect(h.replies()[1]?.process_state).toBe('resident')
  await h.pool.release(h.task + ':worker:executor:shipping')
  expect(h.replies()[1]?.process_state).toBe('released')
  expectPendingPeer(h)
}, 15000)

it('only reopens the verifier and releases the retained producer under the new approval', async () => {
  const h = scenario('stay')
  await h.effects.idle()
  const done = decideDelivery(h, h.task)
  const ticket = done.task.ticket_ids[0]!
  const previous = h.store.tickets.get(ticket)
  const revision = h.engine.saveTaskPlan(h.task, { expected_version: done.task.version,
    steps: [{ id: 'verify', acceptance: '复验后核对退出回执', release_after_verification: ['shipping'] }],
    revision_request: { base_hash: done.plan!.hash, reason: '重新核实原会话和进程', links: [],
      actions: [{ step_id: 'verify', action: 'reverify', session: 'new' }] } }, deliveryIdentity())
  expect(h.pool.resident(h.task + ':worker:executor:shipping', h.thread())).toBe(true)
  h.askAgain()
  h.engine.approveTaskStage(h.task, { expected_version: revision.task.version, stage: 'plan', decision: 'approve',
    target_hash: revision.pending_plan!.hash, execution_hash: revision.pending_envelope!.hash }, deliveryIdentity())
  await h.effects.idle()
  expect(h.decisions, h.store.cluster.groups.get(h.task)?.blocker).toHaveLength(2)
  expect(h.decisions[1].worker_releases).toMatchObject([{ ticket_id: ticket, exit_confirmed: true }])
  expect(h.store.tickets.get(ticket)).toEqual(previous)
  const rows = readExecutionRecords(h.store, h.task, done.task.owner, {
    action: 'read_execution_records', kind: 'peers', ticket_id: ticket, revision: 2, detail: true,
  }, [], true).items as Record<string, unknown>[]
  const replies = rows.filter(row => row.type === 'collaboration.peer_reply')
  expect(replies).toHaveLength(2)
  for (const reply of replies) expect(reply).toMatchObject({ revision: 2, execution_revision: 1,
    resumption: 'confirmed', session_action: 'continued', process_state: 'released',
    release_seq: h.decisions[1].worker_releases[0].release_seq })
  expect(h.pids).toHaveLength(5)
  expect(new Set(h.pids).size).toBe(1)
}, 20000)
