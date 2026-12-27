/** Bounded UTF-8 reads and literal searches; offsets refer to original file bytes. */
import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'

const SCAN_BYTES = 64 * 1024 * 1024, CHARS = 24000
export function fileVersion(stat: Stats): string {
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('unsupported: 只能读取无别名的普通文件')
  return createHash('sha256').update([stat.dev, stat.ino, stat.birthtimeMs, stat.ctimeMs, stat.mtimeMs, stat.size].join(':')).digest('hex')
}
function sameVersion(stat: Stats, version?: string) {
  const current = fileVersion(stat)
  if (version && current !== version) throw new Error('project_version_changed: 文件版本已变化，旧定位已失效。')
  return current
}
export async function readRange(path: string, args: { offset?: number; limit?: number; byte_offset?: number; byte_length?: number; version?: string }, signal: AbortSignal) {
  signal.throwIfAborted()
  const version = sameVersion(await lstat(path), args.version)
  const file = await open(path, 'r'), started = Date.now()
  try {
    const before = await file.stat()
    sameVersion(before, version)
    const byteMode = args.byte_offset !== undefined, start = args.byte_offset ?? 0
    let position = Math.min(start, before.size), line = 1, found = byteMode, output = Buffer.alloc(0), next = position, complete = false
    const target = args.offset ?? 1, limit = Math.min(args.limit ?? 400, 400), maxBytes = Math.min(args.byte_length ?? 96000, 96000)
    const buffer = Buffer.alloc(65536)
    while (position < before.size && position - start < SCAN_BYTES && Date.now() - started < 5000) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, before.size - position), position)
      if (!bytesRead) break
      let begin = 0
      if (!found) {
        while (begin < bytesRead && line < target) if (buffer[begin++] === 10) line++
        found = line === target
      }
      if (found) {
        let end = begin
        while (end < bytesRead && output.length + end - begin < maxBytes) {
          if (!byteMode && line >= target + limit) break
          if (buffer[end++] === 10) line++
        }
        output = Buffer.concat([output, buffer.subarray(begin, end)])
        next = position + end
        if (end < bytesRead || !byteMode && line >= target + limit) break
      }
      position += bytesRead; next = position
    }
    // Never split a UTF-8 code point at the end; byte continuations can be read exactly.
    if (next < before.size) {
      let cut = output.length
      while (cut > 0 && (output[cut - 1]! & 0xc0) === 0x80) cut--
      const lead = output[cut - 1]
      if (lead !== undefined && lead >= 0xc0) {
        const needed = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
        if (output.length - cut + 1 < needed) { next -= output.length - cut + 1; output = output.subarray(0, cut - 1) }
      }
    }
    let text: string
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(output) } catch { throw new Error('unsupported: 非 UTF-8 文本或字节起点不在字符边界') }
    if (text.includes('\0')) throw new Error('unsupported: 二进制内容请用 document_read 或原生格式工具')
    if (text.length > CHARS) { let cut = CHARS; if (/[\uD800-\uDBFF]/.test(text[cut - 1]!)) cut--; next -= Buffer.byteLength(text.slice(cut)); text = text.slice(0, cut) }
    sameVersion(await file.stat(), version)
    sameVersion(await lstat(path), version)
    signal.throwIfAborted()
    complete = next >= before.size
    return { encoding: 'utf-8', text, version, bytes: before.size,
      ...byteMode ? { byte_offset: start } : { offset: target,
        line_range: { start: target, end: found ? target + (text.match(/\n/g)?.length ?? 0) - Number(text.endsWith('\n')) : null } },
      range_found: found, next_byte_offset: complete ? null : next, complete, truncated: !complete,
      coverage: found ? '返回所请求范围；next_byte_offset 可精确续读，包括超长单行' : '扫描预算耗尽或起始行不存在；未声明全文无内容',
      scan_budget_bytes: SCAN_BYTES }
  } finally { await file.close() }
}

export async function searchFile(path: string, query: string, offset: number, max: number, signal: AbortSignal, expected?: string) {
  signal.throwIfAborted()
  if (!query || Buffer.byteLength(query) > 4096) throw new Error('查询长度必须为1至4096字节')
  const version = sameVersion(await lstat(path), expected)
  const file = await open(path, 'r'), needle = Buffer.from(query), buffer = Buffer.alloc(65536)
  const started = Date.now(), matches: { byte_offset: number }[] = []
  let position = offset, carry = Buffer.alloc(0), nextMatch = offset
  try {
    const before = await file.stat()
    sameVersion(before, version)
    while (position < before.size && position - offset < SCAN_BYTES && Date.now() - started < 5000 && matches.length < max) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(buffer, 0, buffer.length, position)
      if (!bytesRead) break
      const chunk = Buffer.concat([carry, buffer.subarray(0, bytesRead)]), base = position - carry.length
      let index = chunk.indexOf(needle, Math.max(0, nextMatch - base))
      while (index >= 0 && matches.length < max) {
        matches.push({ byte_offset: base + index }); nextMatch = base + index + needle.length
        index = chunk.indexOf(needle, index + needle.length)
      }
      position += bytesRead; carry = Buffer.from(chunk.subarray(Math.max(0, chunk.length - needle.length + 1)))
    }
    sameVersion(await file.stat(), version)
    sameVersion(await lstat(path), version)
    signal.throwIfAborted()
    const capped = matches.length >= max, complete = !capped && position >= before.size
    const next = capped ? nextMatch : Math.max(nextMatch, position - carry.length)
    return { matches, version, searched_from: offset, searched_through: complete ? position : next, complete,
      next_byte_offset: complete ? null : next,
      coverage: complete ? '已搜索此字节起点至文件末尾' : '匹配/扫描/时间预算已到；未搜索范围不能当作无匹配' }
  } finally { await file.close() }
}
