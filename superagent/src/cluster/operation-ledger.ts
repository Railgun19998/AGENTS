/** Append-only command identity in the existing KV store. Never persist tool arguments or chat text. */
import type { Store } from '../app/store.ts'
import { family } from '../kv.ts'
import { ClusterError } from './model.ts'
import { digest } from './engine.ts'

interface Request {
  scope: string; actor: string; input: string; action: string; args: unknown; call_id: string
}
type Result = { state: 'submitted' | 'accepted' | 'started' | 'completed' | 'failed' | 'unknown'; [key: string]: unknown }
type Receipt = Result & { call_id: string; key: string; hash: string; action: string; at: string }
const records = family<Receipt>('cluster-host-operation:')

/** A confirmed mutation may itself have advanced the version. Consult its receipt before rechecking a new submission. */
export function previousOperation(store: Store, request: Request): Receipt | undefined {
  const previous = store.get(records(digest([request.scope, request.actor, request.input])))
  if (!previous) return
  if (previous.hash !== digest([request.action, request.args]))
    throw new ClusterError(409, 'operation_conflict', '本轮已提交不同的操作，未重复执行。')
  return previous.state === 'submitted' ? { ...previous, state: 'unknown' } : previous
}

/** One decision slot per input. Neither an adapter change nor a different native call ID reopens it. */
export async function operation(store: Store, request: Request, run: () => Result | Promise<Result>): Promise<Receipt> {
  const key = digest([request.scope, request.actor, request.input])
  const hash = digest([request.action, request.args]), slot = records(key)
  const prior = store.atomic(() => {
    const previous = previousOperation(store, request)
    if (previous) return previous
    store.set(slot, { key, hash, action: request.action, call_id: request.call_id, at: new Date().toISOString(), state: 'submitted' })
  })
  // On a disconnect a surviving reservation proves submission only. Never turn it back into a queue item.
  if (prior) return prior
  const save = (result: Result): Receipt => {
    const receipt = { ...result, key, hash, action: request.action, call_id: request.call_id, at: new Date().toISOString() }
    store.set(slot, receipt)
    return receipt
  }
  try {
    const result = run()
    return save(result instanceof Promise ? await result : result)
  } catch (error) {
    save(error instanceof ClusterError ? { state: 'failed', code: error.code } : { state: 'unknown' })
    throw error
  }
}
