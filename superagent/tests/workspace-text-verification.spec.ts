import { expect, it } from 'vitest'
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import type { PlanStep } from '../src/cluster/model.ts'
import { CodexReasoner, type Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { workspaceSha } from '../src/cluster/workspace-files.ts'
import { integrationHead } from '../src/cluster/workspace-integration.ts'
import { recoverIntegrations } from '../src/cluster/workspace-publish.ts'
import { listWorkspaces, recoverWorkspaces } from '../src/cluster/workspace-store.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'

const survey: PlanStep = { id: 'survey', title: '只读调研', acceptance: '汇报原始输入', role: 'researcher', depends_on: [], write_paths: [] }
const review: PlanStep = { id: 'review', title: '独立核验', acceptance: '比对调研报告正文和项目只读输入',
  role: 'verifier', depends_on: ['survey'], input_files: [] }
const text = '研究输入为 alpha'
const steps = [survey, review]
type Call = { role: string; root: string; thread: string; resume?: string; turn: string; ctx: any }
function setup(answer?: (call: Call, calls: Call[]) => unknown) {
  const calls: Call[] = []
  const adapter: Reasoner = { async run(role, raw, _schema, _signal, _config, session) {
    const ctx = JSON.parse(raw), thread = session!.resumed_thread ?? crypto.randomUUID(), turn = crypto.randomUUID()
    const call = { role, ctx, root: session!.directory, thread, turn, resume: session!.resumed_thread }
    calls.push(call)
    session!.event('session.started', { thread_id: thread })
    session!.submission?.('sending')
    session!.event('session.turn', { thread_id: thread, turn_id: turn })
    session!.submission?.('accepted')
    const tool = { name: 'read_file', call_id: crypto.randomUUID(), thread_id: thread, turn_id: turn }
    session!.event('native.tool', { ...tool, status: 'started' })
    expect(readFileSync(join(call.root, 'facts.txt'), 'utf8')).toBe('alpha')
    session!.event('native.tool', { ...tool, status: 'completed' })
    const output = answer?.(call, calls) ?? (role === 'verifier' ? check(call) : { state: 'ready', summary: text })
    return { thread_id: thread, turn_id: turn, output }
  } }
  const h = deliveryHost(adapter, undefined, true)
  writeFileSync(join(h.directory, 'facts.txt'), 'alpha')
  initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', ['facts.txt'])
  return { h, calls }
}

function check(call: Call, target?: string) {
  const checks = call.ctx.delivery_candidates.map((item: any) => ({ artifact_id: target ?? item.id, sha256: item.sha256,
    status: 'passed', method: '独立比对正文和输入', evidence: '原始输入为 alpha' }))
  return { state: 'ready', summary: '独立核对完毕', delivery: { files: [], checks } }
}

it.each(['native', 'native-read-only'])('WS-R1 completes a report without inventing an independent review (%s)', async tool => {
  const { h, calls } = setup()
  try {
    const { task } = h.prepare([survey], undefined, [tool])
    h.effects.start()
    await h.effects.idle()
    expect(calls.map(c => c.role)).toEqual(['researcher'])
    expect(h.engine.taskGroup(task.id, task.owner).delivery?.manifest).toBeUndefined()
    expect(h.engine.canVerify(task.id)).toBe(false)
    const done = decideDelivery(h, task.id)
    expect(done.delivery?.manifest).toMatchObject({ verification: 'not_requested', receipt_ids: [] })
    expect(done.task.stage).toBe('completed')
    const [work] = listWorkspaces(h.store)
    expect(work?.state).toBe('recycled')
    expect(existsSync(work!.directory)).toBe(false)
    const saved = h.store.cluster.deliveries.file(done.delivery!.manifest!.artifact_ids[0]!)!
    expect(Buffer.from(saved.data, 'base64').toString()).toBe(text)
    expect(integrationHead(h.store, task.id)).toBeUndefined()
    expect(readdirSync(h.directory)).toEqual(['.git', 'facts.txt'])
  } finally { await h.close() }
}, 240_000)

it.each(['native', 'native-read-only'])('WS-R1 verifies report bytes and supplements on the original isolated thread after restart (%s)', async tool => {
  const { h, calls } = setup()
  try {
    const { task } = h.prepare(steps, undefined, [tool])
    const read = () => h.engine.taskGroup(task.id, task.owner)
    h.effects.start()
    await h.effects.idle()
    expect(calls, read().task.blocker).toHaveLength(2)
    expect(calls[0]!.root).not.toBe(h.directory)
    expect(calls[1]!.root).not.toBe(calls[0]!.root)
    const source = calls[1]!.ctx.delivery_candidates[0]
    expect(source).toMatchObject({ revision: 1, report_text: text, sha256: workspaceSha(text), ticket_id: task.ticket_ids[0] })
    expect(source.path).toBeUndefined()
    expect(calls[1]!.ctx.report_review).toMatchObject({ task: task.goal, acceptance: review.acceptance,
      sources: [{ artifact_id: source.id, step_id: survey.id, acceptance: survey.acceptance }] })
    expect(read().delivery?.manifest).toBeUndefined()
    expect(read().delivery?.receipts).toHaveLength(1)
    expect(integrationHead(h.store, task.id)).toBeUndefined()
    writeFileSync(join(h.directory, 'unrelated'), 'other work')
    await h.reopen()
    recoverWorkspaces(h.store)
    recoverIntegrations(h.store)
    h.dispatcher.recover()
    h.effects.start()
    expect(h.engine.canVerify(task.id), JSON.stringify(h.engine.decisionOptions(task.id, task.owner))).toBe(true)
    h.engine.dispatchVerification(task.id, { expected_version: read().task.version, step_id: review.id }, deliveryIdentity())
    await h.effects.idle()
    expect(calls, read().task.blocker).toHaveLength(3)
    expect(calls[2]).toMatchObject({ root: calls[1]!.root, thread: calls[1]!.thread, resume: calls[1]!.thread })
    expect(calls[2]!.turn).not.toBe(calls[1]!.turn)
    expect(calls[2]!.ctx.delivery_candidates).toEqual([source])
    expect(calls[2]!.ctx.report_review).toEqual(calls[1]!.ctx.report_review)
    expect(read().delivery?.receipts, read().task.blocker).toHaveLength(2)
    expect(h.engine.canVerify(task.id)).toBe(false)
    expect(listWorkspaces(h.store).map(w => [w.state, w.refs])).toEqual([['delivered', []], ['delivered', []]])
    expect(decideDelivery(h, task.id).task.stage).toBe('completed')
    expect(h.store.keys('workspace-integration:')).toHaveLength(0)
    expect(listWorkspaces(h.store).map(w => w.state)).toEqual(['recycled', 'recycled'])
    expect(Buffer.from(h.store.cluster.deliveries.file(source.id)!.data, 'base64').toString()).toBe(text)
    expect(readdirSync(h.directory)).toEqual(['.git', 'facts.txt', 'unrelated'])
  } finally { await h.close() }
}, 240_000)

it('keeps the independent file review requirement when full permission normalizes a manual read-only request', async () => {
  const { h, calls } = setup()
  try {
    const task = h.engine.createTaskGroup({ title:'文件交付', goal:'核对最终写入范围',
      permission_mode:'full', project_id:'delivery-project' }, deliveryIdentity())
    expect(() => h.prepare([{ ...survey, output_files:['notes'], write_paths:['notes'] }],
      task, ['native-read-only'])).toThrowError(expect.objectContaining({ code:'workspace_scope' }))
    expect(calls).toEqual([])
    expect(listWorkspaces(h.store)).toEqual([])
  } finally { await h.close() }
}, 240_000)

it('WS-R1 keeps a report-only result without a file integration even with unused write permission', async () => {
  const { h } = setup()
  try {
    const { task } = h.prepare([{ ...survey, write_paths: ['notes'] }, review])
    h.effects.start()
    await h.effects.idle()
    expect(integrationHead(h.store, task.id)).toBeUndefined()
    expect(decideDelivery(h, task.id).task.stage).toBe('completed')
    expect(listWorkspaces(h.store).map(w => w.state)).toEqual(['recycled', 'recycled'])
    expect(() => h.prepare([{ ...survey, output_files: ['notes'], write_paths: ['notes'] }])).toThrow()
  } finally { await h.close() }
}, 240_000)

it('WS-R1 checks the original reviewer directory before allocating a supplemental ticket', async () => {
  const { h, calls } = setup()
  try {
    const { task } = h.prepare(steps)
    h.effects.start()
    await h.effects.idle()
    const before = h.store.cluster.groups.get(task.id)!
    expect(h.engine.canVerify(task.id)).toBe(true)
    const root = calls[1]!.root
    renameSync(root, root + '.moved')
    expect(h.engine.canVerify(task.id)).toBe(false)
    expect(() => h.engine.dispatchVerification(task.id, { expected_version: before.version, step_id: review.id }, deliveryIdentity())).toThrow()
    expect(h.store.cluster.groups.get(task.id)!.ticket_ids).toEqual(before.ticket_ids)
    expect(calls).toHaveLength(2)
    renameSync(root + '.moved', root)
    expect(h.engine.canVerify(task.id)).toBe(true)
  } finally { await h.close() }
}, 240_000)

it.each(['mutated-summary', 'revision', 'revoked', 'swapped-source', 'report-bytes'] as const)(
  'WS-R1 blocks stale or unapproved textual evidence before a second send (%s)', async mode => {
    const { h, calls } = setup()
    try {
      const { task } = h.prepare(steps)
      h.effects.start()
      await h.effects.idle()
      expect(h.engine.canVerify(task.id)).toBe(true)
      const source = h.store.tickets.get(task.ticket_ids[0]!)!, version = h.store.cluster.groups.get(task.id)!.version
      const state = h.store.cluster.deliveries.get(task.id)!, file = state.artifacts[0]!
      if (mode === 'mutated-summary') {
        source.assignments[0]!.report!.summary = 'changed'
        h.store.tickets.save(source)
      } else if (mode === 'revoked') h.store.cluster.grants.revoke(task.grant_id!, new Date().toISOString())
      else {
        if (mode === 'revision') file.revision++
        if (mode === 'swapped-source') file.assignment_id = crypto.randomUUID()
        if (mode === 'report-bytes') file.sha256 = workspaceSha('spoofed')
        h.store.cluster.deliveries.save(task.id, state)
      }
      expect(() => h.engine.dispatchVerification(task.id, { expected_version: version, step_id: review.id }, deliveryIdentity())).toThrow()
      expect(() => decideDelivery(h, task.id)).toThrow()
      await h.effects.idle()
      expect(calls).toHaveLength(2)
      expect(h.store.cluster.groups.get(task.id)?.ticket_ids).toEqual(task.ticket_ids)
      expect(h.store.cluster.deliveries.get(task.id)?.manifest).toBeUndefined()
    } finally { await h.close() }
  }, 240_000)

it.each(['rework', 'revision', 'reference', 'stale-check'] as const)('WS-R1 requires new evidence for the changed report (%s)', async mode => {
  const { h, calls } = setup((call, history) => {
    if (call.role === 'researcher' && history.length > 1) return { state: 'ready', summary: '第二版研究输入为 alpha' }
    if (mode === 'stale-check' && call.role === 'verifier' && history.length > 2)
      return check(call, history[1]!.ctx.delivery_candidates[0].id)
  })
  try {
    const { task, plan } = h.prepare(steps)
    const read = () => h.engine.taskGroup(task.id, task.owner)
    h.effects.start()
    await h.effects.idle()
    const first = read().delivery!.receipts![0]!
    if (mode === 'revision' || mode === 'reference') {
      const previous = decideDelivery(h, task.id)
      const pending = h.engine.saveTaskPlan(task.id, { expected_version: previous.task.version,
        revision_request: { base_hash: plan!.hash, reason: '补充研究数据', links: [] },
        steps: [{ ...survey, acceptance: '补充第二版研究输入' }, { ...review, acceptance: '重新核实第二版',
          ...(mode === 'reference' && { reference_artifact_ids: [first.inputs[0]!.artifact_id] }) }] }, deliveryIdentity())
      h.engine.approveTaskStage(task.id, { stage: 'plan', decision: 'approve', expected_version: pending.task.version,
        target_hash: pending.pending_plan!.hash, execution_hash: pending.pending_envelope!.hash }, deliveryIdentity())
    } else {
      h.engine.reworkSteps(task.id, [{ step_id: 'survey', instruction: '补充研究数据' },
        { step_id: 'review', instruction: '重新核实第二版' }], deliveryIdentity())
    }
    await h.effects.idle()
    expect(calls, read().task.blocker).toHaveLength(4)
    const next = calls[3]!.ctx.delivery_candidates[0]
    expect(next.id).not.toBe(first.inputs[0]!.artifact_id)
    expect(next.report_text).toBe('第二版研究输入为 alpha')
    expect(next.revision).toBe(2)
    expect(calls[2]!.resume).toBeUndefined()
    expect(calls[3]!.resume).toBeUndefined()
    expect(integrationHead(h.store, task.id)).toBeUndefined()
    expect(calls[3]!.ctx.delivery_candidates).toHaveLength(1)
    if (mode === 'reference') {
      expect(calls[3]!.ctx.reference_artifacts).toMatchObject([{ id: first.inputs[0]!.artifact_id, report_text: text }])
      h.engine.dispatchVerification(task.id, { expected_version: read().task.version, step_id: review.id }, deliveryIdentity())
      await h.effects.idle()
      expect(calls[4]!.ctx.reference_artifacts).toEqual(calls[3]!.ctx.reference_artifacts)
      expect(calls[4]!.ctx.delivery_candidates).toEqual([next])
    } else expect(calls[3]!.ctx.reference_artifacts).toBeUndefined()
    if (mode === 'stale-check') {
      expect(() => decideDelivery(h, task.id)).toThrow()
      expect(read().delivery?.manifest).toBeUndefined()
    } else {
      const done = decideDelivery(h, task.id)
      expect(done.task.stage).toBe('completed')
      expect(done.delivery?.manifest?.artifact_ids).toEqual([next.id])
      expect(done.delivery?.manifest?.receipt_ids).not.toContain(first.id)
      expect(done.delivery?.receipts?.[0]).toEqual(first)
    }
  } finally { await h.close() }
}, 240_000)

it.each(['authorized', 'unauthorized'] as const)('WS-R1 preserves separate verifier notes without publishing them (%s)', async mode => {
  const { h, calls } = setup(call => {
    if (call.role === 'verifier') writeFileSync(join(call.root, 'review.md'), 'independent report')
  })
  try {
    const { task } = h.prepare([survey, { ...review, write_paths: mode === 'authorized' ? ['review.md'] : [] }])
    h.effects.start()
    await h.effects.idle()
    const read = () => h.engine.taskGroup(task.id, task.owner)
    expect(calls, read().task.blocker).toHaveLength(2)
    if (mode === 'authorized') {
      expect(read().task.stage, read().task.blocker).toBe('verifying')
      const done = decideDelivery(h, task.id)
      expect(done.task.stage).toBe('completed')
      expect(done.delivery?.manifest?.artifact_ids).toHaveLength(1)
    } else {
      expect(() => decideDelivery(h, task.id)).toThrow()
      expect(read().delivery?.manifest).toBeUndefined()
    }
    expect(readFileSync(join(calls[1]!.root, 'review.md'), 'utf8')).toBe('independent report')
    expect(readdirSync(h.directory)).toEqual(['.git', 'facts.txt'])
    expect(integrationHead(h.store, task.id)).toBeUndefined()
  } finally { await h.close() }
}, 240_000)

it('WS-R1 uses Codex stdio to independently read the report on both initial and resumed turns', async () => {
  const transport = `
    const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
    const [expected, source, sha] = process.argv.slice(2)
    const send = data => console.log(JSON.stringify(data))
    let thread, action
    require('node:readline').createInterface({ input: process.stdin }).on('line', raw => {
      const { id, method, params } = JSON.parse(raw)
      if (id === undefined) return
      if (method === 'config/read') {
        const config = { windows: { sandbox: 'unelevated' } }
        return send({ id, result: { config, layers: [{ name: { type: 'sessionFlags' }, config }] } })
      }
      if (method === 'thread/start' || method === 'thread/resume') {
        assert.equal(method, expected === 'first' ? 'thread/start' : 'thread/resume')
        if (expected !== 'first') assert.equal(params.threadId, expected)
        action = method
        thread = params.threadId ?? crypto.randomUUID()
        assert.equal(params.cwd, process.cwd())
        assert.equal(params.approvalPolicy, 'never')
        assert.deepEqual(params.config.sandbox_workspace_write.writable_roots, [process.cwd()])
        return send({ id, result: { thread: { id: thread }, cwd: process.cwd(), approvalPolicy: 'never',
          approvalsReviewer: params.approvalsReviewer, sandbox: { type: 'workspaceWrite', writableRoots: [],
            networkAccess: false, excludeTmpdirEnvVar: true, excludeSlashTmp: true } } })
      }
      if (method !== 'turn/start') return send({ id, result: {} })
      assert.equal(params.threadId, thread)
      assert.deepEqual(params.sandboxPolicy.writableRoots, [process.cwd()])
      assert.equal(params.sandboxPolicy.networkAccess, false)
      const input = params.input[0].text
      assert(input.includes(sha) && input.includes(source))
      if (expected === 'first') assert(input.includes('研究输入为 alpha'))
      else assert(input.includes('TEXT-RECHECK'))
      const observed = fs.readFileSync(path.resolve('../..', 'facts.txt'), 'utf8')
      assert.equal(observed, 'alpha')
      const turnId = crypto.randomUUID(), row = { type: 'commandExecution', id: crypto.randomUUID(),
        command: 'synthetic read', status: 'completed', exitCode: 0 }
      const result = { state: 'ready', summary: action, delivery: { files: [], checks: [{ artifact_id: source,
        sha256: sha, method: '读取比对', status: 'passed', evidence: observed }] } }
      send({ id, result: { turn: { id: turnId } } })
      send({ method: 'item/started', params: { threadId: thread, turnId, item: { ...row, status: 'inProgress' } } })
      send({ method: 'item/completed', params: { threadId: thread, turnId, item: row } })
      send({ method: 'turn/completed', params: { threadId: thread, turn: { id: turnId, status: 'completed',
        items: [row, { id: crypto.randomUUID(), type: 'agentMessage', text: JSON.stringify(result) }] } } })
    })
  `
  const turns: { thread: string; turn: string; dir: string; work: string }[] = []
  const h = deliveryHost({ async run(role, raw, schema, signal, config, session) {
    if (role !== 'verifier') return { thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(),
      output: { state: 'ready', summary: text } }
    const ctx = JSON.parse(raw), [source] = ctx.delivery_candidates
    const adapter = new CodexReasoner({ binary: process.execPath, timeout_ms: 8000,
      prefix: [script, turns[0]?.thread ?? 'first', source.id, source.sha256] })
    const result = await adapter.run(role, raw, schema, signal, config, session)
    turns.push({ thread: result.thread_id, turn: result.turn_id, dir: session!.directory, work: ctx.verify_scratch_dir })
    return result
  // Prefer a short scratch directory, but AppData is not an admissible Windows
  // project root. In that case use the same local fixture area as other tasks.
  } }, { path: process.execPath, model: 'controlled' }, true,
  process.platform === 'win32' && /[\\/]AppData[\\/]/i.test(tmpdir()) ? undefined : tmpdir())
  const script = join(dirname(h.filename), 'text.cjs')
  try {
    writeFileSync(script, transport)
    writeFileSync(join(h.directory, 'facts.txt'), 'alpha')
    initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', ['facts.txt'])
    const { task } = h.prepare(steps)
    const read = () => h.engine.taskGroup(task.id, task.owner)
    h.effects.start()
    await h.effects.idle()
    expect(turns, read().task.blocker).toHaveLength(1)
    await h.reopen()
    h.engine.dispatchVerification(task.id, { expected_version: read().task.version, step_id: 'review',
      instruction: 'TEXT-RECHECK' }, deliveryIdentity())
    h.effects.start()
    await h.effects.idle()
    expect(turns, read().task.blocker).toHaveLength(2)
    expect(turns[1]!.thread).toBe(turns[0]!.thread)
    expect(turns[1]!.dir).toBe(turns[0]!.dir)
    expect(turns[1]!.turn).not.toBe(turns[0]!.turn)
    expect(turns[1]!.work).not.toBe(turns[0]!.work)
    expect(read().delivery?.receipts?.map(r => r.raw_report?.summary)).toEqual(['thread/start', 'thread/resume'])
    expect(decideDelivery(h, task.id).task.stage).toBe('completed')
    expect(h.store.keys('workspace-integration:')).toHaveLength(0)
  } finally { await h.close() }
}, 240_000)

it('WS-R1 keeps ordinary file proof and publication for mixed text and path outputs', async () => {
  const { h, calls } = setup(call => {
    if (call.role === 'executor') {
      writeFileSync(join(call.root, 'result.txt'), 'alpha')
      return { state: 'ready', summary: '已生成', delivery: { files: [{ path: 'result.txt', name: 'result' }], checks: [] } }
    }
  })
  try {
    const { task } = h.prepare([survey, { id: 'write', title: '生成', acceptance: '写入调研结果', role: 'executor',
      depends_on: ['survey'], write_paths: ['result.txt'], output_files: ['result.txt'] },
      { ...review, depends_on: ['survey', 'write'], input_files: [{ from_step: 'write', path: 'result.txt' }] }])
    h.effects.start()
    await h.effects.idle()
    expect(calls[2]!.ctx.delivery_candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'result.txt' }), expect.objectContaining({ report_text: text })]))
    expect(integrationHead(h.store, task.id)?.state, h.engine.taskGroup(task.id, task.owner).task.blocker).toBe('published')
    expect(readFileSync(join(h.directory, 'result.txt'), 'utf8')).toBe('alpha')
    expect(decideDelivery(h, task.id).delivery?.manifest?.artifact_ids).toHaveLength(2)
  } finally { await h.close() }
}, 240_000)
