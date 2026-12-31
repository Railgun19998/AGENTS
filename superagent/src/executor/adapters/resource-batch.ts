/** Host-side mutations only. This is not an additional model tool or a way to
 * grant file permissions. Read a snapshot, compute changes, then submit once. */
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { canonical, fileObjectId, fingerprint, normalizeFilePath } from '../../cluster/file-storage.ts'
import { pathsOverlap, projectFileScope } from '../../cluster/file-handoff.ts'
import type { NativeSession } from './native-session.ts'
import { maxMutationBytes, publishMutation, type ResourceToolEvent } from './resource-tools.ts'

export type MutationIntent = { kind: 'write' | 'delete' | 'mkdir'; path: string } | { kind: 'move'; path: string; to: string }
/** Records the exact committed subset of a failed batch so recovery never has to replay it. */
export class BatchMutationError extends Error {
  constructor(readonly applied: readonly MutationIntent[], cause: unknown) {
    super(applied.length ? '部分变更已落盘，请按实际清单核对，禁止整组重放。'
      : '变更前核对失败。请重新读取目标并核对授权。', { cause })
  }
}

interface Entry { path: string; object: string; directory: boolean; stamp: string; digest?: string; mode: number }
const stale = () => new Error('project_version_changed: 文件、目录或版本与申请时不一致。')
function safe(root: string, path: string) {
  const target = resolve(root, path)
  if (normalizeFilePath(path) !== path || projectFileScope(root, path) !== canonical(target)) throw stale()
  return target
}
function inspect(root: string, path: string) {
  const entries: Entry[] = []
  let bytes = 0
  function visit(name: string) {
    const target = safe(root, name)
    const stat = lstatSync(target, { bigint: true, throwIfNoEntry: false })
    if (!stat) {
      if (name !== path) throw stale()
      return
    }
    const directory = stat.isDirectory()
    if (entries.length >= 10000 || !directory && (!stat.isFile() || stat.nlink !== 1n) ||
      !directory && (bytes += Number(stat.size)) > 128 * 1024 * 1024) throw new Error('操作范围含不受支持的对象或过大，请缩小范围。')
    const object = fileObjectId(target)
    const stamp = (s: import('node:fs').BigIntStats) => [s.dev, s.ino, s.birthtimeNs, s.ctimeNs, s.mtimeNs, s.size].join(':')
    const entry = { path: name, object, directory, stamp: stamp(stat), mode: Number(stat.mode & 0o777n),
      digest: directory ? undefined : fingerprint(target).sha256 }
    entries.push(entry)
    if (directory) for (const child of readdirSync(target).sort()) visit(name + '/' + child)
    if (stamp(lstatSync(target, { bigint: true })) !== entry.stamp) throw stale()
  }
  visit(path)
  return { parent: fileObjectId(dirname(safe(root, path))), entries }
}

/** Each path is project-relative, disjoint and has an existing parent. New
 * directories are explicit operations. Moving never replaces a destination. */
export function captureMutationBatch(session: NativeSession, operations: readonly MutationIntent[]) {
  const grant = session.resource
  const root = realpathSync(session.directory), rootId = fileObjectId(root)
  const full = session.permission_mode === 'full'
  const live = () => {
    session.assertWork?.()
    if (!grant || session.resource !== grant || session.read_only || session.purpose || session.peer_answer ||
      full !== (session.permission_mode === 'full') || realpathSync(session.directory) !== root || fileObjectId(root) !== rootId)
      throw new Error('文件变更权限或工作目录已失效。')
  }
  live()
  if (!operations.length || operations.length > 128) throw new Error('一次变更需要 1 至 128 项操作。')
  const steps = structuredClone(operations)
  const inputs: Record<string, string | null> = Object.create(null)
  const targets = new Map<string, ReturnType<typeof inspect>>()
  const add = (path: string) => {
    const target = safe(root, path)
    if ([...targets.keys()].some(name => pathsOverlap(resolve(root, name), target))) throw new Error('变更范围不能重复或相互包含。')
    const state = inspect(root, path)
    targets.set(path, state)
    return state.entries[0]
  }
  for (const step of steps) {
    const current = add(step.path)
    if (step.kind === 'write') {
      if (!current) inputs[step.path] = null
      else {
        if (current.directory || lstatSync(safe(root, step.path)).size > maxMutationBytes) throw stale()
        const data = readFileSync(safe(root, step.path))
        if (createHash('sha256').update(data).digest('hex') !== current.digest || data.includes(0)) throw stale()
        inputs[step.path] = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
      }
    } else if (step.kind === 'mkdir') {
      if (current) throw stale()
    } else if (step.kind === 'move') {
      if (!current || add(step.to)) throw stale()
    } else if (step.kind !== 'delete' || !current) throw stale()
  }
  const paths = Object.freeze([...targets.keys()])
  let submitted = false
  return { paths, inputs: Object.freeze(inputs), async commit(callId: string, signal: AbortSignal, contents: Record<string, string> = {}) {
    if (submitted || !callId) throw new Error('同一次文件变更不能重复提交。')
    submitted = true
    const applied: MutationIntent[] = []
    const prepared = new Map<string, Buffer>()
    const active = () => { signal.throwIfAborted(); live() }
    const check = (path: string) => {
      active()
      if (JSON.stringify(inspect(root, path)) !== JSON.stringify(targets.get(path))) throw stale()
    }
    const notify = (phase: ResourceToolEvent['phase']) => grant!({ callId, phase, kind: 'write', paths: [...paths], full })
    const verify = async () => { active(); await notify('check'); active() }
    const beforeChange = (path: string) => {
      if (applied.length) check(path)
      else for (const member of paths) check(member)
    }
    try {
      active()
      for (const path of Object.keys(inputs)) {
        const value = contents[path]
        if (!Object.hasOwn(contents, path) || typeof value !== 'string' || Buffer.byteLength(value) > maxMutationBytes)
          throw new Error('缺少受控写入内容或超出文件大小限制。')
        prepared.set(path, Buffer.from(value))
      }
      if (prepared.size !== Object.keys(contents).length) throw new Error('提交内容含未申请的文件。')
      await notify('acquire')
      try {
        await verify()
        for (const path of paths) check(path)
        for (const step of steps) {
          await verify()
          const target = safe(root, step.path)
          const baseline = targets.get(step.path)!
          beforeChange(step.path)
          if (step.kind === 'write') {
            await publishMutation(target, prepared.get(step.path)!, baseline.entries[0]?.mode, verify,
              () => beforeChange(step.path), () => applied.push(step))
          } else if (step.kind === 'move') {
            check(step.to)
            renameSync(target, safe(root, step.to))
            applied.push(step)
          } else if (step.kind === 'mkdir') {
            mkdirSync(target)
            applied.push(step)
          } else {
            // Remove only the objects observed during capture. A late new
            // member makes rmdir fail rather than authorizing recursive loss.
            for (const entry of [...baseline.entries].reverse()) {
              active()
              const file = safe(root, entry.path)
              if (fileObjectId(file) !== entry.object) throw stale()
              if (entry.directory) rmdirSync(file)
              else {
                if (JSON.stringify(inspect(root, entry.path).entries[0]) !== JSON.stringify(entry)) throw stale()
                unlinkSync(file)
              }
              applied.push({ kind: 'delete', path: entry.path })
            }
          }
        }
      } finally { await notify('release') }
      return { applied }
    } catch (error) { throw new BatchMutationError(applied, error) }
  } }
}
