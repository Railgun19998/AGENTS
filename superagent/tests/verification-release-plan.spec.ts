import { expect, it } from 'vitest'
import { z } from 'zod'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PlanReview } from '../src/client/task-approvals.tsx'
import { acceptanceText, type ExecutionEnvelope, type PlanRevision } from '../src/cluster/model.ts'
import { PlanSchema, GeneratedPlanSchema, MeetingPlanSchema, FormalOutputSchema, RevisionOutputSchema } from '../src/cluster/schema.ts'
import { mergeRevision, revisionImpact } from '../src/cluster/plan-revision.ts'
import { MASTER_PLAN_INSTRUCTIONS } from '../src/cluster/master-prompts.ts'
import { stageApprovalCard } from '../src/cluster/qq-approval-card.ts'
import { OutputFormat } from '../src/executor/adapters/output-format.ts'
import { clusterHost } from './fixtures/cluster.ts'
import type { Ticket } from '../src/core/model.ts'
import type { TaskDeliveryState } from '../src/cluster/delivery-model.ts'

const build = { id: 'build', role: 'executor', agent_id: 'executor', title: '实现', acceptance: '结果正确',
  depends_on: [], references: [], reuse_artifact_ids: [], input_files: [], output_files: [], write_paths: [] }
const verify = { ...build, id: 'verify', role: 'verifier', agent_id: 'verifier', title: '验收', depends_on: ['build'] }
const review = { ...verify, release_after_verification: ['build'] }
const exec = { runtime: 'agent_profiles' as const, working_directory: process.cwd(), tools: ['native'], network_access: false,
  external_data: '离线', max_workers: 1 }
const plan = { title: '运费', goal: '复验运费', approach: '独立验证', deliverables: ['测试结果'], constraints: [], steps: [build, review], execution: exec }
const base: PlanRevision = { ...plan, id: 'v1', task_group_id: 'task', hash: 'sha256:' + '1'.repeat(64), revision: 1, created_at: '2026-12-27' }
const envelope: ExecutionEnvelope = { ...exec, id: 'env', task_group_id: 'task', plan_hash: base.hash, created_at: base.created_at, hash: 'hash' }

it('makes an explicitly approved release visible on all planning paths and in revision comparisons', () => {
  for (const schema of [GeneratedPlanSchema, FormalOutputSchema, MeetingPlanSchema]) {
    expect(schema.parse(plan)).toEqual(plan)
    expect(new OutputFormat(z.toJSONSchema(schema)).read(plan)).toEqual(plan)
  }
  expect(acceptanceText(review)).toContain('验收结束后释放空闲进程 · build')
  expect(MASTER_PLAN_INSTRUCTIONS).toMatch(/用户明确要求.*release_after_verification/)
  const previous_plan = { ...base, steps: [build, verify] }
  const html = renderToStaticMarkup(createElement(PlanReview, { detail: { plan: { ...base, revision: 2 }, envelope, previous_plan } }))
  expect(html).toContain('验收结束后释放空闲进程 · build')
  const revision = html.split('data-revision-step="verify"')[1]?.split('</li>')[0]
  expect(revision).toContain('data-kind="调整">调整')
  expect(revision).toContain('data-field="release_after_verification"><th scope="row">验收后释放</th>')
  expect(revision).toContain('<td data-version="v1">未设定</td><td data-version="v2">#1 实现（build）</td>')
})

it.each([
  [build, { ...review, role: 'executor' }],
  [build, { ...review, depends_on: [], reuse_artifact_ids: ['old'] }],
  [build, { ...review, release_after_verification: ['unknown'] }],
  [build, { ...review, release_after_verification: ['build', 'build'] }],
  [build, review, { ...review, id: 'verify2' }],
  [build, verify, { ...review, id: 'verify2', depends_on: ['verify'] }],
  [build, verify, { ...review, id: 'verify2', depends_on: ['verify'], release_after_verification: ['verify'] }],
])('rejects invalid, indirect or ambiguous release targets (%#)', (...steps) => {
  for (const schema of [GeneratedPlanSchema, FormalOutputSchema, MeetingPlanSchema])
    expect(schema.safeParse({ ...plan, steps }).success).toBe(false)
  expect(PlanSchema.safeParse({ expected_version: 1, steps }).success).toBe(false)
})

it('leaves empty lists out of the plan and approval text', () => {
  const steps = [build, verify].map(step => ({ ...step, release_after_verification: [] }))
  for (const schema of [GeneratedPlanSchema, FormalOutputSchema, MeetingPlanSchema])
    expect(schema.parse({ ...plan, steps }).steps).toStrictEqual([build, verify])
  expect(PlanSchema.parse({ expected_version: 1, steps }).steps).toStrictEqual([build, verify])
  expect(acceptanceText(steps[1]!)).toBe(verify.acceptance)
  const wire = new OutputFormat(z.toJSONSchema(FormalOutputSchema))
  expect(wire.read({ ...plan, steps: [build, { ...verify, release_after_verification: null }] })).toEqual({ ...plan, steps: [build, verify] })
})

it('binds the exact targets to the owner-approved plan and renders them in the QQ approval card', () => {
  const host = clusterHost()
  try {
    const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
    const { task } = host.engine.createTaskGroup({ title: plan.title, goal: plan.goal }, identity())
    const saved = host.engine.saveTaskPlan(task.id, { expected_version: task.version, steps: plan.steps }, identity())
    expect(stageApprovalCard(saved, 'plan', () => undefined).blocks.join('\n')).toContain('宿主将在验收结束后释放空闲进程 · build')
    const approved = host.engine.approveTaskStage(task.id, { expected_version: saved.task.version, stage: 'plan',
      target_hash: saved.plan!.hash, decision: 'approve' }, identity())
    expect(approved.plan!.steps).toEqual(plan.steps)
    expect(approved.approvals[0]?.target_hash).toBe(saved.plan!.hash)
    expect(approved.grant).toBeUndefined()
  } finally { host.close() }
})

it('does not inherit a previous release request or rerun completed work for an empty release list', () => {
  const tickets = base.steps.map(s => ({ id: 'ticket-' + s.id, cluster: { stepId: s.id }, ended: { outcome: 'completed' }, assignments: [] })) as unknown as Ticket[]
  const delivery = { artifacts: [] } as unknown as TaskDeliveryState
  const impact = (merged: ReturnType<typeof mergeRevision>) => revisionImpact(base, { ...base, ...merged },
    merged.revision_request, tickets, delivery, envelope, envelope)
  const revision_request = { reason: '更新说明', actions: [{ step_id: 'verify', action: 'keep' }] }
  for (const steps of [[], [{ id: 'verify', release_after_verification: [] }]]) {
    const merged = mergeRevision(base, { revision_request, steps })
    expect(merged.steps).toStrictEqual([build, verify])
    expect(impact(merged).changes.changed).toEqual([])
  }
  const steps = [{ id: 'verify', release_after_verification: ['build'] }]
  expect(() => impact(mergeRevision(base, { revision_request, steps }))).toThrow(/复验/)
  const delta = RevisionOutputSchema.parse({ revision_request: { reason: '核查退出', actions: [{ step_id: 'verify', action: 'reverify' }] }, steps })
  expect(impact(mergeRevision(base, delta)).changes.changed).toEqual(['verify'])
  expect(mergeRevision(base, { ...delta, steps: [] }).steps).toStrictEqual([build, verify])
  expect(base.steps[1]).toEqual(review)
})
