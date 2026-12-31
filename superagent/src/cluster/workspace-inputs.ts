import { normalizeFilePath } from './file-storage.ts'
import { ClusterError } from './model.ts'
import { isVerificationReportPath } from './verification-directory.ts'

export const denied = () => new ClusterError(403, 'workspace_scope', '工作区含未获准的路径、别名、敏感数据或仓库边界。')
const restricted = /^(?:\.git|\.hg|\.svn|\.local-cluster|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.config|\.codex|\.agents|\.claude|\.gemini|\.idea|\.vscode|\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.gitconfig|\.git-credentials|\.mcp\.json|\.DS_Store|\.github-upload|\.artifacts|private|keys|(?:.*[._-])?(?:secrets?|credentials?|passwords?|cookies?|id_rsa|id_ed25519|api[._-]?keys?)(?:[._-].*)?|.*\.(?:pem|key|pfx|p12|keystore|kdbx|db|sqlite3?|mdb)(?:-wal|-shm|-journal)?)$/i
// Project bytes cannot be logged on denial, even when a match is an example.
export const secret = /-----BEGIN [^-]{0,80}(?:PRIVATE KEY|CERTIFICATE)-----|\b(?:sk-[a-zA-Z0-9_-]{16,}|AKIA[A-Z0-9]{16}|gh[pousr]_[a-zA-Z0-9]{20,})\b|\bBearer\s+[a-zA-Z0-9._~+/-]{8,}|(?:password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key)["']?\s*[:=]\s*(?:["'][^"'$\r\n]+["']|[\w+./-]{6,})|https?:\/\/[^\s/@]+:[^\s/@]+@/i
export const unsafeWorkspaceName = (name: string) => restricted.test(name) || secret.test(name)

export function sensitiveWorkspaceBytes(name: string, data: Buffer): boolean {
  if (data.includes(0) && secret.test(data.toString('utf16le'))) return true
  const text = data.toString('utf8')
  // A lookup expression contains a reference. Keep scanning its arguments and
  // the rest of the line for embedded credentials.
  return secret.test(/\.(?:py|kts?|gradle|[cm]?[jt]sx?)$/i.test(name) ?
    text.replace(/(?:password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key)\s*=\s*(?=(?:[a-z_]\w*\.)*(?:getValue|getenv|local_key|getProperty)\s*\()/gi, '') : text)
}
export function workspacePath(path: string) {
  if (path === '.') return path
  const value = normalizeFilePath(path)
  if (isVerificationReportPath(value) || value.split('/').some(unsafeWorkspaceName)) throw denied()
  return value
}

const key = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name
// A named deliverable beneath build/ or dist/ is more specific than a
// selection of its source module. Keep this distinction in the approved list.
export const outputDirectory = /^(?:build|dist|target|coverage)$/i
function covered(roots: Set<string>, name: string) {
  for (;;) {
    if (roots.has(name)) return true
    const slash = name.lastIndexOf('/')
    if (outputDirectory.test(name.slice(slash + 1))) return false
    if (slash < 0) return roots.has('.')
    name = name.slice(0, slash)
  }
}

/** Literal project-relative paths only. Validate every entry even if a parent
 * or "." already covers it. Keep the spelling used by Git and the filesystem. */
export function normalizeWorkspaceInputs(paths: readonly string[]): string[] {
  if (!Array.isArray(paths) || !paths.length) throw denied()
  const selected = new Set<string>(), result: string[] = []
  const sorted = paths.map(path => {
    if (typeof path !== 'string' || path.length > 2048 || /[<>*?"|]/.test(path)) throw denied()
    return workspacePath(path)
  }).sort((a,b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))
  for (const path of sorted) {
    const name = key(path)
    if (covered(selected, name)) continue
    selected.add(name)
    result.push(path)
  }
  return result.sort()
}

export function sameWorkspaceInputs(a?: readonly string[], b?: readonly string[]) {
  return JSON.stringify(normalizeWorkspaceInputs(a ?? ['.'])) === JSON.stringify(normalizeWorkspaceInputs(b ?? ['.']))
}

/** Descend through a selected path's parents, never through their other children. */
export function workspaceSelection(paths?: readonly string[]) {
  if (!paths) return
  const selected = new Set(normalizeWorkspaceInputs(paths).map(key))
  if (selected.has('.') && selected.size === 1) return
  const parents = new Set<string>()
  for (const name of selected)
    for (let i = name.indexOf('/'); i !== -1; i = name.indexOf('/', i + 1)) parents.add(name.slice(0, i))
  // Match generated directories the same way during checkout, Git index
  // preparation, change observation and the final membership check.
  const include = (path: string) => parents.has(key(path)) || covered(selected, key(path))
  return Object.assign(include, {
    ancestorOnly: (path: string) => parents.has(key(path)) && !covered(selected, key(path)),
    names: (path: string) => selected.has(key(path)) || parents.has(key(path)),
  })
}

