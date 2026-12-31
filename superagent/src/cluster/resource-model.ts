/** Owner-visible projection only. Lease evidence, physical paths and callbacks stay in the host. */
import { independentVerification, isApiRuntime, privateWorkspaceAccess, retiredWorkspaceAccess, workspaceInputLabel, writePaths, type ExecutionScope, type PlanStep, type RuntimeId } from './model.ts'

/** Native verification uses a writable scratch directory even without a report path. */
export function needsWorkspace(steps: readonly PlanStep[], readOnly: boolean) {
  return !readOnly && steps.some(step => independentVerification(step) || writePaths(step).length > 0)
}

/** A project task with parallel stages needs independent checkouts, including concurrent verification.
 * A high worker limit alone does not make a chain of dependencies parallel. */
export function requiresWorktree(steps: readonly PlanStep[], maxWorkers: number, readOnly = false) {
  if (maxWorkers <= 1 || steps.length < 2 || !needsWorkspace(steps, readOnly)) return false
  const byId = new Map(steps.map(s => [s.id, s]))
  const ancestors = new Map<string, Set<string>>()
  function before(step: PlanStep) {
    const known = ancestors.get(step.id)
    if (known) return known
    const seen = new Set<string>(), stack = [...step.depends_on]
    while (stack.length) {
      const id = stack.pop()!
      if (seen.has(id)) continue
      seen.add(id)
      stack.push(...byId.get(id)?.depends_on ?? [])
    }
    ancestors.set(step.id, seen)
    return seen
  }
  return steps.some((step, i) => steps.slice(i + 1).some(other =>
    !before(step).has(other.id) && !before(other).has(step.id)))
}

export interface ResourceRow {
  id: string
  project_id?: string
  task_id?: string
  conversation_id?: string
  ticket_id?: string
  agent?: string
  state: 'active' | 'waiting' | 'review' | 'released'
  /** Occupancy, wait or confirmed release time in epoch milliseconds. */
  since: number
  resources: { kind: 'file' | 'directory' | 'exclusive' | 'scope'; name: string; mode: 'write' | 'stable' | 'exclusive' }[]
  reason: string
  last_check?: string
  next_check?: string
  /** Only IDs in the same authorized view. Do not send foreign owner IDs. */
  blockers?: string[]
  blocker_labels?: string[]
  can_cancel?: boolean
  can_review?: boolean
}

export const DIRECT_LOCATION = '项目原目录，修改立即生效，取消不会自动回滚'
export const GIT_LOCATION = 'Git Worktree 独立工作树，宿主合并并经独立验收后写回授权范围内的变更'

/** Never infer new behavior for an older approval from the current project settings. */
export function executionLocation(scope: ExecutionScope, steps?: readonly PlanStep[]) {
  if (retiredWorkspaceAccess(scope)) return (scope.workspace_access === 'worktree' ?
    '历史 Git 工作树' : '历史隔离文件副本') + '，授权已失效，请重新审阅计划和执行范围'
  if (scope.workspace_access === 'direct') {
    const readOnly = scope.tools.includes('native-read-only')
    return steps && !steps.some(step => writePaths(step, readOnly).length) ? '项目原目录，只读核对成果' : DIRECT_LOCATION
  }
  if (privateWorkspaceAccess(scope)) return GIT_LOCATION
}

export function executionInputs(scope: ExecutionScope) {
  if (!scope.workspace_git_native) return workspaceInputLabel(scope.workspace_inputs)
  const extra = scope.workspace_inputs?.filter(path => path !== '.')
  return ['Git 已跟踪文件', ...(extra?.length ? ['额外输入', ...extra] : [])].join('\n')
}

/** The reservation can be broader than the grant. It never expands authorizations. */
export function resourceScope(step: PlanStep, runtime: RuntimeId, readOnly: boolean, worktree = false, direct = false) {
  const planned = writePaths(step, readOnly)
  if ((direct || worktree) && !readOnly && independentVerification(step)) return { planned, actual: planned,
    reason: '只读核对' + (direct ? '项目原目录' : '集成工作树') + '中的成果，仅在验收临时目录构建和测试。' }
  if (!planned.length) return { planned, actual: [], reason: '项目只读，稳定读取按输入申请。' }
  if (direct) return { planned, actual: ['.'],
    reason: '直接编辑原目录，宿主独占项目以防并发写入。仅可修改批准路径，取消不会自动回滚。' }
  if (worktree) return { planned, actual: ['.'],
    reason: '在独立 Git 工作树中开发和构建。超出计划范围的更改会阻止整批写回。' }
  if (runtime === 'dsh' || isApiRuntime(runtime)) return { planned, actual: planned,
    reason: planned.includes('.') ? '计划覆盖整个项目，建议确认能否缩小写入范围。' : '文件工具按批准范围核对，越界写入会被拦截。' }
  const root = planned.includes('.')
  const actual = root ? ['.'] : planned
  const scope = root ? '计划要求独占整个项目，建议确认能否缩小范围。' : ''
  if (runtime === 'codex_app_server') return { planned, actual, reason: scope +
    (root ? 'Codex 完全访问无法限制在项目内，将被阻止。' :
      'Codex 仅支持已存在的可写目录。单文件、未建目录、容器内子目录或完全访问无法限界，将被阻止。') }
  if (runtime === 'claude_cli') return { planned, actual, reason: scope +
    'Claude 仅支持本机或 Conda 禁网文件工具，逐次核对批准范围。联网、容器或完全访问将被阻止。' }
  return { planned, actual: ['.'], reason: '原生工具无法证实写入边界，保守预留项目范围并阻止启动。' }
}
