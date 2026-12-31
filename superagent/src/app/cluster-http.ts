/** Local-owner routes shared by the DSH panel host and isolated local development host. */
import { z } from 'zod'
import { listAttachmentRuns, type AttachmentRun } from '../cluster/attachment-batches.ts'
import { emptyQQStatus, type QQBridge } from '../cluster/qq-bridge.ts'
import type { QQSaveConfig, QQStatus, QQDelivery } from '../cluster/qq-model.ts'
import { MAX_ATTACHMENT_BYTES, type AttachmentRef, type AttachmentUpload, type ModelAttachment } from '../cluster/attachment-model.ts'
import type { IncomingHttpHeaders } from 'node:http'
import type { EngineForCluster } from '../core/engine.ts'
import { type ApproveStage, type SubmitGoal, type RequestPlan, type SaveEnvelope, type TaskGroup,
  type TaskGroupDetail, type Versioned, type ClusterEvent, type RuntimeProfile, type TaskMessage, type TaskMessageInput } from '../cluster/model.ts'
import { ClusterError } from '../cluster/model.ts'
import { resourcesFor } from '../cluster/resource-coordinator.ts'
import type { ResourceRow } from '../cluster/resource-model.ts'
import { artifactContent, readArtifact, listArtifacts } from '../cluster/visuals.ts'
import { linkedFile } from '../cluster/file-links.ts'
import { fileChanges, type FileChangeSummary } from '../cluster/file-changes.ts'
import { TaskDelivery } from '../cluster/delivery.ts'
import type { VisualArtifact } from '../cluster/visual-model.ts'
import type { FileResponse, StreamFileResponse } from './file-response.ts'
import type { Store } from './store.ts'
import { workerParticipation } from '../cluster/participants.ts'
import { planIndex, planProgress, planSnapshot, type PlanProgress } from '../cluster/plan-history.ts'
import { Orchestrator } from '../cluster/orchestrator.ts'
import type { ProjectMemoryView } from '../cluster/project-memory.ts'
import { ClusterSettings } from '../cluster/configuration.ts'
import type { CollaborationSettings } from '../cluster/collaboration-limits.ts'
import { workerSessionStatus } from '../cluster/worker-session-status.ts'
import type { RuntimeResidency, SaveResidency } from '../cluster/configuration-model.ts'
import { auxiliaryService } from '../cluster/auxiliary.ts'
import { readTranslations } from '../cluster/translation.ts'
import type { AuxiliarySettings, SaveAuxiliary } from '../cluster/auxiliary-model.ts'
import type { ProviderUsage } from '../cluster/usage-model.ts'
import { tokenUsage, type TokenUsageReport, type UsageFilter } from '../cluster/token-usage.ts'
import { taskWorkTime } from '../cluster/work-time.ts'
import type { RuntimeAccount } from '../cluster/runtime-account.ts'
import type { AgentFields, AgentProfile, RuntimeConfiguration, SaveRuntime, CreateLocalRuntime, SaveAgent, ProfileVersion, HarnessSettings, SaveHarness } from '../cluster/configuration-model.ts'
import type { InstallSkill, ProjectSkill, SkillLibrary } from '../cluster/configuration-model.ts'
import type { MemoryContext, MemoryEntry, MemoryJob, MemoryView } from '../cluster/memory-model.ts'
import { TaskProjects, projectFolders } from '../cluster/projects.ts'
import { approveProjectGit, previewProjectGit, type GitApprovalInput, type GitPreview, type GitPreviewInput } from '../cluster/workspace-git.ts'
import { environmentCatalog } from '../cluster/project-environment.ts'
import type { EnvironmentCatalog, ProjectEnvironment } from '../cluster/model.ts'
import type { TaskProject, ProjectFolders } from '../cluster/model.ts'
import type { HistoryQuery, HistoryResult } from '../cluster/history.ts'
import type { NativeDispatcher } from '../executor/dispatcher.ts'
import type { AgentModels, SaveAgentModel, RuntimeCatalog } from '../cluster/configuration-model.ts'
import { taskSteering, type SteeringInput, type SteeringReceipt, type SteeringTarget } from '../cluster/steering.ts'
import type { Meetings, MeetingView, MeetingCommand, StartMeeting, MeetingQueuedMessage } from '../cluster/meetings.ts'
import type { Conversation, ConversationMessage, ConversationPage, StartConversation, ChatInput, ConversationTaskInput } from '../cluster/conversations.ts'
import type { ChatToolAnswer } from '../cluster/chat-tools.ts'
import { AgentAvatars } from '../cluster/avatars.ts'
import { MAX_AVATAR_BYTES, type AvatarCatalog, type AvatarRef, type AvatarUpload, type AvatarVersion } from '../cluster/avatar-model.ts'
import { emptyAppUpdateStatus, type AppUpdater, type AppUpdateStatus, type SaveAppUpdateConfig } from '../cluster/app-update.ts'

interface Mutation { idempotency_key: string }
export interface ClusterApi {
  'GET resource-occupancy': { query?: { project_id?: string; scope_id?: string }; response: ResourceRow[] }
  'POST resource-occupancy/:id/review': Mutation & { body: Record<string, never>; response: { reviewed: string } }
  'POST resource-occupancy/:id/cancel': Mutation & { body: Record<string, never>; response: { cancelled: string } }
  'GET collaboration-settings': { response: CollaborationSettings }
  'PUT collaboration-settings': Mutation & { body: CollaborationSettings; response: CollaborationSettings }
  'GET app-update': { response: AppUpdateStatus }
  'PUT app-update/config': Mutation & { body: SaveAppUpdateConfig; response: AppUpdateStatus }
  'POST app-update/check': Mutation & { body: Record<string, never>; response: AppUpdateStatus }
  'POST app-update/apply': Mutation & { body: { target_version: string; mode?: 'patch' | 'full' }; response: AppUpdateStatus }
  'GET qq-bot': { response: QQStatus }
  'PUT qq-bot': Mutation & { body: QQSaveConfig; response: QQStatus }
  'POST qq-bot/binding-code': Mutation & { body: Record<string, never>; response: { code: string; expires_at: string } }
  'DELETE qq-bot/binding-code': Mutation & { body: Record<string, never>; response: { revoked: boolean } }
  'DELETE qq-bot/binding': Mutation & { body: Record<string, never>; response: { unbound: boolean } }
  'POST qq-bot/deliveries/:id/resend': Mutation & { body: { confirm_unknown?: boolean }; response: QQDelivery }
  'GET file-changes': { query: { scope_id: string; details?: '1'; reply_id?: string }; response: FileChangeSummary }
  'GET file-links/preview': { query: { scope_id: string; path: string; reply_id?: string }; response: FileResponse | StreamFileResponse }
  'GET artifacts': { query: { scope_id: string }; response: Omit<VisualArtifact, 'data' | 'owner'>[] }
  'GET task-groups/:id/results/:artifact/preview': { query?: { revision?: number; accepted?: '1' }; response: FileResponse | StreamFileResponse }
  'GET task-groups/:id/results/:artifact/download': { query?: { revision?: number; accepted?: '1' }; response: FileResponse | StreamFileResponse }
  'GET task-groups/:id/results/:artifact/working': { response: FileResponse | StreamFileResponse }
  'GET artifacts/:id': { query: { scope_id: string }; response: VisualArtifact }
  'GET artifacts/:id/preview': { query: { scope_id: string }; response: FileResponse | StreamFileResponse }
  'GET artifacts/:id/download': { query: { scope_id: string }; response: FileResponse | StreamFileResponse }
  'GET projects/:id/meetings': { query?: { view: 'capabilities'; conversation_id?: string }
    response: ReturnType<Meetings['list']> | ReturnType<Meetings['preview']> }
  'GET meetings/:id': { response: MeetingView }
  'POST meetings': Mutation & { body: StartMeeting; response: MeetingView }
  'POST meetings/:id': Mutation & { body: MeetingCommand; response: MeetingView | null }
  'POST meetings/:id/messages/:messageId/steer': Mutation & { body: { target_id: string }; response: MeetingQueuedMessage }
  'POST meetings/:id/messages/:messageId/withdraw': Mutation & { body: Record<string, never>; response: MeetingQueuedMessage }
  'GET conversations': { response: { items: Conversation[] } }
  'POST conversations': Mutation & { body: StartConversation; response: ConversationPage }
  'GET conversations/:id': { query?: { before_seq?: number; after_revision?: number; after_tool?: number; guidance?: 'targets' }; response: ConversationPage }
  'DELETE conversations/:id': Mutation & { body: { expected_token: string }; response: { deleted: string } }
  'PUT conversations/:id/title': Mutation & { body: { title: string }; response: Conversation }
  'POST conversations/:id/messages': Mutation & { body: ChatInput; response: ConversationPage }
  'POST conversations/:id/memory/retry': Mutation & { body: { expected_revision: number }; response: { job: MemoryJob } }
  'POST conversations/:id/messages/:messageId/steer': Mutation & { body: { target_id: string }; response: ConversationMessage }
  'POST conversations/:id/messages/:messageId/withdraw': Mutation & { body: Record<string, never>; response: ConversationMessage }
  'POST conversations/:id/tool-requests/:request/respond': Mutation & { body: ChatToolAnswer; response: ConversationPage }
  'POST conversations/:id/plan': Mutation & { body: ConversationTaskInput; response: ConversationPage }
  'POST conversations/:id/stop': Mutation & { body: Record<string, never>; response: { stopped: string } }
  'GET conversations/:id/attachments': { response: AttachmentRef[] }
  'GET projects/:id/memory': { response: ProjectMemoryView }
  'POST projects/:id/memory/retry': Mutation & { body: { job_id: string; expected_revision: number }; response: { job: MemoryJob } }
  'GET projects/:id/memory/file': { query: { path: string }; response: { content: string } }
  'POST attachments': Mutation & { body: AttachmentUpload; response: AttachmentRef }
  'GET attachments': { query: { scope_id: string; offset?: number; limit?: number }; response: { items: AttachmentRef[]; total: number; next_offset: number | null } }
  'GET attachment-drafts': { query?: { offset?: number; limit?: number }; response: { items: Pick<AttachmentRef, 'id' | 'name' | 'created_at' | 'bytes'>[]; total: number; next_offset: number | null } }
  'POST attachments/content': Mutation & { query: { name: string }; body: Blob; signal?: AbortSignal; response: AttachmentRef }
  'GET attachments/:id/content': { response: FileResponse | StreamFileResponse }
  'GET attachments/:id/preview': { response: FileResponse | StreamFileResponse }
  'GET attachments/:id': { response: ModelAttachment }
  'DELETE attachments/:id': Mutation & { response: { deleted: string } }
  'GET task-groups/:id/attachments': { response: AttachmentRef[] }
  'GET projects': { query?: { include_deleted?: '1' }; response: TaskProject[] }
  'POST projects': Mutation & { body: { name: string; working_directory?: string }; response: TaskProject }
  'GET project-folders': { query?: { path?: string }; response: ProjectFolders }
  'POST project-folders': Mutation & { body: { parent: string; name: string }; response: ProjectFolders }
  'GET projects/:id/environments': { response: EnvironmentCatalog }
  'PUT projects/:id/environment': Mutation & { body: Versioned & { environment: ProjectEnvironment }; response: TaskProject }
  'PUT projects/:id/permission': Mutation & { body: Versioned & { permission_mode: NonNullable<TaskProject['permission_mode']> }; response: TaskProject }
  'POST projects/:id/git/preview': Mutation & { body: GitPreviewInput; response: GitPreview }
  'PUT projects/:id/git': Mutation & { body: GitApprovalInput; response: Pick<GitPreview, 'action'> }
  'DELETE projects/:id': Mutation & { body: Versioned; response: { deleted: string } }
  'POST projects/:id/restore': Mutation & { body: Versioned & { name?: string }; response: TaskProject }
  'DELETE projects/:id/permanent': Mutation & { body: Versioned & { confirm_name: string }; response: { purged: string } }
  'DELETE task-groups/:id': Mutation & { body: Versioned; response: { deleted: string } }
  'PUT task-groups/:id/project': Mutation & { body: Versioned & { project_id: string }; response: TaskGroupDetail }
  'POST task-groups/:id/history/query': Mutation & { body: HistoryQuery; response: HistoryResult }
  'GET auxiliary-settings': { response: AuxiliarySettings }
  'PUT auxiliary-settings': Mutation & { body: SaveAuxiliary; response: AuxiliarySettings }
  'GET progress-translations': { query: { ids: string }; response: Record<string, string | null> }
  'GET harness-settings': { response: HarnessSettings }
  'GET runtime-residency': { response: RuntimeResidency }
  'PUT runtime-residency': Mutation & { body: SaveResidency; response: RuntimeResidency }
  'PUT harness-settings': Mutation & { body: SaveHarness; response: HarnessSettings }
  'GET task-groups': { query?: { project_id?: string; unassigned?: '1' }; response: { items: (TaskGroup & { progress?: PlanProgress })[]; last_seq: number } }
  'GET task-groups/:id/plans': { response: ReturnType<typeof planIndex> }
  'GET task-groups/:id/plans/:plan': { response: ReturnType<typeof planSnapshot> }
  'POST task-groups': Mutation & { body: SubmitGoal; response: TaskGroupDetail }
  'GET task-groups/:id': { query?: { view?: 'live' }; response: TaskGroupDetail }
  'GET task-groups/:id/steering': { response: { targets: SteeringTarget[]; receipts: SteeringReceipt[] } }
  'POST task-groups/:id/steering': Mutation & { body: SteeringInput; response: SteeringReceipt }
  'POST task-groups/:id/delivery-summary': Mutation & { body: { manifest_hash: string; failure_seq: number }; response: { queued: true } }
  'POST task-groups/:id/messages': Mutation & { body: TaskMessageInput & { delivery?: import('../cluster/message-steering-coordinator.ts').DeliveryMode }; response: TaskMessage }
  'GET task-groups/:id/messages': { response: { items: TaskMessage[] } }
  'GET attachment-runs/:id': { response: AttachmentRun[] }
  'POST attachment-runs/:id/:input/control': Mutation & { body: { action: 'pause' | 'resume' | 'skip' | 'retry'; batch_id?: string }; response: AttachmentRun }
  'POST task-groups/:id/messages/:messageId/resend': Mutation & { body: Record<string, never>; response: TaskMessage }
  'POST task-groups/:id/messages/:messageId/steer': Mutation & { body: { target_id: string }; response: TaskMessage }
  'POST task-groups/:id/messages/:messageId/withdraw': Mutation & { body: Record<string, never>; response: TaskMessage }
  'GET task-groups/:id/activity': { query?: { after_event?: number; after_entry?: number; latest?: '1'; before_event?: number; before_entry?: number; view?: 'chat' }; response: {
    delivery_failure?: number; communication?: ReturnType<Orchestrator['communicationStatus']>
    events: ClusterEvent[]; entries: (MemoryEntry & { attachment_ids?: string[] })[]; next_event: number; next_entry: number; has_more: boolean
    before_event: number; before_entry: number; has_older: boolean
  } }
  'POST task-groups/:id/plan-requests': Mutation & { body: RequestPlan; response: TaskGroupDetail }
  'POST task-groups/:id/revision-cancel': Mutation & { body: Versioned; response: TaskGroupDetail }
  'PUT task-groups/:id/execution': Mutation & { body: SaveEnvelope; response: TaskGroupDetail }
  'POST task-groups/:id/approvals': Mutation & { body: ApproveStage; response: TaskGroupDetail }
  'POST task-groups/:id/evidence-review': Mutation & { body: Versioned; response: TaskGroupDetail }
  'POST task-groups/:id/stop': Mutation & { body: Versioned; response: TaskGroupDetail }
  'POST task-groups/:id/resume': Mutation & { body: Versioned; response: TaskGroupDetail }
  'GET task-groups/:id/resume-review/:ticket': { response: ReturnType<EngineForCluster['reviewTaskResume']> }
  'POST task-groups/:id/resume-item': Mutation & { body: Parameters<EngineForCluster['resumeTaskItem']>[1]; response: TaskGroupDetail }
  'POST task-groups/:id/native-requests/:request/respond': Mutation & { body: Versioned & { decision: 'approve' | 'reject'; answers?: Record<string, string[]> }; response: { answered: string } }
  'POST task-groups/:id/native-requests/:request/retry-relay': Mutation & { body: Versioned; response: { queued: string } }
  'GET task-groups/:id/memory': { query?: { after_seq?: number; ticket_id?: string }; response: MemoryView }
  'GET task-groups/:id/memory/context': { query?: { ticket_id?: string }; response: MemoryContext }
  'GET task-groups/:id/memory/entries/:seq': { query?: { ticket_id?: string }; response: MemoryEntry }
  'POST task-groups/:id/memory/notes': Mutation & { body: Versioned & { text: string; ticket_id?: string }; response: MemoryEntry[] }
  'POST task-groups/:id/memory/compact': Mutation & { body: Versioned & { ticket_id?: string }; response: { job: MemoryJob | null } }
  'POST task-groups/:id/memory/handoffs': Mutation & { body: Versioned & { source_ticket_id: string; target_ticket_id: string; source_ids: number[] }; response: MemoryJob }
  'GET runtime-profiles': { response: RuntimeProfile[] }
  'POST runtime-profiles': Mutation & { body: CreateLocalRuntime; response: RuntimeProfile }
  'GET provider-usage': { query?: { refresh?: '1' }; response: ProviderUsage[] }
  'GET token-usage': { query?: UsageFilter; response: TokenUsageReport }
  'GET runtime-profiles/:id/account': { query?: { refresh?: '1' }; response: RuntimeAccount }
  'GET runtime-profiles/:id/models': { query?: { refresh?: '1'; model?: string }; response: RuntimeCatalog }
  'PUT runtime-profiles/:id': Mutation & { body: SaveRuntime; response: RuntimeConfiguration }
  'POST runtime-profiles/:id/check': Mutation & { body: ProfileVersion; response: RuntimeConfiguration }
  'GET agent-profiles': { response: AgentProfile[] }
  'GET agent-avatars': { response: AvatarCatalog }
  'GET agent-profiles/:id/avatar/preview': { response: FileResponse }
  'PUT agent-profiles/:id/avatar': Mutation & { body: AvatarUpload; response: AvatarRef | null }
  'DELETE agent-profiles/:id/avatar': Mutation & { body: AvatarVersion; response: AvatarRef | null }
  'GET agent-profiles/:id/models': { query?: { refresh?: '1' }; response: AgentModels }
  'PUT agent-profiles/:id/model': Mutation & { body: SaveAgentModel; response: AgentProfile }
  'GET project-skills': { response: SkillLibrary }
  'POST project-skills': Mutation & { body: InstallSkill; response: ProjectSkill }
  'DELETE project-skills/:id': Mutation & { body: ProfileVersion; response: { deleted: string } }
  'POST agent-profiles': Mutation & { body: AgentFields; response: AgentProfile }
  'PUT agent-profiles/:id': Mutation & { body: SaveAgent; response: AgentProfile }
  'DELETE agent-profiles/:id': Mutation & { body: ProfileVersion; response: { deleted: string } }
  'GET events': { query?: { after_seq?: number }; response: { items: ClusterEvent[]; last_seq: number; has_more: boolean } }
}
export interface ManagementInput {
  params: Record<string, string>; query: Record<string, string>; body: (maxBytes?: number) => Promise<unknown>; headers: IncomingHttpHeaders
  stream?: AsyncIterable<Buffer>; signal?: AbortSignal
}
export type ManagementRoutes = Record<string, (input: ManagementInput) => unknown>
export const LOCAL_OWNER = 'local-owner'
export function clusterRoutes(store: Store, engine: EngineForCluster, orchestrator = new Orchestrator(store, engine), secretsFile?: string, native?: NativeDispatcher, qq?: QQBridge, updater?: AppUpdater): ManagementRoutes {
  const settings = new ClusterSettings(store, secretsFile)
  const avatars = new AgentAvatars(store, { agents: () => settings.read().agents })
  const projects = new TaskProjects(store, id => orchestrator.projectHasActiveTurn(id))
  const qqService = () => { if (!qq) throw new ClusterError(503, 'qq_host_required', 'QQ 集成需要支持它的本机宿主。'); return qq }
  const updateService = () => { if (!updater) throw new ClusterError(503, 'update_host_required', '应用内热更新需要本机独立宿主。'); return updater }
  // This identity is assigned by the loopback host, never taken from a JSON body or a model message.
  // The future authenticated LAN gateway must supply its verified owner at its own boundary.
  const identity = (headers: IncomingHttpHeaders) => {
    const key = headers['idempotency-key']
    if (typeof key !== 'string') throw new ClusterError(400, 'idempotency_key_required', '请提供 Idempotency-Key 请求头。')
    return { actor: LOCAL_OWNER, idempotency_key: key }
  }
  return {
    'GET resource-occupancy': ({ query }) => {
      const { project_id, scope_id } = z.object({ project_id: z.string().min(1).optional(), scope_id: z.string().min(1).optional() }).strict().parse(query)
      if (project_id && store.cluster.projects.get(project_id)?.owner !== LOCAL_OWNER)
        throw new ClusterError(403, 'project_scope', '项目不存在或无权查看。')
      const rows = resourcesFor(store).view(LOCAL_OWNER, project_id, !scope_id)
      if (!scope_id) return rows
      const visible = new Map(rows.map(row => [row.id, row]))
      return rows.filter(row => row.task_id === scope_id || row.conversation_id === scope_id).map(row => {
        if (!row.blockers?.length) return row
        // Only name an owner-visible blocker in the same project. Other scopes
        // don't need its lease ID, private paths or the contents of its request.
        const labels = new Set(row.blockers.flatMap(id => {
          const current = visible.get(id)
          if (!current || !current.project_id || current.project_id !== row.project_id) return ['其他任务']
          const task = current.task_id && store.cluster.groups.get(current.task_id)
          if (task && task.owner === LOCAL_OWNER && !task.deleted_at && task.project_id === row.project_id)
            return ['任务 ' + task.id.slice(0, 8) + (current.agent ? ' · ' + current.agent : '')]
          return [current.conversation_id ? '同项目对话' : '其他任务']
        }))
        return { ...row, blockers: row.blockers.filter(id => {
          const blocker = visible.get(id)
          return blocker?.task_id === scope_id || blocker?.conversation_id === scope_id
        }), blocker_labels: [...labels] }
      })
    },
    'POST resource-occupancy/:id/review': async ({ params, body, headers }) => {
      const { actor } = identity(headers)
      z.object({}).strict().parse(await body())
      resourcesFor(store).review(params.id!, actor)
      return { reviewed: params.id! }
    },
    'POST resource-occupancy/:id/cancel': async ({ params, body, headers }) => {
      const { actor } = identity(headers)
      z.object({}).strict().parse(await body())
      resourcesFor(store).cancel(params.id!, actor)
      return { cancelled: params.id! }
    },
    'GET app-update': () => updater?.status() ?? emptyAppUpdateStatus(store),
    'PUT app-update/config': async ({ body, headers }) => { identity(headers); return updateService().saveConfig(await body()) },
    'POST app-update/check': async ({ headers }) => { identity(headers); return updateService().check() },
    'POST app-update/apply': async ({ body, headers }) => { identity(headers); return updateService().apply(await body()) },
    'GET qq-bot': () => qq?.status() ?? emptyQQStatus(store, secretsFile),
    'PUT qq-bot': async ({ body, headers }) => { identity(headers); return qqService().save(await body()) },
    'POST qq-bot/binding-code': ({ headers }) => { identity(headers); return qqService().bindingCode() },
    'DELETE qq-bot/binding-code': ({ headers }) => { identity(headers); qqService().revokeCode(); return { revoked: true } },
    'DELETE qq-bot/binding': ({ headers }) => { identity(headers); qqService().unbind(); return { unbound: true } },
    'POST qq-bot/deliveries/:id/resend': async ({ params, body, headers }) => {
      identity(headers); const input = z.object({ confirm_unknown: z.boolean().optional() }).strict().parse(await body())
      return qqService().delivery.resend(params.id!, input.confirm_unknown === true)
    },
    'GET file-changes': ({ query }) => fileChanges(store, query.scope_id ?? '', LOCAL_OWNER, query.details === '1', query.reply_id),
    'GET file-links/preview': ({ query }) => linkedFile(store, query.scope_id ?? '', LOCAL_OWNER, query.path ?? '', query.reply_id, true),
    ...Object.fromEntries((['preview', 'download', 'working'] as const).map(action => [`GET task-groups/:id/results/:artifact/${action}`, ({ params, query, signal }: ManagementInput) =>
      new TaskDelivery(store, () => new Date().toISOString()).content(params.id!, params.artifact!, LOCAL_OWNER, action === 'preview', action === 'working',
        query.revision === undefined ? undefined : z.coerce.number().int().positive().parse(query.revision), signal, query.accepted === undefined ? false : z.literal('1').parse(query.accepted) === '1')])),
    'GET artifacts': ({ query }) => listArtifacts(store, query.scope_id ?? '', LOCAL_OWNER),
    'GET artifacts/:id': ({ params, query }) => readArtifact(store, params.id!, query.scope_id ?? '', LOCAL_OWNER),
    'GET artifacts/:id/preview': ({ params, query, signal }) => artifactContent(store, params.id!, query.scope_id ?? '', LOCAL_OWNER, true, signal),
    'GET artifacts/:id/download': ({ params, query, signal }) => artifactContent(store, params.id!, query.scope_id ?? '', LOCAL_OWNER, false, signal),
    'GET projects/:id/meetings': ({ params, query }) => query.view === 'capabilities'
      ? orchestrator.meetings.preview(params.id!, LOCAL_OWNER, query.conversation_id)
      : orchestrator.meetings.list(params.id!, LOCAL_OWNER),
    'GET meetings/:id': ({ params }) => orchestrator.meetings.get(params.id!, LOCAL_OWNER),
    'POST meetings': async ({ body, headers }) => orchestrator.meetings.start(await body(), identity(headers)),
    'POST meetings/:id': async ({ params, body, headers }) => {
      // Require the idempotency key before reading any command, including resume_answer.
      const actor = identity(headers)
      const result = orchestrator.meetings.update(params.id!, await body(), actor)
      orchestrator.wake()
      return result
    },
    'POST meetings/:id/messages/:messageId/steer': async ({ params, body, headers }) =>
      orchestrator.meetings.steer(params.id!, params.messageId!, await body(), identity(headers)),
    'POST meetings/:id/messages/:messageId/withdraw': ({ params }) =>
      orchestrator.meetings.withdraw(params.id!, params.messageId!, LOCAL_OWNER),
    'GET conversations': () => ({ items: orchestrator.conversations.list(LOCAL_OWNER) }),
    'POST conversations': async ({ body, headers }) => {
      const result = orchestrator.conversations.start(await body() as StartConversation, identity(headers)); orchestrator.wake(); return result
    },
    'GET conversations/:id': ({ params, query }) => orchestrator.conversations.page(params.id!, LOCAL_OWNER,
      query.before_seq === undefined ? undefined : Number(query.before_seq), query.after_revision === undefined ? undefined : Number(query.after_revision),
      query.after_tool === undefined ? undefined : Number(query.after_tool), query.guidance === 'targets'),
    'DELETE conversations/:id': async ({ params, body, headers }) => orchestrator.deleteConversation(params.id!, await body(), identity(headers)),
    'PUT conversations/:id/title': async ({ params, body, headers }) => orchestrator.conversations.rename(params.id!, await body(), identity(headers)),
    'POST conversations/:id/messages': async ({ params, body, headers }) => orchestrator.conversations.send(params.id!, await body() as ChatInput, identity(headers)),
    'POST conversations/:id/memory/retry': async ({ params, body, headers }) => ({ job: orchestrator.projectMemory.retryConversation(params.id!, await body(), identity(headers)) }),
    'POST conversations/:id/messages/:messageId/steer': async ({ params, body, headers }) => orchestrator.conversations.steer(params.id!, params.messageId!, await body(), identity(headers)),
    'POST conversations/:id/messages/:messageId/withdraw': ({ params }) => orchestrator.conversations.withdraw(params.id!, params.messageId!, LOCAL_OWNER),
    'POST conversations/:id/tool-requests/:request/respond': async ({ params, body, headers }) =>
      orchestrator.conversations.answerTool(params.id!, params.request!, await body() as ChatToolAnswer, identity(headers)),
    'POST conversations/:id/plan': async ({ params, body, headers }) => {
      const result = orchestrator.conversations.plan(params.id!, await body() as ConversationTaskInput, identity(headers)); orchestrator.wake(); return result
    },
    'POST conversations/:id/stop': ({ params, headers }) => {
      orchestrator.stopConversation(params.id!, identity(headers)); return { stopped: params.id! }
    },
    'GET conversations/:id/attachments': ({ params }) => {
      const chat = orchestrator.conversations.get(params.id!, LOCAL_OWNER)
      return store.cluster.attachments.list(chat.task_id ?? chat.id, LOCAL_OWNER)
    },
    'POST attachments': async ({ body, headers }) => { const { idempotency_key } = identity(headers); const input = await body(Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 4096); return store.cluster.attachments.save(input, LOCAL_OWNER, idempotency_key) },
    'GET attachments': ({ query }) => {
      const id = query.scope_id ?? ''
      if (store.cluster.groups.get(id)) engine.taskGroup(id, LOCAL_OWNER)
      else orchestrator.conversations.get(id, LOCAL_OWNER)
      return store.cluster.attachments.page(id, LOCAL_OWNER, z.coerce.number().int().nonnegative().default(0).parse(query.offset), z.coerce.number().int().min(1).max(100).default(50).parse(query.limit))
    },
    'GET attachment-drafts': ({ query }) => store.cluster.attachments.drafts(LOCAL_OWNER,
      z.coerce.number().int().nonnegative().default(0).parse(query.offset), z.coerce.number().int().min(1).max(100).default(50).parse(query.limit)),
    'POST attachments/content': async ({ query, stream, headers, signal }) => {
      const { idempotency_key } = identity(headers)
      if (headers['content-type'] !== 'application/octet-stream' || !stream) throw new ClusterError(400, 'attachment_stream_required', '请使用二进制文件请求体。')
      return store.cluster.attachments.receive(query.name ?? '', stream, LOCAL_OWNER, idempotency_key, signal)
    },
    'GET attachments/:id/content': ({ params, signal }) => store.cluster.attachments.content(params.id!, LOCAL_OWNER, false, signal),
    'GET attachments/:id/preview': ({ params, signal }) => store.cluster.attachments.content(params.id!, LOCAL_OWNER, true, signal),
    'GET attachments/:id': ({ params }) => store.cluster.attachments.read(params.id!, LOCAL_OWNER),
    'DELETE attachments/:id': ({ params, headers }) => { identity(headers); return store.atomic(() => store.cluster.attachments.remove(params.id!, LOCAL_OWNER)) },
    'GET task-groups/:id/attachments': ({ params }) => { engine.taskGroup(params.id!, LOCAL_OWNER); return store.cluster.attachments.list(params.id!, LOCAL_OWNER) },
    'GET projects': ({ query }) => projects.list(LOCAL_OWNER, query.include_deleted === '1'),
    'GET projects/:id/memory': ({ params }) => orchestrator.projectMemory.view(params.id!, LOCAL_OWNER),
    'POST projects/:id/memory/retry': async ({ params, body, headers }) => ({ job: orchestrator.projectMemory.retry(params.id!, await body(), identity(headers)) }),
    'GET projects/:id/memory/file': ({ params, query }) => orchestrator.projectMemory.file(params.id!, LOCAL_OWNER, query.path ?? ''),
    'GET project-folders': ({ query }) => projectFolders(query.path),
    'POST project-folders': async ({ body, headers }) => projects.createFolder(await body(), identity(headers)),
    'GET projects/:id/environments': ({ params }) => {
      const project = projects.list(LOCAL_OWNER).find(item => item.id === params.id)
      if (!project) throw new ClusterError(403, 'project_scope', '项目不存在、已删除或无权使用。')
      return environmentCatalog(project.working_directory)
    },
    'PUT projects/:id/environment': async ({ params, body, headers }) => projects.saveEnvironment(params.id!, await body(), identity(headers)),
    'PUT projects/:id/permission': async ({ params, body, headers }) => projects.savePermission(params.id!, await body(), identity(headers)),
    'POST projects/:id/git/preview': async ({ params, body, headers }) => previewProjectGit(store, params.id!, await body(), identity(headers)),
    'PUT projects/:id/git': async ({ params, body, headers }) => approveProjectGit(store, params.id!, await body(), identity(headers)),
    'POST projects': async ({ body, headers }) => projects.create(await body(), identity(headers)),
    'DELETE projects/:id': async ({ params, body, headers }) => projects.remove(params.id!, await body(), identity(headers)),
    'POST projects/:id/restore': async ({ params, body, headers }) => projects.restore(params.id!, await body(), identity(headers)),
    'DELETE projects/:id/permanent': async ({ params, body, headers }) => projects.purge(params.id!, await body(), identity(headers)),
    'PUT task-groups/:id/project': async ({ params, body, headers }) => engine.assignTaskProject(params.id!, await body(), identity(headers)),
    'POST task-groups/:id/history/query': async ({ params, body }) => orchestrator.history.query(params.id!, LOCAL_OWNER, await body()),
    'GET auxiliary-settings': () => auxiliaryService(store, settings).view(),
    'PUT auxiliary-settings': async ({ body, headers }) => auxiliaryService(store, settings).view(settings.saveAuxiliary(await body(), identity(headers))),
    'GET progress-translations': ({ query }) => readTranslations(store, LOCAL_OWNER, query.ids ?? ''),
    'GET harness-settings': () => settings.harness(),
    'GET collaboration-settings': () => settings.collaboration(),
    'PUT collaboration-settings': async ({ body, headers }) => {
      const owner = identity(headers)
      return settings.saveCollaboration(await body(), owner)
    },
    'GET runtime-residency': () => settings.residency(),
    'PUT runtime-residency': async ({ body, headers }) => settings.saveResidency(await body(), identity(headers)),
    'PUT harness-settings': async ({ body, headers }) => settings.saveHarness(await body(), identity(headers)),
    'GET task-groups/:id/memory': ({ params, query }) => orchestrator.memory.view(params.id!, LOCAL_OWNER,
      z.coerce.number().int().nonnegative().default(0).parse(query.after_seq), query.ticket_id),
    'GET task-groups/:id/memory/context': ({ params, query }) => orchestrator.memory.context(params.id!, LOCAL_OWNER, query.ticket_id),
    'GET task-groups/:id/memory/entries/:seq': ({ params, query }) => orchestrator.memory.entry(params.id!,
      z.coerce.number().int().positive().parse(params.seq), LOCAL_OWNER, query.ticket_id),
    'POST task-groups/:id/memory/notes': async ({ params, body, headers }) => {
      const result = orchestrator.memory.note(params.id!, await body(), identity(headers))
      orchestrator.memory.queueCompact(params.id!, result[0]?.scope); orchestrator.wake()
      orchestrator.memory.queueCompact(params.id!)
      return result
    },
    'POST task-groups/:id/memory/compact': async ({ params, body, headers }) => {
      const job = orchestrator.memory.compact(params.id!, await body(), identity(headers))
      orchestrator.projectMemory.queue(params.id!, true, job)
      orchestrator.wake()
      return { job: job ?? null }
    },
    'POST task-groups/:id/memory/handoffs': async ({ params, body, headers }) => {
      const result = orchestrator.memory.handoff(params.id!, await body(), identity(headers))
      orchestrator.wake()
      return result
    },
    'GET task-groups': ({ query }) => store.atomic(() => ({ items: store.cluster.groups.list().filter(task => task.owner === LOCAL_OWNER && !task.deleted_at
      && (!query.project_id || task.project_id === query.project_id) && (query.unassigned !== '1' || !task.project_id))
      .map(task => ({ ...task, progress: planProgress(store, task) })), last_seq: store.cluster.events.lastSeq() })),
    'GET task-groups/:id/plans': ({ params }) => store.atomic(() => planIndex(store, params.id!, LOCAL_OWNER)),
    'GET task-groups/:id/plans/:plan': ({ params }) => store.atomic(() => planSnapshot(store, params.id!, LOCAL_OWNER, params.plan!)),
    'POST task-groups': async ({ body, headers }) => {
      const result = engine.submitTaskGoal(await body() as SubmitGoal, identity(headers), settings.harness().permission_mode)
      orchestrator.wake()
      return result
    },
    'GET task-groups/:id': ({ params, query }) => {
      const detail = engine.taskGroup(params.id!, LOCAL_OWNER, query.view !== 'live')
      const job = detail.task.planning
      return { ...detail, work_time: taskWorkTime(store, detail.task), progress: planProgress(store, detail.task, detail.plan, detail.work_items),
        worker_sessions: workerSessionStatus(store, detail, detail.work_items.length
          ? taskSteering(store).view(detail.task.id, LOCAL_OWNER, true).targets : []),
        participants: workerParticipation(store, detail.task, job?.state === 'running' ? orchestrator.checkingAgent(job.id) : undefined) }
    },
    'DELETE task-groups/:id': async ({ params, body, headers }) => engine.deleteTaskGroup(params.id!, await body() as Versioned, identity(headers)),
    'GET task-groups/:id/steering': ({ params }) => taskSteering(store).view(params.id!, LOCAL_OWNER),
    'POST task-groups/:id/steering': async ({ params, body, headers }) => taskSteering(store).send(params.id!, await body(), identity(headers)),
    'POST task-groups/:id/delivery-summary': async ({ params, body, headers }) => orchestrator.retryDelivery(params.id!, await body(), identity(headers)),
    'POST task-groups/:id/messages': async ({ params, body, headers }) => orchestrator.message(params.id!, await body(), identity(headers)),
    'GET task-groups/:id/messages': ({ params }) => orchestrator.queuedMessages(params.id!, LOCAL_OWNER),
    'POST task-groups/:id/messages/:messageId/resend': ({ params, headers }) => orchestrator.resendMessage(params.id!, params.messageId!, identity(headers)),
    'POST task-groups/:id/messages/:messageId/steer': async ({ params, body, headers }) => orchestrator.steerMessage(params.id!, params.messageId!, await body(), identity(headers)),
    'POST task-groups/:id/messages/:messageId/withdraw': async ({ params, body }) => {
      z.object({}).strict().parse(await body())
      return orchestrator.withdrawMessage(params.id!, params.messageId!, LOCAL_OWNER)
    },
    'GET task-groups/:id/activity': ({ params, query }) => store.atomic(() => {
      const detail = engine.taskGroup(params.id!, LOCAL_OWNER)
      const afterEvent = z.coerce.number().int().nonnegative().default(0).parse(query.after_event)
      const afterEntry = z.coerce.number().int().nonnegative().default(0).parse(query.after_entry)
      const beforeEvent = z.coerce.number().int().nonnegative().optional().parse(query.before_event)
      const beforeEntry = z.coerce.number().int().nonnegative().optional().parse(query.before_entry)
      const latest = query.latest === '1'
      const chat = query.view === 'chat'
      const filter = (table: string) => !chat ? '' : table === 'cluster_event'
        ? `AND (json_extract(value,'$.type') LIKE 'conversation.%' OR json_extract(value,'$.type') LIKE 'steering.%' OR json_extract(value,'$.type') LIKE 'assistant.%'
          OR json_extract(value,'$.type') LIKE 'revision.%' OR json_extract(value,'$.type')='execution.rework'
          OR json_extract(value,'$.type') GLOB 'orchestrator.question_*'
          OR json_extract(value,'$.type') LIKE 'collaboration.%' OR json_extract(value,'$.type') LIKE 'delivery.%' OR json_extract(value,'$.type') IN
           ('native.session.paused','native.rework_session_unavailable','planning.queued','self_check.queued','self_check.result','planning.started','planning.failed','plan.revised','execution.prepared','execution.blocked','orchestrator.notice_failed','approval.approved','approval.rejected','task.cancelling','task.cancelled'))`
        : `AND scope='' AND (json_extract(value,'$.kind') LIKE 'user.%' OR json_extract(value,'$.kind')='plan'
          OR (json_extract(value,'$.kind')='agent.reply' AND (json_extract(value,'$.role')='orchestrator' OR json_extract(value,'$.actor')='meeting')))`
      const tail = <T,>(table: string, before: number | undefined): T[] => store.db.prepare(`SELECT seq,value FROM ${table} WHERE group_id=? ${filter(table)}
        ${before === undefined ? '' : 'AND seq<?'} ORDER BY seq DESC LIMIT 101`).all(...(before === undefined ? [params.id!] : [params.id!, before]))
        .map(row => ({ ...JSON.parse(String(row.value)), seq: Number(row.seq) }) as T)
      const forward = <T,>(table: string, after: number): T[] => store.db.prepare(`SELECT seq,value FROM ${table} WHERE group_id=? AND seq>? ${filter(table)} ORDER BY seq LIMIT 101`)
        .all(params.id!, after).map(row => ({ ...JSON.parse(String(row.value)), seq: Number(row.seq) }) as T)
      const events = latest ? tail<ClusterEvent>('cluster_event', beforeEvent) : forward<ClusterEvent>('cluster_event', afterEvent)
      const entries = latest ? tail<MemoryEntry>('cluster_memory_entry', beforeEntry) : forward<MemoryEntry>('cluster_memory_entry', afterEntry)
      // Old failed tasks stored the reason only on the job. Enrich the latest failure without rewriting history.
      const failure = detail.events.findLast(event => event.type === 'planning.failed')
      for (const event of events) if (event.seq === failure?.seq && !event.data.reason && detail.task.planning?.state === 'failed')
        event.data = { ...event.data, reason: detail.task.planning.error }
      const blocked = detail.events.findLast(event => event.type === 'execution.blocked')
      for (const event of events) if (event.seq === blocked?.seq && !event.data.reason && detail.task.stage === 'waiting_input'
        && !detail.task.paused && event.version === detail.task.version) event.data = { ...event.data, reason: detail.task.blocker }
      const pageEvents = events.slice(0, 100), pageEntries = entries.slice(0, 100)
      if (latest) { pageEvents.reverse(); pageEntries.reverse() }
      // Events and transcript entries paginate independently. Join the original input
      // with its upload IDs for this view only, even if the event is on another page.
      if (chat && detail.attachments?.length && pageEntries.some(entry => entry.kind === 'user.goal' || entry.kind === 'user.feedback')) {
        const byKey = new Map(pageEntries.map(entry => [entry.key, entry]))
        const uploads = store.db.prepare(`SELECT value ->> '$.data.source' source, value ->> '$.data.job_id' job, value ->> '$.data.ids' ids
          FROM cluster_event WHERE group_id=? AND value ->> '$.type'='attachments.added'`).all(params.id!)
        for (const row of uploads) {
          const entry = byKey.get(row.source === 'goal' ? 'goal:0' : `feedback:${row.job}:0`)
          if (entry && row.ids) Object.assign(entry, { attachment_ids: JSON.parse(String(row.ids)) })
        }
      }
      return { events: pageEvents, entries: pageEntries,
        delivery_failure: detail.task.stage === 'completed' && detail.delivery?.manifest ? orchestrator.deliveryFailure(params.id!, detail.delivery.manifest.hash) : undefined,
        communication: orchestrator.communicationStatus(params.id!, LOCAL_OWNER), next_event: pageEvents.at(-1)?.seq ?? afterEvent,
        next_entry: pageEntries.at(-1)?.seq ?? afterEntry, has_more: !latest && (events.length > 100 || entries.length > 100),
        before_event: pageEvents[0]?.seq ?? beforeEvent ?? 0, before_entry: pageEntries[0]?.seq ?? beforeEntry ?? 0,
        has_older: latest && (events.length > 100 || entries.length > 100) }
    }),
    'POST task-groups/:id/plan-requests': async ({ params, body, headers }) => {
      const result = engine.requestTaskPlan(params.id!, await body() as RequestPlan, identity(headers))
      orchestrator.wake()
      return result
    },
    'POST task-groups/:id/revision-cancel': async ({ params, body, headers }) => {
      const result = engine.cancelRevision(params.id!, await body() as Versioned, identity(headers))
      orchestrator.stopCancelledRevision(result.task)
      return result
    },
    'PUT task-groups/:id/execution': async ({ params, body, headers }) => engine.saveTaskEnvelope(params.id!, await body() as SaveEnvelope, identity(headers)),
    'POST task-groups/:id/approvals': async ({ params, body, headers }) => engine.approveTaskStage(params.id!, await body() as ApproveStage, identity(headers)),
    'POST task-groups/:id/evidence-review': async ({ params, body, headers }) =>
      engine.reviewTaskEvidence(params.id!, await body() as Versioned, identity(headers)),
    'POST task-groups/:id/stop': async ({ params, body, headers }) => {
      const result = engine.stopTaskGroup(params.id!, await body() as Versioned, identity(headers))
      if (engine.taskGroup(params.id!, identity(headers).actor).task.version === result.task.version) orchestrator.cancel(params.id!)
      return result
    },
    'POST task-groups/:id/native-requests/:request/retry-relay': async ({ params, body, headers }) => {
      if (!native) throw new ClusterError(503, 'native_unavailable', '当前宿主没有原生执行服务。')
      return native.retryRelay(params.id!, params.request!, await body(), identity(headers))
    },
    'POST task-groups/:id/native-requests/:request/respond': async ({ params, body, headers }) => {
      if (params.request!.startsWith('master-')) return orchestrator.questions.respond(params.id!, params.request!, await body(), identity(headers))
      if (!native) throw new ClusterError(503, 'native_unavailable', '当前宿主没有原生执行服务。')
      return native.respond(params.id!, params.request!, await body(), identity(headers))
    },
    'POST task-groups/:id/resume': async ({ params, body, headers }) => engine.resumeTaskExecution(params.id!, await body() as Versioned, identity(headers)),
    'GET task-groups/:id/resume-review/:ticket': ({ params }) => engine.reviewTaskResume(params.id!, params.ticket!, LOCAL_OWNER),
    'POST task-groups/:id/resume-item': async ({ params, body, headers }) =>
      engine.resumeTaskItem(params.id!, await body() as Parameters<EngineForCluster['resumeTaskItem']>[1], identity(headers)),
    'GET attachment-runs/:id': ({ params }) => { orchestrator.conversations.get(params.id!, LOCAL_OWNER); return listAttachmentRuns(store, params.id!, LOCAL_OWNER) },
    'POST attachment-runs/:id/:input/control': async ({ params, body, headers }) => orchestrator.controlAttachments(params.id!, params.input!, await body(), identity(headers).actor),
    'GET runtime-profiles': () => settings.profiles(),
    'POST runtime-profiles': async ({ body, headers }) => settings.createLocalRuntime(await body(), identity(headers)),
    'GET provider-usage': ({ query }) => settings.usage(query.refresh === '1'),
  'GET token-usage': ({ query }) => tokenUsage(store, new Date(), query),
    'GET runtime-profiles/:id/account': ({ params, query }) => settings.account(params.id!, query.refresh === '1'),
    'GET runtime-profiles/:id/models': ({ params, query }) => settings.runtimeCatalog(params.id!, query.refresh === '1', query.model),
    'PUT runtime-profiles/:id': async ({ params, body, headers }) => settings.saveRuntime(params.id!, await body(), identity(headers)),
    'POST runtime-profiles/:id/check': async ({ params, body, headers }) => settings.checkRuntime(params.id!, await body(), identity(headers)),
    'GET agent-profiles': () => settings.read().agents,
    'GET agent-avatars': () => avatars.list(),
    'GET agent-profiles/:id/avatar/preview': ({ params }) => avatars.preview(params.id!),
    'PUT agent-profiles/:id/avatar': async ({ params, body, headers }) => {
      const owner = identity(headers)
      return avatars.save(params.id!, await body(Math.ceil(MAX_AVATAR_BYTES / 3) * 4 + 4096), owner)
    },
    'DELETE agent-profiles/:id/avatar': async ({ params, body, headers }) => avatars.remove(params.id!, await body(), identity(headers)),
    'GET agent-profiles/:id/models': ({ params, query }) => settings.agentModels(params.id!, query.refresh === '1'),
    'PUT agent-profiles/:id/model': async ({ params, body, headers }) => settings.saveAgentModel(params.id!, await body(), identity(headers)),
    'GET project-skills': () => settings.skills(),
    'POST project-skills': async ({ body, headers }) => settings.installSkill(await body(), identity(headers)),
    'DELETE project-skills/:id': async ({ params, body, headers }) => settings.uninstallSkill(params.id!, await body(), identity(headers)),
    'POST agent-profiles': async ({ body, headers }) => settings.saveAgentProfile(undefined, await body(4 * 1024 * 1024), identity(headers)),
    'PUT agent-profiles/:id': async ({ params, body, headers }) => settings.saveAgentProfile(params.id!, await body(4 * 1024 * 1024), identity(headers)),
    'DELETE agent-profiles/:id': async ({ params, body, headers }) => settings.deleteAgent(params.id!, await body(), identity(headers)),
    'GET events': ({ query }) => store.atomic(() => {
      const after = z.coerce.number().int().nonnegative().default(0).parse(query.after_seq)
      const items = store.cluster.events.list(after, undefined, 201)
      const visible = items.slice(0, 200).filter(event => store.cluster.groups.get(event.task_group_id)?.owner === LOCAL_OWNER)
      return { items: visible, last_seq: visible.at(-1)?.seq ?? after, has_more: items.length > 200 }
    }),
  }
}
