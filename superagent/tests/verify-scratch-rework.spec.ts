import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { LEGACY_INSTRUCTIONS, workerAgentMd } from '../src/cluster/agent-defaults.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'

const fault = vi.hoisted(() => ({ collide: false, collision: '', busy: '', attempts: 0 }))
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, mkdirSync(path: string, options: any) {
    if (fault.collide && /[\\/]\.agents-verify[\\/]/.test(path)) {
      fault.collide = false
      fault.collision = path
      fs.mkdirSync(path)
    }
    return fs.mkdirSync(path, options)
  }, rmSync(path: string, options: any) {
    if (path === fault.busy) {
      fault.attempts++
      throw Object.assign(new Error('occupied'), { code: 'EBUSY' })
    }
    return fs.rmSync(path, options)
  } }
})

const hosts: ReturnType<typeof deliveryHost>[] = []
afterEach(async () => {
  fault.busy = ''; fault.collide = false
  for (const h of hosts.splice(0)) await h.close()
})
function host(worker: Reasoner) {
  const h = deliveryHost(worker)
  hosts.push(h)
  return h
}
const build = { id: 'build', role: 'executor' as const, title: '制作', acceptance: '生成', depends_on: [] }
const verify = { id: 'verify', role: 'verifier' as const, title: '检查', acceptance: '验收', depends_on: ['build'] }
const reply = (thread_id: string, delivery?: unknown, state = 'ready') => ({
  thread_id, turn_id: crypto.randomUUID(), output: { state, summary: '检查结果', delivery },
})
const review = (ctx: any, failed: string[] = []) => ({ files: [], checks: ctx.delivery_candidates.map((f: any) => ({
  artifact_id: f.id, sha256: f.sha256, status: failed.includes(f.path) ? 'failed' : 'passed',
  method: '复现 ' + f.path, evidence: '输入 0 预期 1 实际 2',
})) })
function fixture(check: (ctx: any, root: string) => Promise<string> | string) {
  return host({ run: async (role, input, schema, signal, config, session) => {
    const ctx = JSON.parse(input)
    if (role !== 'verifier') return reply('make')
    const state = await check(ctx, session!.directory)
    return reply(session!.resumed_thread ?? ctx.work_item.id, state === 'missing' ? undefined : review(ctx), state === 'missing' ? 'ready' : state)
  } })
}
async function run(h: ReturnType<typeof host>, parallel = false, tools = ['native']) {
  const start = h.prepare(parallel ? [build, verify, { ...verify, id: 'peer' }] : [build, verify], undefined, tools, 2)
  h.effects.start()
  await h.effects.idle()
  return h.engine.taskGroup(start.task.id, 'local-owner')
}

it('retries exclusive creation, waits for turn exit and preserves preexisting paths', async () => {
  let path = '', present = false
  const h = fixture(async (ctx, root) => {
    path = join(root, ctx.verify_scratch_dir)
    await new Promise(resolve => setTimeout(resolve, 30))
    present = existsSync(path)
    return 'ready'
  })
  mkdirSync(join(h.directory, '.agents-verify'))
  fault.collide = true
  const end = await run(h)
  expect(end.task.stage, end.task.blocker).toBe('completed')
  expect(present).toBe(true)
  expect(path).not.toBe(fault.collision)
  expect(existsSync(fault.collision)).toBe(true)
  expect(existsSync(path)).toBe(false)
})

it('rejects a junction parent without touching its target', async () => {
  const check = vi.fn(() => 'ready'), h = fixture(check)
  const target = join(h.directory, 'user')
  mkdirSync(target)
  symlinkSync(target, join(h.directory, '.agents-verify'), 'junction')
  expect((await run(h)).task.stage).toBe('waiting_input')
  expect(check).not.toHaveBeenCalled()
  expect(existsSync(target)).toBe(true)
})

it('retains occupied scratch after retries and warns on recovery without deleting', async () => {
  const h = fixture((ctx, root) => { fault.busy = join(root, ctx.verify_scratch_dir); return 'ready' })
  const end = await run(h)
  expect(fault.attempts).toBe(5)
  const residual = fault.busy
  fault.busy = ''
  h.dispatcher.recover()
  expect(h.store.cluster.events.recent(end.task.id).filter(e => e.type === 'verification.scratch_retained')).toHaveLength(2)
  expect(existsSync(residual)).toBe(true)
  expect(h.store.keys('verify-scratch:')).toHaveLength(1)
})

it.each(['ready', 'blocked', 'failed', 'throw', 'cancel'])('audits user-owned paths at %s exit without rollback', async state => {
  const h = fixture((ctx, root) => {
    writeFileSync(join(root, '.agents-verify', 'user.ts'), 'changed')
    if (state === 'throw') throw new Error('disconnected')
    if (state === 'cancel') {
      const id = ctx.worker_authorization.task_id
      h.engine.stopTaskGroup(id, { expected_version: h.store.cluster.groups.get(id)!.version }, deliveryIdentity())
    }
    return state
  })
  const parent = join(h.directory, '.agents-verify')
  mkdirSync(parent)
  writeFileSync(join(parent, 'user.ts'), 'original')
  const end = await run(h)
  expect(end.events.find(e => e.type === 'verification.scope_violation')?.data.paths).toContain('.agents-verify/user.ts')
  expect(end.delivery!.checks).toHaveLength(state === 'ready' ? 1 : 0)
  if (state === 'ready') expect(end.delivery!.incidents).toMatchObject([{ path: '.agents-verify/user.ts', kind: 'unresolved' }])
  expect(end.delivery!.manifest).toBeUndefined()
  expect(readFileSync(join(parent, 'user.ts'), 'utf8')).toBe('changed')
})

it.each([false, true])('isolates simultaneous scratch writes and flags shared source edits (%s)', async conflict => {
  const paths = new Set<string>()
  const h = fixture(async (ctx, root) => {
    paths.add(ctx.verify_scratch_dir)
    writeFileSync(join(root, ctx.verify_scratch_dir, 'case.ts'), 'test')
    await vi.waitFor(() => expect(paths.size).toBe(2), { timeout: 2000 })
    if (conflict) writeFileSync(join(root, 'source.ts'), ctx.verify_scratch_dir)
    return 'ready'
  })
  const end = await run(h, true)
  expect(paths.size).toBe(2)
  expect(end.task.stage === 'completed', end.task.blocker).toBe(!conflict)
  expect(end.events.some(e => e.type === 'verification.scope_violation')).toBe(conflict)
  expect(end.events.some(e => e.type === 'verification.version_conflict')).toBe(false)
  expect(end.delivery!.checks).toHaveLength(2)
  if (conflict) expect(end.delivery!.manifest).toBeUndefined()
  expect(existsSync(join(h.directory, '.agents-verify'))).toBe(false)
})

it.each(['native', 'native-read-only'])('preserves %s on supplement and leaves the empty parent intact', async tool => {
  const scopes: boolean[] = []
  const h = fixture(ctx => { scopes.push(!!ctx.verify_scratch_dir); return scopes.length === 1 ? 'missing' : 'ready' })
  const parent = join(h.directory, '.agents-verify')
  mkdirSync(parent)
  const end = await run(h, false, [tool])
  h.engine.dispatchVerification(end.task.id, { expected_version: end.task.version }, deliveryIdentity())
  await h.effects.idle()
  expect(scopes).toEqual([tool === 'native', tool === 'native'])
  expect(h.store.cluster.groups.get(end.task.id)!.stage).toBe('completed')
  expect(existsSync(parent)).toBe(true)
})

it.each(['executor', 'verifier'])('upgrades only exact legacy %s templates', role => {
  const h = fixture(() => 'ready'), agent = h.settings.agents().find(a => a.id === role)!
  const old = LEGACY_INSTRUCTIONS[role]![0]!
  expect(workerAgentMd({ ...agent, agent_md: old })).toContain(role === 'executor' ? 'rework_feedback' : 'verify_scratch_dir')
  expect(workerAgentMd({ ...agent, agent_md: old + ' custom' })).toBe(old + ' custom')
})

it('batches failed files, retains unchanged input, and rejects the superseded producer receipt', async () => {
  const calls: string[] = []
  let old = '', rejected = false
  const h = host({ run: async (role, input, schema, signal, config, session) => {
    const ctx = JSON.parse(input), id = session!.resumed_thread ?? ctx.work_item.id
    const repeat = calls.includes(id)
    calls.push(id)
    if (role === 'verifier') return reply(id, review(ctx, repeat ? [] : ['a.txt', 'b.txt']))
    if (id !== 'build') return reply(id)
    if (repeat) {
      expect(ctx.rework_feedback).toContain('输入 0 预期 1 实际 2')
      expect(ctx.rework_feedback).toContain('复现 a.txt')
      expect(ctx.rework_feedback).toContain('复现 b.txt')
      expect(() => h.engine.recordTaskOutput(ctx.worker_authorization.ticket_id, old, { summary: 'late' })).toThrow('失效')
      rejected = true
    }
    old = ctx.worker_authorization.assignment_id
    const paths = repeat ? ['a.txt', 'b.txt'] : ['a.txt', 'b.txt', 'stable.txt']
    for (const path of paths) writeFileSync(join(session!.directory, path), String(repeat))
    return reply(id, { files: paths.map(path => ({ path, name: path })), checks: [] })
  } })
  const files = ['a.txt', 'b.txt', 'stable.txt']
  const start = h.prepare([{ ...build, output_files: files, write_paths: files },
    ...['a.txt', 'stable.txt'].map(path => ({ ...build, id: path.split('.')[0]!, depends_on: ['build'], input_files: [{ path, from_step: 'build' }], write_paths: [] })),
    { ...verify, depends_on: ['build', 'a', 'stable'] }])
  h.effects.start()
  await h.effects.idle()
  const end = h.engine.taskGroup(start.task.id, 'local-owner')
  expect(end.task.stage, end.task.blocker + calls.join(',')).toBe('completed')
  expect(rejected).toBe(true)
  expect(calls.slice(4)).toEqual(['build', 'a', 'verify'])
  expect(end.task.automation![start.plan!.hash]!.reworks).toBe(1)
  const failed = end.delivery!.checks.filter(c => c.status === 'failed')
  expect(failed).toHaveLength(2)
  for (const check of failed) expect(end.delivery!.manifest!.check_ids).not.toContain(check.id)
}, 15000)

it('persists the three-round cap and refuses controller reassignment after exhaustion', async () => {
  const h = host({ run: async (role, input, schema, signal, config, session) => {
    const ctx = JSON.parse(input), id = session!.resumed_thread ?? ctx.work_item.id
    if (role !== 'verifier') return reply(id)
    const delivery = review(ctx)
    for (const check of delivery.checks) check.status = 'failed'
    return reply(id, delivery)
  } })
  const end = await run(h)
  expect(end.task.blocker).toContain('已返工 3 轮')
  const reopened = new Store(h.filename)
  try { expect(reopened.cluster.groups.get(end.task.id)!.automation![end.plan!.hash]!.reworks).toBe(3) }
  finally { reopened.close() }
  expect(() => h.engine.reworkSteps(end.task.id, [{ step_id: 'build', instruction: '再次修复' }], deliveryIdentity())).toThrow('已返工 3 轮')
}, 15000)
