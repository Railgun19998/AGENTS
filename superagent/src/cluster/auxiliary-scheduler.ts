import type { AuxiliaryFeature } from './auxiliary-model.ts'
import { AUXILIARY_FEATURES } from './auxiliary-model.ts'

interface Job {
  priority: number; skipped: number; start: () => void
}

/** Bound concurrency across all models, including aliases pointing to the same server. */
export class AuxiliaryScheduler {
  private queue: Job[] = []
  private running = 0
  private secondary = 0
  private memory = 0
  constructor(private readonly limit: () => number) {}
  schedule<T>(feature: AuxiliaryFeature, signal: AbortSignal, execute: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const priority = AUXILIARY_FEATURES.indexOf(feature)
      const cancel = () => {
        const index = this.queue.indexOf(job)
        if (index >= 0) this.queue.splice(index, 1)
        reject(signal.reason)
      }
      const job: Job = { priority, skipped: 0, start: () => {
        signal.removeEventListener('abort', cancel)
        this.running++
        if (priority) this.secondary++
        if (priority >= 2) this.memory++
        void Promise.resolve().then(() => { signal.throwIfAborted(); return execute() }).then(resolve, reject).finally(() => {
          this.running--
          if (priority) this.secondary--
          if (priority >= 2) this.memory--
          this.pump()
        })
      } }
      this.queue.push(job)
      signal.addEventListener('abort', cancel, { once: true })
      this.pump()
    })
  }
  pump() {
    const limit = this.limit()
    while (this.queue.length && this.running < limit) {
      const ready = this.queue.filter(job => (job.priority < 2 || this.memory === 0)
        && (!job.priority || this.secondary < Math.max(1, limit - 1)))
      if (!ready.length) break
      // A FIFO override after eight eligible dispatches prevents sustained streams from starving P2/P3.
      const job = ready.find(item => item.skipped >= 8) ?? ready.reduce((best, next) => next.priority < best.priority ? next : best)
      for (const item of ready) item.skipped++
      this.queue.splice(this.queue.indexOf(job), 1)
      job.start()
    }
  }
}
