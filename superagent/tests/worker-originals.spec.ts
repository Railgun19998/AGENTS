import { expect, it, vi } from 'vitest'
import { deliveryHost } from './fixtures/task-delivery.ts'
import { TaskDelivery } from '../src/cluster/delivery.ts'

it('lets an actual dispatched verifier page the exact frozen report and keeps the saved original unchanged', async () => {
  const original = 'status=failed; measured=0 MPa; untested=null; precision=1.2300 MPa\n' + 'synthetic verified source🙂\n'.repeat(300)
  let read = '', originalHash = '', calls = 0, groupId = ''
  const host = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    calls++
    if (role !== 'verifier') return { thread_id: 'producer', turn_id: 'p', output: { state: 'ready', summary: original } }
    const value = JSON.parse(input), candidate = value.delivery_candidates[0]
    expect(candidate.report_text).toBeUndefined()
    if (candidate.report_projection) expect(JSON.stringify({ report_original: candidate.report_original, report_projection: candidate.report_projection }).length).toBeLessThanOrEqual(3200)
    const source = candidate.report_original
    expect(source.sha256).toBe(candidate.sha256); originalHash = candidate.sha256
    const result = value.worker_original_results?.at(-1)?.result
    if (result) { read += result.text; expect(result.sha256).toBe(originalHash) }
    if (read.length < original.length) return { thread_id: session?.resumed_thread ?? 'verifier', turn_id: 'v', output: { response: {
      action: 'read_worker_original', ref: source.ref, sha256: source.sha256, offset: read.length, length: 6000 } } }
    return { thread_id: 'verifier', turn_id: 'v', output: { response: { state: 'ready', summary: 'Read exact original', delivery: { files: [], checks: [{
      artifact_id: candidate.id, sha256: candidate.sha256, status: 'passed', method: 'exact frozen report', evidence: 'all pages inspected' }] } } } }
  } })
  try {
    const detail = host.prepare(); groupId = detail.task.id; host.effects.start()
    await vi.waitFor(() => expect(host.store.cluster.groups.get(groupId)?.stage).toBe('completed'), { timeout: 12000 })
    expect(read).toBe(original); expect(calls).toBeGreaterThan(3)
    const delivery = new TaskDelivery(host.store, () => ''), candidate = delivery.candidates(groupId)[0]!
    expect(Buffer.from(delivery.file(groupId, candidate.id, 'local-owner').data, 'base64').toString()).toBe(original)
    expect(candidate.sha256).toBe(originalHash)
  } finally { await host.close() }
})

it.each(['forged-ref', 'wrong-hash', 'out-of-page', 'premature-pass', 'revoked'])('rejects %s before an unauthorized read or a summary-only acceptance', async scenario => {
  let reads = 0, taskId = ''
  const original = 'do not silently accept a summary '.repeat(400)
  const host = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    if (role !== 'verifier') return { thread_id: 'producer', turn_id: 'p', output: { state: 'ready', summary: original } }
    reads++
    const candidate = JSON.parse(input).delivery_candidates[0], ref = candidate.report_original
    if (scenario === 'revoked') {
      const group = host.store.cluster.groups.get(taskId)!, grant = host.store.cluster.grants.get(group.grant_id!)!
      host.store.cluster.grants.revoke(grant.id, new Date().toISOString())
    }
    return { thread_id: 'verifier', turn_id: 'v', output: { response: scenario === 'premature-pass'
      ? { state: 'ready', summary: 'only summary read', delivery: { files: [], checks: [{ artifact_id: candidate.id, sha256: candidate.sha256, status: 'passed', method: 'summary', evidence: 'insufficient' }] } }
      : { action: 'read_worker_original', ref: scenario === 'forged-ref' ? 'other-task/private' : ref.ref,
        sha256: scenario === 'wrong-hash' ? 'f'.repeat(64) : ref.sha256, offset: 0, length: scenario === 'out-of-page' ? 6001 : 6000 } } }
  } })
  try {
    taskId = host.prepare().task.id; host.effects.start()
    if (scenario === 'revoked') {
      await vi.waitFor(() => expect(reads).toBe(1)); await host.effects.idle()
      expect(host.store.cluster.grants.get(host.store.cluster.groups.get(taskId)!.grant_id!)?.revoked_at).toBeTruthy()
    } else {
      await vi.waitFor(() => expect(host.store.cluster.groups.get(taskId)?.stage).toBe('waiting_input'), { timeout: 10000 })
      expect(host.store.cluster.groups.get(taskId)?.blocker).toContain(scenario === 'premature-pass'
        ? '工作项冻结候选原文尚未完整读取' : scenario === 'out-of-page' ? '工作项原文分页请求无效或超过预算' : '工作项原文引用越权、失效或版本不匹配')
    }
    expect(reads).toBe(1)
    expect(new TaskDelivery(host.store, () => '').state(taskId).checks).toEqual([])
  } finally { await host.close() }
})
it('does not expose or read a same-task candidate outside the approved handoff and dependency set', async () => {
  let taskId = '', consumerCalls = 0, offered: string[] = [], readUnhanded = false
  const host = deliveryHost({ async run(role, input) {
    if (role !== 'analyst') return { thread_id: role, turn_id: 'p', output: { state: 'ready', summary: (role === 'document_builder' ? 'PRIVATE-B ' : 'PUBLIC-A ') + 'frozen text '.repeat(400) } }
    const value = JSON.parse(input); consumerCalls++; offered = value.delivery_candidates.map((row: any) => row.ticket_id)
    if (value.worker_original_results?.length) { readUnhanded = true; return { thread_id: 'consumer', turn_id: 'v', output: { response: { state: 'ready', summary: 'unauthorized read completed' } } } }
    const privateCandidate = new TaskDelivery(host.store, () => '').candidates(taskId).find(row => host.store.tickets.get(row.ticket_id)?.cluster?.stepId === 'b')!
    return { thread_id: 'consumer', turn_id: 'v', output: { response: { action: 'read_worker_original', ref: `candidate:${privateCandidate.id}:${privateCandidate.sha256}`,
      sha256: privateCandidate.sha256, offset: 0, length: 6000 } } }
  } })
  try {
    const detail = host.prepare([
      { id: 'a', role: 'executor', title: 'A', acceptance: 'A', depends_on: [] },
      { id: 'b', role: 'document_builder', title: 'B private', acceptance: 'B', depends_on: [] },
      { id: 'c', role: 'analyst', title: 'C only A', acceptance: 'C', depends_on: ['a'] },
    ])
    taskId = detail.task.id; host.effects.start(); await host.effects.idle()
    const privateTicket = host.store.cluster.groups.get(taskId)!.ticket_ids.find(id => host.store.tickets.get(id)?.cluster?.stepId === 'b')!
    expect(offered).not.toContain(privateTicket)
    expect(readUnhanded).toBe(false); expect(consumerCalls).toBe(1)
    expect(host.store.cluster.groups.get(taskId)?.stage).toBe('waiting_input')
  } finally { await host.close() }
})
it('keeps the actual middle failure reason, lexical units and missing values in a long single-line report projection', async () => {
  let preview = '', projection: any
  const original = 'prefix filler '.repeat(280) + 'ERROR: blocked because dependency checksum mismatch 0.012300 MPa; untested=null; ' + 'suffix filler '.repeat(280)
  const host = deliveryHost({ async run(role, input) {
    if (role !== 'verifier') return { thread_id: 'producer', turn_id: 'p', output: { state: 'ready', summary: original } }
    projection = JSON.parse(input).delivery_candidates[0].report_projection; preview = projection.preview
    return { thread_id: 'verifier', turn_id: 'v', output: { response: { state: 'blocked', summary: 'projection checked; original still requires independent acceptance' } } }
  } })
  try {
    host.prepare(); host.effects.start(); await host.effects.idle()
    expect(preview).toContain('ERROR: blocked because dependency checksum mismatch')
    expect(preview).toContain('0.012300 MPa'); expect(preview).toContain('untested=null')
    expect(projection.omitted_utf16).toBe(original.length - projection.source_ranges.reduce((sum: number, [start, end]: [number, number]) => sum + end - start, 0))
  } finally { await host.close() }
})
it('budgets many short reports together and still requires original reads when an individually short candidate is omitted', async () => {
  let observed: any, taskId = ''
  const host = deliveryHost({ async run(role, input) {
    const value = JSON.parse(input)
    if (role !== 'verifier') return { thread_id: value.work_item.id, turn_id: 'p', output: { state: 'ready', summary: `${value.work_item.id}: ` + 'short-report 0/null; '.repeat(125) } }
    observed = value
    return { thread_id: 'verifier', turn_id: 'v', output: { response: { state: 'ready', summary: 'summary-only acceptance attempt', delivery: { files: [], checks:
      value.delivery_candidates.map((row: any) => ({ artifact_id: row.id, sha256: row.sha256, status: 'passed', method: 'summary only', evidence: 'no original reads' })) } } } }
  } })
  try {
    const sourceSteps = Array.from({ length: 8 }, (_, index) => ({ id: `source-${index}`, role: 'executor', title: `Source ${index}`, acceptance: 'short original', depends_on: [] }))
    taskId = host.prepare([...sourceSteps, { id: 'verify', role: 'verifier', title: 'Verify short reports', acceptance: 'read frozen versions', depends_on: sourceSteps.map(step => step.id) }]).task.id
    host.effects.start(); await host.effects.idle()
    expect(observed.delivery_candidates.every((row: any) => row.report_text === undefined && row.report_original)).toBe(true)
    const zone = observed.dependencies.map((row: any) => JSON.stringify(row.report)).concat(observed.delivery_candidates.map((row: any) => JSON.stringify({ report_original: row.report_original, report_projection: row.report_projection })))
    expect(zone.reduce((sum: number, row: string) => sum + row.length, 0)).toBeLessThanOrEqual(18000)
    expect(host.store.cluster.groups.get(taskId)?.stage).toBe('waiting_input')
    expect(new TaskDelivery(host.store, () => '').state(taskId).checks).toEqual([])
  } finally { await host.close() }
})
