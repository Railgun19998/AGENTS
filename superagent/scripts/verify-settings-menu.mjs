/** Browser checks for the local settings menu. Serve only verified assets and isolated, in-memory responses. */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readVerifiedBuild } from './build-manifest.ts'
import { defaultAuxiliary } from '../src/cluster/auxiliary-model.ts'
import { DEFAULT_COLLABORATION_SETTINGS } from '../src/cluster/collaboration-limits.ts'
import pkg from '../package.json' with { type: 'json' }

const files = readVerifiedBuild('.', resolve(process.env.CLUSTER_BUILD_DIR ?? '.local-cluster/app'), pkg.version)
const { chromium } = await import(pathToFileURL(resolve(process.env.QA_PLAYWRIGHT ?? '.cache/visual-qa/node_modules/playwright/index.mjs')).href)
const dir = mkdtempSync(resolve('.cache/ui-settings-menu-'))
const origin = 'https://settings.invalid'
const browser = await chromium.launch({ executablePath: process.env.QA_EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  headless: true, args: ['--disable-background-networking', '--disable-component-update'] })
const page = await browser.newPage({ viewport: { width: 1366, height: 900 }, serviceWorkers: 'block', reducedMotion: 'reduce' })
const errors = [], requests = []
const harness = { version: 2, proxy: { mode: 'environment', url: '', no_proxy: '' }, lan_port: 4179, permission_mode: 'ask' }
const data = {
  'agent-avatars': { items: {} },
  'agent-profiles/orchestrator/models': { models: [], default_model: '', status: 'available', detail: '' },
  'harness-settings': harness,
  'app-update': { current_version: pkg.version, repo: 'Railgun19998/AGENTS', phase: 'idle', supported: true, config: { version: 1, mirror_url: '' } },
  'auxiliary-settings': defaultAuxiliary(),
  'runtime-residency': { version: 0, source: 'default', idle_seconds: 900, idle_limit: 4 },
  'collaboration-settings': DEFAULT_COLLABORATION_SETTINGS,
  'attachment-drafts': { items: [{ id: 'example', name: '项目研究报告.pdf', bytes: 12550, created_at: new Date().toISOString() }], total: 1, next_offset: null },
  'qq-bot': { config: { enabled: false, app_id: '', sandbox: false, version: 1 }, connection: 'disabled', capabilities: {}, deliveries: [], records: [] },
  conversations: { items: [] },
}
const by = (role, name) => page.getByRole(role, { name, exact: true })
const button = name => by('button', name)
const shot = name => page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' })
page.setDefaultTimeout(5000)
page.on('pageerror', error => errors.push(error.stack ?? String(error)))
try {
  await page.route('**/*', route => {
    const request = route.request(), url = new URL(request.url())
    if (url.origin !== origin || request.method() !== 'GET') {
      errors.push('Unexpected request: ' + request.method() + ' ' + url.pathname)
      return route.abort()
    }
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body:
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<body><div id="root"></div><script type="module" src="/local-ui.js"></script></body></html>' })
    const asset = files.get(url.pathname.slice(1))
    if (asset) return route.fulfill({ contentType: 'text/javascript', body: asset })
    const path = url.pathname.slice('/orchestrator/api/'.length)
    requests.push(path)
    return route.fulfill({ json: data[path] ?? [] })
  })
  await page.goto(origin)
  await button('设置').click()
  await page.locator('.fc-setting-value').getByText('4179').waitFor()
  assert.equal(await page.locator('.fc-setting').count(), 10)
  assert.equal(await page.locator('main form').count(), 0)
  assert(!requests.includes('qq-bot') && !requests.includes('attachment-drafts') && !requests.includes('collaboration-settings'))
  const search = by('searchbox', '搜索设置')
  await search.fill('不匹配')
  await button('清空搜索').click()
  await search.fill('端口')
  assert.equal(await page.locator('.fc-setting').count(), 1)
  await button('局域网通信').click()
  await page.locator('input[type="number"]').fill('45321')
  await page.keyboard.press('Escape')
  await button('继续编辑').click()
  assert.equal(await page.locator('input[type="number"]').inputValue(), '45321')
  await page.locator('.fc-settings-dialog .dt-modal-close').click()
  await button('放弃修改').click()
  assert.equal(await search.inputValue(), '端口')
  await search.fill('')
  const items = await page.locator('.fc-setting').evaluateAll(list => list.map(el => [el.dataset.setting, el.getAttribute('aria-label')]))
  let checks = 0
  for (const [width, height, colorScheme] of [[1366, 900, 'light'], [1280, 720, 'dark'], [390, 844, 'light'], [320, 680, 'dark']]) {
    await page.setViewportSize({ width, height })
    await page.emulateMedia({ colorScheme })
    await page.waitForFunction(value => document.documentElement.dataset.clusterTheme === value, colorScheme)
    await page.locator('.fc-settings').evaluate(el => el.parentElement.scrollTop = 0)
    await page.mouse.move(0, 0)
    await shot('menu-' + width)
    assert(await page.locator('.fc-settings').evaluate(el => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth))
    for (const [id, label] of items) {
      const entry = button(label), dialog = by('dialog', label)
      await entry.click()
      await dialog.waitFor()
      if (id === 'auxiliary') await by('combobox', '默认辅助模型接口').waitFor()
      if (id === 'collaboration') await by('spinbutton', '全局并发上限').waitFor()
      if (id === 'qq') await by('button', '保存 QQ 配置').waitFor()
      if (id === 'attachments') await by('button', '移除副本 项目研究报告.pdf').waitFor()
      if (id === 'update') await button('检查更新').waitFor()
      await shot(id + '-' + width)
      assert(await dialog.evaluate(el => {
        const box = el.getBoundingClientRect(), body = el.querySelector('.dt-modal-body')
        return box.left >= 0 && box.top >= 0 && box.right <= innerWidth + 1 && box.bottom <= innerHeight + 1 && body.scrollWidth <= body.clientWidth + 1
      }), label + ' overflows at ' + width)
      if (id === 'collaboration') {
        const preview = dialog.locator('.fc-collab-result')
        const editor = await dialog.locator('fieldset').boundingBox(), simulation = await dialog.locator('aside').boundingBox()
        assert(width >= 800 ? simulation.x >= editor.x + editor.width : simulation.y >= editor.y + editor.height)
        assert.match(await preview.textContent(), /可立即启动 5 个工作项/)
        await by('spinbutton', '单任务并发上限').fill('2')
        assert.match(await preview.textContent(), /可立即启动 2 个工作项/)
        await button('成员问答').click()
        await by('spinbutton', '每次执行最多提问').fill('0')
        assert.match(await preview.textContent(), /已关闭主动提问/)
        await by('spinbutton', '单问等待时间').fill('14')
        assert(await button('保存设置').isDisabled())
        assert.match(await preview.textContent(), /等待有效设置/)
        await button('撤销修改').click()
        assert.equal(await by('spinbutton', '单问等待时间').inputValue(), '90')
        await preview.scrollIntoViewIfNeeded()
        await shot('collaboration-peer-' + width)
      }
      if (id === 'proxy') {
        await by('combobox', '代理方式').click()
        await page.keyboard.press('Escape')
        assert(await dialog.isVisible())
      }
      if (id === 'attachments') {
        await button('移除副本 项目研究报告.pdf').click()
        await button('保留').click()
        assert(await dialog.isVisible())
      }
      if (id === 'theme' || id === 'update' || id === 'qq') {
        await page.keyboard.press('Shift+Tab')
        await page.keyboard.press('Tab')
        assert(await dialog.locator('.dt-modal-close').evaluate(el => document.activeElement === el), id + ' tab focus')
      }
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      assert(await entry.evaluate(el => document.activeElement === el), id + ' return focus')
      checks++
    }
  }
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ checks, dir }))
} catch (error) {
  await shot('failure')
  console.error(dir, errors)
  throw error
} finally { await browser.close() }
