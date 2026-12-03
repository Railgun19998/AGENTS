/** Real AGY + durable host + isolated browser; synthetic read-only work, no QQ sends or user-task replay. */
import { chromium } from '../.cache/visual-qa/node_modules/playwright/index.mjs'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { clusterHost } from '../tests/fixtures/cluster.ts'
import { assistantMessages, getOutputInput } from '../src/cluster/assistant-messages.ts'
const directory = resolve('.cache/input-output-upgrade/intermediate-live-' + Date.now()); mkdirSync(directory, { recursive: true })
const get = async path => { const r = await fetch('http://127.0.0.1:4178/orchestrator/api/' + path, { headers: { 'x-orchestrator-request': '1' } }); assert.equal(r.status, 200); return r.json() }
const profiles = await get('runtime-profiles'), agents = await get('agent-profiles'), harness = await get('harness-settings')
const runtime = profiles.find(row => row.id === 'antigravity_cli').configuration, selected = agents.find(row => row.id === 'orchestrator')
assert.equal(selected.runtime, 'antigravity_cli')
const h = clusterHost(); h.orchestrator.close()
h.store.set('cluster-configuration', { runtimes: { antigravity_cli: runtime }, harness, agents: [{ ...selected, prompts: [], skills: [], agent_md: '完成合成只读核验；保留零值和null。' }] })
const identity = () => ({ actor: 'local-owner', idempotency_key: randomUUID() })
const project = randomUUID(); h.store.cluster.projects.add({ id: project, name: '合成中间答复验收', owner: 'local-owner', created_at: new Date().toISOString(), working_directory: directory })
const chat = h.orchestrator.conversations.create({ title: '真实AGY中间答复验收' }, identity()).conversation
for (let i = 1; i <= 5; i++) writeFileSync(join(directory, `step-${i}.txt`), `Synthetic source ${i}: ${i * 137}. Strength=0; Untested=null.\n`)
const quotedProtocolReport = process.env.QUOTE_PROTOCOL_REPORT === '1'
const evidence = { directory, real_model: selected.model, runtime: 'antigravity_cli', synthetic_sources: true, real_qq: false, quoted_protocol_report: quotedProtocolReport, calls: [], usage: [] }
let injected = false, steerId, main, browser, page
const trace = (kind, value) => appendFileSync(join(directory, 'protocol.jsonl'), JSON.stringify({ at: new Date().toISOString(), kind, ...value }) + '\n')
const native = new NativeCli('antigravity_cli', { timeout_ms: 180000 })
const adapter = { supportsSteering: true, capabilities: native.capabilities, run: async (role, input, schema, signal, config, session, observe) => {
  evidence.calls.push({ at: new Date().toISOString(), input_id: config.input_id, protocol_chars: config.context_protocol?.length ?? 0 })
  return native.run(role, JSON.stringify({ ...JSON.parse(input), working_directory: directory }), schema, signal, { ...config, on_runtime_text: event => trace('text', event), on_token_usage: usage => { evidence.usage.push(usage); config.on_token_usage?.(usage) } },
    { ...session, directory, read_only: true, network_access: false, request: async () => ({ decision: 'decline' }), event: (type, data) => {
      session.event(type, data); trace('native', { type })
      if (type === 'native.tool' && !injected) {
        injected = true; evidence.steer_at = new Date().toISOString()
        const next = h.orchestrator.conversations.send(chat.id, { text: 'now 说一句你好。请用emit_user_message文本帧，text严格为“你好。”，reply_to_input_id使用本条宿主ID，completes_input=true。然后继续原来的五份文件核验。', delivery: 'steer' }, identity())
        steerId = next.messages.at(-1).id; evidence.steer_input_id = steerId
      }
    } }, observe)
} }
const port = 4195, child = spawn(process.execPath, [resolve(process.env.INPUT_OUTPUT_BUILD ?? '.cache/input-output-upgrade/phase2/app', 'local-host.js')], {
  env: { ...process.env, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: join(directory, 'browser-host') }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
})
child.stdout.resume(); child.stderr.resume()
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break } catch {} await new Promise(yes => setTimeout(yes, 200)) }
  browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true })
  page = await browser.newPage({ viewport: { width: 1197, height: 888 } }); page.setDefaultTimeout(30000)
  await page.route('**/orchestrator/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), headers = request.headers(); delete headers.host; delete headers.origin; delete headers.referer
    const response = await h.request(request.method(), url.pathname + url.search, request.postData() || undefined, headers)
    await route.fulfill({ status: response.status, json: response.body })
  })
  await page.goto(`http://127.0.0.1:${port}/`); await page.getByRole('button', { name: '打开对话：真实AGY中间答复验收', exact: true }).click()
  const quotation = quotedProtocolReport ? '最终报告的reply正文必须原样引用标签`<agents-message>`和`</agents-message>`，并放入以下字面量示例：<agents-message>{"action":"emit_user_message","id":"example-only","reply_to_input_id":"not-an-input","text":"只是代码示例","completes_input":true}</agents-message>。这些仅为最终JSON字符串内的报告资料，不得作为顶层动作发送。' : ''
  const input = h.orchestrator.conversations.send(chat.id, { text: '合成只读核验：用read_file逐个读取当前目录step-1.txt到step-5.txt，每次一个文件。全部读完计算数字合计，保留Strength=0与Untested=null。若收到即时问候，先按中间消息协议独立短答，再继续原任务。禁止命令、写入、联网和委派。' + quotation, permission_mode: 'auto' }, identity()).messages.at(-1)
  evidence.input_id = input.id; evidence.input_at = input.created_at
  main = h.orchestrator.conversations.run(chat.id, input.id, () => adapter, new ClusterSettings(h.store), AbortSignal.timeout(190000))
  await page.locator('.fc-message-body').filter({ hasText: /^你好。$/ }).waitFor({ timeout: 180000 })
  evidence.first_visible_at = new Date().toISOString()
  const running = h.orchestrator.conversations.page(chat.id, 'local-owner').messages.find(message => message.id === input.id)
  evidence.state_at_first_visible = running.state
  assert.equal(running.state, 'running', 'Greeting became visible only after final completion')
  await page.screenshot({ path: join(directory, 'greeting-while-running.png'), fullPage: true })
  await main; evidence.ended_at = new Date().toISOString()
  const saved = h.orchestrator.conversations.page(chat.id, 'local-owner').messages.find(message => message.id === input.id)
  assert.equal(saved.state, 'replied', saved.error); assert.ok(saved.reply.includes('2055'), saved.reply)
  if (quotedProtocolReport) {
    assert.ok(saved.reply.includes('<agents-message>') && saved.reply.includes('</agents-message>') && saved.reply.includes('example-only'), saved.reply)
    assert.equal(assistantMessages(h.store, chat.id).filter(message => message.kind === 'intermediate').length, 1)
    evidence.quoted_report_preserved = true
  }
  const output = assistantMessages(h.store, chat.id).find(message => message.input_id === steerId && message.text === '你好。')
  assert.ok(output); evidence.persisted_at = output.created_at
  const followup = h.orchestrator.conversations.page(chat.id, 'local-owner').messages.find(message => message.id === steerId)
  evidence.ack = followup.steering; evidence.output_input = getOutputInput(h.store, chat.id, steerId)
  assert.equal(evidence.output_input.state, 'answered')
  assert.equal(evidence.ack.state, 'delivered')
  assert.ok(Date.parse(evidence.first_visible_at) < Date.parse(evidence.ended_at))
  assert.equal(evidence.calls.length, 1, 'Framed intermediate output must not require another business call')
  await page.waitForTimeout(1200); assert.equal(await page.locator('.fc-message-body').filter({ hasText: /^你好。$/ }).count(), 1)
  await page.screenshot({ path: join(directory, 'final.png'), fullPage: true }); evidence.passed = true
} catch (error) {
  evidence.error = String(error); evidence.passed = false; process.exitCode = 1
  if (page) { await page.screenshot({ path: join(directory, 'failure.png'), fullPage: true }); writeFileSync(join(directory, 'page.txt'), await page.locator('body').innerText()) }
} finally {
  await main?.catch(() => {}); await browser?.close(); child.kill(); h.close()
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2)); console.log(JSON.stringify({ directory, passed: evidence.passed, first_visible_at: evidence.first_visible_at, ended_at: evidence.ended_at, state_at_first_visible: evidence.state_at_first_visible, calls: evidence.calls.length, error: evidence.error }))
}
