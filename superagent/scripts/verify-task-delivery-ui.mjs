/** Built UI, disposable HTTP/SQLite and explicit synthetic controller decisions. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { deliveryHost, deliveryIdentity } from '../tests/fixtures/task-delivery.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { readVerifiedBuild } from './build-manifest.ts'
import pkg from '../package.json' with { type: 'json' }

const files = readVerifiedBuild('.', resolve(process.env.CLUSTER_BUILD_DIR ?? '.cache/delivery-build/app'), pkg.version)
const { chromium } = await import(pathToFileURL(resolve(process.env.QA_PLAYWRIGHT ?? '.cache/visual-qa/node_modules/playwright/index.mjs')).href)
const executablePath = process.env.QA_EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const directory = mkdtempSync(resolve('.cache/task-delivery-ui-')), app = join(directory, '.local-cluster', 'app')
const latestEvidence = resolve('.cache/task-delivery-ui-evidence.json')
mkdirSync(app, { recursive: true })
for (const [name, bytes] of files) writeFileSync(join(app, name), bytes)
process.chdir(directory)
const offline = join(directory, 'offline.mjs')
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
const examples = [
  { title: '正式交付验收', filename: 'result.json', action: 'deliver', label: '正式交付',
    requirement: '实测零值保持 0，未测试值保持 null。', verdict: 'passed', summary: '独立核验零值与空值通过。', reply: '按计划交付，实测零值保留为 0。' },
  { title: '带问题交付验收', filename: 'partial.json', action: 'deliver_with_issues', label: '带已知问题交付',
    requirement: '全部试验项目必须有实测值。', verdict: 'failed', summary: '缺少必要试验值，检查未通过。', reply: '交付已测数据，缺失值仍为 null，相关试验尚不能用于分析。' },
]
let sample, service, browser, closed = false
const result = { Strength: 0, untested: null }
const receipt = (thread_id, output) => ({ thread_id, turn_id: crypto.randomUUID(), output })
const h = deliveryHost({ async run(role, text, _schema, _signal, _configuration, session) {
  if (role === 'executor') {
    writeFileSync(join(session.directory, sample.filename), JSON.stringify(result))
    return receipt(sample.action + '-producer', { state: 'ready', summary: '试验数据已整理。',
      delivery: { files: [{ path: sample.filename, name: '试验结果.json' }] } })
  }
  assert.equal(role, 'verifier')
  return receipt(sample.action + '-verifier', { state: 'ready', summary: sample.summary,
    delivery: { files: [], checks: JSON.parse(text).delivery_candidates.map(artifact => ({ artifact_id: artifact.id, sha256: artifact.sha256,
      status: sample.verdict, method: '独立核对 JSON 数值与缺失值', evidence: '实测零值为 0，未测试保持 null。' })) } })
} })
const controlled = { async run(_role, input) {
  const ctx = JSON.parse(input)
  assert.equal(ctx.source, 'delivery.decision')
  assert(ctx.available_controls.includes(sample.action))
  return receipt(sample.action + '-master', { response: { control: sample.action, reply: sample.reply, questions: [] } })
} }
const master = new Orchestrator(h.store, h.engine, controlled, controlled, h.effects, undefined, h.dispatcher)
const evidence = { directory, synthetic_workers: true, synthetic_controller: true, checks: [], page_errors: [] }
const headers = { 'x-orchestrator-request': '1' }
try {
  h.effects.start()
  for (sample of examples) {
    const task = h.engine.createTaskGroup({ title: sample.title, goal: sample.title, project_id: 'delivery-project' }, deliveryIdentity())
    const start = h.prepare([
      { id: 'build', role: 'executor', title: '整理试验数据', acceptance: '保留原始数值', depends_on: [],
        output_files: [sample.filename], write_paths: [sample.filename] },
      { id: 'verify', role: 'verifier', title: '独立核查', acceptance: sample.requirement, depends_on: ['build'], write_paths: [] },
    ], task)
    await h.effects.idle()
    const detail = h.engine.taskGroup(start.task.id, 'local-owner')
    assert.equal(detail.task.stage, 'completed', detail.task.blocker)
    assert.equal(detail.delivery.manifest.master_decision.action, sample.action)
    assert.equal(detail.delivery.manifest.verification, 'reported')
    assert.equal(detail.delivery.receipts[0].raw_report.delivery.checks[0].status, sample.verdict)
    assert(!detail.events.some(e => e.type === 'execution.rework'))
    sample.task = detail.task.id
    sample.file = detail.delivery.artifacts[0]
    const id = crypto.randomUUID(), at = new Date().toISOString()
    h.store.set('master-chat:' + id, { id, owner: 'local-owner', title: sample.title, task_id: sample.task, created_at: at, updated_at: at, next_seq: 1 })
  }
  master.close()
  await h.close(true)
  closed = true
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address(), origin = 'http://127.0.0.1:' + port
  await new Promise(resolve => socket.close(resolve))
  assert.notEqual(port, 4178)
  service = spawn(process.execPath, ['--import', pathToFileURL(offline).href, join(app, 'local-host.js')], {
    cwd: directory, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'], env: {
      SystemRoot: process.env.SystemRoot, windir: process.env.windir, ComSpec: process.env.ComSpec,
      PATH: dirname(process.execPath) + ';' + join(process.env.SystemRoot, 'System32'), TEMP: directory, TMP: directory,
      HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory, CODEX_HOME: directory,
      CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: h.directory,
    } })
  for (let i = 0; i < 100 && service.exitCode === null; i++) {
    try { if ((await fetch(origin)).ok) break } catch {}
    await wait(100)
  }
  assert.equal(service.exitCode, null)
  const instance = await (await fetch(origin + '/orchestrator/api/local-instance', { headers })).json()
  assert.equal(instance.pid, service.pid)
  assert.equal(instance.data_dir, h.directory)
  assert.deepEqual(Buffer.from(await (await fetch(origin + '/local-ui.js')).arrayBuffer()), files.get('local-ui.js'))
  browser = await chromium.launch({ executablePath, headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-quic',
      '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=127.0.0.1', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] })
  const page = await browser.newPage({ viewport: { width: 1197, height: 888 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => evidence.page_errors.push(String(error)))
  await page.route('**/*', route => route.request().url().startsWith(origin + '/') ? route.continue() : route.abort())
  for (const item of examples) {
    await page.goto(origin)
    await page.getByRole('button', { name: '打开对话：' + item.title, exact: true }).click()
    await page.getByRole('button', { name: '概览面板' }).click()
    await page.getByRole('tab', { name: /^成果/ }).click()
    const list = page.locator('.fc-context-drawer .fc-delivery-results')
    const decision = list.locator('[aria-label="总控交付决定"]')
    await decision.getByText('总控决定 · ' + item.label, { exact: true }).waitFor()
    await decision.getByText(item.reply, { exact: true }).waitFor()
    assert.equal(await page.getByRole('button', { name: '审阅并确认交付' }).count(), 0)
    await list.locator('summary').filter({ hasText: '原始验收报告' }).click()
    await list.getByText(item.summary, { exact: true }).waitFor()
    await list.locator('summary').filter({ hasText: '查看原始检查及证据' }).click()
    const original = JSON.parse(await list.locator('pre').innerText())
    assert.equal(original.checks[0].status, item.verdict)
    assert.equal(original.checks[0].sha256, item.file.sha256)
    for (const viewport of [{ width: 1197, height: 888 }, { width: 390, height: 844 }, { width: 320, height: 740 }]) {
      await page.setViewportSize(viewport)
      await decision.scrollIntoViewIfNeeded()
      const metrics = await list.evaluate(el => ({ document_width: document.documentElement.scrollWidth,
        width: el.clientWidth, content_width: el.scrollWidth }))
      assert(metrics.document_width <= viewport.width + 1 && metrics.content_width <= metrics.width + 1, JSON.stringify(metrics))
      evidence.checks.push({ decision: item.action, verdict: item.verdict, viewport, metrics })
      await page.screenshot({ path: join(directory, item.action + '-' + viewport.width + '.png'), animations: 'disabled' })
    }
    await page.setViewportSize({ width: 1197, height: 888 })
    const path = await list.getByRole('link', { name: '下载交付版本', exact: true }).getAttribute('href')
    assert.equal(path, '/orchestrator/api/task-groups/' + item.task + '/results/' + item.file.id + '/download?revision=' + item.file.revision)
    const response = await page.request.get(origin + path, { headers })
    assert.equal(response.status(), 200)
    assert.equal(response.headers()['x-agents-file-version'], 'registered-unverified')
    assert.deepEqual(await response.json(), result)
    await list.getByRole('button', { name: '预览', exact: true }).click()
    await page.frameLocator('iframe[title="试验结果.json"]').getByText(/Strength/).waitFor()
    await page.screenshot({ path: join(directory, item.action + '-preview.png'), animations: 'disabled' })
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click()
  }
  assert.deepEqual(evidence.page_errors, [])
  evidence.passed = true
  console.log(JSON.stringify({ passed: true, directory, viewport_checks: evidence.checks.length, download: true, preview: true,
    decisions: examples.map(item => item.action) }))
} catch (error) {
  if (browser) await browser.contexts()[0]?.pages()[0]?.screenshot({ path: join(directory, 'failure.png'), fullPage: true }).catch(() => {})
  evidence.passed = false; evidence.error = String(error); console.log(JSON.stringify({ passed: false, directory, error: String(error) })); process.exitCode = 1
} finally {
  await browser?.close()
  if (service?.exitCode === null) { const stopped = once(service, 'exit'); service.kill(); await stopped }
  if (!closed) { master.close(); await h.close() }
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2))
  writeFileSync(latestEvidence, JSON.stringify(evidence, null, 2))
}
