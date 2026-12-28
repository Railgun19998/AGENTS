import type { TaskGroupDetail } from './model.ts'

/** First launch needs a fresh user instruction. Only the engine decides whether it can run. */
export function firstLaunchRecheck({ task, grant, work_items, resume_check }: TaskGroupDetail): boolean {
  return task.stage === 'waiting_input' && !!grant && !grant.revoked_at && work_items.length > 0 &&
    work_items.every(item => item.attempts === 0) && (!!task.paused ||
      !!task.blocked_items?.some(hold => hold.kind === 'preflight' &&
        (resume_check || hold.diagnostic?.code === 'native_exit_unknown')))
}
