/** Explicit owner-selected project identities, stored in the original Store/KV. No model work. */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { win32 } from 'node:path'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { KV } from '../kv.ts'
import { digest } from './engine.ts'
import { purgeProjectMemory } from './project-memory.ts'
import { ClusterError, type CommandIdentity, type TaskProject, type ProjectFolders } from './model.ts'
import { allowsProjectChildren, documentsDirectory, localFolderPath, projectDirectory } from './paths.ts'
import { ProjectEnvironmentSchema } from './project-environment.ts'
import { PermissionModeSchema } from './workflow-permissions.ts'
import { purgeMeetings } from './meetings.ts'
import { purgeConversations } from './conversations.ts'
import { purgeVisuals } from './visuals.ts'
import { purgeFileChanges } from './file-changes.ts'
import { purgeTurnRecords } from './store.ts'
import { runtimePool } from './runtime-pool.ts'
import { detachProjectHolds } from '../executor/exit-holds.ts'
import { TaskDelivery } from './delivery.ts'
import type { WriteReservation } from './delivery-model.ts'

function existingFolder(requested: string): string {
  if (!localFolderPath(requested)) throw new ClusterError(400, 'invalid_directory', '请输入此电脑上的绝对文件夹路径。')
  try {
    const path = realpathSync.native(requested)
    if (!localFolderPath(path) || !statSync(path).isDirectory()) throw new Error()
    return path
  } catch { throw new ClusterError(400, 'directory_unavailable', '文件夹不存在或无法访问，请选择其他位置。') }
}

/** Browse one folder at a time; selecting it never creates, scans recursively or modifies files. */
export function projectFolders(value?: string): ProjectFolders {
  if (value === 'computer') return { path: 'computer', selectable: false, creatable: false, directories: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
    .map(letter => ({ name: `${letter}:`, path: `${letter}:\\` })).filter(item => existsSync(item.path)) }
  if (value === undefined) {
    try { return projectFolders(documentsDirectory()) }
    catch { return projectFolders(homedir()) }
  }
  const path = existingFolder(value), parent = win32.dirname(path)
  try {
    return { path, parent: parent === path ? 'computer' : parent, selectable: projectDirectory(path), creatable: allowsProjectChildren(path),
      directories: readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.isSymbolicLink())
        .map(entry => ({ name: entry.name, path: win32.join(path, entry.name) })).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')) }
  } catch { throw new ClusterError(400, 'directory_unavailable', '文件夹不存在或无法访问，请选择其他位置。') }
}

function existingProjectDirectory(value: string): string {
  if (!projectDirectory(value)) throw new ClusterError(400, 'invalid_project_directory', '请选择具体项目文件夹，不能使用磁盘根、个人目录根或 AppData。')
  try {
    const path = realpathSync.native(value)
    if (!statSync(path).isDirectory() || !projectDirectory(path)) throw new Error()
    return path
  } catch { throw new ClusterError(400, 'directory_unavailable', '项目文件夹不存在或无法访问，请重新选择。') }
}

/** Owner-only project catalog and durable create receipts, without model-generated content. */
export class TaskProjects {
  constructor(private readonly store: Store, private readonly hasActiveTurn?: (projectId: string) => boolean) {}
  list(actor: string, includeDeleted = false): TaskProject[] { return this.store.cluster.projects.list().filter(project => project.owner === actor && (includeDeleted || !project.deleted_at)) }
  /** Only an explicit request may add one new child to the currently browsed directory. */
  createFolder(input: unknown, identity: CommandIdentity): ProjectFolders {
    if (!identity.actor || !identity.idempotency_key || identity.idempotency_key.length > 200) throw new ClusterError(400, 'idempotency_key_required', '请提供有效的 Idempotency-Key。')
    const request = z.object({ parent: z.string().min(1).max(1024), name: z.string() }).strict().parse(input)
    const { name, parent } = request
    if (!name.trim() || name.length > 255 || /[<>:"/\\|?*\x00-\x1f]|[.\s]$/.test(name)
      || /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name))
      throw new ClusterError(400, 'invalid_folder_name', '请输入有效的文件夹名称，不能使用路径、保留名称或以空格、句点结尾。')
    const directory = existingFolder(parent)
    if (directory.toLowerCase() !== win32.resolve(parent).toLowerCase())
      throw new ClusterError(400, 'directory_changed', '文件夹位置已变化，请重新打开后再创建。')
    const path = win32.join(directory, name)
    if (path.length > 1024 || !projectDirectory(path)) throw new ClusterError(400, 'invalid_project_directory', '此位置无法创建项目文件夹，请选择其他位置。')
    const key = 'cluster-project-command:' + JSON.stringify([identity.actor, identity.idempotency_key])
    const hash = digest({ operation: 'create-folder', request }), receipt = this.store.get<{ hash: string }>(key)
    if (receipt && receipt.hash !== hash) throw new ClusterError(409, 'idempotency_conflict', '此幂等键已用于其他项目请求。')
    if (!receipt) {
      try { mkdirSync(path) }
      catch (failure) {
        if ((failure as NodeJS.ErrnoException).code === 'EEXIST') throw new ClusterError(409, 'folder_exists', '此位置已有同名文件或文件夹，请换个名称。')
        throw new ClusterError(400, 'folder_creation_failed', '无法创建文件夹，请检查写入权限或选择其他位置。')
      }
      this.store.set(key, { hash })
    }
    return projectFolders(path)
  }
  /** Version this separately so a settings change cannot invalidate a running project's directory binding. */
  savePermission(id: string, input: unknown, identity: CommandIdentity): TaskProject {
    const request = z.object({ expected_version: z.number().int().nonnegative(), permission_mode: PermissionModeSchema }).strict().parse(input)
    if (!identity.actor || !identity.idempotency_key || identity.idempotency_key.length > 200)
      throw new ClusterError(400, 'idempotency_key_required', '请提供有效的 Idempotency-Key。')
    return this.store.atomic(() => {
      const key = 'cluster-project-command:' + JSON.stringify([identity.actor, identity.idempotency_key])
      const hash = digest({ operation: 'permission', id, request })
      const project = this.store.cluster.projects.get(id)
      if (!project || project.owner !== identity.actor || project.deleted_at)
        throw new ClusterError(403, 'project_scope', '项目不存在、已删除或无权修改。')
      const receipt = this.store.get<{ hash: string; result: TaskProject }>(key)
      if (receipt) {
        if (receipt.hash !== hash) throw new ClusterError(409, 'idempotency_conflict', '此幂等键已用于其他项目请求。')
        return receipt.result
      }
      if ((project.permission_version ?? 0) !== request.expected_version)
        throw new ClusterError(409, 'version_conflict', '项目操作权限已变化，请刷新后确认。')
      const result = { ...project, permission_mode: request.permission_mode, permission_version: request.expected_version + 1 }
      this.store.cluster.projects.save(result)
      this.store.set(key, { hash, result })
      return result
    })
  }
  /** Change future execution defaults without mutating any existing approved envelope. */
  saveEnvironment(id: string, input: unknown, identity: CommandIdentity): TaskProject {
    const request = z.object({ expected_version: z.number().int().positive(), environment: ProjectEnvironmentSchema }).strict().parse(input)
    if (!identity.actor || !identity.idempotency_key || identity.idempotency_key.length > 200) throw new ClusterError(400, 'idempotency_key_required', '请提供有效的 Idempotency-Key。')
    return this.store.atomic(() => {
      const key = 'cluster-project-command:' + JSON.stringify([identity.actor, identity.idempotency_key]), hash = digest({ operation: 'environment', id, request })
      const receipt = this.store.get<{ hash: string; result: TaskProject }>(key)
      if (receipt) {
        if (receipt.hash !== hash) throw new ClusterError(409, 'idempotency_conflict', '此幂等键已用于其他项目请求。')
        return receipt.result
      }
      const project = this.store.cluster.projects.get(id)
      if (!project || project.owner !== identity.actor || project.deleted_at) throw new ClusterError(403, 'project_scope', '项目不存在、已删除或无权修改。')
      if ((project.version ?? 1) !== request.expected_version) throw new ClusterError(409, 'version_conflict', '项目版本已变化，请刷新。')
      const result = { ...project, environment: request.environment, version: request.expected_version + 1 }
      this.store.cluster.projects.save(result); this.store.set(key, { hash, result }); return result
    })
  }
  create(input: unknown, identity: CommandIdentity): TaskProject {
    const request = z.object({ name: z.string().trim().min(1).max(160), working_directory: z.string().trim().min(1).max(1024).optional() }).strict().parse(input)
    if (!identity.actor || !identity.idempotency_key || identity.idempotency_key.length > 200) throw new ClusterError(400, 'idempotency_key_required', '请提供有效的 Idempotency-Key。')
    return this.store.atomic(() => {
      const key = 'cluster-project-command:' + JSON.stringify([identity.actor, identity.idempotency_key]), hash = digest(request)
      const receipt = this.store.get<{ hash: string; result: TaskProject }>(key)
      if (receipt) {
        if (receipt.hash !== hash) throw new ClusterError(409, 'idempotency_conflict', '此幂等键已用于其他项目请求。')
        return receipt.result
      }
      if (this.list(identity.actor).some(project => project.name === request.name)) throw new ClusterError(409, 'project_exists', '已有同名项目，请选择该项目。')
      const result: TaskProject = { id: randomUUID(), name: request.name, owner: identity.actor, created_at: new Date().toISOString(), version: 1,
        ...(request.working_directory ? { working_directory: existingProjectDirectory(request.working_directory) } : {}) }
      this.store.cluster.projects.add(result); this.store.set(key, { hash, result })
      return result
    })
  }
  /** Remove the workspace from navigation while keeping task identity, memory and citations intact. */
  remove(id: string, input: unknown, identity: CommandIdentity): { deleted: string } {
    const request = z.object({ expected_version: z.number().int().positive() }).strict().parse(input)
    if (!identity.actor || !identity.idempotency_key || identity.idempotency_key.length > 200) throw new ClusterError(400, 'idempotency_key_required', '请提供有效的 Idempotency-Key。')
    return this.store.atomic(() => {
      const key = 'cluster-project-command:' + JSON.stringify([identity.actor, identity.idempotency_key]), hash = digest({ operation: 'delete', id, request })
      const receipt = this.store.get<{ hash: string; result: { deleted: string } }>(key)
      if (receipt) {
        if (receipt.hash !== hash) throw new ClusterError(409, 'idempotency_conflict', '此幂等键已用于其他项目请求。')
        return receipt.result
      }
      const project = this.store.cluster.projects.get(id)
      if (!project) throw new ClusterError(404, 'project_not_found', '项目不存在。')
      if (project.owner !== identity.actor) throw new ClusterError(403, 'project_scope', '无权删除此项目。')
      if ((project.version ?? 1) !== request.expected_version) throw new ClusterError(409, 'version_conflict', '项目版本已变化，请刷新。')
      if (!project.deleted_at) this.store.cluster.projects.save({ ...project, version: request.expected_version + 1, deleted_at: new Date().toISOString() })
      const result = { deleted: id }; this.store.set(key, { hash, result })
      return result
    })
  }
  /** Restore the existing identity so its history, environment and directory stay attached. */
  restore(id: string, input: unknown, identity: CommandIdentity): TaskProject {
    const request = z.object({ expected_version: z.number().int().positive(), name: z.string().trim().min(1).max(160).optional() }).strict().parse(input)
    if (!identity.actor || !identity.idempotency_key || identity.idempotency_key.length > 200) throw new ClusterError(400, 'idempotency_key_required', '请提供有效的 Idempotency-Key。')
    return this.store.atomic(() => {
      const key = 'cluster-project-command:' + JSON.stringify([identity.actor, identity.idempotency_key]), hash = digest({ operation: 'restore', id, request })
      const receipt = this.store.get<{ hash: string; result: TaskProject }>(key)
      if (receipt) {
        if (receipt.hash !== hash) throw new ClusterError(409, 'idempotency_conflict', '此幂等键已用于其他项目请求。')
        return receipt.result
      }
      const project = this.store.cluster.projects.get(id)
      if (!project) throw new ClusterError(404, 'project_not_found', '项目不存在或已被彻底删除。')
      if (project.owner !== identity.actor) throw new ClusterError(403, 'project_scope', '无权恢复此项目。')
      if ((project.version ?? 1) !== request.expected_version) throw new ClusterError(409, 'version_conflict', '项目版本已变化，请刷新。')
      if (!project.deleted_at) throw new ClusterError(409, 'project_not_deleted', '项目已在工作空间中。')
      const name = request.name ?? project.name
      if (this.list(identity.actor).some(active => active.name === name))
        throw new ClusterError(409, 'project_exists', '工作空间已有同名项目，请换一个名称恢复。')
      const result = { ...project, name, version: request.expected_version + 1 }
      delete result.deleted_at
      this.store.cluster.projects.save(result)
      this.store.set(key, { hash, result })
      return result
    })
  }
  /** Permanently remove one archived project's owned database records in a single transaction. */
  purge(id: string, input: unknown, identity: CommandIdentity): { purged: string } {
    const request = z.object({ expected_version: z.number().int().positive(), confirm_name: z.string().min(1).max(160) }).strict().parse(input)
    if (!identity.actor || !identity.idempotency_key || identity.idempotency_key.length > 200) throw new ClusterError(400, 'idempotency_key_required', '请提供有效的 Idempotency-Key。')
    return this.store.atomic(() => {
      const key = 'cluster-project-purge-command:' + JSON.stringify([identity.actor, identity.idempotency_key]), hash = digest({ id, request })
      const receipt = this.store.get<{ hash: string; result: { purged: string } }>(key)
      if (receipt) {
        if (receipt.hash !== hash) throw new ClusterError(409, 'idempotency_conflict', '此幂等键已用于其他删除请求。')
        return receipt.result
      }
      const project = this.store.cluster.projects.get(id)
      if (!project) throw new ClusterError(404, 'project_not_found', '项目不存在。')
      if (project.owner !== identity.actor) throw new ClusterError(403, 'project_scope', '无权删除此项目。')
      if (!project.deleted_at) throw new ClusterError(409, 'project_not_deleted', '请先将项目移到已删除项目。')
      if ((project.version ?? 1) !== request.expected_version) throw new ClusterError(409, 'version_conflict', '项目版本已变化，请刷新。')
      if (request.confirm_name !== project.name) throw new ClusterError(400, 'project_confirmation', '请输入完整项目名称确认彻底删除。')
      const groups = this.store.cluster.groups.list().filter(group => group.project_id === id)
      if (groups.some(group => group.owner !== identity.actor)) throw new ClusterError(403, 'project_scope', '项目包含其他所有者的任务，不能删除。')
      const groupIds = new Set(groups.map(group => group.id)), tickets = this.store.tickets.list().filter(ticket => groupIds.has(ticket.cluster?.taskGroupId ?? ''))
      if (this.hasActiveTurn?.(id) || groups.some(group => ['queued', 'running'].includes(group.planning?.state ?? '') || ['running', 'verifying', 'delivering', 'cancelling'].includes(group.stage))
        || tickets.some(ticket => ticket.assignments.some(assignment => assignment.state === 'running' || assignment.state === 'pending'))
        || groups.some(group => this.store.memory.jobs.list(group.id).some(job => job.state === 'running')))
        throw new ClusterError(409, 'project_busy', '项目仍有处理中任务，请结束当前处理后再彻底删除。')
      const db = this.store.db
      // Other projects may have suspended candidates under this project's writer.
      // Recheck them while the original assignment and its evidence are still available.
      const owned = new Set(tickets.map(t => t.id)), touched = new Set<string>()
      for (const key of this.store.keys('cluster-file-edit:')) {
        const edit = this.store.get<WriteReservation>(key)
        if (edit?.ticket_id && owned.has(edit.ticket_id) && !groupIds.has(edit.task_id)) touched.add(edit.task_id)
      }
      for (const task of touched) new TaskDelivery(this.store, () => new Date().toISOString()).refresh(task)
      detachProjectHolds(this.store, tickets)
      purgeMeetings(this.store, id, identity.actor)
      purgeConversations(this.store, id, identity.actor)
      for (const group of groups) {
        this.store.afterCommit(this.store.cluster.attachments.purgeScope(group.id, identity.actor))
        for (const artifact of this.store.cluster.deliveries.get(group.id)?.artifacts ?? []) {
          this.store.delete('cluster-delivery-file:' + artifact.id)
          this.store.delete('cluster-file-edit:' + artifact.id)
        }
        this.store.delete('cluster-delivery:' + group.id)
        purgeVisuals(this.store, group.id)
        purgeFileChanges(this.store, group.id)
        const jobs = this.store.memory.jobs.list(group.id)
        for (const job of jobs) db.prepare("DELETE FROM effect WHERE kind='memory' AND key=?").run(job.id)
        for (const table of ['cluster_memory_entry', 'cluster_memory_summary', 'cluster_memory_job', 'cluster_plan', 'cluster_approval', 'cluster_event'])
          db.prepare(`DELETE FROM ${table} WHERE group_id=?`).run(group.id)
        for (const table of ['cluster_envelope', 'cluster_grant']) db.prepare(`DELETE FROM ${table} WHERE json_extract(value,'$.task_group_id')=?`).run(group.id)
        db.prepare("DELETE FROM cluster_command WHERE json_extract(result,'$.task.id')=?").run(group.id)
        db.prepare('DELETE FROM trigger_thread WHERE thread=? OR id=?').run('local:' + group.id, group.trigger_id)
        db.prepare('DELETE FROM decision WHERE thread=?').run('local:' + group.id)
        db.prepare('DELETE FROM thread WHERE key=?').run('local:' + group.id)
        db.prepare('DELETE FROM disposition WHERE id=?').run(group.trigger_id)
        db.prepare('DELETE FROM trigger WHERE id=?').run(group.trigger_id)
        db.prepare("DELETE FROM effect WHERE kind='assessment' AND json_extract(value,'$.triggerId')=?").run(group.trigger_id)
        db.prepare("DELETE FROM effect WHERE kind='master_message' AND json_extract(value,'$.taskId')=?").run(group.id)
        db.prepare("DELETE FROM effect WHERE kind='communication' AND json_extract(value,'$.taskId')=?").run(group.id)
        this.store.delete('cluster-report-backfill:' + group.id)
        this.store.delete('cluster-memory-candidate:' + group.id)
        purgeTurnRecords(this.store, group.id)
        this.store.afterCommit(() => runtimePool(this.store)?.invalidate(group.id))
        db.prepare('DELETE FROM cluster_task_group WHERE id=?').run(group.id)
      }
      for (const ticket of tickets) {
        const replies = db.prepare("SELECT id FROM outbox WHERE json_extract(value,'$.ticketId')=?").all(ticket.id)
        for (const reply of replies) db.prepare("DELETE FROM effect WHERE kind='reply' AND key=?").run(String(reply.id))
        db.prepare("DELETE FROM outbox WHERE json_extract(value,'$.ticketId')=?").run(ticket.id)
        db.prepare("DELETE FROM effect WHERE kind IN ('launch','delivery','communication') AND json_extract(value,'$.ticketId')=?").run(ticket.id)
        db.prepare("DELETE FROM decision WHERE id=? OR json_extract(value,'$.ticketId')=?").run(ticket.decisionId, ticket.id)
        this.store.delete(KV.sessions.prompts('worker-' + ticket.id))
        for (const attempt of ticket.assignments) {
          this.store.delete('native-peer-receipt:' + attempt.id)
          this.store.delete('peer-budget:' + attempt.id)
        }
        db.prepare('DELETE FROM ticket WHERE id=?').run(ticket.id)
      }
      // Cached command responses also contain originals; remove them so replays cannot expose purged data.
      for (const receiptKey of this.store.keys('cluster-memory-command:')) {
        const value = this.store.get<{ result?: unknown }>(receiptKey)?.result
        const values = Array.isArray(value) ? value : [value]
        if (values.some(item => item && typeof item === 'object' && 'task_group_id' in item && groupIds.has(String(item.task_group_id)))) this.store.delete(receiptKey)
      }
      for (const receiptKey of this.store.keys('cluster-project-command:')) {
        const value = this.store.get<{ result?: { id?: string; deleted?: string } }>(receiptKey)?.result
        if (value?.id === id || value?.deleted === id) this.store.delete(receiptKey)
      }
      this.store.delete('cluster-project:' + id)
      purgeProjectMemory(this.store, id)
      const result = { purged: id }; this.store.set(key, { hash, result })
      return result
    })
  }
}
