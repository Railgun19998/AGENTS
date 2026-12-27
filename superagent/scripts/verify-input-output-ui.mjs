/** Isolated browser/HTTP checks. All model replies are controlled; no QQ messages are sent. */
import { chromium } from '../.cache/visual-qa/node_modules/playwright/index.mjs'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'
import { clusterHost } from '../tests/fixtures/cluster.ts'
const directory = resolve('.cache/input-output-upgrade/ui-' + Date.now()); mkdirSync(directory, { recursive: true })
let release, live
const gate = new Promise(yes => { release = yes })
const h = clusterHost({ supportsSteering: true, run: async (_role, input, _schema, _signal, _config, _session, observe) => {
  if (JSON.parse(input).goal === '原任务继续运行') {
    live = { thread_id: 'synthetic', turn_id: 'turn', delivery: 'native', steer: async () => ({ state: 'delivered', code: 'runtime_accepted', message: 'Synthetic acceptance' }) }
    observe?.(live); await gate
  }
  return { output: { title: '关联历史去重验收', reply: '合成最终答复' }, thread_id: 'synthetic', turn_id: 'turn' }
} })
const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
const task = h.engine.createTaskGroup({ title: '关联历史去重验收', goal: 'synthetic' }, identity()).task
task.mode = 'agent'; task.stage = 'replied'; h.store.cluster.groups.save(task)
const at = new Date().toISOString(), id = task.id
h.store.set('master-chat:' + id, { id, owner: 'local-owner', title: '关联历史去重验收', history_task_id: id, created_at: at, updated_at: at, next_seq: 0 })
h.orchestrator.conversations.send(id, { text: '原任务继续运行' }, identity())
for (let i = 0; i < 30 && !live; i++) await new Promise(yes => setTimeout(yes, 30))
assert.ok(live)
const port = 4194
const child = spawn(process.execPath, [resolve(process.env.INPUT_OUTPUT_BUILD ?? '.cache/input-output-upgrade/phase1/app', 'local-host.js')], {
  env: { ...process.env, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: join(directory, 'host-data') }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
})
child.stdout.resume(); child.stderr.resume()
let browser, page
const evidence = { directory, synthetic_model: true, checks: [] }
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break } catch {} await new Promise(yes => setTimeout(yes, 200)) }
  browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true })
  page = await browser.newPage({ viewport: { width: 1197, height: 888 } })
  await page.route('**/orchestrator/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), headers = request.headers()
    delete headers.host; delete headers.origin; delete headers.referer
    const response = await h.request(request.method(), url.pathname + url.search, request.postData() || undefined, headers)
    await route.fulfill({ status: response.status, json: response.body })
  })
  await page.goto(`http://127.0.0.1:${port}/`)
  const data = Array.from({ length: 20 }, (_, i) => ({ name: `csv-${i}.csv`, mimeType: 'text/csv', buffer: Buffer.from(`value\n${i}`) }))
  await page.locator('input[type=file][multiple]').setInputFiles(data)
  await page.waitForFunction(() => document.querySelectorAll('.fc-attachment-picker li').length === 20 && !document.body.textContent.includes('上传 / 解析中'))
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM cluster_attachment').get().n, 20)
  evidence.checks.push('twenty_saved')
  await page.locator('input[type=file][multiple]').setInputFiles({ name: 'continued.txt', mimeType: 'text/plain', buffer: Buffer.from('continue selecting') })
  await page.waitForFunction(() => document.querySelectorAll('.fc-attachment-picker li').length === 21 && !document.body.textContent.includes('上传 / 解析中'))
  evidence.checks.push('continued_selection_saved')
  await page.screenshot({ path: join(directory, 'uploads.png'), fullPage: true })
  await page.getByText('关联历史去重验收', { exact: true }).first().click()
  const followup = page.getByRole('button', { name: '跟进消息处理方式', exact: true })
  await followup.click(); await page.getByRole('menuitemradio', { name: '排队', exact: true }).click()
  assert.equal(await page.locator('.fc-followup-control > span').innerText(), '排队')
  await followup.press('ArrowDown'); await page.getByRole('menuitemradio', { name: '自动引导', exact: true }).press('Home')
  await page.keyboard.press('Enter'); assert.equal(await page.locator('.fc-followup-control > span').innerText(), '引导')
  assert.equal(await followup.getAttribute('title'), '自动引导')
  assert.equal(await followup.evaluate(node => node === document.activeElement), true)
  await followup.click(); await page.keyboard.press('Escape'); assert.equal(await followup.getAttribute('aria-expanded'), 'false')
  await followup.click(); await page.locator('textarea').last().click(); assert.equal(await followup.getAttribute('aria-expanded'), 'false')
  evidence.checks.push('followup_custom_menu_modes_keyboard_escape_and_outside_close')
  const input = page.locator('textarea').last(), text = 'now 说一句你好，验证唯一消息'
  await input.fill(text); await input.press('Enter')
  await page.waitForFunction(text => [...document.querySelectorAll('.fc-message-status')].some(node => /运行时|送达/.test(node.textContent)) && [...document.querySelectorAll('.fc-message-body')].filter(node => node.textContent === text).length === 1, text)
  await page.waitForTimeout(1300)
  assert.equal(await page.locator('.fc-message-body').filter({ hasText: text }).count(), 1)
  evidence.checks.push('one_steer_bubble_after_receipt_and_memory_index')
  for (const viewport of [{ width: 1197, height: 888 }, { width: 390, height: 844 }, { width: 320, height: 844 }]) {
    await page.setViewportSize(viewport)
    assert.equal(await page.locator('.fc-message-body').filter({ hasText: text }).count(), 1)
    const metrics = await page.evaluate(() => ({ width: innerWidth, page: document.documentElement.scrollWidth }))
    assert.ok(metrics.page <= metrics.width + 1, JSON.stringify(metrics))
    await page.screenshot({ path: join(directory, `steer-${viewport.width}.png`), fullPage: true })
    const chip = page.locator('.fc-followup-control')
    const style = await chip.evaluate(node => { const s = getComputedStyle(node); return { radius: s.borderRadius, border: s.borderTopWidth, width: node.getBoundingClientRect().width, height: node.getBoundingClientRect().height } })
    assert.equal(style.radius, '18px'); assert.equal(style.border, '0px'); assert.ok(style.width < 140 && style.height <= 40, JSON.stringify(style))
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme }); await followup.click()
      const menu = page.getByRole('menu', { name: '选择跟进方式', exact: true }), bounds = await menu.boundingBox(), anchor = await chip.boundingBox()
      assert.ok(bounds.x >= 11 && bounds.x + bounds.width <= viewport.width - 11 && bounds.y >= 0 && bounds.y + bounds.height < anchor.y, JSON.stringify({ bounds, anchor }))
      const left = Math.max(0, Math.floor(Math.min(bounds.x, anchor.x) - 6)), top = Math.max(0, Math.floor(bounds.y - 6))
      const right = Math.min(viewport.width, Math.ceil(Math.max(bounds.x + bounds.width, anchor.x + anchor.width) + 6)), bottom = Math.ceil(anchor.y + anchor.height + 6)
      await page.screenshot({ path: join(directory, `followup-open-${viewport.width}-${theme}.png`), clip: { x: left, y: top, width: right - left, height: bottom - top } })
      await page.keyboard.press('Escape')
    }
    await page.emulateMedia({ colorScheme: 'light' })
  }
  release(); await page.waitForTimeout(200)
  await page.setViewportSize({ width: 1197, height: 888 }); await page.reload(); await page.getByText('关联历史去重验收', { exact: true }).first().click()
  await page.waitForFunction(text => [...document.querySelectorAll('.fc-message-body')].filter(node => node.textContent === text).length === 1, text)
  evidence.checks.push('one_steer_bubble_after_reopen')
  evidence.passed = true
} catch (error) {
  evidence.passed = false; evidence.error = String(error); process.exitCode = 1
  if (page) { await page.screenshot({ path: join(directory, 'failure.png'), fullPage: true }); writeFileSync(join(directory, 'page.txt'), await page.locator('body').innerText()) }
} finally {
  release(); await new Promise(yes => setTimeout(yes, 100)); await browser?.close(); child.kill(); h.close()
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2)); console.log(JSON.stringify(evidence))
}
