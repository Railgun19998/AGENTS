/** One host-owned local Git operation. No worker, shell or general-purpose Git access. */
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import type { NativeSession } from '../executor/adapters/native-session.ts'
import { actionTool, type Call } from './communication.ts'
import { canonical, fileObjectId } from './file-storage.ts'
import { ClusterError, type RuntimeId } from './model.ts'
import { approvalDecision } from './operation-scope.ts'
import { operation } from './operation-ledger.ts'
import { exposedName, PROJECT_GIT } from './tool-names.ts'
import { projectWorktreeSetup } from './workspace-git.ts'
import type { PermissionMode } from './workflow-permissions.ts'

const schema = z.object({ action: z.literal(PROJECT_GIT), operation: z.enum(['status', 'enable']) }).strict()
const description = 'status 只读查询当前项目的 Git 和 Worktree 状态。enable 在本地按需建仓、为空仓建立空提交并启用或复用 Worktree。保留用户文件和暂存区，不推送。'
export type ReviewGit = (params: Record<string, unknown>, validate: () => void) => Promise<'approve' | 'reject'>

export function masterGit(store: Store, session: NativeSession | undefined, context: {
  owner: string; project_id?: string; id: string; permission_mode?: PermissionMode
}, input: string, runtime: RuntimeId, signal: AbortSignal, review: ReviewGit, valid: () => void) {
  const id = context.project_id, owner = context.owner
  if (!id || !session?.read_only || !session.assertWork || session.formal_worker || session.peer_answer ||
      session.isolated_workspace || session.environment?.kind === 'docker' || store.path === ':memory:' ||
      process.env.CLUSTER_HOST_TOOLS === '0') return
  const project = store.cluster.projects.get(id)
  if (project?.owner !== owner || project.deleted_at || !project.working_directory || project.environment?.kind === 'docker' ||
      canonical(project.working_directory) !== canonical(session.directory)) return
  const root = project.working_directory, object = fileObjectId(root)
  const mode = context.permission_mode
  const check = () => {
    signal.throwIfAborted()
    valid()
    session.assertWork!()
    const current = store.cluster.projects.get(id)
    if (!current || current.deleted_at || current.owner !== owner || current.version !== project.version ||
        current.working_directory !== root || current.permission_version !== project.permission_version ||
        current.permission_mode !== project.permission_mode ||
        current.environment?.kind === 'docker' || fileObjectId(root) !== object || process.env.CLUSTER_HOST_TOOLS === '0')
      throw new ClusterError(409, 'workspace_git_scope', '当前项目或项目权限已改变。')
  }
  const invoke = async (value: unknown, call: Call): Promise<Record<string, unknown>> => {
    const request = schema.parse(value)
    try {
      check()
      const setup = projectWorktreeSetup(store, id, owner)
      if (request.operation === 'status' || setup.status.worktree_enabled)
        return { state: 'completed', ...setup.status }
      if (setup.status.blocked) return { state: 'failed', ...setup.status, reason: setup.status.blocked }
      const preview = setup.preview()
      const decision = approvalDecision(mode, setup.external ? 'external' : 'project')
      return await operation(store, { scope: 'project-git:' + context.id, actor: owner, input,
        action: PROJECT_GIT, args: { id, basis: preview.basis, mode }, call_id: call.id }, async () => {
        if (decision === 'ask' && await review({ tool: PROJECT_GIT, ...preview }, check) !== 'approve')
          return { state: 'failed', code: 'owner_rejected', reason: '项目所有者拒绝了本次 Git 操作。' }
        check()
        const key = 'controller:' + input + ':' + preview.basis
        let result
        try { result = setup.enable(key, preview.basis, check) }
        catch (error) {
          const receipt = setup.interrupted(key)
          if (receipt) return receipt
          throw error
        }
        return { state: 'completed', ...result, decision_source: decision === 'ask' ? 'owner' : mode,
          initialized: setup.status.repository === 'absent', empty_commit: !setup.status.head,
          message: 'Git Worktree 已启用。新计划并发写入时由宿主创建工作树，原审批和任务状态保持不变。' }
      })
    } catch (error) {
      return error instanceof ClusterError ? { state: 'failed', code: error.code, reason: error.message }
        : { state: 'unknown', code: 'git_unconfirmed', reason: 'Git 操作结果无法确认。请先核对项目状态，勿自动重试。' }
    }
  }
  const tool = actionTool(schema, description, invoke)
  const capability = (native: boolean) => {
    const name = native ? exposedName(runtime, tool) : PROJECT_GIT
    return { project_git_capability: { tool_name: name, instruction: (native ? '使用 ' + name : '按本轮 Schema 提交 action=' + name) +
      '，参数 operation 选 status 或 enable。' + description +
      '用户明确要求启用时调用 enable。用户已要求开展开发且新计划可并行执行开发或验收时，先查询 status，尚未启用则在提交计划前调用 enable。单步或串行编辑无需启用。禁止建仓、仅讨论、只读或用户未授权时不启用。只认宿主回执，启用失败不得回退到文件副本或并发写入原目录。不能用它更改既有任务授权或自动恢复。' } }
  }
  return { schema, tool, capability, invoke }
}
