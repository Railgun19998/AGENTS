import { afterEach, expect, it, vi } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ClusterError } from '../src/cluster/model.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { noticeCategory } from '../src/cluster/delivery-notice.ts'
import { readExecutionRecords } from '../src/cluster/execution-records.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { NativeProviderFailure } from '../src/executor/adapters/native-session.ts'

const close: (() => Promise<void>)[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const stop of close.splice(0)) await stop() })
const answer = (output: object) => ({ output, thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID() })
const falseSuccess = '任务已成功交付，全部通过。'
async function run(mode: 'missing' | 'file' | 'stale' | 'message' | 'save' | 'network' | 'revoke' | 'review') {
  const contexts: any[] = []
  const h = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    if (role !== 'verifier') {
      writeFileSync(join(session!.directory, 'a.txt'), 'A')
      return answer({ state: 'ready', summary: '完成文件', delivery: { files: [{ path: 'a.txt', name: 'A' }], checks: [] } })
    }
    if (mode === 'file') writeFileSync(join(session!.directory, 'unknown.txt'), 'external')
    if (mode === 'missing' || mode === 'review') session!.event('item/started', {
      item: { id: 'unfinished', type: 'commandExecution', command: 'PRIVATE', status: 'inProgress' } })
    const f = JSON.parse(input).delivery_candidates[0]
    return answer({ state: 'ready', summary: '原报告保留', delivery: { files: [],
      checks: [{ artifact_id: f.id, sha256: f.sha256, status: 'passed', method: 'test', evidence: 'tested' }],
      scenarios: [{ item_id: 'read', artifact_ids: [f.id], method: 'check', status: 'passed', environment: 'real',
        cases: 1, input: 'one', actual: 'A', expected: 'A', reproduce: 'read', untested: 'none' }] } })
  } })
  const master: Reasoner = { async run(_, input) {
    const ctx = JSON.parse(input)
    contexts.push(ctx)
    const message = ctx.purpose === 'task_message'
    if (mode === 'review') return answer({ response: { reply: falseSuccess, control: 'review_evidence', questions: [] } })
    if (mode === 'network') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    if (mode === 'message' && !message) return answer({ response: { control: null, reply: '等待用户确认', questions: [] } })
    if (mode === 'stale' || mode === 'message') writeFileSync(join(h.directory, 'a.txt'), 'B')
    if (mode === 'revoke') h.store.cluster.grants.revoke(h.store.cluster.groups.get(id)!.grant_id!, new Date().toISOString())
    if (mode === 'save') {
      const record = o.memory.record.bind(o.memory)
      vi.spyOn(o.memory, 'record').mockImplementation((key, row) => {
        if (row.kind === 'agent.reply' && row.content === falseSuccess) throw new Error('private storage error')
        return record(key, row)
      })
    }
    return answer({ response: { reply: falseSuccess, control: 'deliver', ...(message ? { forward: null } : { questions: [] }) } })
  } }
  const o = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  close.push(async () => { o.close(); await h.close() })
  const id = h.prepare([
    { id: 'produce', title: '制作', role: 'executor', acceptance: 'A', depends_on: [], write_paths: ['a.txt'], output_files: ['a.txt'] },
    { id: 'check', title: '验收', role: 'verifier', acceptance: '独立读取', depends_on: ['produce'], write_paths: [],
      input_files: [{ path: 'a.txt', from_step: 'produce' }], acceptance_items: [{ id: 'read', outcome: '可读取' }] },
  ]).task.id
  h.effects.start()
  await h.effects.idle()
  if (mode === 'message') {
    o.message(id, { text: '确认交付' }, deliveryIdentity())
    await h.effects.idle()
  }
  const read = () => h.engine.taskGroup(id, 'local-owner')
  return { ...h, id, read, o, contexts }
}

it.each(['missing','file'] as const)('blocks both decisions before the controller sees a %s gap', async mode => {
  const h = await run(mode)
  const detail = h.read(), ctx = h.contexts[0]
  expect(ctx.delivery.progress).toMatchObject({ completed: 2, required: 1, reported: 1, delivered: false })
  for (const action of ['deliver', 'deliver_with_issues'] as const) {
    expect(ctx.delivery_preflight[action]).toMatchObject({ available: false, reason: expect.stringContaining('复核') })
    expect(ctx.available_controls).not.toContain(action)
    expect(() => decideDelivery(h,h.id,action)).toThrow(/复核/)
  }
  expect(ctx.available_controls).toContain('review_evidence')
  expect(detail.task.reply).toContain('交付暂未完成')
  expect(detail.task.reply).not.toContain(falseSuccess)
  const identity = deliveryIdentity(), req = { expected_version: detail.task.version }
  const call = () => h.engine.reviewTaskEvidence(h.id,req,identity)
  expect(() => h.engine.reviewTaskEvidence(h.id,req,{ ...deliveryIdentity(), actor: 'foreign' })).toThrow()
  const reviewed = call()
  expect(call().task.version).toBe(reviewed.task.version)
  expect(reviewed.delivery?.receipts).toEqual(detail.delivery?.receipts)
  expect(reviewed.delivery?.manifest).toBeUndefined()
  if (mode === 'missing') {
    expect(reviewed.delivery?.evidence_reviews?.[0]?.outcome).toBe('blocked')
    expect(reviewed.delivery?.progress?.accepted).toBe(0)
    expect(h.engine.canVerify(h.id)).toBe(false)
    const data = readExecutionRecords(h.store,h.id,'local-owner',{action:'read_execution_records',kind:'verification',detail:true})
    expect(JSON.stringify(data)).toContain('tool_missing_end')
    expect(JSON.stringify(data)).not.toContain('PRIVATE')
  } else expect(reviewed.delivery?.unresolved_incident_ids).toHaveLength(1)
})

it.each(['stale','save','message'] as const)('retains one accurate explanation after %s refusal', async mode => {
  const h = await run(mode)
  const detail = h.read()
  expect(detail.task.stage).toBe('verifying')
  expect(detail.grant?.revoked_at).toBeUndefined()
  expect(detail.delivery?.manifest).toBeUndefined()
  const message = detail.events.findLast(e => e.type === 'conversation.replied')?.data
  const reply = mode === 'message' ? message?.reply : detail.task.reply
  expect(reply).toContain('交付暂未完成')
  expect(reply).toContain(mode === 'save' ? '回复保存失败' : '变化')
  expect(reply).not.toContain(falseSuccess)
  const last = h.contexts.at(-1)
  expect(last.available_controls).toContain('deliver')
  expect(last.available_controls).not.toContain('stop')
  if (mode === 'message') expect(message?.control_rejection).toMatchObject({ host_receipt: true, action: 'deliver' })
  expect(detail.events.some(e => e.type === 'orchestrator.notice_failed')).toBe(false)
  const replies = h.store.db.prepare("SELECT value FROM cluster_memory_entry WHERE group_id=? AND value ->> '$.content'=?").all(h.id,String(reply))
  expect(replies).toHaveLength(1)
  h.o.recover()
  await h.effects.idle()
  expect(h.contexts).toHaveLength(mode === 'message' ? 2 : 1)
})

it('reports only the host findings after controller-initiated review and leaves the task intact', async () => {
  const h = await run('review')
  const detail = h.read()
  expect(detail.task.stage).toBe('verifying')
  expect(detail.task.reply).toContain('宿主已采信 0/1')
  expect(detail.task.reply).not.toContain(falseSuccess)
  expect(detail.delivery?.evidence_reviews?.[0]?.outcome).toBe('blocked')
  expect(detail.delivery?.manifest).toBeUndefined()
  expect(h.contexts).toHaveLength(1)
})

it('reports a revoked grant without applying the stale decision to the group', async () => {
  const h = await run('revoke')
  const detail = h.read()
  expect(detail.delivery?.manifest).toBeUndefined()
  expect(detail.events.findLast(e => e.type === 'orchestrator.message')?.data)
    .toMatchObject({ category: '执行授权不足', rejected_action: 'deliver', action: null })
  const entries = h.store.db.prepare("SELECT value ->> '$.content' body FROM cluster_memory_entry WHERE group_id=? AND value ->> '$.kind'='agent.reply'").all(h.id)
  expect(entries.at(-1)?.body).toContain('执行授权已撤销')
  expect(entries.at(-1)?.body).not.toContain(falseSuccess)
})

it('classifies interrupted connections independently of provider, permission and save errors',async () => {
  const h = await run('network')
  const notice = h.read().events.find(e => e.type === 'orchestrator.notice_failed')?.data
  expect(notice?.category).toBe('网络连接中断')
  expect(notice?.reason).not.toContain('总控运行时调用失败')
  expect(noticeCategory(new Error('model'), 'runtime')).toBe('总控模型调用失败')
  expect(noticeCategory(new NativeProviderFailure('工具权限未获批准', 'permission'), 'runtime')).toBe('访问权限受限')
  expect(noticeCategory(new ClusterError(409,'execution_not_authorized','拒绝'), 'runtime')).toBe('执行授权不足')
  expect(noticeCategory(new Error('write'), 'save')).toBe('总控回复保存失败')
})
