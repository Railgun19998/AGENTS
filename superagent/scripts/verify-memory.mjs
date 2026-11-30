/** Isolated real-model acceptance of memory compaction and role handoff. Never starts a business Assignment. */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'

const port = Number(process.argv[2] ?? 4182)
if (port === 4178) throw new Error('Use an isolated acceptance host, not the normal workspace port')
const base = `http://127.0.0.1:${port}/orchestrator/api/`
const evidencePath = resolve('.cache/memory-live-evidence.json')
async function request(method, path, body) {
  const response = await fetch(base + path, { method, headers: { 'X-Orchestrator-Request': '1', 'Content-Type': 'application/json',
    ...(method !== 'GET' ? { 'Idempotency-Key': crypto.randomUUID() } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const value = await response.json()
  assert.equal(response.status, 200, JSON.stringify(value))
  return value
}
async function until(read, test) {
  const start = Date.now()
  while (Date.now() - start < 180000) {
    const value = await read()
    if (test(value)) return value
    await new Promise(resolve => setTimeout(resolve, 750))
  }
  throw new Error('Timed out waiting for persisted acceptance state')
}
async function verifyMemory() {
if (process.argv.includes('--verify-restart')) {
  const previous = JSON.parse(readFileSync(evidencePath, 'utf8'))
  const memory = await request('GET', `task-groups/${previous.task_id}/memory`)
  assert(memory.summaries.some(summary => summary.id === previous.summary.id && summary.hash === previous.summary.hash))
  const original = await request('GET', `task-groups/${previous.task_id}/memory/entries/${previous.original.seq}`)
  assert.equal(original.hash, previous.original.hash)
  const context = await request('GET', `task-groups/${previous.task_id}/memory/context?ticket_id=${previous.target_ticket_id}`)
  assert(JSON.stringify(context).includes('EXP-MEMORY-001'))
  previous.restart = { checked_at: new Date().toISOString(), originals_preserved: true, summary_preserved: true, handoff_preserved: true }
  writeFileSync(evidencePath, JSON.stringify(previous, null, 2))
  console.log('Verified persisted originals, summary and handoff after host restart')
  return
}
console.log('Creating isolated text-memory acceptance task')
const project = await request('POST', 'projects', { name: '隔离记忆协作验收 ' + Date.now() })
const created = await request('POST', 'task-groups', { project_id: project.id, mode: 'plan', goal: '规划一次只读文本记忆验收。只安排研究 researcher 和文档制作 document_builder 两个步骤，文档制作必须依赖研究。使用提供的测试资料核对记忆交接；不开展真实研究、不制作文件、不执行工具，不宣称业务执行完成。' })
const id = created.task.id
let detail = await until(() => request('GET', `task-groups/${id}`), value => ['completed', 'failed'].includes(value.task.planning?.state))
assert.equal(detail.task.planning.state, 'completed', JSON.stringify(detail.task.planning))
assert(detail.plan.steps.some(step => step.role === 'researcher'))
assert(detail.plan.steps.some(step => step.role === 'document_builder'))
detail = await request('POST', `task-groups/${id}/approvals`, { expected_version: detail.task.version, stage: 'plan', target_hash: detail.plan.hash, decision: 'approve' })
detail = await request('PUT', `task-groups/${id}/execution`, { expected_version: detail.task.version, runtime: 'codex_app_server',
  working_directory: resolve('.cache/memory-live/work'), tools: [], external_data: '仅本次人工合成文本样例；不读取用户文件', max_workers: 1 })
detail = await request('POST', `task-groups/${id}/approvals`, { expected_version: detail.task.version, stage: 'execution', target_hash: detail.envelope.hash, decision: 'approve' })
assert.equal(detail.task.stage, 'waiting_input')
assert(detail.work_items.every(item => item.attempts === 0))
const source = detail.work_items.find(item => item.role === 'researcher').id
const target = detail.work_items.find(item => item.role === 'document_builder').id
const originals = await request('POST', `task-groups/${id}/memory/notes`, { expected_version: detail.task.version, ticket_id: source,
  text: '人工合成的记忆验收资料：记录 EXP-MEMORY-001，measured_strength=0，missing_strength=null，单位 MPa。0 是真实零值，null 表示未测试。该记录仅用于信息传递测试，不是实际科学实验。' })
const targetBefore = await request('GET', `task-groups/${id}/memory/context?ticket_id=${target}`)
assert(!JSON.stringify(targetBefore).includes('EXP-MEMORY-001'))
console.log('Invoking configured master for a cited memory summary')
const compact = await request('POST', `task-groups/${id}/memory/compact`, { expected_version: detail.task.version })
const compacted = await until(() => request('GET', `task-groups/${id}/memory`), memory => memory.jobs.some(job => job.id === compact.job.id && ['completed', 'failed'].includes(job.state)))
const compactJob = compacted.jobs.find(job => job.id === compact.job.id)
assert.equal(compactJob.state, 'completed', JSON.stringify(compactJob))
const summary = compacted.summaries.find(summary => summary.id === compactJob.summary_id)
assert(summary.items.some(item => item.source_ids.includes(originals[0].seq)))
console.log('Invoking configured master for a dependency-checked role handoff')
const queued = await request('POST', `task-groups/${id}/memory/handoffs`, { expected_version: detail.task.version,
  source_ticket_id: source, target_ticket_id: target, source_ids: originals.map(entry => entry.seq) })
const handed = await until(() => request('GET', `task-groups/${id}/memory`), memory => memory.jobs.some(job => job.id === queued.id && ['completed', 'failed'].includes(job.state)))
const handoff = handed.jobs.find(job => job.id === queued.id)
assert.equal(handoff.state, 'completed', JSON.stringify(handoff))
const context = await request('GET', `task-groups/${id}/memory/context?ticket_id=${target}`)
assert(context.complete && JSON.stringify(context).includes('EXP-MEMORY-001'))
const agents = await request('GET', 'agent-profiles'), profiles = await request('GET', 'runtime-profiles')
const agent = agents.find(agent => agent.role === 'document_builder' && agent.enabled && agent.runtime === 'codex_app_server')
assert(agent, 'A Codex document role is required for this isolated acceptance')
const runtime = profiles.find(profile => profile.id === agent.runtime).configuration
console.log('Checking a fresh document-role session consumes the handed memory')
const reasoner = new CodexReasoner({ directory: resolve('.cache/memory-live/text-session') })
const response = await reasoner.run('document_builder', JSON.stringify({ purpose: 'read_only_memory_acceptance', memory_context: context,
  question: '只从交接资料提取 measured_strength、missing_strength、unit 和 record_id。不执行实际任务。' }),
{ type: 'object', additionalProperties: false, required: ['measured_strength', 'missing_strength', 'unit', 'record_id'], properties: {
  measured_strength: { type: 'number' }, missing_strength: { type: ['number', 'null'] }, unit: { type: 'string' }, record_id: { type: 'string' } } },
new AbortController().signal, { runtime, agent: { ...agent, agent_md: '只读文本记忆验收；从资料准确提取数值、缺失值、单位与来源编号。', skills: [], prompts: [] } })
assert.deepEqual(response.output, { measured_strength: 0, missing_strength: null, unit: 'MPa', record_id: 'EXP-MEMORY-001' })
const final = await request('GET', `task-groups/${id}`)
assert(final.work_items.every(item => item.attempts === 0))
const evidence = { checked_at: new Date().toISOString(), port, task_id: id, source_ticket_id: source, target_ticket_id: target,
  original: { seq: originals[0].seq, hash: originals[0].hash }, summary, handoff_job: handoff,
  reader: { thread_id: response.thread_id, turn_id: response.turn_id, output: response.output }, business_attempts: 0,
  scope: 'Real Codex text planning, master compaction/handoff and fresh role memory reading; synthetic data only; no business tools.' }
mkdirSync(resolve('.cache'), { recursive: true }); writeFileSync(evidencePath, JSON.stringify(evidence, null, 2))
console.log('Verified real master compaction and role transfer: 0, null, MPa and source ID preserved; business attempts remain zero')
}
await verifyMemory()
