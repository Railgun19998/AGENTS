/** Task chat keeps delivery receipts on messages and renders actual master replies separately. */
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { usePoll } from './api.ts'
import { usePagePoll, usePageScroll, usePageSlot, usePageState } from './page-cache.ts'
import { usePanel } from './provider.tsx'
import { Button, Icon, Modal } from './controls.tsx'
import { Message, useConversationDeletion } from './cluster-actions.tsx'
import { GuidanceComposer } from './task-steering.tsx'
import { DEFAULT_CHAT_REPLIES, DEFAULT_CHAT_DISPATCH, roleName, type AgentProfile, type ChatReplies } from '../cluster/configuration-model.ts'
import { AttachmentImages, imageIndex, messageImages } from './attachment-images.tsx'
import { acceptanceText, taskTitle, taskStatus, canResendTaskMessage, type ClusterEvent, type PlanStep, type TaskGroupDetail, type TaskMessage } from '../cluster/model.ts'
import { sessionEventLabel } from './worker-session.tsx'
import type { SteeringReceipt } from '../cluster/steering.ts'
import type { ClusterApi } from '../app/cluster-http.ts'
import STYLES from './fluent.css?raw'
import type { ChatToolEvent } from '../cluster/chat-tools.ts'
import { ChatApprovals } from './task-approvals.tsx'
import { ResourceWait, WorkspaceNotice } from './resource-wait.tsx'
import { MessageContent } from './message-content.tsx'
import type { VisualBlock } from '../cluster/visual-model.ts'
import { MessageStatus } from './chat-status.tsx'
import { FileChangesCard } from './file-changes.tsx'
import { TaskLiveProvider, taskPollDelay, useTaskLive } from './task-live.tsx'
import type { Conversation } from '../cluster/conversations.ts'
import { qqDeliveryLabel } from '../cluster/qq-model.ts'
import { AgentAvatar } from './agent-avatar.tsx'
import { useMessageOutbox } from './message-outbox.ts'
import { messageLabels, steeringLabel, steeringStatus } from './steering-status.ts'
import type { AssistantMessage } from '../cluster/assistant-messages.ts'
import type { ProgressBroadcast } from '../cluster/progress-broadcast.ts'
import { progressPreview, startupNotice, useProgressTranslations } from './conversation-feed.ts'
import { inputWork, type ChatMessage, type WorkState } from './chat-message.ts'
import { HybridContextDrawer, resolvePlanStepStatus } from './context-drawer.tsx'
import { InvitedMeetingCard, InvitedMeetings, TaskMeetingNotice } from './meetings.tsx'
import type { Consultation } from '../cluster/consultations.ts'
import type { PlanningDiagnostic } from '../cluster/planning-error.ts'
export type { ChatMessage } from './chat-message.ts'

const EVENTS: Record<string, string> = { 'planning.queued': '已收到指令', 'self_check.queued': '已收到自检指令',
  'planning.started': '开始处理指令', 'planning.failed': '总控调用失败；这条历史记录没有保存具体原因。',
  'plan.revised': '已保存正式计划', 'execution.prepared': '已保存执行范围',
  'revision.proposed': '主计划修订待确认', 'revision.cancelled': '已放弃本次修订，保留原计划',
  'revision.expired': '修订确认已失效，保留原计划',
  'revision.rejected': '本次修订已拒绝，保留原计划', 'revision.applied': '主计划修订已生效', 'execution.rework': '已安排返工',
  'execution.blocked': '执行启动检查受阻', 'orchestrator.notice_failed': '总控未能完成本轮汇报',
  'approval.approved': '已确认阶段', 'approval.rejected': '已退回修改', 'task.cancelling': '正在取消任务', 'task.cancelled': '已取消任务并撤销授权，未交付' }
export function orchestratorName(profiles?: readonly AgentProfile[]): string {
  return profiles?.find(profile => profile.id === 'orchestrator')?.name.trim() || roleName('orchestrator')
}
function profileName(profiles: readonly AgentProfile[], agentId?: string): string | undefined {
  return agentId ? profiles.find(profile => profile.id === agentId)?.name.trim() || undefined : undefined
}
export function assistantChatMessage(message: AssistantMessage): ChatMessage {
  const agentId = message.agent_id ?? 'orchestrator'
  return { key: 'assistant:' + message.id, sourceKey: 'assistant:' + message.id, order: message.seq, at: message.created_at,
    author: message.agent_name || roleName(message.role ?? agentId), agentId, text: message.text, blocks: message.blocks, kind: '中间答复', scopeId: message.scope,
    source: '助手消息 ' + message.id + ' · 输入 ' + message.input_id, busy: message.state === 'streaming',
    status: message.state === 'interrupted' ? '答复生成已中断，已产生正文保留' : undefined }
}
const MESSAGE_STATE = { queued: messageLabels.queued, running: '总控正在处理', replied: '总控已回复', failed: '总控回复失败', unknown: messageLabels.unknown, cancelled: '已停止处理', steering: messageLabels.steering, steered: '已转为引导', withdrawn: messageLabels.withdrawn }
const CONTROL_STATE = { review_evidence: '宿主已核对验收记录', dispatch_verification: '已按原授权申请独立补验', replan: '已提交计划调整请求', resume: '已通过原授权校验并提交恢复',
  deliver: '总控决定正式交付', deliver_with_issues: '总控决定带已知问题交付', rework_steps: '总控已指定返工工作项',
  approve_plan_and_execution: '已确认计划与执行范围并提交执行',
  pause: '已暂停任务，保留原计划与授权', stop: '已请求取消任务，撤销授权后不再交付', approve_plan: '已确认当前计划', approve_execution: '已确认当前执行范围',
  reject_plan: '已退回当前计划', reject_execution: '已退回当前执行范围', approve_delivery: '已确认交付并完成任务', reject_delivery: '已退回交付，等待修改要求' }
function original(entry: MemoryEntry, profiles: readonly AgentProfile[], content = entry.content): ChatMessage | undefined {
  if (entry.scope || !(entry.kind.startsWith('user.') || entry.kind === 'plan' || entry.kind === 'agent.reply' && entry.role === 'orchestrator')) return
  let text = content
  if (entry.kind === 'plan') {
    text = '计划详情暂不可用，可展开原始文本查看已保存的记录。'
    try {
      const plan = JSON.parse(content)
      if (Array.isArray(plan.steps)) text = (plan.changes?.reason ? '主计划 v' + plan.revision + ' · ' + plan.changes.reason + '\n\n' : '') + plan.steps.map((step: PlanStep, index: number) =>
        (index + 1) + '. ' + roleName(step.role) + '：' + step.title + '\n验收：' + acceptanceText(step) + (step.depends_on?.length ? '\n依赖：' + step.depends_on.join('、') : '')
        + (step.reuse_artifact_ids?.length ? '\n复用后重新验证 · ' + step.reuse_artifact_ids.join('、') : '')
        + (step.reference_artifact_ids?.length ? '\n本步仅供参考 · ' + step.reference_artifact_ids.join('、') : '')).join('\n\n')
    } catch { /* Unreadable plan data stays behind the explicit raw-text disclosure. */ }
  }
  const user = entry.kind.startsWith('user.')
  const agentId = user ? undefined : entry.agent_id ?? (entry.kind === 'plan' && entry.role === 'planner' ? 'planner' : entry.role === 'orchestrator' || entry.kind === 'plan' ? 'orchestrator' : undefined)
  const author = user ? '你' : profileName(profiles, agentId) ?? (entry.role === 'planner' ? '规划 Agent' : entry.role ? roleName(entry.role) : '系统')
  return { key: 'memory:' + entry.seq, sourceKey: entry.key, order: entry.seq, at: entry.at, author, text, agentId,
    ...(entry.kind === 'plan' ? { displayText: '已保存工作计划，点击查看详情。', originalText: content } : {}),
    kind: entry.kind === 'plan' ? '工作计划' : user ? '用户消息' : '角色消息', user, blocks: entry.blocks, fileChangesRef: entry.file_changes_ref, source: '原文 #' + entry.seq }
}
/** Reassemble ordered plan memory parts for display without changing the saved originals. */
export function conclusionCards(rows: { id: string; version: number; text: string; at: string; order: number; key: string; replaced?: number }[]): ChatMessage[] {
  const groups = new Map<string, Map<number, typeof rows[number]>>()
  for (const row of rows) {
    const versions = groups.get(row.id) ?? new Map<number, typeof row>()
    groups.set(row.id, versions)
    const part = versions.get(row.version)
    if (part) part.text += row.text
    else versions.set(row.version, { ...row })
  }
  return [...groups.values()].flatMap(versions => {
    const ordered = [...versions.values()].sort((a, b) => a.version - b.version)
    const latest = ordered.pop()!
    if (latest.replaced) return []
    return [{ key: latest.key, sourceKey: latest.key, order: latest.order, at: latest.at, author: '会议室',
      text: latest.text, kind: '讨论结论 v' + latest.version, source: '会议结论', conclusionHistory: ordered }]
  })
}
function originalMessages(entries: MemoryEntry[], profiles: readonly AgentProfile[], images: ReturnType<typeof imageIndex>, projectId?: string): ChatMessage[] {
  const messages: ChatMessage[] = [], plans = new Map<string, { entry: MemoryEntry; offset: number }[]>()
  messages.push(...conclusionCards(entries.flatMap(entry => {
    const id = entry.meeting_id ?? /^meeting:([^:]+):/.exec(entry.key)?.[1]
    return !entry.scope && entry.actor === 'meeting' && id ? [{ id, version: entry.conclusion_version ?? 1,
      replaced: entry.superseded_by, text: entry.content, at: entry.at, order: entry.seq, key: 'memory:' + entry.seq }] : []
  })))
  const planVisuals = entries.filter(entry => !entry.scope && entry.kind === 'agent.reply' && entry.key.startsWith('plan-visual:'))
  const merged = new Set<number>()
  for (const entry of entries) {
    if (planVisuals.includes(entry)) continue
    const part = !entry.scope && entry.kind === 'plan' && /^(plan:.+):(\d+)$/.exec(entry.key)
    if (part) {
      const parts = plans.get(part[1]!) ?? []
      parts.push({ entry, offset: Number(part[2]) }); plans.set(part[1]!, parts)
    } else {
      const message = original(entry, profiles)
      if (message?.user) message.images = messageImages(entry, images)
      if (message && entry.actor === 'orchestrator' && entry.recovery_meeting_id && projectId)
        message.invitedMeeting = { projectId, id: entry.recovery_meeting_id }
      if (message) messages.push(message)
    }
  }
  for (const parts of plans.values()) {
    parts.sort((a, b) => a.offset - b.offset)
    let content = '', contiguous = true
    for (const part of parts) {
      if (part.offset !== content.length) { contiguous = false; break }
      content += part.entry.content
    }
    // A page may start with a trailing part; wait until its earlier history is loaded.
    if (!contiguous) continue
    const message = original(parts[0]!.entry, profiles, content)!
    message.source = parts.map(part => '原文 #' + part.entry.seq).join('、')
    const first = parts[0]!.entry
    const visual = planVisuals.find(entry => !merged.has(entry.seq) && entry.thread_id && entry.turn_id
      && entry.thread_id === first.thread_id && entry.turn_id === first.turn_id)
    if (visual) {
      merged.add(visual.seq)
      message.text += '\n\n' + visual.content
      message.blocks = visual.blocks
      message.originalText = content + '\n\n' + visual.content
      message.source += '、原文 #' + visual.seq
    }
    messages.push(message)
  }
  for (const entry of planVisuals) if (!merged.has(entry.seq)) {
    const message = original(entry, profiles)
    if (message) messages.push({ ...message, displayText: '已保存工作计划，点击查看详情。' })
  }
  return messages
}
function chatWorkItem(step: ClusterEvent['data']): ChatMessage['workItem'] {
  return typeof step.step_index === 'number' && Number.isInteger(step.step_index) && step.step_index > 0
    ? { id: String(step.ticket_id ?? step.step_index), index: step.step_index, title: String(step.step_title ?? ''),
      attempt: typeof step.attempt === 'number' && step.attempt > 1 ? step.attempt : 1 } : undefined
}
function taskWork(events: ClusterEvent[], detail?: TaskGroupDetail) {
  const states = new Map<string, WorkState | undefined>()
  const pending = new Set(detail?.native_requests?.filter(request => request.state === 'pending').map(request => request.assignment_id))
  for (const event of events) {
    const data = event.data
    if (event.type.startsWith('conversation.') && typeof data.id === 'string')
      states.set(data.id, inputWork(String(data.state), pending.has(data.id)))
    if (event.type === 'planning.failed' && typeof data.job_id === 'string') states.set(data.job_id, 'failed')
  }
  const job = detail?.task.planning
  if (job && !states.has(job.id)) states.set(job.id, inputWork(job.state, pending.has(job.id)))
  const running = ({ parent_input_id, target }: SteeringReceipt) => {
    if (parent_input_id && states.has(parent_input_id)) return states.get(parent_input_id) === 'running'
    if (!detail || !target.ticket_id || !target.attempt || ['cancelled', 'cancelling', 'completed'].includes(detail.task.stage)) return false
    const item = detail.work_items.find(row => row.id === target.ticket_id)
    const participant = detail.participants?.find(row => row.ticket_id === target.ticket_id)
    return item?.attempts === target.attempt && !item.outcome && resolvePlanStepStatus(detail, participant, item).tone === 'active'
  }
  return { states, running }
}
function eventMessages(event: ClusterEvent, profiles: AgentProfile[], images: ReturnType<typeof imageIndex>, work: ReturnType<typeof taskWork>, projectId?: string): ChatMessage[] {
  const data = event.data, base = { order: event.seq, at: event.at, source: '事件 #' + event.seq + ' · 任务版本 ' + event.version }
  const workItem = chatWorkItem(data)
  const { running } = work
  const master = profiles.find(profile => profile.id === 'orchestrator')
  const masterName = orchestratorName(profiles)
  if (['collaboration.peer_question', 'collaboration.peer_reply', 'collaboration.peer_unavailable'].includes(event.type)) {
    const { question_id: questionId, agent_id: agentId, recipient_agent_id: recipientAgentId, text } = data
    if (typeof text !== 'string' || !text.trim() || typeof questionId !== 'string' || !questionId.trim()) return []
    const key = 'event:' + event.seq
    if (event.type === 'collaboration.peer_unavailable') return [{ ...base, key, text, author: '系统',
      kind: '状态记录', peer: { type: 'unavailable', questionId } }]
    if (typeof agentId !== 'string' || !agentId.trim() || typeof recipientAgentId !== 'string' || !recipientAgentId.trim()) return []
    const author = typeof data.agent_name === 'string' && data.agent_name.trim() || profileName(profiles, agentId) || agentId
    const name = typeof data.recipient_name === 'string' && data.recipient_name.trim() || profileName(profiles, recipientAgentId) || recipientAgentId
    const recipient = name + (typeof data.recipient_title === 'string' ? '·' + data.recipient_title : '')
    const question = event.type === 'collaboration.peer_question'
    return [{ ...base, key, workItem, author, agentId, recipient, recipientAgentId, text, originalText: '@' + recipient + ' ' + text,
      kind: question ? '成员提问' : data.mode === 'original' ? '原会话答复' : data.mode === 'context' ? '据工作记录答复' : data.mode === 'session' ? '原会话只读分支' : data.mode === 'active' ? '执行中答复' : '成员答复',
      peer: { type: question ? 'question' : 'reply', questionId } }]
  }
  if (event.type === 'collaboration.progress') {
    if (typeof data.text !== 'string' || !['progress', 'thinking', 'native_message'].includes(String(data.kind))) return []
    const agentId = typeof data.agent_id === 'string' ? data.agent_id : undefined
    const inputId = typeof data.input_id === 'string' ? data.input_id : undefined
    return [{ ...base, key: 'event:' + event.seq, text: data.text,
      author: typeof data.agent_name === 'string' && data.agent_name.trim() ? data.agent_name : profileName(profiles, agentId) ?? (typeof data.role === 'string' ? roleName(data.role) : 'Agent'),
      agentId, workItem, inputId, workState: inputId ? work.states.get(inputId) : undefined,
      kind: data.kind === 'native_message' ? '原生消息' : data.kind === 'thinking' ? '思考摘要' : '过程同步', progress: data as unknown as ProgressBroadcast }]
  }
  if (event.type === 'delivery.completed' || event.type === 'delivery.rejected') return [{ ...base, key: 'delivery:' + event.seq,
    author: '任务流程', kind: '交付回执', text: event.type === 'delivery.rejected' ? '你已退回交付，可补充修改要求并交给总控安排返工。'
      : data.master_decision === 'deliver_with_issues' ? '总控决定带已知问题交付，任务已完成。'
      : data.master_decision === 'deliver' ? '总控决定正式交付，任务已完成。'
      : data.automatic ? '任务已完成，交付成果已保留。' : '你已确认交付，任务已完成。' }]
  if (event.type === 'native.session.paused' || event.type === 'native.rework_session_unavailable') {
    const step = !workItem && typeof data.step_id === 'string' ? data.step_id + ' · ' : ''
    return [{ ...base, key: 'event:' + event.seq, author: '宿主', kind: '会话回执', workItem,
      failure: event.type === 'native.session.paused', text: step + sessionEventLabel(event) }]
  }
  if (event.type === 'self_check.result' && data.status !== 'unchecked') return [{ ...base, key: 'self-check:' + String(data.agent_id),
    author: masterName, agentId: 'orchestrator', text: `${String(data.agent_name ?? data.role)}：${data.status === 'reachable' ? '可达' : '不可达'}。${String(data.detail ?? '')}`,
    kind: '可达性回执', failure: data.status === 'unreachable' }]
  if (event.type.startsWith('conversation.')) {
    const message = data as unknown as TaskMessage
    const rejection = message.control_rejection, host = rejection?.host_receipt
    const delivery = qqDeliveryLabel(message.qq?.delivery)
    const replyStatus = rejection
      ? [rejection.action === 'resume' ? '未恢复执行' : '交付暂未完成', !host && !message.reply?.includes(rejection.reason) && rejection.reason, delivery].filter(Boolean).join(' · ')
      : message.control?.action === 'resume' && message.control.review_ticket_ids?.length
      ? ['已解除暂停，未派发工作。请在计划详情中逐项核对并接续。', delivery].filter(Boolean).join(' · ')
      : message.control?.action === 'resume' && message.control.fresh_ticket_ids?.length
      ? ['已申请在原计划内为原工作项新建会话，启动结果见工作项回执', delivery].filter(Boolean).join(' · ')
      : delivery ?? (message.control ? CONTROL_STATE[message.control.action]
        : message.forwarded ? '转交给' + message.forwarded.target.label + '：' + steeringLabel(message.forwarded, running(message.forwarded)) : undefined)
    const steered = ['steered', 'unknown'].includes(message.state) && message.steering ? message.steering : undefined
    const sent: ChatMessage = { ...base, key: 'message:' + message.id, at: message.created_at, author: '你', recipient: steered ? steered.target.label : masterName,
      recipientAgentId: steered ? steered.target.agent_id : 'orchestrator',
      images: messageImages(message, images),
      text: message.text, user: true, kind: message.qq ? '来自 QQ' : '用户消息', pending: ['queued', 'steering', 'withdrawn'].includes(message.state),
      ...(steered ? { ...steeringStatus(steered, running(steered), event.at), detail: steered.message } : {
        busy: message.state === 'running', statusAt: message.error ? event.at : undefined,
        status: host ? '宿主已返回处理结果' : message.state === 'unknown' && message.error ? message.error
          : MESSAGE_STATE[message.state] + (message.error ? '：' + message.error : '') }) }
    return [sent, ...(message.reply ? [{ ...base, key: 'message-reply:' + message.id, inputId: message.id, author: host ? '宿主' : masterName, agentId: host ? undefined : 'orchestrator',
      text: message.reply, blocks: message.blocks, kind: host ? '操作回执' : '总控回复',
      ...(!message.control && message.forwarded && !delivery ? steeringStatus(message.forwarded, running(message.forwarded)) : {}),
      // The controller can request a new plan, but only a saved candidate is ready for approval.
      ...(message.control?.action === 'replan' ? { displayText: '查看总控的计划调整说明' } : {}),
      ...(message.invited_meeting_id && projectId ? { invitedMeeting: { projectId, id: message.invited_meeting_id, topic: message.invited_meeting_topic } } : {}),
      status: replyStatus }] : [])]
  }
  if (event.type.startsWith('steering.')) {
    const receipt = data as unknown as SteeringReceipt
    if (!receipt.id || !receipt.target) return []
    if (receipt.key.startsWith('queue-steer:')) return []
    const forwarded = receipt.key.startsWith('conversation-forward:')
    return [{ ...base, at: receipt.submitted_at ?? event.at, key: 'steering:' + receipt.id, author: forwarded ? masterName : '你', agentId: forwarded ? 'orchestrator' : undefined, recipient: receipt.target.label, recipientAgentId: receipt.target.agent_id,
      text: receipt.text, displayText: forwarded ? '请按补充要求继续处理。' : undefined, kind: forwarded ? '转交要求' : '直接消息', user: !forwarded,
      images: forwarded ? undefined : messageImages(receipt, images),
      ...steeringStatus(receipt, running(receipt), event.at), detail: receipt.message, source: base.source + ' · 执行尝试 ' + (receipt.target.assignment_id ?? '') }]
  }
  if (['collaboration.command', 'collaboration.started', 'collaboration.reply', 'collaboration.question'].includes(event.type)) {
    if (typeof data.text !== 'string') return []
    const command = event.type === 'collaboration.command'
    const started = event.type === 'collaboration.started', question = event.type === 'collaboration.question'
    const saved = data.chat_replies as ChatReplies | undefined
    const workerAgentId = typeof data.agent_id === 'string' ? data.agent_id : undefined
    const replies = profiles.find(profile => profile.id === data.agent_id)?.chat_replies ?? saved ?? DEFAULT_CHAT_REPLIES
    const agent = typeof data.agent_name === 'string' && data.agent_name.trim() ? data.agent_name : profileName(profiles, workerAgentId) ?? (typeof data.role === 'string' ? roleName(data.role) : '子 Agent')
    const status = command ? `${master?.chat_dispatch ?? DEFAULT_CHAT_DISPATCH} @${agent}` : started ? '收到' : question ? `有问题需要${masterName}确认。`
      : data.state === 'ready' ? replies.success : ['blocked', 'failed'].includes(String(data.state)) ? replies.failure : `已向${masterName}提交回复。`
    const startup = sessionEventLabel(event)
    const displayText = startup ? status + ' · ' + startup : status
    return [{ ...base, key: 'event:' + event.seq, workItem, author: command ? masterName : agent, agentId: command ? 'orchestrator' : workerAgentId, recipient: command ? agent : masterName, recipientAgentId: command ? workerAgentId : 'orchestrator', text: data.text, blocks: Array.isArray(data.blocks) ? data.blocks as VisualBlock[] : undefined, displayText, receipt: started || data.host_receipt === true,
      kind: command ? '任务指令' : started ? '开始执行' : question ? '工作项提问'
        : data.state === 'ready' ? '工作项完成' : data.state === 'blocked' ? '工作项受阻' : data.state === 'failed' ? '工作项失败' : '工作项回复',
      source: base.source + ' · 工作项 ' + String(data.ticket_id) + ' · 执行尝试 ' + String(data.assignment_id) + (data.thread_id ? ' · 会话 ' + String(data.thread_id) : '') }]
  }
  if (!EVENTS[event.type]) return []
  const diagnostic = data.diagnostic as PlanningDiagnostic | undefined
  const phases: Record<string, string> = { prepare: '准备上下文', runtime: '调用运行时', output: '处理返回结果', save: '保存结果' }
  const failureDetails = diagnostic ? (diagnostic.initial_failure ? '\n首次未通过 · ' + diagnostic.initial_failure : '')
    + '\n失败阶段：' + (phases[diagnostic.phase ?? ''] ?? '未知')
    + (diagnostic.name ? ' · ' + diagnostic.name : '') + (diagnostic.code ? ' · ' + diagnostic.code : '') : ''
  const count = diagnostic?.issue_count ?? 0
  const issues = event.type === 'planning.failed' && count ? diagnostic?.issues : undefined
  const detail = issues?.length ? issues.map(issue => (issue.path || '结果') + ' · ' + issue.message).join('\n')
    + (issues.length < count ? `\n共 ${count} 项，以上为分组抽取的 ${issues.length} 项。` : '') : undefined
  const text = event.type === 'orchestrator.notice_failed' && data.source === 'delivery.completed' && typeof data.reason === 'string'
    ? data.reason : ['execution.blocked', 'orchestrator.notice_failed'].includes(event.type)
    ? (typeof data.reason === 'string' ? `${typeof data.category === 'string' ? data.category : EVENTS[event.type]}：${data.reason}` : `${EVENTS[event.type]}，请查看任务阻塞原因。`)
    : event.type === 'planning.failed' && data.revision === true
    ? '修订失败，原计划仍然有效。' + (data.reason ?? '') + failureDetails
    : event.type === 'planning.failed' && typeof data.reason === 'string'
    ? '本次总控调用失败：' + data.reason + failureDetails + '\n可以继续询问故障原因；点击“重试原任务”才会重新处理原目标。'
    : event.type === 'execution.rework' ? '已安排第 ' + data.round + ' 轮返工' + (Array.isArray(data.steps) ? ' · 责任步骤 ' + data.steps.join('、') : '')
    : event.type === 'revision.applied' && data.revision ? `主计划 v${data.revision} 已生效`
    : event.type === 'revision.proposed' && data.revision ? `已生成主计划 v${data.revision}`
    : EVENTS[event.type] + (data.stage ? ' · ' + String(data.stage) : '')
  return [{ ...base, key: 'event:' + event.seq, author: event.type.startsWith('planning.') ? masterName : '系统',
    agentId: event.type.startsWith('planning.') ? 'orchestrator' : undefined,
    text, detail, kind: '状态记录', inputId: typeof data.job_id === 'string' ? data.job_id : undefined,
    workState: event.type === 'task.cancelling' || event.type === 'task.cancelled' ? 'cancelled' : undefined,
    failure: ['planning.failed', 'execution.blocked', 'orchestrator.notice_failed'].includes(event.type) }]
}
type Activity = ClusterApi['GET task-groups/:id/activity']['response']
type MemoryEntry = Activity['entries'][number]
type ActivitySnapshot = Activity & { history_revision: number }
/** Starts at the newest page, then drains forward pages and prepends older pages without losing live updates. */
function useConversation(id: string) {
  const { call } = usePanel()
  const task = useTaskLive(id)
  const saved = usePageSlot<ActivitySnapshot>('thread:' + id, 'activity')
  const create = () => ({ id, initialized: false, events: new Map<number, ClusterEvent>(), entries: new Map<number, MemoryEntry>(),
    messages: new Map<string, { seq: number; active: boolean }>(),
    delivery_failure: undefined as number | undefined, communication: undefined as Activity['communication'],
    next_event: 0, next_entry: 0, before_event: 0, before_entry: 0, has_older: false, loading: false, history_revision: 0,
    snapshot: undefined as ActivitySnapshot | undefined })
  const ref = useRef(create())
  if (ref.current.id !== id) ref.current = create()
  const feed = ref.current
  const [loading, setLoading] = useState(false), [failure, setFailure] = useState('')
  function merge(page: Activity) {
    feed.communication = page.communication; feed.delivery_failure = page.delivery_failure
    for (const event of page.events) {
      feed.events.set(event.seq, event)
      const message = event.data as unknown as TaskMessage
      if (event.type.startsWith('conversation.') && message.id && event.seq > (feed.messages.get(message.id)?.seq ?? 0))
        feed.messages.set(message.id, { seq: event.seq, active: ['queued', 'running', 'steering'].includes(message.state)
          || ['pending', 'queued'].includes(message.steering?.state ?? '') })
    }
    for (const entry of page.entries) feed.entries.set(entry.seq, entry)
    feed.next_event = Math.max(feed.next_event, page.next_event); feed.next_entry = Math.max(feed.next_entry, page.next_entry)
  }
  const poll = usePoll(async () => {
    // Rebuild private indexes from the last committed page. An old poll can only mutate its own maps.
    if (!feed.initialized && saved.data) {
      const page = saved.data
      merge(page)
      Object.assign(feed, { initialized: true, snapshot: page, history_revision: page.history_revision,
        before_event: page.before_event, before_entry: page.before_entry, has_older: page.has_older })
    }
    if (!feed.initialized) {
      const page = await call('GET task-groups/:id/activity', { id, query: { latest: '1', view: 'chat' } })
      merge(page); Object.assign(feed, { initialized: true, before_event: page.before_event, before_entry: page.before_entry, has_older: page.has_older })
    } else {
      let page: Activity
      do {
        page = await call('GET task-groups/:id/activity', { id, query: { after_event: feed.next_event, after_entry: feed.next_entry, view: 'chat' } })
        merge(page)
        // A live question can open or close without changing the task version.
        if (task.data && page.events.some(event => event.version > task.data!.task.version ||
          event.type.startsWith('orchestrator.question_'))) await task.reload()
      } while (page.has_more)
    }
    const previous = feed.snapshot
    if (previous && previous.delivery_failure === feed.delivery_failure && previous.events.length === feed.events.size && previous.entries.length === feed.entries.size
      && previous.next_event === feed.next_event && previous.next_entry === feed.next_entry
      && previous.has_older === feed.has_older && previous.history_revision === feed.history_revision
      && JSON.stringify(previous.communication) === JSON.stringify(feed.communication)) return previous
    return feed.snapshot = { delivery_failure: feed.delivery_failure, events: [...feed.events.values()].sort((a, b) => a.seq - b.seq),
      entries: [...feed.entries.values()].sort((a, b) => a.seq - b.seq), communication: feed.communication,
      next_event: feed.next_event, next_entry: feed.next_entry, before_event: feed.before_event, before_entry: feed.before_entry,
      has_more: false, has_older: feed.has_older, history_revision: feed.history_revision }
  }, [id], () => feed.communication || [...feed.messages.values()].some(message => message.active) ? 1000 : taskPollDelay(task.data), saved)
  async function older(beforeMerge: (revision: number) => void, questionId?: string) {
    if (!feed.initialized || !feed.has_older || feed.loading) return false
    feed.loading = true; setLoading(true); setFailure('')
    try {
      // A reply can arrive several pages after its question. Only a deliberate jump reads past one page.
      do {
        const before = feed.before_event
        const page = await call('GET task-groups/:id/activity', { id, query: { latest: '1', before_event: before, before_entry: feed.before_entry, view: 'chat' } })
        if (ref.current !== feed) return false
        beforeMerge(++feed.history_revision)
        merge(page); feed.before_event = page.before_event; feed.before_entry = page.before_entry; feed.has_older = page.has_older
        if (!questionId || feed.before_event >= before || page.events.some(event =>
          event.type === 'collaboration.peer_question' && event.data.question_id === questionId)) break
      } while (feed.has_older)
      await poll.reload()
      return true
    } catch (error) { setFailure(error instanceof Error ? error.message : '历史消息加载失败。'); return false }
    finally { feed.loading = false; setLoading(false) }
  }
  return { ...poll, older, loading, failure }
}
type TaskConversationProps = { id: string; chatOnly?: boolean; compose?: boolean; approvals?: boolean; title?: string; headerActions?: ReactNode; intro?: ChatMessage[]; goalSourceMessageId?: string; toolEvents?: ChatToolEvent[]
  originalHistory?: { has_older: boolean; loading: boolean; load(beforeMerge?: () => void): Promise<void> } }
const EMPTY_INTRO: ChatMessage[] = []
export function TaskConversation(props: TaskConversationProps) {
  return <TaskLiveProvider id={props.id}><TaskConversationContent {...props} /></TaskLiveProvider>
}
function TaskConversationContent({ id, chatOnly = false, compose = false, approvals = true, title, headerActions, intro = EMPTY_INTRO, goalSourceMessageId, toolEvents, originalHistory }: TaskConversationProps) {
  const outbox = useMessageOutbox()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const { data, error, reload, older, loading, failure } = useConversation(id)
  const { call } = usePanel(), profiles = usePagePoll('profiles', () => call('GET agent-profiles'), [])
  const progress = useTaskLive(id)
  const detail = progress.data?.task.id === id ? progress.data : undefined
  const [resending, setResending] = useState(false), [resendError, setResendError] = useState('')
  const [drawerTabRequest, setDrawerTabRequest] = useState<{ tab: 'members' | 'files' | 'memory'; seq: number }>()
  const [retrying, setRetrying] = useState(false), [retryError, setRetryError] = useState('')
  useLayoutEffect(() => { setDrawerTabRequest(undefined); setResending(false); setResendError(''); setRetryError(''); setRetrying(false) }, [id])
  const task = detail?.task
  const planning = task?.stage === 'planning' && ['queued', 'running'].includes(task.planning?.state ?? '') ? task.planning : undefined
  const communication = data?.communication?.task_id === id && data.communication.state === 'running' ? data.communication : undefined
  const progressText = communication ? communication.kind === 'delivery' ? '总控正在整理收尾答复'
    : communication.kind === 'review' ? '总控正在处理复核结果' : '总控正在整理验收结果'
    : planning?.kind === 'plan' && !task?.plan_id ? planning.state === 'queued' ? '正在生成主计划…' : '正在生成主计划'
    : planning?.state === 'queued' ? '总控已接收 · 等待处理'
    : planning?.kind === 'diagnostic' ? '总控正在分析故障' : task ? taskStatus(task) : ''
  const refresh = () => Promise.all([reload(), progress.reload()])
  const manifest = detail?.delivery?.manifest
  const failureSeq = data?.delivery_failure
  const resend = async (messageId: string) => {
    if (resending) return
    setResending(true); setResendError('')
    try {
      await call('POST task-groups/:id/messages/:messageId/resend', { id, messageId, idempotency_key: crypto.randomUUID(), body: {} })
      await refresh()
    } catch (error) {
      if (scrollId.current === id) setResendError(error instanceof Error ? error.message : '重发失败，请刷新。')
    } finally { if (scrollId.current === id) setResending(false) }
  }
  const retrySummary = async () => {
    if (!manifest || !failureSeq || retrying || data?.communication) return
    setRetrying(true); setRetryError('')
    try {
      await call('POST task-groups/:id/delivery-summary', { id, idempotency_key: crypto.randomUUID(),
        body: { manifest_hash: manifest.hash, failure_seq: failureSeq } })
      await refresh()
    } catch (error) { if (scrollId.current === id) setRetryError(error instanceof Error ? error.message : '汇报请求失败，请刷新。') }
    finally { if (scrollId.current === id) setRetrying(false) }
  }
  const scroll = useRef<HTMLDivElement>(null), historyLoading = useRef(false)
  const follow = usePageScroll('thread:' + id, scroll, !!data)
  const scrollId = useRef(id)
  const jumpTop = useRef<number>()
  const anchor = useRef<{ height: number; top: number; revision: number; questionId?: string }>()
  function focusQuestion(questionId: string) {
    const viewport = scroll.current
    if (!viewport) return false
    const target = Array.from(viewport.querySelectorAll<HTMLElement>('[data-peer-question]'))
      .find(row => row.dataset.peerQuestion === questionId)
    if (!target) return false
    target.focus({ preventScroll: true })
    target.scrollIntoView?.({ block: 'center' })
    jumpTop.current = viewport.scrollTop
    follow.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 64
    return true
  }
  useLayoutEffect(() => {
    if (scrollId.current !== id) { scrollId.current = id; anchor.current = jumpTop.current = undefined }
    if (!scroll.current) return
    if (anchor.current && data?.history_revision === anchor.current.revision) {
      if (!anchor.current.questionId || !focusQuestion(anchor.current.questionId))
        scroll.current.scrollTop = anchor.current.top + scroll.current.scrollHeight - anchor.current.height
      anchor.current = undefined
    } else if (!anchor.current && follow.current) scroll.current.scrollTop = scroll.current.scrollHeight
  }, [id, data, intro, progress.data, outbox.entries])
  async function loadOlder(questionId?: string) {
    if (questionId && focusQuestion(questionId)) return
    if (historyLoading.current || loading || originalHistory?.loading || !data?.has_older && !originalHistory?.has_older) return
    historyLoading.current = true
    follow.current = false
    try {
      if (!questionId && originalHistory?.has_older) await originalHistory.load(() => {
        if (scroll.current) anchor.current = { height: scroll.current.scrollHeight, top: scroll.current.scrollTop, revision: data?.history_revision ?? 0 }
      })
      if (data?.has_older && !await older(revision => {
        if (scroll.current) anchor.current = { height: scroll.current.scrollHeight, top: scroll.current.scrollTop, revision, questionId }
      }, questionId)) anchor.current = undefined
    } finally { historyLoading.current = false }
  }
  const ordered = useMemo(() => {
    const messages = new Map<string, ChatMessage>()
    const feedback = new Set((data?.events ?? []).flatMap(event => {
      const message = event.data as unknown as TaskMessage
      return event.type === 'conversation.replied' && message.control?.planning_id ? ['feedback:' + message.control.planning_id + ':0'] : []
    }))
    const originals = new Set(intro.flatMap(message => [message.key, message.sourceKey, ...(message.submission?.keys ?? [])].filter(Boolean)))
    // A promoted input may span multiple goal chunks. Keep its chat row and attachments when present.
    const goalInChat = goalSourceMessageId && intro.some(message => message.user && !message.pending && message.sourceKey === 'chat:' + goalSourceMessageId)
    const entries = (data?.entries ?? []).filter(entry => {
      if (feedback.has(entry.key)) return false
      if (goalInChat && entry.kind === 'user.goal' && /^goal:\d+$/.test(entry.key)) return false
      const indexed = /^chat-(user|reply):([^:]+)(?::\d+)?$/.exec(entry.key)
      return !indexed || !originals.has((indexed[1] === 'user' ? 'chat:' : 'reply:') + indexed[2])
    })
    const images = imageIndex(detail?.attachments)
    const work = taskWork(data?.events ?? [], detail)
    for (const message of originalMessages(entries, profiles.data ?? [], images, task?.project_id)) messages.set(message.key, message)
    const assignments = new Map<string, ClusterEvent['data']>()
    const revisions = new Map<string, number>()
    const addEvent = (message: ChatMessage, order: number) => {
      // A revision or receipt updates its original row. A later event must not move it past a user interjection.
      const first = messages.get(message.key)
      messages.set(message.key, { ...message, order: first?.order ?? order, at: first?.at ?? message.at })
    }
    for (const event of data?.events ?? []) {
      if (event.type === 'assistant.message') {
        // Older worker replies identify their assignment by the root input, even when replying to guidance.
        const reply = event.data as unknown as AssistantMessage
        if ((revisions.get(reply.id) ?? 0) > (reply.revision ?? 0)) continue
        if (reply.revision) revisions.set(reply.id, reply.revision)
        const replyAgentId = reply.agent_id ?? 'orchestrator'
        const saved = assignments.get(reply.parent_input_id)
        const run = saved && saved.agent_id === replyAgentId ? saved : undefined
        const name = reply.agent_name || (typeof run?.agent_name === 'string' && run.agent_name)
          || detail?.envelope?.bindings?.find(binding => binding.configuration.agent.id === replyAgentId)?.configuration.agent.name
          || profiles.data?.find(profile => profile.id === replyAgentId)?.name
        const message = assistantChatMessage({ ...reply, agent_name: name })
        message.workItem = chatWorkItem(reply.step_index === undefined && run ? run : event.data)
        addEvent(message, event.seq)
        continue
      }
      if (event.type.startsWith('collaboration.') && typeof event.data.assignment_id === 'string' && typeof event.data.agent_id === 'string')
        assignments.set(event.data.assignment_id, event.data)
      if (!chatOnly || ['execution.rework', 'planning.failed', 'self_check.result', 'orchestrator.notice_failed', 'native.session.paused', 'native.rework_session_unavailable'].includes(event.type) ||
          event.type === 'delivery.completed' && event.data.master_decision || /^(collaboration|conversation|steering|revision)\./.test(event.type))
        for (const message of eventMessages(event, profiles.data ?? [], images, work, detail?.task.project_id)) addEvent(message, event.seq)
    }
    const settled = new Set<string>()
    let latest: ClusterEvent | undefined
    for (const event of data?.events ?? []) if (event.type.startsWith('conversation.')) {
      latest = event
      if (['failed', 'replied', 'cancelled', 'unknown'].includes(String(event.data.state))) settled.add(String(event.data.id))
    }
    // Superseded startup notices are transient. Preserve the original events and unrelated progress.
    for (const event of data?.events ?? []) if (event.type === 'collaboration.progress'
      && settled.has(String(event.data.input_id)) && startupNotice(String(event.data.text)))
      messages.delete('event:' + event.seq)
    if (latest?.type === 'conversation.failed' && latest.version === task?.version && canResendTaskMessage(latest.data as unknown as TaskMessage)) {
      const failed = messages.get('message:' + latest.data.id)
      if (failed) failed.resendId = String(latest.data.id)
    }
    const combined = new Map([...intro, ...messages.values()].map(message => [message.sourceKey ?? message.key, message]))
    return outbox.merge([...combined.values()], id).filter(message => !message.pending)
  }, [data, profiles.data, detail, intro, goalSourceMessageId, chatOnly, outbox.entries])
  return <section className={'fc-conversation' + (compose || chatOnly ? ' is-chat' : '')} aria-label={chatOnly ? 'Agent 对话' : '协作消息'}>
    <div className={'fc-section-heading' + (title ? ' fc-conversation-heading' : '')}>{title ? <h2>{title}</h2> : <h3>协作群聊</h3>}<div className="fc-actions">{headerActions}<Button variant="ghost" size="sm" className="fc-drawer-toggle" aria-label="概览面板" aria-expanded={drawerOpen} icon={<Icon name="team" size={14} />} onClick={() => setDrawerOpen(!drawerOpen)}>概览</Button></div></div>
    <div className="fc-chat-stage">
      <div className="fc-chat-stage-main">
        {task?.project_id && <TaskMeetingNotice project={task.project_id} task={id} planAt={detail?.plan?.created_at} running={task.stage === 'running'} />}
        {approvals && <ChatApprovals key={'approvals:' + id} id={id} changed={reload} />}
        {task && (planning || ['running', 'verifying', 'waiting_input', 'cancelling'].includes(task.stage)) && <ResourceWait key={id} id={id} />}
        {detail && <WorkspaceNotice key={'workspace:' + id} detail={detail} reload={refresh} stale={!!progress.error || progress.restoring} />}
        <div className="fc-conversation-scroll" ref={scroll} onScroll={event => {
          const element = event.currentTarget
          // A question near the top can trigger a scroll event without the user asking for another page.
          const jumped = jumpTop.current === element.scrollTop
          jumpTop.current = undefined
          follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 64
          if (!jumped && element.scrollTop < 48 && !follow.current) void loadOlder()
        }}>
        {(data?.has_older || originalHistory?.has_older) && <div className="fc-history-loader"><Button variant="ghost" disabled={loading || originalHistory?.loading} onClick={() => { void loadOlder() }}>{loading || originalHistory?.loading ? '正在加载历史…' : '加载更早消息'}</Button></div>}
        {(error || failure) && <Message error>{failure || error?.message}</Message>}{!data && !error && <p>正在读取消息…</p>}
        <GroupChatMessages id={id} messages={ordered} detail={detail} active={!!planning || !!communication || task?.stage === 'running'} onResend={resend} resending={resending}
          onQuestion={loadOlder} hasOlder={data?.has_older} />
        {resendError && <Message error>{resendError}</Message>}
        {task?.stage === 'completed' && manifest && failureSeq && <div className="fc-actions">
          {!!manifest.artifact_ids.length && <Button size="sm" onClick={() => { setDrawerOpen(true); setDrawerTabRequest(current => ({ tab: 'files', seq: (current?.seq ?? 0) + 1 })) }}>查看交付文件</Button>}
          <Button size="sm" disabled={retrying || !!data?.communication} onClick={() => { void retrySummary() }}>重新生成总结</Button>
          {retryError && <Message error>{retryError}</Message>}
        </div>}
        {(planning || communication) && <div className="fc-task-progress" role="status" aria-live="polite"><MessageStatus text={progressText} active={!!communication || planning?.state === 'running'} /></div>}
        {data && !ordered.length && <p>暂无可展示的消息。新的回复会显示在这里。</p>}
        </div>
        {compose && <GuidanceComposer key={'composer:' + id} id={id} outbox={outbox} masterName={orchestratorName(profiles.data)} beforeSend={() => { follow.current = true }} changed={reload} />}
      </div>
      <HybridContextDrawer open={drawerOpen} scopeId={id} scopeTitle={title || (task?.title ? taskTitle(task) : undefined)} profiles={profiles.data} detail={detail} masterStatus={communication ? '汇报中' : undefined} toolEvents={toolEvents} tabRequest={drawerTabRequest} />
    </div>
  </section>
}
function CopyReplyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  async function copy() {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text)
      else {
        const area = document.createElement('textarea')
        area.value = text; area.style.position = 'fixed'; area.style.opacity = '0'
        document.body.append(area); area.select(); document.execCommand('copy'); area.remove()
      }
      setCopied(true)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setCopied(false), 1800)
    } catch { /* Ignore clipboard denial without breaking the transcript. */ }
  }
  return <button type="button" className={'fc-copy-reply' + (copied ? ' is-copied' : '')} aria-label={copied ? '已复制回复' : '复制回复'} title={copied ? '已复制' : '复制整个回复'} onClick={() => { void copy() }}>
    <Icon name={copied ? 'check' : 'copy'} size={13} /><span>{copied ? '已复制' : '复制'}</span>
  </button>
}
const workLabels: Record<WorkState, string> = {
  running: '正在工作', waiting: '等待用户确认', completed: '已完成工作', failed: '工作异常结束', cancelled: '已停止工作', segment: '已结束本段进度',
}
// Closing a visual segment is not a completion signal. Match worker attempts
// and master input IDs before applying any persisted outcome.
function chainActivity(lead: ChatMessage, end: WorkState | undefined, active: boolean, detail?: TaskGroupDetail): { state: WorkState; label?: string } {
  if (end === 'segment') return { state: 'segment' }
  const work = lead.workItem
  const stopped = detail && ['cancelling', 'cancelled'].includes(detail.task.stage)
  if (work && detail && lead.agentId !== 'orchestrator') {
    const item = detail.work_items.find(t => t.id === work.id)
    const participant = detail.participants?.find(p => p.ticket_id === work.id)
    if (item && item.attempts !== work.attempt) return { state: end ?? 'segment' }
    if (item || participant) {
      const { status, tone } = resolvePlanStepStatus(detail, participant, item)
      if (tone === 'error' || end === 'failed' || item?.outcome === 'failed') return { state: 'failed' }
      if (tone === 'done') return { state: 'completed' }
      if (stopped || participant?.state === 'stopped' || ['cancelled', 'stopped'].includes(item?.outcome ?? '')) return { state: 'cancelled' }
      if (participant?.state === 'approval' || detail.native_requests?.some(request => request.state === 'pending' && request.ticket_id === work.id))
        return { state: 'waiting' }
      if (tone !== 'active') return { state: 'segment', label: status }
      return { state: end ?? 'running' }
    }
    return { state: end ?? (stopped ? 'cancelled' : 'segment') }
  }
  if (lead.workState === 'failed' || end === 'failed') return { state: 'failed' }
  if (lead.workState === 'cancelled') return { state: 'cancelled' }
  if (end) return { state: end }
  if (stopped && lead.workState !== 'completed') return { state: 'cancelled' }
  if (lead.workState) return { state: lead.workState }
  if (detail?.task.planning?.state === 'failed' && !lead.inputId) return { state: 'failed' }
  if (detail?.native_requests?.some(request => request.source === 'orchestrator' && request.state === 'pending'
    && (!lead.inputId || request.assignment_id === lead.inputId))) return { state: 'waiting' }
  return { state: active ? 'running' : 'segment' }
}
function thoughtChainTitle(items: ChatMessage[], label: string): string {
  const firstAt = Date.parse(items[0]!.at), lastAt = Date.parse(items.at(-1)!.at)
  const elapsedMs = Number.isFinite(firstAt) && Number.isFinite(lastAt) ? lastAt - firstAt : 0
  const elapsed = elapsedMs >= 1000 ? ` · 用时 ${(elapsedMs / 1000).toFixed(1)}s` : ''
  return `${label}（${items.length} 步${elapsed}）`
}
function ThoughtChainCard({ items, state, label, activeWorkItem, onToggleWorkItem, onSelect, translations, collapsed, toggle }: {
  items: ChatMessage[]; state: WorkState; label?: string; activeWorkItem?: string
  collapsed: boolean; toggle: () => void
  translations: Record<string, string | null>
  onToggleWorkItem: (workItemId: string) => void; onSelect: (message: ChatMessage) => void
}) {
  const running = state === 'running'
  const body = useRef<HTMLDivElement>(null), follow = useRef(true)
  useLayoutEffect(() => {
    if (!collapsed && body.current && follow.current) body.current.scrollTop = body.current.scrollHeight
  }, [items.length, collapsed, translations])
  const lead = items[0]!, last = items.at(-1)!
  const authors = [...new Set(items.map(item => item.author))]
  const workItem = lead.workItem
  return <li className={['is-progress is-thought-chain',
    activeWorkItem && workItem ? workItem.id === activeWorkItem ? 'is-work-item-selected' : 'is-work-item-muted' : ''].filter(Boolean).join(' ')}
    data-chain-key={lead.key} data-work-item={workItem?.id}
    data-work-color={workItem ? (workItem.index - 1) % 6 : undefined}>
    <AgentAvatar agentId={lead.agentId} name={lead.author} className="fc-chat-avatar" />
    <article>
      <header>
        <strong>{authors.length === 1 ? lead.author : `${lead.author} 等 ${authors.length} 名成员`}</strong>
        {workItem && <><span className="fc-work-separator" aria-hidden="true">·</span><button type="button" className="fc-work-item-tag" title={workItem.title}
          aria-label={`高亮工作项 #${workItem.index} ${workItem.title}`} aria-pressed={activeWorkItem === workItem.id}
          onClick={() => onToggleWorkItem(workItem.id)}>
          <i aria-hidden="true" />#{workItem.index} {Array.from(workItem.title).slice(0, 12).join('')}{Array.from(workItem.title).length > 12 ? '…' : ''}</button>
          {workItem.attempt > 1 && <span className="fc-work-attempt">第 {workItem.attempt} 次</span>}</>}
        <time dateTime={last.at}>{new Date(last.at).toLocaleString('zh-CN', { hour12: false })}</time>
      </header>
      <div className="fc-thought-chain" data-state={state} data-collapsed={collapsed || undefined} data-running={running || undefined}>
        <div className="fc-thought-chain-head">
          <span className="fc-thought-chain-dot" aria-hidden="true" />
          <span className="fc-thought-chain-title">{thoughtChainTitle(items, label ?? workLabels[state])}</span>
          <button type="button" className="fc-thought-chain-toggle" aria-expanded={!collapsed} onClick={toggle}>
            <span>{collapsed ? '展开' : '收起'}</span><Icon name={collapsed ? 'chevron-down' : 'chevron-up'} size={13} />
          </button>
        </div>
        {!collapsed && <div className="fc-thought-chain-body" ref={body} onScroll={event => {
          const el = event.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32
        }}>
          <ol className="fc-thought-chain-list">{items.map((item, index) => {
            const link = item.progress?.kind === 'thinking' && item.progress.translation_id
            const translated = link ? translations[link] : null
            const waiting = translated === undefined
            const stepRunning = waiting || running && index === items.length - 1
            return <li key={item.key} data-message-key={item.key} data-work-item={item.workItem?.id}
              data-work-color={item.workItem ? (item.workItem.index - 1) % 6 : undefined}
              className={['fc-thought-step', stepRunning ? 'is-running' : 'is-done'].join(' ')}>
              <span className="fc-thought-node" aria-hidden="true">{stepRunning ? <span className="fc-thought-ring" /> : <Icon name="check" size={11} />}</span>
              <div className="fc-thought-step-main">
                <div className="fc-thought-step-meta">
                  {authors.length > 1 && <strong>{item.author}</strong>}
                  <span className="fc-progress-label">{item.kind}</span>
                  <time dateTime={item.at}>{new Date(item.at).toLocaleTimeString('zh-CN', { hour12: false })}</time>
                </div>
                {waiting ? <MessageStatus text="正在翻译" active /> :
                  <button type="button" className="fc-thought-step-text fc-progress-preview fc-preserve"
                    title={translated ? '查看思考摘要原文' : '查看完整过程播报'} aria-haspopup="dialog"
                    onClick={() => onSelect(item)}>{translated ? progressPreview(translated) : progressPreview(item.text, item.progress!.summary)}</button>}
              </div>
            </li>
          })}</ol>
        </div>}
      </div>
    </article>
  </li>
}
function isAssistantMessage(progress: ProgressBroadcast) {
  return progress.kind === 'native_message' || progress.kind === 'progress' && progress.assistant_text && progress.state === 'completed'
}
/** All master conversations and task collaboration share the same message renderer. */
export function GroupChatMessages({ id, messages, detail, active = false, onResend, resending, onQuestion, hasOlder }: {
  id: string; messages: ChatMessage[]; detail?: TaskGroupDetail; active?: boolean; onResend?: (id: string) => void; resending?: boolean
  onQuestion?: (questionId: string) => void; hasOlder?: boolean
}) {
  const [selected, setSelected] = useState<ChatMessage>()
  const translations = useProgressTranslations(id, messages)
  const [collapsed, setCollapsed] = usePageState('thread:' + id, 'collapsed', new Set<string>())
  const toggleChain = (key: string) => setCollapsed(previous => {
    const next = new Set(previous)
    if (!next.delete(key)) next.add(key)
    return next
  })
  const [highlighted, setHighlighted] = useState<string>()
  useLayoutEffect(() => { setSelected(undefined); setHighlighted(undefined) }, [id])
  const activeWorkItem = messages.some(message => message.workItem?.id === highlighted) ? highlighted : undefined
  const toggleWorkItem = (workItemId: string) => setHighlighted(activeWorkItem === workItemId ? undefined : workItemId)
  const { segments, questions } = useMemo(() => {
    const ordered = [...messages].sort((a, b) => a.at.localeCompare(b.at) || a.order - b.order)
    type ChainSegment = { kind: 'chain'; key: string; items: ChatMessage[]; end?: WorkState; exchanges: number }
    const groups: ({ kind: 'message'; message: ChatMessage } | ChainSegment)[] = []
    const questions = new Set<string>()
    const nativeMessages = new Set<string>()
    let exchanges = 0
    const chainKey = (owner: string, workItem?: ChatMessage['workItem']) =>
      workItem ? `${owner}::${workItem.id}::${workItem.attempt}` : owner
    const openChains = new Map<string, ChainSegment>()
    const closeChain = (key: string, message?: ChatMessage) => {
      const chain = openChains.get(key)
      if (!chain) return
      const lead = chain.items[0]!
      if (message?.inputId && lead.inputId && message.inputId !== lead.inputId) return
      chain.end = message?.failure || message?.kind === '工作项失败' ? 'failed'
        : message && ['总控回复', '工作项完成', '工作计划'].includes(message.kind) ? 'completed'
        : message?.user && (lead.workState === 'cancelled' || lead.workState === 'failed') ? lead.workState : 'segment'
      openChains.delete(key)
    }
    const closeAll = (cancelled: boolean) => {
      for (const chain of openChains.values()) chain.end = cancelled ? 'cancelled' : 'segment'
      openChains.clear()
    }
    for (const message of ordered) {
      if (message.progress?.message_id && isAssistantMessage(message.progress) && message.progress.state === 'completed') {
        const key = JSON.stringify([message.scopeId ?? id, message.agentId, message.inputId, message.workItem?.id,
          message.workItem?.attempt, message.progress.thread_id, message.progress.message_id])
        if (nativeMessages.has(key)) continue
        nativeMessages.add(key)
      }
      if (message.progress && !isAssistantMessage(message.progress)) {
        const key = chainKey(message.agentId ?? message.author, message.workItem)
        const existing = openChains.get(key)
        if (existing && existing.exchanges === exchanges && existing.items[0]!.inputId === message.inputId) existing.items.push(message)
        else {
          closeChain(key)
          const chain: ChainSegment = { kind: 'chain', key: 'chain:' + message.key, items: [message], exchanges }
          groups.push(chain)
          openChains.set(key, chain)
        }
      } else {
        if (message.peer) {
          // Preserve ordering without treating an exchange as the end of a worker's execution.
          if (message.peer.type === 'question') questions.add(message.peer.questionId)
          exchanges++
        } else if (message.user) {
          if (!message.guidance && (!message.recipient || message.recipientAgentId === 'orchestrator' || message.recipient === '总控')) closeChain('orchestrator', message)
        } else if (message.progress && isAssistantMessage(message.progress) || message.kind === '中间答复' || message.kind === '工作项提问') {
          // Intermediate replies to user guidance render outside without closing the ongoing work box.
        } else if (message.agentId) {
          closeChain(chainKey(message.agentId, message.workItem), message)
          if (message.agentId === 'orchestrator' && message.workItem) closeChain('orchestrator')
        } else if (message.author === '总控' || message.kind === '回复失败' || message.kind === '状态记录' && message.failure) {
          closeChain('orchestrator', message)
        } else if (message.kind === '状态记录' || message.kind === '交付回执') {
          closeAll(message.workState === 'cancelled')
        } else {
          closeChain(chainKey(message.author, message.workItem))
        }
        groups.push({ kind: 'message', message })
      }
    }
    return { segments: groups, questions }
  }, [id, messages])
  return <><InvitedMeetings key={id} messages={messages}><ol className="fc-chat-log" aria-live="polite" aria-relevant="additions text">{segments.map(segment => segment.kind === 'chain'
    ? <ThoughtChainCard key={segment.key} items={segment.items} translations={translations} {...chainActivity(segment.items[0]!, segment.end, active, detail)}
      collapsed={collapsed.has(segment.key)} toggle={() => toggleChain(segment.key)}
      activeWorkItem={activeWorkItem} onToggleWorkItem={toggleWorkItem} onSelect={setSelected} />
    : (() => {
      const message = segment.message
      const peer = message.peer
      const addressed = peer && peer.type !== 'unavailable' && <><bdi className="fc-peer-mention">@{message.recipient}</bdi> {message.text}</>
      return <li key={message.key} data-message-key={message.key} data-send-state={message.submission?.state}
        data-work-item={message.workItem?.id} data-work-color={message.workItem ? (message.workItem.index - 1) % 6 : undefined}
        className={[(message.user ? 'is-user' : message.failure ? 'is-failure' : message.recipient ? 'is-exchange' : message.kind === '状态记录' ? 'is-status' : ''),
          activeWorkItem && message.workItem ? message.workItem.id === activeWorkItem ? 'is-work-item-selected' : 'is-work-item-muted' : ''].filter(Boolean).join(' ')}>
        <AgentAvatar agentId={message.agentId} name={message.author} className="fc-chat-avatar" /><article role={message.failure ? 'alert' : undefined}>
          <header><strong>{message.author}</strong>{message.workItem && <><span className="fc-work-separator" aria-hidden="true">·</span><button type="button" className="fc-work-item-tag" title={message.workItem.title}
            aria-label={`高亮工作项 #${message.workItem.index} ${message.workItem.title}`} aria-pressed={activeWorkItem === message.workItem.id}
            onClick={() => toggleWorkItem(message.workItem!.id)}>
            <i aria-hidden="true" />#{message.workItem.index} {Array.from(message.workItem.title).slice(0, 12).join('')}{Array.from(message.workItem.title).length > 12 ? '…' : ''}</button>
            {message.workItem.attempt > 1 && <span className="fc-work-attempt">第 {message.workItem.attempt} 次</span>}</>}
            {message.recipient && !peer && <span className="fc-message-recipient">→ {message.recipient}</span>}<span className={message.kind === '来自 QQ' ? 'fc-qq-source' : undefined}>{message.kind}</span><time dateTime={message.at}>{new Date(message.at).toLocaleString('zh-CN', { hour12: false })}</time></header>
          {peer?.type === 'reply' && onQuestion && (hasOlder || questions.has(peer.questionId))
            ? <button type="button" className="fc-message-body fc-peer-reply fc-preserve" title="定位原提问"
              onClick={() => { setHighlighted(undefined); onQuestion(peer.questionId) }}>{addressed}</button>
            : addressed ? <p className="fc-message-body fc-preserve" tabIndex={peer?.type === 'question' ? -1 : undefined}
              data-peer-question={peer?.type === 'question' ? peer.questionId : undefined}>{addressed}</p>
            : message.displayText !== undefined ? <button type="button" className="fc-message-body fc-message-mask fc-preserve" title="点击查看原文" aria-haspopup="dialog"
            onClick={() => setSelected(message)}>{message.displayText}</button>
            : message.user ? <p className="fc-message-body fc-preserve">{message.text}</p>
            : <MessageContent text={message.text} blocks={message.blocks} scopeId={message.scopeId ?? id} />}
          {message.progress?.truncated && <small className="fc-field-note">…（已截断）</small>}
          <AttachmentImages images={message.images} />
          {message.kind === '状态记录' && message.detail && <details className="fc-chat-source">
            <summary>查看校验详情</summary><pre>{message.detail}</pre></details>}
          {!!message.conclusionHistory?.length && <details><summary>历史结论（{message.conclusionHistory.length}）</summary>
            {message.conclusionHistory.map(item => <section key={item.version}><strong>v{item.version}（已被取代）</strong>
              <p className="fc-preserve">{item.text}</p></section>)}</details>}
          {message.status && <MessageStatus text={message.status} active={message.busy} tone={message.statusTone} at={message.statusAt} />}
          {!!message.submission?.attachments && <small>{message.submission.attachments} 个附件</small>}
          {message.resendId && onResend && <Button size="sm" disabled={resending} onClick={() => onResend(message.resendId!)}>重新发送</Button>}
          {message.submission?.state === 'failed' && message.retry && <Button size="sm" onClick={message.retry}>{messageLabels.retry}</Button>}
          {message.fileChangesRef && <FileChangesCard key={message.fileChangesRef} id={message.scopeId ?? id} replyId={message.fileChangesRef} />}
          {message.invitedMeeting && <InvitedMeetingCard project={message.invitedMeeting.projectId} meetingId={message.invitedMeeting.id} topic={message.invitedMeeting.topic} />}
          {!!message.consultations?.length && <ConsultationRecords items={message.consultations} />}
          {message.kind !== '状态记录' && (!message.user || message.detail) && <div className="fc-message-actions">
            {!message.user && <CopyReplyButton text={message.originalText ?? message.text} />}
            {message.detail && <details className="fc-chat-source"><summary>执行详情</summary><pre>{message.detail}</pre></details>}
          </div>}
        </article></li>
    })())}</ol></InvitedMeetings>
    <Modal open={!!selected} onClose={() => setSelected(undefined)} title="消息原文" closeLabel="关闭消息原文" className="fc-dialog fc-message-dialog">
      {selected && <><p className="fc-message-meta">{selected.author}{selected.workItem ? ` · #${selected.workItem.index} ${selected.workItem.title}${selected.workItem.attempt > 1 ? ` · 第 ${selected.workItem.attempt} 次` : ''}` : ''}{selected.recipient ? ' → ' + selected.recipient : ''} · {selected.kind} · {new Date(selected.at).toLocaleString('zh-CN', { hour12: false })}</p>
        {selected.receipt && <p className="fc-field-note">{selected.kind === '开始执行' ? '“收到”由运行时实际启动事件生成，以下是该事件原文。' : '运行时未返回有效结果，以下是宿主保存的故障原文。'}</p>}
        {selected.progress ? <><pre className="fc-message-body fc-message-preview fc-preserve">{selected.text}</pre>{selected.progress.truncated && <p className="fc-field-note">原始播报已达到长度上限，以下为已保留的完整脱敏文本。</p>}</>
          : <MessageContent className="fc-message-preview" text={selected.text} blocks={selected.blocks} scopeId={selected.scopeId ?? id} />}
        <details className="fc-message-raw"><summary>查看原始文本</summary><pre className="fc-message-original">{selected.originalText ?? selected.text}</pre></details>
        {!!selected.blocks?.length && <details><summary>查看可视化消息数据</summary><pre className="fc-message-block-source">{JSON.stringify(selected.blocks, null, 2)}</pre></details>}
        {selected.detail && <p className="fc-preserve">{selected.detail}</p>}<small className="fc-field-note">{selected.source}</small></>}
    </Modal>
  </>
}
const CONSULT_STATES: Record<Consultation['state'], string> = {
  queued: '排队中', running: '执行中', needs_clarification: '等待澄清', completed: '已完成', failed: '执行失败', cancelled: '已停止',
}
function ConsultationRecords({ items }: { items: Consultation[] }) {
  const summary = items.map(item => `${item.agent_name}：${CONSULT_STATES[item.state]}`).join('、')
  return <details className="fc-consultation-records">
    <summary>临时协作记录（{items.length} 次 · {summary}）</summary>
    <ul className="fc-consultation-list">
      {items.map(item => <li key={item.id} className="fc-consultation-item" data-state={item.state}>
        <div className="fc-consultation-item-head">
          <AgentAvatar agentId={item.agent_id} name={item.agent_name} />
          <strong>{item.agent_name}</strong>
          <span className="fc-badge">{roleName(item.role)}</span>
          <span className="fc-badge" role="status">{CONSULT_STATES[item.state]}</span>
        </div>
        <p className="fc-consultation-question">任务：{item.question}</p>
        {item.progress_note && item.state === 'running' && <p className="fc-consultation-note">进展：{item.progress_note}</p>}
        {item.reply && <p className="fc-consultation-reply">{item.reply}</p>}
        {item.clarification && <p className="fc-consultation-note">澄清问题：{item.clarification}</p>}
        {!!item.evidence?.length && <p className="fc-consultation-meta">来源：{item.evidence.join('；')}</p>}
        {!!item.read_scope?.length && <p className="fc-consultation-meta">读取范围：{item.read_scope.join('、')}</p>}
        {item.limitations && <p className="fc-consultation-meta">边界说明：{item.limitations}</p>}
        {item.error && <p className="fc-consultation-error">{item.error}</p>}
      </li>)}
    </ul>
  </details>
}

export function AgentsPage({ projectId, asRuntime = false, initialConversationId, renderConversation, conversations, reloadConversations }: { projectId?: string; asRuntime?: boolean; initialConversationId?: string;
  conversations?: Conversation[]; reloadConversations?: () => Promise<void>;
  renderConversation?: (id: string | undefined, select: (id?: string) => void) => ReactNode } = {}) {
  const { call } = usePanel(), groups = usePoll(async () => ({ projectId, conversation: !!renderConversation, ...await (renderConversation
    ? { items: (await call('GET conversations')).items.filter(chat => !projectId || chat.project_id === projectId) }
    : call('GET task-groups', { query: { project_id: projectId } })) }), [projectId, !!renderConversation, conversations !== undefined], conversations !== undefined && renderConversation ? null : 1000)
  const last = usePageSlot<string>('project-chats:' + projectId, 'selection')
  const [selection, setSelection] = useState<{ projectId?: string; id?: string; creating: boolean }>(() => ({
    projectId, id: initialConversationId ?? (renderConversation && conversations?.some(c => c.project_id === projectId && c.id === last.data) ? last.data : undefined),
    creating: false,
  }))
  const [directoryOpen, setDirectoryOpen] = useState(false)
  const selected = selection.projectId === projectId ? selection.id : undefined, creating = selection.projectId === projectId && selection.creating
  const listing = renderConversation && conversations !== undefined ? { items: conversations.filter(chat => !projectId || chat.project_id === projectId) }
    : groups.data && groups.data.projectId === projectId && groups.data.conversation === !!renderConversation ? groups.data : undefined
  const select = (id?: string) => {
    setSelection({ projectId, id, creating: !id })
    if (id && !listing?.items.some(item => item.id === id)) void (reloadConversations ?? groups.reload)()
  }
  const task = listing?.items.find(item => item.id === selected) ?? listing?.items[0]
  useLayoutEffect(() => {
    if (renderConversation && selection.projectId === projectId) last.data = selected
  }, [last, projectId, selected, selection.projectId, !!renderConversation])
  // Pin both the first displayed chat and the empty-project composer before a later poll can reorder the list.
  useLayoutEffect(() => {
    if (renderConversation && listing && !creating && !selected) setSelection({ projectId, id: task?.id, creating: !task })
  }, [!!renderConversation, !!listing, creating, selected, projectId, task?.id])
  const removal = useConversationDeletion(reloadConversations ?? groups.reload, id => {
    if (!creating && (selected ?? task?.id) === id) select(listing?.items.find(item => item.id !== id)?.id)
  })
  const conversation = creating || selected || listing ? renderConversation?.(creating ? undefined : selected ?? task?.id, select)
    : groups.error ? null : <p role="status">正在读取项目会话…</p>
  return <><style>{STYLES}</style><div className={'fc-workspace' + (renderConversation ? ' fc-collaboration-workspace' : '')}>{!renderConversation && <header className="fc-page-heading"><div><p className="fc-eyebrow">COLLABORATION</p><h2>{asRuntime ? '运行时' : 'Agents'}</h2><p>按任务查看总控与各 Agent 的协作消息、资料交接和真实回执。</p></div></header>}
    {groups.error && <Message error>{groups.error.message}</Message>}
    <div className={'fc-agents-layout' + (renderConversation && !directoryOpen ? ' is-directory-collapsed' : '')}><aside className="fc-card fc-chat-sidebar" id="fc-project-conversations" hidden={!!renderConversation && !directoryOpen}><h3>{renderConversation ? '项目对话' : '任务会话'}</h3>
      {renderConversation && <Button variant="outline" icon={<Icon name="plus" />} onClick={() => select()}>新聊天</Button>}
      {!listing && !groups.error && <p>正在读取任务…</p>}{listing && !listing.items.length && <p>在工作空间提交指令后，会话会出现在这里。</p>}
      <ul>{listing?.items.map(item => <li key={item.id}><button type="button" aria-pressed={!creating && (selected ?? task?.id) === item.id} onClick={() => select(item.id)}><Icon name="message" /><span>{'next_seq' in item ? item.title : taskTitle(item)}<small>{'next_seq' in item ? item.task_id ? '任务对话' : '总控对话' : item.planning?.kind === 'diagnostic' ? '故障说明' : item.planning?.kind === 'chat' ? '总控对话' : item.planning?.kind === 'self_check' ? '可达性自检' : '计划任务'}</small></span></button>
        {renderConversation && 'next_seq' in item && removal.button(item)}
      </li>)}</ul>
    </aside><div className="fc-card fc-chat-main">{renderConversation && <Button className="fc-directory-toggle" aria-label={directoryOpen ? '收起项目对话' : '展开项目对话'} title={directoryOpen ? '收起项目对话' : '展开项目对话'} aria-expanded={directoryOpen} aria-controls="fc-project-conversations" icon={<Icon name="history" />} onClick={() => setDirectoryOpen(!directoryOpen)}>历史对话</Button>}{renderConversation ? conversation : task && !('next_seq' in task) ? <><div className="fc-chat-heading"><h3 className="fc-chat-title">{taskTitle(task)}</h3><span className="fc-badge" data-state={task.stage}>{taskStatus(task)}</span></div><TaskConversation key={task.id} id={task.id} compose /></> : <div className="fc-empty"><Icon name="message" size={28} /><h3>等待开始协作</h3><p>选择任务后查看已保存的协作记录。</p></div>}</div></div>
    {removal.dialog}
  </div></>
}
