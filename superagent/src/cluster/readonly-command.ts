/** Native command authorization only. No child process, shell evaluation or output here. */
import { lstatSync, opendirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, matchesGlob, resolve } from 'node:path'
import { CommandScopeError, type ReadonlyCommand } from './investigation-tools.ts'
import type { PlanningProbe } from './planning-probe.ts'
import type { makePinnedRead } from './pinned-read.ts'

export const externalCommandRead = '仅 Get-Content -LiteralPath 可按本轮权限读取指定的项目外文本文件。须提供该文件的本机绝对路径。'
export const commandExamples = [
  'Get-Location', 'Get-ChildItem -Name [目录]', "Get-Content -LiteralPath '文件' [-TotalCount 行数]",
  "Get-Content -LiteralPath '文件' | Select-Object -Skip 跳过行数 -First 读取行数",
  "Get-FileHash -LiteralPath '文件'", "rg --files [-g '*.ts'] [目录]", "rg -n -F '字面文本' [-g '*.ts'] [路径]",
]
const deny = (): never => { throw new Error('该只读命令、参数或路径未获授权，未执行。') }
const narrow = (): never => { throw new CommandScopeError('too_broad') }
const ps = () => join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
function ripgrep() {
  const cli = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
  const base = createRequire(cli.resolve('@deepseek-ai/dsh-base/package.json'))
  return createRequire(base.resolve('@deepseek-ai/dsh-tool-fs-search/package.json'))('@vscode/ripgrep').rgPath as string
}

// PowerShell also treats typographic apostrophes as string delimiters.
// Only emit our own fixed operators and literal arguments in the native script.
function quote(value: string) {
  if (/[\x00-\x1f\x7f-\x9f\u2018-\u201b\u2028\u2029]/u.test(value)) deny()
  return "'" + value.replaceAll("'", "''") + "'"
}
function parse(input: string) {
  if (typeof input !== 'string' || !input || input.length > 2048) return deny()
  // Accept one exact native line selection suffix. The prefix is still parsed
  // as a standalone command and no caller-provided pipeline is evaluated.
  const selection = / \| Select-Object -Skip (0|[1-9][0-9]{0,8}) -First ([1-9][0-9]{0,8})$/.exec(input)
  if (selection) input = input.slice(0, selection.index)
  if (/[\x00-\x1f\x7f-\x9f\u2018-\u201f\u2028-\u202e\u2066-\u2069|;&<>$\x60]/u.test(input)) return deny()
  const tokens: string[] = []
  const part = / *(?:'([^']+)'|"([^"]+)"|([^ "'(){}]+))(?= |$)/uy
  while (part.lastIndex < input.length) {
    const piece = part.exec(input)
    if (!piece) return deny()
    tokens.push(piece[1] ?? piece[2] ?? piece[3]!)
  }
  const take = (value: string) => tokens[0] === value && !!tokens.shift()
  const value = () => {
    const item = tokens.shift()
    if (!item || item.includes('"') || item.startsWith('-') || item !== item.trim()) return deny()
    return item
  }
  const binary = tokens.shift()
  let path = '.', pattern: string | undefined, query: string | undefined, count: number | undefined
  let kind: 'location' | 'directory' | 'read' | 'hash' | 'files' | 'search'
  switch (binary) {
    case 'Get-Location': kind = 'location'; break
    case 'Get-ChildItem':
      kind = 'directory'
      if (!take('-Name')) deny()
      if (tokens.length) { take('-LiteralPath'); path = value() }
      break
    case 'Get-Content':
    case 'Get-FileHash':
      kind = binary === 'Get-Content' ? 'read' : 'hash'
      if (!take('-LiteralPath')) deny()
      path = value()
      if (kind === 'read') {
        if (take('-Encoding') && !take('UTF8')) deny()
        if (take('-TotalCount')) {
          const n = value()
          if (!/^[1-9][0-9]{0,8}$/.test(n)) deny()
          count = Number(n)
        }
      }
      break
    case 'rg':
      if (take('--files')) kind = 'files'
      else {
        if (!take('-n') || !take('-F')) deny()
        kind = 'search'
        query = value()
      }
      if (take('-g')) {
        pattern = value()
        if (!/^[\p{L}\p{N}*_. -]{1,120}$/u.test(pattern) || pattern.includes('**')) deny()
      }
      if (tokens.length) path = value()
      break
    default: return deny()
  }
  if (selection && (kind !== 'read' || count !== undefined)) return deny()
  if (tokens.length || /^(?:[\\/]|[a-z]:(?![\\/]))|[*?]|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(path)) deny()
  return { kind, path, pattern, query, count, selection: selection && { skip: Number(selection[1]), first: Number(selection[2]) } }
}

function requestedCommand(root: string, probe: PlanningProbe, check: () => void, input: string) {
  check()
  if (!probe.boundTo(root) || process.platform !== 'win32' || !process.env.SystemRoot) deny()
  const request = parse(input)
  probe.checkCommandText(input)
  return { ...request, target: resolve(root, request.path) }
}

export function approveReadonlyCommand(root: string, probe: PlanningProbe, check: () => void, input: string): ReadonlyCommand {
  return buildCommand(probe, check, requestedCommand(root, probe, check, input))
}

/** Pin exactly one file before the owner sees the requested line range. Directory,
 * hash and search operations keep the ordinary project-only preflight. */
export async function reviewReadonlyCommand(root: string, probe: PlanningProbe, check: () => void,
  input: string, signal: AbortSignal, pinRead: ReturnType<typeof makePinnedRead>): Promise<ReadonlyCommand> {
  signal.throwIfAborted()
  const request = requestedCommand(root, probe, check, input)
  const { target, selection, count } = request
  const first = (selection?.skip ?? 0) + 1
  const lock = request.kind === 'read' ? await pinRead(probe, target, signal, first,
    selection ? selection.skip + selection.first : count) : undefined
  return buildCommand(probe, () => { signal.throwIfAborted(); check() }, request, lock)
}

function buildCommand(probe: PlanningProbe, check: () => void, request: ReturnType<typeof requestedCommand>,
  readLock?: ReturnType<PlanningProbe['authorizeNativeText']>): ReadonlyCommand {
  const { kind, target, query, pattern, count, selection } = request
  const locks = readLock ? [readLock] : []
  const pin = (file: string) => locks.push(probe.authorizeNativeText(file, 1, undefined, false))
  const release = () => { for (const lock of locks.splice(0)) lock.close() }
  let released = false
  const close = () => {
    if (released) return
    released = true
    try {
      check()
      if (!readLock) probe.checkNativePath(target)
      if (!locks.every(lock => lock.validate())) throw new Error('文件版本变化，不能确认命令结果。')
    } finally { release() }
  }
  try {
    check()
    if (!readLock) probe.checkNativePath(target)
    else if (!readLock.validate()) deny()
    const directory = lstatSync(target).isDirectory()
    const command = (powershell: string, executable = ps(), args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', powershell]) => {
      if (!isAbsolute(executable) || !lstatSync(executable).isFile()) return deny()
      if (powershell.length > 30000 || args.join(' ').length + args.length * 2 > 30000) return narrow()
      check()
      return { powershell, executable, args, close }
    }
    // Use an ASCII wire representation only for the Windows App Server, which
    // otherwise loses non-OEM characters when redirecting PowerShell output.
    const encodedOutput = (script: string): ReadonlyCommand => ({ ...command(script, ps(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script + " | ForEach-Object { [int[]][char[]]([string]$_) -join ',' }"]),
      transport: 'utf16-codes' })
    const rg = (args: string[], powershell?: string) => {
      const executable = ripgrep()
      args = ['--no-config', '--no-follow', '--color=never', ...args]
      return command(powershell ?? '& ' + [executable, ...args].map(quote).join(' '), executable, args)
    }
    if (kind === 'location') return encodedOutput('(Get-Location).Path')
    if (kind === 'hash' || kind === 'read') {
      if (!readLock) pin(target)
      const selected = quote(target.replaceAll('\\', '/'))
      if (kind === 'hash') return command('(Get-FileHash -LiteralPath ' + selected + ').Hash')
      const read = 'Get-Content -LiteralPath ' + selected + ' -Encoding UTF8'
      if (selection) return encodedOutput(read + ' | Select-Object -Skip ' + selection.skip + ' -First ' + selection.first)
      // Windows PowerShell 5.1 may encode redirected output using the OEM code page.
      // App Server can invoke the installed UTF-8 reader directly without a shell.
      return rg(['--no-filename', '--no-line-number', ...count ? ['--max-count', String(count)] : [], '-e', '^', '--', target],
        read + (count ? ' -TotalCount ' + count : ''))
    }
    if (kind === 'search' && !directory) {
      if (pattern) return deny()
      pin(target)
      return rg(['--with-filename', '-n', '-F', '-e', query!, '--', target])
    }
    if (!directory) return deny()
    // Freeze the approved target set. No recursive content command ever receives
    // a directory, even if the directory gains another file during execution.
    const approved: string[] = [], pending = [target], started = Date.now()
    let length = 0
    while (pending.length) {
      const base = pending.pop()!
      probe.checkNativePath(base)
      const dir = opendirSync(base)
      try {
        for (let entry; (entry = dir.readSync());) {
          if (Date.now() - started > 10000) return narrow()
          const absolute = join(base, entry.name)
          if (entry.isSymbolicLink() || !entry.isDirectory() && !entry.isFile()) continue
          if (entry.isFile() && pattern && !matchesGlob(entry.name, pattern)) continue
          try {
            probe.checkNativePath(absolute)
            if (entry.isDirectory()) {
              if (kind !== 'directory') { pending.push(absolute); continue }
            } else pin(absolute)
          } catch {
            check()
            probe.checkRoot()
            continue // A protected name, unreadable file or secret never enters the command.
          }
          const name = kind === 'directory' ? entry.name : absolute.replaceAll('\\', '/')
          length += name.length + 4
          if (length > 29000) return narrow()
          approved.push(name)
        }
      } finally { dir.closeSync() }
    }
    if (kind === 'directory') {
      return encodedOutput('Get-ChildItem -Name -LiteralPath ' + quote(target) +
        ' | Where-Object { $_ -cin @(' + approved.map(quote).join(',') + ') }')
    }
    if (!approved.length) throw new CommandScopeError('no_targets')
    return rg([...(kind === 'files' ? ['--files'] : ['--with-filename', '-n', '-F', '-e', query!]), '--', ...approved])
  } catch (error) {
    release()
    check()
    if (error instanceof CommandScopeError) throw error
    return deny()
  }
}
