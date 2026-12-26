/** Independent version checks against a real dispatcher, SQLite, and isolated Node probes. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { DeliveryArtifact, DeliveryCheck } from '../src/cluster/delivery-model.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const files = ['A.cjs', 'B.cjs']
const body = 'module.exports = n => n + 1\n'
const comment = '// increment\n'
const revision = 'module.exports = n => Math.max(n, 0) + 1\n'
const check = (file: DeliveryArtifact, method: string, evidence: string) =>
  ({ artifact_id: file.id, sha256: file.sha256, status: 'passed', method, evidence })

it.each(['comment', 'behavior', 'other-file', 'stale-id', 'invented-id'] as const)(
  'A3 retains A by check id and validates independent review of B (%s)', async mode => {
    const behavior = mode === 'behavior'
    const probes: string[] = []
    let writes = 0, reviews = 0
    const host = deliveryHost({ run: async (_, raw, _schema, signal, _config, session) => {
      const ctx = JSON.parse(raw), root = session!.directory, id = session!.resumed_thread ?? ctx.work_item.id
      const thread_id = id
      session!.event('session.started', { thread_id })
      const reply = (delivery?: unknown, state = 'ready', summary = '已核对') =>
        ({ thread_id, turn_id: crypto.randomUUID(), output: { state, summary, delivery } })
      if (id === 'build') {
        const first = !writes++
        if (first) writeFileSync(join(root, 'A.cjs'), body)
        writeFileSync(join(root, 'B.cjs'), first ? body : behavior ? revision : comment + body)
        return reply({ files: (first ? files : ['B.cjs']).map(path => ({ path, name: path })), checks: [] })
      }
      if (id === 'consumer') {
        const b = readFileSync(join(root, 'B.cjs'), 'utf8')
        return b === body ? reply(undefined, 'blocked', behavior ? '上游 build 缺少负数边界处理' : '上游 build 缺少导出说明')
          : reply(undefined, 'ready', '已核实 B 改动')
      }
      const candidates: DeliveryArtifact[] = ctx.delivery_candidates
      if (id === 'report') {
        expect(ctx.delivery_candidates[0]?.report_text).toBe('已核实 B 改动')
        return reply({ files: [], checks: [check(candidates[0]!, '核对报告', '改动与记录一致')] })
      }
      const [a, b] = files.map(path => candidates.find(f => f.path === path)!)
      for (const file of candidates) {
        expect(file.sha256).toBe(createHash('sha256').update(readFileSync(join(root, file.path!))).digest('hex'))
        expect(ctx.file_handoff).toContainEqual(expect.objectContaining({ artifact_id: file.id, sha256: file.sha256,
          revision: file.revision, source_ticket_id: file.ticket_id }))
      }
      function probe(file: DeliveryArtifact, input: number, expected: number) {
        const script = join(root, ctx.verify_scratch_dir, 'probe.cjs')
        writeFileSync(script, `console.log(require('../../${file.path}')(${input}))`)
        signal.throwIfAborted()
        const actual = execFileSync(process.execPath, [script], { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 5000 })
        expect(Number(actual)).toBe(expected)
        probes.push(file.path + '@' + file.revision)
        return check(file, '独立 Node 调用', `输入 ${input}，预期 ${expected}，实际 ${actual.trim()}`)
      }
      const fact = (item_id: string, file: DeliveryArtifact, input: number, result: number) => ({
        item_id, artifact_ids: [file.id], status: 'passed', environment: 'real', cases: 1,
        method: '调用模块', input: String(input), expected: String(result), actual: String(result),
        reproduce: `${file.path}(${input})`, untested: '未测浏览器',
      })
      if (!reviews++) return reply({ files: [], checks: [probe(a!, 1, 2), probe(b!, 1, 2)],
        scenarios: [fact('increment-A', a!, 1, 2), fact('increment-B', b!, 1, 2)] })
      const history: (DeliveryCheck & { path: string; revision: number })[] = ctx.verification_evidence.checks
      const oldA = history.find(c => c.path === 'A.cjs')!, oldB = history.find(c => c.path === 'B.cjs')!
      expect(oldA.artifact_id).toBe(a!.id)
      expect(oldB.revision).toBe(1)
      expect(b!.revision).toBe(2)
      expect(oldB.artifact_id).not.toBe(b!.id)
      const retained_check_ids = [oldA.id]
      if (behavior) return reply({ files: [], retained_check_ids, checks: [probe(b!, -2, 1)], scenarios: [fact('increment-B', b!, -2, 1)] })
      expect(readFileSync(join(root, 'B.cjs'), 'utf8')).toBe(comment + body)
      expect(createHash('sha256').update(body).digest('hex')).toBe(oldB.sha256)
      if (mode === 'stale-id') return reply({ files: [], retained_check_ids: [oldA.id, oldB.id], checks: [] })
      const check_id = mode === 'other-file' ? oldA.id : mode === 'invented-id' ? crypto.randomUUID() : oldB.id
      return reply({ files: [], retained_check_ids, scenarios: [{ ...fact('increment-B', b!, 1, 2),
        method: '独立比对字节，核实原用例仍适用', reproduce: `移除注释并核对 ${oldB.id} 的实测依据` }],
        checks: [{ ...check(b!, '独立逐字比较', '仅首行注释，执行内容一致'),
        review_of: { check_id, difference: '仅增加 increment 行注释', rationale: '去除首行注释后字节摘要与原检查相同' } }] })
    } })
    try {
      const start = host.prepare([
        { id: 'build', title: '制作', role: 'executor', acceptance: '导出两个函数并记录用途', depends_on: [], output_files: files, write_paths: files },
        { id: 'check', title: '验收', role: 'verifier', acceptance: '核对计算结果', depends_on: ['build'],
          acceptance_items: [{ id: 'increment-A', outcome: 'A 加一' }, { id: 'increment-B', outcome: 'B 按约定处理输入' }],
          input_files: files.map(path => ({ path, from_step: 'build' })), write_paths: [] },
        { id: 'consumer', title: '审阅', role: 'analyst', acceptance: '核对接口约定', depends_on: ['build'],
          input_files: [{ path: 'B.cjs', from_step: 'build' }], write_paths: [] },
        { id: 'report', title: '核对报告', role: 'verifier', acceptance: '报告与改动一致', depends_on: ['consumer'], input_files: [], write_paths: [] },
      ])
      host.effects.start()
      await host.effects.idle()
      const detail = () => host.engine.taskGroup(start.task.id, 'local-owner')
      const before = detail()
      expect(before.delivery?.checks, before.task.blocker).toHaveLength(2)
      const [a, b] = before.delivery!.checks
      host.engine.reworkSteps(start.task.id, [{ step_id: 'build', instruction: behavior ? '修正负数输入' : '补充说明' },
        { step_id: 'check', instruction: '独立复验 B 并核对 A 的历史版本' }, { step_id: 'consumer', instruction: '重新核实 B 改动' }],
        deliveryIdentity(), before.work_items[2]!.id)
      await host.effects.idle()
      const expectedValid = mode === 'comment' || mode === 'behavior'
      const end = expectedValid ? decideDelivery(host, start.task.id) : detail(), results = end.delivery!, manifest = results.manifest
      const diagnostic = JSON.stringify({ blocker: end.task.blocker, work: end.work_items.map(w => w.report) })
      expect(reviews, diagnostic).toBe(2)
      expect(results.checks.slice(0, 2)).toEqual(before.delivery!.checks)
      const current = results.artifacts.find(file => file.path === 'B.cjs' && file.revision === 2)!
      const updated = results.checks.find(c => c.artifact_id === current.id)
      if (!['comment', 'behavior'].includes(mode)) {
        expect(manifest, diagnostic).toBeUndefined()
        expect(updated).toBeUndefined()
        expect(end.work_items[1]!.report, diagnostic).toContain('版本不匹配')
        return
      }
      expect(end.task.stage, diagnostic).toBe('completed')
      expect(probes).toEqual(behavior ? ['A.cjs@1', 'B.cjs@1', 'B.cjs@2'] : ['A.cjs@1', 'B.cjs@1'])
      expect(results.artifacts.filter(f => f.path === 'A.cjs')).toHaveLength(1)
      expect(updated?.sha256).toBe(current.sha256)
      expect(updated?.assignment_id).not.toBe(b!.assignment_id)
      expect(updated?.review_of?.check_id).toBe(behavior ? undefined : b!.id)
      expect(manifest!.check_ids).toEqual(expect.arrayContaining([a!.id, updated!.id]))
      expect(manifest!.check_ids).not.toContain(b!.id)
      expect(manifest!.scenario_ids).toEqual(expect.arrayContaining([before.delivery!.scenarios![0]!.id, results.scenarios![2]!.id]))
      expect(manifest!.scenario_ids).not.toContain(before.delivery!.scenarios![1]!.id)
      expect(manifest!.artifact_ids).not.toContain(b!.artifact_id)
      const receipt = results.receipts!.find(r => r.assignment_id === updated!.assignment_id)!
      expect(receipt.retained_check_ids).toEqual([a!.id])
      expect(receipt.inputs).toContainEqual(expect.objectContaining({ artifact_id: current.id, assignment_id: current.assignment_id,
        plan_hash: start.plan!.hash, revision: 2, sha256: current.sha256 }))
    } finally { await host.close() }
  }, 20000)
