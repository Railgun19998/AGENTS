export interface CollaborationSettings {
  version: number
  global_workers: number
  task_workers: number
  questions: number
  wait_seconds: number
  peer_slots: number
}

export const DEFAULT_COLLABORATION_SETTINGS: Readonly<CollaborationSettings> = Object.freeze({
  version: 0, global_workers: 8, task_workers: 8, questions: 4, wait_seconds: 90, peer_slots: 4,
})

/** Capacity before checking the ready set, write paths and exclusive resources. */
export interface ConcurrencySnapshot { global_remaining: number; task_running: number; task_workers: number }
export function availableWorkers(snapshot: ConcurrencySnapshot, approved: number) {
  return Math.max(0, Math.min(snapshot.global_remaining, Math.min(snapshot.task_workers, approved) - snapshot.task_running))
}
