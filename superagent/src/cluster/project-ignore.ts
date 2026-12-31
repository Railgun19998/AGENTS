/** Shared fallback for local observations and projects without a Git index. */
import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const GITIGNORE_MAX_BYTES = 256 * 1024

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

export function loadGitignore(root: string, parent?: (relPath: string, isDir: boolean) => boolean) {
  const prior = parent ?? (() => false)
  const rules: { regex: RegExp; negated: boolean; dirOnly: boolean }[] = []
  try {
    const file = join(root, '.gitignore')
    const stat = lstatSync(file)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size > GITIGNORE_MAX_BYTES) return prior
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
  if (!rules.length) return prior
  return (relPath: string, isDir: boolean) => {
    let matched = prior(relPath, isDir)
    for (const rule of rules) {
      if (rule.dirOnly && !isDir) continue
      if (rule.regex.test(relPath)) matched = !rule.negated
    }
    return matched
  }
}
