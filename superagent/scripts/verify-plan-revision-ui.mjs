/** Synthetic, offline revision walkthrough on a disposable SQLite task and loopback host. */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { deliveryHost, deliveryIdentity } from '../tests/fixtures/task-delivery.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { readVerifiedBuild } from './build-manifest.ts'
import pkg from '../package.json' with { type: 'json' }

const app = resolve(process.env.CLUSTER_BUILD_DIR ?? '')
assert.equal(basename(app), 'app')
assert.notEqual(app, resolve('.local-cluster/app'))
const exact = readVerifiedBuild('.', app, pkg.version)
const { chromium } = await import(pathToFileURL(resolve(process.env.QA_PLAYWRIGHT ?? '.cache/visual-qa/node_modules/playwright/index.mjs')).href)
const dir = mkdtempSync(resolve('.cache/ui-revision-'))
// Serve the real bundle but prevent the secondary host from checking for updates,
// discovering accounts, or starting a model or any other external program.
const offline = join(dir, 'offline.mjs')
writeFileSync(offline, [
  "import { Socket } from 'node:net'",
  "import cp from 'node:child_process'",
  "import { syncBuiltinESMExports } from 'node:module'",
  "const deny = () => { throw new Error('Offline revision QA') }",
  "Socket.prototype.connect = deny",
  "globalThis.fetch = async () => deny()",
  "for (const name of ['spawn', 'exec', 'execFile', 'spawnSync', 'execSync', 'execFileSync', 'fork']) cp[name] = deny",
  'syncBuiltinESMExports()',
].join('\n'))
const socket = createServer().listen(0, '127.0.0.1')
await once(socket, 'listening')
const port = socket.address().port, origin = 'http://127.0.0.1:' + port
socket.close()
const receipt = (role, output) => ({ output, thread_id: 'test-' + role, turn_id: crypto.randomUUID() })
const host = deliveryHost({ async run(role, input, schema, signal, config, session) {
  if (role === 'executor') {
    writeFileSync(join(session.directory, 'out.txt'), '12x+72')
    return receipt(role, { state: 'ready', summary: '导出计算结果', delivery: { files: [{ name: '结果.txt', path: 'out.txt' }], checks: [] } })
  }
  const [f] = JSON.parse(input).delivery_candidates
  return receipt(role, { state: 'ready', summary: '离线核对通过', delivery: { files: [], checks: [
    { artifact_id: f.id, sha256: f.sha256, status: 'passed', method: '受控算例', evidence: '12x+72' },
  ] } })
} })
let decisions = 0
const mock = { async run(_role, input) {
  const request = JSON.parse(input)
  assert.equal(request.source, 'delivery.decision')
  assert.equal(request.stage, 'verifying')
  assert.equal(request.delivery.checks[0].status, 'passed')
  decisions++
  return receipt('master', { reply: '离线结果通过，确认交付。', questions: [], control: 'deliver' })
} }
const master = new Orchestrator(host.store, host.engine, mock, mock, host.effects, undefined, host.dispatcher)
let service, browser, page
const metrics = [], errors = []
try {
  const steps = [
    { id: 'write', phase: '制作', title: '输出算式', role: 'executor', acceptance: '保存结果', depends_on: [], output_files: ['out.txt'], write_paths: ['out.txt'] },
    { id: 'verify', phase: '终验与交付', title: '复核算式', role: 'verifier', acceptance: '独立复核', depends_on: ['write'] },
  ]
  const task = host.prepare(steps).task
  host.effects.start()
  await host.effects.idle()
  const live = host.engine.taskGroup(task.id, task.owner)
  assert.equal(live.task.stage, 'completed', live.task.blocker)
  assert.equal(decisions, 1)
  assert.equal(live.delivery.manifest.master_decision?.action, 'deliver')
  const id = crypto.randomUUID(), at = new Date().toISOString()
  host.store.set('master-chat:' + id, { id, owner: task.owner, task_id: task.id, title: task.title,
    created_at: at, updated_at: at, next_seq: 1 })
  master.close()
  await host.effects.drain()
  service = spawn(process.execPath, ['--import', pathToFileURL(offline).href, join(app, 'local-host.js')], {
    cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
    env: { SystemRoot: process.env.SystemRoot, windir: process.env.windir, ComSpec: process.env.ComSpec,
      PATH: dirname(process.execPath) + ';' + join(process.env.SystemRoot, 'System32'), TEMP: dir, TMP: dir,
      HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, CODEX_HOME: dir,
      CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: host.directory } })
  for (let i = 0; i < 100 && service.exitCode === null; i++) {
    try { if ((await fetch(origin)).ok) break } catch {}
    await wait(100)
  }
  assert.equal(service.exitCode, null)
  assert.deepEqual(Buffer.from(await (await fetch(origin + '/local-ui.js')).arrayBuffer()), exact.get('local-ui.js'))
  browser = await chromium.launch({ executablePath: process.env.QA_EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true })
  page = await browser.newPage({ viewport: { width: 1366, height: 860 } })
  page.setDefaultTimeout(8000)
  page.on('pageerror', e => errors.push(String(e)))
  await page.route('**/*', r => r.request().url().startsWith(origin + '/') ? r.continue() : r.abort())
  await page.goto(origin)
  const dialog = page.getByRole('dialog')
  // Advance the synthetic worker through actual Engine transitions in the temporary
  // SQLite store. The open tab observes changes solely via the built host's API.
  const queued = host.engine.requestTaskPlan(task.id, { expected_version: live.task.version, feedback: '说明反例来源' }, deliveryIdentity())
  const job = queued.task.planning.id
  await page.getByRole('button', { name: '打开对话：' + task.title, exact: true }).click()
  const status = page.locator('.fc-revision-status')
  await status.getByText('正在准备修订计划', { exact: true }).waitFor()
  await status.getByRole('button', { name: '放弃本次修订' }).waitFor()
  assert.equal(await dialog.count(), 0)
  assert.equal(await page.getByText('主计划 v2 待确认').count(), 0)
  await page.screenshot({ path: join(dir, 'queued.png') })
  assert.equal(host.engine.beginTaskPlanning(task.id, job).planning.state, 'running')
  await status.getByText(/正在修订计划，已用时 [1-9]\d* 秒/).waitFor()
  const elapsed = await status.locator('strong').innerText()
  await page.waitForFunction(previous => document.querySelector('.fc-revision-status strong')?.innerText !== previous, elapsed)
  assert.equal(await dialog.count(), 0)
  assert.equal(await page.getByText('主计划 v2 待确认').count(), 0)
  await page.screenshot({ path: join(dir, 'running.png') })
  host.engine.finishTaskPlanning(task.id, job, {
    revision_request: { base_hash: live.plan.hash, reason: '说明反例来源', links: [],
      actions: [{ step_id: 'write', action: 'keep' }, { step_id: 'verify', action: 'reverify' }] },
    steps: [{ ...steps[1], title: '复核原反例算式' }],
  }, { role: 'orchestrator', runtime: 'codex_app_server', thread_id: 'test-master', turn_id: job })
  const candidate = host.engine.taskGroup(task.id, task.owner)
  assert.equal(candidate.pending_plan.revision, 2)
  const groups = dialog.getByRole('group', { name: '修订工作项' })
  const verifier = dialog.locator('[data-revision-step="verify"]')
  const title = verifier.locator('tr[data-field="title"]')
  const verifyComparison = async () => {
    await verifier.locator('.fc-step-title').getByText('复核原反例算式', { exact: true }).waitFor()
    await verifier.locator('.fc-revision-fields > summary').click()
    await title.waitFor()
    assert.deepEqual(await title.locator('td').allTextContents(), ['复核算式', '复核原反例算式'])
    assert.equal(await verifier.locator('tr[data-field="agent_id"]').count(), 0, 'A frozen role binding was shown as a member reassignment')
  }
  await verifyComparison()
  const categories = await groups.locator('button').allTextContents()
  assert.deepEqual(categories, ['修改0', '新增0', '复验1', '保留1', '取消0'])
  await groups.locator('button').filter({ hasText: '保留' }).click()
  await dialog.locator('[data-revision-step="write"]').getByText('输出算式').waitFor()
  await groups.locator('button').filter({ hasText: '复验' }).click()
  await verifyComparison()
  await page.screenshot({ path: join(dir, 'pending.png') })
  await dialog.getByRole('button', { name: '稍后处理' }).last().click()
  await dialog.waitFor({ state: 'hidden' })
  const pin = page.getByLabel('群聊待确认请求')
  await pin.getByText('主计划 v2 待确认').waitFor()
  await page.screenshot({ path: join(dir, 'reopen.png') })
  await pin.getByRole('button', { name: '查看并确认' }).click()
  await verifyComparison()
  await dialog.getByRole('button', { name: '拒绝本次修订' }).click()
  await dialog.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: '概览面板' }).click()
  await page.getByRole('button', { name: '查看完整计划' }).click()
  assert((await dialog.innerText()).includes('当前阶段 · 终验与交付 · 1 / 1'))
  await dialog.getByText('查看修订历史', { exact: true }).click()
  await dialog.getByLabel('查看版本').selectOption(candidate.pending_plan.id)
  await dialog.getByLabel('对比基准').selectOption(live.plan.id)
  await verifyComparison()
  for (const width of [1366, 390, 320]) {
    await page.setViewportSize({ width, height: 860 })
    await title.scrollIntoViewIfNeeded()
    const sizes = await dialog.evaluate(e => [document.documentElement.scrollWidth, e.clientWidth, e.scrollWidth])
    assert(sizes[0] <= width + 1 && sizes[2] <= sizes[1] + 1, JSON.stringify({ width, sizes }))
    metrics.push({ width, sizes })
    await page.screenshot({ path: join(dir, 'compare-' + width + '.png'), animations: 'disabled' })
  }
  await dialog.getByLabel('查看版本').selectOption(live.plan.id)
  await dialog.locator('.fc-history-ticket').first().waitFor()
  const active = await page.request.get(origin + '/orchestrator/api/task-groups/' + task.id, { headers: { 'x-orchestrator-request': '1' } })
  const body = await active.json()
  assert.equal(body.plan.id, live.plan.id)
  assert.equal(body.task.stage, 'completed')
  assert.equal(body.pending_plan, undefined)
  assert.deepEqual(body.task.ticket_ids, live.task.ticket_ids)
  assert.deepEqual(body.delivery.manifest, live.delivery.manifest)
  assert.deepEqual(errors, [])
  const result = { dir, metrics, errors, decisions, elapsed, categories, autoOpened: true, reopened: true, keptOriginal: true }
  writeFileSync(join(dir, 'report.json'), JSON.stringify(result, null, 2))
  console.log(JSON.stringify(result))
} catch (error) {
  if (page) await page.screenshot({ path: join(dir, 'failure.png') })
  console.error(dir, (await page?.locator('body').innerText())?.slice(-1500), errors)
  throw error
} finally {
  await browser?.close()
  if (service?.exitCode === null) { const stopped = once(service, 'exit'); service.kill(); await stopped }
  master.close(); await host.close()
}
