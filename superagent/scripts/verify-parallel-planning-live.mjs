/** Opt-in synthetic plan generation. No project configuration, execution, approvals or service. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { z } from 'zod'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { FormalOutputSchema } from '../src/cluster/schema.ts'
import { formalPlan, PLAN_BUSINESS_INSTRUCTIONS } from '../src/cluster/formal-plan.ts'
import { MASTER_PLAN_INSTRUCTIONS, MASTER_PLAN_DELIVERY_INSTRUCTIONS, MASTER_EXECUTION_PROPOSAL_INSTRUCTIONS, MASTER_TITLE_INSTRUCTIONS } from '../src/cluster/master-prompts.ts'
import { runtimeEntry } from '../src/cluster/runtime-entry.ts'

if (process.argv[2] !== '--live') throw Error('Use --live to make a real Codex request.')
const directory = resolve('.cache', 'parallel-planning-live', randomUUID())
mkdirSync(directory, { recursive: true })
const runtime = 'codex_app_server', binary = runtimeEntry(runtime).path
const roster = ['executor', 'verifier', 'document_builder'].map((role, i) => ({ id: role, role,
  name: ['执行员', '验收员', '文档制作员'][i], runtime, model: '', skills: [], enabled: true }))
const goal = '准备一个合成的教辅练习系统，已有统一接口约定。实现 Android、Web 练习页和后端判题服务，分别只写 android、web、backend 目录。三个模块有独立的构建与模拟条件。独立实测两端提交、判分到结果显示的完整流程，通过后交付使用文档。禁止联网。只出计划草案，不读写文件，不执行。'
const input = { goal, mode: 'plan', previous_plan: [], project: { id: 'synthetic', name: '练习', working_directory: directory },
  title_instruction: MASTER_TITLE_INSTRUCTIONS, instruction: MASTER_PLAN_INSTRUCTIONS + PLAN_BUSINESS_INSTRUCTIONS,
  execution_instruction: MASTER_EXECUTION_PROPOSAL_INSTRUCTIONS, delivery_instruction: MASTER_PLAN_DELIVERY_INSTRUCTIONS,
  network_access: false, available_agents: roster }
const schema = z.toJSONSchema(FormalOutputSchema)
let tokens = null
const reply = await new CodexReasoner({ binary, directory, timeout_ms: 150000 }).run('orchestrator', JSON.stringify(input), schema,
  AbortSignal.timeout(150000), { agent: { role: 'orchestrator', id: 'orchestrator', name: '总控', description: '', enabled: true, runtime,
    version: 1, agent_md: '', model: '', skills: [], prompts: [] }, runtime: { path: binary, version: 1, model: '', api_key_env: '' },
    on_token_usage(data) { tokens = data.counts } })
const output = FormalOutputSchema.parse(reply.output)
const plan = formalPlan(output, { agents: () => roster }, new Set(), directory)
const steps = plan.steps.map(({ id, title, role, depends_on, write_paths, exclusive_resources }) =>
  ({ id, title, role, depends_on, write_paths, exclusive_resources }))
const work = ['android', 'web', 'backend'].map(dir => steps.find(step => step.role === 'executor' &&
  step.write_paths.some(path => path.split(/[\\/]/)[0].toLowerCase() === dir)))
const valid = work.every(Boolean) && new Set(work).size === 3 && work.every(step => !step.depends_on.length) &&
  plan.execution.max_workers >= 3 && !plan.execution.network_access && steps.some(step => step.role === 'verifier' &&
    work.every(w => step.depends_on.includes(w.id)))
const report = { directory, steps, max_workers: plan.execution.max_workers, valid, tokens }
writeFileSync(resolve(directory, 'receipt.json'), JSON.stringify(report, null, 2))
console.log(JSON.stringify(report))
if (!valid) process.exitCode = 1
