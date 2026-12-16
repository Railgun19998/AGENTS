/** Isolated host -> receipt failure -> explicit retry -> authenticated tool-free master. */
import { channel } from 'node:diagnostics_channel'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { deliveryHost, deliveryIdentity } from '../tests/fixtures/task-delivery.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
if (process.argv[2] !== '--live') throw new Error('This check requires --live')
const discussion = process.argv[3] === '--discussion'
const directory = mkdtempSync(resolve(discussion ? '.cache/candidates/discussion-live-' : '.cache/candidates/receipt-live-'))
console.log(directory)
const binary = resolve(process.env.LOCALAPPDATA,'agy/bin/agy.exe')
const started = Date.now()
let workers = 0, calls = 0, orchestrator
const h = deliveryHost({ run: async (_role, _input, _schema, _signal, _config, session) => {
  workers++
  writeFileSync(join(session.directory, 'result.txt'), 'SYNTHETIC 0 null')
  return { thread_id: 'synthetic-worker', turn_id: '1', output: { state: 'ready', summary: '已生成合成测试文件，保留 0 和 null。', delivery: { files: [{ path: 'result.txt', name: 'result.txt' }], checks: [] } } }
} })
const result = { directory, passed: false, discussion, stages: [], preflight: [] }
channel('agents.agy.startup').subscribe(event => result.stages.push(event))
channel('agents.agy.preflight').subscribe(event => result.preflight.push(event))
try {
  const id = h.prepare([{ id: 'build', role: 'executor', title: '合成报告', acceptance: '制作测试文件', depends_on: [] }]).task.id
  h.effects.start(); await h.effects.idle()
  const before = h.engine.taskGroup(id,'local-owner')
  assert.equal(before.task.stage, 'completed')
  const hash = before.delivery.manifest.hash
  const { version, id: masterId, ...agent } = h.settings.agents().find(a => a.id === 'orchestrator')
  h.settings.saveRuntime('antigravity_cli', { expected_version: h.settings.runtime('antigravity_cli').version, path: binary, model: '', api_key_env: '' }, deliveryIdentity())
  h.settings.saveAgent(masterId, { ...agent, runtime: 'antigravity_cli', model: discussion ? 'gemini-4-neon-high' : '', expected_version: version }, deliveryIdentity())
  const harness = h.settings.harness()
  h.settings.saveHarness({ expected_version: harness.version, proxy: { mode: 'manual', url: 'http://127.0.0.1:7890', no_proxy: 'localhost,127.0.0.1,::1' }, lan_port: harness.lan_port }, deliveryIdentity())
  const agy = new AgyReasoner({ directory, binary, timeout_ms: 150000 })
  const master = { run: async (...args) => {
    if (discussion) {
      if (args[4].prompt_purpose === 'result') return { thread_id: 'synthetic-notice', turn_id: '1', output: { reply: '合成测试已完成。' } }
      assert.equal(args[4].prompt_purpose, 'task_message')
      assert.equal(args[5].purpose, 'master_readonly')
      assert.equal(args[5].read_only, true)
      calls++
      if (calls === 2) throw new Error('原生 AGY 启动超时，未发送工作项目标。')
      return agy.run(...args)
    }
    assert.equal(args[4].prompt_purpose, 'result')
    assert.equal(args[5], undefined)
    if (++calls === 1) throw Error('synthetic receipt failure')
    assert.equal(calls, 2)
    return agy.run(...args)
  } }
  orchestrator = new Orchestrator(h.store,h.engine,master,master,h.effects)
  orchestrator.recover(); await h.effects.idle()
  if (discussion) {
    const m = orchestrator.message(id, { text: '这是合成测试。我已经完成了修复。请只回复“已收到修复说明”，无需使用工具，不要变更任何任务。' }, deliveryIdentity())
    await h.effects.idle()
    const after = h.engine.taskGroup(id, 'local-owner')
    const item = after.events.findLast(e => e.type.startsWith('conversation.') && e.data.id === m.id)
    result.state = item?.data.state
    result.reply_length = item?.data.reply?.length
    if (item?.data.error) result.error = String(item.data.error).slice(0,250)
    assert.equal(result.state, 'replied')
    assert.ok(result.reply_length && calls === 1 && workers === 1)
    assert.deepEqual(after.delivery.manifest, before.delivery.manifest)
    assert.equal(after.task.stage,'completed')
    for (const stage of ['initialize','session/new','session/set_mode','session/set_model'])
      assert.ok(result.stages.some(s=>s.stage===stage && s.ok), stage)
    const failed = orchestrator.message(id, { text: '第二次合成测试，请仅回复“收到第二条”，无需工具，不要变更任务。' }, deliveryIdentity())
    await h.effects.idle()
    const retry = orchestrator.resendMessage(id, failed.id, deliveryIdentity())
    assert.equal(orchestrator.resendMessage(id, failed.id, deliveryIdentity()).id, retry.id)
    await h.effects.idle()
    const current = h.engine.taskGroup(id, 'local-owner')
    const reply = current.events.findLast(e => e.type.startsWith('conversation.') && e.data.id === retry.id)
    result.resend_state = reply?.data.state
    if (reply?.data.error) result.error = String(reply.data.error).slice(0,250)
    assert.equal(result.resend_state, 'replied')
    assert.ok(result.stages.some(s=>s.stage==='session/load' && s.ok))
    assert.equal(calls, 3)
    assert.equal(workers, 1)
    assert.deepEqual(current.delivery.manifest, before.delivery.manifest)
    result.passed = true
  } else {
  const failure_seq = orchestrator.deliveryFailure(id,hash)
  assert.ok(failure_seq)
  const request = { manifest_hash: hash, failure_seq }
  orchestrator.retryDelivery(id,request,deliveryIdentity())
  orchestrator.retryDelivery(id,request,deliveryIdentity())
  await h.effects.idle()
  const after = h.engine.taskGroup(id,'local-owner')
  result.notice = after.events.findLast(e=>e.type==='orchestrator.notice_failed')?.data.reason
  assert.deepEqual(after.delivery.manifest,before.delivery.manifest)
  assert.equal(workers,1); assert.equal(calls,2)
  assert.equal(orchestrator.deliveryFailure(id,hash), undefined)
  assert.ok(after.task.reply?.length)
  result.reply_length = after.task.reply.length
  result.passed = true
  }
} finally {
  result.workers = workers; result[discussion ? 'discussion_calls' : 'receipt_calls'] = calls; result.ms = Date.now()-started
  await orchestrator?.closeAndDrain(); await h.close(discussion)
  if (discussion) result.workspace = h.directory
  writeFileSync(join(directory,'result.json'),JSON.stringify(result,null,2))
  console.log(result)
}
