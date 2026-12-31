/** Sanitised P5 structure only. SQLite, files and the scheduler are real; model turns, APK and UI timing are synthetic. */
import { afterEach, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import type { DeliveryArtifact, DeliveryCheck } from '../src/cluster/delivery-model.ts'
import type { PlanStep } from '../src/cluster/model.ts'

const hosts: ReturnType<typeof deliveryHost>[] = []
afterEach(async () => { for (const h of hosts.splice(0)) await h.close() })
const steps = (id: string, output_files: string[], depends_on: string[] = []): PlanStep => ({
  id, title: id, role: 'executor', acceptance: '按已批准步骤生成', depends_on, output_files, write_paths: output_files,
})
const docs = Array.from({ length: 9 }, (_, i) => 'doc' + i + '.md')
const items = ['expression', 'ui-8s', 'offline']
const app = ['fixture.apk', 'web.txt', 'service.txt', 'web-report.txt', 'offline.txt']
const script = 'expand.cjs'
const handoff = (from_step: string, paths: string[]) => paths.map(path => ({ from_step, path }))
const plan: PlanStep[] = [
  steps('android', app), steps('tools', [script]),
  { ...steps('p5', [], ['android', 'tools']), role: 'verifier',
    input_files: [...handoff('android', app), ...handoff('tools', [script])],
    acceptance_items: items.map(id => ({ id, outcome: id })) },
  { ...steps('docs', docs, ['p5']), requires_acceptance: items },
  { ...steps('release', [], ['docs']), role: 'verifier', input_files: handoff('docs', docs) },
]
async function p5(mode: 'unknown' | 'script' | 'ambiguous' | 'invalid' | 'ready' | 'failed' | 'apk' | 'unexplained' | 'subset' | 'reassigned') {
  const calls: string[] = [], proofs: string[] = []
  const host = deliveryHost({ async run(_, input, _schema, signal, config, session) {
    const ctx = JSON.parse(input), root = session!.directory, step: string = session!.resumed_thread ?? ctx.work_item.id
    const id = mode === 'reassigned' && step === 'p5' && config!.agent.id === 'verifier' ? 'first-review' : step
    const first = !calls.includes(id)
    calls.push(id)
    session!.event('session.started', { thread_id: id })
    const result = (delivery: unknown, state = 'ready') => ({ thread_id: id, turn_id: crypto.randomUUID(),
      output: { state, summary: '验收过程已记录', delivery } })
    if (id === 'first-review') return result({ files: [], checks: [] })
    if (['android', 'tools', 'docs'].includes(id)) {
      const files = plan.find(s => s.id === id)!.output_files!
      for (const file of files) writeFileSync(join(root, file), file !== script ? file + (file === app[0] && !first ? ' rebuilt' : '') :
        first && mode !== 'ambiguous' && mode !== 'apk' ? 'module.exports = () => "无法解析"' :
          'module.exports = s => s.replace(/^(\\d+)\\((\\d+)\\+x\\)$/, (_, n, c) => n + "x+" + n * c)')
      return result({ files: files.map(path => ({ path, name: path })), checks: [] })
    }
    const candidates: DeliveryArtifact[] = ctx.delivery_candidates
    const check = (file: DeliveryArtifact) => ({ artifact_id: file.id, sha256: file.sha256, method: '读取隔离文件',
      evidence: readFileSync(join(root, file.path!), 'utf8'), status: 'passed' })
    if (id === 'release') return result({ files: [], checks: candidates.map(check) })
    const get = (path: string) => candidates.find(f => f.path === path)!
    signal.throwIfAborted()
    const actual = execFileSync(process.execPath, ['-p', 'require("./expand.cjs")("12(6+x)")'],
      { cwd: root, timeout: 5000, windowsHide: true, encoding: 'utf8' }).trim()
    proofs.push(actual)
    const broken = actual !== '12x+72'
    const checks = (first ? candidates : [get(mode === 'apk' ? app[0]! : script)]).map(file => file.path === script && broken
      ? { ...check(file), status: 'failed', evidence: '12(6+x) 无法解析，token=p5_private_test',
        ...(mode === 'invalid' ? { sha256: '0'.repeat(64) } : {}) } : check(file))
    const retained_check_ids = first ? [] : ctx.verification_evidence.checks
      .filter((c: DeliveryCheck) => c.status === 'passed' && candidates.some(f => f.id === c.artifact_id)).map((c: DeliveryCheck) => c.id)
    const scenarios = items.map((item_id, i) => {
      const waits = first ? [8001, 8200, 8100] : [7950, 7990, 7950]
      const failed = i === 0 ? broken : i === 1 && waits.every(ms => ms > 8000)
      const paths = i === 0 ? [script, app[0]!] : i === 1 ? app.slice(0, 3) : [app[4]!]
      if (!first && i === 0 && mode === 'subset') paths.pop()
      return { item_id, artifact_ids: paths.map(path => get(path).id),
        environment: 'simulation', status: failed ? 'failed' : 'passed', method: '离线合成回归',
        cases: i === 1 ? 3 : 1, input: i === 0 ? '12(6+x)' : item_id, expected: i === 0 ? '12x+72' : '8 秒内响应',
        actual: i === 0 ? actual : i === 1 ? JSON.stringify(waits) : '可用',
        ...(first && mode === 'apk' && i === 1 && { responsible_artifact_id: get(app[0]!).id }),
        ...(!first && mode !== 'unexplained' && { resolution: mode === 'apk' ? '核对重建的合成安装包及联合输入后重测' :
          i === 0 ? '修正脚本并用原式核对结果' : '核查操作顺序并保持原 8 秒条件重测' }),
        reproduce: '按原始输入重测', untested: '未测真实设备，等待超时原因待核实' }
    })
    if (mode === 'unknown') session!.event('native.tool', { name: 'external', call_id: 'pending', status: 'started' })
    return result({ files: [], checks, scenarios, retained_check_ids },
      !first || mode === 'ready' || mode === 'ambiguous' ? 'ready' : mode === 'failed' ? 'failed' : 'blocked')
  } })
  hosts.push(host)
  const start = host.prepare(plan)
  host.effects.start()
  await host.effects.idle()
  if (mode === 'reassigned') {
    const initial = host.engine.taskGroup(start.task.id, 'local-owner')
    expect(initial.task.stage, initial.task.blocker).toBe('waiting_input')
    const replace = (role: string) => {
      const { id: _agent, version: _version, ...profile } = host.settings.agents().find(a => a.id === role)!
      return host.settings.saveAgent(undefined, { ...profile, name: '新成员-' + role }, deliveryIdentity()).id
    }
    const pending = host.engine.saveTaskPlan(start.task.id, { expected_version: initial.task.version,
      revision_request: { base_hash: start.plan!.hash, reason: '替换终验和定稿成员', links: [] },
      steps: [{ ...plan[2]!, agent_id: replace('verifier') }, { ...plan[3]!, agent_id: replace('executor') }] }, deliveryIdentity())
    expect(pending.pending_plan!.changes!.changed).toEqual(['p5', 'docs'])
    host.engine.approveTaskStage(start.task.id, { expected_version: pending.task.version, stage: 'plan', decision: 'approve',
      target_hash: pending.pending_plan!.hash, execution_hash: pending.pending_envelope!.hash }, deliveryIdentity())
    await host.effects.idle()
  }
  const id = start.task.id, first = host.engine.taskGroup(id, 'local-owner')
  expect(first.events.some(e => e.type === 'execution.rework')).toBe(false)
  expect(calls.filter(c => c === 'p5')).toHaveLength(1)
  const repair = () => host.engine.reworkSteps(id, [
    { step_id: mode === 'apk' ? 'android' : 'tools', instruction: '按独立报告复现并修复' },
    { step_id: 'p5', instruction: '核对相同输入和全部三个场景' },
  ], deliveryIdentity(), first.work_items.find(t => t.step_id === 'p5')!.id)
  if (mode === 'unknown') expect(repair).toThrow()
  if (!['unknown', 'invalid', 'ambiguous'].includes(mode)) {
    repair()
    await host.effects.idle()
    if (!['unexplained', 'subset'].includes(mode)) decideDelivery(host, id)
  }
  return { host, calls, proofs, start, end: host.engine.taskGroup(start.task.id, 'local-owner') }
}
it('keeps blocked P5 facts quarantined on an unconfirmed external operation', async () => {
  const { end, calls, host } = await p5('unknown')
  expect(end.delivery!.checks, end.task.blocker).toHaveLength(6)
  expect(end.delivery!.scenarios).toHaveLength(3)
  expect(end.delivery!.scenarios!.filter(s => s.status === 'failed')).toHaveLength(2)
  expect(end.delivery!.checks.every(c => c.review_reason)).toBe(true)
  expect(JSON.stringify(end.delivery)).not.toContain('p5_private_test')
  expect(calls).toEqual(['android', 'tools', 'p5'])
  expect(host.engine.canVerify(end.task.id)).toBe(false)
  expect(end.delivery!.manifest).toBeUndefined()
})
it('does not invalidate every joint producer when responsibility is unknown', async () => {
  const { end, calls, host } = await p5('ambiguous')
  expect(calls).toEqual(['android', 'tools', 'p5'])
  expect(end.delivery!.stages?.[0]?.conclusion).toBe('failed')
  expect(end.delivery!.stages?.[0]?.next).toContain('总控')
  expect(host.engine.canVerify(end.task.id)).toBe(true)
})
it('treats a second trusted blocked verdict as new evidence and stops at three authorized repairs', async () => {
  const calls: string[] = []
  const h = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    const ctx = JSON.parse(input), thread_id = session!.resumed_thread ?? ctx.work_item.id
    session!.event('session.started', { thread_id })
    calls.push(thread_id)
    const output = role === 'verifier'
      ? { state: 'blocked', summary: '仍需修复', delivery: { files: [], checks: ctx.delivery_candidates.map((f: DeliveryArtifact) =>
        ({ artifact_id: f.id, sha256: f.sha256, method: '复查报告', status: 'failed', evidence: '缺少必要字段' })) } }
      : { state: 'ready', summary: '待复核版本 ' + calls.length }
    return { thread_id, turn_id: crypto.randomUUID(), output }
  } })
  hosts.push(h)
  const start = h.prepare()
  h.effects.start()
  await h.effects.idle()
  const repair = () => h.engine.reworkSteps(start.task.id, [
    { step_id: 'build', instruction: '补全字段' }, { step_id: 'verify', instruction: '检查字段' }], deliveryIdentity())
  for (let n = 1; n <= 3; n++) {
    expect(calls).toHaveLength(n * 2)
    repair()
    await h.effects.idle()
  }
  expect(repair).toThrow('3 轮')
  const final = h.engine.taskGroup(start.task.id, 'local-owner')
  expect(calls, final.task.blocker).toEqual(Array(4).fill(['build', 'verify']).flat())
  expect(final.task.automation?.[start.plan!.hash]?.reworks).toBe(3)
  expect(final.delivery!.checks.filter(c => c.status === 'failed')).toHaveLength(4)
  expect(final.events.filter(e => e.type === 'execution.rework').every(e => e.data.automatic === false)).toBe(true)
  expect(final.delivery!.manifest).toBeUndefined()
  expect(h.engine.canVerify(start.task.id)).toBe(false)
}, 15000)
it('changes only two bindings and repairs the inherited producer under the current grant', async () => {
  const { host, start, end, proofs, calls } = await p5('reassigned')
  expect(calls, end.task.blocker).toEqual(['android', 'tools', 'first-review', 'p5', 'tools', 'p5', 'docs', 'release'])
  expect(end.task.stage, end.task.blocker).toBe('completed')
  expect(end.plan!.revision).toBe(2)
  expect(end.plan!.inherited_tickets).toMatchObject({ android: start.task.ticket_ids[0], tools: start.task.ticket_ids[1] })
  expect(end.task.automation?.[end.plan!.hash]?.reworks).toBe(1)
  expect(proofs).toEqual(['无法解析', '12x+72'])
  const ticket = host.store.tickets.get(start.task.ticket_ids[1]!)!
  expect(ticket.assignments[1]?.native).toMatchObject({ thread_id: 'tools', resumption: 'confirmed' })
  expect(ticket.assignments[1]?.resumeThreadId).toBe(ticket.assignments[0]!.native!.thread_id)
  expect(end.delivery!.artifacts.filter(f => f.path === script).map(f => f.plan_hash)).toEqual([start.plan!.hash, start.plan!.hash])
  expect(end.delivery!.manifest?.plan_hash).toBe(end.plan!.hash)
}, 20000)
it('retains a completed supplement on rename and grants one new round for an added boundary check', async () => {
  const calls: string[] = []
  const h = deliveryHost({ async run(_role, input, _schema, _signal, _config, session) {
    const ctx = JSON.parse(input), id = session!.resumed_thread ?? ctx.work_item.id
    session!.event('session.started', { thread_id: id })
    calls.push(id)
    const delivery = ['build', 'verify'].includes(ctx.work_item?.id ?? id) ? undefined : { files: [], checks: ctx.delivery_candidates.map(
      (f: DeliveryArtifact) => ({ artifact_id: f.id, sha256: f.sha256, status: 'passed', method: '独立阅读报告', evidence: '已核实报告' })) }
    return { thread_id: id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '本次已完成', delivery } }
  } })
  hosts.push(h)
  const start = h.prepare(), id = start.task.id
  const read = () => h.engine.taskGroup(id, 'local-owner')
  h.effects.start()
  await h.effects.idle()
  h.engine.dispatchVerification(id, { expected_version: read().task.version }, deliveryIdentity())
  await h.effects.idle()
  const original = decideDelivery(h, id)
  expect(original.task.stage).toBe('completed')
  const revise = async (step: PlanStep) => {
    const base = read()
    const pending = h.engine.saveTaskPlan(id, { expected_version: base.task.version, steps: [step],
      revision_request: { base_hash: base.plan!.hash, reason: '更新主计划', links: [] } }, deliveryIdentity())
    h.engine.approveTaskStage(id, { expected_version: pending.task.version, stage: 'plan', decision: 'approve',
      target_hash: pending.pending_plan!.hash, execution_hash: pending.pending_envelope!.hash }, deliveryIdentity())
    await h.effects.idle()
    return read()
  }
  await revise({ ...original.plan!.steps[0]!, title: '制作成品' })
  const renamed = decideDelivery(h, id)
  expect(renamed.task.stage, renamed.task.blocker).toBe('completed')
  expect(renamed.delivery!.previous_manifests).toEqual([original.delivery!.manifest])
  expect(renamed.delivery!.manifest!.check_ids).toEqual(original.delivery!.manifest!.check_ids)
  expect(calls).toHaveLength(3)
  const changed = await revise({ ...renamed.plan!.steps[1]!, acceptance: '新增边界检查' })
  expect(changed.task.stage, changed.task.blocker).toBe('verifying')
  expect(changed.delivery!.manifest).toBeUndefined()
  expect(h.engine.canVerify(id)).toBe(true)
  expect(calls).toHaveLength(4)
  h.engine.dispatchVerification(id, { expected_version: read().task.version }, deliveryIdentity())
  await h.effects.idle()
  decideDelivery(h, id)
  expect(read().task.stage).toBe('completed')
  expect(read().delivery!.manifest!.check_ids).not.toEqual(original.delivery!.manifest!.check_ids)
  expect(calls).toHaveLength(5)
  expect(h.engine.canVerify(id)).toBe(false)
}, 15000)
it.each([false, true])('links successive outputs by approved logical identity, never by a shared path (new step=%s)', async changedId => {
  let count = 0
  const h = deliveryHost({ async run(_role, input, _schema, _signal, _config, session) {
    const thread_id = session!.resumed_thread ?? JSON.parse(input).work_item.id
    session!.event('session.started', { thread_id })
    writeFileSync(join(session!.directory, 'fixture.apk'), 'fixture ' + (++count))
    return { thread_id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '合成版本',
      delivery: { files: [{ path: 'fixture.apk', name: 'fixture.apk' }], checks: [] } } }
  } })
  hosts.push(h)
  const producer = steps('android', ['fixture.apk'])
  const initial = h.prepare([producer]), id = initial.task.id
  h.effects.start()
  await h.effects.idle()
  const base = decideDelivery(h, id)
  const pending = h.engine.saveTaskPlan(id, { expected_version: base.task.version,
    revision_request: { base_hash: base.plan!.hash, reason: '核实新包', links: changedId ? [{ from: ['android'], to: [] }] : [] },
    steps: [{ ...producer, id: changedId ? 'separate' : producer.id, acceptance: '升级模拟包' }] }, deliveryIdentity())
  h.engine.approveTaskStage(id, { expected_version: pending.task.version, stage: 'plan', decision: 'approve',
    target_hash: pending.pending_plan!.hash, execution_hash: pending.pending_envelope!.hash }, deliveryIdentity())
  await h.effects.idle()
  const final = decideDelivery(h, id)
  expect(final.task.stage, final.task.blocker).toBe('completed')
  const [old, current] = final.delivery!.artifacts
  expect(old!.ticket_id).not.toBe(current!.ticket_id)
  expect(old!.sha256).not.toBe(current!.sha256)
  expect(current!.replaces).toBe(changedId ? undefined : old!.id)
  expect(final.delivery!.manifest!.artifact_ids).toEqual([current!.id])
}, 15000)
it('quarantines an invalid blocked check and its joint scenario without losing the remaining facts', async () => {
  const { end, calls } = await p5('invalid')
  expect(calls).toEqual(['android', 'tools', 'p5'])
  expect(end.delivery!.checks.filter(c => !c.review_reason)).toHaveLength(5)
  expect(end.delivery!.checks.filter(c => c.review_reason)).toHaveLength(1)
  expect(end.delivery!.scenarios?.filter(c => c.review_reason)).toHaveLength(1)
  expect(end.delivery!.manifest).toBeUndefined()
})
it('retests a newly attributed APK and never promotes the previous bytes or the superseded joint experiment', async () => {
  const { calls, end } = await p5('apk')
  expect(calls, end.task.blocker).toEqual(['android', 'tools', 'p5', 'android', 'p5', 'docs', 'release'])
  const state = end.delivery!, versions = state.artifacts.filter(f => f.path === app[0])
  expect(versions).toHaveLength(2)
  expect(versions[1]!.sha256).not.toBe(versions[0]!.sha256)
  expect(versions[1]!.replaces).toBe(versions[0]!.id)
  expect(state.manifest!.artifact_ids).not.toContain(versions[0]!.id)
  expect(state.manifest!.artifact_ids).toContain(versions[1]!.id)
  expect(state.scenarios![4]!.artifact_ids).toContain(versions[1]!.id)
  expect(state.scenarios![4]!.resolves).toEqual([state.scenarios![1]!.id])
  expect(state.artifacts.filter(f => f.path === 'web.txt')).toHaveLength(1)
  expect(end.task.stage).toBe('completed')
}, 15000)
it.each(['unexplained', 'subset'] as const)('rejects a silent pass or reduced joint inputs after repair (%s)', async mode => {
  const { end, calls, host } = await p5(mode)
  expect(calls).not.toContain('docs')
  expect(host.engine.canVerify(end.task.id)).toBe(true)
  expect(end.delivery!.manifest).toBeUndefined()
  expect(end.delivery!.scenarios!.filter(s => s.status === 'failed')).toHaveLength(2)
}, 15000)
it.each(['script', 'ready', 'failed'] as const)('repairs only the script, rechecks all three scenarios and gates nine documents (%s)', async mode => {
  const { end, calls, proofs, start, host } = await p5(mode)
  expect(calls, JSON.stringify({ blocker: end.task.blocker, holds: end.task.blocked_items })).toEqual(
    ['android', 'tools', 'p5', 'tools', 'p5', 'docs', 'release'])
  expect(proofs).toEqual(['无法解析', '12x+72'])
  expect(end.task.automation?.[start.plan!.hash]?.reworks).toBe(1)
  const ticket = host.store.tickets.get(start.task.ticket_ids[2]!)!
  expect(ticket.assignments.map(a => a.report?.state)).toEqual([mode === 'script' ? 'blocked' : mode, 'ready'])
  expect(ticket.assignments.at(-1)?.native?.resumption).toBe('confirmed')
  const state = end.delivery!, versions = state.artifacts.filter(f => f.path === script)
  expect(versions).toHaveLength(2)
  expect(versions[1]).toMatchObject({ replaces: versions[0]!.id })
  expect(state.artifacts.filter(f => f.path === 'fixture.apk')).toHaveLength(1)
  expect(state.scenarios?.map(s => s.status)).toEqual(['failed', 'failed', 'passed', 'passed', 'passed', 'passed'])
  expect(end.task.stage, end.task.blocker).toBe('completed')
  expect(state.manifest!.artifact_ids).toHaveLength(15)
  expect(state.manifest!.check_ids).toHaveLength(15)
  expect(state.manifest!.scenario_ids).toEqual(state.scenarios!.slice(3).map(s => s.id))
  expect(state.manifest!.artifact_ids).not.toContain(versions[0]!.id)
  expect(JSON.stringify(state)).not.toContain('p5_private_test')
}, 15000)
