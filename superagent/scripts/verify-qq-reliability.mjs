/** Isolated compiled-release checks: no user database, QQ credentials, model calls or messages. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'

const phase = process.argv[2] ?? 'qq-reliability'
assert.ok(['qq-reliability', 'qq-intake'].includes(phase))
const evidenceDirectory = phase === 'qq-intake' ? '.cache/qq-intake-2026-12-05' : '.cache/qq-reliability-2026-12-04'
const candidate = resolve('.cache/input-output-upgrade', phase, 'app')
const directory = resolve(evidenceDirectory, 'smoke-' + Date.now()), app = join(directory, 'app')
mkdirSync(app, { recursive: true }); cpSync(candidate, app, { recursive: true })
const code = readFileSync(join(app, 'local-host.js'), 'utf8'), start = code.indexOf('//#region src/app/local-host.ts\n')
assert.ok(start > 0, 'Host bootstrap boundary missing')
writeFileSync(join(app, 'probe.mjs'), code.slice(0, start) + '\nexport { QQBot, toolApprovalCard, approvalPages };\n')
const compiled = await import(pathToFileURL(join(app, 'probe.mjs')).href)
const summary = compiled.toolApprovalCard('item/commandExecution/requestApproval', { command: 'node scripts/check.mjs', cwd: 'C:\\Project', reason: '核对当前构建', permissions: { network: true } }, '研究')
assert.ok(summary.summary.includes('node scripts/check.mjs') && summary.summary.includes('核对当前构建'))
assert.ok(compiled.approvalPages(summary).pages.every(page => Array.from(page).length <= 1200))
const payloads = [], wire = new compiled.QQBot('123', 'fixture-secret', false, () => {}, () => {}, async (url, init) => {
  if (String(url).includes('getAppAccessToken')) return new Response(JSON.stringify({ access_token: 'fixture-token', expires_in: 7200 }))
  payloads.push({ url: String(url), body: JSON.parse(init.body) })
  return String(url).includes('/interactions/') ? new Response(null, { status: 204 }) : new Response(JSON.stringify({ id: 'fixture-receipt' }))
})
await wire.acknowledge('INTERACTION_CREATE:smoke')
await wire.send('fixture-owner', '确认结果', 1, 'INTERACTION_CREATE:smoke', [{ label: '允许本次', token: '允许 fixture-code' }], true, 'event')
assert.equal(payloads[0].url, 'https://api.sgroup.qq.com/interactions/smoke')
assert.equal(payloads[1].body.event_id, 'INTERACTION_CREATE:smoke')
assert.equal(payloads[1].body.keyboard.content.rows[0].buttons[0].action.type, 2)
assert.equal(payloads[1].body.keyboard.content.rows[0].buttons[0].action.enter, true); wire.stop()
const defaultWire = new compiled.QQBot('123', 'fixture-secret', false, () => {}, () => {})
assert.ok(defaultWire.dispatcher, 'Compiled default transport must own its configured dispatcher'); defaultWire.stop()

const port = 43000 + Math.floor(Math.random() * 1000), data = join(directory, 'data')
const child = spawn(process.execPath, [join(app, 'local-host.js')], { windowsHide: true, cwd: resolve('.'),
  env: { ...process.env, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: data }, stdio: ['ignore', 'pipe', 'pipe'] })
let stderr = ''; child.stderr.on('data', text => { stderr += text })
const base = `http://127.0.0.1:${port}`, until = Date.now() + 15000
try {
  let ready = false
  while (Date.now() < until) {
    if (child.exitCode !== null) throw Error('Isolated host exited: ' + stderr)
    try { ready = (await fetch(base)).status === 200 } catch {}
    if (ready) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(ready, 'Isolated host failed to start')
  const status = await fetch(base + '/orchestrator/api/qq-bot', { headers: { 'x-orchestrator-request': '1' } }).then(r => r.json())
  assert.equal(status.config.enabled, false); assert.equal(status.connection, 'disabled')
  const served = Buffer.from(await fetch(base + '/local-ui.js').then(r => r.arrayBuffer()))
  const hash = value => createHash('sha256').update(value).digest('hex')
  assert.equal(hash(served), hash(readFileSync(join(candidate, 'local-ui.js'))))
  assert.ok(served.includes(Buffer.from('QQ button processing')))
  const result = { at: new Date().toISOString(), passed: true, isolated_host_http: 200, qq_disabled: true,
    compiled_summary_checked: true, compiled_command_button_checked: true, compiled_ack_204_and_event_reply_checked: true, configured_dispatcher_checked: true,
    served_ui_matches: true, real_qq_messages: 0, model_calls: 0, directory }
  writeFileSync(resolve(evidenceDirectory, 'candidate-smoke.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result))
} finally {
  if (child.exitCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill(); await exited }
}
