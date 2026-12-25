/** One evaluation for scheduling, final delivery, and both views. Never mutate reported facts. */
import type { Repositories } from '../core/ports.ts'
import { independentVerification, type TaskGroup, type PlanStep } from './model.ts'
import { normalizeFilePath } from './file-storage.ts'
import type { DeliveryArtifact, DeliveryCheck, EvidenceSource, ScenarioResult, StageConclusion, TaskDeliveryState } from './delivery-model.ts'

/** Rebind only the required test target. Check and scenario IDs never migrate to replacement bytes. */
export function currentTarget(id: string, step: PlanStep, state: TaskDeliveryState, files: DeliveryArtifact[]) {
  if (step.reuse_artifact_ids?.includes(id) || files.some(f => f.id === id)) return id
  const old = state.artifacts.find(f => f.id === id)
  if (!old?.source_key) return id
  return files.find(f => f.source_key === old.source_key && f.plan_hash === old.plan_hash &&
    f.ticket_id === old.ticket_id && f.revision > old.revision)?.id ?? id
}

export function evaluateAcceptance(repo: Repositories, group: TaskGroup, state: TaskDeliveryState, files: DeliveryArtifact[]) {
  const plan = repo.cluster!.plans.get(group.plan_id!)!
  const envelope = group.envelope_id ? repo.cluster!.envelopes.get(group.envelope_id) : undefined
  const byId = new Map(files.map(file => [file.id, file]))
  const reviewers = new Map(group.ticket_ids.flatMap(id => {
    const ticket = repo.tickets.get(id), link = ticket?.cluster
    if (!ticket || !link || link.taskGroupId !== group.id || link.planHash !== plan.hash) return []
    const step = link.supplement?.step ?? plan.steps.find(s => s.id === link.stepId)
    if (!step || !independentVerification(step)) return []
    const agent = (link.supplement?.binding ?? envelope?.bindings?.find(b => b.step_id === step.id))?.configuration.agent
    return [[id, { step, ticket, agent, supplemental: !!link.supplement }] as const]
  }))
  const eligible = (record: EvidenceSource, previous = false) => {
    const reviewer = reviewers.get(record.ticket_id)
    if (!reviewer || record.review_reason || record.plan_hash !== plan.hash || reviewer.agent?.role !== 'verifier'
      || reviewer.agent.id !== record.agent_id || reviewer.ticket.ended?.outcome !== 'completed') return false
    const attempts = reviewer.ticket.assignments
    return attempts.at(-1)?.id === record.assignment_id || previous && attempts.some(a =>
      a.id === record.assignment_id && a.state === 'ended' && a.report?.state === 'ready')
  }
  const receipts = (state.receipts ?? []).filter(item => eligible(item))
  const retained = new Set(receipts.flatMap(item => item.retained_check_ids ?? []))
  const usable = (id: string, record: EvidenceSource) => {
    const file = byId.get(id)
    return file && file.agent_id !== record.agent_id && file.ticket_id !== record.ticket_id &&
      file.file?.invalidated_at === undefined && !['dirty', 'missing', 'checking'].includes(file.file?.state ?? '')
  }
  const valid = state.checks.filter(c => eligible(c, retained.has(c.id) || c.status === 'failed') &&
    usable(c.artifact_id, c) && byId.get(c.artifact_id)?.sha256 === c.sha256)
  const supplemental = (record: EvidenceSource) => reviewers.get(record.ticket_id)?.supplemental
  const selected = files.flatMap(file => {
    const byReviewer = new Map<string, DeliveryCheck>()
    for (const item of valid) {
      if (item.artifact_id !== file.id || byReviewer.get(item.ticket_id)?.status === 'failed') continue
      byReviewer.set(item.ticket_id, item)
    }
    const rows = [...byReviewer.values()]
    return rows.some(row => row.status === 'passed' && supplemental(row))
      ? rows.filter(row => row.status === 'passed' || row.status === 'failed') : rows
  })
  const incidents = (state.incidents ?? []).filter(i => i.plan_hash === plan.hash && i.kind === 'unresolved'
    && !receipts.some(r => r.incident_reviews?.some(review => review.incident_id === i.id)))
  // A joint scenario remains usable only if *every* participating check was explicitly
  // retained from that same experiment. One changed member requires a fresh joint test.
  const covers = (item: ScenarioResult) => item.status === 'passed' && item.artifact_ids.every(id =>
    valid.some(c => c.assignment_id === item.assignment_id && c.artifact_id === id && retained.has(c.id)))
  const scenarios = (state.scenarios ?? []).filter(item => eligible(item, item.status === 'failed' || covers(item))
    && item.artifact_ids.every(id => usable(id, item)))
  const stages: StageConclusion[] = [], failures: ScenarioResult[] = []
  for (const [ticket_id, { ticket, step, supplemental: extra }] of reviewers) {
    if (extra || !ticket.assignments.length) continue
    const receipt = receipts.find(item => item.ticket_id === ticket_id)
    const own = (record: EvidenceSource) => record.ticket_id === ticket_id || supplemental(record)
    // Bind to what was actually handed off. Other branches may have finished since then.
    const target = (id: string) => currentTarget(id, step, state, files)
    const inputIds = receipt?.inputs.map(item => target(item.artifact_id)) ??
      state.checks.filter(c => c.ticket_id === ticket_id && c.plan_hash === plan.hash).map(c => target(c.artifact_id))
    if (!receipt) {
      // Historical tickets have no frozen input receipt. Missing declared inputs must still block.
      for (const input of step.input_files ?? []) {
        const path = normalizeFilePath(input.path).toLowerCase()
        const file = files.find(f => f.plan_hash === plan.hash && f.path?.toLowerCase() === path &&
          repo.tickets.get(f.ticket_id)?.cluster?.stepId === input.from_step)
        inputIds.push(file?.id ?? input.from_step + '/' + path)
      }
      inputIds.push(...step.reuse_artifact_ids ?? [])
      for (const f of files) if (f.plan_hash === plan.hash && f.source_key === 'report:' + f.ticket_id &&
        step.depends_on.includes(repo.tickets.get(f.ticket_id)?.cluster?.stepId ?? '')) inputIds.push(f.id)
    }
    const checks = selected.filter(c => inputIds.includes(c.artifact_id) && own(c))
    const missing = inputIds.filter(id => !checks.some(c => c.artifact_id === id && c.status === 'passed'))
    const affected = new Set(missing.map(id => state.artifacts.find(f => f.id === id)?.name ?? id))
    let failed = checks.some(c => c.status === 'failed')
    let blocked = !inputIds.length || !!missing.length || checks.some(c => c.status !== 'passed') || ticket.ended?.outcome !== 'completed'
    const gaps: StageConclusion['gaps'] = [], scenario_ids: string[] = []
    for (const item of step.acceptance_items ?? []) {
      const facts = scenarios.filter(s => s.item_id === item.id && own(s)
        && s.artifact_ids.length > 0 && s.artifact_ids.every(id => inputIds.includes(id)))
      const fact = facts.find(s => s.status === 'failed') ?? facts.at(-1)
      if (fact) scenario_ids.push(fact.id)
      const environment = !item.required_environment || item.required_environment === fact?.environment
        || item.required_environment === 'real' && fact?.environment === 'device'
      if (fact?.status === 'passed' && environment) continue
      const reason = fact?.status === 'failed' ? fact.actual : !fact ? '缺少独立实测记录' : !environment
        ? item.required_environment === 'device' ? '仍需真机实测' : '仍需真实环境实测' : fact.actual
      gaps.push({ item_id: item.id, outcome: item.outcome, reason, ...fact?.status === 'failed' ? {} : item.defer })
      if (fact?.status === 'failed') { failed = true; failures.push(fact) }
      if (!item.defer) blocked = true
      affected.add(item.outcome)
    }
    for (const incident of incidents) if (incident.affected_ids?.some(id => inputIds.includes(target(id)))) {
      blocked = true
      affected.add(incident.path)
    }
    const conclusion = failed ? 'rework' : blocked ? 'blocked' : gaps.length ? 'conditional' : 'passed'
    const reason = failed ? '独立实测发现缺陷' : blocked ? '必要证据缺失或当前版本待复核' :
      gaps.length ? '必要项已通过，计划允许后补其余场景' : '当前阶段必要项已通过'
    const next = failed ? '由责任成员修复，再按原反例复验' : blocked ? '核实影响并补验缺失项' :
      gaps.length ? '可继续工程任务，所列能力须补验' : '继续已满足依赖的工作项'
    stages.push({ step_id: step.id, title: step.title, ticket_id, conclusion, reason, next, gaps,
      affected: [...affected], check_ids: checks.map(c => c.id), scenario_ids })
  }
  return { stages, selected, valid, incidents, failures, scenarios }
}
