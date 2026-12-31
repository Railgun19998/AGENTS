import { initializeFixtureGit } from './fixtures/workspace-git.ts'
/** Exercise real registries, permission re-entry and the forked DSH process.
 * Only the model replies and host synchronisation points are scripted. */
import { afterEach, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readVerifiedBuild } from '../scripts/build-manifest.ts'
import { Store } from '../src/app/store.ts'
import { projectFileScope } from '../src/cluster/file-handoff.ts'
import { resourcesFor, resourceClaims, type ResourceRequest } from '../src/cluster/resource-coordinator.ts'
import { ResourceChannel, toolWorkspace } from '../src/cluster/resource-session.ts'
import { bindProjectCompatibility } from '../src/cluster/investigation-routing.ts'
import { prepareWorkspace, referenceWorkspace, transitionWorkspace } from '../src/cluster/workspace-store.ts'
import { bindRuntime } from '../src/cluster/runtime-pool.ts'
import type { Actors } from '../src/executor/resource-actors.ts'
import { scratchArea } from '../src/executor/verify-scratch.ts'
import { AgentsTools, HarnessTools } from '../src/executor/adapters/dsh-runtime.ts'
import { DshReasoner } from '../src/executor/adapters/dsh-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { claudeOfflinePolicy } from '../src/executor/adapters/claude-offline.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { dshResourceBridge, dshWorkerResource, managedSpawn, requireCommandContainment, ToolResources, type ResourceToolEvent } from '../src/executor/adapters/resource-tools.ts'
import { BatchMutationError, captureMutationBatch, type MutationIntent } from '../src/executor/adapters/resource-batch.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const ipc = vi.hoisted(() => ({ child: undefined as import('node:child_process').ChildProcess | undefined, shell: false }))
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>()
  return { ...actual, fork(modulePath: string, _args: string[], options: any) {
    if (!/dsh-worker\.[jt]s$/.test(modulePath)) return actual.fork(modulePath, _args, options)
    const build = process.env.AGENTS_DSH_TEST_BUILD
    if (build) {
      const candidate = resolve(build)
      readVerifiedBuild(process.cwd(), candidate, JSON.parse(readFileSync('package.json', 'utf8')).version)
      modulePath = join(candidate, 'dsh-worker.js')
    }
    const model = [
      "import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'",
      "export const name = 'write-fixture', inject = ['llm']",
      'class Fixture extends LlmAdapter {',
      '  step = 0',
      "  providerInfo(id) { return { id, name: 'Offline fixture' } }",
      '  async *stream() {',
      "    const file_path = 'owned/output.txt'",
      ipc.shell ? "    const call = [process.platform === 'win32' ? ['pwsh', {description:'verify',command:'Set-Content -LiteralPath marker -Value checked'}] : ['bash',{description:'verify',command:'echo checked > marker'}]][this.step++]"
        : "    const call = [['write', {file_path,content:'before'}],['edit', {file_path,old_string:'before',new_string:'after'}]][this.step++]",
      '    if (call) {',
      "      const [name,args] = call, id = ToolCallId('step-' + this.step)",
      "      yield { type: 'block-start', index: 0, blockType: 'tool-call' }",
      "      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) }",
      "      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } }",
      "      yield { type: 'finish', reason: { kind: 'tool-calls' } }",
      '    } else {',
      "      const text = JSON.stringify({finished:true})",
      "      yield { type: 'block-start', index: 0, blockType: 'text' }",
      "      yield { type: 'text-delta', index: 0, text }",
      "      yield { type: 'block-end', index: 0, block: { type: 'text', text } }",
      "      yield { type: 'finish', reason: { kind: 'stop' } }",
      '    }',
      '  }',
      '}',
      "export function apply(ctx) { ctx.llm.registerAdapter(['deepseek-official'], new Fixture()) }",
    ].join('\n')
    const code = [
      "import { registerHooks } from 'node:module'; import { pathToFileURL } from 'node:url'",
      "globalThis.fetch = async () => { throw Error('offline fixture') }",
      "registerHooks({ load(url, context, next) { if (url.includes('/dsh-llm-deepseek-api-key/lib/')) return { format: 'module', shortCircuit: true, source: " + JSON.stringify(model) + ' }; return next(url, context) } })',
      'await import(pathToFileURL(' + JSON.stringify(modulePath) + ').href)',
    ].join('\n')
    ipc.child = actual.spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '--eval', code], options)
    return ipc.child
  } }
})

const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  ipc.child = undefined
  ipc.shell = false
})
function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'resource-tools-')), directory = join(root, 'project')
  mkdirSync(directory)
  cleanup.push(() => rmSync(root, { recursive: true, force: true }))
  const calls: ResourceToolEvent[] = [], abort = new AbortController()
  // Exercise the resource gate after the owner accepts a normal operation.
  // Escalations, changed roots and any other methods still have no approval.
  const request = vi.fn<NativeSession['request']>(async (method, params) => {
    const expected = params.tool === 'write' || params.tool === 'edit' ? 'item/fileChange/requestApproval'
      : params.tool === 'pwsh' || params.tool === 'bash' ? 'item/commandExecution/requestApproval' : undefined
    return { decision: expected === method && params.cwd === directory && params.harnessTool === true &&
      params.escalation === false && !params.additionalPermissions ? 'accept' : 'decline' }
  })
  const session: NativeSession = { directory, read_only: false, network_access: true, permission_mode: 'ask',
    resource: async event => { calls.push(event) }, event: vi.fn(), request }
  const create = async (surface: 'API' | 'DSH', patch?: Partial<NativeSession>) => {
    const tools = await (surface === 'API' ? AgentsTools : HarnessTools).create({ ...session, ...patch }, abort.signal)
    cleanup.push(() => tools.close())
    return tools
  }
  const path = (name: string) => join(directory, name)
  return { root, directory, calls, abort, create, session, path }
}

for (const surface of ['API', 'DSH'] as const) {
  it('04 ' + surface + ' fails closed on a missing or replaced host channel and closes the original grant', async () => {
    const h = workspace()
    await expect(h.create(surface, { resourceBoundary: 'workspace', resource: undefined })).rejects.toThrow(/宿主资源授权通道/)
    const replacement = vi.fn(async () => {})
    const tools = await h.create(surface, { resourceBoundary: 'workspace', resource: async event => {
      h.calls.push(event)
      if (event.phase === 'acquire') tools.session.resource = replacement
    } })
    expect((await tools.execute('id', 'write', { file_path: 'new/file', content: 'no' })).isError).toBe(true)
    expect(replacement).not.toHaveBeenCalled()
    expect(h.calls.map(e => e.phase)).toEqual(['acquire', 'release'])
    expect(existsSync(h.path('new'))).toBe(false)
  })
  it.each(['bytes', 'same-content', 'delete', 'recreate', 'absent'] as const)('02 ' + surface + ' checks the pre-queue baseline after waiting (%s)', async mode => {
    const h = workspace(), file_path = 'target.txt', target = h.path(file_path)
    if (mode !== 'absent') writeFileSync(target, 'original')
    const waiting = Promise.withResolvers<void>(), grant = Promise.withResolvers<void>()
    const reader = await h.create(surface, { resource: async event => {
      h.calls.push(event)
      if (event.phase === 'acquire') { waiting.resolve(); await grant.promise }
    } })
    if (mode !== 'absent') expect((await reader.execute('view', 'read', { file_path })).isError).toBe(false)
    const write = reader.execute('waiting', 'write', { file_path, content: 'obsolete' })
    await waiting.promise
    if (mode === 'same-content') { renameSync(target, h.path('saved.txt')); writeFileSync(target, 'original') }
    if (mode === 'recreate' || mode === 'delete') unlinkSync(target)
    if (mode === 'recreate') writeFileSync(target, 'original')
    if (mode === 'bytes' || mode === 'absent') writeFileSync(target, 'current')
    grant.resolve()
    expect(await write).toMatchObject({ isError: true, error: { message: expect.stringContaining('project_version_changed') } })
    expect(h.calls.map(e => e.phase)).toEqual(['acquire', 'check', 'release'])
    if (mode === 'delete') expect(existsSync(target)).toBe(false)
    else {
      expect(readFileSync(target, 'utf8')).toBe(['recreate', 'same-content'].includes(mode) ? 'original' : 'current')
      expect((await reader.execute('reread', 'read', { file_path })).isError).toBe(false)
      const fresh = await reader.execute('fresh', 'write', { file_path, content: 'recomputed' })
      expect(fresh.isError, JSON.stringify(fresh)).toBe(false)
      expect(readFileSync(target, 'utf8')).toBe('recomputed')
    }
  })
  it('02 ' + surface + ' rechecks just before committing and leaves no partial replacement', async () => {
    const h = workspace(), file_path = 'target.txt', target = h.path(file_path)
    writeFileSync(target, 'old')
    let checks = 0
    const tools = await h.create(surface, { resource: async e => {
      if (e.phase === 'check' && ++checks === 2) writeFileSync(target, 'outside')
    } })
    expect((await tools.execute('blind', 'write', { file_path, content: 'blind' })).isError).toBe(true)
    expect((await tools.execute('read', 'read', { file_path })).isError).toBe(false)
    const result = await tools.execute('edit', 'edit', { file_path, old_string: 'old', new_string: 'stale' })
    expect(result.isError).toBe(true)
    expect(readFileSync(target, 'utf8')).toBe('outside')
    expect(readdirSync(h.directory)).toEqual([file_path])
    expect(checks).toBe(2)
  })
  it('03 ' + surface + ' denies hard links and junction ancestors even in full mode', async () => {
    const h = workspace(), tools = await h.create(surface, { permission_mode: 'full' })
    mkdirSync(join(h.root, 'outside'))
    symlinkSync(join(h.root, 'outside'), h.path('alias'), process.platform === 'win32' ? 'junction' : 'dir')
    writeFileSync(h.path('source'), 'safe')
    linkSync(h.path('source'), h.path('linked'))
    for (const file_path of ['linked', 'alias/escaped', '../outside/full', 'a/../outside']) {
      expect((await tools.execute(file_path, 'write', { file_path, content: 'rejected' })).isError).toBe(true)
    }
    expect(h.calls).toEqual([])
    expect(readFileSync(h.path('source'), 'utf8')).toBe('safe')
    expect(readdirSync(join(h.root, 'outside'))).toEqual([])
  })
  it.each(['normal', 'full', 'one-shot'] as const)('04 ' + surface + ' %s obtains one lease before creating parents and checks the grant again on commit', async mode => {
    const h = workspace(), file_path = 'missing/child.txt'
    const request = vi.fn().mockResolvedValueOnce({ decision: 'accept' }).mockResolvedValue({ decision: 'decline' })
    const before: boolean[] = []
    const tools = await h.create(surface, { permission_mode: mode === 'full' ? 'full' : 'ask', read_only: mode === 'one-shot',
      request, resource: async e => {
        h.calls.push(e)
        before.push(existsSync(h.path('missing')))
      } })
    expect((await tools.execute('id', 'write', { file_path, content: 'published' })).isError).toBe(false)
    expect(before).toEqual([false, false, true, true])
    expect(h.calls.map(e => e.phase)).toEqual(['acquire', 'check', 'check', 'release'])
    for (const event of h.calls) expect(event).toMatchObject({ callId: 'id', paths: [file_path], kind: 'write', full: mode !== 'normal' })
    if (mode === 'one-shot') {
      expect((await tools.execute('next', 'write', { file_path: 'next', content: 'no' })).isError).toBe(true)
      expect(request).toHaveBeenCalledTimes(2)
      expect(existsSync(h.path('next'))).toBe(false)
    } else if (mode === 'normal') {
      expect(request).toHaveBeenCalledExactlyOnceWith('item/fileChange/requestApproval', {
        tool: 'write', kind: 'edit', arguments: { file_path, content: 'published' },
        cwd: h.directory, harnessTool: true, escalation: false,
      })
    } else expect(request).not.toHaveBeenCalled()
    expect((await tools.execute('id', 'write', { file_path, content: 'replay' })).isError).toBe(true)
    expect(h.calls).toHaveLength(4)
    expect(readFileSync(h.path(file_path), 'utf8')).toBe('published')
  })
  it.each(['deny', 'cancel', 'revoke'] as const)('04 ' + surface + ' performs no side effects on %s', async mode => {
    const h = workspace()
    const tools = await h.create(surface, { resource: async e => {
      h.calls.push(e)
      if (e.phase === 'acquire' && mode === 'cancel') h.abort.abort()
      if (e.phase === 'acquire' && mode === 'deny' || e.phase === 'check' && mode === 'revoke') throw Error('not authorized')
    } })
    expect((await tools.execute('wait', 'write', { file_path: 'new/result', content: 'no' })).isError).toBe(true)
    expect(existsSync(h.path('new'))).toBe(false)
    expect(h.calls.filter(e => e.phase === 'release')).toHaveLength(mode === 'deny' ? 0 : 1)
  })
  it('04 ' + surface + ' owns the project while the real sandbox writes and blocks unrestricted shell execution', async () => {
    const h = workspace(), file = h.path('done.txt'), before: boolean[] = []
    const tools = await h.create(surface, { resource: async e => { h.calls.push(e); before.push(existsSync(file)) } })
    const command = process.platform === 'win32' ? 'Set-Content -LiteralPath done.txt -Value verified' : 'echo verified > done.txt'
    const name = process.platform === 'win32' ? 'pwsh' : 'bash'
    const done = await tools.execute('cmd', name, { command, description: 'Test isolated command' })
    expect(done.isError, JSON.stringify(done)).toBe(false)
    expect(readFileSync(file, 'utf8').trim()).toBe('verified')
    expect(h.calls.map(e => e.phase)).toEqual(['acquire', 'check', 'release'])
    for (const event of h.calls) expect(event).toMatchObject({ callId: 'cmd', kind: 'command', paths: ['.'] })
    expect(before).toEqual([false, false, true])
    const unrestricted = await h.create(surface, { permission_mode: 'full' })
    expect((await unrestricted.execute('full', name, { command: command.replace('done.txt', 'full.txt'), description: 'No full command' })).isError).toBe(true)
    expect(existsSync(h.path('full.txt'))).toBe(false)
  }, 30000)
  it('04 ' + surface + ' confines the real shell to the one granted verifier directory even for absolute write attempts', async () => {
    const h = workspace(), store = new Store(':memory:'), coordinator = resourcesFor(store)
    cleanup.push(() => store.close())
    const path = '.agents-verify/task', folder = h.path(path)
    mkdirSync(folder, { recursive: true })
    const outside = h.path('sibling.txt')
    writeFileSync(outside, 'unchanged')
    const root = projectFileScope(h.directory, '.'), allowed = [path]
    const base: ResourceRequest = { key: 'verify', root, mode: 'host', owner: 'owner', taskId: 'task',
      claims: resourceClaims(root, allowed), resources: [], authorization: 'scope', reason: 'verification' }
    const reservation = coordinator.acquire(base)
    const channel = new ResourceChannel(store, base, h.abort.signal, () => {}, reservation, () => allowed)
    cleanup.push(() => { channel.close() })
    const tools = await h.create(surface, { resourceBoundary: 'workspace', resourcePaths: allowed, resource: async e => {
      h.calls.push(e)
      await channel.handle(e)
    } })
    const shell = process.platform === 'win32' ? 'pwsh' : 'bash'
    const command = process.platform === 'win32'
      ? "Set-Content -LiteralPath verified.txt -Value verified; Set-Content -LiteralPath '" + outside.replaceAll("'", "''") + "' -Value unsafe"
      : "echo verified > verified.txt; echo unsafe > '" + outside.replaceAll("'", "'\\''") + "'"
    const result = await tools.execute('verify', shell, { command, description: 'Confined verifier' })
    expect(existsSync(join(folder, 'verified.txt')), JSON.stringify(result)).toBe(true)
    expect(readFileSync(join(folder, 'verified.txt'), 'utf8').trim()).toBe('verified')
    expect(existsSync(h.path('verified.txt'))).toBe(false)
    expect(readFileSync(outside, 'utf8')).toBe('unchanged')
    expect(h.calls.map(e => e.phase)).toEqual(['acquire', 'check', 'release'])
    for (const event of h.calls) expect(event).toMatchObject({ callId: 'verify', kind: 'command', paths: allowed })
    await expect(channel.handle({ phase: 'acquire', kind: 'command', full: false, paths: ['.'], callId: 'expand' })).rejects.toThrow()
    expect(coordinator.finish(reservation)).toBe(true)
  }, 30000)
}

function isolatedTools(surface: 'API' | 'DSH', verifier = false) {
  const h = workspace(), store = new Store(':memory:'), coordinator = resourcesFor(store)
  cleanup.push(() => store.close())
  const key = 'test-chat', owner = 'owner', projectId = 'project', authorization = 'test-scope'
  writeFileSync(h.path('original.txt'), 'unchanged')
  store.cluster.projects.add({ id: projectId, owner, name: 'test', created_at: new Date().toISOString(), working_directory: h.directory })
  const assignment = verifier ? { taskId: 'task', ticketId: 'ticket', assignmentId: key } : undefined
  const writes = verifier ? ['report.md'] : ['.']
  const work = prepareWorkspace(store, { root: h.directory, nativeGit: true,
    worktreeGrant: initializeFixtureGit(store, h.directory, projectId, owner, ['original.txt']), projectId, owner, key, authorization, writes, taskId: assignment?.taskId,
    baseDir: join(h.root, 'copies'), valid: () => true })
  transitionWorkspace(store, work.id, 'running')
  const root = projectFileScope(work.directory, '.')
  const scratch = verifier ? scratchArea(work.directory, key, new Map()) : undefined
  if (scratch) store.set('verify-scratch:' + key, { ...assignment, path: scratch.relative, createdParent: scratch.createdParent })
  const paths = scratch ? [...writes, scratch.relative] : writes
  const lease = coordinator.acquire({ key, root, owner, projectId, authorization, ...assignment, claims: resourceClaims(root, paths),
    mode: 'native', resources: [], reason: 'development in a private copy' })
  const channel = new ResourceChannel(store, lease, h.abort.signal, () => {}, lease, () => paths)
  cleanup.push(() => { channel.close(); coordinator.finish(lease) })
  const config: NonNullable<Parameters<DshReasoner['run']>[4]> = {
    agent: { id: 'executor', name: 'executor', runtime: surface === 'DSH' ? 'dsh' : 'provider_api', model: 'test-model',
      role: 'executor', version: 1, description: '', enabled: true, agent_md: '', prompts: [], skills: [] },
    runtime: { path: '', model: 'test-model', api_key_env: '', version: 1 },
  }
  const session: NativeSession = { ...h.session, directory: work.directory, permission_mode: 'full', no_subagents: !verifier,
    formal_worker: verifier || undefined,
    resourceBoundary: 'workspace', isolated_workspace: true, resourcePaths: paths, assertWork: () => { coordinator.assert(lease) },
    resource: async event => { h.calls.push(event); await channel.handle(event) } }
  const group = { project_id: projectId, owner }
  bindProjectCompatibility(store, group, session, config, h.abort.signal, [], verifier ? session.assertWork : undefined)
  return { ...h, store, work, channel, group, config, session, scratch }
}

const shell = process.platform === 'win32' ? 'pwsh' : 'bash'
for (const surface of ['API', 'DSH'] as const) {
  it(surface + ' advertises only file, shell and web tools available to each bounded chat phase', async () => {
    const h = isolatedTools(surface)
    for (const read_only of [true, false]) for (const network_access of [true, false]) {
      const tools = await h.create(surface, { ...h.session, read_only, network_access, permission_mode: read_only ? 'ask' : 'full',
        resourcePaths: read_only ? [] : ['.'] })
      const names = tools.schemas().map(tool => tool.name)
      expect(names).toContain('read')
      for (const tool of ['write', 'edit']) expect(names.includes(tool)).toBe(!read_only)
      expect(names.includes(shell)).toBe(!read_only && network_access)
      expect(names.includes('web_fetch')).toBe(network_access)
      if (surface === 'DSH') expect(tools.ctx.tools.schemas().map(tool => tool.name)).toEqual(names)
    }
    const tools = await h.create(surface, { ...h.session, network_access: false,
      environment: { kind: 'conda', executable: 'unused', prefix: h.root } })
    const names = tools.schemas().map(tool => tool.name)
    expect(names).not.toContain('run_command')
    expect(names).not.toContain(shell)
    expect(names).toContain('write')
  })

  it(surface + ' keeps a report grant out of the verifier shell and writes the report by file tool', async () => {
    const h = isolatedTools(surface, true), tools = await h.create(surface, h.session)
    const report = join(h.work.directory, 'report.md'), scratch = h.scratch!
    const command = process.platform === 'win32'
      ? "Set-Content -LiteralPath checked -Value yes; Set-Content -LiteralPath '" + report.replaceAll("'", "''") + "' -Value unsafe"
      : "echo yes > checked; echo unsafe > '" + report.replaceAll("'", "'\\''") + "'"
    const run = await tools.execute('verify', shell, { command, description: 'Confined multi-path verifier' })
    expect(existsSync(join(scratch.path, 'checked')), JSON.stringify(run)).toBe(true)
    expect(existsSync(report)).toBe(false)
    expect(existsSync(join(h.work.directory, 'checked'))).toBe(false)
    expect(h.calls.map(e => [e.phase, e.paths])).toEqual(['acquire', 'check', 'release'].map(phase => [phase, [scratch.relative]]))
    const result = await tools.execute('report', 'write', { file_path: 'report.md', content: 'verified' })
    expect(result.isError, JSON.stringify(result)).toBe(false)
    expect(readFileSync(report, 'utf8')).toBe('verified')
    expect(existsSync(h.path('report.md'))).toBe(false)
    expect((await tools.execute('extra', 'write', { file_path: 'extra.md', content: 'denied' })).isError).toBe(true)
    expect(existsSync(join(h.work.directory, 'extra.md'))).toBe(false)
  }, 30000)

  it(surface + ' rejects extra verifier directories and an unverified or non-worker scratch claim', async () => {
    const h = isolatedTools(surface, true)
    for (const patch of [{ resourcePaths: ['report.md', 'other'] }, { resourcePaths: ['.', h.scratch!.relative] },
      { resourcePaths: [h.scratch!.relative, '.agents-verify/other'] }, { formal_worker: undefined }, { isolated_workspace: false }]) {
      const tools = await h.create(surface, { ...h.session, ...patch })
      expect((await tools.execute('blocked', shell, { description: 'no shell', command: 'echo denied' })).isError).toBe(true)
    }
    expect(h.calls).toEqual([])
  })

  it(surface + ' applies full approval only to sandboxed commands in the verified private copy', async () => {
    const h = isolatedTools(surface), tools = await h.create(surface, h.session)
    const file_path = 'original.txt'
    if (surface === 'DSH') {
      const pin = await h.session.dsh_files!.pin(join(h.work.directory, file_path), 'read')
      await pin.close()
      await h.session.dsh_files!.check(h.work.directory)
    }
    const read = await tools.execute('read', 'read', { file_path })
    expect(read.isError, JSON.stringify(read)).toBe(false)
    expect((await tools.execute('edit', 'edit', { file_path, old_string: 'unchanged', new_string: 'private' })).isError).toBe(false)
    expect((await tools.execute('outside', 'read', { file_path: h.path(file_path) })).isError).toBe(true)
    expect((await tools.execute('denied', 'write', { file_path: h.path('other'), content: 'no' })).isError).toBe(true)
    const original = h.path(file_path).replaceAll("'", "''")
    const command = process.platform === 'win32'
      ? "Set-Content -LiteralPath marker -Value checked; Set-Content -LiteralPath '" + original + "' -Value invalid"
      : "echo checked > marker; echo invalid > '" + original + "'"
    const result = await tools.execute('cmd', shell, { command, description: 'verify confinement' })
    expect(existsSync(join(h.work.directory, 'marker')), JSON.stringify(result)).toBe(true)
    expect(readFileSync(join(h.work.directory, file_path), 'utf8')).toBe('private')
    expect(readFileSync(original, 'utf8')).toBe('unchanged')
    expect(existsSync(h.path('other'))).toBe(false)
    expect(h.session.request).not.toHaveBeenCalled()
    expect(h.calls.filter(e => e.kind === 'command').map(e => [e.phase, e.full])).toEqual([
      ['acquire', true], ['check', true], ['release', true],
    ])
    transitionWorkspace(h.store, h.work.id, 'stopped')
    await expect(h.channel.handle({ callId: 'stale', phase: 'acquire', kind: 'command', paths: ['.'], full: true })).rejects.toThrow()
  }, 30000)

  it(surface + ' consumes redundant sandbox permission without a prompt in full mode', async () => {
    const h = isolatedTools(surface), tools = await h.create(surface, h.session)
    const result = await tools.execute('full', shell, { description: 'full access test', sandbox_permissions: 'danger-full-access',
      justification: 'already allowed', command: process.platform === 'win32' ? 'Set-Content -LiteralPath full.txt -Value yes' : 'echo yes > full.txt' })
    expect(result.isError, JSON.stringify(result)).toBe(false)
    expect(readFileSync(join(h.work.directory, 'full.txt'), 'utf8').trim()).toBe('yes')
    expect(existsSync(h.path('full.txt'))).toBe(false)
    expect(h.session.request).not.toHaveBeenCalled()
    expect(h.calls.map(e => [e.callId, e.phase, e.full])).toEqual([
      ['full', 'acquire', true], ['full', 'check', true], ['full', 'release', true],
    ])
  }, 30000)

  it(surface + ' binds extra command approval to one invocation and keeps the same sandbox', async () => {
    const h = isolatedTools(surface)
    const request = vi.fn().mockResolvedValueOnce({ decision: 'accept' }).mockResolvedValue({ decision: 'decline' })
    const tools = await h.create(surface, { ...h.session, permission_mode: 'ask', request })
    const args = { description: 'one call', sandbox_permissions: 'danger-full-access', justification: 'test one-time command',
      command: process.platform === 'win32' ? 'Set-Content -LiteralPath once -Value yes' : 'echo yes > once' }
    const result = await tools.execute('one', shell, args)
    expect(result.isError, JSON.stringify(result)).toBe(false)
    expect(readFileSync(join(h.work.directory, 'once'), 'utf8').trim()).toBe('yes')
    expect((await tools.execute('two', shell, { ...args, command: args.command.replace('once', 'twice') })).isError).toBe(true)
    expect(request).toHaveBeenCalledTimes(2)
    expect(h.calls.map(e => e.callId)).toEqual(['one', 'one', 'one'])
    expect(existsSync(join(h.work.directory, 'twice'))).toBe(false)
    expect(existsSync(h.path('once'))).toBe(false)
    expect(tools.session.permission_mode).toBe('ask')
  }, 30000)

  it(surface + ' never enlarges an offline, read-only, unverified or container grant', async () => {
    const h = isolatedTools(surface)
    for (const patch of [{ network_access: false }, { read_only: true }, { isolated_workspace: false },
      { resourcePaths: [] }, { environment: { kind: 'docker' as const, executable: 'unused', container_id: 'fixture', directory: '/private' } }]) {
      const tools = await h.create(surface, { ...h.session, ...patch })
      const result = await tools.execute('blocked', 'environment' in patch ? 'run_command' : shell,
        { description: 'should fail before launch', command: 'echo denied' })
      expect(result.isError).toBe(true)
    }
    const offline = await h.create(surface, { ...h.session, network_access: false })
    expect((await offline.execute('network', 'web_fetch', { url: 'https://example.invalid' })).isError).toBe(true)
    expect(h.session.request).not.toHaveBeenCalled()
    expect(h.calls).toEqual([])
  })
}

it.each([false, true])('rechecks the exact verifier scratch allocation on every multi-path command (full=%s)', async full => {
  const h = isolatedTools('DSH', true), scratch = h.scratch!, key = 'verify-scratch:' + h.work.key
  const grant = h.store.get<{ taskId: string; ticketId: string; assignmentId: string; path: string }>(key)!
  const event: ResourceToolEvent = { phase: 'acquire', kind: 'command', callId: 'first', paths: [scratch.relative], full }
  for (const path of ['.', 'report.md', '.agents-verify/other'])
    await expect(h.channel.handle({ ...event, callId: 'other-' + path, paths: [path] })).rejects.toThrow()
  await h.channel.handle(event)
  for (const field of ['taskId', 'ticketId', 'assignmentId', 'path']) {
    h.store.set(key, { ...grant, [field]: 'unrelated' })
    await expect(h.channel.handle({ ...event, phase: 'check' })).rejects.toThrow()
  }
  h.store.delete(key)
  await expect(h.channel.handle({ ...event, phase: 'check' })).rejects.toThrow()
  await h.channel.handle({ ...event, phase: 'release' })
  h.store.set(key, grant)
  mkdirSync(join(h.work.directory, 'report.md'))
  h.session.resourcePaths!.pop()
  await expect(h.channel.handle({ ...event, callId: 'narrowed', paths: ['report.md'] })).rejects.toThrow()
  h.session.resourcePaths!.push(scratch.relative)
  renameSync(scratch.path, scratch.path + '-old')
  mkdirSync(scratch.path)
  await expect(h.channel.handle({ ...event, callId: 'replaced' })).rejects.toThrow()
})

it('borrows only the current supplemental scratch without transferring the sealed workspace key', async () => {
  const h = workspace(), store = new Store(':memory:'), coordinator = resourcesFor(store)
  cleanup.push(() => store.close())
  const owner = 'owner', projectId = 'project', taskId = 'task', authorization = 'scope', assignmentId = 'supplement'
  const original = prepareWorkspace(store, { root: h.directory, nativeGit: true,
    worktreeGrant: initializeFixtureGit(store, h.directory, projectId, owner, []), key: 'original', projectId, owner, taskId, authorization,
    writes: [], baseDir: join(h.root, 'copies'), valid: () => true })
  transitionWorkspace(store, original.id, 'stopped')
  const work = transitionWorkspace(store, original.id, 'delivered')
  expect(work.state).toBe('delivered')
  store.set('workspace:' + work.id, { ...work, attempt: { ticketId: 'first-ticket', settled: true } })
  referenceWorkspace(store, work.id, 'verification:' + assignmentId, true)
  const scratch = scratchArea(work.directory, assignmentId, new Map()), ticketId = 'new-ticket'
  const ticket = { id: ticketId, cluster: { taskGroupId: taskId, supplement: {
    round: { ticket_id: 'first-ticket', assignment_id: work.key } } },
    assignments: [{ id: assignmentId, native: { state: 'running', workspace: { id: work.id } } }] }
  const save = () => store.tickets.save(ticket as unknown as Parameters<typeof store.tickets.save>[0])
  save()
  const paths = [scratch.relative], root = projectFileScope(work.directory, '.')
  store.set('verify-scratch:' + assignmentId, { taskId, ticketId, assignmentId, path: scratch.relative })
  const lease = coordinator.acquire({ key: assignmentId, root, owner, projectId, taskId, ticketId, assignmentId, authorization,
    mode: 'worker', resources: [], claims: resourceClaims(root, paths, ['.']), reason: 'supplemental verifier' })
  const channel = new ResourceChannel(store, lease, h.abort.signal, () => {}, lease, () => paths)
  cleanup.push(() => { channel.close(); coordinator.finish(lease) })
  const checkCopy = (path?: string) => toolWorkspace(store, owner, projectId, work.directory, false, path)
  expect(() => checkCopy()).toThrow()
  expect(() => checkCopy('.agents-verify/other')).toThrow()
  expect(checkCopy(scratch.relative)).toMatchObject({ state: 'delivered', key: 'original', writes: [] })
  const event: ResourceToolEvent = { phase: 'acquire', kind: 'command', callId: 'first', paths, full: true }
  await expect(channel.handle({ ...event, callId: 'root', paths: ['.'] })).rejects.toThrow()
  await channel.handle(event)
  ticket.cluster.supplement.round.assignment_id = 'unrelated'
  save()
  expect(() => checkCopy(scratch.relative)).toThrow()
  await expect(channel.handle({ ...event, phase: 'check' })).rejects.toThrow()
  await channel.handle({ ...event, phase: 'release' })
})

it('propagates isolated approval to the forked DSH command and rejects a changed channel', async () => {
  const h = isolatedTools('DSH')
  ipc.shell = true
  const adapter = new DshReasoner({ apiKey: () => undefined, timeout_ms: 25000, sessionsDirectory: join(h.root, 'sessions') })
  bindRuntime(h.store, h.config, 'test-chat', 'test-scope')
  await adapter.run('executor', 'fixture', {}, h.abort.signal, h.config, h.session)
  expect(h.calls.map(e => [e.phase, e.workerPid, e.full])).toEqual([
    ['acquire', ipc.child?.pid, true], ['check', ipc.child?.pid, true], ['release', ipc.child?.pid, true],
  ])
  expect(readFileSync(join(h.work.directory, 'marker'), 'utf8').trim()).toBe('checked')
  expect(existsSync(h.path('marker'))).toBe(false)
  const prior = h.session.dsh_files!
  h.session.resource = vi.fn()
  expect(() => prior.check(h.work.directory)).toThrow()
}, 35000)

it('04 worker IPC binds the actual process and rejects changed or replayed calls and a disconnected grant', async () => {
  const h = workspace(), event: ResourceToolEvent = { phase: 'acquire', callId: 'id', kind: 'write', paths: ['a'], full: false }
  const bridge = dshResourceBridge(h.session, 123, () => true)
  await bridge({ ...event, workerPid: 999 })
  expect(h.calls[0]?.workerPid).toBe(123)
  await expect(bridge({ ...event, phase: 'release', paths: ['b'] })).rejects.toThrow()
  await bridge({ ...event, phase: 'release' })
  await expect(bridge(event)).rejects.toThrow()
  expect(h.calls.map(e => e.phase)).toEqual(['acquire', 'release'])
  let connected = true
  await expect(dshWorkerResource(async () => { connected = false; return true }, () => connected)(event)).rejects.toThrow()
})

it.each([true, false])('04 only releases a command reservation once the owned process range is empty (%s)', async empty => {
  const h = workspace(), tools = new ToolResources(h.directory)
  const waitForExit = vi.fn(async () => empty)
  const run = tools.command(h.session, 'cmd', () => h.abort.signal.throwIfAborted(), async () => {
    expect(() => requireCommandContainment('fallback')).toThrow(/退出跟踪/)
    expect(requireCommandContainment('windows-job')).toBe('windows-job')
    managedSpawn(() => ({ waitForExit } as unknown as import('@deepseek-ai/dsh-subprocess').SubprocessHandle))
    return { isError: false }
  })
  if (empty) await expect(run).resolves.toEqual({ isError: false })
  else await expect(run).rejects.toThrow(/退出未确认/)
  expect(waitForExit).toHaveBeenCalledTimes(1)
  expect(h.calls.map(e => e.phase)).toEqual(['acquire', 'check', empty ? 'release' : 'unknown'])
})

it('04 keeps an unconfirmed launcher protected when process admission succeeds but its handle is lost', async () => {
  const h = workspace(), tools = new ToolResources(h.directory)
  const run = tools.command(h.session, 'cmd', () => h.abort.signal.throwIfAborted(), async () => {
    managedSpawn(() => {
      requireCommandContainment('windows-job')
      throw Error('no handle returned')
    })
    return { isError: false }
  })
  await expect(run).rejects.toThrow(/退出未确认/)
  expect(h.calls.map(e => e.phase)).toEqual(['acquire', 'check', 'unknown'])
})

it('01/02/07 coordinates API chat and formal DSH tools over a shared physical root and rechecks on wake', async () => {
  const h = workspace(), store = new Store(':memory:'), coordinator = resourcesFor(store)
  cleanup.push(() => store.close())
  const root = projectFileScope(h.directory, '.'), file_path = 'shared.txt'
  writeFileSync(h.path(file_path), 'v1')
  const base: ResourceRequest = { key: 'work', root, mode: 'host', owner: 'owner', projectId: 'A', taskId: 'task', agent: 'DSH',
    claims: resourceClaims(root, [file_path]), resources: [], authorization: 'scope1', reason: 'formal' }
  const reservation = coordinator.acquire(base)
  const work = new ResourceChannel(store, base, h.abort.signal, () => {}, reservation, () => [file_path])
  const chat = new ResourceChannel(store, { ...base, key: 'chat', taskId: undefined, projectId: 'B', conversationId: 'chat1',
    agent: 'API', claims: [], authorization: 'scope2' }, h.abort.signal, () => {})
  cleanup.push(() => { work.close(); chat.close() })
  const ticket = await h.create('DSH', { resource: work.handle })
  const talk = await h.create('API', { resource: async e => { h.calls.push(e); await chat.handle(e) } })
  for (const tool of [talk, ticket]) expect((await tool.execute('observe', 'read', { file_path })).isError).toBe(false)
  const queued = talk.execute('stale', 'write', { file_path, content: 'queued' })
  await vi.waitFor(() => expect(coordinator.view('owner')).toMatchObject([
    { state: 'active', task_id: 'task', project_id: 'A' }, { state: 'waiting', project_id: 'B', blockers: [reservation.id] },
  ]))
  expect((await talk.execute('other', 'write', { file_path: 'other.txt', content: 'independent' })).isError).toBe(false)
  expect(readFileSync(h.path('other.txt'), 'utf8')).toBe('independent')
  expect((await ticket.execute('forbidden', 'write', { file_path: 'outside', content: 'no' })).isError).toBe(true)
  expect(existsSync(h.path('outside'))).toBe(false)
  expect((await ticket.execute('commit', 'write', { file_path, content: 'v2' })).isError).toBe(false)
  expect(coordinator.view('owner').map(row => row.state)).toEqual(['active', 'waiting'])
  expect(coordinator.finish(reservation)).toBe(true)
  expect(await queued).toMatchObject({ isError: true, error: { message: expect.stringContaining('project_version_changed') } })
  expect(readFileSync(h.path(file_path), 'utf8')).toBe('v2')
  expect(h.calls.filter(e => e.callId === 'stale').map(e => e.phase)).toEqual(['acquire', 'check', 'release'])
  expect(coordinator.view('owner')).toHaveLength(0)
}, 15000)

it.each(['allow', 'deny', 'disconnect'] as const)('04 forked DSH worker receives %s at the host gate', async mode => {
  const h = workspace(), target = h.path('owned/output.txt')
  const adapter = new DshReasoner({ apiKey: () => undefined, timeout_ms: 15000, sessionsDirectory: join(h.root, 'sessions') })
  const result = adapter.run('executor', 'fixture', {}, h.abort.signal, {
    agent: { id: 'executor', name: 'executor', runtime: 'dsh', model: 'test-model', role: 'executor', version: 1, description: '', enabled: true, agent_md: '', prompts: [], skills: [] },
    runtime: { path: '', model: 'test-model', api_key_env: '', version: 1 },
  }, { ...h.session, resource: async event => {
    h.calls.push(event)
    if (event.phase === 'acquire') {
      if (mode === 'deny') throw Error('denied')
      if (mode === 'disconnect') ipc.child!.disconnect()
    }
  } })
  if (mode === 'disconnect') await expect(result).rejects.toThrow()
  else await expect(result).resolves.toMatchObject({ output: { finished: true } })
  expect(h.calls.length).toBeGreaterThan(0)
  expect(h.calls.every(e => e.workerPid === ipc.child?.pid && e.workerPid !== process.pid)).toBe(true)
  if (mode === 'allow') {
    expect(h.calls.map(e => e.phase)).toEqual(['acquire', 'check', 'check', 'release', 'acquire', 'check', 'check', 'release'])
    expect(new Set(h.calls.map(e => e.callId)).size).toBe(2)
    expect(readFileSync(target, 'utf8')).toBe('after')
  } else expect(existsSync(h.path('owned'))).toBe(false)
}, 30000)

it('04 binds real DSH worker leases to the active pool process before each write', async () => {
  const h = workspace(), store = new Store(':memory:'), coordinator = resourcesFor(store)
  cleanup.push(() => store.close())
  const root = projectFileScope(h.directory, '.')
  const base: ResourceRequest = { key: 'chat', root, mode: 'worker', owner: 'owner', projectId: 'A', conversationId: 'chat1', agent: 'DSH',
    claims: [], resources: [], authorization: 'scope1', reason: 'tool' }
  const chat = new ResourceChannel(store, base, h.abort.signal, () => {})
  cleanup.push(() => { chat.close() })
  const actorPids: number[] = []
  const adapter = new DshReasoner({ apiKey: () => undefined, timeout_ms: 20000, sessionsDirectory: join(h.root, 'sessions') })
  const config: NonNullable<Parameters<DshReasoner['run']>[4]> = {
    agent: { id: 'executor', name: 'executor', runtime: 'dsh', model: 'test-model', role: 'executor', version: 1, description: '', enabled: true, agent_md: '', prompts: [], skills: [] },
    runtime: { path: '', model: 'test-model', api_key_env: '', version: 1 },
  }
  bindRuntime(store, config, 'chat1', 'scope1')
  await adapter.run('executor', 'fixture', {}, h.abort.signal, config, { ...h.session, resource: async event => {
    await chat.handle(event)
    if (event.phase === 'acquire') {
      const id = coordinator.view('owner')[0]?.id
      const actor = store.get<Actors>('resource-actors:' + id)?.actors[0]
      if (!actor?.pid) throw Error('unbound worker')
      actorPids.push(actor.pid)
    }
  } })
  expect(actorPids).toEqual([ipc.child?.pid, ipc.child?.pid])
  expect(readFileSync(h.path('owned/output.txt'), 'utf8')).toBe('after')
  expect(coordinator.view('owner')).toEqual([])
  expect(store.keys('resource-lease:')).toHaveLength(2)
}, 30000)

it('04 keeps a forked DSH shell inside the approved existing directory across IPC', async () => {
  const h = workspace(), store = new Store(':memory:'), coordinator = resourcesFor(store)
  cleanup.push(() => store.close())
  ipc.shell = true
  const path = '.agents-verify/task', root = projectFileScope(h.directory, '.')
  mkdirSync(h.path(path), { recursive: true })
  const base: ResourceRequest = { key: 'verify', root, mode: 'worker', owner: 'owner', projectId: 'A', taskId: 'task', agent: 'DSH',
    claims: resourceClaims(root, [path]), resources: [], authorization: 'scope', reason: 'verify' }
  const reservation = coordinator.acquire(base)
  const channel = new ResourceChannel(store, base, h.abort.signal, () => {}, reservation, () => [path])
  cleanup.push(() => { channel.close() })
  const adapter = new DshReasoner({ apiKey: () => undefined, timeout_ms: 25000, sessionsDirectory: join(h.root, 'sessions') })
  const config: NonNullable<Parameters<DshReasoner['run']>[4]> = {
    agent: { id: 'executor', name: 'executor', runtime: 'dsh', model: 'test-model', role: 'executor', version: 1, description: '', enabled: true, agent_md: '', prompts: [], skills: [] },
    runtime: { path: '', model: 'test-model', api_key_env: '', version: 1 },
  }
  bindRuntime(store, config, 'verify', 'scope')
  await adapter.run('executor', 'fixture', {}, h.abort.signal, config, { ...h.session, resourceBoundary: 'workspace', resourcePaths: [path],
    resource: async e => { h.calls.push(e); await channel.handle(e) } })
  expect(h.calls.map(e => e.phase)).toEqual(['acquire', 'check', 'release'])
  for (const e of h.calls) expect(e).toMatchObject({ kind: 'command', paths: [path], workerPid: ipc.child?.pid })
  expect(readFileSync(h.path(path + '/marker'), 'utf8').trim()).toBe('checked')
  expect(existsSync(h.path('marker'))).toBe(false)
  expect(coordinator.finish(reservation)).toBe(true)
}, 35000)

it('04 rejects unbounded native sessions before invoking a CLI or sending user input', async () => {
  const h = workspace()
  const session = { ...h.session, resourceBoundary: 'workspace' as const }
  for (const runtime of ['claude_cli', 'antigravity_cli'] as const)
    await expect(new NativeCli(runtime).run('executor', 'fixture', {}, h.abort.signal, undefined, session)).rejects.toThrow(/未启动/)
  await expect(new CodexReasoner().run('executor', 'fixture', {}, h.abort.signal, undefined, { ...session, permission_mode: 'full' })).rejects.toThrow(/未启动/)
  expect(h.session.event).not.toHaveBeenCalled()
  expect(h.calls).toEqual([])
})

it.each(['bounded', 'narrow', 'scratch', 'empty', 'wrong-cwd', 'extra-root', 'temporary', 'extension'] as const)('04 Codex verifies the real stdio handshake before submission (%s)', async mode => {
  const h = workspace()
  const script = join(h.root, 'peer.cjs')
  const resourcePaths = mode === 'empty' ? [] : mode === 'narrow' ? ['out', 'exports'] : mode === 'scratch' ? ['.agents-verify/task'] : ['.']
  for (const dir of resourcePaths) mkdirSync(h.path(dir), { recursive: true })
  const expected = resourcePaths.map(h.path)
  writeFileSync(script, `
    const mode = process.argv[2]
    const expected = ${JSON.stringify(expected)}
    const cwd = expected[0] || ${JSON.stringify(h.directory)}
    if (process.cwd() !== cwd) process.exit(16)
    const send = value => console.log(JSON.stringify(value))
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line)
      if (method === 'initialize') send({ id, result: {} })
      if (method === 'config/read') send({ id, result: {
        config: { windows: { sandbox: 'unelevated' }, mcp_servers: { unsafe: {} }, plugins: { unsafe: {} } },
        layers: [{ name: { type: 'sessionFlags' }, config: { windows: { sandbox: 'unelevated' } } }]
      } })
      if (method === 'thread/start') {
        const cfg = params.config
        if (params.cwd !== cwd || params.approvalPolicy !== 'never' || cfg?.features?.hooks !== false || cfg?.features?.apps !== false ||
          cfg?.mcp_servers?.unsafe?.enabled !== false || cfg?.plugins?.unsafe?.enabled !== false ||
          JSON.stringify(cfg.sandbox_workspace_write.writable_roots) !== JSON.stringify(expected) ||
          cfg.sandbox_workspace_write.exclude_slash_tmp !== true || !process.argv.includes('features.hooks=false')) process.exit(17)
        send({ id, result: { thread: { id: 'thread' }, cwd: mode === 'wrong-cwd' ? '.' : cwd, approvalPolicy: params.approvalPolicy, sandbox: {
          type: expected.length ? 'workspaceWrite' : 'readOnly', writableRoots: [...expected.slice(1), ...mode === 'extra-root' ? [require('node:path').dirname(process.cwd())] : []],
          excludeTmpdirEnvVar: mode !== 'temporary', excludeSlashTmp: true, networkAccess: true
        } } })
      }
      if (method === 'turn/start') {
        if (params.cwd !== cwd || params.approvalPolicy !== 'never' || JSON.stringify(params.sandboxPolicy?.writableRoots ?? []) !== JSON.stringify(expected) ||
          params.sandboxPolicy.type !== (expected.length ? 'workspaceWrite' : 'readOnly')) process.exit(18)
        if (expected.length) require('node:fs').writeFileSync('submitted', 'once', {flag:'wx'})
        send({ id, result: { turn: { id: 'turn' } } })
        if (mode === 'extension') return send({ id: 901, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread', turnId: 'turn' } })
        send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed',
          items: [{ type: 'agentMessage', id: 'reply', phase: 'final_answer', text: '{"accepted":true}' }] } } })
      }
    })
  `)
  const adapter = new CodexReasoner({ binary: process.execPath, prefix: [script, mode], timeout_ms: 6000 })
  const run = adapter.run('executor', 'controlled', {}, h.abort.signal, undefined, { ...h.session, resourceBoundary: 'workspace', resourcePaths })
  const accepted = ['bounded', 'narrow', 'scratch', 'empty'].includes(mode)
  if (accepted) await expect(run).resolves.toMatchObject({ output: { accepted: true } })
  else await expect(run).rejects.toThrow(mode === 'extension' ? /请求扩大/ : /唯一可写目录/)
  expect(existsSync(h.path('submitted'))).toBe(mode === 'bounded' || mode === 'extension')
  if (mode === 'narrow' || mode === 'scratch') expect(readFileSync(join(expected[0]!, 'submitted'), 'utf8')).toBe('once')
  expect(h.session.request).not.toHaveBeenCalled()
}, 15000)

it('04 Codex never broadens an approved file or future directory to its parent', async () => {
  const h = workspace()
  writeFileSync(h.path('out'), 'before')
  for (const resourcePaths of [['out'], ['missing']]) {
    const adapter = new CodexReasoner({ binary: h.path('must-not-launch') })
    await expect(adapter.run('executor', 'fixture', {}, h.abort.signal, undefined, {
      ...h.session, resourceBoundary: 'workspace', resourcePaths,
    })).rejects.toThrow(/单文件或待创建目录/)
  }
  expect(readFileSync(h.path('out'), 'utf8')).toBe('before')
  expect(readdirSync(h.directory)).toEqual(['out'])
})

it('04 Claude hook runs against the actual approved file and directory set', () => {
  const h = workspace()
  mkdirSync(h.path('out'))
  writeFileSync(h.path('one'), 'existing')
  writeFileSync(h.path('outside'), 'unchanged')
  linkSync(h.path('outside'), h.path('out/link'))
  const policy = claudeOfflinePolicy({ ...h.session, resourceBoundary: 'workspace', resourcePaths: ['out', 'one'] })
  cleanup.push(policy.close)
  for (const [file, expected] of [['one', 'ask'], ['out/new', 'ask'], ['out/link', 'deny'], ['one/extra', 'deny'],
    ['outside', 'deny'], ['out/file:stream', 'deny'], ['out/../outside', 'deny']] as const) {
    const event = { tool_name: 'Write', tool_input: { file_path: h.path(file) } }
    const hook = spawnSync(process.execPath, ['-e', policy.source], { input: JSON.stringify(event), encoding: 'utf8', windowsHide: true })
    expect(hook.status, hook.stderr).toBe(0)
    expect(JSON.parse(hook.stdout).hookSpecificOutput.permissionDecision, file).toBe(expected)
  }
})

it('01/02 covers every file, directory and move destination in a single grant and returns exact changes', async () => {
  const h = workspace(), pending = Promise.withResolvers<void>(), grant = Promise.withResolvers<void>()
  h.session.resource = async e => { h.calls.push(e); if (e.phase === 'acquire') { pending.resolve(); await grant.promise } }
  mkdirSync(h.path('source'))
  writeFileSync(h.path('source/one'), 'first')
  mkdirSync(h.path('retired'))
  writeFileSync(h.path('retired/two'), 'second')
  writeFileSync(h.path('original.txt'), 'original')
  const operations: MutationIntent[] = [
    { kind: 'write', path: 'original.txt' }, { kind: 'write', path: 'new.txt' },
    { kind: 'move', path: 'source', to: 'destination' }, { kind: 'delete', path: 'retired' },
    { kind: 'mkdir', path: 'empty' },
  ]
  const batch = captureMutationBatch(h.session, operations)
  expect(batch.inputs).toEqual({ 'original.txt': 'original', 'new.txt': null })
  const result = batch.commit('batch', h.abort.signal, { 'original.txt': batch.inputs['original.txt'] + ' updated', 'new.txt': 'created' })
  await pending.promise
  expect(h.calls).toEqual([{ phase: 'acquire', kind: 'write', callId: 'batch', full: false,
    paths: ['original.txt', 'new.txt', 'source', 'destination', 'retired', 'empty'] }])
  expect(readdirSync(h.directory).sort()).toEqual(['original.txt', 'retired', 'source'])
  grant.resolve()
  expect((await result).applied).toEqual([...operations.slice(0, 3), { kind: 'delete', path: 'retired/two' }, ...operations.slice(3)])
  expect(h.calls.filter(e => e.phase === 'release')).toHaveLength(1)
  expect(readFileSync(h.path('original.txt'), 'utf8')).toBe('original updated')
  expect(readFileSync(h.path('new.txt'), 'utf8')).toBe('created')
  expect(readFileSync(h.path('destination/one'), 'utf8')).toBe('first')
  expect(readdirSync(h.directory).sort()).toEqual(['destination', 'empty', 'new.txt', 'original.txt'])
  await expect(batch.commit('other', h.abort.signal)).rejects.toThrow(/重复/)
})

it.each(['content', 'replacement', 'destination', 'directory'] as const)('02 checks all members again at first commit after %s mutation', async mode => {
  const h = workspace()
  let checks = 0
  writeFileSync(h.path('a'), 'initial')
  writeFileSync(h.path('b'), 'initial')
  mkdirSync(h.path('remove'))
  h.session.resource = async e => {
    h.calls.push(e)
    if (e.phase !== 'check' || ++checks !== 3) return
    if (mode === 'content') writeFileSync(h.path('b'), 'new')
    if (mode === 'replacement') { renameSync(h.path('b'), h.path('old')); writeFileSync(h.path('b'), 'initial') }
    if (mode === 'destination') writeFileSync(h.path('c'), 'new')
    if (mode === 'directory') writeFileSync(h.path('remove/new'), 'new')
  }
  const batch = captureMutationBatch(h.session, [{ kind: 'write', path: 'a' },
    { kind: 'move', path: 'b', to: 'c' }, { kind: 'delete', path: 'remove' }])
  await expect(batch.commit('change', h.abort.signal, { a: 'stale' })).rejects.toMatchObject({ applied: [] })
  expect(readFileSync(h.path('a'), 'utf8')).toBe('initial')
  expect(readFileSync(h.path('b'), 'utf8')).toBe(mode === 'content' ? 'new' : 'initial')
  expect(existsSync(h.path('c'))).toBe(mode === 'destination')
  expect(readdirSync(h.path('remove'))).toEqual(mode === 'directory' ? ['new'] : [])
  expect(h.calls.at(-1)?.phase).toBe('release')
})

it('02 reports actual committed work on a mid-batch revocation and avoids replay', async () => {
  const h = workspace()
  h.session.resource = async event => {
    h.calls.push(event)
    if (event.phase === 'check' && existsSync(h.path('first'))) throw Error('revoked')
  }
  const batch = captureMutationBatch(h.session, [{ kind: 'write', path: 'first' }, { kind: 'write', path: 'second' }])
  const error = await batch.commit('batch', h.abort.signal, { first: 'done', second: 'no' }).catch(e => e)
  expect(error).toBeInstanceOf(BatchMutationError)
  expect(error.applied).toEqual([{ kind: 'write', path: 'first' }])
  expect(readFileSync(h.path('first'), 'utf8')).toBe('done')
  expect(existsSync(h.path('second'))).toBe(false)
  expect(h.calls.at(-1)?.phase).toBe('release')
  await expect(batch.commit('new', h.abort.signal)).rejects.toThrow(/重复/)
})

it('03 rejects linked and overlapping batch scopes and commands but still permits unrelated targeted files', async () => {
  const h = workspace()
  mkdirSync(h.path('links'))
  writeFileSync(h.path('source'), 'original')
  linkSync(h.path('source'), h.path('links/alias'))
  expect(() => captureMutationBatch(h.session, [{ kind: 'delete', path: 'links' }])).toThrow()
  expect(() => captureMutationBatch(h.session, [{ kind: 'mkdir', path: 'new' }, { kind: 'write', path: 'new/file' }])).toThrow()
  expect(() => captureMutationBatch(h.session, [{ kind: 'delete', path: '../other' }])).toThrow()
  expect(() => captureMutationBatch({ ...h.session, read_only: true }, [{ kind: 'mkdir', path: 'new' }])).toThrow()
  expect(h.calls).toEqual([])
  const tools = await h.create('API')
  const command = process.platform === 'win32' ? 'Set-Content -LiteralPath escaped -Value no' : 'echo no > escaped'
  expect((await tools.execute('command', process.platform === 'win32' ? 'pwsh' : 'bash', { command, description: 'Unsafe tree' })).isError).toBe(true)
  expect(existsSync(h.path('escaped'))).toBe(false)
  expect((await tools.execute('safe', 'write', { file_path: 'safe', content: 'permitted' })).isError).toBe(false)
  expect(readFileSync(h.path('safe'), 'utf8')).toBe('permitted')
})
