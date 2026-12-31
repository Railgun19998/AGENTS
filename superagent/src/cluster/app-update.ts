/** GitHub Release / mirror checks, verified downloads, and external applier handoff. */
import { createHash, randomUUID } from 'node:crypto'
import koffi from 'koffi'
import { setTimeout as delay } from 'node:timers/promises'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { copyFileSync, createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fetch as undiciFetch, type Dispatcher } from 'undici'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { hasUnresolvedResources } from '../app/resource-schema.ts'
import { ClusterSettings } from './configuration.ts'
import { ClusterError } from './model.ts'
import { networkDispatcher } from './network.ts'

export const DEFAULT_UPDATE_REPO = 'Railgun19998/AGENTS'
const CONFIG_KEY = 'app-update-config'
const MAX_MANIFEST_BYTES = 256 * 1024
const MAX_PATCH_BYTES = 100 * 1024 * 1024
const MAX_FULL_BYTES = 1024 * 1024 * 1024
const SHA256_RE = /^[a-f0-9]{64}$/i
const UPDATE_TIMEOUT_MS = 5 * 60_000

export interface AppUpdateConfig {
  mirror_url: string
  version: number
}
export interface SaveAppUpdateConfig {
  mirror_url: string
  expected_version: number
}
export interface UpdateAssetInfo {
  file: string
  url: string
  sha256: string
  size: number
}
export interface UpdateCheckResult {
  checked_at: string
  source: string
  latest_version: string
  latest_tag: string
  has_update: boolean
  mode: 'up_to_date' | 'patch' | 'full' | 'full_required'
  target_lockfile_sha256?: string
  target_runtime_major?: number
  reason?: string
  notes: string
  published_at?: string
  release_url: string
  patch?: UpdateAssetInfo
  full?: UpdateAssetInfo
}
export interface LastUpdateRecord {
  run_id?: string
  mode?: 'patch' | 'full'
  state: 'applying' | 'stopping' | 'installing' | 'verifying' | 'succeeded' | 'rolled_back' | 'failed'
  from_version: string
  target_version: string
  at: string
  message?: string
  error?: string
  backup_dir?: string
}
export interface AppUpdateStatus {
  supported: boolean
  unsupported_reason?: string
  repo: string
  current_version: string
  runtime_major: number
  lockfile_sha256: string | null
  config: AppUpdateConfig
  phase: 'idle' | 'checking' | 'downloading' | 'applying'
  progress?: { downloaded: number; total: number | null }
  check?: UpdateCheckResult
  last_update?: LastUpdateRecord
  error?: string
}

const assetSchema = z.object({
  file: z.string().min(1).max(200).regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]*\.zip$/i),
  url: z.string().url().max(2048),
  sha256: z.string().regex(SHA256_RE),
  size: z.number().int().positive().max(2 * 1024 * 1024 * 1024),
}).strict()

const manifestSchema = z.object({
  schema: z.literal(1).optional(),
  version: z.string().max(64).regex(/^(?:ver|v)?\d+\.\d+\.\d+$/i),
  tag: z.string().min(1).max(64).optional(),
  lockfile_sha256: z.string().regex(SHA256_RE).optional(),
  runtime_major: z.number().int().positive().optional(),
  notes: z.string().max(16000).optional(),
  published_at: z.string().max(64).optional(),
  release_url: z.string().url().max(2048).optional(),
  patch: assetSchema.optional(),
  full: assetSchema.optional(),
}).strict()

const saveConfigSchema = z.object({
  mirror_url: z.string().trim().max(512),
  expected_version: z.number().int().nonnegative(),
}).strict()

const applySchema = z.object({
  target_version: z.string().trim().min(1).max(64),
  mode: z.enum(['patch', 'full']).default('patch'),
}).strict()

export function normalizeVersion(raw: string): string {
  return raw.trim().replace(/^ver/i, '').replace(/^v/i, '')
}

/** Compare two dotted numeric versions (e.g. `ver1.3.1` vs `1.3.2`). Returns -1, 0, or 1. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const parse = (value: string) => normalizeVersion(value).split('-')[0]!.split('.').map(part => {
    const num = Number.parseInt(part, 10)
    return Number.isFinite(num) ? num : 0
  })
  const left = parse(a), right = parse(b)
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index++) {
    const l = left[index] ?? 0, r = right[index] ?? 0
    if (l < r) return -1
    if (l > r) return 1
  }
  return 0
}

/** Strict relative path allowlist for application-layer patch archives. */
export function isAllowedPatchEntry(entryPath: string): boolean {
  const normalized = entryPath.replaceAll('\\', '/')
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return false
  const parts = normalized.split('/')
  if (parts.some(part => !part || part === '.' || part === '..')) return false
  if (/(^|\/)(\.env(\.|$)|\.local-cluster\/data(\/|$)|node_modules(\/|$)|runtime(\/|$)|\.git(\/|$))/i.test(normalized)) return false
  return /^(LICENSE|启动AGENTS\.cmd|终止AGENTS\.cmd|使用说明\.txt)$/.test(normalized)
    || /^superagent\/(LICENSE|package\.json|cordis\.patch\.yml)$/.test(normalized)
    || /^superagent\/\.local-cluster\/app\/[^/]+$/.test(normalized)
    || /^superagent\/(scripts|locale|skills|prompts)\/.+$/.test(normalized)
}

function validateMirrorUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  let parsed: URL
  try { parsed = new URL(trimmed) } catch { throw new ClusterError(400, 'invalid_mirror_url', '镜像地址格式无效，请填写 http:// 或 https:// 地址。') }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ClusterError(400, 'invalid_mirror_url', '镜像地址只支持 http:// 或 https:// 协议。')
  }
  if (parsed.username || parsed.password) {
    throw new ClusterError(400, 'invalid_mirror_url', '镜像地址不能包含内嵌账号密码。')
  }
  return trimmed
}

function readLocalLockfileSha256(superagentDir: string): string | null {
  try {
    const bytes = readFileSync(join(superagentDir, 'pnpm-lock.yaml'))
    return createHash('sha256').update(bytes).digest('hex')
  } catch { return null }
}

/** Check whether local tasks, chats, meetings, QQ queues, or effects are active in SQLite. */
export function findActiveWork(store: Store): string | null {
  if (hasUnresolvedResources(store.db)) return '存在运行中或待核查的写入占用，旧版本无法识别，暂不能切换版本'
  const parsed = (table: string): Record<string, any>[] => store.db.prepare(`SELECT value FROM ${table}`).all()
    .map(row => JSON.parse(String((row as { value: string }).value)) as Record<string, any>)
  const groups = parsed('cluster_task_group')
  const busy = groups.find(row => ['queued', 'running'].includes(row.planning?.state) ||
    ['running', 'delivering', 'cancelling'].includes(row.stage) || row.draining_assignments?.length)
  if (busy) return '任务 ' + String(busy.id).slice(0, 8) + ' 正在执行、规划或等待操作退出。'
  if (parsed('cluster_memory_job').some(row => ['queued', 'running'].includes(row.state))) {
    return '存在运行中的记忆整理作业'
  }
  if (parsed('ticket').some(row => Array.isArray(row.assignments) && row.assignments.some((item: Record<string, any>) => {
    const waiting = groups.find(group => group.id === row.cluster?.taskGroupId)?.stage === 'waiting_input'
    if (waiting && item.deferred && !item.native && !item.startedAt && !item.deliveredAt) return false
    const settled = waiting && ['interrupted', 'failed'].includes(item.native?.state) && item.report?.state === 'blocked'
    return item.state === 'pending' || (item.state === 'running' && !settled) || ['starting', 'running'].includes(item.native?.state)
  }))) {
    return '存在活跃的执行工作项'
  }
  // A queued preflight explanation contains no work instruction. The host separately checks live effects.
  const effect = store.db.prepare(`SELECT kind FROM effect WHERE NOT
    (kind = 'communication' AND json_type(value, '$.reason') IS 'text' AND json_type(value, '$.taskId') IS 'text'
      AND json_type(value, '$.ticketId') IS NULL AND attempts = 0) ORDER BY seq LIMIT 1`).get()
  if (effect) return '存在待处理的后台队列事件 ' + effect.kind
  const kvRows = store.db.prepare('SELECT key, value FROM kv').all() as { key: string; value: string }[]
  for (const row of kvRows) {
    if (row.key.startsWith('master-chat-message:')) {
      const value = JSON.parse(row.value) as { state?: string }
      if (['queued', 'running', 'steering'].includes(value.state ?? '')) return '存在进行中的总控对话'
    } else if (row.key.startsWith('consultation:')) {
      const value = JSON.parse(row.value) as { state?: string }
      if (['queued', 'running'].includes(value.state ?? '')) return '存在进行中的临时协作'
    } else if (row.key.startsWith('meeting:')) {
      const value = JSON.parse(row.value) as { state?: string }
      if (value.state === 'discussing') return '存在讨论中的会议室'
    } else if (/^(qq-image-inbox:|qq-delivery:)/.test(row.key)) {
      const value = JSON.parse(row.value) as { state?: string }
      if (['queued', 'pending', 'sending'].includes(value.state ?? '')) return '存在处理中的 QQ 投递'
    } else if (row.key.startsWith('attachment-run:')) {
      const value = JSON.parse(row.value) as { batches?: { state?: string }[] }
      if (value.batches?.some(batch => batch.state === 'running')) return '存在处理中的附件批次'
    }
  }
  return null
}

export function emptyAppUpdateStatus(store: Store, superagentDir?: string): AppUpdateStatus {
  const saved = store.get<AppUpdateConfig>(CONFIG_KEY) ?? { mirror_url: '', version: 0 }
  return {
    supported: false,
    unsupported_reason: '应用内热更新仅在 Windows 本机独立宿主中可用。',
    repo: DEFAULT_UPDATE_REPO,
    current_version: '0.0.0',
    runtime_major: Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10) || 0,
    lockfile_sha256: superagentDir ? readLocalLockfileSha256(superagentDir) : null,
    config: saved,
    phase: 'idle',
  }
}

export interface AppUpdaterOptions {
  /** Version embedded in the running host, independent of future edits to the checkout. */
  runningVersion: string
  superagentDir: string
  projectRoot?: string
  port: number
  repo?: string
  manifestUrl?: string
  latestReleaseUrl?: string
  githubApiUrl?: string
  nodeVersion?: string
  platform?: NodeJS.Platform
  onRestartRequired?: () => void
  hasConcurrentWork?: () => boolean
  fetchImpl?: typeof undiciFetch
  /** Test seam replacing the entire launch and readiness check. */
  spawnApply?: (runnerScript: string, jobFile: string) => void | Promise<void>
}

function inProgress(record?: LastUpdateRecord) {
  return !!record && ['applying', 'stopping', 'installing', 'verifying'].includes(record.state)
}

function writeJson(path: string, data: unknown) {
  const temp = path + '.' + randomUUID() + '.tmp'
  writeFileSync(temp, JSON.stringify(data, null, 2), { flag: 'wx' })
  renameSync(temp, path)
}

/** Windows PowerShell can skip -File under DETACHED_PROCESS. A normal Node child is
 * killed with the host's libuv job. Create a hidden independent process without a shell. */
function startPowerShell(cwd: string, runner: string, job: string) {
  const kernel = koffi.load('kernel32.dll')
  const create = kernel.func('int __stdcall CreateProcessW(str16, void *, void *, void *, int, uint32_t, void *, str16, void *, void *)')
  const wait = kernel.func('uint32_t __stdcall WaitForSingleObject(void *, uint32_t)')
  const close = kernel.func('int __stdcall CloseHandle(void *)')
  const terminate = kernel.func('int __stdcall TerminateProcess(void *, uint32_t)')
  const lastError = kernel.func('uint32_t __stdcall GetLastError()')
  const startupInfo = koffi.struct({
    cb: 'uint32_t', reserved: 'void *', desktop: 'void *', title: 'void *',
    x: 'uint32_t', y: 'uint32_t', width: 'uint32_t', height: 'uint32_t', columns: 'uint32_t', rows: 'uint32_t',
    fill: 'uint32_t', flags: 'uint32_t', show: 'uint16_t', reservedSize: 'uint16_t', reserved2: 'void *',
    input: 'void *', output: 'void *', error: 'void *',
  })
  const processInfo = koffi.struct({ process: 'void *', thread: 'void *', pid: 'uint32_t', tid: 'uint32_t' })
  const startup = Buffer.alloc(koffi.sizeof(startupInfo)), result = Buffer.alloc(koffi.sizeof(processInfo))
  startup.writeUInt32LE(startup.length)
  const exe = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if ([exe, runner, job].some(path => /["\0]/.test(path))) throw new Error('更新程序路径无效。')
  const args = Buffer.from(`"${exe}" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${runner}" -JobFile "${job}"\0`, 'utf16le')
  const CREATE_NO_WINDOW = 0x08000000
  if (!create(exe, args, null, null, 0, CREATE_NO_WINDOW, null, cwd, startup, result)) {
    throw new Error(`启动更新程序失败（Windows 错误 ${lastError()}）。`)
  }
  const info = koffi.decode(result, processInfo)
  close(info.thread)
  return { pid: info.pid, running: () => wait(info.process, 0) === 258, // WAIT_TIMEOUT
    cancel: () => terminate(info.process, 1), close: () => close(info.process) }
}

/** A live child must acknowledge this exact job after locking and validating the archive. */
async function launchApplier(cwd: string, runner: string, job: string, runId: string, full: boolean) {
  const ready = join(dirname(job), 'ready.json')
  const child = startPowerShell(cwd, runner, job)
  const deadline = performance.now() + (full ? 180_000 : 60_000)
  try {
    while (performance.now() < deadline) {
      if (existsSync(ready)) {
        const receipt = JSON.parse(readFileSync(ready, 'utf8'))
        if (receipt.run_id !== runId || receipt.pid !== child.pid) throw new Error('更新程序启动确认与本次任务不符。')
        if (receipt.state !== 'ready') throw new Error(receipt.error || '更新程序未通过启动检查。')
        if (child.running()) return child
      }
      if (!child.running()) throw new Error('更新程序在启动确认前已退出。')
      await delay(80)
    }
    throw new Error('等待更新程序启动确认超时。')
  } catch (error) {
    child.cancel()
    child.close()
    throw error
  }
}

/** Only a portable Windows installation owns its runtime and node_modules. */
function canReplaceBundle(root: string, dir: string) {
  try {
    if (dir !== join(root, 'superagent') || existsSync(join(dir, 'src')) ||
      [root, dir].some(base => existsSync(join(base, '.git')))) return false
    const node = join(root, 'runtime', 'node.exe'), modules = join(dir, 'node_modules')
    return lstatSync(node).isFile() && lstatSync(modules).isDirectory()
      && [node, modules, join(dir, '.local-cluster')].every(path => realpathSync.native(path).toLowerCase() === path.toLowerCase())
  } catch { return false }
}

/** Tracks the running build and checks live work again before a staged update takes over. */
export class AppUpdater {
  private readonly runningVersion: string
  private readonly projectRoot: string
  private readonly superagentDir: string
  private readonly updatesDir: string
  private readonly statusFile: string
  private readonly repo: string
  private readonly port: number
  private readonly runtimeMajor: number
  private readonly platform: NodeJS.Platform
  private readonly fetchImpl: typeof undiciFetch
  private readonly onRestartRequired?: () => void
  private readonly hasConcurrentWork?: () => boolean
  private readonly spawnApply?: AppUpdaterOptions['spawnApply']
  private readonly customManifestUrl?: string
  private readonly customLatestReleaseUrl?: string
  private readonly customGithubApiUrl?: string

  private phase: AppUpdateStatus['phase'] = 'idle'
  private progress?: { downloaded: number; total: number | null }
  private lastCheck?: UpdateCheckResult
  private checkedConfig?: AppUpdateConfig
  private lastError?: string

  constructor(private readonly store: Store, private readonly settings: ClusterSettings, options: AppUpdaterOptions) {
    this.runningVersion = normalizeVersion(options.runningVersion)
    if (!/^\d+\.\d+\.\d+$/.test(this.runningVersion)) throw new Error('Invalid running AGENTS build version')
    this.superagentDir = resolve(options.superagentDir)
    this.projectRoot = resolve(options.projectRoot ?? dirname(this.superagentDir))
    this.updatesDir = join(this.superagentDir, '.local-cluster', 'updates')
    this.statusFile = join(this.updatesDir, 'status.json')
    this.repo = options.repo ?? DEFAULT_UPDATE_REPO
    this.port = options.port
    this.runtimeMajor = Number.parseInt((options.nodeVersion ?? process.versions.node).split('.')[0] ?? '0', 10) || 0
    this.platform = options.platform ?? process.platform
    this.fetchImpl = options.fetchImpl ?? undiciFetch
    this.onRestartRequired = options.onRestartRequired
    this.hasConcurrentWork = options.hasConcurrentWork
    this.spawnApply = options.spawnApply
    this.customManifestUrl = options.manifestUrl
    this.customLatestReleaseUrl = options.latestReleaseUrl
    this.customGithubApiUrl = options.githubApiUrl
  }

  config(): AppUpdateConfig {
    return this.store.get<AppUpdateConfig>(CONFIG_KEY) ?? { mirror_url: '', version: 0 }
  }

  saveConfig(input: unknown): AppUpdateStatus {
    if (this.phase === 'downloading' || this.phase === 'applying' || inProgress(this.readLastUpdate()))
      throw new ClusterError(409, 'update_in_progress', '更新执行期间不能切换更新源。')
    const parsed = saveConfigSchema.parse(input)
    const mirrorUrl = validateMirrorUrl(parsed.mirror_url)
    this.store.atomic(() => {
      const current = this.config()
      if (current.version !== parsed.expected_version) {
        throw new ClusterError(409, 'update_config_conflict', '更新源配置已被其他操作修改，请刷新后重试。')
      }
      this.store.set(CONFIG_KEY, { mirror_url: mirrorUrl, version: current.version + 1 })
    })
    this.lastCheck = undefined
    this.checkedConfig = undefined
    this.lastError = undefined
    return this.status()
  }

  private matchesSource(checked?: AppUpdateConfig) {
    const current = this.config()
    return checked?.version === current.version && checked.mirror_url === current.mirror_url
  }

  private readLastUpdate(): LastUpdateRecord | undefined {
    try {
      if (!existsSync(this.statusFile)) return undefined
      const raw = JSON.parse(readFileSync(this.statusFile, 'utf8')) as Partial<LastUpdateRecord>
      if (!raw || typeof raw.state !== 'string' || typeof raw.target_version !== 'string') return undefined
      const record: LastUpdateRecord = {
        ...(typeof raw.run_id === 'string' ? { run_id: raw.run_id } : {}),
        ...(raw.mode === 'patch' || raw.mode === 'full' ? { mode: raw.mode } : {}),
        state: raw.state as LastUpdateRecord['state'],
        from_version: typeof raw.from_version === 'string' ? raw.from_version : '',
        target_version: raw.target_version,
        at: typeof raw.at === 'string' ? raw.at : '',
        ...(typeof raw.message === 'string' ? { message: raw.message } : {}),
        ...(typeof raw.error === 'string' ? { error: raw.error } : {}),
        ...(typeof raw.backup_dir === 'string' ? { backup_dir: raw.backup_dir } : {}),
      }
      const age = Date.now() - Date.parse(record.at)
      // Never overwrite a late final receipt racing this read. A subsequent poll sees the real result.
      if (inProgress(record) && (!Number.isFinite(age) || Math.abs(age) > UPDATE_TIMEOUT_MS * (record.mode === 'full' ? 2 : 1))) {
        return { ...record, state: 'failed', error: '更新状态确认超时，请核对运行版本和备份后重试。' }
      }
      return record
    } catch { return undefined }
  }

  status(): AppUpdateStatus {
    const supported = this.platform === 'win32'
    const lastUpdate = this.readLastUpdate()
    return {
      supported,
      ...(!supported ? { unsupported_reason: '当前热更新脚本仅支持 Windows 环境。' } : {}),
      repo: this.repo,
      current_version: this.runningVersion,
      runtime_major: this.runtimeMajor,
      lockfile_sha256: readLocalLockfileSha256(this.superagentDir),
      config: this.config(),
      phase: this.phase,
      ...(this.progress ? { progress: this.progress } : {}),
      ...(this.lastCheck && this.matchesSource(this.checkedConfig) ? { check: this.lastCheck } : {}),
      ...(lastUpdate ? { last_update: lastUpdate } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    }
  }

  private createDispatcher(): Dispatcher {
    return networkDispatcher(this.settings.harness().proxy)
  }

  private async fetchJson(url: string, dispatcher: Dispatcher, timeoutMs = 20000): Promise<{ status: number; data: unknown }> {
    const response = await this.fetchImpl(url, {
      method: 'GET',
      dispatcher,
      redirect: 'follow',
      headers: { Accept: 'application/json', 'User-Agent': `AGENTS/${this.runningVersion}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length > MAX_MANIFEST_BYTES) throw new ClusterError(503, 'update_manifest_too_large', '更新清单体积超出安全限制。')
    if (response.status === 404) return { status: 404, data: null }
    if (response.status === 403) {
      throw new ClusterError(503, 'update_rate_limited', 'GitHub 接口访问受限（HTTP 403，常见于共享代理 IP 触发限流），请稍后重试或配置镜像源。')
    }
    if (!response.ok) throw new ClusterError(503, 'update_fetch_failed', `拉取更新清单失败（HTTP ${response.status}）。`)
    try { return { status: response.status, data: JSON.parse(buffer.toString('utf8')) as unknown } }
    catch { throw new ClusterError(503, 'update_manifest_invalid', '更新清单不是合法的 JSON 格式。') }
  }

  private async resolveLatestTagByRedirect(dispatcher: Dispatcher): Promise<{ tag: string; releaseUrl: string } | null> {
    const latestUrl = this.customLatestReleaseUrl ?? `https://github.com/${this.repo}/releases/latest`
    try {
      const response = await this.fetchImpl(latestUrl, {
        method: 'GET',
        dispatcher,
        redirect: 'manual',
        headers: { 'User-Agent': `AGENTS/${this.runningVersion}` },
        signal: AbortSignal.timeout(15000),
      })
      await response.body?.cancel().catch(() => {})
      const location = response.headers.get('location') ?? ''
      const match = /\/releases\/tag\/([^/?#]+)/.exec(location)
      if (!match?.[1]) return null
      const tag = decodeURIComponent(match[1])
      return { tag, releaseUrl: `https://github.com/${this.repo}/releases/tag/${encodeURIComponent(tag)}` }
    } catch {
      return null
    }
  }

  private allowedDownloadUrl(asset: UpdateAssetInfo, mirrorUrl: string): string {
    if (mirrorUrl) return `${mirrorUrl}/${asset.file}`
    if (this.customManifestUrl) {
      const allowedOrigin = new URL(this.customManifestUrl).origin
      if (new URL(asset.url).origin === allowedOrigin) return asset.url
    }
    const officialPrefix = `https://github.com/${this.repo}/releases/`
    if (!asset.url.startsWith(officialPrefix)) {
      throw new ClusterError(400, 'untrusted_update_url', '更新包下载地址不属于官方 GitHub Release 或已配置的镜像源。')
    }
    return asset.url
  }

  async check(_silent = false): Promise<AppUpdateStatus> {
    if (this.phase !== 'idle' || inProgress(this.readLastUpdate())) {
      throw new ClusterError(409, 'update_in_progress', '当前正在执行更新，请稍候。')
    }
    const config = this.config()
    this.phase = 'checking'
    this.lastError = undefined
    this.lastCheck = undefined
    this.checkedConfig = undefined
    let dispatcher: Dispatcher | undefined
    try {
      dispatcher = this.createDispatcher()
      const mirrorUrl = config.mirror_url
      const manifestUrl = mirrorUrl
        ? `${mirrorUrl}/update-manifest.json`
        : this.customManifestUrl ?? `https://github.com/${this.repo}/releases/latest/download/update-manifest.json`
      const currentVersion = this.runningVersion
      const localLockHash = readLocalLockfileSha256(this.superagentDir)
      const checkedAt = new Date().toISOString()

      const manifestRes = await this.fetchJson(manifestUrl, dispatcher)
      let result: UpdateCheckResult

      if (manifestRes.status === 200) {
        const parsed = manifestSchema.safeParse(manifestRes.data)
        if (!parsed.success) {
          throw new ClusterError(503, 'update_manifest_invalid', '更新清单字段校验失败。')
        }
        const manifest = parsed.data
        const latestVersion = normalizeVersion(manifest.version)
        const latestTag = manifest.tag ?? `ver${latestVersion}`
        const releaseUrl = manifest.release_url ?? `https://github.com/${this.repo}/releases/tag/${latestTag}`
        const hasUpdate = compareVersions(currentVersion, latestVersion) < 0
        const patch = manifest.patch
          ? { ...manifest.patch, url: this.allowedDownloadUrl(manifest.patch, mirrorUrl) }
          : undefined
        const full = manifest.full
          ? { ...manifest.full, url: this.allowedDownloadUrl(manifest.full, mirrorUrl) }
          : undefined

        let mode: UpdateCheckResult['mode'] = 'up_to_date'
        let reason: string | undefined
        if (hasUpdate) {
          if (full && (!manifest.runtime_major || !manifest.lockfile_sha256)) {
            mode = 'full_required'
            reason = '更新清单缺少依赖或运行时校验信息，请手动下载完整预编译包。'
          } else if (!patch) {
            mode = 'full_required'
            reason = '该版本未提供增量补丁包，请下载完整预编译包升级。'
          } else if (manifest.runtime_major && this.runtimeMajor && manifest.runtime_major !== this.runtimeMajor) {
            mode = 'full_required'
            reason = `Node.js 运行时主版本已从 v${this.runtimeMajor} 变更为 v${manifest.runtime_major}，需下载完整预编译包。`
          } else if (manifest.lockfile_sha256 && (!localLockHash || manifest.lockfile_sha256.toLowerCase() !== localLockHash.toLowerCase())) {
            mode = 'full_required'
            reason = '依赖清单（pnpm-lock.yaml）已变更，无法仅使用应用层补丁热更新，请下载完整预编译包。'
          } else {
            mode = 'patch'
          }
          if (mode === 'full_required' && full && manifest.runtime_major && manifest.lockfile_sha256
            && full.size <= MAX_FULL_BYTES && full.file === `AGENTS-ver${latestVersion}-windows-x64.zip`
            && this.platform === 'win32' && canReplaceBundle(this.projectRoot, this.superagentDir)) {
            mode = 'full'
            reason = !patch ? '此版本仅提供完整包。'
              : manifest.runtime_major !== this.runtimeMajor ? 'Node.js 运行时主版本已变化，需同时更新运行时和依赖。'
              : '依赖清单（pnpm-lock.yaml）已变化，需同时更新依赖。'
          }
        }
        result = {
          checked_at: checkedAt,
          source: mirrorUrl || `GitHub (${this.repo})`,
          latest_version: latestVersion,
          target_lockfile_sha256: manifest.lockfile_sha256,
          target_runtime_major: manifest.runtime_major,
          latest_tag: latestTag,
          has_update: hasUpdate,
          mode,
          ...(reason ? { reason } : {}),
          notes: manifest.notes ?? '',
          ...(manifest.published_at ? { published_at: manifest.published_at } : {}),
          release_url: releaseUrl,
          ...(patch ? { patch } : {}),
          ...(full ? { full } : {}),
        }
      } else if (!mirrorUrl) {
        // Fallback for releases published before update-manifest.json existed.
        // Prefer github.com /releases/latest redirect first so shared proxy IPs never hit api.github.com 403 rate limits.
        const redirected = await this.resolveLatestTagByRedirect(dispatcher)
        if (redirected) {
          const latestVersion = normalizeVersion(redirected.tag)
          const hasUpdate = compareVersions(currentVersion, latestVersion) < 0
          result = {
            checked_at: checkedAt,
            source: `GitHub (${this.repo})`,
            latest_version: latestVersion,
            latest_tag: redirected.tag,
            has_update: hasUpdate,
            mode: hasUpdate ? 'full_required' : 'up_to_date',
            ...(hasUpdate ? { reason: '该 Release 尚未包含增量热更新清单（update-manifest.json），请前往发布页下载完整预编译包。' } : {}),
            notes: '',
            release_url: redirected.releaseUrl,
          }
        } else {
          const apiUrl = this.customGithubApiUrl ?? `https://api.github.com/repos/${this.repo}/releases/latest`
          const apiRes = await this.fetchJson(apiUrl, dispatcher)
          if (apiRes.status !== 200 || !apiRes.data || typeof apiRes.data !== 'object') {
            throw new ClusterError(503, 'update_release_not_found', '未找到可用的 GitHub Release。')
          }
          const rel = apiRes.data as { tag_name?: string; body?: string; html_url?: string; published_at?: string; assets?: { name: string; browser_download_url: string; size: number; digest?: string }[] }
          const latestTag = String(rel.tag_name ?? '').trim()
          if (!latestTag) throw new ClusterError(503, 'update_release_invalid', 'GitHub Release 缺少版本号标签。')
          const latestVersion = normalizeVersion(latestTag)
          const hasUpdate = compareVersions(currentVersion, latestVersion) < 0
          const fullAsset = rel.assets?.find(asset => /windows-x64\.zip$/i.test(asset.name))
          result = {
            checked_at: checkedAt,
            source: `GitHub (${this.repo})`,
            latest_version: latestVersion,
            latest_tag: latestTag,
            has_update: hasUpdate,
            mode: hasUpdate ? 'full_required' : 'up_to_date',
            ...(hasUpdate ? { reason: '该 Release 尚未包含增量热更新清单（update-manifest.json），请前往发布页下载完整预编译包。' } : {}),
            notes: typeof rel.body === 'string' ? rel.body : '',
            ...(typeof rel.published_at === 'string' ? { published_at: rel.published_at } : {}),
            release_url: typeof rel.html_url === 'string' ? rel.html_url : `https://github.com/${this.repo}/releases/tag/${latestTag}`,
            ...(fullAsset ? { full: { file: fullAsset.name, url: fullAsset.browser_download_url, sha256: fullAsset.digest?.replace(/^sha256:/, '') ?? '', size: fullAsset.size } } : {}),
          }
        }
      } else {
        throw new ClusterError(404, 'update_manifest_missing', `在镜像源中未找到 update-manifest.json（${manifestUrl}）。`)
      }

      if (!this.matchesSource(config)) throw new ClusterError(409, 'update_source_changed', '更新源已变更，请重新检查更新。')
      this.lastCheck = result
      this.checkedConfig = config
      this.lastError = undefined
      return { ...this.status(), phase: 'idle' }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (this.matchesSource(config)) this.lastError = message
      if (error instanceof ClusterError) throw error
      throw new ClusterError(503, 'update_check_failed', `检查更新失败：${message}`)
    } finally {
      this.phase = 'idle'
      await dispatcher?.close().catch(() => {})
    }
  }

  private busyReason() {
    return findActiveWork(this.store) ?? (this.hasConcurrentWork?.() ? '存在尚未结束的请求或运行轮次' : null)
  }

  async apply(input: unknown): Promise<AppUpdateStatus> {
    if (this.platform !== 'win32') {
      throw new ClusterError(503, 'update_unsupported_platform', '当前热更新脚本仅支持 Windows 环境。')
    }
    const { target_version, mode } = applySchema.parse(input)
    const full = mode === 'full'
    if (this.phase !== 'idle' || inProgress(this.readLastUpdate())) {
      throw new ClusterError(409, 'update_in_progress', '当前正在执行更新操作，请勿重复提交。')
    }
    const check = this.lastCheck
    const asset = check?.[mode]
    if (!this.matchesSource(this.checkedConfig) || !check?.has_update || check.mode !== mode || !asset
      || (full && (!check.target_lockfile_sha256 || !check.target_runtime_major))) {
      throw new ClusterError(409, full ? 'update_full_unavailable' : 'update_patch_unavailable', '请重新检查更新并确认可用的安装方式。')
    }
    if (normalizeVersion(check.latest_version) !== normalizeVersion(target_version)) {
      throw new ClusterError(409, 'update_version_mismatch', '目标版本与最新检查结果不一致，请重新检查更新。')
    }
    const checkInstallation = () => {
      if (full && !canReplaceBundle(this.projectRoot, this.superagentDir)) {
        throw new ClusterError(409, 'update_full_unavailable', '安装目录已变化，请重新检查更新。')
      }
      if (!full && check.target_lockfile_sha256 && readLocalLockfileSha256(this.superagentDir) !== check.target_lockfile_sha256.toLowerCase()) {
        throw new ClusterError(409, 'update_installation_changed', '依赖已变化，请重新检查更新。')
      }
    }
    checkInstallation()
    const busyReason = this.busyReason()
    if (busyReason) {
      throw new ClusterError(409, 'update_busy', `当前${busyReason}，请等待空闲后再执行热更新。`)
    }

    const limit = full ? MAX_FULL_BYTES : MAX_PATCH_BYTES
    const label = full ? '完整包' : '补丁包'
    const tooLarge = () => new ClusterError(503, full ? 'update_full_too_large' : 'update_patch_too_large',
      `${label}体积超过 ${limit / 1024 / 1024} MiB 安全上限。`)
    const fromVersion = this.runningVersion
    const targetVersion = check.latest_version
    const runId = randomUUID()
    const stagingDir = join(this.updatesDir, 'staging', targetVersion + '-' + runId)
    const backupDir = join(this.updatesDir, 'backups', `${fromVersion}-${Date.now()}`)
    const archive = join(stagingDir, asset.file)
    const jobFile = join(stagingDir, 'job.json')
    const sourceScript = join(this.superagentDir, 'scripts', 'apply-update.ps1')
    const runnerScript = join(stagingDir, 'apply-update.ps1')

    if (!existsSync(sourceScript)) {
      throw new ClusterError(503, 'update_script_missing', '缺少热更新执行脚本 superagent/scripts/apply-update.ps1。')
    }

    const dispatcher = this.createDispatcher()
    this.phase = 'downloading'
    this.progress = { downloaded: 0, total: asset.size }
    this.lastError = undefined
    try {
      mkdirSync(stagingDir, { recursive: true })

      const response = await this.fetchImpl(asset.url, {
        method: 'GET',
        dispatcher,
        redirect: 'follow',
        headers: { 'User-Agent': `AGENTS/${fromVersion}` },
        signal: AbortSignal.timeout(full ? 15 * 60_000 : 180_000),
      })
      if (!response.ok || !response.body) {
        throw new ClusterError(503, 'update_download_failed', `下载${label}失败（HTTP ${response.status}）。`)
      }
      const contentLength = Number(response.headers.get('content-length') ?? 0)
      const total = contentLength > 0 ? contentLength : asset.size
      if (total > limit || asset.size > limit) {
        await response.body.cancel().catch(() => {})
        throw tooLarge()
      }
      const sizeMismatch = () => new ClusterError(503, 'update_size_mismatch', '完整包大小与更新清单不一致，已中止更新。')
      if (full && total !== asset.size) {
        await response.body.cancel().catch(() => {})
        throw sizeMismatch()
      }
      this.progress = { downloaded: 0, total }

      const hasher = createHash('sha256')
      let downloaded = 0
      const report = (bytes: number) => { this.progress = { downloaded: bytes, total } }
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          downloaded += chunk.length
          if (downloaded > limit || (full && downloaded > asset.size)) {
            done(downloaded > limit ? tooLarge() : sizeMismatch())
            return
          }
          hasher.update(chunk)
          report(downloaded)
          done(null, chunk)
        },
      })
      await pipeline(response.body, meter, createWriteStream(archive, { flags: 'wx' }))
      if (full && downloaded !== asset.size) throw sizeMismatch()

      const actualHash = hasher.digest('hex')
      if (actualHash !== asset.sha256.toLowerCase()) {
        throw new ClusterError(503, 'update_checksum_mismatch', `${label} SHA-256 校验失败，已中止更新并清理临时文件。`)
      }

      // Re-check idle right before handing off to the external updater.
      if (!this.matchesSource(this.checkedConfig)) throw new ClusterError(409, 'update_source_changed', '更新源已变更，请重新检查更新。')
      const busyAfterDownload = this.busyReason()
      if (busyAfterDownload) {
        throw new ClusterError(409, 'update_busy', `下载完成，但当前${busyAfterDownload}，请等待空闲后重试。`)
      }

      this.phase = 'applying'
      const initialStatus: LastUpdateRecord = {
        run_id: runId,
        mode,
        state: 'applying',
        from_version: fromVersion,
        target_version: targetVersion,
        at: new Date().toISOString(),
        message: `已校验${label}完整性，正在等待更新程序确认…`,
      }
      writeJson(this.statusFile, initialStatus)

      const job = {
        schema: 2,
        mode,
        ...(full ? { lockfile_sha256: check.target_lockfile_sha256, runtime_major: check.target_runtime_major } : {}),
        run_id: runId,
        from_version: fromVersion,
        target_version: targetVersion,
        patch_zip: archive,
        patch_sha256: actualHash,
        project_root: this.projectRoot,
        superagent_dir: this.superagentDir,
        data_dir: resolve(process.env.CLUSTER_LOCAL_DATA_DIR ?? join(this.superagentDir, '.local-cluster', 'data')),
        port: this.port,
        host_pid: process.pid,
        status_file: this.statusFile,
        backup_dir: backupDir,
        staging_dir: stagingDir,
        updates_dir: this.updatesDir,
      }
      writeFileSync(jobFile, JSON.stringify(job, null, 2))
      copyFileSync(sourceScript, runnerScript)

      const child = this.spawnApply ? await this.spawnApply(runnerScript, jobFile)
        : await launchApplier(this.projectRoot, runnerScript, jobFile, runId, full)
      try {
        // Do not yield between this final idle check, granting the handoff, and closing intake.
        checkInstallation()
        const busy = this.busyReason()
        if (busy) throw new ClusterError(409, 'update_busy', `更新程序已就绪，但当前${busy}，旧服务将继续运行。`)
        const result = this.status()
        writeJson(join(stagingDir, 'proceed.json'), { run_id: runId })
        this.onRestartRequired?.()
        return result
      } catch (error) {
        child?.cancel()
        throw error
      } finally {
        child?.close()
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (this.phase === 'applying') {
        try {
          writeJson(this.statusFile, { run_id: runId, mode, state: 'failed', from_version: fromVersion,
            target_version: targetVersion, at: new Date().toISOString(), error: message })
        } catch { /* Keep the original error even if the status directory is unavailable. */ }
      }
      try { rmSync(stagingDir, { recursive: true, force: true }) } catch { /* An exiting runner may hold files. */ }
      this.phase = 'idle'
      this.progress = undefined
      this.lastError = message
      if (error instanceof ClusterError) throw error
      throw new ClusterError(503, 'update_apply_failed', `执行热更新失败：${message}`)
    } finally {
      await dispatcher.close().catch(() => {})
    }
  }
}
