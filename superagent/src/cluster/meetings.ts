/** Discussion is isolated from the reviewed plan and the task's execution context. */
import { contextPlan, executionTeam, formalPlan, PLAN_BUSINESS_INSTRUCTIONS } from './formal-plan.ts'
import { boundBase, mergeRevision, revisionScope } from './plan-revision.ts'
import { MeetingPlanSchema, RevisionOutputSchema } from './schema.ts'
import { correctionProblem, displayIssue, isDeltaConflict, isPlanCorrectionError, parsePlanInput, planError, PLAN_CORRECTION_INSTRUCTION, preserveReservations, rejectedPlan } from './plan-correction.ts'
import { evidenceCollector, type MeetingEvidence } from './meeting-evidence.ts'
import { markHostEnvelope } from '../executor/adapters/host-envelope.ts'
import type { ExecutionEnvelope, GroupStage, MeetingPlanInput, PlanRevision } from './model.ts'
import { MASTER_REVISION_INSTRUCTIONS, MASTER_PLAN_INSTRUCTIONS, MASTER_PLAN_DELIVERY_INSTRUCTIONS, MASTER_EXECUTION_PROPOSAL_INSTRUCTIONS, verificationArchiveContext } from './master-prompts.ts'
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { collaborationDispatchers } from './collaboration-settings.ts'
import { randomUUID } from 'node:crypto'
import { runtimePool } from './runtime-pool.ts'
import { purgeTurnRecords } from './store.ts'
import { speech, textAvailable, TEXT_OUTPUT, TEXT_PROTOCOL, tool, withTools } from './communication.ts'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { childRecords } from './child-records.ts'
import type { Effects } from '../app/effects.ts'
import type { EngineForCluster } from '../core/engine.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { family } from '../kv.ts'
import { digest } from './engine.ts'
import { ClusterError, isApiRuntime, taskStatus, type CommandIdentity, type RuntimeId } from './model.ts'
import { ClusterSettings } from './configuration.ts'
import type { ClusterConfiguration } from './configuration-model.ts'
import type { Conversations } from './conversations.ts'
import { claimMeetingTitle, cancelTitle } from './auxiliary-title.ts'
import { AttachmentError, AttachmentIds } from './attachments.ts'
import { messageAttachmentIds, type ModelAttachment } from './attachment-model.ts'
import { attachmentReasoner } from './attachment-context.ts'
import { hasProjectHistory, persistentReasoner } from './runtime-session.ts'
import { projectFileOperation } from './investigation-tools.ts'
import { inspectionReasoner, MEETING_READONLY_INSTRUCTIONS, readonlyInvestigation } from './master-readonly.ts'
import { PlanningProbe } from './planning-probe.ts'
import { PlanningWeb } from './planning-web.ts'
import { ProjectHistory } from './history.ts'
import type { ProjectMemory } from './project-memory.ts'
import { PermissionModeSchema } from './workflow-permissions.ts'
import { scopeReview } from './operation-scope.ts'
import { appendMemory } from './memory-store.ts'
import { MEETING_DISCUSSION_RULE, USER_REPLY_INSTRUCTIONS } from './master-prompts.ts'
import { recoveryCheck, checkLimit, checkShell, runMeetingCheck, safeCheck, type CheckView, type MeetingCheck } from './meeting-check.ts'
import { readApprovalParams } from './read-approval.ts'
import { AgyProfileError } from '../executor/adapters/agy-tool-policy.ts'
import { OutputFormatError } from '../executor/adapters/output-format.ts'
import { redactText, redactValue } from './redaction.ts'
import { MessageSteeringCoordinator, checkReplay, shouldSteer, validateMessageKey, withdrawQueued } from './message-steering-coordinator.ts'
import { taskSteering, type SteeringReceipt, type SteeringTarget } from './steering.ts'
import { assistantMessages, getOutputInput, recordMeetingSpeech, type AssistantMessage } from './assistant-messages.ts'
import { createProgressBroadcast } from './progress-broadcast.ts'

const DEFAULT_MEETING_BUDGET = 10
const message = z.object({ text: z.string().trim().min(1).max(16000), attachment_ids: AttachmentIds.optional(),
  new_topic: z.boolean().optional(),
  reference_attachment_ids: AttachmentIds.optional(), delivery: z.enum(['auto', 'queue', 'steer']).optional() }).strict()
const create = message.extend({ project_id: z.string().min(1), conversation_id: z.string().min(1).optional(),
  invitation_message_id: z.string().min(1).optional(),
  budget: z.number().int().min(2).max(12).optional(), permission_mode: PermissionModeSchema.optional(),
  network_access: z.boolean().optional() })
const version = z.number().int().positive()
const control = z.object({ expected_version: version, action: z.enum(['pause', 'continue', 'summarize', 'end', 'confirm', 'return', 'delete', 'finalize', 'back']),
  speaker: z.enum(['orchestrator', 'planner']).optional(), candidate_id: z.string().optional(), target_hash: z.string().optional(), execution_hash: z.string().optional(),
  task_version: version.optional(), acknowledge_excluded: z.literal(true).optional() }).strict()
const command = z.union([control, z.object({ action: z.literal('resume_answer'), expected_version: version, token: z.string().uuid() }).strict(), message.extend({ action: z.literal('send'), expected_version: version }),
  z.object({ action: z.enum(['decide_test', 'decide_read']), expected_version: version, request_id: z.string().uuid(),
    decision: z.enum(['approve', 'reject']) }).strict()])
export type StartMeeting = z.infer<typeof create>
export type MeetingCommand = z.infer<typeof command>
type Speaker = 'orchestrator' | 'planner'
export type MeetingNext = 'peer' | 'user' | 'ready' | 'done'
export type MeetingAddressed = 'default' | 'orchestrator' | 'planner' | 'both'
export interface MeetingReceipt { kind: 'native' | 'probe' | 'web' | 'history' | 'test'; tool: string; at: string }
export interface MeetingDraftRevision {
  version: number
  content: string
  author: Speaker
  author_name: string
  at: string
  entry_index: number
}
export interface ConfirmedMeetingDraft {
  version: number
  content: string
  at: string
}
export interface MeetingQueuedMessage {
  new_topic?: boolean
  recipient?: Speaker
  id: string; seq: number; meeting_id: string; text: string
  invited_by?: 'orchestrator'
  attachment_ids: string[]; reference_attachment_ids?: string[]; files?: string[]
  addressed: MeetingAddressed
  delivery?: 'auto' | 'queue' | 'steer'
  delivery_hint?: 'next_turn'
  created_at: string
  state: 'queued' | 'steering' | 'steered' | 'consumed' | 'withdrawn' | 'unknown'
  steering?: SteeringReceipt; steering_key?: string; steering_target_id?: string; steered_into?: string
  assistant_message_ids?: string[]
  assistant_messages?: AssistantMessage[]
  error?: string
}
interface Entry {
  id?: string
  author: Speaker | 'user'; text: string; at: string; name?: string; files?: string[]
  /** Matches files by position. Older entries only stored display names. */
  attachment_ids?: string[]
  /** Successful inline previews for this speaker. These never attest to reading a path. */
  previewed_images?: { profile: string; hashes: string[] }
  next?: MeetingNext; draft?: string; draft_version?: number; receipts?: MeetingReceipt[]
  review?: Review; reviewed_version?: number | null
  participation?: Participation
  steering?: SteeringReceipt
  assistant_messages?: AssistantMessage[]
}
interface Objection {
  author: Speaker
  version: number | null
  entry_index: number
  response_index?: number
  response_version?: number | null
}
export interface MeetingCandidate {
  excluded_inputs?: number[]
  concurrency?: import('./collaboration-limits.ts').ConcurrencySnapshot
  id: string; title: string; plan: PlanRevision; envelope: ExecutionEnvelope; source_hash: string; task_version?: number
  previous_plan?: PlanRevision; previous_envelope?: ExecutionEnvelope; active_work?: number; stale?: boolean
  /** Original validated delta. plan.changes also contains host-generated continuation findings. */
  revision_request?: import('./model.ts').RevisionRequest
}
export interface Meeting {
  lead?: Speaker
  question_owner?: Speaker
  topic_start?: number
  evidence?: MeetingEvidence[]
  reviews?: { version: number; author: Speaker; verdict: 'agree' | 'disagree' | 'question'; text: string; at: string }[]
  unresolved?: string[]
  pending_objections?: Objection[]
  finalizing?: boolean
  candidate?: MeetingCandidate
  approved_candidate_id?: string
  id: string; owner: string; project_id: string; title: string; version: number; updated_at: string
  conversation_id?: string; task_id?: string; permission_mode?: StartMeeting['permission_mode']
  network_access?: boolean
  initiated_by?: 'user' | 'orchestrator'
  isolated?: boolean
  recovery_items?: { ticket_id: string; assignment_id: string; step_id: string; title: string }[]
  auto_return?: boolean
  auto_returned?: boolean // Compatibility indicator only.
  conclusion_version?: number
  returned_entry_index?: number
  return_result?: { mode: 'auto' | 'manual'; status: 'sent' | 'unchanged' | 'failed'; reason?: string }
  addressed?: MeetingAddressed
  state: 'discussing' | 'paused' | 'waiting' | 'idle' | 'ready' | 'transferred' | 'ended'
  entries: Entry[]
  draft?: string
  draft_version?: number
  draft_author?: Speaker
  draft_history?: MeetingDraftRevision[]
  confirmed_draft?: ConfirmedMeetingDraft
  error?: string; attachment_ids: string[]
  error_kind?: 'review_invalid' | 'storage' | 'runtime' | 'service_restart' | 'validation'
  end_reason?: 'speaker_done' | 'ready_for_review' | 'waiting_user' | 'budget_exhausted' | 'paused_by_user' | 'turn_failed' | 'repeated' | 'ended_by_user'
  spoken?: number
  round_limit?: number
  resuming?: boolean
  failed_summary?: string
  recovery_until?: number
  budget: number; remaining: number; speaker: Speaker; both: boolean; summary: boolean
}
type Capability = { available: boolean; reason: string }
type Capabilities = Record<'project_probe' | 'public_web' | 'meeting_test', Capability>
export type MeetingView = Meeting & {
  recovery_review?: { state: 'queued' | 'processing' | 'decided' | 'failed' | 'invalid'
    kind: 'complete' | 'questions' | 'objections' | 'partial' | 'failure'; action?: string }
  native_children?: import('./model.ts').ClusterEvent[]
  member_capabilities?: Record<Speaker, Capabilities>
  capabilities?: Capabilities
  linked_task?: { status: string; revision?: number; authorized?: boolean; dispatched?: number; attempts?: number; blocker?: string; stage?: GroupStage }
  recovery?: { token?: string; reason?: string }
  task_version?: number; check?: CheckView; progress?: string
  guidance?: { targets: SteeringTarget[]; receipts: SteeringReceipt[] }
  queued_messages?: MeetingQueuedMessage[]
  active_assistant_messages?: AssistantMessage[]
}
const rooms = family<Meeting>('meeting:')
const receipts = family<{ hash: string; id: string }, [string, string]>('meeting-command:', (...parts) => JSON.stringify(parts))
const queuedMessages = family<MeetingQueuedMessage, [string, string]>('meeting-queued:')
export function pendingMeetingInput(store: Store, id: string) {
  return store.keys(queuedMessages.prefix + id + ':').some(key => {
    const row = store.get<MeetingQueuedMessage>(key)!
    return row.state !== 'consumed' && row.state !== 'withdrawn'
  })
}
const queuedSeq = family<number>('meeting-queued-seq:')
const answer = z.object({ text: z.string().trim().min(1).max(16000),
  next: z.enum(['peer', 'user', 'ready', 'done']), draft: z.string().trim().max(15000) }).strict()
const resumeAnswer = answer.extend({ next: z.enum(['done', 'ready', 'user']) })
const reviewVerdict = z.enum(['none', 'agree', 'disagree', 'question', 'resolved'])
const participation = z.enum(['joint', 'consult', 'solo', 'auto'])
type Review = z.infer<typeof reviewVerdict>
type Participation = z.infer<typeof participation>
const discussionAnswer = answer.extend({ review: reviewVerdict, participation })
// Accept older speaker replies and host-generated permission notices without new fields.
const compatibleAnswer = discussionAnswer.partial({ review: true, participation: true })
export const MEETING_PROTOCOL_INSTRUCTIONS = 'text 只写本人公开发言，须与 next 一致。peer=提出需对方核查的具体问题，user=等用户决定，ready=草稿成熟可定稿，done=普通答复或结束讨论。' +
  MEETING_DISCUSSION_RULE + '预算是上限。收口说明共识、分歧和未验证项。draft 只在新建或修订时写完整草稿，done 或未改动时留空。'
const discussionProtocol = '本轮直接回应用户要求时按完整意图填写 participation。明确要求共同讨论选 joint，复杂方案值得独立核查选 consult，用户要求独立处理或禁止讨论选 solo，其余或已经有对方回应选 auto。joint 或 consult 须提出具体问题并用 peer 交接，必要的用户决定优先。' +
  'review 针对所见版本或无草稿时的当前观点。能改变结论、方案、优先级的异议用 disagree，即使没有草稿也要标记并说明理由。普通待核查事实用 question，无互审用 none。逐项回应 pending_objections。收到回应后，原提出者核实当前版本全部本人异议都解决才用 agree 或 resolved，仍有分歧继续追问或请用户决定。resolved 还表示普通待核查项均已核实。'

// Persist entry positions rather than a second copy of long review messages. Older rooms
// have only unresolved text and versioned reviews. Keep their open objections on resume.
function pendingObjections(m: Meeting): Objection[] {
  if (m.pending_objections) return m.pending_objections
  return (m.unresolved ?? []).flatMap(text => {
    const review = m.reviews?.findLast(row => row.text === text)
    if (review?.verdict !== 'disagree') return []
    const entry_index = m.entries.findLastIndex(e => e.author === review.author && e.text === text)
    return entry_index < (m.topic_start ?? 0) ? [] : [{ author: review.author, version: review.version, entry_index }]
  })
}

// A report to the project controller is distinct from a vote to finalize a plan.
// Only a host-created recovery room with no user intervention can send one.
export function recoveryReviewKind(m: Meeting): NonNullable<MeetingView['recovery_review']>['kind'] | undefined {
  if (!m.isolated || !m.auto_return || m.initiated_by !== 'orchestrator' || m.entries.some(e => e.author === 'user')) return
  if (m.state === 'paused' && m.end_reason === 'turn_failed' && !m.conclusion_version &&
    (m.error_kind === 'runtime' || m.error_kind === 'validation')) return 'failure'
  if (!m.entries.some(e => e.author === 'planner')) return
  const exhausted = m.state === 'paused' && (m.end_reason === 'budget_exhausted' || m.end_reason === 'repeated')
  if (!exhausted && m.state !== 'ready' && m.state !== 'idle') return
  if (pendingObjections(m).length) return 'objections'
  if (m.unresolved?.length) return 'questions'
  return exhausted ? 'partial' : 'complete'
}

function applyReview(m: Meeting, pending: Objection[], speaker: Speaker, verdict: Review, seen: number | null, entry: number) {
  const { text, next } = m.entries[entry]!
  const version = m.draft ? m.draft_version ?? 1 : null
  const old = new Set(pending.map(issue => m.entries[issue.entry_index]!.text))
  const questions = verdict === 'resolved' ? [] : (m.unresolved ?? []).filter(value => !old.has(value))
  if (verdict === 'question') questions.push(text)
  const open = pending.filter(issue => {
    if (speaker !== issue.author) {
      if (next !== 'user') {
        issue.response_index = entry
        issue.response_version = version
      }
      return true
    }
    // A revision submitted in this reply was not seen by either reviewer yet.
    return !((verdict === 'agree' || verdict === 'resolved') && issue.response_index !== undefined &&
      issue.response_version === seen && seen === version)
  })
  if (verdict === 'disagree') open.push({ author: speaker, version: seen, entry_index: entry })
  if (open.length) m.pending_objections = open
  else delete m.pending_objections
  const unresolved = [...new Set([...questions, ...open.map(issue => m.entries[issue.entry_index]!.text)])]
  if (unresolved.length) m.unresolved = unresolved
  else delete m.unresolved
}
const now = () => new Date().toISOString()
const closed = (m: Meeting) => m.state === 'transferred' || m.state === 'ended'
function topicFiles(m: Meeting) {
  // Old rooms can lack per-entry IDs. Keep their original scope until the user starts a new topic.
  return new Set(m.topic_start ? m.entries.slice(m.topic_start).flatMap(entry => entry.attachment_ids ?? []) : m.attachment_ids)
}
const imageKey = (file: ModelAttachment) => digest([file.id, file.sha256])
function meetingImages(files: ModelAttachment[], topic: Entry[], speaker: Speaker, profile: string, native: boolean) {
  // A later explicit reference requests another preview. Only this speaker's confirmed
  // deliveries in the current topic count, including when the original thread has retired.
  const keys = new Map(files.filter(file => file.kind === 'image').map(file => [file.id, imageKey(file)]))
  if (!keys.size) return files
  const previewed = new Set<string>()
  for (const entry of topic) {
    for (const id of entry.attachment_ids ?? []) if (keys.has(id)) previewed.delete(keys.get(id)!)
    if (entry.author === speaker && entry.previewed_images?.profile === profile)
      for (const hash of entry.previewed_images.hashes) previewed.add(hash)
  }
  return files.flatMap(file => {
    if (file.kind !== 'image' || !previewed.has(imageKey(file))) return [file]
    // Keep the guarded path or the archive read action after the first preview.
    return native && file.file ? [{ ...file, omit_images: true }] : []
  })
}
const conflict = (reason: string): never => { throw new ClusterError(409, 'meeting_conflict', reason) }
const storageFailure = '会议数据库保存失败，未确认本轮结果。请检查存储状态并核对最后一条发言和操作回执。'
function databaseError(error: unknown) {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' && /^(ERR_)?SQLITE_/.test(error.code)
}
const SAFE_MEETING_ERROR = /^(Codex|AGY|Claude|DSH|原生|模型 API|找不到|所选运行时|总控|规划|会议|讨论|查看|本段对话|任务授权|原对话|项目|当前|Conda|Docker|容器|中间消息帧|本轮中间消息)/
function meetingErrorMessage(speaker: Speaker, error: unknown, secrets: string[]): string {
  const role = speaker === 'planner' ? '规划' : '总控'
  if (error instanceof AgyProfileError)
    return `${role}发言暂停，AGY 权限配置未确认（${error.reason}）。本次调用尚未发送，可继续讨论。`
  const clean = (text: string, maxLength = 600) => redactText(text, { secrets, maxLength }).trim()
  let detail: string | undefined
  if (error instanceof OutputFormatError || error instanceof AttachmentError || error instanceof ClusterError) {
    detail = clean(error.message)
  } else if (error instanceof z.ZodError) {
    const issues = error.issues.slice(0, 6)
      .map(issue => `${clean(issue.path.map(String).join('.') || '结果', 80)}: ${clean(displayIssue(issue), 160)}`)
      .join('；')
    detail = issues ? `返回内容未通过会议发言格式校验：${issues}` : '返回内容未通过会议发言格式校验。'
  } else if (error instanceof Error) {
    if (error.message === 'speaker unavailable') detail = '当前发言成员未启用或不可用。'
    else if (error.message === 'empty draft') detail = '返回 ready 但未提供规划草稿。'
    else if (SAFE_MEETING_ERROR.test(error.message)) detail = clean(error.message)
  }
  return detail
    ? `${role}发言失败：${detail}`
    : `${role}发言失败，请检查项目、模型和附件后继续。`
}

function remove(store: Store, m: Meeting) {
  store.afterCommit(() => runtimePool(store)?.invalidate(m.id))
  if (m.state === 'discussing') conflict('请先暂停讨论再删除。')
  cancelTitle(store, rooms(m.id))
  store.delete(rooms(m.id))
  store.delete(queuedSeq(m.id))
  purgeTurnRecords(store, m.id)
  store.db.prepare("DELETE FROM effect WHERE kind='meeting' AND key=?").run(m.id)
  if (!store.cluster.groups.get(m.id)) store.db.prepare('DELETE FROM cluster_memory_entry WHERE group_id=?').run(m.id)
  for (const prefix of ['meeting-queued:', 'meeting-guidance:'])
    for (const key of store.keys(prefix + m.id + ':')) store.delete(key)
  store.afterCommit(store.cluster.attachments.purgeScope(m.id, m.owner))
}
export function purgeMeetings(store: Store, project: string, owner: string) {
  for (const key of store.keys(rooms)) {
    const m = store.get(key)!
    if (m.project_id === project && m.owner === owner) remove(store, m)
  }
}
const recoveryTTL = 10 * 60_000
interface LiveCheck {
  generation: number
  view: CheckView
  answer?: (approved: boolean) => void
  validate?: () => void
}
interface Recovery {
  evidence: string
  token: string; version: number; binding: string; expires: number; results: string[]
  timer: ReturnType<typeof setTimeout>
}

/** Coordinates meeting turns, recovery and return of conclusions. */
export class Meetings {
  onAutoReturn?: (meeting: Meeting) => void
  onStateChange?: (meeting: Meeting) => void
  reviewStatus?: (meeting: Meeting) => MeetingView['recovery_review']
  recoveryInvalidReason?: (meeting: Meeting) => string | undefined
  private checkRecovery(m: Meeting) {
    if (!m.isolated || m.conclusion_version) return
    const reason = this.recoveryInvalidReason ? this.recoveryInvalidReason(m) : '缺少复核依据，请核对原工作项和执行授权。'
    if (reason) throw new ClusterError(409, 'meeting_review_invalid', '会议复核条件失效。' + redactText(reason, { maxLength: 600 }))
  }
  // When even saving a pause fails, an effect retry may only persist the pause.
  // After a process exit recover() pauses all unfinished turns before dispatch.
  private readonly failedSaves = new Map<string, number>()
  private persistPause(work: () => void) {
    try { this.store.atomic(work) }
    catch {
      // Effects persists thrown text in the outbox and health display.
      // Do not copy the SQLite diagnostic or any failed statement into either.
      throw new Error(storageFailure)
    }
  }
  private readonly recoveries = new Map<string, Recovery>()
  private participants(plan?: PlanRevision, configuration?: ClusterConfiguration, legacy = false) {
    const settings = new ClusterSettings(this.store)
    const { proxy, permission_mode } = settings.harness()
    const ids = new Set(['orchestrator', 'planner', ...(plan?.steps.map(step => step.agent_id ?? step.role) ?? [])])
    const { agents, runtimes } = configuration ?? settings.read()
    // Only old persisted proposals included the unrelated global default.
    return [proxy, ...legacy ? [permission_mode] : [], agents.filter(agent => ids.has(agent.id)).map(agent => {
      const { last_check, ...runtime } = runtimes[agent.runtime] ?? {}
      return [agent.skill_ids?.length ? settings.resolveAgentSkills(agent) : agent, runtime]
    })]
  }
  private evidenceRevision(m: Meeting) {
    return digest([m.draft_version, m.draft, m.evidence, m.entries, this.store.cluster.attachments
      .list(m.task_id ?? m.conversation_id ?? m.id, m.owner).map(f => [f.id, f.revision, f.sha256, f.bytes, f.file])])
  }
  private binding(m: Meeting, task = m.task_id ? this.engine.taskGroup(m.task_id, m.owner) : undefined, configuration?: ClusterConfiguration) {
    const project = this.project(m.project_id, m.owner)
    return digest([m.owner, m.project_id, m.id, m.speaker, m.permission_mode, m.network_access,
      project.working_directory, project.environment, m.task_id, task?.task.permission_mode, task?.task.network_access, task?.envelope,
      task?.task.grant_id, task?.grant?.revoked_at, this.participants(undefined, configuration)])
  }
  private forget(id: string) {
    clearTimeout(this.recoveries.get(id)?.timer)
    this.recoveries.delete(id)
  }
  private recovery(m: Meeting): MeetingView['recovery'] {
    const saved = this.recoveries.get(m.id)
    if (m.recovery_until && m.recovery_until <= Date.now()) {
      this.forget(m.id)
      return { reason: '暂存结果已过期（保留 10 分钟）。' }
    }
    if (!saved) return { reason: m.recovery_until ? '服务已重启，暂存结果已清除。' : '没有可恢复的调查或测试输出。' }
    if (saved.results.length && saved.expires > Date.now() && saved.version === m.version) {
      try {
        if (saved.binding === this.binding(m) && saved.evidence === this.evidenceRevision(m)) return { token: saved.token }
      } catch { /* revoked scope */ }
    }
    // Retain only the invalidation marker until expiry, even if the settings revert.
    saved.results = []
    return { reason: '权限、配置或会议版本已变化，暂存结果已清除。' }
  }
  // Live approvals belong to a single speaker turn. They never enter the transcript or survive restart.
  private checks = new Map<string, LiveCheck>()
  private waitForDecision(active: LiveCheck, signal: AbortSignal) {
    return new Promise<boolean>((resolve, reject) => {
      active.view.state = 'pending'
      const watch = active.validate && setInterval(() => {
        try { active.validate!() } catch { cancel() }
      }, 1500)
      watch?.unref()
      const cancel = () => finish()
      const finish = (approved?: boolean) => {
        clearInterval(watch)
        delete active.answer
        signal.removeEventListener('abort', cancel)
        if (approved === undefined) reject(new Error('会议审批已失效，未取得人工决定。'))
        else resolve(approved)
      }
      active.answer = finish
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
    })
  }
  private progress = new Map<string, { generation: number; text: string }>()
  private activeTurns = new Map<string, { generation: number; turnId: string }>()
  private readonly coordinator = new MessageSteeringCoordinator<MeetingQueuedMessage>()
  isSteering(id: string) { return this.coordinator.busy(id) }
  constructor(private store: Store, private effects: Effects, private engine: EngineForCluster, private chats: Conversations,
    private interrupt: (id: string) => void) {}
  private queuedRows(id: string): MeetingQueuedMessage[] {
    return this.store.keys(queuedMessages.prefix + id + ':').map(key => this.store.get<MeetingQueuedMessage>(key)!).sort((a, b) => a.seq - b.seq)
  }
  private saveQueued(item: MeetingQueuedMessage) {
    this.store.set(queuedMessages(item.meeting_id, item.id), item)
  }
  private hydrateQueued(item: MeetingQueuedMessage): MeetingQueuedMessage {
    const intermediate = assistantMessages(this.store, item.meeting_id, item.id).filter(msg => msg.kind === 'intermediate')
    return { ...item, ...(intermediate.length ? { assistant_messages: intermediate } : {}) }
  }
  private nextQueuedSeq(id: string): number {
    const next = (this.store.get(queuedSeq(id)) ?? 0) + 1
    this.store.set(queuedSeq(id), next)
    return next
  }
  private project(id: string, owner: string) {
    const project = this.store.cluster.projects.get(id)
    if (!project || project.owner !== owner || project.deleted_at) throw new ClusterError(403, 'project_scope', '会议项目不可用。')
    return project
  }
  private network(allowed?: boolean, task?: ReturnType<EngineForCluster['taskGroup']>) {
    return allowed !== false && task?.task.network_access !== false && task?.envelope?.network_access !== false
  }
  private tools(project: ReturnType<Meetings['project']>, m: Pick<Meeting, 'network_access' | 'summary' | 'resuming' | 'speaker' | 'isolated'>,
    task?: ReturnType<EngineForCluster['taskGroup']>, createProbe?: () => PlanningProbe) {
    const { working_directory: directory, environment } = project
    const offline = !this.network(m.network_access, task)
    const blocked = (reason: string): Capability => ({ available: false, reason })
    const enabled = (reason: string): Capability => ({ available: true, reason })
    const disabled = (reason: string) => ({ reason, probe: undefined, capabilities: {
      project_probe: blocked(reason), public_web: blocked(reason), meeting_test: blocked(reason) } })
    const runtime = this.store.get<ClusterConfiguration>('cluster-configuration')?.agents.find(a => a.id === m.speaker)?.runtime
    const networkReason = runtime === 'antigravity_cli' ? '未授权联网，AGY 禁用搜索工具，不保证进程断网'
      : runtime && isApiRuntime(runtime) ? '工具未授权联网，模型 API 仍需可达'
      : '本轮未授权工具联网'
    const public_web = offline ? blocked(networkReason) : enabled('受管公开资料检索')
    if (m.resuming) return disabled('仅基于已有结果续答，所有工具已禁用')
    if (directory && environment?.kind === 'docker') {
      if (!existsSync(environment.executable)) return disabled('Docker 入口已不存在，请重新选择环境')
      if (runtime === 'antigravity_cli') return disabled('AGY 不支持 Docker 容器内受限文本纠正')
    }
    let probe: PlanningProbe | undefined
    if (directory) {
      try {
        probe = createProbe ? createProbe() : new PlanningProbe(directory, () => {}, new AbortController().signal)
      } catch (error) {
        const reason = (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? '项目目录不存在'
          : '项目探查受限，无法确认本地固定卷、无链接路径或读取权限'
        return { probe, capabilities: { project_probe: blocked(reason), meeting_test: blocked(reason),
          public_web } }
      }
      if (environment?.kind === 'conda') {
        try {
          if (!existsSync(environment.executable) || !existsSync(join(environment.prefix, 'conda-meta')) ||
            realpathSync(environment.prefix) !== environment.prefix) return disabled('Conda 入口或环境路径无效')
        } catch { return disabled('Conda 环境路径无法验证') }
      }
    }
    const unavailable = m.isolated ? '受阻工作项复核仅支持只读调查' : !directory ? '项目没有工作目录' : environment?.kind === 'docker' ? 'Docker 不支持会议命令沙箱，仅允许只读调查'
      : offline ? '当前命令沙箱不能保证断网隔离'
      : task?.envelope && (!task.envelope.tools.includes('native') || task.envelope.working_directory !== directory ||
        digest(task.envelope.environment ?? { kind: 'local' }) !== digest(environment ?? { kind: 'local' }))
        ? '原任务执行范围不允许项目测试' : m.summary ? '本轮仅总结' : undefined
    return { probe, capabilities: {
      project_probe: probe ? enabled((environment?.kind === 'docker' ? '执行前核验 Docker 只读挂载和网络。' : '') +
        '可按授权固定原件版本。普通文件能力以本轮工具清单为准，缺少的操作不可代查。') : blocked('项目没有工作目录'),
      public_web,
      meeting_test: unavailable ? blocked(unavailable) : enabled((environment?.kind === 'conda' ? 'Conda' : checkShell) +
        ' · 按审批设置申请，执行时检查沙箱与工具链'),
    } }
  }
  preview(project: string, owner: string, source?: string) {
    const current = this.project(project, owner)
    const chat = source ? this.chats.get(source, owner) : undefined
    if (chat?.project_id && chat.project_id !== project) conflict('不能跨项目发起讨论。')
    return this.tools(current, { summary: false, speaker: 'orchestrator',
      network_access: chat && !chat.task_id ? this.chats.latestNetwork(chat) : undefined }, chat?.task_id ? this.engine.taskGroup(chat.task_id, owner) : undefined).capabilities
  }
  list(project: string, owner: string) {
    this.project(project, owner)
    // The project directory never needs transcript bodies or drafts.
    return this.store.db.prepare(`SELECT value ->> '$.id' id, value ->> '$.title' title, value ->> '$.state' state,
      value ->> '$.conversation_id' conversation_id, value ->> '$.task_id' task_id,
      value ->> '$.candidate.id' candidate_id, value ->> '$.candidate.plan.revision' candidate_revision,
      value ->> '$.draft_version' draft_version, value ->> '$.draft_history[#-1].at' draft_at, value ->> '$.updated_at' updated_at
      FROM kv WHERE key GLOB 'meeting:*' AND value ->> '$.owner'=? AND value ->> '$.project_id'=? ORDER BY updated_at DESC`)
      .all(owner, project) as unknown as (Pick<Meeting, 'id' | 'title' | 'state' | 'conversation_id' | 'task_id' | 'updated_at' | 'draft_version'> & { draft_at?: string; candidate_id?: string; candidate_revision?: number })[]
  }
  get(id: string, owner: string): MeetingView {
    const m = this.store.get(rooms(id))
    if (!m || m.owner !== owner) throw new ClusterError(404, 'meeting_missing', '会议不存在或已删除。')
    const project = this.project(m.project_id, owner)
    const task = m.task_id && this.store.cluster.groups.get(m.task_id)
    const active = this.checks.get(id)
    const progress = this.progress.get(id)
    const activeTurn = this.activeTurns.get(id)
    const activeAssistant = activeTurn?.generation === m.version && m.state === 'discussing'
      ? assistantMessages(this.store, id, activeTurn.turnId).filter(msg => msg.kind === 'intermediate')
      : []
    const visibleQueued = this.queuedRows(id)
      .filter(item => item.state !== 'consumed' && item.state !== 'withdrawn')
      .map(item => this.hydrateQueued(item))
    const guidance = taskSteering(this.store).view(id, owner)
    const detail = task && task.owner === owner && task.project_id === m.project_id && !task.deleted_at
      ? this.engine.taskGroup(task.id, owner) : undefined
    const member_capabilities = {
      orchestrator: this.tools(project, { ...m, speaker: 'orchestrator' }, detail).capabilities,
      planner: this.tools(project, { ...m, speaker: 'planner' }, detail).capabilities,
    }
    const capabilities = member_capabilities[m.speaker]
    if (m.candidate) {
      m.candidate.concurrency = collaborationDispatchers.get(this.store)?.capacity(detail?.task.id)
      try { if (!this.matchesSource(m)) m.candidate.stale = true }
      catch { m.candidate.stale = true }
    }
    return { ...m, ...(detail && m.isolated && { recovery_review: this.reviewStatus?.(m) }),
      capabilities, member_capabilities, native_children: childRecords(this.store, id), ...(m.error ? { recovery: this.recovery(m) } : {}), ...(task && task.owner === owner && task.project_id === m.project_id && !task.deleted_at ? { task_version: task.version,
        linked_task: { status: taskStatus(task), stage: task.stage, blocker: task.blocker, dispatched: task.ticket_ids.length,
          authorized: !!task.grant_id && !!this.store.cluster.grants.get(task.grant_id) && !this.store.cluster.grants.get(task.grant_id)?.revoked_at,
          attempts: task.ticket_ids.reduce((n, ticket) => n + (this.store.tickets.get(ticket)?.assignments.length ?? 0), 0),
          revision: task.plan_id ? this.store.cluster.plans.get(task.plan_id)?.revision : undefined } } : {}),
      ...(progress?.generation === m.version && m.state === 'discussing' ? { progress: progress.text } : {}),
      ...(active?.generation === m.version && m.state === 'discussing' ? { check: { ...active.view } } : {}),
      guidance,
      ...(visibleQueued.length ? { queued_messages: visibleQueued } : {}),
      ...(activeAssistant.length ? { active_assistant_messages: activeAssistant } : {}) }
  }
  discussingSource(scope: string) {
    return !!this.store.db.prepare(`SELECT 1 FROM kv WHERE key GLOB 'meeting:*' AND value ->> '$.state'='discussing'
      AND (value ->> '$.conversation_id'=? OR value ->> '$.task_id'=?) LIMIT 1`).get(scope, scope)
  }
  private save(m: Meeting) {
    if (closed(m)) {
      cancelTitle(this.store, rooms(m.id))
      this.store.afterCommit(() => runtimePool(this.store)?.invalidate(m.id))
    }
    if (m.state === 'discussing') {
      delete m.end_reason
      m.spoken ??= Math.max(0, m.budget - m.remaining)
      m.round_limit = m.spoken + m.remaining
    }
    m.version++; m.updated_at = now()
    this.onStateChange?.(m)
    this.store.set(rooms(m.id), m)
    if (m.state === 'discussing') this.effects.enqueue('meeting', m.id, { id: m.id, generation: m.version })
    if (this.failedSaves.has(m.id)) this.store.afterCommit(() => this.failedSaves.delete(m.id))
  }
  private saveNew(m: Meeting, topic: string) {
    try { claimMeetingTitle(this.store, rooms(m.id), m, topic) } catch { /* Keep the excerpt even if the model configuration is unavailable. */ }
    this.save(m)
    return m.id
  }
  private mutate(identity: CommandIdentity, input: unknown, work: () => string) {
    return this.store.atomic(() => {
      validateMessageKey(identity)
      const key = receipts(identity.actor, identity.idempotency_key), hash = digest(input), previous = this.store.get(key)
      if (previous) {
        checkReplay(previous.hash, hash)
        return previous.id
      }
      const id = work()
      this.store.set(key, { hash, id })
      return id
    })
  }
  start(input: unknown, identity: CommandIdentity) {
    const request = create.parse(input), owner = identity.actor
    const id = this.mutate(identity, { start: request }, () => {
      const project = this.project(request.project_id, owner)
      const fromProject = request.conversation_id && request.invitation_message_id &&
        this.chats.get(request.conversation_id, owner).project_id
      const chat = request.conversation_id ? this.chats.assignProject(request.conversation_id, request.project_id, owner) : undefined
      if (request.invitation_message_id) {
        if (!chat) return conflict('缺少邀请来源对话。')
        const source = this.chats.latestInvitation(chat, request.invitation_message_id)
        if (!source.planner_requested) return conflict('此规划邀请已过期。')
        return this.inviteFromMaster({ project_id: request.project_id, conversation_id: chat.id, ...source.planner_requested,
          permission_mode: fromProject ? source.permission_mode : undefined,
          network_access: request.network_access === false ? false : source.network_access,
          attachment_ids: [...source.attachment_ids, ...source.reference_attachment_ids ?? []] },
          { actor: owner, idempotency_key: 'invite-planner:' + source.id }).meeting.id
      }
      if (chat?.project_id && chat.project_id !== request.project_id) conflict('不能跨项目发起讨论。')
      const detail = chat?.task_id ? this.engine.taskGroup(chat.task_id, owner) : undefined
      if (detail && detail.task.mode !== 'plan') conflict('当前任务不支持修订计划。')
      const networkAccess = this.network(request.network_access ?? (chat && !detail ? this.chats.latestNetwork(chat) : undefined), detail)
      const m: Meeting = { id: randomUUID(), title: request.text.slice(0, 80), owner, project_id: request.project_id,
        state: 'discussing', version: 0, updated_at: now(), conversation_id: chat?.task_id ? this.chats.list(owner).find(c => c.task_id === chat.task_id)?.id ?? chat.id : chat?.id, task_id: chat?.task_id,
        budget: request.budget ?? DEFAULT_MEETING_BUDGET, speaker: 'orchestrator', remaining: 0, both: false, summary: false,
        entries: [], attachment_ids: [], permission_mode: detail?.task.permission_mode ?? project.permission_mode ??
          request.permission_mode ?? new ClusterSettings(this.store).harness().permission_mode, network_access: networkAccess, initiated_by: 'user' }
      this.send(m, request)
      return this.saveNew(m, request.text)
    })
    return this.get(id, owner)
  }
  private findActiveForSource(source: Pick<Meeting, 'project_id' | 'owner' | 'conversation_id' | 'task_id' | 'permission_mode' | 'network_access'>,
    topic: string): Meeting | undefined {
    if (!source.task_id && !source.conversation_id) return
    const normalized = topic.trim().toLowerCase()
    const rows = this.store.keys(rooms).map(key => this.store.get(key)!).filter(m =>
      m.owner === source.owner && m.project_id === source.project_id && !closed(m) && !m.isolated
      && (m.network_access ?? true) === source.network_access && m.permission_mode === source.permission_mode
      && m.task_id === source.task_id && (source.task_id || m.conversation_id === source.conversation_id)
      && (m.entries[m.topic_start ?? 0]?.text.split('\n关注点：')[0] ?? m.title).trim().toLowerCase() === normalized
    )
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    return rows.find(m => m.state === 'discussing') ?? rows[0]
  }
  inviteFromMaster(input: {
    project_id: string; conversation_id?: string; task_id?: string; topic: string; focus?: string
    isolated?: boolean
    recovery_items?: Meeting['recovery_items']
    attachment_ids?: string[]; permission_mode?: StartMeeting['permission_mode']; network_access?: boolean; budget?: number
  }, identity: CommandIdentity): { meeting: MeetingView; reused: boolean } {
    const owner = identity.actor
    let reused = true
    const id = this.mutate(identity, { invite: input }, () => {
      const project = this.project(input.project_id, owner)
      const chat = input.conversation_id ? this.chats.get(input.conversation_id, owner) : undefined
      if (chat?.project_id && chat.project_id !== input.project_id) conflict('不能跨项目发起讨论。')
      const taskId = input.task_id ?? chat?.task_id
      const detail = taskId ? this.engine.taskGroup(taskId, owner) : undefined
      if ((detail && detail.task.project_id !== input.project_id) || (chat && taskId !== chat.task_id)) conflict('不能跨项目或任务发起讨论。')
      if (detail && detail.task.mode !== 'plan') conflict('当前任务不支持修订计划。')
      const linkedConversation = taskId ? this.chats.list(owner).find(c => c.task_id === taskId)?.id ?? chat?.id : chat?.id
      const networkAccess = this.network(input.network_access ?? (chat && !detail ? this.chats.latestNetwork(chat) : undefined), detail)
      const text = input.focus?.trim() ? `${input.topic.trim()}\n关注点：${input.focus.trim()}` : input.topic.trim()
      const scope = taskId ?? linkedConversation ?? randomUUID()
      const files = [...new Set(input.attachment_ids ?? [])]
      const refs = files.length ? this.store.cluster.attachments.selected(files, scope, owner) : []
      const source = { owner, project_id: input.project_id, conversation_id: linkedConversation, task_id: taskId,
        permission_mode: detail?.task.permission_mode ?? project.permission_mode ?? input.permission_mode ??
          new ClusterSettings(this.store).harness().permission_mode, network_access: networkAccess }
      const existing = input.isolated ? undefined : this.findActiveForSource(source, input.topic)
      if (existing) {
        this.source(existing)
        const last = existing.entries.slice(existing.topic_start ?? 0).findLast(entry => entry.author === 'orchestrator' && !entry.next)
        const available = topicFiles(existing)
        if (last?.text === text && files.every(id => available.has(id))) return existing.id
        if (this.queuedRows(existing.id).some(row => row.state === 'queued' && row.invited_by === 'orchestrator'
          && row.text === text && files.every(id => row.reference_attachment_ids?.includes(id)))) return existing.id
        const invitation: MeetingQueuedMessage = {
          id: randomUUID(), seq: this.nextQueuedSeq(existing.id), meeting_id: existing.id, text,
          invited_by: 'orchestrator', addressed: 'planner', delivery: 'queue', state: 'queued', created_at: now(),
          attachment_ids: [], reference_attachment_ids: files, ...(refs.length ? { files: refs.map(f => f.name) } : {}),
        }
        if (existing.state === 'idle' || existing.state === 'ready') {
          this.consumeQueued(existing, invitation)
          this.save(existing)
        } else {
          // Do not interrupt an active speaker or override a pause or a request for user input.
          this.saveQueued(invitation)
        }
        return existing.id
      }
      reused = false
      const m: Meeting = {
        ...source, id: randomUUID(), title: input.topic.trim().slice(0, 80),
        state: 'discussing', version: 0, updated_at: now(),
        initiated_by: 'orchestrator', auto_return: true, auto_returned: false, addressed: 'planner',
        ...(input.isolated ? { isolated: true, recovery_items: input.recovery_items } : {}),
        budget: input.budget ?? DEFAULT_MEETING_BUDGET, speaker: 'planner', remaining: input.budget ?? DEFAULT_MEETING_BUDGET, both: false, summary: false,
        entries: [{ author: 'orchestrator', name: '总控', text, at: now(), ...(refs.length ? { files: refs.map(f => f.name), attachment_ids: files } : {}) }],
        attachment_ids: files,
      }
      return this.saveNew(m, input.topic)
    })
    return { meeting: this.get(id, owner), reused }
  }
  private postConclusionNote(m: Meeting, mode: 'auto' | 'manual') {
    const index = m.entries.length - 1
    const body = m.entries[index]?.author !== 'user' ? m.entries[index]?.text : undefined
    try {
      const chat = this.source(m)
      const target = m.task_id ?? chat?.id
      if (!target || !body) return conflict('缺少原对话或可返回的结论。')
      if (m.task_id) {
        const task = this.store.cluster.groups.get(m.task_id)
        if (!task || task.deleted_at || task.owner !== m.owner || task.project_id !== m.project_id)
          return conflict('关联任务不可用。')
      }
      const kind = recoveryReviewKind(m)
      const label = kind === 'questions' ? '阶段意见（有待核实问题）' : kind === 'objections' ? '阶段意见（仍有异议）'
        : kind === 'partial' ? '阶段意见（讨论未完成）' : '讨论结论（仅供参考）'
      const text = '会议「' + m.title + '」' + label + '\n' + body
      const key = 'meeting:' + m.id
      const previous = m.conclusion_version ?? (m.auto_returned ? 1 : 0)
      const previousKey = key + (previous > 1 ? ':v' + previous : '')
      const parts = previous ? this.store.db.prepare(
        'SELECT value FROM cluster_memory_entry WHERE group_id=? AND entry_key GLOB ? ORDER BY seq'
      ).all(target, previousKey + ':[0-9]*') : []
      if (m.returned_entry_index === index || parts.map(row => JSON.parse(String(row.value)).content).join('') === text) {
        m.conclusion_version = previous
        m.returned_entry_index = index
        m.return_result = { mode, status: 'unchanged' }
        return
      }
      const version = previous + 1
      this.store.atomic(() => {
        if (previous) this.store.db.prepare(`UPDATE cluster_memory_entry SET value=json_set(value,
          '$.meeting_id', ?, '$.conclusion_version', ?, '$.superseded_by', ?)
          WHERE group_id=? AND entry_key GLOB ? AND json_extract(value,'$.actor')='meeting'`)
          .run(m.id, previous, version, target, previousKey + ':[0-9]*')
        if (m.task_id) {
          appendMemory(this.store.memory, { task_group_id: target, scope: '', key: key + (version > 1 ? ':v' + version : ''),
            meeting_id: m.id, conclusion_version: version, kind: 'agent.reply', actor: 'meeting',
            trust: 'context', content: text, at: now(), source_ids: [] })
        } else this.chats.addMeetingNote(chat!, m.id, text, version)
      })
      m.conclusion_version = version
      m.returned_entry_index = index
      m.auto_returned = true
      m.return_result = { mode, status: 'sent' }
      if (mode === 'auto' && m.task_id) this.onAutoReturn?.(m)
    } catch (error) {
      // The initial recovery note and the controller's review effect must commit together.
      if (mode === 'auto' && m.isolated) throw error
      m.return_result = { mode, status: 'failed', reason: error instanceof ClusterError ? error.message : '写入原对话失败，请重试。' }
    }
  }
  private source(m: Meeting) {
    if (!m.conversation_id) return
    const chat = this.chats.get(m.conversation_id, m.owner)
    if (chat.project_id && chat.project_id !== m.project_id || chat.task_id !== m.task_id) conflict('原对话归属或任务已变化，请重新发起讨论。')
    return chat
  }
  private matchesSource(m: Meeting) {
    const hash = m.candidate?.source_hash
    return hash === this.sourceHash(m) || hash === this.sourceHash(m, m.candidate?.plan, true)
  }
  private sourceHash(m: Meeting, plan = m.candidate?.plan, legacy = false) {
    const chat = this.source(m)
    const task = m.task_id ? this.store.cluster.groups.get(m.task_id) : undefined
    if (m.task_id && (!task || task.deleted_at || task.owner !== m.owner || task.project_id !== m.project_id))
      return conflict('关联任务已变化。')
    const notes = task && this.store.db.prepare("SELECT MAX(seq) seq FROM cluster_event WHERE group_id=? AND value ->> '$.type' LIKE 'conversation.%'").get(task.id)?.seq
    return digest([m.id, m.owner, this.project(m.project_id, m.owner), this.evidenceRevision(m),
      m.permission_mode, m.network_access, chat && this.chats.meetingSource(chat).revision,
      task && [task.id, task.grant_id ? task.pending_revision : task.version, task.paused, task.plan_id, task.envelope_id,
        task.grant_id, task.network_access, notes, task.grant_id ? this.store.db.prepare(
          "SELECT MAX(seq) seq FROM cluster_memory_entry WHERE group_id=? AND value ->> '$.trust'='user'").get(task.id)?.seq :
          this.store.memory.entries.last(task.id)],
      task?.permission_mode, task?.grant_id && this.store.cluster.grants.get(task.grant_id)?.revoked_at, this.participants(plan, undefined, legacy)])
  }
  private planInput(m: Meeting, task_id: string, task_version: number | undefined, title: string,
    proposal: MeetingPlanInput['proposal'], source: MeetingPlanInput['source']): MeetingPlanInput {
    return { owner: m.owner, project_id: m.project_id, task_id, task_version, permission_mode: m.permission_mode,
      network_access: this.network(m.network_access, m.task_id ? this.engine.taskGroup(m.task_id, m.owner) : undefined), title, proposal, source }
  }
  private async finalize(m: Meeting, settings: ClusterSettings, reasoner: Reasoner, signal: AbortSignal, live: () => void) {
    const chat = this.source(m), project = this.project(m.project_id, m.owner)
    const task = m.task_id ? this.engine.taskGroup(m.task_id, m.owner) : undefined
    if (!project.working_directory) return conflict('项目缺少执行目录，请先设置项目工作目录。')
    const taskId = task?.task.id ?? randomUUID()
    const network = this.network(m.network_access, task)
    const sourceHash = this.sourceHash(m)
    // The candidate hash deliberately tolerates progress on unrelated work. A live
    // proposal still has to match the task version and grant used by this preflight.
    const checkFinalization = () => {
      live()
      if (sourceHash !== this.sourceHash(m)) conflict('定稿期间来源、附件、成员或环境已变化，请重新定稿。')
      if (!task) return
      const current = this.store.cluster.groups.get(task.task.id)
      const grant = current?.grant_id ? this.store.cluster.grants.get(current.grant_id) : undefined
      if (!current || current.version !== task.task.version || current.permission_mode !== task.task.permission_mode ||
          current.stage === 'cancelling' || current.stage === 'cancelled' || current.pending_revision ||
          current.grant_id && (!grant || grant.revoked_at !== task.grant?.revoked_at))
        conflict('定稿期间任务状态或授权已变化，请核对后重新定稿。')
    }
    const agent = settings.read().agents.find(a => a.id === m.speaker && a.enabled)!
    const user = m.entries.slice(m.topic_start ?? 0).filter(e => e.author === 'user').map(e => e.text)
    const inputs = chat ? this.chats.meetingSource(chat) : undefined
    const conversation = !task ? inputs?.users : undefined
    const legacy = task && task.task.memory_boundary === undefined ? this.store.cluster.legacyTransfers?.(task.task.id, m.owner) ?? [] : []
    const previous = task && !legacy.length ? contextPlan(this.store, task.task) : undefined
    const priorNotes = task && this.store.db.prepare(`SELECT value ->> '$.content' content FROM cluster_memory_entry
      WHERE group_id=? AND seq>? AND scope IN ('','@master') AND value ->> '$.trust'='user'
      AND value ->> '$.kind' IN ('conversation.user','user.note','user.feedback')
      AND value ->> '$.superseded_by' IS NULL AND value ->> '$.meeting_id' IS NULL ORDER BY seq`)
      .all(task.task.id, task.task.memory_boundary ?? 0).map(row => String(row.content)).filter(text => !legacy.some(entry => entry.text === text))
    if (!user.length && !conversation?.length && !task) return conflict('只有总控议题，缺少用户原始需求，请补充需求。')
    const base = task?.task.grant_id && previous
    const context = { purpose: 'meeting_plan', ...(base ? {
      previous_execution: revisionScope(task?.envelope ?? base.execution), revision_instruction: MASTER_REVISION_INSTRUCTIONS } : {}), speaker: m.speaker, project: { name: project.name, working_directory: project.working_directory,
      environment: project.environment ?? { kind: 'local' } }, network_access: network, permission_mode: task?.task.permission_mode ?? m.permission_mode ?? 'ask',
      available_agents: executionTeam(settings, true), conversation_user: conversation, meeting_user: user,
      ...(task ? { previous_goal: legacy.find(entry => entry.text === task.task.goal)?.users ?? previous?.goal ?? task.task.goal,
        ...verificationArchiveContext(task, true),
        previous_constraints: previous?.constraints, previous_approach: previous?.approach,
        previous_deliverables: previous?.deliverables, user_updates: [...legacy.flatMap(entry => entry.users), ...priorNotes ?? []],
        previous_plan: previous?.steps, delivery: { artifacts: task.delivery?.artifacts.map(({ id, name, path, sha256, agent_id, revision }) => ({ id, name, path, sha256, agent_id, revision })) },
        work: task.work_items.map(({ title, outcome }) => ({ title, outcome })) } : {}),
      current_draft: m.draft, draft_version: m.draft_version ?? 1, shared_evidence: m.evidence,
      discussion: m.entries.slice(m.topic_start ?? 0).filter(e => e.author !== 'user' && e.text !== m.draft).slice(-6).map(({ author, text }) => ({ author, text })),
      instruction: PLAN_BUSINESS_INSTRUCTIONS + '仅根据提供的资料定稿。来源不明的约束或关键冲突须先向用户澄清。references 留空。' +
        MASTER_PLAN_INSTRUCTIONS + MASTER_PLAN_DELIVERY_INSTRUCTIONS + MASTER_EXECUTION_PROPOSAL_INSTRUCTIONS +
        (network ? '' : '本次明确禁网，execution.network_access 必须为 false。') }
    const clarification = z.object({ question: z.string().trim().min(1).max(2000) }).strict()
    const schema = markHostEnvelope({ type: 'object', additionalProperties: false, required: ['response'],
      properties: { response: { anyOf: [z.toJSONSchema(base ? RevisionOutputSchema : MeetingPlanSchema), z.toJSONSchema(clarification)] } } })
    let correction: { problem: string; previous: unknown } | undefined
    let original: unknown
    for (;;) {
      checkFinalization()
      const input = correction ? { ...context, plan_rules: context.instruction, instruction: PLAN_CORRECTION_INSTRUCTION, correction } : context
      const result = await reasoner.run(agent.role, JSON.stringify(input), schema, signal, {
        ...settings.reasoning(agent), task_id: m.id, input_id: randomUUID(), prompt_purpose: 'meeting_plan', mode: 'plan',
        output_finalized_by_host: true, context_protocol: 'response 返回正式计划，关键业务约束不明时仅返回 question。禁止使用工具或派工。' })
      checkFinalization()
      const output = result.output && typeof result.output === 'object' && 'response' in result.output ? result.output.response : result.output
      const ask = clarification.safeParse(output)
      if (ask.success) {
        m.question_owner = m.speaker
        m.entries.push({ author: m.speaker, name: agent.name, text: ask.data.question, at: now(), next: 'user' })
        m.state = 'waiting'; m.end_reason = 'waiting_user'
        break
      }
      try {
        const clean = output && typeof output === 'object' && 'blocks' in output
          ? Object.fromEntries(Object.entries(output).filter(([key]) => key !== 'blocks')) : output
        const merged = base ? mergeRevision(boundBase(base, task?.envelope, true, task?.delivery?.artifacts), { revision_request: {
          base_hash: base.hash, reason: user.at(-1) || '会议定稿', links: [] }, ...(clean as object) }) : undefined
        const { revision_request, blocks: _blocks, ...content } = merged ?? { revision_request: undefined, blocks: undefined }
        const { title, ...fields } = parsePlanInput(MeetingPlanSchema, merged ? { ...content, title: merged.title ?? task!.task.title } : clean, 'plan')
        if (correction) preserveReservations(original, fields.steps)
        const proposal = { ...fields, ...(revision_request ? { revision_request } : {}) }
        const allowed = new Set(base ? base.steps.flatMap(s => s.references?.flatMap(r => r.source_ids) ?? []) : [])
        formalPlan({ title, ...fields }, settings, allowed, project.working_directory)
        const drafts = new Set([m.draft, ...m.draft_history?.map(item => item.content) ?? []])
        const includesDraft = (value: unknown): boolean => typeof value === 'string'
          ? [...drafts].some(d => !!d && (value === d || d.length >= 30 && value.includes(d)) && !user.includes(d) && !conversation?.includes(d))
          : !!value && typeof value === 'object' && Object.values(value).some(includesDraft)
        if (includesDraft(proposal)) throw planError(new ClusterError(409, 'draft_in_plan', '正式计划直接沿用了整份草稿，请提取业务内容。'),
          { message: '正式计划包含完整会议草稿，草稿仅供讨论参考。' })
        const source = { role: m.speaker, meeting_id: m.id, draft_version: m.draft_version ?? 1, runtime: agent.runtime,
          thread_id: result.thread_id, turn_id: result.turn_id, native_output: result.native_output }
        const submitted = revision_request && structuredClone(revision_request)
        const { plan, envelope } = this.engine.previewMeetingPlan(this.planInput(m, taskId, task?.task.version, title, proposal, source))
        m.candidate = { id: randomUUID(), title, plan, envelope, source_hash: this.sourceHash(m, plan), task_version: task?.task.version,
          ...(inputs?.excluded_inputs.length ? { excluded_inputs: inputs.excluded_inputs } : {}),
          ...submitted ? { revision_request: submitted } : {},
          previous_plan: task?.plan, previous_envelope: task?.envelope, active_work: task?.work_items.filter(item => !item.outcome).length }
        m.state = 'ready'
        m.end_reason = 'ready_for_review'
        break
      } catch (error) {
        if (!isPlanCorrectionError(error) && !(error instanceof ClusterError && (isDeltaConflict(error) ||
            ['draft_in_plan', 'meeting_reference', 'release_target_unavailable', 'native_tools_required'].includes(error.code)))) throw error
        const secrets = settings.providerSecrets()
        if (correction) {
          m.question_owner = m.speaker
          m.state = 'waiting'; m.end_reason = 'waiting_user'
          m.error = '计划修正后仍有冲突，请澄清后重新定稿。' + meetingErrorMessage(m.speaker, error, secrets)
          break
        }
        original = output
        correction = { problem: correctionProblem(error, secrets, 6), previous: rejectedPlan(result.output, secrets, true) }
      }
    }
    this.store.atomic(() => {
      live()
      delete m.finalizing
      const queued = this.queuedRows(m.id).find(row => row.state === 'queued')
      if (queued && !m.question_owner) this.consumeQueued(m, queued)
      this.save(m)
    })
  }
  private speakerNames(): { orchestrator?: string; planner?: string } {
    const agents = this.store.get<ClusterConfiguration>('cluster-configuration')?.agents
    return {
      orchestrator: agents?.find(a => a.id === 'orchestrator')?.name.trim() || undefined,
      planner: agents?.find(a => a.id === 'planner')?.name.trim() || undefined,
    }
  }
  private parseAddressed(text: string): MeetingAddressed {
    const names = this.speakerNames()
    const plannerTokens = new Set([
      ...(names.planner ? [names.planner] : []),
      ...(names.orchestrator === '规划' ? [] : ['规划']),
    ])
    const masterTokens = new Set([
      ...(names.orchestrator ? [names.orchestrator] : []),
      ...(names.planner === '总控' ? [] : ['总控']),
    ])
    const has = (tokens: Set<string>) => [...tokens].some(token => text.includes(`@${token}`))
    const planner = has(plannerTokens), master = has(masterTokens)
    return planner && master ? 'both' : planner ? 'planner' : master ? 'orchestrator' : 'default'
  }
  private archiveLegacyDraft(m: Meeting) {
    if (m.draft && !m.draft_history?.length) {
      const legacyIndex = m.entries.findLastIndex(entry => entry.draft === m.draft)
      const legacyEntry = legacyIndex >= 0 ? m.entries[legacyIndex] : undefined
      const legacyAuthor: Speaker = legacyEntry?.author === 'planner' ? 'planner' : m.draft_author ?? 'orchestrator'
      m.draft_history = [{
        version: m.draft_version ?? 1,
        content: m.draft,
        author: legacyAuthor,
        author_name: legacyEntry?.name ?? (legacyAuthor === 'planner' ? '规划' : '总控'),
        at: legacyEntry?.at ?? m.updated_at,
        entry_index: legacyIndex,
      }]
      m.draft_version = m.draft_version ?? 1
      m.draft_author = legacyAuthor
    }
  }
  private address(m: Meeting, addressed: MeetingAddressed, reset = false, queuedRecipient?: Speaker) {
    if (reset) {
      this.archiveLegacyDraft(m)
      m.topic_start = m.entries.length - 1
      if (m.topic_start > 0) cancelTitle(this.store, rooms(m.id))
      delete m.lead; delete m.question_owner; delete m.unresolved; delete m.pending_objections
      delete m.evidence
      delete m.draft; delete m.draft_author; delete m.draft_version
    }
    m.addressed = addressed
    m.both = addressed === 'both'
    if (m.both) delete m.lead
    if (addressed === 'planner' || addressed === 'orchestrator') m.lead = addressed
    m.speaker = addressed === 'default' ? queuedRecipient ?? m.question_owner ?? m.lead ?? 'orchestrator'
      : addressed === 'planner' ? 'planner' : 'orchestrator'
    delete m.question_owner
    m.spoken = 0; m.remaining = m.budget
    m.summary = false; m.state = 'discussing'
  }
  private send(m: Meeting, input: z.infer<typeof message>) {
    this.source(m)
    const scope = m.task_id ?? m.conversation_id ?? m.id
    const files = messageAttachmentIds(input)
    this.store.cluster.attachments.bind(input.attachment_ids ?? [], scope, m.owner)
    const refs = this.store.cluster.attachments.selected(files, scope, m.owner)
    m.attachment_ids = [...new Set([...m.attachment_ids, ...files])]
    m.entries.push({ author: 'user', text: input.text, at: now(), files: refs.map(f => f.name), ...(files.length ? { attachment_ids: files } : {}) })
    this.address(m, this.parseAddressed(input.text), input.new_topic)
  }
  private recordQueued(m: Meeting, queued: MeetingQueuedMessage) {
    const files = messageAttachmentIds(queued)
    m.attachment_ids = [...new Set([...m.attachment_ids, ...files])]
    const { assistant_messages } = this.hydrateQueued(queued)
    if (!m.entries.some(entry => entry.id === queued.id)) m.entries.push({
      id: queued.id,
      author: queued.invited_by ?? 'user',
      ...(queued.invited_by ? { name: '总控' } : {}),
      text: queued.text,
      at: queued.created_at,
      ...(queued.files?.length ? { files: queued.files, attachment_ids: files } : {}),
      ...(queued.steering?.state === 'delivered' ? { steering: queued.steering } : {}),
      ...(assistant_messages?.length ? { assistant_messages } : {}),
    })
    this.saveQueued({ ...queued, state: 'consumed' })
  }
  private consumeQueued(m: Meeting, queued: MeetingQueuedMessage) {
    delete m.candidate
    delete m.finalizing
    this.recordQueued(m, queued)
    this.address(m, queued.addressed, queued.new_topic, queued.recipient)
    delete m.error
    delete m.error_kind
  }
  private drainQueuedIfIdle(id: string) {
    const m = this.store.get(rooms(id))
    if (!m || closed(m) || m.state === 'discussing') return
    if (m.state === 'waiting') return
    if (m.state === 'paused' && (m.remaining > 0 || !!m.error)) return
    const next = this.queuedRows(id).find(row => row.state === 'queued')
    if (!next) return
    this.consumeQueued(m, next)
    this.save(m)
  }
  private enqueueDiscussing(m: Meeting, input: z.infer<typeof message>) {
    this.source(m)
    const scope = m.task_id ?? m.conversation_id ?? m.id
    const files = messageAttachmentIds(input)
    this.store.cluster.attachments.bind(input.attachment_ids ?? [], scope, m.owner)
    const refs = this.store.cluster.attachments.selected(files, scope, m.owner)
    const addressed = this.parseAddressed(input.text)
    const queued: MeetingQueuedMessage = {
      id: randomUUID(),
      seq: this.nextQueuedSeq(m.id),
      new_topic: input.new_topic, recipient: input.new_topic ? undefined : m.lead ?? 'orchestrator',
      meeting_id: m.id,
      text: input.text,
      attachment_ids: input.attachment_ids ?? [],
      reference_attachment_ids: input.reference_attachment_ids,
      ...(refs.length ? { files: refs.map(f => f.name) } : {}),
      addressed,
      delivery: input.delivery ?? 'auto',
      created_at: now(),
      state: 'queued',
    }
    const target = taskSteering(this.store).view(m.id, m.owner).targets.find(item => item.available && item.agent_id === m.speaker)
    if (target?.delivery === 'next_turn') queued.delivery_hint = 'next_turn'
    const earlierQueued = this.queuedRows(m.id).some(row => row.seq < queued.seq && ['queued', 'steering'].includes(row.state))
    const matchesSpeaker = addressed === 'default' || addressed === 'both' || addressed === m.speaker
    const checkActive = this.checks.has(m.id)
    this.saveQueued(queued)
    if (target && !input.new_topic && !checkActive && matchesSpeaker && shouldSteer(queued.delivery, target, earlierQueued)) {
      queued.steered_into = this.activeTurns.get(m.id)?.turnId
      this.saveQueued(queued)
      this.store.afterCommit(() => {
        void this.steer(m.id, queued.id, { target_id: target.id },
          { actor: m.owner, idempotency_key: 'auto-steer:' + queued.id }).catch(() => {})
      })
    }
  }
  withdraw(id: string, messageId: string, actor: string): MeetingQueuedMessage {
    this.get(id, actor)
    const key = queuedMessages(id, messageId), item = this.store.get(key)
    if (!item) throw new ClusterError(404, 'message_missing', '消息不存在。')
    const withdrawn = withdrawQueued(item)
    if (withdrawn === item) return item
    this.saveQueued(withdrawn)
    return withdrawn
  }
  async steer(id: string, messageId: string, input: unknown, identity: CommandIdentity): Promise<MeetingQueuedMessage> {
    this.get(id, identity.actor)
    const key = queuedMessages(id, messageId), item = this.store.get(key)
    if (!item) throw new ClusterError(404, 'message_missing', '消息不存在。')
    const saved = await this.coordinator.steer(id, item, input, identity, taskSteering(this.store), {
      beforeSend: () => {
        if (item.new_topic) conflict('新议题需另起一轮。')
        if (item.invited_by) conflict('总控发起的邀请将交给规划成员，不能转为用户引导。')
        if (item.addressed !== 'default' && item.addressed !== 'both' && item.addressed !== this.store.get(rooms(id))?.speaker)
          conflict('消息已指定另一位发言人，请保留排队。')
        if (this.checks.has(id)) throw new ClusterError(409, 'meeting_check_active', '正在等待审批或执行会议测试，当前暂不可引导。')
      },
      read: () => this.store.get(key)!,
      save: result => this.store.atomic(() => {
        if (result.state === 'steering') result.steered_into ??= this.activeTurns.get(id)?.turnId
        if (result.state === 'steered') result.steered_into ??= result.steering?.parent_input_id
        if (result.state === 'steered' && result.steering?.state === 'delivered') {
          const room = this.store.get(rooms(id))
          if (room?.state === 'paused') {
            this.recordQueued(room, result)
            this.save(room)
            return
          }
        }
        this.saveQueued(result)
        if (result.state === 'queued') this.drainQueuedIfIdle(id)
      }),
      kick: () => this.effects.kick(),
    })
    return this.hydrateQueued(saved)
  }
  private async settleTurnSteering(id: string, turnId: string) {
    const inflight = this.coordinator.inflight(id)
    if (inflight.length) await Promise.allSettled(inflight)
    const pendingConfirm = this.queuedRows(id)
      .filter(row => row.state === 'steered' && row.steering?.state === 'queued'
        && (row.steered_into === turnId || row.steering.parent_input_id === turnId))
      .map(row => taskSteering(this.store).confirmed(row.steering!))
    if (pendingConfirm.length) {
      await Promise.allSettled(pendingConfirm)
      // Allow confirming .then() microtasks on steer() to flush into store.
      await Promise.resolve()
    }
  }
  update(id: string, input: unknown, identity: CommandIdentity) {
    const request = command.parse(input), owner = identity.actor
    this.mutate(identity, { id, request }, () => {
      const { member_capabilities: _members, capabilities: _capabilities, native_children: _children, task_version, linked_task: _linked, recovery_review: _review, recovery, check, progress: _progress, guidance: _guidance, queued_messages: _queued, active_assistant_messages: _activeAssistant, ...m } = this.get(id, owner)
      if (m.version !== request.expected_version) conflict('会议已有新内容，请刷新后重试。')
      if (m.isolated && !m.conclusion_version && (request.action === 'summarize' || request.action === 'return') &&
        !m.entries.some(e => e.author === 'planner')) conflict('规划成员尚未发言，请等待规划复核或继续讨论。')
      if (m.isolated && m.conclusion_version && this.effects.pending('communication', 'review:' + m.id) &&
        !['pause', 'end', 'send'].includes(request.action)) conflict('项目总控正在处理本轮复核，请等处理完成后再操作。')
      if (request.action === 'decide_test' || request.action === 'decide_read') {
        const current = this.checks.get(id)
        if (check?.id !== request.request_id || check.state !== 'pending' || !current?.answer ||
          (request.action === 'decide_read') !== (check.kind === 'read')) return conflict('此审批请求已失效或类型不匹配。')
        try { current.validate?.() } catch { return conflict('会议操作范围已改变，此审批请求已失效。') }
        const answer = current.answer
        this.store.afterCommit(() => answer(request.decision === 'approve'))
        return id
      }
      if (request.action === 'delete') {
        this.store.afterCommit(() => this.forget(id))
        remove(this.store, m)
        this.onStateChange?.({ ...m, state: 'ended', end_reason: 'ended_by_user' })
        return id
      }
      if (closed(m)) conflict('本次讨论已归档。')
      if (!['pause', 'end', 'back'].includes(request.action)) this.checkRecovery(m)
      if (request.action === 'back' && (!m.candidate || m.state !== 'ready')) conflict('没有待审计划。')
      if ((request.action === 'finalize' || request.action === 'confirm') && m.unresolved?.length) conflict('仍有未解决的分歧。')
      if (m.state === 'discussing') {
        if (request.action === 'send') {
          this.enqueueDiscussing(m, request)
          return id
        }
        if (!['pause', 'summarize', 'end'].includes(request.action)) conflict('请等待本轮讨论结束。')
        for (const row of this.queuedRows(id)) {
          if (row.state === 'steered' && row.steering?.state === 'delivered') this.recordQueued(m, row)
        }
        this.effects.cancel('meeting', id)
        this.store.afterCommit(() => this.interrupt(id))
      }
      delete m.error
      delete m.error_kind
      delete m.recovery_until
      delete m.failed_summary
      delete m.resuming
      if (request.action !== 'confirm') delete m.candidate
      delete m.finalizing
      if (request.action !== 'resume_answer') this.store.afterCommit(() => this.forget(id))
      switch (request.action) {
        case 'send': this.send(m, request); break
        case 'resume_answer': {
          const saved = this.recoveries.get(id)
          if (!saved || m.state !== 'paused' || recovery?.token !== request.token) return conflict(recovery?.reason ?? '续答令牌已失效。')
          this.store.afterCommit(() => { saved.version++ })
          m.resuming = true
          m.state = 'discussing'
          break
        }
        case 'pause': m.end_reason = 'paused_by_user'; m.state = 'paused'; break
        case 'continue': case 'summarize':
          m.summary = request.action === 'summarize'
          if (m.summary) m.speaker = request.speaker ?? 'orchestrator'
          m.spoken = 0; m.remaining = m.summary ? 1 : m.budget; m.both = false; m.state = 'discussing'; break
        case 'end':
          m.end_reason = 'ended_by_user'
          m.state = 'ended'
          for (const row of this.queuedRows(id)) if (row.state === 'queued') this.saveQueued({ ...row, state: 'withdrawn' })
          break
        case 'return':
          if (m.state !== 'ready' && !(m.state === 'idle' && m.entries.at(-1)?.next === 'done')) return conflict('请等待讨论收口。')
          this.postConclusionNote(m, 'manual')
          if (m.return_result?.status === 'sent') m.state = 'ended'
          break
        case 'back':
          m.state = m.draft ? 'ready' : 'idle'
          break
        case 'finalize':
          if (m.state !== 'ready' || !m.draft || this.queuedRows(id).some(row => ['queued', 'steering', 'steered'].includes(row.state)))
            return conflict('请先完成当前讨论并核对草稿。')
          this.archiveLegacyDraft(m)
          m.finalizing = true
          m.summary = false
          m.speaker = request.speaker ?? 'orchestrator'
          m.state = 'discussing'
          break
        case 'confirm': {
          const c = m.candidate
          if (m.state !== 'ready' || !m.draft || !c || c.stale || c.id !== request.candidate_id ||
            c.plan.hash !== request.target_hash || c.envelope.hash !== request.execution_hash ||
            (c.plan.changes ? request.task_version !== c.task_version && request.task_version !== task_version :
              c.task_version !== task_version || request.task_version !== task_version) || !this.matchesSource(m))
            return conflict('请先审阅最新的正式计划和执行范围，草稿和过期版本不能执行。')
          if (c.excluded_inputs?.length && !request.acknowledge_excluded)
            return conflict('原对话有未确认的引导，请确认排除后执行，或返回讨论重新表述。')
          const chat = this.source(m)
          const { goal, constraints, deliverables, approach, execution, steps, generated_by } = c.plan
          if (!goal || !constraints || !deliverables || !approach || !generated_by || generated_by.meeting_id !== m.id)
            return conflict('正式计划来源不完整。')
          const auth = { actor: owner, idempotency_key: 'meeting-approval:' + c.id }
          const edit = c.plan.changes
          // Recompute host findings from the same submitted reasons and actions.
          // Never feed a previous preflight note back into its own hash input.
          const input = this.planInput(m, c.plan.task_group_id, task_version, c.title,
            { goal, constraints, deliverables, approach, execution, steps,
              ...(edit ? { revision_request: c.revision_request ?? { base_hash: edit.base_hash, reason: edit.reason, links: edit.links,
                actions: edit.actions, remove_acceptance_ids: edit.remove_acceptance_ids } } : {}) }, generated_by)
          const task = this.engine.adoptMeetingPlan(input, c, auth).task
          if (!m.task_id) {
            const target = chat ?? this.chats.create({ title: c.title, project_id: m.project_id },
              { ...auth, idempotency_key: 'anchor:' + c.id }).conversation
            const references = m.entries.slice(m.topic_start ?? 0).flatMap(entry => entry.author === 'user' ? entry.attachment_ids ?? [] : [])
            this.chats.bindApprovedMeeting(target, task.id, new Set(references))
            m.conversation_id = target.id
          }
          this.store.db.prepare('UPDATE cluster_attachment SET group_id=? WHERE group_id=? AND owner=?').run(task.id, id, owner)
          m.task_id = task.id
          m.approved_candidate_id = c.id
          delete m.candidate
          m.confirmed_draft = { version: m.draft_version ?? 1, content: m.draft, at: now() }
          m.state = 'transferred'
          this.store.afterCommit(() => this.engine.dispatchTaskGroup(task.id))
          break
        }
      }
      this.save(m)
      return id
    })
    return request.action === 'delete' ? null : this.get(id, owner)
  }
  recover() {
    for (const id of this.recoveries.keys()) this.forget(id)
    const delivered = new Set<string>()
    for (const key of this.store.keys(queuedMessages)) {
      const item = this.store.get(key)!
      const recovered = this.coordinator.recover(item, () => {
        const room = this.store.get(rooms(item.meeting_id))
        if (!room || !item.steering_key) return
        const key = 'queue-steer:' + item.id + ':' + digest(item.steering_key)
        return taskSteering(this.store).view(room.id, room.owner).receipts.find(receipt => receipt.key === key)
      })
      if (recovered !== item) this.saveQueued(recovered)
      if (recovered.state === 'steered' && recovered.steering?.state === 'delivered') delivered.add(item.meeting_id)
    }
    for (const key of this.store.keys(rooms)) {
      const m = this.store.get(key)!
      if (m.state !== 'discussing' && !(m.state === 'paused' && delivered.has(m.id))) continue
      this.store.atomic(() => {
        if (delivered.has(m.id)) for (const item of this.queuedRows(m.id)) {
          if (item.state === 'steered' && item.steering?.state === 'delivered') this.recordQueued(m, item)
        }
        if (m.state === 'discussing') {
          this.effects.cancel('meeting', m.id)
          delete m.finalizing; delete m.resuming; m.end_reason = 'turn_failed'; m.state = 'paused'
          m.error_kind = 'service_restart'
          m.error = '服务重启，讨论已暂停。请核对最后一条发言和未确认的操作后继续。'
        }
        this.save(m)
      })
    }
  }
  async run(id: string, generation: number, settings: ClusterSettings, reasoner: (runtime: RuntimeId, hasSession?: boolean) => Reasoner,
    signal: AbortSignal, projectMemory?: ProjectMemory) {
    const m = this.store.get(rooms(id))
    if (!m || m.version !== generation || m.state !== 'discussing') return
    const project = this.store.cluster.projects.get(m.project_id)
    const directory = project?.working_directory, environment = project?.environment
    const turnReceipts: MeetingReceipt[] = []
    const tests: string[] = []
    let investigation: string[] = []
    let completedEvidence: ReturnType<typeof evidenceCollector> | undefined
    let binding = ''
    const saved = m.resuming ? this.recoveries.get(id) : undefined
    let secrets: string[] = []
    let phase: 'runtime' | 'storage' | 'validation' = 'validation'
    const stage = (text: string) => {
      if (!signal.aborted) this.progress.set(id, { generation, text })
    }
    const live = () => {
      const latest = signal.aborted ? undefined : this.store.get(rooms(id))
      if (latest?.version !== generation) throw new Error('stale meeting turn')
      // An auxiliary title can arrive during a speaker turn or finalization without advancing its generation.
      m.title = latest.title
      this.checkRecovery(m)
      const current = this.project(m.project_id, m.owner)
      if (current.working_directory !== directory || digest(current.environment ?? {}) !== digest(environment ?? {}))
        conflict('会议期间项目目录或环境已变化。')
    }
    try {
      if (this.failedSaves.get(id) === generation) {
        phase = 'storage'
        throw new Error(storageFailure)
      }
      live()
      if (m.resuming && (!saved || !this.recovery(m)?.token)) conflict('续答已失效。')
      const chat = this.source(m), task = m.task_id ? this.engine.taskGroup(m.task_id, m.owner) : undefined
      const configuration = settings.read()
      binding = this.binding(m, task, configuration)
      const agents = configuration.agents
      const agent = agents.find(a => a.id === m.speaker)!
      if (!agent || !agent.enabled) throw new Error('speaker unavailable')
      if (m.finalizing) {
        stage('正在生成正式执行计划')
        secrets = settings.providerSecrets()
        phase = 'runtime'
        return await this.finalize(m, settings, reasoner(agent.runtime, false), signal, live)
      }
      const scope = m.task_id ?? m.conversation_id ?? id, turn = randomUUID()
      const activeTurnEntry = { generation, turnId: turn }
      this.activeTurns.set(id, activeTurnEntry)
      const steeringValidate = () => {
        live()
        if (this.checks.has(id)) throw new Error('正在等待审批或执行会议测试，当前暂不可引导。')
      }
      secrets = settings.providerSecrets()
      const evidence = completedEvidence = evidenceCollector(m.speaker, secrets)
      const checkRead = () => {
        live()
        if (!m.task_id || !task) return
        const current = this.store.cluster.groups.get(m.task_id)
        if (!current || current.deleted_at || current.owner !== m.owner || current.project_id !== m.project_id ||
          current.permission_mode !== task.task.permission_mode || current.network_access !== task.task.network_access ||
          current.envelope_id !== task.task.envelope_id || current.grant_id !== task.task.grant_id ||
          current.grant_id && this.store.cluster.grants.get(current.grant_id)?.revoked_at !== task.grant?.revoked_at)
          conflict('会议调查的任务或授权已变化。')
      }
      const modes = [m.permission_mode, task?.task.permission_mode, task?.envelope?.permission_mode]
      const selected = modes.includes('ask') ? 'ask' : modes.includes('auto') ? 'auto' : modes.includes('full') ? 'full' : 'ask'
      const tools = this.tools(project!, m, task, () => new PlanningProbe(directory!, checkRead, signal, secrets,
        file => { checkRead(); return this.store.cluster.attachments.importProject(file, scope, m.owner) }, selected))
      live()
      const { probe, capabilities } = tools
      if (!saved && 'reason' in tools) throw new Error(tools.reason)
      const networkAccess = capabilities.public_web.available
      const native = !saved && directory && probe
        ? await readonlyInvestigation(this.store, { ...m, permission_mode: selected }, signal, checkRead, (type, data) => {
          if (type === 'session.started') stage('正在准备会话')
          if (type === 'session.permissions') stage('正在分析')
          if (type === 'native.tool' && data.status !== 'started' || type === 'item/started') {
            const item = data.item as Record<string, unknown> | undefined
            const name = String(data.name ?? data.title ?? data.tool ?? item?.type ?? '')
            if (name && !['userMessage', 'agentMessage', 'reasoning', 'plan'].includes(name))
              turnReceipts.push({ kind: 'native', tool: name.slice(0, 120), at: now() })
          }
        }, { network_access: networkAccess, scope_id: `${m.id}:${m.speaker}` }) : undefined
      // A meeting has one visible decision card. A parallel test must not
      // replace an outstanding file request (or vice versa).
      let reviewTail = Promise.resolve()
      function enqueueReview<T>(run: () => Promise<T>) {
        const current = reviewTail.then(run)
        reviewTail = current.then(() => {}, () => {})
        return current
      }
      const checkLive = () => {
        checkRead()
        this.source(m)
        if (this.activeTurns.get(id) !== activeTurnEntry || this.binding(m) !== binding)
          conflict('会议发言人或本轮授权已变化。')
      }
      if (native) native.review_read = (scope, lifetime) => enqueueReview<'approve' | 'reject'>(async () => {
        const bound = AbortSignal.any([signal, lifetime])
        const validate = () => {
          bound.throwIfAborted()
          checkLive()
        }
        validate()
        if (this.checks.has(id) || redactText(scope.path, { secrets }) !== scope.path)
          return conflict('无法为本次读取创建审批请求。')
        const { path, range, reason } = readApprovalParams(scope)
        const active: LiveCheck = { generation, validate, view: { kind: 'read', id: randomUUID(),
          state: 'pending', path, range, description: reason } }
        this.checks.set(id, active)
        try {
          const approved = await this.waitForDecision(active, bound)
          validate()
          return approved ? 'approve' : 'reject'
        } finally {
          if (this.checks.get(id) === active) this.checks.delete(id)
        }
      })
      const web = networkAccess ? new PlanningWeb(checkRead, signal, secrets) : undefined
      const historyEnabled = !saved && hasProjectHistory(this.store, { id: scope, owner: m.owner, project_id: m.project_id })
      const memoryOpt = !saved && (historyEnabled || !!task || !!chat)
        ? { history: new ProjectHistory(this.store, projectMemory, m.id), id: scope, owner: m.owner, search: historyEnabled } : undefined
      const sessionScope = m.id + ':' + m.speaker + (m.topic_start ? ':' + m.topic_start : '')
      const topic = m.entries.slice(m.topic_start ?? 0), allowedFiles = topicFiles(m)
      const profile = digest([agent, settings.runtime(agent.runtime).model])
      const delivered = new Set<string>()
      const files = saved ? [] : this.store.cluster.attachments.selected([...allowedFiles], scope, m.owner)
      const api = isApiRuntime(agent.runtime)
      const inputs = api ? files : meetingImages(files, topic, m.speaker, profile, !!native)
      const runtime = reasoner(agent.runtime, !saved && !!native)
      const base = saved ? runtime : persistentReasoner(this.store, sessionScope, {
        capabilities: runtime.capabilities, supportsSteering: runtime.supportsSteering,
        async run(...args) {
          const result = await runtime.run(...args)
          for (const file of args[4]?.attachments ?? [])
            if (file.kind === 'image' && !file.omit_images && !api) delivered.add(imageKey(file))
          return result
        },
      })
      const withAttachments = attachmentReasoner(this.store, scope, m.owner, turn, base, probe, allowedFiles)
      const unavailable = capabilities.meeting_test.available ? undefined : capabilities.meeting_test.reason
      let refused = false
      const check = (input: MeetingCheck) => enqueueReview(async () => {
        checkLive()
        if (refused || unavailable || !directory || !safeCheck(input, secrets))
          return { status: 'blocked', message: '请求已拒绝、不可用或含敏感字段，未执行。' }
        const view: CheckView = { id: randomUUID(), description: input.description, command: input.command,
          directory, shell: checkShell + (environment?.kind === 'conda' ? ' · Conda' : ''), state: 'review' }
        const active: LiveCheck = { generation, view, validate: checkLive }
        this.checks.set(id, active)
        try {
          const review = scopeReview(environment?.kind === 'docker' ? undefined : directory,
            'item/commandExecution/requestApproval', { command: input.command }, selected, networkAccess)
          let approved = review.decision === 'approve'
          checkLive()
          if (!approved) approved = await this.waitForDecision(active, signal)
          checkLive()
          if (!approved) {
            evidence.add('test', input.description, '已拒绝，未运行', view.id)
            refused = true
            turnReceipts.push({ kind: 'test', tool: input.description + ' · 已拒绝', at: now() })
            return { status: 'rejected', message: '用户已拒绝，本轮停止测试。' }
          }
          view.state = 'running'
          const output = await runMeetingCheck(input, directory, environment, signal, checkLive, secrets)
          checkLive()
          tests.push(JSON.stringify(recoveryCheck(input, output, secrets)))
          evidence.add('test', input.description, output.status + ' · exit_code=' + (output.exit_code ?? 'null') +
            (output.message ? ' · ' + output.message : ''), [output.status, output.exit_code, output.stdout, output.stderr])
          const label = { completed: '已运行', failed: '命令失败', timeout: '超时', cancelled: '已取消', blocked: '被沙箱阻止' }
          turnReceipts.push({ kind: 'test', tool: input.description + ' · ' + (label[output.status as keyof typeof label] ?? '无有效结果') +
            (output.exit_code != null ? ' · 退出码 ' + output.exit_code : '') + (output.message ? ' · ' + output.message : ''), at: now() })
          stage('正在分析测试结果')
          return output
        } catch {
          checkLive()
          turnReceipts.push({ kind: 'test', tool: input.description + ' · 无有效结果', at: now() })
          return { status: 'error', message: '测试环境或沙箱异常，未获得有效结果。不得自动重试。' }
        } finally {
          if (this.checks.get(id) === active) this.checks.delete(id)
        }
      })
      // Capture completed host actions, never infer a result from a native tool-start event.
      let inspected = 0
      const capture: Reasoner = { ...withAttachments, run: (...args) => {
        const rows = (JSON.parse(args[1]).inspection_results ?? []) as { request: { action: string }; result: unknown }[]
        const independent = rows.filter(row => !projectFileOperation(row.request.action))
        const added = independent.slice(inspected)
        for (const row of added) evidence.inspect(row.request.action, row.result)
        inspected = independent.length
        investigation = [...investigation, ...added.filter(row => row.request.action !== 'meeting_test')
          .map(row => JSON.stringify(redactValue(row, { secrets, maxLength: 1800, maxArrayItems: 10 })).slice(0, 2500))].slice(-4)
        return withAttachments.run(...args)
      } }
      const adapter = saved ? base : inspectionReasoner(capture, probe, web, memoryOpt, {
        check: unavailable ? undefined : check,
        instruction: MEETING_READONLY_INSTRUCTIONS,
        onToolReceipt(action, result) {
          evidence.inspect(action, result)
          const receipt = JSON.stringify(redactValue({ request: { action }, result }, { secrets, maxLength: 1800, maxArrayItems: 10 })).slice(0, 2500)
          investigation = [...investigation, receipt].slice(-4)
        },
        onAction: action => {
          stage({ probe: '正在查看项目', web: '正在检索公开资料', history: '正在查阅项目历史' }[action.kind])
          turnReceipts.push({ kind: action.kind, tool: action.action, at: now() })
        },
      })
      const contextTail = m.summary
        ? '请独立总结共识、分歧、未验证项，不再邀请其他成员。'
        : m.both ? '双方分别发言；必要时可先询问用户。' : m.remaining === 1 ? '本轮最后一次发言，列出未决项。' : ''
      const activePlan = task && contextPlan(this.store, task.task)
      const speaker = m.speaker
      const peer: Speaker = speaker === 'planner' ? 'orchestrator' : 'planner'
      const peerAvailable = agents.some(a => a.id === peer && a.enabled)
      const seen = m.draft ? m.draft_version ?? 1 : null
      const pending = pendingObjections(m)
      const reviewItems = m.isolated && !m.conclusion_version ? m.recovery_items : undefined
      const plain = textAvailable(adapter, settings.reasoning(agent), native, !saved || !!files.length)
      const record = (m.summary ? answer : compatibleAnswer).omit({ text: true })
      let decision: z.infer<typeof record> = { next: 'done', draft: '' }
      const session = plain && native ? withTools(native, signal, [
        tool('meeting_decision', record, '需要交接、提问、审议或修订时提交讨论记录。' + (m.summary ? '' : discussionProtocol), value => {
          checkLive()
          decision = value
          return { state: 'accepted' }
        }),
      ]) : native
      const input = { purpose: 'meeting', phase: m.summary ? 'summary' : m.draft ? 'review' : 'discussion',
        ...(reviewItems?.length ? { recovery_items: reviewItems, blocked_items: task?.task.blocked_items?.filter(b =>
          reviewItems.some(item => item.ticket_id === b.ticket_id && item.assignment_id === b.assignment_id)) } : {}),
        reporting_instruction: USER_REPLY_INSTRUCTIONS + '讨论时聚焦新增发现、分歧和依据，避免重复已确认的事实。',
        available_agents: executionTeam(settings, true), shared_evidence: m.evidence,
        project_memory: projectMemory?.context(m),
        ...(m.unresolved?.length ? { unresolved: m.unresolved } : {}),
        ...(pending.length ? { pending_objections: pending.map(issue => ({ ...issue,
          unresolved_index: m.unresolved?.indexOf(m.entries[issue.entry_index]!.text) })) } : {}),
        working_directory: native?.environment?.kind === 'docker' ? native.environment.directory : native?.directory,
        capabilities, project_files_available: !!probe, read_only: true, network_access: networkAccess,
        meeting_test: unavailable ? { available: false, reason: unavailable } :
          { available: true, shell: checkShell, permission_mode: selected, timeout_ms: checkLimit, scratch_env: 'AGENTS_TEST_DIR' },
        goal: topic[0]!.text, speaker: m.speaker, addressed: m.addressed ?? 'default',
        peer_response_pending: m.both, peer_available: peerAvailable, initiated_by: m.initiated_by ?? 'user',
        budget_limit: m.round_limit ?? m.budget, remaining: m.remaining,
        project: this.project(m.project_id, m.owner).name, conversation: chat ? this.chats.meetingContext(chat, m.id) : undefined,
        task: task ? { goal: activePlan?.goal ?? task.task.goal, constraints: activePlan?.constraints, stage: task.task.stage,
          current_plan: activePlan?.steps.map(({ title, acceptance, acceptance_items, requires_acceptance }) =>
            ({ title, acceptance, acceptance_items, requires_acceptance })),
          execution_scope: task.envelope ? { working_directory: task.envelope.working_directory, tools: task.envelope.tools, network_access: task.envelope.network_access } : undefined,
          work: task.work_items.map(w => ({ title: w.title, outcome: w.outcome, report: w.report?.slice(0, 1500) })) } : undefined,
        transcript: isApiRuntime(agent.runtime)
          ? topic.slice(-18).map(({ author, text, next }) => ({ author, text, ...(next ? { next } : {}) }))
          : topic.map(({ author, text, next }, index) => ({ index, author, text, ...(next ? { next } : {}) })),
        current_draft: m.draft,
        ...(m.draft_version ? { current_draft_version: m.draft_version } : {}),
        ...(m.draft_author ? { current_draft_author: m.draft_author } : {}),
        ...(saved ? { recovered_results: saved.results } : {}),
        instruction: (reviewItems?.length ? '仅只读核查 recovery_items 中的工作项，逐项列明证据、风险和恢复条件。结论仅供总控参考，不得派工、恢复执行或变更授权。' : '') +
          (saved ? '仅依据已有结果续答，禁止重跑或调用工具。概述发现，勿复制原始输出。'
          : '首条为议题，用户最新决定优先。共享证据仅供参考，可按位置复核。' + contextTail) }
      phase = 'runtime'
      const speechEvents = createProgressBroadcast(update => {
        if (phase !== 'runtime' || this.activeTurns.get(id) !== activeTurnEntry) return
        live()
        recordMeetingSpeech(this.store, id, turn, agent, update)
      }, { secrets })
      const result = await taskSteering(this.store).run(
        m.id,
        { agent_id: agent.id, label: `${agent.name} · 会议发言`, runtime: agent.runtime },
        steeringValidate,
        adapter,
        [agent.role, JSON.stringify(input), plain ? TEXT_OUTPUT : z.toJSONSchema(saved ? resumeAnswer : m.summary ? answer : discussionAnswer), signal, {
          ...settings.reasoning(agent), task_id: m.id, input_id: turn, output_finalized_by_host: true,
          prompt_purpose: 'meeting', mode: 'plan', output_mode: plain ? 'text' : 'legacy',
          context_protocol: plain ? (saved ? '依据已有结果直接续答。' : TEXT_PROTOCOL + '普通发言无需提交记录。交接给对方用 peer，等用户决定用 user，草稿成熟用 ready。') : saved ? '仅返回 text、next、draft 三字段 JSON，next 只能为 done、ready 或 user。仅 ready 可提交规划。禁止调用工具。'
            : MEETING_PROTOCOL_INSTRUCTIONS + (m.summary ? '' : discussionProtocol),
          on_progress: update => {
            if (update.state === 'completed' && update.message_id &&
              (update.kind === 'native_message' || update.kind === 'progress' && update.assistant_text)) {
              speechEvents.push({ ...update, plain_text: plain ? true : undefined })
              return
            }
            if (update.kind !== 'progress') return
            if (update.text.startsWith('AGY 正在启动会话')) stage('正在启动 AGY 会话')
            else if (update.text.startsWith('AGY 正在等待本轮输出')) stage('正在等待 AGY 回复')
          },
          attachments: inputs }, session],
      )
      phase = 'validation'
      await this.settleTurnSteering(id, turn)
      live()
      this.source(m)
      if (saved && !this.recovery(m)?.token) conflict('续答期间权限或配置变化。')
      const output: z.infer<typeof compatibleAnswer> = plain ? { ...decision, text: speech.parse(result.output) } : saved ? resumeAnswer.parse(result.output) : compatibleAnswer.parse(result.output)
      const review = m.summary ? 'none' : output.review ?? 'none'
      if (seen !== null && review !== 'none' && review !== 'resolved' && m.draft_author !== speaker)
        (m.reviews ??= []).push({ version: seen, author: speaker, verdict: review, text: output.text, at: now() })
      if (output.next === 'ready' && !output.draft && !m.draft) throw new Error('empty draft')
      const repeated = m.entries.slice(-2).some(entry => entry.author === speaker && entry.text.trim() === output.text.trim())
      const at = now()
      const submittedDraft = output.next !== 'done' && output.draft ? output.draft : undefined
      phase = 'storage'
      this.store.atomic(() => {
        const latest = this.store.get(rooms(id))
        if (signal.aborted || !latest || latest.version !== generation || latest.state !== 'discussing' || closed(latest))
          throw new Error('stale meeting turn')
        this.checkRecovery(latest)
        let steeredBoth = false
        for (const row of this.queuedRows(id)) {
          if (row.state !== 'steered') continue
          const outputInput = getOutputInput(this.store, id, row.id)
          const belongsToTurn = row.steered_into === turn || row.steering?.parent_input_id === turn || outputInput?.parent_input_id === turn
          if (!belongsToTurn) continue
          const receiptState = row.steering?.state
          if (outputInput?.state === 'cancelled') continue
          if (outputInput?.state === 'unknown' || receiptState === 'unknown' || receiptState === 'pending' || receiptState === 'queued') {
            this.saveQueued({ ...row, state: 'unknown', error: row.steering?.message || '引导接收结果未知，无法确认是否已产生副作用，未自动重发。' })
            continue
          }
          const needsStandaloneReply = !row.steering?.target.plain_text && row.steering?.target.capabilities?.intermediate !== 'native'
          if (receiptState === 'rejected' || (needsStandaloneReply && outputInput?.state === 'ended_without_answer')) {
            this.saveQueued({ ...row, state: 'queued', steered_into: undefined, steering: undefined, steering_key: undefined, steering_target_id: undefined, error: undefined })
            continue
          }
          this.recordQueued(m, row)
          if (row.addressed === 'planner' || row.addressed === 'orchestrator') m.lead = row.addressed
          if (row.addressed === 'both') delete m.lead
          steeredBoth ||= row.addressed === 'both'
        }
        m.evidence = evidence.merge(m.evidence)
        const entryIndex = m.entries.length
        // A request concerns this user turn only. A peer may close naturally after replying.
        const responding = !saved && !m.summary && m.entries.at(-1)?.author === 'user'
        const intent = responding ? output.participation : undefined
        const solo = intent === 'solo'
        if (solo) {
          m.both = steeredBoth = false
          if (output.next === 'peer') output.next = submittedDraft || m.draft ? 'ready' : 'done'
        } else if (output.next !== 'user' && (intent === 'joint' || intent === 'consult' && peerAvailable)) {
          output.next = 'peer'
        }
        let entryDraftVersion: number | undefined
        if (submittedDraft && submittedDraft !== m.draft && !m.confirmed_draft) {
          this.archiveLegacyDraft(m)
          if (submittedDraft !== m.draft) {
            const nextVersion = (m.draft_version ?? m.draft_history?.at(-1)?.version ?? 0) + 1
            m.draft = submittedDraft
            m.draft_version = nextVersion
            m.draft_author = speaker
            m.draft_history = [...(m.draft_history ?? []), {
              version: nextVersion,
              content: submittedDraft,
              author: speaker,
              author_name: agent.name,
              at,
              entry_index: entryIndex,
            }]
          }
          entryDraftVersion = m.draft_version
        }
        const rootIntermediate = assistantMessages(this.store, id, turn).filter(msg => msg.kind === 'intermediate')
        m.entries.push({
          author: speaker, name: agent.name, text: output.text, next: output.next, at,
          ...(delivered.size ? { previewed_images: { profile, hashes: [...delivered] } } : {}),
          ...(intent ? { participation: intent } : {}),
          ...(review !== 'none' ? { review, reviewed_version: seen } : {}),
          ...(submittedDraft && entryDraftVersion ? { draft: submittedDraft, ...(entryDraftVersion ? { draft_version: entryDraftVersion } : {}) } : {}),
          ...(turnReceipts.length ? { receipts: turnReceipts.slice(-32) } : {}),
          ...(rootIntermediate.length ? { assistant_messages: rootIntermediate } : {}),
        })
        if (!saved && !m.summary) applyReview(m, pending, speaker, review, seen, entryIndex)
        // A factual follow-up can move back to the project with the speaker's answer.
        // Do not clear the question or force the room to consume the remaining turns.
        const reportQuestions = m.isolated && !m.conclusion_version && !pendingObjections(m).length &&
          !m.entries.some(e => e.author === 'user') && review !== 'question' && (output.next === 'done' || output.next === 'ready')
        if (!saved && !m.summary && m.unresolved?.length && !solo && output.next !== 'user' && !reportQuestions)
          m.entries[entryIndex]!.next = output.next = 'peer'
        if (saved) {
          this.store.afterCommit(() => this.forget(id))
          delete m.resuming
          m.both = false
        }
        const wasSummary = m.summary
        m.summary = false
        if (steeredBoth) m.both = true
        m.spoken = (m.spoken ?? m.budget - m.remaining) + 1
        m.remaining = Math.max(0, m.remaining - 1)
        m.round_limit = m.spoken + m.remaining
        if (output.next === 'peer' && !wasSummary && m.lead) m.lead = peer
        m.speaker = peer
        if (output.next === 'user') {
          m.question_owner = speaker
          m.both = false
          m.state = 'waiting'
        } else if (wasSummary && !steeredBoth) {
          m.both = false
          m.state = output.next === 'ready' ? 'ready' : output.next === 'done' ? 'idle' : 'paused'
        } else if (m.both) {
          m.both = false
          if (!m.remaining) m.state = 'paused'
        } else if (output.next === 'ready') {
          m.state = 'ready'
        } else if (output.next === 'done') {
          m.state = 'idle'
        } else if (!m.remaining) {
          m.state = 'paused'
        }
        if (m.unresolved?.length && m.state !== 'waiting' && !(m.remaining && reportQuestions)) {
          if (!m.remaining) m.state = 'paused'
          else if (!wasSummary && !saved && !solo) m.state = 'discussing'
          else { m.state = 'waiting'; m.question_owner = speaker }
        }
        if (m.state === 'discussing' && repeated && !responding) {
          m.state = 'paused'
          m.error = '同一成员重复发言，已暂停。可补充要求或请总控总结会议。'
        }
        m.end_reason = m.state === 'waiting' ? 'waiting_user' : m.state === 'ready' ? 'ready_for_review'
          : m.state === 'idle' ? 'speaker_done' : m.state === 'paused' ? (m.error ? 'repeated' : 'budget_exhausted') : undefined
        const nextQueued = !m.question_owner && !m.error && this.queuedRows(id).find(row => row.state === 'queued')
        if (nextQueued) {
          this.consumeQueued(m, nextQueued)
        } else if (m.auto_return && !(m.isolated && pendingMeetingInput(this.store, m.id)) &&
          (m.state === 'ready' || m.state === 'idle' ||
          (!m.conclusion_version && m.state === 'paused' && recoveryReviewKind(m)))) {
          this.postConclusionNote(m, 'auto')
        }
        this.save(m)
      })
    } catch (error) {
      if (!signal.aborted) this.failedSaves.set(id, generation)
      const turnId = this.activeTurns.get(id)?.generation === generation ? this.activeTurns.get(id)?.turnId : undefined
      if (turnId && !signal.aborted) await this.settleTurnSteering(id, turnId)
      this.persistPause(() => {
        const latest = this.store.get(rooms(id))
        if (signal.aborted || !latest || latest.version !== generation || latest.state !== 'discussing' || closed(latest)) {
          this.failedSaves.delete(id)
          return
        }
        if (turnId) {
          for (const row of this.queuedRows(id)) {
            if (row.state !== 'steered') continue
            if (row.steered_into !== turnId && row.steering?.parent_input_id !== turnId && getOutputInput(this.store, id, row.id)?.parent_input_id !== turnId) continue
            if (row.steering?.state === 'rejected') {
              this.saveQueued({ ...row, state: 'queued', steered_into: undefined, steering: undefined, steering_key: undefined, steering_target_id: undefined, error: undefined })
            } else if (row.steering?.state === 'delivered') {
              this.recordQueued(latest, row)
            } else {
              this.saveQueued({ ...row, state: 'unknown', error: row.steering?.message || '引导接收结果未知，未自动重发。' })
            }
          }
        }
        const queuedDuringFinalization = latest.finalizing && this.queuedRows(id).find(row => row.state === 'queued')
        latest.state = latest.finalizing ? 'ready' : 'paused'
        delete latest.finalizing
        latest.end_reason = 'turn_failed'
        delete latest.resuming
        latest.error_kind = error instanceof ClusterError && error.code === 'meeting_review_invalid' ? 'review_invalid'
          : databaseError(error) ? 'storage'
          : error instanceof ClusterError || error instanceof z.ZodError || error instanceof OutputFormatError || error instanceof AttachmentError
            ? 'validation' : phase
        latest.error = latest.error_kind === 'storage' ? storageFailure
          : latest.error_kind === 'review_invalid' && error instanceof ClusterError ? redactText(error.message, { secrets, maxLength: 640 })
          : meetingErrorMessage(latest.speaker, error, secrets)
        if (completedEvidence) latest.evidence = completedEvidence.merge(latest.evidence)
        if (queuedDuringFinalization) this.consumeQueued(latest, queuedDuringFinalization)
        const results = latest.error_kind === 'review_invalid' ? [] : [...investigation, ...tests.slice(-4)]
        if (results.length) latest.recovery_until = Date.now() + recoveryTTL
        if (results.length) latest.failed_summary = turnReceipts.filter(r => r.kind !== 'native').slice(-8)
          .map(r => redactText(r.tool, { secrets, maxLength: 280 })).join('；')
        this.save(latest)
        this.store.afterCommit(() => {
          this.forget(id)
          if (!results.length || !binding) return
          const timer = setTimeout(() => this.forget(id), recoveryTTL)
          timer.unref()
          this.recoveries.set(id, { token: randomUUID(), version: latest.version, binding, results, evidence: this.evidenceRevision(latest),
            expires: latest.recovery_until!, timer })
        })
      })
    } finally {
      if (this.progress.get(id)?.generation === generation) this.progress.delete(id)
      if (this.activeTurns.get(id)?.generation === generation) this.activeTurns.delete(id)
    }
  }
}
