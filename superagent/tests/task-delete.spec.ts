import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { clusterHost } from './fixtures/cluster.ts'

let host: ReturnType<typeof clusterHost>
beforeEach(() => { host = clusterHost() })
afterEach(() => host.close())
const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
const headers = () => ({ 'idempotency-key': crypto.randomUUID() })
function cancelled(title = '待删除任务', project_id?: string) {
  const created = host.engine.createTaskGroup({ title, goal: title, project_id }, identity())
  return host.engine.stopTaskGroup(created.task.id, { expected_version: created.task.version }, identity()).task
}

it('persistently removes only the selected task and its linked conversation while retaining history and project memory', async () => {
  const task = cancelled('待删除任务', 'fixture-project'), other = cancelled('保留任务')
  const entries = host.store.memory.entries.list(task.id)
  host.store.set('cluster-project-memory:fixture-project', { marker: '保留经验' })
  host.store.set('master-chat:linked-chat', { id: 'linked-chat', task_id: task.id, owner: 'local-owner', title: task.title })
  const h = headers(), input = { expected_version: task.version }
  const result = await host.request('DELETE', `task-groups/${task.id}`, input, h)
  expect(result).toEqual({ status: 200, body: { deleted: task.id } })
  expect(await host.request('DELETE', `task-groups/${task.id}`, input, h)).toEqual(result)
  expect((await host.request('GET', 'task-groups')).body.items.map((item: { id: string }) => item.id)).toEqual([other.id])
  expect((await host.request('GET', 'task-groups?project_id=fixture-project')).body.items).toEqual([])
  expect((await host.request('GET', 'conversations')).body.items.map((item: { id: string }) => item.id)).toEqual([other.id])
  expect((await host.request('GET', `task-groups/${task.id}`)).status).toBe(404)
  expect((await host.request('GET', 'conversations/linked-chat')).status).toBe(404)
  expect((await host.request('POST', `task-groups/${task.id}/plan-requests`, { expected_version: task.version + 1, feedback: '重新运行' }, headers())).status).toBe(404)
  expect(host.store.memory.entries.list(task.id)).toEqual(entries)
  expect(host.store.get('cluster-project-memory:fixture-project')).toEqual({ marker: '保留经验' })
  expect(host.store.cluster.projects.get('fixture-project')).toBeTruthy()
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try {
    expect(reopened.cluster.groups.get(task.id)?.deleted_at).toBeTruthy()
    expect(reopened.cluster.groups.get(other.id)?.deleted_at).toBeUndefined()
    expect(reopened.memory.entries.list(task.id)).toEqual(entries)
  } finally { reopened.close() }
})

it('requires the owner, current version, idempotency key and same origin', async () => {
  const task = cancelled(), path = `task-groups/${task.id}`, input = { expected_version: task.version }
  expect((await host.request('DELETE', path, input)).status).toBe(400)
  expect((await host.request('DELETE', path, { expected_version: 1 }, headers())).status).toBe(409)
  expect((await host.request('DELETE', path, input, { ...headers(), origin: 'https://other.example' })).status).toBe(403)
  expect((await host.request('DELETE', path, { ...input, wipe_files: true }, headers())).status).toBe(400)
  host.store.cluster.groups.save({ ...task, owner: 'another-owner' })
  expect((await host.request('DELETE', path, input, headers())).status).toBe(403)
  expect(host.store.cluster.groups.get(task.id)?.deleted_at).toBeUndefined()
  expect((await host.request('DELETE', 'task-groups/missing', input, headers())).status).toBe(404)
})

it.each(['completed', 'self_checked', 'replied', 'cancelled'] as const)('allows settled %s tasks and rejects live work or reused request keys', async stage => {
  const task = cancelled()
  const settled = vi.fn(), detach = host.engine.onTaskSettled(settled)
  host.store.cluster.groups.save({ ...task, stage, planning: { id: 'busy', kind: 'chat', state: 'running', feedback: '' } })
  const path = `task-groups/${task.id}`, input = { expected_version: task.version }, h = headers()
  expect((await host.request('DELETE', path, input, h)).status).toBe(409)
  host.store.cluster.groups.save({ ...task, stage })
  expect((await host.request('DELETE', path, input, h)).status).toBe(200)
  expect(settled).not.toHaveBeenCalled(); detach()
  expect((await host.request('DELETE', path, { expected_version: task.version + 1 }, h)).status).toBe(409)
})

it('requires active tasks to be stopped first', async () => {
  const { task } = host.engine.createTaskGroup({ title: '进行中', goal: '进行中' }, identity())
  expect((await host.request('DELETE', `task-groups/${task.id}`, { expected_version: task.version }, headers())).status).toBe(409)
  expect(host.store.cluster.groups.get(task.id)).toEqual(task)
})

it('rolls back the task marker and event if saving the deletion receipt fails', async () => {
  const task = cancelled(), events = host.store.cluster.events.recent(task.id), seq = host.store.cluster.events.lastSeq()
  host.store.db.exec("CREATE TEMP TRIGGER refuse_delete_receipt BEFORE INSERT ON cluster_command BEGIN SELECT RAISE(ABORT,'isolated receipt failure'); END")
  expect((await host.request('DELETE', `task-groups/${task.id}`, { expected_version: task.version }, headers())).status).toBe(500)
  expect(host.store.cluster.groups.get(task.id)).toEqual(task)
  expect(host.store.cluster.events.recent(task.id)).toEqual(events)
  expect(host.store.cluster.events.lastSeq()).toBe(seq)
})
