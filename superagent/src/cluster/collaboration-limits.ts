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
export function workerCapacity(snapshot: ConcurrencySnapshot, approved: number) {
  const limits = {
    global: snapshot.global_remaining,
    task: snapshot.task_workers - snapshot.task_running,
    approved: approved - snapshot.task_running,
  }
  return { remaining: Math.max(0, Math.min(...Object.values(limits))),
    exhausted: (Object.keys(limits) as (keyof typeof limits)[]).filter(key => limits[key] <= 0) }
}
export function availableWorkers(snapshot: ConcurrencySnapshot, approved: number) {
  return workerCapacity(snapshot, approved).remaining
}
