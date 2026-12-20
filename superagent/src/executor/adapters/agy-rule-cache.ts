/** Immutable host rules with process-shared leases. The same operation also runs inside the selected container. */
import { resolve } from 'node:path'
import type { NativeSession } from './native-session.ts'
import { containerCommand } from './container-command.ts'
interface RuleRequest {
  operation: 'acquire' | 'release' | 'collect'; root: string; identity?: unknown; files?: Record<string, string>
  key?: string; token?: string; remote?: boolean; keep?: number
}
export interface RuleLease { directory: string; key: string; token: string; close(): Promise<void> }
/** Self-contained for container execution: no host paths, imports, credentials or closure state cross the boundary. */
export async function ruleDirectoryOperation(request: RuleRequest): Promise<{ directory?: string; key?: string; token?: string; removed?: string[] }> {
  const fs = await import('node:fs'), path = await import('node:path'), crypto = await import('node:crypto')
  const root = path.resolve(request.root), hash = (value: unknown) => crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
  const equal = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  const real = (file: string) => {
    if (fs.lstatSync(file).isSymbolicLink() || !equal(fs.realpathSync(file), path.resolve(file))) throw new Error('AGY 规则目录包含链接或 junction。')
  }
  const inside = (file: string) => {
    const relative = path.relative(root, path.resolve(file))
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('AGY 规则路径越界。')
  }
  const ensure = (file: string) => {
    let parent = file
    while (!fs.existsSync(parent)) parent = path.dirname(parent)
    real(parent); fs.mkdirSync(file, { recursive: true }); real(file)
  }
  ensure(root)
  const ownerPath = path.join(root, '.host-owner.json')
  if (!fs.existsSync(ownerPath)) {
    if (fs.readdirSync(root).length) throw new Error('AGY 规则缓存没有宿主所有权标记。')
    try { fs.writeFileSync(ownerPath, JSON.stringify({ version: 1, owner: crypto.randomUUID() }), { flag: 'wx', mode: 0o600 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  real(ownerPath)
  const owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8'))
  if (owner.version !== 1 || !/^[a-f0-9-]{36}$/.test(owner.owner)) throw new Error('AGY 规则所有权标记无效。')
  const alive = (pid: number) => {
    if (!Number.isInteger(pid) || pid <= 0) return true
    try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
  }
  const locked = async <T>(key: string, action: () => T | Promise<T>): Promise<T> => {
    const lock = path.join(root, '.lock-' + key), token = crypto.randomUUID(), text = JSON.stringify({ owner: owner.owner, pid: process.pid, token })
    for (let attempt = 0; ; attempt++) {
      try { fs.writeFileSync(lock, text, { flag: 'wx', mode: 0o600 }); break }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        try { real(lock) } catch (inspection) {
          // The holder can release between exclusive creation and lstat. Compete for a new lock.
          if ((inspection as NodeJS.ErrnoException).code === 'ENOENT' && attempt < 250) continue
          throw inspection
        }
        try {
          const priorText = fs.readFileSync(lock, 'utf8'), prior = JSON.parse(priorText)
          if (prior.owner === owner.owner && !alive(prior.pid) && fs.readFileSync(lock, 'utf8') === priorText) { fs.unlinkSync(lock); continue }
        } catch { /* An incomplete or unknown lock is retained, never reclaimed by age. */ }
        if (attempt >= 250) throw new Error('AGY 规则缓存锁不可用。')
        await new Promise(done => setTimeout(done, 20))
      }
    }
    try { return await action() }
    finally { if (fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === text) fs.unlinkSync(lock) }
  }
  const verify = (directory: string, expected?: Record<string, string>) => {
    inside(directory); real(directory)
    const marker = path.join(directory, '.rules.json'); real(marker)
    const manifest = JSON.parse(fs.readFileSync(marker, 'utf8'))
    if (manifest.version !== 1 || manifest.owner !== owner.owner || manifest.key !== path.basename(directory).slice(3)
      || hash({ identity: manifest.identity, files: manifest.files }) !== manifest.key) throw new Error('AGY 规则版本不属于当前宿主。')
    const actual: Record<string, string> = {}
    const scan = (dir: string) => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name); real(file)
      if (entry.isDirectory()) scan(file)
      else if (entry.isFile() && file !== marker) actual[path.relative(directory, file).replaceAll('\\', '/')] = hash(fs.readFileSync(file, 'utf8'))
      else if (!entry.isFile()) throw new Error('AGY 规则版本含未知文件类型。')
    } }
    scan(directory)
    if (JSON.stringify(Object.entries(actual).sort()) !== JSON.stringify(Object.entries(manifest.files).sort())
      || expected && JSON.stringify(Object.entries(expected).sort()) !== JSON.stringify(Object.entries(actual).sort())) throw new Error('AGY 规则文件发生变化，未覆盖在用版本。')
    return manifest
  }
  const leaseDirectory = (key: string) => {
    const base = path.join(root, '.leases'); ensure(base)
    const directory = path.join(base, key); ensure(directory); return directory
  }
  if (request.operation === 'acquire') {
    const files = Object.fromEntries(Object.entries(request.files ?? {}).sort())
    if (!Object.keys(files).length) throw new Error('AGY 规则文件为空。')
    for (const name of Object.keys(files)) if (!name || name.includes('\\') || name.split('/').some(part => !part || part === '.' || part === '..') || path.isAbsolute(name) || name === '.rules.json') throw new Error('AGY 规则文件路径无效。')
    const hashes = Object.fromEntries(Object.entries(files).map(([name, text]) => [name, hash(text)])), identity = hash(request.identity ?? {})
    const key = hash({ identity, files: hashes }), directory = path.join(root, 'v1-' + key), token = crypto.randomUUID()
    return locked(key, async () => {
      if (!fs.existsSync(directory)) {
        const temporary = path.join(root, '.pending-' + crypto.randomUUID()); fs.mkdirSync(temporary)
        const pending = JSON.stringify({ owner: owner.owner, pid: process.pid, token }); fs.writeFileSync(path.join(temporary, '.pending.json'), pending)
        try {
          for (const [name, text] of Object.entries(files)) { const file = path.join(temporary, name); inside(file); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 }) }
          fs.writeFileSync(path.join(temporary, '.rules.json'), JSON.stringify({ version: 1, owner: owner.owner, identity, key, files: hashes, created_at: new Date().toISOString() }))
          fs.unlinkSync(path.join(temporary, '.pending.json'))
          // Windows can briefly deny directory renames. Retain the lock across waits.
          for (let attempt = 0; ; attempt++) {
            real(temporary)
            if (fs.existsSync(directory)) throw new Error('AGY 规则发布目标已存在，未覆盖。')
            try { fs.renameSync(temporary, directory); break }
            catch (error) {
              if (process.platform !== 'win32' || attempt >= 4 || !['EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
              await new Promise(done => setTimeout(done, 25 * 2 ** attempt))
            }
          }
        } catch (error) {
          // This exact freshly-created path is ours, and never a symlink.
          if (fs.existsSync(temporary)) { inside(temporary); real(temporary); fs.rmSync(temporary, { recursive: true }) }
          throw error
        }
      }
      verify(directory, hashes)
      fs.writeFileSync(path.join(leaseDirectory(key), token + '.json'), JSON.stringify({ owner: owner.owner, key, token,
        pid: request.remote ? null : process.pid, remote: !!request.remote }), { flag: 'wx', mode: 0o600 })
      return { directory, key, token }
    })
  }
  if (request.operation === 'release') {
    const { key, token } = request
    if (!key || !/^[a-f0-9]{64}$/.test(key) || !token || !/^[a-f0-9-]{36}$/.test(token)) throw new Error('AGY 规则租约标识无效。')
    return locked(key, () => {
      const file = path.join(leaseDirectory(key), token + '.json')
      if (!fs.existsSync(file)) return {}
      real(file); const lease = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (lease.owner !== owner.owner || lease.key !== key || lease.token !== token) throw new Error('AGY 规则租约所有权不符。')
      fs.unlinkSync(file); return {}
    })
  }
  const removed: string[] = [], versions = fs.readdirSync(root).filter(name => /^v1-[a-f0-9]{64}$/.test(name))
  const keep = request.keep ?? 8
  // A lease directory changes on acquisition and release, even when immutable rules are reused.
  const lastUse = new Map<string, number>()
  if (versions.length > keep) for (const name of versions) {
    try { lastUse.set(name, fs.lstatSync(path.join(root, '.leases', name.slice(3))).mtimeMs) }
    catch { lastUse.set(name, 0) }
  }
  versions.sort((a, b) => (lastUse.get(a) ?? 0) - (lastUse.get(b) ?? 0))
  // Bounded work per sweep; unknown/corrupt trees are deliberately retained for inspection.
  for (const name of versions.slice(0, Math.min(64, Math.max(0, versions.length - keep)))) {
    const key = name.slice(3)
    await locked(key, () => {
      const directory = path.join(root, name)
      try { verify(directory) } catch { return }
      const leases = leaseDirectory(key)
      let active = false
      for (const name of fs.readdirSync(leases)) {
        const file = path.join(leases, name)
        try {
          real(file); const lease = JSON.parse(fs.readFileSync(file, 'utf8'))
          if (lease.owner !== owner.owner || lease.key !== key || lease.remote || alive(lease.pid)) { active = true; continue }
          fs.unlinkSync(file)
        } catch { active = true }
      }
      if (!active) { verify(directory); inside(directory); fs.rmSync(directory, { recursive: true }); removed.push(name) }
    })
  }
  for (const name of fs.readdirSync(root).filter(name => /^\.pending-[a-f0-9-]{36}$/.test(name)).slice(0, 32)) {
    const directory = path.join(root, name)
    try {
      real(directory); const marker = path.join(directory, '.pending.json'); real(marker)
      const pending = JSON.parse(fs.readFileSync(marker, 'utf8'))
      if (pending.owner === owner.owner && !alive(pending.pid)) { inside(directory); fs.rmSync(directory, { recursive: true }); removed.push(name) }
    } catch { /* Unknown publication trees are never removed. */ }
  }
  return { removed }
}
export async function acquireAgyRules(base: string | undefined, identity: unknown, files: Record<string, string>, signal: AbortSignal, session?: NativeSession): Promise<RuleLease> {
  signal.throwIfAborted()
  const remote = session?.environment?.kind === 'docker', root = remote ? '/tmp/agents-rule-cache-v1' : resolve(base ?? '.cache/native-prompts', 'agy-rules-v1')
  const operation = async (request: RuleRequest) => {
    if (!remote) return ruleDirectoryOperation(request)
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
    const program = `(${ruleDirectoryOperation.toString()})(${JSON.stringify(request)}).then(v=>process.stdout.write(JSON.stringify(v)),()=>process.exit(1))`
    const result = await containerCommand(session!, 'node -e ' + quote(program), 15000, request.operation === 'acquire' ? signal : AbortSignal.timeout(15000))
    if (result.exitCode !== 0 || result.aborted || result.timedOut) throw new Error('AGY 容器规则目录操作失败，未改用宿主路径。')
    return JSON.parse(result.stdout) as Awaited<ReturnType<typeof ruleDirectoryOperation>>
  }
  const result = await operation({ operation: 'acquire', root, identity, files, remote })
  if (!result.directory || !result.key || !result.token) throw new Error('AGY 规则租约创建失败。')
  let closed = false
  const lease: RuleLease = { directory: result.directory, key: result.key, token: result.token, async close() {
    if (closed) return
    await operation({ operation: 'release', root, key: result.key, token: result.token }); closed = true
    await operation({ operation: 'collect', root })
  } }
  if (signal.aborted) { await lease.close(); signal.throwIfAborted() }
  return lease
}
