import { afterEach, describe, expect, it, vi } from 'vitest'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { clusterHost } from './fixtures/cluster.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { projectFileActions } from '../src/cluster/investigation-tools.ts'
import { routeInvestigation } from '../src/cluster/investigation-routing.ts'
import { readonlyInvestigation } from '../src/cluster/master-readonly.ts'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import { codexCalls, codexTools } from '../src/executor/adapters/codex-tools.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const cleanup: (() => void)[] = []
afterEach(() => { vi.unstubAllEnvs(); for (const close of cleanup.splice(0)) close() })

async function fixture() {
  mkdirSync('.cache', { recursive: true })
  const root = mkdtempSync(resolve('.cache/command-')), directory = join(root, 'project')
  const path = join(directory, 'src', '例 😀.ts')
  mkdirSync(join(directory, 'src'), { recursive: true })
  mkdirSync(join(directory, 'empty'))
  writeFileSync(path, 'first\n命中\nend')
  writeFileSync(join(root, 'external.ts'), 'outside')
  writeFileSync(join(directory, '.env'), 'example')
  writeFileSync(join(directory, 'ordinary.ts'), 'x'.repeat(300000) + 'synthetic-guarded-text')
  writeFileSync(join(directory, 'binary.ts'), Buffer.from([0, 1, 2, 3]))
  linkSync(join(root, 'external.ts'), join(directory, 'alias.ts'))
  symlinkSync(root, join(directory, 'outside'), 'junction')

  const host = clusterHost(), store = host.store
  const controller = new AbortController(), signal = controller.signal
  cleanup.push(() => { controller.abort(); host.close(); rmSync(root, { recursive: true, force: true }) })
  const project = { project_id: 'fixture-project', owner: 'local-owner' }
  store.cluster.projects.save({ ...store.cluster.projects.get(project.project_id)!, working_directory: directory })
  const session = await readonlyInvestigation(store, project, signal, () => signal.throwIfAborted(), vi.fn(), { network_access: false })
  const settings = new ClusterSettings(store)
  const config: ReasoningConfiguration = settings.reasoning(settings.agents().find(agent => agent.id === 'orchestrator')!)
  config.agent = { ...config.agent, runtime: 'codex_app_server' }
  config.prompt_purpose = 'plan'
  const probe = new PlanningProbe(directory, session.assertWork!, signal, ['synthetic-guarded-text'])
  const route = routeInvestigation(true, config, session, probe)
  return { controller, directory, root, path, config, session, probe, project, store, route, permit: route.session!.investigation_tools!.command! }
}

async function codexRead(mode: 'ask' | 'auto' | 'full') {
  const h = await fixture()
  const outside = join(h.root, '外部 text.txt')
  writeFileSync(outside, 'first\nsecond\nthird')
  const owner = vi.fn<NonNullable<NativeSession['review_read']>>().mockResolvedValue('approve')
  const route = routeInvestigation(true, h.config, { ...h.session, review_read: owner, file_permission_mode: mode }, h.probe)
  const session = route.session!
  const ledger = codexCalls(codexTools(session))
  const exec = vi.fn().mockResolvedValue({ exitCode: 0, stdout: 'first', stderr: '' })
  const call = (command: string, callId: string = crypto.randomUUID()) =>
    ledger.call({ tool: 'readonly_command', arguments: { command }, callId },
      { parent: 'codex-fixture', session, signal: h.controller.signal, exec })
  return { ...h, session, outside, owner, ledger, exec, call }
}

describe.runIf(process.platform === 'win32')('scoped native command authorization', () => {
  it.each(['ask', 'auto', 'full'] as const)('uses the %s file policy for an exact Codex Get-Content target', async mode => {
    const h = await codexRead(mode)
    expect(codexTools(h.session).dynamicTools.find(tool => tool.name === 'readonly_command')!.description).toContain('项目外文本文件')
    expect(h.session.investigation_tools!.child().reviewCommand).toBeUndefined()
    const query = "Get-Content -LiteralPath '" + h.outside + "' -TotalCount 1"
    h.exec.mockImplementationOnce(async () => {
      expect(() => writeFileSync(h.outside, 'locked')).toThrow()
      return { exitCode: 0, stdout: 'first', stderr: '' }
    })
    const first = h.call(query, 'only-once')
    expect(h.call(query, 'only-once')).toBe(first)
    expect((await first).success).toBe(true)
    expect(h.owner).toHaveBeenCalledTimes(mode === 'full' ? 0 : 1)
    if (mode !== 'full') expect(h.owner.mock.calls[0]![0]).toMatchObject({ path: h.outside, first: 1, last: 1, reason: 'external' })
    expect(h.exec).toHaveBeenCalledTimes(1)
    expect(h.exec.mock.calls[0]![0]).toMatchObject({ cwd: h.directory, sandboxPolicy: { type: 'readOnly', networkAccess: false } })
    expect(h.exec.mock.calls[0]![0].command.slice(-6)).toEqual(['--max-count', '1', '-e', '^', '--', h.outside])
    writeFileSync(h.outside, 'unlocked')
    expect((await h.call("Get-Content -LiteralPath 'src/例 😀.ts'")).success).toBe(true)
    expect(h.owner).toHaveBeenCalledTimes(mode === 'full' ? 0 : 1)
    h.owner.mockClear()
    expect((await h.call("Get-Content -LiteralPath '.env'")).success).toBe(true)
    expect(h.owner).toHaveBeenCalledTimes(mode === 'ask' ? 1 : 0)
    if (mode === 'ask') expect(h.owner.mock.calls[0]![0]).toMatchObject({ path: '.env', first: 1, reason: 'excluded' })
    await h.ledger.stop()
  })

  it('binds a Codex approval to its exact line range and never runs an explicitly rejected read', async () => {
    const h = await codexRead('auto')
    const decision = Promise.withResolvers<'approve' | 'reject'>()
    h.owner.mockReturnValueOnce(decision.promise)
    const result = h.call("Get-Content -LiteralPath '" + h.outside + "' | Select-Object -Skip 1 -First 2")
    await vi.waitFor(() => expect(h.owner).toHaveBeenCalledOnce())
    expect(h.owner.mock.calls[0]![0]).toMatchObject({ path: h.outside, first: 2, last: 3 })
    expect(() => writeFileSync(h.outside, 'locked')).toThrow()
    expect(h.exec).not.toHaveBeenCalled()
    decision.resolve('reject')
    const rejected = await result
    expect(rejected.success).toBe(false)
    expect(rejected.contentItems[0]!.text).toContain('用户明确拒绝')
    expect(h.exec).not.toHaveBeenCalled()
    writeFileSync(h.outside, 'unlocked')
    await h.ledger.stop()
  })

  it('rechecks the Codex owner permission after a grant and drops a stale pin', async () => {
    const h = await codexRead('auto')
    h.owner.mockImplementationOnce(async () => {
      h.session.file_permission_mode = 'full'
      return 'approve'
    })
    const result = await h.call("Get-Content -LiteralPath '" + h.outside + "'")
    expect(result.success).toBe(false)
    expect(h.owner).toHaveBeenCalledOnce()
    expect(h.exec).not.toHaveBeenCalled()
    writeFileSync(h.outside, 'unlocked')
    await h.ledger.stop()
  })

  it('cancels a pending Codex approval and releases its file on tool disconnect', async () => {
    const h = await codexRead('auto')
    h.owner.mockImplementationOnce((_scope, signal) => new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })))
    const outcome = h.call("Get-Content -LiteralPath '" + h.outside + "'").catch(error => error)
    await vi.waitFor(() => expect(h.owner).toHaveBeenCalledOnce())
    expect(() => writeFileSync(h.outside, 'locked')).toThrow()
    await h.ledger.stop()
    expect(await outcome).toHaveProperty('name', 'AbortError')
    expect(h.owner.mock.calls[0]![1].aborted).toBe(true)
    expect(h.exec).not.toHaveBeenCalled()
    writeFileSync(h.outside, 'unlocked')
  })

  it('does not broaden Codex command scope to external searches, hashes, links or unsupported inputs in full', async () => {
    const h = await codexRead('full')
    for (const input of ["Get-ChildItem -Name '" + h.root + "'", "rg --files '" + h.root + "'",
      "rg -n -F first '" + h.outside + "'", "Get-FileHash -LiteralPath '" + h.outside + "'",
      "Get-Content -LiteralPath '" + join(h.root, 'external.ts') + "'", "Get-Content -LiteralPath 'outside/external.ts'",
      "Get-Content -LiteralPath '" + h.outside + "' | Out-File bad", 'Get-Content -LiteralPath ordinary.ts'])
      expect((await h.call(input)).success, input).toBe(false)
    expect(h.owner).not.toHaveBeenCalled()
    expect(h.exec).not.toHaveBeenCalled()
    await h.ledger.stop()
  })

  it.each(['plan', 'task_message', 'meeting', 'consultation'] as const)('uses one native transport in %s with no child or project function', async purpose => {
    const { config, session, probe } = await fixture()
    const execute = vi.spyOn(probe, 'execute')
    config.prompt_purpose = purpose
    for (const [runtime, tool] of [['codex_app_server', 'readonly_command'], ['dsh', 'pwsh'], ['claude_cli', 'Bash']] as const) {
      config.agent.runtime = runtime
      const route = routeInvestigation(true, config, session, probe)
      expect(route.capabilities.readonly_command?.tool).toBe(tool)
      const tools = route.session!.investigation_tools!
      expect(tools.command).toBeTypeOf('function')
      expect(tools.child?.()?.command).toBeUndefined()
      expect(tools.definitions).toEqual([])
      expect(tools.identity).not.toBe(routeInvestigation(true, config, { ...session, readonly_commands: undefined }, probe).session!.investigation_tools?.identity)
      for (const name of [...projectFileActions, 'readonly_command']) {
        expect(route.permits(name)).toBe(false)
        expect(await tools.execute(name, { path: '.' }, 'cold')).toEqual({ error: 'investigation_denied' })
      }
      expect(tools.receipts?.()).toEqual([])
      expect(tools.command!('Get-Location').close()).toBeUndefined()
    }
    expect(execute).not.toHaveBeenCalled()
  })
  it('requires a live project, an explicit purpose and the matching restricted runtime', async () => {
    const { config, session, probe, root } = await fixture()
    for (const runtime of ['antigravity_cli', 'provider_api', 'local_api'] as const)
      expect(routeInvestigation(true, { ...config, agent: { ...config.agent, runtime } }, session, probe).session?.investigation_tools?.command).toBeUndefined()
    for (const prompt_purpose of [undefined, 'chat', 'result', 'diagnostic', 'self_check', 'permission_review', 'memory',
      'attachment_read', 'format_correction', 'meeting_plan', 'preflight_failure', 'project_memory'] as const)
      expect(routeInvestigation(true, { ...config, prompt_purpose }, session, probe).session?.investigation_tools?.command).toBeUndefined()
    for (const patch of [{ purpose: undefined }, { no_subagents: false }, { read_only: false }, { readonly_commands: undefined },
      { formal_worker: true }, { peer_answer: true }, { assertWork: undefined }, { permission_mode: 'full' }, { permission_mode: 'auto' },
      { directory: root }, { environment: { kind: 'docker' } }, { environment: { kind: 'conda' } }]) {
      const route = routeInvestigation(true, config, { ...session, ...patch } as NativeSession, probe)
      expect(route.session?.investigation_tools?.command).toBeUndefined()
      expect(route.capabilities.readonly_command).toBeUndefined()
    }
    expect(routeInvestigation(true, config, session).session?.investigation_tools?.command).toBeUndefined()
    expect(routeInvestigation(['project_read'], config, session, probe).session?.investigation_tools?.command).toBeUndefined()
    expect(routeInvestigation(undefined, config, session, probe).session?.investigation_tools).toBeUndefined()
    vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '0')
    expect(routeInvestigation(true, config, session, probe).session?.investigation_tools?.command).toBeUndefined()
  })
  it('preauthorizes and locks only selected ordinary files, including Unicode paths', async () => {
    const { permit, directory, path, probe } = await fixture()
    const execute = vi.spyOn(probe, 'execute')
    const listed = permit('Get-ChildItem -Name .')
    expect(listed.powershell).toContain("'empty'")
    expect(listed.powershell).not.toMatch(/binary|ordinary|outside|alias|\.env/)
    listed.close()
    for (const query of ["rg --files -g '*.ts' .", "rg -n -F '命中' ."]) {
      const lease = permit(query)
      expect(lease.args.slice(lease.args.indexOf('--') + 1)).toEqual([path.replaceAll('\\', '/')])
      expect(lease.args).toContain('--no-config')
      expect(lease.args).toContain('--no-follow')
      expect(() => writeFileSync(path, 'blocked')).toThrow()
      const late = join(directory, 'new.txt')
      writeFileSync(late, 'synthetic-guarded-text')
      expect(lease.args.join(' ')).not.toContain('new.txt')
      lease.close()
      writeFileSync(path, '命中')
    }
    const read = permit("Get-Content -LiteralPath 'src/例 😀.ts' -Encoding UTF8 -TotalCount 320")
    expect(read.args).toEqual(expect.arrayContaining(['--max-count', '320', '--', path]))
    expect(JSON.stringify(read)).not.toContain('命中')
    read.close()
    const range = permit("Get-Content -LiteralPath 'src/例 😀.ts' | Select-Object -Skip 0 -First 21")
    expect(range.powershell).toContain(' | Select-Object -Skip 0 -First 21')
    expect(range.transport).toBe('utf16-codes')
    range.close()
    const hash = permit("Get-FileHash -LiteralPath 'src/例 😀.ts'")
    expect(hash.powershell).toContain('.Hash')
    hash.close()
    expect(execute).not.toHaveBeenCalled()
  })
  it('rejects unsupported input, changes of scope, sensitive material and execution options', async () => {
    const { permit, path, root } = await fixture()
    for (const query of ['Get-Location | Out-File test', 'Get-Location;Get-Location', 'Get-Location\nGet-Location',
      'Get-Location > marker', 'Get-ChildItem -Name -Force', 'Get-ChildItem -Name ..', 'Get-ChildItem -Name outside',
      'Get-Content -LiteralPath .env', "Get-Content -LiteralPath 'ordinary.ts'", "Get-Content -LiteralPath 'binary.ts'",
      "Get-Content -LiteralPath 'alias.ts'", "Get-Content -LiteralPath 'outside/external.ts'", "Get-Content -LiteralPath '" + join(root, 'external.ts') + "'",
      "Get-Content -LiteralPath 'src/例 😀.ts' -Wait", "Get-Content -LiteralPath 'src/例 😀.ts' -TotalCount 0",
      "Get-Content -LiteralPath 'src/例 😀.ts' -TotalCount 1 | Select-Object -Skip 0 -First 3",
      "Get-Content -LiteralPath 'src/例 😀.ts' | Select-Object -Skip -1 -First 1",
      "Get-Content -LiteralPath 'src/例 😀.ts' | Select-Object -Skip 0 -First 1 | Out-File bad",
      'Get-Location | Select-Object -Skip 0 -First 1', 'rg --files | Select-Object -Skip 0 -First 1',
      'Get-Content -LiteralPath \\\\server\\project\\file', 'Get-Content -LiteralPath file:stream', 'Get-Content -LiteralPath env:Path',
      'Set-Content -LiteralPath src/example.ts -Value x', 'curl https://example.invalid', 'powershell -Command Get-Location',
      'rg --files --hidden', 'rg --files -g ../*', 'rg -n -F --pre', "rg -n -F 'synthetic-guarded-text' src",
      "rg -n -F 'a\"b' src", "rg -n -F 'a’b' src", 'rg -n -F "$(Get-Location)"', 'rg --files && echo bad'])
      expect(() => permit(query), query).toThrow()
    writeFileSync(path, 'still unlocked')
  })
  it('W08 W10 includes long authorized paths in the pinned file set without admitting aliases or protected files', async () => {
    const { permit, root, directory } = await fixture()
    const deep = join(directory, 'src', 'deep'.repeat(25), 'branch'.repeat(18))
    mkdirSync(deep, { recursive: true })
    const file = join(deep, 'selected.md')
    expect(file.length).toBeGreaterThan(260)
    writeFileSync(file, 'checked')
    writeFileSync(join(deep, 'private.md'), 'synthetic-guarded-text')
    linkSync(join(root, 'external.ts'), join(deep, 'alias.md'))
    const lease = permit("rg --files -g '*.md' src")
    try {
      expect(lease.args.slice(lease.args.indexOf('--') + 1)).toEqual([file.replaceAll('\\', '/')])
      expect(() => writeFileSync(file, 'blocked')).toThrow()
    } finally { lease.close() }
    writeFileSync(file, 'released')
  })
  it('distinguishes an unverified empty selection from excessive scope and releases all pins', async () => {
    const { permit, directory } = await fixture()
    expect(() => permit("rg --files -g '*.none' .")).toThrow('不能据此判断整个目录为空')
    const first = join(directory, 'src', '000' + 'a'.repeat(115) + '.md')
    for (let i = 0; i < 180; i++)
      writeFileSync(join(directory, 'src', String(i).padStart(3, '0') + 'a'.repeat(115) + '.md'), 'line')
    expect(() => permit('rg --files src')).toThrow('缩小目录或文件匹配范围')
    writeFileSync(first, 'unlocked')
    permit("rg --files -g '*.ts' src").close()
  }, 20000)
  it('rechecks the grant before releasing a result and drops pins on abort or revocation', async () => {
    const { controller, route, permit, path, config, session, project, store } = await fixture()
    const query = "Get-Content -LiteralPath 'src/例 😀.ts'"
    const revoked = permit(query)
    route.session!.permission_mode = 'full'
    expect(() => revoked.close()).toThrow()
    writeFileSync(path, 'unlocked')
    route.session!.permission_mode = 'ask'
    const switched = permit(query)
    vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '0')
    expect(() => switched.close()).toThrow()
    vi.unstubAllEnvs()
    config.prompt_purpose = 'result'
    expect(() => permit(query)).toThrow()
    config.prompt_purpose = 'plan'
    const pending = permit(query)
    const current = store.cluster.projects.get(project.project_id)!
    store.cluster.projects.save({ ...current, working_directory: join(session.directory, 'src') })
    expect(() => pending.close()).toThrow()
    store.cluster.projects.save(current)
    const aborted = permit(query)
    controller.abort()
    writeFileSync(path, 'unlocked')
    expect(() => aborted.close()).toThrow()
    expect(() => permit(query)).toThrow()
  })
})
