import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { clusterHost } from './fixtures/cluster.ts'
import { steeringHost } from './fixtures/steering.ts'
import { Store } from '../src/app/store.ts'
import { TaskMemory } from '../src/cluster/memory.ts'
import { ProjectMemory, PROJECT_MEMORY_LIMITS } from '../src/cluster/project-memory.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { TaskProjects } from '../src/cluster/projects.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { callMemory } from '../src/cluster/memory-call.ts'

let host: ReturnType<typeof clusterHost> | undefined
afterEach(async () => { await new Promise(resolve => setTimeout(resolve, 0)); host?.close(); host = undefined })
const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
const result = (output: unknown) => ({ output, thread_id: 'memory-master', turn_id: crypto.randomUUID() })
const run: Reasoner['run'] = async (_role, text) => {
  const input = JSON.parse(text)
  if (input.source === 'delivery.decision') return result({ control: 'deliver', reply: '完成', questions: [] })
  if (input.purpose === 'memory_compaction') return result({ items: [...(input.previous_summary?.items ?? []),
    ...input.originals.map((entry: { content: string; seq: number }) => ({ category: 'reference', text: entry.content.slice(0, 300), source_ids: [entry.seq] }))] })
  if (input.purpose === 'project_memory_consolidation') return result({ items: [{ topic: '数据处理', category: 'constraint',
    text: '零值必须保留；null 表示未测试。成果 reports/result.csv 待独立验证。', keywords: ['数据', 'null', 'result.csv'],
    source_ids: [...new Set<number>([...input.previous_items.flatMap((item: { source_ids: number[] }) => item.source_ids),
      ...input.task_memory.items.flatMap((item: { source_ids: number[] }) => item.source_ids)])].slice(-50) }] })
  return result({ title: '数据检查', reply: '零值已保留，reports/result.csv 尚待独立验证。' })
}
async function create(project = 'fixture-project', goal: string = crypto.randomUUID(), expected = 'completed') {
  host ??= clusterHost({ run })
  const response = await host.request('POST', 'task-groups', { project_id: project, goal, mode: 'agent' }, { 'idempotency-key': crypto.randomUUID() })
  expect(response.status).toBe(200)
  const id = response.body.task.id as string
  await vi.waitFor(() => expect(host!.store.cluster.groups.get(id)?.stage).toBe('replied'))
  expect(host.store.memory.jobs.list(id)).toEqual([])
  host.orchestrator.projectMemory.queue(id, true)
  await vi.waitFor(() => expect(host!.store.memory.jobs.list(id).findLast(job => job.kind === 'project')?.state).toBe(expected))
  return id
}

function isolatedTask() {
  host = clusterHost({ run }); host.orchestrator.close()
  const task = host.engine.createTaskGroup({ project_id: 'fixture-project', title: '测试', goal: '资料来源' }, identity()).task
  host.store.cluster.groups.save({ ...task, stage: 'completed' })
  const memory = new TaskMemory(host.store), project = new ProjectMemory(host.store, memory, () => {})
  const settings = new ClusterSettings(host.store), config = settings.reasoning(settings.agents()[0]!)
  memory.seed(task.id)
  const append = (key: string) => memory.record(task.id, { key, kind: 'agent.reply', actor: 'orchestrator', scope: '', trust: 'context', content: key.repeat(12000) })
  const execute = (job: string, fn: Reasoner['run']) => project.run(job, { run: fn }, config, new AbortController().signal)
  return { id: task.id, memory, project, append, execute, store: host.store }
}
const longResult = (sources: number[], count: number) => result({ items: Array.from({ length: count }, (_, i) =>
  ({ category: 'reference', text: ('资料' + i).repeat(600), source_ids: sources })) })

it('freezes large segments, keeps original coverage and renders each segment, including on a later merge', async () => {
  const { id, memory, project, append, execute, store } = isolatedTask()
  append('甲'); append('乙'); append('丙')
  let batch = 0
  await execute(project.queue(id, true)!.id, async (...args) => {
    const input = JSON.parse(args[1])
    if (input.purpose === 'memory_compaction') {
      expect(args[4]?.agent.agent_md).toContain('16000')
      expect(input.previous_summary).toBeNull()
      if (++batch === 1) return longResult(input.originals.map((e: any) => e.seq), 7)
    } else expect(input.task_memories).toHaveLength(2)
    return run(...args)
  })
  expect(batch).toBe(2)
  const summaries = memory.context(id, 'local-owner').summaries
  expect(summaries).toHaveLength(2)
  expect(new Set(summaries.flatMap(s => s.items.flatMap(item => item.source_ids)))).toEqual(new Set(store.memory.entries.list(id).map(e => e.seq)))
  const files = () => project.view('fixture-project', 'local-owner').files.filter(f => f.path.startsWith('rollout_summaries/'))
  expect(files()).toHaveLength(2)
  append('丁'); await execute(project.queue(id, true)!.id, run)
  expect(files()).toHaveLength(2)
  expect(memory.context(id, 'local-owner').summaries[0]?.id).toBe(summaries[0]!.id)
})

it('merges a long task in windows without publishing partial results or repeating extraction on manual retry', async () => {
  const { id, project, append, execute, store } = isolatedTask()
  for (let i = 0; i < 32; i++) append(String.fromCharCode(0x4e00 + i))
  const windows: number[] = []
  const extract = vi.fn((ids: number[]) => longResult(ids, 7))
  const merge: Reasoner['run'] = async (...args) => {
    const input = JSON.parse(args[1])
    if (input.purpose === 'memory_compaction') return extract(input.originals.map((entry: any) => entry.seq))
    windows.push(input.task_memories.length)
    if (windows.length === 2) {
      expect(input.previous_items).toHaveLength(1)
      return result({ items: [{ ...input.previous_items[0], source_ids: [999999] }] })
    }
    return run(...args)
  }
  const job = project.queue(id, true)!
  await execute(job.id, merge)
  expect(windows).toEqual([16, 1])
  expect(project.view('fixture-project', 'local-owner')).toMatchObject({ revision: 0, files: [] })
  expect(store.memory.jobs.get(job.id)?.error).toContain('引用了未提供的原文编号')
  await execute(project.queue(id, true)!.id, merge)
  expect(extract).toHaveBeenCalledTimes(17)
  expect(windows).toEqual([16, 1, 16, 1])
  const view = project.view('fixture-project', 'local-owner')
  expect(view.revision).toBe(1)
  expect(view.files.filter(f => f.path.startsWith('rollout_summaries/'))).toHaveLength(17)
})

it('gives oversized output one shorter pass and diagnoses a legacy overflow without changing its receipt', async () => {
  const { id, project, execute, store } = isolatedTask()
  const first = project.queue(id, true)!
  const huge = vi.fn<Reasoner['run']>(async (...args) => longResult(JSON.parse(args[1]).originals.map((e: any) => e.seq), 9))
  await execute(first.id, huge)
  expect(huge).toHaveBeenCalledTimes(2)
  expect(store.memory.jobs.get(first.id)?.error).toContain('超过 16000')
  const legacy = { ...first, state: 'failed' as const, error: '后台记忆抽取或项目合并失败、引用无效或超过容量上限' }
  store.memory.jobs.save(legacy)
  const view = project.view('fixture-project', 'local-owner')
  expect(view.jobs[0]?.error).toContain('超过 16000')
  expect(store.memory.jobs.get(first.id)).toEqual(legacy)
  let calls = 0
  await execute(project.queue(id, true)!.id, async (...args) => ++calls === 1 ? huge(...args) : run(...args))
  expect(project.view('fixture-project', 'local-owner').revision).toBe(1)
})

it('retries only the interrupted extraction and merge, with no repeated successful batches', async () => {
  const { id, project, append, execute, store } = isolatedTask()
  append('甲'); append('乙')
  const calls: string[] = []
  const job = project.queue(id, true)!
  await execute(job.id, async (...args) => {
    const input = JSON.parse(args[1]), key = input.originals?.[0].seq.toString() ?? 'merge'
    calls.push(key)
    if ([2, 4].includes(calls.length)) throw new Error('private-marker tls: bad record MAC')
    return run(...args)
  })
  expect(calls).toEqual([calls[0], calls[1], calls[1], 'merge', 'merge'])
  expect(calls[0]).not.toBe(calls[1])
  expect(store.memory.jobs.get(job.id)).toMatchObject({ state: 'completed', retries: 1 })
  expect(store.memory.jobs.list(id).filter(j => j.parent_job_id).map(j => j.retries)).toEqual([undefined, 1])
})

it('bounds network retries, checks validity before another call and stops on abort', async () => {
  const invoke = vi.fn(async () => { throw new Error('ECONNRESET private-marker') })
  const abort = new AbortController()
  await expect(callMemory(invoke, abort.signal, () => true, () => {})).rejects.toThrow(/^网络连接中断，已自动重试 2 次$/)
  expect(invoke).toHaveBeenCalledTimes(3)
  const pending = callMemory(invoke, abort.signal, () => true, () => {})
  abort.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(invoke).toHaveBeenCalledTimes(4)
  await expect(callMemory(invoke, new AbortController().signal, () => false, () => {})).rejects.toThrow('版本已变化')
  expect(invoke).toHaveBeenCalledTimes(4)
}, 10000)

it('allows only the latest failed generation to retry and resumes from the saved cursor via HTTP', async () => {
  const { id, project, append, execute, store } = isolatedTask()
  append('甲'); append('乙')
  const first = project.queue(id, true)!
  let calls = 0
  await execute(first.id, async (...args) => ++calls === 2 ? result({ items: [{ category: 'decision', text: '错', source_ids: [9999] }] }) : run(...args))
  const view = project.view('fixture-project', 'local-owner')
  expect(view.jobs[0]).toMatchObject({ retryable: true, completed_batches: 1, error: expect.stringContaining('引用缺失') })
  const path = 'projects/fixture-project/memory/retry', body = { job_id: first.id, expected_revision: 0 }
  const headers = { 'idempotency-key': crypto.randomUUID() }
  expect(() => project.retry('fixture-project', body, { ...identity(), actor: 'other' })).toThrow('无权')
  expect((await host!.request('POST', path, { ...body, expected_revision: 1 }, headers)).status).toBe(409)
  const retry = await host!.request('POST', path, body, headers)
  expect(retry.status).toBe(200)
  expect((await host!.request('POST', path, body, headers)).body).toEqual(retry.body)
  expect((await host!.request('POST', path, body, { 'idempotency-key': 'duplicate' })).status).toBe(409)
  const spy = vi.fn(run)
  await execute(retry.body.job.id, spy)
  expect(spy).toHaveBeenCalledTimes(2)
  expect(store.memory.jobs.get(retry.body.job.id)?.state).toBe('completed')
  const children = store.memory.jobs.list(id).filter(j => j.parent_job_id)
  expect(children[2]?.source_ids).toEqual(children[1]?.source_ids)
  expect(project.view('fixture-project', 'local-owner').jobs[1]?.retryable).toBe(false)
})

it('keeps old failures without output unclassified and rejects retries after cancellation', async () => {
  const { id, project, execute, store } = isolatedTask()
  const job = project.queue(id, true)!
  const fail = vi.fn(async () => { throw new Error('401 auth private-marker EOF') })
  await execute(job.id, fail)
  expect(fail).toHaveBeenCalledOnce()
  store.memory.jobs.save({ ...job, state: 'failed', error: '后台记忆抽取或项目合并失败、引用无效或超过容量上限' })
  const view = () => project.view('fixture-project', 'local-owner').jobs[0]!
  expect(view()).toMatchObject({ retryable: true, error: expect.stringContaining('历史记录未保存具体原因') })
  const task = store.cluster.groups.get(id)!
  store.cluster.groups.save({ ...task, stage: 'cancelled' })
  expect(view().retryable).toBe(false)
  expect(() => project.retry('fixture-project', { job_id: job.id, expected_revision: 0 }, identity())).toThrow('状态已变化')
  expect(JSON.stringify(view())).not.toContain('private-marker')
})

it('explicitly extracts a short task, including its recent tail, and writes cited project files', async () => {
  const spy = vi.fn(run); host = clusterHost({ run: spy })
  const id = await create(), memory = host.orchestrator.projectMemory, view = memory.view('fixture-project', 'local-owner')
  expect(host.orchestrator.memory.context(id, 'local-owner').recent).toEqual([])
  expect(view.revision).toBe(1)
  expect(view.files.map(file => file.path)).toEqual(expect.arrayContaining(['MEMORY.md', 'memory_summary.md', 'raw_memories.md']))
  expect(view.files.filter(file => file.path.startsWith('rollout_summaries/'))).toHaveLength(1)
  expect(view.total_bytes).toBeLessThan(PROJECT_MEMORY_LIMITS.total)
  const handbook = memory.file('fixture-project', 'local-owner', 'MEMORY.md').content
  expect(handbook).toContain(`task/${id}#`)
  expect(handbook).toContain('待独立验证')
  expect(readFileSync(join(view.directory, 'MEMORY.md'), 'utf8')).toBe(handbook)
  expect(existsSync(join(view.directory, '.git'))).toBe(false)
  const call = spy.mock.calls.find(call => JSON.parse(call[1]).purpose === 'project_memory_consolidation')!
  expect(call[4]?.agent.skills).toEqual([]); expect(call[4]?.agent.prompts).toEqual([])
  expect(host.engine.taskGroup(id, 'local-owner').grant).toBeUndefined()
  expect(memory.queue(id, true)?.state).toBe('completed')
  expect(memory.view('fixture-project', 'local-owner').revision).toBe(1)
})

it('merges project experience and gives the next master the routing layer without exposing other projects', async () => {
  const spy = vi.fn(run); host = clusterHost({ run: spy })
  const first = await create(), second = await create()
  const text = host.orchestrator.projectMemory.file('fixture-project', 'local-owner', 'MEMORY.md').content
  expect(text.match(/零值必须保留/g)).toHaveLength(1)
  expect(text).toContain(`task/${first}#`); expect(text).toContain(`task/${second}#`)
  const found = host.orchestrator.history.query(second, 'local-owner', { action: 'search_history', query: 'null', offset: 0 })
  expect('memory_matches' in found && found.memory_matches?.[0]?.text).toContain('零值必须保留')
  const planning = spy.mock.calls.filter(call => !JSON.parse(call[1]).purpose)
  expect(JSON.parse(planning.at(-1)![1]).project_memory.summary).toContain('数据处理')
  host.store.cluster.projects.add({ id: 'project-b', name: '乙', owner: 'local-owner', created_at: new Date().toISOString() })
  const other = await create('project-b')
  const prompt = JSON.parse(spy.mock.calls.filter(call => !JSON.parse(call[1]).purpose).at(-1)![1])
  expect(prompt.project_memory).toBeUndefined()
  expect(host.orchestrator.projectMemory.file('project-b', 'local-owner', 'MEMORY.md').content).not.toContain(first)
  expect(() => host!.orchestrator.history.query(other, 'local-owner', { action: 'read_history', task_id: first, source_ids: [1] })).toThrow('当前任务所属项目')
  expect(() => host!.orchestrator.projectMemory.view('fixture-project', 'someone-else')).toThrow('无权')
  expect((await host.request('GET', 'projects/fixture-project/memory/file?path=../../.env.local')).status).toBe(404)
})

it.each(['citation', 'capacity', 'runtime'] as const)('keeps the last project memory and originals after a %s failure', async failure => {
  let fail = false
  host = clusterHost({ run: async (...args) => {
    const input = JSON.parse(args[1])
    if (fail && input.purpose === 'project_memory_consolidation') {
      if (failure === 'runtime') throw new Error('secret value must not appear')
      const source = input.task_memory.items[0].source_ids[0]
      return result({ items: failure === 'citation' ? [{ topic: '伪造', category: 'decision', text: '越权', keywords: ['错'], source_ids: [999999] }]
        : Array.from({ length: 160 }, (_, i) => ({ topic: '容量' + i, category: 'reference', text: '测'.repeat(1800), keywords: ['容量'], source_ids: [source] })) })
    }
    return run(...args)
  } })
  await create()
  const previous = host.orchestrator.projectMemory.file('fixture-project', 'local-owner', 'MEMORY.md')
  fail = true
  const id = await create('fixture-project', '失败后的任务', 'failed')
  expect(host.orchestrator.projectMemory.file('fixture-project', 'local-owner', 'MEMORY.md')).toEqual(previous)
  expect(host.orchestrator.projectMemory.view('fixture-project', 'local-owner').revision).toBe(1)
  expect(host.store.memory.entries.last(id)).toBeGreaterThan(0)
  expect(JSON.stringify(host.store.memory.jobs.list(id))).not.toContain('secret value')
})

it('rejects a late result after the task reopens, without overwriting the saved project memory', async () => {
  let resolve!: (value: Awaited<ReturnType<Reasoner['run']>>) => void, input = '', waiting = false
  host = clusterHost({ run: async (...args) => {
    if (waiting && JSON.parse(args[1]).purpose === 'project_memory_consolidation') {
      input = args[1]
      return new Promise(done => { resolve = done })
    }
    return run(...args)
  } })
  await create()
  waiting = true
  const response = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '下一轮', mode: 'agent' }, { 'idempotency-key': crypto.randomUUID() })
  const id = response.body.task.id
  await vi.waitFor(() => expect(host!.store.cluster.groups.get(id)?.stage).toBe('replied'))
  host.orchestrator.projectMemory.queue(id, true)
  await vi.waitFor(() => expect(input).not.toBe(''))
  const group = host.store.cluster.groups.get(id)!
  host.store.cluster.groups.save({ ...group, stage: 'planning', version: group.version + 1 })
  resolve(await run('orchestrator', input, {}, new AbortController().signal))
  await vi.waitFor(() => expect(host!.store.memory.jobs.list(id).findLast(job => job.kind === 'project')?.state).toBe('cancelled'))
  expect(host.orchestrator.projectMemory.view('fixture-project', 'local-owner').revision).toBe(1)
})

it('loads memory after reopening SQLite and regenerates missing Markdown mirrors without another model call', async () => {
  await create()
  const path = host!.store.path, directory = host!.orchestrator.projectMemory.directory('fixture-project')
  const text = readFileSync(join(directory, 'memory_summary.md'), 'utf8')
  rmSync(join(directory, 'memory_summary.md'))
  const reopened = new Store(path)
  try {
    const memory = new ProjectMemory(reopened, new TaskMemory(reopened), () => { throw new Error('should already be completed') })
    memory.recover()
    expect(memory.view('fixture-project', 'local-owner').revision).toBe(1)
    expect(readFileSync(join(directory, 'memory_summary.md'), 'utf8')).toBe(text)
  } finally { reopened.close() }
})

it('can finish completed task memory while keeping notes closed and supports explicit retry', async () => {
  host = clusterHost({ run }); host.orchestrator.close()
  const detail = host.engine.createTaskGroup({ project_id: 'fixture-project', title: '已完成', goal: '零值保留' }, identity())
  host.store.cluster.groups.save({ ...detail.task, stage: 'completed' })
  const memory = new TaskMemory(host.store), project = new ProjectMemory(host.store, memory, () => {})
  const settings = new ClusterSettings(host.store), config = settings.reasoning(settings.agents()[0]!)
  const job = project.queue(detail.task.id, true)!
  await project.run(job.id, { run: async () => { throw new Error('offline') } }, config, new AbortController().signal)
  expect(host.store.memory.jobs.get(job.id)?.state).toBe('failed')
  expect(() => memory.note(detail.task.id, { expected_version: detail.task.version, text: '不应写入' }, identity())).toThrow('只读')
  const retry = project.queue(detail.task.id, true)!
  await project.run(retry.id, { run }, config, new AbortController().signal)
  expect(host.store.memory.jobs.get(retry.id)?.state).toBe('completed')
  expect(project.view('fixture-project', 'local-owner').revision).toBe(1)
})

it('redacts secrets from derived files and removes the project snapshot and mirrors only on permanent deletion', async () => {
  const secret = 'sk-1234567890abcdefghijklmnopqrstuvwxyz'
  await create('fixture-project', `API_KEY=${secret}`)
  const memory = host!.orchestrator.projectMemory, directory = memory.directory('fixture-project')
  const files = memory.view('fixture-project', 'local-owner').files
  for (const file of files) expect(memory.file('fixture-project', 'local-owner', file.path).content).not.toContain(secret)
  const projects = new TaskProjects(host!.store)
  projects.remove('fixture-project', { expected_version: 1 }, identity())
  expect(existsSync(join(directory, 'MEMORY.md'))).toBe(true)
  projects.purge('fixture-project', { expected_version: 2, confirm_name: '测试项目' }, identity())
  expect(host!.store.get('cluster-project-memory:fixture-project')).toBeUndefined()
  expect(existsSync(join(directory, 'MEMORY.md'))).toBe(false)
})

it('queues completion memory in the same transaction, so rolled-back stage changes never call the model', async () => {
  const spy = vi.fn(run); host = clusterHost({ run: spy })
  const task = host.engine.submitTaskGoal({ project_id: 'fixture-project', goal: '事务检查', mode: 'agent' }, identity()).task
  host.engine.beginTaskPlanning(task.id, task.planning!.id)
  const finish = () => host!.engine.finishTaskPlanning(task.id, task.planning!.id, { title: '事务检查', reply: '保存结果' },
    { role: 'orchestrator', runtime: 'codex_app_server', thread_id: 'transaction', turn_id: 'transaction' })
  expect(() => host!.store.atomic(() => { finish(); throw new Error('rollback') })).toThrow('rollback')
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(spy).not.toHaveBeenCalled()
  expect(host.store.memory.jobs.list(task.id)).toEqual([])
  expect(host.store.db.prepare("SELECT count(*) AS n FROM effect WHERE kind='memory'").get()?.n).toBe(0)
  finish()
  expect(host.store.memory.jobs.list(task.id)).toEqual([])
  host.orchestrator.projectMemory.queue(task.id, true)
  await vi.waitFor(() => expect(host!.store.memory.jobs.list(task.id).find(job => job.kind === 'project')?.state).toBe('completed'))
})

it('preserves completion without independent acceptance in task extraction and project rollouts without broadening worker memory', async () => {
  const memoryRun = vi.fn(run)
  const native = steeringHost('unused', { run: async role => ({
    ...result({ state: 'ready', summary: 'reports/result.csv 已生成，等待独立验收。' }), thread_id: 'worker-' + role,
  }) }, { run: memoryRun })
  try {
    native.store.cluster.projects.add({ id: 'fixture-project', name: '原生项目', owner: 'local-owner', created_at: new Date().toISOString() })
    const detail = native.start(['executor', 'analyst'], false, 'fixture-project')
    await vi.waitFor(() => expect(native.store.cluster.groups.get(detail.task.id)?.stage).toBe('completed'), { timeout: 15000 })
    expect(native.store.memory.jobs.list(detail.task.id)).toEqual([])
    native.orchestrator.projectMemory.queue(detail.task.id, true)
    await vi.waitFor(() => expect(native.store.memory.jobs.list(detail.task.id).find(job => job.kind === 'project')?.state).toBe('completed'))
    const after = native.engine.taskGroup(detail.task.id, 'local-owner')
    expect(after.task.stage).toBe('completed')
    expect(after.delivery!.manifest!.verification).toBe('not_requested')
    expect(after.work_items.every(item => item.outcome === 'completed')).toBe(true)
    expect(after.approvals.some(item => item.stage === 'delivery')).toBe(false)
    const files = native.orchestrator.projectMemory.view('fixture-project', 'local-owner').files
    const rollout = files.find(file => file.path.startsWith('rollout_summaries/'))!
    const content = native.orchestrator.projectMemory.file('fixture-project', 'local-owner', rollout.path).content
    expect(content).toContain('stage: completed')
    expect(content).toContain('verification: not_requested')
    const extraction = memoryRun.mock.calls.find(call => JSON.parse(call[1]).purpose === 'memory_compaction')!
    expect(JSON.parse(extraction[1]).originals.some((entry: any) => entry.kind === 'delivery.status'
      && JSON.parse(entry.content).verification === 'not_requested')).toBe(true)
    const worker = native.orchestrator.memory.forTicket(detail.task.ticket_ids[0]!)
    expect(worker.summaries.some(summary => summary.scope === '@master')).toBe(false)
    expect(worker.recent.every(entry => !entry.scope || entry.scope === detail.task.ticket_ids[0])).toBe(true)
  } finally { await native.close() }
})
