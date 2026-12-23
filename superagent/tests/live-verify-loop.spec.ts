import { it, expect } from 'vitest'
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { deliveryHost } from './fixtures/task-delivery.ts'

const path = process.env.LIVE_VERIFY_CODEX, model = process.env.LIVE_VERIFY_MODEL
it.skipIf(!path || !model)('live Codex independently detects and retests a defect', async () => {
  const real = new CodexReasoner({ timeout_ms: 360000 })
  const threads = new Map<string, string>(), probes: boolean[] = []
  const host = deliveryHost({ async run(role, input, schema, signal, config, session, observe) {
    console.info('starting', role, 'resume', !!session?.resumed_thread)
    if (threads.has(role)) expect(session?.resumed_thread).toBe(threads.get(role))
    const ctx = JSON.parse(input), file = join(session!.directory, 'sum.cjs')
    const before = role === 'verifier' && readFileSync(file, 'utf8')
    const reply = await real.run(role, input, schema, signal, config, session, observe).catch(error => {
      console.error('live worker', role, error.message)
      throw error
    })
    threads.set(role, reply.thread_id)
    if (role === 'verifier') {
      expect(readFileSync(file, 'utf8')).toBe(before)
      probes.push(readdirSync(join(session!.directory, ctx.verify_scratch_dir), { recursive: true }).length > 0)
    }
    return reply
  } }, { path: path!, model: model! })
  try {
    const root = host.directory
    writeFileSync(join(root, 'baseline.cjs'), 'module.exports = xs => xs.reduce((a,b)=>a+b)')
    writeFileSync(join(root, 'existing.cjs'), "require('node:assert/strict').equal(require('./sum.cjs')([2,3]),5)")
    const start = host.prepare([
      { id: 'sum', title: '导入现有版本', role: 'executor', acceptance: '首轮原样复制 baseline.cjs 为 sum.cjs 并运行 node existing.cjs。收到返工意见后按缺陷修复 sum.cjs，保持接口兼容。只操作本项目，禁止联网。', depends_on: [], output_files: ['sum.cjs'], write_paths: ['sum.cjs'] },
      { id: 'verify', title: '独立验收', role: 'verifier', acceptance: 'sum.cjs 导出函数计算一批积分的总和，空数组和为零。输入为 0 到 10000 个绝对值不超过 1000000 的整数，返回 Number。实测并记录执行用例数及结果。只操作本项目，禁止联网。', depends_on: ['sum'] },
    ])
    host.effects.start()
    await host.effects.idle()
    const end = host.engine.taskGroup(start.task.id, 'local-owner')
    console.info('verification', end.delivery?.checks.map(c => [c.status, c.evidence]))
    expect(end.task.stage, end.task.blocker).toBe('completed')
    // Real reviewers can uncover additional defects during a retest.
    const checks = end.delivery!.checks
    expect(checks.length).toBeGreaterThanOrEqual(2)
    expect(checks.length).toBeLessThanOrEqual(4)
    expect(end.work_items.map(item => item.attempts)).toEqual([checks.length, checks.length])
    expect(end.delivery!.manifest!.verification).toBe('passed')
    const events = host.store.cluster.events.list(0, start.task.id, 10000)
    expect(events.filter(e => ['verification.scope_violation', 'verification.version_conflict', 'verification.scratch_retained'].includes(e.type))).toEqual([])
    expect(end.plan!.hash).toBe(start.plan!.hash)
    expect(checks.slice(0, -1).every(c => c.status === 'failed')).toBe(true)
    expect(checks.at(-1)?.status).toBe('passed')
    expect(checks[0]!.evidence).toMatch(/空数组|空输入|\[\s*\]|empty/i)
    expect(probes).toEqual(checks.map(() => true))
    expect(existsSync(join(root, '.agents-verify'))).toBe(false)
    expect(spawnSync(process.execPath, ['-e', "require('node:assert/strict').equal(require('./sum.cjs')([]),0)"], { cwd: root, windowsHide: true }).status).toBe(0)
  } finally { await host.close() }
}, 3000000)
