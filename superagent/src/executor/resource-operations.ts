import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { containerProjectDirectory, environmentCli, environmentOutput } from '../cluster/project-environment.ts'
import type { Store } from '../app/store.ts'
import type { ExitLease } from './resource-exit.ts'
import { resourceHost } from './resource-actors.ts'

/** Host-only adapters must use an independent runtime receipt for a Docker exec,
 * remote operation or device. A wrapper's exit / shared daemon PID is insufficient.
 * Never accept one of these records from an HTTP client or model-supplied tool argument. */
export type ExternalIdentity =
  | { kind: 'docker'; target: string; mount: string; execution: string; executableStamp?: string }
  | { kind: 'device' | 'remote' | 'port'; target: string; execution: string }
export interface External { host: string; id: string; token: string; identity: ExternalIdentity; terminal?: 'completed' | 'failed' | 'cancelled' | 'exited' }
export const operationKey = (id: string) => 'resource-operation:' + id + ':'
export function beginResourceOperation(store: Store, id: string, identity: ExternalIdentity) {
  const lease = store.get<ExitLease>('resource-lease:' + id)
  if (!lease || lease.id !== id || lease.state !== 'active' || lease.host !== resourceHost(store) ||
    lease.hostPid !== process.pid || store.db.isTransaction || !identity.target || !identity.execution ||
    identity.kind === 'docker' && (!/^[a-f0-9]{64}$/.test(identity.target) || !identity.mount))
    throw new Error('缺少环境或操作身份，未启动。')
  const token = randomUUID()
  store.set<External>(operationKey(id) + token, { host: lease.host, id, token, identity })
  return token
}
export function completeResourceOperation(store: Store, id: string, token: string,
  identity: ExternalIdentity, terminal: NonNullable<External['terminal']>) {
  const key = operationKey(id) + token, prior = store.get<External>(key), lease = store.get<ExitLease>('resource-lease:' + id)
  if (!prior || prior.terminal || prior.token !== token || prior.id !== id || lease?.host !== prior.host ||
    lease.id !== id || !['active', 'uncertain'].includes(lease.state) ||
    !['completed', 'failed', 'cancelled', 'exited'].includes(terminal) ||
    identity.kind !== prior.identity.kind || identity.target !== prior.identity.target ||
    identity.execution !== prior.identity.execution || identity.kind === 'docker' &&
      (prior.identity.kind !== 'docker' || identity.mount !== prior.identity.mount ||
        identity.executableStamp !== prior.identity.executableStamp)) return false
  store.set<External>(key, { ...prior, terminal })
  return true
}

export function executableStamp(path: string) {
  const file = lstatSync(path, { bigint: true })
  if (!file.isFile() || file.isSymbolicLink()) throw new Error('无法核实容器客户端。')
  return [realpathSync.native(path), file.dev, file.ino, file.birthtimeNs, file.mtimeNs, file.size].join(':')
}

const inspecting = new WeakMap<Store, Set<string>>()
// Read metadata only. Never start/stop/exec into a container to recover an old lease.
// A stopped instance with the exact original mount conclusively ended *all* of
// its execs. An absent, running, replaced or unqueryable container proves nothing.
const inspection = '{"id":{{json .Id}},"platform":{{json .Platform}},"state":{{json .State.Status}},"running":{{json .State.Running}},"pid":{{json .State.Pid}},"mounts":{{json .Mounts}}}'
export async function probeResourceEnvironment(store: Store, lease: ExitLease & { root?: string }) {
  if (lease.environment !== 'docker' || !lease.root || lease.state !== 'uncertain') return false
  const busy = inspecting.get(store) ?? new Set<string>()
  if (busy.has(lease.id)) return false
  inspecting.set(store, busy.add(lease.id))
  let changed = false
  try {
    const operations = store.keys(operationKey(lease.id)).map(key => store.get<External>(key))
    for (const op of operations) {
      if (!op || op.terminal || op.id !== lease.id || op.host !== lease.host || op.identity.kind !== 'docker') continue
      const { target, executableStamp: stamp, mount } = op.identity
      if (!/^[a-f0-9]{64}$/.test(target) || !stamp) continue
      const binary = environmentCli('docker')
      if (!binary || executableStamp(binary) !== stamp) continue
      const data = JSON.parse(await environmentOutput(binary, ['inspect', '--type', 'container', '--format', inspection, target]))
      if (!store.db.isOpen || data.id !== target || data.platform !== 'linux' || data.state !== 'exited' ||
          data.running !== false || data.pid !== 0 || containerProjectDirectory(data, lease.root) !== mount) continue
      if (completeResourceOperation(store, lease.id, op.token, op.identity, 'exited')) changed = true
    }
  } catch { /* Missing evidence retains the exact lease for a later review. */ }
  finally { busy.delete(lease.id) }
  return changed
}

