/** Exercise the actual admission, direct editing and authorization using scripted model turns. */
import { existsSync, mkdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { Conversations } from '../src/cluster/conversations.ts'
import { executionTeam, formalPlan } from '../src/cluster/formal-plan.ts'
import { RUNTIME_IDS, type RuntimeId } from '../src/cluster/model.ts'
import { RuntimeSecrets } from '../src/cluster/runtime-secrets.ts'
import { resourcesFor } from '../src/cluster/resource-coordinator.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import { bindDirectFiles } from '../src/executor/adapters/direct-files.ts'
import { callHost, hostDefinitions } from '../src/executor/adapters/host-tools.ts'
import { agyTools } from '../src/executor/adapters/agy-tool-policy.ts'
import { observeFileChanges } from '../src/cluster/file-changes.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})
const project_id = 'delivery-project'
const owner = 'local-owner'
const answer = (output: unknown) => ({ output, thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID() })
function fixture(runtime: RuntimeId) {
  vi.stubEnv('CLUSTER_HOST_TOOLS', '1')
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', '[]')
  vi.spyOn(RuntimeSecrets.prototype, 'read').mockReturnValue(undefined)
  const h = deliveryHost({ run: async () => { throw new Error('unexpected dispatch') } }, undefined, true)
  cleanup.push(() => h.close())
  const cfg = h.settings.read()
  cfg.agents.find(agent => agent.id === 'orchestrator')!.runtime = runtime
  cfg.runtimes[runtime] = { version: 1, path: '', model: 'fixture', api_key_env: '' }
  h.store.set('cluster-configuration', cfg)
  const chats = new Conversations(h.store, h.effects, h.engine)
  const rootFile = join(h.directory, 'sample.txt')
  writeFileSync(rootFile, 'original')
  const run = async (adapter: Reasoner, permission_mode: 'ask' | 'auto' | 'full' = 'auto', text = '亲自修改项目', network_access?: boolean) => {
    const { conversation, sent_message_id } = chats.start({ text, project_id, permission_mode, network_access }, deliveryIdentity())
    expect(chats.resourceReady(conversation.id, sent_message_id!, runtime)).toBe(true)
    await chats.run(conversation.id, sent_message_id!, () => adapter, h.settings, new AbortController().signal)
    return chats.page(conversation.id, owner)
  }
  return { ...h, chats, rootFile, run }
}
it.each(RUNTIME_IDS)('%s: coordination does not allocate a development copy or attach a partial change card', async runtime => {
  const h = fixture(runtime)
  const page = await h.run({ async run(_role, _text, _schema, _signal, _config, session) {
    expect(session?.read_only).toBe(true)
    expect(session?.network_access).toBe(true)
    expect(session?.resourcePaths).toEqual([])
    expect(session?.directory).toBe(h.directory)
    expect(session?.isolated_workspace).toBeUndefined()
    await expect(session!.resource!({ kind: 'write', callId: 'denied', paths: ['sample.txt'], phase: 'acquire', full: false })).rejects.toThrow()
    expect(resourcesFor(h.store).view(owner).filter(row => row.state === 'active')).toHaveLength(0)
    return answer({ response: { title: '协调', reply: '已了解。' } })
  } }, 'full', '只讨论，不执行')
  expect(page.messages[0]).toMatchObject({ state: 'replied', reply: '已了解。' })
  expect(page.messages[0]?.file_changes_ref).toBeUndefined()
  expect(h.store.keys('workspace:')).toHaveLength(0)
})

it.each(RUNTIME_IDS)('%s: explicit host action releases read tools and writes only to the leased original', async runtime => {
  const h = fixture(runtime)
  const sessions: NativeSession[] = []
  const page = await h.run({
    capabilities: { text: true, host_tools: true, steer: 'unsupported', attribution: 'native', intermediate: 'native', streaming: false },
    async run(_role, input, _schema, _signal, _config, session) {
      sessions.push(session!)
      const tool = session!.host_tools!.definitions.find(t => t.name === 'agents_request_workspace')
      if (sessions.length === 1) {
        expect(JSON.parse(input).instruction).toContain(tool!.name)
        expect(h.store.keys('workspace:')).toHaveLength(0)
        const ask = (id: string) => session!.host_tools!.execute(tool!.name, {}, id, 'thread')
        expect(await ask('one')).toMatchObject({ state: 'submitted' })
        expect(await ask('one')).toMatchObject({ state: 'submitted' })
        expect(await ask('two')).toMatchObject({ state: 'failed' })
        return answer('准备开始修改。')
      }
      expect(sessions[0]!.assertWork).toThrow()
      await expect(sessions[0]!.request('item/tool/requestUserInput', {})).rejects.toThrow('已结束')
      expect(tool).toBeUndefined()
      expect(session!.direct_workspace).toBe(true)
      expect(session!.read_only).toBe(false)
      expect(session!.permission_mode).toBe('full')
      expect(session!.directory).toBe(h.directory)
      expect(JSON.parse(input).working_directory).toBe(session!.directory)
      const target = join(session!.directory, 'sample.txt')
      expect(readFileSync(target, 'utf8')).toBe('original')
      session!.event('item/started', { item: { type: 'fileChange', changes: [{ path: 'sample.txt' }] } })
      writeFileSync(target, 'edited')
      expect(readFileSync(h.rootFile, 'utf8')).toBe('edited')
      return answer('修改完成。')
    },
  }, 'full')
  expect(page.messages[0], page.messages[0]?.error).toMatchObject({ state: 'replied', reply: '修改完成。' })
  expect(sessions).toHaveLength(2)
  expect(readFileSync(h.rootFile, 'utf8')).toBe('edited')
  expect(existsSync(sessions[1]!.directory)).toBe(true)
  expect(sessions[1]!.isolated_workspace).toBeUndefined()
  expect(h.store.keys('workspace:')).toHaveLength(0)
  expect(h.store.keys('workspace-integration:')).toHaveLength(0)
  expect(page.messages[0]?.file_changes_ref).toBeTruthy()
  expect(resourcesFor(h.store).view(owner).filter(row => row.state !== 'released')).toHaveLength(0)
})

it('offline stays offline even when extra commands are selected for direct execution', async () => {
  const h = fixture('codex_app_server')
  const phases: boolean[] = []
  const page = await h.run({ async run(_role, _input, _schema, _signal, _config, session) {
    phases.push(session!.read_only)
    expect(session!.network_access).toBe(false)
    await expect(session!.request('item/commandExecution/requestApproval', { kind: 'fetch' })).resolves.toEqual({ decision: 'decline' })
    if (session!.read_only) return answer({ response: { action: 'request_workspace' } })
    expect(session!.permission_mode).toBe('full')
    expect(session!.direct_workspace).toBe(true)
    return answer({ response: { title: '离线执行', reply: '测试完成。' } })
  } }, 'full', '离线测试', false)
  expect(page.messages[0]).toMatchObject({ state: 'replied' })
  expect(phases).toEqual([true, false])
})

it.each(['Codex', 'AGY'] as const)('%s: scoped text edits retain host review, exact file limits and version checks beside unrelated large files', async agent => {
  const h = fixture(agent === 'AGY' ? 'antigravity_cli' : 'codex_app_server')
  const cache = join(h.directory, 'artifacts/p6/dev/android/s/avd/JfP6Dev35.avd')
  mkdirSync(cache, { recursive: true })
  for (const [name, size] of [['cache.img', 66], ['data.img', 513]] as const) {
    writeFileSync(join(cache, name), '')
    truncateSync(join(cache, name), size * 1024 * 1024)
  }
  const target = 'sample.txt'
  const page = await h.run({ async run(_role, _input, _schema, signal, _config, session) {
    if (session!.read_only) return answer({ response: { action: 'request_workspace', workspace_inputs: [target, 'new/file.txt'] } })
    const worker = { ...session!, formal_worker: true as const }
    const native = bindDirectFiles(worker, signal, agent)
    expect(native.read_only).toBe(true)
    expect(native.directory).toBe(h.directory)
    expect(hostDefinitions(native).map(t => t.name)).toEqual(['agents_read_text', 'agents_write_text', 'agents_edit_text'])
    expect(() => hostDefinitions({ ...native })).toThrow()
    if (agent === 'AGY') expect(agyTools(native)).not.toContain('run_command')
    const call = (tool: string, args: Record<string, unknown>) => callHost(native, 'agents_' + tool + '_text', args, crypto.randomUUID(), 'thread')
    expect(await call('write', { file_path: 'new/sibling.txt', content: 'denied' })).toEqual({ error: 'resource_scope' })
    expect(await call('write', { file_path: target, content: 'stale' })).toEqual({ error: 'project_version_required' })
    expect(await call('read', { file_path: target })).toMatchObject({ text: 'original' })
    writeFileSync(h.rootFile, 'newer')
    expect(await call('edit', { file_path: target, old_string: 'original', new_string: 'edited' })).toEqual({ error: 'project_version_changed' })
    expect(readFileSync(h.rootFile, 'utf8')).toBe('newer')
    expect(await call('read', { file_path: target })).toMatchObject({ text: 'newer' })
    expect(await call('edit', { file_path: target, old_string: 'newer', new_string: 'edited' })).toMatchObject({ replacements: 1 })
    expect(await call('write', { file_path: 'new/file.txt', content: 'new' })).toMatchObject({ bytes: 3 })
    const denied = bindDirectFiles({ ...worker, request: async () => ({ decision: 'decline' }) }, signal, agent)
    expect(await callHost(denied, 'agents_write_text', { file_path: target, content: 'denied' }, 'deny', 'thread')).toMatchObject({ error: 'permission_denied' })
    return answer({ response: { title: '开发', reply: '完成' } })
  } })
  expect(page.messages[0], page.messages[0]?.error).toMatchObject({ state: 'replied' })
  expect(readFileSync(h.rootFile, 'utf8')).toBe('edited')
  expect(readFileSync(join(h.directory, 'new/file.txt'), 'utf8')).toBe('new')
  expect(existsSync(join(h.directory, 'new/sibling.txt'))).toBe(false)
  expect(statSync(join(cache, 'cache.img')).size).toBe(69206016)
  expect(h.store.keys('workspace:')).toHaveLength(0)
  expect(existsSync(join(h.directory, '.git'))).toBe(false)
})

it('observes actual direct verification targets without collecting unrelated project files', () => {
  const h = fixture('codex_app_server')
  const { conversation } = h.chats.start({ text: '观察', project_id }, deliveryIdentity())
  const observation = observeFileChanges(h.store, conversation.id, owner,
    { directory: h.directory, direct_workspace: true, resourcePaths: [], observedPaths: ['sample.txt'] }, new Set(), true)
  writeFileSync(join(h.directory, 'cache.img'), 'unrelated')
  writeFileSync(h.rootFile, 'verified source changed')
  expect(observation.finish()).toMatchObject({ partial: false, files: [{ path: 'sample.txt', kind: 'modified' }] })
})

it('does not offer a writable native AGY session when the user requires offline tools', async () => {
  const h = fixture('antigravity_cli')
  const page = await h.run({ async run(_role, input, schema, _signal, _config, session) {
    expect(JSON.parse(input).collaboration_capabilities.request_workspace.available).toBe(false)
    expect(JSON.stringify(schema)).not.toContain('request_workspace')
    expect(session?.read_only).toBe(true)
    return answer({ response: { title: '离线', reply: '已阅读。' } })
  } }, 'auto', '离线检查', false)
  expect(page.messages[0]).toMatchObject({ state: 'replied' })
  expect(h.store.keys('workspace:')).toHaveLength(0)
})

it('does not turn a pending read into a write after a new input', async () => {
  const h = fixture('codex_app_server')
  const { conversation, sent_message_id } = h.chats.start({ text: '修改', project_id }, deliveryIdentity())
  const run = vi.fn<Reasoner['run']>(async () => {
    h.chats.send(conversation.id, { text: '先别动', delivery: 'queue' }, deliveryIdentity())
    return answer({ response: { action: 'request_workspace' } })
  })
  await h.chats.run(conversation.id, sent_message_id!, () => ({ run }), h.settings, new AbortController().signal)
  expect(run).toHaveBeenCalledTimes(1)
  expect(h.chats.page(conversation.id, owner).messages[0]?.state).toBe('failed')
  expect(h.store.keys('workspace:')).toHaveLength(0)
})

it('does not recreate missing project directories during read-only intake', async () => {
  const h = fixture('codex_app_server')
  const missing = join(h.directory, 'absent', 'project')
  h.store.cluster.projects.save({ ...h.store.cluster.projects.get(project_id)!, working_directory: missing })
  const run = vi.fn<Reasoner['run']>()
  const page = await h.run({ run })
  expect(run).not.toHaveBeenCalled()
  expect(page.messages[0]?.state).toBe('failed')
  expect(existsSync(join(h.directory, 'absent'))).toBe(false)
})

it('rechecks the project authorization before claiming completion and never writes to the replacement', async () => {
  const h = fixture('codex_app_server')
  const moved = join(h.directory, 'other')
  mkdirSync(moved)
  const page = await h.run({ async run(_role, _input, _schema, _signal, _config, session) {
    if (session!.read_only) return answer({ response: { action: 'request_workspace' } })
    writeFileSync(join(session!.directory, 'sample.txt'), 'draft')
    h.store.cluster.projects.save({ ...h.store.cluster.projects.get(project_id)!, working_directory: moved })
    return answer({ response: { title: '完成', reply: '已保存。' } })
  } })
  expect(page.messages[0]?.state).toBe('failed')
  expect(readFileSync(h.rootFile, 'utf8')).toBe('draft')
  expect(existsSync(join(moved, 'sample.txt'))).toBe(false)
})

it('a legacy request can open only one phase and failed direct edits are never replayed or rolled back', async () => {
  const h = fixture('codex_app_server')
  let calls = 0
  const page = await h.run({ async run(_role, _input, _schema, _signal, _config, session) {
    if (calls++) writeFileSync(join(session!.directory, 'sample.txt'), 'retain')
    return answer({ response: { action: 'request_workspace' } })
  } }, 'ask')
  expect(calls).toBe(2)
  expect(page.messages[0]?.state).toBe('failed')
  expect(readFileSync(h.rootFile, 'utf8')).toBe('retain')
})

it('a team request does not assign a copy to the coordinating master', async () => {
  const h = fixture('antigravity_cli')
  const page = await h.run({ async run() { return answer({ response: { action: 'request_team' } }) } }, 'auto', '组织团队开发')
  expect(page.conversation.task_id).toBeTruthy()
  expect(h.store.keys('workspace:')).toHaveLength(0)
  expect(h.store.cluster.groups.get(page.conversation.task_id!)?.planning?.kind).toBe('plan')
})

it('only an explicit developer step can name the master, with a serial plan and another reviewer', () => {
  const h = fixture('codex_app_server')
  const member = { id: 'build', role: 'orchestrator', agent_id: 'orchestrator', title: '制作', acceptance: '按要求输出',
    depends_on: [], references: [], reuse_artifact_ids: [], input_files: [], output_files: ['sample.txt'], write_paths: ['sample.txt'] }
  const reviewer = { ...member, role: 'verifier', agent_id: 'verifier', id: 'check', depends_on: ['build'],
    input_files: [{ path: 'sample.txt', from_step: 'build' }], output_files: [], write_paths: [] }
  const plan = { title: '总控亲自实现', goal: '存入文件', constraints: [], deliverables: ['文件'], approach: '修改后核对',
    steps: [member, reviewer], execution: { runtime: 'agent_profiles', working_directory: h.directory, network_access: true,
      tools: ['native'], external_data: '仅项目资料', max_workers: 1 } }
  expect(executionTeam(h.settings, true).some(member => member.id === 'orchestrator')).toBe(true)
  expect(formalPlan(plan, h.settings, new Set(), h.directory).execution?.workspace_mode).toBeUndefined()
  expect(() => formalPlan({ ...plan, steps: [{ ...member, agent_id: undefined }, reviewer] }, h.settings, new Set(), h.directory)).toThrow('总控')
})
