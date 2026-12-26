import { expect, it } from 'vitest'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { decideDelivery, deliveryIdentity, deliveryHost } from './fixtures/task-delivery.ts'

// Controlled model turns, real worker filesystem, Node assertions, SQLite and host scheduling.
it('finds the empty-array defect missed by the existing test and retests the repaired revision', async () => {
  const threads = new Map<string, string>(), results: number[] = [], attempts = new Set<string>()
  const evidence = '输入 []，预期 0，实际 TypeError，复现 sum([])'
  const host = deliveryHost({ run: async (role, input, _, signal, config, session) => {
    const ctx = JSON.parse(input), root = session!.directory, file = join(root, 'sum.cjs')
    const thread_id = session!.resumed_thread ?? crypto.randomUUID()
    session!.event('session.started', { thread_id })
    const reply = (delivery: unknown) => ({ thread_id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '已执行', delivery } })
    attempts.add(ctx.worker_authorization.assignment_id)
    if (threads.has(role)) {
      expect(session!.resumed_thread).toBe(threads.get(role))
      expect(ctx.rework_feedback).toContain(evidence)
    }
    threads.set(role, thread_id)
    const run = (path: string) => spawnSync(process.execPath, [path], { cwd: root, windowsHide: true, encoding: 'utf8', signal })
    if (role === 'executor') {
      writeFileSync(file, 'module.exports = xs => xs.reduce((a,b)=>a+b' + (results.length ? ',0' : '') + ')')
      expect(run('existing.cjs').status).toBe(0)
      return reply({ files: [{ path: 'sum.cjs', name: 'sum.cjs' }], checks: [] })
    }
    const [candidate] = ctx.delivery_candidates
    const hash = () => createHash('sha256').update(readFileSync(file)).digest('hex')
    expect(hash()).toBe(candidate.sha256)
    const script = join(root, ctx.verify_scratch_dir, 'probe.cjs')
    writeFileSync(script, `
      const sum = require('../../sum.cjs'), assert = require('node:assert/strict')
      for (const [xs, expected] of [[[1,2],3], [[-1,1],0], [[],0]]) {
        console.log(JSON.stringify(xs))
        assert.equal(sum(xs), expected)
      }`)
    const probe = run(script)
    expect(probe.stdout.trim().split(/\r?\n/)).toEqual(['[1,2]', '[-1,1]', '[]'])
    if (probe.status) expect(probe.stderr).toContain('TypeError: Reduce of empty array')
    expect(hash()).toBe(candidate.sha256)
    results.push(probe.status!)
    const status = probe.status === 0 ? 'passed' : 'failed'
    return reply({ files: [], checks: [{ artifact_id: candidate.id, sha256: hash(), method: 'Node 3 cases',
      status, evidence: probe.status === 0 ? '3/3 passed' : evidence }],
      scenarios: [{ item_id: 'sum-boundary', artifact_ids: [candidate.id], method: 'Node assert.strictEqual', status,
        environment: 'real', cases: 3, input: probe.stdout.trim(), expected: '3, 0, 0', actual: probe.status ? evidence : '3, 0, 0',
        reproduce: '加载 sum.cjs 后运行 sum([])', untested: '非整数输入' }] })
  } })
  try {
    writeFileSync(join(host.directory, 'existing.cjs'), "require('node:assert/strict').equal(require('./sum.cjs')([2,3]),5)")
    const start = host.prepare([
      { id: 'sum', title: '求和', role: 'executor', acceptance: 'sum.cjs 数组求和', depends_on: [], output_files: ['sum.cjs'], write_paths: ['sum.cjs'] },
      { id: 'verify', title: '验证求和', role: 'verifier', acceptance: '返回所有整数之和，空数组返回零', depends_on: ['sum'],
        acceptance_items: [{ id: 'sum-boundary', outcome: '数组、负数和空数组均正确', required_environment: 'real' }] },
    ])
    host.effects.start()
    await host.effects.idle()
    expect(results).toEqual([1])
    host.engine.reworkSteps(start.task.id, ['sum', 'verify'].map(step_id => ({ step_id, instruction: evidence })), deliveryIdentity())
    await host.effects.idle()
    const end = decideDelivery(host, start.task.id)
    expect(results, end.task.blocker).toEqual([1, 0])
    expect(attempts.size).toBe(4)
    expect(end.plan!.hash).toBe(start.plan!.hash)
    expect(end.delivery!.checks.map(c => c.status)).toEqual(['failed', 'passed'])
    expect(end.delivery!.scenarios!.map(c => c.status)).toEqual(['failed', 'passed'])
    const fixed = end.delivery!.artifacts.at(-1)!, reviewed = end.delivery!.checks.at(-1)!
    expect(fixed.revision).toBe(2)
    expect(fixed.agent_id).not.toBe(reviewed.agent_id)
    expect(reviewed).toMatchObject({ artifact_id: fixed.id, sha256: fixed.sha256 })
    expect(end.delivery!.manifest).toMatchObject({ scope: 'declared', check_ids: [reviewed.id], artifact_ids: [fixed.id],
      scenario_ids: [end.delivery!.scenarios!.at(-1)!.id] })
    expect(end.delivery!.manifest!.verification).toBe('reported')
    expect(end.task.stage).toBe('completed')
    expect(existsSync(join(host.directory, '.agents-verify'))).toBe(false)
  } finally { await host.close() }
}, 20000)
