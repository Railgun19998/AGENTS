/** Attribute runtime processes to a durable lease without putting model content, thread IDs
 * or live OS handles in the lease. Persist each startup before sending a request to the CLI. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { ChildProcess, fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import type { Store } from '../app/store.ts'
import { hasProof, processBirth, trackTree, type ProcessTree } from './resource-job.ts'

export interface ResourceActor {
  instance: string
  wrapper?: number
  wrapperBirth?: string
  pid?: number
  birth?: string
  nonce?: string
  ownerKey?: string
}
export interface Actors { host: string; id: string; actors: ResourceActor[] }
type Target = { store: Store; id: string }
// Same PID does not imply the same Store generation, e.g. after a restart.
const generations = new WeakMap<Store, string>()
export function resourceHost(store: Store) {
  let id = generations.get(store)
  if (!id) generations.set(store, id = randomUUID())
  return id
}
const current = new AsyncLocalStorage<Target>()
export const resourceExecution = () => current.getStore()
export const clearResourceExecution = <T>(run: () => T) => current.exit(run)
const executionKey = (id: string) => 'resource-execution:' + id
function executionOwner({ store, id }: Target) {
  const lease = store.get<{ id: string; state: string; host: string; hostPid: number }>('resource-lease:' + id)
  if (lease?.id !== id || lease.state !== 'active' || !lease.host || lease.hostPid !== process.pid ||
      (store.db || generations.has(store)) && resourceHost(store) !== lease.host || store.db?.isTransaction)
    throw new Error('写入占用已失效，未调用运行时。')
  return lease
}
export function withResourceExecution<T>(store: Store, id: string, execute: () => T) {
  const owner = executionOwner({ store, id })
  if (!store.get(executionKey(id))) store.set(executionKey(id), { host: owner.host, pid: owner.hostPid, at: Date.now() })
  return current.run({ store, id }, execute)
}
export const actorKey = (id: string) => 'resource-actors:' + id
const intentKey = (id: string) => 'resource-spawn:' + id + ':'
export function prepareActor(instance: string, target?: Target) {
  if (!target) return
  const { store, id } = target
  executionOwner(target)
  // The first actor must not certify a later failed retry. Commit each admission
  // independently before calling create(), while its actual PID is still unknown.
  store.set(intentKey(id) + instance, 'starting')
}
export function startupPending(store: Store, id: string) {
  return store.keys(intentKey(id)).some(key => !['bound', 'admitted'].includes(store.get<string>(key) ?? ''))
}
export function neverEntered(store: Store, id: string) {
  return !store.get(executionKey(id)) && !store.keys(intentKey(id)).length
}
/** A native request cannot leave the pool until the matching startup has been
 * bound to the actual process group and this admission is durable. */
export function admitActor(instance: string, target?: Target) {
  if (!target) return
  const { store, id } = target
  executionOwner(target)
  const key = intentKey(id) + instance
  if (store.get(key) !== 'bound') throw new Error('未确认运行时进程身份，未允许首次请求。')
  store.set(key, 'admitted')
}
const jobs = new Map<string, { job: ProcessTree; nonce: string }>()
const children = new WeakMap<ChildProcess, ResourceActor>()
const observers = new WeakMap<Store, ChildProcess>()
const confirmed = new Set<string>()
export function watchingTree(instance: string) { return confirmed.has(instance) }
/** A CLI can exit just before its file hook. Keep the lease during this
 * bounded drain. Only the live Job Object count (never elapsed time)
 * establishes that the last process has left. */
export async function settleActor(instance: string) {
  const observed = jobs.get(instance)
  if (!observed) return
  // Match the file-command exit window. Polling is bounded even if the
  // system clock changes. Every successful return still needs the job proof.
  for (let n = 0; n < 200; n++) {
    if (jobs.get(instance) !== observed || observed.job.count() === 0) return
    await delay(25)
  }
  if (jobs.get(instance) === observed && observed.job.count() !== 0)
    throw new Error('子进程仍可能写入，保留原占用并等待复核。')
}
export function closeResourceObserver(store: Store) {
  const child = observers.get(store)
  if (child?.connected) child.disconnect()
  observers.delete(store)
}
function watcher(store: Store) {
  const prior = observers.get(store)
  if (prior?.connected) return prior
  const source = import.meta.url.endsWith('.ts')
  const file = fileURLToPath(new URL(source ? './resource-observer.ts' : './resource-observer.js', import.meta.url))
  const observer = fork(file, [], { execArgv: [], detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    ...{ windowsHide: true }, env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH } })
  observer.on('error', () => {}) // Absence of a proof will keep the lease protected.
  observer.on('message', instance => { if (typeof instance === 'string' && jobs.has(instance)) confirmed.add(instance) })
  observer.unref()
  observer.channel?.unref()
  observers.set(store, observer)
  return observer
}

function watchTree(store: Store, instance: string, job: ProcessTree, nonce: string, child: ChildProcess) {
  jobs.set(instance, { job, nonce })
  if (store.path !== ':memory:') {
    try {
      const root = realpathSync.native(dirname(store.path))
      watcher(store).send({ root, instance, nonce }, () => {})
    } catch { /* The live handle still protects this host. A crash requires an independent proof. */ }
  }
  function check() {
    const count = job.count()
    if (count && count > 0) { setTimeout(check, 1000).unref(); return }
    if (count === 0) {
      try {
        // The independent observer writes a sidecar only if the host disappears
        // before this receipt commits. Its IPC acknowledgement cannot release work.
        store.set('resource-drained:' + instance, nonce)
        store.afterCommit(() => {
          const observer = observers.get(store)
          if (observer?.connected) observer.send({ recorded: instance }, () => {})
        })
      } catch { /* The next host must find the observer's independent evidence. */ }
    }
    confirmed.delete(instance)
    job.close()
    jobs.delete(instance)
  }
  child.once('exit', check)
}

export function actorDrained(store: Store, actor: ResourceActor) {
  const { instance, nonce } = actor
  if (!nonce) return false
  const live = jobs.get(instance)
  if (live) return live.nonce === nonce && live.job.count() === 0
  if (store.get('resource-drained:' + instance) === nonce) return true
  if (store.path === ':memory:') return false
  return hasProof({ root: realpathSync.native(dirname(store.path)), instance, nonce })
}

/** A successful completed turn can keep the runtime itself resident. Its descendants
 * are separate writers and must have exited. Untracked/fake adapters have no tree. */
export function resourceResidual(store: Store, id: string): string | undefined {
  if (startupPending(store, id)) return '启动后未能持久化运行时进程身份。'
  const record = store.get<Actors>(actorKey(id))
  for (const actor of record?.actors ?? []) {
    const entry = jobs.get(actor.instance)
    if (!entry) {
      if ((actor.nonce || process.platform === 'win32') && !actorDrained(store, actor))
        return '无法核对运行时进程树是否已退出。'
      continue
    }
    const count = entry.job.count()
    const resident = actor.pid && actor.wrapper === actor.pid && actor.birth && actor.birth === processBirth(actor.pid)
    if (count !== 0 && !(resident && entry.job.idle(actor.pid!))) return '运行时仍有子进程或包装进程，等待整组退出。'
  }
}

type ActorEntry = { instance: string; resource: { child?: { pid?: number }; recoveryPid?: number };
  ownership?: { pid?: number; key: string } }
/** Called on initial acquisition and again on confirmation (Conda's inner PID comes later).
 * A request arriving through IPC must use the host-bound target instead of an inherited
 * AsyncLocalStorage value from a previous resident turn. */
export function recordActor(entry: ActorEntry, target?: Target) {
  if (!target) return
  const { id, store } = target
  const saved = executionOwner(target)
  const { child } = entry.resource
  const intent = intentKey(id) + entry.instance
  if (!(child instanceof ChildProcess)) {
    if (store.get(intent) === 'starting') store.set(intent, 'bound')
    return
  }
  if (!child.pid) return
  const record = store.get<Actors>(actorKey(id)) ?? { id, host: saved.host, actors: [] }
  if (record.id !== id || record.host !== saved.host) throw new Error('写入占用代次不一致。')
  let actor = children.get(child)
  if (!actor) {
    const { job, birth } = trackTree(entry.instance, child.pid)
    actor = { instance: entry.instance, wrapper: child.pid, wrapperBirth: birth }
    if (job) watchTree(store, entry.instance, job, actor.nonce = randomUUID(), child)
    children.set(child, actor)
  }
  const pid = entry.ownership?.pid ?? ('recoveryPid' in entry.resource ? entry.resource.recoveryPid : child.pid)
  if (pid !== undefined && actor.pid !== pid) {
    actor.pid = pid
    actor.birth = pid === actor.wrapper ? actor.wrapperBirth : processBirth(pid)
  }
  if (entry.ownership) actor.ownerKey = entry.ownership.key
  record.actors = [...record.actors.filter(a => a.instance !== actor.instance), actor]
  store.set(actorKey(id), record)
  if (process.platform === 'win32' && (!actor.nonce || !actor.wrapperBirth)) throw new Error('无法核实运行时进程组，未允许首次请求。')
  if (store.get(intent) === 'starting') store.set(intent, 'bound')
}
