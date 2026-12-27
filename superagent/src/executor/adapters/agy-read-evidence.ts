/** An approved path must still point at the checked file at receipt time. */
export class AgyReadChanged extends Error {
  constructor() { super('AGY 原生读取期间文件或授权发生变化，未确认本次阅读，未自动重试。') }
}

/** The ACP range is measured in UTF-8 bytes of AGY's numbered display.
 * It is unrelated to the API reader's raw UTF-8 file offset. The host never
 * issues a continuation, rewrites its arguments or combines its results. */
export function agyReadSlice(output: string) {
  const match = /^Partial read \(lines (\d+)-(\d+) of (\d+)\)\. Showing bytes (\d+)-(\d+) of (\d+) in this line range(?:, truncated at the \d+-byte limit\. To read the rest of this line range, call this tool again with the same StartLine and EndLine and ByteOffset=(\d+))?\.\n/.exec(output)
  if (!match) return
  const [, first, last, total, start, end, size] = match.map(Number)
  const next = match[7] === undefined ? undefined : Number(match[7])
  if (!first || !last || !total || start === undefined || !end || !size ||
      ![first, last, total, start, end, size].every(Number.isSafeInteger) ||
      start >= end || end > size || (end < size ? next !== end : next !== undefined)) return
  return { first, last, total, start, end, size, length: match[0].length }
}

/** Verify a terminal ACP receipt against the locked input, comparing each
 * displayed line in place. AGY retains CRs and omits a trailing empty line. */
export function verifyAgyRead(output: string, text: string, first: number, last?: number, byteOffset = 0): boolean {
  if (!output || !text || !Number.isSafeInteger(first) || first < 1 ||
      last !== undefined && (!Number.isSafeInteger(last) || last < first)) return false
  const header = /^Showing lines (\d+)-(\d+) of (\d+)\n/.exec(output)
  const slice = agyReadSlice(output)
  if ((slice?.start ?? 0) !== byteOffset) return false
  const payload = slice && Buffer.from(output.slice(slice.length))
  if (slice && payload?.length !== slice.end - slice.start) return false
  let line = 1, source = 0, received = header?.[0].length ?? 0
  function matches(part: string) {
    if (!slice || !payload) {
      if (!output.startsWith(part, received)) return false
      received += part.length
      return true
    }
    const offset = received
    received += Buffer.byteLength(part)
    const start = Math.max(offset, slice.start), end = Math.min(received, slice.end)
    return start >= end || payload.subarray(start - slice.start, end - slice.start)
      .equals(Buffer.from(part).subarray(start - offset, end - offset))
  }
  while (source < text.length) {
    const lf = text.indexOf('\n', source)
    if (line >= first && (last === undefined || line <= last)) {
      const prefix = (line === first ? '' : '\n') + (header || slice ? line + ': ' : '')
      if (!matches(prefix) || !matches(text.slice(source, lf < 0 ? text.length : lf))) return false
    }
    if (lf < 0 || lf === text.length - 1) break
    source = lf + 1
    line++
  }
  if (slice) return slice.first === first && slice.last === Math.min(last ?? line, line) &&
    slice.total === line && received === slice.size
  // Without a final LF AGY appends a display annotation outside the text.
  if (header && !text.endsWith('\n') && (last === undefined || last >= line) &&
      output.slice(received) === '\n(no newline at end of file)') received = output.length
  return first <= line && received === output.length && (!header ||
    Number(header[1]) === first && Number(header[2]) === Math.min(last ?? line, line) && Number(header[3]) === line)
}
