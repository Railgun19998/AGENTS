/** Use only a fresh SQLite host and synthetic local repositories outside the developer checkout. */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Conversations } from '../src/cluster/conversations.ts'
import { canonical } from '../src/cluster/file-storage.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { RuntimeSecrets } from '../src/cluster/runtime-secrets.ts'
import { ClusterError, RUNTIME_IDS, type RuntimeId } from '../src/cluster/model.ts'
import { executionPolicy, projectWorktreeSetup } from '../src/cluster/workspace-git.ts'
import { GIT_APPROVAL_METHOD } from '../src/cluster/tool-names.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'

const project_id = 'delivery-project', owner = 'local-owner', name = 'agents_project_git'
const respond = (output: unknown) => ({ output, thread_id: 'controller', turn_id: crypto.randomUUID() })
const capabilities = { text: true, host_tools: true, steer: 'unsupported', attribution: 'native', intermediate: 'native', streaming: false } as const
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})
function git(dir: string, ...args: string[]) {
  const bin = process.platform === 'win32' ? resolve(process.env.ProgramFiles!, 'Git/cmd/git.exe') : '/usr/bin/git'
  const empty = process.platform === 'win32' ? 'NUL' : '/dev/null'
  return execFileSync(bin, ['--no-optional-locks', '-c', 'core.hooksPath=' + empty, '-c', 'user.name=fixture',
    '-c', 'user.email=fixture@invalid', ...args], { cwd: dir, encoding: 'utf8', windowsHide: true,
    env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '' } }).trim()
}
function fixture(runtime: RuntimeId = 'codex_app_server') {
  vi.stubEnv('CLUSTER_HOST_TOOLS', '1')
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', '[]')
  vi.spyOn(RuntimeSecrets.prototype, 'read').mockReturnValue(undefined)
  const area = resolve('../.cache/master-git')
  const h = deliveryHost({ async run() { throw new Error('unexpected dispatch') } }, undefined, true, area)
  cleanup.push(async () => {
    const home = dirname(h.filename)
    await h.close(true)
    if (dirname(home) !== area || !basename(home).startsWith('acceptance-')) throw new Error('unexpected synthetic directory')
    await rm(home, { recursive: true, force: true, maxRetries: 8 })
  })
  const cfg = h.settings.read()
  cfg.agents.find(agent => agent.id === 'orchestrator')!.runtime = runtime
  if (runtime !== 'codex_app_server') cfg.runtimes[runtime] = { version: 1, path: '', model: 'fixture', api_key_env: '' }
  h.store.set('cluster-configuration', cfg)
  const chats = new Conversations(h.store, h.effects, h.engine)
  const file = join(h.directory, 'fixture.txt')
  writeFileSync(file, 'original')
  writeFileSync(join(h.directory, '.env'), 'synthetic')
  const run = (adapter: Reasoner, permission_mode: 'ask' | 'auto' | 'full' = 'auto') => {
    const { conversation: { id }, sent_message_id } = chats.start({ text: '启用当前项目的工作树', project_id, permission_mode }, deliveryIdentity())
    const done = chats.run(id, sent_message_id!, () => adapter, h.settings, new AbortController().signal)
      .then(() => chats.page(id, owner).messages[0]!)
    return { id, done }
  }
  return { ...h, chats, file, run }
}

it.each(['issuing', 'completed'])('records an interrupted enable at %s without hiding confirmed operations', async phase => {
  const h = fixture()
  const save = h.store.set.bind(h.store)
  let injected = 0
  vi.spyOn(h.store, 'set').mockImplementation((key, value) => {
    save(key, value)
    const row = value as { operation?: string, phase?: string }
    if (key.startsWith('workspace-git:') && row.operation === 'initial' && row.phase === phase) {
      injected++
      throw new ClusterError(409, 'workspace_git_scope', 'synthetic interruption')
    }
  })
  const expected = phase === 'issuing' ? { state: 'unknown', code: 'git_unconfirmed', initialized: true }
    : { state: 'failed', code: 'git_partial', initialized: true, empty_commit: true }
  const { done } = h.run({ capabilities, async run(_role, _input, _schema, _signal, _config, session) {
    const execute = () => session!.host_tools!.execute(name, { operation: 'enable' }, 'same', 'thread')
    const receipt = await execute()
    expect(receipt).toMatchObject(expected)
    expect(await execute()).toEqual(receipt)
    return respond('保留现场。')
  } })
  const message = await done
  expect(message.state, message.error).toBe('replied')
  expect(injected).toBe(1)
  const receipts = h.store.keys('cluster-host-operation:').map(k => h.store.get(k))
  expect(receipts).toContainEqual(expect.objectContaining(expected))
  expect(executionPolicy(h.store, project_id)).toBeUndefined()
  expect(projectWorktreeSetup(h.store, project_id, owner).status.repository).toBe(phase === 'issuing' ? 'empty' : 'repository')
}, 20000)

it.each(RUNTIME_IDS)('%s exposes the exact bound tool, rejects extra arguments and leaves a status query read-only', async runtime => {
  const h = fixture(runtime)
  const { done } = h.run({ capabilities, async run(_role, input, _schema, _signal, _config, session) {
    const registered = session!.host_tools!
    expect(JSON.parse(input).project_git_capability.tool_name).toBe(runtime === 'claude_cli' ? 'mcp__agents_read__' + name : name)
    expect(registered.definitions.some(d => d.name === name)).toBe(true)
    expect(await registered.execute(name, { operation: 'enable', root: '..' }, 'wrong', 't')).toMatchObject({ code: 'invalid_arguments' })
    expect(await registered.execute(name, { operation: 'status' }, 'read', 't')).toMatchObject({ state: 'completed', repository: 'absent', worktree_enabled: false })
    return respond('状态已核对。')
  } }, 'ask')
  const message = await done
  expect(message.state, message.error).toBe('replied')
  expect(existsSync(join(h.directory, '.git'))).toBe(false)
})

it('uses a single owner card, creates an empty root commit and keeps solo edits direct', async () => {
  const h = fixture()
  const cache = join(h.directory, 'cache.img')
  writeFileSync(cache, '')
  truncateSync(cache, 66 * 1024 * 1024)
  let calls = 0
  const { id, done } = h.run({ capabilities, async run(_role, input, _schema, _signal, _config, session) {
    calls++
    const tools = session!.host_tools!
    if (calls === 1) {
      const execute = () => tools.execute(name, { operation: 'enable' }, 'one', 'thread')
      const receipt = await execute()
      expect(receipt).toMatchObject({ state: 'completed', initialized: true, empty_commit: true, worktree_enabled: true, decision_source: 'owner' })
      expect(await execute()).toEqual(receipt)
      expect(await tools.execute(name, { operation: 'enable' }, 'two', 'thread')).toMatchObject({ state: 'completed', worktree_enabled: true })
      expect(await tools.execute('agents_request_workspace', { workspace_inputs: ['fixture.txt'] }, 'work', 'thread')).toMatchObject({ state: 'submitted' })
      return respond('准备开发。')
    }
    expect(tools.definitions.some(d => d.name === name)).toBe(false)
    expect(JSON.parse(input).project_git_capability).toBeUndefined()
    expect(session!.direct_workspace).toBe(true)
    expect(session!.isolated_workspace).toBeUndefined()
    expect(session!.directory).toBe(h.directory)
    expect(session!.resourcePaths).toEqual(['fixture.txt'])
    expect(git(session!.directory, 'rev-parse', 'HEAD')).toBe(git(h.directory, 'rev-parse', 'HEAD'))
    expect(readFileSync(join(session!.directory, 'fixture.txt'), 'utf8')).toBe('original')
    await expect(session!.resource!({ phase: 'acquire', kind: 'write', paths: ['.env'], full: false, callId: 'denied-env' })).rejects.toThrow()
    await expect(session!.resource!({ phase: 'acquire', kind: 'write', paths: ['cache.img'], full: false, callId: 'denied-cache' })).rejects.toThrow()
    writeFileSync(join(session!.directory, 'fixture.txt'), 'updated')
    expect(readFileSync(h.file, 'utf8')).toBe('updated')
    return respond('完成。')
  } }, 'ask')
  const pending = () => h.chats.tools.state(id).requests[0]
  await vi.waitFor(() => expect(pending()?.method).toBe(GIT_APPROVAL_METHOD), { timeout: 9000 })
  expect(pending()!.params.reason).toContain('空基线')
  expect(existsSync(join(h.directory, '.git'))).toBe(false)
  h.chats.answerTool(id, pending()!.id, { decision: 'approve' }, deliveryIdentity())
  const message = await done
  expect(message.state, message.error).toBe('replied')
  expect(calls).toBe(2)
  expect(readFileSync(h.file, 'utf8')).toBe('updated')
  expect(statSync(cache).size).toBe(66 * 1024 * 1024)
  expect(git(h.directory, 'ls-tree', '-r', 'HEAD')).toBe('')
  expect(git(h.directory, 'ls-files', '--stage')).toBe('')
  expect(git(h.directory, 'remote')).toBe('')
  expect(git(h.directory, 'worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(2)
  expect(h.store.keys('workspace:')).toHaveLength(0)
  expect(h.chats.tools.state(id).requests).toHaveLength(1)
}, 45000)

it('rejects a stale preview and preserves an unborn index even for a hidden filename', async () => {
  const h = fixture()
  const init = projectWorktreeSetup(h.store, project_id, owner)
  const preview = init.preview()
  git(h.directory, 'init', '--quiet', '--template=', '--', '.')
  expect(() => init.enable('stale', preview.basis, () => {})).toThrow()
  git(h.directory, 'add', '--', '.env')
  const index = readFileSync(join(h.directory, '.git/index'))
  const empty = projectWorktreeSetup(h.store, project_id, owner)
  expect(empty.status.blocked).toContain('暂存')
  expect(() => empty.preview()).toThrow()
  expect(readFileSync(join(h.directory, '.git/index'))).toEqual(index)
  expect(executionPolicy(h.store, project_id)).toBeUndefined()
})

it('does not mistake an unborn branch with other refs for a fresh empty repository', async () => {
  const h = fixture()
  git(h.directory, 'init', '--quiet', '--template=', '--', '.')
  git(h.directory, 'commit', '--quiet', '--allow-empty', '-m', 'retained')
  git(h.directory, 'symbolic-ref', 'HEAD', 'refs/heads/new-root')
  const refs = git(h.directory, 'show-ref')
  const setup = projectWorktreeSetup(h.store, project_id, owner)
  expect(setup.status.blocked).toContain('其他引用')
  expect(() => setup.preview()).toThrow()
  expect(git(h.directory, 'show-ref')).toBe(refs)
  expect(git(h.directory, 'symbolic-ref', 'HEAD')).toBe('refs/heads/new-root')
  expect(executionPolicy(h.store, project_id)).toBeUndefined()
})

it('asks under auto mode before registering with a linked checkout’s external common directory', async () => {
  const h = fixture()
  git(h.directory, 'init', '--quiet', '--template=', '--', '.')
  git(h.directory, 'commit', '--quiet', '--allow-empty', '-m', 'linked')
  const root = join(dirname(h.directory), 'linked')
  git(h.directory, 'worktree', 'add', '--quiet', '--detach', '--no-checkout', '--', root, 'HEAD')
  h.store.cluster.projects.save({ ...h.store.cluster.projects.get(project_id)!, working_directory: root })
  const list = () => git(h.directory, 'worktree', 'list', '--porcelain')
  const before = list()
  const { id, done } = h.run({ capabilities, async run(_role, _raw, _schema, _signal, _config, session) {
    const result = await session!.host_tools!.execute(name, { operation: 'enable' }, 'one', 't')
    expect(result).toMatchObject({ state: 'failed', code: 'owner_rejected' })
    return respond('保留现状。')
  } }, 'auto')
  const pending = () => h.chats.tools.state(id).requests[0]
  await vi.waitFor(() => expect(pending()?.method).toBe(GIT_APPROVAL_METHOD), { timeout: 10000 })
  const params = pending()!.params
  h.chats.answerTool(id, pending()!.id, { decision: 'reject' }, deliveryIdentity())
  const after = await done
  expect(after.state, after.error).toBe('replied')
  expect(params).toMatchObject({ cwd: canonical(root), common_directory: canonical(join(h.directory, '.git')) })
  expect(list()).toBe(before)
  expect(executionPolicy(h.store, project_id)).toBeUndefined()
}, 20000)

it('never creates a nested repository when the project is already enclosed by a parent checkout', async () => {
  const h = fixture()
  git(dirname(h.directory), 'init', '--quiet', '--template=', '--', '.')
  const { done } = h.run({ capabilities, async run(_role, _raw, _schema, _signal, _config, session) {
    const result = await session!.host_tools!.execute(name, { operation: 'enable' }, 'one', 't')
    expect(result).toMatchObject({ state: 'failed', repository: 'enclosed', worktree_enabled: false })
    return respond('项目已由上级仓库管理。')
  } }, 'full')
  const after = await done
  expect(after.state, after.error).toBe('replied')
  expect(existsSync(join(h.directory, '.git'))).toBe(false)
  expect(executionPolicy(h.store, project_id)).toBeUndefined()
})

it('an obsolete approval cannot outlive a project permission change or transfer to a new input', async () => {
  const h = fixture()
  const { id, done } = h.run({ capabilities, async run(_role, _raw, _schema, _signal, _config, session) {
    expect(await session!.host_tools!.execute(name, { operation: 'enable' }, 'one', 't'))
      .toMatchObject({ state: 'failed', code: 'workspace_git_scope' })
    return respond('已停止操作。')
  } }, 'ask')
  const pending = () => h.chats.tools.state(id).requests[0]
  await vi.waitFor(() => expect(pending()?.method).toBe(GIT_APPROVAL_METHOD), { timeout: 9000 })
  h.store.cluster.projects.save({ ...h.store.cluster.projects.get(project_id)!, permission_mode: 'full', permission_version: 1 })
  expect(() => h.chats.answerTool(id, pending()!.id, { decision: 'approve' }, deliveryIdentity()))
    .toThrow(expect.objectContaining({ code: 'chat_request_expired' }))
  const after = await done
  expect(after.state, after.error).toBe('replied')
  expect(pending()?.state).toBe('cancelled')
  expect(existsSync(join(h.directory, '.git'))).toBe(false)
}, 16000)

it('legacy actions reuse the existing branch, staged and unstaged bytes without committing or pushing', async () => {
  const h = fixture()
  git(h.directory, 'init', '--quiet', '--template=', '--', '.')
  git(h.directory, 'add', '--', 'fixture.txt')
  git(h.directory, 'commit', '-m', 'fixture')
  writeFileSync(h.file, 'staged')
  git(h.directory, 'add', '--', 'fixture.txt')
  writeFileSync(h.file, 'working')
  const index = readFileSync(join(h.directory, '.git/index'))
  const head = git(h.directory, 'rev-parse', 'HEAD')
  const branch = git(h.directory, 'symbolic-ref', 'HEAD')
  let calls = 0
  const { done } = h.run({ async run(_role, raw, schema) {
    expect(JSON.stringify(schema)).toContain('project_git')
    if (++calls === 1) return respond({ response: { action: 'project_git', operation: 'enable' } })
    expect(JSON.parse(raw).project_git_results[0]).toMatchObject({ state: 'completed', initialized: false,
      empty_commit: false, decision_source: 'auto', head, worktree_enabled: true })
    return respond({ response: { title: '检查', reply: '已启用。' } })
  } })
  const message = await done
  expect(message.state, message.error).toBe('replied')
  expect(calls).toBe(2)
  expect(git(h.directory, 'rev-parse', 'HEAD')).toBe(head)
  expect(git(h.directory, 'symbolic-ref', 'HEAD')).toBe(branch)
  expect(readFileSync(join(h.directory, '.git/index'))).toEqual(index)
  expect(readFileSync(h.file, 'utf8')).toBe('working')
}, 30000)

it.each(['approve', 'reject', 'expire'] as const)('formal planning only changes the new envelope after a current owner decision (%s)', async decision => {
  const h = fixture()
  h.dispatcher.policy.workspacePolicy = 'host'
  const master: Reasoner = { capabilities, async run(_role, text, _schema, _signal, config, session) {
    expect(config!.prompt_purpose).toBe('plan')
    expect(JSON.parse(text).project_git_capability.tool_name).toBe(name)
    const receipt = await session!.host_tools!.execute(name, { operation: 'enable' }, 'git', 'thread')
    expect(receipt).toMatchObject(decision === 'approve' ? { worktree_enabled: true }
      : { state: 'failed', code: decision === 'expire' ? 'request_expired' : 'owner_rejected' })
    return respond({ response: { title: '开发与验证', steps: [
      { id: 'build', role: 'executor', title: '修改', acceptance: '生成成果', depends_on: [], write_paths: ['fixture.txt'] },
      { id: 'verify', role: 'verifier', title: '验收', acceptance: '核对结果', depends_on: ['build'], write_paths: [] }],
    execution: { runtime: 'agent_profiles', workspace_mode: 'isolated', working_directory: h.directory,
      tools: ['native'], external_data: '测试', max_workers: 1, network_access: false } } })
  } }
  const controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  cleanup.push(() => controller.closeAndDrain())
  const { task } = h.engine.submitTaskGoal({ project_id, goal: '开发本地项目', mode: 'plan', permission_mode: 'ask' }, deliveryIdentity())
  const current = () => h.engine.taskGroup(task.id, owner)
  controller.wake()
  await vi.waitFor(() => expect(current().native_requests?.[0]?.method, current().task.planning?.error).toBe(GIT_APPROVAL_METHOD), { timeout: 10000 })
  const pending = current().native_requests![0]!
  expect(existsSync(join(h.directory, '.git'))).toBe(false)
  if (decision === 'expire') {
    h.store.cluster.projects.save({ ...h.store.cluster.projects.get(project_id)!, permission_mode: 'auto', permission_version: 1 })
    expect(() => controller.questions.respond(task.id, pending.id,
      { decision: 'approve', expected_version: current().task.version }, deliveryIdentity()))
      .toThrow(expect.objectContaining({ code: 'request_expired' }))
    expect(current().events.filter(event => event.data.request_id === pending.id).map(event => event.type))
      .toEqual(['orchestrator.question_requested', 'orchestrator.question_expired'])
  } else controller.questions.respond(task.id, pending.id, { decision, expected_version: current().task.version }, deliveryIdentity())
  await vi.waitFor(() => expect(['completed', 'failed']).toContain(current().task.planning?.state), { timeout: 16000 })
  const saved = current()
  expect(saved.task.stage, saved.task.planning?.error).toBe('awaiting_plan_approval')
  expect(saved.envelope?.workspace_access).toBe('direct')
  expect(saved.grant).toBeUndefined()
  expect(existsSync(join(h.directory, '.git'))).toBe(decision === 'approve')
}, 40000)

it('task discussion can enable Git without silently rewriting the existing reviewed envelope', async () => {
  const h = fixture()
  h.dispatcher.policy.workspacePolicy = 'host'
  let requests = 0
  const master: Reasoner = { capabilities, async run(_role, raw, _schema, _signal, config, session) {
    if (config?.prompt_purpose === 'plan') return respond({ response: { title: '开发与验证', steps: [
      { id: 'build', role: 'executor', title: '修改', acceptance: '生成成果', depends_on: [], write_paths: ['fixture.txt'] },
      { id: 'verify', role: 'verifier', title: '验收', acceptance: '核对结果', depends_on: ['build'], write_paths: [] }],
    execution: { runtime: 'agent_profiles', workspace_mode: 'isolated', working_directory: h.directory,
      tools: ['native'], external_data: '测试', max_workers: 1, network_access: false } } })
    if (config?.prompt_purpose !== 'task_message') return respond('完成。')
    requests++
    expect(JSON.parse(raw).project_git_capability.tool_name).toBe(name)
    expect(await session!.host_tools!.execute(name, { operation: 'enable' }, 'one', 'discussion')).toMatchObject({
      state: 'completed', decision_source: 'full', worktree_enabled: true })
    return respond('已启用。')
  } }
  const controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  cleanup.push(() => controller.closeAndDrain())
  const { task } = h.engine.submitTaskGoal({ project_id, goal: '拟定开发计划', mode: 'plan', permission_mode: 'full' }, deliveryIdentity())
  const current = () => h.engine.taskGroup(task.id, owner)
  controller.wake()
  await vi.waitFor(() => expect(current().task.planning?.state).toBe('completed'), { timeout: 10000 })
  const before = current()
  expect(before.envelope?.workspace_access).toBe('direct')
  const message = controller.message(task.id, { text: '现在启用 Git 工作树。' }, deliveryIdentity())
  h.effects.start()
  await h.effects.idle()
  const after = current()
  expect(after.events.findLast(event => event.data.id === message.id)?.data).toMatchObject({ state: 'replied', reply: '已启用。' })
  expect(requests).toBe(1)
  expect(after.envelope).toEqual(before.envelope)
  expect(after.approvals).toEqual(before.approvals)
  expect(executionPolicy(h.store, project_id)).toBeTruthy()
}, 30000)

it.each(['paused discussion', 'paused revision', 'pause during review'])('binds Git approval to the task pause state (%s)', async scenario => {
  const h = fixture()
  h.store.cluster.projects.save({ ...h.store.cluster.projects.get(project_id)!, permission_mode: 'ask' })
  // This serial plan starts outside Git. Only the controller's approved tool may enable it.
  h.dispatcher.policy.workspacePolicy = 'host'
  const start = h.prepare()
  expect(existsSync(join(h.directory, '.git'))).toBe(false)
  const id = start.task.id, current = () => h.engine.taskGroup(id, owner)
  const pause = () => h.engine.pauseTaskExecution(id, { expected_version: current().task.version }, deliveryIdentity())
  const expires = scenario === 'pause during review'
  if (!expires) pause()
  let receipt: unknown
  const master: Reasoner = { capabilities, async run(_role, _input, _schema, _signal, config, session) {
    if (config?.prompt_purpose !== 'plan' && config?.prompt_purpose !== 'task_message') return respond('完成。')
    receipt = await session!.host_tools!.execute(name, { operation: 'enable' }, 'git', 'thread')
    return config.prompt_purpose === 'plan' ? respond({ response: { steps: [{ id: 'build', acceptance: '新增核对要求' }] } }) : respond('已处理。')
  } }
  const controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  cleanup.push(() => controller.closeAndDrain())
  if (scenario === 'paused discussion') {
    controller.message(id, { text: '启用 Git，保持暂停。' }, deliveryIdentity())
    h.effects.start()
  } else {
    h.engine.requestTaskPlan(id, { expected_version: current().task.version, feedback: '启用 Git 并修订核对要求。' }, deliveryIdentity())
    controller.wake()
  }
  await vi.waitFor(() => expect(current().native_requests?.[0]?.method, current().task.planning?.error).toBe(GIT_APPROVAL_METHOD), { timeout: 8000 })
  const pending = current().native_requests![0]!
  const version = current().task.version
  const approve = () => controller.questions.respond(id, pending.id, { decision: 'approve', expected_version: version }, deliveryIdentity())
  if (expires) {
    pause()
    expect(approve).toThrow(expect.objectContaining({ code: 'request_expired' }))
    expect(current().events.filter(event => event.data.request_id === pending.id).map(event => event.type))
      .toEqual(['orchestrator.question_requested', 'orchestrator.question_expired'])
  } else approve()
  await vi.waitFor(() => expect(receipt).toMatchObject(expires ? { state: 'failed', code: 'request_expired' }
    : { state: 'completed', worktree_enabled: true, decision_source: 'owner' }), { timeout: 12000 })
  if (scenario === 'paused discussion') await h.effects.idle('master_message')
  else await vi.waitFor(() => expect(current().task.planning?.state, current().task.planning?.error).toBe('completed'), { timeout: 5000 })
  const after = current()
  expect(after.task.paused).toBe(true)
  expect(after.envelope).toEqual(start.envelope)
  expect(after.grant).toEqual(start.grant)
  expect(after.work_items.map(item => [item.id, item.attempts])).toEqual(start.work_items.map(item => [item.id, item.attempts]))
  expect(existsSync(join(h.directory, '.git'))).toBe(!expires)
}, 30000)
