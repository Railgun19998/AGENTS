/** QQ decisions invoke the same live domain methods as the local web UI. */
import { createHash, randomBytes } from 'node:crypto'
import type { Store } from '../app/store.ts'
import type { EngineForCluster } from '../core/engine.ts'
import type { Orchestrator } from './orchestrator.ts'
import type { NativeDispatcher } from '../executor/dispatcher.ts'
import type { QQBinding, QQButton, QQReplyContext, QQTarget } from './qq-model.ts'
import { digest } from './engine.ts'
import { family } from '../kv.ts'
import type { ApproveStage, CommandIdentity } from './model.ts'
import { approvalPages, stageApprovalCard, toolApprovalCard, type QQApprovalCard } from './qq-approval-card.ts'

interface Request {
  key: string; target: QQTarget; body: unknown; card: QQApprovalCard; questions?: { id: string; question: string; optional?: boolean }[]
  kind: 'stage' | 'native' | 'chat'; request_id?: string
}
interface Action { id: string; generation: string; snapshot: string; request: Request; expires: number; reviewable: boolean; pages: string[]; state: 'pending' | 'done' | 'expired'; answers?: Record<string, string[]>; result?: { decision: 'approve' | 'reject'; at: string } }
const actions = family<Action>('qq-approval:')

/** Coordinates approval requests and responses over QQ. */
export class QQApprovals {
  constructor(private readonly store: Store, private readonly engine: EngineForCluster, private readonly orchestrator: Orchestrator,
    private readonly native: NativeDispatcher | undefined, private readonly owner: string,
    private readonly push: (id: string, target: QQTarget, text: string, buttons?: QQButton[], reply?: QQReplyContext) => void,
    private readonly delivered: (id: string) => boolean = () => false) {}
  private target(kind: 'chat' | 'task', id: string, title: string, projectId?: string): QQTarget {
    return { kind, id, title, project: projectId ? this.store.cluster.projects.get(projectId)?.name ?? '项目不可用' : '未分配项目' }
  }
  private requests(): Request[] {
    const requests: Request[] = []
    // Only live tool prompts and groups awaiting approval can generate cards.
    // Building full history views also loads every task's events and attachments.
    for (const id of this.orchestrator.conversations.tools.liveConversations(this.owner)) {
      const chat = this.orchestrator.conversations.get(id, this.owner)
      if (chat.task_id) continue
      const target = this.target('chat', chat.id, chat.title, chat.project_id)
      for (const item of this.orchestrator.conversations.tools.state(chat.id).requests.filter(item => item.state === 'pending' && this.orchestrator.conversations.tools.isLive(item.id))) {
        const questions = item.method === 'item/tool/requestUserInput' ? item.params.questions as Request['questions'] : undefined
        requests.push({ kind: 'chat', key: 'chat:' + item.id, target, request_id: item.id, body: item,
          card: toolApprovalCard(item.method, item.params, '总控'), questions })
      }
    }
    const waiting = this.store.db.prepare(`SELECT id FROM cluster_task_group WHERE json_extract(value,'$.owner')=?
      AND (json_extract(value,'$.stage') IN ('awaiting_plan_approval','awaiting_execution_approval') OR json_extract(value,'$.pending_revision') IS NOT NULL) ORDER BY rowid DESC`).all(this.owner)
    const tasks = new Set(waiting.map(row => String(row.id)))
    for (const id of this.native?.liveRequestTasks() ?? []) tasks.add(id)
    for (const id of tasks) {
      const task = this.store.cluster.groups.get(id)
      if (!task || task.owner !== this.owner || task.deleted_at) continue
      const active = this.engine.taskGroup(task.id, this.owner), target = this.target('task', task.id, task.title, task.project_id)
      const detail = task.pending_revision ? { ...active, previous_plan: active.plan, previous_envelope: active.envelope,
        plan: active.pending_plan, envelope: active.pending_envelope } : active
      const stage = task.pending_revision?.stage ?? (task.stage === 'awaiting_plan_approval' ? 'plan' : task.stage === 'awaiting_execution_approval' ? 'execution' : undefined)
      if (stage && (stage === 'plan' ? detail.plan : detail.envelope)) {
        const matchedEnvelope = stage === 'plan' && Boolean(detail.plan?.hash) && detail.envelope?.plan_hash === detail.plan?.hash ? detail.envelope : undefined
        const bindingSource = stage === 'execution' ? detail.envelope : matchedEnvelope
        const body: Omit<ApproveStage, 'decision'> = { expected_version: task.pending_revision?.version ?? task.version, stage,
          target_hash: (stage === 'plan' ? detail.plan! : detail.envelope!).hash,
          ...(matchedEnvelope ? { execution_hash: matchedEnvelope.hash } : {}) }
        requests.push({ kind: 'stage', key: 'stage:' + task.id, target, body,
          card: stageApprovalCard(detail, stage, id => bindingSource?.bindings?.find(binding => binding.configuration.agent.id === id)?.configuration.agent.name) })
      }
      for (const item of detail.native_requests ?? []) {
        if (item.state !== 'pending' || !this.native?.isRequestLive(item.id)) continue
        if (item.method === 'item/tool/requestUserInput' && item.communication?.state !== 'ready') continue
        const originals = Array.isArray(item.params.questions) ? item.params.questions : []
        requests.push({ kind: 'native', key: 'native:' + item.id, target, request_id: item.id,
          body: { expected_version: task.version, request: item }, questions: item.method === 'item/tool/requestUserInput'
            ? item.communication?.questions?.map(q => originals.some(raw => raw?.id === q.id && raw.optional === true) ? { ...q, optional: true } : q)
            : undefined,
          card: toolApprovalCard(item.method, item.params, detail.work_items.find(ticket => ticket.id === item.ticket_id)?.title ?? '工作项执行者', item.communication?.reply) })
      }
    }
    return requests
  }
  reconcile(binding: QQBinding): void {
    const current = this.requests().map(request => ({ request, snapshot: digest(request) }))
    const pending = this.store.db.prepare(`SELECT value FROM kv WHERE key GLOB 'qq-approval:*'
      AND json_extract(value,'$.state')='pending'`).all()
    for (const row of pending) {
      const action = JSON.parse(String(row.value)) as Action
      if (action.generation !== binding.generation || action.expires < Date.now() || !current.some(item => item.snapshot === action.snapshot)) {
        action.state = 'expired'; this.store.set(actions(action.id), action)
        if (action.generation === binding.generation) this.push('approval-ended:' + action.id, action.request.target, `审批 ${action.id} 已处理、撤销或失效，请以网页当前记录为准。`)
      }
    }
    for (const { request, snapshot } of current) {
      if (this.store.db.prepare(`SELECT 1 FROM kv WHERE key GLOB 'qq-approval:*'
        AND json_extract(value,'$.generation')=? AND json_extract(value,'$.snapshot')=?
        AND (json_extract(value,'$.state')='done' OR json_extract(value,'$.expires')>?) LIMIT 1`)
        .get(binding.generation, snapshot, Date.now())) continue
      const action: Action = { id: randomBytes(8).toString('hex'), generation: binding.generation, snapshot, request, expires: Date.now() + 600000, ...approvalPages(request.card), state: 'pending' }
      this.store.set(actions(action.id), action)
      this.show(action, 0)
    }
  }
  private pageId(id: string, page: number): string { return 'approval:' + id + (page ? ':page:' + (page + 1) : '') }
  private show(action: Action, page: number, reply?: QQReplyContext, deliveryId = this.pageId(action.id, page)): void {
    const { request } = action, last = page === action.pages.length - 1
    const short = (text: string) => Array.from(text).slice(0, 100).join('') + (Array.from(text).length > 100 ? '…' : '')
    const header = `**${request.card.title}**\n项目：${short(request.target.project)}\n任务：${short(request.target.title)}\n审批编号：${action.id}\n第 ${page + 1} / ${action.pages.length} 页\n\n`
    const next = `查看审批 ${action.id} ${page + 2}`
    const footer = !last ? `\n\n下一页：${next}\n完整阅读后可批准；拒绝：拒绝 ${action.id}` : !action.reviewable ? `\n\n拒绝：拒绝 ${action.id}`
      : request.questions?.length ? `\n\n请按问题编号回答：回答 ${action.id} 问题ID=答案；问题ID=答案\n拒绝：拒绝 ${action.id}`
        : `\n\n允许本次：允许 ${action.id}\n拒绝：拒绝 ${action.id}\n查询结果：审批状态 ${action.id}`
    const buttons: QQButton[] = !last ? [{ label: page === 0 && request.card.summary ? '查看详情' : '查看下一页', token: next }] : action.reviewable && !request.questions?.length
      ? [{ label: '允许本次', token: '允许 ' + action.id }, { label: '拒绝', token: '拒绝 ' + action.id }] : []
    this.push(deliveryId, request.target, header + action.pages[page] + footer + (buttons.length ? '\n点击按钮后，QQ会自动发送对应指令。' : ''), buttons.length ? buttons : undefined, reply)
  }
  respond(binding: QQBinding, command: string, reply?: QQReplyContext): string {
    const match = /^(允许|拒绝|回答|查看审批|审批状态)\s+([a-f0-9]{16})(?:\s+([\s\S]+))?$/.exec(command)
    if (!match) return '请使用卡片中的明确指令和请求编号。'
    const action = this.store.get(actions(match[2]!))
    if (!action || action.generation !== binding.generation) return '审批编号不存在或账号绑定已变化，请在网页查看当前请求。'
    if (action.state === 'done') return action.result
      ? `审批 ${action.id} ${action.result.decision === 'approve' ? '已允许本次' : '已拒绝'}，结果已写回原会话，无需重复操作。`
      : `审批 ${action.id} 已处理；历史记录未保存具体决定，请在网页查看原会话。`
    if (action.state !== 'pending' || action.expires < Date.now()) return '审批已失效，请在网页查看当前请求。'
    const current = this.requests().find(item => digest(item) === action.snapshot)
    if (!current) return '请求已变化，请在网页重新审阅。'
    if (match[1] === '审批状态') return `审批 ${action.id} 等待确认。请完整阅读当前审批卡后选择允许或拒绝。`
    if (match[1] === '查看审批') {
      const page = Number(match[3]) - 1
      if (!Number.isInteger(page) || page < 0 || page >= action.pages.length) return '审批页码无效。'
      const missing = action.pages.findIndex((_text, index) => index < page && !this.delivered(this.pageId(action.id, index)))
      if (missing >= 0) return `请先等待第 ${missing + 1} 页完整送达，再查看后续内容。`
      if (this.delivered(this.pageId(action.id, page))) {
        // Explicitly viewing a still-current page refreshes its controls, never the frozen approval scope.
        if (reply) {
          const view = createHash('sha256').update(reply.reply_to).digest('hex').slice(0, 24)
          this.show(action, page, reply, `${this.pageId(action.id, page)}:view:${view}`); return ''
        }
        return `第 ${page + 1} 页已发送，请查看前面的审批卡。`
      }
      this.show(action, page, reply); return ''
    }
    if (match[1] !== '拒绝' && !action.reviewable) return '请求无法在 QQ 完整展示，请在网页重新审阅。'
    if (current.questions?.length && match[1] === '允许') return '这是补充问题，请按问题编号完整回答，不能用“允许”代替答案。'
    if (match[1] !== '拒绝' && !action.pages.every((_page, index) => this.delivered(this.pageId(action.id, index)))) return '审批内容尚未完整送达 QQ，请查看全部审批页或在网页完整审阅。'
    if (match[1] === '回答') {
      if (!current.questions?.length || !match[3]) return '请按卡片列出的问题编号填写答案。'
      const answers = { ...action.answers }
      for (const field of match[3].split(/[；;]/)) {
        const offset = field.indexOf('=')
        const question = current.questions.find(q => q.id === field.slice(0, offset).trim())
        const value = field.slice(offset + 1).trim()
        if (offset < 1 || !question || !value && !question.optional) return '问题编号或答案无效，请重新填写。'
        answers[question.id] = value ? [value] : []
      }
      action.answers = answers; this.store.set(actions(action.id), action)
      const missing = current.questions.filter(question => !question.optional && !answers[question.id]?.length)
      if (missing.length) return '已保存答案，仍需回答：' + missing.map(question => question.id).join('、')
    }
    const decision = match[1] === '拒绝' ? 'reject' : 'approve'
    const identity: CommandIdentity = { actor: this.owner, idempotency_key: 'qq-approval:' + action.id }
    if (current.kind === 'stage') {
      const { execution_hash, ...stageBody } = current.body as Omit<ApproveStage, 'decision'>
      this.engine.approveTaskStage(current.target.id, { ...stageBody, decision, ...(decision === 'approve' && execution_hash ? { execution_hash } : {}) }, identity)
    }
    else if (current.kind === 'chat') this.orchestrator.conversations.answerTool(current.target.id, current.request_id!, { decision, answers: action.answers }, identity)
    else this.native!.respond(current.target.id, current.request_id!, { expected_version: (current.body as { expected_version: number }).expected_version, decision, answers: action.answers }, identity)
    action.state = 'done'; action.result = { decision, at: new Date().toISOString() }; this.store.set(actions(action.id), action)
    return `审批 ${action.id} ${decision === 'approve' ? '已允许本次' : '已拒绝'}，结果已写回原会话。`
  }
  revoke(): void {
    for (const key of this.store.keys(actions)) { const row = this.store.get(key)!; if (row.state === 'pending') { row.state = 'expired'; this.store.set(key, row) } }
  }
  valid(id: string): boolean { const row = this.store.get(actions(id)); return !!row && row.state === 'pending' && row.expires > Date.now() && this.requests().some(item => digest(item) === row.snapshot) }
}
