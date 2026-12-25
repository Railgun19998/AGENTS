/** Host-owned roots and bounded file inspection. No result bytes are persisted here. */
import { createHash } from 'node:crypto'
import { closeSync, createReadStream, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { basename, extname, isAbsolute, relative, resolve } from 'node:path'
import { ClusterError } from './model.ts'

export type FileState = 'receiving' | 'ready' | 'checking' | 'verified' | 'dirty' | 'missing'
export interface FileLocator { root_id: string; relative_path: string }
export interface FileRoot { id: string; owner: string; directory: string; kind: 'input' | 'project' }
export interface FileMetadata extends FileLocator {
  state: FileState; observed_sha256?: string; error_code?: string
  /** Once invalidated, historical checks cannot be revived by restoring old bytes. */
  invalidated_at?: string
  observed_identity?: string
  object_id?: string
}
const blocked = /^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|\.codex|\.agents|\.npmrc|\.pypirc)$/i
export const fileRootId = (directory: string, kind: FileRoot['kind']) => `${kind}:${createHash('sha256').update(canonical(directory)).digest('hex')}`
export const canonical = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
export function isWithin(root: string, target: string): boolean {
  const path = relative(canonical(root), canonical(target))
  return path === '' || !path.startsWith('..') && !isAbsolute(path)
}
export function normalizeFilePath(path: string): string {
  if (!path || /[\x00-\x1f\x7f:]/.test(path) || /^[\\/]/.test(path)) throw new ClusterError(403, 'denied', '文件路径不在允许范围内。')
  const parts = path.replace(/\\/g, '/').split('/').filter(part => part && part !== '.')
  if (!parts.length || parts.some(part => part === '..' || blocked.test(part) || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new ClusterError(403, 'denied', '文件路径不在允许范围内。')
  return parts.join('/')
}
/** Reject link/junction traversal and aliases before handing a path to any reader. */
export function locateFile(directory: string, source: string): { path: string; relative_path: string; name: string; media_type: string } {
  const root = realpathSync(directory), rel = normalizeFilePath(isAbsolute(source) ? relative(root, source) : source)
  let target = root
  for (const part of rel.split('/')) {
    target = resolve(target, part)
    if (lstatSync(target).isSymbolicLink()) throw new ClusterError(403, 'denied', '文件路径不能经过链接或 junction。')
  }
  const actual = realpathSync(target)
  if (!isWithin(root, actual) || canonical(actual) !== canonical(target)) throw new ClusterError(403, 'denied', '文件路径不在允许范围内。')
  const stat = lstatSync(actual)
  if (!stat.isFile() || stat.nlink !== 1) throw new ClusterError(403, 'denied', '只允许无别名的普通文件。')
  return { path: actual, relative_path: rel, name: basename(actual), media_type: mediaType(actual) }
}
const types: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.html': 'text/html', '.txt': 'text/plain', '.md': 'text/plain', '.csv': 'text/csv', '.json': 'application/json',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }
export const mediaType = (name: string) => types[extname(name).toLowerCase()] ?? 'application/octet-stream'
/** Current-work downloads pin an already checked file descriptor; they carry no acceptance claim. */
export function workingFile(directory: string, source: string) {
  const file = locateFile(directory, source), fd = openSync(file.path, 'r')
  try {
    const opened = fstatSync(fd), current = locateFile(directory, source), actual = lstatSync(current.path)
    if (canonical(file.path) !== canonical(current.path) || opened.dev !== actual.dev || opened.ino !== actual.ino || !opened.isFile() || opened.nlink !== 1)
      throw new ClusterError(409, 'changed_during_read', '文件定位期间发生变化，请重试。')
    return { ...file, stream: createReadStream(file.path, { fd, autoClose: true }) }
  } catch (error) { closeSync(fd); throw error }
}
/** Bounded registration inspection; strict transmission uses stable-read.ts instead. */
export function fingerprint(path: string): { bytes: number; sha256: string } {
  const fd = openSync(path, 'r')
  try {
    const before = fstatSync(fd), hash = createHash('sha256'), buffer = Buffer.allocUnsafe(128 * 1024)
    if (!before.isFile()) throw new ClusterError(403, 'denied', '只允许普通文件。')
    let bytes = 0, size: number
    while ((size = readSync(fd, buffer, 0, buffer.length, null))) { hash.update(buffer.subarray(0, size)); bytes += size }
    const after = fstatSync(fd)
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || bytes !== before.size)
      throw new ClusterError(409, 'changed_during_read', '本次读取期间文件发生变化，请重试。')
    return { bytes, sha256: hash.digest('hex') }
  } finally { closeSync(fd) }
}
export function fileError(error: unknown): ClusterError {
  if (error instanceof ClusterError) return error
  if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return new ClusterError(404, 'not_found', '原路径文件已移除。')
  // libuv may preserve the Windows sharing violation in errno. EACCES alone is not evidence of a lock.
  if ([32, 33].includes(Number((error as { win32Code?: number }).win32Code)) || process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EBUSY') return new ClusterError(409, 'file_locked', '文件被其他程序占用，请关闭对应编辑或占用后重试。')
  if ((error as Error).name === 'AbortError') return new ClusterError(409, 'cancelled', '本次读取已取消。')
  return new ClusterError(403, 'denied', '文件无法读取或不在允许范围内。')
}
export const fileIdentity = (path: string): string => {
  const stat = lstatSync(path)
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
}
/** Object identity is deliberately independent of timestamps that a metadata-only touch can change. */
export const fileObjectId = (path: string): string => {
  const stat = lstatSync(path, { bigint: true })
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}
