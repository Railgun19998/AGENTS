/** Built-UI checks with synthetic history and intercepted sends; no real account/model requests. */
import { chromium } from '../.cache/visual-qa/node_modules/playwright/index.mjs'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Store } from '../src/app/store.ts'

const directory = resolve('.cache/attachment-chat-ui-' + Date.now()), data = join(directory, 'data'), port = 4223
mkdirSync(data, { recursive: true })
const store = new Store(join(data, 'orchestrator.sqlite')), id = randomUUID(), at = new Date().toISOString(), messageId = randomUUID()
store.set('master-chat:' + id, { id, owner: 'local-owner', title: '附件与引导验收', created_at: at, updated_at: at, next_seq: 1 })
store.set('master-chat-message:' + id + ':' + messageId, { id: messageId, seq: 1, conversation_id: id, text: '正在进行的合成任务',
  attachment_ids: [], created_at: at, state: 'replied', reply: '合成记录，不调用真实模型。' })
const refs = []
for (let i = 1; i <= 10; i++) {
  const ref = await store.cluster.attachments.save({ name: `资料-${i}.txt`, data: Buffer.from('原始资料 ' + i).toString('base64') }, 'local-owner')
  store.cluster.attachments.bind([ref.id], id, 'local-owner'); refs.push(ref)
}
store.close()
const child = spawn(process.execPath, [resolve(process.env.CLUSTER_BUILD_DIR ?? '.cache/attachment-chat-build/app', 'local-host.js')], {
  cwd: resolve('.'), env: { ...process.env, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: data }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
})
let diagnostics = '', browser
child.stdout.resume(); child.stderr.on('data', bytes => { diagnostics += String(bytes) })
const evidence = { directory, isolated: true, real_qq_account: false, real_model: false, checks: [] }
try {
  let ready = false
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) { ready = true; break } } catch {} await new Promise(yes => setTimeout(yes, 250)) }
  assert.ok(ready, diagnostics)
  browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true })
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } }), errors = [], sends = []
  page.on('pageerror', error => errors.push(String(error)))
  await page.route('**/agent-profiles/*/models*', route => route.fulfill({ json: { agent_id: 'orchestrator', version: 0, runtime: 'codex_app_server',
    configured_model: '', current_model: '', models: [], default_model: '', status: 'unsupported', detail: 'isolated' } }))
  await page.route(`**/conversations/${id}*`, async route => {
    if (route.request().method() !== 'GET' || new URL(route.request().url()).pathname !== `/orchestrator/api/conversations/${id}`) return route.continue()
    const response = await route.fetch(), value = await response.json()
    if (value.messages[0]) value.messages[0].state = 'running'
    value.guidance = { targets: [{ id: 'synthetic-live', agent_id: 'orchestrator', label: '总控', available: true, reason: '', runtime: 'antigravity_cli', delivery: 'native' }], receipts: [] }
    await route.fulfill({ response, json: value })
  })
  await page.route(`**/conversations/${id}/messages`, async route => {
    if (route.request().method() !== 'POST') return route.continue()
    const input = route.request().postDataJSON(); sends.push(input)
    await route.fulfill({ json: { conversation: { id, title: '附件与引导验收' }, messages: [{ id: randomUUID(), conversation_id: id,
      seq: 2, state: 'queued', text: input.text, attachment_ids: [], created_at: at }] } })
  })
  await page.goto(`http://127.0.0.1:${port}/`)
  await page.getByRole('button', { name: '打开对话：附件与引导验收' }).click()
  await page.getByLabel('跟进消息处理方式').waitFor()
  assert.equal(await page.getByLabel('跟进消息处理方式').inputValue(), 'auto')
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 900 })
    const files = page.getByRole('button', { name: '对话文件（10）', exact: true })
    await files.click(); await page.getByRole('button', { name: '引用附件', exact: true }).first().waitFor()
    const metrics = await page.evaluate(() => ({ viewport: innerWidth, page: document.documentElement.scrollWidth }))
    assert.ok(metrics.page <= metrics.viewport + 1, JSON.stringify(metrics))
    await page.screenshot({ path: join(directory, `attachments-${width}.png`), fullPage: true })
    evidence.checks.push({ kind: 'attachments_layout', width, metrics })
    if (width === 320) await page.getByRole('button', { name: '引用附件', exact: true }).first().click()
    await page.getByRole('button', { name: '关闭附件列表', exact: true }).click()
  }
  await page.getByLabel('本条引用附件').waitFor()
  await page.getByLabel('跟进消息处理方式').selectOption('queue')
  await page.getByLabel('给总控的指令').fill('请核对本条引用附件。')
  await page.getByRole('button', { name: '发送指令', exact: true }).click()
  await page.waitForTimeout(150)
  assert.equal(sends.length, 1); assert.equal(sends[0].delivery, 'queue')
  assert.deepEqual(sends[0].reference_attachment_ids, [refs[0].id]); assert.equal(sends[0].attachment_ids, undefined)
  evidence.checks.push({ kind: 'explicit_reference_and_queue', original_id_preserved: true, uploaded_again: false })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: 'QQ 机器人', exact: true }).click()
  await page.getByRole('dialog', { name: 'QQ 机器人', exact: true }).getByText(/新建对话 \[名称\]/).waitFor()
  assert.deepEqual(errors, []); evidence.passed = true
} catch (error) { evidence.passed = false; evidence.error = String(error); process.exitCode = 1 }
finally {
  await browser?.close(); child.kill()
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2))
  console.log(JSON.stringify({ passed: evidence.passed, checks: evidence.checks, error: evidence.error, evidence: join(directory, 'evidence.json') }))
}
