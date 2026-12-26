import { createHash } from 'node:crypto'
import type { Store } from '../app/store.ts'

export const auxiliaryDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function translationKey(scope: string, identity: unknown) {
  let work: string
  try { work = JSON.parse(scope)?.[2] ?? scope } catch { work = scope }
  return 'auxiliary-cache:' + auxiliaryDigest(work) + ':' + auxiliaryDigest([scope, identity])
}
export function purgeAuxiliaryCache(store: Store, work: string) {
  for (const key of store.keys('auxiliary-cache:' + auxiliaryDigest(work) + ':')) store.delete(key)
}

/** Cancellation belongs to the waiter. Only the last departure can abort shared transport. */
interface Flight {
  controller: AbortController
  owners: Set<() => boolean>
  promise: Promise<string>
}
/** Shares identical translations while keeping each waiter's cancellation independent. */
export class TranslationFlights {
  private readonly inFlight = new Map<string, Flight>()
  async join(key: string, signal: AbortSignal, valid: () => boolean,
    execute: (signal: AbortSignal, valid: () => boolean) => Promise<string>): Promise<string> {
    signal.throwIfAborted()
    let flight = this.inFlight.get(key)
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController(), owners = new Set<() => boolean>()
      const promise = Promise.resolve().then(() => execute(controller.signal, () => [...owners].some(test => test())))
        .finally(() => { if (this.inFlight.get(key)?.controller === controller) this.inFlight.delete(key) })
      flight = { controller, owners, promise }
      this.inFlight.set(key, flight)
    }
    const current = flight, owner = () => !signal.aborted && valid()
    current.owners.add(owner)
    let cancel: () => void
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
    })
    try {
      const result = await Promise.race([current.promise, aborted])
      if (!owner()) throw new Error('翻译请求已取消。')
      return result
    } finally {
      signal.removeEventListener('abort', cancel!)
      current.owners.delete(owner)
      if (!current.owners.size) current.controller.abort()
    }
  }
}
