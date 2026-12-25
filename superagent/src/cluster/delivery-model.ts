/** Versioned results and independent checks, persisted in the existing SQLite KV store. */
import { z } from 'zod'

const text = (max: number) => z.string().trim().min(1).max(max)
const status = z.enum(['passed', 'failed', 'pending', 'not_applicable'])
const scenario = z.object({
  item_id: text(100), artifact_ids: z.array(text(100)).min(1).max(100), status,
  environment: z.enum(['real', 'device', 'simulation', 'emulator']),
  method: text(2000), input: text(2000), expected: text(2000), actual: text(4000),
  cases: z.number().int().nonnegative(), reproduce: text(2000), untested: text(2000),
}).strict()
export const DeliveryOutputSchema = z.object({
  files: z.array(z.object({ path: text(1024), name: text(200) }).strict()).max(24),
  checks: z.array(z.object({ artifact_id: text(100), sha256: z.string().regex(/^[a-f0-9]{64}$/),
    status, method: text(2000), evidence: text(8000),
    review_of: z.object({ check_id: text(100), difference: text(2000), rationale: text(2000) }).strict().optional(),
  }).strict()).max(100),
  retained_check_ids: z.array(text(100)).max(100).optional(),
  scenarios: z.array(scenario).max(100).optional(),
  runtime_changes: z.array(z.object({ paths: z.array(text(1024)).min(1).max(256), ownership: text(500),
    activity: text(1000), stopped: text(500), evidence: text(2000) }).strict()).max(24).optional(),
  incident_reviews: z.array(z.object({ incident_id: text(100), evidence: text(2000), resolution: text(2000) }).strict()).max(256).optional(),
}).strict().superRefine((output, ctx) => {
  if (new Set(output.checks.map(check => check.artifact_id)).size !== output.checks.length)
    ctx.addIssue({ code: 'custom', message: '同一验收报告中成果编号不能重复', path: ['checks'] })
  const items = new Set<string>()
  for (const [i, item] of (output.scenarios ?? []).entries()) {
    if (items.has(item.item_id) || new Set(item.artifact_ids).size !== item.artifact_ids.length
      || !item.cases && ['passed', 'failed'].includes(item.status))
      ctx.addIssue({ code: 'custom', message: '场景与成果不可重复，实测结论必须有实际用例。', path: ['scenarios', i] })
    items.add(item.item_id)
  }
})
export type DeliveryOutput = z.infer<typeof DeliveryOutputSchema>
export interface DeliveryArtifact {
  source_key?: string
  id: string; name: string; path?: string; revision: number; sha256: string; bytes: number; media_type: string
  ticket_id: string; assignment_id: string; agent_id: string; plan_hash: string; created_at: string
  file?: import('./file-storage.ts').FileMetadata
}
export interface EvidenceSource {
  id: string; ticket_id: string; assignment_id: string; agent_id: string; plan_hash: string; created_at: string
  review_reason?: string
}
export type DeliveryCheck = DeliveryOutput['checks'][number] & EvidenceSource
export type ScenarioResult = z.infer<typeof scenario> & EvidenceSource
export interface VerificationReceipt extends EvidenceSource {
  inputs: { artifact_id: string; revision: number; sha256: string; plan_hash: string; assignment_id: string; ticket_id: string }[]
  retained_check_ids?: string[]
  runtime_changes?: DeliveryOutput['runtime_changes']
  incident_reviews?: DeliveryOutput['incident_reviews']
}
export interface VerificationIncident extends EvidenceSource {
  path: string; kind: 'parallel' | 'runtime' | 'unresolved'; reason: string; affected_ids?: string[]
}
export interface StageConclusion {
  step_id: string; title: string; ticket_id: string
  conclusion: 'passed' | 'conditional' | 'rework' | 'blocked'
  reason: string; next: string; check_ids: string[]; scenario_ids: string[]
  affected: string[]
  gaps: { item_id: string; outcome: string; reason: string; condition?: string; owner?: string; due_step?: string }[]
}
export interface DeliveryManifest {
  id: string; hash: string; plan_hash: string; artifact_ids: string[]; check_ids: string[]; created_at: string
  /** Absent on historical independently accepted manifests. Self-check evidence remains in worker reports. */
  verification?: 'passed' | 'not_requested'
  scope?: 'engineering_candidate' | 'full'
  scenario_ids?: string[]
  stages?: StageConclusion[]
  confirmed_at?: string; confirmed_by?: string
  completed_at?: string
}
export interface TaskDeliveryState {
  artifacts: DeliveryArtifact[]; checks: DeliveryCheck[]; manifest?: DeliveryManifest; rejection?: string
  scenarios?: ScenarioResult[]
  receipts?: VerificationReceipt[]
  incidents?: VerificationIncident[]
  /** Derived from current versions for the panel and master, frozen on a completed manifest. */
  stages?: StageConclusion[]
  unresolved_incident_ids?: string[]
  archived_artifact_ids?: string[]
  legacy_import_issues?: { ticket_id: string; message: string }[]
}
export interface DeliveryFile extends DeliveryArtifact { task_group_id: string; owner: string; data: string }
export interface DeliveryRepository {
  visual(id: string): import('./visual-model.ts').VisualArtifact | undefined
  get(taskId: string): TaskDeliveryState | undefined
  save(taskId: string, state: TaskDeliveryState): void
  file(id: string): DeliveryFile | undefined
  addFile(file: DeliveryFile): void
}
