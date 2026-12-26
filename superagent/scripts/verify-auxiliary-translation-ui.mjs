/** Run with node --experimental-transform-types after an isolated local build. No live accounts or host. */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { clusterRoutes } from '../src/app/cluster-http.ts'
import { managementHandler } from '../src/app/http.ts'
import { LocalAssets } from '../src/app/local-assets.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { auxiliaryUsage } from '../src/cluster/auxiliary-usage.ts'
import { agyNative } from '../src/executor/adapters/agy-native.ts'
import { deliveryHost, deliveryIdentity } from '../tests/fixtures/task-delivery.ts'
import { listenForFetch } from '../tests/fixtures/http-listener.ts'
import { readVerifiedBuild } from './build-manifest.ts'
import pkg from '../package.json' with { type: 'json' }

const app = resolve(process.env.CLUSTER_BUILD_DIR ?? '.cache/auxiliary-translation-check/app')
assert.equal(basename(app), 'app')
assert(app.startsWith(resolve('.cache') + (process.platform === 'win32' ? '\\' : '/')))
const exact = readVerifiedBuild('.', app, pkg.version)
const { chromium } = await import(pathToFileURL(resolve(process.env.QA_PLAYWRIGHT ?? '.cache/visual-qa/node_modules/playwright/index.mjs')).href)
const directory = mkdtempSync(join(dirname(app), 'ui-'))
const sources = ['Checking the file password=[REDACTED]', 'I will inspect again.']
const translations = ['正在检查文件，密码为 [REDACTED]。', '我会再次检查。']
const requests = [], errors = [], metrics = []
const gate = Promise.withResolvers()
const model = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return }
  let raw = ''
  for await (const data of req) raw += data
  const body = JSON.parse(raw)
  requests.push(body)
  const index = sources.indexOf(body.messages.at(-1)?.content)
  if (index < 0) { res.writeHead(400).end(); return }
  if (!index) await gate.promise // Force the second translation to finish first.
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
    model: body.model, choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: translations[index] } }],
  }))
})
const host = deliveryHost({ async run(_role, input, schema, signal, config, session) {
  assert.equal(config.agent.runtime, 'antigravity_cli')
  const result = await agyNative(input, schema, signal, config, session,
    { directory: host.directory, binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'agy', 'translation'] })
  return { ...result, output: JSON.parse(result.output) }
} })
const master = { async run() {
  return { thread_id: 'master', turn_id: crypto.randomUUID(), output: { reply: '已完成离线核查。', questions: [] } }
} }
const orchestrator = new Orchestrator(host.store, host.engine, master, master, host.effects, undefined, host.dispatcher)
const server = createServer()
let browser, page
const close = async service => {
  if (!service.listening) return
  service.closeAllConnections()
  await new Promise(done => service.close(done))
}
try {
  const modelPort = await listenForFetch(model)
  const { settings, store } = host
  settings.saveRuntime('local_api', { expected_version: 0, path: 'http://127.0.0.1:' + modelPort + '/v1',
    model: 'fixture-translator', api_key_env: '' }, deliveryIdentity())
  settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: '', api_key_env: '' }, deliveryIdentity())
  const { id, version, ...profile } = settings.agents().find(item => item.id === 'executor')
  settings.saveAgent(id, { ...profile, expected_version: version, runtime: 'antigravity_cli', model: '' }, deliveryIdentity())
  const { version: expected_version, ...config } = settings.auxiliary()
  for (const feature of ['title', 'task_memory', 'project_memory']) config.features[feature].enabled = false
  settings.saveAuxiliary({ ...config, expected_version, default_model: { runtime: 'local_api', model: 'fixture-translator' } }, deliveryIdentity())

  const port = await listenForFetch(server), origin = 'http://127.0.0.1:' + port
  const assets = new LocalAssets(app)
  const routes = clusterRoutes(store, host.engine, orchestrator, undefined, host.dispatcher)
  // Account and catalog probes must not call any installed binary during a browser smoke test.
  const handle = managementHandler({ ...routes, 'GET provider-usage': () => [],
    'GET agent-profiles/:id/models': () => ({ agent_id: 'orchestrator', runtime: 'codex_app_server', version: 0,
      default_model: 'controlled', current_model: 'controlled', configured_model: '',
      models: [{ id: 'controlled', label: '测试总控' }], status: 'available', detail: '' }),
    'GET runtime-profiles/:id/account': () => ({ status: 'unavailable' }),
    'GET runtime-profiles/:id/models': () => ({ status: 'unavailable', models: [] }) }, port)
  server.on('request', (req, res) => {
    const path = new URL(req.url, origin).pathname
    if (req.method !== 'GET' || req.headers.host !== '127.0.0.1:' + port) { res.writeHead(403).end(); return }
    if (path.startsWith('/orchestrator/api/')) { void handle(req, res); return }
    if (path === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/local-ui.js"></script></body></html>')
    } else if (!assets.serve(path, req, res, {})) res.writeHead(404).end()
  })
  assert.deepEqual(Buffer.from(await (await fetch(origin + '/local-ui.js')).arrayBuffer()), exact.get('local-ui.js'))
  browser = await chromium.launch({ executablePath: process.env.QA_EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true })
  page = await browser.newPage({ viewport: { width: 1366, height: 860 } })
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(7000)
  await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
  await page.addInitScript(words => {
    window.sourceFlashes = 0
    new MutationObserver(() => {
      for (const row of document.querySelectorAll('.fc-thought-step')) if (words.some(word => row.textContent.includes(word))) window.sourceFlashes++
    }).observe(document, { subtree: true, childList: true, characterData: true })
  }, sources)
  const task = host.prepare([{ id: 'inspect', title: '检查文件', role: 'executor', acceptance: '核查完成', depends_on: [] }]).task
  const chat = crypto.randomUUID(), at = new Date().toISOString()
  store.set('master-chat:' + chat, { id: chat, owner: 'local-owner', task_id: task.id, title: task.title, created_at: at, updated_at: at, next_seq: 1 })
  host.effects.start()
  await host.effects.idle()
  const events = store.cluster.events.list(0, task.id, 500)
  const steps = events.filter(event => event.type === 'collaboration.progress' && event.data.kind === 'thinking')
  assert.deepEqual(steps.map(event => event.data.text), sources)
  const tool = events.find(event => event.type === 'native.native.tool')
  assert(steps[0].seq < tool?.seq && tool.seq < steps[1].seq)
  assert(events.some(event => event.type === 'collaboration.reply'))
  const open = async () => page.getByRole('button', { name: '打开对话：' + task.title, exact: true }).click()
  const screenshot = async name => page.screenshot({ path: join(directory, name + '.png'), animations: 'disabled' })
  const rows = page.locator('.fc-thought-step').filter({ hasText: '思考摘要' })
  const check = async () => {
    await rows.first().getByText(translations[0], { exact: true }).waitFor()
    assert.deepEqual(await rows.locator('.fc-progress-preview').allTextContents(), translations)
    assert.deepEqual(await rows.locator('time').evaluateAll(items => items.map(item => item.dateTime)), steps.map(step => step.at))
    assert.equal(await page.evaluate(() => window.sourceFlashes), 0)
  }
  await page.goto(origin)
  await open()
  await rows.first().getByText('正在翻译').waitFor()
  await rows.first().locator('.fc-thought-ring').waitFor()
  await rows.nth(1).getByText(translations[1], { exact: true }).waitFor()
  assert.equal(await rows.count(), 2)
  assert.equal(await page.evaluate(() => window.sourceFlashes), 0)
  await rows.first().scrollIntoViewIfNeeded()
  await screenshot('waiting')
  gate.resolve()
  await check()
  for (const width of [1366, 390, 320]) {
    await page.setViewportSize({ width, height: 860 })
    await page.waitForFunction(() => !document.querySelector('.fc-sider')?.getAnimations().some(a => a.playState === 'running'))
    await rows.first().scrollIntoViewIfNeeded()
    const layout = await rows.evaluateAll(items => ({ viewport: document.documentElement.scrollWidth,
      rows: items.map(item => [item.clientWidth, item.scrollWidth]) }))
    assert(layout.viewport <= width + 1 && layout.rows.every(([client, scroll]) => client >= 120 && scroll <= client + 1), JSON.stringify(layout))
    metrics.push({ width, ...layout })
    await screenshot('translated-' + width)
    await rows.first().locator('.fc-progress-preview').click()
    const modal = page.getByRole('dialog', { name: '消息原文' })
    await modal.waitFor()
    assert.equal(await modal.locator('pre.fc-message-preview').innerText(), sources[0])
    assert.equal(await modal.locator('pre.fc-message-original').textContent(), sources[0])
    await screenshot('source-' + width)
    await page.getByRole('button', { name: '关闭消息原文' }).click()
  }
  await page.setViewportSize({ width: 1366, height: 860 })
  const toggle = page.locator('.fc-thought-chain-toggle').first()
  await toggle.click()
  assert.equal(await rows.count(), 0)
  await toggle.click()
  await check()
  await page.reload()
  await open()
  await check()
  assert.equal(requests.length, 2)
  assert(requests.every(request => request.messages.length === 2 && !request.tools && request.model === 'fixture-translator'))
  assert(!/private-value|private-args|private-output|must-not-appear|final reply|agent\.md/.test(JSON.stringify(requests)))
  assert.deepEqual(errors, [])
  const report = { directory, metrics, orderedEventIds: [steps[0].seq, tool.seq, steps[1].seq], requests,
    usage: auxiliaryUsage(store), waiting: true, originalModal: true, refreshed: true, sourceFlashes: 0, errors }
  writeFileSync(join(directory, 'report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report))
} catch (error) {
  await page?.screenshot({ path: join(directory, 'failure.png') }).catch(() => {})
  console.error(directory, (await page?.locator('body').innerText().catch(() => ''))?.slice(-1200), errors)
  throw error
} finally {
  gate.resolve()
  await browser?.close()
  await close(server)
  await orchestrator.closeAndDrain()
  await host.close()
  await close(model)
}
