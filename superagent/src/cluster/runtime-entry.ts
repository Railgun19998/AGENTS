/** Resolve the same executable for the status card and the actual text session. */
import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { isApiRuntime, type RuntimeId, type RuntimeProfile } from './model.ts'
import { createRequire } from 'node:module'

const cache = new Map<string, { at: number; path: string }>()
export function runtimeEntry(id: RuntimeId, configured = ''): NonNullable<RuntimeProfile['entry']> {
  if (isApiRuntime(id)) return { path: configured, source: configured ? 'configuration' : 'missing', available: !!configured }
  if (id === 'dsh' && !configured) {
    try { return { path: createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'), source: 'environment', available: true } }
    catch { return { path: '', source: 'missing', available: false } }
  }
  const environment = id === 'codex_app_server' ? process.env.CLUSTER_CODEX_BINARY : id === 'antigravity_cli' ? process.env.CLUSTER_AGY_BINARY : ''
  const explicit = configured || environment
  const command = explicit || ({ codex_app_server: 'codex', antigravity_cli: 'agy', dsh: 'dsh', claude_cli: 'claude' } as const)[id]
  const source = configured ? 'configuration' : environment ? 'environment' : 'path'
  if (isAbsolute(command)) {
    let available = false
    try { available = statSync(command).isFile() } catch { /* Missing paths remain visible. */ }
    return { path: command, source, available }
  }
  if (!/^[\w.-]+$/.test(command)) return { path: command, source: 'missing', available: false }
  const key = `${process.env.PATH}:${command}`, previous = cache.get(key)
  let path = previous && Date.now() - previous.at < 30000 ? previous.path : ''
  if (!previous || Date.now() - previous.at >= 30000) {
    if (process.platform === 'win32') {
      try { path = execFileSync('where.exe', [command.endsWith('.exe') ? command : `${command}.exe`],
        { encoding: 'utf8', windowsHide: true, timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\r?\n/)[0] ?? '' } catch { path = '' }
      // The official npm installation may expose only a PowerShell/cmd shim on PATH. Resolve its native executable,
      // rather than launching an argument-interpolating shell wrapper.
      if (!path && id === 'claude_cli' && command === 'claude') path = (process.env.PATH ?? '').split(delimiter)
        .map(part => join(part, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')).find(candidate => existsSync(candidate)) ?? ''
    } else path = (process.env.PATH ?? '').split(delimiter).map(part => join(part, command)).find(candidate => existsSync(candidate)) ?? ''
    cache.set(key, { at: Date.now(), path })
  }
  return { path: path || explicit || '', source: path ? source : explicit ? source : 'missing', available: !!path }
}
