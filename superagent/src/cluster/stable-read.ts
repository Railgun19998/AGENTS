/** Windows FileShare.Read protects one handle throughout verification and consumption. */
import { createHash } from 'node:crypto'
import { type BigIntStats, lstatSync, realpathSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { toNamespacedPath } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { canonical, fileError, fileIdentity } from './file-storage.ts'
import { ClusterError } from './model.ts'
async function windowsFiles() {
  const { default: koffi } = await import('koffi')
  const lib = koffi.load('kernel32.dll')
  return {
    open: lib.func('intptr_t __stdcall CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)'),
    read: lib.func('int __stdcall ReadFile(intptr_t, void *, uint32_t, _Out_ uint32_t *, void *)'),
    close: lib.func('int __stdcall CloseHandle(intptr_t)'),
    rewind: lib.func('int __stdcall SetFilePointerEx(intptr_t, int64_t, void *, uint32_t)'),
    lastError: lib.func('uint32_t __stdcall GetLastError()'),
  }
}
let windows: ReturnType<typeof windowsFiles> | undefined

const unavailable = () => new ClusterError(409, 'verified_read_unavailable', '当前环境无法保证稳定读取已验收版本。')
const mismatch = () => new ClusterError(409, 'hash_mismatch', '磁盘文件已变更，当前内容未沿用旧验收。')
const changed = () => new ClusterError(409, 'changed_during_read', '交接读取期间文件发生变化，请重试该输入。')
const objectId = (meta: BigIntStats) => [meta.dev, meta.ino, meta.birthtimeNs].join(':')

/** Ordinary handoff shares writes/deletes on Windows and closes before work begins.
 * Check both the open handle and the path, since a rename need not change the old handle. */
async function readShared(path: string, expected: { sha256: string; bytes: number }, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const start = lstatSync(path, { bigint: true })
  function check(meta: BigIntStats) {
    if (!meta.isFile() || meta.nlink !== 1n || meta.isSymbolicLink())
      throw new ClusterError(403, 'denied', '只允许无别名的普通文件。')
    if (objectId(meta) !== objectId(start) || meta.size !== start.size || meta.mtimeNs !== start.mtimeNs || meta.ctimeNs !== start.ctimeNs)
      throw changed()
  }
  function checkPath() {
    check(lstatSync(path, { bigint: true }))
    if (canonical(realpathSync(path)) !== canonical(path)) throw changed()
  }
  checkPath()
  const handle = await open(path, 'r')
  try {
    check(await handle.stat({ bigint: true }))
    if (start.size !== BigInt(expected.bytes)) throw mismatch()
    const hash = createHash('sha256'), buffer = Buffer.allocUnsafe(128 * 1024)
    let bytes = 0
    while (true) {
      signal?.throwIfAborted()
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (!bytesRead) break
      if ((bytes += bytesRead) > expected.bytes) throw mismatch()
      hash.update(buffer.subarray(0, bytesRead))
    }
    check(await handle.stat({ bigint: true }))
    signal?.throwIfAborted()
    const identity = fileIdentity(path), sha256 = hash.digest('hex')
    checkPath()
    if (bytes !== expected.bytes || sha256 !== expected.sha256) throw mismatch()
    return { identity, object_id: objectId(start), bytes, sha256 }
  } finally { await handle.close() }
}
export async function readHandoff(path: string, expected: { sha256: string; bytes: number }, signal?: AbortSignal) {
  // Only reread the affected path. No new ticket, external operation or autonomous retry is issued.
  for (let attempt = 0; ; attempt++) {
    try { return await readShared(path, expected, signal) }
    catch (error) {
      const failure = fileError(error)
      if (attempt >= 2 || !['changed_during_read', 'file_locked', 'not_found', 'hash_mismatch'].includes(failure.code)) throw failure
      try { await delay(25 * (attempt + 1), undefined, { signal }) }
      catch (cause) { throw fileError(cause) }
    }
  }
}
export async function verifiedHandle(path: string, expected: { sha256: string; bytes: number }, signal?: AbortSignal, inline = false) {
  if (process.platform !== 'win32') throw unavailable()
  signal?.throwIfAborted()
  const api = await (windows ??= windowsFiles()).catch(() => { throw unavailable() })
  // GENERIC_READ, FILE_SHARE_READ only, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT.
  const h = api.open(toNamespacedPath(path), 0x80000000, 1, null, 3, 0x00200000, null)
  if (h === -1 || h === -1n) {
    const code = api.lastError()
    if (code === 32 || code === 33) throw new ClusterError(409, 'file_locked', '文件被其他程序占用，请关闭对应编辑或占用后重试。')
    if (code === 2 || code === 3) throw new ClusterError(404, 'not_found', '原路径文件已移除。')
    throw new ClusterError(409, 'denied', '当前权限不允许读取此文件。')
  }
  let pending: Promise<number> | undefined, closing: Promise<void> | undefined
  function close() {
    // A cancelled download must not release a handle while ReadFile is in flight.
    return closing ??= (async () => {
      try { await pending } finally { if (!api.close(h)) throw unavailable() }
    })()
  }
  function read(buffer: Buffer) {
    signal?.throwIfAborted()
    if (closing) throw unavailable()
    const n = [0]
    return pending = new Promise<number>((resolve, reject) => api.read.async(h, buffer, buffer.length, n, null,
      (error: unknown, ok: number) => error || !ok ? reject(unavailable()) : resolve(n[0]!)))
  }
  try {
    const hash = createHash('sha256'), chunk = Buffer.alloc(128 * 1024)
    const image = inline && expected.bytes <= 1024 * 1024 ? Buffer.alloc(expected.bytes) : undefined
    let offset = 0
    for (;;) {
      const size = await read(chunk)
      if (!size) break
      if (offset + size > expected.bytes) throw mismatch()
      hash.update(chunk.subarray(0, size))
      if (image) chunk.copy(image, offset, 0, size)
      offset += size
    }
    signal?.throwIfAborted()
    if (offset !== expected.bytes || hash.digest('hex') !== expected.sha256) throw mismatch()
    if (!api.rewind(h, 0, null, 0)) throw unavailable()
    async function* chunks() {
      let left = offset
      while (left) {
        const buffer = Buffer.alloc(Math.min(left, 128 * 1024)), size = await read(buffer)
        if (!size) throw mismatch()
        left -= size
        yield buffer.subarray(0, size)
      }
    }
    return { image, chunks, close }
  } catch (error) { await close(); throw error }
}

export interface StableRead { stream: Readable; close(): Promise<void> }
let activeReads = 0
export async function stableRead(path: string, expected: { sha256: string; bytes: number }, signal?: AbortSignal): Promise<StableRead> {
  if (activeReads >= 4) throw new ClusterError(409, 'read_busy', '正在核验或下载的文件较多，请稍后重试。')
  activeReads++
  const preparing = AbortSignal.timeout(120000)
  const guard = new AbortController()
  const timeout = () => guard.abort()
  preparing.addEventListener('abort', timeout, { once: true })
  const file = await verifiedHandle(path, expected, signal ? AbortSignal.any([signal, guard.signal]) : guard.signal)
    .catch(error => { activeReads--; if (preparing.aborted) throw unavailable(); throw error })
    .finally(() => preparing.removeEventListener('abort', timeout))
  const stream = Readable.from(file.chunks(), { objectMode: false, highWaterMark: 128 * 1024 })
  stream.on('error', () => {})
  let closing: Promise<void> | undefined
  function close() {
    if (!closing) {
      signal?.removeEventListener('abort', abort)
      stream.destroy()
      closing = file.close().finally(() => { activeReads-- })
    }
    return closing
  }
  const abort = () => { void close().catch(() => {}) }
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) { await close(); signal.throwIfAborted() }
  return { stream, close }
}
