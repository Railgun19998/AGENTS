import { afterEach, expect, it, vi } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { resourceClaims, resourcesFor, type ResourceLease, type ResourceRequest } from '../src/cluster/resource-coordinator.ts'
import { projectFileScope } from '../src/cluster/file-handoff.ts'
import { reviewExecutionEvidence } from '../src/executor/resource-evidence.ts'
import { beginResourceOperation, completeResourceOperation } from '../src/executor/resource-operations.ts'
import { withResourceExecution } from '../src/executor/resource-actors.ts'
import { ResourceChannel } from '../src/cluster/resource-session.ts'
import { resourceKey } from '../src/cluster/resource-key.ts'
import { missingProcess, RuntimePool } from '../src/cluster/runtime-pool.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const close of cleanups.splice(0).reverse()) close()
})

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'agents-workspace-lease-'))
  const root = projectFileScope(dir, '.'), db = join(root, 'fixture.sqlite')
  let store = new Store(db)
  cleanups.push(() => { store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) })
  const request = (key: string, file: string, mode: ResourceRequest['mode'] = 'native'): ResourceRequest =>
    ({ key, mode, root, owner: 'tester', projectId: 'test', authorization: 'test-grant', environment: 'local',
      claims: resourceClaims(root, [file]), resources: [], reason: 'test fixture' })
  return { dir, root, db, request, get store() { return store }, get c() { return resourcesFor(store) },
    reopen() { if (store.db.isOpen) store.close(); store = new Store(db) },
    get lease() { return store.get<ResourceLease>(store.keys('resource-lease:')[0]!)! } }
}

function interrupted(phase: string) {
  const t = fixture()
  if (phase === 'descendant') {
    writeFileSync(join(t.root, 'owned-wrapper.cjs'), [
      "const fs = require('node:fs')",
      "const poll = setInterval(() => {",
      "  if (!fs.existsSync('allow')) return",
      "  clearInterval(poll)",
      "  const child = require('node:child_process').spawn(process.execPath, ['owned-writer.cjs'],",
      "    { windowsHide: true, detached: true, stdio: 'ignore' })",
      "  child.unref()",
      "  setInterval(() => { if (fs.existsSync('exit-wrapper')) process.exit(0) }, 25)",
      "}, 25)",
      "setTimeout(() => process.exit(9), 30000)",
    ].join('\n'))
    writeFileSync(join(t.root, 'owned-writer.cjs'), [
      "const fs = require('node:fs')",
      "fs.writeFileSync('descendant', String(process.pid))",
      "setInterval(() => { if (fs.existsSync('finish')) { fs.appendFileSync('X','1'); process.exit(0) } }, 25)",
      "setTimeout(() => process.exit(9), 30000)",
    ].join('\n'))
  }
  t.store.close()
  const script = `
    import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { spawn } from 'node:child_process'
    import { setTimeout as delay } from 'node:timers/promises'
    import { randomUUID } from 'node:crypto'
    import * as effects from './src/executor/resource-actors.ts'
    import { beginResourceOperation } from './src/executor/resource-operations.ts'
    import { Store } from './src/app/store.ts'
    import { resourceClaims, resourcesFor } from './src/cluster/resource-coordinator.ts'
    import { ResourceChannel } from './src/cluster/resource-session.ts'
    const [db, root, phase] = process.argv.slice(1)
    const store = new Store(db), c = resourcesFor(store)
    const request = { key:'attempt', root, mode:'native', owner:'tester', environment:'local', authorization:'test-grant',
      claims:resourceClaims(root,['X']),resources:[],reason:'controlled interruption' }
    store.db.prepare('INSERT INTO cluster_approval(id,group_id,value) VALUES(?,?,?)').run('a','g','{"decision":"approve"}')
    store.set('native-recovery:test',{result:'unknown',attempts:1})
    if (phase === 'reserved') c.acquire(request)
    else if (['intent','created','bound','admitted','descendant'].includes(phase)) {
      const lease = c.acquire(request), instance = randomUUID(), target = { store, id: lease.id }
      effects.prepareActor(instance, target)
      if (phase === 'intent') process.exit(17)
      const script = "const fs=require('node:fs'); setInterval(()=>{if(fs.existsSync('stop'))process.exit(0)},20); setTimeout(()=>process.exit(9),25000)"
      const child = spawn(process.execPath, phase === 'descendant' ? ['owned-wrapper.cjs'] : ['-e', script],
        { cwd: root, stdio:'ignore', windowsHide:true, detached:true })
      child.unref()
      store.set('fixture-worker', child.pid)
      if (phase === 'created') process.exit(17)
      effects.recordActor({ resource: { child }, instance }, target)
      const until = Date.now()+12000
      while (!effects.watchingTree(instance)) {
        if (Date.now() > until) process.exit(19)
        await delay(25)
      }
      if (phase === 'admitted' || phase === 'descendant') effects.admitActor(instance, target)
      if (phase === 'descendant') {
        writeFileSync(join(root, 'allow'), '1')
        while (!existsSync(join(root, 'descendant'))) {
          if (Date.now() > until) process.exit(21)
          await delay(25)
        }
      }
    } else {
      const channel = new ResourceChannel(store, request, new AbortController().signal, () => {})
      const tool = { kind:'write', paths:['X'], full:false, callId:'controlled-write' }
      await channel.handle({...tool,phase:'acquire'})
      await channel.handle({...tool,phase:'check'})
      if (phase === 'external') {
        const id = store.keys('resource-lease:')[0].slice('resource-lease:'.length)
        const identity = { kind:'remote', execution:randomUUID(), target:'owned-simulator' }
        const token = beginResourceOperation(store,id,identity)
        store.set('fixture-remote',{token,identity})
      }
      appendFileSync(join(root,'X'),'1')
    }
    process.exit(17)
  `
  const crashed = spawnSync(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script, t.db, t.root, phase],
    { windowsHide: true, encoding: 'utf8', timeout: 20000,
      env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TMP: t.dir, TEMP: t.dir, HOME: t.dir, USERPROFILE: t.dir } })
  t.reopen()
  expect(crashed.status, crashed.stderr).toBe(17)
  return t
}

it.each(['reserved', 'written'])('W23/W24/W31: dead fixture host after %s has no remaining writer, never replay its result', phase => {
  const t = interrupted(phase)
  for (let pass = 1; pass <= 2; pass++, t.reopen()) {
    t.c.probe(true)
    const target = join(t.dir, 'X')
    expect(existsSync(target) ? readFileSync(target, 'utf8') : '').toBe(phase === 'written' ? '1' : '')
    expect(t.store.cluster.approvals.list('g')).toEqual([{ decision: 'approve' }])
    expect(t.store.get('native-recovery:test')).toEqual({ result: 'unknown', attempts: 1 })
    expect(t.store.db.prepare('SELECT count(*) n FROM effect').get()?.n).toBe(0)
    expect(t.c.ready(t.request('next', 'X'), () => true)).toBe(true)
    expect(t.lease.state).toBe('released')
    if (phase === 'written') {
      expect(t.lease.pendingTools).toEqual(['controlled-write'])
      expect(t.lease.recoveredTools).toMatchObject([{ callId: 'controlled-write', result: 'unknown' }])
    }
  }
}, 30000)

it.runIf(process.platform === 'win32').each(['intent', 'created', 'bound', 'admitted'])(
  'W23/W25/W31: interrupt after %s and reopen twice, observe actual writer lifetime', async phase => {
    const t = interrupted(phase), pid = t.store.get<number>('fixture-worker')
    const stop = () => writeFileSync(join(t.root, 'stop'), 'done')
    try {
      for (let pass = 0; pass < 2; pass++, t.reopen()) {
        t.c.probe(true)
        if (phase !== 'intent') expect(pid && missingProcess(pid)).toBe(false)
        expect(t.c.ready(t.request('next', 'X'), () => true)).toBe(false)
        expect(t.c.ready(t.request('other', 'Y'), () => true)).toBe(true)
        expect(t.store.get(t.store.keys('resource-spawn:')[0]!)).toBe(['intent', 'created'].includes(phase) ? 'starting' : phase)
        expect(t.store.get('native-recovery:test')).toEqual({ result: 'unknown', attempts: 1 })
        expect(t.store.cluster.approvals.list('g')).toEqual([{ decision: 'approve' }])
        expect(t.store.db.prepare('SELECT count(*) n FROM effect').get()?.n).toBe(0)
        expect(existsSync(join(t.root, 'X'))).toBe(false)
      }
      stop()
      if (pid) await vi.waitFor(() => expect(missingProcess(pid)).toBe(true), { timeout: 5000 })
      if (['intent', 'created'].includes(phase)) {
        t.c.probe(true)
        expect(t.lease.state).toBe('uncertain')
        expect(reviewExecutionEvidence(t.store, t.lease, Date.now() + 61000)?.exited).toBe(true)
        expect(t.lease.state).toBe('uncertain')
      } else {
        const original = t.lease.id
        let runs = 0
        const legal = t.c.wait(t.request('next', 'X'), AbortSignal.timeout(12000), () => {}).then(l => {
          runs++; t.c.finish(l)
        })
        await legal
        expect(runs).toBe(1)
        expect(t.store.get<ResourceLease>('resource-lease:' + original)?.state).toBe('released')
      }
    } finally { stop() }
  }, 40000)

it.runIf(process.platform === 'win32')('W25 W40: a child file hook can outlive the launcher and must be drained before release', async () => {
  const t = fixture(), lease = t.c.acquire(t.request('cli', 'X')), pool = new RuntimePool(0, 0, t.store.db)
  const code = [
    "process.stdin.once('data', () => {",
    "  const child = require('node:child_process').spawn(process.execPath, ['-e',",
    "    \"setTimeout(()=>require('node:fs').appendFileSync('X','1'), 200)\"],",
    "    { detached: true, stdio: 'ignore', windowsHide: true })",
    "  child.unref()",
    "  process.exit(0)",
    "})",
  ].join('\n')
  try {
    const turn = withResourceExecution(t.store, lease.id, () => pool.acquire('scope', 'cli:fixture', undefined, () => {
      const child = spawn(process.execPath, ['-e', code], { cwd: t.dir, windowsHide: true })
      const done = once(child, 'exit')
      return { child, healthy: () => true, async close() { child.stdin.end('run'); await done } }
    }))
    await turn.release()
    expect(readFileSync(join(t.root, 'X'), 'utf8')).toBe('1')
    expect(t.c.finish(lease)).toBe(true)
  } finally { await pool.close() }
}, 15_000)

it.runIf(process.platform === 'win32')('W25 W35: only descendant exit wakes the current waiter after two host reopens', async () => {
  const t = interrupted('descendant')
  const wrapper = t.store.get<number>('fixture-worker')!, writer = Number(readFileSync(join(t.root, 'descendant'), 'utf8'))
  const release = (name: string) => writeFileSync(join(t.root, name), '1')
  let calls = 0
  try {
    t.c.probe(true)
    expect(t.c.ready(t.request('after', 'X'), () => true)).toBe(false)
    release('exit-wrapper')
    await vi.waitFor(() => expect(missingProcess(wrapper)).toBe(true), { timeout: 5000 })
    t.reopen()
    const lease = t.lease
    t.c.probe(true)
    expect(missingProcess(writer)).toBe(false)
    expect(t.c.ready(t.request('after', 'X'), () => true)).toBe(false)
    const start = Date.now()
    const run = t.c.wait(t.request('after', 'X'), AbortSignal.timeout(15_000), () => {}).then(grant => {
      calls++
      expect(readFileSync(join(t.root, 'X'), 'utf8')).toBe('1')
      expect(t.c.finish(grant)).toBe(true)
    })
    t.c.review(lease.id, 'tester')
    expect(calls).toBe(0)
    release('finish')
    await run
    expect(calls).toBe(1)
    expect(t.store.get<ResourceLease>('resource-lease:' + lease.id)?.state).toBe('released')
    expect(t.store.get('native-recovery:test')).toEqual({ result: 'unknown', attempts: 1 })
    expect(t.store.cluster.approvals.list('g')).toEqual([{ decision: 'approve' }])
    console.log('descendant exit', JSON.stringify({ wrapper, writer, calls, wait: Date.now() - start, original: lease.id }))
  } finally { release('exit-wrapper'); release('finish') }
}, 45_000)

it('W24/W26/W31/W43: a remote action keeps a dead local tool protected until its own matching receipt', () => {
  const t = interrupted('external')
  const op = t.store.get<{token: string; identity: {kind: 'remote'; target: string; execution: string}}>('fixture-remote')!
  for (let pass = 0; pass < 2; pass++, t.reopen()) {
    t.c.probe(true)
    expect(t.c.ready(t.request('next', 'X'), () => true)).toBe(false)
    expect(reviewExecutionEvidence(t.store, t.lease, Date.now() + 61000)?.exited).toBe(false)
    expect(completeResourceOperation(t.store, t.lease.id, op.token, { ...op.identity, execution: 'stale' }, 'exited')).toBe(false)
    expect(readFileSync(join(t.root, 'X'), 'utf8')).toBe('1')
  }
  expect(completeResourceOperation(t.store, t.lease.id, op.token, op.identity, 'exited')).toBe(true)
  expect(completeResourceOperation(t.store, t.lease.id, op.token, op.identity, 'exited')).toBe(false)
  t.c.probe(true)
  expect(t.lease.state).toBe('released')
  expect(t.lease.recoveredTools).toMatchObject([{ result: 'unknown' }])
  expect(t.store.get('native-recovery:test')).toEqual({ result: 'unknown', attempts: 1 })
  expect(readFileSync(join(t.root, 'X'), 'utf8')).toBe('1')
}, 30000)

it('W26/W42/W43: a reopened host may record an exact prior receipt but cannot start another action with that lease', () => {
  const t = fixture(), first = t.c.acquire(t.request('command', 'X'))
  const identity = { kind: 'device' as const, target: 'simulator', execution: 'controlled' }
  expect(() => t.store.atomic(() => beginResourceOperation(t.store, first.id, identity))).toThrow()
  const token = beginResourceOperation(t.store, first.id, identity)
  t.reopen()
  let calls = 0
  expect(() => withResourceExecution(t.store, first.id, () => calls++)).toThrow()
  expect(() => beginResourceOperation(t.store, first.id, identity)).toThrow()
  expect(completeResourceOperation(t.store, first.id, token, identity, 'exited')).toBe(true)
  expect(calls).toBe(0)
})

it.each(['X', 'Y'])('W32: a previous host with the same attempt key gates %s in preflight without a self-cycle', path => {
  const t = fixture(), first = t.c.acquire(t.request('same-attempt', 'X', 'host'))
  t.reopen()
  const prior = t.request('same-attempt', path)
  expect(t.c.ready(prior, () => true)).toBe(false)
  expect(() => t.c.acquire(prior)).toThrow('资源冲突')
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(Error(), { code: 'ESRCH' }) })
  t.c.probe(true)
  expect(t.c.ready(prior, () => true)).toBe(true)
  const replacement = t.c.acquire(prior)
  expect(t.c.finish(first)).toBe(false)
  expect(t.c.assert(replacement).id).toBe(replacement.id)
  expect(t.c.finish(replacement)).toBe(true)
  expect(t.c.view('tester')).toEqual([])
})

it('W05/W28/W33: linked worktrees share maintenance and serialize a ref, deny a real mixed dependency cycle', () => {
  const t = fixture()
  const git = 'git:' + '1'.repeat(64) + ':', ref = git + 'ref-' + 'a'.repeat(64)
  const names = ['admin', 'private-' + 'b'.repeat(64), 'private-' + 'c'.repeat(64), 'ref-' + 'a'.repeat(64)]
  const requests = names.map((name, i) => ({ ...t.request('tree' + i, 'file' + i), resources: [git + name] }))
  const leases = requests.map(r => t.c.acquire(r))
  const maintenance = { ...t.request('maintenance', 'result'), resources: [git + 'maintenance', 'device:test'] }
  expect(resourceKey.test(maintenance.resources[0]!)).toBe(false)
  expect(resourceKey.test(ref)).toBe(false)
  expect(t.c.view('tester').map(l => l.resources.at(-1)?.name)).toEqual(Array(4).fill('宿主管理的 Git 操作'))
  expect(t.c.ready({ ...t.request('other-ref', 'other'), resources: [ref] }, () => true)).toBe(false)
  t.c.forget('other-ref')
  expect(t.c.ready(maintenance, () => true)).toBe(false)
  t.c.forget('maintenance')
  const release = t.c.depend('tree1', 'parent')
  t.c.depend('tree1', 'parent')
  release()
  t.c.depend('parent', 'child')
  t.c.depend('child', 'integration')
  t.c.depend('integration', 'verification')
  t.c.depend('verification', 'cleanup')
  t.c.depend('cleanup', 'maintenance')
  expect(() => t.c.ready(maintenance, () => true)).toThrow('循环')
  expect(t.c.view('tester').filter(l => l.state === 'waiting')).toEqual([])
  const free = t.c.acquire({ ...t.request('independent', 'result'), resources: ['device:test'] })
  t.c.finish(free)
  for (const l of leases) expect(t.c.finish(l)).toBe(true)
  const lock = t.c.acquire(maintenance)
  for (const request of requests) expect(() => t.c.acquire(request)).toThrow('资源冲突')
  t.c.finish(lock)
  expect(t.c.view('tester')).toEqual([])
})

it('W26/W35: manual release, stale terminal, cancellation and wakeups issue the eligible writer once', async () => {
  const t = fixture(), first = t.c.acquire(t.request('previous', 'X', 'host'))
  t.reopen()
  const stop = new AbortController(), ready = new AbortController()
  const withdrawn = t.c.wait(t.request('withdrawn', 'X'), stop.signal, () => {})
  let issued = 0
  const granted = t.c.wait(t.request('queued', 'X'), ready.signal, () => {}).then(lease => {
    issued++
    expect(t.c.finish(first)).toBe(false)
    expect(t.c.finish({ ...lease, host: first.host })).toBe(false)
    expect(t.c.assert(lease).id).toBe(lease.id)
    t.c.finish(lease)
  })
  const id = t.c.view('tester').find(row => row.state === 'waiting' && row.reason)?.id
  expect(id).toBeTruthy()
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(Error(), { code: 'ESRCH' }) })
  t.c.review(first.id, 'tester')
  t.c.cancel(id!, 'tester')
  stop.abort()
  for (let i = 0; i < 20; i++) t.c.probe(true)
  await expect(withdrawn).rejects.toThrow('取消')
  await granted
  expect(issued).toBe(1)
  expect(t.store.keys('resource-lease:')).toHaveLength(2)
  expect(t.c.view('tester')).toEqual([])
})

it('W42: stale tool generation and changed grants cannot issue a second side effect', async () => {
  const t = fixture(), base = t.request('test', 'file', 'host')
  let valid = true
  const grant = () => { if (!valid) throw new Error('revoked') }
  const event = { phase: 'acquire' as const, callId: 'same-call', kind: 'edit' as const, paths: ['file'], full: true }
  const tool = new ResourceChannel(t.store, base, new AbortController().signal, grant)
  await tool.handle(event)
  const old = t.lease
  expect(old.toolWriters).toMatchObject([{ id: old.id, actor: 'host', pid: process.pid, kind: 'edit' }])
  await expect(tool.handle(event)).rejects.toThrow('已使用')
  valid = false
  await expect(tool.handle({ ...event, phase: 'check' })).rejects.toThrow('revoked')
  await tool.handle({ ...event, phase: 'release' })
  tool.close()
  valid = true
  const next = new ResourceChannel(t.store, base, new AbortController().signal, grant)
  await next.handle(event)
  await expect(tool.handle({ ...event, phase: 'release' })).rejects.toThrow('身份')
  expect(t.c.view('tester')).toHaveLength(1)
  await next.handle({ ...event, phase: 'release' })
  expect(next.close()).toBe(false)
  expect(t.c.view('tester')).toEqual([])
  expect(existsSync(join(t.root, 'file'))).toBe(false)
})

it('W34: a root waiter behind unconfirmed X admits unrelated Y and regains its place once X exits', () => {
  const t = fixture(), first = t.c.acquire(t.request('previous', 'X', 'host'))
  t.reopen()
  const root = t.request('root', '.')
  expect(t.c.ready(root, () => true)).toBe(false)
  const original = t.c.view('tester').find(row => row.state === 'waiting')!
  const order = []
  for (let i = 0; i < 16; i++) {
    const r = t.request('early-' + i, 'Y')
    expect(t.c.ready(r, () => true)).toBe(true)
    const l = t.c.acquire(r)
    order.push(l.key)
    t.c.finish(l)
  }
  expect(t.c.view('tester').find(row => row.state === 'waiting')).toMatchObject({ id: original.id, since: original.since })
  vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(Error(), { code: 'ESRCH' }) })
  t.c.review(first.id, 'tester')
  for (let i = 0; i < 16; i++) expect(t.c.ready(t.request('late-' + i, 'Y'), () => true)).toBe(false)
  const grant = t.c.acquire(root)
  order.push(grant.key)
  t.c.finish(grant)
  for (let i = 0; i < 16; i++) {
    const l = t.c.acquire(t.request('late-' + i, 'Y'))
    order.push(l.key)
    t.c.finish(l)
  }
  console.log(JSON.stringify({ pid: process.pid, order, waitMs: grant.since - original.since, since: original.since, start: grant.since }))
  expect(order.indexOf('root')).toBe(16)
  expect(t.c.view('tester')).toEqual([])
})

