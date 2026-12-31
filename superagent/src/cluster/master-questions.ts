/** One controller per task. Native questions resume that exact invocation. A question
 * in an already submitted report has no live tool call and uses a new inbox message. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { UserQuestionsSchema, checkedAnswers, type AskUser } from '../executor/adapters/user-questions.ts'
import { digest } from './engine.ts'
import { ClusterError, type CommandIdentity, type NativeRequest, type TaskGroup } from './model.ts'
import { redactText, redactValue } from './redaction.ts'
import { READ_APPROVAL_METHOD, readApprovalParams, type ReviewRead } from './read-approval.ts'
import { GIT_APPROVAL_METHOD } from './tool-names.ts'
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
interface LiveResult { answers: Record<string, string[]>; decision: 'approve' | 'reject' }
interface Live {
  signal: AbortSignal
  id: string
  check(): void
  finish(result?: LiveResult): void
}
const expired = () => new ClusterError(409, 'request_expired', '提问已结束或任务已改变，请刷新后继续。')

/** Routes answers to the owning live turn or queues a follow-up for a submitted report. */
export class MasterQuestions {
  private readonly live = new Map<string, Live>()
  private readonly readTurns = new WeakSet<AbortSignal>()
  private readonly responses = new WeakMap<AbortSignal, 'answered' | 'cancelled'>()
  constructor(private readonly store: Store, private readonly memory: TaskMemory,
    private readonly enqueue: (id: string, text: string, identity: CommandIdentity) => void,
    private readonly secrets: () => readonly string[], private readonly active: (task: string, signal: AbortSignal) => boolean) {}
  response(signal: AbortSignal) { return this.responses.get(signal) }
  reviewedRead(signal: AbortSignal) { return this.readTurns.has(signal) }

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
      type: 'orchestrator.question_' + (state !== 'cancelled' ? state : request.method === READ_APPROVAL_METHOD ? 'read_rejected'
        : request.method === GIT_APPROVAL_METHOD ? 'git_rejected' : state),
      data: { request_id: request.id,
        ...([READ_APPROVAL_METHOD, GIT_APPROVAL_METHOD].includes(request.method) && { method: request.method,
          ...(state === 'answered' || state === 'cancelled' ? { decision: state === 'answered' ? 'approve' : 'reject', source: 'owner' } : {}) }),
        ...(state === 'expired' && { reason: 'turn_ended_or_replaced' }) } })
  }
  private checkTurn(task: TaskGroup, signal: AbortSignal, validate: () => void) {
    return () => {
      signal.throwIfAborted()
      const fresh = this.store.cluster.groups.get(task.id)
      if (!this.active(task.id, signal) || !fresh || fresh.deleted_at || fresh.owner !== task.owner || fresh.project_id !== task.project_id ||
          fresh.stage === 'cancelling' || fresh.stage === 'cancelled' && task.stage !== 'cancelled') throw expired()
      validate()
      return fresh
    }
  }
  private wait(task: TaskGroup, request: NativeRequest, signal: AbortSignal, check: () => void, turnSignal = signal) {
    return new Promise<LiveResult>((resolve, reject) => {
      const abort = () => this.expire(task.id, signal)
      const watch = setInterval(() => { try { check() } catch { abort() } }, 1500)
      watch.unref()
      this.live.set(task.id, { id: request.id, signal, check, finish: result => {
        clearInterval(watch)
        turnSignal.removeEventListener('abort', abort)
        this.live.delete(task.id)
        if (result) resolve(result)
        else reject(expired())
      } })
      turnSignal.addEventListener('abort', abort, { once: true })
      if (turnSignal.aborted) abort()
    })
  }
  /** Host permissions are bound to one live turn and can never become chat answers. */
  bindRead(task: TaskGroup, turn: string, signal: AbortSignal, validate: () => void): ReviewRead {
    const review = this.bindPermission(task, turn, signal, validate, READ_APPROVAL_METHOD)
    return (scope, lifetime) => review(readApprovalParams(scope), lifetime)
  }
  bindGit(task: TaskGroup, turn: string, signal: AbortSignal): import('./master-git.ts').ReviewGit {
    return (params, validate) => this.bindPermission(task, turn, signal, validate, GIT_APPROVAL_METHOD)(params)
  }
  private bindPermission(task: TaskGroup, turn: string, signal: AbortSignal, validate: () => void, method: string) {
    const current = this.checkTurn(task, signal, validate)
    return async (params: Record<string, unknown>, lifetime = signal) => {
      const bound = AbortSignal.any([signal, lifetime])
      const fresh = current(), version = fresh.version
      const revoked = () => fresh.grant_id && this.store.cluster.grants.get(fresh.grant_id)?.revoked_at
      const originalRevocation = revoked()
      const check = () => {
        bound.throwIfAborted()
        const latest = current()
        // A discussion or revision can start on a paused task. It cannot cross a pause or resume.
        const pauseChanged = method === GIT_APPROVAL_METHOD ? !!latest.paused !== !!task.paused : latest.paused
        if (latest.version !== version || pauseChanged || latest.grant_id !== fresh.grant_id || originalRevocation !== revoked() ||
          latest.permission_mode !== fresh.permission_mode) throw expired()
      }
      check()
      if (this.live.has(task.id) || this.store.get(prefix + task.id) ||
        [params.path, params.cwd, params.common_directory].some(path => typeof path === 'string' &&
          redactText(path, { secrets: this.secrets() }) !== path)) throw expired()
      const request: NativeRequest = { id: 'master-' + randomUUID(), source: 'orchestrator',
        ticket_id: 'orchestrator', assignment_id: turn, method, params, state: 'pending', created_at: new Date().toISOString() }
      this.store.atomic(() => {
        this.store.set<QuestionRecord>(prefix + task.id, { owner: fresh.owner, request })
        this.event(fresh, request, 'requested')
      })
      if (method === READ_APPROVAL_METHOD) this.readTurns.add(signal)
      const result = await this.wait(task, request, signal, check, bound)
      check()
      return result.decision
    }
  }
  /** Callback never enters a stored model configuration or a worker's authorization. */
  bind(task: TaskGroup, turn: string, signal: AbortSignal, validate: () => void): AskUser {
    const check = this.checkTurn(task, signal, validate)
    return async input => {
      const fresh = check()
      // A declined batch closes questioning for this turn. A later tool call must
      // not erase the cancellation and reopen a delivery or recovery action.
      if (this.responses.get(signal) === 'cancelled') return { answers: {} }
      if (this.live.has(task.id)) throw new ClusterError(409, 'question_pending', '请先等待上一批问题的回答。')
      const request = this.store.atomic(() => this.publish(fresh, turn, input))
      const { answers } = await this.wait(task, request, signal, check)
      return { answers }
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
    const result = this.store.atomic(() => {
      const task = this.store.cluster.groups.get(id)
      if (!task || task.deleted_at || task.owner !== identity.actor) throw expired()
      if (!identity.idempotency_key) throw new ClusterError(400, 'idempotency_key_required', '请提供幂等键。')
      const hash = digest({ requestId, identity, body })
      if (this.store.get(receipt + id) === hash) return { answered: requestId }
      const record = this.store.get<QuestionRecord>(prefix + id), live = this.live.get(id)
      // A pause can invalidate both the live grant and the version on the card.
      // Close that precise Git request before reporting an ordinary version mismatch.
      if (record?.request.method === GIT_APPROVAL_METHOD && record.request.id === requestId &&
        record.owner === identity.actor && live?.id === requestId) {
        try { live.check() } catch {
          this.store.delete(prefix + id)
          this.event(task, record.request, 'expired')
          this.store.afterCommit(() => live.finish())
          return
        }
      }
      if (task.version !== body.expected_version) throw new ClusterError(409, 'version_conflict', '任务版本已变化，请刷新。')
      if (!record || record.owner !== identity.actor || record.request.id !== requestId ||
        (record.version === undefined ? live?.id !== requestId : record.version !== task.version) ||
        task.stage === 'cancelling') throw expired()
      if (record.request.method !== GIT_APPROVAL_METHOD) try { live?.check() } catch { throw expired() }
      const { request } = record, accepted = body.decision === 'approve'
      if (request.method === READ_APPROVAL_METHOD || request.method === GIT_APPROVAL_METHOD) {
        if (!live || body.answers !== undefined) throw expired()
        this.store.delete(prefix + id)
        this.store.set(receipt + id, hash)
        this.event(task, request, accepted ? 'answered' : 'cancelled')
        this.store.afterCommit(() => live.finish({ answers: {}, decision: body.decision }))
        return { answered: requestId }
      }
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
          live.finish({ answers, decision: body.decision })
        })
      } else if (accepted) {
        this.enqueue(id, text, { actor: identity.actor, idempotency_key: 'answer:' + requestId })
      }
      return { answered: requestId }
    })
    if (!result) throw expired()
    return result
  }
}
