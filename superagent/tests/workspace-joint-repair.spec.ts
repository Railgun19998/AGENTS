/** Synthetic workers in the real dispatch, authorization, review and publication pipeline. */
import { expect, it } from 'vitest'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deliveryHost, deliveryIdentity, decideDelivery } from './fixtures/task-delivery.ts'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'
import { TaskDelivery } from '../src/cluster/delivery.ts'
import { fileObjectId } from '../src/cluster/file-storage.ts'
import { workspaceSha } from '../src/cluster/workspace-files.ts'
import { approvedIntegration, integrateWorkspaces, integrationHead, recordAcceptance } from '../src/cluster/workspace-integration.ts'
import { loadWorkspace, prepareWorkspace, transitionWorkspace } from '../src/cluster/workspace-store.ts'
import type { PlanStep } from '../src/cluster/model.ts'

const file = 'balance.txt', value = '0 kg'
const author: PlanStep = { id: 'author', role: 'executor', title: '输出数值', acceptance: '输出带单位的值',
  depends_on: [], write_paths: [file], output_files: [file] }
const check: PlanStep = { id: 'check', role: 'verifier', title: '核验单位', acceptance: '检查单位',
  depends_on: ['author'], acceptance_items: [{ id: 'unit', outcome: '单位为 kg', required_environment: 'real' }] }
const resolution = '初次读数器错误使用 g，已更正对照单位，独立重新读取原值。'
type Input = { id: string; path?: string; sha256: string }
function report(files: Input[], actual: string, rule: string, clarify: boolean, item = 'unit') {
  const status = actual === '0 ' + rule ? 'passed' : 'failed'
  const resolved = clarify ? { resolution } : {}
  return { files: [], checks: files.map(f => ({ artifact_id: f.id, sha256: f.sha256, status,
    method: '逐字核对和摘要比对', evidence: actual + ' 实测对照 ' + rule, ...resolved })),
    scenarios: [{ item_id: item, artifact_ids: files.map(f => f.id), status, environment: 'real',
      cases: 1, input: file, expected: value, actual, reproduce: '读取文件核对数值和单位', method: '读取文本', untested: '远端', ...resolved }] }
}
type ReviewCase = 'direct' | 'unattested' | 'turn-replay' | 'wrong-thread' | 'no-observation' | 'late-write' | 'replace-private'
async function fixture(error = false, clarify = true, pauseSupplement?: () => void, gap?: 'pending' | 'incomplete', mode?: ReviewCase) {
  const reviews: string[] = []
  const attempts: { thread: string; turn: string; resumed?: string; scratch: string; acceptance: string }[] = []
  const h = deliveryHost({ run: async (role, raw, _, signal, _config, session) => {
    const next = role === 'verifier' && attempts.length > 0
    const thread_id = next && mode === 'wrong-thread' ? crypto.randomUUID() : session!.resumed_thread ?? crypto.randomUUID()
    const turn_id = next && mode === 'turn-replay' ? attempts[0]!.turn : crypto.randomUUID(), dir = session!.directory
    if (role === 'verifier') {
      const input = JSON.parse(raw)
      attempts.push({ thread: thread_id, turn: turn_id, resumed: session!.resumed_thread, scratch: input.verify_scratch_dir,
        acceptance: input.work_item.acceptance })
    }
    if (mode !== 'unattested') {
      session!.event('session.started', { thread_id })
      session!.event('session.turn', { thread_id, turn_id })
    }
    session!.submission?.('accepted')
    const reply = (delivery: unknown) => ({ thread_id, turn_id, output: { state: 'ready', summary: '核对数量', delivery } })
    if (role === 'executor') {
      writeFileSync(join(dir, file), value)
      return reply({ files: [{ name: file, path: file }], checks: [] })
    }
    const inputs = JSON.parse(raw).delivery_candidates as Input[]
    const tool = { name: 'read_file', call_id: crypto.randomUUID(), thread_id, turn_id }
    const observe = !(next && mode === 'no-observation')
    if (observe) session!.event('native.tool', { ...tool, status: 'started' })
    const actual = observe ? readFileSync(join(dir, file), 'utf8') : value
    if (observe) session!.event('native.tool', { ...tool, status: 'completed' })
    if (next && mode === 'late-write') writeFileSync(join(dir, 'unexpected.log'), 'unexpected')
    expect(inputs[0]!.sha256).toBe(workspaceSha(actual))
    reviews.push(dir)
    if (pauseSupplement && reviews.length === 2) {
      pauseSupplement()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    }
    const result = report(inputs, actual, error && reviews.length === 1 ? 'g' : 'kg', clarify && reviews.length > 1)
    if (gap === 'pending' && reviews.length === 1) result.checks[0]!.status = result.scenarios[0]!.status = 'pending'
    if (gap === 'incomplete' && reviews.length === 2) result.scenarios = []
    return reply(result)
  } }, undefined, mode !== 'direct')
  const original = join(h.directory, file)
  writeFileSync(original, 'before')
  writeFileSync(join(h.directory, 'dependency.txt'), 'kg')
  if (mode !== 'direct') initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', [file, 'dependency.txt'])
  const { task } = h.prepare([author, check])
  h.effects.start()
  await h.effects.idle()
  const read = () => h.engine.taskGroup(task.id, task.owner)
  return { h, read, reviews, attempts, original, head: () => integrationHead(h.store, task.id)! }
}

it.each(['direct', 'unattested', 'turn-replay', 'wrong-thread', 'no-observation', 'late-write', 'replace-private'] as const)(
  'supplemental verifier receives a fresh instruction and cannot replay evidence (%s)', async mode => {
    const { h, read, reviews, attempts, head, original } = await fixture(false, true, undefined, undefined, mode)
    try {
      const { task, delivery } = read(), id = task.id
      const first = h.store.tickets.get(task.ticket_ids[1]!)!.assignments.at(-1)!
      const work = first.native!.workspace && loadWorkspace(h.store, first.native!.workspace.id)
      const initial = work && head()
      const originalId = fileObjectId(original)
      await h.reopen()
      if (mode === 'replace-private') {
        const target = join(reviews[0]!, file)
        renameSync(target, target + '.old')
        writeFileSync(target, value)
      }
      const instruction = '按原始字节重新核对单位。'
      h.engine.dispatchVerification(id, { expected_version: task.version, step_id: 'check', instruction }, deliveryIdentity())
      h.effects.start()
      await h.effects.idle()
      expect(attempts).toHaveLength(mode === 'replace-private' ? 1 : 2)
      if (attempts[1]) {
        expect(attempts[1].acceptance).toContain(instruction)
        expect(attempts[1].scratch).not.toBe(attempts[0]!.scratch)
        expect(attempts[1].resumed).toBe(mode === 'unattested' ? undefined : attempts[0]!.thread)
      }
      expect(read().delivery!.receipts![0]).toEqual(delivery!.receipts![0])
      expect(read().delivery!.manifest).toBeUndefined()
      expect(readFileSync(original, 'utf8')).toBe(value)
      expect(fileObjectId(original)).toBe(originalId)
      if (work && initial) {
        expect(loadWorkspace(h.store, work.id)).toMatchObject({ key: first.id, state: 'delivered',
          sealed: work.sealed, directoryId: work.directoryId, refs: [] })
        expect(head().journal).toEqual(initial.journal)
        expect(head().proofs[0]).toEqual(initial.proofs[0])
      }
      if (mode === 'direct' || mode === 'unattested') {
        expect(reviews[1] === reviews[0]).toBe(mode === 'direct')
        expect(read().delivery!.checks).toHaveLength(2)
        expect(decideDelivery(h, id).task.stage).toBe('completed')
      } else {
        expect(head().proofs).toHaveLength(1)
        if (mode === 'no-observation') expect(read().delivery!.receipts!.at(-1)!.review_reason).toContain('实测')
        else if (mode === 'replace-private') expect(read().task.stage).toBe('waiting_input')
        else {
          const failed = h.store.tickets.get(read().task.ticket_ids.at(-1)!)!.assignments.at(-1)!
          expect(failed.report?.state).toBe('blocked')
          expect(failed.native?.state).toBe('interrupted')
          if (mode !== 'late-write') expect(failed.native?.resumption).toBe('unconfirmed')
          expect(read().delivery!.receipts).toHaveLength(1)
        }
      }
    } finally { await h.close() }
  }, 240_000)

it.each(['published', 'clarify', 'no-reason', 'changed', 'replaced', 'revoked', 'delivered', 'candidate', 'lost-target', 'lost-reviewer'] as const)(
  'F05 F06 J12 J29 J31 J34 independent supplement against the exact handoff (%s)', async mode => {
    const failed = ['clarify', 'no-reason', 'candidate'].includes(mode)
    const { h, read, head, reviews, original } = await fixture(failed, mode !== 'no-reason')
    try {
      const first = head(), { task } = read(), id = task.id, key = deliveryIdentity()
      const dispatch = () => h.engine.dispatchVerification(id, { expected_version: task.version, step_id: 'check' }, key)
      expect(first.state).toBe(failed ? 'failed' : 'published')
      expect(readFileSync(original, 'utf8')).toBe(failed ? 'before' : value)
      const object = fileObjectId(original)
      await h.reopen()
      if (mode === 'changed') writeFileSync(original, '用户改动')
      if (mode === 'replaced') { renameSync(original, original + '.old'); writeFileSync(original, value) }
      if (mode === 'revoked') h.store.cluster.grants.revoke(task.grant_id!, new Date().toISOString())
      if (mode === 'delivered') decideDelivery(h, id)
      if (mode === 'candidate') writeFileSync(join(first.directory, file), 'other')
      if (mode === 'lost-target') renameSync(first.directory, first.directory + '.moved')
      if (mode === 'lost-reviewer') renameSync(reviews[0]!, reviews[0]! + '.moved')
      const options = h.engine.decisionOptions(id, task.owner)
      if (!['published', 'clarify', 'no-reason'].includes(mode)) {
        expect(options.verification).toEqual([])
        expect(dispatch).toThrow()
        expect(read().task.ticket_ids).toEqual(task.ticket_ids)
        expect(reviews).toHaveLength(1)
        expect(readFileSync(original, 'utf8')).toBe(mode === 'changed' ? '用户改动' : mode === 'candidate' ? 'before' : value)
        return
      }
      expect(options.verification).toContain('check')
      expect(dispatch().task.ticket_ids).toHaveLength(3)
      expect(dispatch().task.ticket_ids).toHaveLength(3)
      h.effects.start()
      await h.effects.idle()
      expect(reviews, read().task.blocker).toHaveLength(2)
      expect(new Set([...reviews, h.directory, first.directory]).size, read().task.blocker).toBe(3)
      expect(reviews[1]).toBe(reviews[0])
      const [initial, next] = read().task.ticket_ids.slice(1).map(id => h.store.tickets.get(id)!.assignments.at(-1)!)
      expect(next!.id).not.toBe(initial!.id)
      expect(next!.native!.turn_id).not.toBe(initial!.native!.turn_id)
      expect(next!.resumeSourceId).toBe(initial!.id)
      expect(next!.native).toMatchObject({ resumption: 'confirmed', thread_id: initial!.native!.thread_id, workspace: initial!.native!.workspace })
      const after = head(), state = read().delivery!
      expect(after.id).toBe(first.id)
      expect(after.digest).toBe(first.digest)
      expect(after.proofs[0]).toEqual(first.proofs[0])
      expect(state.manifest).toBeUndefined()
      expect(state.checks.map(c => c.sha256)).toEqual([workspaceSha(value), workspaceSha(value)])
      if (mode === 'no-reason') {
        expect(after.state).toBe('failed')
        expect(readFileSync(original, 'utf8')).toBe('before')
        expect(state.checks.at(-1)!.review_reason).toBeTruthy()
        expect(() => decideDelivery(h, id)).toThrow()
        return
      }
      expect(after.state).toBe('published')
      expect(after.proofs).toHaveLength(2)
      expect(after.proofs[1]!.passed).toBe(true)
      if (mode === 'clarify') {
        expect(after.proofs[1]!.resolves).toEqual([state.checks[0]!.id, state.scenarios![0]!.id])
        expect(state.progress!.accepted).toBe(1)
      } else {
        expect(after.journal).toEqual(first.journal)
        expect(fileObjectId(original)).toBe(object)
      }
      expect(readFileSync(original, 'utf8')).toBe(value)
      expect(decideDelivery(h, id).task.stage).toBe('completed')
    } finally { await h.close() }
  }, 240_000)

it.each(['disabled', 'pending', 'wrong-root'] as const)('rejects an unavailable verifier before spending the supplement (%s)', async mode => {
  const { h, read, attempts } = await fixture(false, true, undefined, undefined, 'direct')
  try {
    const { task } = read(), source = h.store.tickets.get(task.ticket_ids[1]!)!, original = source.assignments.at(-1)!
    if (mode === 'disabled') {
      const { id, version, ...profile } = h.settings.agents().find(a => a.id === 'verifier')!
      h.settings.saveAgent(id, { ...profile, enabled: false, expected_version: version }, deliveryIdentity())
    } else if (mode === 'pending') {
      h.store.set('native-peer-pending:' + original.id, { question_id: 'in-flight', thread: original.native!.thread_id })
    } else {
      expect(original.native!.verificationRootId).toBe(fileObjectId(h.directory))
      original.native!.verificationRootId = fileObjectId(join(h.directory, file))
      h.store.tickets.save(source)
    }
    expect(h.engine.canVerify(task.id)).toBe(false)
    expect(() => h.engine.dispatchVerification(task.id, { expected_version: task.version, step_id: 'check' }, deliveryIdentity())).toThrow()
    expect(read().task.ticket_ids).toEqual(task.ticket_ids)
    expect(attempts).toHaveLength(1)
  } finally { await h.close() }
}, 240_000)

it.each(['pending', 'incomplete'] as const)('F06 missing observations and unresolved counterexamples remain distinct (%s)', async gap => {
  const { h, read, head, original } = await fixture(gap === 'incomplete', true, undefined, gap)
  try {
    const { task } = read()
    h.engine.dispatchVerification(task.id, { expected_version: task.version, step_id: 'check' }, deliveryIdentity())
    await h.effects.idle()
    expect(read().delivery!.checks.map(row => row.status)).toEqual([gap === 'pending' ? 'pending' : 'failed', 'passed'])
    expect(read().delivery?.manifest).toBeUndefined()
    if (gap === 'incomplete') {
      expect(head().state).toBe('failed')
      expect(readFileSync(original, 'utf8')).toBe('before')
      expect(read().delivery?.stages?.[0]?.gaps.length).toBeGreaterThan(0)
      expect(() => decideDelivery(h, task.id)).toThrow()
    } else {
      expect(head().state, JSON.stringify(read().delivery?.stages)).toBe('published')
      expect(head().proofs.map(p => p.passed)).toEqual([false, true])
      expect(readFileSync(original, 'utf8')).toBe(value)
    }
  } finally { await h.close() }
}, 240_000)

it.each(['untouched', 'changed'])('F05 J11 recheck the published handoff on paused supplement recovery (%s)', async mode => {
  const entered = Promise.withResolvers<void>()
  const { h, read, original, reviews, head } = await fixture(false, true, entered.resolve)
  try {
    const { task } = read(), id = task.id, journal = head().journal
    const version = () => ({ expected_version: read().task.version })
    h.engine.dispatchVerification(id, { ...version(), step_id: 'check' }, deliveryIdentity())
    await Promise.race([entered.promise, h.effects.idle()])
    expect(reviews).toHaveLength(2)
    h.engine.pauseTaskExecution(id, version(), deliveryIdentity())
    await h.effects.idle()
    if (mode === 'changed') writeFileSync(original, 'owner')
    const check = read().resume_check
    expect(check?.ok, JSON.stringify(check)).toBe(mode === 'untouched')
    const resume = () => h.engine.resumeTaskExecution(id, version(), deliveryIdentity())
    if (mode === 'changed') expect(resume).toThrow()
    else resume()
    await h.effects.idle()
    expect(head().journal).toEqual(journal)
    expect(reviews).toHaveLength(mode === 'changed' ? 2 : 3)
    expect(readFileSync(original, 'utf8')).toBe(mode === 'changed' ? 'owner' : value)
    if (mode === 'untouched') {
      expect(reviews[2]).toBe(reviews[1])
      expect(head().proofs).toHaveLength(2)
      expect(decideDelivery(h, id).task.stage).toBe('completed')
    }
  } finally { await h.close() }
}, 240_000)

it.each(['before', 'during', 'after', 'replace', 'edit', 'restore', 'dependency-restore', 'revoke', 'evidence', 'interrupt'] as const)(
  'F09 J25 J29 J31 J34 a file observation cannot consume or replay a decision (%s)', async mode => {
    const { h, read, original } = await fixture()
    try {
      const { task } = read(), id = task.id, delivery = new TaskDelivery(h.store, () => new Date().toISOString())
      const identity = deliveryIdentity(), abort = new AbortController()
      const decision = { action: 'deliver' as const, basis: delivery.decisionBasis(task), explanation: '核对完成',
        thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(), at: new Date().toISOString() }
      if (mode !== 'before') expect(delivery.checking(id, [file])).toBe(true)
      if (mode === 'after') delivery.refresh(id)
      expect(delivery.decisionBasis(task)).toBe(decision.basis)
      const submit = () => h.engine.deliverTask(id, task.version, decision, undefined, identity)
      const run = () => delivery.withFileReview(task, decision, undefined, abort.signal, submit)
      const pending = run()
      if (mode !== 'before' && mode !== 'after') {
        expect(delivery.state(id).pending_decision?.decision).toEqual(decision)
        expect(delivery.state(id).manifest).toBeUndefined()
      }
      if (mode === 'replace') { renameSync(original, original + '.old'); writeFileSync(original, value) }
      if (mode === 'edit' || mode === 'restore') writeFileSync(original, 'external')
      if (mode === 'restore') writeFileSync(original, value)
      if (mode === 'dependency-restore') {
        const dep = join(h.directory, 'dependency.txt')
        writeFileSync(dep, 'g')
        writeFileSync(dep, 'kg')
        expect(delivery.decisionBasis(task)).not.toBe(decision.basis)
      }
      if (mode === 'revoke') h.store.cluster.grants.revoke(task.grant_id!, new Date().toISOString())
      if (mode === 'evidence') h.store.cluster.deliveries.save(id, { ...delivery.state(id), scenarios: [] })
      if (mode === 'interrupt') abort.abort()
      if (['before', 'during', 'after'].includes(mode)) {
        expect((await pending).task.stage).toBe('completed')
        const manifest = read().delivery!.manifest!
        expect(manifest.master_decision).toEqual(decision)
        expect(submit().delivery!.manifest!.hash).toBe(manifest.hash)
        expect(read().events.filter(e => e.type === 'delivery.completed')).toHaveLength(1)
      } else {
        await expect(pending).rejects.toThrow()
        expect(read().delivery!.manifest).toBeUndefined()
      }
      expect(delivery.state(id).pending_decision).toBeUndefined()
      expect(readFileSync(original, 'utf8')).toBe(mode === 'edit' ? 'external' : value)
    } finally { await h.close() }
  }, 240_000)

it('F09 J33 a cold reopen closes an uncommitted review exactly once without executing the decision', async () => {
  const { h, read, original } = await fixture()
  try {
    const { task, delivery } = read()
    const decision = { action: 'deliver' as const,
      basis: new TaskDelivery(h.store, () => new Date().toISOString()).decisionBasis(task),
      explanation: '核对完成', thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(), at: new Date().toISOString() }
    h.store.cluster.deliveries.save(task.id, { ...delivery!, pending_decision: {
      decision, version: task.version, reason: '等待核查',
    } })
    for (let i = 0; i < 2; i++) {
      await h.reopen()
      const current = read()
      expect(current.delivery!.pending_decision).toBeUndefined()
      expect(current.delivery!.manifest).toBeUndefined()
      expect(current.events.filter(e => e.type === 'delivery.wait_cancelled')).toHaveLength(1)
      expect(current.task.stage).toBe(task.stage)
      expect(readFileSync(original, 'utf8')).toBe(value)
    }
  } finally { await h.close() }
}, 240_000)

it.each(['abc', 'bac', 'cab', 'acb'] as const)('F02 two pending conflicts survive unrelated integration and reopen (%s)', async order => {
  const h = deliveryHost({ run: async () => { throw Error('unexpected model') } }, undefined, true)
  try {
    for (const p of 'abc') writeFileSync(join(h.directory, p), 'base')
    initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', ['a', 'b', 'c'])
    const { task, envelope } = h.prepare([author, check])
    const scope = approvedIntegration(task, envelope!), valid = () => true
    const sources = [...order].map(actor => {
      const work = prepareWorkspace(h.store, { ...scope, key: actor, writes: [actor], valid })
      transitionWorkspace(h.store, work.id, 'running')
      writeFileSync(join(work.directory, actor), 'member')
      transitionWorkspace(h.store, work.id, 'stopped')
      return { id: work.id, actor }
    })
    for (const p of 'ab') writeFileSync(join(h.directory, p), 'owner')
    const current = () => h.engine.taskGroup(task.id, task.owner).integration!
    for (const next of sources) {
      const before = current(), prior = integrationHead(h.store, task.id)?.sources ?? []
      integrateWorkspaces(h.store, scope, [...prior, next], valid)
      if (next.actor === 'c' && before) expect(current().basis).toBe(before.basis)
    }
    const basis = current().basis
    await h.reopen()
    expect(current()).toMatchObject({ basis, state: 'conflict', count: 2, can_decide: true })
    expect(current().conflicts.map(c => c.path).sort()).toEqual(['a', 'b'])
    const head = integrationHead(h.store, task.id)!
    expect(readFileSync(join(head.directory, 'c'), 'utf8')).toBe('member')
    expect(() => recordAcceptance(h.store, head.id, { digest: head.digest, reviewer: 'other', assignment: 'review',
      environment: 'test', evidence: 'checked', paths: head.paths, passed: true }, valid)).toThrow()
    const submit = () => h.engine.requestTaskPlan(task.id, { expected_version: task.version,
      workspace_choice: basis, feedback: '保留甲乙两处的用户版本' }, deliveryIdentity())
    if (order === 'acb') {
      const other = current().conflicts.find(c => c.path === 'b')!.basis!
      writeFileSync(join(h.directory, 'a'), 'owner2')
      expect(current().stale).toBe(true)
      expect(submit).toThrow()
      const scoped = h.engine.requestTaskPlan(task.id, { expected_version: task.version,
        workspace_choice: other, feedback: '仅处理乙的取舍' }, deliveryIdentity())
      expect(scoped.task.planning?.workspace_paths).toEqual(['b'])
      writeFileSync(join(h.directory, 'a'), 'owner3')
      expect(h.engine.beginTaskPlanning(task.id, scoped.task.planning!.id)?.planning?.state).toBe('running')
    } else expect(submit().task.planning?.workspace_choice).toBe(basis)
  } finally { await h.close() }
}, 240_000)

it('J40 survey, pause, peer answer, unrelated last merge, revision, clarification, post-publication check and decision', async () => {
  const enter = Promise.withResolvers<void>(), unit = '单位按 kg 记录'
  let phase: 'pause' | 'conflict' | 'repair' = 'pause', asked = false, answers = 0
  let survey = '', resumed = '', attempts = 0
  const audits: string[] = []
  const side = 'note.txt'
  const steps: PlanStep[] = [
    { id: 'survey', title: '调研单位', role: 'researcher', acceptance: '查阅计量规则', depends_on: [], write_paths: [] },
    { ...author, depends_on: ['survey'] },
    { id: 'notes', title: '整理说明', role: 'document_builder', acceptance: '整理说明', depends_on: ['survey'],
      output_files: [side], write_paths: [side] },
    { ...check, depends_on: ['author', 'notes'] },
    { ...check, id: 'amount', title: '核验数量', acceptance: '独立核对数量为零', depends_on: ['author', 'notes'],
      acceptance_items: [{ id: 'zero', outcome: '数量为零', required_environment: 'real' }] },
  ]
  const h = deliveryHost({ run: async (role, raw, _, signal, _config, session) => {
    const ctx = JSON.parse(raw), dir = session!.directory
    const thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    session!.submission?.('accepted')
    const answer = (output: unknown) => ({ thread_id, turn_id, output })
    const ready = (delivery?: unknown) => answer({ state: 'ready', summary: unit, delivery })
    if (ctx.peer_question) {
      answers++
      expect(session).toMatchObject({ directory: survey, read_only: true, network_access: false })
      return answer({ answer: unit })
    }
    if (role === 'researcher') { survey = dir; return ready() }
    if (role === 'executor') {
      attempts++
      if (phase === 'pause') {
        resumed = dir
        enter.resolve()
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        return ready()
      }
      if (phase === 'conflict') {
        expect(dir).toBe(resumed)
        expect(session!.resumed_thread).toBeTruthy()
        if (!asked) { asked = true; return answer({ message: '@survey 数值应如何标注单位？' }) }
        expect(ctx.peer_note).toContain(unit)
      }
      const item = { id: crypto.randomUUID(), type: 'fileChange', changes: [{ path: file, kind: { type: 'update' } }] }
      session!.event('item/started', { item, threadId: thread_id, turnId: turn_id })
      writeFileSync(join(dir, file), value)
      session!.event('item/completed', { item: { ...item, status: 'completed' }, threadId: thread_id, turnId: turn_id })
      if (phase === 'conflict') writeFileSync(join(h.directory, file), 'owner')
      return ready({ files: [{ name: file, path: file }], checks: [] })
    }
    if (role === 'document_builder') {
      writeFileSync(join(dir, side), unit)
      return ready({ files: [{ name: side, path: side }], checks: [] })
    }
    const files = ctx.delivery_candidates as Input[], original = ctx.work_item.depends_on[0]
    const step = ['check', 'amount'].includes(ctx.work_item.id) ? ctx.work_item.id : original
    const second = audits.includes(step)
    audits.push(step)
    const tool = { name: 'read_file', call_id: crypto.randomUUID(), thread_id, turn_id }
    session!.event('native.tool', { ...tool, status: 'started' })
    for (const f of files) expect(workspaceSha(f.path ? readFileSync(join(dir, f.path)) : unit)).toBe(f.sha256)
    session!.event('native.tool', { ...tool, status: 'completed' })
    return ready(report(files, readFileSync(join(dir, file), 'utf8'), step === 'check' && !second ? 'g' : 'kg',
      second && step === 'check', step === 'check' ? 'unit' : 'zero'))
  } }, undefined, true)
  try {
    const original = join(h.directory, file)
    writeFileSync(original, 'before')
    initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', [file])
    const { task } = h.prepare(steps), id = task.id
    const read = () => h.engine.taskGroup(id, task.owner), version = () => ({ expected_version: read().task.version })
    h.effects.start()
    await Promise.race([enter.promise, h.effects.idle()])
    expect(attempts, JSON.stringify(read().task)).toBe(1)
    h.engine.pauseTaskExecution(id, version(), deliveryIdentity())
    await h.effects.idle()
    phase = 'conflict'
    h.engine.resumeTaskExecution(id, version(), deliveryIdentity())
    await h.effects.idle()
    const pending = read()
    expect(answers, JSON.stringify(pending.task)).toBe(1)
    expect(pending.integration).toMatchObject({ state: 'conflict', count: 1, can_decide: true })
    expect(integrationHead(h.store, id)?.paths).toContain(side)
    expect(readFileSync(original, 'utf8')).toBe('owner')
    const feedback = '按核实的单位把数值改为 0 kg，保留说明。'
    const draft = h.engine.requestTaskPlan(id, { ...version(), workspace_choice: pending.integration!.basis, feedback }, deliveryIdentity())
    const job = h.engine.beginTaskPlanning(id, draft.task.planning!.id)!
    h.engine.finishTaskPlanning(id, job.planning!.id, {
      revision_request: { reason: feedback, actions: steps.map(s => ({ step_id: s.id,
        action: s.role === 'verifier' ? 'reverify' : 'modify', session: 'new' })) },
      steps: [{ id: 'author', acceptance: feedback }],
    }, { role: 'orchestrator', runtime: 'codex_app_server', thread_id: 'test', turn_id: 'review' })
    const proposal = read()
    expect(proposal.pending_plan?.workspace_choice, proposal.task.planning?.error).toBe(pending.integration!.basis)
    phase = 'repair'
    h.engine.approveTaskStage(id, { ...version(), stage: 'plan', decision: 'approve',
      target_hash: proposal.pending_plan!.hash, execution_hash: proposal.pending_envelope!.hash }, deliveryIdentity())
    await h.effects.idle()
    expect(read().integration?.state, JSON.stringify(read().task)).toBe('failed')
    expect(readFileSync(original, 'utf8')).toBe('owner')
    for (const step_id of ['check', 'amount']) {
      const request = { ...version(), step_id }, key = deliveryIdentity()
      h.engine.dispatchVerification(id, request, key)
      h.engine.dispatchVerification(id, request, key)
      await h.effects.idle()
      expect(read().integration?.state, JSON.stringify([read().task, read().delivery?.stages])).toBe('published')
      expect(read().delivery?.manifest).toBeUndefined()
      expect(readFileSync(original, 'utf8')).toBe(value)
    }
    expect(audits).toEqual(['check', 'amount', 'check', 'amount'])
    expect(read().events.filter(e => e.type === 'verification.dispatched')).toHaveLength(2)
    expect(read().events.filter(e => e.type === 'execution.rework')).toHaveLength(0)
    expect(readFileSync(join(h.directory, side), 'utf8')).toBe(unit)
    expect(decideDelivery(h, id).task.stage).toBe('completed')
    expect(read().events.filter(e => e.type === 'delivery.completed')).toHaveLength(1)
    expect(read().delivery?.progress?.accepted).toBe(2)
  } finally { await h.close() }
}, 240_000)
