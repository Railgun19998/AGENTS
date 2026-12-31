/** Versioned results and independent checks, persisted in the existing SQLite KV store. */
import { z } from 'zod'

const text = (max: number) => z.string().trim().min(1).max(max)
const status = z.enum(['passed', 'failed', 'pending', 'not_applicable'])
const scenario = z.object({
  item_id: text(100), artifact_ids: z.array(text(100)).min(1).max(100), status,
  responsible_artifact_id: text(100).optional(), resolution: text(2000).optional(),
  environment: z.enum(['real', 'device', 'simulation', 'emulator']),
  method: text(2000), input: text(2000), expected: text(2000), actual: text(4000),
  cases: z.number().int().nonnegative(), reproduce: text(2000), untested: text(2000),
}).strict()
export const DeliveryOutputSchema = z.object({
  files: z.array(z.object({ path: text(1024), name: text(200) }).strict()).max(24),
  checks: z.array(z.object({ artifact_id: text(100), sha256: z.string().regex(/^[a-f0-9]{64}$/),
    status, method: text(2000), evidence: text(8000), resolution: text(2000).optional(),
    review_of: z.object({ check_id: text(100), difference: text(2000), rationale: text(2000) }).strict().optional(),
  }).strict()).max(100),
  retained_check_ids: z.array(text(100)).max(100).optional(),
  workspace_checks: z.array(z.object({
    digest: z.string().regex(/^[a-f0-9]{64}$/), path: text(1024), state: z.enum(['directory','absent']),
    status: z.enum(['passed','failed']), method: text(2000), evidence: text(8000), resolution: text(2000).optional(),
  }).strict()).max(256).optional(),
  scenarios: z.array(scenario).max(100).optional(),
  runtime_changes: z.array(z.object({ paths: z.array(text(1024)).min(1).max(256), ownership: text(500),
    activity: text(1000), stopped: text(500), evidence: text(2000) }).strict()).max(24).optional(),
  incident_reviews: z.array(z.object({ incident_id: text(100), evidence: text(2000), resolution: text(2000) }).strict()).max(256).optional(),
}).strict().superRefine((output, ctx) => {
  if (new Set(output.checks.map(check => check.artifact_id)).size !== output.checks.length)
    ctx.addIssue({ code: 'custom', message: '同一验收报告中成果编号不能重复', path: ['checks'] })
  const items = new Set<string>()
  for (const [i, item] of (output.scenarios ?? []).entries()) {
    if (item.responsible_artifact_id && (item.status !== 'failed' || !item.artifact_ids.includes(item.responsible_artifact_id)))
      ctx.addIssue({ code: 'custom', message: '缺陷归因必须指向本次失败场景的实际输入。', path: ['scenarios', i] })
    if (items.has(item.item_id) || new Set(item.artifact_ids).size !== item.artifact_ids.length
      || !item.cases && ['passed', 'failed'].includes(item.status))
      ctx.addIssue({ code: 'custom', message: '场景与成果不可重复，实测结论必须有实际用例。', path: ['scenarios', i] })
    items.add(item.item_id)
  }
})
export type DeliveryOutput = z.infer<typeof DeliveryOutputSchema>
export interface DeliveryArtifact {
  source_key?: string
  /** Previous version proven to come from this same work item and output. */
  replaces?: string
  /** Cross-step context provenance only. Never transfers acceptance. */
  revised_from?: string
  id: string; name: string; path?: string; revision: number; sha256: string; bytes: number; media_type: string
  ticket_id: string; assignment_id: string; agent_id: string; plan_hash: string; created_at: string
  file?: import('./file-storage.ts').FileMetadata
}
export interface EvidenceSource {
  id: string; ticket_id: string; assignment_id: string; agent_id: string; plan_hash: string; created_at: string
  review_reason?: string
  /** Host-selected links to the earlier counterexamples, never supplied by a worker. */
  resolves?: string[]
}
export type DeliveryCheck = DeliveryOutput['checks'][number] & EvidenceSource
export type ScenarioResult = z.infer<typeof scenario> & EvidenceSource
/** Frozen on the supplement ticket when the host spends this round's allowance. */
export interface VerificationRound {
  workspace?: { id: string; digest: string; published: boolean }
  ticket_id: string
  assignment_id: string
  step_id: string
  retest: number
  standard: string
  requirements: string[]
  inputs: VerificationReceipt['inputs']
  /** Only a new, independently audited report may replace a quarantined result. */
  review_id?: string
  /** A targeted review consumes a rework round, never another supplemental test allowance. */
  incident_review?: boolean
  missing_checks: string[]
  incident_ids: string[]
}
export interface VerificationReceipt extends EvidenceSource {
  /** Host-sealed copy of the original redacted summary. Status describes this round only. */
  archive?: {
    path: string; round: number; sha256: string; bytes: number; agent_name?: string
    status: DeliveryCheck['status']
  }
  /** Exact approved requirements, report versions and read-only project inputs at handoff. */
  report_basis?: string
  /** Host-only classification. Localized display text does not determine eligibility. */
  review_cause?: 'denied' | 'session_missing' | 'approval_unconfirmed' | 'tool_unconfirmed'
    | 'interruption_unverified' | 'independent_observation_missing'
  /** Original redacted worker output. Derived annotations never mutate this copy. */
  raw_report?: { summary: string; delivery?: DeliveryOutput }
  supplement_for?: { ticket_id: string; assignment_id: string }
  report_state?: 'ready' | 'blocked' | 'failed'
  inputs: { artifact_id: string; revision: number; sha256: string; plan_hash: string; assignment_id: string; ticket_id: string }[]
  retained_check_ids?: string[]
  runtime_changes?: DeliveryOutput['runtime_changes']
  incident_reviews?: DeliveryOutput['incident_reviews']
}
/** Derive stable host IDs from immutable reports. Only the exact handoff may
 * explain a failed directory or deletion check on the same generation. */
export function workspaceObservations(receipts: VerificationReceipt[] = []) {
  const rows = receipts.flatMap(receipt => receipt.report_state !== 'ready' || receipt.review_reason ? [] :
    (receipt.raw_report?.delivery?.workspace_checks ?? []).map((check, index) =>
      ({ ...check, receipt, id: receipt.id + '/workspace/' + index })))
  const failures = rows.filter(row => row.status === 'failed')
  return rows.map(row => {
    const source = row.receipt.supplement_for
    const resolves = source && row.status === 'passed' && row.resolution ? failures.filter(old =>
      old.receipt.assignment_id === source.assignment_id && old.receipt.ticket_id === source.ticket_id &&
      old.receipt.plan_hash === row.receipt.plan_hash && old.digest === row.digest &&
      old.path === row.path && old.state === row.state).map(old => old.id) : []
    return { ...row, resolves }
  })
}
export interface VerificationIncident extends EvidenceSource {
  path: string; kind: 'parallel' | 'runtime' | 'unresolved'; reason: string; affected_ids?: string[]
  /** null means the new observer explicitly could not establish a safe candidate.
   * Only pre-upgrade records omit this field on an unresolved addition. */
  observation?: { ticket_id: string; assignment_id: string; sha256: string; bytes: number; object_id: string } | null
  original?: { kind: 'unresolved'; reason: string }
  peer?: {
    ticket_id: string; assignment_id: string; plan_hash: string; sha256: string
    artifact_id?: string; revision?: number
    receipt_id?: string; object_id?: string; bytes?: number; observed_identity?: string
    writes?: { ticket_id: string; assignment_id: string; item_id: string; at: string; sha256: string; bytes: number }[]
  }
}
export interface StageConclusion {
  step_id: string; title: string; ticket_id: string
  unresolved_failure_ids?: string[]
  conclusion: 'passed' | 'conditional' | 'rework' | 'failed' | 'blocked'
  reason: string; next: string; check_ids: string[]; scenario_ids: string[]
  affected: string[]
  gaps: { item_id: string; outcome: string; reason: string; condition?: string; owner?: string; due_step?: string }[]
}
export interface MasterDecision {
  action: 'deliver' | 'deliver_with_issues'
  explanation: string
  thread_id: string
  turn_id: string
  basis: string
  at: string
}
/** Primary items and their inseparable companions form one delivery. */
export function manifestArtifactIds(manifest: DeliveryManifest) {
  return manifest.linked_artifact_ids ? [...manifest.artifact_ids, ...manifest.linked_artifact_ids] : manifest.artifact_ids
}
export interface DeliveryManifest {
  linked_artifact_ids?: string[]
  master_decision?: MasterDecision
  /** Facts captured at registration, kept separate from the controller's own words. */
  host_notes?: string[]
  receipt_ids?: string[]
  id: string; hash: string; plan_hash: string; artifact_ids: string[]; check_ids: string[]; created_at: string
  /** Absent on historical independently accepted manifests. Self-check evidence remains in worker reports. */
  verification?: 'passed' | 'not_requested' | 'reported'
  scope?: 'engineering_candidate' | 'full' | 'declared'
  scenario_ids?: string[]
  stages?: StageConclusion[]
  confirmed_at?: string; confirmed_by?: string
  completed_at?: string
}
/** In-memory lookup only. Neither an artifact claim nor serialized state authorizes a retest. */
export const verifiedRevision = Symbol('verifiedRevision')
export interface EvidenceReview {
  id: string
  receipt_id: string
  ticket_id: string
  assignment_id: string
  plan_id: string
  at: string
  outcome: 'blocked' | 'historical' | 'supplement'
  reason: string
  commands: number
  file_changes: number
  through_seq: number
  event_digest: string
  receipt_digest: string
}
export interface DeliveryOptions {
  required_ids: string[]
  selectable_ids: string[]
  excluded: { artifact_id: string; reason: string }[]
}
export interface DeliveryPreflight {
  verification_unavailable?: string
  /** Evidence for the controller. Warnings do not choose a delivery action. */
  warnings?: string[]
  /** Each key selects this entire set with one named primary artifact. */
  joint_scope?: { artifact_ids: string[]; keys: string[] }
  /** Only a proposal. A controller must still supply an explicit list to omit any candidate. */
  selection?: DeliveryOptions
  deliver: { available: boolean; reason?: string }
  deliver_with_issues: { available: boolean; reason?: string }
}
export interface AcceptanceProgress {
  completed: number; total: number
  reported: number; accepted: number; required: number
  pending_receipts: number; pending_current: number; pending_incidents: number
  blocked_stages: number; delivered: boolean
}
export interface TaskDeliveryState {
  pending_decision?: { version: number; decision: MasterDecision; selection?: string[]; reason: string }
  evidence_reviews?: EvidenceReview[]
  progress?: AcceptanceProgress
  [verifiedRevision]?: (version: DeliveryArtifact) => string | undefined
  artifacts: DeliveryArtifact[]; checks: DeliveryCheck[]; manifest?: DeliveryManifest; rejection?: string
  scenarios?: ScenarioResult[]
  receipts?: VerificationReceipt[]
  incidents?: VerificationIncident[]
  /** Derived from current versions for the panel and master, frozen on a completed manifest. */
  stages?: StageConclusion[]
  unresolved_incident_ids?: string[]
  archived_artifact_ids?: string[]
  previous_manifests?: DeliveryManifest[]
  /** Only explicit predecessor links for one continuing logical step, never a title or an ordinal match. */
  previous_tickets?: Record<string, string>
  legacy_import_issues?: { ticket_id: string; message: string }[]
}
export interface DeliveryFile extends DeliveryArtifact { task_group_id: string; owner: string; data: string }
/** Private to the host. Cross-project ownership data never enters the delivered file metadata. */
export type WriteOwner = { ticket_id: string; assignment_id: string; resource_id?: never }
  | { resource_id: string; ticket_id?: never; assignment_id?: never }
export type WriteReservation = WriteOwner & {
  task_id: string; scope: string; revision: number; sha256: string
  prior: import('./file-storage.ts').FileMetadata
}
export interface DeliveryRepository {
  edits?: {
    save(id: string, value: WriteReservation): void
    get(id: string): WriteReservation | undefined
    delete(id: string): void
    settled(path: string, writer: WriteReservation): boolean
  }
  visual(id: string): import('./visual-model.ts').VisualArtifact | undefined
  get(taskId: string): TaskDeliveryState | undefined
  save(taskId: string, state: TaskDeliveryState): void
  file(id: string): DeliveryFile | undefined
  addFile(file: DeliveryFile): void
}
