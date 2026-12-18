import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { agyHooksCacheKey, invalidateAgyHooksCache, verifyAgyHooks } from '../src/executor/adapters/agy-preflight.ts'
import { cleanupEnvironmentProcess, spawnEnvironment } from '../src/executor/adapters/environment-process.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'

vi.mock('../src/executor/adapters/environment-process.ts', () => ({
  spawnEnvironment: vi.fn(),
  cleanupEnvironmentProcess: vi.fn(async () => {}),
}))

const directories: string[] = []
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'agy-preflight-'))
  directories.push(dir)
  return dir
}

function mockSpawn(handler: (args: string[], attempt: number) => { code: number; stdout?: string; stderr?: string }) {
  let count = 0
  vi.mocked(spawnEnvironment).mockImplementation((_binary, args) => {
    const stdout = new PassThrough(), stderr = new PassThrough(), stdin = new PassThrough()
    // A test double must never send a real OS process ID to stopOwnedProcess.
    const child = Object.assign(new EventEmitter(), { stdout, stderr, stdin, exitCode: null as number | null })
    const result = handler(args, ++count)
    queueMicrotask(() => {
      if (result.stdout) stdout.write(result.stdout)
      if (result.stderr) stderr.write(result.stderr)
      stdout.end(); stderr.end()
      child.exitCode = result.code
      child.emit('close', result.code)
    })
    return child as unknown as ReturnType<typeof spawnEnvironment>
  })
}

beforeEach(() => {
  invalidateAgyHooksCache()
  vi.clearAllMocks()
  vi.mocked(cleanupEnvironmentProcess).mockResolvedValue(undefined)
})
afterEach(() => {
  invalidateAgyHooksCache()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('caches /hooks verification for local absolute CLI paths and invalidates on binary, rules, proxy or manual eviction', async () => {
  const dir = tempDir(), cli = join(dir, 'agy.exe'), rules = join(dir, 'rules')
  mkdirSync(join(rules, '.agents'), { recursive: true })
  writeFileSync(cli, 'v1-binary')
  writeFileSync(join(rules, '.agents', 'hooks.json'), '{"agents-single-chat":true}')
  const command = 'node -e "guard"'
  mockSpawn(() => ({ code: 0, stdout: `agents-single-chat\tenabled\tPreToolUse\t*\tcommand\t${command}\n` }))

  const base = (proxyUrl = 'http://127.0.0.1:7890') => ({
    binary: cli,
    prefix: [] as string[],
    cwd: dir,
    signal: new AbortController().signal,
    guard: 'agents-single-chat' as const,
    command,
    args: ['--add-dir', rules],
    configuration: { proxy: { mode: 'manual' as const, url: proxyUrl, no_proxy: 'localhost' } } as ReasoningConfiguration,
  })

  await verifyAgyHooks(base())
  await verifyAgyHooks(base())
  expect(spawnEnvironment).toHaveBeenCalledTimes(1)

  // Manual single-entry invalidation forces re-check.
  invalidateAgyHooksCache(base())
  await verifyAgyHooks(base())
  expect(spawnEnvironment).toHaveBeenCalledTimes(2)

  // Changing rule directory content invalidates automatically.
  writeFileSync(join(rules, '.agents', 'hooks.json'), '{"agents-single-chat":"updated"}')
  await verifyAgyHooks(base())
  expect(spawnEnvironment).toHaveBeenCalledTimes(3)

  // Changing proxy config invalidates automatically.
  await verifyAgyHooks(base('http://127.0.0.1:8888'))
  expect(spawnEnvironment).toHaveBeenCalledTimes(4)

  // Changing CLI binary file invalidates automatically.
  writeFileSync(cli, 'v2-binary-longer')
  await verifyAgyHooks(base('http://127.0.0.1:8888'))
  expect(spawnEnvironment).toHaveBeenCalledTimes(5)

  // Changing workspace cwd or workspace .agents/hooks.json invalidates automatically.
  const otherCwd = tempDir()
  await verifyAgyHooks({ ...base('http://127.0.0.1:8888'), cwd: otherCwd })
  expect(spawnEnvironment).toHaveBeenCalledTimes(6)
  mkdirSync(join(otherCwd, '.agents'), { recursive: true })
  writeFileSync(join(otherCwd, '.agents', 'hooks.json'), '{"other-hook":true}')
  await verifyAgyHooks({ ...base('http://127.0.0.1:8888'), cwd: otherCwd })
  expect(spawnEnvironment).toHaveBeenCalledTimes(7)

  // Changing non---add-dir args (such as --settings) invalidates automatically.
  await verifyAgyHooks({ ...base('http://127.0.0.1:8888'), cwd: otherCwd, args: ['--add-dir', rules, '--settings', '{"toolPermission":"strict"}'] })
  expect(spawnEnvironment).toHaveBeenCalledTimes(8)
})

it('never caches non-absolute binaries or Docker environments and enforces the 64-entry bound', async () => {
  const dir = tempDir(), cli = join(dir, 'agy.exe'), rules = join(dir, 'rules')
  mkdirSync(rules, { recursive: true })
  writeFileSync(cli, 'bin')
  writeFileSync(join(rules, 'rule.txt'), 'a')
  const command = 'node -e "guard"'
  mockSpawn(() => ({ code: 0, stdout: `agents-single-chat\tenabled\tPreToolUse\t*\tcommand\t${command}\n` }))

  const relativeCheck = {
    binary: 'agy', prefix: [] as string[], cwd: dir, signal: new AbortController().signal,
    guard: 'agents-single-chat' as const, command, args: ['--add-dir', rules],
  }
  expect(agyHooksCacheKey(relativeCheck)).toBeUndefined()
  await verifyAgyHooks(relativeCheck)
  await verifyAgyHooks(relativeCheck)
  expect(spawnEnvironment).toHaveBeenCalledTimes(2)

  const dockerCheck = {
    binary: cli, prefix: [] as string[], cwd: dir, signal: new AbortController().signal,
    environment: { kind: 'docker' as const, executable: 'docker', container_id: 'c1', directory: '/work' },
    guard: 'agents-single-chat' as const, command, args: ['--add-dir', rules],
  }
  expect(agyHooksCacheKey(dockerCheck)).toBeUndefined()
  await verifyAgyHooks(dockerCheck)
  await verifyAgyHooks(dockerCheck)
  expect(spawnEnvironment).toHaveBeenCalledTimes(4)

  // Bound check: 65 distinct entries evict the 1st entry.
  vi.mocked(spawnEnvironment).mockClear()
  const makeCheck = (i: number) => ({
    binary: cli, prefix: [] as string[], cwd: dir, signal: new AbortController().signal,
    guard: 'agents-single-chat' as const, command: `cmd-${i}`, args: ['--add-dir', rules],
  })
  // Use dynamic stdout matching current command.
  let currentCmd = ''
  mockSpawn(() => ({ code: 0, stdout: `agents-single-chat\tenabled\tPreToolUse\t*\tcommand\t${currentCmd}\n` }))
  for (let i = 0; i < 65; i++) {
    const check = makeCheck(i)
    currentCmd = check.command
    await verifyAgyHooks(check)
  }
  expect(spawnEnvironment).toHaveBeenCalledTimes(65)
  // Entry 0 was evicted -> re-runs; entry 64 is still cached -> no spawn.
  currentCmd = makeCheck(64).command
  await verifyAgyHooks(makeCheck(64))
  expect(spawnEnvironment).toHaveBeenCalledTimes(65)
  currentCmd = makeCheck(0).command
  await verifyAgyHooks(makeCheck(0))
  expect(spawnEnvironment).toHaveBeenCalledTimes(66)
})

it('retries /hooks once on bad record mac TLS errors', async () => {
  const dir = tempDir(), cli = join(dir, 'agy.exe'), rules = join(dir, 'rules')
  mkdirSync(rules, { recursive: true })
  writeFileSync(cli, 'bin')
  const command = 'node -e "guard"'
  mockSpawn((_args, attempt) => attempt === 1
    ? { code: 1, stderr: 'Post "https://example.invalid": remote error: tls: bad record mac' }
    : { code: 0, stdout: `agents-single-chat\tenabled\tPreToolUse\t*\tcommand\t${command}\n` })

  await verifyAgyHooks({
    binary: cli, prefix: [] as string[], cwd: dir, signal: new AbortController().signal,
    guard: 'agents-single-chat', command, args: ['--add-dir', rules],
  })
  expect(spawnEnvironment).toHaveBeenCalledTimes(2)
})
