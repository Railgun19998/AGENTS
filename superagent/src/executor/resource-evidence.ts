/** Only adjudicate the original writer's lifetime. Never resume a thread, approve a
 * successor, alter task history, or infer that an interrupted operation succeeded. */
import { operationKey, type External } from './resource-operations.ts'
import type { Store } from '../app/store.ts'
import { unsettledAssignments } from '../cluster/native-delegation.ts'
import { missingProcess } from '../cluster/runtime-pool.ts'
import type { ProjectEnvironment } from '../cluster/model.ts'
import { actorDrained, actorKey, neverEntered, resourceHost, startupPending, type Actors } from './resource-actors.ts'
import { processBirth } from './resource-job.ts'
export interface ExitLease {
  id: string; state: string; host: string; hostPid: number; mode?: string
  assignmentId?: string; ticketId?: string; taskId?: string
  environment?: string; resources?: string[]; pendingTools?: string[]
  reservation?: { host: string; pid: number; id: string }
  toolWriters?: ToolWriter[]
  since?: number
}
export interface ToolWriter {
  kind: 'write' | 'edit' | 'command'; callId: string; id: string; host: string; actor: 'worker' | 'host'; pid: number; since: number
}
type Review = { exited: boolean; reason: string }
const keep = (reason: string): Review => ({ exited: false, reason })
const release = (reason: string): Review => ({ exited: true, reason })

function processConflict(pid?: number, birth?: string) {
  if (!pid || !birth || !/^[1-9]\d{0,19}$/.test(birth)) return '未取得执行进程的 PID 及创建身份。'
  if (missingProcess(pid)) return
  const now = processBirth(pid)
  if (!now) return '系统拒绝或无法查询进程身份。'
  return now === birth ? '原执行进程仍在运行。' : '进程号已复用，保留保护等待进一步核查。'
}

/** Independently establish which local writer could finish an interrupted file
 * operation. A pending command, untyped legacy tool or missing binding stays
 * protected. We still require host death and worker tree drainage below. */
function localFileCalls(lease: ExitLease, record?: Actors) {
  const calls = lease.pendingTools, actors = lease.toolWriters
  return !!calls?.length && !!actors && actors.length === calls.length && new Set(calls).size === calls.length &&
    calls.every(callId => actors.some(entry => entry.callId === callId && entry.host === lease.host &&
      entry.id === lease.id && (entry.kind === 'write' || entry.kind === 'edit') &&
      (entry.actor === 'host' && entry.pid === lease.hostPid && lease.mode === 'host' ||
        entry.actor === 'worker' && record?.actors.some(a => a.pid === entry.pid && a.birth && a.nonce))))
}

/** Old holds can prove a refused startup when there is no newly spawned actor.
 * A contradictory newer process/operation record always vetoes that legacy proof. */
export function conflictingLease(store: Store, assignment: string, ticket: string, boot?: number) {
  const rows = store.db.prepare(`SELECT value FROM kv WHERE key GLOB 'resource-lease:*'
    AND json_extract(value,'$.state') IS NOT 'released' AND value ->> '$.assignmentId'=?`).all(assignment)
  return rows.some(row => {
    const lease = JSON.parse(String(row.value)) as ExitLease
    return lease.ticketId !== ticket || reviewExecutionEvidence(store, lease, boot)?.exited === false
  })
}

/** A Docker owner deliberately carries no local runtime PID. Require an operation on the
 * exact approved bind and the same process instance. No approval is derived from this. */
export function retiredContainer(store: Store, assignment: string, ticket: string,
  environment: ProjectEnvironment | undefined, instance?: string) {
  if (environment?.kind !== 'docker') return false
  const rows = store.db.prepare(`SELECT value FROM kv WHERE key GLOB 'resource-lease:*'
    AND value ->> '$.assignmentId'=? AND value ->> '$.ticketId'=? AND value ->> '$.environment'='docker'`).all(assignment, ticket)
  if (!rows.length) return false
  let matches = !instance
  for (const row of rows) {
    const lease = JSON.parse(String(row.value)) as ExitLease
    const actors = store.get<Actors>(actorKey(lease.id))
    if (!actors || actors.id !== lease.id || actors.host !== lease.host || !actors.actors.length ||
      lease.state !== 'released' && !reviewExecutionEvidence(store, lease)?.exited) return false
    if (actors.actors.some(actor => actor.instance === instance)) matches = true
    const receipts = store.keys(operationKey(lease.id)).map(key => store.get<External>(key))
    if (!receipts.length || receipts.some(op => !op || !op.terminal || op.host !== lease.host || op.id !== lease.id ||
      op.identity.kind !== 'docker' || op.identity.target !== environment.container_id || op.identity.mount !== environment.directory)) return false
  }
  return matches
}

export function reviewExecutionEvidence(store: Store, lease: ExitLease, oldBoot?: number): Review | undefined {
  try {
    const { id, host, assignmentId, ticketId } = lease
    const saved = store.get<ExitLease>('resource-lease:' + id)
    if (!saved || saved.id !== id || !host || saved.host !== host || saved.hostPid !== lease.hostPid ||
        !['active', 'uncertain'].includes(saved.state) || saved.assignmentId !== assignmentId || saved.ticketId !== ticketId)
      return keep('占用身份或宿主代次不一致。')
    const rebooted = !!oldBoot && !!saved.since && saved.since > 0 && saved.since < oldBoot - 60_000
    const record = store.get<Actors>(actorKey(id))
    const pending = !!saved.pendingTools?.length
    if (pending && (!localFileCalls(saved, record) || !rebooted && !missingProcess(saved.hostPid)))
      return keep('存在未结工具调用，需等待终态回执。')
    if (!rebooted && startupPending(store, id)) return keep('启动后未能持久化运行时进程身份。')
    const thisHost = saved.hostPid === process.pid && saved.host === resourceHost(store)
    if (!rebooted && (saved.state === 'active' || !thisHost) && !missingProcess(saved.hostPid))
      return keep('原宿主未确认退出。')
    const external = store.keys(operationKey(id)).map(key => store.get<External>(key))
    if (external.some(op => !op || op.host !== host || op.id !== id || !op.terminal ||
      !['completed', 'failed', 'cancelled', 'exited'].includes(op.terminal))) return keep('容器、设备或远程操作尚未取得对应实例的终态回执。')
    const stamp = saved.reservation
    const reserved = !!stamp && stamp.host === saved.host && stamp.pid === saved.hostPid && stamp.id === id &&
      !record && !pending && !external.length && neverEntered(store, id) && missingProcess(saved.hostPid)
    if (!reserved && saved.environment === 'docker' && saved.mode !== 'host' && !external.some(op => op?.identity.kind === 'docker'))
      return keep('缺少对应容器实例、挂载与执行组退出凭据。')
    if (saved.environment && !['local', 'conda', 'docker'].includes(saved.environment)) return keep('未知执行环境缺少退出凭据。')
    if (assignmentId) {
      const ticket = ticketId && store.tickets.get(ticketId)
      const attempt = ticket && ticket.assignments.find(a => a.id === assignmentId)
      if (attempt && (attempt.native?.late_receipt || attempt.native?.requests?.some(request => request.state === 'pending')))
        return keep('工作项仍有未结审批或迟到回执。')
      if (store.get('native-peer-pending:' + assignmentId) || unsettledAssignments(store).has(assignmentId))
        return keep('答疑或委派子运行仍未结束。')
      const recovery = store.get<{ audit?: { pending?: number } }>('native-recovery:' + assignmentId)
      if (recovery?.audit?.pending) return keep('工具审计仍有未结操作。')
    }
    if (record && (record.id !== id || record.host !== host || !record.actors.length))
      return keep('运行进程与占用代次不一致。')
    for (const actor of record?.actors ?? []) {
      if (actor.ownerKey) {
        const owner = store.get<{ instance?: string; pid?: number }>(actor.ownerKey)
        if (owner && (owner.instance !== actor.instance || owner.pid !== actor.pid)) return keep('会话归属与执行实例不一致。')
      }
      if (rebooted) continue
      const blocked = !actor.pid && saved.environment === 'docker' ? undefined : processConflict(actor.pid, actor.birth)
      if (blocked) return keep(blocked)
      if (actor.wrapper !== actor.pid) {
        const wrapper = processConflict(actor.wrapper, actor.wrapperBirth)
        if (wrapper) return keep(wrapper)
      }
      if (!actorDrained(store, actor)) return keep('未核实运行时全部子进程已经退出。')
    }
    if (pending) return release('已核实本机文件工具的写入者全部退出。原操作结果未知，请核对文件，不自动重试。')
    if (reserved) return release('已核对原宿主退出，预留尚未进入执行阶段。')
    if (rebooted) return release('已核对系统重启，原本机执行已退出。')
    if (record) return release('已核对执行进程、子进程和工具终态。')
    if (saved.mode === 'host' && missingProcess(saved.hostPid)) return release('仅宿主执行的文件操作已随原宿主结束。')
    return undefined
  } catch { return keep('退出复核暂不可用，保留保护并等待下次核查。') }
}
