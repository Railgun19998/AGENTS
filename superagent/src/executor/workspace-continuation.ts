/** A private tree is part of a native thread's identity, never a replacement for
 * the approved project scope. Only the host's assignment can name that tree. */
import type { Store } from '../app/store.ts'
import type { Assignment } from '../core/model.ts'
import { ClusterError, privateWorkspaceAccess, type ExecutionEnvelope, type NativeRecovery, type PlanStep, type TaskGroup } from '../cluster/model.ts'
import type { FileChangeSummary } from '../cluster/file-changes.ts'
import { checkedDirectory, workspaceDigest } from '../cluster/workspace-files.ts'
import { staleIntegration } from '../cluster/workspace-integration.ts'
import { workspaceManifest, assertWorkspaceDraft, loadWorkspace, resumeWorkspace, type Workspace, type WorkspaceDraft } from '../cluster/workspace-store.ts'
import type { observeTools } from './tool-audit.ts'
import { attemptInput, checkAttempt, type IsolatedAttempt } from './workspace-execution.ts'

const changed = (reason: string) => new ClusterError(409, 'native_binding_changed', reason + '未发送，请核对原报告和文件后决定是否新建会话。')

function answerDigest(w: Workspace) {
  return workspaceDigest(workspaceManifest(w.directory, true, w))
}

function associated(store: Store, group: TaskGroup, approved: ExecutionEnvelope, source: Assignment) {
  const link = source.native?.workspace
  const prior = source.native?.execution && store.cluster.envelopes.get(source.native.execution.envelope_id)
  if (!link || !prior || !privateWorkspaceAccess(prior) || !privateWorkspaceAccess(approved) ||
      prior.workspace_policy !== approved.workspace_policy || prior.task_group_id !== group.id ||
      prior.working_directory !== approved.working_directory)
    throw changed('无法确认原工作区身份。')
  const work = loadWorkspace(store, link.id)
  if (work.key !== source.id || work.taskId !== group.id || work.owner !== group.owner || work.projectId !== group.project_id ||
      work.authorization !== prior.hash || !link.projectRootId || !work.directoryId || !work.parentId || !work.rootId)
    throw changed('原工作区代次、权限或归属已变化。')
  if (['recycling', 'recycled'].includes(work.state)) throw changed('原工作区正在回收或已回收。')
  try {
    checkedDirectory(approved.working_directory, link.projectRootId)
    checkAttempt({ work, actor: '', verifier: false })
  } catch { throw changed('原工作区目录或项目已被移除或替换。') }
  return work
}

export function answerWorkspace(store: Store, group: TaskGroup, approved: ExecutionEnvelope, source: Assignment, full = true) {
  const work = associated(store, group, approved, source)
  if (!work.attempt?.settled || !['frozen', 'stopped', 'delivered'].includes(work.state)) throw changed('原工作区仍有未确认操作。')
  if (!work.inventory || full && answerDigest(work) !== workspaceDigest(work.inventory))
    throw changed('原成员的私有文件或对象身份已变化。')
  return work
}

type DraftReceipt = { draft: WorkspaceDraft; thread: string; turn: string; source: string; envelope_id: string }

/** A complete private inventory may establish an interrupted output even for
 * adapters with no file tool stream. It cannot resolve a pending or opaque tool. */
export function pausedDraft(work: Workspace, draft: WorkspaceDraft, attempt: Assignment,
  audit: NativeRecovery, tools: ReturnType<ReturnType<typeof observeTools>['finish']>, observed: FileChangeSummary | undefined,
  previous?: WorkspaceDraft): DraftReceipt | undefined {
  const native = attempt.native
  if (!draft.count || work.key !== attempt.id || attempt.endedReason !== 'paused' ||
      !native?.thread_id || !native.turn_id || !native.execution || native.requests?.some(r => r.state === 'pending') || native.exit_unknown ||
      attempt.resumeThreadId && native.resumption !== 'confirmed' ||
      native.late_receipt && (native.late_receipt.thread_id !== native.thread_id || native.late_receipt.turn_id !== native.turn_id) ||
      audit.submission !== 'accepted' || !audit.tool_records_complete || tools.denied || tools.audit.pending || tools.audit.unknown ||
      !observed || observed.partial || tools.unsafe && tools.seen) return
  const changed = draft.files.filter(file => !previous?.files.some(old => old.path === file.path &&
    old.identity === file.identity && old.object_id === file.object_id && old.sha256 === file.sha256))
  if (observed.files.some(f => !(f.kind === 'deleted' ? draft.removed : draft.files).some(entry => entry.path === f.path))) return
  if (tools.seen && (draft.removed.some(file => !previous?.removed.some(old => old.path === file.path) && !tools.removed?.has(file.path)) ||
      draft.directories.some(dir => !previous?.directories.includes(dir) && !changed.some(file => file.path.startsWith(dir + '/'))))) return
  for (const file of changed) {
    const attested = tools.proof?.files.some(item => file.path === item.path && file.object_id === item.object_id &&
      file.sha256 === item.sha256 && file.bytes === item.bytes)
    if (!attested && tools.seen) return
  }
  try { assertWorkspaceDraft(work, draft) } catch { return }
  return { draft, thread: native.thread_id, turn: native.turn_id, source: attempt.id, envelope_id: native.execution.envelope_id }
}

/** Call without nextKey during projection/preflight and with it under the
 * actual lease when the new assignment starts. Both paths prove the same tree. */
export function continueAttempt(store: Store, group: TaskGroup, approved: ExecutionEnvelope,
  source: Assignment, step: PlanStep, actor: string, valid: () => boolean,
  target?: import('../cluster/delivery-model.ts').VerificationRound['workspace'], nextKey?: string): IsolatedAttempt {
  const work = associated(store, group, approved, source)
  const native = source.native!, origin = native.execution!
  if (origin.envelope_id !== approved.id || origin.grant_id !== group.grant_id || origin.plan_id !== group.plan_id)
    throw changed('已切换授权，不能继续写入历史工作区。')
  if (work.state !== 'stopped' || source.report?.state === 'ready')
    throw changed('原 Git 工作树已封存或不再可写。')
  const pause = interruptedAttempt(store, source, work)
  const { scope, root, writes, candidate, published, verifier } = attemptInput(store, group, approved, step, target)
  if (work.source !== (published ? undefined : candidate?.targetId) || pause && (verifier || !writes.length)) throw staleIntegration()
  const input = { ...scope, key: source.id, root, writes, valid }
  try {
    return { work: resumeWorkspace(store, work.id, input, nextKey, pause?.draft), actor, candidate, verifier, draft: pause?.draft }
  } catch { throw changed('原 Git 工作树、文件基线或引用已变化。') }
}

export function interruptedAttempt(store: Store, source: Assignment, work: Workspace) {
  const native = source.native
  if (!native) throw changed('原生执行记录缺失。')
  const late = native.late_receipt
  const proof = store.get<NativeRecovery & { workspaceId?: string; pause?: DraftReceipt }>('native-recovery:' + source.id)
  const pause = proof?.pause
  if (!['failed', 'interrupted', 'stopped'].includes(native.state) || !native.thread_id || !native.turn_id ||
      native.exit_unknown || native.requests?.some(r => r.state === 'pending') || store.get('native-peer-pending:' + source.id) ||
      late && (late.thread_id !== native.thread_id || late.turn_id !== native.turn_id) ||
      !proof?.tool_records_complete || proof.workspaceId !== work.id ||
      !proof.audit || proof.audit.pending || proof.audit.unknown ||
      (pause ? proof.side_effects !== 'local_verifiable' || proof.submission !== 'accepted' ||
        !['paused', 'retried'].includes(source.endedReason ?? '') || pause.source !== source.id || native.state !== 'stopped' ||
        pause.thread !== native.thread_id || pause.turn !== native.turn_id || proof.audit.verified_files !== pause.draft.count ||
        pause.envelope_id !== native.execution?.envelope_id
        : proof.side_effects !== 'none' || proof.audit.local) ||
      proof.submission === 'starting' || proof.submission === 'sending')
    throw changed('原调用有写入或工具、进程、迟到回执尚未核实。')
  return pause
}
