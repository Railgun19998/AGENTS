/** Only advertise fields the approved work item can submit. Delivery still validates every result. */
import { z } from 'zod'
import { independentVerification, type PlanStep } from './model.ts'
import { DeliveryOutputSchema } from './delivery-model.ts'
import { VisualBlocksSchema } from './visual-model.ts'

export const WorkerOutput = z.object({
  state: z.enum(['ready', 'blocked', 'failed']), summary: z.string().min(1).max(32000),
  blocks: VisualBlocksSchema, delivery: DeliveryOutputSchema.optional(),
}).strict()

export function workerSchema(step: PlanStep, recheck = false, supplement = false, workspace = false) {
  const { files, checks, retained_check_ids, scenarios, workspace_checks, runtime_changes, incident_reviews } = DeliveryOutputSchema.shape
  const delivery = independentVerification(step) ? z.object({
    files: files.optional(),
    checks: recheck ? checks : z.array(checks.element.omit({ resolution: true })).max(100),
    retained_check_ids, runtime_changes,
    ...(workspace ? { workspace_checks: supplement ? workspace_checks :
      z.array(workspace_checks.unwrap().element.omit({ resolution: true })).max(256).optional() } : {}),
    ...(step.acceptance_items?.length ? { scenarios: recheck ? scenarios :
      z.array(scenarios.unwrap().element.omit({ resolution: true })).max(100).optional() } : {}),
    ...(supplement ? { incident_reviews } : {}),
  }).strict() : z.object({ files }).strict()
  return z.toJSONSchema(WorkerOutput.extend({ delivery: delivery.optional() }))
}

export function parseWorkerResult(value: unknown, step: PlanStep) {
  if (value && typeof value === 'object' && 'delivery' in value && value.delivery && typeof value.delivery === 'object') {
    const defaults = independentVerification(step) ? { files: [] } : { checks: [] }
    value = { ...value, delivery: { ...defaults, ...value.delivery } }
  }
  return WorkerOutput.parse(value)
}
