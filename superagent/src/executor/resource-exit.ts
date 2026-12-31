/** Only adjudicate the original writer's lifetime. Never resume a thread, approve a
 * successor, alter task history, or infer that an interrupted operation succeeded. */
import { operationKey, type External } from './resource-operations.ts'
import type { Store } from '../app/store.ts'
import { exitHoldKey, retiredExitHold, windowsBoot, type ExitHold } from './exit-holds.ts'
import { resourceResidual as processResidual } from './resource-actors.ts'
export { beginResourceOperation, completeResourceOperation, probeResourceEnvironment, type ExternalIdentity } from './resource-operations.ts'
export { withResourceExecution } from './resource-actors.ts'
export { attachResourceWorker } from '../cluster/runtime-pool.ts'

import { reviewExecutionEvidence, type ExitLease } from './resource-evidence.ts'
export type { ExitLease } from './resource-evidence.ts'

export function resourceResidual(store: Store, id: string) {
  try {
    if (store.keys(operationKey(id)).some(key => !store.get<External>(key)?.terminal))
      return '容器、设备或远程操作尚未取得对应实例的终态回执。'
    return processResidual(store, id)
  } catch { return '无法核实运行时启动和退出记录，保留保护。' }
}

export function reviewResourceExit(store: Store, lease: ExitLease): { exited: boolean; reason: string } {
  const evidence = reviewExecutionEvidence(store, lease, windowsBoot())
  if (evidence && !evidence.exited) return evidence
  try {
    const { assignmentId, ticketId } = lease
    const hold = assignmentId && store.get<ExitHold>(exitHoldKey + assignmentId)
    if (hold && assignmentId) {
      if (ticketId !== hold.ticket || !retiredExitHold(store, hold, assignmentId, ''))
        return { exited: false, reason: '原工作项的退出占用及会话凭据仍待复核。' }
      return { exited: true, reason: '工作项退出凭据已复核，原操作结果及暂停状态保留。' }
    }
    return evidence ?? { exited: false, reason: '尚无实际写入进程的完整身份，不能根据超时或缺少 PID 解除占用。' }
  } catch { return { exited: false, reason: '退出复核暂不可用，保留保护并等待下次核查。' } }
}
