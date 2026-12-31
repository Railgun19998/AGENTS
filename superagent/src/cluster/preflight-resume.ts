import type { TaskGroupDetail } from './model.ts'

/** Keep originals in task.blocked_items. Match host observations by ticket and
 * step, never by localized text or a group-wide failure code. */
export function currentBlockers(detail: TaskGroupDetail) {
  return detail.task.blocked_items?.map(hold => {
    const item = detail.work_items.find(w => w.id === hold.ticket_id && w.step_id === hold.step_id)
    const exit = (!hold.assignment_id || hold.assignment_id === item?.exit_status?.assignment_id) &&
      (hold.kind === 'worker' || hold.kind === 'preflight' && hold.diagnostic?.code === 'native_exit_unknown')
      ? item?.exit_status : undefined
    const identity = { ticket_id: hold.ticket_id, step_id: hold.step_id, kind: hold.kind }
    if (exit) return { ...identity, ...exit, refreshed: true }
    if (hold.kind === 'preflight' && hold.diagnostic?.code === 'native_exit_unknown' && !item?.attempts && detail.resume_check?.ok)
      return { ...identity, code: 'preflight_ready', refreshed: true, reason: '当前派工预检已通过，尚未执行。请核对后明确要求恢复。' }
    return { ...identity, code: hold.diagnostic?.code, reason: hold.reason, refreshed: false }
  })
}

/** The handoff includes both the latest projections and the original audit. */
export function currentContext(detail: TaskGroupDetail) {
  const current = currentBlockers(detail)
  return {
    ...(detail.integration && { integration: detail.integration }),
    ...(current?.length && { current_blockers: current,
      blocking_instruction: 'blocker 和 blocked_items 记录历史原因。以同一工作项的 current_blockers 为准，分别解释退出、占用、会话、授权和操作回执。未结与结果未知按原记录分别核对。禁止重放未知操作或据此推断验收通过。' }),
  }
}

/** First launch needs a fresh user instruction. Only the engine decides whether it can run. */
export function firstLaunchRecheck({ task, grant, work_items, resume_check }: TaskGroupDetail): boolean {
  return task.stage === 'waiting_input' && !!grant && !grant.revoked_at && work_items.length > 0 &&
    work_items.every(item => item.attempts === 0) && (!!task.paused ||
      !!task.blocked_items?.some(hold => hold.kind === 'preflight' &&
        (resume_check || hold.diagnostic?.code === 'native_exit_unknown')))
}
