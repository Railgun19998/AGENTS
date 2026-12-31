import { existsSync, mkdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { requiresWorktree } from '../src/cluster/resource-model.ts'
import { listWorkspaces } from '../src/cluster/workspace-store.ts'
import { sensitiveWorkspaceBytes } from '../src/cluster/workspace-inputs.ts'
import { canonical } from '../src/cluster/file-storage.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const build = { id: 'build', title: '开发', role: 'executor', acceptance: '生成结果',
  depends_on: [], write_paths: ['result.txt'], output_files: ['result.txt'] }
const review = { id: 'review', title: '独立验收', role: 'verifier', acceptance: '读取文件',
  depends_on: ['build'], write_paths: [] }
const second = { ...build, id: 'second', write_paths: ['two.txt'], output_files: ['two.txt'] }
const parallel = [build, second, { ...review, depends_on: ['build', 'second'] }]

it.each(['approve', 'reject'] as const)('asks the owner once for a direct Codex command outside the sandbox (%s)', async decision => {
  const answers: unknown[] = []
  const h = deliveryHost({ async run(_role, _input, _schema, _signal, _config, session) {
    const thread_id = crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    expect(session!.host_review).toBe(true)
    const params = { threadId: thread_id, turnId: turn_id, itemId: 'tool', native_request_id: 'rpc',
      tool: 'codex_command', harnessTool: true, escalation: true, kind: 'execute', cwd: session!.directory, command: 'Get-Content result.txt' }
    for (const extra of [{ turnId: 'expired' }, { grantRoot: '..' }, { additionalPermissions: { fileSystem: { write: ['..'] } } },
      { availableDecisions: ['acceptForSession'] }, { cwd: undefined }, { command: 'x'.repeat(12001) }, {}])
      answers.push(await session!.request('item/commandExecution/requestApproval', { ...params, ...extra }))
    return { thread_id, turn_id, output: { state: 'blocked', summary: '审批验证结束' } }
  } }, undefined, true)
  try {
    h.dispatcher.policy.workspacePolicy = 'host'
    mkdirSync(join(h.directory, 'deploy'))
    const initial = h.engine.createTaskGroup({ title: '命令审批', goal: '核对权限', permission_mode: 'auto',
      project_id: 'delivery-project' }, deliveryIdentity())
    const { task } = h.prepare([{ ...build, write_paths: ['deploy', 'result.txt'] }, review], initial)
    const detail = () => h.engine.taskGroup(task.id, task.owner)
    h.effects.start()
    await vi.waitFor(() => expect(detail().native_requests).toHaveLength(1), { timeout: 5000 })
    const pending = detail(), request = pending.native_requests![0]!
    expect(answers).toEqual(Array(6).fill({ decision: 'decline' }))
    expect(request.params).toMatchObject({ command: 'Get-Content result.txt', review: { decision: 'ask' } })
    h.dispatcher.respond(task.id, request.id, { expected_version: pending.task.version, decision }, deliveryIdentity())
    await h.effects.idle()
    expect(answers[6]).toEqual({ decision: decision === 'approve' ? 'accept' : 'decline' })
    expect(h.store.cluster.events.list(0, task.id).filter(e => e.type === 'permission.owner_decided')).toHaveLength(1)
  } finally { await h.close() }
}, 15000)

it('uses dependencies and the approved worker limit, including non-adjacent dependencies and repeated actors', () => {
  const chain = [build, { ...second, depends_on: ['build'] }, { ...review, depends_on: ['second'] },
    { ...build, id: 'docs', role: 'document_builder', depends_on: ['review'] },
    { ...review, id: 'final', depends_on: ['docs', 'review'] }]
  expect(requiresWorktree(chain.reverse(), 5)).toBe(false)
  expect(requiresWorktree(parallel, 1)).toBe(false)
  expect(requiresWorktree(parallel, 2)).toBe(true)
  expect(requiresWorktree([build, review, { ...review, id: 'other' }], 2)).toBe(true)
  expect(requiresWorktree(parallel, 2, true)).toBe(false)
})

it('blocks parallel approval before dispatch when Git has not been enabled', async () => {
  const h = deliveryHost({ async run() { throw Error('unexpected') } }, undefined, true)
  try {
    h.dispatcher.policy.workspacePolicy = 'host'
    expect(() => h.prepare(parallel, undefined, ['native'], 2)).toThrowError(expect.objectContaining({ code: 'workspace_git_required' }))
    expect(listWorkspaces(h.store)).toEqual([])
    expect(existsSync(join(h.directory, '.git'))).toBe(false)
  } finally { await h.close() }
})

it.each([false, true])('runs in place with old root hints and oversized history (five-step release %s)', async release => {
  const s1 = 's1_service_usb_install', s2 = 's2_device_flow_ux_fix', s3 = 's3_independent_verify'
  const s4 = 's4_docs_and_delivery', s5 = 's5_final_doc_verify'
  const steps = release ? [
    { ...build, id: s1, write_paths: ['deploy/personal_stack.py'], output_files: ['deploy/personal_stack.py'] },
    { ...second, id: s2, depends_on: [s1] },
    { ...review, id: s3, depends_on: [s1, s2] },
    { ...build, role: 'document_builder', id: s4, depends_on: [s1, s2, s3], write_paths: ['guide.md'], output_files: ['guide.md'] },
    { ...review, id: s5, depends_on: [s2, s3, s4] },
  ] : [build, review]
  const calls: string[] = []
  const h = deliveryHost({ async run(role, raw, _schema, _signal, _config, session) {
    const directory = session!.directory, input = JSON.parse(raw)
    const thread_id = crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    session!.submission?.('accepted')
    session!.assertWork!()
    expect(canonical(directory)).toBe(canonical(h.directory))
    expect(session!.direct_workspace).toBe(true)
    expect(session!.isolated_workspace).toBeUndefined()
    calls.push(role)
    if (role !== 'verifier') {
      const path = steps.find(step => step.id === input.work_item.id)!.write_paths[0]!
      expect(session!.resourcePaths).toEqual([path])
      writeFileSync(join(directory, path), '42')
      return { thread_id, turn_id, output: { state: 'ready', summary: '制作完成',
        delivery: { files: [{ name: path, path }], checks: [] } } }
    }
    expect(session!.resourcePaths).toEqual([input.verify_scratch_dir])
    const checks = input.delivery_candidates.map((file: {id:string; path:string; sha256:string}) => {
      const evidence = readFileSync(join(directory, file.path), 'utf8')
      expect(evidence).toBe('42')
      return { artifact_id: file.id, sha256: file.sha256, evidence, method: '独立读取', status: 'passed' }
    })
    expect(checks.length).toBeGreaterThan(0)
    writeFileSync(join(directory, input.verify_scratch_dir, 'proof.txt'), checks[0].evidence)
    return { thread_id, turn_id, output: { state: 'ready', summary: '复核通过', delivery: { files: [], checks } } }
  } }, undefined, true)
  try {
    h.dispatcher.policy.workspacePolicy = 'host'
    const image = join(h.directory,'artifacts/p6/dev/android/s/avd/JfP6Dev35.avd/cache.img')
    mkdirSync(dirname(image), { recursive: true })
    writeFileSync(image, '')
    truncateSync(image, 69206016)
    mkdirSync(join(h.directory, 'deploy'))
    writeFileSync(join(h.directory, 'deploy/personal_stack.py'), 'password = local_key(name)')
    const history = join(h.directory, 'artifacts/previous.bin')
    writeFileSync(history, '')
    truncateSync(history, 513 * 1024 ** 2)
    const task = h.engine.createTaskGroup({ title: '串行', goal: '保留历史文件', project_id: 'delivery-project' }, deliveryIdentity()).task
    const draft = h.engine.saveTaskPlan(task.id, { expected_version: task.version, steps,
      execution: { runtime: 'agent_profiles', working_directory: h.directory, tools: ['native'], max_workers: 5,
        network_access: false, external_data: '本地', workspace_mode: 'isolated',
        workspace_inputs: ['.', 'artifacts/p72-release/build/manifest.json'] } }, deliveryIdentity())
    expect(draft.envelope?.workspace_access).toBe('direct')
    expect(draft.envelope?.workspace_mode).toBeUndefined()
    expect(draft.envelope?.workspace_inputs).toBeUndefined()
    h.engine.approveTaskStage(task.id, { expected_version: draft.task.version, decision: 'approve', stage: 'plan',
      target_hash: draft.plan!.hash, execution_hash: draft.envelope!.hash }, deliveryIdentity())
    expect(h.store.get('schema')).toBe(160004)
    h.effects.start()
    await h.effects.idle()
    const current = h.engine.taskGroup(task.id, task.owner)
    expect(calls, JSON.stringify([current.task.blocker,current.work_items])).toEqual(steps.map(s => s.role))
    expect(readFileSync(join(h.directory,'verification-reports',task.id,'round-1.md'),'utf8')).toBe('复核通过')
    expect(decideDelivery(h, task.id).task.stage).toBe('completed')
    expect(listWorkspaces(h.store)).toEqual([])
    expect(statSync(image).size).toBe(69206016)
    expect(statSync(history).size).toBe(513 * 1024 ** 2)
    if (release) expect(readFileSync(join(h.directory,'verification-reports',task.id,'round-2.md'),'utf8')).toBe('复核通过')
  } finally { await h.close() }
}, 30000)

it('distinguishes source code lookups from secret literals', () => {
  expect(sensitiveWorkspaceBytes('personal_stack.py', Buffer.from('password = local_key(name)'))).toBe(false)
  expect(sensitiveWorkspaceBytes('build.gradle.kts', Buffer.from('storePassword = credentials.getValue(name)'))).toBe(false)
  expect(sensitiveWorkspaceBytes('personal_stack.py', Buffer.from('password = local_key(name); password="fixture"'))).toBe(true)
  expect(sensitiveWorkspaceBytes('config.ini', Buffer.from('password = local_key(name)'))).toBe(true)
})
