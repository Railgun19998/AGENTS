/** W07. Only for explicitly authorized synthetic repositories. No staging, commit or cleanup.
 * Clients rendezvous inside the real PUT route after both requests have been read. A second
 * case forces re-entry between the physical-root reservation and creation of the Git intent. */
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import child, { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { inputDigest, readVerifiedBuild } from './build-manifest.ts'

const [authorization, fixture, mode] = process.argv.slice(2)
assert.equal(process.platform, 'win32')
assert.equal(authorization, '--synthetic')
assert.match(fixture, /^wi-[a-zA-Z0-9-]+-[a-zA-Z0-9]{6}$/)
if (mode !== undefined) assert.equal(mode, '--frozen')
assert.equal(process.argv.length, mode ? 5 : 4)
const checkout = resolve(import.meta.dirname, '..'), area = resolve(checkout, '../.cache')
assert.equal(basename(checkout), 'superagent')
assert.equal(basename(dirname(checkout)), 'AGENTS')
assert.equal(fs.realpathSync.native(area).toLowerCase(), area.toLowerCase())
assert.ok(fs.lstatSync(area).isDirectory())
const build = join(checkout, '.cache', fixture), app = join(build, 'candidate/app')
// Never silently substitute candidate sources if the active checkout has moved on.
const frozen = join(build, 'AGENTS/superagent'), source = mode ? frozen : checkout
for (const dir of [build, frozen, app]) {
  assert.equal(fs.realpathSync.native(dir).toLowerCase(), dir.toLowerCase())
  assert.ok(fs.lstatSync(dir).isDirectory())
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const raw = file => fs.readFileSync(file)
const version = JSON.parse(raw(join(source, 'package.json'))).version
const checked = readVerifiedBuild(source, app, version)
const digest = inputDigest(source), manifest = hash(checked.get('build-manifest.json'))
assert.equal(digest, inputDigest(frozen))
const startingCheckout = inputDigest(checkout)
const run = fs.mkdtempSync(join(area, 'git-onboarding-'))
const isolated = join(run, 'AGENTS/superagent')
console.log('Isolated W07', run)
fs.mkdirSync(isolated, { recursive: true })
for (const name of ['src', 'locale', 'skills', 'prompts', 'package.json', 'tsconfig.json', 'pnpm-lock.yaml',
  'tsdown.local.config.ts', 'scripts/build-manifest.ts']) {
  fs.cpSync(join(source, name), join(isolated, name), { recursive: true, filter: f => !fs.lstatSync(f).isSymbolicLink() })
}
assert.equal(inputDigest(isolated), digest)
fs.symlinkSync(join(source, 'node_modules'), join(isolated, 'node_modules'), 'junction')
process.chdir(isolated)
const load = path => import(pathToFileURL(join(isolated, 'src', path)).href)
const { Store } = await load('app/store.ts')
const { managementHandler } = await load('app/http.ts')
const { clusterRoutes, LOCAL_OWNER } = await load('app/cluster-http.ts')
const { resourcesFor } = await load('cluster/resource-coordinator.ts')
const { workspaceObjectId } = await load('cluster/workspace-store.ts')
const { inspectWorkspaceGit, approveProjectGit, previewProjectGit } = await load('cluster/workspace-git.ts')
const context = new AsyncLocalStorage()
const now = () => performance.timeOrigin + performance.now()
const events = []
function note(event, values = {}) {
  const record = { at: now(), event, key: context.getStore(), ...values }
  events.push(record)
  fs.appendFileSync(join(run, 'trace.jsonl'), JSON.stringify(record) + '\n')
  return record.at
}
const draft = { action: 'init', files: [], expected_version: 1 }
const bin = resolve(process.env.ProgramFiles || 'C:\\Program Files', 'Git/cmd/git.exe')
const spawnSync = child.spawnSync
const gitEnv = { GIT_CONFIG_GLOBAL: 'NUL', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  GIT_ALLOW_PROTOCOL: '', PATH: dirname(bin), SystemRoot: process.env.SystemRoot, LC_ALL: 'C' }
function top(root, empty) {
  const result = spawnSync(bin, ['--no-optional-locks', '-c', 'core.hooksPath=NUL', '-c', 'core.fsmonitor=false',
    'rev-parse', '--show-toplevel'], { cwd: root, env: gitEnv, encoding: 'utf8', windowsHide: true, timeout: 15000 })
  if (result.error) throw result.error
  note('root-check', { root, code: result.status, pid: result.pid, observed: result.stdout.trim() })
  if (empty) {
    assert.equal(result.status, 128)
    assert.match(result.stderr, /^fatal: not a git repository/)
  } else {
    assert.equal(result.status, 0)
    assert.equal(fs.realpathSync.native(result.stdout.trim()).toLowerCase(), root.toLowerCase())
  }
}

// Observe the real production spawn. Only the exact init invocation may write,
// only once per fresh physical target, after a second independent root check.
let current
child.spawnSync = (file, args, options) => {
  if (file !== bin) return spawnSync(file, args, options)
  const { root, rootId, store, writes } = current
  assert.equal(options.cwd, root.toLowerCase())
  assert.equal(workspaceObjectId(root), rootId)
  assert.equal(fs.realpathSync.native(root).toLowerCase(), root.toLowerCase())
  const index = args.findIndex(a => ['init', 'rev-parse', 'ls-files', 'ls-tree'].includes(a))
  assert.ok(index > 0)
  if (args[index] !== 'init') return spawnSync(file, args, options)
  assert.deepEqual(args.slice(index), ['init', '--quiet', '--template=', '--', '.'])
  assert.equal(dirname(root), run)
  assert.equal(writes.length, 0, 'duplicate invocation of git init')
  assert.equal(store.db.isTransaction, false)
  assert.equal(fs.existsSync(join(root, '.git')), false)
  const held = store.keys('resource-lease:').map(key => store.get(key)).filter(l => l.state === 'active')
  assert.equal(held.length, 1)
  assert.equal(held[0].rootIdentity, rootId)
  assert.equal(held[0].pendingTools.length, 1)
  assert.deepEqual(held[0].resources, ['git:' + hash(rootId) + ':admin'])
  assert.ok(held[0].claims.some(c => c.write && c.path === root.toLowerCase()))
  top(root, true)
  const entry = { key: context.getStore(), args: args.slice(index), lease: held[0].id, start: note('git-init', { root }) }
  writes.push(entry)
  const result = spawnSync(file, args, options)
  Object.assign(entry, { pid: result.pid, status: result.status, end: note('git-return', { pid: result.pid, status: result.status }) })
  assert.equal(result.status, 0)
  assert.ok(result.pid > 0)
  top(root, false)
  return result
}
syncBuiltinESMExports()

async function twoClients(store) {
  const routes = clusterRoutes(store, {}, {})
  const put = 'PUT projects/:id/git', preview = 'POST projects/:id/git/preview'
  const keys = [randomUUID(), randomUUID()], arrivals = [], gate = Promise.withResolvers()
  const table = { [preview]: routes[preview], [put]: input => routes[put]({ ...input, body: async () => {
    const payload = await input.body()
    assert.ok(keys.includes(context.getStore()))
    assert.equal(payload.approved, true)
    const arrived = note('body-ready', { basis: payload.basis })
    arrivals.push({ key: context.getStore(), basis: payload.basis, arrived })
    if (arrivals.length === 2) gate.resolve(note('both-ready'))
    await gate.promise
    return payload
  } }) }
  let handler
  const server = createServer((req, res) => {
    const key = req.headers['idempotency-key']
    if (!keys.includes(key)) { res.writeHead(403); res.end(); return }
    context.run(key, () => {
      note('request', { method: req.method })
      res.once('finish', () => note('response', { method: req.method, status: res.statusCode }))
      void handler(req, res)
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  try {
    assert.notEqual(port, 4178)
    handler = managementHandler(table, port)
    const uri = 'http://127.0.0.1:' + port + '/orchestrator/api/projects/http/git'
    const clients = await Promise.all(keys.map(async key => {
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
        const [url, key, body] = process.argv.slice(1), draft = JSON.parse(body)
        const now = () => performance.timeOrigin + performance.now()
        const send = (method, data, suffix = '') => fetch(url + suffix, { method, signal: AbortSignal.timeout(30000),
          headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1', 'idempotency-key': key, connection: 'close' },
          body: JSON.stringify(data) })
        const response = await send('POST', draft, '/preview')
        if (!response.ok) throw Error(await response.text())
        const { basis } = await response.json()
        const start = now()
        const result = await send('PUT', { ...draft, basis, approved: true })
        const data = await result.json()
        console.log(JSON.stringify({ key, pid: process.pid, start, end: now(), basis, status: result.status, data }))
      `, uri, key, JSON.stringify(draft)], { cwd: isolated, timeout: 45000, windowsHide: true,
        env: { SystemRoot: process.env.SystemRoot, HOME: run, USERPROFILE: run, TEMP: run, TMP: run, NO_PROXY: '127.0.0.1' } })
      return JSON.parse(stdout)
    }))
    assert.equal(new Set(clients.map(c => c.pid)).size, 2)
    assert.equal(new Set(arrivals.map(a => a.key)).size, 2)
    assert.equal(new Set(arrivals.map(a => a.basis)).size, 1)
    assert.deepEqual(clients.map(c => c.status).sort(), [200, 409])
    const winner = clients.find(c => c.status === 200), other = clients.find(c => c.status === 409)
    assert.equal(winner.data.action, 'init')
    assert.equal(other.data.code, 'workspace_git_scope')
    const interval = [Math.max(...clients.map(c => c.start)), Math.min(...clients.map(c => c.end))]
    assert.ok(interval[1] > interval[0])
    assert.ok(current.writes[0].start > Math.max(...arrivals.map(a => a.arrived)))
    assert.equal(current.writes[0].key, winner.key)
    const body = { ...draft, basis: winner.basis, approved: true }
    assert.deepEqual(approveProjectGit(store, 'http', body, { actor: LOCAL_OWNER, idempotency_key: winner.key }), { action: 'init' })
    assert.throws(() => approveProjectGit(store, 'http', body, { actor: LOCAL_OWNER, idempotency_key: other.key }),
      { code: 'workspace_git_scope' })
    return { port, clients, arrivals, interval, overlapMs: interval[1] - interval[0], winner: winner.key }
  } finally {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    assert.equal(server.listening, false)
    note('closed', { port })
  }
}

async function compete(name) {
  const root = join(run, name), filename = join(run, 'data-' + name, 'store.sqlite')
  fs.mkdirSync(root)
  const rootId = workspaceObjectId(root), store = new Store(filename)
  current = { root, rootId, store, writes: [] }
  const text = 'synthetic untracked file\n'
  const marker = join(root, 'input.txt')
  fs.writeFileSync(marker, text, { flag: 'wx' })
  const object = workspaceObjectId(marker)
  top(root, true)
  const ids = name === 'http' ? ['http'] : ['primary', 'alias']
  for (const id of ids) {
    const path = id === 'alias' ? root.toUpperCase() : root
    assert.equal(workspaceObjectId(path), rootId)
    store.cluster.projects.add({ id, owner: LOCAL_OWNER, name: id, working_directory: path, created_at: new Date().toISOString() })
  }
  const c = resourcesFor(store), acquire = c.acquire.bind(c), finish = c.finish.bind(c)
  let inject
  const claims = []
  c.acquire = (request, valid) => {
    const row = { start: note('acquire', { request }), key: context.getStore(), request }
    claims.push(row)
    try {
      const lease = acquire(request, valid)
      row.lease = lease.id
      row.granted = note('granted', { id: lease.id })
      if (inject) { const runNext = inject; inject = undefined; runNext() }
      return lease
    } catch (error) {
      row.denied = error.code
      row.end = note('denied', { code: error.code })
      throw error
    }
  }
  c.finish = (...args) => {
    const result = finish(...args)
    claims.find(x => x.lease === args[0].id).end = note('released', { id: args[0].id, result })
    return result
  }
  let race
  try {
    if (name === 'http') race = await twoClients(store)
    else {
      const attempts = ids.map(id => {
        const actor = { actor: LOCAL_OWNER, idempotency_key: randomUUID() }
        const { basis } = previewProjectGit(store, id, draft, actor)
        return { id, actor, basis }
      })
      const submit = a => context.run(a.actor.idempotency_key, () =>
        approveProjectGit(store, a.id, { ...draft, basis: a.basis, approved: true }, a.actor))
      inject = () => {
        assert.equal(store.keys('workspace-git:').length, 0)
        assert.equal(fs.existsSync(join(root, '.git')), false)
        assert.throws(() => submit(attempts[1]), { code: 'write_conflict' })
      }
      assert.deepEqual(submit(attempts[0]), { action: 'init' })
      assert.equal(claims.length, 2)
      const [a, b] = claims
      assert.notEqual(a.key, b.key)
      assert.notEqual(a.request.projectId, b.request.projectId)
      assert.deepEqual(a.request.resources, b.request.resources)
      assert.equal(b.denied, 'write_conflict')
      assert.ok(a.granted < b.start && b.start < b.end && b.end < a.end)
      assert.equal(store.get('workspace-policy:alias'), undefined)
      race = { attempts, winner: a.key, interval: [b.start, b.end], overlapMs: b.end - b.start }
    }
    assert.equal(current.writes.length, 1)
    assert.equal(claims.filter(a => a.lease).length, 1)
    assert.ok(claims[0].granted < current.writes[0].start && current.writes[0].end < claims[0].end)
    const [intent] = store.keys('workspace-git:').map(k => store.get(k))
    assert.equal(store.keys('workspace-git:').length, 1)
    assert.equal(intent.operation, 'init')
    assert.equal(intent.state, 'released')
    assert.equal(intent.rootId, rootId)
    assert.equal(store.keys('workspace-consent:').length, 1)
    assert.equal(store.keys('workspace-policy:').length, 1)
    assert.equal(store.get('workspace-policy:' + ids[0]).revision, 1)
    assert.equal(store.get('resource-lease:' + current.writes[0].lease).state, 'released')
    const repo = inspectWorkspaceGit(root)
    assert.equal(repo.kind, 'empty')
    assert.equal(repo.commonId, intent.commonId)
    assert.deepEqual(Object.keys(repo.staged), [])
    assert.equal(workspaceObjectId(marker), object)
    assert.equal(raw(marker).toString(), text)
    assert.deepEqual(fs.readdirSync(root).sort(), ['.git', 'input.txt'])
    assert.equal(fs.existsSync(join(run, '.git')), false)
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM effect').get().n, 0)
    assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    return { name, root, rootId, race, claims, writes: current.writes, peakWriters: 1, intent, repo,
      marker: { object, sha256: hash(raw(marker)) }, effects: 0, integrity: 'ok' }
  } finally { store.close() }
}

try {
  const cases = [await compete('http'), await compete('physical')]
  assert.equal(inputDigest(isolated), digest)
  assert.equal(inputDigest(source), digest)
  assert.equal(hash(readVerifiedBuild(source, app, version).get('build-manifest.json')), manifest)
  const result = { fixture, mode: mode ?? 'checkout', digest, manifest, entries: checked.size,
    startingCheckout, endingCheckout: inputDigest(checkout), pid: process.pid, cases, events }
  fs.writeFileSync(join(run, 'evidence.json'), JSON.stringify(result, null, 2), { flag: 'wx' })
  console.log('PASS W07 concurrent owner requests and physical root contention', join(run, 'evidence.json'))
} finally {
  child.spawnSync = spawnSync
  syncBuiltinESMExports()
}
