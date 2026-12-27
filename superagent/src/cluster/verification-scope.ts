import { ClusterError, independentVerification, type ExecutionBinding, type PlanStep } from './model.ts'
import type { DeliveryArtifact } from './delivery-model.ts'
import { planError } from './plan-correction.ts'

function conflict(step: PlanStep, agent: string, kind: '步骤' | '成果' | '本轮复用成果', id: string): never {
  const identifier = (value: string) => /^[a-zA-Z0-9_-]{1,100}$/.test(value) ? value : '（标识已省略）'
  const source = kind === '步骤' ? '上游步骤' : '历史版本'
  throw planError(new ClusterError(409, 'verification_not_independent',
    `成果制作成员不能验收自己的成果。步骤 ${step.id} 的成员 ${agent} 同时制作了 ${kind} ${id}。真正的验收对象须另选独立验证成员。仅作背景的历史版本可在规划时改列 reference_artifact_ids，不得删减交付要求。`),
    { stepId: step.id, field: 'agent_id', message: `验收成员 ${identifier(agent)} 同时是${source} ${identifier(id)} 的制作者，验收不独立。` })
}

/** Check known producers before approval. An independent predecessor produces evidence, not a new candidate. */
export function checkPlanReviewers(steps: PlanStep[], artifacts: DeliveryArtifact[], bindings?: ExecutionBinding[]) {
  const member = (step: PlanStep) => bindings?.find(b => b.step_id === step.id)?.configuration.agent.id ?? step.agent_id
  const reviewers = steps.filter(independentVerification)
  for (const step of reviewers) {
    const sources = steps.filter(p => step.depends_on.includes(p.id) && !independentVerification(p))
    if (step.input_files?.length === 0 && !step.reuse_artifact_ids?.length && sources.every(p => p.output_files?.length))
      throw emptyReview(step)
    const reviewer = member(step)
    if (!reviewer) continue // A manual role-only proposal is resolved when the envelope is prepared.
    const direct = new Set(step.input_files?.map(input => input.from_step))
    for (const producer of steps) {
      if (producer === step || independentVerification(producer) || member(producer) !== reviewer) continue
      if (direct.has(producer.id) || step.depends_on.includes(producer.id) && (!step.input_files || !producer.output_files?.length))
        conflict(step, reviewer, '步骤', producer.id)
    }
    for (const id of step.reuse_artifact_ids ?? []) {
      const file = artifacts.find(f => f.id === id)
      if (file?.agent_id === reviewer) conflict(step, reviewer, '成果', file.id)
    }
  }
  // Explicit reuse enrolls the version for final delivery even on a non-review step.
  // A later supplement cannot manufacture independence when all reviewers are its producer.
  if (reviewers.length) for (const id of new Set(steps.flatMap(s => s.reuse_artifact_ids ?? []))) {
    const file = artifacts.find(f => f.id === id)
    if (file && reviewers.every(s => member(s) === file.agent_id))
      conflict(reviewers[0]!, file.agent_id, '本轮复用成果', file.id)
  }
}

export function emptyReview(step: PlanStep) {
  return planError(new ClusterError(409, 'verification_empty', `步骤 ${step.id} 没有实际验收对象。请声明上游文件、文字成果来源或待复验版本。历史参考与其他验收结论不能替代被测成果。`),
    { stepId: step.id, message: '独立验收步骤没有实际验收对象。' })
}

export function rejectReference(step: PlanStep, id: string) {
  if (step.reference_artifact_ids?.includes(id))
    throw new ClusterError(409, 'verification_scope', `工作项 ${step.id} 的历史参考资料 ${id} 不能作为验收对象，请只引用本轮交接候选。`)
}

/** Resolve against host provenance at dispatch, again at handoff, and on registration. */
export function checkReviewTargets(step: PlanStep, reviewer: string, ticket: string, files: DeliveryArtifact[]) {
  for (const file of files) {
    rejectReference(step, file.id)
    if (file.agent_id === reviewer || file.ticket_id === ticket)
      conflict(step, reviewer, '成果', file.id)
  }
}
