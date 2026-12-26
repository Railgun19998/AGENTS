/** Run from an isolated checkout against its own CLUSTER_BUILD_DIR. All task turns are synthetic. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { deliveryHost } from '../tests/fixtures/task-delivery.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { readVerifiedBuild } from './build-manifest.ts'
import pkg from '../package.json' with { type: 'json' }

const source = resolve(process.env.CLUSTER_BUILD_DIR ?? '')
assert.equal(basename(source), 'app')
const exact = readVerifiedBuild('.', source, pkg.version)
const { chromium } = await import(pathToFileURL(resolve(process.env.QA_PLAYWRIGHT ?? '.cache/visual-qa/node_modules/playwright/index.mjs')).href)
const dir = mkdtempSync(resolve('.cache/ui-stage-')), app = join(dir, '.local-cluster', 'app')
mkdirSync(app, { recursive: true })
for (const [name, bytes] of exact) writeFileSync(join(app, name), bytes)
process.chdir(dir)
const offline = join(dir, 'offline.mjs')
writeFileSync(offline, [
  "import { Socket } from 'node:net'",
  "import cp from 'node:child_process'",
  "import { syncBuiltinESMExports } from 'node:module'",
  "const deny = () => { throw new Error('Offline QA') }",
  "Socket.prototype.connect = deny",
  "globalThis.fetch = async () => deny()",
  "for (const name of ['spawn', 'exec', 'execFile', 'spawnSync', 'execSync', 'execFileSync', 'fork']) cp[name] = deny",
  'syncBuiltinESMExports()',
].join('\n'))
const portSource = createServer().listen(0, '127.0.0.1')
await once(portSource, 'listening')
const port = portSource.address().port, origin = 'http://127.0.0.1:' + port
await new Promise(resolve => portSource.close(resolve))
assert.notEqual(port, 4178)
const reply = (output, thread_id) => ({ output, thread_id, turn_id: crypto.randomUUID() })
const sample = { environment: 'simulation', input: '两次提交', expected: '一条记录', actual: '保留一条', cases: 2,
  method: '离线接口回放', reproduce: '重复相同请求', untested: '线上服务' }
const host = deliveryHost({ async run(role, input, schema, signal, config, session) {
  if (role !== 'verifier') {
    writeFileSync(join(session.directory, 'example.json'), '{"count":1}')
    return reply({ state: 'ready', summary: '离线结果', delivery: { files: [{ name: '结果.json', path: 'example.json' }], checks: [] } }, role)
  }
  const [file] = JSON.parse(input).delivery_candidates
  const fact = { ...sample, artifact_ids: [file.id] }
  return reply({ state: 'ready', summary: '离线通过，在线待查', delivery: { files: [],
    checks: [{ artifact_id: file.id, sha256: file.sha256, status: 'passed', method: '核对记录', evidence: '一条' }],
    scenarios: [{ ...fact, item_id: 'offline', status: 'passed' },
      { ...fact, item_id: 'live', status: 'pending', actual: '缺少测试凭据', cases: 0 }] } }, role)
} })
const explanation = '离线检查通过，在线服务缺少测试凭据，交付离线功能并保留在线待补验项。'
const controlled = { async run(_role, input) {
  const ctx = JSON.parse(input)
  assert.equal(ctx.source, 'delivery.decision')
  assert(ctx.available_controls.includes('deliver_with_issues'))
  return reply({ response: { control: 'deliver_with_issues', reply: explanation, questions: [] } }, 'master')
} }
const master = new Orchestrator(host.store, host.engine, controlled, controlled, host.effects, undefined, host.dispatcher)
let service, browser, closed = false
const metrics = [], errors = []
try {
  const task = host.prepare([
    { id: 'submit', title: '离线提交', role: 'executor', acceptance: '保存一次', depends_on: [], output_files: ['example.json'], write_paths: ['example.json'] },
    { id: 'audit', title: '提交验收', role: 'verifier', acceptance: '提交可恢复', depends_on: ['submit'], acceptance_items: [
      { id: 'offline', outcome: '离线提交' }, { id: 'live', outcome: '在线服务', required_environment: 'real',
        defer: { owner: 'verifier', due_step: 'audit', condition: '取得测试凭据' } },
    ] },
  ])
  host.effects.start()
  await host.effects.idle()
  const detail = host.engine.taskGroup(task.task.id, 'local-owner')
  assert.equal(detail.task.stage, 'completed', detail.task.blocker)
  assert.equal(detail.delivery.manifest?.scope, 'declared')
  assert.equal(detail.delivery.manifest?.verification, 'reported')
  assert.equal(detail.delivery.manifest?.master_decision?.action, 'deliver_with_issues')
  assert.equal(detail.delivery.stages[0].conclusion, 'conditional')
  assert.equal(detail.delivery.scenarios.find(s => s.item_id === 'live')?.status, 'pending')
  assert(host.store.cluster.events.list(0, task.task.id, 400).some(e => e.type === 'orchestrator.message' && e.data.action === 'deliver_with_issues'))
  const id = crypto.randomUUID(), at = new Date().toISOString()
  host.store.set('master-chat:' + id, { id, owner: 'local-owner', task_id: task.task.id, title: detail.task.title, created_at: at, updated_at: at, next_seq: 1 })
  master.close()
  await host.close(true)
  closed = true
  service = spawn(process.execPath, ['--import', pathToFileURL(offline).href, join(app, 'local-host.js')], {
    cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'], env: {
      SystemRoot: process.env.SystemRoot, windir: process.env.windir, ComSpec: process.env.ComSpec,
      PATH: dirname(process.execPath) + ';' + join(process.env.SystemRoot, 'System32'), TEMP: dir, TMP: dir,
      HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, CODEX_HOME: dir,
      CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: host.directory,
    } })
  for (let i = 0; i < 100 && service.exitCode === null; i++) {
    try { if ((await fetch(origin)).ok) break } catch {}
    await wait(100)
  }
  assert.equal(service.exitCode, null)
  const instance = await (await fetch(origin + '/orchestrator/api/local-instance', { headers: { 'x-orchestrator-request': '1' } })).json()
  assert.equal(instance.pid, service.pid)
  assert.equal(instance.data_dir, host.directory)
  assert.deepEqual(Buffer.from(await (await fetch(origin + '/local-ui.js')).arrayBuffer()), exact.get('local-ui.js'))
  browser = await chromium.launch({ executablePath: process.env.QA_EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-quic',
      '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=127.0.0.1', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] })
  const page = await browser.newPage({ viewport: { width: 1366, height: 860 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => errors.push(String(error)))
  await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
  await page.goto(origin)
  const checkView = async (name, selector) => {
    const summary = page.locator(selector).first()
    await summary.waitFor()
    const text = await summary.innerText()
    for (const word of ['总控决定带已知问题交付', '有条件通过', '在线服务', '测试凭据', 'verifier', '提交验收']) assert(text.includes(word), text)
    assert(!text.includes('完整验收版本'))
    for (const width of [1366, 390, 320]) {
      await page.setViewportSize({ width, height: 850 })
      await page.waitForFunction(() => !document.querySelector('.fc-sider')?.getAnimations().some(a => a.playState === 'running'))
      await summary.scrollIntoViewIfNeeded()
      await summary.locator('summary').first().click({ trial: true })
      const sizes = await summary.evaluate(element => [document.documentElement.scrollWidth, element.clientWidth, element.scrollWidth])
      assert(sizes[0] <= width + 1 && sizes[1] >= 160 && sizes[2] <= sizes[1] + 1, JSON.stringify({ name, width, sizes }))
      if (name === 'results') {
        const panel = page.getByRole('tabpanel', { name: '成果与工具记录' })
        assert(await panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1), 'Results overflow at ' + width)
      }
      metrics.push({ name, width, sizes })
      await page.screenshot({ path: join(dir, name + '-' + width + '.png'), animations: 'disabled' })
    }
    await page.setViewportSize({ width: 1366, height: 860 })
  }
  try {
    await page.getByRole('button', { name: '打开对话：' + detail.task.title, exact: true }).click()
    const overview = page.getByRole('button', { name: '概览面板' })
    await overview.click()
    assert.equal(await page.locator('.fc-acceptance').count(), 0)
    const results = page.getByRole('tab', { name: /^成果/ })
    await results.click()
    const selector = '.fc-context-drawer [aria-label="成果与工具记录"] > .fc-acceptance'
    const acceptance = page.locator(selector)
    await acceptance.waitFor()
    await page.locator('.fc-context-drawer [aria-label="总控交付决定"]').getByText(explanation, { exact: true }).waitFor()
    assert.equal(await page.locator('.fc-acceptance').count(), 1)
    assert.equal(await acceptance.evaluate(element => element.open), false)
    await page.screenshot({ path: join(dir, 'results-collapsed.png'), animations: 'disabled' })
    await acceptance.locator('summary').first().click()
    await checkView('results', selector)
    await page.getByRole('tab', { name: /^成员/ }).click()
    assert.equal(await page.locator('.fc-acceptance').count(), 0)
    await results.click()
    assert.equal(await acceptance.evaluate(element => element.open), false)
    assert.equal(await page.locator('.fc-conversation-scroll .fc-acceptance').count(), 0)
    await overview.click()
    assert.equal(await page.locator('.fc-acceptance').count(), 0)
    await page.locator('summary[aria-label="交付测试工作空间"]').click()
    await page.getByRole('button', { name: '交付测试 · 任务中心' }).click()
    await page.locator('button.fc-task-open').filter({ hasText: detail.task.title }).click()
    await checkView('task', '.fc-detail .fc-acceptance')
    const file = detail.delivery.artifacts[0]
    const url = origin + '/orchestrator/api/task-groups/' + task.task.id + '/results/' + file.id + '/download?revision=' + file.revision
    const headers = { 'x-orchestrator-request': '1' }
    assert.equal((await page.request.get(url + '&accepted=1', { headers })).status(), 409)
    const response = await page.request.get(url, { headers })
    assert.equal(response.status(), 200)
    assert.equal(response.headers()['x-agents-file-version'], 'registered-unverified')
    assert.deepEqual(await response.json(), { count: 1 })
    assert.deepEqual(errors, [])
  } catch (error) {
    await page.screenshot({ path: join(dir, 'failure.png') })
    console.error(dir, (await page.locator('body').innerText()).slice(-1800), errors)
    throw error
  }
  console.log(JSON.stringify({ dir, metrics, errors, decision: 'deliver_with_issues', registeredDownload: true, acceptedDownloadDenied: true }))
} finally {
  await browser?.close()
  if (service?.exitCode === null) { const stopped = once(service, 'exit'); service.kill(); await stopped }
  if (!closed) { master.close(); await host.close() }
}
