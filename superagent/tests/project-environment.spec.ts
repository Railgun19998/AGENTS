/** Project defaults persist independently, while approved execution and process routing remain fixed. */
import { afterEach, expect, it, vi } from 'vitest'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { EventEmitter, once } from 'node:events'
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../src/app/store.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { TaskProjects } from '../src/cluster/projects.ts'
import { readonlyInvestigation } from '../src/cluster/master-readonly.ts'
import { environmentCatalog, verifyEnvironment, ProjectEnvironmentSchema } from '../src/cluster/project-environment.ts'
import { spawnEnvironment, cleanupEnvironmentProcess, condaRuntimeIdentity } from '../src/executor/adapters/environment-process.ts'
import { ResidentCli } from '../src/executor/adapters/resident-cli.ts'
import { HarnessTools } from '../src/executor/adapters/dsh-runtime.ts'
import type { ProjectEnvironment } from '../src/cluster/model.ts'

vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), execFile: vi.fn(), spawn: vi.fn() }))
const clean: (() => void)[] = []
afterEach(() => { for (const release of clean.splice(0).reverse()) release(); vi.unstubAllEnvs(); vi.resetAllMocks() })
const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
const id = 'a'.repeat(64)
const docker = (): Extract<ProjectEnvironment, { kind: 'docker' }> => ({ kind: 'docker', executable: process.execPath, container_id: id, directory: '/workspace' })
function inspection(overrides: object = {}) {
  return { id, platform: 'linux', running: true, paused: false, privileged: false, readonly: false, network: 'none',
    mounts: [{ Type: 'bind', Source: process.cwd(), Destination: '/workspace', RW: true }], ...overrides }
}
function outputs(answer: (args: string[]) => unknown) {
  vi.mocked(execFile).mockImplementation(((...args: any[]) => {
    const value = answer(args[1]); args.at(-1)(null, typeof value === 'string' ? value : JSON.stringify(value), '')
    return new EventEmitter()
  }) as any)
}
it('saves each project environment with owner/version/idempotency checks and survives reopen', async () => {
  const host = clusterHost(); clean.push(host.close)
  const second = new TaskProjects(host.store).create({ name: 'second' }, identity())
  const request = { expected_version: 1, environment: docker() }, key = identity().idempotency_key
  const result = await host.request('PUT', 'projects/fixture-project/environment', request, { 'idempotency-key': key })
  expect(result).toMatchObject({ status: 200, body: { version: 2, environment: docker() } })
  expect(await host.request('PUT', 'projects/fixture-project/environment', request, { 'idempotency-key': key })).toEqual(result)
  expect((await host.request('PUT', 'projects/fixture-project/environment', { ...request, environment: { kind: 'local' } }, { 'idempotency-key': key })).status).toBe(409)
  expect((await host.request('PUT', 'projects/fixture-project/environment', request, { 'idempotency-key': 'stale' })).status).toBe(409)
  expect(host.store.cluster.projects.get(second.id)?.environment).toBeUndefined()
  expect(() => new TaskProjects(host.store).saveEnvironment('fixture-project', { ...request, expected_version: 2 }, { ...identity(), actor: 'other' })).toThrow('无权')
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try { expect(reopened.cluster.projects.get('fixture-project')?.environment).toEqual(docker()) } finally { reopened.close() }
})
it('rejects environment drift before approval and freezes the approved environment against later changes', () => {
  const host = clusterHost(); clean.push(host.close)
  const projects = new TaskProjects(host.store)
  const project = host.store.cluster.projects.get('fixture-project')!
  host.store.cluster.projects.save({ ...project, working_directory: process.cwd() })
  projects.saveEnvironment(project.id, { expected_version: 1, environment: docker() }, identity())
  let detail = host.engine.createTaskGroup({ title: 'environment', goal: 'check', project_id: project.id }, identity())
  detail = host.engine.saveTaskPlan(detail.task.id, { expected_version: detail.task.version, steps: [{ id: 'one', role: 'executor', title: 'run', acceptance: 'check', depends_on: [] }] }, identity())
  detail = host.engine.approveTaskStage(detail.task.id, { expected_version: detail.task.version, stage: 'plan', target_hash: detail.plan!.hash, decision: 'approve' }, identity())
  detail = host.engine.saveTaskEnvelope(detail.task.id, { expected_version: detail.task.version, working_directory: process.cwd(), runtime: 'agent_profiles', tools: ['native'], external_data: 'test only', max_workers: 1 }, identity())
  const envelope = structuredClone(detail.envelope)
  projects.saveEnvironment(project.id, { expected_version: 2, environment: { kind: 'local' } }, identity())
  expect(() => host.engine.approveTaskStage(detail.task.id, { expected_version: detail.task.version, stage: 'execution',
    target_hash: detail.envelope!.hash, decision: 'approve' }, identity())).toThrow('环境')
  expect(host.engine.taskGroup(detail.task.id, 'local-owner').grant).toBeUndefined()
  projects.saveEnvironment(project.id, { expected_version: 3, environment: docker() }, identity())
  detail = host.engine.approveTaskStage(detail.task.id, { expected_version: detail.task.version, stage: 'execution', target_hash: detail.envelope!.hash, decision: 'approve' }, identity())
  projects.saveEnvironment(project.id, { expected_version: 4, environment: { kind: 'local' } }, identity())
  detail = host.engine.taskGroup(detail.task.id, 'local-owner')
  expect(detail.envelope).toEqual(envelope); expect(detail.grant?.scope.environment).toEqual(docker())
  expect(host.store.cluster.projects.get(project.id)?.environment).toEqual({ kind: 'local' })
})
it('rejects missing mounts, stopped/replaced containers, extra host mounts, network and read-only mismatches', async () => {
  for (const overrides of [{ mounts: [] }, { platform: 'windows' }, { running: false }, { paused: true }, { id: 'b'.repeat(64) }, { privileged: true }, { network: 'bridge' },
    { mounts: [...inspection().mounts, { Type: 'bind', Source: 'C:\\Users', Destination: '/outside', RW: true }] }]) {
    outputs(() => inspection(overrides))
    await expect(verifyEnvironment(docker(), process.cwd(), false, false)).rejects.toThrow()
  }
  outputs(() => inspection())
  await expect(verifyEnvironment(docker(), process.cwd(), true, false)).rejects.toThrow('只读')
  await expect(verifyEnvironment(docker(), process.cwd(), false, false)).resolves.toBeUndefined()
})
it('checks the actual read-only Docker grant and network before opening a meeting scope', async () => {
  const host = clusterHost(); clean.push(host.close)
  const group = { project_id: 'fixture-project', owner: 'local-owner' }
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get(group.project_id)!, working_directory: process.cwd(), environment: docker() })
  const snapshot = host.orchestrator.meetings.preview(group.project_id, group.owner)
  expect(snapshot.project_probe.available).toBe(true)
  expect(snapshot.meeting_test.available).toBe(false)
  const open = (network_access: boolean) => readonlyInvestigation(host.store, group, new AbortController().signal, () => {}, () => {}, { network_access })
  const mounts = [{ Type: 'bind', Source: process.cwd(), Destination: '/workspace', RW: false }]
  outputs(() => inspection({ readonly: true, mounts }))
  await expect(open(false)).resolves.toMatchObject({ read_only: true, network_access: false })
  outputs(() => inspection({ readonly: true, mounts, network: 'bridge' }))
  await expect(open(false)).rejects.toThrow('network=none')
  await expect(open(true)).resolves.toMatchObject({ read_only: true, network_access: true })
  outputs(() => inspection())
  await expect(open(true)).rejects.toThrow('只读')
})
it('rejects command-like container identifiers, relative paths and unrecognized environment fields', () => {
  for (const value of [{ ...docker(), container_id: '--privileged' }, { ...docker(), directory: '/workspace/../outside' },
    { ...docker(), directory: '/workspace\nother' }, { kind: 'conda', executable: 'conda', prefix: 'relative' }, { kind: 'local', command: 'anything' }])
    expect(ProjectEnvironmentSchema.safeParse(value).success).toBe(false)
})
it('discovers existing Conda prefixes and only containers that bind this project', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'environment-catalog-')); clean.push(() => rmSync(directory, { recursive: true, force: true })); mkdirSync(join(directory, 'conda-meta'))
  vi.stubEnv('CONDA_EXE', process.execPath); vi.stubEnv('DOCKER_EXE', process.execPath)
  outputs(args => args[0] === 'env' ? { envs: [directory, join(directory, 'missing')] } : args[0] === 'ps' ? JSON.stringify({ ID: id, Names: 'project-box', Image: 'python' }) : inspection())
  const catalog = await environmentCatalog(process.cwd())
  expect(catalog.conda.environments).toHaveLength(1); expect(catalog.docker.containers[0]?.value).toMatchObject({ container_id: id, directory: '/workspace' })
  outputs(args => args[0] === 'env' ? { envs: [] } : args[0] === 'ps' ? JSON.stringify({ ID: id }) : inspection({ mounts: [] }))
  expect((await environmentCatalog(process.cwd())).docker.containers).toEqual([])
})
it.runIf(process.platform === 'win32')('round-trips empty, quoted, Unicode and long arguments through the Conda-owned Node launcher', async () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
  vi.mocked(spawn).mockReturnValue(child as any)
  const values = ['', '中文身份说明', '{"schema":"quoted value"}', 'a&b|c>d', 'x'.repeat(12000)]
  const launched = spawnEnvironment(process.execPath, ['-e', 'console.log(JSON.stringify({args:process.argv.slice(1),prefix:process.env.CONDA_PREFIX}))', '--', ...values],
    { cwd: process.cwd() }, { kind: 'conda', executable: process.execPath, prefix: resolve('space prefix') })
  try {
    const args = vi.mocked(spawn).mock.calls[0]![1]!
    const output = execFileSync(process.execPath, args.slice(5), { encoding: 'utf8', windowsHide: true, env: { ...process.env, CONDA_PREFIX: 'selected-environment' } })
    expect(JSON.parse(output)).toEqual({ args: values, prefix: 'selected-environment' })
    expect(condaRuntimeIdentity(launched)).toBeUndefined()
    expect(existsSync(join(dirname(args[5]!), 'runtime.json'))).toBe(false)
  } finally { await cleanupEnvironmentProcess(launched) }
})
it.runIf(process.platform === 'win32')('binds ACP diagnostics to the inner Windows Conda PID only for this launch', async () => {
  vi.mocked(spawn).mockReturnValue(Object.assign(new EventEmitter(), { pid: 42 }) as any)
  const before = Date.now()
  const launched = spawnEnvironment(process.execPath, ['-e', 'console.log(JSON.stringify({pid:process.pid,at:Date.now()}))', '--', 'acp'],
    { cwd: process.cwd() }, { kind: 'conda', executable: process.execPath, prefix: resolve('space prefix') })
  const args = vi.mocked(spawn).mock.calls[0]![1]!
  const path = join(dirname(args[5]!), 'runtime.json')
  try {
    expect(condaRuntimeIdentity(launched)).toBeUndefined()
    const actual = JSON.parse(execFileSync(process.execPath, args.slice(5), { encoding: 'utf8', windowsHide: true }))
    const identity = condaRuntimeIdentity(launched)
    expect(identity).toEqual({ pid: actual.pid, startedAt: expect.any(Number) })
    expect(identity!.startedAt).toBeGreaterThanOrEqual(before)
    expect(identity!.startedAt).toBeLessThanOrEqual(actual.at)
    const raw = readFileSync(path, 'utf8'), valid = JSON.parse(raw)
    for (const changes of [{ token: 'wrong-launch' }, { pid: 42 }, { pid: -1 }, { pid: '123' },
      { startedAt: before - 1 }, { startedAt: actual.at + 60_000 }]) {
      writeFileSync(path, JSON.stringify({ ...valid, ...changes }))
      expect(condaRuntimeIdentity(launched)).toBeUndefined()
    }
    for (const invalid of ['{', raw.padEnd(161)]) {
      writeFileSync(path, invalid)
      expect(condaRuntimeIdentity(launched)).toBeUndefined()
    }
    writeFileSync(path, raw)
    linkSync(path, join(dirname(path), 'alias.json'))
    expect(condaRuntimeIdentity(launched)).toBeUndefined()
  } finally { await cleanupEnvironmentProcess(launched) }
  expect(condaRuntimeIdentity(launched)).toBeUndefined()
  expect(existsSync(path)).toBe(false)
})
for (const [image, script, argument] of [['codex.exe', 'app-server', '--stdio'], ['agy.exe', 'acp', '--sandbox'],
  ['claude.exe', 'agent', '--print']] as const)
it.runIf(process.platform === 'win32')('checks the Windows Conda ' + image + ' image and keeps the outer launcher out of recovery', async ({ onTestFinished }) => {
  const directory = mkdtempSync(join(tmpdir(), 'conda-codex-'))
  // Windows can retain a short-lived image mapping after the wrapper reports close.
  onTestFinished(() => rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }))
  // Synthetic stdio peer, no CLI account. Only the outer Conda invocation is replaced.
  const binary = join(directory, image)
  copyFileSync(process.execPath, binary)
  writeFileSync(join(directory, script), 'console.log(process.pid); process.stdin.resume(); setTimeout(() => process.exit(), 10000).unref()')
  const real = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  vi.mocked(spawn).mockImplementationOnce(((_exe: string, args: string[]) =>
    real.spawn(process.execPath, args.slice(5), { cwd: directory, windowsHide: true })) as typeof spawn)
  const launched = spawnEnvironment(binary, [script, argument], { cwd: directory },
    { kind: 'conda', executable: process.execPath, prefix: directory })
  const closed = once(launched, 'close')
  try {
    const cli = new ResidentCli(launched, undefined, false)
    const [line] = await once(cli.lines, 'line')
    expect(cli.recoveryPid).toBeUndefined()
    expect(cli.wrappedRecoveryPid()).toBe(Number(line))
    expect(Number(line)).not.toBe(launched.pid)
    const args = vi.mocked(spawn).mock.calls[0]![1]!
    const path = join(dirname(args[5]!), 'runtime.json')
    const identity = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...identity, pid: process.pid }))
    expect(cli.wrappedRecoveryPid()).toBeUndefined()
  } finally {
    launched.stdin.end()
    await closed
    await cleanupEnvironmentProcess(launched)
  }
})
it('launches native processes through Conda or Docker with argument boundaries and owns Docker cleanup', async () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
  vi.mocked(spawn).mockReturnValue(child as any)
  const environment = { kind: 'conda' as const, executable: process.execPath, prefix: resolve('space prefix') }
  const condaChild = spawnEnvironment('codex', ['app-server', '--stdio'], { cwd: process.cwd() }, environment)
  const condaArgs = vi.mocked(spawn).mock.calls[0]![1]!
  if (process.platform === 'win32') {
    expect(condaArgs.slice(0, 5)).toEqual(['run', '--prefix', environment.prefix, '--no-capture-output', process.execPath])
    expect(JSON.parse(readFileSync(condaArgs[6]!, 'utf8'))).toEqual({ binary: 'codex', args: ['app-server', '--stdio'] })
  } else expect(condaArgs).toEqual(['run', '--prefix', environment.prefix, '--no-capture-output', 'codex', 'app-server', '--stdio'])
  await cleanupEnvironmentProcess(condaChild)
  const launched = spawnEnvironment('codex', ['app-server', '--stdio'], { cwd: process.cwd() }, docker())
  const args = vi.mocked(spawn).mock.calls[1]![1]!
  expect(args.slice(0, 8)).toEqual(['exec', '-i', '--workdir', '/workspace', id, 'setsid', 'sh', '-c'])
  expect(args.slice(-3)).toEqual(['codex', 'app-server', '--stdio'])
  outputs(() => '')
  await cleanupEnvironmentProcess(launched); await cleanupEnvironmentProcess(launched)
  expect(execFile).toHaveBeenCalledTimes(1)
  expect(vi.mocked(execFile).mock.calls[0]![1]).toContain(args[10])
})
it('never exposes an unscoped host shell as an executable alternative for container work', async () => {
  const tools = await HarnessTools.create({ directory: process.cwd(), read_only: false, network_access: true, environment: docker(), event: () => {}, request: async () => undefined }, new AbortController().signal)
  try {
    expect(tools.schemas().map(tool => tool.name)).toContain('run_command')
    expect(tools.schemas().map(tool => tool.name)).not.toContain('pwsh')
    expect((await tools.execute('forged-host-command', 'pwsh', { description: 'bypass', command: 'echo bypass' })).isError).toBe(true)
    expect(spawn).not.toHaveBeenCalled()
  } finally { await tools.close() }
})
