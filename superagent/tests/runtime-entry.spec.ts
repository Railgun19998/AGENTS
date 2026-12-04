import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))
vi.mock('node:fs', async original => ({ ...await original<typeof import('node:fs')>(), statSync: vi.fn() }))
let runtimeEntry: typeof import('../src/cluster/runtime-entry.ts').runtimeEntry
let installed: string, files: Set<string>
const packageDirectory = (version: string) => `C:\\Program Files\\WindowsApps\\OpenAI.Codex_${version}_x64__2p2nqsd0c76g0`
const binary = (directory: string) => join(directory, 'app', 'resources', 'codex.exe')
beforeEach(async () => {
  vi.resetModules(); vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-05T00:00:00Z'))
  vi.stubGlobal('process', { ...process, platform: 'win32', env: { ...process.env, CLUSTER_CODEX_BINARY: '' } })
  installed = packageDirectory('26.1123.13983.0'); files = new Set([binary(installed)])
  vi.mocked(statSync).mockImplementation(path => { if (!files.has(String(path))) throw new Error('missing'); return { isFile: () => true } as ReturnType<typeof statSync> })
  vi.mocked(execFileSync).mockReset().mockImplementation(command => command === 'powershell.exe' ? installed : 'C:\\vscode\\codex.exe')
  runtimeEntry = (await import('../src/cluster/runtime-entry.ts')).runtimeEntry
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks() })

it('prefers the registered desktop package to a versioned VS Code binary on PATH', () => {
  expect(runtimeEntry('codex_app_server')).toEqual({ path: binary(installed), source: 'installation', available: true })
  expect(vi.mocked(execFileSync).mock.calls.map(call => call[0])).toEqual(['powershell.exe'])
})
it('resolves the durable desktop selector without storing the installation version', () => {
  expect(runtimeEntry('codex_app_server', 'codex-desktop')).toMatchObject({ path: binary(installed), source: 'installation', available: true })
})
it('recovers an old saved WindowsApps path using the current registration', () => {
  expect(runtimeEntry('codex_app_server', binary(packageDirectory('26.1120.6357.0')))).toEqual({ path: binary(installed), source: 'installation', available: true })
})
it('immediately rediscovers the package when an update removes the cached executable', () => {
  const first = runtimeEntry('codex_app_server', 'codex-desktop')
  files.delete(first.path); installed = packageDirectory('26.1205.1.0'); files.add(binary(installed))
  expect(runtimeEntry('codex_app_server', 'codex-desktop').path).toBe(binary(installed))
  expect(execFileSync).toHaveBeenCalledTimes(2)
})
it('refreshes the registration after 30 seconds even if the old package is retained', () => {
  const first = runtimeEntry('codex_app_server', 'codex-desktop')
  installed = packageDirectory('26.1205.2.0'); files.add(binary(installed))
  expect(runtimeEntry('codex_app_server', 'codex-desktop').path).toBe(first.path)
  vi.advanceTimersByTime(30000)
  expect(runtimeEntry('codex_app_server', 'codex-desktop').path).toBe(binary(installed))
})
it.each(['codex-desktop', binary(packageDirectory('26.1120.6357.0'))])('does not switch desktop configuration %s to VS Code when desktop is unavailable', configured => {
  installed = ''
  expect(runtimeEntry('codex_app_server', configured)).toMatchObject({ source: 'installation', available: false })
  expect(vi.mocked(execFileSync).mock.calls.map(call => call[0])).toEqual(['powershell.exe'])
})
it.each([true, false])('preserves an explicit custom executable, available=%s', available => {
  const path = 'C:\\Tools\\codex.exe'; if (available) files.add(path)
  expect(runtimeEntry('codex_app_server', path)).toEqual({ path, source: 'configuration', available })
  expect(execFileSync).not.toHaveBeenCalled()
})
it('preserves an environment override when no desktop selector is saved', () => {
  const path = 'C:\\Custom\\codex.exe'; process.env.CLUSTER_CODEX_BINARY = path; files.add(path)
  expect(runtimeEntry('codex_app_server')).toEqual({ path, source: 'environment', available: true })
  expect(execFileSync).not.toHaveBeenCalled()
})
it('reports a failed package query as unavailable without launching another executable', () => {
  vi.mocked(execFileSync).mockImplementation(() => { throw new Error('query failed') })
  expect(runtimeEntry('codex_app_server', 'codex-desktop')).toEqual({ path: '', source: 'installation', available: false })
})
it('retains PATH discovery for an unconfigured CLI-only installation', () => {
  installed = ''
  expect(runtimeEntry('codex_app_server')).toEqual({ path: 'C:\\vscode\\codex.exe', source: 'path', available: true })
})
