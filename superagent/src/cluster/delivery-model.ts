/** Versioned results and independent checks, persisted in the existing SQLite KV store. */
import { z } from 'zod'

const text = (max: number) => z.string().trim().min(1).max(max)
export const DeliveryOutputSchema = z.object({
  files: z.array(z.object({ path: text(1024), name: text(200) }).strict()).max(24),
  checks: z.array(z.object({ artifact_id: text(100), sha256: z.string().regex(/^[a-f0-9]{64}$/),
    status: z.enum(['passed', 'failed', 'pending', 'not_applicable']), method: text(2000), evidence: text(8000) }).strict()).max(100),
}).strict().superRefine((output, ctx) => {
  if (new Set(output.checks.map(check => check.artifact_id)).size !== output.checks.length)
    ctx.addIssue({ code: 'custom', message: '同一验收报告中成果编号不能重复', path: ['checks'] })
})
export type DeliveryOutput = z.infer<typeof DeliveryOutputSchema>
export interface DeliveryArtifact {
  source_key?: string
  id: string; name: string; path?: string; revision: number; sha256: string; bytes: number; media_type: string
  ticket_id: string; assignment_id: string; agent_id: string; plan_hash: string; created_at: string
  file?: import('./file-storage.ts').FileMetadata
}
export type DeliveryCheck = DeliveryOutput['checks'][number] & {
  id: string; ticket_id: string; assignment_id: string; agent_id: string; plan_hash: string; created_at: string
}
export interface DeliveryManifest {
  id: string; hash: string; plan_hash: string; artifact_ids: string[]; check_ids: string[]; created_at: string
  /** Absent on historical independently accepted manifests. Self-check evidence remains in worker reports. */
  verification?: 'passed' | 'not_requested'
  confirmed_at?: string; confirmed_by?: string
  completed_at?: string
}
export interface TaskDeliveryState {
  artifacts: DeliveryArtifact[]; checks: DeliveryCheck[]; manifest?: DeliveryManifest; rejection?: string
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
