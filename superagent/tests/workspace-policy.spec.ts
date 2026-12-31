/** Real Git and SQLite fixtures. No model, project service or device is contacted. */
import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deliveryHost, deliveryIdentity, gitFixtureApproval } from './fixtures/task-delivery.ts'
import { Store } from '../src/app/store.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { NativeDispatcher, workerBinding } from '../src/executor/dispatcher.ts'
import { agyTools } from '../src/executor/adapters/agy-tool-policy.ts'
import { assertWorkerResumeBinding, WorkerResumeBindingError } from '../src/cluster/runtime-session.ts'
import { RUNTIME_IDS, isApiRuntime, type PlanStep, type TaskGroupDetail } from '../src/cluster/model.ts'
import { needsWorkspace, resourceScope } from '../src/cluster/resource-model.ts'
import { digest } from '../src/cluster/engine.ts'
import { executionBoundary } from '../src/cluster/plan-revision.ts'
import { EnvelopeSchema } from '../src/cluster/schema.ts'
import { formalPlan } from '../src/cluster/formal-plan.ts'
import { integrationHead } from '../src/cluster/workspace-integration.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanups.splice(0)) await close() })
const make: PlanStep = { id: 'make', role: 'executor', title: '构建', acceptance: '核查产物',
  write_paths: ['result.txt'], output_files: ['result.txt'], depends_on: [] }
const review: PlanStep = { id: 'review', role: 'verifier', title: '独立验收', acceptance: '核实文件',
  write_paths: [], depends_on: ['make'] }
const read: PlanStep = { ...make, title: '只读分析', write_paths: [], output_files: [] }
function fixture(run: Reasoner['run'] = async () => { throw new Error('未授权调用') }) {
  const h = deliveryHost({ run }, undefined, true)
  cleanups.push(() => h.close())
  // Exercise the built-in host's envelope policy with a controlled worker port.
  h.dispatcher.policy.workspacePolicy = 'host'
  const task = h.engine.createTaskGroup({ project_id: 'delivery-project', permission_mode: 'full',
    title: '核查工作区', goal: '授权范围与执行现场一致' }, deliveryIdentity()).task
  const execution = { runtime: 'agent_profiles' as const, working_directory: h.directory, tools: ['native'],
    external_data: '测试数据', max_workers: 1 }
  const plan = (steps: PlanStep[], extra: { network_access?: boolean; tools?: string[] } = {}) =>
    h.engine.saveTaskPlan(task.id, { expected_version: task.version, steps, execution: { ...execution, ...extra } }, deliveryIdentity())
  return { h, task, plan, execution }
}

it('binds serial development to the original project and rejects client-supplied execution grants', () => {
  const { plan, execution } = fixture()
  const result = plan([make, review])
  expect(result.plan!.execution).toMatchObject({ network_access: true })
  expect(result.plan!.execution).not.toHaveProperty('workspace_mode')
  expect(result.envelope).toMatchObject({ workspace_access: 'direct', network_access: true })
  expect(result.envelope).not.toHaveProperty('workspace_mode')
  expect(result.envelope).not.toHaveProperty('workspace_inputs')
  expect(result.grant).toBeUndefined()
  const { workspace_access, ...legacy } = result.envelope!
  expect(executionBoundary(legacy)).not.toEqual(executionBoundary(result.envelope!))
  expect(EnvelopeSchema.safeParse({ ...execution, workspace_access, expected_version: 1 }).success).toBe(false)
  for (const field of [{ workspace_access: 'copy' }, { workspace_access: 'worktree' }, { workspace_git_native: true }])
    expect(EnvelopeSchema.safeParse({ ...execution, ...field, expected_version: 1 }).success).toBe(false)
})

it.each([['native'], ['native-read-only']])('keeps full approval from expanding an offline read-only %s task', tool => {
  const { plan } = fixture()
  const result = plan([read], { network_access: false, tools: [tool] })
  expect(result.envelope).toMatchObject({ permission_mode: 'full', network_access: false, tools: [tool] })
  expect(result.envelope?.workspace_mode).toBeUndefined()
  expect(result.envelope?.workspace_access).toBeUndefined()
  expect(needsWorkspace([read, review], false)).toBe(true)
  expect(needsWorkspace([read, review], true)).toBe(false)
})

it('requires an independent reviewer before admitting writes and refuses incompatible environments', () => {
  const { plan, h } = fixture()
  expect(() => plan([make])).toThrowError(expect.objectContaining({ code: 'workspace_scope' }))
  h.store.cluster.projects.save({ ...h.store.cluster.projects.get('delivery-project')!,
    environment: { kind: 'docker', executable: 'docker', container_id: 'fixture', directory: '/work' } })
  expect(() => plan([make, review])).toThrowError(expect.objectContaining({ code: 'workspace_scope' }))
  expect(h.store.tickets.list()).toHaveLength(0)
})

function hostPreflight() {
  const { h } = fixture()
  const store = new Store(':memory:'), effects = new Effects(store, new HealthBoard())
  const dispatcher = new NativeDispatcher(store, effects), settings = new ClusterSettings(store)
  cleanups.unshift(async () => { dispatcher.close(); await effects.drain(); store.close() })
  expect(dispatcher.policy.workspacePolicy).toBe('host')
  settings.saveRuntime('codex_app_server', { expected_version: 0, path: process.execPath, model: 'offline', api_key_env: '' }, deliveryIdentity())
  const plan = { id: 'plan', task_group_id: 'task', revision: 1, hash: 'preflight', created_at: '', steps: [make, review] }
  const scope = { workspace_access: 'direct' as const, tools: ['native'],
    runtime: 'agent_profiles' as const, working_directory: h.directory, network_access: true, external_data: '受控模拟', max_workers: 1 }
  return { store, settings, plan, scope, prepare: dispatcher.policy.prepare }
}

it('rejects retired or incomplete isolation grants before dispatch, including read-only workers', () => {
  const { store, plan, scope, prepare } = hostPreflight()
  const isolated = { ...scope, workspace_mode: 'isolated' as const, workspace_access: 'worktree' as const,
    workspace_git_native: true as const, workspace_policy: 'approved' }
  for (const retired of [
    { ...scope, workspace_access: 'copy' as const },
    { ...isolated, workspace_access: 'copy' as const },
    { ...isolated, workspace_access: 'direct' as const },
    { ...isolated, workspace_access: undefined },
    { ...isolated, workspace_mode: undefined },
    { ...isolated, workspace_git_native: undefined },
    { ...isolated, workspace_policy: undefined },
  ]) {
    expect(() => prepare(plan, retired)).toThrowError(expect.objectContaining({ code: 'workspace_git_scope' }))
    expect(() => prepare({ ...plan, steps: [read] }, { ...retired, tools: ['native-read-only'] }))
      .toThrowError(expect.objectContaining({ code: 'workspace_git_scope' }))
  }
  expect(store.tickets.list()).toHaveLength(0)
})

it.each(['copy', 'worktree'] as const)('refuses a persisted %s grant without native checkout even on a serial plan', async workspace_access => {
  const run = vi.fn<Reasoner['run']>(async () => { throw new Error('unexpected launch') })
  const { h, plan } = fixture(run)
  const active = approvedScope(h, plan([make, review]), false)
  const { id, hash, created_at, ...scope } = active.envelope!
  const historical = { workspace_access, workspace_mode: 'isolated' as const,
    ...(workspace_access === 'worktree' && { workspace_policy: 'old-managed-project' }) }
  const data = { ...scope, ...historical }
  const envelope = { ...data, created_at, id: crypto.randomUUID(), hash: digest(data) }
  const approval = { ...active.approvals.at(-1)!, id: crypto.randomUUID(), target_hash: envelope.hash }
  const grant = { ...active.grant!, id: crypto.randomUUID(), envelope_hash: envelope.hash, approval_id: approval.id,
    scope: { ...active.grant!.scope, ...historical } }
  const { cluster } = h.store
  cluster.envelopes.add(envelope)
  cluster.approvals.add(approval)
  cluster.grants.add(grant)
  cluster.groups.save({ ...active.task, envelope_id: envelope.id, grant_id: grant.id })
  const ticket = h.store.tickets.get(active.task.ticket_ids[0]!)!
  expect(() => h.engine.authorizeTicketExecution(ticket)).toThrowError(expect.objectContaining({ code: 'workspace_git_scope' }))
  h.effects.start()
  await h.effects.idle()
  expect(run).not.toHaveBeenCalled()
  expect(existsSync(join(h.directory, 'result.txt'))).toBe(false)
  expect(existsSync(join(h.directory, '.git'))).toBe(false)
  expect(cluster.envelopes.get(envelope.id)).toMatchObject(historical)
})

it('preflights real host bindings without launching AGY, including offline reads and narrow verification writes', () => {
  const { store, settings, plan, scope, prepare } = hostPreflight()
  settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'offline', api_key_env: '' }, deliveryIdentity())
  const { id, version, ...agent } = settings.agents().find(item => item.id === 'verifier')!
  settings.saveAgent(id, { ...agent, runtime: 'antigravity_cli', expected_version: version }, deliveryIdentity())
  expect(prepare(plan, scope).map(({ step_id, configuration: { agent } }) => [step_id, agent.id, agent.runtime]))
    .toEqual([['make', 'executor', 'codex_app_server'], ['review', 'verifier', 'antigravity_cli']])
  expect(() => prepare(plan, { ...scope, workspace_mode: undefined, workspace_access: undefined }))
    .toThrowError(expect.objectContaining({ code: 'workspace_scope' }))
  expect(() => prepare(plan, { ...scope, network_access: false }))
    .toThrowError(expect.objectContaining({ code: 'network_policy_unsupported' }))
  expect(() => prepare({ ...plan, steps: [make, { ...review, write_paths: ['report.md'] }] }, scope))
    .toThrowError(expect.objectContaining({ code: 'verification_scope' }))
  expect(prepare({ ...plan, steps: [read, review] }, { ...scope, network_access: false, tools: ['native-read-only'],
    workspace_mode: undefined, workspace_access: undefined })).toHaveLength(2)
  expect(store.tickets.list()).toHaveLength(0)
})

it('preflights Codex report directories without narrowing direct development or scratch-only verification', () => {
  const { store, plan, scope, prepare } = hostPreflight()
  writeFileSync(join(scope.working_directory, 'report.md'), 'existing report')
  mkdirSync(join(scope.working_directory, 'reports'))
  const check = (write_paths: string[]) => prepare({ ...plan, steps: [make, { ...review, write_paths }] }, scope)
  expect(check([])).toHaveLength(2)
  expect(check(['reports'])).toHaveLength(2)
  for (const path of ['report.md', 'missing-folder', '.'])
    expect(() => check(['reports', path])).toThrowError(expect.objectContaining({ code: 'verification_scope', message: expect.stringContaining('Codex') }))
  expect(existsSync(join(scope.working_directory, 'missing-folder'))).toBe(false)
  expect(readFileSync(join(scope.working_directory, 'report.md'), 'utf8')).toBe('existing report')
  expect(store.tickets.list()).toHaveLength(0)
})

it.each(['local_api', 'provider_api'] as const)('limits a no-function %s model to read-only work', runtime => {
  const { store, settings, plan, scope, prepare } = hostPreflight()
  settings.saveRuntime(runtime, { expected_version: 0, path: 'http://127.0.0.1:11434/v1', model: 'offline', api_key_env: '' }, deliveryIdentity())
  const { id, version, ...agent } = settings.agents().find(item => item.id === 'executor')!
  settings.saveAgent(id, { ...agent, runtime, model: 'text-only', expected_version: version }, deliveryIdentity())
  try {
    vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify([runtime + ':text-only']))
    expect(() => prepare(plan, scope)).toThrowError(expect.objectContaining({ code: 'agent_unavailable', message: expect.stringContaining('函数工具') }))
    expect(prepare({ ...plan, steps: [read] }, { ...scope, workspace_mode: undefined, workspace_access: undefined }))
      .toMatchObject([{ step_id: 'make', configuration: { agent: { runtime, model: 'text-only' } } }])
    const { id: verifierId, version: verifierVersion, ...verifier } = settings.agents().find(item => item.id === 'verifier')!
    settings.saveAgent(verifierId, { ...verifier, runtime, model: 'text-only', expected_version: verifierVersion }, deliveryIdentity())
    const audit = { ...plan, steps: [read, review] }
    expect(() => prepare(audit, scope)).toThrowError(expect.objectContaining({ code: 'agent_unavailable', message: expect.stringContaining('验收临时目录') }))
    expect(prepare(audit, { ...scope, tools: ['native-read-only'], workspace_mode: undefined, workspace_access: undefined })).toHaveLength(2)
    vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify([runtime + ':different']))
    expect(prepare(plan, scope)).toHaveLength(2)
    expect(store.tickets.list()).toHaveLength(0)
  } finally { vi.unstubAllEnvs() }
})

function approvedScope(h: ReturnType<typeof deliveryHost>, result: TaskGroupDetail, worktree: boolean, files: string[] = []) {
  const approved = h.engine.approveTaskStage(result.task.id, { stage: 'plan', decision: 'approve', expected_version: result.task.version,
    target_hash: result.plan!.hash, execution_hash: result.envelope!.hash }, deliveryIdentity())
  expect(approved.grant?.scope.workspace_access).toBe('direct')
  return worktree ? gitFixtureApproval(h, approved, undefined, files) : approved
}

it.runIf(process.platform === 'win32').each(['direct', 'worktree'])('binds an AGY read-only worker to its approved %s directory in a mixed plan', async access => {
  const worktree = access === 'worktree'
  const reads: boolean[] = [], thread_id = crypto.randomUUID()
  const run = vi.fn<Reasoner['run']>(async (_role, _text, _schema, _signal, _config, session) => {
    session!.event('session.started', { thread_id })
    for (const directory of [session!.directory, worktree ? h.directory : join(h.directory, '..')]) {
      try { session!.agy_read!(join(directory, 'notes.txt'), 1, 1).close(); reads.push(true) }
      catch { reads.push(false) }
    }
    throw new Error('受控中断，检查只读绑定。')
  })
  const { h, task, plan } = fixture(run)
  writeFileSync(join(h.directory, 'notes.txt'), 'offline notes')
  writeFileSync(join(h.directory, '..', 'notes.txt'), 'out of scope')
  h.settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'controlled', api_key_env: '' }, deliveryIdentity())
  const { id, version, ...agent } = h.settings.agents().find(item => item.id === 'executor')!
  h.settings.saveAgent(id, { ...agent, runtime: 'antigravity_cli', expected_version: version }, deliveryIdentity())
  const inspect = { ...read, id: 'inspect' }
  try {
    vi.stubEnv('USERPROFILE', join(h.directory, '..', 'synthetic-users', 'tester'))
    vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '1')
    const result = plan([inspect, { ...make, depends_on: [inspect.id] }, review])
    const approved = approvedScope(h, result, worktree, ['notes.txt'])
    h.effects.start()
    await h.effects.idle()
    expect(run, h.engine.taskGroup(task.id, task.owner).task.blocker).toHaveBeenCalledTimes(1)
    const [, input, , , config, session] = run.mock.calls[0]!
    expect(session).toMatchObject({ read_only: true, resourcePaths: [], permission_mode: 'ask',
      ...(worktree ? { isolated_workspace: true } : { direct_workspace: true }) })
    expect(session!.directory === h.directory).toBe(!worktree)
    expect(reads).toEqual([true, false])
    const ticket = h.store.tickets.get(JSON.parse(input).worker_authorization.ticket_id)!
    const binding = workerBinding(h.store, approved.task, ticket, inspect, config!.agent.id,
      { ...approved.envelope!, working_directory: session!.directory }, true)
    expect(binding.session.preview_read_policy).toBe('agy')
    assertWorkerResumeBinding(h.store, binding.scope, inspect.role, config!, { ...binding.session, resumed_thread: thread_id },
      binding.authorization, session!.effective_plan, undefined, { interrupted: ticket.assignments.at(-1)!.id })
    expect(() => session!.agy_read!(join(session!.directory, 'notes.txt'), 1, 1).close()).toThrow()
  } finally { vi.unstubAllEnvs() }
}, 30_000)

it.each(RUNTIME_IDS.flatMap(runtime => [{ runtime, access: 'direct' }, { runtime, access: 'worktree' }]))(
  'binds $runtime to the $access root without extending its authorized write paths', async ({ runtime, access }) => {
  const worktree = access === 'worktree'
  const thread_id = crypto.randomUUID()
  const run = vi.fn<Reasoner['run']>(async (_role, _text, _schema, _signal, _config, session) => {
    session!.event('session.started', { thread_id })
    writeFileSync(join(session!.directory, worktree ? 'build.tmp' : 'result.txt'), 'scratch')
    throw new Error('受控中断，核对原目录写入状态。')
  })
  const { h, task, plan } = fixture(run)
  if (runtime !== 'codex_app_server') {
    h.settings.saveRuntime(runtime, { expected_version: 0, path: isApiRuntime(runtime) ? 'http://127.0.0.1:11434/v1' : process.execPath,
      model: 'controlled', api_key_env: '' }, deliveryIdentity())
    const { id, version, ...agent } = h.settings.agents().find(item => item.id === 'executor')!
    h.settings.saveAgent(id, { ...agent, runtime, model: 'controlled', expected_version: version }, deliveryIdentity())
  }
  const result = plan([make, review])
  const approved = approvedScope(h, result, worktree)
  expect(approved.grant?.scope.workspace_access).toBe(access)
  h.effects.start()
  await h.effects.idle()
  expect(run, h.engine.taskGroup(task.id, task.owner).task.blocker).toHaveBeenCalledTimes(1)
  const [, input, , , config, session] = run.mock.calls[0]!
  expect(config?.agent.runtime).toBe(runtime)
  expect(session?.directory === h.directory).toBe(!worktree)
  expect(session).toMatchObject({ resourceBoundary: 'workspace', ...(worktree
    ? { isolated_workspace: true, resourcePaths: ['.'] } : { direct_workspace: true, resourcePaths: ['result.txt'] }) })
  expect(JSON.parse(input).file_writes).toEqual(['result.txt'])
  expect(resourceScope(make, runtime, false, worktree, !worktree)).toMatchObject({ planned: ['result.txt'], actual: ['.'] })
  expect(resourceScope(review, runtime, false, worktree, !worktree).actual).toEqual([])
  expect(existsSync(join(h.directory, 'build.tmp'))).toBe(false)
  if (!worktree) {
    expect(session).not.toHaveProperty('isolated_workspace')
    expect(readFileSync(join(h.directory, 'result.txt'), 'utf8')).toBe('scratch')
  }
  if (runtime === 'antigravity_cli') {
    expect(session).not.toHaveProperty('preview_isolated_workspace')
    expect(agyTools(session!, config)).toContain('search_web')
    expect(agyTools(session!, config)).not.toContain('generate_image')
    const ticket = h.store.tickets.get(JSON.parse(input).worker_authorization.ticket_id)!
    const binding = workerBinding(h.store, approved.task, ticket, make, config!.agent.id,
      { ...approved.envelope!, working_directory: session!.directory }, true)
    expect(binding.session).not.toHaveProperty('isolated_workspace')
    const resume = (preview: typeof binding.session) => assertWorkerResumeBinding(h.store, binding.scope, make.role, config!,
      { ...preview, resumed_thread: thread_id }, binding.authorization, session!.effective_plan,
      undefined, { interrupted: ticket.assignments.at(-1)!.id })
    expect(() => resume(binding.session)).not.toThrow()
    expect(() => resume({ ...binding.session, preview_isolated_workspace: undefined, direct_workspace: undefined })).toThrow(WorkerResumeBindingError)
  }
}, 30_000)

it.each(['direct', 'worktree'])('runs an assigned orchestrator under the %s grant and independently verifies its work', async access => {
  const worktree = access === 'worktree'
  const events: { role: string; id: string; step: string; directory: string; original: boolean; paths?: string[] }[] = []
  const h = deliveryHost({ async run(role, raw, _schema, _signal, config, session) {
    const input = JSON.parse(raw), directory = session!.directory
    const thread_id = crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    events.push({ role, id: config!.agent.id, step: input.work_item.id, directory,
      original: existsSync(join(h.directory, 'result.txt')), paths: session!.resourcePaths })
    if (role === 'orchestrator') {
      writeFileSync(join(directory, 'result.txt'), 'approved candidate')
      return { thread_id, turn_id, output: { state: 'ready', summary: '制作完成',
        delivery: { files: [{ name: 'result', path: 'result.txt' }], checks: [] } } }
    }
    const [artifact] = input.delivery_candidates
    const evidence = readFileSync(join(directory, artifact.path), 'utf8')
    return { thread_id, turn_id, output: { state: 'ready', summary: '独立核对成果',
      delivery: { files: [], checks: [{ artifact_id: artifact.id, sha256: artifact.sha256, evidence,
        method: '逐字比对', status: evidence === 'approved candidate' ? 'passed' : 'failed' }] } } }
  } }, undefined, true)
  cleanups.push(() => h.close())
  h.dispatcher.policy.workspacePolicy = 'host'
  const avd = join(h.directory, 'artifacts/p6/dev/android/s/avd/JfP6Dev35.avd')
  const cache = join(avd, 'cache.img')
  mkdirSync(avd, { recursive: true })
  writeFileSync(cache, '')
  truncateSync(cache, 69_206_016)
  const { task } = h.engine.submitTaskGoal({ mode: 'plan', project_id: 'delivery-project',
    goal: '由总控制作并安排独立验收', permission_mode: 'auto' }, deliveryIdentity())
  const id = task.id, job = task.planning!.id
  const proposal = formalPlan({ title: task.goal,
    steps: [{ ...make, role: 'orchestrator', agent_id: 'orchestrator' }, { ...review, agent_id: 'verifier' }],
    execution: { runtime: 'agent_profiles', working_directory: h.directory, workspace_mode: 'isolated',
      workspace_inputs: ['.', 'artifacts/p72-release/build/manifest.json'],
      tools: ['native'], network_access: true, external_data: '受控模拟', max_workers: 2 },
  }, h.settings, new Set(), h.directory)
  h.engine.beginTaskPlanning(id, job)
  h.engine.finishTaskPlanning(id, job, proposal, { role: 'orchestrator', runtime: 'codex_app_server', thread_id: 'plan', turn_id: 'draft' })
  const result = h.engine.taskGroup(id, task.owner)
  expect(result.work_items).toHaveLength(0)
  expect(result.envelope?.workspace_access).toBe('direct')
  expect(result.envelope?.workspace_mode).toBeUndefined()
  expect(result.envelope?.workspace_inputs).toBeUndefined()
  expect(result.envelope?.bindings?.map(b => [b.step_id, b.configuration.agent.id])).toEqual([['make', 'orchestrator'], ['review', 'verifier']])
  approvedScope(h, result, worktree)
  h.effects.start()
  await h.effects.idle()
  const final = h.engine.taskGroup(id, task.owner)
  expect(events, JSON.stringify(final.work_items)).toMatchObject([
    { role: 'orchestrator', id: 'orchestrator', step: 'make', original: false, paths: [worktree ? '.' : 'result.txt'] },
    { role: 'verifier', id: 'verifier', step: 'review', original: !worktree, paths: [expect.stringMatching(/^\.agents-verify\//)] },
  ])
  expect(new Set([h.directory, ...events.map(event => event.directory)]).size).toBe(worktree ? 3 : 1)
  if (worktree) expect(integrationHead(h.store, id)?.state, JSON.stringify(final.work_items)).toBe('published')
  else expect(integrationHead(h.store, id)).toBeUndefined()
  expect(statSync(cache).size).toBe(69_206_016)
  expect(final.delivery?.checks).toMatchObject([{ status: 'passed' }])
  expect(final.delivery?.receipts?.some(receipt => !!receipt.archive)).toBe(true)
  expect(readFileSync(join(h.directory, 'result.txt'), 'utf8')).toBe('approved candidate')
}, 90_000)
