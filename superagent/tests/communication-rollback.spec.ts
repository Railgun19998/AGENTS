/** Reopen only the generated fixture. An optional checkout is used for an actual old/new/old read. */
import { afterEach, expect, it, vi } from 'vitest'
import { rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { Store } from '../src/app/store.ts'
import { taskSteering } from '../src/cluster/steering.ts'
import { operation } from '../src/cluster/operation-ledger.ts'
import { deliveryHost } from './fixtures/task-delivery.ts'
import { digest } from '../src/cluster/engine.ts'

const files: string[] = []
afterEach(() => { for (const dir of files.splice(0)) rmSync(dir, { recursive: true, force: true }) })
it('preserves an approved plan and pending receipts on upgrade, rollback and subsequent reopen', async () => {
  const dispatch = vi.fn(async () => { throw new Error('unexpected worker') })
  const source = process.env.AGENTS_COMM_BASELINE
  const moduleAt = async (path: string) => import(/* @vite-ignore */ '/@fs/' + resolve(source!, path).replaceAll('\\', '/'))
  const old: { Store: typeof Store; taskSteering: typeof taskSteering; deliveryHost: typeof deliveryHost } = source
    ? { ...await moduleAt('src/app/store.ts'), ...await moduleAt('src/cluster/steering.ts'), ...await moduleAt('tests/fixtures/task-delivery.ts') }
    : { Store, taskSteering, deliveryHost }
  const h = old.deliveryHost({ run: dispatch })
  files.push(dirname(h.filename))
  const { task, plan, envelope, approvals, grant } = h.prepare()
  const body = { taskId: task.id, target_id: 'target', text: '合成引导' }
  const at = new Date().toISOString()
  h.store.cluster.events.add({ task_group_id: task.id, version: task.version, type: 'steering.pending', at,
    data: { id: 'pending', task_id: task.id, actor: task.owner, key: 'test:pending', hash: digest(body), state: 'pending',
      text: body.text, target: { id: body.target_id, thread_id: 'thread', turn_id: 'turn' } } })
  const before = JSON.stringify({ task, plan, envelope, approvals, grant })
  const pending = h.store.db.prepare('SELECT count(*) n FROM effect').get()!.n
  await h.close(true)
  const request = { scope: task.id, actor: task.owner, input: 'event-id', action: 'forward_message', args: body, call_id: 'original' }
  const send = vi.fn(async () => { throw new Error('timeout') })
  for (const phase of ['upgrade', 'rollback', 'reopen']) {
    const previous = phase === 'rollback'
    const db = new (previous ? old.Store : Store)(h.filename)
    try {
      expect(JSON.stringify({ task: db.cluster.groups.get(task.id), plan: db.cluster.plans.get(task.plan_id!),
        envelope: db.cluster.envelopes.get(task.envelope_id!), approvals: db.cluster.approvals.list(task.id), grant: db.cluster.grants.get(task.grant_id!) })).toBe(before)
      const registry = (previous ? old.taskSteering : taskSteering)(db)
      expect(registry.view(task.id, task.owner).receipts).toMatchObject([{ id: 'pending', state: 'unknown' }])
      if (phase === 'upgrade') await expect(operation(db, request, send)).rejects.toThrow('timeout')
      if (phase === 'reopen') expect(await operation(db, { ...request, call_id: 'legacy' }, send)).toMatchObject({ call_id: 'original', state: 'unknown' })
      expect(db.keys('cluster-host-operation:')).toHaveLength(1)
      expect(db.db.prepare('SELECT count(*) n FROM effect').get()!.n).toBe(pending)
    } finally { db.close() }
  }
  expect(dispatch).not.toHaveBeenCalled()
  expect(send).toHaveBeenCalledOnce()
}, 45000)
