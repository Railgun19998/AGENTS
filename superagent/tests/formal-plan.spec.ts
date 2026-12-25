import { afterEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { codexChatSchema } from '../src/executor/adapters/codex-chat-schema.ts'
import { OutputFormat } from '../src/executor/adapters/output-format.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { contextPlan, formalPlan, executionTeam } from '../src/cluster/formal-plan.ts'
import { FormalOutputSchema, GeneratedPlanSchema, MeetingPlanSchema, PlanSchema } from '../src/cluster/schema.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'

const build = { id: 'make', role: 'executor', agent_id: 'executor', title: '增加导出按钮', acceptance: '输出示例 CSV',
  depends_on: [], references: [], reuse_artifact_ids: [], input_files: [], output_files: ['ui/export.ts'], write_paths: ['ui'] }
const review = { ...build, id: 'check', role: 'verifier', agent_id: 'verifier', title: '独立验收', acceptance: '导出内容一致且源数据未变',
  depends_on: [build.id], input_files: [{ path: 'ui/export.ts', from_step: build.id }], output_files: [], write_paths: ['checks/evidence.md'] }
const execution = { runtime: 'agent_profiles', working_directory: process.cwd(), tools: ['native'], network_access: false,
  external_data: '不使用外部资料', max_workers: 1 }
const plan = { title: '导出', goal: '实现导出按钮', constraints: ['禁止改动原始数据'], deliverables: ['可用的 CSV 导出按钮'],
  approach: '复用已有表格序列化逻辑', steps: [build, review], execution }
let host: ReturnType<typeof clusterHost> | undefined
afterEach(() => { host?.close(); host = undefined })
const result = (output: unknown) => ({ thread_id: 'schema-master', turn_id: crypto.randomUUID(), output })

const offline = { id: 'offline', outcome: '断网提交后重启仍可核对分数' }
const live = { id: 'live', outcome: '真实服务仅生成一次记录', required_environment: 'real' as const,
  defer: { condition: '补齐测试授权并核对原始请求', owner: 'verifier', due_step: 'ship' } }
const gate = { ...review, acceptance_items: [offline, live] }
const after = { ...build, id: 'after', depends_on: [review.id], output_files: [], write_paths: [] }
const ship = { ...after, id: 'ship', depends_on: [after.id], requires_acceptance: ['live'] }
const staged = { ...plan, steps: [build, gate, after, ship] }

it('A5 keeps necessary, deferred and dependent checks in both planning routes and the approved snapshot', () => {
  for (const schema of [MeetingPlanSchema, FormalOutputSchema, GeneratedPlanSchema])
    expect(schema.parse(staged)).toEqual(staged)
  const wire = z.toJSONSchema(MeetingPlanSchema)
  const properties = codexChatSchema(wire).properties.steps.items
  expect(properties.required).toEqual(Object.keys(properties.properties))
  const raw = { ...staged, steps: [{ ...build, requires_acceptance: null, acceptance_items: null },
    { ...gate, acceptance_items: [{ ...offline, required_environment: null, defer: null }, live] }, after, ship] }
  expect(new OutputFormat(wire).read(raw)).toEqual(staged)
  host = clusterHost()
  const owner = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  const task = host.engine.createTaskGroup({ title: '阶段验收', goal: plan.goal }, owner()).task
  const saved = host.engine.saveTaskPlan(task.id, { expected_version: task.version, steps: staged.steps }, owner())
  const approved = host.engine.approveTaskStage(task.id, { expected_version: saved.task.version, stage: 'plan',
    target_hash: saved.plan!.hash, decision: 'approve' }, owner())
  expect(approved.plan?.steps).toEqual(staged.steps)
  expect(approved.approvals[0]?.target_hash).toBe(saved.plan!.hash)
})

it.each([
  [{ ...build, acceptance_items: [offline] }, review],
  [build, { ...gate, role: 'verifier-copy' }, after, ship],
  [build, { ...gate, acceptance_items: [live] }, after, ship],
  [build, { ...gate, acceptance_items: [offline, offline] }],
  [build, gate, { ...review, id: 'another', acceptance_items: [offline] }, after, ship],
  [build, gate, after],
  [build, { ...gate, acceptance_items: [offline, { ...live, defer: { ...live.defer, due_step: 'make' } }] }, after, ship],
  [build, { ...gate, acceptance_items: [offline, { ...live, defer: { ...live.defer, owner: 'not-in-plan' } }] }, after, ship],
  [build, { ...gate, acceptance_items: [offline, { ...live, defer: { ...live.defer, condition: ' ' } }] }, after, ship],
  [build, gate, { ...after, depends_on: [build.id] }, ship],
  [build, gate, after, { ...ship, requires_acceptance: ['missing'] }],
  [build, gate, after, { ...ship, requires_acceptance: ['live', 'live'] }],
  [build, gate, after, ship, { ...after, id: 'sibling', depends_on: [build.id], requires_acceptance: ['live'] }],
])('A5 rejects false deferrals and invalid dependency targets (%#)', (...steps) => {
  for (const schema of [GeneratedPlanSchema, MeetingPlanSchema, FormalOutputSchema])
    expect(schema.safeParse({ ...plan, steps }).success).toBe(false)
  expect(PlanSchema.safeParse({ expected_version: 1, steps }).success).toBe(false)
})

it('requires a complete structured meeting plan, with a backward-compatible ordinary plan reader', () => {
  expect(MeetingPlanSchema.parse(plan)).toEqual(plan)
  expect(MeetingPlanSchema.shape).not.toHaveProperty('blocks')
  expect(FormalOutputSchema.shape).toHaveProperty('blocks')
  for (const field of ['execution', 'goal', 'constraints', 'deliverables', 'approach'])
    expect(MeetingPlanSchema.safeParse({ ...plan, [field]: undefined }).success).toBe(false)
  expect(MeetingPlanSchema.safeParse({ ...plan, steps: [{ ...build, agent_id: undefined }] }).success).toBe(false)
  expect(GeneratedPlanSchema.safeParse({ title: plan.title, steps: [build] }).success).toBe(true)
  expect(PlanSchema.safeParse({ expected_version: 1, steps: [build] }).success).toBe(true)
})

it.each([
  { execution: { ...execution, tools: ['native-read-only'] } },
  { steps: [{ ...build, write_paths: ['uil'] }, review] },
  { steps: [{ ...build, output_files: [] }, review] },
  { steps: [build, { ...review, write_paths: ['UI\\export.ts'] }] },
  { steps: [build, { ...review, input_files: [], write_paths: ['./UI/'] }] },
  { steps: [build, { ...review, depends_on: ['make', 'make'] }] },
  { steps: [build, { ...review, depends_on: [] }] },
  { steps: [{ ...build, write_paths: ['../ui'] }, review] },
  { steps: [{ ...build, output_files: ['ui/.git/config'] }, review] },
  { approvals: ['not a model decision'] },
])('rejects contradictory formal steps and permissions before either route can submit them (%#)', changes => {
  for (const schema of [GeneratedPlanSchema, MeetingPlanSchema])
    expect(schema.safeParse({ ...plan, ...changes }).success).toBe(false)
})

it('projects only execution members and binds legacy unambiguous identities without admitting unread references', () => {
  host = clusterHost()
  const settings = new ClusterSettings(host.store)
  const omitted = { ...execution, network_access: undefined }
  for (const schema of [FormalOutputSchema, MeetingPlanSchema])
    expect(schema.safeParse({ ...plan, execution: omitted }).success).toBe(false)
  expect(() => formalPlan({ ...plan, execution: omitted }, settings, new Set())).toThrow('明确填写')
  expect(formalPlan({ title: plan.title, steps: plan.steps, execution: omitted }, settings, new Set()).execution?.network_access).toBe(true)
  const team = executionTeam(settings)
  expect(team.some(agent => ['orchestrator', 'planner'].includes(agent.id))).toBe(false)
  expect(team.find(agent => agent.id === 'executor')).toEqual({ id: 'executor', role: 'executor', name: expect.any(String),
    description: expect.any(String), runtime: expect.any(String), model: expect.any(String), skills: expect.any(Array) })
  expect(formalPlan({ ...plan, steps: [{ ...build, agent_id: undefined }] }, settings, new Set(), process.cwd()).steps[0]?.agent_id).toBe('executor')
  expect(() => formalPlan({ ...plan, steps: [{ ...build, agent_id: 'planner' }] }, settings, new Set())).toThrow('唯一')
  expect(() => formalPlan({ ...plan, steps: [{ ...build, references: [{ source_ids: [4], text: '历史', source_task_id: 'old' }] }] },
    settings, new Set())).toThrow('尚未读取')
})

it.each(['valid', 'agent', 'network', 'rejected'] as const)('ordinary planning with offline project and %s output uses at most one tool-free correction', async scenario => {
  const run = vi.fn<Reasoner['run']>(async (_role, raw, _schema, _signal, _config, session) => {
    const input = JSON.parse(raw)
    expect(input.network_access).toBe(false)
    expect(input.planning_web_capability).toBeUndefined()
    if (input.purpose === 'plan_correction') {
      expect(session).toBeUndefined()
      expect(input.validation_error).toContain(scenario === 'network' ? '联网' : '唯一')
      expect(input.rejected_plan.title).toBe('被退回的计划')
      if (scenario !== 'rejected') return result(plan)
    } else {
      expect(session).toMatchObject({ read_only: true, network_access: false })
      expect(input.execution_instruction).toContain('禁止联网')
      expect(input.available_agents.map((agent: { id: string }) => agent.id)).not.toContain('planner')
    }
    if (scenario === 'valid') return result(plan)
    const bad = scenario === 'network' ? { execution: { ...execution, network_access: true } } : { steps: [{ ...build, agent_id: 'planner' }] }
    return result({ ...plan, title: '被退回的计划', ...bad })
  })
  host = clusterHost({ run })
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get('fixture-project')!, working_directory: process.cwd() })
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', mode: 'plan',
    goal: '实现导出按钮，保护原始数据', network_access: false }, { 'idempotency-key': crypto.randomUUID() })
  expect(created.status).toBe(200)
  const id = created.body.task.id as string
  await vi.waitFor(() => expect(['completed', 'failed']).toContain(host!.store.cluster.groups.get(id)?.planning?.state))
  const detail = host.engine.taskGroup(id, 'local-owner')
  expect(run).toHaveBeenCalledTimes(scenario === 'valid' ? 1 : 2)
  expect(detail.grant).toBeUndefined()
  expect(detail.approvals).toEqual([])
  expect(detail.work_items).toEqual([])
  expect(host.store.keys('meeting:')).toEqual([])
  expect(host.store.cluster.plans.count(id)).toBe(scenario === 'rejected' ? 0 : 1)
  const outputs = host.store.memory.entries.list(id, '@master').filter(entry => entry.kind === 'model.output')
  expect(outputs).toHaveLength(scenario === 'rejected' ? 0 : 1)
  expect(JSON.stringify(outputs)).not.toContain('被退回的计划')
  if (scenario === 'rejected') {
    expect(detail.task.planning?.error).toContain('修正一次后仍未通过')
    expect(detail.envelope).toBeUndefined()
  } else {
    expect(detail.task.stage).toBe('awaiting_plan_approval')
    expect(detail.plan).toMatchObject({ goal: plan.goal, constraints: plan.constraints, deliverables: plan.deliverables,
      approach: plan.approach, steps: plan.steps })
    expect(detail.envelope).toMatchObject(execution)
  }
})

it.each([true, false])('replanning carries prior business constraints only when the whole plan is newer than the memory boundary (%s)', async visible => {
  const constraints = Array.from({ length: 64 }, (_, index) => '项目约束 ' + index)
  const prior = { ...plan, constraints }
  const run = vi.fn<Reasoner['run']>()
    .mockResolvedValueOnce(result(prior))
    .mockResolvedValueOnce(result({ ...plan, constraints, execution: { ...execution, network_access: true } }))
    .mockResolvedValueOnce(result(plan))
  host = clusterHost({ run })
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get('fixture-project')!, working_directory: process.cwd() })
  const headers = () => ({ 'idempotency-key': crypto.randomUUID() })
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', mode: 'plan',
    goal: '添加功能，保护原始文件', network_access: false }, headers())
  const id = created.body.task.id as string
  const settled = () => vi.waitFor(() => expect(host!.store.cluster.groups.get(id)?.stage).toBe('awaiting_plan_approval'))
  await settled()
  const task = host.store.cluster.groups.get(id)!
  const entry = host.store.memory.entries.find!(id, 'plan:' + task.plan_id + ':0')!
  task.memory_boundary = visible ? entry.seq - 1 : entry.seq
  host.store.cluster.groups.save(task)
  expect(contextPlan(host.store, task)?.id).toBe(visible ? task.plan_id : undefined)
  const revised = await host.request('POST', `task-groups/${id}/plan-requests`, { expected_version: task.version, feedback: '补充复验' }, headers())
  expect(revised.status).toBe(200)
  await settled()
  expect(run).toHaveBeenCalledTimes(3)
  const inputs = run.mock.calls.slice(1).map(call => JSON.parse(call[1]))
  expect(inputs[0].previous_plan).toEqual(visible ? plan.steps : [])
  for (const input of inputs) {
    expect(input.previous_goal).toBe(visible ? plan.goal : undefined)
    expect(input.previous_constraints).toEqual(visible ? constraints : undefined)
    expect(input.previous_deliverables).toEqual(visible ? plan.deliverables : undefined)
    expect(input.previous_approach).toBe(visible ? plan.approach : undefined)
  }
  expect(inputs[1].rejected_plan.constraints).toEqual(constraints)
})
