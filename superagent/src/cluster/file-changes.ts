/** Programmatic file observations, independent of model reports and formal delivery artifacts. */
import { createHash } from 'node:crypto'
import { readdirSync, realpathSync, watch, type FSWatcher } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import type { Store } from '../app/store.ts'
import type { NativeSession } from '../executor/adapters/native-session.ts'
import type { Conversation } from './conversations.ts'
import { ClusterError } from './model.ts'
import { projectDirectory } from './paths.ts'
import { localFile } from './visuals.ts'
import { TaskDelivery } from './delivery.ts'
import { canonical, normalizeFilePath } from './file-storage.ts'

export interface FileChange {
  path: string; kind: 'added' | 'modified' | 'deleted' | 'registered'; bytes: number
  added?: number; removed?: number; diff?: string; diff_truncated?: boolean
  artifact?: { task_id: string; id: string; name: string }
}
export interface FileChangeSummary {
  scope_id: string; files: FileChange[]; partial: boolean; updated_at?: string; reply_id?: string
}
interface Version { hash: string; bytes: number; text?: string }
interface Saved {
  owner: string; directory: string; base: Record<string, Version | null>; files: Record<string, FileChange>
  partial: boolean; updated_at: string
}
const prefix = 'cluster-file-changes:'
const snapshots = 'cluster-file-change-snapshot:'
interface ReplySnapshot extends FileChangeSummary { owner: string; directory?: string }
const snapshotKey = (id: string, reply: string) => snapshots + id + ':' + encodeURIComponent(reply)
const ignored = /^(?:\.git|\.env(?:\..*)?|\.ssh|\.aws|\.codex|\.agents|\.npmrc|\.pypirc|node_modules|\.pnpm-store|\.local-cluster|\.venv|venv|__pycache__)$/i
// Large generated trees are observed through native file-tool paths instead of recursive enumeration.
const generated = /^(?:\.cache|dist|build|lib|target)$/i
const MAX_FILES = 2500, MAX_BYTES = 32 * 1024 * 1024, MAX_TRACKED = 256
const inside = (root: string, path: string) => { const part = relative(root, path); return part !== '..' && !part.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')) && !isAbsolute(part) }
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
      if (delivery?.manifest && !delivery.manifest.artifact_ids.includes(artifact.id)) continue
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
/** Bounded exact line comparison; oversized comparisons have no invented line counts. */
function difference(path: string, before: Version | undefined, after: Version | undefined): Pick<FileChange, 'added' | 'removed' | 'diff' | 'diff_truncated'> {
  if (before && before.text === undefined || after && after.text === undefined) return {}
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
export function observeFileChanges(store: Store, id: string, owner: string, session: Pick<NativeSession, 'directory' | 'environment'>): { event(type: string, data: Record<string, unknown>): void; finish(): FileChangeSummary | undefined } {
  const noop = { event() {}, finish(): undefined { return undefined } }
  if (session.environment?.kind === 'docker') return noop
  let root: string
  try {
    root = realpathSync(session.directory)
    if (process.platform === 'win32' && !projectDirectory(root) || relative(root, resolve(session.directory)) !== '') return noop
  } catch { return noop }
  let limited = false, finished = false
  let completed: FileChangeSummary | undefined
  const hints = new Set<string>()
  const database = resolve(store.path)
  const internal = (path: string) => [database, database + '-wal', database + '-shm'].some(file => relative(file, resolve(root, path)) === '')
  const read = (path: string): Version | undefined => {
    try {
      if (internal(path) || realpathSync(root) !== root || !inside(root, resolve(root, path)) || path.split(/[\\/]/).some(part => ignored.test(part))) return
      const file = localFile({ id, owner, directory: root }, path), data = file.data
      const text = data.length <= 65536 && !data.includes(0) ? data.toString('utf8') : undefined
      return { hash: createHash('sha256').update(data).digest('hex'), bytes: data.length,
        ...(text !== undefined && Buffer.from(text).equals(data) ? { text } : {}) }
    } catch { return }
  }
  const snapshot = () => {
    const files = new Map<string, Version>(), unknown = new Set<string>()
    let bytes = 0, count = 0
    const walk = (directory: string) => {
      let entries
      try { if (!inside(root, realpathSync(directory))) return; entries = readdirSync(directory, { withFileTypes: true }) } catch { limited = true; return }
      for (const entry of entries) {
        if (++count > MAX_FILES || bytes > MAX_BYTES) { limited = true; return }
        if (entry.isSymbolicLink() || ignored.test(entry.name)) continue
        const path = relative(root, resolve(directory, entry.name)).replaceAll('\\', '/')
        if (internal(path)) continue
        if (entry.isDirectory()) { if (!generated.test(entry.name)) walk(resolve(root, path)); continue }
        if (!entry.isFile()) continue
        const version = read(path)
        if (version) { files.set(path, version); bytes += version.bytes } else { unknown.add(path); limited = true }
      }
    }
    walk(root)
    return { files, unknown }
  }
  const before = snapshot()
  return {
    event(type, data) {
      if (finished) return
      const item = data.item as { changes?: { path?: string }[] } | undefined
      const content = (data.message as { content?: { type?: string; input?: { file_path?: string; path?: string } }[] } | undefined)?.content
      const args = (data.arguments ?? data.rawInput) as { file_path?: string; path?: string } | undefined
      const paths = [...(item?.changes ?? []).map(change => change.path),
        ...(Array.isArray(content) ? content.filter(block => block.type === 'tool_use').map(block => block.input?.file_path ?? block.input?.path) : []),
        ...(Array.isArray(data.locations) ? data.locations.map(location => (location as { path?: string }).path) : []), args?.file_path ?? args?.path]
      for (const value of paths) {
        if (typeof value !== 'string' || !inside(root, resolve(root, value))) continue
        const path = relative(root, resolve(root, value)).replaceAll('\\', '/')
        if (path.split('/').some(part => ignored.test(part)) || hints.has(path)) continue
        if (hints.size >= MAX_TRACKED) { limited = true; break }
        hints.add(path)
        // Only pre-execution events can establish a missing baseline in an excluded generated tree.
        if (!before.files.has(path) && ['item/started', 'native.tool', 'tool.call'].includes(type)) {
          const version = read(path)
          if (version) before.files.set(path, version)
        }
      }
    },
    finish() {
      if (finished) return completed
      finished = true
      if (ownerOf(store, id) !== owner) return
      const after = snapshot()
      for (const path of hints) { const version = read(path); if (version) after.files.set(path, version) }
      const previous = store.get<Saved>(prefix + id)
      const value: Saved = previous?.directory === root && previous.owner === owner ? previous
        : { owner, directory: root, base: {}, files: {}, partial: false, updated_at: '' }
      const changed: FileChange[] = []
      for (const path of new Set([...before.files.keys(), ...after.files.keys()])) {
        const old = before.files.get(path), current = after.files.get(path)
        if (old?.hash === current?.hash || before.unknown.has(path) || after.unknown.has(path) || limited && (!old || !current) && !hints.has(path)) continue
        if (changed.length < MAX_TRACKED) changed.push({ path, kind: !old ? 'added' : !current ? 'deleted' : 'modified', bytes: current?.bytes ?? 0, ...difference(path, old, current) })
        else limited = true
        if (!Object.hasOwn(value.base, path)) {
          if (Object.keys(value.base).length >= MAX_TRACKED) { limited = true; break }
          Object.defineProperty(value.base, path, { value: old ?? null, enumerable: true, writable: true, configurable: true })
        }
        const base = value.base[path] ?? undefined
        if (base?.hash === current?.hash) { delete value.files[path]; continue }
        Object.defineProperty(value.files, path, { value: { path, kind: !base ? 'added' : !current ? 'deleted' : 'modified', bytes: current?.bytes ?? 0, ...difference(path, base, current) }, enumerable: true, writable: true, configurable: true })
      }
      value.partial ||= limited; value.updated_at = new Date().toISOString()
      if (Object.keys(value.files).length || value.partial || previous) store.set(prefix + id, value)
      completed = { scope_id: id, files: changed.sort((a, b) => a.path.localeCompare(b.path)), partial: limited, updated_at: value.updated_at }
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
