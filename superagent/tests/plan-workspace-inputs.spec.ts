/** Temporary projects, local SQLite and controlled worker replies only. */
import { existsSync, readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { Scope } from '../src/client/task-approvals.tsx'
import { RevisionReview } from '../src/client/revision-review.tsx'
import { MASTER_PLAN_INSTRUCTIONS } from '../src/cluster/master-prompts.ts'
import { EnvelopeSchema, FormalOutputSchema, GeneratedPlanSchema, MeetingPlanSchema, RevisionOutputSchema } from '../src/cluster/schema.ts'
import { boundBase, executionBoundary, mergeRevision, planWorkspaceInputs, revisionScope } from '../src/cluster/plan-revision.ts'
import { stageApprovalCard } from '../src/cluster/qq-approval-card.ts'
import { workerExecution } from '../src/cluster/worker-continuation.ts'
import { isPlanCorrectionError } from '../src/cluster/plan-correction.ts'
import { integrationHead } from '../src/cluster/workspace-integration.ts'
import { OutputFormat } from '../src/executor/adapters/output-format.ts'
import type { DeliveryArtifact } from '../src/cluster/delivery-model.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'

const make = { id: 'make', role: 'executor', agent_id: 'executor', title: '制作', acceptance: '保留原始值',
  depends_on: [], references: [], reuse_artifact_ids: [], input_files: [], output_files: ['result.txt'], write_paths: ['result.txt'] }
const verify = { ...make, id: 'verify', role: 'verifier', agent_id: 'verifier', title: '核对', depends_on: ['make'],
  input_files: [{ from_step: 'make', path: 'result.txt' }], output_files: [], write_paths: [] }
const steps = [make, verify]
const execution = { runtime: 'agent_profiles' as const, working_directory: process.cwd(), tools: ['native'], network_access: false,
  external_data: '离线', max_workers: 1, workspace_mode: 'isolated' as const, workspace_inputs: ['source.txt'] }
const plan = { title: '生成结果', goal: '只读所需输入', approach: '回读', deliverables: ['结果'], constraints: [], steps, execution }
const effective = ['result.txt', 'source.txt']

it('describes and accepts task inputs in ordinary, meeting and revision structured output', () => {
  expect(MASTER_PLAN_INSTRUCTIONS).toContain('execution.workspace_inputs')
  for (const schema of [GeneratedPlanSchema, FormalOutputSchema, MeetingPlanSchema]) {
    expect(schema.parse(plan)).toEqual(plan)
    expect(new OutputFormat(z.toJSONSchema(schema)).read(plan)).toEqual(plan)
  }
  const delta = { revision_request: { reason: '补齐测试依赖', links: [] }, steps: [],
    execution: { workspace_inputs: ['source.txt', 'tests'] } }
  expect(RevisionOutputSchema.parse(delta)).toEqual(delta)
  expect(new OutputFormat(z.toJSONSchema(RevisionOutputSchema)).read(delta)).toEqual(delta)
})

it('rejects unsafe, empty and hidden input requests even behind a whole-project entry', () => {
  for (const workspace_inputs of [[], [''], ['.','../other'], ['.git'], ['src/**'], ['C:/outside'], ['verification-reports/a'], ['.env']]) {
    const request = { ...execution, workspace_inputs }
    expect(GeneratedPlanSchema.safeParse({ ...plan, execution: request }).success).toBe(false)
    expect(EnvelopeSchema.safeParse({ expected_version: 1, ...request }).success).toBe(false)
  }
})

it('includes handoffs, historical project files and targets without granting any extra writes', () => {
  const inputs = ['src/config', 'src', 'tests']
  const artifacts = ['reference', 'reuse', 'unrelated'].map(id => ({ id, file: { relative_path: id + '.txt' } } as DeliveryArtifact))
  const step = { ...make, write_paths: ['result.txt', 'new'], input_files: [{ from_step: 'earlier', path: 'in.txt' }],
    reference_artifact_ids: ['reference'], reuse_artifact_ids: ['reuse'] }
  expect(planWorkspaceInputs([step], inputs, artifacts)).toEqual(['in.txt', 'new', 'reference.txt', 'result.txt', 'reuse.txt', 'src', 'tests'])
  expect(step.write_paths).toEqual(['result.txt', 'new'])
  expect(planWorkspaceInputs([{ ...make, output_files: undefined, write_paths: undefined }], inputs, [])).toEqual(['.'])
})

it('pins the reviewed union in approval, session visibility and revisions, and drops retired automatic targets', async () => {
  const h = deliveryHost({ async run() { throw new Error('No worker expected') } }, undefined, true)
  try {
    h.dispatcher.policy.workspacePolicy = 'external'
    initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner')
    const task = h.engine.createTaskGroup({ title: plan.title, goal: plan.goal, project_id: 'delivery-project' }, deliveryIdentity()).task
    const scope = { ...execution, working_directory: h.directory }
    const draft = h.engine.saveTaskPlan(task.id, { expected_version: task.version, steps, execution: scope }, deliveryIdentity())
    const base = draft.plan!, envelope = draft.envelope!
    expect(base.execution?.workspace_inputs).toEqual(['source.txt'])
    expect(envelope.workspace_inputs).toEqual(effective)
    expect(revisionScope(envelope)?.workspace_inputs).toEqual(effective)
    expect(stageApprovalCard(draft, 'plan', () => undefined).blocks.join('\n')).toContain(effective.join('\n'))
    expect(renderToStaticMarkup(createElement(Scope, { detail: draft }))).toContain(effective.join('\n'))
    const revised = h.engine.saveTaskEnvelope(task.id, { expected_version: draft.task.version,
      ...scope, workspace_inputs: ['tests'] }, deliveryIdentity())
    const next = revised.envelope!
    expect(next.workspace_inputs).toEqual(['result.txt', 'tests'])
    expect(next.hash).not.toBe(envelope.hash)
    expect(executionBoundary(next)).not.toEqual(executionBoundary(envelope))
    expect(workerExecution(task, next, make).visibility).not.toBe(workerExecution(task, envelope, make).visibility)
    const html = renderToStaticMarkup(createElement(RevisionReview, { plan: { ...base, revision: 2 }, prior: base,
      envelope: next, previous: envelope, scopeDetails: null }))
    expect(html).toContain('data-field="workspace_inputs"')
    expect(() => h.engine.approveTaskStage(task.id, { expected_version: revised.task.version, decision: 'approve', stage: 'plan',
      target_hash: base.hash, execution_hash: envelope.hash }, deliveryIdentity())).toThrowError(expect.objectContaining({ code: 'target_conflict' }))
    expect(h.store.tickets.list()).toHaveLength(0)
    const original = boundBase(base, envelope)
    expect(original.execution?.workspace_inputs).toEqual(['source.txt'])
    const revisedPlan = mergeRevision(original, { revision_request: { reason: '变更输出', links: [] },
      steps: [{ id: 'make', write_paths: ['new.txt'], output_files: ['new.txt'] },
        { id: 'verify', input_files: [{ from_step: 'make', path: 'new.txt' }] }] })
    expect(planWorkspaceInputs(revisedPlan.steps, revisedPlan.execution!.workspace_inputs!, [])).toEqual(['new.txt', 'source.txt'])
    expect(boundBase(base, next).execution?.workspace_inputs).toEqual(next.workspace_inputs)
    const approved = h.engine.approveTaskStage(task.id, { expected_version: revised.task.version, decision: 'approve', stage: 'plan',
      target_hash: base.hash, execution_hash: next.hash }, deliveryIdentity())
    expect(approved.grant!.scope.workspace_inputs).toEqual(next.workspace_inputs)
  } finally { await h.close() }
})

it('allows explicit read-only isolation with selected files, keeps direct read-only plans free of false scope promises', async () => {
  const h = deliveryHost({ async run() { throw new Error('No worker expected') } }, undefined, true)
  try {
    h.dispatcher.policy.workspacePolicy = 'external'
    initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner')
    const task = h.engine.createTaskGroup({ project_id: 'delivery-project', title: plan.title, goal: plan.goal }, deliveryIdentity()).task
    const readonly = { ...make, output_files: undefined, write_paths: undefined }
    const scope = { ...execution, working_directory: h.directory, tools: ['native-read-only'] }
    const save = (workspace_mode?: 'isolated') => h.engine.saveTaskPlan(task.id, { expected_version: task.version,
      steps: [readonly], execution: { ...scope, workspace_mode } }, deliveryIdentity())
    let rejected: unknown
    try { save() } catch (error) { rejected = error }
    expect(rejected).toMatchObject({ code: 'workspace_scope' })
    expect(isPlanCorrectionError(rejected)).toBe(true)
    const draft = save('isolated')
    expect(draft.envelope?.workspace_inputs).toEqual(['source.txt'])
    expect(draft.envelope).toMatchObject({ workspace_access: 'worktree', workspace_git_native: true })
    expect(h.store.tickets.list()).toHaveLength(0)
  } finally { await h.close() }
})

it('excludes an unrelated oversized image through actual preparation, verification and publication, rejects stale inheritance', async () => {
  const calls: string[] = []
  const h = deliveryHost({ async run(role, raw, _schema, _signal, _config, session) {
    const root = session!.directory, thread_id = crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    session!.submission?.('accepted')
    const packet = JSON.parse(raw)
    expect(packet.approved_scope.workspace_inputs).toEqual(effective)
    expect(packet.instruction).toContain('approved_scope.workspace_inputs')
    expect(packet.file_writes).not.toContain('source.txt')
    expect(existsSync(join(root, 'cache.img'))).toBe(false)
    const text = readFileSync(join(root, 'source.txt'), 'utf8')
    calls.push(role)
    if (role === 'executor') {
      writeFileSync(join(root, 'result.txt'), text)
      return { thread_id, turn_id, output: { state: 'ready', summary: '完成',
        delivery: { files: [{ name: 'result', path: 'result.txt' }], checks: [] } } }
    }
    const file = packet.delivery_candidates[0]
    expect(readFileSync(join(root, file.path), 'utf8')).toBe(text)
    return { thread_id, turn_id, output: { state: 'ready', summary: '一致', delivery: { files: [],
      checks: [{ artifact_id: file.id, sha256: file.sha256, status: 'passed', method: '回读', evidence: text }] } } }
  } }, undefined, true)
  try {
    h.dispatcher.policy.workspacePolicy = 'external'
    initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner')
    writeFileSync(join(h.directory, 'source.txt'), 'uncommitted value')
    writeFileSync(join(h.directory, 'cache.img'), '')
    truncateSync(join(h.directory, 'cache.img'), 66 * 1024 ** 2)
    const task = h.engine.createTaskGroup({ project_id: 'delivery-project', title: plan.title, goal: plan.goal }, deliveryIdentity()).task
    const scope = { ...execution, working_directory: h.directory }
    const draft = h.engine.saveTaskPlan(task.id, { expected_version: task.version, steps, execution: scope }, deliveryIdentity())
    h.engine.approveTaskStage(task.id, { expected_version: draft.task.version, decision: 'approve', stage: 'plan',
      target_hash: draft.plan!.hash, execution_hash: draft.envelope!.hash }, deliveryIdentity())
    h.effects.start()
    await h.effects.idle()
    const current = () => h.engine.taskGroup(task.id, task.owner)
    expect(calls, JSON.stringify(current().work_items)).toEqual(['executor', 'verifier'])
    expect(integrationHead(h.store, task.id)).toMatchObject({ state: 'published', inputPaths: effective })
    expect(readFileSync(join(h.directory, 'result.txt'), 'utf8')).toBe('uncommitted value')
    expect(decideDelivery(h, task.id).task.stage).toBe('completed')
    await h.effects.idle()
    for (const nextSteps of [steps, [make, { ...verify, acceptance: '读取其他模块' }]]) {
      expect(() => h.engine.saveTaskPlan(task.id, { expected_version: current().task.version,
        revision_request: { base_hash: draft.plan!.hash, reason: '修改复验输入', links: [] },
        steps: nextSteps, execution: { ...scope, workspace_inputs: ['other'] } },
      deliveryIdentity())).toThrowError(expect.objectContaining({ code: 'workspace_changed' }))
    }
    expect(current().task.pending_revision).toBeUndefined()
  } finally { await h.close() }
}, 180_000)
