/** Local Windows host. Text reasoning follows Agent runtime selection; native execution remains gated. */
import { resourcesFor } from '../cluster/resource-coordinator.ts'
import { recoverIntegrations } from '../cluster/workspace-publish.ts'
import { listenLocal } from './local-listener.ts'
import { randomUUID } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Engine } from '../core/engine.ts'
import { ClusterError } from '../cluster/model.ts'
import { enableRuntimePool } from '../cluster/runtime-pool.ts'
import { Store } from './store.ts'
import { clusterRoutes } from './cluster-http.ts'
import { managementHandler, sameOrigin } from './http.ts'
import { Orchestrator } from '../cluster/orchestrator.ts'
import { CodexReasoner } from '../executor/adapters/codex-reasoner.ts'
import { AgyReasoner } from '../executor/adapters/agy-reasoner.ts'
import { Effects } from './effects.ts'
import { HealthBoard } from '../infra/health.ts'
import { NativeDispatcher } from '../executor/dispatcher.ts'
import { LocalAssets } from './local-assets.ts'
import { QQBridge } from '../cluster/qq-bridge.ts'
import { ClusterSettings } from '../cluster/configuration.ts'
import { AppUpdater, findActiveWork } from '../cluster/app-update.ts'
import { taskSteering } from '../cluster/steering.ts'

// Replaced by tsdown.local.config.ts before the host is packaged.
declare const __AGENTS_BUILD_VERSION__: string

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const port = Number(process.env.CLUSTER_LOCAL_PORT ?? 4178)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('CLUSTER_LOCAL_PORT must be an integer between 1024 and 65535')
const dataDir = resolve(process.env.CLUSTER_LOCAL_DATA_DIR ?? resolve(root, 'data'))
const { server, lease } = await listenLocal(port, dataDir)
const store = new Store(resolve(dataDir, 'orchestrator.sqlite'))
const runtimes = enableRuntimePool(store)
const drain = async () => {
  try { await effects.drain(); await orchestrator.closeAndDrain(); await runtimes.close() }
  finally { try { store.close() } finally { lease.close() } }
}
const effects = new Effects(store, new HealthBoard())
const native = new NativeDispatcher(store, effects, undefined, resolve(root, '..', '.env.local'))
const unavailable = () => { throw new ClusterError(503, 'runtime_unverified', 'Local runtime adapters have not been accepted; no external action was dispatched.') }
const engine = new Engine({ repo: store, policy: () => ({ version: 'local-development-v1', paused: true, evalTimeoutMs: 60000,
  gate: () => ({ admissible: false, reason: 'localRequiresStageApproval' }), revalidate: () => false, admitsInferred: () => false }),
  scope: { scope: () => ({ listened: false, reason: 'localUsesExplicitCommands' }) }, assessor: { request: unavailable },
  executor: native.port, clusterExecution: native.policy, outbox: { send: unavailable, status: () => undefined, withdraw: () => {} } })
native.attach(engine)
const superagentDir = resolve(root, '..')
const secretsFile = resolve(superagentDir, '.env.local')
const orchestrator = new Orchestrator(store, engine, new CodexReasoner({ directory: resolve(root, 'planning') }), new AgyReasoner({ directory: resolve(root, 'planning') }), effects, secretsFile, native)
const qq = new QQBridge(store, engine, orchestrator, effects, secretsFile, native)
let stopHost = () => {}
let pendingWrites = 0
const hasLiveTurn = () => effects.activeCount > 0 || runtimes.counts.active > 0 || store.cluster.groups.list().some(group => taskSteering(store).view(group.id, group.owner, true).targets.length)
const updater = new AppUpdater(store, new ClusterSettings(store, secretsFile), {
  runningVersion: __AGENTS_BUILD_VERSION__,
  superagentDir,
  projectRoot: resolve(superagentDir, '..'),
  port,
  hasConcurrentWork: () => pendingWrites > 1 || hasLiveTurn(), // Exclude the apply request itself.
  onRestartRequired: () => stop(true),
})
const handle = managementHandler(clusterRoutes(store, engine, orchestrator, secretsFile, native, qq, updater), port)
let tick: ReturnType<typeof setInterval> | undefined
const assets = new LocalAssets(resolve(root, 'app'))
const instance = { pid: process.pid, port, entrypoint: fileURLToPath(import.meta.url), data_dir: dataDir,
  nonce: randomUUID(), update_run: process.env.CLUSTER_LOCAL_UPDATE_RUN }
delete process.env.CLUSTER_LOCAL_UPDATE_RUN
// Keep recovery/dispatch, QQ intake and writes behind the same update commit barrier.
const startupUpdate = instance.update_run ? updater.status().last_update : undefined
let verifyingBundle = startupUpdate?.state === 'verifying'
  && startupUpdate.target_version === __AGENTS_BUILD_VERSION__
function canAcceptInput() {
  if (verifyingBundle) {
    const receipt = updater.status().last_update
    if (receipt?.state !== 'succeeded' || receipt.run_id !== startupUpdate?.run_id) return false
    verifyingBundle = false
  }
  return true
}
const favicon = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#005fb8"/><svg x="4" y="4" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16v14H4zM8 10l3 2-3 2M13 15h3"/></svg></svg>')
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>AGENTS</title><link rel="icon" type="image/svg+xml" href="${favicon}"></head><body><div id="root"></div><script type="module" src="/local-ui.js"></script></body></html>`
server.on('request', (req, res) => {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname
  if (stopping) { res.writeHead(503); res.end(); return }
  if (path === '/orchestrator/api/local-instance') {
    // Script-only, never expose paths or the per-process nonce to browser requests.
    if (!sameOrigin(req, port) || req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
      res.writeHead(403); res.end(); return
    }
    const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', connection: 'close' }
    if (req.method === 'GET') { res.writeHead(200, headers); res.end(JSON.stringify(instance)); return }
    const action = req.headers['x-agents-action']
    if (req.method !== 'POST' || req.headers['x-agents-instance'] !== instance.nonce || (action !== 'idle' && action !== 'stop')) {
      res.writeHead(403); res.end(); return
    }
    // No await between checking the live store and closing intake. A prior idle check cannot authorize a later stop.
    let reason: string | null
    try {
      reason = pendingWrites ? '管理请求仍在写入。' : updater.status().phase !== 'idle' ? '正在检查或切换版本。'
        : findActiveWork(store) ?? (hasLiveTurn() ? '运行时还有活动轮次。' : null)
    } catch { reason = '无法确认宿主空闲状态。' }
    const idle = !reason
    res.writeHead(idle ? 200 : 409, headers)
    res.end(JSON.stringify({ idle, pid: process.pid, reason }))
    if (idle && action === 'stop') stopHost()
    return
  }
  if (path.startsWith('/orchestrator/')) {
    if (req.method === 'GET') void handle(req, res)
    else if (!canAcceptInput()) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'retry-after': '2' })
      res.end(JSON.stringify({ error: '正在验证完整包，请等待升级成功后再提交。' }))
    }
    else {
      pendingWrites++
      void handle(req, res).finally(() => { pendingWrites-- })
    }
    return
  }
  // Protect even static responses from DNS rebinding; no directory listing or arbitrary path resolution.
  if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) { res.writeHead(403); res.end(); return }
  if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
  const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob: https:; frame-src 'self' about:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" }
  if (path === '/' || path === '/index.html') { res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' }); res.end(html) }
  else if (!assets.serve(path, req, res, headers)) { res.writeHead(404); res.end() }
})
let updateStartupTimer: ReturnType<typeof setTimeout> | undefined
let updateIntervalTimer: ReturnType<typeof setInterval> | undefined
const clearUpdateTimers = () => {
  if (updateStartupTimer) { clearTimeout(updateStartupTimer); updateStartupTimer = undefined }
  if (updateIntervalTimer) { clearInterval(updateIntervalTimer); updateIntervalTimer = undefined }
}
let stopping = false
const stop = (updating = false) => {
  if (stopping) return
  stopping = true
  clearInterval(tick); clearUpdateTimers(); qq.close(); native.close(); orchestrator.close()
  let stage = 'HTTP'
  const slow = setTimeout(() => console.warn('Shutdown still waiting for', stage), 10000).unref()
  // Update handoff already checked for competing writes and live work.
  const grace = updating ? setTimeout(() => server.closeAllConnections(), 5000).unref() : undefined
  server.close(() => {
    clearTimeout(grace)
    stage = 'effects and runtimes'
    void drain().then(() => {
      clearTimeout(slow)
      // The response, background work, database and lease have all closed.
      if (updating) process.exit(0)
    }, error => {
      clearTimeout(slow)
      console.error('Host shutdown failed', error)
      process.exitCode = 1
    })
  })
}
stopHost = stop
server.on('error', error => { console.error(error.message); process.exitCode = 1; stop() })
process.once('SIGINT', () => stop()); process.once('SIGTERM', () => stop())
function startWork() {
  recoverIntegrations(store)
  store.cluster.attachments.recoverUploads()
  native.recover()
  resourcesFor(store).probe(true)
  effects.start()
  tick = setInterval(() => effects.kick(), 1000)
  orchestrator.recover()
  qq.start()
}
if (!verifyingBundle) startWork()
else {
  const ready = setInterval(() => {
    if (!stopping && !canAcceptInput()) return
    clearInterval(ready)
    if (!stopping) startWork()
  }, 500)
  ready.unref()
}
updateStartupTimer = setTimeout(() => { void updater.check(true).catch(() => {}) }, 5000)
updateStartupTimer.unref()
updateIntervalTimer = setInterval(() => { void updater.check(true).catch(() => {}) }, 6 * 60 * 60 * 1000)
updateIntervalTimer.unref()
console.log(`Agent Cluster: http://127.0.0.1:${port}\nNative execution requires approved Agent snapshots and project scope; local access only.`)
