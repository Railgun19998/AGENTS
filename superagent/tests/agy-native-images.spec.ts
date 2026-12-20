import { afterEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCanvas } from '@napi-rs/canvas'
import { Store } from '../src/app/store.ts'
import { AgyNativeImageCapture, isValidAgySessionId } from '../src/executor/adapters/agy-native-images.ts'
import { readArtifact } from '../src/cluster/visuals.ts'

const owner = 'local-owner'
const chatId = 'chat-native-img'
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
const temps: string[] = []
const stores: Store[] = []

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'agy-native-img-'))
  temps.push(root)
  const brainRoot = join(root, 'brain')
  mkdirSync(brainRoot, { recursive: true })
  const store = new Store(join(root, 'state.sqlite'))
  stores.push(store)
  store.set('master-chat:' + chatId, { id: chatId, owner, title: 'test', created_at: '', updated_at: '', next_seq: 0 })
  const canvas = createCanvas(8, 8)
  return {
    root,
    brainRoot,
    store,
    scope: { id: chatId, owner },
    png: canvas.toBuffer('image/png'),
    jpg: canvas.toBuffer('image/jpeg'),
    webp: canvas.toBuffer('image/webp'),
    gif,
  }
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('captures only new valid images after a completed generate_image call and skips baseline files', () => {
  const h = setup()
  const sessionId = '11111111-2222-3333-4444-555555555555'
  const dir = join(h.brainRoot, sessionId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'old_baseline.png'), h.png)

  const capture = new AgyNativeImageCapture({ brainRoot: h.brainRoot })
  capture.event('session.started', { thread_id: sessionId })
  capture.event('native.tool', { name: 'generate_image', toolCallId: 'c1', status: 'in_progress', args: { ImageName: 'circle', Prompt: 'blue circle' } }, sessionId)
  writeFileSync(join(dir, 'circle_1001.png'), h.png)
  writeFileSync(join(dir, 'photo_1002.jpg'), h.jpg)
  writeFileSync(join(dir, 'anim_1003.gif'), h.gif)
  writeFileSync(join(dir, 'modern_1004.webp'), h.webp)
  writeFileSync(join(dir, 'note.txt'), 'not an image')

  // Not yet completed: nothing collected.
  expect(capture.collect(h.store, h.scope)).toEqual([])

  capture.event('native.tool', { name: 'generate_image', toolCallId: 'c1', status: 'completed', rawInput: { ImageName: 'circle', Prompt: 'blue circle' } }, sessionId)
  const captured = capture.collect(h.store, h.scope)
  expect(captured.map(item => item.name)).toEqual(['anim_1003.gif', 'circle_1001.png', 'modern_1004.webp', 'photo_1002.jpg'])
  expect(captured.find(item => item.name === 'circle_1001.png')?.alt).toBe('blue circle')
  // Repeated collect does not duplicate already archived files.
  expect(capture.collect(h.store, h.scope)).toHaveLength(4)
  for (const item of captured) {
    expect(readArtifact(h.store, item.artifact_id, chatId, owner).bytes).toBe(item.bytes)
  }
})

it('does not collect when generate_image fails or is cancelled', () => {
  const h = setup()
  const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const dir = join(h.brainRoot, sessionId)
  mkdirSync(dir, { recursive: true })
  const capture = new AgyNativeImageCapture({ brainRoot: h.brainRoot })
  capture.event('session.started', { thread_id: sessionId })
  capture.event('native.tool', { name: 'generate_image', toolCallId: 'c1', status: 'in_progress' }, sessionId)
  writeFileSync(join(dir, 'stray.png'), h.png)
  capture.event('native.tool', { name: 'generate_image', toolCallId: 'c1', status: 'failed' }, sessionId)
  expect(capture.collect(h.store, h.scope)).toEqual([])
})

it('rejects invalid session ids, path traversal, symlinks, bad magic bytes and oversize files', () => {
  for (const bad of ['', '.', '..', '../secret', 'a/b', 'a\\b', 'id.', 'id with space']) {
    expect(isValidAgySessionId(bad)).toBe(false)
  }
  const h = setup()
  const outsideFile = join(h.root, 'outside.png')
  writeFileSync(outsideFile, h.png)
  const sessionId = 'valid-session-01'
  const dir = join(h.brainRoot, sessionId)
  mkdirSync(dir, { recursive: true })

  const capture = new AgyNativeImageCapture({ brainRoot: h.brainRoot })
  capture.event('session.started', { thread_id: '../escape' })
  capture.event('session.started', { thread_id: sessionId })
  capture.event('native.tool', { name: 'generate_image', toolCallId: 'c1', status: 'completed', rawInput: { ImageName: 'ok' } }, sessionId)

  writeFileSync(join(dir, 'fake_magic.png'), Buffer.from('not really a png'))
  writeFileSync(join(dir, 'mismatch.png'), h.jpg)
  writeFileSync(join(dir, 'too_large.png'), Buffer.concat([h.png, Buffer.alloc(8 * 1024 * 1024)]))
  writeFileSync(join(dir, 'ok_valid.png'), h.png)
  let symlinkCreated = false
  try {
    symlinkSync(outsideFile, join(dir, 'escape.png'))
    symlinkCreated = true
  } catch { /* Windows without symlink privilege skips file-symlink creation. */ }

  const captured = capture.collect(h.store, h.scope)
  expect(captured.map(item => item.name)).toEqual(['ok_valid.png'])
  if (symlinkCreated) expect(captured.some(item => item.name === 'escape.png')).toBe(false)
})

it('enforces 24 MiB aggregate budget and 24-block cap', () => {
  const h = setup()
  const sessionId = 'budget-session-01'
  const dir = join(h.brainRoot, sessionId)
  mkdirSync(dir, { recursive: true })
  const capture = new AgyNativeImageCapture({ brainRoot: h.brainRoot, maxTotalBytes: 24 * 1024 * 1024 })
  capture.event('session.started', { thread_id: sessionId })
  capture.event('native.tool', { name: 'generate_image', toolCallId: 'c1', status: 'completed' }, sessionId)
  const chunk = Buffer.concat([h.png, Buffer.alloc(8 * 1024 * 1024 - h.png.length)])
  for (let i = 1; i <= 4; i++) writeFileSync(join(dir, `big_${i}.png`), chunk)
  const captured = capture.collect(h.store, h.scope)
  expect(captured).toHaveLength(3)
  expect(captured.reduce((sum, item) => sum + item.bytes, 0)).toBe(24 * 1024 * 1024)

  const capSession = 'cap-session-01'
  const capDir = join(h.brainRoot, capSession)
  mkdirSync(capDir, { recursive: true })
  const capCapture = new AgyNativeImageCapture({ brainRoot: h.brainRoot })
  capCapture.event('session.started', { thread_id: capSession })
  capCapture.event('native.tool', { name: 'generate_image', toolCallId: 'c2', status: 'completed' }, capSession)
  for (let i = 1; i <= 26; i++) writeFileSync(join(capDir, `img_${String(i).padStart(2, '0')}.png`), h.png)
  const existing = [{ type: 'markdown' as const, text: 'intro' }]
  const result = capCapture.prepareBlocks(h.store, h.scope, existing, 'done')
  expect(result.blocks).toHaveLength(24)
})

it('rewrites brain path references in blocks and markdown text and appends omitted images without duplicates', () => {
  const h = setup()
  const sessionId = 'rewrite-session-01'
  const dir = join(h.brainRoot, sessionId)
  mkdirSync(dir, { recursive: true })
  const capture = new AgyNativeImageCapture({ brainRoot: h.brainRoot })
  capture.event('session.started', { thread_id: sessionId })
  capture.event('native.tool', { name: 'generate_image', toolCallId: 'c1', status: 'completed', rawInput: { ImageName: 'one', Prompt: 'first' } }, sessionId)
  capture.event('native.tool', { name: 'generate_image', toolCallId: 'c2', status: 'completed', rawInput: { ImageName: 'two', Prompt: 'second' } }, sessionId)
  capture.event('native.tool', { name: 'generate_image', toolCallId: 'c3', status: 'completed', rawInput: { ImageName: 'three', Prompt: 'third' } }, sessionId)
  const file1 = join(dir, 'one_1.png')
  const file2 = join(dir, 'two_2.jpg')
  const file3 = join(dir, 'three_3.gif')
  writeFileSync(file1, h.png)
  writeFileSync(file2, h.jpg)
  writeFileSync(file3, h.gif)

  const file2Uri = 'file:///' + file2.replaceAll('\\', '/').replace(/^\/+/, '')
  const result = capture.prepareBlocks(
    h.store,
    h.scope,
    [{ type: 'image', source: file1, alt: 'from block' }],
    `Here is inline ![inline two](${file2Uri})`,
  )
  expect(result.text).toMatch(/!\[inline two\]\(artifact:[0-9a-f-]{36}\)/)
  expect(result.blocks).toHaveLength(3)
  const ids = result.blocks!.map(block => block.artifact_id)
  expect(new Set(ids).size).toBe(3)
  expect(result.blocks![0]).toMatchObject({ type: 'image', alt: 'from block', source: 'artifact:' + ids[0] })
  expect(result.blocks![1]).toMatchObject({ type: 'image', alt: 'inline two', inline: true, source: 'artifact:' + ids[1] })
  expect(result.blocks![2]).toMatchObject({ type: 'image', alt: 'third', source: 'artifact:' + ids[2] })
})

it('safely skips when brain directory does not exist (Docker host)', () => {
  const h = setup()
  const capture = new AgyNativeImageCapture({ brainRoot: join(h.root, 'missing-brain') })
  capture.event('session.started', { thread_id: 'docker-session-01' })
  capture.event('native.tool', { name: 'generate_image', toolCallId: 'c1', status: 'completed' }, 'docker-session-01')
  const result = capture.prepareBlocks(h.store, h.scope, undefined, 'hello world')
  expect(result).toEqual({ blocks: undefined, text: 'hello world' })
})
