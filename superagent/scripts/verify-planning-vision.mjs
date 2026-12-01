/** Real planning and task-chat image checks in isolated SQLite; never retries existing tasks. */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomInt, randomUUID } from 'node:crypto'
import { createCanvas } from '@napi-rs/canvas'
import { clusterHost } from '../tests/fixtures/cluster.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
const get = async path => {
  const r = await fetch('http://127.0.0.1:4178/orchestrator/api/' + path, { headers: { 'X-Orchestrator-Request': '1' } })
  assert.equal(r.status, 200); return r.json()
}
const profiles = await get('runtime-profiles'), harness = await get('harness-settings')
const base = resolve('.cache/planning-vision-live-' + Date.now()); mkdirSync(base, { recursive: true })
const evidence = { directory: base, results: [], synthetic: true }
const headers = () => ({ 'idempotency-key': randomUUID() })
async function waitFor(read, done) {
  const deadline = Date.now() + 170000
  for (;;) { const value = read(); if (done(value)) return value; assert.ok(Date.now() < deadline, 'Synthetic check exceeded deadline'); await new Promise(yes => setTimeout(yes, 300)) }
}
for (const runtime of process.argv.slice(2).length ? process.argv.slice(2) : ['antigravity_cli', 'codex_app_server']) {
  const directory = resolve(base, runtime); mkdirSync(directory)
  const host = clusterHost(new CodexReasoner({ directory, timeout_ms: 160000 }))
  const config = profiles.find(row => row.id === runtime).configuration
  const master = { id: 'orchestrator', version: 0, name: 'Master', description: '', role: 'orchestrator', runtime, enabled: true,
    model: '', agent_md: '', skills: [], prompts: [] }
  const marker = 'CARD' + randomInt(1000, 9999), followup = 'NEXT' + randomInt(1000, 9999)
  let taskId
  async function upload(word) {
    const canvas = createCanvas(650, 220), ctx = canvas.getContext('2d')
    ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 650, 220); ctx.fillStyle = '#112233'; ctx.font = 'bold 66px Arial'; ctx.fillText(word, 55, 135)
    const result = await host.request('POST', 'attachments', { name: randomUUID() + '.png', data: canvas.toBuffer('image/png').toString('base64') }, headers())
    assert.equal(result.status, 200); return result.body.id
  }
  try {
    host.store.set('cluster-configuration', { runtimes: { [runtime]: config }, harness, agents: [master,
      { ...master, id: 'analyst', role: 'analyst', name: 'Analyst' }] })
    host.store.cluster.projects.add({ id: 'vision-check-project', name: 'Synthetic vision check', owner: 'local-owner', created_at: '', working_directory: directory })
    const created = await host.request('POST', 'task-groups', { project_id: 'vision-check-project', mode: 'plan', attachment_ids: [await upload(marker)],
      goal: '仅做隔离识图验收：读取随消息直接提供的图片编号。生成一个最小正式计划，title 必须恰好等于图中的编号；只安排 analyst 一个步骤，验收要求为核对该编号。禁止工具、命令、读写文件、联网与派发；此轮不批准计划或执行。不要调用其他 Agent。' }, headers())
    assert.equal(created.status, 200); taskId = created.body.task.id
    const detail = await waitFor(() => host.engine.taskGroup(taskId, 'local-owner'), d => d.task.planning?.state === 'failed' || d.task.stage === 'awaiting_plan_approval')
    assert.equal(detail.task.stage, 'awaiting_plan_approval', detail.task.planning?.error)
    assert.equal(detail.task.title, marker)
    assert.equal(detail.grant, undefined); assert.equal(detail.work_items.length, 0)
    const receipt = await host.request('POST', `task-groups/${taskId}/messages`, { text: '只回复这张新图片里的编号，不修改计划、不批准、不执行、不调用工具。', attachment_ids: [await upload(followup)] }, headers())
    assert.equal(receipt.status, 200)
    const message = await waitFor(() => host.store.cluster.events.recent(taskId).filter(event => event.type.startsWith('conversation.') && event.data.id === receipt.body.id).at(-1)?.data,
      value => value && ['replied', 'failed', 'cancelled', 'unknown'].includes(value.state))
    assert.equal(message.state, 'replied', message.error); assert.ok(message.reply.includes(followup), message.reply)
    const after = host.engine.taskGroup(taskId, 'local-owner')
    assert.equal(after.plan.hash, detail.plan.hash); assert.equal(after.grant, undefined); assert.equal(after.work_items.length, 0)
    evidence.results.push({ runtime, passed: true, plan_image_matched: true, task_chat_image_matched: true, no_execution_grant: true, no_workers: true })
    writeFileSync(resolve(directory, 'task.json'), JSON.stringify(after, null, 2))
  } catch (error) {
    evidence.results.push({ runtime, passed: false, error: String(error) }); process.exitCode = 1
    if (taskId) writeFileSync(resolve(directory, 'task.json'), JSON.stringify(host.engine.taskGroup(taskId, 'local-owner'), null, 2))
  } finally {
    host.close(); writeFileSync(resolve(base, 'evidence.json'), JSON.stringify(evidence, null, 2))
    console.log(JSON.stringify(evidence.results.at(-1)))
  }
}
console.log(JSON.stringify({ evidence: resolve(base, 'evidence.json') }))
