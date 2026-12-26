import { createServer, type Server } from 'node:http'
import { afterEach, expect, it, vi } from 'vitest'
import { auxiliaryService } from '../src/cluster/auxiliary.ts'
import { auxiliaryUsage } from '../src/cluster/auxiliary-usage.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { MEMORY_IDLE_MS, type MemoryJob } from '../src/cluster/memory-model.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { listenForFetch } from './fixtures/http-listener.ts'

// Any accidental call to a native account is a test failure, never a real account operation.
vi.mock('../src/cluster/auxiliary-native.ts', () => ({ auxiliaryNative: vi.fn(async () => { throw new Error('unexpected native call') }) }))
const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
const project = 'fixture-project'
let host: ReturnType<typeof clusterHost>, server: Server
afterEach(async () => {
  await host?.orchestrator.closeAndDrain()
  host?.close()
  server?.closeAllConnections()
  server?.close()
  vi.restoreAllMocks()
})
const extract = (input: any) => ({ items: [{ category: 'constraint', text: '保留零值与 null 的区别，强度单位 MPa，尚未验收。',
  source_ids: [...(input.previous_summary?.items ?? []).flatMap((item: any) => item.source_ids), ...input.originals.map((entry: any) => entry.seq)] }] })
const merge = (input: any) => ({ items: [{ category: 'constraint', topic: '强度规则', text: '零值、null 分开记录，验收未完成。', keywords: ['强度'],
  source_ids: [...new Set([...input.previous_items.flatMap((item: any) => item.source_ids),
    ...input.task_memories.flatMap((part: any) => part.summary.items.flatMap((item: any) => item.source_ids))])] }] })
const valid = (input: any) => input.purpose === 'memory_compaction' ? extract(input) : merge(input)
const taskModel = 'fixture-extract', projectModel = 'fixture-merge'
async function fixture() {
  const master = vi.fn(async (_role: string, text: string) => ({ thread_id: 'master', turn_id: 'legacy', output: valid(JSON.parse(text)) }))
  host = clusterHost({ run: master })
  const { store, engine, orchestrator } = host
  const settings = new ClusterSettings(store)
  const requests: { model: string; input: any; body: any }[] = []
  const mock: { reply: (input: any) => unknown } = { reply: valid }
  server = createServer(async (req, res) => {
    try {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [taskModel, projectModel].map(id => ({ id, context_window: 6144, max_output_tokens: 512 })) }))
        return
      }
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString()), input = JSON.parse(body.messages.at(-1).content)
      requests.push({ model: body.model, input, body })
      const content = JSON.stringify(await mock.reply(input))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 13, completion_tokens: 7 } }))
    } catch { res.writeHead(400).end() }
  })
  const port = await listenForFetch(server)
  settings.saveRuntime('local_api', { expected_version: 0, path: `http://127.0.0.1:${port}/v1`, model: taskModel, api_key_env: '' }, identity())
  const configure = (task: 'default' | 'master' | 'off' = 'default', merge: 'custom' | 'master' | 'off' = 'custom') => {
    const { version, ...current } = settings.auxiliary()
    settings.saveAuxiliary({ ...current, expected_version: version, default_model: { runtime: 'local_api', model: taskModel },
      features: { ...current.features,
        task_memory: { enabled: task !== 'off', source: task === 'master' ? 'master' : 'default', reasoning_effort: '' },
        project_memory: { enabled: merge !== 'off', source: merge === 'master' ? 'master' : 'custom', reasoning_effort: '',
          target: { runtime: 'local_api', model: projectModel } } } }, identity())
  }
  configure()
  const add = (id: string, content: string) => orchestrator.memory.record(id, { scope: '', key: crypto.randomUUID(),
    kind: 'agent.reply', actor: 'orchestrator', trust: 'context', content, thread_id: 'private-thread-handle' })
  const seed = (name = '强度检查') => {
    const task = engine.createTaskGroup({ title: name, goal: '保留零值与 null 的区别', project_id: project }, identity()).task
    store.cluster.groups.save({ ...task, stage: 'completed' })
    add(task.id, '只读取本任务原始材料 RAW-ONLY。强度单位 MPa，独立验收尚未完成。'.repeat(4) + ' password=private-value')
    orchestrator.projectMemory.queue(task.id)
    return task.id
  }
  const state = async (job: MemoryJob, expected: MemoryJob['state']) => {
    await vi.waitFor(() => expect(store.memory.jobs.get(job.id)).toMatchObject({ state: expected }), { timeout: 5000 })
  }
  const view = () => orchestrator.projectMemory.view(project, 'local-owner')
  const archive = (id: string) => orchestrator.projectMemory.queue(id, true)!
  const quota = () => store.set('cluster-memory-quota:codex', { runtimes: ['codex_app_server'], limits: [{ remaining_percent: 3 }] })
  return { master, requests, mock, settings, configure, seed, add, state, view, archive, quota, orchestrator, store }
}

it('runs extraction and merge through separate models on one endpoint, independent of unrelated master quota', async () => {
  const { seed, quota, requests, state, master, store, orchestrator, view } = await fixture()
  const id = seed()
  quota()
  orchestrator.maintainMemory()
  expect(store.memory.jobs.list()).toHaveLength(0)
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + MEMORY_IDLE_MS + 1000)
  orchestrator.maintainMemory()
  await state(store.memory.jobs.list().find(job => job.archive)!, 'completed')
  expect(requests.map(call => call.model)).toEqual([taskModel, projectModel])
  for (const { body } of requests) {
    expect(body.tools).toBeUndefined()
    expect(body.messages.map((message: any) => message.role)).toEqual(['system', 'user'])
    expect(JSON.stringify(body)).not.toMatch(/private-thread-handle|private-value|agent_md|execution_grant|task_group_id|native_history|thread_id|role_instructions/)
  }
  expect(JSON.stringify(requests[0]!.input)).toContain('RAW-ONLY')
  expect(JSON.stringify(requests[1]!.input)).not.toContain('RAW-ONLY')
  expect(requests[1]!.input.task_memories).toHaveLength(1)
  expect(store.memory.summaries.latest(id, '@master')).toMatchObject({ auxiliary: true, runtime: 'local_api', model: taskModel, thread_id: '' })
  expect(store.get('cluster-project-memory:' + project)).toMatchObject({ runtime: 'local_api', model: projectModel })
  expect(view().revision).toBe(1)
  expect(store.memory.entries.list(id).some(entry => entry.content.includes('private-value'))).toBe(true)
  expect(auxiliaryUsage(store)).toEqual(expect.arrayContaining([taskModel, projectModel].map(model =>
    expect.objectContaining({ model, calls: 1, successes: 1, input_tokens: 13, output_tokens: 7, cached_input_tokens: null }))))
  expect(master).not.toHaveBeenCalled()
  orchestrator.maintainMemory()
  expect(store.memory.jobs.list().filter(job => job.archive)).toHaveLength(1)
})

it('respects master quota only for the pending stage and reuses extracted summaries on resume', async () => {
  const { seed, quota, requests, state, store, configure, orchestrator } = await fixture()
  const id = seed(), now = Date.now() + MEMORY_IDLE_MS + 1000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  quota()
  configure('master')
  orchestrator.maintainMemory()
  expect(store.memory.jobs.list()).toHaveLength(0)
  configure('default', 'master')
  orchestrator.maintainMemory()
  const job = store.memory.jobs.list(id).find(job => job.archive)!
  await vi.waitFor(() => expect(store.memory.summaries.latest(id, '@master')).toMatchObject({ model: taskModel }))
  await state(job, 'queued')
  expect(requests.map(r => r.model)).toEqual([taskModel])
  configure('master', 'custom')
  clock.mockReturnValue(now + 3000)
  orchestrator.maintainMemory()
  await state(job, 'completed')
  expect(requests.map(r => r.model)).toEqual([taskModel, projectModel])
})

it.each(['foreign citation', 'bad structure', 'missing source'])('rejects %s and keeps the original and last valid summary', async failure => {
  const { seed, mock, add, archive, state, store, view } = await fixture()
  const id = seed()
  await state(archive(id), 'completed')
  const previous = store.memory.summaries.latest(id, '@master')
  const latest = add(id, '待核实的追加证据')[0]!
  mock.reply = input => {
    const output = extract(input)
    if (failure === 'foreign citation') output.items[0]!.source_ids.push(99999999)
    if (failure === 'missing source') output.items[0]!.source_ids.pop()
    if (failure === 'bad structure') return { ...output, approvals: ['approve'] }
    return output
  }
  await state(archive(id), 'failed')
  expect(store.memory.summaries.latest(id, '@master')).toEqual(previous)
  expect(store.memory.entries.get(latest.seq)).toEqual(latest)
  expect(view().revision).toBe(1)
  expect(auxiliaryUsage(store).find(r => r.feature === 'task_memory')).toMatchObject({ calls: 2, failures: 1 })
})

it('rejects a broken merge without partial publication and retries the merge without re-extracting', async () => {
  const { seed, add, mock, requests, state, view, archive, store, orchestrator } = await fixture()
  const id = seed()
  await state(archive(id), 'completed')
  const snapshot = store.get('cluster-project-memory:' + project)
  add(id, '新证据')
  mock.reply = input => input.originals ? valid(input) : { items: [{ ...merge(input).items[0], source_ids: [999999] }] }
  const job = archive(id)
  await state(job, 'failed')
  expect(store.get('cluster-project-memory:' + project)).toEqual(snapshot)
  expect(view().jobs.find(j => j.id === job.id)?.retryable).toBe(true)
  mock.reply = valid
  const retry = orchestrator.projectMemory.retry(project, { job_id: job.id, expected_revision: 1 }, identity())
  await state(retry, 'completed')
  expect(requests.map(r => r.model)).toEqual([taskModel, projectModel, taskModel, projectModel, projectModel])
  expect(view().revision).toBe(2)
})

it('does not dispatch a second extraction after an invalid manual compact in the same HTTP action', async () => {
  const { seed, mock, requests, state, store, view, orchestrator } = await fixture()
  const id = seed()
  mock.reply = () => ({ approvals: ['approve'] })
  const response = await host.request('POST', 'task-groups/' + id + '/memory/compact',
    { expected_version: store.cluster.groups.get(id)!.version }, { 'idempotency-key': crypto.randomUUID() })
  expect(response.status).toBe(200)
  const job = store.memory.jobs.list(id).find(row => row.archive)!
  await state(job, 'failed')
  expect(view().jobs[0]!.retryable).toBe(true)
  expect(requests).toHaveLength(1)
  expect(store.memory.summaries.latest(id, '@master')).toBeUndefined()
  mock.reply = valid
  await state(orchestrator.projectMemory.retry(project, { job_id: job.id, expected_revision: 0 }, identity()), 'completed')
  expect(requests.map(row => row.model)).toEqual([taskModel, taskModel, projectModel])
})

it('reserves reported output capacity, splits input, and fails a single oversized source without sending or advancing it', async () => {
  const { settings, seed, add, requests, state, store, archive } = await fixture()
  expect((await settings.runtimeCatalog('local_api', true)).status).toBe('available')
  const id = seed()
  add(id, '实'.repeat(2000))
  add(id, '测'.repeat(2000))
  await state(archive(id), 'completed')
  expect(requests.filter(r => r.model === taskModel).length).toBeGreaterThan(1)
  expect(requests.every(r => r.body.max_tokens === 512)).toBe(true)
  const previous = store.memory.summaries.latest(id, '@master')
  const count = requests.length
  add(id, '整'.repeat(12000))
  const tooLarge = archive(id)
  await state(tooLarge, 'failed')
  expect(store.memory.jobs.get(tooLarge.id)?.error).toContain('可用容量')
  expect(requests).toHaveLength(count)
  expect(store.memory.summaries.latest(id, '@master')).toEqual(previous)
})

it('retains old project constraints when the new batch omits their citations', async () => {
  const { seed, state, archive, mock, store } = await fixture()
  const first = seed('约束来源')
  await state(archive(first), 'completed')
  const previous = store.get<any>('cluster-project-memory:' + project).items[0]
  mock.reply = input => input.originals ? extract(input) : { items: [{ topic: '新证据', category: 'reference',
    text: '另一个任务的记录', keywords: ['记录'], source_ids: input.task_memories[0].summary.items[0].source_ids }] }
  await state(archive(seed('新来源')), 'completed')
  const current = store.get<any>('cluster-project-memory:' + project)
  expect(current.items).toContainEqual(previous)
  expect(current.items).toHaveLength(2)
})

it('cannot overwrite a newer project revision even with a valid model result', async () => {
  const { seed, add, archive, mock, state, store } = await fixture()
  const id = seed()
  await state(archive(id), 'completed')
  const key = 'cluster-project-memory:' + project, newer = { ...store.get<any>(key), revision: 2 }
  add(id, '另一版项目约束')
  mock.reply = input => {
    if (input.task_memories) store.set(key, newer)
    return valid(input)
  }
  await state(archive(id), 'failed')
  expect(store.get(key)).toEqual(newer)
})

it('splits limited input windows without dropping any source and sends only changed summary segments on the next merge', async () => {
  const { seed, add, archive, state, requests, settings, store, orchestrator } = await fixture()
  const service = auxiliaryService(store, settings), fits = service.fits.bind(service)
  vi.spyOn(service, 'fits').mockImplementation((route, options) => {
    const input = JSON.parse(options.input)
    return fits(route, options) && (input.originals ? input.originals.length === 1 && !input.previous_summary : input.task_memories.length === 1)
  })
  const id = seed()
  add(id, '另一条证据')
  await state(archive(id), 'completed')
  const refs = () => orchestrator.memory.context(id, 'local-owner').summaries.flatMap(row => row.items.flatMap(item => item.source_ids))
  expect(refs()).toEqual(store.memory.entries.list(id).map(entry => entry.seq))
  expect(requests.filter(r => r.model === projectModel)).toHaveLength(refs().length)
  const count = requests.length
  add(id, '新的强度记录')
  await state(archive(id), 'completed')
  expect(requests.slice(count).map(r => r.model)).toEqual([taskModel, projectModel])
  expect(refs()).toEqual(store.memory.entries.list(id).map(entry => entry.seq))
})

it.each(['both', 'task', 'project'] as const)('restores the original path with %s routing disabled', async off => {
  const { seed, archive, state, master, configure, requests } = await fixture()
  configure(off === 'project' ? 'default' : 'off', off === 'task' ? 'custom' : 'off')
  await state(archive(seed()), 'completed')
  expect(master.mock.calls.map(call => JSON.parse(call[1]).purpose)).toEqual(off === 'both' ? ['memory_compaction', 'project_memory_consolidation']
    : [off === 'task' ? 'memory_compaction' : 'project_memory_consolidation'])
  expect(requests.map(row => row.model)).toEqual(off === 'both' ? [] : [off === 'task' ? projectModel : taskModel])
})
