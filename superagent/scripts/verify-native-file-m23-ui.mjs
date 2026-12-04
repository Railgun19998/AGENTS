/** Read-only checks against the actual served frontend; no task, upload or chat is submitted. */
import assert from 'node:assert/strict'
import { chromium } from '../.cache/visual-qa/node_modules/playwright/index.mjs'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
const directory = resolve('.cache/native-file-m23-formal-ui'); mkdirSync(directory, { recursive: true })
const expected = JSON.parse(readFileSync('.cache/input-output-upgrade/native-file-m23-before.json', 'utf8')).candidate['local-ui.js']
const browser = await chromium.launch({ executablePath: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true })
const evidence = { at: new Date().toISOString(), production_read_only: true, widths: [], errors: [] }
try {
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 960 } })
    page.on('pageerror', error => evidence.errors.push(String(error)))
    const response = await page.goto('http://127.0.0.1:4178/', { waitUntil: 'networkidle' }); assert.equal(response.status(), 200)
    assert.equal(await page.title(), 'AGENTS')
    const body = await page.locator('body').innerText(); assert.ok(body.includes('AGENTS'))
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1); assert.equal(overflow, false)
    await page.screenshot({ path: join(directory, `served-${width}.png`), fullPage: true })
    const script = await page.request.get('http://127.0.0.1:4178/local-ui.js'), bytes = await script.body()
    assert.equal(createHash('sha256').update(bytes).digest('hex'), expected)
    assert.ok(bytes.toString().includes('规划与任务讨论默认只读查看项目'))
    evidence.widths.push({ width, horizontal_overflow: overflow, frontend_matches: true }); await page.close()
  }
  assert.deepEqual(evidence.errors, []); evidence.passed = true
  writeFileSync(join(directory, 'result.json'), JSON.stringify(evidence, null, 2)); console.log(JSON.stringify(evidence))
} finally { await browser.close() }
