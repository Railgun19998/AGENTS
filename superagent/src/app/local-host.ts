/** Local Windows host. Text reasoning follows Agent runtime selection; native execution remains gated. */
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Engine } from '../core/engine.ts'
import { ClusterError } from '../cluster/model.ts'
import { Store } from './store.ts'
import { clusterRoutes } from './cluster-http.ts'
import { managementHandler } from './http.ts'
import { Orchestrator } from '../cluster/orchestrator.ts'
import { CodexReasoner } from '../executor/adapters/codex-reasoner.ts'
import { AgyReasoner } from '../executor/adapters/agy-reasoner.ts'
import { Effects } from './effects.ts'
import { HealthBoard } from '../infra/health.ts'
import { NativeDispatcher } from '../executor/dispatcher.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const port = Number(process.env.CLUSTER_LOCAL_PORT ?? 4178)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('CLUSTER_LOCAL_PORT must be an integer between 1024 and 65535')
const store = new Store(resolve(process.env.CLUSTER_LOCAL_DATA_DIR ?? resolve(root, 'data'), 'orchestrator.sqlite'))
const effects = new Effects(store, new HealthBoard())
const native = new NativeDispatcher(store, effects, undefined, resolve(root, '..', '.env.local'))
const unavailable = () => { throw new ClusterError(503, 'runtime_unverified', 'Local runtime adapters have not been accepted; no external action was dispatched.') }
const engine = new Engine({ repo: store, policy: () => ({ version: 'local-development-v1', paused: true, evalTimeoutMs: 60000,
  gate: () => ({ admissible: false, reason: 'localRequiresStageApproval' }), revalidate: () => false, admitsInferred: () => false }),
  scope: { scope: () => ({ listened: false, reason: 'localUsesExplicitCommands' }) }, assessor: { request: unavailable },
  executor: native.port, clusterExecution: native.policy, outbox: { send: unavailable, status: () => undefined, withdraw: () => {} } })
native.attach(engine)
const orchestrator = new Orchestrator(store, engine, new CodexReasoner({ directory: resolve(root, 'planning') }), new AgyReasoner({ directory: resolve(root, 'planning') }), effects, resolve(root, '..', '.env.local'))
const handle = managementHandler(clusterRoutes(store, engine, orchestrator, resolve(root, '..', '.env.local'), native), port)
native.recover(); effects.start()
const tick = setInterval(() => effects.kick(), 1000)
orchestrator.recover()
const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Agent Cluster · 本地协作工作台</title></head><body><div id="root"></div><script type="module" src="/local-ui.js"></script></body></html>'
const server = createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname
  if (path.startsWith('/orchestrator/')) { void handle(req, res); return }
  // Protect even static responses from DNS rebinding; no directory listing or arbitrary path resolution.
  if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) { res.writeHead(403); res.end(); return }
  if (req.method !== 'GET') { res.writeHead(405); res.end(); return }
  const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob: https:; frame-src 'self' about:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" }
  if (path === '/' || path === '/index.html') { res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' }); res.end(html) }
  else if (path === '/local-ui.js') { res.writeHead(200, { ...headers, 'content-type': 'text/javascript; charset=utf-8' }); res.end(readFileSync(resolve(root, 'app', 'local-ui.js'))) }
  else if (/^\/visual-[A-Za-z0-9_.-]+\.js$/.test(path)) {
    try { const data = readFileSync(resolve(root, 'app', path.slice(1))); res.writeHead(200, { ...headers, 'content-type': 'text/javascript; charset=utf-8' }); res.end(data) }
    catch { res.writeHead(404); res.end() }
  }
  else { res.writeHead(404); res.end() }
})
server.on('error', error => {
  console.error(error.message); clearInterval(tick); native.close(); orchestrator.close()
  void effects.drain().then(() => store.close()); process.exitCode = 1
})
server.listen(port, '127.0.0.1', () => { console.log(`Agent Cluster: http://127.0.0.1:${port}\nNative execution requires approved Agent snapshots and project scope; local access only.`) })
const stop = () => { clearInterval(tick); native.close(); orchestrator.close(); server.close(() => { void effects.drain().then(() => store.close()) }) }
process.once('SIGINT', stop); process.once('SIGTERM', stop)
