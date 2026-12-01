/** Built UI and real local HTTP/SQLite; synthetic workers, isolated Edge and no normal user tabs. */
import { chromium } from '../.cache/visual-qa/node_modules/playwright/index.mjs'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'
import { deliveryHost } from '../tests/fixtures/task-delivery.ts'

const directory = resolve('.cache/task-delivery-ui-' + Date.now()); mkdirSync(directory, { recursive: true })
const h = deliveryHost({ run: async (role, text, _schema, _signal, _configuration, session) => {
  if (role !== 'verifier') {
    writeFileSync(join(session.directory, 'result.json'), '{"Strength":0,"untested":null}')
    return { thread_id: 'producer', turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '实际结果已生成',
      delivery: { files: [{ path: 'result.json', name: '试验结果.json' }], checks: [] } } }
  }
  return { thread_id: 'verifier', turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '独立验收已通过',
    delivery: { files: [], checks: JSON.parse(text).delivery_candidates.map(artifact => ({ artifact_id: artifact.id, sha256: artifact.sha256,
      status: 'passed', method: '独立核对 JSON 数值与缺失值', evidence: '实测零值为 0，未测试保持 null；本界面使用合成验收证据。' })) } } }
} })
h.effects.start()
const taskIds = []
for (const title of ['交付确认验收', '交付退回验收']) {
  const start = h.prepare(); await h.effects.idle('launch')
  const group = h.store.cluster.groups.get(start.task.id); group.title = title; h.store.cluster.groups.save(group)
  assert.equal(group.stage, 'awaiting_delivery_approval'); taskIds.push(group.id)
  const id = crypto.randomUUID(), at = new Date().toISOString()
  h.store.set('master-chat:' + id, { id, owner: 'local-owner', title, task_id: group.id, created_at: at, updated_at: at, next_seq: 1 })
}
await h.effects.drain(); h.store.db.prepare('DELETE FROM effect').run()
const port = 4198, service = spawn(process.execPath, [resolve('.cache/delivery-build/app/local-host.js')], {
  env: { ...process.env, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: h.directory }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
service.stdout.resume(); service.stderr.resume()
let browser
const evidence = { directory, synthetic_workers: true, checks: [], page_errors: [] }
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break } catch {} await new Promise(resolve => setTimeout(resolve, 200)) }
  browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true })
  const page = await browser.newPage({ viewport: { width: 1197, height: 888 } })
  page.on('pageerror', error => evidence.page_errors.push(String(error)))
  await page.goto(`http://127.0.0.1:${port}/`)
  await page.getByRole('button', { name: '交付测试 · 任务中心', exact: true }).click()
  await page.locator('.fc-task-list button.fc-task-open').filter({ hasText: '交付确认验收' }).click()
  await page.getByRole('button', { name: '审阅并确认交付', exact: true }).waitFor()
  for (const viewport of [{ width: 1197, height: 888 }, { width: 390, height: 844 }, { width: 320, height: 740 }]) {
    await page.setViewportSize(viewport)
    await page.getByRole('button', { name: '审阅并确认交付', exact: true }).click()
    const modal = page.getByRole('dialog', { name: '确认正式交付', exact: true }); await modal.waitFor()
    assert((await modal.innerText()).includes('试验结果.json'))
    const metrics = await page.evaluate(() => ({ width: innerWidth, document_width: document.documentElement.scrollWidth,
      dialog_width: document.querySelector('[role="dialog"]').getBoundingClientRect().width }))
    assert(metrics.document_width <= viewport.width + 1, JSON.stringify(metrics))
    assert(metrics.dialog_width <= viewport.width, JSON.stringify(metrics))
    evidence.checks.push({ viewport, metrics }); await page.screenshot({ path: join(directory, `delivery-review-${viewport.width}.png`), fullPage: true })
    await modal.getByRole('button', { name: '返回', exact: true }).first().click()
  }
  await page.setViewportSize({ width: 1197, height: 888 })
  const result = h.engine.taskGroup(taskIds[0], 'local-owner').delivery.artifacts[0]
  const fileResponse = await page.request.get(`http://127.0.0.1:${port}/orchestrator/api/task-groups/${taskIds[0]}/results/${result.id}/download`, { headers: { 'x-orchestrator-request': '1' } })
  assert.equal(fileResponse.status(), 200); assert.deepEqual(JSON.parse(await fileResponse.text()), { Strength: 0, untested: null })
  await page.getByRole('button', { name: '预览', exact: true }).first().click()
  const frame = page.frameLocator('iframe[title="试验结果.json"]'); await frame.getByText(/Strength/).waitFor()
  await page.screenshot({ path: join(directory, 'delivery-preview.png'), fullPage: true })
  await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()
  await page.getByRole('button', { name: '审阅并确认交付', exact: true }).click()
  await page.getByRole('button', { name: '确认交付并完成任务', exact: true }).click()
  await page.getByText('你已确认以下成果版本。', { exact: true }).waitFor()
  assert.equal(h.store.cluster.groups.get(taskIds[0]).stage, 'completed')
  await page.screenshot({ path: join(directory, 'delivery-completed.png'), fullPage: true })
  await page.getByRole('button', { name: '打开对话：交付退回验收', exact: true }).click()
  const request = page.getByRole('dialog', { name: '总控请求确认正式交付', exact: true }); await request.waitFor()
  assert((await request.innerText()).includes('试验结果.json'))
  await request.getByRole('button', { name: '退回修改', exact: true }).click()
  await page.getByRole('button', { name: '交给总控安排返工或补充验收', exact: true }).waitFor()
  assert.equal(h.store.cluster.groups.get(taskIds[1]).stage, 'verifying')
  await page.screenshot({ path: join(directory, 'delivery-rejected-chat.png'), fullPage: true })
  assert.deepEqual(evidence.page_errors, [])
  evidence.passed = true
  console.log(JSON.stringify({ passed: true, directory, viewport_checks: evidence.checks.length, download: true, preview: true, task_confirmation: true, chat_rejection: true }))
} catch (error) {
  if (browser) await browser.contexts()[0]?.pages()[0]?.screenshot({ path: join(directory, 'failure.png'), fullPage: true }).catch(() => {})
  evidence.passed = false; evidence.error = String(error); console.log(JSON.stringify({ passed: false, directory, error: String(error) })); process.exitCode = 1
} finally {
  await browser?.close(); service.kill(); await new Promise(resolve => { if (service.exitCode !== null) resolve(); else service.once('close', resolve) })
  await h.close(); writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2))
  writeFileSync('.cache/task-delivery-ui-evidence.json', JSON.stringify(evidence, null, 2))
}
