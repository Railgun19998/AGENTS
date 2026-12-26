/** Read-only acceptance of the resources and QQ settings served by the actual local host. */
import { chromium } from '../.cache/visual-qa/node_modules/playwright/index.mjs'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
const directory = resolve('.cache/qq-live-' + Date.now()); mkdirSync(directory, { recursive: true })
const base = 'http://127.0.0.1:4178', hash = value => createHash('sha256').update(value).digest('hex')
const response = await fetch(base + '/local-ui.js'), served = Buffer.from(await response.arrayBuffer())
assert.equal(response.status, 200)
assert.equal(hash(served), hash(readFileSync(resolve(process.env.CLUSTER_BUILD_DIR ?? '.cache/qq-build/app', 'local-ui.js'))))
const status = await fetch(base + '/orchestrator/api/qq-bot', { headers: { 'x-orchestrator-request': '1' } }).then(response => response.json())
assert.ok(['disabled', 'connected', 'connecting', 'reconnecting'].includes(status.connection))
const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true })
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  const errors = []; page.on('pageerror', error => errors.push(String(error)))
  await page.route('**/agent-profiles/*/models*', route => route.fulfill({ json: { agent_id: 'orchestrator', version: 0, runtime: 'codex_app_server', configured_model: '', current_model: '', models: [], default_model: '', status: 'unsupported', detail: 'read-only UI acceptance' } }))
  await page.goto(base)
  let legacy_history
  if (status.binding?.target?.kind === 'chat') {
    const target = status.binding.target
    const original = await fetch(base + '/orchestrator/api/conversations/' + target.id, { headers: { 'x-orchestrator-request': '1' } }).then(response => response.json())
    await page.getByRole('button', { name: '打开对话：' + target.title, exact: true }).click()
    await page.locator('.fc-chat-log li').first().waitFor()
    const messages = original.messages.filter(message => message.qq)
    await page.waitForFunction(seqs => seqs.every(seq => Array.from(document.querySelectorAll('.fc-chat-log li .fc-chat-source small')).some(node => node.textContent === '对话原文 #' + seq)), messages.map(message => message.seq))
    const sources = await page.locator('.fc-chat-log li .fc-chat-source small').allTextContents()
    const ids = new Set(messages.map(message => message.id))
    const copies = sources.filter(source => /chat-(?:user|reply):/.test(source) && [...ids].some(id => source.includes(id)))
    assert.deepEqual(copies, [], 'QQ originals must not also render as memory-index copies')
    const originals = sources.filter(source => messages.some(message => source === '对话原文 #' + message.seq))
    assert.equal(originals.length, messages.reduce((n, message) => n + 1 + (message.reply || message.error ? 1 : 0), 0))
    legacy_history = { checked: true, qq_messages: ids.size, rendered_originals: originals.length, duplicate_index_copies: copies.length }
    await page.screenshot({ path: join(directory, 'chat-live.png'), fullPage: true })
  }
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: 'QQ 机器人', exact: true }).click()
  await page.getByRole('dialog', { name: 'QQ 机器人', exact: true }).getByRole('heading', { name: 'QQ 机器人', exact: true }).waitFor()
  await page.getByLabel('QQ AppID', { exact: true }).scrollIntoViewIfNeeded()
  assert.equal(await page.getByLabel('QQ AppSecret', { exact: true }).inputValue(), '')
  assert.equal(await page.getByLabel('启用 QQ 机器人', { exact: true }).isChecked(), status.config.enabled)
  await page.screenshot({ path: join(directory, 'settings-live.png'), fullPage: true })
  assert.deepEqual(errors, [])
  const result = { passed: true, read_only: true, directory, served_ui_sha256: hash(served), connection: status.connection,
    integration_enabled: status.config.enabled, real_qq_account: false, legacy_history, capabilities: status.capabilities }
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result))
} finally { await browser.close() }
