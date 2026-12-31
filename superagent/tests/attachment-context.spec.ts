import { afterEach, expect, it, vi } from 'vitest'
import { createCanvas } from '@napi-rs/canvas'
import { clusterHost } from './fixtures/cluster.ts'
import { docx, xlsx } from './fixtures/office.ts'
import { scanPdf } from './fixtures/scan-pdf.ts'
import { QQAttachments } from '../src/cluster/qq-attachments.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'

let host: ReturnType<typeof clusterHost>
afterEach(() => host?.close())
const headers = () => ({ 'idempotency-key': crypto.randomUUID() })
const answer = (reply = '已读取。') => ({ title: '附件讨论', reply })
async function settled(id: string, count: number) {
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(id, 'local-owner').messages.filter(row => row.state === 'replied')).toHaveLength(count), { timeout: 10000 })
}
async function upload(name = '原件.txt', data: Buffer = Buffer.from('Strength=0; null=untested')) {
  const ref = await host.store.cluster.attachments.save({ name, data: data.toString('base64') }, 'local-owner')
  return ref
}

it('accepts more than eight mixed inputs across a chat and sends each source only in its own message', async () => {
  let calls = 0
  const run = vi.fn<Reasoner['run']>(async (_role, _text, _schema, _signal, config, session) => ({ thread_id: session?.resumed_thread ?? 'native-' + ++calls, turn_id: crypto.randomUUID(),
    output: { response: answer(), attachment_notes: (config?.attachments ?? []).map(file => ({ attachment_id: file.id, summary: '已读取 ' + file.name })) } }))
  host = clusterHost({ run })
  const image = createCanvas(8, 8).toBuffer('image/png'), pdf = scanPdf(['SCOPED PDF 407'])
  const files: [string, Buffer][] = [['a.png', image], ['a.pdf', pdf], ['a.docx', await docx()], ['a.xlsx', await xlsx()],
    ['a.txt', Buffer.from('measured zero=0')], ['a.csv', Buffer.from('value\n0')], ['a.py', Buffer.from('print(0)')], ['a.md', Buffer.from('source eight')],
    ['ninth.png', image], ['tenth.pdf', pdf]]
  const id = host.orchestrator.conversations.create({}, { actor: 'local-owner', idempotency_key: 'empty' }).conversation.id
  const ids: string[] = []
  for (const [index, [name, bytes]] of files.entries()) {
    const ref = await upload(name, bytes); ids.push(ref.id)
    const sent = await host.request('POST', `conversations/${id}/messages`, { text: '读取 ' + name, attachment_ids: [ref.id] }, headers())
    expect(sent.status, JSON.stringify(sent.body)).toBe(200)
    await settled(id, index + 1)
    expect(run.mock.calls[index]![4]?.attachments?.map(file => file.id)).toEqual([ref.id])
    expect(host.store.cluster.attachments.read(ref.id, 'local-owner').data).toBe(bytes.toString('base64'))
    expect(host.store.cluster.attachments.list(id, 'local-owner').at(-1)?.observation?.summary).toBe('已读取 ' + name)
  }
  await host.request('POST', `conversations/${id}/messages`, { text: '接下来只聊文字。' }, headers()); await settled(id, 11)
  expect(run.mock.calls[10]![4]?.attachments).toEqual([])
  expect(run.mock.calls[10]![5]?.resumed_thread).toBeUndefined()
  const textContext = JSON.parse(run.mock.calls[10]![1])
  expect(textContext.attachment_capability.total).toBe(10)
  expect(textContext.attachment_capability.files.map((file: { id: string }) => file.id)).toEqual(ids)
  expect(run.mock.calls[10]![1]).not.toContain(image.toString('base64'))
  expect(run.mock.calls[10]![1]).not.toContain('measured zero=0')
  await host.request('POST', `conversations/${id}/messages`, { text: '继续文字。' }, headers()); await settled(id, 12)
  expect(run.mock.calls[11]![5]?.resumed_thread).toBe('native-11')
  expect(host.store.cluster.attachments.list(id, 'local-owner')).toHaveLength(10)
}, 30000)

it('keeps attachment notes, scoped re-reads and display blocks separate from ordinary text', async () => {
  let source = '', foreign = ''
  const seen: string[][] = [], receipts: Record<string, unknown>[] = []
  const capabilities = { text: true, host_tools: true, steer: 'native', intermediate: 'native', streaming: true, attribution: 'native' } as const
  const example = '{"action":"read_attachments","attachment_ids":[]}'
  host = clusterHost({ capabilities, async run(_, input, schema, _abort, config, session) {
    const tools = session!.host_tools!, files = config?.attachments ?? []
    seen.push(files.map(f => f.id))
    expect(config?.output_mode).toBe('text')
    expect(schema.type).toBe('string')
    expect(input).not.toContain('outside-content')
    if (files.length) {
      receipts.push(await tools.execute('agents_attachment_notes', { attachment_notes: [{ attachment_id: source, summary: '实测 0' }] }, 'notes', 'one'))
    } else {
      receipts.push(await tools.execute('agents_list_attachments', { offset: 0 }, 'list', 'one'))
      receipts.push(await tools.execute('agents_read_attachments', { attachment_ids: [foreign] }, 'foreign', 'one'))
      receipts.push(await tools.execute('agents_read_attachments', { attachment_ids: [source] }, 'read', 'one'))
    }
    return { thread_id: 'one', turn_id: crypto.randomUUID(), output: files.length ? example : '等原件。' }
  } })
  source = (await upload()).id
  const first = await host.request('POST', 'conversations', { text: '初次读取', attachment_ids: [source] }, headers()), id = first.body.conversation.id
  await settled(id, 1)
  const other = host.orchestrator.conversations.create({}, { actor: 'local-owner', idempotency_key: 'other' }).conversation.id
  foreign = (await upload('别处.txt', Buffer.from('outside-content'))).id
  host.store.cluster.attachments.bind([foreign], other, 'local-owner')
  await host.request('POST', `conversations/${id}/messages`, { text: '核查原件' }, headers())
  await settled(id, 2)
  expect(seen).toEqual([[source], [], [source]])
  expect(receipts.map(item => item.state)).toEqual(['accepted', 'completed', 'failed', 'submitted', 'accepted'])
  expect(JSON.stringify(receipts)).not.toContain(foreign)
  expect(host.orchestrator.conversations.page(id, 'local-owner').messages.map(row => row.reply)).toEqual([example, example])
  expect(host.store.cluster.attachments.list(id, 'local-owner')[0]?.observation?.summary).toBe('实测 0')
}, 25000)

it('loads an old original only on a model read request and rejects another conversation even for the same owner', async () => {
  let source = '', foreign = ''
  const run = vi.fn<Reasoner['run']>(async (_role, text, _schema, _signal, config) => {
    const input = JSON.parse(text)
    const ids = input.goal === '复核原件' ? [source] : input.goal === '越权读取' ? [foreign] : []
    return { thread_id: 'source-thread', turn_id: crypto.randomUUID(), output: { response: ids.length && !input.attachment_results.length
      ? { action: 'read_attachments', attachment_ids: ids } : answer(), attachment_notes: (config?.attachments ?? []).map(file => ({ attachment_id: file.id, summary: '独立读取了原件' })) } }
  })
  host = clusterHost({ run })
  source = (await upload()).id
  const first = await host.request('POST', 'conversations', { text: '初次读取', attachment_ids: [source] }, headers()), id = first.body.conversation.id
  await settled(id, 1)
  const other = host.orchestrator.conversations.create({}, { actor: 'local-owner', idempotency_key: 'other' }).conversation.id
  foreign = (await upload('私有.txt', Buffer.from('foreign-secret-original'))).id
  host.store.cluster.attachments.bind([foreign], other, 'local-owner')
  await host.request('POST', `conversations/${id}/messages`, { text: '复核原件' }, headers()); await settled(id, 2)
  expect(run.mock.calls.slice(1, 3).map(call => call[4]?.attachments?.map(file => file.id))).toEqual([[], [source]])
  await host.request('POST', `conversations/${id}/messages`, { text: '越权读取' }, headers()); await settled(id, 3)
  expect(run.mock.calls.slice(3).every(call => !call[4]?.attachments?.length)).toBe(true)
  expect(run.mock.calls.at(-1)![1]).toContain('附件不属于当前对话或任务')
  expect(run.mock.calls.map(call => call[1]).join('')).not.toContain('foreign-secret-original')
})

it('puts explicitly referenced originals before new files and never treats a filename as an attachment ID', async () => {
  const run = vi.fn<Reasoner['run']>(async () => ({ thread_id: crypto.randomUUID(), turn_id: 'turn', output: answer() }))
  host = clusterHost({ run })
  const old = await upload('same.txt'), current = await upload('same.txt', Buffer.from('new content'))
  const first = await host.request('POST', 'conversations', { text: '旧文件', attachment_ids: [old.id] }, headers()), id = first.body.conversation.id
  await settled(id, 1)
  await host.request('POST', `conversations/${id}/messages`, { text: '对比', attachment_ids: [current.id], reference_attachment_ids: [old.id] }, headers()); await settled(id, 2)
  expect(run.mock.calls[1]![4]?.attachments?.map(file => file.id)).toEqual([old.id, current.id])
  expect((await host.request('POST', `conversations/${id}/messages`, { text: '伪造', reference_attachment_ids: ['same.txt'] }, headers())).status).toBe(400)
})

it('does not reattach a document on the next native host action within the same user input', async () => {
  const run = vi.fn<Reasoner['run']>(async (_role, text) => {
    const input = JSON.parse(text)
    return { thread_id: 'same-native', turn_id: 'turn', output: input.history_results?.length ? answer()
      : { response: { action: 'search_history', query: '旧记录', offset: 0 } } }
  })
  host = clusterHost({ run })
  host.engine.createTaskGroup({ project_id: 'fixture-project', goal: '旧记录', title: '历史来源' }, { actor: 'local-owner', idempotency_key: 'history-source' })
  const ref = await upload()
  const first = await host.request('POST', 'conversations', { text: '查历史', project_id: 'fixture-project', attachment_ids: [ref.id] }, headers())
  await settled(first.body.conversation.id, 1)
  expect(run).toHaveBeenCalledTimes(2)
  expect(run.mock.calls[0]![4]?.attachments?.map(file => file.id)).toEqual([ref.id])
  expect(run.mock.calls[1]![4]?.attachments).toEqual([])
  expect(run.mock.calls[1]![5]?.resumed_thread).toBe('same-native')
})

it('keeps per-message limits while permitting more than eight archived task-message documents', async () => {
  const run = vi.fn<Reasoner['run']>(async () => ({ thread_id: 'task-native', turn_id: 'turn', output: { reply: '已读取新资料', forward: null } }))
  host = clusterHost({ run })
  const task = host.engine.createTaskGroup({ title: '附件任务', goal: '读取文档' }, { actor: 'local-owner', idempotency_key: 'task' }).task
  const ids: string[] = []
  for (let i = 0; i < 10; i++) {
    const ref = await upload(`task-${i}.txt`); ids.push(ref.id)
    const message = await host.request('POST', `task-groups/${task.id}/messages`, { text: '本轮资料', attachment_ids: [ref.id] }, headers())
    expect(message.status).toBe(200)
    await vi.waitFor(() => expect(host.store.cluster.events.recent(task.id).some(event => event.type === 'conversation.replied' && event.data.id === message.body.id)).toBe(true))
    expect(run.mock.calls[i]![4]?.attachments?.map(file => file.id)).toEqual([ref.id])
  }
  expect(host.store.cluster.attachments.list(task.id, 'local-owner')).toHaveLength(10)
  expect((await host.request('POST', `task-groups/${task.id}/messages`, { text: '读取全部引用', reference_attachment_ids: ids }, headers())).status).toBe(200)
})

it('gives each QQ message image a stable unique name without redownloading a replay', async () => {
  host = clusterHost()
  const download = vi.fn(async () => createCanvas(5, 5).toBuffer('image/png'))
  const receiver = new QQAttachments(host.store, 'local-owner', download)
  const input = [{ url: 'https://qpic.cn/one', content_type: 'image/png' }]
  const first = await receiver.receive('message-a', input, () => true)
  expect(await receiver.receive('message-a', input, () => true)).toEqual(first)
  const second = await receiver.receive('message-b', input, () => true)
  const names = [first[0]!, second[0]!].map(id => host.store.cluster.attachments.read(id, 'local-owner').name)
  expect(new Set(names).size).toBe(2); expect(download).toHaveBeenCalledTimes(2)
})
