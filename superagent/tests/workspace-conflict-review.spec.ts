/** Independent review of the full path from approved local edits to a conflict
 * decision. Distinct writers use the synthetic project's actual files. */
import { expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'
import { workspaceSha } from '../src/cluster/workspace-files.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { getIntegration, integrationHead } from '../src/cluster/workspace-integration.ts'
import { TaskDelivery } from '../src/cluster/delivery.ts'
import { loadWorkspace } from '../src/cluster/workspace-store.ts'
import { replayProof } from '../src/cluster/branch-scheduling.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'

const source = 'config.ini'
const original = 'keep=user\r\ntimeout=2\r\n'
const proposed = 'keep=user\r\ntimeout=5\r\n'
const concurrent = 'keep=user\r\ntimeout=10\r\n'
const choice = '上传保留 5 秒，查询改用 10 秒，保留其余配置。'
const resolved = 'keep=user\r\nupload=5\r\nquery=10\r\n'
const content = (dir: string) => readFileSync(join(dir, source), 'utf8')

it.each(['owner', 'known', 'automatic', 'original-drift', 'proposal-drift', 'candidate-drift', 'same-bytes'] as const)(
  'W13 W16 W22 W46 independent review: accept a divergent edit only after a bound decision and a new check (%s)', async mode => {
  const turns: string[] = [], packets: string[] = []
  const h = deliveryHost({ run: async (role, raw, _schema, _signal, _config, session) => {
    turns.push(role)
    packets.push(raw)
    const root = session!.directory
    const thread_id = crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    session!.submission?.('accepted')
    const reply = (delivery: unknown) => ({ thread_id, turn_id,
      output: { state: 'ready', summary: '配置核对', delivery } })
    if (role === 'executor') {
      const item = { id: 'edit', type: 'fileChange', changes: [{ path: source, kind: { type: 'update' } }] }
      session!.event('item/started', { item, threadId: thread_id, turnId: turn_id })
      writeFileSync(join(root, source), turns.length === 1 ? proposed : resolved)
      session!.event('item/completed', { item: { ...item, status: 'completed' }, threadId: thread_id, turnId: turn_id })
      if (turns.length === 1) writeFileSync(join(h.directory, source), concurrent)
      return reply({ files: [{ path: source, name: '配置' }], checks: [] })
    }
    const candidate = JSON.parse(raw).delivery_candidates[0]
    const actual = content(root), passed = actual === resolved && content(h.directory) === concurrent
    const status = passed ? 'passed' : 'failed'
    return reply({ files: [], checks: [{ artifact_id: candidate.id, sha256: candidate.sha256,
      method: '按字节对照', status, evidence: actual }], scenarios: [{ item_id: 'separate',
      artifact_ids: [candidate.id], method: '读取文件', environment: 'real', status, cases: 1,
      input: concurrent, expected: resolved, actual, reproduce: '逐字节读取配置', untested: '其他配置格式' }] })
  } }, undefined, true)
  const known = mode === 'known' || mode === 'automatic'
  let observe!: () => void, proceed!: () => void
  const observed = new Promise<void>(done => { observe = done }), resume = new Promise<void>(done => { proceed = done })
  const controls: string[][] = []
  const master: Reasoner = { run: async (_, raw) => {
    const ctx = JSON.parse(raw)
    const blocked = ctx.purpose === 'master_communication' && ctx.stage === 'waiting_input'
    if (blocked) {
      controls.push(ctx.available_controls)
      observe()
      await resume
    }
    return { thread_id: 'control', turn_id: crypto.randomUUID(), output: { reply: '核对授权范围后继续', questions: [],
      ...(blocked && controls.length === 1 && ctx.available_controls.includes('rework_steps') &&
        { control: 'rework_steps', targets: [{ step_id: 'create', instruction: choice }] }) } }
  } }
  const controller = mode === 'automatic' ? new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher) : undefined
  try {
    writeFileSync(join(h.directory, source), original)
    initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', [source])
    const initial = h.prepare([
      { id: 'create', role: 'executor', title: '更新超时', acceptance: known ? choice : '上传使用 5 秒', depends_on: [], output_files: [source], write_paths: [source] },
      { id: 'check', role: 'verifier', title: '核查配置', acceptance: '验证所有路径', depends_on: ['create'],
        acceptance_items: [{ id: 'separate', outcome: '超时符合用户决定', required_environment: 'real' }] },
    ])
    const id = initial.task.id, read = () => h.engine.taskGroup(id, initial.task.owner)
    h.effects.start()
    if (controller) await Promise.race([observed, h.effects.idle()])
    else await h.effects.idle()
    const blocked = read()
    expect(turns, JSON.stringify(blocked.task)).toEqual(['executor'])
    expect(content(h.directory)).toBe(concurrent)
    expect(blocked.integration, JSON.stringify(blocked.task)).toMatchObject({ state: 'conflict', can_decide: true,
      conflicts: [{ path: source, reason: '同一位置有不同修改' }] })
    const first = getIntegration(h.store, h.store.get<string>('workspace-latest:' + id)!)
    const saved = loadWorkspace(h.store, first.sources[0]!.id)
    const ticket = h.store.tickets.get(blocked.work_items[0]!.id)!, attempt = ticket.assignments.at(-1)!
    expect(attempt.native).toMatchObject({ state: 'failed', diagnostic: { code: 'workspace_conflict' } })
    expect(attempt.report?.state).toBe('blocked')
    expect(h.dispatcher.recovery(saved.key)).toMatchObject({ submission: 'accepted', side_effects: 'local_verifiable',
      audit: { local: 1, pending: 0, unknown: 0, verified_files: 1 } })
    expect(replayProof(ticket, key => h.dispatcher.recovery(key))).toBeDefined()
    expect(content(saved.directory)).toBe(proposed)
    expect(saved.baseline[source]?.sha256).toBe(workspaceSha(original))
    expect(saved.worktree?.head).toBe(saved.native!.base)
    expect(content(first.directory)).toBe(concurrent)
    expect(JSON.stringify(blocked.integration)).not.toContain(saved.directory)
    const body = { expected_version: blocked.task.version, workspace_choice: blocked.integration!.basis, feedback: choice }
    expect(() => h.engine.requestTaskPlan(id, body, { ...deliveryIdentity(), actor: 'other' })).toThrow()
    expect(read().task).toEqual(blocked.task)
    if (mode === 'automatic') {
      expect(controls).toHaveLength(1)
      expect(controls[0]).toContain('rework_steps')
      expect(controls[0]).not.toContain('deliver')
      proceed()
    } else if (mode === 'known') {
      h.engine.reworkSteps(id, [{ step_id: 'create', instruction: choice }], deliveryIdentity())
    } else {
      const draft = h.engine.requestTaskPlan(id, body, deliveryIdentity())
      const job = h.engine.beginTaskPlanning(id, draft.task.planning!.id)!
      h.engine.finishTaskPlanning(id, job.planning!.id, {
        revision_request: { reason: choice, actions: [
          { step_id: 'create', action: 'modify', session: 'new' }, { step_id: 'check', action: 'reverify' }] },
        steps: [{ id: 'create', acceptance: choice }],
      }, { role: 'orchestrator', runtime: 'codex_app_server', thread_id: 'test', turn_id: 'review' })
      const pending = read()
      expect(pending.pending_plan?.workspace_choice, JSON.stringify(pending.task)).toBe(body.workspace_choice)
      expect(pending.pending_envelope?.workspace_mode).toBe('isolated')
      expect(content(h.directory)).toBe(concurrent)
      expect(turns).toEqual(['executor'])
      const approve = () => h.engine.approveTaskStage(id, { expected_version: pending.task.version, stage: 'plan',
        decision: 'approve', target_hash: pending.pending_plan!.hash,
        execution_hash: pending.pending_envelope!.hash }, deliveryIdentity())
      if (mode !== 'owner') {
        const changed = mode === 'proposal-drift' ? saved.directory : mode === 'candidate-drift' ? first.directory : h.directory
        const latest = mode === 'same-bytes' ? concurrent : 'keep=other-editor\r\ntimeout=77\r\n'
        if (mode === 'same-bytes') renameSync(join(changed, source), join(changed, 'prior.ini'))
        writeFileSync(join(changed, source), latest)
        expect(read().integration?.basis).not.toBe(body.workspace_choice)
        expect(approve).toThrow()
        await h.effects.idle()
        expect(read().task.plan_id).toBe(initial.task.plan_id)
        expect(turns).toEqual(['executor'])
        expect(content(h.directory)).toBe(changed === h.directory ? latest : concurrent)
        return
      }
      approve()
    }
    await h.effects.idle()
    const end = read()
    expect(turns, JSON.stringify(end.task)).toEqual(['executor', 'executor', 'verifier'])
    expect(packets[1]).toContain(choice)
    expect(end.integration?.state, JSON.stringify(end.task)).toBe('published')
    if (known) {
      expect(end.plan?.hash).toBe(initial.plan?.hash)
      expect(end.task.grant_id).toBe(initial.task.grant_id)
    } else {
      expect(end.plan?.workspace_feedback).toBe(choice)
      expect(JSON.parse(packets[1]!).work_item.workspace_feedback).toBe(choice)
      expect(JSON.parse(packets[2]!).work_item.workspace_feedback).toBe(choice)
      expect(end.plan?.hash).not.toBe(initial.plan?.hash)
      expect(end.task.grant_id).not.toBe(initial.task.grant_id)
    }
    expect(content(h.directory)).toBe(resolved)
    expect(content(saved.directory)).toBe(proposed)
    expect(saved.baseline[source]?.sha256).toBe(workspaceSha(original))
    expect(saved.worktree?.head).toBe(saved.native!.base)
    expect(getIntegration(h.store, first.id).proofs).toEqual([])
  } finally { proceed(); controller?.close(); await h.close() }
}, 180000)

it('W47 independent review: the controller plans, reworks the failed contract, rechecks it and delivers exactly the new manifest', async () => {
  const roles: string[] = [], checks: string[] = [], originals: string[] = [], controls: string[] = []
  const views: { stage: string; source: string; available: string[] }[] = []
  const file = 'options.json', initial = '{"user":true}', good = '{"user":true,"timeout":5}'
  const evidence = '读取 options.json，保留 user=true，要求 timeout=5，实际没有 timeout'
  const h = deliveryHost({ run: async (role, raw, _schema, _signal, _config, session) => {
    const ctx = JSON.parse(raw), root = session!.directory, path = join(root, file)
    const thread_id = crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    roles.push(role)
    originals.push(readFileSync(join(h.directory, file), 'utf8'))
    const reply = (delivery: unknown) => ({ thread_id, turn_id, output: { state: 'ready', summary: '核对格式', delivery } })
    if (role === 'executor') {
      if (checks.length) expect(ctx.rework_feedback).toContain(evidence)
      writeFileSync(path, checks.length ? good : '{"user":true,"delay":5}')
      return reply({ files: [{ name: '设置', path: file }], checks: [] })
    }
    const candidate = ctx.delivery_candidates[0], actual = readFileSync(path, 'utf8')
    const parsed = JSON.parse(actual), status = parsed.user === true && parsed.timeout === 5 ? 'passed' : 'failed'
    checks.push(status)
    return reply({ files: [], checks: [{ artifact_id: candidate.id, sha256: candidate.sha256,
      method: 'JSON 字段校验', status, evidence: status === 'failed' ? evidence : actual }],
      scenarios: [{ item_id: 'contract', artifact_ids: [candidate.id], method: 'JSON.parse',
        status, environment: 'real', cases: 1, input: file, expected: good, actual,
        reproduce: 'JSON.parse 后核对 user 和 timeout', untested: '远端服务' }] })
  } }, undefined, true)
  const master: Reasoner = { run: async (_, raw, _schema, _signal, _config, session) => {
    const ctx = JSON.parse(raw), thread_id = session?.resumed_thread ?? 'local-planner'
    const reply = (output: unknown) => ({ thread_id, turn_id: crypto.randomUUID(), output })
    session?.event('session.started', { thread_id })
    if (!controls.length) {
      controls.push('plan')
      expect(raw).toContain('workspace_mode')
      return reply({ title: '修复本地配置', goal: '新增超时字段', constraints: ['保留用户配置'], approach: '修改并独立验收',
        deliverables: [file], execution: { runtime: 'agent_profiles', working_directory: h.directory,
          tools: ['native'], workspace_mode: 'isolated', network_access: false, max_workers: 1, external_data: '合成配置' },
        steps: [
          { id: 'build', role: 'executor', title: '修改配置', acceptance: '设置 timeout=5', depends_on: [], output_files: [file], write_paths: [file] },
          { id: 'verify', role: 'verifier', title: '验证配置', acceptance: '检查所有字段', depends_on: ['build'],
            acceptance_items: [{ id: 'contract', outcome: 'timeout=5，保留 user=true', required_environment: 'real' }] },
        ] })
    }
    const available = ctx.available_controls ?? []
    views.push({ stage: ctx.stage, source: ctx.source, available })
    if (checks.at(-1) === 'failed' && available.includes('rework_steps') && !controls.includes('rework')) {
      controls.push('rework')
      return reply({ reply: '验收失败，修复后复验。', questions: [], control: 'rework_steps',
        targets: [{ step_id: 'build', instruction: evidence }, { step_id: 'verify', instruction: '复测原断言' }] })
    }
    if (checks.at(-1) === 'passed' && available.includes('deliver')) {
      controls.push('deliver')
      return reply({ reply: '配置复验通过。', questions: [], control: 'deliver' })
    }
    return reply({ reply: '核对进度。', questions: [] })
  } }
  const controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
  const observations: { state?: string; proofs?: number; hash: string }[] = []
  const priorBasis = TaskDelivery.prototype.decisionBasis
  const basis = vi.spyOn(TaskDelivery.prototype, 'decisionBasis').mockImplementation(function(this: TaskDelivery, task) {
    const hash = priorBasis.call(this, task), c = integrationHead(h.store, task.id)
    observations.push({ state: c?.state, proofs: c?.proofs.length, hash })
    console.info('Review', task.version, c?.state, c?.proofs.length, hash, controls.at(-1))
    return hash
  })
  try {
    writeFileSync(join(h.directory, file), initial)
    initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', [file])
    h.effects.start()
    const task = h.engine.submitTaskGoal({ goal: '新增超时字段，保留其余配置并独立验证。', mode: 'plan',
      network_access: false, project_id: 'delivery-project' }, deliveryIdentity()).task
    controller.wake()
    const read = () => h.engine.taskGroup(task.id, task.owner)
    await vi.waitFor(() => expect(['completed', 'failed']).toContain(read().task.planning?.state), { timeout: 8000 })
    const draft = read()
    expect(draft.task.stage, draft.task.planning?.error).toBe('awaiting_plan_approval')
    expect(draft.envelope?.workspace_mode).toBe('isolated')
    expect(roles).toEqual([])
    h.engine.approveTaskStage(task.id, { expected_version: draft.task.version, stage: 'plan', decision: 'approve',
      target_hash: draft.plan!.hash, execution_hash: draft.envelope!.hash }, deliveryIdentity())
    await h.effects.idle()
    const end = read()
    expect(controls, JSON.stringify([views, end.task, checks])).toEqual(['plan', 'rework', 'deliver'])
    const decisions = views.filter(view => view.source === 'delivery.decision')
    expect(decisions[0]!.available).toContain('rework_steps')
    expect(decisions[0]!.available).not.toContain('deliver')
    expect(decisions[0]!.available).not.toContain('deliver_with_issues')
    expect(decisions.at(-1)!.available).toContain('deliver')
    expect(observations[0]).toMatchObject({ state: 'failed', proofs: 1 })
    expect(observations.at(-1)).toMatchObject({ state: 'published', proofs: 1 })
    expect(roles).toEqual(['executor', 'verifier', 'executor', 'verifier'])
    expect(originals).toEqual([initial, initial, initial, initial])
    expect(checks).toEqual(['failed', 'passed'])
    expect(end.task.stage).toBe('completed')
    expect(end.integration?.state).toBe('published')
    expect(readFileSync(join(h.directory, file), 'utf8')).toBe(good)
    const { artifacts, manifest, checks: records, scenarios } = end.delivery!
    const last = artifacts.at(-1)!, check = records.at(-1)!
    expect(records.map(row => row.status)).toEqual(checks)
    expect(scenarios?.map(row => row.status)).toEqual(checks)
    expect(check.agent_id).not.toBe(last.agent_id)
    expect(check).toMatchObject({ artifact_id: last.id, sha256: last.sha256 })
    expect(manifest).toMatchObject({ artifact_ids: [last.id], check_ids: [check.id], scenario_ids: [scenarios!.at(-1)!.id] })
    expect(manifest?.master_decision).toMatchObject({ action: 'deliver', basis: observations.at(-1)!.hash })
    expect(manifest?.master_decision?.basis).not.toBe(observations[0]!.hash)
    expect(end.grant?.revoked_at).toBeTruthy()
  } finally { basis.mockRestore(); controller.close(); await h.close() }
}, 180000)
