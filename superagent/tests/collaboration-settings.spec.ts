import { expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { availableWorkers, DEFAULT_COLLABORATION_SETTINGS as defaults } from '../src/cluster/collaboration-limits.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

it('keeps collaboration separate, owner-only, strictly versioned, idempotent and durable', async () => {
  const h = clusterHost(), settings = new ClusterSettings(h.store), url = 'collaboration-settings'
  const headers = { 'idempotency-key': 'once' }, changed = { ...defaults, questions: 0, peer_slots: 1, wait_seconds: 180 }
  const put = (input: unknown) => h.request('PUT', url, input, { 'idempotency-key': crypto.randomUUID() })
  try {
    const existing = settings.read()
    existing.agents.push({ ...existing.agents[0]!, id: 'owner-custom', role: '业务助理' })
    h.store.set('cluster-configuration', existing)
    const stable = () => JSON.stringify([settings.read(), settings.harness(), settings.auxiliary(), settings.residency()])
    const before = stable()
    expect((await h.request('GET', url)).body).toEqual(defaults)
    expect(h.store.get('cluster-collaboration-settings')).toBeUndefined()
    expect((await h.request('PUT', url, changed)).status).toBe(400)
    expect((await h.request('PUT', url, changed, { ...headers, origin: 'https://untrusted.invalid' })).status).toBe(403)
    expect(() => settings.saveCollaboration(changed, { actor: 'anyone', idempotency_key: 'edit' })).toThrow('所有者')
    for (const bad of [{ ...changed, version: undefined }, { ...changed, version: -1 }, { ...changed, x: 1 },
      { ...changed, global_workers: 0 }, { ...changed, task_workers: 9 }, { ...changed, peer_slots: '2' },
      { ...changed, wait_seconds: 14 }, { ...changed, wait_seconds: 181 }, { ...changed, questions: 1.5 },
      { ...changed, questions: 9 }, { ...changed, questions: -1 }, { ...changed, task_workers: null }])
      expect((await put(bad)).status).toBe(400)
    const saved = await h.request('PUT', url, changed, headers)
    expect(saved).toEqual({ status: 200, body: { ...changed, version: 1 } })
    expect(await h.request('PUT', url, changed, headers)).toEqual(saved)
    expect((await h.request('PUT', url, defaults, headers)).status).toBe(409)
    expect((await put(defaults)).status).toBe(409)
    expect(stable()).toBe(before)
    const reopened = new Store(h.store.db.location()!)
    try {
      const next = new ClusterSettings(reopened)
      expect(next.collaboration()).toEqual(saved.body)
      expect(next.saveCollaboration(changed, { actor: 'local-owner', idempotency_key: 'once' })).toEqual(saved.body)
    } finally { reopened.close() }
  } finally { h.close() }
})

it('rechecks live limits across tasks at dispatch, wakes the queue on a raise and drains safely on a cut', async () => {
  const started: string[] = [], running = new Set<string>(), done = Promise.withResolvers<void>()
  const h = deliveryHost({ async run(_, input) {
    const id = JSON.parse(input).work_item.id
    started.push(id); running.add(id)
    await done.promise
    running.delete(id)
    return { thread_id: id, turn_id: id + '-1', output: { state: 'ready', summary: id } }
  } })
  const steps = (prefix: string) => Array.from({ length: 4 }, (_, i) => ({ id: prefix + i, title: prefix + i, role: 'executor',
    acceptance: '核对', depends_on: [], write_paths: [prefix + i + '.txt'] }))
  const limits = (global_workers: number, task_workers: number) =>
    h.settings.saveCollaboration({ ...h.settings.collaboration(), global_workers, task_workers }, deliveryIdentity())
  try {
    const a = h.prepare(steps('a'), undefined, ['native'], 4)
    const b = h.prepare(steps('b'), undefined, ['native'], 2)
    const snapshot = (id: string) => h.engine.taskGroup(id, 'local-owner').concurrency!
    limits(3, 2)
    h.effects.start()
    await vi.waitFor(() => expect(started).toEqual(['a0', 'a1', 'b0']), { timeout: 5000 })
    expect(snapshot(a.task.id)).toEqual({ global_remaining: 0, task_running: 2, task_workers: 2 })
    limits(1, 1)
    expect(availableWorkers(snapshot(b.task.id), 2)).toBe(0)
    expect(running.size).toBe(3)
    limits(8, 3)
    await vi.waitFor(() => expect(started).toEqual(['a0', 'a1', 'b0', 'a2', 'b1']), { timeout: 5000 })
    expect(snapshot(b.task.id)).toEqual({ global_remaining: 3, task_running: 2, task_workers: 3 })
    expect(availableWorkers(snapshot(b.task.id), 2)).toBe(0)
    expect(h.engine.taskGroup(a.task.id, 'local-owner').envelope).toEqual(a.envelope)
    expect(h.engine.taskGroup(b.task.id, 'local-owner').grant).toEqual(b.grant)
    limits(2, 1)
    done.resolve()
    await h.effects.idle()
    expect(started).toHaveLength(8)
    expect(new Set(started).size).toBe(8)
    expect(running.size).toBe(0)
  } finally { done.resolve(); await h.close() }
}, 15000)
