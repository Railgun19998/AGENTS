import { afterEach, expect, it, vi } from 'vitest'
import { NativeExitUnconfirmed } from '../src/cluster/runtime-pool.ts'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Store } from '../src/app/store.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { TaskDelivery } from '../src/cluster/delivery.ts'
import { clusterRoutes } from '../src/app/cluster-http.ts'
import { managementHandler } from '../src/app/http.ts'
import { Orchestrator } from '../src/cluster/orchestrator.ts'
import type { IncomingMessage } from 'node:http'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { DeliveryOutputSchema } from '../src/cluster/delivery-model.ts'
import { Effects } from '../src/app/effects.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { fileChanges } from '../src/cluster/file-changes.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import { captureResponse } from './fixtures/http-response.ts'
import { StreamFileResponse } from '../src/app/file-response.ts'

async function resultText(delivery: TaskDelivery, task: string, artifact: string) {
  const response = await delivery.content(task, artifact, 'local-owner')
  if (!(response instanceof StreamFileResponse)) return response.data.toString()
  const chunks: Buffer[] = []
  try { for await (const chunk of response.stream) chunks.push(Buffer.from(chunk)); return Buffer.concat(chunks).toString() }
  finally { await response.close() }
}

const clean: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close() })
const response = (output: unknown) => ({ thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID(), output })
function adapter(status: 'passed' | 'failed' | 'pending' | 'not_applicable' = 'passed', alterHash = false): Reasoner {
  return { run: async (role, input, _schema, _signal, _configuration, session) => {
    const response = (output: unknown) => ({ thread_id: session!.resumed_thread ?? context.work_item.id, turn_id: crypto.randomUUID(), output })
    const context = JSON.parse(input)
    if (role !== 'verifier') {
      writeFileSync(join(session!.directory, 'result.csv'), 'Strength,Other\n0,\n')
      writeFileSync(join(session!.directory, 'notes.txt'), '实际说明')
      return response({ state: 'ready', summary: '文件已生成', delivery: { files: [{ path: 'result.csv', name: '结果.csv' }, { path: './notes.txt', name: '说明.txt' }], checks: [] } })
    }
    const checks = context.delivery_candidates.map((artifact: any) => {
      const data = artifact.path ? readFileSync(join(session!.directory, artifact.path)) : Buffer.from(artifact.report_text)
      expect(createHash('sha256').update(data).digest('hex')).toBe(artifact.sha256)
      return { artifact_id: artifact.id, sha256: alterHash ? '0'.repeat(64) : artifact.sha256, status, method: '读取确定版本并核对原需求与数值', evidence: 'Strength 为实测零值，空白保留为缺失。未执行 Office 实机检查。' }
    })
    return response({ state: 'ready', summary: '独立检查已结束', delivery: { files: [], checks } })
  } }
}
it('registers an ordinary verifier reply without sending upstream candidates', async () => {
  const h = await delivered({ run: async (_, input) => {
    expect(JSON.parse(input).delivery_candidates).toEqual([])
    return response({ state: 'ready', summary: '你好' })
  } }, [{ id: 'hello', role: 'executor', title: 'hello', acceptance: 'hello', depends_on: [] },
    { id: 'reply', role: 'verifier', title: 'reply', acceptance: 'reply', depends_on: [] }])
  expect(h.final.delivery!.artifacts).toHaveLength(2)
  expect(h.final.delivery!.manifest!.verification).toBe('not_requested')
})

it.each(['passed', 'decision', 'pending', 'failed', 'revoked'] as const)('limits native supplemental review: %s', async status => {
  let count = 0
  const h = await run({ run: async (...args) => {
    if (args[0] === 'verifier') {
      if (!count++) return response({ state: 'ready', summary: '缺少检查记录' })
      expect(args[5]!.read_only).toBe(false)
      const { file_writes, verify_scratch_dir } = JSON.parse(args[1])
      expect(verify_scratch_dir).toMatch(/^\.agents-verify\//)
      expect(file_writes).toEqual([verify_scratch_dir])
    }
    return adapter(status === 'revoked' || status === 'decision' ? 'passed' : status).run(...args)
  } })
  expect(h.final.task.stage).toBe('verifying')
  expect(h.engine.canVerify(h.id)).toBe(true)
  if (status === 'revoked') h.store.cluster.grants.revoke(h.final.grant!.id, new Date().toISOString())
  const dispatch = () => h.engine.dispatchVerification(h.id, { expected_version: h.engine.taskGroup(h.id, 'local-owner').task.version }, deliveryIdentity())
  if (status !== 'revoked') {
    if (status === 'passed' || status === 'decision') {
      const masterThread = crypto.randomUUID()
      const masterReply = (output: unknown) => ({ ...response(output), thread_id: masterThread })
      const master: Reasoner = { run: async (_, input) => {
        const context = JSON.parse(input)
        expect(context.stage).toBe('verifying')
        if (count === 1) {
          expect(context.available_controls).toContain('dispatch_verification')
          return masterReply({ reply: '申请补验', ...(status === 'decision' ? { questions: [] } : { forward: null }), control: 'dispatch_verification' })
        }
        expect(context.source).toBe('delivery.decision')
        expect(context.available_controls).not.toContain('dispatch_verification')
        return masterReply({ reply: '补验已完成，同意交付。', questions: [], control: 'deliver' })
      } }
      const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects)
      clean.push(() => orchestrator.close())
      if (status === 'decision') enqueueDecision(h)
      else orchestrator.message(h.id, { text: '请补验' }, deliveryIdentity())
    } else dispatch()
    await h.effects.idle()
    const detail = h.engine.taskGroup(h.id, 'local-owner')
    expect(count, detail.task.blocker).toBe(2)
    const passed = status === 'passed' || status === 'decision'
    expect(detail.task.stage, detail.task.blocker).toBe(passed ? 'completed' : 'verifying')
    expect(!!detail.grant!.revoked_at).toBe(passed)
  }
  expect(h.engine.canVerify(h.id)).toBe(false)
  expect(dispatch).toThrow()
})

it.each(['normal', 'timeout', 'stale', 'revoked'] as const)('binds one native verification to the original step and reports only its receipt (%s)', async mode => {
  const h = await run(adapter('failed'))
  const calls: Record<string, unknown>[] = []
  const dispatch = vi.spyOn(h.engine, 'dispatchVerification')
  const master: Reasoner = { capabilities: { host_tools: true, text: true, intermediate: 'native', steer: 'native', streaming: true, attribution: 'native' },
    async run(_, input, _schema, _signal, _config, session) {
      const ctx = JSON.parse(input)
      if (ctx.purpose !== 'task_message') return response({ reply: '保留复核发现，等待决定。', questions: [] })
      const tools = session!.host_tools!
      const supplement = ctx.available_controls.find((name: string) => name === 'agents_dispatch_verification')
      const records = ctx.available_tools.find((name: string) => name === 'agents_read_execution_records')
      expect(ctx.available_controls).not.toContain('dispatch_verification')
      expect(tools.definitions.map(item => item.name)).toEqual(expect.arrayContaining([supplement, records]))
      const invoke = (id: string, args: unknown) => tools.execute(supplement, args, id, 'native')
      const args = { verification_step_id: 'verify', verification_instruction: '核对结果文件中的实测零和空列' }
      calls.push(await invoke('wrong-target', { ...args, verification_step_id: 'build' }))
      calls.push(await invoke('injected', { ...args, actor: 'another' }))
      calls.push(await tools.execute(records, { kind: 'verification' }, 'read', 'native'))
      if (mode === 'stale') {
        const current = h.store.cluster.groups.get(h.id)!
        h.store.cluster.groups.save({ ...current, version: current.version + 1 })
      }
      if (mode === 'revoked') h.store.cluster.grants.revoke(h.final.grant!.id, new Date().toISOString())
      calls.push(await invoke('verified-call', args), await invoke('verified-call', args))
      if (mode === 'normal' || mode === 'timeout') calls.push(await invoke('new-transport-id', args))
      if (mode === 'timeout') throw new Error('lost final response')
      return response(calls.at(-1)?.state === 'accepted' ? '已安排，尚未完成。' : '本次未安排。')
    } }
  const controller = new Orchestrator(h.store, h.engine, master, master, h.effects)
  clean.push(() => controller.close())
  const command = deliveryIdentity(), text = { text: '核对结果文件' }
  const msg = controller.message(h.id, text, command)
  await h.effects.idle()
  const events = h.engine.taskGroup(h.id, command.actor).events
  expect(calls.slice(0, 2)).toEqual([expect.objectContaining({ state: 'failed' }), expect.objectContaining({ state: 'failed' })])
  expect(calls[2]).toHaveProperty('results')
  expect(calls[3]).toEqual(calls[4])
  const accepted = mode === 'normal' || mode === 'timeout'
  expect(calls[3]).toMatchObject(accepted ? { state: 'accepted', call_id: 'verified-call', verification: 'pending' } : { state: 'failed' })
  expect(events.filter(item => item.type === 'verification.dispatched')).toHaveLength(accepted ? 1 : 0)
  expect(controller.message(h.id, text, command).id).toBe(msg.id)
  await h.effects.idle()
  expect(dispatch.mock.calls.length).toBeLessThanOrEqual(1)
  if (accepted) {
    expect(dispatch).toHaveBeenCalledOnce()
    expect(calls[5]).toEqual(calls[3])
  }
  if (mode === 'timeout') expect(events.find(item => item.type === 'conversation.failed' && item.data.id === msg.id)?.data)
    .toMatchObject({ control: { action: 'dispatch_verification' } })
  if (mode === 'normal') expect(events.find(item => item.type === 'conversation.replied' && item.data.id === msg.id)?.data.reply).toBe('已安排，尚未完成。')
})

it('keeps progress, explanation, scheduling, the result and its evidence in five independent turns', async () => {
  let checks = 0
  const h = await run({ run: async (...args) => {
    if (args[0] === 'verifier') checks++
    return adapter('failed').run(...args)
  } })
  const turns = ['进展如何？', '为何尚未交付？', '请验收员复查一次。', '复查结果呢？', '具体检查了什么？']
  const hash = createHash('sha256').update(readFileSync(join(h.directory, 'result.csv'))).digest('hex')
  const evidence: string[] = []
  const master: Reasoner = { capabilities: { host_tools: true, text: true, intermediate: 'native', steer: 'native', streaming: true, attribution: 'native' },
    async run(_, input, _schema, _signal, _config, session) {
      const ctx = JSON.parse(input)
      if (ctx.purpose !== 'task_message') return response({ reply: '仍有失败项，暂缓交付。', questions: [] })
      const turn = turns.indexOf(ctx.message)
      const tools = session!.host_tools!
      if (turn === 0) {
        const progress = await tools.execute('agents_read_progress', {}, 'progress', 'master')
        expect(progress).toMatchObject({ stage: 'verifying', progress: { delivered: false } })
        return response('文件已生成，验收有记录，尚未交付。')
      }
      if (turn === 2) {
        const receipt = await tools.execute('agents_dispatch_verification', { verification_step_id: 'verify',
          verification_instruction: '复查结果表' }, 'request', 'master')
        expect(receipt).toMatchObject({ state: 'accepted', verification: 'pending', ticket_id: expect.any(String) })
        return response('复查已安排，结果还没回来。')
      }
      const record = await tools.execute('agents_read_execution_records', { kind: 'verification', detail: true }, 'evidence', 'master')
      const payload = JSON.stringify(record)
      expect(payload).toContain('failed')
      expect(payload).toContain('未执行 Office 实机检查')
      if (turn === 1) return response('独立核查有失败项，需要决定是否复查。')
      expect(payload).toContain(hash)
      evidence.push(payload)
      return response(turn === 3 ? '复查仍有失败项，Office 实机未测。' :
        '|检查|证据|\n|---|---|\n|实测 0 与空白|[结果表](result.csv)|\n\nSHA-256 `' + hash + '`。Office 实机未测。')
    } }
  const controller = new Orchestrator(h.store, h.engine, master, master, h.effects)
  clean.push(() => controller.close())
  const replies: unknown[] = []
  for (const [index, text] of turns.entries()) {
    const message = controller.message(h.id, { text }, deliveryIdentity())
    await h.effects.idle()
    const events = h.engine.taskGroup(h.id, 'local-owner').events.filter(e => e.data.id === message.id)
    expect(events.at(-1)?.data, JSON.stringify(events.at(-1)?.data)).toMatchObject({ state: 'replied' })
    replies.push(events.at(-1)?.data.reply)
    expect(checks).toBe(index < 2 ? 1 : 2)
  }
  expect(evidence).toHaveLength(2)
  expect(evidence[0]).toBe(evidence[1])
  expect(replies).toMatchObject([expect.stringContaining('尚未交付'), expect.stringContaining('失败项'),
    expect.stringContaining('还没回来'), expect.stringContaining('实机未测'), expect.stringContaining(hash)])
  expect(h.engine.taskGroup(h.id, 'local-owner').delivery?.manifest).toBeUndefined()
}, 20000)

it('offers the controller one supplemental review even after a reported failure, without scheduling it', async () => {
  const h = await run(adapter('failed'))
  expect(h.engine.canVerify(h.id)).toBe(true)
  expect(h.final.work_items.map(t => t.attempts)).toEqual([1, 1])
  expect(h.final.events.filter(e => ['execution.rework', 'verification.dispatched'].includes(e.type))).toEqual([])
})

async function run(worker = adapter(), steps?: PlanStep[]) {
  const h = deliveryHost(worker); clean.push(() => h.close())
  const detail = h.prepare(steps); h.effects.start(); await h.effects.idle()
  return { ...h, id: detail.task.id, final: h.engine.taskGroup(detail.task.id, 'local-owner') }
}
type Host = Awaited<ReturnType<typeof run>>
function enqueueDecision(h: Host) {
  const ticketId = h.final.task.ticket_ids.at(-1)!
  h.effects.enqueue('communication', 'decision:' + h.id + ':' + h.final.task.version, { ticketId,
    assignmentId: h.store.tickets.get(ticketId)!.assignments.at(-1)!.id, decisionVersion: h.final.task.version })
}
async function delivered(worker = adapter(), steps?: PlanStep[]) {
  const h = await run(worker, steps)
  expect(h.final.task.stage, h.final.task.blocker).toBe('verifying')
  expect(h.final.delivery!.manifest).toBeUndefined()
  return { ...h, final: decideDelivery(h, h.id) }
}
/** Build the earlier host's saved automatic manifest in the isolated SQLite fixture.
 * New controller decisions never schedule a separate completion notice. */
async function legacyCompleted(worker = adapter()) {
  const h = await delivered(worker)
  const state = h.store.cluster.deliveries.get(h.id)!
  delete state.manifest!.master_decision
  state.manifest!.verification = 'passed'
  state.manifest!.scope = 'full'
  h.store.cluster.deliveries.save(h.id, state)
  return { ...h, final: h.engine.taskGroup(h.id, 'local-owner') }
}
it.each([false, true])('delivers only the requested files and explicitly dependent summary snapshots to structured reviewers (mixed %s)', async mixed => {
  const received: Record<string, string[]> = {}
  const worker = adapter()
  const producer = (id: string): PlanStep => ({ id, role: 'executor', title: id, acceptance: id, depends_on: [], input_files: [], output_files: [], write_paths: [] })
  const h = await run({ run: async (...args) => {
    const context = JSON.parse(args[1]), id = context.work_item.id
    if (id === 'one' || id === 'two') return response({ state: 'ready', summary: '文字报告 ' + id })
    if (id === 'make') {
      writeFileSync(join(args[5]!.directory, 'result.csv'), '1,2')
      return response({ state: 'ready', summary: '生成结果', delivery: { files: [{ path: 'result.csv', name: 'result.csv' }], checks: [] } })
    }
    received[id] = context.delivery_candidates.map((file: any) => file.path ?? file.report_text)
    return worker.run(...args)
  } }, [producer('one'), producer('two'),
    ...(mixed ? [{ ...producer('make'), output_files: ['result.csv'], write_paths: ['result.csv'] }] : []),
    { ...producer('checkOne'), role: 'verifier', depends_on: mixed ? ['one', 'make'] : ['one'],
      input_files: mixed ? [{ from_step: 'make', path: 'result.csv' }] : [] },
    { ...producer('checkTwo'), role: 'verifier', depends_on: ['two'] }])
  expect(received.checkOne).toEqual(mixed ? ['result.csv', '文字报告 one'] : ['文字报告 one'])
  expect(received.checkTwo).toEqual(['文字报告 two'])
  expect(decideDelivery(h, h.id).task.stage).toBe('completed')
})
it.each(['failure', 'restored', 'unknown'])('suspends accepted downloads across tasks until safe writer exit (%s)', async scenario => {
  const worker = adapter()
  let start!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { start = resolve }), running = new Promise<void>(resolve => { release = resolve })
  const h = await legacyCompleted({ run: async (...args) => {
    if (JSON.parse(args[1]).work_item.id !== 'writer') return worker.run(...args)
    start(); await running
    if (scenario === 'unknown') throw new NativeExitUnconfirmed()
    throw new Error('controlled failure')
  } })
  const delivery = new TaskDelivery(h.store, () => new Date().toISOString())
  const first = h.final.delivery!.artifacts[0]!, path = join(h.directory, first.path!)
  const download = () => delivery.content(h.id, first.id, 'local-owner', false, false, first.revision, undefined, true)
  const writer = h.prepare([{ ...productionOnly[0]!, id: 'writer', write_paths: ['.'] }])
  try {
    await entered
    expect(h.engine.taskGroup(h.id, 'local-owner').delivery!.artifacts[0]!.file!.error_code).toBe('editing')
    await expect(download()).rejects.toMatchObject({ code: 'verification_required' })
    if (scenario === 'restored') {
      const original = readFileSync(path)
      writeFileSync(path, 'different'); delivery.refresh(h.id)
      writeFileSync(path, original); delivery.refresh(h.id)
    }
  } finally { release() }
  await h.effects.idle()
  expect(h.engine.taskGroup(writer.task.id, 'local-owner').task.stage).toBe('waiting_input')
  if (scenario === 'failure') {
    const file = await download() as StreamFileResponse
    try { expect(file.headers['x-agents-file-version']).toBe('verified') } finally { await file.close() }
  } else await expect(download()).rejects.toMatchObject({ code: 'verification_required' })
})
it('commits a controller decision atomically without inventing a user approval and makes dispatch replay idempotent', async () => {
  const h = await delivered(), detail = h.final
  expect(detail.task.stage).toBe('completed'); expect(detail.grant!.revoked_at).toBeTruthy()
  expect(detail.delivery!.artifacts).toHaveLength(2); expect(detail.delivery!.checks).toHaveLength(2)
  expect(detail.delivery!.manifest!.completed_at).toBeTruthy()
  expect(detail.delivery!.manifest).toMatchObject({ verification: 'reported', master_decision: { action: 'deliver' } })
  expect(detail.delivery!.manifest!.confirmed_at).toBeUndefined(); expect(detail.delivery!.manifest!.confirmed_by).toBeUndefined()
  expect(detail.approvals.filter(item => item.stage === 'delivery')).toEqual([])
  h.engine.dispatchTaskGroup(h.id)
  expect(h.engine.taskGroup(h.id, 'local-owner')).toEqual(detail)
  expect(h.store.cluster.events.recent(h.id).filter(event => event.type === 'delivery.completed')).toHaveLength(1)
  const reopened = new Store(h.filename); clean.push(() => reopened.close())
  expect(reopened.cluster.groups.get(h.id)!.stage).toBe('completed')
  const file = new TaskDelivery(reopened, () => '').file(h.id, detail.delivery!.artifacts[0]!.id, 'local-owner')
  expect(file.data).toBe(''); expect(file.file?.state).toBe('ready')
  expect(await resultText(new TaskDelivery(reopened, () => ''), h.id, file.id)).toBe('Strength,Other\n0,\n')
})
const productionOnly: PlanStep[] = [{ id: 'build', role: 'executor', title: '制作成果', acceptance: '保存实际结果及自检证据', depends_on: [] }]
const newRound: PlanStep[] = [{ ...productionOnly[0]!, id: 'new-build' },
  { id: 'new-review', role: 'verifier', title: '独立验收新成果', acceptance: '核对本轮文件', depends_on: ['new-build'] }]
it('completes a confirmed plan without a verifier, preserving registration metadata and an honest host-owned memory status', async () => {
  const worker = adapter(), calls: string[] = []
  const h = await delivered({ run: (...args) => { calls.push(args[0]); return worker.run(...args) } }, productionOnly)
  expect(calls).toEqual(['executor'])
  expect(h.final.task.stage).toBe('completed'); expect(h.final.grant!.revoked_at).toBeTruthy()
  expect(h.final.delivery!.checks).toEqual([])
  expect(h.final.delivery!.manifest).toMatchObject({ verification: 'not_requested', check_ids: [], completed_at: expect.any(String) })
  expect(h.final.approvals.filter(item => item.stage === 'delivery')).toEqual([])
  const artifact = h.final.delivery!.artifacts[0]!
  expect(artifact.sha256).toBe(createHash('sha256').update('Strength,Other\n0,\n').digest('hex'))
  writeFileSync(join(h.directory, 'result.csv'), 'changed after completion')
  await expect(resultText(new TaskDelivery(h.store, () => ''), h.id, artifact.id)).rejects.toMatchObject({ code: 'hash_mismatch' })
  const status = h.store.memory.entries.list(h.id).find(entry => entry.kind === 'delivery.status')!
  expect(JSON.parse(status.content)).toMatchObject({ stage: 'completed', verification: 'not_requested' })
  expect(JSON.parse(status.content).self_checked).toBeUndefined()
  h.engine.dispatchTaskGroup(h.id)
  expect(h.store.memory.entries.list(h.id).filter(entry => entry.kind === 'delivery.status')).toHaveLength(1)
  const reopened = new Store(h.filename); clean.push(() => reopened.close())
  expect(reopened.cluster.deliveries.get(h.id)!.manifest!.verification).toBe('not_requested')
})
it('also snapshots text-only results without inferring self-check or independent acceptance', async () => {
  const h = await delivered({ run: async () => response({ state: 'ready', summary: '只读排查结论：需要后续处理。' }) }, productionOnly)
  expect(h.final.task.stage).toBe('completed')
  expect(h.final.delivery!.manifest!.verification).toBe('not_requested')
  expect(h.final.delivery!.artifacts).toHaveLength(1)
  expect(h.final.delivery!.artifacts[0]!.sha256).toBe(createHash('sha256').update('只读排查结论：需要后续处理。').digest('hex'))
})
it('still rechecks disk bytes before completing a plan with no verifier', async () => {
  const h = await run(adapter(), productionOnly)
  const basis = new TaskDelivery(h.store, () => '').decisionBasis(h.final.task)
  writeFileSync(join(h.directory, 'result.csv'), 'changed before completion')
  expect(() => h.engine.deliverTask(h.id, h.final.task.version, { action: 'deliver', basis, at: new Date().toISOString(),
    explanation: '登记结果', thread_id: 'master', turn_id: 'decision' }, undefined, deliveryIdentity())).toThrow(/变化|变更/)
  const detail = h.engine.taskGroup(h.id, 'local-owner')
  expect(detail.task.stage).toBe('verifying')
  expect(detail.delivery!.manifest).toBeUndefined()
  expect(detail.grant!.revoked_at).toBeUndefined()
})
it('rejects an attempt to waive verification on a plan that includes a verifier', async () => {
  const h = await run(adapter('failed')), state = h.final.delivery!
  state.manifest = { id: 'forged', hash: 'forged', plan_hash: h.final.plan!.hash, artifact_ids: state.artifacts.map(item => item.id),
    check_ids: [], created_at: '', verification: 'not_requested' }
  h.store.cluster.deliveries.save(h.id, state)
  expect(() => new TaskDelivery(h.store, () => '').confirm(h.final.task, 'forged', 'local-owner', 'approve')).toThrow('不能跳过')
  expect(h.engine.taskGroup(h.id, 'local-owner').task.stage).toBe('verifying')
})
it.each(['failed', 'pending', 'not_applicable'] as const)('keeps %s checks out of approval and preserves review history on replanning', async status => {
  const h = await run(adapter(status))
  expect(h.final.task.stage).toBe('verifying'); expect(h.final.delivery!.manifest).toBeUndefined()
  expect(h.final.task.blocker).toContain('等待总控')
  expect(h.final.work_items.map(item => item.attempts)).toEqual([1, 1])
  const revised = h.engine.requestTaskPlan(h.id, { expected_version: h.final.task.version, feedback: '仅补充独立验证' }, deliveryIdentity())
  expect(revised.delivery!.artifacts).toHaveLength(2); expect(revised.delivery!.checks.map(c => c.status)).toEqual([status, status])
  const producer = h.final.work_items[0]!.id
  expect(h.store.tickets.get(producer)!.ended!.outcome).toBe('completed')
  expect(h.store.memory.entries.list(h.id, '@master').some(entry => entry.kind === 'execution.snapshot' && entry.content.includes(producer))).toBe(true)
})
it('rejects forged artifact hashes without saving partial acceptance or completing the task', async () => {
  const h = await run(adapter('passed', true))
  expect(h.final.task.stage).toBe('waiting_input'); expect(h.final.delivery!.checks).toEqual([])
  expect(h.final.delivery!.manifest).toBeUndefined()
})
it('reports verification problems through the master and handles discussion and rework through ordinary task messages', async () => {
  const h = await run(adapter('failed')), originalPlan = h.final.plan!, originalGrant = h.final.grant!
  const explanation = '独立核查未通过：两份成果仍有问题，请在聊天中说明修改要求。'
  const masterThread = crypto.randomUUID()
  const masterReply = (output: unknown) => ({ ...response(output), thread_id: masterThread })
  const master: Reasoner = { run: async (_role, input) => {
    const context = JSON.parse(input)
    if (context.purpose === 'master_communication') {
      expect(context.stage).toBe('verifying'); expect(context.source).toBe('delivery.decision')
      expect(context.delivery.checks.map((c: {status: string}) => c.status)).toEqual(['failed', 'failed'])
      expect(context.delivery_instruction).toContain('不能降低用户要求')
      return masterReply({ reply: explanation, questions: [] })
    }
    if (context.purpose === 'task_message') {
      expect(context.blocker).toContain('等待用户回复'); expect(context.available_controls).toContain('replan')
      return masterReply({ reply: context.message === '哪里没通过' ? '需要修正成果内容。' : '已安排本轮修正与复验，等待确认计划。',
        forward: null, control: context.message === '哪里没通过' ? null : 'replan' })
    }
    return masterReply({ title: '修正与复验', revision_request: { base_hash: context.base_hash, reason: context.feedback,
      links: [{ from: ['build', 'verify'], to: ['review'] }] }, execution: { runtime: 'agent_profiles', working_directory: h.directory,
      tools: ['native'], network_access: true, external_data: '仅合成内容', max_workers: 1 }, steps: [
      { id: 'review', role: 'verifier', title: '重新验收', acceptance: '核对选定版本', depends_on: [],
        reuse_artifact_ids: h.final.delivery!.artifacts.map(item => item.id) },
    ] })
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  enqueueDecision(h)
  await h.effects.idle()
  expect(h.engine.taskGroup(h.id, 'local-owner').task.reply).toBe(explanation)
  orchestrator.message(h.id, { text: '哪里没通过' }, deliveryIdentity()); await h.effects.idle()
  expect(h.engine.taskGroup(h.id, 'local-owner').task).toMatchObject({ stage: 'verifying', plan_id: originalPlan.id, grant_id: originalGrant.id })
  orchestrator.message(h.id, { text: '只复验这两份成果' }, deliveryIdentity()); await h.effects.idle()
  await vi.waitFor(() => expect(h.engine.taskGroup(h.id, 'local-owner').task.pending_revision?.stage).toBe('plan'))
  const revised = h.engine.taskGroup(h.id, 'local-owner')
  expect(revised.pending_plan!.steps[0]!.reuse_artifact_ids).toEqual(h.final.delivery!.artifacts.map(item => item.id))
  expect(revised.task.grant_id).toBe(originalGrant.id); expect(h.store.cluster.grants.get(originalGrant.id)!.revoked_at).toBeUndefined()
  expect(h.store.cluster.groups.list()).toHaveLength(1)
})
it('refuses changed completed downloads, preserves historical checks and requires a new reviewed plan for changes', async () => {
  const h = await delivered(), original = h.final.delivery!.artifacts[0]!
  writeFileSync(join(h.directory, 'result.csv'), 'changed')
  await expect(resultText(new TaskDelivery(h.store, () => ''), h.id, original.id)).rejects.toMatchObject({ code: 'hash_mismatch' })
  const revised = h.engine.requestTaskPlan(h.id, { expected_version: h.final.task.version, feedback: '修改后重新验收' }, deliveryIdentity())
  expect(revised.task.stage).toBe(h.final.task.stage); expect(revised.delivery!.manifest).toEqual(h.final.delivery!.manifest)
  expect(revised.delivery!.checks).toHaveLength(2); expect(revised.delivery!.artifacts).toHaveLength(2)
  expect(new TaskDelivery(h.store, () => '').candidates(h.id).map(f => f.id)).toContain(original.id)
})
it('invalidates acceptance when a verifier changes the reviewed file, while preserving the registered digest', async () => {
  const worker = adapter(), h = await run({ run: async (...args) => {
    const result = await worker.run(...args)
    if (args[0] === 'verifier') writeFileSync(join(args[5]!.directory, 'result.csv'), 'unexpected change')
    return result
  } })
  expect(h.final.task.stage).toBe('verifying')
  const [changed, unaffected] = h.final.delivery!.checks
  expect(changed?.review_reason).toContain('变化')
  expect(unaffected?.review_reason).toBeUndefined()
  const service = new TaskDelivery(h.store, () => '')
  expect(service.selectedChecks(h.final.task, service.candidates(h.id)).map(c => c.id)).toEqual([unaffected!.id])
  expect(h.final.delivery!.manifest).toBeUndefined()
  expect(() => decideDelivery(h, h.id, 'deliver_with_issues')).toThrow(/变化|变更|副作用/)
  const artifact = h.final.delivery!.artifacts[0]!
  expect(new TaskDelivery(h.store, () => '').file(h.id, artifact.id, 'local-owner')).toMatchObject({ data: '', sha256: createHash('sha256').update('Strength,Other\n0,\n').digest('hex') })
  await expect(resultText(new TaskDelivery(h.store, () => ''), h.id, artifact.id)).rejects.toMatchObject({ code: 'hash_mismatch' })
})
it('does not infer independent acceptance from legacy ready reports', async () => {
  const h = await run({ run: async () => response({ state: 'ready', summary: '检查通过，正式交付完成' }) })
  expect(h.final.task.stage).toBe('verifying'); expect(h.final.delivery!.checks).toEqual([])
  expect(h.final.delivery!.manifest).toBeUndefined()
})
it('preserves a legacy report and permits rework planning when its original file has disappeared', async () => {
  const h = await run({ run: async (role, _input, _schema, _signal, _config, session) => {
    if (role !== 'verifier') writeFileSync(join(session!.directory, 'legacy.txt'), '旧成果')
    return response({ state: 'ready', summary: '旧工作项已结束', ...(role !== 'verifier' ? { blocks: [{ type: 'file', source: 'legacy.txt', name: '旧成果.txt' }] } : {}) })
  } })
  h.store.delete('cluster-delivery:' + h.id); unlinkSync(join(h.directory, 'legacy.txt'))
  const revised = h.engine.requestTaskPlan(h.id, { expected_version: h.final.task.version, feedback: '整理旧成果后补验收' }, deliveryIdentity())
  expect(revised.task.stage).toBe(h.final.task.stage); expect(revised.delivery!.manifest).toEqual(h.final.delivery!.manifest)
  expect(revised.delivery!.legacy_import_issues).toHaveLength(1)
  expect(h.store.memory.entries.list(h.id, '@master').some(entry => entry.kind === 'execution.snapshot' && entry.content.includes('旧工作项已结束'))).toBe(true)
})
it.each(['codex_app_server', 'claude_cli', 'antigravity_cli', 'provider_api', 'dsh'] as const)('inherits approved permissions without role overrides for %s', async runtime => {
  const worker = adapter(), h = deliveryHost({ run: async (...args) => {
    expect(args[4]!.agent.runtime).toBe(runtime)
    expect(args[5]!.read_only).toBe(false)
    expect(args[5]!.permission_mode).toBeUndefined()
    expect(JSON.parse(args[1]).approved_scope).toMatchObject({ tools: ['native'], permission_mode: 'ask' })
    return worker.run(...args)
  } }); clean.push(() => h.close())
  if (runtime !== 'codex_app_server') h.settings.saveRuntime(runtime, { expected_version: h.settings.runtime(runtime).version,
    path: runtime === 'provider_api' ? 'http://127.0.0.1:19999/v1' : process.execPath, model: 'controlled', api_key_env: '' }, deliveryIdentity())
  for (const id of ['executor', 'verifier']) {
    const { id: _id, version, ...profile } = h.settings.agents().find(agent => agent.id === id)!
    h.settings.saveAgent(id, { ...profile, runtime, model: 'controlled', expected_version: version }, deliveryIdentity())
  }
  const start = h.prepare(); h.effects.start(); await h.effects.idle()
  expect(decideDelivery(h, start.task.id).task.stage).toBe('completed')
})
it('rechecks preserved results in a new plan and never uses acceptance records from an old plan', async () => {
  let failed = true, producerCalls = 0
  const h = await run({ run: (...args) => { if (args[0] !== 'verifier') producerCalls++; return adapter(failed ? 'failed' : 'passed').run(...args) } })
  failed = false
  const revised = h.engine.requestTaskPlan(h.id, { expected_version: h.final.task.version, feedback: '补充复验，不重跑制作' }, deliveryIdentity())
  revised.task.planning!.state = 'completed'; h.store.cluster.groups.save(revised.task)
  const started = h.prepare([{ id: 'review', role: 'verifier', title: '复验已有成果', acceptance: '重新核对确定版本', depends_on: [],
    reuse_artifact_ids: h.final.delivery!.artifacts.map(item => item.id) }], revised)
  await h.effects.idle()
  const final = decideDelivery(h, started.task.id)
  expect(producerCalls).toBe(1); expect(final.task.stage).toBe('completed')
  expect(final.delivery!.checks.map(c => c.status)).toEqual(['failed', 'failed', 'passed', 'passed'])
  expect(final.delivery!.manifest!.check_ids).toHaveLength(2)
  expect(final.delivery!.manifest!.check_ids.every(id => final.delivery!.checks.find(item => item.id === id)!.plan_hash === final.plan!.hash)).toBe(true)
})
it.each([false, true])('isolates a new plan from abandoned files and reports, including legacy unarchived state (%s)', async legacy => {
  let next = false
  const h = await run({ run: async (...args) => {
    const context = JSON.parse(args[1])
    if (!next) {
      if (context.work_item.id === 'report') return response({ state: 'ready', summary: '已作废计划的扩充报告' })
      return adapter('not_applicable').run(...args)
    }
    if (args[0] !== 'verifier') {
      for (const path of ['README.md', 'model-integration.md']) writeFileSync(join(args[5]!.directory, path), '本轮文档')
      return response({ state: 'ready', summary: '本轮两份文档已修改', delivery: {
        files: ['README.md', 'model-integration.md'].map(path => ({ path, name: path })), checks: [],
      } })
    }
    expect(context.delivery_candidates.map((item: any) => item.path)).toEqual(['README.md', 'model-integration.md'])
    expect(context.file_handoff.map((item: any) => item.name)).toEqual(['README.md', 'model-integration.md'])
    return response({ state: 'ready', summary: '本轮文档通过', delivery: { files: [], checks: context.delivery_candidates.map((item: any) => ({
      artifact_id: item.id, sha256: item.sha256, status: 'passed', method: '读取本轮文档', evidence: '内容与本轮要求一致',
    })) } })
  } }, [productionOnly[0]!, { id: 'report', role: 'document_builder', title: '扩充报告', acceptance: '旧计划报告', depends_on: ['build'] },
    { id: 'verify', role: 'verifier', title: '旧计划验收', acceptance: '核对旧成果', depends_on: ['report'] }])
  expect(h.final.task.stage).toBe('verifying'); expect(h.final.delivery!.artifacts).toHaveLength(3)
  const checks = h.final.delivery!.checks
  unlinkSync(join(h.directory, 'result.csv')); unlinkSync(join(h.directory, 'notes.txt'))
  const revised = h.engine.requestTaskPlan(h.id, { expected_version: h.final.task.version, feedback: '作废扩充计划，只修改两份文档' }, deliveryIdentity())
  const history = revised.delivery!.artifacts
  if (!legacy) expect(new TaskDelivery(h.store, () => '').candidates(h.id)).toHaveLength(3)
  revised.task.planning!.state = 'completed'; h.store.cluster.groups.save(revised.task); next = true
  h.prepare(newRound, revised)
  if (legacy) {
    const state = h.store.cluster.deliveries.get(h.id)!; delete state.archived_artifact_ids
    h.store.cluster.deliveries.save(h.id, state)
  }
  await h.effects.idle()
  const final = decideDelivery(h, h.id), delivery = new TaskDelivery(h.store, () => '')
  expect(final.task.stage).toBe('completed'); expect(final.delivery!.manifest!.verification).toBe('reported')
  expect(delivery.candidates(h.id).map(item => item.path)).toEqual(['README.md', 'model-integration.md'])
  expect(final.delivery!.manifest!.artifact_ids).toEqual(delivery.candidates(h.id).map(item => item.id))
  expect(final.delivery!.archived_artifact_ids).toEqual(expect.arrayContaining(history.map(item => item.id)))
  expect(final.delivery!.artifacts.slice(0, 3)).toEqual(history); expect(final.delivery!.checks.slice(0, 3)).toEqual(checks)
  const reopened = new Store(h.filename); clean.push(() => reopened.close())
  expect(new TaskDelivery(reopened, () => '').candidates(h.id).map(item => item.path)).toEqual(['README.md', 'model-integration.md'])
})
it('reuses only explicitly selected versions and rejects unknown or foreign artifact IDs without revising the plan', async () => {
  const h = await run(adapter('failed')), foreign = await run()
  const revised = h.engine.requestTaskPlan(h.id, { expected_version: h.final.task.version, feedback: '只复验结果，放弃说明文件' }, deliveryIdentity())
  revised.task.planning!.state = 'completed'; h.store.cluster.groups.save(revised.task)
  for (const id of ['unknown', foreign.final.delivery!.artifacts[0]!.id]) {
    expect(() => h.engine.saveTaskPlan(h.id, { expected_version: revised.task.version, steps: [{ id: 'review', role: 'verifier',
      title: '复验', acceptance: '核对选定版本', depends_on: [], reuse_artifact_ids: [id] }] }, deliveryIdentity())).toThrow('复用成果')
    expect(h.store.cluster.plans.count(h.id)).toBe(1)
  }
  const kept = h.final.delivery!.artifacts[0]!, dropped = h.final.delivery!.artifacts[1]!
  unlinkSync(join(h.directory, dropped.path!))
  const proposed = h.engine.saveTaskPlan(h.id, { expected_version: revised.task.version,
    revision_request: { base_hash: revised.plan!.hash, reason: '仅保留所选版本', links: [{ from: ['build', 'verify'], to: ['review'] }] }, steps: [{ id: 'review', role: 'verifier',
    title: '复验', acceptance: '核对选定版本', depends_on: [], reuse_artifact_ids: [kept.id] }] }, deliveryIdentity())
  const plan = h.engine.approveTaskStage(h.id, { expected_version: proposed.task.version, stage: 'plan',
    target_hash: proposed.pending_plan!.hash, execution_hash: proposed.pending_envelope!.hash, decision: 'approve' }, deliveryIdentity())
  const delivery = new TaskDelivery(h.store, () => '')
  expect(delivery.candidates(h.id).map(item => item.id)).toEqual([kept.id])
  expect(delivery.prepare(plan.task)).toContain('总控交付决定')
  expect(delivery.state(h.id).manifest).toBeUndefined()
  expect(() => decideDelivery(h, h.id)).toThrow('当前阶段')
})
it.each(['controller', 'legacy'] as const)('keeps missing files from a previously %s completed round out of the new round', async mode => {
  let nextRound = false
  const h = await (mode === 'legacy' ? legacyCompleted : delivered)({ run: async (...args) => {
    if (!nextRound) return adapter().run(...args)
    if (args[0] !== 'verifier') {
      writeFileSync(join(args[5]!.directory, '1111.md'), '1111')
      return response({ state: 'ready', summary: '新文件已完成', delivery: { files: [{ path: '1111.md', name: '1111.md' }], checks: [] } })
    }
    const candidates = JSON.parse(args[1]).delivery_candidates
    expect(candidates.map((item: any) => item.path)).toEqual(['1111.md'])
    return response({ state: 'ready', summary: '本轮文件检查通过', delivery: { files: [], checks: candidates.map((item: any) => ({
      artifact_id: item.id, sha256: item.sha256, status: 'passed', method: '读取本轮四字节文件', evidence: '内容精确为 1111，无未验证项。',
    })) } })
  } })
  const previous = h.final.delivery!.artifacts[0]!
  if (mode === 'legacy') {
    const state = h.store.cluster.deliveries.get(h.id)!
    delete state.manifest!.completed_at
    state.manifest!.confirmed_at = new Date().toISOString(); state.manifest!.confirmed_by = 'local-owner'
    h.store.cluster.deliveries.save(h.id, state)
    h.store.cluster.approvals.add({ id: crypto.randomUUID(), task_group_id: h.id, stage: 'delivery', decision: 'approve',
      target_hash: state.manifest!.hash, actor: 'local-owner', expected_version: h.final.task.version, at: new Date().toISOString() })
  }
  unlinkSync(join(h.directory, 'result.csv')); unlinkSync(join(h.directory, 'notes.txt'))
  const revised = h.engine.requestTaskPlan(h.id, { expected_version: h.final.task.version, feedback: '只新增 1111.md' }, deliveryIdentity())
  if (mode === 'legacy') {
    // Simulate a round that was reopened before archive markers existed.
    const state = h.store.cluster.deliveries.get(h.id)!; delete state.archived_artifact_ids; h.store.cluster.deliveries.save(h.id, state)
  }
  revised.task.planning!.state = 'completed'; h.store.cluster.groups.save(revised.task); nextRound = true
  h.prepare(newRound, revised); await h.effects.idle()
  const final = decideDelivery(h, h.id)
  expect(final.task.stage).toBe('completed')
  expect(final.delivery!.manifest!.artifact_ids).toHaveLength(1)
  expect(final.delivery!.artifacts).toHaveLength(3)
  expect(new TaskDelivery(h.store, () => '').file(h.id, previous.id, 'local-owner').sha256).toBe(previous.sha256)
  await expect(resultText(new TaskDelivery(h.store, () => ''), h.id, previous.id)).rejects.toMatchObject({ code: 'not_found' })
})
it('preserves a legacy pending user confirmation on restart without launching workers or the controller', async () => {
  const h = await run(), state = h.store.cluster.deliveries.get(h.id)!
  state.manifest = { id: 'legacy', hash: 'sha256:' + 'a'.repeat(64), plan_hash: h.final.plan!.hash, verification: 'passed',
    check_ids: state.checks.map(c => c.id), artifact_ids: state.artifacts.map(f => f.id), created_at: new Date().toISOString() }
  h.store.cluster.deliveries.save(h.id, state)
  h.store.cluster.groups.save({ ...h.final.task, stage: 'awaiting_delivery_approval' })
  const master: Reasoner = { run: vi.fn(async () => response({ reply: '不应调用。', questions: [] })) }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  orchestrator.recover(); await h.effects.idle()
  const final = h.engine.taskGroup(h.id, 'local-owner')
  expect(final.task.stage).toBe('awaiting_delivery_approval'); expect(final.delivery!.manifest).toEqual(state.manifest)
  expect(master.run).not.toHaveBeenCalled(); expect(final.work_items.map(item => item.attempts)).toEqual([1, 1])
  expect(final.approvals.filter(item => item.stage === 'delivery')).toEqual([])
  const approved = h.engine.approveTaskStage(h.id, { expected_version: final.task.version, stage: 'delivery',
    target_hash: state.manifest.hash, decision: 'approve' }, deliveryIdentity())
  expect(approved.task.stage).toBe('completed')
  expect(approved.delivery!.manifest!.confirmed_by).toBe('local-owner')
})
it('blocks self-acceptance even if the same member changes roles between plans', async () => {
  const h = await run(adapter('failed'))
  const revised = h.engine.requestTaskPlan(h.id, { expected_version: h.final.task.version, feedback: '换成员验证' }, deliveryIdentity())
  revised.task.planning!.state = 'completed'; h.store.cluster.groups.save(revised.task)
  const { id: _id, version, ...profile } = h.settings.agents().find(agent => agent.id === 'executor')!
  h.settings.saveAgent('executor', { ...profile, role: 'verifier', expected_version: version }, deliveryIdentity())
  expect(() => h.prepare([{ id: 'review', role: 'verifier', agent_id: 'executor', title: '复验', acceptance: '独立检查', depends_on: [],
    reuse_artifact_ids: h.final.delivery!.artifacts.map(item => item.id) }], revised)).toThrow('成果制作成员不能验收自己的成果')
  const final = h.engine.taskGroup(h.id, 'local-owner')
  expect(final.task.version).toBe(revised.task.version); expect(final.delivery!.checks).toHaveLength(2)
  expect(final.delivery!.manifest).toBeUndefined()
})
it.each(['pending', 'not_applicable', 'failed'] as const)('handles mixed passed and %s reviews', async status => {
  const worker = adapter()
  const h = await run({ run: (...args) => {
    if (args[0] === 'verifier' && (JSON.parse(args[1]).work_item?.id ?? args[5]!.resumed_thread) === 'second') return adapter(status).run(...args)
    return worker.run(...args)
  } }, [
    { id: 'build', role: 'executor', title: '制作', acceptance: '文件', depends_on: [] },
    { id: 'first', role: 'verifier', title: '检查内容', acceptance: '逐项核对', depends_on: ['build'] },
    { id: 'second', role: 'verifier', title: '检查排版', acceptance: '逐项核对', depends_on: ['first'] },
  ])
  expect(h.final.task.stage, h.final.task.blocker).toBe('verifying')
  expect(h.final.delivery!.manifest).toBeUndefined()
  expect(h.engine.canVerify(h.id)).toBe(true)
  expect(() => h.engine.dispatchVerification(h.id, { expected_version: h.final.task.version }, deliveryIdentity())).toThrow('指定补验步骤')
  const supplement = (version: number) => h.engine.dispatchVerification(h.id, { expected_version: version, step_id: 'second',
    instruction: '重新核对排版' }, deliveryIdentity())
  supplement(h.final.task.version)
  await h.effects.idle()
  const result = h.engine.taskGroup(h.id, 'local-owner')
  expect(result.task.stage).toBe('verifying')
  expect(result.delivery!.checks.filter(c => c.status === status)).toHaveLength(2)
  expect(() => supplement(result.task.version)).toThrow('无法补验')
  expect(decideDelivery(h, h.id, 'deliver_with_issues').task.stage).toBe('completed')
  expect(h.engine.canVerify(h.id)).toBe(false)
})

it('keeps a failed independent reviewer from being masked by a later passed reviewer', async () => {
  const worker = adapter(), h = deliveryHost({ run: async (...args) => {
      if (args[0] === 'verifier' && (JSON.parse(args[1]).work_item?.id ?? args[5]!.resumed_thread) === 'first') return adapter('failed').run(...args)
    return worker.run(...args)
  } }); clean.push(() => h.close())
  const started = h.prepare([
    { id: 'build', role: 'executor', title: '制作', acceptance: '文件', depends_on: [] },
    { id: 'first', role: 'verifier', title: '检查数据', acceptance: '独立核对', depends_on: ['build'] },
    // The two independent reports stay separately attributable.
    { id: 'second', role: 'verifier', title: '检查排版', acceptance: '独立核对', depends_on: ['build'] },
  ]); h.effects.start(); await h.effects.idle()
  const final = h.engine.taskGroup(started.task.id, 'local-owner')
  expect(final.delivery!.checks.filter(c => c.status === 'failed')).toHaveLength(2)
  expect(final.delivery!.checks.filter(c => c.status === 'passed')).toHaveLength(2)
  expect(final.task.stage, final.task.blocker).toBe('verifying')
  expect(final.delivery!.manifest).toBeUndefined()
})
it('rejects ambiguous duplicate checks and escaped file paths', async () => {
  const check = { artifact_id: 'a', sha256: '0'.repeat(64), status: 'passed', method: 'read', evidence: 'checked' }
  expect(DeliveryOutputSchema.safeParse({ files: [], checks: [check, check] }).success).toBe(false)
  const h = await run({ run: async () => response({ state: 'ready', summary: '非法文件', delivery: { files: [{ path: '../outside.txt', name: 'outside.txt' }], checks: [] } }) })
  expect(h.final.task.stage).toBe('waiting_input'); expect(h.final.delivery!.artifacts).toEqual([])
})
it('rolls back a controller decision, manifest and grant revocation if settlement cannot be saved', async () => {
  const h = await run(adapter('failed'))
  h.store.db.exec("CREATE TRIGGER fail_auto_completion BEFORE UPDATE ON cluster_task_group WHEN json_extract(NEW.value, '$.stage')='completed' BEGIN SELECT RAISE(ABORT, 'settlement rejected'); END;")
  expect(() => decideDelivery(h, h.id, 'deliver_with_issues')).toThrow('settlement rejected')
  const unchanged = h.engine.taskGroup(h.id, 'local-owner')
  expect(unchanged.task.stage).toBe('verifying'); expect(unchanged.grant!.revoked_at).toBeUndefined()
  expect(unchanged.delivery!.checks).toEqual(h.final.delivery!.checks)
  expect(unchanged.delivery!.manifest).toBeUndefined()
})
it.each(['ask', 'auto'] as const)('preserves the explicit read-only scope for a verifier under %s permissions', async mode => {
  const h = deliveryHost({ run: async (_role, input, _schema, _signal, _config, session) => {
    expect(session!.read_only).toBe(true); expect(session!.permission_mode).toBe(mode)
    expect(JSON.parse(input).approved_scope).toMatchObject({ tools: ['native-read-only'], permission_mode: mode })
    return response({ state: 'ready', summary: '只读范围保持，没有文件变更' })
  } }); clean.push(() => h.close())
  const seed = h.engine.createTaskGroup({ title: '显式只读', goal: '仅只读检查', permission_mode: mode, project_id: 'delivery-project' }, deliveryIdentity())
  h.prepare([{ id: 'verify', role: 'verifier', title: '只读检查', acceptance: '不修改文件', depends_on: [] }], seed, ['native-read-only'])
  h.effects.start(); await h.effects.idle()
  expect(h.store.tickets.list().filter(t => t.cluster).at(-1)!.assignments.at(-1)!.report!.state).toBe('ready')
})
it.each(['auto', 'full'] as const)('lets a verifier calculate hashes and write an authorized independent report with %s permissions', async mode => {
  const worker = adapter(), h = deliveryHost({ run: async (...args) => {
    if (args[0] === 'verifier') {
      expect(args[5]!.permission_mode).toBe(mode); expect(args[5]!.read_only).toBe(false)
      const file = join(args[5]!.directory, 'result.csv')
      const hash = execFileSync(process.execPath, ['-e', "const fs=require('node:fs'),crypto=require('node:crypto');process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))", file], { windowsHide: true, encoding: 'utf8' })
      expect(hash).toBe(JSON.parse(args[1]).delivery_candidates[0].sha256)
      writeFileSync(join(args[5]!.directory, 'verification-report.md'), `独立复算 SHA256：${hash}`)
      if (mode === 'full') {
        expect(await args[5]!.request('item/fileChange/requestApproval', { file: 'verification-report.md' })).toEqual({ decision: 'accept' })
        expect(await args[5]!.request('item/permissions/requestApproval', { permissions: { fileSystem: { write: ['.'] } } })).toEqual({ permissions: { fileSystem: { write: ['.'] } }, scope: 'turn' })
      }
    }
    return worker.run(...args)
  } }); clean.push(() => h.close())
  const seed = h.engine.createTaskGroup({ title: '按批准权限验收', goal: '独立核对成果并生成独立验收报告', permission_mode: mode, project_id: 'delivery-project' }, deliveryIdentity())
  const started = h.prepare([...productionOnly, { id: 'verify', role: 'verifier', title: '验收', acceptance: '生成报告',
    depends_on: ['build'], write_paths: ['verification-report.md'] }], seed); h.effects.start(); await h.effects.idle()
  expect(decideDelivery(h, started.task.id).task.stage).toBe('completed')
  expect(readFileSync(join(h.directory, 'verification-report.md'), 'utf8')).toContain('独立复算 SHA256')
})
it.each(['确认当前成果交付，完成任务', '退回当前交付'])('does not expose delivery approval controls after a controller decision: %s', async text => {
  const h = await delivered()
  const master: Reasoner = { run: async (_role, input) => {
    const context = JSON.parse(input)
    if (context.purpose === 'master_communication') return response({ reply: '成果已通过验收，任务完成。', questions: [] })
    expect(context.available_controls).toEqual(['replan'])
    return response({ reply: '已完成；如有具体修改要求可以安排新计划。', forward: null, control: null })
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  orchestrator.message(h.id, { text }, deliveryIdentity()); await h.effects.idle()
  expect(h.engine.taskGroup(h.id, 'local-owner').task.stage).toBe('completed')
  expect(h.engine.taskGroup(h.id, 'local-owner').approvals.filter(item => item.stage === 'delivery')).toEqual([])
})
it('asks the controller for one decision before completion and binds that reply to the file snapshots', async () => {
  const h = deliveryHost(adapter()); clean.push(() => h.close())
  let release!: () => void, started!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve }), entered = new Promise<void>(resolve => { started = resolve })
  let calls = 0, request: unknown, activeSession: unknown
  const master: Reasoner = { run: async (_role, input, _schema, _signal, _configuration, session) => {
    calls++; request = JSON.parse(input); activeSession = session
    started(); await waiting
    return response({ reply: '成果已通过独立验收，任务已完成。', questions: [], control: 'deliver' })
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  const start = h.prepare(); h.effects.start(); await entered
  const id = start.task.id
  const pending = h.engine.taskGroup(id, 'local-owner')
  try {
    expect(orchestrator.communicationStatus(id, 'local-owner')).toEqual({ task_id: id, kind: 'delivery', state: 'running' })
    expect(() => orchestrator.communicationStatus(id, 'another-owner')).toThrow('只有任务所有者')
    expect(pending.task.stage).toBe('verifying'); expect(pending.grant!.revoked_at).toBeUndefined()
    expect(pending.delivery!.manifest).toBeUndefined()
    expect(activeSession).toBeUndefined()
    expect(request).toMatchObject({ stage: 'verifying', source: 'delivery.decision', available_controls: expect.arrayContaining(['deliver']),
      delivery: { artifacts: expect.arrayContaining([expect.objectContaining({ path: 'result.csv' })]),
        checks: expect.arrayContaining([expect.objectContaining({ status: 'passed' })]) } })
    h.engine.dispatchTaskGroup(id)
  } finally { release() }
  await h.effects.idle()
  expect(calls).toBe(1); expect(orchestrator.communicationStatus(id, 'local-owner')).toBeUndefined()
  const final = h.engine.taskGroup(id, 'local-owner'), entries = h.store.memory.entries.list(id, undefined, 0, 1000)
  expect(final.task.stage).toBe('completed'); expect(final.grant!.revoked_at).toBeTruthy()
  expect(final.delivery!.manifest!.master_decision!.action).toBe('deliver')
  expect(final.task.reply).toBe('成果已通过独立验收，任务已完成。')
  expect(entries.filter(entry => entry.kind === 'agent.reply' && !entry.scope).map(entry => entry.content)).toEqual([final.task.reply])
  const closing = entries.find(entry => entry.key === 'communication-reply:decision:' + id + ':' + pending.task.version + ':0')!
  expect(entries.filter(entry => entry.file_changes_ref)).toEqual([closing])
  expect(fileChanges(h.store, id, 'local-owner', true, closing.file_changes_ref).files.some(file => file.path === 'result.csv' && file.artifact)).toBe(true)
  expect(final.work_items.map(item => item.attempts)).toEqual([1, 1])
  orchestrator.recover(); await h.effects.idle()
  expect(calls).toBe(1)
})
it.each(['解释一下这份成果', '你好', '先不要规划，只聊一下下一步'])('keeps confirmed delivery unchanged after %s without running workers again', async text => {
  const h = await run(), stages: string[] = []
  const master: Reasoner = { run: async (_role, input, _schema, _signal, _configuration, session) => {
    const context = JSON.parse(input); stages.push(context.stage)
    if (context.purpose === 'task_message') expect(session).toMatchObject({ read_only: true, purpose: 'master_readonly' })
    else expect(session).toBeUndefined()
    if (context.purpose === 'task_message') {
      expect(context.available_controls).toEqual(['replan'])
      return response({ reply: '后续问题说明，不产生新的交付。', forward: null, control: null })
    }
    return response({ reply: '交付已确认，保留未执行 Office 实机检查的边界。', questions: [], control: 'deliver' })
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  enqueueDecision(h)
  await h.effects.idle()
  expect(stages).toEqual(['verifying'])
  expect(h.engine.taskGroup(h.id, 'local-owner').task.reply).toContain('交付已确认')
  expect(h.store.cluster.groups.get(h.id)!.ticket_ids).toEqual(h.final.task.ticket_ids)
  const closing = h.store.memory.entries.list(h.id, '', 0, 1000).find(entry => entry.file_changes_ref)!
  const snapshot = fileChanges(h.store, h.id, 'local-owner', true, closing.file_changes_ref)
  const before = h.engine.taskGroup(h.id, 'local-owner')
  orchestrator.message(h.id, { text }, deliveryIdentity())
  await h.effects.idle()
  expect(h.engine.taskGroup(h.id, 'local-owner')).toMatchObject({ task: before.task, plan: before.plan, grant: before.grant,
    envelope: before.envelope, delivery: before.delivery, work_items: before.work_items, approvals: before.approvals })
  expect(h.store.memory.entries.list(h.id, '', 0, 1000).filter(entry => entry.file_changes_ref)).toEqual([closing])
  expect(fileChanges(h.store, h.id, 'local-owner', true, closing.file_changes_ref)).toEqual(snapshot)
  expect(h.store.cluster.events.recent(h.id).some(event => event.type === 'conversation.replied' && event.data.reply === '后续问题说明，不产生新的交付。')).toBe(true)
})
it.each(['继续修改刚才交付的说明文件', '启动一个任务，让实现 agent 建立一个 md 文件，内容为 1111'])('starts a new reviewed plan in the same delivered chat after %s', async text => {
  const h = await run()
  const masterThread = crypto.randomUUID()
  const masterReply = (output: unknown) => ({ ...response(output), thread_id: masterThread })
  const master: Reasoner = { run: async (_role, input) => {
    const context = JSON.parse(input)
    if (context.purpose === 'master_communication') return masterReply({ reply: '此前成果已确认交付。', questions: [], control: 'deliver' })
    if (context.purpose === 'task_message') {
      expect(context).toMatchObject({ stage: 'completed', mode: 'plan', message: text, available_controls: ['replan'], available_targets: [] })
      expect(context.control_instructions).toContain('已交付')
      return masterReply({ reply: '正在根据新要求安排下一轮计划，等待确认。', forward: null, control: 'replan' })
    }
    expect(context.feedback).toBe(text)
    expect(context.delivery.artifacts).toEqual(confirmed.delivery!.artifacts)
    return masterReply({ title: '下一轮工作', revision_request: { base_hash: context.base_hash, reason: text,
      links: [{ from: ['build', 'verify'], to: ['next-build', 'next-verify'] }] }, execution: { runtime: 'agent_profiles', working_directory: h.directory,
      tools: ['native'], network_access: true, external_data: '隔离合成资料', max_workers: 1 }, steps: [
      { id: 'next-build', role: 'executor', title: '处理本条要求', acceptance: text, depends_on: [] },
      { id: 'next-verify', role: 'verifier', title: '核对本轮成果', acceptance: '独立核对修改', depends_on: ['next-build'] },
    ] })
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  enqueueDecision(h); await h.effects.idle()
  const confirmed = h.engine.taskGroup(h.id, 'local-owner')
  expect(confirmed.task.stage).toBe('completed')
  const closing = h.store.memory.entries.list(h.id, '', 0, 1000).find(entry => entry.file_changes_ref)!
  const snapshot = fileChanges(h.store, h.id, 'local-owner', true, closing.file_changes_ref)
  const version = h.store.cluster.groups.get(h.id)!.version
  expect(() => h.engine.requestTaskPlan(h.id, { expected_version: version, feedback: '' }, deliveryIdentity())).toThrow('新消息')
  expect(() => h.engine.requestTaskPlan(h.id, { expected_version: version - 1, feedback: text }, deliveryIdentity())).toThrow('版本')
  expect(() => h.engine.requestTaskPlan(h.id, { expected_version: version, feedback: text },
    { actor: 'another-owner', idempotency_key: crypto.randomUUID() })).toThrow('所有者')
  const identity = deliveryIdentity(), receipt = orchestrator.message(h.id, { text }, identity)
  await h.effects.idle()
  await vi.waitFor(() => expect(['completed', 'failed']).toContain(h.store.cluster.groups.get(h.id)?.planning?.state))
  expect(h.store.cluster.groups.get(h.id)?.planning?.error).toBeUndefined()
  const next = h.engine.taskGroup(h.id, 'local-owner')
  expect(next.task).toMatchObject({ id: h.id, stage: 'completed', pending_revision: { stage: 'plan' } })
  expect(next.task.mode).toBe(confirmed.task.mode)
  expect(next.grant).toEqual(confirmed.grant); expect(next.pending_envelope!.id).not.toBe(confirmed.envelope!.id); expect(next.work_items).toEqual(confirmed.work_items)
  expect(next.pending_plan!.id).not.toBe(confirmed.plan!.id); expect(h.store.cluster.plans.count(h.id)).toBe(2)
  expect(h.store.cluster.groups.list()).toHaveLength(1)
  expect(h.store.cluster.grants.get(confirmed.grant!.id)!.revoked_at).toBeTruthy()
  expect(next.delivery!.artifacts).toEqual(confirmed.delivery!.artifacts)
  expect(next.delivery!.checks).toEqual(confirmed.delivery!.checks); expect(next.delivery!.manifest).toEqual(confirmed.delivery!.manifest)
  for (const ticketId of confirmed.task.ticket_ids) expect(h.store.tickets.get(ticketId)!.ended!.outcome).toBe('completed')
  expect(fileChanges(h.store, h.id, 'local-owner', true, closing.file_changes_ref)).toEqual(snapshot)
  expect(h.store.cluster.events.recent(h.id).some(event => event.type === 'conversation.replied' && event.data.id === receipt.id
    && (event.data.control as { action?: string })?.action === 'replan')).toBe(true)
  expect(orchestrator.message(h.id, { text }, identity).id).toBe(receipt.id)
  expect(h.store.cluster.plans.count(h.id)).toBe(2)
  const started = h.engine.approveTaskStage(h.id, { expected_version: next.task.version, stage: 'plan',
    target_hash: next.pending_plan!.hash, execution_hash: next.pending_envelope!.hash, decision: 'approve' }, deliveryIdentity())
  await h.effects.idle()
  const final = h.engine.taskGroup(h.id, 'local-owner')
  expect(final.task.stage).toBe('completed')
  expect(started.grant!.id).not.toBe(confirmed.grant!.id)
  expect(final.work_items).toHaveLength(2)
  expect(final.work_items.every(item => item.outcome === 'completed' && !confirmed.task.ticket_ids.includes(item.id))).toBe(true)
  expect(final.delivery!.manifest!.hash).not.toBe(confirmed.delivery!.manifest!.hash)
  expect(fileChanges(h.store, h.id, 'local-owner', true, closing.file_changes_ref)).toEqual(snapshot)
})
it('recovers a legacy completion receipt from SQLite and does not repeat a delivered receipt', async () => {
  const h = await legacyCompleted(); let calls = 0
  const master: Reasoner = { run: async (_role, input) => {
    calls++; expect(JSON.parse(input).stage).toBe('completed')
    return response({ reply: '恢复后的交付收尾汇报。', questions: [] })
  } }
  const first = new Orchestrator(h.store, h.engine, master, master, h.effects)
  const done = h.final; first.recover()
  first.close(); await h.effects.drain()
  const effects = new Effects(h.store, new HealthBoard()), restored = new Orchestrator(h.store, h.engine, master, master, effects)
  clean.push(async () => { restored.close(); await effects.drain() })
  restored.recover(); effects.start(); await effects.idle()
  expect(calls).toBe(1); expect(h.engine.taskGroup(h.id, 'local-owner').task.reply).toBe('恢复后的交付收尾汇报。')
  effects.enqueue('communication', 'duplicate-delivery-notice', { taskId: h.id, planId: done.task.plan_id!, manifestHash: done.delivery!.manifest!.hash })
  restored.recover(); await effects.idle()
  expect(calls).toBe(1)
})
it('shows a legacy completion-report failure in chat while preserving confirmed delivery and not retrying the model', async () => {
  const h = await legacyCompleted(); let calls = 0
  const master: Reasoner = { run: async () => { calls++; throw new Error('AGY 合成收尾超时') } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  const done = h.final; orchestrator.recover()
  await h.effects.idle()
  const final = h.engine.taskGroup(h.id, 'local-owner')
  expect(final.task.stage).toBe('completed'); expect(final.task.blocker).toBeUndefined()
  expect(orchestrator.communicationStatus(h.id, 'local-owner')).toBeUndefined()
  expect(final.delivery!.manifest!.completed_at).toBe(done.delivery!.manifest!.completed_at)
  expect(h.store.cluster.events.recent(h.id).filter(event => event.type === 'orchestrator.notice_failed')).toMatchObject([
    { data: { source: 'delivery.completed', reason: expect.stringContaining('AGY 合成收尾超时') } },
  ])
  h.effects.enqueue('communication', 'same-failed-notice', { taskId: h.id, planId: done.task.plan_id!, manifestHash: done.delivery!.manifest!.hash })
  await h.effects.idle(); expect(calls).toBe(1)
})
it('retries only the latest failed delivery summary, coalesces double clicks, and retains the manifest', async () => {
  const h = await legacyCompleted(), done = h.final, original = structuredClone(done.delivery!.manifest!)
  const calls = vi.fn<Reasoner['run']>(async () => { throw new Error('synthetic') })
  const master: Reasoner = { run: calls }
  const o = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => o.close())
  o.recover(); await h.effects.idle()
  const owner = { actor: 'local-owner', idempotency_key: crypto.randomUUID() }
  const input = { manifest_hash: original.hash, failure_seq: o.deliveryFailure(h.id, original.hash)! }
  expect(input.failure_seq).toBeGreaterThan(0)
  expect(() => o.retryDelivery(h.id, input, { ...owner, actor: 'other' })).toThrow()
  expect(() => o.retryDelivery(h.id, { ...input, manifest_hash: 'stale' }, owner)).toThrow()
  expect(() => o.retryDelivery(h.id, { ...input, failure_seq: input.failure_seq + 1 }, owner)).toThrow()
  calls.mockResolvedValueOnce(response({ reply: '交付汇报成功', questions: [] }))
  o.retryDelivery(h.id, input, owner); o.retryDelivery(h.id, input, owner)
  await h.effects.idle()
  expect(calls).toHaveBeenCalledTimes(2)
  expect(calls.mock.calls[1]![5]).toBeUndefined()
  expect(JSON.parse(calls.mock.calls[1]![1]).source).toBe('delivery.completed')
  expect(o.deliveryFailure(h.id, original.hash)).toBeUndefined()
  expect(() => o.retryDelivery(h.id, input, owner)).toThrow()
  expect(h.engine.taskGroup(h.id,'local-owner').delivery!.manifest).toEqual(original)
  expect(h.engine.taskGroup(h.id,'local-owner').task.reply).toBe('交付汇报成功')
})
it.each(['deleted', 'replaced_manifest'] as const)('rejects a queued completion notice after its task or delivery snapshot is %s', async change => {
  const h = await legacyCompleted(); let calls = 0
  const master: Reasoner = { run: async () => { calls++; return response({ reply: '失效回包' }) } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  const done = h.final; orchestrator.recover()
  if (change === 'deleted') h.store.cluster.groups.save({ ...done.task, deleted_at: new Date().toISOString() })
  else h.store.cluster.deliveries.save(h.id, { ...done.delivery!, manifest: { ...done.delivery!.manifest!, hash: 'sha256:another-manifest' } })
  await h.effects.idle()
  expect(calls).toBe(0)
  expect(h.store.memory.entries.list(h.id, undefined, 0, 1000).filter(entry => !entry.scope && entry.kind === 'agent.reply')).toEqual([])
})
it('streams registered results for same-origin navigation and rejects foreign tasks and cross-site navigation', async () => {
  const h = await run(), master = new Orchestrator(h.store, h.engine, adapter(), adapter(), h.effects); clean.push(() => master.close())
  const handler = managementHandler(clusterRoutes(h.store, h.engine, master), 4178), artifact = h.final.delivery!.artifacts[0]!
  async function request(taskId: string, headers = { host: '127.0.0.1:4178', 'sec-fetch-site': 'same-origin' }) {
    const capture = captureResponse()
    await handler({ method: 'GET', url: `/orchestrator/api/task-groups/${taskId}/results/${artifact.id}/download`, headers } as unknown as IncomingMessage,
      capture.response)
    return capture.result()
  }
  const result = await request(h.id)
  expect(result.status).toBe(200); expect(result.content.toString()).toContain('Strength,Other')
  expect(result.headers['content-disposition']).toContain('attachment')
  expect((await request('another-task')).status).toBe(404)
  expect((await request(h.id, { host: '127.0.0.1:4178', 'sec-fetch-site': 'cross-site' })).status).toBe(403)
})
