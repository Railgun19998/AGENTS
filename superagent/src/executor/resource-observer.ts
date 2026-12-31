/** One read-only process-tree observer per host. It has no SQLite handle or dispatch capability.
 * A named Windows job may be unopenable after its last handle closes even with living members.
 * Keep this independent QUERY handle until the job is conclusively empty. */
import { observeTree, proveEmpty, type ProcessTree, type Witness } from './resource-job.ts'

const jobs = new Map<string, { tree: ProcessTree; proof: Witness }>()
if (process.send && process.platform === 'win32') {
  process.on('message', (proof: Witness & { recorded?: string }) => {
    if (proof?.recorded) {
      const tracked = jobs.get(proof.recorded)
      if (tracked?.tree.count() === 0) { tracked.tree.close(); jobs.delete(proof.recorded) }
      return
    }
    if (!proof || typeof proof.root !== 'string' || !/^[a-f0-9-]{36}$/.test(proof.instance) ||
      !/^[a-f0-9-]{36}$/.test(proof.nonce) || jobs.has(proof.instance)) return
    const tree = observeTree(proof.instance)
    if (!tree) return
    jobs.set(proof.instance, { tree, proof })
    process.send?.(proof.instance, () => {})
  })
  const tick = setInterval(() => {
    if (process.connected) return
    for (const [id, { tree, proof }] of jobs) {
      const active = tree.count()
      if (active && active > 0) continue
      // Do not orphan a disconnected observer with a broken handle or issue a
      // certificate for an unqueryable job. Its original lease stays protected.
      if (active === 0) {
        try { proveEmpty(proof) } catch { /* No positive certificate, no release by the next host. */ }
      }
      tree.close()
      jobs.delete(id)
    }
    if (!process.connected && !jobs.size) clearInterval(tick)
  }, 500)
}
