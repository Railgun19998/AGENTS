/** Real dispatcher, effects and store. Only the three agents' model replies are scripted. */
import { afterEach, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { deliveryHost, deliveryIdentity, decideDelivery } from './fixtures/task-delivery.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import { TaskDelivery } from '../src/cluster/delivery.ts'

const closers: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of closers.splice(0)) await close() })
const response = (output: unknown, thread_id = 'master') => ({ output, thread_id, turn_id: crypto.randomUUID() })
const steps: PlanStep[] = [
  ...['discount', 'shipping'].map(id => ({ id, role: 'executor', title: id, acceptance: id, depends_on: [],
    write_paths: [id + '.py'], output_files: [id + '.py'] })),
  { id: 'joint', role: 'verifier', title: '联合验收', acceptance: '业务和协作回执', depends_on: ['discount', 'shipping'],
    acceptance_items: [{ id: 'overlap', outcome: '复核并行及成员交流记录' }],
    input_files: ['discount', 'shipping'].map(from_step => ({ from_step, path: from_step + '.py' })), write_paths: [] },
]
async function checkout(status: string, decide?: (context: any, dir: string) => object) {
  const calls: string[] = [], contexts: any[] = []
  const h = deliveryHost({ async run(role, input, schema, signal, config, session) {
    const ctx = JSON.parse(input), step = ctx.work_item.id
    calls.push(step)
    const thread = session!.resumed_thread ?? step
    if (role === 'verifier') {
      const candidates = ctx.delivery_candidates, first = !ctx.rework_feedback
      return response({ state: 'ready', summary: '原始独立报告，不改变开发成果', delivery: { files: [],
        checks: candidates.map(({ id, sha256 }: any) => ({ artifact_id: id, sha256, status: 'passed', method: 'run', evidence: 'ok' })),
        scenarios: [{ item_id: 'overlap', artifact_ids: candidates.map((c: any) => c.id), status: first ? status : 'passed',
          environment: 'real', method: '比对回执', input: '两工单', expected: '独立会话', actual: first ? status : '复测通过',
          cases: 1, reproduce: '读取事件', untested: '无', ...(!first && { resolution: '复核真实运行回执' }) }] } }, thread)
    }
    writeFileSync(join(session!.directory, step + '.py'), step + '=' + (ctx.rework_feedback ? 2 : 1))
    return response({ state: 'ready', summary: step, delivery: { files: [{ path: step + '.py', name: step }], checks: [] } }, thread)
  } })
  const master: Reasoner = { async run(role, input) {
    const ctx = JSON.parse(input)
    contexts.push(ctx)
    const output = decide!(ctx, h.directory)
    return response({ response: { reply: '只交付程序，协作问题详见独立报告。', ...(ctx.purpose === 'task_message' ? { forward: null } : { questions: [] }), ...output } })
  } }
  const orchestrator = decide && new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  closers.push(async () => { orchestrator?.close(); await h.close() })
  const id = h.prepare(steps, undefined, ['native'], 2).task.id
  h.effects.start(); await h.effects.idle()
  const read = () => h.engine.taskGroup(id, 'local-owner')
  return { ...h, id, calls, contexts, read, orchestrator }
}

it.each(['passed', 'pending', 'failed', 'not_applicable'])('a %s joint finding is neither a work order nor a delivery', async status => {
  const h = await checkout(status)
  const detail = h.read()
  expect(detail.task.stage, detail.task.blocker).toBe('verifying')
  expect(detail.delivery!.manifest).toBeUndefined()
  expect(detail.delivery!.receipts?.[0]?.raw_report?.delivery?.scenarios?.[0]?.status).toBe(status)
  expect(h.calls.sort()).toEqual(['discount', 'joint', 'shipping'])
  expect(detail.events.some(e => e.type === 'execution.rework')).toBe(false)
})

it.each(['deliver', 'deliver_with_issues'] as const)('records the controller choice %s without rewriting the reply or a failed scenario', async control => {
  const reply = '运费程序已做好。两项并行时还有一个问题，详见独立报告。'
  const h = await checkout('failed', ctx => ({ control, reply, artifact_ids: ctx.current_artifacts.slice(0, 1) }))
  const detail = h.read()
  expect(h.contexts.map(c => c.stage)).toEqual(['verifying'])
  expect(h.contexts[0].available_controls).toEqual(expect.arrayContaining(['deliver', 'deliver_with_issues']))
  expect(h.contexts[0].delivery_preflight.warnings.join(' ')).toContain('overlap')
  expect(h.contexts[0].delivery_instruction).not.toContain('delivery.progress')
  expect(detail.task.stage, JSON.stringify(detail.events.slice(-4))).toBe('completed')
  expect(detail.task.reply).toBe(reply)
  expect(h.store.memory.entries.list(h.id, undefined, 0, 1000).filter(row => row.kind === 'agent.reply' && !row.scope)
    .map(row => row.content)).toEqual([reply])
  expect(detail.delivery!.manifest).toMatchObject({ verification: 'reported', master_decision: { action: control, explanation: reply },
    stages: [{ conclusion: 'failed' }] })
  expect(detail.delivery!.manifest!.host_notes).toEqual(expect.arrayContaining([
    expect.stringContaining('overlap'), expect.stringContaining('联合验收范围整组交付')]))
  expect(detail.delivery!.manifest!.artifact_ids).toHaveLength(1)
  expect(h.contexts[0].delivery_preflight.joint_scope.artifact_ids).toHaveLength(2)
  expect(detail.delivery!.manifest!.linked_artifact_ids).toHaveLength(1)
  expect(detail.delivery!.manifest!.check_ids).toHaveLength(2)
  expect(new Set([...detail.delivery!.manifest!.artifact_ids, ...detail.delivery!.manifest!.linked_artifact_ids!]))
    .toEqual(new Set(detail.delivery!.artifacts.map(f => f.id)))
  expect(detail.delivery!.scenarios?.[0]?.status).toBe('failed')
  expect(detail.grant?.revoked_at).toBeTruthy()
  h.orchestrator!.recover()
  await h.effects.idle()
  expect(h.contexts).toHaveLength(1)
})

it('answers a later progress question from the registered facts without repeating delivery', async () => {
  const reply = '程序已交付。两个模块一起运行时还有一个问题。'
  const h = await checkout('failed', ctx => {
    if (ctx.purpose !== 'task_message') return { control: 'deliver_with_issues', reply }
    const p = ctx.delivery.progress
    return { control: null, reply: `工作项完成了 ${p.completed}/${p.total}，验收场景通过了 ${p.accepted}/${p.required}。` }
  })
  const before = h.read()
  expect(before.task.reply).toBe(reply)
  h.orchestrator!.message(h.id, { text: '具体完成了多少个工作项？验收通过了几个场景？' }, deliveryIdentity())
  await h.effects.idle()
  const after = h.read()
  expect(h.contexts.map(c => c.stage)).toEqual(['verifying', 'completed'])
  expect(after.events.findLast(e => e.type === 'conversation.replied')?.data.reply).toBe('工作项完成了 3/3，验收场景通过了 0/1。')
  expect(after.events.filter(e => e.type === 'delivery.completed')).toHaveLength(1)
  expect(after.delivery?.manifest).toEqual(before.delivery?.manifest)
  expect(h.calls).toHaveLength(3)
})

it('takes no action on a changed file during decision', async () => {
  const h = await checkout('passed', (_, dir) => {
    writeFileSync(join(dir, 'shipping.py'), 'shipping=77')
    return { control: 'deliver' }
  })
  expect(h.contexts).toHaveLength(1)
  expect(h.read().task.stage).toBe('verifying')
  expect(h.read().delivery!.manifest).toBeUndefined()
  expect(h.read().grant!.revoked_at).toBeUndefined()
})

it.each(['passed', 'failed'] as const)('23 keeps every jointly tested version in scope for a %s finding', async status => {
  const h = await checkout(status)
  const { task, delivery } = h.read()
  const [one, two] = delivery!.artifacts
  const submit = (action: 'deliver_with_issues' | 'deliver') => h.engine.deliverTask(h.id, task.version, {
    action, basis: new TaskDelivery(h.store, () => '').decisionBasis(task), at: new Date().toISOString(),
    thread_id: 'review', turn_id: 'selected', explanation: '仅列出一个工单'
  }, [one!.id], deliveryIdentity())
  expect(() => submit('deliver')).toThrow()
  expect(() => submit('deliver_with_issues')).toThrow(/必交|联合/)
  writeFileSync(join(h.directory, two!.path!), 'changed')
  expect(() => submit('deliver_with_issues')).toThrow()
  expect(h.read().delivery!.manifest).toBeUndefined()
  expect(h.read().delivery!.scenarios).toEqual(delivery!.scenarios)
})

it('runs only named rework and retest once after an unattributed joint failure', async () => {
  const h = await checkout('failed', ctx => ctx.automation?.reworks ? { control: 'deliver' } : {
    control: 'rework_steps', targets: [{ step_id: 'shipping', instruction: '调整运费' }, { step_id: 'joint', instruction: '复验联动' }],
  })
  const end = h.read()
  expect(h.calls.slice(2), JSON.stringify(end.events.slice(-4))).toEqual(['joint', 'shipping', 'joint'])
  expect(end.delivery!.scenarios!.map(s => s.status)).toEqual(['failed', 'passed'])
  expect(end.task.stage, end.task.blocker).toBe('completed')
  expect(end.task.automation?.[end.plan!.hash]?.reworks).toBe(1)
})

it('lets a controller ask first, then resume the decision on a user reply', async () => {
  const reply = '报告已交付，并行执行的情况还没有验证。'
  const h = await checkout('pending', ctx => ctx.purpose === 'task_message' ? { control: 'deliver_with_issues', reply } : { control: null })
  expect(h.read().task.stage).toBe('verifying')
  h.orchestrator!.message(h.id, { text: '保留待验证项并交付报告。' }, deliveryIdentity())
  await h.effects.idle()
  expect(h.read().task.stage, JSON.stringify(h.read().events.slice(-3))).toBe('completed')
  expect(h.read().delivery!.scenarios![0]!.status).toBe('pending')
  expect(h.contexts[1].available_controls).toEqual(expect.arrayContaining(['deliver', 'deliver_with_issues']))
  expect(h.contexts[1].delivery_instruction).not.toContain('delivery.progress')
  expect(h.read().events.findLast(e => e.type === 'conversation.replied')?.data.reply).toBe(reply)
  expect(h.read().delivery!.manifest!.master_decision!.explanation).toBe(reply)
  expect(h.read().delivery!.manifest!.host_notes?.join(' ')).toContain('overlap')
  expect(h.store.memory.entries.list(h.id, undefined, 0, 1000).filter(row => row.kind === 'conversation.reply')
    .map(row => row.content)).toEqual([reply])
  expect(h.contexts).toHaveLength(2)
})

it('authenticates the current receipt and rejects a stale decision, a missing receipt and a revoked grant', async () => {
  const h = await checkout('failed')
  const t = h.read().task
  const basis = new TaskDelivery(h.store, () => '').decisionBasis(t)
  const state = h.store.cluster.deliveries.get(t.id)!
  state.receipts = []
  h.store.cluster.deliveries.save(t.id, state)
  expect(() => h.engine.deliverTask(t.id, t.version, { basis, action: 'deliver', explanation: 'ok', at: 'now',
    thread_id: 'master', turn_id: '1' }, undefined, deliveryIdentity())).toThrow('变化')
  expect(() => decideDelivery(h, t.id)).toThrow('真实报告')
  h.store.cluster.grants.revoke(t.grant_id!, 'now')
  expect(() => decideDelivery(h, t.id)).toThrow('授权')
  expect(h.read().delivery!.manifest).toBeUndefined()
})
