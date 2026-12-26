/** Real scoped attachment records and files, with an offline native adapter. */
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { TaskAttachments } from '../src/cluster/attachments.ts'
import { attachmentReasoner } from '../src/cluster/attachment-context.ts'
import type { ModelAttachment } from '../src/cluster/attachment-model.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import * as guard from '../src/cluster/input-read-guard.ts'
import { ClusterError } from '../src/cluster/model.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const clean: (() => void)[] = []
afterEach(() => { vi.restoreAllMocks(); for (const close of clean.splice(0)) close() })
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'worker-original-')), store = new Store(join(directory, 'db.sqlite'))
  clean.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const archive = store.cluster.attachments = new TaskAttachments(store.db, join(directory, 'archive'))
  const add = async (name: string, group = 'task') => {
    const ref = await archive.receive(name, (async function* () { yield Buffer.from('private bytes ' + name) })(), 'owner', crypto.randomUUID())
    archive.bind([ref.id], group, 'owner')
    return { file: archive.selected([ref.id], group, 'owner')[0]!, path: archive.nativePath(ref.id, group, 'owner') }
  }
  const run = vi.fn<Reasoner['run']>(async () => ({ thread_id: 'original', turn_id: 'turn', output: { response: { reply: 'checked' } } }))
  const cfg: ReasoningConfiguration = { ticket_id: 'worker', runtime: { version: 0, path: '', model: 'chosen', api_key_env: '' },
    agent: { id: 'worker', version: 0, role: 'verifier', name: 'worker', runtime: 'antigravity_cli', model: 'chosen',
      description: '', enabled: true, agent_md: '', skills: [], prompts: [] } }
  const session: NativeSession = { directory, read_only: true, network_access: true, event() {}, request: async () => ({}) }
  const invoke = (files: ModelAttachment[], resume?: string[], observe?: Parameters<Reasoner['run']>[6], signal = new AbortController().signal) =>
    attachmentReasoner(store, 'task', 'owner', 'attempt', { run }).run('verifier', '{}', {}, signal,
      { ...cfg, attachments: files }, resume ? { ...session, resumed_thread: 'original', read_paths: resume } : session, observe)
  const last = () => run.mock.calls.at(-1)!
  const context = () => JSON.parse(last()[1]).native_file_context
  return { add, run, invoke, context, last, archive }
}

it.each(['removed', 'marked', 'locking'] as const)('reports only a missing worker original (%s) and keeps the valid file', async when => {
  const h = fixture(), good = await h.add('good.txt'), gone = await h.add('gone.png')
  if (when === 'locking') vi.spyOn(guard, 'guardInputs').mockImplementationOnce(async () => {
    unlinkSync(gone.path)
    throw new ClusterError(404, 'not_found', 'original removed')
  })
  else {
    unlinkSync(gone.path)
    if (when === 'marked') await expect(h.archive.content(gone.file.id, 'owner')).rejects.toMatchObject({ code: 'not_found' })
  }
  await h.invoke([gone.file, good.file])
  expect(h.run).toHaveBeenCalledOnce()
  expect(h.context().files).toEqual([expect.objectContaining({ id: good.file.id, path: good.path })])
  expect(h.context().failures).toEqual([{ id: gone.file.id, error: expect.stringContaining('缺失') }])
  expect(h.last()[5]?.read_paths).toEqual([good.path])
  expect(h.last()[4]?.attachments).toEqual([])
})

it('keeps a resumed worker on its original grant through list, read and inline input handling', async () => {
  const h = fixture(), good = await h.add('good.txt'), extra = await h.add('extra.png')
  for (const response of [{ action: 'list_attachments', offset: 0 },
    { action: 'read_attachments', attachment_ids: [extra.file.id, good.file.id] }]) {
    h.run.mockResolvedValueOnce({ thread_id: 'original', turn_id: 'turn', output: { response } })
  }
  await h.invoke([extra.file], [good.path])
  expect(h.run).toHaveBeenCalledTimes(3)
  for (const call of h.run.mock.calls) {
    expect(call[5]).toMatchObject({ resumed_thread: 'original', read_paths: [good.path] })
    expect(call[4]?.attachments).toEqual([])
    expect(call[1]).not.toContain('relative_path')
    expect(call[1]).not.toContain(extra.file.file!.relative_path)
    expect(call[1]).not.toContain(JSON.stringify(extra.path))
  }
  expect(h.context().files).toEqual([expect.objectContaining({ id: good.file.id, path: good.path })])
  expect(h.context().failures[0]).toMatchObject({ id: extra.file.id, error: expect.stringContaining('不在本次续接的读取范围') })
  expect(h.context().results.at(-1).ids).toEqual([good.file.id])
})

it('does not grant a new file through live guidance when the resumed turn started with an empty archive', async () => {
  const h = fixture(), steer = vi.fn(async (_text: string) => ({ state: 'delivered' as const, code: 'ok', message: '' }))
  let incoming!: ModelAttachment, receipt!: Promise<unknown>
  h.run.mockImplementationOnce(async (_r, _i, _s, _a, _cfg, _native, observe) => {
    incoming = (await h.add('later.png')).file
    observe?.({ thread_id: 'original', turn_id: 'turn', steer })
    await receipt
    return { thread_id: 'original', turn_id: 'turn', output: { reply: 'ok' } }
  })
  await h.invoke([], [], live => { if (live) receipt = live.steer('supplement', [incoming]) })
  expect(steer.mock.calls[0]![0]).toContain('不在本次续接的读取范围')
  expect(steer.mock.calls[0]![0]).not.toContain(incoming.file!.relative_path)
  expect(h.run).toHaveBeenCalledOnce()
})

it.each(['file_locked', 'hash_mismatch', 'denied', 'changed_during_read', 'not_found'])('fails closed on %s without a verified missing ID', async code => {
  const h = fixture(), item = await h.add('source.txt')
  vi.spyOn(guard, 'guardInputs').mockRejectedValueOnce(new ClusterError(409, code, 'blocked'))
  await expect(h.invoke([item.file])).rejects.toMatchObject({ code })
  expect(h.run).not.toHaveBeenCalled()
})

it('does not downgrade scope violations or cancellation to a missing-file notice', async () => {
  const h = fixture(), foreign = await h.add('other.txt', 'other')
  await expect(h.invoke([foreign.file], [])).rejects.toMatchObject({ code: 'attachment_scope' })
  const item = await h.add('gone.txt')
  unlinkSync(item.path)
  await expect(h.invoke([item.file], undefined, undefined, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  expect(h.run).not.toHaveBeenCalled()
})
