import { afterEach, expect, it } from 'vitest'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import { DeliveryOutputSchema } from '../src/cluster/delivery-model.ts'

const hosts: ReturnType<typeof deliveryHost>[] = []
afterEach(async () => { for (const host of hosts.splice(0)) await host.close() })
const offline = { id: 'offline', outcome: '断网后保留提交' }
const defer = { owner: 'verifier', condition: '取得测试凭据', due_step: 'audit' }
const base = { id: 'build', title: '提交', acceptance: '断网可用', role: 'executor', depends_on: [], write_paths: [] }
const sample = { method: '接口重放', cases: 2, environment: 'real', input: '两次提交', expected: '单条记录',
  actual: '查询到一条记录', reproduce: '提交两次后重启查询', untested: '未使用生产凭据' }

async function exercise(allow: boolean, live: string, downstream = false) {
  const steps: PlanStep[] = [base, { ...base, id: 'audit', role: 'verifier', depends_on: ['build'], acceptance_items: [
    offline, { id: 'live', outcome: '真实调用', required_environment: 'real', ...(allow ? { defer } : {}) },
  ] }]
  if (downstream) steps.push({ ...base, id: 'dependent', depends_on: ['audit'], requires_acceptance: ['live'] },
    { ...base, id: 'independent', depends_on: ['audit'] })
  const calls: string[] = []
  let foreignId: string | undefined
  const h = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    const { work_item, delivery_candidates } = JSON.parse(input)
    // Unchanged work_item may be omitted by the native context delta on a resumed turn.
    const thread_id = session!.resumed_thread ?? work_item.id
    session!.event('session.started', { thread_id })
    calls.push(thread_id)
    const reply = (delivery?: unknown) => ({ thread_id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '检查结束', delivery } })
    if (role !== 'verifier') return reply()
    const { id: artifact_id, sha256 } = delivery_candidates[0]
    const fact = { ...sample, artifact_ids: [artifact_id], status: 'passed' }
    if ((work_item?.id ?? thread_id) !== 'audit') return reply({ files: [],
      checks: delivery_candidates.map((f: { id: string; sha256: string }) => ({ artifact_id: f.id, sha256: f.sha256,
        status: 'passed', method: '逐项验证', evidence: '完成' })),
      scenarios: [{ ...fact, item_id: 'live', ...(live === 'pending' ? { status: 'pending', cases: 0, actual: '仍缺凭据' } : {}),
        ...(live === 'foreign' ? { artifact_ids: [foreignId] } : {}) }] })
    return reply({ files: [], checks: [{ artifact_id, sha256, status: 'passed', method: '查询', evidence: '工程测试通过' }],
      scenarios: [{ ...fact, item_id: 'offline' }, ...(live === 'absent' ? [] : [{ ...fact, item_id: 'live',
        ...(live === 'failed' ? { status: 'failed', actual: '实际发生重复提交' }
          : live === 'redact' ? { actual: '返回 token=private_test_value' }
          : ['pending', 'foreign'].includes(live) ? { cases: 0, status: 'pending', actual: '缺少测试凭据' } : live === 'mock' ? { environment: 'simulation' } : {}) }])] })
  } })
  hosts.push(h)
  const start = h.prepare(steps)
  h.effects.start()
  await h.effects.idle()
  const detail = () => h.engine.taskGroup(start.task.id, 'local-owner')
  if (live === 'foreign') {
    const independent = detail().work_items.find(w => w.step_id === 'independent')!
    foreignId = detail().delivery!.artifacts.find(f => f.ticket_id === independent.id)!.id
  }
  return { h, detail, calls }
}

it.each(['pending', 'mock', 'absent'])('A5 retains deferral facts when the master chooses delivery with issues (%s)', async live => {
  const { h, detail } = await exercise(true, live)
  expect(detail().delivery?.manifest).toBeUndefined()
  const result = decideDelivery(h, detail().task.id, 'deliver_with_issues')
  expect(result.delivery?.manifest).toMatchObject({ scope: 'declared', verification: 'reported', master_decision: { action: 'deliver_with_issues' } })
  expect(result.delivery?.stages?.[0]).toMatchObject({ conclusion: 'conditional', gaps: [{ item_id: 'live', ...defer }] })
  expect(result.delivery?.scenarios?.find(item => item.item_id === 'live')?.status)
    .toBe(live === 'mock' ? 'passed' : live === 'pending' ? 'pending' : undefined)
  expect(result.delivery?.checks.map(check => check.status)).toEqual(['passed'])
})
it.each(['pending', 'mock', 'absent'])('A6 records missing real evidence without issuing a delivery decision (%s)', async live => {
  const { detail } = await exercise(false, live)
  expect(detail().delivery?.manifest).toBeUndefined()
  expect(detail().delivery?.stages?.[0]?.conclusion).toBe('blocked')
})
it.each(['pending', 'mock'])('A5 releases only the engineering branch until independent evidence is supplied (%s)', async live => {
  const { h, detail, calls } = await exercise(true, live, true)
  expect(calls).toContain('independent')
  expect(calls).not.toContain('dependent')
  expect(detail().delivery?.manifest).toBeUndefined()
  expect(h.engine.canVerify(detail().task.id)).toBe(true)
  h.engine.dispatchVerification(detail().task.id, { expected_version: detail().task.version }, deliveryIdentity())
  await h.effects.idle()
  expect(calls.filter(id => id === 'dependent')).toHaveLength(live === 'mock' ? 1 : 0)
  expect(calls.filter(id => id === 'independent')).toHaveLength(1)
  expect(h.engine.canVerify(detail().task.id)).toBe(false)
})
it('requires positive case counts for passed or failed independent experiments', () => {
  for (const status of ['passed', 'failed']) expect(DeliveryOutputSchema.safeParse({ files: [], checks: [],
    scenarios: [{ ...sample, status, cases: 0, artifact_ids: ['a'], item_id: 'offline' }] }).success).toBe(false)
})
it('rejects a supplemental experiment against an unrelated branch even with a valid file check', async () => {
  const { h, detail, calls } = await exercise(true, 'foreign', true)
  h.engine.dispatchVerification(detail().task.id, { expected_version: detail().task.version }, deliveryIdentity())
  await h.effects.idle()
  expect(calls).not.toContain('dependent')
  expect(detail().work_items.at(-1)?.report).toContain('交接授权')
  expect(detail().delivery?.scenarios?.map(s => s.status)).toEqual(['passed', 'pending'])
  expect(detail().delivery?.manifest).toBeUndefined()
})
it('A5 never defers a defect observed during an otherwise deferrable experiment', async () => {
  const { detail, calls } = await exercise(true, 'failed')
  expect(calls.filter(id => id === 'build'), JSON.stringify({ calls, blocker: detail().task.blocker,
    work: detail().work_items.map(w => w.report), stages: detail().delivery?.stages })).toHaveLength(1)
  expect(detail().delivery?.manifest).toBeUndefined()
  const stage = detail().delivery?.stages?.[0]
  expect(stage?.conclusion).toBe('failed')
  expect(stage?.gaps[0]).not.toHaveProperty('owner')
  expect(stage?.gaps[0]?.reason).toBe('实际发生重复提交')
})
it('redacts free-form evidence before storing it without changing version references', async () => {
  const { h, detail } = await exercise(false, 'redact')
  expect(detail().delivery?.scenarios?.at(-1)?.actual).toContain('[REDACTED]')
  expect(JSON.stringify(detail().delivery)).not.toContain('private_test_value')
  expect(decideDelivery(h, detail().task.id).delivery?.manifest?.scope).toBe('declared')
})
it('A5 binds complete acceptance to the tested scenarios', async () => {
  const { h, detail } = await exercise(false, 'real')
  expect(detail().delivery?.manifest).toBeUndefined()
  expect(decideDelivery(h, detail().task.id).delivery?.manifest).toMatchObject({ scope: 'declared', verification: 'reported',
    scenario_ids: detail().delivery?.scenarios?.map(s => s.id) })
})
