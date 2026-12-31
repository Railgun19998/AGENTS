/** Local App Server state for direct workers. Only declarations are
 * compared. Callbacks, file versions and decisions never come from disk. */
import { closeSync, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { canonical, fileObjectId, isWithin } from '../../cluster/file-storage.ts'
import { BeforePromptFailure } from './native-session.ts'

const localPath = (path: string) => process.platform === 'win32' && /^\\\\\?\\[a-z]:\\/i.test(path) ? path.slice(4) : path

/** thread/resume does not always echo dynamicTools. Read only the bounded
 * session_meta header of the exact returned rollout in this user's Codex home. */
function registeredTools(home: unknown, path: unknown, thread: string) {
  if (typeof home !== 'string' || typeof path !== 'string' || !isAbsolute(home) || !isAbsolute(path)) return
  const root = realpathSync(resolve(process.env.CODEX_HOME || join(homedir(), '.codex')))
  if (canonical(realpathSync(localPath(home))) !== canonical(root)) return
  const sessions = join(root, 'sessions'), file = localPath(path)
  if (!isWithin(sessions, file) || !basename(file).endsWith('-' + thread + '.jsonl') ||
      canonical(realpathSync(file)) !== canonical(file)) return
  const stat = lstatSync(file, { bigint: true })
  if (!stat.isFile() || stat.nlink !== 1n) return
  const fd = openSync(file, 'r')
  try {
    const current = fstatSync(fd, { bigint: true })
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1n) return
    const buffer = Buffer.allocUnsafe(2 * 1024 * 1024)
    for (let offset = 0; offset < buffer.length;) {
      const n = readSync(fd, buffer, offset, Math.min(16384, buffer.length - offset), offset)
      if (!n) break
      const end = buffer.subarray(offset, offset + n).indexOf(10)
      if (end >= 0) {
        const meta = JSON.parse(buffer.toString('utf8', 0, offset + end))
        return meta?.type === 'session_meta' && meta.payload?.id === thread ? meta.payload.dynamic_tools : undefined
      }
      offset += n
    }
  } finally { closeSync(fd) }
}

export function confirmCodexTools(expected: unknown[], returned: unknown, resume?: { home: unknown; path: unknown; thread: string }) {
  let actual = returned
  if (actual == null && resume) {
    try { actual = registeredTools(resume.home, resume.path, resume.thread) }
    catch { /* Never disclose local paths, instructions or history in diagnostics. */ }
    if (!Array.isArray(actual)) throw new BeforePromptFailure('原会话的动态工具登记记录无法核实，未发送工作项内容。', 'binding_rejected')
  }
  if (actual == null) return
  const tools = Array.isArray(actual) && actual.map(tool => {
    if (tool?.outputSchema !== null) return tool
    const { outputSchema, ...definition } = tool
    return definition
  })
  if (!isDeepStrictEqual(tools, expected))
    throw new BeforePromptFailure('Codex 返回的动态工具集与当前会话不匹配，未发送任务。', 'binding_rejected')
}

/** Give subprocesses their own scratch directory, never the shared host
 * Temp. The directory belongs to a single process, including warm turns. */
export function commandTemp() {
  const base = realpathSync(tmpdir()), path = mkdtempSync(join(base, 'agents-codex-'))
  const id = fileObjectId(path)
  function check() {
    if (dirname(path) !== base || !lstatSync(path).isDirectory() || fileObjectId(path) !== id ||
        canonical(realpathSync(path)) !== canonical(path)) throw new Error('本轮命令临时目录已变化，无法继续。')
  }
  return { path, check, close() {
    // A locked log must not turn a confirmed process exit into an unknown
    // exit. Never retry a cleanup against an unverified replacement path.
    try {
      if (!lstatSync(path, { throwIfNoEntry: false })) return
      check()
      rmSync(path, { recursive: true, force: true, maxRetries: 3 })
    } catch { console.warn('Codex 命令临时目录未能安全清理，已保留。', basename(path)) }
  } }
}
