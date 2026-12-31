/** Immutable visual resources in the existing SQLite KV store; no live filesystem URLs. */
import { createHash, randomUUID } from 'node:crypto'
import { openSync, closeSync, fstatSync, readFileSync, realpathSync } from 'node:fs'
import { basename, extname, isAbsolute, relative, resolve } from 'node:path'
import type { Store } from '../app/store.ts'
import { FileResponse } from '../app/file-response.ts'
import { family } from '../kv.ts'
import { ClusterError } from './model.ts'
import { VisualBlocksSchema, type VisualArtifact, type VisualBlock } from './visual-model.ts'
import { MAX_FENCE_VISUALS, visualFences } from './visual-fences.ts'
import { fileError, fileRootId, fingerprint, locateFile } from './file-storage.ts'
import { stableRead } from './stable-read.ts'
import { StreamFileResponse, fileHeaders } from '../app/file-response.ts'

const artifacts = family<VisualArtifact>('visual-artifact:')
const MAX_BYTES = 8 * 1024 * 1024
const types: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.html': 'text/html', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json' }
export interface VisualScope {
  id: string; owner: string; directory?: string
  /** Only final agent replies may register explicit HTML/file fences. */
  markdownResources?: boolean
  /** Host-confirmed destination of a successfully published temporary chat workspace. */
  publishedDirectory?: string
}
function ownsScope(store: Store, id: string, owner: string): boolean {
  return (store.cluster.groups.get(id)?.owner ?? store.get<{ owner: string }>('master-chat:' + id)?.owner) === owner
}
const inside = (root: string, target: string) => { const path = relative(root, target); return path !== '' && !path.startsWith('..') && !isAbsolute(path) }
function save(store: Store, scope: VisualScope, data: Buffer, name: string, mediaType: string): VisualArtifact {
  if (!data.length || data.length > MAX_BYTES) throw new Error('成果为空或超过 8 MiB。')
  const sha256 = createHash('sha256').update(data).digest('hex'), id = randomUUID()
  const artifact: VisualArtifact = { id, scope_id: scope.id, owner: scope.owner, name: basename(name).replace(/[\x00-\x1f\x7f]/g, '_').slice(0, 200),
    media_type: mediaType, bytes: data.length, sha256, data: data.toString('base64') }
  store.set(artifacts(id), artifact); return artifact
}
export function readArtifact(store: Store, id: string, scopeId: string, owner: string): VisualArtifact {
  const resource = store.get(artifacts(id))
  if (!resource || resource.scope_id !== scopeId || resource.owner !== owner || !ownsScope(store, scopeId, owner))
    throw new ClusterError(404, 'artifact_missing', '成果不存在或不属于当前对话。')
  return resource
}
export function listArtifacts(store: Store, scopeId: string, owner: string): Omit<VisualArtifact, 'data' | 'owner'>[] {
  if (!ownsScope(store, scopeId, owner)) throw new ClusterError(404, 'artifact_missing', '成果不存在或不属于当前对话。')
  return store.keys(artifacts).flatMap(key => {
    const resource = store.get(key)
    if (!resource || resource.scope_id !== scopeId || resource.owner !== owner) return []
    const { data, owner: _owner, ...file } = resource
    return [file]
  })
}
export function purgeVisuals(store: Store, scopeId: string): void {
  for (const key of store.keys(artifacts)) if (store.get(key)?.scope_id === scopeId) store.delete(key)
}
export async function artifactContent(store: Store, id: string, scopeId: string, owner: string, preview: boolean, signal?: AbortSignal): Promise<FileResponse | StreamFileResponse> {
  const resource = readArtifact(store, id, scopeId, owner)
  if (!resource.file) return artifactFile(resource, preview)
  try {
    if (!resource.directory || resource.file.root_id !== fileRootId(resource.directory, 'project')) throw new ClusterError(409, 'verified_read_unavailable', '登记的工作目录不可用。')
    const file = locateFile(resource.directory, resource.file.relative_path), source = await stableRead(file.path, resource, signal)
    resource.file = { ...resource.file, state: 'ready', error_code: undefined }
    try { store.set(artifacts(id), resource) } catch (error) { await source.close(); throw error }
    const headers = fileHeaders(resource.name, resource.media_type, resource.bytes, preview); headers['x-agents-file-version'] = 'registered-unverified'
    return new StreamFileResponse(source.stream, headers, source.close)
  } catch (error) {
    const failure = fileError(error)
    resource.file = { ...resource.file, state: failure.code === 'hash_mismatch' ? 'dirty' : failure.code === 'not_found' ? 'missing' : resource.file.state, error_code: failure.code }
    store.set(artifacts(id), resource); throw failure
  }
}
export function localFile(scope: VisualScope, source: string): { data: Buffer; name: string; mediaType: string; path: string } {
  if (!scope.directory) throw new Error('当前对话没有获准读取本地成果文件。')
  const root = realpathSync(scope.directory), candidate = resolve(root, source)
  if (!inside(root, candidate)) throw new Error('成果路径超出本次执行目录。')
  const target = realpathSync(candidate)
  if (!inside(root, target)) throw new Error('成果路径超出本次执行目录。')
  if (relative(root, target).split(/[\\/]/).some(part => /^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|\.codex|\.agents|\.npmrc|\.pypirc)$/i.test(part)))
    throw new Error('不能将凭据或内部配置登记为成果。')
  const fd = openSync(target, 'r')
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('成果不是普通文件或超过 8 MiB。')
    // Recheck aliases after opening; snapshots never follow future file replacements.
    if (realpathSync(target) !== target) throw new Error('成果路径在读取时发生变化。')
    return { data: readFileSync(fd), name: basename(target), mediaType: types[extname(target).toLowerCase()] ?? 'application/octet-stream', path: relative(root, target) }
  } finally { closeSync(fd) }
}
function imageType(data: Buffer): string | undefined {
  if (data.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' && data.length >= 24) return 'image/png'
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg'
  if (/^GIF8[79]a/.test(data.subarray(0, 6).toString())) return 'image/gif'
  if (data.subarray(0, 4).toString() === 'RIFF' && data.subarray(8, 12).toString() === 'WEBP') return 'image/webp'
  if (/^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(data.toString('utf8'))) return 'image/svg+xml'
}
export function saveImageArtifact(store: Store, scope: VisualScope, data: Buffer, name: string): VisualArtifact {
  if (!scope.owner || !ownsScope(store, scope.id, scope.owner)) throw new ClusterError(404, 'artifact_missing', '图片归档范围无效')
  if (!data.length || data.length > MAX_BYTES) throw new Error('图片为空或超过 8 MiB')
  const declared = types[extname(name).toLowerCase()]
  if (!declared || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(declared)
    || basename(name).length > 200 || imageType(data) !== declared) throw new Error('图片内容与格式不符')
  return save(store, scope, data, name, declared)
}
/** Invalid resources get a visible per-block failure while the model's text remains available. */
export function prepareVisuals(store: Store, scope: VisualScope, input: unknown, text = ''): VisualBlock[] | undefined {
  const parsed: VisualBlock[] = VisualBlocksSchema.parse(input) ?? []
  // Text and charts need no host-side parsing or persisted display data.
  const needsResources = text.includes('![') || (scope.markdownResources && /agents-(?:html|file)/.test(text))
  const resources = !needsResources ? [] : visualFences(text, line => {
    for (const match of line.matchAll(/!\[([^\]]*)\]\(([^\s)]+)\)/g)) {
      if (parsed.length < MAX_FENCE_VISUALS && !parsed.some(block => block.type === 'image' && block.source === match[2])) parsed.push({ type: 'image', source: match[2]!, alt: match[1]!, inline: true })
    }
  })
  if (scope.markdownResources && resources.length && ownsScope(store, scope.id, scope.owner)) {
    for (const block of resources) {
      if (block.type !== 'html' && block.type !== 'file') continue
      const prior = parsed.find(item => block.type === 'html' ? item.type === 'html' && item.code === block.code
        : item.type === 'file' && item.source === block.source && item.name === block.name)
      if (prior) prior.inline = true
      else if (parsed.length < MAX_FENCE_VISUALS) parsed.push({ ...block, inline: true })
    }
  }
  if (!parsed.length) return
  let total = 0
  const snapshot = (data: Buffer, name: string, mediaType: string) => {
    if (total + data.length > 24 * 1024 * 1024) throw new Error('本条成果合计超过 24 MiB。')
    const artifact = save(store, scope, data, name, mediaType)
    total += data.length
    return artifact.id
  }
  return store.atomic(() => parsed.map((block): VisualBlock => {
    try {
      if (block.type === 'chart' && block.series.some(series => series.values.length !== block.labels.length)) throw new Error('图表系列与标签数量不一致。')
      if (block.type === 'html') return { ...block, artifact_id: snapshot(Buffer.from(block.code), block.title + '.html', 'text/html') }
      if (block.type !== 'image' && block.type !== 'file') return block
      if (block.source.startsWith('artifact:')) {
        const artifact = readArtifact(store, block.source.slice(9), scope.id, scope.owner)
        if (block.type === 'image' && !artifact.media_type.startsWith('image/')) throw new Error('所引用成果不是图片。')
        return { ...block, artifact_id: artifact.id }
      }
      if (block.type === 'image' && /^https:\/\//.test(block.source)) {
        const url = new URL(block.source)
        if (url.username || url.password) throw new Error('图片地址不能包含凭据。')
        return block
      }
      if (block.type === 'file' && !/^data:/i.test(block.source)) {
        if (!scope.directory) throw new Error('当前对话没有获准读取本地成果文件。')
        // The private copy disappears after this turn. Never register a different version from the destination.
        const directory = scope.publishedDirectory ?? scope.directory
        const source = scope.publishedDirectory && isAbsolute(block.source) && inside(directory, block.source)
          ? relative(directory, block.source) : block.source
        const file = locateFile(scope.directory, source), metadata = fingerprint(file.path)
        if (scope.publishedDirectory) {
          const published = fingerprint(locateFile(directory, file.relative_path).path)
          if (published.bytes !== metadata.bytes || published.sha256 !== metadata.sha256)
            throw new Error('已写回文件与本次工作区版本不一致，未登记下载。')
        }
        const resource: VisualArtifact = { id: randomUUID(), scope_id: scope.id, owner: scope.owner, name: block.name, media_type: file.media_type, ...metadata, data: '', directory,
          file: { root_id: fileRootId(directory, 'project'), relative_path: file.relative_path, state: 'ready' } }
        store.set(artifacts(resource.id), resource)
        return { ...block, artifact_id: resource.id }
      }
      const inline = /^data:([A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(block.source)
      if (!inline && /^data:/i.test(block.source)) throw new Error('成果编码无效。')
      const file = inline ? { data: Buffer.from(inline[2]!, 'base64'), name: block.type === 'image' ? 'image.' + inline[1]!.split('/')[1]!.replace('svg+xml', 'svg') : block.name, mediaType: inline[1]! }
        : localFile(scope, block.source)
      if (inline && file.data.toString('base64') !== inline[2]) throw new Error('成果编码无效。')
      if (block.type === 'image' && imageType(file.data) !== file.mediaType) throw new Error('图片内容与格式不符。')
      return { ...block, artifact_id: snapshot(file.data, block.type === 'file' ? block.name : file.name, file.mediaType) }
    } catch (error) { return { ...block, error: error instanceof Error ? error.message : '可视化内容无法读取。' } }
  }))
}
export function artifactFile(artifact: VisualArtifact, preview: boolean): FileResponse {
  const html = preview && artifact.media_type === 'text/html'
  const policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox allow-scripts"
  const data = Buffer.from(artifact.data, 'base64')
  // A response header cannot be weakened by meta tags in model-produced HTML.
  return new FileResponse(html ? Buffer.from('<!doctype html><meta charset="utf-8">' + data.toString('utf8')) : data,
    { 'content-type': artifact.media_type + (html ? '; charset=utf-8' : ''), 'content-security-policy': policy,
      'content-disposition': `${preview && (html || artifact.media_type.startsWith('image/')) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(artifact.name)}`,
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' })
}
