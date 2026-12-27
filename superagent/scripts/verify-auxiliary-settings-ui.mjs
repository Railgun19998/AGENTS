/** Run with node --experimental-transform-types after a separate local build.
 * Chromium receives the verified UI bundle and the SQLite fixture's HTTP responses.
 * No installed host, account, updater, browser profile or live model is used. */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readVerifiedBuild } from './build-manifest.ts'
import { clusterHost } from '../tests/fixtures/cluster.ts'
import { auxiliaryService } from '../src/cluster/auxiliary.ts'
import pkg from '../package.json' with { type: 'json' }

const app = resolve(process.env.CLUSTER_BUILD_DIR ?? '')
assert.equal(basename(app), 'app')
const files = readVerifiedBuild('.', app, pkg.version)
const { chromium } = await import(pathToFileURL(resolve(process.env.QA_PLAYWRIGHT ?? '.cache/visual-qa/node_modules/playwright/index.mjs')).href)
const dir = mkdtempSync(resolve('.cache/ui-auxiliary-settings-'))
const host = clusterHost()
const origin = 'https://agents-auxiliary.invalid'
const command = () => ({ 'idempotency-key': crypto.randomUUID() })
const secret = 'fixture-' + crypto.randomUUID()
const errors = [], layouts = [], requests = [], saves = []
const longModel = 'extended-local-model-' + '0123456789'.repeat(8)
let browser, page, online = true, releaseTitle
const models = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json')
  if (!online) { res.statusCode = 503; res.end('{}'); return }
  const primary = req.url.startsWith('/a/')
  if (primary && req.headers.authorization !== 'Bearer ' + secret) { res.statusCode = 401; res.end('{}'); return }
  if (req.url.endsWith('/models')) {
    const data = primary ? [{ id: 'compact', supported_reasoning_efforts: ['off', 'low'] }, { id: 'memory' }, { id: longModel }]
      : [{ id: 'archive' }]
    res.end(JSON.stringify({ data })); return
  }
  if (!req.url.endsWith('/chat/completions')) { res.statusCode = 404; res.end('{}'); return }
  let body = ''
  for await (const chunk of req) body += chunk
  const request = JSON.parse(body)
  requests.push({ path: req.url, ...request })
  if (request.messages[1].content === '帮我检查界面布局') await new Promise(done => { releaseTitle = done })
  const usage = primary ? { prompt_tokens: 70, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 34 } } : undefined
  res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '核对版本信息' } }], usage }))
})
try {
  models.listen(0, '127.0.0.1')
  await once(models, 'listening')
  const base = 'http://127.0.0.1:' + models.address().port
  const saveRuntime = await host.request('PUT', 'runtime-profiles/local_api', { expected_version: 0,
    label: '本地工作站', path: base + '/a/v1', model: 'compact', api_key_env: '', api_key: secret }, command())
  assert.equal(saveRuntime.status, 200)
  const extra = await host.request('POST', 'runtime-profiles', { label: '记忆服务', path: base + '/b/v1', model: 'archive' }, command())
  assert.equal(extra.status, 200)
  browser = await chromium.launch({ executablePath: process.env.QA_EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    headless: true, args: ['--disable-background-networking', '--disable-component-update'] })
  page = await browser.newPage({ viewport: { width: 1366, height: 900 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => errors.push(String(error)))
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    if (url.origin !== origin) { errors.push('unexpected external browser request'); return route.abort() }
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body:
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<meta name="color-scheme" content="light dark"><body><div id="root"></div><script type="module" src="/local-ui.js"></script></body></html>' })
    if (url.pathname === '/local-ui.js' || url.pathname.startsWith('/visual-')) {
      return route.fulfill({ contentType: 'text/javascript', body: files.get(url.pathname.slice(1)) })
    }
    if (!url.pathname.startsWith('/orchestrator/api/')) return route.fulfill({ status: 404 })
    const path = url.pathname.slice('/orchestrator/api/'.length)
    if (path === 'provider-usage') return route.fulfill({ json: [] })
    if (path === 'app-update') return route.fulfill({ json: {
      supported: false, current_version: pkg.version, repo: 'offline', phase: 'idle', config: { mirror_url: '', version: 0 },
    } })
    const chat = request.method() === 'POST' && path === 'conversations' || request.method() === 'PUT' && /^conversations\/[a-f0-9-]+\/title$/.test(path)
    if (!chat && request.method() !== 'GET' && !(request.method() === 'PUT' && path === 'auxiliary-settings')
      || url.searchParams.has('refresh') && !['runtime-profiles/local_api/models', 'runtime-profiles/' + extra.body.id + '/models'].includes(path)) {
      errors.push('unexpected management request to ' + path)
      return route.abort()
    }
    if (request.method() === 'PUT' && !chat) saves.push(request.postDataJSON())
    const headers = request.headers()
    delete headers.host; delete headers.origin; delete headers.referer
    const result = await host.request(request.method(), url.pathname + url.search, request.postData() || undefined, headers)
    if (JSON.stringify(result.body).includes(secret)) { errors.push('credential in browser payload'); return route.abort() }
    return route.fulfill({ status: result.status, json: result.body })
  })
  const by = (role, name) => page.getByRole(role, { name, exact: true })
  const entry = by('button', '辅助模型')
  const dialog = by('dialog', '辅助模型')
  const settings = dialog.getByRole('region', { name: '辅助模型', exact: true })
  const combo = name => by('combobox', name)
  const scrollTo = async control => {
    await control.scrollIntoViewIfNeeded()
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  }
  const choose = async (name, value) => {
    await scrollTo(combo(name))
    await combo(name).click()
    await by('listbox', name).waitFor()
    await by('option', value).click()
  }
  const openSettings = async () => {
    await by('button', '设置').click()
    await entry.click()
    await dialog.waitFor()
    await combo('默认辅助模型接口').waitFor()
  }
  const button = by('button', '保存辅助模型设置')
  await page.goto(origin)
  await openSettings()
  assert.equal(await settings.locator('input[type=url],input[type=password]').count(), 0)
  assert.equal(await settings.getByRole('switch', { checked: true }).count(), 4)
  assert.equal(await settings.getByText(/仅翻译总控和子成员通过 AGY/).count(), 1)
  assert.equal(await settings.getByRole('group', { name: '适用模型' }).count(), 0)
  assert.equal(await by('switch', '允许云端回退').isChecked(), false)
  assert.equal(await by('spinbutton', '最大并发请求').inputValue(), '2')
  online = false
  await choose('默认辅助模型接口', '本地工作站')
  await settings.getByText(/模型目录读取失败/).waitFor()
  online = true
  await by('button', '刷新模型目录').click()
  await settings.getByText('已读取接口模型目录。', { exact: true }).waitFor()
  await choose('默认辅助模型', 'compact')
  await choose('思考摘要翻译思考强度', '关闭（off）')
  await choose('会话标题生成使用模型', '跟随总控模型')
  await settings.getByText(/总控当前使用/).waitFor()
  await choose('会话标题生成使用模型', '跟随默认辅助模型')
  await by('switch', '会话标题生成').click()
  assert.equal(await combo('会话标题生成使用模型').count(), 0)
  await by('switch', '会话标题生成').click()
  await choose('任务记忆整理使用模型', '指定 · 本地工作站')
  await choose('任务记忆整理指定模型', 'memory')
  assert.equal(await combo('任务记忆整理思考强度').isDisabled(), true)
  await choose('项目记忆整理使用模型', '指定 · 记忆服务')
  await choose('项目记忆整理指定模型', 'archive')
  await choose('目标语言', '繁體中文')
  await by('spinbutton', '最大并发请求').fill('3')
  await by('switch', '允许云端回退').click()
  await settings.getByText(/可能会发送至其他服务/).waitFor()
  assert.equal(await button.isDisabled(), true)
  await choose('回退模型接口', '记忆服务')
  assert.equal(await button.isDisabled(), true)
  await choose('回退模型', 'archive')
  await button.click()
  await settings.getByText(/辅助模型设置已保存/).waitFor()
  assert.equal(saves.length, 1)
  assert.doesNotMatch(JSON.stringify(saves), /api_key|https?:|agent_md|skills|warnings/)
  assert.deepEqual(saves[0].fallback_model, { runtime: extra.body.id, model: 'archive' })
  assert.equal(saves[0].max_concurrency, 3)
  await page.reload()
  await openSettings()
  // The persisted interface default is rendered before the four asynchronous catalogs resolve.
  const readyCatalogs = settings.getByText('已读取接口模型目录。', { exact: true })
  await readyCatalogs.nth(3).waitFor()
  assert.equal(await readyCatalogs.count(), 4)
  assert.equal(await combo('默认辅助模型').innerText(), 'compact')
  assert.equal(await combo('思考摘要翻译思考强度').innerText(), '关闭（off）')
  assert.equal(await combo('任务记忆整理指定模型').innerText(), 'memory')
  assert.equal(await combo('项目记忆整理指定模型').innerText(), 'archive')
  assert.equal(await combo('回退模型').innerText(), 'archive')
  assert.equal(await combo('目标语言').innerText(), '繁體中文')
  assert.equal(await by('spinbutton', '最大并发请求').inputValue(), '3')
  assert.equal(requests.length, 0)
  const service = auxiliaryService(host.store)
  for (const feature of ['translation', 'translation', 'title', 'task_memory', 'project_memory']) {
    const route = service.resolve(feature)
    assert([extra.body.id, 'local_api'].includes(route?.runtime))
    const output = await service.run(route, { input: 'Check version information.', scope: 'ui-fixture', signal: AbortSignal.timeout(3000) })
    assert.equal(output, '核对版本信息')
  }
  assert.deepEqual(requests.map(request => request.model), ['compact', 'compact', 'memory', 'archive'])
  assert.equal(requests[0].reasoning_effort, 'off')
  assert.equal(requests[3].path, '/b/v1/chat/completions')
  assert(requests.every(request => request.messages.length === 2 && !request.tools && !request.functions))
  await choose('任务记忆整理指定模型', longModel)
  for (const width of [1366, 390, 320]) {
    await page.setViewportSize({ width, height: 900 })
    for (const theme of ['light', 'dark']) {
      await page.emulateMedia({ colorScheme: theme })
      await page.waitForFunction(value => document.documentElement.dataset.clusterTheme === value, theme)
      await page.waitForFunction(() => !document.querySelector('.fc-sider')?.getAnimations().some(a => a.playState === 'running'))
      await scrollTo(combo('目标语言'))
      await combo('目标语言').press('ArrowDown')
      const menu = by('listbox', '目标语言')
      await menu.waitFor()
      const box = await menu.boundingBox()
      assert(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= 900, JSON.stringify(box))
      await page.keyboard.press('Escape')
      assert(await combo('目标语言').evaluate(el => el === document.activeElement))
      const metrics = await settings.evaluate(node => ({
        documentWidth: document.documentElement.scrollWidth, card: node.clientWidth, content: node.scrollWidth,
        overflow: [...node.querySelectorAll('.fc-aux-fields, .fc-section-heading, .fc-field-note, .fc-aux-toggle, .fc-actions')].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className),
      }))
      assert(metrics.documentWidth <= width + 1 && metrics.card >= 160 && metrics.content <= metrics.card + 1 && !metrics.overflow.length, JSON.stringify(metrics))
      layouts.push({ width, theme, ...metrics })
      await page.screenshot({ path: join(dir, 'settings-' + width + '-' + theme + '.png'), animations: 'disabled' })
    }
  }
  await page.setViewportSize({ width: 1366, height: 900 })
  await by('switch', '允许云端回退').click(); await button.click()
  await settings.getByText(/辅助模型设置已保存/).waitFor()
  assert.equal(saves.length, 2); assert.equal(saves[1].allow_cloud_fallback, false)
  assert.equal(saves[1].fallback_model, undefined)
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  assert(await entry.evaluate(node => node === document.activeElement))
  await by('button', '查看模型用量、额度与余额').click()
  await page.getByText('辅助模型 · 累计', { exact: true }).click()
  const breakdown = page.locator('.fc-aux-usage')
  const usage = await breakdown.innerText()
  for (const field of ['思考摘要翻译', '会话标题生成', '任务记忆整理', '项目记忆整理', '本地工作站 · compact', '记忆服务 · archive', '未知', '译文缓存命中', '1 次']) {
    assert(usage.includes(field), field)
  }
  for (const width of [1366, 390, 320]) {
    await page.setViewportSize({ width, height: 900 })
    const popover = page.locator('.fc-usage-popover')
    await page.waitForFunction(() => {
      const box = document.querySelector('.fc-usage-popover')?.getBoundingClientRect()
      return box && box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight
    })
    assert(await breakdown.evaluate(node => node.scrollWidth <= node.clientWidth + 1))
    await popover.screenshot({ path: join(dir, 'usage-' + width + '.png'), animations: 'disabled' })
  }
  // Deliberately finish the master turn before the title and rename while the model is still running.
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.reload()
  await by('textbox', '给总控的指令').fill('帮我检查界面布局')
  await by('button', '发送指令').click()
  await page.getByText('你好，已收到你的消息。', { exact: true }).first().waitFor()
  assert.equal(typeof releaseTitle, 'function')
  assert.equal(requests.length, 5)
  await by('button', '重命名对话').click()
  const rename = by('dialog', '重命名对话')
  await rename.waitFor()
  for (const width of [1366, 390, 320]) {
    await page.setViewportSize({ width, height: 860 })
    const rect = await rename.boundingBox()
    assert(rect.x >= 0 && rect.x + rect.width <= width + 1)
    await page.screenshot({ path: join(dir, 'rename-' + width + '.png'), animations: 'disabled' })
  }
  await by('textbox', '对话标题').fill('手动保留的标题')
  await rename.getByRole('button', { name: '保存' }).click()
  await by('heading', '手动保留的标题').waitFor()
  releaseTitle()
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.reload()
  await page.locator('#fc-recents-list').getByText('手动保留的标题', { exact: true }).click()
  await by('heading', '手动保留的标题').waitFor()
  assert.equal(requests.length, 5)
  assert.deepEqual(errors, [])
  const evidence = { dir, browser: browser.version(), layouts, saves: saves.length, calls: requests.length, errors }
  writeFileSync(join(dir, 'evidence.json'), JSON.stringify(evidence, null, 2))
  console.log(JSON.stringify(evidence))
} catch (error) {
  await page?.screenshot({ path: join(dir, 'failure.png'), animations: 'disabled' })
  console.error(dir, errors)
  throw error
} finally {
  await browser?.close()
  releaseTitle?.()
  await host.orchestrator.closeAndDrain()
  host.close()
  models.close()
}
