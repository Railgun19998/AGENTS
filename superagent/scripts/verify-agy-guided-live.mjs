/** Real, isolated tool-free AGY acceptance; never resumes a user task or sends QQ messages. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { visibleReasoner } from '../src/executor/adapters/visible-output.ts'

const directory = resolve('.cache/agy-guided-fix/live-' + Date.now()); mkdirSync(directory, { recursive: true })
const get = async path => {
  const response = await fetch('http://127.0.0.1:4178/orchestrator/api/' + path, { headers: { 'x-orchestrator-request': '1' } })
  assert.equal(response.status, 200); return response.json()
}
const runtime = (await get('runtime-profiles')).find(row => row.id === 'antigravity_cli').configuration
const selected = (await get('agent-profiles')).find(row => row.id === 'orchestrator')
const harness = await get('harness-settings'), marker = randomUUID(), guidedInput = randomUUID()
const evidence = { directory, at: new Date().toISOString(), model: selected.model || runtime.model, marker, submissions: [], messages: [], threads: [], synthetic: true, real_qq: false }
const textSession = { key: randomUUID(), started(id) { textSession.id = id; evidence.threads.push(id) } }
class ObservedReasoner extends AgyReasoner {
  async runRaw(...args) {
    evidence.submissions.push({ purpose: args[4]?.prompt_purpose, schema_object: args[2].type === 'object', resumed: args[4]?.text_session?.id })
    return super.runRaw(...args)
  }
}
const native = new ObservedReasoner({ directory, timeout_ms: 180000 }), reasoner = visibleReasoner(native)
const schema = { type: 'object', additionalProperties: false, properties: {
  reply: { type: 'string' }, forward: { type: 'null' }, control: { type: 'string', enum: ['resume', 'pause'] },
  values: { type: 'array', items: { type: ['number', 'null'] } }, marker: { type: 'string' },
}, required: ['reply', 'forward', 'control', 'values', 'marker'] }
let live, receipt, injected = false
const config = { runtime, proxy: harness.proxy, prompt_purpose: 'task_message', input_id: 'synthetic-root',
  text_session: textSession,
  agent: { ...selected, runtime: 'antigravity_cli', agent_md: '仅执行合成文本协议核验，不调用工具、文件、网络或委派；不恢复任何真实任务。', prompts: [], skills: [] },
  visible_output: { input_id: 'synthetic-root', emit: message => evidence.messages.push(message) },
  on_runtime_text: event => {
    if (!injected && live && event.text) {
      injected = true; evidence.guided_at = new Date().toISOString()
      receipt = live.steer(`合成补充输入 input_id=${guidedInput}。先用独立 agents-message 帧回复“收到合成补充。”，reply_to_input_id=${guidedInput}，completes_input=true。然后继续原目标，最终报告改为 reply=after，control=pause，保留 forward=null、values=[0,null]、marker=${marker}。这只是文本字段，不执行任何控制或工具。`).then(async result => {
        evidence.receipt = result.confirmation ? await result.confirmation : result
      })
    }
  },
}
try {
  const result = await reasoner.run('orchestrator', `合成文本任务：只输出指定 JSON。尚未收到补充时 reply=before、control=resume；收到过补充后最终必须 reply=after、control=pause。始终保留 forward=null、values=[0,null]、marker=${marker}。这只是测试数据，不执行任何实际恢复操作。收到补充后先给独立短答，再根据补充返回最终报告；同会话续接时已接收的补充仍然有效。`, schema, AbortSignal.timeout(185000), config, undefined, turn => { live = turn })
  await receipt
  assert.equal(injected, true); assert.equal(evidence.receipt?.state, 'delivered')
  assert.equal(result.output.reply, 'after'); assert.equal(result.output.control, 'pause')
  assert.deepEqual(result.output.values, [0, null]); assert.equal(result.output.marker, marker)
  assert.equal(evidence.messages.filter(message => message.reply_to_input_id === guidedInput).length, 1)
  evidence.guided_result = result.output
  // Exercise the actual stream-json correction entry with the same object-root action/report schema.
  const transport = { type: 'object', additionalProperties: false, properties: { response: { anyOf: [schema, { type: 'object', properties: { action: { const: 'synthetic' } }, required: ['action'] }] } }, required: ['response'] }
  const correction = await native.runRaw('orchestrator', '仅整理已给报告的格式并保留全部数据，直接提交如下完整对象：' + JSON.stringify({ response: result.output }), transport,
    AbortSignal.timeout(185000), { ...config, prompt_purpose: 'format_correction', text_session: undefined, visible_output: undefined, on_runtime_text: undefined })
  const value = typeof correction.output === 'string' ? JSON.parse(correction.output) : correction.output
  assert.deepEqual(value, { response: result.output }); evidence.correction_result = value
  evidence.passed = true
} catch (error) { evidence.passed = false; evidence.error = String(error); await receipt?.catch(() => {}) }
finally {
  evidence.ended_at = new Date().toISOString()
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2))
  console.log(JSON.stringify({ directory, passed: evidence.passed, submissions: evidence.submissions, messages: evidence.messages.length, receipt: evidence.receipt?.state, error: evidence.error }))
  if (!evidence.passed) process.exitCode = 1
}
