/** API-only search. Use packaged ripgrep for glob and regex syntax. Never let
 * a recursive subprocess read files bypassing the project's content checks. */
import type { Context } from '@deepseek-ai/cordis'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import type { PlanningProbe } from '../../cluster/planning-probe.ts'
import { structuredInput } from '../../cluster/attachment-input.ts'

type Query = { path?: string; pattern: string; include?: string; cursor?: string }
type Position = { binding: string; index: number; offset: number; line: number; sha256?: string }

export function apiSearch(ctx: Context, root: string, project: (path: string) => PlanningProbe, rg: () => string, target: (path: string) => string) {
  const positions = new Map<string, Position>()
  return async (name: 'glob' | 'grep', args: Query, cancellation: AbortSignal) => {
    const signal = AbortSignal.any([cancellation, AbortSignal.timeout(30000)])
    const directory = target(args.path ?? '.'), probe = project(directory)
    probe.checkNativePath(directory)
    const pattern = name === 'glob' ? args.pattern : args.include
    if (pattern?.startsWith('!')) throw new Error('只支持正向文件匹配模式')
    const run = async (flags: string[], data?: string) => {
      signal.throwIfAborted()
      const handle = ctx.subprocess.spawn({ argv: [rg(), '--no-config', ...flags], cwd: root, signal, graceMs: 1000,
        stdio: { stdin: data === undefined ? 'ignore' : { data }, stdout: { maxBytes: data === undefined ? 4 * 1024 * 1024 : 256 * 1024 },
          stderr: { maxBytes: 4000 } } })
      const result = await handle.done
      signal.throwIfAborted(); probe.checkRoot()
      if (result.signal || result.exitCode === null || result.exitCode > 1) throw new Error('文件检索失败，请检查匹配表达式和范围。')
      const out = handle.collected.stdout!.readFrom(0)
      if (out.lossy) throw new Error('文件检索超过协议输出保护，本次范围未交付，请缩小搜索目录。')
      return out.text
    }
    const names = lstatSync(directory).isDirectory()
      ? await run(['--files', '--null', '--sort=path', '--hidden', '--no-ignore', ...pattern ? ['--glob=' + pattern] : [], '--', directory])
      : directory
    const files = names.split('\0').filter(Boolean)
    const binding = createHash('sha256').update(JSON.stringify([name, directory, args.pattern, args.include, names])).digest('hex')
    const position: Position | undefined = args.cursor ? positions.get(args.cursor) : { binding, index: 0, line: 1, offset: 0 }
    if (!position || position.binding !== binding) throw new Error('project_version_changed: 检索条件或文件列表已变化，旧定位无效。')
    if (args.cursor) positions.delete(args.cursor)
    let text = '', skipped = 0, visited = 0, scanned = 0
    const more = () => Buffer.byteLength(text) < 22000 && visited < (name === 'glob' ? 500 : 32) && scanned < 24 * 1024 * 1024
    while (position.index < files.length && more()) {
      signal.throwIfAborted()
      visited++
      const file = resolve(root, files[position.index]!), path = relative(root, file)
      let source: ReturnType<PlanningProbe['apiText']> | undefined
      try {
        if (path.length > 512) throw new Error()
        if (name === 'glob' && structuredInput(path)) probe.checkNativePath(file)
        else source = probe.apiText(file, 'search')
      } catch {
        probe.checkRoot()
        if (position.sha256) throw new Error('project_version_changed: 续查文件已变化或不可读。')
        skipped++; position.index++; continue
      }
      scanned += source?.stat.size ?? 0
      if (name === 'glob') text += path + '\n'
      else if (source) {
        if (position.sha256 && source.sha256 !== position.sha256) throw new Error('project_version_changed: 文件已变化，旧定位无效。')
        const start = position.line
        const lines = (await run(['--line-number', '--column', '--no-filename', '--max-columns=300', '--max-columns-preview',
          '--max-count=100', '--regexp=' + args.pattern, '--', '-'], source.text.slice(position.offset))).split('\n').filter(Boolean)
        if (probe.apiText(file, 'search').sha256 !== source.sha256) throw new Error('project_version_changed: 检索期间文件已变化。')
        for (const line of lines) {
          const match = /^(\d+):(\d+):/.exec(line)
          if (!match) throw new Error('检索协议无效，无法确认命中位置。')
          const number = start + Number(match[1]) - 1
          while (position.line < number) { position.offset = source.text.indexOf('\n', position.offset) + 1; position.line++ }
          const end = source.text.indexOf('\n', position.offset)
          const raw = Buffer.from(source.text.slice(position.offset, end === -1 ? undefined : end))
          const col = Number(match[2]) - 1, from = Math.max(0, col - 100)
          const excerpt = raw.subarray(from, from + 800).toString('utf8').replace(/^�+|�+$|\r$/g, '')
          text += path + ':' + number + ':' + (col + 1) + ':' + excerpt + '\n'
          position.offset = end === -1 ? source.text.length : end + 1; position.line++
          if (Buffer.byteLength(text) >= 22000) break
        }
        if ((lines.length >= 100 || Buffer.byteLength(text) >= 22000) && position.offset < source.text.length) {
          position.sha256 = source.sha256
          break
        }
      }
      position.index++; position.sha256 = undefined; position.offset = 0; position.line = 1
    }
    probe.checkNativePath(directory)
    const next = position.index < files.length ? randomUUID() : undefined
    if (next) {
      if (positions.size >= 32) positions.delete(positions.keys().next().value!)
      positions.set(next, position)
    }
    return { text, skipped, truncated: !!next, ...(next ? { next_cursor: next,
      remaining: { files: files.length - position.index, first_file_start_line: position.line } } : {}) }
  }
}
