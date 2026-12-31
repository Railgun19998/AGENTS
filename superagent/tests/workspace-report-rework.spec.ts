import { readFileSync, writeFileSync } from 'node:fs'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { integrationHead } from '../src/cluster/workspace-integration.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

it.each(['complete', 'reopen', 'missing-explanation', 'old-version', 'missing-scenario', 'simulation', 'still-failing'] as const)(
  'R2-B rechecks only the corrected report against the same isolated file (%s)', async mode => {
    let reports = 0, exports = 0, reviews = 0
    const ids: string[] = []
    const h = deliveryHost({ run: async (role, raw, _schema, _signal, _config, session) => {
      const thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID()
      session!.event('session.started', { thread_id })
      session!.event('session.turn', { thread_id, turn_id })
      session!.submission?.('accepted')
      const reply = (summary: string, delivery?: unknown) => ({ thread_id, turn_id, output: { state: 'ready', summary, delivery } })
      const path = join(session!.directory, 'id.txt')
      if (role === 'researcher') return reply(++reports === 1 ? '库存 1' : '库存 0')
      if (role === 'executor') {
        exports++
        writeFileSync(path, 'AB')
        return reply('导出编号', { files: [{ path: 'id.txt', name: '编号' }], checks: [] })
      }
      const tool = { name: 'read_file', call_id: crypto.randomUUID(), thread_id, turn_id }
      session!.event('native.tool', { ...tool, status: 'started' })
      const actual = readFileSync(path, 'utf8')
      session!.event('native.tool', { ...tool, status: 'completed' })
      expect(actual).toBe('AB')
      const files: { id: string; path?: string; sha256: string; report_text?: string }[] = JSON.parse(raw).delivery_candidates
      const report = files.find(f => !f.path)!
      ids.push(report.id)
      const corrected = ++reviews === 2
      expect(report.report_text).toBe(corrected ? '库存 0' : '库存 1')
      const checks = files.map(f => ({
        artifact_id: corrected && !f.path && mode === 'old-version' ? ids[0] : f.id,
        sha256: f.sha256, status: f.path || corrected ? 'passed' : 'failed',
        method: '逐项核对', evidence: f.path ? actual : report.report_text,
        ...(!f.path && corrected && mode !== 'missing-explanation' && { resolution: '库存已由 1 更正为 0' }),
      }))
      const scenarios = corrected && mode === 'missing-scenario' ? [] : [{
        item_id: 'pair', artifact_ids: files.map(f => f.id), method: '核对编号和库存', input: actual,
        status: corrected && mode !== 'still-failing' ? 'passed' : 'failed',
        environment: corrected && mode === 'simulation' ? 'simulation' : 'real',
        expected: '库存 0', actual: report.report_text, cases: 1, reproduce: '读取编号并核对报告', untested: '其他批次',
        ...(corrected && { resolution: '新报告库存为零，编号仍与原实测一致' }),
      }]
      return reply('联合实测', { files: [], checks, scenarios })
    } }, undefined, true)
    try {
      const original = join(h.directory, 'id.txt')
      writeFileSync(original, 'before')
      initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', ['id.txt'])
      const { task } = h.prepare([
        { id: 'report', role: 'researcher', title: '汇报库存', acceptance: '库存为零', write_paths: [], depends_on: [] },
        { id: 'file', role: 'executor', title: '导出编号', acceptance: '编号为 AB', output_files: ['id.txt'],
          write_paths: ['id.txt'], depends_on: [] },
        { id: 'audit', role: 'verifier', title: '独立验收', acceptance: '编号和库存一致', depends_on: ['report', 'file'],
          input_files: [{ from_step: 'file', path: 'id.txt' }],
          acceptance_items: [{ id: 'pair', outcome: '编号 AB 对应库存 0', required_environment: 'real' }] },
      ])
      const head = () => integrationHead(h.store, task.id)!
      const read = () => h.engine.taskGroup(task.id, task.owner)
      h.effects.start()
      await h.effects.idle()
      const first = head()
      expect(first.state, read().task.blocker).toBe('failed')
      expect(first.proofs[0]!.failures).toHaveLength(2)
      expect(readFileSync(original, 'utf8')).toBe('before')
      if (mode === 'reopen') {
        await h.reopen()
        h.effects.start()
      }
      h.engine.reworkSteps(task.id, ['report', 'audit'].map(step_id => ({
        step_id, session: 'new' as const, instruction: '更正库存并重新验收',
      })), deliveryIdentity())
      await h.effects.idle()
      const next = head()
      expect([exports, reports, reviews], read().task.blocker).toEqual([1, 2, 2])
      expect(ids[1]).not.toBe(ids[0])
      expect(next.id).toBe(first.id)
      expect(next.digest).toBe(first.digest)
      expect(next.proofs[0]).toEqual(first.proofs[0])
      expect(read().delivery?.manifest).toBeUndefined()
      if (mode === 'complete' || mode === 'reopen') {
        expect(next.proofs[1]!.resolves).toEqual(first.proofs[0]!.failures)
        expect(next.state).toBe('published')
        expect(readFileSync(original, 'utf8')).toBe('AB')
        const done = decideDelivery(h, task.id)
        expect(done.task.stage).toBe('completed')
        expect(done.delivery!.manifest!.artifact_ids).toContain(ids[1])
        expect(done.delivery!.manifest!.artifact_ids).not.toContain(ids[0])
      } else {
        expect(next.state).toBe('failed')
        expect(readFileSync(original, 'utf8')).toBe('before')
        expect(() => decideDelivery(h, task.id)).toThrow()
      }
    } finally { await h.close() }
  }, 240_000)
