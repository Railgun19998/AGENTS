/** Captures AGY native generate_image outputs from the session brain directory into scoped VisualArtifacts. */
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'
import type { Store } from '../../app/store.ts'
import type { VisualBlock } from '../../cluster/visual-model.ts'
import { prepareVisuals, saveImageArtifact, type VisualScope } from '../../cluster/visuals.ts'

const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_BYTES = 24 * 1024 * 1024
const MAX_BLOCKS = 24
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export interface CapturedAgyImage {
  artifact_id: string
  source: string
  name: string
  media_type: string
  bytes: number
  alt: string
  session_id: string
  file_name: string
  path: string
}

export interface AgyNativeImageOptions {
  brainRoot?: string
  maxTotalBytes?: number
}

interface ImageCallRecord {
  key: string
  imageName?: string
  prompt?: string
  completed: boolean
}

export function defaultAgyBrainRoot(): string {
  const base = (process.platform === 'win32' && process.env.USERPROFILE) || homedir()
  return join(base, '.gemini', 'antigravity-cli', 'brain')
}

export function isValidAgySessionId(value: unknown): value is string {
  if (typeof value !== 'string' || !SESSION_ID_RE.test(value)) return false
  if (value.includes('..') || value === '.' || value.endsWith('.')) return false
  return true
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function safeSessionDirectory(brainRoot: string, sessionId: string): string | undefined {
  if (!isValidAgySessionId(sessionId)) return
  let realRoot: string
  try {
    if (lstatSync(brainRoot).isSymbolicLink()) return
    realRoot = realpathSync(brainRoot)
  } catch { return }
  const candidate = resolve(realRoot, sessionId)
  if (!inside(realRoot, candidate)) return
  try {
    const stat = lstatSync(candidate)
    if (stat.isSymbolicLink() || !stat.isDirectory()) return
    const realDir = realpathSync(candidate)
    if (!inside(realRoot, realDir)) return
    return realDir
  } catch { return }
}

function snapshotFiles(brainRoot: string, sessionId: string): Set<string> {
  const dir = safeSessionDirectory(brainRoot, sessionId)
  if (!dir) return new Set()
  try { return new Set(readdirSync(dir)) } catch { return new Set() }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function brainPathPattern(sessionId: string, fileName: string): RegExp {
  const sid = escapeRegExp(sessionId)
  const file = escapeRegExp(fileName)
  return new RegExp(
    `(?:file:///+)?(?:[A-Za-z]:[\\\\/]|/)?(?:[^\\s"'()<>\\]\`]*?[\\\\/])?brain[\\\\/]${sid}[\\\\/]${file}(?=$|[\\s"'()<>\\]\`?#])`,
    process.platform === 'win32' ? 'gi' : 'g',
  )
}

function literalPatterns(image: CapturedAgyImage): RegExp[] {
  const flags = process.platform === 'win32' ? 'gi' : 'g'
  const slashPath = image.path.replaceAll('\\', '/')
  const variants = new Set([
    'file:///' + encodeURI(slashPath.replace(/^\/+/, '')),
    'file:///' + slashPath.replace(/^\/+/, ''),
    slashPath,
    image.path,
  ])
  return [...variants]
    .sort((a, b) => b.length - a.length)
    .map(variant => new RegExp(`${escapeRegExp(variant)}(?=$|[\\s"'()<>\\]\`?#])`, flags))
}

export function rewriteAgyImageText(text: string, images: readonly CapturedAgyImage[]): string {
  if (!text || !images.length) return text
  let result = text
  for (const image of images) {
    for (const pattern of literalPatterns(image)) result = result.replace(pattern, () => image.source)
    result = result.replace(brainPathPattern(image.session_id, image.file_name), () => image.source)
    const encodedName = encodeURIComponent(image.file_name)
    if (encodedName !== image.file_name) {
      result = result.replace(brainPathPattern(image.session_id, encodedName), () => image.source)
    }
  }
  return result
}

export function rewriteAgyImageBlocks(blocks: VisualBlock[] | undefined, images: readonly CapturedAgyImage[]): VisualBlock[] | undefined {
  if (!blocks?.length || !images.length) return blocks
  return blocks.map(block => {
    if (block.type !== 'image' && block.type !== 'file') return block
    const source = rewriteAgyImageText(block.source, images)
    return source === block.source ? block : { ...block, source }
  })
}

export function appendMissingAgyImageBlocks(blocks: VisualBlock[] | undefined, images: readonly CapturedAgyImage[]): VisualBlock[] | undefined {
  if (!images.length) return blocks
  const result = [...(blocks ?? [])]
  for (const image of images) {
    if (result.length >= MAX_BLOCKS) break
    if (result.some(block => block.type === 'image' && (block.artifact_id === image.artifact_id || block.source === image.source))) continue
    result.push({ type: 'image', source: image.source, artifact_id: image.artifact_id, alt: image.alt })
  }
  return result.length ? result : undefined
}

/** Tracks AGY native generate_image calls and archives newly written session images as VisualArtifacts. */
export class AgyNativeImageCapture {
  private readonly brainRoot: string
  private readonly maxTotalBytes: number
  private readonly baselines = new Map<string, Set<string>>()
  private readonly calls = new Map<string, ImageCallRecord>()
  private readonly archivedFiles = new Set<string>()
  private readonly captured: CapturedAgyImage[] = []
  private currentSessionId?: string
  private syntheticSeq = 0
  private archivedBytes = 0

  constructor(options: AgyNativeImageOptions = {}) {
    this.brainRoot = options.brainRoot ?? defaultAgyBrainRoot()
    this.maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_BYTES
  }

  private trackSession(sessionId: unknown): void {
    if (!isValidAgySessionId(sessionId)) return
    this.currentSessionId = sessionId
    if (!this.baselines.has(sessionId)) {
      this.baselines.set(sessionId, snapshotFiles(this.brainRoot, sessionId))
    }
  }

  event(type: string, data: Record<string, unknown>, threadId?: string): void {
    if (type === 'session.started') {
      this.trackSession(data.thread_id ?? threadId)
      return
    }
    if (type !== 'native.tool') return
    if (threadId && isValidAgySessionId(threadId) && !this.baselines.has(threadId)) this.trackSession(threadId)
    if (data.name !== 'generate_image') return
    const rawInput = data.rawInput && typeof data.rawInput === 'object' ? data.rawInput as Record<string, unknown> : undefined
    const args = data.args && typeof data.args === 'object' ? data.args as Record<string, unknown> : undefined
    const imageName = typeof rawInput?.ImageName === 'string' ? rawInput.ImageName
      : typeof args?.ImageName === 'string' ? args.ImageName : undefined
    const prompt = typeof rawInput?.Prompt === 'string' ? rawInput.Prompt
      : typeof args?.Prompt === 'string' ? args.Prompt : undefined
    const sessionKey = isValidAgySessionId(threadId) ? threadId : this.currentSessionId ?? ''
    const callId = typeof data.toolCallId === 'string' && data.toolCallId
      ? `${sessionKey}:${data.toolCallId}`
      : `${sessionKey}:anon:${++this.syntheticSeq}`
    const existing = this.calls.get(callId)
    const status = typeof data.status === 'string' ? data.status : ''
    this.calls.set(callId, {
      key: callId,
      imageName: imageName ?? existing?.imageName,
      prompt: prompt ?? existing?.prompt,
      completed: existing?.completed === true || status === 'completed',
    })
  }

  private matchCall(fileName: string): ImageCallRecord | undefined {
    const lower = fileName.toLowerCase()
    const completed = [...this.calls.values()].filter(call => call.completed)
    const exactPrefix = completed.find(call => {
      if (!call.imageName) return false
      const normalized = call.imageName.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_')
      return !!normalized && lower.startsWith(normalized)
    })
    return exactPrefix ?? (completed.length === 1 ? completed[0] : undefined)
  }

  collect(store: Store, scope: VisualScope): CapturedAgyImage[] {
    if (![...this.calls.values()].some(call => call.completed)) return [...this.captured]
    for (const [sessionId, baseline] of this.baselines) {
      const dir = safeSessionDirectory(this.brainRoot, sessionId)
      if (!dir) continue
      let entries: string[]
      try { entries = readdirSync(dir) } catch { continue }
      const fresh = entries
        .filter(name => !baseline.has(name) && !this.archivedFiles.has(`${sessionId}/${name}`))
        .filter(name => IMAGE_EXTENSIONS.has(extname(name).toLowerCase()))
        .sort()
      for (const fileName of fresh) {
        if (this.captured.length >= MAX_BLOCKS) break
        const candidate = resolve(dir, fileName)
        if (!inside(dir, candidate)) continue
        let data: Buffer
        let realFile: string
        try {
          const stat = lstatSync(candidate)
          if (stat.isSymbolicLink() || !stat.isFile()) continue
          realFile = realpathSync(candidate)
          if (!inside(dir, realFile)) continue
          const fd = openSync(realFile, 'r')
          try {
            const fstat = fstatSync(fd)
            if (!fstat.isFile() || fstat.size <= 0 || fstat.size > MAX_IMAGE_BYTES) continue
            if (realpathSync(candidate) !== realFile) continue
            if (this.archivedBytes + fstat.size > this.maxTotalBytes) continue
            data = readFileSync(fd)
          } finally { closeSync(fd) }
        } catch { continue }
        try {
          const artifact = saveImageArtifact(store, scope, data, fileName)
          const call = this.matchCall(fileName)
          const alt = (call?.prompt || call?.imageName || basename(fileName, extname(fileName)) || fileName).slice(0, 1000)
          this.archivedFiles.add(`${sessionId}/${fileName}`)
          this.archivedBytes += artifact.bytes
          this.captured.push({
            artifact_id: artifact.id,
            source: 'artifact:' + artifact.id,
            name: artifact.name,
            media_type: artifact.media_type,
            bytes: artifact.bytes,
            alt,
            session_id: sessionId,
            file_name: fileName,
            path: realFile,
          })
        } catch {
          // Invalid image bytes or mismatched extension never fail the turn's text reply.
          continue
        }
      }
    }
    return [...this.captured]
  }

  prepareBlocks(store: Store, scope: VisualScope, blocks: VisualBlock[] | undefined, text = ''): { blocks: VisualBlock[] | undefined; text: string } {
    const images = this.collect(store, scope)
    if (!images.length) {
      return { blocks: prepareVisuals(store, scope, blocks, text), text }
    }
    const rewrittenText = rewriteAgyImageText(text, images)
    const rewrittenBlocks = rewriteAgyImageBlocks(blocks, images)
    const prepared = prepareVisuals(store, scope, rewrittenBlocks, rewrittenText)
    return { blocks: appendMissingAgyImageBlocks(prepared, images), text: rewrittenText }
  }
}
