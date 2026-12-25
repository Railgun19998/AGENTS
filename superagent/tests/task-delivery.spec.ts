import { afterEach, expect, it, vi } from 'vitest'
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
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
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
  const h = await run({ run: async (_, input) => {
    expect(JSON.parse(input).delivery_candidates).toEqual([])
    return response({ state: 'ready', summary: '你好' })
  } }, [{ id: 'hello', role: 'executor', title: 'hello', acceptance: 'hello', depends_on: [] },
    { id: 'reply', role: 'verifier', title: 'reply', acceptance: 'reply', depends_on: [] }])
  expect(h.final.delivery!.artifacts).toHaveLength(2)
  expect(h.final.delivery!.manifest!.verification).toBe('not_requested')
})

it.each(['passed', 'automatic', 'pending', 'failed', 'revoked'] as const)('limits native supplemental review: %s', async status => {
  let count = 0
  const h = await run({ run: async (...args) => {
    if (args[0] === 'verifier') {
      if (!count++) return response({ state: 'ready', summary: '缺少检查记录' })
      expect(args[5]!.read_only).toBe(false)
      const { file_writes, verify_scratch_dir } = JSON.parse(args[1])
      expect(verify_scratch_dir).toMatch(/^\.agents-verify\//)
      expect(file_writes).toEqual([verify_scratch_dir])
    }
    return adapter(status === 'revoked' || status === 'automatic' ? 'passed' : status).run(...args)
  } })
  expect(h.final.task.stage).toBe('verifying')
  expect(h.engine.canVerify(h.id)).toBe(true)
  if (status === 'revoked') h.store.cluster.grants.revoke(h.final.grant!.id, new Date().toISOString())
  const dispatch = () => h.engine.dispatchVerification(h.id, { expected_version: h.engine.taskGroup(h.id, 'local-owner').task.version }, deliveryIdentity())
  if (status !== 'revoked') {
    if (status === 'passed' || status === 'automatic') {
      const master: Reasoner = { run: async (_, input) => {
        const context = JSON.parse(input)
        if (context.stage === 'verifying') {
          expect(context.available_controls).toContain('dispatch_verification')
          return response({ reply: '申请补验', ...(status === 'automatic' ? { questions: [] } : { forward: null }), control: 'dispatch_verification' })
        }
        return response({ reply: '完成', questions: [] })
      } }
      const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects)
      clean.push(() => orchestrator.close())
      if (status === 'automatic') {
        const ticketId = h.final.work_items.find(item => item.role === 'verifier')!.id
        h.effects.enqueue('communication', 'missing-checks', { ticketId, assignmentId: h.store.tickets.get(ticketId)!.assignments.at(-1)!.id })
      } else orchestrator.message(h.id, { text: '请补验' }, deliveryIdentity())
    } else dispatch()
    await h.effects.idle()
    const detail = h.engine.taskGroup(h.id, 'local-owner')
    expect(count, detail.task.blocker).toBe(status === 'failed' ? 5 : 2)
    const passed = status === 'passed' || status === 'automatic'
    expect(detail.task.stage).toBe(passed ? 'completed' : 'verifying')
    expect(!!detail.grant!.revoked_at).toBe(passed)
  }
  expect(h.engine.canVerify(h.id)).toBe(false)
  expect(dispatch).toThrow()
})

it('blocks a supplemental review on existing failures', async () => {
  const h = await run(adapter('failed'))
  expect(h.engine.canVerify(h.id)).toBe(false)
})

async function run(worker = adapter(), steps?: PlanStep[]) {
  const h = deliveryHost(worker); clean.push(() => h.close())
  const detail = h.prepare(steps); h.effects.start(); await h.effects.idle()
  return { ...h, id: detail.task.id, final: h.engine.taskGroup(detail.task.id, 'local-owner') }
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
  expect(h.final.task.stage, h.final.task.blocker).toBe('completed')
})
it.each(['failure', 'restored', 'unknown'])('suspends accepted downloads across tasks until safe writer exit (%s)', async scenario => {
  const worker = adapter()
  let start!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { start = resolve }), running = new Promise<void>(resolve => { release = resolve })
  const h = await run({ run: async (...args) => {
    if (JSON.parse(args[1]).work_item.id !== 'writer') return worker.run(...args)
    start(); await running
    throw new Error(scenario === 'unknown' ? '无法确认退出' : 'controlled failure')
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
it('automatically completes independently checked files atomically without inventing a user approval; dispatch replay is idempotent', async () => {
  const h = await run(), detail = h.final
  expect(detail.task.stage).toBe('completed'); expect(detail.grant!.revoked_at).toBeTruthy()
  expect(detail.delivery!.artifacts).toHaveLength(2); expect(detail.delivery!.checks).toHaveLength(2)
  expect(detail.delivery!.manifest!.completed_at).toBeTruthy()
  expect(detail.delivery!.manifest!.verification).toBe('passed')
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
it('completes a confirmed plan without a verifier, preserving registration metadata and an honest host-owned memory status', async () => {
  const worker = adapter(), calls: string[] = []
  const h = await run({ run: (...args) => { calls.push(args[0]); return worker.run(...args) } }, productionOnly)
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
  const h = await run({ run: async () => response({ state: 'ready', summary: '只读排查结论：需要后续处理。' }) }, productionOnly)
  expect(h.final.task.stage).toBe('completed')
  expect(h.final.delivery!.manifest!.verification).toBe('not_requested')
  expect(h.final.delivery!.artifacts).toHaveLength(1)
  expect(h.final.delivery!.artifacts[0]!.sha256).toBe(createHash('sha256').update('只读排查结论：需要后续处理。').digest('hex'))
})
it('still rechecks disk bytes before completing a plan with no verifier', async () => {
  let directory = ''
  const complete = TaskDelivery.prototype.complete
  const spy = vi.spyOn(TaskDelivery.prototype, 'complete').mockImplementationOnce(function (this: TaskDelivery, group) {
    const artifact = this.candidates(group.id)[0]!
    writeFileSync(join(directory, artifact.path!), 'changed before completion')
    return complete.call(this, group)
  })
  try {
    const worker = adapter()
    const h = await run({ run: (...args) => { directory = args[5]!.directory; return worker.run(...args) } }, productionOnly)
    expect(h.final.task.stage).toBe('verifying'); expect(h.final.task.blocker).toContain('已变化')
    expect(h.final.delivery!.manifest!.completed_at).toBeUndefined()
    expect(h.final.grant!.revoked_at).toBeUndefined()
  } finally { spy.mockRestore() }
})
it('rejects an attempt to waive verification on a plan that includes a verifier', async () => {
  const h = await run(adapter('failed')), state = h.final.delivery!
  state.manifest = { id: 'forged', hash: 'forged', plan_hash: h.final.plan!.hash, artifact_ids: state.artifacts.map(item => item.id),
    check_ids: [], created_at: '', verification: 'not_requested' }
  h.store.cluster.deliveries.save(h.id, state)
  expect(() => new TaskDelivery(h.store, () => '').complete(h.final.task)).toThrow('不能跳过')
  expect(h.engine.taskGroup(h.id, 'local-owner').task.stage).toBe('verifying')
})
it.each(['failed', 'pending', 'not_applicable'] as const)('keeps %s checks out of approval and preserves review history on replanning', async status => {
  const h = await run(adapter(status))
  expect(h.final.task.stage).toBe('verifying'); expect(h.final.delivery!.manifest).toBeUndefined()
  expect(h.final.task.blocker).toContain(status === 'failed' ? '已返工 3 轮' : '尚未全部通过')
  const revised = h.engine.requestTaskPlan(h.id, { expected_version: h.final.task.version, feedback: '仅补充独立验证' }, deliveryIdentity())
  expect(revised.delivery!.artifacts).toHaveLength(2); expect(revised.delivery!.checks).toHaveLength(status === 'failed' ? 8 : 2)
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
      expect(context.stage).toBe('verifying'); expect(context.blocker).toContain('已返工 3 轮')
      expect(context.delivery_instruction).toContain('现有输入框')
      return masterReply({ reply: explanation, questions: [] })
    }
    if (context.purpose === 'task_message') {
      expect(context.blocker).toContain('已返工 3 轮'); expect(context.available_controls).toContain('replan')
      return masterReply({ reply: context.message === '哪里没通过' ? '需要修正成果内容。' : '已安排本轮修正与复验，等待确认计划。',
        forward: null, control: context.message === '哪里没通过' ? null : 'replan' })
    }
    return masterReply({ title: '修正与复验', execution: { runtime: 'agent_profiles', working_directory: h.directory,
      tools: ['native'], network_access: true, external_data: '仅合成内容', max_workers: 1 }, steps: [
      { id: 'review', role: 'verifier', title: '重新验收', acceptance: '核对选定版本', depends_on: [],
        reuse_artifact_ids: h.final.delivery!.artifacts.map(item => item.id) },
    ] })
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  const ticketId = h.final.work_items.find(item => item.role === 'verifier')!.id
  h.effects.enqueue('communication', 'verification-result', { ticketId, assignmentId: h.store.tickets.get(ticketId)!.assignments.at(-1)!.id })
  await h.effects.idle()
  expect(h.engine.taskGroup(h.id, 'local-owner').task.reply).toBe(explanation)
  orchestrator.message(h.id, { text: '哪里没通过' }, deliveryIdentity()); await h.effects.idle()
  expect(h.engine.taskGroup(h.id, 'local-owner').task).toMatchObject({ stage: 'verifying', plan_id: originalPlan.id, grant_id: originalGrant.id })
  orchestrator.message(h.id, { text: '只复验这两份成果' }, deliveryIdentity()); await h.effects.idle()
  await vi.waitFor(() => expect(h.engine.taskGroup(h.id, 'local-owner').task.stage).toBe('awaiting_plan_approval'))
  const revised = h.engine.taskGroup(h.id, 'local-owner')
  expect(revised.plan!.steps[0]!.reuse_artifact_ids).toEqual(h.final.delivery!.artifacts.map(item => item.id))
  expect(revised.task.grant_id).toBeUndefined(); expect(h.store.cluster.grants.get(originalGrant.id)!.revoked_at).toBeTruthy()
  expect(h.store.cluster.groups.list()).toHaveLength(1)
})
it('refuses changed completed downloads, preserves historical checks and requires a new reviewed plan for changes', async () => {
  const h = await run(), original = h.final.delivery!.artifacts[0]!
  writeFileSync(join(h.directory, 'result.csv'), 'changed')
  await expect(resultText(new TaskDelivery(h.store, () => ''), h.id, original.id)).rejects.toMatchObject({ code: 'hash_mismatch' })
  const revised = h.engine.requestTaskPlan(h.id, { expected_version: h.final.task.version, feedback: '修改后重新验收' }, deliveryIdentity())
  expect(revised.task.stage).toBe('planning'); expect(revised.delivery!.manifest).toBeUndefined()
  expect(revised.delivery!.checks).toHaveLength(2); expect(revised.delivery!.artifacts).toHaveLength(2)
  expect(new TaskDelivery(h.store, () => '').candidates(h.id)).toEqual([])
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
  expect(h.final.task.blocker).toContain('已变化')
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
  expect(revised.task.stage).toBe('planning'); expect(revised.delivery!.manifest).toBeUndefined()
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
  expect(h.engine.taskGroup(start.task.id, 'local-owner').task.stage).toBe('completed')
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
  const final = h.engine.taskGroup(started.task.id, 'local-owner')
  expect(producerCalls).toBe(4); expect(final.task.stage).toBe('completed')
  expect(final.delivery!.checks).toHaveLength(10)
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
  if (!legacy) expect(new TaskDelivery(h.store, () => '').candidates(h.id)).toEqual([])
  revised.task.planning!.state = 'completed'; h.store.cluster.groups.save(revised.task); next = true
  h.prepare(undefined, revised)
  if (legacy) {
    const state = h.store.cluster.deliveries.get(h.id)!; delete state.archived_artifact_ids
    h.store.cluster.deliveries.save(h.id, state)
  }
  await h.effects.idle()
  const final = h.engine.taskGroup(h.id, 'local-owner'), delivery = new TaskDelivery(h.store, () => '')
  expect(final.task.stage).toBe('completed'); expect(final.delivery!.manifest!.verification).toBe('passed')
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
  const plan = h.engine.saveTaskPlan(h.id, { expected_version: revised.task.version, steps: [{ id: 'review', role: 'verifier',
    title: '复验', acceptance: '核对选定版本', depends_on: [], reuse_artifact_ids: [kept.id] }] }, deliveryIdentity())
  const delivery = new TaskDelivery(h.store, () => '')
  expect(delivery.candidates(h.id).map(item => item.id)).toEqual([kept.id])
  expect(delivery.prepare(plan.task)).toContain('缺少独立验收')
})
it.each(['automatic', 'legacy'] as const)('keeps missing files from a previously %s completed round out of the new round', async mode => {
  let nextRound = false
  const h = await run({ run: async (...args) => {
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
  h.prepare(undefined, revised); await h.effects.idle()
  const final = h.engine.taskGroup(h.id, 'local-owner')
  expect(final.task.stage).toBe('completed')
  expect(final.delivery!.manifest!.artifact_ids).toHaveLength(1)
  expect(final.delivery!.artifacts).toHaveLength(3)
  expect(new TaskDelivery(h.store, () => '').file(h.id, previous.id, 'local-owner').sha256).toBe(previous.sha256)
  await expect(resultText(new TaskDelivery(h.store, () => ''), h.id, previous.id)).rejects.toMatchObject({ code: 'not_found' })
})
it('rechecks legacy pending delivery at restart and automatically completes without launching workers', async () => {
  const h = await run(), state = h.store.cluster.deliveries.get(h.id)!
  delete state.manifest!.completed_at; h.store.cluster.deliveries.save(h.id, state)
  h.store.cluster.groups.save({ ...h.final.task, stage: 'awaiting_delivery_approval' })
  const master: Reasoner = { run: async () => response({ reply: '任务已自动完成。', questions: [] }) }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  orchestrator.recover(); await h.effects.idle()
  const final = h.engine.taskGroup(h.id, 'local-owner')
  expect(final.task.stage).toBe('completed'); expect(final.delivery!.manifest!.completed_at).toBeTruthy()
  expect(final.task.reply).toBe('任务已自动完成。'); expect(final.work_items.map(item => item.attempts)).toEqual([1, 1])
  expect(final.approvals.filter(item => item.stage === 'delivery')).toEqual([])
})
it('blocks self-acceptance even if the same member changes roles between plans', async () => {
  const h = await run(adapter('failed'))
  const revised = h.engine.requestTaskPlan(h.id, { expected_version: h.final.task.version, feedback: '换成员验证' }, deliveryIdentity())
  revised.task.planning!.state = 'completed'; h.store.cluster.groups.save(revised.task)
  const { id: _id, version, ...profile } = h.settings.agents().find(agent => agent.id === 'executor')!
  h.settings.saveAgent('executor', { ...profile, role: 'verifier', expected_version: version }, deliveryIdentity())
  h.prepare([{ id: 'review', role: 'verifier', agent_id: 'executor', title: '复验', acceptance: '独立检查', depends_on: [],
    reuse_artifact_ids: h.final.delivery!.artifacts.map(item => item.id) }], revised)
  await h.effects.idle()
  const final = h.engine.taskGroup(h.id, 'local-owner')
  expect(final.task.stage).toBe('waiting_input'); expect(final.delivery!.checks).toHaveLength(8)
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
  expect(h.engine.canVerify(h.id)).toBe(status !== 'failed')
  if (status === 'failed') {
    expect(h.final.task.blocker).toContain('返工')
    return
  }
  h.engine.dispatchVerification(h.id, { expected_version: h.final.task.version }, deliveryIdentity())
  await h.effects.idle()
  expect(h.engine.taskGroup(h.id, 'local-owner').task.stage).toBe('completed')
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
    // The second review is independent of the failed review. A dependent one must never start (A6).
    { id: 'second', role: 'verifier', title: '检查排版', acceptance: '独立核对', depends_on: ['build'] },
  ]); h.effects.start(); await h.effects.idle()
  const final = h.engine.taskGroup(started.task.id, 'local-owner')
  expect(final.delivery!.checks.filter(c => c.status === 'failed')).toHaveLength(8)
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
it('rolls back automatic completion, manifest and grant revocation if the settlement cannot be saved', async () => {
  const h = await run(adapter('failed')), state = h.store.cluster.deliveries.get(h.id)!
  state.checks.forEach(check => { check.status = 'passed' }); h.store.cluster.deliveries.save(h.id, state)
  h.store.cluster.groups.save({ ...h.final.task, stage: 'running' })
  h.store.db.exec("CREATE TRIGGER fail_auto_completion BEFORE UPDATE ON cluster_task_group WHEN json_extract(NEW.value, '$.stage')='completed' BEGIN SELECT RAISE(ABORT, 'settlement rejected'); END;")
  expect(() => h.engine.dispatchTaskGroup(h.id)).toThrow('settlement rejected')
  const unchanged = h.engine.taskGroup(h.id, 'local-owner')
  expect(unchanged.task.stage).toBe('running'); expect(unchanged.grant!.revoked_at).toBeUndefined()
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
  expect(h.engine.taskGroup(started.task.id, 'local-owner').task.stage).toBe('completed')
  expect(readFileSync(join(h.directory, 'verification-report.md'), 'utf8')).toContain('独立复算 SHA256')
})
it.each(['确认当前成果交付，完成任务', '退回当前交付'])('does not expose delivery approval controls after automatic completion: %s', async text => {
  const h = await run()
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
it('automatically queues one tool-free master reply with file snapshots when workers finish; no user message is needed', async () => {
  const h = deliveryHost(adapter()); clean.push(() => h.close())
  let release!: () => void, started!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve }), entered = new Promise<void>(resolve => { started = resolve })
  let calls = 0
  const master: Reasoner = { run: async (_role, input, _schema, _signal, _configuration, session) => {
    calls++; expect(session).toBeUndefined()
    const context = JSON.parse(input)
    expect(context.stage).toBe('completed'); expect(context.delivery.manifest.completed_at).toBeTruthy()
    started(); await waiting
    return response({ reply: '成果已通过独立验收，任务已完成。', questions: [] })
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  const start = h.prepare(); h.effects.start(); await entered
  const id = start.task.id
  expect(orchestrator.communicationStatus(id, 'local-owner')).toEqual({ task_id: id, kind: 'delivery', state: 'running' })
  expect(() => orchestrator.communicationStatus(id, 'another-owner')).toThrow('只有任务所有者')
  const completed = h.engine.taskGroup(id, 'local-owner')
  expect(completed.task.stage).toBe('completed'); expect(completed.grant!.revoked_at).toBeTruthy()
  h.engine.dispatchTaskGroup(id); release(); await h.effects.idle()
  expect(calls).toBe(1); expect(orchestrator.communicationStatus(id, 'local-owner')).toBeUndefined()
  const final = h.engine.taskGroup(id, 'local-owner'), entries = h.store.memory.entries.list(id, undefined, 0, 1000)
  expect(final.task.reply).toBe('成果已通过独立验收，任务已完成。')
  expect(entries.filter(entry => entry.kind === 'agent.reply' && !entry.scope).map(entry => entry.content)).toEqual([final.task.reply])
  const closing = entries.find(entry => entry.key === 'communication-reply:delivery:' + final.delivery!.manifest!.hash + ':0')!
  expect(entries.filter(entry => entry.file_changes_ref)).toEqual([closing])
  expect(fileChanges(h.store, id, 'local-owner', true, closing.file_changes_ref).files.some(file => file.path === 'result.csv' && file.artifact)).toBe(true)
  expect(final.work_items.map(item => item.attempts)).toEqual([1, 1])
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
    return response({ reply: '交付已确认；保留未执行 Office 实机检查的边界。', questions: [] })
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  orchestrator.recover()
  await h.effects.idle()
  expect(stages).toEqual(['completed'])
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
    if (context.purpose === 'master_communication') return masterReply({ reply: '此前成果已确认交付。', questions: [] })
    if (context.purpose === 'task_message') {
      expect(context).toMatchObject({ stage: 'completed', mode: 'plan', message: text, available_controls: ['replan'], available_targets: [] })
      expect(context.control_instructions).toContain('已交付')
      return masterReply({ reply: '正在根据新要求安排下一轮计划，等待确认。', forward: null, control: 'replan' })
    }
    expect(context.feedback).toBe(text)
    expect(context.delivery.artifacts).toEqual(confirmed.delivery!.artifacts)
    return masterReply({ title: '下一轮工作', execution: { runtime: 'agent_profiles', working_directory: h.directory,
      tools: ['native'], network_access: true, external_data: '隔离合成资料', max_workers: 1 }, steps: [
      { id: 'next-build', role: 'executor', title: '处理本条要求', acceptance: text, depends_on: [] },
      { id: 'next-verify', role: 'verifier', title: '核对本轮成果', acceptance: '独立核对修改', depends_on: ['next-build'] },
    ] })
  } }
  const orchestrator = new Orchestrator(h.store, h.engine, master, master, h.effects); clean.push(() => orchestrator.close())
  const confirmed = h.final; orchestrator.recover()
  await h.effects.idle()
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
  expect(next.task).toMatchObject({ id: h.id, stage: 'awaiting_plan_approval' })
  expect(next.task.mode).toBe(confirmed.task.mode)
  expect(next.task.grant_id).toBeUndefined(); expect(next.envelope!.id).not.toBe(confirmed.envelope!.id); expect(next.work_items).toEqual([])
  expect(next.plan!.id).not.toBe(confirmed.plan!.id); expect(h.store.cluster.plans.count(h.id)).toBe(2)
  expect(h.store.cluster.groups.list()).toHaveLength(1)
  expect(h.store.cluster.grants.get(confirmed.grant!.id)!.revoked_at).toBeTruthy()
  expect(next.delivery!.artifacts).toEqual(confirmed.delivery!.artifacts)
  expect(next.delivery!.checks).toEqual(confirmed.delivery!.checks); expect(next.delivery!.manifest).toBeUndefined()
  for (const ticketId of confirmed.task.ticket_ids) expect(h.store.tickets.get(ticketId)!.ended!.outcome).toBe('completed')
  expect(fileChanges(h.store, h.id, 'local-owner', true, closing.file_changes_ref)).toEqual(snapshot)
  expect(h.store.cluster.events.recent(h.id).some(event => event.type === 'conversation.replied' && event.data.id === receipt.id
    && (event.data.control as { action?: string })?.action === 'replan')).toBe(true)
  expect(orchestrator.message(h.id, { text }, identity).id).toBe(receipt.id)
  expect(h.store.cluster.plans.count(h.id)).toBe(2)
  const started = h.engine.approveTaskStage(h.id, { expected_version: next.task.version, stage: 'plan',
    target_hash: next.plan!.hash, execution_hash: next.envelope!.hash, decision: 'approve' }, deliveryIdentity())
  await h.effects.idle()
  const final = h.engine.taskGroup(h.id, 'local-owner')
  expect(final.task.stage).toBe('completed')
  expect(started.grant!.id).not.toBe(confirmed.grant!.id)
  expect(final.work_items).toHaveLength(2)
  expect(final.work_items.every(item => item.outcome === 'completed' && !confirmed.task.ticket_ids.includes(item.id))).toBe(true)
  expect(final.delivery!.manifest!.hash).not.toBe(confirmed.delivery!.manifest!.hash)
  expect(fileChanges(h.store, h.id, 'local-owner', true, closing.file_changes_ref)).toEqual(snapshot)
})
it('recovers a queued completion receipt from SQLite and does not repeat a delivered receipt', async () => {
  const h = await run(); let calls = 0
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
it('shows a completion-report failure in chat while preserving confirmed delivery and not retrying the model', async () => {
  const h = await run(); let calls = 0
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
  const h = await run(), done = h.final, original = structuredClone(done.delivery!.manifest!)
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
  const h = await run(); let calls = 0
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
