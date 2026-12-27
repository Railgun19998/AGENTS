/** Keep the existing snapshot format and recovery fences for past Codex child processes. */
import type { Store } from '../app/store.ts'
import type { RuntimeId } from './model.ts'
import { NativeExitUnconfirmed } from './runtime-pool.ts'

export interface DelegationPolicy {
  version: 1; enabled: boolean; max_children: number; max_depth: 1; read_only: true; reason?: string
}

/** Built from the host's scene and adapter contract, never from role names or model/user wording. */
export function delegationPolicy(runtime: RuntimeId, eligible: boolean): DelegationPolicy {
  const reason = runtime === 'codex_app_server' ? '已移除 AGENTS 为 Codex 提供的子 Agent 派发工具'
    : !eligible ? '本轮没有可委派的项目调查权限'
    : process.env.CLUSTER_NATIVE_DELEGATION === '0' ? '已关闭原生委派'
    : process.env.CLUSTER_INVESTIGATION_TOOLS === '0' ? '已关闭子运行所需的受管调查工具'
    : runtime === 'claude_cli' ? '未接入单个子任务的权限继承、配额和停止回执'
    : runtime === 'antigravity_cli' ? '当前 AGY 接口无法核验派生前配额和退出'
    : runtime === 'dsh' ? '当前 DSH 工具集未接入可独立停止的子会话'
    : '该模型接口只提供函数工具，没有原生子会话'
  return { version: 1, enabled: false, max_depth: 1, read_only: true, max_children: 0, reason }
}

interface Lease { assignment_id?: string }
const prefix = 'cluster-native-child-lease:'

/** A persisted slot survives an unclean host exit. Absence from a new process's maps is not a stop receipt. */
export function assertDelegationSettled(store: Store, scope: string) {
  if (store.db.prepare("SELECT 1 FROM kv WHERE key GLOB 'cluster-native-child-lease:*' AND value ->> '$.scope_id'=?").get(scope))
    throw new NativeExitUnconfirmed()
}
export function unsettledAssignments(store: Store) {
  return new Set(store.keys(prefix).flatMap(key => store.get<Lease>(key)?.assignment_id ?? []))
}
