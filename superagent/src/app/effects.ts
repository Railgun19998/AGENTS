/**
 * Signals that an effect cannot run right now, such as when processing is paused or all worker slots are full.
 * Effects reschedules the row after the initial retry delay without incrementing its failure count, and DshExecutor throws it from launch and delivery handlers.
 */
export class Later extends Error {}
/** Consecutive failures before an effect kind reports an error, matching the Sources poll failure threshold. */
export const FAILURES_BEFORE_ERROR = 3
import type { HealthBoard, HealthEntry } from '../infra/health.ts'
import type { Store } from './store.ts'
import { clearResourceExecution } from '../executor/resource-actors.ts'

export interface EffectPayloads {
  /** A durable QQ reply/control/approval send; content and receipts live in its ledger. */
  qq_send: { id: string }
  /** Download authenticated QQ image inputs and submit once to their fixed master inbox. */
  qq_receive: { id: string; scope: string }
  /** Process one durably accepted button after its independent transport confirmation. */
  qq_interaction: { id: string }
  /** A persistent chat reply, without creating a task or execution grant. */
  meeting: { id: string; generation: number }
  /** A host-managed temporary read-only subagent consultation inside an ordinary chat turn. */
  consultation: { conversationId: string; messageId: string; consultationId: string }
  conversation_message: { conversationId: string; messageId: string }
  /** Explicit, tool-free continuation of saved attachment reads; never replays a business task. */
  attachment_read: { scope: string; input: string }
  /** Run one durable master-memory operation; job originals and result provenance stay in the same Store. */
  memory: { jobId: string }
  /** Let the master explain a native result or relay a worker question using a tool-free session. */
  communication: { ticketId: string; assignmentId: string; requestId?: string; reconsider?: number; decisionVersion?: number
    review?: { meetingId: string; taskVersion: number; conclusion: number; failureVersion?: number } }
    | { taskId: string; version: number; planId: string; grantId: string; reason: string; sourceVersion?: number }
    | { taskId: string; planId: string; manifestHash: string; retryOf?: number }
  /** A user message to the master; claiming it never changes the approved worker execution. */
  master_message: { taskId: string; messageId: string }
  /** Build an Eval's candidate card and relay it to the main Session; the key is the Eval ID. */
  assessment: { triggerId: string }
  /** Launch a pending Assignment; the key is the Assignment ID. */
  launch: { ticketId: string; assignmentId: string }
  /** Hand a ticket's waiting Inputs to its running Assignment; the key is the Ticket ID. */
  delivery: { ticketId: string }
  /** Steer a report or a candidate into the main Session; the key is the request ID. */
  relay: { text: string }
  /** Inject a notice into the main Session without waking it; the key names what it reports, such as `prompts`. */
  notice: { value: Record<string, unknown>; summary: string }
  /** Send a message for a Channel through its Source; the key is the message ID, whose receipt the Outbox keeps. */
  reply: Record<string, never>
}
export type EffectKind = keyof EffectPayloads
interface Handler<K extends EffectKind> {
  run: (payload: EffectPayloads[K], key: string) => Promise<void>
  /** How many may run at once now; 0 holds the kind, such as while processing is paused. */
  limit: () => number
  /** Initial and maximum retry backoff delays, in milliseconds. */
  retry: readonly [number, number]
  /** Effects run one at a time in queue order, and a failed one holds back later rows of the same kind. */
  ordered: boolean
  /** Ordered queues may run independent scopes concurrently, preserving FIFO and retry order within each scope. */
  scope?: (payload: EffectPayloads[K]) => string
  /** A parked row keeps its place, generation and retry state, without claiming the scope's FIFO slot. */
  deferred?: (payload: EffectPayloads[K]) => boolean
  /** Checked immediately before each dispatch, including after another handler has claimed shared capacity. */
  ready?: (payload: EffectPayloads[K]) => boolean
  /** When true, repeated failures do not mark the effect kind's health entry as `error` (used when failures are already surfaced on a ticket). */
  quiet: boolean
}
type Options<K extends EffectKind> = Partial<Pick<Handler<K>, 'limit' | 'retry' | 'ordered' | 'scope' | 'deferred' | 'ready' | 'quiet'>>
/** `seq` preserves the row's queue position; `generation` increments on payload updates so a running attempt does not delete a newer payload. */
interface Row { key: string; value: string; seq: number; generation: number; attempts: number; due: number }
type Task = { kind: EffectKind; key: string; scope?: string; done: Promise<void> }

/**
 * Durable SQLite-backed queue that persists side effects inside command transactions and dispatches them after commit.
 * Coordinates per-kind handlers, concurrency limits, exponential backoff, and health reporting for MasterAssessor, DshExecutor, Sessions, and Outbox.
 */
export class Effects {
  private readonly handlers = new Map<EffectKind, Handler<never>>()
  private readonly health = new Map<EffectKind, HealthEntry>()
  private readonly tasks = new Set<Task>()
  /** Kinds whose last dispatch failed; the next dispatch that succeeds refreshes their health. */
  private readonly broken = new Set<EffectKind>()
  private seq: number
  private scheduled = false
  /** Effects run only between `start` and `drain`; rows queued before `start` wait, such as while setup is incomplete. */
  private started = false
  private stopped = false
  constructor(private readonly store: Store, private readonly board: Pick<HealthBoard, 'claim'>, private readonly now = () => Date.now()) {
    this.seq = Number(store.db.prepare('SELECT IFNULL(MAX(seq), 0) AS seq FROM effect').get()?.seq ?? 0)
  }
  /** Upserts an effect in the caller's transaction, coalescing with any waiting row of the same kind and key while keeping its queue position. */
  enqueue<K extends EffectKind>(kind: K, key: string, payload: EffectPayloads[K]): void {
    this.store.db.prepare(`INSERT INTO effect (kind, key, value, seq, due, since) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(kind, key) DO UPDATE
      SET value = excluded.value, generation = generation + 1, attempts = 0, error = '', due = excluded.due`)
      .run(kind, key, JSON.stringify(payload), ++this.seq, this.now(), new Date(this.now()).toISOString())
    this.kick()
  }
  handle<K extends EffectKind>(kind: K, run: Handler<K>['run'], options: Options<K> = {}): void {
    if (this.handlers.has(kind)) throw new Error(`The ${kind} effects already have a handler`)
    this.health.set(kind, this.board.claim(kind))
    const { limit = () => 1, retry = [2000, 60_000], ordered = false, scope, deferred, ready, quiet = false } = options
    this.handlers.set(kind, { run, limit: ordered && !scope ? () => Math.min(1, limit()) : limit, retry, ordered, scope, deferred, ready, quiet } as unknown as Handler<never>)
    this.report(kind)
    this.kick()
  }
  pending(kind: EffectKind, key?: string): boolean {
    return key === undefined ? !!this.store.db.prepare('SELECT 1 FROM effect WHERE kind = ? LIMIT 1').get(kind) : !!this.store.db.prepare('SELECT 1 FROM effect WHERE kind = ? AND key = ?').get(kind, key)
  }
  get activeCount() { return this.tasks.size }
  /** Live execution state; unlike a persisted start marker, it cannot remain running after restart. */
  running(kind: EffectKind, key: string): boolean { return [...this.tasks].some(task => task.kind === kind && task.key === key) }
  /** The scope stays claimed through the SQLite acknowledgement and FIFO handoff. */
  runningScope(kind: EffectKind, scope: string): boolean {
    return [...this.tasks].some(task => task.kind === kind && task.scope === scope)
  }
  /** Move an already queued launch ahead of its ready siblings. Preserve other scopes,
   * due times, retry state and the exact assignments. Never mint an execution effect. */
  prioritizeLaunch(key: string, siblings: string[]) {
    const rows = siblings.flatMap(id => {
      if (this.running('launch', id)) return []
      const row = this.store.db.prepare("SELECT seq FROM effect WHERE kind='launch' AND key=? AND due<=?").get(id, this.now())
      return row ? [{ id, seq: Number(row.seq) }] : []
    }).sort((a, b) => a.seq - b.seq)
    const target = rows.findIndex(row => row.id === key)
    if (target < 0 || rows.length < 2) return false
    this.store.atomic(() => {
      const move = this.store.db.prepare("UPDATE effect SET seq=? WHERE kind='launch' AND key=?")
      for (let i = 0; i < target; i++) move.run(rows[i + 1]!.seq, rows[i]!.id)
      move.run(rows[0]!.seq, key)
    })
    this.kick()
    return true
  }
  /** Drops a queued row by kind and key; if it is already running, that attempt finishes normally. */
  cancel(kind: EffectKind, key: string): void {
    this.store.db.prepare('DELETE FROM effect WHERE kind = ? AND key = ?').run(kind, key)
    this.store.afterCommit(() => { this.report(kind) })
  }
  start(): void { this.started = true; this.kick() }
  kick(): void {
    if (this.scheduled) return
    this.scheduled = true
    queueMicrotask(() => { this.scheduled = false; clearResourceExecution(() => this.dispatch()) })
  }
  /** Resolves once no effect of `kind` (or of any kind) is running and none can start because none is due or `limit()` has no room. */
  async idle(kind?: EffectKind): Promise<void> {
    for (;;) {
      this.dispatch()
      const running = [...this.tasks].filter(task => kind === undefined || task.kind === kind).map(task => task.done)
      if (!running.length) return
      await Promise.allSettled(running)
    }
  }
  /** Stops starting new effects and waits for running ones; waiting rows remain in SQLite for the next start. */
  async drain(): Promise<void> {
    this.stopped = true
    await Promise.allSettled([...this.tasks].map(task => task.done))
  }
  private dispatch(): void {
    if (!this.started || this.stopped) return
    for (const [kind, handler] of this.handlers) {
      try {
        const tasks = [...this.tasks].filter(task => task.kind === kind)
        const running = new Set(tasks.map(task => task.key))
        // Ordered kinds block behind their oldest row even when it is not yet due; limit() is queried only after ready rows exist.
        const rows = (handler.scope
          ? this.store.db.prepare('SELECT key, value, seq, generation, attempts, due FROM effect WHERE kind = ? ORDER BY seq').all(kind)
          : handler.ordered
          ? this.store.db.prepare('SELECT key, value, seq, generation, attempts, due FROM effect WHERE kind = ? ORDER BY seq LIMIT 1').all(kind)
          : this.store.db.prepare('SELECT key, value, seq, generation, attempts, due FROM effect WHERE kind = ? AND due <= ? ORDER BY seq LIMIT ?')
            // A prefix full of conflicting writes or a saturated group must never hide an unrelated launch.
            .all(kind, this.now(), kind === 'launch' && handler.ready ? -1 : 16 + running.size)) as unknown as Row[]
        const scopes = new Set(tasks.flatMap(task => task.scope === undefined ? [] : [task.scope]))
        const ready = handler.ordered && !handler.scope && running.size ? [] : rows.filter(row => {
          if (handler.scope) {
            const payload = JSON.parse(row.value) as never
            if (handler.deferred?.(payload)) return false
            const scope = handler.scope(payload)
            if (scopes.has(scope)) return false
            scopes.add(scope)
          }
          return row.due <= this.now() && !running.has(row.key)
        })
        let room = ready.length ? handler.limit() - running.size : 0
        for (const row of ready) {
          if (room <= 0) break
          if (handler.ready && !handler.ready(JSON.parse(row.value) as never)) continue
          room--
          this.run(kind, handler, row)
        }
        if (this.broken.delete(kind)) this.report(kind)
      } catch (error) { this.failed(kind, error) }
    }
  }
  private run(kind: EffectKind, handler: Handler<never>, row: Row): void {
    const task: Task = { kind, key: row.key, scope: handler.scope?.(JSON.parse(row.value) as never), done: Promise.resolve() }
    task.done = clearResourceExecution(() => this.attempt(kind, handler, row))
      .catch((error: unknown) => { this.failed(kind, error) })
      .finally(() => { this.tasks.delete(task); this.kick() })
    this.tasks.add(task)
  }
  private async attempt(kind: EffectKind, handler: Handler<never>, row: Row): Promise<void> {
    let failure: { error: unknown } | undefined
    try { await handler.run(JSON.parse(row.value) as never, row.key) } catch (error) { failure = { error } }
    // Match seq and generation so a row replaced or re-queued while running is not overwritten.
    const own = 'kind = ? AND key = ? AND seq = ? AND generation = ?', ownRow = [kind, row.key, row.seq, row.generation] as const
    if (!failure) this.store.db.prepare(`DELETE FROM effect WHERE ${own}`).run(...ownRow)
    // Leave running rows untouched on shutdown so they retry on the next start.
    else if (this.stopped) return
    else if (failure.error instanceof Later) {
      this.store.db.prepare(`UPDATE effect SET due = ? WHERE ${own}`).run(this.now() + handler.retry[0], ...ownRow)
    } else {
      const delay = Math.min(handler.retry[1], handler.retry[0] * 2 ** Math.min(row.attempts, 16))
      this.store.db.prepare(`UPDATE effect SET attempts = attempts + 1, error = ?, due = ? WHERE ${own}`)
        .run(String(failure.error).slice(0, 1000), this.now() + delay, ...ownRow)
    }
    if (!this.stopped) this.report(kind)
  }
  private failed(kind: EffectKind, error: unknown): void {
    this.broken.add(kind)
    this.health.get(kind)?.set({ state: 'error', detail: `The effect queue failed: ${String(error)}`, at: new Date(this.now()).toISOString() })
  }
  private report(kind: EffectKind): void {
    const row = this.store.db.prepare(`SELECT COUNT(*) AS waiting, MIN(since) AS since, MAX(attempts) AS attempts,
      (SELECT error FROM effect WHERE kind = ? AND attempts > 0 ORDER BY seq DESC LIMIT 1) AS error FROM effect WHERE kind = ?`).get(kind, kind)
    const waiting = Number(row?.waiting ?? 0)
    const failing = Number(row?.attempts ?? 0) >= FAILURES_BEFORE_ERROR && !this.handlers.get(kind)?.quiet
    const detail = waiting ? `${waiting} waiting since ${String(row?.since)}` : 'Nothing waiting'
    this.health.get(kind)?.set(failing
      ? { state: 'error', detail: `${detail}; the last failure: ${String(row?.error)}`, at: new Date(this.now()).toISOString() }
      : { state: 'ready', detail, at: new Date(this.now()).toISOString() })
  }
}
