/** One controller per task. Native questions resume that exact invocation. A question
 * in an already submitted report has no live tool call and uses a new inbox message. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { UserQuestionsSchema, checkedAnswers, type AskUser } from '../executor/adapters/user-questions.ts'
import { digest } from './engine.ts'
import { ClusterError, type CommandIdentity, type NativeRequest, type TaskGroup } from './model.ts'
import { redactValue } from './redaction.ts'
import type { TaskMemory } from './memory.ts'

const prefix = 'master-question:'
const receipt = 'master-question-receipt:'
const response = z.object({ expected_version: z.number().int().positive(), decision: z.enum(['approve','reject']),
  answers: z.record(z.string(), z.array(z.string().max(4000)).max(64)).optional() }).strict()
export interface QuestionRecord {
  request: NativeRequest
  owner: string
  /** Only final reports persist an answerable question across process restarts. */
  version?: number
}
interface Live {
  signal: AbortSignal
  id: string
  check(): void
  finish(answers?: Record<string, string[]>): void
}
const expired = () => new ClusterError(409, 'request_expired', '提问已结束或任务已改变，请刷新后继续。')

/** Routes answers to the owning live turn or queues a follow-up for a submitted report. */
export class MasterQuestions {
  private readonly live = new Map<string, Live>()
  private readonly responses = new WeakMap<AbortSignal, 'answered' | 'cancelled'>()
  constructor(private readonly store: Store, private readonly memory: TaskMemory,
    private readonly enqueue: (id: string, text: string, identity: CommandIdentity) => void,
    private readonly secrets: () => readonly string[], private readonly active: (task: string, signal: AbortSignal) => boolean) {}
  response(signal: AbortSignal) { return this.responses.get(signal) }

  private publish(task: TaskGroup, turn: string, input: unknown, reply?: string) {
    const questions = UserQuestionsSchema.parse(redactValue(input, { secrets: this.secrets(), maxArrayItems: 64 }))
    this.clearDeferred(task.id)
    const request: NativeRequest = { id: 'master-' + randomUUID(), source: 'orchestrator',
      ticket_id: 'orchestrator', assignment_id: turn, method: 'item/tool/requestUserInput',
      params: { questions }, state: 'pending', created_at: new Date().toISOString(),
      communication: { state: 'ready', reply: reply === undefined ? '请补充以下信息，提交后总控会继续当前工作。'
        : String(redactValue(reply, { secrets: this.secrets() })), questions: questions.map(({ id, question }) => ({ id, question })) } }
    this.store.set<QuestionRecord>(prefix + task.id, { owner: task.owner, request, version: reply === undefined ? undefined : task.version })
    if (reply === undefined) this.memory.record(task.id, { scope: '', key: 'master-question:' + request.id,
      kind: 'agent.reply', actor: 'orchestrator', role: 'orchestrator', trust: 'context',
      content: questions.map((q, i) => (questions.length > 1 ? (i + 1) + '. ' : '') + q.question).join('\n\n') })
    this.event(task, request, 'requested')
    return request
  }
  private event(task: TaskGroup, request: NativeRequest, state: 'requested' | 'answered' | 'cancelled' | 'expired') {
    this.store.cluster.events.add({ task_group_id: task.id, version: task.version, at: new Date().toISOString(),
      type: 'orchestrator.question_' + state, data: { request_id: request.id,
        ...(state === 'expired' && { reason: 'turn_ended_or_replaced' }) } })
  }
  /** Callback never enters a stored model configuration or a worker's authorization. */
  bind(task: TaskGroup, turn: string, signal: AbortSignal, validate: () => void): AskUser {
    const check = () => {
      signal.throwIfAborted()
      const fresh = this.store.cluster.groups.get(task.id)
      if (!this.active(task.id, signal) || !fresh || fresh.deleted_at || fresh.owner !== task.owner || fresh.project_id !== task.project_id ||
          fresh.stage === 'cancelling' || fresh.stage === 'cancelled' && task.stage !== 'cancelled') throw expired()
      validate()
      return fresh
    }
    return async input => {
      const fresh = check()
      // A declined batch closes questioning for this turn. A later tool call must
      // not erase the cancellation and reopen a delivery or recovery action.
      if (this.responses.get(signal) === 'cancelled') return { answers: {} }
      if (this.live.has(task.id)) throw new ClusterError(409, 'question_pending', '请先等待上一批问题的回答。')
      const request = this.store.atomic(() => this.publish(fresh, turn, input))
      return new Promise((resolve, reject) => {
        const abort = () => this.expire(task.id, signal)
        const watch = setInterval(() => { try { check() } catch { abort() } }, 1500)
        watch.unref()
        this.live.set(task.id, { id: request.id, signal, check, finish: answers => {
          clearInterval(watch)
          signal.removeEventListener('abort', abort)
          this.live.delete(task.id)
          if (answers) resolve({ answers })
          else reject(expired())
        } })
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) abort()
      })
    }
  }
  /** Called inside the transaction that records the controller's final reply. */
  defer(task: TaskGroup, turn: string, questions: unknown, reply: string) {
    this.publish(task, turn, questions, reply)
  }
  expire(id: string, signal?: AbortSignal) {
    const live = this.live.get(id)
    if (signal && live?.signal !== signal) return
    const record = this.store.get<QuestionRecord>(prefix + id)
    if (record && (!signal || live?.id === record.request.id)) {
      this.store.delete(prefix + id)
      const task = this.store.cluster.groups.get(id)
      if (task && !task.deleted_at) this.event(task, record.request, 'expired')
    }
    live?.finish()
  }
  clearDeferred(id: string) {
    if (this.store.get<QuestionRecord>(prefix + id)?.version !== undefined) this.expire(id)
  }
  recover() {
    for (const key of this.store.keys(prefix)) {
      const id = key.slice(prefix.length)
      if (!this.live.has(id) && this.store.get<QuestionRecord>(key)?.version === undefined) this.expire(id)
    }
  }
  respond(id: string, requestId: string, input: unknown, identity: CommandIdentity) {
    const body = response.parse(input)
    return this.store.atomic(() => {
      const task = this.store.cluster.groups.get(id)
      if (!task || task.deleted_at || task.owner !== identity.actor) throw expired()
      if (!identity.idempotency_key) throw new ClusterError(400, 'idempotency_key_required', '请提供幂等键。')
      const hash = digest({ requestId, identity, body })
      if (this.store.get(receipt + id) === hash) return { answered: requestId }
      if (task.version !== body.expected_version) throw new ClusterError(409, 'version_conflict', '任务版本已变化，请刷新。')
      const record = this.store.get<QuestionRecord>(prefix + id), live = this.live.get(id)
      if (!record || record.owner !== identity.actor || record.request.id !== requestId ||
        (record.version === undefined ? live?.id !== requestId : record.version !== task.version) ||
        task.stage === 'cancelling') throw expired()
      try { live?.check() } catch { throw expired() }
      const { request } = record, accepted = body.decision === 'approve'
      const answers = accepted ? checkedAnswers(request.params.questions, body.answers ?? {}) : {}
      if (!answers)
        throw new ClusterError(400, 'invalid_answers', '请按选项和题目要求完整回答总控的问题。')
      this.store.delete(prefix + id)
      this.store.set(receipt + id, hash)
      this.event(task, request, accepted ? 'answered' : 'cancelled')
      // The questions are context from the model. Only answers belong in the user message.
      const text = accepted ? request.communication!.questions!.flatMap((q, i) =>
        answers[q.id]?.length ? ['问题 ' + (i + 1) + ' 的回答：' + answers[q.id]!.join('、')] : []).join('\n')
          || '用户已跳过本批可选问题。' : '用户取消回答本批问题。'
      if (text.length > 16000) throw new ClusterError(400, 'answer_too_long', '回答过长，请精简至 16000 字以内。')
      if (live) {
        this.memory.record(id, { scope: '', key: 'master-answer:' + requestId, kind: 'user.answer',
          actor: identity.actor, trust: 'user', content: String(redactValue(text, { secrets: this.secrets(), maxLength: 16000 })) })
        this.store.afterCommit(() => {
          this.responses.set(live.signal, accepted ? 'answered' : 'cancelled')
          live.finish(answers)
        })
      } else if (accepted) {
        this.enqueue(id, text, { actor: identity.actor, idempotency_key: 'answer:' + requestId })
      }
      return { answered: requestId }
    })
  }
}
