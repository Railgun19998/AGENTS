import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { clusterRepository } from '../src/cluster/store.ts'
import { memoryRepository } from '../src/cluster/memory-store.ts'
import type { Store } from '../src/app/store.ts'
import { priorWorker, continuationIssue } from '../src/cluster/worker-continuation.ts'
import { revisionParent } from '../src/cluster/delivery.ts'
import { assertWorkerResumeBinding } from '../src/cluster/runtime-session.ts'
import { workerBinding } from '../src/executor/dispatcher.ts'

// Opt-in, read-only. Model only the queue after the current preflight hold is released.
it.runIf(process.env.P6_REPLAY)('replays the four P6 native bindings without sending any requests', () => {
  const db = new DatabaseSync(process.env.P6_REPLAY!, { readOnly: true })
  try {
    db.exec('BEGIN')
    const cluster = clusterRepository(db), memory = memoryRepository(db)
    const read = (query: string, key: string) => {
      const row = db.prepare(query).get(key)
      return row && JSON.parse(String(row.value))
    }
    const store = { cluster, memory, tickets: { get: (id: string) => read('SELECT value FROM ticket WHERE id=?', id) },
      get: (key: string) => read('SELECT value FROM kv WHERE key=?', key) } as unknown as Store
    const group = cluster.groups.get(process.env.P6_GROUP!)!
    const plan = cluster.plans.get(group.plan_id!)!, scope = cluster.envelopes.get(group.envelope_id!)!
    const files = cluster.deliveries.get(group.id)!.artifacts
    const tickets = group.ticket_ids.map(id => store.tickets.get(id)!)
    expect(tickets.filter(t => t.ended?.outcome === 'completed')).toHaveLength(10)
    const editor = tickets.find(t => t.cluster?.stepId === 'p6_repack_openmaic')!
    const edits = files.filter(f => f.ticket_id === editor.id)
    expect(edits).toHaveLength(2)
    for (const file of edits) {
      expect(file.revision).toBe(2)
      expect(revisionParent(store, group, files, file)?.revision).toBe(1)
    }
    for (const id of ['p6_verify_web', 'p6_p7_analysis', 'p6_docs_finalize', 'p6_final_audit']) {
      const step = plan.steps.find(s => s.id === id)!, ticket = tickets.find(t => t.cluster?.stepId === id)!
      const predecessor = store.tickets.get(plan.prior_tickets![id]!)!
      const source = predecessor.assignments.at(-1)!
      expect(continuationIssue(store, group, plan, scope, step, predecessor), id).toBeUndefined()
      const prior = priorWorker(store, group, plan, scope, step, plan)!
      expect(prior?.attempt.id, id).toBe(source.id)
      const thread = prior.binding.native.thread_id!, config = prior.binding.config
      const binding = workerBinding(store, group, ticket, step, config.agent.id, scope)
      const projected = { ...ticket, assignments: [{ id: 'simulated', state: 'pending', resumeSourceId: source.id, resumeThreadId: thread }] }
      const view = { ...store, cluster: { ...cluster, groups: { get: () => ({ ...group, stage: 'running' }) } },
        tickets: { get: (key: string) => key === ticket.id ? projected : store.tickets.get(key) } } as unknown as Store
      assertWorkerResumeBinding(view, binding.scope, step.role, config,
        { ...binding.session, resumed_thread: thread }, binding.authorization, group.memory_boundary === undefined ? undefined : plan.hash)
    }
  } finally { db.close() }
})
