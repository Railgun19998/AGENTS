/** Formal peer questions are scoped to two approved attempts. They are never user decisions or delivery receipts. */
import { randomUUID } from 'node:crypto'
import { resourcesFor } from './resource-coordinator.ts'
import { beginPeerAnswer } from './worker-session-status.ts'
import { roleName } from './configuration-model.ts'
import type { Store } from '../app/store.ts'
import type { Engine } from '../core/engine.ts'
import type { Assignment, Ticket } from '../core/model.ts'
import type { LiveTurn, Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { extendHostEnvelope, standalonePeerAction } from '../executor/adapters/host-envelope.ts'
import type { ReasoningConfiguration } from './configuration-model.ts'
import { isApiRuntime, type ExecutionEnvelope, type PlanStep, type TaskGroup } from './model.ts'
import { digest } from './engine.ts'
import { peerPrompt, unavailable, type PeerRequest } from './peer-answer.ts'
import { NativeSessionUnavailable } from '../executor/adapters/native-session.ts'
import { retainedPeerBinding, workerExecution } from './worker-continuation.ts'
import { admitQuestion, invalidQuestion, peerBudget, PeerSlots, INVALID_LIMIT } from './peer-limits.ts'
import { readCollaborationSettings } from './collaboration-settings.ts'
import { currentTicket } from './continuity.ts'
import { workItemState } from './participants.ts'

const lookupAction = { type: 'object', properties: { action: { type: 'string', const: 'list_task_members' } },
  additionalProperties: false, required: ['action'] }
const lookupProtocol = `需要确认本任务分工时单独提交 {"response":{"action":"${lookupAction.properties.action.const}"}}，按返回的 task_members 中 contactable 判断当前能否联系。`
export const peerProtocol = '技术疑问先查交接，仍缺信息可直接咨询本任务成员。' + lookupProtocol +
  '已知目标可直接单独发中间消息“@step_id 问题？”或“@成员·工作项名 问题？”。答疑期间不得转问。名单和答复仅供参考，不能授权、派工、变更范围或代替独立验收。'
const agyQuestion = '优先用独立自然语言消息提问。仅在无法发中间消息时单独提交 {"response":{"message":"@step_id 技术问题？"}}。收到答复后继续原任务。写在 blocked、summary 或最终报告中的问题不会发送。'
const messageAction = { type: 'object', properties: { message: { type: 'string', maxLength: 2000 } },
  additionalProperties: false, required: ['message'] }
const lookupLimit = 8

// DSH records step/start before the final assistant/message in the same session.
function sameLookupTurn(runtime: string, thread: string, started: string | undefined, result: string) {
  if (!started || started === result) return true
  if (runtime !== 'dsh') return false
  const sequence = (id: string) => {
    const suffix = id.startsWith(thread + ':') && id.slice(thread.length + 1)
    return suffix && /^\d+$/.test(suffix) ? Number(suffix) : NaN
  }
  return sequence(result) > sequence(started)
}

export interface PeerMember {
  group: TaskGroup; envelope: ExecutionEnvelope; ticket: Ticket; attempt: Assignment
  step: PlanStep; config: ReasoningConfiguration; index: number
  rebound?: boolean
}
interface Pending {
  to: string; from: string; sender: PeerMember; turn: LiveTurn; validate(): void
  answered?: boolean
  replyTarget?: string
  settled: PromiseWithResolvers<void>
  confirmation: PromiseWithResolvers<boolean>
  resolve(answer: string): void; reject(error: Error): void
}
interface Options {
  authorize(ticket: Ticket): ReturnType<Engine['authorizePeerQuestion']>
  answerIssue?(member: PeerMember): string | undefined
  answer: PeerRequest
  clean(value: unknown): unknown
  enabled(): Set<string>
}
function describe(member: PeerMember) {
  const { ticket, attempt, step, index, config: { agent } } = member
  return { ticket_id: ticket.id, assignment_id: attempt.id, step_id: step.id, step_index: index,
    step_title: step.title, thread_id: attempt.native?.thread_id, turn_id: attempt.native?.turn_id, attempt: ticket.assignments.length, agent_id: agent.id, agent_name: agent.name, role: agent.role }
}
function sameSource(left: PeerMember, right?: PeerMember) {
  return !!right && left.ticket.id === right.ticket.id && left.attempt.id === right.attempt.id &&
    left.group.id === right.group.id && left.step.id === right.step.id && left.config.agent.id === right.config.agent.id &&
    left.rebound === right.rebound && (!left.rebound || left.group.grant_id === right.group.grant_id) &&
    (!left.attempt.native!.thread_id || left.attempt.native!.thread_id === right.attempt.native!.thread_id) &&
    left.attempt.native!.configuration_hash === right.attempt.native!.configuration_hash &&
    digest(left.attempt.native!.execution) === digest(right.attempt.native!.execution)
}

/** Routes technical questions between attempts after rechecking their current plan and execution authority. */
export class WorkerPeers {
  private readonly turns = new Map<string, LiveTurn>()
  private readonly closing = new WeakSet<LiveTurn>()
  // Untagged late answers cannot be attributed to another question on this same live turn.
  private readonly ambiguous = new WeakMap<LiveTurn, Set<string>>()
  private readonly channels = new Map<string, AbortController>()
  private readonly pending = new Map<string, Pending>()
  private readonly slots: PeerSlots
  constructor(private readonly store: Store, private readonly options: Options) {
    this.slots = new PeerSlots(store, key => this.answers.has(key))
  }

  start(attemptId: string) { peerBudget(this.store, attemptId) }
  refresh() { this.slots.refresh() }

  close(attemptId: string) {
    this.channels.get(attemptId)?.abort()
    this.channels.delete(attemptId)
    this.turns.delete(attemptId)
    for (const route of this.routes.values()) if (route.to === attemptId || route.from === attemptId) route.cancel()
    for (const request of this.pending.values()) if (request.to === attemptId) {
      request.confirmation.resolve(false)
      request.reject(new Error('接收轮次已结束。'))
    }
  }

  private member(ticket: Ticket, enabled: Set<string>, question?: string): PeerMember | undefined {
    const attempt = ticket.assignments.at(-1), native = attempt?.native
    if (!ticket.cluster || !attempt || !native?.execution || attempt.deferred || native.exit_unknown ||
      !ticket.ended && native.requests?.some(request => request.state === 'pending') ||
      (ticket.ended ? ticket.ended.outcome !== 'completed' || attempt.state !== 'ended' || attempt.report?.state !== 'ready' || native.state !== 'completed'
        : attempt.state !== 'running' || !['running', 'starting'].includes(native.state))) return
    const scope = this.options.authorize(ticket)
    if (!scope || scope.group.deleted_at || scope.group.paused || scope.group.pending_inputs?.includes(ticket.id)) return
    const { group, envelope, plan } = scope
    const index = plan.steps.findIndex(step => step.id === ticket.cluster!.stepId)
    const step = ticket.cluster.supplement?.step ?? plan.steps[index]
    const config = (ticket.cluster.supplement?.binding ?? envelope.bindings?.find(row => row.step_id === step?.id))?.configuration
    if (!step || step.id !== ticket.cluster.stepId || step.role !== ticket.cluster.role ||
      !config?.agent.enabled || !enabled.has(config.agent.id) || config.agent.role !== step.role ||
      (step.agent_id && step.agent_id !== config.agent.id) || native.runtime !== config.agent.runtime ||
      native.configuration_hash !== digest(config) || native.execution.visibility !== workerExecution(group, envelope, step).visibility) return
    const origin = native.execution, link = group.continuity?.[ticket.id]
    if (origin.grant_id === group.grant_id && (origin.envelope_id !== envelope.id || origin.plan_id !== plan.id)) return
    const rebound = origin.grant_id !== group.grant_id &&
      (link?.grant_id !== origin.grant_id || link.envelope_id !== origin.envelope_id)
    if (rebound && !retainedPeerBinding(this.store, group, plan, envelope, step, ticket, attempt, question)) return
    return { ticket, attempt, step, config, group, envelope, rebound, index: ticket.cluster.supplement ? plan.steps.length + 1 : index + 1 }
  }

  private participants(ticketId: string, attemptId: string, question?: string, targetId?: string) {
    const ticket = this.store.tickets.get(ticketId), enabled = this.options.enabled()
    const from = ticket && this.member(ticket, enabled)
    if (!from || from.ticket.ended || from.attempt.id !== attemptId) return
    const others = (targetId ? [targetId] : from.group.ticket_ids).flatMap(id => {
      if (id === ticketId || !from.group.ticket_ids.includes(id)) return []
      const peer = this.store.tickets.get(id)
      if (!peer || peer.cluster?.taskGroupId !== from.group.id) return []
      try {
        const target = this.member(peer, enabled, question)
        return target && target.attempt.id !== attemptId ? [target] : []
      } catch { return [] } // An unavailable peer cannot block the original task.
    })
    return { from, others }
  }

  private event(type: 'question' | 'reply' | 'unavailable', from: PeerMember, to: PeerMember,
    question_id: string, text: string, mode?: 'active' | 'original', timing?: { queue_ms: number; answer_ms: number } | { phase: 'return' }) {
    if (!this.store.db.isOpen) return
    const group = this.store.cluster.groups.get(from.group.id)
    if (!group || group.deleted_at) return
    this.store.cluster.events.add({ type: 'collaboration.peer_' + type, task_group_id: group.id,
      version: group.version, at: new Date().toISOString(), data: { ...describe(from), plan_id: group.plan_id, question_id, text, mode, ...timing,
        recipient_agent_id: to.config.agent.id, recipient_name: to.config.agent.name, recipient_ticket_id: to.ticket.id,
        recipient_title: to.step.title, recipient_assignment_id: to.attempt.id, recipient_step_id: to.step.id } })
  }

  private readonly answers = new Set<string>()
  private readonly routes = new Map<string, { from: string; to: string; cancel(): void }>()

  // Serialise questions for a completed native thread even when idle retention is disabled.
  busy(group: string, runtime: string, thread?: string) {
    return !!thread && this.answers.has(JSON.stringify([group, runtime, thread]))
  }

  private async answer(to: PeerMember, id: string, prompt: string, signal: AbortSignal, validate: () => void) {
    const native = to.attempt.native!
    if (!native.thread_id || !native.turn_id) throw new Error('缺少原会话回执。')
    const key = JSON.stringify([to.group.id, native.runtime, native.thread_id])
    if (this.answers.has(key)) throw new Error('原会话仍在答疑。')
    this.answers.add(key)
    try {
      validate()
      return await this.options.answer(to, id, prompt, signal, validate)
    } finally {
      this.answers.delete(key)
      this.refresh()
    }
  }

  private matches(member: PeerMember, turn?: LiveTurn): turn is LiveTurn {
    const native = member.attempt.native!
    if (!turn?.turn_id || !native.thread_id || turn.thread_id !== native.thread_id ||
      this.turns.get(member.attempt.id) !== turn) return false
    if (isApiRuntime(native.runtime) || native.runtime === 'dsh')
      return turn.delivery === 'next_step' && turn.turn_id === native.thread_id + ':loop'
    return native.runtime === 'claude_cli' ? turn.turn_id.startsWith(native.thread_id + ':') : turn.turn_id === native.turn_id
  }

  private async send(turn: LiveTurn, text: string, validate: () => void, unconfirmed?: () => void) {
    validate()
    const receipt = await turn.steer(text, undefined, { original: text, peer_question: true, peer_check: validate })
    const confirm = async () => {
      const ack = receipt.state === 'queued' ? await receipt.confirmation : receipt
      validate()
      if (ack?.state !== 'delivered') throw new Error('当前轮次未确认接收。')
    }
    // API and DSH cannot claim the next-step input until wait_for_peer has returned.
    if (unconfirmed && turn.delivery === 'next_step' && receipt.state === 'queued') {
      void confirm().catch(unconfirmed) // Do not wait for an input that only the following step can claim.
      return
    }
    await confirm()
  }

  private async deliver(turn: LiveTurn, from: PeerMember, to: PeerMember, id: string, text: string, validate: () => void, replyTarget?: string) {
    const response = Promise.withResolvers<string>()
    const pending: Pending = { from: from.attempt.id, sender: from, to: to.attempt.id, turn, validate, replyTarget, settled: Promise.withResolvers<void>(),
      confirmation: Promise.withResolvers<boolean>(), resolve: response.resolve, reject: response.reject }
    this.pending.set(id, pending)
    const confirm = this.send(turn, text, validate).then(() => {
      validate()
      if (this.pending.get(id) !== pending) throw new Error('目标回合已结束。')
      pending.confirmation.resolve(true)
    })
    const [answer] = await Promise.all([response.promise, confirm])
    return answer
  }

  private hasCycle(source: string, target: string) {
    const reachable = new Set([target])
    for (const id of reachable) for (const route of this.routes.values()) if (route.from === id) reachable.add(route.to)
    return reachable.has(source)
  }

  private contactIssue(from: PeerMember, to: PeerMember, live: LiveTurn | undefined) {
    const destination = to.attempt.native!
    if (!to.ticket.ended ? !this.matches(to, live) || this.closing.has(live) : !destination.thread_id || !destination.turn_id)
      return '成员暂无可核验的原会话或活动回合。'
    if (to.ticket.ended) {
      const receipt = this.store.get<{ thread: string; result: string }>('native-peer-receipt:' + to.attempt.id)
      if (receipt?.thread === destination.thread_id && receipt?.result === 'unavailable') return unavailable
      if (this.store.get('native-peer-pending:' + to.attempt.id) && !this.busy(to.group.id, destination.runtime, destination.thread_id))
        return '上次答疑的操作结果待核实。'
      const issue = this.options.answerIssue?.(to)
      if (issue) return issue
    }
    if (this.hasCycle(from.attempt.id, to.attempt.id)) return '成员正等待你的答复，请先处理已有问题。'
    if ([...this.pending.values()].some(p => p.to === from.attempt.id))
      return '答疑期间不能转问其他成员，请先答复已有问题。'
    if ([...this.routes.values()].some(r => r.to === to.attempt.id && r.from === from.attempt.id))
      return '该成员尚未答复，请先等待。'
  }

  // A lookup describes approved work, including steps not yet dispatched. Only a
  // freshly authorized peer can be contacted. Never send the underlying bindings.
  private taskMembers(from: PeerMember, others: PeerMember[], canAsk: boolean) {
    const { group, envelope } = from
    const plan = group.plan_id && this.store.cluster.plans.get(group.plan_id)
    if (!plan || group.plan_id !== plan.id || plan.task_group_id !== group.id || plan.hash !== envelope.plan_hash)
      throw new Error('成员查询对应的计划已失效。')
    const tickets = group.ticket_ids.map(id => this.store.tickets.get(id))
      .filter(ticket => currentTicket(group, plan.hash, ticket))
    const steps = [...plan.steps, ...tickets.flatMap(ticket => ticket.cluster.supplement?.step ?? [])]
    const rows = steps.flatMap(step => {
      const ticket = tickets.find(t => t.cluster.stepId === step.id)
      const binding = ticket?.cluster.supplement?.binding ?? envelope.bindings?.find(b => b.step_id === step.id)
      const agent = binding?.configuration.agent
      if (!ticket || !agent || binding?.step_id !== step.id || agent.role !== step.role ||
          ticket.cluster.role !== step.role || step.agent_id && step.agent_id !== agent.id) return []
      const attempt = ticket.assignments.at(-1)
      const target = others.find(m => m.ticket.id === ticket.id)
      const issue = target ? this.contactIssue(from, target, this.turns.get(target.attempt.id))
        : ticket.ended?.outcome === 'completed' && ticket.id !== from.ticket.id ? '成员授权、角色或原执行记录不可用。' : undefined
      const contactable = canAsk && !!target && !issue
      return [{ step_id: step.id, agent_id: agent.id, name: agent.name, title: step.title,
        state: attempt ? workItemState(group, ticket, attempt) : 'pending', contactable,
        ...(issue && ticket.ended && { reason: issue }) }]
    })
    // Resolve configured secrets once per snapshot, not once per field.
    return this.options.clean(rows) as typeof rows
  }

  private async exchange(id: string, from: PeerMember, to: PeerMember, question: string, signal: AbortSignal,
    sourceTurn: LiveTurn | undefined, denied: (reason: string) => string) {
    const active = !to.ticket.ended
    const live = active ? this.turns.get(to.attempt.id) : undefined
    const destination = to.attempt.native!
    const issue = this.contactIssue(from, to, live)
    if (issue) return denied(issue)

    const controller = new AbortController()
    const cancel = () => controller.abort()
    const work = AbortSignal.any([signal, controller.signal])
    const validate = () => {
      work.throwIfAborted()
      const current = this.participants(from.ticket.id, from.attempt.id, id, to.ticket.id)
      const target = current?.others.find(m => sameSource(to, m))
      if (!sameSource(from, current?.from) || !target || !!target.ticket.ended !== !!to.ticket.ended ||
        (sourceTurn ? !this.matches(current!.from, sourceTurn)
          : from.attempt.native!.turn_id !== current!.from.attempt.native!.turn_id) ||
        (active ? !this.matches(target, live) : target.attempt.native!.turn_id !== destination.turn_id ||
          digest(target.attempt.report) !== digest(to.attempt.report)))
        throw new Error('工作项、回合、授权或版本已变化。')
    }
    validate()
    const key = digest([to.attempt.id, question.replace(/[\s?？]/gu, '')])
    const admitted = Date.now(), deadline = admitted + peerBudget(this.store, from.attempt.id).wait_seconds * 1000
    let started: number | undefined
    const timing = () => {
      const end = Date.now()
      return { queue_ms: Math.max(0, (started ?? end) - admitted), answer_ms: Math.max(0, end - (started ?? end)) }
    }
    const refused = admitQuestion(this.store, from.attempt.id, key, () => this.event('question', from, to, id, question))
    if (refused) return denied(refused)
    const check = () => {
      if (Date.now() >= deadline) throw new Error('答疑已超时。')
      validate()
    }
    const timer = setTimeout(cancel, Math.max(0, deadline - Date.now())).unref()
    const interrupted = Promise.withResolvers<never>()
    const interrupt = () => interrupted.reject(work.reason)
    const thread = active ? undefined : JSON.stringify([to.group.id, destination.runtime, destination.thread_id])
    let end: (() => void) | undefined, unlink: (() => void) | undefined
    try {
      unlink = resourcesFor(this.store).depend(from.attempt.id, to.attempt.id)
      this.routes.set(id, { from: from.attempt.id, to: to.attempt.id, cancel })
      work.addEventListener('abort', interrupt, { once: true })
      await Promise.race([interrupted.promise, this.slots.acquire(id, thread, check, cancel)])
      check()
      if (live && this.closing.has(live)) throw new Error('目标回合已结束。')
      started = Date.now()
      end = beginPeerAnswer(this.store, to.attempt.id, id)
      const label = address(from)
      const sender = this.addressed(to, '@' + label + ' 回复').size === 1 ? label : from.step.id
      const replyTarget = live && this.ambiguous.get(live)?.has(from.step.id) ? from.step.id + '~' + id.slice(0, 12) : undefined
      const prompt = peerPrompt(replyTarget ?? sender, question, !!live, destination.runtime === 'antigravity_cli')
      const response = await Promise.race([interrupted.promise, live
        ? this.deliver(live, from, to, id, prompt, check, replyTarget)
        : this.answer(to, id, prompt, work, check)])
      check()
      const answer = String(this.options.clean(response))
      this.event('reply', to, from, id, answer, live ? 'active' : 'original', timing())
      const unconfirmed = () => this.event('unavailable', from, to, id,
        '成员已答复，但未确认送达原提问回合。答复保留在工作记录中，未自动重发。', undefined, { phase: 'return' })
      return { text: '@' + address(to) + ' 答复（仅供参考）' + answer, validate, unconfirmed, deadline,
        settle: this.pending.get(id)?.settled.resolve }
    } catch (cause) {
      if (live && this.pending.has(id)) {
        const uncertain = this.ambiguous.get(live) ?? new Set<string>()
        uncertain.add(from.step.id)
        this.ambiguous.set(live, uncertain)
      }
      const error = Date.now() >= deadline ? '成员答疑超时。' :
        cause instanceof NativeSessionUnavailable && cause.thread === (destination.thread_id ?? '') ? unavailable :
        '未取得有效答复，成员、执行状态或会话可能已变化。'
      if (!signal.aborted) this.event('unavailable', from, to, id, error, undefined, timing())
      this.pending.get(id)?.settled.resolve()
      return error
    } finally {
      clearTimeout(timer)
      work.removeEventListener('abort', interrupt)
      this.pending.get(id)?.confirmation.resolve(false)
      this.pending.get(id)?.reject(new Error('本次答疑已关闭。'))
      this.pending.delete(id)
      this.routes.delete(id)
      unlink?.()
      end?.()
      this.slots.release(id)
    }
  }

  private addressed(member: PeerMember, text: string) {
    // Resolve the name against the whole approved plan before applying availability or pending-question filters.
    const plan = this.store.cluster.plans.get(member.group.plan_id!)
    // Explicit step IDs outrank aliases even when the requested attempt is unavailable.
    const exact = /^@([a-zA-Z0-9_-]+)[\s:：]+(.+)$/u.exec(text)
    if (exact && plan?.steps.some(step => step.id === exact[1])) return new Map([[exact[1]!, exact[2]!.trim()]])
    const labels = (plan?.steps ?? []).flatMap(step => {
      const agent = member.envelope.bindings?.find(row => row.step_id === step.id)?.configuration.agent
      const body = agent && directed(text, step, agent)
      return body ? [{ id: step.id, body }] : []
    })
    return new Map(longest(labels, row => row.body).map(row => [row.id, row.body]))
  }

  private receive(member: PeerMember, turn: LiveTurn, text: string) {
    const targets = this.addressed(member, text)
    if (targets.size > 1) return false
    const matches = longest([...this.pending.values()].flatMap(p => {
      if (p.to !== member.attempt.id || p.turn !== turn) return []
      const body = p.replyTarget ? text.startsWith('@' + p.replyTarget + ' ') && text.slice(p.replyTarget.length + 2).trim()
        : targets.get(p.sender.step.id) ?? (!targets.size && p.sender.ticket.cluster?.supplement
        ? directed(text, p.sender.step, p.sender.config.agent) : undefined)
      return body ? [{ p, body }] : []
    }), row => row.body)
    if (matches.length !== 1) return false
    const { p, body } = matches[0]!
    if (body.length > 2400 || /[?？]$/.test(body)) return false
    if (p.answered) return p
    p.answered = true
    void p.confirmation.promise.then(ok => {
      if (!ok) return
      try { p.validate(); p.resolve(body) } catch { p.reject(new Error('问题已失效。')) }
    })
    return p
  }

  wrap(ticketId: string, attemptId: string, adapter: Reasoner): Reasoner {
    const peers = this, owner = new AbortController()
    // Bound repeated reads independently of questions, including re-entry after paging.
    let lookups = 0
    if (this.channels.has(attemptId)) this.close(attemptId)
    this.channels.set(attemptId, owner)
    return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities,
      async run(role, input, schema, signal, configuration, session, observe) {
        const groupId = peers.store.tickets.get(ticketId)?.cluster?.taskGroupId
        if (!configuration || !groupId || !session?.formal_worker || session.peer_answer || configuration.auxiliary_instruction ||
            configuration.prompt_purpose === 'format_correction' || (peers.store.cluster.groups.get(groupId)?.ticket_ids.length ?? 0) < 2)
          return adapter.run(role, input, schema, signal, configuration, session, observe)
        const source = peers.participants(ticketId, attemptId)
        if (!source || source.from.config.agent.id !== configuration.agent.id || source.from.step.role !== role ||
            configuration.ticket_id !== ticketId || configuration.task_id !== groupId)
          return adapter.run(role, input, schema, signal, configuration, session, observe)
        const invocation = new AbortController()
        const work = AbortSignal.any([owner.signal, signal, invocation.signal])
        const snapshot = peerBudget(peers.store, attemptId)
        const runtime = configuration.agent.runtime, agy = runtime === 'antigravity_cli'
        const pinned = agy || runtime === 'claude_cli'
        const fallback = !isApiRuntime(runtime) && (agy || snapshot.questions > 0 && adapter.capabilities?.intermediate !== 'native')
        const envelope = extendHostEnvelope(schema, fallback ? [lookupAction, messageAction] : [lookupAction])
        const attachmentRule = envelope.schema.required.includes('attachment_notes')
          ? '查询和定向消息均须在 response 同级保留空数组 attachment_notes，不同时提交附件笔记。' : ''
        const denied = (reason: string) => {
          if (!invalidQuestion(peers.store, attemptId)) throw new Error('无效成员消息已达上限。')
          return reason
        }
        const currentSource = () => {
          work.throwIfAborted()
          session.assertWork?.()
          const current = peers.participants(ticketId, attemptId)
          if (!current || !sameSource(source.from, current.from)) throw new Error('提问工作项或授权已变化。')
          return current
        }
        const lookupMembers = (thread: string, turn: string) => {
          const current = currentSource(), origin = current.from.attempt.native!
          if (!thread?.trim() || !turn?.trim() || origin.thread_id && origin.thread_id !== thread ||
              !sameLookupTurn(runtime, thread, origin.turn_id, turn))
            throw new Error('成员查询会话或回合不匹配。')
          if (++lookups > lookupLimit) throw new Error('本次执行的成员查询次数已达上限。')
          const budget = peerBudget(peers.store, attemptId)
          source.others = current.others
          return peers.taskMembers(current.from, current.others, budget.accepted.length < budget.questions)
        }
        const ask = async (id: string, text: string, turn?: LiveTurn) => {
          const current = currentSource()
          if (!directMessage(text)) return denied('请单独发送一条定向技术问题。')
          const targets = peers.addressed(current.from, text)
          const candidates = longest(current.others.flatMap(m => {
            const question = targets.get(m.step.id) ?? (!targets.size && m.ticket.cluster?.supplement
              ? directed(text, m.step, m.config.agent) : undefined)
            return question ? [{ m, question }] : []
          }), row => row.question)
          if (targets.size === 1 && !targets.has(current.from.step.id) && !candidates.length)
            return denied(`该工作项当前不可联系，可用 ${lookupAction.properties.action.const} 查询分工和状态。`)
          if (targets.size > 1 || candidates.length !== 1) {
            const choices = candidates.length ? candidates.map(c => c.m) : current.others
            return denied('请明确工作项。' + choices.slice(0, 6).map(m => '@' + address(m) + '（@' + m.step.id + '）').join('、'))
          }
          const { m, question } = candidates[0]!
          if (question.length > 1600 || !/[?？]$/.test(question) || !question.replace(/[\s?？]/gu, ''))
            return denied('请用简短的技术问题。')
          const old = source.others.find(item => item.step.id === m.step.id)
          if (old && !sameSource(old, m)) return denied('原工作项已变更，请重新核对交接。')
          return peers.exchange(id, current.from, m, String(peers.options.clean(question)), work, turn, denied)
        }
        const waiting = new Map<string, Promise<void>>()
        const receipts = new Set<string>()
        let note: string | undefined, roster: ReturnType<typeof lookupMembers> | undefined
        try {
          for (let messages = 0; messages <= snapshot.questions + INVALID_LIMIT;) {
            const budget = peerBudget(peers.store, attemptId)
            const instruction = !budget.questions ? lookupProtocol + attachmentRule + '本次执行已关闭主动提问，仍可直接答复本任务成员。' :
              [peerProtocol, '本次执行最多' + budget.questions + '问，剩余' + (budget.questions - budget.accepted.length) +
               '问，每问最多等待' + budget.wait_seconds + '秒（含排队），全局同时' +
               readCollaborationSettings(peers.store.db).peer_slots + '组。', agy ? agyQuestion : fallback ? '用 message 发送。' : '', attachmentRule].filter(Boolean).join('\n')
            let live: LiveTurn | undefined, open = true
            const nativeQuestions = new Map<string, { turn: LiveTurn; task: ReturnType<typeof ask>; posted: boolean }>()
            const config: ReasoningConfiguration = { ...configuration,
              ...(isApiRuntime(runtime) && { list_task_members: lookupMembers }),
              wait_for_peer: async () => { while (waiting.size) await Promise.all(waiting.values()) },
              context_protocol: !pinned && instruction ? [configuration.context_protocol, instruction].filter(Boolean).join('\n')
                : configuration.context_protocol,
              on_peer_text(text, thread, message, replyOnly) {
                const turn = live
                if (!open || work.aborted || !turn || peers.closing.has(turn) || thread !== turn.thread_id || !directMessage(text)) return false
                try {
                  const current = currentSource()
                  if (!peers.matches(current.from, turn)) return false
                  const receipt = message && digest([thread, turn.turn_id, message, text.trim()])
                  if (receipt && receipts.has(receipt)) return true
                  if (peers.receive(current.from, turn, text.trim())) {
                    if (receipt) receipts.add(receipt)
                    return true
                  }
                  if (replyOnly) return false
                  if (!/[?？]$/.test(text.trim()) || !current.others.length && !peers.addressed(current.from, text.trim()).size) return false
                  if (peerBudget(peers.store, attemptId).invalid >= INVALID_LIMIT) return true
                  if (receipt) receipts.add(receipt)
                  const id = randomUUID()
                  const raw = text.trim()
                  const request = { turn, task: ask(id, raw, turn), posted: false }
                  if (agy && !nativeQuestions.has(raw)) nativeQuestions.set(raw, request)
                  const failedStatus = () => {
                    if (work.aborted || !peers.store.db.isOpen) return
                    const group = peers.store.cluster.groups.get(groupId)
                    if (group && !group.deleted_at) peers.store.cluster.events.add({ type: 'collaboration.peer_return_failed',
                      task_group_id: groupId, version: group.version, at: new Date().toISOString(),
                      data: { ...describe(current.from), question_id: id, reason: '原提问回合未能接收答疑状态，未自动重发。' } })
                  }
                  const response = request.task.then(reply => {
                    if (peers.closing.has(turn)) {
                      if (typeof reply !== 'string') {
                        reply.settle?.()
                        if (!agy) reply.unconfirmed()
                      }
                      return
                    }
                    request.posted = true
                    const validate = () => {
                      if (!peers.matches(currentSource().from, turn)) throw new Error('原提问回合已结束。')
                      if (typeof reply !== 'string') reply.validate()
                    }
                    if (typeof reply === 'string') return peers.send(turn, reply, validate, failedStatus)
                    // Receiving an answer and delivering it back to the questioner are two different receipts.
                    let timedOut = false, notified = false
                    const failed = () => {
                      if (notified) return
                      notified = true
                      reply.unconfirmed()
                    }
                    const limit = Promise.withResolvers<void>()
                    const timer = setTimeout(() => { timedOut = true; failed(); limit.resolve() },
                      Math.max(0, reply.deadline - Date.now())).unref()
                    const sent = peers.send(turn, reply.text, () => {
                      if (timedOut || Date.now() >= reply.deadline) throw new Error('答疑已超时。')
                      validate()
                    }, failed)
                    reply.settle?.()
                    return Promise.race([sent.catch(failed), limit.promise]).finally(() => clearTimeout(timer))
                  }).catch(failedStatus).finally(() => waiting.delete(id))
                  waiting.set(id, response)
                  return true
                } catch { return false }
              } }
            work.throwIfAborted()
            // AGY and Claude pin process rules. Do not bind attempt quotas to the original session profile.
            const payload = JSON.parse(input)
            if (instruction && pinned) payload.instruction = [payload.instruction, instruction].filter(Boolean).join('\n')
            if (note) payload.peer_note = note
            if (roster) payload.task_members = roster
            roster = undefined
            const result = await adapter.run(role, JSON.stringify(payload), envelope.schema, signal, config, session, turn => {
              if (!open || work.aborted) return
              if (turn) peers.turns.set(attemptId, turn)
              // The terminal AGY message can answer a previously delivered question.
              // Keep only its old identity until the exact result is checked, never send to it again.
              else if (live && agy && fallback && (nativeQuestions.size || [...peers.pending.values()].some(p => p.turn === live))) {
                peers.closing.add(live)
                observe?.()
                return
              }
              else if (peers.turns.get(attemptId) === live) peers.turns.delete(attemptId)
              live = turn
              observe?.(turn)
            })
            open = false
            if (live) peers.closing.add(live)
            const output = envelope.value(result.output) as { message?: string; action?: string } | undefined
            const standalone = result.native_output !== false && standalonePeerAction(envelope.schema, result.output)
            if (output?.action === lookupAction.properties.action.const) {
              if (!standalone) throw new Error('成员查询须单独提交，不能与其他动作或格式纠正合并。')
              roster = lookupMembers(result.thread_id, result.turn_id)
              peers.turns.delete(attemptId)
              note = undefined
              continue
            }
            if (!fallback || !standalone || typeof output?.message !== 'string')
              return { ...result, output: envelope.finish(result.output) }
            messages++
            const member = currentSource().from, origin = member.attempt.native!
            if (!result.thread_id?.trim() || !result.turn_id?.trim() || origin.thread_id && origin.thread_id !== result.thread_id ||
              origin.turn_id && origin.turn_id !== result.turn_id) throw new Error('提问会话或回合不匹配。')
            if (agy && live && result.thread_id === live.thread_id && result.turn_id === live.turn_id && directMessage(output.message)) {
              const pending = peers.receive(member, live, output.message.trim())
              if (pending) {
                await pending.settled.promise
                currentSource()
                note = '本次答疑已结束，请继续本工作项。'
                peers.turns.delete(attemptId)
                continue
              }
              // Native text and the terminal structured message can represent one
              // question. Transfer only an unsent note from this exact turn, never replay it.
              const prior = nativeQuestions.get(output.message.trim())
              if (prior && prior.turn === live && !prior.posted) {
                const reply = await prior.task
                currentSource()
                if (typeof reply !== 'string') reply.validate()
                note = typeof reply === 'string' ? reply : reply.text
                peers.turns.delete(attemptId)
                continue
              }
            }
            if (peers.turns.get(attemptId) === live) peers.turns.delete(attemptId)
            const reply = await ask(randomUUID(), output.message.trim())
            try {
              currentSource()
              if (typeof reply !== 'string') reply.validate()
              note = typeof reply === 'string' ? reply : reply.text
            } finally { if (typeof reply !== 'string') reply.settle?.() }
          }
          throw new Error('本次成员交流回合已达上限。')
        } finally {
          invocation.abort()
          if (peers.channels.get(attemptId) === owner) peers.turns.delete(attemptId)
        }
      } }
  }
}

const titles: Record<string, string> = { verifier: '验收员', document_builder: '文档员', executor: '执行员', analyst: '分析员', researcher: '调研员' }
const address = (m: PeerMember) => m.config.agent.name + '·' + m.step.title
function directMessage(text: string) {
  return typeof text === 'string' && text.length <= 3000 && /^@[^@\r\n\u2028\u2029]+$/u.test(text.trim())
}
// Prefer the longest complete addressee before applying dependency hints (e.g. Android vs Android Native).
function longest<T>(rows: T[], body: (item: T) => string) {
  const length = Math.min(...rows.map(item => body(item).length))
  return rows.filter(item => body(item).length === length)
}
function directed(text: string, step: PlanStep, agent: ReasoningConfiguration['agent']) {
  const names = [agent.id, agent.name, roleName(agent.role), titles[agent.role], agent.role].filter((x): x is string => !!x)
  const labels = [step.id, step.title, ...names.flatMap(name => [name, name + '·' + step.title])]
  for (const label of labels.sort((a, b) => b.length - a.length)) {
    if (!text.startsWith('@' + label)) continue
    const rest = text.slice(label.length + 1)
    if (/^[\s:：]/.test(rest)) return rest.replace(/^[\s:：]+/, '').trim()
  }
}
