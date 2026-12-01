import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clusterHost } from './fixtures/cluster.ts'
let host: ReturnType<typeof clusterHost>
beforeEach(() => { host = clusterHost() })
afterEach(() => host.close())
const headers = (key: string) => ({ 'idempotency-key': key })

it('accepts only a goal for the master and keeps owner identity out of client input', async () => {
  expect(await host.request('GET', 'task-groups')).toEqual({ status: 200, body: { items: [], last_seq: 0 } })
  const input = { project_id: 'fixture-project', goal: '检验接口', mode: 'plan' }
  expect((await host.request('POST', 'task-groups', input)).status).toBe(400)
  expect((await host.request('POST', 'task-groups', { ...input, owner: 'forged' }, headers('forged'))).status).toBe(400)
  const created = await host.request('POST', 'task-groups', input, headers('create'))
  expect(created).toMatchObject({ status: 200, body: { task: { owner: 'local-owner', stage: 'planning' } } })
  expect(await host.request('POST', 'task-groups', input, headers('create'))).toEqual(created)
  expect((await host.request('POST', 'task-groups', { ...input, goal: 'different' }, headers('create'))).status).toBe(409)
  await vi.waitFor(() => expect(host.store.cluster.groups.get(created.body.task.id)?.stage).toBe('awaiting_plan_approval'))
  expect((await host.request('GET', `task-groups/${created.body.task.id}`)).body.task.title).toBe('总控生成的任务')
  expect((await host.request('POST', 'task-groups', { ...input, title: 'manual' }, headers('manual'))).status).toBe(400)
  expect((await host.request('PUT', `task-groups/${created.body.task.id}/plan`, { expected_version: 1, steps: [] }, headers('manual-plan'))).status).toBe(404)
})
it('enforces loopback, same origin, body size, event cursor and object existence', async () => {
  for (const extra of [{ origin: 'https://other.example' }, { host: '192.168.1.2:4178' }, { 'x-orchestrator-request': undefined }]) {
    expect((await host.request('GET', 'task-groups', undefined, extra)).status).toBe(403)
  }
  expect((await host.request('POST', 'task-groups', { title: 'large', goal: 'x'.repeat(140000) }, headers('large'))).status).toBe(400)
  expect((await host.request('GET', 'events?after_seq=-1')).status).toBe(400)
  expect((await host.request('GET', 'task-groups/missing')).status).toBe(404)
})
it('returns 409 on stale or cross-stage approval and exposes persisted, ordered events', async () => {
  const { body } = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: 'test', mode: 'plan' }, headers('create'))
  const id = body.task.id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(id)?.stage).toBe('awaiting_plan_approval'))
  const planned = await host.request('GET', `task-groups/${id}`)
  const approval = { expected_version: planned.body.task.version, target_hash: planned.body.plan.hash, stage: 'plan', decision: 'approve' }
  expect((await host.request('POST', `task-groups/${id}/approvals`, { ...approval, stage: 'execution' }, headers('cross'))).status).toBe(409)
  expect((await host.request('POST', `task-groups/${id}/approvals`, approval, headers('approve'))).status).toBe(200)
  expect((await host.request('POST', `task-groups/${id}/approvals`, approval, headers('old'))).status).toBe(409)
  const events = await host.request('GET', 'events?after_seq=1')
  const seqs = events.body.items.map((item: { seq: number }) => item.seq)
  expect(seqs).toEqual([...seqs].sort((a: number, b: number) => a - b))
  expect(events.body).toMatchObject({ last_seq: host.store.cluster.events.lastSeq(), has_more: false })
})
it('reports adapter integration independently of local entry availability and exposes the official Google agy interface', async () => {
  const result = await host.request('GET', 'runtime-profiles')
  expect(result.status).toBe(200)
  expect(result.body).toHaveLength(6)
  const profiles = result.body as unknown as { id: string; status: string; entry: { available: boolean }; configuration: { last_check?: unknown } }[]
  expect(profiles.some(profile => profile.id === 'local_api')).toBe(true)
  expect(profiles.every(profile => profile.status === (profile.entry.available ? 'integrated' : 'not_installed'))).toBe(true)
  expect(profiles.every(profile => profile.configuration.last_check === undefined)).toBe(true)
  expect(profiles.some(profile => profile.id === 'antigravity_sdk')).toBe(false)
  expect(profiles.some(profile => profile.id === 'desktop')).toBe(false)
})
