/** Approval and planning only. These fixtures never start an adapter. */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { digest } from '../src/cluster/engine.ts'
import { MASTER_PLAN_INSTRUCTIONS, verificationArchiveContext } from '../src/cluster/master-prompts.ts'
import { correctionProblem, isPlanCorrectionError } from '../src/cluster/plan-correction.ts'
import { executionBoundary } from '../src/cluster/plan-revision.ts'
import { EnvelopeSchema, ExecutionProposalSchema } from '../src/cluster/schema.ts'
import type { PlanStep, TaskGroupDetail } from '../src/cluster/model.ts'
import { deliveryHost, deliveryIdentity as identity } from './fixtures/task-delivery.ts'

const hosts: ReturnType<typeof deliveryHost>[] = []
afterEach(async () => { for (const h of hosts.splice(0)) await h.close() })
const make: PlanStep = { id: 'make', role: 'executor', title: '制作', acceptance: '生成文件', depends_on: [],
  write_paths: ['out'], output_files: ['out/data.txt'] }
const old = 'artifacts/p7-device-live/reports/independent-verification.md'
const verify: PlanStep = { id: 'verify', role: 'verifier', title: '独立验收', acceptance: '独立核验', depends_on: ['make'],
  write_paths: [old] }
const reserved = './/VERIFICATION-REPORTS\\task/round-1.md'
function fixture(host = true, max_workers = 1) {
  const h = deliveryHost({ async run() { throw new Error('No dispatch') } }, undefined, true)
  hosts.push(h)
  if (host) h.dispatcher.policy.workspacePolicy = 'host'
  const task = h.engine.createTaskGroup({ project_id: 'delivery-project', title: '测试', goal: '验收报告' }, identity()).task
  const execution = { runtime: 'agent_profiles' as const, working_directory: h.directory, tools: ['native'],
    external_data: '合成资料', max_workers }
  const save = (steps: PlanStep[], tools = execution.tools) =>
    h.engine.saveTaskPlan(task.id, { expected_version: task.version, steps, execution: { ...execution, tools } }, identity())
  const approve = (d: TaskGroupDetail) => h.engine.approveTaskStage(task.id, { expected_version: d.task.version,
    stage: 'plan', decision: 'approve', target_hash: (d.pending_plan ?? d.plan)!.hash,
    execution_hash: (d.pending_envelope ?? d.envelope)!.hash }, identity())
  return { h, task, execution, save, approve }
}

it('normalizes valid old report paths before preview and binds only host archive authority into the approved scope', () => {
  const { h, execution, save, approve } = fixture()
  const d = save([make, verify])
  expect(d.plan!.steps[1]).toMatchObject({ write_paths: [], output_files: [] })
  expect(verify.write_paths).toEqual([old])
  expect(d.envelope).toMatchObject({ workspace_access: 'direct', verification_reports: true })
  expect(d.envelope).not.toHaveProperty('workspace_mode')
  expect(d.plan!.execution).not.toHaveProperty('verification_reports')
  const { verification_reports, ...without } = d.envelope!
  expect(executionBoundary(without)).not.toEqual(executionBoundary(d.envelope!))
  expect(ExecutionProposalSchema.safeParse({ ...execution, verification_reports }).success).toBe(false)
  expect(EnvelopeSchema.safeParse({ ...execution, expected_version: 1, verification_reports }).success).toBe(false)
  expect(d.grant).toBeUndefined()
  expect(approve(d).grant?.scope.verification_reports).toBe(true)
  expect(existsSync(join(h.directory, 'verification-reports'))).toBe(false)
  expect(existsSync(join(h.directory, 'artifacts'))).toBe(false)
})

it('does not add an archive grant while validating an already reviewed historical envelope', () => {
  const { h, save, approve } = fixture()
  const d = save([make, verify])
  const { id, hash, created_at, verification_reports, ...scope } = d.envelope!
  const legacy = { ...scope, id: crypto.randomUUID(), created_at, hash: digest(scope) }
  h.store.cluster.envelopes.add(legacy)
  h.store.cluster.groups.save({ ...d.task, envelope_id: legacy.id })
  const accepted = approve(h.engine.taskGroup(d.task.id, d.task.owner))
  expect(accepted.grant!.scope).not.toHaveProperty('verification_reports')
  expect(accepted.grant!.envelope_hash).toBe(legacy.hash)
})

it('binds archive authorization independently of an approved worktree policy', () => {
  const { h, save, approve } = fixture(true, 2)
  h.dispatcher.policy.worktreePolicy = () => 'worktree-test-policy'
  const other = { ...make, id: 'other', write_paths: ['other'], output_files: ['other/data.txt'] }
  const d = save([make, other, { ...verify, depends_on: ['make', 'other'] }])
  expect(d.envelope).toMatchObject({ workspace_mode: 'isolated', workspace_git_native: true })
  expect(d.envelope).toMatchObject({ workspace_access: 'worktree', workspace_policy: 'worktree-test-policy', verification_reports: true })
  const { verification_reports, ...legacy } = d.envelope!
  expect(executionBoundary(legacy)).not.toEqual(executionBoundary(d.envelope!))
  expect(approve(d).grant?.scope).toMatchObject({ workspace_access: 'worktree', workspace_policy: 'worktree-test-policy', verification_reports: true })
})

it('does not relax root, invalid path, output, overlap or read-only validation for legacy requests', () => {
  const { save, h } = fixture()
  for (const path of ['.', '../escape', 'out', 'out/data.txt'])
    expect(() => save([make, { ...verify, write_paths: [path] }])).toThrow()
  expect(() => save([make, { ...verify, output_files: [old] }])).toThrow(/output_files/)
  const read = { ...make, write_paths: [], output_files: [] }
  expect(() => save([read, verify], ['native-read-only'])).toThrow(/只读/)
  const d = save([read, { ...verify, write_paths: [] }], ['native-read-only'])
  expect(d.envelope).not.toHaveProperty('verification_reports')
  expect(h.store.tickets.list()).toHaveLength(0)
})

it('leaves external execution ports and their existing report grants alone', () => {
  const d = fixture(false).save([make, verify])
  expect(d.plan!.steps[1]!.write_paths).toEqual([old])
  expect(d.envelope).not.toHaveProperty('verification_reports')
})

it('applies the same host policy to meetings, rejected writer paths, and revised plans', () => {
  const { h, execution, save, approve } = fixture()
  const preview = (worker: PlanStep) => h.engine.previewMeetingPlan({ task_id: crypto.randomUUID(), owner: 'local-owner',
    project_id: 'delivery-project', title: '验证归档', source: { role: 'orchestrator', runtime: 'codex_app_server',
      thread_id: 'master', turn_id: 'proposal' }, proposal: { steps: [worker, verify], execution, goal: '检查数据',
      constraints: [], deliverables: ['测试成果'], approach: '核对源文件' } })
  expect(preview(make).plan.steps[1]!.write_paths).toEqual([])
  expect(() => preview({ ...make, write_paths: ['.'], output_files: [reserved] }))
    .toThrow(expect.objectContaining({ code: 'verification_scope' }))
  const d = approve(save([make, verify]))
  const revise = (step: PlanStep) => h.engine.saveTaskPlan(d.task.id, { expected_version: d.task.version, steps: [step],
    revision_request: { base_hash: d.plan!.hash, reason: '核对新版', links: [] } }, identity())
  const error = (() => {
    try { revise({ ...make, write_paths: ['out', reserved] }) } catch (cause) { return cause }
  })()
  expect(isPlanCorrectionError(error)).toBe(true)
  expect(correctionProblem(error, [])).toContain('make write_paths[1]')
  expect(correctionProblem(error, [])).not.toContain('round-1.md')
  const revised = revise({ ...verify, acceptance: '复核新版' })
  expect(revised.pending_plan!.steps[1]!.write_paths).toEqual([])
  expect(revised.pending_envelope!.workspace_access).toBe('direct')
  expect(revised.pending_envelope!.verification_reports).toBe(true)
  expect(approve(revised).grant!.scope.verification_reports).toBe(true)
})

it('explains archive metadata without treating a failed round as acceptance or copying raw reports into revision prompts', () => {
  expect(MASTER_PLAN_INSTRUCTIONS).toContain('verification-reports/')
  expect(MASTER_PLAN_INSTRUCTIONS).toContain('output_files 固定 []，write_paths 也固定 []')
  const archive = { path: 'verification-reports/task/round-1.md', bytes: 5, round: 1, sha256: 'a'.repeat(64), status: 'failed' as const }
  const delivery = { artifacts: [], checks: [], receipts: [{ archive, id: 'receipt', assignment_id: 'attempt',
    ticket_id: 'ticket', agent_id: 'verifier', plan_hash: 'plan', created_at: '', inputs: [], raw_report: { summary: 'private' } }] }
  expect(verificationArchiveContext({})).toEqual({})
  expect(verificationArchiveContext({ delivery })).toMatchObject({ verification_archive_instruction: expect.stringContaining('delivery.receipts') })
  const revision = verificationArchiveContext({ delivery }, true)
  expect(revision).toMatchObject({ verification_archives: [{ receipt_id: 'receipt', assignment_id: 'attempt', agent_id: 'verifier', archive }] })
  expect(JSON.stringify(revision)).not.toContain('private')
})
