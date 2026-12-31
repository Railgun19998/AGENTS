/** Filesystem side of an isolated checkout. No symlink traversal or shared writable inode. */
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync, type BigIntStats } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { canonical, fileObjectId, isWithin } from './file-storage.ts'
import { projectDirectory } from './paths.ts'
import { ClusterError } from './model.ts'
import { isVerificationReportPath, VERIFICATION_REPORTS_DIR } from './verification-directory.ts'
import { denied, secret } from './workspace-inputs.ts'

export { unsafeWorkspaceName, workspacePath } from './workspace-inputs.ts'

export interface WorkspaceEntry {
  kind: 'directory' | 'file'
  objectId: string
  sha256: string
  bytes: number
  mode: number
}
export type WorkspaceManifest = Record<string, WorkspaceEntry>
/** Scoped to one synchronous publication. Never persisted or used for final proof. */
export type WorkspaceScanCache = Map<string, { stat: BigIntStats; entry: WorkspaceEntry }>
export interface WorkspaceOptions {
  inputPaths?: string[]
}
export const workspaceObjectId = fileObjectId
export const workspaceSha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
export const changedWorkspace = () => new ClusterError(409, 'workspace_changed', '工作区、输入或上级目录已改变，请重新核验。')
export const workspaceLimit = (reason = '工作区项数、磁盘空间或文件预算不足。') =>
  new ClusterError(409, 'workspace_limit', reason)
/** Neither a new workspace nor a Git grant may silently follow a redirected project. */
export function workspaceRoot(path: string, git = false) {
  if (!isAbsolute(path) || /^[/\\]{2}/.test(path)) throw denied()
  const root = realpathSync.native(path)
  if (canonical(root) !== canonical(path) || !lstatSync(root).isDirectory() || dirname(root) === root ||
      [homedir(), dirname(homedir()), tmpdir(), ...['Desktop', 'Documents', 'Downloads', 'Pictures', 'Music', 'Videos',
        'OneDrive', 'AppData', '.cache'].map(name => join(homedir(), name)), process.env.OneDrive].some(item => item && canonical(item) === canonical(root)) ||
      /^(?:\.cache|cache|node_modules|appdata|\.local-cluster|\.git|\.pnpm-store)$/i.test(basename(root)) ||
      process.platform === 'win32' && !projectDirectory(root) && (git || !isWithin(tmpdir(), root))) throw denied()
  return canonical(root)
}

function identity(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}
function sameFile(a: BigIntStats, b: BigIntStats) {
  return identity(a) === identity(b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs &&
    a.mode === b.mode && b.isFile() && b.nlink === 1n
}
export function checkedWorkspaceFile(path: string, maxBytes: number) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n || canonical(realpathSync.native(path)) !== canonical(path)) throw denied()
  if (stat.size > maxBytes) throw workspaceLimit()
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!sameFile(stat, fstatSync(fd, { bigint: true }))) throw changedWorkspace()
    const data = Buffer.alloc(Number(stat.size))
    let cursor = 0
    while (cursor < data.length) {
      const bytes = readSync(fd, data, cursor, data.length - cursor, cursor)
      if (!bytes) throw changedWorkspace()
      cursor += bytes
    }
    if (!sameFile(stat, fstatSync(fd, { bigint: true })) || !sameFile(stat, lstatSync(path, { bigint: true })) ||
        canonical(realpathSync.native(path)) !== canonical(path)) throw changedWorkspace()
    return { data, stat, sensitive: secret.test(data.toString('latin1')) || (data.includes(0) && secret.test(data.toString('utf16le'))) }
  } finally { closeSync(fd) }
}
export function checkedDirectory(path: string, id?: string) {
  if (!lstatSync(path).isDirectory() || canonical(realpathSync.native(path)) !== canonical(path)) throw changedWorkspace()
  const result = workspaceObjectId(path)
  if (id && result !== id) throw changedWorkspace()
  return result
}

/** The verification archive belongs to the host, outside the execution tree. */
export function projectRootEntries(root: string) {
  return readdirSync(root).filter(name => {
    if (!isVerificationReportPath(name)) return true
    if (name !== VERIFICATION_REPORTS_DIR) throw denied()
    checkedDirectory(join(root, name))
    return false
  })
}

export function workspaceDigest(manifest: WorkspaceManifest, objects = true) {
  return workspaceSha(JSON.stringify(Object.keys(manifest).sort().map(path => {
    const entry = manifest[path]!
    return [path, entry.kind, entry.bytes, entry.mode, entry.sha256, objects ? entry.objectId : '']
  })))
}
