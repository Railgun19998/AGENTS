import { afterEach, expect, it, vi } from 'vitest'
import { clusterHost } from './fixtures/cluster.ts'
import { MEMORY_IDLE_MS } from '../src/cluster/memory-model.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'

let host: ReturnType<typeof clusterHost> | undefined
afterEach(() => { host?.close(); host = undefined; vi.restoreAllMocks() })
const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
const run = vi.fn<Reasoner['run']>(async (_role, text) => {
  const input = JSON.parse(text)
  return { thread_id: 'background', turn_id: crypto.randomUUID(), output: input.purpose === 'memory_compaction'
    ? { items: [...input.previous_summary?.items ?? [], ...input.originals.map((entry: { seq: number; content: string }) =>
      ({ category: 'reference', text: entry.content.slice(0, 200), source_ids: [entry.seq] }))] }
    : { items: [{ topic: '数据规则', category: 'constraint', text: '零值保留，null 未测试。', keywords: ['null'],
      source_ids: input.task_memories.flatMap((item: any) => item.summary.items.flatMap((item: any) => item.source_ids)) }] } }
})
function seed(project_id: string | undefined = 'fixture-project') {
  const task = host!.engine.createTaskGroup({ title: '数据检查', goal: '保留零值和 null', project_id }, identity()).task
  host!.store.cluster.groups.save({ ...task, stage: 'replied' })
  host!.orchestrator.memory.record(task.id, { scope: '', key: 'reply', kind: 'agent.reply', actor: 'orchestrator', trust: 'context', content: '检查了数据：零值保留，null 是未测试，结果仍待独立验证。'.repeat(5) })
  host!.orchestrator.projectMemory.queue(task.id)
  return task.id
}
it('keeps recording and completion model-free until six idle hours, then batches tasks into one project merge', async () => {
  run.mockClear(); host = clusterHost({ run })
  const first = seed(), second = seed()
  for (let n = 0; n < 40; n++) host.orchestrator.memory.record(first, { scope: '', key: 'log:' + n, kind: 'reference', actor: 'host', trust: 'context', content: '已保存记录 ' + n })
  expect(host.orchestrator.memory.queueCompact(first)).toBeUndefined()
  host.orchestrator.maintainMemory(Date.now() + MEMORY_IDLE_MS - 1000)
  expect(host.store.memory.jobs.list()).toEqual([]); expect(run).not.toHaveBeenCalled()
  const future = Date.now() + MEMORY_IDLE_MS + 1000
  vi.spyOn(Date, 'now').mockReturnValue(future)
  host.orchestrator.maintainMemory()
  await vi.waitFor(() => expect(host!.store.memory.jobs.list().find(job => job.archive)?.state).toBe('completed'))
  const merges = run.mock.calls.filter(call => JSON.parse(call[1]).purpose === 'project_memory_consolidation')
  expect(merges).toHaveLength(1)
  expect(JSON.parse(merges[0]![1]).task_memories.map((item: any) => item.task.id).sort()).toEqual([first, second].sort())
  const count = run.mock.calls.length
  host.orchestrator.maintainMemory(); await new Promise(resolve => setTimeout(resolve, 10))
  expect(run).toHaveBeenCalledTimes(count)
})
it('skips active and too-short candidates and postpones candidates after fresh activity', () => {
  host = clusterHost({ run }); const id = seed()
  const future = Date.now() + MEMORY_IDLE_MS + 1000
  vi.spyOn(Date, 'now').mockReturnValue(future)
  const group = host.store.cluster.groups.get(id)!
  host.store.cluster.groups.save({ ...group, stage: 'running' }); host.orchestrator.maintainMemory()
  expect(host.store.memory.jobs.list()).toEqual([])
  host.store.cluster.groups.save(group)
  host.orchestrator.memory.record(id, { scope: '', key: 'new-user', kind: 'user.note', actor: 'local-owner', trust: 'user', content: '新的要求' })
  host.store.cluster.groups.save({ ...group, updated_at: new Date(future).toISOString() })
  // The real source timestamp, rather than candidate registration time, determines eligibility.
  host.orchestrator.maintainMemory()
  expect(host.store.memory.jobs.list()).toEqual([])
})
it('defers automatic extraction on cached low quota without making a quota request', () => {
  host = clusterHost({ run }); seed()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.store.set('cluster-memory-quota:codex', { runtimes: ['codex_app_server'], limits: [{ remaining_percent: 24 }] })
  host.orchestrator.maintainMemory()
  expect(host.store.memory.jobs.list()).toEqual([])
})
it('cancels extraction if the task becomes active again before a model result arrives', async () => {
  let finish!: (value: Awaited<ReturnType<Reasoner['run']>>) => void, input = ''
  host = clusterHost({ run: async (_role, text) => { input = text; return new Promise(resolve => { finish = resolve }) } })
  const id = seed()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.orchestrator.maintainMemory()
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
  const group = host.store.cluster.groups.get(id)!
  host.store.cluster.groups.save({ ...group, stage: 'running', version: group.version + 1 })
  finish(await run('orchestrator', input, {}, new AbortController().signal))
  await vi.waitFor(() => expect(host!.store.memory.jobs.list(id).find(job => job.archive)?.state).toBe('cancelled'))
  expect(host.store.memory.summaries.latest(id, '@master')).toBeUndefined()
})
it('extracts unassigned task memory without a project call', async () => {
  run.mockClear(); host = clusterHost({ run }); const id = seed(undefined)
  // Explicit undefined uses the default argument, so remove the project on this isolated fixture.
  const group = host.store.cluster.groups.get(id)!; delete group.project_id; host.store.cluster.groups.save(group)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.orchestrator.maintainMemory()
  await vi.waitFor(() => expect(host!.store.memory.jobs.list(id).find(job => job.archive)?.state).toBe('completed'))
  expect(run.mock.calls.every(call => JSON.parse(call[1]).purpose === 'memory_compaction')).toBe(true)
})
it('keeps a failed idle generation from automatically retrying or replacing the last summary', async () => {
  const fail = vi.fn<Reasoner['run']>(async () => { throw new Error('offline') })
  host = clusterHost({ run: fail }); const id = seed()
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  host.orchestrator.maintainMemory()
  await vi.waitFor(() => expect(host!.store.memory.jobs.list(id).find(job => job.archive)?.state).toBe('failed'))
  host.orchestrator.maintainMemory(); await new Promise(resolve => setTimeout(resolve, 10))
  expect(fail).toHaveBeenCalledOnce(); expect(host.store.memory.entries.last(id)).toBeGreaterThan(0)
})
it('restores each native work item independently, survives a new wrapper, and leaves API calls unchanged', async () => {
  host = clusterHost(); const settings = new ClusterSettings(host.store), config = settings.reasoning(settings.agents()[0]!)
  const calls: any[] = []
  const fake: Reasoner = { run: async (_role, text, _schema, _signal, configuration, session) => {
    calls.push({ text, configuration, session })
    const id = session?.resumed_thread ?? configuration?.text_session?.id ?? crypto.randomUUID()
    session?.event('session.started', { thread_id: id }); configuration?.text_session?.started(id)
    return { thread_id: id, turn_id: crypto.randomUUID(), output: {} }
  } }
  const invoke = (scope: string, selected = config) => persistentReasoner(host!.store, scope, fake).run('orchestrator', '{}', {}, new AbortController().signal, selected)
  const first = await invoke('task:master'), second = await invoke('task:master'), other = await invoke('task:worker:one')
  expect(second.thread_id).toBe(first.thread_id); expect(other.thread_id).not.toBe(first.thread_id)
  const api = { ...config, agent: { ...config.agent, runtime: 'provider_api' as const } }
  await invoke('task:api', api); expect(calls.at(-1).configuration.text_session).toBeUndefined()
  expect(host.store.keys('cluster-runtime-session:task:api:')).toEqual([])
})
