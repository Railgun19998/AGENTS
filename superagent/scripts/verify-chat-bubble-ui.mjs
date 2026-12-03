/** Real renderer and HTTP fixture; no model, QQ or user-data writes. */
import { chromium } from '../.cache/visual-qa/node_modules/playwright/index.mjs'
import { spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'
import { clusterHost } from '../tests/fixtures/cluster.ts'
const directory = resolve('.cache/input-output-upgrade/bubbles-' + Date.now()); mkdirSync(directory, { recursive: true })
const h = clusterHost({ run: async () => { throw Error('No model allowed') } })
const id = crypto.randomUUID(), at = new Date().toISOString(), title = '气泡自适应验收'
const replies = [
  { reply: '你好！' },
  { reply: '这是用于检查自动换行的长正文。'.repeat(40) },
  { reply: '代码示例\n```text\n' + 'long_identifier_'.repeat(70) + '\n```' },
  { reply: '图表保留可读宽度', blocks: [{ type: 'chart', title: '受控数据', chart_type: 'line', labels: ['A', 'B'], series: [{ name: '数据', values: [0, 2] }] }] },
]
h.store.set('master-chat:' + id, { id, owner: 'local-owner', title, custom_title: true, created_at: at, updated_at: at, next_seq: replies.length })
replies.forEach((reply, i) => h.store.set(`master-chat-message:${id}:fixture-${i}`, { id: `fixture-${i}`, conversation_id: id, seq: i + 1, revision: i + 1, text: '合成输入 ' + (i + 1), attachment_ids: [], state: 'replied', created_at: at, replied_at: at, ...reply }))
h.store.set('master-chat-revision:' + id, replies.length); h.store.set('master-chat-memory-index:' + id, replies.length)
const port = 4196, child = spawn(process.execPath, [resolve('.cache/input-output-upgrade/bubble/app/local-host.js')], { env: { ...process.env, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: join(directory, 'host-data') }, windowsHide: true, stdio: 'ignore' })
let browser
const evidence = { directory, synthetic_messages: true, checks: [] }
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/`)).ok) break } catch {} await new Promise(resolve => setTimeout(resolve, 100)) }
  browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true })
  const page = await browser.newPage()
  await page.route('**/orchestrator/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), headers = request.headers()
    delete headers.host; delete headers.origin; delete headers.referer
    const response = await h.request(request.method(), url.pathname + url.search, request.postData() || undefined, headers)
    await route.fulfill({ status: response.status, json: response.body })
  })
  await page.goto(`http://127.0.0.1:${port}/`); await page.getByRole('button', { name: '打开对话：' + title, exact: true }).click()
  await page.getByText('你好！', { exact: true }).waitFor()
  for (const width of [1197, 390, 320]) for (const theme of ['light', 'dark']) {
    await page.setViewportSize({ width, height: 888 }); await page.emulateMedia({ colorScheme: theme })
    const metrics = await page.evaluate(() => {
      const bodies = [...document.querySelectorAll('.fc-chat-log > :not(.is-user) article > .fc-message-body')]
      return { page: document.documentElement.scrollWidth, viewport: innerWidth, bubbles: bodies.map(body => ({ text: body.textContent.slice(0, 20), width: body.getBoundingClientRect().width, article: body.parentElement.getBoundingClientRect().width, chart: !!body.querySelector('.dt-chart') })) }
    })
    assert.equal(metrics.bubbles.length, 4); assert.ok(metrics.page <= metrics.viewport + 1, JSON.stringify(metrics))
    assert.ok(metrics.bubbles[0].width < 150 && metrics.bubbles[0].width < metrics.bubbles[0].article - 20, JSON.stringify(metrics))
    assert.ok(metrics.bubbles[1].width > metrics.bubbles[0].width + 30, JSON.stringify(metrics))
    for (const bubble of metrics.bubbles) assert.ok(bubble.width <= bubble.article + 1, JSON.stringify(metrics))
    assert.ok(metrics.bubbles[3].width >= metrics.bubbles[3].article - 1, JSON.stringify(metrics))
    await page.getByText('你好！', { exact: true }).scrollIntoViewIfNeeded(); await page.screenshot({ path: join(directory, `greeting-${width}-${theme}.png`) })
    await page.locator('.dt-chart').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(directory, `content-${width}-${theme}.png`) })
    evidence.checks.push({ width, theme, ...metrics })
  }
  evidence.passed = true
} catch (error) { evidence.passed = false; evidence.error = String(error); process.exitCode = 1 }
finally { await browser?.close(); child.kill(); h.close(); writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2)); console.log(JSON.stringify(evidence)) }
