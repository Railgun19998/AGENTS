/** All projects, databases, actors and inputs are owned by the temporary fixture. */
import { afterEach, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RuntimePool } from '../src/cluster/runtime-pool.ts'
import { withResourceExecution } from '../src/executor/resource-exit.ts'
import { publishIntegration } from '../src/cluster/workspace-publish.ts'
import { resourceClaims, resourcesFor, type ResourceLease, type ResourceRequest } from '../src/cluster/resource-coordinator.ts'
import { projectFileScope } from '../src/cluster/file-handoff.ts'
import { fileChanges } from '../src/cluster/file-changes.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { integrateWorkspaces, integrationHead, recordAcceptance } from '../src/cluster/workspace-integration.ts'
import { ToolResources } from '../src/executor/adapters/resource-tools.ts'
import { listWorkspaces, prepareWorkspace, transitionWorkspace } from '../src/cluster/workspace-store.ts'
import { CodexReasoner, type Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })
const owner = 'local-owner', project_id = 'delivery-project'
const answer = (output: unknown, thread: string = crypto.randomUUID()) => ({ output, thread_id: thread, turn_id: crypto.randomUUID() })
const ok = () => true
const read = (dir: string, path: string) => readFileSync(join(dir, path), 'utf8')
function host(run: Reasoner['run'] = async () => { throw Error('Unexpected dispatch') }) {
  const h = deliveryHost({ run }, undefined, true)
  cleanup.push(() => h.close())
  const root = projectFileScope(h.directory, '.'), c = resourcesFor(h.store)
  const request = (key: string, writes: string[], stable: string[] = []): ResourceRequest => ({
    key, root, owner, projectId: project_id, mode: 'host', authorization: key, claims: resourceClaims(root, writes, stable), resources: [], reason: key,
  })
  const app = (chatRun: Reasoner['run']) => {
    // Drive the same built-in runtime selection and Effects as the host.
    // No model, account, process or network is used by this controlled adapter.
    const reasoner = new CodexReasoner()
    reasoner.run = async (...args) => {
      const native = args[5]
      if (JSON.parse(args[1]).mode === 'chat') {
        if (native!.read_only) {
          expect(native!.directory).toBe(h.directory)
          expect(native!.resourcePaths).toEqual([])
          expect(JSON.stringify(args[2])).toContain('request_workspace')
          return answer({ response: { action: 'request_workspace' } }, native!.resumed_thread)
        }
        expect(native!.direct_workspace).toBe(true)
        expect(native!.isolated_workspace).toBeUndefined()
        expect(native!.directory).toBe(h.directory)
      }
      return chatRun(...args)
    }
    const instance = new Orchestrator(h.store, h.engine, reasoner, undefined, h.effects)
    cleanup.push(() => instance.closeAndDrain())
    return instance
  }
  return { ...h, root, c, request, app }
}

it('W03 W35: ordinary and task chat serialize writers on the original, preserve order, and do not redeliver input', async () => {
  const h = host(), gate = Promise.withResolvers<void>()
  const events: { goal: string; id: string; thread: string; root: string; lease: string; start: number; end?: number; prior?: string }[] = []
  const app = h.app(async (_role, text, _schema, _signal, config, native) => {
    const { mode, goal } = JSON.parse(text)
    if (mode !== 'chat') return answer({ reply: 'ok' })
    const root = native!.directory, thread = crypto.randomUUID()
    const lease = h.store.keys('resource-lease:').map(k => h.store.get<ResourceLease>(k)!)
      .find(l => l.state === 'active' && l.root === projectFileScope(root, '.'))!
    expect(lease.messageId).toBe(config!.input_id)
    expect(native!.resourceBoundary).toBe('workspace')
    expect(native!.resourcePaths).toEqual(['.'])
    const path = goal[0] + '.txt'
    const prior = existsSync(join(root, path)) ? read(root, path) : undefined
    const entry: typeof events[number] = { goal, id: (lease.conversationId ?? lease.taskId)!, thread, root, lease: lease.id, start: Date.now(), prior }
    events.push(entry)
    writeFileSync(join(root, path), (prior ?? '') + goal)
    if (goal !== 'A2') await gate.promise
    entry.end = Date.now()
    return answer({ response: { title: goal, reply: goal } }, thread)
  })
  const start = (text: string) => app.conversations.start({ project_id, text }, deliveryIdentity()).conversation.id
  const a = start('A1'), b = start('B1')
  app.conversations.send(a, { text: 'A2' }, deliveryIdentity())
  h.engine.submitTaskGoal({ project_id, goal: 'C1', mode: 'agent' }, deliveryIdentity())
  h.effects.start()
  try {
    for (let i = 0; i < 20; i++) { app.wake(); h.effects.kick() }
    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 10_000 })
    expect(events[0]!.root).toBe(h.directory)
    expect(events[0]!.end).toBeUndefined()
    expect(read(h.directory, events[0]!.goal[0] + '.txt')).toBe(events[0]!.goal)
    expect(h.c.ready(h.request('original', ['.']), ok)).toBe(false)
    h.c.forget('original')
  } finally { gate.resolve() }
  await h.effects.idle()
  await vi.waitFor(() => expect(events, JSON.stringify(app.conversations.page(a, owner).messages.map(m => [m.state, m.error]))).toHaveLength(4), { timeout: 10_000 })
  const pages = [a, b].map(id => app.conversations.page(id, owner).messages.map(m => [m.state, m.reply, m.error]))
  console.log('chat-entry', JSON.stringify({ host: process.pid, events, pages }))
  expect(pages).toEqual([[['replied', 'A1', undefined], ['replied', 'A2', undefined]], [['replied', 'B1', undefined]]])
  const a1 = events.find(e => e.goal === 'A1')!, a2 = events.find(e => e.goal === 'A2')!
  expect(a1.id).toBe(a)
  expect(a2.id).toBe(a)
  expect(a2.prior).toBe('A1')
  expect(a2.start).toBeGreaterThanOrEqual(a1.end!)
  expect(events.find(e => e.goal === 'B1')!.id).toBe(b)
  expect(new Set(events.map(e => e.thread)).size).toBe(4)
  expect(new Set(events.map(e => e.lease)).size).toBe(4)
  await vi.waitFor(() => expect(h.c.view(owner).filter(row => row.state !== 'released')).toEqual([]))
  expect(['A', 'B', 'C'].map(name => read(h.directory, name + '.txt'))).toEqual(['A1A2', 'B1', 'C1'])
  expect(events.map(e => e.goal).sort()).toEqual(['A1', 'A2', 'B1', 'C1'])
  for (const [index, event] of events.entries()) {
    expect(event.root).toBe(h.directory)
    if (index) expect(event.start).toBeGreaterThanOrEqual(events[index - 1]!.end!)
  }
  expect(h.store.keys('workspace-integration:')).toHaveLength(0)
  expect(listWorkspaces(h.store)).toHaveLength(0)
}, 30_000)

it('approves a project file in direct task chat without consulting a reviewer', async () => {
  const h = host()
  const seen: string[] = []
  const app = h.app(async (_role, raw, _schema, _signal, config, native) => {
    const input = JSON.parse(raw)
    if (input.purpose === 'permission_review') {
      expect(native).toBeUndefined()
      expect(config?.prompt_purpose).toBe('permission_review')
      expect(input.goal).toBe('检查并生成样例')
      seen.push('review')
      return answer({ risk: 'low', decision: 'approve', reason: '仅写入测试样例。' })
    }
    if (input.mode !== 'chat') return answer({ reply: 'ok' })
    expect(input.project.working_directory).toBe(native!.directory)
    expect(native!.permission_mode).toBe('auto')
    seen.push('direct')
    const decision = await native!.request('item/fileChange/requestApproval', { harnessTool: true, kind: 'edit', file: 'sample.txt' })
    expect(decision).toEqual({ decision: 'accept' })
    native!.event('item/started', { item: { type: 'fileChange', changes: [{ path: 'sample.txt' }] } })
    writeFileSync(join(native!.directory, 'sample.txt'), 'verified')
    return answer({ response: { title: '样例', reply: '已生成。' } })
  })
  const { task } = h.engine.submitTaskGoal({ project_id, goal: '检查并生成样例', mode: 'agent', permission_mode: 'auto' }, deliveryIdentity())
  h.effects.start()
  app.wake()
  await vi.waitFor(() => expect(['failed', 'completed']).toContain(h.store.cluster.groups.get(task.id)?.planning?.state), { timeout: 10_000 })
  await h.effects.idle()
  expect(seen, h.store.cluster.groups.get(task.id)?.planning?.diagnostic?.message).toEqual(['direct'])
  expect(read(h.directory, 'sample.txt')).toBe('verified')
  expect(fileChanges(h.store, task.id, owner).files).toMatchObject([{ path: 'sample.txt', kind: 'added' }])
}, 15_000)

it.each(['edit', 'replacement'])('W03: a concurrent user %s blocks a direct tool from overwriting the result', async change => {
  const h = host()
  writeFileSync(join(h.directory, 'x'), 'old')
  const app = h.app(async (_role, text, _schema, _signal, _config, native) => {
    if (JSON.parse(text).mode !== 'chat') return answer({ reply: 'ok' })
    const files = new ToolResources(native!.directory)
    await files.read(native!, 'x', async () => ({ isError: false }))
    if (change === 'replacement') renameSync(join(h.directory, 'x'), join(h.directory, 'old'))
    writeFileSync(join(h.directory, 'x'), 'user')
    await files.mutate(native!, 'chat', 'write', { file_path: 'x', content: 'chat' }, native!.assertWork!)
    return answer({ response: { title: 'edit', reply: 'written' } })
  })
  const { conversation } = app.conversations.start({ project_id, text: 'edit' }, deliveryIdentity())
  h.effects.start()
  await h.effects.idle()
  const m = app.conversations.page(conversation.id, owner).messages[0]!
  expect(m.state).toBe('failed')
  expect(m.error).not.toContain(h.directory)
  expect(m.reply).toBeUndefined()
  expect(read(h.directory, 'x')).toBe('user')
  expect(listWorkspaces(h.store)).toHaveLength(0)
})

type Timeline = { lease: string; attempt: string; scope: string; path: string; pid: number; start: number; end?: number; requested: number; final?: string }
function controlledActors(h: ReturnType<typeof host>) {
  const pool = new RuntimePool(0, 0, h.store.db), timeline: Timeline[] = [], gate = Promise.withResolvers<void>()
  cleanup.push(() => pool.close())
  const script = [
    "const fs = require('node:fs')",
    "const watchdog = setTimeout(() => process.exit(41), 120000)",
    "process.once('message', ({ path, prefix, suffix }) => {",
    "  const start = Date.now(), file = fs.openSync(path, 'w')",
    "  fs.writeSync(file, prefix); fs.fsyncSync(file); process.send({ start })",
    "  process.once('message', () => {",
    "    fs.writeSync(file, suffix); fs.fsyncSync(file); fs.closeSync(file)",
    "    process.send({ end: Date.now(), final: fs.readFileSync(path, 'utf8') })",
    "    clearTimeout(watchdog); process.disconnect()",
    "  })",
    "})",
  ].join('\n')
  async function write(root: string, scope: string, path: string, content: string) {
    const lease = h.store.keys('resource-lease:').map(k => h.store.get<ResourceLease>(k)!)
      .find(l => l.state === 'active' && l.root === projectFileScope(root, '.') && l.claims.some(c => c.write))!
    const attempt = lease.assignmentId ?? lease.key
    const worker = pool.acquire(scope, 'fixture:node', undefined, () => {
      const child = spawn(process.execPath, ['-e', script], { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, USERPROFILE: root, HOME: root, TEMP: root, TMP: root } })
      const exit = once(child, 'exit')
      return { child, healthy: () => child.exitCode == null, async close() { expect((await exit)[0]).toBe(0) } }
    })
    const child = worker.resource.child
    try {
      worker.confirm('thread-' + attempt)
      const first = once(child, 'message')
      child.send({ path, prefix: content.slice(0, 1), suffix: content.slice(1) })
      const [{ start }] = await first
      const item: Timeline = { scope, path, attempt, lease: lease.id, requested: lease.since, pid: child.pid!, start }
      timeline.push(item)
      await gate.promise
      const done = once(child, 'message')
      child.send('finish')
      const [{ end, final }] = await done
      item.end = end
      item.final = final
      expect(final).toBe(content)
    } finally { await worker.release() }
  }
  const report = (name: string, count: number) => {
    const overlap = Math.min(...timeline.map(t => t.end!)) - Math.max(...timeline.map(t => t.start))
    console.log(name, JSON.stringify({ host: process.pid, overlap, peak: timeline.length, timeline }))
    expect(overlap).toBeGreaterThan(0)
    expect(timeline).toHaveLength(count)
    for (const field of ['pid', 'attempt', 'lease', 'scope'] as const) expect(new Set(timeline.map(t => t[field])).size).toBe(count)
  }
  return { write, gate, timeline, report }
}

it('W01: four real dispatches write concurrently, a separate reviewer checks every output, then the host publishes once', async () => {
  const names = ['frontend', 'backend', 'docs', 'tests']
  let checked = 0
  const h = host(async (role, text, _schema, _signal, _config, native) => {
    const body = JSON.parse(text), name = body.work_item.id, thread = crypto.randomUUID()
    native!.event('session.started', { thread_id: thread })
    const output = (delivery: unknown) => answer({ state: 'ready', summary: name, delivery }, thread)
    if (role !== 'verifier') {
      await actors.write(native!.directory, name, name + '.txt', 'value:' + name)
      return output({ files: [{ name, path: name + '.txt' }], checks: [] })
    }
    expect(names.every(n => !existsSync(join(h.directory, n + '.txt')))).toBe(true)
    expect(body.delivery_candidates).toHaveLength(4)
    const checks = body.delivery_candidates.map((f: { id: string; path: string; sha256: string }) => {
      const value = read(native!.directory, f.path)
      expect(value + '.txt').toBe('value:' + f.path)
      checked++
      return { artifact_id: f.id, sha256: f.sha256, method: 'Node read', status: 'passed', evidence: value }
    })
    return output({ files: [], checks, scenarios: [{ item_id: 'all', artifact_ids: checks.map((c: {artifact_id:string}) => c.artifact_id),
      method: 'Node read', status: 'passed', environment: 'real', cases: 4, input: names.join(','),
      expected: 'value prefix', actual: 'value prefix', reproduce: 'Read each result', untested: 'external I/O' }] })
  })
  const actors = controlledActors(h)
  const start = h.prepare([...names.map(id => ({ id, title: id, role: 'executor' as const, acceptance: 'write name', depends_on: [],
    write_paths: [id + '.txt'], output_files: [id + '.txt'] })),
    { id: 'verify', role: 'verifier', depends_on: names, title: 'verify', acceptance: 'four files',
      acceptance_items: [{ id: 'all', outcome: 'all four files readable', required_environment: 'real' }] }], undefined, ['native'], 4)
  const id = start.task.id
  h.effects.start()
  try {
    await vi.waitFor(() => expect(actors.timeline).toHaveLength(4), { timeout: 90_000 })
    expect(h.c.finish(h.c.acquire(h.request('independent', ['.'])))).toBe(true)
    expect(names.every(n => !existsSync(join(h.directory, n + '.txt')))).toBe(true)
    for (let i = 0; i < 20; i++) h.effects.kick()
  } catch (error) {
    console.log('worker status', JSON.stringify(h.engine.taskGroup(id, owner).work_items))
    throw error
  } finally { actors.gate.resolve() }
  await h.effects.idle()
  actors.report('parallel dispatch', 4)
  const current = integrationHead(h.store, id)
  expect(checked, JSON.stringify(h.engine.taskGroup(id, owner).work_items)).toBe(4)
  expect(current?.state, JSON.stringify(h.engine.taskGroup(id, owner).task)).toBe('published')
  expect(current?.sources).toHaveLength(4)
  expect(new Set(current?.sources.map(s => s.key))).toEqual(new Set(actors.timeline.map(t => t.attempt)))
  expect(names.map(name => read(h.directory, name + '.txt'))).toEqual(names.map(name => 'value:' + name))
  expect(h.c.view(owner).filter(l => l.state !== 'released')).toHaveLength(0)
}, 300_000)

it('W02 01: two controlled process trees write the same relative file and the sole publisher retains both sources', async () => {
  const h = host(), actors = controlledActors(h)
  const original = 'first\nmiddle\nlast\n'
  writeFileSync(join(h.directory, 'shared'), original)
  const worktreeGrant = initializeFixtureGit(h.store, h.directory, project_id, owner, ['shared'])
  const scope = { root: h.root, taskId: 'controlled', owner, projectId: project_id, grantId: 'fixture', authorization: 'fixture',
    planHash: 'fixture', worktreeGrant, nativeGit: true as const }
  const writes = ['A\nmiddle\nlast\n', 'first\nmiddle\nB\n'].map(async (text, i) => {
    const key = 'controlled-' + i
    const w = prepareWorkspace(h.store, { ...scope, key, writes: ['shared'], valid: ok })
    transitionWorkspace(h.store, w.id, 'running')
    const root = projectFileScope(w.directory, '.')
    const lease = h.c.acquire({ ...h.request(key, []), root, claims: resourceClaims(root, ['.']), mode: 'native' })
    try { await withResourceExecution(h.store, lease.id, () => actors.write(w.directory, key, 'shared', text)) }
    finally { expect(h.c.finish(lease)).toBe(true) }
    transitionWorkspace(h.store, w.id, 'stopped')
    return { id: w.id, actor: key }
  })
  try {
    await vi.waitFor(() => expect(actors.timeline).toHaveLength(2), { timeout: 90_000 })
    expect(read(h.directory, 'shared')).toBe(original)
    expect(h.c.finish(h.c.acquire(h.request('original', ['shared'])))).toBe(true)
  } finally { actors.gate.resolve() }
  const sources = await Promise.all(writes)
  actors.report('shared path', 2)
  const candidate = integrateWorkspaces(h.store, scope, sources, ok)
  expect(read(h.directory, 'shared')).toBe(original)
  expect(read(candidate.directory, 'shared')).toBe('A\nmiddle\nB\n')
  expect(candidate.sources.map(s => s.id)).toEqual(sources.map(s => s.id))
  recordAcceptance(h.store, candidate.id, { reviewer: 'fixture-reader', assignment: 'independent-read', environment: 'Node',
    evidence: 'verified both independent edits', paths: candidate.paths, digest: candidate.digest, passed: true }, ok)
  const observations: { phase: string; active: number; at: number }[] = []
  const result = publishIntegration(h.store, candidate.id, ok, phase => {
    const active = h.c.view(owner).filter(l => l.state === 'active').length
    observations.push({ phase, active, at: Date.now() })
    expect(active).toBe(1)
    expect(() => h.c.acquire(h.request('competitor', ['shared']))).toThrow()
    expect(h.c.finish(h.c.acquire(h.request('independent', ['other'])))).toBe(true)
  })
  expect(observations.map(o => o.phase)).toContain('installed')
  expect(read(h.directory, 'shared')).toBe('A\nmiddle\nB\n')
  expect(result.state).toBe('published')
  console.log('shared publication', JSON.stringify({ observations, sources, final: read(h.directory, 'shared') }))
}, 180_000)

it('W44 07: mixed parent/child and sibling writes, stable reads, ordinary reads, cancellation, timeout and root fairness', async () => {
  const h = host(), gate = Promise.withResolvers<void>(), clock = () => performance.now()
  const dirs = ['frontend', 'backend', 'docs', 'tests', 'src', 'src-old', 'a', 'aa']
  const file = (name: string) => name + '/value'
  for (const name of dirs) {
    mkdirSync(join(h.directory, name))
    writeFileSync(join(h.directory, file(name)), '0')
  }
  let total = 0, peak = 0
  const active = new Set<string>(), blocked = new AbortController(), okSignal = new AbortController().signal
  const events: { key: string; scope: string; lease: string; requested: number; start: number; end?: number; value?: string }[] = []
  const work = async (key: string, scope: string, name: string, kind: 'write' | 'stable' | 'read' | 'command', initial = false) => {
    const req = h.request(key, kind === 'write' || kind === 'command' ? [scope] : [], kind === 'stable' ? [scope] : [])
    if (kind === 'read') req.claims.push({ write: false, path: projectFileScope(h.root, scope) })
    const requested = clock()
    const lease = await h.c.wait(req, okSignal, ok)
    const entry: typeof events[number] = { key, scope, requested, lease: lease.id, start: clock() }
    events.push(entry)
    try {
      if (kind === 'command') {
        expect(active.size).toBe(0)
        writeFileSync(join(h.directory, 'command'), 'exclusive')
        entry.value = read(h.directory, 'command')
      } else if (kind === 'read') {
        expect(active.has(name)).toBe(true)
        entry.value = read(h.directory, file(name))
      } else if (kind === 'stable') {
        const version = read(h.directory, file(name))
        await new Promise<void>(resolve => setImmediate(resolve))
        expect(read(h.directory, file(name))).toBe(version)
        entry.value = version
      } else {
        expect(active.has(name)).toBe(false)
        active.add(name)
        total++
        peak = Math.max(peak, active.size)
        const prior = Number(read(h.directory, file(name)))
        if (initial) await gate.promise
        await new Promise<void>(resolve => setImmediate(resolve))
        writeFileSync(join(h.directory, file(name)), String(prior + 1))
        entry.value = read(h.directory, file(name))
        active.delete(name)
      }
    } finally {
      entry.end = clock()
      expect(h.c.finish(lease)).toBe(true)
    }
  }
  const pending = dirs.map(name => work('first:' + name, file(name), name, 'write', true))
  try {
    await vi.waitFor(() => expect(active.size).toBe(8))
    await Promise.all(dirs.map(name => work('read:' + name, file(name), name, 'read')))
    const cancelled = h.c.wait(h.request('cancel', ['docs']), blocked.signal, ok)
    const timedOut = h.c.wait(h.request('timeout', ['backend']), AbortSignal.timeout(20), ok)
    blocked.abort()
    await Promise.all([expect(cancelled).rejects.toThrow(), expect(timedOut).rejects.toThrow()])
    expect(active.size).toBe(8)
    pending.push(work('command', '.', '.', 'command'))
    for (let round = 0; round < 8; round++) {
      for (const name of dirs) {
        pending.push(work('write:' + round + ':' + name, round % 2 ? file(name) : name, name, 'write'))
        if (round % 2) pending.push(work('stable:' + round + ':' + name, name, name, 'stable'))
      }
    }
    expect(h.c.view(owner).filter(row => row.state === 'waiting')).toHaveLength(97)
  } finally { gate.resolve() }
  await Promise.all(pending)
  expect(events[16]?.key).toBe('command')
  expect(new Set(events.map(e => e.lease)).size).toBe(113)
  expect(new Set(events.map(e => e.key)).size).toBe(113)
  expect(total).toBe(72)
  expect(peak).toBe(8)
  expect(h.c.view(owner)).toEqual([])
  const final = Object.fromEntries(dirs.map(name => [name, read(h.directory, file(name))]))
  expect(Object.values(final).every(v => v === '9')).toBe(true)
  console.log('mixed', JSON.stringify({ host: process.pid, total, peak, final, singleTargetPeak: 1, cancel: 1, timeout: 1, events }))
}, 45_000)

it('W03 W35: pending chat writers recheck after a shared hold, one cancelled and two eligible, no repeated tool calls', async () => {
  const h = host(), calls: string[] = []
  const app = h.app(async (_role, text, _schema, _signal, _config, native) => {
    const { mode, goal } = JSON.parse(text)
    if (mode !== 'chat') return answer({ reply: 'ok' })
    calls.push(goal)
    writeFileSync(join(native!.directory, goal), goal)
    return answer({ response: { title: goal, reply: goal } })
  })
  const ids = ['first', 'second', 'cancelled'].map(text => app.conversations.start({ project_id, text }, deliveryIdentity()).conversation.id)
  const hold = h.c.acquire(h.request('held', [], ['.']))
  h.effects.start()
  try {
    await vi.waitFor(() => expect(h.c.view(owner).filter(l => l.state === 'waiting')).toHaveLength(3), { timeout: 5000 })
    expect(calls).toEqual([])
    const waiting = h.c.view(owner).find(l => l.conversation_id === ids[2] && l.state === 'waiting')!
    expect(() => h.c.cancel(waiting.id, 'different')).toThrow()
    h.c.cancel(waiting.id, owner)
    for (let i = 0; i < 20; i++) { h.effects.kick(); app.wake(); h.c.probe(true) }
  } finally { h.c.finish(hold) }
  await h.effects.idle()
  const states = ids.map(id => app.conversations.page(id, owner).messages[0]!.state)
  console.log('pending chat', JSON.stringify({ host: process.pid, calls, states }))
  expect(states).toEqual(['replied', 'replied', 'failed'])
  expect(calls.sort()).toEqual(['first', 'second'])
  expect(existsSync(join(h.directory, 'cancelled'))).toBe(false)
  expect(read(h.directory, 'first')).toBe('first')
  expect(read(h.directory, 'second')).toBe('second')
  expect(h.c.view(owner)).toEqual([])
}, 30_000)

it('W02: same-file producers reach independent verification on the latest merged artifact through real dispatch', async () => {
  const gate = Promise.withResolvers<void>(), entered: string[] = []
  const h = host(async (role, text, _schema, _signal, _config, native) => {
    const ctx = JSON.parse(text), thread = crypto.randomUUID()
    native!.event('session.started', { thread_id: thread })
    const output = (delivery: unknown) => answer({ state: 'ready', summary: 'shared file', delivery }, thread)
    if (role !== 'verifier') {
      entered.push(ctx.work_item.id)
      expect(read(native!.directory, 'shared.txt')).toBe('first\nmiddle\nlast\n')
      writeFileSync(join(native!.directory, 'shared.txt'), ctx.work_item.id === 'front' ? 'A\nmiddle\nlast\n' : 'first\nmiddle\nB\n')
      await gate.promise
      return output({ files: [{ name: 'shared.txt', path: 'shared.txt' }], checks: [] })
    }
    const actual = read(native!.directory, 'shared.txt')
    expect(actual).toBe('A\nmiddle\nB\n')
    expect(ctx.delivery_candidates).toHaveLength(1)
    expect(ctx.delivery_candidates[0].sha256).toBe(createHash('sha256').update(actual).digest('hex'))
    const checks = ctx.delivery_candidates.map((file: {id: string; sha256: string}) => ({ artifact_id: file.id, sha256: file.sha256,
      method: 'Node read', status: 'passed', evidence: actual }))
    return output({ files: [], checks, scenarios: [{ item_id: 'shared', artifact_ids: checks.map((check: {artifact_id:string}) => check.artifact_id),
      method: 'Node read', status: 'passed', environment: 'real', cases: 1, input: 'shared.txt',
      expected: 'A\nmiddle\nB\n', actual, reproduce: 'Read shared.txt', untested: 'external I/O' }] })
  })
  writeFileSync(join(h.directory, 'shared.txt'), 'first\nmiddle\nlast\n')
  initializeFixtureGit(h.store, h.directory, project_id, owner, ['shared.txt'])
  const names = ['front', 'back']
  const start = h.prepare([...names.map(id => ({ id, title: id, role: 'executor' as const, acceptance: 'write shared', depends_on: [],
    write_paths: ['shared.txt'], output_files: ['shared.txt'] })),
    { id: 'verify', role: 'verifier', depends_on: names, title: 'verify', acceptance: 'shared file',
      acceptance_items: [{ id: 'shared', outcome: 'both changes', required_environment: 'real' }] }], undefined, ['native'], 2)
  h.effects.start()
  try {
    await vi.waitFor(() => expect(entered).toHaveLength(2), { timeout: 90_000 })
    expect(read(h.directory, 'shared.txt')).toBe('first\nmiddle\nlast\n')
  } finally { gate.resolve() }
  await h.effects.idle()
  const candidate = integrationHead(h.store, start.task.id)
  const state = h.engine.taskGroup(start.task.id, owner)
  console.log('shared dispatch', JSON.stringify({ entered, stage: state.task.stage, reason: state.task.blocker, state: candidate?.state,
    items: state.work_items.map(t => [t.step_id, t.execution_state]), sources: candidate?.sources, artifacts: state.delivery?.artifacts.map(f => [f.path, f.sha256]) }))
  expect(candidate?.state, JSON.stringify(state.work_items)).toBe('published')
  expect(candidate?.sources).toHaveLength(2)
  expect(read(h.directory, 'shared.txt')).toBe('A\nmiddle\nB\n')
}, 240_000)

it.each(['chat', 'task', 'work'] as const)('01 W35: while a direct writer holds X, cancel only the %s waiting for X and run Y', async mode => {
  const gate = Promise.withResolvers<void>(), calls: string[] = []
  let active = 0, peak = 0
  const h = deliveryHost({ async run(_role, text, _schema, _signal, _config, native) {
    const name = JSON.parse(text).work_item.id
    calls.push(name)
    if (name !== 'unrelated') peak = Math.max(peak, ++active)
    if (name === 'writer') await gate.promise
    const path = name === 'unrelated' ? 'Y' : 'X'
    writeFileSync(join(native!.directory, path), name)
    if (name !== 'unrelated') active--
    return answer({ state: 'ready', summary: name, delivery: { files: [{ name, path }], checks: [] } })
  } })
  cleanup.push(() => h.close())
  const step = (id: string, file: string) => ({ id, role: 'executor' as const, title: id, acceptance: 'file', depends_on: [], write_paths: [file], output_files: [file] })
  const plan = h.prepare([step('writer', 'X'), ...mode === 'work' ? [step('waiting', 'X')] : [], step('unrelated', 'Y')], undefined, ['native'], 3)
  const app = new Orchestrator(h.store, h.engine, { async run(_role, text) {
    if (JSON.parse(text).mode === 'chat') {
      calls.push('forbidden')
      writeFileSync(join(h.directory, 'X'), 'wrong')
    }
    return answer({ response: { title: 'test', reply: 'ok' } })
  } }, undefined, h.effects)
  cleanup.push(() => app.closeAndDrain())
  const c = resourcesFor(h.store), started = Date.now()
  h.effects.start()
  try {
    await vi.waitFor(() => expect(calls).toContain('writer'))
    await vi.waitFor(() => expect(calls).toContain('unrelated'))
    if (mode === 'chat') app.conversations.start({ project_id, text: 'edit X' }, deliveryIdentity())
    if (mode === 'task') h.engine.submitTaskGoal({ project_id, goal: 'edit X', mode: 'agent' }, deliveryIdentity())
    app.wake()
    await vi.waitFor(() => expect(c.view(owner).some(l => l.state === 'waiting')).toBe(true))
    const queued = c.view(owner).find(l => l.state === 'waiting')!
    expect(() => c.cancel(queued.id, 'other')).toThrow()
    c.cancel(queued.id, owner)
    expect(c.view(owner).some(l => l.state === 'waiting')).toBe(false)
    expect(read(h.directory, 'Y')).toBe('unrelated')
    expect(existsSync(join(h.directory, 'X'))).toBe(false)
    for (let i = 0; i < 20; i++) { h.effects.kick(); app.wake() }
    console.log('cancel waiter', JSON.stringify({ host: process.pid, mode, started, request: queued.id, queued: queued.since, cancel: Date.now() }))
  } finally { gate.resolve() }
  await h.effects.idle()
  expect(peak).toBe(1)
  expect(calls.sort()).toEqual(['unrelated', 'writer'])
  expect(read(h.directory, 'X')).toBe('writer')
  expect(plan.task.ticket_ids.every(id => h.store.tickets.get(id)!.assignments.length === 1)).toBe(true)
  expect(c.view(owner)).toEqual([])
}, 20_000)

it.each([true, false])('W03 W37 W45: aborted direct chat never replays or rolls back authorized writes, edited=%s', async changed => {
  const h = host()
  const app = h.app(async (_role, text, _schema, _signal, _config, native) => {
    if (JSON.parse(text).mode !== 'chat') return answer({ reply: 'ok' })
    if (changed) writeFileSync(join(native!.directory, 'draft'), 'saved-in-project')
    throw Error('controlled exit')
  })
  const { conversation } = app.conversations.start({ project_id, text: 'edit' }, deliveryIdentity())
  h.effects.start()
  await h.effects.idle()
  expect(app.conversations.page(conversation.id, owner).messages[0]?.state).toBe('failed')
  expect(listWorkspaces(h.store)).toHaveLength(0)
  expect(h.c.view(owner)).toEqual([])
  if (changed) expect(read(h.directory, 'draft')).toBe('saved-in-project')
  expect(existsSync(join(h.directory, 'draft'))).toBe(changed)
  expect(h.store.keys('workspace-integration:')).toHaveLength(0)
  expect(h.store.tickets.list()).toHaveLength(0)
  expect(h.store.cluster.groups.list()).toHaveLength(0)
})

it('W21: a queued publication leaves global_workers=1 usable and shutdown cancels waiting without installing later', async () => {
  const calls: string[] = []
  let hold: ResourceLease | undefined
  const h = host(async (role, text, _schema, _signal, _config, native) => {
    const body = JSON.parse(text), step = body.work_item.id, thread = crypto.randomUUID()
    calls.push(step)
    native!.event('session.started', { thread_id: thread })
    const reply = (delivery: unknown) => answer({ state: 'ready', summary: step, delivery }, thread)
    if (role !== 'verifier') {
      const file = step + '.txt'
      writeFileSync(join(native!.directory, file), step)
      return reply({ files: [{ name: file, path: file }], checks: [] })
    }
    const [candidate] = body.delivery_candidates
    expect(read(native!.directory, 'first.txt')).toBe('first')
    hold = h.c.acquire(h.request('external-writer', ['first.txt']))
    return reply({ files: [], checks: [{ artifact_id: candidate.id, sha256: candidate.sha256, method: 'Node read',
      status: 'passed', evidence: 'first' }], scenarios: [{ item_id: 'check', artifact_ids: [candidate.id],
      method: 'Node read', status: 'passed', environment: 'real', cases: 1, input: 'first.txt',
      expected: 'first', actual: 'first', reproduce: 'Read first.txt', untested: 'external I/O' }] })
  })
  const step = (id: string) => ({ id, role: 'executor' as const, title: id, acceptance: 'read name', depends_on: [],
    output_files: [id + '.txt'], write_paths: [id + '.txt'] })
  const first = h.prepare([step('first'), { id: 'verify', title: 'check', role: 'verifier', acceptance: 'Read first.txt',
    depends_on: ['first'], acceptance_items: [{ id: 'check', outcome: 'first', required_environment: 'real' }] }])
  h.settings.saveCollaboration({ ...h.settings.collaboration(), global_workers: 1, task_workers: 1 }, deliveryIdentity())
  const waiters = () => h.c.view(owner).filter(l => l.state === 'waiting' && l.task_id === first.task.id)
  h.effects.start()
  try {
    await vi.waitFor(() => expect(waiters()).toHaveLength(1), { timeout: 120_000 })
    expect(integrationHead(h.store, first.task.id)?.state).toBe('verified')
    const other = join(h.directory, '..', 'sibling')
    mkdirSync(other)
    const second = 'fixture-other'
    h.store.cluster.projects.add({ id: second, name: second, owner, created_at: new Date().toISOString(), working_directory: other })
    let detail = h.engine.createTaskGroup({ title: 'unrelated', goal: 'write other file', project_id: second }, deliveryIdentity())
    const group = detail.task.id
    detail = h.engine.saveTaskPlan(group, { expected_version: detail.task.version, steps: [step('other')] }, deliveryIdentity())
    detail = h.engine.approveTaskStage(group, { expected_version: detail.task.version, stage: 'plan', target_hash: detail.plan!.hash, decision: 'approve' }, deliveryIdentity())
    detail = h.engine.saveTaskEnvelope(group, { expected_version: detail.task.version, runtime: 'agent_profiles', working_directory: other,
      tools: ['native'], network_access: false, external_data: 'fixture', max_workers: 1 }, deliveryIdentity())
    h.engine.approveTaskStage(group, { expected_version: detail.task.version, stage: 'execution', target_hash: detail.envelope!.hash,
      decision: 'approve' }, deliveryIdentity())
    await vi.waitFor(() => expect(calls).toEqual(['first', 'verify', 'other']), { timeout: 6000 })
    expect(waiters()).toHaveLength(1)
    expect(read(other, 'other.txt')).toBe('other')
    expect(existsSync(join(h.directory, 'first.txt'))).toBe(false)
    h.dispatcher.close()
    await vi.waitFor(() => expect(waiters()).toHaveLength(0), { timeout: 3000 })
    await h.effects.drain()
  } finally { if (hold) h.c.finish(hold) }
  await new Promise<void>(resolve => setImmediate(resolve))
  const current = integrationHead(h.store, first.task.id)!
  expect(current.state).toBe('verified')
  expect(current.journal).toBeUndefined()
  expect(existsSync(join(h.directory, 'first.txt'))).toBe(false)
  expect(read(current.directory, 'first.txt')).toBe('first')
  expect(calls).toEqual(['first', 'verify', 'other'])
  expect(h.c.view(owner)).toHaveLength(0)
  console.log('publication shutdown', JSON.stringify({ host: process.pid, calls, state: current.state, protected: hold?.id }))
}, 180_000)







