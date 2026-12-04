/** Bounded UTF-8 reads and literal searches; offsets refer to original file bytes. */
import { open } from 'node:fs/promises'

const SCAN_BYTES = 64 * 1024 * 1024, CHARS = 24000
export async function readRange(path: string, args: { offset?: number; limit?: number; byte_offset?: number; byte_length?: number }, signal: AbortSignal) {
  const file = await open(path, 'r'), before = await file.stat(), started = Date.now()
  try {
    if (!before.isFile()) throw new Error('unsupported: 只能读取普通文件')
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
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(output) } catch { throw new Error('unsupported: 非 UTF-8 文本或字节起点不在字符边界') }
    if (text.includes('\0')) throw new Error('unsupported: 二进制内容请用 document_read 或原生格式工具')
    if (text.length > CHARS) { let cut = CHARS; if (/[\uD800-\uDBFF]/.test(text[cut - 1]!)) cut--; next -= Buffer.byteLength(text.slice(cut)); text = text.slice(0, cut) }
    const after = await file.stat()
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) throw new Error('changed_during_read: 文件读取期间变化')
    complete = next >= before.size
    if (!byteMode) text = text.replace(/\r?\n$/, '')
    return { encoding: 'utf-8', text, bytes: before.size, offset: byteMode ? undefined : target,
      line_range: byteMode ? undefined : { start: target, end: found ? target + (text.match(/\n/g)?.length ?? 0) : null },
      range_found: found, next_byte_offset: complete ? null : next, complete, truncated: !complete,
      coverage: found ? '返回所请求范围；next_byte_offset 可精确续读，包括超长单行' : '扫描预算耗尽或起始行不存在；未声明全文无内容',
      scan_budget_bytes: SCAN_BYTES }
  } finally { await file.close() }
}

export async function searchFile(path: string, query: string, offset: number, max: number, signal: AbortSignal) {
  if (!query || Buffer.byteLength(query) > 4096) throw new Error('查询长度必须为1至4096字节')
  const file = await open(path, 'r'), before = await file.stat(), needle = Buffer.from(query), buffer = Buffer.alloc(65536)
  const started = Date.now(), matches: { byte_offset: number }[] = []
  let position = offset, carry = Buffer.alloc(0), nextMatch = offset
  try {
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
    const after = await file.stat()
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('changed_during_read: 文件搜索期间变化')
    const capped = matches.length >= max, complete = !capped && position >= before.size
    return { matches, searched_from: offset, searched_through: position, complete,
      next_byte_offset: complete ? null : capped ? nextMatch : Math.max(offset, position - carry.length),
      coverage: complete ? '已搜索此字节起点至文件末尾' : '匹配/扫描/时间预算已到；未搜索范围不能当作无匹配' }
  } finally { await file.close() }
}
