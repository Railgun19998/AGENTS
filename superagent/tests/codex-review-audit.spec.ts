import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { observeTools } from '../src/executor/tool-audit.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { codexAudit } from '../src/executor/adapters/codex-tools.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const session = { threadId: 'thread', turnId: 'turn' }
it('attributes a relative native patch to its approved command directory throughout the turn', () => {
  const root = process.cwd(), directory = join(root, 'deploy')
  const edit = { type: 'fileChange', id: 'edit', changes: [{ path: 'config.py' }, { path: join(root, 'server', 'config.py') }] }
  const expected = [{ path: join(directory, 'config.py') }, { path: join(root, 'server', 'config.py') }]
  for (const event of ['item/started', 'item/completed'])
    expect(codexAudit(event, { item: edit }, directory).item.changes).toEqual(expected)
  expect(codexAudit('turn/completed', { turn: { items: [edit] } }, directory).turn.items[0].changes).toEqual(expected)
  expect(edit.changes[0]!.path).toBe('config.py')
})
const item = { id: 'exec-1', type: 'commandExecution', status: 'completed', exitCode: 0 }
const start = 'item/autoApprovalReview/started', end = 'item/autoApprovalReview/completed'
const review = (status: string, fields = {}) => ({ ...session, reviewId: 'review-1', targetItemId: item.id,
  startedAtMs: 1, ...(status !== 'inProgress' && { completedAtMs: 2, decisionSource: 'agent' }),
  action: { type: 'command', command: 'PRIVATE-ARGUMENTS' }, review: { status, rationale: 'PRIVATE-REASON' }, ...fields })

function observe() {
  const tools = observeTools()
  tools.event('session.started', { thread_id: session.threadId })
  tools.event('session.turn', { turn_id: session.turnId })
  return { ...tools, check: () => tools.finish({} as never, [], { scope_id: 'test', files: [], partial: false }) }
}

it('joins out-of-order Guardian and tool lifecycles without treating approved commands as replay-safe', () => {
  const t = observe()
  t.event(start, review('inProgress'))
  t.event(end, review('approved'))
  t.event('item/started', { ...session, item: { ...item, status: 'inProgress' } })
  for (const type of ['execve', 'writeStdin', 'networkAccess']) {
    const fields = { reviewId: type, action: { type }, targetItemId: type === 'networkAccess' ? null : item.id }
    t.event(start, review('inProgress', fields))
    t.event(end, review('approved', fields))
  }
  t.event('item/commandExecution/outputDelta', { ...session, itemId: item.id, delta: 'PRIVATE-OUTPUT' })
  t.event('item/completed', { ...session, item })
  t.event('turn/completed', { threadId: session.threadId, turn: { id: session.turnId, items: [item] } })
  expect(t.check()).toMatchObject({ complete: true, denied: false, unsafe: true, audit: { pending: 0, unknown: 1 }, issues: [] })
})

it.each([
  ['missing-start', 'review_missing_start'], ['missing-end', 'review_missing_end'],
  ['duplicate-start', 'review_duplicate_start'], ['duplicate-end', 'review_duplicate_end'],
  ['identity', 'review_mismatch'], ['wrong-turn', 'review_session_mismatch'], ['wrong-thread', 'review_session_mismatch'],
  ['mismatch', 'review_target_mismatch'], ['missing-tool', 'review_missing_target'], ['partial-tool', 'tool_missing_end'],
  ['missing-status', 'review_target_unconfirmed'], ['declined', 'tool_declined'], ['unknown', 'review_invalid_end'], ['orphan', 'review_invalid'],
])('quarantines %s approval evidence and retains its diagnostic keys', (mode, code) => {
  const t = observe(), override = mode === 'mismatch' ? { action: { type: 'applyPatch' } } : {}
  if (mode !== 'missing-start') t.event(start, review('inProgress', override))
  if (mode === 'duplicate-start') t.event(start, review('inProgress'))
  if (mode !== 'missing-end') t.event(end, review(mode === 'unknown' ? 'unrecognized' : 'approved', {
    ...override, ...mode === 'identity' && { targetItemId: 'other' }, ...mode === 'wrong-turn' && { turnId: 'other' },
    ...mode === 'wrong-thread' && { threadId: 'other' }, ...mode === 'orphan' && { targetItemId: null },
  }))
  if (mode === 'duplicate-end') t.event(end, review('approved'))
  if (mode !== 'missing-tool') {
    t.event('item/started', { ...session, item })
    if (mode !== 'partial-tool') t.event('item/completed', { ...session, item: { ...item,
      status: mode === 'declined' ? 'declined' : mode === 'missing-status' ? undefined : item.status } })
  }
  const result = t.check()
  expect(result).toMatchObject({ complete: false, unsafe: true })
  expect(result.issues).toContainEqual(expect.objectContaining({ code }))
  expect(t.completedEdits()).toEqual([])
  expect(JSON.stringify(result)).not.toContain('PRIVATE')
})

it('retains only verified edit IDs and paths, invalidating them on a later conflicting receipt', () => {
  const t = observe(), file = { id: 'edit', type: 'fileChange', status: 'completed', changes: [{ path: 'report.md' }] }
  const fields = { targetItemId: file.id, action: { type: 'applyPatch' } }
  t.event(start, review('inProgress', fields))
  t.event(end, review('approved', fields))
  t.event('item/started', { ...session, item: file })
  t.event('item/completed', { ...session, item: file })
  expect(t.completedEdits()).toEqual([{ item_id: 'edit', paths: ['report.md'] }])
  t.event(end, review('denied', fields))
  expect(t.completedEdits()).toEqual([])
})

// Controlled stdio peer, real Codex adapter, dispatcher and SQLite. No account or network.
it.each(['approved', 'denied', 'timedOut', 'aborted', 'missing', 'recovered'])('records a redacted %s verdict before verifier acceptance', async mode => {
  const status = mode === 'recovered' ? 'missing' : mode
  let adapter: CodexReasoner
  let late: (verdict: string) => void
  let investigations = 0
  const h = deliveryHost({ async run(role, input, _schema, signal, config, session) {
    if (role !== 'verifier') return { thread_id: 'producer', turn_id: 'build', output: { state: 'ready', summary: '检查对象' } }
    if (++investigations === 2) {
      const file = JSON.parse(input).delivery_candidates[0]
      const item = { type: 'imageView', id: 'observation' }
      session!.event('item/started', { item })
      session!.event('item/completed', { item: { ...item, status: 'completed' } })
      return { thread_id: 'fresh', turn_id: 'inspect', output: { state: 'ready', summary: '新会话复核', delivery: { files: [],
        checks: [{ artifact_id: file.id, sha256: file.sha256, status: 'passed', method: '复核', evidence: '新依据' }] } } }
    }
    late = verdict => session!.event(end, review(verdict))
    // Review historical Guardian journals after the adapter switch. Only the
    // old permission record is synthesized. Keep all live protocol checks.
    const result = await adapter.run(role, input, { type: 'object' }, signal, config, { ...session!,
      event(type, data, thread) {
        if (type === 'session.permissions') {
          expect(data).toMatchObject({ mode: 'auto', reviewer: 'user' })
          data = { ...data, reviewer: 'auto_review' }
        }
        session!.event(type, data, thread)
      } })
    const file = JSON.parse(input).delivery_candidates[0]
    return { ...result, output: { state: 'ready', summary: '独立核查', delivery: { files: [], checks: [
      { artifact_id: file.id, sha256: file.sha256, status: 'passed', method: '核对', evidence: '实测相符' },
    ] } } }
  } }, { path: process.execPath, model: 'controlled' })
  try {
    const script = join(h.directory, 'codex.cjs')
    const frames = [{ method: start, params: review('inProgress') },
      ...status === 'missing' ? [] : [{ method: end, params: review(status) }],
      { method: 'item/started', params: { ...session, item: { ...item, status: 'inProgress' } } },
      { method: 'item/completed', params: { ...session, item } },
      { method: 'turn/completed', params: { threadId: session.threadId, turn: { id: session.turnId, status: 'completed',
        items: [item, { type: 'agentMessage', id: 'msg', text: '{}' }] } } }]
    writeFileSync(script, `
      const send = data => console.log(JSON.stringify(data))
      require('node:readline').createInterface({ input:process.stdin }).on('line', line => {
        const {id,method} = JSON.parse(line)
        if (method === 'thread/start') return send({id,result:{thread:{id:'thread'},sandbox:{type:'workspaceWrite'},
          approvalPolicy:'on-request',approvalsReviewer:'user'}})
        if (method === 'turn/start') {
          const chunk = [{id,result:{turn:{id:'turn'}}}, ...${JSON.stringify(frames)}]
          process.stdout.write(chunk.map(frame => JSON.stringify(frame)).join('\\n') + '\\n')
        } else if (id) send({id,result:{}})
      })`)
    adapter = new CodexReasoner({ binary: process.execPath, prefix: [script], timeout_ms: 8000 })
    const { id } = h.prepare().task
    h.effects.start()
    await h.effects.idle()
    const task = h.engine.taskGroup(id, 'local-owner'), receipt = task.delivery?.receipts?.[0]
    expect(receipt, task.task.blocker).toBeTruthy()
    const events = h.store.cluster.events.list(0, id, 500)
    const timeline = events.filter(e => e.data.assignment_id === receipt!.assignment_id).map(e => e.type)
    expect(timeline.filter(type => type === 'native.session.turn')).toHaveLength(1)
    expect(timeline.indexOf('native.session.turn')).toBeLessThan(timeline.indexOf('native.item/started'))
    const saved = events.filter(row => row.type.startsWith('native.item/autoApprovalReview/'))
    expect(saved).toHaveLength(status === 'missing' ? 1 : 2)
    const audit = events.find(row => row.type === 'native.tool_audit')?.data
    expect(audit).toMatchObject({ complete: status === 'approved', denied: status === 'denied',
      step_id: 'verify', thread_id: 'thread', turn_id: 'turn', ticket_id: receipt!.ticket_id,
      assignment_id: receipt!.assignment_id, artifact_ids: [receipt!.inputs[0]!.artifact_id] })
    expect(JSON.stringify(events)).not.toContain('PRIVATE')
    if (status === 'approved') {
      expect(audit!.issues).toEqual([])
      expect(receipt!.review_reason).toBeUndefined()
      expect(decideDelivery(h, id).task.stage).toBe('completed')
    } else {
      const code = status === 'timedOut' ? 'review_timeout' : status === 'missing' ? 'review_missing_end' : 'review_' + status
      expect(audit!.issues).toContainEqual(expect.objectContaining({ code, item_id: item.id, review_id: 'review-1', turn_id: 'turn' }))
      expect(receipt!.review_reason).toBeTruthy()
      expect(task.delivery?.checks[0]?.review_reason).toBeTruthy()
      expect(task.delivery?.manifest).toBeUndefined()
      const inspect = () => h.engine.reviewTaskEvidence(id, { expected_version: h.store.cluster.groups.get(id)!.version },
        { actor: task.task.owner, idempotency_key: crypto.randomUUID() })
      expect(inspect().delivery?.evidence_reviews?.at(-1)?.outcome).toBe('blocked')
      expect(h.engine.canVerify(id)).toBe(false)
      if (mode === 'recovered') {
        const controls: string[][] = []
        const master = { async run(_role: string, input: string) {
          const ctx = JSON.parse(input)
          if (ctx.purpose === 'task_message') controls.push(ctx.available_controls)
          return { thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(),
            output: { response: { reply: '核对现状', control: null, forward: null } } }
        } }
        const controller = new Orchestrator(h.store, h.engine, master, master, h.effects, undefined, h.dispatcher)
        const probe = async () => {
          controller.message(id, { text: '核查当前可用的验收动作' }, deliveryIdentity())
          await h.effects.idle()
          return controls.at(-1)
        }
        try {
          expect(await probe()).not.toContain('review_evidence')
          h.store.cluster.events.add({ task_group_id: id, at: new Date().toISOString(), version: task.task.version,
            type: 'native.item/autoApprovalReview/completed', data: { assignment_id: 'unrelated' } })
          expect(await probe()).not.toContain('review_evidence')
          late!('approved')
          expect(await probe()).toContain('review_evidence')
          expect(controls).toHaveLength(3)
        } finally { controller.close() }
      } else late!('approved')
      const revised = inspect()
      expect(JSON.stringify(h.store.cluster.events.list(0,id,500))).not.toContain('PRIVATE')
      if (status === 'missing') {
        expect(revised.delivery?.evidence_reviews?.at(-1), JSON.stringify(h.store.cluster.events.list(0,id,200).filter(e =>
          e.data.assignment_id === receipt!.assignment_id).map(e => e.type))).toMatchObject({ outcome: 'supplement', commands: 1 })
        expect(receipt).toMatchObject({ review_cause: 'approval_unconfirmed' })
        expect(h.engine.canVerify(id)).toBe(true)
        const options = h.engine.decisionOptions(id, task.task.owner)
        expect(options.preflight.deliver_with_issues.available).toBe(true)
        expect(options.preflight.warnings?.join(' ')).toContain('验收回执待复核')
        expect(options.verification).toContain('verify')
        if (mode === 'recovered') {
          expect(investigations).toBe(1)
          h.engine.dispatchVerification(id, { expected_version: revised.task.version, step_id: 'verify' },
            { actor: task.task.owner, idempotency_key: crypto.randomUUID() })
          await h.effects.idle()
          expect(investigations).toBe(2)
          const done = decideDelivery(h, id)
          expect(done.task.stage).toBe('completed')
          expect(done.delivery!.manifest!.receipt_ids).not.toContain(receipt!.id)
          expect(done.delivery!.receipts![0]).toEqual(receipt)
          return
        }
        // Text-only historical rows remain reviewable using the same immutable journal.
        const state = h.store.cluster.deliveries.get(id)!
        delete state.receipts![0]!.review_cause
        for (const wording of ['会话、操作终态或副作用尚未核实，已保留原始检查，不放行或自动重试。', 'waiting for review']) {
          state.receipts![0]!.review_reason = wording
          h.store.cluster.deliveries.save(id, state)
          expect(inspect().delivery?.evidence_reviews?.at(-1)?.outcome).toBe('supplement')
        }
        late!('denied')
        expect(h.engine.canVerify(id)).toBe(false)
        expect(inspect().delivery?.evidence_reviews?.at(-1)?.outcome).toBe('blocked')
      } else {
        expect(revised.delivery?.evidence_reviews?.at(-1)?.outcome).toBe('blocked')
        expect(h.engine.canVerify(id)).toBe(false)
      }
      expect(revised.delivery?.manifest).toBeUndefined()
    }
  } finally { await h.close() }
})
