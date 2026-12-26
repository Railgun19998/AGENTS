/** Headless acceptance of the built UI against an isolated database; no QQ account or model. */
import { chromium } from '../.cache/visual-qa/node_modules/playwright/index.mjs'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { Store } from '../src/app/store.ts'
import { docx, xlsx } from '../tests/fixtures/office.ts'

const directory = resolve('.cache/qq-ui-' + Date.now()), data = join(directory, 'data'), port = 4216
mkdirSync(data, { recursive: true })
const store = new Store(join(data, 'orchestrator.sqlite')), id = crypto.randomUUID(), messageId = crypto.randomUUID(), at = new Date().toISOString()
store.set('master-chat:' + id, { id, owner: 'local-owner', title: 'QQ 会话验收', created_at: at, updated_at: at, next_seq: 1 })
store.set('master-chat-message:' + id + ':' + messageId, { id: messageId, seq: 1, conversation_id: id, text: 'QQ 的完整原始问题。', attachment_ids: [], created_at: at,
  state: 'replied', reply: '总控的完整原始答复，网页保持原文。', qq: { inbound_id: 'fixture-inbound', delivery: 'unknown' } })
store.set('qq-config', { enabled: false, app_id: '12345', sandbox: true, version: 0 })
store.set('qq-binding', { app_id: '12345', user: 'fixture-owner', generation: 'fixture-generation', at })
store.set('qq-delivery:fixture-unknown', { id: 'fixture-unknown', app_id: '12345', user: 'fixture-owner', generation: 'fixture-generation',
  text: '合成投递记录：结果可能已经发送，请核对。', created_at: at, state: 'unknown', parts: [{ text: '合成答复', state: 'unknown', attempts: 1, error: '发送超时，结果待核实。' }] })
store.close()
const service = spawn(process.execPath, [resolve(process.env.CLUSTER_BUILD_DIR ?? '.cache/qq-build/app', 'local-host.js')], {
  env: { ...process.env, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: data }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
})
let diagnostics = ''; service.stdout.resume(); service.stderr.on('data', value => { diagnostics += String(value) })
let browser, page
const evidence = { directory, isolated: true, real_qq_account: false, checks: [] }
try {
  let ready = false
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) { ready = true; break } } catch {} await new Promise(yes => setTimeout(yes, 250)) }
  assert.ok(ready, diagnostics)
  evidence.office_inputs = []
  for (const [name, bytes, expected] of [['test.docx', await docx(), '保留原始数据 & 单位'], ['test.xlsx', await xlsx(), 'A2\t0']]) {
    const response = await fetch(`http://127.0.0.1:${port}/orchestrator/api/attachments`, { method: 'POST',
      headers: { 'x-orchestrator-request': '1', 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
      body: JSON.stringify({ name, data: bytes.toString('base64') }) })
    const ref = await response.json(); assert.equal(response.status, 200, JSON.stringify(ref))
    const parsed = await fetch(`http://127.0.0.1:${port}/orchestrator/api/attachments/${ref.id}`, { headers: { 'x-orchestrator-request': '1' } }).then(response => response.json())
    assert.equal(parsed.data, bytes.toString('base64')); assert.ok(parsed.text.includes(expected))
    if (name.endsWith('.xlsx')) assert.ok(parsed.text.includes('"cached_result":0,"cached_result_available":true'))
    evidence.office_inputs.push({ name, original_bytes_preserved: true, extracted: true })
  }
  browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true })
  page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const errors = []; page.on('pageerror', error => errors.push(String(error)))
  // Catalog discovery is unrelated to QQ acceptance and must not invoke user runtimes.
  await page.route('**/agent-profiles/*/models*', route => route.fulfill({ json: { agent_id: 'orchestrator', version: 0, runtime: 'codex_app_server', configured_model: '', current_model: '', models: [], default_model: '', status: 'unsupported', detail: 'isolated UI fixture' } }))
  await page.goto(`http://127.0.0.1:${port}/`)
  await page.getByRole('button', { name: '打开对话：QQ 会话验收' }).click()
  await page.getByText('来自 QQ', { exact: true }).waitFor()
  await page.getByText('QQ 结果待核实', { exact: true }).waitFor()
  assert.ok(await page.getByText('QQ 的完整原始问题。', { exact: true }).isVisible())
  assert.ok(await page.getByText('总控的完整原始答复，网页保持原文。', { exact: true }).isVisible())
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 760 }]) {
    await page.setViewportSize(viewport)
    const metrics = await page.evaluate(() => ({ width: innerWidth, page_width: document.documentElement.scrollWidth }))
    assert.ok(metrics.page_width <= metrics.width + 1, JSON.stringify(metrics))
    await page.screenshot({ path: join(directory, `chat-${viewport.width}.png`), fullPage: true })
    evidence.checks.push({ kind: 'conversation', viewport, metrics })
  }
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: 'QQ 机器人', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'QQ 机器人', exact: true })
  await dialog.getByRole('heading', { name: 'QQ 机器人', exact: true }).waitFor()
  assert.equal(await page.getByLabel('QQ AppSecret', { exact: true }).getAttribute('type'), 'password')
  assert.equal(await page.getByLabel('QQ AppSecret', { exact: true }).inputValue(), '')
  await page.getByLabel('QQ AppID', { exact: true }).fill('54321')
  const saved = page.waitForResponse(response => response.url().endsWith('/orchestrator/api/qq-bot') && response.request().method() === 'PUT')
  await page.getByRole('button', { name: '保存 QQ 配置', exact: true }).click()
  assert.equal((await saved).status(), 200)
  await page.waitForFunction(() => document.querySelector('[aria-label="QQ AppID"]')?.value === '54321')
  const config = await fetch(`http://127.0.0.1:${port}/orchestrator/api/qq-bot`, { headers: { 'x-orchestrator-request': '1' } }).then(response => response.json())
  assert.equal(config.config.app_id, '54321'); assert.equal(config.config.enabled, false)
  await page.getByText('QQ 投递记录（最近 60 条）', { exact: true }).click()
  await page.getByRole('button', { name: '重发此答复', exact: true }).click()
  await page.getByRole('button', { name: '确认可能重复并重发', exact: true }).waitFor()
  assert.ok(await page.getByText('原消息可能已经送达。确认重发可能使 QQ 收到重复内容。', { exact: true }).isVisible())
  await page.getByRole('button', { name: '取消重发', exact: true }).click()
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 760 }]) {
    await page.setViewportSize(viewport)
    await page.getByLabel('QQ AppID', { exact: true }).scrollIntoViewIfNeeded()
    const metrics = await dialog.evaluate(node => ({ width: innerWidth, page_width: document.documentElement.scrollWidth,
      dialog_width: node.getBoundingClientRect().width, content_width: node.querySelector('.dt-modal-body').scrollWidth,
      content_area: node.querySelector('.dt-modal-body').clientWidth,
      secret_width: node.querySelector('[aria-label="QQ AppSecret"]').getBoundingClientRect().width }))
    assert.ok(metrics.page_width <= metrics.width + 1, JSON.stringify(metrics))
    assert.ok(metrics.dialog_width <= metrics.width + 1 && metrics.content_width <= metrics.content_area + 1, JSON.stringify(metrics))
    await page.screenshot({ path: join(directory, `settings-${viewport.width}.png`), fullPage: true })
    evidence.checks.push({ kind: 'settings', viewport, metrics })
  }
  assert.deepEqual(errors, []); evidence.passed = true
  console.log(JSON.stringify({ passed: true, directory, viewport_checks: evidence.checks.length, office_inputs: evidence.office_inputs, real_qq_account: false }))
} catch (error) {
  evidence.error = String(error); evidence.passed = false; process.exitCode = 1
  if (page) { await page.screenshot({ path: join(directory, 'failure.png'), fullPage: true }); writeFileSync(join(directory, 'page.txt'), await page.locator('body').innerText()) }
  console.log(JSON.stringify({ passed: false, error: String(error), directory, diagnostics }))
} finally { await browser?.close(); service.kill(); writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2)) }
