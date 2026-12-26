import { afterEach, expect, it } from 'vitest'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import type { PlanStep } from '../src/cluster/model.ts'

const hosts: ReturnType<typeof deliveryHost>[] = []
afterEach(async () => { for (const h of hosts.splice(0)) await h.close() })

it.each(['complete', 'no-resolution', 'subset', 'simulation', 'other-item', 'missing-check'])(
  'links only a proven independent retest to the original joint failure (%s)', async mode => {
    const steps: PlanStep[] = ['a','b'].map(id => ({ id, title: id, role: 'executor', acceptance: id, depends_on: [], write_paths: [] }))
    steps.push({ id: 'review', role: 'verifier', title: 'test', acceptance: 'joint', depends_on: ['a','b'], write_paths: [],
      acceptance_items: [{ id: 'joint', outcome: 'joint', required_environment: 'real' }, { id: 'other', outcome: 'other' }] },
      { ...steps[0]!, id: 'after', depends_on: ['review'], requires_acceptance: ['joint'] })
    const calls: string[] = []
    let evidence: any
    const h = deliveryHost({ async run(role, input) {
      const ctx = JSON.parse(input), id = ctx.work_item.id, files = ctx.delivery_candidates
      calls.push(id)
      const response = (delivery?: unknown) => ({ thread_id: id, turn_id: crypto.randomUUID(),
        output: { state: 'ready', summary: id, delivery } })
      if (role !== 'verifier') return response()
      const extra = id !== 'review'
      if (extra) evidence = ctx
      const resolution = extra && mode !== 'no-resolution' ? '独立重复联合测试，确认原失败消失' : undefined
      const checks = files.map((f: any, i: number) => ({ artifact_id: f.id, sha256: f.sha256,
        status: i === 0 && !extra ? 'failed' : 'passed', resolution, method: 'inspect', evidence: id }))
      const scenario = { item_id: 'joint', artifact_ids: files.map((f: any) => f.id), status: extra ? 'passed' : 'failed',
        resolution, environment: extra && mode === 'simulation' ? 'simulation' : 'real', cases: 2, input: 'both',
        expected: '2', actual: extra ? '2' : '1', method: 'run', reproduce: 'run both', untested: 'none' }
      if (extra && mode === 'subset') scenario.artifact_ids.pop()
      if (extra && mode === 'other-item') scenario.item_id = 'other'
      if (extra && mode === 'missing-check') checks.shift()
      return response({ files: [], checks, scenarios: [scenario] })
    } })
    hosts.push(h)
    const id = h.prepare(steps).task.id
    h.effects.start()
    await h.effects.idle()
    const read = () => h.engine.taskGroup(id, 'local-owner')
    const before = read(), first = before.delivery!.receipts![0]!
    expect(first.inputs).toHaveLength(2)
    expect(before.task.stage).toBe('waiting_input')
    expect(calls).not.toContain('after')
    h.engine.dispatchVerification(id, { expected_version: before.task.version, step_id: 'review' }, deliveryIdentity())
    await h.effects.idle()
    const after = read(), state = after.delivery!, [old, retest] = state.scenarios!
    expect(state.receipts![0]).toEqual(first)
    expect(state.receipts![1]?.supplement_for).toEqual({ ticket_id: first.ticket_id, assignment_id: first.assignment_id })
    expect(old!.status).toBe('failed')
    expect(retest!.ticket_id).not.toBe(old!.ticket_id)
    expect(evidence.verification_evidence.prior_failures?.scenarios[0].id).toBe(old!.id)
    expect(calls.filter(k => k === 'after')).toHaveLength(mode === 'complete' ? 1 : 0)
    if (mode === 'complete') {
      expect(retest!.resolves).toEqual([old!.id])
      expect(state.checks[2]!.resolves).toEqual([state.checks[0]!.id])
      expect(state.stages![0]!.gaps.map(g => g.item_id)).toEqual(['other'])
      expect(after.task.stage).toBe('verifying')
      // Re-read evidence from SQLite. Loss of the source receipt or tampering
      // with the frozen handoff must make the apparent pass ineligible.
      const original = h.store.cluster.deliveries.get(id)!
      for (const damage of ['receipt','handoff','attempt']) {
        const changed = structuredClone(original)
        if (damage === 'receipt') changed.receipts!.shift()
        if (damage === 'handoff') changed.receipts![1]!.inputs[0]!.revision++
        if (damage === 'attempt') changed.receipts![1]!.supplement_for!.assignment_id = 'unrelated'
        h.store.cluster.deliveries.save(id, changed)
        expect(read().delivery!.stages![0]!.gaps.some(g => g.item_id === 'joint')).toBe(true)
      }
      h.store.cluster.deliveries.save(id, original)
    } else expect(state.stages![0]!.conclusion).toBe('failed')
    expect(h.engine.canVerify(id)).toBe(false)
  })

it.each(['complete', 'subset', 'no-resolution', 'missing-check', 'invalid-history'])(
  'retests the unresolved first attempt after a replacement handoff omitted the scenario (%s)', async mode => {
    const producers: PlanStep[] = ['a', 'b'].map(id => ({ id, title: id, role: 'executor', acceptance: id, depends_on: [], write_paths: [] }))
    const calls: string[] = []
    let reviews = 0, evidence: any
    const h = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
      const ctx = JSON.parse(input), id = session!.resumed_thread ?? ctx.work_item.id
      calls.push(id)
      const response = (delivery?: unknown) => {
        const turn_id = crypto.randomUUID()
        session!.event('session.started', { thread_id: id })
        session!.event('session.turn', { thread_id: id, turn_id })
        return { thread_id: id, turn_id, output: { state: 'ready', summary: id + (ctx.rework_feedback ? ' fixed' : ''), delivery } }
      }
      if (role !== 'verifier') return response()
      reviews++
      const files: { id: string; sha256: string }[] = ctx.delivery_candidates
      // The controller reopened the producer and original reviewer. This
      // second handoff is real, but does not itself resolve either failure.
      if (reviews === 2) return response({ files: [], checks: [] })
      const extra = reviews === 3
      if (extra) evidence = ctx.verification_evidence
      const resolution = extra && mode !== 'no-resolution' ? '复验原联合输入，修正后结果为 2' : undefined
      const checks = files.map((f, i) => ({ artifact_id: f.id, sha256: f.sha256, status: extra || i ? 'passed' : 'failed',
        resolution, method: 'inspect', evidence: id }))
      if (extra && mode === 'missing-check') checks.shift()
      const scenario = { item_id: 'joint', artifact_ids: files.map(f => f.id), status: extra ? 'passed' : 'failed',
        resolution, environment: 'real', cases: 2, input: 'both', expected: '2', actual: extra ? '2' : '1',
        method: 'run', reproduce: 'run both', untested: 'none' }
      if (extra && mode === 'subset') scenario.artifact_ids.shift()
      return response({ files: [], checks, scenarios: [scenario] })
    } })
    hosts.push(h)
    const id = h.prepare([...producers, { id: 'review', role: 'verifier', title: 'test', acceptance: 'joint',
      depends_on: ['a', 'b'], write_paths: [], acceptance_items: [{ id: 'joint', outcome: 'joint', required_environment: 'real' }] },
      { ...producers[0]!, id: 'after', depends_on: ['review'], requires_acceptance: ['joint'] }]).task.id
    const read = () => h.engine.taskGroup(id, 'local-owner')
    h.effects.start()
    await h.effects.idle()
    expect(read().task.stage).toBe('waiting_input')
    h.engine.reworkSteps(id, ['a', 'review'].map(step_id => ({ step_id, instruction: '修复 A 并复核' })), deliveryIdentity())
    await h.effects.idle()
    const before = read(), [first, second] = before.delivery!.receipts!
    expect(before.task.stage).toBe('waiting_input')
    expect(second!.ticket_id).toBe(first!.ticket_id)
    expect(second!.assignment_id).not.toBe(first!.assignment_id)
    expect(second!.inputs.some(i => i.revision === 2)).toBe(true)
    expect(calls).not.toContain('after')
    if (mode === 'invalid-history') {
      const damaged = h.store.cluster.deliveries.get(id)!
      damaged.receipts![0]!.inputs[0]!.revision++
      h.store.cluster.deliveries.save(id, damaged)
    }
    h.engine.dispatchVerification(id, { expected_version: before.task.version, step_id: 'review' }, deliveryIdentity())
    await h.effects.idle()
    const state = read().delivery!, [old, retest] = state.scenarios!
    expect(state.receipts![2]?.supplement_for).toEqual({ ticket_id: second!.ticket_id, assignment_id: second!.assignment_id })
    if (mode !== 'invalid-history') expect(state.receipts!.slice(0, 2)).toEqual([first, second])
    expect(calls.filter(k => k === 'after')).toHaveLength(mode === 'complete' ? 1 : 0)
    expect(state.stages![0]!.conclusion).toBe(mode === 'complete' ? 'passed' : 'failed')
    if (mode === 'invalid-history') {
      expect(evidence.prior_failures).toBeUndefined()
      expect(state.stages![0]!.gaps.some(g => g.item_id === 'joint')).toBe(true)
    } else {
      expect(evidence.prior_failures?.scenarios[0].id).toBe(old!.id)
      expect(evidence.prior_failures?.checks[0].id).toBe(state.checks[0]!.id)
    }
    if (mode === 'complete') {
      expect(retest!.resolves).toEqual([old!.id])
      expect(state.checks.some(c => c.resolves?.includes(state.checks[0]!.id))).toBe(true)
      const saved = h.store.cluster.deliveries.get(id)!
      for (const damage of ['missing-receipt', 'wrong-version', 'wrong-attempt']) {
        const changed = structuredClone(saved)
        if (damage === 'missing-receipt') changed.receipts!.shift()
        if (damage === 'wrong-version') changed.receipts![0]!.inputs[0]!.revision++
        if (damage === 'wrong-attempt') changed.receipts![0]!.assignment_id = 'unrelated'
        h.store.cluster.deliveries.save(id, changed)
        expect(read().delivery!.stages![0]!.gaps.some(g => g.item_id === 'joint')).toBe(true)
      }
      h.store.cluster.deliveries.save(id, saved)
    } else expect(retest!.resolves).toBeUndefined()
  })
