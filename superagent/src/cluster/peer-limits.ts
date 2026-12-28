/** Attempt limits are durable. Only the process owning the running attempts can hold live question slots. */
import type { Store } from '../app/store.ts'
import { readCollaborationSettings } from './collaboration-settings.ts'

export const INVALID_LIMIT = 8
export const peerBudgetKey = (assignment: string) => 'peer-budget:' + assignment
interface Budget {
  questions: number
  wait_seconds: number
  accepted: string[]
  invalid: number
}

/** Called in the assignmentStarted transaction, before any adapter or file handoff. */
export function peerBudget(store: Store, assignment: string): Budget {
  const key = peerBudgetKey(assignment)
  const saved = store.get<Budget>(key)
  if (saved) return saved
  const { questions, wait_seconds } = readCollaborationSettings(store.db)
  const initial = { questions, wait_seconds, accepted: [], invalid: 0 }
  store.set(key, initial)
  return initial
}

/** Only a successfully admitted question gets an event and consumes the durable quota. */
export function admitQuestion(store: Store, assignment: string, fingerprint: string, record: () => void) {
  return store.atomic(() => {
    const budget = peerBudget(store, assignment)
    if (!budget.questions) return '本次执行已关闭主动提问，仍可答复。'
    if (budget.accepted.includes(fingerprint)) return '相同问题已提交，请根据已有资料继续工作。'
    if (budget.accepted.length >= budget.questions) return '已达到提问上限，请根据已有资料继续工作。'
    budget.accepted.push(fingerprint)
    store.set(peerBudgetKey(assignment), budget)
    record()
  })
}

export function invalidQuestion(store: Store, assignment: string) {
  const budget = peerBudget(store, assignment)
  if (budget.invalid >= INVALID_LIMIT) return false
  budget.invalid++
  store.set(peerBudgetKey(assignment), budget)
  return true
}

interface Claim {
  validate(): void
  cancel(): void
  ready(): void
  thread?: string
}

/** The queue is shared across every task. A waiter (including a busy completed thread) owns no slot. */
export class PeerSlots {
  private readonly queued = new Map<string, Claim>()
  private readonly running = new Map<string, Claim>()
  private timer?: NodeJS.Timeout

  constructor(private readonly store: Store, private readonly busy: (key: string) => boolean) {}

  acquire(id: string, thread: string | undefined, validate: () => void, cancel: () => void) {
    const ready = Promise.withResolvers<void>()
    this.queued.set(id, { thread, validate, cancel, ready: ready.resolve })
    this.timer ??= setInterval(() => this.refresh(), 500).unref()
    this.fill()
    return ready.promise
  }

  release(id: string) {
    this.queued.delete(id)
    this.running.delete(id)
    if (!this.queued.size && !this.running.size) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    this.fill()
  }

  refresh() {
    // Revoke promptly even when no model or runtime sends another message.
    for (const claims of [this.running, this.queued]) for (const claim of claims.values()) {
      try { claim.validate() } catch { claim.cancel() }
    }
    this.fill()
  }

  private fill() {
    if (!this.queued.size) return
    const { peer_slots } = readCollaborationSettings(this.store.db)
    for (const [id, claim] of this.queued) {
      if (this.running.size >= peer_slots) break
      try { claim.validate() } catch { claim.cancel(); continue }
      if (claim.thread && (this.busy(claim.thread) ||
        [...this.running.values()].some(item => item.thread === claim.thread))) continue
      this.queued.delete(id)
      this.running.set(id, claim)
      claim.ready()
    }
  }
}
