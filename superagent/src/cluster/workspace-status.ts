/** Read-only projections. Neither the historical receipts nor the physical leases are edited here. */
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import type { Store } from '../app/store.ts'
import type { Ticket } from '../core/model.ts'
import { exitHoldKey, retiredExitHold, reviewReworkExit, type ExitHold } from '../executor/exit-holds.ts'
import { pathsOverlap, projectFileScope, writePaths } from './file-handoff.ts'
import { canonical, fileObjectId, fingerprint } from './file-storage.ts'
import { checkedDirectory, workspacePath, type WorkspaceEntry } from './workspace-files.ts'
import type { Conflict } from './workspace-merge.ts'
import { integrationHead, pendingConflicts } from './workspace-integration.ts'
import type { ExecutionEnvelope, ExitStatus, IntegrationStatus, TaskGroup, TaskGroupDetail } from './model.ts'

const unknown = (reason: string): ExitStatus => ({
  code: 'native_exit_unknown', reason, protected: true, can_resume: false, revision: false,
})

/** A confirmed exit is only a fact about its own writer. Check *all* relevant holds
 * before offering a revision, including an independent writer on the same object. */
export function exitStatus(store: Store, ticket: Ticket, envelope: ExecutionEnvelope): ExitStatus | undefined {
  const link = ticket.cluster, keys = store.keys(exitHoldKey)
  if (!keys.length || !link) return
  const group = store.cluster.groups.get(link.taskGroupId)
  const step = link.supplement?.step ?? store.cluster.plans.get(group?.plan_id!)?.steps.find(s => s.id === link.stepId)
  if (!step) return unknown('无法核对原生操作的退出范围。')
  const paths = [...writePaths(step, envelope.tools.includes('native-read-only')),
    ...step.input_files?.map(f => f.path) ?? []].map(p => projectFileScope(envelope.working_directory, p))
  let result: ExitStatus | undefined
  for (const key of keys) {
    const hold = store.get<ExitHold>(key)!
    const resource = step.exclusive_resources?.find(name => hold.resources.includes(name))
    const own = ticket.id === hold.ticket
    if (!own && !resource && !paths.some(path => hold.paths.some(other => pathsOverlap(path, other)))) continue
    const assignment = key.slice(exitHoldKey.length)
    if (!retiredExitHold(store, hold, assignment, link.taskGroupId)) {
      const old = store.tickets.get(hold.ticket)?.cluster
      if (!old && !hold.detached)
        return unknown('旧项目已删除，缺少原始进程或子运行凭据，无法安全解除该范围占用。请从删除前的备份核实，或改用不冲突的工作范围。')
      const source = old && store.cluster.groups.get(old.taskGroupId)
      const origin = source && group && source.owner === group.owner && source.project_id === group.project_id
        ? '任务 ' + source.id.slice(0, 8) + ' 的工作项 ' + old!.stepId : '旧任务'
      return unknown(origin + '仍保留' + (resource ? '独占资源' : '文件范围') + '占用，尚未确认退出。请核对旧会话、子运行和文件后再尝试恢复。')
    }
    if (!own) continue
    const review = group && !group.pending_revision && !['queued', 'running'].includes(group.planning?.state ?? '') &&
      ticket.assignments.at(-1)?.id === assignment && reviewReworkExit(store, ticket, envelope)
    result = review ? {
      code: 'exit_review_required', protected: false, can_resume: false, revision: true,
      pending: review.pending, unknown: review.unknown,
      reason: '旧进程已退出，文件和独占资源的占用已自动解除。此工作项仍暂停，原会话不能恢复。请仅修订工作项 ' +
        step.id + '，明确选择新建会话（session=new）。核对已有文件和未确认的操作后，在工作台确认修订。',
    } : {
      code: 'exit_released', protected: false, can_resume: false, revision: false,
      reason: '旧进程已退出，文件和独占资源的占用已自动解除。原工作项仍暂停，请核对历史操作及执行授权。',
    }
  }
  return result
}

const conflictLabels: Record<string, string> = {
  overlap: '同一位置有不同修改', binary: '二进制内容不一致', 'delete-edit': '删除和编辑冲突',
  identity: '对象身份已变更', unauthorized: '超出批准范围', rename: '移动目标或来源不明确',
  type: '对象类型不同', added: '同名新增内容不同', drift: '原件或依赖已变更',
}
const states = new Set(['building', 'conflict', 'frozen', 'failed', 'verified', 'publishing', 'review', 'published'])

function unchanged(root: string, name: string, prior: WorkspaceEntry | null) {
  const path = projectFileScope(root, name)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat || !prior) return !stat && prior === null
  if (fileObjectId(path) !== prior.objectId || (stat.mode & 0o777) !== prior.mode) return false
  return prior.kind === 'directory' ? stat.isDirectory() : stat.isFile() && stat.size === prior.bytes &&
    fingerprint(path).sha256 === prior.sha256 && fileObjectId(path) === prior.objectId
}

/** Check the compared objects and both ends of each participating change.
 * Never expose private checkout locations or endpoint inventories to the UI. */
function currentConflict(store: Store, task: TaskGroup, targetId: string, authorization: string, conflicts: Conflict[]) {
  try {
    const project = store.cluster.projects.get(task.project_id!)
    if (!project?.working_directory || project.deleted_at || project.owner !== task.owner || !conflicts.length) return false
    const lookup = store.db.prepare(`SELECT value ->> '$.directory' directory, value ->> '$.directoryId' directoryId,
        value ->> '$.root' root, value ->> '$.rootId' rootId FROM kv WHERE key=? AND value ->> '$.id'=?
        AND value ->> '$.state'=? AND value ->> '$.authorization'=? AND value ->> '$.projectId'=? AND value ->> '$.owner'=?`)
    const workspace = (id: string, state: 'conflict' | 'frozen' = 'conflict') => {
      const row = lookup.get('workspace:' + id, id, state, authorization, task.project_id!, task.owner)
      if (!row?.directoryId || !row.rootId) throw Error('missing_workspace')
      checkedDirectory(String(row.directory), String(row.directoryId))
      return { directory: String(row.directory), root: String(row.root), rootId: String(row.rootId) }
    }
    const target = workspace(targetId)
    if (canonical(project.working_directory) !== canonical(target.root)) return false
    checkedDirectory(target.root, target.rootId)
    const source = conflicts[0]!.source, proposed = workspace(source)
    const endpoints = conflicts[0]!.endpoints
    // A legacy rename without its destinations cannot be confirmed safely.
    if (!endpoints?.length && conflicts.some(c => c.reason === 'rename')) return false
    const sources = new Map([[source, proposed]])
    const checked = new Set<string>()
    const head = integrationHead(store, task.id)
    const compared = new Set(endpoints?.map(e => e.source))
    if (head && head.grantId === task.grant_id && head.sources.some(s => !compared.has(s.id) &&
      s.paths.some(p => conflicts.some(c => pathsOverlap(projectFileScope(target.root, p), projectFileScope(target.root, c.path)))))) return false
    for (const item of endpoints ?? []) {
      if (item.path === '.' || workspacePath(item.path) !== item.path) return false
      // Earlier contributions are frozen. Only the last one is in conflict.
      if (!sources.has(item.source)) sources.set(item.source, workspace(item.source, 'frozen'))
      if (!unchanged(sources.get(item.source)!.directory, item.path, item.proposed)) return false
      if (!checked.has(item.path)) {
        if (!unchanged(target.root, item.path, item.original) ||
            !unchanged(target.directory, item.path, item.target)) return false
        checked.add(item.path)
      }
    }
    // Retain the observations made inside the merge, before the batch was sealed.
    return conflicts.every(c => c.source === source && c.path !== '.' && workspacePath(c.path) === c.path &&
      unchanged(target.root, c.path, c.observed.original) && unchanged(proposed.directory, c.path, c.observed.proposed) &&
      unchanged(target.directory, c.path, c.observed.target))
  } catch { return false }
}

/** Only host-written reason codes and safe relative names leave protected storage. */
export function retentionStatus(store: Store, task: TaskGroup): TaskGroupDetail['workspace_retention'] {
  if (!task.project_id || task.deleted_at) return
  const reasons: Record<string,string> = {
    changed: '交卷后有未采纳的修改或对象替换，请核对差异。',
    unpublished: '工作区含未写回的文件或对象替换，已保留供核对。',
    unverified: '目录身份或内容无法核实，请核对原工作区。',
    pending: '工具、审批或退出记录尚未核实。',
    report: '报告或本次授权尚未核实。',
    referenced: '答疑或后续操作仍在使用此工作区。',
    stopped: '成员已停止，交接或恢复尚未确认。',
    uncertain: '执行或退出结果未知，等待核对。',
    recycling: '清理尚未结束，已保留剩余内容。',
  }
  const rows = store.db.prepare(`SELECT value ->> '$.id' id, coalesce(value ->> '$.retention.reason',
      CASE WHEN json_array_length(value,'$.refs') > 0 THEN 'referenced' ELSE value ->> '$.state' END) reason,
      value -> '$.retention.paths' paths FROM kv WHERE key GLOB 'workspace:*'
      AND value ->> '$.state' != 'recycled'
      AND (value ->> '$.state' IN ('uncertain','stopped','recycling') OR json_array_length(value,'$.refs') > 0)
      AND value ->> '$.taskId'=? AND value ->> '$.projectId'=? AND value ->> '$.owner'=?`)
    .all(task.id, task.project_id, task.owner)
  const retained = rows.map(row => {
    const names = JSON.parse(String(row.paths ?? '[]')) as string[]
    const paths = names.slice(0, 32).map(name => {
      try { return workspacePath(name) } catch { return '受保护路径' }
    })
    const reason = String(row.reason)
    return { id: String(row.id), reason: Object.hasOwn(reasons,reason) ? reasons[reason]! : '需要核对。', paths, count: names.length }
  })
  return retained.length ? retained : undefined
}

/** Do not return baseline inventories, private paths, arbitrary error text or authorization tokens. */
export function integrationStatus(store: Store, task: TaskGroup): IntegrationStatus | undefined {
  if (!task.plan_id || !task.grant_id || !task.project_id || task.deleted_at) return
  // Separate the conflict basis from unrelated progress on the usable head.
  const latest = store.get<string>('workspace-latest:' + task.id)
  if (!latest) return
  const plan = store.cluster.plans.get(task.plan_id), grant = store.cluster.grants.get(task.grant_id)
  if (!plan || plan.task_group_id !== task.id || grant?.task_group_id !== task.id || grant.plan_hash !== plan.hash) return
  const lookup = store.db.prepare(`SELECT value ->> '$.state' state, value ->> '$.digest' digest,
    value ->> '$.id' id, value ->> '$.targetId' targetId, value -> '$.conflicts' conflicts FROM kv
    WHERE key=? AND value ->> '$.id'=? AND value ->> '$.taskId'=? AND value ->> '$.planHash'=?
      AND value ->> '$.grantId'=? AND value ->> '$.authorization'=? AND value ->> '$.owner'=? AND value ->> '$.projectId'=?`)
  const pending = pendingConflicts(store, task.id, grant.id)
  const records = []
  let stale = false
  const authorized = !grant.revoked_at && !task.paused && !task.draining_assignments?.length &&
    ['waiting_input', 'running', 'verifying'].includes(task.stage)
  const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(
    [task.id, plan.hash, grant.id, authorized, value])).digest('hex')
  const raw: IntegrationStatus['conflicts'] = []
  for (const id of pending.length ? pending : [latest]) {
    const record = lookup.get('workspace-integration:' + id, id, task.id, plan.hash, grant.id, grant.envelope_hash, task.owner, task.project_id)
    if (!record || !states.has(String(record.state)) || pending.length && record.state !== 'conflict') return
    records.push(record)
    const items = JSON.parse(String(record.conflicts ?? '[]'))
    if (record.state !== 'conflict') continue
    if (!Array.isArray(items) || !items.length) return
    const batch = items as Conflict[]
    const valid = batch.every(item => item?.observed && item.source === batch[0]!.source && Object.hasOwn(conflictLabels, item.reason))
    // A move is indivisible. Independent conflicts only depend on their own
    // endpoints and ancestors, even if they arrived in the same submission.
    const move = batch.some(item => item?.reason === 'rename')
    const compare = (entries: Conflict[]) => valid &&
      currentConflict(store, task, String(record.targetId), grant.envelope_hash, entries)
      ? digest([id, record.targetId, record.digest, entries]) : undefined
    const linked = move ? compare(batch) : undefined
    for (const item of batch) {
      let path = '受保护路径'
      try { path = workspacePath(item.path) } catch { /* protected or absolute */ }
      const endpoints = !move && valid && batch[0]!.endpoints?.filter(e => e.path === path ||
        e.path.startsWith(path + '/') || path.startsWith(e.path + '/'))
      const basis = move ? linked : compare([{ ...item, endpoints: endpoints || undefined }])
      if (!basis) stale = true
      raw.push({ path, reason: Object.hasOwn(conflictLabels, item?.reason) ? conflictLabels[item.reason]! : '需要重新核对',
        ...(authorized && basis && { basis }) })
    }
  }
  const record = records[0]!
  const conflicts = raw.slice(0, 32)
  const basis = raw.length === 1 && raw[0]!.basis || digest([records, stale])
  const can_decide = record.state === 'conflict' && (!stale || conflicts.some(c => c.basis)) && !!record.id && !!conflicts.length && authorized &&
    !task.pending_revision && !['queued', 'running'].includes(task.planning?.state ?? '')
  return { state: record.state as IntegrationStatus['state'], basis, conflicts, can_decide, ...(stale && { stale }),
    count: raw.length,
    ...(records.length === 1 && typeof record.digest === 'string' && /^(sha256:)?[a-f0-9]{64}$/.test(record.digest) && { digest: record.digest }) }
}
