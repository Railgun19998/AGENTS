import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clusterHost } from './fixtures/cluster.ts'
import { createCanvas } from '@napi-rs/canvas'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { QQBridge } from '../src/cluster/qq-bridge.ts'
import { QQApiError } from '../src/cluster/qq-bot.ts'
import { QQAttachments } from '../src/cluster/qq-attachments.ts'
import { saveImageArtifact } from '../src/cluster/visuals.ts'
import { MAX_ATTACHMENT_BYTES as limit } from '../src/cluster/attachment-model.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'

const owner = 'local-owner'
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
const savedEnv = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME }
const temps: string[] = []
let close: (() => Promise<void>) | undefined

afterEach(async () => {
  vi.restoreAllMocks()
  process.env.USERPROFILE = savedEnv.USERPROFILE
  process.env.HOME = savedEnv.HOME
  await close?.()
  close = undefined
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function fixture(proactive = true) {
  const tempHome = mkdtempSync(join(tmpdir(), 'qq-agy-img-'))
  temps.push(tempHome)
  process.env.USERPROFILE = tempHome
  process.env.HOME = tempHome
  const sessionId = 'qq-agy-session-01'
  const brainDir = join(tempHome, '.gemini', 'antigravity-cli', 'brain', sessionId)
  mkdirSync(brainDir, { recursive: true })
  const canvas = createCanvas(8, 8)
  const png = canvas.toBuffer('image/png')
  const jpg = canvas.toBuffer('image/jpeg')

  const nativeRun = vi.spyOn(NativeCli.prototype, 'run').mockImplementation(async (_role, text, _schema, _signal, _config, native) => {
    const input = JSON.parse(text)
    native?.event('session.started', { thread_id: sessionId })
    if (input.goal === 'init') {
      return { thread_id: sessionId, turn_id: crypto.randomUUID(), output: { response: { title: 'chat', reply: 'ready' } } }
    }
    const file1 = join(brainDir, 'first_1001.png')
    const file2 = join(brainDir, 'second_1002.jpg')
    native?.event('native.tool', { name: 'generate_image', toolCallId: 'c1', status: 'in_progress', args: { ImageName: 'first', Prompt: 'first image' } }, sessionId)
    writeFileSync(file1, png)
    native?.event('native.tool', { name: 'generate_image', toolCallId: 'c1', status: 'completed', rawInput: { ImageName: 'first', Prompt: 'first image' } }, sessionId)
    native?.event('native.tool', { name: 'generate_image', toolCallId: 'c2', status: 'in_progress', args: { ImageName: 'second', Prompt: 'second image' } }, sessionId)
    writeFileSync(file2, jpg)
    native?.event('native.tool', { name: 'generate_image', toolCallId: 'c2', status: 'completed', rawInput: { ImageName: 'second', Prompt: 'second image' } }, sessionId)
    return {
      thread_id: sessionId,
      turn_id: crypto.randomUUID(),
      output: { response: { title: 'chat', reply: `done ![first](${file1})` } },
    }
  })

  const h = clusterHost()
  const settings = new ClusterSettings(h.store)
  const { id: _masterId, version: masterVersion, ...masterBody } = settings.agents().find(agent => agent.id === 'orchestrator')!
  settings.saveAgent('orchestrator', { ...masterBody, runtime: 'antigravity_cli', expected_version: masterVersion },
    { actor: owner, idempotency_key: crypto.randomUUID() })
  const chats = h.orchestrator.conversations
  const effects = new Effects(h.store, new HealthBoard())
  const bridge = new QQBridge(h.store, h.engine, h.orchestrator, effects)
  const wire = { send: vi.fn(async () => ({ id: 'text' })),
    uploadImage: vi.fn(async () => ({ file_info: 'info', ttl: 300 })),
    sendImage: vi.fn(async () => ({ id: 'image' })) }
  close = async () => { bridge.close(); await effects.drain(); await h.orchestrator.closeAndDrain(); h.close() }
  h.store.set('qq-config', { enabled: true, app_id: '12345', version: 0, sandbox: false })
  bridge.start(wire); effects.start()
  function receive(content: string) {
    const id = crypto.randomUUID()
    bridge.receive({ id, type: 'C2C_MESSAGE_CREATE', data: { id, author: { user_openid: 'user' }, content } })
  }
  receive('绑定 ' + bridge.bindingCode().code)
  const { id } = chats.start({ text: 'init', network_access: true, permission_mode: 'full' },
    { actor: owner, idempotency_key: crypto.randomUUID() }).conversation
  const target = { kind: 'chat' as const, id, title: 'chat', project: 'test' }
  const binding = { ...bridge.binding()!, target, proactive }
  h.store.set('qq-binding', binding)
  const settled = async (n: number) => {
    await vi.waitFor(() => expect(chats.page(id, owner).messages.filter(m => m.state === 'replied')).toHaveLength(n))
    bridge.reconcile(); await effects.idle('qq_send')
  }
  await settled(1)
  return { ...h, bridge, binding, target, wire, effects, nativeRun, receive, settled, chats }
}

it('queues rewritten and auto-appended AGY native images and retries a failed upload from the same snapshot', async () => {
  const h = await fixture()
  h.wire.uploadImage.mockRejectedValueOnce(new QQApiError(400, 1, false))
  h.receive('draw'); await h.settled(2)
  const message = h.chats.page(h.target.id, owner).messages.find(m => m.text === 'draw')!
  expect(message.reply).toMatch(/!\[first\]\(artifact:[0-9a-f-]{36}\)/)
  expect(message.blocks).toHaveLength(2)
  const reply = () => h.bridge.delivery.list().find(r => r.inbound_id)!
  expect(reply().state).toBe('failed')
  const images = reply().parts.slice(1)
  expect(images.map(p => p.format)).toEqual(['image', 'image'])
  expect(images[0]!.image!.artifact_id).toBe(message.blocks![0]!.artifact_id)
  expect(images[1]!.image!.artifact_id).toBe(message.blocks![1]!.artifact_id)
  expect(images[1]!.image!.artifact_id).not.toBe(images[0]!.image!.artifact_id)
  expect(images[0]!.image!.attachment_id).toBeTruthy()
  h.bridge.delivery.resend(reply().id, false); await h.effects.idle('qq_send')
  expect(reply().state).toBe('sent')
  expect(h.wire.uploadImage.mock.calls[1]).toEqual(h.wire.uploadImage.mock.calls[0])
  expect(h.wire.sendImage).toHaveBeenCalledTimes(2)
  expect(h.nativeRun).toHaveBeenCalledTimes(2)
})

it.each([true, false])('checks proactive permission after 240 seconds (%s)', async proactive => {
  const h = await fixture(proactive)
  const image = saveImageArtifact(h.store, { id: h.target.id, owner }, gif, 'a.gif')
  h.bridge.delivery.enqueue({ ...h.binding, id: 'late', text: 'done', reply_to: 'request',
    received_at: new Date(Date.now() - 241000).toISOString(), images: [{ kind: 'image', artifact_id: image.id }] })
  await h.effects.idle('qq_send')
  const row = h.bridge.delivery.list().find(r => r.id === 'late')!
  if (proactive) {
    expect(row.state, row.parts[1]?.error).toBe('sent')
    expect(h.wire.sendImage).toHaveBeenCalledWith('user', 'info', expect.any(Number), undefined, undefined)
  } else {
    expect(row.state).toBe('failed')
    expect(row.parts[0]!.error).toContain('未允许主动消息')
    expect(h.wire.sendImage).not.toHaveBeenCalled()
  }
})

it('preserves four image formats and enforces single and aggregate transport limits', async () => {
  const h = await fixture()
  const attachments = new QQAttachments(h.store, owner)
  const canvas = createCanvas(8, 8)
  for (const [ext, bytes] of Object.entries({ png: canvas.toBuffer('image/png'), jpg: canvas.toBuffer('image/jpeg'), gif, webp: canvas.toBuffer('image/webp') })) {
    const image = saveImageArtifact(h.store, { id: h.target.id, owner }, bytes, 'a.' + ext)
    const result = await attachments.output({ kind: 'image', artifact_id: image.id }, h.target, 'test:' + ext)
    expect(result.data).toBe(bytes.toString('base64'))
  }
  const output = vi.spyOn(QQAttachments.prototype, 'output')
  const snapshot = await attachments.output({ kind: 'image', url: undefined }, h.target, 'test:png')
  for (const [id, sizes] of Object.entries({ exact: [limit, limit, limit], single: [limit + 1], total: [limit, limit, limit, 1] })) {
    for (const bytes of sizes) output.mockResolvedValueOnce({ ...snapshot, bytes })
    h.bridge.delivery.enqueue({ ...h.binding, id, text: 'done', images: sizes.map(bytes => ({ kind: 'image', bytes })) })
    await h.effects.idle('qq_send')
    const row = h.bridge.delivery.list().find(r => r.id === id)!
    expect(row.state).toBe(id === 'exact' ? 'sent' : 'failed')
    if (id !== 'exact') expect(row.parts[1]!.error).toContain(id === 'single' ? '8 MiB' : '24 MiB')
  }
  expect(h.wire.uploadImage).toHaveBeenCalledTimes(3)
})
