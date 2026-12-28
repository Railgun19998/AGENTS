/** Independent black-box checks, isolated Store, scheduler and model transport. */
import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { clusterHost } from './fixtures/cluster.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { MeetingPlanSchema } from '../src/cluster/schema.ts'
import { extendHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
import { formattedRun } from '../src/executor/adapters/output-format.ts'

const build = { id: 's1', role: 'executor', agent_id: 'executor', title: '读取数据', acceptance: '工作完成',
  depends_on: [], references: [], reuse_artifact_ids: [], input_files: [], output_files: [], write_paths: [],
  exclusive_resources: ['db:课程_2.0', 'device:android-emulator', 'port:65535'] }
const plan = { title: '测试', goal: '验证', constraints: [], deliverables: ['数据'],
  approach: '独立核对', steps: [build],
  execution: { runtime: 'agent_profiles', working_directory: process.cwd(), tools: ['native-read-only'],
    network_access: false, external_data: '无', max_workers: 3 } }

it('requires declared locks even when the first malformed draft omitted a host envelope', async () => {
  const wire = extendHostEnvelope(z.toJSONSchema(MeetingPlanSchema), []).schema
  const invoke = vi.fn(async () => ({ thread_id: 'first', turn_id: 'turn', output: { ...plan, title: 1 } }))
  const repair = vi.fn(async () => ({ thread_id: 'fix', turn_id: 'fix', output: {
    response: { ...plan, steps: [{ ...build, exclusive_resources: [] }] },
  } }))
  await expect(formattedRun(wire, new AbortController().signal, 3000, undefined, undefined, invoke, repair)).rejects.toThrow()
  expect(invoke).toHaveBeenCalledOnce()
  expect(repair).toHaveBeenCalledTimes(2)
})

it.each([[], ['device:android-emulator'], ['db:课程_2.0', 'device:another', 'port:65535'], build.exclusive_resources].map(locks => ({ locks })))(
  'keeps valid locks through the separate business correction after a network-scope failure ($locks)', async ({ locks }) => {
    const run = vi.fn(async (_role: string, raw: string) => {
      const correcting = JSON.parse(raw).purpose === 'plan_correction'
      return { thread_id: 'fixture', turn_id: crypto.randomUUID(), output: {
        ...plan, execution: { ...plan.execution, network_access: !correcting },
        steps: correcting ? [{ ...build, exclusive_resources: locks }] : [build],
      } }
    })
    const host = clusterHost({ run })
    try {
      host.store.cluster.projects.save({ ...host.store.cluster.projects.get('fixture-project')!, working_directory: process.cwd() })
      const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', mode: 'plan', goal: '仅测试', network_access: false }, {
        'idempotency-key': crypto.randomUUID(),
      })
      const id = created.body.task.id as string
      await vi.waitFor(() => expect(['completed', 'failed']).toContain(host.store.cluster.groups.get(id)?.planning?.state), { timeout: 4000 })
      expect(run).toHaveBeenCalledTimes(2)
      expect(JSON.parse(run.mock.calls[1]![1]).validation_error).toContain('network_access')
      const current = host.engine.taskGroup(id, 'local-owner')
      expect(current.grant).toBeUndefined()
      expect(current.work_items).toEqual([])
      if (locks === build.exclusive_resources) expect(current.plan?.steps[0]?.exclusive_resources).toEqual(locks)
      else expect(current.plan).toBeUndefined()
    } finally { host.close() }
  })

it('keeps six device locks and two document builders through approval and preflight of a 19-step plan', async () => {
  const run = vi.fn(async () => { throw new Error('No model call expected before the queue starts') })
  const h = deliveryHost({ run })
  try {
    const steps = Array.from({ length: 19 }, (_, i) => {
      const role = i === 7 || i === 17 ? 'document_builder' : 'executor'
      return { ...build, id: 's' + (i + 1), title: '工作项 ' + (i + 1), role, agent_id: role,
        depends_on: i ? ['s' + i] : [], exclusive_resources: i % 3 === 1 ? ['device:android-emulator'] : [] }
    })
    const approved = h.prepare(steps, undefined, ['native-read-only'], 6)
    expect(approved.plan?.steps.map(s => s.exclusive_resources ?? [])).toEqual(steps.map(s => s.exclusive_resources))
    expect(approved.envelope?.bindings?.filter(b => b.configuration.agent.id === 'document_builder').map(b => b.step_id))
      .toEqual(['s8', 's18'])
    expect(approved.grant).toBeDefined()
    expect(approved.work_items).toHaveLength(19)
    expect(run).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it('honours 8 global slots, 3 occupied elsewhere, 6 approved and a cut to 2 with inter-task resource locks', async () => {
  const holders = Promise.withResolvers<void>(), first = Promise.withResolvers<void>(), rest = Promise.withResolvers<void>()
  const started: string[] = [], running = new Set<string>()
  const h = deliveryHost({ async run(_role, raw) {
    const id: string = JSON.parse(raw).work_item.id
    running.add(id)
    started.push(id)
    await (id.startsWith('hold') ? holders : started.length <= 8 ? first : rest).promise
    running.delete(id)
    return { thread_id: id, turn_id: id + '-1', output: { state: 'ready', summary: id } }
  } })
  const step = (id: string, key?: string, path = id + '.txt') =>
    ({ ...build, id, title: id, exclusive_resources: key ? [key] : [], write_paths: [path] })
  const wait = (n: number) => vi.waitFor(() => expect(running.size).toBe(n), { timeout: 6000 })
  try {
    const locks = build.exclusive_resources
    h.prepare(locks.map((key, i) => step('hold' + i, key)), undefined, ['native'], 3)
    h.effects.start()
    await wait(3)
    const workers = h.prepare([...locks.map((key, i) => step('lock' + i, key)), step('file', undefined, 'hold0.txt'),
      ...Array.from({ length: 6 }, (_, i) => step('free' + i))], undefined, ['native'], 6)
    await wait(8)
    expect(started.slice(3)).toEqual(['free0', 'free1', 'free2', 'free3', 'free4'])
    const view = () => h.engine.taskGroup(workers.task.id, 'local-owner')
    expect(view().work_items.filter(row => row.file_wait)).toHaveLength(4)
    h.settings.saveCollaboration({ ...h.settings.collaboration(), task_workers: 2 }, deliveryIdentity())
    holders.resolve()
    await vi.waitFor(() => expect(view().concurrency?.global_remaining).toBe(3), { timeout: 6000 })
    expect(started).toHaveLength(8)
    expect(running.size).toBe(5)
    first.resolve()
    await vi.waitFor(() => expect(started).toHaveLength(10), { timeout: 6000 })
    expect(running.size).toBe(2)
    expect(view().envelope?.max_workers).toBe(6)
    rest.resolve()
    await h.effects.idle()
    expect(started).toHaveLength(13)
    expect(new Set(started).size).toBe(13)
  } finally { holders.resolve(); first.resolve(); rest.resolve(); await h.close() }
}, 25000)

it('does not attribute a late answer to a second question to the same active member', async () => {
  const gate = Promise.withResolvers<void>()
  const handles = new Map<string, ReasoningConfiguration>(), prompts: string[] = [], notes: string[] = []
  const h = deliveryHost({ supportsSteering: true,
    capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false },
    async run(_role, input, _schema, _signal, config, session, observe) {
      const id = String(JSON.parse(input).work_item.id), thread_id = 'thread-' + id, turn_id = 'turn-' + id
      session!.event('session.started', { thread_id })
      session!.event('session.turn', { thread_id, turn_id })
      observe?.({ thread_id, turn_id, async steer(text) {
        if (id === 'A') notes.push(text)
        else prompts.push(text)
        return { state: 'delivered', code: 'runtime_accepted', message: '已收到' }
      } })
      handles.set(id, config!)
      await gate.promise
      return { thread_id, turn_id, output: { state: 'ready', summary: id } }
    } })
  const real = Date.now
  let offset = 0
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + offset)
  try {
    const save = (wait_seconds: number) => h.settings.saveCollaboration({ ...h.settings.collaboration(), wait_seconds }, deliveryIdentity())
    save(15)
    const group = h.prepare(['A', 'B'].map(id => ({ id, title: id, role: 'executor', acceptance: id, write_paths: [], depends_on: [] })), undefined, ['native'], 2)
    h.effects.start()
    await vi.waitFor(() => expect(handles.size).toBe(2), { timeout: 5000 })
    const say = (id: string, text: string, receipt: string = crypto.randomUUID()) => handles.get(id)!.on_peer_text!(text, 'thread-' + id, receipt)
    expect(say('A', '@B 检查范围？')).toBe(true)
    await vi.waitFor(() => expect(prompts.length).toBe(1))
    const receipt = crypto.randomUUID()
    expect(say('B', '@A 只检查客户端。', receipt)).toBe(true)
    await vi.waitFor(() => expect(notes[0]).toContain('只检查客户端。'))
    expect(say('A', '@B 旧接口名称？')).toBe(true)
    await vi.waitFor(() => expect(prompts.length).toBe(2))
    say('B', '@A 只检查客户端。', receipt)
    await new Promise(resolve => setImmediate(resolve))
    expect(notes).toHaveLength(1)
    offset = 16000
    save(16)
    await vi.waitFor(() => expect(notes[1]).toContain('超时'))
    expect(say('A', '@B 本次状态？')).toBe(true)
    await vi.waitFor(() => expect(prompts.length).toBe(3))
    const address = prompts[2]!.match(/@A~[a-f0-9-]+/)?.[0]
    expect(address).toBeDefined()
    say('B', '@A 旧接口名称为旧版。')
    expect(say('B', address + ' 新版已完成。')).toBe(true)
    await vi.waitFor(() => expect(notes.join('')).toContain('新版已完成。'))
    const replies = h.store.cluster.events.list(0, group.task.id, 1000).filter(e => e.type === 'collaboration.peer_reply')
    expect(replies.map(e => e.data.text)).toEqual(['只检查客户端。', '新版已完成。'])
    expect(notes.join('')).not.toContain('旧接口名称为旧版。')
  } finally { clock.mockRestore(); gate.resolve(); await h.close() }
}, 12000)
