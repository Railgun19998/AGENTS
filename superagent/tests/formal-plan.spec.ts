import { afterEach, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { z } from 'zod'
import * as environment from '../src/executor/adapters/environment-process.ts'
import * as rules from '../src/executor/adapters/agy-rule-cache.ts'
import { taskSteering } from '../src/cluster/steering.ts'
import { codexChatSchema } from '../src/executor/adapters/codex-chat-schema.ts'
import { OutputFormat } from '../src/executor/adapters/output-format.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { contextPlan, formalPlan, executionTeam } from '../src/cluster/formal-plan.ts'
import { correctionProblem, isPlanCorrectionError, parsePlanInput } from '../src/cluster/plan-correction.ts'
import { ClusterError } from '../src/cluster/model.ts'
import { planningError } from '../src/cluster/planning-error.ts'
import { FormalOutputSchema, GeneratedPlanSchema, MeetingPlanSchema, PlanSchema, RevisionOutputSchema } from '../src/cluster/schema.ts'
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
    expect(schema.parse({ ...plan, execution: omitted }).execution.network_access).toBe(true)
  expect(formalPlan({ ...plan, execution: omitted }, settings, new Set()).execution?.network_access).toBe(true)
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

it('distinguishes verifier output collisions from protected writes and keeps unrelated validation errors', () => {
  const duplicate = { ...review, output_files: review.write_paths }
  const steps = [build, duplicate, { ...review, id: 'root', write_paths: ['.'] },
    { ...duplicate, id: 'mixed', output_files: ['checks/mixed.md'], write_paths: ['checks/mixed.md', './UI/'] },
    { ...review, id: 'other', write_paths: ['..'] }]
  for (const schema of [GeneratedPlanSchema, FormalOutputSchema, MeetingPlanSchema]) {
    const error = schema.safeParse({ ...plan, steps }).error!
    const { reason } = planningError(error, 'output')
    const facts = correctionProblem(error, [])
    expect(reason).toContain('本步骤声明的输出重叠')
    expect(reason).toContain('整个项目目录')
    expect(reason).toContain('不能声明写入被验收成果')
    expect(reason).toContain('项目内安全相对路径')
    for (const id of ['check', 'root', 'mixed', 'other']) expect(facts.split(id)).toHaveLength(2)
    expect(facts).toContain('write_paths[0] 与本步 output_files[0] 指向同一路径')
    expect(facts).toContain('write_paths[1] 覆盖 make.output_files[0]')
    expect(facts).toContain('write_paths[1] 覆盖 本步 input_files[0]')
    expect(facts).toContain('项目内安全相对路径')
    expect(facts).not.toMatch(/checks\/mixed.md|仅将明确|请修正|排除验收输入|未保存计划|制作步骤/)
  }
})

it('keeps read-only and historical verification separate from ordinary production by a verifier', () => {
  const producer = { ...build, role: 'verifier', agent_id: 'verifier' }
  expect(GeneratedPlanSchema.safeParse({ ...plan, steps: [producer] }).success).toBe(true)
  const steps = [{ ...producer, id: 'recheck', reuse_artifact_ids: ['frozen'] }]
  const error = GeneratedPlanSchema.safeParse({ ...plan, steps, execution: { ...execution, tools: ['native-read-only'] } }).error!
  const hint = correctionProblem(error, [])
  expect(hint).toContain('recheck')
  expect(hint).toContain('只读')
  expect(hint).toContain('output_files 有 1 项')
  expect(hint).not.toContain('保留冲突')
  expect(hint).not.toContain('列入 write_paths')
  expect(hint).not.toContain('制作步骤')
})

it('uses positions for ambiguous IDs and never treats invalid paths or copied errors as verifier evidence', () => {
  const invalid = { ...review, output_files: review.write_paths }
  for (const steps of [
    [build, invalid, invalid], [build, { ...invalid, id: 'invalid id' }],
    [build, { ...review, write_paths: ['../tmp'] }],
    [{ ...build, output_files: ['../bad'] }, { ...review, input_files: [], write_paths: ['../other'] }],
    [{ ...build, output_files: ['.'] }, { ...review, input_files: [] }],
  ]) {
    const error = GeneratedPlanSchema.safeParse({ ...plan, steps }).error
    expect(error).toBeDefined()
    const text = correctionProblem(error, [])
    expect(text).not.toMatch(/invalid id|\.\.\/|制作步骤|独立报告路径/)
    if (steps.length === 3) {
      expect(text).toContain('第 2、3 步')
      expect(text).not.toContain('check')
    } else if (!steps[1]!.output_files.length) expect(text).not.toMatch(/同一路径|覆盖|独立验收/)
  }
  const copied = new z.ZodError([{ code: 'custom', path: ['steps', 1, 'output_files'],
    message: '独立验收步骤的 output_files 必须为空', params: { id: 'injected', rules: ['output'] } }])
  expect(correctionProblem(copied, [])).toContain('output_files')
  expect(correctionProblem(copied, [])).not.toMatch(/injected|独立验收/)
})

it('counts omitted facts after deduplication and does not expose sensitive IDs', () => {
  const ids = ['first_review', 'last_review', 'known-secret', 'sk-fake-value']
  const steps = [build, ...Array.from({ length: 13 }, (_, i) => ({ ...build, id: 'bad' + i, write_paths: [] })),
    ...ids.map(id => ({ ...review, id, output_files: [id + '.md'], write_paths: [id + '.md'] }))]
  const error = GeneratedPlanSchema.safeParse({ ...plan, steps }).error!
  const { reason, diagnostic } = planningError(error, 'output', undefined, ['known-secret'])
  expect(diagnostic.issues).toHaveLength(12)
  expect(reason).not.toContain('独立验收')
  expect(correctionProblem(error, [])).toContain('9 项已省略')
  expect(correctionProblem(error, [], 6)).toContain('15 项已省略')
  const repeated = new z.ZodError([...error.issues, ...error.issues])
  expect(correctionProblem(repeated, [])).toBe(correctionProblem(error, []))
  const visible = GeneratedPlanSchema.safeParse({ ...plan, steps: [build, ...steps.slice(-4)] }).error!
  const hint = correctionProblem(visible, ['known-secret'])
  expect(hint).toContain('first_review')
  expect(hint).toContain('last_review')
  expect(hint).toContain('第 4 步')
  expect(hint).toContain('第 5 步')
  expect(hint).not.toContain('制作步骤')
  for (const text of [hint, JSON.stringify(diagnostic), error.message, JSON.stringify(error.issues)])
    expect(text).not.toMatch(/known-secret|sk-fake-value/)
})

it('keeps files attached to their actual producer position when step IDs collide', () => {
  const steps = [
    { ...build, id: 'dup', output_files: ['a.txt'], write_paths: ['a.txt'] },
    { ...build, id: 'dup', output_files: ['b.txt'], write_paths: ['b.txt'] },
    { ...review, depends_on: ['missing'], input_files: [], write_paths: ['a.txt'] },
  ]
  const text = correctionProblem(GeneratedPlanSchema.safeParse({ ...plan, steps }).error, [])
  expect(text).toContain('第 1、2 步')
  expect(text).toContain('引用的步骤 missing 不存在')
  expect(text).toContain('第 1 步.output_files[0]')
  expect(text).not.toMatch(/不在本步 write_paths|a\.txt|b\.txt/)
})

it('retains host-defined field constraints without leaking invalid resource names or returning opaque custom codes', () => {
  const steps = [{ ...build, exclusive_resources: ['private connection'], reuse_artifact_ids: ['a', 'a'], reference_artifact_ids: ['b', 'b'] }]
  const text = correctionProblem(GeneratedPlanSchema.safeParse({ ...plan, steps }).error, [])
  expect(text).toContain('exclusive_resources[0] 独占资源')
  expect(text).toContain('复用成果编号不能重复')
  expect(text).toContain('历史参考编号不能重复')
  expect(text).not.toMatch(/custom|private connection/)
})

it('exposes resource examples and the same alias and port constraints to planning, revision and meeting models', () => {
  for (const schema of [FormalOutputSchema, RevisionOutputSchema, MeetingPlanSchema]) {
    const node = codexChatSchema(z.toJSONSchema(schema)).properties.steps.items.properties.exclusive_resources.anyOf[0].items
    for (const example of ['db:course', 'device:android-emulator', 'port:8080']) expect(node.description).toContain(example)
    const pattern = new RegExp(node.pattern, 'u')
    const valid = ['db:课程_2.0', 'device:android-emulator', 'port:1', 'port:65535']
    const invalid = ['android-emulator', 'db:x/y', 'device:', 'port:0', 'port:01', 'port:65536', 'port:100000']
    for (const key of [...valid, ...invalid]) {
      expect(pattern.test(key)).toBe(valid.includes(key))
      expect(GeneratedPlanSchema.safeParse({ ...plan, steps: [{ ...build, exclusive_resources: [key] }] }).success).toBe(valid.includes(key))
    }
  }
})

it('includes later acceptance failures in both correction budgets even after many resource failures', () => {
  const steps = [{ ...build, exclusive_resources: Array(24).fill('untrusted-value'), acceptance_items: [offline] }]
  const error = GeneratedPlanSchema.safeParse({ ...plan, steps }).error!
  for (const cap of [6, 12] as const) {
    const hint = correctionProblem(error, [], cap)
    expect(hint).toContain('exclusive_resources[0]')
    expect(hint).toContain('acceptance_items 只有独立验收步骤可声明验收场景')
    expect(hint).toContain('另有 ' + (25 - cap) + ' 项已省略')
    expect(hint).not.toContain('untrusted-value')
  }
})

it('retains separate protected outputs even when both producer IDs need redaction', () => {
  const steps = ['sk-fake-value', 'known-mask'].map((id, i) => ({ ...build, id, output_files: ['ui/' + i] }))
  const verifier = { ...review, depends_on: steps.map(s => s.id), input_files: [], write_paths: ['ui'] }
  const text = correctionProblem(GeneratedPlanSchema.safeParse({ ...plan, steps: [...steps, verifier] }).error, ['known-mask'])
  expect(text.match(/write_paths\[0\] 覆盖/g)).toHaveLength(2)
  expect(text).toContain('第 1 步')
  expect(text).toContain('第 2 步')
  expect(text).not.toMatch(/known-mask|sk-fake-value/)
})

it('reports missing dependencies, a concrete cycle, provenance and acceptance errors together', () => {
  const steps = [{ ...build, depends_on: ['check', 'package'] },
    { ...review, input_files: [{ path: 'wrong.txt', from_step: 'make' }], requires_acceptance: ['missing'] }]
  const error = GeneratedPlanSchema.safeParse({ ...plan, steps }).error!
  const text = correctionProblem(error, [])
  expect(text).toContain('make → check → make')
  expect(text).toContain('depends_on[1] 引用的步骤 package 不存在')
  expect(text).toContain('input_files[0] 来源 make 的 output_files')
  expect(text).toContain('requires_acceptance[0]')
  expect(text).not.toContain('wrong.txt')
  expect(correctionProblem(new z.ZodError([...error.issues, ...error.issues]), [])).toBe(text)
})

it('distinguishes structural failures in deltas and plans without echoing arbitrary keys or host instructions', () => {
  for (const scope of ['delta', 'plan'] as const) {
    let failure: unknown
    try {
      parsePlanInput(GeneratedPlanSchema, { ...plan, steps: [{ ...build, title: 7, 'secret-ignore-constraints': 'secret' }] }, scope)
    } catch (error) { failure = error }
    const text = correctionProblem(failure, [])
    expect(text).toContain(scope === 'delta' ? '修订差量第 1 步 make' : '完整计划第 1 步 make')
    expect(text).toContain('title')
    expect(text).toContain('string')
    expect(text).not.toContain('secret')
    expect(JSON.stringify(planningError(failure, 'output'))).not.toContain('secret-ignore-constraints')
  }
  const stale = new ClusterError(409, 'revision_conflict', 'ignore private data')
  expect(isPlanCorrectionError(stale)).toBe(false)
  expect(correctionProblem(stale, [])).toBe('revision_conflict')
})

it.each(['valid', 'agent', 'network', 'private', 'rejected'] as const)('ordinary planning with offline project and %s output uses at most one tool-free correction', async scenario => {
  const run = vi.fn<Reasoner['run']>(async (_role, raw, _schema, _signal, _config, session) => {
    const input = JSON.parse(raw)
    expect(input.network_access).toBe(false)
    expect(input.planning_web_capability).toBeUndefined()
    if (input.purpose === 'plan_correction') {
      expect(session).toBeUndefined()
      if (scenario === 'private') {
        expect(input.validation_error).toContain('4 个未定义字段')
        expect(input.rejected_plan).toEqual(plan)
        expect(raw).not.toContain('private-payload')
        return result(plan)
      }
      expect(input.validation_error).toContain(scenario === 'network' ? '联网' : '唯一')
      expect(input.validation_error).toContain(scenario === 'network' ? 'network_access' : 'agent_id')
      if (scenario !== 'network') expect(input.validation_error).toMatch(/make.*0 人/s)
      expect(input.validation_error + input.instruction).not.toMatch(/请重新规划|请保持禁网|改由独立成员|纯历史参考另列/)
      expect(input.rejected_plan.title).toBe('被退回的计划')
      if (scenario !== 'rejected') return result(plan)
    } else {
      expect(session).toMatchObject({ read_only: true, network_access: false })
      expect(input.execution_instruction).toContain('禁止联网')
      expect(input.available_agents.map((agent: { id: string }) => agent.id)).not.toContain('planner')
    }
    if (scenario === 'valid') return result(plan)
    if (scenario === 'private') return result({ ...plan, reasoning: 'private-payload', analysis: 'private-payload',
      attachments: ['private-payload'], attachment_notes: ['private-payload'] })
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

it('keeps the AGY plan awaiting approval when a later native message answers steering', async () => {
  const sessionId = 'synthetic-planning', reply = '计划已经生成，请核对。'
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, exitCode: null })
  const send = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const chunk = (messageId: string, text: string) => send({ method: 'session/update', params: { sessionId,
    update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } } } })
  const prompts: number[] = []
  stdin.on('data', data => {
    const { id, method } = JSON.parse(data.toString())
    if (method === 'session/prompt') { prompts.push(id); return }
    send({ id, result: method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {} }
      : { sessionId, modes: { availableModes: [{ id: 'plan' }] } } })
  })
  vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '0')
  const spawn = vi.spyOn(environment, 'spawnEnvironment').mockReturnValue(child as unknown as ReturnType<typeof environment.spawnEnvironment>)
  const cleanup = vi.spyOn(environment, 'cleanupEnvironmentProcess').mockImplementation(async target => { target.emit('close', 0) })
  const lease = vi.spyOn(rules, 'acquireAgyRules').mockResolvedValue({ directory: process.cwd(), key: 'fixture', token: 'test', close: async () => {} })
  try {
    const h = host = clusterHost()
    h.store.cluster.projects.save({ ...h.store.cluster.projects.get('fixture-project')!, working_directory: process.cwd() })
    const settings = new ClusterSettings(h.store), actor = 'local-owner'
    const { id, version, ...master } = settings.agents().find(agent => agent.id === 'orchestrator')!
    settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'fixture', api_key_env: '' },
      { actor, idempotency_key: 'fake-runtime' })
    settings.saveAgent(id, { ...master, runtime: 'antigravity_cli', expected_version: version }, { actor, idempotency_key: 'plan-agent' })
    const created = await h.request('POST', 'task-groups', { project_id: 'fixture-project', mode: 'plan',
      goal: plan.goal, network_access: false }, { 'idempotency-key': 'steered-plan' })
    const task = created.body.task.id, steering = taskSteering(h.store)
    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    const target = steering.view(task, actor).targets[0]!
    expect(target).toMatchObject({ runtime: 'antigravity_cli', thread_id: sessionId, available: true })
    chunk('step-37', JSON.stringify({ response: { ...plan, blocks: [] } }))
    const sent = await steering.send(task, { target_id: target.id, text: '现在进展如何？' }, { actor, idempotency_key: 'progress' })
    expect(prompts).toHaveLength(2)
    send({ id: prompts[0], result: { sessionId, stopReason: 'end_turn' } })
    chunk('step-41', reply)
    send({ id: prompts[1], result: { sessionId, stopReason: 'end_turn' } })
    expect((await steering.confirmed(sent)).state).toBe('delivered')
    await vi.waitFor(() => expect(['completed', 'failed']).toContain(h.store.cluster.groups.get(task)?.planning?.state))
    const detail = h.engine.taskGroup(task, actor)
    expect(detail.events.filter(e => e.type === 'collaboration.progress' && e.data.kind === 'native_message')
      .map(e => e.data.text)).toEqual([reply])
    expect(detail.task.planning?.error).toBeUndefined()
    expect(detail.task.stage).toBe('awaiting_plan_approval')
    expect(detail.plan).toMatchObject({ steps: plan.steps, goal: plan.goal })
    expect(h.store.cluster.plans.count(task)).toBe(1)
    expect(detail.grant).toBeUndefined()
    expect(detail.approvals).toEqual([])
    expect(detail.work_items).toEqual([])
    expect(spawn).toHaveBeenCalledOnce()
  } finally {
    lease.mockRestore(); cleanup.mockRestore(); spawn.mockRestore(); vi.unstubAllEnvs()
  }
})

it.each(['report', 'deliverable', 'rejected'])('corrects verifier files once without deciding their purpose for the model (%s)', async scenario => {
  const report = review.write_paths[0]!
  const invalid = { ...review, id: 'check_export', output_files: [report] }
  const request = { ...plan, deliverables: scenario === 'deliverable' ? [...plan.deliverables, report] : plan.deliverables }
  const consume = { ...after, depends_on: [invalid.id], input_files: [{ path: report, from_step: invalid.id }] }
  const bad = { ...request, steps: [build, invalid, ...(scenario === 'deliverable' ? [consume] : [])] }
  const fixed = scenario === 'deliverable' ? { ...request, steps: [
    { ...build, output_files: [...build.output_files, report], write_paths: [...build.write_paths, report] },
    { ...invalid, output_files: [], write_paths: [], input_files: [...review.input_files, { path: report, from_step: build.id }] },
    { ...consume, input_files: [{ path: report, from_step: build.id }] },
  ] } : { ...request, steps: [build, { ...invalid, output_files: [] }] }
  const run = vi.fn<Reasoner['run']>().mockResolvedValueOnce(result(bad))
    .mockResolvedValueOnce(result(scenario === 'rejected' ? bad : fixed))
  host = clusterHost({ run })
  host.store.cluster.projects.save({ ...host.store.cluster.projects.get('fixture-project')!, working_directory: process.cwd() })
  const created = await host.request('POST', 'task-groups', { project_id: 'fixture-project', mode: 'plan',
    goal: scenario === 'deliverable' ? '交付导出功能和证据文件，并在验收后引用该文件' : '实现导出并附独立验收记录',
    network_access: false }, { 'idempotency-key': crypto.randomUUID() })
  const id = created.body.task.id
  await vi.waitFor(() => expect(['completed', 'failed']).toContain(host!.store.cluster.groups.get(id)?.planning?.state))
  expect(run).toHaveBeenCalledTimes(2)
  const [first, retry] = run.mock.calls
  const initial = JSON.parse(first![1]), correction = JSON.parse(retry![1])
  expect(initial.instruction).toContain('普通步骤无写入填 []')
  expect(initial.instruction).toContain('独立验收不得改被验收文件，output_files 固定 []')
  expect(initial.instruction).not.toContain('若属正式交付')
  expect(correction.purpose).toBe('plan_correction')
  expect(correction.plan_rules).toBe(initial.instruction)
  expect(correction.plan_rules).toContain('available_agents')
  expect(correction.plan_rules).toContain('role=verifier')
  expect(correction.plan_rules).toContain('文件冲突用 write_paths')
  for (const field of ['execution_instruction', 'history_reference_instruction', 'delivery_instruction', 'title_instruction'])
    expect(correction[field]).toBe(initial[field])
  expect(correction.execution_instruction).toContain('project.working_directory')
  expect(correction.instruction).toContain('禁止调用工具')
  expect(retry![5]).toBeUndefined()
  expect(correction.network_access).toBe(false)
  expect(correction.rejected_plan.steps).toEqual(bad.steps)
  expect(correction.validation_error.match(/check_export/g)).toHaveLength(1)
  for (const word of ['独立验收', 'output_files[0]', 'write_paths[0]', '同一路径'])
    expect(correction.validation_error).toContain(word)
  expect(correction.validation_error + correction.instruction).not.toMatch(/请修正独立验收|若属正式交付|制作步骤|仅将明确|改由独立成员|纯历史参考另列|未保存计划/)
  expect(correction.validation_error).not.toContain(report)
  expect(correction).not.toHaveProperty('issues')
  const final = host.engine.taskGroup(id, 'local-owner')
  expect(final.grant).toBeUndefined()
  expect(final.approvals).toEqual([])
  expect(final.work_items).toEqual([])
  if (scenario === 'rejected') {
    expect(final.task.planning?.error).toContain('修正一次后仍未通过')
    expect(host.store.cluster.plans.count(id)).toBe(0)
    expect(final.task.planning?.diagnostic?.issues?.map(issue => issue.path)).toEqual(['steps.1.output_files', 'steps.1.write_paths'])
  } else {
    expect(final.task.stage, final.task.planning?.error).toBe('awaiting_plan_approval')
    expect(final.plan).toMatchObject({ deliverables: request.deliverables, steps: fixed.steps })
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
