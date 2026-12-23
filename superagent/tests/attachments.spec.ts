import { afterEach, expect, it, vi } from 'vitest'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { Store } from '../src/app/store.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { scanPdf } from './fixtures/scan-pdf.ts'
import { finishWorker } from '../src/infra/worker-reply.ts'
import { attachmentImages, attachmentText } from '../src/cluster/attachments.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { DshReasoner } from '../src/executor/adapters/dsh-reasoner.ts'
import { resolve } from 'node:path'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'

let host: ReturnType<typeof clusterHost> | undefined
afterEach(() => { host?.close(); host = undefined })
const headers = (key = crypto.randomUUID()) => ({ 'idempotency-key': key })
const text = (name = 'data.csv', content = 'name,value\n测试,407\n') => ({ name, data: Buffer.from(content).toString('base64') })
const config = (): ReasoningConfiguration => ({ runtime: { path: '', model: '', version: 0, api_key_env: '' },
  agent: { id: 'orchestrator', version: 0, name: '总控', description: '', role: 'orchestrator', runtime: 'codex_app_server', model: '', enabled: true, agent_md: '', skills: [], prompts: [] } })
it.each([true, false])('waits for the final IPC write before disconnecting a worker (success=%s)', success => {
  const send = vi.fn((_data: object, _callback: (error: Error | null) => void) => false)
  const channel = { send, connected: true, disconnect: vi.fn(), exitCode: 0 }
  finishWorker({ pages: ['first', 'second'] }, channel)
  expect(send).toHaveBeenCalledOnce()
  expect(channel.disconnect).not.toHaveBeenCalled()
  send.mock.calls[0]![1](success ? null : new Error('pipe closed'))
  expect(channel.exitCode).toBe(success ? 0 : 1)
  expect(channel.disconnect).toHaveBeenCalledOnce()
})

it('uploads immutably, enforces ownership and returns the same upload after a lost receipt', async () => {
  host = clusterHost(); const key = headers(), first = await host.request('POST', 'attachments', text(), key)
  expect(first.status).toBe(200); expect(first.body).toMatchObject({ name: 'data.csv', kind: 'text', bytes: Buffer.from('name,value\n测试,407\n').length })
  expect(await host.request('POST', 'attachments', text(), key)).toEqual(first)
  expect((await host.request('POST', 'attachments', text('other.csv'), key)).status).toBe(409)
  const read = await host.request('GET', `attachments/${first.body.id}`)
  expect(Buffer.from(read.body.data, 'base64').toString()).toBe('name,value\n测试,407\n')
  expect(() => host!.store.cluster.attachments.read(first.body.id, 'other-owner')).toThrow('无权')
  expect((await host.request('GET', 'attachments/missing')).status).toBe(404)
  expect((await host.request('POST', 'attachments', text(), { ...headers(), origin: 'https://foreign.example' })).status).toBe(403)
})
it('pages only the current owner’s unbound web uploads and rechecks scope on deletion', async () => {
  host = clusterHost()
  const files = host.store.cluster.attachments
  const first = await files.save(text('one.csv'), 'local-owner', crypto.randomUUID())
  const second = await files.save(text('two.csv'), 'local-owner', crypto.randomUUID())
  const foreign = await files.save(text('other.csv'), 'other-owner', crypto.randomUUID())
  const inbox = await files.save(text('in.csv'), 'local-owner', 'qq-image-input:in:1')
  const outbox = await files.save(text('out.csv'), 'local-owner', 'qq-image-output:out:1')
  const page = await host.request('GET', 'attachment-drafts?limit=1')
  expect(page.body).toEqual({ total: 2, next_offset: 1, items: [{ id: second.id, name: second.name, bytes: second.bytes, created_at: second.created_at }] })
  expect((await host.request('GET', 'attachment-drafts?offset=1')).body.items[0].id).toBe(first.id)
  expect((await host.request('GET', 'attachment-drafts?limit=0')).status).toBe(400)
  files.bind([second.id], 'sent-by-another-tab', 'local-owner')
  for (const file of [second, inbox, outbox]) {
    expect((await host.request('DELETE', 'attachments/' + file.id, undefined, headers())).status).toBe(409)
    expect(files.read(file.id, 'local-owner').id).toBe(file.id)
  }
  expect((await host.request('DELETE', 'attachments/' + foreign.id, undefined, headers())).status).toBe(404)
  expect((await host.request('GET', 'attachment-drafts')).body.total).toBe(1)
})
it('rejects unsupported, binary, malformed image, encoding, path and oversized inputs before storing them', async () => {
  host = clusterHost()
  for (const body of [text('../data.csv'), text('data.docx'), text('fake.png'), text('binary.txt', 'a\0b'),
    { name: 'bad.txt', data: '/w==' }, { name: 'data.txt', data: 'invalid===' }, text('large.txt', 'a'.repeat(256 * 1024 + 1))]) {
    expect((await host.request('POST', 'attachments', body, headers())).status).toBe(400)
  }
  expect(host.store.db.prepare('SELECT COUNT(*) AS n FROM cluster_attachment').get()?.n).toBe(0)
})
it('binds originals to one task atomically, preserves them after reopen and sends only new follow-up inputs', async () => {
  const calls: ReasoningConfiguration[] = []
  host = clusterHost({ run: async (_role, _input, _schema, _signal, configuration) => {
    calls.push(configuration!); return { output: { title: '附件测试', reply: '读取完成' }, thread_id: 'test', turn_id: 'turn' }
  } })
  const uploaded = await host.request('POST', 'attachments', text(), headers())
  const created = await host.request('POST', 'task-groups', { goal: '分析文件', attachment_ids: [uploaded.body.id] }, headers())
  expect(created.status).toBe(200)
  await vi.waitFor(() => expect(host!.store.cluster.groups.get(created.body.task.id)?.stage).toBe('replied'))
  expect(calls[0]!.attachments?.[0]?.text).toContain('测试,407')
  expect((await host.request('POST', 'task-groups', { goal: '另一任务', attachment_ids: [uploaded.body.id] }, headers())).status).toBe(403)
  expect(host.store.cluster.groups.list()).toHaveLength(1)
  expect((await host.request('DELETE', `attachments/${uploaded.body.id}`, undefined, headers())).status).toBe(409)
  const more = await host.request('POST', 'attachments', text('notes.md', '第二份资料'), headers())
  const current = host.engine.taskGroup(created.body.task.id, 'local-owner')
  expect((await host.request('POST', `task-groups/${current.task.id}/plan-requests`, {
    expected_version: current.task.version - 1, feedback: '继续', attachment_ids: [more.body.id],
  }, headers())).status).toBe(409)
  expect(host.store.cluster.attachments.list(current.task.id, 'local-owner')).toHaveLength(1)
  await host.request('POST', `task-groups/${current.task.id}/plan-requests`, {
    expected_version: current.task.version, feedback: '比较两份资料', attachment_ids: [more.body.id],
  }, headers())
  await vi.waitFor(() => expect(calls).toHaveLength(2))
  expect(calls[1]!.attachments?.map(file => file.name)).toEqual(['notes.md'])
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(reopened.cluster.attachments.inputs(current.task.id, 'local-owner').map(file => file.data)).toEqual([text().data, text('notes.md', '第二份资料').data]) }
  finally { reopened.close() }
  expect(JSON.stringify(host.store.cluster.events.recent(current.task.id))).not.toContain(text().data)
})
it('archives chat sources on promotion without automatically replaying them and accepts new task-chat images', async () => {
  const calls: ReasoningConfiguration[] = []
  host = clusterHost({ run: async (_role, _input, _schema, _signal, configuration) => {
    calls.push(configuration!)
    return { thread_id: 'vision-task', turn_id: 'turn', output: configuration?.prompt_purpose === 'plan'
      ? { title: 'Image plan', steps: [{ id: 'one', role: 'analyst', title: 'Read image', acceptance: 'Verify supplied source', depends_on: [] }] }
      : configuration?.prompt_purpose === 'task_message' ? { reply: 'Read supplied image', forward: null }
        : { title: 'Image conversation', reply: 'Read supplied image' } }
  } })
  const source = createCanvas(10, 10).toBuffer('image/png').toString('base64')
  const first = await host.request('POST', 'attachments', { name: 'first.png', data: source }, headers())
  const chat = await host.request('POST', 'conversations', { project_id: 'fixture-project', text: 'Read image', attachment_ids: [first.body.id] }, headers())
  const id = chat.body.conversation.id
  await vi.waitFor(() => expect(host!.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('replied'))
  const promoted = await host.request('POST', `conversations/${id}/plan`, { text: 'Make a formal plan' }, headers())
  expect(promoted.status).toBe(200)
  const taskId = promoted.body.conversation.task_id
  await vi.waitFor(() => expect(host!.store.cluster.groups.get(taskId)?.stage).toBe('awaiting_plan_approval'))
  expect(calls.find(call => call.prompt_purpose === 'plan')?.attachments).toEqual([])
  expect(host.store.cluster.attachments.list(taskId, 'local-owner')).toMatchObject([{ id: first.body.id }])
  const second = await host.request('POST', 'attachments', { name: 'second.png', data: source }, headers())
  const receipt = await host.request('POST', `task-groups/${taskId}/messages`, { text: 'Read another image', attachment_ids: [second.body.id] }, headers())
  expect(receipt.status).toBe(200)
  await vi.waitFor(() => expect(host!.store.cluster.events.recent(taskId).some(event => event.type === 'conversation.replied' && event.data.id === receipt.body.id)).toBe(true))
  expect(calls.find(call => call.prompt_purpose === 'task_message')?.attachments).toMatchObject([{ id: second.body.id, data: source }])
  const detail = host.engine.taskGroup(taskId, 'local-owner')
  expect(detail.grant).toBeUndefined(); expect(detail.work_items).toEqual([])
})
it('renders every page of an image-only scan PDF and carries page sources into the vision payload', async () => {
  host = clusterHost()
  const source = scanPdf(), uploaded = await host.request('POST', 'attachments', { name: '扫描件.pdf', data: source.toString('base64') }, headers())
  expect(uploaded.status, JSON.stringify(uploaded.body)).toBe(200)
  expect(uploaded.body).toMatchObject({ kind: 'pdf', page_count: 2 })
  const file = host.store.cluster.attachments.read(uploaded.body.id, 'local-owner')
  expect(Buffer.from(file.data, 'base64')).toEqual(source)
  expect(file.pages?.map(page => [page.page, page.text.trim()])).toEqual([[1, ''], [2, '']])
  const images = attachmentImages([file]); expect(images.map(image => image.name)).toEqual(['扫描件.pdf · 第 1 页', '扫描件.pdf · 第 2 页'])
  for (const image of images) {
    const bitmap = await loadImage(Buffer.from(image.data, 'base64')), canvas = createCanvas(bitmap.width, bitmap.height), ctx = canvas.getContext('2d')
    ctx.drawImage(bitmap, 0, 0)
    expect(ctx.getImageData(100, 300, 1, 1).data.slice(0, 3)).not.toEqual(new Uint8ClampedArray([255, 255, 255]))
  }
  expect(attachmentText('阅读扫描件', [file])).toContain('无可提取文字，必须阅读对应页面图像')
  expect(attachmentText('阅读扫描件', [file])).toContain('第 2 页')
}, 20000)
it('refuses damaged and over-limit PDFs instead of storing partial pages', async () => {
  host = clusterHost()
  for (const data of [Buffer.from('%PDF-1.4 broken'), scanPdf(Array.from({ length: 21 }, () => 'LIMIT'))]) {
    const result = await host.request('POST', 'attachments', { name: 'bad.pdf', data: data.toString('base64') }, headers())
    expect(result.status).toBe(400); expect(result.body.error).toContain('PDF')
  }
  expect(host.store.db.prepare('SELECT COUNT(*) AS n FROM cluster_attachment').get()?.n).toBe(0)
}, 20000)
it('sends real image blocks through Codex stdio and rejects known text-only models', async () => {
  host = clusterHost()
  const canvas = createCanvas(10, 10), source = canvas.toBuffer('image/png')
  const ref = await host.store.cluster.attachments.save({ name: 'sample.png', data: source.toString('base64') }, 'local-owner')
  const configuration = { ...config(), attachments: [host.store.cluster.attachments.read(ref.id, 'local-owner')] }
  const adapter = (scenario: string) => new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/codex-server.mjs'), scenario],
    directory: resolve('.cache/attachment-codex-test'), timeout_ms: 5000 })
  expect((await adapter('image').run('orchestrator', '看图', {}, new AbortController().signal, configuration)).output).toEqual({ role: 'researcher', reply: 'ready' })
  await expect(adapter('text-model').run('orchestrator', '看图', {}, new AbortController().signal, configuration)).rejects.toThrow('不支持图片')
  await expect(new DshReasoner({ apiKey: () => undefined }).run('orchestrator', '看图', {}, new AbortController().signal, configuration)).rejects.toThrow('尚未接入')
})
