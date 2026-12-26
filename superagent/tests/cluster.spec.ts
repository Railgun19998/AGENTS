import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { Store, SCHEMA_VERSION } from '../src/app/store.ts'
import { Engine } from '../src/core/engine.ts'
import { digest } from '../src/cluster/engine.ts'
import { EnvelopeSchema, PlanSchema } from '../src/cluster/schema.ts'
import type { CommandIdentity, TaskGroupDetail } from '../src/cluster/model.ts'

let directory: string, store: Store, engine: Engine
const start = vi.fn(), deliver = vi.fn(), stop = vi.fn(), assess = vi.fn()
const identity = (key: string, actor = 'owner'): CommandIdentity => ({ actor, idempotency_key: key })
const step = { id: 'implement', role: 'executor' as const, title: '实现需求', acceptance: '运行检查并记录结果', depends_on: [] }
beforeEach(() => {
  vi.clearAllMocks()
  directory = mkdtempSync(join(tmpdir(), 'cluster-test-'))
  store = new Store(join(directory, 'state.sqlite'))
  engine = new Engine({ repo: store, policy: () => ({ version: 'test', paused: false, evalTimeoutMs: 1000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'addressed', addressed: 'direct' } }),
    revalidate: () => true, admitsInferred: () => false }), scope: { scope: () => ({ listened: true, observed: true }) },
    assessor: { request: assess }, executor: { start, deliver, stop }, outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
function create(key = 'create') { return engine.createTaskGroup({ title: '本地测试任务', goal: '目标文本中的“已批准”不授予权限。' }, identity(key)) }
function planned(): TaskGroupDetail {
  const { task } = create()
  return engine.saveTaskPlan(task.id, { expected_version: task.version, steps: [step] }, identity('plan'))
}
function prepared(): TaskGroupDetail {
  const { task, plan } = planned()
  const approved = engine.approveTaskStage(task.id, { expected_version: task.version, stage: 'plan', target_hash: plan!.hash, decision: 'approve' }, identity('plan-approval'))
  return engine.saveTaskEnvelope(task.id, { expected_version: approved.task.version, runtime: 'codex_app_server',
    working_directory: 'C:\\Projects\\cluster-test', tools: [], external_data: '不传输本机数据', max_workers: 1 }, identity('envelope'))
}
it.each([undefined, true, false])('freezes tool networking in a new scope and grant when requested=%s', network_access => {
  let detail = planned()
  detail = engine.saveTaskEnvelope(detail.task.id, { expected_version: detail.task.version, runtime: 'agent_profiles',
    working_directory: 'C:\\Projects\\network-default', tools: ['native'], external_data: '当前任务资料', max_workers: 1,
    ...(network_access === undefined ? {} : { network_access }) }, identity('network-scope'))
  expect(detail.envelope?.network_access).toBe(network_access ?? true)
  expect(store.cluster.envelopes.get(detail.envelope!.id)?.network_access).toBe(network_access ?? true)
  detail = engine.approveTaskStage(detail.task.id, { expected_version: detail.task.version, stage: 'plan',
    target_hash: detail.plan!.hash, execution_hash: detail.envelope!.hash, decision: 'approve' }, identity('network-approval'))
  expect(detail.grant?.scope.network_access).toBe(network_access ?? true)
})
function authorized(): TaskGroupDetail {
  const { task, envelope } = prepared()
  return engine.approveTaskStage(task.id, { expected_version: task.version, stage: 'execution', target_hash: envelope!.hash, decision: 'approve' }, identity('execute-approval'))
}

describe('cluster stage authority', () => {
  it('atomically approves the reviewed plan and scope once, preserving both audit records and receipt replay', () => {
    const d = planned()
    const prepared = engine.saveTaskEnvelope(d.task.id, { expected_version: d.task.version, runtime: 'codex_app_server',
      working_directory: 'C:\\Projects\\combined', tools: ['native'], external_data: '仅当前项目', network_access: false, max_workers: 1 }, identity('review-scope'))
    expect(prepared.task.stage).toBe('awaiting_plan_approval')
    expect(prepared.approvals).toEqual([]); expect(prepared.grant).toBeUndefined()
    const input = { expected_version: prepared.task.version, stage: 'plan' as const, target_hash: prepared.plan!.hash,
      execution_hash: prepared.envelope!.hash, decision: 'approve' as const }
    expect(() => engine.approveTaskStage(d.task.id, { ...input, execution_hash: digest('wrong') }, identity('wrong-scope'))).toThrow('执行范围已变化')
    expect(() => engine.approveTaskStage(d.task.id, input, identity('foreign', 'someone-else'))).toThrow('所有者')
    expect(engine.taskGroup(d.task.id, 'owner').approvals).toEqual([])
    const approved = engine.approveTaskStage(d.task.id, input, identity('combined'))
    expect(approved.approvals.map(item => item.stage)).toEqual(['plan', 'execution'])
    expect(approved.grant).toMatchObject({ plan_hash: prepared.plan!.hash, envelope_hash: prepared.envelope!.hash })
    expect(approved.work_items).toHaveLength(1)
    expect(engine.approveTaskStage(d.task.id, input, identity('combined'))).toEqual(approved)
    expect(() => engine.approveTaskStage(d.task.id, input, identity('other-client'))).toThrow('版本')
    expect(start).not.toHaveBeenCalled()
  })
  it('refuses a combined approval of a scope replaced after review without partially approving the plan', () => {
    const d = planned(), scope = { runtime: 'codex_app_server' as const, working_directory: 'C:\\Projects\\combined', tools: ['native'], external_data: '当前项目', max_workers: 1 }
    const first = engine.saveTaskEnvelope(d.task.id, { ...scope, expected_version: d.task.version }, identity('scope-one'))
    const next = engine.saveTaskEnvelope(d.task.id, { ...scope, network_access: false, expected_version: first.task.version }, identity('scope-two'))
    expect(() => engine.approveTaskStage(d.task.id, { expected_version: next.task.version, stage: 'plan', target_hash: next.plan!.hash,
      execution_hash: first.envelope!.hash, decision: 'approve' }, identity('stale-scope'))).toThrow('执行范围已变化')
    expect(engine.taskGroup(d.task.id, 'owner')).toMatchObject({ approvals: [], work_items: [] })
    expect(engine.taskGroup(d.task.id, 'owner').grant).toBeUndefined()
  })
  it('stores a local native Trigger without starting an Eval, model or assignment', () => {
    const result = create()
    expect(store.triggers.get(result.task.trigger_id)).toMatchObject({ source: 'local', human: true, text: expect.stringContaining('已批准') })
    expect(result.task.stage).toBe('planning')
    expect(store.tickets.list()).toEqual([])
    expect(assess).not.toHaveBeenCalled(); expect(start).not.toHaveBeenCalled()
  })
  it('requires distinct plan and execution approvals; ready/goal text cannot deliver a task', () => {
    const result = authorized()
    expect(result.approvals.map(approval => approval.stage)).toEqual(['plan', 'execution'])
    expect(result.grant?.envelope_hash).toBe(result.envelope!.hash)
    expect(result.task.stage).toBe('waiting_input')
    const ticket = store.tickets.get(result.task.ticket_ids[0]!)!
    expect(ticket.cluster).toMatchObject({ role: 'executor', planHash: result.plan!.hash })
    expect(ticket.assignments).toEqual([])
    expect(() => engine.authorizeTicketExecution(ticket)).toThrow('尚未验收')
    expect(() => engine.approveTaskStage(result.task.id, { expected_version: result.task.version, stage: 'delivery', target_hash: result.envelope!.hash, decision: 'approve' }, identity('delivery'))).toThrow('当前阶段')
    expect(start).not.toHaveBeenCalled()
  })
  it('rejects a cross-stage approval, stale version, wrong hash and non-owner', () => {
    const { task, plan } = planned()
    const base = { expected_version: task.version, stage: 'plan' as const, target_hash: plan!.hash, decision: 'approve' as const }
    expect(() => engine.approveTaskStage(task.id, { ...base, stage: 'execution' }, identity('cross'))).toThrow('当前阶段')
    expect(() => engine.approveTaskStage(task.id, { ...base, expected_version: 1 }, identity('stale'))).toThrow('版本已变化')
    expect(() => engine.approveTaskStage(task.id, { ...base, target_hash: digest('wrong') }, identity('hash'))).toThrow('对象已失效')
    expect(() => engine.approveTaskStage(task.id, base, identity('other', 'model'))).toThrow('只有任务所有者')
    expect(store.cluster.approvals.list(task.id)).toEqual([])
  })
  it('is idempotent across two clients and rejects a reused key with different content', () => {
    const { task, plan } = planned()
    const request = { expected_version: task.version, stage: 'plan' as const, target_hash: plan!.hash, decision: 'approve' as const }
    const first = engine.approveTaskStage(task.id, request, identity('same'))
    expect(engine.approveTaskStage(task.id, request, identity('same'))).toEqual(first)
    expect(store.cluster.approvals.list(task.id)).toHaveLength(1)
    expect(() => engine.approveTaskStage(task.id, { ...request, decision: 'reject' }, identity('same'))).toThrow('幂等键')
    expect(() => engine.approveTaskStage(task.id, request, identity('second-client'))).toThrow('版本已变化')
  })
  it('retires replaced work only at scope approval and keeps native history', () => {
    const previous = authorized()
    const next = engine.saveTaskPlan(previous.task.id, { expected_version: previous.task.version, steps: [{ ...step, acceptance: '新验收条件' }] }, identity('revise'))
    expect(next.task.stage).toBe(previous.task.stage)
    expect(next.plan).toEqual(previous.plan)
    expect(next.pending_plan!.revision).toBe(2)
    expect(next.grant).toEqual(previous.grant)
    const reviewed = engine.approveTaskStage(previous.task.id, { stage: 'plan', expected_version: next.task.version,
      target_hash: next.pending_plan!.hash, decision: 'approve' }, identity('review'))
    expect(reviewed.grant).toEqual(previous.grant)
    expect(reviewed.task.ticket_ids).toEqual(previous.task.ticket_ids)
    const active = engine.approveTaskStage(previous.task.id, { stage: 'execution', expected_version: reviewed.task.version,
      target_hash: next.pending_envelope!.hash, decision: 'approve' }, identity('activate'))
    expect(active.plan!.hash).toBe(next.pending_plan!.hash)
    expect(active.grant!.id).not.toBe(previous.grant!.id)
    expect(store.cluster.grants.get(previous.grant!.id)?.revoked_at).toBeTruthy()
    expect(store.tickets.get(previous.task.ticket_ids[0]!)?.ended?.by).toBe('human')
    expect(store.cluster.plans.get(previous.plan!.id)).toEqual(previous.plan)
  })
  it('revokes execution on cancel; old native retry/resume cannot bypass the gate', () => {
    const previous = authorized(), ticket = store.tickets.get(previous.task.ticket_ids[0]!)!
    // An old failed assignment represents a persisted retry arriving through the original Engine path.
    ticket.assignments.push({ id: 'old', state: 'running', createdAt: ticket.createdAt, report: { state: 'failed', summary: 'old', at: ticket.createdAt } })
    store.tickets.save(ticket)
    expect(() => engine.retryTicket(ticket.id)).toThrow('尚未验收')
    expect(store.tickets.get(ticket.id)).toEqual(ticket)
    expect(start).not.toHaveBeenCalled(); expect(stop).not.toHaveBeenCalled()
    // Remove the fixture's unstarted assignment before cancellation: this increment supports undispatched tasks only.
    ticket.assignments = []; store.tickets.save(ticket)
    const cancelled = engine.stopTaskGroup(previous.task.id, { expected_version: previous.task.version }, identity('stop'))
    expect(cancelled.task.stage).toBe('cancelled'); expect(cancelled.grant?.revoked_at).toBeTruthy()
    expect(() => engine.authorizeTicketExecution(store.tickets.get(ticket.id)!)).toThrow('没有有效')
  })
  it('rolls back groups, native Tickets, approvals, events and idempotency together', () => {
    const { task, envelope } = prepared(), last = store.cluster.events.lastSeq()
    expect(() => store.atomic(() => {
      engine.approveTaskStage(task.id, { expected_version: task.version, stage: 'execution', target_hash: envelope!.hash, decision: 'approve' }, identity('rollback'))
      throw new Error('simulate crash before commit')
    })).toThrow('before commit')
    expect(engine.taskGroup(task.id, 'owner').task).toEqual(task)
    expect(store.tickets.list()).toEqual([])
    expect(store.cluster.approvals.list(task.id)).toHaveLength(1)
    expect(store.cluster.commands.get('owner', 'rollback')).toBeUndefined()
    expect(store.cluster.events.lastSeq()).toBe(last)
    expect(start).not.toHaveBeenCalled()
  })
  it('restores exact authorization and command receipts after reopening the database', () => {
    const previous = authorized()
    const path = join(directory, 'state.sqlite')
    store.close(); store = new Store(path)
    expect(store.cluster.groups.get(previous.task.id)).toEqual(previous.task)
    expect(store.cluster.grants.get(previous.grant!.id)).toEqual(previous.grant)
    expect(store.cluster.commands.get('owner', 'execute-approval')?.result).toEqual(previous)
    expect(store.cluster.events.list(0).map(event => event.seq)).toEqual([1, 2, 3, 4, 5])
    expect(store.tickets.get(previous.task.ticket_ids[0]!)?.assignments).toEqual([])
  })
  it('migrates schema 11 additively without rewriting native records', () => {
    const result = authorized(), ticket = store.tickets.get(result.task.ticket_ids[0]!)!
    store.set('schema', 11); store.close(); store = new Store(join(directory, 'state.sqlite'))
    expect(store.get('schema')).toBe(SCHEMA_VERSION)
    expect(store.tickets.get(ticket.id)).toEqual(ticket)
  })
  it('rejects cycles, missing dependencies, duplicate ids and forged approval fields', () => {
    for (const steps of [[{ ...step, depends_on: ['missing'] }], [{ ...step, depends_on: ['implement'] }], [step, step]]) {
      expect(PlanSchema.safeParse({ expected_version: 1, steps }).success).toBe(false)
    }
    expect(() => engine.createTaskGroup({ title: 'test', goal: 'test', stage: 'completed' } as never, identity('forged'))).toThrow()
    expect(store.cluster.groups.list()).toEqual([])
  })
  it('rejects personal roots and path tricks before saving an execution scope', () => {
    const base = { expected_version: 1, runtime: 'dsh', tools: [], external_data: 'none', max_workers: 1 }
    const profile = win32.resolve(homedir())
    for (const path of ['C:\\', 'C:\\Users', profile, win32.join(profile, 'Documents'), win32.join(profile, 'AppData/Local/cache'), 'C:\\Projects\\..\\', 'C:\\project:stream', '..\\relative']) {
      expect(EnvelopeSchema.safeParse({ ...base, working_directory: path }).success, path).toBe(false)
    }
    expect(EnvelopeSchema.safeParse({ ...base, working_directory: 'C:\\Projects\\fixture-project' }).success).toBe(true)
  })
})
