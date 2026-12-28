import { afterEach, expect, it, vi } from 'vitest'
import { closeSync, mkdirSync, openSync, readFileSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { FileWriteCoordinator, projectFileScope, projectHostPath, projectRuntimePath } from '../src/cluster/file-handoff.ts'
import { fileError, normalizeFilePath } from '../src/cluster/file-storage.ts'
import { TaskDelivery } from '../src/cluster/delivery.ts'
import { Store } from '../src/app/store.ts'
import { enableRuntimePool, nativeOwnerKey } from '../src/cluster/runtime-pool.ts'
import { PlanSchema } from '../src/cluster/schema.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { decideDelivery, deliveryHost, deliveryIdentity, deliveryRuntime } from './fixtures/task-delivery.ts'

const clean: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close() })
const response = (output: unknown) => ({ thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(), output })
const step = (id: string, path: string, dependencies: string[] = []): PlanStep => ({ id, role: 'executor', title: id, acceptance: '核对实际文件', depends_on: dependencies, write_paths: [path], output_files: [path] })
function host(adapter: Reasoner) { const h = deliveryHost(adapter); clean.push(h.close); return h }
const summary = (name: string, text = 'ready') => response({ state: 'ready', summary: text, delivery: { files: [{ path: name, name }], checks: [] } })
function current(h: ReturnType<typeof host>, id: string) { return h.engine.taskGroup(id, 'local-owner') }

it('maps one project file for local, Conda and Docker surfaces and rejects cross-root paths', () => {
  const h = host({ run: async () => summary('unused') }), path = 'outputs/报告.txt'; mkdirSync(join(h.directory, 'outputs'))
  const environment = { kind: 'docker' as const, executable: process.execPath, container_id: 'a'.repeat(64), directory: '/project' }
  expect(projectRuntimePath(h.directory, path)).toBe(join(h.directory, path))
  expect(projectRuntimePath(h.directory, path, { kind: 'conda', executable: process.execPath, prefix: h.directory })).toBe(join(h.directory, path))
  expect(projectRuntimePath(h.directory, path, environment)).toBe('/project/' + path)
  expect(projectHostPath(h.directory, '/project/' + path, environment)).toBe(path)
  for (const value of ['/other/file', '/project/../other/file', '../file', 'C:secret']) expect(() => projectHostPath(h.directory, value, environment)).toThrow()
})
it('canonicalizes case and rejects junction, hard-link and missing-path traversal declarations', () => {
  const h = host({ run: async () => summary('unused') })
  mkdirSync(join(h.directory, 'real')); symlinkSync(join(h.directory, 'real'), join(h.directory, 'alias'), 'junction')
  expect(() => projectFileScope(h.directory, 'alias/new.txt')).toThrow('链接')
  expect(() => projectFileScope(h.directory, '../new.txt')).toThrow()
  if (process.platform === 'win32') expect(projectFileScope(h.directory, 'RESULT.TXT')).toBe(projectFileScope(h.directory, 'result.txt'))
})
it('coordinates file and directory overlap, readers and legacy unknown ranges independently of project spelling', () => {
  const h = host({ run: async () => summary('unused') }), locks = new FileWriteCoordinator(), path = (name: string) => projectFileScope(h.directory, name)
  locks.acquire('writer', [{ path: path('outputs'), write: true }])
  expect(locks.conflict([{ path: path('outputs/a.txt'), write: true }])).toBe(true)
  expect(locks.conflict([{ path: path('outputs/a.txt'), write: false }])).toBe(false)
  expect(locks.conflict([{ path: path('other.txt'), write: true }])).toBe(false)
  expect(locks.conflict([{ path: path('.'), write: true }])).toBe(true)
  locks.release('writer'); locks.acquire('reader', [{ path: path('outputs/a.txt'), write: false }])
  expect(locks.conflict([{ path: path('outputs/a.txt'), write: false }])).toBe(false)
  expect(locks.conflict([{ path: path('outputs/a.txt'), write: true }])).toBe(false)
})
it('validates dependency provenance and safe relative declarations without changing legacy plans', () => {
  const a = step('a', 'a.txt'), b = { ...step('b', 'a.txt', ['a']), input_files: [{ path: 'a.txt', from_step: 'a' }] }
  expect(PlanSchema.safeParse({ expected_version: 1, steps: [a, b] }).success).toBe(true)
  for (const changed of [{ ...b, depends_on: [] }, { ...b, input_files: [{ path: '../a', from_step: 'a' }] }, { ...b, role: 'verifier', write_paths: ['a.txt'] }])
    expect(PlanSchema.safeParse({ expected_version: 1, steps: [a, changed] }).success).toBe(false)
  expect(normalizeFilePath('./a.txt')).toBe('a.txt')
})
it('allows independent reports only in write_paths and rejects contradictory delivery instructions before approval', () => {
  const build = step('build', 'a.txt')
  const review = { ...step('review', 'independent.md', ['build']), role: 'verifier' }
  const parse = (output_files: string[]) => PlanSchema.safeParse({ expected_version: 1, steps: [build, { ...review, output_files }] })
  expect(parse([]).success).toBe(true)
  expect(parse(['independent.md']).error?.issues[0]).toMatchObject({ path: ['steps', 1, 'output_files'], message: expect.stringContaining('write_paths') })
})
it.each(['.', 'out'])('releases unchanged peer versions after a broad write to %s before verification', async scope => {
  const h = host({ run: async (role, input, _schema, _signal, _configuration, session) => {
    const context = JSON.parse(input)
    if (role === 'verifier') return response({ state: 'ready', summary: '已核对', delivery: { files: [], checks:
      context.delivery_candidates.map((file: any) => ({ artifact_id: file.id, sha256: file.sha256, status: 'passed', method: '核对文件', evidence: file.path })) } })
    const name = context.work_item.output_files[0]
    writeFileSync(join(session!.directory, name), name)
    return summary(name)
  } })
  mkdirSync(join(h.directory, 'out'))
  const detail = h.prepare([step('a', 'out/a.txt'), { ...step('b', 'out/b.txt', ['a']), write_paths: [scope] },
    { id: 'verify', role: 'verifier', title: '独立核对', acceptance: '原版与新增文件', depends_on: ['a', 'b'],
      input_files: [{ from_step: 'a', path: 'out/a.txt' }, { from_step: 'b', path: 'out/b.txt' }], output_files: [], write_paths: [] }])
  h.effects.start(); await h.effects.idle()
  const end = decideDelivery(h, detail.task.id)
  expect(end.task.stage, end.task.blocker).toBe('completed')
  expect(end.delivery!.manifest!.check_ids).toHaveLength(2)
  expect(end.delivery!.artifacts[0]!.file!.invalidated_at).toBeUndefined()
})
it('queues a conflicting native launch while allowing an unrelated file to run, then releases responsibility', async () => {
  const calls: string[] = []; let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const h = host({ run: async (_role, input, _schema, _signal, _configuration, session) => {
    const work = JSON.parse(input).work_item; calls.push(work.id)
    if (work.id === 'first') await gate
    writeFileSync(join(session!.directory, work.output_files[0]), work.id)
    return summary(work.output_files[0])
  } })
  const detail = h.prepare([step('first', 'shared.txt'), step('second', 'shared.txt'), step('other', 'other.txt')], undefined, ['native'], 3)
  h.effects.start()
  try {
    await vi.waitFor(() => { expect(calls).toContain('other'); expect(calls).toContain('first') })
    expect(calls).not.toContain('second')
    expect(current(h, detail.task.id).work_items.find(item => item.title === 'second')?.file_wait).toContain('排队')
  } finally { release() }
  await h.effects.idle()
  expect(calls).toEqual(['first', 'other', 'second'])
  const final = decideDelivery(h, detail.task.id)
  expect(final.task.stage, final.task.blocker).toBe('completed')
})
it('hands off the registered version, edits the original path, and verifies the new revision without changing permissions', async () => {
  const receipts: any[] = []
  const h = host({ run: async (role, input, _schema, _signal, _configuration, session) => {
    const context = JSON.parse(input), work = context.work_item, path = join(session!.directory, 'shared.txt')
    if (work.id === 'build') { writeFileSync(path, 'first'); return summary('shared.txt') }
    receipts.push(...context.file_handoff)
    expect(context.file_handoff[0]).toMatchObject({ state: 'ready', relative_path: 'shared.txt', path })
    if (role !== 'verifier') { expect(readFileSync(path, 'utf8')).toBe('first'); writeFileSync(path, 'second'); return summary('shared.txt') }
    expect(session!.read_only).toBe(false); expect(session!.permission_mode).toBeUndefined()
    expect(readFileSync(path, 'utf8')).toBe('second')
    return response({ state: 'ready', summary: '已独立核对新版本', delivery: { files: [], checks: context.delivery_candidates.map((file: any) => ({ artifact_id: file.id, sha256: file.sha256, status: 'passed', method: '读取原路径', evidence: '内容为 second' })) } })
  } })
  const build = step('build', 'shared.txt'), edit = { ...step('edit', 'shared.txt', ['build']), input_files: [{ path: 'shared.txt', from_step: 'build' }] }
  const verify: PlanStep = { id: 'verify', role: 'verifier', title: 'verify', acceptance: '核对新版', depends_on: ['edit'], input_files: [{ path: 'shared.txt', from_step: 'edit' }], write_paths: [], output_files: [] }
  const detail = h.prepare([build, edit, verify]); h.effects.start(); await h.effects.idle()
  const final = decideDelivery(h, detail.task.id)
  expect(final.task.stage).toBe('completed'); expect(final.delivery!.artifacts.map(file => file.revision)).toEqual([1, 2])
  expect(receipts.map(file => file.revision)).toEqual([1, 2])
  expect(final.delivery!.artifacts[0]!.file!.invalidated_at).toBeTruthy()
  expect(h.store.memory.entries.list(detail.task.id).filter(item => item.kind === 'file.handoff')).toHaveLength(3)
})
it('does not hand off residual files from a failed source', async () => {
  const calls: string[] = []
  const h = host({ run: async (_role, input, _schema, _signal, _configuration, session) => {
    calls.push(JSON.parse(input).work_item.id); writeFileSync(join(session!.directory, 'residual.txt'), 'partial')
    return response({ state: 'failed', summary: '未写完' })
  } })
  const detail = h.prepare([step('source', 'residual.txt'), step('target', 'result.txt', ['source'])]); h.effects.start(); await h.effects.idle()
  expect(calls).toEqual(['source']); expect(current(h, detail.task.id).delivery!.artifacts).toEqual([])
})
it('blocks downstream use when the registered upstream version changed before handoff', async () => {
  const calls: string[] = []
  const h = host({ run: async (_role, input, _schema, _signal, _configuration, session) => {
    calls.push(JSON.parse(input).work_item.id); writeFileSync(join(session!.directory, 'source.txt'), 'registered'); return summary('source.txt')
  } })
  const original = h.engine.recordTaskOutput.bind(h.engine)
  h.engine.recordTaskOutput = (...args) => { original(...args); writeFileSync(join(h.directory, 'source.txt'), 'external replacement') }
  const detail = h.prepare([step('source', 'source.txt'), step('target', 'target.txt', ['source'])]); h.effects.start(); await h.effects.idle()
  expect(calls).toEqual(['source']); expect(current(h, detail.task.id).task.blocker).toContain('变更')
})
it('rejects a normal completion with missing output registration or undeclared modifications', async () => {
  for (const extra of [false, true]) {
    const h = host({ run: async (_role, _input, _schema, _signal, _configuration, session) => {
      writeFileSync(join(session!.directory, extra ? 'other.txt' : 'required.txt'), 'data')
      return extra ? summary('other.txt') : response({ state: 'ready', summary: '未登记文件' })
    } })
    const detail = h.prepare([step('source', 'required.txt')]); h.effects.start(); await h.effects.idle()
    expect(current(h, detail.task.id).task.stage).toBe('waiting_input')
    expect(current(h, detail.task.id).task.blocker).toContain('补登记')
    expect(current(h, detail.task.id).delivery!.artifacts).toEqual([])
  }
})
async function completed() {
  const h = host({ run: async (_role, _input, _schema, _signal, _configuration, session) => { writeFileSync(join(session!.directory, 'result.txt'), 'original'); return summary('result.txt') } })
  const detail = h.prepare([step('build', 'result.txt')]); h.effects.start(); await h.effects.idle()
  return { h, id: detail.task.id, path: join(h.directory, 'result.txt'), original: decideDelivery(h, detail.task.id) }
}
it.each(['intact', 'changed', 'replaced', 'unsettled', 'missing-owner', 'outstanding-lease'])('reconciles abandoned write reservations only with a settled attempt and original version (%s)', async scenario => {
  const { h, id, path, original } = await completed()
  const file = original.delivery!.artifacts[0]!
  const delivery = new TaskDelivery(h.store, () => new Date().toISOString())
  const owner = { ticket_id: file.ticket_id, assignment_id: scenario === 'missing-owner' ? 'unknown' : file.assignment_id }
  delivery.beginWrite(id, ['.'], owner)
  if (scenario === 'unsettled') h.store.set('native-peer-pending:' + file.assignment_id, { question_id: 'open' })
  if (scenario === 'changed') writeFileSync(path, 'changes')
  if (scenario === 'replaced') { unlinkSync(path); writeFileSync(path, 'original') }
  h.dispatcher.close()
  const db = new Store(h.filename)
  const pool = enableRuntimePool(db)
  const runtime = deliveryRuntime(db, { async run() { throw Error('must not dispatch on recovery') } })
  clean.push(async () => { runtime.dispatcher.close(); await runtime.effects.drain(); await pool.close(); db.close() })
  if (scenario === 'outstanding-lease') {
    const native = db.tickets.get(owner.ticket_id)!.assignments.at(-1)!.native!
    db.set(nativeOwnerKey(native.runtime, native.thread_id!), { token: 'uncertain', pid: process.pid })
  }
  const restarted = new TaskDelivery(db, () => new Date().toISOString())
  runtime.dispatcher.recover()
  restarted.refresh(id)
  const read = () => restarted.state(id).artifacts[0]!.file!
  if (scenario === 'intact') expect(read()).toMatchObject({ state: file.file!.state })
  else if (scenario === 'unsettled' || scenario === 'missing-owner' || scenario === 'outstanding-lease') {
    expect(read().error_code).toBe('editing')
    if (scenario === 'unsettled') {
      db.delete('native-peer-pending:' + file.assignment_id)
      restarted.refresh(id)
      expect(read().state).toBe(file.file!.state)
    }
  } else expect(read()).toMatchObject({ state: 'dirty', invalidated_at: expect.any(String) })
  expect(restarted.state(id).manifest!.hash).toBe(original.delivery!.manifest!.hash)
})
it('reviews external changes and deletion while preserving completion, revision, expected hash and history', async () => {
  const { h, id, path, original } = await completed(), artifact = original.delivery!.artifacts[0]!
  writeFileSync(path, 'changed')
  await vi.waitFor(() => expect(h.store.cluster.deliveries.get(id)!.artifacts[0]!.file!.state).toBe('dirty'))
  let detail = current(h, id)
  expect(detail.task.stage).toBe('completed'); expect(detail.delivery!.manifest!.hash).toBe(original.delivery!.manifest!.hash)
  expect(detail.delivery!.artifacts[0]).toMatchObject({ sha256: artifact.sha256, revision: 1 })
  expect(detail.delivery!.artifacts[0]!.file!.observed_sha256).toBe(createHash('sha256').update('changed').digest('hex'))
  unlinkSync(path); detail = current(h, id)
  expect(detail.delivery!.artifacts[0]!.file!.state).toBe('missing'); expect(detail.task.stage).toBe('completed')
})
it('retains acceptance on timestamp-only change but never revives checks after bytes are changed and restored', async () => {
  const { h, id, path } = await completed()
  const delivery = new TaskDelivery(h.store, () => new Date().toISOString())
  utimesSync(path, new Date(), new Date(Date.now() + 1000)); delivery.refresh(id)
  expect(delivery.state(id).artifacts[0]!.file!.invalidated_at).toBeUndefined()
  writeFileSync(path, 'different'); delivery.refresh(id)
  writeFileSync(path, 'original'); delivery.refresh(id)
  expect(delivery.state(id).artifacts[0]!.file).toMatchObject({ state: 'dirty', invalidated_at: expect.any(String) })
})
it('distinguishes sharing violations from generic access failures and cancellation', () => {
  expect(fileError({ win32Code: 32 }).code).toBe('file_locked')
  expect(fileError({ code: 'EACCES' }).code).toBe('denied')
  expect(fileError({ code: 'ENOENT' }).code).toBe('not_found')
  expect(fileError({ name: 'AbortError' }).code).toBe('cancelled')
})
it('blocks an explicitly required input that the successful source never registered', async () => {
  const calls: string[] = []
  const h = host({ run: async (_role, input) => { calls.push(JSON.parse(input).work_item.id); return response({ state: 'ready', summary: '只提交文字说明' }) } })
  const detail = h.prepare([{ ...step('source', 'source.txt'), output_files: [] }, { ...step('target', 'result.txt', ['source']), input_files: [{ path: 'source.txt', from_step: 'source' }] }])
  h.effects.start(); await h.effects.idle()
  const final = current(h, detail.task.id)
  expect(calls).toEqual(['source']); expect(final.task.stage).toBe('waiting_input'); expect(final.task.blocker).toContain('尚未登记')
})
it('keeps legacy unknown writes serial and releases responsibility before launching the next step', async () => {
  const calls: string[] = []; let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const h = host({ run: async (_role, input, _schema, _signal, _configuration, session) => {
    const work = JSON.parse(input).work_item; calls.push(work.id)
    if (work.id === 'a') await gate
    writeFileSync(join(session!.directory, work.id + '.txt'), work.id); return summary(work.id + '.txt')
  } })
  const a = { ...step('a', 'a.txt'), write_paths: undefined, output_files: undefined }, b = step('b', 'b.txt')
  const detail = h.prepare([a, b], undefined, ['native'], 3); h.effects.start()
  try { await vi.waitFor(() => expect(calls).toEqual(['a'])); expect(current(h, detail.task.id).work_items[1]!.file_wait).toContain('保守串行') }
  finally { release() }
  await h.effects.idle(); expect(calls).toEqual(['a', 'b']); expect(decideDelivery(h, detail.task.id).task.stage).toBe('completed')
})
it('transfers one path across two runtime bindings using host receipts rather than copying result bytes', async () => {
  const runtimes: string[] = []
  const h = host({ run: async (_role, input, _schema, _signal, configuration, session) => {
    const work = JSON.parse(input).work_item, path = join(session!.directory, 'handoff.txt'); runtimes.push(configuration!.agent.runtime)
    if (work.id === 'create') writeFileSync(path, 'first')
    else { expect(JSON.parse(input).file_handoff[0].revision).toBe(1); expect(readFileSync(path, 'utf8')).toBe('first'); writeFileSync(path, 'second') }
    return summary('handoff.txt')
  } })
  h.settings.saveRuntime('claude_cli', { expected_version: h.settings.runtime('claude_cli').version, path: process.execPath, model: 'controlled', api_key_env: '' }, deliveryIdentity())
  const { id, version, ...profile } = h.settings.agents().find(agent => agent.id === 'analyst')!
  h.settings.saveAgent(id, { ...profile, runtime: 'claude_cli', expected_version: version }, deliveryIdentity())
  const detail = h.prepare([step('create', 'handoff.txt'), { ...step('edit', 'handoff.txt', ['create']), role: 'analyst' }])
  h.effects.start(); await h.effects.idle()
  expect(runtimes).toEqual(['codex_app_server', 'claude_cli'])
  const final = decideDelivery(h, detail.task.id)
  expect(final.task.stage).toBe('completed'); expect(final.delivery!.artifacts.map(file => file.revision)).toEqual([1, 2])
  expect(final.delivery!.artifacts.every(file => h.store.cluster.deliveries.file(file.id)!.data === '')).toBe(true)
})
it.runIf(process.platform === 'win32')('shares an idle Windows writer during ordinary handoff but preserves strict download protection', async () => {
  const { h, id, path } = await completed(), delivery = new TaskDelivery(h.store, () => new Date().toISOString())
  const target: PlanStep = { ...step('target', 'later.txt', ['build']), input_files: [{ path: 'result.txt', from_step: 'build' }] }
  const writer = openSync(path, 'r+')
  const artifact = delivery.state(id).artifacts[0]!
  try {
    await expect(delivery.handoff(id, target)).resolves.toMatchObject([{ revision: 1, state: 'ready', sha256: artifact.sha256,
      source_assignment_id: artifact.assignment_id, plan_hash: artifact.plan_hash, object_id: expect.any(String) }])
    await expect(delivery.content(id, artifact.id, 'local-owner')).rejects.toMatchObject({ code: 'file_locked' })
  }
  finally { closeSync(writer) }
  expect(delivery.state(id).artifacts[0]!.file).toMatchObject({ error_code: 'file_locked' })
  expect(delivery.state(id).artifacts[0]!.file!.invalidated_at).toBeUndefined()
  await expect(delivery.handoff(id, target)).resolves.toMatchObject([{ revision: 1, state: 'ready' }])
  expect(delivery.state(id).artifacts[0]!.file!.state).toBe('ready')
  expect(delivery.state(id).artifacts[0]!.file!.error_code).toBeUndefined()
})
it('releases a cancelled source’s claims before another task can use the same project path', async () => {
  let entered!: () => void, release!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve }), held = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  const h = host({ run: async (_role, _input, _schema, _signal, _configuration, session) => {
    if (++calls === 1) { entered(); await held }
    writeFileSync(join(session!.directory, 'shared.txt'), String(calls)); return summary('shared.txt')
  } })
  const first = h.prepare([step('first', 'shared.txt')]); h.effects.start(); await waiting
  const second = h.prepare([step('second', 'shared.txt')])
  const beforeStop = current(h, first.task.id)
  h.engine.stopTaskGroup(first.task.id, { expected_version: beforeStop.task.version }, deliveryIdentity())
  release(); await h.effects.idle()
  expect(current(h, first.task.id).task.stage).toBe('cancelled')
  expect(current(h, first.task.id).delivery!.artifacts).toEqual([])
  expect(decideDelivery(h, second.task.id).task.stage).toBe('completed'); expect(calls).toBe(2)
})
it('completes a production step when an unrelated external file changes and records a non-blocking event', async () => {
  const h = host({ run: async (_role, _input, _schema, _signal, _configuration, session) => {
    writeFileSync(join(session!.directory, 'required.txt'), 'done')
    writeFileSync(join(session!.directory, 'external-fix.ts'), 'export const otherFix = true\n')
    return summary('required.txt')
  } })
  const detail = h.prepare([step('source', 'required.txt')])
  h.effects.start(); await h.effects.idle()
  const final = decideDelivery(h, detail.task.id)
  expect(final.task.stage, final.task.blocker).toBe('completed')
  expect(final.delivery!.artifacts.map(file => file.path)).toEqual(['required.txt'])
  const notice = final.events.find(event => event.type === 'file.undeclared_observed')
  expect(notice).toBeTruthy()
  expect(notice!.data.paths).toContain('external-fix.ts')
  expect(String(notice!.data.reason)).toContain('external-fix.ts')
})
it('retains independent receipts, flags an unknown source and suspends only affected input checks', async () => {
  const build = step('build', 'shared.txt')
  const verify: PlanStep = { id: 'verify', role: 'verifier', title: 'verify', acceptance: '核对交付文件', depends_on: ['build'], input_files: [{ path: 'shared.txt', from_step: 'build' }], write_paths: [], output_files: [] }
  for (const mutateReviewed of [false, true]) {
    const h = host({ run: async (role, input, _schema, _signal, _configuration, session) => {
      const context = JSON.parse(input)
      if (role !== 'verifier') {
        writeFileSync(join(session!.directory, 'shared.txt'), 'verified-content')
        return summary('shared.txt')
      }
      if (mutateReviewed) writeFileSync(join(session!.directory, 'shared.txt'), 'tampered-content')
      else writeFileSync(join(session!.directory, 'external-fix.ts'), 'export const unrelated = 1\n')
      return response({ state: 'ready', summary: '已核对', delivery: { files: [], checks: context.delivery_candidates.map((file: any) => ({ artifact_id: file.id, sha256: file.sha256, status: 'passed', method: '读取原路径', evidence: '检查完成' })) } })
    } })
    const detail = h.prepare([build, verify])
    h.effects.start(); await h.effects.idle()
    const final = current(h, detail.task.id)
    expect(final.delivery!.manifest).toBeUndefined()
    expect(final.delivery!.checks).toMatchObject([{ status: 'passed', evidence: '检查完成' }])
    expect(final.delivery!.incidents).toMatchObject([{ kind: 'unresolved', path: mutateReviewed ? 'shared.txt' : 'external-fix.ts' }])
    if (!mutateReviewed) {
      expect(final.delivery!.checks[0]!.review_reason).toBeUndefined()
      const notice = final.events.find(event => event.type === 'verification.scope_violation')
      expect(notice).toBeTruthy()
      expect(notice!.data.paths).toContain('external-fix.ts')
      expect(String(notice!.data.reason)).toContain('external-fix.ts')
    } else {
      expect(final.delivery!.checks[0]!.review_reason).toBeTruthy()
      expect(final.delivery!.artifacts[0]!.file!.invalidated_at).toBeTruthy()
      expect(final.events.some(event => event.type === 'verification.version_conflict')).toBe(true)
    }
  }
})
