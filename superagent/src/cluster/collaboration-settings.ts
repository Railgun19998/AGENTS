import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { record } from '../kv.ts'
import type { Repositories } from '../core/ports.ts'
import { DEFAULT_COLLABORATION_SETTINGS, type CollaborationSettings, type ConcurrencySnapshot } from './collaboration-limits.ts'

export const collaborationKey = record<CollaborationSettings>('cluster-collaboration-settings')
const slots = z.number().int().min(1).max(8)
export const CollaborationSettingsSchema = z.object({
  version: z.number().int().nonnegative(), global_workers: slots, task_workers: slots,
  questions: z.number().int().min(0).max(8), wait_seconds: z.number().int().min(15).max(180), peer_slots: slots,
}).strict()

export function readCollaborationSettings(db: DatabaseSync): CollaborationSettings {
  const row = db.prepare('SELECT value FROM kv WHERE key=?').get(collaborationKey)
  return row ? CollaborationSettingsSchema.parse(JSON.parse(String(row.value))) : { ...DEFAULT_COLLABORATION_SETTINGS }
}

// Only the running native dispatcher owns live slots. Do not infer them from
// persisted markers that may outlive a cancelled or interrupted process.
export const collaborationDispatchers = new WeakMap<Repositories, {
  capacity(taskId?: string): ConcurrencySnapshot
  refresh(): void
}>()
