/** Real single-agent chats, synthetic files/images, isolated SQLite; no normal conversations are modified. */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomInt } from 'node:crypto'
import { createCanvas } from '@napi-rs/canvas'
import { clusterHost } from '../tests/fixtures/cluster.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'

const headers = { 'X-Orchestrator-Request': '1' }
const get = async route => { const response = await fetch('http://127.0.0.1:4178/orchestrator/api/' + route, { headers }); assert.equal(response.status, 200); return response.json() }
const profiles = await get('runtime-profiles'), harness = await get('harness-settings')
const base = resolve('.cache/chat-tools-live-' + Date.now()); mkdirSync(base, { recursive: true })
const evidence = { directory: base, results: [], synthetic: true }
for (const runtime of process.argv.slice(2).length ? process.argv.slice(2) : ['antigravity_cli', 'codex_app_server']) {
  const directory = resolve(base, runtime); mkdirSync(directory)
  const marker = 'CARD' + randomInt(1000, 9999)
  writeFileSync(resolve(directory, 'input.json'), JSON.stringify({ values: [0, 2, 3], missing: null }))
  const canvas = createCanvas(650, 220), ctx = canvas.getContext('2d')
  ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 650, 220); ctx.fillStyle = '#112233'; ctx.font = 'bold 66px Arial'; ctx.fillText(marker, 55, 135)
  const host = clusterHost(new CodexReasoner({ timeout_ms: 150000 }))
  const identity = () => ({ 'idempotency-key': crypto.randomUUID() })
  let timer
  try {
    host.store.set('cluster-configuration', { runtimes: { [runtime]: profiles.find(row => row.id === runtime).configuration },
      harness, agents: [{ id: 'orchestrator', version: 0, name: '总控', description: '完成隔离合成验收。', role: 'orchestrator', runtime,
        enabled: true, model: '', agent_md: '', skills: [], prompts: [] }] })
    host.store.cluster.projects.add({ id: 'synthetic-chat-project', name: '隔离普通对话验收', owner: 'local-owner', created_at: '', working_directory: directory })
    const file = await host.request('POST', 'attachments', { name: 'card.png', data: canvas.toBuffer('image/png').toString('base64') }, identity())
    assert.equal(file.status, 200)
    const started = await host.request('POST', 'conversations', { project_id: 'synthetic-chat-project', permission_mode: 'full', attachment_ids: [file.body.id],
      text: '只在本次 working_directory 的隔离目录内工作，禁止访问其他目录、联网检索、安装、Git 和任何子 Agent。读取 input.json，用自身工具计算 values 的 count、sum、zero（原数据中的零值），保留 missing=null；识别随消息附入图片上的卡片编号，将它作为字符串 marker。使用文件工具或命令实际生成 result.json，字段 count、sum、zero、missing、marker。然后实际运行 node 命令重新读取并断言 count=3、sum=5、zero=0、missing=null 且 marker 非空。成功后创建 verified.txt，内容 verified。最终简短汇报并用 file block 引用 result.json。不要仅返回示例代码；不能重建、初始化或提交 Git。' }, identity())
    assert.equal(started.status, 200)
    const id = started.body.conversation.id
    timer = setTimeout(() => host.orchestrator.conversations.stop(id, { actor: 'local-owner', idempotency_key: crypto.randomUUID() }), 170000)
    let page
    for (;;) {
      page = host.orchestrator.conversations.page(id, 'local-owner')
      if (!['queued', 'running'].includes(page.messages[0].state)) break
      await new Promise(yes => setTimeout(yes, 500))
    }
    assert.equal(page.messages[0].state, 'replied', page.messages[0].error)
    const result = JSON.parse(readFileSync(resolve(directory, 'result.json'), 'utf8'))
    assert.deepEqual(result, { count: 3, sum: 5, zero: 0, missing: null, marker })
    assert.equal(readFileSync(resolve(directory, 'verified.txt'), 'utf8').trim(), 'verified')
    assert.equal(host.store.cluster.groups.list().length, 0)
    assert.ok(page.tools.events.length > 0)
    assert.ok(page.messages[0].blocks?.some(block => block.type === 'file' && block.artifact_id && !block.error))
    const item = { runtime, passed: true, tool_events: page.tools.events.length, no_formal_tasks: true, image_marker_matched: true }
    evidence.results.push(item); console.log(JSON.stringify(item))
    writeFileSync(resolve(directory, 'conversation.json'), JSON.stringify(page, null, 2))
  } catch (error) {
    const chats = host.orchestrator.conversations.list('local-owner')
    if (chats[0]) writeFileSync(resolve(directory, 'conversation.json'), JSON.stringify(host.orchestrator.conversations.page(chats[0].id, 'local-owner'), null, 2))
    const item = { runtime, passed: false, error: String(error) }; evidence.results.push(item); console.log(JSON.stringify(item)); process.exitCode = 1
  } finally { clearTimeout(timer); host.close(); writeFileSync(resolve(base, 'evidence.json'), JSON.stringify(evidence, null, 2)) }
}
console.log(JSON.stringify({ evidence: resolve(base, 'evidence.json') }))
