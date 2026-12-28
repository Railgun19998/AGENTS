/** Real DSH plugins, files, Windows locks and worker IPC. Only model output is scripted. */
import { afterEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readVerifiedBuild } from '../scripts/build-manifest.ts'
import { DshInProcess, DshReasoner } from '../src/executor/adapters/dsh-reasoner.ts'
import { HarnessTools } from '../src/executor/adapters/dsh-runtime.ts'
import { dshFileLeases, dshWorkerCommand, dshWorkerPermissions } from '../src/executor/adapters/dsh-files.ts'
import { CommandScopeError } from '../src/cluster/investigation-tools.ts'
import { routeInvestigation } from '../src/cluster/investigation-routing.ts'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const ipc = vi.hoisted(() => ({ methods: [] as string[], starts: 0 }))
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>()
  return { ...actual, fork(modulePath: string, _args: string[], options: any) {
    const build = process.env.AGENTS_DSH_TEST_BUILD
    if (build) {
      const candidate = resolve(build)
      readVerifiedBuild(process.cwd(), candidate, JSON.parse(readFileSync('package.json', 'utf8')).version)
      modulePath = join(candidate, 'dsh-worker.js')
    }
    const model = `
      import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
      export const name = 'native-file-fixture', inject = ['llm']
      class Fixture extends LlmAdapter {
        round = 0
        providerInfo(id) { return { id, name: 'Offline fixture' } }
        async *stream(options) {
          const userMessages = options.messages.filter(item => item.role === 'user')
          const contexts = userMessages.filter(item => item.content[0]?.text?.startsWith('Current runtime context.')).length
          const users = userMessages.length - contexts
          const calls = options.tools.some(t => t.name === 'pwsh')
            ? [['pwsh', { description: 'Read the approved sample', command: 'Get-Content -LiteralPath notes.md' }],
              ['pwsh', { description: 'Locate the approved marker', command: 'rg -n -F DSH-TAIL notes.md' }]]
            : users > 1 ? [['read', { file_path: 'notes.md', offset: 2, limit: 1 }]]
            : [['glob', { pattern: '*.md' }], ['grep', { pattern: 'DSH-TAIL', include: '*.md' }],
              ...Array.from({ length: 34 }, (_, n) => ['read', { file_path: 'notes.md', offset: n + 1, limit: 1 }])]
          const call = calls[this.round++]
          if (call) {
            const [name, args] = call, id = ToolCallId('fixture-' + users + '-' + this.round)
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: JSON.stringify(args) }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: JSON.stringify(args) } }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
          } else {
            const last = JSON.stringify(options.messages.at(-1))
            const text = JSON.stringify({ users, requests: this.round, names: options.tools.map(t => t.name).sort(),
              contexts,
              received: last.includes(users > 1 ? 'REREAD-2' : 'DSH-TAIL') })
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'block-end', index: 0, block: { type: 'text', text } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          }
        }
      }
      export function apply(ctx) { ctx.llm.registerAdapter(['deepseek-official'], new Fixture()) }
    `
    const bootstrap = `
      import { registerHooks } from 'node:module'; import { pathToFileURL } from 'node:url'
      globalThis.fetch = async () => { throw new Error('no external requests in file fixture') }
      registerHooks({ load(url, context, next) {
        if (url.includes('/dsh-llm-deepseek-api-key/lib/')) return { format: 'module', shortCircuit: true, source: ${JSON.stringify(model)} }
        return next(url, context)
      } })
      await import(pathToFileURL(${JSON.stringify(modulePath)}).href)
    `
    const child = actual.spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '--eval', bootstrap], options)
    child.on('message', (message: any) => {
      if (message.type === 'request') ipc.methods.push(message.method)
      if (message.event === 'session.started') ipc.starts++
    })
    return child
  } }
})

const cleanup: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  ipc.methods.length = 0
  ipc.starts = 0
  vi.unstubAllEnvs()
})
function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'dsh-native-files-')), directory = join(base, 'approved')
  mkdirSync(directory)
  cleanup.push(() => rmSync(base, { recursive: true, force: true }))
  const file = join(directory, 'notes.md'), outside = join(base, 'outside.md')
  writeFileSync(file, Array.from({ length: 34 }, (_, index) => index === 1 ? 'REREAD-2' : index === 33 ? 'DSH-TAIL' : 'row-' + index).join('\n'))
  writeFileSync(outside, 'PRIVATE-OUTSIDE')
  const abort = new AbortController(), signal = abort.signal
  let revoked = false
  const live = () => { if (revoked) throw new Error('withdrawn') }
  const config: ReasoningConfiguration = { prompt_purpose: 'plan', agent: { id: 'analyst', name: 'Analyst', runtime: 'dsh', model: 'test-model',
    role: 'analyst', version: 1, description: '', enabled: true, agent_md: '', prompts: [], skills: [] },
    runtime: { path: '', model: 'test-model', api_key_env: '', version: 1 } }
  const event = vi.fn(), session: NativeSession = { directory, read_only: true, permission_mode: 'ask', purpose: 'master_readonly',
    network_access: false, no_subagents: true, assertWork: live, event, request: vi.fn(async () => ({ decision: 'decline' })) }
  const probe = new PlanningProbe(directory, live, signal, ['NEVER-DELIVER'])
  const host = vi.spyOn(probe, 'execute')
  const route = (patch: Partial<NativeSession> = {}) => routeInvestigation(true, config, { ...session, ...patch }, probe).session!
  const tools = async (scope = route()) => {
    const registry = await HarnessTools.create(scope, signal)
    cleanup.push(() => registry.close())
    return registry
  }
  return { config, session, probe, signal, abort, base, directory, file, outside, route, tools, event, host, revoke() { revoked = true } }
}

it.each([['project_read', 'read'], ['project_find', 'glob'], ['project_search', 'grep']])('only registers the declared DSH subset %s', async (operation, name) => {
  const h = fixture()
  const route = routeInvestigation([operation], h.config, h.session, h.probe)
  const tools = await h.tools(route.session!)
  expect(tools.schemas().map(tool => tool.name)).toEqual([name])
  expect(route.capabilities.native_project_tools).toEqual([name])
})

it.runIf(process.platform === 'win32')('limits the Python exception to DSH read and revalidates the tool subset at the lease boundary', async () => {
  const h = fixture(), path = join(h.directory, 'client.py')
  const source = 'import os\ntoken = os.getenv("MODEL_TOKEN", "")\nheaders = {"Authorization": "Bearer " + token}'
  writeFileSync(path, source)
  const scoped = h.route()
  const leases = dshFileLeases(scoped.investigation_tools!.dsh, () => h.signal.throwIfAborted())
  cleanup.push(() => leases.close())
  scoped.investigation_tools = { ...scoped.investigation_tools!,
    dsh: dshWorkerPermissions(async (_method, params) => leases.request(params)) }
  const tools = await h.tools(scoped)
  expect((await tools.execute('read1', 'read', { file_path: path })).isError).toBeFalsy()
  expect((await tools.execute('grep1', 'grep', { path, pattern: 'MODEL_TOKEN' })).isError).toBeTruthy()
  expect((await tools.execute('glob1', 'glob', { pattern: '*.py' })).isError).toBeTruthy()
  const grep = routeInvestigation(['project_search'], h.config, h.session, h.probe).session!.investigation_tools!.dsh!
  const restricted = dshFileLeases(grep, () => h.signal.throwIfAborted())
  cleanup.push(() => restricted.close())
  await expect(restricted.request({ operation: 'pin_read', path })).rejects.toThrow('未开放直接读取')
  writeFileSync(path, source + '\npassword = "plain"')
  expect((await tools.execute('read2', 'read', { file_path: path })).isError).toBeTruthy()
})

it('reassembles all native lines beyond 1 million characters and retains native long-line truncation', async () => {
  const h = fixture(), tools = await h.tools()
  const lines = Array.from({ length: 5201 }, (_, i) => i + '-中文🙂-' + 'z'.repeat(194))
  const body = lines.join('\r\n')
  writeFileSync(h.file, body)
  const seen: string[] = []
  let pages = 0
  while (seen.length < lines.length) {
    const page = await tools.execute('p' + ++pages, 'read', { file_path: h.file, offset: seen.length + 1, limit: 300 })
    expect(page.isError, page.error?.message).toBeFalsy()
    const value = page.value as { lines: { number: number; text: string }[]; totalLines: number }
    expect(value.totalLines).toBe(lines.length)
    expect(value.lines[0]?.number).toBe(seen.length + 1)
    seen.push(...value.lines.map(line => line.text))
  }
  expect(pages).toBeGreaterThan(8)
  expect(body.length).toBeGreaterThan(1_000_000)
  expect(createHash('sha256').update(seen.join('\r\n')).digest('hex')).toBe(createHash('sha256').update(readFileSync(h.file)).digest('hex'))
  writeFileSync(h.file, '字'.repeat(300000) + 'TAIL-BEYOND-LINE')
  const long = await tools.execute('long', 'read', { file_path: h.file })
  expect(JSON.stringify(long)).toContain('line truncated')
  expect(JSON.stringify(long)).not.toContain('TAIL-BEYOND-LINE')
  writeFileSync(h.file, 'CHANGED')
  for (let i = 0; i < 131; i++) {
    const page = await tools.execute('review-' + i, 'read', { file_path: h.file, offset: 1 })
    expect(page).toMatchObject({ value: { lines: [{ text: 'CHANGED' }] } })
  }
  expect(h.host).not.toHaveBeenCalled()
}, 30000)

it('checks content, identity, links and names before disclosure and closes every lock on refusal and abort', async () => {
  const h = fixture(), tools = await h.tools()
  const second = join(h.directory, 'more.md')
  writeFileSync(second, 'x'.repeat(65530) + 'NEVER-DELIVER')
  writeFileSync(join(h.directory, 'credentials.md'), 'PRIVATE-CREDENTIALS')
  linkSync(h.outside, join(h.directory, 'alias.md'))
  symlinkSync(h.base, join(h.directory, 'escape'), 'junction')
  const calls = [
    ['glob', { pattern: '*.md' }], ['grep', { pattern: 'DELIVER', include: 'more.md' }],
    ['read', { file_path: 'more.md', offset: 1, limit: 1 }], ['read', { file_path: 'credentials.md' }],
    ['read', { file_path: 'alias.md' }], ['read', { file_path: 'escape/outside.md' }], ['read', { file_path: h.outside }],
    ['glob', { path: 'escape', pattern: '*' }], ['grep', { path: h.outside, pattern: 'PRIVATE' }],
    ['write', { file_path: 'notes.md', content: 'changed' }], ['pwsh', { command: 'echo NO' }],
    ['web_fetch', { url: 'https://example.com' }], ['project_read', { path: 'notes.md', lines: 10, start_line: 1 }],
  ] as const
  for (const [i, [name, args]] of calls.entries()) {
    const result = await tools.execute('denied-' + i, name, args)
    expect(result.isError, name).toBe(true)
    expect(JSON.stringify(result)).not.toMatch(/NEVER-DELIVER|PRIVATE-|DSH-TAIL/)
  }
  writeFileSync(second, 'restored')
  h.revoke()
  expect((await tools.execute('revoked', 'read', { file_path: 'notes.md' })).isError).toBe(true)
  h.abort.abort()
  expect((await tools.execute('cancelled', 'glob', { pattern: '*' })).isError).toBe(true)
  expect(readFileSync(h.file, 'utf8')).toContain('DSH-TAIL')
  expect(h.host).not.toHaveBeenCalled()
})

it('pins the original before native dispatch and excludes files inserted during grep', async () => {
  const h = fixture(), session = h.route(), scope = session.investigation_tools!.dsh!
  const original = scope.pin
  let pins = 0
  scope.pin = async path => {
    const lock = await original(path)
    pins++
    expect(() => renameSync(path, path + '.new')).toThrow()
    expect(() => writeFileSync(path, 'REPLACEMENT')).toThrow()
    if (pins === 1) writeFileSync(join(h.directory, 'added.md'), 'DSH-TAIL NEVER-DELIVER')
    return lock
  }
  const tools = await h.tools(session)
  const result = await tools.execute('race', 'grep', { pattern: 'DSH-TAIL' })
  expect(result).toMatchObject({ value: { matches: [{ lineNumber: 34, line: 'DSH-TAIL' }] } })
  expect(JSON.stringify(result)).not.toContain('added.md')
  expect(pins).toBe(1)
  writeFileSync(h.file, 'updated')
  expect(JSON.stringify(await tools.execute('update', 'read', { file_path: h.file }))).toContain('updated')
  expect(pins).toBe(2)
})

it('omits file tools with no declaration, disabled configuration, Docker, stale host functions or peer answers', async () => {
  const h = fixture(), stale = h.route()
  stale.investigation_tools!.definitions.push(...['project_list', 'project_read', 'project_search', 'project_find'].map(name => ({ name, description: name, parameters: {} })))
  vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '0')
  const disabled = h.route()
  vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '1')
  for (const session of [disabled, h.route({ assertWork: undefined }), h.route({ peer_answer: true }),
    h.route({ environment: { kind: 'docker', executable: 'fixture', directory: '/project', container_id: 'fixture' } }),
    { ...stale, investigation_tools: { ...stale.investigation_tools!, dsh: undefined } }]) {
    const tools = await h.tools(session)
    expect(tools.ctx.tools.schemas()).toHaveLength(0)
    expect((await tools.execute('legacy', 'project_read', { path: 'notes.md' })).isError).toBe(true)
  }
  expect(h.host).not.toHaveBeenCalled()
})

it('releases acknowledged and orphaned IPC leases on cancellation and refuses unknown lease ids', async () => {
  const h = fixture(), leases = dshFileLeases(h.route().investigation_tools!.dsh, () => h.signal.throwIfAborted())
  const first = await leases.request({ operation: 'pin', path: h.file })
  expect(() => writeFileSync(h.file, 'must fail')).toThrow()
  await leases.request({ operation: 'release', id: String(first) })
  await expect(leases.request({ operation: 'release', id: String(first) })).rejects.toThrow()
  await leases.request({ operation: 'pin', path: h.file })
  await leases.close()
  writeFileSync(h.file, 'after disconnect')
  await leases.request({ operation: 'pin', path: h.file })
  h.abort.abort()
  writeFileSync(h.file, 'after cancel')
  await leases.close()
})

const windows = it.runIf(process.platform === 'win32')
windows('requires an explicit investigation purpose, matching environment and active permission for DSH commands', async () => {
  const h = fixture(), scope = { ...h.session, readonly_commands: true as const }
  for (const prompt_purpose of ['plan', 'meeting', 'consultation', 'task_message'] as const) {
    const route = routeInvestigation(true, { ...h.config, prompt_purpose }, scope, h.probe)
    expect(route.session?.investigation_tools?.command).toBeTypeOf('function')
  }
  for (const prompt_purpose of [undefined, 'diagnostic', 'chat', 'meeting_plan', 'permission_review', 'memory'] as const) {
    const route = routeInvestigation(true, { ...h.config, prompt_purpose }, scope, h.probe)
    expect(route.session?.investigation_tools?.command).toBeUndefined()
  }
  for (const session of [h.route(), h.route({ readonly_commands: true, environment: { kind: 'conda', prefix: h.base, executable: process.execPath } }),
    h.route({ readonly_commands: true, environment: { kind: 'docker', executable: 'docker', directory: '/project', container_id: 'fixture' } })]) {
    expect((await h.tools(session)).ctx.tools.schemas().some(tool => tool.name === 'pwsh')).toBe(false)
  }
})

windows('rejects a planning command grant reused with chat, auxiliary or non-DSH configuration at both run entries', async () => {
  const h = fixture(), session = h.route({ readonly_commands: true })
  const apiKey = vi.fn(() => undefined)
  for (const adapter of [new DshInProcess({ apiKey }), new DshReasoner({ apiKey })]) {
    for (const configuration of [{ ...h.config, prompt_purpose: 'chat' as const },
      { ...h.config, prompt_purpose: undefined }, { ...h.config, auxiliary_instruction: 'Check formatting' },
      { ...h.config, agent: { ...h.config.agent, runtime: 'provider_api' as const } }]) {
      await expect(adapter.run('analyst', 'Inspect', {}, h.signal, configuration, session)).rejects.toThrow('用途不匹配')
    }
  }
  expect(apiKey).not.toHaveBeenCalled()
  expect(ipc.starts).toBe(0)
})

windows('confines the native DSH pwsh plugin to the approved foreground invocation and strips unrelated inputs', async () => {
  const h = fixture(), session = h.route({ readonly_commands: true })
  const close = vi.fn()
  const command = vi.fn((text: string) => {
    if (text !== 'approved query') throw new Error('unapproved')
    return { powershell: "Get-Content -Encoding UTF8 -LiteralPath 'notes.md'", executable: '', args: [], close }
  })
  session.investigation_tools = { ...session.investigation_tools!, command }
  writeFileSync(h.file, 'SYNTHETIC-中文🙂')
  vi.stubEnv('DSH_TEST_UNRELATED_VALUE', 'unrelated')
  const tools = await h.tools(session)
  const exposed = tools.schemas().find(tool => tool.name === 'pwsh')!
  expect(Object.keys(exposed.parameters.properties!).sort()).toEqual(['command', 'description'])
  const subprocess = (tools.ctx as any).subprocess
  const launch = vi.spyOn(subprocess, 'spawn')
  const args = { description: 'An isolated example', command: 'approved query' }
  for (const extra of [{ stdin: 'input' }, { env: { EXAMPLE: 'x' } }, { sandbox_permissions: 'danger-full-access' },
    { workdir: h.base }, { run_in_background: true }, { timeoutMs: 200000 }, { justification: 'not requested' }]) {
    const refused = await tools.execute(crypto.randomUUID(), 'pwsh', { ...args, ...extra })
    expect(refused.isError).toBe(true)
  }
  expect(command).not.toHaveBeenCalled()
  expect((await tools.execute('blocked', 'pwsh', { ...args, command: 'not approved' })).isError).toBe(true)
  expect(launch).not.toHaveBeenCalled()
  const result = await tools.execute('approved', 'pwsh', args)
  expect(result.isError, result.error?.message).toBeFalsy()
  expect(result.value).toMatchObject({ kind: 'foreground', cwd: h.directory, exitCode: 0,
    sandbox: { mode: 'read-only', denied: false }, stdout: { text: 'SYNTHETIC-中文🙂\r\n', truncated: false }, stderr: { text: '' } })
  expect(launch).toHaveBeenCalledTimes(1)
  expect(launch.mock.calls[0]![0]).toMatchObject({ cwd: h.directory, stdio: { stdin: 'ignore' } })
  expect(JSON.stringify(launch.mock.calls[0]![0])).not.toMatch(/unrelated|approved query/)
  expect(close).toHaveBeenCalledTimes(1)
  expect(h.host).not.toHaveBeenCalled()
}, 30000)

windows('enforces the shared read-only command policy before native dispatch and rechecks live authorization', async () => {
  const h = fixture(), session = h.route({ readonly_commands: true })
  const tools = await h.tools(session)
  expect(tools.ctx.tools.schemas().map(tool => tool.name).sort()).toEqual(['glob', 'grep', 'pwsh', 'read'])
  const execute = (command: string) => tools.execute(crypto.randomUUID(), 'pwsh', { description: 'Inspect project text', command })
  const spawn = vi.spyOn((tools.ctx as any).subprocess, 'spawn')
  writeFileSync(join(h.directory, 'blocked.txt'), 'NEVER-DELIVER')
  linkSync(h.outside, join(h.directory, 'alias.txt'))
  for (const command of ['Get-Content -LiteralPath blocked.txt', 'Get-Content -LiteralPath alias.txt',
    'Get-Content -LiteralPath ../outside.md', 'Get-Location; Get-Location', 'Get-Location > unwanted.txt',
    'Get-Content -LiteralPath notes.md | Sort-Object',
    'Get-Content -LiteralPath notes.md | Select-Object -Skip 1 -First 1 | Out-File unwanted.txt',
    'Get-Location | Out-File unwanted.txt', 'Set-Location ..', 'Get-ChildItem Env:', 'Invoke-WebRequest https://example.invalid']) {
    const result = await execute(command)
    expect(result.isError, command).toBe(true)
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE-OUTSIDE|NEVER-DELIVER/)
  }
  expect(spawn).not.toHaveBeenCalled()
  expect(JSON.stringify(await execute('Get-Content -LiteralPath notes.md'))).toContain('DSH-TAIL')
  expect(spawn).toHaveBeenCalledTimes(1)
  h.revoke()
  expect((await execute('Get-Content -LiteralPath notes.md')).isError).toBe(true)
  expect(spawn).toHaveBeenCalledTimes(1)
  expect(h.host).not.toHaveBeenCalled()
  writeFileSync(h.file, 'released')
}, 30000)

windows('distinguishes broad and empty scopes over command IPC without returning raw errors or dispatching a command', async () => {
  const h = fixture(), session = h.route({ readonly_commands: true })
  const policy = session.investigation_tools!
  const leases = dshFileLeases(policy.dsh, () => h.signal.throwIfAborted(), policy.command)
  cleanup.push(() => leases.close())
  const commandAsync = dshWorkerCommand(async (_method, params) => leases.request(params))
  const tools = await h.tools({ ...session, investigation_tools: { ...policy, command: undefined, commandAsync } })
  const launch = vi.spyOn((tools.ctx as any).subprocess, 'spawn')
  const execute = (command: string) => tools.execute(crypto.randomUUID(), 'pwsh', { description: 'Find approved text', command })
  const missing = await execute("rg --files -g '*.absent' .")
  expect(missing.isError).toBe(true)
  expect(missing.error?.message).toContain(new CommandScopeError('no_targets').message)
  const prefix = 'x'.repeat(110)
  for (let i = 0; i < 195; i++) writeFileSync(join(h.directory, prefix + i + '.txt'), 'fixture')
  const broad = await execute('rg --files .')
  expect(broad.isError).toBe(true)
  expect(broad.error?.message).toContain(new CommandScopeError('too_broad').message)
  writeFileSync(join(h.directory, prefix + '0.txt'), 'lock released')
  const refusal = await execute('Get-Content -LiteralPath ../outside.md')
  expect(refusal.error?.message).toContain('未获准')
  expect(JSON.stringify([broad, missing, refusal])).not.toContain('PRIVATE-OUTSIDE')
  expect(launch).not.toHaveBeenCalled()
  const invalid = dshWorkerCommand(async () => ({ commandError: 'PRIVATE-OUTSIDE', id: 'bad', powershell: 'Get-Location' }))
  await expect(invalid('Get-Location')).rejects.toThrow('未获授权')
}, 30000)

windows('executes all six supported native queries with a command-only declaration and no dynamic file actions', async () => {
  const h = fixture()
  const route = routeInvestigation(['readonly_command'], h.config, { ...h.session, readonly_commands: true }, h.probe)
  expect(route.capabilities.readonly_command).toMatchObject({ tool: 'pwsh' })
  const tools = await h.tools(route.session!)
  expect(tools.ctx.tools.schemas().map(tool => tool.name)).toEqual(['pwsh'])
  writeFileSync(join(h.directory, 'blocked.md'), 'NEVER-DELIVER')
  writeFileSync(join(h.directory, '课件.md'), '检测🙂\nEND-文件\n第三行')
  const commands = [
    ['Get-Location', h.directory],
    ['Get-ChildItem -Name .', '课件.md'],
    ['Get-FileHash -LiteralPath notes.md', createHash('sha256').update(readFileSync(h.file)).digest('hex').toUpperCase()],
    ["Get-Content -LiteralPath '课件.md' -TotalCount 1", '检测🙂'],
    ["Get-Content -LiteralPath '课件.md' -Encoding UTF8 | Select-Object -Skip 1 -First 1", 'END-文件'],
    ["Get-Content -LiteralPath '课件.md' | Select-Object -Skip 1 -First 1", 'END-文件'],
    ["rg --files -g '*.md' .", '课件.md'],
    ["rg -n -F 'END' -g '*.md' .", '课件.md:2:END-文件'],
  ] as const
  for (const [command, text] of commands) {
    const receipt = await tools.execute(crypto.randomUUID(), 'pwsh', { command, description: 'Inspect approved project' })
    expect(receipt.isError, command + ' ' + receipt.error?.message).toBeFalsy()
    expect(receipt.value).toMatchObject({ kind: 'foreground', cwd: h.directory, exitCode: 0, sandbox: { mode: 'read-only', denied: false } })
    expect((receipt.value as { stdout: { text: string } }).stdout.text, command).toContain(text)
    if (command.includes('| Select-Object')) expect(receipt.value).toMatchObject({ stdout: { text: 'END-文件\r\n', truncated: false } })
    expect(JSON.stringify(receipt)).not.toMatch(/blocked\.md|NEVER-DELIVER|PRIVATE-OUTSIDE/)
  }
  const miss = await tools.execute('miss', 'pwsh', { command: 'rg -n -F NO-SUCH-MARK notes.md', description: 'Check missing marker' })
  expect(miss.value).toMatchObject({ exitCode: 1, stdout: { text: '' }, stderr: { text: '' } })
  expect(JSON.stringify(miss.content)).toContain('exit code: 1')
  writeFileSync(h.file, 'OMITTED-PREFIX-' + 'x'.repeat(48000) + 'TAIL-MARKER')
  const long = await tools.execute('long', 'pwsh', { command: 'Get-Content -LiteralPath notes.md', description: 'Inspect a long file' })
  expect(long.value).toMatchObject({ exitCode: 0, stdout: { truncated: true } })
  const output = JSON.stringify(long.content)
  expect(output).toContain('TAIL-MARKER')
  expect(output).toContain('output truncated')
  expect(output).not.toContain('OMITTED-PREFIX')
  expect((long.value as { stdout: object }).stdout).not.toHaveProperty('spillPath')
  expect(h.host).not.toHaveBeenCalled()
}, 30000)

windows('rejects a changed directory, an injected executable and revoked results without releasing project text', async () => {
  const h = fixture(), session = h.route({ readonly_commands: true })
  const owner = session.investigation_tools!.command!
  const tamper = vi.fn((text: string) => {
    const grant = owner(text)
    if (text.startsWith('rg')) return { ...grant, executable: process.execPath }
    return grant
  })
  session.investigation_tools = { ...session.investigation_tools!, command: tamper }
  const tools = await h.tools(session), subprocess = (tools.ctx as any).subprocess
  const execute = (command: string) => tools.execute(crypto.randomUUID(), 'pwsh', { description: 'Compare read grants', command })
  const original = subprocess.spawn.bind(subprocess)
  const launch = vi.spyOn(subprocess, 'spawn')
  expect((await execute('rg --files .')).isError).toBe(true)
  expect(launch).not.toHaveBeenCalled()
  launch.mockImplementationOnce((spec: any) => original({ ...spec, cwd: h.base }))
  expect((await execute('Get-Content -LiteralPath notes.md')).isError).toBe(true)
  launch.mockImplementationOnce((spec: any) => {
    expect(() => writeFileSync(h.file, 'replacement')).toThrow()
    const handle = original(spec)
    h.revoke()
    return handle
  })
  const result = await execute('Get-Content -LiteralPath notes.md')
  expect(launch).toHaveBeenCalledTimes(2)
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result)).not.toContain('DSH-TAIL')
  writeFileSync(h.file, 'released')
}, 30000)

windows('retains the restricted command policy through worker IPC and rejects resumption without it', async () => {
  const h = fixture(), session = h.route({ readonly_commands: true })
  const adapter = new DshReasoner({ apiKey: () => undefined, timeout_ms: 30000, sessionsDirectory: join(h.base, 'sessions') })
  const run = (scope: NativeSession) => adapter.run('analyst', 'Inspect', {}, h.signal, h.config, scope)
  const first = await run(session)
  expect(first.output).toEqual({ users: 1, contexts: 1, requests: 3, names: ['glob', 'grep', 'pwsh', 'read'], received: true })
  const events = h.event.mock.calls.filter(([name]) => name === 'native.tool').map(([, data]) => data)
  expect(events).toMatchObject([{ name: 'pwsh', status: 'started' }, { name: 'pwsh', status: 'completed' },
    { name: 'pwsh', status: 'started' }, { name: 'pwsh', status: 'completed' }])
  expect(JSON.stringify(events)).not.toMatch(/DSH-TAIL|notes\.md/)
  expect(ipc.methods).toEqual(Array(4).fill('agents/dsh-file-permission'))
  expect(h.host).not.toHaveBeenCalled()
  writeFileSync(h.file, 'released')
  await expect(run({ ...h.route(), resumed_thread: first.thread_id })).rejects.toThrow()
  expect(ipc.starts).toBe(1)
}, 60000)

it('runs the owned worker with a scripted model, no lookup IPC or user relays, then resumes under the same policy only', async () => {
  const h = fixture(), session = h.route()
  const adapter = new DshReasoner({ apiKey: () => undefined, timeout_ms: 30000, sessionsDirectory: join(h.base, 'sessions') })
  const run = (scope: NativeSession) => adapter.run('analyst', 'Inspect', {}, h.signal, h.config, scope)
  const first = await run(session)
  expect(first.output).toEqual({ users: 1, contexts: 1, requests: 37, names: ['glob', 'grep', 'read'], received: true })
  const tools = h.event.mock.calls.filter(([name]) => name === 'native.tool').map(([, data]) => data)
  expect(tools.filter(item => item.status === 'started')).toHaveLength(36)
  expect(tools.filter(item => item.status === 'completed')).toHaveLength(36)
  expect(tools.at(-1)).toMatchObject({ first_line: 34, last_line: 34, line_truncated: false })
  expect(JSON.stringify(tools)).not.toContain('DSH-TAIL')
  const resumed = await run({ ...session, resumed_thread: first.thread_id })
  expect(resumed.output).toEqual({ users: 2, contexts: 1, requests: 2, names: ['glob', 'grep', 'read'], received: true })
  expect(resumed.thread_id).toBe(first.thread_id)
  expect(new Set(ipc.methods)).toEqual(new Set(['agents/dsh-file-permission']))
  expect(h.host).not.toHaveBeenCalled()
  await expect(run({ ...session, resumed_thread: first.thread_id, network_access: true })).rejects.toThrow()
  expect(ipc.starts).toBe(2)
  writeFileSync(h.file, 'unlocked')
}, 60000)
