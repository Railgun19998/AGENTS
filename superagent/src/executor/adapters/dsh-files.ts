/** DSH owns parsing, searching, windows, rendering and compaction. The parent
 * supplies only per-operation permission checks and file leases, never data. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { CommandScopeError, type InvestigationTools } from '../../cluster/investigation-tools.ts'
import type { NativeSession } from './native-session.ts'
import { dshRgVector } from './dsh-command.ts'

export const dshReads = new Set(['read', 'glob', 'grep'])
export const dshHostTools = new Set(['project_snapshot', 'planning_web_search'])
type Permissions = NonNullable<InvestigationTools['dsh']>
type Lock = Awaited<ReturnType<Permissions['pin']>>
export const dshFileRequest = 'agents/dsh-file-permission'
const denied = 'DSH 文件未获授权、已变化或无法安全核实，未返回内容。'

/** Session-header identity is checked before the first followup, independently
 * of the worker process lease and the host's task-session binding. */
export function dshReadPreset(session: NativeSession | undefined, ctx: Context) {
  if (!session || session.purpose !== 'master_readonly' && !session.host_tools && !session.isolated_workspace && !session.direct_workspace) return undefined
  const fingerprint = createHash('sha256').update(JSON.stringify([
    // The worker authorization binds the envelope's file mode. Keep the
    // original on-disk transport fingerprint for pre-split worker threads.
    session.directory, session.environment, session.permission_mode, ...session.formal_worker ? [] : [session.file_permission_mode],
    session.read_only, session.network_access,
    ...session.isolated_workspace || session.direct_workspace ? [session.direct_workspace ? 'direct' : true, session.resourceBoundary, session.resourcePaths] : [],
    session.investigation_tools?.identity, session.read_paths, ctx.tools.schemas().map(tool => tool.name).sort(),
    ...session.host_tools ? [session.host_tools.identity] : [],
  ])).digest('hex')
  return 'agents-read-v1-' + fingerprint
}

/** Only the current run owns these opaque handles. A disconnect closes even
 * those whose acknowledgements were lost in flight. */
export function dshFileLeases(scope: Permissions | undefined, assertLive: () => void, command?: InvestigationTools['command']) {
  const active = new Map<string, Lock>()
  let lifetime = new AbortController()
  function keep(lock: Lock) {
    const id = randomUUID()
    active.set(id, lock)
    return id
  }
  return {
    async request(params: { operation?: string; path?: string; id?: string; command?: string; offset?: number; limit?: number }) {
      if (params.operation === 'release' && params.id) {
        const lock = active.get(params.id)
        if (!lock) throw new Error(denied)
        active.delete(params.id)
        await lock.close()
        assertLive()
        return true
      }
      assertLive()
      if (params.operation === 'command' && command && typeof params.command === 'string') {
        let lease
        try { lease = command(params.command) }
        catch (error) {
          assertLive()
          if (error instanceof CommandScopeError) return { commandError: error.code }
          throw error
        }
        try {
          assertLive()
          const rg = dshRgVector(lease)
          return { id: keep(lease), powershell: lease.powershell, rg }
        } catch (error) { lease.close(); throw error }
      }
      if (!scope || typeof params.path !== 'string' || !isAbsolute(params.path)) throw new Error(denied)
      if (params.operation === 'check') { await scope.check(params.path); return true }
      if (params.operation !== 'pin' && params.operation !== 'pin_read') throw new Error(denied)
      const signal = lifetime.signal
      const lock = params.operation === 'pin_read'
        ? await scope.pin(params.path, 'read', signal, { offset: params.offset, limit: params.limit })
        : await scope.pin(params.path, undefined, signal)
      try { signal.throwIfAborted(); assertLive() } catch (error) { await lock.close(); throw error }
      return keep(lock)
    },
    async close() {
      lifetime.abort()
      lifetime = new AbortController()
      const pending = [...active.values()]
      active.clear()
      await Promise.allSettled(pending.map(async lock => lock.close()))
    },
  }
}

export function dshWorkerCommand(request: (method: string, params: Record<string, unknown>) => Promise<unknown>): NonNullable<InvestigationTools['commandAsync']> {
  return async command => {
    const lease = await request(dshFileRequest, { operation: 'command', command }) as {
      id?: string; powershell?: string; rg?: string[]; commandError?: unknown
    }
    if (lease && 'commandError' in lease) {
      if (lease.commandError === 'too_broad' || lease.commandError === 'no_targets') throw new CommandScopeError(lease.commandError)
      throw new Error(denied)
    }
    if (typeof lease?.id !== 'string' || !lease.id || typeof lease.powershell !== 'string' || !lease.powershell) throw new Error(denied)
    return { powershell: lease.powershell, rg: lease.rg, async close() {
      if (await request(dshFileRequest, { operation: 'release', id: lease.id }) !== true) throw new Error(denied)
    } }
  }
}

export function dshWorkerPermissions(request: (method: string, params: Record<string, unknown>) => Promise<unknown>): Permissions {
  return {
    async check(path) {
      if (await request(dshFileRequest, { operation: 'check', path }) !== true) throw new Error(denied)
    },
    async pin(path, purpose, _signal, window) {
      const id = await request(dshFileRequest, purpose === 'read'
        ? { operation: 'pin_read', path, offset: window?.offset, limit: window?.limit } : { operation: 'pin', path })
      if (typeof id !== 'string' || !id) throw new Error(denied)
      return { async close() {
        if (await request(dshFileRequest, { operation: 'release', id }) !== true) throw new Error(denied)
      } }
    },
  }
}

/** The current dsh-tool-fs exports a suite, not a read-only initializer.
 * Restrict registration itself. The Agent consumes the live registry directly. */
export async function applyDshReads(ctx: Context, plugin: any, names: string[], config: object = {}) {
  const view = new Proxy(ctx, {
    get(target, key) {
      if (key === 'tools') return {
        get: (...args: Parameters<typeof ctx.tools.get>) => ctx.tools.get(...args),
        register(tool: Parameters<typeof ctx.tools.register>[0]) { if (dshReads.has(tool.name) && names.includes(tool.name)) ctx.tools.register(tool) },
      }
      if (key === 'systemPrompt') return {
        getSectionOrder: (section: Parameters<typeof ctx.systemPrompt.getSectionOrder>[0]) => ctx.systemPrompt.getSectionOrder(section),
        section(item: Parameters<typeof ctx.systemPrompt.section>[0]) {
          if (names.some(name => item.name === 'tool:' + name)) ctx.systemPrompt.section(item)
        },
      }
      if (key === 'inject') return () => {} // No optional image tool in this text profile.
      return Reflect.get(target, key)
    },
  })
  await plugin.apply(view, plugin.Config(config))
  for (const name of names) if (!ctx.tools.get(name)) throw new Error('DSH 未提供原生 ' + name + '，对应资料未取得。')
}

const targets = new AsyncLocalStorage<string[]>()
// Avoid traversing protected trees even for filename discovery. Returned
// paths must additionally pass the project's exact (including secret) policy.
const excludes = ['.*', 'node_modules', 'vendor', 'dist', 'build', 'coverage', 'target', 'logs', 'cache', '__pycache__',
  'secrets', 'credentials', 'private', 'keys', '*.pem', '*.key', '*.pfx', '*.p12', '*.keystore', '*.kdbx']
  .flatMap(name => ['--iglob=!' + name, '--iglob=!**/' + name + '/**'])

/** Only the packaged search plugin can reach this process seam. Never permit
 * recursive content reads after preflight: a newly inserted file would escape
 * inspection. Pass the plugin's regex and flags unchanged, only narrow paths. */
export function guardedDshSearch(argv: string[], root: string, projectRead = false) {
  if (!/^rg(?:\.exe)?$/i.test(basename(argv[0]!)) || argv[1] !== '--no-config') throw new Error(denied)
  const separator = argv.indexOf('--'), flags = argv.slice(0, separator < 0 ? undefined : separator)
  const controls = ['--no-follow', '--no-ignore-parent', '--no-ignore-global', ...projectRead ? ['--hidden', '--no-ignore'] : excludes]
  if (flags[2] === '--files') {
    const path = separator < 0 ? '.' : argv[separator + 1]!
    return [...flags, ...controls, '--', relative(root, resolve(root, path)) || '.']
  }
  const selected = targets.getStore()
  if (flags[2] !== '--json' || !selected?.length) throw new Error(denied)
  return [...flags, ...controls, '--', ...selected]
}

function requestedPath(directory: string, path: unknown, pinnedRead = false) {
  if (typeof path !== 'string' || !path || /[\x00-\x1f]|^(?:[\\/]{2}|[a-z]:[^\\/])/i.test(path)
    || !pinnedRead && path.split(/[\\/]/).includes('..')) throw new Error(denied)
  return resolve(directory, path)
}

/** Run the native tool inside its permission/lease lifetime. No rendered result
 * or raw error from an unapproved path can escape into tools/result, session
 * persistence, the model request or the parent's audit channel. */
export function guardDshFiles(ctx: Context, session: NativeSession, scope: Permissions | undefined,
  search: any, signal: AbortSignal, closed: () => boolean) {
  const root = session.directory
  ctx.on('tools/execute', async (exec, next) => {
    if (!dshReads.has(exec.name)) return next()
    const locks: Lock[] = []
    const live = () => {
      signal.throwIfAborted()
      exec.signal.throwIfAborted()
      if (closed()) throw new Error(denied)
      session.assertWork?.()
    }
    try {
      live()
      const args = exec.arguments as { file_path?: string; path?: string; pattern?: string; include?: string; offset?: number; limit?: number }
      if (!args || typeof args !== 'object' || 'sandbox_permissions' in args || JSON.stringify(args).length > 1024 * 1024) throw new Error(denied)
      if (exec.agent && await (ctx as any).workingDirectory.ensure(exec.agent, exec.signal) !== root) throw new Error(denied)
      const file = requestedPath(root, exec.name === 'read' ? args.file_path : args.path ?? '.',
        exec.name === 'read' && !!scope && session.read_only && !session.isolated_workspace && !!session.file_permission_mode)
      // The attachment owner already pins each exact original for the whole turn.
      if (exec.name === 'read' && session.read_paths?.includes(file)) {
        const result = await next()
        live()
        return result
      }
      if (!scope || session.environment?.kind === 'docker' || session.purpose === 'master_readonly' && !session.investigation_tools?.dsh_tools?.includes(exec.name)) throw new Error(denied)
      const checked = async (path: string) => { live(); await scope.check(path); live() }
      const pin = async (path: string, window?: { offset?: number; limit?: number }) => {
        live()
        locks.push(await scope.pin(path, window ? 'read' : undefined, AbortSignal.any([signal, exec.signal]), window))
        live()
      }
      if (exec.name === 'read') {
        const { file_path, offset, limit } = args
        await pin(file, { offset, limit })
        if (exec.arguments !== args || args.file_path !== file_path || args.offset !== offset || args.limit !== limit) throw new Error(denied)
        const result = await next()
        await checked(root)
        if (!result.isError && (result.value as { path: string }).path !== file) throw new Error(denied)
        return result
      }
      await checked(file)
      if (exec.name === 'glob') {
        const result = await next()
        if (result.isError) throw new Error(denied)
        for (const path of (result.value as { paths: string[] }).paths) await pin(requestedPath(root, path))
        await checked(root)
        return result
      }

      // Use DSH's packaged rg for discovery with the same grep include and
      // ignore semantics. This check is never a model-visible tool receipt.
      const input = search.parseGrepArgs(args)
      let files = [file]
      if (lstatSync(file).isDirectory()) {
        const flags = ['--files', ...input.include ? ['--glob=' + input.include] : [], '--', file]
        const names = await search.runRipgrep(ctx, exec, 'grep', flags, 262144, 1000, 4096)
        files = names.stdout.split(/\r?\n/).filter(Boolean).map((name: string) => requestedPath(root, name))
      }
      const paths = files.map(path => relative(root, path))
      if (!paths.length) throw new Error('DSH_NO_FILES')
      // Leave headroom for the binary and fixed policy flags in CreateProcessW.
      if (paths.join(' ').length + paths.length * 2 + args.pattern!.length > 32767 - 4096) throw new Error('DSH_SEARCH_SCOPE')
      for (const path of files) await pin(path)
      const result = await targets.run(paths, next)
      await checked(root)
      if (result.isError) {
        const code = result.error?.message
        if (code && /invalid.*pattern|regex parse error/i.test(code)) throw new Error('DSH_PATTERN')
        if (code && /overflow|exceed/i.test(code)) throw new Error('DSH_OVERFLOW')
        throw new Error(denied)
      }
      const pinned = new Set(files)
      for (const { path } of (result.value as { matches: { path: string }[] }).matches) {
        if (!pinned.has(requestedPath(root, path))) throw new Error(denied)
      }
      return result
    } catch (error) {
      if (signal.aborted || exec.signal.aborted) throw new Error('DSH 文件工具已取消或超时，未确认读取。')
      if (error instanceof Error) {
        if (error.message === 'DSH_NO_FILES') throw new Error('DSH 未发现可检索文件，未读取正文。')
        if (error.message === 'DSH_SEARCH_SCOPE') throw new Error('DSH 搜索目标超过进程参数上限，请缩小目录或 include 范围。')
        if (error.message === 'DSH_PATTERN') throw new Error('DSH 检索表达式无效。')
        if (error.message === 'DSH_OVERFLOW') throw new Error('DSH 检索超过协议输出保护，结果不完整。')
      }
      throw new Error(denied)
    } finally {
      const released = await Promise.allSettled(locks.map(async lock => lock.close()))
      if (released.some(item => item.status === 'rejected')) throw new Error('DSH 文件变化或授权已撤回，未交付结果。')
    }
  })
}
