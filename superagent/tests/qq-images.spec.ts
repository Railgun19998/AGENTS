/** Real attachment storage and inboxes, with bounded image transport fixtures. */
import { afterEach, expect, it, vi } from 'vitest'
import { channel } from 'node:diagnostics_channel'
import { createCanvas } from '@napi-rs/canvas'
import { clusterHost } from './fixtures/cluster.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { QQBridge } from '../src/cluster/qq-bridge.ts'
import { QQApiError } from '../src/cluster/qq-bot.ts'
import { downloadQQImage, publicImageAddress } from '../src/cluster/qq-attachments.ts'
import type { QQImageDownload } from '../src/cluster/qq-attachments.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import type { QQBinding, QQEvent, QQTarget } from '../src/cluster/qq-model.ts'
import { docx, xlsx } from './fixtures/office.ts'
import { scanPdf } from './fixtures/scan-pdf.ts'

const clean: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close() })
const png = createCanvas(12, 8).toBuffer('image/png')
const input = (text: string, image = false): QQEvent => {
  const id = crypto.randomUUID()
  return { id, type: 'C2C_MESSAGE_CREATE', data: { id, author: { user_openid: 'image-owner' }, content: text,
    ...(image ? { attachments: [{ content_type: 'image/png', url: 'https://multimedia.nt.qq.com.cn/example.png?token=private-url' }] } : {}) } }
}
function fixture(run?: Reasoner['run'], download: QQImageDownload = async () => png) {
  const calls = vi.fn<Reasoner['run']>(run ?? (async (_role, text) => ({ thread_id: 'images', turn_id: crypto.randomUUID(), output: JSON.parse(text).purpose === 'task_message'
    ? { reply: '图片已读取', forward: null } : { title: '图片对话', reply: '图片已读取' } })))
  const h = clusterHost({ run: calls }), effects = new Effects(h.store, new HealthBoard())
  const bridge = new QQBridge(h.store, h.engine, h.orchestrator, effects, undefined, undefined, 'local-owner', download)
  const wire = { send: vi.fn(async () => ({ id: crypto.randomUUID(), ref_idx: crypto.randomUUID() })),
    uploadImage: vi.fn(async () => ({ file_info: 'fixture-file-info', ttl: 300 })),
    uploadFile: vi.fn(async () => ({ file_info: 'fixture-file-info', ttl: 300 })),
    sendImage: vi.fn(async () => ({ id: crypto.randomUUID(), ref_idx: crypto.randomUUID() })) }
  h.store.set('qq-config', { enabled: true, app_id: '12345', version: 0, sandbox: false }); bridge.start(wire); effects.start()
  const code = bridge.bindingCode(); bridge.receive(input('绑定 ' + code.code))
  const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  const chat = h.orchestrator.conversations.start({ text: '初始网页消息' }, identity()).conversation
  const target: QQTarget = { kind: 'chat', id: chat.id, title: chat.title, project: '未分配项目' }
  const select = (selected = target) => { const binding = bridge.binding()!; h.store.set<QQBinding>('qq-binding', { ...binding, target: selected }) }
  clean.push(async () => { bridge.close(); await effects.drain(); await h.orchestrator.closeAndDrain(); h.close() })
  return { ...h, effects, bridge, calls, wire, chat, target, select, identity }
}
async function settled(h: ReturnType<typeof fixture>, count: number) {
  await vi.waitFor(() => expect(h.orchestrator.conversations.page(h.chat.id, 'local-owner').messages.filter(message => message.state === 'replied')).toHaveLength(count), { timeout: 10000 })
  h.bridge.reconcile(); await h.effects.idle('qq_send')
}
it('accepts a ninth and tenth QQ image, omits old bytes on text turns and prioritizes a quoted original', async () => {
  const h = fixture(); h.select(); await settled(h, 1)
  let firstId = ''
  for (let i = 0; i < 10; i++) {
    const message = input('图片 ' + i, true); message.data.msg_idx = 'picture-index-' + i
    h.bridge.receive(message); await settled(h, i + 2)
    const ids = h.orchestrator.conversations.page(h.chat.id, 'local-owner').messages.at(-1)!.attachment_ids
    if (!i) firstId = ids[0]!
    expect(h.calls.mock.calls[i + 1]![4]?.attachments?.map(file => file.id)).toEqual(ids)
  }
  const archive = h.store.cluster.attachments.list(h.chat.id, 'local-owner')
  expect(archive).toHaveLength(10); expect(new Set(archive.map(file => file.name)).size).toBe(10)
  h.bridge.receive(input('纯文字跟进')); await settled(h, 12)
  expect(h.calls.mock.calls[11]![4]?.attachments).toEqual([])
  const quoted = input('对比引用图与新图', true); quoted.data.ref_msg_idx = 'picture-index-0'
  h.bridge.receive(quoted); await settled(h, 13)
  const last = h.orchestrator.conversations.page(h.chat.id, 'local-owner').messages.at(-1)!
  expect(last.reference_attachment_ids).toEqual([firstId])
  expect(h.calls.mock.calls[12]![4]?.attachments?.map(file => file.id)).toEqual([firstId, ...last.attachment_ids])
}, 30000)
it('downloads each QQ image once, binds original bytes and preserves following text order', async () => {
  const download = vi.fn(async () => png), h = fixture(undefined, download); h.select(); await settled(h, 1)
  const photo = input('识别这张图', true); h.bridge.receive(photo); h.bridge.receive(photo); h.bridge.receive(input('再补充一条'))
  await settled(h, 3)
  const page = h.orchestrator.conversations.page(h.chat.id, 'local-owner')
  expect(page.messages.map(message => message.text)).toEqual(['初始网页消息', '识别这张图', '再补充一条'])
  expect(page.messages[1]!.attachment_ids).toHaveLength(1)
  expect((await h.store.cluster.attachments.extract(page.messages[1]!.attachment_ids[0]!, h.chat.id, 'local-owner')).data).toBe(png.toString('base64'))
  expect(download).toHaveBeenCalledTimes(1)
  expect(h.calls.mock.calls[1]![4]!.attachments?.[0]?.kind).toBe('image')
  expect(h.bridge.status().capabilities.image_receive).toBe('available')
  expect(JSON.stringify(h.bridge.status())).not.toContain('private-url')
  expect(h.calls.mock.calls.map(call => call[1]).join('')).not.toContain('private-url')
})
it('keeps an image-only first message as a draft until a target and explicit send are confirmed', async () => {
  const h = fixture(); await settled(h, 1)
  h.bridge.receive(input('', true)); expect(h.store.keys('qq-inbound:')).toHaveLength(0)
  h.select(); h.bridge.receive(input('发送草稿')); h.bridge.receive(input('发送草稿')); await settled(h, 2)
  expect(h.orchestrator.conversations.page(h.chat.id, 'local-owner').messages[1]!.attachment_ids).toHaveLength(1)
  expect(h.store.keys('qq-inbound:')).toHaveLength(1)
})
it('returns the exact scoped image artifact through QQ upload and media delivery; an unknown send never reruns the model', async () => {
  const h = fixture(async (_role, text) => ({ thread_id: 'image-output', turn_id: crypto.randomUUID(), output: { title: '图片成果', reply: '这张是结果。',
    ...(JSON.parse(text).goal === '请回图' ? { blocks: [{ type: 'image', source: 'data:image/png;base64,' + png.toString('base64'), alt: '合成成果' }] } : {}) } }))
  h.select(); await settled(h, 1); h.wire.sendImage.mockRejectedValueOnce(new QQApiError(0, 0, true))
  const request = input('请回图'); h.bridge.receive(request); await settled(h, 2)
  const row = h.bridge.delivery.list().find(row => row.inbound_id)!
  expect(row.state).toBe('unknown'); expect(row.parts).toHaveLength(2)
  expect(h.wire.uploadImage).toHaveBeenCalledWith('image-owner', png.toString('base64'))
  const count = h.calls.mock.calls.length
  h.bridge.delivery.resend(row.id, true); await h.effects.idle('qq_send')
  expect(h.bridge.delivery.list().find(item => item.id === row.id)?.state).toBe('sent')
  expect(h.calls).toHaveBeenCalledTimes(count); expect(h.wire.uploadImage).toHaveBeenCalledTimes(1)
  expect(h.bridge.status().capabilities.image_send).toBe('available')
  expect(JSON.stringify(h.bridge.status())).not.toContain('fixture-file-info')
  const other = h.orchestrator.conversations.start({ text: '其他对话' }, h.identity()).conversation
  await expect(h.bridge.images.output({ artifact_id: row.parts[1]!.image!.artifact_id }, { ...h.target, id: other.id }, 'foreign-output')).rejects.toThrow('不属于')
})
it('cancels a pending image download after unbinding and never submits it to the master', async () => {
  let finish!: (data: Buffer) => void
  const h = fixture(undefined, async () => new Promise<Buffer>(resolve => { finish = resolve })); h.select(); await settled(h, 1)
  h.bridge.receive(input('稍后收到的图片', true)); await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  h.bridge.unbind(); finish(png); await h.effects.idle('qq_receive')
  expect(h.calls).toHaveBeenCalledTimes(1); expect(h.orchestrator.conversations.page(h.chat.id, 'local-owner').messages).toHaveLength(1)
})
it('routes QQ image attachments into the original task master inbox', async () => {
  const h = fixture(); await settled(h, 1)
  const detail = h.engine.createTaskGroup({ title: '图片任务', goal: '检查图片' }, h.identity()), task = h.store.cluster.groups.get(detail.task.id)!
  task.mode = 'plan'; h.store.cluster.groups.save(task); h.select({ kind: 'task', id: task.id, title: task.title, project: '未分配项目' })
  const timing = channel('agents.input.timing'), stages: { stage: string; ms: number }[] = []
  const observe = (event: unknown) => stages.push(event as typeof stages[number])
  timing.subscribe(observe); clean.push(async () => { timing.unsubscribe(observe) })
  h.bridge.receive(input('任务图片', true))
  await vi.waitFor(() => expect(h.calls.mock.calls.some(call => JSON.parse(call[1]).purpose === 'task_message')).toBe(true))
  const call = h.calls.mock.calls.find(call => JSON.parse(call[1]).purpose === 'task_message')!
  expect(call[4]!.attachments?.[0]?.data).toBe(png.toString('base64'))
  expect(stages.map(s => s.stage)).toEqual(['queued','saved','submitted','running','locking','locked','dispatch'])
  process.stdout.write('QQ dispatch ms ' + JSON.stringify(stages.map(s => [s.stage, Math.round(s.ms - stages[0]!.ms)])) + '\n')
})
it('cancels queued downloads on disable and cannot revive them by enabling the same binding', async () => {
  let finish!: (data: Buffer) => void
  const h = fixture(undefined, async () => new Promise<Buffer>(resolve => { finish = resolve })); h.select(); await settled(h, 1)
  h.bridge.receive(input('禁用后不要提交', true)); await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  h.bridge.save({ ...h.bridge.config(), enabled: false })
  h.store.set('qq-config', { ...h.bridge.config(), enabled: true }); h.bridge.start(h.wire)
  finish(png); await h.effects.idle('qq_receive')
  expect(h.calls).toHaveBeenCalledTimes(1)
  expect(h.orchestrator.conversations.page(h.chat.id, 'local-owner').messages).toHaveLength(1)
  expect(h.store.keys('qq-image-inbox:').map(key => h.store.get<{ state: string }>(key)?.state)).toEqual(['cancelled'])
})
it('rejects internal addresses and credential-bearing image URLs before downloading', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.1.1', '100.64.0.1', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fc00::1']) expect(publicImageAddress(address)).toBe(false)
  expect(publicImageAddress('8.8.8.8')).toBe(true)
  for (const url of ['http://qpic.cn/image.png', 'https://user:password@qpic.cn/a.png', 'https://127.0.0.1/a.png', 'https://qpic.cn:8443/a.png']) await expect(downloadQQImage(url)).rejects.toThrow('附件下载失败')
})
it.each([
  ['资料.txt', 'text/plain', async () => Buffer.from('完整文本，保留 0 与 null。')],
  ['数据.csv', 'text/csv', async () => Buffer.from('Strength,Value\n0,1.2345\n')],
  ['脚本.py', 'text/plain', async () => Buffer.from('print("file data, never execute")')],
  ['说明.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', docx],
  ['实验.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xlsx],
  ['扫描.pdf', 'application/pdf', async () => scanPdf(['QQ PDF TEST'])],
] as const)('receives %s into the same scoped attachment/model path with original bytes', async (name, mediaType, make) => {
  const bytes = await make(), h = fixture(undefined, async () => bytes); h.select(); await settled(h, 1)
  const request = input('检查这个附件')
  request.data.attachments = [{ filename: name, content_type: mediaType, url: 'https://multimedia.nt.qq.com.cn/test-file' }]
  h.bridge.receive(request); await settled(h, 2)
  const message = h.orchestrator.conversations.page(h.chat.id, 'local-owner').messages[1]!, saved = await h.store.cluster.attachments.extract(message.attachment_ids[0]!, h.chat.id, 'local-owner')
  expect(saved.name).toBe(name); expect(saved.data).toBe(bytes.toString('base64'))
  // The native file contract sends non-images by verified path, never by copying document bytes into the image list.
  const call = h.calls.mock.calls[1]!, path = h.store.cluster.attachments.nativePath(saved.id, h.chat.id, 'local-owner')
  expect(JSON.parse(call[1]).native_file_context.files).toEqual([expect.objectContaining({
    id: saved.id, name, path, sha256: saved.sha256, bytes: bytes.length, visual: 'path_only',
  })])
  expect(call[5]?.read_paths).toContain(path)
  expect(call[4]?.attachments).toEqual([])
  expect(h.bridge.status().capabilities.file_receive).toBe('available')
  if (name.endsWith('.docx')) expect(saved.text).toContain('保留原始数据')
  if (name.endsWith('.xlsx')) expect(saved.text).toContain('A2\t0')
  if (name.endsWith('.pdf')) expect(saved.pages).toHaveLength(1)
})
it('sends a model file artifact through the QQ file upload endpoint without reparsing or rerunning the model', async () => {
  const data = Buffer.from('Strength,Value\n0,1.2345\n').toString('base64')
  const h = fixture(async (_role, input) => ({ thread_id: 'files', turn_id: crypto.randomUUID(), output: { title: '文件成果', reply: '结果文件如下。',
    ...(JSON.parse(input).goal === '回文件' ? { blocks: [{ type: 'file', name: 'result.csv', source: 'data:text/csv;base64,' + data }] } : {}) } }))
  h.select(); await settled(h, 1); h.bridge.receive(input('回文件')); await settled(h, 2)
  const delivery = h.bridge.delivery.list().find(row => row.inbound_id)!
  expect(delivery.parts[1]).toMatchObject({ state: 'sent', format: 'file' })
  expect(h.wire.uploadFile).toHaveBeenCalledWith('image-owner', data, 'result.csv')
  expect(h.bridge.status().capabilities.file_send).toBe('available')
})
