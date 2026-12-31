/** Drive real Effects, SQLite and the assignment/chat state machines. No model or live device. */
import { afterEach, expect, it, vi } from 'vitest'
import { runMeetingCheck } from '../src/cluster/meeting-check.ts'
import { readonlyInvestigation } from '../src/cluster/master-readonly.ts'
import { existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createRequire } from 'node:module'
import { deliveryHost, deliveryIdentity, decideDelivery } from './fixtures/task-delivery.ts'
import { ChatTools } from '../src/cluster/chat-tools.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { FileWriteCoordinator, projectFileScope, projectHostPath } from '../src/cluster/file-handoff.ts'
import { resourceClaims, resourcesFor, type ResourceRequest } from '../src/cluster/resource-coordinator.ts'
import { ResourceChannel } from '../src/cluster/resource-session.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { ToolResources } from '../src/executor/adapters/resource-tools.ts'
import { resourceScope } from '../src/cluster/resource-model.ts'

const close: (() => Promise<void>)[] = []
afterEach(async () => { for (const cleanup of close.splice(0).reverse()) await cleanup() })
const owner = 'local-owner', project_id = 'delivery-project'
const result = (output: unknown) => ({ thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(), output })
const step = (id: string, file: string): PlanStep => ({ id, role: 'executor', title: id, acceptance: '核实文件', write_paths: [file], output_files: [file], depends_on: [] })
const output = (name: string) => result({ state: 'ready', summary: 'finished', delivery: { files: [{ path: name, name }], checks: [] } })
function host(run: Reasoner['run'] = async () => { throw new Error('unexpected execution') }) {
  const h = deliveryHost({ run })
  close.push(() => h.close())
  const resources = resourcesFor(h.store), root = projectFileScope(h.directory, '.')
  const request = (key: string, writes: string[], stable: string[] = [], devices: string[] = []): ResourceRequest =>
    ({ key, owner, root, authorization: key, mode: 'host', projectId: project_id, claims: resourceClaims(root, writes, stable), resources: devices, reason: key })
  return { ...h, resources, request }
}

it.each(['chat', 'task'] as const)('01+05+06: %s waits before model call behind a real worker, with no replay after duplicate wakes', async mode => {
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>(), calls: string[] = []
  const h = host(async (_role, text, _schema, _signal, _config, session) => {
    const name = JSON.parse(text).work_item.id
    calls.push(name)
    if (name === 'writer') { entered.resolve(); await gate.promise }
    writeFileSync(join(session!.directory, 'file.txt'), name)
    return output('file.txt')
  })
  const task = h.prepare([step('writer', 'file.txt')]).task
  const app = new Orchestrator(h.store, h.engine, { async run(_role, text, _schema, _signal, _config, session) {
    if (JSON.parse(text).mode !== 'chat') return result({ reply: '已收悉' })
    calls.push('chat')
    expect(readFileSync(join(h.directory, 'file.txt'), 'utf8')).toBe('writer')
    expect(session?.resource).toBeTypeOf('function')
    writeFileSync(join(h.directory, 'file.txt'), 'chat')
    return result({ response: { title: '聊天', reply: '已保存' } })
  } }, undefined, h.effects)
  close.push(() => app.closeAndDrain())
  h.effects.start()
  await entered.promise
  try {
    if (mode === 'chat') app.conversations.start({ project_id, text: '改文件' }, deliveryIdentity())
    else h.engine.submitTaskGoal({ project_id, goal: '改文件', mode: 'agent' }, deliveryIdentity())
    app.wake()
    await vi.waitFor(() => expect(h.resources.view(owner).some(row => row.state === 'waiting')).toBe(true))
    expect(calls).toEqual(['writer'])
    expect(h.store.tickets.get(task.ticket_ids[0]!)!.assignments).toHaveLength(1)
  } finally { gate.resolve() }
  for (let i = 0; i < 20; i++) { h.effects.kick(); app.wake() }
  await vi.waitFor(() => expect(calls).toEqual(['writer', 'chat']))
  await h.effects.idle()
  await vi.waitFor(() => expect(h.resources.view(owner).filter(r => r.state !== 'released')).toEqual([]))
  expect(readFileSync(join(h.directory, 'file.txt'), 'utf8')).toBe('chat')
  expect(calls).toHaveLength(2)
})
it('01: same-project native chats queue, cancel only a waiting message and let another physical workspace proceed', async () => {
  const h = host(), gate = Promise.withResolvers<void>(), calls: string[] = []
  const app = new Orchestrator(h.store, h.engine, { async run(_role, text, _schema, _signal, _config, session) {
    const goal = JSON.parse(text).goal
    calls.push(goal)
    if (goal === 'first') await gate.promise
    writeFileSync(join(session!.directory, 'result.txt'), goal)
    return result({ response: { title: '回复', reply: '完成' } })
  } }, undefined, h.effects)
  close.push(() => app.closeAndDrain())
  // Give the independent project a separate, fixture-owned temporary directory.
  const sibling = host().directory
  expect(sibling).not.toBe(h.directory)
  for (const [id, working_directory] of [['shared', h.directory], ['other', sibling]] as const)
    h.store.cluster.projects.add({ owner, working_directory, id, name: id, created_at: '' })
  const start = (project_id: string, text: string) => app.conversations.start({ project_id, text }, deliveryIdentity()).conversation.id
  start(project_id, 'first')
  const waiting = start('shared', 'second')
  start('other', 'unrelated')
  h.effects.start()
  try {
    await vi.waitFor(() => expect(calls).toContain('unrelated'))
    const row = h.resources.view(owner, 'shared').find(row => row.state === 'waiting')!
    expect(row.reason).toContain('其他任务占用')
    expect(() => h.resources.cancel(row.id, 'another-owner')).toThrow()
    h.resources.cancel(row.id, owner)
    expect(app.conversations.page(waiting, owner).messages[0]?.state).toBe('withdrawn')
  } finally { gate.resolve() }
  await h.effects.idle()
  expect(calls.sort()).toEqual(['first', 'unrelated'])
  expect(readFileSync(join(h.directory, 'result.txt'), 'utf8')).toBe('first')
  expect(readFileSync(join(sibling, 'result.txt'), 'utf8')).toBe('unrelated')
})

it('03: host and container aliases conflict across project IDs, similar siblings and ordinary reads proceed', () => {
  const h = host(), c = h.resources
  mkdirSync(join(h.directory, 'src'))
  writeFileSync(join(h.directory, 'src', 'A.txt'), 'old')
  const docker = { kind: 'docker' as const, directory: '/project', container_id: 'a'.repeat(64), executable: process.execPath }
  const held = c.acquire(h.request('first', ['src']))
  const alias = projectHostPath(h.directory, '/project/src/A.txt', docker)
  const second = { ...h.request('other', [process.platform === 'win32' ? alias.toUpperCase() : alias]), projectId: 'shared' }
  expect(c.ready(second, () => true)).toBe(false)
  expect(c.ready(h.request('sibling', ['src-old/file']), () => true)).toBe(true)
  expect(c.ready({ ...second, key: 'ordinary', claims: [{ path: second.claims[0]!.path, write: false }] }, () => true)).toBe(true)
  expect(() => projectHostPath(h.directory, '/unmapped/a', docker)).toThrow()
  linkSync(join(h.directory, 'src/A.txt'), join(h.directory, 'alias'))
  expect(() => h.request('link', ['alias'])).toThrow()
  expect(c.finish(held)).toBe(true)
})
it('03: normalize Windows short roots and intermediate short names before checking a future output', () => {
  const h = host()
  const directory = join(h.directory, 'DirectoryWithALongOutputName')
  mkdirSync(directory)
  let alias = directory
  if (process.platform === 'win32') {
    const lib = createRequire(import.meta.url)('koffi').load('kernel32.dll')
    const out = Buffer.alloc(65536)
    const n = lib.func('uint32 GetShortPathNameW(str16, _Out_ uint8*, uint32)')(directory, out, out.length / 2)
    expect(n).toBeGreaterThan(0)
    alias = out.toString('utf16le', 0, n * 2)
  }
  const longName = projectFileScope(directory, 'output.txt')
  const legacy = new FileWriteCoordinator()
  legacy.acquire('old', [{ path: join(alias, 'output.txt'), write: true }])
  expect(legacy.conflict([{ path: longName, write: true }])).toBe(true)
  expect(legacy.conflict([{ path: projectFileScope(directory, 'other.txt'), write: true }])).toBe(false)
  expect(projectFileScope(alias, 'output.txt')).toBe(longName)
  expect(projectFileScope(h.directory, basename(alias) + '/output.txt')).toBe(longName)
  const held = h.resources.acquire(h.request('writer', ['DirectoryWithALongOutputName']))
  expect(h.resources.ready(h.request('alias', [basename(alias) + '/output.txt']), () => true)).toBe(false)
  h.resources.finish(held)
})

it('reuses SQL statements without caching admission, pending publications, rollback or physical targets', () => {
  const h = host(), c = h.resources
  const request = h.request('queued', ['file', 'second'])
  const publication = { id: 'guard', claims: request.claims, state: 'pending' }
  const key = 'workspace-write:guard'
  expect(c.ready(request, () => true)).toBe(true)
  h.store.set(key, publication)
  expect(() => c.acquire(request)).toThrow('资源冲突')
  expect(c.ready(request, () => true)).toBe(false)
  expect(c.ready(h.request('free', ['other']), () => true)).toBe(true)
  expect(() => h.store.atomic(() => {
    h.store.set(key, { ...publication, state: 'complete' })
    expect(h.store.get(key)).toMatchObject({ state: 'complete' })
    throw Error('rollback')
  })).toThrow('rollback')
  expect(h.store.get(key)).toEqual(publication)
  expect(c.ready(request, () => true)).toBe(false)
  h.store.set(key, { ...publication, state: 'complete' })
  expect(c.ready(request, () => true)).toBe(true)
  writeFileSync(join(h.directory, 'file'), 'old')
  linkSync(join(h.directory, 'file'), join(h.directory, 'second'))
  expect(() => c.acquire(request)).toThrow('硬链接')
  expect(h.store.keys('resource-lease:')).toEqual([])
  c.forget(request.key)
})
it('05: two files and one device are granted together, rechecking eligibility, binding and directory identity', () => {
  const h = host(), c = h.resources, held = c.acquire(h.request('device', [], [], ['device:test']))
  const both = h.request('writer', ['one', 'two'], [], ['device:test'])
  let valid = true
  expect(c.ready(both, () => valid)).toBe(false)
  expect(c.view(owner).filter(r => r.state === 'active').flatMap(r => r.resources.map(v => v.name))).toEqual(['device:test'])
  expect(() => c.acquire(both)).toThrow()
  valid = false
  c.finish(held)
  expect(() => c.acquire(both, () => valid)).toThrow()
  expect(c.ready(h.request('free', ['one']), () => true)).toBe(true)
  const lock = c.acquire(h.request('again', ['one']))
  expect(c.ready(both, () => true)).toBe(false)
  c.finish(lock)
  expect(() => c.acquire({ ...both, authorization: 'revision' })).toThrow()
  expect(h.store.keys('resource-lease:')).toHaveLength(2)
})
it.each(['withdraw', 'revoke', 'directory', 'delete'] as const)('05: a waiting worker cannot launch after %s', async change => {
  let calls = 0
  const h = host(async () => { calls++; return output('pending') })
  const holder = h.resources.acquire(h.request('other', ['pending']))
  const d = h.prepare([step('draft', 'pending')])
  const current = () => h.store.tickets.get(d.task.ticket_ids[0]!)!.assignments
  const pending = current().at(-1)!
  h.effects.start()
  await h.effects.idle()
  const waiter = h.resources.view(owner).find(row => row.state === 'waiting')!
  expect(waiter).toBeDefined()
  expect(h.store.db.prepare("SELECT attempts FROM effect WHERE kind='launch' AND key=?").get(pending.id)?.attempts).toBe(0)
  expect(current()).toHaveLength(1)
  expect(current()[0]?.startedAt).toBeUndefined()
  if (change === 'withdraw') h.resources.cancel(waiter.id, owner)
  else if (change === 'revoke') h.store.cluster.grants.revoke(d.task.grant_id!, new Date().toISOString())
  else {
    const project = h.store.cluster.projects.get(project_id)!
    if (change === 'directory') project.working_directory = join(h.directory, 'other')
    else project.deleted_at = new Date().toISOString()
    h.store.cluster.projects.save(project)
  }
  h.resources.finish(holder)
  await h.effects.idle()
  expect(calls).toBe(0)
  expect(current()).toHaveLength(1)
  expect(current()[0]?.native).toBeUndefined()
  expect(h.effects.pending('launch', pending.id)).toBe(false)
})
it.each(['permission', 'directory', 'delete'] as const)('05: a queued chat rejects %s drift before model invocation', async change => {
  const h = host(), calls: string[] = []
  const app = new Orchestrator(h.store, h.engine, { async run() {
    calls.push('wrong')
    return result({ response: { title: '未授权', reply: '未授权' } })
  } }, undefined, h.effects)
  close.push(() => app.closeAndDrain())
  const held = h.resources.acquire(h.request('other', ['conflict']))
  const chat = app.conversations.start({ project_id, text: '等候', permission_mode: 'ask' }, deliveryIdentity()).conversation
  h.effects.start()
  await h.effects.idle()
  expect(h.resources.view(owner).some(row => row.state === 'waiting')).toBe(true)
  if (change === 'permission') {
    const key = h.store.keys('master-chat-message:' + chat.id + ':')[0]!
    h.store.set(key, { ...h.store.get<object>(key), permission_mode: 'full' })
  } else {
    const project = h.store.cluster.projects.get(project_id)!
    if (change === 'directory') project.working_directory = host().directory
    else project.deleted_at = new Date().toISOString()
    h.store.cluster.projects.save(project)
  }
  h.resources.finish(held)
  await h.effects.idle()
  expect(calls).toEqual([])
  expect(h.resources.view(owner).some(r => r.state === 'active' || r.state === 'waiting')).toBe(false)
})
it('05+09: a reconstructed chat consumer cannot inherit a queued message under changed permissions', async () => {
  const h = host(), hold = h.resources.acquire(h.request('running', ['.']))
  const prior = new ChatTools(h.store)
  expect(prior.ready('chat-1', 'message-1', owner, project_id, undefined, true, 'codex_app_server', () => true)).toBe(false)
  h.resources.forget('chat:message-1')
  h.resources.finish(hold)
  const next = new ChatTools(h.store)
  await expect(next.session('chat-1', 'message-1', owner, project_id, 'full', new AbortController().signal,
    { runtime: 'codex_app_server' })).rejects.toThrow(/工作区或授权/)
  expect(h.resources.view(owner).filter(r => r.state !== 'released')).toEqual([])
})

it('06: only the exact generation can release, including after cancellation and a duplicate callback', async () => {
  const h = host(), c = h.resources, q = h.request('turn', ['x'])
  const first = c.acquire(q), abort = new AbortController()
  const waiting = c.wait(h.request('second', ['x']), abort.signal, () => {})
  abort.abort()
  await expect(waiting).rejects.toThrow('取消')
  expect(c.finish(first)).toBe(true)
  const next = c.acquire(q)
  expect(next.id).not.toBe(first.id)
  expect(c.finish(first)).toBe(false)
  expect(c.ready(h.request('third', ['x']), () => true)).toBe(false)
  expect(c.finish(next)).toBe(true)
  expect(c.finish(next)).toBe(false)
})
it('14: a controlled chat overwrites a delivered object and invalidates only its version', async () => {
  const h = host(async (_role, text, _schema, _signal, _configuration, session) => {
    const name = JSON.parse(text).work_item.output_files[0]
    writeFileSync(join(session!.directory, name), 'original')
    return output(name)
  })
  const d = h.prepare([step('one', 'a.txt'), step('two', 'b.txt')])
  h.effects.start()
  await h.effects.idle()
  const prior = decideDelivery(h, d.task.id).delivery!.artifacts
  const channel = new ResourceChannel(h.store, { ...h.request('tool', []), conversationId: 'chat' }, new AbortController().signal, () => {})
  const session = { directory: h.directory, resource: channel.handle, read_only: false, network_access: true, event() {}, async request() {} }
  const tools = new ToolResources(h.directory)
  await tools.read(session, 'a.txt', async () => ({ isError: false }))
  await tools.mutate(session, 'replace', 'write', { file_path: 'a.txt', content: 'changed' }, () => {})
  const now = h.store.cluster.deliveries.get(d.task.id)!.artifacts
  expect(readFileSync(join(h.directory, 'a.txt'), 'utf8')).toBe('changed')
  expect(now.find(a => a.path === 'a.txt')?.file?.invalidated_at).toBeTruthy()
  expect(now.find(a => a.path === 'b.txt')).toEqual(prior.find(a => a.path === 'b.txt'))
  expect(h.resources.view(owner).filter(r => r.state === 'active')).toEqual([])
})

it('14: a real read-only meeting check overlaps a live chat write without modifying the project', async () => {
  const h = host(), signal = new AbortController().signal
  const channel = new ResourceChannel(h.store, { ...h.request('chat', []), conversationId: 'chat' }, signal, () => {})
  writeFileSync(join(h.directory, 'input.txt'), 'original')
  writeFileSync(join(h.directory, 'probe.cjs'), `
    const fs = require('node:fs')
    fs.writeFileSync(require('node:path').join(process.env.AGENTS_TEST_DIR, 'temporary.txt'), 'ok')
    console.log(process.env.AGENTS_TEST_DIR)
    console.log(fs.readFileSync('input.txt', 'utf8'))
    try { fs.writeFileSync('input.txt','forbidden') } catch { console.log('blocked') }
  `)
  const acquired = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>()
  const session = { directory: h.directory, read_only: false, network_access: false, event() {}, async request() {},
    async resource(event: Parameters<typeof channel.handle>[0]) {
      await channel.handle(event)
      if (event.phase === 'acquire') { acquired.resolve(); await gate.promise }
    } }
  const tools = new ToolResources(h.directory)
  await tools.read(session, 'input.txt', async () => ({ isError: false }))
  const write = tools.mutate(session, 'once', 'write', { file_path: 'input.txt', content: 'chat' }, () => {})
  await acquired.promise
  try {
    const ordinary = await readonlyInvestigation(h.store, { owner, project_id }, signal, () => {}, () => {})
    expect(ordinary.read_only).toBe(true)
    expect(ordinary.resource).toBeUndefined()
    const check = await runMeetingCheck({ action: 'meeting_test', description: '并行检查', command: 'node probe.cjs' },
      h.directory, undefined, signal, () => {}, [])
    expect(check.status, JSON.stringify(check)).toBe('completed')
    expect(check.stdout!.text).toContain('original')
    expect(check.stdout!.text).toContain('blocked')
    expect(existsSync(check.stdout!.text.split(/\r?\n/)[0]!)).toBe(false)
    expect(readFileSync(join(h.directory, 'input.txt'), 'utf8')).toBe('original')
    expect(h.resources.view(owner).map(row => row.resources.map(r => r.name))).toEqual([['input.txt']])
  } finally { gate.resolve(); await write; channel.close() }
  expect(readFileSync(join(h.directory, 'input.txt'), 'utf8')).toBe('chat')
  expect(h.resources.view(owner)).toEqual([])
}, 30000)

it('07: four tools overlap, then the root command precedes younger requests without exceeding capacity', async () => {
  const h = host(), c = h.resources, signal = new AbortController().signal
  const names = ['client', 'server', 'docs', 'tests'], order: string[] = []
  const opened = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>()
  let active = 0, peak = 0
  const writer = async (id: string, path: string) => {
    const l = await c.wait(h.request(id, [path]), signal, () => {})
    order.push(id)
    peak = Math.max(peak, ++active)
    if (active === 4) opened.resolve()
    if (names.includes(id)) await gate.promise
    if (path !== '.') writeFileSync(join(h.directory, path), id)
    active--
    c.finish(l)
  }
  const runs = names.map(id => writer(id, id))
  await opened.promise
  runs.push(writer('command', '.'), writer('later', 'client'))
  expect(c.view(owner).filter(r => r.state === 'waiting')).toHaveLength(2)
  gate.resolve()
  await Promise.all(runs)
  expect(peak).toBe(4)
  expect(order.slice(-2)).toEqual(['command', 'later'])
  expect(names.map(name => readFileSync(join(h.directory, name), 'utf8'))).toEqual(['later', ...names.slice(1)])
  expect(resourceScope(step('s', 'file'), 'provider_api', false).actual).toEqual(['file'])
  expect(resourceScope(step('s', 'existing-directory'), 'codex_app_server', false).actual).toEqual(['existing-directory'])
  expect(resourceScope({ ...step('s', 'file'), write_paths: ['.'] }, 'codex_app_server', false).actual).toEqual(['.'])
})
it('07: four independent tool calls overlap before publishing, followed by an exclusive command', async () => {
  const h = host(), c = h.resources, signal = new AbortController().signal
  const gate = Promise.withResolvers<void>(), all = Promise.withResolvers<void>()
  const acquired = new Set<string>(), released: string[] = []
  const names = ['frontend', 'backend', 'docs', 'tests']
  const running = names.map(async name => {
    const tool = new ToolResources(h.directory)
    const channel = new ResourceChannel(h.store, { ...h.request(name, []), conversationId: name }, signal, () => {})
    const session = { directory: h.directory, read_only: false, network_access: false, event() {}, async request() {},
      async resource(event: Parameters<typeof channel.handle>[0]) {
        await channel.handle(event)
        if (event.phase === 'acquire') {
          acquired.add(name)
          if (acquired.size === 4) all.resolve()
          await gate.promise
        } else if (event.phase === 'release') released.push(name)
      } }
    try {
      const out = await tool.mutate(session, 'first', 'write', { file_path: name + '/output.txt', content: name }, () => {})
      expect(out.after).toBe(name)
    } finally { channel.close() }
  })
  await all.promise
  const command = c.wait(h.request('root', ['.']), signal, () => {})
  expect(c.view(owner).filter(r => r.state === 'active')).toHaveLength(4)
  expect(c.view(owner).filter(r => r.state === 'waiting')).toHaveLength(1)
  gate.resolve()
  await Promise.all(running)
  const exclusive = await command
  expect(released.sort()).toEqual([...names].sort())
  for (const name of names) expect(readFileSync(join(h.directory, name, 'output.txt'), 'utf8')).toBe(name)
  expect(c.finish(exclusive)).toBe(true)
  expect(c.view(owner)).toEqual([])
})
it('08+12: stable readers share, a pending editor wins over new readers, consult back edges fail without releasing the holder', async () => {
  const h = host(), c = h.resources, signal = new AbortController().signal
  const a = c.acquire(h.request('reader1', [], ['input'])), b = c.acquire(h.request('reader2', [], ['input']))
  const edit = c.wait(h.request('editor', ['input'], ['input']), signal, () => {})
  const readers = Array.from({ length: 32 }, (_, i) => c.wait(h.request('new' + i, [], ['input']), signal, () => {}))
  expect(() => c.depend('reader1', 'editor')).toThrow('循环')
  const unrelated = c.acquire(h.request('unrelated', ['input-2']))
  expect(c.finish(unrelated)).toBe(true)
  c.finish(a)
  expect(c.view(owner).filter(r => r.state === 'waiting')).toHaveLength(33)
  c.finish(b)
  const editor = await edit
  expect(editor.claims).toHaveLength(1)
  writeFileSync(join(h.directory, 'input'), 'edited')
  expect(c.view(owner).filter(r => r.state === 'waiting')).toHaveLength(32)
  c.finish(editor)
  const leases = await Promise.all(readers)
  expect(readFileSync(join(h.directory, 'input'), 'utf8')).toBe('edited')
  leases.forEach(l => c.finish(l))
  const stop = c.depend('A', 'B')
  expect(() => c.depend('B', 'A')).toThrow('循环')
  stop()
  c.depend('B', 'A')()
})
it('12: reverse expansion fails before mutation, and a timeout never evicts a running owner', async () => {
  const h = host(), c = h.resources, abort = new AbortController()
  const a = c.acquire(h.request('a', ['first'])), b = c.acquire(h.request('b', ['second']))
  const tryMore = (lease: typeof a, target: string) => new ResourceChannel(h.store, lease, abort.signal, () => {}, lease)
    .handle({ phase: 'acquire', callId: 'expansion', paths: [target], full: false, kind: 'write' })
  await expect(tryMore(a, 'second')).rejects.toThrow('预留')
  await expect(tryMore(b, 'first')).rejects.toThrow('预留')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 86400000)
  try {
    c.probe(true)
    expect(c.view(owner).filter(r => r.state === 'active')).toHaveLength(2)
    expect(c.ready(h.request('late', ['first']), () => true)).toBe(false)
  } finally { clock.mockRestore() }
  expect(c.finish(b)).toBe(true)
  expect(c.finish(a)).toBe(true)
})
it('07+12: compare legacy and host decisions, 96 competing operations on 8 files without lost increments or duplicates', async () => {
  const h = host(), c = h.resources, old = new FileWriteCoordinator()
  const input = h.request('first', ['shared'])
  old.acquire('first', input.claims)
  const held = c.acquire(input)
  const read = h.request('stable', [], ['shared'])
  expect(old.conflict(read.claims.map(r => ({ ...r, stable: false })))).toBe(false)
  expect(c.ready(read, () => true)).toBe(false)
  c.forget(read.key)
  c.finish(held)
  const signal = new AbortController().signal, active = new Set<string>(), done = new Set<number>()
  let peak = 0
  await Promise.all(Array.from({ length: 96 }, async (_, i) => {
    const name = 'f' + i % 8, path = join(h.directory, name)
    const lease = await c.wait(h.request('write-' + i, [name]), signal, () => {})
    expect(active.has(name)).toBe(false)
    active.add(name)
    peak = Math.max(peak, active.size)
    const old = i < 8 ? 0 : Number(readFileSync(path, 'utf8'))
    await new Promise<void>(resolve => setImmediate(resolve))
    writeFileSync(path, String(old + 1))
    active.delete(name)
    done.add(i)
    c.finish(lease)
  }))
  expect(done.size).toBe(96)
  expect(peak).toBe(8)
  for (let i = 0; i < 8; i++) expect(readFileSync(join(h.directory, 'f' + i), 'utf8')).toBe('12')
  expect(c.view(owner).filter(r => r.state !== 'released')).toHaveLength(0)
}, 30000)
