import { afterEach, expect, it, vi } from 'vitest'
import { attachmentBudget, attachmentCost, planAttachmentBatches, attachmentRunKey, type AttachmentRun } from '../src/cluster/attachment-batches.ts'
import { controlAttachmentRun, recoverAttachmentRuns } from '../src/cluster/attachment-batches.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { attachmentReasoner } from '../src/cluster/attachment-context.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import type { ModelAttachment } from '../src/cluster/attachment-model.ts'
import type { LiveTurn, Reasoner, SteeringAck } from '../src/executor/adapters/codex-reasoner.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { createCanvas } from '@napi-rs/canvas'
import { docx, xlsx } from './fixtures/office.ts'
import { scanPdf } from './fixtures/scan-pdf.ts'
import { unreadAttachmentParts, attachmentView } from '../src/cluster/attachment-batches.ts'
let host: ReturnType<typeof clusterHost>
afterEach(() => { host?.close(); host = undefined! })
const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
const config: ReasoningConfiguration = { runtime: { path: '', model: '', version: 0, api_key_env: '' }, agent: { id: 'orchestrator', name: '总控', role: 'orchestrator', runtime: 'codex_app_server', version: 0, model: '', enabled: true, description: '', agent_md: '', skills: [], prompts: [] } }
it('saves eleven mixed originals in one HTTP message while rejecting an invalid file separately', async () => {
  const run = vi.fn<Reasoner['run']>(async (_r, _i, _s, _a, c) => ({ thread_id: 'mixed', turn_id: 'turn', output: {
    response: { title: 'Mixed', reply: '全部混合资料已处理' }, attachment_notes: c!.attachments!.map(file => ({ attachment_id: file.id, summary: file.name })) } }))
  host = clusterHost({ run })
  const files: [string, Buffer][] = [['image.png', createCanvas(8, 8).toBuffer('image/png')], ['scan.pdf', scanPdf(['SOURCE 407'])],
    ['word.docx', await docx()], ['sheet.xlsx', await xlsx()], ...['txt', 'csv', 'py', 'md', 'json', 'ts', 'sql'].map(ext => [`source.${ext}`, Buffer.from('Strength=0; Untested=null')] as [string, Buffer])]
  const ids: string[] = []
  for (const [name, data] of files) {
    const saved = await host.request('POST', 'attachments', { name, data: data.toString('base64') }, { 'idempotency-key': crypto.randomUUID() })
    expect(saved.status).toBe(200); ids.push(saved.body.id)
  }
  const invalid = await host.request('POST', 'attachments', { name: 'broken.png', data: Buffer.from('bad').toString('base64') }, { 'idempotency-key': crypto.randomUUID() })
  expect(invalid.status).toBe(400)
  const sent = await host.request('POST', 'conversations', { text: '处理全部混合资料', attachment_ids: ids }, { 'idempotency-key': crypto.randomUUID() })
  expect(sent.status).toBe(200)
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(sent.body.conversation.id, 'local-owner').messages[0]!.state).toBe('replied'))
  expect(run.mock.calls[0]![4]!.attachments).toHaveLength(11)
  expect(host.store.cluster.attachments.list(sent.body.conversation.id, 'local-owner')).toHaveLength(11)
})
it('saves and associates twenty CSVs in one message and reads them in one batch, including all observations', async () => {
  const run = vi.fn<Reasoner['run']>(async (_r, _i, _s, _a, c) => ({ thread_id: crypto.randomUUID(), turn_id: 'turn', output: {
    response: { title: 'Twenty', reply: '全部读取' }, attachment_notes: c!.attachments!.map(file => ({ attachment_id: file.id, summary: file.text! })) } }))
  host = clusterHost({ run })
  const ids = []
  for (let i = 0; i < 20; i++) ids.push((await host.store.cluster.attachments.save({ name: `${i}.csv`, data: Buffer.from(`value\n${i}`).toString('base64') }, 'local-owner')).id)
  const page = host.orchestrator.conversations.start({ text: '汇总全部CSV', attachment_ids: ids }, identity())
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(page.conversation.id, 'local-owner').messages[0]?.state).toBe('replied'))
  expect(run).toHaveBeenCalledTimes(1); expect(run.mock.calls[0]![4]!.attachments).toHaveLength(20)
  expect(host.store.cluster.attachments.list(page.conversation.id, 'local-owner').every(file => !!file.observation)).toBe(true)
  expect(host.orchestrator.conversations.page(page.conversation.id, 'local-owner').messages[0]!.attachment_ids).toEqual(ids)
})
it('reports no remaining batch after loading ten requested originals while the current batch is still running', async () => {
  host = clusterHost(); host.orchestrator.close()
  const scope = host.orchestrator.conversations.create({}, identity()).conversation.id, ids: string[] = []
  for (let i = 0; i < 10; i++) ids.push((await host.store.cluster.attachments.save({ name: `${i}.csv`, data: Buffer.from(`value\n${i}`).toString('base64') }, 'local-owner')).id)
  host.store.cluster.attachments.bind(ids, scope, 'local-owner')
  let duringRead: AttachmentRun | undefined
  const raw = vi.fn<Reasoner['run']>(async (_r, _i, _s, _a, c) => {
    if (c?.attachments?.length) duringRead = host.store.get<AttachmentRun>(attachmentRunKey(scope, 'read-ten'))
    return { thread_id: 'read-ten', turn_id: 'turn', output: { response: c?.attachments?.length
      ? { title: 'Done', reply: '完整读取十份原件' } : { action: 'read_attachments', attachment_ids: ids }, attachment_notes: [] } }
  })
  await attachmentReasoner(host.store, scope, 'local-owner', 'read-ten', { run: raw }).run('orchestrator', '{}', {}, AbortSignal.timeout(5000), config)
  const input = JSON.parse(raw.mock.calls[1]![1]), receipt = input.attachment_results.at(-1).result
  expect(receipt).toMatchObject({ remaining_batches: 0, state: 'active', failures: [] })
  expect(receipt.loaded.map((file: { id: string }) => file.id)).toEqual(ids)
  expect(input.attachment_capability).toMatchObject({ pending_count: 0, completed_count: 0, state: 'active' })
  expect(duringRead).toMatchObject({ state: 'active', batches: [{ state: 'running', attempts: 1 }] })
  expect(raw).toHaveBeenCalledTimes(2)
  expect(host.store.get<AttachmentRun>(attachmentRunKey(scope, 'read-ten'))).toMatchObject({ state: 'completed', batches: [{ state: 'completed', attempts: 1 }] })
})
it('budgets encoded image payloads with headroom, preserves exact text ranges and has no count budget', () => {
  const file: ModelAttachment = { id: crypto.randomUUID(), name: 'data.txt', bytes: 3000, sha256: 'hash', kind: 'text', media_type: 'text/plain', created_at: '', data: '', text: '0,测量\n'.repeat(600) }
  const budget = attachmentBudget({ chars: 700, bytes: 6000 })
  const planned = planAttachmentBatches([file], budget)
  expect(planned.failures).toEqual([]); expect(planned.batches.length).toBeGreaterThan(1)
  expect(planned.batches.flat().map(file => file.text).join('')).toBe(file.text)
  expect(planned.batches.every(batch => attachmentCost(batch).bytes <= budget.bytes * .95 && attachmentCost(batch).chars <= 700)).toBe(true)
  const image = { ...file, kind: 'image' as const, text: undefined, data: Buffer.alloc(6000).toString('base64') }
  expect(attachmentCost([image]).bytes).toBeGreaterThan(8000)
  expect(planAttachmentBatches([image], budget).failures).toHaveLength(1)
  expect(planAttachmentBatches(Array.from({ length: 20 }, () => ({ ...file, text: '0' }))).batches[0]).toHaveLength(20)
})
it('continues more than eight batches with exact coverage and rotates old native attachment history', async () => {
  host = clusterHost(); host.orchestrator.close()
  const scope = host.orchestrator.conversations.create({}, identity()).conversation.id
  const ref = await host.store.cluster.attachments.save({ name: 'large.txt', data: Buffer.from('0123456789'.repeat(1800)).toString('base64') }, 'local-owner')
  host.store.cluster.attachments.bind([ref.id], scope, 'local-owner')
  const raw = vi.fn<Reasoner['run']>(async (_r, input, _s, _a, c) => ({ thread_id: c?.text_session?.id ?? crypto.randomUUID(), turn_id: 'turn', output: {
    response: JSON.parse(input).attachment_capability.pending.length ? { action: 'continue_attachments' } : { title: 'Done', reply: '完整读取' },
    attachment_notes: (c!.attachments ?? []).map(file => ({ attachment_id: file.id, summary: `读取范围 ${JSON.stringify(file.selection)}` })) } }))
  const adapter = attachmentReasoner(host.store, scope, 'local-owner', 'input', persistentReasoner(host.store, scope, { run: raw }))
  await adapter.run('orchestrator', JSON.stringify({ goal: '读取全部内容', constraint: '保留零值' }), {}, AbortSignal.timeout(5000), { ...config, attachment_limits: { chars: 1000 }, attachments: [host.store.cluster.attachments.read(ref.id, 'local-owner')] })
  const calls = raw.mock.calls.filter(call => !!call[4]?.attachments?.length)
  expect(calls.length).toBeGreaterThan(8)
  expect(calls.flatMap(call => call[4]!.attachments!.map(file => file.text)).join('')).toBe('0123456789'.repeat(1800))
  expect(calls.slice(1).every(call => call[4]?.text_session?.id === undefined)).toBe(true)
  expect(calls.every(call => call[1].includes('保留零值'))).toBe(true)
  const inputs = calls.map(call => JSON.parse(call[1]))
  expect(inputs.map(input => input.attachment_results.at(-1).result.remaining_batches)).toEqual(calls.map((_, index) => calls.length - index - 1))
  expect(inputs.every(input => input.attachment_results.at(-1).result.remaining_batches === input.attachment_capability.pending_count)).toBe(true)
  const progress = host.store.get<AttachmentRun>(attachmentRunKey(scope, 'input'))!
  expect(progress.state).toBe('completed'); expect(progress.batches.every(batch => batch.state === 'completed' && batch.attempts === 1)).toBe(true)
})
it.each(['pause', 'unknown'] as const)('stops on %s and manually continues only the confirmed, remaining batches', async kind => {
  host = clusterHost(); host.orchestrator.close()
  const owner = 'local-owner', turn = 'stopped', archive = host.store.cluster.attachments
  const scope = host.orchestrator.conversations.create({}, identity()).conversation.id
  const ref = await archive.save({ name: 'original.txt', data: Buffer.from('x'.repeat(2400)).toString('base64') }, owner)
  archive.bind([ref.id], scope, owner)
  const saved = () => host.store.get<AttachmentRun>(attachmentRunKey(scope, turn))!
  const raw = vi.fn<Reasoner['run']>(async (_r, input, _s, _a, c) => {
    if (raw.mock.calls.length > 8) throw new Error('test loop cutoff')
    if (raw.mock.calls.length === 2) {
      if (kind === 'pause') controlAttachmentRun(host.store, scope, turn, owner, 'pause')
      else host.store.set(attachmentRunKey(scope, turn), { ...saved(), guidance: [{ id: 1, text: '未确认内容', state: 'unknown', at: '' }],
        withheld_attachment_ids: ['unknown-attachment'] })
    }
    expect(input).not.toContain('未确认内容')
    return { thread_id: 'thread', turn_id: crypto.randomUUID(), output: { response: JSON.parse(input).attachment_capability.pending_count
      ? { action: 'continue_attachments' } : { summary: '完成已确认批次' }, attachment_notes: [] } }
  })
  const call = (manual: boolean) => attachmentReasoner(host.store, scope, owner, turn, { run: raw }).run('orchestrator', '{}', {}, AbortSignal.timeout(5000),
    { ...config, attachment_limits: { chars: 1000 }, attachments: manual ? [] : archive.selected([ref.id], scope, owner),
      ...(manual && { prompt_purpose: 'attachment_read' as const }) })
  await expect(call(false)).rejects.toThrow(/暂停/)
  expect(raw).toHaveBeenCalledTimes(2)
  expect(saved().batches.map(batch => batch.state)).toEqual(['completed', 'pending', 'pending'])
  controlAttachmentRun(host.store, scope, turn, owner, 'resume')
  await call(true)
  expect(saved().batches.map(batch => batch.attempts)).toEqual([1, 1, 1])
  expect(raw.mock.calls.flatMap(call => call[4]!.attachments!.map(file => file.text)).join('')).toEqual('x'.repeat(2400))
  if (kind === 'unknown') expect(saved()).toMatchObject({ state: 'paused', withheld_attachment_ids: ['unknown-attachment'] })
})

it.each(['empty pages', 'unavailable files'])('stops repeated requests for %s even when the query changes', async kind => {
  host = clusterHost(); host.orchestrator.close()
  const owner = 'local-owner', turn = 'no-progress', archive = host.store.cluster.attachments
  const scope = host.orchestrator.conversations.create({}, identity()).conversation.id
  const ref = await archive.save({ name: 'kept.txt', data: Buffer.from('x'.repeat(2500)).toString('base64') }, owner)
  archive.bind([ref.id], scope, owner)
  let calls = 0
  const raw = vi.fn<Reasoner['run']>(async () => {
    if (++calls > 8) throw new Error('test loop cutoff')
    const response = kind === 'empty pages' ? { action: 'list_attachments', offset: 20 * calls }
      : { action: 'read_attachments', attachment_ids: [crypto.randomUUID()] }
    return { thread_id: 'thread', turn_id: crypto.randomUUID(), output: { response, attachment_notes: [] } }
  })
  await expect(attachmentReasoner(host.store, scope, owner, turn, { run: raw }).run('orchestrator', '{}', {}, AbortSignal.timeout(5000),
    { ...config, attachment_limits: { chars: 1000 }, attachments: archive.selected([ref.id], scope, owner) })).rejects.toThrow(/没有进展/)
  expect(raw).toHaveBeenCalledTimes(5)
  const saved = host.store.get<AttachmentRun>(attachmentRunKey(scope, turn))!
  expect(saved.state).toBe('paused')
  expect(saved.batches.map(batch => batch.attempts)).toEqual([0, 0, 0])
})

it('keeps unread batches pending when only one selected source is needed', async () => {
  host = clusterHost(); host.orchestrator.close()
  const scope = host.orchestrator.conversations.create({}, identity()).conversation.id
  const files: ModelAttachment[] = []
  for (let i = 0; i < 3; i++) {
    const ref = await host.store.cluster.attachments.save({ name: `file-${i}.txt`, data: Buffer.from(String(i).repeat(900)).toString('base64') }, 'local-owner')
    host.store.cluster.attachments.bind([ref.id], scope, 'local-owner'); files.push(host.store.cluster.attachments.read(ref.id, 'local-owner'))
  }
  const raw = vi.fn<Reasoner['run']>(async (_r, _i, _s, _a, c) => ({ thread_id: 'thread', turn_id: 'turn', output: { response: !c?.attachments?.length
    ? { action: 'read_attachments', attachment_ids: [files[2]!.id] } : { title: 'Third', reply: '只读第三份' }, attachment_notes: [] } }))
  await attachmentReasoner(host.store, scope, 'local-owner', 'select', { run: raw }).run('orchestrator', '{}', {}, AbortSignal.timeout(5000), { ...config, attachment_limits: { chars: 1000 }, attachments: files })
  expect(raw.mock.calls.map(call => call[4]?.attachments?.map(file => file.id))).toEqual([[], [files[2]!.id]])
  const input = JSON.parse(raw.mock.calls[1]![1])
  expect(input.attachment_results.at(-1).result).toMatchObject({ remaining_batches: 2, state: 'active', failures: [] })
  expect(input.attachment_capability.pending_count).toBe(2)
  expect(host.store.get<AttachmentRun>(attachmentRunKey(scope, 'select'))!.batches.filter(batch => batch.state === 'pending')).toHaveLength(2)
})

it('pauses a stranded prelude on restart and keeps completed parts without replaying it', () => {
  host = clusterHost(); host.orchestrator.close()
  const owner = 'local-owner', scope = host.orchestrator.conversations.create({}, identity()).conversation.id
  const run: AttachmentRun = { id: 'interrupted', input_id: 'interrupted', scope, owner, saved: 2,
    state: 'active', updated_at: '', failures: [], budget: attachmentBudget(), batches: [
      { id: 'previous', files: [], state: 'completed', attempts: 1 }, { id: 'next', files: [], state: 'pending', attempts: 0 }] }
  const key = attachmentRunKey(scope, run.id)
  host.store.set(key, run)
  recoverAttachmentRuns(host.store); recoverAttachmentRuns(host.store)
  expect(host.store.get(key)).toMatchObject({ state: 'paused', result: expect.stringContaining('继续'), batches: run.batches })
  expect(host.store.db.prepare("SELECT key FROM effect WHERE kind='attachment_read'").all()).toEqual([])
  expect(controlAttachmentRun(host.store, scope, run.id, owner, 'resume').state).toBe('active')
})

it('recovers uncertain reads separately and explicitly retries only that batch without resetting completed attempts', () => {
  host = clusterHost()
  const scope = host.orchestrator.conversations.create({}, identity()).conversation.id
  const run: AttachmentRun = { id: 'recover', input_id: 'recover', scope, owner: 'local-owner', saved: 2, budget: attachmentBudget(), state: 'active', failures: [], updated_at: '', batches: [
    { id: 'done', files: [], state: 'completed', attempts: 1 }, { id: 'uncertain', files: [], state: 'running', attempts: 1 }, { id: 'remaining', files: [], state: 'pending', attempts: 0 }] }
  host.store.set(attachmentRunKey(scope, 'recover'), run); recoverAttachmentRuns(host.store)
  expect(host.store.get<AttachmentRun>(attachmentRunKey(scope, 'recover'))!.batches.map(batch => batch.state)).toEqual(['completed', 'unknown', 'pending'])
  expect(() => controlAttachmentRun(host.store, scope, 'recover', 'other-owner', 'retry', 'uncertain')).toThrow('不存在')
  expect(() => controlAttachmentRun(host.store, scope, 'recover', 'local-owner', 'retry', 'done')).toThrow('只能重试')
  const retried = controlAttachmentRun(host.store, scope, 'recover', 'local-owner', 'retry', 'uncertain')
  expect(retried.batches.map(batch => [batch.state, batch.attempts])).toEqual([['completed', 1], ['pending', 1], ['pending', 0]])
  expect(retried.batches[1]!.attempt_history).toMatchObject([{ attempt: 1, state: 'unknown' }])
  const skipped = controlAttachmentRun(host.store, scope, 'recover', 'local-owner', 'skip', 'remaining')
  expect(skipped.batches[2]!.state).toBe('skipped')
})

it('keeps absolute ranges when splitting selected text and removes only selected pages from pending work', () => {
  const file: ModelAttachment = { id: 'source', name: 'source.txt', kind: 'text', media_type: 'text/plain', sha256: 'hash', bytes: 5000, created_at: '', data: '', text: '0123456789'.repeat(500) }
  const view = attachmentView(file, { text_start: 1200, text_end: 3200 })
  const planned = planAttachmentBatches([view], attachmentBudget({ chars: 400 }))
  expect(planned.batches.flat().map(part => part.text).join('')).toBe(file.text!.slice(1200, 3200))
  expect(planned.batches.flat()[0]!.selection?.text_start).toBe(1200)
  expect(planned.batches.flat().at(-1)!.selection?.text_end).toBe(3200)
  const rest = unreadAttachmentParts(file, [view])
  expect(rest.map(part => part.text).join('')).toBe(file.text!.slice(0, 1200) + file.text!.slice(3200))
  const pdf = { ...file, kind: 'pdf' as const, text: undefined, pages: Array.from({ length: 4 }, (_, i) => ({ page: i + 1, text: '', data: 'aW1hZ2U=', width: 1, height: 1 })) }
  expect(unreadAttachmentParts(pdf, [attachmentView(pdf, { pages: [3] })])[0]!.pages?.map(page => page.page)).toEqual([1, 2, 4])
})

it('assembles matching pages of different files into one comparison batch without rereading every original', async () => {
  host = clusterHost(); host.orchestrator.close()
  const scope = host.orchestrator.conversations.create({}, identity()).conversation.id, files: ModelAttachment[] = []
  for (let i = 0; i < 2; i++) {
    const ref = await host.store.cluster.attachments.save({ name: `compare-${i}.pdf`, data: scanPdf(['PAGE 1', 'PAGE 2', 'PAGE 3', 'PAGE 4']).toString('base64') }, 'local-owner')
    host.store.cluster.attachments.bind([ref.id], scope, 'local-owner'); files.push(host.store.cluster.attachments.selected([ref.id], scope, 'local-owner')[0]!)
  }
  const raw = vi.fn<Reasoner['run']>(async (_r, _i, _s, _a, c) => ({ thread_id: 'compare', turn_id: 'turn', output: { response: c!.attachments!.length
    ? { title: 'Compared', reply: '已比较两份原件第3页' } : { action: 'read_attachments', attachment_ids: files.map(file => file.id), selections: files.map(file => ({ attachment_id: file.id, pages: [3] })) }, attachment_notes: [] } }))
  await attachmentReasoner(host.store, scope, 'local-owner', 'compare', { run: raw }).run('orchestrator', JSON.stringify({ goal: '精确比较两份文件第3页' }), {}, AbortSignal.timeout(5000), { ...config, attachment_limits: { images: 2 }, attachments: files })
  expect(raw.mock.calls[1]![4]!.attachments!.map(file => [file.id, file.pages!.map(page => page.page)])).toEqual(files.map(file => [file.id, [3]]))
  const progress = host.store.get<AttachmentRun>(attachmentRunKey(scope, 'compare'))!
  expect(progress.batches.filter(batch => batch.state === 'pending').flatMap(batch => batch.files).every(file => !file.selection?.pages?.includes(3))).toBe(true)
})

it('queues twenty steer attachments arriving during an initially text-only call and processes them after the native boundary', async () => {
  host = clusterHost(); host.orchestrator.close()
  const scope = host.orchestrator.conversations.create({}, identity()).conversation.id
  let live!: import('../src/executor/adapters/codex-reasoner.ts').LiveTurn, release!: () => void
  const steer = vi.fn<import('../src/executor/adapters/codex-reasoner.ts').LiveTurn['steer']>(async () => ({ state: 'delivered' as const, code: 'accepted', message: 'accepted' }))
  const raw = vi.fn<Reasoner['run']>(async (_r, input, _s, _a, c, _n, observe) => {
    const value = JSON.parse(input)
    if (!value.attachment_capability) {
      observe?.({ thread_id: 'original', turn_id: 'turn', steer }); await new Promise<void>(resolve => { release = resolve })
      return { thread_id: 'original', turn_id: 'turn', output: { title: 'Stage', reply: '原工具已完成' } }
    }
    return { thread_id: 'batch', turn_id: 'turn', output: { response: value.attachment_capability.pending_count
      ? { action: 'continue_attachments' } : { title: 'Done', reply: '补充资料已处理' }, attachment_notes: [], attachment_handoff: '原工具已完成；保留新增资料要求，不重跑。' } }
  })
  const pending = attachmentReasoner(host.store, scope, 'local-owner', 'late', { supportsSteering: true, run: raw }).run('orchestrator', JSON.stringify({ goal: '原任务' }), {}, AbortSignal.timeout(10000),
    { ...config, attachments: [], attachment_limits: { chars: 1000 } }, undefined, turn => { if (turn) live = turn })
  await vi.waitFor(() => expect(release).toBeTypeOf('function'))
  const ids: string[] = []
  for (let i = 0; i < 20; i++) ids.push((await host.store.cluster.attachments.save({ name: `${i}.csv`, data: Buffer.from(String(i % 10).repeat(100)).toString('base64') }, 'local-owner')).id)
  host.store.cluster.attachments.bind(ids, scope, 'local-owner')
  await live.steer('新增资料请全部读取', host.store.cluster.attachments.selected(ids, scope, 'local-owner'))
  expect(steer.mock.calls[0]).toHaveLength(1); expect(steer.mock.calls[0]![0]).toContain('尚未读入')
  expect(raw).toHaveBeenCalledTimes(1); release(); await pending
  const loaded = raw.mock.calls.slice(1).flatMap(call => call[4]?.attachments ?? [])
  expect(loaded.map(file => file.id)).toEqual(ids)
  expect(raw.mock.calls.slice(1).every(call => call[1].includes('新增资料请全部读取'))).toBe(true)
  expect(host.store.get<AttachmentRun>(attachmentRunKey(scope, 'late'))!.batches.every(batch => batch.state === 'completed')).toBe(true)
})

async function steeringFiles() {
  host = clusterHost(); host.orchestrator.close()
  const scope = host.orchestrator.conversations.create({}, identity()).conversation.id
  const live = Promise.withResolvers<LiveTurn>(), original = Promise.withResolvers<void>()
  const steer = vi.fn<LiveTurn['steer']>()
  const run = vi.fn<Reasoner['run']>(async (_role, input, _schema, _signal, _config, _session, observe) => {
    if (!JSON.parse(input).attachment_capability) {
      observe?.({ thread_id: 'thread', turn_id: 'turn', steer })
      await original.promise
      return { thread_id: 'thread', turn_id: 'turn', output: { title: 'Original', reply: '原任务完成' } }
    }
    return { thread_id: 'thread', turn_id: 'batch', output: { response: { title: 'Done', reply: '已读取' }, attachment_notes: [] } }
  })
  const running = attachmentReasoner(host.store, scope, 'local-owner', 'original', { run }).run(
    'orchestrator', '{}', {}, AbortSignal.timeout(5000), { ...config, attachments: [] }, undefined, turn => { if (turn) live.resolve(turn) })
  const turn = await live.promise
  const archive = host.store.cluster.attachments
  const upload = async (name: string) => {
    const { id } = await archive.save({ name, data: Buffer.from(name).toString('base64') }, 'local-owner')
    archive.bind([id], scope, 'local-owner')
    return archive.selected([id], scope, 'local-owner')[0]!
  }
  const saved = () => host.store.get<AttachmentRun>(attachmentRunKey(scope, 'original'))!
  return { run, steer, turn, upload, saved, finish: () => { original.resolve(); return running } }
}

it.each(['rejected', 'unknown', 'queued'] as const)('keeps %s steering files out of the original turn and never replays guidance', async state => {
  const h = await steeringFiles(), file = await h.upload('later.txt')
  const ack = Promise.withResolvers<SteeringAck>()
  h.steer.mockResolvedValueOnce({ state, code: state, message: '', confirmation: state === 'queued' ? ack.promise : undefined })
  const receipt = await h.turn.steer('later', [file])
  expect(receipt.state).toBe(state)
  await h.finish()
  expect(h.run).toHaveBeenCalledTimes(1)
  expect(h.saved().batches).toEqual([])
  expect(h.saved().guidance?.[0]?.state).toBe(state)
  if (state !== 'rejected') expect(h.saved().state).toBe('paused')
  if (state === 'queued') {
    ack.resolve({ state: 'delivered', code: 'accepted', message: '' })
    await receipt.confirmation
    expect(h.saved()).toMatchObject({ state: 'paused', batches: [{ state: 'pending', files: [{ id: file.id }] }] })
    expect(h.run).toHaveBeenCalledTimes(1)
  }
  expect(h.steer).toHaveBeenCalledTimes(1)
})

it('only reads accepted steering files when rejection and delivery confirmations overlap', async () => {
  const h = await steeringFiles()
  const declined = await h.upload('declined.txt'), shared = await h.upload('shared.txt')
  const rejected = Promise.withResolvers<SteeringAck>(), delivered = Promise.withResolvers<SteeringAck>()
  h.steer.mockResolvedValueOnce({ state: 'queued', code: 'pending', message: '', confirmation: rejected.promise })
    .mockResolvedValueOnce({ state: 'queued', code: 'pending', message: '', confirmation: delivered.promise })
  await h.turn.steer('declined guidance', [declined, shared])
  await h.turn.steer('accepted guidance', [shared])
  delivered.resolve({ state: 'delivered', code: 'accepted', message: '' })
  rejected.resolve({ state: 'rejected', code: 'rejected', message: '' })
  await Promise.all([delivered.promise, rejected.promise])
  h.run.mockResolvedValueOnce({ thread_id: 'thread', turn_id: 'batch',
    output: { response: { action: 'read_attachments', attachment_ids: [declined.id] }, attachment_notes: [] } })
  await h.finish()
  expect(h.run).toHaveBeenCalledTimes(3)
  const batch = h.run.mock.calls[1]!
  expect(h.run.mock.calls.flatMap(call => call[4]?.attachments?.map(file => file.id) ?? [])).toEqual([shared.id])
  expect(batch[1]).toContain('accepted guidance')
  expect(batch[1]).not.toContain('declined guidance')
  expect(batch[1]).not.toContain(declined.id)
  expect(JSON.parse(h.run.mock.calls[2]![1]).attachment_results.at(-1).result.error).toContain('本轮读取范围')
  expect(h.saved()).toMatchObject({ saved: 1, batches: [{ state: 'completed', files: [{ id: shared.id }] }] })
  expect(h.steer).toHaveBeenCalledTimes(2)
})

it('does not overwrite a skip made while a batch was running when the model response returns', async () => {
  host = clusterHost(); host.orchestrator.close()
  const scope = host.orchestrator.conversations.create({}, identity()).conversation.id
  const ref = await host.store.cluster.attachments.save({ name: 'skip.txt', data: Buffer.from('x'.repeat(2500)).toString('base64') }, 'local-owner')
  host.store.cluster.attachments.bind([ref.id], scope, 'local-owner')
  const raw = vi.fn<Reasoner['run']>(async (_r, input, _s, _a, c) => {
    const state = JSON.parse(input).attachment_capability
    if (c!.attachments!.length) controlAttachmentRun(host.store, scope, 'skip-race', 'local-owner', 'skip')
    return { thread_id: 'thread', turn_id: 'turn', output: { response: state.pending_count ? { action: 'continue_attachments' } : { title: 'Done', reply: '保留已处理部分' }, attachment_notes: [] } }
  })
  await attachmentReasoner(host.store, scope, 'local-owner', 'skip-race', { run: raw }).run('orchestrator', '{}', {}, AbortSignal.timeout(5000), { ...config,
    attachments: host.store.cluster.attachments.selected([ref.id], scope, 'local-owner'), attachment_limits: { chars: 1000 } })
  expect(raw.mock.calls.filter(call => call[4]?.attachments?.length)).toHaveLength(1)
  expect(host.store.get<AttachmentRun>(attachmentRunKey(scope, 'skip-race'))!.batches.map(batch => batch.state)).toEqual(['completed', 'skipped', 'skipped'])
})
