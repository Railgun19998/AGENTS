import { createHash } from 'node:crypto'
import type { Ticket } from '../core/model.ts'
import type { PlanStep, TaskGroup } from './model.ts'
import type { DeliveryArtifact, TaskDeliveryState, VerificationReceipt, VerificationRound } from './delivery-model.ts'

type Supplement = NonNullable<NonNullable<Ticket['cluster']>['supplement']>
export interface SupplementProposal {
  round: VerificationRound
  targets: DeliveryArtifact[]
  items: NonNullable<PlanStep['acceptance_items']>
}

const normalize = (value: string) => value.trim().replace(/\s+/g, ' ')
const signature = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const verificationStandard = (step: PlanStep) => signature(normalize(step.acceptance))
const lineage = (group: TaskGroup, ticket: string) => [ticket, ...group.recovery_sources?.[ticket] ?? []]

export function retestNumber(group: TaskGroup, ticket: string) {
  return Math.max(...lineage(group, ticket).map(id => group.verification_retests?.[id] ?? 0))
}

export function verificationRound(group: TaskGroup, step: PlanStep, receipt: VerificationReceipt,
  missing_checks: string[], incident_ids: string[]): VerificationRound {
  return {
    ticket_id: receipt.ticket_id, assignment_id: receipt.assignment_id, step_id: step.id,
    retest: retestNumber(group, receipt.ticket_id), inputs: receipt.inputs,
    standard: verificationStandard(step),
    requirements: (step.acceptance_items ?? []).map(item => signature([normalize(item.outcome),
      item.required_environment, item.defer && normalize(item.defer.condition)])).sort(),
    missing_checks, incident_ids,
  }
}

/** Consumption follows actual inputs and the host's split/merge links. A different
 * verifier, title, plan hash, retry or regenerated ticket is not a new experiment. */
export function spent(group: TaskGroup, state: TaskDeliveryState, round: VerificationRound, history: Supplement[]) {
  const sources = lineage(group, round.ticket_id)
  const relevant: VerificationRound[] = []
  for (const supplement of history) {
    const old = supplement.round
    if (!old) {
      // Old tickets have no round marker. Use their actual targets, never infer a
      // second allowance from a new host process or an unrecorded attempt.
      if (!round.retest && (!supplement.target_ids || round.inputs.some(i => supplement.target_ids!.includes(i.artifact_id)))) return true
      continue
    }
    if (old.ticket_id === round.ticket_id && old.assignment_id === round.assignment_id) return true
    if (sources.includes(old.ticket_id) && old.retest === round.retest) relevant.push(old)
  }
  if (!relevant.length) return false
  // Only a recorded split/merge may redistribute the original test standard.
  // A 1:1 replacement must match the actual standard, even after a prior split.
  const regrouped = sources.some(id => group.regrouped_verification?.[id] === round.standard)
  const scopes = relevant.filter(old => regrouped || old.standard === round.standard)
  if (!scopes.length || !round.requirements.every(key => scopes.some(old => old.requirements.includes(key)))) return false
  if (!regrouped && !scopes.some(old => old.requirements.length === round.requirements.length)) return false
  const versions = scopes.flatMap(old => old.inputs)
  return round.inputs.every(input => versions.some(old => {
    if (input.artifact_id === old.artifact_id) return true
    if (input.sha256 !== old.sha256 || !lineage(group, input.ticket_id).includes(old.ticket_id)) return false
    const output = (id: string) => state.artifacts.find(f => f.id === id)?.source_key
    const a = output(input.artifact_id), b = output(old.artifact_id)
    return !!a && (a === b || a === 'report:' + input.ticket_id && b === 'report:' + old.ticket_id)
  }))
}

/** There is no remapping of an in-flight experiment to a newer revision. */
export function matchesProposal(supplement: Supplement, proposal: SupplementProposal) {
  return (!supplement.round || signature(supplement.round) === signature(proposal.round)) &&
    (!supplement.target_ids || signature(supplement.target_ids) === signature(proposal.targets.map(f => f.id))) &&
    signature(supplement.step.acceptance_items ?? []) === signature(proposal.items)
}
