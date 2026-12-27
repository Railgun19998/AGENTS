import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { observeTools } from '../src/executor/tool-audit.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { decideDelivery, deliveryHost } from './fixtures/task-delivery.ts'

const session = { threadId: 'thread', turnId: 'turn' }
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
it.each(['approved', 'denied', 'timedOut', 'aborted', 'missing'])('records a redacted %s verdict before verifier acceptance', async status => {
  let adapter: CodexReasoner
  const h = deliveryHost({ async run(role, input, _schema, signal, config, session) {
    if (role !== 'verifier') return { thread_id: 'producer', turn_id: 'build', output: { state: 'ready', summary: '检查对象' } }
    const result = await adapter.run(role, input, { type: 'object' }, signal, config, session)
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
          approvalPolicy:'on-request',approvalsReviewer:'auto_review'}})
        if (method === 'turn/start') {
          send({id,result:{turn:{id:'turn'}}})
          for (const frame of ${JSON.stringify(frames)}) send(frame)
        } else if (id) send({id,result:{}})
      })`)
    adapter = new CodexReasoner({ binary: process.execPath, prefix: [script], timeout_ms: 8000 })
    const { id } = h.prepare().task
    h.effects.start()
    await h.effects.idle()
    const task = h.engine.taskGroup(id, 'local-owner'), receipt = task.delivery?.receipts?.[0]
    expect(receipt, task.task.blocker).toBeTruthy()
    const events = h.store.cluster.events.list(0, id, 500)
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
    }
  } finally { await h.close() }
})
