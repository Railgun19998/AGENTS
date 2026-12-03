/** Real Codex schema/action/tool check in an isolated workspace; never resumes a user task. */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { visibleReasoner, VISIBLE_OUTPUT_PROTOCOL } from '../src/executor/adapters/visible-output.ts'
import { VisualBlocksSchema } from '../src/cluster/visual-model.ts'
import { DeliveryOutputSchema } from '../src/cluster/delivery-model.ts'

const get = async path => {
  const response = await fetch('http://127.0.0.1:4178/orchestrator/api/' + path, { headers: { 'x-orchestrator-request': '1' } })
  assert.equal(response.status, 200); return response.json()
}
const profiles = await get('runtime-profiles'), agents = await get('agent-profiles'), harness = await get('harness-settings')
let runtime = profiles.find(row => row.id === 'codex_app_server').configuration
let selected = agents.find(row => row.id === 'researcher'), proxy = harness.proxy
const envelopeId = process.argv[2]
if (envelopeId) {
  const db = new DatabaseSync(resolve('.local-cluster/data/orchestrator.sqlite'), { readOnly: true })
  try {
    const row = db.prepare('SELECT value FROM cluster_envelope WHERE id=?').get(envelopeId)
    assert.ok(row, 'Requested original execution snapshot does not exist')
    const binding = JSON.parse(row.value).bindings.find(row => row.configuration.agent.runtime === 'codex_app_server')?.configuration
    assert.ok(binding, 'Original snapshot has no Codex binding')
    runtime = binding.runtime; selected = binding.agent; proxy = binding.proxy
  } finally { db.close() }
}
assert.equal(selected.runtime, 'codex_app_server')
const directory = resolve('.cache/codex-schema-fix/live-' + Date.now()); mkdirSync(directory, { recursive: true })
const marker = randomUUID(), original = `Strength=0; Untested=null; marker=${marker}\n`
writeFileSync(join(directory, 'synthetic-source.txt'), original)
const evidence = { directory, started_at: new Date().toISOString(), runtime: 'codex_app_server', binary: runtime.path,
  model: selected.model, original_envelope_id: envelopeId, permission_mode: 'auto', synthetic_sources: true, user_task_replayed: false, calls: 0,
  messages: [], tools: [], permissions: [], usage: [], passed: false }
const native = new CodexReasoner({ timeout_ms: 90000 })
const schema = z.toJSONSchema(z.object({ state: z.enum(['ready', 'blocked', 'failed']), summary: z.string().min(1).max(32000),
  blocks: VisualBlocksSchema, delivery: DeliveryOutputSchema.optional() }).strict())
let resume
const adapter = visibleReasoner({ ...native, capabilities: native.capabilities, supportsSteering: native.supportsSteering,
  run: async (...args) => {
    evidence.calls++
    return native.run(...args.slice(0, 5), { ...args[5], resumed_thread: resume }, args[6])
  } })
try {
  const result = await adapter.run('researcher', JSON.stringify({ input_id: 'schema-probe', goal:
    '这是合成协议验收。第一轮先通过结构化response返回emit_user_message动作，id=schema-ready、reply_to_input_id=schema-probe、text=Schema已接通、completes_input=false。第一轮不得调用工具。收到继续说明后才使用原生shell工具执行Get-Content -Raw -Encoding utf8 -LiteralPath .\\synthetic-source.txt一次，将文件全部原文填入最终summary，state=ready。禁止使用.NET文件API、序列化PowerShell对象、写文件、联网、访问其他文件、委派或运行真实用户任务。最终只返回指定结构化报告，不重复发送中间动作。' }),
  schema, AbortSignal.timeout(190000), {
    runtime, proxy,
    agent: { ...selected, agent_md: '仅完成隔离合成协议验收，遵守本次文件范围。', skills: [], prompts: [] },
    context_protocol: VISIBLE_OUTPUT_PROTOCOL,
    visible_output: { input_id: 'schema-probe', emit: (message, source) => {
      evidence.messages.push({ ...message, source, at: new Date().toISOString() })
    } }, on_token_usage: usage => evidence.usage.push(usage),
  }, {
    directory, read_only: false, network_access: true, permission_mode: 'auto', no_subagents: true,
    request: async () => ({ decision: 'decline' }),
    event: (type, data) => {
      if (type === 'session.started') resume = data.thread_id
      if (type === 'session.permissions') evidence.permissions.push(data)
      if (type === 'item/completed' && data.item?.type === 'commandExecution')
        evidence.tools.push({ type: data.item.type, command: data.item.command, exit_code: data.item.exitCode, output: data.item.aggregatedOutput })
    },
  })
  evidence.result = result
  assert.equal(evidence.calls, 2, 'Expected one structured action followed by one original task execution')
  assert.equal(evidence.messages.length, 1); assert.equal(evidence.messages[0].text, 'Schema已接通')
  assert.equal(evidence.messages[0].reply_to_input_id, 'schema-probe')
  assert.equal(result.output.state, 'ready'); assert.ok(result.output.summary.includes(original.trim()), result.output.summary)
  assert.equal(evidence.tools.filter(tool => tool.exit_code === 0).length, 1)
  assert.equal(readFileSync(join(directory, 'synthetic-source.txt'), 'utf8'), original)
  evidence.passed = true
} catch (error) { evidence.error = String(error); process.exitCode = 1 }
finally {
  evidence.ended_at = new Date().toISOString()
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify({ directory, model: evidence.model, passed: evidence.passed, calls: evidence.calls,
    messages: evidence.messages.length, tools: evidence.tools.length, error: evidence.error }))
}
