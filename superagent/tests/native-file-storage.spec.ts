import { afterEach, expect, it, vi } from 'vitest'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { clusterHost } from './fixtures/cluster.ts'
import { decideDelivery, deliveryHost } from './fixtures/task-delivery.ts'
import { TaskDelivery } from '../src/cluster/delivery.ts'
import { StreamFileResponse } from '../src/app/file-response.ts'
import { fingerprint, locateFile, normalizeFilePath } from '../src/cluster/file-storage.ts'
import { guardInputs } from '../src/cluster/input-read-guard.ts'
import { stableRead } from '../src/cluster/stable-read.ts'
import { Store } from '../src/app/store.ts'

const clean: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close() })
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
function host() { const h = clusterHost(); clean.push(h.close); return h }
async function* chunks(size: number, signal?: AbortSignal) {
  const block = Buffer.alloc(64 * 1024, 0x5a)
  for (let offset = 0; offset < size; offset += block.length) { signal?.throwIfAborted(); yield block.subarray(0, Math.min(block.length, size - offset)) }
}
async function digest(response: Awaited<ReturnType<ReturnType<typeof host>['store']['cluster']['attachments']['content']>>) {
  const state = createHash('sha256'); let bytes = 0
  if (!(response instanceof StreamFileResponse)) return { bytes: response.data.length, sha256: hash(response.data) }
  try { for await (const chunk of response.stream) { state.update(chunk); bytes += chunk.length }; return { bytes, sha256: state.digest('hex') } }
  finally { await response.close() }
}
it('streams a 40 MiB unknown original into an external root without parsing, BLOBs or event payloads', async () => {
  const h = host(), files = h.store.cluster.attachments
  const ref = await files.receive('原始材料.unknown', chunks(40 * 1024 * 1024 + 7), 'local-owner', randomUUID())
  expect(ref).toMatchObject({ bytes: 40 * 1024 * 1024 + 7, file: { state: 'ready' } })
  const path = locateFile(files.inputRoot, ref.file!.relative_path).path
  expect(fingerprint(path)).toMatchObject({ bytes: ref.bytes, sha256: ref.sha256 })
  expect(h.store.db.prepare('SELECT length(data) AS bytes,text,pages FROM cluster_attachment WHERE id=?').get(ref.id)).toMatchObject({ bytes: 0, text: null, pages: null })
  expect(files.read(ref.id, 'local-owner').data).toBe('')
  expect(h.store.cluster.events.recent('any')).toEqual([])
  expect(await digest(await files.content(ref.id, 'local-owner'))).toEqual({ bytes: ref.bytes, sha256: ref.sha256 })
}, 20000)
it('receives and downloads binary HTTP data above 8 MiB and enforces same-origin before reading any bytes', async () => {
  const h = host(), data = Buffer.alloc(9 * 1024 * 1024 + 3, 0x73), key = randomUUID()
  const uploaded = await h.request('POST', 'attachments/content?name=' + encodeURIComponent('测试 raw.bin'), data, { 'content-type': 'application/octet-stream', 'idempotency-key': key })
  expect(uploaded.status).toBe(200); expect(uploaded.body.sha256).toBe(hash(data))
  const downloaded = await h.request('GET', `attachments/${uploaded.body.id}/content`)
  expect(downloaded.status).toBe(200); expect(downloaded.body.length).toBe(data.length); expect(hash(downloaded.body as unknown as Buffer)).toBe(hash(data))
  expect((await h.request('POST', 'attachments/content?name=blocked', data, { 'content-type': 'application/octet-stream', 'idempotency-key': randomUUID(), origin: 'https://foreign.example' })).status).toBe(403)
  expect((await h.request('POST', 'attachments/content?name=wrong', {}, { 'idempotency-key': randomUUID(), 'content-type': 'application/json' })).status).toBe(400)
}, 20000)
it('replays the same upload key only for the same name and bytes, with no leftover temporary files', async () => {
  const h = host(), files = h.store.cluster.attachments, key = randomUUID(), first = await files.receive('a.dat', chunks(9000), 'local-owner', key)
  expect(await files.receive('a.dat', chunks(9000), 'local-owner', key)).toEqual(first)
  await expect(files.receive('a.dat', chunks(9001), 'local-owner', key)).rejects.toMatchObject({ code: 'idempotency_conflict' })
  await expect(files.receive('b.dat', chunks(9000), 'local-owner', key)).rejects.toMatchObject({ code: 'idempotency_conflict' })
  expect(h.store.db.prepare('SELECT count(*) AS n FROM cluster_attachment').get()?.n).toBe(1)
  expect(readdirSync(join(files.inputRoot, '.receiving'))).toEqual([])
})
it('cleans interrupted and cancelled uploads; startup only removes this input root’s unfinished bytes', async () => {
  const h = host(), files = h.store.cluster.attachments, controller = new AbortController()
  async function* interrupted() { yield Buffer.from('partial'); throw new Error('network interrupted') }
  await expect(files.receive('broken.dat', interrupted(), 'local-owner', randomUUID())).rejects.toThrow('network interrupted')
  async function* cancelled() { yield Buffer.from('partial'); controller.abort(); yield Buffer.from('more') }
  await expect(files.receive('cancelled.dat', cancelled(), 'local-owner', randomUUID(), controller.signal)).rejects.toMatchObject({ code: 'cancelled' })
  expect(h.store.db.prepare('SELECT count(*) AS n FROM cluster_attachment').get()?.n).toBe(0)
  const temporary = join(files.inputRoot, '.receiving', randomUUID() + '.part'); writeFileSync(temporary, 'orphan')
  writeFileSync(join(files.inputRoot, '.receiving', 'keep.txt'), 'unrelated')
  files.recoverUploads()
  expect(readdirSync(join(files.inputRoot, '.receiving'))).toEqual(['keep.txt'])
  expect(h.store.tickets.list()).toEqual([])
})
it('bounds concurrent upload streams independently of their sizes', async () => {
  const h = host(), files = h.store.cluster.attachments
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve })
  async function* held() { await gate; yield Buffer.from('original') }
  const work = Array.from({ length: 4 }, (_, index) => files.receive(`${index}.dat`, held(), 'local-owner', randomUUID()))
  await expect(files.receive('busy.dat', chunks(1), 'local-owner', randomUUID())).rejects.toMatchObject({ code: 'upload_busy' })
  release(); expect(await Promise.all(work)).toHaveLength(4)
})
it('rejects project-contained input roots, unsafe names and cross-scope reads before disclosing filesystem details', async () => {
  const h = host(), files = h.store.cluster.attachments
  for (const name of ['../escape.dat', 'C:escape', 'a/b', 'CON.txt', 'trailing.']) await expect(files.receive(name, chunks(2), 'local-owner', randomUUID())).rejects.toThrow()
  const ref = await files.receive('safe.dat', chunks(20), 'local-owner', randomUUID())
  await expect(files.content(ref.id, 'someone-else')).rejects.toMatchObject({ code: 'attachment_missing' })
  files.bind([ref.id], 'one-chat', 'local-owner')
  expect(() => files.selected([ref.id], 'other-chat', 'local-owner')).toThrow('不属于当前')
  const project = h.store.cluster.projects.get('fixture-project')!; project.working_directory = files.inputRoot; h.store.cluster.projects.save(project)
  await expect(files.receive('inside.dat', chunks(1), 'local-owner', randomUUID())).rejects.toMatchObject({ code: 'input_root_in_project' })
})
it('normalizes POSIX relative locators and denies traversal, devices, protected paths and junction aliases', () => {
  expect(normalizeFilePath('./outputs\\./报告.pptx')).toBe('outputs/报告.pptx')
  for (const path of ['../x', 'a/../b', 'C:\\a', '//server/share', '\\\\?\\C:\\a', 'a:stream', '.env.local', '.agents/x']) expect(() => normalizeFilePath(path)).toThrow()
  const h = host(), root = join(h.store.path, '..', 'project'); mkdirSync(root)
  const outside = join(h.store.path, '..', 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'secret.txt'), 'secret')
  symlinkSync(outside, join(root, 'alias'), 'junction')
  expect(() => locateFile(root, 'alias/secret.txt')).toThrow('链接')
})
it('paginates owned file metadata and rejects other scopes before returning the index', async () => {
  const h = host(), files = h.store.cluster.attachments
  const group = h.engine.createTaskGroup({ goal: '索引', title: '索引' }, { actor: 'local-owner', idempotency_key: randomUUID() }).task
  for (let index = 0; index < 3; index++) { const ref = await files.receive(`${index}.dat`, chunks(5), 'local-owner', randomUUID()); files.bind([ref.id], group.id, 'local-owner') }
  const first = await h.request('GET', `attachments?scope_id=${group.id}&limit=2`)
  expect(first.body).toMatchObject({ total: 3, next_offset: 2 }); expect(first.body.items).toHaveLength(2)
  expect(first.body.items.every((file: any) => !('data' in file) && file.revision === 1)).toBe(true)
  expect((await h.request('GET', `attachments?scope_id=${group.id}&offset=2&limit=2`)).body).toMatchObject({ total: 3, next_offset: null, items: [{ name: '2.dat' }] })
  expect((await h.request('GET', 'attachments?scope_id=missing')).status).toBe(404)
})
it('cleans originals after scope deletion commits, preserving a shared history reference until its final owner is removed', async () => {
  const h = host(), files = h.store.cluster.attachments, ref = await files.receive('shared.dat', chunks(20), 'local-owner', randomUUID())
  files.bind([ref.id], 'first', 'local-owner')
  const duplicate = { ...ref, id: randomUUID() }, path = locateFile(files.inputRoot, ref.file!.relative_path).path
  h.store.db.prepare('INSERT INTO cluster_attachment (id,owner,group_id,value,data) VALUES (?,?,?,?,?)').run(duplicate.id, 'local-owner', 'second', JSON.stringify(duplicate), Buffer.alloc(0))
  h.store.atomic(() => h.store.afterCommit(files.purgeScope('first', 'local-owner')))
  expect(existsSync(path)).toBe(true); expect(files.list('second', 'local-owner')).toHaveLength(1)
  h.store.atomic(() => h.store.afterCommit(files.purgeScope('second', 'local-owner')))
  expect(existsSync(path)).toBe(false); expect(h.store.keys('cluster-file-input-gc:')).toEqual([])
})
it('does not remove original bytes or retain cleanup jobs when a scope purge transaction rolls back', async () => {
  const h = host(), files = h.store.cluster.attachments, ref = await files.receive('rollback.dat', chunks(20), 'local-owner', randomUUID())
  files.bind([ref.id], 'scope', 'local-owner')
  const path = locateFile(files.inputRoot, ref.file!.relative_path).path
  expect(() => h.store.atomic(() => { h.store.afterCommit(files.purgeScope('scope', 'local-owner')); throw new Error('rollback') })).toThrow('rollback')
  expect(existsSync(path)).toBe(true); expect(files.list('scope', 'local-owner')).toHaveLength(1); expect(h.store.keys('cluster-file-input-gc:')).toEqual([])
})
it('recovers committed original cleanup after a restart without repeating a task or model request', async () => {
  const h = host(), files = h.store.cluster.attachments, ref = await files.receive('restart.dat', chunks(20), 'local-owner', randomUUID())
  files.bind([ref.id], 'scope', 'local-owner')
  const path = locateFile(files.inputRoot, ref.file!.relative_path).path
  // Simulate process exit after transaction commit and before its cleanup callback ran.
  h.store.atomic(() => { files.purgeScope('scope', 'local-owner') })
  expect(existsSync(path)).toBe(true)
  vi.stubEnv('CLUSTER_FILE_INPUT_DIR', files.inputRoot)
  try {
    const reopened = new Store(h.store.path)
    try { expect(existsSync(path)).toBe(false); expect(reopened.keys('cluster-file-input-gc:')).toEqual([]); expect(reopened.tickets.list()).toEqual([]) }
    finally { reopened.close() }
  } finally { vi.unstubAllEnvs() }
})
it.runIf(process.platform === 'win32')('retains a locked original in the durable cleanup queue until its active download closes', async () => {
  const h = host(), files = h.store.cluster.attachments, ref = await files.receive('locked-purge.dat', chunks(100), 'local-owner', randomUUID())
  files.bind([ref.id], 'scope', 'local-owner')
  const path = locateFile(files.inputRoot, ref.file!.relative_path).path, response = await files.content(ref.id, 'local-owner') as StreamFileResponse
  h.store.atomic(() => h.store.afterCommit(files.purgeScope('scope', 'local-owner')))
  expect(existsSync(path)).toBe(true); expect(h.store.keys('cluster-file-input-gc:')).toHaveLength(1)
  await response.close(); expect(existsSync(path)).toBe(false); expect(h.store.keys('cluster-file-input-gc:')).toEqual([])
})
it('keeps the registration digest immutable when original content changes or disappears', async () => {
  const h = host(), files = h.store.cluster.attachments, ref = await files.receive('a.dat', chunks(100), 'local-owner', randomUUID())
  files.bind([ref.id], 'chat', 'local-owner')
  const path = locateFile(files.inputRoot, ref.file!.relative_path).path
  writeFileSync(path, 'changed')
  await expect(files.content(ref.id, 'local-owner')).rejects.toMatchObject({ code: 'hash_mismatch' })
  expect(files.list('chat', 'local-owner')[0]).toMatchObject({ sha256: ref.sha256, file: { state: 'dirty' } })
  unlinkSync(path)
  await expect(files.content(ref.id, 'local-owner')).rejects.toMatchObject({ code: 'not_found' })
  expect(files.list('chat', 'local-owner')[0]).toMatchObject({ sha256: ref.sha256, file: { state: 'missing' } })
})
it.runIf(process.platform === 'win32')('releases every original on partial guard failure and cancelled streaming', async () => {
  const h = host(), path = join(h.store.path, '..', 'protected-图像.bin')
  writeFileSync(path, Buffer.alloc(512 * 1024, 0x51))
  const a = { path, ...fingerprint(path), inline: true }
  await expect(guardInputs([a, { ...a, sha256: 'f'.repeat(64) }], new AbortController().signal)).rejects.toMatchObject({ code: 'hash_mismatch' })
  const writer = openSync(path, 'r+'); closeSync(writer)
  const control = new AbortController(), read = await stableRead(path, a, control.signal)
  const next = read.stream[Symbol.asyncIterator]().next().catch(() => undefined)
  control.abort(); await Promise.all([next, read.close(), read.close()])
  unlinkSync(path)
})
it.runIf(process.platform === 'win32')('uses Windows sharing protection to deny overwrite, in-place modification, deletion and replacement while streaming', async () => {
  const h = host(), path = join(h.store.path, '..', 'locked.dat'); writeFileSync(path, Buffer.alloc(12 * 1024 * 1024, 0x41))
  const expected = fingerprint(path), source = await stableRead(path, expected); clean.push(source.close)
  for (const operation of [() => writeFileSync(path, 'replacement'), () => openSync(path, 'r+'), () => unlinkSync(path), () => renameSync(path, path + '.moved')]) expect(operation).toThrow()
  const reader = openSync(path, 'r'); closeSync(reader)
  const state = createHash('sha256'); let bytes = 0
  for await (const part of source.stream) { state.update(part); bytes += part.length }
  await source.close(); expect({ bytes, sha256: state.digest('hex') }).toEqual(expected)
  await vi.waitFor(() => { const writer = openSync(path, 'r+'); closeSync(writer) })
}, 15000)
it.runIf(process.platform === 'win32')('reports an already open writer as file_locked without marking the original dirty', async () => {
  const h = host(), files = h.store.cluster.attachments, ref = await files.receive('a.dat', chunks(100), 'local-owner', randomUUID())
  files.bind([ref.id], 'chat', 'local-owner')
  const path = locateFile(files.inputRoot, ref.file!.relative_path).path, writer = openSync(path, 'r+')
  try { await expect(files.content(ref.id, 'local-owner')).rejects.toMatchObject({ code: 'file_locked' }) }
  finally { closeSync(writer) }
  expect(files.list('chat', 'local-owner')[0]).toMatchObject({ file: { state: 'ready', error_code: 'file_locked' } })
  expect(await digest(await files.content(ref.id, 'local-owner'))).toEqual({ bytes: ref.bytes, sha256: ref.sha256 })
}, 15000)
it.runIf(process.platform === 'win32')('retains a small file’s lock through delayed consumption and releases it only when the response closes', async () => {
  const h = host(), path = join(h.store.path, '..', 'small.dat'); writeFileSync(path, 'small original')
  const source = await stableRead(path, fingerprint(path)); clean.push(source.close)
  await new Promise(resolve => setTimeout(resolve, 30))
  expect(() => writeFileSync(path, 'early edit')).toThrow()
  const parts: Buffer[] = []
  for await (const part of source.stream) parts.push(Buffer.from(part))
  expect(Buffer.concat(parts).toString()).toBe('small original')
  expect(() => unlinkSync(path)).toThrow()
  await source.close(); writeFileSync(path, 'released')
})
it.runIf(process.platform === 'win32')('cancels a protected download and releases its own read lock without invalidating the original', async () => {
  const h = host(), files = h.store.cluster.attachments, controller = new AbortController()
  const ref = await files.receive('cancel.dat', chunks(2 * 1024 * 1024), 'local-owner', randomUUID()); files.bind([ref.id], 'chat', 'local-owner')
  const response = await files.content(ref.id, 'local-owner', false, controller.signal) as StreamFileResponse
  controller.abort(); await response.close()
  const writer = openSync(locateFile(files.inputRoot, ref.file!.relative_path).path, 'r+'); closeSync(writer)
  expect(files.list('chat', 'local-owner')[0]!.file?.state).toBe('ready')
})
it('registers large results as paths; changed accepted downloads fail and explicit current-work downloads preserve task history', async () => {
  const h = deliveryHost({ run: async (role, text, _schema, _signal, _configuration, session) => {
    const context = JSON.parse(text)
    if (role === 'verifier') return { thread_id: 'verify', turn_id: 'one', output: { state: 'ready', summary: '核对确定版本', delivery: { files: [], checks: context.delivery_candidates.map((artifact: any) => ({ artifact_id: artifact.id, sha256: artifact.sha256, status: 'passed', method: '读取并核对 SHA256', evidence: '合成大文件摘要一致' })) } } }
    const fd = openSync(join(session!.directory, 'large.bin'), 'w'), block = Buffer.alloc(64 * 1024, 0x37)
    try { for (let index = 0; index < 180; index++) writeSync(fd, block) } finally { closeSync(fd) }
    return { thread_id: 'build', turn_id: 'one', output: { state: 'ready', summary: '已制作大文件', delivery: { files: [{ path: 'large.bin', name: '大成果.bin' }], checks: [] } } }
  } }); clean.push(h.close)
  const detail = h.prepare(); h.effects.start(); await h.effects.idle()
  const done = decideDelivery(h, detail.task.id), artifact = done.delivery!.artifacts[0]!, delivery = new TaskDelivery(h.store, () => new Date().toISOString())
  expect(done.task.stage).toBe('completed'); expect(artifact.bytes).toBeGreaterThan(8 * 1024 * 1024)
  expect(delivery.file(done.task.id, artifact.id, 'local-owner').data).toBe('')
  expect(await digest(await delivery.content(done.task.id, artifact.id, 'local-owner', false, false, artifact.revision))).toEqual({ bytes: artifact.bytes, sha256: artifact.sha256 })
  const state = delivery.state(done.task.id), manifest = state.manifest
  delete state.manifest; h.store.cluster.deliveries.save(done.task.id, state)
  await expect(delivery.content(done.task.id, artifact.id, 'local-owner', false, false, artifact.revision, undefined, true)).rejects.toMatchObject({ code: 'verification_required' })
  state.manifest = manifest; h.store.cluster.deliveries.save(done.task.id, state)
  writeFileSync(join(h.directory, 'large.bin'), 'new current work')
  await expect(delivery.content(done.task.id, artifact.id, 'local-owner')).rejects.toMatchObject({ code: 'hash_mismatch' })
  expect(delivery.state(done.task.id).artifacts[0]).toMatchObject({ sha256: artifact.sha256, file: { state: 'dirty' } })
  const current = await delivery.content(done.task.id, artifact.id, 'local-owner', false, true)
  expect(current.headers['x-agents-file-version']).toBe('working-unverified')
  expect(await digest(current)).toEqual({ bytes: 16, sha256: hash('new current work') })
  await expect(delivery.content(done.task.id, artifact.id, 'local-owner', false, false, artifact.revision + 1)).rejects.toMatchObject({ code: 'revision_conflict' })
  expect(h.store.cluster.groups.get(done.task.id)!.stage).toBe('completed'); expect(delivery.state(done.task.id).checks).toHaveLength(1)
}, 20000)
