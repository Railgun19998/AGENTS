/** Independent review. All project data is synthetic. No provider account or production service. */
import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { bindProjectCompatibility, routeInvestigation } from '../src/cluster/investigation-routing.ts'
import { inspectionReasoner } from '../src/cluster/master-readonly.ts'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import { agyPlanningReads } from '../src/executor/adapters/agy-planning-read.ts'
import { claudePlanningRead } from '../src/executor/adapters/claude-planning-read.ts'
import { codexCalls, codexTools } from '../src/executor/adapters/codex-tools.ts'
import { readRange } from '../src/executor/adapters/file-read-tools.ts'
import { nativeRuleIdentity, type NativeSession } from '../src/executor/adapters/native-session.ts'
import { clusterHost } from './fixtures/cluster.ts'

const clean: (() => void)[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const stop of clean.splice(0).reverse()) stop()
})
const actions = ['project_list', 'project_find', 'project_search', 'project_read']
const cli = ['antigravity_cli', 'codex_app_server', 'claude_cli'] as const
const api = ['provider_api', 'local_api', 'local_api_00000000-0000-4000-8000-000000000001'] as const
const read = { path: 'src/doc.ts', start_line: 1, lines: 200 }
const secret = 'synthetic-forbidden-value'
function fixture(runtime: (typeof cli)[number] | (typeof api)[number]) {
  mkdirSync(resolve('.cache'), { recursive: true })
  const root = mkdtempSync(resolve('.cache/independent-review-')), directory = join(root, 'approved')
  const abort = new AbortController(), signal = abort.signal
  clean.push(() => { abort.abort(); rmSync(root, { recursive: true, force: true }) })
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '1')
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', '[]')
  const path = join(directory, read.path)
  mkdirSync(join(directory, 'src'), { recursive: true })
  writeFileSync(path, 'evidence')
  writeFileSync(join(root, 'outside.txt'), 'outside')
  linkSync(join(root, 'outside.txt'), join(directory, 'alias.txt'))
  writeFileSync(join(directory, 'blocked.txt'), 'p'.repeat(262139) + secret)
  const config: ReasoningConfiguration = {
    prompt_purpose: 'plan', runtime: { model: 'same', path: '', version: 1, api_key_env: '' },
    agent: { runtime, id: 'orchestrator', name: 'review', role: 'orchestrator', model: 'same', description: '',
      enabled: true, version: 1, skills: [], prompts: [], agent_md: '' },
  }
  const session: NativeSession = { directory, read_only: true, purpose: 'master_readonly', no_subagents: true,
    permission_mode: 'ask', network_access: false, assertWork: () => signal.throwIfAborted(), event: vi.fn(),
    request: async () => ({ decision: 'decline' }) }
  const probe = new PlanningProbe(directory, session.assertWork!, signal, [secret])
  return { config, root, directory, path, abort, signal, session, probe,
    route: routeInvestigation(true, config, session, probe) }
}

it.each(cli)('rejects legacy file actions and stale declarations across isolated scopes for %s', async runtime => {
  const { config, directory, session, probe, route } = fixture(runtime)
  const calls = vi.spyOn(probe, 'execute')
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify([runtime + ':same']))
  const conda = { kind: 'conda', executable: process.execPath, prefix: directory } as const
  const docker = { kind: 'docker', executable: 'unused', container_id: 'fixture', directory: '/project' } as const
  for (const environment of [undefined, conda, docker]) {
    const active = routeInvestigation(true, config, { ...session, environment, resumed_thread: 'old' }, probe)
    const bundle = active.session!.investigation_tools!
    if (environment === docker) expect(active.capabilities.native_project_tools).toBeUndefined()
    expect(active.schemas).toEqual([])
    for (const name of actions) {
      expect(active.permits(name)).toBe(false)
      expect(bundle.definitions.some(tool => tool.name === name)).toBe(false)
      expect(await bundle.execute(name, read)).toEqual({ error: 'investigation_denied' })
      expect(await bundle.child().execute(name, read)).toEqual({ error: 'investigation_denied' })
    }
  }
  vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '0')
  const disabled = routeInvestigation(true, config, session, probe)
  expect(disabled.capabilities.project_files_available).toBe(false)
  expect(nativeRuleIdentity(config, disabled.session)).not.toEqual(nativeRuleIdentity(config, route.session))
  expect(() => route.session!.investigation_tools!.assertScope!()).toThrow()
  vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '1')
  const undeclared = routeInvestigation(undefined, config, route.session, probe)
  expect(undeclared.capabilities.project_files_available).toBe(false)
  expect(undeclared.session!.investigation_tools).toBeUndefined()
  expect(undeclared.session!.investigation_policy).toBeTypeOf('string')
  const empty = routeInvestigation([], config, undeclared.session, probe)
  expect(empty.session!.investigation_tools!.definitions).toEqual([])
  expect(empty.capabilities.project_files_available).toBe(false)
  expect(nativeRuleIdentity(config, empty.session)).not.toEqual(nativeRuleIdentity(config, undeclared.session))
  expect(calls).not.toHaveBeenCalled()
})

it.each(cli)('stops submitted file actions in task, meeting and consultation envelopes for %s', async runtime => {
  const { config, session, probe, signal } = fixture(runtime)
  const execute = vi.spyOn(probe, 'execute')
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify([runtime + ':same']))
  for (const prompt_purpose of ['task_message', 'meeting', 'consultation'] as const) {
    for (const action of actions) {
      const response = action === 'project_read' ? { ...read, action }
        : action === 'project_list' ? { action, path: '.' } : { action, path: '.', query: 'doc' }
      const run = vi.fn(async () => ({ output: { response }, thread_id: 'mock', turn_id: 'mock' }))
      const adapter = inspectionReasoner({ run, capabilities: { steer: 'unknown', intermediate: 'unknown',
        attribution: 'unknown', streaming: false, investigation: true } }, probe, undefined)
      await expect(adapter.run('orchestrator', '{}', { type: 'object' }, signal, { ...config, prompt_purpose }, session))
        .rejects.toThrow('本轮未授权宿主文件动作')
      expect(run).toHaveBeenCalledTimes(1)
    }
  }
  expect(execute).not.toHaveBeenCalled()
})

it('rejects both a saved Codex declaration and a dynamic request absent from this turn', () => {
  const { route, signal } = fixture('codex_app_server')
  const session = route.session!, investigation = session.investigation_tools!
  const calls = codexCalls(codexTools(session))
  for (const tool of actions) {
    const definitions = [{ name: tool, description: 'old', parameters: {} }]
    expect(() => codexTools({ ...session, investigation_tools: { ...investigation, definitions } })).toThrow()
    expect(() => calls.call({ tool, arguments: read, callId: tool }, { parent: 'p', session, signal })).toThrow()
  }
  expect(calls.pending).toBe(0)
})

const windows = it.runIf(process.platform === 'win32')
windows('limits Claude to the subset declared by this transport', () => {
  const { config, session, probe, signal } = fixture('claude_cli')
  const route = routeInvestigation(['project_read'], config, session, probe)
  const policy = claudePlanningRead(route.session!, signal)
  expect(route.capabilities.native_project_tools).toEqual(['Read'])
  expect(policy?.tools).toEqual(['Read'])
})

windows('rejects a Claude Glob starting outside the approved project even if its target is approved', async () => {
  const { root, route, signal } = fixture('claude_cli')
  const policy = claudePlanningRead(route.session!, signal)!
  const input = { path: root, pattern: 'approved/src/doc.ts' }
  try {
    policy.observe({ type: 'assistant', session_id: 't', message: { content: [{ type: 'tool_use', name: 'Glob', id: 'g', input }] } }, 't')
    expect(await policy.decide('id', { tool_name: 'Glob', tool_use_id: 'g', input })).toMatchObject({ behavior: 'deny' })
  } finally { policy.close() }
})

windows('keeps AGY denied paths and unverifiable terminal output out of received evidence', () => {
  const { directory, route, signal, path, root } = fixture('antigravity_cli')
  const policy = agyPlanningReads(route.session!, signal)!
  try {
    for (const Path of [join(directory, 'blocked.txt'), join(directory, 'alias.txt'), join(root, 'outside.txt'), path]) {
      const tool = { toolCallId: crypto.randomUUID(), name: 'read_file', kind: 'read', status: 'pending',
        sessionUpdate: 'tool_call', rawInput: { Path, StartLine: 1, EndLine: 1 } }
      policy.frame(tool)
      expect(policy.permit(tool)).toBe(Path === path)
      if (Path === path) expect(() => writeFileSync(path, 'changed')).toThrow()
      const completed = policy.frame({ ...tool, sessionUpdate: 'tool_call_update',
        ...(Path === path ? { status: 'completed', rawOutput: 'unrelated-text' } : { status: 'failed' }) })
      expect(completed).toBeFalsy()
    }
    expect(policy.complete()).toBe(true)
    expect(route.session!.investigation_tools!.receipts!()).toEqual([])
    writeFileSync(path, 'released')
  } finally { policy.close() }
})

it.each(api)('binds %s compatibility to its own configuration, project owner and grant', async runtime => {
  const { config, directory, session, probe, route, signal } = fixture(runtime)
  expect(route.session!.investigation_tools!.definitions.map(tool => tool.name).sort()).toEqual([...actions].sort())
  const host = clusterHost(), group = { project_id: 'fixture-project', owner: 'local-owner' }
  clean.push(() => host.close())
  const project = { ...host.store.cluster.projects.get(group.project_id)!, working_directory: directory }
  host.store.cluster.projects.save(project)
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify([runtime + ':same']))
  const compat = routeInvestigation(true, config, session, probe)
  expect(compat.session!.investigation_tools!.definitions).toEqual([])
  expect(actions.every(name => compat.permits(name))).toBe(true)
  await expect(route.session!.investigation_tools!.execute('project_read', read)).rejects.toThrow()
  const chat: NativeSession = { ...session, purpose: undefined }
  const bind = (owner: string) => bindProjectCompatibility(host.store, { ...group, owner }, chat, config, signal, [secret])
  bind('wrong-owner')
  expect(chat.compatibility_read).toBeUndefined()
  bind(group.owner)
  const current = chat.compatibility_read!
  expect(await current.execute('project_read', read)).toMatchObject({ content: 'evidence' })
  for (const path of ['blocked.txt', 'alias.txt', '../outside.txt']) {
    expect(await current.execute('project_read', { ...read, path })).toMatchObject({ error: 'project_probe_denied' })
  }
  const work: NativeSession = { ...chat, formal_worker: true }
  bindProjectCompatibility(host.store, group, work, config, signal, [secret])
  expect(work.compatibility_read).toBeUndefined()
  let approved = true
  bindProjectCompatibility(host.store, group, work, config, signal, [secret], () => {
    if (!approved) throw new Error('work authorization revoked')
  })
  expect(await work.compatibility_read!.execute('project_read', read)).toMatchObject({ content: 'evidence' })
  approved = false
  await expect(work.compatibility_read!.execute('project_read', read)).rejects.toThrow('work authorization revoked')
  for (const runtime of cli) {
    vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify([runtime + ':same']))
    const stale = { ...chat }
    bindProjectCompatibility(host.store, group, stale, { ...config, agent: { ...config.agent, runtime } }, signal, [secret])
    expect(stale.compatibility_read).toBeUndefined()
  }
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify([runtime + ':same']))
  host.store.cluster.projects.save({ ...project, working_directory: join(directory, 'src') })
  await expect(current.execute('project_read', read)).rejects.toThrow()
})

it('reassembles independent line and byte pages with BOM, mixed EOLs, astral boundaries and a changed tail', async () => {
  const { route, path, signal } = fixture('provider_api')
  const tools = route.session!.investigation_tools!
  const original = '\ufeff' + 'a'.repeat(7998) + '\r\n' + '🌙中'.repeat(340000) + '\n' +
    Array.from({ length: 1025 }, (_, i) => i + '行' + (i % 2 ? '\n' : '\r\n')).join('') + '终点\r\n'
  const digest = (text: string) => createHash('sha256').update(text).digest('hex')
  const sha256 = digest(original)
  writeFileSync(path, original)
  let assembled = '', args = read, pages = 0
  do {
    const result = await tools.execute('project_read', args, 'owner')
    expect(result.sha256).toBe(sha256)
    expect(result.content).toBeTypeOf('string')
    assembled += result.content
    tools.confirm!('owner')
    expect(++pages).toBeLessThan(200)
    if (!result.truncated) break
    expect(result.next_range).toMatchObject({ sha256 })
    args = { ...read, ...(result.next_range as object) }
  } while (true)
  expect(pages).toBeGreaterThan(128)
  expect(digest(assembled)).toBe(sha256)
  expect(JSON.stringify(tools.receipts!())).not.toContain('终点')
  expect(await tools.execute('project_read', args, 'owner')).toMatchObject({ confirmed_range: true })
  for (const page of [await tools.execute('project_read', { ...args, revalidate: true }, 'owner'),
    await tools.child().execute('project_read', args, 'owner')]) expect(page.content).toContain('终点')
  let raw = '', count = 0, version: string | undefined
  do {
    const result = await readRange(path, { byte_offset: Buffer.byteLength(raw), byte_length: 65537, version }, signal)
    expect(result.version).toBe(version ??= result.version)
    raw += result.text
    expect(++count).toBeLessThan(100)
    if (result.complete) break
    expect(result.next_byte_offset).toBe(Buffer.byteLength(raw))
  } while (true)
  expect(digest(raw)).toBe(sha256)
  writeFileSync(path, 'replacement')
  await expect(readRange(path, { byte_offset: 1, version }, signal)).rejects.toThrow('project_version_changed')
  expect(await tools.execute('project_read', args, 'owner')).toMatchObject({ error: 'project_version_changed' })
}, 15000)

it('binds continuation cursors to the request and recipient and accounts for each hit once', async () => {
  const { directory, route } = fixture('local_api')
  const tools = route.session!.investigation_tools!
  const names = Array.from({ length: 123 }, (_, i) => 'src/file-' + (1000 + i) + '.ts')
  for (const name of names) writeFileSync(join(directory, name), '前\r\nneedle\n后')
  for (const [action, args] of [['project_list', { path: 'src' }], ['project_find', { path: '.', query: 'file-' }],
    ['project_search', { path: '.', query: 'needle' }]] as const) {
    const received: string[] = []
    let result = await tools.execute(action, args, 'one')
    expect(result.truncated).toBe(true)
    do {
      const items = (result.entries ?? result.matches) as { path: string; line?: number }[]
      for (const item of items) {
        if (action === 'project_search') expect(item.line).toBe(2)
        received.push(item.path)
      }
      if (!result.truncated) break
      expect(result.remaining).toBeDefined()
      const next = { ...args, cursor: result.next_cursor }
      const invalid = { error: 'project_cursor_invalid' }
      expect(await tools.execute(action, next, 'two')).toMatchObject(invalid)
      expect(await tools.child().execute(action, next, 'one')).toMatchObject(invalid)
      result = await tools.execute(action, next, 'one')
      expect(await tools.execute(action, next, 'one')).toMatchObject(invalid)
    } while (true)
    expect(received.sort()).toEqual((action === 'project_list' ? [...names, read.path] : [...names]).sort())
  }
}, 15000)
