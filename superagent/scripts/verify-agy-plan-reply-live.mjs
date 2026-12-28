/** Opt-in AGY probe. One new synthetic planning turn, no host actions or dispatch. */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { markHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
import { NATIVE_INTERMEDIATE_INSTRUCTIONS } from '../src/executor/adapters/native-session.ts'
import { formalPlan, PLAN_BUSINESS_INSTRUCTIONS } from '../src/cluster/formal-plan.ts'
import { MASTER_EXECUTION_PROPOSAL_INSTRUCTIONS, MASTER_PLAN_DELIVERY_INSTRUCTIONS,
  MASTER_PLAN_INSTRUCTIONS, MASTER_TITLE_INSTRUCTIONS } from '../src/cluster/master-prompts.ts'
import { MASTER_READONLY_INSTRUCTIONS } from '../src/cluster/master-readonly.ts'
import { progressReasoner } from '../src/cluster/progress-broadcast.ts'
import { FormalOutputSchema } from '../src/cluster/schema.ts'

if (process.argv[2] !== '--live') throw Error('Pass --live to start one real AGY planning probe.')
const runtimeId = 'antigravity_cli'
const db = new DatabaseSync(resolve('.local-cluster/data/orchestrator.sqlite'), { readOnly: true })
let settings
try {
  settings = JSON.parse(db.prepare("SELECT value FROM kv WHERE key='cluster-configuration'").get().value)
} finally { db.close() }
const master = settings.agents.find(a => a.enabled && a.id === 'orchestrator' && a.runtime === runtimeId)
if (!master) throw Error('An enabled AGY orchestrator is required.')
const runtime = settings.runtimes[runtimeId] ?? { version: 0, path: '', model: '', api_key_env: '' }
const root = resolve('.cache/agy-plan-reply-live')
mkdirSync(root, { recursive: true })
const directory = mkdtempSync(join(root, 'run-'))
const roster = ['executor', 'verifier'].map(role => ({ id: role, role, name: role, runtime: runtimeId,
  model: '', description: '', enabled: true, skills: [] }))
const input = {
  mode: 'plan', project: { id: 'synthetic', name: '合成检查', working_directory: directory },
  goal: '仅生成待审批计划。为虚构的图书借阅系统设计借出、归还、逾期提醒、库存统计及独立验证的离线方案。只交付文字报告，不写文件。禁止联网、实际执行、调用工具或查询历史。信息已齐全。',
  previous_plan: [], network_access: false, available_agents: roster, title_instruction: MASTER_TITLE_INSTRUCTIONS,
  instruction: MASTER_PLAN_INSTRUCTIONS + PLAN_BUSINESS_INSTRUCTIONS,
  execution_instruction: MASTER_EXECUTION_PROPOSAL_INSTRUCTIONS, delivery_instruction: MASTER_PLAN_DELIVERY_INSTRUCTIONS,
}
const schema = markHostEnvelope({ type: 'object', additionalProperties: false, required: ['response'],
  properties: { response: { anyOf: [z.toJSONSchema(FormalOutputSchema)] } } })
const start = performance.now(), elapsed = () => Math.round(performance.now() - start)
const evidence = { synthetic: true, run: basename(directory), configured_orchestrator: true,
  started_at: new Date().toISOString(), timeline: [], tools: 0, requests: 0, corrections: 0, passed: false }
const record = event => evidence.timeline.push({ event, ms: elapsed() })
const frames = new Map(), replies = []
let turn, planId, receipt, result
async function steer() {
  record('steer_submitted')
  const sent = await turn.steer('现在在干什么呢？请单独回复一句当前进度。无需修改或重复计划。')
  const ack = await (sent.confirmation ?? sent)
  evidence.receipt = ack.state
  record('steer_receipt')
  if (ack.state === 'unknown' && sent.late_confirmation) {
    evidence.late = (await sent.late_confirmation)?.state
    record('late_receipt')
  }
}
const config = {
  runtime, proxy: settings.harness?.proxy, mode: 'plan', prompt_purpose: 'plan',
  context_protocol: [MASTER_READONLY_INSTRUCTIONS, NATIVE_INTERMEDIATE_INSTRUCTIONS].join('\n'),
  agent: { id: 'orchestrator', role: 'orchestrator', name: '总控', description: '', enabled: true,
    runtime: runtimeId, model: master.model || runtime.model, reasoning_effort: master.reasoning_effort,
    version: 1, agent_md: '', skills: [], prompts: [] },
  on_runtime_text(frame) {
    if (frame.type !== 'delta' || !frame.text || !turn || frame.thread_id !== turn.thread_id) return
    const id = frame.message_id
    if (!id) { evidence.missing_id = true; return }
    if (!frames.has(id)) {
      record('native_message_started')
      frames.set(id, { text: '', chunks: 0 })
    }
    const item = frames.get(id)
    item.text += frame.text
    item.chunks++
    if (!receipt && /^\s*\{/.test(item.text)) {
      planId = id
      receipt = steer().catch(() => { evidence.receipt = 'error' })
    }
  },
}
const session = { directory, purpose: 'master_readonly', read_only: true, no_subagents: true,
  permission_mode: 'ask', network_access: false,
  async request() { evidence.requests++; return { decision: 'decline' } },
  event(type, data) {
    if (type === 'session.permissions') evidence.native_plan_mode = data.native_mode === 'plan' && data.mode === 'ask'
    if (type === 'native.tool') evidence.tools++
    if (type === 'report.format_correction') {
      evidence.corrections++
      throw Error('Unexpected format correction')
    }
  },
}
const reasoner = progressReasoner(new NativeCli(runtimeId, { directory, timeout_ms: 240000 }), row => {
  if (row.kind !== 'native_message' && !row.assistant_text) return
  record('bubble')
  replies.push(row)
})
try {
  result = await reasoner.run('orchestrator', JSON.stringify(input), schema, AbortSignal.timeout(245000),
    config, session, live => { if (live) turn = live })
  record('result')
} catch (error) {
  evidence.error = ['缺少最终结果', '未确认', '认证', '网络', '权限', '超时', '校验', '未加载', '未提供']
    .find(label => String(error.message).includes(label)) ?? 'runtime'
} finally {
  await receipt
  const ids = [...frames.keys()], index = ids.indexOf(planId)
  const first = frames.get(planId), next = frames.get(ids[index + 1])
  evidence.native_messages = frames.size
  evidence.plan_chunks = first?.chunks ?? 0
  evidence.bubbles = replies.length
  try {
    const original = JSON.parse(first.text)
    const plan = FormalOutputSchema.parse(original.response)
    evidence.steps = plan.steps.length
    evidence.plan_valid = true
    evidence.plan_then_reply = !evidence.missing_id && index === ids.length - 2 &&
      !!next?.text.trim() && !/^\s*[\[{]/.test(next.text)
    const reply = replies.filter(row => row.message_id === ids[index + 1] && row.thread_id === turn.thread_id)
    evidence.independent = reply.length === 1 && reply[0].kind === 'native_message' &&
      reply[0].text.trim() === next.text.trim() && !replies.some(row => row.message_id === planId)
    evidence.same_thread = result?.thread_id === turn.thread_id
    evidence.unchanged = isDeepStrictEqual(original, result?.output)
    const checked = formalPlan(FormalOutputSchema.parse(result.output.response), { agents: () => roster }, new Set(), directory)
    evidence.business_valid = checked.execution.working_directory === directory && !checked.execution.network_access
  } catch { evidence.business_valid = false }
  evidence.elapsed_ms = elapsed()
  evidence.passed = !!(evidence.native_plan_mode && evidence.plan_then_reply && evidence.independent && evidence.same_thread && evidence.unchanged &&
    evidence.business_valid && (evidence.late ?? evidence.receipt) === 'delivered' &&
    !evidence.tools && !evidence.requests && !evidence.corrections && !evidence.error)
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n')
  console.log(JSON.stringify(evidence))
  if (!evidence.passed) process.exitCode = 1
}
