/** node --experimental-transform-types scripts/verify-worker-residency-ui.mjs
 * Real candidate UI + local host, disposable SQLite, synthetic native receipts and offline Chromium. */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { deliveryHost } from '../tests/fixtures/task-delivery.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import { readVerifiedBuild } from './build-manifest.ts'
import pkg from '../package.json' with { type: 'json' }

const files = readVerifiedBuild('.', resolve(process.env.CLUSTER_BUILD_DIR ?? '.cache/round2-ui'), pkg.version)
const { chromium } = await import(pathToFileURL(resolve(process.env.QA_PLAYWRIGHT ?? '.cache/visual-qa/node_modules/playwright/index.mjs')).href)
const executablePath = process.env.QA_EDGE ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const dir = mkdtempSync(resolve('.cache/ui-worker-residency-')), app = join(dir, '.local-cluster', 'app')
mkdirSync(app, { recursive: true })
for (const [name, bytes] of files) writeFileSync(join(app, name), bytes)
process.chdir(dir)
const env = { SystemRoot: process.env.SystemRoot, windir: process.env.windir, ComSpec: process.env.ComSpec,
  PATH: dirname(process.execPath) + ';' + join(process.env.SystemRoot, 'System32'), TEMP: dir, TMP: dir,
  HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, CODEX_HOME: dir }
// Disallow update checks, account discovery and native programs in the disposable application process.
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
const oldId = 'android-original', newId = 'android-replacement', question = '地址在哪里配置？', answer = '入口在 NetworkConfig。'
let writes = 0, reviews = 0
const host = deliveryHost({ supportsSteering: true, async run(role, input, schema, signal, config, session) {
  const ctx = JSON.parse(input), file = join(session.directory, 'app.txt')
  if (ctx.peer_question) {
    assert.equal(session.resumed_thread, oldId)
    return { thread_id: oldId, turn_id: crypto.randomUUID(), output: { answer } }
  }
  const reply = (thread_id, output) => {
    const turn_id = crypto.randomUUID()
    session.event('session.started', { thread_id })
    session.event('session.turn', { thread_id, turn_id })
    return { thread_id, turn_id, output }
  }
  if (role === 'executor') {
    session.submission?.('starting')
    if (++writes === 2) {
      assert.equal(session.resumed_thread, oldId)
      throw new NativeSessionUnavailable(oldId)
    }
    assert.equal(session.resumed_thread, undefined)
    writeFileSync(file, writes === 1 ? 'bug' : 'fixed')
    return reply(writes === 1 ? oldId : newId, { state: 'ready', summary: writes === 1 ? '提交首版' : '已修复',
      delivery: { files: [{ path: 'app.txt', name: 'Android' }] } })
  }
  if (++reviews === 1) return reply('review', { message: '@Android ' + question })
  if (reviews === 2) assert(ctx.peer_note.includes(answer))
  const artifact = ctx.delivery_candidates[0], fixed = readFileSync(file, 'utf8') === 'fixed'
  return reply('review', { state: 'ready', summary: '独立复核', delivery: { files: [], checks: [
    { artifact_id: artifact.id, sha256: artifact.sha256, status: fixed ? 'passed' : 'failed', method: '读取 app.txt',
      evidence: fixed ? '登录成功' : '登录失败', ...(fixed ? { resolution: '修复后登录成功' } : {}) },
  ] } })
} })
const decisions = []
const mock = { async run(_role, input) {
  const ctx = JSON.parse(input)
  assert.equal(ctx.source, 'delivery.decision')
  const correction = !ctx.automation?.reworks
  const response = correction ? {
    control: 'rework_steps', reply: '登录失败，请修复后独立复验。', questions: [],
    targets: [{ step_id: 'app', instruction: '修复登录失败。' }, { step_id: 'check', instruction: '重新检查登录结果。' }],
  } : { control: 'deliver', reply: '登录问题已修复并复验，正式交付。', questions: [] }
  assert(ctx.available_controls.includes(response.control))
  decisions.push(response.control)
  return { thread_id: 'master', turn_id: crypto.randomUUID(), output: { response } }
} }
const master = new Orchestrator(host.store, host.engine, mock, mock, host.effects, join(dir, '.env.local'), host.dispatcher)
let closed = false, service, browser, page, origin
const errors = [], sizes = [], headers = { 'x-orchestrator-request': '1' }
async function get(route) {
  const response = await fetch(origin + '/orchestrator/api/' + route, { headers })
  assert.equal(response.status, 200, route)
  return response.json()
}
async function start(residency = {}) {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  assert.notEqual(port, 4178)
  origin = 'http://127.0.0.1:' + port
  await new Promise(resolve => socket.close(resolve))
  service = spawn(process.execPath, ['--import', pathToFileURL(offline).href, join(app, 'local-host.js')], {
    cwd: dir, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...env, ...residency, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: host.directory } })
  for (let i = 0; i < 100 && service.exitCode === null; i++) {
    try { if ((await fetch(origin)).ok) break } catch {}
    await wait(100)
  }
  assert.equal(service.exitCode, null)
  const instance = await get('local-instance')
  assert.equal(instance.pid, service.pid)
  assert.equal(instance.data_dir, host.directory)
  assert.deepEqual(Buffer.from(await (await fetch(origin + '/local-ui.js')).arrayBuffer()), files.get('local-ui.js'))
}
async function stop() {
  if (!service?.pid || service.exitCode !== null || service.signalCode) return
  const done = once(service, 'exit')
  service.kill()
  await done
}
const button = name => page.getByRole('button', { name, exact: true })
async function settings(minutes, limit) {
  await button('设置').click()
  await button('运行时驻留').click()
  const form = page.locator('form').filter({ has: button('恢复默认值') }), inputs = form.locator('input[type=number]')
  await inputs.first().waitFor()
  assert.deepEqual(await inputs.evaluateAll(nodes => nodes.map(node => node.value)), [minutes, limit])
  return { form, inputs, save: form.getByRole('button', { name: '保存设置' }) }
}
async function saveSettings({ form, save }, seconds, limit) {
  await save.click()
  await form.getByText('运行时驻留设置已保存。').waitFor()
  const result = await get('runtime-residency')
  assert.deepEqual([result.idle_seconds, result.idle_limit, result.source], [seconds, limit, 'settings'])
  return result
}
async function snapshot(name, section) {
  for (const width of [1366, 390, 320]) {
    await page.setViewportSize({ width, height: 860 })
    await section.scrollIntoViewIfNeeded()
    const result = await section.evaluate(e => [document.documentElement.scrollWidth, e.clientWidth, e.scrollWidth])
    sizes.push({ name, width, result })
    await page.screenshot({ path: join(dir, name + '-' + width + '.png'), animations: 'disabled' })
    assert(result[0] <= width + 1 && result[2] <= result[1] + 1, JSON.stringify(sizes.at(-1)))
  }
  await page.setViewportSize({ width: 1366, height: 860 })
}
async function checkSessions(section, sessions, name) {
  const rows = section.locator('.fc-worker-session'), producer = rows.filter({ hasText: '已切换新会话' })
  await producer.waitFor()
  assert.equal(await rows.count(), 2)
  assert.match(await producer.innerText(), /进程已释放[\s\S]*执行 2 次 · 返工 1 次 · 成员答疑 1 次/)
  const reviewer = rows.filter({ hasText: '原会话已恢复' })
  await reviewer.locator('summary').click()
  assert((await reviewer.innerText()).includes('review'))
  await producer.locator('summary').click()
  const content = await producer.innerText(), current = sessions.find(s => s.thread_id === newId)
  for (const value of [current.ticket_id, current.assignment_id, current.turn_id, '切换时间', '原生会话无法恢复', oldId + ' → ' + newId]) {
    assert(content.includes(value), value + ' missing from: ' + content)
  }
  if (name === 'records') assert(content.includes('Android · 已完成'))
  await snapshot(name, producer)
}
try {
  const { task } = host.prepare([
    { id: 'app', title: 'Android', role: 'executor', depends_on: [], acceptance: '登录成功', write_paths: ['app.txt'], output_files: ['app.txt'] },
    { id: 'check', title: '独立验证', role: 'verifier', depends_on: ['app'], acceptance: '登录成功' },
  ])
  host.effects.start()
  await host.effects.idle()
  const live = host.engine.taskGroup(task.id, task.owner)
  assert.equal(live.task.stage, 'completed', live.task.blocker)
  assert.deepEqual(decisions, ['rework_steps', 'deliver'])
  assert.equal(live.delivery.manifest.master_decision.action, 'deliver')
  assert.deepEqual(live.delivery.receipts.map(r => r.raw_report.delivery.checks[0].status), ['failed', 'passed'])
  assert.deepEqual([writes, reviews], [3, 3])
  const id = crypto.randomUUID(), at = new Date().toISOString()
  host.store.set('master-chat:' + id, { id, owner: task.owner, task_id: task.id, title: task.title, created_at: at, updated_at: at, next_seq: 1 })
  master.close()
  await host.close(true)
  closed = true
  await start()
  browser = await chromium.launch({ executablePath, headless: true,
    args: ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--disable-quic',
      '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=127.0.0.1', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] })
  page = await browser.newPage({ viewport: { width: 1366, height: 860 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(7000)
  page.on('pageerror', e => errors.push(String(e)))
  await page.route('**/*', r => r.request().url().startsWith(origin + '/') ? r.continue() : r.abort())
  await page.goto(origin)
  const initial = await settings('15', '4')
  assert.equal((await get('runtime-residency')).source, 'default')
  await initial.inputs.first().fill('1441')
  assert(await initial.save.isDisabled())
  await initial.inputs.first().fill('1440')
  await initial.inputs.last().fill('65')
  assert(await initial.save.isDisabled())
  await initial.inputs.last().fill('1.5')
  assert(await initial.save.isDisabled())
  await initial.inputs.last().fill('64')
  await saveSettings(initial, 86400, 64)
  await initial.inputs.first().fill('0.5')
  await initial.inputs.last().fill('0')
  await saveSettings(initial, 30, 0)
  await initial.inputs.first().fill('0')
  await initial.inputs.last().fill('2')
  const saved = await saveSettings(initial, 0, 2)
  await snapshot('settings', initial.form)
  await page.reload()
  await settings('0', '2')
  await page.goto('about:blank')
  await stop()
  await start({ CLUSTER_RUNTIME_IDLE_SECONDS: '60', CLUSTER_RUNTIME_IDLE_LIMIT: '1' })
  await page.goto(origin)
  assert.deepEqual(await get('runtime-residency'), saved)
  const restored = await settings('0', '2')
  await button('恢复默认值').click()
  const reset = await saveSettings(restored, 900, 4)
  assert.equal(reset.version, saved.version + 1)
  await page.reload()
  await settings('15', '4')
  await page.reload()
  const taskPath = 'task-groups/' + task.id, before = await get(taskPath), sessions = before.worker_sessions
  assert.equal(sessions.length, 2)
  await button('打开对话：' + task.title).click()
  const ask = page.locator('[data-peer-question]'), reply = page.locator('.fc-peer-reply')
  await reply.waitFor()
  assert.equal((await ask.innerText()).trim(), '@执行·Android ' + question)
  assert.equal((await reply.innerText()).trim(), '@验证·独立验证 ' + answer)
  assert.equal(await page.locator('.fc-peer-mention').count(), 2)
  await reply.click()
  assert(await ask.evaluate(node => node === document.activeElement))
  await snapshot('question', ask)
  await button('概览面板').click()
  await button('查看完整计划').click()
  await page.locator('.fc-plan-modal-steps').waitFor()
  for (const step of await page.locator('[data-plan-step] > details').all()) {
    if (!await step.evaluate(el => el.open)) await step.locator('> summary').click()
  }
  await checkSessions(page.getByRole('dialog'), sessions, 'plan')
  await page.reload()
  await page.locator('summary[aria-label="交付测试工作空间"]').click()
  await button('交付测试 · 任务中心').click()
  await page.locator('.fc-task-open').click()
  await checkSessions(page.locator('section.fc-card').filter({ has: page.getByRole('heading', { name: '工作项执行' }) }), sessions, 'details')
  await checkSessions(page.locator('.fc-work-records'), sessions, 'records')
  const after = await get(taskPath)
  assert.deepEqual(after.task, before.task)
  assert.deepEqual(after.worker_sessions, sessions)
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ dir, saved, reset, decisions, sizes, errors }))
} catch (error) {
  if (page) await page.screenshot({ path: join(dir, 'failure.png') }).catch(() => {})
  console.error(dir, (await page?.locator('body').innerText())?.slice(-1500), errors)
  throw error
} finally {
  await browser?.close()
  await stop()
  if (!closed) { master.close(); await host.close(true) }
}
