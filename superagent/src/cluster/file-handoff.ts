/** Project paths retain one identity across local, Conda and container tool surfaces. */
import { lstatSync, realpathSync } from 'node:fs'
import { independentVerification } from './model.ts'
import { isAbsolute, posix, relative, resolve } from 'node:path'
import { canonical, isWithin, normalizeFilePath } from './file-storage.ts'
import { ClusterError, type PlanStep, type ProjectEnvironment } from './model.ts'

/** Validate existing ancestors too: missing outputs must not bypass junction/alias checks. */
export function projectFileScope(directory: string, source: string): string {
  const root = realpathSync(directory), path = source === '.' ? '.' : normalizeFilePath(source)
  let target = root
  for (const part of path === '.' ? [] : path.split('/')) {
    target = resolve(target, part)
    let stat
    try { stat = lstatSync(target) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    if (stat.isSymbolicLink()) throw new ClusterError(403, 'denied', '文件声明不能经过链接或 junction。')
    if (stat.isFile() && stat.nlink !== 1) throw new ClusterError(403, 'denied', '文件声明不能使用硬链接别名。')
    target = realpathSync(target)
    if (!isWithin(root, target)) throw new ClusterError(403, 'denied', '文件声明超出项目范围。')
  }
  return canonical(target)
}
export function writePaths(step: PlanStep, readOnly = false): string[] {
  return readOnly ? [] : step.write_paths ?? (independentVerification(step) ? [] : step.output_files ?? ['.'])
}
export const pathsOverlap = (a: string, b: string): boolean => isWithin(a, b) || isWithin(b, a)
export interface FileClaim { path: string; write: boolean }
/** Compare canonical host paths, including directory prefixes and Windows case/short-name aliases. */
export class FileWriteCoordinator {
  private readonly active = new Map<string, FileClaim[]>()
  conflict(claims: FileClaim[]): boolean {
    return [...this.active.values()].some(held => held.some(a => claims.some(b => (a.write || b.write) && pathsOverlap(a.path, b.path))))
  }
  acquire(id: string, claims: FileClaim[]): void {
    if (this.conflict(claims)) throw new ClusterError(409, 'write_conflict', '文件或目录与其他工作项重叠，正在排队。')
    this.active.set(id, claims)
  }
  release(id: string): void { this.active.delete(id) }
  ownedByOther(id: string, path: string): boolean {
    return [...this.active].some(([owner, claims]) => owner !== id && claims.some(claim => claim.write && pathsOverlap(claim.path, path)))
  }
}
export function projectRuntimePath(directory: string, path: string, environment?: ProjectEnvironment): string {
  const rel = normalizeFilePath(path)
  projectFileScope(directory, rel)
  return environment?.kind === 'docker' ? posix.join(environment.directory, rel) : resolve(directory, rel)
}
/** Only the verified project bind is mapped; unrelated container paths are never guessed. */
export function projectHostPath(directory: string, path: string, environment?: ProjectEnvironment): string {
  if (environment?.kind === 'docker' && path.startsWith('/')) {
    if (path.split('/').includes('..')) throw new ClusterError(403, 'denied', '容器路径不能包含越界分量。')
    const rel = posix.relative(environment.directory, path)
    const normalized = normalizeFilePath(rel)
    projectFileScope(directory, normalized)
    return normalized
  }
  const rel = normalizeFilePath(isAbsolute(path) ? relative(realpathSync(directory), path) : path)
  projectFileScope(directory, rel)
  return rel
}
