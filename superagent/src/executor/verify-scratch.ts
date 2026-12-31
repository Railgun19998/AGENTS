/** Only the host owns the allocation. A worker may have already removed its own leaf. */
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync, type BigIntStats } from 'node:fs'
import { join, relative } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ClusterError } from '../cluster/model.ts'

function identity(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':')
}
function directoryIdentity(path: string) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isDirectory() || stat.isSymbolicLink() || relative(path, realpathSync(path)))
    throw new ClusterError(409, 'unsafe_scratch', '验证临时目录存在链接或路径已变化。')
  return identity(stat)
}
function exclusiveDirectory(path: string) {
  try { mkdirSync(path, { mode: 0o700 }); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error }
}

export function scratchArea(root: string, assignment: string, parents: Map<string, string>, reserved?: string, retry?: (prior: string, next: string) => void) {
  const rootId = directoryIdentity(root), parent = join(root, '.agents-verify')
  const createdParent = exclusiveDirectory(parent), parentId = directoryIdentity(parent)
  if (createdParent) parents.set(parent, parentId)
  const stable = () => directoryIdentity(root) === rootId && directoryIdentity(parent) === parentId
  for (let i = 0; i < 10; i++) {
    const name = reserved ?? assignment.replace(/[^a-z0-9_-]/gi, '_') + '-' + randomUUID()
    if (!/^[a-z0-9_-]+$/i.test(name)) throw new Error('验证临时目录名称无效。')
    const path = join(parent, name)
    if (!stable()) throw new ClusterError(409, 'unsafe_scratch', '验证临时目录的上级路径已变化。')
    if (!exclusiveDirectory(path)) {
      if (reserved) {
        if (!retry) throw new Error('预留的验证临时目录已存在。')
        const next = assignment.replace(/[^a-z0-9_-]/gi, '_') + '-' + randomUUID()
        retry('.agents-verify/' + reserved, '.agents-verify/' + next)
        reserved = next
      }
      continue
    }
    const id = directoryIdentity(path)
    const status = (): 'present' | 'absent' | 'unsafe' => {
      try {
        if (!stable()) return 'unsafe'
        if (lstatSync(path, { throwIfNoEntry: false }))
          return directoryIdentity(path) === id && stable() ? 'present' : 'unsafe'
        // Do not mistake a rename within the shared parent for cleanup. Inspect identities
        // only, never traverse another worker's directory or follow a link.
        for (const sibling of readdirSync(parent, { withFileTypes: true })) {
          if (!sibling.isDirectory() || sibling.isSymbolicLink()) continue
          const stat = lstatSync(join(parent, sibling.name), { bigint: true, throwIfNoEntry: false })
          if (stat && identity(stat) === id) return 'unsafe'
        }
        return stable() && !lstatSync(path, { throwIfNoEntry: false }) ? 'absent' : 'unsafe'
      } catch { return 'unsafe' }
    }
    return { path, createdParent, relative: '.agents-verify/' + name, status, async cleanup() {
      for (let attempt = 0; ; attempt++) {
        try {
          const state = status()
          if (state === 'unsafe') throw new Error('目录身份已变化')
          if (state === 'absent') break
          rmSync(path, { recursive: true })
          if (!stable() || lstatSync(path, { throwIfNoEntry: false })) throw new Error('无法确认目录已清理')
          break
        } catch (error) {
          if (attempt >= 4 || !['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
          await delay(50 * 2 ** attempt)
        }
      }
      if (parents.get(parent) === parentId && stable()) {
        try { rmdirSync(parent); parents.delete(parent) }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw error }
      }
    } }
  }
  throw new ClusterError(409, 'scratch_collision', '无法排他创建验证临时目录。')
}
