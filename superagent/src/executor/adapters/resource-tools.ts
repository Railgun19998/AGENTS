/** A tool never owns granting authority. A DSH worker sends the same lifecycle
 * over its private per-run IPC channel as in-process API tools. */
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { closeSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { canonical, fileObjectId, isWithin } from '../../cluster/file-storage.ts'
import { projectFileScope } from '../../cluster/file-handoff.ts'
import { executionGit, gitProbeEnvironment } from './worktree-runtime.ts'
import type { NativeSession } from './native-session.ts'

export interface ResourceToolEvent {
  phase: 'acquire' | 'check' | 'release' | 'unknown'
  kind: 'write' | 'edit' | 'command'
  callId: string
  paths: string[]
  full: boolean
  /** Added by the host from its own ChildProcess, never read from the wire. */
  workerPid?: number
}
export const resourceRequest = 'agents/resource-tool'
/** Host permission to skip review is independent of the OS sandbox. */
export function unrestrictedTools(session: NativeSession) {
  return session.permission_mode === 'full' && !session.resourceBoundary && !session.isolated_workspace && !session.direct_workspace && !session.purpose
}
export function isolatedCommand(session: NativeSession) {
  return (session.isolated_workspace === true || session.direct_workspace === true) && session.resourceBoundary === 'workspace' && !!session.resource &&
    !!session.resourcePaths?.length && !session.read_only && !session.purpose && !session.peer_answer &&
    session.network_access && session.environment?.kind !== 'docker'
}
type ProcessScope = { active: () => void; handles: SubprocessHandle[]; admitted: number; sealed: boolean; directory: string; readOnly: boolean
  git?: ReturnType<typeof executionGit> }
const executing = new AsyncLocalStorage<ProcessScope>()
export function commandEnvironment<T extends { env?: NodeJS.ProcessEnv }>(spec: T) {
  return executing.getStore()?.git ? { ...spec, env: gitProbeEnvironment(spec.env) } : spec
}
/** A report is a file-tool grant only. The host independently verifies the
 * allocation for this exact assignment before admitting the shell. */
export function verifierScratch(paths: readonly string[]) {
  const candidates = paths.filter(path => /^\.agents-verify(?:[\\/]|$)/i.test(path))
  if (!paths.includes('.') && candidates.length === 1 && /^\.agents-verify\/[a-zA-Z0-9_-]+$/.test(candidates[0]!))
    return candidates[0]
}
function commandPath(session: NativeSession) {
  const approved = session.resourcePaths
  if (!approved) return '.'
  if (approved.length > 1 && session.formal_worker && isolatedCommand(session)) {
    const scratch = verifierScratch(approved)
    if (scratch) return scratch
  }
  if (approved.length !== 1 || !approved[0]) throw new Error('此命令需要唯一已批准目录，不能扩大批准范围。请使用受控文件工具。')
  return approved[0]
}

/** DSH can restore a session's original cwd and sandbox/mode from history.
 * Bind the actual shell executor to this command's lease, independently of
 * that history. Only the approved directory and its children are writable. */
export function reservedShell(Shell: any, session: NativeSession) {
  function current() {
    const scope = executing.getStore()
    if (!scope || scope.sealed) throw new Error(denied)
    scope.active()
    return { root: scope.directory, mode: scope.readOnly ? 'read-only' : 'workspace-write' }
  }
  return class ReservedShell extends Shell {
    resolve(request: any) {
      const { root, mode } = current()
      const policy = request.sandboxPolicy ?? this.ctx.sandboxPolicy.resolve()
      if (policy.mode !== mode) throw new Error('原会话的命令权限与本轮授权不符，未执行。')
      const cwd = resolve(session.directory, request.workdir ?? '.')
      const workdir = canonical(cwd) === canonical(session.directory) ? root : cwd
      if (!isWithin(root, realpathSync(workdir))) throw new Error('命令的工作目录超出本轮授权，未执行。')
      return super.resolve({ ...request, workdir, sandboxPolicy: { ...policy, workspaceRoot: root } })
    }
    async execute(spec: any) {
      const { root, mode } = current()
      if (spec.sandboxPolicy?.workspaceRoot !== root || spec.sandboxPolicy.mode !== mode ||
          !isWithin(root, realpathSync(spec.workdir))) throw new Error(denied)
      return super.execute(spec)
    }
  }
}

/** The command's return code covers the direct process only. Retain each
 * provider-owned range until the job (including descendants) is empty. */
export function requireCommandContainment<T>(mode: T): T {
  const scope = executing.getStore()
  if (!scope) return mode
  if (scope.sealed || !['windows-job', 'linux-scope'].includes(String(mode)))
    throw new Error('当前命令没有完整的子进程退出跟踪，未启动。')
  // Admission precedes the native launcher. An exception between launching
  // and returning its handle must not be treated as proof of no subprocess.
  scope.admitted++
  return mode
}
export function managedSpawn<T extends SubprocessHandle>(start: () => T): T {
  const scope = executing.getStore()
  if (!scope) return start()
  scope.active()
  if (scope.sealed) throw new Error('命令执行已结束，未启动额外进程。')
  const handle = start()
  scope.handles.push(handle)
  return handle
}
/** Separate correlation from the model's call ID. The outer IPC handler also
 * matches the worker's run ID, including on reused processes. */
export function dshResourceBridge(session: NativeSession | undefined, pid: number | undefined, live: () => boolean) {
  const grant = session?.resource
  const active = new Map<string, string>()
  const ended = new Set<string>()
  return async (params: Partial<ResourceToolEvent> | undefined) => {
    const { phase, kind, callId, paths, full } = params ?? {}
    if (!session || !grant || !pid || !phase || !['acquire', 'check', 'release', 'unknown'].includes(phase) ||
      !kind || !['write', 'edit', 'command'].includes(kind) || typeof callId !== 'string' || !callId || callId.length > 512 ||
      typeof full !== 'boolean' || !Array.isArray(paths) || paths.length !== 1 || typeof paths[0] !== 'string' ||
      !paths[0] || paths[0].length > 32767) throw new Error(denied)
    const identity = JSON.stringify([kind, paths, full])
    const final = phase === 'release' || phase === 'unknown'
    if (ended.has(callId) || (phase === 'acquire' ? active.has(callId) : active.get(callId) !== identity)) throw new Error(denied)
    if (final) ended.add(callId)
    else {
      if (!live() || session.resource !== grant || kind === 'command' &&
          (paths[0] !== commandPath(session) || session.permission_mode === 'full' && !full ||
            full && !isolatedCommand(session) || session.resourceBoundary && (!session.network_access || session.read_only))) throw new Error(denied)
      session.assertWork?.()
    }
    const event = { phase, kind, callId, paths, full, workerPid: pid }
    if (phase === 'acquire') active.set(callId, 'pending')
    await grant(event)
    if (phase === 'acquire') active.set(callId, identity)
    if (final) active.delete(callId)
    else if (!live() || session.resource !== grant) throw new Error(denied)
    return true
  }
}
export function dshWorkerResource(request: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  connected: () => boolean): NonNullable<NativeSession['resource']> {
  return async event => {
    if (!connected() || await request(resourceRequest, { ...event }) !== true || !connected()) throw new Error(denied)
  }
}
const changed = 'project_version_changed: 文件对象、路径或内容已变化。本次未写入，请重新读取并按新版本生成修改。'
const denied = '写入范围或宿主授权无法核实，本次未写入。'
export const maxMutationBytes = 2 * 1024 * 1024
type Mutation = { file_path: string; content?: string; old_string?: string; new_string?: string; replace_all?: boolean }
type Observation = { version: string; digest: string }
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const version = (s: import('node:fs').BigIntStats) => [s.dev, s.ino, s.birthtimeNs, s.ctimeNs, s.mtimeNs, s.size].join(':')
function identity(path: string) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!info) return
  if (!info.isFile() || info.nlink !== 1n || info.size > BigInt(maxMutationBytes)) throw new Error('仅可修改不超过 2 MiB 的普通文件，不允许链接或别名。')
  return version(info)
}
function verify(path: string, expected: Observation) {
  if (identity(path) !== expected.version) throw new Error(changed)
  const current = snapshot(path, expected.version)
  if (current.digest !== expected.digest) throw new Error(changed)
  return current
}
function snapshot(path: string, prior: string) {
  const fd = openSync(path, 'r')
  try {
    const info = fstatSync(fd, { bigint: true })
    if (version(info) !== prior || !info.isFile() || info.nlink !== 1n) throw new Error(changed)
    const data = readFileSync(fd)
    if (version(fstatSync(fd, { bigint: true })) !== prior || identity(path) !== prior) throw new Error(changed)
    return { version: prior, digest: digest(data), data, mode: Number(info.mode & 0o777n) }
  } finally { closeSync(fd) }
}

/** The Windows ACL command runner documents hard-link aliases as a gap.
 * Check the entire reserved tree only for unrestricted-in-root commands.
 * Targeted file tools never enumerate unrelated project directories. */
export async function assertCommandWorkspace(session: NativeSession, active: () => void) {
  active()
  const root = realpathSync(session.directory), original = fileObjectId(root)
  const directories = [root]
  try {
    while (directories.length) {
      const directory = directories.pop()!
      active()
      const entries = await readdir(directory)
      for (let i = 0; i < entries.length; i += 32) {
        active()
        await Promise.all(entries.slice(i, i + 32).map(async name => {
          const file = join(directory, name), info = await lstat(file)
          if (info.isDirectory()) directories.push(file)
          else if (!info.isFile() || info.nlink !== 1) throw new Error(denied)
        }))
      }
    }
  } catch {
    active()
    throw new Error('工作区含链接、硬链接或无法核实的目录，不能安全执行任意命令。请使用能检查目标路径的文件工具。')
  }
  active()
  if (realpathSync(session.directory) !== root || fileObjectId(root) !== original) throw new Error(changed)
}

/** Shared same-directory publication for single edits and whole-set callers.
 * The callback must finish every asynchronous check before returning. */
export async function publishMutation(target: string, data: Buffer, mode: number | undefined, check: () => Promise<void>,
  recheck: () => void, onPublished?: () => void) {
  const parent = dirname(target), directoryId = fileObjectId(parent)
  const temporary = join(parent, '.agents-write-' + randomUUID())
  const fd = openSync(temporary, 'wx', mode ?? 0o600)
  let staged: import('node:fs').BigIntStats, tmpId = '', published = false
  try {
    try {
      staged = fstatSync(fd, { bigint: true })
      tmpId = [staged.dev, staged.ino, staged.birthtimeNs].join(':')
      writeFileSync(fd, data)
      fsyncSync(fd)
    } finally { closeSync(fd) }
    await check()
    // No asynchronous gap between the final version check and commit.
    // link (create-only) also rejects an outside creator racing the commit.
    if (fileObjectId(parent) !== directoryId || fileObjectId(temporary) !== tmpId || !identity(temporary) ||
      digest(readFileSync(temporary)) !== digest(data)) throw new Error(changed)
    recheck()
    if (mode !== undefined) {
      // Do not let directory-level rename rights bypass a write-protected file.
      closeSync(openSync(target, 'r+'))
      renameSync(temporary, target)
    } else linkSync(temporary, target)
    published = true
    onPublished?.()
  } finally {
    if (tmpId && (!published || mode === undefined) && fileObjectId(parent) === directoryId && fileObjectId(temporary) === tmpId) unlinkSync(temporary)
  }
  const version = identity(target)
  // NTFS can inherit a previous name's creation time on a rename. Check the
  // volume and ID of the staged handle, then record the new complete version.
  const saved = lstatSync(target, { bigint: true })
  if (!version || saved.dev !== staged.dev || saved.ino !== staged.ino || digest(readFileSync(target)) !== digest(data))
    throw new Error('文件已提交，但写后核对失败。请检查实际内容，不要重放操作。')
  return { version, digest: digest(data) }
}

/** Owns one turn's file observations and correlates tool calls with their host grants. */
export class ToolResources {
  // One invocation only, including its one-shot escalations. An old conversation,
  // a lookalike path, or an earlier turn's text cannot supply an edit baseline.
  private readonly seen = new Map<string, Observation>()
  private readonly issued = new Set<string>()
  private readonly root: string
  private readonly rootId: string
  constructor(directory: string) {
    this.root = realpathSync(directory)
    this.rootId = fileObjectId(this.root)
  }
  private file(session: NativeSession, input: string) {
    if (typeof input !== 'string' || !input.trim() || /[\x00-\x1f]|^(?:[\\/]{2}|[a-z]:[^\\/])/i.test(input)) throw new Error(denied)
    if (canonical(realpathSync(session.directory)) !== canonical(this.root) || fileObjectId(this.root) !== this.rootId) throw new Error(changed)
    const target = resolve(this.root, input)
    const path = relative(this.root, target).split(sep).join('/')
    if (!isWithin(this.root, target)) {
      // Standalone SDK users can supply their own full grant. A bound host
      // never translates that into a grant outside its coordinated workspace.
      if (session.resource || session.resourceBoundary || session.permission_mode !== 'full' || isAbsolute(path) || canonical(realpathSync(dirname(target))) !== canonical(dirname(target))) throw new Error(denied)
    } else if (input.split(/[\\/]/).includes('..') || projectFileScope(this.root, path) !== canonical(target)) throw new Error(denied)
    return { target, path, key: canonical(target) }
  }
  /** Pair a successful tool read with the object seen on both sides. A large
   * or read-only attachment remains readable but confers no mutation rights. */
  async read<T extends { isError?: boolean }>(session: NativeSession, input: unknown, body: () => Promise<T>) {
    if (typeof input !== 'string') return body()
    let before
    try {
      const file = this.file(session, input)
      before = { ...file, version: identity(file.target) }
    } catch { return body() }
    const result = await body()
    if (before.version && !result.isError) {
      if (this.file(session, input).key !== before.key) throw new Error(changed)
      const { version, digest } = snapshot(before.target, before.version)
      this.seen.set(before.key, { version, digest })
    } else if (!before.version && result.isError && identity(before.target) === undefined) this.seen.delete(before.key)
    return result
  }
  private owner(session: NativeSession, callId: string, kind: ResourceToolEvent['kind'], path: string, active: () => void) {
    active()
    const { resource, permission_mode, read_only, network_access, resourceBoundary, isolated_workspace, direct_workspace } = session
    if (resourceBoundary && !resource || session.purpose || session.peer_answer || read_only && kind !== 'command') throw new Error(denied)
    if (!callId || this.issued.has(callId)) throw new Error('重复工具调用，不会再次执行。')
    this.issued.add(callId)
    const current = () => {
      active()
      if (session.resource !== resource || session.permission_mode !== permission_mode || session.read_only !== read_only ||
          session.network_access !== network_access || session.resourceBoundary !== resourceBoundary ||
          session.isolated_workspace !== isolated_workspace || session.direct_workspace !== direct_workspace || session.purpose || session.peer_answer)
        throw new Error(denied)
    }
    // A revoked grant cannot authorize further work. Its own terminal receipt
    // must still go back to the original channel, never to a replacement.
    const notify = (phase: ResourceToolEvent['phase']) => resource?.({ phase, kind, callId, paths: [path], full: permission_mode === 'full' })
    return { notify, current, async check() { current(); await notify('check'); current() } }
  }
  async command<T extends { isError?: boolean; value?: unknown }>(session: NativeSession, callId: string, active: () => void, body: () => Promise<T>) {
    const path = commandPath(session)
    const directory = resolve(this.root, path)
    if (projectFileScope(this.root, path) !== canonical(directory) || !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory())
      throw new Error('命令授权必须是已存在的独立目录。请改用受控文件工具。')
    const directoryId = fileObjectId(directory)
    const owner = this.owner(session, callId, 'command', path, () => {
      active()
      if (commandPath(session) !== path || fileObjectId(directory) !== directoryId ||
          projectFileScope(session.directory, path) !== canonical(directory)) throw new Error(changed)
    })
    await owner.notify('acquire')
    const scope: ProcessScope = { active: owner.current, handles: [], admitted: 0, sealed: false, directory, readOnly: session.read_only }
    let marker: { close(): void } | undefined
    let started = false, succeeded = false
    try {
      if (session.resource && (session.permission_mode === 'full' && !isolatedCommand(session) ||
          session.environment?.kind === 'docker' || session.resourceBoundary && (!session.network_access || session.read_only)))
        throw new Error('该命令不能证明只写入已占用的工作区，未启动。请使用有明确范围的文件工具。')
      if (session.resource && !session.read_only) await assertCommandWorkspace({ ...session, directory }, owner.current)
      await owner.check()
      if (!session.resource) return await body()
      scope.git = executionGit(session)
      marker = scope.git?.hold()
      started = true
      const result = await executing.run(scope, body)
      succeeded = !result.isError
      return result
    } finally {
      scope.sealed = true
      let uncertain = false
      if (started) {
        try {
          const checks = await Promise.all(scope.handles.map(handle => handle.waitForExit(AbortSignal.timeout(5000))))
          uncertain = scope.admitted !== checks.length || succeeded && !checks.length || checks.some(empty => empty !== true)
        } catch { uncertain = true }
      }
      marker?.close()
      await owner.notify(uncertain ? 'unknown' : 'release')
      if (uncertain) throw new Error('命令子进程退出未确认，继续保护工作目录。请勿重放本次操作。')
    }
  }
  async mutate(session: NativeSession, callId: string, kind: 'write' | 'edit', args: Mutation, active: () => void) {
    const { target, key, path } = this.file(session, args.file_path)
    const baseline = this.seen.get(key)
    // Capture absence before entering the queue. Do not read the old content
    // of an existing file until its entire scope has been acquired.
    if (!baseline && identity(target)) throw new Error('project_version_required: 请先读取已有文件，再生成本次修改。')
    const parent = dirname(target)
    let ancestor = parent
    while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor)
    const ancestorId = fileObjectId(ancestor)
    const owner = this.owner(session, callId, kind, path, active)
    const recheck = () => {
      owner.current()
      if (this.file(session, args.file_path).key !== key || fileObjectId(ancestor) !== ancestorId) throw new Error(changed)
      if (baseline) return verify(target, baseline)
      if (identity(target)) throw new Error(changed)
    }
    await owner.notify('acquire')
    try {
      await owner.check()
      const current = recheck()
      const before = current ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(current.data) : null
      if (before?.includes('\0')) throw new Error('不支持二进制文件')
      let after = args.content, replacements = 0
      if (kind === 'edit') {
        if (!args.old_string || typeof args.new_string !== 'string' || args.new_string === args.old_string || before === null) throw new Error('需要有效的原文和替换内容。')
        replacements = before.split(args.old_string).length - 1
        if (!replacements || replacements > 1 && !args.replace_all) throw new Error('原文未找到或匹配不唯一，未修改')
        if (Buffer.byteLength(before) + replacements * (Buffer.byteLength(args.new_string) - Buffer.byteLength(args.old_string)) > maxMutationBytes) throw new Error('修改后文件超过 2 MiB，未修改')
        after = before.split(args.old_string).join(args.new_string)
      }
      if (typeof after !== 'string' || Buffer.byteLength(after) > maxMutationBytes) throw new Error('文件内容无效或超过 2 MiB，未修改')
      const data = Buffer.from(after)
      mkdirSync(parent, { recursive: true })
      recheck()
      this.seen.set(key, await publishMutation(target, data, current?.mode, owner.check, recheck))
      return { target, before, after, replacements, bytes: data.length }
    } finally { await owner.notify('release') }
  }
}
