/** Tests for GitHub/mirror hot-update checks, verification, idle guards, and real Windows apply-update.ps1 install & rollback. */
import { execFileSync, fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { Writable } from 'node:stream'
import { createServer, type Server } from 'node:http'
import { listenForFetch } from './fixtures/http-listener.ts'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import JSZip from 'jszip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { AppUpdater, compareVersions, isAllowedPatchEntry } from '../src/cluster/app-update.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, createWriteStream: vi.fn(fs.createWriteStream) }
})

const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
const SCRIPT_SOURCE = resolve('scripts/apply-update.ps1')

let tempRoot: string
let store: Store
let server: Server | undefined

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'agents-update-'))
  const superagentDir = join(tempRoot, 'superagent')
  mkdirSync(join(superagentDir, '.local-cluster', 'app'), { recursive: true })
  mkdirSync(join(superagentDir, '.local-cluster', 'data'), { recursive: true })
  mkdirSync(join(superagentDir, 'scripts'), { recursive: true })
  writeFileSync(join(superagentDir, 'package.json'), JSON.stringify({ name: 'dsh-superagent', version: '1.3.1' }))
  writeFileSync(join(superagentDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  copyFileSync(SCRIPT_SOURCE, join(superagentDir, 'scripts', 'apply-update.ps1'))
  store = new Store(join(superagentDir, '.local-cluster', 'data', 'orchestrator.sqlite'))
})

afterEach(async () => {
  try { store.close() } catch {}
  if (server) {
    await new Promise<void>(resolveClose => server!.close(() => resolveClose()))
    server = undefined
  }
  rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5 })
})

async function startMockServer(handler: (url: string, res: import('node:http').ServerResponse) => void): Promise<string> {
  server = createServer((req, res) => handler(req.url ?? '/', res))
  const port = await listenForFetch(server)
  return `http://127.0.0.1:${port}`
}

async function buildZip(entries: Record<string, string>): Promise<Buffer> {
  const zip = new JSZip()
  for (const [name, content] of Object.entries(entries)) zip.file(name, content)
  return zip.generateAsync({ type: 'nodebuffer' })
}

describe('app-update helpers', () => {
  it('compares dotted versions across ver/v prefixes', () => {
    expect(compareVersions('1.3.1', 'ver1.3.2')).toBe(-1)
    expect(compareVersions('ver1.10.0', '1.2.9')).toBe(1)
    expect(compareVersions('v1.3.1', '1.3.1')).toBe(0)
  })

  it('allows only application-layer files and rejects user data, secrets, runtime, node_modules, and traversal', () => {
    expect(isAllowedPatchEntry('superagent/.local-cluster/app/local-host.js')).toBe(true)
    expect(isAllowedPatchEntry('superagent/package.json')).toBe(true)
    expect(isAllowedPatchEntry('superagent/scripts/apply-update.ps1')).toBe(true)
    expect(isAllowedPatchEntry('启动AGENTS.cmd')).toBe(true)

    expect(isAllowedPatchEntry('superagent/.local-cluster/data/orchestrator.sqlite')).toBe(false)
    expect(isAllowedPatchEntry('superagent/.env.local')).toBe(false)
    expect(isAllowedPatchEntry('.env')).toBe(false)
    expect(isAllowedPatchEntry('superagent/node_modules/zod/index.js')).toBe(false)
    expect(isAllowedPatchEntry('runtime/node.exe')).toBe(false)
    expect(isAllowedPatchEntry('../escape.js')).toBe(false)
    expect(isAllowedPatchEntry('C:/Windows/win.ini')).toBe(false)
  })
})

describe('AppUpdater service', () => {
  it('rejects an invalid build version instead of using a plausible version from package.json', () => {
    const superagentDir = join(tempRoot, 'superagent')
    for (const runningVersion of ['', '1.3', '../1.3.1']) {
      expect(() => new AppUpdater(store, new ClusterSettings(store), { superagentDir, runningVersion, port: 4178 }))
        .toThrow('Invalid running AGENTS build version')
    }
  })

  it('handles asynchronous disk failure during backpressure and allows a fresh download', async () => {
    const superagentDir = join(tempRoot, 'superagent'), file = 'AGENTS-ver1.3.2-app-patch.zip'
    const lock = sha256(readFileSync(join(superagentDir, 'pnpm-lock.yaml')))
    const bytes = Buffer.alloc(128 * 1024, 1)
    const url = await startMockServer((path, res) => {
      if (path === '/update-manifest.json') res.end(JSON.stringify({ version: '1.3.2', runtime_major: 22, lockfile_sha256: lock,
        patch: { file, url: url + '/' + file, sha256: sha256(bytes), size: bytes.length } }))
      else res.end(bytes)
    })
    const spawnApply = vi.fn(), onRestartRequired = vi.fn(), hasConcurrentWork = vi.fn(() => false)
    const updater = new AppUpdater(store, new ClusterSettings(store), { superagentDir, runningVersion: '1.3.1', port: 4178, platform: 'win32',
      nodeVersion: '22.20.0', manifestUrl: url + '/update-manifest.json', spawnApply, onRestartRequired, hasConcurrentWork })
    await updater.check()
    let staged = ''
    vi.mocked(createWriteStream).mockImplementationOnce(path => {
      staged = String(path)
      writeFileSync(staged, 'partial')
      return new Writable({ highWaterMark: 1, write(_chunk, _encoding, done) {
        setImmediate(() => done(new Error('ENOSPC')))
      } }) as ReturnType<typeof createWriteStream>
    })
    await expect(updater.apply({ target_version: '1.3.2' })).rejects.toThrow('ENOSPC')
    expect(updater.status()).toMatchObject({ phase: 'idle', error: 'ENOSPC' })
    expect(staged.endsWith(file)).toBe(true)
    expect(existsSync(staged)).toBe(false)
    expect(spawnApply).not.toHaveBeenCalled()
    expect(onRestartRequired).not.toHaveBeenCalled()
    hasConcurrentWork.mockReturnValueOnce(false).mockReturnValueOnce(true)
    await expect(updater.apply({ target_version: '1.3.2' })).rejects.toMatchObject({ code: 'update_busy' })
    expect(spawnApply).not.toHaveBeenCalled()
    expect(onRestartRequired).not.toHaveBeenCalled()
    expect((await updater.apply({ target_version: '1.3.2' })).phase).toBe('applying')
    expect(spawnApply).toHaveBeenCalledOnce()
  })

  it.each([true, false])('invalidates a successful check after a failed refresh (silent=%s)', async silent => {
    let failure = false
    const url = await startMockServer((_path, res) => {
      if (failure) res.writeHead(502).end('unavailable')
      else res.end(JSON.stringify({ version: '1.3.1' }))
    })
    const updater = new AppUpdater(store, new ClusterSettings(store), { superagentDir: join(tempRoot, 'superagent'),
      runningVersion: '1.3.1', port: 4178, platform: 'win32', manifestUrl: url })
    expect(await updater.check()).toMatchObject({ phase: 'idle', check: { mode: 'up_to_date' } })
    failure = true
    await expect(updater.check(silent)).rejects.toThrow('HTTP 502')
    expect(updater.status().check).toBeUndefined()
    expect(updater.status().error).toContain('HTTP 502')
    failure = false
    expect((await updater.check()).error).toBeUndefined()
  })

  it('blocks another update during verification, recovers expired receipts and accepts a late terminal record', async () => {
    const superagentDir = join(tempRoot, 'superagent')
    const dir = join(superagentDir, '.local-cluster', 'updates')
    mkdirSync(dir)
    const write = (state: string, at: string) => writeFileSync(join(dir, 'status.json'), JSON.stringify({
      run_id: 'same-run', state, from_version: '1.3.1', target_version: '1.3.2', at,
    }))
    const updater = new AppUpdater(store, new ClusterSettings(store), { superagentDir,
      runningVersion: '1.3.2', port: 4178, platform: 'win32' })
    write('verifying', new Date().toISOString())
    await expect(updater.check()).rejects.toMatchObject({ code: 'update_in_progress' })
    await expect(updater.apply({ target_version: '1.3.2' })).rejects.toMatchObject({ code: 'update_in_progress' })
    for (const at of ['invalid', new Date(Date.now() - 301_000).toISOString()]) {
      write('verifying', at)
      expect(updater.status().last_update).toMatchObject({ state: 'failed', error: expect.stringContaining('超时') })
      await expect(updater.apply({ target_version: '1.3.2' })).rejects.toMatchObject({ code: 'update_patch_unavailable' })
    }
    write('rolled_back', new Date().toISOString())
    expect(updater.status().last_update).toMatchObject({ run_id: 'same-run', state: 'rolled_back', from_version: '1.3.1' })
  })

  it('keeps the old host running if new work starts during the readiness handshake', async () => {
    let busy = false
    const url = await startMockServer((path, res) => {
      if (path === '/patch.zip') res.end('abc')
      else res.end(JSON.stringify({ version: '1.3.2', patch: { file: 'patch.zip', url: url + '/patch.zip',
        sha256: sha256('abc'), size: 3 } }))
    })
    const onRestartRequired = vi.fn()
    const updater = new AppUpdater(store, new ClusterSettings(store), { superagentDir: join(tempRoot, 'superagent'),
      runningVersion: '1.3.1', port: 4178, platform: 'win32', manifestUrl: url, onRestartRequired,
      hasConcurrentWork: () => busy, spawnApply: async () => { busy = true } })
    await updater.check()
    await expect(updater.apply({ target_version: '1.3.2' })).rejects.toMatchObject({ code: 'update_busy' })
    expect(onRestartRequired).not.toHaveBeenCalled()
    expect(updater.status()).toMatchObject({ phase: 'idle', last_update: { state: 'failed' } })
  })
  it('detects eligible incremental patch, downloads, verifies sha256, and hands off to the external runner', async () => {
    const superagentDir = join(tempRoot, 'superagent')
    // Editing the release metadata before starting an older build must not hide the update.
    const packageFile = join(superagentDir, 'package.json')
    writeFileSync(packageFile, JSON.stringify({ version: '1.3.2' }))
    const lockHash = sha256(readFileSync(join(superagentDir, 'pnpm-lock.yaml')))
    const patchBytes = await buildZip({
      'superagent/.local-cluster/app/local-host.js': 'console.log("v1.3.2")\n',
      'superagent/package.json': JSON.stringify({ name: 'dsh-superagent', version: '1.3.2' }),
    })
    const patchHash = sha256(patchBytes)

    const userAgents: (string | undefined)[] = []
    const baseUrl = await startMockServer((url, res) => {
      userAgents.push(res.req.headers['user-agent'])
      if (url === '/update-manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          schema: 1,
          version: '1.3.2',
          tag: 'ver1.3.2',
          lockfile_sha256: lockHash,
          runtime_major: 22,
          notes: '修复了热更新测试问题',
          patch: { file: 'AGENTS-ver1.3.2-app-patch.zip', url: `${baseUrl}/AGENTS-ver1.3.2-app-patch.zip`, sha256: patchHash, size: patchBytes.length },
        }))
        return
      }
      if (url === '/AGENTS-ver1.3.2-app-patch.zip') {
        res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(patchBytes.length) })
        res.end(patchBytes)
        return
      }
      res.writeHead(404).end()
    })

    let spawned: { runner: string; job: string } | undefined
    let restartTriggered = false
    const updater = new AppUpdater(store, new ClusterSettings(store), {
      superagentDir,
      runningVersion: '1.3.1',
      projectRoot: tempRoot,
      port: 4178,
      nodeVersion: '22.20.0',
      platform: 'win32',
      manifestUrl: `${baseUrl}/update-manifest.json`,
      spawnApply: (runner, job) => { spawned = { runner, job } },
      onRestartRequired: () => { restartTriggered = true },
    })

    expect(updater.status().current_version).toBe('1.3.1')
    const checked = await updater.check()
    expect(checked.current_version).toBe('1.3.1')
    expect(checked.check?.has_update).toBe(true)
    expect(checked.check?.mode).toBe('patch')
    expect(checked.check?.latest_tag).toBe('ver1.3.2')

    // Staging a new build while the old process is alive must not rewrite the rollback version.
    writeFileSync(packageFile, JSON.stringify({ version: '1.3.3' }))
    const applied = await updater.apply({ target_version: '1.3.2' })
    expect(applied.phase).toBe('applying')
    expect(applied.current_version).toBe('1.3.1')
    expect(applied.last_update).toMatchObject({ state: 'applying', from_version: '1.3.1', target_version: '1.3.2' })
    expect(userAgents).toEqual(['AGENTS/1.3.1', 'AGENTS/1.3.1'])
    expect(restartTriggered).toBe(true)
    expect(spawned).toBeDefined()
    expect(existsSync(spawned!.runner)).toBe(true)
    const job = JSON.parse(readFileSync(spawned!.job, 'utf8')) as { patch_sha256: string; from_version: string; target_version: string; patch_zip: string }
    expect(job.from_version).toBe('1.3.1')
    expect(job.target_version).toBe('1.3.2')
    expect(job.patch_sha256).toBe(patchHash)
    expect(sha256(readFileSync(job.patch_zip))).toBe(patchHash)
  })

  it('requires full package when pnpm-lock.yaml or runtime major version changed', async () => {
    const superagentDir = join(tempRoot, 'superagent')
    const baseUrl = await startMockServer((url, res) => {
      if (url === '/update-manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          schema: 1,
          version: '1.4.0',
          tag: 'ver1.4.0',
          lockfile_sha256: 'a'.repeat(64),
          runtime_major: 22,
          notes: '新增依赖',
          patch: { file: 'AGENTS-ver1.4.0-app-patch.zip', url: `${baseUrl}/AGENTS-ver1.4.0-app-patch.zip`, sha256: 'b'.repeat(64), size: 128 },
        }))
        return
      }
      res.writeHead(404).end()
    })
    const updater = new AppUpdater(store, new ClusterSettings(store), {
      superagentDir,
      runningVersion: '1.3.1',
      projectRoot: tempRoot,
      port: 4178,
      nodeVersion: '22.20.0',
      platform: 'win32',
      manifestUrl: `${baseUrl}/update-manifest.json`,
    })
    const checked = await updater.check()
    expect(checked.check?.has_update).toBe(true)
    expect(checked.check?.mode).toBe('full_required')
    expect(checked.check?.reason).toContain('pnpm-lock.yaml')
    await expect(updater.apply({ target_version: '1.4.0' })).rejects.toMatchObject({ status: 409 })
  })

  it('blocks apply when active work exists and rejects tampered patch checksums', async () => {
    const superagentDir = join(tempRoot, 'superagent')
    const lockHash = sha256(readFileSync(join(superagentDir, 'pnpm-lock.yaml')))
    const patchBytes = await buildZip({ 'superagent/package.json': '{"version":"1.3.2"}' })
    const baseUrl = await startMockServer((url, res) => {
      if (url === '/update-manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          schema: 1,
          version: '1.3.2',
          lockfile_sha256: lockHash,
          runtime_major: 22,
          patch: { file: 'AGENTS-ver1.3.2-app-patch.zip', url: `${baseUrl}/AGENTS-ver1.3.2-app-patch.zip`, sha256: 'f'.repeat(64), size: patchBytes.length },
        }))
        return
      }
      res.writeHead(200).end(patchBytes)
    })

    const updater = new AppUpdater(store, new ClusterSettings(store), {
      superagentDir,
      runningVersion: '1.3.1',
      projectRoot: tempRoot,
      port: 4178,
      nodeVersion: '22.20.0',
      platform: 'win32',
      manifestUrl: `${baseUrl}/update-manifest.json`,
      spawnApply: () => {},
    })
    await updater.check()

    store.set('master-chat-message:test', { state: 'running' })
    await expect(updater.apply({ target_version: '1.3.2' })).rejects.toMatchObject({ status: 409, code: 'update_busy' })

    store.delete('master-chat-message:test')
    await expect(updater.apply({ target_version: '1.3.2' })).rejects.toMatchObject({ status: 503, code: 'update_checksum_mismatch' })
  })

  it('falls back to GitHub Releases API when update-manifest.json is 404 and supports custom mirror URL', async () => {
    const superagentDir = join(tempRoot, 'superagent')
    const lockHash = sha256(readFileSync(join(superagentDir, 'pnpm-lock.yaml')))
    const baseUrl = await startMockServer((url, res) => {
      if (url === '/api-latest') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tag_name: 'ver1.3.1', body: '当前版本', html_url: 'https://github.com/Railgun19998/AGENTS/releases/tag/ver1.3.1', assets: [] }))
        return
      }
      if (url === '/mirror/update-manifest.json') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          schema: 1,
          version: '1.3.3',
          tag: 'ver1.3.3',
          lockfile_sha256: lockHash,
          runtime_major: 22,
          patch: { file: 'AGENTS-ver1.3.3-app-patch.zip', url: 'https://github.com/Railgun19998/AGENTS/releases/download/ver1.3.3/AGENTS-ver1.3.3-app-patch.zip', sha256: 'a'.repeat(64), size: 100 },
        }))
        return
      }
      res.writeHead(404).end()
    })

    const updater = new AppUpdater(store, new ClusterSettings(store), {
      superagentDir,
      runningVersion: '1.3.1',
      projectRoot: tempRoot,
      port: 4178,
      nodeVersion: '22.20.0',
      platform: 'win32',
      manifestUrl: `${baseUrl}/missing-manifest.json`,
      latestReleaseUrl: `${baseUrl}/missing-latest`,
      githubApiUrl: `${baseUrl}/api-latest`,
    })
    const fallback = await updater.check()
    expect(fallback.check?.has_update).toBe(false)
    expect(fallback.check?.mode).toBe('up_to_date')

    updater.saveConfig({ mirror_url: `${baseUrl}/mirror/`, expected_version: 0 })
    const mirrored = await updater.check()
    expect(mirrored.check?.has_update).toBe(true)
    expect(mirrored.check?.patch?.url).toBe(`${baseUrl}/mirror/AGENTS-ver1.3.3-app-patch.zip`)
    expect(updater.saveConfig({ mirror_url: '', expected_version: 1 }).check).toBeUndefined()
    await expect(updater.apply({ target_version: '1.3.3' })).rejects.toMatchObject({ code: 'update_patch_unavailable' })
  })

  it('discards a late manifest even when a mirror is changed back to the same address', async () => {
    const baseUrl = await startMockServer((_url, res) => res.end(JSON.stringify({
      schema: 1, version: '1.3.2', patch: { file: 'patch.zip', url: 'https://example.org/patch.zip', sha256: 'a'.repeat(64), size: 12 },
    })))
    const updater = new AppUpdater(store, new ClusterSettings(store), { superagentDir: join(tempRoot, 'superagent'), runningVersion: '1.3.1', port: 4178, platform: 'win32' })
    updater.saveConfig({ mirror_url: baseUrl, expected_version: 0 })
    const stale = updater.check()
    updater.saveConfig({ mirror_url: '', expected_version: 1 })
    updater.saveConfig({ mirror_url: baseUrl, expected_version: 2 })
    await expect(stale).rejects.toMatchObject({ code: 'update_source_changed' })
    expect(updater.status()).toMatchObject({ phase: 'idle', config: { version: 3 } })
    expect(updater.status().check).toBeUndefined()
    await expect(updater.apply({ target_version: '1.3.2' })).rejects.toMatchObject({ code: 'update_patch_unavailable' })
    expect((await updater.check()).check?.patch?.url).toBe(baseUrl + '/patch.zip')
  })

  it.each(['redirect', 'api'])('compares the %s fallback against the running build even when package.json changes or disappears', async source => {
    const superagentDir = join(tempRoot, 'superagent')
    const packageFile = join(superagentDir, 'package.json')
    const requests: string[] = []
    const baseUrl = await startMockServer((url, res) => {
      requests.push(url + ' ' + res.req.headers['user-agent'])
      if (url === '/latest' && source === 'redirect') {
        res.writeHead(302, { location: 'https://github.com/Railgun19998/AGENTS/releases/tag/ver1.3.2' }).end()
      } else if (url === '/api') res.end(JSON.stringify({ tag_name: 'ver1.3.2' }))
      else res.writeHead(404).end()
    })
    const updater = new AppUpdater(store, new ClusterSettings(store), {
      superagentDir, runningVersion: '1.3.1', port: 4178, platform: 'win32',
      manifestUrl: baseUrl + '/manifest', latestReleaseUrl: baseUrl + '/latest', githubApiUrl: baseUrl + '/api',
    })
    const expected = ['/manifest AGENTS/1.3.1', '/latest AGENTS/1.3.1']
    if (source === 'api') expected.push('/api AGENTS/1.3.1')
    writeFileSync(packageFile, JSON.stringify({ version: '1.3.2' }))
    for (const missing of [false, true]) {
      if (missing) rmSync(packageFile)
      expect(updater.status().current_version).toBe('1.3.1')
      expect(await updater.check()).toMatchObject({ current_version: '1.3.1',
        check: { latest_version: '1.3.2', has_update: true, mode: 'full_required' } })
      expect(requests.splice(0)).toEqual(expected)
    }
  })

  it('resolves latest release via github.com redirect without hitting rate-limited api.github.com', async () => {
    const superagentDir = join(tempRoot, 'superagent')
    // A newer running build must not offer to install itself if the checkout moved backwards.
    writeFileSync(join(superagentDir, 'package.json'), JSON.stringify({ version: '1.3.0' }))
    const baseUrl = await startMockServer((url, res) => {
      if (url === '/releases/latest') {
        res.writeHead(302, { location: 'https://github.com/Railgun19998/AGENTS/releases/tag/ver1.3.1' }).end()
        return
      }
      if (url === '/api-rate-limited') {
        res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ message: 'API rate limit exceeded' }))
        return
      }
      res.writeHead(404).end()
    })

    const updater = new AppUpdater(store, new ClusterSettings(store), {
      superagentDir,
      runningVersion: '1.3.1',
      projectRoot: tempRoot,
      port: 4178,
      nodeVersion: '22.20.0',
      platform: 'win32',
      manifestUrl: `${baseUrl}/missing-manifest.json`,
      latestReleaseUrl: `${baseUrl}/releases/latest`,
      githubApiUrl: `${baseUrl}/api-rate-limited`,
    })
    const checked = await updater.check()
    expect(checked.current_version).toBe('1.3.1')
    expect(checked.check?.has_update).toBe(false)
    expect(checked.check?.latest_tag).toBe('ver1.3.1')
    expect(checked.error).toBeUndefined()
  })
})

describe('AppUpdater Windows full package', () => {
  const file = 'AGENTS-ver1.6.0-windows-x64.zip'
  const target = { target_version: '1.6.0', mode: 'full' }
  const bytes = Buffer.from('full package fixture')
  const newLock = sha256('changed dependencies')

  async function fixture(chunked = false) {
    const superagentDir = join(tempRoot, 'superagent')
    mkdirSync(join(superagentDir, 'node_modules'))
    mkdirSync(join(tempRoot, 'runtime'))
    writeFileSync(join(tempRoot, 'runtime', 'node.exe'), 'bundled runtime')
    writeFileSync(join(superagentDir, 'package.json'), JSON.stringify({ name: 'dsh-superagent', version: '1.5.9' }))
    const localLock = sha256(readFileSync(join(superagentDir, 'pnpm-lock.yaml')))
    const requests: string[] = []
    const base = await startMockServer((path, res) => {
      requests.push(path)
      if (path.endsWith('/update-manifest.json')) res.end(JSON.stringify(manifest))
      else if (path === '/' + file || path === '/mirror/' + file) {
        if (chunked) res.writeHead(200, { 'transfer-encoding': 'chunked' })
        res.end(bytes)
      }
      else res.writeHead(404).end()
    })
    const manifest = {
      schema: 1, version: target.target_version, tag: 'ver1.6.0', runtime_major: 24, lockfile_sha256: newLock,
      patch: { file: 'patch.zip', url: base + '/patch.zip', size: 5, sha256: sha256('patch') },
      full: { file, url: base + '/' + file, size: bytes.length, sha256: sha256(bytes) },
    }
    const spawnApply = vi.fn((_runner: string, _job: string) => {}), onRestartRequired = vi.fn()
    const hasConcurrentWork = vi.fn(() => false)
    const updater = new AppUpdater(store, new ClusterSettings(store), {
      runningVersion: '1.5.9', platform: 'win32', nodeVersion: '24.16.0', superagentDir,
      port: Number(new URL(base).port), manifestUrl: base + '/update-manifest.json',
      spawnApply, onRestartRequired, hasConcurrentWork,
    })
    return { updater, manifest, base, requests, localLock, superagentDir, spawnApply, onRestartRequired, hasConcurrentWork }
  }

  it.each(['lock', 'runtime', 'no patch'])('selects only the verified full asset for %s and requires explicit consent', async cause => {
    const { updater, manifest, base, requests, localLock, spawnApply, onRestartRequired } = await fixture()
    if (cause !== 'lock') manifest.lockfile_sha256 = localLock
    if (cause === 'runtime') manifest.runtime_major = 26
    if (cause === 'no patch') Reflect.deleteProperty(manifest, 'patch')
    updater.saveConfig({ mirror_url: base + '/mirror/', expected_version: 0 })
    expect((await updater.check()).check).toMatchObject({
      mode: 'full', has_update: true, latest_version: '1.6.0', full: { url: base + '/mirror/' + file },
    })
    await expect(updater.apply({ target_version: target.target_version })).rejects.toMatchObject({ status: 409, code: 'update_patch_unavailable' })
    await expect(updater.apply({ ...target, target_version: '1.6.1' })).rejects.toMatchObject({ status: 409, code: 'update_version_mismatch' })
    expect(requests).toEqual(['/mirror/update-manifest.json'])
    const result = await updater.apply(target)
    expect(requests).toEqual(['/mirror/update-manifest.json', '/mirror/' + file])
    expect(result).toMatchObject({ phase: 'applying', last_update: { mode: 'full', state: 'applying' } })
    expect(spawnApply).toHaveBeenCalledOnce()
    const [, jobPath] = spawnApply.mock.calls[0]!
    const job = JSON.parse(readFileSync(jobPath, 'utf8'))
    expect(job).toMatchObject({
      mode: 'full', from_version: '1.5.9', target_version: '1.6.0', patch_sha256: sha256(bytes),
      runtime_major: manifest.runtime_major, lockfile_sha256: manifest.lockfile_sha256,
    })
    expect(job.patch_zip).toBe(join(job.staging_dir, file))
    expect(readFileSync(job.patch_zip)).toEqual(bytes)
    expect(JSON.parse(readFileSync(join(job.staging_dir, 'proceed.json'), 'utf8')).run_id).toBe(result.last_update?.run_id)
    expect(onRestartRequired).toHaveBeenCalledOnce()
  })

  it('prefers a compatible patch and rejects a request to substitute the full archive', async () => {
    const { updater, manifest, localLock, requests, superagentDir } = await fixture()
    manifest.lockfile_sha256 = localLock
    expect((await updater.check()).check?.mode).toBe('patch')
    await expect(updater.apply(target)).rejects.toMatchObject({ status: 409 })
    writeFileSync(join(superagentDir, 'pnpm-lock.yaml'), 'changed after check')
    await expect(updater.apply({ target_version: target.target_version })).rejects.toMatchObject({ code: 'update_installation_changed' })
    expect(requests).toEqual(['/update-manifest.json'])
  })

  it.each(['no lock', 'no runtime version', 'no full archive', 'wrong package name', 'over 1 GiB', 'source tree', 'missing runtime'])(
    'keeps the manual upgrade path for %s', async reason => {
      const { updater, manifest, superagentDir, requests, spawnApply } = await fixture()
      if (reason === 'no lock') Reflect.deleteProperty(manifest, 'lockfile_sha256')
      if (reason === 'no runtime version') Reflect.deleteProperty(manifest, 'runtime_major')
      if (reason === 'no full archive') Reflect.deleteProperty(manifest, 'full')
      if (reason === 'wrong package name') manifest.full.file = 'AGENTS-ver1.6.0-source.zip'
      if (reason === 'over 1 GiB') manifest.full.size = 1024 ** 3 + 1
      if (reason === 'source tree') mkdirSync(join(superagentDir, 'src'))
      if (reason === 'missing runtime') rmSync(join(tempRoot, 'runtime', 'node.exe'))
      expect((await updater.check()).check).toMatchObject({ has_update: true, mode: 'full_required' })
      await expect(updater.apply(target)).rejects.toMatchObject({ status: 409 })
      expect(requests).toEqual(['/update-manifest.json'])
      expect(spawnApply).not.toHaveBeenCalled()
    })

  it('rejects an untrusted full asset URL before download', async () => {
    const { updater, manifest, requests } = await fixture()
    manifest.full.url = 'https://untrusted.invalid/' + file
    await expect(updater.check()).rejects.toMatchObject({ code: 'untrusted_update_url' })
    await expect(updater.apply(target)).rejects.toMatchObject({ status: 409 })
    expect(requests).toEqual(['/update-manifest.json'])
  })

  it('re-checks the installed layout between check and apply', async () => {
    const { updater, superagentDir, requests } = await fixture()
    expect((await updater.check()).check?.mode).toBe('full')
    mkdirSync(join(superagentDir, 'src'))
    await expect(updater.apply(target)).rejects.toMatchObject({ status: 409, code: 'update_full_unavailable' })
    expect(requests).toEqual(['/update-manifest.json'])
  })

  it.each([
    ['size header', 'update_size_mismatch'],
    ['short stream', 'update_size_mismatch'],
    ['long stream', 'update_size_mismatch'],
    ['checksum', 'update_checksum_mismatch'],
    ['busy before download', 'update_busy'],
    ['busy after download', 'update_busy'],
  ])('does not hand off on %s failure', async (fault, code) => {
    const { updater, manifest, requests, spawnApply, onRestartRequired, hasConcurrentWork } = await fixture(fault.endsWith('stream'))
    if (fault === 'size header' || fault === 'short stream') manifest.full.size++
    if (fault === 'long stream') manifest.full.size--
    if (fault === 'checksum') manifest.full.sha256 = sha256('other package')
    if (fault === 'busy before download') hasConcurrentWork.mockReturnValueOnce(true)
    if (fault === 'busy after download') hasConcurrentWork.mockReturnValueOnce(false).mockReturnValueOnce(true)
    expect((await updater.check()).check?.mode).toBe('full')
    await expect(updater.apply(target)).rejects.toMatchObject({ status: code === 'update_busy' ? 409 : 503, code })
    expect(requests).toEqual(fault === 'busy before download' ? ['/update-manifest.json'] : ['/update-manifest.json', '/' + file])
    expect(updater.status().phase).toBe('idle')
    expect(spawnApply).not.toHaveBeenCalled()
    expect(onRestartRequired).not.toHaveBeenCalled()
  })
})

describe.skipIf(process.platform !== 'win32')('apply-update.ps1 real execution', () => {
  it.each([
    ['superagent/.env.local', 'disallowed'],
    ['superagent/.local-cluster/data/orchestrator.sqlite', 'disallowed'],
    ['superagent/node_modules/../../.env.local', 'Invalid update entry'],
    ['runtime/extra.dll:metadata', 'Invalid update entry'],
    ['SUPERAGENT/package.json', 'Duplicate update entry'],
    ['wrong version', 'build version mismatch'],
    ['wrong lock', 'lockfile mismatch'],
    ['bad runtime', 'runtime or dependencies'],
  ])('rejects an invalid Windows package before handing off (%s)', async (fault, message) => {
    const dir = join(tempRoot, 'superagent'), file = 'AGENTS-ver1.6.0-windows-x64.zip'
    mkdirSync(join(dir, 'node_modules'))
    mkdirSync(join(tempRoot, 'runtime'))
    writeFileSync(join(tempRoot, 'runtime/node.exe'), 'original')
    writeFileSync(join(dir, '.env.local'), 'keep')
    writeFileSync(join(dir, 'scripts/start-local.ps1'), 'exit 1')
    const zip = new JSZip()
    const add = (path: string, data: string) => zip.file(file.slice(0, -4) + '/' + path, data, { createFolders: false })
    add('superagent/package.json', JSON.stringify({ name: 'dsh-superagent', version: fault === 'wrong version' ? '1.5.9' : '1.6.0' }))
    add('superagent/.local-cluster/app/build-manifest.json', JSON.stringify({ schema: 1, version: '1.6.0' }))
    add('superagent/pnpm-lock.yaml', fault === 'wrong lock' ? 'unexpected' : 'new lock')
    for (const name of ['pnpm-workspace.yaml', 'scripts/start-local.ps1', 'scripts/stop-local.ps1', 'scripts/apply-update.ps1']) {
      add('superagent/' + name, 'fixture')
    }
    if (fault.includes('/')) add(fault, 'refuse')
    const bytes = await zip.generateAsync({ type: 'nodebuffer' })
    const base = await startMockServer((path, res) => {
      if (path === '/' + file) res.end(bytes)
      else res.end(JSON.stringify({ version: '1.6.0', runtime_major: 24, lockfile_sha256: sha256('new lock'),
        full: { file, url: base + '/' + file, size: bytes.length, sha256: sha256(bytes) } }))
    })
    const onRestartRequired = vi.fn()
    const updater = new AppUpdater(store, new ClusterSettings(store), {
      superagentDir: dir, runningVersion: '1.5.9', port: Number(new URL(base).port), manifestUrl: base, onRestartRequired,
    })
    expect((await updater.check()).check?.mode).toBe('full')
    await expect(updater.apply({ target_version: '1.6.0', mode: 'full' })).rejects.toThrow(message)
    expect(onRestartRequired).not.toHaveBeenCalled()
    expect(updater.status().last_update).toMatchObject({ state: 'failed', mode: 'full' })
    expect(readFileSync(join(tempRoot, 'runtime/node.exe'), 'utf8')).toBe('original')
    expect(readFileSync(join(dir, '.env.local'), 'utf8')).toBe('keep')
    expect(store.db.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' })
  }, 20000)

  it.each(['exit 0', 'invalid archive'])('does not stop on preflight failure (%s)', async kind => {
    const superagentDir = join(tempRoot, 'superagent')
    if (kind === 'exit 0') writeFileSync(join(superagentDir, 'scripts', 'apply-update.ps1'), 'exit 0')
    const url = await startMockServer((path, res) => {
      if (path === '/patch.zip') res.end('abc')
      else res.end(JSON.stringify({ version: '1.3.2', patch: { file: 'patch.zip', url: url + '/patch.zip',
        sha256: sha256('abc'), size: 3 } }))
    })
    const onRestartRequired = vi.fn()
    const updater = new AppUpdater(store, new ClusterSettings(store), { superagentDir,
      runningVersion: '1.3.1', port: Number(new URL(url).port), manifestUrl: url, onRestartRequired })
    await updater.check()
    await expect(updater.apply({ target_version: '1.3.2' })).rejects.toMatchObject({ code: 'update_apply_failed' })
    expect(onRestartRequired).not.toHaveBeenCalled()
    expect(updater.status()).toMatchObject({ phase: 'idle', last_update: { state: 'failed', run_id: expect.any(String) } })
    if (kind === 'exit 0') expect(updater.status().error).toContain('启动确认前已退出')
  }, 20000)

  it.each(['install', 'rollback'])('does not stop a different instance on the same port during %s', async phase => {
    const superagentDir = join(tempRoot, 'superagent'), root = join(superagentDir, '.local-cluster')
    const entry = join(root, 'app', 'local-host.js'), updates = join(root, 'updates'), staging = join(updates, 'staging')
    const status = join(updates, 'status.json'), archive = join(staging, 'patch.zip'), job = join(staging, 'job.json')
    const marker = join(tempRoot, 'start-host'), ready = join(tempRoot, 'ready'), stop = join(tempRoot, 'stop')
    const start = join(tempRoot, 'test-start.ps1'), data = join(root, 'data')
    mkdirSync(staging, { recursive: true })
    const probe = createServer()
    const port = await listenForFetch(probe)
    await new Promise<void>(done => probe.close(() => done()))
    const bytes = await buildZip({ 'superagent/package.json': '{"version":"1.3.2"}' })
    writeFileSync(archive, bytes)
    writeFileSync(job, JSON.stringify({ schema: 1, from_version: '1.3.1', target_version: '1.3.2',
      patch_zip: archive, patch_sha256: sha256(bytes), project_root: tempRoot, superagent_dir: superagentDir,
      port, host_pid: 0, data_dir: data, status_file: status, staging_dir: staging, updates_dir: updates,
      backup_dir: join(updates, 'backups', 'before'), start_script: start }))
    writeFileSync(start, `param([switch]$NoBrowser, [int]$Port, [string]$DataDirectory)
      Set-Content -LiteralPath '${marker}' -Value 'start'
      while (-not (Test-Path -LiteralPath '${ready}')) { Start-Sleep -Milliseconds 100 }
      exit 1`)
    writeFileSync(entry, `
      const fs = require('node:fs')
      const srv = require('node:http').createServer((req, res) => {
        if (req.method === 'POST') fs.writeFileSync(${JSON.stringify(stop)}, 'unexpected stop')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ pid: process.pid, port: ${port}, entrypoint: __filename, data_dir: ${JSON.stringify(data)},
          nonce: 'test-instance', update_run: 'a-different-update' }))
      })
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(marker)})) return
        clearInterval(timer)
        srv.listen(${port}, '127.0.0.1', () => {
          fs.writeFileSync(${JSON.stringify(ready)}, 'listening')
          process.send('listening')
        })
      }, 50)
    `)
    if (phase === 'install') writeFileSync(marker, 'start')
    const child = fork(entry, [], { execArgv: [], silent: true })
    try {
      if (phase === 'install') await once(child, 'message')
      expect(() => execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT_SOURCE, '-JobFile', job],
        { windowsHide: true, stdio: 'pipe', timeout: 20000 })).toThrow()
      const result = JSON.parse(readFileSync(status, 'utf8'))
      expect(result.state).toBe('failed')
      expect(result.error).toContain(phase === 'install' ? 'occupied after shutdown' : 'not owned by this update')
      expect(existsSync(stop)).toBe(false)
      expect(child.exitCode).toBeNull()
      expect(JSON.parse(readFileSync(join(superagentDir, 'package.json'), 'utf8')).version).toBe(phase === 'install' ? '1.3.1' : '1.3.2')
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit')
        child.kill()
        await exited
      }
    }
  }, 30000)

  it.each([false, true])('waits for the host and preserves data (backup failure=%s)', async failBackup => {
    const superagentDir = join(tempRoot, 'superagent')
    const appDir = join(superagentDir, '.local-cluster', 'app')
    const dataDir = join(tempRoot, 'custom data')
    mkdirSync(dataDir)
    store.close()
    copyFileSync(store.path, join(dataDir, 'orchestrator.sqlite'))
    const updatesDir = join(superagentDir, '.local-cluster', 'updates')
    const stagingDir = join(updatesDir, 'staging', '1.3.2')
    mkdirSync(stagingDir, { recursive: true })

    writeFileSync(join(appDir, 'local-host.js'), '// old host 1.3.1\n')
    writeFileSync(join(appDir, 'visual-old-chunk.js'), '// stale chunk\n')
    writeFileSync(join(superagentDir, '.env.local'), 'OPENAI_API_KEY=secret-keep-me\n')

    // Run the real launcher in the fixture on a non-default port and data directory.
    const probe = createServer()
    const testPort = await listenForFetch(probe)
    await new Promise<void>(done => probe.close(() => done()))
    copyFileSync(resolve('scripts/start-local.ps1'), join(superagentDir, 'scripts', 'start-local.ps1'))
    const observed = join(tempRoot, 'observed.json')
    const newHost = `
      // new host 1.3.2
      const { createServer } = require('node:http')
      const { readFileSync, writeFileSync } = require('node:fs')
      const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
      const port = Number(process.env.CLUSTER_LOCAL_PORT)
      if (port !== ${testPort}) process.exit(2)
      const srv = createServer((req, res) => {
        if (req.url === '/') {
          res.writeHead(200, { 'content-type': 'text/html', connection: 'close' })
          res.end('<title>AGENTS</title><script src="/local-ui.js"></script>')
          return
        }
        if (req.url !== '/orchestrator/api/app-update') { res.writeHead(404).end(); return }
        writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ port, dataDir: process.env.CLUSTER_LOCAL_DATA_DIR }))
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
        res.end(JSON.stringify({ current_version: pkg.version }))
        srv.close()
      })
      srv.listen(port, '127.0.0.1')
      setTimeout(() => srv.close(), 20000).unref()
    `
    const patchZip = join(stagingDir, 'AGENTS-ver1.3.2-app-patch.zip')
    const patchBytes = await buildZip({
      'superagent/.local-cluster/app/local-host.js': newHost,
      'superagent/.local-cluster/app/visual-new-chunk.js': '// new chunk\n',
      'superagent/package.json': JSON.stringify({ name: 'dsh-superagent', version: '1.3.2' }),
    })
    writeFileSync(patchZip, patchBytes)

    const statusFile = join(updatesDir, 'status.json')
    const backupDir = join(updatesDir, 'backups', '1.3.1-test')
    const jobFile = join(stagingDir, 'job.json')
    if (failBackup) {
      writeFileSync(join(appDir, 'local-host.js'), newHost)
      mkdirSync(join(updatesDir, 'backups'))
      writeFileSync(backupDir, 'not a directory')
    }
    // Remain alive past the old 15 s cutoff, even on slow CI machines.
    const previous = spawn(process.execPath, ['-e', `
      const fs = require('node:fs')
      const poll = setInterval(() => {
        if (!fs.existsSync(process.argv[1])) return
        clearInterval(poll)
        setTimeout(() => process.exit(0), ${failBackup ? 250 : 16500})
      }, 50)
      setTimeout(() => process.exit(1), 45000).unref()
    `, statusFile], { windowsHide: true, stdio: 'ignore' })
    expect(previous.pid).toBeTruthy()
    writeFileSync(jobFile, JSON.stringify({
      schema: 1,
      from_version: '1.3.1',
      target_version: '1.3.2',
      patch_zip: patchZip,
      patch_sha256: sha256(patchBytes),
      project_root: tempRoot,
      superagent_dir: superagentDir,
      data_dir: dataDir,
      port: testPort,
      host_pid: previous.pid,
      status_file: statusFile,
      backup_dir: backupDir,
      staging_dir: stagingDir,
      updates_dir: updatesDir,
    }))

    const apply = () => execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT_SOURCE, '-JobFile', jobFile], {
      windowsHide: true,
      stdio: 'pipe',
      timeout: 55000,
    })

    if (failBackup) {
      expect(apply).toThrow()
      expect(JSON.parse(readFileSync(statusFile, 'utf8'))).toMatchObject({
        state: 'failed', error: expect.stringContaining('Original host ver1.3.1 restarted and verified.'),
      })
      expect(JSON.parse(readFileSync(observed, 'utf8'))).toEqual({ port: testPort, dataDir })
      expect(existsSync(join(appDir, 'visual-old-chunk.js'))).toBe(true)
      return
    }
    apply()
    const status = JSON.parse(readFileSync(statusFile, 'utf8')) as { state: string; target_version: string }
    expect(status.state).toBe('succeeded')
    expect(status.target_version).toBe('1.3.2')
    expect(JSON.parse(readFileSync(observed, 'utf8'))).toEqual({ port: testPort, dataDir })
    expect(readFileSync(join(appDir, 'local-host.js'), 'utf8')).toBe(newHost)
    expect(existsSync(join(appDir, 'visual-old-chunk.js'))).toBe(false)
    expect(existsSync(join(appDir, 'visual-new-chunk.js'))).toBe(true)
    expect(readFileSync(join(superagentDir, '.env.local'), 'utf8')).toBe('OPENAI_API_KEY=secret-keep-me\n')
    expect(existsSync(join(backupDir, 'data', 'orchestrator.sqlite'))).toBe(true)
  }, 60000)

  it.each([true, false])('restores files and reports rollback only if the old host recovers (healthy=%s)', async healthy => {
    const superagentDir = join(tempRoot, 'superagent')
    const appDir = join(superagentDir, '.local-cluster', 'app')
    const dataDir = join(superagentDir, '.local-cluster', 'data')
    const updatesDir = join(superagentDir, '.local-cluster', 'updates')
    const stagingDir = join(updatesDir, 'staging', '1.3.2')
    mkdirSync(stagingDir, { recursive: true })

    writeFileSync(join(appDir, 'local-host.js'), '// original 1.3.1\n')
    const patchZip = join(stagingDir, 'AGENTS-ver1.3.2-app-patch.zip')
    const patchBytes = await buildZip({
      'superagent/.local-cluster/app/local-host.js': '// broken 1.3.2\n',
      'superagent/package.json': JSON.stringify({ name: 'dsh-superagent', version: '1.3.2' }),
    })
    writeFileSync(patchZip, patchBytes)

    const probe = createServer()
    await new Promise<void>(done => probe.listen(0, '127.0.0.1', done))
    const port = (probe.address() as AddressInfo).port
    await new Promise<void>(done => probe.close(() => done()))
    const responder = join(tempRoot, 'old-host.mjs')
    const checked = join(tempRoot, 'checked.txt')
    writeFileSync(responder, `
      import { createServer } from 'node:http'
      import { readFileSync, writeFileSync } from 'node:fs'
      const version = JSON.parse(readFileSync(${JSON.stringify(join(superagentDir, 'package.json'))}, 'utf8')).version
      const srv = createServer((req, res) => {
        writeFileSync(${JSON.stringify(checked)}, req.url)
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' })
        res.end(JSON.stringify({ current_version: version }))
        srv.close()
      })
      srv.listen(${port}, '127.0.0.1')
      setTimeout(() => srv.close(), 15000).unref()
    `)
    const markerFile = join(tempRoot, 'start-attempts.txt')
    const candidate = join(tempRoot, 'candidate.mjs'), receipt = join(tempRoot, 'candidate-stop.txt')
    if (healthy) writeFileSync(candidate, `
      import { createServer } from 'node:http'
      import { writeFileSync } from 'node:fs'
      const srv = createServer((req, res) => {
        res.setHeader('content-type', 'application/json')
        if (req.method === 'GET') return res.end(JSON.stringify({
          pid: process.pid, port: ${port}, entrypoint: ${JSON.stringify(join(appDir, 'local-host.js'))},
          data_dir: ${JSON.stringify(dataDir)}, update_run: process.env.CLUSTER_LOCAL_UPDATE_RUN, nonce: 'this-instance'
        }))
        if (req.headers['x-agents-instance'] !== 'this-instance' || req.headers['x-agents-action'] !== 'stop') {
          res.writeHead(403).end()
          return
        }
        writeFileSync(${JSON.stringify(receipt)}, 'stopped')
        res.end(JSON.stringify({ idle: true, pid: process.pid }))
        srv.close()
      })
      srv.listen(${port}, '127.0.0.1', () => writeFileSync(${JSON.stringify(receipt)}, 'ready'))
      setTimeout(() => srv.close(), 15000).unref()
    `)
    const flakyStartPs1 = join(tempRoot, 'flaky-start.ps1')
    writeFileSync(flakyStartPs1, `param([switch]$NoBrowser, [int]$Port, [string]$DataDirectory)
if ($Port -ne ${port} -or $DataDirectory -ne '${dataDir}') { exit 8 }
if (-not (Test-Path -LiteralPath '${markerFile}')) {
  Set-Content -LiteralPath '${markerFile}' -Value '1'
  ${healthy ? `Start-Process -FilePath '${process.execPath}' -ArgumentList '"${candidate}"' -WindowStyle Hidden
  while (-not (Test-Path -LiteralPath '${receipt}')) { Start-Sleep -Milliseconds 100 }` : ''}
  exit 1
}
Set-Content -LiteralPath '${markerFile}' -Value '2'
${healthy ? `Start-Process -FilePath '${process.execPath}' -ArgumentList '"${responder}"' -WindowStyle Hidden` : 'exit 7'}
exit 0
`)

    const statusFile = join(updatesDir, 'status.json')
    const backupDir = join(updatesDir, 'backups', '1.3.1-rollback')
    const jobFile = join(stagingDir, 'job.json')
    writeFileSync(jobFile, JSON.stringify({
      schema: 1,
      from_version: '1.3.1',
      target_version: '1.3.2',
      patch_zip: patchZip,
      patch_sha256: sha256(patchBytes),
      project_root: tempRoot,
      superagent_dir: superagentDir,
      data_dir: dataDir,
      port,
      host_pid: 0,
      status_file: statusFile,
      backup_dir: backupDir,
      staging_dir: stagingDir,
      updates_dir: updatesDir,
      start_script: flakyStartPs1,
    }))

    let exitCode = 0
    store.close()
    try {
      execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT_SOURCE, '-JobFile', jobFile], {
        windowsHide: true,
        stdio: 'pipe',
        timeout: 30000,
      })
    } catch (error) {
      exitCode = (error as { status?: number }).status ?? 1
    }

    expect(exitCode).toBe(1)
    const status = JSON.parse(readFileSync(statusFile, 'utf8')) as { state: string; error?: string }
    expect(status.state).toBe(healthy ? 'rolled_back' : 'failed')
    expect(status.error).toContain('New version failed to start')
    if (healthy) {
      expect(readFileSync(receipt, 'utf8')).toBe('stopped')
      expect(status.error).toContain('rolled back')
      expect(readFileSync(checked, 'utf8')).toBe('/orchestrator/api/app-update')
    } else {
      expect(status.error).toContain('Restored version failed to start (exit code 7)')
      expect(status).toMatchObject({ backup_dir: backupDir })
    }
    expect(readFileSync(join(appDir, 'local-host.js'), 'utf8')).toBe('// original 1.3.1\n')
    expect(JSON.parse(readFileSync(join(superagentDir, 'package.json'), 'utf8')).version).toBe('1.3.1')
    expect(readFileSync(markerFile, 'utf8').trim()).toBe('2')
  }, 40000)
})
