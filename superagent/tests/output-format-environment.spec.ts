import { afterEach, expect, it, vi } from 'vitest'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { VisualBlocksSchema } from '../src/cluster/visual-model.ts'

const { environments, containerOperations } = vi.hoisted(() => ({ environments: [] as any[], containerOperations: [] as any[] }))
// Execute the exact rule-cache operation against an isolated stand-in filesystem; Docker itself is not claimed tested.
vi.mock('../src/executor/adapters/container-command.ts', () => ({ containerCommand: async (session: any, command: string) => {
  const program = command.slice("node -e '".length, -1).replaceAll("'\\''", "'")
  const request = JSON.parse(program.slice(program.lastIndexOf(')(') + 2, program.lastIndexOf(').then')))
  containerOperations.push({ environment: session.environment, operation: request.operation, root: request.root })
  const { ruleDirectoryOperation } = await import('../src/executor/adapters/agy-rule-cache.ts')
  const result = await ruleDirectoryOperation({ ...request, root: join(session.directory, 'mock-container-rules') })
  return { exitCode: 0, stdout: JSON.stringify(result), timedOut: false, aborted: false }
} }))
// Replace environment activation only; keep each actual adapter's stdio and read-only policy.
vi.mock('../src/executor/adapters/environment-process.ts', async original => ({
  ...await original<typeof import('../src/executor/adapters/environment-process.ts')>(),
  spawnEnvironment: (binary: string, args: string[], options: any, environment: any) => {
    environments.push(environment); return spawn(process.execPath, args, options)
  },
  captureEnvironment: async (binary: string, args: string[], options: any, environment: any) => {
    environments.push(environment); return promisify(execFile)(process.execPath, args, options)
  },
}))
const directories: string[] = []
afterEach(() => { environments.length = 0; containerOperations.length = 0; for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })
const schema = z.toJSONSchema(z.object({ state: z.enum(['ready', 'blocked', 'failed']), summary: z.string(), blocks: VisualBlocksSchema }).strict())
it('rejects an inherited native Docker text-correction context before launching any host subprocess', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agy-inherited-container-')); directories.push(directory)
  const adapter = new AgyReasoner({ directory, binary: process.execPath, prefix: [resolve('tests/fixtures/agy-server.mjs'), 'success'], timeout_ms: 3000 })
  await expect(adapter.runRaw('executor', 'synthetic report', {}, new AbortController().signal, undefined,
    { directory, environment: { kind: 'docker', executable: 'fixture-docker', container_id: 'fixture', directory: '/approved' },
      read_only: true, network_access: false, event() {}, request: async () => ({}) })).rejects.toThrow('容器内')
  expect(environments).toEqual([])
})
it('bounds real metadata subprocess output, failure and cancellation', async () => {
  const actual = await vi.importActual<typeof import('../src/executor/adapters/environment-process.ts')>('../src/executor/adapters/environment-process.ts')
  const options = { windowsHide: true, timeout: 1500, signal: new AbortController().signal }
  await expect(actual.captureEnvironment(process.execPath, ['-e', 'process.stdout.write("metadata")'], options)).resolves.toEqual({ stdout: 'metadata' })
  await expect(actual.captureEnvironment(process.execPath, ['-e', 'process.exit(5)'], options)).rejects.toThrow('failed')
  await expect(actual.captureEnvironment(process.execPath, ['-e', 'process.stdout.write("x".repeat(300000))'], options)).rejects.toThrow('limit')
  const abort = new AbortController()
  const pending = actual.captureEnvironment(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { ...options, signal: abort.signal })
  abort.abort(); await expect(pending).rejects.toThrow('cancelled')
})
it.each([['codex', 'conda'], ['claude', 'conda'], ['agy', 'conda'], ['codex', 'docker'], ['claude', 'docker']])('%s report correction retains its %s environment', async (runtime, kind) => {
  const directory = mkdtempSync(join(tmpdir(), 'format-environment-')); directories.push(directory)
  const environment = kind === 'conda' ? { kind, executable: 'fixture-conda', prefix: join(directory, 'environment') }
    : { kind, executable: 'fixture-docker', container_id: 'fixture-container', directory: '/approved' }
  const options = { binary: process.execPath, directory, prefix: [resolve('tests/fixtures/output-format-server.mjs'), runtime, 'repair', join(directory, 'submissions.jsonl')], timeout_ms: 8000 }
  const adapter = runtime === 'codex' ? new CodexReasoner(options) : new NativeCli(runtime === 'agy' ? 'antigravity_cli' : 'claude_cli', options)
  const result = await adapter.run('executor', 'Execute once.', schema, new AbortController().signal, undefined,
    { directory, environment: environment as any, read_only: false, network_access: true, permission_mode: 'ask', event: () => {}, request: async () => ({}) })
  expect(result.output).toMatchObject({ state: 'blocked', summary: '原记录为受阻。' })
  expect(environments.length).toBeGreaterThanOrEqual(2); expect(environments.every(value => value === environment)).toBe(true)
})
it('keeps an AGY container report blocked instead of switching credentials to the host', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'format-container-')); directories.push(directory)
  const environment = { kind: 'docker' as const, executable: 'fixture-docker', container_id: 'fixture-container', directory: '/approved' }
  const adapter = new NativeCli('antigravity_cli', { binary: process.execPath,
    prefix: [resolve('tests/fixtures/output-format-server.mjs'), 'agy', 'repair', join(directory, 'submissions.jsonl')], timeout_ms: 8000 })
  await expect(adapter.run('executor', 'Execute once.', schema, new AbortController().signal, undefined,
    { directory, environment, read_only: false, network_access: true, permission_mode: 'ask', event: () => {}, request: async () => ({}) })).rejects.toThrow('容器内')
  expect(environments).toEqual([environment])
  expect(containerOperations.map(operation => operation.operation)).toEqual(['acquire', 'release', 'collect'])
  expect(containerOperations.every(operation => operation.environment === environment && operation.root === '/tmp/agents-rule-cache-v1')).toBe(true)
})
