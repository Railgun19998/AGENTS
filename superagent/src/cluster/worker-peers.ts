/** Formal peer questions are scoped to two approved attempts. They are never user decisions or delivery receipts. */
import { randomUUID } from 'node:crypto'
import { beginPeerAnswer } from './worker-session-status.ts'
import { roleName } from './configuration-model.ts'
import type { Store } from '../app/store.ts'
import type { Engine } from '../core/engine.ts'
import type { Assignment, Ticket } from '../core/model.ts'
import type { LiveTurn, Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { extendHostEnvelope } from '../executor/adapters/host-envelope.ts'
import type { ReasoningConfiguration } from './configuration-model.ts'
import { independentVerification, isApiRuntime, ROLES, type ExecutionEnvelope, type PlanStep, type TaskGroup } from './model.ts'
import { digest } from './engine.ts'
import { peerPrompt, unavailable, type PeerRequest } from './peer-answer.ts'
import { NativeSessionUnavailable } from '../executor/adapters/native-session.ts'
import { retainedPeerBinding, workerExecution } from './worker-continuation.ts'

const LIMIT = 4
export const peerProtocol = '技术疑问先查交接，仍缺信息可单独发中间消息“@工作项名 问题？”（可用精确 step_id，最多4问）。答复仅供参考，不能授权、派工或代替验收。'
const agyQuestion = '需咨询时优先单独提交 {"response":{"message":"@step_id 技术问题？"}}，将 step_id 替换为目标步骤编号。收到 peer_note 后继续原任务。写在 blocked、summary 或最终报告中的问题不会发送。'
export function canAsk(step: PlanStep) {
  return independentVerification(step) || step.role === 'document_builder' || step.role === 'reporter' ||
    step.duty === 'document' && !ROLES.some(role => role === step.role) && step.role !== 'planner'
}

export interface PeerMember {
  group: TaskGroup; envelope: ExecutionEnvelope; ticket: Ticket; attempt: Assignment
  step: PlanStep; config: ReasoningConfiguration; index: number
  rebound?: boolean
}
interface Pending {
  to: string; from: string; sender: PeerMember; turn: LiveTurn; validate(): void
  confirmation: PromiseWithResolvers<boolean>
  resolve(answer: string): void; reject(error: Error): void
}
interface Options {
  authorize(ticket: Ticket): ReturnType<Engine['authorizePeerQuestion']>
  answer: PeerRequest
  clean(text: string): string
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
    left.attempt.native!.execution?.visibility === right.attempt.native!.execution?.visibility
}

/** Routes technical questions between attempts after rechecking their current plan and execution authority. */
export class WorkerPeers {
  private readonly turns = new Map<string, LiveTurn>()
  private readonly channels = new Map<string, AbortController>()
  private readonly pending = new Map<string, Pending>()
  constructor(private readonly store: Store, private readonly options: Options) {}

  close(attemptId: string) {
    this.channels.get(attemptId)?.abort()
    this.channels.delete(attemptId)
    this.turns.delete(attemptId)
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
    if (!step || !config?.agent.enabled || !enabled.has(config.agent.id) || config.agent.role !== step.role ||
      (step.agent_id && step.agent_id !== config.agent.id) || native.runtime !== config.agent.runtime ||
      native.configuration_hash !== digest(config) || native.execution.visibility !== workerExecution(group, envelope, step).visibility) return
    const origin = native.execution, link = group.continuity?.[ticket.id]
    const rebound = origin.grant_id !== group.grant_id &&
      (link?.grant_id !== origin.grant_id || link.envelope_id !== origin.envelope_id)
    if (rebound && !retainedPeerBinding(this.store, group, plan, envelope, step, ticket, attempt, question)) return
    return { ticket, attempt, step, config, group, envelope, rebound, index: ticket.cluster.supplement ? plan.steps.length + 1 : index + 1 }
  }

  private participants(ticketId: string, attemptId: string, question?: string) {
    const ticket = this.store.tickets.get(ticketId), enabled = this.options.enabled()
    const from = ticket && this.member(ticket, enabled)
    if (!from || from.ticket.ended || from.attempt.id !== attemptId) return
    const others = from.group.ticket_ids.flatMap(id => {
      if (id === ticketId) return []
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
    question_id: string, text: string, mode?: 'active' | 'original') {
    const group = this.store.cluster.groups.get(from.group.id)
    if (!group || group.deleted_at) return
    this.store.cluster.events.add({ type: 'collaboration.peer_' + type, task_group_id: group.id,
      version: group.version, at: new Date().toISOString(), data: { ...describe(from), plan_id: group.plan_id, question_id, text, mode,
        recipient_agent_id: to.config.agent.id, recipient_name: to.config.agent.name, recipient_ticket_id: to.ticket.id,
        recipient_title: to.step.title, recipient_assignment_id: to.attempt.id, recipient_step_id: to.step.id } })
  }

  private readonly answers = new Map<string, Promise<void>>()
  private readonly routes = new Map<string, { from: string; to: string }>()

  // Serialise questions for a completed native thread even when idle retention is disabled.
  busy(group: string, runtime: string, thread?: string) {
    return !!thread && this.answers.has(JSON.stringify([group, runtime, thread]))
  }

  private async answer(to: PeerMember, id: string, prompt: string, signal: AbortSignal, validate: () => void) {
    const native = to.attempt.native!
    if (!native.thread_id || !native.turn_id) throw new Error('缺少原会话回执。')
    const key = JSON.stringify([to.group.id, native.runtime, native.thread_id])
    const prior = this.answers.get(key)
    const task = (async () => {
      await prior
      validate()
      return this.options.answer(to, id, prompt, signal, validate)
    })()
    const done = task.then(() => {}, () => {}).finally(() => {
      if (this.answers.get(key) === done) this.answers.delete(key)
    })
    this.answers.set(key, done)
    return task
  }

  private matches(member: PeerMember, turn?: LiveTurn): turn is LiveTurn {
    const native = member.attempt.native!
    if (!turn?.turn_id || !native.thread_id || turn.thread_id !== native.thread_id ||
      this.turns.get(member.attempt.id) !== turn) return false
    if (isApiRuntime(native.runtime) || native.runtime === 'dsh')
      return turn.delivery === 'next_step' && turn.turn_id === native.thread_id + ':loop'
    return native.runtime === 'claude_cli' ? turn.turn_id.startsWith(native.thread_id + ':') : turn.turn_id === native.turn_id
  }

  private async send(turn: LiveTurn, text: string, waitForReceipt = true) {
    const receipt = await turn.steer(text, undefined, { original: text, peer_question: true })
    if (!waitForReceipt && receipt.state === 'queued') return
    const ack = receipt.state === 'queued' ? await receipt.confirmation : receipt
    if (ack?.state !== 'delivered') throw new Error('当前轮次未确认接收。')
  }

  private async deliver(turn: LiveTurn, from: PeerMember, to: PeerMember, id: string, text: string, validate: () => void) {
    const response = Promise.withResolvers<string>()
    const pending: Pending = { from: from.attempt.id, sender: from, to: to.attempt.id, turn, validate,
      confirmation: Promise.withResolvers<boolean>(), resolve: response.resolve, reject: response.reject }
    this.pending.set(id, pending)
    const confirm = this.send(turn, text).then(() => {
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

  private async exchange(from: PeerMember, to: PeerMember, question: string, signal: AbortSignal) {
    const id = randomUUID(), timeout = AbortSignal.timeout(90_000), work = AbortSignal.any([timeout, signal])
    const live = this.turns.get(to.attempt.id)
    const validate = () => {
      work.throwIfAborted()
      const current = this.participants(from.ticket.id, from.attempt.id, id)
      const target = current?.others.find(m => sameSource(to, m))
      if (!sameSource(from, current?.from) || !target || !!target.ticket.ended !== !!to.ticket.ended ||
        (to.ticket.ended ? digest(target.attempt.report) !== digest(to.attempt.report) : !this.matches(target, live)))
        throw new Error('工作项、回合、授权或版本已变化。')
    }
    if (this.hasCycle(from.attempt.id, to.attempt.id)) return '成员正等待你的答复，请先处理已有问题。'
    if ([...this.routes.values()].some(r => r.to === to.attempt.id && r.from === from.attempt.id))
      return '该成员尚未答复，请先等待。'
    const interrupted = Promise.withResolvers<never>()
    const cancel = () => interrupted.reject(work.reason)
    let end: (() => void) | undefined
    try {
      validate()
      this.routes.set(id, { from: from.attempt.id, to: to.attempt.id })
      this.event('question', from, to, id, question)
      end = beginPeerAnswer(this.store, to.attempt.id, id)
      work.addEventListener('abort', cancel, { once: true })
      const prompt = peerPrompt(address(from), question, !!live)
      const response = await Promise.race([interrupted.promise, live
        ? this.deliver(live, from, to, id, prompt, validate)
        : this.answer(to, id, prompt, work, validate)])
      validate()
      const answer = this.options.clean(response)
      this.event('reply', to, from, id, answer, live ? 'active' : 'original')
      return '@' + address(to) + ' 答复（仅供参考）' + answer
    } catch (cause) {
      const error = timeout.aborted ? '成员答疑超时。' :
        cause instanceof NativeSessionUnavailable && cause.thread === (to.attempt.native?.thread_id ?? '') ? unavailable :
        '未取得有效答复，成员、执行状态或会话可能已变化。'
      if (!signal.aborted && this.routes.has(id)) this.event('unavailable', from, to, id, error)
      return error
    } finally {
      work.removeEventListener('abort', cancel)
      this.pending.get(id)?.confirmation.resolve(false)
      this.pending.get(id)?.reject(new Error('本次答疑已关闭。'))
      this.pending.delete(id)
      this.routes.delete(id)
      end?.()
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
    const matches = longest([...this.pending.values()].flatMap(p => {
      if (p.to !== member.attempt.id || p.turn !== turn) return []
      const body = targets.get(p.sender.step.id) ?? (!targets.size && p.sender.ticket.cluster?.supplement
        ? directed(text, p.sender.step, p.sender.config.agent) : undefined)
      return body ? [{ p, body }] : []
    }), row => row.body)
    if (matches.length !== 1) return false
    const { p, body } = matches[0]!
    if (body.length > 2400 || /[?？]$/.test(body)) return false
    void p.confirmation.promise.then(ok => {
      if (!ok) return
      try { p.validate(); p.resolve(body) } catch { p.reject(new Error('问题已失效。')) }
    })
    return true
  }

  wrap(ticketId: string, attemptId: string, adapter: Reasoner): Reasoner {
    const peers = this, owner = new AbortController(), seen = new Set<string>()
    this.channels.set(attemptId, owner)
    let used = 0
    return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities,
      async run(role, input, schema, signal, configuration, session, observe) {
        const groupId = peers.store.tickets.get(ticketId)?.cluster?.taskGroupId
        if (!configuration || !groupId || (peers.store.cluster.groups.get(groupId)?.ticket_ids.length ?? 0) < 2)
          return adapter.run(role, input, schema, signal, configuration, session, observe)
        const work = AbortSignal.any([owner.signal, signal])
        const source = peers.participants(ticketId, attemptId)
        const active = source && canAsk(source.from.step)
        // AGY can stream native text, but a turn may contain only the structured response.
        // Keep both paths behind the same sender, authorization, duplicate and question limits.
        const agy = configuration.agent.runtime === 'antigravity_cli'
        const fallback = active && !isApiRuntime(configuration.agent.runtime) && (agy || adapter.capabilities?.intermediate !== 'native')
          ? extendHostEnvelope(schema, [{ type: 'object', properties: { message: { type: 'string', maxLength: 2000 } },
              additionalProperties: false, required: ['message'] }]) : undefined
        const ask = async (text: string) => {
          work.throwIfAborted()
          session?.assertWork?.()
          const current = peers.participants(ticketId, attemptId)
          if (!current || !active || !canAsk(current.from.step)) throw new Error('提问工作项或授权已变化。')
          if (++used > LIMIT) return '已达到提问上限，请根据已有资料继续工作。'
          const targets = peers.addressed(current.from, text)
          const candidates = longest(current.others.flatMap(m => {
            const question = targets.get(m.step.id) ?? (!targets.size && m.ticket.cluster?.supplement
              ? directed(text, m.step, m.config.agent) : undefined)
            return question ? [{ m, question }] : []
          }), row => row.question)
          const closest = candidates.filter(({ m }) => current.from.step.depends_on.includes(m.step.id) ||
            current.from.step.input_files?.some(f => f.from_step === m.step.id))
          const match = candidates.length === 1 ? candidates[0] : closest.length === 1 ? closest[0] : undefined
          if (!match) {
            const choices = candidates.length ? candidates.map(c => c.m) : current.others.filter(m =>
              current.from.step.depends_on.includes(m.step.id))
            return '请明确工作项。' + choices.slice(0, 6).map(m => '@' + address(m)).join('、')
          }
          const { m, question } = match
          if (question.length > 1600 || !/[?？]$/.test(question)) return '请用简短的技术问题。'
          const old = source?.others.find(item => item.step.id === m.step.id)
          if (old && !sameSource(old, m)) return '原工作项已变更，请重新核对交接。'
          const key = JSON.stringify([m.attempt.id, question.replace(/[\s?？]/g, '')])
          if (seen.has(key)) return '相同问题已提交，请根据已有资料继续工作。'
          seen.add(key)
          return peers.exchange(current.from, m, peers.options.clean(question), work)
        }
        let waiting: Promise<void> | undefined
        const config: ReasoningConfiguration = { ...configuration,
          wait_for_peer: async () => { await waiting },
          context_protocol: active ? [configuration.context_protocol, peerProtocol, agy ? agyQuestion : fallback ? '用 message 发送。' : ''].filter(Boolean).join('\n')
            : configuration.context_protocol,
          on_peer_text(text, thread) {
            const turn = peers.turns.get(attemptId)
            if (work.aborted || !turn || thread !== turn.thread_id || !directMessage(text)) return false
            try {
              const current = peers.participants(ticketId, attemptId)
              if (!current || !peers.matches(current.from, turn)) return false
              if (peers.receive(current.from, turn, text.trim())) return true
              if (!active || !/[?？]$/.test(text.trim())) return false
              if (used > LIMIT) return true
              waiting = ask(text.trim()).then(note => {
                if (work.aborted) return
                const updated = peers.participants(ticketId, attemptId)
                if (sameSource(current.from, updated?.from) && peers.matches(updated!.from, turn))
                  return peers.send(turn, note, false)
              }).catch(() => {}) // A closed handle never falls through to another turn.
              return true
            } catch { return false }
          } }
        let prompt = input
        try {
          for (let round = 0; round < LIMIT + 2; round++) {
            work.throwIfAborted()
            const result = await adapter.run(role, prompt, fallback?.schema ?? schema, signal, config, session, turn => {
              if (turn) peers.turns.set(attemptId, turn)
              else peers.turns.delete(attemptId)
              observe?.(turn)
            })
            peers.turns.delete(attemptId)
            if (!fallback) return result
            const output = fallback.value(result.output) as { message?: string } | undefined
            if (!output?.message || !directMessage(output.message) || Object.keys(output).length !== 1)
              return { ...result, output: fallback.finish(result.output) }
            const peer_note = await ask(output.message.trim())
            work.throwIfAborted()
            session?.assertWork?.()
            prompt = JSON.stringify({ ...JSON.parse(input), peer_note })
          }
          throw new Error('本次工作项的提问次数已达上限。')
        } finally { peers.turns.delete(attemptId) }
      } }
  }
}

const titles: Record<string, string> = { verifier: '验收员', document_builder: '文档员', executor: '执行员', analyst: '分析员', researcher: '调研员' }
const address = (m: PeerMember) => m.config.agent.name + '·' + m.step.title
function directMessage(text: string) {
  return typeof text === 'string' && text.length <= 3000 && /^@[^@\r\n]+$/u.test(text.trim())
}
// Prefer the longest complete addressee before applying dependency hints (e.g. Android vs Android Native).
function longest<T>(rows: T[], body: (item: T) => string) {
  const length = Math.min(...rows.map(item => body(item).length))
  return rows.filter(item => body(item).length === length)
}
function directed(text: string, step: PlanStep, agent: ReasoningConfiguration['agent']) {
  const names = [agent.name, roleName(agent.role), titles[agent.role], agent.role].filter((x): x is string => !!x)
  const labels = [step.title, ...names.flatMap(name => [name, name + '·' + step.title])]
  for (const label of labels.sort((a, b) => b.length - a.length)) {
    if (!text.startsWith('@' + label)) continue
    const rest = text.slice(label.length + 1)
    if (/^[\s:：]/.test(rest)) return rest.replace(/^[\s:：]+/, '').trim()
  }
}
