/** Programmatic file observations, independent of model reports and formal delivery artifacts. */
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, watch, type FSWatcher } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import type { Store } from '../app/store.ts'
import type { NativeSession } from '../executor/adapters/native-session.ts'
import type { Conversation } from './conversations.ts'
import { ClusterError } from './model.ts'
import { projectDirectory } from './paths.ts'
import { TaskDelivery } from './delivery.ts'
import { manifestArtifactIds } from './delivery-model.ts'
import { canonical, normalizeFilePath } from './file-storage.ts'

export interface FileChange {
  path: string; kind: 'added' | 'modified' | 'deleted' | 'registered'; bytes: number
  added?: number; removed?: number; diff?: string; diff_truncated?: boolean
  artifact?: { task_id: string; id: string; name: string }
}
export interface FileChangeSummary {
  scope_id: string; files: FileChange[]; partial: boolean; updated_at?: string; reply_id?: string
  /** Attempt-local hints only. A tool path alone does not prove a successful write. */
  verification?: { hints: string[]; unreadable: string[] }
}
interface Version { hash: string; bytes: number; text?: string }
interface Meta { mtimeNs: bigint; ctimeNs: bigint; size: number }
interface Saved {
  owner: string; directory: string; base: Record<string, Version | null>; last?: Record<string, Version>; files: Record<string, FileChange>
  partial: boolean; updated_at: string
}
const prefix = 'cluster-file-changes:'
/** Historical verifier reports were not delivery artifacts. Read the observer's
 * actual last version, never a model summary or the UI's truncated diff. */
export function observedAdditions(store: Pick<Store, 'get'>, scope: string, owner: string, root: string) {
  const saved = store.get<Saved>(prefix + scope)
  return (path: string) => {
    if (saved?.owner !== owner || canonical(saved.directory) !== canonical(root) ||
        saved.base[path] !== null || saved.files[path]?.kind !== 'added') return
    return saved.last?.[path]
  }
}
const snapshots = 'cluster-file-change-snapshot:'
interface ReplySnapshot extends FileChangeSummary { owner: string; directory?: string }
const snapshotKey = (id: string, reply: string) => snapshots + id + ':' + encodeURIComponent(reply)
const ignored = /^(?:\.git|\.env(?:\..*)?|\.ssh|\.aws|\.codex|\.agents|\.npmrc|\.pypirc|node_modules|\.pnpm-store|\.local-cluster|\.venv|venv|__pycache__)$/i
// Large generated trees are observed through native file-tool paths instead of recursive enumeration.
const generated = /^(?:\.cache|\.artifacts|\.next|\.nuxt|dist|build|out|lib|target|coverage|vendor)$/i
const MAX_FILES = 2500, MAX_TRACKED = 256, TEXT_DIFF_LIMIT = 65536, GITIGNORE_MAX_BYTES = 256 * 1024
const inside = (root: string, path: string) => { const part = relative(root, path); return part !== '..' && !part.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) && !isAbsolute(part) }
const READONLY_TOOLS = new Set([
  'read', 'readfile', 'viewfile', 'viewfileoutline', 'viewcodeitem', 'glob', 'grep', 'grepsearch',
  'listdir', 'listdirectory', 'ls', 'search', 'searchfiles', 'findbyname', 'documentread',
  'readurl', 'websearch', 'searchweb', 'webfetch', 'think', 'finish', 'structuredoutput',
  'notebookread', 'tasklist', 'taskget', 'askuserquestion',
])
const isReadOnlyTool = (name: string) => READONLY_TOOLS.has(name.toLowerCase().replace(/[^a-z0-9]/g, ''))
const LIFECYCLE_EVENTS = new Set(['session.started', 'session.turn', 'session.permissions', 'session.tool_policy', 'session.diagnostic', 'native.result', 'turn/completed', 'permission.rejected', 'report.format_correction'])
const NON_MUTATING_ITEMS = new Set(['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction', 'webSearch'])
const READONLY_KINDS = new Set(['read', 'search', 'think', 'fetch'])

function isMutationEvent(type: string, data: Record<string, unknown>): boolean {
  if (LIFECYCLE_EVENTS.has(type)) return false
  if (type === 'tool.approval') {
    const method = String(data.method ?? '')
    return method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval'
  }
  if (type === 'item/started' || type === 'item/completed') {
    const item = data.item as { type?: string; changes?: unknown[] } | undefined
    if (Array.isArray(item?.changes) && item.changes.length > 0) return true
    const itemType = String(item?.type ?? '')
    return !itemType || !NON_MUTATING_ITEMS.has(itemType)
  }
  if (type === 'native.tool' || type === 'tool.call') {
    if (typeof data.kind === 'string' && data.kind) return !READONLY_KINDS.has(data.kind.toLowerCase())
    if (typeof data.method === 'string' && data.method)
      return data.method === 'item/commandExecution/requestApproval' || data.method === 'item/fileChange/requestApproval'
    const content = (data.message as { content?: { type?: string; name?: string }[] } | undefined)?.content
    if (Array.isArray(content)) {
      const uses = content.filter(block => block.type === 'tool_use')
      return uses.some(block => !isReadOnlyTool(String(block.name ?? '')))
    }
    const name = data.name ?? data.tool ?? data.title
    if (typeof name === 'string' && name) return !isReadOnlyTool(name)
    return true
  }
  return false
}

function globBody(pattern: string): string {
  let out = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (ch === '\\' && i + 1 < pattern.length) {
      out += pattern[++i]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    } else if (ch === '*') {
      if (pattern[i + 1] === '*') {
        const before = i === 0 || pattern[i - 1] === '/'
        const after = i + 2 === pattern.length || pattern[i + 2] === '/'
        if (before && after && pattern[i + 2] === '/') { out += '(?:.*/)?'; i += 2 }
        else { out += '.*'; i += 1 }
      } else out += '[^/]*'
    } else if (ch === '?') {
      out += '[^/]'
    } else if (ch === '[') {
      let end = i + 1
      if (end < pattern.length && (pattern[end] === '!' || pattern[end] === '^')) end++
      if (end < pattern.length && pattern[end] === ']') end++
      while (end < pattern.length && pattern[end] !== ']') end++
      if (end < pattern.length) {
        const inner = pattern.slice(i + 1, end)
        out += '[' + (inner.startsWith('!') ? '^' + inner.slice(1) : inner) + ']'
        i = end
      } else out += '\\['
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  return out
}

function loadGitignore(root: string): (relPath: string, isDir: boolean) => boolean {
  const rules: { regex: RegExp; negated: boolean; dirOnly: boolean }[] = []
  try {
    const file = join(root, '.gitignore')
    const stat = lstatSync(file)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > GITIGNORE_MAX_BYTES) return () => false
    const flags = process.platform === 'win32' ? 'i' : ''
    for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
      let line = raw.replace(/(?<!\\) +$/, '')
      if (!line || line.startsWith('#')) continue
      let negated = false
      if (line.startsWith('!')) { negated = true; line = line.slice(1) }
      else if (line.startsWith('\\#') || line.startsWith('\\!')) line = line.slice(1)
      if (!line) continue
      const dirOnly = line.endsWith('/')
      if (dirOnly) line = line.replace(/\/+$/, '')
      if (!line) continue
      const leadingSlash = line.startsWith('/')
      if (leadingSlash) line = line.slice(1)
      const anchored = leadingSlash || line.includes('/')
      const body = globBody(line)
      rules.push({ regex: new RegExp((anchored ? '^' : '(?:^|/)') + body + '$', flags), negated, dirOnly })
    }
  } catch { /* No root .gitignore or unreadable; proceed with default ignore lists. */ }
  if (!rules.length) return () => false
  return (relPath: string, isDir: boolean) => {
    let matched = false
    for (const rule of rules) {
      if (rule.dirOnly && !isDir) continue
      if (rule.regex.test(relPath)) matched = !rule.negated
    }
    return matched
  }
}
function ownerOf(store: Store, id: string): string | undefined {
  const task = store.cluster.groups.get(id)
  if (task && !task.deleted_at) return task.owner
  return store.get<Conversation>('master-chat:' + id)?.owner
}
function publicSummary(summary: FileChangeSummary, details: boolean): FileChangeSummary {
  return { scope_id: summary.scope_id, reply_id: summary.reply_id, partial: summary.partial, updated_at: summary.updated_at,
    files: summary.files.map(file => { if (details) return file; const { diff, diff_truncated, ...metadata } = file; return metadata }) }
}
export function fileChanges(store: Store, id: string, owner: string, details = true, reply?: string): FileChangeSummary {
  if (ownerOf(store, id) !== owner) throw new ClusterError(404, 'file_changes_missing', '文件变更不属于当前对话。')
  if (reply !== undefined) {
    const value = store.get<ReplySnapshot>(snapshotKey(id, reply))
    if (!value || value.owner !== owner || value.scope_id !== id || value.reply_id !== reply)
      throw new ClusterError(404, 'file_changes_missing', '这条答复的文件汇总不存在或不属于当前对话。')
    return publicSummary(value, details)
  }
  const chat = store.get<Conversation>('master-chat:' + id)
  const ids = [...new Set([chat?.history_task_id, id].filter((value): value is string => !!value))]
  const files = new Map<string, FileChange>()
  let partial = false, updated_at: string | undefined
  for (const scope of ids) {
    const value = store.get<Saved>(prefix + scope)
    if (!value || value.owner !== owner || ownerOf(store, scope) !== owner) continue
    for (const file of Object.values(value.files)) files.set(file.path, file)
    partial ||= value.partial
    if (!updated_at || value.updated_at > updated_at) updated_at = value.updated_at
  }
  // Reused or inline formal results also have an entry, without pretending they changed on disk.
  const taskId = chat?.task_id ?? chat?.history_task_id ?? id
  if (ownerOf(store, taskId) === owner) {
    const delivery = store.cluster.deliveries.get(taskId)
    const current = new Map<string, NonNullable<typeof delivery>['artifacts'][number]>()
    for (const artifact of delivery?.artifacts ?? []) {
      if (delivery?.manifest && !manifestArtifactIds(delivery.manifest).includes(artifact.id)) continue
      current.set(artifact.path ?? artifact.source_key ?? `report:${artifact.ticket_id}`, artifact)
    }
    for (const artifact of current.values()) {
      const path = artifact.path?.replaceAll('\\', '/') ?? artifact.name
      const observed = files.get(path)
      files.set(path, { ...observed ?? { path, kind: 'registered', bytes: artifact.bytes }, artifact: { task_id: taskId, id: artifact.id, name: artifact.name } })
    }
  }
  return publicSummary({ scope_id: id, files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)), partial, updated_at }, details)
}
/** A reply owns an immutable file list; later messages and replans never move or overwrite it. */
export function bindFileChanges(store: Store, id: string, owner: string, reply: string, summary = fileChanges(store, id, owner)): string | undefined {
  if (ownerOf(store, id) !== owner || summary.scope_id !== id) throw new ClusterError(404, 'file_changes_missing', '文件汇总不属于当前对话。')
  const key = snapshotKey(id, reply)
  const saved = store.get<ReplySnapshot>(key)
  if (saved) return saved.owner === owner ? reply : undefined
  if (!summary.files.length && !summary.partial) return
  store.set(key, { ...summary, reply_id: reply, owner, directory: store.get<Saved>(prefix + id)?.directory } satisfies ReplySnapshot)
  return reply
}
export function purgeFileChanges(store: Store, id: string): void {
  store.delete(prefix + id)
  for (const key of store.keys(snapshots + id + ':')) store.delete(key)
}
/** Reuse the existing local-link reader for an observed, owner-bound chat workspace. */
export function observedFileDirectory(store: Store, id: string, owner: string, reply?: string, path?: string): string | undefined {
  if (reply !== undefined) {
    const saved = store.get<ReplySnapshot>(snapshotKey(id, reply))
    if (ownerOf(store, id) !== owner || saved?.owner !== owner || !saved.files.some(file => file.path === path))
      throw new ClusterError(404, 'file_changes_missing', '文件不属于这条答复的汇总。')
    return saved.directory
  }
  const saved = store.get<Saved>(prefix + id)
  return ownerOf(store, id) === owner && saved?.owner === owner ? saved.directory : undefined
}

const lines = (text: string) => text === '' ? [] : text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
/** Bounded exact line comparison; oversized or uncaptured comparisons have no invented line counts. */
function difference(kind: 'added' | 'modified' | 'deleted', path: string, before: Version | undefined, after: Version | undefined): Pick<FileChange, 'added' | 'removed' | 'diff' | 'diff_truncated'> {
  if (kind === 'modified' && (!before || before.text === undefined || !after || after.text === undefined)) return {}
  if (kind === 'deleted' && (!before || before.text === undefined)) return {}
  if (kind === 'added' && (!after || after.text === undefined)) return {}
  const a = lines(before?.text ?? ''), b = lines(after?.text ?? '')
  let start = 0, end = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++
  const left = a.slice(start, a.length - end), right = b.slice(start, b.length - end)
  if ((left.length + 1) * (right.length + 1) > 1_000_000) return {}
  const width = right.length + 1, table = new Uint32Array((left.length + 1) * width)
  for (let i = left.length - 1; i >= 0; i--) for (let j = right.length - 1; j >= 0; j--)
    table[i * width + j] = left[i] === right[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!)
  const context = Math.min(start, 3), tail = Math.min(end, 3)
  const output = [`--- ${before ? 'a/' + path : '/dev/null'}`, `+++ ${after ? 'b/' + path : '/dev/null'}`,
    `@@ -${a.length ? start - context + 1 : 0},${context + left.length + tail} +${b.length ? start - context + 1 : 0},${context + right.length + tail} @@`,
    ...a.slice(start - context, start).map(line => ' ' + line)]
  let i = 0, j = 0, added = 0, removed = 0
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && left[i] === right[j]) { output.push(' ' + left[i++]); j++ }
    else if (j < right.length && (i === left.length || table[i * width + j + 1]! > table[(i + 1) * width + j]!)) { output.push('+' + right[j++]); added++ }
    else { output.push('-' + left[i++]); removed++ }
  }
  output.push(...a.slice(a.length - end, a.length - end + tail).map(line => ' ' + line))
  const diff = output.join('\n')
  return { added, removed, diff: diff.slice(0, 64000), ...(diff.length > 64000 ? { diff_truncated: true } : {}) }
}

/** Observe only the selected project; never initialize Git or read credential trees or aliases. */
export function observeFileChanges(store: Store, id: string, owner: string, session: Pick<NativeSession, 'directory' | 'environment'>,
  ignore_paths: ReadonlySet<string> = new Set(), verify = false): { event(type: string, data: Record<string, unknown>): void; finish(): FileChangeSummary | undefined } {
  const noop = { event() {}, finish(): undefined { return undefined } }
  if (!verify && session.environment?.kind === 'docker') return noop
  let root: string
  try {
    root = realpathSync(session.directory)
    if (process.platform === 'win32' && !projectDirectory(root) || relative(root, resolve(session.directory)) !== '') return noop
  } catch { return noop }
  let limited = false, finished = false, sawLifecycle = false, sawMutation = false
  let completed: FileChangeSummary | undefined
  const hints = new Set<string>(), unreadable = new Set<string>(), beforeVersions = new Map<string, Version>()
  const markUnreadable = (path: string) => {
    limited = true
    if (verify && unreadable.size < MAX_TRACKED) unreadable.add(path || '.')
  }
  const database = resolve(store.path)
  // Consult the live set on both scans and on tool hints, including newly started peers.
  const scratch = (path: string) => {
    for (const dir of ignore_paths) if (inside(resolve(root, dir), resolve(root, path))) return true
    return false
  }
  const internal = (path: string) => [database, database + '-wal', database + '-shm'].some(file => relative(file, resolve(root, path)) === '')
  const gitignored = loadGitignore(root)
  const safePath = (relPath: string): string | undefined => {
    try {
      if (!relPath || internal(relPath) || realpathSync(root) !== root) return
      const parts = relPath.replaceAll('\\', '/').split('/').filter(Boolean)
      if (!parts.length || parts.some(part => part === '.' || part === '..' || ignored.test(part))) return
      let current = root
      for (const part of parts) {
        current = resolve(current, part)
        if (lstatSync(current).isSymbolicLink()) return
      }
      const actual = realpathSync(current)
      if (!inside(root, actual) || canonical(actual) !== canonical(current)) return
      return actual
    } catch { return }
  }
  const statMeta = (relPath: string): Meta | undefined => {
    const actual = safePath(relPath)
    if (!actual) return
    try {
      const stat = lstatSync(actual, { bigint: true })
      if (stat.isSymbolicLink() || !stat.isFile()) return
      return { mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: Number(stat.size) }
    } catch { return }
  }
  const readVersion = (relPath: string): Version | undefined => {
    const actual = safePath(relPath)
    if (!actual) return
    try {
      const fd = openSync(actual, 'r')
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.nlink !== 1 || realpathSync(actual) !== actual) return
        const hash = createHash('sha256')
        const buf = Buffer.allocUnsafe(128 * 1024)
        const chunks: Buffer[] | undefined = stat.size <= TEXT_DIFF_LIMIT ? [] : undefined
        let bytes = 0, n: number
        while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) {
          const slice = buf.subarray(0, n)
          hash.update(slice)
          bytes += n
          if (chunks && bytes <= TEXT_DIFF_LIMIT) chunks.push(Buffer.from(slice))
        }
        const end = fstatSync(fd), located = lstatSync(actual)
        if (end.size !== bytes || end.size !== stat.size || end.ctimeMs !== stat.ctimeMs || end.mtimeMs !== stat.mtimeMs ||
          located.isSymbolicLink() || located.dev !== stat.dev || located.ino !== stat.ino || located.nlink !== 1) return
        let text: string | undefined
        if (chunks && bytes <= TEXT_DIFF_LIMIT) {
          const full = Buffer.concat(chunks, bytes)
          if (!full.includes(0)) {
            const decoded = full.toString('utf8')
            if (Buffer.from(decoded).equals(full)) text = decoded
          }
        }
        return { hash: hash.digest('hex'), bytes, ...(text !== undefined ? { text } : {}) }
      } finally { closeSync(fd) }
    } catch { return }
  }
  const scanMeta = () => {
    const files = new Map<string, Meta>(), unknown = new Set<string>()
    let count = 0
    const walk = (directory: string) => {
      let entries
      try { if (!inside(root, realpathSync(directory))) return; entries = readdirSync(directory, { withFileTypes: true }) }
      catch { markUnreadable(relative(root, directory).replaceAll('\\', '/')); return }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || ignored.test(entry.name)) continue
        const full = resolve(directory, entry.name)
        if (scratch(full)) continue
        if (!verify && ++count > MAX_FILES) { limited = true; return }
        const path = relative(root, full).replaceAll('\\', '/')
        if (internal(path)) continue
        if (entry.isDirectory()) {
          if (!generated.test(entry.name) && !gitignored(path, true)) walk(full)
          continue
        }
        if (!entry.isFile() || gitignored(path, false)) continue
        try {
          const stat = lstatSync(full, { bigint: true })
          if (stat.isSymbolicLink() || !stat.isFile()) continue
          files.set(path, { mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: Number(stat.size) })
        } catch { unknown.add(path); markUnreadable(path) }
      }
    }
    walk(root)
    return { files, unknown }
  }
  const before = scanMeta()
  return {
    event(type, data) {
      if (finished) return
      sawLifecycle = true
      const mutating = isMutationEvent(type, data)
      if (!mutating) return
      sawMutation = true
      const item = data.item as { changes?: { path?: string }[] } | undefined
      const content = (data.message as { content?: { type?: string; input?: { file_path?: string; path?: string; TargetFile?: string; AbsolutePath?: string; target_path?: string; destination?: string } }[] } | undefined)?.content
      const args = (data.arguments ?? data.rawInput) as { file_path?: string; path?: string; TargetFile?: string; AbsolutePath?: string; target_path?: string; destination?: string } | undefined
      const paths = [...(item?.changes ?? []).map(change => change.path),
        ...(Array.isArray(content) ? content.filter(block => block.type === 'tool_use').map(block => block.input?.file_path ?? block.input?.path ?? block.input?.TargetFile ?? block.input?.AbsolutePath ?? block.input?.target_path ?? block.input?.destination) : []),
        ...(Array.isArray(data.locations) ? data.locations.map(location => (location as { path?: string }).path) : []),
        args?.file_path ?? args?.path ?? args?.TargetFile ?? args?.AbsolutePath ?? args?.target_path ?? args?.destination]
      for (const value of paths) {
        if (typeof value !== 'string' || !inside(root, resolve(root, value))) continue
        const path = relative(root, resolve(root, value)).replaceAll('\\', '/')
        if (!path || scratch(path) || path.split('/').some(part => ignored.test(part)) || hints.has(path)) continue
        if (hints.size >= MAX_TRACKED) { limited = true; break }
        hints.add(path)
        // Capture pre-execution version on demand so edited/deleted files still produce exact diffs.
        if (['item/started', 'native.tool', 'tool.call'].includes(type)) {
          if (!before.files.has(path)) {
            const meta = statMeta(path)
            if (meta) before.files.set(path, meta)
          }
          if (!beforeVersions.has(path)) {
            const version = readVersion(path)
            if (version) beforeVersions.set(path, version)
          }
        }
      }
    },
    finish() {
      if (finished) return completed
      finished = true
      if (ownerOf(store, id) !== owner) return
      if (!verify && sawLifecycle && !sawMutation) {
        completed = { scope_id: id, files: [], partial: false, updated_at: new Date().toISOString() }
        return completed
      }
      const after = scanMeta()
      for (const path of hints) {
        if (after.files.has(path)) continue
        const meta = statMeta(path)
        if (meta) after.files.set(path, meta)
      }
      const previous = store.get<Saved>(prefix + id)
      const value: Saved = previous?.directory === root && previous.owner === owner
        ? { ...previous, last: previous.last ?? {} }
        : { owner, directory: root, base: {}, last: {}, files: {}, partial: false, updated_at: '' }
      const changed: FileChange[] = []
      let retained = Object.keys(value.base).length
      for (const path of new Set([...before.files.keys(), ...after.files.keys(), ...hints])) {
        if (scratch(path)) continue
        const oldMeta = before.files.get(path), newMeta = after.files.get(path)
        if (!oldMeta && !newMeta) continue
        if (before.unknown.has(path) || after.unknown.has(path) || !verify && limited && (!oldMeta || !newMeta) && !hints.has(path)) continue
        const metaSame = !!oldMeta && !!newMeta && oldMeta.mtimeNs === newMeta.mtimeNs && oldMeta.ctimeNs === newMeta.ctimeNs && oldMeta.size === newMeta.size
        if (metaSame && (verify || !hints.has(path) && !Object.hasOwn(value.files, path))) continue
        const current = newMeta ? readVersion(path) : undefined
        if (newMeta && !current) { markUnreadable(path); continue }
        const oldVersion = verify ? undefined : beforeVersions.get(path) ?? (value.last && Object.hasOwn(value.last, path) ? value.last[path] : undefined)
        if (oldMeta && newMeta && oldVersion && oldVersion.hash === current?.hash) continue
        if (metaSame && !oldVersion) continue
        const kind = !oldMeta ? 'added' : !newMeta ? 'deleted' : 'modified'
        if (changed.length < MAX_TRACKED) changed.push({ path, kind, bytes: current?.bytes ?? 0, ...difference(kind, path, oldVersion, current) })
        else limited = true
        if (!Object.hasOwn(value.base, path)) {
          // The cumulative display may be full even when this entire attempt fits.
          // Keep scanning the attempt and updating any baselines we already hold.
          if (retained >= MAX_TRACKED) { value.partial = true; continue }
          retained++
          Object.defineProperty(value.base, path, { value: oldVersion ?? (oldMeta ? { hash: '', bytes: oldMeta.size } : null), enumerable: true, writable: true, configurable: true })
        }
        if (current) Object.defineProperty(value.last!, path, { value: current, enumerable: true, writable: true, configurable: true })
        else if (Object.hasOwn(value.last!, path)) delete value.last![path]
        const base = Object.hasOwn(value.base, path) ? value.base[path] ?? undefined : undefined
        if (!base && !current || base?.hash && current && base.hash === current.hash) { delete value.files[path]; continue }
        const netKind = !base ? 'added' : !current ? 'deleted' : 'modified'
        Object.defineProperty(value.files, path, { value: { path, kind: netKind, bytes: current?.bytes ?? 0, ...difference(netKind, path, base?.hash ? base : undefined, current) }, enumerable: true, writable: true, configurable: true })
      }
      value.partial ||= limited; value.updated_at = new Date().toISOString()
      if (Object.keys(value.files).length || value.partial || previous) store.set(prefix + id, value)
      completed = { scope_id: id, files: changed.sort((a, b) => a.path.localeCompare(b.path)), partial: limited, updated_at: value.updated_at }
      if (verify) completed.verification = { hints: [...hints], unreadable: [...unreadable] }
      return completed
    },
  }
}

/** Observe registered project files, including after completion. A lost event is covered by detail/boundary checks. */
export function observeDeliveryFiles(store: Store) {
  const watchers = new Map<string, FSWatcher>(), pending = new Map<string, ReturnType<typeof setTimeout>>()
  let closed = false
  const delivery = new TaskDelivery(store, () => new Date().toISOString())
  const sync = () => {
    if (closed) return
    const roots = new Set<string>()
    for (const group of store.cluster.groups.list()) {
      if (group.deleted_at || !delivery.candidates(group.id).some(file => file.file)) continue
      const envelope = group.envelope_id && store.cluster.envelopes.get(group.envelope_id)
      if (!envelope) continue
      const root = canonical(envelope.working_directory); roots.add(root)
      if (watchers.has(root)) continue
      try {
        const watcher = watch(root, { recursive: true, persistent: false }, (_type, name) => {
          if (closed || !name) return
          let path: string
          try { path = normalizeFilePath(String(name)) } catch { return }
          for (const task of store.cluster.groups.list()) {
            const scope = task.envelope_id && store.cluster.envelopes.get(task.envelope_id)
            if (task.deleted_at || !scope || canonical(scope.working_directory) !== root) continue
            try { if (!store.atomic(() => delivery.checking(task.id, [path]))) continue } catch { continue }
            if (pending.has(task.id)) clearTimeout(pending.get(task.id))
            pending.set(task.id, setTimeout(() => {
              pending.delete(task.id)
              if (!closed) store.atomic(() => delivery.refresh(task.id))
            }, 100))
          }
        })
        watcher.on('error', () => { watcher.close(); watchers.delete(root) })
        watchers.set(root, watcher)
      } catch { /* Root unavailable: panel and strict boundary checks still report it. */ }
    }
    for (const [root, watcher] of watchers) if (!roots.has(root)) { watcher.close(); watchers.delete(root) }
  }
  sync()
  return { sync, close() { closed = true; for (const timer of pending.values()) clearTimeout(timer); for (const watcher of watchers.values()) watcher.close(); pending.clear(); watchers.clear() } }
}
