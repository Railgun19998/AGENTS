/** Project paths retain one identity across local, Conda and container tool surfaces. */
import { lstatSync, realpathSync } from 'node:fs'
export { writePaths } from './model.ts'
import { dirname, isAbsolute, posix, relative, resolve } from 'node:path'
import { canonical, fileRootId, isWithin, normalizeFilePath } from './file-storage.ts'
import type { DeliveryArtifact } from './delivery-model.ts'
import { independentVerification, writePaths, type ExecutionEnvelope, type PlanStep } from './model.ts'
import { ClusterError, type ProjectEnvironment } from './model.ts'

/** Carry only the registered input identity, never an absolute host path or file contents. */
export class HandoffFileError extends ClusterError {
  readonly relative_path?: string
  constructor(failure: ClusterError, path: string, readonly artifact_id: string) {
    super(failure.status, failure.code, failure.message)
    try { this.relative_path = normalizeFilePath(path) }
    catch { /* Keep the original error code even when a legacy locator is unsafe to display. */ }
  }
}

// The native call expands Windows short names, even if only a parent exists.
const physical = (path: string) => process.platform === 'win32' ? realpathSync.native(path) : realpathSync(path)
export function projectFileScope(directory: string, source: string): string {
  return scopeFromRoot(physical(directory), source)
}
/** Resolve the common physical root once per check, never across a wait or acquisition. */
export function matchProjectClaims(directory: string, claims: FileClaim[]) {
  const root = physical(directory)
  return canonical(root) === directory && claims.every(({ path }) => isWithin(root, path) &&
    scopeFromRoot(root, relative(root, path) || '.') === path)
}
/** Validate existing ancestors too: missing outputs must not bypass junction/alias checks. */
function scopeFromRoot(root: string, source: string): string {
  const path = source === '.' ? '.' : normalizeFilePath(source)
  let target = root
  for (const part of path === '.' ? [] : path.split('/')) {
    target = resolve(target, part)
    let stat
    try { stat = lstatSync(target) } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    if (stat.isSymbolicLink()) throw new ClusterError(403, 'denied', '文件声明不能经过链接或 junction。')
    if (stat.isFile() && stat.nlink !== 1) throw new ClusterError(403, 'denied', '文件声明不能使用硬链接别名。')
    target = physical(target)
    if (process.platform === 'win32') normalizeFilePath(relative(root, target))
    if (!isWithin(root, target)) throw new ClusterError(403, 'denied', '文件声明超出项目范围。')
  }
  return canonical(target)
}
/** A schema-16 reservation can still contain a DOS short name, including a
 * parent of an output which does not exist yet. Never rewrite the old row. */
export function storedPath(path: string) {
  if (process.platform !== 'win32' || !/~\d/.test(path) || !isAbsolute(path)) return canonical(path)
  let existing = path
  while (true) {
    try { return canonical(resolve(realpathSync.native(existing), relative(existing, path))) }
    catch {
      const parent = dirname(existing)
      if (parent === existing) return canonical(path)
      existing = parent
    }
  }
}
export const pathsOverlap = (a: string, b: string): boolean => {
  if (a === b || isWithin(a, b) || isWithin(b, a)) return true
  if (process.platform !== 'win32' || !/~\d/.test(a) && !/~\d/.test(b)) return false
  const left = storedPath(a), right = storedPath(b)
  return isWithin(left, right) || isWithin(right, left)
}

/** Working bytes are only for a declared input edited in place under the same output and write grant. */
export function editableInputs(step: PlanStep, envelope: ExecutionEnvelope, inputs: DeliveryArtifact[]) {
  if (!step.input_files?.length || !step.output_files?.length || independentVerification(step) ||
    envelope.tools.includes('native-read-only')) return []
  const root = envelope.working_directory, scope = (path: string) => projectFileScope(root, path)
  const declared = new Set(step.input_files.map(i => scope(i.path)))
  const outputs = new Set(step.output_files.map(scope)), writes = writePaths(step).map(scope)
  return inputs.filter(file => {
    if (!file.path || !file.file || file.file.relative_path !== file.path || file.file.root_id !== fileRootId(root, 'project') ||
      step.reference_artifact_ids?.includes(file.id) || step.reuse_artifact_ids?.includes(file.id)) return false
    const path = scope(file.path)
    return declared.has(path) && outputs.has(path) && writes.some(write => isWithin(write, path))
  })
}
export interface FileClaim { path: string; write: boolean; stable?: boolean }
export function fileConflict(left: FileClaim[], right: FileClaim[]) {
  return left.some(a => (a.write || a.stable) && right.some(b =>
    (b.write || b.stable) && (a.write || b.write) && pathsOverlap(a.path, b.path)))
}
/** Compare canonical host paths, including directory prefixes and Windows case/short-name aliases. */
export class FileWriteCoordinator {
  private readonly active = new Map<string, FileClaim[]>()
  conflict(claims: FileClaim[]): boolean {
    return [...this.active.values()].some(held => fileConflict(held, claims))
  }
  acquire(id: string, claims: FileClaim[]): void {
    if (this.conflict(claims)) throw new ClusterError(409, 'write_conflict', '文件或目录与其他工作项重叠，正在排队。')
    this.active.set(id, claims.filter(claim => claim.write || claim.stable))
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
