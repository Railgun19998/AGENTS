import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { TaskAttachments } from '../src/cluster/attachments.ts'
import { TaskDelivery } from '../src/cluster/delivery.ts'

it('provides scoped original reads for a copy edit without asking for engineering or independent review reports', async () => {
  const calls: Array<{ role: string; instruction: string; protocol: string }> = []
  const host = deliveryHost({ async run(role, input, _schema, _signal, config) {
    const { instruction } = JSON.parse(input)
    calls.push({ role, instruction, protocol: config?.context_protocol ?? '' })
    return { thread_id: role, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '0 MPa 和 null。'.repeat(320) } }
  } })
  try {
    host.prepare([
      { id: 'source', role: 'researcher', title: '整理记录', acceptance: '保留测量单位', depends_on: [] },
      { id: 'edit', role: 'document_builder', title: '文案润色', acceptance: '保留原文数字', depends_on: ['source'] },
    ])
    host.effects.start(); await host.effects.idle()
    const edit = calls.find(call => call.role === 'document_builder')!
    expect(edit.instruction).toContain('summary')
    expect(edit.instruction).toContain('file_writes')
    expect(edit.protocol).toContain('read_worker_original')
    expect(edit.protocol + edit.instruction).not.toMatch(/无文件变更|无遗留事项|程序交接|启动方法|填写 passed|才能填 passed|delivery\.checks|测试用例/)
  } finally { await host.close() }
})

it.each(['complete', 'native-file', 'gap', 'changed-version', 'revoked'])('keeps only authorized frozen page receipts across attachment calls (%s)', async scenario => {
  const original = 'verified '.repeat(1000)
  const inputRoot = mkdtempSync(join(tmpdir(), 'worker-input-'))
  let task = '', attachment = '', round = 0
  const pages: number[] = []
  const host = deliveryHost({ async run(role, input, _schema, _signal, config) {
    if (role !== 'verifier') return { thread_id: 'producer', turn_id: 'p', output: { state: 'ready', summary: original } }
    const value = JSON.parse(input), candidate = value.delivery_candidates[0]
    const result = (response: unknown) => ({ thread_id: 'review', turn_id: String(round),
      output: { response, ...scenario === 'native-file' ? {} : { attachment_notes: [] } } })
    for (const { result } of value.worker_original_results) pages.push(result.offset)
    round++
    const readOriginal = config?.context_protocol?.match(/工作项报告投影仅是索引。(\w+) 按本轮/)?.[1]
    expect(readOriginal).toBe('read_worker_original')
    expect(JSON.stringify(_schema)).toContain(readOriginal!)
    if (round === 1 || round === 3) return result({ action: readOriginal, ref: candidate.report_original.ref,
      sha256: candidate.sha256, offset: round === 1 ? 0 : scenario === 'gap' ? 6001 : 6000, length: 6000 })
    if (round === 2) return result({ action: 'list_attachments', offset: 0 })
    if (round === 4) return result({ action: 'read_attachments', attachment_ids: [attachment] })
    if (scenario === 'native-file') expect(value.native_file_context.files[0].id).toBe(attachment)
    else expect(config?.attachments?.[0]?.id).toBe(attachment)
    if (scenario === 'changed-version') {
      const saved = host.store.cluster.deliveries.get(task)!
      saved.artifacts[0]!.revision++
      host.store.cluster.deliveries.save(task, saved)
    }
    if (scenario === 'revoked') host.store.cluster.grants.revoke(host.store.cluster.groups.get(task)!.grant_id!, new Date().toISOString())
    return result({ state: 'ready', summary: 'verified', delivery: { files: [], checks: [{
      artifact_id: candidate.id, sha256: candidate.sha256, status: 'passed', method: 'frozen report', evidence: 'read pages' }] } })
  } })
  try {
    task = host.prepare().task.id
    const archive = host.store.cluster.attachments = new TaskAttachments(host.store.db, inputRoot)
    const data = Buffer.from('source')
    attachment = (scenario === 'native-file'
      ? await archive.receive('detail.txt', (async function* () { yield data })(), 'local-owner', crypto.randomUUID())
      : await archive.save({ name: 'detail.txt', data: data.toString('base64') }, 'local-owner')).id
    archive.bind([attachment], task, 'local-owner')
    host.effects.start(); await host.effects.idle()
    const group = host.store.cluster.groups.get(task)!
    expect(round, group.blocker).toBe(5)
    expect(pages).toEqual([0, scenario === 'gap' ? 6001 : 6000])
    const checks = new TaskDelivery(host.store, () => '').state(task).checks
    if (scenario === 'complete' || scenario === 'native-file') {
      expect(group.stage, group.blocker).toBe('verifying')
      expect(checks.map(row => row.status)).toEqual(['passed'])
    } else {
      expect(checks).toEqual([])
      if (scenario === 'gap') expect(group.blocker).toContain('原文尚未完整读取')
      if (scenario === 'changed-version') expect(group.blocker).toContain('工作项冻结候选版本已变化')
      if (scenario === 'revoked') expect(host.store.cluster.grants.get(group.grant_id!)?.revoked_at).toBeTruthy()
    }
  } finally { await host.close(); rmSync(inputRoot, { recursive: true, force: true, maxRetries: 4 }) }
})

it('does not carry a complete read to another verification step for the same artifact', async () => {
  const seen: string[] = []
  const host = deliveryHost({ async run(role, input) {
    if (role !== 'verifier') return { thread_id: 'p', turn_id: 'p', output: { state: 'ready', summary: 'x'.repeat(5000) } }
    const value = JSON.parse(input), candidate = value.delivery_candidates[0]
    const output = (response: unknown) => ({ thread_id: value.work_item?.id ?? 'first', turn_id: crypto.randomUUID(), output: { response } })
    if (!seen.length && !value.worker_original_results.length) return output({
      action: 'read_worker_original', ref: candidate.report_original.ref, sha256: candidate.sha256, offset: 0, length: 6000 })
    seen.push(candidate.id)
    return output({ state: 'ready', summary: 'verified', delivery: { files: [], checks: [{
      artifact_id: candidate.id, sha256: candidate.sha256, status: 'passed', method: 'frozen report', evidence: 'read pages' }] } })
  } })
  try {
    const task = host.prepare([
      { id: 'build', role: 'executor', title: 'build', acceptance: 'build', depends_on: [] },
      { id: 'first', role: 'verifier', title: 'first', acceptance: 'read', depends_on: ['build'], input_files: [] },
      { id: 'second', role: 'verifier', title: 'second', acceptance: 'read again', depends_on: ['build', 'first'], input_files: [] },
    ]).task.id
    host.effects.start(); await host.effects.idle()
    const state = new TaskDelivery(host.store, () => '').state(task)
    expect(seen).toEqual([state.artifacts[0]!.id, state.artifacts[0]!.id])
    expect(state.checks).toHaveLength(1)
    expect(host.store.cluster.groups.get(task)?.blocker).toContain('原文尚未完整读取')
  } finally { await host.close() }
})

it('lets an actual dispatched verifier page the exact frozen report and keeps the saved original unchanged', async () => {
  const original = 'status=failed; measured=0 MPa; untested=null; precision=1.2300 MPa\n' + 'synthetic verified source🙂\n'.repeat(900)
    + 'critical failure at the end. password=[REDACTED]'
  let read = '', originalHash = '', calls = 0, groupId = ''
  const host = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    calls++
    if (role !== 'verifier') return { thread_id: 'producer', turn_id: 'p',
      output: { state: 'ready', summary: original.replace('[REDACTED]', 'synthetic-secret-value') } }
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
    await vi.waitFor(() => expect(host.store.cluster.groups.get(groupId)?.stage).toBe('verifying'), { timeout: 12000 })
    expect(read).toBe(original); expect(calls).toBeGreaterThan(3)
    const delivery = new TaskDelivery(host.store, () => ''), candidate = delivery.candidates(groupId)[0]!
    expect(host.store.tickets.get(candidate.ticket_id)?.assignments.at(-1)?.report?.summary).toBe(original)
    expect(Buffer.from(delivery.file(groupId, candidate.id, 'local-owner').data, 'base64').toString()).toBe(original)
    expect(candidate.sha256).toBe(originalHash)
  } finally { await host.close() }
})
it.each(['provider_api', 'local_api', 'codex_app_server'] as const)('restricts %s checks to the current handoff even with valid IDs and hashes', async runtime => {
  let id = '', offered = 0, checked = 0
  const host = deliveryHost({ async run(role, input) {
    const value = JSON.parse(input)
    if (role !== 'verifier') return { thread_id: value.work_item.id, turn_id: 'p', output: { state: 'ready', summary: value.work_item.title } }
    offered = value.delivery_candidates.length
    const checks = new TaskDelivery(host.store, () => '').candidates(id).map(file => ({
      artifact_id: file.id, sha256: file.sha256, status: 'passed', method: 'controlled', evidence: 'controlled',
    }))
    checked = checks.length
    return { thread_id: 'review', turn_id: 'v', output: { state: 'ready', summary: 'review', delivery: { checks, files: [] } } }
  } })
  try {
    if (runtime !== 'codex_app_server') {
      host.settings.saveRuntime(runtime, { expected_version: 0, path: 'http://127.0.0.1:11434/v1', model: 'mock', api_key_env: '' }, deliveryIdentity())
      const { id, version, ...agent } = host.settings.agents().find(a => a.role === 'verifier')!
      host.settings.saveAgent(id, { ...agent, runtime, model: 'mock', expected_version: version }, deliveryIdentity())
    }
    id = host.prepare([
      { id: 'a', role: 'executor', title: 'A', acceptance: 'A', depends_on: [] },
      { id: 'b', role: 'executor', title: 'B', acceptance: 'B', depends_on: ['a'] },
      { id: 'v', role: 'verifier', title: 'V', acceptance: 'only B', depends_on: ['b'], input_files: [] },
    ]).task.id
    host.effects.start(); await host.effects.idle()
    expect([offered, checked]).toEqual([1, 2])
    const delivery = new TaskDelivery(host.store, () => '').state(id)
    expect(delivery.checks).toEqual([])
    expect(delivery.manifest).toBeUndefined()
    expect(host.store.cluster.groups.get(id)?.stage).toBe('waiting_input')
  } finally { await host.close() }
})
it('stops duplicate original reads with no new coverage, including shorter aliases of a prior page', async () => {
  let reads = 0
  const h = deliveryHost({ async run(role, input) {
    if (role !== 'verifier') return { thread_id: 'producer', turn_id: 'p', output: { state: 'ready', summary: 'x'.repeat(8500) } }
    const candidate = JSON.parse(input).delivery_candidates[0]
    if (++reads > 4) throw Error('fixture: stopped nonprogressing calls')
    return { thread_id: 'verifier', turn_id: String(reads), output: { response: {
      action: 'read_worker_original', ref: candidate.report_original.ref, sha256: candidate.sha256, offset: reads - 1, length: 6001 - reads,
    } } }
  } })
  try {
    const { task } = h.prepare()
    h.effects.start()
    await h.effects.idle()
    expect(reads).toBe(2)
    const detail = h.engine.taskGroup(task.id, task.owner)
    expect(detail.task.blocker).toContain('没有新增原文')
    expect(detail.delivery?.checks).toEqual([])
  } finally { await h.close() }
})

it('fits a 50-step plan and verifies every authorized report in bounded batches', async () => {
  let calls = 0, zoneSize = 0, id = ''
  const reads = new Map<string, string>()
  const host = deliveryHost({ async run(role, input) {
    const value = JSON.parse(input)
    if (role !== 'verifier') return { thread_id: value.work_item.id, turn_id: 'p',
      output: { state: 'ready', summary: value.work_item.id.padEnd(1000, 'x') } }
    calls++
    if (calls === 1) {
      const zone = [...value.dependencies.map((row: any) => JSON.stringify(row.report)),
        ...value.delivery_candidates.map((row: any) => JSON.stringify({ report_original: row.report_original, report_projection: row.report_projection })),
        ...value.memory.recent.filter((row: any) => row.kind === 'file.handoff').map((row: any) => JSON.stringify(row.content))]
      zoneSize = zone.reduce((sum, item) => sum + item.length, 0)
    }
    for (const { result } of value.worker_original_results) reads.set(result.ref, result.text)
    const pages = value.delivery_candidates.filter((row: any) => !reads.has(row.report_original.ref)).slice(0, 5)
      .map((row: any) => ({ ref: row.report_original.ref, sha256: row.sha256, offset: 0, length: 6000 }))
    const response = pages.length ? { action: 'read_worker_originals', pages } : { state: 'ready', summary: 'all checked', delivery: { files: [],
      checks: value.delivery_candidates.map((row: any) => ({ artifact_id: row.id, sha256: row.sha256, status: 'passed', method: 'mock', evidence: 'read all' })) } }
    return { thread_id: 'review', turn_id: 'v', output: { response } }
  } })
  try {
    const steps = Array.from({ length: 49 }, (_, i) => ({ id: 'p' + i, role: 'executor', title: 'P' + i, acceptance: 'text', depends_on: [] }))
    id = host.prepare([...steps, { id: 'verify', role: 'verifier', title: 'V', acceptance: 'read frozen versions',
      depends_on: steps.map(step => step.id), input_files: [] }]).task.id
    host.effects.start(); await host.effects.idle()
    expect(calls, host.store.cluster.groups.get(id)?.blocker).toBe(11)
    expect(zoneSize).toBeGreaterThan(0)
    expect(zoneSize).toBeLessThanOrEqual(18000)
    expect(new Set(reads.values())).toEqual(new Set(steps.map(step => step.id.padEnd(1000, 'x'))))
    expect(host.store.cluster.groups.get(id)?.stage).toBe('verifying')
  } finally { await host.close() }
}, 60000)

it.each(['codex_app_server', 'local_api'] as const)('sends an identical frozen summary once and keeps %s references resolvable', async runtime => {
  const summary = 'unique short report '.repeat(35), observed: any[] = []
  const host = deliveryHost({ async run(role, input) {
    const value = JSON.parse(input)
    if (role !== 'verifier') return { thread_id: value.work_item.id, turn_id: 'p',
      output: { state: 'ready', summary: value.work_item.id === 'a' ? summary : 'B'.repeat(5000) } }
    observed.push(value)
    const read = value.delivery_candidates.find((row: any) => row.report_original)?.report_original
    if (read && observed.length === 1) return { thread_id: 'review', turn_id: 'v', output: { response: {
      action: 'read_worker_original', ref: read.ref, sha256: read.sha256, offset: 0, length: 6000 } } }
    return { thread_id: 'review', turn_id: 'v', output: { state: 'blocked', summary: 'controlled' } }
  } })
  try {
    if (runtime === 'local_api') {
      host.settings.saveRuntime(runtime, { expected_version: 0, path: 'http://127.0.0.1:11434/v1', model: 'mock', api_key_env: '' }, deliveryIdentity())
      const { id, version, ...agent } = host.settings.agents().find(a => a.role === 'verifier')!
      host.settings.saveAgent(id, { ...agent, runtime, model: 'mock', expected_version: version }, deliveryIdentity())
    }
    host.prepare([
      { id: 'a', role: 'executor', title: 'A', acceptance: 'A', depends_on: [] },
      { id: 'b', role: 'executor', title: 'B', acceptance: 'B', depends_on: [] },
      { id: 'v', role: 'verifier', title: 'V', acceptance: 'A+B', depends_on: ['a', 'b'], input_files: [] },
    ])
    host.effects.start(); await host.effects.idle()
    expect(observed).toHaveLength(runtime === 'local_api' ? 1 : 2)
    const short = observed[0].dependencies.find((row: any) => row.step_id === 'a')
    const id = short.report.summary_from_artifact_id
    const source = observed[0].delivery_candidates.find((row: any) => row.id === id)
    expect(source).toMatchObject({ ticket_id: short.ticket_id, assignment_id: short.assignment_id, report_text: summary })
    expect(JSON.stringify(observed).split(summary)).toHaveLength(2)
    if (runtime !== 'local_api') {
      expect(observed[1].dependencies.find((row: any) => row.step_id === 'a')).toMatchObject({
        ticket_id: short.ticket_id, assignment_id: short.assignment_id, report_continued: true })
      expect(observed[1].delivery_candidates.find((row: any) => row.id === id)).toMatchObject({
        sha256: source.sha256, revision: source.revision, report_text_continued: true })
    }
  } finally { await host.close() }
})

it.each(['invalid-ref', 'too-many', 'gap'])('rejects %s in a batch without accepting partial reads', async scenario => {
  let calls = 0
  const host = deliveryHost({ async run(role, input) {
    const value = JSON.parse(input)
    if (role !== 'verifier') return { thread_id: value.work_item.id, turn_id: 'p',
      output: { state: 'ready', summary: value.work_item.id.repeat(5000) } }
    calls++
    const pages = value.delivery_candidates.map((row: any) => ({ ref: row.report_original.ref, sha256: row.sha256, offset: 0, length: 6000 }))
    if (scenario === 'invalid-ref') pages[1].ref = 'unapproved'
    if (scenario === 'too-many') pages.push(...pages, ...pages)
    if (scenario === 'gap') pages[1].offset = 1
    return { thread_id: 'review', turn_id: 'v', output: { response: calls === 1 ? { action: 'read_worker_originals', pages } :
      { state: 'ready', summary: 'attempt', delivery: { files: [], checks: value.delivery_candidates.map((row: any) =>
        ({ artifact_id: row.id, sha256: row.sha256, status: 'passed', method: 'mock', evidence: 'mock' })) } } } }
  } })
  try {
    const id = host.prepare([
      { id: 'a', role: 'executor', title: 'A', acceptance: 'A', depends_on: [] },
      { id: 'b', role: 'executor', title: 'B', acceptance: 'B', depends_on: [] },
      { id: 'v', role: 'verifier', title: 'V', acceptance: 'A+B', depends_on: ['a', 'b'], input_files: [] },
    ]).task.id
    host.effects.start(); await host.effects.idle()
    expect(calls).toBe(scenario === 'gap' ? 2 : 1)
    expect(host.store.cluster.groups.get(id)?.blocker).toContain(scenario === 'gap' ? '原文尚未完整读取'
      : scenario === 'too-many' ? '分页请求无效' : '原文引用越权')
    expect(new TaskDelivery(host.store, () => '').state(id).checks).toEqual([])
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
