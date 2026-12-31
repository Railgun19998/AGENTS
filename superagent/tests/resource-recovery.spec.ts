import { afterEach, expect, it, vi } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { SCHEMA_VERSION, Store } from '../src/app/store.ts'
import { findActiveWork } from '../src/cluster/app-update.ts'
import { actorKey, resourceExecution, resourceHost, type Actors } from '../src/executor/resource-actors.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { processBirth, proveEmpty } from '../src/executor/resource-job.ts'
import { reviewExecutionEvidence } from '../src/executor/resource-evidence.ts'
import { beginResourceOperation, completeResourceOperation, reviewResourceExit, type ExitLease, type ExternalIdentity } from '../src/executor/resource-exit.ts'
import { RuntimePool } from '../src/cluster/runtime-pool.ts'
import { withResourceExecution } from '../src/executor/resource-exit.ts'
import { executableStamp } from '../src/executor/resource-operations.ts'
import { resourcesFor, resourceClaims } from '../src/cluster/resource-coordinator.ts'
import { projectFileScope } from '../src/cluster/file-handoff.ts'
import * as environment from '../src/cluster/project-environment.ts'
import JSZip from 'jszip'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const fn of cleanup.splice(0).reverse()) await fn()
})
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agents-resource-recovery-'))
  const path = join(root, 'orchestrator.sqlite')
  let store = new Store(path)
  const lease: ExitLease = { id: randomUUID(), host: resourceHost(store), hostPid: process.pid,
    state: 'active', mode: 'native', environment: 'local', since: Date.now() }
  const key = 'resource-lease:' + lease.id
  cleanup.push(() => { store.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }) })
  return { root, path, lease, key, get store() { return store }, restart() { store.close(); store = new Store(path) },
    review() { return reviewResourceExit(store, lease) },
    save() { store.set(key, lease) } }
}

it('11: an open lease fences a schema-16 reader transactionally across two reopens and preserves new approvals and receipts', () => {
  const t = fixture()
  const oldOpen = () => {
    const old = new DatabaseSync(t.path, { readOnly: true })
    try {
      const version = Number(old.prepare("SELECT value FROM kv WHERE key='schema'").get()!.value)
      if (version > 16) throw Error('Unsupported orchestrator database version ' + version)
      return version
    } finally { old.close() }
  }
  expect(oldOpen()).toBe(16)
  expect(() => t.store.atomic(() => { t.save(); throw Error('inject') })).toThrow('inject')
  expect(oldOpen()).toBe(16)
  t.save()
  expect(() => oldOpen()).toThrow('Unsupported orchestrator database version')
  expect(findActiveWork(t.store)).toContain('写入占用')
  const other = { ...t.lease, id: randomUUID(), state: 'uncertain' }
  t.store.set('resource-lease:' + other.id, other)
  expect(() => t.store.delete(t.key)).toThrow('unresolved')
  t.restart()
  t.store.db.prepare('INSERT INTO cluster_approval(id,group_id,value) VALUES (?,?,?)')
    .run('new', 'task', '{"actor":"owner","decision":"approve"}')
  t.store.set('native-recovery:latest', { audit: { pending: 1, unknown: 3 } })
  t.store.set('native-exit-hold:legacy', { ticket: 'old', paths: ['X'], resources: [] })
  t.lease.state = 'released'
  t.save()
  t.restart()
  expect(() => oldOpen()).toThrow('Unsupported orchestrator database version')
  expect(() => t.store.atomic(() => {
    t.store.set('resource-lease:' + other.id, { ...other, state: 'released' })
    throw Error('rollback')
  })).toThrow('rollback')
  expect(() => oldOpen()).toThrow('Unsupported orchestrator database version')
  t.store.set('resource-lease:' + other.id, { ...other, state: 'released' })
  expect(oldOpen()).toBe(SCHEMA_VERSION)
  expect(t.store.cluster.approvals.list('task')).toEqual([{ actor: 'owner', decision: 'approve' }])
  expect(t.store.get('native-recovery:latest')).toEqual({ audit: { pending: 1, unknown: 3 } })
  expect(t.store.get('native-exit-hold:legacy')).toEqual({ ticket: 'old', paths: ['X'], resources: [] })
  expect(t.store.keys('resource-lease:')).toHaveLength(2)
  expect(t.store.db.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' })
})

it.each(['registered', 'spawned', 'written', 'returning'])('09: durable %s phase survives repeated openings without replay or timeout release', phase => {
  const t = fixture()
  const file = join(t.root, 'content.txt')
  t.save()
  t.store.set('native-recovery:1', { phase, result: 'unknown' })
  if (phase !== 'registered') t.store.set(actorKey(t.lease.id), {
    host: t.lease.host, id: t.lease.id, actors: [{ instance: randomUUID(), pid: process.pid, birth: processBirth(process.pid) }] })
  if (phase === 'written' || phase === 'returning') writeFileSync(file, 'one')
  t.lease.state = 'uncertain'
  t.save()
  for (let i = 0; i < 2; i++) {
    t.restart()
    expect(t.review().exited).toBe(false)
    expect(t.store.get('native-recovery:1')).toEqual({ phase, result: 'unknown' })
    expect(t.store.db.prepare('SELECT COUNT(*) AS n FROM effect').get()).toMatchObject({ n: 0 })
    if (phase === 'written' || phase === 'returning') expect(readFileSync(file, 'utf8')).toBe('one')
    else expect(existsSync(file)).toBe(false)
  }
})

it.each(['registered', 'spawned', 'written', 'returning'])('09: terminate the isolated host at %s; two real coordinator reopens never repeat a command', phase => {
  const t = fixture(), root = projectFileScope(t.root, '.')
  const request = { key: 'attempt', owner: 'u', root, reason: 'cli', claims: resourceClaims(root, ['output']),
    resources: [], authorization: 'approved', mode: 'native' as const, environment: 'local' }
  const held = resourcesFor(t.store).acquire(request)
  const module = pathToFileURL(resolve('src/executor/resource-actors.ts')).href
  const command = `
    const fs=require('node:fs'), join=require('node:path').join, [dir, phase]=process.argv.slice(1)
    process.stdin.once('data', () => {
      fs.appendFileSync(join(dir, 'calls'), '1')
      if (phase !== 'spawned') fs.appendFileSync(join(dir, 'output'), 'one')
      process.stdout.write('done')
    })
  `
  const host = `
    import { DatabaseSync } from 'node:sqlite'
    import { spawn } from 'node:child_process'
    import { recordActor, prepareActor } from '${module}'
    const [root, path, id, phase] = process.argv.slice(1), db = new DatabaseSync(path)
    const store = { path, get(key) { const row=db.prepare('SELECT value FROM kv WHERE key=?').get(key); return row && JSON.parse(row.value) },
      set(key, v) { db.prepare('INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(v)) },
      afterCommit(fn) { fn() } }
    const key = 'resource-lease:' + id, lease = { ...store.get(key), hostPid: process.pid }
    store.set(key, lease)
    store.set('native-recovery:one', { phase, result: 'unknown' })
    if (phase === 'registered') process.exit(17)
    store.set(key, { ...lease, pendingTools: ['command'] })
    const instance = crypto.randomUUID()
    prepareActor(instance, { store, id })
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(command)}, root, phase], { windowsHide: true })
    recordActor({ instance, resource: { child } }, { store, id })
    child.stdout.once('data', data => {
      if (phase === 'returning') store.set('tool-reply:one', { received: String(data), committed: false })
      process.exit(17)
    })
    child.stdin.end('run')
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', host, t.root, t.path, held.id, phase],
    { timeout: 15000, windowsHide: true, encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(17)
  for (let i = 0; i < 2; i++) {
    t.restart()
    const host = resourcesFor(t.store)
    host.probe(true)
    expect(host.ready({ ...request, key: 'another' }, () => true)).toBe(false)
    expect(host.ready({ ...request, key: 'unrelated', claims: resourceClaims(root, ['other']) }, () => true)).toBe(true)
    expect(t.store.get('native-recovery:one')).toEqual({ phase, result: 'unknown' })
    expect(t.store.get('tool-reply:one')).toEqual(phase === 'returning' ? { received: 'done', committed: false } : undefined)
    const content = (name: string) => existsSync(join(t.root, name)) ? readFileSync(join(t.root, name), 'utf8') : ''
    expect(content('calls')).toBe(phase === 'registered' ? '' : '1')
    expect(content('output')).toBe(phase === 'written' || phase === 'returning' ? 'one' : '')
    expect(t.store.db.prepare('SELECT count(*) n FROM effect').get()?.n).toBe(0)
  }
}, 30000)

it.each(['load-input-output-upgrade', 'check-attachment-update', 'check-chat-tools-update', 'check-qq-update', 'check-task-delivery-update'])(
  '11: %s checks pending leases before a legacy installation can replace files', script => {
    const t = fixture(), dir = join(t.root, '.local-cluster', 'data')
    mkdirSync(dir, { recursive: true })
    mkdirSync(join(t.root, '.cache'))
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    const action = script === 'check-attachment-update' ? 'before' : 'idle'
    const check = () => spawnSync(process.execPath, [resolve('scripts', script + '.mjs'), action],
      { cwd: t.root, timeout: 15000, windowsHide: true, encoding: 'utf8' })
    try {
      store.set(t.key, { ...t.lease, state: 'uncertain' })
      const blocked = check()
      expect(blocked.status).not.toBe(0)
      expect(blocked.stderr).toContain('Resource leases remain active or require review')
      store.set(t.key, { ...t.lease, state: 'released' })
      const open = check()
      expect(open.status, open.stderr).toBe(0)
      expect(JSON.parse(open.stdout).idle).toBe(true)
    } finally { store.close() }
  }, 35000)

it.runIf(process.platform === 'win32').each([true, false])('11: actual Windows rollback respects pending=%s and keeps the new approval and receipt', async pending => {
  const root = mkdtempSync(join(tmpdir(), 'agents-resource-update-'))
  cleanup.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const project = join(root, 'superagent'), data = join(project, '.local-cluster', 'data')
  const updates = join(project, '.local-cluster', 'updates'), staging = join(updates, 'staging', 'one')
  const status = join(updates, 'status.json'), archive = join(staging, 'patch.zip'), job = join(staging, 'job.json')
  const launcher = join(root, 'fixture.ps1'), marker = join(root, 'started'), pkg = join(project, 'package.json')
  mkdirSync(staging, { recursive: true })
  mkdirSync(data, { recursive: true })
  writeFileSync(pkg, '{"version":"1.3.1"}')
  const path = join(data, 'orchestrator.sqlite')
  new Store(path).close()
  const zip = new JSZip().file('superagent/package.json', '{"version":"1.3.2"}')
  const bytes = await zip.generateAsync({ type: 'nodebuffer' })
  writeFileSync(archive, bytes)
  const probe = createServer()
  await new Promise<void>(done => probe.listen(0, '127.0.0.1', done))
  const addr = probe.address()
  if (!addr || typeof addr === 'string') throw Error('missing test port')
  await new Promise<void>(done => probe.close(() => done()))
  writeFileSync(job, JSON.stringify({ schema: 1, from_version: '1.3.1', target_version: '1.3.2',
    patch_zip: archive, patch_sha256: createHash('sha256').update(bytes).digest('hex'), project_root: root, superagent_dir: project,
    port: addr.port, host_pid: 0, data_dir: data, status_file: status, staging_dir: staging, updates_dir: updates,
    backup_dir: join(updates, 'backups', 'before'), start_script: launcher }))
  const dataWriter = join(root, 'candidate.cjs')
  writeFileSync(dataWriter, `
    const db=new (require('node:sqlite').DatabaseSync)(process.argv[2])
    db.prepare('INSERT INTO cluster_approval(id,group_id,value) VALUES (?,?,?)').run('approval','t',JSON.stringify({actor:'owner'}))
    const add=db.prepare('INSERT INTO kv(key,value) VALUES (?,?)')
    add.run('native-recovery:receipt', JSON.stringify({result:'unknown'}))
    add.run('resource-lease:new', JSON.stringify({id:'new',state:'${pending ? 'uncertain' : 'released'}'}))
    db.close()
  `)
  writeFileSync(launcher, `param([switch]$NoBrowser, [int]$Port, [string]$DataDirectory)
if (Test-Path -LiteralPath '${marker}') { Set-Content -LiteralPath '${marker}' -Value 2; exit 5 }
Set-Content -LiteralPath '${marker}' -Value 1
& '${process.execPath}' '${dataWriter}' '${path}'
exit 3`)
  const result = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolve('scripts/apply-update.ps1'), '-JobFile', job],
    { windowsHide: true, timeout: 30000, encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(1)
  expect(JSON.parse(readFileSync(status, 'utf8')).error).toContain(pending ? 'database compatibility' : 'Restored version failed to start')
  expect(readFileSync(marker, 'utf8').trim()).toBe(pending ? '1' : '2')
  expect(JSON.parse(readFileSync(pkg, 'utf8')).version).toBe(pending ? '1.3.2' : '1.3.1')
  const store = new Store(path)
  try {
    expect(store.get('native-recovery:receipt')).toEqual({ result: 'unknown' })
    expect(store.cluster.approvals.list('t')).toEqual([{ actor: 'owner' }])
    expect(store.get('resource-lease:new')).toMatchObject({ state: pending ? 'uncertain' : 'released' })
  } finally { store.close() }
}, 40000)

it('13: a Docker inspection of the same stopped instance and project bind wakes only the blocked request once', async () => {
  const t = fixture(), host = resourcesFor(t.store), root = projectFileScope(t.root, '.')
  const request = { key: 'writer', owner: 'u', root, reason: 'docker', claims: resourceClaims(root, ['file']),
    resources: ['device:one'], authorization: 'a', mode: 'native' as const, environment: 'docker' }
  const lease = host.acquire(request)
  const target = 'f'.repeat(64)
  beginResourceOperation(t.store, lease.id, { kind: 'docker', target, mount: '/work', execution: randomUUID(),
    executableStamp: executableStamp(process.execPath) })
  const actor = { instance: randomUUID(), wrapper: 20212, wrapperBirth: '1234', nonce: randomUUID() }
  t.store.set<Actors>(actorKey(lease.id), { host: lease.host, id: lease.id, actors: [actor] })
  proveEmpty({ root: t.root, instance: actor.instance, nonce: actor.nonce })
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(Error(), { code: 'ESRCH' }) })
  vi.spyOn(environment, 'environmentCli').mockReturnValue(process.execPath)
  const docker = { id: target, platform: 'linux', state: 'running', pid: 1, running: true,
    mounts: [{ Type: 'bind', Source: t.root, Destination: '/work', RW: true }] }
  const check = vi.spyOn(environment, 'environmentOutput').mockImplementation(async () => JSON.stringify(docker))
  expect(host.finish(lease)).toBe(false)
  const next = { ...request, key: 'next', environment: 'local', mode: 'host' as const }
  let writes = 0
  const pending = host.wait(next, new AbortController().signal, () => {}).then(grant => {
    writes++
    writeFileSync(join(t.root, 'file'), 'serialized')
    host.finish(grant)
  })
  await vi.waitFor(() => expect(check).toHaveBeenCalled())
  expect(writes).toBe(0)
  Object.assign(docker, { id: '0'.repeat(64), state: 'exited', running: false, pid: 0 })
  host.review(lease.id, 'u')
  await Promise.resolve()
  docker.id = target
  docker.mounts[0]!.Destination = '/wrong'
  host.review(lease.id, 'u')
  await Promise.resolve()
  expect(writes).toBe(0)
  docker.mounts[0]!.Destination = '/work'
  host.review(lease.id, 'u')
  await pending
  expect(writes).toBe(1)
  expect(readFileSync(join(t.root, 'file'), 'utf8')).toBe('serialized')
  expect(check.mock.calls.every(call => call[1][0] === 'inspect')).toBe(true)
  expect(host.view('u').every(row => row.state === 'released')).toBe(true)
})

it('10: access denial, reused PID, changed evidence, pending tools and delegated operations fail closed', () => {
  const t = fixture()
  Object.assign(t.lease, { state: 'uncertain', assignmentId: 'a' })
  t.save()
  const actor = { instance: randomUUID(), wrapper: process.pid, pid: process.pid, birth: '1234', nonce: randomUUID() }
  const saved = { id: t.lease.id, host: t.lease.host, actors: [actor] }
  t.store.set(actorKey(t.lease.id), saved)
  proveEmpty({ root: t.root, instance: actor.instance, nonce: actor.nonce })
  expect(t.review().exited).toBe(false)
  const signal = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(Error(), { code: 'EPERM' }) })
  expect(t.review().exited).toBe(false)
  signal.mockImplementation(() => { throw Object.assign(Error(), { code: 'ESRCH' }) })
  expect(t.review().exited).toBe(true)
  t.lease.pendingTools = ['unfinished']
  t.save()
  expect(t.review().exited).toBe(false)
  t.lease.pendingTools = []
  t.save()
  t.store.set('cluster-native-child-lease:z', { assignment_id: 'a' })
  expect(t.review().exited).toBe(false)
  t.store.delete('cluster-native-child-lease:z')
  t.store.set('native-peer-pending:a', { question: 'q' })
  expect(t.review().exited).toBe(false)
  t.store.delete('native-peer-pending:a')
  t.store.set(actorKey(t.lease.id), { ...saved, host: randomUUID() })
  expect(t.review().exited).toBe(false)
})

it.each([true, false])('10: repeated checks retain a live foreign host (PID reuse=%s); an exit releases the idle lease and stops its timer', async reuse => {
  const t = fixture(), root = projectFileScope(t.root, '.')
  const hostPid = reuse ? process.pid : process.pid + 10, pid = hostPid + 1
  const actor = { instance: randomUUID(), pid, wrapper: pid, birth: '1234', nonce: randomUUID() }
  const held = { ...t.lease, key: 'old', owner: 'u', root, claims: resourceClaims(root, ['file']), resources: [], hostPid, host: randomUUID() }
  t.store.set(t.key, held)
  t.store.set<Actors>(actorKey(held.id), { host: held.host, id: held.id, actors: [actor] })
  proveEmpty({ root: t.root, instance: actor.instance, nonce: actor.nonce })
  let alive = true
  vi.spyOn(process, 'kill').mockImplementation(id => {
    if (alive && id === hostPid) return true
    throw Object.assign(Error(), { code: 'ESRCH' })
  })
  vi.useFakeTimers()
  try {
    const host = resourcesFor(t.store)
    host.probe(true)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(60000)
    expect(t.store.get(t.key)).toMatchObject({ state: 'uncertain', last: '原宿主未确认退出。' })
    expect(findActiveWork(t.store)).toContain('写入占用')
    t.restart()
    expect(vi.getTimerCount()).toBe(0)
    resourcesFor(t.store)
    expect(vi.getTimerCount()).toBe(1)
    t.store.db.exec("CREATE TRIGGER fail_release BEFORE UPDATE ON kv WHEN new.key GLOB 'resource-lease:*' BEGIN SELECT RAISE(ABORT,'still locked'); END")
    alive = false
    await vi.advanceTimersByTimeAsync(4000)
    expect(findActiveWork(t.store)).toContain('写入占用')
    t.store.db.exec('DROP TRIGGER fail_release')
    await vi.advanceTimersByTimeAsync(32000)
    expect(t.store.get(t.key)).toMatchObject({ state: 'released' })
    expect(vi.getTimerCount()).toBe(0)
    expect(t.store.db.prepare('SELECT COUNT(*) AS count FROM effect').get()?.count).toBe(0)
  } finally { vi.useRealTimers() }
})

it('09+13: a confirmed OS boot replaces local PID evidence only, never a device or pending tool receipt', () => {
  const t = fixture(), boot = Date.now()
  t.lease.since = boot - 60_000
  t.save()
  t.store.set('resource-spawn:' + t.lease.id + ':' + randomUUID(), 'starting')
  const verify = () => reviewExecutionEvidence(t.store, t.lease, boot)
  expect(verify()?.exited).toBe(false)
  const device = { kind: 'device' as const, target: 'owned-simulator', execution: randomUUID() }
  const token = beginResourceOperation(t.store, t.lease.id, device)
  t.lease.since = boot - 60_001
  t.save()
  expect(verify()?.exited).toBe(false)
  t.lease.pendingTools = ['request']
  t.save()
  expect(completeResourceOperation(t.store, t.lease.id, token, device, 'cancelled')).toBe(true)
  expect(verify()?.exited).toBe(false)
  t.lease.pendingTools = []
  t.save()
  expect(verify()?.exited).toBe(true)
  expect(t.store.get(t.key)).toEqual(t.lease)
})

it.each(['local', 'conda', 'docker', 'device', 'port', 'remote'])('13: %s requires the actual executor and matching external terminal evidence', kind => {
  const t = fixture()
  const wrapper = 621, pid = 622
  t.lease.environment = kind === 'conda' || kind === 'docker' ? kind : 'local'
  t.save()
  const identity = kind === 'docker' ? { kind, target: 'a'.repeat(64), mount: 'project:/work', execution: randomUUID() } as const :
    { kind: kind as 'device' | 'port' | 'remote', target: 'emulator', execution: randomUUID() }
  const token = ['local', 'conda'].includes(kind) ? undefined : beginResourceOperation(t.store, t.lease.id, identity)
  const actor = { instance: randomUUID(), wrapper, wrapperBirth: '61', pid, birth: '62', nonce: randomUUID() }
  t.store.set<Actors>(actorKey(t.lease.id), { host: t.lease.host, id: t.lease.id, actors: [actor] })
  t.lease.state = 'uncertain'
  t.save()
  const live = new Set([pid])
  vi.spyOn(process, 'kill').mockImplementation(id => {
    if (live.has(id)) return true
    throw Object.assign(Error(), { code: 'ESRCH' })
  })
  expect(t.review().exited).toBe(false)
  live.clear()
  expect(t.review().exited).toBe(false)
  proveEmpty({ root: t.root, instance: actor.instance, nonce: actor.nonce })
  if (token) {
    expect(t.review().exited).toBe(false)
    const finish = (id: string, receipt: ExternalIdentity) => completeResourceOperation(t.store, id, token, receipt, 'failed')
    expect(finish('another', identity)).toBe(false)
    expect(finish(t.lease.id, { ...identity, execution: randomUUID() })).toBe(false)
    if (identity.kind === 'docker') expect(finish(t.lease.id, { ...identity, mount: 'project:/other' })).toBe(false)
    expect(t.review().exited).toBe(false)
    expect(finish(t.lease.id, identity)).toBe(true)
    expect(finish(t.lease.id, identity)).toBe(false)
  }
  expect(t.review().exited).toBe(true)
  expect(t.store.get(t.key)).toEqual(t.lease)
})

it('10: pooled process is registered under its actual owner before the turn and cannot be adopted by a stale callback', async () => {
  const t = fixture(), pool = new RuntimePool(0, 0, t.store.db)
  t.save()
  const lease = withResourceExecution(t.store, t.lease.id, () => pool.acquire('scope', 'dsh:identity', undefined, () => {
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume();setTimeout(()=>process.exit(9),15000).unref()'], { windowsHide: true })
    const done = once(child, 'exit')
    return { child, healthy: () => child.connected, async close() { child.stdin.end(); await done } }
  }))
  cleanup.push(() => lease.release())
  lease.confirm('thread')
  const { actors } = t.store.get<Actors>(actorKey(t.lease.id))!
  expect(actors).toHaveLength(1)
  expect(actors[0]!.pid).toBe(lease.resource.child.pid)
  expect(actors[0]!.ownerKey).toMatch(/^cluster-native-owner:/)
  t.lease.state = 'uncertain'
  t.save()
  expect(t.review().exited).toBe(false)
  expect(() => lease.confirm('thread')).toThrow('占用已失效')
  await lease.release()
  if (process.platform === 'win32') await vi.waitFor(() => expect(t.review().exited).toBe(true), { timeout: 5000 })
  else expect(t.review().exited).toBe(false)
  await pool.close()
})

it('09: failed admission suppresses spawn; failing process identity persistence cannot expose a later writer', async () => {
  const t = fixture(), pool = new RuntimePool(0, 0, t.store.db)
  const root = projectFileScope(t.root, '.'), host = resourcesFor(t.store)
  const request = { key: 'writer', owner: 'u', root, reason: 'native', claims: resourceClaims(root, ['one']),
    resources: [], authorization: 'a', mode: 'native' as const, environment: 'local' }
  const lease = host.acquire(request)
  let count = 0
  const start = () => withResourceExecution(t.store, lease.id, () => pool.acquire('scope', 'runtime:bound', undefined, () => {
    count++
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume();setTimeout(()=>process.exit(9),15000).unref()'], { windowsHide: true })
    const done = once(child, 'exit')
    return { child, healthy: () => true, async close() { child.stdin.end(); await done } }
  }))
  t.store.db.exec("CREATE TRIGGER fail_start BEFORE INSERT ON kv WHEN new.key GLOB 'resource-spawn:*' BEGIN SELECT RAISE(ABORT,'before spawn'); END")
  expect(start).toThrow('before spawn')
  expect(count).toBe(0)
  t.store.db.exec("DROP TRIGGER fail_start; CREATE TRIGGER fail_bind BEFORE INSERT ON kv WHEN new.key GLOB 'resource-actors:*' BEGIN SELECT RAISE(ABORT,'after spawn'); END")
  expect(start).toThrow('after spawn')
  expect(count).toBe(1)
  await pool.close()
  expect(host.finish(lease)).toBe(false)
  for (let i = 0; i < 2; i++) {
    t.restart()
    const reopened = resourcesFor(t.store)
    reopened.probe(true)
    expect(reopened.ready({ ...request, key: 'next' }, () => true)).toBe(false)
    expect(reopened.view('u').find(row => row.id === lease.id)?.last_check).toContain('持久化')
    expect(count).toBe(1)
  }
})

it('06: queue wakeups and other conversations never inherit the current process lease', async () => {
  const t = fixture(), effects = new Effects(t.store, new HealthBoard()), host = resourcesFor(t.store)
  const seen: unknown[] = []
  effects.handle('relay', async () => { seen.push(resourceExecution()) })
  host.subscribe(() => { seen.push(resourceExecution()) })
  const root = projectFileScope(t.root, '.')
  const lease = host.acquire({ key: 'writer', owner: 'u', root, reason: 'native', claims: resourceClaims(root, ['one']),
    resources: [], authorization: 'a', mode: 'native' as const })
  await withResourceExecution(t.store, lease.id, async () => {
    expect(resourceExecution()?.id).toBe(lease.id)
    host.finish(lease)
    effects.start()
    effects.enqueue('relay', 'out', { text: 'x' })
    await effects.idle()
    expect(resourceExecution()?.id).toBe(lease.id)
  })
  await effects.drain()
  expect(seen).toEqual([undefined, undefined])
})

it('09+10: crash the synthetic host, keep a real descendant alive, then certify the empty tree after two reopens', async () => {
  const t = fixture()
  t.save()
  const actorModule = pathToFileURL(resolve('src/executor/resource-actors.ts')).href
  const code = `
    import { DatabaseSync } from 'node:sqlite'
    import { spawn } from 'node:child_process'
    import { writeFileSync, existsSync } from 'node:fs'
    import { join } from 'node:path'
    import { recordActor, watchingTree } from '${actorModule}'
    const [root, path, id] = process.argv.slice(1)
    const db = new DatabaseSync(path)
    const store = { path, get(name) { const row = db.prepare('SELECT value FROM kv WHERE key=?').get(name); return row && JSON.parse(row.value) },
      set(name, value) { db.prepare('INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(name, JSON.stringify(value)) } }
    store.set('resource-lease:' + id, { ...store.get('resource-lease:' + id), hostPid: process.pid })
    const instance = crypto.randomUUID()
    const actor = spawn(process.execPath, [join(root, 'actor.cjs'), root], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
    recordActor({ instance, resource: { child: actor } }, { store, id })
    const deadline = Date.now() + 12000
    const wait = setInterval(() => {
      if (Date.now() > deadline) process.exit(9)
      if (!existsSync(join(root, 'descendant')) || process.platform === 'win32' && !watchingTree(instance)) return
      db.close()
      process.exit(17)
    }, 50)
    actor.stdin.write("go")
  `
  const wrapper = `const {spawn}=require('node:child_process'), {join}=require('node:path'), root=process.argv[2]
    process.stdin.once('data', () => {
      const next = spawn(process.execPath, [join(root, 'writer.cjs'), root], { detached: true, stdio: 'ignore', windowsHide:true })
      next.unref()
    })
    setInterval(() => { if (require('node:fs').existsSync(join(root, 'stop-wrapper'))) process.exit(0) }, 30)
    setTimeout(()=>process.exit(9), 25000)`
  const writer = `const {join}=require('node:path'), f=require('node:fs'), root=process.argv[2]
    f.writeFileSync(join(root,'descendant'), String(process.pid))
    setInterval(() => {
      if (f.existsSync(join(root, 'done'))) { f.appendFileSync(join(root,'output'),'one'); process.exit(0) }
    }, 30)
    setTimeout(()=>process.exit(9), 25000)`
  writeFileSync(join(t.root, 'actor.cjs'), wrapper)
  writeFileSync(join(t.root, 'writer.cjs'), writer)
  const fake = spawn(process.execPath, ['--input-type=module', '-e', code, t.root, t.path, t.lease.id], { windowsHide: true })
  let error = ''
  fake.stderr.on('data', chunk => { error += chunk })
  try {
    const [exit] = await once(fake, 'exit')
    expect(exit, error).toBe(17)
    t.restart()
    Object.assign(t.lease, t.store.get(t.key))
    expect(t.review().exited).toBe(false)
    writeFileSync(join(t.root, 'stop-wrapper'), 'exit')
    const { actors } = t.store.get<Actors>(actorKey(t.lease.id))!
    await vi.waitFor(() => expect(() => process.kill(actors[0]!.wrapper!, 0)).toThrow(), { timeout: 7000 })
    t.restart()
    expect(t.review().exited).toBe(false)
    expect(process.kill(Number(readFileSync(join(t.root, 'descendant'), 'utf8')), 0)).toBe(true)
    writeFileSync(join(t.root, 'done'), 'exit')
    await vi.waitFor(() => expect(readFileSync(join(t.root, 'output'), 'utf8')).toBe('one'), { timeout: 7000 })
    if (process.platform === 'win32') await vi.waitFor(() => expect(t.review().exited).toBe(true), { timeout: 7000 })
    else expect(t.review().exited).toBe(false)
    expect(t.store.db.prepare('SELECT count(*) n FROM effect').get()).toMatchObject({ n: 0 })
  } finally {
    writeFileSync(join(t.root, 'stop-wrapper'), 'exit')
    writeFileSync(join(t.root, 'done'), 'exit')
  }
}, 40000)
