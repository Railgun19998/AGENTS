/** Headless UI checks against an isolated host; native request payloads are synthetic. */
import { chromium } from '../.cache/visual-qa/node_modules/playwright/index.mjs'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { Store } from '../src/app/store.ts'
const directory = resolve('.cache/chat-tools-ui-' + Date.now()), data = join(directory, 'data'), port = 4199
mkdirSync(data, { recursive: true })
const store = new Store(join(data, 'orchestrator.sqlite')), id = crypto.randomUUID(), messageId = crypto.randomUUID(), at = new Date().toISOString()
const conversation = { id, owner: 'local-owner', title: '工具审批验收', created_at: at, updated_at: at, next_seq: 1 }
const message = { id: messageId, seq: 1, conversation_id: id, text: '核对合成结果文件。', attachment_ids: [], created_at: at, state: 'replied', reply: '等待工具验证。' }
store.set('master-chat:' + id, conversation); store.set('master-chat-message:' + id + ':' + messageId, message); store.close()
const request = { id: 'synthetic-approval', message_id: messageId, method: 'item/commandExecution/requestApproval',
  params: { tool: 'Bash', reason: '运行合成结果校验', command: 'node check-result.js' }, state: 'pending', created_at: at }
let tools = { requests: [request], events: [] }, answerCount = 0
const service = spawn(process.execPath, [resolve('.cache/chat-tools-build/app/local-host.js')], {
  env: { ...process.env, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: data }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
})
service.stdout.resume(); service.stderr.resume()
let browser, page
const evidence = { directory, checks: [], synthetic_requests: true }
try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break } catch {} await new Promise(yes => setTimeout(yes, 250)) }
  browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true })
  page = await browser.newPage({ viewport: { width: 1197, height: 888 } })
  await page.route('**/orchestrator/api/**', async route => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/conversations/' + id)) return route.fulfill({ json: { conversation, messages: [message], has_older: false, tools } })
    if (url.pathname.includes('/tool-requests/') && url.pathname.endsWith('/respond')) {
      const body = route.request().postDataJSON(); assert.equal(body.decision, 'approve')
      if (request.method === 'item/tool/requestUserInput') assert.deepEqual(body.answers, { q1: ['First'] })
      answerCount++; tools = { requests: [{ ...request, state: 'approved' }], events: [{ type: 'tool.call', tool: '结果校验', at }] }
      message.reply = request.method === 'item/tool/requestUserInput' ? '已收到你的选择。' : '实际校验已完成。'
      return route.fulfill({ json: { conversation, messages: [message], has_older: false, tools } })
    }
    if (/\/agent-profiles\/[^/]+\/models$/.test(url.pathname)) return route.fulfill({ json: { agent_id: 'orchestrator', version: 0, runtime: 'codex_app_server', configured_model: '', current_model: '', models: [], default_model: '', status: 'unsupported', detail: 'isolated UI fixture' } })
    return route.continue()
  })
  await page.goto(`http://127.0.0.1:${port}/`)
  await page.getByText('工具审批验收', { exact: true }).first().click()
  await page.getByRole('heading', { name: '工具需要批准', exact: true }).waitFor()
  for (const viewport of [{ width: 1197, height: 888 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    await page.getByRole('button', { name: '允许本次', exact: true }).waitFor()
    const metrics = await page.evaluate(() => {
      const textarea = document.querySelector('[aria-label="给总控的指令"]'), box = textarea.getBoundingClientRect()
      return { width: innerWidth, height: innerHeight, page_width: document.documentElement.scrollWidth, input_top: box.top, input_bottom: box.bottom }
    })
    assert.ok(metrics.page_width <= metrics.width + 1, JSON.stringify(metrics))
    assert.ok(metrics.input_top >= 0 && metrics.input_bottom <= metrics.height, JSON.stringify(metrics))
    evidence.checks.push({ viewport, metrics, passed: true })
    await page.screenshot({ path: join(directory, `approval-${viewport.width}.png`), fullPage: true })
  }
  await page.getByRole('button', { name: '允许本次', exact: true }).click()
  await page.getByText('实际校验已完成。', { exact: true }).waitFor()
  request.id = 'synthetic-question'; request.method = 'item/tool/requestUserInput'; request.params = { questions: [{ id: 'q1', question: '选择哪个合成结果？', options: [{ label: 'First' }, { label: 'Second' }] }] }
  tools = { requests: [request], events: [] }
  await page.getByRole('heading', { name: '总控需要补充信息', exact: true }).waitFor()
  await page.getByRole('dialog', { name: '总控需要补充信息' }).getByRole('radio', { name: 'First' }).check()
  await page.getByRole('button', { name: '提交答复', exact: true }).click()
  await page.getByText('已收到你的选择。', { exact: true }).waitFor()
  assert.equal(answerCount, 2); evidence.approval_and_question = true; evidence.passed = true
  console.log(JSON.stringify({ passed: true, screenshots: directory, viewport_checks: evidence.checks.length, approval_and_question: true }))
} catch (error) {
  if (page) { await page.screenshot({ path: join(directory, 'failure.png'), fullPage: true }); writeFileSync(join(directory, 'page.txt'), await page.locator('body').innerText()) }
  evidence.error = String(error); evidence.passed = false; process.exitCode = 1; console.log(JSON.stringify({ passed: false, error: String(error), directory }))
}
finally { await browser?.close(); service.kill(); writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2)) }
