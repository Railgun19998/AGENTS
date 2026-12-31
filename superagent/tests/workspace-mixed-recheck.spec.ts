import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { integrationHead } from '../src/cluster/workspace-integration.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'

it.each(['complete', 'no-reason', 'omitted', 'still-failed'] as const)(
  'F06 mixed file, directory and deletion failures require individual explanations (%s)', async mode => {
    const roots: string[] = []
    const h = deliveryHost({ run: async (role, raw, _schema, _signal, _config, session) => {
      const thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID(), root = session!.directory
      session!.event('session.started', { thread_id })
      session!.event('session.turn', { thread_id, turn_id })
      session!.submission?.('accepted')
      const reply = (delivery: unknown) => ({ thread_id, turn_id, output: { state: 'ready', summary: '实测混合成果', delivery } })
      if (role === 'executor') {
        // Git records a new directory through its tracked contents.
        mkdirSync(join(root, 'batch'))
        writeFileSync(join(root, 'batch/result.txt'), '0 kg')
        unlinkSync(join(root, 'old.txt'))
        return reply({ files: [{ path: 'batch/result.txt', name: 'result.txt' }], checks: [] })
      }
      roots.push(root)
      const retest = roots.length === 2
      const { workspace_review: review, delivery_candidates: [file] } = JSON.parse(raw)
      const tool = { name: 'read_file', call_id: crypto.randomUUID(), thread_id, turn_id }
      session!.event('native.tool', { ...tool, status: 'started' })
      const actual = readFileSync(join(root, 'batch/result.txt'), 'utf8')
      session!.event('native.tool', { ...tool, status: 'completed' })
      expect(actual).toBe('0 kg')
      expect(readdirSync(join(root, 'batch'))).toEqual(['result.txt'])
      expect(existsSync(join(root, 'old.txt'))).toBe(false)
      if (retest) expect(review.prior_failures.map((row: { path: string }) => row.path).sort()).toEqual(['batch', 'old.txt'])
      const status = retest ? 'passed' : 'failed'
      const explanation = retest ? { resolution: '读数器原单位为 g，按 kg 复核同一文件。' } : {}
      return reply({
        files: [], checks: [{ artifact_id: file.id, sha256: file.sha256, status, method: 'read', evidence: actual, ...explanation }],
        scenarios: [{ item_id: 'unit', artifact_ids: [file.id], method: 'read', status, environment: 'real',
          cases: 1, input: file.path, expected: '0 kg', actual, reproduce: '读取数值并核对单位', untested: '远端', ...explanation }],
        workspace_checks: [
          { digest: review.digest, path: 'batch', state: 'directory', status, method: 'readdirSync', evidence: '["result.txt"]',
            ...(retest && { resolution: '按新目录名复核，目录中仅含结果文件。' }) },
          ...(!retest || mode !== 'omitted' ? [{ digest: review.digest, path: 'old.txt', state: 'absent',
            status: mode === 'still-failed' ? 'failed' : status, method: 'existsSync', evidence: 'false',
            ...(retest && mode === 'complete' && { resolution: '原工具错误核对了项目根，独立复验同一版本确认旧文件已删除。' }) }] : []),
        ],
      })
    } }, undefined, true)
    try {
      writeFileSync(join(h.directory, 'old.txt'), 'original')
      initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', ['old.txt'])
      const { task } = h.prepare([
        { id: 'write', role: 'executor', title: '更新', acceptance: '在新目录中生成结果并删除旧文件', depends_on: [],
          output_files: ['batch/result.txt'], write_paths: ['batch', 'old.txt'] },
        { id: 'verify', role: 'verifier', title: '验收', acceptance: '逐项独立实测', depends_on: ['write'],
          acceptance_items: [{ id: 'unit', outcome: '核对单位', required_environment: 'real' }] },
      ])
      const head = () => integrationHead(h.store, task.id)!
      const read = () => h.engine.taskGroup(task.id, task.owner)
      h.effects.start()
      await h.effects.idle()
      const initial = head()
      expect(initial.state, read().task.blocker).toBe('failed')
      expect(initial.proofs[0]!.failures).toHaveLength(4)
      expect(read().delivery!.stages![0]!.affected).toEqual(expect.arrayContaining(['batch', 'old.txt']))
      await h.reopen()
      const request = { expected_version: read().task.version, step_id: 'verify' }
      const key = deliveryIdentity()
      h.engine.dispatchVerification(task.id, request, key)
      h.engine.dispatchVerification(task.id, request, key)
      h.effects.start()
      await h.effects.idle()
      const after = head(), stage = read().delivery!.stages![0]!
      expect(roots, read().task.blocker).toHaveLength(2)
      expect(roots[1]).toBe(roots[0])
      expect(new Set([...roots, initial.directory, h.directory]).size).toBe(3)
      expect(after.digest).toBe(initial.digest)
      expect(after.proofs).toHaveLength(2)
      expect(after.proofs[0]).toEqual(initial.proofs[0])
      expect(read().delivery!.manifest).toBeUndefined()
      if (mode === 'complete') {
        expect(after.proofs[1]!.resolves).toEqual(initial.proofs[0]!.failures)
        expect(stage.conclusion).toBe('passed')
        expect(after.state).toBe('published')
        expect(readFileSync(join(h.directory, 'batch/result.txt'), 'utf8')).toBe('0 kg')
        expect(readdirSync(join(h.directory, 'batch'))).toEqual(['result.txt'])
        expect(existsSync(join(h.directory, 'old.txt'))).toBe(false)
        expect(decideDelivery(h, task.id).task.stage).toBe('completed')
      } else {
        expect(stage.conclusion).toBe('failed')
        expect(stage.affected).toContain('old.txt')
        expect(after.state).toBe('failed')
        expect(readFileSync(join(h.directory, 'old.txt'), 'utf8')).toBe('original')
        expect(existsSync(join(h.directory, 'batch'))).toBe(false)
        expect(existsSync(join(h.directory, 'batch/result.txt'))).toBe(false)
        expect(() => decideDelivery(h, task.id)).toThrow()
      }
    } finally { await h.close() }
  }, 240_000)
