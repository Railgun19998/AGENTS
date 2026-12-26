import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { decideDelivery, deliveryHost } from './fixtures/task-delivery.ts'
import { TaskDelivery } from '../src/cluster/delivery.ts'
import { monitorInputs } from '../src/cluster/verification-window.ts'
import { readHandoff } from '../src/cluster/stable-read.ts'
import { fingerprint } from '../src/cluster/file-storage.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import type { DeliveryArtifact } from '../src/cluster/delivery-model.ts'

const active: ReturnType<typeof deliveryHost>[] = []
afterEach(async () => { for (const host of active.splice(0)) await host.close() })
const make = (id: string, paths: string[]): PlanStep => ({ id, role: 'executor', title: id, acceptance: '登记确定版本',
  depends_on: [], output_files: paths, write_paths: paths })
const verify = (paths: string[]): PlanStep => ({ id: 'verify', title: 'P1 验收', role: 'verifier', acceptance: '核对各自内容',
  depends_on: ['p1'], input_files: paths.map(path => ({ path, from_step: 'p1' })), write_paths: [] })
const response = (delivery: unknown) => ({ thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(),
  output: { state: 'ready', summary: '受控验收', delivery } })
const runtime = [...Array.from({ length: 25 }, (_, index) => 'pg/' + index), 'connection.cfg']
const originals = ['evidence/1', 'evidence/2', 'evidence/3']

function fixture(onReview: (root: string, ctx: any) => Promise<unknown> | unknown) {
  const host = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    const ctx = JSON.parse(input), root = session!.directory
    if (role !== 'verifier') {
      const files = ctx.work_item.output_files.map((path: string) => {
        writeFileSync(join(root, path), ctx.work_item.id === 'edit' ? 'updated' : path)
        return { path, name: path }
      })
      return response({ files, checks: [] })
    }
    const checks = ctx.delivery_candidates.map((file: DeliveryArtifact) => ({
      artifact_id: file.id, sha256: file.sha256, status: 'passed', method: '按路径读取', evidence: readFileSync(join(root, file.path!), 'utf8'),
    }))
    const runtime_changes = await onReview(root, ctx)
    return response({ files: [], checks, runtime_changes })
  } })
  active.push(host)
  return host
}

it('A1 preserves four independent receipts while separating completed peer writes, runtime data and overwritten originals', async () => {
  const paths = ['a', 'b', 'c', 'd']
  const host = fixture(async root => {
    const peers = host.prepare([make('p3', ['p3.txt']), make('p4', ['p4.txt'])], undefined, ['native'], 2)
    await vi.waitFor(() => expect(host.store.cluster.groups.get(peers.task.id)?.stage).toBe('verifying'), { timeout: 3000 })
    for (const path of [...runtime, ...originals]) writeFileSync(join(root, path), 'test runtime data')
    // A worker claiming the pre-existing files as runtime data cannot absolve their overwrite.
    return [{ paths: [...runtime, ...originals], ownership: '合成项目本次新建', activity: '本地数据库启停模拟', stopped: '已退出', evidence: '停止回执 0' }]
  })
  for (const dir of ['pg', 'evidence']) mkdirSync(join(host.directory, dir))
  for (const path of originals) writeFileSync(join(host.directory, path), 'user original')
  const id = host.prepare([make('p1', paths), verify(paths)]).task.id
  host.effects.start()
  await host.effects.idle()
  const end = host.engine.taskGroup(id, 'local-owner')
  expect(end.delivery!.checks, end.task.blocker).toHaveLength(4)
  const audit = end.events.filter(event => event.type === 'verification.changes')
    .flatMap(event => event.data.incidents as { path: string; kind: string; reason: string }[])
  expect(audit.filter(row => row.kind === 'parallel').map(row => row.path)).toEqual(['p3.txt', 'p4.txt'])
  expect(audit.filter(row => row.kind === 'runtime')).toHaveLength(26)
  expect(audit.filter(row => row.kind === 'unresolved').map(row => row.path)).toEqual(originals)
  expect(end.delivery!.stages?.[0]?.check_ids).toHaveLength(4)
  expect(end.delivery!.unresolved_incident_ids).toHaveLength(3)
  expect(end.delivery!.manifest).toBeUndefined()
  for (const path of originals) expect(readFileSync(join(host.directory, path), 'utf8')).toBe('test runtime data')
})

it.each(['unrelated', 'overlap'])('A2 starts a native writer while a reader is active and audits %s output after writer exit', async mode => {
  const paths = ['a', 'b'], target = mode === 'overlap' ? 'b' : 'peer.txt'
  let finished = false
  const host = fixture(async (_root, ctx) => {
    const peer = host.prepare([make('edit', [target])])
    await vi.waitFor(() => expect(host.store.cluster.groups.get(peer.task.id)?.stage).toBe('verifying'), { timeout: 2500 })
    finished = true
    expect(ctx.file_handoff.map((f: any) => [f.artifact_id, f.source_assignment_id, f.plan_hash, f.revision, f.sha256])).toEqual(
      ctx.delivery_candidates.map((f: DeliveryArtifact) => [f.id, f.assignment_id, f.plan_hash, f.revision, f.sha256]))
  })
  const id = host.prepare([make('p1', paths), verify(paths)]).task.id
  host.effects.start()
  await host.effects.idle()
  const end = host.engine.taskGroup(id, 'local-owner')
  expect(finished, end.task.blocker).toBe(true)
  expect(end.delivery!.incidents).toMatchObject([{ path: target, kind: 'parallel', peer: {
    ticket_id: expect.any(String), assignment_id: expect.any(String), artifact_id: expect.any(String), revision: 1, sha256: expect.any(String) } }])
  expect(end.delivery!.checks).toHaveLength(2)
  expect(end.delivery!.checks[0]!.review_reason).toBeUndefined()
  expect(!!end.delivery!.checks[1]!.review_reason).toBe(mode === 'overlap')
  if (mode === 'unrelated') expect(decideDelivery(host, id).task.stage).toBe('completed')
  else expect(() => decideDelivery(host, id)).toThrow()
})

it.each(['changed', 'restored', 'rewritten', 'timestamp'])('A3-A4 keeps the original check ID for A when B is %s', async mode => {
  const paths = ['a', 'b']
  const host = fixture(root => {
    const b = join(root, 'b')
    if (mode === 'changed') writeFileSync(b, 'different')
    if (mode === 'rewritten') { writeFileSync(b, 'different'); writeFileSync(b, 'b') }
    if (mode === 'restored') {
      renameSync(b, b + '.saved')
      writeFileSync(b, 'different')
      renameSync(b + '.saved', b)
    }
    if (mode === 'timestamp') utimesSync(b, new Date(), new Date(Date.now() + 10000))
  })
  const id = host.prepare([make('p1', paths), verify(paths)]).task.id
  host.effects.start()
  await host.effects.idle()
  const end = host.engine.taskGroup(id, 'local-owner')
  const delivery = new TaskDelivery(host.store, () => new Date().toISOString())
  const records = end.delivery!.checks
  expect(records, end.task.blocker).toHaveLength(2)
  const selected = delivery.selectedChecks(end.task, delivery.candidates(id))
  expect(selected.map(item => item.id)).toEqual(records.slice(0, mode === 'timestamp' ? 2 : 1).map(item => item.id))
  if (mode === 'timestamp') expect(decideDelivery(host, id).task.stage).toBe('completed')
  else expect(end.delivery!.stages![0]!.conclusion).not.toBe('passed')
})

it('A4 scopes partial observations to the affected path even without a final diff', async () => {
  const host = fixture(() => {})
  const paths = ['a', 'b']
  const id = host.prepare([make('p1', paths)]).task.id
  host.effects.start()
  await host.effects.idle()
  const delivery = new TaskDelivery(host.store, () => new Date().toISOString())
  const inputs = delivery.candidates(id), handoff = await delivery.handoff(id, verify(paths))
  const monitor = monitorInputs(host.directory, inputs, handoff)
  const review = monitor.finish({ scope_id: id, partial: true, files: [], verification: { hints: [], unreadable: ['b'] } })
  expect(review).toEqual([{ artifact_id: inputs[1]!.id, reason: expect.stringContaining('观察不完整') }])
})

it('A2 retries only a single unstable read and rejects replacement bytes, hard links and aborts', async () => {
  const host = fixture(() => {}), path = join(host.directory, 'source')
  writeFileSync(path, 'abc')
  const expected = fingerprint(path)
  const reading = readHandoff(path, expected)
  renameSync(path, path + '.old')
  writeFileSync(path, 'xyz')
  await expect(reading).rejects.toMatchObject({ code: 'hash_mismatch' })
  const controller = new AbortController()
  controller.abort()
  await expect(readHandoff(path, expected, controller.signal)).rejects.toMatchObject({ code: 'cancelled' })
  const retry = new AbortController(), pending = readHandoff(path + '.missing', expected, retry.signal)
  await Promise.resolve()
  retry.abort()
  await expect(pending).rejects.toMatchObject({ code: 'cancelled' })
  const { linkSync } = await import('node:fs')
  linkSync(path, path + '.alias')
  await expect(readHandoff(path, expected)).rejects.toMatchObject({ code: 'denied' })
})

it('A9 rejects a worker-supplied observation window before registering any checks', async () => {
  const host = deliveryHost({ async run(role, _input, _schema, _signal, _config, session) {
    if (role !== 'verifier') {
      writeFileSync(join(session!.directory, 'a'), 'A')
      return response({ files: [{ name: 'a', path: 'a' }], checks: [] })
    }
    const result = response({ files: [], checks: [] })
    return { ...result, output: { ...result.output, verification: { inputs: [], incidents: [], review: [] } } }
  } })
  active.push(host)
  const id = host.prepare([make('p1', ['a']), verify(['a'])]).task.id
  host.effects.start()
  await host.effects.idle()
  const end = host.engine.taskGroup(id, 'local-owner')
  expect(end.delivery!.checks).toEqual([])
  expect(end.delivery!.receipts).toBeUndefined()
  expect(end.delivery!.manifest).toBeUndefined()
})
